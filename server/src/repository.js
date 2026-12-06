const { seedRoom, today, DEFAULT_MEMBERS } = require('./seed');

const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { computeLeaderboard } = require('../../shared/score');

function badRequest(msg, code = 'BAD_REQUEST') {
  const e = new Error(msg);
  e.statusCode = 400;
  e.code = code;
  return e;
}

function conflictError(serverVersion, serverItem) {
  const e = new Error('该内容已在其他设备更新，请刷新后确认');
  e.statusCode = 409;
  e.code = 'VERSION_CONFLICT';
  e.serverVersion = serverVersion;
  e.serverItem = serverItem;
  return e;
}

function forbiddenError(msg) {
  const e = new Error(msg);
  e.statusCode = 403;
  e.code = 'FORBIDDEN';
  return e;
}

function requireVersion(base, current, item, minimum = current) {
  if (!Number.isSafeInteger(base) || base < 1) throw badRequest('baseVersion 必须为正整数', 'BASE_VERSION_REQUIRED');
  if (current === null || base < minimum || base > current) throw conflictError(current, item);
}

function isValidDateStr(date) {
  if (typeof date !== 'string' || !/^(20\d{2})-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date + 'T00:00:00Z');
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date;
}

function requireDate(date) {
  if (!isValidDateStr(date)) throw badRequest('日期须为 2000–2099 年内的有效 YYYY-MM-DD');
}

function secretMatches(input, expected) {
  if (!expected || typeof input !== 'string') return false;
  const hash = value => crypto.createHash('sha256').update(value).digest();
  return crypto.timingSafeEqual(hash(input), hash(expected));
}

function recordItem(row) {
  if (!row || row.deleted_at) return null;
  const { room_code, created_by, deleted_at, created_at, target_id, tags, ...record } = row;
  return { ...record, ...(target_id === undefined ? {} : { targetId: target_id }), tags: JSON.parse(tags || '[]'), createdBy: created_by || row.person };
}

function roundHours(n) {
  return Math.round(n * 100) / 100;
}

function sportMetrics(kmInput, minutesInput) {
  const km = Number(kmInput);
  const minutes = Number(minutesInput);
  if (!Number.isFinite(km) || km < 0.1 || km > 300) throw badRequest('跑步距离须在 0.1–300 km 之间');
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) throw badRequest('跑步时长须在 1–1440 分钟之间');
  return { km: Math.round(km * 100) / 100, minutes: Math.round(minutes) };
}

function savedStudySeconds(data) {
  for (const [value, factor] of [[data.seconds, 1], [data.minutes, 60], [data.hours, 3600]]) {
    const number = Number(value);
    if (Number.isFinite(number) && number > 0) return Math.round(number * factor);
  }
  return 0;
}

function studyMetrics(seconds) {
  const minutes = seconds > 0 ? Math.max(1, Math.round(seconds / 60)) : 0;
  return { seconds, minutes, hours: roundHours(seconds / 3600) };
}

function studyDuration(data, existing) {
  if (existing && data.seconds === undefined && data.minutes === undefined && data.hours === undefined) {
    return studyMetrics(savedStudySeconds(existing));
  }

  let rawSeconds;
  if (data.seconds !== undefined) rawSeconds = Number(data.seconds);
  else if (data.minutes !== undefined) rawSeconds = Number(data.minutes) * 60;
  else rawSeconds = Number(data.hours) * 3600;

  if (!Number.isFinite(rawSeconds) || rawSeconds < 60 || rawSeconds > 16 * 3600) {
    if (data.source === 'pomodoro' && rawSeconds < 60) throw badRequest('专注不足 60 秒，暂不记入学习记录');
    throw badRequest('学习时长须在 1 分钟至 16 小时之间');
  }
  return studyMetrics(Math.round(rawSeconds));
}

class RunningRepository {
  constructor(db, { roomPasscode = '', ownerPasscode = '' } = {}) {
    this.db = db;
    this.roomPasscode = roomPasscode;
    this.ownerPasscode = ownerPasscode;
  }

