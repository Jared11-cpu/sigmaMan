(function (global) {
  'use strict';

  const LAST_INPUT_KEY = 'sigmaman_mobile_ux_last_v1';
  const STYLE_ID = 'ck-mobile-ux-style';
  const SUMMARY_BAR_ID = 'cp-mobile-summary-bar';
  const POPOVER_ID = 'cp-member-popover';

  let lastSummaryPayload = null;
  let memberPopoverOpen = false;
  let undoTimerId = 0;
  let globalListenersBound = false;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function readLastInputs() {
    try {
      if (!global.localStorage) return {};
      const raw = global.localStorage.getItem(LAST_INPUT_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function writeLastInputs(data) {
    try {
      if (!global.localStorage) return false;
      global.localStorage.setItem(LAST_INPUT_KEY, JSON.stringify(data));
      return true;
    } catch {
      return false;
    }
  }

  function recordLastInput(mode, rec) {
    if (!rec || typeof rec !== 'object') return false;
    const store = readLastInputs();
    if (mode === 'study') {
      const mins = Math.max(1, Math.round(Number(rec.minutes) || (Number(rec.hours) || 0) * 60 || (Number(rec.seconds) || 0) / 60));
      if (!Number.isFinite(mins) || mins < 1) return false;
      store.study = { minutes: Math.min(960, mins), updatedAt: Date.now() };
    } else {
      const km = Math.round((Number(rec.km) || 0) * 100) / 100;
      const mins = Math.max(1, Math.round(Number(rec.minutes) || 0));
      if (!Number.isFinite(km) || km < 0.1 || !Number.isFinite(mins) || mins < 1) return false;
      store.sport = { km: Math.min(300, km), minutes: Math.min(1440, mins), updatedAt: Date.now() };
    }
    return writeLastInputs(store);
  }

  function getLastInput(mode) {
    const store = readLastInputs();
    const item = mode === 'study' ? store.study : store.sport;
    return item && typeof item === 'object' ? item : null;
  }

  function injectStyles() {
    if (typeof document === 'undefined') return;
    if (document.getElementById(STYLE_ID)) return;
    const host = document.head || document.documentElement;
    if (!host) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
/* mobile-ux.js runtime styles (theme-aware: cockpit & warm) */
#${SUMMARY_BAR_ID} {
  display: none;
}

@media (max-width: 759px) {
  body:not(.cp-tickers-expanded) .ticker,
  body:not(.cp-tickers-expanded) .blue-ticker,
  body:not(.cp-tickers-expanded) .progress-strip {
    display: none !important;
  }

  #${SUMMARY_BAR_ID} {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 12px;
    margin: 0 0 6px;
    border-radius: 12px;
    background: var(--ck-surface, #f7f6ef);
    border: 1px solid var(--ck-border-strong, rgba(38, 38, 36, 0.16));
    box-shadow: var(--ck-highlight, none);
    font-size: 12px;
    line-height: 1.25;
    position: relative;
    z-index: 12;
  }

  html[data-theme="cockpit"] #${SUMMARY_BAR_ID} {
    background: var(--ck-surface-2, #18181d);
    border-color: var(--ck-border-strong, rgba(255, 255, 255, 0.14));
    color: var(--ck-text, #fafafa);
  }

  .cp-member-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
    max-width: 112px;
    padding: 5px 9px;
    border-radius: 999px;
    border: 1px solid var(--ck-border-strong, rgba(38, 38, 36, 0.2));
    background: var(--ck-surface-2, #ffffff);
    color: var(--ck-text, #262624);
    font-size: 12px;
    font-weight: 700;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  html[data-theme="cockpit"] .cp-member-pill {
    background: var(--ck-surface, #111114);
    color: var(--ck-text, #fafafa);
  }

  .cp-member-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--mclr, var(--ck-sport, #e5492b));
  }

  .cp-member-name {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .cp-member-caret {
    font-size: 10px;
    opacity: 0.7;
  }

  .cp-summary-brief {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 4px 6px;
    border: 0;
    background: transparent;
    color: var(--ck-text-2, #58574f);
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }

  .cp-summary-brief-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .cp-summary-expand-ico {
    flex-shrink: 0;
    font-size: 11px;
    opacity: 0.72;
  }

  .cp-sync-pill {
    flex-shrink: 0;
    font-size: 11px;
    font-weight: 700;
    padding: 3px 8px;
    border-radius: 999px;
  }

  #${POPOVER_ID} {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    right: 0;
    z-index: 60;
    padding: 8px;
    border-radius: 14px;
    background: var(--ck-surface, #ffffff);
    border: 1px solid var(--ck-border-strong, rgba(38, 38, 36, 0.22));
    box-shadow: 0 14px 32px rgba(0, 0, 0, 0.24);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  html[data-theme="cockpit"] #${POPOVER_ID} {
    background: var(--ck-surface-2, #18181d);
    border-color: var(--ck-border-strong, rgba(255, 255, 255, 0.16));
  }

  .cp-member-opt {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    width: 100%;
    padding: 8px 10px;
    border-radius: 10px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--ck-text, #262624);
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }

  .cp-member-opt.is-active {
    background: var(--ck-sport-soft, rgba(229, 73, 43, 0.11));
    border-color: var(--ck-sport, #e5492b);
    font-weight: 700;
  }

  .cp-member-opt-left {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }

  .cp-member-opt-meta {
    font-size: 11px;
    color: var(--ck-text-2, #58574f);
    white-space: nowrap;
  }

  /* Compact home first screen on mobile so core checkin buttons sit cleanly in viewport */
  .home .quote-card {
    margin-bottom: 8px;
    padding-top: 8px;
    padding-bottom: 8px;
  }

  .rd-home-tickers {
    gap: 8px;
    margin-bottom: 10px;
  }
}

/* Check-in form steppers & last-input pill (both mobile & desktop) */
.ck-stepper {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
}

.ck-stepper-btn {
  min-height: 36px;
  min-width: 64px;
  padding: 5px 10px;
  border-radius: 9px;
  border: 1px solid var(--ck-border-strong, rgba(38, 38, 36, 0.22));
  background: var(--ck-surface-2, #f7f6ef);
  color: var(--ck-text, #262624);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  touch-action: manipulation;
}

html[data-theme="cockpit"] .ck-stepper-btn {
  background: var(--ck-surface-hover, #1f1f26);
  color: var(--ck-text, #fafafa);
  border-color: var(--ck-border-strong, rgba(255, 255, 255, 0.16));
}

.ck-stepper-btn:active {
  transform: scale(0.97);
}

.pill.ck-last-btn {
  border-style: dashed;
  font-weight: 700;
}

/* Feedback receipt extra actions */
.fb-actions {
  flex-wrap: wrap;
}

.fb-undo-btn {
  background: var(--ck-danger-soft, rgba(217, 45, 32, 0.12));
  color: var(--ck-danger, #d92d20);
  border: 1px solid var(--ck-danger, #d92d20);
  font-weight: 700;
}

.fb-poster-btn,
.fb-ranking-btn {
  border: 1px solid var(--ck-border-strong, rgba(38, 38, 36, 0.22));
}

/* Settings developer/demo fold */
.ck-settings-dev-group {
  margin-top: 8px;
  border: 1px dashed var(--ck-border-strong, rgba(38, 38, 36, 0.2));
  border-radius: 10px;
  padding: 4px 10px;
}

.ck-settings-dev-summary {
  cursor: pointer;
  font-size: 12px;
  font-weight: 700;
  color: var(--ck-text-2, #58574f);
  padding: 6px 0;
  list-style: none;
}

.ck-settings-dev-summary::-webkit-details-marker {
  display: none;
}

.ck-settings-dev-summary::after {
  content: ' ▾';
  opacity: 0.7;
}

.ck-settings-dev-group[open] .ck-settings-dev-summary::after {
  content: ' ▴';
}

.ck-settings-dev-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 6px;
}
`;
    host.appendChild(style);
  }

  function closeMemberPopover() {
    memberPopoverOpen = false;
    const pop = document.getElementById(POPOVER_ID);
    if (pop) pop.remove();
    const pill = document.querySelector(`#${SUMMARY_BAR_ID} .cp-member-pill`);
    if (pill) pill.setAttribute('aria-expanded', 'false');
  }

  function bindGlobalListeners() {
    if (globalListenersBound || typeof document === 'undefined') return;
    globalListenersBound = true;
    document.addEventListener('click', ev => {
      if (!memberPopoverOpen) return;
      const bar = document.getElementById(SUMMARY_BAR_ID);
      if (bar && !bar.contains(ev.target)) closeMemberPopover();
    });
    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape' && memberPopoverOpen) closeMemberPopover();
    });
  }

  function ensureSummaryBarElement() {
    if (typeof document === 'undefined') return null;
    let bar = document.getElementById(SUMMARY_BAR_ID);
    if (bar) return bar;
    const app = document.getElementById('app');
    if (!app) return null;
    bar = document.createElement('div');
    bar.id = SUMMARY_BAR_ID;
    bar.className = 'cp-mobile-summary-bar';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', '今日状态摘要与成员快切');
    const masthead = app.querySelector('.masthead');
    if (masthead && masthead.nextSibling) {
      app.insertBefore(bar, masthead.nextSibling);
    } else {
      app.prepend(bar);
    }
    return bar;
  }

  function renderMemberPopover(bar, payload) {
    const existing = document.getElementById(POPOVER_ID);
    if (existing) existing.remove();
    const members = Array.isArray(payload.members) && payload.members.length
      ? payload.members
      : [{ name: payload.activeMember || '我', color: '', meta: '' }];
    const pop = document.createElement('div');
    pop.id = POPOVER_ID;
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '切换成员视角');

    pop.innerHTML = members.map(m => {
      const active = m.name === payload.activeMember;
      return '<button type="button" role="menuitemradio" aria-checked="' + active + '" class="cp-member-opt' + (active ? ' is-active' : '') + '" data-ux-member="' + esc(m.name) + '">'
        + '<span class="cp-member-opt-left"><span class="cp-member-dot" style="--mclr:' + esc(m.color || '#e5492b') + '"></span><span>' + esc(m.name) + (m.isSelf ? ' (我)' : '') + '</span></span>'
        + '<span class="cp-member-opt-meta">' + esc(m.meta || (active ? '当前视角' : '切换')) + '</span>'
        + '</button>';
    }).join('')
    + (typeof payload.onAddMember === 'function'
      ? '<button type="button" role="menuitem" class="cp-member-opt" data-ux-add-member="1"><span class="cp-member-opt-left"><span>＋ 邀请同行伙伴</span></span><span class="cp-member-opt-meta">同榜PK</span></button>'
      : '');

    pop.addEventListener('click', ev => {
      const mBtn = ev.target.closest('[data-ux-member]');
      if (mBtn) {
        const chosen = mBtn.dataset.uxMember;
        closeMemberPopover();
        if (typeof payload.onSelectMember === 'function') {
          payload.onSelectMember(chosen);
        } else {
          global.dispatchEvent(new CustomEvent('sigmaman:select-member', { detail: { name: chosen } }));
        }
        return;
      }
      const addBtn = ev.target.closest('[data-ux-add-member]');
      if (addBtn) {
        closeMemberPopover();
        if (typeof payload.onAddMember === 'function') payload.onAddMember();
      }
    });

    bar.appendChild(pop);
    memberPopoverOpen = true;
    const pill = bar.querySelector('.cp-member-pill');
    if (pill) pill.setAttribute('aria-expanded', 'true');
  }

  function syncSummaryBar(payload) {
    injectStyles();
    bindGlobalListeners();
    const bar = ensureSummaryBarElement();
    if (!bar) return null;

    const p = payload && typeof payload === 'object' ? payload : {};
    lastSummaryPayload = p;

    const activeName = p.activeMember || '我';
    const activeColor = p.activeColor || '#e5492b';
    const brief = p.brief || '今日运动与学习日志';
    const syncKey = p.syncKey || 'synced';
    const syncLabel = p.syncLabel || '已同步';
    const expanded = typeof document !== 'undefined' && document.body.classList.contains('cp-tickers-expanded');

    bar.innerHTML = ''
      + '<button type="button" class="cp-member-pill" aria-haspopup="menu" aria-expanded="' + String(memberPopoverOpen) + '" title="切换成员视角">'
      + '<span class="cp-member-dot" style="--mclr:' + esc(activeColor) + '"></span>'
      + '<span class="cp-member-name">' + esc(activeName) + '</span>'
      + '<span class="cp-member-caret" aria-hidden="true">▾</span>'
      + '</button>'
      + '<button type="button" class="cp-summary-brief" aria-expanded="' + String(expanded) + '" title="点击展开或收起顶部滚动播报">'
      + '<span class="cp-summary-brief-text">' + esc(brief) + '</span>'
      + '<span class="cp-summary-expand-ico" aria-hidden="true">' + (expanded ? '▴' : '▾') + '</span>'
      + '</button>'
      + '<span class="cp-sync-pill ck-sync-pill is-' + esc(syncKey) + '">' + esc(syncLabel) + '</span>';

    const memberBtn = bar.querySelector('.cp-member-pill');
    if (memberBtn) {
      memberBtn.addEventListener('click', ev => {
        ev.stopPropagation();
        if (memberPopoverOpen) closeMemberPopover();
        else renderMemberPopover(bar, p);
      });
    }

    const briefBtn = bar.querySelector('.cp-summary-brief');
    if (briefBtn) {
      briefBtn.addEventListener('click', () => {
        const nextExpanded = document.body.classList.toggle('cp-tickers-expanded');
        briefBtn.setAttribute('aria-expanded', String(nextExpanded));
        const ico = briefBtn.querySelector('.cp-summary-expand-ico');
        if (ico) ico.textContent = nextExpanded ? '▴' : '▾';
      });
    }

    const syncPill = bar.querySelector('.cp-sync-pill');
    if (syncPill && typeof p.onSyncClick === 'function') {
      syncPill.style.cursor = 'pointer';
      syncPill.addEventListener('click', () => p.onSyncClick());
    }

    if (memberPopoverOpen) renderMemberPopover(bar, p);
    return bar;
  }

  function dispatchInput(el) {
    if (!el) return;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function enhanceCheckinForm(modalRoot, opts) {
    injectStyles();
    const root = modalRoot || (typeof document !== 'undefined' ? document.getElementById('modal-root') : null);
    if (!root) return;
    const core = root.querySelector('.ck-core');
    if (!core) return;

    const mode = (opts && opts.mode) || (core.classList.contains('ck-study') ? 'study' : 'sport');
    const distInput = core.querySelector('#distance-input');
    const minInput = core.querySelector('#minutes-input');

    // 1. Add +/-0.5 km stepper for distance
    if (distInput && !core.querySelector('.ck-stepper[data-stepper-for="distance"]')) {
      const distLabel = distInput.closest('label') || distInput.parentElement;
      if (distLabel) {
        const stepper = document.createElement('div');
        stepper.className = 'ck-stepper';
        stepper.dataset.stepperFor = 'distance';
        stepper.innerHTML = ''
          + '<button type="button" class="ck-stepper-btn" data-modal="distance-add" data-value="-0.5" aria-label="距离减少 0.5 公里">−0.5 km</button>'
          + '<button type="button" class="ck-stepper-btn" data-modal="distance-add" data-value="0.5" aria-label="距离增加 0.5 公里">+0.5 km</button>';
        stepper.addEventListener('click', () => {
          setTimeout(() => dispatchInput(core.querySelector('#distance-input')), 0);
        });
        distLabel.appendChild(stepper);
      }
    }

    // 2. Add +/-5 min stepper for minutes
    if (minInput && !core.querySelector('.ck-stepper[data-stepper-for="minutes"]')) {
      const minLabel = minInput.closest('label') || minInput.parentElement;
      if (minLabel) {
        const stepper = document.createElement('div');
        stepper.className = 'ck-stepper';
        stepper.dataset.stepperFor = 'minutes';
        stepper.innerHTML = ''
          + '<button type="button" class="ck-stepper-btn" data-modal="minutes-add" data-value="-5" aria-label="时长减少 5 分钟">−5 min</button>'
          + '<button type="button" class="ck-stepper-btn" data-modal="minutes-add" data-value="5" aria-label="时长增加 5 分钟">+5 min</button>';
        stepper.addEventListener('click', () => {
          setTimeout(() => dispatchInput(core.querySelector('#minutes-input')), 0);
        });
        minLabel.appendChild(stepper);
      }
    }

    // 3. Add "同上次" one-tap fill pill inside .ck-quick-pills without altering existing presets
    const quickPills = core.querySelector('.ck-quick-pills');
    const last = getLastInput(mode);
    if (quickPills && last && !quickPills.querySelector('.ck-last-btn')) {
      const label = mode === 'study'
        ? ('同上次 ' + last.minutes + ' 分钟')
        : ('同上次 ' + Number(last.km).toFixed(1) + ' km · ' + last.minutes + ' 分钟');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pill ck-last-btn';
      btn.dataset.uxAction = 'fill-last';
      btn.textContent = label;
      btn.addEventListener('click', () => {
        const dEl = core.querySelector('#distance-input');
        const mEl = core.querySelector('#minutes-input');
        if (mode === 'sport' && dEl && last.km) {
          dEl.value = Number(last.km).toFixed(2);
          dispatchInput(dEl);
        }
        if (mEl && last.minutes) {
          mEl.value = String(last.minutes);
          dispatchInput(mEl);
        }
        btn.classList.add('selected');
      });
      quickPills.appendChild(btn);
    }
  }

  function clearUndoTimer() {
    if (undoTimerId) {
      clearInterval(undoTimerId);
      undoTimerId = 0;
    }
  }

  function enhanceFeedbackReceipt(rootEl, opts, handlers) {
    injectStyles();
    clearUndoTimer();
    const root = rootEl || (typeof document !== 'undefined' ? document.getElementById('feedback-root') : null);
    if (!root) return;
    const actions = root.querySelector('.fb-actions');
    if (!actions) return;

    const h = handlers && typeof handlers === 'object' ? handlers : {};
    const o = opts && typeof opts === 'object' ? opts : {};

    // 1. 5-second Undo button
    if (o.recordKey && typeof h.onUndo === 'function' && !actions.querySelector('.fb-undo-btn')) {
      let remain = 5;
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.className = 'fb-undo-btn';
      undoBtn.dataset.uxAction = 'undo-checkin';
      undoBtn.innerHTML = '撤回本次 (<span class="fb-undo-sec">5</span>s)';
      undoBtn.addEventListener('click', async () => {
        clearUndoTimer();
        undoBtn.disabled = true;
        undoBtn.textContent = '撤回中…';
        try {
          await h.onUndo(o.recordKey, o);
        } catch {
          undoBtn.disabled = false;
          undoBtn.textContent = '撤回本次';
        }
      });
      actions.prepend(undoBtn);

      undoTimerId = setInterval(() => {
        if (!undoBtn.isConnected) {
          clearUndoTimer();
          return;
        }
        remain -= 1;
        if (remain <= 0) {
          clearUndoTimer();
          undoBtn.remove();
          return;
        }
        const secEl = undoBtn.querySelector('.fb-undo-sec');
        if (secEl) secEl.textContent = String(remain);
      }, 1000);
    }

    // 2. Direct "生成战报图" button
    if (typeof h.onPoster === 'function' && !actions.querySelector('.fb-poster-btn')) {
      const posterBtn = document.createElement('button');
      posterBtn.type = 'button';
      posterBtn.className = 'fb-poster-btn';
      posterBtn.dataset.uxAction = 'generate-poster';
      posterBtn.textContent = '生成战报图';
      posterBtn.addEventListener('click', () => h.onPoster(o));
      actions.appendChild(posterBtn);
    }

    // 3. Direct "看排名" button
    if (typeof h.onRanking === 'function' && !actions.querySelector('.fb-ranking-btn')) {
      const rankBtn = document.createElement('button');
      rankBtn.type = 'button';
      rankBtn.className = 'fb-ranking-btn';
      rankBtn.dataset.uxAction = 'go-ranking';
      rankBtn.textContent = '看排名 →';
      rankBtn.addEventListener('click', () => h.onRanking(o));
      actions.appendChild(rankBtn);
    }
  }

  function enhanceSettingsDialog(editorBody) {
    injectStyles();
    const body = editorBody || (typeof document !== 'undefined' ? document.getElementById('editor-body') : null);
    if (!body) return;
    if (body.querySelector('.ck-settings-dev-group')) return;

    const demoBtn = body.querySelector('#open-ppb-demo');
    const demoLink = body.querySelector('a[href="pixel-progress-demo.html"]');
    if (!demoBtn && !demoLink) return;

    const anchor = demoBtn || demoLink;
    const parent = anchor.parentElement;
    if (!parent) return;

    const details = document.createElement('details');
    details.className = 'ck-settings-dev-group';
    if (typeof global.innerWidth === 'number' && global.innerWidth >= 760) {
      details.open = true;
    }

    const summary = document.createElement('summary');
    summary.className = 'ck-settings-dev-summary';
    summary.textContent = '开发者 / 组件演示';

    const inner = document.createElement('div');
    inner.className = 'ck-settings-dev-body';

    parent.insertBefore(details, anchor);
    details.appendChild(summary);
    details.appendChild(inner);
    if (demoBtn) inner.appendChild(demoBtn);
    if (demoLink) inner.appendChild(demoLink);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', injectStyles, { once: true });
    } else {
      injectStyles();
    }
  }

  global.sigmaMobileUX = {
    version: '1.0.0',
    syncSummaryBar,
    recordLastInput,
    getLastInput,
    enhanceCheckinForm,
    enhanceFeedbackReceipt,
    enhanceSettingsDialog,
    closeMemberPopover
  };
})(typeof window !== 'undefined' ? window : globalThis);
