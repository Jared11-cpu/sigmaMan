const path = require('node:path');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const dotenv = require('dotenv');

// Load environment variables
const envPath = path.join(__dirname, '../.env');
if (fs.existsSync(envPath)) dotenv.config({ path: envPath });
else dotenv.config();

const { initDb } = require('./db');
const { RunningRepository } = require('./repository');

const PORT = parseInt(process.env.PORT || '3000', 10);
const HOST = process.env.HOST || '127.0.0.1';
const DEFAULT_ROOM_CODE = process.env.DEFAULT_ROOM_CODE || 'default';
const DB_PATH = path.resolve(__dirname, '..', process.env.DB_PATH || './data/running.sqlite');
const UPLOAD_DIR = path.resolve(__dirname, '..', process.env.UPLOAD_DIR || './uploads');
const STATIC_DIR = path.resolve(__dirname, '..', process.env.STATIC_DIR || '../');
const MAX_UPLOAD_SIZE = (parseInt(process.env.MAX_UPLOAD_SIZE_MB || '15', 10)) * 1024 * 1024;

if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const production = process.env.NODE_ENV === 'production';
const roomPasscode = process.env.SIGMAMAN_ROOM_PASSCODE || '';
const ownerPasscode = process.env.SIGMAMAN_OWNER_PASSCODE || '';
const protectedRoom = Boolean(roomPasscode || ownerPasscode);
const roomPattern = /^[a-zA-Z0-9_-]{1,64}$/;
if (!roomPattern.test(DEFAULT_ROOM_CODE)) throw new Error('DEFAULT_ROOM_CODE 无效');
if (roomPasscode && roomPasscode === ownerPasscode) throw new Error('邀请口令与房主口令必须不同');
if (production && (roomPasscode.length < 16 || ownerPasscode.length < 16)) {
  throw new Error('生产环境须设置两个不同的随机口令，每个至少 16 字符');
}
if (!protectedRoom) console.warn('本地兼容模式未设置口令，所有会话只获得 member 权限');

const db = initDb(DB_PATH);
const repo = new RunningRepository(db, { roomPasscode, ownerPasscode });
repo.ensureRoom(DEFAULT_ROOM_CODE);