  runTx(fn, begin = 'BEGIN IMMEDIATE') {
    this.db.exec(begin);
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  ensureRoom(roomCode = 'default') {
    seedRoom(this.db, roomCode);
    return this.db.prepare('SELECT * FROM rooms WHERE code = ?').get(roomCode);
  }

  bumpVersion(roomCode, action = 'state-updated', payload = {}, opId = '') {
    const nowIso = new Date().toISOString();
    this.db.prepare('UPDATE rooms SET version = COALESCE(version, 1) + 1, updated_at = ? WHERE code = ?').run(nowIso, roomCode);
    const row = this.db.prepare('SELECT version FROM rooms WHERE code = ?').get(roomCode);
    const rev = row ? row.version : 1;
    this.db.prepare('INSERT INTO room_changes (room_code, rev, op_id, action, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(roomCode, rev, String(opId || ''), action, JSON.stringify(payload), nowIso);
    this.db.prepare('DELETE FROM room_changes WHERE room_code = ? AND rev < ?').run(roomCode, rev - 999);
    return rev;
  }

  tokenKey(token) {
    return crypto.createHmac('sha256', token)
      .update(JSON.stringify([this.roomPasscode, this.ownerPasscode])).digest('hex');
  }

  verifySession(roomCode, token) {
    if (typeof token !== 'string' || !/^ms_[a-f0-9]{64}$/.test(token)) return null;
    return this.db.prepare('SELECT person, role, expires_at AS expiresAt FROM member_sessions WHERE token = ? AND room_code = ? AND expires_at > ?')
      .get(this.tokenKey(token), roomCode, Date.now()) || null;
  }

  issueSession(roomCode, personHint, passcode, token) {
    const owner = secretMatches(passcode, this.ownerPasscode);
    if (!owner && (this.roomPasscode || this.ownerPasscode) && !secretMatches(passcode, this.roomPasscode)) {
      const error = new Error('房间口令无效');
      error.statusCode = 401;
      error.code = 'INVALID_PASSCODE';
      throw error;
    }
    return this.runTx(() => {
      const room = this.ensureRoom(roomCode);
      const person = owner ? room.name : String(personHint || '').trim();
      if (!person || person.length > 16 || /[\u0000-\u001f\u007f]/.test(person) ||
          ['__proto__', 'constructor', 'prototype'].includes(person)) throw badRequest('姓名须为 1–16 个有效字符');
      if (!owner && person === room.name && (this.roomPasscode || this.ownerPasscode)) {
        throw forbiddenError('房主姓名须使用房主口令登录');
      }
      const newToken = 'ms_' + crypto.randomBytes(32).toString('hex');
      const now = Date.now();
      const role = owner ? 'owner' : 'member';
      const expiresAt = now + 30 * 86400000;
      this.db.prepare('DELETE FROM member_sessions WHERE room_code = ? AND (expires_at <= ? OR token = ?)').run(
        roomCode, now, this.tokenKey(typeof token === 'string' && token ? token : '-')
      );
      this.db.prepare('INSERT INTO member_sessions (token, room_code, person, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(this.tokenKey(newToken), roomCode, person, role, new Date(now).toISOString(), expiresAt);
      return { token: newToken, person, role, expiresAt };
    });
  }

  getChangesSince(roomCode, since, requestingPerson, { limit = 100, includeSnapshot = false } = {}) {
    return this.runTx(() => {
      const room = this.db.prepare('SELECT version FROM rooms WHERE code = ?').get(roomCode);
      const rev = room.version;
      const rows = this.db.prepare('SELECT rev, op_id, action, payload_json, created_at FROM room_changes WHERE room_code = ? AND rev > ? ORDER BY rev LIMIT ?')
        .all(roomCode, since, limit);
      const changes = rows.map(row => {
        let operationId = row.op_id;
        if (operationId.startsWith('[')) {
          try {
            const scope = JSON.parse(operationId);
            if (Array.isArray(scope) && scope.length === 4) operationId = scope[3];
          } catch {
            // Older clients could use arbitrary strings as their operation IDs.
          }
        }
        return { rev: row.rev, operationId, action: row.action, payload: JSON.parse(row.payload_json), createdAt: row.created_at };
      });
      const nextSince = changes.at(-1)?.rev ?? since;
      const resetRequired = since < 1 || since > rev || changes.some((change, i) =>
        change.rev !== since + i + 1 || change.action === 'state-updated'
      ) || (changes.length < limit && nextSince < rev);
      return {
        roomCode, sinceRev: since, rev, hasChanges: rev !== since,
        changes: resetRequired || includeSnapshot ? [] : changes,
        nextSince: includeSnapshot ? rev : resetRequired ? since : nextSince,
        hasMore: !resetRequired && !includeSnapshot && nextSince < rev,
        resetRequired: !includeSnapshot && resetRequired,
        state: includeSnapshot ? this.getState(roomCode, requestingPerson) : null
      };
    }, includeSnapshot ? 'BEGIN IMMEDIATE' : 'BEGIN');
  }

  getLeaderboard(roomCode, period = '本月', metric = '综合积分', requestingPerson = null) {
    const st = this.getState(roomCode, requestingPerson);
    const lb = computeLeaderboard(st, period, metric);
    return {
      roomCode,
      rev: st.dataVersion,
      ...lb
    };
  }

  backupBeforeDestructive(roomCode, tag = 'auto') {
    try {
      const dbFileRow = this.db.prepare('PRAGMA database_list').all().find(x => x.name === 'main');
      if (!dbFileRow || !dbFileRow.file) return null;
      const bdir = path.join(path.dirname(dbFileRow.file), 'backups');
      if (!fs.existsSync(bdir)) fs.mkdirSync(bdir, { recursive: true, mode: 0o700 });
      const dst = path.join(bdir, `running-${roomCode}-${tag}-${Date.now()}.sqlite`);
      const escaped = dst.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escaped}'`);
      return dst;
    } catch {
      return null;
    }
  }

  getProcessedOp(roomCode, opId) {
    if (!opId) return null;
    const row = this.db.prepare('SELECT result_json FROM processed_ops WHERE room_code = ? AND op_id = ?').get(roomCode, String(opId));
    if (!row) return null;
    try { return JSON.parse(row.result_json); } catch { return null; }
  }

  saveProcessedOp(roomCode, opId, resultObj) {
    if (!opId) return;
    this.db.prepare(`
      INSERT OR REPLACE INTO processed_ops (room_code, op_id, result_json, created_at)
      VALUES (?, ?, ?, ?)
    `).run(roomCode, String(opId), JSON.stringify(resultObj), new Date().toISOString());
  }

  getStudyTargets(roomCode, person) {
    const records = this.db.prepare('SELECT target_id, seconds, minutes, hours FROM records_study WHERE room_code = ? AND person = ? AND deleted_at IS NULL').all(roomCode, person);
    const secondsByTarget = new Map();
    for (const record of records) {
      secondsByTarget.set(record.target_id, (secondsByTarget.get(record.target_id) || 0) + savedStudySeconds(record));
    }
    return this.db.prepare('SELECT * FROM study_targets WHERE room_code = ? ORDER BY sort_order ASC, id ASC').all(roomCode).map(t => ({
      id: t.id,
      title: t.title,
      category: t.category,
      targetHours: t.target_hours,
      doneHours: Math.max(0, roundHours((t.base_hours || 0) + (secondsByTarget.get(t.id) || 0) / 3600)),
      baseHours: t.base_hours || 0,
      color: t.color,
      deadline: t.deadline,
      archived: Boolean(t.archived)
    }));
  }

  getState(roomCode = 'default', requestingPerson = null) {
    const room = this.ensureRoom(roomCode);
    const viewer = requestingPerson || room.name;

    const targets = this.getStudyTargets(roomCode, room.name);

    const habits = this.db.prepare('SELECT * FROM habits WHERE room_code = ? ORDER BY sort_order ASC, id ASC').all(roomCode).map(h => ({
      id: h.id,
      title: h.title,
      tag: h.tag,
      icon: h.icon,
      archived: Boolean(h.archived)
    }));

    const sportLikes = new Set(
      this.db.prepare('SELECT record_id FROM record_likes WHERE room_code = ? AND kind = ? AND person = ?')
        .all(roomCode, 'sport', viewer).map(r => r.record_id)
    );
    const studyLikes = new Set(
      this.db.prepare('SELECT record_id FROM record_likes WHERE room_code = ? AND kind = ? AND person = ?')
        .all(roomCode, 'study', viewer).map(r => r.record_id)
    );

    const sportRecords = this.db.prepare('SELECT * FROM records_sport WHERE room_code = ? AND deleted_at IS NULL ORDER BY date DESC, time DESC, id DESC').all(roomCode).map(r => ({
      id: r.id,
      person: r.person,
      date: r.date,
      time: r.time,
      km: r.km,
      minutes: r.minutes,
      feel: r.feel,
      note: r.note,
      tags: JSON.parse(r.tags || '[]'),
      photo: r.photo,
      source: r.source || 'manual',
      version: r.version || 1,
      createdBy: r.created_by || r.person,
      likes: r.likes,
      liked: sportLikes.has(r.id)
    }));

    const studyRecords = this.db.prepare('SELECT * FROM records_study WHERE room_code = ? AND deleted_at IS NULL ORDER BY date DESC, time DESC, id DESC').all(roomCode).map(r => {
      return {
        id: r.id,
        person: r.person,
        date: r.date,
        time: r.time,
        ...studyMetrics(savedStudySeconds(r)),
        focus: r.focus,
        targetId: r.target_id,
        subject: r.subject,
        note: r.note,
        tags: JSON.parse(r.tags || '[]'),
        photo: r.photo,
        source: r.source || 'manual',
        version: r.version || 1,
        createdBy: r.created_by || r.person,
        likes: r.likes,
        liked: studyLikes.has(r.id)
      };
    });

    const habitLogs = {};
    const memberHabitLogs = Object.create(null);
    const rawLogs = this.db.prepare('SELECT * FROM habit_logs WHERE room_code = ?').all(roomCode);
    for (const log of rawLogs) {
      const arr = JSON.parse(log.habit_ids || '[]');
      if (log.person === room.name) {
        habitLogs[log.date] = arr;
      } else {
        if (!memberHabitLogs[log.person]) memberHabitLogs[log.person] = {};
        memberHabitLogs[log.person][log.date] = arr;
      }
    }

    let sportDatePlan = {};
    let studyDatePlan = {};
    try { sportDatePlan = JSON.parse(room.sport_date_plan || '{}'); } catch {}
    try { studyDatePlan = JSON.parse(room.study_date_plan || '{}'); } catch {}

    return {
      version: 1,
      dataVersion: room.version || 1,
      teamSeeded: true,
      soloPurged: true,
      roomCode: room.code,
      name: room.name,
      goal: room.goal,
      days: JSON.parse(room.days || '[1,2,6,0]'),
      studyGoal: room.study_goal,
      studyDays: JSON.parse(room.study_days || '[1,2,3,4,5,6]'),
      sportDatePlan,
      studyDatePlan,
      members: JSON.parse(room.members || '[]'),
      studyTargets: targets,
      habits,
      habitLogs,
      memberHabitLogs,
      records: sportRecords,
      studyRecords
    };
  }

  linkHabitAction(roomCode, person, date) {
    const existing = this.db.prepare('SELECT habit_ids FROM habit_logs WHERE room_code = ? AND person = ? AND date = ?').get(roomCode, person, date);
    let arr = [];
    if (existing) {
      try { arr = JSON.parse(existing.habit_ids || '[]'); } catch { arr = []; }
    }
    if (!arr.includes('hb-3')) {
      arr.push('hb-3');
      this.db.prepare(`
        INSERT INTO habit_logs (room_code, person, date, habit_ids)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(room_code, person, date) DO UPDATE SET habit_ids = excluded.habit_ids
      `).run(roomCode, person, date, JSON.stringify(arr));
    }
  }

  addSportRecord(roomCode, data) {
    const room = this.ensureRoom(roomCode);
    const opId = data.operationId || data.idempotencyKey;

    return this.runTx(() => {
      const prev = this.getProcessedOp(roomCode, opId);
      if (prev) return { ...prev, deduplicated: true };

      const { km, minutes } = sportMetrics(data.km, data.minutes);
      const date = data.date ?? today();
      if (!isValidDateStr(date)) throw badRequest('日期格式须为 YYYY-MM-DD');

      const id = Number(data.id) || Date.now();
      const time = String(data.time || '06:10').slice(0, 5);
      const feel = Math.max(0, Math.min(4, Number(data.feel ?? 3)));
      const person = String(data.person || room.name || '帅哥').trim();
      if (!person) throw badRequest('打卡人不能为空');
      const note = String(data.note || '').trim().slice(0, 300);
      const tags = JSON.stringify(Array.isArray(data.tags) ? data.tags : []);
      const photo = String(data.photo || '');
      const source = String(data.source || 'manual');
      const nowIso = new Date().toISOString();

      const existingById = this.db.prepare('SELECT id FROM records_sport WHERE id = ?').get(id);
      const finalId = existingById ? Math.max(Date.now(), this.db.prepare('SELECT MAX(id) + 1 AS next FROM records_sport').get().next) : id;
      this.db.prepare(`
        INSERT INTO records_sport (id, room_code, person, date, time, km, minutes, feel, note, tags, photo, source, likes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(finalId, roomCode, person, date, time, km, minutes, feel, note, tags, photo, source, nowIso);

      const record = { id: finalId, person, date, time, km, minutes, feel, note, tags: JSON.parse(tags), photo, source, likes: 0, liked: false };
      const nextVersion = this.ensureRoom(roomCode).version + 1;
      this.db.prepare('UPDATE records_sport SET version = ?, created_by = ? WHERE room_code = ? AND id = ?')
        .run(nextVersion, data.createdBy || person, roomCode, finalId);
      record.version = nextVersion;
      record.createdBy = data.createdBy || person;
      this.linkHabitAction(roomCode, person, date);
      const habitIds = this.getHabitLogsForPerson(roomCode, person, date);
      const version = this.bumpVersion(roomCode, 'sport-record-added', { record, habitLog: { person, date, habitIds } }, opId);
      this.markItem(roomCode, 'habit', JSON.stringify([person, date]), version);
      this.saveProcessedOp(roomCode, opId, { record, version });
      return { record, version };
    });
  }

  updateSportRecord(roomCode, id, data, actor = null) {
    this.ensureRoom(roomCode);
    return this.runTx(() => {
      const opId = data.operationId || data.idempotencyKey;
      if (opId) {
        const prev = this.getProcessedOp(roomCode, opId);
        if (prev) return { ...prev, deduplicated: true };
      }
      const recId = Number(id);
      const existing = this.db.prepare('SELECT * FROM records_sport WHERE room_code = ? AND id = ? AND deleted_at IS NULL').get(roomCode, recId);
      if (!existing) throw badRequest('未找到该运动记录');
      if (existing && actor && actor.role !== 'owner' && actor.person !== existing.person && actor.person !== (existing.created_by || existing.person)) {
        throw forbiddenError('只能编辑本人或由你代记的打卡记录');
      }
      requireVersion(data.baseVersion, existing?.version ?? null, recordItem(existing));

      const { km, minutes } = sportMetrics(
        data.km === undefined ? existing.km : data.km,
        data.minutes === undefined ? existing.minutes : data.minutes
      );
      const date = data.date !== undefined ? String(data.date) : existing.date;
      const time = data.time !== undefined ? String(data.time).slice(0, 5) : existing.time;
      const feel = data.feel !== undefined ? Math.max(0, Math.min(4, Number(data.feel))) : existing.feel;
      const note = data.note !== undefined ? String(data.note).trim().slice(0, 300) : existing.note;
      const tags = data.tags !== undefined ? JSON.stringify(Array.isArray(data.tags) ? data.tags : []) : existing.tags;

      if (!isValidDateStr(date)) throw badRequest('日期格式不正确');

      const nextRecVer = this.ensureRoom(roomCode).version + 1;
      this.db.prepare(`
        UPDATE records_sport
        SET date = ?, time = ?, km = ?, minutes = ?, feel = ?, note = ?, tags = ?, version = ?
        WHERE room_code = ? AND id = ?
      `).run(date, time, km, minutes, feel, note, tags, nextRecVer, roomCode, recId);
      const record = {
        id: recId, person: existing.person, date, time, km, minutes, feel, note,
        tags: JSON.parse(tags), photo: existing.photo, source: existing.source || 'manual', likes: existing.likes, version: nextRecVer
      };
      const version = this.bumpVersion(roomCode, 'sport-record-updated', { record }, opId);
      const out = { record, version };
      if (opId) this.saveProcessedOp(roomCode, opId, out);
      return out;
    });
  }

  deleteSportRecord(roomCode, id, data = {}, actor = null) {
    this.ensureRoom(roomCode);
    const opId = data?.operationId;
    return this.runTx(() => {
      if (opId) {
        const prev = this.getProcessedOp(roomCode, opId);
        if (prev) return { ...prev, deduplicated: true };
      }
      const existing = this.db.prepare('SELECT * FROM records_sport WHERE room_code = ? AND id = ?').get(roomCode, Number(id));
      if (existing && actor && actor.role !== 'owner' && actor.person !== existing.person && actor.person !== (existing.created_by || existing.person)) {
        throw forbiddenError('只能删除本人或由你代记的打卡记录');
      }
      requireVersion(data.baseVersion, existing?.version ?? null, recordItem(existing));
      this.db.prepare('DELETE FROM records_sport WHERE room_code = ? AND id = ?').run(roomCode, Number(id));
      this.db.prepare('DELETE FROM record_likes WHERE room_code = ? AND kind = ? AND record_id = ?').run(roomCode, 'sport', Number(id));
      const version = this.bumpVersion(roomCode, 'sport-record-deleted', { id: Number(id) }, opId);
      const out = { version };
      if (opId) this.saveProcessedOp(roomCode, opId, out);
      return out;
    });
  }

  addStudyRecord(roomCode, data) {
    const room = this.ensureRoom(roomCode);
    const opId = data.operationId || data.sessionId || data.idempotencyKey;

    return this.runTx(() => {
      const prev = this.getProcessedOp(roomCode, opId);
      if (prev) return { ...prev, deduplicated: true };

      const source = String(data.source || 'manual');
      const { seconds, minutes, hours } = studyDuration(data);

      const date = data.date ?? today();
      if (!isValidDateStr(date)) throw badRequest('日期格式须为 YYYY-MM-DD');

      const id = Number(data.id) || Date.now();
      const time = String(data.time || '09:00').slice(0, 5);
      const focus = Math.max(0, Math.min(4, Number(data.focus ?? 3)));
      const targetId = String(data.targetId || 'st-1');
      const subject = String(data.subject || '自主学习').trim() || '自主学习';
      const person = String(data.person || room.name || '帅哥').trim();
      if (!person) throw badRequest('打卡人不能为空');
      const note = String(data.note || '').trim().slice(0, 300);
      const tags = JSON.stringify(Array.isArray(data.tags) ? data.tags : []);
      const photo = String(data.photo || '');
      const nowIso = new Date().toISOString();

      const existingById = this.db.prepare('SELECT id FROM records_study WHERE id = ?').get(id);
      const finalId = existingById ? Math.max(Date.now(), this.db.prepare('SELECT MAX(id) + 1 AS next FROM records_study').get().next) : id;
      this.db.prepare(`
        INSERT INTO records_study (id, room_code, person, date, time, hours, minutes, seconds, focus, target_id, subject, note, tags, photo, source, likes, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      `).run(finalId, roomCode, person, date, time, hours, minutes, seconds, focus, targetId, subject, note, tags, photo, source, nowIso);

      const record = { id: finalId, person, date, time, hours, minutes, seconds, focus, targetId, subject, note, tags: JSON.parse(tags), photo, source, likes: 0, liked: false };
      const nextVersion = this.ensureRoom(roomCode).version + 1;
      this.db.prepare('UPDATE records_study SET version = ?, created_by = ? WHERE room_code = ? AND id = ?')
        .run(nextVersion, data.createdBy || person, roomCode, finalId);
      record.version = nextVersion;
      record.createdBy = data.createdBy || person;
      this.linkHabitAction(roomCode, person, date);
      const habitIds = this.getHabitLogsForPerson(roomCode, person, date);
      const version = this.bumpVersion(roomCode, 'study-record-added', { record, habitLog: { person, date, habitIds } }, opId);
      this.markItem(roomCode, 'habit', JSON.stringify([person, date]), version);
      this.saveProcessedOp(roomCode, opId, { record, version });
      return { record, version };
    });
  }

  updateStudyRecord(roomCode, id, data, actor = null) {
    this.ensureRoom(roomCode);
    return this.runTx(() => {
      const opId = data.operationId || data.idempotencyKey;
      if (opId) {
        const prev = this.getProcessedOp(roomCode, opId);
        if (prev) return { ...prev, deduplicated: true };
      }
      const recId = Number(id);
      const existing = this.db.prepare('SELECT * FROM records_study WHERE room_code = ? AND id = ? AND deleted_at IS NULL').get(roomCode, recId);
      if (!existing) throw badRequest('未找到该学习记录');
      if (existing && actor && actor.role !== 'owner' && actor.person !== existing.person && actor.person !== (existing.created_by || existing.person)) {
        throw forbiddenError('只能编辑本人或由你代记的打卡记录');
      }
      requireVersion(data.baseVersion, existing?.version ?? null, recordItem(existing));

      const { seconds, minutes, hours } = studyDuration(data, existing);
      const date = data.date !== undefined ? String(data.date) : existing.date;
      const time = data.time !== undefined ? String(data.time).slice(0, 5) : existing.time;
      const focus = data.focus !== undefined ? Math.max(0, Math.min(4, Number(data.focus))) : existing.focus;
      const targetId = data.targetId !== undefined ? String(data.targetId) : existing.target_id;
      const subject = data.subject !== undefined ? String(data.subject).trim() : existing.subject;
      const note = data.note !== undefined ? String(data.note).trim().slice(0, 300) : existing.note;
      const tags = data.tags !== undefined ? JSON.stringify(Array.isArray(data.tags) ? data.tags : []) : existing.tags;

      if (!isValidDateStr(date)) throw badRequest('日期格式不正确');

      const nextRecVer = this.ensureRoom(roomCode).version + 1;
      this.db.prepare(`
        UPDATE records_study
        SET date = ?, time = ?, hours = ?, minutes = ?, seconds = ?, focus = ?, target_id = ?, subject = ?, note = ?, tags = ?, version = ?
        WHERE room_code = ? AND id = ?
      `).run(date, time, hours, minutes, seconds, focus, targetId, subject, note, tags, nextRecVer, roomCode, recId);

      const record = {
        id: recId, person: existing.person, date, time, hours, minutes, seconds, focus, targetId, subject, note,
        tags: JSON.parse(tags), photo: existing.photo, source: existing.source || 'manual', likes: existing.likes, version: nextRecVer
      };
      const version = this.bumpVersion(roomCode, 'study-record-updated', { record }, opId);
      const out = { record, version };
      if (opId) this.saveProcessedOp(roomCode, opId, out);
      return out;
    });
  }

  deleteStudyRecord(roomCode, id, data = {}, actor = null) {
    this.ensureRoom(roomCode);
    const opId = data?.operationId;
    return this.runTx(() => {
      if (opId) {
        const prev = this.getProcessedOp(roomCode, opId);
        if (prev) return { ...prev, deduplicated: true };
      }
      const existing = this.db.prepare('SELECT * FROM records_study WHERE room_code = ? AND id = ?').get(roomCode, Number(id));
      if (existing && actor && actor.role !== 'owner' && actor.person !== existing.person && actor.person !== (existing.created_by || existing.person)) {
        throw forbiddenError('只能删除本人或由你代记的打卡记录');
      }
      requireVersion(data.baseVersion, existing?.version ?? null, recordItem(existing));
      this.db.prepare('DELETE FROM records_study WHERE room_code = ? AND id = ?').run(roomCode, Number(id));
      this.db.prepare('DELETE FROM record_likes WHERE room_code = ? AND kind = ? AND record_id = ?').run(roomCode, 'study', Number(id));
      const version = this.bumpVersion(roomCode, 'study-record-deleted', { id: Number(id) }, opId);
      const out = { version };
      if (opId) this.saveProcessedOp(roomCode, opId, out);
      return out;
    });
  }

  toggleLike(roomCode, kind, recordId, person, opId = null) {
    this.ensureRoom(roomCode);
    const table = kind === 'study' ? 'records_study' : 'records_sport';

    return this.runTx(() => {
      if (opId) {
        const prev = this.getProcessedOp(roomCode, opId);
        if (prev) return { ...prev, deduplicated: true };
      }
      if (!this.db.prepare('SELECT 1 FROM ' + table + ' WHERE room_code = ? AND id = ? AND deleted_at IS NULL').get(roomCode, Number(recordId))) {
        throw badRequest('记录不存在');
      }
      const existing = this.db.prepare('SELECT 1 FROM record_likes WHERE room_code = ? AND kind = ? AND record_id = ? AND person = ?').get(roomCode, kind, Number(recordId), person);
      let out;
      if (existing) {
        this.db.prepare('DELETE FROM record_likes WHERE room_code = ? AND kind = ? AND record_id = ? AND person = ?').run(roomCode, kind, Number(recordId), person);
        this.db.prepare(`UPDATE ${table} SET likes = MAX(0, likes - 1) WHERE room_code = ? AND id = ?`).run(roomCode, Number(recordId));
        const row = this.db.prepare(`SELECT likes FROM ${table} WHERE room_code = ? AND id = ?`).get(roomCode, Number(recordId));
        const version = this.bumpVersion(roomCode, 'record-liked', { kind, id: Number(recordId), person, liked: false, likes: row.likes }, opId);
        out = { liked: false, likes: row ? row.likes : 0, version };
      } else {
        const nowIso = new Date().toISOString();
        this.db.prepare('INSERT INTO record_likes (room_code, kind, record_id, person, created_at) VALUES (?, ?, ?, ?, ?)').run(roomCode, kind, Number(recordId), person, nowIso);
        this.db.prepare(`UPDATE ${table} SET likes = likes + 1 WHERE room_code = ? AND id = ?`).run(roomCode, Number(recordId));
        const row = this.db.prepare(`SELECT likes FROM ${table} WHERE room_code = ? AND id = ?`).get(roomCode, Number(recordId));
        const version = this.bumpVersion(roomCode, 'record-liked', { kind, id: Number(recordId), person, liked: true, likes: row.likes }, opId);
        out = { liked: true, likes: row ? row.likes : 1, version };
      }
      if (opId) this.saveProcessedOp(roomCode, opId, out);
      return out;
    });
  }

  addStudyTarget(roomCode, data) {
    this.ensureRoom(roomCode);
    const id = data.id || 'st-' + Date.now();
    const title = String(data.title || '').trim();
    if (!title) throw badRequest('目标名称不能为空');
    const category = String(data.category || '综合').trim();
    const targetHours = Number(data.targetHours) || 30;
    const doneHours = Number(data.doneHours) || 0;
    const color = data.color || '#203f91';
    const deadline = data.deadline || '本月';
    const maxOrder = this.db.prepare('SELECT MAX(sort_order) as m FROM study_targets WHERE room_code = ?').get(roomCode);
    const sortOrder = (maxOrder && maxOrder.m ? maxOrder.m : 0) + 1;

    this.db.prepare(`
      INSERT INTO study_targets (id, room_code, title, category, target_hours, done_hours, base_hours, color, deadline, archived, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    `).run(id, roomCode, title, category, targetHours, doneHours, doneHours, color, deadline, sortOrder);
    const version = this.bumpVersion(roomCode);

    return { id, title, category, targetHours, doneHours, baseHours: doneHours, color, deadline, archived: false, version };
  }

  updateStudyTarget(roomCode, id, data) {
    const room = this.ensureRoom(roomCode);
    const existing = this.db.prepare('SELECT * FROM study_targets WHERE room_code = ? AND id = ?').get(roomCode, id);
    if (!existing) throw badRequest('未找到该学习目标');
    const title = data.title !== undefined ? String(data.title).trim() : existing.title;
    if (!title) throw badRequest('目标名称不能为空');
    const category = data.category !== undefined ? String(data.category).trim() : existing.category;
    const targetHours = data.targetHours !== undefined ? Math.max(1, Number(data.targetHours)) : existing.target_hours;
    const deadline = data.deadline !== undefined ? String(data.deadline).trim() : existing.deadline;
    const archived = data.archived !== undefined ? (data.archived ? 1 : 0) : (existing.archived || 0);

    this.db.prepare(`
      UPDATE study_targets
      SET title = ?, category = ?, target_hours = ?, deadline = ?, archived = ?
      WHERE room_code = ? AND id = ?
    `).run(title, category, targetHours, deadline, archived, roomCode, id);
    const version = this.bumpVersion(roomCode);
    return {
      target: this.getStudyTargets(roomCode, room.name).find(t => t.id === id),
      version
    };
  }

  deleteStudyTarget(roomCode, id) {
    this.db.prepare('DELETE FROM study_targets WHERE room_code = ? AND id = ?').run(roomCode, id);
    const version = this.bumpVersion(roomCode);
    return { version };
  }

  addHabit(roomCode, data) {
    this.ensureRoom(roomCode);
    const id = data.id || 'hb-' + Date.now();
    const title = String(data.title || '').trim();
    if (!title) throw badRequest('习惯名称不能为空');
    const tag = String(data.tag || '自律').trim();
    const icon = String(data.icon || 'bolt').trim();
    const maxOrder = this.db.prepare('SELECT MAX(sort_order) as m FROM habits WHERE room_code = ?').get(roomCode);
    const sortOrder = (maxOrder && maxOrder.m ? maxOrder.m : 0) + 1;

    this.db.prepare(`
      INSERT INTO habits (id, room_code, title, tag, icon, archived, sort_order)
      VALUES (?, ?, ?, ?, ?, 0, ?)
    `).run(id, roomCode, title, tag, icon, sortOrder);
    const version = this.bumpVersion(roomCode);

    return { id, title, tag, icon, archived: false, version };
  }

  updateHabit(roomCode, id, data) {
    const existing = this.db.prepare('SELECT * FROM habits WHERE room_code = ? AND id = ?').get(roomCode, id);
    if (!existing) throw badRequest('未找到该自律习惯');
    const title = data.title !== undefined ? String(data.title).trim() : existing.title;
    if (!title) throw badRequest('习惯名称不能为空');
    const tag = data.tag !== undefined ? String(data.tag).trim() : existing.tag;
    const archived = data.archived !== undefined ? (data.archived ? 1 : 0) : (existing.archived || 0);
    const sortOrder = data.sortOrder !== undefined ? Number(data.sortOrder) : existing.sort_order;
    this.db.prepare('UPDATE habits SET title = ?, tag = ?, archived = ?, sort_order = ? WHERE room_code = ? AND id = ?')
      .run(title, tag, archived, sortOrder, roomCode, id);
    const version = this.bumpVersion(roomCode);
    return { habit: { id, title, tag, icon: existing.icon, archived: Boolean(archived) }, version };
  }

  reorderHabits(roomCode, ids) {
    if (!Array.isArray(ids)) throw badRequest('排序列表格式不正确');
    return this.runTx(() => {
      const upd = this.db.prepare('UPDATE habits SET sort_order = ? WHERE room_code = ? AND id = ?');
      ids.forEach((id, i) => upd.run(i + 1, roomCode, String(id)));
      const version = this.bumpVersion(roomCode);
      return { version };
    });
  }

  deleteHabit(roomCode, id) {
    return this.runTx(() => {
      this.db.prepare('DELETE FROM habits WHERE room_code = ? AND id = ?').run(roomCode, id);
      const version = this.bumpVersion(roomCode);
      this.db.prepare('UPDATE rooms SET sync_floor = ? WHERE code = ?').run(version, roomCode);
      return { version };
    });
  }

  getHabitLogsForPerson(roomCode, person, date) {
    const room = this.ensureRoom(roomCode);
    const p = person || room.name;
    const d = date || today();
    const row = this.db.prepare('SELECT habit_ids FROM habit_logs WHERE room_code = ? AND person = ? AND date = ?').get(roomCode, p, d);
    if (!row) return [];
    try { return JSON.parse(row.habit_ids || '[]'); } catch { return []; }
  }

  markItem(roomCode, scope, key, version) {
    this.db.prepare('INSERT OR REPLACE INTO item_revisions (room_code, scope, item_key, rev) VALUES (?, ?, ?, ?)')
      .run(roomCode, scope, key, version);
  }

  itemVersion(room, scope, key) {
    const item = this.db.prepare('SELECT rev FROM item_revisions WHERE room_code = ? AND scope = ? AND item_key = ?')
      .get(room.code, scope, key);
    return Math.max(room.sync_floor, scope === 'plan' ? room.plan_floor : 1, item?.rev || 1);
  }

  updateHabitLogs(roomCode, person, date, data) {
    requireDate(date);
    return this.runTx(() => {
      const room = this.ensureRoom(roomCode);
      const prev = this.getProcessedOp(roomCode, data.operationId);
      if (prev) return { ...prev, deduplicated: true };
      const key = JSON.stringify([person, date]);
      const current = this.getHabitLogsForPerson(roomCode, person, date);
      requireVersion(data.baseVersion, room.version, { person, date, habitIds: current }, this.itemVersion(room, 'habit', key));
      let habitIds = data.habitIds;
      if (habitIds === undefined && typeof data.habitId === 'string') {
        habitIds = current.filter(id => id !== data.habitId);
        if (data.completed !== false) habitIds.push(data.habitId);
      }
      if (!Array.isArray(habitIds) || habitIds.length > 200 || habitIds.some(id => typeof id !== 'string' || !id || id.length > 100)) {
        throw badRequest('habitIds 须为有效习惯 ID 数组');
      }
      habitIds = [...new Set(habitIds)];
      if (habitIds.length) {
        this.db.prepare(`
          INSERT INTO habit_logs (room_code, person, date, habit_ids) VALUES (?, ?, ?, ?)
          ON CONFLICT(room_code, person, date) DO UPDATE SET habit_ids = excluded.habit_ids
        `).run(roomCode, person, date, JSON.stringify(habitIds));
      } else {
        this.db.prepare('DELETE FROM habit_logs WHERE room_code = ? AND person = ? AND date = ?').run(roomCode, person, date);
      }
      const item = { person, date, habitIds };
      const version = this.bumpVersion(roomCode, 'habit-logs-updated', item, data.operationId);
      this.markItem(roomCode, 'habit', key, version);
      const result = { ...item, version };
      this.saveProcessedOp(roomCode, data.operationId, result);
      return result;
    });
  }

  updatePlans(roomCode, data, kind, date) {
    return this.runTx(() => {
      const room = this.ensureRoom(roomCode);
      const prev = this.getProcessedOp(roomCode, data.operationId);
      if (prev) return { ...prev, deduplicated: true };
      const plans = {
        goal: room.goal, days: JSON.parse(room.days), studyGoal: room.study_goal, studyDays: JSON.parse(room.study_days),
        sportDatePlan: JSON.parse(room.sport_date_plan), studyDatePlan: JSON.parse(room.study_date_plan)
      };
      let item;
      const key = kind ? kind + ':' + date : null;
      if (kind) {
        if (!['sport', 'study'].includes(kind)) throw badRequest('无效计划类型');
        requireDate(date);
        const map = plans[kind + 'DatePlan'];
        item = { kind, date, planned: map[date] ?? null };
        requireVersion(data.baseVersion, room.version, item, this.itemVersion(room, 'plan', key));
        if (data.planned === null) delete map[date];
        else if (typeof data.planned === 'boolean') map[date] = data.planned;
        else throw badRequest('planned 须为布尔值');
        item.planned = data.planned;
      } else {
        requireVersion(data.baseVersion, room.version, plans);
        for (const field of ['goal', 'studyGoal']) {
          if (data[field] === undefined) continue;
          if (!Number.isFinite(data[field]) || data[field] < 0 || data[field] > 100000) throw badRequest('计划目标超出范围');
          plans[field] = data[field];
        }
        for (const field of ['days', 'studyDays']) {
          if (data[field] === undefined) continue;
          if (!Array.isArray(data[field]) || data[field].length > 7 ||
              data[field].some(day => !Number.isInteger(day) || day < 0 || day > 6)) throw badRequest('每周计划须使用 0–6 的星期下标');
          plans[field] = [...new Set(data[field])];
        }
        for (const field of ['sportDatePlan', 'studyDatePlan']) {
          if (data[field] === undefined) continue;
          const map = data[field];
          if (!map || typeof map !== 'object' || Array.isArray(map)) throw badRequest('逐日计划格式无效');
          for (const [day, planned] of Object.entries(map)) {
            requireDate(day);
            if (typeof planned !== 'boolean') throw badRequest('逐日计划须为布尔值');
          }
          plans[field] = map;
        }
      }
      this.db.prepare(`
        UPDATE rooms SET goal = ?, days = ?, study_goal = ?, study_days = ?, sport_date_plan = ?, study_date_plan = ? WHERE code = ?
      `).run(plans.goal, JSON.stringify(plans.days), plans.studyGoal, JSON.stringify(plans.studyDays),
        JSON.stringify(plans.sportDatePlan), JSON.stringify(plans.studyDatePlan), roomCode);
      const version = this.bumpVersion(roomCode, kind ? 'plan-date-updated' : 'plans-updated', item || plans, data.operationId);
      if (kind) this.markItem(roomCode, 'plan', key, version);
      else this.db.prepare('UPDATE rooms SET plan_floor = ? WHERE code = ?').run(version, roomCode);
      const result = { ...(item ? { item } : { plans }), version };
      this.saveProcessedOp(roomCode, data.operationId, result);
      return result;
    });
  }

  addMember(roomCode, name) {
    return this.runTx(() => {
      const room = this.ensureRoom(roomCode);
      const members = JSON.parse(room.members || '[]');
      const trimmed = String(name || '').trim();
      if (trimmed && !members.includes(trimmed) && trimmed !== room.name) {
        members.push(trimmed);
        this.db.prepare('UPDATE rooms SET members = ?, updated_at = ? WHERE code = ?').run(
          JSON.stringify(members),
          new Date().toISOString(),
          roomCode
        );
        this.bumpVersion(roomCode);
      }
      return members;
    });
  }

  removeMember(roomCode, name) {
    return this.runTx(() => {
      const room = this.ensureRoom(roomCode);
      let members = JSON.parse(room.members || '[]');
      members = members.filter(m => m !== name);
      this.db.prepare('UPDATE rooms SET members = ?, updated_at = ? WHERE code = ?').run(
        JSON.stringify(members),
        new Date().toISOString(),
        roomCode
      );
      this.bumpVersion(roomCode);
      return members;
    });
  }

  renamePerson(roomCode, oldName, newName, opId = null) {
    if (opId) { const prev = this.getProcessedOp(roomCode, opId); if (prev) return { ...prev, deduplicated: true }; }
    const room = this.ensureRoom(roomCode);
    const trimmedOld = String(oldName || room.name || '').trim();
    const trimmedNew = String(newName || '').trim();
    if (!trimmedNew) throw badRequest('新名字不能为空');

    return this.runTx(() => {
      if (room.name === trimmedNew || JSON.parse(room.members || '[]').includes(trimmedNew) ||
          this.db.prepare('SELECT 1 FROM member_sessions WHERE room_code = ? AND person = ? AND expires_at > ?')
            .get(roomCode, trimmedNew, Date.now())) throw badRequest('该成员名称已在使用');
      if (room.name === trimmedOld) {
        this.db.prepare('UPDATE rooms SET name = ?, updated_at = ? WHERE code = ?').run(
          trimmedNew,
          new Date().toISOString(),
          roomCode
        );
      }

      let members = JSON.parse(room.members || '[]');
      if (members.includes(trimmedOld)) {
        members = members.map(m => (m === trimmedOld ? trimmedNew : m));
        this.db.prepare('UPDATE rooms SET members = ?, updated_at = ? WHERE code = ?').run(
          JSON.stringify(members),
          new Date().toISOString(),
          roomCode
        );
      }

      this.db.prepare('UPDATE records_sport SET created_by = ? WHERE room_code = ? AND created_by = ?').run(trimmedNew, roomCode, trimmedOld);
      this.db.prepare('UPDATE records_study SET created_by = ? WHERE room_code = ? AND created_by = ?').run(trimmedNew, roomCode, trimmedOld);
      this.db.prepare('UPDATE records_sport SET person = ? WHERE room_code = ? AND person = ?').run(trimmedNew, roomCode, trimmedOld);
      this.db.prepare('UPDATE records_study SET person = ? WHERE room_code = ? AND person = ?').run(trimmedNew, roomCode, trimmedOld);
      this.db.prepare('UPDATE habit_logs SET person = ? WHERE room_code = ? AND person = ?').run(trimmedNew, roomCode, trimmedOld);
      this.db.prepare('UPDATE record_likes SET person = ? WHERE room_code = ? AND person = ?').run(trimmedNew, roomCode, trimmedOld);
      this.db.prepare('UPDATE member_sessions SET person = ? WHERE room_code = ? AND person = ?').run(trimmedNew, roomCode, trimmedOld);
      const version = this.bumpVersion(roomCode);
      this.db.prepare('UPDATE rooms SET sync_floor = ? WHERE code = ?').run(version, roomCode);

      const out = { oldName: trimmedOld, newName: trimmedNew, name: trimmedNew, version };
      if (opId) this.saveProcessedOp(roomCode, opId, out);
      return out;
    });
  }

  audit(roomCode, actor, action) {
    this.db.prepare('INSERT INTO room_security_audit (room_code, actor, action, created_at) VALUES (?, ?, ?, ?)')
      .run(roomCode, actor, action, new Date().toISOString());
  }

  clearRecords(roomCode, actor = '') {
    this.ensureRoom(roomCode);
    this.backupBeforeDestructive(roomCode, 'clear');
    return this.runTx(() => {
      this.audit(roomCode, actor, 'clear');
      this.db.prepare('DELETE FROM processed_ops WHERE room_code = ?').run(roomCode);
      this.db.prepare('DELETE FROM records_sport WHERE room_code = ?').run(roomCode);
      this.db.prepare('DELETE FROM records_study WHERE room_code = ?').run(roomCode);
      this.db.prepare('DELETE FROM record_likes WHERE room_code = ?').run(roomCode);
      const version = this.bumpVersion(roomCode);
      return { version };
    });
  }

  importState(roomCode, raw, actor = '') {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.records) || !Array.isArray(raw.studyRecords || [])) {
      throw badRequest('导入数据格式不正确：缺少必要的记录列表');
    }
    const nowIso = new Date().toISOString();
    for (const map of [raw.sportDatePlan, raw.studyDatePlan]) {
      if (map === undefined) continue;
      if (!map || typeof map !== 'object' || Array.isArray(map)) throw badRequest('导入计划格式无效');
      for (const [date, planned] of Object.entries(map)) {
        requireDate(date);
        if (typeof planned !== 'boolean') throw badRequest('导入计划须为布尔值');
      }
    }

    const name = String(raw.name || '帅哥').trim();
    if (!name || name.length > 16) throw badRequest('导入失败：用户名无效');
    const goal = Number.isFinite(raw.goal) ? Number(raw.goal) : 245;
    const days = JSON.stringify(Array.isArray(raw.days) ? raw.days : [1, 2, 6, 0]);
    const studyGoal = Number.isFinite(raw.studyGoal) ? Number(raw.studyGoal) : 120;
    const studyDays = JSON.stringify(Array.isArray(raw.studyDays) ? raw.studyDays : [1, 2, 3, 4, 5, 6]);
    const members = JSON.stringify(Array.isArray(raw.members) ? raw.members : DEFAULT_MEMBERS);
    const sportDatePlan = JSON.stringify(raw.sportDatePlan && typeof raw.sportDatePlan === 'object' ? raw.sportDatePlan : {});
    const studyDatePlan = JSON.stringify(raw.studyDatePlan && typeof raw.studyDatePlan === 'object' ? raw.studyDatePlan : {});

    this.backupBeforeDestructive(roomCode, 'import');
    return this.runTx(() => {
      this.audit(roomCode, actor, 'import');
      this.db.prepare(`
        INSERT INTO rooms (code, name, goal, days, study_goal, study_days, members, sport_date_plan, study_date_plan, version, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(code) DO UPDATE SET
          name = excluded.name,
          goal = excluded.goal,
          days = excluded.days,
          study_goal = excluded.study_goal,
          study_days = excluded.study_days,
          members = excluded.members,
          sport_date_plan = excluded.sport_date_plan,
          study_date_plan = excluded.study_date_plan,
          updated_at = excluded.updated_at
      `).run(roomCode, name, goal, days, studyGoal, studyDays, members, sportDatePlan, studyDatePlan, nowIso, nowIso);

      this.db.prepare('DELETE FROM records_sport WHERE room_code = ?').run(roomCode);
      this.db.prepare('DELETE FROM records_study WHERE room_code = ?').run(roomCode);
      this.db.prepare('DELETE FROM study_targets WHERE room_code = ?').run(roomCode);
      this.db.prepare('DELETE FROM habits WHERE room_code = ?').run(roomCode);
      this.db.prepare('DELETE FROM habit_logs WHERE room_code = ?').run(roomCode);
      this.db.prepare('DELETE FROM record_likes WHERE room_code = ?').run(roomCode);

      if (Array.isArray(raw.habits)) {
        const ins = this.db.prepare('INSERT INTO habits (id, room_code, title, tag, icon, archived, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)');
        raw.habits.forEach((h, i) => {
          ins.run(h.id || 'hb-' + (i + 1), roomCode, h.title || '习惯项', h.tag || '行动', h.icon || 'bolt', h.archived ? 1 : 0, i + 1);
        });
      }

      if (Array.isArray(raw.records)) {
        const ins = this.db.prepare('INSERT INTO records_sport (id, room_code, person, date, time, km, minutes, feel, note, tags, photo, source, likes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        raw.records.forEach(r => {
          requireDate(r.date ?? today());
          const rid = Number(r.id);
          if (!Number.isFinite(rid)) throw badRequest('运动记录 ID 无效');
          ins.run(rid, roomCode, r.person || name, r.date ?? today(), r.time || '06:10', Number(r.km) || 5, Number(r.minutes) || 30, Number(r.feel ?? 3), r.note || '', JSON.stringify(r.tags || []), r.photo || '', r.source || 'manual', Number(r.likes || 0), nowIso);
        });
      }

      const secondsByTarget = new Map();
      if (Array.isArray(raw.studyRecords)) {
        const ins = this.db.prepare('INSERT INTO records_study (id, room_code, person, date, time, hours, minutes, seconds, focus, target_id, subject, note, tags, photo, source, likes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        raw.studyRecords.forEach(s => {
          requireDate(s.date ?? today());
          const sid = Number(s.id);
          if (!Number.isFinite(sid)) throw badRequest('学习记录 ID 无效');
          const { seconds, minutes, hours } = studyMetrics(savedStudySeconds(s) || 90 * 60);
          const person = s.person || name;
          const targetId = s.targetId || 'st-1';
          ins.run(sid, roomCode, person, s.date ?? today(), s.time || '09:00', hours, minutes, seconds, Number(s.focus ?? 3), targetId, s.subject || '自习', s.note || '', JSON.stringify(s.tags || []), s.photo || '', s.source || 'manual', Number(s.likes || 0), nowIso);
          if (person === name) secondsByTarget.set(targetId, (secondsByTarget.get(targetId) || 0) + seconds);
        });
      }

      if (Array.isArray(raw.studyTargets)) {
        const ins = this.db.prepare('INSERT INTO study_targets (id, room_code, title, category, target_hours, done_hours, base_hours, color, deadline, archived, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        raw.studyTargets.forEach((t, i) => {
          const id = t.id || 'st-' + (i + 1);
          const linkedHours = (secondsByTarget.get(id) || 0) / 3600;
          const baseHours = Number.isFinite(t.baseHours) ? t.baseHours : Math.max(0, roundHours((Number(t.doneHours) || 0) - linkedHours));
          const doneHours = Math.max(0, roundHours(baseHours + linkedHours));
          ins.run(id, roomCode, t.title || '学习目标', t.category || '自选', Number(t.targetHours) || 30, doneHours, baseHours, t.color || '#203f91', t.deadline || '本月', t.archived ? 1 : 0, i + 1);
        });
      }

      const insHl = this.db.prepare('INSERT INTO habit_logs (room_code, person, date, habit_ids) VALUES (?, ?, ?, ?)');
      if (raw.habitLogs && typeof raw.habitLogs === 'object') {
        Object.entries(raw.habitLogs).forEach(([d, arr]) => {
          requireDate(d);
          insHl.run(roomCode, name, d, JSON.stringify(Array.isArray(arr) ? arr : []));
        });
      }
      if (raw.memberHabitLogs && typeof raw.memberHabitLogs === 'object') {
        Object.entries(raw.memberHabitLogs).forEach(([member, dates]) => {
          if (dates && typeof dates === 'object') {
            Object.entries(dates).forEach(([d, arr]) => {
              requireDate(d);
              insHl.run(roomCode, member, d, JSON.stringify(Array.isArray(arr) ? arr : []));
            });
          }
        });
      }

      const version = this.bumpVersion(roomCode);
      for (const table of ['records_sport', 'records_study']) {
        this.db.prepare('UPDATE ' + table + ' SET version = ? WHERE room_code = ?').run(version, roomCode);
      }
      this.db.prepare('UPDATE rooms SET sync_floor = ? WHERE code = ?').run(version, roomCode);
      this.db.prepare('DELETE FROM processed_ops WHERE room_code = ?').run(roomCode);
      this.db.prepare("DELETE FROM member_sessions WHERE room_code = ? AND (role <> 'owner' OR person <> ?)").run(roomCode, name);
      return { version };
    });
  }

  getStats() {
    const rooms = this.db.prepare('SELECT COUNT(*) as c FROM rooms').get().c;
    const sportRecords = this.db.prepare('SELECT COUNT(*) as c FROM records_sport').get().c;
    const studyRecords = this.db.prepare('SELECT COUNT(*) as c FROM records_study').get().c;
    const studyTargets = this.db.prepare('SELECT COUNT(*) as c FROM study_targets').get().c;
    const habits = this.db.prepare('SELECT COUNT(*) as c FROM habits').get().c;
    return { rooms, sportRecords, studyRecords, studyTargets, habits };
  }
}

module.exports = { RunningRepository };
