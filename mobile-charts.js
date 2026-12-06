/* sigmaMobileCharts · Plan 3 mobile chart readability / touch / DPR module (zero-build, no deps).
   Loads before app.js (defer, document order). Mounts window.sigmaMobileCharts.
   Does not modify app.js / CSS / HTML; all chart fixes are runtime DOM enhancements. */
(() => {
  'use strict';

  const MIN_FONT_PX = 12;
  const MIN_HIT_DIAMETER_PX = 32;
  const NARROW_MAX_PX = 520;
  const X_TICK_MIN_GAP_PX = 34;

  const KIND_GEOM = {
    bar7: { w: 420, h: 156 },
    comp28: { w: 620, h: 264 },
    dualaxis: { w: 540, h: 186 },
    slimbar: { w: 440, h: 158 },
    spline: { w: 440, h: 164 },
    departure: { w: 420, h: 84 }
  };

  function getChartMetrics(containerWidth, kind) {
    const g = KIND_GEOM[kind]
      || (kind && typeof kind === 'object' ? { w: Number(kind.vbW || kind.w) || 540, h: Number(kind.vbH || kind.h) || 186 } : null)
      || KIND_GEOM.dualaxis;
    const cw = Math.max(200, Number(containerWidth) || 0);
    const scale = cw / g.w;
    const narrow = cw <= NARROW_MAX_PX && scale < 0.98;
    return {
      kind: typeof kind === 'string' ? kind : 'custom',
      containerWidth: cw,
      vbW: g.w,
      vbH: g.h,
      scale,
      narrow,
      minFontUnits: narrow ? MIN_FONT_PX / scale : 0,
      hitRadiusUnits: narrow ? (MIN_HIT_DIAMETER_PX / 2) / scale : 11,
      xTickMinGapPx: X_TICK_MIN_GAP_PX
    };
  }

  function getCanvasDpr(kind) {
    const dpr = window.devicePixelRatio || 1;
    const cap = (kind === 'particles' || kind === 'combo') ? 1.5 : 2;
    return Math.min(dpr, cap);
  }

  function palette() {
    return window.sigmaTheme && typeof window.sigmaTheme.palette === 'function'
      ? window.sigmaTheme.palette()
      : null;
  }
  function isCockpit() {
    return !!(window.sigmaTheme && window.sigmaTheme.isCockpit && window.sigmaTheme.isCockpit());
  }

  /* ---------- SVG chart enhancement ---------- */

  const CHART_SEL = 'svg.line-chart, svg.rd-svg-chart';
  const NODE_SEL = 'g[data-chart-node], g[data-point], g.rd-spline-node';
  const COL_SEL = 'g.bar-col[data-action], g.rd-bar-col[data-action]';
  const HIT_CIRCLE_SEL = NODE_SEL.split(', ').map(s => s + ' > circle[fill="transparent"]').join(', ');
  const WARM_FILLS = {
    '#c63b21': 'sport', '#e5492b': 'sport',
    '#203f91': 'study',
    '#5c5b54': 'inkMuted', '#57564f': 'inkMuted', '#1a1a18': 'ink', '#6e6d65': 'inkDim'
  };

  const svgState = new WeakMap();

  function remember(state, el, prop) {
    if (state.items.some(it => it.el === el && it.prop === prop)) return;
    state.items.push({ el, prop, orig: el.style[prop] || '' });
  }
  function setStyle(state, el, prop, value) {
    remember(state, el, prop);
    el.style[prop] = value;
  }
  function restore(svg) {
    const state = svgState.get(svg);
    if (!state) return;
    if (state.viewBox !== null) svg.setAttribute('viewBox', state.viewBox);
    for (const it of state.items) {
      if (it.orig) it.el.style[it.prop] = it.orig;
      else it.el.style.removeProperty(it.prop.replace(/[A-Z]/g, m => '-' + m.toLowerCase()));
    }
    svg.querySelectorAll('circle[data-smc-orig-r]').forEach(c => {
      c.setAttribute('r', c.getAttribute('data-smc-orig-r'));
      c.removeAttribute('data-smc-orig-r');
    });
    state.items.length = 0;
    state.viewBox = null;
  }

  function textPriority(t) {
    const cls = (t.getAttribute('class') || '') + ' ' + (t.parentElement ? (t.parentElement.getAttribute('class') || '') : '');
    if (/is-active|is-selected|is-sel-lbl/.test(cls)) return 0;
    if (/x-tick-lbl|bar-x-main|axis-tick|axis-title|rd-axis-txt/.test(cls)) return 1;
    if (/bar-date/.test(cls)) return 3;
    if (/bar-val/.test(cls)) return 2;
    const anchor = t.getAttribute('text-anchor') || '';
    return anchor === 'middle' ? 2 : 1;
  }

  function boxOf(t) {
    try {
      const b = t.getBBox();
      if (!b.width && !b.height) return null;
      return { x: b.x - 1, y: b.y - 1, w: b.width + 2, h: b.height + 2, el: t };
    } catch { return null; }
  }
  function overlaps(a, b) {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  }

  function pointerToSvg(svg, clientX, clientY) {
    const ctm = svg.getScreenCTM();
    if (!ctm) return null;
    const inv = ctm.inverse();
    if (typeof DOMPoint === 'function') return new DOMPoint(clientX, clientY).matrixTransform(inv);
    const p = svg.createSVGPoint();
    p.x = clientX; p.y = clientY;
    return p.matrixTransform(inv);
  }

  function buildCandidates(svg, scale) {
    const out = [];
    svg.querySelectorAll(NODE_SEL).forEach(g => {
      const c = g.querySelector('circle[fill="transparent"]') || g.querySelector('circle');
      if (!c) return;
      out.push({ g, x: Number(c.getAttribute('cx')) || 0, y: Number(c.getAttribute('cy')) || 0, col: false, reach: Math.max(16 / scale, 11) });
    });
    svg.querySelectorAll(COL_SEL).forEach(g => {
      const r = g.querySelector('rect');
      if (!r) return;
      const x = Number(r.getAttribute('x')) || 0;
      const w = Number(r.getAttribute('width')) || 0;
      const y = Number(r.getAttribute('y')) || 0;
      const h = Number(r.getAttribute('height')) || 0;
      out.push({ g, x: x + w / 2, y: y + h / 2, col: true, colY0: y, colY1: y + h, reach: Math.max(16 / scale, w / 2 + 2) });
    });
    return out;
  }

  function attachRetarget(svg) {
    const state = svgState.get(svg);
    if (state.listener) return;
    state.listener = e => {
      if (!e.isTrusted) return;
      if (e.target.closest && e.target.closest('.chart-end-tag')) return;
      const vb = svg.viewBox && svg.viewBox.baseVal;
      const rw = svg.getBoundingClientRect().width;
      if (!vb || !vb.width || !rw) return;
      const scale = rw / vb.width;
      if (scale >= 0.98 || rw > NARROW_MAX_PX) return;
      const p = pointerToSvg(svg, e.clientX, e.clientY);
      if (!p) return;
      const candidates = buildCandidates(svg, scale);
      if (!candidates.length) return;
      let best = null, bestD = Infinity;
      for (const c of candidates) {
        const d = c.col
          ? (p.y >= c.colY0 - 6 && p.y <= c.colY1 + 6 ? Math.abs(p.x - c.x) : Infinity)
          : Math.hypot(p.x - c.x, p.y - c.y);
        if (d < bestD) { bestD = d; best = c; }
      }
      if (!best || bestD > best.reach) return;
      const current = e.target.closest ? e.target.closest(NODE_SEL + ', ' + COL_SEL) : null;
      if (current === best.g) return;
      e.preventDefault();
      e.stopPropagation();
      best.g.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    };
    svg.addEventListener('click', state.listener, true);
  }

  function enhanceSvg(svg) {
    const vb = svg.viewBox && svg.viewBox.baseVal;
    if (!vb || !vb.width || !vb.height) return;
    if (!svgState.has(svg)) svgState.set(svg, { items: [], viewBox: null, listener: null });
    const state = svgState.get(svg);
    restore(svg);

    const renderW = svg.getBoundingClientRect().width;
    if (!renderW) return;
    const baseScale = renderW / vb.width;
    if (renderW > NARROW_MAX_PX || baseScale >= 0.98) {
      svg.removeAttribute('data-smc-enhanced');
      return;
    }

    const origViewBox = svg.getAttribute('viewBox');
    let scale = baseScale;

    const endTags = [...svg.querySelectorAll('g.chart-end-tag')];
    if (scale < 0.85) endTags.forEach(g => setStyle(state, g, 'display', 'none'));

    const crosshair = svg.querySelector('#chart-crosshair-layer');
    if (crosshair && scale < 0.85) {
      crosshair.querySelectorAll('rect').forEach(r => {
        setStyle(state, r, 'display', 'none');
        const t = r.nextElementSibling;
        if (t && t.tagName && t.tagName.toLowerCase() === 'text') setStyle(state, t, 'display', 'none');
      });
    }

    const texts = [...svg.querySelectorAll('text')].filter(t => {
      if (t.closest('g.chart-end-tag')) return false;
      if (crosshair && crosshair.contains(t)) return false;
      return true;
    });
    const bases = texts.map(t => parseFloat(getComputedStyle(t).fontSize) || 9);

    const applyFonts = () => {
      texts.forEach((t, i) => {
        const target = Math.max(bases[i], MIN_FONT_PX / scale);
        setStyle(state, t, 'fontSize', target.toFixed(2) + 'px');
      });
    };
    applyFonts();

    let boxes = texts.map(boxOf);
    let overL = 0, overR = 0;
    boxes.forEach(b => {
      if (!b) return;
      overL = Math.max(overL, -b.x);
      overR = Math.max(overR, b.x + b.w - vb.width);
    });
    if (overL > 8 || overR > 8) {
      const padL = Math.ceil(Math.max(0, overL)) + 2;
      const padR = Math.ceil(Math.max(0, overR)) + 2;
      state.viewBox = origViewBox;
      svg.setAttribute('viewBox', (-padL) + ' ' + vb.y + ' ' + (vb.width + padL + padR) + ' ' + vb.height);
      scale = renderW / (vb.width + padL + padR);
      applyFonts();
      boxes = texts.map(boxOf);
    }

    const order = texts.map((t, i) => ({ t, b: boxes[i], p: textPriority(t), x: boxes[i] ? boxes[i].x : 0 }))
      .filter(o => o.b)
      .sort((a, b) => a.p - b.p || a.x - b.x);
    const kept = [];
    for (const o of order) {
      if (o.p === 0 || !kept.some(k => overlaps(k, o.b))) kept.push(o.b);
      else setStyle(state, o.t, 'visibility', 'hidden');
    }

    svg.querySelectorAll(HIT_CIRCLE_SEL).forEach(c => {
      const orig = Number(c.getAttribute('r')) || 0;
      const need = (MIN_HIT_DIAMETER_PX / 2) / scale;
      if (need > orig) {
        if (!c.hasAttribute('data-smc-orig-r')) c.setAttribute('data-smc-orig-r', String(orig));
        c.setAttribute('r', need.toFixed(2));
      }
    });

    if (isCockpit()) {
      const pal = palette();
      if (pal) {
        texts.forEach(t => {
          const fill = getComputedStyle(t).fill;
          const hex = rgbToHex(fill);
          const key = hex && WARM_FILLS[hex];
          if (key && pal[key]) setStyle(state, t, 'fill', pal[key]);
        });
        svg.querySelectorAll('path.grid, line.rd-grid-dash').forEach(g => {
          const stroke = rgbToHex(getComputedStyle(g).stroke);
          if (stroke === '#262624' && pal.gridLine) setStyle(state, g, 'stroke', pal.gridLine);
        });
      }
    }

    attachRetarget(svg);
    svg.setAttribute('data-smc-enhanced', '1');
  }

  function rgbToHex(color) {
    const m = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color || '');
    if (!m) return (color || '').toLowerCase();
    return '#' + [m[1], m[2], m[3]].map(n => Number(n).toString(16).padStart(2, '0')).join('');
  }

  function enhance(root) {
    const scope = root || document;
    scope.querySelectorAll(CHART_SEL).forEach(enhanceSvg);
  }

  /* ---------- Year dot-matrix heatmap: tap detail bar (.hm-tap-detail) ---------- */

  const TAP_DATE_KEY = 'smcTapDate';

  function collapseHeatmapDetail(card) {
    if (!card) return;
    const bar = card.querySelector('.hm-tap-detail');
    if (bar) bar.remove();
    delete card.dataset[TAP_DATE_KEY];
    card.querySelectorAll('.rd-dot-cell.is-tapped').forEach(c => c.classList.remove('is-tapped'));
  }

  function cellDayInfo(cell) {
    const ds = cell.dataset;
    let date = ds.date || '';
    let stateTxt = ds.state || '';
    if (!date) {
      const m = /^(\d{4}-\d{2}-\d{2})(?:\s*·\s*(.*))?$/.exec(cell.getAttribute('title') || '');
      if (m) { date = m[1]; stateTxt = stateTxt || m[2] || ''; }
    }
    return {
      date,
      km: ds.km !== undefined ? Number(ds.km) : null,
      min: ds.min !== undefined ? Number(ds.min) : null,
      hb: ds.hb || '',
      state: stateTxt
    };
  }

  function showHeatmapDetail(card, cell) {
    const info = cellDayInfo(cell);
    if (!info.date) return;
    const grid = card.querySelector('.rd-dot-year-grid');
    if (!grid) return;

    if (card.dataset[TAP_DATE_KEY] === info.date) {
      collapseHeatmapDetail(card);
      return;
    }
    collapseHeatmapDetail(card);
    card.dataset[TAP_DATE_KEY] = info.date;
    cell.classList.add('is-tapped');

    const bar = document.createElement('div');
    bar.className = 'hm-tap-detail';
    bar.setAttribute('role', 'status');
    bar.setAttribute('aria-live', 'polite');
    bar.title = '再次点击该日期或点此条可收起';

    const strong = document.createElement('strong');
    strong.textContent = info.date;
    bar.appendChild(strong);

    const seg = (label, value, unit) => {
      const s = document.createElement('span');
      s.appendChild(document.createTextNode(label + ' '));
      const b = document.createElement('b');
      b.textContent = value;
      s.appendChild(b);
      if (unit) s.appendChild(document.createTextNode(' ' + unit));
      bar.appendChild(s);
    };
    seg('运动', info.km === null || isNaN(info.km) ? '—' : info.km.toFixed(1), 'km');
    seg('学习', info.min === null || isNaN(info.min) ? '—' : String(Math.round(info.min)), 'min');
    if (info.hb) seg('自律', info.hb, '');
    if (info.state) {
      const em = document.createElement('em');
      em.textContent = info.state;
      bar.appendChild(em);
    }
    bar.addEventListener('click', () => collapseHeatmapDetail(card));
    grid.insertAdjacentElement('afterend', bar);
  }

  function onHeatmapTap(e) {
    const cell = e.target.closest ? e.target.closest('.rd-dot-year-grid .rd-dot-cell:not(.is-pad)') : null;
    if (!cell) return;
    const card = cell.closest('.rd-dot-year-card');
    if (card) showHeatmapDetail(card, cell);
  }

  /* ---------- runtime styles (warm-theme fallback + touch geometry; cockpit surface styled by yuu's cockpit-pages.css) ---------- */

  function injectStyles() {
    if (document.getElementById('smc-runtime-style')) return;
    const style = document.createElement('style');
    style.id = 'smc-runtime-style';
    style.textContent = [
      '.hm-tap-detail{display:flex;flex-wrap:wrap;align-items:center;gap:6px 12px;margin-top:10px;cursor:pointer;}',
      '.hm-tap-detail b{font-variant-numeric:tabular-nums;}',
      'html:not([data-theme="cockpit"]) .hm-tap-detail{box-sizing:border-box;min-height:44px;padding:8px 12px;border:1px solid rgba(38,38,36,.22);border-radius:12px;background:#faf9f5;color:#262624;font-size:14px;line-height:1.45;overflow-wrap:anywhere;}',
      '.rd-dot-year-grid .rd-dot-cell:not(.is-pad){position:relative;cursor:pointer;touch-action:manipulation;}',
      '.rd-dot-year-grid .rd-dot-cell:not(.is-pad)::after{content:"";position:absolute;inset:-10px;border-radius:50%;}',
      'html[data-theme="cockpit"] .rd-dot-cell.is-tapped{outline:2px solid #fafafa;outline-offset:2px;}',
      'html:not([data-theme="cockpit"]) .rd-dot-cell.is-tapped{outline:2px solid #262624;outline-offset:2px;}'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  /* ---------- bootstrap ---------- */

  let scheduled = false;
  function scheduleEnhance() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      try { enhance(document); } catch (err) { console.warn('[sigmaMobileCharts] enhance failed', err); }
    });
  }

  function boot() {
    injectStyles();
    document.addEventListener('click', onHeatmapTap);

    const observe = el => {
      if (el && typeof MutationObserver === 'function') {
        new MutationObserver(scheduleEnhance).observe(el, { childList: true, subtree: true });
      }
    };
    observe(document.getElementById('page'));
    observe(document.getElementById('modal-root'));

    let resizeTimer = 0;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(scheduleEnhance, 150);
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    window.addEventListener('sigma:themechange', scheduleEnhance);
    scheduleEnhance();
  }

  window.sigmaMobileCharts = {
    version: '1.0.0',
    getChartMetrics,
    getCanvasDpr,
    enhance,
    collapseHeatmapDetail
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
    else boot();
  }
})();