const app = express();
app.disable('x-powered-by');
app.enable('case sensitive routing');
app.enable('strict routing');
const allowedOrigin = process.env.CORS_ORIGIN || '';
if (allowedOrigin && allowedOrigin !== '*') app.use(cors({ origin: allowedOrigin, credentials: true }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

function apiError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

function getToken(req) {
  const header = req.get('x-member-token');
  if (header) return header;
  const cookie = (req.headers.cookie || '').match(/(?:^|;\s*)rl_member_token=(ms_[a-f0-9]{64})(?:;|$)/);
  return cookie?.[1] || '';
}

function getRoom(req) {
  const rooms = [req.get('x-room-code'), req.query.room, req.query.roomCode, req.body?.room].filter(x => x !== undefined);
  const room = rooms[0] ?? DEFAULT_ROOM_CODE;
  if (typeof room !== 'string' || !roomPattern.test(room) || rooms.some(value => value !== room)) {
    throw apiError(400, 'INVALID_ROOM', '房间参数无效或不一致');
  }
  if (protectedRoom && room !== DEFAULT_ROOM_CODE) throw apiError(403, 'FORBIDDEN', '房间不可用');
  return room;
}

function requireSession(req, res, next) {
  try {
    req.roomCode = getRoom(req);
    req.sessionToken = getToken(req);
    req.memberSession = repo.verifySession(req.roomCode, req.sessionToken);
    if (!req.memberSession) throw apiError(401, 'AUTH_REQUIRED', '请登录房间');
    next();
  } catch (err) { handleApiError(res, err); }
}

function requireOwner(req, res, next) {
  if (req.memberSession.role !== 'owner') return handleApiError(res, apiError(403, 'FORBIDDEN', '仅房主可执行此操作'));
  next();
}

app.use(['/api', '/uploads'], (req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const origin = req.get('origin');
  if (origin && !['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    const scheme = production ? 'https' : req.protocol;
    if (origin !== allowedOrigin && origin !== scheme + '://' + req.get('host')) {
      return handleApiError(res, apiError(403, 'FORBIDDEN', '请求来源不受信任'));
    }
  }
  next();
});

const parseJson = express.json({ limit: '256kb' });
const parseLargeJson = express.json({ limit: '20mb' });
app.use('/api', (req, res, next) => {
  if (req.method === 'POST' && ['/import', '/uploads'].includes(req.path)) {
    return requireSession(req, res, () => {
      const parse = () => parseLargeJson(req, res, next);
      if (req.path === '/import') return requireOwner(req, res, parse);
      parse();
    });
  }
  parseJson(req, res, next);
});

function requireFields(req, fields) {
  const body = req.body ?? {};
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw apiError(400, 'BAD_REQUEST', '请求体须为 JSON 对象');
  for (const key of Object.keys(body)) {
    if (key !== 'room' && !fields.includes(key)) throw apiError(400, 'BAD_REQUEST', '不支持字段 ' + key);
  }
  return body;
}

function validName(name) {
  return typeof name === 'string' && name.trim() === name && name.length > 0 &&
    name.length <= 16 && !/[\u0000-\u001f\u007f]/.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name);
}

function actionBody(req, fields) {
  const data = requireFields(req, [...fields, 'operationId', 'idempotencyKey', 'baseVersion', 'person']);
  const operationId = data.operationId ?? data.idempotencyKey ?? data.sessionId;
  if (operationId !== undefined && (typeof operationId !== 'string' || !operationId || operationId.length > 128)) {
    throw apiError(400, 'BAD_REQUEST', '操作 ID 无效');
  }
  return {
    ...data,
    // Scope retries to one actor and route, including the record/day identifier.
    operationId: operationId === undefined ? undefined : JSON.stringify([req.memberSession.person, req.method, req.path, operationId]),
    ...(req.memberSession.role === 'owner' && data.person ? { person: data.person } : { person: req.memberSession.person })
  };
}

const recordFields = {
  sport: ['id', 'date', 'time', 'km', 'minutes', 'feel', 'note', 'tags', 'photo', 'source'],
  study: ['id', 'date', 'time', 'hours', 'minutes', 'seconds', 'focus', 'targetId', 'subject', 'note', 'tags', 'photo', 'source', 'sessionId']
};
function recordBody(req, kind) {
  const immutable = ['id', 'photo', 'source', 'sessionId'];
  const fields = req.method === 'POST' ? recordFields[kind] : req.method === 'PATCH'
    ? recordFields[kind].filter(field => !immutable.includes(field)) : [];
  const data = actionBody(req, fields);
  const invalid = message => { throw apiError(400, 'BAD_REQUEST', message); };
  if (!validName(data.person)) invalid('姓名无效');
  if (data.id !== undefined && (!Number.isSafeInteger(data.id) || data.id < 1 || data.id >= Number.MAX_SAFE_INTEGER)) invalid('记录 ID 无效');
  if (req.params.id && (!/^\d+$/.test(req.params.id) || !Number.isSafeInteger(Number(req.params.id)))) invalid('记录 ID 无效');
  if (data.time !== undefined && (typeof data.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(data.time))) invalid('时间须为 HH:mm');
  for (const field of ['km', 'minutes', 'hours', 'seconds', 'feel', 'focus']) {
    if (data[field] !== undefined && !Number.isFinite(data[field])) invalid(field + ' 须为有限数值');
  }
  for (const [field, max] of [['note', 300], ['targetId', 100], ['subject', 150], ['photo', 2048], ['source', 32]]) {
    if (data[field] !== undefined && (typeof data[field] !== 'string' || data[field].length > max)) invalid(field + ' 字段无效');
  }
  if (data.tags !== undefined && (!Array.isArray(data.tags) || data.tags.length > 32 ||
      data.tags.some(tag => typeof tag !== 'string' || tag.length > 60))) invalid('标签格式无效');
  return { ...data, createdBy: req.memberSession.person };
}

// SSE Client Management
const sseClients = new Map(); // roomCode -> Map of response to session token
function broadcast(roomCode, eventData) {
  const clients = sseClients.get(roomCode);
  if (!clients || !clients.size) return;
  const jsonStr = JSON.stringify(eventData);
  const payload = `event: state_change\ndata: ${jsonStr}\n\ndata: ${jsonStr}\n\n`;
  for (const [client, token] of clients) {
    if (!repo.verifySession(roomCode, token) || !client.write(payload)) client.end();
  }
}

function handleApiError(res, err) {
  const status = err.statusCode || err.status || 500;
  if (status >= 500) console.error(err);
  const message = status >= 500 ? '服务器处理失败' : status === 413 ? '请求体超出大小限制' :
    status === 404 ? '资源不存在' : err.type === 'entity.parse.failed' ? 'JSON 请求体无效' : err.message;
  const code = status === 413 ? 'PAYLOAD_TOO_LARGE' : status >= 500 ? 'SERVER_ERROR' : err.code || 'BAD_REQUEST';
  const body = { success: false, code, message, error: message };
  if (status === 409) {
    body.serverVersion = err.serverVersion;
    body.serverItem = err.serverItem;
    body.currentRecord = err.serverItem;
  }
  res.status(status).json(body);
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_UPLOAD_SIZE, files: 1, fields: 0, parts: 2 } });

