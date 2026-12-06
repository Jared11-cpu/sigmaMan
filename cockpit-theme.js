(function (global) {
  'use strict';

  const STORAGE_KEY = 'sigmaman_theme';
  const DEFAULT_THEME = 'cockpit';
  const THEMES = ['cockpit', 'warm'];
  const THEME_COLOR_META = {
    cockpit: '#09090b',
    warm: '#f2f1e8'
  };

  const PALETTES = {
    cockpit: {
      sport: '#00e599',
      sportDeep: '#059669',
      sportSoft: 'rgba(0,229,153,0.16)',
      study: '#38bdf8',
      studyDeep: '#0284c7',
      studySoft: 'rgba(56,189,248,0.16)',
      gold: '#f59e0b',
      danger: '#f43f5e',
      ink: '#fafafa',
      inkMuted: '#a1a1aa',
      inkDim: '#82828c',
      canvasBg: '#09090b',
      surface: '#111114',
      surface2: '#18181d',
      gridLine: 'rgba(255,255,255,0.08)',
      axisLine: 'rgba(255,255,255,0.14)',
      pixelOff: '#1f1f26',
      pixelOn: '#00e599',
      pixelAccent: '#38bdf8',
      trackFill: '#141418',
      trackStroke: 'rgba(255,255,255,0.16)',
      receiptBg: '#111114',
      receiptBorder: 'rgba(255,255,255,0.12)'
    },
    warm: {
      sport: '#e5492b',
      sportDeep: '#c9391d',
      sportSoft: 'rgba(229,73,43,0.11)',
      study: '#203f91',
      studyDeep: '#172f70',
      studySoft: 'rgba(32,63,145,0.10)',
      gold: '#e4a334',
      danger: '#d92d20',
      ink: '#262624',
      inkMuted: '#58574f',
      inkDim: '#6e6d65',
      canvasBg: '#f2f1e8',
      surface: '#ffffff',
      surface2: '#f7f6ef',
      gridLine: 'rgba(38,38,36,0.10)',
      axisLine: 'rgba(38,38,36,0.55)',
      pixelOff: '#d8d5ca',
      pixelOn: '#e5492b',
      pixelAccent: '#203f91',
      trackFill: '#e8e5d8',
      trackStroke: 'rgba(38,38,36,0.14)',
      receiptBg: '#f7f6ef',
      receiptBorder: '#262624'
    }
  };

  const MEMBER_PALETTES = {
    cockpit: ['#00e599', '#38bdf8', '#f59e0b', '#a855f7', '#f43f5e', '#14b8a6', '#84cc16', '#ec4899'],
    warm: ['#e5492b', '#203f91', '#0f766e', '#c27803', '#7c3aed', '#be185d', '#15803d', '#0369a1']
  };

  function normalizeTheme(mode) {
    return mode === 'warm' ? 'warm' : 'cockpit';
  }

  function readStoredTheme() {
    try {
      if (global.localStorage) {
        const raw = global.localStorage.getItem(STORAGE_KEY);
        if (raw === 'cockpit' || raw === 'warm') return raw;
      }
    } catch {}
    return DEFAULT_THEME;
  }

  function writeStoredTheme(mode) {
    try {
      if (global.localStorage) {
        global.localStorage.setItem(STORAGE_KEY, mode);
      }
    } catch {}
  }

  function syncMetaThemeColor(mode) {
    if (typeof document === 'undefined') return;
    const color = THEME_COLOR_META[mode] || THEME_COLOR_META.cockpit;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) {
      meta.setAttribute('content', color);
    }
  }

  function applyDocumentTheme(mode) {
    if (typeof document === 'undefined') return;
    if (document.documentElement) {
      document.documentElement.dataset.theme = mode;
    }
    syncMetaThemeColor(mode);
  }

  let currentTheme = readStoredTheme();
  applyDocumentTheme(currentTheme);

  let clockObserver = null;
  let domHooksBound = false;

  function injectFallbackStyles() {
    if (typeof document === 'undefined') return;
    if (document.getElementById('ck-theme-runtime-style')) return;
    const host = document.head || document.documentElement;
    if (!host) return;
    const style = document.createElement('style');
    style.id = 'ck-theme-runtime-style';
    style.textContent = [
      ':where(.ck-theme-btn){display:inline-flex;align-items:center;justify-content:center;gap:5px;width:auto;min-width:40px;height:36px;padding:0 10px;border-radius:999px;font-size:12px;font-weight:700;line-height:1;letter-spacing:.02em;white-space:nowrap;border:1px solid currentColor;opacity:.92;}',
      ':where(.ck-theme-btn:hover){opacity:1;}',
      ':where(.ck-theme-btn svg){width:14px;height:14px;flex-shrink:0;display:block;}',
      ':where(.ck-theme-btn-txt){font-size:11.5px;font-weight:700;}',
      '@media (max-width:420px){:where(.ck-theme-btn){padding:0 8px;}:where(.ck-theme-btn-txt){display:none;}}',
      ':where(.ck-live-clock){margin-left:auto;padding:0 12px;align-self:stretch;display:inline-flex;align-items:center;font:700 11.5px/1 var(--mono,monospace);letter-spacing:.08em;font-variant-numeric:tabular-nums;flex-shrink:0;border-left:1px solid rgba(255,255,255,0.12);}',
      ':where(.ck-live-clock[hidden]){display:none!important;}',
      ':where(.ck-theme-seg){display:inline-flex;align-items:center;gap:3px;padding:3px;border-radius:999px;border:1px solid rgba(128,128,128,0.28);flex-shrink:0;}',
      ':where(.ck-theme-opt){padding:6px 11px;border-radius:999px;font-size:12px;font-weight:700;line-height:1.2;white-space:nowrap;opacity:.75;}',
      ':where(.ck-theme-opt.is-active){opacity:1;background:#00e599;color:#09090b;}',
      ':where(html[data-theme="warm"] .ck-theme-opt.is-active){background:#262624;color:#f2f1e8;}'
    ].join('\n');
    host.appendChild(style);
  }

  function themeBtnIconMarkup(isCockpit) {
    if (isCockpit) {
      return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
        + '<path d="M21 12.79A9 9 0 1 1 11.21 3a7 7 0 0 0 9.79 9.79Z"/>'
        + '</svg>';
    }
    return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
      + '<circle cx="12" cy="12" r="4"/>'
      + '<path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>'
      + '</svg>';
  }

  function ensureTopbarToggle() {
    if (typeof document === 'undefined') return null;
    const tools = document.querySelector('.masthead-tools');
    if (!tools) return null;
    let btn = tools.querySelector('.ck-theme-btn');
    if (!btn) {
      btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'icon-button ck-theme-btn';
      btn.setAttribute('data-action', 'toggle-theme');
      btn.addEventListener('click', function () {
        api.toggle();
      });
      const settingsBtn = tools.querySelector('#open-settings');
      if (settingsBtn && settingsBtn.parentNode === tools) {
        tools.insertBefore(btn, settingsBtn);
      } else {
        tools.prepend(btn);
      }
    }
    return btn;
  }

  function syncClockMirrorText() {
    if (typeof document === 'undefined') return;
    const src = document.getElementById('clock');
    const mirror = document.querySelector('.progress-strip .ck-live-clock');
    if (!mirror) return;
    if (src) {
      const nextText = src.textContent || '';
      if (mirror.textContent !== nextText) {
        mirror.textContent = nextText;
      }
    }
    mirror.hidden = currentTheme !== 'cockpit';
  }

  function ensureClockMirror() {
    if (typeof document === 'undefined') return null;
    const strip = document.querySelector('.progress-strip') || document.getElementById('global-progress-strip');
    const src = document.getElementById('clock');
    if (!strip || !src) return null;

    let mirror = strip.querySelector('.ck-live-clock');
    if (!mirror) {
      mirror = document.createElement('time');
      mirror.className = 'ck-live-clock';
      mirror.setAttribute('aria-label', '当前北京时间');
      strip.appendChild(mirror);
    }

    syncClockMirrorText();

    if (!clockObserver && typeof MutationObserver !== 'undefined') {
      clockObserver = new MutationObserver(syncClockMirrorText);
      clockObserver.observe(src, { childList: true, characterData: true, subtree: true });
    }
    return mirror;
  }

  function syncControls() {
    if (typeof document === 'undefined') return;
    const isCk = currentTheme === 'cockpit';
    const btn = ensureTopbarToggle() || document.querySelector('.ck-theme-btn');
    if (btn) {
      btn.dataset.themeMode = currentTheme;
      btn.setAttribute('aria-pressed', String(isCk));
      btn.setAttribute(
        'aria-label',
        isCk ? '切换界面主题，当前：暗黑竞技舱（点击切换为原版暖白）' : '切换界面主题，当前：原版暖白（点击切换为暗黑竞技舱）'
      );
      btn.setAttribute(
        'title',
        isCk ? '当前：暗黑竞技舱 · 点击切换原版暖白' : '当前：原版暖白 · 点击切换暗黑竞技舱'
      );
      btn.classList.toggle('is-cockpit', isCk);
      btn.classList.toggle('is-warm', !isCk);
      btn.innerHTML = themeBtnIconMarkup(isCk)
        + '<span class="ck-theme-btn-txt">' + (isCk ? '暗黑' : '暖白') + '</span>';
    }

    const stateNote = document.getElementById('ck-settings-theme-state');
    if (stateNote) {
      stateNote.textContent = isCk
        ? '当前：暗黑竞技舱（高对比深夜遥测模式）'
        : '当前：原版暖白（经典纸感日报模式）';
    }
    const opts = document.querySelectorAll('[data-sigma-theme-set]');
    for (let i = 0; i < opts.length; i++) {
      const opt = opts[i];
      const active = opt.getAttribute('data-sigma-theme-set') === currentTheme;
      opt.classList.toggle('is-active', active);
      opt.setAttribute('aria-pressed', String(active));
    }

    ensureClockMirror();
    syncClockMirrorText();
  }

  function initDomEnhancements() {
    injectFallbackStyles();
    syncMetaThemeColor(currentTheme);
    ensureTopbarToggle();
    ensureClockMirror();
    syncControls();

    if (!domHooksBound && typeof document !== 'undefined') {
      domHooksBound = true;
      document.addEventListener('click', function (ev) {
        const target = ev.target && ev.target.closest ? ev.target.closest('[data-sigma-theme-set]') : null;
        if (!target) return;
        const nextMode = target.getAttribute('data-sigma-theme-set');
        if (nextMode === 'cockpit' || nextMode === 'warm') {
          api.set(nextMode);
        }
      });
    }
  }

  const api = {
    STORAGE_KEY: STORAGE_KEY,
    THEMES: THEMES.slice(),

    get: function () {
      return currentTheme;
    },

    isCockpit: function () {
      return currentTheme === 'cockpit';
    },

    set: function (mode) {
      const next = normalizeTheme(mode);
      currentTheme = next;
      writeStoredTheme(next);
      applyDocumentTheme(next);
      syncControls();
      try {
        if (typeof global.dispatchEvent === 'function' && typeof global.CustomEvent === 'function') {
          global.dispatchEvent(new global.CustomEvent('sigma:themechange', { detail: { theme: next } }));
        }
      } catch {}
      return next;
    },

    toggle: function () {
      return api.set(api.isCockpit() ? 'warm' : 'cockpit');
    },

    palette: function () {
      const src = PALETTES[currentTheme] || PALETTES.cockpit;
      return Object.assign({}, src);
    },

    memberPalette: function () {
      const src = MEMBER_PALETTES[currentTheme] || MEMBER_PALETTES.cockpit;
      return src.slice();
    },

    renderSettingsToggleHtml: function () {
      const isCk = api.isCockpit();
      return '<div class="ck-settings-row ck-settings-theme-row" data-sigma-theme-control>'
        + '<div class="ck-settings-row-info">'
        + '<strong>界面主题</strong>'
        + '<small id="ck-settings-theme-state">'
        + (isCk ? '当前：暗黑竞技舱（高对比深夜遥测模式）' : '当前：原版暖白（经典纸感日报模式）')
        + '</small>'
        + '</div>'
        + '<div class="ck-theme-seg" role="group" aria-label="界面主题切换">'
        + '<button type="button" class="ck-theme-opt' + (isCk ? ' is-active' : '') + '" data-sigma-theme-set="cockpit" aria-pressed="' + String(isCk) + '">暗黑竞技舱</button>'
        + '<button type="button" class="ck-theme-opt' + (!isCk ? ' is-active' : '') + '" data-sigma-theme-set="warm" aria-pressed="' + String(!isCk) + '">原版暖白</button>'
        + '</div>'
        + '</div>';
    },

    syncControls: syncControls
  };

  global.sigmaTheme = api;

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', initDomEnhancements, { once: true });
    } else {
      initDomEnhancements();
    }
  }

  try {
    if (typeof global.addEventListener === 'function') {
      global.addEventListener('storage', function (ev) {
        if (!ev || ev.key !== STORAGE_KEY) return;
        const synced = normalizeTheme(ev.newValue);
        if (synced === currentTheme) return;
        currentTheme = synced;
        applyDocumentTheme(synced);
        syncControls();
        try {
          global.dispatchEvent(new global.CustomEvent('sigma:themechange', { detail: { theme: synced } }));
        } catch {}
      });
    }
  } catch {}
})(typeof window !== 'undefined' ? window : globalThis);
