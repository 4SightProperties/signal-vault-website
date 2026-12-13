// chart.js — Cockpit chart (center column) on TradingView Lightweight Charts v5.
//
// Data
//   GET /api/bars?ticker=&tf=10m|1h|1d[&ext=1]  candles, forming bar, clouds (aligned to
//       bars), clouds_provisional (forming bar only), 10m mtf (stepped 1h 5/12 + 34/50,
//       forming + provisional), session_breaks, pre (premarket 5m, ext=1)
//   GET /api/levels?ticker=                      level lines + cloud status chips
//   ws  {type:"subscribe_bars", ticker} → {type:"forming_bar", ticker, tf:"10m", bar}
//
// Live forming candle: stocks update from forming_bar pushes; VIX / tickers with no
// stream data poll /api/bars every 60 s. At each bar close (+25 s) /api/bars is
// refetched so the official closed bar replaces the forming one.
//
// Display only. Every entry point is wrapped: errors log with a [chart] prefix and
// never propagate into the cockpit. Server strings reach the DOM only escaped or via
// textContent (price-line titles are canvas text).

(() => {
  'use strict';

  const TAG = '[chart]';
  const LWC = window.LightweightCharts;

  const TFS            = ['10m', '1h', '1d'];
  const TF_MIN         = { '10m': 10, '1h': 60, '1d': 390 };
  const SESSION_OPEN_M = 570;            // 09:30 ET in minutes
  const SESSION_LEN_M  = 390;
  const CLOSE_GRACE_MS = 25_000;         // server closes a bar ~20 s after its end
  const POLL_MS        = 60_000;         // no-stream forming refresh
  const STREAM_QUIET_MS = 90_000;        // no forming_bar for this long in session → poll
  const LEVELS_TTL_MS  = 60_000;
  const MERGE_PCT      = 0.12;           // merge level lines within 0.12 % of price
  const LABELED_EACH   = 3;              // label 3 nearest above + 3 nearest below
  const LS_KEY         = 'sv.chart.overlays.v1';
  const DEFAULT_OVERLAYS = { c8_9: false, c5_12: true, c34_50: true, mtf: true,
                             levels: true, vol: true, ext: false };

  // Band palettes: [up fill, down fill, up edge, down edge]
  const BAND_COLORS = {
    '8_9':   ['rgba(45,212,191,0.16)', 'rgba(244,114,182,0.16)', 'rgba(45,212,191,0.55)', 'rgba(244,114,182,0.55)'],
    '5_12':  ['rgba(34,197,94,0.22)',  'rgba(239,68,68,0.22)',   'rgba(34,197,94,0.75)',  'rgba(239,68,68,0.75)'],
    '34_50': ['rgba(59,130,246,0.18)', 'rgba(249,115,22,0.18)',  'rgba(59,130,246,0.70)', 'rgba(249,115,22,0.70)'],
  };
  const MTF_COLORS = {
    '5_12':  ['rgba(34,197,94,0.09)',  'rgba(239,68,68,0.09)',   'rgba(34,197,94,0.45)',  'rgba(239,68,68,0.45)'],
    '34_50': ['rgba(59,130,246,0.08)', 'rgba(249,115,22,0.08)',  'rgba(59,130,246,0.42)', 'rgba(249,115,22,0.42)'],
  };
  const LEVEL_COLORS = { saty: '#f5a524', pd: '#9aa0aa', pm: '#9aa0aa', vwap: '#d946ef', gex: '#8b5cf6' };
  const STALE_COLOR  = '#5b6170';
  const SHORT_LABELS = {
    saty_call: 'Saty C', saty_put: 'Saty P', atr_upper_1: '+1 ATR', atr_lower_1: '−1 ATR',
    zone_upper_075: '+.75 ATR', zone_lower_075: '−.75 ATR', pd_high: 'PDH', pd_low: 'PDL',
    pm_high: 'PMH', pm_low: 'PML', vwap: 'VWAP',
    gex_call_wall: 'Call wall · positioning', gex_put_wall: 'Put wall · positioning',
    gex_gamma_flip: 'γ flip · positioning', gex_gamma_magnet: 'γ magnet · positioning',
  };

  // ── module state ─────────────────────────────────────────────────────────────
  let deps = { apiFetch: null, wsSend: null, esc: null, chipsHtml: null };
  let overlays = _loadOverlays();
  let ticker = null, tf = '10m';
  let payload = null;          // last /api/bars for (ticker, tf)
  let levelsData = null, levelsTs = 0, levelsFor = null;
  let loadSeq = 0;             // drops stale responses after a ticker / tf change
  let subscribed = null;       // ticker subscribed over ws
  let streamFlag = null;       // bars_subscribed.stream for `subscribed`
  let lastFormingMsg = 0;
  let liveForming = null;      // latest forming_bar for ticker (10m window)
  let closeTimer = null, pollTimer = null, refetchDebounce = null;
  let breakevenLine = null;
  let levelLines = [];

  let chart = null, candles = null, volume = null, bg = null;
  const bands = {};            // name -> series (8_9, 5_12, 34_50, mtf_5_12, mtf_34_50, mtfp_5_12, mtfp_34_50)

  // ── helpers ─────────────────────────────────────────────────────────────────
  function _esc(s) {
    if (deps.esc) return deps.esc(s);
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function _num(v) { const n = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(n) ? n : null; }
  function _safe(fn, what) {
    return function (...args) {
      try { return fn.apply(this, args); }
      catch (e) { console.warn(TAG, what, 'failed:', e && e.message ? e.message : e); return undefined; }
    };
  }
  function _el(id) { return document.getElementById(id); }

  function _loadOverlays() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      const o = raw ? JSON.parse(raw) : null;
      const out = { ...DEFAULT_OVERLAYS };
      if (o && typeof o === 'object') {
        for (const k of Object.keys(DEFAULT_OVERLAYS)) if (typeof o[k] === 'boolean') out[k] = o[k];
      }
      return out;
    } catch (e) {
      console.warn(TAG, 'overlay prefs unreadable:', e.message || e);
      return { ...DEFAULT_OVERLAYS };
    }
  }
  function _saveOverlays() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(overlays)); }
    catch (e) { console.warn(TAG, 'overlay prefs not saved:', e.message || e); }
  }

  const _etFmt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hourCycle: 'h23', weekday: 'short',
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  function _et(ms) {
    const o = {};
    for (const p of _etFmt.formatToParts(new Date(ms))) o[p.type] = p.value;
    return { wd: o.weekday, mon: o.month, d: +o.day, y: +o.year, h: (+o.hour) % 24, mi: +o.minute, s: +o.second };
  }
  function _isVix(t) { return ['VIX', '^VIX', '$VIX.X', 'I:VIX'].includes(String(t || '').toUpperCase()); }
  function _inSession(ms) {
    const e = _et(ms);
    if (e.wd === 'Sat' || e.wd === 'Sun') return false;
    const m = e.h * 60 + e.mi;
    return m >= SESSION_OPEN_M && m < SESSION_OPEN_M + SESSION_LEN_M;
  }
  // ms until the next bar end of tf (anchored 09:30 ET, last bar ends 16:00), or null
  // outside today's session.
  function _msToNextClose(tfName, now) {
    const e = _et(now);
    if (e.wd === 'Sat' || e.wd === 'Sun') return null;
    const minsExact = e.h * 60 + e.mi + e.s / 60 - SESSION_OPEN_M;
    if (minsExact >= SESSION_LEN_M) return null;
    const step = TF_MIN[tfName];
    const next = minsExact < 0 ? Math.min(step, SESSION_LEN_M)
      : Math.min((Math.floor(minsExact / step) + 1) * step, SESSION_LEN_M);
    return Math.max(0, (next - minsExact) * 60_000);
  }

  function _fmtVol(v) {
    const n = Math.abs(v);
    if (n >= 1e9) return (v / 1e9).toFixed(1) + 'B';
    if (n >= 1e6) return (v / 1e6).toFixed(1) + 'M';
    if (n >= 1e3) return (v / 1e3).toFixed(1) + 'K';
    return String(Math.round(v));
  }

  // ── band custom series (filled area between fast `a` and slow `b`) ─────────
  class BandView {
    constructor(colors, opts) {
      this._colors = colors;
      this._stepped = !!(opts && opts.stepped);
      this._dashed = !!(opts && opts.dashed);
      this._data = null;
    }
    renderer() { const self = this; return { draw(target, pc) { self._draw(target, pc); } }; }
    update(data) { this._data = data; }
    priceValueBuilder(d) { return [d.a, d.b, d.b]; }
    isWhitespace(d) { return d.a == null || d.b == null; }
    defaultOptions() {
      return { ...LWC.customSeriesDefaultOptions, lastValueVisible: false, priceLineVisible: false };
    }
    _draw(target, pc) {
      const d = this._data;
      if (!d || !d.bars.length) return;
      const from = d.visibleRange ? Math.max(0, d.visibleRange.from - 1) : 0;
      const to   = d.visibleRange ? Math.min(d.bars.length, d.visibleRange.to + 1) : d.bars.length;
      const half = d.barSpacing / 2;
      const [upF, dnF, upE, dnE] = this._colors;
      target.useMediaCoordinateSpace(({ context: ctx }) => {
        ctx.lineWidth = 1;
        let prev = null;
        for (let i = from; i < to; i++) {
          const bar = d.bars[i];
          const od = bar.originalData;
          if (od.a == null || od.b == null) { prev = null; continue; }
          const ya = pc(od.a), yb = pc(od.b);
          if (ya == null || yb == null) { prev = null; continue; }
          const up = od.a >= od.b;
          const prov = this._dashed || !!od.p;
          ctx.fillStyle   = up ? upF : dnF;
          ctx.strokeStyle = up ? upE : dnE;
          ctx.globalAlpha = prov && !this._dashed ? 0.55 : 1;
          ctx.setLineDash(prov ? [3, 3] : []);
          if (this._stepped) {
            ctx.fillRect(bar.x - half, Math.min(ya, yb), d.barSpacing, Math.abs(ya - yb) || 1);
            ctx.beginPath();
            ctx.moveTo(bar.x - half, ya); ctx.lineTo(bar.x + half, ya);
            ctx.moveTo(bar.x - half, yb); ctx.lineTo(bar.x + half, yb);
            ctx.stroke();
          } else if (prev) {
            ctx.beginPath();
            ctx.moveTo(prev.x, prev.ya); ctx.lineTo(bar.x, ya);
            ctx.lineTo(bar.x, yb); ctx.lineTo(prev.x, prev.yb); ctx.closePath();
            ctx.fill();
            ctx.beginPath();
            ctx.moveTo(prev.x, prev.ya); ctx.lineTo(bar.x, ya);
            ctx.moveTo(prev.x, prev.yb); ctx.lineTo(bar.x, yb);
            ctx.stroke();
          } else {
            const w = Math.max(2, d.barSpacing * 0.6);
            ctx.fillRect(bar.x - w / 2, Math.min(ya, yb), w, Math.abs(ya - yb) || 1);
          }
          prev = { x: bar.x, ya, yb };
        }
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      });
    }
  }

  // ── background primitive: session breaks, premarket shading, S/R zones ─────
  class BgPrimitive {
    constructor() { this.breaks = []; this.pre = []; this.zones = []; this._p = null; }
    attached(p) { this._p = p; }
    detached() { this._p = null; }
    updateAllViews() {}
    requestUpdate() { if (this._p) this._p.requestUpdate(); }
    paneViews() {
      const self = this;
      return [{
        zOrder: () => 'bottom',
        renderer: () => ({ draw() {}, drawBackground(target) { self._draw(target); } }),
      }];
    }
    _draw(target) {
      if (!this._p) return;
      const ts = this._p.chart.timeScale();
      const s  = this._p.series;
      const half = (ts.options().barSpacing || 6) / 2;
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        const H = mediaSize.height, W = mediaSize.width;
        ctx.fillStyle = 'rgba(148,163,184,0.07)';
        for (const t of this.pre) {
          const x = ts.timeToCoordinate(t);
          if (x != null) ctx.fillRect(x - half, 0, half * 2, H);
        }
        for (const z of this.zones) {
          const y1 = s.priceToCoordinate(z.high), y2 = s.priceToCoordinate(z.low);
          if (y1 == null || y2 == null) continue;
          ctx.fillStyle = z.stale ? 'rgba(120,120,130,0.08)' : 'rgba(220,80,80,0.09)';
          ctx.fillRect(0, Math.min(y1, y2), W, Math.max(1, Math.abs(y2 - y1)));
        }
        ctx.strokeStyle = 'rgba(148,163,184,0.18)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (const t of this.breaks) {
          const x = ts.timeToCoordinate(t);
          if (x == null) continue;
          const xs = Math.round(x - half) + 0.5;
          ctx.moveTo(xs, 0); ctx.lineTo(xs, H);
        }
        ctx.stroke();
      });
    }
  }

  // ── chart construction ───────────────────────────────────────────────────────
  function _timeFormatter(t) {
    const e = _et(t * 1000);
    if (tf === '1d') return `${e.mon} ${e.d} ${e.y}`;
    return `${e.mon} ${e.d} ${String(e.h).padStart(2, '0')}:${String(e.mi).padStart(2, '0')}`;
  }
  function _tickFormatter(t, type) {
    const e = _et(t * 1000);
    if (type === 0) return String(e.y);
    if (type === 1) return e.mon;
    if (type === 2) return `${e.mon} ${e.d}`;
    return `${String(e.h).padStart(2, '0')}:${String(e.mi).padStart(2, '0')}`;
  }

  function _ensureChart() {
    if (chart) return true;
    const host = _el('cockpitChart');
    if (!host) return false;
    if (!LWC || !LWC.createChart) {
      _msg('Chart library failed to load');
      console.warn(TAG, 'LightweightCharts not available');
      return false;
    }
    chart = LWC.createChart(host, {
      autoSize: true,
      layout: { background: { color: 'transparent' }, textColor: '#8b93a1', fontSize: 10,
                attributionLogo: true },                 // license requirement — keep ON
      grid: { vertLines: { color: 'rgba(148,163,184,0.05)' }, horzLines: { color: 'rgba(148,163,184,0.06)' } },
      rightPriceScale: { borderColor: 'rgba(148,163,184,0.15)', scaleMargins: { top: 0.06, bottom: 0.12 } },
      timeScale: { borderColor: 'rgba(148,163,184,0.15)', timeVisible: true, secondsVisible: false,
                   rightOffset: 4, tickMarkFormatter: _tickFormatter },
      localization: { timeFormatter: _timeFormatter },
      crosshair: { mode: LWC.CrosshairMode ? LWC.CrosshairMode.Normal : 0 },
    });
    // bands first so candles draw on top
    for (const name of ['34_50', '5_12', '8_9']) {
      bands[name] = chart.addCustomSeries(new BandView(BAND_COLORS[name]), { lastValueVisible: false, priceLineVisible: false });
    }
    for (const name of ['34_50', '5_12']) {
      bands['mtf_' + name]  = chart.addCustomSeries(new BandView(MTF_COLORS[name], { stepped: true }),
        { lastValueVisible: false, priceLineVisible: false });
      bands['mtfp_' + name] = chart.addCustomSeries(new BandView(MTF_COLORS[name], { stepped: true, dashed: true }),
        { lastValueVisible: false, priceLineVisible: false });
    }
    volume = chart.addSeries(LWC.HistogramSeries, {
      priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false,
      priceFormat: { type: 'custom', formatter: _fmtVol, minMove: 1 },
    });
    volume.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 }, visible: false });
    candles = chart.addSeries(LWC.CandlestickSeries, {
      upColor: '#22c55e', downColor: '#ef4444', borderVisible: false,
      wickUpColor: '#22c55e', wickDownColor: '#ef4444',
    });
    bg = new BgPrimitive();
    candles.attachPrimitive(bg);
    return true;
  }

  function _msg(text) {
    const m = _el('chartMsg');
    if (!m) return;
    m.textContent = text || '';
    m.style.display = text ? '' : 'none';
  }

  // ── rendering ────────────────────────────────────────────────────────────────
  function _candle(b) { return { time: b.t, open: b.o, high: b.h, low: b.l, close: b.c }; }
  function _vol(b) {
    return { time: b.t, value: b.v || 0,
             color: b.c >= b.o ? 'rgba(34,197,94,0.28)' : 'rgba(239,68,68,0.28)' };
  }

  // Forming candle actually shown: server forming, overridden by the live stream for 10m,
  // or with the stream's high/low/close merged in for the forming 1h / 1d candle.
  function _effectiveForming() {
    const f = payload && payload.forming;
    const lf = liveForming;
    if (!lf) return f || null;
    if (tf === '10m') {
      if (!f || lf.t >= f.t) return { t: lf.t, o: lf.o, h: lf.h, l: lf.l, c: lf.c, v: lf.v };
      return f;
    }
    if (f && lf.t >= f.t) {
      return { ...f, h: Math.max(f.h, lf.h), l: Math.min(f.l, lf.l), c: lf.c };
    }
    return f || null;
  }

  function _render(keepRange) {
    if (!payload || !_ensureChart()) return;
    const ts = chart.timeScale();
    const prevRange = keepRange ? ts.getVisibleLogicalRange() : null;
    const prevLen = keepRange && candles.data ? candles.data().length : 0;

    const bars = (payload.bars || []).filter(b => b && _num(b.t) != null && _num(b.c) != null);
    const pre  = (overlays.ext && tf === '10m' && Array.isArray(payload.pre)) ? payload.pre : [];
    const forming = _effectiveForming();
    const all = pre.concat(bars).sort((x, y) => x.t - y.t);
    if (forming && (!all.length || forming.t > all[all.length - 1].t)) all.push(forming);

    candles.setData(all.map(_candle));
    volume.setData(overlays.vol ? all.map(_vol) : []);

    const clouds = payload.clouds || {};
    const prov = payload.clouds_provisional || {};
    for (const name of ['8_9', '5_12', '34_50']) {
      const on = overlays['c' + name];
      let data = [];
      if (on && Array.isArray(clouds[name])) {
        data = clouds[name].map(p => ({ time: p.t, a: _num(p.a), b: _num(p.b) }));
        const pp = prov[name];
        if (forming && pp && pp.t === forming.t && (!data.length || pp.t > data[data.length - 1].time)) {
          data.push({ time: pp.t, a: _num(pp.a), b: _num(pp.b), p: true });
        }
      }
      bands[name].setData(data);
    }

    const mtf = payload.mtf;
    for (const name of ['5_12', '34_50']) {
      let solid = [], dotted = [];
      if (tf === '10m' && overlays.mtf && mtf && Array.isArray(mtf[name])) {
        solid = mtf[name].map(p => ({ time: p.t, a: _num(p.a), b: _num(p.b) }));
        const mf = mtf.forming && mtf.forming[name];
        if (forming && mf && (!solid.length || forming.t > solid[solid.length - 1].time)) {
          solid.push({ time: forming.t, a: _num(mf.a), b: _num(mf.b) });
        }
        const mp = mtf.provisional;
        if (mp && mp[name]) {
          const a = _num(mp[name].a), b = _num(mp[name].b);
          dotted = solid.filter(p => p.time >= mp.t).map(p => ({ time: p.time, a, b }));
        }
      }
      bands['mtf_' + name].setData(solid);
      bands['mtfp_' + name].setData(dotted);
    }

    bg.breaks = Array.isArray(payload.session_breaks) ? payload.session_breaks.slice() : [];
    bg.pre = pre.map(b => b.t);
    _drawLevels();
    bg.requestUpdate();

    if (prevRange && prevLen) {
      const atRight = prevRange.to >= prevLen - 2;
      const shift = atRight ? all.length - prevLen : 0;
      ts.setVisibleLogicalRange({ from: prevRange.from + shift, to: prevRange.to + shift });
    } else {
      const n = all.length;
      const span = tf === '10m' ? 140 : tf === '1h' ? 120 : 160;
      if (n) ts.setVisibleLogicalRange({ from: Math.max(0, n - span), to: n + 3 });
    }
    _msg(all.length ? '' : 'No bars');
  }

  function _updateFormingOnly() {
    if (!payload || !candles) return;
    const f = _effectiveForming();
    if (!f) return;
    const data = candles.data();
    const last = data.length ? data[data.length - 1] : null;
    if (last && f.t < last.time) return;             // older than shown — ignore
    candles.update(_candle(f));
    if (overlays.vol) volume.update(_vol(f));
  }

  // ── level lines ──────────────────────────────────────────────────────────────
  function _currentPrice() {
    const f = _effectiveForming();
    if (f) return f.c;
    const bars = payload && payload.bars;
    if (bars && bars.length) return bars[bars.length - 1].c;
    return levelsData ? _num(levelsData.price) : null;
  }

  function _drawLevels() {
    if (!candles) return;
    for (const pl of levelLines) { try { candles.removePriceLine(pl); } catch (_) { /* already gone */ } }
    levelLines = [];
    if (bg) bg.zones = [];
    if (!overlays.levels || !levelsData || levelsData.ticker !== ticker || !Array.isArray(levelsData.levels)) return;
    const px = _currentPrice();
    const levels = levelsData.levels.filter(l => l && typeof l === 'object');

    if (bg) {
      bg.zones = levels.filter(l => l.kind === 'sr_zone' && _num(l.low) != null && _num(l.high) != null)
        .map(l => ({ low: _num(l.low), high: _num(l.high), stale: !!l.stale }));
    }
    const pts = levels
      .filter(l => LEVEL_COLORS[l.kind] && _num(l.price) != null)
      .map(l => ({ price: _num(l.price), kind: l.kind, id: String(l.id || ''), label: String(l.label || ''), stale: !!l.stale }))
      .sort((x, y) => x.price - y.price);
    if (!pts.length) return;

    // merge within MERGE_PCT of price (or of the level when price is unknown)
    const ref = px || pts[pts.length - 1].price;
    const clusters = [];
    for (const p of pts) {
      const c = clusters[clusters.length - 1];
      if (c && (p.price - c.items[0].price) / ref * 100 <= MERGE_PCT) c.items.push(p);
      else clusters.push({ items: [p] });
    }
    for (const c of clusters) {
      c.price = c.items.reduce((s, p) => s + p.price, 0) / c.items.length;
      c.stale = c.items.every(p => p.stale);
      c.kind = c.items[0].kind;
    }
    const labeled = new Set();
    if (px != null) {
      clusters.filter(c => c.price > px).sort((x, y) => x.price - y.price).slice(0, LABELED_EACH).forEach(c => labeled.add(c));
      clusters.filter(c => c.price <= px).sort((x, y) => y.price - x.price).slice(0, LABELED_EACH).forEach(c => labeled.add(c));
    }
    for (const c of clusters) {
      const isLbl = labeled.has(c);
      const base = c.stale ? STALE_COLOR : LEVEL_COLORS[c.kind];
      const first = c.items[0];
      let title = '';
      if (isLbl) {
        title = (SHORT_LABELS[first.id] || first.label.slice(0, 24)) + (c.items.length > 1 ? ` ×${c.items.length}` : '');
        if (c.stale) title += ' (stale)';
      }
      levelLines.push(candles.createPriceLine({
        price: c.price, color: isLbl ? base : base + '55', lineWidth: 1,
        lineStyle: isLbl ? 0 : 1, axisLabelVisible: isLbl, title,
      }));
    }
  }

  // ── status chips (cloud state from /api/levels) ─────────────────────────────
  function _renderStatus() {
    const el = _el('chartStatusChips');
    if (!el) return;
    if (!levelsData || levelsData.ticker !== ticker || !Array.isArray(levelsData.levels) || !deps.chipsHtml) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = deps.chipsHtml(levelsData.levels.filter(l => l && typeof l === 'object'));
  }

  // ── data loading ─────────────────────────────────────────────────────────────
  async function _loadBars(keepRange) {
    if (!ticker || !deps.apiFetch) return;
    const seq = ++loadSeq;
    const t = ticker, f = tf;
    const ext = overlays.ext && f === '10m' && !_isVix(t) ? '&ext=1' : '';
    try {
      const data = await deps.apiFetch(`/api/bars?ticker=${encodeURIComponent(t)}&tf=${f}${ext}`);
      if (seq !== loadSeq || t !== ticker || f !== tf) return;
      if (!data || !Array.isArray(data.bars)) {
        console.warn(TAG, 'unexpected /api/bars payload for', t, f);
        if (!payload) _msg('Bars unavailable');
        return;
      }
      payload = data;
      if (liveForming && data.forming && liveForming.t < data.forming.t) liveForming = null;
      if (liveForming && !data.forming && data.bars.length && liveForming.t <= data.bars[data.bars.length - 1].t) liveForming = null;
      _render(keepRange);
    } catch (e) {
      console.warn(TAG, '/api/bars failed for', t, f, e.message || e);
      if (seq === loadSeq && !payload) _msg('Bars unavailable');
    } finally {
      if (seq === loadSeq) _scheduleClose();
    }
  }

  async function _loadLevels(force) {
    if (!ticker || !deps.apiFetch || document.hidden) return;
    if (!force && levelsFor === ticker && Date.now() - levelsTs < LEVELS_TTL_MS - 2000) return;
    const t = ticker;
    try {
      const d = await deps.apiFetch('/api/levels?ticker=' + encodeURIComponent(t));
      if (t !== ticker) return;
      if (!d || !Array.isArray(d.levels)) { console.warn(TAG, 'unexpected /api/levels payload for', t); return; }
      levelsData = d; levelsFor = t; levelsTs = Date.now();
      _drawLevels();
      if (bg) bg.requestUpdate();
      _renderStatus();
    } catch (e) {
      console.warn(TAG, '/api/levels failed for', t, e.message || e);
    }
  }

  function _scheduleClose() {
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (!ticker) return;
    const ms = _msToNextClose(tf, Date.now());
    if (ms == null) return;
    closeTimer = setTimeout(_safe(() => { closeTimer = null; _loadBars(true); }, 'bar-close refetch'),
      ms + CLOSE_GRACE_MS);
  }

  function _pollTick() {
    if (!ticker || document.hidden) return;
    const now = Date.now();
    const noStream = _isVix(ticker) || streamFlag === false || subscribed !== ticker ||
      (_inSession(now) && now - lastFormingMsg > STREAM_QUIET_MS);
    if (noStream) _loadBars(true);
    _loadLevels(false);
  }

  // ── ws ──────────────────────────────────────────────────────────────────────
  function _subscribe() {
    if (!deps.wsSend) return;
    if (subscribed && subscribed !== ticker) {
      deps.wsSend({ type: 'unsubscribe_bars', ticker: subscribed });
      subscribed = null;
    }
    if (!ticker || subscribed === ticker) return;
    if (deps.wsSend({ type: 'subscribe_bars', ticker })) {
      subscribed = ticker;
      streamFlag = null;
    }
  }

  function _onFormingBar(msg) {
    if (!ticker || msg.ticker !== ticker || msg.tf !== '10m') return;
    const b = msg.bar || {};
    const bar = { t: _num(b.t), o: _num(b.o), h: _num(b.h), l: _num(b.l), c: _num(b.c), v: _num(b.v) || 0 };
    if (bar.t == null || bar.c == null || bar.o == null || bar.h == null || bar.l == null) return;
    lastFormingMsg = Date.now();
    const prevT = liveForming ? liveForming.t : (payload && payload.forming ? payload.forming.t : null);
    liveForming = bar;
    if (!payload) return;
    if (prevT != null && bar.t > prevT) {
      // a new 10m window opened → the previous bar closed: refetch the official bar
      if (refetchDebounce) clearTimeout(refetchDebounce);
      refetchDebounce = setTimeout(() => { refetchDebounce = null; _loadBars(true); }, CLOSE_GRACE_MS);
      if (tf === '10m') { _render(true); return; }
    }
    _updateFormingOnly();
  }

  // ── controls ────────────────────────────────────────────────────────────────
  function _syncControls() {
    document.querySelectorAll('#chartTfChips [data-tf]').forEach(b => {
      const on = b.dataset.tf === tf;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    document.querySelectorAll('#chartOverlayChips [data-ov]').forEach(b => {
      const k = b.dataset.ov;
      const on = !!overlays[k];
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
      const na = (k === 'mtf' && tf !== '10m') || (k === 'ext' && (tf !== '10m' || _isVix(ticker)));
      b.disabled = na;
      b.classList.toggle('na', na);
    });
  }

  function _bindControls() {
    const tfWrap = _el('chartTfChips');
    if (tfWrap) tfWrap.addEventListener('click', _safe(e => {
      const b = e.target.closest('[data-tf]');
      if (!b || !TFS.includes(b.dataset.tf) || b.dataset.tf === tf) return;
      tf = b.dataset.tf;
      payload = null;
      _syncControls();
      if (candles) { candles.setData([]); volume.setData([]); }
      _msg(ticker ? 'Loading…' : '');
      _loadBars(false);
    }, 'tf change'));
    const ovWrap = _el('chartOverlayChips');
    if (ovWrap) ovWrap.addEventListener('click', _safe(e => {
      const b = e.target.closest('[data-ov]');
      if (!b || b.disabled || !(b.dataset.ov in DEFAULT_OVERLAYS)) return;
      const k = b.dataset.ov;
      overlays[k] = !overlays[k];
      _saveOverlays();
      _syncControls();
      if (k === 'ext') _loadBars(true);
      else _render(true);
    }, 'overlay toggle'));
  }

  // ── public API ──────────────────────────────────────────────────────────────
  const api = {
    init: _safe(function (d) {
      deps = { ...deps, ...(d || {}) };
      _bindControls();
      _syncControls();
      if (!pollTimer) pollTimer = setInterval(_safe(_pollTick, 'poll'), POLL_MS);
      document.addEventListener('visibilitychange', _safe(() => {
        if (!document.hidden && ticker) { _loadBars(true); _loadLevels(false); }
      }, 'visibility'));
    }, 'init'),

    setTicker: _safe(function (t) {
      const next = t ? String(t).toUpperCase() : null;
      if (next === ticker) return;
      ticker = next;
      payload = null; liveForming = null; levelsData = null; levelsFor = null;
      lastFormingMsg = 0;
      api.setBreakeven(null);
      if (_ensureChart()) {
        candles.setData([]); volume.setData([]);
        for (const k of Object.keys(bands)) bands[k].setData([]);
        _drawLevels();
      }
      _renderStatus();
      _syncControls();
      _msg(ticker ? 'Loading…' : 'Select a ticker');
      _subscribe();
      if (ticker) { _loadBars(false); _loadLevels(true); }
    }, 'setTicker'),

    onWsOpen: _safe(function () {
      subscribed = null;           // server side lost the subscription with the socket
      streamFlag = null;
      _subscribe();
    }, 'ws open'),

    onWsMessage: _safe(function (msg) {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'forming_bar') _onFormingBar(msg);
      else if (msg.type === 'bars_subscribed' && msg.ticker === subscribed) streamFlag = !!msg.stream;
      else if (msg.type === 'error' && typeof msg.error === 'string' && /bar|ticker/.test(msg.error)) {
        console.warn(TAG, 'ws:', msg.error);
      }
    }, 'ws message'),

    // Breakeven of a hovered strike: dashed cyan line; null clears.
    setBreakeven: _safe(function (price) {
      if (!candles) return;
      if (breakevenLine) { try { candles.removePriceLine(breakevenLine); } catch (_) { /* gone */ } breakevenLine = null; }
      const p = _num(price);
      if (p == null || p <= 0) return;
      breakevenLine = candles.createPriceLine({
        price: p, color: '#22d3ee', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: 'BE',
      });
    }, 'breakeven'),
  };

  window.CockpitChart = api;
})();