app.get('/api/health', (req, res) => res.json({ status: 'ok' }));

app.post('/api/session', (req, res) => {
  try {
    const { person, passcode } = requireFields(req, ['person', 'passcode']);
    if (passcode !== undefined && (typeof passcode !== 'string' || passcode.length > 512)) {
      throw apiError(400, 'BAD_REQUEST', '口令格式无效');
    }
    const roomCode = getRoom(req);
    const session = repo.issueSession(roomCode, person, passcode, getToken(req));
    res.cookie('rl_member_token', session.token, {
      httpOnly: true, sameSite: 'lax', secure: production, path: '/', maxAge: 30 * 86400000
    });
    res.json({ success: true, roomCode, ...session });
  } catch (err) { handleApiError(res, err); }
});

app.use(['/api', '/uploads'], requireSession);
app.get('/api/session', (req, res) => res.json({ success: true, roomCode: req.roomCode, ...req.memberSession }));
app.delete('/api/session', (req, res) => {
  db.prepare('DELETE FROM member_sessions WHERE token = ? AND room_code = ?').run(repo.tokenKey(req.sessionToken), req.roomCode);
  res.clearCookie('rl_member_token', { httpOnly: true, sameSite: 'lax', secure: production, path: '/' });
  res.json({ success: true });
});

// 2. Real-time Events (SSE)
app.get('/api/events', (req, res) => {
  const room = req.roomCode;
  if (sseClients.get(room)?.size >= 100) {
    return handleApiError(res, apiError(429, 'TOO_MANY_STREAMS', '房间连接数已达上限'));
  }
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  if (!sseClients.has(room)) sseClients.set(room, new Map());
  sseClients.get(room).set(res, req.sessionToken);

  res.write(`data: ${JSON.stringify({ type: 'connected', room, time: Date.now() })}\n\n`);

  const heartbeat = setInterval(() => {
    if (!repo.verifySession(room, req.sessionToken)) {
      res.end();
      return;
    }
    try { res.write(': heartbeat\n\n'); } catch {}
  }, 25000);

  res.on('close', () => {
    clearInterval(heartbeat);
    const set = sseClients.get(room);
    if (set) { set.delete(res); if (!set.size) sseClients.delete(room); }
  });
});

