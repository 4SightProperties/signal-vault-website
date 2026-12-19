// chart.js — Cockpit chart (center column) on TradingView Lightweight Charts v5.
//
// Data
//   GET /api/bars?ticker=&tf=10m|1h|1d[&ext=1]&basis=rth|ext|23h  candles, forming bar, clouds (aligned to
//       bars), clouds_provisional (forming bar only), 10m mtf (stepped 1h 5/12 + 34/50,
//       forming + provisional), session_breaks, pre (premarket 5m, ext=1 — aggregated to
//       10m client-side so premarket spacing matches the session bars), clouds_pre (ext=1: clouds for
//       those premarket bins — RTH basis: prior session's 16:00-bar values carried flat, dimmed +
//       dashed, tagged "prior close"; Ext / 23h basis: real basis EMAs, dimmed + dashed. The RTH
//       cloud points are unchanged and never bridge across the premarket bins)
//       vwap / vwap_forming / vwap_live (10m + 1h): session VWAP anchored 04:00 ET
//       (premarket always in the sum), drawn as a curve — one line per session, no joins,
//       axis tag at the latest value; Levels ▸ VWAP toggles it. The live stream bar
//       extends it: (pv + hlc3·v) / (V + v) from the vwap_live base of that 10m window.
//   GET /api/levels?ticker=                      level lines + cloud status chips
//   Lower pane (LWC v5 pane 1, shares the time scale): Volume · RVOL · Cloud spread ·
//   VIX (GET /api/bars?ticker=VIX&tf= + /api/levels?ticker=VIX), selection persisted.
//   VIX header readout (always on, any ticker): /api/levels?ticker=VIX every 60 s.
//   Pop-out (chart.html): same module; prefs are shared through localStorage, and a
//   change made in either window is applied live in the other via the storage event.
//   Levels popover ("Levels ▾"): one checkbox per level kind + "Labels: nearest 4 / all /
//   none", persisted (sv.chart.levels.v1). A hidden kind draws nothing — no line, no tag
//   (price lines and the zone primitive never drive autoscale anyway).
//   Layers popover ("Layers ▾"): cloud / 1h / premarket / ATR-zone toggles (sv.chart.overlays.v1),
//   and the cloud Basis row (sv.chart.basis.v1): RTH · signals (the live scanner's bars, default)
//   / Extended 04–20 / 23h. Basis = the bars the 10m + 1h clouds are computed on (server side);
//   the Ext toggle still only decides which candles are drawn. A non-signal basis is flagged
//   amber on the chart and in the cloud-state block so it is never read as what the scanner sees.
//   No swatch legend row: the two popovers carry the swatches.
//   Crosshair legend (top-left): hovered bar's OHLC / change / Vol·RVOL / 5/12 / 34/50 / VWAP.
//   Autoscale = visible candles only (+ a position's protective lines, chart-protect.js);
//   levels / zones / GEX / VWAP / clouds never stretch it — off-range tags pin to the edge.
//   Each ticker / tf load opens on VIEW_BARS[tf] bars with a RIGHT_GAP-bar right margin.
//   @ price: click the main pane → purple dotted "@ price" line + deps.onAtPrice(price);
//   cleared by the header chip, setAtPrice(null) or a ticker change.
//   ws  {type:"subscribe_bars", ticker} → {type:"forming_bar", ticker, tf:"10m", bar}
//
// Live forming candle: stocks update from forming_bar pushes (04:00–16:00; a premarket
// forming bar is drawn only on 10m with Ext on); VIX / tickers with no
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
  const LABELED_EACH   = 2;              // label 2 nearest above + 2 nearest below
  // Default visible range on every ticker / tf load: this many bars, plus RIGHT_GAP empty bars
  // right of the latest candle so it sits clear of the right-edge tags. User zoom / pan after
  // that is kept until the next ticker / tf change.
  const VIEW_BARS      = { '10m': 80, '1h': 60, '1d': 120 };
  const RIGHT_GAP      = 10;
  const LS_KEY         = 'sv.chart.overlays.v1';
  // (the old `levels` master switch is gone — the Levels popover owns level visibility;
  //  a saved `levels:false` from before is ignored so nobody is stuck with no levels)
  const DEFAULT_OVERLAYS = { c8_9: false, c5_12: true, c34_50: true, mtf: true,
                             ext: false, atrz: true };
  const LV_LS = 'sv.chart.levels.v1';
  const BASIS_LS     = 'sv.chart.basis.v1';
  const SIGNAL_BASIS = 'rth';                                  // the live scanner's basis
  const BASES = [
    { key: 'rth', label: 'RTH',      title: 'Regular session bars 09:30–16:00 (incl. the 16:00 bar), clock-hour 1h — exactly what the live scanner computes clouds on' },
    { key: 'ext', label: 'Extended', title: 'Bars 04:00–20:00 ET — display only, not what the scanner sees' },
    { key: '23h', label: '23h',      title: 'Every bar except the 20:00–21:00 gap (incl. overnight) — display only, not what the scanner sees' },
  ];
  // A level belongs to the first group that matches its id (ids) or kind.
  const LEVEL_GROUPS = [
    { key: 'saty',   label: 'Saty triggers',                  ids: ['saty_call', 'saty_put'] },
    // ±0.75 / ±1 ATR: no lines or tags on the main chart — the ATR-zone shading + strip carry them
    // (Layers ▸ ATR zones). Kept as groups (no popover row) so the ids still resolve.
    { key: 'atr1',   label: '±1 ATR',    ids: ['atr_upper_1', 'atr_lower_1'],       atrZone: true },
    { key: 'atr075', label: '±0.75 ATR', ids: ['zone_upper_075', 'zone_lower_075'], atrZone: true },
    { key: 'pd',     label: 'Prior day H/L',                  kind: 'pd' },
    { key: 'pdc',    label: 'Prior close',                    kind: 'pdc',
      title: 'Official close of the last completed session (Polygon daily bar); the Saty / ATR levels are offsets from it' },
    { key: 'ah',     label: 'Prior-day after-hours H/L',      kind: 'ah',
      title: "High / low of the prior session's 5m bars starting 16:00–19:55 ET (Polygon extended hours)" },
    { key: 'pm',     label: 'Premarket H/L',                  kind: 'pm' },
    { key: 'vwap',   label: 'VWAP',                           kind: 'vwap' },
    { key: 'gex',    label: 'GEX walls / flip / magnet (positioning)', kind: 'gex',
      title: 'Elite / admin. Call wall, put wall, gamma flip, magnet from options positioning — not signals. Faded = older than 20 min.' },
    { key: 'sr',     label: 'S/R pivot zones',                kind: 'sr_zone' },
    { key: 'round',  label: 'Round numbers',                  kind: 'round',
      title: 'SPY/QQQ every $5 ($10 heavier) · VIX whole numbers ≥ 18 (20/25/30… heavier), below 18 only 15 and 10 · ' +
             'other tickers the largest 1/2.5/5×10ⁿ step ≤ 2% of price (heavier at 5×/10×10ⁿ) · within ±3 daily ATR. Faint; heavy ones brighter.' },
    // Higher-timeframe clouds as flat zone bands (latest value, top to bottom of the cloud) across
    // the whole pane. The stepped 1h series on 10m (Layers ▸ 1h clouds) is separate and unchanged.
    { key: 'z_h34_50', label: '1H 34/50 zone', ids: ['cloud_1h_34_50'], zone: '1H 34/50', sec: 'Cloud zones (latest, flat)' },
    { key: 'z_d5_12',  label: 'Daily 5/12 zone',  ids: ['cloud_1d_5_12'],  zone: 'D 5/12' },
    { key: 'z_d20_21', label: 'Daily 20/21 zone', ids: ['cloud_1d_20_21'], zone: 'D 20/21' },
    { key: 'z_d34_50', label: 'Daily 34/50 zone', ids: ['cloud_1d_34_50'], zone: 'D 34/50' },
    { key: 'z_d50_55', label: 'Daily 50/55 zone', ids: ['cloud_1d_50_55'], zone: 'D 50/55' },
  ];
  const LABEL_MODES = { near4: 'nearest 4', all: 'all', none: 'none' };
  const DEFAULT_LV = {
    on: { saty: false, atr1: true, atr075: false, pd: true, pdc: true, ah: true, pm: true, vwap: true, gex: false, sr: false,
          round: false,                         // round numbers default OFF (Batch 1b)
          z_h34_50: true, z_d5_12: true, z_d20_21: false, z_d34_50: false, z_d50_55: false },
    labels: 'near4',
  };
  // Label mode by layout until the user picks one in the Levels popover (then it holds everywhere):
  // normal cockpit → nearest 4; full chart modes (F / Shift+F) and the pop-out → all.
  const LABELS_AUTO = { normal: 'near4', full: 'all' };
  // Layers popover rows (keys are DEFAULT_OVERLAYS keys); swatches come from STYLE.
  const LAYER_DEFS = [
    { key: 'c5_12',  label: '5/12 cloud',            sw: () => STYLE.clouds['5_12'].sw },
    { key: 'c34_50', label: '34/50 cloud',           sw: () => STYLE.clouds['34_50'].sw },
    { key: 'c8_9',   label: '8/9 cloud',             sw: () => STYLE.clouds['8_9'].sw },
    { key: 'mtf',    label: '1h clouds (10m only; 5/12 ref)', sw: () => [STYLE.mtf['5_12'].sw[1], STYLE.mtf['34_50'].sw[0]],
      title: '1h 34/50 is what the scanner uses; 1h 5/12 is reference only (the scanner does not compute it)' },
    { key: 'ext',    label: 'Premarket bars (10m)',  sw: () => ['rgba(148,163,184,0.45)', 'rgba(148,163,184,0.45)'] },
    { key: 'atrz',   label: 'ATR zones',             sw: () => [STYLE.atrZones.warn, STYLE.atrZones.hot] },
  ];
  const LOWER_LS       = 'sv.chart.lower.v1';
  const LOWER_MODES    = ['vol', 'rvol', 'spread', 'vix'];
  const DEFAULT_LOWER  = { mode: 'vol', vixInv: false };
  const RVOL_N         = 20;             // RVOL = bar volume / mean of the previous 20 bars
  const RVOL_MIN_N     = 5;              // fewer prior bars than this → no RVOL value
  const RVOL_CAP       = 4;              // RVOL scale tops out at 4× (taller bars clip; axis label still reads true)
  const VIX_LEVEL_IDS  = ['saty_call', 'saty_put', 'atr_upper_1', 'atr_lower_1', 'pd_high', 'pd_low'];

  // ── STYLE — every overlay colour / alpha / dash in one place ─────────────────
  // Palette "E2" (2026-12-15 styling pass: softer, flatter fills, lighter grid). Strongest →
  // weakest: 10m 5/12 fill, 8/9, 34/50 (blue up / amber down) — soft fills, no edges — then the
  // 1h stepped bands (hairline edges, near-empty fill, behind the 10m clouds), S/R zones.
  // `sw` = solid swatch colours for the Layers popover.
  const STYLE = {
    clouds: {                                   // 10m filled bands (fast EMA vs slow EMA), no edges
      '5_12':  { up: 'rgba(34,197,94,0.20)',  down: 'rgba(239,68,68,0.20)', edgeWidth: 0,
                 sw: ['#22c55e', '#ef4444'] },
      '8_9':   { up: 'rgba(45,212,191,0.15)', down: 'rgba(244,114,182,0.15)', edgeWidth: 0,
                 sw: ['#2dd4bf', '#f472b6'] },
      '34_50': { up: 'rgba(59,130,246,0.12)', down: 'rgba(245,176,65,0.13)', edgeWidth: 0,
                 sw: ['#3b82f6', '#f5b041'] },
      provisionalAlpha: 0.55,                   // forming-bar cloud segment
      // premarket bins (payload.clouds_pre): same colours, dimmed fill + dashed edges.
      // RTH basis = prior session's 16:00-bar values carried flat ("prior close" tag);
      // Ext / 23h basis = real basis EMAs (the amber "not signal basis" note covers them).
      pre: { alpha: 0.5, edgeAlpha: 0.55, dash: [3, 3], label: 'rgba(148,163,184,0.85)' },
    },
    mtf: {                                      // stepped 1h clouds on 10m: faint fill + 1px edges
      '5_12':  { up: 'rgba(34,197,94,0.035)', down: 'rgba(239,68,68,0.035)',
                 upEdge: 'rgba(74,222,128,0.24)', downEdge: 'rgba(248,113,113,0.24)',
                 sw: ['#4ade80', '#f87171'] },
      '34_50': { up: 'rgba(167,139,250,0.04)', down: 'rgba(167,139,250,0.04)',
                 upEdge: 'rgba(167,139,250,0.26)', downEdge: 'rgba(167,139,250,0.26)',
                 sw: ['#a78bfa', '#a78bfa'] },
      formingDash: [1.5, 3],                    // forming-hour step: dotted edges, no fill
    },
    zones: { fill: 'rgba(220,80,80,0.05)', border: 'rgba(220,80,80,0.55)',
             staleFill: 'rgba(120,120,130,0.04)', staleBorder: 'rgba(120,120,130,0.40)' },
    // GEX positioning levels: their own category — not the 1px structural lines, not cloud fills.
    // 3px dotted line (LWC SparseDotted) over a faint band, a solid filled pill (name + value) at
    // the pane's right edge and a filled axis label in the same colour. Stale (> 20 min) →
    // `staleAlpha` on line + band, hollow pill.
    gex: { callWall: '#14b8a6', putWall: '#ec4899', flip: '#a1a1aa', magnet: '#8b5cf6',
           width: 3, alpha: 0.95, lineStyle: 4, halo: 7, haloAlpha: 0.17, staleAlpha: 0.35, axisText: '#0b0e14' },
    // Higher-timeframe cloud zone bands: faint fill + dashed hairline edges, tag in `c`.
    htf: { cloud_1h_34_50: '#a78bfa', cloud_1d_5_12: '#e0b25c', cloud_1d_20_21: '#c98a5a',
           cloud_1d_34_50: '#6aa5d8', cloud_1d_50_55: '#8a9bc4',
           fillAlpha: 0.06, nearFillAlpha: 0.10, nearEdgeAlpha: 0.45, stale: '#5b6170' },        // no edge lines: the fill + an in-band label carry it
    // Structural level lines are neutral and faint (dashed when labelled, dotted when not);
    // the level's colour lives only in its right-edge label.
    lines: { labeled: 'rgba(148,163,184,0.30)', unlabeled: 'rgba(148,163,184,0.14)', stale: 'rgba(91,97,112,0.30)',
             near: 'rgba(203,213,225,0.55)' },          // within the near-price threshold: brighter, 2px
    levels: { saty: '#f5a524', pd: '#9aa0aa', pm: '#9aa0aa', vwap: '#d946ef', gex: '#8b5cf6',
              pdc: '#cbd5e1', ah: '#7dd3fc', round: '#64748b', roundHeavy: '#94a3b8',
              stale: '#5b6170', unlabeledAlpha: '55' },
    breakeven: '#22d3ee',
    atPrice: '#a855f7',
    watch: '#f59e0b',            // active watches (Phase 4): dashed amber, axis label on
    lower: {                                    // lower pane
      volUp: 'rgba(34,197,94,0.45)', volDown: 'rgba(239,68,68,0.45)',
      rvolHi: 'rgba(34,197,94,0.60)', rvolLo: 'rgba(148,163,184,0.38)', rvolLine: '#9aa0aa',
      spreadUp: 'rgba(34,197,94,0.65)', spreadDown: 'rgba(239,68,68,0.65)',
      vixUp: '#22c55e', vixDown: '#ef4444',
      stretchMain: 3, stretchLower: 1,
    },
    sessionBreak: 'rgba(148,163,184,0.20)',   // day / RTH open & close: 1px dashed
    sessionBreakDash: [3, 4],
    premarket: 'rgba(148,163,184,0.065)',     // grey shading behind premarket / post / overnight bars (Ext on)
    watermark: { color: 'rgba(148,163,184,0.055)', font: '700 72px system-ui, -apple-system, Segoe UI, sans-serif',
                 subFont: '600 18px system-ui, -apple-system, Segoe UI, sans-serif' },
    candle: { up: '#22c55e', down: '#ef4444', wickUp: 'rgba(34,197,94,0.62)', wickDown: 'rgba(239,68,68,0.62)' },
    grid: { vert: 'rgba(148,163,184,0.028)', horz: 'rgba(148,163,184,0.04)' },
    // Saty ATR zones (prior close ± 0.75 / 1 ATR, fixed for the day): strip always, faint
    // background only across today's regular session.
    atrZones: { warn: 'rgba(245,165,36,0.85)', hot: 'rgba(239,68,68,0.85)',
                warnBg: 'rgba(245,165,36,0.075)', hotBg: 'rgba(239,68,68,0.07)',
                label: { warn: 'rgba(245,165,36,0.30)', font: '600 11px system-ui, -apple-system, Segoe UI, sans-serif' },
                stripW: 3, staleAlpha: 0.4 },
    // Right-edge level tags: small boxed labels — rounded, tinted fill, 1px border in the
    // level colour, fixed padding on every side.
    tags: { font: '600 10px system-ui, -apple-system, Segoe UI, sans-serif', bg: 'rgba(11,14,20,0.92)',
            height: 16, padX: 6, gap: 4, radius: 3, tint: 0.07, borderAlpha: 0.45, rightInset: 7,   // clears the ATR strip
            ghostBg: 'rgba(11,14,20,0.55)', ghostAlpha: 0.85,
            pillFont: '700 10px system-ui, -apple-system, Segoe UI, sans-serif',
            maxNames: 3,                        // merged label: first 3 names, then "…" (hover has all)
            nearOutline: 'rgba(241,245,249,0.70)',     // near-price tag: full opacity + this 1px outline
            edgeAlpha: 0.8 },                           // off-range edge tag (▲ / ▼ pinned to the pane edge)
  };
  // Cluster representative when levels merge: the line sits at that level's exact price.
  const ATR_LEVEL_IDS = ['atr_upper_1', 'zone_upper_075', 'zone_lower_075', 'atr_lower_1'];   // shading only
  const KIND_PRIORITY = ['saty', 'vwap', 'pd', 'pdc', 'pm', 'ah', 'round'];
  const LINE_KINDS    = ['saty', 'pd', 'pdc', 'ah', 'pm', 'round'];   // structural price lines (VWAP is a curve; GEX own pass)
  // GEX ids → pill name + STYLE.gex colour key, in merge-priority order.
  // Order = base-colour priority for a merged pill: wall > flip > magnet. `name` alone,
  // `short` inside a merged pill ("PW · γ · MAG 632"), `full` in the hover.
  const GEX_DEFS = {
    gex_call_wall:    { name: 'CW',     short: 'CW',  full: 'Call wall',    color: 'callWall' },
    gex_put_wall:     { name: 'PW',     short: 'PW',  full: 'Put wall',     color: 'putWall' },
    gex_gamma_flip:   { name: 'γ flip', short: 'γ',   full: 'Gamma flip',   color: 'flip' },
    gex_gamma_magnet: { name: 'MAG',    short: 'MAG', full: 'Gamma magnet', color: 'magnet' },
  };
  const GEX_STALE_MS = 20 * 60_000;     // GEX older than this draws faded, "stale" in the hover
  const SHORT_LABELS = {
    saty_call: 'Saty C', saty_put: 'Saty P', atr_upper_1: '+1 ATR', atr_lower_1: '−1 ATR',
    zone_upper_075: '+.75 ATR', zone_lower_075: '−.75 ATR', pd_high: 'PDH', pd_low: 'PDL',
    pm_high: 'PMH', pm_low: 'PML', vwap: 'VWAP', pd_close: 'PDC', ah_high: 'AHH', ah_low: 'AHL',
    gex_call_wall: 'CW', gex_put_wall: 'PW', gex_gamma_flip: 'γ flip', gex_gamma_magnet: 'MAG',
  };
  const RIP_CELLS = [['cloud_10m_5_12', '5/12'], ['cloud_10m_34_50', '34/50']];        // 10m, as cells
  const RIP_DOTS  = [['1h', [['cloud_1h_5_12', '5/12'], ['cloud_1h_34_50', '34/50']]],   // higher tf, as dots
                     ['1d', [['cloud_1d_5_12', '5/12']]]];

  // ── module state ─────────────────────────────────────────────────────────────
  let deps = { apiFetch: null, wsSend: null, esc: null, onLevels: null, onAtPrice: null, onPaint: null };
  // First render per ticker of the candles + clouds ('chart') and of the level lines ('levels')
  // → deps.onPaint(step, ticker) once each (cockpit RUM timing; display diagnostics only).
  let paintedFor = { chart: null, levels: null, token: -1 };
  function _firstPaint(step, t) {
    if (!deps.onPaint || t !== ticker) return;
    if (paintedFor.token !== tickerToken) paintedFor = { chart: null, levels: null, token: tickerToken };
    if (paintedFor[step] === t) return;
    paintedFor[step] = t;
    try { deps.onPaint(step, t); } catch (e) { console.warn(TAG, 'onPaint hook failed:', e.message || e); }
  }
  let overlays = _loadOverlays();
  let lvPrefs = _loadLv();
  let basis = _loadBasis();
  let ticker = null, tf = '10m';
  let payload = null;          // last /api/bars for (ticker, tf)
  let levelsData = null, levelsTs = 0, levelsFor = null;
  let loadSeq = 0;             // bumps on every /api/bars request — only the newest one renders
  let viewToken = 0;           // bumps on every ticker / tf change — responses for an older view are dropped
  let tickerToken = 0;         // bumps on every ticker change — guards /api/levels (tf-independent)
  let tickerAbort = null;      // AbortController: a ticker change cancels the old ticker's bars / levels
  let viewFresh = true;        // next render of this view: re-enable autoscale, fit, jump to latest bar
  let subscribed = null;       // ticker subscribed over ws
  let streamFlag = null;       // bars_subscribed.stream for `subscribed`
  let lastFormingMsg = 0;
  let liveForming = null;      // latest forming_bar for ticker (10m window)
  let closeTimer = null, pollTimer = null, refetchDebounce = null;
  let breakevenLine = null, breakevenPrice = null;
  let atLine = null, atPrice = null;   // user-set "@ price" (survives tf changes, not ticker changes)
  let levelLines = [];
  let watchList = [], watchLines = [];   // the member's watches (dashboard.js setWatches) / their lines
  let gexAllowed = false;      // setGexAccess(): Elite / admin only — Pro gets no GEX lines, pills or popover row

  let lower = _loadLower();    // {mode: 'vol'|'rvol'|'spread'|'vix'|null, vixInv}
  let lowerRefs = {};          // series living in pane 1 for the current mode
  let lowerLines = [];         // price lines on lower series (RVOL 1.0×, VIX levels)
  let lastAll = [];            // bars currently shown on the main pane (premarket + session + forming)
  let vixPayload = null, vixLevels = null, vixLevelsTs = 0, vixSeq = 0;

  let chart = null, candles = null, bg = null;
  let vwapSeries = [];
  const dbg = { renders: 0, candleSetData: 0, fits: 0 };   // read by dev/harness-check.js only         // line-series pool, one per session segment (no joins)
  const bands = {};            // name -> series (8_9, 5_12, 34_50, mtf_5_12, mtf_34_50, mtfp_5_12, mtfp_34_50,
                               //                 pre_8_9, pre_5_12, pre_34_50 — premarket bins, clouds_pre)
  const preViews = {};         // name -> BandView of pre_<name> (its .label is set per render)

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
  // '#rrggbb' + alpha → rgba()
  function _rgba(hex, a) {
    const n = parseInt(String(hex).slice(1), 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  // Premarket cloud style: the 10m cloud's colours, dimmed fill (STYLE.clouds.pre.alpha) + dashed edges.
  function _preStyle(name) {
    const c = STYLE.clouds[name], p = STYLE.clouds.pre;
    return { up: c.up, down: c.down, upEdge: _rgba(c.sw[0], p.edgeAlpha), downEdge: _rgba(c.sw[1], p.edgeAlpha),
             edgeWidth: 1, dash: p.dash, alpha: p.alpha };
  }
  // '#rrggbb' mixed toward '#rrggbb' by t (0 → a, 1 → b), as an opaque hex
  function _mix(a, b, t) {
    const x = parseInt(a.slice(1), 16), y = parseInt(b.slice(1), 16);
    const ch = sh => Math.round(((x >> sh) & 255) * (1 - t) + ((y >> sh) & 255) * t);
    return '#' + [16, 8, 0].map(sh => ch(sh).toString(16).padStart(2, '0')).join('');
  }
  // 350 → "350", 327.861 → "327.86"
  function _fmtLv(p) { return Math.abs(p - Math.round(p)) < 0.005 ? String(Math.round(p)) : p.toFixed(2); }
  // GEX level age from its as_of (null: unknown). Stale = older than GEX_STALE_MS; with no
  // as_of, fall back to the server's own stale flag.
  function _gexAgeMs(l) {
    const t = l && l.as_of ? Date.parse(l.as_of) : NaN;
    return Number.isFinite(t) ? Math.max(0, Date.now() - t) : null;
  }
  function _gexStale(l) { const a = _gexAgeMs(l); return a != null ? a > GEX_STALE_MS : !!(l && l.stale); }
  function _fmtAge(ms) {
    if (ms == null) return '';
    const m = Math.round(ms / 60_000);
    return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
  }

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
  function _loadBasis() {
    try {
      const v = JSON.parse(localStorage.getItem(BASIS_LS) || 'null');
      return BASES.some(b => b.key === v) ? v : SIGNAL_BASIS;
    } catch (e) {
      console.warn(TAG, 'basis pref unreadable:', e.message || e);
      return SIGNAL_BASIS;
    }
  }
  function _saveBasis() {
    try { localStorage.setItem(BASIS_LS, JSON.stringify(basis)); }
    catch (e) { console.warn(TAG, 'basis pref not saved:', e.message || e); }
  }
  // Basis the shown payload was actually computed on (null: VIX / no payload).
  function _payloadBasis() {
    return payload && payload.ticker === ticker && typeof payload.basis === 'string' ? payload.basis : null;
  }
  function _basisLabel(k) { const d = BASES.find(b => b.key === k); return d ? d.label : String(k); }
  function _basisUnavailable(k) {
    if (_isVix(ticker)) return k !== SIGNAL_BASIS;
    const av = payload && payload.ticker === ticker ? payload.basis_available : null;
    return !!(av && av[k] === false);
  }

  function _loadLv() {
    const out = { on: { ...DEFAULT_LV.on }, labels: DEFAULT_LV.labels, labelsExplicit: false, satyOffDefault: true };
    try {
      const o = JSON.parse(localStorage.getItem(LV_LS) || 'null');
      if (o && typeof o === 'object') {
        if (o.on && typeof o.on === 'object') {
          for (const k of Object.keys(DEFAULT_LV.on)) if (typeof o.on[k] === 'boolean') out.on[k] = o.on[k];
        }
        if (o.labels in LABEL_MODES) out.labels = o.labels;
        else if (o.labels === 'near6') out.labels = 'near4';          // pre-2026-12-14 pref
        // labels saved before 2026-12-15 were the default being persisted, not a choice
        out.labelsExplicit = !!o.labelsExplicit && o.labels in LABEL_MODES;
        // Saty triggers default flipped to OFF (2026-12-15). A pref saved before that holds the
        // old default (on), not a choice: reset it once. A later explicit toggle is kept.
        if (!o.satyOffDefault) out.on.saty = false;
      }
    } catch (e) {
      console.warn(TAG, 'level prefs unreadable:', e.message || e);
    }
    return out;
  }
  function _saveLv() {
    try { localStorage.setItem(LV_LS, JSON.stringify(lvPrefs)); }
    catch (e) { console.warn(TAG, 'level prefs not saved:', e.message || e); }
  }
  // Full chart (dashboard.js sets body.cc-full / cc-full-rail) or the pop-out window.
  function _isFullLayout() {
    const b = document.body;
    return !!(b && (b.classList.contains('cc-full') || b.classList.contains('cc-full-rail'))) || !_el('chartFullBtn');
  }
  function _labelMode() {
    return lvPrefs.labelsExplicit ? lvPrefs.labels : LABELS_AUTO[_isFullLayout() ? 'full' : 'normal'];
  }
  function _lvGroup(l) {
    for (const g of LEVEL_GROUPS) {
      if (g.ids ? g.ids.includes(l.id) : l.kind === g.kind) return g.key;
    }
    return null;
  }
  function _lvVisible(l) {
    const g = _lvGroup(l);
    if (g === 'gex' && !gexAllowed) return false;
    if (g === 'saty' && satyAuto) return true;            // focused signal is a Saty cross
    return !!(g && lvPrefs.on[g]);
  }
  // Saty triggers auto-show while the focused ticker's selected signal is a saty_cross
  // (setSignalSetup). Never written to the saved prefs: focus on anything else (a non-Saty
  // signal, the watchlist, search) hides them again unless the user switched them on.
  let satyAuto = false;
  function _lvColor(key) {
    const grp = LEVEL_GROUPS.find(g => g.key === key);
    if (grp && grp.zone) return STYLE.htf[grp.ids[0]];
    if (key === 'gex') return STYLE.gex.callWall;
    if (key === 'saty' || key === 'atr1' || key === 'atr075') return STYLE.levels.saty;
    if (key === 'round') return STYLE.levels.roundHeavy;
    if (key === 'sr') return STYLE.zones.border;
    return STYLE.levels[key];
  }

  function _loadLower() {
    try {
      const o = JSON.parse(localStorage.getItem(LOWER_LS) || 'null');
      const out = { ...DEFAULT_LOWER };
      if (o && typeof o === 'object') {
        if (o.mode === null || LOWER_MODES.includes(o.mode)) out.mode = o.mode;
        if (typeof o.vixInv === 'boolean') out.vixInv = o.vixInv;
      }
      return out;
    } catch (e) {
      console.warn(TAG, 'lower-pane prefs unreadable:', e.message || e);
      return { ...DEFAULT_LOWER };
    }
  }
  function _saveLower() {
    try { localStorage.setItem(LOWER_LS, JSON.stringify(lower)); }
    catch (e) { console.warn(TAG, 'lower-pane prefs not saved:', e.message || e); }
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

  // ── band custom series ──────────────────────────────────────────────────────
  // mode 'fill':    filled area between fast `a` and slow `b`, edge lines, colour by
  //                 a >= b; points flagged p:true (forming bar) are drawn provisional.
  // mode 'outline': stepped band — one horizontal step per bar, faint fill between a and b
  //                 plus 1px edges, coloured by a >= b. `forming` = dotted edges, no fill
  //                 (it overlays the solid band for the same bars).
  class BandView {
    constructor(style, mode, forming) {
      this._style = style;
      this._mode = mode;
      this._forming = !!forming;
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
      // LWC only recomputes x for bars inside visibleRange — bars outside it carry stale
      // coordinates (after a resize/scroll), so never draw past it.
      if (!d.visibleRange) return;
      const from = Math.max(0, d.visibleRange.from);
      const to   = Math.min(d.bars.length, d.visibleRange.to);
      target.useMediaCoordinateSpace(({ context: ctx }) => {
        if (this._mode === 'outline') this._outline(ctx, d, from, to, pc);
        else this._fill(ctx, d, from, to, pc);
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
      });
    }
    _fill(ctx, d, from, to, pc) {
      const st = this._style;
      ctx.lineWidth = st.edgeWidth || 1;
      ctx.setLineDash(st.dash || []);
      let prev = null, first = null;
      for (let i = from; i < to; i++) {
        const bar = d.bars[i], od = bar.originalData;
        const ya = od.a == null ? null : pc(od.a), yb = od.b == null ? null : pc(od.b);
        if (ya == null || yb == null) { prev = null; continue; }
        if (od.brk) prev = null;                  // premarket bins drawn between: no join across them
        if (!first) first = { x: bar.x, y: Math.min(ya, yb) };
        const up = od.a >= od.b;
        ctx.fillStyle   = up ? st.up : st.down;
        ctx.strokeStyle = up ? st.upEdge : st.downEdge;
        ctx.globalAlpha = (od.p ? STYLE.clouds.provisionalAlpha : 1) * (st.alpha || 1);
        if (prev) {
          ctx.beginPath();
          ctx.moveTo(prev.x, prev.ya); ctx.lineTo(bar.x, ya);
          ctx.lineTo(bar.x, yb); ctx.lineTo(prev.x, prev.yb); ctx.closePath();
          ctx.fill();
          if (st.edgeWidth) {
            ctx.beginPath();
            ctx.moveTo(prev.x, prev.ya); ctx.lineTo(bar.x, ya);
            ctx.moveTo(prev.x, prev.yb); ctx.lineTo(bar.x, yb);
            ctx.stroke();
          }
        } else {
          const w = Math.max(2, d.barSpacing * 0.6);
          ctx.fillRect(bar.x - w / 2, Math.min(ya, yb), w, Math.abs(ya - yb) || 1);
        }
        prev = { x: bar.x, ya, yb };
      }
      if (this.label && first) {                  // e.g. "prior close" over the premarket band's start
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        ctx.font = '10px system-ui, -apple-system, sans-serif';
        ctx.textBaseline = 'bottom';
        ctx.fillStyle = STYLE.clouds.pre.label;
        ctx.fillText(this.label, first.x + 2, first.y - 3);
      }
    }
    _outline(ctx, d, from, to, pc) {
      const st = this._style;
      const half = d.barSpacing / 2;
      ctx.lineWidth = 1;
      ctx.setLineDash(this._forming ? STYLE.mtf.formingDash : []);
      let prev = null;
      for (let i = from; i < to; i++) {
        const bar = d.bars[i], od = bar.originalData;
        const ya = od.a == null ? null : pc(od.a), yb = od.b == null ? null : pc(od.b);
        if (ya == null || yb == null) { prev = null; continue; }
        const up = od.a >= od.b;
        const x0 = bar.x - half, x1 = bar.x + half;
        if (!this._forming) {
          ctx.fillStyle = up ? st.up : st.down;
          ctx.fillRect(x0, Math.min(ya, yb), x1 - x0, Math.max(1, Math.abs(ya - yb)));
        }
        ctx.strokeStyle = up ? st.upEdge : st.downEdge;
        ctx.beginPath();
        for (const [y, py] of [[ya, prev && prev.ya], [yb, prev && prev.yb]]) {
          if (py != null && Math.abs(py - y) > 0.5) { ctx.moveTo(x0, py); ctx.lineTo(x0, y); }
          ctx.moveTo(x0, y); ctx.lineTo(x1, y);
        }
        ctx.stroke();
        prev = { ya, yb };
      }
    }
  }

  // ── pane primitive ─────────────────────────────────────────────────────────
  // background: session breaks, premarket shading, S/R zones (hairline borders + faint fill)
  // top:        level / breakeven tags, right-aligned INSIDE the pane so they never cover
  //             the price-scale tick labels; stacked so they don't overlap each other.
  class BgPrimitive {
    constructor() {
      this.breaks = []; this.pre = []; this.zones = []; this.tags = []; this._p = null; this.lastTags = [];
      this.htf = [];          // {low, high, color} higher-timeframe cloud zone bands (full width)
      this.halos = [];        // {price, r, fill} faint band around each GEX line
      this.vwapTag = null;    // VWAP name tag (set by _renderVwap; joins the tag de-overlap)
      this.watermark = null;  // {text, sub} faint ticker in the pane background
      this.atr = null;        // {u1, u075, l075, l1, anchor, atr, basis: 'open'|'close', stale} | null
      this.session = null;    // {from, to, open} today's regular-session bar times | null
      this.pxFn = null;       // () => live price, for the edge tags' distance %
      this.legendBox = null;  // {right, bottom} of the top-left legend (tags stay below it)
    }
    attached(p) { this._p = p; }
    detached() { this._p = null; }
    updateAllViews() {}
    requestUpdate() { if (this._p) this._p.requestUpdate(); }
    // Zones / tags / breaks never stretch the price scale — autoscale follows the bars only.
    autoscaleInfo() { return null; }
    clear() {
      this.breaks = []; this.pre = []; this.zones = []; this.tags = []; this.htf = []; this.halos = [];
      this.vwapTag = null;
      this.atr = null; this.session = null; this.watermark = null;
      this.requestUpdate();
    }
    // Price bands of the ATR zones: [hi, lo, colourKey]. Beyond ±1 ATR runs off the pane.
    _atrBands() {
      const a = this.atr;
      if (!a) return [];
      const inBand = `0.75–1 ATR from ${a.basis === 'open' ? 'open' : 'close'}`;
      return [[Infinity, a.u1, 'hot', 'beyond +1 ATR'], [a.u1, a.u075, 'warn', inBand],
              [a.l075, a.l1, 'warn', inBand], [a.l1, -Infinity, 'hot', 'beyond −1 ATR']];
    }
    // Hover text for the ATR band (shading or right-edge strip) under pane y, or ''.
    atrHover(y, x, W) {
      if (!this._p || !this.atr) return '';
      const s = this._p.series, p = s.coordinateToPrice(y);
      if (p == null) return '';
      const a = this.atr, f = v => v.toFixed(2);
      // the shading only spans today's session; the strip is always there
      if (x < W - STYLE.atrZones.stripW - 6 && !this._inSessionX(x, W)) return '';
      const st = a.stale ? ' (stale)' : '';
      // anchor = today's open from the bell, the prior close before it (HeaderCells.atrZoneAnchor)
      const who = a.basis === 'open' ? 'Open' : 'Prior close';
      if (p >= a.u1 || p <= a.l1) return `${who} ${f(a.anchor)} ± beyond 1 ATR (${f(a.atr)})${st}`;
      if (p >= a.u075 || p <= a.l075) return `${who} ${f(a.anchor)} ± 0.75–1 ATR (${f(a.atr)})${st}`;
      return '';
    }
    _inSessionX(x, W) {
      if (!this.session || !this._p) return false;
      const ts = this._p.chart.timeScale(), half = (ts.options().barSpacing || 6) / 2;
      const x0 = ts.timeToCoordinate(this.session.from), xl = ts.timeToCoordinate(this.session.to);
      if (x0 == null || xl == null) return false;
      return x >= x0 - half && x <= (this.session.open ? W : xl + half);
    }
    _bandY(s, hi, lo, H) {
      const yh = hi === Infinity ? -1 : s.priceToCoordinate(hi);
      const yl = lo === -Infinity ? H + 1 : s.priceToCoordinate(lo);
      if (yh == null || yl == null) return null;
      const top = Math.max(-1, Math.min(yh, yl)), bot = Math.min(H + 1, Math.max(yh, yl));
      return bot > top ? [top, bot] : null;
    }
    paneViews() {
      const self = this;
      return [
        { zOrder: () => 'bottom',
          renderer: () => ({ draw() {}, drawBackground(target) { self._drawBg(target); } }) },
        { zOrder: () => 'top',
          renderer: () => ({ draw(target) { self._drawStrip(target); self._drawTags(target); } }) },
      ];
    }
    _drawBg(target) {
      if (!this._p) return;
      const ts = this._p.chart.timeScale();
      const s  = this._p.series;
      const half = (ts.options().barSpacing || 6) / 2;
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        const H = mediaSize.height, W = mediaSize.width;
        if (this.watermark && this.watermark.text) {
          const M = STYLE.watermark;
          ctx.save();
          ctx.fillStyle = M.color;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.font = M.font;
          ctx.fillText(this.watermark.text, W / 2, H / 2 - 8);
          if (this.watermark.sub) { ctx.font = M.subFont; ctx.fillText(this.watermark.sub, W / 2, H / 2 + 38); }
          ctx.restore();
        }
        if (this.atr && this.session) {
          const Z = STYLE.atrZones;
          const x0 = ts.timeToCoordinate(this.session.from);
          const xl = ts.timeToCoordinate(this.session.to);
          if (x0 != null && xl != null) {
            const left = Math.max(0, x0 - half);
            const right = this.session.open ? W : Math.min(W, xl + half);   // live session runs to the edge
            ctx.globalAlpha = this.atr.stale ? Z.staleAlpha : 1;
            for (const [hi, lo, k, name] of this._atrBands()) {
              const yy = this._bandY(s, hi, lo, H);
              if (!yy || right <= left) continue;
              ctx.fillStyle = k === 'hot' ? Z.hotBg : Z.warnBg;
              ctx.fillRect(left, yy[0], right - left, yy[1] - yy[0]);
              // faint in-band name (watermark style), only where the band is tall enough to hold it
              if (k === 'warn' && yy[1] - yy[0] >= 14 && right - left >= 90) {
                ctx.save();
                ctx.fillStyle = Z.label.warn; ctx.font = Z.label.font;
                ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
                ctx.fillText(name, (left + right) / 2, (yy[0] + yy[1]) / 2);
                ctx.restore();
              }
            }
            ctx.globalAlpha = 1;
          }
        }
        ctx.fillStyle = STYLE.premarket;
        for (const t of this.pre) {
          const x = ts.timeToCoordinate(t);
          if (x != null) ctx.fillRect(x - half, 0, half * 2, H);
        }
        ctx.lineWidth = 1;
        for (const z of this.zones) {
          const y1 = s.priceToCoordinate(z.high), y2 = s.priceToCoordinate(z.low);
          if (y1 == null || y2 == null) continue;
          const top = Math.min(y1, y2), bot = Math.max(y1, y2);
          ctx.fillStyle = z.stale ? STYLE.zones.staleFill : STYLE.zones.fill;
          ctx.fillRect(0, top, W, Math.max(1, bot - top));
          ctx.strokeStyle = z.stale ? STYLE.zones.staleBorder : STYLE.zones.border;
          ctx.beginPath();
          ctx.moveTo(0, Math.round(top) + 0.5); ctx.lineTo(W, Math.round(top) + 0.5);
          ctx.moveTo(0, Math.round(bot) + 0.5); ctx.lineTo(W, Math.round(bot) + 0.5);
          ctx.stroke();
        }
        const Z = STYLE.htf;
        for (const z of this.htf) {
          const y1 = s.priceToCoordinate(z.high), y2 = s.priceToCoordinate(z.low);
          if (y1 == null || y2 == null) continue;
          const top = Math.min(y1, y2), bot = Math.max(y1, y2);
          if (bot < -1 || top > H + 1) continue;
          ctx.fillStyle = _rgba(z.color, z.near ? Z.nearFillAlpha : Z.fillAlpha);
          ctx.fillRect(0, top, W, Math.max(1, bot - top));
          if (z.near) {                                  // near price: hairline edges
            ctx.fillStyle = _rgba(z.color, Z.nearEdgeAlpha);
            ctx.fillRect(0, Math.round(top), W, 1); ctx.fillRect(0, Math.round(bot) - 1, W, 1);
          }
        }
        for (const h of this.halos) {
          const y = s.priceToCoordinate(h.price);
          if (y == null) continue;
          ctx.fillStyle = h.fill;
          ctx.fillRect(0, y - h.r, W, h.r * 2);
        }
        ctx.strokeStyle = STYLE.sessionBreak;
        ctx.setLineDash(STYLE.sessionBreakDash);
        ctx.beginPath();
        for (const t of this.breaks) {
          const x = ts.timeToCoordinate(t);
          if (x == null) continue;
          const xs = Math.round(x - half) + 0.5;
          ctx.moveTo(xs, 0); ctx.lineTo(xs, H);
        }
        ctx.stroke();
        ctx.setLineDash([]);
      });
    }
    _drawStrip(target) {
      if (!this._p || !this.atr) return;
      const s = this._p.series, Z = STYLE.atrZones;
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        const H = mediaSize.height, x = mediaSize.width - Z.stripW;
        ctx.globalAlpha = this.atr.stale ? Z.staleAlpha : 1;
        for (const [hi, lo, k] of this._atrBands()) {
          const yy = this._bandY(s, hi, lo, H);
          if (!yy) continue;
          ctx.fillStyle = k === 'hot' ? Z.hot : Z.warn;
          ctx.fillRect(x, yy[0], Z.stripW, yy[1] - yy[0]);
        }
        ctx.globalAlpha = 1;
      });
    }
    // Tag kinds: plain box `${text}  ${price}`; pill (GEX: rounded ends, bolder, own value
    // text); band (zone label: centred on the visible part of [low, high], no price). `alpha`
    // fades the whole tag (stale GEX). lastTags keeps hit boxes for the hover tooltip.
    _drawTags(target) {
      const all = this.vwapTag ? this.tags.concat([this.vwapTag]) : this.tags;
      if (!this._p || !all.length) { this.lastTags = []; return; }
      const s = this._p.series;
      const T = STYLE.tags;
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        ctx.textBaseline = 'middle';
        const H = mediaSize.height;
        const items = [];
        const px = this.pxFn ? this.pxFn() : null;
        // Off the visible price range (autoscale follows the candles only): an edge tag pinned
        // to the top / bottom — "▲ +1 ATR 367.32 · +3.1%" — that joins the de-overlap.
        const edgeText = (base, price, up) => {
          const pct = px ? (price / px - 1) * 100 : null;
          return `${up ? '▲' : '▼'} ${base}` + (pct != null ? ` · ${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(1)}%` : '');
        };
        for (const tag of all) {
          let y, edge = 0, text;
          if (tag.band) {
            const ya = s.priceToCoordinate(tag.band[1]), yb = s.priceToCoordinate(tag.band[0]);
            if (ya == null || yb == null) continue;
            const top = Math.max(Math.min(ya, yb), 0), bot = Math.min(Math.max(ya, yb), H);
            if (bot - top < 2) {                           // band is off the pane → edge tag at its near edge
              edge = Math.max(ya, yb) < H / 2 ? -1 : 1;
              const p = edge < 0 ? tag.band[0] : tag.band[1];
              y = edge < 0 ? Math.max(ya, yb) : Math.min(ya, yb);
              text = edgeText(`${tag.text} ${_fmtLv(p)}`, p, edge < 0);
            } else {
              y = (top + bot) / 2;
              text = tag.text;
            }
          } else {
            y = s.priceToCoordinate(tag.price);
            if (y == null) continue;
            const base = `${tag.text}  ${tag.priceText || tag.price.toFixed(2)}`;
            if (y < 0 || y > H) { edge = y < 0 ? -1 : 1; text = edgeText(base, tag.price, edge < 0); }
            else text = base;
          }
          ctx.font = tag.pill ? T.pillFont : T.font;
          const padX = tag.pill ? T.padX + 2 : T.padX;
          const near = !!tag.near && !edge;
          items.push({ y: edge < 0 ? -1 : edge > 0 ? H - T.height / 2 : y, sortY: y, edge,
                       text, color: tag.color, pill: !!tag.pill, hollow: !!tag.hollow, ghost: !!tag.ghost && !near,
                       alpha: near ? 1 : (tag.alpha == null ? 1 : tag.alpha) * (edge ? T.edgeAlpha : 1), near,
                       hover: tag.hover || '', padX, w: ctx.measureText(text).width + padX * 2 });
        }
        // true price order (an edge tag keeps its place: farther-off ones sit nearer the edge)
        items.sort((a, b) => a.sortY - b.sortY);
        // a short pane can't hold every tag: edge tags go first, farthest off-range first
        // never under the top-left legend: when it reaches into the tag column, tags start below it
        const lg = this.legendBox, tagL = mediaSize.width - T.rightInset - Math.max(0, ...items.map(it => it.w));
        const topY = lg && lg.right > tagL - 4 ? lg.bottom + 3 : 0;
        const cap = Math.max(1, Math.floor((H - topY + T.gap) / (T.height + T.gap)));
        while (items.length > cap) {
          const first = items[0], last = items[items.length - 1];
          const cand = [first.edge ? 0 : -1, last.edge ? items.length - 1 : -1].filter(i => i >= 0);
          if (!cand.length) break;
          const i = cand.length === 2 ? (-first.sortY >= last.sortY - H ? 0 : items.length - 1) : cand[0];
          items.splice(i, 1);
        }
        // de-overlap inside the pane: top-down push (each tag at least one step below the
        // previous, never above the pane), then bottom-up pull (never below the pane). The
        // tag moves; its leader line goes back to the level's true price.
        const step = T.height + T.gap;
        const top0 = topY + T.height / 2, bot0 = H - T.height / 2;
        for (let i = 0; i < items.length; i++) {
          const prev = i ? items[i - 1].yy + step : top0;
          items[i].yy = Math.max(items[i].y, prev);
        }
        for (let i = items.length - 1; i >= 0; i--) {
          const lim = i === items.length - 1 ? bot0 : items[i + 1].yy - step;
          items[i].yy = Math.min(items[i].yy, lim);
        }
        const box = (x, y, w, h, r) => {
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(x, y, w, h, r); else ctx.rect(x, y, w, h);
        };
        const hits = [];
        for (const it of items) {
          const x = Math.round(mediaSize.width - T.rightInset - it.w);
          const top = Math.round(it.yy - T.height / 2);
          const r = it.pill ? T.height / 2 : T.radius;
          ctx.lineWidth = 1;
          ctx.strokeStyle = it.color;
          if (it.ghost) {                                // zone label: no border, translucent base
            ctx.globalAlpha = it.alpha;
            ctx.fillStyle = T.ghostBg;
            box(x, top, it.w, T.height, r); ctx.fill();
          } else if (it.pill && !it.hollow) {            // GEX: solid filled pill, dark text (stale → hollow)
            ctx.globalAlpha = it.alpha;
            ctx.fillStyle = it.color;
            box(x, top, it.w, T.height, r); ctx.fill();
          } else {
            ctx.globalAlpha = it.alpha;
            ctx.fillStyle = T.bg;                        // opaque base, then a tint of the level colour
            box(x, top, it.w, T.height, r); ctx.fill();
            ctx.globalAlpha = T.tint * it.alpha;
            ctx.fillStyle = it.color;
            box(x, top, it.w, T.height, r); ctx.fill();
            ctx.globalAlpha = T.borderAlpha * it.alpha;
            box(x + 0.5, top + 0.5, it.w - 1, T.height - 1, Math.max(0, r - 0.5)); ctx.stroke();
          }
          if (!it.edge && Math.abs(it.yy - it.y) > 1) {   // leader back to the true price
            ctx.globalAlpha = 0.5 * it.alpha;
            ctx.beginPath(); ctx.moveTo(x, it.yy); ctx.lineTo(x - 6, it.y); ctx.stroke();
          }
          if (it.near) {                                 // near price: subtle light outline
            ctx.globalAlpha = 1;
            ctx.strokeStyle = T.nearOutline;
            box(x - 1.5, top - 1.5, it.w + 3, T.height + 3, r + 1.5); ctx.stroke();
          }
          ctx.globalAlpha = (it.ghost ? T.ghostAlpha : 1) * it.alpha;
          ctx.font = it.pill ? T.pillFont : T.font;
          ctx.fillStyle = it.pill && !it.hollow ? STYLE.gex.axisText : it.color;
          ctx.fillText(it.text, x + it.padX, top + T.height / 2 + 0.5);
          ctx.globalAlpha = 1;
          hits.push({ y: it.y, yy: it.yy, h: T.height, x, w: it.w, text: it.text, hover: it.hover, near: it.near });
        }
        this.lastTags = hits;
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
      grid: { vertLines: { color: STYLE.grid.vert }, horzLines: { color: STYLE.grid.horz } },
      // Autoscale follows the candles only (+ these margins; top leaves room for the legend).
      rightPriceScale: { borderColor: 'rgba(148,163,184,0.15)', scaleMargins: { top: 0.08, bottom: 0.05 } },
      timeScale: { borderColor: 'rgba(148,163,184,0.15)', timeVisible: true, secondsVisible: false,
                   rightOffset: RIGHT_GAP, tickMarkFormatter: _tickFormatter },
      localization: { timeFormatter: _timeFormatter },
      crosshair: { mode: LWC.CrosshairMode ? LWC.CrosshairMode.Normal : 0 },
      // double-click the price axis → back to auto-scale after a manual drag (time axis: reset zoom)
      handleScale: { axisPressedMouseMove: { price: true, time: true },
                     axisDoubleClickReset: { price: true, time: true } },
    });
    // bands first so candles draw on top
    // Clouds never stretch the price scale: autoscale = visible candles (+ protective lines,
    // chart-protect.js). Levels / zones / GEX / VWAP don't either; off-range ones become edge tags.
    const quiet = { lastValueVisible: false, priceLineVisible: false, autoscaleInfoProvider: () => null };
    for (const name of ['34_50', '5_12']) {                 // 1h stepped bands sit behind the 10m clouds
      bands['mtf_' + name]  = chart.addCustomSeries(new BandView(STYLE.mtf[name], 'outline', false), quiet);
      bands['mtfp_' + name] = chart.addCustomSeries(new BandView(STYLE.mtf[name], 'outline', true), quiet);
    }
    for (const name of ['34_50', '8_9', '5_12']) {          // strongest drawn last (on top)
      bands[name] = chart.addCustomSeries(new BandView(STYLE.clouds[name], 'fill'), quiet);
      preViews[name] = new BandView(_preStyle(name), 'fill');
      bands['pre_' + name] = chart.addCustomSeries(preViews[name], quiet);
    }
    candles = chart.addSeries(LWC.CandlestickSeries, {
      // LWC draws wicks 1 CSS px wide (not configurable): a lighter wick colour reads thinner.
      upColor: STYLE.candle.up, downColor: STYLE.candle.down, borderVisible: false,
      wickUpColor: STYLE.candle.wickUp, wickDownColor: STYLE.candle.wickDown,
    });
    bg = new BgPrimitive();
    bg.pxFn = () => (payload ? _currentPrice() : null);
    candles.attachPrimitive(bg);
    _buildLower();
    chart.subscribeClick(_safe(_onChartClick, 'chart click'));
    host.addEventListener('contextmenu', _safe(_onContextMenu, 'chart context menu'));
    host.addEventListener('mousemove', _safe(_onTagHover, 'tag hover'));
    host.addEventListener('mouseleave', () => { if (host.title) host.title = ''; });
    chart.subscribeCrosshairMove(_safe(_onCrosshair, 'crosshair legend'));
    // Normal ↔ full chart: label density and zone names follow the layout.
    let wasFull = _isFullLayout();
    new MutationObserver(_safe(() => {
      const f = _isFullLayout();
      if (f === wasFull) return;
      wasFull = f;
      _drawLevels();
      _renderLevelsPop();
      if (bg) bg.requestUpdate();
    }, 'layout labels')).observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return true;
  }

  // Hover a right-edge tag / pill → native tooltip with its full detail (merged names, GEX age).
  function _onTagHover(e) {
    const host = _el('cockpitChart');
    if (!host || !bg) return;
    const r = host.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    const hit = bg.lastTags.find(t => x >= t.x && x <= t.x + t.w && Math.abs(y - t.yy) <= t.h / 2);
    let tip = hit ? (hit.hover || hit.text) : '';
    if (!hit && chart) {                                  // ATR zone shading / strip → its price range
      const ps = chart.paneSize ? chart.paneSize(0) : null;
      if (ps && x >= 0 && x <= ps.width && y >= 0 && y <= ps.height) tip = bg.atrHover(y, x, ps.width);
    }
    if (host.title !== tip) host.title = tip;
  }

  // ── watches (Phase 4) ───────────────────────────────────────────────────────
  // Right-click on the main pane → deps.onWatchAt(ticker, price, clientX, clientY, lastPx)
  // opens dashboard.js' watch popover. Only when deps.watchesEnabled() says the member
  // has watches; otherwise the browser's own menu shows as before. Alerts only.
  function _onContextMenu(e) {
    if (!deps.watchesEnabled || !deps.onWatchAt || !deps.watchesEnabled()) return;
    if (!ticker || !candles || !payload || _isVix(ticker)) return;
    const host = _el('cockpitChart');
    if (!host) return;
    const y = e.clientY - host.getBoundingClientRect().top;
    let mainH = null;
    try { mainH = chart.panes()[0].getHeight(); } catch (_) { /* older LWC: no panes() */ }
    if (mainH != null && y > mainH) return;                  // lower pane / time axis
    const p = candles.coordinateToPrice(y);
    if (p == null || !Number.isFinite(p) || p <= 0) return;
    e.preventDefault();
    deps.onWatchAt(ticker, Math.round(p * 100) / 100, e.clientX, e.clientY, _currentPrice());
  }

  function _watchPrice(w) {
    if (w.target_kind === 'price') return _num(w.price);
    if (!levelsData || levelsData.ticker !== ticker || !Array.isArray(levelsData.levels)) return null;
    const l = levelsData.levels.find(x => x && x.id === w.level_id);
    if (!l) return null;
    if (_num(l.low) != null && _num(l.high) != null) {
      return w.direction === 'below' ? _num(l.low) : _num(l.high);
    }
    return _num(l.price);
  }

  function _drawWatches() {
    if (!candles) return;
    for (const pl of watchLines) { try { candles.removePriceLine(pl); } catch (_) { /* gone */ } }
    watchLines = [];
    if (!ticker) return;
    for (const w of watchList) {
      if (!w || w.status !== 'active' || w.ticker !== ticker) continue;
      const price = _watchPrice(w);
      if (price == null || price <= 0) continue;
      const arrow = w.direction === 'above' ? '▲' : w.direction === 'below' ? '▼' : '▲▼';
      watchLines.push(candles.createPriceLine({
        price, color: STYLE.watch, lineWidth: 1, lineStyle: 2,          // dashed
        axisLabelVisible: true, title: '🔔' + arrow,
      }));
    }
  }

  // ── @ price ─────────────────────────────────────────────────────────────────
  let suppressClickUntil = 0;   // chart-protect.js: a line grab / drag never sets "@ price"
  function _onChartClick(param) {
    if (Date.now() < suppressClickUntil) return;
    if (!param || !param.point || !ticker || !payload || !candles) return;
    if (param.paneIndex != null && param.paneIndex !== 0) return;     // lower pane clicks don't set it
    const p = candles.coordinateToPrice(param.point.y);
    if (p == null || !Number.isFinite(p) || p <= 0) return;
    _setAtPrice(Math.round(p * 100) / 100, true);
  }

  function _setAtPrice(price, notify) {
    const p = _num(price);
    const next = p != null && p > 0 ? p : null;
    if (atLine && candles) { try { candles.removePriceLine(atLine); } catch (_) { /* gone */ } }
    atLine = null;
    const changed = next !== atPrice;
    atPrice = next;
    if (atPrice != null && candles) {
      atLine = candles.createPriceLine({
        price: atPrice, color: STYLE.atPrice, lineWidth: 1, lineStyle: 1,   // dotted
        axisLabelVisible: true, title: '',
      });
    }
    _drawLevels();
    if (bg) bg.requestUpdate();
    _renderAtChip();
    if (notify && changed && deps.onAtPrice) {
      try { deps.onAtPrice(atPrice); }
      catch (e) { console.warn(TAG, 'onAtPrice hook failed:', e.message || e); }
    }
  }

  function _renderAtChip() {
    const b = _el('chartAtChip');
    if (!b) return;
    b.hidden = atPrice == null;
    b.textContent = atPrice == null ? '' : `@ ${atPrice.toFixed(2)} ✕`;
  }

  // ── lower pane ──────────────────────────────────────────────────────────────
  // Pane 1 holds only the selected mode's series; switching modes removes them all (LWC
  // drops an empty pane, so "none" gives the main pane the full height).
  function _clearLower() {
    for (const k of Object.keys(lowerRefs)) { try { chart.removeSeries(lowerRefs[k]); } catch (_) { /* gone */ } }
    lowerRefs = {};
    lowerLines = [];
  }
  function _buildLower() {
    if (!chart) return;
    _clearLower();
    const L = STYLE.lower, P = 1;
    const quiet = { lastValueVisible: false, priceLineVisible: false };
    if (lower.mode === 'vol') {
      lowerRefs.vol = chart.addSeries(LWC.HistogramSeries,
        { ...quiet, priceFormat: { type: 'custom', formatter: _fmtVol, minMove: 1 } }, P);
    } else if (lower.mode === 'rvol') {
      lowerRefs.rvol = chart.addSeries(LWC.HistogramSeries, {
        ...quiet, priceFormat: { type: 'custom', formatter: v => v.toFixed(2) + '×', minMove: 0.01 },
        // closing-auction bars (10×+) would flatten everything else: cap the scale
        autoscaleInfoProvider: orig => {
          const r = orig();
          if (r && r.priceRange) {
            r.priceRange.minValue = 0;
            r.priceRange.maxValue = Math.min(Math.max(r.priceRange.maxValue, 1.2), RVOL_CAP);
          }
          return r;
        },
      }, P);
      lowerLines.push(lowerRefs.rvol.createPriceLine({
        price: 1, color: L.rvolLine, lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '' }));
    } else if (lower.mode === 'spread') {
      lowerRefs.spread = chart.addSeries(LWC.HistogramSeries,
        { ...quiet, priceFormat: { type: 'price', precision: 2, minMove: 0.01 } }, P);
    } else if (lower.mode === 'vix') {
      lowerRefs.vixBand = chart.addCustomSeries(new BandView(STYLE.clouds['5_12'], 'fill'), quiet, P);
      lowerRefs.vix = chart.addSeries(LWC.CandlestickSeries, {
        borderVisible: false, priceLineVisible: false, lastValueVisible: true,
        priceFormat: { type: 'price', precision: 2, minMove: 0.01 } }, P);
      _applyVixInvert();
    }
    const panes = chart.panes();
    if (panes.length > 1) {
      panes[0].setStretchFactor(L.stretchMain);
      panes[1].setStretchFactor(L.stretchLower);
      const first = lowerRefs.vix || lowerRefs.vol || lowerRefs.rvol || lowerRefs.spread;
      if (first) first.priceScale().applyOptions({ scaleMargins: { top: 0.12, bottom: 0.04 } });
    }
  }
  // Inverted: the scale flips so a falling VIX plots up; candle colours swap with it so
  // "up on screen" stays green.
  function _applyVixInvert() {
    const v = lowerRefs.vix;
    if (!v) return;
    const L = STYLE.lower, inv = !!lower.vixInv;
    const up = inv ? L.vixDown : L.vixUp, down = inv ? L.vixUp : L.vixDown;
    v.applyOptions({ upColor: up, downColor: down, wickUpColor: up, wickDownColor: down });
    v.priceScale().applyOptions({ invertScale: inv });
  }

  // RVOL per bar: volume / mean volume of the previous RVOL_N bars of the same kind
  // (premarket bars are left blank on 10m — they'd compare against session volume).
  function _rvolData(all) {
    const L = STYLE.lower;
    const out = [], hist = [];
    for (const b of all) {
      const isPre = tf === '10m' && !_inSession(b.t * 1000);
      if (isPre) { out.push({ time: b.t }); continue; }
      const prev = hist.slice(-RVOL_N);
      const avg = prev.length >= RVOL_MIN_N ? prev.reduce((a, x) => a + x, 0) / prev.length : null;
      if (avg && avg > 0) {
        const r = (b.v || 0) / avg;
        out.push({ time: b.t, value: r, color: r >= 1 ? L.rvolHi : L.rvolLo });
      } else out.push({ time: b.t });
      hist.push(b.v || 0);
    }
    return out;
  }

  function _spreadData(all, forming) {
    const L = STYLE.lower;
    const pts = {};
    const c = payload && payload.clouds && payload.clouds['5_12'];
    if (Array.isArray(c)) for (const p of c) { const a = _num(p.a), b = _num(p.b); if (a != null && b != null) pts[p.t] = a - b; }
    const pp = payload && payload.clouds_provisional && payload.clouds_provisional['5_12'];
    if (forming && pp && pp.t === forming.t && pts[pp.t] == null) {
      const a = _num(pp.a), b = _num(pp.b);
      if (a != null && b != null) pts[pp.t] = a - b;
    }
    return all.map(b => (pts[b.t] == null ? { time: b.t }
      : { time: b.t, value: pts[b.t], color: pts[b.t] >= 0 ? L.spreadUp : L.spreadDown }));
  }

  // VIX candles + its 5/12 band, restricted to the main pane's bar times so the lower
  // pane can never add time points (which would shift the main chart's bar spacing).
  function _vixData(all) {
    const times = new Set(all.map(b => b.t));
    const vp = vixPayload;
    if (!vp || !Array.isArray(vp.bars)) return { c: [], band: [] };
    const bars = vp.bars.slice();
    if (vp.forming && (!bars.length || vp.forming.t > bars[bars.length - 1].t)) bars.push(vp.forming);
    const c = bars.filter(b => times.has(b.t) && _num(b.c) != null).map(_candle);
    const cl = (vp.clouds && vp.clouds['5_12']) || [];
    const band = cl.filter(p => times.has(p.t)).map(p => ({ time: p.t, a: _num(p.a), b: _num(p.b) }));
    const pp = vp.clouds_provisional && vp.clouds_provisional['5_12'];
    if (pp && times.has(pp.t) && (!band.length || pp.t > band[band.length - 1].time)) {
      band.push({ time: pp.t, a: _num(pp.a), b: _num(pp.b), p: true });
    }
    return { c, band };
  }

  function _drawVixLevels() {
    const v = lowerRefs.vix;
    if (!v) return;
    for (const pl of lowerLines) { try { v.removePriceLine(pl); } catch (_) { /* gone */ } }
    lowerLines = [];
    if (!vixLevels || !Array.isArray(vixLevels.levels)) return;
    for (const l of vixLevels.levels) {
      if (!l || !VIX_LEVEL_IDS.includes(l.id) || _num(l.price) == null) continue;
      if (ATR_LEVEL_IDS.includes(l.id) ? !overlays.atrz : !_lvVisible(l)) continue;
      const color = l.stale ? STYLE.levels.stale : (STYLE.levels[l.kind] || STYLE.levels.pd);
      lowerLines.push(v.createPriceLine({
        price: _num(l.price), color, lineWidth: 1, lineStyle: 1, axisLabelVisible: false,
        title: SHORT_LABELS[l.id] || String(l.label || '').slice(0, 12),
      }));
    }
  }

  function _renderLower() {
    if (!chart) return;
    const all = lastAll;
    const forming = _effectiveForming();
    const L = STYLE.lower;
    if (lowerRefs.vol) {
      lowerRefs.vol.setData(all.map(b => ({ time: b.t, value: b.v || 0, color: b.c >= b.o ? L.volUp : L.volDown })));
    }
    if (lowerRefs.rvol) lowerRefs.rvol.setData(_rvolData(all));
    if (lowerRefs.spread) lowerRefs.spread.setData(_spreadData(all, forming));
    if (lowerRefs.vix) {
      const d = _vixData(all);
      lowerRefs.vix.setData(d.c);
      lowerRefs.vixBand.setData(overlays.c5_12 ? d.band : []);
      _drawVixLevels();
    }
  }

  async function _loadVix() {
    if (lower.mode !== 'vix' || !deps.apiFetch || !ticker) return;
    const seq = ++vixSeq, tok = viewToken, f = tf;
    try {
      const b = await deps.apiFetch(`/api/bars?ticker=VIX&tf=${f}`);
      if (seq !== vixSeq || tok !== viewToken || f !== tf || lower.mode !== 'vix') return;   // superseded
      if (b && Array.isArray(b.bars)) vixPayload = b;
      else console.warn(TAG, 'unexpected VIX /api/bars payload');
      _renderLower();
    } catch (e) {
      console.warn(TAG, 'VIX lower pane load failed:', e.message || e);
    }
  }

  // VIX levels feed both the lower pane's level lines and the header readout. Not tied
  // to the focused ticker, so it runs with no ticker selected too.
  let vixLvInflight = false;
  async function _loadVixLevels(force) {
    if (!deps.apiFetch || document.hidden || vixLvInflight) return;
    if (!force && vixLevels && Date.now() - vixLevelsTs < LEVELS_TTL_MS - 2000) return;
    vixLvInflight = true;
    try {
      const lv = await deps.apiFetch('/api/levels?ticker=VIX');
      if (lv && Array.isArray(lv.levels)) {
        vixLevels = lv; vixLevelsTs = Date.now();
        _renderVixReadout();
        if (lowerRefs.vix) _drawVixLevels();
      } else console.warn(TAG, 'unexpected VIX /api/levels payload');
    } catch (e) {
      console.warn(TAG, '/api/levels failed for VIX', e.message || e);
    } finally {
      vixLvInflight = false;
    }
  }

  // "VIX 16.25 +1.9% · 10m ▲ 1h ◆ · ↑ 16.85 PDH +3.7% · ↓ 15.90 Saty P −2.2%"
  // Change % is vs the prior close, recovered as the midpoint of ±1 ATR (prior close ± ATR).
  function _renderVixReadout() {
    const el = _el('chartVixReadout');
    if (!el) return;
    const d = vixLevels;
    const last = d ? _num(d.price) : null;
    if (!d || last == null || last <= 0) { el.innerHTML = '<span class="cc-vix-lbl">VIX</span> <span class="cc-vix-na">—</span>'; return; }
    const by = {};
    for (const l of d.levels) if (l && typeof l === 'object') by[l.id] = l;
    const u1 = by.atr_upper_1 && _num(by.atr_upper_1.price), l1 = by.atr_lower_1 && _num(by.atr_lower_1.price);
    const pc = u1 != null && l1 != null ? (u1 + l1) / 2 : null;
    const sgn = v => (v >= 0 ? '+' : '−') + Math.abs(v).toFixed(1) + '%';
    let h = `<span class="cc-vix-lbl">VIX</span> <span class="cc-vix-last">${last.toFixed(2)}</span>`;
    if (pc != null && pc > 0) {
      const ch = (last - pc) / pc * 100;
      // VIX up = risk-off: colour by what it means for longs (up = red)
      h += ` <span class="${ch >= 0 ? 'cc-vix-up' : 'cc-vix-dn'}" title="vs prior close ${pc.toFixed(2)}">${sgn(ch)}</span>`;
    }
    const cloud = (id, lbl) => {
      const l = by[id], st = l && CHIP_STATE[l.state] ? l.state : null;
      return `<span class="cc-vix-cl lv-st-${st || 'na'}${l && l.stale ? ' lv-stale' : ''}" ` +
        `title="VIX vs ${lbl} 5/12 cloud: ${st ? CHIP_STATE[st][1] : 'no data'}${l && l.stale ? ' (stale)' : ''}">${lbl} ${st ? CHIP_STATE[st][0] : '–'}</span>`;
    };
    h += ' <span class="cc-vix-sep">·</span> ' + cloud('cloud_10m_5_12', '10m') + ' ' + cloud('cloud_1h_5_12', '1h');
    // readout keeps its pre-Batch-1b kinds (no PDC / AH / round numbers)
    const pts = d.levels.filter(l => l && ['saty', 'pd', 'pm', 'gex'].includes(l.kind) && _num(l.price) != null &&
                                (l.kind !== 'gex' || gexAllowed))
      .map(l => ({ p: _num(l.price), id: String(l.id || ''), label: String(l.label || ''), stale: !!l.stale }));
    const above = pts.filter(x => x.p > last).sort((a, b) => a.p - b.p)[0];
    const below = pts.filter(x => x.p < last).sort((a, b) => b.p - a.p)[0];
    const lvl = (x, arrow) => {
      const name = SHORT_LABELS[x.id] || x.label.slice(0, 14);
      return `<span class="cc-vix-lv${x.stale ? ' lv-stale' : ''}" title="${_esc(x.label)}${x.stale ? ' (stale)' : ''}">` +
        `${arrow} ${x.p.toFixed(2)} ${_esc(name)} ${sgn((x.p - last) / last * 100)}</span>`;
    };
    if (above || below) {
      h += ' <span class="cc-vix-sep">·</span> ' + [above && lvl(above, '↑'), below && lvl(below, '↓')].filter(Boolean).join(' ');
    }
    el.innerHTML = h;
  }

  function _msg(text, loading) {
    const m = _el('chartMsg');
    if (!m) return;
    m.textContent = text || '';
    m.classList.toggle('loading', !!(text && loading));
    m.style.display = text ? '' : 'none';
  }

  // Synchronous full wipe before a ticker / tf change fetches: every series, band, stepped
  // MTF, price line, BE line and background primitive, so nothing of the old view (or its
  // price range) survives into the new one. Invalidates in-flight /api/bars responses.
  function _resetView() {
    viewToken++;
    loadSeq++;
    viewFresh = true;
    payload = null;
    liveForming = null;
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (refetchDebounce) { clearTimeout(refetchDebounce); refetchDebounce = null; }
    if (!chart) return;
    candles.setData([]);
    lastAll = [];
    vixPayload = null;                 // tf-dependent; VIX levels are tf-independent and kept
    vixSeq++;
    for (const k of Object.keys(lowerRefs)) lowerRefs[k].setData([]);
    for (const k of Object.keys(bands)) bands[k].setData([]);
    for (const s of vwapSeries) s.setData([]);
    for (const pl of levelLines) { try { candles.removePriceLine(pl); } catch (_) { /* already gone */ } }
    levelLines = [];
    if (breakevenLine) { try { candles.removePriceLine(breakevenLine); } catch (_) { /* gone */ } breakevenLine = null; }
    breakevenPrice = null;
    for (const pl of watchLines) { try { candles.removePriceLine(pl); } catch (_) { /* gone */ } }
    watchLines = [];
    bg.clear();
    legendHover = null;
    _renderLegend();
    candles.priceScale().applyOptions({ autoScale: true });
  }

  // ── rendering ────────────────────────────────────────────────────────────────
  function _candle(b) { return { time: b.t, open: b.o, high: b.h, low: b.l, close: b.c }; }

  // Premarket 5m → 10m. 10-minute buckets aligned to the epoch are aligned to 09:30 ET too
  // (ET offsets are whole hours), so floor(t / 600) lands on the session's 10m grid. A
  // bucket inside regular hours, or on a time a session bar already has, is dropped.
  function _aggPre10(pre, bars) {
    const sessionTimes = new Set(bars.map(b => b.t));
    const out = new Map();
    const src = pre.filter(b => b && _num(b.t) != null && _num(b.o) != null && _num(b.h) != null &&
                                _num(b.l) != null && _num(b.c) != null)
                   .sort((x, y) => x.t - y.t);
    for (const b of src) {
      const t = Math.floor(b.t / 600) * 600;
      const a = out.get(t);
      if (!a) out.set(t, { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 });
      else { a.h = Math.max(a.h, b.h); a.l = Math.min(a.l, b.l); a.c = b.c; a.v += b.v || 0; }
    }
    return [...out.values()].filter(a => !sessionTimes.has(a.t) && !_inSession(a.t * 1000));
  }

  // Forming candle actually shown: server forming, overridden by the live stream for 10m,
  // or with the stream's high/low/close merged in for the forming 1h / 1d candle.
  // A stream bar is used in regular hours always; a premarket one only on 10m with Ext on.
  // Extended-hours candles are on the main pane (10m, Ext layer on, not VIX).
  function _extDrawn() { return tf === '10m' && !!overlays.ext && !_isVix(ticker); }
  function _liveUsable(lf) {
    if (!lf) return false;
    if (_inSession(lf.t * 1000)) return true;
    return tf === '10m' && !!overlays.ext && !_isVix(ticker);
  }
  function _effectiveForming() {
    const f = payload && payload.forming;
    const lf = _liveUsable(liveForming) ? liveForming : null;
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
    const pre  = (overlays.ext && tf === '10m' && Array.isArray(payload.pre)) ? _aggPre10(payload.pre, bars) : [];
    const forming = _effectiveForming();
    const all = pre.concat(bars).sort((x, y) => x.t - y.t);
    if (forming && all.length && forming.t === all[all.length - 1].t &&
        !bars.some(b => b.t === forming.t)) all[all.length - 1] = forming;   // live premarket bin wins
    else if (forming && (!all.length || forming.t > all[all.length - 1].t)) all.push(forming);

    candles.setData(all.map(_candle));
    dbg.renders++; dbg.candleSetData++;
    lastAll = all;
    _renderLower();
    _renderVwap();

    const clouds = payload.clouds || {};
    const prov = payload.clouds_provisional || {};
    // Premarket bins on screen (today's pre bins + a live premarket forming bin) and their
    // clouds_pre points. prior_close: the one flat value on every bin (the live bin too).
    const cpre = pre.length && payload.clouds_pre && typeof payload.clouds_pre === 'object' ? payload.clouds_pre : null;
    const preT = cpre ? all.filter(b => b.t >= pre[0].t && !_inSession(b.t * 1000)).map(b => b.t) : [];
    const preEnd = preT.length ? preT[preT.length - 1] : null;
    let labelled = false;
    for (const name of ['5_12', '34_50', '8_9']) {          // "prior close" tag on the first one drawn
      const on = overlays['c' + name];
      let data = [];
      if (on && Array.isArray(clouds[name])) {
        data = clouds[name].map(p => ({ time: p.t, a: _num(p.a), b: _num(p.b) }));
        const pp = prov[name];
        if (forming && pp && pp.t === forming.t && (!data.length || pp.t > data[data.length - 1].time)) {
          data.push({ time: pp.t, a: _num(pp.a), b: _num(pp.b), p: true });
        }
      }
      let pdata = [];
      if (on && cpre && Array.isArray(cpre[name]) && cpre[name].length) {
        const m = new Map(cpre[name].map(p => [p.t, p]));
        const flat = cpre.mode === 'prior_close' ? cpre[name][cpre[name].length - 1] : null;
        for (const t of preT) {
          const p = m.get(t) || flat;
          if (p) pdata.push({ time: t, a: _num(p.a), b: _num(p.b), p: cpre.mode !== 'prior_close' && !!p.p });
        }
        if (pdata.length) {                                 // RTH band: don't bridge across the premarket bins
          const k = data.findIndex(d => d.time > preEnd);
          if (k > 0) data[k] = { ...data[k], brk: true };
        }
      }
      const lbl = !labelled && pdata.length && cpre.mode === 'prior_close';
      if (lbl) labelled = true;
      preViews[name].label = lbl ? 'prior close' : null;
      bands[name].setData(data);
      // only touch the premarket series when it has or had points (keeps the time scale quiet)
      if (pdata.length || bands['pre_' + name].data().length) bands['pre_' + name].setData(pdata);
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

    _renderBasisBadge();
    _safe(_renderStatus, 'status chips')();       // basis note follows tf / basis changes
    bg.breaks = Array.isArray(payload.session_breaks) ? payload.session_breaks.slice() : [];
    if (_extDrawn()) {
      // Ext on: grey behind every bar outside 09:30–16:00 (premarket, post, overnight), and a
      // boundary line wherever the bars cross into or out of the regular session.
      const out = all.filter(b => !_inSession(b.t * 1000));
      bg.pre = out.map(b => b.t);
      const seen = new Set(bg.breaks);
      for (let i = 1; i < all.length; i++) {
        if (_inSession(all[i].t * 1000) !== _inSession(all[i - 1].t * 1000) && !seen.has(all[i].t)) {
          seen.add(all[i].t); bg.breaks.push(all[i].t);
        }
      }
    } else {
      bg.pre = pre.map(b => b.t);
    }
    bg.watermark = ticker ? { text: _isVix(ticker) ? 'VIX' : ticker, sub: tf === '1d' ? 'Daily' : tf } : null;
    bg.session = _todaySession(all);
    _drawLevels();
    bg.requestUpdate();

    if (viewFresh) {
      // new ticker / tf: forget any manual price-axis drag, fit, then park on the latest bar
      viewFresh = false;
      dbg.fits++;
      chart.priceScale('right').applyOptions({ autoScale: true });
      if (all.length) ts.setVisibleLogicalRange(_defaultRange(all.length));
    } else if (prevRange && prevLen) {
      const atRight = prevRange.to >= prevLen - 2;
      const shift = atRight ? all.length - prevLen : 0;
      ts.setVisibleLogicalRange({ from: prevRange.from + shift, to: prevRange.to + shift });
    } else if (all.length) {
      ts.setVisibleLogicalRange(_defaultRange(all.length));
    }
    _renderLegend();
    _msg(all.length ? '' : 'No bars');
  }

  // VIEW_BARS[tf] candles with the latest one RIGHT_GAP bars in from the right edge.
  function _defaultRange(n) {
    const span = VIEW_BARS[tf] || VIEW_BARS['10m'];
    return { from: n - span - 0.5, to: n - 1 + RIGHT_GAP + 0.5 };
  }

  function _updateFormingOnly() {
    if (!payload || !candles) return;
    const f = _effectiveForming();
    if (!f) return;
    const data = candles.data();
    const last = data.length ? data[data.length - 1] : null;
    if (last && f.t < last.time) return;             // older than shown — ignore
    candles.update(_candle(f));
    // keep the lower pane on the same forming bar (RVOL / volume move with it)
    if (lastAll.length && lastAll[lastAll.length - 1].t === f.t) lastAll = lastAll.slice(0, -1).concat([f]);
    else if (!lastAll.length || f.t > lastAll[lastAll.length - 1].t) lastAll = lastAll.concat([f]);
    if (lowerRefs.vol || lowerRefs.rvol) _renderLower();
    _renderVwap();
    if (_nearSignature() !== lastNearSig) _drawLevels();   // near-price emphasis follows the tick
    _renderLegend();
  }

  // ── VWAP curve (04:00 ET anchor; server: engine/levels/vwap.py) ─────────────
  // Forming point: the stream bar extends the server's running sums for that 10m
  // window; otherwise the server's vwap_forming (through its latest 5m data).
  function _vwapFormingPoint(forming) {
    if (!forming || !payload) return null;
    const lf = _liveUsable(liveForming) ? liveForming : null;
    const bases = Array.isArray(payload.vwap_live) ? payload.vwap_live : [];
    const base = lf ? bases.find(x => x && x.t === lf.t) : null;
    if (lf && base && forming.t <= lf.t) {
      const v = Math.max(0, _num(lf.v) || 0);
      const V = (_num(base.v) || 0) + v;
      if (V > 0) return { t: forming.t, v: ((_num(base.pv) || 0) + (lf.h + lf.l + lf.c) / 3 * v) / V };
    }
    const vf = payload.vwap_forming;
    return vf && vf.t === forming.t && _num(vf.v) != null ? { t: vf.t, v: _num(vf.v) } : null;
  }

  function _vwapSegments() {
    if (!payload || tf === '1d' || !lvPrefs.on.vwap || !Array.isArray(payload.vwap)) return [];
    const drawn = new Set(lastAll.map(b => b.t));          // never add time points
    const pts = payload.vwap.filter(p => p && drawn.has(p.t) && _num(p.v) != null)
      .map(p => ({ t: p.t, v: _num(p.v) }));
    const fp = _vwapFormingPoint(_effectiveForming());
    if (fp && drawn.has(fp.t)) {
      while (pts.length && pts[pts.length - 1].t >= fp.t) pts.pop();
      pts.push(fp);
    }
    const segs = [];
    let key = null;
    for (const p of pts) {
      const e = _et(p.t * 1000), k = `${e.y}-${e.mon}-${e.d}`;
      if (k !== key) { segs.push([]); key = k; }
      segs[segs.length - 1].push({ time: p.t, value: p.v });
    }
    return segs;
  }

  function _renderVwap() {
    if (!chart) return;
    const segs = _vwapSegments();
    while (vwapSeries.length < segs.length) {
      vwapSeries.push(chart.addSeries(LWC.LineSeries, {
        color: STYLE.levels.vwap, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false,
        crosshairMarkerVisible: false, title: '', autoscaleInfoProvider: () => null,
      }));
    }
    const lseg = segs[segs.length - 1], lastPt = lseg && lseg[lseg.length - 1];
    const vNear = !!lastPt && _isNear(lastPt.value, _currentPrice(), _nearThr());
    vwapSeries.forEach((s, i) => {
      const last = i === segs.length - 1;
      // price stays on the axis; no in-pane series title — LWC draws that above every
      // primitive, so it covered level tags. The name goes in the right-edge tag stack.
      // Near price: thicker curve (2.5 vs 1.5).
      s.applyOptions({ lastValueVisible: last, title: '', lineWidth: last && vNear ? 2.5 : 1.5 });
      s.setData(segs[i] || []);
    });
    if (bg) {
      bg.vwapTag = lastPt ? { price: lastPt.value, text: 'VWAP', color: STYLE.levels.vwap, near: vNear,
        hover: `VWAP  ${lastPt.value.toFixed(2)}\nSession VWAP, anchored 04:00 ET` } : null;
      bg.requestUpdate();
    }
  }

  // ── crosshair legend ─────────────────────────────────────────────────────────
  // One muted line at the top-left of the main pane for the hovered bar (latest bar when the
  // cursor is off the chart): ticker · tf · time, OHLC, change vs the prior bar's close, volume
  // + RVOL, 5/12 and 34/50 cloud values at that bar, VWAP at that bar. Same in the pop-out.
  let legendEl = null, legendHover = null, legendIdx = null;
  function _legendEl() {
    if (legendEl && legendEl.isConnected) return legendEl;
    const wrap = _el('cockpitChart') && _el('cockpitChart').parentElement;
    if (!wrap) return null;
    legendEl = document.createElement('div');
    legendEl.className = 'cc-legend';
    wrap.appendChild(legendEl);
    // "Option est." toggle (chart-protect.js estimates) — the only interactive bit of the legend
    legendEl.addEventListener('click', _safe(e => {
      const b = e.target.closest && e.target.closest('.cc-est-tg');
      if (!b || !window.CockpitProtect) return;
      e.preventDefault(); e.stopPropagation();
      window.CockpitProtect.setEst(!window.CockpitProtect.estOn());
      _renderLegend();
    }, 'est toggle'));
    legendEl.addEventListener('pointerdown', e => { if (e.target.closest && e.target.closest('.cc-est-tg')) e.stopPropagation(); });
    if (window.ResizeObserver) new ResizeObserver(_safe(_syncLegendBox, 'legend box')).observe(legendEl);
    return legendEl;
  }
  // Legend footprint in pane coordinates → the tag stack starts below it where they would meet.
  function _syncLegendBox() {
    if (!bg) return;
    const el = legendEl, prev = bg.legendBox;
    const box = el && !el.hidden && el.offsetWidth ? { right: el.offsetLeft + el.offsetWidth, bottom: el.offsetTop + el.offsetHeight } : null;
    if (JSON.stringify(box) === JSON.stringify(prev)) return;
    bg.legendBox = box;
    bg.requestUpdate();
  }
  let legendHoverPx = null;          // crosshair price (y), for the option-estimate line
  function _onCrosshair(param) {
    const t = param && param.point && param.time != null ? param.time : null;
    let px = null;
    if (param && param.point && candles) {
      const p = candles.coordinateToPrice(param.point.y);
      px = p != null && Number.isFinite(p) ? Math.round(p * 100) / 100 : null;
    }
    if (t === legendHover && px === legendHoverPx) return;
    legendHover = t;
    legendHoverPx = px;
    _renderLegend();
  }
  // Per-time lookups for the bars on screen; rebuilt when the bars or the payload change.
  function _legendIndex() {
    if (legendIdx && legendIdx.all === lastAll && legendIdx.pl === payload) return legendIdx;
    const idx = new Map();
    lastAll.forEach((b, i) => idx.set(b.t, i));
    const rv = new Map();
    for (const p of _rvolData(lastAll)) if (p.value != null) rv.set(p.time, p.value);
    const cm = (name) => {
      const m = new Map();
      const arr = payload && payload.clouds && payload.clouds[name];
      if (Array.isArray(arr)) for (const p of arr) if (p) m.set(p.t, p);
      const pp = payload && payload.clouds_provisional && payload.clouds_provisional[name];
      if (pp && !m.has(pp.t)) m.set(pp.t, pp);
      // premarket bins: clouds_pre (prior_close → the flat value on every premarket bar shown)
      const cp = payload && payload.clouds_pre, ca = cp && Array.isArray(cp[name]) ? cp[name] : null;
      if (ca && ca.length) {
        const pc = cp.mode === 'prior_close';
        for (const p of ca) if (p && !m.has(p.t)) m.set(p.t, { ...p, pc });
        if (pc) {
          const f = ca[ca.length - 1];
          for (const b of lastAll) if (b.t >= ca[0].t && !_inSession(b.t * 1000) && !m.has(b.t)) m.set(b.t, { ...f, t: b.t, pc });
        }
      }
      return m;
    };
    const vw = new Map();
    if (payload && Array.isArray(payload.vwap)) for (const p of payload.vwap) if (p) vw.set(p.t, _num(p.v));
    legendIdx = { all: lastAll, pl: payload, idx, rv, c512: cm('5_12'), c3450: cm('34_50'), vw };
    return legendIdx;
  }
  function _renderLegend() {
    const el = _legendEl();
    if (!el) return;
    if (!ticker || !lastAll.length) { el.hidden = true; el.innerHTML = ''; _syncLegendBox(); return; }
    const L = _legendIndex();
    let i = legendHover != null ? L.idx.get(legendHover) : undefined;
    if (i == null) i = lastAll.length - 1;
    const b = lastAll[i], prev = i > 0 ? lastAll[i - 1] : null;
    const f2 = v => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(2));
    const span = (cls, text) => `<span class="${cls}">${_esc(text)}</span>`;
    const parts = [];
    parts.push(span('cc-lg-id', `${_isVix(ticker) ? 'VIX' : ticker} · ${tf === '1d' ? 'D' : tf} · ${_timeFormatter(b.t)}`));
    const dir = b.c >= b.o ? 'up' : 'dn';
    parts.push(`<span class="cc-lg-ohlc cc-lg-${dir}">O ${f2(b.o)} H ${f2(b.h)} L ${f2(b.l)} C ${f2(b.c)}</span>`);
    if (prev && prev.c) {
      const ch = (b.c / prev.c - 1) * 100;
      parts.push(span(`cc-lg-${ch >= 0 ? 'up' : 'dn'}`, `${ch >= 0 ? '+' : '−'}${Math.abs(ch).toFixed(2)}%`));
    }
    if (!_isVix(ticker)) {
      const r = L.rv.get(b.t);
      parts.push(span('cc-lg-v', `Vol ${_fmtVol(b.v || 0)}` + (r != null ? ` · RVOL ${r.toFixed(2)}×` : '')));
    }
    const cl = (lbl, m) => {
      const p = m.get(b.t), a = p ? _num(p.a) : null, c = p ? _num(p.b) : null;
      if (a == null || c == null) return span('cc-lg-na', `${lbl} —`);
      return span(`cc-lg-c cc-lg-${a >= c ? 'up' : 'dn'}`, `${lbl} ${f2(a)}/${f2(c)}`);
    };
    parts.push(cl('5/12', L.c512), cl('34/50', L.c3450));
    const pcp = L.c512.get(b.t) || L.c3450.get(b.t);
    if (pcp && pcp.pc) parts.push(span('cc-lg-na', 'clouds: prior close'));
    if (tf !== '1d' && !_isVix(ticker)) {
      let v = L.vw.get(b.t);
      const fp = _vwapFormingPoint(_effectiveForming());
      if (fp && fp.t === b.t) v = fp.v;
      parts.push(v != null ? span('cc-lg-vwap', `VWAP ${f2(v)}`) : span('cc-lg-na', 'VWAP —'));
    }
    // option estimate at the crosshair price (latest close when not hovering) for the armed /
    // held contract — chart-protect.js, same model as the projection grid; one line, no chart lines
    let est = '';
    const CP = window.CockpitProtect;
    if (CP && CP.legendEst && !_isVix(ticker)) {
      const at = legendHoverPx != null ? legendHoverPx : b.c;
      const e = CP.legendEst(at);
      if (e) {
        est = `<div class="cc-lg-estrow">` +
          (e.on && e.text ? `<span class="cc-lg-est" title="${_esc(e.title || '')}">${_esc(e.text)}</span>` : '') +
          `<button type="button" class="cc-est-tg${e.on ? ' on' : ''}" aria-pressed="${e.on}" ` +
          `title="Option value estimates on the chart (legend, stop / TP labels, strip)">Option est.</button></div>`;
      }
    }
    el.innerHTML = parts.join('') + est;
    el.hidden = false;
    _syncLegendBox();
  }

  // Today's regular session on an intraday view: first/last bar time and whether it is
  // still running. null on 1d, or when the latest bar is not from today's ET date (the
  // zones are prior close ± ATR for *today*, so an older session must not be shaded).
  function _todaySession(all) {
    if (tf === '1d' || !all.length) return null;
    const now = Date.now(), te = _et(now);
    const sameDay = (ms) => { const e = _et(ms); return e.y === te.y && e.mon === te.mon && e.d === te.d; };
    const today = all.filter(b => sameDay(b.t * 1000) && _inSession(b.t * 1000));
    if (!today.length) return null;
    return { from: today[0].t, to: today[today.length - 1].t, open: _inSession(now) };
  }

  // ATR zone bands (shading + right-edge strip): today's open ± 0.75 / 1 ATR14 from the bell,
  // the prior close before it (HeaderCells.atrZoneAnchor on /api/levels atr / day_open /
  // prior_close). The prior-close ±ATR level ids (crossings, watches, Saty) are unchanged;
  // they're the fallback when the payload lacks those fields. null if nothing usable.
  function _atrFromLevels() {
    if (!levelsData || levelsData.ticker !== ticker || !Array.isArray(levelsData.levels)) return null;
    const by = {};
    for (const l of levelsData.levels) if (l && typeof l === 'object') by[l.id] = l;
    const ids = ['atr_upper_1', 'zone_upper_075', 'zone_lower_075', 'atr_lower_1'];
    const stale = ids.some(id => by[id] && !!by[id].stale);
    const HC = window.HeaderCells;
    const z = HC && HC.atrZoneAnchor ? HC.atrZoneAnchor(levelsData) : null;
    if (z) return { u1: z.u1, u075: z.u075, l075: z.l075, l1: z.l1, anchor: z.anchor, atr: z.atr,
                    basis: z.basis, stale };
    const [u1, u075, l075, l1] = ids.map(id => (by[id] ? _num(by[id].price) : null));
    if ([u1, u075, l075, l1].some(v => v == null)) return null;
    return { u1, u075, l075, l1, anchor: (u1 + l1) / 2, atr: (u1 - l1) / 2, basis: 'close', stale };
  }

  // ── level lines ──────────────────────────────────────────────────────────────
  function _currentPrice() {
    const f = _effectiveForming();
    if (f) return f.c;
    const bars = payload && payload.bars;
    if (bars && bars.length) return bars[bars.length - 1].c;
    return levelsData ? _num(levelsData.price) : null;
  }

  // Merge sorted points within MERGE_PCT of price (chained from each cluster's first point —
  // the same distance the tags de-overlap at). rank(p) picks the representative: the line
  // sits at its exact price.
  function _clusters(pts, ref, rank) {
    const out = [];
    for (const p of pts) {
      const c = out[out.length - 1];
      if (c && (p.price - c.items[0].price) / ref * 100 <= MERGE_PCT) c.items.push(p);
      else out.push({ items: [p] });
    }
    for (const c of out) {
      c.items.sort((x, y) => rank(x) - rank(y) || x.price - y.price);
      c.rep = c.items[0];
      c.price = c.rep.price;
    }
    return out;
  }
  // Merged label: names joined in rank order ("PDL · PDC · AHL"), duplicates once, "…" past
  // STYLE.tags.maxNames. Returns [shortText, allNames].
  function _joinNames(names) {
    const u = [...new Set(names)];
    const max = STYLE.tags.maxNames;
    return [u.length > max ? u.slice(0, max).join(' · ') + ' …' : u.join(' · '), u];
  }
  function _shortName(p) {
    if (p.kind === 'round') return 'Rnd';
    return SHORT_LABELS[p.id] || p.label.slice(0, 10);
  }

  // ── near-price emphasis ──────────────────────────────────────────────────────
  // A level within NEAR_EMPHASIS_ATR × daily ATR of the live price draws brighter (full
  // opacity + outline on its tag, slightly thicker line). The constant lives with the header
  // cells' near thresholds (js/header-cells.js → C), one place for both.
  function _nearThr() {
    const HC = window.HeaderCells, k = HC && HC.C && HC.C.NEAR_EMPHASIS_ATR;
    const atr = levelsData && levelsData.ticker === ticker ? _num(levelsData.atr) : null;
    return k > 0 && atr > 0 ? k * atr : null;
  }
  function _isNear(price, px, thr) {
    return thr != null && px != null && price != null && Math.abs(price - px) <= thr;
  }
  function _isNearBand(lo, hi, px, thr) {
    return thr != null && px != null && px >= lo - thr && px <= hi + thr;
  }
  // Which visible levels are near right now, as a string: _updateFormingOnly redraws the
  // level lines only when this changes (no redraw per tick otherwise).
  function _nearSignature() {
    if (!levelsData || levelsData.ticker !== ticker || !Array.isArray(levelsData.levels)) return '';
    const px = _currentPrice(), thr = _nearThr();
    if (thr == null || px == null) return '';
    const out = [];
    for (const l of levelsData.levels) {
      if (!l || typeof l !== 'object' || !_lvVisible(l) || ATR_LEVEL_IDS.includes(l.id)) continue;
      const p = _num(l.price), lo = _num(l.low), hi = _num(l.high);
      if (p != null ? _isNear(p, px, thr) : lo != null && hi != null && _isNearBand(Math.min(lo, hi), Math.max(lo, hi), px, thr)) out.push(l.id);
    }
    return out.join(',');
  }
  let lastNearSig = '';

  function _drawLevels() {
    if (!candles) return;
    for (const pl of levelLines) { try { candles.removePriceLine(pl); } catch (_) { /* already gone */ } }
    levelLines = [];
    _drawWatches();                  // level watches track the latest level values
    if (bg) { bg.zones = []; bg.tags = []; bg.htf = []; bg.halos = []; bg.atr = overlays.atrz ? _atrFromLevels() : null; }
    _pushBreakevenTag();
    if (bg && atPrice != null) bg.tags.push({ price: atPrice, text: '@', color: STYLE.atPrice });
    if (!levelsData || levelsData.ticker !== ticker || !Array.isArray(levelsData.levels)) return;
    const px = _currentPrice();
    const thr = _nearThr();
    lastNearSig = _nearSignature();
    const levels = levelsData.levels.filter(l => l && typeof l === 'object' && _lvVisible(l));
    const mode = _labelMode(), full = _isFullLayout();
    const showLabels = mode !== 'none';

    if (bg) {
      bg.zones = levels.filter(l => l.kind === 'sr_zone' && _num(l.low) != null && _num(l.high) != null)
        .map(l => ({ low: _num(l.low), high: _num(l.high), stale: !!l.stale }));
      // higher-timeframe cloud zones: flat bands at the latest value + a right-edge name tag
      for (const g of LEVEL_GROUPS) {
        if (!g.zone || !lvPrefs.on[g.key]) continue;
        const l = levels.find(x => x.id === g.ids[0]);
        const lo = l ? _num(l.low) : null, hi = l ? _num(l.high) : null;
        if (lo == null || hi == null) continue;
        const color = l.stale ? STYLE.htf.stale : STYLE.htf[g.ids[0]];
        const near = _isNearBand(Math.min(lo, hi), Math.max(lo, hi), px, thr);
        bg.htf.push({ low: Math.min(lo, hi), high: Math.max(lo, hi), color, near });
        if (showLabels && full) {                       // zone names: full chart only (bands always draw)
          const dir = l.bullish === true ? ' · bullish' : l.bullish === false ? ' · bearish' : '';
          bg.tags.push({ band: [Math.min(lo, hi), Math.max(lo, hi)], text: g.zone, color, ghost: true, near,
            hover: `${g.label}: ${_fmtLv(Math.min(lo, hi))} – ${_fmtLv(Math.max(lo, hi))}${dir}` +
                   (l.stale ? ' (stale)' : '') + '\nLatest value, drawn flat across the chart' });
        }
      }
    }
    _drawGexLevels(levels, px, showLabels, thr);

    const pts = levels
      .filter(l => LINE_KINDS.includes(l.kind) && !ATR_LEVEL_IDS.includes(l.id) && _num(l.price) != null)
      .map(l => ({ price: _num(l.price), kind: l.kind, id: String(l.id || ''), label: String(l.label || ''), stale: !!l.stale,
                   heavy: !!l.heavy }))
      .sort((x, y) => x.price - y.price);
    if (!pts.length) return;

    const ref = px || pts[pts.length - 1].price;
    const rank = p => { const i = KIND_PRIORITY.indexOf(p.kind); return i < 0 ? 99 : i; };
    const clusters = _clusters(pts, ref, rank);
    for (const c of clusters) c.stale = c.items.every(p => p.stale);
    const labeled = new Set();
    if (mode === 'all') clusters.forEach(c => labeled.add(c));
    else if (mode === 'near4' && px != null) {
      clusters.filter(c => c.price > px).sort((x, y) => x.price - y.price).slice(0, LABELED_EACH).forEach(c => labeled.add(c));
      clusters.filter(c => c.price <= px).sort((x, y) => y.price - x.price).slice(0, LABELED_EACH).forEach(c => labeled.add(c));
    }
    for (const c of clusters) {
      const isLbl = labeled.has(c);
      const near = c.items.some(p => _isNear(p.price, px, thr));
      const color = c.stale ? STYLE.levels.stale
        : c.rep.kind === 'round' ? (c.rep.heavy ? STYLE.levels.roundHeavy : STYLE.levels.round)
        : STYLE.levels[c.rep.kind];
      const Ln = STYLE.lines;
      levelLines.push(candles.createPriceLine({
        price: c.price, color: c.stale ? Ln.stale : near ? Ln.near : isLbl ? Ln.labeled : Ln.unlabeled, lineWidth: near ? 2 : 1,
        lineStyle: isLbl ? 2 : 1, axisLabelVisible: false, title: '',
      }));
      if (isLbl && bg) {
        const [text] = _joinNames(c.items.map(_shortName));
        const hover = c.items.map(p => `${p.label || _shortName(p)}  ${p.price.toFixed(2)}${p.stale ? ' (stale)' : ''}`).join('\n');
        bg.tags.push({ price: c.price, text, color, hover, near });   // merged: top-ranked level's colour      // stale → faded colour
      }
    }
  }

  // GEX positioning levels (Elite / admin; _lvVisible gates): own line treatment, a pill with
  // name + value at the pane's right edge, and a filled axis label. Coinciding GEX levels
  // merge among themselves ("γ FLIP · MAGNET 335"); they never merge into structural levels.
  function _drawGexLevels(levels, px, showLabels, thr) {
    const G = STYLE.gex;
    const pts = levels.filter(l => l.kind === 'gex' && GEX_DEFS[l.id] && _num(l.price) != null)
      .map(l => ({ price: _num(l.price), id: l.id, stale: _gexStale(l), age: _gexAgeMs(l) }))
      .sort((x, y) => x.price - y.price);
    if (!pts.length) return;
    const order = Object.keys(GEX_DEFS);
    const clusters = _clusters(pts, px || pts[pts.length - 1].price, p => order.indexOf(p.id));
    for (const c of clusters) {
      const color = G[GEX_DEFS[c.rep.id].color];
      const stale = c.items.every(p => p.stale);
      const near = c.items.some(p => _isNear(p.price, px, thr));
      const k = stale && !near ? G.staleAlpha : 1;
      levelLines.push(candles.createPriceLine({
        price: c.price, color: _rgba(color, G.alpha * k), lineWidth: near ? G.width + 1 : G.width, lineStyle: G.lineStyle, title: '',
        // LWC paints the axis label opaque (alpha ignored) → fade a stale one by mixing toward the pane bg
        axisLabelVisible: true, axisLabelColor: stale ? _mix(color, '#0b0e14', 0.55) : color, axisLabelTextColor: G.axisText,
      }));
      if (!bg) continue;
      bg.halos.push({ price: c.price, r: G.halo, fill: _rgba(color, G.haloAlpha * k) });
      if (!showLabels) continue;
      const merged = c.items.length > 1;
      const [text] = _joinNames(c.items.map(p => merged ? GEX_DEFS[p.id].short : GEX_DEFS[p.id].name));
      const age = c.rep.age;
      const hover = c.items.map(p => `${GEX_DEFS[p.id].full}  ${p.price.toFixed(2)}`).join('\n') +
        `\nGEX as of ${age != null ? _fmtAge(age) + ' ago' : 'unknown'}${stale ? ' — stale (older than 20 min)' : ''}` +
        '\nDealer positioning, not a signal';
      bg.tags.push({ price: c.price, text, priceText: _fmtLv(c.price), pill: true, hollow: stale, color,
                     alpha: stale && !near ? 0.65 : 1, hover, near });
    }
  }

  // ── full-chart refit (Batch 1b) ───────────────────────────────────────────────
  // LWC keeps bar spacing on resize, so a chart that gets wider shows empty space left of
  // the first bar. On a full-chart mode change dashboard.js calls refitAfterLayout() before
  // the layout changes; when the time scale's width actually changes (subscribeSizeChange
  // fires after LWC applies its autoSize resize) the saved span is refitted to the new width,
  // right edge on the latest bar + RIGHT_GAP bars of margin, never starting left of the first bar.
  const REFIT_WINDOW_MS   = 1500;
  const REFIT_FALLBACK_MS = 400;
  let refitPending = null;           // { span, until } while a mode change is settling
  let refitHooked  = false;
  function _applyRefit() {
    if (!chart || !candles || !refitPending) return;
    const n = candles.data().length;
    if (!n) return;
    const to = n - 1 + RIGHT_GAP + 0.5;
    const span = refitPending.span != null ? Math.min(refitPending.span, to) : to;
    chart.timeScale().setVisibleLogicalRange({ from: Math.max(0, to - span), to });
    dbg.refits = (dbg.refits || 0) + 1;
  }
  function _ensureRefitHook() {
    if (refitHooked || !chart) return;
    refitHooked = true;
    chart.timeScale().subscribeSizeChange(_safe(() => {
      if (!refitPending) return;
      if (Date.now() > refitPending.until) { refitPending = null; return; }
      _applyRefit();
      requestAnimationFrame(_safe(_applyRefit, 'refit frame'));   // after LWC's own repaint
    }, 'refit size'));
  }

  function _pushBreakevenTag() {
    if (bg && breakevenPrice != null) bg.tags.push({ price: breakevenPrice, text: 'BE', color: STYLE.breakeven });
  }

  // ── cloud-basis badge (on the chart, non-signal basis only) ─────────────────
  function _renderBasisBadge() {
    const host = _el('cockpitChart');
    const wrap = host && host.parentElement;
    if (!wrap) return;
    let el = _el('chartBasisBadge');
    if (!el) {
      el = document.createElement('div');
      el.id = 'chartBasisBadge';
      el.className = 'cc-basis-badge';
      el.hidden = true;
      wrap.appendChild(el);
    }
    const pb = _payloadBasis();
    const show = false;          // moved: amber note beside the cloud block (_renderStatus)
    void pb;
    el.hidden = !show;
    if (show) {
      el.textContent = `Clouds: ${_basisLabel(pb)} bars · not signal basis`;
      el.title = `10m / 1h clouds computed on ${_basisLabel(pb)} bars. The live scanner uses ${_basisLabel(SIGNAL_BASIS)}.`;
    }
  }

  // ── status chips (cloud state from /api/levels) ─────────────────────────────
  // Compact chips ("1h 5/12 ▲"); full wording in the tooltip. Arrow = price vs cloud.
  const CHIP_STATE = { above: ['▲', 'price above'], below: ['▼', 'price below'], inside: ['◆', 'price inside'] };
  // 10m / 1h cells come from the /api/bars basis_state (same basis as the drawn clouds);
  // without one (VIX, not loaded yet) they fall back to /api/levels. 1d always from levels.
  function _basisCells() {
    const bs = payload && payload.ticker === ticker ? payload.basis_state : null;
    if (!bs || typeof bs !== 'object' || bs.basis !== _payloadBasis()) return null;
    const out = {};
    for (const tfl of ['10m', '1h']) {
      const c = bs[tfl];
      for (const n of ['5_12', '34_50']) {
        const v = c && c[n];
        out[`cloud_${tfl}_${n}`] = {
          state: v && CHIP_STATE[v.state] ? v.state : null, stale: false,
          warm: !!(c && c.warm), ref: !!(v && v.reference_only),
        };
      }
    }
    return { basis: bs.basis, signals: !!bs.signals, cells: out };
  }

  function _renderStatus() {
    const el = _el('chartStatusChips');
    if (!el) return;
    const haveLv = !!(levelsData && levelsData.ticker === ticker && Array.isArray(levelsData.levels));
    const bc = _basisCells();
    if (!haveLv && !bc) {
      el.innerHTML = '';
      return;
    }
    const byId = {};
    if (haveLv) levelsData.levels.forEach(l => { if (l && typeof l === 'object') byId[l.id] = l; });
    if (bc) Object.assign(byId, bc.cells);
    const chip = (cls, text, title) => `<span class="lv-chip ${cls}" title="${_esc(title)}">${_esc(text)}</span>`;
    const stOf = id => { const l = byId[id]; return { st: l && CHIP_STATE[l.state] ? l.state : null, stale: !!(l && l.stale) }; };
    const desc = (tfl, id, lbl) => {
      const { st, stale } = stOf(id);
      const l = byId[id] || {};
      return `${tfl} ${lbl}: ${st ? CHIP_STATE[st][1] : 'no data'}${stale ? ' (stale)' : ''}` +
        (l.ref ? ' — reference only, the scanner does not compute 1h 5/12' : '') +
        (bc && tfl !== '1d' && l.warm === false ? ' (not warm: < 150 bars on this basis)' : '');
    };
    // Ripster block: 10m 5/12 + 34/50 as filled cells, then 1h / 1d as dots (detail in tooltips).
    // Label carries the cloud basis ("10m · 23h"); a non-signal basis is styled amber.
    const alt = !!(bc && !bc.signals);
    const bLbl = bc ? ` · ${_basisLabel(bc.basis)}` : '';
    const bTitle = !bc ? '' : bc.signals
      ? `10m / 1h cloud state on ${_basisLabel(bc.basis)} bars — the live scanner's basis`
      : `10m / 1h cloud state on ${_basisLabel(bc.basis)} bars — NOT what the scanner sees (signals use ${_basisLabel(SIGNAL_BASIS)})`;
    let h = `<span class="cc-rip${alt ? ' cc-rip-alt' : ''}"><span class="cc-rip-lbl" title="${_esc(bTitle)}">10m${_esc(bLbl)}</span>`;
    for (const [id, lbl] of RIP_CELLS) {
      const { st, stale } = stOf(id);
      h += `<span class="cc-rip-cell lv-st-${st || 'na'}${stale ? ' lv-stale' : ''}" title="${_esc(desc('10m', id, lbl) + ' cloud')}">` +
        `${_esc(lbl)} ${st ? CHIP_STATE[st][0] : '–'}</span>`;
    }
    for (const [tfl, cells] of RIP_DOTS) {
      const title = cells.map(([id, lbl]) => desc(tfl, id, lbl)).join(' · ');
      h += `<span class="cc-rip-mtf" title="${_esc(title)}">${tfl}` + cells.map(([id]) => {
        const { st, stale } = stOf(id);
        const ref = byId[id] && byId[id].ref ? ' cc-dot-ref' : '';
        return `<i class="cc-dot lv-st-${st || 'na'}${stale ? ' lv-stale' : ''}${ref}"></i>`;
      }).join('') + '</span>';
    }
    h += '</span>';
    // Non-signal cloud basis: small amber note beside the cloud block (was an overlay on the chart)
    const pb = _payloadBasis();
    if (pb && pb !== SIGNAL_BASIS && tf !== '1d') {
      h += `<span class="cc-basis-note" title="${_esc(`10m / 1h clouds computed on ${_basisLabel(pb)} bars. The live scanner uses ${_basisLabel(SIGNAL_BASIS)}.`)}">` +
        `Clouds: ${_esc(_basisLabel(pb))} bars · not signal basis</span>`;
    }
    const flip = byId.gex_gamma_flip;
    if (gexAllowed && !_el('ccGexChip') && flip && (flip.state === 'above' || flip.state === 'below') && _num(flip.price) != null) {
      h += chip(`lv-chip-gex${flip.stale ? ' lv-stale' : ''}`, `γ flip ${CHIP_STATE[flip.state][0]}`,
        `Gamma flip ${_num(flip.price).toFixed(2)}: ${CHIP_STATE[flip.state][1]} — dealer positioning, not a signal` +
        (flip.stale ? ' (stale)' : ''));
    }
    el.innerHTML = '<div class="lv-chips">' + h + _dayRangeHtml() + '</div>';
  }

  // ATR-used gauge: "DTR 103% of ATR" — today's TRUE range ÷ the fixed daily ATR14, yellow
  // ≥ 75 %, red ≥ 100 %. HeaderCells.atrUsedTR is the one function the Signals rows and
  // cockpit signal cards use too. Not tied to the ATR zones (prior close ± ATR, fixed).
  function _dayRangeHtml() {
    if (!levelsData || levelsData.ticker !== ticker) return '';      // bars can land before levels
    const HC = window.HeaderCells;
    const u = HC && HC.atrUsedTR ? HC.atrUsedTR(levelsData) : null;
    if (!u) return '';
    const pct = u.frac * 100;
    const cls = pct >= 100 ? 'cc-dr-hot' : pct >= 75 ? 'cc-dr-warn' : '';
    const text = `DTR ${Math.round(pct)}% of ATR`;
    const tip = "Today's true range ÷ daily ATR14 — independent of the open-anchored ATR zones.\n" +
      `DTR ${u.dtr.toFixed(2)} / ATR ${u.atr.toFixed(2)} = ${Math.round(pct)}% · ` +
      'DTR = max(session high, prior close) − min(session low, prior close), so a gap counts';
    return `<span class="cc-dr ${cls}" title="${_esc(tip)}">` +
      `<span class="cc-dr-bar"><span class="cc-dr-fill" style="width:${Math.min(100, Math.max(0, pct)).toFixed(0)}%"></span></span>` +
      `${_esc(text)}</span>`;
  }

  function _notifyLevels() {
    if (!deps.onLevels) return;
    try { deps.onLevels(levelsData && levelsData.ticker === ticker ? levelsData : null); }
    catch (e) { console.warn(TAG, 'onLevels hook failed:', e.message || e); }
  }

  // ── data loading ─────────────────────────────────────────────────────────────
  // The /api/bars request the chart makes for ticker t at timeframe f (current overlays / basis).
  function _barsPath(t, f) {
    const ext = overlays.ext && f === '10m' && !_isVix(t) ? '&ext=1' : '';
    const bs = _isVix(t) ? '' : `&basis=${encodeURIComponent(basis)}`;
    return `/api/bars?ticker=${encodeURIComponent(t)}&tf=${f}${ext}${bs}`;
  }
  async function _loadBars(keepRange) {
    if (!ticker || !deps.apiFetch) return;
    const seq = ++loadSeq;
    const tok = viewToken;
    const t = ticker, f = tf;
    const want = basis;
    try {
      const data = await deps.apiFetch(_barsPath(t, f),
        { signal: tickerAbort ? tickerAbort.signal : undefined, priority: 'high' });
      if (tok !== viewToken || seq !== loadSeq || t !== ticker || f !== tf) return;   // superseded
      if (!_isVix(t) && want !== basis) return;                                     // basis changed meanwhile
      if (!data || !Array.isArray(data.bars)) {
        console.warn(TAG, 'unexpected /api/bars payload for', t, f);
        if (!payload) _msg('Bars unavailable');
        return;
      }
      payload = data;
      // Candles first: chip / control rendering must never block the chart (a throw here
      // used to leave "Loading…" up until the next refetch when bars beat /api/levels).
      _safe(_syncControls, 'controls')();
      _safe(_renderStatus, 'status chips')();
      if (liveForming && data.forming && liveForming.t < data.forming.t) liveForming = null;
      if (liveForming && !data.forming && data.bars.length && liveForming.t <= data.bars[data.bars.length - 1].t) liveForming = null;
      _render(keepRange);
      _firstPaint('chart', t);
      _loadVix();
    } catch (e) {
      if (e && e.name === 'AbortError') return;                                   // ticker changed
      console.warn(TAG, '/api/bars failed for', t, f, e.message || e);
      if (tok === viewToken && seq === loadSeq && !payload) _msg('Bars unavailable');
    } finally {
      if (tok === viewToken && seq === loadSeq) _scheduleClose();
    }
  }

  async function _loadLevels(force) {
    if (!ticker || !deps.apiFetch || document.hidden) return;
    if (!force && levelsFor === ticker && Date.now() - levelsTs < LEVELS_TTL_MS - 2000) return;
    const t = ticker, tok = tickerToken;
    try {
      const d = await deps.apiFetch('/api/levels?ticker=' + encodeURIComponent(t),
        { signal: tickerAbort ? tickerAbort.signal : undefined });
      if (tok !== tickerToken || t !== ticker) return;                            // superseded
      if (!d || !Array.isArray(d.levels)) { console.warn(TAG, 'unexpected /api/levels payload for', t); return; }
      levelsData = d; levelsFor = t; levelsTs = Date.now();
      _drawLevels();
      if (bg) bg.requestUpdate();
      _renderStatus();
      _notifyLevels();
      _firstPaint('levels', t);
    } catch (e) {
      if (e && e.name === 'AbortError') return;                                   // ticker changed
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
    _loadVixLevels(false);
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
    if (!payload || !_liveUsable(bar)) return;          // premarket bar, Ext off / not 10m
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
    document.querySelectorAll('#chartLayersList input[data-ov]').forEach(cb => {
      const k = cb.dataset.ov;
      cb.checked = !!overlays[k];
      const na = (k === 'mtf' && tf !== '10m') || (k === 'ext' && (tf !== '10m' || _isVix(ticker)));
      cb.disabled = na;
      const row = cb.closest('.cc-lv-opt');
      if (row) row.classList.toggle('na', na);
    });
    document.querySelectorAll('#chartLayersList [data-basis]').forEach(b => {
      const k = b.dataset.basis;
      const on = k === basis;
      const na = _basisUnavailable(k);
      b.classList.toggle('active', on);
      b.classList.toggle('na', na);
      b.setAttribute('aria-pressed', String(on));
      b.disabled = na && !on;
      const d = BASES.find(x => x.key === k);
      b.title = na ? `${d ? d.label : k}: no bars on this basis for ${ticker || 'this ticker'}` : (d ? d.title : '');
    });
    document.querySelectorAll('#chartLowerChips [data-lower]').forEach(b => {
      const on = b.dataset.lower === lower.mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', String(on));
    });
    const inv = document.querySelector('#chartLowerChips [data-lower-inv]');
    if (inv) {
      inv.hidden = lower.mode !== 'vix';
      inv.classList.toggle('active', !!lower.vixInv);
      inv.setAttribute('aria-pressed', String(!!lower.vixInv));
    }
  }

  function _bindControls() {
    const tfWrap = _el('chartTfChips');
    if (tfWrap) tfWrap.addEventListener('click', _safe(e => {
      const b = e.target.closest('[data-tf]');
      if (!b || !TFS.includes(b.dataset.tf) || b.dataset.tf === tf) return;
      tf = b.dataset.tf;
      _resetView();
      _syncControls();
      _msg(ticker ? `Loading ${ticker} ${b.textContent.trim()}…` : '', true);
      _loadBars(false);
    }, 'tf change'));
    const ovWrap = _el('chartLayersList');
    if (ovWrap) ovWrap.addEventListener('change', _safe(e => {
      const cb = e.target.closest('input[data-ov]');
      if (!cb || cb.disabled || !(cb.dataset.ov in DEFAULT_OVERLAYS)) return;
      const k = cb.dataset.ov;
      overlays[k] = !!cb.checked;
      _saveOverlays();
      _syncControls();
      if (k === 'ext') _loadBars(true);
      else _render(true);
    }, 'overlay toggle'));
    if (ovWrap) ovWrap.addEventListener('click', _safe(e => {
      const b = e.target.closest('[data-basis]');
      if (!b || b.disabled || !BASES.some(x => x.key === b.dataset.basis) || b.dataset.basis === basis) return;
      basis = b.dataset.basis;
      _saveBasis();
      _syncControls();
      _loadBars(true);
    }, 'basis change'));
    const lowWrap = _el('chartLowerChips');
    if (lowWrap) lowWrap.addEventListener('click', _safe(e => {
      const inv = e.target.closest('[data-lower-inv]');
      if (inv) {
        lower.vixInv = !lower.vixInv;
        _saveLower();
        _applyVixInvert();
        _syncControls();
        return;
      }
      const b = e.target.closest('[data-lower]');
      if (!b || !LOWER_MODES.includes(b.dataset.lower)) return;
      lower.mode = lower.mode === b.dataset.lower ? null : b.dataset.lower;   // click active → hide pane
      _saveLower();
      _syncControls();
      if (!chart) return;
      _buildLower();
      _renderLower();
      if (lower.mode === 'vix') _loadVix();
    }, 'lower pane'));
  }

  // Another window (cockpit ↔ pop-out) changed a saved pref: apply it here.
  function _onPrefsChanged(ev) {
    if (!ev || (ev.key !== LS_KEY && ev.key !== LOWER_LS && ev.key !== LV_LS && ev.key !== BASIS_LS)) return;
    if (ev.key === BASIS_LS) {
      const before = basis;
      basis = _loadBasis();
      _syncControls();
      if (basis !== before) _loadBars(true);
    } else if (ev.key === LV_LS) {
      lvPrefs = _loadLv();
      _applyLevelPrefs();
    } else if (ev.key === LS_KEY) {
      const extBefore = overlays.ext;
      overlays = _loadOverlays();
      _syncControls();
      if (overlays.ext !== extBefore) _loadBars(true); else _render(true);
    } else {
      lower = _loadLower();
      _syncControls();
      if (!chart) return;
      _buildLower();
      _renderLower();
      if (lower.mode === 'vix') _loadVix();
    }
  }

  // ── Levels popover ──────────────────────────────────────────────────────────
  function _renderLevelsPop() {
    const list = _el('chartLevelsList');
    if (!list) return;
    let h = '';
    for (const g of LEVEL_GROUPS) {
      if (g.key === 'gex' && !gexAllowed) continue;          // Pro: no GEX row at all
      if (g.atrZone) continue;                               // ATR levels: Layers ▸ ATR zones
      if (g.sec) h += `<div class="cc-lv-sec">${_esc(g.sec)}</div>`;
      const auto = g.key === 'saty' && satyAuto && !lvPrefs.on.saty;
      const title = auto ? 'Shown because the selected signal is a Saty trigger cross; hidden again when focus moves on' : g.title;
      h += `<label class="cc-lv-opt"${title ? ` title="${_esc(title)}"` : ''}><input type="checkbox" data-lv="${g.key}"${lvPrefs.on[g.key] ? ' checked' : ''}>` +
        `<span class="cc-lv-sw${g.zone ? ' cc-lv-sw-zone' : g.key === 'gex' ? ' cc-lv-sw-gex' : ''}" style="background:${_lvColor(g.key)}"></span>${_esc(g.label)}` +
        (auto ? ' <span class="cc-lv-auto">· auto (Saty signal)</span>' : '') + '</label>';
    }
    h += '<div class="cc-lv-labels" role="group" aria-label="Level labels"><span>Labels</span>';
    for (const [k, lbl] of Object.entries(LABEL_MODES)) {
      const on = _labelMode() === k;
      h += `<button type="button" class="cc-chip${on ? ' active' : ''}" data-lvlab="${k}" ` +
        `aria-pressed="${on}"${on && !lvPrefs.labelsExplicit ? ' title="Default for this layout (nearest 4 in the cockpit, all in full chart)"' : ''}>${_esc(lbl)}</button>`;
    }
    list.innerHTML = h + '</div>';
  }

  function _applyLevelPrefs() {
    _drawLevels();
    _renderVwap();
    if (bg) bg.requestUpdate();
    _drawVixLevels();
    _renderLevelsPop();
  }

  const POPS = { levels: ['chartLevelsBtn', 'chartLevelsPop', 'Levels'],
                 layers: ['chartLayersBtn', 'chartLayersPop', 'Layers'] };
  function _setPopOpen(which, open) {
    const [bid, pid, lbl] = POPS[which];
    const btn = _el(bid), pop = _el(pid);
    if (!btn || !pop) return;
    if (open) for (const k of Object.keys(POPS)) if (k !== which) _setPopOpen(k, false);
    pop.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    btn.textContent = `${lbl} ${open ? '▴' : '▾'}`;
    if (!open) return;
    // fixed-position so the chart panel's overflow (and a collapsed chart) can't clip it
    const r = btn.getBoundingClientRect();
    pop.style.top = Math.round(r.bottom + 4) + 'px';
    pop.style.left = Math.max(4, Math.round(r.right - pop.offsetWidth)) + 'px';
  }

  // Button toggles; outside click / Escape / resize close.
  function _bindPopChrome(which) {
    const [bid, pid] = POPS[which];
    const btn = _el(bid), pop = _el(pid);
    if (!btn || !pop) return false;
    btn.addEventListener('click', _safe(e => { e.stopPropagation(); _setPopOpen(which, pop.hidden); }, which + ' popover'));
    // composedPath, not contains(): a click can re-render the list, so the clicked element is
    // already detached when this runs; the path recorded at dispatch still has the popover.
    document.addEventListener('click', e => {
      if (pop.hidden) return;
      const path = e.composedPath ? e.composedPath() : [e.target];
      if (!path.includes(pop) && !path.includes(btn)) _setPopOpen(which, false);
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !pop.hidden) _setPopOpen(which, false); });
    window.addEventListener('resize', () => { if (!pop.hidden) _setPopOpen(which, false); });
    return true;
  }

  function _renderLayersPop() {
    const list = _el('chartLayersList');
    if (!list) return;
    list.innerHTML = LAYER_DEFS.map(d => {
      const [c1, c2] = d.sw();
      return `<label class="cc-lv-opt"${d.title ? ` title="${_esc(d.title)}"` : ''}><input type="checkbox" data-ov="${d.key}">` +
        `<span class="cc-ly-sw" style="background:linear-gradient(90deg,${c1} 50%,${c2} 50%)"></span>${_esc(d.label)}</label>`;
    }).join('') +
      '<div class="cc-lv-labels cc-basis-row" role="group" aria-label="Cloud basis" ' +
      'title="Bars the 10m / 1h clouds are computed on. Candles are unchanged (see Premarket bars)."><span>Basis</span>' +
      BASES.map(b => `<button type="button" class="cc-chip${b.key === SIGNAL_BASIS ? ' cc-basis-sig' : ''}" data-basis="${b.key}" ` +
        `aria-pressed="false">${_esc(b.label)}${b.key === SIGNAL_BASIS ? ' · signals' : ''}</button>`).join('') +
      '</div>';
  }

  function _bindLevelsPop() {
    const pop = _el('chartLevelsPop');
    _renderLevelsPop();
    if (!_bindPopChrome('levels')) return;
    pop.addEventListener('change', _safe(e => {
      const cb = e.target.closest('input[data-lv]');
      if (!cb || !(cb.dataset.lv in lvPrefs.on)) return;
      lvPrefs.on[cb.dataset.lv] = !!cb.checked;
      _saveLv();
      _applyLevelPrefs();
    }, 'level toggle'));
    pop.addEventListener('click', _safe(e => {
      const b = e.target.closest('[data-lvlab]');
      if (!b || !(b.dataset.lvlab in LABEL_MODES)) return;
      lvPrefs.labels = b.dataset.lvlab;
      lvPrefs.labelsExplicit = true;
      _saveLv();
      _applyLevelPrefs();
    }, 'level labels'));
  }

  // ── public API ──────────────────────────────────────────────────────────────
  const api = {
    init: _safe(function (d) {
      deps = { ...deps, ...(d || {}) };
      _renderLayersPop();
      _bindPopChrome('layers');
      _bindControls();
      _bindLevelsPop();
      const atChip = _el('chartAtChip');
      if (atChip) atChip.addEventListener('click', _safe(() => _setAtPrice(null, true), 'clear @ price'));
      _syncControls();
      if (!pollTimer) pollTimer = setInterval(_safe(_pollTick, 'poll'), POLL_MS);
      document.addEventListener('visibilitychange', _safe(() => {
        if (document.hidden) return;
        _loadVixLevels(false);
        if (ticker) { _loadBars(true); _loadLevels(false); }
      }, 'visibility'));
      _renderVixReadout();
      _loadVixLevels(true);
      window.addEventListener('storage', _safe(_onPrefsChanged, 'prefs sync'));
    }, 'init'),

    // Setup type of the focused ticker's selected signal (null when focus came from the
    // watchlist, search, header…). saty_cross → Saty triggers show without touching the pref.
    setSignalSetup: _safe(function (setup) {
      const next = setup === 'saty_cross';
      if (next === satyAuto) return;
      satyAuto = next;
      _applyLevelPrefs();
    }, 'signal setup'),

    setTicker: _safe(function (t) {
      const next = t ? String(t).toUpperCase() : null;
      if (next === ticker) return;
      ticker = next;
      tickerToken++;
      if (tickerAbort) tickerAbort.abort();      // old ticker's bars / levels: free the sockets
      tickerAbort = new AbortController();
      levelsData = null; levelsFor = null;
      lastFormingMsg = 0;
      _ensureChart();
      _resetView();
      _setAtPrice(null, true);
      _renderStatus();
      _notifyLevels();
      _syncControls();
      if (ticker) _msg(`Loading ${ticker}…`, true); else _msg('Select a ticker');
      _subscribe();
      if (ticker) { _loadBars(false); _loadLevels(true); }
    }, 'setTicker'),

    // "@ price": number sets the line (and fires onAtPrice if it changed); null clears.
    setAtPrice: _safe(function (p) { _setAtPrice(p, true); }, 'setAtPrice'),
    // Elite / admin → GEX lines, pills and the Levels-popover row; Pro (default) → none.
    setGexAccess: _safe(function (allowed) {
      const next = !!allowed;
      if (next === gexAllowed) return;
      gexAllowed = next;
      _applyLevelPrefs();
      _renderStatus();
      if (bg) bg.requestUpdate();
    }, 'setGexAccess'),
    atPrice() { return atPrice; },

    // Chart internals for js/chart-protect.js (protective stop / TP lines): the LWC chart, the
    // candle series the lines live on, and the host element. null until the chart exists.
    _lwc() { return chart && candles ? { chart, candles, host: _el('cockpitChart') } : null; },
    // chart-protect.js: ignore chart clicks for `ms` (a drag ends with a click on the pane).
    suppressClick(ms) { suppressClickUntil = Date.now() + (Number(ms) || 0); },
    // Nearest chart level above / below the current price (/api/levels payload) — the strip's
    // option-estimate fallback when /api/sr_levels has nothing for the ticker.
    nearestLevels() {
      const px = _currentPrice();
      if (px == null || !levelsData || levelsData.ticker !== ticker || !Array.isArray(levelsData.levels)) return null;
      let up = null, dn = null;
      for (const l of levelsData.levels) {
        const p = l && !l.stale ? _num(l.price) : null;
        if (p == null || Math.abs(p - px) < 1e-9) continue;
        if (p > px && (up == null || p < up)) up = p;
        if (p < px && (dn == null || p > dn)) dn = p;
      }
      return { up, dn };
    },
    // chart-protect.js armed / held contract changed → the legend's estimate line follows
    refreshLegend() { try { _renderLegend(); } catch (e) { console.warn('[chart] legend', e && e.message); } },

    // Read-only state snapshot for the dev harness regression check (dev/harness-check.js).
    _debug() {
      const data = candles ? candles.data() : [];
      const r = chart ? chart.timeScale().getVisibleLogicalRange() : null;
      return { ticker, tf, ...dbg, candles: data.length, lastT: data.length ? data[data.length - 1].time : null,
               payloadBars: payload && payload.bars ? payload.bars.length : 0,
               payloadPre: payload && Array.isArray(payload.pre) ? payload.pre.length : 0,
               forming: payload ? _effectiveForming() : null, liveForming,
               range: r ? { from: r.from, to: r.to } : null, msg: (_el('chartMsg') || {}).textContent || '',
               msgShown: !!(_el('chartMsg') && _el('chartMsg').style.display !== 'none'),
               vwapSegs: vwapSeries.filter(x => x.data().length).length,
               vwapLast: (() => { const v = vwapSeries.filter(x => x.data().length); if (!v.length) return null;
                                  const d = v[v.length - 1].data(); return d[d.length - 1]; })(),
               ext: !!overlays.ext, basis, tags: bg ? bg.lastTags : [],
               clouds: Object.fromEntries(['8_9', '5_12', '34_50'].map(n => [n, {
                 rth: bands[n] ? bands[n].data() : [], pre: bands['pre_' + n] ? bands['pre_' + n].data() : [],
                 label: preViews[n] ? preViews[n].label : null }])),
               payloadCloudsPre: payload ? payload.clouds_pre || null : null,
               basisState: payload ? payload.basis_state || null : null };
    },

    // Full-chart mode change (Batch 1b): call BEFORE the layout changes. Snapshots how many
    // bars are on screen, then — once the host has resized — refits that span to the new
    // width with the right edge on the latest bar (+ the RIGHT_GAP margin), never
    // starting left of the first bar, so a wider chart has no empty space on the left.
    refitAfterLayout: _safe(function () {
      if (!chart || !candles) return;
      const r0 = chart.timeScale().getVisibleLogicalRange();
      const n0 = candles.data().length;
      // the span of bars on screen now (never more than every bar + the right margin)
      refitPending = { span: r0 ? Math.max(10, Math.min(r0.to - r0.from, n0 + RIGHT_GAP)) : null,
                       until: Date.now() + REFIT_WINDOW_MS };
      _ensureRefitHook();
      // no size change at all (e.g. a layout that keeps the width): still apply once
      setTimeout(_safe(() => { if (refitPending) _applyRefit(); }, 'refit settle'), REFIT_FALLBACK_MS);
    }, 'refit'),

    // Current /api/levels payload for the focused ticker (null until loaded).
    currentLevels() { return levelsData && levelsData.ticker === ticker ? levelsData : null; },
    // Exactly the /api/bars path a setTicker(t) would request now (cockpit search prefetch).
    barsPathFor(t) { return t ? _barsPath(String(t).toUpperCase(), tf) : null; },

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

    // The member's watches (any tickers; only the focused ticker's active ones draw):
    // dashed amber lines with an axis label. Level watches follow the level's value.
    setWatches: _safe(function (list) {
      watchList = Array.isArray(list) ? list : [];
      _drawWatches();
    }, 'watches'),

    // Breakeven of a hovered strike: dashed cyan line; null clears.
    setBreakeven: _safe(function (price) {
      if (!candles) return;
      if (breakevenLine) { try { candles.removePriceLine(breakevenLine); } catch (_) { /* gone */ } breakevenLine = null; }
      const p = _num(price);
      breakevenPrice = p != null && p > 0 ? p : null;
      if (breakevenPrice != null) {
        breakevenLine = candles.createPriceLine({
          price: breakevenPrice, color: STYLE.breakeven, lineWidth: 1, lineStyle: 2,
          axisLabelVisible: false, title: '',
        });
      }
      _drawLevels();                 // rebuilds the tag list (levels + BE)
      if (bg) bg.requestUpdate();
    }, 'breakeven'),
  };

  window.CockpitChart = api;
})();
