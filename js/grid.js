// js/grid.js — Projection grid panel (signal mode) + position drawer (position mode).
//
// READ-ONLY DISPLAY. This module:
//   • calls exactly one endpoint, POST /api/projection/grid (a read-only projection);
//   • makes NO order calls and never reads from or writes to any order-form input;
//   • does not touch the R:R line, matrix cache, OCO TP buttons, TP input or confirm modal.
// dashboard.js only mounts it (Grid toggle in the cockpit, Project button on position cards).
//
// Dev mock: append ?gridMock=1 to the URL. Fixtures (js/fixtures/grid_samples.js) are
// injected ONLY under that flag, and a small launcher appears so the views can be opened
// without signing in.

(() => {
  'use strict';

  // Mock only on a local dev host — on the public site ?gridMock=1 does nothing.
  // (location.hostname for IPv6 loopback is "[::1]"; accept both spellings.)
  const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  const MOCK       = LOCAL_HOSTS.has(location.hostname)
                  && new URLSearchParams(location.search).get('gridMock') === '1';
  const ASSET_VER  = '20261112b';
  const REFRESH_MS = 30000;
  const GATE       = 1.5;
  const PREF_KEY   = 'svGridPrefs';

  // ── UI prefs (localStorage: drawer vs-mark/vs-cost only) ───────────────────
  // (A legacy "cell" key from the removed $/% toggle is ignored and dropped on next save.)

  function loadPrefs() {
    try {
      const p = JSON.parse(localStorage.getItem(PREF_KEY) || '{}');
      return { vs: p.vs === 'cost' ? 'cost' : 'mark' };
    } catch (e) {
      // Prefs are cosmetic: log and fall back to defaults (no data error to render).
      console.warn('[grid] could not read UI prefs from localStorage; using defaults', e);
      return { vs: 'mark' };
    }
  }

  function savePrefs(p) {
    try {
      localStorage.setItem(PREF_KEY, JSON.stringify({ vs: p.vs }));
    } catch (e) {
      console.warn('[grid] could not save UI prefs to localStorage', e);
    }
  }

  // ── Data layer ─────────────────────────────────────────────────────────────

  let _fixtures = null;
  function loadFixtures() {
    if (!MOCK) return Promise.reject(new Error('grid mock disabled'));
    if (!_fixtures) {
      _fixtures = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'js/fixtures/grid_samples.js?v=' + ASSET_VER;
        s.onload  = () => resolve(window.SV_GRID_FIXTURES);
        s.onerror = () => reject(new Error('could not load js/fixtures/grid_samples.js'));
        document.head.appendChild(s);
      });
    }
    return _fixtures;
  }

  function mockResponse(fx, ctx) {
    if (ctx.position_id === 'mock-error') throw new Error('Mock error — exercising the Retry path');
    let key;
    if (ctx.mode === 'position') key = /nolegs/.test(ctx.position_id) ? 'position_nolegs' : 'position_legs';
    else if (ctx._mock === 'afterclose') key = 'signal_3dte_put_afterclose';
    else key = ctx.contract && ctx.contract.right === 'put' ? 'signal_3dte_put' : 'signal_0dte_call';
    const d = JSON.parse(JSON.stringify(fx[key]));
    // Mock only: a Target $ typed in the launcher replaces the fixture's target (rows untouched).
    if (num(ctx.target_price)) d.target = { price: ctx.target_price, tag: 'TGT', name: 'Cockpit target', source: 'cockpit' };
    return d;
  }

  // Auth: fetchGrid goes through dashboard.js's own apiPost (registered via setApi), so the
  // base URL, the Authorization header (authHeaders() → 'Bearer ' + authToken) and error
  // shape ({status, message = backend detail}) are identical to every other cockpit call.
  // NOTE: window.DiscordAuth does not exist — discord-auth.js declares a top-level const,
  // which is a global binding but not a window property (the cause of the empty header).
  let _api = null;
  function setApi(api) { _api = api; }

  async function fetchGrid(context) {
    if (MOCK) return mockResponse(await loadFixtures(), context);
    if (!_api || typeof _api.post !== 'function') {
      throw new Error('Grid auth helper not registered (dashboard.js did not call SVGrid.setApi)');
    }
    const data = await _api.post('/api/projection/grid', { context });
    if (!data || !Array.isArray(data.columns) || !Array.isArray(data.rows)) {
      throw new Error('Malformed grid response');
    }
    return data;
  }

  const _inflight = new Map();   // context key → Promise (one request in flight per context)
  const ctxKey = ctx => JSON.stringify(ctx);

  // ── Formatting ─────────────────────────────────────────────────────────────

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = v => (typeof v === 'number' && isFinite(v));
  const fmtPx  = v => num(v) ? '$' + v.toFixed(2) : '—';
  const fmtPct = (v, dp = 1) => num(v) ? (v > 0 ? '+' : '') + v.toFixed(dp) + '%' : '—';
  const fmtUsd = v => num(v) ? (v < 0 ? '−' : v > 0 ? '+' : '') + '$' + Math.abs(Math.round(v)).toLocaleString('en-US') : '—';
  // Cell $: exact below $1,000; "$1.7k" from 1,000; "$17k" from 10,000; "$1.2M" from 1,000,000.
  const fmtUsdShort = v => {
    if (!num(v)) return '—';
    const sign = v < 0 ? '−' : v > 0 ? '+' : '';
    const a = Math.abs(v), r = Math.round(a);
    let body;
    if (r < 1000) body = String(r);
    else if (a < 9950) body = (a / 1000).toFixed(1) + 'k';
    else if (a < 999500) body = Math.round(a / 1000) + 'k';
    else body = (a / 1e6).toFixed(1) + 'M';
    return sign + '$' + body;
  };
  const isAbbrev = v => num(v) && Math.round(Math.abs(v)) >= 1000;
  const fmtUsdExact = v => num(v) ? (v < 0 ? '−' : v > 0 ? '+' : '') + '$' +
    Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';

  // Value-cell font fits the space: largest step that avoids horizontal scroll (floor 0.62rem).
  const CELL_FS_STEPS = [0.75, 0.72, 0.69, 0.66, 0.62];
  // Cell %: below ±1000% as "+N%"; from +1000% as the value multiple of the basis
  // ("×137" = 137× the price paid; 13643% → 1 + 136.43), capped at "×999+".
  const fmtCellPct = v => {
    if (!num(v) || Math.abs(v) < 1000 || v < 0) return fmtPct(v, 0);
    const m = 1 + v / 100;
    return m >= 999.5 ? '×999+' : '×' + Math.round(m);
  };
  const fmtRR  = v => num(v) ? v.toFixed(2) : '—';
  const fmtProb = v => num(v) ? Math.round(v * 100) + '%' : '—';
  const fmtTime = iso => {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short',
        hour: 'numeric', minute: '2-digit' }).format(new Date(iso));
    } catch (e) {
      console.warn('[grid] bad timestamp in response', iso, e);
      return String(iso);
    }
  };

  const ROLE_CHIP = {
    sr:       { cls: 'sr',    text: 'S/R' },
    cloud:    { cls: 'cloud', text: '5/12 cloud' },
    atr:      { cls: 'atr',   text: 'ATR' },
    spot:     { cls: 'spot',  text: 'Spot' },
    tp_leg:   { cls: 'tpleg', text: 'TP leg' },
    stop_leg: { cls: 'stopleg', text: 'Stop leg' },
    override: { cls: 'ovr',   text: 'Override' },
  };

  const SPOT_SRC = { cockpit: 'cockpit', engine_live: 'live feed', tradier_last: 'Tradier last',
                     position_live: 'position feed' };

  const WARN_TEXT = [
    ['atr_anchor',         w => 'ATR ladder anchor: ' + w.replace(/^atr_anchor:\s*/, '')],
    ['stop_fallback',      () => 'No structural stop on the other side — the stop shown is a 30% loss on the premium, converted to an underlying price per column.'],
    ['vendor_iv_fallback', () => "Couldn't solve volatility from the live mid, so Tradier's IV is used (converted to trading time)."],
    ['low_confidence',     () => 'Columns marked ◔ fall in the last trading hour of a 0DTE — treat those values as rough.'],
    ['stale_levels',       w => 'Levels may be stale: ' + w.replace(/^stale_levels:\s*/, '')],
    ['no_cloud',           () => 'Not enough 10-minute bars yet for the 5/12 cloud.'],
    ['no_atr',             () => 'Daily ATR unavailable — the ATR ladder is omitted.'],
    ['no_target',          () => 'No structural level beyond spot in the trade direction, so there is no target (R:R unavailable).'],
    ['mark_from_chain',    () => 'Live position mark was stale; the chain mid was used instead.'],
  ];
  const warnText = w => {
    const hit = WARN_TEXT.find(([k]) => String(w).startsWith(k));
    return hit ? hit[1](String(w)) : String(w);
  };

  function whyText(s) {
    if (!s || (num(s.rr) && s.rr >= GATE)) return '';
    if (!num(s.reward) || s.reward <= 0) return 'Theta: target no longer covers the premium by this time.';
    if (!num(s.risk) || s.risk <= 0) return 'Stop is above current value.';
    return 'Reward/risk below 1.5 gate.';
  }

  function heatBg(pct, strength = 1) {
    if (!num(pct)) return 'transparent';
    const a = ((0.06 + Math.min(Math.abs(pct) / 100, 1) * 0.30) * strength).toFixed(3);
    return pct >= 0 ? `rgba(74,222,128,${a})` : `rgba(239,68,68,${a})`;
  }

  const BEYOND_HEAT = 0.5;   // beyond-1σ cells keep their red/green at half strength
  const INTRINSIC_EPS = 0.01;

  const intrinsicAt = (px, strike, right) =>
    right === 'put' ? Math.max(0, strike - px) : Math.max(0, px - strike);

  // Row is intrinsic-only when every column's value is within $0.01 of intrinsic at the level.
  function isIntrinsicOnly(r, contract) {
    if (!num(r.price) || !num(Number(contract.strike)) || !r.cells || !r.cells.length) return false;
    const intr = intrinsicAt(r.price, Number(contract.strike), contract.right);
    return r.cells.every(c => num(c.value) && Math.abs(c.value - intr) < INTRINSIC_EPS);
  }

  // ATR ladder row → { sign, frac } from its tag ("ATR+0.382", "ATR−1").
  function atrLevel(r) {
    const m = /^ATR\s*([+\u2212-])\s*([\d.]+)/.exec(String(r.tag || ''));
    return m ? { sign: m[1] === '+' ? 1 : -1, frac: m[2] } : null;
  }

  // "Behind price": a + level sits on the upside of the anchor, a − level on the downside.
  // When price has already travelled through it today (a + level now below spot, or a −
  // level now above spot), the level is behind price rather than ahead of it.
  const atrBehind = (lv, price, spot) =>
    num(price) && num(spot) && (lv.sign > 0 ? price < spot : price > spot);

  // ── Today's ATR: header bar + per-row rail ─────────────────────────────────
  // Zones differ in pattern AND lightness, not hue alone: range = solid strong amber,
  // reach = solid light blue, beyond = red diagonal hatch (CSS .svg-z-*).

  const ZONE_LBL = { range: 'traded today', reach: 'reachable with remaining ATR', beyond: "beyond today's ATR" };
  const fmtDay = iso => {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'numeric', day: 'numeric' })
        .format(new Date(iso + 'T12:00:00Z'));
    } catch (e) {
      console.warn('[grid] bad session_date', iso, e);
      return String(iso);
    }
  };
  // Column timestamps are ET ISO strings ("2026-11-20T16:00:00-05:00") → ET calendar date.
  const colDay = c => String(c.ts || '').slice(0, 10);

  function railLabel(r) {
    if (r.atr_zone === 'range') return 'in range';
    if (num(r.rem_atr_pct)) return Math.round(r.rem_atr_pct) + '% of rem.';
    return r.atr_zone === 'beyond' ? 'beyond · 0 left' : '';
  }

  function atrHeaderHtml(ta, spot) {
    const live = ta.is_live_session;
    const hasRange = num(ta.day_high) && num(ta.day_low);
    // Scale: reach band plus 15% of it on each side; spot / range edges clamp into view.
    const lo0 = Math.min(ta.reach_down, hasRange ? ta.day_low : ta.reach_down);
    const hi0 = Math.max(ta.reach_up, hasRange ? ta.day_high : ta.reach_up);
    const pad = (hi0 - lo0) * 0.15 || 1;
    const lo = Math.min(lo0 - pad, num(spot) ? spot : lo0), hi = Math.max(hi0 + pad, num(spot) ? spot : hi0);
    const X = v => Math.max(0, Math.min(100, (v - lo) / (hi - lo) * 100));
    // Segments left → right. With remaining 0, reach_down > day_low (and reach_up < day_high):
    // the reach bands collapse to nothing and the range touches the hatch directly.
    const inner = hasRange ? [Math.min(ta.reach_down, ta.day_low), ta.day_low, ta.day_high, Math.max(ta.reach_up, ta.day_high)]
                           : [ta.reach_down, ta.reach_down, ta.reach_up, ta.reach_up];
    const cuts = [lo, ...inner, hi].map(X);
    const zones = hasRange ? ['beyond', 'reach', 'range', 'reach', 'beyond'] : ['beyond', 'reach', 'reach', 'reach', 'beyond'];
    const segs = zones.map((z, i) => {
      const w = Math.max(0, cuts[i + 1] - cuts[i]);
      return w > 0 ? `<span class="svg-atrbar-seg svg-z-${z}" style="left:${cuts[i].toFixed(2)}%;width:${w.toFixed(2)}%"></span>` : '';
    }).join('');
    const spotMark = num(spot) ? `<span class="svg-atrbar-spot" style="left:${X(spot).toFixed(2)}%" title="spot ${fmtPx(spot)}"></span>` : '';
    const prior = !hasRange ? `<span class="svg-atrbar-prior" style="left:${X((ta.reach_up + ta.reach_down) / 2).toFixed(2)}%" title="prior close"></span>` : '';
    // Displayed "% used" = HeaderCells.atrUsedTR (true range ÷ ATR14, the chart gauge's
    // function) on the /api/levels inputs the server attaches as ta.used_tr. The bar, rail,
    // reach and "$ left" use ta (ATR14 + true range from the same source), so they agree.
    const HC = window.HeaderCells;
    const uTR = HC && HC.atrUsedTR && ta.used_tr ? HC.atrUsedTR(ta.used_tr) : null;
    const usedPct = uTR ? uTR.frac * 100 : ta.used_pct;
    const usedTip = uTR ? `DTR ${fmtPx(uTR.dtr)} / ATR ${fmtPx(uTR.atr)} = ${Math.round(usedPct)}% — today's true range ÷ daily ATR14, same as the chart's DTR gauge.` : '';
    const usedCls = usedPct >= 95 ? ' svg-atr-used--exh' : '';
    const title = live ? "Today's ATR" : `Next session ATR · ${esc(fmtDay(ta.session_date))}`;
    // Two ATRs: the bar, rail and reach use the cockpit's (Wilder ATR14 of completed daily bars
    // + true range — the chart gauge's source); the ATR ladder rows use Saty's session-fixed ATR.
    const atrTip = `Cockpit ATR ${fmtPx(ta.atr_cockpit != null ? ta.atr_cockpit : ta.atr)} (Wilder ATR14, completed daily bars) — drives this bar, the rail and reach with today's true range (gap to prior close counts); matches the cockpit's ATR used / $ left bar and the chart's DTR gauge.`
      + (num(ta.atr_ladder) ? ` Ladder ATR ${fmtPx(ta.atr_ladder)} (Saty, fixed for the session) — used only by the ATR± level rows.` : '');
    const atrVal = `<span class="svg-atr-val" title="${esc(atrTip)}">ATR ${fmtPx(ta.atr)}</span>`;
    const summary = hasRange
      ? `<span class="svg-atr-used${usedCls}"${usedTip ? ` title="${esc(usedTip)}"` : ''}>${Math.round(usedPct)}% used</span>
         <span class="svg-muted">range ${fmtPx(ta.day_low)} – ${fmtPx(ta.day_high)} of ${atrVal} · <span class="svg-atr-left">${fmtPx(ta.remaining)} left</span></span>`
      : `<span class="svg-atr-used">${live ? 'no range yet' : 'next session'}</span>
         <span class="svg-muted">full ${atrVal} from prior close ${fmtPx((ta.reach_up + ta.reach_down) / 2)}</span>`;
    return `<section class="svg-atr" aria-label="${live ? "Today's" : 'Next session'} ATR consumption">
      <div class="svg-atr-top">
        <span class="svg-atr-title" title="${esc(atrTip)}">${title}</span>
        ${summary}
        <span class="svg-atr-reach svg-muted">reach ↓ <b>${fmtPx(ta.reach_down)}</b> · ↑ <b>${fmtPx(ta.reach_up)}</b></span>
      </div>
      <div class="svg-atrbar" role="img" aria-label="${hasRange ? `Range ${fmtPx(ta.day_low)} to ${fmtPx(ta.day_high)}; ` : ''}reach ${fmtPx(ta.reach_down)} to ${fmtPx(ta.reach_up)}; spot ${fmtPx(spot)}">${segs}${prior}${spotMark}</div>
      <div class="svg-atr-legend">
        ${hasRange ? `<span><i class="svg-z-range"></i>${ZONE_LBL.range}</span>` : ''}
        <span><i class="svg-z-reach"></i>${ZONE_LBL.reach}</span>
        <span><i class="svg-z-beyond"></i>${live ? ZONE_LBL.beyond : 'beyond the ATR'}</span>
        <span><i class="svg-legend-spot"></i>spot</span>
        ${!hasRange ? '<span><i class="svg-legend-prior"></i>prior close</span>' : ''}
      </div>
    </section>`;
  }

  // ── Grid view (shared by panel and drawer) ─────────────────────────────────

  class GridView {
    constructor(host, context, opts = {}) {
      this.host     = host;
      this.context  = context;
      this.opts     = opts;           // { onClose }
      this.data     = null;
      this.error    = null;
      this.selected = 0;
      this.prefs    = loadPrefs();
      this.timer    = null;
      this.running  = false;
      this._onVis   = () => this._visibility();
      this._onClick = e => this._click(e);
      host.addEventListener('click', this._onClick);
    }

    start() {
      this.running = true;
      document.addEventListener('visibilitychange', this._onVis);
      this.load();
      this._arm();
    }

    stop() {
      this.running = false;
      if (this.timer) { clearInterval(this.timer); this.timer = null; }
      if (this._ro) { this._ro.disconnect(); this._ro = null; }
      if (this._onWinResize) { window.removeEventListener('resize', this._onWinResize); this._onWinResize = null; }
      document.removeEventListener('visibilitychange', this._onVis);
      this.host.removeEventListener('click', this._onClick);
    }

    _arm() {
      if (this._authStopped) return;
      if (this.timer) clearInterval(this.timer);
      this.timer = document.hidden ? null : setInterval(() => this._tick(), REFRESH_MS);
    }

    _visibility() {
      if (!this.running || this._authStopped) return;
      if (document.hidden) {
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
      } else {
        this.load();
        this._arm();
      }
    }

    _tick() {
      if (!this.host.isConnected) { this.stop(); return; }   // panel DOM replaced (re-arm, chain reload)
      if (!document.hidden) this.load();
    }

    async load() {
      if (this.opts.contextFn) {
        // Signal mode: rebuild from the cockpit each time (live spot + Target $), keeping
        // the grid's own basis choice.
        try {
          this.context = { ...this.opts.contextFn(), basis: this.context.basis || 'ask' };
        } catch (e) {
          console.warn('[grid] could not rebuild signal context from the cockpit', e);
          this.error = e;
          if (this.running) this.render();
          return;
        }
      }
      const key = ctxKey(this.context);
      if (_inflight.has(key)) return _inflight.get(key);
      if (!this.data) this.render();      // first load → loading state
      const p = (async () => {
        try {
          const data = await fetchGrid(this.context);
          this.data  = data;
          this.error = null;
          if (this.selected >= data.columns.length) this.selected = 0;
        } catch (e) {
          console.warn('[grid] projection grid fetch failed', this.context, e);
          this.error = e;
          if (e && (e.status === 401 || e.status === 403)) {
            // Same as the cockpit's other authed calls: static inline message, and a polled
            // view stops polling on an auth failure (cf. dashboard.js _pollOrders 403).
            this.authError = e;
            if (this.timer) { clearInterval(this.timer); this.timer = null; }
            this._authStopped = true;
          }
        } finally {
          _inflight.delete(key);
        }
        if (this.running) this.render();
      })();
      _inflight.set(key, p);
      return p;
    }

    refresh() { return this.load(); }   // re-request in place (no loading flash)

    setContext(ctx) {
      this.context = ctx;
      this.data = null;
      this.error = null;
      this.load();
    }

    _click(e) {
      const btn = e.target.closest('[data-grid-action]');
      if (!btn || !this.host.contains(btn)) return;
      const act = btn.dataset.gridAction;
      if (act === 'retry') { this.error = null; this.load(); return; }
      if (act === 'col') { this.selected = parseInt(btn.dataset.col, 10) || 0; this.render(); return; }
      if (act === 'vs')   { this.prefs.vs = btn.dataset.value; savePrefs(this.prefs); this.render(); return; }
      if (act === 'basis') { this.setContext({ ...this.context, basis: btn.dataset.value }); return; }
      if (act === 'close' && this.opts.onClose) this.opts.onClose();
    }

    // ── render ──
    render() {
      const restoreScroll = this.host.querySelector('.svg-grid-scroll');
      const sx = restoreScroll ? restoreScroll.scrollLeft : 0;
      if (this.authError) {
        // Mirrors the cockpit's 403 placeholders (e.g. "Admin access required"); no Retry —
        // the same token would fail again. 401 has no re-auth path in the cockpit either.
        const msg = this.authError.status === 403
          ? 'Projection grid requires Elite or admin access.'
          : 'Session not valid — reload the page to sign in again.';
        this.host.innerHTML = `<div class="dash-placeholder svg-grid-state" role="alert">${msg}</div>`;
        return;
      }
      if (this.error && !this.data) {
        this.host.innerHTML = this._errorHtml();
      } else if (!this.data) {
        this.host.innerHTML = '<div class="svg-grid-state" role="status">Loading projection grid…</div>';
      } else {
        this.host.innerHTML = (this.error ? this._errorHtml(true) : '') + this._html(this.data);
      }
      const sc = this.host.querySelector('.svg-grid-scroll');
      if (sc) {
        this._fitCells(sc);
        sc.scrollLeft = sx;
        this._observe(sc);
      }
    }

    // Pick the largest CELL_FS_STEPS font at which the table's natural width fits the
    // scroll box; floor 0.62rem (below that the table scrolls inside its own box).
    _fitCells(sc) {
      const tbl = sc.querySelector('table');
      if (!tbl || !sc.clientWidth) return;
      const prevMin = tbl.style.minWidth;
      tbl.style.minWidth = '0';                 // measure natural width, not the 100% stretch
      let chosen = CELL_FS_STEPS[CELL_FS_STEPS.length - 1];
      for (const fs of CELL_FS_STEPS) {
        tbl.style.setProperty('--svg-cell-fs', fs + 'rem');
        if (tbl.getBoundingClientRect().width <= sc.clientWidth) { chosen = fs; break; }
      }
      tbl.style.setProperty('--svg-cell-fs', chosen + 'rem');
      tbl.style.minWidth = prevMin;
      this.cellFs = chosen;
    }

    _observe(sc) {
      // Window resizes always re-fit (ResizeObserver callbacks only run on rendering frames,
      // so they can stall in background tabs); the observer covers container-only changes.
      if (!this._onWinResize) {
        this._onWinResize = () => {
          const cur = this.host.querySelector('.svg-grid-scroll');
          if (cur) { this._roW = cur.clientWidth; this._fitCells(cur); }
        };
        window.addEventListener('resize', this._onWinResize);
      }
      if (typeof ResizeObserver === 'undefined') return;
      if (!this._ro) {
        this._ro = new ResizeObserver(() => {
          const cur = this.host.querySelector('.svg-grid-scroll');
          if (!cur) return;
          const w = cur.clientWidth;
          if (w !== this._roW) { this._roW = w; this._fitCells(cur); }
        });
      }
      this._ro.disconnect();
      this._roW = sc.clientWidth;
      this._ro.observe(sc);
    }

    _errorHtml(stale) {
      const msg = this.error ? esc(this.error.message || String(this.error)) : 'Unknown error';
      return `<div class="svg-grid-error" role="alert">
        <span>${stale ? 'Refresh failed — showing the last good grid. ' : 'Projection grid unavailable. '}${msg}</span>
        <button type="button" class="svg-btn" data-grid-action="retry">Retry</button>
      </div>`;
    }

    _cellPct(cell, pos) {
      if (!pos) return cell.pct;
      return (this.prefs.vs === 'cost' ? cell.vs_cost : cell.vs_mark)?.pct;
    }
    _cellPnl(cell, pos) {
      if (!pos) return cell.pnl;
      return (this.prefs.vs === 'cost' ? cell.vs_cost : cell.vs_mark)?.pnl;
    }

    // |target − spot| in units of the 1σ move to expiry: spot · σ_trading · √T, with T the
    // "Now" column's t_years (trading-time years to expiry; same basis as expected_move_1sigma).
    _targetSigma(d) {
      const tgt = d.target && d.target.price;
      const T = d.columns && d.columns[0] && d.columns[0].t_years;
      if (!num(tgt) || !num(d.spot) || !num(d.sigma_trading) || !num(T) || T <= 0) return null;
      const move = d.spot * d.sigma_trading * Math.sqrt(T);
      return move > 0 ? Math.abs(tgt - d.spot) / move : null;
    }

    _html(d) {
      const pos = d.mode === 'position';
      const right = (d.contract.right || '').toUpperCase().slice(0, 1);
      const sel = Math.min(this.selected, d.columns.length - 1);
      const s = d.summary[sel] || {};
      const why = whyText(s);

      // ── header ──
      const ivTxt = num(d.iv_display) ? (d.iv_display * 100).toFixed(1) + '%' : '—';
      const srcTxt = d.sigma_source === 'back_solved_mid' ? 'σ from live mid'
                   : d.sigma_source === 'vendor_iv' ? 'σ from Tradier IV' : esc(d.sigma_source || '—');
      const ivChange = (pos && num(d.entry_iv) && num(d.iv_display))
        ? `<span class="svg-chip" title="Implied volatility change since entry">IV Δ ${fmtPct((d.iv_display - d.entry_iv) * 100, 1).replace('%', ' pts')}</span>` : '';
      const header = `
        <div class="svg-grid-head">
          <div class="svg-grid-title">${esc(d.contract.ticker)} ${esc(d.contract.strike)}${right}
            <span class="svg-muted">exp ${esc(d.contract.expiry)} · qty ${esc(d.qty)}</span></div>
          <div class="svg-grid-meta">
            <span class="svg-chip svg-chip-basis" title="P/L basis">${esc(d.basis.type)} ${fmtPx(d.basis.price)}</span>
            ${pos ? `<span class="svg-chip svg-chip-entry" title="Your fill price">◆ entry ${fmtPx(d.cost)}</span>` : ''}
            <span class="svg-chip" title="Implied volatility, calendar-annualized (matches broker IV)">IV ${ivTxt}</span>
            <span class="svg-chip svg-chip-soft">${srcTxt}</span>
            ${ivChange}
            <span class="svg-chip svg-chip-soft" title="Spot source">spot ${fmtPx(d.spot)}${d.spot_source ? ' · ' + esc(SPOT_SRC[d.spot_source] || d.spot_source) : ''}</span>
            <span class="svg-chip svg-chip-soft" title="ATR ladder anchored on this session's close">ATR anchor ${esc(d.atr_anchor_date || '—')}</span>
          </div>
          <div class="svg-grid-ctrls">
            ${pos ? '' : `<div class="svg-seg" role="group" aria-label="Basis">
              ${['ask', 'mid'].map(b => `<button type="button" class="svg-seg-btn${this.context.basis === b || (!this.context.basis && b === 'ask') ? ' on' : ''}" data-grid-action="basis" data-value="${b}" aria-pressed="${this.context.basis === b || (!this.context.basis && b === 'ask')}">${b}</button>`).join('')}
            </div>`}
            ${pos ? `<div class="svg-seg" role="group" aria-label="P/L reference">
              ${[['mark', 'vs mark'], ['cost', 'vs cost']].map(([v, l]) => `<button type="button" class="svg-seg-btn${this.prefs.vs === v ? ' on' : ''}" data-grid-action="vs" data-value="${v}" aria-pressed="${this.prefs.vs === v}">${l}</button>`).join('')}
            </div>` : ''}
            <span class="svg-muted svg-asof">as of ${esc(fmtTime(d.now))}</span>
          </div>
        </div>`;

      // ── warnings + legs reason ──
      const warns = (d.warnings || []).map(w => `<li>${esc(warnText(w))}</li>`);
      if (pos && d.legs && !d.legs.tp_leg && !d.legs.stop_leg && d.legs.reason) {
        warns.push(`<li>Live OCO legs not shown: ${esc(d.legs.reason)}</li>`);
      }
      const tz = this._targetSigma(d);
      if (num(tz) && tz > 2) {
        warns.push(`<li class="svg-warn-target">Target is ~${tz.toFixed(1)}σ away by expiry — unlikely.</li>`);
      }
      const warnHtml = warns.length ? `<ul class="svg-grid-warn" aria-label="Notices">${warns.join('')}</ul>` : '';

      // ── today's ATR header + note ──
      const ta = d.today_atr || null;
      const atrHead = ta ? atrHeaderHtml(ta, d.spot) : '';
      const days = new Set(d.columns.map(colDay).filter(Boolean));
      const atrNote = ta && days.size > 1
        ? `<p class="svg-atr-note">ATR bar and rail describe ${ta.is_live_session ? "today's" : 'the next'} session (${esc(fmtDay(ta.session_date))}) only — columns on later days start a fresh ATR.</p>`
        : '';

      // ── table ──
      const cols = d.columns;
      const railTh = ta ? `<th scope="col" class="svg-rail-th" title="Where each level sits against ${ta.is_live_session ? "today's" : "the next session's"} ATR">ATR · ${ta.is_live_session ? 'today' : 'next'}</th>` : '';
      const thead = `<thead><tr><th class="svg-sticky" scope="col">Level</th>${railTh}${cols.map((c, j) => `
        <th scope="col" class="${j === sel ? 'sel' : ''}${c.low_confidence ? ' lowc' : ''}">
          <button type="button" class="svg-col-btn" data-grid-action="col" data-col="${j}" aria-pressed="${j === sel}"
            ${c.low_confidence ? 'title="Last trading hour of a 0DTE — low confidence"' : `title="${esc(fmtTime(c.ts))}"`}>
            ${esc(c.label)}${c.low_confidence ? ' <span aria-label="low confidence">◔</span>' : ''}</button></th>`).join('')}</tr></thead>`;

      const rowHtml = d.rows.map(r => {
        const chip = ROLE_CHIP[r.role] || { cls: 'sr', text: r.role };
        const marks = (r.is_target ? '<span class="svg-role svg-role-target">◎ Target</span>' : '')
                    + (r.is_stop ? '<span class="svg-role svg-role-stop">✕ Stop</span>' : '');
        const isLeg = r.role === 'tp_leg' || r.role === 'stop_leg';
        const intrOnly = !isLeg && isIntrinsicOnly(r, d.contract);
        // $0.00 in every column (as displayed) → "worthless"; "intrinsic" only when value > 0.
        const worthless = intrOnly && r.cells.every(c => Math.abs(c.value) < 0.005);
        const lv = r.role === 'atr' ? atrLevel(r) : null;
        const anchor = num(d.prev_close) ? d.prev_close : null;
        const behind = lv && atrBehind(lv, r.price, d.spot);
        const tagHtml = lv
          ? `<span class="svg-tag svg-tag-${chip.cls}" title="${esc(r.name)}">ATR${lv.sign > 0 ? '+' : '−'}${esc(lv.frac)}</span>`
            + (anchor != null ? `<span class="svg-muted svg-atr-from">(from ${anchor.toFixed(2)})</span>` : '')
          : `<span class="svg-tag svg-tag-${chip.cls}" title="${esc(r.name)}">${esc(r.tag)}</span>
            <span class="svg-role svg-role-${chip.cls}">${chip.text}</span>`;
        const flags = (behind ? `<span class="svg-flag svg-flag-behind" title="${lv.sign > 0 ? 'Upside' : 'Downside'} ATR level price has already passed today (now ${lv.sign > 0 ? 'below' : 'above'} spot)">behind price</span>` : '')
                    + (worthless ? '<span class="svg-flag svg-flag-intr" title="Option is worth $0.00 in every column at this level">worthless</span>'
                       : intrOnly ? '<span class="svg-flag svg-flag-intr" title="Option value equals intrinsic in every column — no time value left at this level">intrinsic</span>' : '');
        const first = `<th scope="row" class="svg-sticky">
          <div class="svg-lvl">
            ${tagHtml}${marks}${flags}
          </div>
          <div class="svg-lvl-px">${isLeg ? 'option ' + fmtPx(r.leg_price) : fmtPx(r.price) + ' <span class="svg-muted">' + fmtPct(r.pct_from_spot, 2) + '</span>'}</div>
        </th>`;
        const cells = r.cells.map((c, j) => {
          if (isLeg) {
            return `<td class="svg-cell svg-cell-leg${j === sel ? ' sel' : ''}" title="Underlying price where the leg fills at this time">
              <div class="svg-cell-main">${fmtPx(c.underlying)}</div><div class="svg-cell-sub">${c.underlying != null ? fmtPct(c.pct_from_spot, 2) : esc(c.status || '')}</div></td>`;
          }
          // Line 1: "$ P/L / % P/L" vs the active basis (signal) or vs mark/cost (position).
          // Line 2: option value. Tooltip only for the beyond-1σ note.
          const pct = this._cellPct(c, pos);
          const pnl = this._cellPnl(c, pos);
          const beyond = c.beyond_1sigma;
          const style = ` style="background:${heatBg(pct, beyond ? BEYOND_HEAT : 1)}"`;
          const pctTxt = fmtCellPct(pct);
          const tip = [isAbbrev(pnl) ? 'P/L ' + fmtUsdExact(pnl) : '',
                       pctTxt.startsWith('×') ? fmtPct(pct, 0) + ' on basis' : '',
                       beyond ? 'Beyond a 1σ move by this time' : '',
                       intrOnly && j > 0 ? (worthless ? 'Worthless' : 'Intrinsic only') : '']
            .filter(Boolean).join(' · ');
          return `<td class="svg-cell${beyond ? ' beyond' : ''}${intrOnly && j > 0 ? ' intr-muted' : ''}${j === sel ? ' sel' : ''}"${style}${tip ? ` title="${esc(tip)}"` : ''}>
            <div class="svg-cell-main">${fmtUsdShort(pnl)} / ${pctTxt}</div><div class="svg-cell-sub">opt ${fmtPx(c.value)}</div></td>`;
        }).join('');
        const rail = !ta ? '' : (r.atr_zone
          ? `<td class="svg-rail" title="${esc(ZONE_LBL[r.atr_zone] || '')}"><span class="svg-rail-band svg-z-${r.atr_zone}">${r.role === 'spot' ? '<span class="svg-rail-spot" aria-hidden="true"></span>' : ''}</span><span class="svg-rail-lbl svg-rail-lbl--${r.atr_zone}">${esc(railLabel(r))}</span></td>`
          : '<td class="svg-rail svg-rail-none"></td>');
        const rowCls = (r.is_target ? 'is-target' : r.is_stop ? 'is-stop' : r.role === 'spot' ? 'is-spot' : '')
                     + (intrOnly ? ' is-intr' : '');
        return `<tr class="${rowCls}">${first}${rail}${cells}</tr>`;
      }).join('');

      const beOf = sm => (pos && this.prefs.vs === 'cost' && sm.vs_cost) ? sm.vs_cost : sm;
      const tfoot = `<tfoot>
        <tr class="svg-sum"><th scope="row" class="svg-sticky">Breakeven${pos ? (this.prefs.vs === 'cost' ? ' (cost)' : ' (mark)') : ''}</th>${ta ? '<td class="svg-rail-foot"></td>' : ''}
          ${d.summary.map((sm, j) => { const b = beOf(sm); return `<td class="${j === sel ? 'sel' : ''}"><div class="svg-cell-main">${fmtPx(b.breakeven)}</div><div class="svg-cell-sub">${fmtPct(b.breakeven_pct, 2)}</div></td>`; }).join('')}</tr>
        <tr class="svg-sum"><th scope="row" class="svg-sticky">R:R${pos ? ' (vs mark)' : ''}</th>${ta ? '<td class="svg-rail-foot"></td>' : ''}
          ${d.summary.map((sm, j) => { const low = !num(sm.rr) || sm.rr < GATE; return `<td class="svg-rr${low ? ' low' : ''}${j === sel ? ' sel' : ''}" ${low ? `title="${esc(whyText(sm))}"` : ''}><div class="svg-cell-main">${fmtRR(sm.rr)}${low ? ' <span class="svg-amber-mark" aria-label="below gate">!</span>' : ''}</div></td>`; }).join('')}</tr>
      </tfoot>`;

      const table = `<div class="svg-grid-scroll" tabindex="0" aria-label="Projection grid; scrolls horizontally">
        <table class="svg-grid-table">${thead}<tbody>${rowHtml}</tbody>${tfoot}</table></div>`;

      // ── inspector ──
      const col = cols[sel];
      const b = beOf(s);
      const insp = `<div class="svg-insp" aria-live="polite">
        <div class="svg-insp-title">${esc(col.label)} <span class="svg-muted">${esc(fmtTime(col.ts))}${col.low_confidence ? ' · ◔ low confidence' : ''}</span></div>
        <dl class="svg-insp-grid">
          <div><dt>R:R${pos ? ' (mark)' : ''}</dt><dd class="${!num(s.rr) || s.rr < GATE ? 'svg-amber' : ''}">${fmtRR(s.rr)}${s.clears_gate ? ' ✓' : ''}</dd></div>
          <div><dt>Reward</dt><dd>${fmtUsd(s.reward_dollars)}</dd></div>
          <div><dt>Risk</dt><dd>${fmtUsd(num(s.risk_dollars) ? -s.risk_dollars : null)}</dd></div>
          <div><dt>Breakeven${pos ? (this.prefs.vs === 'cost' ? ' (cost)' : ' (mark)') : ''}</dt><dd>${fmtPx(b.breakeven)} <span class="svg-muted">${fmtPct(b.breakeven_pct, 2)}</span></dd></div>
          <div><dt>1σ move</dt><dd>±${fmtPx(s.expected_move_1sigma)}</dd></div>
          <div><dt>Touch target</dt><dd>${fmtProb(s.touch_prob_target)}</dd></div>
          <div><dt>Touch stop</dt><dd>${fmtProb(s.touch_prob_stop)}</dd></div>
          ${pos && s.vs_cost ? `<div><dt>P/L at stop (cost)</dt><dd>${fmtUsd(s.vs_cost.pnl_at_stop)}</dd></div>` : ''}
        </dl>
        ${why ? `<p class="svg-why">${esc(why)}</p>` : ''}
      </div>`;

      // ── R:R decay chart ──
      const rrs = d.summary.map(sm => sm.rr);
      const cap = Math.max(3, ...rrs.filter(num));
      const bars = d.summary.map((sm, j) => {
        const ok = num(sm.rr);
        const h = ok ? Math.max(4, Math.min(sm.rr, cap) / cap * 100) : 4;
        const low = !ok || sm.rr < GATE;
        return `<button type="button" class="svg-bar${low ? ' low' : ''}${j === sel ? ' sel' : ''}" data-grid-action="col" data-col="${j}"
            aria-label="${esc(cols[j].label)} R:R ${ok ? sm.rr.toFixed(2) : 'not available'}" aria-pressed="${j === sel}">
          <span class="svg-bar-fill" style="height:${h.toFixed(1)}%"></span>
          <span class="svg-bar-lbl">${esc(cols[j].label)}</span></button>`;
      }).join('');
      const st = d.stale_at;
      const sentence = !st ? 'Holds above the 1.5 gate through expiry.'
        : st.index === 0 ? 'Already below the 1.5 gate now.'
        : `Falls below the 1.5 gate at ${esc(st.label)}.`;
      const chart = `<div class="svg-decay">
        <div class="svg-decay-title">R:R by time <span class="svg-muted">(gate 1.5)</span></div>
        <div class="svg-decay-plot">
          <div class="svg-gate" style="bottom:${(GATE / cap * 100).toFixed(1)}%"><span>1.5</span></div>
          ${bars}
        </div>
        <p class="svg-decay-note">${sentence}</p>
      </div>`;

      const tgt = d.target ? `${esc(d.target.tag)} ${fmtPx(d.target.price)} <span class="svg-muted">(${esc(d.target.source || '')})</span>` : 'none';
      const stp = d.stop.price != null ? `${esc(d.stop.tag)} ${fmtPx(d.stop.price)}` : esc(d.stop.name);
      const legend = `<div class="svg-legend">
        <span class="svg-role svg-role-target">◎ Target</span> ${tgt}
        <span class="svg-role svg-role-stop">✕ Stop</span> ${stp} <span class="svg-muted">(${esc(d.stop.source || '')})</span>
        <span class="svg-legend-beyond">dotted, faded cell = beyond 1σ by that time</span>
      </div>`;

      return header + warnHtml + atrHead + atrNote + legend + table + `<div class="svg-grid-lower">${insp}${chart}</div>`;
    }
  }

  // ── Popout (signal mode, cockpit Grid button) ─────────────────────────────
  // Large overlay (≈90vw × 85vh, max 1600px; full-screen < 700px) hosting the same GridView
  // as the drawer. Esc / ✕ / backdrop close it; closing stops refresh and returns focus to
  // the Grid button. Context is rebuilt from the cockpit on every request (live spot and
  // Target $); typing in a watched input re-requests after a 500 ms debounce.

  const TARGET_DEBOUNCE_MS = 500;
  let _popout = null;   // { root, view, returnFocus, watch: [[el, handler]], debounce }

  function _onPopoutKey(e) {
    if (!_popout) return;
    if (e.key === 'Escape') { e.preventDefault(); closePopout(); return; }
    if (e.key === 'Tab') {                         // keep focus inside the modal
      const f = [..._popout.root.querySelectorAll('button, [href], input, select, [tabindex]:not([tabindex="-1"])')]
        .filter(el => !el.disabled && el.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  }

  function closePopout() {
    if (!_popout) return;
    const { root, view, returnFocus, watch, debounce } = _popout;
    view.stop();                                   // closing stops refresh
    if (debounce) clearTimeout(debounce);
    watch.forEach(([el, h]) => el.removeEventListener('input', h));
    document.removeEventListener('keydown', _onPopoutKey, true);
    root.remove();
    _popout = null;
    if (returnFocus && returnFocus.isConnected && returnFocus.focus) returnFocus.focus();
  }

  function openPopout(getContext, { title, returnFocus, watch = [] } = {}) {
    closePopout();
    let first;
    try {
      first = getContext();
    } catch (e) {
      console.warn('[grid] could not build signal context from the armed contract', e);
      first = null;
    }
    const root = document.createElement('div');
    root.className = 'svg-popout-root';
    root.innerHTML = `<div class="svg-popout-backdrop" data-popout-close></div>
      <section class="svg-popout" role="dialog" aria-modal="true" aria-label="Projection grid">
        <div class="svg-drawer-head">
          <span class="svg-drawer-title">Projection grid${title ? ' · ' + esc(title) : ''}</span>
          <button type="button" class="svg-icon-btn" data-popout-close aria-label="Close projection grid">✕</button>
        </div>
        <div class="svg-popout-body"></div>
      </section>`;
    document.body.appendChild(root);
    root.addEventListener('click', e => { if (e.target.closest('[data-popout-close]')) closePopout(); });
    const body = root.querySelector('.svg-popout-body');
    const view = new GridView(body, { basis: 'ask', ...(first || {}) }, { contextFn: getContext });
    _popout = { root, view, returnFocus, watch: [], debounce: null };
    for (const el of watch.filter(Boolean)) {
      const h = () => {
        if (!_popout) return;
        clearTimeout(_popout.debounce);
        _popout.debounce = setTimeout(() => { if (_popout) _popout.view.refresh(); }, TARGET_DEBOUNCE_MS);
      };
      el.addEventListener('input', h);             // listen only; never written
      _popout.watch.push([el, h]);
    }
    document.addEventListener('keydown', _onPopoutKey, true);
    root.querySelector('.svg-icon-btn').focus();
    view.start();
  }

  function mountPanel(toggle, getContext, opts = {}) {
    if (!toggle) return;
    toggle.addEventListener('click', () => {
      openPopout(getContext, { ...opts, returnFocus: toggle });
    });
  }

  // Back-compat name used by dashboard.js armContract(): re-arming closes the popout.
  function closePanel() { closePopout(); }

  // ── Drawer (position mode) ────────────────────────────────────────────────

  let _drawer = null;  // { el, view, lastFocus }

  function _placeDrawer(el) {
    const vw = window.innerWidth;
    const main = document.querySelector('.cmd-main');
    const rail = document.getElementById('rightCol');
    const top = main ? Math.max(0, main.getBoundingClientRect().top) : 0;
    el.style.top = top + 'px';
    if (vw < 700) {
      // Full width without 100vw (which includes the scrollbar and would overflow).
      el.style.left  = '0px';
      el.style.right = '0px';
      el.style.width = 'auto';
      return;
    }
    el.style.left = 'auto';
    let right = 0;
    if (rail) {
      const rb = rail.getBoundingClientRect();
      // Rail sits in its own column on the right (desktop) → keep it visible.
      if (rb.width > 0 && rb.left > vw * 0.4 && rb.right >= vw - 2) right = Math.round(vw - rb.left);
    }
    el.style.right = right + 'px';
    el.style.width = Math.min(720, vw - right - 16) + 'px';
  }

  function _onDrawerResize() { if (_drawer) _placeDrawer(_drawer.el); }
  function _onDrawerKey(e) { if (e.key === 'Escape' && _drawer) closeDrawer(); }

  function openDrawer(ctx, label) {
    closeDrawer();
    const el = document.createElement('aside');
    el.className = 'svg-drawer';
    el.setAttribute('role', 'dialog');
    el.setAttribute('aria-modal', 'false');
    el.setAttribute('aria-label', 'Position projection grid');
    el.innerHTML = `<div class="svg-drawer-head">
        <span class="svg-drawer-title">Projection · ${esc(label || ctx.position_id)}</span>
        <button type="button" class="svg-icon-btn" aria-label="Close projection drawer">✕</button>
      </div>
      <div class="svg-drawer-body"></div>`;
    document.body.appendChild(el);
    _placeDrawer(el);
    const body = el.querySelector('.svg-drawer-body');
    const view = new GridView(body, ctx, { onClose: closeDrawer });
    const lastFocus = document.activeElement;
    _drawer = { el, view, lastFocus };
    el.querySelector('.svg-icon-btn').addEventListener('click', closeDrawer);
    window.addEventListener('resize', _onDrawerResize);
    document.addEventListener('keydown', _onDrawerKey);
    el.querySelector('.svg-icon-btn').focus();
    view.start();
  }

  function closeDrawer() {
    if (!_drawer) return;
    const { el, view, lastFocus } = _drawer;
    view.stop();                       // closing stops the drawer's refresh
    window.removeEventListener('resize', _onDrawerResize);
    document.removeEventListener('keydown', _onDrawerKey);
    el.remove();
    _drawer = null;
    if (lastFocus && lastFocus.isConnected && lastFocus.focus) lastFocus.focus();
  }

  // ── Dev mock launcher (only with ?gridMock=1 on a local host) ─────────────

  function mountMockLauncher() {
    const box = document.createElement('section');
    box.className = 'svg-mock';
    box.setAttribute('aria-label', 'Grid mock launcher');
    box.innerHTML = `<div class="svg-mock-head"><strong>Grid mock</strong>
        <span class="svg-muted">fixtures · no network</span>
        <button type="button" class="svg-icon-btn" data-mock="hide" aria-label="Hide grid mock launcher">✕</button></div>
      <div class="svg-mock-btns">
        <button type="button" class="svg-btn" data-mock="call">Popout · 0DTE call</button>
        <button type="button" class="svg-btn" data-mock="put">Popout · 3DTE put</button>
        <button type="button" class="svg-btn" data-mock="afterclose">Popout · put after close (next session)</button>
        <button type="button" class="svg-btn" data-mock="pos">Drawer · position + legs</button>
        <button type="button" class="svg-btn" data-mock="nolegs">Drawer · no legs / fallbacks</button>
        <button type="button" class="svg-btn" data-mock="err">Drawer · error → Retry</button>
      </div>
      <div class="svg-mock-toggle-row">
        <button type="button" class="svg-grid-toggle" id="svgMockToggle">Grid</button>
        <label class="svg-muted">mock spot <input id="svgMockSpot" type="number" step="0.01" value="500" style="width:6rem"></label>
        <label class="svg-muted">mock Target $ <input id="svgMockTarget" type="number" step="0.01" placeholder="empty → structural" style="width:9rem"></label>
      </div>`;
    document.body.appendChild(box);
    let pick = { ticker: 'SPY', strike: 501, expiry: '2026-11-20', right: 'call' };
    let afterClose = false;
    const toggle = box.querySelector('#svgMockToggle');
    const spotEl = box.querySelector('#svgMockSpot');
    const tgtEl  = box.querySelector('#svgMockTarget');
    const mockCtx = () => {
      const tgt = parseFloat(tgtEl.value);
      const spot = parseFloat(spotEl.value);
      return { mode: 'signal', contract: { ...pick }, qty: 2, ...(afterClose ? { _mock: 'afterclose' } : {}),
               ...(spot > 0 ? { spot } : {}), ...(tgt > 0 ? { target_price: tgt } : {}) };
    };
    mountPanel(toggle, mockCtx, { title: 'mock', watch: [tgtEl] });
    box.addEventListener('click', e => {
      const b = e.target.closest('[data-mock]');
      if (!b) return;
      const m = b.dataset.mock;
      if (m === 'hide') { closePopout(); box.remove(); return; }
      if (m === 'call' || m === 'put' || m === 'afterclose') {
        afterClose = m === 'afterclose';
        pick = m === 'call' ? { ticker: 'SPY', strike: 501, expiry: '2026-11-20', right: 'call' }
                            : { ticker: 'SPY', strike: 498, expiry: '2026-11-20', right: 'put' };
        toggle.click();
      }
      if (m === 'pos')    openDrawer({ mode: 'position', position_id: 'mock-pos-legs' }, 'SPY 502C (mock)');
      if (m === 'nolegs') openDrawer({ mode: 'position', position_id: 'mock-pos-nolegs' }, 'SPY 503P (mock)');
      if (m === 'err')    openDrawer({ mode: 'position', position_id: 'mock-error' }, 'error case (mock)');
    });
  }

  window.SVGrid = { mountPanel, closePanel, openPopout, closePopout, openDrawer, closeDrawer, fetchGrid, setApi, MOCK };

  if (MOCK) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mountMockLauncher);
    else mountMockLauncher();
  }
})();