// 3. Full State
app.get('/api/state', (req, res) => {
  try {
    const room = req.roomCode;
    const person = req.memberSession.person;
    res.json(repo.getState(room, person));
  } catch (err) { handleApiError(res, err); }
});

// 3b. Incremental Changes & Shared Leaderboard
app.get('/api/changes', (req, res) => {
  try {
    const room = req.roomCode;
    const since = Number(req.query.since ?? 0);
    const limit = Number(req.query.limit ?? 100);
    if (!/^\d+$/.test(req.query.since ?? '0') || !Number.isSafeInteger(since) ||
        !/^\d+$/.test(req.query.limit ?? '100') || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw apiError(400, 'BAD_REQUEST', 'since 或 limit 无效');
    }
    const person = req.memberSession.person;
    res.json({ success: true, ...repo.getChangesSince(room, since, person, { limit, includeSnapshot: req.query.includeSnapshot === '1' }) });
  } catch (err) { handleApiError(res, err); }
});

app.get('/api/leaderboard', (req, res) => {
  try {
    const room = req.roomCode;
    const period = req.query.period || '本月';
    const metric = req.query.metric || '综合积分';
    const person = req.memberSession.person;
    res.json({ success: true, ...repo.getLeaderboard(room, period, metric, person) });
  } catch (err) { handleApiError(res, err); }
});

// 4. Sport Records
app.post('/api/records/sport', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.addSportRecord(room, recordBody(req, 'sport'));
    if (!out.deduplicated) broadcast(room, { type: 'sport-record-added', record: out.record, version: out.version, rev: out.version, operationId: req.body?.operationId || '' });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});
app.patch('/api/records/sport/:id', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.updateSportRecord(room, req.params.id, recordBody(req, 'sport'), req.memberSession);
    if (!out.deduplicated) broadcast(room, { type: 'sport-record-updated', record: out.record, version: out.version, rev: out.version, operationId: req.body?.operationId || '' });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});
app.delete('/api/records/sport/:id', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.deleteSportRecord(room, req.params.id, recordBody(req, 'sport'), req.memberSession);
    if (!out.deduplicated) broadcast(room, { type: 'sport-record-deleted', id: Number(req.params.id), version: out.version, rev: out.version, operationId: req.body?.operationId || '' });
    res.json({ success: true, id: Number(req.params.id), ...out });
  } catch (err) { handleApiError(res, err); }
});

// 5. Study Records
app.post('/api/records/study', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.addStudyRecord(room, recordBody(req, 'study'));
    if (!out.deduplicated) broadcast(room, { type: 'study-record-added', record: out.record, version: out.version, rev: out.version, operationId: req.body?.operationId || req.body?.sessionId || '' });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});
app.patch('/api/records/study/:id', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.updateStudyRecord(room, req.params.id, recordBody(req, 'study'), req.memberSession);
    if (!out.deduplicated) broadcast(room, { type: 'study-record-updated', record: out.record, version: out.version, rev: out.version, operationId: req.body?.operationId || '' });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});
app.delete('/api/records/study/:id', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.deleteStudyRecord(room, req.params.id, recordBody(req, 'study'), req.memberSession);
    if (!out.deduplicated) broadcast(room, { type: 'study-record-deleted', id: Number(req.params.id), version: out.version, rev: out.version, operationId: req.body?.operationId || '' });
    res.json({ success: true, id: Number(req.params.id), ...out });
  } catch (err) { handleApiError(res, err); }
});

// 6. Like
app.post('/api/records/:kind/:id/like', (req, res) => {
  try {
    const room = req.roomCode;
    const kind = req.params.kind;
    if (!['sport', 'study'].includes(kind)) return res.status(400).json({ success: false, error: '无效记录类型' });
    const data = actionBody(req, []);
    const result = repo.toggleLike(room, kind, req.params.id, req.memberSession.person, data.operationId);
    if (!result.deduplicated) broadcast(room, { type: 'record-liked', kind, id: Number(req.params.id), ...result });
    res.json({ success: true, ...result });
  } catch (err) { handleApiError(res, err); }
});

// 7. Study Targets
app.post('/api/study-targets', (req, res) => {
  try {
    const room = req.roomCode;
    const t = repo.addStudyTarget(room, req.body);
    broadcast(room, { type: 'study-target-added', target: t, version: t.version });
    res.json({ success: true, target: t, version: t.version });
  } catch (err) { handleApiError(res, err); }
});
app.patch('/api/study-targets/:id', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.updateStudyTarget(room, req.params.id, req.body);
    broadcast(room, { type: 'study-target-updated', target: out.target, version: out.version });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});
app.delete('/api/study-targets/:id', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.deleteStudyTarget(room, req.params.id);
    broadcast(room, { type: 'study-target-deleted', id: req.params.id, version: out.version });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});

// 8. Habits & Habit Logs
app.post('/api/habits', (req, res) => {
  try {
    const room = req.roomCode;
    const h = repo.addHabit(room, req.body);
    broadcast(room, { type: 'habit-added', habit: h, version: h.version });
    res.json({ success: true, habit: h, version: h.version });
  } catch (err) { handleApiError(res, err); }
});
app.patch('/api/habits/:id', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.updateHabit(room, req.params.id, req.body);
    broadcast(room, { type: 'habit-updated', habit: out.habit, version: out.version });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});
app.put('/api/habits/order', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.reorderHabits(room, req.body.ids);
    broadcast(room, { type: 'habits-reordered', version: out.version });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});
app.delete('/api/habits/:id', (req, res) => {
  try {
    const room = req.roomCode;
    const out = repo.deleteHabit(room, req.params.id);
    broadcast(room, { type: 'habit-deleted', id: req.params.id, version: out.version });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
});
const handleHabitLogs = (req, res) => {
  try {
    const data = actionBody(req, ['date', 'habitIds', 'habitId', 'completed']);
    const date = req.params.date || data.date;
    if (data.date !== undefined && data.date !== date) throw apiError(400, 'BAD_REQUEST', '日期参数不一致');
    if (!validName(data.person)) throw apiError(400, 'BAD_REQUEST', '姓名无效');
    if (data.completed !== undefined && typeof data.completed !== 'boolean') throw apiError(400, 'BAD_REQUEST', 'completed 须为布尔值');
    if (req.method === 'DELETE') data.habitIds = [];
    const out = repo.updateHabitLogs(req.roomCode, data.person, date, data);
    if (!out.deduplicated) broadcast(req.roomCode, { type: 'habit-logs-updated', ...out, rev: out.version });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
};
app.put('/api/habit-logs', handleHabitLogs);
app.post('/api/habit-logs', handleHabitLogs);
app.patch('/api/habit-logs/:date', handleHabitLogs);
app.delete('/api/habit-logs/:date', handleHabitLogs);

const handlePlans = (req, res) => {
  try {
    const { kind, date } = req.params;
    const fields = kind ? ['planned'] : ['goal', 'days', 'studyGoal', 'studyDays', 'sportDatePlan', 'studyDatePlan'];
    const data = actionBody(req, fields);
    if (req.method === 'DELETE') data.planned = null;
    else if (kind && typeof data.planned !== 'boolean') throw apiError(400, 'BAD_REQUEST', 'planned 须为布尔值');
    const out = repo.updatePlans(req.roomCode, data, kind, date);
    if (!out.deduplicated) broadcast(req.roomCode, { type: kind ? 'plan-date-updated' : 'plans-updated', ...out, rev: out.version });
    res.json({ success: true, ...out });
  } catch (err) { handleApiError(res, err); }
};
app.patch('/api/plans', handlePlans);
app.patch('/api/plans/:kind/:date', handlePlans);
app.delete('/api/plans/:kind/:date', handlePlans);

// 10. Members & Identity
app.post('/api/members', requireOwner, (req, res) => {
  try {
    const room = req.roomCode;
    const { name } = requireFields(req, ['name', 'operationId']);
    if (!validName(name)) throw apiError(400, 'BAD_REQUEST', '姓名无效');
    const members = repo.addMember(room, name);
    broadcast(room, { type: 'members-updated', members });
    res.json({ success: true, members });
  } catch (err) { handleApiError(res, err); }
});
app.delete('/api/members/:name', requireOwner, (req, res) => {
  try {
    const room = req.roomCode;
    const members = repo.removeMember(room, req.params.name);
    broadcast(room, { type: 'members-updated', members });
    res.json({ success: true, members });
  } catch (err) { handleApiError(res, err); }
});
const handleRename = (req, res) => {
  try {
    const room = req.roomCode;
    const data = actionBody(req, ['oldName', 'newName', 'name']);
    const oldName = data.oldName || req.memberSession.person;
    const newName = data.newName || data.name;
    if (req.memberSession.role !== 'owner' && oldName !== req.memberSession.person) {
      throw apiError(403, 'FORBIDDEN', '只能修改自己的姓名');
    }
    if (oldName === newName && validName(newName)) return res.json({ success: true, name: newName });
    if (!validName(oldName) || !validName(newName)) return res.status(400).json({ success: false, error: '新名称不能为空' });
    const result = repo.renamePerson(room, oldName, newName, data.operationId);
    if (!result.deduplicated) broadcast(room, { type: 'person-renamed', ...result, rev: result.version, operationId: req.body?.operationId || '' });
    res.json({ success: true, ...result });
  } catch (err) { handleApiError(res, err); }
};
app.post('/api/rename', handleRename);
app.post('/api/user/rename', handleRename);

// Serve only raster images stored by this app.
function imageExtension(buffer) {
  if (buffer.length < 12) return null;
  if (buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) return 'jpg';
  if (buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6))) return 'gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

app.post('/api/uploads', upload.single('file'), (req, res) => {
  try {
    let buffer = req.file?.buffer;
    if (!buffer) {
      const body = requireFields(req, ['data', 'image']);
      const match = /^data:image\/(?:jpe?g|png|gif|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(body.data || body.image || '');
      if (!match) throw apiError(400, 'BAD_REQUEST', '请提供有效的 JPEG、PNG、GIF 或 WebP 图片');
      buffer = Buffer.from(match[1], 'base64');
    }
    if (buffer.length > MAX_UPLOAD_SIZE) throw apiError(413, 'PAYLOAD_TOO_LARGE', '照片超过大小限制');
    const extension = imageExtension(buffer);
    if (!extension) throw apiError(400, 'INVALID_IMAGE', '图片格式无效');
    const filename = 'photo-' + randomUUID() + '.' + extension;
    const file = path.join(UPLOAD_DIR, filename);
    fs.writeFileSync(file, buffer, { flag: 'wx' });
    try {
      db.prepare('INSERT INTO uploaded_photos (filename, room_code) VALUES (?, ?)').run(filename, req.roomCode);
    } catch (err) {
      fs.unlinkSync(file);
      throw err;
    }
    res.json({ success: true, url: '/uploads/' + filename + (req.roomCode === DEFAULT_ROOM_CODE ? '' : '?room=' + req.roomCode) });
  } catch (err) { handleApiError(res, err); }
});

app.get('/uploads/:filename', (req, res, next) => {
  const { filename } = req.params;
  if (!/^photo-[a-z0-9-]+\.(jpe?g|png|gif|webp)$/.test(filename)) return next();
  const photo = db.prepare('SELECT room_code FROM uploaded_photos WHERE filename = ?').get(filename);
  if (photo && photo.room_code !== req.roomCode) return next();
  if (!photo) {
    // Legacy uploads are recovered only if the filename is referenced exclusively in this room.
    const url = '/uploads/' + filename;
    const rooms = db.prepare('SELECT room_code FROM records_sport WHERE photo = ? UNION SELECT room_code FROM records_study WHERE photo = ?')
      .all(url, url);
    if (rooms.length !== 1 || rooms[0].room_code !== req.roomCode) return next();
  }
  res.sendFile(filename, { root: UPLOAD_DIR, cacheControl: false });
});

// 12. Backup Export & Import & Clear
app.get('/api/export', (req, res) => {
  try {
    const room = req.roomCode;
    res.setHeader('Content-Disposition', `attachment; filename="run-log-backup-${room}-${Date.now()}.json"`);
    const st = repo.getState(room);
    res.json({
      ...st,
      schemaVersion: 2,
      exportedAt: new Date().toISOString(),
      unitNote: 'sport: km/minutes; study: hours/minutes/seconds; timezone: Asia/Shanghai'
    });
  } catch (err) { handleApiError(res, err); }
});
app.post('/api/import', requireOwner, (req, res) => {
  try {
    const room = req.roomCode;
    const payload = req.body?.data || req.body;
    if (payload?.name !== undefined && !validName(payload.name)) throw apiError(400, 'BAD_REQUEST', '导入房主姓名无效');
    const out = repo.importState(room, payload, req.memberSession.person);
    broadcast(room, { type: 'state-imported', version: out.version });
    res.json({ success: true, message: '数据已成功恢复至数据库', ...out });
  } catch (err) { handleApiError(res, err); }
});
app.delete('/api/records', requireOwner, (req, res) => {
  try {
    requireFields(req, ['operationId', 'person']);
    const room = req.roomCode;
    const out = repo.clearRecords(room, req.memberSession.person);
    broadcast(room, { type: 'records-cleared', version: out.version });
    res.json({ success: true, message: '打卡记录已清空', ...out });
  } catch (err) { handleApiError(res, err); }
});

const publicFiles = new Set([
  '/index.html', '/404.html', '/film.html', '/pixel-progress-demo.html', '/app.js',
  '/cockpit-theme.js', '/film.js', '/pixel-progress.js', '/shared/score.js', '/sw.js',
  '/style.css', '/redesign.css', '/desktop.css', '/film.css', '/pixel-progress.css',
  '/cockpit-core.css', '/cockpit-pages.css', '/film-preview.jpg', '/preview.jpg', '/logo.svg',
  '/mobile-sync-pwa.js', '/mobile-ux.js', '/mobile-charts.js', '/manifest.webmanifest',
  '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png'
]);
app.get('*', (req, res, next) => {
  const file = req.path === '/' ? '/index.html' : req.path;
  if (!publicFiles.has(file)) return next();
  const revalidate = file.endsWith('.html') || file === '/sw.js';
  const versioned = typeof req.query.v === 'string' && /^[a-zA-Z0-9._-]{1,100}$/.test(req.query.v);
  res.setHeader('Cache-Control', !revalidate && versioned ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate');
  res.sendFile(file.slice(1), { root: STATIC_DIR, cacheControl: false });
});

app.use((req, res) => res.status(404).json({ success: false, code: 'NOT_FOUND', message: '资源不存在' }));
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    err.statusCode = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
  }
  handleApiError(res, err);
});

const server = app.listen(PORT, HOST, () => {
  console.log(`===================================================`);
  console.log(`  RUN & STUDY LOG · 服务端已启动 (Node 24 + SQLite)`);
  const address = `http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${server.address().port}`;
  console.log(`  本地地址: ${address}`);
  console.log(`  健康检查: ${address}/api/health`);
  console.log(`  数据文件: ${DB_PATH}`);
  console.log(`  照片目录: ${UPLOAD_DIR}`);
  console.log(`===================================================`);
});

module.exports = { app, server };
