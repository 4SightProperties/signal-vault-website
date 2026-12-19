// dashboard.js — Signal Vault Monitor Cockpit
// Authenticates via Discord OAuth, connects a WebSocket for live positions,
// and polls REST endpoints for watchlist + signals.
//
// Phase 0  — Live/Stale/Peak P&L badges, engine-down banner
// Part 2   — Chain panel: loadChainExpirations, loadChain, renderChain, armContract
// Part 3   — Close wire: console "Exit Nx" button → real POST /api/v1/orders/close
// Part 4   — Open wire: "Open" button in chain armed panel → POST /api/v1/orders/open
// History  — History tab: setupHistoryTab, loadHistory, renderHistory, admin scope selector
//
// Execution (close/open) is gated by WEB_TRADING_ENABLED kill-switch on the backend.
// A confirmation modal is shown for BOTH actions before any order is placed.

(() => {
  'use strict';

  const API    = CONFIG.backendUrl;
  const WS_URL = API.replace(/^https/, 'wss').replace(/^http/, 'ws');

  let authToken    = null;
  let wsConn       = null;
  let wsRetries    = 0;
  let signalTimer      = null;
  let watchTimer       = null;
  let regimeTimer      = null;
  let flowTimer        = null;
  let panelHealthTimer = null;
  let positionsTimer   = null;
  let newsTimer        = null;

  // Center panel + console state
  let currentPositions   = [];   // last positions array from WS — used by console delegation
  let watchlistDataCache  = [];   // last watchlist rows — used by levels panel
  let signalTickersToday  = {};   // ticker -> most recent fire_time for today (ET) — used by watchlist row markers
  let focusedTicker      = null; // ticker currently loaded in center column
  let _centerOverride    = { chart: null, chain: null };  // chart/chain collapse: null = auto | true | false
  const CHART_DETAILS_LS = 'sv.chart.details.v1';         // ATR/structural levels drawer open state
  let openConsoleId      = null; // position_id of the currently expanded management console
  let _restingInterval   = null; // setInterval handle for the resting-orders poll
  let _restingOpenSym    = null; // option_symbol whose resting orders are being polled
  let _t2State           = null; // tier-2 console state {staged,broker,mark,changelog,initialFetchDone}
  let _workingInterval   = null; // setInterval handle for the account-level working-orders poll
  let _lastOrdersData    = { ok: null, orders: null, fetchedAt: null }; // last /api/orders/working result
  let _pnlToday = { state: 'empty', value: null };

  // ── SELL NOW state ──────────────────────────────────────────────────────────
  const _sellNowInFlight = new Set();   // position_ids with a modify in flight
  const _sellNowState    = new Map();   // position_id → {status, mid?, msg?} — persists across re-renders

  // ── Close (limit) resting state ──────────────────────────────────────────────
  // Tracks the broker-confirmed resting price after a limit close is placed so the
  // button can show "Resting $X.XX · reprice" without a round-trip to /api/orders/resting.
  // Keyed by position_id. Entries are harmless for closed positions (GC'd naturally).
  const _closeRestingState = new Map(); // position_id → { price: number }
  let   _sellNowHoldTimer    = null;
  let   _sellNowHoldInterval = null;
  let   _sellNowHoldBtn      = null;

  // ── SELL ALL state ──────────────────────────────────────────────────────────
  let _sellAllInFlight = false;   // true while sequential execution loop is running

  // Universe screener state (authenticated members)
  let universeMode      = false;
  let journalMode       = false;
  let journalMonth      = null;  // 'YYYY-MM' currently displayed
  let journalSelDate    = null;  // 'YYYY-MM-DD' currently selected cell
  let journalCalCache   = null;  // last calendar API response
  let universeDataCache = null;  // last /api/scan-universe payload
  let newsTickerMap     = {};    // ticker -> {headline, source, created_at} — recent ticker-channel news
  let newsMarkerTimer   = null;  // poll for the per-row news markers (distinct from the admin news drawer's newsTimer)
  let rvolLiveCache     = {};    // last /api/rvol-live data keyed by ticker
  let flow7dCache       = null;  // last /api/flow-7dte payload — whole envelope, not
                                 // just rows: ts/stale/lean_caveat all feed the tooltip
  let universeTimer     = null;
  let flow7dTimer       = null;
  // 0DTE flow tab (display only) — see the "0DTE flow tab" block below.
  let flow0dteMode      = false;
  let flow0dteCache     = null;  // last /api/flow-0dte envelope (spots + rows), whole
                                 // thing so ts/stale feed the freshness badge
  let flow0dteTimer     = null;
  let flow0dteSelTicker = null;  // ticker whose strike ladder is shown in Panel 2
  // Signals tab (members) — see the "Signals tab" block below.
  let signalsMode       = false;
  let signalsTodayCache = null;  // last good /api/signals/today payload
  let signalsTimer      = null;  // 60 s poll — runs only while the Signals view is visible
  let signalsSelId      = null;  // row key of the fire shown in the detail drawer
  const signalsExpanded = new Set();  // tickers whose older re-fires are expanded
  let cockpitSigsCache  = [];    // last /api/signals page (cockpit cards) — readability strip tickers
  let univSortCol       = 'ticker';
  let univSortDir       = 1;
  let univFilters       = { cloud_10m: null, cloud_1h: null, cloud_1d: null, pm_break_state: null };

  // Right-column drawer state
  let drawerActive   = null;     // 'news' | 'ladder' | 'calendar' | 'ta' | null
  let newsInnerTab   = 'ticker'; // 'ticker' | 'market' — active tab within news drawer
  // Static exchange map — avoids CORS-blocked symbol_search API
  const _TV_EXCHANGE = (() => {
    const m = {};
    const NASDAQ = [
      'AAPL','NVDA','AMD','AVGO','ARM','SMCI','PLTR','MSFT','GOOGL','AMZN',
      'META','NFLX','TSLA','MU','MRVL','COIN','MSTR','QQQ','CRWD','DDOG',
      'SOFI','MARA','AFRM','IONQ','SNDK','CRDO','ENVX','ALAB','ASTS','IREN',
      'ONDS','TTD','RKLB','PYPL','HOOD',
      // corrected from NYSE: confirmed NASDAQ-listed
      'DKNG','ABNB','APP','TEM','VKTX','NBIS','AAOI','POET',
    ];
    const NYSE = [
      'LLY','DELL','NET','NOW','CRM','GEV','NVO','UBER',
      'HIMS','TSM','CAVA','VRT','SE','NU',
      'RBRK','DECK','RDDT','ANET','XYZ','GS','JPM','BAC','BE',
      'U','PATH','OSCR','PL','MP',
    ];
    // NYSE Arca ETFs — TradingView addresses these as AMEX:TICKER
    const AMEX = ['SPY','IWM','XLE','GLD','XBI','XLK','SOXL'];
    NASDAQ.forEach(t => { m[t] = 'NASDAQ'; });
    NYSE.forEach(t   => { m[t] = 'NYSE'; });
    AMEX.forEach(t   => { m[t] = 'AMEX'; });
    return m;
  })();
  // 10-minute TradingView chart link — cockpit header button and Signals drawer.
  function _tvChartUrl(ticker) {
    return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(ticker)}&interval=10`;
  }
  function _tvSymbol(ticker) {
    const t = ticker.toUpperCase();
    const ex = _TV_EXCHANGE[t];
    return ex ? `${ex}:${t}` : t;
  }

  // GEX analysis modal state
  let gexModalPos  = null;  // position object for the open GEX pop-out
  let gexData      = null;  // fetched /api/gex result for the current modal ticker
  let gexModalIv   = null;  // IV fetched once from /api/chain/quote for projection reuse
  let gexProjTimer = null;  // debounce timer for projection fetch on target input
  let gexLastProj  = null;  // last projection result, drives exit-section auto-fill

  // Chain state
  let chainTicker          = null;  // ticker for which chain is loaded
  let chainCurrentPrice    = 0.0;   // live stock price — updated on every quote refresh
  let chainArmStock        = 0.0;   // stock price at arm time — frozen, feeds oneAtrX
  let armedContract        = null;  // {symbol, strike, direction, expiry, ask, delta, dte}
  let _lastBaskets         = null;  // sorted basket array from last _renderBaskets call
  let _lastBasketsTimeframe = '?'; // timeframe string from last baskets payload
  let chainLastStrikesData = null;  // {strikes, bias, srCtx} — saved for compact-strip expand
  let chainAtPrice         = null;  // chart "@ price" (click on chart) → /api/chain at_price column
  let chainLastParams      = null;  // {ticker, expiry, bias, price} of the chain on screen
  let chainAtSeq           = 0;     // newest @-column refetch wins

  // Pop-out chart (chart.html) bus: the cockpit announces its focused ticker and relays
  // its websocket's forming-bar messages, so the pop-out needs no socket of its own.
  const CHART_BUS = 'sv.chart.bus.v1';
  let chartBus = null;
  try { if ('BroadcastChannel' in window) chartBus = new BroadcastChannel(CHART_BUS); }
  catch (e) { console.warn('[chart] pop-out channel unavailable:', e && e.message ? e.message : e); }
  function _busPost(msg) {
    if (!chartBus) return;
    try { chartBus.postMessage(msg); } catch (e) { console.warn('[chart] pop-out post failed:', e && e.message ? e.message : e); }
  }
  let cockpitEntryMode     = 'auto';   // entry price mode: 'auto' | 'take_ask' | 'your_price'
  let cockpitExitLayer     = 'default'; // exit layer: 'default' | 'tight_trail' | 'cloud_break' | 'oco_bracket'
  let _tif                 = 'day';     // TIF for order open: 'day' | 'gtc'; reset on re-arm
  const ENTRY_MAX_SLIP_DEFAULT_PCT = 10; // default slippage cap over the displayed ask
  const ENTRY_QUOTE_MAX_AGE_S      = 20; // mirrors trading.py ENTRY_QUOTE_MAX_AGE_S
  let _maxSlipPct          = ENTRY_MAX_SLIP_DEFAULT_PCT; // ticket-adjustable; reset on re-arm
  let srLevelsCache        = null;  // /api/sr_levels result for focused ticker
  // /api/sr_levels was re-fetched on every renderLevels (each 10 s watchlist poll and each
  // 30 s armed refresh). Its daily / 10m / 1h sources are already cached 60 s server-side,
  // so the response is reused for SR_LEVELS_TTL_MS — except that it is fetched again at
  // once when the price leaves the bracket the response was computed for (nearest
  // overhead / underfoot swing, round above / below) or prints a new day high / low, the
  // only fields that move with price between server refreshes.
  const SR_LEVELS_TTL_MS = 60_000;
  let _srLevelsMemo = null;           // {ticker, at, data}
  let chainArmedCloudLevels = null; // five cloud SR edges frozen at arm (direction-appropriate)
  let focusGexCache        = null;
  let focusAbort           = null;  // AbortController for the focused ticker's side requests
  let chainSeq             = 0;     // bumps on every chain (re)load — only the newest renders
  let chainAbort           = null;  // AbortController for the in-flight expirations / chain fetch  // /api/gex result for focused ticker (admin)
  // Analytics GEX FLIP cell: flip from /api/levels (same value the chart draws) +
  // admin/elite terrain line from /api/gex. Two async sources → one renderer.
  let _gexCell = { levelsLoaded: false, lv: null, terrain: null, na: null };   // na: /api/gex reason when unavailable
  let matrixProjCache      = null;  // {levels, projResults} — for qty-only rerenders
  let payoutCurveCache     = null;  // range-mode response — for qty/as-of rerenders
  // Cockpit ATR state — ONE source with the chart's DTR gauge (/api/levels via chain.py
  // _compute_atr_ohlc): ATR14 of completed daily bars (fixed all day) and today's TRUE range.
  let chainAtr             = null;  // Wilder ATR14, completed daily bars (= /api/levels atr)
  let chainDayRange        = null;  // DTR = chainDayHigh − chainDayLow; updated on ↻ via chain/quote
  let chainDayOpen         = null;  // today's regular-session open
  let chainDayHigh         = null;  // TR high = max(session high, prior close)
  let chainDayLow          = null;  // TR low  = min(session low, prior close)
  let lastRiskLeft         = null;  // latest risk_left.value from regime poll; null until first poll
  let _armedRefreshTimer   = null;  // interval handle — ticks refreshArmedContext every 30s while armed (fast bid/ask loop: _quoteLoopTimer)
  let _armedQuoteRefreshing = false; // in-flight guard — prevents overlapping /api/chain/quote calls
  let _rrProfitSide       = null;  // profit-side SR levels hoisted from renderRrLine; read by OCO buttons
  let _ocoButtonRefreshFn = null;  // set by armContract so renderRrLine can trigger OCO button re-render

  // History tab state
  let isAdmin           = false;
  let isElite           = false;
  let histCurrentPeriod = 'all';
  let histCurrentScope  = 'me';   // 'me' | 'all' | 'user' — admin only
  let histCurrentUser   = null;   // discord_id when histCurrentScope === 'user'

  // ── Helpers ────────────────────────────────────────────────────────────────

  function fmt$(n) {
    if (n == null) return '—';
    const sign = n >= 0 ? '+' : '';
    return sign + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
  }

  function fmtPct(n) {
    if (n == null) return '—';
    const sign = n >= 0 ? '+' : '';
    return Math.abs(n) >= 100
      ? sign + Math.round(n) + '%'
      : sign + n.toFixed(1) + '%';
  }

  function fmtPrem(n) {
    if (n == null) return '—';
    const v = +n;
    if (v < 10)  return '$' + v.toFixed(2);
    if (v < 100) return '$' + v.toFixed(1);
    return '$' + Math.round(v);
  }

  function fmtDollars(n) {
    if (n == null) return '—';
    return '$' + Math.abs(Math.round(n)).toLocaleString('en-US');
  }

  function fmtPrice(n) {
    if (n == null) return '—';
    return '$' + parseFloat(n).toFixed(2);
  }

  function fmtPnl$(n) {
    if (n == null) return '—';
    const abs = Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    return (n >= 0 ? '+' : '-') + '$' + abs;
  }

  function fmtRelTime(ts) {
    if (!ts) return '—';
    const diff = Date.now() / 1000 - ts;
    if (diff < 60)    return 'just now';
    if (diff < 3600)  return Math.floor(diff / 60) + 'm ago';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h ago';
    return Math.floor(diff / 86400) + 'd ago';
  }

  // Single source of truth for option-price availability state.
  // Returns { state: 'live'|'stale'|'none', label: string }
  // label is the human-readable badge/field text for non-live states.
  function priceState(current_price, price_age_secs) {
    if (current_price != null) return { state: 'live', label: 'LIVE' };
    if (price_age_secs != null) {
      const a = price_age_secs;
      const ageStr = a < 60
        ? Math.round(a) + 's'
        : Math.floor(a / 60) + 'm' + Math.round(a % 60) + 's';
      return { state: 'stale', label: 'STALE · ' + ageStr + ' old' };
    }
    return { state: 'none', label: 'NO PRICE' };
  }

  function optionMid(bid, ask) {
    return (bid + ask) / 2;
  }

  // Entry limit = ask × (1 + slip%), floored to a tick valid under both the penny
  // and non-penny programs ($0.05 below $3, $0.10 at/above). Floor, not round, so
  // the limit never exceeds the cap; never below the ask itself.
  // Tick table: GET /api/orders/tick-table (tradebot/tradier/ticks.py — the table every
  // server order path rounds to), loaded once after auth; the literal below is the same
  // table, used until (or if) the fetch lands.
  let _tickTable = [{ below: 3.00, tick: 0.05 }, { below: null, tick: 0.10 }];
  function _tickAt(price) {
    for (const r of _tickTable) if (r.below == null || price < r.below - 1e-9) return r.tick;
    return 0.10;
  }
  async function _loadTickTable() {
    try {
      const r = await apiFetch('/api/orders/tick-table');
      if (r && Array.isArray(r.table) && r.table.length &&
          r.table.every(x => x && Number.isFinite(+x.tick) && +x.tick > 0)) _tickTable = r.table;
    } catch (_) { /* keep the built-in copy of the same table */ }
  }

  // Readable failed_legs from a modify-bracket response (leg / order id / broker error).
  function _failedLegsText(res) {
    const fl = res && Array.isArray(res.failed_legs) ? res.failed_legs : [];
    return fl.map(f => String(f.leg || '').toUpperCase() + ' leg ' + (f.order_id || '?') +
                       ': ' + (f.error || 'rejected')).join('; ');
  }
  function _modifyErrText(res, fallback) {
    const base = (res && res.error) || fallback;
    const fl = _failedLegsText(res);
    return fl && !String(base).includes(fl) ? base + ' — ' + fl : base;
  }

  function _entryLimitFromAsk(ask, slipPct) {
    const cap  = ask * (1 + slipPct / 100);
    const tick = _tickAt(cap);
    let lim = Math.floor(cap / tick + 1e-9) * tick;
    if (lim < ask) lim = ask;
    return Math.round(lim * 100) / 100;
  }

  // Returns true when within regular trading hours (9:30–16:00 ET).
  function _isMarketHours() {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hour12: false,
    });
    const p = Object.fromEntries(fmt.formatToParts(new Date()).map(x => [x.type, x.value]));
    const t = parseInt(p.hour, 10) * 60 + parseInt(p.minute, 10);
    return t >= 570 && t < 960;
  }

  // Returns a string reason when SELL NOW must be disabled, or null when it is enabled.
  function _sellNowDisableReason(positionId, pos) {
    if (_sellNowInFlight.has(positionId)) return 'In flight';
    if (_lastOrdersData.ok === null)      return 'Checking…';
    if (_lastOrdersData.ok === false)     return 'Orders unreadable';
    const tpLeg = (_lastOrdersData.orders || []).find(o =>
      o.classification === 'take_profit' &&
      String(o.bracket_position_id) === String(positionId)
    );
    if (!tpLeg)                                              return 'No bracket resting';
    if (!_isMarketHours() || tpLeg.status === 'pending')    return 'Market closed — order suspended';
    if (pos && priceState(pos.current_price, pos.price_age_secs).state !== 'live')
                                                             return 'No price data';
    return null;
  }

  // Returns the inner HTML for the rs-sell-slot / card SELL NOW slot.
  // Reads _sellNowState for transient status; falls back to disable-reason check.
  function _sellSlotContent(positionId, pos) {
    const st = _sellNowState.get(positionId);
    if (st) {
      if (st.status === 'fetching') {
        return '<button class="rs-sell-btn" disabled>Fetching…</button>';
      }
      if (st.status === 'sent') {
        return '<button class="rs-sell-btn" disabled>Sent…</button>';
      }
      if (st.status === 'confirmed') {
        const p = parseFloat(st.mid).toFixed(2);
        return '<span class="pnl-badge rs-sell-result">Repriced $' + p + '</span>';
      }
      if (st.status === 'unverified') {
        return '<span class="pnl-badge stale rs-sell-result" title="Modify sent but price unverified — check broker">⚠ unverified</span>';
      }
      if (st.status === 'error') {
        const safeMsg = (st.msg || 'error').replace(/"/g, '&quot;');
        return '<button class="rs-sell-btn rs-sell-err" data-sell-pid="' + positionId + '" title="' + safeMsg + '">SELL NOW ⚠</button>';
      }
    }
    const reason = _sellNowDisableReason(positionId, pos);
    if (reason !== null) {
      const safe = reason.replace(/"/g, '&quot;');
      return '<button class="rs-sell-btn" disabled title="' + safe + '">SELL NOW<small class="rs-sell-reason"> — ' + safe + '</small></button>';
    }
    return '<button class="rs-sell-btn" data-sell-pid="' + positionId + '">SELL NOW</button>';
  }

  function _etDateStr() {
    const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
    const [m, d, y] = f.format(new Date()).split('/');
    return `${y}-${m}-${d}`;
  }

  function _fmtClockET(unixSecs) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit', hour12: true })
      .format(new Date(unixSecs * 1000)).toLowerCase().replace(/\s/g, '');
  }

  function authHeaders() {
    return { Authorization: 'Bearer ' + authToken };
  }

  // opts may carry { signal, priority }: the cockpit aborts a superseded ticker's requests
  // (AbortError → callers drop it silently) and hints the browser's queue (high for chart /
  // chain, low for the side panels) — api.the-signalvault.com is HTTP/1.1, 6 sockets.
  async function apiFetch(path, opts) {
    const res = await fetch(API + path, { headers: authHeaders(), ...opts });
    if (!res.ok) throw Object.assign(new Error(res.status + ' ' + path), { status: res.status });
    return res.json();
  }

  function _isAbort(e) { return !!e && (e.name === 'AbortError' || e.code === 20); }

  async function apiPost(path, body) {
    const res = await fetch(API + path, {
      method:  'POST',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    });
    let data;
    try { data = await res.json(); } catch (_) { data = {}; }
    if (!res.ok) throw Object.assign(new Error(data.detail || res.status + ' ' + path), { data, status: res.status });
    return data;
  }

  // ── Auth gate ──────────────────────────────────────────────────────────────

  const overlay  = document.getElementById('authOverlay');
  const authBtn  = document.getElementById('authBtn');
  const authNote = document.getElementById('authNote');

  authBtn.addEventListener('click', () => {
    DiscordAuth.startOAuth(CONFIG.discord.dashboardRedirectUri);
  });

  document.getElementById('logoutBtn').addEventListener('click', () => {
    DiscordAuth.clearSession();
    window.location.reload();
  });

  async function checkHealth() {
    try {
      const h = await fetch(API + '/api/health');
      if (!h.ok) return;
      const data = await h.json();
      const badge = document.getElementById('envBadge');
      const env   = data.env || 'unknown';
      badge.textContent = env;
      badge.className   = 'dash-env-badge ' + (env === 'production' ? 'production' : 'sandbox');
    } catch (_) {}
  }

  function showOverlay(note) {
    overlay.style.display  = 'flex';
    authNote.textContent   = note || '';
  }

  function hideOverlay() {
    overlay.style.display = 'none';
  }

  async function init() {
    await checkHealth();

    const auth = await DiscordAuth.init();

    if (auth.state !== 'authenticated') {
      showOverlay('');
      return;
    }

    // Check subscriber role client-side (fast UX gate)
    const subRoles = CONFIG.discord.subscriptionRoles;
    const hasSub   = auth.roles.includes(subRoles.pro) || auth.roles.includes(subRoles.elite);
    if (!hasSub) {
      showOverlay('Pro or Elite role required. Visit the-signalvault.com to subscribe.');
      authBtn.textContent = 'Subscribe';
      authBtn.onclick     = () => window.location.href = 'index.html';
      return;
    }

    // Server-side validation (the real gate)
    try {
      authToken  = DiscordAuth.getToken();
      const me   = await apiFetch('/api/me');
      isAdmin = !!me.is_admin;
      isElite = (me.tier === 'elite');
      document.getElementById('dashUser').textContent =
        (me.username || 'subscriber') + ' · ' + (me.tier || '');
      const badge = document.getElementById('envBadge');
      if (isAdmin && me.active_env) {
        badge.textContent = me.active_env;
        badge.className   = 'dash-env-badge ' + (me.active_env === 'production' ? 'production' : 'sandbox');
      } else if (!isAdmin) {
        badge.style.display = 'none';
      }
      hideOverlay();
      _loadTickTable();
    } catch (err) {
      if (String(err).includes('403')) {
        showOverlay('Server: subscriber role not confirmed. Contact support.');
      } else {
        showOverlay('Auth error: ' + err.message);
      }
      return;
    }

    // All good — start the cockpit
    startWebSocket();
    loadRegime();
    loadSignals();
    loadWatchlist();
    loadFlow();
    loadPanelHealth();
    loadPositions();
    regimeTimer      = setInterval(loadRegime,      60_000);
    signalTimer      = setInterval(loadSignals,     30_000);
    watchTimer       = setInterval(loadWatchlist,   10_000);
    flowTimer        = setInterval(loadFlow,        90_000);
    panelHealthTimer = setInterval(loadPanelHealth, 90_000);
    positionsTimer   = setInterval(loadPositions,    5_000);
    setupCenterPanel();
    setupCockpitChart();
    _setupStatusOverflow();
    _initTooltip();
    setupConsoleHandlers();
    // Projection grid (js/grid.js) authenticates through this file's own apiPost.
    if (window.SVGrid) window.SVGrid.setApi({ post: apiPost });
    setupProjectButtons();
    setupHistoryTab();
    setupModal();
    setupGexModal();
    setupHealthPopover();
    setupBasketTooltip();
    setupDrawer();
    _pollOrders();
    _workingInterval = setInterval(_pollOrders, 30_000);
    _wireSellAllBtn();
    _injectUniverseView();
    _injectUniverseToggle();
    loadUniverse();
    universeTimer = setInterval(loadUniverse, 65_000);
    loadNews();
    newsMarkerTimer = setInterval(loadNews, 60_000);
    loadRvolLive();
    setInterval(loadRvolLive, 30_000);
    // Backend writes flow_7dte.json every 600 s; polling at 300 s guarantees a new
    // write is picked up within one cycle without doubling the request rate again.
    loadFlow7dte();
    flow7dTimer = setInterval(loadFlow7dte, 300_000);
    // 0DTE flow tab — available to all authenticated members (like Universe), so it is
    // injected before the admin-only Journal. Backend writes flow_0dte.json every 60 s;
    // polling at 30 s picks up a new write within one cycle. This reads the dashboard's
    // cached file, not UW — the 60 s UW cadence is the writer's and is unaffected here.
    _injectFlow0dteView();
    _injectFlow0dteToggle();
    loadFlow0dte();
    flow0dteTimer = setInterval(loadFlow0dte, 30_000);
    // Signals tab — all authenticated members. No poll at init: _enterSignalsMode
    // starts the 60 s poll and leaving the view stops it.
    _injectSignalsView();
    _injectSignalsToggle();
    if (isAdmin) {
      _injectJournalView();
      _injectJournalToggle();
    }
  }

  // ── WebSocket ─────────────────────────────────────────────────────────────

  function setWsStatus(state, text) {
    const dot  = document.getElementById('wsDot');
    const span = document.getElementById('wsStatus');
    dot.className    = 'ws-dot ' + state;
    span.textContent = text;
  }

  function startWebSocket() {
    if (wsConn) { try { wsConn.close(); } catch (_) {} }

    setWsStatus('', 'Connecting…');
    const url = WS_URL + '/ws?token=' + encodeURIComponent(authToken);
    wsConn    = new WebSocket(url);

    wsConn.onopen = () => {
      wsRetries = 0;
      setWsStatus('connected', 'Live');
      if (window.CockpitChart) window.CockpitChart.onWsOpen();
      xwOnWsOpen();
    };

    wsConn.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }

      if (msg.type === 'positions_init' || msg.type === 'positions') {
        renderPositions(msg.data || []);
        if (window.CockpitProtect) window.CockpitProtect.notePositions(msg.data || []);
        if (window.CockpitStrip) window.CockpitStrip.refresh();
      } else if (msg.type === 'forming_bar' || msg.type === 'bars_subscribed' || msg.type === 'error') {
        if (window.CockpitChart) window.CockpitChart.onWsMessage(msg);
        if (msg.type !== 'error') _busPost({ type: 'ws', msg });
      }
      else if (msg.type === 'crossing' || msg.type === 'watch_fired') {
        xwOnWsMessage(msg);
      }
      else if (msg.type === 'header_tick') {
        if (window.HeaderCells) window.HeaderCells.onTick(msg);
      }
      else if (msg.type === 'bracket_alerts') {
        _renderBracketBanner(msg.data || []);
      }
      // ping — no action needed (WS heartbeat only)
    };

    wsConn.onclose = (ev) => {
      setWsStatus('error', 'Disconnected — reconnecting…');
      if (ev.code === 4001 || ev.code === 4003) {
        setWsStatus('error', 'Auth error — refresh to reconnect');
        return;
      }
      const delay = Math.min(30_000, 2_000 * Math.pow(1.5, wsRetries++));
      setTimeout(startWebSocket, delay);
    };

    wsConn.onerror = () => {
      setWsStatus('error', 'Connection error');
    };
  }

  // ── Positions render ───────────────────────────────────────────────────────
  // Shows LIVE / STALE / PEAK P&L badges based on whether the backend is
  // streaming a current_price for the position.

  // ── Broker bracket status (tradebot.core.bracket_guard via /api/positions + WS) ──
  // PROTECTED (stop $X / target $Y) · PARTIAL (qty mismatch / missing leg) · MISSING.
  function _bracketBadgeHtml(pos) {
    const st = pos.bracket_status;
    if (!st) return '';
    const q = pos.bracket_qty || {};
    let text, cls;
    if (st === 'PROTECTED') {
      text = pos.bracket_label || 'PROTECTED';
      cls  = 'protected';
    } else if (st === 'PARTIAL') {
      text = `PARTIAL · stop ${q.stop ?? '?'}/${q.position ?? '?'}` +
             (q.target != null ? ` · tgt ${q.target}/${q.position ?? '?'}` : '');
      cls  = 'partial';
    } else if (st === 'MISSING') {
      text = 'MISSING — no broker stop';
      cls  = 'missing';
    } else if (st === 'EXITING') {
      text = 'EXITING';
      cls  = 'exiting';
    } else {
      text = 'bracket ?';
      cls  = 'unknown';
    }
    const title = (pos.bracket_reason || (st === 'UNKNOWN'
      ? 'Bracket reconciler has not checked this position yet (runs every 15s in market hours)'
      : '')) + (pos.bracket_checked_at ? ` · checked ${fmtRelTime(pos.bracket_checked_at)}` : '');
    return `<span class="pos-bracket-badge ${cls}" title="${_esc(title)}">${_esc(text)}</span>`;
  }

  // Red banner naming every unprotected broker position (tracked or not).
  function _renderBracketBanner(gaps) {
    let el = document.getElementById('bracketUnprotectedBanner');
    const list = (gaps || []).filter(g => g && g.status !== 'PROTECTED' && g.status !== 'EXITING');
    if (!list.length) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'bracketUnprotectedBanner';
      el.className = 'bracket-unprotected-banner';
      el.setAttribute('role', 'alert');
      document.body.prepend(el);
    }
    const items = list.map(g => {
      if (g.status === 'UNKNOWN') return `bracket status unknown: ${_esc(g.reason || '')}`;
      const what = g.status === 'MISSING' ? 'no stop/target at broker'
                 : `stop ${g.stop_qty}/${g.qty}` + (g.tp_qty ? ` · target ${g.tp_qty}/${g.qty}` : '');
      return `<strong>${_esc(g.ticker || '')}</strong> ${_esc(g.option_symbol || '')} ×${_esc(String(g.qty))} — ` +
             `${_esc(g.status)} (${_esc(what)})${g.tracked === false ? ' · not tracked by Signal Vault' : ''}`;
    });
    el.innerHTML = `<span class="bub-title">⚠ UNPROTECTED</span> ` + items.join(' <span class="bub-sep">|</span> ');
  }

  // A WS tick rebuilds every card; a held Exit button must not be replaced under the finger
  // (that would drop its pointer capture). Defer until the hold ends — at most 1.5 s.
  let _deferredPositions = null;
  if (window.ExitHold) {
    window.ExitHold.onEnd(() => {
      if (_deferredPositions) { const p = _deferredPositions; _deferredPositions = null; renderPositions(p); }
    });
  }

  function renderPositions(positions) {
    if (window.ExitHold && window.ExitHold.active()) { _deferredPositions = positions; currentPositions = positions; return; }
    currentPositions = positions;
    _updateCenterLayout();

    const body  = document.getElementById('positionsBody');
    const count = document.getElementById('positionCount');
    const total = document.getElementById('totalCost');

    count.textContent = positions.length;

    const totalCostVal = positions.reduce((s, p) => s + (p.total_cost || 0), 0);
    total.textContent  = totalCostVal > 0 ? fmtPrice(totalCostVal) : '—';

    if (!positions.length) {
      body.innerHTML = _renderSummaryHdHtml(positions) +
        '<div class="dash-empty">No open positions</div>' +
        _renderOrphanSection();
      _wireOrderHandlers(body);
      openConsoleId = null;
      return;
    }

    // Detach the open console before the DOM wipe so interactive state
    // (mode tab, typed prices, cursor position) survives continuous WS re-renders.
    // The same node is re-appended to the rebuilt card below; listeners survive with it.
    let savedConsole = null;
    if (openConsoleId) {
      const live = body.querySelector(`.pos-card[data-pos-id="${openConsoleId}"] .pos-console`);
      if (live) { live.remove(); savedConsole = live; }
    }

    body.innerHTML = _renderSummaryHdHtml(positions) + positions.map(pos => {
      const dir      = (pos.direction || '').toLowerCase().includes('put') ? 'put' : 'call';
      const dirLabel = dir === 'put' ? 'PUT' : 'CALL';

      const ps = priceState(pos.current_price, pos.price_age_secs);

      let livePnlHtml;
      if (ps.state === 'live') {
        const cls = pos.unrealized_pnl >= 0 ? 'positive' : 'negative';
        livePnlHtml = `
  <div class="pos-pnl-row">
    <span class="pos-pnl-label">Current P&amp;L <span class="pnl-badge live">LIVE</span></span>
    <span class="pos-pnl-value ${cls}">${fmt$(Math.round(pos.unrealized_pnl))} (${fmtPct(pos.unrealized_pnl_pct)})</span>
  </div>`;
      } else {
        livePnlHtml = `
  <div class="pos-pnl-row stale-row">
    <span class="pos-pnl-label">Current P&amp;L <span class="pnl-badge stale">${ps.label}</span></span>
    <span class="pos-pnl-value neutral">—</span>
  </div>`;
      }

      const peakPnl  = pos.peak_pnl;
      const peakPct  = pos.peak_pnl_pct;
      const peakCls  = peakPnl == null ? 'neutral' : (peakPnl >= 0 ? 'positive' : 'negative');
      const peakPnlHtml = `
  <div class="pos-pnl-row peak-row">
    <span class="pos-pnl-label">Peak P&amp;L <span class="pnl-badge peak">PEAK</span></span>
    <span class="pos-pnl-value ${peakCls}">${peakPnl != null ? fmt$(Math.round(peakPnl)) + ' (' + fmtPct(peakPct) + ')' : '—'}</span>
  </div>`;

      const trailArmed = pos.trail_armed;
      const isClosingPending = pos.state === 'closing_pending';

      // GEX regime-sign dot (display-only context, D5) — Elite/admin only: /api/positions
      // strips gex_state below Elite, so the dot is omitted when the field is absent
      // (plus the tier check). Same value/weight as
      // the Universe GAMMA dot. "widening/tightening" trend + wall flags stay
      // in the pop-out; this dot is the ONLY GEX element on the card face.
      const gexDot = pos.gex_state === 'Expansion' ? '🟢'
                   : pos.gex_state === 'Compression' ? '🔵' : '⚪';
      const GEX_TITLE = { Expansion: 'neg-γ (dealers amplify)', Compression: 'pos-γ (dealers dampen)' };
      const gexDotTitle = `GEX regime: ${GEX_TITLE[pos.gex_state] || 'n/a'}`;

      // 10m cloud-state edge stripe (display-only). Follows the pos-gex-dot CODE
      // pattern but renders as a 4px left edge on .pos-card. Unknown/NONE ->
      // no class, no stripe. The stripe is colour-only, so the state is also
      // surfaced as the card's title (accessibility). Never dims the P&L.
      const cloudClass = {
        RIDING:  'pos-cloud-riding',
        HOLDING: 'pos-cloud-holding',
        IN_BAND: 'pos-cloud-inband',
        LOST:    'pos-cloud-lost',
      }[pos.cloud_state] || '';
      const cloudStale = !!cloudClass && pos.cloud_fresh === false;
      // HOLDING is phrased per the position's direction (above for calls, below
      // for puts) rather than printing "above/below".
      let cloudTitle = {
        RIDING:  'Riding the 5/12 cloud, 8/9 aligned',
        HOLDING: dir === 'put'
          ? 'Holding below the 5/12, no thrust'
          : 'Holding above the 5/12, no thrust',
        IN_BAND: 'Inside the 5/12 band, no read',
        LOST:    'Lost the 5/12 against the position',
      }[pos.cloud_state] || '';
      if (cloudTitle && cloudStale) cloudTitle += ' (as of last cycle)';
      const cloudCls       = cloudClass ? ` ${cloudClass}${cloudStale ? ' pos-cloud-stale' : ''}` : '';
      const cloudTitleAttr = cloudTitle ? ` title="${cloudTitle}"` : '';

      return `
<div class="pos-card${isClosingPending ? ' closing-pending' : ''}${cloudCls}" data-pos-id="${pos.position_id || ''}"${cloudTitleAttr}>
  <div class="pos-card-top">
    ${(isElite || isAdmin) && pos.gex_state !== undefined ? `<span class="pos-gex-dot" title="${gexDotTitle}">${gexDot}</span>` : ''}
    <span class="pos-ticker">${pos.ticker || '?'}</span>
    <span class="pos-direction ${dir}">${dirLabel}</span>
    ${_bracketBadgeHtml(pos)}
  </div>
  ${isClosingPending && !(window.FastExit && window.FastExit.isExiting(pos.position_id)) ? '<div class="pos-closing-pending-banner">Close pending — order placed, fill unconfirmed. GTC stop active.</div>' : ''}
  <div class="pos-contract">
    $${pos.strike} · ${pos.expiry || ''} · ${pos.contracts_open}x · entry ${fmtPrice(pos.entry_price)}${pos.lots > 1 ? ` · <span class="pos-lot" title="Scale-in: lot ${pos.lot} of ${pos.lots} on this contract — its own bracket; Exit here closes this lot only">lot ${pos.lot}/${pos.lots}</span>` : ''}
  </div>
  ${isAdmin && window.FastExit ? window.FastExit.cardSlotHtml(pos) : ''}
  ${livePnlHtml}
  ${peakPnlHtml}
  <div class="pos-trail-row">
    <span class="trail-badge ${trailArmed ? 'armed' : 'waiting'}">
      ${trailArmed ? '⬆ Trail Armed' : '⭕ Awaiting Arm'}
    </span>
    ${pos.trail_stop_price ? '<span>stop ' + fmtPrice(pos.trail_stop_price) + '</span>' : ''}
  </div>
  <div class="pos-levels">
    <div class="pos-level-item">
      <span class="pos-level-label">Peak opt</span>
      <span class="pos-level-value">${fmtPrice(pos.peak_price)}</span>
    </div>
    <div class="pos-level-item">
      <span class="pos-level-label">Opened</span>
      <span class="pos-level-value">${fmtRelTime(pos.opened_at)}</span>
    </div>
  </div>
  ${isAdmin ? '<button class="pos-gex-btn" title="GEX terrain + option projection">GEX ▸</button>' : ''}
  ${(isAdmin || isElite) ? '<button type="button" class="pos-proj-btn" aria-label="Open projection grid for this position">Project</button>' : ''}
  ${_renderOrdersForPosition(pos.position_id)}
</div>`;
    }).join('');

    body.insertAdjacentHTML('beforeend', _renderOrphanSection());
    _wireOrderHandlers(body);
    if (window.FastExit) window.FastExit.refresh();

    // Re-attach the preserved console — same node, no DOM destruction, no state loss.
    if (openConsoleId) {
      const card = body.querySelector(`.pos-card[data-pos-id="${openConsoleId}"]`);
      const pos  = currentPositions.find(p => p.position_id === openConsoleId);
      if (card && pos) {
        if (savedConsole) {
          // Hot path: reattach the preserved node. Event listeners survived with the node —
          // do NOT re-run wireConsoleButtons (every handler would be double-bound).
          card.appendChild(savedConsole);
          updateConsoleLiveFields(savedConsole, pos);
        } else {
          // Cold path: no saved node (position was re-opened from scratch). Build fresh.
          card.insertAdjacentHTML('beforeend', buildConsoleHtml(pos));
          wireConsoleButtons(card, pos);
          // Restart the resting poll — the interval may have died with the old node.
          _restingOpenSym = pos.option_symbol || null;
          if (_restingOpenSym && !_restingInterval) {
            const consoleEl = card.querySelector('.pos-console');
            fetchRestingOrders(_restingOpenSym, consoleEl);
            _restingInterval = setInterval(() => {
              const c = document.querySelector(`.pos-card[data-pos-id="${openConsoleId}"] .pos-console`);
              if (c) fetchRestingOrders(_restingOpenSym, c);
              else { clearInterval(_restingInterval); _restingInterval = null; }
            }, 30000);
          }
        }
        card.classList.add('expanded');
      } else {
        // Position gone — let the detached savedConsole be GC'd.
        openConsoleId = null;
        clearInterval(_restingInterval);
        _restingInterval = null;
        _restingOpenSym  = null;
        _t2State         = null;
      }
    }
  }

  async function loadPositions() {
    try {
      const data = await apiFetch('/api/positions');
      renderPositions(data.positions || []);
    } catch (_) {}
  }

  // Layers that have orders resting at the broker.
  const _BROKER_LAYERS = new Set(['oco_bracket', 'tp_only', 'stop_only']);

  // Updates the realised-today P&L span in the POSITIONS summary header.
  // Called from loadRegime() when the regime poll returns fresh P&L data.
  function _updateSummaryPnl() {
    const el = document.getElementById('posSummaryPnl');
    if (!el) return;
    const { state, value } = _pnlToday;
    el.className = 'pos-summary-pnl';
    if (state === 'error' || state === 'empty' || value == null) {
      el.textContent = '—';
      el.removeAttribute('data-state');
      return;
    }
    el.textContent = fmtPnl$(value);
    if (state === 'stale') {
      el.setAttribute('data-state', 'stale');
    } else if (value > 0) {
      el.setAttribute('data-state', 'pos');
    } else if (value < 0) {
      el.setAttribute('data-state', 'neg');
    } else {
      el.setAttribute('data-state', 'flat');
    }
  }

  // Returns the HTML string for the POSITIONS summary header.
  // Inlined into body.innerHTML by renderPositions() so it lives inside #positionsBody
  // and hides for free whenever that element is hidden (History/Order tab active).
  function _renderSummaryHdHtml(positions) {
    const open = positions.filter(p => p.state === 'open' || p.state === 'closing_pending');
    const n    = open.length;

    let costHtml  = '';
    let nakedHtml = '';
    let sellAllHtml = '';

    if (n > 0) {
      const tc = open.reduce((s, p) => s + (p.total_cost || 0), 0);
      const costStr = tc > 0 ? fmtPrice(tc) : '—';
      costHtml = '<span class="pos-summary-sep">·</span>' +
                 '<span class="pos-summary-stat">' + costStr + '</span>';

      const nakedCount = open.filter(p => !_BROKER_LAYERS.has(p.exit_layer || 'default')).length;
      if (nakedCount > 0) {
        nakedHtml = '<span class="pos-summary-naked">⚠ ' + nakedCount + ' bot-held only</span>';
      }

      sellAllHtml = '<button id="sellAllBtn" class="rs-sell-all-btn">SELL ALL</button>';
    }

    const { state, value } = _pnlToday;
    let pnlText = '—';
    let pnlAttr = '';
    if (state !== 'error' && state !== 'empty' && value != null) {
      pnlText = fmtPnl$(value);
      if (state === 'stale')  pnlAttr = ' data-state="stale"';
      else if (value > 0)     pnlAttr = ' data-state="pos"';
      else if (value < 0)     pnlAttr = ' data-state="neg"';
      else                    pnlAttr = ' data-state="flat"';
    }

    return '<div class="pos-summary-hd">' +
      '<div class="pos-summary-stats">' +
        '<span class="pos-summary-count">' + n + ' open</span>' +
        costHtml +
        '<span class="pos-summary-sep">·</span>' +
        '<span class="pos-summary-pnl-label">Realised today</span>' +
        '<span id="posSummaryPnl" class="pos-summary-pnl"' + pnlAttr + '>' + pnlText + '</span>' +
        nakedHtml +
      '</div>' +
      sellAllHtml +
    '</div>';
  }

  // ── Signals ────────────────────────────────────────────────────────────────
  // Shows an engine-down banner when market is open but no recent signal has fired.

  function _marketMinutesOpen() {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday:  'short',
      hour:     '2-digit',
      minute:   '2-digit',
      hour12:   false,
    });
    const parts = Object.fromEntries(
      fmt.formatToParts(new Date()).map(p => [p.type, p.value])
    );
    if (['Sat', 'Sun'].includes(parts.weekday)) return 0;
    const hour  = parseInt(parts.hour,   10) % 24;
    const min   = parseInt(parts.minute, 10);
    const total = hour * 60 + min;
    if (total < 570 || total >= 960) return 0;
    return total - 570;
  }

  // ── Regime bar ────────────────────────────────────────────────────────────

  function _rcSetCell(cellId, valueEl, state, html, extraClass) {
    const cell = document.getElementById(cellId);
    const val  = document.getElementById(valueEl);
    if (!cell || !val) return;
    // Remove stale/error modifiers, re-apply as needed
    cell.classList.remove('rc-stale', 'rc-error');
    if (state === 'stale') cell.classList.add('rc-stale');
    if (state === 'error') cell.classList.add('rc-error');
    val.className = 'cmd-rc-value' + (extraClass ? ' ' + extraClass : '');
    val.innerHTML = html;
  }

  async function loadRegime() {
    try {
      const d = await apiFetch('/api/regime');

      // ── Directive ────────────────────────────────────────────────
      const dir   = d.directive || {};
      const dirV  = dir.value || 'STAY_CASH';
      const dirCls = dirV === 'TRADE_CALLS' ? 'cmd-rc-calls'
                   : dirV === 'TRADE_PUTS'  ? 'cmd-rc-puts'
                   : 'cmd-rc-cash';
      const dirLabel = dirV === 'TRADE_CALLS' ? 'TRADE CALLS'
                     : dirV === 'TRADE_PUTS'  ? 'TRADE PUTS'
                     : 'STAY CASH';
      const dirHtml = dir.state === 'empty' ? '— awaiting —'
                    : dir.state === 'error' ? '—'
                    : dirLabel;
      _rcSetCell('rcCellDirective', 'rcDirective', dir.state,
                 dirHtml, dir.state === 'empty' || dir.state === 'error' ? '' : dirCls);

      // ── Regime ───────────────────────────────────────────────────
      const reg  = d.regime || {};
      const regV = reg.value || {};
      const regHtml = reg.state === 'empty' || reg.state === 'error' ? '—'
                    : (regV.label || '—').toUpperCase()
                      + (regV.weight != null ? ` <span class="cmd-rc-sub">${regV.weight.toFixed(2)}×</span>` : '');
      _rcSetCell('rcCellRegime', 'rcRegime', reg.state, regHtml, '');

      // ── Opening move ─────────────────────────────────────────────
      const op  = d.opening || {};
      const opHtml = op.state === 'empty' ? 'posts at 9:50 ET'
                   : op.state === 'error' ? '—'
                   : (op.value || '—');
      _rcSetCell('rcCellOpening', 'rcOpening', op.state, opHtml, '');

      // ── VIX ──────────────────────────────────────────────────────
      const vx  = d.vix || {};
      const vxV = vx.value || {};
      let vixHtml = '—';
      if (vx.state !== 'empty' && vx.state !== 'error' && vxV.level != null) {
        const arrowCls = vxV.trend === 'up' ? 'up' : vxV.trend === 'down' ? 'down' : '';
        const arrowCh  = vxV.trend === 'up' ? '▲' : vxV.trend === 'down' ? '▼' : '—';
        vixHtml = `<span class="cmd-rc-with-arrow">${vxV.level.toFixed(1)}<span class="cmd-rc-arrow ${arrowCls}">${arrowCh}</span></span>`;
      }
      _rcSetCell('rcCellVix', 'rcVix', vx.state, vixHtml, '');

      // ── Breadth ──────────────────────────────────────────────────
      const br  = d.breadth || {};
      const brV = br.value || {};
      let breadthHtml = '—';
      if (br.state !== 'empty' && br.state !== 'error' && brV.pct_adv != null) {
        const pct     = brV.pct_adv;
        const fillCls = pct >= 55 ? 'bull' : pct <= 45 ? 'bear' : '';
        breadthHtml   = `<div class="cmd-rc-breadth-wrap">`
          + `<span>${pct}% adv</span>`
          + `<div class="cmd-breadth-bar-track"><div class="cmd-breadth-bar-fill ${fillCls}" style="width:${pct}%"></div></div>`
          + `</div>`;
      } else if (br.state === 'empty') {
        breadthHtml = '— awaiting —';
      }
      _rcSetCell('rcCellBreadth', 'rcBreadth', br.state, breadthHtml, '');

      // ── Today P/L ────────────────────────────────────────────────
      const pl  = d.pnl_today || {};
      const plHtml = pl.state === 'error' ? '—'
                   : pl.state === 'empty' ? '— awaiting —'
                   : fmtPnl$(pl.value);
      const plColor = pl.value == null ? '' : pl.value >= 0 ? 'cmd-rc-calls' : 'cmd-rc-puts';
      _rcSetCell('rcCellPnl', 'rcPnl', pl.state, plHtml, plColor);
      _pnlToday = { state: pl.state, value: pl.value ?? null };
      _updateSummaryPnl();

      // ── Risk Left ────────────────────────────────────────────────
      const rl  = d.risk_left || {};
      lastRiskLeft = rl.value != null ? rl.value : null;
      const rlHtml = rl.state === 'error' ? '—'
                   : rl.state === 'empty' ? '—'
                   : '$' + (rl.value || 0).toFixed(0);
      const rlColor = rl.value != null && rl.value < 50 ? 'cmd-rc-puts' : '';
      _rcSetCell('rcCellRisk', 'rcRisk', rl.state, rlHtml, rlColor);

      // Health dot is driven by /api/panel-health (loadPanelHealth), not regime cells.

    } catch (_) {
      // Silently fail — don't disrupt the rest of the dashboard
    }

    // Piggyback index proximity on the same 60s cadence — no second timer.
    loadIndexLevels();
  }

  // ── Header market cells (SPY / QQQ / VIX) — all subscribers, display only ──────
  // Slow context (series, clouds, MTF/GEX levels) on the regime cadence; live prices
  // arrive over the ws as {type:"header_tick"} (see js/header-cells.js).

  async function loadIndexLevels() {
    const strip  = document.getElementById('idxStrip');
    const pnlCell = document.getElementById('rcCellPnl');
    if (!strip || !window.HeaderCells) return;
    // SPY / QQQ cell click → Cockpit + focus, exactly like the symbol box + Go. Full-chart
    // mode (F / Shift+F) is left as is, so the new ticker loads into the full chart.
    if (!window.HeaderCells.onSelect) {
      window.HeaderCells.onSelect = sym => { _enterCockpitMode(); focusOn(sym); };
    }

    try {
      const data = await apiFetch('/api/header-cells');
      // Show strip and hand the flex-grow role to it.
      strip.style.display = 'flex';
      if (pnlCell) pnlCell.classList.remove('cmd-rc-grow');
      window.HeaderCells.setData(data);
    } catch (err) {
      if (err.status === 403) {
        // No subscription: hide strip, restore flex-grow to P/L cell.
        strip.style.display = 'none';
        if (pnlCell) pnlCell.classList.add('cmd-rc-grow');
      } else {
        console.error('loadIndexLevels:', err);
      }
    }
  }

  // ── Signals ───────────────────────────────────────────────────────────────

  async function loadSignals() {
    const body = document.getElementById('signalsBody');
    const meta = document.getElementById('signalsMeta');
    try {
      const data      = await apiFetch('/api/signals');
      const sigs      = data.signals       || [];
      cockpitSigsCache = sigs;
      const lastSigTs = data.last_signal_ts || 0;
      const isStale   = !!data.stale;

      // Build signalTickersToday: ticker -> most recent fire_time on today's ET date
      const todayET = _etDateStr();
      const _sigMap = {};
      sigs.forEach(s => {
        if (!s.ticker || !s.fire_time) return;
        const f = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
        const [sm, sd, sy] = f.format(new Date(s.fire_time * 1000)).split('/');
        if (`${sy}-${sm}-${sd}` !== todayET) return;
        if (!_sigMap[s.ticker] || s.fire_time > _sigMap[s.ticker]) _sigMap[s.ticker] = s.fire_time;
      });
      signalTickersToday = _sigMap;

      const nowSecs    = Date.now() / 1000;
      const sigAgeMins = lastSigTs > 0 ? (nowSecs - lastSigTs) / 60 : null;

      const ageLabel = lastSigTs > 0 ? ' · last ' + fmtRelTime(lastSigTs) : '';
      meta.textContent = sigs.length + ' signals' + ageLabel;

      const minsOpen = _marketMinutesOpen();
      let bannerHtml = '';
      if (isStale) {
        bannerHtml = `<div class="sig-engine-banner stale">` +
          `⚠ Signal data may be stale — showing last known state · last signal ${fmtRelTime(lastSigTs)}</div>`;
      } else if (minsOpen > 30 && sigAgeMins != null && sigAgeMins > 30) {
        bannerHtml = `<div class="sig-engine-banner alarm">` +
          `⚠ Engine may be offline · last signal ${fmtRelTime(lastSigTs)}</div>`;
      } else if (minsOpen === 0 && sigAgeMins != null && sigAgeMins > 30) {
        bannerHtml = `<div class="sig-engine-banner closed">` +
          `Market closed · last signal ${fmtRelTime(lastSigTs)}</div>`;
      }

      let cardsHtml;
      if (!sigs.length) {
        cardsHtml = '<div class="dash-empty">No signals in the last 30 min</div>';
      } else {
        cardsHtml = sigs.map(s => {
          const tier      = (s.conviction_tier || s.cf_tier || '').toUpperCase();
          const dirStr    = (s.direction || 'bullish').toLowerCase().includes('bear') ? '🔴' : '🟢';
          const starHtml  = s.prime_star ? ' <span class="sig-star">★</span>' : '';
          const score     = s.conviction_score || 0;
          const scorePct  = Math.min(100, score * 10);
          const setupStr  = _srSetupHtml(s.setup_type, s.direction, 'sig-setup');
          // Saty ATR badge — fire-time snapshot; updated live by _updateSatyBadges()
          const satyCall  = s.saty_call_trigger != null ? String(s.saty_call_trigger) : '';
          const satyPut   = s.saty_put_trigger  != null ? String(s.saty_put_trigger)  : '';
          const satySt    = s.saty_cross_state  || '';
          let satyHtml = '';
          if (satyCall) {
            const scls  = satySt === 'above_call' ? 'above-call' : satySt === 'below_put' ? 'below-put' : 'neutral';
            const stxt  = satySt === 'above_call' ? '▲' : satySt === 'below_put' ? '▼' : '—';
            const stitle = `Saty ATR (at fire-time): call $${parseFloat(satyCall).toFixed(2)} / put $${parseFloat(satyPut).toFixed(2)}`;
            satyHtml = `<span class="sig-saty ${scls}" title="${stitle}">${stxt}</span>`;
          }
          // Watched tag — ticker was on today's watchlist board
          const watchedHtml = watchlistDataCache.some(r => r.ticker === s.ticker)
            ? ' <span class="sig-watched">👁 WL</span>' : '';
          // Earnings: Batch 1b moved this card to the live EARNINGS badge (/api/signal-context,
          // painted into the theme line below). The fire-time label stays on the Signals drawer.
          // Tooltip data — win_probability, confidence, atr_label, setup_lines, gex_line
          const _tipObj = { wp: s.win_probability, conf: s.confidence, atr: s.atr_label,
                            lines: s.setup_lines || [], gex: s.gex_line || null };
          const tipAttr = `data-tip='${JSON.stringify(_tipObj).replace(/'/g, "&#39;")}'`;
          return `
<div class="sig-card ${s.actionable ? '' : 'stale'}" data-ticker="${s.ticker || ''}" data-setup="${_esc(s.setup_type || '')}" ${tipAttr}${satyCall ? ` data-saty-call="${satyCall}" data-saty-put="${satyPut}"` : ''}>
  <div class="sig-card-top">
    <span class="sig-ticker">${dirStr} ${s.ticker || '?'}${starHtml}${satyHtml}${watchedHtml}</span>
    <span class="sig-tier ${tier}">${tier || '—'}</span>
  </div>
  ${_srCtxPh(s.ticker)}
  <div class="sig-score-row">
    <div class="sig-score-bar-wrap"><div class="sig-score-bar" style="width:${scorePct}%"></div></div>
    <span class="sig-score-val">${score}</span>
    ${setupStr}
  </div>
  <div class="sig-meta">
    <span>${s.recommended_strike ? '$' + s.recommended_strike + ' strike' : '—'}</span>
    <span>${s.dte != null ? s.dte + 'DTE' : ''}</span>
    <span>${s.ask ? 'ask $' + parseFloat(s.ask).toFixed(2) : ''}</span>
    <span class="sig-time">${fmtRelTime(s.fire_time)}</span>
  </div>
  <div class="sig-read">${_srFreshPh(s.ticker, s.direction, s.fire_px)}${_srTapePh(s.direction)}${_csPh(s.ticker)}${_srAtruPh(s.ticker)}</div>
</div>`;
        }).join('');
      }

      body.innerHTML = bannerHtml + cardsHtml;
      _paintReadability(body);
      _csLoadSoon();
      // Seed live Saty badges from watchlist cache immediately after render
      _updateSatyBadges();
    } catch (err) {
      meta.textContent = 'error';
      body.innerHTML   = '<div class="dash-placeholder">Could not load signals</div>';
    }
  }

  // ── Watchlist ──────────────────────────────────────────────────────────────

  // Relative age like "12m" / "2h" from an ISO-Z timestamp.
  function _newsAgeStr(iso) {
    const t = Date.parse(iso);
    if (isNaN(t)) return '';
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    return m < 60 ? m + 'm' : Math.floor(m / 60) + 'h';
  }

  // Recent ticker-channel news, keyed by universe ticker (most recent wins).
  // Market-channel items are intentionally NOT surfaced per-row here.
  async function loadNews() {
    try {
      const data = await apiFetch('/api/news');
      const map = {};
      (data.ticker || []).forEach(it => {
        (it.universe_tickers || []).forEach(tk => {
          const prev = map[tk];
          if (!prev || (it.created_at || '') > (prev.created_at || '')) {
            map[tk] = { headline: it.headline, source: it.source, created_at: it.created_at };
          }
        });
      });
      newsTickerMap = map;
    } catch (e) {
      // Keep last-good map on a transient failure — the marker just ages out.
    }
  }

  async function loadWatchlist() {
    const body = document.getElementById('watchlistBody');
    const meta = document.getElementById('watchlistMeta');
    try {
      const data = await apiFetch('/api/watchlist');
      if (!data.available) {
        meta.textContent   = 'pending';
        body.innerHTML     = '<div class="dash-placeholder">Board posts at 9:50 ET</div>';
        watchlistDataCache = [];
        return;
      }

      const rows         = data.rows || [];
      watchlistDataCache = rows;
      const dateShort    = data.date ? data.date.slice(5) : '';
      meta.textContent   = rows.length + ' · ' + dateShort;

      // Fired summary line — above the list, shows fired count and tickers
      const firedMetaEl = document.getElementById('watchlistFiredMeta');
      const firedRows   = rows.filter(r => r.arm_state === 'fired')
                              // fire_time is "HH:MM" (zero-padded); string sort is valid within one session
                              .sort((a, b) => (b.fire_time || '').localeCompare(a.fire_time || ''));
      if (firedMetaEl) {
        if (firedRows.length) {
          firedMetaEl.textContent = firedRows.length + ' of ' + rows.length + ' fired';
          firedMetaEl.hidden = false;
        } else {
          firedMetaEl.hidden = true;
        }
      }

      // Display order: fired rows first (most-recent fire first), then remaining rows in rank order
      const sortedRows  = [...firedRows, ...rows.filter(r => r.arm_state !== 'fired')];

      if (!rows.length) {
        body.innerHTML = '<div class="dash-empty">No watchlist entries</div>';
        return;
      }

      body.innerHTML = sortedRows.map(r => {
        const isLong   = !_isShortSetup(r.direction);
        const dirClass = isLong ? 'bull' : 'bear';
        const dirArrow = isLong ? '▲' : '▼';
        const dirLabel = isLong ? 'CALL' : 'PUT';

        // Zone state badge
        const zoneKey   = r.arm_state || 'armed';
        const zoneLabel = { armed: 'armed', at_risk: 'at risk', fired: 'fired', invalidated: 'invalid', deactivated: 'inactive' }[zoneKey] || zoneKey;
        const zoneCls   = 'wl-zone wl-zone-' + zoneKey.replace('_', '-');

        // Signal marker — distinct from FIRED zone badge: shows when a posted signal exists for this ticker today
        const sigFireTs = signalTickersToday[r.ticker];
        const signalMarkerHtml = sigFireTs
          ? `<span class="wl-signal-marker">⚡ ${_fmtClockET(sigFireTs)}</span>` : '';

        // Direction-conflict badge — distinct from terminal INVALIDATED; display-only
        let conflictBadgeHtml = '';
        if (r.direction_conflict_confirmed) {
          conflictBadgeHtml = '<span class="wl-conflict wl-conflict--confirmed">⚠⚠ px break</span>';
        } else if (r.direction_conflict) {
          conflictBadgeHtml = '<span class="wl-conflict wl-conflict--tentative">⚠ px break</span>';
        }

        // ATR reachability pill — WATCHING rows only, live-computed against current_price
        let reachPillHtml = '';
        const isWatching = (zoneKey === 'armed' || zoneKey === 'at_risk');
        if (isWatching && r.daily_atr > 0 && r.current_price > 0 && r.trigger > 0) {
          const atrDist = (r.trigger - r.current_price) / r.daily_atr;
          if (atrDist > 0) {
            const reachCls = atrDist <= 0.3 ? 'reach-green' : atrDist <= 0.5 ? 'reach-amber' : 'reach-red';
            reachPillHtml = `<span class="reach-pill ${reachCls}">${atrDist.toFixed(2)} ATR</span>`;
          }
        }

        // Level gauge: for calls → low=vs, high=trigger; for puts → low=trigger, high=vs
        const low  = isLong ? (r.vs || 0) : (r.trigger || 0);
        const high = isLong ? (r.trigger || 0) : (r.vs || 0);
        const cur  = r.current_price || 0;
        let gaugeHtml = '';
        if (low && high && high > low) {
          const pct     = Math.min(100, Math.max(0, ((cur - low) / (high - low)) * 100));
          const marker  = cur > 0 ? `<div class="wl-gauge-marker" style="left:${pct.toFixed(1)}%"></div>` : '';
          gaugeHtml = `
  <div class="wl-gauge">
    <span class="wl-gauge-label">${fmtPrice(low)}</span>
    <div class="wl-gauge-track ${dirClass}">
      <div class="wl-gauge-fill" style="width:${cur > 0 ? pct.toFixed(1) : 0}%"></div>
      ${marker}
    </div>
    <span class="wl-gauge-label">${fmtPrice(high)}</span>
  </div>`;
        }

        // Watchlist row tooltip — trigger/vs, daily_atr, remaining_atr, next_res/sup, gex_line
        const _wlTip = { trigger: r.trigger, vs: r.vs, daily_atr: r.daily_atr,
                         rem_atr: r.remaining_atr, res: r.next_res_level,
                         sup: r.next_sup_level, gex: r.gex_line || null };
        const wlTipAttr = `data-tip='${JSON.stringify(_wlTip).replace(/'/g, "&#39;")}'`;
        // Earnings proximity flag — persists all day; hard prominent, soft muted
        const wlEarnHtml = r.earnings_label
          ? `<span class="wl-earn earn-${r.earnings_band || 'soft'}" title="${r.earnings_label}">${r.earnings_label}</span>` : '';
        // Recent news marker + age (ticker channel, display window). Ages out on its own.
        const _wn = newsTickerMap[r.ticker];
        const wlNewsHtml = _wn
          ? `<span class="wl-news" title="${((_wn.headline || '') + ' · ' + (_wn.source || '')).replace(/"/g, '&quot;')}">📰 ${_newsAgeStr(_wn.created_at)}</span>` : '';
        return `
<div class="wl-row${r.ticker && r.ticker === focusedTicker ? ' wl-focused' : ''}" data-ticker="${r.ticker || ''}" ${wlTipAttr}>
  <div class="wl-row-header">
    <span class="wl-ticker">${r.ticker || '?'}</span>
    <span class="wl-dir ${dirClass}">${dirArrow} ${dirLabel}</span>
    <span class="${zoneCls}">${zoneLabel}</span>${conflictBadgeHtml}${reachPillHtml}${signalMarkerHtml}${wlEarnHtml}${wlNewsHtml}
  </div>
  <div class="wl-read">${_csPh(r.ticker)}${_srTapePh(r.direction)}</div>${gaugeHtml}
</div>`;
      }).join('');

      _paintReadability(body);
      _csLoadSoon();
      // If we already have a ticker focused, refresh its levels and header price.
      if (focusedTicker) { renderLevels(focusedTicker); _refreshFocusedPriceStrip(); }
      // Update Saty badges on signal cards using fresh live prices
      _updateSatyBadges();
      // Signals tab forming strip reads watchlistDataCache — keep it on the 10 s cadence.
      if (signalsMode) _renderSignalsForming();

    } catch (err) {
      meta.textContent = 'error';
      body.innerHTML   = '<div class="dash-placeholder">Could not load watchlist</div>';
    }
  }

  // ── Saty ATR live badge updater ────────────────────────────────────────────
  // Runs after each watchlist load (10s tick). For each signal card that has
  // data-saty-call/put attributes, looks up the current price from the watchlist
  // cache and recomputes the ▲/▼/— badge in-place without re-rendering the card.
  function _updateSatyBadges() {
    document.querySelectorAll('.sig-card[data-saty-call]').forEach(card => {
      const ticker   = card.dataset.ticker;
      const callTrig = parseFloat(card.dataset.satyCall) || 0;
      const putTrig  = parseFloat(card.dataset.satyPut)  || 0;
      if (!callTrig || !putTrig || !ticker) return;

      const wlRow     = (watchlistDataCache || []).find(r => r.ticker === ticker);
      const livePrice = wlRow && wlRow.current_price ? parseFloat(wlRow.current_price) : 0;
      if (!livePrice) return;

      const badge = card.querySelector('.sig-saty');
      if (!badge) return;

      let cls, txt, lbl;
      if (livePrice > callTrig) {
        cls = 'above-call'; txt = '▲';
        lbl = `▲ above call $${callTrig.toFixed(2)} | put $${putTrig.toFixed(2)} · live $${livePrice.toFixed(2)}`;
      } else if (livePrice < putTrig) {
        cls = 'below-put'; txt = '▼';
        lbl = `▼ below put $${putTrig.toFixed(2)} | call $${callTrig.toFixed(2)} · live $${livePrice.toFixed(2)}`;
      } else {
        cls = 'neutral'; txt = '—';
        lbl = `— neutral · call $${callTrig.toFixed(2)} / put $${putTrig.toFixed(2)} · live $${livePrice.toFixed(2)}`;
      }
      badge.className = `sig-saty ${cls}`;
      badge.textContent = txt;
      badge.title = lbl;
    });
  }

  // ── Hover / long-press tooltip ────────────────────────────────────────────
  // One global singleton <div class="ttp"> appended to <body> at init.
  // Signal cards and watchlist rows carry data-tip (JSON) set at render time.
  // Hover: show immediately on mouseenter. Touch: 400ms long-press; touchend
  // before timer fires = normal tap, click propagates. After timer fires,
  // touchend calls preventDefault() to block the synthetic click.

  let _tipTimer   = null;   // long-press timer
  let _tipByTouch = false;  // tooltip was opened by a long-press

  function _esc(s) {
    return String(s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function _buildSigTipHtml(d) {
    let h = '';
    if (d.wp  != null) h += `<div class="ttp-row"><span>Win prob</span><span class="ttp-val">${(d.wp * 100).toFixed(0)}%</span></div>`;
    if (d.conf != null) h += `<div class="ttp-row"><span>Confidence</span><span class="ttp-val">${(d.conf * 100).toFixed(0)}%</span></div>`;
    if (d.atr)          h += `<div class="ttp-row"><span>ATR state</span><span class="ttp-val">${_esc(d.atr)}</span></div>`;
    if (d.lines && d.lines.length) {
      h += `<div class="ttp-setup">${d.lines.map(l => `<span class="ttp-setup-line">${_esc(l)}</span>`).join('')}</div>`;
    }
    if (d.gex) h += `<div class="ttp-gex">${_esc(d.gex)}</div>`;
    return h;
  }

  function _buildWlTipHtml(d) {
    let h = '';
    if (d.trigger)           h += `<div class="ttp-row"><span>Trigger</span><span class="ttp-val">${fmtPrice(d.trigger)}</span></div>`;
    if (d.vs)                h += `<div class="ttp-row"><span>vs</span><span class="ttp-val">${fmtPrice(d.vs)}</span></div>`;
    if (d.daily_atr)         h += `<div class="ttp-row"><span>Daily ATR</span><span class="ttp-val">${fmtPrice(d.daily_atr)}</span></div>`;
    if (d.rem_atr != null)   h += `<div class="ttp-row"><span>Remaining ATR</span><span class="ttp-val">${fmtPrice(d.rem_atr)}</span></div>`;
    if (d.res)               h += `<div class="ttp-row"><span>Next res</span><span class="ttp-val">${fmtPrice(d.res)}</span></div>`;
    if (d.sup)               h += `<div class="ttp-row"><span>Next sup</span><span class="ttp-val">${fmtPrice(d.sup)}</span></div>`;
    if (d.gex)               h += `<div class="ttp-gex">${_esc(d.gex)}</div>`;
    return h;
  }

  function _buildFlowTipHtml(d) {
    const fmtVol = n => n == null ? '—' : n.toLocaleString();
    const fmtPrem = n => {
      if (n == null) return '—';
      if (n >= 1e9) return '$' + (n / 1e9).toFixed(2) + 'B';
      if (n >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
      // Below $1M show exact dollars — rounding $1,965 to "$2K" throws away the very
      // precision that makes a thin ticker legible as thin.
      return '$' + Math.round(n).toLocaleString();
    };
    const row = (k, v) => `<div class="ttp-row"><span>${k}</span><span class="ttp-val">${v}</span></div>`;

    // No title row: the column header already reads 7D FLOW.
    let h = '';

    // Absent is a measurement, not a gap: nothing traded above the vendor's
    // reporting floor. Say that, rather than "no data".
    if (d.s === 'absent') {
      h += `<span class="ttp-setup-line">` +
           `No &lt;7DTE contract above reporting threshold</span>`;
      return h + _flowTipFooter(d, false);
    }

    h += row('Volume',  fmtVol(d.v));
    h += row('Premium', fmtPrem(d.p));

    if (d.s === 'thin') {
      h += row('Vol/OI', d.vo != null ? d.vo.toFixed(2) : '—');
    } else {
      h += row('Vol/OI',    d.vo != null ? d.vo.toFixed(2) : '—');
      h += row('Intensity', d.i + '/100');
    }

    // Lean as a labelled direction — a bare signed float reads as precision the
    // measure does not have.
    if (d.l != null) {
      const lbl = d.l > 0.15 ? 'Bullish' : d.l < -0.15 ? 'Bearish' : 'Balanced';
      const sgn = (d.l >= 0 ? '+' : '−') + Math.abs(d.l).toFixed(2);
      h += row('Lean', `${lbl} (${sgn})`);
    }

    if (d.s === 'thin') {
      h += `<div class="ttp-setup"><span class="ttp-setup-line">` +
           `Open interest base too thin to rank</span></div>`;
    }

    return h + _flowTipFooter(d, d.l != null);
  }

  // Timestamp + method caveat. A glyph read nine minutes ago must not look live, so
  // the age is always stated and an explicitly stale payload says so.
  function _flowTipFooter(d, withCaveat) {
    let h = '';
    if (withCaveat && d.cav) {
      h += `<div class="ttp-setup"><span class="ttp-setup-line">${_esc(d.cav)}</span></div>`;
    }
    let age = '';
    if (d.age != null) {
      age = d.age < 90 ? `${Math.round(d.age)}s ago`
                       : `${Math.round(d.age / 60)}m ago`;
    } else if (d.ts) {
      age = String(d.ts).slice(11, 16) + ' ET';
    }
    if (age) h += `<div class="ttp-gex">Read ${age}${d.stale ? ' · STALE' : ''}</div>`;
    return h;
  }

  // Bound from _injectUniverseView(), not from _initTooltip(): _initTooltip runs at
  // line ~401 and #univTableWrap is not created until ~412, so binding here would
  // silently no-op. Delegated off the wrap, which survives every table rebuild.
  function _wireUniverseTooltip(wrap) {
    if (!wrap) return;

    wrap.addEventListener('mouseover', e => {
      const cell = e.target.closest('[data-tip]');
      if (!cell || !wrap.contains(cell)) return;
      try { _showTip(cell, _buildFlowTipHtml(JSON.parse(cell.dataset.tip))); } catch (_) {}
    });
    wrap.addEventListener('mouseout', e => {
      if (!e.target.closest('[data-tip]')) return;
      const to = e.relatedTarget;
      if (to && to.closest('[data-tip]') === e.target.closest('[data-tip]')) return;
      _hideTip();
    });

    // Touch long-press — there is a PWA manifest, so hover-only would make the
    // whole tooltip invisible on mobile.
    wrap.addEventListener('touchstart', e => {
      const cell = e.target.closest('[data-tip]');
      if (!cell) return;
      clearTimeout(_tipTimer);
      _tipByTouch = false;
      _tipTimer = setTimeout(() => {
        try { _showTip(cell, _buildFlowTipHtml(JSON.parse(cell.dataset.tip))); } catch (_) {}
        _tipByTouch = true;
      }, 400);
    }, { passive: true });
    wrap.addEventListener('touchmove', () => { clearTimeout(_tipTimer); _tipTimer = null; }, { passive: true });
    wrap.addEventListener('touchend', e => {
      clearTimeout(_tipTimer);
      _tipTimer = null;
      if (_tipByTouch) {
        // Swallow the synthetic click so a long-press does not also open the cockpit
        // for that ticker via the .univ-row click handler.
        e.preventDefault();
        e.stopPropagation();
        _tipByTouch = false;
      }
    }, { passive: false });
  }

  function _tipEl() { return document.getElementById('hoverTip'); }

  function _showTip(anchorEl, html) {
    const tip = _tipEl();
    if (!tip || !html) return;
    tip.innerHTML = html;
    tip.classList.add('ttp-visible');
    _positionTip(anchorEl);
  }

  function _hideTip() {
    const tip = _tipEl();
    if (tip) tip.classList.remove('ttp-visible');
    _tipByTouch = false;
    clearTimeout(_tipTimer);
    _tipTimer = null;
  }

  function _positionTip(anchorEl) {
    const tip  = _tipEl();
    if (!tip) return;
    const rect = anchorEl.getBoundingClientRect();
    const tw   = tip.offsetWidth  || 240;
    const th   = tip.offsetHeight || 80;
    let left = rect.right + 8;
    let top  = rect.top;
    if (left + tw > window.innerWidth - 8) left = rect.left - tw - 8;
    if (top  + th > window.innerHeight - 8) top  = window.innerHeight - th - 8;
    tip.style.left = Math.max(8, left) + 'px';
    tip.style.top  = Math.max(8, top)  + 'px';
  }

  function _initTooltip() {
    const tip = document.createElement('div');
    tip.id = 'hoverTip';
    tip.className = 'ttp';
    document.body.appendChild(tip);

    // Dismiss on mousedown outside the tooltip
    document.addEventListener('mousedown', e => {
      if (_tipEl() && !_tipEl().contains(e.target)) _hideTip();
    });

    // Dismiss on tap outside the tooltip
    document.addEventListener('touchstart', e => {
      if (_tipEl() && _tipEl().classList.contains('ttp-visible') && !_tipEl().contains(e.target)) {
        _hideTip();
        e.preventDefault();  // prevent the dismissal tap from also triggering the element below
      }
    }, { passive: false });

    // ── Signal card hover ──────────────────────────────────────────────
    const sigBody = document.getElementById('signalsBody');
    if (sigBody) {
      sigBody.addEventListener('mouseover', e => {
        const card = e.target.closest('.sig-card[data-tip]');
        if (!card) return;
        try { _showTip(card, _buildSigTipHtml(JSON.parse(card.dataset.tip))); } catch (_) {}
      });
      sigBody.addEventListener('mouseout', e => {
        if (!e.target.closest('.sig-card[data-tip]')) return;
        const to = e.relatedTarget;
        if (to && to.closest('.sig-card[data-tip]') === e.target.closest('.sig-card[data-tip]')) return;
        _hideTip();
      });

      // Touch long-press
      sigBody.addEventListener('touchstart', e => {
        const card = e.target.closest('.sig-card[data-tip]');
        if (!card) return;
        clearTimeout(_tipTimer);
        _tipByTouch = false;
        _tipTimer = setTimeout(() => {
          try { _showTip(card, _buildSigTipHtml(JSON.parse(card.dataset.tip))); } catch (_) {}
          _tipByTouch = true;
        }, 400);
      }, { passive: true });
      sigBody.addEventListener('touchmove',  () => { clearTimeout(_tipTimer); _tipTimer = null; }, { passive: true });
      sigBody.addEventListener('touchend', e => {
        clearTimeout(_tipTimer);
        _tipTimer = null;
        if (_tipByTouch) {
          e.preventDefault();  // block the synthetic click that would fire focusOn
          _tipByTouch = false;
        }
      }, { passive: false });
    }

    // ── Watchlist row hover ────────────────────────────────────────────
    const wlBody = document.getElementById('watchlistBody');
    if (wlBody) {
      wlBody.addEventListener('mouseover', e => {
        const row = e.target.closest('.wl-row[data-tip]');
        if (!row) return;
        try { _showTip(row, _buildWlTipHtml(JSON.parse(row.dataset.tip))); } catch (_) {}
      });
      wlBody.addEventListener('mouseout', e => {
        if (!e.target.closest('.wl-row[data-tip]')) return;
        const to = e.relatedTarget;
        if (to && to.closest('.wl-row[data-tip]') === e.target.closest('.wl-row[data-tip]')) return;
        _hideTip();
      });

      // Touch long-press
      wlBody.addEventListener('touchstart', e => {
        const row = e.target.closest('.wl-row[data-tip]');
        if (!row) return;
        clearTimeout(_tipTimer);
        _tipByTouch = false;
        _tipTimer = setTimeout(() => {
          try { _showTip(row, _buildWlTipHtml(JSON.parse(row.dataset.tip))); } catch (_) {}
          _tipByTouch = true;
        }, 400);
      }, { passive: true });
      wlBody.addEventListener('touchmove',  () => { clearTimeout(_tipTimer); _tipTimer = null; }, { passive: true });
      wlBody.addEventListener('touchend', e => {
        clearTimeout(_tipTimer);
        _tipTimer = null;
        if (_tipByTouch) {
          e.preventDefault();
          _tipByTouch = false;
        }
      }, { passive: false });
    }
  }

  // ── Center panel — chart, levels, chain ───────────────────────────────────

  function _syncBiasButtons() {
    const val     = (document.getElementById('chainBias') || {}).value;
    const callBtn = document.getElementById('chainBiasCall');
    const putBtn  = document.getElementById('chainBiasPut');
    if (!callBtn || !putBtn) return;
    callBtn.className = val === 'bullish' ? 'chain-bias-btn active-call' : 'chain-bias-btn inactive';
    putBtn.className  = val === 'bearish' ? 'chain-bias-btn active-put'  : 'chain-bias-btn inactive';
  }

  // ── Cockpit chart + center layout states ─────────────────────────────────
  // .cmd-col-center[data-layout]:
  //   browse    no strike armed            → chart ~55 %, chain compact
  //   selected  a strike armed             → chain expands, chart ~35 %
  //   position  open position on the focused ticker → chart grows, chain collapses
  //             to its header row
  // Per-panel collapse toggles override the automatic state until the next focus
  // (_centerOverride / CHART_DETAILS_LS are declared with the center-panel state above).

  function _strikeBreakeven(s, bias) {
    const k   = parseFloat(s && s.strike);
    const bid = parseFloat(s && s.bid), ask = parseFloat(s && s.ask);
    if (!(k > 0) || !(ask > 0)) return null;
    const mid = bid > 0 ? (bid + ask) / 2 : ask;
    return bias === 'bearish' ? k - mid : k + mid;
  }

  function _hasOpenPositionFor(t) {
    if (!t) return false;
    return (currentPositions || []).some(p => p && p.ticker === t &&
      (p.contracts_open == null || Number(p.contracts_open) > 0));
  }

  function _updateCenterLayout() {
    try {
      const col = document.querySelector('.cmd-col-center');
      if (!col) return;
      const state = _hasOpenPositionFor(focusedTicker) ? 'position'
        : armedContract ? 'selected' : 'browse';
      const chainCollapsed = _centerOverride.chain != null ? _centerOverride.chain : state === 'position';
      const chartCollapsed = _centerOverride.chart === true;
      col.dataset.layout = state;
      col.classList.toggle('cc-chain-collapsed', chainCollapsed);
      col.classList.toggle('cc-chart-collapsed', chartCollapsed);
      const chainBtn = document.getElementById('chainCollapseBtn');
      const chartBtn = document.getElementById('chartCollapseBtn');
      if (chainBtn) { chainBtn.setAttribute('aria-expanded', String(!chainCollapsed)); chainBtn.textContent = chainCollapsed ? '▸' : '▾'; }
      if (chartBtn) { chartBtn.setAttribute('aria-expanded', String(!chartCollapsed)); chartBtn.textContent = chartCollapsed ? '▸' : '▾'; }
    } catch (e) {
      console.warn('[chart] layout update failed:', e && e.message ? e.message : e);
    }
  }

  function setupCockpitChart() {
    try {
      if (window.CockpitChart) {
        window.CockpitChart.init({
          apiFetch,
          esc: _esc,
          onLevels: (p) => { _cockpitTrFromLevels(p); _gexFlipFromLevels(p);
                             if (p && p.ticker === focusedTicker) _setPmBadge(_computePmBreak(focusedTicker)); },
          onPaint: (step, t) => _rumPaint(step, t),
          onAtPrice: _onChartAtPrice,
          watchesEnabled: () => xwEnabled === true,
          onWatchAt: xwOnChartWatchAt,
          wsSend: (obj) => {
            if (!wsConn || wsConn.readyState !== WebSocket.OPEN) return false;
            wsConn.send(JSON.stringify(obj));
            return true;
          },
        });
        // GEX lines / pills / popover row: Elite + admin only (same gate as /api/gex)
        window.CockpitChart.setGexAccess(isAdmin || isElite);
      } else {
        console.warn('[chart] chart module not loaded');
      }
      // Protective stop / TP lines (js/chart-protect.js). Drag is admin-only server-side: the
      // GET marks legs draggable only for the admin, and preview / commit go through
      // authorize_trading.
      if (window.CockpitProtect) {
        window.CockpitProtect.init({
          apiFetch, apiPost, esc: _esc,
          onCommitted: () => { try { _pollOrders(); } catch (_) { /* polled again soon */ } },
        });
      }
      // Fast exit (js/fast-exit.js + js/exit-hold.js) — admin only; the routes refuse anyone else.
      if (window.FastExit && isAdmin) {
        window.FastExit.init({
          apiFetch, apiPost,
          toast: (m, k) => { if (window.CockpitToast) window.CockpitToast(m, k); },
          isAdmin: () => isAdmin,
          getPositions: () => currentPositions,
          getChartTicker: () => focusedTicker,
          onChange: () => {
            try { loadPositions(); _pollOrders(); } catch (_) { /* polled again soon */ }
            if (window.CockpitProtect) window.CockpitProtect.refresh();
          },
        });
        const fxs = document.getElementById('fxSettingsWrap');
        if (fxs) fxs.hidden = false;
        _wireFloorSetting();
      }
      // Position strip above the chart (js/cockpit-strip.js) + S / B / Esc (js/exit-keys.js): admin.
      if (window.CockpitStrip && isAdmin) {
        window.CockpitStrip.init({
          isAdmin: () => isAdmin,
          getPositions: () => currentPositions,
          // nearest resistance / support for the option estimates — same picks as armContract's seed
          getSR: () => {
            const c = srLevelsCache;
            const ok = c && !(c.ticker && focusedTicker && String(c.ticker).toUpperCase() !== String(focusedTicker).toUpperCase());
            const sr = ok ? { up: c.overhead_swings?.[0] ?? c.round_above ?? null, dn: c.underfoot_swings?.[0] ?? c.round_below ?? null } : null;
            if (sr && sr.up != null && sr.dn != null) return sr;
            const ch = window.CockpitChart && window.CockpitChart.nearestLevels ? window.CockpitChart.nearestLevels() : null;
            return { up: sr && sr.up != null ? sr.up : ch && ch.up, dn: sr && sr.dn != null ? sr.dn : ch && ch.dn };
          },
        });
      }
      if (window.ExitKeys && isAdmin) {
        window.ExitKeys.init({ isAdmin: () => isAdmin, cockpitVisible: () => _cockpitVisible() });
      }
      document.getElementById('chartCollapseBtn')?.addEventListener('click', () => {
        const col = document.querySelector('.cmd-col-center');
        const collapsed = !!(col && col.classList.contains('cc-chart-collapsed'));
        _centerOverride.chart = !collapsed;
        _updateCenterLayout();
      });
      document.getElementById('chainCollapseBtn')?.addEventListener('click', () => {
        const col = document.querySelector('.cmd-col-center');
        const collapsed = !!(col && col.classList.contains('cc-chain-collapsed'));
        _centerOverride.chain = !collapsed;
        _updateCenterLayout();
      });
      _setupFullChartControls();
      _setupStrikePicker();
      document.getElementById('chartPopoutBtn')?.addEventListener('click', () => {
        const url = 'chart.html' + (focusedTicker ? '?t=' + encodeURIComponent(focusedTicker) : '');
        const w = window.open(url, 'svChartPopout', 'popup=yes,width=1200,height=760');
        if (w) { try { w.focus(); } catch (_) { /* cross-window focus can be refused */ } }
        else console.warn('[chart] pop-out blocked by the browser');
      });
      if (chartBus) {
        chartBus.onmessage = (ev) => {
          const m = ev && ev.data;
          if (m && m.type === 'hello') _busPost({ type: 'focus', ticker: focusedTicker });
        };
      }
      const detBtn = document.getElementById('chartDetailsBtn');
      const det    = document.getElementById('chartDetails');
      if (detBtn && det) {
        let open = false;
        try { open = localStorage.getItem(CHART_DETAILS_LS) === '1'; } catch (_) { /* storage blocked */ }
        const apply = () => {
          det.hidden = !open;
          detBtn.setAttribute('aria-expanded', String(open));
          detBtn.textContent = open ? 'ATR / structural panel ▴' : 'ATR / structural panel ▾';
        };
        apply();
        detBtn.addEventListener('click', () => {
          open = !open;
          try { localStorage.setItem(CHART_DETAILS_LS, open ? '1' : '0'); } catch (_) { /* storage blocked */ }
          apply();
        });
      }
      _updateCenterLayout();
    } catch (e) {
      console.warn('[chart] setup failed:', e && e.message ? e.message : e);
    }
  }

  function setupCenterPanel() {
    const searchBtn   = document.getElementById('tickerSearchBtn');
    const searchInput = document.getElementById('tickerSearch');
    if (searchBtn)   searchBtn.addEventListener('click', handleSearch);
    if (searchInput) searchInput.addEventListener('keydown', e => { if (e.key === 'Enter') handleSearch(); });
    _bindSearchPrefetch(searchInput);

    // Watchlist row click → focus ticker
    document.getElementById('watchlistBody').addEventListener('click', e => {
      const row = e.target.closest('.wl-row');
      if (row && row.dataset.ticker) { _rumSrc = 'row'; focusOn(row.dataset.ticker); }
    });

    // Signal card click → focus ticker
    document.getElementById('signalsBody').addEventListener('click', e => {
      const card = e.target.closest('.sig-card');
      if (card && card.dataset.ticker) { _rumSrc = 'card'; focusOn(card.dataset.ticker, card.dataset.setup || null); }
    });

    // Hover prefetch: warm the server caches a click on this row will read.
    _bindHoverPrefetch(document.getElementById('watchlistBody'), '.wl-row[data-ticker]');
    _bindHoverPrefetch(document.getElementById('signalsBody'),   '.sig-card[data-ticker]');

    // Chain bias / expiry selector changes
    document.getElementById('chainBias').addEventListener('change', () => {
      _updateDirectionWarning();
      if (chainTicker) loadChain(chainTicker, chainCurrentPrice);
    });
    document.getElementById('chainExpiry').addEventListener('change', () => {
      if (chainTicker) loadChain(chainTicker, chainCurrentPrice);
    });

    // Bias toggle buttons — set hidden select then fire its change handler; sync visual state
    document.getElementById('chainBiasCall').addEventListener('click', () => {
      document.getElementById('chainBias').value = 'bullish';
      document.getElementById('chainBias').dispatchEvent(new Event('change'));
      _syncBiasButtons();
    });
    document.getElementById('chainBiasPut').addEventListener('click', () => {
      document.getElementById('chainBias').value = 'bearish';
      document.getElementById('chainBias').dispatchEvent(new Event('change'));
      _syncBiasButtons();
    });

    // Chain refresh button
    const chainRefreshBtn = document.getElementById('chainRefreshBtn');
    if (chainRefreshBtn) {
      chainRefreshBtn.addEventListener('click', () => {
        if (chainTicker) loadChain(chainTicker, chainCurrentPrice);
      });
    }
  }

  // ── Hover prefetch ─────────────────────────────────────────────────────────
  // Resting the pointer on a watchlist row / signal card / Signals-table row for
  // PREFETCH_HOVER_MS fires /api/levels (+ /api/chain/expirations for Elite / admin) at low
  // priority. Responses are discarded: the point is the server side — /api/levels pulls the
  // ticker's 45-day 5m history + today's 5m + daily bars into the process caches that
  // /api/bars, /api/levels and the chain's ATR context share, so the click that follows
  // finds them warm. /api/bars itself is not prefetched (it marks the ticker watched for the
  // bot's bar stream). At most one prefetch per ticker per PREFETCH_TTL_MS, two in flight.
  const PREFETCH_HOVER_MS = 150;
  const PREFETCH_TTL_MS   = 45_000;
  const _prefetchAt = new Map();      // ticker -> ms of the last prefetch
  let _prefetchTimer = null, _prefetchEl = null, _prefetchInflight = 0;

  // opts.search (search-box typing): also the live quote — kept client-side QUOTE_STASH_MS so
  // the chain need not wait for /api/quote on the click — and, Elite / admin, the first
  // expiry's /api/chain (the server keeps the raw chain 10 s, the daily ATR context longer).
  // Not limited by the hover in-flight cap: one search prefetch at a time, newest wins.
  const QUOTE_STASH_MS = 15_000;
  const _quoteStash = new Map();      // ticker -> { px, chg, at }
  let _searchPfAbort = null;
  function _prefetchTicker(t, opts) {
    const search = !!(opts && opts.search);
    if (!t || !authToken || document.hidden) return;
    t = String(t).toUpperCase();
    if (t === focusedTicker || !/^[A-Z][A-Z0-9.]{0,9}$/.test(t)) return;
    const last = _prefetchAt.get(t);
    if (last && Date.now() - last < PREFETCH_TTL_MS) return;
    if (!search && _prefetchInflight >= 2) return;
    _prefetchAt.set(t, Date.now());
    const q = encodeURIComponent(t);
    let sig;
    if (search) {
      if (_searchPfAbort) _searchPfAbort.abort();      // typed on: the previous guess is moot
      _searchPfAbort = new AbortController();
      sig = _searchPfAbort.signal;
    }
    const o = { priority: 'low', signal: sig };
    const reqs = [apiFetch('/api/levels?ticker=' + q, o)];
    // search: also the chart's own /api/bars payload (pf=1 — not marked watched / viewed)
    const bp = search && window.CockpitChart && window.CockpitChart.barsPathFor ? window.CockpitChart.barsPathFor(t) : null;
    if (bp) reqs.push(apiFetch(bp + '&pf=1', o));
    if (isElite || isAdmin) {
      const exps = apiFetch('/api/chain/expirations?ticker=' + q, o);
      reqs.push(exps);
      if (search) {
        const wl = watchlistDataCache.find(r => r.ticker === t);
        const wlPx = wl && wl.current_price ? parseFloat(wl.current_price) || 0 : 0;
        const px = wlPx ? Promise.resolve(wlPx)
          : apiFetch('/api/quote?ticker=' + q, o).then(qq => {
              const lp = qq && qq.last ? parseFloat(qq.last) || 0 : 0;
              if (lp) _quoteStash.set(t, { px: lp, chg: qq.change_pct != null ? parseFloat(qq.change_pct) : null, at: Date.now() });
              return lp;
            });
        reqs.push(Promise.all([exps, px]).then(([e, p]) => {
          const ex = e && e.expirations && e.expirations[0];
          if (!ex || !p) return null;
          const bias = wl && _isShortSetup(wl.direction) ? 'bearish' : 'bullish';
          const params = new URLSearchParams({ ticker: t, expiry: ex.date, bias, price: p, n_strikes: 30 });
          return apiFetch('/api/chain?' + params, o);
        }));
      }
    } else if (search) {
      reqs.push(apiFetch('/api/quote?ticker=' + q, o).then(qq => {
        const lp = qq && qq.last ? parseFloat(qq.last) || 0 : 0;
        if (lp) _quoteStash.set(t, { px: lp, chg: qq.change_pct != null ? parseFloat(qq.change_pct) : null, at: Date.now() });
      }));
    }
    if (!search) _prefetchInflight++;
    Promise.allSettled(reqs).finally(() => { if (!search) _prefetchInflight--; });
  }
  function _stashedQuote(t) {
    const s = _quoteStash.get(t);
    return s && Date.now() - s.at < QUOTE_STASH_MS ? s : null;
  }

  // Search box: prefetch once the typed text looks like a complete ticker — 1–5 letters
  // (+ optional .X share class) and no keystroke for SEARCH_PREFETCH_MS. Enter / Go follows.
  const SEARCH_PREFETCH_MS = 350;
  const TICKER_COMPLETE_RE = /^[A-Z]{1,5}(\.[A-Z])?$/;
  let _searchPfTimer = null;
  function _bindSearchPrefetch(input) {
    if (!input) return;
    input.addEventListener('input', () => {
      clearTimeout(_searchPfTimer);
      const v = (input.value || '').trim().toUpperCase();
      if (!TICKER_COMPLETE_RE.test(v)) return;
      _searchPfTimer = setTimeout(() => { _searchPfTimer = null; _prefetchTicker(v, { search: true }); },
        SEARCH_PREFETCH_MS);
    });
  }

  // ── Real-user timing (RUM) — admin only, display diagnostics ────────────────
  // One entry per ticker switch, ms from the select (focusOn) to: chart first paint (candles +
  // clouds drawn, chart.js onPaint 'chart'), chain first paint (strike table rendered), levels
  // drawn (onPaint 'levels'), filled = both chart and levels. Paint = the next animation
  // frame after the render call. cold / warm = the /api/bars (else /api/levels) response's
  // Server-Timing `cache` ("miss" → cold), read with a PerformanceObserver. Entries are
  // batched and POSTed to /api/rum (the server adds on-universe yes/no): at RUM_BATCH
  // entries, every RUM_FLUSH_MS, and on page hide (keepalive).
  const RUM_TIMEOUT_MS = 20_000, RUM_FLUSH_MS = 60_000, RUM_BATCH = 10, RUM_QMAX = 50;
  let _rum = null;
  let _rumSrc = null;                 // set by the caller just before focusOn (search / row / card / key)
  const _rumQ = [];
  window.__svRum = { q: _rumQ, last: null };      // read-only view for the dev harness
  const _rumNow = () => performance.now();

  function _rumStart(t) {
    const src = _rumSrc || 'other';
    _rumSrc = null;
    if (!isAdmin || !t) return;
    if (_rum) _rumEnd('superseded');
    const pfAt = _prefetchAt.get(t);
    _rum = { t, src, t0: _rumNow(), m: {}, w: null, pf: !!(pfAt && Date.now() - pfAt < 60_000),
             chainless: !(isElite || isAdmin), timer: null };
    _rum.timer = setTimeout(() => _rumEnd('timeout'), RUM_TIMEOUT_MS);
    try { performance.mark('sv-select', { detail: { t } }); } catch (_) { /* old browsers */ }
  }
  function _rumMark(step, t) {
    const r = _rum;
    if (!r || r.t !== t || r.m[step] != null) return;
    r.m[step] = Math.round(_rumNow() - r.t0);
    try { performance.mark('sv-' + step, { detail: { t } }); } catch (_) { /* old browsers */ }
    _rumCheck(r);
  }
  function _rumCheck(r) {
    if (r !== _rum) return;
    if (r.m.chart != null && r.m.levels != null && r.m.filled == null) r.m.filled = Math.max(r.m.chart, r.m.levels);
    if (r.m.filled != null && (r.m.chain != null || r.chainless)) _rumEnd(document.hidden ? 'hidden' : 'done');
  }
  // Render call made → stamp at the next frame (when it is painted). Hidden tab: rAF is
  // paused, stamp now (the entry ends 'hidden').
  function _rumPaint(step, t) {
    if (!_rum || _rum.t !== t) return;
    if (document.hidden) { _rumMark(step, t); return; }
    requestAnimationFrame(() => _rumMark(step, t));
  }
  // The chain ended without a strike table (no expirations, no price, error): don't wait for it.
  function _rumNoChain(t) { if (_rum && _rum.t === t) { _rum.chainless = true; _rumCheck(_rum); } }
  function _rumEnd(end) {
    const r = _rum;
    if (!r) return;
    _rum = null;
    clearTimeout(r.timer);
    const e = { t: r.t, w: r.w || 'unknown', src: r.src, end, pf: r.pf,
                chart: r.m.chart, chain: r.m.chain, levels: r.m.levels, filled: r.m.filled };
    window.__svRum.last = e;
    if (e.chart == null && e.chain == null && e.levels == null) return;   // switched away at once
    _rumQ.push(e);
    if (_rumQ.length > RUM_QMAX) _rumQ.splice(0, _rumQ.length - RUM_QMAX);
    if (_rumQ.length >= RUM_BATCH) _rumFlush(false);
  }
  function _rumFlush(unloading) {
    if (!_rumQ.length || !isAdmin || !authToken) return;
    const batch = _rumQ.splice(0, RUM_QMAX);
    try {
      fetch(API + '/api/rum', {
        method: 'POST', keepalive: !!unloading,
        headers: { ...authHeaders(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ v: 1, e: batch }),
      }).catch(() => { /* RUM is best-effort: drop the batch */ });
    } catch (_) { /* best-effort */ }
  }
  setInterval(() => _rumFlush(false), RUM_FLUSH_MS);
  document.addEventListener('visibilitychange', () => { if (document.hidden) _rumFlush(true); });
  window.addEventListener('pagehide', () => _rumFlush(true));
  try {
    new PerformanceObserver(list => {
      const r = _rum;
      if (!r || r.w === 'cold') return;
      const q = 'ticker=' + encodeURIComponent(r.t);
      for (const en of list.getEntries()) {
        const n = en.name || '';
        const bars = n.includes('/api/bars?') && n.includes(q + '&');
        const lvls = n.includes('/api/levels?') && (n.endsWith(q) || n.includes(q + '&'));
        if (!bars && !lvls) continue;
        const c = (en.serverTiming || []).find(x => x.name === 'cache');
        if (!c || !c.description) continue;
        // a single cold response makes the switch cold (bars and levels share one cache)
        if (c.description === 'miss') r.w = 'cold';
        else if (c.description === 'hit' && !r.w) r.w = 'warm';
      }
    }).observe({ type: 'resource', buffered: false });
  } catch (_) { /* no PerformanceObserver / serverTiming: w stays 'unknown' */ }

  function _bindHoverPrefetch(container, sel) {
    if (!container) return;
    container.addEventListener('mouseover', e => {
      const el = e.target.closest(sel);
      if (!el || !container.contains(el) || el === _prefetchEl) return;
      _prefetchEl = el;
      clearTimeout(_prefetchTimer);
      _prefetchTimer = setTimeout(() => { _prefetchTimer = null; _prefetchTicker(el.dataset.ticker); },
        PREFETCH_HOVER_MS);
    });
    container.addEventListener('mouseleave', () => {
      clearTimeout(_prefetchTimer); _prefetchTimer = null; _prefetchEl = null;
    });
  }

  function handleSearch() {
    const input  = document.getElementById('tickerSearch');
    const ticker = (input ? input.value : '').trim().toUpperCase();
    if (ticker) { clearTimeout(_searchPfTimer); _rumSrc = 'search'; focusOn(ticker); }
  }

  // setup: setup_type of the signal the user selected (signal card, Signals table / drawer);
  // null from every other entry point. The chart auto-shows Saty triggers for saty_cross.
  async function focusOn(ticker, setup) {
    if (!ticker) return;
    const t = ticker.toUpperCase();
    const sigSetup = typeof setup === 'string' && setup ? setup : null;
    if (window.CockpitChart && window.CockpitChart.setSignalSetup) window.CockpitChart.setSignalSetup(sigSetup);
    if (t !== focusedTicker) _rumStart(t); else _rumSrc = null;   // re-focus: the chart does not reload
    focusedTicker = t;
    _markWlFocused();
    // Abort the previous ticker's in-flight quote / sr_levels / analytics / GEX requests.
    if (focusAbort) focusAbort.abort();
    focusAbort = new AbortController();
    const focusSig = focusAbort.signal;

    srLevelsCache         = null;
    chainArmedCloudLevels = null;
    focusGexCache         = null;
    matrixProjCache       = null;
    payoutCurveCache = null;
    chainAtr         = null;
    chainDayRange    = null;
    chainDayOpen     = null;
    chainDayHigh     = null;
    chainDayLow      = null;

    const searchInput = document.getElementById('tickerSearch');
    if (searchInput) searchInput.value = t;

    renderLevels(t);

    // Derive live price, trigger, bias, and day change from watchlist cache
    const wlRow    = watchlistDataCache.find(r => r.ticker === t);
    _setPmBadge(_computePmBreak(t));
    const trigger  = wlRow && wlRow.trigger       ? parseFloat(wlRow.trigger)       : 0;
    const livePrice = wlRow && wlRow.current_price ? parseFloat(wlRow.current_price) : 0;
    const changePct = wlRow && wlRow.change_pct != null ? parseFloat(wlRow.change_pct) : null;
    const bias     = wlRow && _isShortSetup(wlRow.direction) ? 'bearish' : 'bullish';

    // Update price-ref strip — live stock price as headline, trigger as secondary label
    // (off-watchlist: '—' until the quote below lands, then redrawn with it).
    // Off-watchlist: a quote prefetched from the search box (≤ QUOTE_STASH_MS old) fills the
    // header and seeds the chain right away; /api/quote below still refreshes the header.
    const stash = livePrice ? null : _stashedQuote(t);
    buildPriceStrip(t, livePrice || (stash ? stash.px : 0), trigger, stash ? stash.chg : changePct);

    // Live-price fallback: off-watchlist tickers or cache missing current_price. Fetched in
    // parallel with everything else — it used to be awaited here, so the chart, chain
    // expirations and analytics all waited one Tradier round trip. Only /api/chain needs it.
    const quoteP = livePrice ? null
      : apiFetch(`/api/quote?ticker=${encodeURIComponent(t)}`, { signal: focusSig, priority: stash ? 'low' : 'high' })
          .then(q => {
            const lp = q && q.last ? (parseFloat(q.last) || 0) : 0;
            const cp = q && q.change_pct != null ? parseFloat(q.change_pct) : changePct;
            if (lp) _quoteStash.set(t, { px: lp, chg: cp, at: Date.now() });
            if (focusedTicker === t) buildPriceStrip(t, lp, trigger, cp);
            return lp || trigger;
          })
          .catch(() => trigger);   // leave livePrice=0 — chain guard will show the honest message
    const chainPrice = livePrice ? Promise.resolve(livePrice) : stash ? Promise.resolve(stash.px) : quoteP;

    // Seed bias selector from watchlist direction
    const biasEl = document.getElementById('chainBias');
    if (biasEl) biasEl.value = bias;
    _syncBiasButtons();
    _updateDirectionWarning();

    // Show chain controls (including refresh button) and load expirations
    const controls = document.getElementById('chainControls');
    if (controls) controls.style.display = 'flex';

    chainAtPrice = null;               // @ price belongs to the previous ticker (chart clears its line too)
    loadChainExpirations(t, chainPrice);
    // MTF row folded into the chart header's cloud chips (/api/levels) — /api/mtf no longer loaded here.
    _centerOverride = { chart: null, chain: null };
    if (window.CockpitChart) window.CockpitChart.setTicker(t);
    if (window.CockpitProtect) window.CockpitProtect.setTicker(t);
    _busPost({ type: 'focus', ticker: t, setup: sigSetup });
    _updateCenterLayout();
    loadAnalytics(t);
    if (drawerActive === 'news' && newsInnerTab === 'ticker') {
      loadTickerNewsIntoDrawer(t);
      updateDrawerTitle();
    }
    if (drawerActive === 'ta') {
      renderTaDrawer();
      updateDrawerTitle();
    } else if (drawerActive === 'fundamentals') {
      renderFundamentalsDrawer();
      updateDrawerTitle();
    } else if (drawerActive === 'info') {
      renderInfoDrawer();
      updateDrawerTitle();
    }
  }

  // ── MTF cloud alignment — fetches /api/mtf for the focused ticker ────────

  const _MTF_TF_IDS = {
    '10m':   { badge: 'mtfBadge10m',   cell: 'mtfCell10m'   },
    '30m':   { badge: 'mtfBadge30m',   cell: 'mtfCell30m'   },
    '1h':    { badge: 'mtfBadge1h',    cell: 'mtfCell1h'    },
    'daily': { badge: 'mtfBadgeDaily', cell: 'mtfCellDaily' },
  };

  function _setMtfCell(tf, cellData) {
    const ids     = _MTF_TF_IDS[tf];
    if (!ids) return;
    const badgeEl = document.getElementById(ids.badge);
    const cellEl  = document.getElementById(ids.cell);
    if (!badgeEl) return;

    const state = cellData && cellData.state;

    if (!cellData || state === 'error') {
      badgeEl.className   = 'cmd-mtf-badge blocked';
      badgeEl.textContent = '—';
      if (cellEl) cellEl.classList.remove('stale');
      return;
    }
    if (state === 'empty') {
      badgeEl.className   = 'cmd-mtf-badge blocked';
      badgeEl.textContent = '— awaiting —';
      if (cellEl) cellEl.classList.remove('stale');
      return;
    }

    const v    = cellData.value || {};
    const bias = v.bias || 'neutral';   // 'bull' | 'bear' | 'neutral'
    const arrow = v.arrow || '—';
    const cssClass = { bull: 'bull', bear: 'bear', neutral: 'mixed' }[bias] || 'blocked';

    badgeEl.className   = `cmd-mtf-badge ${cssClass}`;
    badgeEl.textContent = `${arrow} ${bias}`;
    if (cellEl) cellEl.classList.toggle('stale', state === 'stale');
  }

  function _resetMtfCells() {
    for (const tf of Object.keys(_MTF_TF_IDS)) {
      const ids = _MTF_TF_IDS[tf];
      const badgeEl = document.getElementById(ids.badge);
      const cellEl  = document.getElementById(ids.cell);
      if (badgeEl) { badgeEl.className = 'cmd-mtf-badge blocked'; badgeEl.textContent = '···'; }
      if (cellEl)  cellEl.classList.remove('stale');
    }
  }

  async function loadMtf(ticker) {
    _resetMtfCells();
    try {
      const data = await apiFetch(`/api/mtf?ticker=${encodeURIComponent(ticker)}`);
      if (!data || !data.timeframes) return;
      for (const [tf, cellData] of Object.entries(data.timeframes)) {
        _setMtfCell(tf, cellData);
      }
    } catch (_) {
      // Leave cells as reset (···) — silent fail, not worth surfacing
    }
  }

  function _computePmBreak(ticker) {
    const uRows = universeDataCache && universeDataCache.rows;
    const uRow  = uRows && uRows.find(r => r.ticker === ticker);
    const wlRow = watchlistDataCache.find(r => r.ticker === ticker);
    const livePrice = (wlRow && wlRow.current_price ? parseFloat(wlRow.current_price) : 0)
                   || (uRow  && uRow.price           ? parseFloat(uRow.price)           : 0);
    if (uRow && livePrice > 0 && uRow.pm_high != null && uRow.pm_low != null) {
      if (livePrice > uRow.pm_high)  return 'bull_break';
      if (livePrice < uRow.pm_low)   return 'bear_break';
      return 'chop';
    }
    if (uRow || wlRow) return (uRow && uRow.pm_break_state) || (wlRow && wlRow.pm_break_state) || null;
    return _pmBreakFromLevels(ticker);
  }

  // Off-universe / off-watchlist focused ticker: no scan or watchlist row carries a PM state,
  // so apply the same rule to the chart's /api/levels premarket high / low and price.
  function _pmBreakFromLevels(ticker) {
    const lv = cockpitTrLevels;
    if (!ticker || ticker !== focusedTicker || !lv || lv.ticker !== ticker || !Array.isArray(lv.levels)) return null;
    const px = parseFloat(lv.price);
    const hi = lv.levels.find(l => l && l.id === 'pm_high'), lo = lv.levels.find(l => l && l.id === 'pm_low');
    const h = hi ? parseFloat(hi.price) : NaN, l = lo ? parseFloat(lo.price) : NaN;
    if (!(px > 0) || !Number.isFinite(h) || !Number.isFinite(l)) return null;
    if (px > h) return 'bull_break';
    if (px < l) return 'bear_break';
    return 'chop';
  }

  function _setPmBadge(pmBreakState) {
    const badgeEl = document.getElementById('mtfBadgePm');
    if (!badgeEl) return;
    const MAP = {
      bull_break: { cls: 'bull',  text: '▲ BULL' },
      bear_break: { cls: 'bear',  text: '▼ BEAR' },
      chop:       { cls: 'mixed', text: '— CHOP' },
    };
    const entry = MAP[pmBreakState];
    if (entry) {
      badgeEl.className   = `cmd-mtf-badge ${entry.cls}`;
      badgeEl.textContent = entry.text;
    } else {
      badgeEl.className   = 'cmd-mtf-badge blocked';
      badgeEl.textContent = '—';
    }
  }

  // ── Bottom flow row — fetches /api/flow on load + every 90s ─────────────────

  function _flowStateClass(state) {
    return state === 'stale' ? 'stale' : '';
  }

  function _renderTide(cell, indexGex) {
    const bodyEl = document.getElementById('flowTideBody');
    const metaEl = document.getElementById('flowTideMeta');
    const cellEl = document.getElementById('flowCellTide');
    if (!bodyEl) return;

    const igx = indexGex || {};
    // /api/flow omits index_gex below Elite / admin — no GEX row at all then.
    const gexRow = indexGex == null ? '' : '<div class="flow-gex-row">' +
      '<span class="flow-gex-label">GEX γ</span>' +
      ['SPY', 'QQQ', 'IWM'].map(tk => {
        const st  = igx[tk] || null;
        const dot = st === 'Expansion' ? '🟢' : st === 'Compression' ? '🔵' : '⚪';
        return `<span class="univ-gex-chip">${dot} ${tk} ${st || '—'}</span>`;
      }).join('') +
      '</div>';

    if (!cell || cell.state === 'error') {
      bodyEl.innerHTML = '<span class="flow-empty">—</span>' + gexRow;
      return;
    }
    if (cell.state === 'empty') {
      bodyEl.innerHTML = '<span class="flow-empty">— awaiting market hours —</span>' + gexRow;
      return;
    }

    const v   = cell.value || {};
    const bias = (v.bias || 'neutral').toUpperCase();
    const biasCls = v.bias === 'bullish' ? 'bull' : v.bias === 'bearish' ? 'bear' : '';
    const pc  = v.pc_ratio != null ? `P/C ${v.pc_ratio}×` : '';
    const vol = v.net_volume != null ? `vol ${v.net_volume > 0 ? '+' : ''}${(v.net_volume / 1000).toFixed(0)}k` : '';

    bodyEl.innerHTML = `
      <div class="flow-tide-row">
        <span class="flow-bias ${biasCls}">${bias}</span>
        <span class="flow-tide-nums">
          <span class="bull">▲ $${v.net_call_m != null ? v.net_call_m.toFixed(1) : '—'}M</span>
          <span class="bear">▼ $${v.net_put_m  != null ? Math.abs(v.net_put_m).toFixed(1) : '—'}M</span>
          ${pc   ? `<span class="flow-pc">${pc}</span>` : ''}
          ${vol  ? `<span class="flow-vol">${vol}</span>` : ''}
        </span>
      </div>` + gexRow;
    if (metaEl) metaEl.textContent = cell.state === 'stale' ? 'stale' : 'live';
    if (cellEl) cellEl.classList.toggle('stale', cell.state === 'stale');
  }

  function _renderBaskets(cell) {
    const bodyEl = document.getElementById('flowSectorBody');
    const metaEl = document.getElementById('flowSectorMeta');
    const cellEl = document.getElementById('flowCellSector');
    if (!bodyEl) return;

    if (!cell) {
      bodyEl.innerHTML = '<span class="flow-empty">Loading baskets…</span>';
      return;
    }
    if (cell.state === 'error') {
      bodyEl.innerHTML = '<span class="flow-empty">—</span>';
      return;
    }
    if (cell.state === 'empty') {
      bodyEl.innerHTML = '<span class="flow-empty">file absent or not today\'s</span>';
      return;
    }

    const val      = cell.value || {};
    const raw      = Array.isArray(val.baskets) ? val.baskets : [];
    const timeframe = val.timeframe || '?';

    if (!raw.length) {
      bodyEl.innerHTML = '<span class="flow-empty">Loading baskets…</span>';
      return;
    }

    const sorted = [...raw].sort((a, b) => (b.rs_vs_spy ?? -Infinity) - (a.rs_vs_spy ?? -Infinity));
    _lastBaskets = sorted;
    _lastBasketsTimeframe = timeframe;

    const hasWatchlist = watchlistDataCache.length > 0;
    const armedSet = hasWatchlist
      ? new Set(watchlistDataCache.filter(r => r.arm_state === 'armed').map(r => r.ticker))
      : null;

    function rowHtml(b, idx) {
      const etfLabel = b.etf
        ? `<span class="basket-etf">${b.etf}</span>`
        : `<span class="basket-n">n=${b.total}</span>`;
      const rsVal = b.rs_vs_spy != null ? b.rs_vs_spy : null;
      const rsStr = rsVal != null ? (rsVal >= 0 ? '+' : '') + rsVal.toFixed(1) : '—';
      const rsCls = rsVal == null ? '' : rsVal > 0 ? 'bull' : rsVal < 0 ? 'bear' : '';
      const glyph = b.aligned > b.bearish ? '▲' : b.bearish > b.aligned ? '▼' : '—';
      const alignCls = b.aligned > b.bearish ? 'bull' : b.bearish > b.aligned ? 'bear' : '';
      const ac = armedSet ? (b.members || []).filter(m => armedSet.has(m.ticker)).length : null;
      const armedSpan = `<span class="basket-armed">${(ac !== null && ac > 0) ? `${ac} armed` : ''}</span>`;
      return `<div class="basket-row">
        <span class="basket-name" data-bidx="${idx}">${b.name}</span>
        ${etfLabel}
        <span class="basket-rs ${rsCls}">${rsStr}</span>
        <span class="basket-align ${alignCls}">${b.aligned}/${b.total} ${glyph}</span>
        ${armedSpan}
      </div>`;
    }

    const col1 = sorted.slice(0, 5).map((b, i) => rowHtml(b, i)).join('');
    const col2 = sorted.slice(5, 10).map((b, i) => rowHtml(b, i + 5)).join('');
    const col3 = sorted.slice(10).map((b, i) => rowHtml(b, i + 10)).join('');

    bodyEl.innerHTML = `<div class="basket-grid">
      <div class="basket-col">${col1}</div>
      <div class="basket-col">${col2}</div>
      <div class="basket-col">${col3}</div>
    </div>`;

    if (metaEl) metaEl.textContent = cell.state === 'stale' ? 'stale' : `clouds ${timeframe}`;
    if (cellEl) cellEl.classList.toggle('stale', cell.state === 'stale');
  }

  function _renderFlowGex(cell) {
    const bodyEl = document.getElementById('flowFlowBody');
    const metaEl = document.getElementById('flowFlowMeta');
    const cellEl = document.getElementById('flowCellFlow');
    if (!bodyEl) return;

    if (!cell || cell.state === 'error') {
      bodyEl.innerHTML = '<span class="flow-empty">—</span>';
      return;
    }
    if (cell.state === 'empty') {
      bodyEl.innerHTML = '<span class="flow-empty">— awaiting market hours —</span>';
      return;
    }

    const v  = cell.value || {};
    const sw = v.sweeps  || {};
    const dp = v.darkpool || {};
    const winMin = Math.round((sw.window_secs || 600) / 60);

    const sweepLine = sw.bull_count != null
      ? `<div class="flow-stat-row"><span class="flow-stat-label">Sweeps (${winMin}m)</span>
           <span class="bull">▲${sw.bull_count} $${(sw.bull_premium_m || 0).toFixed(1)}M</span>
           <span class="flow-sep">·</span>
           <span class="bear">▼${sw.bear_count} $${(sw.bear_premium_m || 0).toFixed(1)}M</span>
         </div>`
      : '';

    const dpLine = (dp.bull_count != null || dp.bear_count != null)
      ? `<div class="flow-stat-row"><span class="flow-stat-label">Dark Pool</span>
           <span class="bull">▲${dp.bull_count || 0} $${(dp.bull_premium_m || 0).toFixed(1)}M</span>
           <span class="flow-sep">·</span>
           <span class="bear">▼${dp.bear_count || 0} $${(dp.bear_premium_m || 0).toFixed(1)}M</span>
         </div>`
      : '';

    bodyEl.innerHTML = sweepLine + (dpLine || '<div class="flow-stat-row"><span class="flow-empty">dark pool: no data</span></div>');
    if (metaEl) metaEl.textContent = cell.state === 'stale' ? 'stale' : 'sweeps · dark pool';
    if (cellEl) cellEl.classList.toggle('stale', cell.state === 'stale');
  }

  async function loadFlow() {
    try {
      const data = await apiFetch('/api/flow');
      if (!data) return;
      _renderTide(data.tide, data.index_gex);
      _renderBaskets(data.baskets);
      _renderFlowGex(data.flow);
    } catch (_) {
      // Silent fail — flow row shows stale state from last render
    }
  }

  // ── Header analytics chips — /api/analytics on ticker focus ──────────────
  // Compact chips in the chart header's row 2 (the old analytics strip under the header
  // is gone): "Implied ±x%", "P/C <x>× <label>", "IV rank" (only if it ever has data),
  // and the γ flip chip (_renderGexCell). An empty chip is hidden, never shows "—".
  function _setHdrChip(id, text, title, opts) {
    const el = document.getElementById(id);
    if (!el) return;
    const o = opts || {};
    el.hidden = !text;
    el.textContent = text || '';
    el.title = text ? (title || '') : '';
    el.classList.toggle('lv-stale', !!(text && o.stale));
    _fitStatusRow();
  }

  function _acState(cell) { return cell && cell.state ? cell.state : (cell ? 'ok' : 'error'); }
  function _acHasValue(cell) {
    const st = _acState(cell);
    return !!(cell && cell.value != null && st !== 'empty' && st !== 'error');
  }

  function _resetAnalyticsCells() {
    _gexCell = { levelsLoaded: false, lv: null, terrain: null, na: null };
    ['ccImpliedChip', 'ccIvChip', 'ccPcChip', 'ccGexChip'].forEach(id => _setHdrChip(id, ''));
  }

  async function loadAnalytics(ticker) {
    _resetAnalyticsCells();
    // Re-focus of the same ticker: the chart keeps its levels, so re-apply the flip now.
    if (window.CockpitChart) _gexFlipFromLevels(window.CockpitChart.currentLevels());
    // GEX terrain (regime + walls) — admin / elite only
    if (isElite || isAdmin) loadGexFlipCell(ticker).catch(() => {});
    try {
      const data = await apiFetch(`/api/analytics?ticker=${encodeURIComponent(ticker)}`,
        { signal: focusAbort ? focusAbort.signal : undefined, priority: 'low' });
      if (!data || ticker !== focusedTicker) return;

      // IV Rank — no 52-week history yet, so normally empty (hidden); shown if it ever has data
      const iv = data.iv_rank;
      let ivText = '';
      if (_acHasValue(iv)) {
        const v = typeof iv.value === 'object' ? (iv.value.rank ?? iv.value.value) : iv.value;
        if (v != null) ivText = `IV rank ${v}`;
      }
      _setHdrChip('ccIvChip', ivText, 'IV rank (52-week)', { stale: _acState(iv) === 'stale' });

      const im = data.implied_move;
      const imv = _acHasValue(im) ? im.value : null;
      _setHdrChip('ccImpliedChip', imv && imv.pct != null ? `Implied ±${imv.pct.toFixed(1)}%` : '',
        'Implied move (options-implied, /api/analytics)' + (_acState(im) === 'stale' ? ' — stale' : ''),
        { stale: _acState(im) === 'stale' });

      const pc = data.pc_flow;
      const pcv = _acHasValue(pc) ? pc.value : null;
      let pcText = '';
      if (pcv && pcv.ratio != null) {
        const label = pcv.direction === 'call-heavy' ? 'calls' : pcv.direction === 'put-heavy' ? 'puts' : 'neutral';
        pcText = `P/C ${pcv.ratio}× ${label}`;
      }
      _setHdrChip('ccPcChip', pcText, 'Put/call flow ratio (/api/analytics)' + (_acState(pc) === 'stale' ? ' — stale' : ''),
        { stale: _acState(pc) === 'stale' });
    } catch (_) {
      // Silent fail — chips stay hidden
    }
  }

  // ── News helpers ──────────────────────────────────────────────────────────

  function fmtNewsAge(isoStr) {
    if (!isoStr) return '?';
    try {
      const diff = (Date.now() - new Date(isoStr).getTime()) / 1000;
      if (diff <    60) return Math.round(diff)        + 's';
      if (diff <  3600) return Math.round(diff / 60)   + 'm';
      if (diff < 86400) return Math.round(diff / 3600) + 'h';
      return Math.round(diff / 86400) + 'd';
    } catch (_) { return '?'; }
  }

  function _newsRow(it) {
    const age = fmtNewsAge(it.created_at);
    const src = it.source
      ? `<span class="news-row-src">${it.source}</span>`
      : '';
    const hl = (it.headline || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const inner =
      `${src}<span class="news-row-age">${age}</span>` +
      `<span class="news-row-hl">${hl}</span>`;
    // Belt-and-suspenders: only allow http/https even though the backend already
    // requires startswith("http"). Rejects javascript:, data:, etc. from third-party text.
    const safeUrl = it.url && /^https?:\/\//i.test(it.url) ? it.url : null;
    if (safeUrl) {
      return `<a class="news-row" href="${safeUrl}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
    }
    return `<div class="news-row">${inner}</div>`;
  }

  async function loadMarketNews() {
    const body = document.getElementById('newsMarketBody');
    if (!body) return;
    try {
      const data  = await apiFetch('/api/news/market');
      const items = (data && data.items) || [];
      if (!items.length) {
        body.innerHTML = '<span style="font-size:0.62rem;color:var(--text-muted)">no major headlines</span>';
        return;
      }
      const visible = items.slice(0, 8);
      const rest    = items.slice(8);
      let html = visible.map(_newsRow).join('');
      if (rest.length) {
        html +=
          `<div class="news-more-toggle" id="newsMoreToggle">+ ${rest.length} more…</div>` +
          `<div id="newsMoreBody" class="news-more-body">${rest.map(_newsRow).join('')}</div>`;
      }
      body.innerHTML = html;
      const toggle = document.getElementById('newsMoreToggle');
      if (toggle) {
        toggle.onclick = () => {
          document.getElementById('newsMoreBody').style.display = 'block';
          toggle.style.display = 'none';
        };
      }
    } catch (_) { /* degrade to no news */ }
  }

  async function loadTickerNews(ticker) {
    const panel  = document.getElementById('tickerNewsPanel');
    const body   = document.getElementById('tickerNewsBody');
    const title  = document.getElementById('tickerNewsTitle');
    const digBtn = document.getElementById('tickerNewsDigBtn');
    if (!panel || !body) return;

    if (title) title.textContent = `News — ${ticker}`;
    panel.style.display = 'none';
    body.innerHTML = '';

    try {
      const data  = await apiFetch(`/api/news/ticker/${encodeURIComponent(ticker)}`);
      const items = (data && data.items) || [];
      if (items.length) {
        body.innerHTML = items.map(_newsRow).join('');
      } else {
        body.innerHTML = '<span style="font-size:0.62rem;color:var(--text-muted)">no recent major news</span>';
      }
      panel.style.display = 'block';
    } catch (_) {
      // Quiet failure — panel stays hidden so the focus view is uncluttered.
      return;
    }

    if (digBtn) {
      digBtn.onclick = async () => {
        const prev = digBtn.textContent;
        digBtn.textContent = 'searching…';
        digBtn.disabled = true;
        try {
          const d    = await apiFetch(`/api/news/search/${encodeURIComponent(ticker)}`);
          const its  = (d && d.items) || [];
          if (its.length) {
            body.innerHTML = its.map(_newsRow).join('');
            panel.style.display = 'block';
          } else {
            body.insertAdjacentHTML('beforeend',
              '<div style="font-size:0.62rem;color:var(--text-muted);margin-top:4px">no additional results</div>');
          }
        } catch (_) {}
        digBtn.textContent = prev;
        digBtn.disabled = false;
      };
    }
  }

  // ── Right-column drawer ─────────────────────────────────────────────────────

  function openDrawer(which) {
    const drawerPanel = document.getElementById('drawerPanel');
    const histPanel   = document.getElementById('rightHistPanel');
    if (!drawerPanel || !histPanel) return;

    // Re-tap same slot → close
    if (drawerActive === which) { closeDrawer(); return; }

    drawerActive = which;
    drawerPanel.style.display = '';
    // Only set default split on first open; drag override persists until close
    if (!histPanel.style.flexBasis) histPanel.style.flexBasis = '55%';

    _drawerSetActive(which);

    if (which === 'news')                renderNewsDrawer();
    else if (which === 'ladder')         renderLadderDrawer();
    else if (which === 'calendar')       renderCalendarDrawer();
    else if (which === 'ta')             renderTaDrawer();
    else if (which === 'fundamentals')   renderFundamentalsDrawer();
    else if (which === 'info')           renderInfoDrawer();
    updateDrawerTitle();
  }

  function closeDrawer() {
    const wasActive   = drawerActive;
    const drawerPanel = document.getElementById('drawerPanel');
    const histPanel   = document.getElementById('rightHistPanel');
    if (drawerPanel) drawerPanel.style.display = 'none';
    if (histPanel)   histPanel.style.flexBasis = '';
    if (newsTimer) { clearInterval(newsTimer); newsTimer = null; }
    drawerActive = null;
    _drawerSetActive(null);
    // Remove TradingView iframes so they stop loading when drawer is hidden
    if (wasActive === 'calendar' || wasActive === 'ta' ||
        wasActive === 'fundamentals' || wasActive === 'info') {
      const body = document.getElementById('drawerBody');
      if (body) body.innerHTML = '';
    }
  }

  function _drawerSetActive(which) {
    ['drawerTabNews', 'drawerTabLadder', 'ribbonNews', 'ribbonLadder', 'ribbonCalendar', 'ribbonTA', 'ribbonFundamentals', 'ribbonInfo'].forEach(id => {
      document.getElementById(id)?.classList.remove('active');
    });
    if (which === 'news') {
      document.getElementById('drawerTabNews')?.classList.add('active');
      document.getElementById('ribbonNews')?.classList.add('active');
    } else if (which === 'ladder') {
      document.getElementById('drawerTabLadder')?.classList.add('active');
      document.getElementById('ribbonLadder')?.classList.add('active');
    } else if (which === 'calendar') {
      document.getElementById('ribbonCalendar')?.classList.add('active');
    } else if (which === 'ta') {
      document.getElementById('ribbonTA')?.classList.add('active');
    } else if (which === 'fundamentals') {
      document.getElementById('ribbonFundamentals')?.classList.add('active');
    } else if (which === 'info') {
      document.getElementById('ribbonInfo')?.classList.add('active');
    }
  }

  function renderNewsDrawer() {
    const drawerBody = document.getElementById('drawerBody');
    if (!drawerBody) return;
    drawerBody.innerHTML =
      `<div class="drawer-news-tabbar">` +
        `<button class="drawer-news-tab${newsInnerTab === 'ticker' ? ' active' : ''}" id="drawerNewsTabTicker">Ticker</button>` +
        `<button class="drawer-news-tab${newsInnerTab === 'market' ? ' active' : ''}" id="drawerNewsTabMarket">Headlines</button>` +
        `<button class="ticker-news-dig" id="drawerNewsDigBtn" style="display:none;margin-left:auto">dig deeper ↗</button>` +
      `</div>` +
      `<div id="drawerNewsContent" class="drawer-news-content"></div>` +
      `<div class="drawer-news-freshness" id="drawerNewsFreshness" style="display:none">` +
        `polled on scan clock · ≈10-min freshness · not real-time` +
      `</div>`;

    document.getElementById('drawerNewsTabTicker').addEventListener('click', () => {
      if (newsInnerTab === 'ticker') return;
      newsInnerTab = 'ticker';
      document.getElementById('drawerNewsTabTicker').classList.add('active');
      document.getElementById('drawerNewsTabMarket').classList.remove('active');
      if (newsTimer) { clearInterval(newsTimer); newsTimer = null; }
      loadNewsDrawerContent();
      updateDrawerTitle();
    });

    document.getElementById('drawerNewsTabMarket').addEventListener('click', () => {
      if (newsInnerTab === 'market') return;
      newsInnerTab = 'market';
      document.getElementById('drawerNewsTabMarket').classList.add('active');
      document.getElementById('drawerNewsTabTicker').classList.remove('active');
      if (newsTimer) { clearInterval(newsTimer); newsTimer = null; }
      loadNewsDrawerContent();
      updateDrawerTitle();
    });

    loadNewsDrawerContent();
  }

  function renderLadderDrawer() {
    const drawerBody = document.getElementById('drawerBody');
    if (!drawerBody) return;
    if (openConsoleId) {
      window.open(`ladder.html?pos=${encodeURIComponent(openConsoleId)}`, '_blank', 'noopener,noreferrer');
      drawerBody.innerHTML = '<div class="dash-placeholder">Ladder opened in new tab</div>';
    } else {
      drawerBody.innerHTML = '<div class="dash-placeholder">Open a position first</div>';
    }
  }

  function renderCalendarDrawer() {
    const drawerBody = document.getElementById('drawerBody');
    if (!drawerBody) return;
    drawerBody.innerHTML = '';

    const container = document.createElement('div');
    container.className    = 'tradingview-widget-container';
    container.style.cssText = 'height:100%;width:100%';

    const inner = document.createElement('div');
    inner.className    = 'tradingview-widget-container__widget';
    inner.style.cssText = 'height:100%;width:100%';
    container.appendChild(inner);

    const script = document.createElement('script');
    script.type      = 'text/javascript';
    script.src       = 'https://s3.tradingview.com/external-embedding/embed-widget-events.js';
    script.async     = true;
    script.textContent = JSON.stringify({
      colorTheme:       'dark',
      isTransparent:    false,
      width:            '100%',
      height:           '100%',
      locale:           'en',
      importanceFilter: '0,1',
      countryFilter:    'us',
    });
    container.appendChild(script);
    drawerBody.appendChild(container);
  }

  function renderTaDrawer() {
    const drawerBody = document.getElementById('drawerBody');
    if (!drawerBody) return;
    drawerBody.innerHTML = '';

    if (!focusedTicker) {
      drawerBody.innerHTML = '<div class="dash-placeholder">Select a ticker to load Technical Analysis</div>';
      return;
    }

    const symbol = _tvSymbol(focusedTicker);

    const container = document.createElement('div');
    container.className    = 'tradingview-widget-container';
    container.style.cssText = 'width:100%;flex:none;height:450px';

    const inner = document.createElement('div');
    inner.className    = 'tradingview-widget-container__widget';
    inner.style.cssText = 'width:100%;height:100%';
    container.appendChild(inner);

    const script = document.createElement('script');
    script.type      = 'text/javascript';
    script.src       = 'https://s3.tradingview.com/external-embedding/embed-widget-technical-analysis.js';
    script.async     = true;
    script.textContent = JSON.stringify({
      interval:         '1h',
      width:            '100%',
      isTransparent:    false,
      height:           450,
      symbol:           symbol,
      showIntervalTabs: true,
      locale:           'en',
      colorTheme:       'dark',
    });
    container.appendChild(script);
    drawerBody.appendChild(container);

    updateDrawerTitle();
  }

  function renderFundamentalsDrawer() {
    const drawerBody = document.getElementById('drawerBody');
    if (!drawerBody) return;
    drawerBody.innerHTML = '';

    if (!focusedTicker) {
      drawerBody.innerHTML = '<div class="dash-placeholder">Select a ticker to load Fundamentals</div>';
      return;
    }

    const symbol = _tvSymbol(focusedTicker);

    const container = document.createElement('div');
    container.className    = 'tradingview-widget-container';
    container.style.cssText = 'width:100%;flex:none;height:600px';

    const inner = document.createElement('div');
    inner.className    = 'tradingview-widget-container__widget';
    inner.style.cssText = 'width:100%;height:100%';
    container.appendChild(inner);

    const script = document.createElement('script');
    script.type      = 'text/javascript';
    script.src       = 'https://s3.tradingview.com/external-embedding/embed-widget-financials.js';
    script.async     = true;
    script.textContent = JSON.stringify({
      symbol:        symbol,
      colorTheme:    'dark',
      isTransparent: false,
      displayMode:   'adaptive',
      width:         '100%',
      height:        600,
      locale:        'en',
    });
    container.appendChild(script);
    drawerBody.appendChild(container);

    updateDrawerTitle();
  }

  function renderInfoDrawer() {
    const drawerBody = document.getElementById('drawerBody');
    if (!drawerBody) return;
    drawerBody.innerHTML = '';

    if (!focusedTicker) {
      drawerBody.innerHTML = '<div class="dash-placeholder">Select a ticker to load Symbol Info</div>';
      return;
    }

    const symbol = _tvSymbol(focusedTicker);

    const container = document.createElement('div');
    container.className    = 'tradingview-widget-container';
    container.style.cssText = 'width:100%;flex:none;height:140px';

    const inner = document.createElement('div');
    inner.className    = 'tradingview-widget-container__widget';
    inner.style.cssText = 'width:100%;height:100%';
    container.appendChild(inner);

    const script = document.createElement('script');
    script.type      = 'text/javascript';
    script.src       = 'https://s3.tradingview.com/external-embedding/embed-widget-symbol-info.js';
    script.async     = true;
    script.textContent = JSON.stringify({
      symbol:        symbol,
      colorTheme:    'dark',
      isTransparent: false,
      width:         '100%',
      height:        140,
      locale:        'en',
    });
    container.appendChild(script);
    drawerBody.appendChild(container);

    updateDrawerTitle();
  }

  function updateDrawerTitle() {
    const el = document.getElementById('drawerTitle');
    if (!el) return;
    if (drawerActive === 'ladder')       { el.textContent = 'Ladder'; return; }
    if (drawerActive === 'calendar')     { el.textContent = 'Economic Calendar'; return; }
    if (drawerActive === 'ta')           { el.textContent = focusedTicker ? `Technical Analysis — ${focusedTicker}` : 'Technical Analysis'; return; }
    if (drawerActive === 'fundamentals') { el.textContent = focusedTicker ? `Fundamentals — ${focusedTicker}` : 'Fundamentals'; return; }
    if (drawerActive === 'info')         { el.textContent = focusedTicker ? `Symbol Info — ${focusedTicker}` : 'Symbol Info'; return; }
    if (drawerActive === 'news') {
      el.textContent = newsInnerTab === 'market'
        ? 'Market Headlines'
        : (focusedTicker ? `News — ${focusedTicker}` : 'News');
    }
  }

  function loadNewsDrawerContent() {
    if (newsInnerTab === 'ticker') {
      const c = document.getElementById('drawerNewsContent');
      const dig = document.getElementById('drawerNewsDigBtn');
      const fresh = document.getElementById('drawerNewsFreshness');
      if (fresh) fresh.style.display = '';
      if (dig)   dig.style.display   = '';
      if (!focusedTicker) {
        if (c) c.innerHTML = '<div class="dash-placeholder">Select a ticker to load news</div>';
        if (dig) dig.style.display = 'none';
        return;
      }
      loadTickerNewsIntoDrawer(focusedTicker);
    } else {
      const dig   = document.getElementById('drawerNewsDigBtn');
      const fresh = document.getElementById('drawerNewsFreshness');
      if (dig)   dig.style.display   = 'none';
      if (fresh) fresh.style.display = 'none';
      loadMarketNewsIntoDrawer();
    }
  }

  async function loadTickerNewsIntoDrawer(ticker) {
    const content = document.getElementById('drawerNewsContent');
    if (!content) return;
    content.innerHTML = '<div class="dash-placeholder">Loading…</div>';
    try {
      const data  = await apiFetch(`/api/news/ticker/${encodeURIComponent(ticker)}`);
      const items = (data && data.items) || [];
      content.innerHTML = items.length
        ? items.map(_newsRow).join('')
        : '<div class="dash-placeholder">No recent major news</div>';
    } catch (_) {
      content.innerHTML = '';
    }
    // Wire dig-deeper button (re-assign after every load)
    const digBtn = document.getElementById('drawerNewsDigBtn');
    if (digBtn) {
      digBtn.disabled = false;
      digBtn.textContent = 'dig deeper ↗';
      digBtn.onclick = async () => {
        const prev = digBtn.textContent;
        digBtn.textContent = 'searching…';
        digBtn.disabled = true;
        try {
          const d   = await apiFetch(`/api/news/search/${encodeURIComponent(ticker)}`);
          const its = (d && d.items) || [];
          if (its.length) {
            content.innerHTML = its.map(_newsRow).join('');
          } else {
            content.insertAdjacentHTML('beforeend',
              '<div style="font-size:0.62rem;color:var(--text-muted);padding:0.3rem 0.5rem">no additional results</div>');
          }
        } catch (_) {}
        digBtn.textContent = prev;
        digBtn.disabled = false;
      };
    }
  }

  async function loadMarketNewsIntoDrawer() {
    const content = document.getElementById('drawerNewsContent');
    if (!content) return;
    content.innerHTML = '<div class="dash-placeholder">Loading…</div>';
    try {
      const data  = await apiFetch('/api/news/market');
      const items = (data && data.items) || [];
      if (!items.length) {
        content.innerHTML = '<div class="dash-placeholder">No major headlines</div>';
      } else {
        const visible = items.slice(0, 8);
        const rest    = items.slice(8);
        let html = visible.map(_newsRow).join('');
        if (rest.length) {
          html +=
            `<div class="news-more-toggle" id="newsMoreToggle">+ ${rest.length} more…</div>` +
            `<div id="newsMoreBody" class="news-more-body">${rest.map(_newsRow).join('')}</div>`;
        }
        content.innerHTML = html;
        const toggle = document.getElementById('newsMoreToggle');
        if (toggle) toggle.onclick = () => {
          document.getElementById('newsMoreBody').style.display = 'block';
          toggle.style.display = 'none';
        };
      }
    } catch (_) { /* degrade */ }
    // Start 10-min poll only while market tab is active
    if (!newsTimer) {
      newsTimer = setInterval(() => {
        if (drawerActive === 'news' && newsInnerTab === 'market') loadMarketNewsIntoDrawer();
      }, 10 * 60_000);
    }
  }

  function setupDrawer() {
    // Ribbon icon buttons on the right app edge
    document.getElementById('ribbonNews')?.addEventListener('click',     () => openDrawer('news'));
    document.getElementById('ribbonLadder')?.addEventListener('click',   () => openDrawer('ladder'));
    document.getElementById('ribbonCalendar')?.addEventListener('click',      () => openDrawer('calendar'));
    document.getElementById('ribbonTA')?.addEventListener('click',           () => openDrawer('ta'));
    document.getElementById('ribbonFundamentals')?.addEventListener('click', () => openDrawer('fundamentals'));
    document.getElementById('ribbonInfo')?.addEventListener('click',         () => openDrawer('info'));

    // Drawer header tab buttons (visible when drawer is open)
    document.getElementById('drawerTabNews')?.addEventListener('click', () => openDrawer('news'));
    document.getElementById('drawerTabLadder')?.addEventListener('click', () => openDrawer('ladder'));
    document.getElementById('drawerCloseBtn')?.addEventListener('click', closeDrawer);

    // Draggable resizer
    const resizer   = document.getElementById('rightResizer');
    const histPanel = document.getElementById('rightHistPanel');
    if (resizer && histPanel) {
      let startY = 0, startH = 0, onMove, onUp;
      resizer.addEventListener('mousedown', e => {
        startY = e.clientY;
        startH = histPanel.getBoundingClientRect().height;
        onMove = ev => {
          histPanel.style.flexBasis = Math.max(120, startH + (ev.clientY - startY)) + 'px';
        };
        onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
        e.preventDefault();
      });
    }
  }

  // Price-reference strip — live stock price as the headline, trigger as secondary label.
  // changePct: day change % (float) if available from the quote payload, else null.
  function buildPriceStrip(ticker, livePrice, trigger, changePct) {
    const placeholder = document.getElementById('priceStripPlaceholder');
    const dataEl      = document.getElementById('priceStripData');
    const tickerEl    = document.getElementById('priceStripTicker');
    const priceEl     = document.getElementById('priceStripPrice');
    const changeEl    = document.getElementById('priceStripChange');
    const noteEl      = document.getElementById('priceStripNote');
    const tvBtn       = document.getElementById('priceStripTvBtn');

    if (!dataEl) return;
    if (placeholder) placeholder.style.display = 'none';
    dataEl.style.display = 'flex';

    if (tickerEl) tickerEl.textContent = ticker;
    _priceStripCs(ticker, tickerEl);

    // Live price — colored by day change when available
    if (priceEl) {
      priceEl.textContent = livePrice > 0 ? fmtPrice(livePrice) : '—';
      const colorCls = changePct !== null ? (changePct >= 0 ? ' bull' : ' bear') : '';
      priceEl.className = 'price-strip-price' + colorCls;
    }

    // Day change % — hidden when not available
    if (changeEl) {
      if (changePct !== null) {
        const arrow = changePct >= 0 ? '▲' : '▼';
        const sign  = changePct >= 0 ? '+' : '';
        changeEl.textContent = `${arrow} ${sign}${changePct.toFixed(2)}%`;
        changeEl.className   = 'price-strip-change ' + (changePct >= 0 ? 'bull' : 'bear');
        changeEl.style.display = '';
      } else {
        changeEl.textContent   = '';
        changeEl.style.display = 'none';
      }
    }

    // Trigger secondary label with distance relationship
    if (noteEl) {
      if (livePrice > 0 && trigger > 0) {
        const diff    = livePrice - trigger;
        const absDiff = Math.abs(diff);
        let rel;
        if (absDiff < 0.01) {
          rel = 'at trigger';
        } else if (diff > 0) {
          rel = `+$${absDiff.toFixed(2)} above`;
        } else {
          rel = `−$${absDiff.toFixed(2)} below`;
        }
        noteEl.textContent = `trigger ${fmtPrice(trigger)} · ${rel}`;
      } else if (trigger > 0) {
        noteEl.textContent = `trigger ${fmtPrice(trigger)}`;
      } else if (livePrice > 0) {
        noteEl.textContent = 'live price';
      } else {
        noteEl.textContent = 'price unavailable';
      }
    }

    if (tvBtn) tvBtn.href = _tvChartUrl(ticker);
  }

  // Refresh the focused header price on the watchlist poll cadence (~10s).
  // For watchlist tickers reads the freshly-updated cache; for off-watchlist
  // tickers fetches /api/quote (one call per poll, same Tradier load already incurred).
  async function _refreshFocusedPriceStrip() {
    if (!focusedTicker) return;
    const t      = focusedTicker;
    const wlRow  = watchlistDataCache.find(r => r.ticker === t);
    _setPmBadge(_computePmBreak(t));
    const trigger = wlRow && wlRow.trigger ? parseFloat(wlRow.trigger) : 0;

    if (wlRow) {
      const livePrice = wlRow.current_price  ? parseFloat(wlRow.current_price) : 0;
      const changePct = wlRow.change_pct != null ? parseFloat(wlRow.change_pct) : null;
      buildPriceStrip(t, livePrice, trigger, changePct);
    } else {
      try {
        const q         = await apiFetch(`/api/quote?ticker=${encodeURIComponent(t)}`);
        const livePrice = q && q.last       ? parseFloat(q.last)       || 0  : 0;
        const changePct = q && q.change_pct != null ? parseFloat(q.change_pct) : null;
        if (livePrice) _quoteStash.set(t, { px: livePrice, chg: changePct, at: Date.now() });
        buildPriceStrip(t, livePrice, 0, changePct);
      } catch (_) { /* leave the header as-is on fetch failure */ }
    }
  }

  // Levels panel: shows watchlist-derived context for the focused ticker.
  function renderLevels(ticker) {
    const sourceEl = document.getElementById('levelsSource');
    const gridEl   = document.getElementById('levelsGrid');
    if (!gridEl) return;

    const row = watchlistDataCache.find(r => r.ticker === ticker);
    if (!row) {
      if (sourceEl) sourceEl.textContent = 'not on today\'s watchlist';
      // ATR from chain (real-time, preferred) or sr_levels cache (always-on fallback).
      const _atr  = (chainAtr && chainAtr > 0) ? chainAtr
                      : (srLevelsCache?.sr_atr > 0 ? srLevelsCache.sr_atr : null);
      const _open = chainDayOpen ?? srLevelsCache?.day_open ?? null;
      const _high = chainDayHigh ?? srLevelsCache?.day_high ?? null;
      const _low  = chainDayLow  ?? srLevelsCache?.day_low  ?? null;
      const _px   = chainCurrentPrice > 0 ? chainCurrentPrice : (srLevelsCache?.price ?? null);
      let _atrHtml = '';
      if (_atr) {
        if (_open != null) {
          const _h = (_high != null) ? _high : _px;
          const _l = (_low  != null) ? _low  : _px;
          if (_h != null && _l != null) {
            const _dn  = Math.max(0, (_open - _l) / _atr);
            const _upv = Math.max(0, (_h - _open) / _atr);
            const _exh = (_dn + _upv) >= 0.95;
            const _dp  = Math.round(_dn  * 100);
            const _up  = Math.round(_upv * 100);
            const _tot = Math.round((_dn + _upv) * 100);
            const _xc  = _exh ? ' dash-atr-lbl--exh'  : '';
            const _xf  = _exh ? ' dash-atr-fill--exh' : '';
            _atrHtml = `<div class="dash-atr-room"><span class="dash-level-cell-label">ATR <span class="dash-atr-total${_xc}">${_tot}%</span></span><div class="dash-atr-row"><span class="dash-atr-lbl dash-atr-lbl--d${_xc}">↓${_dp}%</span><div class="dash-atr-bar${_exh ? ' dash-atr-bar--exh' : ''}"><div class="dash-atr-h dash-atr-h--d"><div class="dash-atr-fill dash-atr-fill--d${_xf}" style="width:${Math.min(100,_dp)}%"></div></div><div class="dash-atr-h dash-atr-h--u"><div class="dash-atr-fill dash-atr-fill--u${_xf}" style="width:${Math.min(100,_up)}%"></div></div></div><span class="dash-atr-lbl dash-atr-lbl--u${_xc}">↑${_up}%</span></div></div>`;
          }
        } else {
          // Session OHLC unavailable (market closed / pre-open): show ATR dollar value only.
          _atrHtml = `<div class="dash-atr-room"><span class="dash-level-cell-label">ATR</span><span class="dash-atr-lbl">$${_atr.toFixed(2)}</span></div>`;
        }
      }
      gridEl.innerHTML = '<div class="dash-placeholder" style="font-size:0.68rem;padding:0.5rem">—</div>' + _atrHtml;
    } else {
      if (sourceEl) sourceEl.textContent = 'watchlist board';

      const dirClass = _isShortSetup(row.direction) ? 'bear' : 'bull';

      const fields = [
        { label: 'Direction', value: (row.direction || '—').replace(/_/g, ' ').toUpperCase(), cls: dirClass },
        { label: 'Vs',        value: row.vs       != null ? fmtPrice(row.vs)      : '—' },
        { label: 'Arm',       value: row.arm_state || '—' },
      ];

      // Wilder ATR (chainAtr) — same denominator as ladder's "now X% ATR".
      // Polygon session OHLC (chainDayOpen/High/Low) — same basis as chainDayRange.
      // Guarantee: up + down = chainDayRange/chainAtr = ladder's exact number.
      // Fallback to watchlist-cache values while chain hasn't loaded yet.
      const _atr  = (chainAtr  && chainAtr  > 0) ? chainAtr  : row.daily_atr;
      const _open = chainDayOpen ?? row.day_open;
      const _high = chainDayHigh ?? row.day_high;
      const _low  = chainDayLow  ?? row.day_low;
      const _px   = row.current_price;
      let _atrHtml = '';
      if (_atr && _atr > 0 && _open != null) {
        // Prefer session high/low (range-extremes); fall back to current price if unavailable.
        const _h = (_high != null) ? _high : _px;
        const _l = (_low  != null) ? _low  : _px;
        if (_h != null && _l != null) {
          const _dn  = Math.max(0, (_open - _l) / _atr);   // no per-side clamp — allow >100%
          const _upv = Math.max(0, (_h - _open) / _atr);   // sum = chainDayRange/chainAtr
          const _exh = (_dn + _upv) >= 0.95;               // matches ladder's EXHAUSTED threshold
          const _dp  = Math.round(_dn  * 100);
          const _up  = Math.round(_upv * 100);
          const _tot = Math.round((_dn + _upv) * 100);
          const _xc  = _exh ? ' dash-atr-lbl--exh'  : '';
          const _xf  = _exh ? ' dash-atr-fill--exh' : '';
          _atrHtml = `<div class="dash-atr-room"><span class="dash-level-cell-label">ATR <span class="dash-atr-total${_xc}">${_tot}%</span></span><div class="dash-atr-row"><span class="dash-atr-lbl dash-atr-lbl--d${_xc}">↓${_dp}%</span><div class="dash-atr-bar${_exh ? ' dash-atr-bar--exh' : ''}"><div class="dash-atr-h dash-atr-h--d"><div class="dash-atr-fill dash-atr-fill--d${_xf}" style="width:${Math.min(100,_dp)}%"></div></div><div class="dash-atr-h dash-atr-h--u"><div class="dash-atr-fill dash-atr-fill--u${_xf}" style="width:${Math.min(100,_up)}%"></div></div></div><span class="dash-atr-lbl dash-atr-lbl--u${_xc}">↑${_up}%</span></div></div>`;
        }
      }
      if (!_atrHtml) {
        _atrHtml = `<div class="dash-atr-room"><span class="dash-level-cell-label">ATR</span><span class="dash-atr-lbl">—</span></div>`;
      }

      gridEl.innerHTML = fields.map(f => `
<div class="dash-level-cell">
  <span class="dash-level-cell-label">${f.label}</span>
  <span class="dash-level-cell-value${f.cls ? ' ' + f.cls : ''}">${f.value}</span>
</div>`).join('') + _atrHtml;
    }

    // Structural levels — async fetch, graceful degradation
    const structEl = document.getElementById('levelsStructural');
    if (structEl) {
      structEl.innerHTML = '';
      const px = row ? (row.current_price || null) : null;
      _srLevelsGet(ticker, px).then(d => {
        srLevelsCache = (d && d.available) ? d : null;
        if (document.getElementById('cockpit5_12Grid')) _render5_12Cloud();
        // Immediately render the off-watchlist ATR bar from sr_levels data if the live
        // chain hasn't loaded yet (chainAtr still null). Guards: focusedTicker must still
        // match — avoids writing stale data when a second ticker was focused mid-flight.
        if (focusedTicker === ticker && d && d.sr_atr > 0 && !chainAtr) {
          const _offRow = watchlistDataCache.find(r => r.ticker === ticker);
          if (!_offRow && gridEl) {
            const _sa = d.sr_atr;
            const _so = d.day_open  ?? null;
            const _sh = d.day_high  ?? null;
            const _sl = d.day_low   ?? null;
            const _sp = d.price     ?? null;
            let _slHtml = '';
            if (_so != null) {
              const _hv = (_sh != null) ? _sh : _sp;
              const _lv = (_sl != null) ? _sl : _sp;
              if (_hv != null && _lv != null) {
                const _dn2  = Math.max(0, (_so - _lv) / _sa);
                const _upv2 = Math.max(0, (_hv - _so) / _sa);
                const _exh2 = (_dn2 + _upv2) >= 0.95;
                const _dp2  = Math.round(_dn2  * 100);
                const _up2  = Math.round(_upv2 * 100);
                const _tot2 = Math.round((_dn2 + _upv2) * 100);
                const _xc2  = _exh2 ? ' dash-atr-lbl--exh'  : '';
                const _xf2  = _exh2 ? ' dash-atr-fill--exh' : '';
                _slHtml = `<div class="dash-atr-room"><span class="dash-level-cell-label">ATR <span class="dash-atr-total${_xc2}">${_tot2}%</span></span><div class="dash-atr-row"><span class="dash-atr-lbl dash-atr-lbl--d${_xc2}">↓${_dp2}%</span><div class="dash-atr-bar${_exh2 ? ' dash-atr-bar--exh' : ''}"><div class="dash-atr-h dash-atr-h--d"><div class="dash-atr-fill dash-atr-fill--d${_xf2}" style="width:${Math.min(100,_dp2)}%"></div></div><div class="dash-atr-h dash-atr-h--u"><div class="dash-atr-fill dash-atr-fill--u${_xf2}" style="width:${Math.min(100,_up2)}%"></div></div></div><span class="dash-atr-lbl dash-atr-lbl--u${_xc2}">↑${_up2}%</span></div></div>`;
              }
            } else {
              _slHtml = `<div class="dash-atr-room"><span class="dash-level-cell-label">ATR</span><span class="dash-atr-lbl">$${_sa.toFixed(2)}</span></div>`;
            }
            if (_slHtml) {
              gridEl.innerHTML = '<div class="dash-placeholder" style="font-size:0.68rem;padding:0.5rem">—</div>' + _slHtml;
            }
          }
        }
        if (!d || !d.available) return;
        const fmtN = v => v != null ? '$' + Number(v).toFixed(2) : null;
        const rows = [];

        // Row 1: reference levels (ATH/52WH, ATL/52WL, PDH2/PDL2)
        const refItems = [];
        if (d.ath != null)      refItems.push({ label: 'ATH',   val: fmtN(d.ath),   cls: 'overhead' });
        else if (d.high_52w != null) refItems.push({ label: '52WH', val: fmtN(d.high_52w), cls: 'overhead' });
        if (d.atl != null)      refItems.push({ label: 'ATL',   val: fmtN(d.atl),   cls: 'underfoot' });
        else if (d.low_52w != null)  refItems.push({ label: '52WL', val: fmtN(d.low_52w),  cls: 'underfoot' });
        if (d.pdh2 != null)     refItems.push({ label: 'PDH2',  val: fmtN(d.pdh2),  cls: 'overhead' });
        if (d.pdl2 != null)     refItems.push({ label: 'PDL2',  val: fmtN(d.pdl2),  cls: 'underfoot' });
        if (refItems.length) rows.push({ title: 'Reference', items: refItems });

        // Row 2: round numbers
        const roundItems = [];
        if (d.round_above != null) roundItems.push({ label: 'R↑', val: fmtN(d.round_above), cls: 'round' });
        if (d.round_below != null) roundItems.push({ label: 'R↓', val: fmtN(d.round_below), cls: 'round' });
        if (roundItems.length) rows.push({ title: 'Round', items: roundItems });

        // Row 3: overhead/underfoot swings — use bias selector direction for off-watchlist tickers
        const _dir = row ? row.direction : (document.getElementById('chainBias')?.value === 'bearish' ? 'short_setup' : 'long_setup');
        const isBear = _isShortSetup(_dir);
        const swings = isBear
          ? (d.underfoot_swings || []).slice(0, 3)
          : (d.overhead_swings  || []).slice(0, 3);
        const swingLabel = isBear ? 'UF' : 'OH';
        const swingCls   = isBear ? 'underfoot' : 'overhead';
        if (swings.length) {
          rows.push({
            title: isBear ? 'Underfoot' : 'Overhead',
            items: swings.map((s, i) => ({ label: swingLabel + (i + 1), val: fmtN(s), cls: swingCls })),
          });
        }

        if (!rows.length) return;
        structEl.innerHTML = `<div class="sl-section-title">Structure</div>` +
          rows.map(r =>
            `<div class="sl-row">` +
            r.items.map(it =>
              `<span><span class="sl-label">${it.label} </span><span class="sl-val ${it.cls}">${it.val}</span></span>`
            ).join('') +
            `</div>`
          ).join('');
      }).catch(e => { if (!_isAbort(e)) srLevelsCache = null; });
    }
  }

  // Live price for the reuse test: the price renderLevels sends, else the chain's.
  function _srLevelsReusable(m, ticker, px) {
    if (!m || m.ticker !== ticker || !m.data || !m.data.available) return false;
    if (Date.now() - m.at >= SR_LEVELS_TTL_MS) return false;
    const p = px || (chainTicker === ticker && chainCurrentPrice > 0 ? chainCurrentPrice : null);
    if (!(p > 0)) return true;
    const d = m.data;
    const up = [d.overhead_swings?.[0], d.round_above].filter(v => v != null && v > 0);
    const dn = [d.underfoot_swings?.[0], d.round_below].filter(v => v != null && v > 0);
    if (up.length && p >= Math.min(...up)) return false;
    if (dn.length && p <= Math.max(...dn)) return false;
    if (d.day_high != null && p > d.day_high) return false;
    if (d.day_low  != null && p < d.day_low)  return false;
    return true;
  }

  function _srLevelsGet(ticker, px) {
    if (_srLevelsReusable(_srLevelsMemo, ticker, px)) return Promise.resolve(_srLevelsMemo.data);
    const url = `/api/sr_levels?ticker=${encodeURIComponent(ticker)}${px ? '&price=' + px : ''}`;
    return apiFetch(url, { signal: focusAbort ? focusAbort.signal : undefined, priority: 'low' })
      .then(d => {
        if (d && d.available) _srLevelsMemo = { ticker, at: Date.now(), data: d };
        return d;
      });
  }

  // ── Chain — Part 2 ─────────────────────────────────────────────────────────

  async function loadChainExpirations(ticker, price) {
    const chainBody = document.getElementById('chainBody');
    const expiryEl  = document.getElementById('chainExpiry');
    if (!chainBody || !expiryEl) return;

    chainBody.innerHTML = '<div class="dash-placeholder">Loading expirations…</div>';
    expiryEl.innerHTML  = '<option value="">— loading —</option>';
    _stopArmedQuoteLoops();
    armedContract         = null;
    if (window.CockpitProtect) window.CockpitProtect.setArmed(null);
    chainArmedCloudLevels = null;
    matrixProjCache       = null;
    payoutCurveCache      = null;
    _updateCenterLayout();
    const cockpit0 = document.getElementById('chainCockpit');
    if (cockpit0) cockpit0.innerHTML = '';

    // Supersede any in-flight expirations / chain load (fast ticker switching): abort it,
    // and drop its response if it still lands, so an old ticker never overwrites the new one.
    const seq = ++chainSeq;
    if (chainAbort) chainAbort.abort();
    chainAbort = new AbortController();
    const signal = chainAbort.signal;

    try {
      const data = await apiFetch(`/api/chain/expirations?ticker=${encodeURIComponent(ticker)}`,
        { signal, priority: 'high' });
      if (seq !== chainSeq) return;
      // price may be a promise: off-watchlist tickers resolve it from /api/quote, fetched in
      // parallel with this expirations call. Awaited before the expiry selector is filled, so
      // a bias / expiry change can't load the previous chainTicker against this ticker's dates.
      const px = await price;
      if (seq !== chainSeq) return;
      const exps = data.expirations || [];

      if (!exps.length) {
        chainBody.innerHTML = '<div class="dash-placeholder">No near-term expirations (market closed or illiquid)</div>';
        _ospRender();
        _rumNoChain(ticker);
        return;
      }

      expiryEl.innerHTML = exps.map(e =>
        `<option value="${e.date}">${e.date} (${e.dte}DTE)</option>`
      ).join('');

      // Load chain for the first expiry (the nearest; the others stay in the selector and
      // load on demand)
      chainTicker       = ticker;
      chainCurrentPrice = px;
      chainArmStock     = px;       // frozen reference for oneAtrX
      await loadChain(ticker, px);
    } catch (err) {
      if (seq !== chainSeq || _isAbort(err)) return;
      _rumNoChain(ticker);
      if (String(err).includes('403')) {
        chainBody.innerHTML = '<div class="dash-placeholder">Chain requires admin access</div>';
      } else {
        chainBody.innerHTML = '<div class="dash-placeholder">Could not load expirations</div>';
      }
    }
  }

  async function loadChain(ticker, price) {
    const chainBody = document.getElementById('chainBody');
    const expiryEl  = document.getElementById('chainExpiry');
    const biasEl    = document.getElementById('chainBias');
    if (!chainBody || !expiryEl || !biasEl) return;

    const expiry = expiryEl.value;
    const bias   = biasEl.value;
    if (!expiry || !ticker || !price) {
      chainBody.innerHTML = '<div class="dash-placeholder">Select expiry and ensure ticker price is available</div>';
      _rumNoChain(ticker);
      return;
    }

    chainBody.innerHTML = '<div class="dash-placeholder">Loading chain…</div>';
    _ospRender();
    _stopArmedQuoteLoops();
    armedContract         = null;
    if (window.CockpitProtect) window.CockpitProtect.setArmed(null);
    chainArmedCloudLevels = null;
    matrixProjCache       = null;
    payoutCurveCache      = null;
    _updateCenterLayout();
    const cockpit1 = document.getElementById('chainCockpit');
    if (cockpit1) cockpit1.innerHTML = '';

    const seq = ++chainSeq;
    if (chainAbort) chainAbort.abort();
    chainAbort = new AbortController();
    const signal = chainAbort.signal;

    try {
      const atP    = chainAtPrice;
      const params = new URLSearchParams({ ticker, expiry, bias, price, n_strikes: 30 });
      if (atP != null) params.set('at_price', atP.toFixed(2));
      const data   = await apiFetch(`/api/chain?${params}`, { signal, priority: 'high' });
      if (seq !== chainSeq) return;   // superseded (ticker / expiry / bias changed meanwhile)
      chainLastParams = { ticker, expiry, bias, price };
      if (atP != null) (data.strikes || []).forEach(s => { s._atFor = atP; });
      renderChain(data.strikes || [], bias, data);
      _rumPaint('chain', ticker);
      if (chainAtPrice !== atP) _refreshAtColumn();   // @ price moved while this load was in flight
      _updateDirectionWarning();
    } catch (err) {
      if (seq !== chainSeq || _isAbort(err)) return;
      _rumNoChain(ticker);
      _updateDirectionWarning();
      if (String(err).includes('403')) {
        chainBody.innerHTML = '<div class="dash-placeholder">Chain requires admin access</div>';
      } else {
        chainBody.innerHTML = '<div class="dash-placeholder">Could not load chain</div>';
      }
    }
    _ospRender();
  }

  function renderChain(strikes, bias, srCtx, opts = {}) {
    const chainBody = document.getElementById('chainBody');
    if (window.CockpitChart) window.CockpitChart.setBreakeven(null);   // hovered row is gone
    if (!strikes.length) {
      chainBody.innerHTML = '<div class="dash-placeholder">No liquid strikes (market closed or try different expiry)</div>';
      return;
    }

    // Save for compact-strip expand (always, on any full chain render)
    chainLastStrikesData = { strikes, bias, srCtx };

    // Remove arm-state and restore structural levels on every full chain render
    const chainPanelEl = document.querySelector('.dash-chain-panel');
    if (chainPanelEl) chainPanelEl.classList.remove('chain-collapsed');
    const structElRestore = document.getElementById('levelsStructural');
    if (structElRestore) structElRestore.style.display = '';

    srCtx = srCtx || {};

    const tier            = srCtx.tier             || null;
    const tierBaselinePct = srCtx.tier_baseline_pct != null ? srCtx.tier_baseline_pct : null;
    const tierHitRate     = srCtx.tier_hit_rate     != null ? srCtx.tier_hit_rate     : null;
    const tierCi          = srCtx.tier_ci           || null;
    const nextSr          = srCtx.next_sr           || null;
    const srDistPct       = srCtx.sr_distance_pct   != null ? srCtx.sr_distance_pct  : null;
    // atr_reachable may be true | false | null (null = no ATR data)
    const atrReachable    = srCtx.atr_reachable != null ? srCtx.atr_reachable : null;
    const atrMultiple     = srCtx.atr_multiple      != null ? srCtx.atr_multiple     : null;

    // Module-level ATR state for the projection matrix Rem ATR column.
    // sr_atr = Wilder ATR14 of completed daily bars (/api/levels) — constant all session;
    // guard > 0 against bad fetches. day_range = today's true range (gap counts), refreshed
    // on every ↻ via chain/quote. Rem ATR, _remAtrDemand, reach and the target seeds use these.
    chainAtr      = (srCtx.sr_atr > 0) ? srCtx.sr_atr : null;
    chainDayRange = srCtx.day_range ?? null;
    chainDayOpen  = srCtx.day_open  ?? null;
    chainDayHigh  = srCtx.day_high  ?? null;
    chainDayLow   = srCtx.day_low   ?? null;
    // Re-render the ATR bar with Wilder ATR + Polygon OHLC now that chain state is populated.
    if (focusedTicker) renderLevels(focusedTicker);

    // When atr_reachable is explicitly false, grey the @TP1 column and suppress values.
    // The SR level exists but is outside today's ATR budget; projecting to it would be
    // arithmetically valid but practically misleading.
    const tp1Greyed = atrReachable === false;

    const dirLabel = bias === 'bullish' ? 'CALL' : 'PUT';

    // ── SR / tier header ────────────────────────────────────────────────────
    let headerHtml = '';
    if (tier || nextSr) {
      const parts = [];

      if (tier) {
        const hitPct = tierHitRate != null ? Math.round(tierHitRate * 100) : null;
        // "typical peak" = MFE (intraday session high), not take-profit. It is a ceiling.
        const hitStr  = hitPct != null ? ` (${hitPct}%)` : '';
        const baseline = tierBaselinePct != null
          ? ` · <span class="chain-hdr-baseline">+${tierBaselinePct}% typical peak${hitStr}</span>`
          : '';
        parts.push(
          `<span class="chain-hdr-tier chain-hdr-tier-${tier.toLowerCase()}">${tier}</span>${baseline}`
        );
      }

      if (nextSr) {
        // Sign: calls go up to resistance (+), puts go down to support (-)
        const dSign = bias === 'bullish' ? '+' : '-';
        const dStr = srDistPct != null
          ? `(${dSign}${(srDistPct * 100).toFixed(2)}%)`
          : '';
        const _atrAmber = atrMultiple != null && atrMultiple > 1.0;
        const aStr = atrMultiple != null
          ? (_atrAmber
              ? `· <span style="color:#eda100">${atrMultiple.toFixed(2)} ATR</span>`
              : `· ${atrMultiple.toFixed(2)} ATR`)
          : '';
        parts.push(
          [`next R $${nextSr.price.toFixed(2)}`, dStr, aStr].filter(Boolean).join(' ')
        );
      }

      if (parts.length) {
        headerHtml = `<div class="chain-sr-header">${parts.join('<span class="chain-hdr-sep">  </span>')}</div>`;
      }
    }

    // ── Table rows ──────────────────────────────────────────────────────────
    const rows = strikes.map((s, i) => {
      // @TP1 cell: BS-projected % gain to next SR. Not clickable; never wired to an order.
      let tp1Cell  = '—';
      let tp1Class = '';
      if (!tp1Greyed && s.tp1_pct != null) {
        const sign = s.tp1_pct >= 0 ? '+' : '';
        tp1Cell = `${sign}${Math.round(s.tp1_pct)}%`;
        if (tierBaselinePct != null) {
          // Green = SR is not the binding constraint; amber = would hit resistance before typical move.
          tp1Class = s.tp1_pct >= tierBaselinePct ? ' tp1-green' : ' tp1-amber';
        }
      }

      return `
<tr data-idx="${i}" class="${s.is_target ? 'chain-atm' : ''}">
  <td><span class="chain-badge ${s.badge}">${s.badge}</span> $${s.strike}</td>
  <td>${s.delta.toFixed(2)}</td>
  <td>${s.ask.toFixed(2)}</td>
  <td>${s.bid.toFixed(2)}</td>
  <td>${s.iv > 0 ? (s.iv * 100).toFixed(0) + '%' : '—'}</td>
  <td class="chain-at">${_atCellHtml(s)}</td>
  <td class="chain-tp1${tp1Class}">${tp1Cell}</td>
</tr>`;
    }).join('');

    chainBody.innerHTML = headerHtml + `
<table class="chain-table${tp1Greyed ? ' chain-tp1-greyed' : ''}${chainAtPrice == null ? ' chain-at-off' : ''}">
  <thead>
    <tr>
      <th>${dirLabel}</th>
      <th>Δ</th>
      <th>Ask</th>
      <th>Bid</th>
      <th>IV</th>
      <th class="chain-at"></th>
      <th>@TP1</th>
    </tr>
  </thead>
  <tbody>${rows}</tbody>
</table>`;

    _setAtHead(chainBody.querySelector('table.chain-table'));

    const cockpitEl = document.getElementById('chainCockpit');
    if (cockpitEl && !opts.preserveCockpit) cockpitEl.innerHTML = '';

    // Click-to-select a row (arms the contract for order entry)
    chainBody.querySelectorAll('table tbody tr').forEach((row, i) => {
      row.addEventListener('click', () => _chainSelectStrike(i));
      // Hover → that strike's breakeven on the chart (calls strike + mid, puts strike − mid)
      row.addEventListener('mouseenter', () => {
        if (window.CockpitChart) window.CockpitChart.setBreakeven(_strikeBreakeven(strikes[i], bias));
      });
      row.addEventListener('mouseleave', () => {
        if (window.CockpitChart) window.CockpitChart.setBreakeven(null);
      });
    });

    // If preserveCockpit (expand from compact strip), mark the currently armed row
    if (opts.preserveCockpit && armedContract) {
      chainBody.querySelectorAll('table tbody tr').forEach((row, i) => {
        if (strikes[i] && strikes[i].strike === armedContract.strike) {
          row.classList.add('chain-selected');
        }
      });
    }

    // Scroll ATM row into view so the center strike is always visible
    const atmRow = chainBody.querySelector('tr.chain-atm');
    if (atmRow) atmRow.scrollIntoView({ block: 'center', behavior: 'smooth' });
    _ospRender();
  }

  // Select chain strike i (chainLastStrikesData, set by every full renderChain): the chain
  // row click and the Order-panel strike picker both arm through here.
  function _chainSelectStrike(i) {
    const d = chainLastStrikesData;
    if (!d || !d.strikes || !d.strikes[i]) return;
    const chainBody = document.getElementById('chainBody');
    if (chainBody) chainBody.querySelectorAll('table tbody tr').forEach((r, j) => r.classList.toggle('chain-selected', j === i));
    armContract(d.strikes[i], d.bias);
    _ospRender();
  }

  // ── "@ price" column (chart click → /api/chain?at_price=) ───────────────────
  // Display only: projected contract value / % if the stock were at the chart's @ price
  // (same BS projection as @TP1). Never wired to an order.
  function _atCellHtml(s) {
    if (chainAtPrice == null) return '';
    if (s._atFor !== chainAtPrice) return '<span class="chain-at-wait">…</span>';
    if (s.at_value == null) return '—';
    let h = '$' + Number(s.at_value).toFixed(2);
    if (s.at_pct != null) {
      const p = Number(s.at_pct);
      h += ` <span class="chain-at-pct ${p >= 0 ? 'up' : 'dn'}">${p >= 0 ? '+' : ''}${Math.round(p)}%</span>`;
    }
    return h;
  }

  function _setAtHead(table) {
    if (!table) return;
    table.classList.toggle('chain-at-off', chainAtPrice == null);
    const th = table.querySelector('thead th.chain-at');
    if (!th) return;
    if (chainAtPrice == null) { th.textContent = '@'; return; }
    th.innerHTML = `@ ${_esc(chainAtPrice.toFixed(2))} <button type="button" class="chain-at-clear" title="Clear @ price">✕</button>`;
    th.querySelector('.chain-at-clear').addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (window.CockpitChart) window.CockpitChart.setAtPrice(null);   // fires _onChartAtPrice(null)
      else { chainAtPrice = null; _refreshAtColumn(); }
    });
  }

  function _paintAtCells() {
    const chainBody = document.getElementById('chainBody');
    const data = chainLastStrikesData;
    if (!chainBody || !data) return;
    chainBody.querySelectorAll('table.chain-table tbody tr[data-idx]').forEach(tr => {
      const s = data.strikes[+tr.dataset.idx];
      const td = tr.querySelector('td.chain-at');
      if (s && td) td.innerHTML = _atCellHtml(s);
    });
    _ospRender();
  }

  function _onChartAtPrice(p) {
    const next = (typeof p === 'number' && p > 0) ? p : null;
    if (next === chainAtPrice) return;
    chainAtPrice = next;
    _refreshAtColumn();
  }

  // Refetch the chain on screen with at_price and fill only the @ column in place, so
  // the armed contract, selection and scroll position are untouched.
  async function _refreshAtColumn() {
    const chainBody = document.getElementById('chainBody');
    const table = chainBody && chainBody.querySelector('table.chain-table');
    const data = chainLastStrikesData;
    _setAtHead(table);
    if (chainAtPrice == null) {
      chainAtSeq++;
      if (data) data.strikes.forEach(s => { delete s.at_value; delete s.at_pct; delete s._atFor; });
      _paintAtCells();
      return;
    }
    const lp = chainLastParams;
    // No table on screen (armed → compact strip) still fetches: expanding re-renders from
    // chainLastStrikesData and must find the values there.
    if (!data || !lp || lp.ticker !== chainTicker) return;              // next loadChain carries at_price
    _paintAtCells();                                                    // "…" while loading
    const seq = ++chainAtSeq, want = chainAtPrice;
    try {
      const params = new URLSearchParams({
        ticker: lp.ticker, expiry: lp.expiry, bias: lp.bias,
        price: chainCurrentPrice || lp.price, n_strikes: 30, at_price: want.toFixed(2),
      });
      const res = await apiFetch(`/api/chain?${params}`);
      if (seq !== chainAtSeq || want !== chainAtPrice || lp !== chainLastParams) return;   // superseded
      const byStrike = new Map((res.strikes || []).map(r => [Number(r.strike), r]));
      for (const s of data.strikes) {
        const r = byStrike.get(Number(s.strike));
        s.at_value = r && r.at_value != null ? r.at_value : null;
        s.at_pct   = r && r.at_pct   != null ? r.at_pct   : null;
        s._atFor   = want;
      }
      _paintAtCells();
    } catch (err) {
      console.warn('[chain] @ price refetch failed:', err && err.message ? err.message : err);
      if (seq !== chainAtSeq) return;
      for (const s of data.strikes) { s.at_value = null; s.at_pct = null; s._atFor = want; }
      _paintAtCells();
    }
  }

  // watchlist direction is the "long" | "short" enum from alerts/watchlist_board.py:38.
  // It is NOT "bull"/"bear"/"bullish"/"bearish" — testing for those silently returns
  // false on every short setup. Five call sites drifted; this is the only test.
  function _isShortSetup(direction) {
    return String(direction || '').toLowerCase().startsWith('short');
  }

  function _updateDirectionWarning() {
    const warnEl   = document.getElementById('chainDirWarning');
    if (!warnEl) return;

    const biasEl   = document.getElementById('chainBias');
    const wlRow    = watchlistDataCache.find(r => r.ticker === chainTicker);
    const setupDir = wlRow?.direction;   // undefined when ticker has no watchlist row

    if (!setupDir) { warnEl.textContent = ''; return; }

    const selectedIsBull = biasEl.value === 'bullish';
    const setupIsBull    = !_isShortSetup(setupDir);

    if (selectedIsBull === setupIsBull) { warnEl.textContent = ''; return; }

    const selected = selectedIsBull ? 'CALLS' : 'PUTS';
    const setup    = setupIsBull    ? 'LONG'  : 'SHORT';
    warnEl.textContent = `⚠ ${selected} selected · setup is ${setup}`;
  }

  function _activateOrderTab() {
    document.getElementById('tabOrder')?.classList.add('active');
    document.getElementById('tabPositions')?.classList.remove('active');
    document.getElementById('tabHistory')?.classList.remove('active');
    const ordView  = document.getElementById('orderView');
    const posBody  = document.getElementById('positionsBody');
    const histView = document.getElementById('historyView');
    if (ordView)   ordView.style.display   = '';
    if (posBody)   posBody.style.display   = 'none';
    if (histView)  histView.style.display  = 'none';
    const orderPh  = document.getElementById('orderPlaceholder');
    if (orderPh)   orderPh.style.display   = 'none';
    const posMeta  = document.getElementById('positionsMeta');
    if (posMeta)   posMeta.textContent     = '';
    // Order tab now visible → switch the armed quote to the 5s cadence right away.
    if (armedContract) { refreshArmedQuote(); _scheduleArmedQuote(); }
  }

  function _onPayoutTab() {
    const t = document.querySelector('#cockpitProjTabs .cpt-tab.active');
    return !!(t && t.dataset.tab === 'payout');
  }

  function _activateCockpitProjTab(tab) {
    document.querySelectorAll('#cockpitProjTabs .cpt-tab').forEach(b => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    const asOfEl = document.getElementById('cockpitPayoutAsOf');
    const qty    = Math.max(1, parseInt((document.getElementById('chainQty') || {}).value, 10) || 1);
    if (tab === 'payout') {
      renderPayoutCurve(payoutCurveCache, qty);
    } else {
      if (matrixProjCache) {
        const wrapEl = document.getElementById('cockpitProjWrap');
        const verdEl = document.getElementById('cockpitVerdict');
        const tgt    = parseFloat((document.getElementById('cockpitTarget') || {}).value) || chainCurrentPrice;
        renderProjectionMatrix(matrixProjCache.levels, matrixProjCache.projResults, qty, wrapEl, verdEl, tgt);
      }
    }
  }

  async function armContract(strike, bias) {
    _stopArmedQuoteLoops();
    if (window.SVGrid) window.SVGrid.closePanel();   // read-only grid panel (js/grid.js)
    _ocoButtonRefreshFn = null;
    armedContract = { ...strike, bias };
    _updateCenterLayout();
    _feedArmedToChart();
    const _isCall = bias === 'bullish';
    chainArmedCloudLevels = (srLevelsCache?.cloud_levels || []).map(c => ({
      label: c.label,
      price: _isCall ? Math.min(c.ema_short, c.ema_long) : Math.max(c.ema_short, c.ema_long),
      type:  'cloud',
      role:  _isCall ? 'support' : 'resistance',
    })).filter(c => c.price > 0);
    // Context (underlying / day range / IV / DTE) every 30s; live bid/ask via the fast loop.
    _armedRefreshTimer = setInterval(() => {
      if (armedContract && !document.hidden) refreshArmedContext();
    }, QUOTE_SLOW_MS);
    _scheduleArmedQuote();

    const chainBody    = document.getElementById('chainBody');
    const chainCockpit = document.getElementById('chainCockpit');
    const chainPanelEl = document.querySelector('.dash-chain-panel');
    chainCockpit.innerHTML = '';

    const dir = bias === 'bullish' ? 'call' : 'put';
    const sym = strike.symbol || `${chainTicker} $${strike.strike}${dir[0].toUpperCase()} ${strike.expiration}`;
    const ask = parseFloat(strike.ask);
    const bid = parseFloat(strike.bid) || 0;
    const iv  = parseFloat(strike.iv)  || 0;
    const dte = parseInt(strike.dte,10) || 0;

    const _remAtr  = chainAtr > 0 && chainDayRange != null ? Math.max(0, chainAtr - chainDayRange) : 0;
    const _srUp    = srLevelsCache?.overhead_swings?.[0] ?? srLevelsCache?.round_above ?? null;
    const _srDn    = srLevelsCache?.underfoot_swings?.[0] ?? srLevelsCache?.round_below ?? null;
    const _seedUp  = _srUp  ?? (_remAtr > 0 ? chainCurrentPrice + _remAtr : chainCurrentPrice * 1.0025);
    const _seedDn  = _srDn  ?? (_remAtr > 0 ? chainCurrentPrice - _remAtr : chainCurrentPrice * 0.9975);
    const defaultTarget = chainCurrentPrice > 0 ? (bias === 'bullish' ? _seedUp : _seedDn).toFixed(2) : '';
    const _srcUp   = _srUp  ? 'seed · overhead SR' : (_remAtr > 0 ? 'seed · ATR reach' : 'seed · above spot');
    const _srcDn   = _srDn  ? 'seed · support SR'  : (_remAtr > 0 ? 'seed · ATR reach' : 'seed · below spot');
    const targetSrc = chainCurrentPrice > 0 ? (bias === 'bullish' ? _srcUp : _srcDn) : 'enter target';

    // ── Compact strip — collapse chain body to armed ± 2 neighbors ───────────
    if (chainPanelEl && chainLastStrikesData) {
      const allStrikes = chainLastStrikesData.strikes;
      const armedIdx   = allStrikes.findIndex(s => s.strike === strike.strike);
      const start      = Math.max(0, armedIdx - 2);
      const end        = Math.min(allStrikes.length - 1, armedIdx + 2);
      const neighbors  = allStrikes.slice(start, end + 1);

      chainBody.innerHTML = `
<div class="chain-compact-strip">
  <div class="chain-compact-strikes">
    ${neighbors.map((s, ni) => {
      const isArmed = s.strike === strike.strike;
      return `
    <div class="chain-compact-item${isArmed ? ' chain-compact-armed' : ' chain-compact-neighbor'}" data-idx="${start + ni}">
      <span class="chain-badge ${s.badge}">${s.badge}</span>
      <span>$${s.strike}</span>
    </div>`;
    }).join('')}
  </div>
  <button class="chain-expand-btn" id="chainExpandBtn" title="Restore full chain table">⤢ Expand chain</button>
</div>`;

      chainPanelEl.classList.add('chain-collapsed');

      // Neighbor chips re-arm directly from cached strike data (cache path —
      // no /api/chain/quote call at click time; armContract handles quote refresh internally)
      chainBody.querySelectorAll('.chain-compact-neighbor').forEach(chip => {
        chip.addEventListener('click', () => {
          const idx = parseInt(chip.dataset.idx, 10);
          const s   = chainLastStrikesData && chainLastStrikesData.strikes[idx];
          if (s) armContract(s, chainLastStrikesData.bias);
        });
      });
    }

    // Hide structural levels block while cockpit matrix is showing
    const structEl = document.getElementById('levelsStructural');
    if (structEl) structEl.style.display = 'none';

    // ── Centre column (Blocks A, C, D, E, F) — stays in #chainCockpit ──────
    const _qlMid = bid > 0 ? optionMid(bid, ask) : null;
    const _qlSp  = _qlMid != null ? (ask - bid) / _qlMid : null;
    const _qlSpHtml = _qlSp == null
      ? '<span id="cqlSpread" class="cql-spread-muted">—</span>'
      : _qlSp > 0.40
        ? `<span id="cqlSpread" class="cql-spread-warn"><i class="ti ti-alert-triangle" style="color:var(--warning)"></i> ${(_qlSp * 100).toFixed(0)}%</span>`
        : `<span id="cqlSpread" class="cql-spread-muted">${(_qlSp * 100).toFixed(0)}%</span>`;
    const _initQuoteLine =
      `bid $<span id="cqlBid">${bid > 0 ? bid.toFixed(2) : '—'}</span>` +
      ` · mid $<span id="cqlMid">${_qlMid != null ? _qlMid.toFixed(2) : '—'}</span>` +
      ` · ask $<span id="cqlAsk">${ask.toFixed(2)}</span>` +
      ` · ${_qlSpHtml}`;

    const centreHtml = `
<div class="chain-armed" id="chainArmed">
  <div class="cockpit-top-row">
    <div class="cockpit-top-left">
      <div class="cockpit-header">
        <div class="cockpit-header-left">
          <span class="cockpit-symbol">${sym}</span>
          <span class="cockpit-meta" id="cockpitMeta">${dir.toUpperCase()} · ask $${ask.toFixed(2)} · ${dte}DTE${iv > 0 ? ' · IV ' + (iv * 100).toFixed(0) + '%' : ''}<span class="cockpit-quote-age" id="cockpitQuoteAge"></span></span>
        </div>
        <button class="cockpit-refresh-btn" id="cockpitRefreshBtn" title="Re-fetch live quote + projection">↻</button>
      </div>
      <div class="cockpit-quote-line" id="cockpitQuoteLine">${_initQuoteLine}</div>
      <!-- Projection target -->
      <div class="cockpit-qty-target-row">
        <span class="chain-cost-label">Target $</span>
        <input class="cockpit-target-input" id="cockpitTarget" type="number" step="0.01" value="${defaultTarget}" placeholder="0.00">
        <button class="cockpit-apply-btn" id="cockpitApplyTarget">→</button>
        <span class="cockpit-target-src" id="cockpitTargetSrc">${targetSrc}</span>
      </div>
    </div>
    <div class="cockpit-top-right" id="cockpit5_12Grid" style="display:none"></div>
  </div>

  <!-- ATR banner lives outside the scroll region — rendered separately from the table -->
  <div id="cockpitAtrBanner"></div>

  <!-- R:R premium number line — renders from matrixProjCache, no fetch -->
  <div id="cockpitRrLine" style="display:none"></div>

  <!-- Projection grid (read-only, js/grid.js) — toggle + panel below the R:R line -->
  <div class="svg-grid-bar"><button type="button" class="svg-grid-toggle" id="cockpitGridToggle"
    aria-haspopup="dialog">Grid</button></div>

  <!-- MATRIX / PAYOUT tab strip — flex-shrink:0, no vertical cost -->
  <div class="cockpit-proj-tabs" id="cockpitProjTabs">
    <button class="cpt-tab active" data-tab="matrix">MATRIX</button>
    <button class="cpt-tab" data-tab="payout">PAYOUT</button>
    <select class="cpt-asof" id="cockpitPayoutAsOf" style="display:none"></select>
  </div>

  <!-- Scrollable matrix / payout SVG — flex:1 1 auto -->
  <div class="cockpit-proj-wrap" id="cockpitProjWrap">
    <div class="dash-placeholder" style="padding:0.25rem 0">Loading projection…</div>
  </div>

  <div class="cockpit-verdict" id="cockpitVerdict" style="display:none"></div>
</div>`;

    // ── Right column (identity + Sections 1 + 3) — injected into #orderFormMount
    const rightHtml = `
<div class="cockpit-order-identity">
  <span class="cockpit-order-symbol">${sym}</span>
  <span class="cockpit-order-meta">${dir.toUpperCase()} · ${strike.strike} · ${dte}DTE</span>
</div>

  <!-- ─── 1. ORDER BASICS ─────────────────────────────────────────── -->
  <div class="cockpit-levels-section">
    <div class="cockpit-section-hd">1. Order Basics</div>

    <!-- Limit price mode + resolved price + bid/ask -->
    <div class="cockpit-limit-row">
      <span class="cockpit-section-label">limit price</span>
      <div class="cockpit-level-btns" id="cockpitEntryModeBtns">
        <button class="cockpit-level-btn active" data-entry-mode="auto">Auto</button>
        <button class="cockpit-level-btn" data-entry-mode="take_ask">Ask</button>
        <button class="cockpit-level-btn" data-entry-mode="your_price">Yours</button>
      </div>
      <span class="cockpit-resolved-price" id="cockpitResolvedPrice">—</span>
      <span class="cockpit-bid-ask" id="cockpitBidAskDisplay">${bid > 0 ? `bid ${bid.toFixed(2)} / ask ${ask.toFixed(2)}` : `ask ${ask.toFixed(2)}`}</span>
    </div>

    <!-- Your price field (revealed only when mode=Yours) -->
    <div id="cockpitEntryPriceRow" style="display:none; align-items:center; gap:0.4rem; margin-top:0.3rem;">
      <span class="cockpit-section-label">Premium $</span>
      <input type="number" id="cockpitEntryPriceInput" class="cockpit-target-input"
             min="0.01" step="0.01" placeholder="0.00">
    </div>

    <!-- Max slippage over the displayed ask: Auto/Ask limit = ask × (1 + slip), floored to tick;
         Yours must not exceed it. Server re-quotes and prompts (price_moved) if the live ask
         is above the limit actually sent, i.e. the order would not fill immediately. -->
    <div style="display:flex; align-items:center; gap:0.4rem; margin-top:0.3rem;">
      <span class="cockpit-section-label">max slip</span>
      <input type="number" id="cockpitMaxSlipInput" class="cockpit-target-input"
             min="1" max="50" step="1" value="${ENTRY_MAX_SLIP_DEFAULT_PCT}" style="width:3.6rem">
      <span class="cockpit-section-label">% over ask</span>
      <span id="cockpitSlipCapNote" style="font-size:0.53rem;color:var(--text-muted)"></span>
    </div>

    <!-- Quantity + quick-set chips + TIF chip -->
    <div class="cockpit-qty-row">
      <span class="cockpit-section-label">quantity</span>
      <div class="cockpit-qty-chips" id="cockpitQtyChips">
        <button class="cockpit-qty-chip" type="button" data-qty="1">1</button>
        <button class="cockpit-qty-chip" type="button" data-qty="2">2</button>
        <button class="cockpit-qty-chip" type="button" data-qty="5">5</button>
        <button class="cockpit-qty-chip" type="button" data-qty="10">10</button>
      </div>
      <input class="chain-qty-input" id="chainQty" type="number" min="1" max="20" value="2">
      <span class="cockpit-section-label" style="margin-left:0.4rem">tif</span>
      <div id="cockpitTifChips" style="display:flex;gap:0.12rem">
        <button class="cockpit-qty-chip active" type="button" data-tif="day">DAY</button>
        <button class="cockpit-qty-chip" type="button" data-tif="gtc">GTC</button>
      </div>
      <span id="cockpitTifNote" style="font-size:0.53rem;color:var(--text-muted)"></span>
    </div>

    <div class="cockpit-entry-sublabels">
      <span class="cockpit-entry-sublabel" id="cockpitEntrySublabel">limit order · day</span>
      <span class="cockpit-entry-sublabel">limit only · no live quote = no order (never market)</span>
    </div>
  </div>

  <!-- ─── 3. EXIT STRATEGY ────────────────────────────────────────── -->
  <div class="cockpit-levels-section">
    <div class="cockpit-section-hd">3. Exit Strategy</div>
    <div class="cockpit-inline-row" style="margin-bottom:0.14rem">
      <span class="cockpit-section-label">strategy</span>
      <select id="cockpitExitLayerSelect" class="chain-select" style="flex:1">
        <option value="default">Default</option>
        <option value="tight_trail">Tight trail</option>
        <option value="cloud_break">Cloud break</option>
        <option value="oco_bracket">OCO bracket</option>
      </select>
    </div>
    <!-- Per-layer content rendered by _updateBrokerBotCols -->
    <div class="cockpit-broker-bot-cols">
      <div class="cockpit-broker-col" id="cockpitBrokerCol">
        <div class="cockpit-col-hd">Rests at broker</div>
        <div class="cockpit-col-sub">survives the bot dying</div>
        <div class="cockpit-col-items" id="cockpitBrokerContent"></div>
        <div id="cockpitOcoPriceStale" class="cockpit-oco-price-stale" style="display:none"></div>
      </div>
      <div class="cockpit-bot-col">
        <div class="cockpit-col-hd">Bot watches</div>
        <div class="cockpit-col-sub">dies if the droplet dies</div>
        <div class="cockpit-col-items" id="cockpitBotContent"></div>
      </div>
    </div>
    <div id="cockpitOcoBotCaption" class="cockpit-oco-caption" style="display:none">bot exits suppressed while bracket rests</div>
    <!-- Hidden spans kept for _updateOcoHints compatibility -->
    <span id="cockpitOcoTpHint" style="display:none"></span>
    <span id="cockpitOcoStopHint" style="display:none"></span>
  </div>

  <div class="cockpit-summary-block" id="cockpitSummaryBlock">
    <div class="cockpit-summary-single" id="cockpitSumRiskRow">
      <span class="cockpit-sum-item">cost <span class="cockpit-summary-val" id="chainCost">${fmtPrice(ask * 2 * 100)}</span></span>
      <span class="cockpit-sum-sep">·</span>
      <span class="cockpit-sum-item">max loss <span class="cockpit-summary-val" id="chainMaxLoss">—</span><span class="cockpit-sum-gaps" id="cockpitCostIfGaps"></span></span>
      <span class="cockpit-sum-sep">·</span>
      <span class="cockpit-sum-item">B/E <span class="cockpit-summary-val" id="cockpitBE">—</span><span class="cockpit-be-sub" id="cockpitBESub"></span></span>
      <span class="cockpit-sum-risk-wrap"><span class="cockpit-sum-risk-label">⚠ risk left </span><span class="cockpit-summary-val" id="cockpitSumRisk">—</span></span>
    </div>
    <div class="cockpit-provenance">est. from limit · server uses actual fill</div>
  </div>

  <div class="cockpit-actions">
    <button class="chain-open-btn" id="chainOpenBtn">
      Open Position
      <span class="pos-preview-tag">gated by kill-switch</span>
    </button>
  </div>
`;

    chainCockpit.innerHTML = centreHtml;

    const orderFormMount = document.getElementById('orderFormMount');
    if (!orderFormMount) {
      console.error('[armContract] #orderFormMount missing — ORDER tab HTML not injected. Stale dashboard.html?');
      chainCockpit.innerHTML += '<p style="color:var(--danger);padding:0.5rem 0">Order panel failed to mount — reload the page.</p>';
      return;
    }
    orderFormMount.innerHTML = rightHtml;

    _activateOrderTab();
    _ospRender();

    // Initialise per-layer broker/bot readout and entry display with current armed state
    _updateBrokerBotCols('default');
    _updateEntryDisplay();

    // Wire expand-chain button (lives in the compact strip, not in the cockpit)
    const expandBtn = document.getElementById('chainExpandBtn');
    if (expandBtn) {
      expandBtn.addEventListener('click', () => {
        if (chainLastStrikesData) {
          renderChain(
            chainLastStrikesData.strikes,
            chainLastStrikesData.bias,
            chainLastStrikesData.srCtx,
            { preserveCockpit: true }
          );
        }
      });
    }

    // Qty → update all display fields + re-render active proj view if cached
    document.getElementById('chainQty').addEventListener('input', () => {
      _updateEntryDisplay();
      if (cockpitExitLayer === 'oco_bracket') _updateOcoPnl();
      const qty = Math.max(1, parseInt(document.getElementById('chainQty').value, 10) || 1);
      if (matrixProjCache) {
        if (!_onPayoutTab()) {
          const wrapEl = document.getElementById('cockpitProjWrap');
          const verdEl = document.getElementById('cockpitVerdict');
          const tgt    = parseFloat(document.getElementById('cockpitTarget').value) || chainCurrentPrice;
          renderProjectionMatrix(matrixProjCache.levels, matrixProjCache.projResults, qty, wrapEl, verdEl, tgt);
        }
        renderRrLine(matrixProjCache.levels, matrixProjCache.projResults, qty);
      }
      if (_onPayoutTab() && payoutCurveCache) renderPayoutCurve(payoutCurveCache, qty);
    });

    // Qty chips — cosmetic shortcuts; write to #chainQty and fire its existing input handler.
    // Active chip class tracks whichever chip matches the current value.
    const _qtyChipsEl = document.getElementById('cockpitQtyChips');
    const _qtyInpEl   = document.getElementById('chainQty');
    function _syncQtyChips() {
      const v = _qtyInpEl.value;
      _qtyChipsEl.querySelectorAll('.cockpit-qty-chip').forEach(c => {
        c.classList.toggle('active', c.dataset.qty === v);
      });
    }
    _qtyChipsEl.addEventListener('click', e => {
      const btn = e.target.closest('[data-qty]');
      if (!btn) return;
      _qtyInpEl.value = btn.dataset.qty;
      _qtyInpEl.dispatchEvent(new Event('input', { bubbles: true }));
    });
    _qtyInpEl.addEventListener('input', _syncQtyChips);
    _syncQtyChips();

    // Entry price mode buttons — reset to AUTO on each arm, persist within session
    cockpitEntryMode = 'auto';
    // Exit layer is STICKY across arms. It used to reset to 'default' on every arm
    // (new strike/ticker), silently dropping a chosen OCO — the 2026-12-16 QQQ entry
    // went out with no bracket that way. Last choice persists (localStorage).
    cockpitExitLayer = (() => {
      try {
        const v = localStorage.getItem('sv_cockpit_exit_layer');
        return ['default', 'tight_trail', 'cloud_break', 'oco_bracket'].includes(v) ? v : 'default';
      } catch (_) { return 'default'; }
    })();
    {
      const _sel = document.getElementById('cockpitExitLayerSelect');
      if (_sel) _sel.value = cockpitExitLayer;
      // _updateBrokerBotCols(cockpitExitLayer) runs further down, after the OCO-panel `let`s
      // (_ocoTpStash, _ocoLvlStash, _ocoPanelDirty) are declared. Calling it here hit their
      // temporal dead zone for oco_bracket (ReferenceError) and aborted armContract before
      // the Open Position click handler was attached — every entry after the first did nothing.
    }
    _tif             = 'day';
    _maxSlipPct      = ENTRY_MAX_SLIP_DEFAULT_PCT;
    document.getElementById('cockpitMaxSlipInput').addEventListener('input', e => {
      const v = parseFloat(e.target.value);
      // Server accepts (0, 50]; ignore out-of-range input until it is valid.
      if (v > 0 && v <= 50) { _maxSlipPct = v; _updateEntryDisplay(); }
    });
    document.getElementById('cockpitEntryModeBtns').addEventListener('click', e => {
      const btn = e.target.closest('[data-entry-mode]');
      if (!btn) return;
      document.querySelectorAll('#cockpitEntryModeBtns .cockpit-level-btn')
        .forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      cockpitEntryMode = btn.dataset.entryMode;
      document.getElementById('cockpitEntryPriceRow').style.display =
        cockpitEntryMode === 'your_price' ? 'flex' : 'none';
      _updateEntryDisplay();
    });

    // your_price input — live-update resolved price, max loss, B/E as user types
    document.getElementById('cockpitEntryPriceInput').addEventListener('input', _updateEntryDisplay);

    // Exit-layer select — update broker/bot readout; _updateBrokerBotCols handles OCO wiring
    document.getElementById('cockpitExitLayerSelect').addEventListener('change', e => {
      cockpitExitLayer = e.target.value;
      try { localStorage.setItem('sv_cockpit_exit_layer', cockpitExitLayer); } catch (_) {}
      _updateBrokerBotCols(cockpitExitLayer);
    });

    // TIF toggle — DAY/GTC chips; DTE-driven guard: 0DTE disables GTC, 1DTE warns on select
    {
      const _tifChips  = document.querySelectorAll('#cockpitTifChips .cockpit-qty-chip');
      const _tifNoteEl = document.getElementById('cockpitTifNote');
      const _gtcChip   = document.querySelector('#cockpitTifChips [data-tif="gtc"]');
      const _subEl     = document.getElementById('cockpitEntrySublabel');

      if (dte === 0) {
        // GTC is functionally identical to DAY on 0DTE — block it entirely
        _gtcChip.disabled      = true;
        _gtcChip.style.opacity = '0.35';
        _gtcChip.style.cursor  = 'not-allowed';
        if (_tifNoteEl) _tifNoteEl.textContent = 'GTC = DAY today';
      }
      // dte === 1: chips enabled; warning fires on select below
      // dte >= 2: no guard needed

      _tifChips.forEach(btn => {
        btn.addEventListener('click', () => {
          if (btn.disabled) return;
          _tif = btn.dataset.tif;
          _tifChips.forEach(c => c.classList.toggle('active', c === btn));
          if (_subEl) _subEl.textContent = `limit order · ${_tif}`;
          if (_tifNoteEl && dte !== 0) {
            if (dte === 1 && _tif === 'gtc') {
              _tifNoteEl.style.color = 'var(--amber, #f59e0b)';
              _tifNoteEl.textContent = 'GTC rests to next session';
            } else {
              _tifNoteEl.style.color = 'var(--text-muted)';
              _tifNoteEl.textContent = '';
            }
          }
        });
      });
    }

    function _updateOcoHints() {
      const tpInp    = document.getElementById('cockpitOcoTpInput');
      const tpHint   = document.getElementById('cockpitOcoTpHint');
      const stopHint = document.getElementById('cockpitOcoStopHint');
      if (!tpInp) return;
      // Use resolved limit as base; fall back to ask when displayPrice is null (AUTO, no bid)
      const { displayPrice } = _resolveEntryPrice();
      const base      = displayPrice != null ? displayPrice : (armedContract ? armedContract.ask : 0);
      if (base <= 0) return;
      const derivedTp = +(base * _tpMult(EXIT_TP_PCT)).toFixed(2);
      const derivedSl = +(base * _slMult()).toFixed(2);
      tpInp.placeholder    = `${derivedTp}`;
      if (tpHint)   tpHint.textContent   = `blank = server default ≈$${derivedTp} (est. from limit; server uses actual fill)`;
      if (stopHint) stopHint.textContent = `Stop: ≈$${derivedSl} (est. from limit; server uses actual fill — override with stop_price)`;
    }

    // Per-layer broker/bot readout — replaces _updateLayerSubtitle.
    // OCO bracket: creates TP/stop inputs inside the broker column and wires their listeners.
    // The three non-OCO layers render with amber treatment (nothing rests at broker).
    // _ocoTpStash: last-selected TP price string — stashed on layer-switch via the hidden input.
    // _ocoLvlStash: last-selected level label (e.g. 'UF1', '×1.50') — primary restore key for
    //   SR button active state across layer-switches and 30s button re-renders.
    // Both reset on next armContract call (declared in armContract's scope).
    let _ocoTpStash   = null;
    let _ocoLvlStash  = null;
    _ocoStopStash     = null;  // reset per arm; declared in outer scope (read by _updateOcoPnl)
    // Set to true on any user interaction with the OCO panel; suppresses the 30s timer
    // re-render so an active form is never silently rebuilt under the user's hands.
    // Resets to false after placement, and naturally on next armContract call.
    let _ocoPanelDirty = false;
    let _ocoDirtyAt    = 0;    // epoch ms when panel first went dirty; 0 = not dirty
    function _setOcoDirty() {
      if (!_ocoPanelDirty) { _ocoPanelDirty = true; _ocoDirtyAt = Date.now(); }
      const el = document.getElementById('cockpitOcoPriceStale');
      if (el) {
        const mins = _ocoDirtyAt ? Math.floor((Date.now() - _ocoDirtyAt) / 60000) : 0;
        el.textContent = mins > 0
          ? `prices held · ${mins}m · re-arm to refresh`
          : 'prices held · re-arm to refresh';
        el.style.display = '';
      }
    }
    function _clearOcoDirty() {
      _ocoPanelDirty = false;
      _ocoDirtyAt    = 0;
      const el = document.getElementById('cockpitOcoPriceStale');
      if (el) el.style.display = 'none';
    }
    // A level button has been selected → the armed TP (_ocoTpStash / TP input) is frozen.
    // Background refreshes may update button labels but never the armed value.
    function _ocoLevelArmed() {
      return !!(_ocoLvlStash && _ocoLvlStash !== '×1.50' && _ocoLvlStash !== 'custom' && _ocoTpStash);
    }
    // Inline "Level repriced: $X → $Y [Use new price]" notice. Reads the freshest projection
    // (_rrProfitSide) for the selected level; writes ONLY to the notice element. The button
    // is the only path by which a background reprice can change the armed TP.
    function _updateOcoRepriceNote() {
      const el = document.getElementById('cockpitOcoRepriceNote');
      if (!el) return;
      const hide = () => { el.style.display = 'none'; el.innerHTML = ''; };
      if (!_ocoLevelArmed()) return hide();
      const armed = parseFloat(_ocoTpStash);
      const hit   = (_rrProfitSide || []).find(d => (d.lvl.label || '?') === _ocoLvlStash);
      const fresh = hit && hit.value != null ? +hit.value.toFixed(2) : null;
      if (!(armed > 0) || fresh == null) return hide();
      if (Math.abs(fresh - armed) <= Math.max(0.05, armed * 0.02)) return hide();
      el.innerHTML =
        `Level repriced: $${armed.toFixed(2)} → $${fresh.toFixed(2)} ` +
        `<button type="button" class="cockpit-level-btn" id="cockpitOcoUseNewTp">Use new price</button>`;
      el.style.display = '';
      document.getElementById('cockpitOcoUseNewTp').addEventListener('click', () => {
        _setOcoDirty();
        _ocoTpStash = fresh.toFixed(2);
        const inp = document.getElementById('cockpitOcoTpInput');
        if (inp) inp.value = _ocoTpStash;
        hide();
        _updateOcoPnl();
      });
    }
    function _updateBrokerBotCols(layer) {
      const brokerEl     = document.getElementById('cockpitBrokerContent');
      const botEl        = document.getElementById('cockpitBotContent');
      const brokerCol    = document.getElementById('cockpitBrokerCol');
      const brokerBotCols = brokerCol ? brokerCol.parentElement : null;
      const captionEl    = document.getElementById('cockpitOcoBotCaption');
      if (!brokerEl || !botEl) return;

      // Stash typed TP before innerHTML replacement destroys the input.
      // Stop is intentionally NOT stashed here — cockpitOcoStopVal gets a seeded default on
      // every _updateOcoPnl() call, so reading prevStopEl.value would conflate the default
      // with a user-typed override. _ocoStopStash is set only by the user-input listeners.
      const prevTpEl = document.getElementById('cockpitOcoTpInput');
      if (prevTpEl && prevTpEl.value) _ocoTpStash = prevTpEl.value;

      const nothing = `<div class="cockpit-col-nothing">nothing — bot-held only</div>`;
      const botDefault = `
        <div class="cockpit-col-item">tp1 / tp2</div>
        <div class="cockpit-col-item">trail arm +35% · BE +5% · width 0.10</div>
        <div class="cockpit-col-item">hard stop · stall exit</div>
        <div class="cockpit-col-item">opt floor · dollar cap · time exits</div>`;

      if (brokerCol)    brokerCol.classList.remove('cockpit-broker-accent');
      if (brokerBotCols) brokerBotCols.classList.remove('cockpit-broker-bot-cols--oco');
      if (captionEl)    captionEl.style.display = 'none';
      // Re-enable on every layer switch; oco_bracket block applies checkbox gate below.
      const _openBtn = document.getElementById('chainOpenBtn');
      if (_openBtn) _openBtn.disabled = false;

      if (layer === 'default') {
        brokerEl.innerHTML = nothing;
        botEl.innerHTML    = botDefault;
      } else if (layer === 'tight_trail') {
        brokerEl.innerHTML = nothing;
        botEl.innerHTML    = `
          <div class="cockpit-col-item">tp1 / tp2</div>
          <div class="cockpit-col-item">trail arm +30% · BE +5% · width 0.08 flat</div>
          <div class="cockpit-col-item">hard stop · <s>stall exit</s></div>
          <div class="cockpit-col-item">opt floor · dollar cap · time exits</div>`;
      } else if (layer === 'cloud_break') {
        brokerEl.innerHTML = nothing;
        botEl.innerHTML    = `
          <div class="cockpit-col-item">cloud break (10 m close through fast cloud)</div>
          <div class="cockpit-col-item">0.08 trail backstop · <s>stall exit</s></div>
          <div class="cockpit-col-item">opt floor · dollar cap · time exits</div>`;
      } else if (layer === 'oco_bracket') {
        if (brokerCol)    brokerCol.classList.add('cockpit-broker-accent');
        if (brokerBotCols) brokerBotCols.classList.add('cockpit-broker-bot-cols--oco');
        const curAsk = armedContract ? armedContract.ask : 0;
        const sl     = curAsk > 0 ? +(curAsk * _slMult()).toFixed(2) : '';

        // Build SR-level TP buttons from hoisted _rrProfitSide.
        // entry via _resolveEntryPrice() — same call used by _updateOcoHints (line below).
        const { displayPrice: _btEntry } = _resolveEntryPrice();
        const _lvls = (_rrProfitSide || []).slice(0, 7);
        const _srBtns = _lvls.map(d => {
          const canPrice = d.value != null;
          const lbl      = d.lvl.label || '?';
          if (canPrice) {
            const pct    = _btEntry > 0
              ? `${d.value >= _btEntry ? '+' : ''}${((d.value / _btEntry - 1) * 100).toFixed(0)}%`
              : '';
            return `<button class="cockpit-level-btn cockpit-oco-tp-btn" type="button"
                      data-lvl-label="${lbl}" data-lvl-price="${d.value}"
                    ><span class="oco-btn-lbl">${lbl}</span
                    ><span class="oco-btn-val">$${d.value.toFixed(2)}</span
                    ><span class="oco-btn-pct">${pct}</span></button>`;
          } else {
            return `<button class="cockpit-level-btn cockpit-oco-tp-btn" type="button"
                      data-lvl-label="${lbl}" disabled
                    ><span class="oco-btn-lbl">${lbl}</span
                    ><span class="oco-btn-val oco-btn-val--unpriced">prices at open</span></button>`;
          }
        }).join('');
        // ×1.50 fallback — always present; blank tp_price → server computes from actual fill
        const _defTp  = _btEntry > 0 ? `$${(_btEntry * _tpMult(EXIT_TP_PCT)).toFixed(2)}` : '—';
        const _defBtn = `<button class="cockpit-level-btn cockpit-oco-tp-btn cockpit-oco-tp-btn--default" type="button"
                           data-lvl-label="×1.50"
                         ><span class="oco-btn-lbl">×1.50 default</span
                         ><span class="oco-btn-val">${_defTp}</span
                         ><span class="oco-btn-pct oco-btn-pct--est">+${EXIT_TP_PCT}% est</span></button>`;

        brokerEl.innerHTML = `
          <label class="cockpit-oco-check"><input type="checkbox" id="cockpitOcoSlCheck" checked> stop-loss</label>
          <div style="display:flex;align-items:center;gap:0.28rem;margin:0.1rem 0">
            <input type="number" class="cockpit-target-input" id="cockpitOcoStopVal"
                   min="0.01" step="0.01" style="width:68px">
            <input type="number" class="cockpit-target-input" id="cockpitOcoStopPct"
                   min="1" max="99" step="1" style="width:40px" title="stop loss %">
            <span style="font-size:0.66rem;color:var(--text-muted)">%</span>
            <span class="cockpit-oco-sub" id="cockpitOcoStopSub"></span>
          </div>
          <label class="cockpit-oco-check" style="margin-top:0.16rem"><input type="checkbox" id="cockpitOcoTpCheck" checked> take-profit — pick a level</label>
          <div class="cockpit-oco-tp-list">${_srBtns}${_defBtn}</div>
          <div style="display:flex;align-items:center;gap:0.3rem;margin-top:0.1rem">
            <span class="cockpit-section-label">TP price</span>
            <input type="number" id="cockpitOcoTpInput" class="cockpit-target-input"
                   min="0.01" step="0.01" style="width:68px">
            <span id="cockpitOcoTpPct" class="cockpit-oco-tp-pct"></span>
            <span class="cockpit-tif-sub" style="flex:1">SR fills · edit to adjust</span>
          </div>
          <div id="cockpitOcoRepriceNote" class="cockpit-tif-sub" style="display:none;margin-top:0.1rem"></div>
          <div class="cockpit-tif-row" style="margin-top:0.22rem">
            <span class="cockpit-section-label">tif (legs)</span>
            <span class="cockpit-field-chip">gtc</span>
            <span class="cockpit-tif-sub">level price = resting limit · ×1.50 = fill × 1.50</span>
          </div>`;
        botEl.innerHTML = '';
        if (captionEl) captionEl.style.display = '';

        // Wire click handlers — bind-time gate: return before addEventListener on disabled buttons.
        // A null-value (unpriced) level has disabled=true in HTML; no handler is ever attached.
        const tpInpEl = document.getElementById('cockpitOcoTpInput');
        brokerEl.querySelectorAll('.cockpit-oco-tp-btn').forEach(btn => {
          if (btn.disabled) return;   // bind-time gate — no handler on unpriced levels
          btn.addEventListener('click', () => {
            _setOcoDirty();
            const lbl   = btn.dataset.lvlLabel;
            const price = lbl === '×1.50' ? null : parseFloat(btn.dataset.lvlPrice);
            _ocoLvlStash = lbl;
            _ocoTpStash  = price != null ? price.toFixed(2) : null;
            if (tpInpEl) tpInpEl.value = price != null ? price.toFixed(2) : '';
            brokerEl.querySelectorAll('.cockpit-oco-tp-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            _updateOcoRepriceNote();
            _updateOcoPnl();
          });
        });

        // Direct TP field edit — clears button selection; ≤0 or blank reverts to ×1.50.
        if (tpInpEl) {
          tpInpEl.addEventListener('input', () => {
            _setOcoDirty();
            const val = parseFloat(tpInpEl.value);
            if (val > 0) {
              _ocoLvlStash = 'custom';
              _ocoTpStash  = String(val);
              brokerEl.querySelectorAll('.cockpit-oco-tp-btn').forEach(b => b.classList.remove('active'));
            } else {
              _ocoLvlStash = null;
              _ocoTpStash  = null;
              const _db = brokerEl.querySelector('.cockpit-oco-tp-btn[data-lvl-label="×1.50"]');
              if (_db) {
                brokerEl.querySelectorAll('.cockpit-oco-tp-btn').forEach(b => b.classList.remove('active'));
                _db.classList.add('active');
              }
            }
            _updateOcoRepriceNote();
            _updateOcoPnl();
          });
        }

        // Stop price ↔ pct bidirectional listeners
        const stopValInpEl = document.getElementById('cockpitOcoStopVal');
        const stopPctInpEl = document.getElementById('cockpitOcoStopPct');
        if (stopValInpEl) {
          stopValInpEl.addEventListener('input', () => {
            _setOcoDirty();
            const price = parseFloat(stopValInpEl.value);
            const { displayPrice } = _resolveEntryPrice();
            const base = displayPrice != null ? displayPrice : (armedContract ? armedContract.ask : 0);
            if (price > 0 && base > 0) {
              const pct = Math.max(1, Math.round((1 - price / base) * 100));
              if (stopPctInpEl) stopPctInpEl.value = pct;
              _ocoStopStash = price.toFixed(2);
            } else {
              _ocoStopStash = null;
            }
            _updateOcoPnl();
          });
        }
        if (stopPctInpEl) {
          stopPctInpEl.addEventListener('input', () => {
            _setOcoDirty();
            const pct = parseFloat(stopPctInpEl.value);
            const { displayPrice } = _resolveEntryPrice();
            const base = displayPrice != null ? displayPrice : (armedContract ? armedContract.ask : 0);
            if (pct > 0 && pct < 100 && base > 0) {
              const price = +(base * (1 - pct / 100)).toFixed(2);
              if (stopValInpEl && price > 0) stopValInpEl.value = price.toFixed(2);
              _ocoStopStash = price > 0 ? price.toFixed(2) : null;
            } else {
              _ocoStopStash = null;
            }
            _updateOcoPnl();
          });
        }

        // Restore last selection; fall back to ×1.50 if previous level is now unpriced or gone.
        const _allBtns = Array.from(brokerEl.querySelectorAll('.cockpit-oco-tp-btn'));
        if (_ocoLvlStash === 'custom' && _ocoTpStash) {
          // Restore custom-typed value — no button gets active class
          if (tpInpEl) tpInpEl.value = _ocoTpStash;
        } else {
          const _matchBtn = _ocoLvlStash
            ? _allBtns.find(b => b.dataset.lvlLabel === _ocoLvlStash && !b.disabled)
            : null;
          if (_ocoLevelArmed()) {
            // Armed TP is frozen: restore the armed value into the rebuilt input, never the
            // freshly projected button price. If the level is now unpriced or gone, keep the
            // armed value anyway (no fallback to ×1.50). Repricing surfaces via the notice.
            if (_matchBtn) _matchBtn.classList.add('active');
            if (tpInpEl) tpInpEl.value = _ocoTpStash;
            _updateOcoRepriceNote();
          } else if (_matchBtn) {
            _matchBtn.classList.add('active');
            const _rp = _matchBtn.dataset.lvlPrice;
            if (_rp && tpInpEl) tpInpEl.value = parseFloat(_rp).toFixed(2);
            _ocoTpStash = _rp ? parseFloat(_rp).toFixed(2) : null;
          } else {
            // No stash or previously selected level is now unpriced — default to ×1.50
            _ocoLvlStash = null;
            _ocoTpStash  = null;
            const _defBtnEl = _allBtns.find(b => b.dataset.lvlLabel === '×1.50');
            if (_defBtnEl) _defBtnEl.classList.add('active');
          }
        }

        _updateOcoPnl();

        // Tier 1 — both unchecked → disable Open Position (nothing to place).
        const _slChk = document.getElementById('cockpitOcoSlCheck');
        const _tpChk = document.getElementById('cockpitOcoTpCheck');
        const _syncOpenBtn = () => {
          if (_openBtn) _openBtn.disabled = !_slChk.checked && !_tpChk.checked;
        };
        if (_slChk) _slChk.addEventListener('change', () => { _setOcoDirty(); _syncOpenBtn(); });
        if (_tpChk) _tpChk.addEventListener('change', () => { _setOcoDirty(); _syncOpenBtn(); });
        _syncOpenBtn();
      }
    }
    // Let renderRrLine trigger an OCO button re-render when _rrProfitSide refreshes (30s cycle).
    // Captures this arm's _updateBrokerBotCols closure; cleared at next armContract call.
    _ocoButtonRefreshFn = () => {
      if (cockpitExitLayer !== 'oco_bracket') return;
      // Panel dirty: user is mid-form. Tick the stale-price age display but do not rebuild
      // the DOM — a background timer must not reset controls the user has touched.
      // The reprice notice is a separate element, so it may update without touching controls.
      if (_ocoPanelDirty) { _setOcoDirty(); _updateOcoRepriceNote(); return; }
      _updateBrokerBotCols('oco_bracket');
    };
    // Sticky exit layer (restored above) — render its broker/bot readout now that every
    // OCO-panel binding is initialised. Must stay before the Open Position handler is wired.
    _updateBrokerBotCols(cockpitExitLayer);

    // Target override apply
    document.getElementById('cockpitApplyTarget').addEventListener('click', () => {
      const tgt = parseFloat(document.getElementById('cockpitTarget').value);
      if (tgt > 0) {
        document.getElementById('cockpitTargetSrc').textContent = 'manual override';
        loadProjectionMatrix();
      }
    });
    // Also apply on Enter key in target input
    document.getElementById('cockpitTarget').addEventListener('keydown', e => {
      if (e.key === 'Enter') document.getElementById('cockpitApplyTarget').click();
    });

    // Cockpit refresh (↻): re-fetch live quote + context, then re-run matrix + payout curve
    document.getElementById('cockpitRefreshBtn').addEventListener('click', async () => {
      await Promise.all([refreshArmedContext(), refreshArmedQuote()]);
      loadProjectionMatrix();
      loadPayoutCurve();
    });

    // MATRIX / PAYOUT tab strip
    document.querySelectorAll('#cockpitProjTabs .cpt-tab').forEach(btn => {
      btn.addEventListener('click', () => _activateCockpitProjTab(btn.dataset.tab));
    });

    // Projection grid popout (read-only display). Reads the armed contract, qty, the
    // cockpit's live spot (chainCurrentPrice — same value the header/matrix use) and the
    // Target $ input; writes nothing. Target edits re-request after a 500 ms debounce.
    if (window.SVGrid) {
      const _gridTargetEl = document.getElementById('cockpitTarget');
      window.SVGrid.mountPanel(
        document.getElementById('cockpitGridToggle'),
        () => {
          if (!armedContract || !chainTicker) throw new Error('no armed contract');
          const qtyEl = document.getElementById('chainQty');
          const tgt   = _gridTargetEl ? parseFloat(_gridTargetEl.value) : NaN;
          return {
            mode:     'signal',
            contract: {
              ticker: chainTicker,
              strike: Number(armedContract.strike),
              expiry: armedContract.expiration,
              right:  armedContract.bias === 'bullish' ? 'call' : 'put',
            },
            qty: Math.max(1, parseInt(qtyEl ? qtyEl.value : '1', 10) || 1),
            ...(chainCurrentPrice > 0 ? { spot: chainCurrentPrice } : {}),
            ...(tgt > 0 ? { target_price: tgt } : {}),
          };
        },
        {
          title: `${chainTicker} ${armedContract.strike}${bias === 'bullish' ? 'C' : 'P'} ${armedContract.expiration}`,
          watch: [_gridTargetEl],
        },
      );
    }

    // Open Position button
    document.getElementById('chainOpenBtn').addEventListener('click', async () => {
      // Fresh quote first, so the modal shows (and ref_quote_ts carries) a current bid/ask.
      await refreshArmedQuote();
      const qty     = Math.max(1, parseInt(document.getElementById('chainQty').value, 10) || 1);
      const cpLabel = dir === 'call' ? 'CALL' : 'PUT';
      const bid     = armedContract.bid ?? 0;
      const ask     = armedContract.ask;

      // ── Spread preview (same thresholds as server, all modes: warn >40%, reject >60%) ──
      let spreadWarnHtml = '';
      if (!(bid > 0)) {
        spreadWarnHtml = `<span style="color:var(--danger,#e05);font-weight:600">⚠ No bid — server will reject this order (spread unbounded). Choose a different strike.</span><br>`;
      } else if (ask > 0) {
        const spreadPct = (ask - bid) / optionMid(bid, ask);
        if (spreadPct > 0.60) {
          spreadWarnHtml = `<span style="color:var(--danger,#e05);font-weight:600">⚠ Spread ${(spreadPct * 100).toFixed(0)}% — server will reject this order (&gt;60% limit). Choose a different strike.</span><br>`;
        } else if (spreadPct > 0.40) {
          spreadWarnHtml = `<span style="color:var(--warn-amber,#fa0)">⚠ Wide spread ${(spreadPct * 100).toFixed(0)}% — order may not fill promptly.</span><br>`;
        }
      }

      // ── Entry limit preview — recomputed again at Place Order (see onOk) ─────
      const { displayPrice: displayCostPrice } = _resolveEntryPrice();

      // your_price: validate that a price was actually typed before opening the modal
      if (cockpitEntryMode === 'your_price' && !(displayCostPrice > 0)) {
        const inp = document.getElementById('cockpitEntryPriceInput');
        if (inp) { inp.focus(); inp.setCustomValidity('Enter a valid premium price'); inp.reportValidity(); inp.setCustomValidity(''); }
        return;
      }

      // Live fields (cmq*): updated in place by _updateConfirmQuote() on every quote
      // refresh while the dialog is open; cmqAge counts up every second (_renderQuoteAge).
      const quoteHtml =
        `Quote: bid $<span id="cmqBid">${bid > 0 ? bid.toFixed(2) : '—'}</span>` +
        ` · mid $<span id="cmqMid">${bid > 0 ? optionMid(bid, ask).toFixed(2) : '—'}</span>` +
        ` · ask $<span id="cmqAsk">${ask.toFixed(2)}</span>` +
        ` <span id="cmqAge" class="cockpit-quote-age"></span><br>`;
      const entryPriceHtml = `<span id="cmqLimit">${_confirmEntryLimitHtml()}</span>`;
      const costHtml = `Est. cost: <strong id="cmqCost">${_confirmCostHtml(qty)}</strong><br>`;

      // ── Exit-layer resolution — derive from checkbox state ───────────────────
      let effectiveExitLayer = cockpitExitLayer;
      if (cockpitExitLayer === 'oco_bracket') {
        const _slChk = document.getElementById('cockpitOcoSlCheck');
        const _tpChk = document.getElementById('cockpitOcoTpCheck');
        // Missing elements default to true (full OCO) — conservative: prefer an unwanted stop
        // over silently dropping one. Log so a DOM regression is not invisible.
        if (!_slChk) console.warn('cockpitOcoSlCheck missing at OCO placement — defaulting slOn=true');
        if (!_tpChk) console.warn('cockpitOcoTpCheck missing at OCO placement — defaulting tpOn=true');
        const slOn = _slChk ? _slChk.checked : true;
        const tpOn = _tpChk ? _tpChk.checked : true;
        if      (slOn && tpOn) effectiveExitLayer = 'oco_bracket';
        else if (tpOn)         effectiveExitLayer = 'tp_only';
        else if (slOn)         effectiveExitLayer = 'stop_only';
        // neither → Tier 1 disabled the button; cannot reach here
      }

      // ── OCO / tp_only confirm-modal summary ──────────────────────────────────
      let ocoTpPayload;     // undefined → omit from body; server uses tp2_price (fill × 1.50)
      let ocoBracketHtml = '';
      // Render the exact number that body.tp_price will carry — no display rounding.
      const _tpExact = v => (Math.round(v * 100) / 100 === v ? v.toFixed(2) : String(v));
      if (effectiveExitLayer === 'oco_bracket') {
        const tpInp     = document.getElementById('cockpitOcoTpInput');
        const typed     = tpInp ? parseFloat(tpInp.value) : NaN;
        const derivedTp = +(ask * _tpMult(EXIT_TP_PCT)).toFixed(2);
        const derivedSl = +(ask * _slMult()).toFixed(2);
        if (typed > 0) ocoTpPayload = typed;
        const tpDisplay   = ocoTpPayload !== undefined
          ? `$${_tpExact(ocoTpPayload)} (${_ocoLvlStash && _ocoLvlStash !== '×1.50' ? _ocoLvlStash : 'selected'})`
          : `≈$${derivedTp.toFixed(2)} (est. from ask; server uses actual fill)`;
        const stopDisplay = _ocoStopStash
          ? `$${parseFloat(_ocoStopStash).toFixed(2)} (manual)`
          : `≈$${derivedSl.toFixed(2)} (est. from ask; server uses actual fill)`;
        ocoBracketHtml =
          `OCO bracket: TP <strong>${tpDisplay}</strong>, ` +
          `Stop <strong>${stopDisplay}</strong><br>`;
      } else if (effectiveExitLayer === 'tp_only') {
        const tpInp     = document.getElementById('cockpitOcoTpInput');
        const typed     = tpInp ? parseFloat(tpInp.value) : NaN;
        const derivedTp = +(ask * _tpMult(EXIT_TP_PCT)).toFixed(2);
        if (typed > 0) ocoTpPayload = typed;
        const tpDisplay = ocoTpPayload !== undefined
          ? `$${_tpExact(ocoTpPayload)} (${_ocoLvlStash && _ocoLvlStash !== '×1.50' ? _ocoLvlStash : 'selected'})`
          : `≈$${derivedTp.toFixed(2)} (est. from ask; server uses actual fill)`;
        ocoBracketHtml = `TP limit resting at broker: <strong>${tpDisplay}</strong> — no stop<br>`;
      }

      // Yours-mode price_moved choice pending: { liveAsk, typed }. Set by submit() on a
      // price_moved 409; consumed by the next OK ("Place at $Y") or Alt ("Rest at $X") click.
      let pendingYoursMove = null;
      // Duplicate-position prompt (same ticker + direction already held): the admin chose "Add
      // entry" — the retry carries ack_duplicate; the new entry gets its own position + bracket.
      let dupAck = false;
      // Hide the secondary button unless the result explicitly asks for it.
      const _withAltDefault = r => (r && r.altLabel) ? r : { ...(r || {}), hideAlt: true };

      const openModalOpts = {
        title:   `Open ${chainTicker} ${cpLabel}`,
        body:    spreadWarnHtml +
                 `<strong>${sym}</strong><br>` +
                 `Qty: <strong>${qty}</strong> contract${qty > 1 ? 's' : ''}<br>` +
                 quoteHtml +
                 `Entry limit: <strong>${entryPriceHtml}</strong><br>` +
                 costHtml +
                 ocoBracketHtml +
                 (['oco_bracket', 'tp_only', 'stop_only'].includes(effectiveExitLayer) ? '' :
                   `<span class="cockpit-no-broker-warn">⚠ NO broker-side stop or target — ` +
                   `exit strategy "${effectiveExitLayer}" is bot-managed only. ` +
                   `Choose "OCO bracket" in 3. Exit Strategy for a resting bracket.</span><br>`) +
                 `<br>` +
                 `<span style="color:var(--text-muted);font-size:0.68rem">` +
                 `Gated by kill-switch. Order goes to your active env (verify sandbox before first live use).</span>`,
        okLabel: 'Place Order',
        okClass: '',
        // Submit at the quote on screen. allowRest = Yours-mode "Rest at $X" choice
        // (server skips only the live_ask > limit check; everything else still applies).
        submit: async (setStatus, allowRest) => {
          // Recompute from the quote on screen NOW — not the values frozen at the
          // first click (background refresh / a price_moved confirm may have changed it).
          const bidNow = armedContract.bid ?? 0;
          const askNow = armedContract.ask;
          const { payload: limitNow, capPrice: capNow, overCap: overCapNow } = _resolveEntryPrice();

          // Spread guard, all modes — server rejects; spare the round-trip.
          if (!(bidNow > 0)) {
            setStatus('⚠ No bid — spread unbounded; the server will reject this order. Choose a different strike.', 'error');
            return;
          }
          const spreadNow = (askNow - bidNow) / optionMid(bidNow, askNow);
          if (spreadNow > 0.60) {
            setStatus(`Spread ${(spreadNow * 100).toFixed(0)}% exceeds the 60% limit — order would be rejected. Choose a different strike.`, 'error');
            return;
          }
          if (limitNow === undefined) {
            setStatus('No limit price — enter a price (Yours) or wait for a quote.', 'error');
            return;
          }
          if (overCapNow) {
            setStatus(
              `Your price $${limitNow.toFixed(2)} is more than ${_maxSlipPct}% above the ask ` +
              `$${askNow.toFixed(2)} (cap $${capNow.toFixed(2)}). Lower it or raise max slip.`,
              'error',
            );
            return;
          }
          // Stale quote: refresh and make the user confirm the new numbers — never send blind.
          const ageNow = _armedQuoteAge();
          if (!(ageNow <= ENTRY_QUOTE_MAX_AGE_S)) {
            setStatus('Refreshing quote…');
            await refreshArmedQuote();
            const { payload: lim2 } = _resolveEntryPrice();
            setStatus(
              `Quote was ${isFinite(ageNow) ? ageNow.toFixed(0) + 's old' : 'not timestamped'} — refreshed: ` +
              `bid $${(armedContract.bid ?? 0).toFixed(2)} / ask $${armedContract.ask.toFixed(2)}` +
              (lim2 != null ? ` → limit $${lim2.toFixed(2)}` : '') + '. Click Place Order to send at this quote.',
              'warn',
            );
            return { okLabel: 'Place Order' };
          }

          setStatus('Placing order…');
          try {
            const body = {
              ticker:           chainTicker,
              option_symbol:    armedContract.symbol,
              direction:        dir,
              strike:           armedContract.strike,
              expiry:           armedContract.expiration,
              qty,
              bid_price:        askNow,   // fallback entry price if no fill price is returned
              tif:              _tif,
              limit_price:      limitNow,
              ref_bid:          bidNow,
              ref_ask:          askNow,
              ref_quote_ts:     armedContract.quote_ts,
              max_slippage_pct: _maxSlipPct,
              entry_mode:       cockpitEntryMode,
            };
            if (allowRest) body.allow_rest = true;   // server accepts only with entry_mode your_price
            if (dupAck) body.ack_duplicate = true;   // admin confirmed: separate entry, own bracket
            // Always explicit — the server never has to infer "no bracket".
            body.exit_layer = effectiveExitLayer;
            if (ocoTpPayload !== undefined) {
              body.tp_price = ocoTpPayload;
            }
            if ((effectiveExitLayer === 'oco_bracket' || effectiveExitLayer === 'stop_only') && _ocoStopStash) {
              body.stop_price = parseFloat(_ocoStopStash);
            }
            // Stock level behind the TP (a picked level button, not ×1.50 / typed) + the option-stop
            // floor setting → bracket anchors (chart drift labels, manual Re-sync). Never change the order.
            if (effectiveExitLayer === 'oco_bracket' || effectiveExitLayer === 'tp_only') {
              const _hit = _ocoLvlStash && _ocoLvlStash !== '×1.50' && _ocoLvlStash !== 'custom'
                ? (_rrProfitSide || []).find(d => (d.lvl.label || '?') === _ocoLvlStash) : null;
              if (_hit && _hit.lvl && _hit.lvl.price > 0 && ocoTpPayload !== undefined) body.tp_stock = _hit.lvl.price;
            }
            if (effectiveExitLayer === 'oco_bracket' || effectiveExitLayer === 'stop_only') {
              body.stop_floor_pct = _stopFloorPct() / 100;
            }
            const result = await apiPost('/api/v1/orders/open', body);

            if (result.status === 'filled') {
              const priceStr = result.resolved_limit_price != null
                ? `$${result.resolved_limit_price.toFixed(2)}`
                : result.fill_price != null ? `$${result.fill_price.toFixed(2)}` : '';
              _clearOcoDirty();
              const bp = result.broker_protection || {};
              const bpOk = bp.status === 'PROTECTED';
              setStatus(
                `Filled${priceStr ? ` @ ${priceStr}` : ''} · position_id ${result.position_id} · ` +
                (bpOk ? `✓ ${bp.label}` :
                 `🚨 ${bp.status || 'UNVERIFIED'} — ${bp.reason || 'broker protection not confirmed'}`),
                bpOk ? 'ok' : 'error',
              );
            } else if (result.status === 'working') {
              const priceStr = result.limit_price != null
                ? ` at $${result.limit_price.toFixed(2)}`
                : '';
              setStatus(
                `Resting${priceStr} — will register when filled. ` +
                'Check Working Orders to monitor or cancel.',
                'ok',
              );
            } else if (result.status === 'registering') {
              // 202: filled at Tradier, booking failed server-side, handed to the
              // reconciler (first check within 30s). Order is LIVE: lock the button.
              setStatus(
                'Order live, registering — do NOT re-enter. ' +
                `Order ${result.order_id || ''} is filled at Tradier; the position will ` +
                'appear in Open Positions automatically (first check within 30s).',
                'warn',
              );
              return { lockOk: 'Order live — do not re-enter' };
            } else if (result.status === 'live_unrecorded') {
              // 202: order is live at Tradier but the server could not record it.
              setStatus(
                'Order LIVE at Tradier but NOT tracked — do NOT re-enter. ' +
                (result.order_id ? `Order ${result.order_id}. ` : '') +
                'Admin has been alerted; check Tradier.',
                'error',
              );
              return { lockOk: 'Order live — do not re-enter' };
            } else {
              setStatus(`Status: ${result.status} — ${result.detail || ''}`, 'ok');
            }
          } catch (err) {
            const d = err.data && err.data.detail;
            if (err.status === 409 && d && d.code === 'price_moved') {
              // Adopt the live quote as the new reference; the user must confirm.
              // No automatic retry — the next Place Order click resubmits at this quote.
              armedContract.bid          = d.live.bid;
              armedContract.ask          = d.live.ask;
              armedContract.quote_ts     = d.live.ts;   // server clock, same basis as /api/v1/quote
              _armedQuoteError           = null;
              _patchQuoteLine();
              _updateEntryDisplay();
              _updateConfirmQuote();
              _renderQuoteAge();
              const sign = d.pct_change >= 0 ? '+' : '';
              const moved = `You saw $${d.ref.ask.toFixed(2)}, now $${d.live.ask.toFixed(2)} ` +
                            `(${sign}${d.pct_change.toFixed(1)}%).`;
              if (cockpitEntryMode === 'your_price') {
                // Yours: two explicit choices — take the live ask, or rest the typed price.
                pendingYoursMove = { liveAsk: d.live.ask, typed: limitNow };
                setStatus(
                  `${moved} Your $${limitNow.toFixed(2)} would not fill now — ` +
                  `place at $${d.live.ask.toFixed(2)}, or rest at $${limitNow.toFixed(2)}?`,
                  'warn',
                );
                return { okLabel: `Place at $${d.live.ask.toFixed(2)}`,
                         altLabel: `Rest at $${limitNow.toFixed(2)}` };
              }
              // Auto / Ask: prompt-only.
              setStatus(`${moved} Place at $${d.live.ask.toFixed(2)}?`, 'warn');
              return { okLabel: 'Confirm' };
            }
            if (err.status === 409 && d && d.code === 'duplicate_position' && d.can_ack) {
              const held = (d.existing || []).map(x => `$${x.strike} ${x.expiry || ''} ×${x.contracts_open}`).join(', ');
              dupAck = true;
              setStatus(
                (d.same_contract
                  ? `You already hold this contract (${held}). Add it as a separate entry (scale-in)? `
                  : `You already hold a ${dir} on ${chainTicker} (${held}). Add this as a separate position? `) +
                'It gets its own bracket; the existing position is not changed.',
                'warn',
              );
              return { okLabel: d.same_contract ? 'Add entry (scale-in)' : 'Add position' };
            }
            if (err.status === 409 && d && d.code === 'stale_quote') {
              await refreshArmedQuote();
              setStatus(`${d.message} Quote refreshed — click Place Order to send at the new quote.`, 'warn');
              return { okLabel: 'Place Order' };
            }
            const msg = d && typeof d === 'object' ? (d.message || JSON.stringify(d)) : (d || err.message);
            setStatus(`Error: ${msg}`, 'error');
          }
        },
      };
      // OK: first click = Place Order; after a Yours-mode price_moved = "Place at $Y"
      // (the live ask becomes the typed price, then the same submit runs).
      openModalOpts.onOk = async (setStatus) => {
        if (pendingYoursMove && cockpitEntryMode === 'your_price') {
          const inp = document.getElementById('cockpitEntryPriceInput');
          if (inp) inp.value = pendingYoursMove.liveAsk.toFixed(2);
          _updateEntryDisplay();
        }
        pendingYoursMove = null;
        return _withAltDefault(await openModalOpts.submit(setStatus, false));
      };
      // Alt: only shown after a Yours-mode price_moved — "Rest at $X" (typed price kept).
      openModalOpts.onAlt = async (setStatus) => {
        if (!pendingYoursMove) return { hideAlt: true };
        pendingYoursMove = null;
        return _withAltDefault(await openModalOpts.submit(setStatus, true));
      };
      showConfirmModal(openModalOpts);
      // Live fields + stale gate start immediately; dialog open → 5s cadence.
      _updateConfirmQuote();
      _renderQuoteAge();
      _scheduleArmedQuote();
    });

    // Fetch live quote + context, then load projection matrix + payout curve on arm
    await Promise.all([refreshArmedContext(), refreshArmedQuote()]);
    _render5_12Cloud();
    loadProjectionMatrix();
    loadPayoutCurve();
  }

  // Resolves the entry limit price from current cockpitEntryMode, _maxSlipPct and armedContract.
  // Single source of truth for the formula — called by _updateEntryDisplay and at Place Order.
  //   payload      — limit_price sent to the server (always explicit now)
  //   displayPrice — expected fill used for cost / B/E / max-loss displays
  //   gatePrice    — spend-gate price; the server gates on limit_price (trading.py d2)
  //   capPrice     — ask × (1 + slip%); Yours above it is rejected (overCap)
  // Auto and Ask both send a marketable limit at the cap (expected fill ≈ ask).
  function _resolveEntryPrice() {
    const none = { payload: undefined, displayPrice: null, gatePrice: null, capPrice: null, overCap: false };
    if (!armedContract) return none;
    const ask = armedContract.ask;
    if (!(ask > 0)) return none;
    const capPrice = ask * (1 + _maxSlipPct / 100);
    if (cockpitEntryMode === 'auto' || cockpitEntryMode === 'take_ask') {
      const lim = _entryLimitFromAsk(ask, _maxSlipPct);
      return { payload: lim, displayPrice: ask, gatePrice: lim, capPrice, overCap: false };
    }
    const inp   = document.getElementById('cockpitEntryPriceInput');
    const typed = inp ? parseFloat(inp.value) : NaN;
    if (!(typed > 0)) return { ...none, capPrice };
    return { payload: typed, displayPrice: typed, gatePrice: typed, capPrice,
             overCap: typed > capPrice + 1e-9 };
  }

  // Updates resolved price, bid/ask, cost, max loss (entry × 30% × qty × 100), B/E, and
  // the spend gate warning. Called on: mode change, your_price input, qty change, quote refresh.
  // Accessible at outer-closure scope so refreshArmedQuote can call it directly.
  function _updateEntryDisplay() {
    if (!armedContract) return;
    const { payload, displayPrice, gatePrice, capPrice, overCap } = _resolveEntryPrice();
    const qty    = Math.max(1, parseInt((document.getElementById('chainQty') || {}).value, 10) || 1);
    const ask    = armedContract.ask;
    const bid    = armedContract.bid ?? 0;
    const isCall = armedContract.bias === 'bullish';
    const strike = parseFloat(armedContract.strike) || 0;
    const ticker = chainTicker || '';

    const priceEl = document.getElementById('cockpitResolvedPrice');
    if (priceEl) {
      priceEl.textContent = bid <= 0
        ? 'no bid'
        : payload != null ? `limit $${payload.toFixed(2)}` : '—';
    }
    const capEl = document.getElementById('cockpitSlipCapNote');
    if (capEl) {
      capEl.textContent = capPrice != null
        ? (overCap ? `⚠ above cap $${capPrice.toFixed(2)}` : `cap $${capPrice.toFixed(2)}`)
        : '';
      capEl.style.color = overCap ? 'var(--danger)' : 'var(--text-muted)';
    }

    const baEl = document.getElementById('cockpitBidAskDisplay');
    if (baEl) {
      baEl.textContent = bid > 0
        ? `bid ${bid.toFixed(2)} / ask ${ask.toFixed(2)}`
        : `ask ${ask.toFixed(2)}`;
    }

    const costEl    = document.getElementById('chainCost');
    const maxLossEl = document.getElementById('chainMaxLoss');
    const gapsEl    = document.getElementById('cockpitCostIfGaps');
    const beEl      = document.getElementById('cockpitBE');
    const beSubEl   = document.getElementById('cockpitBESub');

    if (displayPrice != null && displayPrice > 0) {
      const cost    = displayPrice * qty * 100;
      // Max loss = what you lose if stop fills at entry × 0.70 → (entry − stop) × qty × 100
      const maxLoss = displayPrice * 0.30 * qty * 100;
      const be      = isCall ? strike + displayPrice : strike - displayPrice;
      if (costEl)    costEl.textContent    = fmtPrice(cost);
      if (maxLossEl) maxLossEl.textContent = fmtPrice(maxLoss);
      if (gapsEl)    gapsEl.textContent    = ` · ${fmtPrice(cost)} if it gaps`;
      if (beEl)      beEl.textContent      = `$${be.toFixed(2)}`;
      if (beSubEl)   beSubEl.textContent   = ticker ? `${ticker} at expiry` : '';
    } else {
      if (costEl)    costEl.textContent    = fmtPrice(ask * qty * 100);
      if (maxLossEl) maxLossEl.textContent = '—';
      if (gapsEl)    gapsEl.textContent    = '';
      if (beEl)      beEl.textContent      = '—';
      if (beSubEl)   beSubEl.textContent   = '';
    }

    // Spend gate mirrors trading.py (d2): the server gates on limit_price in every mode.
    const gateCost = gatePrice != null ? gatePrice * qty * 100 : ask * qty * 100;
    _updateSummaryRisk(gateCost);

    // R:R line also depends on displayPrice — refresh it if matrix data is ready.
    if (matrixProjCache) {
      renderRrLine(matrixProjCache.levels, matrixProjCache.projResults, qty);
    }
    if (payoutCurveCache && _onPayoutTab()) {
      renderPayoutCurve(payoutCurveCache, qty);
    }
  }

  // Evaluates whether gate cost exceeds risk_left and styles the summary row accordingly.
  // Promoted to outer-closure scope so _updateEntryDisplay and future callers don't need
  // an inline twin in refreshArmedQuote.
  function _updateSummaryRisk(gateCost) {
    const riskEl = document.getElementById('cockpitSumRisk');
    const rowEl  = document.getElementById('cockpitSumRiskRow');
    if (!riskEl || !rowEl) return;
    if (lastRiskLeft == null) {
      riskEl.textContent = '—';
      rowEl.classList.remove('cockpit-summary-warn');
      return;
    }
    const overBudget = gateCost != null && gateCost > lastRiskLeft;
    rowEl.classList.toggle('cockpit-summary-warn', overBudget);
    riskEl.textContent = overBudget
      ? '$' + lastRiskLeft.toFixed(0) + ' — spend gate will reject'
      : '$' + lastRiskLeft.toFixed(0);
  }

  // Fetches /api/projection in range mode (lo=lower EMA, hi=upper EMA, n=3) and
  // populates #cockpit5_12Grid with the three cloud-level premiums and VS MID %.
  // Safe to call speculatively — hides the grid and returns silently on any missing data.
  async function _render5_12Cloud() {
    const grid = document.getElementById('cockpit5_12Grid');
    if (!grid || !armedContract || !chainTicker) return;

    const c512 = srLevelsCache?.cloud_levels?.find(c => c.label === '10m 5/12');
    if (!c512) { grid.style.display = 'none'; return; }

    const ema_s = c512.ema_short;
    const ema_l = c512.ema_long;
    const lo    = Math.min(ema_s, ema_l);
    const hi    = Math.max(ema_s, ema_l);
    if (hi <= lo) { grid.style.display = 'none'; return; }

    const optionType = armedContract.option_type
      || (armedContract.bias === 'bullish' ? 'call' : 'put');
    const bid = armedContract.bid ?? 0;
    const ask = armedContract.ask;
    const mid = bid > 0 ? optionMid(bid, ask) : ask;

    const params = new URLSearchParams({
      ticker:      chainTicker,
      strike:      armedContract.strike,
      expiry:      armedContract.expiration,
      option_type: optionType,
      iv:          armedContract.iv,
      premium:     ask,
      dte:         armedContract.dte,
      lo:          lo.toFixed(4),
      hi:          hi.toFixed(4),
      n:           3,
    });
    if (bid > 0)           params.set('bid',  bid);
    if (chainCurrentPrice > 0) params.set('spot', chainCurrentPrice);

    try {
      const proj = await apiFetch(`/api/projection?${params}`);
      if (!proj?.points || proj.points.length < 3) { grid.style.display = 'none'; return; }

      // points[0]=lo (lower EMA), points[1]=midpoint, points[2]=hi (upper EMA)
      const rows = [
        { label: 'upper', stock: proj.points[2].stock, prem: proj.points[2].values[0] },
        { label: 'mid',   stock: proj.points[1].stock, prem: proj.points[1].values[0] },
        { label: 'lower', stock: proj.points[0].stock, prem: proj.points[0].values[0] },
      ];

      const existingRows = grid.querySelectorAll('.cpc-row');
      if (existingRows.length === 3) {
        rows.forEach((r, i) => {
          const rowEl  = existingRows[i];
          const vsFrac = mid > 0 ? (r.prem - mid) / mid : 0;
          rowEl.querySelector('.cpc-stock').textContent = `$${r.stock.toFixed(2)}`;
          rowEl.querySelector('.cpc-prem').textContent  = fmtPrem(r.prem);
          const vsEl = rowEl.querySelector('.cpc-vs');
          vsEl.textContent = fmtPct(vsFrac * 100);
          vsEl.className   = `cpc-vs cpc-r ${vsFrac < 0 ? 'cpc-vs-neg' : 'cpc-vs-pos'}`;
        });
      } else {
        grid.innerHTML =
          `<div class="cpc-hdr"><span>10M 5/12 CLOUD</span><span>STOCK</span>` +
          `<span class="cpc-r">PREMIUM</span><span class="cpc-r">VS MID</span></div>` +
          rows.map(r => {
            const vsFrac = mid > 0 ? (r.prem - mid) / mid : 0;
            return `<div class="cpc-row">` +
              `<span class="cpc-lbl">${r.label}</span>` +
              `<span class="cpc-stock">$${r.stock.toFixed(2)}</span>` +
              `<span class="cpc-prem cpc-r">${fmtPrem(r.prem)}</span>` +
              `<span class="cpc-vs ${vsFrac < 0 ? 'cpc-vs-neg' : 'cpc-vs-pos'} cpc-r">` +
              `${fmtPct(vsFrac * 100)}</span>` +
              `</div>`;
          }).join('');
      }
      grid.style.display = '';
    } catch (err) {
      console.warn('[5/12 cloud] projection fetch failed:', err);
      grid.style.display = 'none';
    }
  }

  // Re-fetches the live quote for the armed contract from /api/chain/quote.
  // Updates armedContract.ask / .iv / .dte in place so subsequent projection
  // calls and the Open button use fresh data.
  // ── Armed-contract quote: fast live bid/ask + slow context ───────────────────
  //
  // refreshArmedQuote()   — bid/ask from /api/v1/quote/{symbol} (direct Tradier, no chain
  //                         cache). 5s while the Order tab or the entry confirm dialog is
  //                         visible, 30s otherwise, paused while document.hidden. One
  //                         request in flight at a time: a tick that finds one running is
  //                         skipped. Source of armedContract.quote_ts (→ ref_quote_ts).
  // refreshArmedContext() — underlying, day range / OHLC, IV, DTE from /api/chain/quote
  //                         every 30s. Never writes bid/ask (that data is chain-cached).
  const QUOTE_FAST_MS = 5000;
  const QUOTE_SLOW_MS = 30000;
  let _quoteLoopTimer     = null;   // setTimeout handle for the fast loop
  let _clockOffsetS       = 0;      // server_now − browser now, seconds (from the last quote)
  let _armedQuoteError    = null;   // last refresh failure text; cleared on success
  let _armedContextRefreshing = false;

  function _renderArmedMeta() {
    const metaEl = document.getElementById('cockpitMeta');
    if (!metaEl || !armedContract) return;
    const dir = armedContract.bias === 'bullish' ? 'CALL' : 'PUT';
    const ask = Number(armedContract.ask) || 0;
    const iv  = Number(armedContract.iv)  || 0;
    metaEl.innerHTML =
      `${dir} · ask $${ask.toFixed(2)} · ${armedContract.dte}DTE` +
      (iv > 0 ? ` · IV ${(iv * 100).toFixed(0)}%` : '') +
      ` <span class="cockpit-quote-age" id="cockpitQuoteAge"></span>`;
    _renderQuoteAge();
  }

  // Option-stop floor for manual Re-sync: % of the entry premium the stop may never go below,
  // sent with each OCO / stop-only entry and fixed there (server: bracket_anchors). 10–90, default 50.
  const STOP_FLOOR_LS = 'sv_stop_floor_pct';
  function _stopFloorPct() {
    let v = NaN;
    try { v = parseInt(localStorage.getItem(STOP_FLOOR_LS), 10); } catch (_) { /* storage blocked */ }
    return Number.isFinite(v) ? Math.min(90, Math.max(10, v)) : 50;
  }
  function _wireFloorSetting() {
    const inp = document.getElementById('fxFloorPct'), out = document.getElementById('fxFloorOut');
    if (!inp || !out || inp.__wired) return;
    inp.__wired = true;
    const sync = () => { inp.value = _stopFloorPct(); out.textContent = inp.value + '%'; };
    sync();
    inp.addEventListener('input', () => {
      const v = Math.min(90, Math.max(10, parseInt(inp.value, 10) || 50));
      try { localStorage.setItem(STOP_FLOOR_LS, String(v)); } catch (_) { /* storage blocked */ }
      out.textContent = v + '%';
    });
    document.getElementById('fxSettingsBtn')?.addEventListener('click', sync);
  }

  // Armed contract → chart-protect.js (option-estimate legend, strip "Armed" row). Same symbol
  // again = mid refresh only; a new strike re-fetches the model.
  function _feedArmedToChart() {
    if (!window.CockpitProtect) return;
    if (!armedContract || !armedContract.symbol) { window.CockpitProtect.setArmed(null); return; }
    const a = armedContract;
    const d = a.option_type || (a.bias === 'bullish' ? 'call' : 'put');
    const b = parseFloat(a.bid) || 0, k = parseFloat(a.ask) || 0;
    const ed = String(a.expiration || '').slice(5).replace('-', '/');
    window.CockpitProtect.setArmed({
      ticker: chainTicker, option_symbol: a.symbol, strike: a.strike, expiry: a.expiration, direction: d,
      label: `${chainTicker} ${ed} ${a.strike}${d === 'call' ? 'C' : 'P'}`,
      mid: b > 0 && k > 0 ? optionMid(b, k) : null,
    });
  }

  function _patchQuoteLine() {
    const _fBid = armedContract.bid ?? 0;
    const _fAsk = armedContract.ask;
    const _fMid = _fBid > 0 ? optionMid(_fBid, _fAsk) : null;
    _feedArmedToChart();
    const bidEl = document.getElementById('cqlBid');
    const midEl = document.getElementById('cqlMid');
    const askEl = document.getElementById('cqlAsk');
    const spEl  = document.getElementById('cqlSpread');
    if (bidEl) bidEl.textContent = _fBid > 0 ? _fBid.toFixed(2) : '—';
    if (midEl) midEl.textContent = _fMid != null ? _fMid.toFixed(2) : '—';
    if (askEl) askEl.textContent = _fAsk.toFixed(2);
    if (spEl && _fBid > 0 && _fAsk > 0 && _fMid != null) {
      const _sp = (_fAsk - _fBid) / _fMid;
      spEl.innerHTML  = _sp > 0.40
        ? `<i class="ti ti-alert-triangle" style="color:var(--warning)"></i> ${(_sp * 100).toFixed(0)}%`
        : `${(_sp * 100).toFixed(0)}%`;
      spEl.className  = `cql-spread ${_sp > 0.40 ? 'cql-spread-warn' : 'cql-spread-muted'}`;
    }
  }

  async function refreshArmedQuote() {
    if (!armedContract || !armedContract.symbol) return;
    if (_armedQuoteRefreshing) return;            // previous request still out → skip this tick
    _armedQuoteRefreshing = true;
    const forSymbol = armedContract.symbol;
    try {
      const fresh = await apiFetch(`/api/v1/quote/${encodeURIComponent(forSymbol)}`);
      // Contract may have been re-armed while the request was out.
      if (!armedContract || armedContract.symbol !== forSymbol) return;
      _clockOffsetS          = fresh.server_now - Date.now() / 1000;
      armedContract.bid      = fresh.bid;
      armedContract.ask      = fresh.ask;
      armedContract.quote_ts = fresh.quote_ts;   // → ref_quote_ts at Place Order
      _armedQuoteError       = null;

      _renderArmedMeta();
      _patchQuoteLine();
      _render5_12Cloud();                         // cloud premium block uses bid/ask
      _updateEntryDisplay();                      // resolved limit, cost, max loss, B/E, spend gate
      if (cockpitExitLayer === 'oco_bracket') _updateOcoPnl();
      _updateConfirmQuote();                      // live fields in an open entry dialog
    } catch (err) {
      _armedQuoteError = 'refresh failed';
      console.warn('[quote] refresh failed', err && err.message);
    } finally {
      _armedQuoteRefreshing = false;
      _renderQuoteAge();                          // also re-applies the stale gate
    }
  }

  async function refreshArmedContext() {
    if (!armedContract || !chainTicker || _armedContextRefreshing) return;
    _armedContextRefreshing = true;
    try {
      const optionType = armedContract.option_type ||
        (armedContract.bias === 'bullish' ? 'call' : 'put');
      const params = new URLSearchParams({
        ticker:      chainTicker,
        strike:      armedContract.strike,
        expiry:      armedContract.expiration,
        option_type: optionType,
        price:       chainCurrentPrice > 0 ? chainCurrentPrice : armedContract.strike,
      });
      const fresh = await apiFetch(`/api/chain/quote?${params}`);
      // Refresh day_range + OHLC split so ATR bar and Rem ATR column stay current.
      if (fresh.day_range   != null) chainDayRange    = fresh.day_range;
      if (fresh.day_open    != null) chainDayOpen     = fresh.day_open;
      if (fresh.day_high    != null) chainDayHigh     = fresh.day_high;
      if (fresh.day_low     != null) chainDayLow      = fresh.day_low;
      // Live underlying — null pre-market or on fetch failure; leave chainCurrentPrice unchanged then.
      if (fresh.underlying  != null) chainCurrentPrice = fresh.underlying;
      if (focusedTicker) renderLevels(focusedTicker);
      if (armedContract) {
        armedContract.iv  = fresh.iv;
        armedContract.dte = fresh.dte;
        _renderArmedMeta();
      }
    } catch (err) {
      console.warn('[quote] context refresh failed', err && err.message);
    } finally {
      _armedContextRefreshing = false;
    }
  }

  // ── Fast-loop scheduling ──
  function _orderTabVisible() {
    return !!document.getElementById('tabOrder')?.classList.contains('active');
  }
  function _entryConfirmOpen() {
    return !!document.getElementById('cmqAge') &&
           document.getElementById('confirmModal')?.style.display === 'flex';
  }
  function _quoteCadenceMs() {
    return (_orderTabVisible() || _entryConfirmOpen()) ? QUOTE_FAST_MS : QUOTE_SLOW_MS;
  }
  // (Re)start the fast loop. Cadence is re-read every tick, so switching tabs or opening
  // the confirm dialog takes effect on the next tick; callers that need it sooner call this.
  function _scheduleArmedQuote(delayMs) {
    clearTimeout(_quoteLoopTimer);
    _quoteLoopTimer = null;
    if (!armedContract || document.hidden) return;
    _quoteLoopTimer = setTimeout(() => {
      _scheduleArmedQuote();     // schedule next tick first → steady cadence
      refreshArmedQuote();       // no-op (skipped tick) if the previous request is still out
    }, delayMs ?? _quoteCadenceMs());
  }
  function _stopArmedQuoteLoops() {
    clearTimeout(_quoteLoopTimer);
    _quoteLoopTimer = null;
    if (_armedRefreshTimer) { clearInterval(_armedRefreshTimer); _armedRefreshTimer = null; }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { clearTimeout(_quoteLoopTimer); _quoteLoopTimer = null; return; }
    if (armedContract) {
      refreshArmedQuote();       // immediate refresh on return
      refreshArmedContext();
      _scheduleArmedQuote();
    }
  });

  // ── Quote age (counts up every second; server clock via _clockOffsetS) ──
  function _armedQuoteAge() {
    if (!armedContract || !(armedContract.quote_ts > 0)) return Infinity;
    return (Date.now() / 1000 + _clockOffsetS) - armedContract.quote_ts;
  }
  function _quoteAgeClass(age) {
    if (!(age <= ENTRY_QUOTE_MAX_AGE_S)) return 'age-stale';   // red: > 20s or unknown
    return age < 10 ? 'age-fresh' : 'age-aging';               // grey < 10s, amber 10–20s
  }
  function _quoteAgeText(age) {
    const base = isFinite(age) ? `${Math.max(0, age).toFixed(0)}s` : '—';
    return base + (_armedQuoteError ? ` (${_armedQuoteError})` : '');
  }
  function _renderQuoteAge() {
    const age = _armedQuoteAge();
    const cls = _quoteAgeClass(age);
    const el  = document.getElementById('cockpitQuoteAge');
    if (el) { el.textContent = ` · ${_quoteAgeText(age)}`; el.className = `cockpit-quote-age ${cls}`; }
    const mEl = document.getElementById('cmqAge');
    if (mEl) { mEl.textContent = `(${_quoteAgeText(age)} old)`; mEl.className = `cockpit-quote-age ${cls}`; }
    _applyStaleGate(age);
  }
  setInterval(() => { if (armedContract) _renderQuoteAge(); }, 1000);

  // Disable Place Order in the entry dialog while the quote is red; re-enabled by the
  // next fresh quote. Never overrides an in-flight action (busy) or a live-order lock.
  function _applyStaleGate(age = _armedQuoteAge()) {
    const ok = document.getElementById('confirmOk');
    if (!ok || !_entryConfirmOpen() || ok.dataset.busy || ok.dataset.locked) return;
    const stale = !(age <= ENTRY_QUOTE_MAX_AGE_S);
    ok.disabled = stale;
    ok.title    = stale ? `Quote over ${ENTRY_QUOTE_MAX_AGE_S}s old — waiting for a fresh quote` : '';
  }

  // ── Entry confirm dialog: live fields ──
  function _confirmEntryLimitHtml() {
    const ask = armedContract.ask;
    const { payload, capPrice, overCap } = _resolveEntryPrice();
    if (payload == null) {
      return `<span style="color:var(--danger,#e05);font-weight:600">⚠ No ask — no order will be placed.</span>`;
    }
    if (cockpitEntryMode === 'your_price') {
      return overCap
        ? `<span style="color:var(--danger,#e05);font-weight:600">$${payload.toFixed(2)} — above the ${_maxSlipPct}% cap ($${capPrice.toFixed(2)}); will be rejected</span>`
        : `$${payload.toFixed(2)} (your price — prompts if the live ask is above it; cap $${capPrice.toFixed(2)})`;
    }
    return `≤ $${payload.toFixed(2)} (ask $${ask.toFixed(2)} + max ${_maxSlipPct}% slippage)`;
  }
  function _confirmCostHtml(qty) {
    const { payload, displayPrice } = _resolveEntryPrice();
    if (displayPrice == null) return '— no limit price, no order will be placed';
    return fmtPrice(displayPrice * qty * 100) +
      (payload != null && payload !== displayPrice ? ` · max ${fmtPrice(payload * qty * 100)}` : '');
  }
  function _updateConfirmQuote() {
    if (!_entryConfirmOpen() || !armedContract) return;
    const bid = armedContract.bid ?? 0;
    const ask = armedContract.ask;
    const qty = Math.max(1, parseInt((document.getElementById('chainQty') || {}).value, 10) || 1);
    const set = (id, v, html = false) => {
      const el = document.getElementById(id);
      if (el) { if (html) el.innerHTML = v; else el.textContent = v; }
    };
    set('cmqBid', bid > 0 ? bid.toFixed(2) : '—');
    set('cmqMid', bid > 0 ? optionMid(bid, ask).toFixed(2) : '—');
    set('cmqAsk', ask.toFixed(2));
    set('cmqLimit', _confirmEntryLimitHtml(), true);
    set('cmqCost',  _confirmCostHtml(qty), true);
  }

  // Custom OCO stop price string; null → server uses sl_pct=30. Outer scope because
  // _updateOcoPnl (outer) reads it; armContract resets it and its listeners write it.
  let _ocoStopStash = null;

  // Promoted to outer-closure scope so refreshArmedQuote and _updateBrokerBotCols (inner)
  // both reach it without a shim. Only reads module-level variables and DOM elements.
  function _updateOcoPnl() {
    // Use resolved limit as base so stop/TP estimates match max loss and cost.
    // Falls back to ask only when displayPrice is null (AUTO with no bid).
    const { displayPrice } = _resolveEntryPrice();
    const curBase = displayPrice != null ? displayPrice : (armedContract ? armedContract.ask : 0);

    // Seed stop inputs before the PnL guard. PnL labels need curBase>0 (bid required for the
    // midpoint path), but the price/pct fields only need any non-zero ask — which is present
    // from chain data at arm time, even if bid hasn't loaded yet. refreshArmedQuote() also
    // calls _updateOcoPnl() after the fresh ask arrives, so a late-loading ask still re-seeds.
    const seedBase  = curBase > 0 ? curBase : (armedContract ? armedContract.ask : 0);
    const sl        = _ocoStopStash
      ? parseFloat(_ocoStopStash)
      : seedBase > 0 ? +(seedBase * _slMult()).toFixed(2) : 0;
    const stopValEl = document.getElementById('cockpitOcoStopVal');
    const stopPctEl = document.getElementById('cockpitOcoStopPct');
    if (seedBase > 0) {
      if (stopValEl && document.activeElement !== stopValEl) stopValEl.value = sl.toFixed(2);
      if (stopPctEl && document.activeElement !== stopPctEl)
        stopPctEl.value = Math.max(1, Math.round((1 - sl / seedBase) * 100));
    }

    if (curBase <= 0) return;
    const qty       = Math.max(1, parseInt((document.getElementById('chainQty') || {}).value, 10) || 1);
    const tpInp     = document.getElementById('cockpitOcoTpInput');
    const tpVal     = tpInp ? parseFloat(tpInp.value) : 0;
    const tp        = tpVal > 0 ? tpVal : +(curBase * _tpMult(EXIT_TP_PCT)).toFixed(2);
    const slPnl     = Math.round((sl - curBase) * qty * 100);
    const tpPnl     = Math.round((tp - curBase) * qty * 100);
    const tpPct     = Math.round((tp / curBase - 1) * 100);
    const stopSubEl = document.getElementById('cockpitOcoStopSub');
    const tpSubEl   = document.getElementById('cockpitOcoTpSub');
    if (stopSubEl) stopSubEl.textContent = `est −$${Math.abs(slPnl)}`;
    if (tpSubEl) {
      const pctStr = tpPct >= 0 ? `+${tpPct}%` : `−${Math.abs(tpPct)}%`;
      const dolStr = tpPnl >= 0 ? `+$${tpPnl}` : `−$${Math.abs(tpPnl)}`;
      tpSubEl.textContent = `${pctStr} · est ${dolStr}`;
      tpSubEl.style.color = tpPnl < 0 ? 'var(--danger, #ef4444)' : '';
    }
    const tpPctEl = document.getElementById('cockpitOcoTpPct');
    if (tpPctEl) {
      const rawVal = tpInp ? tpInp.value : '';
      if (rawVal && parseFloat(rawVal) > 0 && curBase > 0) {
        const pct = Math.round((parseFloat(rawVal) / curBase - 1) * 100);
        tpPctEl.textContent = pct >= 0 ? `+${pct}%` : `${pct}%`;
        tpPctEl.style.color = pct >= 0 ? '#22c55e' : 'var(--danger, #ef4444)';
      } else {
        tpPctEl.textContent = '';
      }
    }
  }

  // Mirror of trading.py:698-699. If those change, this must change with them.
  // tp_pct=50 / sl_pct=30 are the server's authoritative values; these are the
  // client-side derivations of the same numbers for display estimates only.
  // The server derives the real legs from the actual FILL, not from these.
  const EXIT_TP_PCT = 50;
  const EXIT_SL_PCT = 30;
  const _slMult  = ()    => 1 - EXIT_SL_PCT / 100;        // 0.70
  const _tpMult  = (pct) => 1 + pct / 100;                // 1.50 at pct=EXIT_TP_PCT

  // Confluence tolerance for display-only level merging (not a scored input).
  const CONFLUENCE_TOLERANCE_PCT = 0.0020; // 0.20% of price

  // Shared by renderProjectionMatrix (REM ATR column) and renderRrLine (S/R filter).
  // Returns null when ATR data absent (neutral — show all), Infinity when exhausted (all dim).
  function _remAtrDemand(lvlPrice) {
    if (!chainAtr || chainAtr <= 0 || chainDayRange == null) return null;
    const rem = Math.max(0, chainAtr - chainDayRange);
    if (chainDayRange / chainAtr >= 0.95 || rem <= 0) return Infinity;
    return Math.abs(lvlPrice - chainCurrentPrice) / rem * 100;
  }

  // Mirror of build_tiers() in tradebot/core/exit_strategy.py:45-75.
  // Display estimate only — the server rebuilds tiers from the actual fill.
  // qty 1 returns [] by design: tp1 collapses into tp2, no scale-out.
  function _buildTiersMirror(qty, entryPrice) {
    function _tier(n, pct) {
      return { n, pct, price: +(entryPrice * _tpMult(pct)).toFixed(2) };
    }
    if (qty === 1)  return [];
    if (qty === 2)  return [_tier(1, EXIT_TP_PCT * 0.5)];
    if (qty === 3)  return [_tier(1, EXIT_TP_PCT * 0.5), _tier(1, EXIT_TP_PCT)];
    if (qty === 4)  return [_tier(1, EXIT_TP_PCT * 0.5), _tier(1, EXIT_TP_PCT * 0.75), _tier(1, EXIT_TP_PCT)];
    if (qty === 5)  return [_tier(1, EXIT_TP_PCT * 0.5), _tier(1, EXIT_TP_PCT * 0.75), _tier(1, EXIT_TP_PCT)];
    if (qty === 6)  return [_tier(2, EXIT_TP_PCT * 0.5), _tier(2, EXIT_TP_PCT)];
    const n = Math.floor(qty / 3);
    return [_tier(n, EXIT_TP_PCT * 0.5), _tier(n, EXIT_TP_PCT)];
  }

  // Shared by renderRrLine (S/R ticks) and renderProjectionMatrix (LEVEL column).
  // Source of truth: loadProjectionMatrix label strings — see ABBREV map below.
  const ABBREV = {
    'All-time high':  'ATH',  '52-week high':   '52wH', 'Prior-day high': 'PDH',
    'Overhead 1':     'OH1',  'Overhead 2':     'OH2',  'Overhead 3':     'OH3',
    'Underfoot 1':    'UF1',  'Underfoot 2':    'UF2',  'Underfoot 3':    'UF3',
    'Round above':    '',     'Round below':    '',
    'Prior-day low':  'PDL',  'All-time low':   'ATL',  '52-week low':    '52wL',
    'Call Wall':      'C/W',  'Magnet':         'MAG',  'Put Wall':       'P/W',
    'Target':         'TGT',  'Current':        'CUR',  'Strike':         'K',
    'Breakeven':      'B/E',
  };
  function srAbbrev(lvl) {
    if (lvl.srLabel !== undefined)
      return [ABBREV[lvl.srLabel], ABBREV[lvl.gexLabel]].filter(Boolean).join('+');
    return Object.prototype.hasOwnProperty.call(ABBREV, lvl.label) ? ABBREV[lvl.label] : '';
  }

  // Colour a structural/marker level by role. Shared by renderRrLine and renderProjectionMatrix.
  // Callers must map their own field names to (role, stockPrice) explicitly.
  // Strip palette (css/dashboard.css): support #26a69a · resistance #ef5350 · fused #94a3b8.
  function srColor(role, stockPrice) {
    if (role === 'resistance')  return '#ef5350';   // strip red
    if (role === 'support')     return '#26a69a';   // strip teal-green
    if (role === 'current')     return '#2a78d6';
    if (role === 'strike')      return '#9085e9';
    if (role === 'breakeven')   return '#eda100';
    if (role === 'round')       return stockPrice > chainCurrentPrice ? '#1baf7a' : '#64748b';
    if (role === 'call_wall' || role === 'magnet' || role === 'put_wall')
                                return '#94a3b8';   // strip fused gray — GEX, not structural S/R
    return 'var(--text-muted)';                     // unhandled role — reads as absent
  }

  // Assigns item.stagger (bool) for items sorted by ascending x-position.
  // Any adjacent pair closer than minGapPx pixels alternates between stagger=false and true.
  // Resets to false after any gap >= minGapPx. Shared by renderRrLine and renderPayoutCurve.
  function _assignStagger(items, getX, minGapPx) {
    if (minGapPx == null) minGapPx = 60;
    let prevX = -Infinity, flip = false;
    items.forEach(item => {
      const x = getX(item);
      if (x - prevX < minGapPx) { flip = !flip; item.stagger = flip; }
      else                      { flip = false;  item.stagger = false; }
      prevX = x;
    });
  }

  // Maximum ATR demand % for a level to extend the axis.  Controls axis width only —
  // visibility is decided by the resulting [minP, maxP] bounds.
  const REACH_PCT = 100;

  // Renders the R:R premium number line between #cockpitAtrBanner and #cockpitProjWrap.
  // Reads matrixProjCache for below-axis S/R levels; derives exits from _resolveEntryPrice().
  // No fetch — updates whenever renderProjectionMatrix updates, same data, same moment.
  // 0DTE caveat: below-axis option prices are intrinsic only (projection endpoint T≤0 guard).
  function renderRrLine(levels, projResults, qty) {
    const el = document.getElementById('cockpitRrLine');
    if (!el) return;
    if (!levels || !projResults) { el.style.display = 'none'; return; }

    // ── Pre-compute projection values — needed for SR-based TP selection ─────
    // Hoisted above displayPrice gate: _lvlStock needs only levels/projResults/
    // chainCurrentPrice — no bid. OCO buttons populate pre-session (bid unavailable).
    const _asOfEl = document.getElementById('cockpitPayoutAsOf');
    const _hIdx   = _asOfEl ? (parseInt(_asOfEl.value, 10) || 0) : 0;
    const _lvlStock = levels.map((lvl, i) => {
      if (!lvl.price) return null;
      const _pr = projResults[i];
      const _nr = _pr && _pr.rows && _pr.rows[_hIdx];
      const value = (_nr && _nr.value != null) ? _nr.value : null;
      return { lvl, value, demand: _remAtrDemand(lvl.price) };
    }).filter(Boolean);
    // Tier 2: subset with a projection value — session-gated.
    const _lvlValued = _lvlStock.filter(d => d.value != null);

    // ── SR-based TP selection ─────────────────────────────────────────────────
    const _optType = armedContract
      ? (armedContract.option_type || (armedContract.bias === 'bullish' ? 'call' : 'put'))
      : 'call';
    const _isCall = _optType === 'call';

    // Profit-side structural levels, nearest first; exclude marker roles (Current, Strike, etc.).
    // Uses _lvlStock so SR levels resolve even pre-session when projection values are null.
    const _profitSide = _lvlStock
      .filter(d => d.lvl.type !== 'marker'
        && (_isCall ? d.lvl.price > chainCurrentPrice : d.lvl.price < chainCurrentPrice))
      .sort((a, b) => _isCall
        ? a.lvl.price - b.lvl.price    // ascending for calls — nearest overhead first
        : b.lvl.price - a.lvl.price);  // descending for puts — nearest underfoot first
    // Expose to OCO panel; call refresh hook so buttons update on every renderRrLine (incl. 30s).
    _rrProfitSide = _profitSide;
    if (_ocoButtonRefreshFn) _ocoButtonRefreshFn();

    const { displayPrice } = _resolveEntryPrice();
    if (!displayPrice || displayPrice <= 0) {
      const reason = cockpitEntryMode === 'auto'
        ? 'No bid — switch to Ask or Your Price to see R:R line'
        : '';
      if (reason) {
        el.innerHTML = `<div class="rrl-no-price">${reason}</div>`;
        el.style.display = '';
      } else {
        el.style.display = 'none';
      }
      return;
    }

    const entry  = displayPrice;
    const sl     = +(entry * _slMult()).toFixed(2);
    const rDenom = entry - sl;

    function fmtR(price) {
      if (rDenom <= 0) return '';
      const r = (price - entry) / rDenom;
      return (r >= 0 ? '+' : '') + r.toFixed(1) + 'R';
    }

    const _tp1Cand = _profitSide[0] || null;
    const _tp1Val  = _tp1Cand ? _tp1Cand.value : null;
    // TP2: when values exist, require ≥1.20× TP1 option value to skip same-shelf levels.
    // When values are null (pre-session), fall back to second-nearest by stock proximity.
    const _tp2Cand = _tp1Cand
      ? (_tp1Val != null
          ? (_profitSide.slice(1).find(d => d.value != null && d.value >= _tp1Val * 1.20) || null)
          : (_profitSide[1] || null))
      : null;

    // Linear interpolation of option value at an arbitrary stock price from existing projections.
    // Used only for ATR-reach fallback — no new fetches required.
    function _interpOptVal(stockTarget) {
      const pts = [..._lvlValued].sort((a, b) => a.lvl.price - b.lvl.price);
      if (!pts.length) return null;
      if (stockTarget <= pts[0].lvl.price) return pts[0].value;
      if (stockTarget >= pts[pts.length - 1].lvl.price) return pts[pts.length - 1].value;
      for (let i = 0; i < pts.length - 1; i++) {
        if (stockTarget <= pts[i + 1].lvl.price) {
          const t = (stockTarget - pts[i].lvl.price) / (pts[i + 1].lvl.price - pts[i].lvl.price);
          return +(pts[i].value + t * (pts[i + 1].value - pts[i].value)).toFixed(2);
        }
      }
      return pts[pts.length - 1].value;
    }

    // Inverse: option value → approximate stock price. Sorts by value ascending (call: price
    // asc gives value asc; put: price asc gives value desc so sort by value directly).
    function _invInterpStk(optTarget) {
      const pts = [..._lvlValued].sort((a, b) => a.value - b.value);
      if (!pts.length) return null;
      if (optTarget <= pts[0].value) return pts[0].lvl.price;
      if (optTarget >= pts[pts.length - 1].value) return pts[pts.length - 1].lvl.price;
      for (let i = 0; i < pts.length - 1; i++) {
        if (optTarget <= pts[i + 1].value) {
          const dv = pts[i + 1].value - pts[i].value;
          if (dv === 0) return pts[i].lvl.price;
          const t = (optTarget - pts[i].value) / dv;
          return +(pts[i].lvl.price + t * (pts[i + 1].lvl.price - pts[i].lvl.price)).toFixed(2);
        }
      }
      return pts[pts.length - 1].lvl.price;
    }

    const _atrReach1Stk = chainAtr && chainCurrentPrice
      ? (_isCall ? chainCurrentPrice + chainAtr : chainCurrentPrice - chainAtr)
      : null;
    const _atrReach2Stk = chainAtr && chainCurrentPrice
      ? (_isCall ? chainCurrentPrice + 2 * chainAtr : chainCurrentPrice - 2 * chainAtr)
      : null;

    // Resolve TP1 / TP2 with fallback ladder:
    //   2 SR levels ≥1.20× apart  → both SR (price may be null pre-session)
    //   1 SR level                 → TP1 SR; TP2 +1 ATR only when TP1 is priced AND +1 ATR ≥1.20× TP1
    //   0 SR levels                → TP1 +1 ATR; TP2 +2 ATR only when +2 ATR ≥1.20× +1 ATR
    // price=null means SR is identified by stock position but option value unavailable.
    let _tp1 = null, _tp2 = null;
    if (_tp1Cand && _tp2Cand) {
      _tp1 = { price: _tp1Cand.value != null ? +_tp1Cand.value.toFixed(2) : null, abbr: srAbbrev(_tp1Cand.lvl) || _tp1Cand.lvl.label, stockPrice: _tp1Cand.lvl.price };
      _tp2 = { price: _tp2Cand.value != null ? +_tp2Cand.value.toFixed(2) : null, abbr: srAbbrev(_tp2Cand.lvl) || _tp2Cand.lvl.label, stockPrice: _tp2Cand.lvl.price };
    } else if (_tp1Cand) {
      _tp1 = { price: _tp1Cand.value != null ? +_tp1Cand.value.toFixed(2) : null, abbr: srAbbrev(_tp1Cand.lvl) || _tp1Cand.lvl.label, stockPrice: _tp1Cand.lvl.price };
      if (_tp1.price != null) {
        const _v = _atrReach1Stk ? _interpOptVal(_atrReach1Stk) : null;
        // Same 1.20× floor as SR path: skip ATR TP2 when it's not a meaningfully higher exit.
        if (_v != null && _v >= _tp1.price * 1.20) _tp2 = { price: +_v.toFixed(2), abbr: '+1 ATR', stockPrice: _atrReach1Stk };
      }
    } else {
      const _v1 = _atrReach1Stk ? _interpOptVal(_atrReach1Stk) : null;
      const _v2 = _atrReach2Stk ? _interpOptVal(_atrReach2Stk) : null;
      if (_v1) _tp1 = { price: +_v1.toFixed(2), abbr: '+1 ATR', stockPrice: _atrReach1Stk };
      // TP2 only when +2 ATR is a meaningfully different exit — same 1.20× floor as SR path.
      if (_v2 != null && _v1 != null && _v2 >= _v1 * 1.20) _tp2 = { price: +_v2.toFixed(2), abbr: '+2 ATR', stockPrice: _atrReach2Stk };
    }

    // Scale-out: mirror build_tiers' first-tier count (exit_strategy.py:61-75).
    // qty 2-5 → 1; qty 6 → 2; qty ≥ 7 → qty // 3. Runner rides to TP2.
    // Both prices must be non-null — can't scale out if either exit can't be positioned.
    const _tp1N = (_tp1 && _tp1.price != null && _tp2 && _tp2.price != null && qty > 1)
      ? (qty <= 5 ? 1 : qty === 6 ? 2 : Math.floor(qty / 3))
      : 0;
    const _runner = qty - _tp1N;

    // ── Above-axis exit dots — displayLabel is the SR level name (no TP1·prefix) ──
    // _unpricedTpEdge: SR target identified by stock level but no option value yet.
    // Rendered as right-edge marker ("prices at open"), NOT placed on the premium axis.
    let _unpricedTpEdge = null;
    const exitDots = [];
    exitDots.push({ price: sl,    label: 'STOP',  role: 'stop',  mult: _slMult(),         stockPrice: _invInterpStk(sl),  displayLabel: 'STOP'  });
    exitDots.push({ price: entry, label: 'ENTRY', role: 'entry',                           stockPrice: chainCurrentPrice,  displayLabel: 'ENTRY' });
    if (_tp1N > 0 && _tp1) {
      exitDots.push({ price: _tp1.price, label: 'TP1', role: 'tp',   n: _tp1N,   srLabel: _tp1.abbr, stockPrice: _tp1.stockPrice, displayLabel: _tp1.abbr });
    }
    if (_tp2 && _tp2.price != null) {
      exitDots.push({ price: _tp2.price, label: _tp1N > 0 ? 'TP2' : 'EXIT', role: _tp1N > 0 ? 'tp' : 'exit', n: _runner, srLabel: _tp2.abbr, stockPrice: _tp2.stockPrice, displayLabel: _tp2.abbr });
    } else if (_tp1 && _tp1.price != null) {
      exitDots.push({ price: _tp1.price, label: 'EXIT', role: 'exit', n: _runner, srLabel: _tp1.abbr, stockPrice: _tp1.stockPrice, displayLabel: _tp1.abbr });
    } else if (_tp1 && _tp1.price == null) {
      // SR level known by stock position, option value pending — edge marker, not axis dot.
      _unpricedTpEdge = { abbr: _tp1.abbr, stockPrice: _tp1.stockPrice };
    } else {
      // Ultimate fallback: genuinely no SR levels on trade direction (no srLevelsCache, brand-new ticker).
      exitDots.push({ price: +(entry * _tpMult(EXIT_TP_PCT)).toFixed(2), label: 'EXIT', role: 'exit', n: qty, mult: _tpMult(EXIT_TP_PCT), srLabel: '\xd71.50', stockPrice: null, displayLabel: 'EXIT' });
    }

    const lastExit = exitDots[exitDots.length - 1];

    // ── TP2 on-scale gate — stock-price space ────────────────────────────────
    // TP2 runner blows domain if its SR level is deep OTM. Gate: on-scale when stock
    // price is within 2 ATR of spot. qty=1 → _tp2IsRunner=false → always on-scale.
    const _tp2IsRunner = _tp2 != null && _tp1N > 0;
    const _tp2OnScale  = _tp2IsRunner
      ? (_tp2.stockPrice != null && (chainAtr
          ? (_isCall ? _tp2.stockPrice <= chainCurrentPrice + 2 * chainAtr
                     : _tp2.stockPrice >= chainCurrentPrice - 2 * chainAtr)
          : true))
      : true;

    // ── §0 Stock-price domain ──────────────────────────────────────────────────
    // x-axis is always low→high left→right; direction emerges from stock positions.
    const _spot = chainCurrentPrice;

    // Day origin: real session open when available; proxy (spot − dayRange) otherwise.
    // Used as the anchor for ATR zone marks and the ATR-consumed glow — keeps both
    // on the same reference point so "now 77%" falls between the 0.75 and 1.0 marks.
    const _dayOrigin = chainDayOpen != null
      ? chainDayOpen
      : (chainDayRange != null && chainDayRange >= 0
         ? (_isCall ? _spot - chainDayRange : _spot + chainDayRange)
         : null);

    // Zone anchor: day origin when session data exists (zones agree with consumed % + glow);
    // falls back to spot post/pre-session (static "N ATR from here" ladder — no consumed
    // reading exists, so no glow either, but the marks still render).
    const _zoneAnchor   = _dayOrigin ?? _spot;
    const _spotAnchored = _dayOrigin == null;   // true → labels get + prefix

    const _atr075Stk = chainAtr && _zoneAnchor
      ? (_isCall ? _zoneAnchor + 0.75 * chainAtr : _zoneAnchor - 0.75 * chainAtr) : null;
    const _atr100Stk = chainAtr && _zoneAnchor
      ? (_isCall ? _zoneAnchor + 1.0  * chainAtr : _zoneAnchor - 1.0  * chainAtr) : null;
    // _atr150Stk remains spot-relative — used only as an SR-level viewport clip, not a zone mark.
    const _atr150Stk = chainAtr && _spot
      ? (_isCall ? _spot + 1.5  * chainAtr : _spot - 1.5  * chainAtr) : null;

    // Profit-side SR/cloud split: within 1.5 ATR → dots; beyond → edge markers
    const _srOnScale  = _profitSide.filter(d =>
      _atr150Stk == null || (_isCall ? d.lvl.price <= _atr150Stk : d.lvl.price >= _atr150Stk));
    const _srOffScale = _profitSide.filter(d => !_srOnScale.includes(d));

    // Domain: seed from all plotted stock positions
    const _stopStk = exitDots.find(d => d.role === 'stop')?.stockPrice ?? null;
    const _domainPts = [_spot];
    if (_stopStk != null) {
      _domainPts.push(_stopStk);
    } else if (_spot && chainAtr) {
      // Provide minimal visual room on loss side when STOP stock price is unavailable
      _domainPts.push(_isCall ? _spot - 0.5 * chainAtr : _spot + 0.5 * chainAtr);
    }
    if (_atr100Stk != null) _domainPts.push(_atr100Stk);
    exitDots.filter(d => d.label !== 'TP2' || _tp2OnScale)
      .forEach(d => { if (d.stockPrice != null) _domainPts.push(d.stockPrice); });
    _srOnScale.forEach(d => _domainPts.push(d.lvl.price));
    if (chainDayOpen != null) _domainPts.push(chainDayOpen);

    const _minStk  = Math.min(..._domainPts);
    const _maxStk  = Math.max(..._domainPts);
    const _stkPad  = (_maxStk - _minStk) * 0.18;
    const minStkP  = Math.max(0, _minStk - _stkPad);
    const maxStkP  = _maxStk + _stkPad;
    const stkSpan  = maxStkP - minStkP || 1;

    // SVG sizing — dots below axis (4-line stacks), above-axis zone labels + now/open.
    // AXIS_Y=40: now/open at AXIS_Y-30 (y=10); ATR 3-stack at AXIS_Y-20/-10/-2 (y=20/30/38).
    // Labels bottom at AXIS_Y+47=87; stagger +18 → 105; bottom margin → SVG_H=116.
    const _ps = window.getComputedStyle(el.parentElement);
    const W = Math.round(
      el.parentElement.clientWidth
      - parseFloat(_ps.paddingLeft)
      - parseFloat(_ps.paddingRight)
    );
    // Hidden container (rail mode hides the chain cockpit: clientWidth 0 − padding < 0) → skip
    // drawing; the OCO hooks above already ran, and the next render after it shows draws it.
    if (!(W > 0)) return;
    const SVG_H = 116, AXIS_Y = 40;
    function toX(stockPrice) { return (stockPrice - minStkP) / stkSpan * W; }

    // Glow / open-tick geometry: the chain's ATR state (ATR14 + true range, same source).
    const _chainAtrRatio  = (chainAtr > 0 && chainDayRange != null) ? chainDayRange / chainAtr : null;
    // Readouts (now-marker label, footer): true range ÷ ATR14 via HeaderCells.atrUsedTR —
    // the chart gauge's value.
    const _atrU           = _cockpitAtrUsed();
    const _gaugeAtrRatio  = _atrU ? _atrU.frac : null;
    const _gaugeExhausted = _gaugeAtrRatio !== null && _gaugeAtrRatio >= 1;
    const _atrConsumedPct = _gaugeAtrRatio !== null ? _gaugeAtrRatio * 100 : null;

    const DOT_COLOR = { stop: '#ef4444', entry: '#2a78d6', tp: '#22c55e', exit: '#22c55e' };

    // Edge-aware label position: switches text-anchor to start/end within EDGE_PAD px of
    // either side so centered labels don't clip. Applies to all above- and below-axis text.
    const EDGE_PAD = 38;
    function lblPos(x) {
      if (x < EDGE_PAD) return { lx: Math.max(4, x), anchor: 'start' };
      if (x > W - EDGE_PAD) return { lx: Math.min(W - 4, x), anchor: 'end' };
      return { lx: x, anchor: 'middle' };
    }

    const svgParts  = [];

    // ── §1 Background ATR zones (rects behind everything) ─────────────────────
    if (_spot > 0) {
      const _spotX     = toX(_spot);
      const _profEdgeX = toX(_isCall ? maxStkP : minStkP);
      const _x075      = _atr075Stk != null ? toX(_atr075Stk) : null;
      const _x100      = _atr100Stk != null ? toX(_atr100Stk) : null;

      // Neutral (spot → 0.75 ATR, profit direction)
      const _nEnd = _x075 ?? _profEdgeX;
      const [_nL, _nR] = _isCall ? [_spotX, _nEnd] : [_nEnd, _spotX];
      if (_nR > _nL) svgParts.push(`<rect x="${_nL.toFixed(1)}" y="0" width="${(_nR - _nL).toFixed(1)}" height="${SVG_H}" fill="#1e293b" opacity="0.20"/>`);

      // Amber (0.75 → 1.0 ATR)
      if (_x075 != null && _x100 != null) {
        const [_aL, _aR] = _isCall ? [_x075, _x100] : [_x100, _x075];
        if (_aR > _aL) svgParts.push(`<rect x="${_aL.toFixed(1)}" y="0" width="${(_aR - _aL).toFixed(1)}" height="${SVG_H}" fill="#eda100" opacity="0.11"/>`);
      }

      // Red (> 1.0 ATR)
      if (_x100 != null) {
        const [_rL, _rR] = _isCall ? [_x100, _profEdgeX] : [_profEdgeX, _x100];
        if (_rR > _rL) svgParts.push(`<rect x="${_rL.toFixed(1)}" y="0" width="${(_rR - _rL).toFixed(1)}" height="${SVG_H}" fill="#ef4444" opacity="0.10"/>`);
      }
    }

    // ATR zone boundary dashed ticks + labels (stacked, adjacent to axis)
    if (_atr075Stk != null) {
      const _x75  = toX(_atr075Stk);
      const _v75  = _interpOptVal(_atr075Stk);
      const _r75  = _v75 != null ? fmtR(_v75) : '';
      const _pct75str = (_v75 != null && entry > 0)
        ? fmtPct((_v75 - entry) / entry * 100) : '';
      const _outcome75 = [_r75, _pct75str].filter(Boolean).join(' · ');
      svgParts.push(`<line x1="${_x75.toFixed(1)}" y1="0" x2="${_x75.toFixed(1)}" y2="${SVG_H}" stroke="#eda100" stroke-width="1" stroke-dasharray="3 2" opacity="0.35"/>`);
      const {lx: _lx75, anchor: _a75} = lblPos(_x75);
      svgParts.push(`<text x="${_lx75.toFixed(1)}" y="${AXIS_Y - 20}" text-anchor="${_a75}" fill="#eda100" font-size="9" font-family="monospace" opacity="0.7">${_spotAnchored ? '+' : ''}0.75 ATR $${_atr075Stk.toFixed(0)}</text>`);
      if (_v75 != null) {
        svgParts.push(`<text x="${_lx75.toFixed(1)}" y="${AXIS_Y - 10}" text-anchor="${_a75}" fill="#eda100" font-size="9" font-family="monospace" opacity="0.55">${fmtPrem(_v75)}</text>`);
        if (_outcome75) svgParts.push(`<text x="${_lx75.toFixed(1)}" y="${AXIS_Y - 2}" text-anchor="${_a75}" fill="#eda100" font-size="9" font-family="monospace" opacity="0.55">${_outcome75}</text>`);
      }
    }
    if (_atr100Stk != null) {
      const _x100 = toX(_atr100Stk);
      const _v100 = _interpOptVal(_atr100Stk);
      const _r100 = _v100 != null ? fmtR(_v100) : '';
      const _pct100str = (_v100 != null && entry > 0)
        ? fmtPct((_v100 - entry) / entry * 100) : '';
      const _outcome100 = [_r100, _pct100str].filter(Boolean).join(' · ');
      svgParts.push(`<line x1="${_x100.toFixed(1)}" y1="0" x2="${_x100.toFixed(1)}" y2="${SVG_H}" stroke="#ef4444" stroke-width="1" stroke-dasharray="3 2" opacity="0.35"/>`);
      const {lx: _lx100, anchor: _a100} = lblPos(_x100);
      svgParts.push(`<text x="${_lx100.toFixed(1)}" y="${AXIS_Y - 20}" text-anchor="${_a100}" fill="#ef4444" font-size="9" font-family="monospace" opacity="0.7">${_spotAnchored ? '+' : ''}1 ATR $${_atr100Stk.toFixed(0)}</text>`);
      if (_v100 != null) {
        svgParts.push(`<text x="${_lx100.toFixed(1)}" y="${AXIS_Y - 10}" text-anchor="${_a100}" fill="#ef4444" font-size="9" font-family="monospace" opacity="0.55">${fmtPrem(_v100)}</text>`);
        if (_outcome100) svgParts.push(`<text x="${_lx100.toFixed(1)}" y="${AXIS_Y - 2}" text-anchor="${_a100}" fill="#ef4444" font-size="9" font-family="monospace" opacity="0.55">${_outcome100}</text>`);
      }
    }

    // ── §2 Role line (base track) ──────────────────────────────────────────────
    svgParts.push(`<line x1="0" y1="${AXIS_Y}" x2="${W}" y2="${AXIS_Y}" stroke="var(--border-bright)" stroke-width="1" opacity="0.4"/>`);

    // Risk segment (red): STOP → ENTRY; omit when STOP stock price unknown
    if (_stopStk != null) {
      const _sx = toX(_stopStk), _ex = toX(_spot);
      svgParts.push(`<line x1="${Math.min(_sx, _ex).toFixed(1)}" y1="${AXIS_Y}" x2="${Math.max(_sx, _ex).toFixed(1)}" y2="${AXIS_Y}" stroke="#ef4444" stroke-width="3" stroke-linecap="round" opacity="0.5"/>`);
    }
    // Reward segment (green): ENTRY → furthest on-scale target
    const _furthestTgtStk = (() => {
      const stks = exitDots
        .filter(d => (d.role === 'tp' || d.role === 'exit') && (d.label !== 'TP2' || _tp2OnScale))
        .map(d => d.stockPrice).filter(v => v != null);
      if (!stks.length) return null;
      return _isCall ? Math.max(...stks) : Math.min(...stks);
    })();
    if (_furthestTgtStk != null) {
      const _ex = toX(_spot), _tx = toX(_furthestTgtStk);
      svgParts.push(`<line x1="${Math.min(_ex, _tx).toFixed(1)}" y1="${AXIS_Y}" x2="${Math.max(_ex, _tx).toFixed(1)}" y2="${AXIS_Y}" stroke="#22c55e" stroke-width="3" stroke-linecap="round" opacity="0.5"/>`);
    }

    // ── §4 Glow — ATR consumed, from day-range terminus back to spot ──
    // Anchor: real day_open when backend supplies it; proxy (spot − dayRange = session
    // low on a trending day) otherwise. Domain stays anchored to the trade (stop → targets);
    // when the anchor is off-domain the glow is clamped at x=0 and a ◂ marker signals that
    // the day's range extends beyond the left edge of the view. Slate (#94a3b8) keeps the
    // consumed-distance channel visually separate from the green reward segment in §3.
    if (_chainAtrRatio != null && _spot > 0 && _dayOrigin != null) {
      const _gx0Raw = toX(_dayOrigin);
      const _gx0    = Math.max(0, _gx0Raw);
      const _gx1    = toX(_spot);
      if (Math.abs(_gx1 - _gx0) > 1) {
        svgParts.push(`<defs><filter id="rrlGlow"><feGaussianBlur stdDeviation="3.5" result="b"/><feComposite in="SourceGraphic" in2="b" operator="over"/></filter></defs>`);
        svgParts.push(`<line x1="${_gx0.toFixed(1)}" y1="${AXIS_Y}" x2="${_gx1.toFixed(1)}" y2="${AXIS_Y}" stroke="#94a3b8" stroke-width="6" stroke-linecap="round" filter="url(#rrlGlow)" opacity="0.7"/>`);
        svgParts.push(`<line x1="${_gx0.toFixed(1)}" y1="${AXIS_Y}" x2="${_gx1.toFixed(1)}" y2="${AXIS_Y}" stroke="#94a3b8" stroke-width="2" stroke-linecap="round" opacity="0.95"/>`);
        if (_gx0Raw < 0) {
          svgParts.push(`<text x="2" y="${AXIS_Y + 4}" fill="#94a3b8" font-size="9" font-family="monospace" opacity="0.7">&#x25C2;</text>`);
        }
      }
    }

    // ── §5 now / open markers ──────────────────────────────────────────────────
    if (chainDayOpen != null) {
      // Real session open — labeled "open" because the source is authoritative.
      const _ox = toX(chainDayOpen);
      svgParts.push(`<line x1="${_ox.toFixed(1)}" y1="${AXIS_Y - 7}" x2="${_ox.toFixed(1)}" y2="${AXIS_Y + 7}" stroke="#475569" stroke-width="1.5" stroke-linecap="round"/>`);
      const {lx: _oxLx, anchor: _oxA} = lblPos(_ox);
      svgParts.push(`<text x="${_oxLx.toFixed(1)}" y="${AXIS_Y - 30}" text-anchor="${_oxA}" fill="#475569" font-size="9" font-family="monospace">open</text>`);
    } else if (_dayOrigin != null && _chainAtrRatio != null && chainDayRange > 0) {
      // Proxy terminus (spot − dayRange): unlabeled tick only when on-canvas.
      // When off-domain the ◂ marker in §4 already signals the overflow; skip the tick.
      const _px = toX(_dayOrigin);
      if (_px >= 0) {
        svgParts.push(`<line x1="${_px.toFixed(1)}" y1="${AXIS_Y - 5}" x2="${_px.toFixed(1)}" y2="${AXIS_Y + 5}" stroke="#94a3b8" stroke-width="1" stroke-linecap="round" opacity="0.5"/>`);
      }
    }
    {
      const _nx     = toX(_spot);
      const _nowLbl = _atrConsumedPct != null ? `now ${Math.round(_atrConsumedPct)}% ATR` : 'now';
      const _nowCol = _gaugeExhausted ? '#eda100' : '#e2e8f0';
      svgParts.push(`<line x1="${_nx.toFixed(1)}" y1="${AXIS_Y - 7}" x2="${_nx.toFixed(1)}" y2="${AXIS_Y + 7}" stroke="${_nowCol}" stroke-width="1.5" stroke-linecap="round"/>`);
      const {lx: _nowLx, anchor: _nowA} = lblPos(_nx);
      svgParts.push(`<text x="${_nowLx.toFixed(1)}" y="${AXIS_Y - 30}" text-anchor="${_nowA}" fill="#94a3b8" font-size="9" font-family="monospace">${_nowLbl}</text>`);
    }

    // ── §3 Unified dots: exit + on-scale SR/cloud ─────────────────────────────
    // PROX_PX = full width of the widest label line (yL4: "+6.1R · +192%" ≈ 13 chars × 6px
    // at font-9 monospace = 78px). Two centered labels don't overlap when dot centers are
    // separated by at least one full label width.
    // Used for: slot-assignment collision check (T1=below, T2=below-staggered).
    const PROX_PX = 78;

    const exitDotsOnScale = exitDots.filter(d => !(d.label === 'TP2' && !_tp2OnScale));

    // Unified slot assignment: exits (entry→stop→tp) then SR (nearest-to-spot) compete for
    // two label slots — T1 (stagger=false) and T2 (stagger=true). First slot with no existing
    // occupant within PROX_PX wins. Exits with no slot render circle-only; SR with no slot is
    // dropped and counted. Replaces old two-stage SR filter + separate _assignStagger call.
    const _exitPri = { entry: 0, stop: 1, tp: 2, exit: 2 };
    const _candidates = [];
    const _exitStkSet = new Set(
      exitDotsOnScale.filter(d => d.stockPrice != null).map(d => (+d.stockPrice).toFixed(2))
    );
    exitDotsOnScale
      .filter(d => d.stockPrice != null)
      .sort((a, b) => (_exitPri[a.role] ?? 3) - (_exitPri[b.role] ?? 3))
      .forEach(d => _candidates.push({ kind: 'exit', data: d }));
    [..._srOnScale]
      .filter(d => !_exitStkSet.has((+d.lvl.price).toFixed(2)))
      .sort((a, b) => Math.abs(a.lvl.price - _spot) - Math.abs(b.lvl.price - _spot))
      .forEach(d => _candidates.push({ kind: 'sr', data: d }));

    // DROP_PX: minimum x-gap at which stagger (18px y-offset) produces a readable result.
    // Below this threshold, SR candidates are dropped instead of staggered — at < 30px
    // x-separation the T1/T2 label rows interleave over a 16px shared y-band at nearly
    // the same x, making the stacked text unreadable. Exits ignore this limit and always
    // compete for a slot (circle-only fallback if all slots are within PROX_PX).
    const DROP_PX = 30;

    const _slots = [[], []]; // [T1-x-positions, T2-x-positions]
    const _candidateSlot = new Map();
    let _srProxDropped = 0;
    _candidates.forEach(cand => {
      const x = toX(cand.kind === 'exit' ? cand.data.stockPrice : cand.data.lvl.price);
      // SR: drop immediately if any already-assigned dot is within DROP_PX (stagger won't help)
      if (cand.kind === 'sr' && _slots.some(slot => slot.some(kx => Math.abs(x - kx) < DROP_PX))) {
        _srProxDropped++;
        return;
      }
      let slotIdx = null;
      for (let si = 0; si < _slots.length; si++) {
        if (!_slots[si].some(kx => Math.abs(x - kx) < PROX_PX)) { slotIdx = si; break; }
      }
      if (slotIdx === null) {
        if (cand.kind === 'sr') _srProxDropped++;
        else _candidateSlot.set(cand, null); // exit — circle only
        return;
      }
      _slots[slotIdx].push(x);
      _candidateSlot.set(cand, slotIdx);
    });

    const _allDots = [];
    exitDotsOnScale.filter(d => d.stockPrice == null).forEach(d => {
      _allDots.push({
        stockPrice: null, label: d.displayLabel, optVal: d.price,
        pctGain: null, showPct: false, approxStk: true,
        ringColor: DOT_COLOR[d.role] || '#94a3b8', nameColor: null,
        isEntry: false, stagger: false, suppressLabel: false,
      });
    });
    _candidates.forEach(cand => {
      if (!_candidateSlot.has(cand)) return; // SR with no slot — dropped
      const slotIdx = _candidateSlot.get(cand);
      if (cand.kind === 'exit') {
        const d = cand.data;
        _allDots.push({
          stockPrice: d.stockPrice, label: d.displayLabel, optVal: d.price,
          pctGain:    d.role !== 'entry' ? (d.price - entry) / entry * 100 : null,
          showPct:    d.role !== 'entry', approxStk: d.role === 'stop',
          ringColor:  DOT_COLOR[d.role] || '#22c55e', nameColor: null,
          isEntry:    d.role === 'entry', stagger: slotIdx === 1,
          suppressLabel: slotIdx === null,
        });
      } else {
        const d = cand.data;
        const _cloud = d.lvl.type === 'cloud';
        const _col   = _cloud ? '#8b5cf6' : srColor(d.lvl.role, d.lvl.price);
        _allDots.push({
          stockPrice: d.lvl.price, label: srAbbrev(d.lvl) || d.lvl.label,
          optVal: d.value,
          pctGain: d.value != null ? (d.value - entry) / entry * 100 : null,
          showPct: true, approxStk: false, ringColor: _col,
          nameColor: _cloud ? '#a78bfa' : _col,
          isEntry: false, stagger: slotIdx === 1, suppressLabel: false,
        });
      }
    });

    // ── §GEX Wall/Magnet markers — hollow amber, drawn before solid dots ───────
    // put_wall and call_wall → hollow circles (r=6); gamma_magnet → hollow diamond.
    // Each is independent: null value → no marker. Off-chart price → omit (no edge stub).
    if (focusGexCache && focusGexCache.available) {
      const _ga = '#BA7517';
      [
        { price: focusGexCache.put_wall,     shape: 'circle'  },
        { price: focusGexCache.call_wall,    shape: 'circle'  },
        { price: focusGexCache.gamma_magnet, shape: 'diamond' },
      ].forEach(m => {
        if (m.price == null) return;
        const gx = toX(m.price);
        if (gx < 0 || gx > W) return;
        svgParts.push(`<line x1="${gx.toFixed(1)}" y1="0" x2="${gx.toFixed(1)}" y2="${SVG_H}" stroke="${_ga}" stroke-width="1" stroke-dasharray="2 4" opacity="0.35"/>`);
        if (m.shape === 'circle') {
          svgParts.push(`<circle cx="${gx.toFixed(1)}" cy="${AXIS_Y}" r="6" fill="none" stroke="${_ga}" stroke-width="1.5"/>`);
        } else {
          const _d = 5;
          svgParts.push(`<path d="M${gx.toFixed(1)},${(AXIS_Y - _d)} L${(+gx + _d).toFixed(1)},${AXIS_Y} L${gx.toFixed(1)},${(AXIS_Y + _d)} L${(+gx - _d).toFixed(1)},${AXIS_Y} Z" fill="none" stroke="${_ga}" stroke-width="1.5"/>`);
        }
      });
    }

    // Render dots
    _allDots.forEach(dot => {
      if (dot.stockPrice == null) {
        // STOP with no stock position (pre-session/sparse projection) -> left edge stub
        const _col = DOT_COLOR['stop'];
        svgParts.push(`<text x="2" y="${AXIS_Y + 14}" text-anchor="start" fill="${_col}" font-size="9" font-family="monospace" opacity="0.7">&#x25C2; STOP</text>`);
        svgParts.push(`<text x="2" y="${AXIS_Y + 26}" text-anchor="start" fill="${_col}" font-size="9" font-family="monospace" opacity="0.7">&#x2014; · −30%</text>`);
        return;
      }
      const x   = toX(dot.stockPrice);
      const col = dot.ringColor;
      const yS  = dot.stagger ? 18 : 0;
      const yL1 = AXIS_Y + yS + 13;
      const yL2 = AXIS_Y + yS + 25;
      const yL3 = AXIS_Y + yS + 37;
      const yL4 = AXIS_Y + yS + 47;

      svgParts.push(`<circle cx="${x.toFixed(1)}" cy="${AXIS_Y}" r="3.5" fill="${col}"/>`);
      if (!dot.suppressLabel) {
        svgParts.push(`<line x1="${x.toFixed(1)}" y1="${AXIS_Y}" x2="${x.toFixed(1)}" y2="${AXIS_Y + 8}" stroke="${col}" stroke-width="1" opacity="0.4"/>`);

        const nCol = dot.nameColor ?? col;
        const {lx, anchor} = lblPos(x);
        svgParts.push(`<text x="${lx.toFixed(1)}" y="${yL1}" text-anchor="${anchor}" fill="${nCol}" font-size="9" font-family="monospace">${dot.label}</text>`);

        const stkTxt = dot.approxStk ? `~$${(+dot.stockPrice).toFixed(0)}` : `$${(+dot.stockPrice).toFixed(0)}`;
        svgParts.push(`<text x="${lx.toFixed(1)}" y="${yL2}" text-anchor="${anchor}" fill="#94a3b8" font-size="9" font-family="monospace">${stkTxt}</text>`);

        if (dot.isEntry) {
          if (dot.optVal != null) svgParts.push(`<text x="${lx.toFixed(1)}" y="${yL3}" text-anchor="${anchor}" fill="#94a3b8" font-size="9" font-family="monospace">${fmtPrem(dot.optVal)}</text>`);
        } else if (dot.showPct && entry > 0) {
          const optTxt    = dot.optVal != null ? fmtPrem(dot.optVal) : '—';
          const rStr      = dot.optVal != null ? fmtR(dot.optVal) : '';
          const pctStr    = dot.pctGain != null ? fmtPct(dot.pctGain) : '';
          const outcomeStr = [rStr, pctStr].filter(Boolean).join(' · ');
          const outcomeCol = !outcomeStr ? '#64748b'
            : dot.pctGain != null ? (dot.pctGain < 0 ? '#ef4444' : '#22c55e')
            : (dot.optVal >= entry ? '#22c55e' : '#ef4444');
          svgParts.push(`<text x="${lx.toFixed(1)}" y="${yL3}" text-anchor="${anchor}" fill="#94a3b8" font-size="9" font-family="monospace">${optTxt}</text>`);
          if (outcomeStr) svgParts.push(`<text x="${lx.toFixed(1)}" y="${yL4}" text-anchor="${anchor}" fill="${outcomeCol}" font-size="9" font-family="monospace">${outcomeStr}</text>`);
        }
      }
    });

    // ── Edge markers — off-scale TP2, unpriced SR exit, far profit-side SR ────
    if (_tp2IsRunner && !_tp2OnScale && _tp2) {
      const _col = DOT_COLOR['tp'];
      const _lbl = _tp2.abbr ? `▸ TP2 · ${_tp2.abbr}` : '▸ TP2';
      svgParts.push(`<line x1="${W}" y1="${AXIS_Y - 6}" x2="${W}" y2="${AXIS_Y}" stroke="${_col}" stroke-width="1" opacity="0.4"/>`);
      svgParts.push(`<text x="${W - 2}" y="${AXIS_Y + 13}" text-anchor="end" fill="${_col}" font-size="9" font-family="monospace">${_lbl}</text>`);
      svgParts.push(`<text x="${W - 2}" y="${AXIS_Y + 25}" text-anchor="end" fill="${_col}" font-size="9" font-family="monospace">$${(+_tp2.stockPrice).toFixed(0)} stk</text>`);
      svgParts.push(`<text x="${W - 2}" y="${AXIS_Y + 37}" text-anchor="end" fill="${_col}" font-size="9" font-family="monospace">${fmtPrem(_tp2.price)}</text>`);
      const _fmtRTp2   = fmtR(_tp2.price);
      const _pctTp2str = entry > 0 ? fmtPct((_tp2.price - entry) / entry * 100) : '';
      const _outcomeTp2 = [_fmtRTp2, _pctTp2str].filter(Boolean).join(' · ');
      if (_outcomeTp2) svgParts.push(`<text x="${W - 2}" y="${AXIS_Y + 47}" text-anchor="end" fill="${_col}" font-size="9" font-family="monospace">${_outcomeTp2}</text>`);
    }
    if (_unpricedTpEdge) {
      const _col = DOT_COLOR['exit'];
      svgParts.push(`<line x1="${W}" y1="${AXIS_Y - 6}" x2="${W}" y2="${AXIS_Y}" stroke="${_col}" stroke-width="1" opacity="0.4"/>`);
      svgParts.push(`<text x="${W - 2}" y="${AXIS_Y + 13}" text-anchor="end" fill="${_col}" font-size="9" font-family="monospace">▸ EXIT · ${_unpricedTpEdge.abbr}</text>`);
      svgParts.push(`<text x="${W - 2}" y="${AXIS_Y + 25}" text-anchor="end" fill="${_col}" font-size="9" font-family="monospace">$${(+_unpricedTpEdge.stockPrice).toFixed(0)} stk</text>`);
      svgParts.push(`<text x="${W - 2}" y="${AXIS_Y + 37}" text-anchor="end" fill="#64748b" font-size="9" font-family="monospace">prices at open</text>`);
    }
    // Nearest off-domain profit-side SR/cloud level (suppressed when edge already taken by TP2 or unpriced)
    const _profEdgeDot = _srOffScale.sort((a, b) =>
      _isCall ? a.lvl.price - b.lvl.price : b.lvl.price - a.lvl.price)[0] ?? null;
    if (_profEdgeDot && !(_tp2IsRunner && !_tp2OnScale) && !_unpricedTpEdge) {
      const _cloud = _profEdgeDot.lvl.type === 'cloud';
      const _col   = _cloud ? '#8b5cf6' : srColor(_profEdgeDot.lvl.role, _profEdgeDot.lvl.price);
      const _abbr  = srAbbrev(_profEdgeDot.lvl) || _profEdgeDot.lvl.label;
      const _ex    = _isCall ? W - 2 : 2;
      const _anch  = _isCall ? 'end' : 'start';
      const _arrow = _isCall ? '▸' : '◂';
      svgParts.push(`<text x="${_ex}" y="${AXIS_Y + 13}" text-anchor="${_anch}" fill="${_col}" font-size="9" font-family="monospace" opacity="0.6">${_arrow} ${_abbr} $${_profEdgeDot.lvl.price.toFixed(0)}</text>`);
    }

    const svg = `<svg viewBox="0 0 ${W} ${SVG_H}" preserveAspectRatio="xMidYMid meet" width="100%" style="overflow:visible;display:block">${svgParts.join('')}</svg>`;

    // ── Footer ────────────────────────────────────────────────────────────────
    const rrRatio = rDenom > 0 ? ((lastExit.price - entry) / rDenom).toFixed(1) : '—';
    const riskDol = rDenom > 0 ? Math.round(rDenom * qty * 100) : 0;
    const rwdDol  = rDenom > 0 ? Math.round((lastExit.price - entry) * qty * 100) : 0;
    const _rrPfx = _unpricedTpEdge
      ? `risk $${riskDol}`
      : `R:R 1:${rrRatio} · risk $${riskDol} · reward $${rwdDol}`;

    let _atrFooterPfx = '';
    let _footerAmberStyle = '';
    if (_gaugeAtrRatio !== null) {
      if (_gaugeAtrRatio >= 0.95) {
        _atrFooterPfx     = 'ATR EXHAUSTED · ';
        _footerAmberStyle = ' style="color:#eda100"';
      } else {
        const _atrPct  = Math.round(_gaugeAtrRatio * 100);
        const _atrLeft = `$${Math.max(0, _atrU.atr - _atrU.dtr).toFixed(2)}`;   // ATR14 − DTR
        _atrFooterPfx  = `day range ${_atrPct}% used · ${_atrLeft} left · `;
      }
    }
    const _atrFooterTip = _atrU ? ` title="${_esc(`DTR ${_atrU.dtr.toFixed(2)} / ATR ${_atrU.atr.toFixed(2)} = ${Math.round(_atrU.frac * 100)}% — today's true range ÷ daily ATR14 (same as the chart's DTR gauge). $ left = ATR14 − DTR.`)}"` : '';
    el.innerHTML = `${svg}<div class="rrl-footer"${_footerAmberStyle}${_atrFooterTip}>${_atrFooterPfx}${_rrPfx}</div>`;
    el.style.display = '';
  }

  // Renders the payout profile SVG into #cockpitProjWrap (PAYOUT tab).
  // Measures clientWidth × clientHeight of the wrap and fills both axes — no fixed height.
  // Called from: _activateCockpitProjTab('payout'), qty listener, loadPayoutCurve on cache set.
  function renderPayoutCurve(cache, qty) {
    const wrapEl = document.getElementById('cockpitProjWrap');
    const asOfEl = document.getElementById('cockpitPayoutAsOf');
    if (!wrapEl) return;

    if (!cache) {
      wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.4rem 0">Loading payout curve…</div>';
      return;
    }
    if (cache.error) {
      wrapEl.innerHTML = `<div class="dash-placeholder" style="padding:0.4rem 0">${cache.error}</div>`;
      return;
    }

    const hIdx = asOfEl ? (parseInt(asOfEl.value, 10) || 0) : 0;

    // ── P&L base — _resolveEntryPrice().displayPrice, not ask ─────────────────
    const { displayPrice } = _resolveEntryPrice();
    if (!displayPrice || displayPrice <= 0) {
      wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.4rem 0">No bid</div>';
      return;
    }
    const premium = displayPrice;

    // ── P&L per point: (value − premium) × qty × 100 ─────────────────────────
    const pnlPts = (cache.points || []).map(pt => ({
      stock: pt.stock,
      val:   pt.values[hIdx],
      pnl:   pt.values[hIdx] != null ? (pt.values[hIdx] - premium) * qty * 100 : null,
    }));
    const hasPnl = pnlPts.filter(p => p.pnl != null);
    if (!hasPnl.length) {
      wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.4rem 0">IV solve failed — no data for this horizon</div>';
      return;
    }

    // ── SVG dimensions: measure the wrap, fill both axes ─────────────────────
    const W = wrapEl.clientWidth;
    const H = wrapEl.clientHeight;
    if (!W || !H) return;
    const PAD_L = 48, PAD_R = 10, PAD_T = 26, PAD_B = 42;
    const plotW = W - PAD_L - PAD_R;
    const plotH = H - PAD_T - PAD_B;
    const axisY = PAD_T + plotH;

    const stockLo = pnlPts[0].stock;
    const stockHi = pnlPts[pnlPts.length - 1].stock;
    function toX(s) { return PAD_L + (s - stockLo) / (stockHi - stockLo) * plotW; }

    const pnlVals = hasPnl.map(p => p.pnl);
    const yMin  = Math.min(Math.min(...pnlVals), -1);
    const yMax  = Math.max(Math.max(...pnlVals),  1);
    const ySpan = yMax - yMin;
    function toY(pnl) { return PAD_T + (yMax - pnl) / ySpan * plotH; }
    const zeroY = toY(0);

    const svgParts = [];

    // ── ATR remaining band — same inputs as _remAtrDemand ─────────────────────
    if (chainAtr && chainAtr > 0 && chainDayRange != null && chainCurrentPrice > 0) {
      const remAtr = Math.max(0, chainAtr - chainDayRange);
      if (remAtr > 0) {
        const bx1 = toX(Math.max(stockLo, chainCurrentPrice - remAtr));
        const bx2 = toX(Math.min(stockHi, chainCurrentPrice + remAtr));
        if (bx2 > bx1) svgParts.push(
          `<rect x="${bx1.toFixed(1)}" y="${PAD_T}" width="${(bx2 - bx1).toFixed(1)}" height="${plotH}" fill="rgba(100,130,200,0.18)"/>`
        );
      }
    }

    // ── Y-axis: vertical line + ticks (max-loss floor, $0, gain steps) ─────────
    svgParts.push(`<line x1="${PAD_L}" y1="${PAD_T}" x2="${PAD_L}" y2="${axisY}" stroke="var(--border-bright)" stroke-width="1" opacity="0.4"/>`);
    function fmtPnl(v) {
      const sign = v < 0 ? '-' : v > 0 ? '+' : '';
      const abs  = Math.abs(v);
      return sign + (abs >= 1000 ? `$${(abs / 1000).toFixed(1)}k` : `$${Math.round(abs)}`);
    }
    function niceGainStep(max, count) {
      const rough = max / count;
      const pow   = Math.pow(10, Math.floor(Math.log10(Math.max(rough, 1))));
      const frac  = rough / pow;
      return frac < 2 ? pow : frac < 5 ? 2 * pow : 5 * pow;
    }
    const gainStep  = yMax > 0 ? niceGainStep(yMax, 3) : 0;
    const gainTicks = [];
    if (gainStep > 0) {
      for (let v = gainStep; v <= yMax + gainStep * 0.01; v += gainStep) gainTicks.push(Math.round(v));
    }
    const yTickVals = [...new Set([Math.round(yMin), 0, ...gainTicks])].sort((a, b) => a - b);
    yTickVals.forEach(v => {
      if (v < yMin - 1 || v > yMax + 1) return;
      const ty = toY(v);
      svgParts.push(
        `<line x1="${(PAD_L - 3)}" y1="${ty.toFixed(1)}" x2="${PAD_L}" y2="${ty.toFixed(1)}" stroke="var(--border-bright)" stroke-width="1"/>`,
        `<text x="${(PAD_L - 5)}" y="${(ty + 3).toFixed(1)}" text-anchor="end" font-size="7.5" font-family="monospace" fill="var(--text-muted)">${fmtPnl(v)}</text>`
      );
    });

    // ── Zero line ─────────────────────────────────────────────────────────────
    svgParts.push(
      `<line x1="${PAD_L}" y1="${zeroY.toFixed(1)}" x2="${(W - PAD_R).toFixed(1)}" y2="${zeroY.toFixed(1)}" stroke="var(--border-bright)" stroke-width="1" stroke-dasharray="4 3"/>`
    );

    // ── S/R vertical markers — srColor / srAbbrev, same palette as renderRrLine ──
    const levels = (matrixProjCache && matrixProjCache.levels) || [];
    const visMarkers = levels
      .filter(lvl => lvl.price > stockLo && lvl.price < stockHi)
      .map(lvl => ({ ...lvl, abbr: srAbbrev(lvl) }))
      .sort((a, b) => a.price - b.price);
    _assignStagger(visMarkers, m => toX(m.price), 40);
    visMarkers.forEach(m => {
      const x    = toX(m.price);
      const col  = srColor(m.role, m.price);
      const lblY = m.stagger ? PAD_T - 14 : PAD_T - 5;
      svgParts.push(`<line x1="${x.toFixed(1)}" y1="${PAD_T}" x2="${x.toFixed(1)}" y2="${axisY}" stroke="${col}" stroke-width="1" stroke-dasharray="3 3" opacity="0.7"/>`);
      if (m.abbr) svgParts.push(`<text x="${x.toFixed(1)}" y="${lblY}" text-anchor="middle" font-size="7.5" font-family="monospace" fill="${col}">${m.abbr}</text>`);
    });

    // ── Payout curve — red below zero, green above, split at crossing ─────────
    const redPts = [], grnPts = [];
    for (let i = 0; i < hasPnl.length; i++) {
      const pt = hasPnl[i];
      const x  = toX(pt.stock), y = toY(pt.pnl);
      if (i > 0) {
        const pp = hasPnl[i - 1];
        if ((pp.pnl < 0) !== (pt.pnl < 0)) {
          const t  = -pp.pnl / (pt.pnl - pp.pnl);
          const xz = (toX(pp.stock) + t * (toX(pt.stock) - toX(pp.stock))).toFixed(1);
          redPts.push(`${xz},${zeroY.toFixed(1)}`);
          grnPts.push(`${xz},${zeroY.toFixed(1)}`);
        }
      }
      if (pt.pnl < 0) redPts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      else             grnPts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    }
    if (redPts.length >= 2) svgParts.push(`<polyline points="${redPts.join(' ')}" fill="none" stroke="#ef5350" stroke-width="2" stroke-linejoin="round"/>`);
    if (grnPts.length >= 2) svgParts.push(`<polyline points="${grnPts.join(' ')}" fill="none" stroke="#26a69a" stroke-width="2" stroke-linejoin="round"/>`);

    // ── X-axis ────────────────────────────────────────────────────────────────
    svgParts.push(`<line x1="${PAD_L}" y1="${axisY}" x2="${(W - PAD_R).toFixed(1)}" y2="${axisY}" stroke="var(--border-bright)" stroke-width="1"/>`);

    // ── Two-row x-axis ticks: row 1 = stock price, row 2 = option value ───────
    const tStep = Math.max(1, Math.floor(pnlPts.length / 8));
    pnlPts.forEach((pt, i) => {
      if (i % tStep !== 0 && i !== pnlPts.length - 1) return;
      const x      = toX(pt.stock);
      const valTxt = pt.val != null ? `$${pt.val.toFixed(2)}` : '—';
      svgParts.push(
        `<line x1="${x.toFixed(1)}" y1="${axisY}" x2="${x.toFixed(1)}" y2="${(axisY + 4)}" stroke="var(--border-bright)" stroke-width="1"/>`,
        `<text x="${x.toFixed(1)}" y="${(axisY + 13)}" text-anchor="middle" font-size="8" font-family="monospace" fill="var(--text-muted)">$${pt.stock.toFixed(0)}</text>`,
        `<text x="${x.toFixed(1)}" y="${(axisY + 25)}" text-anchor="middle" font-size="7.5" font-family="monospace" fill="#64748b">${valTxt}</text>`
      );
    });

    // ── Disclaimer: label the model honestly ──────────────────────────────────
    const disc = hIdx === 3
      ? 'At expiry: arithmetic — model-free'
      : 'Black-Scholes at solved σ \xb7 σ will not hold';
    svgParts.push(`<text x="${(W - PAD_R)}" y="${(H - 4)}" text-anchor="end" font-size="7" font-family="monospace" fill="var(--text-muted)" opacity="0.7">${disc}</text>`);

    wrapEl.innerHTML = `<svg width="${W}" height="${H}" style="display:block;overflow:visible">${svgParts.join('')}</svg>`;
  }

  // Fetches /api/projection for every structural + GEX + marker level in parallel
  // and renders the level × payoff matrix in the cockpit.
  async function loadProjectionMatrix() {
    const wrapEl = document.getElementById('cockpitProjWrap');
    const verdEl = document.getElementById('cockpitVerdict');
    if (!wrapEl || !armedContract) return;

    const targetEl   = document.getElementById('cockpitTarget');
    const userTarget = targetEl && parseFloat(targetEl.value) > 0
      ? parseFloat(targetEl.value)
      : chainCurrentPrice;

    const bannerEl = document.getElementById('cockpitAtrBanner');

    if (!userTarget || userTarget <= 0) {
      if (bannerEl) bannerEl.innerHTML = '';
      wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.4rem 0">Enter a target price above to see projection</div>';
      if (verdEl) verdEl.style.display = 'none';
      return;
    }

    if (!armedContract.iv || armedContract.iv <= 0) {
      if (bannerEl) bannerEl.innerHTML = '';
      wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.4rem 0">IV unavailable — projection requires market hours data</div>';
      if (verdEl) verdEl.style.display = 'none';
      return;
    }

    if (bannerEl) bannerEl.innerHTML = '';
    wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.4rem 0">Loading level matrix…</div>';

    const price      = chainCurrentPrice > 0 ? chainCurrentPrice : armedContract.strike;
    const optionType = armedContract.option_type || (armedContract.bias === 'bullish' ? 'call' : 'put');

    // ── Build structural level list ──────────────────────────────────────────
    const srLevels = [];
    if (srLevelsCache && srLevelsCache.available) {
      const d = srLevelsCache;
      if (d.ath != null)           srLevels.push({ label: 'All-time high',  price: d.ath,         type: 'sr', role: 'resistance' });
      else if (d.high_52w != null) srLevels.push({ label: '52-week high',   price: d.high_52w,    type: 'sr', role: 'resistance' });
      if (d.pdh2 != null)          srLevels.push({ label: 'Prior-day high', price: d.pdh2,        type: 'sr', role: 'resistance' });
      if (d.round_above != null)   srLevels.push({ label: 'Round above',    price: d.round_above, type: 'sr', role: 'round' });
      (d.overhead_swings  || []).slice(0, 3).forEach((s, i) =>
        srLevels.push({ label: `Overhead ${i+1}`,  price: s, type: 'sr', role: 'resistance' })
      );
      (d.underfoot_swings || []).slice(0, 3).forEach((s, i) =>
        srLevels.push({ label: `Underfoot ${i+1}`, price: s, type: 'sr', role: 'support' })
      );
      if (d.round_below != null)   srLevels.push({ label: 'Round below',   price: d.round_below, type: 'sr', role: 'round' });
      if (d.pdl2 != null)          srLevels.push({ label: 'Prior-day low', price: d.pdl2,        type: 'sr', role: 'support' });
      if (d.atl != null)           srLevels.push({ label: 'All-time low',  price: d.atl,         type: 'sr', role: 'support' });
      else if (d.low_52w != null)  srLevels.push({ label: '52-week low',   price: d.low_52w,     type: 'sr', role: 'support' });
    }

    if (chainArmedCloudLevels) {
      chainArmedCloudLevels.forEach(c => srLevels.push(c));
    }

    const gexLevels = [];
    if (focusGexCache && focusGexCache.available) {
      const g = focusGexCache;
      if (g.call_wall    != null) gexLevels.push({ label: 'Call Wall', price: g.call_wall,    type: 'gex', role: 'call_wall' });
      if (g.gamma_magnet != null) gexLevels.push({ label: 'Magnet',    price: g.gamma_magnet, type: 'gex', role: 'magnet' });
      if (g.put_wall     != null) gexLevels.push({ label: 'Put Wall',  price: g.put_wall,     type: 'gex', role: 'put_wall' });
    }

    // ── Confluence merge — display-only, no scoring impact ───────────────────
    const tol       = price * CONFLUENCE_TOLERANCE_PCT;
    const allLevels = [...srLevels];
    const usedSrIdx = new Set();

    gexLevels.forEach(gLvl => {
      const srIdx = allLevels.findIndex((s, i) => !usedSrIdx.has(i) && Math.abs(s.price - gLvl.price) <= tol);
      if (srIdx >= 0) {
        const sr = allLevels[srIdx];
        allLevels[srIdx] = {
          label:    `${sr.label} + ${gLvl.label}`,
          srLabel:  sr.label,
          gexLabel: gLvl.label,
          price:    sr.price,
          type:     'confluence',
          role:     sr.role,
          gexRole:  gLvl.role,
        };
        usedSrIdx.add(srIdx);
      } else {
        allLevels.push(gLvl);
      }
    });

    // ── Marker levels ─────────────────────────────────────────────────────────
    const breakevenStock = optionType === 'call'
      ? armedContract.strike + armedContract.ask
      : armedContract.strike - armedContract.ask;

    allLevels.push({ label: 'Target',    price: userTarget,           type: 'marker', role: 'target' });
    allLevels.push({ label: 'Current',   price: price,                type: 'marker', role: 'current' });
    allLevels.push({ label: 'Strike',    price: armedContract.strike, type: 'marker', role: 'strike' });
    allLevels.push({ label: 'Breakeven', price: breakevenStock,       type: 'marker', role: 'breakeven' });

    allLevels.sort((a, b) => b.price - a.price);

    // ── Fetch projection per level in parallel ────────────────────────────────
    const commonParams = {
      ticker:      chainTicker,
      strike:      armedContract.strike,
      expiry:      armedContract.expiration,
      option_type: optionType,
      iv:          armedContract.iv,
      bid:         armedContract.bid,   // enables mid back-solve server-side (Phase 0)
      premium:     armedContract.ask,   // NOTE js:3109 — should be resolved limit, not ask.
                                        // Same ask-vs-limit gap that makes matrix B/E $874.00
                                        // vs panel $874.38. Second change; deferred.
      spot:        price,               // current stock price — required by implied_iv
      dte:         armedContract.dte,
      iv_crush:    0,
    };

    try {
      const projResults = await Promise.all(
        allLevels.map(lvl =>
          apiFetch(`/api/projection?${new URLSearchParams({ ...commonParams, target: lvl.price })}`)
          .catch(() => null)
        )
      );

      matrixProjCache = { levels: allLevels, projResults };

      const qtyEl = document.getElementById('chainQty');
      const qty   = qtyEl ? Math.max(1, parseInt(qtyEl.value, 10) || 1) : 1;
      if (!_onPayoutTab()) {
        renderProjectionMatrix(allLevels, projResults, qty, wrapEl, verdEl, userTarget);
      }
      renderRrLine(allLevels, projResults, qty);
    } catch (err) {
      const detail = String(err).includes('403') ? 'Admin access required' : 'Projection unavailable';
      wrapEl.innerHTML = `<div class="dash-placeholder" style="padding:0.4rem 0">${detail}</div>`;
    }
  }

  // Populates the unified time-basis selector and wires its onchange to re-render
  // both the RR ladder and payout curve. Called from loadPayoutCurve on data arrival
  // so the selector is ready regardless of which tab is active.
  function _populateAsOfSelector(cache) {
    const asOfEl = document.getElementById('cockpitPayoutAsOf');
    if (!asOfEl || !cache || cache.error) return;
    const dteEff      = cache.dte_effective;
    const dteEffFloor = Number.isFinite(dteEff) ? dteEff : 1;
    const HLABELS     = ['Now', '+1D', '+2D', 'Expiry'];
    asOfEl.innerHTML  = '';
    [0, 1, 2, 3].forEach(i => {
      if (i < 3 && i >= dteEffFloor) return;
      const opt       = document.createElement('option');
      opt.value       = String(i);
      opt.textContent = HLABELS[i];
      asOfEl.appendChild(opt);
    });
    asOfEl.value        = '0';
    asOfEl.style.display = '';
    asOfEl.onchange = () => {
      const q = Math.max(1, parseInt((document.getElementById('chainQty') || {}).value, 10) || 1);
      if (payoutCurveCache) renderPayoutCurve(payoutCurveCache, q);
      if (matrixProjCache)  renderRrLine(matrixProjCache.levels, matrixProjCache.projResults, q);
    };
  }

  // Single range-mode fetch for the payout curve. Fires alongside loadProjectionMatrix on arm.
  // premium = _resolveEntryPrice().displayPrice (not ask — the matrix bug is §3, not inherited here).
  async function loadPayoutCurve() {
    payoutCurveCache = null;
    if (!armedContract || !armedContract.iv || armedContract.iv <= 0) return;

    const optionType = armedContract.option_type || (armedContract.bias === 'bullish' ? 'call' : 'put');
    const price      = chainCurrentPrice > 0 ? chainCurrentPrice : armedContract.strike;
    const { displayPrice } = _resolveEntryPrice();
    if (!displayPrice || displayPrice <= 0) return;
    const prem = displayPrice;
    const atr  = chainAtr && chainAtr > 0 ? chainAtr : 0;

    const breakevenStock = optionType === 'call'
      ? armedContract.strike + prem
      : armedContract.strike - prem;

    // ±1×ATR around current price, clamped outward to include strike and breakeven
    let lo = Math.min(price - atr, armedContract.strike, breakevenStock);
    let hi = Math.max(price + atr, armedContract.strike, breakevenStock);
    lo = Math.max(lo, 0.01);   // backend requires lo > 0
    if (hi <= lo) return;

    const params = new URLSearchParams({
      ticker:      chainTicker,
      strike:      armedContract.strike,
      expiry:      armedContract.expiration,
      target:      price.toFixed(4),   // required param; not used in range mode
      option_type: optionType,
      iv:          armedContract.iv,
      premium:     prem.toFixed(4),
      dte:         armedContract.dte,
      iv_crush:    0,
      lo:          lo.toFixed(4),
      hi:          hi.toFixed(4),
      n:           60,
    });
    if (armedContract.bid != null) params.set('bid',  armedContract.bid);
    if (price > 0)                 params.set('spot', price.toFixed(4));

    try {
      const data       = await apiFetch(`/api/projection?${params}`);
      payoutCurveCache = data;
      _populateAsOfSelector(data);
      if (_onPayoutTab()) {
        const qty = Math.max(1, parseInt((document.getElementById('chainQty') || {}).value, 10) || 1);
        renderPayoutCurve(payoutCurveCache, qty);
      }
    } catch (err) {
      payoutCurveCache = { error: String(err).includes('403') ? 'Admin access required' : 'Payout curve unavailable' };
      if (_onPayoutTab()) {
        const qty = Math.max(1, parseInt((document.getElementById('chainQty') || {}).value, 10) || 1);
        renderPayoutCurve(payoutCurveCache, qty);
      }
    }
  }

  // Renders the level × payoff matrix table + verdict banner.
  // 8-col layout: Level · Stock · Now{val,%,$} · Expiry{val,%,$}
  function renderProjectionMatrix(levels, projResults, qty, wrapEl, verdEl, userTarget) {
    if (!wrapEl) return;

    function fmtVal(row) {
      return row ? fmtPrem(row.value) : '<span class="mat-na">—</span>';
    }
    function _pctHtml(row) {
      if (!row) return '<span class="mat-na">—</span>';
      const gc = row.gain_pct >= 0 ? 'positive' : 'negative';
      return `<span class="mat-pct ${gc}">${fmtPct(row.gain_pct)}</span>`;
    }
    function fmtDol(row) {
      if (!row || qty <= 1) return '';
      const total = Math.round(row.dollars * qty);
      const gc    = total >= 0 ? 'positive' : 'negative';
      const tSign = total >= 0 ? '+' : '';
      return `<span class="mat-total ${gc}">${tSign}${fmtDollars(total)}</span>`;
    }

    const _ATR_CUTOFF = 200;  // demand % above which cell goes blank and row dims

    function fmtRemAtr(lvlPrice) {
      const demand = _remAtrDemand(lvlPrice);
      if (demand === null || demand > _ATR_CUTOFF) return '';
      const cls = demand > 100 ? 'mat-rem mat-rem-amber' : 'mat-rem mat-rem-ok';
      return `<span class="${cls}">${Math.round(demand)}%</span>`;
    }

    const rowsHtml = levels.map((lvl, i) => {
      const proj   = projResults[i];
      const nowRow = proj && proj.rows && proj.rows[0];
      const expRow = proj && proj.rows && proj.rows[proj.rows.length - 1];

      let rowCls = '';
      if      (lvl.role === 'target')     rowCls = 'mat-row-target';
      else if (lvl.role === 'current')    rowCls = 'mat-row-current';
      else if (lvl.role === 'strike')     rowCls = 'mat-row-strike';
      else if (lvl.role === 'breakeven')  rowCls = 'mat-row-breakeven';
      else if (lvl.type === 'confluence') rowCls = 'mat-row-confluence';

      const _demand = _remAtrDemand(lvl.price);
      if (_demand !== null) {
        rowCls += _demand <= _ATR_CUTOFF ? ' mat-row-reachable' : ' mat-row-unreachable';
      }

      const priceStr = `$${lvl.price.toFixed(2)}${lvl.role === 'current' ? ' ◀' : ''}`;

      return `<tr class="${rowCls}">
  <td class="mat-label" style="color:${srColor(lvl.role, lvl.price)}">${lvl.label}</td>
  <td class="mat-stock">${priceStr}</td>
  <td class="mat-rematr">${fmtRemAtr(lvl.price)}</td>
  <td class="mat-val">${fmtVal(nowRow)}</td>
  <td class="mat-pct-cell">${_pctHtml(nowRow)}</td>
  <td class="mat-dol-cell">${fmtDol(nowRow)}</td>
  <td class="mat-val mat-group-sep">${fmtVal(expRow)}</td>
  <td class="mat-pct-cell">${_pctHtml(expRow)}</td>
  <td class="mat-dol-cell">${fmtDol(expRow)}</td>
</tr>`;
    }).join('');

    wrapEl.innerHTML = `
<table class="cockpit-level-matrix">
  <thead>
    <tr class="mat-thead-top">
      <th rowspan="2" class="mat-th-level">Level</th>
      <th rowspan="2" class="mat-th-stock">Stock</th>
      <th rowspan="2" class="mat-th-rematr">Rem ATR</th>
      <th colspan="3" class="mat-th-group">Now</th>
      <th colspan="3" class="mat-th-group mat-th-group-right">Expiry</th>
    </tr>
    <tr class="mat-thead-sub">
      <th class="mat-th-sub">Val</th>
      <th class="mat-th-sub">%</th>
      <th class="mat-th-sub">$</th>
      <th class="mat-th-sub mat-th-sub-sep">Val</th>
      <th class="mat-th-sub">%</th>
      <th class="mat-th-sub">$</th>
    </tr>
  </thead>
  <tbody>${rowsHtml}</tbody>
</table>`;

    // Verdict from the user's chosen target level
    if (verdEl) {
      const tIdx  = levels.findIndex(l => l.role === 'target');
      const tProj = tIdx >= 0 ? projResults[tIdx] : null;
      if (tProj && tProj.verdict) {
        const verdictMap = {
          worthless_at_expiry: { cls: 'verdict-red',   icon: '✗', text: 'Worthless at expiry — expires OTM even if stock hits target' },
          theta_dominated:     { cls: 'verdict-amber',  icon: '⚡', text: 'Theta dominated — most value lost by expiry; move must happen soon' },
          survives_slow_move:  { cls: 'verdict-green',  icon: '✓', text: 'Survives slow move — retains value at target even near expiry' },
        };
        const v = verdictMap[tProj.verdict] || { cls: '', icon: '?', text: tProj.verdict };
        verdEl.innerHTML     = `${v.icon} ${v.text}`;
        verdEl.className     = `cockpit-verdict ${v.cls}`;
        verdEl.style.display = '';
      } else {
        verdEl.style.display = 'none';
      }
    }
  }

  // ── Position management console (Part 3 — close wired) ───────────────────

  function setupProjectButtons() {
    document.getElementById('positionsBody').addEventListener('click', e => {
      const btn = e.target.closest('.pos-proj-btn');
      if (!btn || !window.SVGrid) return;
      e.stopPropagation();
      const card = btn.closest('.pos-card');
      const pos  = card && currentPositions.find(p => p.position_id === card.dataset.posId);
      if (!pos) return;
      const label = `${pos.ticker} ${pos.strike}${(pos.direction || '').charAt(0).toUpperCase()} ${pos.expiry}`;
      window.SVGrid.openDrawer({ mode: 'position', position_id: pos.position_id }, label);
    });
  }

  function setupConsoleHandlers() {
    document.getElementById('positionsBody').addEventListener('click', e => {
      // Clicks inside the console itself should not re-toggle the card.
      if (e.target.closest('.pos-console')) return;
      // GEX button handled by its own delegated listener in setupGexModal.
      if (e.target.closest('.pos-gex-btn')) return;
      // Project button handled below (read-only grid drawer, js/grid.js).
      if (e.target.closest('.pos-proj-btn')) return;
      const card = e.target.closest('.pos-card');
      if (!card) return;
      const posId = card.dataset.posId;
      const pos   = currentPositions.find(p => p.position_id === posId);
      if (pos) toggleConsole(card, pos);
    });
  }

  function toggleConsole(card, pos) {
    const posId = pos.position_id;

    // Close any other open console first
    if (openConsoleId && openConsoleId !== posId) {
      const prev = document.querySelector(`.pos-card[data-pos-id="${openConsoleId}"]`);
      if (prev) {
        const c = prev.querySelector('.pos-console');
        if (c) c.remove();
        prev.classList.remove('expanded');
      }
    }

    const existing = card.querySelector('.pos-console');
    if (existing) {
      existing.remove();
      card.classList.remove('expanded');
      openConsoleId = null;
      clearInterval(_restingInterval);
      _restingInterval = null;
      _restingOpenSym  = null;
      _t2State         = null;
    } else {
      card.insertAdjacentHTML('beforeend', buildConsoleHtml(pos));
      card.classList.add('expanded');
      openConsoleId    = posId;
      _restingOpenSym  = pos.option_symbol || null;
      wireConsoleButtons(card, pos);
      // Fetch resting orders immediately, then every 30 s while the console is open.
      // 30 s is safe under Tradier's rate limits (1 admin user, 2 calls/min).
      // The 3 s WS render only calls updateConsoleLiveFields — no broker call there.
      const consoleEl = card.querySelector('.pos-console');
      if (_restingOpenSym) {
        fetchRestingOrders(_restingOpenSym, consoleEl);
        clearInterval(_restingInterval);
        _restingInterval = setInterval(() => {
          const c = document.querySelector(`.pos-card[data-pos-id="${posId}"] .pos-console`);
          if (c) fetchRestingOrders(_restingOpenSym, c);
          else { clearInterval(_restingInterval); _restingInterval = null; }
        }, 30000);
      }
    }
  }

  // ── Tier 2 console — module-level helpers ────────────────────────────────
  // _t2State is initialized in wireConsoleButtons, nulled in toggleConsole/renderPositions.

  function _t2UpdateStagedBar(consoleEl) {
    const bar = consoleEl && consoleEl.querySelector('[data-live="t2-staged-bar"]');
    if (!bar || !_t2State) return;
    const { staged, broker } = _t2State;
    const hasTp = staged.tp != null;
    const hasSl = staged.sl != null;
    if (!hasTp && !hasSl) { bar.style.display = 'none'; return; }
    bar.style.display = '';
    const count = (hasTp ? 1 : 0) + (hasSl ? 1 : 0);
    const parts = [];
    if (broker.tp != null) parts.push('TP $' + broker.tp.toFixed(2));
    if (broker.sl != null) parts.push('SL $' + broker.sl.toFixed(2));
    const brokerStr = parts.length ? 'broker holds ' + parts.join(' · ') : 'broker state unknown';
    const descEl = consoleEl.querySelector('[data-live="t2-staged-desc"]');
    if (descEl) descEl.textContent = count + (count === 1 ? ' change' : ' changes') + ' pending · ' + brokerStr;
  }

  function _t2UpdateArmButton(consoleEl, entry) {
    const armRow = consoleEl && consoleEl.querySelector('[data-live="t2-arm-row"]');
    const armBtn = armRow && armRow.querySelector('.t2-arm-btn');
    if (!armBtn) return;
    const tpInp = consoleEl.querySelector('[data-leg-inp="tp"]');
    const slInp = consoleEl.querySelector('[data-leg-inp="sl"]');
    const tp = tpInp ? parseFloat(tpInp.value) : 0;
    const sl = slInp ? parseFloat(slInp.value) : 0;
    armBtn.disabled = !(tp > 0 && sl > 0 && sl < tp && (!entry || sl < entry));
  }

  function _t2AddChangelog(consoleEl, text) {
    if (!_t2State) return;
    const ts = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    _t2State.changelog.unshift({ text, ts });
    const el = consoleEl && consoleEl.querySelector('[data-live="t2-changelog"]');
    if (!el) return;
    el.innerHTML = _t2State.changelog.slice(0, 8).map(entry =>
      '<div class="t2-clog-entry">' +
      '<span class="t2-clog-ts">' + entry.ts + '</span> ' +
      '<span class="t2-clog-text">' + entry.text + '</span>' +
      '</div>'
    ).join('');
  }

  async function _t2FetchLegRows(sym, consoleEl, options) {
    const opts         = options || {};
    const updateInputs = opts.updateInputs !== undefined
      ? opts.updateInputs
      : !(_t2State && _t2State.initialFetchDone);

    let data;
    try {
      data = await apiFetch('/api/orders/resting?option_symbol=' + encodeURIComponent(sym));
    } catch (_) {
      ['tp', 'sl'].forEach(leg => {
        const m = consoleEl && consoleEl.querySelector('[data-leg-meta="' + leg + '"]');
        if (m) m.innerHTML = '<span class="pnl-badge stale">⚠ broker unreachable</span>';
      });
      return null;
    }

    if (!data.ok) {
      ['tp', 'sl'].forEach(leg => {
        const m = consoleEl && consoleEl.querySelector('[data-leg-meta="' + leg + '"]');
        if (m) m.innerHTML = '<span class="pnl-badge stale">⚠ broker unreachable</span>';
      });
      return null;
    }

    const orders  = data.orders || [];
    const tpOrder = orders.find(o => o.price != null && !o.stop_price);
    const slOrder = orders.find(o => o.stop_price != null);
    const tsStr   = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });

    if (_t2State) {
      _t2State.broker = {
        tp:          tpOrder ? Number(tpOrder.price)      : null,
        sl:          slOrder ? Number(slOrder.stop_price) : null,
        tpId:        tpOrder ? tpOrder.order_id           : null,
        slId:        slOrder ? slOrder.order_id           : null,
        confirmedAt: tsStr,
      };
      _t2State.initialFetchDone = true;
    }

    const mark = _t2State && _t2State.mark;

    for (const [leg, order] of [['tp', tpOrder], ['sl', slOrder]]) {
      const legEl  = consoleEl && consoleEl.querySelector('.t2-leg[data-leg="' + leg + '"]');
      if (!legEl || legEl.classList.contains('t2-leg--propose') || legEl.classList.contains('t2-leg--dimmed')) continue;
      const inp    = legEl.querySelector('[data-leg-inp="' + leg + '"]');
      const metaEl = legEl.querySelector('[data-leg-meta="' + leg + '"]');
      const price  = order ? (leg === 'tp' ? Number(order.price) : Number(order.stop_price)) : null;
      const ordId  = order ? order.order_id : null;

      if (price == null) {
        if (metaEl) metaEl.innerHTML = '<span style="color:var(--text-muted);font-size:0.62rem">— not resting —</span>';
        if (updateInputs && inp) inp.value = '';
        continue;
      }

      if (updateInputs && inp) {
        if (_t2State && _t2State.pctMode && _t2State.entry) {
          const pct = (_t2State.entry > 0) ? ((price / _t2State.entry - 1) * 100) : null;
          inp.value = pct != null ? pct.toFixed(1) : price.toFixed(2);
        } else {
          inp.value = price.toFixed(2);
        }
        inp.dispatchEvent(new Event('input'));
      }

      let pctStr = '';
      if (mark && mark > 0) {
        const pct  = ((price - mark) / mark * 100);
        const sign = pct >= 0 ? '+' : '';
        pctStr = ' · ' + sign + pct.toFixed(1) + '% from mark';
      }
      if (metaEl) {
        metaEl.innerHTML = '<span style="color:var(--text-muted);font-size:0.62rem">id&nbsp;' +
          (ordId || '?') + ' · ' + tsStr + pctStr + '</span>';
      }
    }

    _t2UpdateStagedBar(consoleEl);

    if (opts.verify) {
      const { tp: sentTp, sl: sentSl } = opts.verify;
      const b = (_t2State || {}).broker || {};
      const tpMatch = sentTp == null || (b.tp != null && Math.abs(b.tp - sentTp) < 0.005);
      const slMatch = sentSl == null || (b.sl != null && Math.abs(b.sl - sentSl) < 0.005);
      return { tpMatch, slMatch };
    }

    return null;
  }

  function wireConsoleButtons(card, pos) {
    const pid    = pos.position_id;
    const cts    = pos.contracts_open || 1;
    const entry  = pos.entry_price || 0;
    const sym    = pos.option_symbol || `${pos.ticker} $${pos.strike} ${pos.direction}`;
    const ticker = pos.ticker || '?';

    _t2State = {
      staged:           { tp: null, sl: null },
      broker:           { tp: null, sl: null, tpId: null, slId: null, confirmedAt: null },
      mark:             pos.current_price || null,
      entry:            entry,
      pctMode:          false,
      changelog:        [],
      initialFetchDone: false,
    };

    const consoleEl = card.querySelector('.pos-console');

    function fmtProceeds(price, qty) { return '$' + (price * qty * 100).toFixed(2); }
    function fmtGain(price, qty) {
      if (!entry) return '—';
      const pct  = ((price - entry) / entry * 100).toFixed(1);
      const cash = ((price - entry) * qty * 100).toFixed(2);
      const sign = price >= entry ? '+' : '';
      return sign + pct + '% ($' + sign + cash + ')';
    }
    function setStratStatus(msg, cls) {
      const el = consoleEl && consoleEl.querySelector('[data-live="t2-strategy-status"]');
      if (!el) return;
      el.textContent = msg;
      el.className   = 't2-strategy-status' + (cls ? ' t2-strategy-status--' + cls : '');
    }
    function setApplyStatus(el, msg, cls) {
      if (!el) return;
      el.textContent   = msg;
      el.className     = 't2-apply-status' + (cls ? ' ' + cls : '');
      el.style.display = msg ? '' : 'none';
    }

    // ── Pre-populate resting close price on first open ───────────────────────
    // If the console opens while the position is closing_pending and we have no
    // cached price (e.g. after a page reload), fetch from /api/orders/resting so
    // the tag shows the actual resting price rather than the fallback text.
    if (pos.state === 'closing_pending' && sym && !_closeRestingState.has(pid)) {
      (async () => {
        try {
          const orders = await apiFetch('/api/orders/resting?option_symbol=' + encodeURIComponent(sym));
          if (!Array.isArray(orders)) return;
          const limitClose = orders.find(o => o.price != null && !o.stop_price);
          if (!limitClose) return;
          _closeRestingState.set(pid, { price: Number(limitClose.price) });
          const btn = card.querySelector('.pos-console-close-btn');
          if (btn && !btn.disabled) {
            const tag = btn.querySelector('.pos-preview-tag');
            if (tag) tag.textContent = 'resting $' + Number(limitClose.price).toFixed(2) + ' · press to reprice';
          }
        } catch (_) {
          // Fetch failed — show a distinct state so it is not confused with
          // "not yet fetched". Price stays absent; user should check broker.
          const btn = card.querySelector('.pos-console-close-btn');
          if (btn && !btn.disabled) {
            const tag = btn.querySelector('.pos-preview-tag');
            if (tag && tag.textContent.includes('resting limit')) {
              tag.textContent = 'resting · price unavailable · press to reprice';
            }
          }
        }
      })();
    }

    // ── Exit button — limit close at mid, re-pressable to reprice ────────────
    const closeBtn = card.querySelector('.pos-console-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', async e => {
        e.stopPropagation();
        const livePos = currentPositions.find(p => p.position_id === pid) || pos;

        // ── Reprice path — position already has a resting limit close ──────
        if (livePos.state === 'closing_pending') {
          const resting = _closeRestingState.get(pid);
          const restingStr = resting ? '$' + resting.price.toFixed(2) : 'limit';

          const doReprice = async (setStatus) => {
            setStatus('Fetching live mid and repricing…');
            try {
              const result = await apiPost('/api/v1/orders/close/reprice', {
                position_id: pid,
              });
              if (result.ok) {
                if (result.confirmed_price != null) {
                  _closeRestingState.set(pid, { price: result.confirmed_price });
                  setStatus('Resting $' + result.confirmed_price.toFixed(2) + ' GTC.', 'ok');
                } else {
                  // Modify accepted but re-read failed — do not display any price as confirmed
                  _closeRestingState.delete(pid);
                  setStatus('Repriced — price unverified, check broker.', 'warn');
                }
              } else {
                setStatus('Reprice failed: ' + (result.error || 'unknown').slice(0, 60), 'error');
              }
            } catch(err) {
              const detail = (err.data && err.data.detail) || err.message || 'unknown';
              if (err.status === 503)      setStatus('Kill-switch OFF — ' + detail.slice(0, 50), 'error');
              else if (err.status === 403) setStatus('Admin access required', 'error');
              else                         setStatus('Error: ' + detail.slice(0, 50), 'error');
            }
          };

          const doMarket = async (setStatus) => {
            setStatus('Placing market close…');
            try {
              const result = await apiPost('/api/v1/orders/close', { position_id: pid, order_type: 'market' });
              if (result.status === 'closed') {
                setStatus('Closed @ $' + (result.fill_price || '?'), 'ok');
              } else if (result.status === 'closing_pending') {
                setStatus('Fill unconfirmed — GTC limit remains; reconciling.', 'warn');
              } else if (result.status === 'pdt_protected') {
                setStatus('PDT protected — close manually in broker.', 'error');
              } else {
                setStatus('Unexpected status: ' + (result.status || 'unknown'), 'error');
              }
            } catch(err) {
              const detail = (err.data && err.data.detail) || err.message || 'unknown';
              if (err.status === 503)      setStatus('Kill-switch OFF', 'error');
              else if (err.status === 403) setStatus('Admin access required', 'error');
              else                         setStatus('Error: ' + detail.slice(0, 50), 'error');
            }
          };

          showConfirmModal({
            title:    'Resting close · ' + ticker,
            body:     '<strong>' + sym + '</strong><br>' +
                      'Currently resting: <strong>' + restingStr + '</strong> GTC<br>' +
                      'New price: <strong>live mid fetched at request time</strong><br><br>' +
                      '<span style="color:var(--text-muted);font-size:0.68rem">Reprice moves the limit to current mid — passive, may not fill.<br>' +
                      'Exit at market fills immediately but may slip on wide spreads.</span>',
            okLabel:  'Reprice to live mid',
            okClass:  '',
            onOk:     doReprice,
            altLabel: 'Exit at market instead',
            altClass: 'danger',
            onAlt:    doMarket,
          });
          return;
        }

        // ── First-press path — place limit at current mid ──────────────────
        const mid = (_t2State && _t2State.mark) || livePos.current_price;
        showConfirmModal({
          title:   'Close ' + ticker + ' · limit at mid',
          body:    '<strong>' + sym + '</strong><br>' +
                   'Qty: <strong>' + cts + ' contract' + (cts !== 1 ? 's' : '') + '</strong> · entry $' + entry.toFixed(2) + '<br>' +
                   'Limit: <strong>' + (mid ? '$' + mid.toFixed(2) : '— (no live price)') + '</strong> (current mid, GTC)<br><br>' +
                   '<span style="color:var(--text-muted);font-size:0.68rem">Passive limit — may not fill. Press the button again to reprice or exit at market.</span>',
          okLabel: 'Place limit at ' + (mid ? '$' + mid.toFixed(2) : 'mid'),
          okClass: 'danger',
          onOk: async (setStatus) => {
            if (!mid || mid <= 0) { setStatus('No live price — wait for a quote.', 'error'); return; }
            setStatus('Placing limit close…');
            try {
              const result = await apiPost('/api/v1/orders/close', {
                position_id: pid,
                order_type:  'limit',
                limit_price: Math.round(mid * 100) / 100,
                tif:         'gtc',
              });
              if (result.status === 'closing_pending') {
                const rPrice = result.limit_price || mid;
                _closeRestingState.set(pid, { price: rPrice });
                setStatus('Resting $' + rPrice.toFixed(2) + ' GTC · press button again to reprice or exit at market.', 'ok');
              } else if (result.status === 'pdt_protected') {
                setStatus('PDT protected — exit manually in broker.', 'error');
              } else if (result.status === 'dry_run') {
                setStatus('Dry-run (EXIT_ORDERS_ENABLED=False) — no order placed.', 'warn');
              } else {
                setStatus('Unexpected status: ' + (result.status || 'unknown'), 'error');
              }
            } catch(err) {
              const detail = (err.data && err.data.detail) || err.message;
              if (err.status === 503)      setStatus('Kill-switch OFF — web trading disabled', 'error');
              else if (err.status === 403) setStatus('Admin access required', 'error');
              else                         setStatus('Error: ' + detail, 'error');
            }
          },
        });
      });
    }

    // ── Strategy dropdown ─────────────────────────────────────────────────────
    const stratSel = consoleEl && consoleEl.querySelector('.t2-strategy-sel');
    const curLayer = pos.exit_layer || 'default';
    if (stratSel) {
      stratSel.addEventListener('change', e => {
        e.stopPropagation();
        const newVal = stratSel.value;

        if ((curLayer === 'oco_bracket' || curLayer === 'stop_only' || curLayer === 'tp_only') && newVal === 'default') {
          stratSel.value = curLayer; // revert until cancel modal confirms
          const isOco  = curLayer === 'oco_bracket';
          const isTp   = curLayer === 'tp_only';
          const title  = isOco ? 'Cancel OCO Bracket' : isTp ? 'Cancel TP Order' : 'Cancel Stop';
          const warn   = isOco ? 'Both legs of the OCO bracket will be cancelled.'
                       : isTp  ? 'The resting TP limit order will be cancelled.'
                       :         'The protective stop will be cancelled.';
          const body2  = isOco ? 'The TP limit <em>and</em> the protective stop for <strong>' + ticker + '</strong> will be removed. Bot exits resume within ~30 s.'
                       : isTp  ? 'The TP limit for <strong>' + ticker + '</strong> will be removed. Bot trail stop manages the exit.'
                       :         'The stop for <strong>' + ticker + '</strong> will be removed. Bot exits resume within ~30 s.';
          const okLbl  = isOco ? 'Cancel bracket — both legs' : isTp ? 'Cancel TP order' : 'Cancel stop';
          showConfirmModal({
            title:   title + ' — ' + ticker,
            body:    '<strong style="color:var(--danger)">⚠ ' + warn + '</strong><br><br>' +
                     body2 + '<br><br>' +
                     'Option: <code style="font-size:0.8rem">' + sym + '</code>',
            okLabel: okLbl,
            okClass: 'danger',
            onOk: async (setModalStatus) => {
              setModalStatus('Canceling…');
              try {
                const result = await apiPost('/api/orders/cancel-bracket', { position_id: pid });
                if (result.ok) {
                  setModalStatus('Canceled — bot exits resumed', 'ok');
                  setStratStatus('Canceled — bot exits resumed', 'ok');
                  _pollOrders();
                  if (_restingOpenSym && consoleEl) _t2FetchLegRows(_restingOpenSym, consoleEl, { updateInputs: true });
                } else if (result.reason === 'already_filled') {
                  setModalStatus('A leg already filled — position is closing.', 'error');
                  _pollOrders();
                } else {
                  setModalStatus('Error: ' + (result.error || 'cancel failed'), 'error');
                }
              } catch (err) {
                const detail = err.data && err.data.detail ? err.data.detail : err.message;
                setModalStatus('Error: ' + detail, 'error');
              }
            },
          });
          return;
        }

        if (curLayer === 'default' && newVal === 'oco_bracket') {
          const armRowEl = consoleEl.querySelector('[data-live="t2-arm-row"]');
          if (armRowEl) {
            armRowEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            armRowEl.classList.add('t2-arm-row--flash');
            setTimeout(() => armRowEl.classList.remove('t2-arm-row--flash'), 800);
          }
        }
      });
    }

    // ── Nudge buttons ─────────────────────────────────────────────────────────
    consoleEl && consoleEl.querySelectorAll('.t2-nudge').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const leg = btn.dataset.nudge;
        const dir = Number(btn.dataset.dir);
        const inp = consoleEl.querySelector('[data-leg-inp="' + leg + '"]');
        if (!inp) return;
        const isPct = _t2State && _t2State.pctMode;
        const step  = isPct ? 0.1 : 0.01;
        const cur   = parseFloat(inp.value) || (isPct
          ? (_t2State.broker[leg] != null ? _toPct(_t2State.broker[leg]) : 0)
          : ((_t2State && _t2State.broker && _t2State.broker[leg]) || 0));
        const next  = Math.max(isPct ? -99.9 : 0.01, cur + dir * step);
        inp.value   = next.toFixed(isPct ? 1 : 2);
        inp.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });

    // ── % / $ mode toggle and annotation helpers ──────────────────────────────
    function _toDollar(pct)  { return entry > 0 ? entry * (1 + pct / 100)       : null; }
    function _toPct(dollar)  { return entry > 0 ? (dollar / entry - 1) * 100    : null; }
    function _fmtAnnot(dollar) {
      if (!dollar || !entry) return '';
      const pct  = _toPct(dollar);
      const sign = pct >= 0 ? '+' : '';
      return _t2State && _t2State.pctMode
        ? (sign + pct.toFixed(1) + '% · $' + dollar.toFixed(2))
        : ('$' + dollar.toFixed(2) + ' · ' + sign + pct.toFixed(1) + '%');
    }
    function _updateAnnot(leg, dollar) {
      const el = consoleEl && consoleEl.querySelector('[data-leg-annot="' + leg + '"]');
      if (el) el.textContent = dollar ? _fmtAnnot(dollar) : '';
    }
    function _inputDollar(leg) {
      const inp = consoleEl && consoleEl.querySelector('[data-leg-inp="' + leg + '"]');
      if (!inp || !inp.value) return null;
      const v = parseFloat(inp.value);
      if (isNaN(v)) return null;
      return (_t2State && _t2State.pctMode) ? _toDollar(v) : v;
    }

    const modeToggle = consoleEl && consoleEl.querySelector('[data-live="t2-mode-toggle"]');
    if (modeToggle) {
      modeToggle.addEventListener('click', e => {
        e.stopPropagation();
        if (!_t2State) return;
        const wasPct = _t2State.pctMode;
        _t2State.pctMode = !wasPct;
        modeToggle.textContent = _t2State.pctMode ? '%' : '$';
        modeToggle.classList.toggle('t2-mode-toggle--active', _t2State.pctMode);
        // Update hints
        const hintEl = consoleEl.querySelector('[data-live="t2-legs-hint"]');
        if (hintEl) hintEl.textContent = _t2State.pctMode ? '% of entry $' + entry.toFixed(2) : 'enter option premiums ($)';
        // Re-render each input in the new mode
        ['tp', 'sl'].forEach(leg => {
          const inp = consoleEl.querySelector('[data-leg-inp="' + leg + '"]');
          if (!inp) return;
          const rawV = parseFloat(inp.value);
          if (isNaN(rawV) || rawV === 0) { inp.step = _t2State.pctMode ? '0.1' : '0.01'; inp.placeholder = _t2State.pctMode ? '0.0' : '0.00'; return; }
          const dollar = wasPct ? _toDollar(rawV) : rawV;
          if (_t2State.pctMode) {
            const pct = _toPct(dollar);
            inp.value = pct != null ? pct.toFixed(1) : '';
          } else {
            inp.value = dollar != null ? dollar.toFixed(2) : '';
          }
          inp.step        = _t2State.pctMode ? '0.1' : '0.01';
          inp.placeholder = _t2State.pctMode ? '0.0' : '0.00';
          _updateAnnot(leg, dollar);
        });
      });
    }

    // ── Leg inputs (edit mode) — staged state ─────────────────────────────────
    ['tp', 'sl'].forEach(leg => {
      const legEl = consoleEl && consoleEl.querySelector('.t2-leg:not(.t2-leg--propose)[data-leg="' + leg + '"]');
      if (!legEl) return;
      const inp    = legEl.querySelector('[data-leg-inp="' + leg + '"]');
      const staged = legEl.querySelector('[data-staged="' + leg + '"]');
      if (!inp) return;
      inp.addEventListener('input', e => {
        e.stopPropagation();
        if (!_t2State) return;
        const raw    = parseFloat(inp.value);
        const dollar = (!isNaN(raw) && raw > 0) ? ((_t2State.pctMode) ? _toDollar(raw) : raw) : null;
        const broker = _t2State.broker[leg];
        if (dollar && (broker == null || Math.abs(dollar - broker) >= 0.005)) {
          _t2State.staged[leg] = dollar;
          if (staged) { staged.textContent = '→ $' + dollar.toFixed(2); staged.style.display = ''; }
        } else {
          _t2State.staged[leg] = null;
          if (staged) staged.style.display = 'none';
        }
        _updateAnnot(leg, dollar);
        _t2UpdateStagedBar(consoleEl);
      });
    });

    // ── Propose-mode inputs — update arm button + annotation on each keystroke ─
    consoleEl && consoleEl.querySelectorAll('.t2-leg--propose [data-leg-inp]').forEach(inp => {
      inp.addEventListener('input', e => {
        e.stopPropagation();
        _t2UpdateArmButton(consoleEl, entry);
        const leg    = inp.dataset.legInp;
        const raw    = parseFloat(inp.value);
        const dollar = (!isNaN(raw) && raw > 0) ? ((_t2State && _t2State.pctMode) ? _toDollar(raw) : raw) : null;
        _updateAnnot(leg, dollar);
      });
    });

    // ── Arm bracket ───────────────────────────────────────────────────────────
    const armBtn    = consoleEl && consoleEl.querySelector('.t2-arm-btn');
    const armStatus = consoleEl && consoleEl.querySelector('[data-live="t2-arm-status"]');
    if (armBtn) {
      armBtn.addEventListener('click', async e => {
        e.stopPropagation();
        const tpInp = consoleEl.querySelector('[data-leg-inp="tp"]');
        const slInp = consoleEl.querySelector('[data-leg-inp="sl"]');
        const tpRaw = parseFloat(tpInp && tpInp.value || '0');
        const slRaw = parseFloat(slInp && slInp.value || '0');
        const tp = (_t2State && _t2State.pctMode) ? (_toDollar(tpRaw) || 0) : tpRaw;
        const sl = (_t2State && _t2State.pctMode) ? (_toDollar(slRaw) || 0) : slRaw;

        if (!(tp > 0) || !(sl > 0)) {
          if (armStatus) { armStatus.textContent = 'Enter both TP and SL prices.'; armStatus.className = 't2-arm-status t2-arm-status--error'; }
          return;
        }
        if (sl >= tp) {
          if (armStatus) { armStatus.textContent = 'Stop must be below TP.'; armStatus.className = 't2-arm-status t2-arm-status--error'; }
          return;
        }
        if (entry && sl >= entry) {
          if (armStatus) { armStatus.textContent = 'Stop ($' + sl.toFixed(2) + ') at or above entry ($' + entry.toFixed(2) + ') — would trigger immediately.'; armStatus.className = 't2-arm-status t2-arm-status--error'; }
          return;
        }

        armBtn.disabled = true;
        if (armStatus) { armStatus.textContent = 'Placing bracket…'; armStatus.className = 't2-arm-status'; }

        try {
          const result = await apiPost('/api/trading/place-bracket', { position_id: pid, tp_price: tp, stop_price: sl });
          if (!result.ok) {
            armBtn.disabled = false;
            if (armStatus) { armStatus.textContent = 'Rejected: ' + (result.error || result.detail || 'placement failed'); armStatus.className = 't2-arm-status t2-arm-status--error'; }
            return;
          }

          if (armStatus) { armStatus.textContent = 'Placed — verifying with broker…'; armStatus.className = 't2-arm-status'; }

          const rsym   = _restingOpenSym || sym;
          const verify = await _t2FetchLegRows(rsym, consoleEl, { updateInputs: true, verify: { tp, sl } });

          if (verify) {
            const { tpMatch, slMatch } = verify;
            if (tpMatch && slMatch) {
              if (armStatus) { armStatus.textContent = 'Bracket armed — TP and SL confirmed at broker.'; armStatus.className = 't2-arm-status t2-arm-status--ok'; }
              _t2AddChangelog(consoleEl, 'Bracket armed: TP $' + tp.toFixed(2) + ' · SL $' + sl.toFixed(2) + ' — confirmed');
            } else {
              const legs = [!tpMatch && 'TP', !slMatch && 'SL'].filter(Boolean).join(' and ');
              if (armStatus) { armStatus.textContent = 'Placement accepted but ' + legs + ' not confirmed by re-read. Legs may be out of sync.'; armStatus.className = 't2-arm-status t2-arm-status--error'; }
              _t2AddChangelog(consoleEl, 'Bracket arm: ' + legs + ' MISMATCH — re-read did not confirm');
            }
          } else {
            if (armStatus) { armStatus.textContent = 'Placed but broker re-read failed — check resting orders manually.'; armStatus.className = 't2-arm-status t2-arm-status--error'; }
          }

          _pollOrders();
        } catch (err) {
          armBtn.disabled = false;
          const detail = err.data && err.data.detail ? err.data.detail : err.message;
          if (armStatus) { armStatus.textContent = 'Error: ' + detail; armStatus.className = 't2-arm-status t2-arm-status--error'; }
        }
      });
    }

    // ── Discard staged changes ────────────────────────────────────────────────
    const discardBtn = consoleEl && consoleEl.querySelector('.t2-discard-btn');
    if (discardBtn) {
      discardBtn.addEventListener('click', e => {
        e.stopPropagation();
        if (!_t2State) return;
        _t2State.staged = { tp: null, sl: null };
        ['tp', 'sl'].forEach(leg => {
          const inp    = consoleEl.querySelector('.t2-leg:not(.t2-leg--propose) [data-leg-inp="' + leg + '"]');
          const staged = consoleEl.querySelector('[data-staged="' + leg + '"]');
          const price  = _t2State.broker[leg];
          if (inp && price != null) {
            if (_t2State.pctMode) {
              const pct = _toPct(price);
              inp.value = pct != null ? pct.toFixed(1) : price.toFixed(2);
            } else {
              inp.value = price.toFixed(2);
            }
            inp.dispatchEvent(new Event('input'));
          }
          if (staged) staged.style.display = 'none';
        });
        _t2UpdateStagedBar(consoleEl);
      });
    }

    // ── Apply staged changes ──────────────────────────────────────────────────
    const applyBtn    = consoleEl && consoleEl.querySelector('.t2-apply-btn');
    const applyStatus = consoleEl && consoleEl.querySelector('[data-live="t2-apply-status"]');
    if (applyBtn) {
      applyBtn.addEventListener('click', async e => {
        e.stopPropagation();
        if (!_t2State) return;

        const { staged, broker } = _t2State;
        const sentTp = staged.tp != null ? staged.tp : broker.tp;
        const sentSl = staged.sl != null ? staged.sl : broker.sl;

        if (sentTp == null || sentSl == null) {
          setApplyStatus(applyStatus, 'Cannot apply — broker prices unknown. Wait for re-read.', 'error');
          return;
        }
        if (sentSl >= sentTp) {
          setApplyStatus(applyStatus, 'Stop must be below TP.', 'error');
          return;
        }

        applyBtn.disabled = true;
        setApplyStatus(applyStatus, 'Sending to broker…');

        try {
          const payload = { position_id: pid };
          if (staged.tp != null) payload.tp_price   = staged.tp;
          if (staged.sl != null) payload.stop_price = staged.sl;

          const result = await apiPost('/api/orders/modify-bracket', payload);

          if (!result.ok && result.reason === 'rejected') {
            applyBtn.disabled = false;
            const fl = _failedLegsText(result);
            setApplyStatus(applyStatus, 'Broker rejected both changes. Legs unchanged.' + (fl ? ' ' + fl : ''), 'error');
            _t2AddChangelog(consoleEl, 'Modify rejected — broker unchanged' + (fl ? ' (' + fl + ')' : ''));
            return;
          }
          if (!result.ok && result.reason === 'partial') {
            _t2AddChangelog(consoleEl, 'Modify PARTIAL — ' + (_failedLegsText(result) || 'one leg failed'));
          }

          setApplyStatus(applyStatus, 'Accepted — verifying with broker…');

          const rsym   = _restingOpenSym || sym;
          const verify = await _t2FetchLegRows(rsym, consoleEl, { updateInputs: true, verify: { tp: sentTp, sl: sentSl } });

          applyBtn.disabled = false;

          if (!verify) {
            setApplyStatus(applyStatus, 'Broker re-read failed. Check resting orders.', 'error');
            _t2AddChangelog(consoleEl, 'Modify: re-read failed — verification incomplete');
            return;
          }

          const { tpMatch, slMatch } = verify;
          if (tpMatch && slMatch) {
            _t2State.staged = { tp: null, sl: null };
            ['tp', 'sl'].forEach(leg => {
              const el = consoleEl.querySelector('[data-staged="' + leg + '"]');
              if (el) el.style.display = 'none';
            });
            _t2UpdateStagedBar(consoleEl);
            setApplyStatus(applyStatus, 'MATCH — both legs confirmed at broker.', 'ok');
            _t2AddChangelog(consoleEl, 'Applied: TP $' + sentTp.toFixed(2) + ' · SL $' + sentSl.toFixed(2) + ' — both legs confirmed');
          } else {
            const synced  = [tpMatch && 'TP', slMatch && 'SL'].filter(Boolean);
            const drifted = [!tpMatch && 'TP', !slMatch && 'SL'].filter(Boolean);
            setApplyStatus(applyStatus,
              'MISMATCH: ' + drifted.join(' and ') + ' did not move' +
              (synced.length ? '; ' + synced.join(' and ') + ' confirmed' : '') +
              '. Legs are out of sync.',
              'error'
            );
            _t2AddChangelog(consoleEl, 'Modify MISMATCH: ' + drifted.join(', ') + ' not confirmed by broker');
            if (tpMatch) _t2State.staged.tp = null;
            if (slMatch) _t2State.staged.sl = null;
            _t2UpdateStagedBar(consoleEl);
          }

          _pollOrders();
        } catch (err) {
          applyBtn.disabled = false;
          const detail = err.data && err.data.detail ? err.data.detail : err.message;
          setApplyStatus(applyStatus, 'Error: ' + detail, 'error');
        }
      });
    }

    // ── Profit-only ticket (admin-gated) ──────────────────────────────────────
    const profitTpInp   = consoleEl && consoleEl.querySelector('.t2-profit-tp-inp');
    const profitQtyInp  = consoleEl && consoleEl.querySelector('.t2-profit-qty-inp');
    const profitTifSel  = consoleEl && consoleEl.querySelector('.t2-profit-tif-sel');
    const profitStatus  = consoleEl && consoleEl.querySelector('.t2-profit-status');
    const profitReview  = consoleEl && consoleEl.querySelector('.t2-profit-review');
    const profitRevBody = consoleEl && consoleEl.querySelector('.t2-profit-review-body');
    const profitRevBtn  = consoleEl && consoleEl.querySelector('.t2-profit-review-btn');
    const profitConfBtn = consoleEl && consoleEl.querySelector('.t2-profit-confirm-btn');

    function setProfitStatus(msg, cls) {
      if (!profitStatus) return;
      profitStatus.textContent = msg;
      profitStatus.className   = 't2-profit-status' + (cls ? ' ' + cls : '');
    }

    if (profitRevBtn) {
      profitRevBtn.addEventListener('click', e => {
        e.stopPropagation();
        const tp  = parseFloat(profitTpInp  && profitTpInp.value  || '0');
        const qty = parseInt(profitQtyInp   && profitQtyInp.value  || '0', 10);
        const tif = profitTifSel ? profitTifSel.value : 'gtc';
        if (!(tp > 0))   { setProfitStatus('Enter a valid TP limit price.', 'error'); return; }
        if (!(qty >= 1)) { setProfitStatus('Enter a valid quantity.', 'error'); return; }
        if (qty > cts)   { setProfitStatus('Qty exceeds contracts open (' + cts + ').', 'error'); return; }
        if (profitRevBody) profitRevBody.innerHTML =
          '<div class="t2-review-line"><span class="t2-review-lbl">TP limit</span> $' + tp.toFixed(2) + '</div>' +
          '<div class="t2-review-line"><span class="t2-review-lbl">Proceeds</span> ' + fmtProceeds(tp, qty) + '</div>' +
          '<div class="t2-review-line"><span class="t2-review-lbl">vs entry</span> ' + fmtGain(tp, qty) + '</div>' +
          (entry && tp < entry ? '<div class="t2-review-line" style="color:var(--warning)">⚠ TP below entry ($' + entry.toFixed(2) + ') — limit sells at a loss if filled</div>' : '') +
          '<div class="t2-review-line"><span class="t2-review-lbl">Qty / TIF</span> ' + qty + '× ' + tif.toUpperCase() + '</div>';
        if (profitReview) {
          profitReview.style.display = '';
          profitReview.dataset.tp    = tp;
          profitReview.dataset.qty   = qty;
          profitReview.dataset.tif   = tif;
        }
        setProfitStatus('', '');
      });
    }

    if (profitConfBtn) {
      profitConfBtn.addEventListener('click', async e => {
        e.stopPropagation();
        const tp  = parseFloat(profitReview && profitReview.dataset.tp  || '0');
        const qty = parseInt(profitReview   && profitReview.dataset.qty || '0', 10);
        const tif = (profitReview && profitReview.dataset.tif) || 'gtc';
        if (!(tp > 0) || !(qty >= 1)) { setProfitStatus('Review the order first.', 'error'); return; }
        profitConfBtn.disabled = true;
        setProfitStatus('Placing limit order…');
        try {
          const result = await apiPost('/api/v1/orders/close', { position_id: pid, order_type: 'limit', limit_price: tp, quantity: qty, tif });
          if (result.status === 'closing_pending') {
            setProfitStatus('Resting at $' + result.limit_price.toFixed(2) + ' ' + tif.toUpperCase() + ' — fill reconciles automatically.', 'ok');
            if (_restingOpenSym && consoleEl) fetchRestingOrders(_restingOpenSym, consoleEl);
          } else if (result.status === 'pdt_protected') {
            setProfitStatus('PDT protected — close manually.', 'error');
            profitConfBtn.disabled = false;
          } else {
            setProfitStatus('Unexpected: ' + result.status, 'warn');
            profitConfBtn.disabled = false;
          }
        } catch(err) {
          const detail = err.data && err.data.detail ? err.data.detail : err.message;
          setProfitStatus('Error: ' + detail, 'error');
          profitConfBtn.disabled = false;
        }
      });
    }

    // ── SELL NOW — wire any data-sell-pid buttons in the console ─────────────
    // _setSellNowState also rewires after each state change, so this only handles
    // the initial button created by buildConsoleHtml via _sellSlotContent.
    consoleEl && consoleEl.querySelectorAll('[data-sell-pid]').forEach(btn => {
      btn.addEventListener('pointerdown', e => { e.preventDefault(); _startSellNowHold(btn, btn.dataset.sellPid); });
      btn.addEventListener('pointerup',    _cancelSellNowHold);
      btn.addEventListener('pointercancel', _cancelSellNowHold);
      btn.addEventListener('pointerleave',  _cancelSellNowHold);
    });
  }

  // Updates live fields in the tier 2 console node without rebuilding it.
  // Called on each WS tick while the console is open (hot-path reattach).
  function updateConsoleLiveFields(consoleEl, pos) {
    const ps = priceState(pos.current_price, pos.price_age_secs);

    // Keep _t2State.mark current so leg metadata % from mark stays fresh.
    if (_t2State && pos.current_price != null) _t2State.mark = pos.current_price;

    function set(attr, text) {
      const el = consoleEl.querySelector('[data-live="' + attr + '"]');
      if (el) el.textContent = text;
    }

    // Trail state
    const tw = pos.trail_width != null ? (pos.trail_width * 100).toFixed(0) + '%' : '—';
    const trailArmEl = consoleEl.querySelector('[data-live="t2-trail-arm"]');
    if (trailArmEl) {
      trailArmEl.textContent = pos.trail_armed ? '⬆ armed' : '⭕ waiting';
      trailArmEl.classList.toggle('t2-val--armed', !!pos.trail_armed);
    }
    set('t2-trail-width', tw);
    set('t2-trail-stop',  pos.trail_stop_price ? fmtPrice(pos.trail_stop_price) : '—');
    const botSummaryEl = consoleEl.querySelector('.t2-bot-summary');
    if (botSummaryEl) botSummaryEl.classList.toggle('t2-bot-summary--armed', !!pos.trail_armed);

    // Truth-sync strategy select. Skip while a pending-intent selection is active
    // (user chose OCO but hasn't armed yet; truth still 'default'). Sync fires as
    // soon as truth moves (arm confirmed, bracket cancelled, position state changes)
    // or when the console is closed and rebuilt from scratch.
    const stratSelEl = consoleEl.querySelector('.t2-strategy-sel');
    if (stratSelEl) {
      const truth = pos.exit_layer || 'default';
      if (!(stratSelEl.value !== truth && truth === 'default')) stratSelEl.value = truth;
    }

    // Refresh leg metadata % from mark on every WS tick
    if (_t2State && _t2State.broker && pos.current_price != null) {
      const mark = pos.current_price;
      for (const leg of ['tp', 'sl']) {
        const price  = _t2State.broker[leg];
        const ordId  = _t2State.broker[leg === 'tp' ? 'tpId' : 'slId'];
        const ts     = _t2State.broker.confirmedAt;
        if (!price) continue;
        const metaEl = consoleEl.querySelector('[data-leg-meta="' + leg + '"]');
        if (!metaEl) continue;
        const pct  = ((price - mark) / mark * 100);
        const sign = pct >= 0 ? '+' : '';
        metaEl.innerHTML = '<span style="color:var(--text-muted);font-size:0.62rem">id&nbsp;' +
          (ordId || '?') + (ts ? ' · ' + ts : '') +
          ' · ' + sign + pct.toFixed(1) + '% from mark</span>';
      }
    }

    // Exit button — sync with closing_pending transitions.
    // In closing_pending the button stays enabled; click fires reprice path.
    const closeBtn = consoleEl.querySelector('.pos-console-close-btn');
    if (closeBtn && !closeBtn.disabled) {  // skip if temporarily disabled by reprice in-flight
      const isPending = pos.state === 'closing_pending';
      const tag = closeBtn.querySelector('.pos-preview-tag');
      if (isPending) {
        const resting = _closeRestingState.get(pos.position_id);
        if (tag) tag.textContent = resting
          ? 'resting $' + resting.price.toFixed(2) + ' · press to reprice'
          : 'resting limit · press to reprice · gated';
      } else {
        if (tag) tag.textContent = 'limit · may not fill · gated';
      }
    }
  }

  // Fetches resting orders.  For tier 2 consoles, drives the TP/SL leg rows
  // via _t2FetchLegRows.  Called on console open, after any mutation, and on
  // the 30 s poll cadence.
  async function fetchRestingOrders(sym, consoleEl) {
    if (!consoleEl || !sym) return;
    if (consoleEl.classList.contains('t2-console')) {
      return _t2FetchLegRows(sym, consoleEl);
    }
    // Legacy path for any non-tier-2 console still in the DOM.
    const el = consoleEl.querySelector('[data-live="resting-orders"]');
    if (!el) return;
    try {
      const data = await apiFetch('/api/orders/resting?option_symbol=' + encodeURIComponent(sym));
      if (!data.ok) { el.innerHTML = '<span class="pnl-badge stale">⚠ could not reach broker</span>'; return; }
      if (!data.orders || !data.orders.length) { el.innerHTML = '<span style="color:var(--text-muted);font-size:0.75rem">— none resting —</span>'; return; }
      el.innerHTML = data.orders.map(o => {
        const priceStr = o.stop_price ? 'stop $' + o.stop_price.toFixed(2) : (o.price ? 'limit $' + o.price.toFixed(2) : '—');
        const dur = o.duration ? o.duration.toUpperCase() : '';
        return '<div class="pos-target-row">' +
          '<span class="pos-target-type">' + (o.type || '?').toUpperCase() + '</span>' +
          '<span class="pos-target-price">' + priceStr + '</span>' +
          '<span class="pos-target-badge">' + (o.quantity || '?') + '× · ' + (o.status || '') + ' · ' + dur + '</span>' +
          '<span style="color:var(--text-muted);font-size:0.65rem;margin-left:0.4rem">id&nbsp;' + (o.order_id || '?') + '</span>' +
          '</div>';
      }).join('');
    } catch (_) {
      el.innerHTML = '<span class="pnl-badge stale">⚠ could not reach broker</span>';
    }
  }

  // Fetches /api/orders/working, updates _lastOrdersData, then re-renders positions.
  // Called on the 30 s interval and by cancel/modify handlers after an action completes.
  async function _pollOrders() {
    try {
      const data = await apiFetch('/api/orders/working');
      if (!data.ok) {
        _lastOrdersData = { ok: false, orders: null, fetchedAt: Date.now() };
      } else {
        _lastOrdersData = { ok: true, orders: data.orders || [], fetchedAt: Date.now() };
        if (window.CockpitProtect) window.CockpitProtect.noteOrders(data.orders || []);
      }
    } catch (err) {
      if (err.status === 403) {
        // Not authorized — stop polling.  Mirrors loadIndexLevels 403 handler.
        clearInterval(_workingInterval);
        _workingInterval = null;
      }
      _lastOrdersData = { ok: false, orders: null, fetchedAt: Date.now() };
    }
    renderPositions(currentPositions);
  }

  // Returns seconds-ago string for the last successful orders fetch, or '' if not yet fetched.
  // Only displayed when ok === true so stale data is never claimed as fresh.
  function _fmtOrdersAge() {
    if (_lastOrdersData.ok !== true || !_lastOrdersData.fetchedAt) return '';
    const secs = Math.round((Date.now() - _lastOrdersData.fetchedAt) / 1000);
    if (secs < 5)  return 'just refreshed';
    if (secs < 60) return 'refreshed ' + secs + 's ago';
    return 'refreshed ' + Math.floor(secs / 60) + 'm ago';
  }

  // Renders a single order row for the orphan section (unmatched working orders only).
  function _renderOrderRow(o) {
    const isStop  = o.classification === 'protective_stop';
    const isEntry = o.classification === 'entry';
    const dirCls  = isEntry ? 'call' : isStop ? 'put' : '';
    const clsLabel = isEntry ? 'ENTRY'
                   : isStop  ? 'STOP ⚠'
                   : o.classification === 'take_profit' ? 'TP'
                   : 'ORDER';
    const priceStr = o.stop_price
      ? 'stop $' + Number(o.stop_price).toFixed(2)
      : (o.price ? 'limit $' + Number(o.price).toFixed(2) : '—');
    const sym      = o.option_symbol || o.ticker || '?';
    const dur      = o.duration ? o.duration.toUpperCase() : '';
    const safeSym  = (sym + '').replace(/"/g, '&quot;');
    const untracked = !o.tracked
      ? ' <span class="pnl-badge stale" title="Broker has this order but system does not track it">untracked</span>'
      : '';
    const cancelBtn = '<button class="pos-console-btn' + (isStop ? ' danger' : '') + '"' +
      ' style="margin-left:auto;font-size:0.65rem;padding:0.1rem 0.4rem"' +
      ' data-cancel-id="' + o.order_id + '"' +
      ' data-classification="' + o.classification + '"' +
      ' data-ticker="' + (o.ticker || '') + '"' +
      ' data-sym="' + safeSym + '">Cancel</button>';
    return '<div class="pos-target-row" style="flex-wrap:wrap;gap:0.2rem 0.4rem;align-items:center"' +
      ' data-pos-id="" data-order-id="' + (o.order_id || '') + '">' +
      '<span class="pos-direction ' + dirCls + '" style="font-size:0.68rem;padding:0.1rem 0.3rem">' + clsLabel + '</span>' +
      '<span class="pos-target-type">' + (o.ticker || '?') + '</span>' +
      '<span class="pos-target-price" style="font-size:0.72rem;max-width:11rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="' + safeSym + '">' + sym + '</span>' +
      '<span class="pos-target-badge">' + priceStr + ' · ' + (o.quantity || '?') + '× · ' + (o.status || '') + (dur ? ' · ' + dur : '') + '</span>' +
      untracked +
      cancelBtn +
      '</div>';
  }

  // Returns a badge-only bracket status for a single position card.
  // Three states: checking… / ⚠ unreadable / OCO resting / — no bracket —
  function _renderOrdersForPosition(positionId) {
    if (_lastOrdersData.ok === null) {
      return '<div class="pos-orders-badge-row"><span style="color:var(--text-muted);font-size:0.72rem">checking…</span></div>';
    }
    if (_lastOrdersData.ok === false) {
      return '<div class="pos-orders-badge-row"><span class="pnl-badge stale">⚠ unreadable</span></div>';
    }
    const orders = (_lastOrdersData.orders || []).filter(
      o => o.bracket_position_id != null && String(o.bracket_position_id) === String(positionId)
    );
    if (!orders.length) {
      return '<div class="pos-orders-badge-row"><span style="color:var(--text-muted);font-size:0.72rem">— no bracket —</span></div>';
    }
    return '<div class="pos-orders-badge-row"><span class="pnl-badge" style="background:var(--accent-muted,#444);color:var(--text-on-accent,#fff);font-size:0.65rem">OCO resting</span></div>';
  }

  // Returns the always-present orphan section HTML.
  // Orphans: sell-side orders with bracket_position_id=null and tracked=false —
  // placed by the now-disabled exit-bracket endpoint which never wrote exit_layer='oco_bracket'.
  function _renderOrphanSection() {
    const hd = '<div class="pos-orphan-hd">Unmatched Orders</div>';
    if (_lastOrdersData.ok === null) {
      return '<section class="pos-orphan-section">' + hd +
        '<div class="pos-orphan-body"><span style="color:var(--text-muted);font-size:0.72rem">checking…</span></div>' +
        '</section>';
    }
    if (_lastOrdersData.ok === false) {
      return '<section class="pos-orphan-section">' + hd +
        '<div class="pos-orphan-body"><span class="pnl-badge stale">⚠ orders unreadable</span></div>' +
        '</section>';
    }
    const orphans = (_lastOrdersData.orders || []).filter(o => o.bracket_position_id == null && !o.tracked);
    if (!orphans.length) {
      return '<section class="pos-orphan-section pos-orphan-section--empty">' + hd +
        '<div class="pos-orphan-body"><span style="color:var(--text-muted);font-size:0.72rem">— none —</span></div>' +
        '</section>';
    }
    const age = _fmtOrdersAge();
    return '<section class="pos-orphan-section">' + hd +
      '<div class="pos-orphan-body">' +
      orphans.map(_renderOrderRow).join('') +
      (age ? '<div class="pos-orders-age">' + age + '</div>' : '') +
      '</div>' +
      '</section>';
  }

  // Wires cancel/modify/sell-now button handlers across a freshly rendered container.
  // Buttons are rebuilt each render, so listeners are always fresh.
  function _wireOrderHandlers(container) {
    container.querySelectorAll('[data-cancel-id]').forEach(btn => {
      btn.addEventListener('click', () => _onCancelWorkingOrder(btn));
    });
    container.querySelectorAll('[data-bracket-pid]').forEach(btn => {
      btn.addEventListener('click', () => _onCancelBracket(btn));
    });
    container.querySelectorAll('[data-modify-pid]').forEach(btn => {
      btn.addEventListener('click', () => _onModifyBracketLeg(btn));
    });
    // SELL NOW — hold mechanic: pointerdown starts 600ms hold, pointerup/cancel aborts early.
    container.querySelectorAll('[data-sell-pid]').forEach(btn => {
      btn.addEventListener('pointerdown', e => { e.preventDefault(); _startSellNowHold(btn, btn.dataset.sellPid); });
      btn.addEventListener('pointerup',    _cancelSellNowHold);
      btn.addEventListener('pointercancel', _cancelSellNowHold);
      btn.addEventListener('pointerleave',  _cancelSellNowHold);
    });
  }

  function _onCancelWorkingOrder(btn) {
    const orderId = btn.dataset.cancelId;
    const cls     = btn.dataset.classification;
    const ticker  = btn.dataset.ticker;
    const sym     = btn.dataset.sym;
    const isStop  = cls === 'protective_stop';

    const modalBody = isStop
      ? '<strong style="color:var(--danger)">⚠ This is a PROTECTIVE STOP for ' + ticker + '.</strong><br>' +
        'Canceling it leaves the <strong>' + ticker + '</strong> position <strong>completely unprotected</strong>.<br><br>' +
        'Order: <code style="font-size:0.8rem">' + sym + '</code> &nbsp; ID: <code style="font-size:0.8rem">' + orderId + '</code><br><br>' +
        '<span style="color:var(--danger);font-size:0.8rem">Only proceed if you intend to manage the exit manually.</span>'
      : 'Cancel this entry order?<br><br>' +
        'Order: <code style="font-size:0.8rem">' + sym + '</code> &nbsp; ID: <code style="font-size:0.8rem">' + orderId + '</code>';

    showConfirmModal({
      title:   isStop ? 'Cancel Stop — ' + ticker + ' will be EXPOSED' : 'Cancel Entry Order',
      body:    modalBody,
      okLabel: isStop ? 'Cancel Stop — leave exposed' : 'Cancel Order',
      okClass: isStop ? 'danger' : '',
      onOk: async (setStatus) => {
        setStatus('Canceling…');
        try {
          const result = await apiPost('/api/orders/cancel', { order_id: orderId });
          if (result.ok) {
            setStatus('Canceled', 'ok');
            _pollOrders();
          } else if (result.reason === 'already_filled') {
            setStatus('Already filled — position may now exist. Refreshing…', 'error');
            _pollOrders();
          } else {
            setStatus('Error: ' + (result.error || 'cancel failed'), 'error');
          }
        } catch (err) {
          const detail = err.data && err.data.detail ? err.data.detail : err.message;
          setStatus('Error: ' + detail, 'error');
        }
      },
    });
  }

  function _onCancelBracket(btn) {
    const positionId = btn.dataset.bracketPid;
    const ticker     = btn.dataset.ticker;
    const sym        = btn.dataset.sym;

    showConfirmModal({
      title:   'Cancel OCO Bracket — ' + ticker,
      body:    '<strong style="color:var(--danger)">Both legs of the OCO bracket will be cancelled.</strong><br><br>' +
               'The TP limit <em>and</em> the protective stop for <strong>' + ticker + '</strong> will be removed. ' +
               'Bot price-driven exits (trail stop, hard stop, ATR stop) will resume within ~30 seconds.<br><br>' +
               'Option: <code style="font-size:0.8rem">' + sym + '</code>',
      okLabel: 'Cancel bracket — both legs',
      okClass: 'danger',
      onOk: async (setStatus) => {
        setStatus('Canceling bracket…');
        try {
          const result = await apiPost('/api/orders/cancel-bracket', { position_id: positionId });
          if (result.ok) {
            setStatus('Bracket canceled — bot exits resumed', 'ok');
            _pollOrders();
          } else if (result.reason === 'already_filled') {
            setStatus('A leg already filled — position is closing. Refreshing…', 'error');
            _pollOrders();
          } else {
            setStatus('Error: ' + (result.error || 'cancel failed'), 'error');
          }
        } catch (err) {
          const detail = err.data && err.data.detail ? err.data.detail : err.message;
          setStatus('Error: ' + detail, 'error');
        }
      },
    });
  }

  function _onModifyBracketLeg(btn) {
    const positionId     = btn.dataset.modifyPid;
    const classification = btn.dataset.classification;
    const ticker         = btn.dataset.ticker;
    const currentPrice   = btn.dataset.currentPrice;
    const isStop         = classification === 'protective_stop';
    const input          = btn.parentElement.querySelector('input.pos-modify-input');
    if (!input) return;

    const rawVal = parseFloat(input.value);
    if (!rawVal || rawVal <= 0 || isNaN(rawVal)) {
      input.style.outline = '1.5px solid var(--danger)';
      input.focus();
      return;
    }
    input.style.outline = '';
    const newPrice   = rawVal.toFixed(2);
    const legLabel   = isStop ? 'stop-loss'   : 'take-profit';
    const otherLabel = isStop ? 'take-profit' : 'stop-loss';
    const fieldLabel = isStop ? 'stop trigger' : 'limit price';

    showConfirmModal({
      title:   'Modify ' + (isStop ? 'Stop' : 'Take-Profit') + ' — ' + ticker,
      body:    '<strong style="color:var(--danger)">⚠ This modifies a LIVE resting order.</strong><br><br>' +
               'Change the <strong>' + legLabel + '</strong> leg for <strong>' + ticker + '</strong>:<br>' +
               '<code style="font-size:0.82rem">' + fieldLabel + ': $' + currentPrice + ' → $' + newPrice + '</code><br><br>' +
               'The <strong>' + otherLabel + '</strong> leg is unchanged.<br>' +
               '<span style="color:var(--text-muted);font-size:0.76rem">Sent as a PUT to the broker — no cancel occurs. Both legs remain live during the update.</span>',
      okLabel: 'Update at broker',
      okClass: '',
      onOk: async (setStatus) => {
        setStatus('Sending to broker…');
        try {
          const payload = isStop
            ? { position_id: positionId, stop_price: rawVal }
            : { position_id: positionId, tp_price:   rawVal };
          const result = await apiPost('/api/orders/modify-bracket', payload);
          if (result.ok) {
            setStatus(result.message || 'Bracket updated', 'ok');
            _pollOrders();
          } else if (result.reason === 'partial') {
            setStatus(_modifyErrText(result, 'Partial update — check working orders'), 'error');
            _pollOrders();
          } else {
            setStatus('Error: ' + _modifyErrText(result, 'update failed'), 'error');
          }
        } catch (err) {
          const detail = err.data && err.data.detail ? err.data.detail : err.message;
          setStatus('Error: ' + detail, 'error');
        }
      },
    });
  }

  // ── SELL NOW mechanics ───────────────────────────────────────────────────────
  // Shared by both entry points: strip chip (rs-sell-slot) and card TP row.
  // Hold = 600ms press-and-hold. Release before 600ms cancels with no action.
  // During hold: mid is fetched and fresh orders are read. After hold completes
  // the modify fires immediately without a second confirm step.

  function _startSellNowHold(btn, positionId) {
    if (_sellNowInFlight.has(positionId)) return;
    _cancelSellNowHold();
    _sellNowHoldBtn = btn;

    let remaining = 600;
    const TICK    = 50;
    btn.textContent = '600ms…';
    _sellNowHoldInterval = setInterval(() => {
      remaining -= TICK;
      if (remaining > 0) btn.textContent = remaining + 'ms…';
    }, TICK);

    _sellNowHoldTimer = setTimeout(() => {
      clearInterval(_sellNowHoldInterval);
      _sellNowHoldInterval = null;
      _sellNowHoldTimer    = null;
      const pid = positionId;
      const b   = _sellNowHoldBtn;
      _sellNowHoldBtn = null;
      if (b) b.textContent = 'Fetching…';
      _executeSellNow(pid);
    }, 600);
  }

  function _cancelSellNowHold() {
    if (_sellNowHoldTimer) { clearTimeout(_sellNowHoldTimer); _sellNowHoldTimer = null; }
    if (_sellNowHoldInterval) { clearInterval(_sellNowHoldInterval); _sellNowHoldInterval = null; }
    if (_sellNowHoldBtn) {
      _sellNowHoldBtn.textContent = 'SELL NOW';
      _sellNowHoldBtn = null;
    }
  }

  function _setSellNowState(positionId, state) {
    _sellNowState.set(positionId, state);
    // Update all live DOM elements for this position without a full re-render.
    const pos = currentPositions.find(p => p.position_id === positionId) || null;
    document.querySelectorAll(
      '.rs-sell-slot[data-spid="' + positionId + '"], .rs-sell-slot'
    ).forEach(slot => {
      // rs-sell-slot elements don't carry the position id — find via parent chip.
      const chip = slot.closest('[data-pos-id]');
      if (chip && chip.dataset.posId === positionId) {
        slot.innerHTML = _sellSlotContent(positionId, pos);
        // Re-wire the new button if it has data-sell-pid.
        const btn = slot.querySelector('[data-sell-pid]');
        if (btn) {
          btn.addEventListener('pointerdown', e => { e.preventDefault(); _startSellNowHold(btn, positionId); });
          btn.addEventListener('pointerup',    _cancelSellNowHold);
          btn.addEventListener('pointercancel', _cancelSellNowHold);
          btn.addEventListener('pointerleave',  _cancelSellNowHold);
        }
      }
    });
    // Also update any matching sell slots inside the position console (TP row).
    // Re-render is handled by the next _pollOrders() call; transient states are
    // visible via the button text set imperatively in _startSellNowHold.
  }

  async function _executeSellNow(positionId) {
    if (_sellNowInFlight.has(positionId)) return;
    _sellNowInFlight.add(positionId);
    _setSellNowState(positionId, { status: 'fetching' });

    const abort = (msg) => {
      _sellNowInFlight.delete(positionId);
      _setSellNowState(positionId, { status: 'error', msg });
    };

    try {
      // 1. Resolve position for chain/quote params.
      const pos = currentPositions.find(p => p.position_id === positionId);
      if (!pos) return abort('Position not found in local state');

      // 2. Fetch mid — abort immediately on bad quote.
      let sentPrice;
      try {
        const optionType = (pos.direction || '').includes('put') ? 'put' : 'call';
        const px = (pos.current_price > 0) ? pos.current_price : pos.strike;
        const params = new URLSearchParams({
          ticker:      pos.ticker,
          strike:      pos.strike,
          expiry:      pos.expiry,
          option_type: optionType,
          price:       px,
        });
        const q = await apiFetch('/api/chain/quote?' + params);
        const bid = q.bid ?? 0;
        const ask = q.ask ?? 0;
        if (bid <= 0 || ask <= 0) return abort('Invalid quote — bid=' + bid + ' ask=' + ask);
        // sentPrice is the 2-decimal value actually sent to the broker via change_order().
        // Confirmation compares against sentPrice, not the raw mid, to avoid spurious
        // unverified when rounding shifts the last decimal (e.g. raw 1.835 → sent 1.84).
        sentPrice = parseFloat(optionMid(bid, ask).toFixed(2));
      } catch (err) {
        return abort('Quote fetch failed — ' + (err.message || 'network error'));
      }

      // 3. Fresh order read — verify TP leg is still resting and modifiable.
      let freshOrders;
      try {
        freshOrders = await apiFetch('/api/orders/working');
      } catch (err) {
        return abort('Orders read failed — ' + (err.message || 'network error'));
      }
      if (!freshOrders.ok) return abort('Orders unreadable — ' + (freshOrders.error || 'broker error'));

      const tpLeg = (freshOrders.orders || []).find(o =>
        o.classification === 'take_profit' &&
        String(o.bracket_position_id) === String(positionId)
      );
      if (!tpLeg) return abort('No TP leg in fresh read — bracket may have filled or been canceled');

      const TERMINAL = ['filled', 'canceled', 'rejected', 'expired', 'partially_filled'];
      if (tpLeg.status === 'pending') {
        return abort('Market closed — order suspended, cannot reprice');
      }
      if (TERMINAL.includes(tpLeg.status)) {
        return abort('TP leg is ' + tpLeg.status + ' — cannot reprice');
      }

      // 4. Fire the modify.
      _setSellNowState(positionId, { status: 'sent' });
      let modResult;
      try {
        modResult = await apiPost('/api/orders/modify-bracket', {
          position_id: positionId,
          tp_price:    sentPrice,
        });
      } catch (err) {
        _sellNowInFlight.delete(positionId);
        return _setSellNowState(positionId, { status: 'error', msg: 'Modify failed — ' + (err.message || 'network error') });
      }
      if (!modResult.ok) {
        _sellNowInFlight.delete(positionId);
        return _setSellNowState(positionId, { status: 'error', msg: _modifyErrText(modResult, 'Broker rejected modify') });
      }

      // 5. Confirmation read — 1200ms wait, one retry at 800ms if inconclusive.
      // Compare leg.price against sentPrice (the rounded value the broker received),
      // not the raw mid, so floating-point rounding never causes a spurious unverified.
      const checkLeg = async () => {
        try {
          const r = await apiFetch('/api/orders/working');
          if (!r.ok) return null;
          return (r.orders || []).find(o =>
            o.classification === 'take_profit' &&
            String(o.bracket_position_id) === String(positionId)
          ) || null;
        } catch (_) { return null; }
      };

      await new Promise(r => setTimeout(r, 1200));
      let leg = await checkLeg();
      let confirmed = leg && Math.abs((leg.price || 0) - sentPrice) < 0.005;

      if (!confirmed && leg) {
        // Inconclusive (leg exists, old price) — one retry.
        await new Promise(r => setTimeout(r, 800));
        leg = await checkLeg();
        confirmed = leg && Math.abs((leg.price || 0) - sentPrice) < 0.005;
      }

      _sellNowInFlight.delete(positionId);
      _setSellNowState(positionId, confirmed
        ? { status: 'confirmed', mid: sentPrice }
        : { status: 'unverified' }
      );
      _pollOrders();

    } catch (err) {
      // Outer catch: releases the in-flight lock on any unexpected async exception
      // so the button never gets stuck disabled. Named exception per constraint.
      _sellNowInFlight.delete(positionId);
      _setSellNowState(positionId, { status: 'error', msg: 'Unexpected error — check console' });
      throw err;
    }
  }

  // ── Stage 3b: SELL ALL sheet ──────────────────────────────────────────────

  // Classify one position for the sheet. Does NOT fire anything.
  // ordersData must be the parsed JSON body from GET /api/orders/working.
  function _deriveSellAllMethod(pos, ordersData) {
    if (!ordersData.ok) return { method: 'skip', reason: 'Orders unreadable' };
    const TERMINAL = ['filled', 'canceled', 'rejected', 'expired', 'partially_filled'];
    const tpLeg = (ordersData.orders || []).find(o =>
      o.classification === 'take_profit' &&
      String(o.bracket_position_id) === String(pos.position_id)
    );
    if (!tpLeg) return { method: 'skip', reason: 'No bracket resting' };
    if (tpLeg.status === 'pending') return { method: 'skip', reason: 'Market closed — order suspended' };
    if (TERMINAL.includes(tpLeg.status)) return { method: 'skip', reason: 'TP leg ' + tpLeg.status };
    if (priceState(pos.current_price, pos.price_age_secs).state !== 'live') {
      return { method: 'skip', reason: 'No price data' };
    }
    return { method: 'reprice', reason: null };
  }

  // Builds one position row for the sheet. outcomeEl is hidden until execution runs.
  function _buildSaRowHtml(pos, det) {
    const dir       = (pos.direction || '').toLowerCase().includes('put') ? 'put' : 'call';
    const strikeStr = pos.strike ? '$' + parseFloat(pos.strike).toFixed(0) : '—';
    const expShort  = pos.expiry ? pos.expiry.slice(5).replace('-', '/') : '—';
    const qty       = (pos.contracts_open != null ? pos.contracts_open : '—') + 'c';

    let pnlHtml;
    if (pos.unrealized_pnl != null) {
      const cls  = pos.unrealized_pnl >= 0 ? 'positive' : 'negative';
      const sign = pos.unrealized_pnl >= 0 ? '+' : '';
      const age  = pos.price_age_secs != null ? Math.round(pos.price_age_secs) + 's old' : '?s old';
      pnlHtml = `<span class="sa-pnl ${cls}">${sign}${fmt$(Math.round(pos.unrealized_pnl))} · ${fmtPct(pos.unrealized_pnl_pct)} at last price <span class="sa-meta">(${age})</span></span>`;
    } else {
      pnlHtml = `<span class="sa-pnl neutral">P&amp;L unavailable — no price data</span>`;
    }

    const badgeCls   = det.method === 'reprice' ? 'reprice' : 'skip';
    const badgeLabel = det.method === 'reprice' ? 'REPRICE TP' : 'SKIP';
    const methodDesc = det.method === 'reprice' ? 'Reprice TP leg to current mid' : det.reason;

    return `<div class="sa-row">
  <div class="sa-row-hd">
    <span class="sa-ticker">${pos.ticker}</span>
    <span class="sa-dir ${dir}">${dir === 'put' ? 'PUT' : 'CALL'}</span>
    <span class="sa-meta">${strikeStr} ${expShort} · ${qty}</span>
  </div>
  <div class="sa-method"><span class="sa-badge ${badgeCls}">${badgeLabel}</span>${methodDesc}</div>
  ${pnlHtml}
  <div class="sa-outcome" data-sa-outcome="${pos.position_id}" style="display:none"></div>
</div>`;
  }

  // Opens the SELL ALL sheet. Fetches fresh positions + working orders on open,
  // derives method per position, then waits for user to confirm before executing.
  async function _openSellAllSheet() {
    const modal      = document.getElementById('sellAllModal');
    const sheetBody  = document.getElementById('saSheetBody');
    const advisory   = document.getElementById('saAdvisory');
    const statusEl   = document.getElementById('saStatus');
    const cancelBtn  = document.getElementById('saCancel');
    let   confirmBtn = document.getElementById('saConfirm');

    // Reset to loading state before showing.
    sheetBody.innerHTML    = '<span class="sa-loading">Loading positions&hellip;</span>';
    advisory.style.display = 'none';
    confirmBtn.disabled    = true;
    confirmBtn.textContent = 'Reprice 0 TP legs';
    statusEl.textContent   = '';
    statusEl.className     = 'dash-modal-status';
    cancelBtn.disabled     = false;
    cancelBtn.textContent  = 'Cancel';
    modal.style.display    = 'flex';

    // Fresh reads — re-fetching rather than using cached poll data so the
    // sheet reflects now, not up to 30 s ago.
    let posResp, ordersData;
    try {
      [posResp, ordersData] = await Promise.all([
        apiFetch('/api/positions'),
        apiFetch('/api/orders/working'),
      ]);
    } catch (err) {
      sheetBody.innerHTML = `<span class="sa-error">Failed to load: ${err.message || 'network error'}</span>`;
      return;
    }

    const open = (posResp.positions || []).filter(
      p => p.state === 'open' || p.state === 'closing_pending'
    );

    if (open.length === 0) {
      sheetBody.innerHTML    = '<span class="sa-loading">No open positions — nothing to act on.</span>';
      advisory.style.display = 'none';
      return;
    }

    const rows       = open.map(pos => ({ pos, det: _deriveSellAllMethod(pos, ordersData) }));
    const actionable = rows.filter(r => r.det.method === 'reprice');

    sheetBody.innerHTML    = rows.map(r => _buildSaRowHtml(r.pos, r.det)).join('');
    advisory.style.display = '';

    // Clone confirm button to shed any listener from a previous sheet open.
    const newConfirm = confirmBtn.cloneNode(true);
    confirmBtn.parentNode.replaceChild(newConfirm, confirmBtn);
    confirmBtn = newConfirm;

    if (actionable.length === 0) {
      confirmBtn.disabled    = true;
      confirmBtn.textContent = 'No positions actionable';
    } else {
      confirmBtn.disabled    = false;
      confirmBtn.textContent = `Reprice ${actionable.length} TP leg${actionable.length !== 1 ? 's' : ''}`;

      confirmBtn.addEventListener('click', async () => {
        _sellAllInFlight      = true;
        confirmBtn.disabled   = true;
        cancelBtn.disabled    = true;
        statusEl.textContent  = `Executing — 0 of ${actionable.length} complete`;
        statusEl.className    = 'dash-modal-status';

        try {
          let done = 0;
          for (const { pos } of actionable) {
            const outcomeEl = sheetBody.querySelector(`[data-sa-outcome="${pos.position_id}"]`);
            if (outcomeEl) {
              outcomeEl.style.display = '';
              outcomeEl.className     = 'sa-outcome running';
              outcomeEl.textContent   = '⋯ Repricing…';
            }

            try {
              await _executeSellNow(pos.position_id);
            } catch (_) {
              // _executeSellNow wrote error state before re-throwing — swallow re-throw.
            }

            const st = _sellNowState.get(pos.position_id);
            if (outcomeEl) {
              if (st && st.status === 'confirmed') {
                outcomeEl.className   = 'sa-outcome confirmed';
                outcomeEl.textContent = `✓ Repriced to $${parseFloat(st.mid).toFixed(2)}`;
              } else if (st && st.status === 'unverified') {
                outcomeEl.className   = 'sa-outcome unverified';
                outcomeEl.textContent = '⚠ Sent — price unverified, check broker';
              } else {
                outcomeEl.className   = 'sa-outcome error';
                outcomeEl.textContent = '✗ ' + (st ? st.msg || 'Failed' : 'No state — check console');
              }
            }

            done++;
            statusEl.textContent = `Executing — ${done} of ${actionable.length} complete`;
          }

          statusEl.textContent = `Done — ${actionable.length} position${actionable.length !== 1 ? 's' : ''} processed`;
          statusEl.className   = 'dash-modal-status ok';
        } finally {
          _sellAllInFlight      = false;
          cancelBtn.disabled    = false;
          cancelBtn.textContent = 'Close';
        }
      });
    }
  }

  // Wired once at init. Backdrop click and Cancel close the sheet; confirm is
  // re-wired each time the sheet opens to avoid stale closure state.
  function _wireSellAllBtn() {
    const modal = document.getElementById('sellAllModal');
    if (!modal) return;

    // Delegate on the stable panel — #sellAllBtn lives inside #positionsBody which
    // gets body.innerHTML wiped on every WS tick, so a direct querySelector at init
    // would point to a destroyed element after the first render.
    const panel = document.getElementById('rightHistPanel');
    if (panel) {
      panel.addEventListener('click', e => {
        if (e.target.closest('#sellAllBtn')) _openSellAllSheet();
      });
    }

    document.getElementById('saCancel').addEventListener('click', () => {
      if (_sellAllInFlight) return;
      modal.style.display = 'none';
    });
    modal.addEventListener('click', e => {
      if (e.target === modal && !_sellAllInFlight) modal.style.display = 'none';
    });
  }

  // Builds the HTML for the inline management console.
  // Scale and Rebase are stubs. Exit at market uses the legacy modal path.
  // Order Ticket (Rungs 1-2) and Moving Stop A are wired via wireConsoleButtons.
  function buildConsoleHtml(pos) {
    const cts    = pos.contracts_open || 1;
    const entry  = pos.entry_price || 0;
    const sym    = pos.option_symbol || (pos.ticker + ' $' + pos.strike + ' ' + pos.direction);
    const layer  = pos.exit_layer || 'default';
    const isClose = pos.state === 'closing_pending';

    // Which legs are in edit vs propose mode
    const tpEdit    = (layer === 'oco_bracket' || layer === 'tp_only');
    const slEdit    = (layer === 'oco_bracket' || layer === 'stop_only');
    const tpDimmed  = (!tpEdit && layer !== 'default');
    const slDimmed  = (!slEdit && layer !== 'default');
    const proposeMode = (layer === 'default');

    // Trail state
    const tw = pos.trail_width != null ? (pos.trail_width * 100).toFixed(0) + '%' : '—';

    function legHtml(leg, isEdit, isDimmed) {
      const isProposeMode = !isEdit && !isDimmed;
      const label   = isProposeMode ? (leg === 'tp' ? 'TP' : 'SL') : (leg === 'tp' ? 'Take profit' : 'Stop loss');
      const dimNote = isDimmed ? ' <span class="t2-leg-dim-note">not resting</span>' : '';
      const cls     = 't2-leg' + (isDimmed ? ' t2-leg--dimmed' : '') + (isProposeMode ? ' t2-leg--propose' : '');
      const stagedEl = isEdit
        ? '<span class="t2-leg-staged" data-staged="' + leg + '" style="display:none"></span>'
        : '';
      const dis      = isDimmed ? ' disabled' : '';
      // SELL NOW (one-shot TP reprice to mid) was here; the card's fast Exit (js/fast-exit.js)
      // replaces it: it walks the TP leg from mid to the bid with the stop leg left live.
      // SELL ALL still uses _executeSellNow.
      const sellSlot = '';
      // In propose mode: meta row omitted — a shared hint sits outside both legs.
      const metaRow = isProposeMode ? '' :
        '<div class="t2-leg-meta" data-leg-meta="' + leg + '">' +
          '<span style="color:var(--text-muted);font-size:0.62rem">fetching…</span>' +
        '</div>';
      const priceRowInner =
        '<button class="t2-nudge" data-nudge="' + leg + '" data-dir="-1"' + dis + '>&#8722;</button>' +
        '<input type="number" class="t2-leg-inp" data-leg-inp="' + leg + '" step="0.01" min="0.01" placeholder="0.00"' + dis + '>' +
        '<button class="t2-nudge" data-nudge="' + leg + '" data-dir="1"' + dis + '>+</button>' +
        stagedEl;
      const annotEl = '<div class="t2-leg-annot" data-leg-annot="' + leg + '"></div>';
      if (isProposeMode) {
        return '<div class="' + cls + '" data-leg="' + leg + '">' +
          '<div class="t2-leg-inline-row">' +
            '<div class="t2-leg-label">' + label + '</div>' +
            '<div class="t2-leg-price-row">' + priceRowInner + '</div>' +
          '</div>' +
          annotEl +
        '</div>';
      }
      return '<div class="' + cls + '" data-leg="' + leg + '">' +
        '<div class="t2-leg-label">' + label + dimNote + '</div>' +
        '<div class="t2-leg-price-row">' + priceRowInner + '</div>' +
        metaRow +
        annotEl +
        sellSlot +
      '</div>';
    }

    const armRow = proposeMode
      ? '<div class="t2-arm-row" data-live="t2-arm-row">' +
          '<button class="t2-arm-btn" disabled>Arm bracket</button>' +
          '<div class="t2-arm-status" data-live="t2-arm-status"></div>' +
        '</div>'
      : '';

    const armedCls  = pos.trail_armed ? ' t2-val--armed' : '';
    const armedText = pos.trail_armed ? '&#11014; armed' : '&#11093; waiting';
    const trailStop = pos.trail_stop_price ? fmtPrice(pos.trail_stop_price) : '&mdash;';

    const mainSection = proposeMode
      ? '<div class="t2-bot-watch">' +
          '<div class="t2-watch-row"><span class="t2-watch-lbl">Trail arm</span>' +
            '<span class="t2-watch-val' + armedCls + '" data-live="t2-trail-arm">' + armedText + '</span></div>' +
          '<div class="t2-watch-row"><span class="t2-watch-lbl">Width</span>' +
            '<span class="t2-watch-val" data-live="t2-trail-width">' + tw + '</span></div>' +
          '<div class="t2-watch-row"><span class="t2-watch-lbl">Stop opt</span>' +
            '<span class="t2-watch-val" data-live="t2-trail-stop">' + trailStop + '</span></div>' +
        '</div>' +
        '<div class="t2-legs t2-legs--inline">' +
          '<div class="t2-legs-toggle-bar">' +
            '<button class="t2-mode-toggle" data-live="t2-mode-toggle">$</button>' +
            '<span class="t2-mode-hint">% relative to entry</span>' +
          '</div>' +
          legHtml('tp', false, false) +
          legHtml('sl', false, false) +
          '<div class="t2-legs-hint" data-live="t2-legs-hint">enter option premiums ($)</div>' +
        '</div>' +
        armRow
      : '<div class="t2-legs">' +
          '<div class="t2-legs-toggle-bar">' +
            '<button class="t2-mode-toggle" data-live="t2-mode-toggle">$</button>' +
            '<span class="t2-mode-hint">% relative to entry</span>' +
          '</div>' +
          legHtml('tp', tpEdit, tpDimmed) +
          legHtml('sl', slEdit, slDimmed) +
        '</div>' +
        '<div class="t2-bot-summary' + (pos.trail_armed ? ' t2-bot-summary--armed' : '') + '">' +
          '<span' + (pos.trail_armed ? ' class="t2-val--armed"' : '') + ' data-live="t2-trail-arm">' + armedText + '</span>' +
          '<span class="t2-bot-sep">&nbsp;&middot;&nbsp;</span>' +
          '<span data-live="t2-trail-width">' + tw + '</span>' +
          '<span class="t2-bot-sep">&nbsp;&middot;&nbsp;stop&nbsp;</span>' +
          '<span data-live="t2-trail-stop">' + trailStop + '</span>' +
        '</div>';

    // Strategy dropdown — 3 standard options; disabled transitions include the reason.
    // stop_only is an inherited state (TP filled), not a user-selectable strategy —
    // shown as a 4th read-only option only when that is the current layer.
    let stratOpts = '<option value="default"' + (layer === 'default' ? ' selected' : '') + '>Bot managed</option>';
    {
      let ocoDis = '', ocoSuffix = '';
      if (layer === 'tp_only')   { ocoDis = ' disabled'; ocoSuffix = ' — cancel TP first'; }
      if (layer === 'stop_only') { ocoDis = ' disabled'; ocoSuffix = ' — cancel stop first'; }
      stratOpts += '<option value="oco_bracket"' +
        (layer === 'oco_bracket' ? ' selected' : '') + ocoDis +
        '>OCO bracket' + ocoSuffix + '</option>';
    }
    {
      let tpDis = '', tpSuffix = '';
      if (layer === 'oco_bracket') { tpDis = ' disabled'; tpSuffix = ' — cancel bracket first'; }
      if (layer === 'stop_only')   { tpDis = ' disabled'; tpSuffix = ' — cancel stop first'; }
      if (layer === 'default')     { tpDis = ' disabled'; tpSuffix = ' — use profit ticket'; }
      stratOpts += '<option value="tp_only"' +
        (layer === 'tp_only' ? ' selected' : '') + tpDis +
        '>TP only' + tpSuffix + '</option>';
    }
    if (layer === 'stop_only') {
      stratOpts += '<option value="stop_only" selected disabled>Stop only (TP filled)</option>';
    }
    const stratSel = '<select class="t2-strategy-sel">' + stratOpts + '</select>';

    const profitSection = isAdmin
      ? '<div class="t2-profit-section">' +
          '<div class="t2-section-hd">Profit-only order</div>' +
          '<div class="pos-preview-tag" style="margin-bottom:0.4rem">Limit SELL &middot; does not cancel the stop</div>' +
          '<div class="t2-profit-row">' +
            '<span class="t2-profit-lbl">TP limit</span>' +
            '<span class="t2-profit-dollar">$</span>' +
            '<input class="t2-profit-tp-inp" type="number" step="0.01" min="0.01" placeholder="0.00">' +
            '<span class="t2-profit-lbl" style="margin-left:0.3rem">Qty</span>' +
            '<input class="t2-profit-qty-inp" type="number" min="1" max="' + cts + '" value="' + cts + '" style="width:2.8rem">' +
            '<select class="t2-profit-tif-sel"><option value="gtc">GTC</option><option value="day">DAY</option></select>' +
          '</div>' +
          '<button class="t2-profit-review-btn">Review</button>' +
          '<div class="t2-profit-status"></div>' +
          '<div class="t2-profit-review" style="display:none">' +
            '<div class="t2-profit-review-body"></div>' +
            '<button class="t2-profit-confirm-btn">Confirm order</button>' +
          '</div>' +
        '</div>'
      : '';

    return '<div class="pos-console t2-console">' +

      '<div class="t2-strategy-row">' +
        '<span class="t2-strategy-lbl">Exit strategy</span>' +
        '<code class="t2-sym-chip">' + sym + '</code>' +
        stratSel +
        '<span class="t2-strategy-status" data-live="t2-strategy-status"></span>' +
      '</div>' +

      mainSection +

      '<div class="t2-staged-bar" data-live="t2-staged-bar" style="display:none">' +
        '<span class="t2-staged-desc" data-live="t2-staged-desc"></span>' +
        '<div class="t2-staged-actions">' +
          '<button class="t2-apply-btn">Apply</button>' +
          '<button class="t2-discard-btn">Discard</button>' +
        '</div>' +
        '<div class="t2-apply-status" data-live="t2-apply-status"></div>' +
      '</div>' +

      profitSection +

      '<div class="t2-changelog-section">' +
        '<div class="t2-section-hd">Recent actions</div>' +
        '<div class="t2-changelog" data-live="t2-changelog">' +
          '<span style="color:var(--text-muted);font-size:0.62rem">&mdash; none yet &mdash;</span>' +
        '</div>' +
      '</div>' +

      '<div class="pos-console-actions">' +
        '<button class="pos-console-btn danger pos-console-close-btn"' +
          ' data-pos-id="' + pos.position_id + '"' +
          ' data-contracts="' + cts + '"' +
          ' data-symbol="' + (sym + '').replace(/"/g, '&quot;') + '"' +
          ' data-entry="' + entry + '">' +
          'Close ' + cts + '&times; at mid' +
          '<span class="pos-preview-tag">' + (isClose ? 'resting limit &middot; press to reprice &middot; gated' : 'limit &middot; may not fill &middot; gated') + '</span>' +
        '</button>' +
      '</div>' +

    '</div>';
  }

  // ── History tab ───────────────────────────────────────────────────────────

  function setupHistoryTab() {
    const tabPos   = document.getElementById('tabPositions');
    const tabHist  = document.getElementById('tabHistory');
    const tabOrd   = document.getElementById('tabOrder');
    const posBody  = document.getElementById('positionsBody');
    const histView = document.getElementById('historyView');
    const ordView  = document.getElementById('orderView');
    if (!tabPos || !tabHist) return;

    tabPos.addEventListener('click', () => {
      tabPos.classList.add('active');
      tabHist.classList.remove('active');
      tabOrd?.classList.remove('active');
      posBody.style.display  = '';
      histView.style.display = 'none';
      if (ordView) ordView.style.display = 'none';
      document.getElementById('positionsMeta').textContent = 'live';
    });

    tabHist.addEventListener('click', () => {
      tabHist.classList.add('active');
      tabPos.classList.remove('active');
      tabOrd?.classList.remove('active');
      posBody.style.display  = 'none';
      histView.style.display = '';
      if (ordView) ordView.style.display = 'none';
      document.getElementById('positionsMeta').textContent = 'closed';
      loadHistory(histCurrentPeriod);
    });

    if (tabOrd) {
      tabOrd.addEventListener('click', _activateOrderTab);
    }

    histView.querySelectorAll('.hist-period-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        histView.querySelectorAll('.hist-period-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        loadHistory(btn.dataset.period);
      });
    });

    if (isAdmin) {
      const scopeBar = document.getElementById('histScopeBar');
      if (scopeBar) scopeBar.style.display = '';
      fetchHistoryUsers();
      histView.querySelectorAll('.hist-scope-btn').forEach(btn => {
        btn.addEventListener('click', () => setHistScope(btn.dataset.scope, null));
      });
      const sel = document.getElementById('histUserSelect');
      if (sel) {
        sel.addEventListener('change', () => {
          if (sel.value) setHistScope('user', sel.value);
        });
      }
    } else {
      // Remove the All users button from the DOM entirely for non-admins.
      // histScopeBar stays display:none (never revealed), but omitting the
      // element prevents it from being discovered via DOM inspection.
      const allBtn = document.querySelector('#histScopeBar .hist-scope-btn[data-scope="all"]');
      if (allBtn) allBtn.remove();
    }
  }

  async function loadHistory(period) {
    histCurrentPeriod = period;
    const histBody    = document.getElementById('histBody');
    const histSummary = document.getElementById('histSummary');
    histBody.innerHTML    = '<div class="dash-placeholder">Loading…</div>';
    histSummary.innerHTML = '';
    try {
      let url = '/api/history?period=' + encodeURIComponent(period);
      if (isAdmin) {
        if (histCurrentScope === 'all')                          url += '&user=all';
        else if (histCurrentScope === 'user' && histCurrentUser) url += '&user=' + encodeURIComponent(histCurrentUser);
        // 'me': no ?user= — backend defaults to admin's own trades
      }
      const data = await apiFetch(url);
      renderHistory(data);
    } catch (err) {
      histBody.innerHTML = '<div class="dash-placeholder">Could not load history</div>';
    }
  }

  function renderHistory(data) {
    const summary     = data.summary || {};
    const trades      = data.trades  || [];
    const histSummary = document.getElementById('histSummary');
    const histBody    = document.getElementById('histBody');

    const winRateStr = summary.win_rate != null ? summary.win_rate.toFixed(1) + '%' : '—';
    const pnlTotal   = summary.total_pnl || 0;
    const pnlClass   = pnlTotal >= 0 ? 'positive' : 'negative';

    histSummary.innerHTML = `
<div class="hist-summary-row">
  <div class="hist-stat">
    <span class="hist-stat-label">Win Rate</span>
    <span class="hist-stat-value">${winRateStr}</span>
  </div>
  <div class="hist-stat">
    <span class="hist-stat-label">Total P&amp;L</span>
    <span class="hist-stat-value ${pnlClass}">${fmtPnl$(pnlTotal)}</span>
  </div>
  <div class="hist-stat">
    <span class="hist-stat-label">Trades</span>
    <span class="hist-stat-value">${summary.count || 0}</span>
  </div>
</div>`;

    if (!trades.length) {
      histBody.innerHTML = '<div class="dash-empty">No closed trades for this period</div>';
      return;
    }

    const showUser = isAdmin && histCurrentScope !== 'me';
    const userHdr  = showUser ? '<span class="hist-cell hist-col-user hist-hdr">User</span>' : '';
    const header   = `
<div class="hist-row hist-header">
  ${userHdr}
  <span class="hist-cell hist-col-date hist-hdr">Date</span>
  <span class="hist-cell hist-col-tkr  hist-hdr">Ticker</span>
  <span class="hist-cell hist-col-dir  hist-hdr">Dir</span>
  <span class="hist-cell hist-col-pnl  hist-hdr">P&amp;L</span>
  <span class="hist-cell hist-col-pct  hist-hdr">%</span>
</div>`;

    const rows = trades.map(t => {
      const dir    = (t.direction || '').toLowerCase().includes('put') ? 'put' : 'call';
      const pnlCls = t.realized_pnl >= 0 ? 'positive' : 'negative';
      const dt     = t.closed_at
        ? new Date(t.closed_at * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
        : '—';
      const userCell = showUser
        ? `<span class="hist-cell hist-col-user hist-uid hist-uid-link" data-uid="${t.user_id || ''}">${(t.user_id || '').slice(-6) || '—'}</span>`
        : '';
      const posId    = t.position_id || '';
      const extraCls = posId ? ' hist-row-clickable' : '';
      const extraDat = posId ? ` data-position-id="${posId}" data-ticker="${t.ticker || ''}"` : '';
      return `
<div class="hist-row${extraCls}"${extraDat}>
  ${userCell}
  <span class="hist-cell hist-col-date">${dt}</span>
  <span class="hist-cell hist-col-tkr hist-ticker">${t.ticker || '?'}</span>
  <span class="hist-cell hist-col-dir"><span class="hist-dir ${dir}">${dir === 'put' ? 'P' : 'C'}</span></span>
  <span class="hist-cell hist-col-pnl ${pnlCls}">${fmtPnl$(t.realized_pnl)}</span>
  <span class="hist-cell hist-col-pct ${pnlCls}">${fmtPct(t.pnl_pct)}</span>
</div>`;
    }).join('');

    histBody.innerHTML = header + rows;

    if (showUser) {
      histBody.querySelectorAll('.hist-uid-link').forEach(cell => {
        cell.addEventListener('click', () => {
          const uid = cell.dataset.uid;
          if (uid) setHistScope('user', uid);
        });
      });
    }

    histBody.querySelectorAll('.hist-row-clickable').forEach(row => {
      row.addEventListener('click', e => {
        if (e.target.classList.contains('hist-uid-link')) return;
        openCardModal(row.dataset.positionId, row.dataset.ticker);
      });
    });
  }

  function setHistScope(scope, userId) {
    if (!isAdmin && scope === 'all') return;
    histCurrentScope = scope;
    histCurrentUser  = userId || null;
    document.querySelectorAll('.hist-scope-btn').forEach(b =>
      b.classList.toggle('active', b.dataset.scope === scope && scope !== 'user'));
    const sel = document.getElementById('histUserSelect');
    if (sel) sel.value = (scope === 'user' && userId) ? userId : '';
    loadHistory(histCurrentPeriod);
  }

  async function fetchHistoryUsers() {
    try {
      const data = await apiFetch('/api/history/users');
      const sel  = document.getElementById('histUserSelect');
      if (!sel) return;
      (data.users || []).forEach(u => {
        const opt       = document.createElement('option');
        opt.value       = u.discord_id;
        opt.textContent = u.label;
        sel.appendChild(opt);
      });
    } catch (_) {}
  }

  // ── Confirmation modal (Part 3 + 4) ───────────────────────────────────────

  function setupModal() {
    document.getElementById('confirmCancel').addEventListener('click', closeModal);
  }

  function showConfirmModal({ title, body, okLabel, okClass, onOk, altLabel, altClass, onAlt }) {
    document.getElementById('confirmTitle').textContent  = title;
    document.getElementById('confirmBody').innerHTML     = body;
    document.getElementById('confirmStatus').textContent = '';
    document.getElementById('confirmStatus').className   = 'dash-modal-status';

    const okBtn = document.getElementById('confirmOk');
    okBtn.textContent = okLabel || 'Confirm';
    okBtn.className   = 'dash-modal-btn dash-modal-btn-ok' + (okClass ? ' ' + okClass : '');

    // Replace the button node to shed any stale event listener from a previous call
    const newOk = okBtn.cloneNode(true);
    okBtn.parentNode.replaceChild(newOk, okBtn);
    newOk.textContent = okLabel || 'Confirm';
    newOk.className   = 'dash-modal-btn dash-modal-btn-ok' + (okClass ? ' ' + okClass : '');
    // cloneNode copies the disabled attribute and data-* — a previous dialog's lockOk /
    // stale gate would otherwise carry over and open this one with OK already disabled.
    newOk.disabled = false;
    newOk.title    = '';
    delete newOk.dataset.locked;
    delete newOk.dataset.busy;

    // Optional secondary action (e.g. "Exit at market instead", "Rest at $X").
    // Wired whenever onAlt is given; visible initially only if altLabel is too —
    // an action result can reveal / relabel / hide it later.
    const altBtn = document.getElementById('confirmAlt');
    let newAlt = null;
    if (altBtn) {
      newAlt = altBtn.cloneNode(true);
      altBtn.parentNode.replaceChild(newAlt, altBtn);
      newAlt.className     = 'dash-modal-btn' + (altClass ? ' ' + altClass : '');
      newAlt.textContent   = altLabel || '';
      newAlt.style.display = (altLabel && onAlt) ? '' : 'none';
      newAlt.disabled      = false;
    }

    // Shared runner for both buttons. Both are disabled while an action is in flight
    // (no double submit across buttons). An action may return:
    //   { lockOk: '<label>' }  — an order is live at the broker; disable OK + relabel,
    //                             hide alt, so nothing can be re-submitted (202 registering)
    //   { okLabel: '<label>' } — needs another explicit click (price_moved "Confirm" /
    //                             "Place at $Y"); OK stays enabled, relabelled
    //   { altLabel: '<label>' } — reveal / relabel the secondary button ("Rest at $X")
    //   { hideAlt: true }      — hide the secondary button
    const run = async (fn) => {
      newOk.disabled = true;
      newOk.dataset.busy = '1';        // stale gate leaves the button alone while busy
      if (newAlt) newAlt.disabled = true;
      const setStatus = (msg, cls) => {
        const el = document.getElementById('confirmStatus');
        el.textContent = msg;
        el.className   = 'dash-modal-status' + (cls ? ' ' + cls : '');
        if (cls === 'ok') setTimeout(closeModal, 2500);
      };
      let res = null;
      try {
        res = await fn(setStatus);
      } catch (err) {
        const el = document.getElementById('confirmStatus');
        el.textContent = 'Unexpected error: ' + err.message;
        el.className   = 'dash-modal-status error';
      } finally {
        const lock = res && res.lockOk;
        delete newOk.dataset.busy;
        if (lock) newOk.dataset.locked = '1';
        newOk.disabled = !!lock;
        if (lock) newOk.textContent = lock;
        else if (res && res.okLabel) newOk.textContent = res.okLabel;
        if (newAlt) {
          newAlt.disabled = false;
          if (lock || (res && res.hideAlt)) newAlt.style.display = 'none';
          else if (res && res.altLabel && onAlt) {
            newAlt.textContent   = res.altLabel;
            newAlt.style.display = '';
          }
        }
        _applyStaleGate();   // entry dialog only: keep OK disabled if the quote is red
      }
    };
    newOk.addEventListener('click', () => run(onOk));
    if (newAlt && onAlt) newAlt.addEventListener('click', () => run(onAlt));

    document.getElementById('confirmModal').style.display = 'flex';
  }

  function closeModal() {
    document.getElementById('confirmModal').style.display = 'none';
  }

  // Close modal when clicking the overlay backdrop
  document.getElementById('confirmModal').addEventListener('click', e => {
    if (e.target === document.getElementById('confirmModal')) closeModal();
  });

  // ── Trade card modal ──────────────────────────────────────────────────────

  async function openCardModal(positionId, ticker) {
    const modal = document.getElementById('cardModal');
    const img   = document.getElementById('cardModalImg');
    const err   = document.getElementById('cardModalErr');
    const dl    = document.getElementById('cardModalDownload');
    const spin  = document.getElementById('cardModalSpinner');

    img.style.display   = 'none';
    err.style.display   = 'none';
    dl.style.display    = 'none';
    spin.style.display  = 'block';
    err.textContent     = '';
    modal.style.display = 'flex';

    try {
      const resp = await fetch(
        API + '/api/trade-card?position_id=' + encodeURIComponent(positionId),
        { headers: authHeaders() },
      );
      if (!resp.ok) {
        spin.style.display = 'none';
        err.textContent    = resp.status === 403 ? 'Not available' : "Couldn't generate card";
        err.style.display  = 'block';
        return;
      }
      const blob = await resp.blob();
      const url  = URL.createObjectURL(blob);
      if (img._cardUrl) URL.revokeObjectURL(img._cardUrl);
      img._cardUrl       = url;
      img.src            = url;
      spin.style.display = 'none';
      img.style.display  = 'block';
      dl.style.display   = 'inline-block';
      dl.onclick = () => {
        const a    = document.createElement('a');
        a.href     = url;
        a.download = (ticker || 'trade') + '_card.png';
        a.click();
      };
    } catch {
      spin.style.display = 'none';
      err.textContent    = "Couldn't generate card";
      err.style.display  = 'block';
    }
  }

  function closeCardModal() {
    const modal = document.getElementById('cardModal');
    const img   = document.getElementById('cardModalImg');
    modal.style.display = 'none';
    if (img._cardUrl) {
      URL.revokeObjectURL(img._cardUrl);
      img._cardUrl = null;
      img.src = '';
    }
  }

  document.getElementById('cardModalClose').addEventListener('click', closeCardModal);
  document.getElementById('cardModal').addEventListener('click', e => {
    if (e.target === document.getElementById('cardModal')) closeCardModal();
  });

  // ── Panel health ──────────────────────────────────────────────────────────

  function _fmtAge(secs) {
    if (secs == null || secs < 0) return '';
    if (secs < 60)   return Math.round(secs) + 's';
    if (secs < 3600) return Math.round(secs / 60) + 'm';
    return Math.round(secs / 3600) + 'h';
  }

  async function loadPanelHealth() {
    const dot = document.getElementById('rcHealthDot');
    try {
      const d = await apiFetch('/api/panel-health');

      // Drive the dot from the overall rollup
      if (dot) {
        const cls = d.overall === 'healthy' ? 'live'
                  : d.overall === 'degraded' ? 'stale'
                  : 'error';
        dot.className = 'cmd-rc-health-dot ' + cls;
      }

      // Populate popover body
      const body = document.getElementById('rcHealthPopoverBody');
      if (!body || !d.panels) return;

      const SESSION_LABEL = {
        open:      'MARKET OPEN',
        closed:    'MARKET CLOSED',
        premarket: 'PRE-MARKET',
      };
      const sesHtml = `<div class="rc-health-session-row">${SESSION_LABEL[d.market_session] || d.market_session}</div>`;

      const rowsHtml = Object.entries(d.panels).map(([key, panel]) => {
        const state   = panel.state || 'error';
        const agePart = panel.age_secs != null ? ' · ' + _fmtAge(panel.age_secs) : '';
        const notePart = panel.note ? ` · ${panel.note}` : '';
        const label   = key.replace(/_/g, ' ');
        const badgeCls = state === 'n/a' ? 'na' : state;
        const badgeTxt = state === 'n/a' ? 'n/a' : state.toUpperCase() + agePart + notePart;
        return `<div class="rc-health-row">` +
          `<span class="rc-health-name">${label}</span>` +
          `<span class="rc-health-badge ${badgeCls}">${badgeTxt}</span>` +
          `</div>`;
      }).join('');

      body.innerHTML = sesHtml + rowsHtml;

    } catch (_) {
      if (dot) dot.className = 'cmd-rc-health-dot error';
    }
  }

  function setupHealthPopover() {
    if (!isAdmin) return;
    const cell    = document.getElementById('rcHealthCell');
    const popover = document.getElementById('rcHealthPopover');
    if (!cell || !popover) return;

    function showPopover() {
      const r = cell.getBoundingClientRect();
      popover.style.top   = (r.bottom + 4) + 'px';
      popover.style.right = (window.innerWidth - r.right) + 'px';
      popover.classList.add('visible');
      popover.setAttribute('aria-hidden', 'false');
    }

    function hidePopover() {
      popover.classList.remove('visible');
      popover.setAttribute('aria-hidden', 'true');
    }

    cell.addEventListener('mouseenter', showPopover);
    cell.addEventListener('mouseleave', (e) => {
      if (!cell.contains(e.relatedTarget) && !popover.contains(e.relatedTarget)) {
        hidePopover();
      }
    });
    popover.addEventListener('mouseleave', (e) => {
      if (!cell.contains(e.relatedTarget) && !popover.contains(e.relatedTarget)) {
        hidePopover();
      }
    });

    // Toggle on click (also works on touch)
    cell.addEventListener('click', (e) => {
      e.stopPropagation();
      if (popover.classList.contains('visible')) {
        hidePopover();
      } else {
        showPopover();
      }
    });

    // Close on outside click
    document.addEventListener('click', (e) => {
      if (!cell.contains(e.target) && !popover.contains(e.target)) {
        hidePopover();
      }
    });
  }

  function setupBasketTooltip() {
    const tip  = document.getElementById('basketTip');
    const body = document.getElementById('flowSectorBody');
    if (!tip || !body) return;

    let activeEl = null;

    function show(nameEl) {
      const idx = parseInt(nameEl.dataset.bidx, 10);
      if (!_lastBaskets || isNaN(idx)) return;
      const b = _lastBaskets[idx];
      if (!b) return;

      const tf  = _lastBasketsTimeframe;
      const rs  = b.rs_vs_spy != null ? (b.rs_vs_spy >= 0 ? '+' : '') + b.rs_vs_spy.toFixed(1) + '%' : '—';
      const hd  = b.etf
        ? `${b.etf} ${rs} vs SPY · your ${b.total} names`
        : `no liquid ETF — mean of ${b.pct_n} monitored names`;
      const coverNote   = (b.etf && b.pct_n < b.total)
        ? `<div class="basket-tip-note">mean covers ${b.pct_n} of ${b.total}</div>` : '';
      const missingNote = (b.missing > 0)
        ? `<div class="basket-tip-note">${b.missing} members had no scan data</div>` : '';

      const memberRows = (b.members || []).map(m => {
        let biasHtml;
        if (m.bias === null || m.bias === undefined) {
          biasHtml = `<span class="basket-tip-bias muted">—</span><span class="basket-tip-nd">n/d</span>`;
        } else {
          const g = m.bias === 'bull' ? '▲' : m.bias === 'bear' ? '▼' : '—';
          biasHtml = `<span class="basket-tip-bias ${m.bias}">${g}</span>`;
        }
        const pctStr = m.pct != null ? (m.pct >= 0 ? '+' : '') + m.pct.toFixed(1) + '%' : '—';
        return `<div class="basket-tip-member">${biasHtml}<span class="basket-tip-ticker">${m.ticker}</span><span class="basket-tip-pct">${pctStr}</span></div>`;
      }).join('');

      tip.innerHTML = `<div class="basket-tip-hd">${hd}</div>${coverNote}${missingNote}<div class="basket-tip-tf">clouds ${tf}</div><div class="basket-tip-members">${memberRows}</div>`;

      // Measure height while invisible — position:fixed with no insets defaults to
      // viewport origin on first show, so don't rely on the user-visible path.
      tip.style.visibility = 'hidden';
      tip.style.display    = 'block';
      const tipH = tip.offsetHeight;
      tip.style.visibility = '';
      tip.style.display    = '';

      const r = nameEl.getBoundingClientRect();
      tip.style.left = Math.min(r.left, window.innerWidth - 290) + 'px';
      if (tipH <= r.top - 10) {
        tip.style.bottom = (window.innerHeight - r.top + 6) + 'px';
        tip.style.top    = '';
      } else {
        tip.style.top    = (r.bottom + 6) + 'px';
        tip.style.bottom = '';
      }
      tip.classList.add('visible');
      tip.setAttribute('aria-hidden', 'false');
      activeEl = nameEl;
    }

    function hide() {
      tip.classList.remove('visible');
      tip.setAttribute('aria-hidden', 'true');
      activeEl = null;
    }

    body.addEventListener('mouseover', e => {
      const nameEl = e.target.closest('.basket-name');
      if (nameEl && nameEl !== activeEl) show(nameEl);
    });
    body.addEventListener('mouseleave', e => {
      if (!tip.contains(e.relatedTarget)) hide();
    });
    tip.addEventListener('mouseleave', e => {
      if (!body.contains(e.relatedTarget)) hide();
    });
    document.addEventListener('click', e => {
      if (!body.contains(e.target) && !tip.contains(e.target)) hide();
    });
  }

  // ── GEX analysis modal ────────────────────────────────────────────────────
  // Surface 1: per-position pop-out with GEX terrain + projection calculator.
  // Surface 2: bottom-strip GEX FLIP cell populated by loadGexFlipCell().

  function setupGexModal() {
    document.getElementById('gexModalClose').addEventListener('click', closeGexModal);
    document.getElementById('gexModal').addEventListener('click', e => {
      if (e.target === document.getElementById('gexModal')) closeGexModal();
    });

    // Level quick-fill buttons
    ['gexBtnPutWall', 'gexBtnMagnet', 'gexBtnCallWall'].forEach(id => {
      document.getElementById(id).addEventListener('click', () => {
        if (!gexData || !gexData.available) return;
        const level = id === 'gexBtnPutWall'  ? gexData.put_wall
                    : id === 'gexBtnMagnet'    ? gexData.gamma_magnet
                    :                             gexData.call_wall;
        if (level == null) return;
        const inp = document.getElementById('gexTargetInput');
        if (inp) { inp.value = level.toFixed(2); scheduleGexProjection(); }
      });
    });

    // Target input: debounced projection refresh
    document.getElementById('gexTargetInput').addEventListener('input', scheduleGexProjection);

    // Exit bracket section
    ['gexExitBracket', 'gexExitLimit'].forEach(id => {
      document.getElementById(id).addEventListener('change', () => {
        const isBracket = document.getElementById('gexExitBracket').checked;
        const stopRow   = document.getElementById('gexExitStopRow');
        if (stopRow) stopRow.style.display = isBracket ? '' : 'none';
        _renderExitSummary();
      });
    });
    ['gexExitTp', 'gexExitStop'].forEach(id => {
      document.getElementById(id).addEventListener('input', _renderExitSummary);
    });
    document.getElementById('gexExitStageBtn')?.addEventListener('click', _stageExitBracket);

    // Delegated click handler for GEX button on each pos-card
    document.getElementById('positionsBody').addEventListener('click', e => {
      const btn = e.target.closest('.pos-gex-btn');
      if (!btn) return;
      e.stopPropagation();
      const card  = btn.closest('.pos-card');
      if (!card) return;
      const posId = card.dataset.posId;
      const pos   = currentPositions.find(p => p.position_id === posId);
      if (pos) openGexModal(pos);
    });
  }

  function openGexModal(pos) {
    gexModalPos = pos;
    gexData     = null;
    gexModalIv  = null;

    // Header
    const dir = pos.direction.toLowerCase().includes('put') ? 'put' : 'call';
    const sym = pos.option_symbol || `${pos.ticker} $${pos.strike}${dir === 'call' ? 'C' : 'P'}`;
    document.getElementById('gexModalTitle').textContent =
      `${pos.ticker} ${sym.includes('$') ? '' : '— '}${pos.expiry || ''} · GEX Analysis`;

    // Stat row — entry / current opt / DTE / P&L%
    const dte      = _computeDteNum(pos.expiry);
    const curOpt   = pos.current_price != null ? fmtPrice(pos.current_price) : '—';
    const pnlPct   = pos.unrealized_pnl_pct != null ? fmtPct(pos.unrealized_pnl_pct) : '—';
    const pnlCls   = pos.unrealized_pnl_pct == null ? '' : pos.unrealized_pnl_pct >= 0 ? 'positive' : 'negative';
    document.getElementById('gexModalStats').innerHTML = `
<div class="gex-stat-item">
  <span class="gex-stat-label">Entry</span>
  <span class="gex-stat-val">${fmtPrice(pos.entry_price)}</span>
</div>
<div class="gex-stat-item">
  <span class="gex-stat-label">Current opt</span>
  <span class="gex-stat-val">${curOpt}</span>
</div>
<div class="gex-stat-item">
  <span class="gex-stat-label">DTE</span>
  <span class="gex-stat-val">${dte >= 0 ? dte + 'd' : 'exp'}</span>
</div>
<div class="gex-stat-item">
  <span class="gex-stat-label">P&amp;L</span>
  <span class="gex-stat-val ${pnlCls}">${pnlPct}</span>
</div>`;

    // Pre-fill target with TP1 stock price if available
    const inp = document.getElementById('gexTargetInput');
    if (inp) inp.value = pos.tp1_stock_price ? parseFloat(pos.tp1_stock_price).toFixed(2) : '';

    // Reset terrain + projection areas
    document.getElementById('gexTerrain').innerHTML =
      '<div class="gex-unavailable" style="padding:0.5rem 0">Loading GEX data…</div>';
    document.getElementById('gexTerrainCaption').textContent = '';
    document.getElementById('gexProjResult').innerHTML = '';
    document.getElementById('gexProjVerdict').style.display = 'none';
    document.getElementById('gexProjFootnote').textContent = '';
    _updateGexLevelBtns(null);  // disable level buttons until data arrives

    // Reset estimator outputs + exit section
    gexLastProj = null;
    document.getElementById('gexEstOptPrice').innerHTML   = '';
    document.getElementById('gexTargetRef').textContent   = '';
    document.getElementById('gexExitSection').style.display = 'none';
    document.getElementById('gexExitResult').textContent  = '';
    document.getElementById('gexExitTp').value            = '';
    document.getElementById('gexExitStop').value          = '';

    document.getElementById('gexModal').style.display = 'flex';
    _loadGexModalData(pos.ticker);
  }

  function closeGexModal() {
    document.getElementById('gexModal').style.display = 'none';
    if (gexProjTimer) { clearTimeout(gexProjTimer); gexProjTimer = null; }
    gexModalPos = null;
    gexData     = null;
    gexModalIv  = null;
    gexLastProj = null;
  }

  async function _loadGexModalData(ticker) {
    try {
      const gex = await apiFetch(`/api/gex?ticker=${encodeURIComponent(ticker)}`);
      gexData = gex;
      _renderGexTerrain(gex);
      _updateGexLevelBtns(gex);
      // Seed spot reference in target input once GEX data arrives
      const spotRefEl = document.getElementById('gexTargetRef');
      if (spotRefEl && gex && gex.available && gex.spot) {
        spotRefEl.textContent = `spot $${gex.spot.toFixed(2)}`;
      }
      // Fetch IV from chain/quote in parallel so the projection is ready when user sets a target
      await _fetchGexModalIv(ticker, gex);
      // If target already set (from TP1 prefill), kick off projection now
      const inp = document.getElementById('gexTargetInput');
      if (inp && parseFloat(inp.value) > 0) scheduleGexProjection();
    } catch (_) {
      document.getElementById('gexTerrain').innerHTML =
        '<div class="gex-unavailable">GEX data unavailable</div>';
    }
  }

  async function _fetchGexModalIv(ticker, gex) {
    const pos = gexModalPos;
    if (!pos) return;
    const spot = gex && gex.available && gex.spot ? gex.spot : null;
    if (!spot) return;
    const optionType = pos.direction.toLowerCase().includes('put') ? 'put' : 'call';
    try {
      const q = await apiFetch(
        `/api/chain/quote?ticker=${encodeURIComponent(ticker)}&strike=${pos.strike}` +
        `&expiry=${encodeURIComponent(pos.expiry)}&option_type=${optionType}&price=${spot}`
      );
      gexModalIv = (q && q.iv && q.iv > 0) ? q.iv : null;
    } catch (_) {
      gexModalIv = null;
    }
  }

  function _renderGexTerrain(gex) {
    const terrainEl = document.getElementById('gexTerrain');
    const captionEl = document.getElementById('gexTerrainCaption');

    if (!gex || !gex.available) {
      terrainEl.innerHTML = '<div class="gex-unavailable">GEX unavailable</div>';
      captionEl.textContent = '';
      return;
    }

    const spot     = gex.spot;
    const callWall = gex.call_wall;
    const putWall  = gex.put_wall;
    const magnet   = gex.gamma_magnet;

    const validLevels = [spot, callWall, putWall, magnet].filter(v => v != null);
    if (!validLevels.length) {
      terrainEl.innerHTML = '<div class="gex-unavailable">GEX unavailable — no structural levels</div>';
      captionEl.textContent = '';
      return;
    }

    const minL = Math.min(...validLevels);
    const maxL = Math.max(...validLevels);
    const rawSpan = maxL - minL;
    const pad  = rawSpan > 0 ? rawSpan * 0.12 : minL * 0.05;
    const lo   = minL - pad;
    const hi   = maxL + pad;
    const span = hi - lo;

    const W = 460, TY = 36;
    function xOf(price) { return ((price - lo) / span) * W; }

    const parts = [];
    const BARRIER_PX = Math.max(10, W * 0.024);

    // Track line
    parts.push(`<line x1="4" y1="${TY}" x2="${W - 4}" y2="${TY}" stroke="var(--border-bright)" stroke-width="1.5" stroke-linecap="round"/>`);

    // Barrier zones
    if (putWall != null) {
      const px = xOf(putWall);
      parts.push(`<rect x="${(px - BARRIER_PX).toFixed(1)}" y="${TY - 18}" width="${(BARRIER_PX * 2).toFixed(1)}" height="36" fill="rgba(239,68,68,0.12)" rx="2"/>`);
      parts.push(`<line x1="${px.toFixed(1)}" y1="${TY - 20}" x2="${px.toFixed(1)}" y2="${TY + 20}" stroke="var(--danger)" stroke-width="1.5" stroke-dasharray="3,2" opacity="0.75"/>`);
    }
    if (callWall != null) {
      const cx = xOf(callWall);
      parts.push(`<rect x="${(cx - BARRIER_PX).toFixed(1)}" y="${TY - 18}" width="${(BARRIER_PX * 2).toFixed(1)}" height="36" fill="rgba(74,222,128,0.10)" rx="2"/>`);
      parts.push(`<line x1="${cx.toFixed(1)}" y1="${TY - 20}" x2="${cx.toFixed(1)}" y2="${TY + 20}" stroke="var(--accent)" stroke-width="1.5" stroke-dasharray="3,2" opacity="0.75"/>`);
    }

    // Magnet: dashed amber line (no barrier zone; NOT gamma_flip)
    if (magnet != null) {
      const mx = xOf(magnet);
      parts.push(`<line x1="${mx.toFixed(1)}" y1="${TY - 14}" x2="${mx.toFixed(1)}" y2="${TY + 14}" stroke="var(--warning)" stroke-width="1.5" stroke-dasharray="4,3"/>`);
    }

    // Spot: filled circle + downward arrow above track
    if (spot != null) {
      const sx = xOf(spot);
      parts.push(`<polygon points="${sx - 5},${TY - 26} ${sx + 5},${TY - 26} ${sx},${TY - 12}" fill="var(--text-primary)"/>`);
      parts.push(`<circle cx="${sx.toFixed(1)}" cy="${TY}" r="4" fill="var(--text-primary)" stroke="var(--bg-card)" stroke-width="1.5"/>`);
    }

    // Labels below track — collision detection by staggering y
    const LY1 = TY + 30, LY2 = TY + 44;
    const lbls = [];
    if (putWall  != null) lbls.push({ x: xOf(putWall),  text: `PW $${putWall.toFixed(0)}`,   fill: 'var(--danger)',  y: LY1 });
    if (magnet   != null) lbls.push({ x: xOf(magnet),   text: `MAG $${magnet.toFixed(0)}`,   fill: 'var(--warning)', y: LY1 });
    if (callWall != null) lbls.push({ x: xOf(callWall), text: `CW $${callWall.toFixed(0)}`,  fill: 'var(--accent)',  y: LY1 });
    lbls.sort((a, b) => a.x - b.x);
    // Stagger: if two adjacent labels would overlap (approx 7px per char), shift second down
    for (let i = 1; i < lbls.length; i++) {
      const prev = lbls[i - 1];
      const curr = lbls[i];
      const prevRight = prev.x + prev.text.length * 3.8;
      if (curr.y === prev.y && curr.x < prevRight + 5) curr.y = LY2;
    }
    lbls.forEach(l => {
      parts.push(`<text x="${l.x.toFixed(1)}" y="${l.y}" text-anchor="middle" font-size="9" fill="${l.fill}" font-family="monospace">${l.text}</text>`);
    });

    // Spot label above (clamped to SVG bounds)
    if (spot != null) {
      const sx  = xOf(spot);
      const ax  = Math.max(28, Math.min(W - 28, sx));
      const hasBelowLbl = lbls.some(l => l.y === LY2);
      parts.push(`<text x="${ax.toFixed(1)}" y="${TY - 32}" text-anchor="middle" font-size="9" fill="var(--text-primary)" font-weight="bold" font-family="monospace">$${spot.toFixed(2)}</text>`);
    }

    const svgH = (lbls.some(l => l.y === LY2) ? LY2 : LY1) + 10;
    terrainEl.innerHTML =
      `<svg viewBox="0 0 ${W} ${svgH}" preserveAspectRatio="xMidYMid meet" width="100%" style="overflow:visible;display:block">` +
      parts.join('') + `</svg>`;

    // Caption: three context lines (D5). Line 1 graded regime + flip band,
    // line 2 regime-conditioned wall descriptors, line 3 flip-gap trend.
    captionEl.innerHTML =
      `<div class="gex-cap-line">${_gexFlipLine(gex)}</div>` +
      `<div class="gex-cap-line gex-cap-walls">${_gexWallLine(gex)}</div>` +
      `<div class="gex-cap-line gex-cap-trend">${_gexTrendLine(gex)}</div>`;
  }

  // ── GEX caption line builders (display-only context, D5) ────────────────────

  // Distance band — conviction scales with how far spot sits from the flip.
  // NOTE: thresholds are UNTUNED placeholders, matching the spec's D1 discipline.
  function _gexFlipBand(absPct) {
    if (absPct == null) return '';
    if (absPct < 0.3) return 'at flip (unstable)';
    if (absPct < 1.0) return 'near flip';
    if (absPct < 2.5) return 'clear of flip';
    return 'deep in regime';
  }

  // Line 1: graded regime + flip-distance band. Flip is selected by holding
  // timeframe (D3): DTE ≤ 1 keys off the 0DTE flip when available, else full-chain.
  function _gexFlipLine(gex) {
    const regime = gex.regime;
    const regTxt = regime === 'POS-gamma' ? 'POS-γ'
                 : regime === 'NEG-gamma' ? 'NEG-γ' : 'regime n/a';

    const dte = gexModalPos ? _computeDteNum(gexModalPos.expiry) : null;
    const use0dte = dte != null && dte <= 1 && gex.gamma_flip_0dte != null;
    const flip    = use0dte ? gex.gamma_flip_0dte : gex.gamma_flip;
    const dist    = use0dte ? gex.dist_to_flip_0dte_pct : gex.dist_to_flip_pct;
    const flipLbl = use0dte ? 'flip(0DTE)' : 'flip(full)';

    const parts = [regTxt];
    if (flip != null) {
      parts.push(`${flipLbl} $${flip.toFixed(2)}`);
      if (dist != null) {
        const dir = dist < 0 ? 'below' : 'above';
        parts.push(`spot ${dist >= 0 ? '+' : ''}${dist.toFixed(1)}% ${dir}`);
        const band = _gexFlipBand(Math.abs(dist));
        if (band) parts.push(band);
      }
    } else {
      parts.push('flip n/a (guarded)');
    }
    if (gex.net_gex_dir != null) {
      const ng = gex.net_gex_dir;
      parts.push(`net γ ${ng >= 0 ? '+' : ''}${ng.toFixed(1)}/1%`);
    }
    return _esc(parts.join(' · '));
  }

  // Line 2: wall descriptors CONDITIONED ON REGIME — same level, opposite
  // meaning. POS-γ: walls pin (support/resistance). NEG-γ: break ⇒ accelerant.
  function _gexWallLine(gex) {
    const neg = gex.regime === 'NEG-gamma';
    const PROX = 0.5;   // proximity threshold, % of spot (placeholder)
    const seg = [];

    const fmt = (price, distPct, near) => {
      const d = distPct != null ? ` (${distPct >= 0 ? '+' : ''}${distPct.toFixed(1)}%)` : '';
      const approaching = distPct != null && Math.abs(distPct) < PROX;
      return (approaching ? '▸ ' : '') + `$${price.toFixed(0)}${d} — ${near}`;
    };

    if (gex.call_wall != null) {
      const meaning = neg ? 'break ⇒ accelerant ↑' : 'resistance/pin';
      seg.push('CW ' + fmt(gex.call_wall, gex.dist_to_call_wall_pct, meaning));
    }
    if (gex.gamma_magnet != null) {
      // Magnet meaning does not invert with regime.
      const d = gex.dist_to_magnet_pct != null
        ? ` (${gex.dist_to_magnet_pct >= 0 ? '+' : ''}${gex.dist_to_magnet_pct.toFixed(1)}%)` : '';
      seg.push(`MAG $${gex.gamma_magnet.toFixed(0)}${d} — pull`);
    }
    if (gex.put_wall != null) {
      const meaning = neg ? 'break ⇒ accelerant ↓' : 'support/pin';
      seg.push('PW ' + fmt(gex.put_wall, gex.dist_to_put_wall_pct, meaning));
    }
    return seg.length ? _esc(seg.join('  ·  ')) : '<span class="gex-cap-muted">no walls</span>';
  }

  // Line 3: flip-gap trend (D2/D4) — "widening/tightening", NOT expansion/compression.
  function _gexTrendLine(gex) {
    const t = gex.flip_gap_trend;
    if (!t || !t.state) return '<span class="gex-cap-muted">flip-gap trend: building history…</span>';
    // Backend compute_flip_gap_trend() degrades its lookback silently once there
    // is SOME history but fewer than _TREND_LOOKBACK_SAMPLES (3): with <4 samples
    // the delta spans less than the intended ~30-40min window, so the arrow would
    // read at full confidence off 1-2 points (e.g. the first ~20min after a CPI
    // print). Below the mature window, show the thin-history state with the count.
    const MATURE_SAMPLES = 4;   // = backend _TREND_LOOKBACK_SAMPLES + 1
    if ((t.samples_used || 0) < MATURE_SAMPLES) {
      return `<span class="gex-cap-muted">flip-gap trend: building history… (${t.samples_used || 0} samples)</span>`;
    }
    const arrow = t.state === 'tightening' ? '⇣'
                : t.state === 'widening'   ? '⇡' : '↔';
    const delta = t.delta_pp != null
      ? ` (${t.delta_pp >= 0 ? '+' : ''}${t.delta_pp.toFixed(2)}pp)` : '';
    return _esc(`flip gap ${arrow} ${t.state}${delta}`);
  }

  function _updateGexLevelBtns(gex) {
    const avail = gex && gex.available;
    const pwBtn  = document.getElementById('gexBtnPutWall');
    const mgBtn  = document.getElementById('gexBtnMagnet');
    const cwBtn  = document.getElementById('gexBtnCallWall');
    if (!pwBtn) return;

    pwBtn.disabled  = !avail || gex.put_wall     == null;
    mgBtn.disabled  = !avail || gex.gamma_magnet == null;
    cwBtn.disabled  = !avail || gex.call_wall    == null;

    if (avail) {
      if (gex.put_wall     != null) pwBtn.textContent = `PW $${gex.put_wall.toFixed(0)}`;
      if (gex.gamma_magnet != null) mgBtn.textContent = `MAG $${gex.gamma_magnet.toFixed(0)}`;
      if (gex.call_wall    != null) cwBtn.textContent = `CW $${gex.call_wall.toFixed(0)}`;
    }
  }

  function scheduleGexProjection() {
    if (gexProjTimer) clearTimeout(gexProjTimer);
    gexProjTimer = setTimeout(() => {
      const inp = document.getElementById('gexTargetInput');
      const val = inp && parseFloat(inp.value);
      if (val && val > 0) _loadGexProjection(val);
    }, 600);
  }

  async function _loadGexProjection(target) {
    const pos    = gexModalPos;
    const wrapEl = document.getElementById('gexProjResult');
    const verdEl = document.getElementById('gexProjVerdict');
    const noteEl = document.getElementById('gexProjFootnote');
    if (!pos || !wrapEl) return;

    if (!gexModalIv || gexModalIv <= 0) {
      wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.35rem 0;font-size:0.68rem">IV unavailable — chain data needed (market hours)</div>';
      if (verdEl) verdEl.style.display = 'none';
      if (noteEl) noteEl.textContent = '';
      return;
    }

    wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.35rem 0;font-size:0.68rem">Loading projection…</div>';
    if (verdEl) verdEl.style.display = 'none';

    const dte        = _computeDteNum(pos.expiry);
    const optionType = pos.direction.toLowerCase().includes('put') ? 'put' : 'call';

    try {
      const params = new URLSearchParams({
        ticker:      pos.ticker,
        strike:      pos.strike,
        expiry:      pos.expiry,
        target,
        option_type: optionType,
        iv:          gexModalIv,
        premium:     pos.entry_price,
        dte,
        iv_crush:    0,
      });
      const proj = await apiFetch(`/api/projection?${params}`);
      _renderGexProjection(proj, wrapEl, verdEl, noteEl);
    } catch (err) {
      const msg = String(err).includes('403') ? 'Admin access required' : 'Projection unavailable';
      wrapEl.innerHTML = `<div class="dash-placeholder" style="padding:0.35rem 0;font-size:0.68rem">${msg}</div>`;
    }
  }

  function _renderGexProjection(proj, wrapEl, verdEl, noteEl) {
    gexLastProj = proj;
    const rows = proj.rows || [];
    if (!rows.length) {
      wrapEl.innerHTML = '<div class="dash-placeholder" style="padding:0.35rem 0;font-size:0.68rem">No projection data</div>';
      return;
    }

    // ── Estimated option price beside the target input ────────────────────
    const todayRow = rows[0];  // "today (0d)": move happens now, full DTE
    const pos      = gexModalPos;
    const estEl    = document.getElementById('gexEstOptPrice');
    if (estEl && todayRow) {
      const estPrice = todayRow.value;
      const curOpt   = pos && pos.current_price != null ? pos.current_price : (pos ? pos.entry_price : 0);
      const delta    = curOpt > 0 ? estPrice - curOpt : null;
      const deltaPct = (delta != null && curOpt > 0) ? (delta / curOpt * 100) : null;
      const deltaCls = delta == null ? '' : delta >= 0 ? 'positive' : 'negative';
      const deltaStr = delta != null
        ? `<span class="gex-est-opt-delta ${deltaCls}">${delta >= 0 ? '+' : ''}$${Math.abs(delta).toFixed(2)} (${delta >= 0 ? '+' : ''}${deltaPct.toFixed(1)}% vs current)</span>`
        : '';
      estEl.innerHTML =
        `<div class="gex-est-opt-label">Est. option</div>` +
        `<div class="gex-est-opt-val">$${estPrice.toFixed(2)}</div>` +
        deltaStr;
    }

    // ── Target reference: stock delta vs current spot ─────────────────────
    const refEl = document.getElementById('gexTargetRef');
    const spot  = gexData && gexData.spot;
    if (refEl && spot && proj.target) {
      const d   = proj.target - spot;
      const dp  = spot > 0 ? (d / spot * 100) : 0;
      const sgn = d >= 0 ? '+' : '';
      refEl.textContent =
        `${sgn}$${Math.abs(d).toFixed(2)} (${sgn}${dp.toFixed(1)}%) vs spot $${spot.toFixed(2)}`;
    }

    // ── Time-horizon strip ────────────────────────────────────────────────
    // Shows how the estimate degrades over time if target is reached later.
    // Gain/loss columns are vs entry price (premium param sent to API).
    const labelMap = { 'today (0d)': 'now', '1d': '1d', '2d': '2d', 'at expiry': 'expiry' };
    const rowsHtml = rows.map(r => {
      const gainCls = r.gain_pct >= 0 ? 'positive' : 'negative';
      const dolSign = r.dollars  >= 0 ? '+' : '';
      const lbl     = labelMap[r.horizon_label] || r.horizon_label;
      return `<div class="proj-strip-cell">
  <div class="proj-strip-when">${lbl}</div>
  <div class="proj-strip-val">$${r.value.toFixed(2)}</div>
  <div class="proj-strip-gain ${gainCls}">${r.gain_pct >= 0 ? '+' : ''}${r.gain_pct.toFixed(1)}%</div>
  <div class="proj-strip-dol ${gainCls}">${dolSign}$${Math.abs(Math.round(r.dollars))}</div>
</div>`;
    }).join('');
    wrapEl.innerHTML =
      `<div class="gex-strip-hdr">Estimate if target reached at each horizon — theta erodes value whether or not the stock moves</div>` +
      `<div class="cockpit-proj-strip">${rowsHtml}</div>`;

    if (verdEl) {
      const verdictMap = {
        worthless_at_expiry: { cls: 'verdict-red',   icon: '✗', text: 'Worthless at expiry — expires OTM even if stock hits target' },
        theta_dominated:     { cls: 'verdict-amber',  icon: '⚡', text: 'Theta dominated — most value lost by expiry; move must happen soon' },
        survives_slow_move:  { cls: 'verdict-green',  icon: '✓', text: 'Survives slow move — retains value at target even near expiry' },
      };
      const v = verdictMap[proj.verdict] || { cls: '', icon: '?', text: proj.verdict };
      verdEl.innerHTML  = `${v.icon} ${v.text}`;
      verdEl.className  = `cockpit-verdict ${v.cls}`;
      verdEl.style.display = '';
    }
    if (noteEl) {
      const tgtStr = proj.target != null ? `$${proj.target.toFixed(2)}` : '—';
      noteEl.textContent =
        `Black-Scholes reprice at ${tgtStr} · IV ${(gexModalIv * 100).toFixed(1)}% · ` +
        `gain/loss vs entry · analysis only, not an order`;
    }

    // _updateExitSection removed 2026-08-03 — exit-bracket endpoint retired;
    // #gexExitSection stays hidden, see trading.py /api/trading/exit-bracket
  }

  function _updateExitSection(proj) {
    const pos    = gexModalPos;
    const sectEl = document.getElementById('gexExitSection');
    if (!pos || !sectEl) return;

    sectEl.style.display = '';

    // Auto-fill TP from the "now (0d)" estimated option price
    const tpInput = document.getElementById('gexExitTp');
    if (tpInput && proj.rows && proj.rows.length > 0) {
      tpInput.value = proj.rows[0].value.toFixed(2);
    }
    const hintEl = document.getElementById('gexExitTpHint');
    if (hintEl) {
      const tgtInput = document.getElementById('gexTargetInput');
      const tgtVal   = tgtInput ? parseFloat(tgtInput.value) : 0;
      hintEl.textContent = tgtVal > 0 ? `from $${tgtVal.toFixed(2)} stock target` : '';
    }

    _renderExitSummary();
  }

  function _renderExitSummary() {
    const pos       = gexModalPos;
    const summaryEl = document.getElementById('gexExitSummary');
    const stageBtn  = document.getElementById('gexExitStageBtn');
    if (!pos || !summaryEl) return;

    const bracketEl = document.getElementById('gexExitBracket');
    const isBracket = bracketEl ? bracketEl.checked : true;
    const tp        = parseFloat((document.getElementById('gexExitTp')   || {}).value) || 0;
    const stop      = parseFloat((document.getElementById('gexExitStop') || {}).value) || 0;
    const qty       = pos.contracts_open || 1;
    const sym       = pos.option_symbol || `${pos.ticker} $${pos.strike}`;

    const valid = tp > 0 && (!isBracket || (stop > 0 && stop < tp));

    if (!valid) {
      summaryEl.textContent = isBracket
        ? 'Enter take-profit and stop prices — stop must be below take-profit'
        : 'Enter a take-profit price';
      if (stageBtn) stageBtn.disabled = true;
      return;
    }

    summaryEl.textContent = isBracket
      ? `${qty}× ${sym} · GTC · exit at $${tp.toFixed(2)} or stop $${stop.toFixed(2)} — first fill cancels the other`
      : `${qty}× ${sym} · GTC limit · exit at $${tp.toFixed(2)}`;

    if (stageBtn) stageBtn.disabled = false;
  }

  async function _stageExitBracket() {
    const pos      = gexModalPos;
    const resultEl = document.getElementById('gexExitResult');
    const stageBtn = document.getElementById('gexExitStageBtn');
    if (!pos || !resultEl) return;

    if (stageBtn) stageBtn.disabled = true;
    resultEl.className   = 'gex-exit-result';
    resultEl.textContent = 'Staging…';

    const bracketEl = document.getElementById('gexExitBracket');
    const isBracket = bracketEl ? bracketEl.checked : true;
    const tp   = parseFloat((document.getElementById('gexExitTp')   || {}).value) || 0;
    const stop = parseFloat((document.getElementById('gexExitStop') || {}).value) || 0;
    const qty  = pos.contracts_open || 1;

    try {
      const resp = await apiFetch('/api/trading/exit-bracket', {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({
          position_id:   pos.position_id,
          option_symbol: pos.option_symbol,
          contracts:     qty,
          tp_price:      tp,
          stop_price:    stop,
          bracket:       isBracket,
        }),
      });
      if (resp.order_id) {
        resultEl.className   = 'gex-exit-result success';
        resultEl.textContent = `✓ Staged — order ${resp.order_id}: ${resp.summary}`;
      } else {
        resultEl.className   = 'gex-exit-result error';
        resultEl.textContent = `Error: ${resp.detail || 'Unknown error'}`;
      }
    } catch (err) {
      const e   = String(err);
      const msg = e.includes('503') ? 'Kill-switch is OFF — web trading disabled'
                : e.includes('403') ? 'Admin access required'
                : e.includes('422') ? 'Invalid order parameters — check prices'
                : e;
      resultEl.className   = 'gex-exit-result error';
      resultEl.textContent = msg;
    } finally {
      if (stageBtn) stageBtn.disabled = false;
    }
  }

  function _computeDteNum(expiry) {
    if (!expiry) return 0;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const exp  = new Date(expiry + 'T00:00:00');
    return Math.max(0, Math.round((exp - today) / 86_400_000));
  }

  // ── Header GEX summary chip ────────────────────────────────────────────────
  // "GEX +$1.2B · Put $340 / Call $350 · 4m" — Elite / admin only (hidden for Pro).
  // Walls + as_of from /api/levels (the same values the chart draws); net γ, regime and the
  // wall/magnet distances from /api/gex. _renderGexCell() composes whichever has arrived.
  // Older than 20 min → faded (lv-stale), "stale" in the tooltip — same rule as the chart.
  const GEX_CHIP_STALE_MS = 20 * 60_000;

  // ── cockpit ATR used readouts (true range) ─────────────────────────────────
  // The R:R line's "now N% ATR" label and its "day range N% used · $X left" footer read
  // HeaderCells.atrUsedTR — the same function + /api/levels inputs as the chart's DTR gauge,
  // the Signals rows and the grid's "% used". chainAtr / chainDayRange (glow geometry, Rem
  // ATR, target seeds) come from the same /api/levels values via chain.py, so they agree.
  let cockpitTrLevels = null;          // focused ticker's /api/levels payload (from the chart)
  function _cockpitTrFromLevels(p) {
    if (!p || p.ticker !== focusedTicker) return;
    const HC = window.HeaderCells;
    const before = _cockpitAtrUsed(), prevKey = before ? before.frac + '|' + before.atr : '';
    cockpitTrLevels = p;
    const now = _cockpitAtrUsed(), key = now ? now.frac + '|' + now.atr : '';
    if (key !== prevKey && matrixProjCache && HC) {
      const q = Math.max(1, parseInt((document.getElementById('chainQty') || {}).value, 10) || 1);
      renderRrLine(matrixProjCache.levels, matrixProjCache.projResults, q);
    }
  }
  // {frac, dtr, atr, …} for the focused ticker, or null (no levels yet / before the open).
  function _cockpitAtrUsed() {
    const HC = window.HeaderCells;
    if (!HC || !HC.atrUsedTR || !focusedTicker) return null;
    if (cockpitTrLevels && cockpitTrLevels.ticker === focusedTicker) return HC.atrUsedTR(cockpitTrLevels);
    const s = _srStrip(focusedTicker);                  // same fields, via the cloud strip
    return s ? HC.atrUsedTR(s) : null;
  }

  function _gexFlipFromLevels(levelsPayload) {
    try {
      const levels = levelsPayload && Array.isArray(levelsPayload.levels) ? levelsPayload.levels : null;
      if (!levels || levelsPayload.ticker !== focusedTicker) return;
      const by = {};
      levels.forEach(l => { if (l && l.kind === 'gex') by[l.id] = l; });
      const lv = (id) => {
        const l = by[id], p = l ? parseFloat(l.price) : NaN;
        return Number.isFinite(p) ? { price: p, state: l.state || null, dist: Number.isFinite(l.dist_pct) ? l.dist_pct : null } : null;
      };
      const any = Object.values(by)[0];
      _gexCell.levelsLoaded = true;
      _gexCell.lv = any ? {
        pw: lv('gex_put_wall'), cw: lv('gex_call_wall'), flip: lv('gex_gamma_flip'), mag: lv('gex_gamma_magnet'),
        asOf: any.as_of ? Date.parse(any.as_of) : NaN, stale: !!any.stale,
      } : null;
      _renderGexCell();
    } catch (e) {
      console.warn('[chart] GEX chip update failed:', e && e.message ? e.message : e);
    }
  }

  // +1.24e9 → "+$1.2B", −3.4e8 → "−$340M"
  function _fmtNetGex(v) {
    const a = Math.abs(v), sgn = v >= 0 ? '+' : '−';
    const t = a >= 1e9 ? (a / 1e9).toFixed(1) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(a >= 1e8 ? 0 : 1) + 'M'
            : a >= 1e3 ? (a / 1e3).toFixed(0) + 'K' : a.toFixed(1);
    return `${sgn}$${t}`;
  }
  const _fmtLvP = p => Math.abs(p - Math.round(p)) < 0.005 ? String(Math.round(p)) : p.toFixed(2);
  const _fmtAgeMs = ms => { const m = Math.round(ms / 60_000); return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`; };

  function _renderGexCell() {
    const el = document.getElementById('ccGexChip');
    if (!el) return;
    const L = _gexCell.lv, g = _gexCell.terrain;
    el.classList.remove('cc-gex-na');
    if (!(isElite || isAdmin) || (!L && !g)) {
      // No GEX at all for this ticker (off-universe, thin OI, stale feed): say so instead of
      // an empty slot — only once both sources answered (levels without GEX + /api/gex n/a).
      if ((isElite || isAdmin) && !L && !g && _gexCell.na && _gexCell.levelsLoaded && focusedTicker) {
        const why = {
          ticker_not_cached: `GEX is computed for the scanned universe only — ${focusedTicker} is not in it`,
          oi_invalid: `Open interest too thin for GEX on ${focusedTicker}`,
          expired: 'GEX snapshot older than 15 min',
          no_cache_file: 'GEX feed not available',
        }[_gexCell.na] || 'GEX not available';
        _setHdrChip('ccGexChip', 'GEX n/a', why + '\nDealer positioning, not a signal');
        el.classList.remove('cc-gex-neg', 'cc-gex-pos');
        el.classList.add('cc-gex-na');
        return;
      }
      _setHdrChip('ccGexChip', ''); return;
    }
    const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    const pw = L && L.pw ? L.pw.price : num(g && g.put_wall);
    const cw = L && L.cw ? L.cw.price : num(g && g.call_wall);
    const mag = L && L.mag ? L.mag.price : num(g && g.gamma_magnet);
    const net = num(g && g.net_gex_dir);
    const asOf = L && Number.isFinite(L.asOf) ? L.asOf : (num(g && g.fetched_at) != null ? g.fetched_at * 1000 : null);
    const age = asOf != null ? Math.max(0, Date.now() - asOf) : null;
    const stale = age != null ? age > GEX_CHIP_STALE_MS : !!((L && L.stale) || (g && g.stale_exposure));
    const regime = g ? (g.regime === 'POS-gamma' ? 'POS-γ' : g.regime === 'NEG-gamma' ? 'NEG-γ' : '') : '';

    const parts = ['GEX' + (net != null ? ' ' + _fmtNetGex(net) : '')];
    if (pw != null || cw != null) parts.push(`Put ${pw != null ? '$' + _fmtLvP(pw) : '—'} / Call ${cw != null ? '$' + _fmtLvP(cw) : '—'}`);
    if (age != null) parts.push(_fmtAgeMs(age));

    const dist = (key, l) => {
      const d = num(g && g[key]) != null ? g[key] : (l && l.dist != null ? l.dist : null);
      return d != null ? ` (${d >= 0 ? '+' : ''}${d.toFixed(1)}%)` : '';
    };
    const tip = [];
    if (regime) tip.push(regime === 'NEG-γ' ? 'NEG-γ — dealers amplify moves' : 'POS-γ — dealers dampen moves (pin)');
    if (L && L.flip) {
      tip.push(`γ flip $${_fmtLvP(L.flip.price)}` +
        (L.flip.state === 'above' ? ' — price above' : L.flip.state === 'below' ? ' — price below' : ''));
    }
    tip.push([pw != null && `Put wall $${_fmtLvP(pw)}${dist('dist_to_put_wall_pct', L && L.pw)}`,
              mag != null && `Magnet $${_fmtLvP(mag)}${dist('dist_to_magnet_pct', L && L.mag)}`,
              cw != null && `Call wall $${_fmtLvP(cw)}${dist('dist_to_call_wall_pct', L && L.cw)}`].filter(Boolean).join(' · '));
    if (net != null) tip.push(`Net γ ${_fmtNetGex(net)} per 1% move`);
    if (age != null) tip.push(`As of ${_fmtAgeMs(age)} ago` + (stale ? ' — stale (older than 20 min)' : ''));
    else if (stale) tip.push('Stale');
    tip.push('Dealer positioning, not a signal');
    _setHdrChip('ccGexChip', parts.join(' · '), tip.filter(Boolean).join('\n'), { stale });
    el.classList.toggle('cc-gex-neg', regime === 'NEG-γ');
    el.classList.toggle('cc-gex-pos', regime === 'POS-γ');
  }
  setInterval(() => { try { _renderGexCell(); } catch (_) { /* age refresh only */ } }, 30_000);

  async function loadGexFlipCell(ticker) {
    if (!ticker) { _gexCell.terrain = null; _renderGexCell(); return; }
    try {
      const gex = await apiFetch(`/api/gex?ticker=${encodeURIComponent(ticker)}`,
        { signal: focusAbort ? focusAbort.signal : undefined, priority: 'low' });
      if (ticker !== focusedTicker) return;
      focusGexCache = (gex && gex.available) ? gex : null;
      _gexCell.terrain = focusGexCache;
      _gexCell.na = (gex && gex.available === false) ? (gex.reason || 'unavailable') : null;
      _renderGexCell();
    } catch (e) {
      if (_isAbort(e)) return;       // superseded ticker — the new focus owns the cell
      _gexCell.terrain = null;
      _renderGexCell();
    }
  }

  // ── Header row 2 overflow ──────────────────────────────────────────────────
  // Row 2 never wraps: when it is wider than the header, the lowest-priority chips move
  // into the "…" popover — P/C first, then implied (+ IV rank), then PM bias — and come
  // back when there is room. Chips keep their ids, so updates land wherever they are.
  let _fitQueued = false;
  function _fitStatusRow() {
    if (_fitQueued) return;
    _fitQueued = true;
    setTimeout(() => { _fitQueued = false; _fitStatusRowNow(); }, 0);   // not rAF: paused in background tabs
  }
  function _fitStatusRowNow() {
    const row = document.getElementById('chartStatus');
    const pop = document.getElementById('ccOverflowPop');
    const btn = document.getElementById('ccOverflowBtn');
    const wrap = btn && btn.parentElement;
    if (!row || !pop || !btn || !wrap) return;
    const order = ['ccGexChip', 'ccImpliedChip', 'ccIvChip', 'ccPcChip', 'ccPmChip'];
    const els = order.map(id => document.getElementById(id)).filter(Boolean);
    for (const el of els) row.insertBefore(el, wrap);              // everything back inline, in order
    btn.hidden = true;
    row.classList.remove('cc-status-wrap');
    const fits = () => row.scrollWidth <= row.clientWidth + 1;
    // data-ovf: 1 P/C · 2 implied/IV · 3 PM · 4 γ flip (only when the first three are not enough)
    for (const g of [1, 2, 3, 4]) {
      if (fits()) break;
      btn.hidden = false;                                          // the "…" needs room too
      els.filter(el => +el.dataset.ovf === g).forEach(el => pop.appendChild(el));
    }
    // Last resort (narrow column, cloud + ATR + Saty alone wider than the row): wrap rather than clip.
    if (!fits()) row.classList.add('cc-status-wrap');
    btn.hidden = !pop.querySelector('[data-ovf]:not([hidden])');
    if (btn.hidden) { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
  }
  function _setupStatusOverflow() {
    const row = document.getElementById('chartStatus');
    const pop = document.getElementById('ccOverflowPop');
    const btn = document.getElementById('ccOverflowBtn');
    if (!row || !pop || !btn) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = pop.hidden;
      pop.hidden = !open;
      btn.setAttribute('aria-expanded', String(open));
      if (open) {
        const r = btn.getBoundingClientRect();
        pop.style.top = `${Math.round(r.bottom + 4)}px`;
        pop.style.left = `${Math.round(Math.max(4, r.right - pop.offsetWidth))}px`;
      }
    });
    document.addEventListener('click', (e) => {
      if (!pop.hidden && !pop.contains(e.target) && e.target !== btn) {
        pop.hidden = true; btn.setAttribute('aria-expanded', 'false');
      }
    });
    if (window.ResizeObserver) new ResizeObserver(_fitStatusRow).observe(row);
    const chips = document.getElementById('chartStatusChips');
    if (chips && window.MutationObserver) {
      new MutationObserver(_fitStatusRow).observe(chips, { childList: true, subtree: true, characterData: true });
    }
    const pm = document.getElementById('mtfBadgePm');
    if (pm && window.MutationObserver) {
      new MutationObserver(_fitStatusRow).observe(pm, { childList: true, subtree: true, characterData: true });
    }
    window.addEventListener("resize", _fitStatusRow);   // ResizeObserver waits for a rendered frame
    _fitStatusRow();
  }

  // ── Universe screener (authenticated members) ────────────────────────────

  function _injectUniverseToggle() {
    const headerLeft = document.querySelector('.dash-header-left');
    if (!headerLeft) return;
    const bar = document.createElement('div');
    bar.className = 'univ-view-toggle';
    bar.innerHTML =
      '<button class="univ-view-btn active" id="cockpitViewBtn">Cockpit</button>' +
      '<button class="univ-view-btn" id="univViewBtn">Universe</button>';
    headerLeft.appendChild(bar);
    document.getElementById('cockpitViewBtn').addEventListener('click', _enterCockpitMode);
    document.getElementById('univViewBtn').addEventListener('click', _enterUniverseMode);
  }

  function _injectUniverseView() {
    const mainEl = document.querySelector('.cmd-main');
    if (!mainEl) return;
    const wrap = document.createElement('div');
    wrap.id        = 'universeWrap';
    wrap.className = 'univ-wrap';
    wrap.style.display = 'none';
    wrap.innerHTML =
      '<div class="univ-toolbar">' +
        '<span class="univ-freshness" id="univFreshness">—</span>' +
        '<div class="univ-filters" id="univFilters">' +
          '<div class="univ-fgroup">' +
            '<span class="univ-flabel">10m</span>' +
            '<button class="univ-fchip" data-col="cloud_10m" data-val="bull">bull</button>' +
            '<button class="univ-fchip" data-col="cloud_10m" data-val="bear">bear</button>' +
            '<button class="univ-fchip" data-col="cloud_10m" data-val="inside">neutral</button>' +
          '</div>' +
          '<div class="univ-fgroup">' +
            '<span class="univ-flabel">1h</span>' +
            '<button class="univ-fchip" data-col="cloud_1h" data-val="bull">bull</button>' +
            '<button class="univ-fchip" data-col="cloud_1h" data-val="bear">bear</button>' +
            '<button class="univ-fchip" data-col="cloud_1h" data-val="inside">neutral</button>' +
          '</div>' +
          '<div class="univ-fgroup">' +
            '<span class="univ-flabel">1d</span>' +
            '<button class="univ-fchip" data-col="cloud_1d" data-val="bull">bull</button>' +
            '<button class="univ-fchip" data-col="cloud_1d" data-val="bear">bear</button>' +
            '<button class="univ-fchip" data-col="cloud_1d" data-val="inside">neutral</button>' +
          '</div>' +
          '<div class="univ-fgroup">' +
            '<span class="univ-flabel">PM</span>' +
            '<button class="univ-fchip" data-col="pm_break_state" data-val="bull_break">▲ break</button>' +
            '<button class="univ-fchip" data-col="pm_break_state" data-val="bear_break">▼ break</button>' +
            '<button class="univ-fchip" data-col="pm_break_state" data-val="chop">chop</button>' +
            '<button class="univ-fchip" data-col="pm_break_state" data-val="pending">pending</button>' +
          '</div>' +
        '</div>' +
        '<span class="univ-disclaimer">Informational screen — not trade advice</span>' +
      '</div>' +
      '<div class="univ-table-wrap" id="univTableWrap">' +
        '<div class="dash-placeholder">Loading universe…</div>' +
      '</div>';
    // Insert between cmd-main and app-ribbon so it inherits the flex slot
    mainEl.parentNode.insertBefore(wrap, mainEl.nextElementSibling);

    // Wire filter chips once — toolbar is not re-rendered each 65s cycle
    wrap.querySelectorAll('.univ-fchip').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const col = btn.dataset.col;
        const val = btn.dataset.val;
        univFilters[col] = univFilters[col] === val ? null : val;
        wrap.querySelectorAll(`.univ-fchip[data-col="${col}"]`).forEach(b =>
          b.classList.toggle('active', b.dataset.val === univFilters[col])
        );
        if (universeDataCache && universeDataCache.rows) renderUniverseTable(universeDataCache.rows);
      });
    });

    // Delegated tooltip for the universe table. Bound here rather than in
    // _initTooltip() because that runs before this element exists.
    _wireUniverseTooltip(document.getElementById('univTableWrap'));
  }

  function _enterUniverseMode() {
    _leaveSignalsMode();
    universeMode = true;
    journalMode  = false;
    flow0dteMode = false;
    const main  = document.querySelector('.cmd-main');
    const uWrap = document.getElementById('universeWrap');
    const jWrap = document.getElementById('journalWrap');
    const fWrap = document.getElementById('flow0dteWrap');
    if (main)  main.style.display  = 'none';
    if (uWrap) uWrap.style.display = 'flex';
    if (jWrap) jWrap.style.display = 'none';
    if (fWrap) fWrap.style.display = 'none';
    document.getElementById('univViewBtn')?.classList.add('active');
    document.getElementById('cockpitViewBtn')?.classList.remove('active');
    document.getElementById('journalViewBtn')?.classList.remove('active');
    document.getElementById('flow0dteViewBtn')?.classList.remove('active');
    if (universeDataCache) {
      _renderUniverseFreshness(universeDataCache);
      renderUniverseTable(universeDataCache.rows || []);
    } else {
      loadUniverse();
    }
  }

  function _enterCockpitMode() {
    _leaveSignalsMode();
    universeMode = false;
    journalMode  = false;
    flow0dteMode = false;
    const main  = document.querySelector('.cmd-main');
    const uWrap = document.getElementById('universeWrap');
    const jWrap = document.getElementById('journalWrap');
    const fWrap = document.getElementById('flow0dteWrap');
    if (main)  main.style.display  = '';
    if (uWrap) uWrap.style.display = 'none';
    if (jWrap) jWrap.style.display = 'none';
    if (fWrap) fWrap.style.display = 'none';
    document.getElementById('cockpitViewBtn')?.classList.add('active');
    document.getElementById('univViewBtn')?.classList.remove('active');
    document.getElementById('journalViewBtn')?.classList.remove('active');
    document.getElementById('flow0dteViewBtn')?.classList.remove('active');
  }

  async function loadUniverse() {
    if (!authToken) return;
    try {
      const data = await apiFetch('/api/scan-universe');
      universeDataCache = data;
      // Only push to DOM when the tab is visible
      if (!universeMode) return;
      _renderUniverseFreshness(data);
      if (!data.available) {
        const wrap = document.getElementById('univTableWrap');
        if (wrap) wrap.innerHTML =
          '<div class="dash-placeholder">No scan data yet — populates at next scan cycle</div>';
        return;
      }
      renderUniverseTable(data.rows || []);
    } catch (err) {
      if (err.status === 403) return;
      if (universeMode) {
        const wrap = document.getElementById('univTableWrap');
        if (wrap) wrap.innerHTML =
          '<div class="dash-placeholder">Could not load scan universe</div>';
      }
    }
  }

  async function loadRvolLive() {
    if (!authToken) return;
    try {
      const data = await apiFetch('/api/rvol-live');
      if (!data || !data.available || !data.data) return;
      rvolLiveCache = data.data;
      // Patch live and base spans in-place — no table rebuild, no scroll reset
      const wrap = document.getElementById('univTableWrap');
      if (!wrap) return;
      wrap.querySelectorAll('.univ-row').forEach(row => {
        const cell     = row.querySelector('[data-col="rvol"]');
        const liveSpan = cell && cell.querySelector('.univ-rvol-live');
        const baseSpan = cell && cell.querySelector('.univ-rvol-base');
        if (!liveSpan || !baseSpan || !cell.dataset.prev) return;
        const prev = parseFloat(cell.dataset.prev);
        const live = rvolLiveCache[row.dataset.ticker];
        if (!live || live.cur_rvol == null) {
          liveSpan.textContent = !live ? '—' : '···';
          liveSpan.className   = 'univ-rvol-live';
          baseSpan.className   = 'univ-rvol-base' + (prev >= 2.0 ? ' univ-rvol-hi' : '');
        } else {
          liveSpan.textContent = Math.round(live.cur_rvol * 100) + '%';
          liveSpan.className   = 'univ-rvol-live' + (live.cur_rvol >= 2.0 ? ' univ-rvol-hi' : '');
          baseSpan.className   = 'univ-rvol-base';
        }
      });
    } catch (e) {
      if (e.status && e.status !== 403) console.warn('[rvol-live]', e.message || e);
    }
  }

  async function loadFlow7dte() {
    if (!authToken) return;
    try {
      const data = await apiFetch('/api/flow-7dte');
      // A failed or unavailable poll is NOT evidence the market went quiet. Keep the
      // last good glyphs on screen rather than blanking the column to "absent",
      // which would be an affirmative — and wrong — claim about market activity.
      if (!data || !data.available || !data.rows) return;
      flow7dCache = data;

      // Patch in place. renderUniverseTable() is a full innerHTML rebuild, so calling
      // it here would reset the user's scroll position every poll.
      const wrap = document.getElementById('univTableWrap');
      if (!wrap) return;
      wrap.querySelectorAll('.univ-row').forEach(row => {
        const cell = row.querySelector('[data-col="flow7d"]');
        if (!cell) return;
        const g = _flow7dCell(row.dataset.ticker);
        cell.innerHTML   = g.html;
        cell.dataset.tip = g.tip;   // raw — setAttribute escapes
      });
    } catch (e) {
      if (e.status && e.status !== 403) console.warn('[flow-7dte]', e.message || e);
    }
  }

  function _renderUniverseFreshness(data) {
    const el = document.getElementById('univFreshness');
    if (!el) return;
    if (!data.available) { el.textContent = 'no data'; el.classList.remove('stale'); return; }
    const age = data.age_secs;
    const ageStr = age == null ? '?' : age < 60 ? `${Math.round(age)}s ago` : `${Math.round(age / 60)}m ago`;
    el.textContent = `live · ${ageStr}`;
    el.classList.toggle('stale', !!data.stale);
  }

  // ── <7DTE flow glyph ──────────────────────────────────────────────────────
  // Three absence-distinct states. These are NOT interchangeable and none of them
  // is "no data":
  //   ranked  — intensity is a number. Segments lit by intensity, colored by lean.
  //   thin    — present in rows{} with intensity === null. Measured (volume, premium
  //             and lean are all real) but the visible OI base is too thin to rank.
  //             Three hollow frames.
  //   absent  — not in rows{} at all. No <7DTE contract cleared the vendor's ~200
  //             volume reporting floor, i.e. genuinely quiet. ONE dim segment, because
  //             quiet should read as less than thin, not as an empty slot.
  //
  // Deliberately a bar, not a dot: colored emoji dots already carry a different
  // meaning two columns away in GAMMA, and are reused in Market Tide.
  //
  // Returns {html, tip} and is the single source of truth for both the initial render
  // and the in-place poll patch, so the two cannot drift apart.
  function _flow7dCell(ticker) {
    const env   = flow7dCache;
    const f     = env && env.rows ? env.rows[ticker] : null;
    const stale = !!(env && env.stale);
    const seg   = lit => `<i class="univ-f7-seg${lit ? ' lit' : ''}"></i>`;

    let state, html, tip;

    if (!f) {
      state = 'absent';
      // Unlit: the dimming comes from .univ-f7-absent's own rule, not from winning a
      // same-specificity cascade tie against .lit.
      html  = seg(false);                       // single dim segment
      tip   = { s: 'absent' };
    } else if (f.intensity == null) {
      state = 'thin';
      html  = seg(false) + seg(false) + seg(false);   // hollow frames
      tip   = { s: 'thin', v: f.volume, p: f.premium, l: f.lean, vo: f.vol_oi };
    } else {
      const n = f.intensity >= 67 ? 3 : f.intensity >= 33 ? 2 : 1;
      state = f.lean > 0.15 ? 'bull' : f.lean < -0.15 ? 'bear' : 'flat';
      html  = [1, 2, 3].map(i => seg(i <= n)).join('');
      tip   = { s: 'ranked', v: f.volume, p: f.premium, l: f.lean,
                vo: f.vol_oi, i: f.intensity };
    }

    if (env) {
      tip.ts = env.ts;
      tip.age = env.age_secs;
      tip.stale = stale;
      if (env.lean_caveat) tip.cav = env.lean_caveat;
    }

    const cls = `univ-f7 univ-f7-${state}` + (stale ? ' univ-f7-stale' : '');
    // tip is RAW json. The HTML-string path escapes it at interpolation; the DOM
    // dataset path must not be escaped, since setAttribute handles that itself.
    return {
      html: `<span class="${cls}">${html}</span>`,
      tip:  JSON.stringify(tip),
    };
  }

  // ── 0DTE flow tab (display only) ─────────────────────────────────────────────
  // Two panels off one /api/flow-0dte payload. Panel 1: a ranked contract table for
  // discovery. Panel 2: a strike ladder for the ticker selected from it. Nothing here
  // scores or gates — every label is composition ("82% single-leg"), never a
  // conclusion ("bullish"). See engine/flow/flow_0dte.py for the source contract.
  //
  // Colour discipline (per spec): exactly ONE coloured element, the intensity bar in
  // the vol/OI cell. The execution-mix bar is a monochrome 4-shade ramp with a legend,
  // and the ladder bars are monochrome (side encodes put/call, so hue is not needed).
  // The single place colour appears is the single place it carries meaning.

  const FLOW0_TABLE_LIMIT = 60;   // Panel-1 discovery cap. The ladder uses the FULL row
                                  // set; only this board is trimmed, and the footer
                                  // states the cap so it is never silent.
  let flow0dteRenderSig = null;   // ordered option-symbol signature of the last full
                                  // build. The contract set is not fixed across a 0DTE
                                  // session (strikes list and drop), so we rebuild when
                                  // membership/order changes and patch cells in place
                                  // otherwise — the fb712ce discipline, adapted.

  function _injectFlow0dteToggle() {
    const toggle = document.querySelector('.univ-view-toggle');
    if (!toggle || document.getElementById('flow0dteViewBtn')) return;
    const btn = document.createElement('button');
    btn.className   = 'univ-view-btn';
    btn.id          = 'flow0dteViewBtn';
    btn.textContent = '0DTE';
    toggle.appendChild(btn);
    btn.addEventListener('click', _enterFlow0dteMode);
  }

  function _injectFlow0dteView() {
    if (document.getElementById('flow0dteWrap')) return;
    const uWrap = document.getElementById('universeWrap');
    const wrap  = document.createElement('div');
    wrap.id        = 'flow0dteWrap';
    wrap.className = 'flow0-wrap';
    wrap.style.display = 'none';
    wrap.innerHTML =
      '<div class="univ-toolbar">' +
        '<span class="univ-freshness" id="flow0Freshness">—</span>' +
        '<span class="flow0-title">0DTE FLOW · same-day expiry</span>' +
        '<span class="univ-disclaimer">Informational screen — composition, not advice</span>' +
      '</div>' +
      '<div class="flow0-body">' +
        '<div class="flow0-table-wrap" id="flow0TableWrap">' +
          '<div class="dash-placeholder">Loading 0DTE flow…</div>' +
        '</div>' +
        '<div class="flow0-ladder" id="flow0Ladder">' +
          '<div class="dash-placeholder">Select a contract to load its strike ladder</div>' +
        '</div>' +
      '</div>';
    if (uWrap && uWrap.parentNode) {
      uWrap.parentNode.insertBefore(wrap, uWrap.nextSibling);
    } else {
      const main = document.querySelector('.cmd-main');
      if (main && main.parentNode) main.parentNode.insertBefore(wrap, main.nextSibling);
    }
    // Delegated row-select, bound once on the persistent container so it survives the
    // innerHTML rebuilds inside _renderFlow0dteTable.
    const tw = document.getElementById('flow0TableWrap');
    if (tw) tw.addEventListener('click', (e) => {
      const row = e.target.closest('.flow0-row');
      if (!row) return;
      flow0dteSelTicker = row.dataset.ticker;
      _highlightFlow0Selection();
      renderFlow0dteLadder(flow0dteSelTicker);
    });
  }

  function _enterFlow0dteMode() {
    _leaveSignalsMode();
    flow0dteMode = true;
    universeMode = false;
    journalMode  = false;
    const main  = document.querySelector('.cmd-main');
    const uWrap = document.getElementById('universeWrap');
    const jWrap = document.getElementById('journalWrap');
    const fWrap = document.getElementById('flow0dteWrap');
    if (main)  main.style.display  = 'none';
    if (uWrap) uWrap.style.display = 'none';
    if (jWrap) jWrap.style.display = 'none';
    if (fWrap) fWrap.style.display = 'flex';
    document.getElementById('flow0dteViewBtn')?.classList.add('active');
    document.getElementById('cockpitViewBtn')?.classList.remove('active');
    document.getElementById('univViewBtn')?.classList.remove('active');
    document.getElementById('journalViewBtn')?.classList.remove('active');
    if (flow0dteCache) {
      _renderFlow0dteFreshness(flow0dteCache);
      renderFlow0dte(flow0dteCache);
    } else {
      loadFlow0dte();
    }
  }

  async function loadFlow0dte() {
    if (!authToken) return;
    try {
      const data = await apiFetch('/api/flow-0dte');
      // A failed or unavailable poll is not evidence the market went quiet — keep the
      // last good board rather than blanking it. Cache always; touch the DOM only when
      // the tab is visible.
      if (!data) return;
      flow0dteCache = data;
      if (!flow0dteMode) return;
      _renderFlow0dteFreshness(data);
      renderFlow0dte(data);
    } catch (e) {
      if (e.status === 403) return;
      if (e.status && e.status !== 403) console.warn('[flow-0dte]', e.message || e);
    }
  }

  function _renderFlow0dteFreshness(env) {
    const el = document.getElementById('flow0Freshness');
    if (!el) return;
    if (!env || !env.available) { el.textContent = 'no data'; el.classList.remove('stale'); return; }
    const age = env.age_secs;
    const ageStr = age == null ? '?' : age < 60 ? `${Math.round(age)}s ago` : `${Math.round(age / 60)}m ago`;
    el.textContent = `live · ${ageStr}`;
    el.classList.toggle('stale', !!env.stale);
  }

  function renderFlow0dte(env) {
    _renderFlow0dteTable(env);
    if (flow0dteSelTicker) renderFlow0dteLadder(flow0dteSelTicker);
  }

  // ── formatters (compact, monochrome) ────────────────────────────────────────
  function _f0k(n) {
    if (n == null) return '—';
    const a = Math.abs(n);
    if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
    if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'k';
    return String(Math.round(n));
  }
  function _f0prem(n) {
    if (n == null) return '—';
    const a = Math.abs(n);
    if (a >= 1e9) return '$' + (n / 1e9).toFixed(1) + 'B';
    if (a >= 1e6) return '$' + (n / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return '$' + (n / 1e3).toFixed(0) + 'k';
    return '$' + Math.round(n);
  }
  function _f0strike(s) { return s == null ? '—' : String(Math.round(s * 100) / 100); }

  function _flow0VolOiHtml(r, maxVolOi) {
    // The one coloured element. Bar is scaled to the largest vol/OI on the board (same
    // "scaled to the largest on screen" rule the ladder uses). new-OI (oi==0) contracts
    // are unrankable, not "infinite" — a hollow NEW marker, never a full solid bar that
    // would assert a magnitude we do not have.
    if (r.vol_oi == null) {
      return r.new_oi
        ? '<span class="flow0-voloi-bar flow0-voloi-new"><i></i></span><span class="flow0-voloi-val">NEW</span>'
        : '<span class="flow0-voloi-val">—</span>';
    }
    const pct = Math.max(3, Math.min(100, (r.vol_oi / (maxVolOi || 1)) * 100));
    return `<span class="flow0-voloi-bar"><i style="width:${pct.toFixed(0)}%"></i></span>` +
           `<span class="flow0-voloi-val">${r.vol_oi.toFixed(r.vol_oi >= 10 ? 0 : 2)}</span>`;
  }

  function _flow0ExecHtml(r) {
    // Monochrome stacked bar; the four shades are defined in CSS. Tooltip is the raw
    // composition — the fact the column exists to show.
    const e = r.exec || { sweep: 0, floor: 0, multileg: 0, single: 0 };
    const seg = (cls, v) => v > 0
      ? `<i class="flow0-seg flow0-seg-${cls}" style="width:${(v * 100).toFixed(1)}%"></i>` : '';
    const pc = (v) => Math.round((v || 0) * 100);
    const tip = `sweep ${pc(e.sweep)}% · floor ${pc(e.floor)}% · multi-leg ${pc(e.multileg)}% · single ${pc(e.single)}%`;
    return `<span class="flow0-execbar" title="${tip}">` +
           `${seg('sweep', e.sweep)}${seg('floor', e.floor)}${seg('ml', e.multileg)}${seg('single', e.single)}</span>`;
  }

  function _flow0RowHtml(r, maxVolOi, dimRatio) {
    // Dim — not hide — a majority-multi-leg contract: a box/roll/spread is structure,
    // not a directional bet, and the multi-leg column explains why. Threshold comes
    // from the backend (env.dim_multileg_ratio) so the two never disagree.
    const dim = r.multileg_ratio >= dimRatio ? ' flow0-dim' : '';
    const sel = (flow0dteSelTicker && r.ticker === flow0dteSelTicker) ? ' flow0-sel' : '';
    const cp  = r.type === 'call' ? 'C' : 'P';
    return `<tr class="flow0-row${dim}${sel}" data-ticker="${r.ticker}" data-osym="${r.option_symbol}">` +
      `<td class="flow0-td flow0-tk">${r.ticker}</td>` +
      `<td class="flow0-td">${_f0strike(r.strike)}<span class="flow0-cp">${cp}</span></td>` +
      `<td class="flow0-td flow0-r" data-col="voloi">${_flow0VolOiHtml(r, maxVolOi)}</td>` +
      `<td class="flow0-td flow0-r" data-col="vol">${_f0k(r.volume)}</td>` +
      `<td class="flow0-td flow0-r" data-col="prem">${_f0prem(r.premium)}</td>` +
      `<td class="flow0-td flow0-r" data-col="ask">${r.ask_pct == null ? '—' : Math.round(r.ask_pct * 100) + '%'}</td>` +
      `<td class="flow0-td" data-col="exec">${_flow0ExecHtml(r)}</td>` +
      `<td class="flow0-td flow0-r">${_f0strike(r.spot)}</td>` +
      `</tr>`;
  }

  function _patchFlow0Cell(row, col, html) {
    const c = row.querySelector(`[data-col="${col}"]`);
    if (c) c.innerHTML = html;
  }

  function _renderFlow0dteTable(env) {
    const wrap = document.getElementById('flow0TableWrap');
    if (!wrap) return;
    if (!env || !env.available || !env.rows || !env.rows.length) {
      wrap.innerHTML = '<div class="dash-placeholder">No 0DTE contracts yet — populates during the session</div>';
      flow0dteRenderSig = null;
      return;
    }
    const dimRatio = env.dim_multileg_ratio != null ? env.dim_multileg_ratio : 1;
    const shown    = env.rows.slice(0, FLOW0_TABLE_LIMIT);
    const measured = shown.filter(r => r.vol_oi != null);
    const maxVolOi = measured.length ? Math.max.apply(null, measured.map(r => r.vol_oi)) : 1;
    const sig      = shown.map(r => r.option_symbol).join('|');

    if (sig === flow0dteRenderSig) {
      // Stable contract set — patch mutable cells, no rebuild, no scroll reset.
      shown.forEach(r => {
        const row = wrap.querySelector(`.flow0-row[data-osym="${r.option_symbol}"]`);
        if (!row) return;
        _patchFlow0Cell(row, 'voloi', _flow0VolOiHtml(r, maxVolOi));
        _patchFlow0Cell(row, 'vol',   _f0k(r.volume));
        _patchFlow0Cell(row, 'prem',  _f0prem(r.premium));
        _patchFlow0Cell(row, 'ask',   r.ask_pct == null ? '—' : Math.round(r.ask_pct * 100) + '%');
        _patchFlow0Cell(row, 'exec',  _flow0ExecHtml(r));
        row.classList.toggle('flow0-dim', r.multileg_ratio >= dimRatio);
      });
      return;
    }

    // Membership or order changed — full rebuild (accepts a scroll reset on the less
    // frequent occasions the 0DTE contract set actually shifts).
    wrap.innerHTML =
      '<table class="flow0-table"><thead><tr>' +
        '<th class="flow0-th">TICKER</th>' +
        '<th class="flow0-th">CONTRACT</th>' +
        '<th class="flow0-th flow0-r">VOL/OI</th>' +
        '<th class="flow0-th flow0-r">VOL</th>' +
        '<th class="flow0-th flow0-r">PREM</th>' +
        '<th class="flow0-th flow0-r">ASK%</th>' +
        '<th class="flow0-th">EXEC MIX</th>' +
        '<th class="flow0-th flow0-r">SPOT</th>' +
      '</tr></thead><tbody>' +
        shown.map(r => _flow0RowHtml(r, maxVolOi, dimRatio)).join('') +
      '</tbody></table>' +
      '<div class="flow0-footer">' +
        '<span class="flow0-legend">EXEC ' +
          '<i class="flow0-seg flow0-seg-sweep"></i>sweep ' +
          '<i class="flow0-seg flow0-seg-floor"></i>floor ' +
          '<i class="flow0-seg flow0-seg-ml"></i>multi-leg ' +
          '<i class="flow0-seg flow0-seg-single"></i>single</span>' +
        `<span class="flow0-cap">ranked by vol/OI · showing ${shown.length} of ${env.rows.length}` +
          ` · dim = ≥${Math.round(dimRatio * 100)}% multi-leg</span>` +
      '</div>';
    flow0dteRenderSig = sig;
    if (flow0dteSelTicker) _highlightFlow0Selection();
  }

  function _highlightFlow0Selection() {
    const wrap = document.getElementById('flow0TableWrap');
    if (!wrap) return;
    wrap.querySelectorAll('.flow0-row').forEach(row =>
      row.classList.toggle('flow0-sel', row.dataset.ticker === flow0dteSelTicker));
  }

  // ── Panel 2: strike ladder ───────────────────────────────────────────────────
  // Puts left, calls right, strikes descending, spot marked in its place between them.
  // Bar length is volume, scaled to the largest single-side strike volume on screen.
  function _flow0SpotRow(spot) {
    return '<div class="flow0-lrow flow0-lspot">' +
      '<div class="flow0-lput"></div>' +
      `<div class="flow0-lstrike">spot ${_f0strike(spot)}</div>` +
      '<div class="flow0-lcall"></div></div>';
  }

  function renderFlow0dteLadder(ticker) {
    const el = document.getElementById('flow0Ladder');
    if (!el) return;
    const env = flow0dteCache;
    if (!env || !env.rows) { el.innerHTML = '<div class="dash-placeholder">No data</div>'; return; }
    const rows = env.rows.filter(r => r.ticker === ticker);
    if (!rows.length) {
      el.innerHTML = `<div class="dash-placeholder">No 0DTE contracts for ${ticker}</div>`;
      return;
    }
    let spot = (env.spots && env.spots[ticker] != null) ? env.spots[ticker] : null;
    if (spot == null) { const s = rows.find(r => r.spot != null); spot = s ? s.spot : null; }

    // Fold to one entry per strike carrying call and put volume.
    const byStrike = new Map();
    rows.forEach(r => {
      const o = byStrike.get(r.strike) || { strike: r.strike, call: 0, put: 0 };
      if (r.type === 'call') o.call += r.volume; else o.put += r.volume;
      byStrike.set(r.strike, o);
    });
    const strikes = [...byStrike.values()].sort((a, b) => b.strike - a.strike);   // descending
    const maxVol  = Math.max.apply(null, [1].concat(strikes.map(s => Math.max(s.call, s.put))));

    let body = '';
    let spotDrawn = false;
    strikes.forEach(s => {
      if (spot != null && !spotDrawn && s.strike < spot) { body += _flow0SpotRow(spot); spotDrawn = true; }
      const pPct = (s.put  / maxVol) * 100;
      const cPct = (s.call / maxVol) * 100;
      body +=
        '<div class="flow0-lrow">' +
          '<div class="flow0-lput">' +
            `<span class="flow0-lnum">${s.put ? _f0k(s.put) : ''}</span>` +
            `<span class="flow0-lbar" style="width:${pPct.toFixed(0)}%"></span></div>` +
          `<div class="flow0-lstrike">${_f0strike(s.strike)}</div>` +
          '<div class="flow0-lcall">' +
            `<span class="flow0-lbar" style="width:${cPct.toFixed(0)}%"></span>` +
            `<span class="flow0-lnum">${s.call ? _f0k(s.call) : ''}</span></div>` +
        '</div>';
    });
    if (spot != null && !spotDrawn) body += _flow0SpotRow(spot);   // spot below the lowest strike

    el.innerHTML =
      '<div class="flow0-ladder-head">' +
        `<span class="flow0-ladder-tk">${ticker}</span>` +
        '<span class="flow0-ladder-cols"><span>PUTS</span><span>STRIKE</span><span>CALLS</span></span>' +
      '</div>' +
      `<div class="flow0-ladder-rows">${body}</div>`;
  }

  function renderUniverseTable(rows) {
    const wrap = document.getElementById('univTableWrap');
    if (!wrap) return;
    if (!rows.length) {
      wrap.innerHTML =
        '<div class="dash-placeholder">No scan data yet — populates at next scan cycle</div>';
      return;
    }

    // Watchlist index for overlay (trigger / rank_score / arm_state for locked names)
    const wlMap = {};
    watchlistDataCache.forEach(r => { wlMap[r.ticker] = r; });

    // Enrich: live pm_break_state recompute + watchlist overlay
    const TIER_ORD = { PRIME: 0, WATCH: 1, CAUTION: 2, SKIP: 3 };
    const enriched = rows.map(row => {
      const wl = wlMap[row.ticker] || null;
      // Prefer watchlist current_price (live, enriched server-side) for locked names;
      // fall back to prev_close from scan cache for the other ~68 tickers.
      const livePrice = (wl && wl.current_price) ? parseFloat(wl.current_price) : (row.price || 0);

      // Recompute pm_break_state from best available price vs emitted pm levels
      let pmBreak = row.pm_break_state;
      if (livePrice > 0 && row.pm_high != null && row.pm_low != null) {
        if (livePrice > row.pm_high)      pmBreak = 'bull_break';
        else if (livePrice < row.pm_low)  pmBreak = 'bear_break';
        else                              pmBreak = 'chop';
      }

      // PM range as % of daily ATR: (pm_high − pm_low) / daily_atr.
      // null when daily_atr is zero/absent or pm levels are missing.
      let pmRangeAtr = null;
      const _atr = row.daily_atr;
      if (_atr > 0 && row.pm_high != null && row.pm_low != null) {
        pmRangeAtr = (row.pm_high - row.pm_low) / _atr;
      }

      // <7DTE flow sort key. The backend already emits a single numeric scalar, so
      // the generic comparator above handles it with no per-column hook. Left
      // undefined for BOTH thin (sort_key: null) and absent (no row at all) — the
      // `va == null` test catches null and undefined alike, so both sort last.
      const _f7 = flow7dCache && flow7dCache.rows && flow7dCache.rows[row.ticker];
      const _f7key = _f7 && _f7.sort_key != null ? _f7.sort_key : undefined;

      return {
        ...row,
        live_price:     livePrice,
        pm_break_state: pmBreak,
        pm_ext_atr:     pmRangeAtr,
        flow7d:         _f7key,
        _tier_ord:      TIER_ORD[row.tier] ?? 9,
        // Watchlist overlay
        trigger:    wl && wl.trigger    != null ? parseFloat(wl.trigger)    : null,
        rank_score: wl && wl.rank_score != null ? parseFloat(wl.rank_score) : null,
        arm_state:  wl ? (wl.arm_state || null) : null,
      };
    });

    // Filter — AND-combine all active filters (null = inactive)
    const filtered = enriched.filter(r =>
      Object.entries(univFilters).every(([k, v]) => v === null || r[k] === v)
    );

    // Sort — applied to the filtered subset
    const col = univSortCol;
    const dir = univSortDir;
    filtered.sort((a, b) => {
      let va = a[col], vb = b[col];
      if (va == null && vb == null) return 0;
      if (va == null) return 1;
      if (vb == null) return -1;
      if (typeof va === 'string') return dir * va.localeCompare(vb);
      return dir * (va - vb);
    });

    // Widths sum to exactly 100% under table-layout:fixed (css/dashboard.css:4059),
    // so adding a column is a re-proportion, not an append. The 4% for flow7d comes
    // entirely out of ticker (12% -> 8%, still ample for 3-4 char symbols); every
    // other column is byte-for-byte unchanged.
    // 8+4+8+5+5+5+12+9+7+8+11+11+7 = 100
    const COLS = [
      { key: 'ticker',         label: 'Ticker',   right: false,                width: '8%'  },
      { key: 'flow7d',         label: '7D FLOW',  right: false, center: true,  width: '4%'  },
      { key: 'live_price',     label: 'Price',    right: true,                 width: '8%'  },
      { key: 'cloud_10m',      label: '10m',      right: false, center: true,  width: '5%'  },
      { key: 'cloud_1h',       label: '1h',       right: false, center: true,  width: '5%'  },
      { key: 'cloud_1d',       label: '1d',       right: false, center: true,  width: '5%'  },
      { key: 'pm_break_state', label: 'PM Break', right: false,                width: '12%' },
      { key: 'pm_ext_atr',     label: 'PM/ATR',   right: true,                 width: '9%'  },
      { key: 'daily_atr',      label: 'ATR',      right: true,                 width: '7%'  },
      { key: 'atr_consumed',   label: 'Consumed', right: true,                 width: '8%'  },
      { key: 'gex_state',      label: 'GAMMA',    right: false,                width: '11%' },
      { key: 'gex_put_wall',   label: 'WALLS',    right: false,                width: '11%' },
      { key: 'rvol',           label: 'RVOL',     right: true,                 width: '7%'  },
    ].filter(c => (isElite || isAdmin) || (c.key !== 'gex_state' && c.key !== 'gex_put_wall'));
    // Below Elite the server strips the GEX fields (/api/scan-universe), so the GAMMA and
    // WALLS columns are dropped and the rest re-proportioned back to 100%.
    if (!(isElite || isAdmin)) {
      const _tot = COLS.reduce((n, c) => n + parseFloat(c.width), 0);
      COLS.forEach(c => { c.width = (parseFloat(c.width) * 100 / _tot).toFixed(2) + '%'; });
    }

    const colgroup = '<colgroup>' +
      COLS.map(c => `<col style="width:${c.width}">`).join('') +
      '</colgroup>';

    const headers = COLS.map(c => {
      const isSorted = c.key === univSortCol;
      const arrow    = isSorted ? (univSortDir === 1 ? ' ▲' : ' ▼') : '';
      const cls      = 'univ-th' +
        (isSorted  ? ' sorted'      : '') +
        (c.right   ? ' univ-r'      : '') +
        (c.center  ? ' univ-center' : '');
      return `<th class="${cls}" data-col="${c.key}">${c.label}${arrow}</th>`;
    }).join('');

    const rowsHtml = filtered.map(r => {
      const cells = COLS.map(c => {
        const v = r[c.key];
        switch (c.key) {
          case 'ticker': {
            // Earnings marker — glyph only (cell is width-constrained); full label on hover.
            const eMark = r.earnings_band
              ? `<span class="univ-earn earn-${r.earnings_band}" title="${r.earnings_label || ''}">${r.earnings_band === 'hard' ? '⚠️' : '📅'}</span>`
              : '';
            // Recent news glyph — ticker channel, full headline on hover.
            const _un = newsTickerMap[r.ticker];
            const nMark = _un
              ? `<span class="univ-news" title="${((_un.headline || '') + ' · ' + (_un.source || '')).replace(/"/g, '&quot;')}">📰</span>`
              : '';
            return `<td class="univ-td univ-ticker">${r.ticker}${eMark}${nMark}</td>`;
          }

          case 'flow7d': {
            // data-col drives the in-place poll patch; data-tip drives the rich
            // tooltip. Both are set here and by loadFlow7dte() via _flow7dCell().
            const g = _flow7dCell(r.ticker);
            return `<td class="univ-td univ-center" data-col="flow7d" ` +
                   `data-tip="${_esc(g.tip)}">${g.html}</td>`;
          }

          case 'live_price':
            return `<td class="univ-td univ-r">${v > 0 ? '$' + v.toFixed(2) : '—'}</td>`;

          case 'cloud_10m':
          case 'cloud_1h':
          case 'cloud_1d': {
            const cls = ({ bull: 'bull', bear: 'bear', inside: 'inside' })[v] || 'unknown';
            const sym = v === 'bull' ? '●' : v === 'bear' ? '●' : v === 'inside' ? '◐' : '○';
            return `<td class="univ-td univ-center"><span class="univ-cloud univ-cloud-${cls}" title="${v || '?'}">${sym}</span></td>`;
          }

          case 'pm_break_state': {
            const lbl = ({ bull_break: '▲ break', bear_break: '▼ break', chop: 'chop', pending: '—' })[v] || (v || '—');
            const cls = ({ bull_break: 'bull', bear_break: 'bear', chop: 'chop', pending: 'pending' })[v] || '';
            return `<td class="univ-td"><span class="univ-pm univ-pm-${cls}">${lbl}</span></td>`;
          }

          case 'daily_atr':
            return `<td class="univ-td univ-r">${v > 0 ? v.toFixed(2) : '—'}</td>`;

          case 'pm_ext_atr': {
            if (r.pm_ext_atr == null) return `<td class="univ-td univ-r">—</td>`;
            const pct = Math.round(r.pm_ext_atr * 100);
            return `<td class="univ-td univ-r">${pct}%</td>`;
          }

          case 'atr_consumed': {
            // consumed_pct stored as 0-1 decimal; display as integer percent
            const pct = v != null ? Math.round(v * 100) : null;
            const cls = pct == null ? '' : pct >= 75 ? ' univ-consumed-hi' : pct >= 40 ? ' univ-consumed-mid' : '';
            return `<td class="univ-td univ-r${cls}">${pct != null ? pct + '%' : '—'}</td>`;
          }

          case 'gex_state': {
            const dot = v === 'Expansion' ? '🟢' : v === 'Compression' ? '🔵' : '⚪';
            return `<td class="univ-td"><span class="univ-gex-chip">${dot} ${v || '—'}</span></td>`;
          }

          case 'gex_put_wall': {
            const fmtW = n => n == null ? '—' : (n % 1 === 0 ? Math.round(n).toString() : n.toFixed(2));
            return `<td class="univ-td">${fmtW(r.gex_put_wall)} · ${fmtW(r.gex_magnet)} · ${fmtW(r.gex_call_wall)}</td>`;
          }

          case 'rvol': {
            if (v == null) return `<td class="univ-td univ-r" data-col="rvol">—</td>`;
            const prevPct = Math.round(v * 100) + '%';
            const live    = rvolLiveCache[r.ticker];
            let liveText, liveCls, baseCls;
            if (!live || live.cur_rvol == null) {
              liveText = !live ? '—' : '···';
              liveCls  = 'univ-rvol-live';
              baseCls  = 'univ-rvol-base' + (v >= 2.0 ? ' univ-rvol-hi' : '');
            } else {
              liveText = Math.round(live.cur_rvol * 100) + '%';
              liveCls  = 'univ-rvol-live' + (live.cur_rvol >= 2.0 ? ' univ-rvol-hi' : '');
              baseCls  = 'univ-rvol-base';
            }
            return `<td class="univ-td univ-r" data-col="rvol" data-prev="${v}">` +
              `<span class="${liveCls}">${liveText}</span> · <span class="${baseCls}">${prevPct}</span></td>`;
          }

          default:
            return `<td class="univ-td">${v != null ? v : '—'}</td>`;
        }
      }).join('');
      return `<tr class="univ-row" data-ticker="${r.ticker}">${cells}</tr>`;
    }).join('');

    wrap.innerHTML =
      '<table class="univ-table">' +
        colgroup +
        '<thead><tr>' + headers + '</tr></thead>' +
        '<tbody>' + rowsHtml + '</tbody>' +
      '</table>';

    // Column header click → sort
    wrap.querySelectorAll('.univ-th').forEach(th => {
      th.addEventListener('click', () => {
        const key = th.dataset.col;
        if (univSortCol === key) {
          univSortDir *= -1;
        } else {
          univSortCol = key;
          // Default direction: ascending for text columns, descending for numeric
          univSortDir = key === 'ticker' ? 1 : -1;
        }
        if (universeDataCache && universeDataCache.rows) renderUniverseTable(universeDataCache.rows);
      });
    });

    // Row click → focus ticker in cockpit
    wrap.querySelectorAll('.univ-row').forEach(row => {
      row.addEventListener('click', () => {
        const t = row.dataset.ticker;
        if (t) { _enterCockpitMode(); focusOn(t); }
      });
    });
  }

  // ── Signals tab (authenticated members) ──────────────────────────────────────
  // Today's delivered, member-visible fires from /api/signals/today. Display only:
  // "Since sig" / "Best" are measured from the ask at fire time (10-minute tracker
  // snapshots), never from a member's fill, and nothing here scores or gates.
  //
  // Every server string goes through _sigvS/_esc before it touches innerHTML.
  // Polls every 60 s only while this view is on screen (and the page is visible);
  // _leaveSignalsMode() — called at the top of every other _enter*Mode — stops it.

  const SIGV_POLL_MS    = 60_000;
  const SIGV_LS_KEY     = 'sv.signals.filters.v1';
  const SIGV_TIERS      = ['PRIME', 'HIGH', 'MODERATE', 'LOW'];  // LOW chip shows only when today has a LOW fire
  const SIGV_FORMING_N  = 6;
  const SIGV_STATUS_LBL = { LIVE: 'Live', TP1: 'TP1', TP2: 'TP2', CLOUD_BREAK: 'Cloud break', EXPIRED: 'Expired', CLOSED: 'Closed' };
  const SIGV_GROUP_LS_KEY = 'sv.signals.group.v1';   // own key: Reset filters leaves the view as it is
  let signalsInFlight   = false;
  let signalsGroupByTicker = _loadSignalsGroup();   // false = flat list (every fire its own row)
  let signalsFetchErr   = false;   // last poll failed — keep last good data, flag freshness
  let signalsFilters    = _loadSignalsFilters();

  // Batch 1b: minPx (underlying at fire ≥, null = off), setups ({setupKey: true}, none =
  // all), sort (SignalRead.C.SORTS). Same localStorage key — older saves keep working.
  function _defaultSignalsFilters() {
    return { status: 'all', dir: 'both', tiers: { PRIME: true, HIGH: true, MODERATE: true, LOW: true },
             minPx: null, setups: {}, sort: 'time' };
  }

  function _loadSignalsFilters() {
    const f = _defaultSignalsFilters();
    try {
      const raw = localStorage.getItem(SIGV_LS_KEY);
      if (!raw) return f;
      const saved = JSON.parse(raw);
      if (['all', 'live', 'tp1', 'closed'].includes(saved.status)) f.status = saved.status;
      if (['both', 'calls', 'puts'].includes(saved.dir))           f.dir    = saved.dir;
      if (saved.tiers && typeof saved.tiers === 'object') {
        SIGV_TIERS.forEach(t => { if (typeof saved.tiers[t] === 'boolean') f.tiers[t] = saved.tiers[t]; });
      }
      const mp = parseFloat(saved.minPx);
      if (Number.isFinite(mp) && mp > 0) f.minPx = mp;
      if (saved.setups && typeof saved.setups === 'object') {
        Object.keys(saved.setups).forEach(k => { if (saved.setups[k] === true && /^[a-z0-9_()]{1,32}$/.test(k)) f.setups[k] = true; });
      }
      if (['time', 'tier', 'fresh', 'atr'].includes(saved.sort)) f.sort = saved.sort;
    } catch (e) {
      console.warn('[signals] could not read saved filters — using defaults', e);
    }
    return f;
  }

  function _loadSignalsGroup() {
    try {
      return localStorage.getItem(SIGV_GROUP_LS_KEY) === '1';
    } catch (e) {
      console.warn('[signals] could not read the group-by-ticker setting', e);
      return false;
    }
  }
  function _saveSignalsGroup() {
    try {
      localStorage.setItem(SIGV_GROUP_LS_KEY, signalsGroupByTicker ? '1' : '0');
    } catch (e) {
      console.warn('[signals] could not persist the group-by-ticker setting', e);
    }
  }

  function _saveSignalsFilters() {
    try {
      localStorage.setItem(SIGV_LS_KEY, JSON.stringify(signalsFilters));
    } catch (e) {
      console.warn('[signals] could not persist filters', e);
    }
  }

  // ── small formatters ──
  function _sigvS(v) { return v == null ? '' : _esc(v); }
  function _sigvNum(v) {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  function _sigvPct(v) {
    const n = _sigvNum(v);
    if (n == null) return '—';
    return (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toFixed(1) + '%';
  }
  function _sigvPctCls(v) {
    const n = _sigvNum(v);
    return n == null ? '' : n > 0 ? ' sigv-pos' : n < 0 ? ' sigv-neg' : '';
  }
  function _sigvIsPut(direction) {
    const d = String(direction || '').toLowerCase();
    return d.includes('bear') || d.startsWith('short') || d === 'put' || d === 'puts';
  }
  function _sigvTier(r) { return String(r.tier || '').toUpperCase(); }
  function _sigvKey(r)  { return r.signal_id != null ? String(r.signal_id) : `${r.ticker}|${r.fire_time}`; }
  function _sigvAgeMin(ts) {
    const n = _sigvNum(ts);
    if (n == null) return null;
    return Math.max(0, Math.round((Date.now() / 1000 - n) / 60));
  }
  // Compact age: 42m / 5h / 2d (fallback-session snapshots are hours or days old).
  function _sigvAgeTxt(min) {
    if (min == null) return '';
    if (min < 60) return `${min}m`;
    if (min < 48 * 60) return `${Math.round(min / 60)}h`;
    return `${Math.round(min / 1440)}d`;
  }
  // /api/signals/today serves the most recent prior session when today has no
  // fires: is_today === false and session_date = "YYYY-MM-DD" (ET).
  function _sigvIsFallback(env) {
    return !!(env && env.is_today === false && /^\d{4}-\d{2}-\d{2}$/.test(String(env.session_date || '')));
  }
  // "2026-12-11" -> "Fri Dec 11". The date is a calendar date, so format it in UTC.
  function _sigvSessionLbl(dateStr) {
    const [y, m, d] = String(dateStr).split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12));
    if (!Number.isFinite(dt.getTime())) return String(dateStr);
    const wd  = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' }).format(dt);
    const mon = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short' }).format(dt);
    return `${wd} ${mon} ${dt.getUTCDate()}`;
  }
  function _sigvContract(r) {
    const strike = _sigvNum(r.recommended_strike);
    const type   = _sigvIsPut(r.direction) ? 'P' : 'C';
    const dte    = _sigvNum(r.dte);
    const k      = strike == null ? '—' : '$' + (Math.round(strike * 100) / 100);
    return `${_esc(k)} ${type}` + (dte != null ? ` <span class="sigv-dim">${dte}DTE</span>` : '');
  }
  function _sigvAsk(r) {
    const a = _sigvNum(r.ref_ask);
    return a == null ? '—' : '$' + a.toFixed(2);
  }
  // "Best" is peak_contract_pct (mfe_pct). That stored field is known to read 0 on
  // a large share of tracker records, so never show a Best below the latest
  // snapshot — the latest snapshot is itself a lower bound on the peak.
  function _sigvBest(r) {
    const m = _sigvNum(r.mfe_pct), l = _sigvNum(r.last_snapshot_pct);
    if (m == null || (m === 0 && l == null)) return l;   // a bare 0 with no snapshot is unknown
    if (l == null) return m;
    return Math.max(m, l);
  }
  // Closed rows show exit_label — the signal's own outcome (/api/signals/today never
  // serves a position's exit there); open rows the status.
  function _sigvStatusLbl(r) {
    const st = String(r.status || '');
    if (r.closed && r.exit_label) return String(r.exit_label);
    return SIGV_STATUS_LBL[st] || st || (r.closed ? 'Closed' : '—');
  }
  function _sigvStatusBadge(r) {
    const st  = String(r.status || '');
    const lbl = _sigvStatusLbl(r);
    const cls = r.closed ? (st === 'TP2' ? 'tp2' : 'closed') : st === 'LIVE' ? 'live' : st === 'TP1' ? 'tp1' : 'closed';
    return `<span class="sigv-status sigv-st-${cls}">${_esc(lbl)}</span>`;
  }
  function _sigvTierBadge(r) {
    const t = _sigvTier(r);
    // class is restricted to known tiers so a server value can never inject a class
    const cls = ['PRIME', 'HIGH', 'MODERATE', 'LOW'].includes(t) ? t : '';
    return `<span class="sig-tier ${cls}">${_esc(t || '—')}</span>`;
  }

  // Context glyphs — only from caches this page already loads; nothing fetched here.
  function _sigvCloudGlyph(ticker, univMap) {
    if (!univMap) return '';
    const u = univMap[ticker];
    if (!u) return '';
    const v   = u.cloud_10m;
    const cls = ({ bull: 'bull', bear: 'bear', inside: 'inside' })[v] || 'unknown';
    const sym = v === 'inside' ? '◐' : (v === 'bull' || v === 'bear') ? '●' : '○';
    return `<span class="univ-cloud univ-cloud-${cls} sigv-glyph" title="10m cloud: ${_esc(v || 'unknown')}">${sym}</span>`;
  }
  function _sigvFlowGlyph(ticker) {
    // A null cache would render as "absent" (quiet) — an affirmative claim we can't
    // make before the first poll lands, so show nothing instead.
    if (!flow7dCache || !flow7dCache.rows) return '';
    const g = _flow7dCell(ticker);
    const f = flow7dCache.rows[ticker];
    let title;
    if (!f) title = '<7DTE flow: quiet (below vendor reporting floor)';
    else if (f.intensity == null) title = '<7DTE flow: measured, OI base too thin to rank';
    else title = `<7DTE flow: intensity ${Math.round(f.intensity)}`;
    if (flow7dCache.stale) title += ' · stale';
    return `<span class="sigv-glyph" title="${_esc(title)}">${g.html}</span>`;
  }
  function _sigvUniverseMap() {
    if (!universeDataCache || !Array.isArray(universeDataCache.rows)) return null;
    const m = {};
    universeDataCache.rows.forEach(u => { if (u && u.ticker) m[u.ticker] = u; });
    return m;
  }

  // ── inject ──
  function _injectSignalsToggle() {
    const toggle = document.querySelector('.univ-view-toggle');
    if (!toggle || document.getElementById('signalsViewBtn')) return;
    const btn = document.createElement('button');
    btn.className   = 'univ-view-btn';
    btn.id          = 'signalsViewBtn';
    btn.textContent = 'Signals';
    toggle.appendChild(btn);
    btn.addEventListener('click', _enterSignalsMode);
  }

  function _injectSignalsView() {
    if (document.getElementById('signalsWrap')) return;
    const uWrap = document.getElementById('universeWrap');
    const wrap  = document.createElement('div');
    wrap.id        = 'signalsWrap';
    wrap.className = 'sigv-wrap';
    wrap.style.display = 'none';
    const chip = (group, val, label, extra) =>
      `<button type="button" class="univ-fchip sigv-chip" data-fgroup="${group}" data-val="${val}"${extra || ''}>${label}</button>`;
    wrap.innerHTML =
      '<div class="univ-toolbar sigv-toolbar">' +
        '<div class="sigv-counts" id="sigvCounts">' +
          '<span class="sigv-session" id="sigvSession" hidden></span>' +
          '<span class="sigv-count"><b id="sigvCntAll">—</b> <span id="sigvCntAllLbl">fired today</span></span>' +
          '<span class="sigv-count"><b id="sigvCntLive">—</b> live</span>' +
          '<span class="sigv-count"><b id="sigvCntTp1">—</b> TP1</span>' +
          '<span class="sigv-count"><b id="sigvCntClosed">—</b> closed</span>' +
        '</div>' +
        '<div class="univ-filters sigv-filters">' +
          '<div class="univ-fgroup" role="group" aria-label="Status filter">' +
            '<span class="univ-flabel">Status</span>' +
            chip('status', 'all', 'All') + chip('status', 'live', 'Live') +
            chip('status', 'tp1', 'TP1') + chip('status', 'closed', 'Closed') +
          '</div>' +
          '<div class="univ-fgroup" role="group" aria-label="Tier filter">' +
            '<span class="univ-flabel">Tier</span>' +
            SIGV_TIERS.map(t =>
              chip('tier', t, `${t} <span class="sigv-chip-n" data-tier-count="${t}">0</span>`,
                   t === 'LOW' ? ' hidden' : '')
            ).join('') +
          '</div>' +
          '<div class="univ-fgroup" role="group" aria-label="Direction filter">' +
            '<span class="univ-flabel">Side</span>' +
            chip('dir', 'both', 'All', ' title="Longs (calls) and shorts (puts)"') +
            chip('dir', 'calls', 'Long', ' title="Long signals only (bullish / calls)"') +
            chip('dir', 'puts', 'Short', ' title="Short signals only (bearish / puts)"') +
          '</div>' +
          '<div class="univ-fgroup" role="group" aria-label="Minimum price">' +
            '<span class="univ-flabel" title="Hide signals whose underlying price at fire (fire_px) is below this">Min $</span>' +
            '<input type="number" id="sigvMinPx" class="sigv-minpx" min="0" step="1" inputmode="decimal" placeholder="any" ' +
              'title="Minimum underlying price at fire (the tracker\'s entry_stock_price). Empty = no minimum.">' +
          '</div>' +
          '<div class="univ-fgroup sigv-setups" role="group" aria-label="Setup type filter" id="sigvSetupChips"></div>' +
          '<div class="univ-fgroup" role="group" aria-label="Sort">' +
            '<span class="univ-flabel">Sort</span>' +
            '<select id="sigvSort" class="sigv-sort" title="Order of the rows (grouped by ticker: a group sorts by its newest fire).\n' +
              'Time: newest fire first · Tier: PRIME → LOW, then newest · Freshness: FRESH (smallest move from trigger first), ' +
              'then EXTENDED, OFFSIDE, unknown · ATR used: least of the daily ATR used today first, unknown last">' +
              '<option value="time">Time</option><option value="tier">Tier</option>' +
              '<option value="fresh">Freshness</option><option value="atr">ATR used</option>' +
            '</select>' +
          '</div>' +
          '<div class="univ-fgroup" role="group" aria-label="View">' +
            '<button type="button" class="univ-fchip sigv-groupchip" id="sigvGroupToggle" aria-pressed="false" ' +
              'title="Off: every fire is its own row, by fire time. On: one row per ticker (its latest fire), re-fires folded under it.">' +
              'Group by ticker</button>' +
          '</div>' +
        '</div>' +
        '<span class="univ-freshness" id="sigvFreshness">—</span>' +
      '</div>' +
      '<div class="sigv-stale" id="sigvStale" hidden>' +
        '⚠ Signal data may be stale — showing the last known state' +
      '</div>' +
      '<div class="sigv-forming" id="sigvForming"></div>' +
      '<div class="sigv-notice" id="sigvNotice" role="status" hidden></div>' +
      '<div class="sigv-body">' +
        '<div class="sigv-table-wrap" id="sigvTableWrap">' +
          '<div class="dash-placeholder">Loading today\'s signals…</div>' +
        '</div>' +
        '<aside class="sigv-drawer" id="sigvDrawer" aria-live="polite">' +
          '<div class="dash-placeholder">Select a signal to see its details</div>' +
        '</aside>' +
      '</div>' +
      '<div class="sigv-footer">Since sig and Best are measured from the ask at fire time ' +
        '(10-minute snapshots), not from any member\'s fill. Informational — not trade advice.</div>';
    if (uWrap && uWrap.parentNode) {
      uWrap.parentNode.insertBefore(wrap, uWrap.nextSibling);
    } else {
      const main = document.querySelector('.cmd-main');
      if (main && main.parentNode) main.parentNode.insertBefore(wrap, main.nextSibling);
    }

    // Filter chips — toolbar is static, wired once.
    wrap.querySelectorAll('.sigv-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const g = btn.dataset.fgroup, v = btn.dataset.val;
        if (g === 'status') signalsFilters.status = v;
        else if (g === 'dir') signalsFilters.dir = v;
        else if (g === 'tier') signalsFilters.tiers[v] = !signalsFilters.tiers[v];
        _saveSignalsFilters();
        _syncSignalsChips();
        if (signalsTodayCache) _renderSignalsTable(signalsTodayCache);
      });
    });
    _syncSignalsChips();

    // Batch 1b controls: min price, setup chips (rebuilt per render, delegated), sort.
    const mpEl = document.getElementById('sigvMinPx');
    if (mpEl) {
      mpEl.value = signalsFilters.minPx != null ? String(signalsFilters.minPx) : '';
      let mpT = null;
      mpEl.addEventListener('input', () => {
        clearTimeout(mpT);
        mpT = setTimeout(() => {
          const v = parseFloat(mpEl.value);
          signalsFilters.minPx = Number.isFinite(v) && v > 0 ? v : null;
          _saveSignalsFilters();
          if (signalsTodayCache) _renderSignalsTable(signalsTodayCache);
        }, 250);
      });
    }
    const sortEl = document.getElementById('sigvSort');
    if (sortEl) {
      sortEl.value = signalsFilters.sort || 'time';
      sortEl.addEventListener('change', () => {
        signalsFilters.sort = ['time', 'tier', 'fresh', 'atr'].includes(sortEl.value) ? sortEl.value : 'time';
        _saveSignalsFilters();
        if (signalsTodayCache) _renderSignalsTable(signalsTodayCache);
      });
    }
    const grpEl = document.getElementById('sigvGroupToggle');
    if (grpEl) {
      const syncGrp = () => {
        grpEl.classList.toggle('active', signalsGroupByTicker);
        grpEl.setAttribute('aria-pressed', signalsGroupByTicker ? 'true' : 'false');
      };
      syncGrp();
      grpEl.addEventListener('click', () => {
        signalsGroupByTicker = !signalsGroupByTicker;
        _saveSignalsGroup();
        syncGrp();
        if (signalsTodayCache) _renderSignalsTable(signalsTodayCache);
      });
    }
    // "Reset filters" in the hidden-by-filters notice: saved filters back to defaults.
    document.getElementById('sigvNotice')?.addEventListener('click', e => {
      if (!e.target.closest('[data-reset-filters]')) return;
      signalsFilters = _defaultSignalsFilters();
      _saveSignalsFilters();
      _syncSignalsChips();
      if (mpEl) mpEl.value = '';
      if (sortEl) sortEl.value = signalsFilters.sort;
      if (signalsTodayCache) _renderSignalsTable(signalsTodayCache);
    });
    // Re-fire links in the drawer ("Earlier fire 09:31", "Re-fired 10:51").
    document.getElementById('sigvDrawer')?.addEventListener('click', e => {
      const g = e.target.closest('[data-goto]');
      if (g) _sigvGoto(g.dataset.goto);
    });
    document.getElementById('sigvSetupChips')?.addEventListener('click', e => {
      const b = e.target.closest('[data-setup]');
      if (!b) return;
      const k = b.dataset.setup;
      if (k === '*') signalsFilters.setups = {};
      else if (signalsFilters.setups[k]) delete signalsFilters.setups[k];
      else signalsFilters.setups[k] = true;
      _saveSignalsFilters();
      if (signalsTodayCache) _renderSignalsTable(signalsTodayCache);
    });

    // Hover prefetch (levels / expirations) for the row under the pointer.
    _bindHoverPrefetch(document.getElementById('sigvTableWrap'), 'button.sigv-row[data-ticker]');

    // Delegated row clicks on the persistent container (survives table rebuilds).
    document.getElementById('sigvTableWrap').addEventListener('click', e => {
      // "2nd fire" / "re-fired 10:51" badge: jump to the linked fire instead of selecting this row.
      const g = e.target.closest('[data-goto]');
      if (g) { e.preventDefault(); e.stopPropagation(); _sigvGoto(g.dataset.goto); return; }
      const row = e.target.closest('button.sigv-row');
      if (!row) return;
      const key = row.dataset.key;
      if (row.dataset.head === '1' && Number(row.dataset.n) > 1) {
        const t = row.dataset.ticker;
        if (signalsExpanded.has(t)) signalsExpanded.delete(t); else signalsExpanded.add(t);
      }
      signalsSelId = key;
      if (signalsTodayCache) _renderSignalsTable(signalsTodayCache);
      _renderSignalsDrawer();
    });

    // Forming cards and the drawer's "Open in Cockpit" share the watchlist-row action.
    const toCockpit = t => { if (t) { _enterCockpitMode(); focusOn(t); } };
    document.getElementById('sigvForming').addEventListener('click', e => {
      const card = e.target.closest('.sigv-form-card');
      if (card) toCockpit(card.dataset.ticker);
    });
    document.getElementById('sigvDrawer').addEventListener('click', e => {
      const btn = e.target.closest('[data-act="cockpit"]');
      if (btn && btn.dataset.ticker) { _enterCockpitMode(); focusOn(btn.dataset.ticker, btn.dataset.setup || null); }
      const lvf = e.target.closest('[data-lvf]');
      if (lvf && Object.prototype.hasOwnProperty.call(SIGV_LEVELS_FILTERS, lvf.dataset.lvf)) {
        sigvLevelsFilter = lvf.dataset.lvf;
        _sigvLevelsRender();
      }
    });

    // Tab hidden → polls skip; refresh as soon as it is visible again.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && signalsMode) loadSignalsToday();
    });
  }

  function _syncSignalsChips() {
    const wrap = document.getElementById('signalsWrap');
    if (!wrap) return;
    wrap.querySelectorAll('.sigv-chip').forEach(b => {
      const g = b.dataset.fgroup, v = b.dataset.val;
      const on = g === 'status' ? signalsFilters.status === v
               : g === 'dir'    ? signalsFilters.dir === v
               : !!signalsFilters.tiers[v];
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }

  // ── mode enter / leave ──
  function _enterSignalsMode() {
    // Mirror the other views: hide every sibling view and clear their flags.
    universeMode = false;
    journalMode  = false;
    flow0dteMode = false;
    signalsMode  = true;
    const main  = document.querySelector('.cmd-main');
    const uWrap = document.getElementById('universeWrap');
    const jWrap = document.getElementById('journalWrap');
    const fWrap = document.getElementById('flow0dteWrap');
    const sWrap = document.getElementById('signalsWrap');
    if (main)  main.style.display  = 'none';
    if (uWrap) uWrap.style.display = 'none';
    if (jWrap) jWrap.style.display = 'none';
    if (fWrap) fWrap.style.display = 'none';
    if (sWrap) sWrap.style.display = 'flex';
    document.getElementById('signalsViewBtn')?.classList.add('active');
    document.getElementById('cockpitViewBtn')?.classList.remove('active');
    document.getElementById('univViewBtn')?.classList.remove('active');
    document.getElementById('journalViewBtn')?.classList.remove('active');
    document.getElementById('flow0dteViewBtn')?.classList.remove('active');
    if (signalsTodayCache) _renderSignals(signalsTodayCache);
    else _renderSignalsForming();
    xwLoadWatches();
    loadSignalsToday();
    if (signalsTimer) clearInterval(signalsTimer);
    signalsTimer = setInterval(loadSignalsToday, SIGV_POLL_MS);
  }

  // Called at the top of every other _enter*Mode. Each caller then shows its own
  // view and sets its own button active, exactly as before this tab existed.
  function _leaveSignalsMode() {
    signalsMode = false;
    if (signalsTimer) { clearInterval(signalsTimer); signalsTimer = null; }
    _sigvLevelsStopTimer();
    const sWrap = document.getElementById('signalsWrap');
    if (sWrap) sWrap.style.display = 'none';
    document.getElementById('signalsViewBtn')?.classList.remove('active');
    _xwClosePop();
  }

  // ── Crossings feed + watches (Phase 4) ──────────────────────────────────────
  // Display / alerting only — a watch never places an order. Detection runs in the
  // bot (engine/crossings), 09:30–16:00 ET. Access is gated server-side
  // (WATCHES_ACCESS); a 403 from /api/watches hides every piece of this UI.
  //   • 🔔 on the right icon rail → fixed panel (any top tab) with two tabs:
  //       Watches   — new-watch form, active / last-24h list (delete), recent fires
  //       Crossings — live feed (ws "crossing") + level filter chips
  //     Badge = watch_fired events since the panel was last opened (sv_xw_seen_ts).
  //   • 🔔 on levels-ladder rows and chart right-click → create popover
  //   • ws "watch_fired" → toast (click opens the panel on Watches) + list refresh
  const XW_LEVELS = {   // mirrors engine/crossings/catalog.py WATCH_LEVELS: id -> [label, band]
    saty_call: ['Saty call trigger', false], saty_put: ['Saty put trigger', false],
    atr_upper_1: ['+1 ATR', false], atr_lower_1: ['−1 ATR', false],
    zone_upper_075: ['+0.75 ATR', false], zone_lower_075: ['−0.75 ATR', false],
    pd_high: ['Prior-day high', false], pd_low: ['Prior-day low', false],
    pm_high: ['Premarket high', false], pm_low: ['Premarket low', false],
    vwap: ['Session VWAP', false],
    cloud_10m_8_9: ['10m 8/9 cloud', true], cloud_10m_5_12: ['10m 5/12 cloud', true],
    cloud_10m_34_50: ['10m 34/50 cloud', true], cloud_1h_5_12: ['1h 5/12 cloud', true],
    cloud_1h_34_50: ['1h 34/50 cloud', true], cloud_1d_5_12: ['1d 5/12 cloud', true],
    cloud_1d_34_50: ['1d 34/50 cloud', true],
    // Batch 1b — watch targets only (not feed lines; no feed chips)
    pd_close: ['Prior close', false], ah_high: ['Prior-day AH high', false], ah_low: ['Prior-day AH low', false],
    cloud_1h_20_21: ['1h 20/21 cloud', true], cloud_1d_20_21: ['1d 20/21 cloud', true],
    cloud_1d_50_55: ['1d 50/55 cloud', true],
  };
  const XW_GROUPS = [   // [group, chip label] — mirrors catalog.FEED_GROUPS
    ['saty', 'Saty'], ['atr', '±1 ATR'], ['pd', 'PD'], ['pm', 'PM'], ['vwap', 'VWAP'],
    ['cloud_10m_fast', '10m 8/9·5/12'], ['cloud_10m_34_50', '10m 34/50'], ['cloud_1h', '1h clouds'],
  ];
  const XW_FEED_MAX = 500;
  let xwEnabled   = null;          // null unknown · true · false (403)
  let xwTab       = (() => { try { return localStorage.getItem('sv_xw_tab') === 'crossings' ? 'crossings' : 'watches'; }
                           catch (_) { return 'watches'; } })();
  let xwPanelOpen = false;
  let xwFires     = [];            // my watch_fired events, newest first (last 24h)
  let xwFiresLoaded = false;
  let xwUnseen    = new Set();     // event ids fired after sv_xw_seen_ts
  let xwSeenTs    = (() => { try { return parseFloat(localStorage.getItem('sv_xw_seen_ts')) || 0; } catch (_) { return 0; } })();
  let xwWatches   = [];
  let xwMax       = 0;
  let xwFeed      = [];            // newest first
  let xwFeedLoaded = false;
  let xwGroups    = (() => {
    try {
      const g = JSON.parse(localStorage.getItem('sv_xw_groups') || 'null');
      if (Array.isArray(g)) return new Set(g);
    } catch (_) {}
    return new Set(['saty', 'atr', 'pd', 'pm', 'vwap', 'cloud_10m_34_50', 'cloud_1h']);
  })();

  async function _apiDelete(path) {
    const res = await fetch(API + path, { method: 'DELETE', headers: authHeaders() });
    let data;
    try { data = await res.json(); } catch (_) { data = {}; }
    if (!res.ok) throw Object.assign(new Error(data.detail || res.status + ' ' + path), { status: res.status });
    return data;
  }

  function _xwFmtTime(ts) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric',
      minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(ts * 1000));
  }

  function _xwTargetLbl(w) {
    if (w.target_kind === 'price') return '$' + _lvF2(w.price);
    const m = XW_LEVELS[w.level_id];
    let lbl = m ? m[0] : (w.level_id || 'level');
    if (m && m[1]) lbl += w.direction === 'above' ? ' (top)' : ' (bottom)';
    return lbl;
  }

  async function xwLoadWatches() {
    if (!authToken) return;
    try {
      const d = await apiFetch('/api/watches');
      const was = xwEnabled;
      xwEnabled = true;
      xwWatches = Array.isArray(d.watches) ? d.watches : [];
      xwMax = d.max_active || 0;
      if (was !== true) { _xwSyncVisibility(); _xwSubscribe(); _xwLoadFires(); }
    } catch (e) {
      if (e.status === 403 || e.status === 401) { xwEnabled = false; _xwSyncVisibility(); }
      else console.warn('[watches] /api/watches failed:', e.message || e);
    }
    _xwRenderWatches();
    if (signalsMode) _sigvLevelsRender();          // bell states
    if (window.CockpitChart && window.CockpitChart.setWatches) {
      window.CockpitChart.setWatches(xwEnabled ? xwWatches : []);
    }
  }

  function _xwSubscribe() {
    if (xwEnabled && wsConn && wsConn.readyState === WebSocket.OPEN) {
      try { wsConn.send(JSON.stringify({ type: 'subscribe_crossings' })); } catch (_) {}
    }
  }

  function xwOnWsOpen() {
    if (xwEnabled === null) xwLoadWatches();
    else if (xwEnabled) { _xwSubscribe(); if (xwFeedLoaded) _xwLoadFeed(); }
  }

  function xwOnWsMessage(msg) {
    if (msg.type === 'crossing' && msg.event) {
      xwFeed.unshift(msg.event);
      if (xwFeed.length > XW_FEED_MAX) xwFeed.length = XW_FEED_MAX;
      if (xwPanelOpen && xwTab === 'crossings') _xwRenderFeed();
    } else if (msg.type === 'watch_fired' && msg.event) {
      // Dedupe by event id, the same rule as the badge (_xwAddFire): a repeated delivery
      // (ws reconnect, a fire already loaded from /api/watches/events) neither toasts nor counts.
      const ev = msg.event;
      const dup = ev.id != null && xwFires.some(e => e.id === ev.id);
      if (!dup) _xwToast(ev);
      _xwAddFire(ev);
      xwLoadWatches();
    }
  }

  // ── rail bell + panel ──
  const XW_BELL_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" ' +
    'stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/>' +
    '<path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

  function _xwInjectRail() {
    if (document.getElementById('ribbonWatches')) return;
    const cluster = document.querySelector('#appRibbon .ribbon-cluster');
    if (!cluster) return;
    const b = document.createElement('button');
    b.className = 'ribbon-btn xw-rail-btn';
    b.id = 'ribbonWatches';
    b.type = 'button';
    b.hidden = true;
    b.title = 'Watches & crossings';
    b.setAttribute('aria-label', 'Watches and crossings');
    b.setAttribute('aria-expanded', 'false');
    b.innerHTML = XW_BELL_SVG + '<span class="xw-badge" id="xwBadge" hidden></span>';
    cluster.appendChild(b);
    b.addEventListener('click', () => (xwPanelOpen ? xwClosePanel() : xwOpenPanel()));
  }

  function _xwBuildPanel() {
    let p = document.getElementById('xwPanel');
    if (p) return p;
    p = document.createElement('section');
    p.id = 'xwPanel';
    p.className = 'xw-panel';
    p.hidden = true;
    p.setAttribute('role', 'dialog');
    p.setAttribute('aria-label', 'Watches and crossings');
    p.innerHTML =
      '<div class="xw-panel-h">' +
        '<div class="xw-panel-tabs" role="tablist">' +
          '<button type="button" class="drawer-tab-btn" role="tab" data-xw-tab="watches">WATCHES</button>' +
          '<button type="button" class="drawer-tab-btn" role="tab" data-xw-tab="crossings">CROSSINGS</button>' +
        '</div>' +
        '<span class="xw-sub xw-panel-note">alerts only — never orders</span>' +
        '<button type="button" class="drawer-close-btn" data-xw-close title="Close">&#x2715;</button>' +
      '</div>' +
      '<div class="xw-panel-body" data-xw-pane="watches">' +
        `<div class="xw-form" id="xwForm">${_xwFormHtml()}</div>` +
        '<div id="xwList"></div>' +
        '<div id="xwFiresList"></div>' +
      '</div>' +
      '<div class="xw-panel-body xw-panel-feed" data-xw-pane="crossings" hidden>' +
        '<div class="univ-fgroup xw-groups" id="xwGroups" role="group" aria-label="Crossing level filter">' +
          XW_GROUPS.map(([k, l]) => `<button type="button" class="univ-fchip xw-gchip" data-xw-grp="${k}">${l}</button>`).join('') +
        '</div>' +
        '<div class="xw-feed" id="xwFeed"></div>' +
      '</div>';
    document.body.appendChild(p);
    _xwBindForm(p.querySelector('#xwForm'));
    p.addEventListener('click', async e => {
      const tab = e.target.closest('[data-xw-tab]');
      if (tab) { _xwSetTab(tab.dataset.xwTab); return; }
      if (e.target.closest('[data-xw-close]')) { xwClosePanel(); return; }
      const g = e.target.closest('[data-xw-grp]');
      if (g) {
        const k = g.dataset.xwGrp;
        if (xwGroups.has(k)) xwGroups.delete(k); else xwGroups.add(k);
        try { localStorage.setItem('sv_xw_groups', JSON.stringify([...xwGroups])); } catch (_) {}
        _xwRenderFeed();
        return;
      }
      const r = e.target.closest('[data-xw-ticker]');
      if (r) { _enterCockpitMode(); focusOn(r.dataset.xwTicker); return; }
      const d = e.target.closest('[data-xw-del]');
      if (d) {
        d.disabled = true;
        try { await _apiDelete('/api/watches/' + d.dataset.xwDel); }
        catch (err) { alert(err.message || 'Delete failed'); }
        xwLoadWatches();
      }
    });
    return p;
  }

  // Sits to the left of the rail, spanning the rail's height, on every top tab.
  function _xwPlacePanel() {
    const p = document.getElementById('xwPanel'), rail = document.getElementById('appRibbon');
    if (!p || !rail) return;
    const r = rail.getBoundingClientRect();
    p.style.top = Math.max(0, r.top) + 'px';
    p.style.height = Math.max(240, r.height) + 'px';
    p.style.right = Math.max(0, window.innerWidth - r.left) + 'px';
  }

  function xwOpenPanel(tab) {
    if (!xwEnabled) return;
    const p = _xwBuildPanel();
    if (tab) _xwSetTab(tab, true);
    xwPanelOpen = true;
    p.hidden = false;
    _xwPlacePanel();
    const b = document.getElementById('ribbonWatches');
    if (b) { b.classList.add('active'); b.setAttribute('aria-expanded', 'true'); }
    _xwMarkSeen();
    _xwSetTab(xwTab, true);
    xwLoadWatches();
    _xwLoadFires();
  }

  function xwClosePanel() {
    xwPanelOpen = false;
    const p = document.getElementById('xwPanel');
    if (p) p.hidden = true;
    const b = document.getElementById('ribbonWatches');
    if (b) { b.classList.remove('active'); b.setAttribute('aria-expanded', 'false'); }
  }

  function _xwSetTab(tab, quiet) {
    xwTab = tab === 'crossings' ? 'crossings' : 'watches';
    try { localStorage.setItem('sv_xw_tab', xwTab); } catch (_) {}
    const p = document.getElementById('xwPanel');
    if (!p) return;
    p.querySelectorAll('[data-xw-tab]').forEach(b => {
      const on = b.dataset.xwTab === xwTab;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    p.querySelectorAll('[data-xw-pane]').forEach(el => { el.hidden = el.dataset.xwPane !== xwTab; });
    if (xwTab === 'crossings') {
      if (!xwFeedLoaded) _xwLoadFeed();
      _xwRenderFeed();
    } else {
      _xwfPrefill();
      _xwRenderWatches();
      _xwRenderFires();
    }
  }

  function _xwSyncVisibility() {
    _xwInjectRail();
    const b = document.getElementById('ribbonWatches');
    if (b) b.hidden = !xwEnabled;
    if (!xwEnabled) { xwClosePanel(); _xwClosePop(); }
    _xwRenderBadge();
  }

  // ── badge + recent fires ──
  async function _xwLoadFires() {
    if (!xwEnabled) return;
    try {
      const d = await apiFetch('/api/watches/events');
      const evs = Array.isArray(d.events) ? d.events : [];
      const known = new Set(xwFires.map(e => e.id));
      xwFires = evs.concat(xwFires.filter(e => !evs.some(x => x.id === e.id)))
        .sort((a, b) => b.ts - a.ts).slice(0, 200);
      xwFiresLoaded = true;
      if (!xwSeenTs) _xwMarkSeen();                    // first visit: start counting from now
      for (const e of evs) if (!known.has(e.id) && e.ts > xwSeenTs && !xwPanelOpen) xwUnseen.add(e.id);
    } catch (e) {
      if (e.status === 403) { xwEnabled = false; _xwSyncVisibility(); return; }
      console.warn('[watches] /api/watches/events failed:', e.message || e);
    }
    _xwRenderBadge();
    if (xwPanelOpen && xwTab === 'watches') _xwRenderFires();
  }

  function _xwAddFire(ev) {
    if (ev.id != null && xwFires.some(e => e.id === ev.id)) return;
    xwFires.unshift(ev);
    if (xwFires.length > 200) xwFires.length = 200;
    if (xwPanelOpen) _xwMarkSeen();
    else if (ev.id != null) xwUnseen.add(ev.id);
    _xwRenderBadge();
    if (xwPanelOpen && xwTab === 'watches') _xwRenderFires();
  }

  function _xwMarkSeen() {
    const newest = xwFires.length ? xwFires[0].ts : 0;
    xwSeenTs = Math.max(Date.now() / 1000, newest || 0);
    try { localStorage.setItem('sv_xw_seen_ts', String(xwSeenTs)); } catch (_) {}
    xwUnseen.clear();
    _xwRenderBadge();
  }

  function _xwRenderBadge() {
    const el = document.getElementById('xwBadge');
    if (!el) return;
    const n = xwEnabled ? xwUnseen.size : 0;
    el.hidden = n === 0;
    el.textContent = n > 99 ? '99+' : String(n);
    const b = document.getElementById('ribbonWatches');
    if (b) b.title = n ? `Watches & crossings — ${n} new alert${n === 1 ? '' : 's'}` : 'Watches & crossings';
  }

  function _xwRenderFires() {
    const el = document.getElementById('xwFiresList');
    if (!el) return;
    const head = '<div class="xw-w-head xw-w-ended">Recent fires <span class="xw-sub">last 24h</span></div>';
    if (!xwFires.length) {
      el.innerHTML = head + `<div class="sigv-d-none">${xwFiresLoaded ? 'None yet.' : 'Loading…'}</div>`;
      return;
    }
    el.innerHTML = head + xwFires.slice(0, 50).map(e => {
      const up = e.direction === 'above';
      const dm = e.dm_ok === 1 || e.dm_ok === true ? ' · DM sent'
        : e.dm_ok === 0 || e.dm_ok === false ? ` · <span class="xw-dm-fail" title="${_esc(e.dm_error || '')}">DM failed</span>` : '';
      return `<button type="button" class="xw-fire" data-xw-ticker="${_esc(e.ticker)}" title="Open ${_esc(e.ticker)} in Cockpit">` +
        `<div class="xw-w-top"><span class="xw-tk">${_esc(e.ticker)}</span>` +
        `<span class="xw-dir ${up ? 'up' : 'dn'}">${up ? '▲' : '▼'}</span>` +
        `<span class="xw-w-tgt">${_esc(e.label || e.level_id || '')}</span>` +
        `<span class="xw-t">${_xwFmtTime(e.ts)}</span></div>` +
        `<div class="xw-w-meta">level ${_lvF2(e.level_value)} · px ${_lvF2(e.price)} · ` +
        `${e.rule === 'close_10m' ? '10m close' : 'live'}${dm}${e.note ? ' · ' + _esc(e.note) : ''}</div>` +
        (e.held_ts ? `<div class="xw-w-held">⏸ ${_esc(_xwHoldNote(e.held_ts, e.ts))}</div>` : '') +
        (e.conditions && e.conditions.length ? `<div class="xw-w-cond">${_xwCondResults(e.conditions)}</div>` : '') +
        '</button>';
    }).join('');
  }

  async function _xwLoadFeed() {
    try {
      const d = await apiFetch('/api/crossings?limit=' + XW_FEED_MAX);
      xwFeed = Array.isArray(d.events) ? d.events : [];
      xwFeedLoaded = true;
    } catch (e) {
      if (e.status === 403) { xwEnabled = false; _xwSyncVisibility(); return; }
      console.warn('[crossings] /api/crossings failed:', e.message || e);
    }
    if (xwPanelOpen && xwTab === 'crossings') _xwRenderFeed();
  }

  function _xwRenderFeed() {
    document.querySelectorAll('#xwGroups [data-xw-grp]').forEach(b => {
      const on = xwGroups.has(b.dataset.xwGrp);
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    const el = document.getElementById('xwFeed');
    if (!el) return;
    const rows = xwFeed.filter(e => xwGroups.has(e.grp));
    if (!rows.length) {
      el.innerHTML = `<div class="dash-placeholder">${xwFeedLoaded ? 'No crossings yet for these levels today' : 'Loading crossings…'}` +
        '<br><span class="xw-sub">10m close beyond the level by 0.1 ATR · 09:30–16:00 ET</span></div>';
      return;
    }
    el.innerHTML = rows.map(e => {
      const up = e.direction === 'above';
      return `<button type="button" class="xw-row" data-xw-ticker="${_esc(e.ticker)}" title="Open ${_esc(e.ticker)} in Cockpit">` +
        `<div class="xw-w-top"><span class="xw-tk">${_esc(e.ticker)}</span>` +
        `<span class="xw-dir ${up ? 'up' : 'dn'}">${up ? '▲ above' : '▼ below'}</span>` +
        `<span class="xw-w-tgt">${_esc(e.label || e.level_id || '')}</span>` +
        `<span class="xw-t">${_xwFmtTime(e.ts)}</span></div>` +
        `<div class="xw-w-meta">level ${_lvF2(e.level_value)} · 10m close ${_lvF2(e.price)}</div></button>`;
    }).join('');
  }

  // Held trigger (engine/crossings/detector.py): the trigger crossed but a condition was
  // false (blocked) or an input stale. The bot re-checks every tick and fires if the
  // conditions come true while price is still beyond the level; it clears on a retreat
  // past the re-arm band, after XW_HOLD_MAX_MIN, or at the session end.
  const XW_HOLD_MAX_MIN = 60;            // mirrors detector.HOLD_MAX_MIN
  const XW_CLEARED = { retreated: 'price retreated past the re-arm band', expired: `${XW_HOLD_MAX_MIN} min passed`,
    session_end: 'session ended', superseded: 'replaced by a new crossing' };
  function _xwHoldNote(heldTs, firedTs) {
    return `fired from hold (crossed ${_xwFmtTime(heldTs).slice(0, 5)}, conditions met ${_xwFmtTime(firedTs).slice(0, 5)})`;
  }
  function _xwBlockHtml(b) {
    const tip = (b.results || []).map(r => `${r.text}: ${_xwCondVal(r)}${r.ok ? ' ✓' : r.why ? ' (' + r.why + ')' : ' ✗'}`).join('\n');
    const arrow = b.direction === 'below' ? '▼' : '▲';
    const until = b.ts + XW_HOLD_MAX_MIN * 60;
    if (b.held && Date.now() / 1000 < until) {
      const stale = b.kind === 'stale';
      return `<div class="xw-w-block${stale ? ' xw-w-stale' : ''}" title="${_esc(tip + '\nFires if the conditions come true while price is still beyond the level.')}">` +
        `⏸ held since ${_xwFmtTime(b.ts).slice(0, 5)} · ${arrow} @ ${_lvF2(b.price)} — ${stale ? 'stale data: ' : ''}${_esc(b.failing || '')}` +
        ` · until ${_xwFmtTime(until).slice(0, 5)}</div>`;
    }
    if (b.cleared === 'fired') return '';
    const why = b.held ? XW_CLEARED.expired : (XW_CLEARED[b.cleared] || b.cleared || '');
    const at = b.held ? until : b.cleared_ts;
    return `<div class="xw-w-block xw-w-cleared" title="${_esc(tip)}">hold from ${_xwFmtTime(b.ts).slice(0, 5)} (${arrow} @ ${_lvF2(b.price)}) ` +
      `cleared${at ? ' ' + _xwFmtTime(at).slice(0, 5) : ''} — ${_esc(why)}, no alert</div>`;
  }

  function _xwRenderWatches() {
    const el = document.getElementById('xwList');
    if (!el) return;
    const active = xwWatches.filter(w => w.status === 'active');
    const ended  = xwWatches.filter(w => w.status !== 'active');
    const row = w => {
      const dir = w.direction === 'above' ? '▲' : w.direction === 'below' ? '▼' : '▲▼';
      const rule = w.rule === 'close_10m' ? '10m close' : 'live';
      const rep = w.repeat === 'rearm' ? 're-arm' : 'once';
      let when;
      if (w.status === 'active') when = w.expires_at ? 'until ' + _xwFmtTime(w.expires_at).slice(0, 5) + ' ET' : 'GTC';
      else if (w.status === 'fired') when = 'fired ' + (w.fired_at ? _xwFmtTime(w.fired_at) : '');
      else when = w.status;
      const fires = w.status === 'active' && w.fire_count ? ` · fired ${w.fire_count}×` : '';
      return `<div class="xw-w xw-w-${w.status}">` +
        `<div class="xw-w-top"><span class="xw-tk">${_esc(w.ticker)}</span>` +
        `<span class="xw-w-tgt">${dir} ${_esc(_xwTargetLbl(w))}</span>` +
        (w.status === 'active' ? `<button type="button" class="xw-del" data-xw-del="${w.id}" title="Delete watch">✕</button>` : '') +
        '</div>' +
        `<div class="xw-w-meta">${rule} · ${rep}${(w.channels || []).includes('dm') ? ' · DM' : ''} · ${_esc(when)}${fires}</div>` +
        (w.conditions && w.conditions.length ? `<div class="xw-w-cond">${_esc(_xwCondLine(w.conditions))}</div>` : '') +
        (w.status === 'active' && w.last_block ? _xwBlockHtml(w.last_block) : '') +
        (w.note ? `<div class="xw-w-note">${_esc(w.note)}</div>` : '') + '</div>';
    };
    el.innerHTML = `<div class="xw-w-head">My watches <span class="xw-sub">${active.length}${xwMax ? '/' + xwMax : ''} active</span></div>` +
      (active.length ? active.map(row).join('') :
        '<div class="sigv-d-none">No active watches. Add one above, with 🔔 on a key-levels row, or by right-clicking the chart.</div>') +
      (ended.length ? '<div class="xw-w-head xw-w-ended">Last 24h</div>' + ended.map(row).join('') : '') +
      '<div class="xw-foot">Alerts only — watches never place orders. Live watches need the last trade and the quote mid beyond the level.</div>';
  }

  // ── ladder bell + popover ──
  function _xwBellHtml(l) {
    if (!xwEnabled || !XW_LEVELS[l.id] || !sigvLevelsTicker) return '';
    const on = xwWatches.some(w => w.status === 'active' && w.ticker === sigvLevelsTicker && w.level_id === l.id);
    return `<button type="button" class="lv-bell${on ? ' on' : ''}" data-xw-bell="${_esc(l.id)}"` +
      ` data-xw-state="${_esc(l.state || '')}" title="${on ? 'Watch active — manage' : 'Alert me when price crosses this level'}"` +
      ` aria-label="Watch ${_esc(l.label || l.id)}">🔔</button>`;
  }

  function _xwClosePop() { document.getElementById('xwPop')?.remove(); }

  // Option rows shared by the popover and the My-watches form; ids are prefixed.
  function _xwOptsHtml(px) {
    return `<div class="xw-pop-r"><span class="xw-pop-l">Trigger</span><select id="${px}Rule">` +
        '<option value="touch">Live (trade + mid)</option><option value="close_10m">10m close</option></select></div>' +
      `<div class="xw-pop-r"><span class="xw-pop-l">Repeat</span><select id="${px}Repeat">` +
        '<option value="once">Once</option><option value="rearm">Re-arm (0.05 ATR, 30m cooldown)</option></select></div>' +
      `<div class="xw-pop-r xw-chks"><label class="xw-pop-chk"><input type="checkbox" id="${px}Dm" checked> Discord DM</label>` +
        `<label class="xw-pop-chk" title="Keep the watch after today's close until you delete it">` +
        `<input type="checkbox" id="${px}Gtc"> Keep after close (GTC)</label></div>` +
      `<input type="text" id="${px}Note" class="xw-note" maxlength="140" placeholder="Note (optional)">`;
  }

  function _xwReadOpts(px) {
    const v = id => document.getElementById(px + id);
    return { rule: v('Rule').value, repeat: v('Repeat').value, dm: v('Dm').checked,
             gtc: v('Gtc').checked, note: v('Note').value.trim() || null };
  }

  function _xwDirSeg(defDir, band) {
    const b = (v, t) => `<button type="button" class="univ-fchip${v === defDir ? ' active' : ''}" data-xw-dir="${v}">${t}</button>`;
    return b('above', band ? 'Above top' : 'Above') + b('below', band ? 'Below bottom' : 'Below') +
      (band ? '' : b('either', 'Either'));
  }

  function _xwArrow(d) { return d === 'above' ? '▲' : d === 'below' ? '▼' : '▲▼'; }

  // ── watch conditions (AND) — mirrors engine/crossings/conditions.py ──
  // A watch keeps its one trigger; up to 4 conditions must ALL be true when it fires.
  const XW_COND_MAX = 4;
  const XW_CLOUDS = [['10m_5_12', '10m 5/12'], ['10m_34_50', '10m 34/50'], ['1h_5_12', '1h 5/12'],
    ['1h_34_50', '1h 34/50'], ['1h_20_21', '1h 20/21'], ['d_5_12', '1d 5/12'], ['d_20_21', '1d 20/21'],
    ['d_34_50', '1d 34/50'], ['d_50_55', '1d 50/55']];
  const XW_LV_SHORT = { saty_call: 'Saty call', saty_put: 'Saty put', atr_upper_1: '+1 ATR',
    atr_lower_1: '−1 ATR', zone_upper_075: '+0.75 ATR', zone_lower_075: '−0.75 ATR', pd_high: 'PDH',
    pd_low: 'PDL', pd_close: 'PDC', pm_high: 'PMH', pm_low: 'PML', ah_high: 'AH high', ah_low: 'AH low',
    vwap: 'VWAP' };
  const XW_NUM_FIELDS = { price: ['Price', '25'], atr_used_pct: ['ATR used %', '60'], time_et: ['Time (ET)', '10:30'] };

  function _xwLvShort(lid) {
    if (XW_LV_SHORT[lid]) return XW_LV_SHORT[lid];
    let m = /^cloud_(\w+?)_(\d+)_(\d+)$/.exec(lid || '');
    if (m) return `${m[1]} ${m[2]}/${m[3]}`;
    m = /^round_(.+)$/.exec(lid || '');
    if (m) return 'round ' + m[1];
    return lid || '';
  }
  function _xwCondLid(field) {
    if (field.startsWith('cloud:')) { const k = field.slice(6); return 'cloud_' + k.replace(/^d_/, '1d_'); }
    return field.startsWith('level:') ? field.slice(6) : null;
  }
  function _xwCondText(c) {
    const f = c.field, op = c.op;
    const subj = f === 'time_et' ? 'time' : f === 'atr_used_pct' ? c.subject + ' ATR used' : c.subject;
    if (f.startsWith('level:') || f.startsWith('cloud:')) return `${subj} ${op} ${_xwLvShort(_xwCondLid(f))}`;
    const pct = f === 'atr_used_pct' ? '%' : '';
    if (op === 'between') return `${subj} between ${c.values[0]}–${c.values[1]}${pct}`;
    return `${subj} ${op} ${c.value}${pct}`;
  }
  function _xwCondLine(conds) {
    return conds && conds.length ? 'if ' + conds.map(_xwCondText).join(' · ') : '';
  }
  function _xwCondVal(r) {
    if (r.value == null) return '—';
    return typeof r.value === 'string' ? r.value : _lvF2(r.value) + (/ATR used/.test(r.text) ? '%' : '');
  }
  // Condition values recorded at fire (or block) time: "VIX < 25: 18.40 ✓ · …"
  function _xwCondResults(results) {
    return (results || []).map(r => `<span class="${r.ok ? 'xw-c-ok' : 'xw-c-no'}">${_esc(r.text)}: ` +
      `${_esc(_xwCondVal(r))} ${r.ok ? '✓' : r.why ? '?' : '✗'}</span>`).join(' · ');
  }

  function _xwCondSubjects() {
    let dl = document.getElementById('xwCondSubjects');
    if (!dl) { dl = document.createElement('datalist'); dl.id = 'xwCondSubjects'; document.body.appendChild(dl); }
    const set = new Set(['VIX', 'SPY', 'QQQ']);
    (watchlistDataCache || []).forEach(r => r && r.ticker && set.add(String(r.ticker).toUpperCase()));
    dl.innerHTML = [...set].map(t => `<option value="${_esc(t)}">`).join('');
  }

  function _xwCondFieldOpts() {
    return '<option value="price">Price</option>' +
      '<optgroup label="Cloud">' + XW_CLOUDS.map(([k, l]) => `<option value="cloud:${k}">${l} cloud</option>`).join('') + '</optgroup>' +
      '<optgroup label="Level">' + Object.keys(XW_LV_SHORT).map(id =>
        `<option value="level:${id}">${_esc(XW_LEVELS[id] ? XW_LEVELS[id][0] : XW_LV_SHORT[id])}</option>`).join('') +
        '<option value="level:round">Round number…</option></optgroup>' +
      '<option value="atr_used_pct">ATR used %</option><option value="time_et">Time (ET)</option>';
  }

  function _xwCondRowHtml(c) {
    c = c || {};
    return '<div class="xw-cond" data-xw-cond>' +
      `<input type="text" class="xw-in xw-c-subj" list="xwCondSubjects" maxlength="10" value="${_esc(c.subject || 'SPY')}" ` +
        'placeholder="SPY" autocomplete="off" spellcheck="false" aria-label="Subject">' +
      `<select class="xw-c-field" aria-label="Field">${_xwCondFieldOpts()}</select>` +
      '<select class="xw-c-op" aria-label="Operator"></select>' +
      '<input type="text" class="xw-in xw-c-v1" inputmode="decimal" aria-label="Value">' +
      '<span class="xw-c-and">–</span><input type="text" class="xw-in xw-c-v2" inputmode="decimal" aria-label="Second value">' +
      '<button type="button" class="xw-del" data-xw-cdel title="Remove condition">✕</button>' +
      '<div class="xw-c-err"></div></div>';
  }

  function _xwCondEditorHtml(px) {
    return `<div class="xw-conds" id="${px}Conds"></div>` +
      `<button type="button" class="xw-addc" data-xw-addc="${px}">+ Add condition</button>`;
  }

  function _xwCondKind(field) {
    if (field.startsWith('cloud:')) return 'band';
    if (field.startsWith('level:')) return field === 'level:round' ? 'round' : 'level';
    return 'num';
  }

  // Ops / value inputs follow the field; VIX allows price (and time) only.
  function _xwCondSync(row) {
    const subj = row.querySelector('.xw-c-subj'), fSel = row.querySelector('.xw-c-field'),
          oSel = row.querySelector('.xw-c-op'), v1 = row.querySelector('.xw-c-v1'),
          v2 = row.querySelector('.xw-c-v2'), and = row.querySelector('.xw-c-and');
    const vix = subj.value.trim().toUpperCase() === 'VIX';
    fSel.querySelectorAll('option').forEach(o => { o.disabled = vix && !['price', 'time_et'].includes(o.value); });
    if (fSel.selectedOptions[0]?.disabled) fSel.value = 'price';
    const kind = _xwCondKind(fSel.value);
    const ops = kind === 'num' ? ['<', '>', 'between'] : kind === 'band' ? ['above', 'below', 'inside'] : ['above', 'below'];
    const cur = oSel.value;
    if ([...oSel.options].map(o => o.value).join() !== ops.join()) {
      oSel.innerHTML = ops.map(o => `<option value="${o}">${o}</option>`).join('');
      if (ops.includes(cur)) oSel.value = cur;
    }
    subj.hidden = fSel.value === 'time_et';                 // time ignores the subject
    const between = kind === 'num' && oSel.value === 'between';
    v1.hidden = kind === 'level' || kind === 'band';
    v1.placeholder = kind === 'round' ? 'round $' : (XW_NUM_FIELDS[fSel.value] || [])[1] || '';
    v1.inputMode = fSel.value === 'time_et' ? 'text' : 'decimal';
    v2.hidden = and.hidden = !between;
    v2.placeholder = fSel.value === 'time_et' ? '11:00' : fSel.value === 'atr_used_pct' ? '90' : '';
  }

  // One row → {cond} or {err}. Same rules as the server (which re-validates: 422).
  function _xwCondRead(row) {
    const subject = row.querySelector('.xw-c-subj').value.trim().toUpperCase();
    let field = row.querySelector('.xw-c-field').value;
    const op = row.querySelector('.xw-c-op').value;
    const r1 = row.querySelector('.xw-c-v1').value.trim(), r2 = row.querySelector('.xw-c-v2').value.trim();
    const kind = _xwCondKind(field);
    if (field !== 'time_et' && !/^[A-Z][A-Z0-9.]{0,9}$/.test(subject)) return { err: 'Enter a ticker or VIX.' };
    if (subject === 'VIX' && !['price', 'time_et'].includes(field)) return { err: 'VIX: price only.' };
    if (kind === 'band' || kind === 'level') return { cond: { subject, field, op } };
    if (kind === 'round') {
      const v = parseFloat(r1);
      if (!(v > 0)) return { err: 'Enter the round-number price.' };
      return { cond: { subject, field: 'level:round_' + String(+v.toFixed(2)), op } };
    }
    const isT = field === 'time_et';
    const conv = x => {
      if (isT) { const m = /^(\d{1,2}):(\d{2})$/.exec(x); return m && +m[1] < 24 && +m[2] < 60 ? m[1].padStart(2, '0') + ':' + m[2] : null; }
      const v = x === '' ? NaN : Number(x); return isFinite(v) ? v : null;
    };
    const key = x => (isT ? +x.slice(0, 2) * 60 + +x.slice(3) : x);
    const a = conv(r1);
    if (a == null) return { err: isT ? 'Time as HH:MM (ET).' : 'Enter a number.' };
    if (field === 'price' && !(a > 0)) return { err: 'Price must be above 0.' };
    if (op !== 'between') return { cond: { subject: isT ? '' : subject, field, op, value: a } };
    const b = conv(r2);
    if (b == null) return { err: isT ? 'Second time as HH:MM.' : 'Enter the second number.' };
    if (key(a) >= key(b)) return { err: 'First value must be below the second.' };
    return { cond: { subject: isT ? '' : subject, field, op, values: [a, b] } };
  }

  function _xwCondCheck(row, show) {
    const r = _xwCondRead(row);
    const bad = !!r.err && show;
    row.classList.toggle('xw-c-bad', bad);
    row.querySelector('.xw-c-err').textContent = bad ? r.err : '';
    return r;
  }

  // All rows of an editor → {conds} or {err} (first bad row flagged inline).
  function _xwCondCollect(px) {
    const rows = [...document.querySelectorAll(`#${px}Conds [data-xw-cond]`)];
    const conds = [];
    for (const row of rows) {
      const r = _xwCondCheck(row, true);
      if (r.err) return { err: `Condition ${rows.indexOf(row) + 1}: ${r.err}` };
      conds.push(r.cond);
    }
    return { conds };
  }

  function _xwCondReset(px) {
    const box = document.getElementById(px + 'Conds');
    if (box) box.innerHTML = '';
    _xwCondSyncAdd(px);
  }

  function _xwCondSyncAdd(px) {
    const n = document.querySelectorAll(`#${px}Conds [data-xw-cond]`).length;
    const b = document.querySelector(`[data-xw-addc="${px}"]`);
    if (b) { b.hidden = n >= XW_COND_MAX; b.textContent = n ? '+ Add condition (AND)' : '+ Add condition'; }
  }

  // Delegated handlers on the form / popover root.
  function _xwCondBind(root, px) {
    root.addEventListener('click', e => {
      if (e.target.closest(`[data-xw-addc="${px}"]`)) {
        const box = root.querySelector('#' + px + 'Conds');
        if (!box || box.querySelectorAll('[data-xw-cond]').length >= XW_COND_MAX) return;
        _xwCondSubjects();
        box.insertAdjacentHTML('beforeend', _xwCondRowHtml());
        const row = box.lastElementChild;
        _xwCondSync(row);
        _xwCondSyncAdd(px);
        if (root.classList.contains('xw-pop')) {            // keep the popover on screen
          const r = root.getBoundingClientRect();
          if (r.bottom > window.innerHeight - 8) root.style.top = Math.max(8, window.innerHeight - 8 - r.height) + 'px';
        }
        row.querySelector('.xw-c-subj').focus();
        return;
      }
      const del = e.target.closest('[data-xw-cdel]');
      if (del && root.contains(del)) { del.closest('[data-xw-cond]')?.remove(); _xwCondSyncAdd(px); }
    });
    const onEdit = e => {
      const row = e.target.closest('[data-xw-cond]');
      if (!row) return;
      if (e.target.classList.contains('xw-c-subj')) e.target.value = e.target.value.toUpperCase();
      _xwCondSync(row);
      // flag only once the member has typed a value (or the field needs none)
      const typed = row.querySelector('.xw-c-v1').value !== '' || row.querySelector('.xw-c-v1').hidden;
      _xwCondCheck(row, typed);
    };
    root.addEventListener('input', onEdit);
    root.addEventListener('change', onEdit);
  }

  // Popover for one target — a ladder level (levelId) or a chart price (price).
  // anchor: a DOMRect-like {left, right, top, bottom}.
  function _xwOpenPopAt({ ticker, levelId, price, defDir, anchor }) {
    _xwClosePop();
    if (!ticker || (levelId && !XW_LEVELS[levelId]) || (!levelId && !(price > 0))) return;
    const band = !!(levelId && XW_LEVELS[levelId][1]);
    const title = levelId ? XW_LEVELS[levelId][0] : '$' + _lvF2(price);
    const mine = xwWatches.filter(w => w.status === 'active' && w.ticker === ticker &&
      (levelId ? w.level_id === levelId : w.target_kind === 'price' && Math.abs(w.price - price) < 0.005));
    const pop = document.createElement('div');
    pop.id = 'xwPop';
    pop.className = 'xw-pop';
    pop.setAttribute('role', 'dialog');
    pop.innerHTML =
      `<div class="xw-pop-h">Watch <b>${_esc(ticker)}</b> · ${_esc(title)}</div>` +
      (mine.length ? '<div class="xw-pop-mine">' + mine.map(w =>
        `<div class="xw-pop-m"><span>${_xwArrow(w.direction)} ` +
        `${w.rule === 'close_10m' ? '10m close' : 'live'} · ${w.repeat}${w.expires_at ? '' : ' · GTC'}</span>` +
        `<button type="button" class="xw-del" data-xw-popdel="${w.id}" title="Delete">✕</button></div>` +
        (w.conditions && w.conditions.length ? `<div class="xw-w-cond">${_esc(_xwCondLine(w.conditions))}</div>` : '')).join('') + '</div>' : '') +
      '<div class="xw-pop-r"><span class="xw-pop-l">Crosses</span><span class="xw-seg">' +
        _xwDirSeg(defDir, band) + '</span></div>' +
      _xwCondEditorHtml('xwp') +
      _xwOptsHtml('xwp') +
      '<div class="xw-pop-err" id="xwErr" hidden></div>' +
      '<div class="xw-pop-act"><span class="xw-sub">Alert only — no order</span>' +
        '<button type="button" class="xw-btn" data-xw-cancel>Cancel</button>' +
        '<button type="button" class="xw-btn xw-btn-pri" data-xw-create>Create</button></div>';
    document.body.appendChild(pop);
    _xwCondBind(pop, 'xwp');
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    pop.style.left = Math.max(8, Math.min(window.innerWidth - pw - 8, anchor.right - pw)) + 'px';
    pop.style.top  = (anchor.bottom + ph + 8 < window.innerHeight ? anchor.bottom + 4
                                                                  : Math.max(8, anchor.top - ph - 4)) + 'px';
    pop.addEventListener('click', async e => {
      const d = e.target.closest('[data-xw-dir]');
      if (d) {
        pop.querySelectorAll('[data-xw-dir]').forEach(b => b.classList.toggle('active', b === d));
        return;
      }
      if (e.target.closest('[data-xw-cancel]')) { _xwClosePop(); return; }
      const del = e.target.closest('[data-xw-popdel]');
      if (del) {
        del.disabled = true;
        try { await _apiDelete('/api/watches/' + del.dataset.xwPopdel); _xwClosePop(); }
        catch (err) { _xwPopErr(err.message || 'Delete failed'); del.disabled = false; }
        xwLoadWatches();
        return;
      }
      const c = e.target.closest('[data-xw-create]');
      if (!c) return;
      const cc = _xwCondCollect('xwp');
      if (cc.err) { _xwPopErr(cc.err); return; }
      c.disabled = true;
      const dir = pop.querySelector('[data-xw-dir].active')?.dataset.xwDir || defDir;
      try {
        await apiPost('/api/watches', { ticker, direction: dir, ..._xwReadOpts('xwp'),
                                        ...(cc.conds.length ? { conditions: cc.conds } : {}),
                                        ...(levelId ? { level_id: levelId } : { price }) });
        _xwClosePop();
        xwLoadWatches();
      } catch (err) {
        _xwPopErr(err.message || 'Could not create watch');
        c.disabled = false;
      }
    });
  }

  function _xwOpenPop(btn) {          // 🔔 on a ladder row
    const st = btn.dataset.xwState;
    _xwOpenPopAt({ ticker: sigvLevelsTicker, levelId: btn.dataset.xwBell,
                   defDir: st === 'above' ? 'below' : 'above', anchor: btn.getBoundingClientRect() });
  }

  // Chart right-click (js/chart.js deps.onWatchAt): a price watch at the clicked price.
  function xwOnChartWatchAt(ticker, price, x, y, lastPx) {
    if (!xwEnabled) return;
    const defDir = lastPx != null && price < lastPx ? 'below' : 'above';
    _xwOpenPopAt({ ticker, price, defDir, anchor: { left: x, right: x + 140, top: y, bottom: y } });
  }

  function _xwPopErr(msg) {
    const el = document.getElementById('xwErr');
    if (el) { el.textContent = msg; el.hidden = false; }
  }

  // ── My-watches form (Crossings view aside) ──
  // Built once; the list below it re-renders without touching the form's inputs.
  let xwfKind = 'price', xwfDirTouched = false, xwfLevels = null, xwfLevelsSeq = 0;

  function _xwFormHtml() {
    const lvOpts = Object.entries(XW_LEVELS).map(([id, [lbl]]) =>
      `<option value="${id}">${_esc(lbl)}</option>`).join('');
    return '<div class="xw-w-head">New watch</div>' +
      '<div class="xw-pop-r"><span class="xw-pop-l">Ticker</span>' +
        '<input type="text" id="xwfTicker" class="xw-in" maxlength="10" placeholder="AAPL" autocomplete="off" spellcheck="false">' +
        '<span class="xw-sub" id="xwfLast"></span></div>' +
      '<div class="xw-pop-r"><span class="xw-pop-l">Target</span><span class="xw-seg" id="xwfKind">' +
        '<button type="button" class="univ-fchip active" data-xwf-kind="price">Price</button>' +
        '<button type="button" class="univ-fchip" data-xwf-kind="level">Level</button></span></div>' +
      '<div class="xw-pop-r" id="xwfPriceRow"><span class="xw-pop-l">Price</span>' +
        '<input type="number" id="xwfPrice" class="xw-in" step="0.01" min="0" placeholder="0.00"></div>' +
      '<div class="xw-pop-r" id="xwfLevelRow" hidden><span class="xw-pop-l">Level</span>' +
        `<select id="xwfLevel">${lvOpts}</select></div>` +
      '<div class="xw-pop-r"><span class="xw-pop-l">Crosses</span><span class="xw-seg" id="xwfDir">' +
        _xwDirSeg('above', false) + '</span></div>' +
      _xwCondEditorHtml('xwf') +
      _xwOptsHtml('xwf') +
      '<div class="xw-pop-err" id="xwfErr" hidden></div>' +
      '<div class="xw-pop-act"><span class="xw-sub">Monitored tickers only · alert only</span>' +
        '<button type="button" class="xw-btn xw-btn-pri" id="xwfCreate">Create</button></div>';
  }

  function _xwfBand() {
    return xwfKind === 'level' && !!(XW_LEVELS[document.getElementById('xwfLevel').value] || [])[1];
  }

  function _xwfSyncDir() {
    const seg = document.getElementById('xwfDir');
    if (!seg) return;
    const cur = seg.querySelector('[data-xw-dir].active')?.dataset.xwDir || 'above';
    const band = _xwfBand();
    const next = band && cur === 'either' ? 'above' : cur;
    seg.innerHTML = _xwDirSeg(next, band);
  }

  function _xwfSetKind(k) {
    xwfKind = k === 'level' ? 'level' : 'price';
    document.querySelectorAll('#xwfKind [data-xwf-kind]').forEach(b =>
      b.classList.toggle('active', b.dataset.xwfKind === xwfKind));
    document.getElementById('xwfPriceRow').hidden = xwfKind !== 'price';
    document.getElementById('xwfLevelRow').hidden = xwfKind !== 'level';
    _xwfSyncDir();
  }

  // Current price + level values for the typed ticker, from /api/levels (display aid;
  // the server validates the ticker against the monitored universe on create).
  async function _xwfLoadLevels() {
    const t = (document.getElementById('xwfTicker').value || '').trim().toUpperCase();
    const seq = ++xwfLevelsSeq;
    const last = document.getElementById('xwfLast');
    const sel = document.getElementById('xwfLevel');
    xwfLevels = null;
    if (last) last.textContent = '';
    sel.querySelectorAll('option').forEach(o => { o.textContent = XW_LEVELS[o.value][0]; o.disabled = false; });
    if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(t)) return;
    let d;
    try { d = await apiFetch('/api/levels?ticker=' + encodeURIComponent(t)); }
    catch (_) { return; }
    if (seq !== xwfLevelsSeq || !d || !Array.isArray(d.levels)) return;
    xwfLevels = d;
    if (last && _sigvNum(d.price) != null) last.textContent = 'last ' + _lvF2(d.price);
    const byId = {};
    d.levels.forEach(l => { if (l && l.id) byId[l.id] = l; });
    sel.querySelectorAll('option').forEach(o => {
      const l = byId[o.value], [lbl, band] = XW_LEVELS[o.value];
      if (!l) { o.textContent = lbl + ' · n/a'; o.disabled = true; return; }
      o.textContent = lbl + ' · ' + (band ? `${_lvF2(l.low)}–${_lvF2(l.high)}` : _lvF2(l.price));
    });
    if (sel.selectedOptions[0]?.disabled) {
      const first = [...sel.options].find(o => !o.disabled);
      if (first) sel.value = first.value;
    }
    _xwfAutoDir();
  }

  // Default direction from where price is vs the target, until the member picks one.
  function _xwfAutoDir() {
    if (xwfDirTouched || !xwfLevels) return;
    const px = _sigvNum(xwfLevels.price);
    if (px == null) return;
    let tgt = null;
    if (xwfKind === 'price') tgt = parseFloat(document.getElementById('xwfPrice').value);
    else {
      const l = xwfLevels.levels.find(x => x && x.id === document.getElementById('xwfLevel').value);
      if (l) tgt = _lvIsBand(l) ? (px > _sigvNum(l.high) ? _sigvNum(l.low) : _sigvNum(l.high)) : _sigvNum(l.price);
    }
    if (!(tgt > 0)) return;
    const dir = tgt < px ? 'below' : 'above';
    document.querySelectorAll('#xwfDir [data-xw-dir]').forEach(b => b.classList.toggle('active', b.dataset.xwDir === dir));
  }

  function _xwfErr(msg) {
    const el = document.getElementById('xwfErr');
    if (el) { el.textContent = msg || ''; el.hidden = !msg; }
  }

  async function _xwfCreate() {
    _xwfErr('');
    const ticker = (document.getElementById('xwfTicker').value || '').trim().toUpperCase();
    if (!ticker) { _xwfErr('Enter a ticker.'); return; }
    const body = { ticker, direction: document.querySelector('#xwfDir [data-xw-dir].active')?.dataset.xwDir || 'above',
                   ..._xwReadOpts('xwf') };
    if (xwfKind === 'price') {
      const p = parseFloat(document.getElementById('xwfPrice').value);
      if (!(p > 0)) { _xwfErr('Enter a price above 0.'); return; }
      body.price = Math.round(p * 100) / 100;
    } else {
      body.level_id = document.getElementById('xwfLevel').value;
    }
    const cc = _xwCondCollect('xwf');
    if (cc.err) { _xwfErr(cc.err); return; }
    if (cc.conds.length) body.conditions = cc.conds;
    const btn = document.getElementById('xwfCreate');
    btn.disabled = true;
    try {
      await apiPost('/api/watches', body);
      document.getElementById('xwfPrice').value = '';
      document.getElementById('xwfNote').value = '';
      _xwCondReset('xwf');
      xwfDirTouched = false;
      xwLoadWatches();
    } catch (err) {
      _xwfErr(err.message || 'Could not create watch');
    } finally {
      btn.disabled = false;
    }
  }

  function _xwBindForm(root) {
    let tTimer = null;
    root.addEventListener('click', e => {
      const k = e.target.closest('[data-xwf-kind]');
      if (k) { _xwfSetKind(k.dataset.xwfKind); _xwfAutoDir(); return; }
      const d = e.target.closest('#xwfDir [data-xw-dir]');
      if (d) {
        xwfDirTouched = true;
        root.querySelectorAll('#xwfDir [data-xw-dir]').forEach(b => b.classList.toggle('active', b === d));
        return;
      }
      if (e.target.closest('#xwfCreate')) _xwfCreate();
    });
    _xwCondBind(root, 'xwf');
    root.querySelector('#xwfTicker').addEventListener('input', e => {
      e.target.value = e.target.value.toUpperCase();
      xwfDirTouched = false;
      clearTimeout(tTimer);
      tTimer = setTimeout(_xwfLoadLevels, 400);
    });
    root.querySelector('#xwfPrice').addEventListener('input', _xwfAutoDir);
    root.querySelector('#xwfLevel').addEventListener('change', () => { _xwfSyncDir(); _xwfAutoDir(); });
    root.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); _xwfCreate(); }
    });
  }

  // Prefill the ticker from the Signals drawer's ticker when the form is empty.
  function _xwfPrefill() {
    const inp = document.getElementById('xwfTicker');
    const t = (signalsMode && sigvLevelsTicker) || focusedTicker || sigvLevelsTicker;
    if (inp && !inp.value && t) { inp.value = String(t).toUpperCase(); _xwfLoadLevels(); }
  }

  document.addEventListener('click', e => {
    const bell = e.target.closest('[data-xw-bell]');
    if (bell) { e.preventDefault(); e.stopPropagation(); _xwOpenPop(bell); return; }
    const pop = document.getElementById('xwPop');
    if (pop && !pop.contains(e.target)) _xwClosePop();
  }, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (document.getElementById('xwPop')) _xwClosePop();
    else if (xwPanelOpen) xwClosePanel();
  });
  window.addEventListener('resize', () => { if (xwPanelOpen) _xwPlacePanel(); });

  // ── toast ──
  function _xwToast(ev) {
    let box = document.getElementById('xwToasts');
    if (!box) {
      box = document.createElement('div');
      box.id = 'xwToasts';
      box.className = 'xw-toasts';
      box.setAttribute('aria-live', 'assertive');
      document.body.appendChild(box);
    }
    const up = ev.direction === 'above';
    const t = document.createElement('div');
    t.className = 'xw-toast';
    t.innerHTML = `<div class="xw-toast-h">🔔 ${_esc(ev.ticker)} <span class="xw-dir ${up ? 'up' : 'dn'}">${up ? '▲ crossed above' : '▼ crossed below'}</span></div>` +
      `<div>${_esc(ev.label || '')} · level ${_lvF2(ev.level_value)} · px ${_lvF2(ev.price)}</div>` +
      (ev.held_ts ? `<div class="xw-w-held">⏸ ${_esc(_xwHoldNote(ev.held_ts, ev.ts))}</div>` : '') +
      (ev.conditions && ev.conditions.length ? `<div class="xw-w-cond">${_xwCondResults(ev.conditions)}</div>` : '') +
      `<div class="xw-sub">${_xwFmtTime(ev.ts)} ET · ${ev.rule === 'close_10m' ? '10m close' : 'live'}${ev.note ? ' · ' + _esc(ev.note) : ''}</div>`;
    t.title = 'Open watches';
    t.addEventListener('click', () => { t.remove(); xwOpenPanel('watches'); });
    box.appendChild(t);
    setTimeout(() => t.remove(), 15000);
  }

  async function loadSignalsToday() {
    if (!authToken || !signalsMode || document.hidden || signalsInFlight) return;
    signalsInFlight = true;
    try {
      const data = await apiFetch('/api/signals/today');
      if (!data || !Array.isArray(data.signals)) {
        console.warn('[signals] unexpected /api/signals/today payload', data);
        signalsFetchErr = true;
      } else {
        signalsTodayCache = data;
        signalsFetchErr   = false;
      }
    } catch (e) {
      signalsFetchErr = true;
      if (e.status !== 403) console.warn('[signals] /api/signals/today failed:', e.message || e);
    } finally {
      signalsInFlight = false;
    }
    if (!signalsMode) return;
    if (signalsTodayCache) {
      _renderSignals(signalsTodayCache);
    } else {
      const tw = document.getElementById('sigvTableWrap');
      if (tw) tw.innerHTML = '<div class="dash-placeholder">Could not load today\'s signals</div>';
      _renderSignalsFreshness(null);
      _renderSignalsForming();
    }
  }

  // ── render ──
  function _renderSignals(env) {
    _renderSignalsCounts(env);
    _renderSignalsFreshness(env);
    _renderSignalsForming();
    _renderSignalsTable(env);
    _renderSignalsDrawer();
  }

  function _renderSignalsCounts(env) {
    const c = env.counts || {};
    const set = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.textContent = _sigvNum(v) == null ? '—' : String(_sigvNum(v));
    };
    set('sigvCntAll', c.all); set('sigvCntLive', c.live);
    const fb = _sigvIsFallback(env);
    const sess = document.getElementById('sigvSession');
    if (sess) {
      sess.hidden = !fb;
      sess.textContent = fb ? `Last session · ${_sigvSessionLbl(env.session_date)}` : '';
    }
    const allLbl = document.getElementById('sigvCntAllLbl');
    if (allLbl) allLbl.textContent = fb ? 'fired' : 'fired today';
    set('sigvCntTp1', c.tp1); set('sigvCntClosed', c.closed);
    const byTier = {};
    (env.signals || []).forEach(r => { const t = _sigvTier(r); byTier[t] = (byTier[t] || 0) + 1; });
    document.querySelectorAll('#signalsWrap [data-tier-count]').forEach(el => {
      el.textContent = String(byTier[el.dataset.tierCount] || 0);
    });
    const lowChip = document.querySelector('#signalsWrap .sigv-chip[data-fgroup="tier"][data-val="LOW"]');
    if (lowChip) lowChip.hidden = !byTier.LOW;
  }

  function _renderSignalsFreshness(env) {
    const el    = document.getElementById('sigvFreshness');
    const stale = document.getElementById('sigvStale');
    const isStale = !!(env && env.stale);
    if (stale) stale.hidden = !isStale;
    if (!el) return;
    const gen = env ? _sigvNum(env.generated_at) : null;
    let txt = gen != null ? `as of ${_fmtClockET(gen)} ET` : 'no data';
    if (signalsFetchErr) txt += ' · update failed';
    el.textContent = txt;
    el.classList.toggle('stale', isStale || signalsFetchErr);
  }

  // Forming strip: today's watchlist names that have not fired yet, nearest to
  // trigger first. Distance = |trigger − price| / daily ATR, directional, the same
  // inputs the cockpit's reach pill uses. Watchlist rows carry no setup type.
  function _renderSignalsForming() {
    const el = document.getElementById('sigvForming');
    if (!el) return;
    const rows = Array.isArray(watchlistDataCache) ? watchlistDataCache : [];
    if (!rows.length) {
      el.innerHTML = '<div class="sigv-forming-empty">Forming: watchlist board posts at 9:50 ET</div>';
      return;
    }
    // A prior session's fires say nothing about which of today's names have fired.
    const firedToday = signalsTodayCache && !_sigvIsFallback(signalsTodayCache);
    const fired = new Set(((firedToday && signalsTodayCache.signals) || []).map(r => r.ticker));
    const univMap = _sigvUniverseMap();
    const cands = rows
      .filter(r => r && r.ticker && !fired.has(r.ticker)
                   && (r.arm_state === 'armed' || r.arm_state === 'at_risk'))
      .map(r => {
        const isShort = _isShortSetup(r.direction);
        const trig = _sigvNum(r.trigger), px = _sigvNum(r.current_price), atr = _sigvNum(r.daily_atr);
        let dist = null;
        if (trig > 0 && px > 0 && atr > 0) dist = Math.max(0, (isShort ? px - trig : trig - px) / atr);
        return { r, isShort, trig, dist };
      })
      .sort((a, b) => (a.dist == null) - (b.dist == null) || (a.dist || 0) - (b.dist || 0))
      .slice(0, SIGV_FORMING_N);
    if (!cands.length) {
      el.innerHTML = '<div class="sigv-forming-empty">Forming: every armed watchlist name has fired or is no longer armed</div>';
      return;
    }
    el.innerHTML = '<span class="sigv-forming-label">Forming</span>' + cands.map(c => {
      const r = c.r;
      const zone = r.arm_state === 'at_risk' ? 'at risk' : 'armed';
      let prox = '<div class="sigv-prox-na">distance n/a</div>';
      if (c.dist != null) {
        // 0 ATR away = full bar; 1 ATR or more = empty.
        const fill = Math.max(0, Math.min(100, (1 - c.dist) * 100));
        prox =
          `<div class="sigv-prox"><div class="sigv-prox-fill ${c.isShort ? 'bear' : 'bull'}" style="width:${fill.toFixed(0)}%"></div></div>` +
          `<div class="sigv-prox-txt">${c.dist < 0.005 ? 'at trigger' : c.dist.toFixed(2) + ' ATR'} · trig ${_esc(fmtPrice(c.trig))}</div>`;
      }
      return `<button type="button" class="sigv-form-card" data-ticker="${_esc(r.ticker)}" title="Open ${_esc(r.ticker)} in Cockpit">` +
        `<div class="sigv-form-top"><span class="sigv-form-tk">${_esc(r.ticker)}</span>` +
        `<span class="sigv-dir ${c.isShort ? 'put' : 'call'}">${c.isShort ? '▼ P' : '▲ C'}</span>` +
        `${_sigvCloudGlyph(r.ticker, univMap)}` +
        `<span class="sigv-form-zone">${zone}</span></div>` +
        prox + '</button>';
    }).join('');
  }

  function _sigvFiltered(env) {
    const f = signalsFilters;
    const base = (env.signals || []).filter(r => {
      if (f.status === 'live'   && r.status !== 'LIVE') return false;
      if (f.status === 'tp1'    && r.status !== 'TP1')  return false;
      if (f.status === 'closed' && !r.closed)           return false;
      const t = _sigvTier(r);
      // Tiers with no chip (unknown/missing tier) have nothing to hide them, so they
      // always show.
      if (SIGV_TIERS.includes(t) && !f.tiers[t]) return false;
      return true;
    });
    // Side (Long / Short), min price (underlying at fire) and setup types: SignalRead.filterRows.
    if (SR_) return SR_.filterRows(base, f, { px: r => r.fire_px });
    return base.filter(r => f.dir === 'both' || (f.dir === 'puts') === _sigvIsPut(r.direction));
  }

  // Setup-type chips: every mapped type plus any other value present today; labels are
  // the readable base names (no Long / Short), the hover gives the internal value.
  function _sigvRenderSetupChips(env) {
    const host = document.getElementById('sigvSetupChips');
    if (!host || !SR_) return;
    const counts = {};
    (env.signals || []).forEach(r => { const k = SR_.setupKey(r.setup_type); counts[k] = (counts[k] || 0) + 1; });
    const keys = [...Object.keys(SR_.SETUP_NAMES), '(none)'];
    Object.keys(counts).forEach(k => { if (!keys.includes(k)) keys.push(k); });
    Object.keys(signalsFilters.setups).forEach(k => { if (!keys.includes(k)) keys.push(k); });
    const sel = signalsFilters.setups;
    const anySel = Object.keys(sel).some(k => sel[k]);
    let h = '<span class="univ-flabel" title="Setup types to show (several allowed). None selected = all.">Setup</span>' +
      `<button type="button" class="univ-fchip sigv-setchip${anySel ? '' : ' active'}" data-setup="*" ` +
      `aria-pressed="${anySel ? 'false' : 'true'}" title="Show every setup type">Any</button>`;
    keys.forEach(k => {
      const nm = SR_.setupName(k === '(none)' ? '' : k, '');
      const on = !!sel[k];
      h += `<button type="button" class="univ-fchip sigv-setchip${on ? ' active' : ''}${counts[k] ? '' : ' sigv-setchip-zero'}" ` +
        `data-setup="${_esc(k)}" aria-pressed="${on}" title="${_esc(nm.tip)}">${_esc(nm.base)} ` +
        `<span class="sigv-chip-n">${counts[k] || 0}</span></button>`;
    });
    host.innerHTML = h;
  }

  // Rows the status chip alone selects (the base "Y" of the hidden-by-filters notice).
  function _sigvStatusRows(env) {
    const st = signalsFilters.status;
    return (env.signals || []).filter(r =>
      st === 'live' ? r.status === 'LIVE' : st === 'tp1' ? r.status === 'TP1' : st === 'closed' ? !!r.closed : true);
  }

  // "Showing X of Y · N hidden by filters · Reset filters" above the table, and the active
  // status count in the toolbar shows "X of Y" so it matches the table. Chip counts stay the API's.
  function _sigvRenderNotice(total, shown) {
    const el = document.getElementById('sigvNotice');
    const n  = SR_ ? SR_.filterNotice(total, shown) : null;
    if (el) {
      el.hidden = !n;
      el.innerHTML = n
        ? `<span>${_esc(n.text)}</span> · <button type="button" class="sigv-reset" data-reset-filters>Reset filters</button>`
        : '';
    }
    const ids = { all: 'sigvCntAll', live: 'sigvCntLive', tp1: 'sigvCntTp1', closed: 'sigvCntClosed' };
    const c = (signalsTodayCache && signalsTodayCache.counts) || {};
    Object.keys(ids).forEach(k => {
      const cEl = document.getElementById(ids[k]);
      if (!cEl) return;
      const api = _sigvNum(c[k]);
      cEl.textContent = (n && k === signalsFilters.status) ? `${n.shown} of ${n.total}`
                      : api == null ? '—' : String(api);
    });
  }

  // Scroll to + briefly highlight the row of fire `key` (a _sigvKey / signal_id). In grouped
  // view a folded fire's group is opened first; a fire hidden by filters says so.
  function _sigvGoto(key) {
    const wrap = document.getElementById('sigvTableWrap');
    if (!wrap || key == null) return;
    const find = () => Array.from(wrap.querySelectorAll('.sigv-row[data-key]')).find(b => b.dataset.key === String(key));
    let el = find();
    if (!el && signalsGroupByTicker && signalsTodayCache) {
      const t = (signalsTodayCache.signals || []).find(x => _sigvKey(x) === String(key));
      if (t && t.ticker && !signalsExpanded.has(t.ticker)) {
        signalsExpanded.add(t.ticker);
        _renderSignalsTable(signalsTodayCache);
        el = find();
      }
    }
    if (!el) {
      const note = document.getElementById('sigvNotice');
      if (note) {
        note.hidden = false;
        note.innerHTML = '<span>That fire is hidden by the current filters</span> · ' +
          '<button type="button" class="sigv-reset" data-reset-filters>Reset filters</button>';
      }
      return;
    }
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    el.classList.remove('sigv-flash');
    void el.offsetWidth;          // restart the animation on a repeat jump
    el.classList.add('sigv-flash');
    el.focus({ preventScroll: true });
  }

  function _renderSignalsTable(env) {
    const wrap = document.getElementById('sigvTableWrap');
    if (!wrap) return;
    const all = env.signals || [];
    if (!all.length) {
      wrap.innerHTML = '<div class="dash-placeholder">No signals have fired today</div>';
      _sigvRenderNotice(0, 0);
      return;
    }
    // Fire number per ticker across the whole day (filters don't renumber).
    const fireNo = {};
    const byTickerAll = {};
    all.forEach(r => { (byTickerAll[r.ticker] = byTickerAll[r.ticker] || []).push(r); });
    Object.values(byTickerAll).forEach(list => {
      list.slice().sort((a, b) => (a.fire_time || 0) - (b.fire_time || 0))
          .forEach((r, i) => { fireNo[_sigvKey(r)] = i + 1; });
    });

    _sigvRenderSetupChips(env);
    const filtered = _sigvFiltered(env);
    // Honest filters: rows the status chip selects vs rows left after tier / side / min $ / setup.
    _sigvRenderNotice(_sigvStatusRows(env).length, filtered.length);
    const rows = SR_
      ? SR_.sortRows(filtered, signalsFilters.sort, {
          fresh: r => SR_.freshness(r.direction, r.fire_px, _srLivePx(r.ticker), _srAtr(r.ticker)),
          atr:   r => _srAtrUsedFrac(r.ticker),
        })
      : filtered.slice().sort((a, b) => (b.fire_time || 0) - (a.fire_time || 0));
    if (!rows.length) {
      wrap.innerHTML = '<div class="dash-placeholder">No signals match these filters</div>';
      return;
    }
    // Clock of a linked fire, for "re-fired 10:51".
    const clockOf = id => {
      const t = all.find(x => x.signal_id != null && String(x.signal_id) === id);
      return t && t.fire_time ? _fmtClockET(t.fire_time) : '';
    };
    const badgeHtml = r => {
      const b = SR_ ? SR_.fireBadge(r, clockOf) : null;
      if (!b) return '';
      const tip = b.kind === 'refire' ? 'Re-fire — click to jump to the earlier fire' : 'This ticker fired again later — click to jump to it';
      // A span, not a link/button: the row itself is a <button>. Delegated click → _sigvGoto.
      return `<span class="sigv-firebadge sigv-fb-${b.kind}" data-goto="${_esc(b.target)}" title="${_esc(tip)}">${_esc(b.text)}</span>`;
    };

    const univMap = _sigvUniverseMap();
    const rowHtml = (r, opts) => {
      const key    = _sigvKey(r);
      const isPut  = _sigvIsPut(r.direction);
      const sel    = key === signalsSelId;
      const snapAge = _sigvAgeMin(r.last_snapshot_ts);
      const best   = _sigvBest(r);
      const cls = 'sigv-row' + (r.closed ? ' sigv-closed' : '') + (sel ? ' sigv-sel' : '') +
                  (opts.child ? ' sigv-child' : '');
      // Ticker cell = fixed sub-columns (side | ticker + star + 10m dot | 6-cloud squares | ×N),
      // with the sector label and NEWS / EARNINGS badges on a reserved second line under the ticker.
      const tickerCell = opts.child
        ? `<span class="sigv-refire">↳ ${_esc(SR_ ? SR_.ordinal(r.fire_seq || fireNo[key] || 0) : (r.fire_seq || fireNo[key] || '?'))} fire</span>`
        : `<span class="sigv-dir ${isPut ? 'put' : 'call'}">${isPut ? '▼ P' : '▲ C'}</span>` +
          '<span class="sigv-tk-name">' +
          `<span class="sigv-tk">${_esc(r.ticker || '?')}</span>` +
          (r.prime_star ? '<span class="sig-star" title="PRIME star">★</span>' : '') +
          _sigvCloudGlyph(r.ticker, univMap) + '</span>' +
          `<span class="sigv-tk-sq">${_csPh(r.ticker)}</span>` +
          `<span class="sigv-tk-n">${opts.n > 1
            ? `<span class="sigv-multi" title="${opts.n} fires today — click to ${opts.open ? 'fold' : 'show'} the earlier ones">${opts.n} fires ${opts.open ? '▾' : '▸'}</span>`
            : ''}</span>` +
          // Flat view: the re-fire badge leads the second line (sector / news follow, ellipsised).
          `<span class="sigv-tk-ctx">${opts.flat ? badgeHtml(r) : ''}${_srCtxPh(r.ticker)}</span>`;
      const expandAttr = opts.n > 1 ? ` aria-expanded="${opts.open ? 'true' : 'false'}"` : '';
      return `<button type="button" class="${cls}" data-key="${_esc(key)}" data-ticker="${_esc(r.ticker || '')}"` +
             ` data-head="${opts.child ? 0 : 1}" data-n="${opts.n || 1}" aria-pressed="${sel ? 'true' : 'false'}"${expandAttr}>` +
        `<span class="sigv-c sigv-c-time">${r.fire_time ? _esc(_fmtClockET(r.fire_time)) : '—'}</span>` +
        `<span class="sigv-c sigv-c-tk">${tickerCell}</span>` +
        `<span class="sigv-c sigv-c-fresh">${_srFreshPh(r.ticker, r.direction, r.fire_px)}${_srTapePh(r.direction)}</span>` +
        `<span class="sigv-c sigv-c-setup">${_srSetupHtml(r.setup_type, r.direction, null, true)}</span>` +
        `<span class="sigv-c sigv-c-atru">${opts.child ? '' : _srAtruPh(r.ticker)}</span>` +
        `<span class="sigv-c sigv-r sigv-c-flow">${opts.child ? '' : _srFlowHtml(r.ticker)}</span>` +
        `<span class="sigv-c sigv-r sigv-c-spread">${opts.child ? '' : _srSpreadPh(r.ticker)}</span>` +
        `<span class="sigv-c sigv-c-tier">${_sigvTierBadge(r)}</span>` +
        `<span class="sigv-c sigv-c-contract">${_sigvContract(r)}</span>` +
        `<span class="sigv-c sigv-r sigv-c-ask">${_sigvAsk(r)}</span>` +
        `<span class="sigv-c sigv-r sigv-c-since"><span class="sigv-since-v ${_sigvPctCls(r.last_snapshot_pct).trim()}">${_sigvPct(r.last_snapshot_pct)}</span>` +
          (snapAge != null ? ` <span class="sigv-age" title="last 10-minute snapshot">${_sigvAgeTxt(snapAge)}</span>` : '') + '</span>' +
        `<span class="sigv-c sigv-r sigv-c-best"><span class="${_sigvPctCls(best).trim()}">${_sigvPct(best)}</span></span>` +
        `<span class="sigv-c sigv-c-status">${_sigvStatusBadge(r)}</span>` +
      '</button>';
    };

    const SIGV_HEAD_R = new Set(['flow', 'spread', 'ask', 'since', 'best']);   // numeric → right-aligned
    const head =
      '<div class="sigv-row sigv-head" aria-hidden="true">' +
        [['Fired', 'time'], ['Ticker', 'tk'], ['From trigger', 'fresh'], ['Setup', 'setup'],
         ['ATR used', 'atru', "Today's true range (gap to prior close counts) ÷ daily ATR (amber ≥ 75 %, red EXHAUSTED ≥ 100 %)"],
         ['Flow <7D', 'flow', '<7DTE options flow (Universe column): glyph + estimated net premium'],
         ['Spread', 'spread', '10m 5/12 cloud width ÷ price'],
         ['Tier', 'tier'], ['Contract', 'contract'], ['Ref ask', 'ask'], ['Since sig', 'since'], ['Best', 'best'], ['Status', 'status']]
          .map(([h, col, tip]) => `<span class="sigv-c sigv-c-${col}${SIGV_HEAD_R.has(col) ? ' sigv-r' : ''}"` +
            `${tip ? ` title="${_esc(tip)}"` : ''}>${_esc(h)}</span>`).join('') +
      '</div>';
    let body;
    if (signalsGroupByTicker && SR_) {
      // One row per ticker: the head is the group's LATEST fire (its time + status), groups
      // in the order of their first row (sort=time → newest fire first, as before).
      body = SR_.groupByTicker(rows).map(g => {
        const open = signalsExpanded.has(g.ticker);
        let h = rowHtml(g.head, { n: g.rows.length, open });
        if (open) g.rest.forEach(r => { h += rowHtml(r, { child: true }); });
        return h;
      }).join('');
    } else {
      // Flat (default): every fire is its own row in its own time slot.
      body = rows.map(r => rowHtml(r, { n: 1, flat: true })).join('');
    }

    // Full rebuild — keep scroll position and keyboard focus across the 60 s poll.
    const st = wrap.scrollTop, sl = wrap.scrollLeft;
    const focusKey = document.activeElement && wrap.contains(document.activeElement)
      ? document.activeElement.dataset.key : null;
    wrap.innerHTML = '<div class="sigv-table">' + head + body + '</div>';
    _paintReadability(wrap);
    _csLoadSoon();
    wrap.scrollTop = st; wrap.scrollLeft = sl;
    if (focusKey) {
      const el = Array.from(wrap.querySelectorAll('.sigv-row[data-key]')).find(b => b.dataset.key === focusKey);
      if (el) el.focus({ preventScroll: true });
    }
  }

  function _renderSignalsDrawer() {
    const el = document.getElementById('sigvDrawer');
    if (!el) return;
    const r = signalsSelId && signalsTodayCache
      ? (signalsTodayCache.signals || []).find(x => _sigvKey(x) === signalsSelId) : null;
    if (!r) {
      el.innerHTML = '<div class="dash-placeholder">Select a signal to see its details</div>';
      _sigvLevelsMount(null);
      return;
    }
    const isPut  = _sigvIsPut(r.direction);
    const snapAge = _sigvAgeMin(r.last_snapshot_ts);
    const best   = _sigvBest(r);
    const lines  = Array.isArray(r.setup_lines) ? r.setup_lines.filter(x => x != null && x !== '') : [];
    // On a fallback session, the fire clock carries the session day.
    const sessLbl = _sigvIsFallback(signalsTodayCache) ? _sigvSessionLbl(signalsTodayCache.session_date) : '';
    const dayPfx  = sessLbl ? `${_esc(sessLbl)} ` : '';

    const chips = [];
    const wp = _sigvNum(r.win_probability);
    if (wp != null && wp > 0) chips.push(`Win prob ${Math.round(wp <= 1 ? wp * 100 : wp)}%`);
    if (r.atr_label) chips.push(`ATR ${_esc(r.atr_label)}`);
    let chipsHtml = chips.map(c => `<span class="sigv-chipx">${c}</span>`).join('');
    if (r.earnings_label) {
      const band = r.earnings_band === 'hard' ? 'hard' : 'soft';
      chipsHtml += `<span class="sigv-chipx earn-${band}">${_esc(r.earnings_label)}</span>`;
    }

    const life = [];
    if (r.fire_time) life.push(`Fired ${dayPfx}${_esc(_fmtClockET(r.fire_time))} ET`);
    const tp1Ts = _sigvNum(r.tp1_hit_ts);
    if (tp1Ts) life.push(`TP1 hit ${_esc(_fmtClockET(tp1Ts))} ET`);
    else if (r.status === 'TP1' || r.status === 'TP2') life.push('TP1 hit');
    // The signal's own outcome only (exit_label); a member's position exit never shows here.
    if (r.closed) life.push(`Closed — ${_esc(_sigvStatusLbl(r))}`);
    const all = signalsTodayCache.signals || [];
    const byId = id => all.find(x => x.signal_id != null && String(x.signal_id) === String(id));
    const linkTo = (id, txt) => {
      const t = byId(id);
      return t ? `<button type="button" class="sigv-goto-link" data-goto="${_esc(_sigvKey(t))}">` +
        `${_esc(txt)} ${t.fire_time ? _esc(_fmtClockET(t.fire_time)) : ''}</button>` : '';
    };
    if (r.fire_seq > 1 && r.prev_signal_id != null) {
      const l = linkTo(r.prev_signal_id, 'Earlier fire');
      if (l) life.push(`${_esc(SR_ ? SR_.ordinal(r.fire_seq) : r.fire_seq)} fire today · ${l}`);
    }
    if (r.next_signal_id != null) {
      const l = linkTo(r.next_signal_id, 'Re-fired');
      if (l) life.push(l);
    }

    const expiry = r.expiry ? ` · exp ${_esc(r.expiry)}` : '';
    el.innerHTML =
      '<div class="sigv-d-head">' +
        `<span class="sigv-dir ${isPut ? 'put' : 'call'}">${isPut ? '▼ P' : '▲ C'}</span>` +
        `<span class="sigv-d-tk">${_esc(r.ticker || '?')}</span>` +
        (r.prime_star ? '<span class="sig-star" title="PRIME star">★</span>' : '') +
        _sigvTierBadge(r) + _sigvStatusBadge(r) +
      '</div>' +
      `<div class="sigv-d-sub">${_sigvContract(r)}${expiry} · ${_srSetupHtml(r.setup_type, r.direction)}` +
        (r.fire_time ? ` · fired ${dayPfx}${_esc(_fmtClockET(r.fire_time))} ET` : '') + '</div>' +
      `<div class="sigv-d-read">${_srFreshPh(r.ticker, r.direction, r.fire_px)}${_srTapePh(r.direction)}${_csPh(r.ticker)}</div>` +
      `<div class="sigv-d-read sigv-d-read2">${_srAtruPh(r.ticker)}<span class="sigv-d-kv">Spread ${_srSpreadPh(r.ticker)}</span>` +
        `<span class="sigv-d-kv">Flow ${_srFlowHtml(r.ticker)}</span>${_srCtxPh(r.ticker)}</div>` +
      '<div class="sigv-d-stats">' +
        `<div><span class="sigv-d-lbl">Ref ask</span><span class="sigv-d-val">${_sigvAsk(r)}</span></div>` +
        `<div><span class="sigv-d-lbl">Since sig</span><span class="sigv-d-val${_sigvPctCls(r.last_snapshot_pct)}">${_sigvPct(r.last_snapshot_pct)}</span>` +
          (snapAge != null ? `<span class="sigv-age">${_sigvAgeTxt(snapAge)} ago</span>` : '') + '</div>' +
        `<div><span class="sigv-d-lbl">Best</span><span class="sigv-d-val${_sigvPctCls(best)}">${_sigvPct(best)}</span></div>` +
      '</div>' +
      '<div class="sigv-d-sec">Why it fired</div>' +
      (lines.length
        ? '<ul class="sigv-d-lines">' + lines.map(l => `<li>${_esc(l)}</li>`).join('') + '</ul>'
        : '<div class="sigv-d-none">No setup checklist recorded for this fire</div>') +
      (chipsHtml ? '<div class="sigv-d-sec">Context</div><div class="sigv-d-chips">' + chipsHtml + '</div>' : '') +
      '<div class="sigv-d-sec">Key levels</div>' +
      // /api/levels has no date parameter: it always returns current levels.
      (sessLbl ? `<div class="sigv-d-none">Current levels — not as of ${_esc(sessLbl)}</div>` : '') +
      `<div class="lv-wrap" id="sigvLevels" data-ticker="${_esc(r.ticker || '')}"></div>` +
      '<div class="sigv-d-sec">Lifecycle</div>' +
      '<ol class="sigv-d-life">' + life.map(l => `<li>${l}</li>`).join('') + '</ol>' +
      '<div class="sigv-d-actions">' +
        `<a class="sigv-btn" href="${_esc(_tvChartUrl(r.ticker || ''))}" target="_blank" rel="noopener noreferrer">10m chart ↗</a>` +
        `<button type="button" class="sigv-btn sigv-btn-primary" data-act="cockpit" data-ticker="${_esc(r.ticker || '')}" data-setup="${_esc(r.setup_type || '')}">Open in Cockpit</button>` +
      '</div>';
    _paintReadability(el);
    _sigvLevelsMount(r.ticker || null, _sigvNum(r.fire_px), r.direction);
  }

  // ── Key levels (drawer) ────────────────────────────────────────────────────
  // GET /api/levels?ticker= (engine/levels/api.py). Display only. Payload semantics:
  // `state` is PRICE relative to the level ("below" = price is below it);
  // dist_pct / dist_atr are signed, + = level above price.
  //
  // Client cache 60 s per ticker. Fetched when the drawer shows a ticker; re-polled
  // every 60 s only while the drawer shows a ticker, the Signals view is active and
  // the page is visible. The drawer is rebuilt on every signals poll, so this section
  // always re-renders from the cache, and any failure renders "levels unavailable"
  // instead of throwing into the drawer.

  const SIGV_LEVELS_TTL_MS   = 60_000;
  const SIGV_LEVELS_RAIL_ATR = 3;      // rail spans at most price ± 3 ATR; beyond → edge marker
  // 'all' shows every kind except round numbers, of which only the nearest one above and
  // the nearest one below price are kept ('rounds' lists them all).
  const SIGV_LEVELS_FILTERS  = { all: null, clouds: ['cloud'], gex: ['gex'],
                                 price: ['saty', 'pd', 'pdc', 'ah', 'pm', 'vwap', 'sr_zone'], rounds: ['round'] };
  const SIGV_LEVEL_KINDS     = ['cloud', 'saty', 'pd', 'pdc', 'ah', 'pm', 'vwap', 'gex', 'sr_zone', 'round'];
  // Hover text: exactly how each Batch 1b level is computed (others keep label · source).
  function _lvHowTip(l) {
    const id = String(l.id || '');
    if (l.kind === 'pdc') return 'Prior close: the official close of the last completed session (Polygon daily aggregate). ' +
      'The Saty triggers and ±ATR levels are offsets from it.';
    if (l.kind === 'ah') return `Prior-day after-hours ${id === 'ah_high' ? 'high' : 'low'}: ${id === 'ah_high' ? 'highest high' : 'lowest low'} ` +
      'of the prior session\'s 5m bars starting 16:00–19:55 ET (Polygon, extended hours, bad-tick clipped)' +
      (l.ah_bars ? ` — ${l.ah_bars} bars` : '') + '.';
    if (l.kind === 'round') return `Round number ${_lvF2(l.price)}${l.heavy ? ' (heavy)' : ''}: SPY/QQQ every $5, $10 heavy · VIX whole ` +
      'numbers ≥ 18 (20/25/30… heavy), below 18 only 15 and 10 · other tickers the largest 1/2.5/5×10ⁿ step ≤ 2% of price ' +
      `(this one: $${l.round_step != null ? Number(l.round_step).toFixed(2) : '—'}), heavy at 5×/10×10ⁿ; within ±3 daily ATR of price.`;
    const m = /^cloud_(1h|1d)_(20_21|50_55)$/.exec(id);
    if (m) {
      const [f, s] = m[2].split('_');
      return `${m[1]} ${f}/${s} cloud: EMA${f} and EMA${s} of ${m[1] === '1h' ? '1h bars anchored to the 09:30 open (09:30–10:30 … 15:30–16:00)' :
        'official daily closes'}, closed bars only — the scanner's EMA formula (close.ewm(span, adjust=False)). ` +
        'Band = min…max of the two EMAs.';
    }
    return null;
  }
  const SIGV_PRICE_SRC_LBL   = { stream: 'live stream', last_closed_10m: 'last closed 10m' };
  const sigvLevelsCache      = {};      // ticker -> { ts, data, err }
  const sigvLevelsInFlight   = new Set();
  let sigvLevelsTicker       = null;
  let sigvLevelsTimer        = null;
  let sigvLevelsFilter       = 'all';
  let sigvLevelsFirePx       = null;    // selected signal's underlying at fire (fire_px)
  let sigvLevelsDir          = null;    // selected signal's direction (NEXT MTF side)

  function _lvF2(v) { const n = _sigvNum(v); return n == null ? '—' : n.toFixed(2); }
  function _lvSigned(n, suffix) {
    if (n == null || !Number.isFinite(n)) return '—';
    const s = n > 0.0049 ? '+' : n < -0.0049 ? '−' : '';
    return s + Math.abs(n).toFixed(2) + suffix;
  }
  function _lvIsBand(l) { return _sigvNum(l.low) != null && _sigvNum(l.high) != null; }
  function _lvKey(l) {
    return _lvIsBand(l) ? (_sigvNum(l.low) + _sigvNum(l.high)) / 2 : _sigvNum(l.price);
  }
  // Class names come from fixed lists only — a server value never becomes a class.
  function _lvKindCls(l) {
    const k = SIGV_LEVEL_KINDS.includes(l.kind) ? l.kind : 'other';
    if (k === 'cloud') return ['10m', '1h', '1d'].includes(l.tf) ? `lv-k-cloud-${l.tf}` : 'lv-k-cloud';
    return `lv-k-${k.replace('_', '-')}`;
  }

  function _sigvLevelsStopTimer() {
    if (sigvLevelsTimer) { clearInterval(sigvLevelsTimer); sigvLevelsTimer = null; }
  }

  function _sigvLevelsTick() {
    if (!signalsMode) { _sigvLevelsStopTimer(); return; }
    if (document.hidden || !sigvLevelsTicker) return;
    _sigvLevelsLoad(sigvLevelsTicker, 2000);   // timer jitter: refetch if within 2 s of TTL
  }

  // Called at the end of every _renderSignalsDrawer (ticker = null when nothing selected).
  function _sigvLevelsMount(ticker, firePx, dir) {
    sigvLevelsTicker = ticker || null;
    sigvLevelsFirePx = firePx > 0 ? firePx : null;
    sigvLevelsDir    = dir || null;
    if (!sigvLevelsTicker) { _sigvLevelsStopTimer(); return; }
    _sigvLevelsRender();
    _sigvLevelsLoad(sigvLevelsTicker, 0);
    if (!sigvLevelsTimer) sigvLevelsTimer = setInterval(_sigvLevelsTick, SIGV_LEVELS_TTL_MS);
  }

  async function _sigvLevelsLoad(ticker, slackMs) {
    if (!authToken || !signalsMode || document.hidden || sigvLevelsInFlight.has(ticker)) return;
    const c = sigvLevelsCache[ticker];
    if (c && !c.err && Date.now() - c.ts < SIGV_LEVELS_TTL_MS - (slackMs || 0)) return;
    sigvLevelsInFlight.add(ticker);
    try {
      const data = await apiFetch('/api/levels?ticker=' + encodeURIComponent(ticker));
      if (!data || !Array.isArray(data.levels)) {
        console.warn('[levels] unexpected /api/levels payload for', ticker, data);
        sigvLevelsCache[ticker] = { ts: Date.now(), data: c ? c.data : null, err: true };
      } else {
        sigvLevelsCache[ticker] = { ts: Date.now(), data, err: false };
      }
    } catch (e) {
      console.warn('[levels] /api/levels failed for', ticker, e.message || e);
      sigvLevelsCache[ticker] = { ts: Date.now(), data: c ? c.data : null, err: true };
    } finally {
      sigvLevelsInFlight.delete(ticker);
    }
    if (signalsMode && sigvLevelsTicker === ticker) _sigvLevelsRender();
  }

  function _sigvLevelsRender() {
    const el = document.getElementById('sigvLevels');
    if (!el || el.dataset.ticker !== sigvLevelsTicker) return;
    try {
      el.innerHTML = _sigvLevelsHtml(sigvLevelsCache[sigvLevelsTicker]);
    } catch (e) {
      console.warn('[levels] render failed for', sigvLevelsTicker, e);
      el.innerHTML = '<div class="sigv-d-none">levels unavailable</div>';
    }
  }

  function _sigvLevelsHtml(entry) {
    if (!entry) return '<div class="sigv-d-none">Loading key levels…</div>';
    const d = entry.data;
    if (!d) return '<div class="sigv-d-none">levels unavailable</div>';
    const px  = _sigvNum(d.price);
    const atr = _sigvNum(d.atr);
    const levels = d.levels.filter(l => l && (_lvIsBand(l) || _sigvNum(l.price) != null));

    const asOf = Date.parse(d.as_of);
    let fresh = Number.isFinite(asOf) ? `as of ${_esc(_fmtClockET(asOf / 1000))} ET` : '';
    if (entry.err) fresh += (fresh ? ' · ' : '') + 'update failed';
    const freshHtml = fresh ? `<div class="lv-fresh${entry.err ? ' stale' : ''}">${fresh}</div>` : '';

    return freshHtml + _lvSummaryHtml(levels, px, atr) + _lvNextMtfHtml(levels, px, atr) + _lvChipsHtml(levels) +
      _lvFilterHtml() + '<div class="lv-body">' + _lvLadderHtml(levels, d, px, atr) +
      _lvRailHtml(levels, px, atr, sigvLevelsFirePx) + '</div>';
  }

  // Next resistance / support: nearest level or band edge strictly above / below price.
  function _lvSummaryHtml(levels, px, atr) {
    if (px == null) return '<div class="sigv-d-none">No current price — distances unavailable</div>';
    let up = null, dn = null;
    levels.forEach(l => {
      const edges = _lvIsBand(l) ? [_sigvNum(l.low), _sigvNum(l.high)] : [_sigvNum(l.price)];
      edges.forEach(e => {
        if (e > px && (!up || e < up.e)) up = { e, l };
        if (e < px && (!dn || e > dn.e)) dn = { e, l };
      });
    });
    const cell = (lbl, x, cls) => {
      if (!x) return `<div class="lv-sum-cell"><span class="sigv-d-lbl">${lbl}</span><span class="sigv-d-val">—</span></div>`;
      const pct = (x.e - px) / px * 100;
      const a   = atr ? (x.e - px) / atr : null;
      return `<div class="lv-sum-cell"><span class="sigv-d-lbl">${lbl}</span>` +
        `<span class="sigv-d-val ${cls}">${_lvF2(x.e)}</span>` +
        `<span class="lv-sum-dist">${_lvSigned(pct, '%')} · ${_lvSigned(a, ' ATR')}</span>` +
        `<span class="lv-sum-src">${_sigvS(x.l.label)}${x.l.stale ? ' · stale' : ''}</span></div>`;
    };
    return '<div class="lv-sum">' + cell('Next resistance', up, 'sigv-neg') + cell('Next support', dn, 'sigv-pos') + '</div>';
  }

  // NEXT MTF line under the summary (the ladder row carries the same tag).
  function _lvNextMtfHtml(levels, px, atr) {
    if (!window.SignalRead || !sigvLevelsDir || px == null) return '';
    const nm = window.SignalRead.nextMtf(levels, px, atr, sigvLevelsDir);
    const side = window.SignalRead.isShort(sigvLevelsDir) ? 'below' : 'above';
    if (!nm) return `<div class="lv-nextmtf lv-nextmtf-none">NEXT MTF — no 1h / daily cloud ${side} price</div>`;
    return `<div class="lv-nextmtf" title="Nearest 1h or daily cloud edge ${side} price, in the signal's direction">` +
      `<span class="lv-tag lv-tag-mtf">NEXT MTF</span> ${_sigvS(nm.level.label)} ${_lvF2(nm.edge)}` +
      ` · <b>${_lvSigned(nm.pct, '%')} · ${_lvSigned(nm.atr, ' ATR')}</b></div>`;
  }

  // Cloud stack: price vs 10m 5/12, 10m 34/50, 1h 5/12, 1h 34/50, 1d 5/12.
  function _lvChipsHtml(levels) {
    const byId = {};
    levels.forEach(l => { byId[l.id] = l; });
    const STATE = { above: 'price above', below: 'price below', inside: 'inside' };
    const chip = (id, lbl) => {
      const l = byId[id];
      const st = l && STATE[l.state] ? l.state : null;
      const txt = st ? STATE[st] : 'n/a';
      return `<span class="lv-chip lv-st-${st || 'na'}${l && l.stale ? ' lv-stale' : ''}"` +
        ` title="${_esc(lbl)} cloud: ${_esc(txt)}${l && l.stale ? ' (stale)' : ''}">${_esc(lbl)} · ${_esc(txt)}</span>`;
    };
    let h = chip('cloud_10m_5_12', '10m 5/12') + chip('cloud_10m_34_50', '10m 34/50') +
            chip('cloud_1h_5_12', '1h 5/12') + chip('cloud_1h_34_50', '1h 34/50') +
            chip('cloud_1d_5_12', '1d 5/12');
    const flip = byId.gex_gamma_flip;
    if (flip && (flip.state === 'above' || flip.state === 'below')) {
      h += `<span class="lv-chip lv-chip-gex${flip.stale ? ' lv-stale' : ''}"` +
        ` title="Gamma flip ${_esc(_lvF2(flip.price))} — dealer positioning, not a signal">` +
        `${flip.state} flip · positioning</span>`;
    }
    return '<div class="lv-chips">' + h + '</div>';
  }

  function _lvFilterHtml() {
    const b = (v, lbl, tip) =>
      `<button type="button" class="univ-fchip lv-fchip${sigvLevelsFilter === v ? ' active' : ''}"` +
      ` data-lvf="${v}" aria-pressed="${sigvLevelsFilter === v}"${tip ? ` title="${_esc(tip)}"` : ''}>${lbl}</button>`;
    return '<div class="lv-filters" role="group" aria-label="Level filter">' +
      b('all', 'All', 'Every level; round numbers only the nearest above and below price') + b('clouds', 'Clouds') +
      b('gex', 'GEX') + b('price', 'Price') + b('rounds', 'Rounds', 'Every round number within ±3 daily ATR') + '</div>';
  }

  function _lvVisible(levels) {
    const kinds = SIGV_LEVELS_FILTERS[sigvLevelsFilter];
    let vis = kinds ? levels.filter(l => kinds.includes(l.kind)) : levels.slice();
    if (!kinds) {
      // dist_pct is signed (+ = level above price): keep the nearest round each side
      const r = vis.filter(l => l.kind === 'round' && _sigvNum(l.dist_pct) != null);
      const up = r.filter(l => _sigvNum(l.dist_pct) > 0).sort((a, b) => a.dist_pct - b.dist_pct)[0];
      const dn = r.filter(l => _sigvNum(l.dist_pct) <= 0).sort((a, b) => b.dist_pct - a.dist_pct)[0];
      vis = vis.filter(l => l.kind !== 'round' || l === up || l === dn);
    }
    return vis.sort((a, b) => _lvKey(b) - _lvKey(a));
  }

  function _lvLadderHtml(levels, d, px, atr) {
    const vis = _lvVisible(levels);
    const BAND = { above: 'price above band', below: 'price below band', inside: 'price inside band' };
    // NEXT MTF: nearest 1h / daily cloud edge beyond price in the signal's direction (all
    // levels, not just the filtered ones, so the marker never moves with the filter).
    const nm = window.SignalRead && sigvLevelsDir ? window.SignalRead.nextMtf(levels, px, atr, sigvLevelsDir) : null;
    const row = l => {
      const band = _lvIsBand(l);
      const val  = band ? `${_lvF2(l.low)}–${_lvF2(l.high)}` : _lvF2(l.price);
      const pct  = _sigvNum(l.dist_pct), a = _sigvNum(l.dist_atr);
      const isNm = !!(nm && nm.level === l);
      const tags = (l.stale ? '<span class="lv-tag">stale</span>' : '') +
                   (l.kind === 'gex' || l.positioning ? '<span class="lv-tag lv-tag-pos">positioning</span>' : '') +
                   (isNm ? `<span class="lv-tag lv-tag-mtf" title="${_esc(`Next multi-timeframe cloud in the signal's direction (${window.SignalRead.isShort(sigvLevelsDir) ? 'below' : 'above'} price): ${l.label || ''} edge ${_lvF2(nm.edge)}. Nearest 1h or daily cloud edge beyond the current price.`)}">` +
                     'NEXT MTF</span>' : '');
      let title = `${l.label || ''} · ${l.source || ''}${l.as_of ? ' · as of ' + l.as_of : ''}`;
      const how = _lvHowTip(l);
      if (how) title += '\n' + how;
      if (l.provisional && _sigvNum(l.provisional.low) != null) {
        title += ` · provisional (incl. forming bar) ${_lvF2(l.provisional.low)}–${_lvF2(l.provisional.high)}`;
      }
      return `<div class="lv-row ${_lvKindCls(l)}${l.stale ? ' lv-stale' : ''}${isNm ? ' lv-next-mtf' : ''}" title="${_esc(title)}">` +
        '<span class="lv-sw"></span>' +
        `<span class="lv-lbl">${_sigvS(l.label)}${tags}` +
          (band && BAND[l.state] ? `<span class="lv-bstate">${BAND[l.state]}</span>` : '') +
          (isNm ? `<span class="lv-bstate lv-nm-dist">edge ${_lvF2(nm.edge)} · ${_lvSigned(nm.pct, '%')} · ${_lvSigned(nm.atr, ' ATR')}</span>` : '') + '</span>' +
        `<span class="lv-px">${val}</span>` +
        `<span class="lv-dist${pct > 0 ? ' up' : pct < 0 ? ' dn' : ''}">${_lvSigned(pct, '%')}<br>${_lvSigned(a, ' ATR')}</span>` +
        `<span class="lv-bellc">${_xwBellHtml(l)}</span>` +
      '</div>';
    };
    const src = SIGV_PRICE_SRC_LBL[d.price_source] || d.price_source || '';
    const nowRow = px == null ? '' :
      '<div class="lv-row lv-now"><span class="lv-sw"></span>' +
      `<span class="lv-lbl">NOW <span class="lv-bstate">${_sigvS(src)}</span></span>` +
      `<span class="lv-px">${_lvF2(px)}</span><span class="lv-dist"></span></div>`;
    if (!vis.length) return '<div class="lv-ladder"><div class="sigv-d-none">No levels for this filter</div>' + nowRow + '</div>';
    let placed = px == null, h = '';
    vis.forEach(l => {
      if (!placed && _lvKey(l) < px) { h += nowRow; placed = true; }
      h += row(l);
    });
    if (!placed) h += nowRow;
    return '<div class="lv-ladder">' + h + '</div>';
  }

  // To-scale rail: range = visible levels + price + fire price, ± pad, capped at
  // price ± RAIL_ATR·ATR. Levels beyond the cap are clipped to the edge and counted in
  // an edge marker; a fire price beyond it is pinned to the edge, still dashed.
  function _lvRailHtml(levels, px, atr, firePx) {
    const vis = _lvVisible(levels);
    const pts = [];
    vis.forEach(l => { if (_lvIsBand(l)) pts.push(_sigvNum(l.low), _sigvNum(l.high)); else pts.push(_sigvNum(l.price)); });
    if (px != null) pts.push(px);
    if (firePx != null) pts.push(firePx);
    if (pts.length < 2) return '';
    let lo = Math.min(...pts), hi = Math.max(...pts);
    if (px != null && atr) {
      lo = Math.max(lo, px - SIGV_LEVELS_RAIL_ATR * atr);
      hi = Math.min(hi, px + SIGV_LEVELS_RAIL_ATR * atr);
    }
    const pad = Math.max((hi - lo) * 0.04, (px || hi) * 0.001);
    lo -= pad; hi += pad;
    const H = 300, W = 46, T = 10, B = 10;
    const y = p => T + (hi - p) / (hi - lo) * (H - T - B);
    const cl = p => Math.min(hi, Math.max(lo, p));
    let above = 0, below = 0, body = '';
    vis.forEach(l => {
      const cls = _lvKindCls(l) + (l.stale ? ' lv-stale' : '');
      const tip = `<title>${_esc(l.label || '')}</title>`;
      if (_lvIsBand(l)) {
        const a = _sigvNum(l.high), b = _sigvNum(l.low);
        if (b > hi) { above++; return; }
        if (a < lo) { below++; return; }
        if (a > hi) above++;
        if (b < lo) below++;
        const y1 = y(cl(a)), y2 = y(cl(b));
        body += `<rect class="lv-r-band ${cls}" x="8" y="${y1.toFixed(1)}" width="30" height="${Math.max(1.5, y2 - y1).toFixed(1)}">${tip}</rect>`;
      } else {
        const p = _sigvNum(l.price);
        if (p > hi) { above++; return; }
        if (p < lo) { below++; return; }
        body += `<line class="lv-r-tick ${cls}" x1="4" x2="42" y1="${y(p).toFixed(1)}" y2="${y(p).toFixed(1)}">${tip}</line>`;
      }
    });
    if (firePx != null) {
      const fy = y(cl(firePx)).toFixed(1);
      const off = firePx > hi ? ' (above rail range)' : firePx < lo ? ' (below rail range)' : '';
      body += `<line class="lv-r-fire" x1="0" x2="${W}" y1="${fy}" y2="${fy}"><title>Fired at ${_lvF2(firePx)}${off}</title></line>`;
    }
    if (px != null) {
      body += `<line class="lv-r-now" x1="0" x2="${W}" y1="${y(px).toFixed(1)}" y2="${y(px).toFixed(1)}"><title>NOW ${_lvF2(px)}</title></line>`;
    }
    if (above) body += `<path class="lv-r-edge" d="M17 7 L23 1 L29 7 Z"><title>${above} level(s) above the rail range</title></path>`;
    if (below) body += `<path class="lv-r-edge" d="M17 ${H - 7} L23 ${H - 1} L29 ${H - 7} Z"><title>${below} level(s) below the rail range</title></path>`;
    return `<svg class="lv-rail" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Levels to scale">` +
      `<line class="lv-r-axis" x1="23" x2="23" y1="${T}" y2="${H - B}"></line>` + body +
      `<text class="lv-r-lbl" x="${W / 2}" y="${T - 2}" text-anchor="middle">${_lvF2(hi)}</text>` +
      `<text class="lv-r-lbl" x="${W / 2}" y="${H}" text-anchor="middle">${_lvF2(lo)}</text></svg>`;
  }

  // ── Signal readability (Batch 1) ─────────────────────────────────────────────
  // DISPLAY ONLY — nothing here feeds signals, tiers, V6 or exits. Rules live in
  // js/signal-read.js (window.SignalRead, node-tested); this block renders them.
  //   • freshness "from trigger" on every signal: Signals rows, the signal drawer, cockpit cards
  //   • 6-cloud strip: Signals rows, drawer, cockpit cards, cockpit watchlist rows —
  //     one batched GET /api/cloud-strip?tickers=… (server cache 60 s, client TTL 60 s)
  //   • "against tape" tag: SPY vs its 10m 34/50 (live header tick + /api/header-cells band;
  //     falls back to the strip's SPY entry)
  //   • ↑/↓ / Enter list keys, full chart mode (button + F, Esc exits; never remembered)
  // Renderers emit placeholders (data-sr-* / data-cs); _paintReadability fills them from
  // the caches, so a strip or price update never rebuilds a list.
  const SR_ = window.SignalRead || null;
  const CS_TTL_MS    = 60_000;
  const CS_BATCH_MAX = 60;           // engine/levels/cloud_strip.py MAX_TICKERS
  const SR_PAINT_MS  = 5_000;        // live price / tape repaint cadence
  const csCache      = {};           // ticker -> { ts, data }
  let csInFlight     = false;
  let csSoonTimer    = null;

  const _srAttr = v => _esc(v == null ? '' : String(v));
  function _srFreshPh(t, dir, firePx) {
    if (!t || !(_sigvNum(firePx) > 0)) return '';
    return `<span class="sr-fresh" data-sr-fresh="1" data-t="${_srAttr(t)}" data-dir="${_srAttr(dir)}" data-fpx="${_srAttr(firePx)}"></span>`;
  }
  function _srTapePh(dir) {
    return `<span class="sr-tape" data-sr-tape="1" data-dir="${_srAttr(dir)}" hidden>against tape</span>`;
  }
  function _csPh(t) {
    return t ? `<span class="cs-strip" data-cs="${_srAttr(t)}" aria-label="6-cloud strip"></span>` : '';
  }

  // ── Batch 1b: setup names, ATR used, spread, flow, theme / catalyst badges ──
  //   setup names  SignalRead.setupName (the one mapping table); hover = internal type
  //   ATR used     HeaderCells.atrUsedTR(strip) — true range ÷ ATR, same function + source as the chart gauge
  //   spread       strip 10m 5/12 band ÷ strip price
  //   flow         flow7dCache (the Universe <7DTE glyph cache) — glyph + premium × lean
  //   theme / EARNINGS / NEWS   GET /api/signal-context?tickers= (file reads server side),
  //                client TTL CTX_TTL_MS, fetched with the strip for the same tickers
  const CTX_TTL_MS = 300_000;
  const ctxCache   = {};             // ticker -> { ts, data }
  let ctxInFlight  = false;

  function _srSetupHtml(type, dir, cls, fullTip) {
    if (!SR_) return _sigvS(type) || '—';
    const n = SR_.setupName(type, dir);
    // fullTip (Signals table, where the label can truncate): full label first, then the internal type
    const tip = fullTip ? `${n.name}\n${n.tip}` : n.tip;
    return `<span class="${cls || 'sr-setup'}${n.known ? '' : ' sr-setup-raw'}" title="${_esc(tip)}">${_esc(n.name)}</span>`;
  }
  function _srAtruPh(t) { return t ? `<span class="sr-atru" data-sr-atru="${_srAttr(t)}"></span>` : ''; }
  function _srSpreadPh(t) { return t ? `<span class="sr-spread" data-sr-spread="${_srAttr(t)}">—</span>` : ''; }
  function _srCtxPh(t) { return t ? `<span class="sr-ctx" data-sr-ctx="${_srAttr(t)}"></span>` : ''; }
  function _srStrip(t) {
    const c = csCache[t];
    return c && c.data && c.data.available !== false ? c.data : null;
  }
  // ATR used = today's true range ÷ daily ATR14 via HeaderCells.atrUsedTR — the same
  // function as the chart's gauge, fed the same /api/levels fields (via the cloud strip).
  function _srAtrUsedFrac(t) {
    const s = _srStrip(t);
    if (!s) return null;
    const HC = window.HeaderCells;
    const u = HC && HC.atrUsedTR ? HC.atrUsedTR(s) : null;
    return u ? u.frac : _sigvNum(s.day_range_pct);
  }
  // <7DTE flow: the Universe glyph (same cache, same states) + estimated net premium.
  function _srFlowHtml(t) {
    if (!t || !flow7dCache || !flow7dCache.rows) return '<span class="sr-flow sigv-dim" title="<7DTE flow: not loaded yet">—</span>';
    const g = _flow7dCell(t);
    const f = flow7dCache.rows[t];
    const fn = SR_ ? SR_.flowNet(f) : null;
    let tip, txt = '';
    if (!f) tip = '<7DTE flow: quiet — no <7DTE contract cleared the vendor reporting floor (~200 volume).';
    else {
      tip = `<7DTE flow (Unusual Whales screener, 10-min sweep; the Universe column's cache):\n` +
        `premium $${Math.round(f.premium || 0).toLocaleString()} · volume ${Math.round(f.volume || 0).toLocaleString()}` +
        ` · vol/OI ${f.vol_oi != null ? Number(f.vol_oi).toFixed(2) : 'n/a'}` +
        ` · intensity ${f.intensity != null ? Math.round(f.intensity) : 'unranked (thin OI)'}` +
        ` · lean ${f.lean != null ? (f.lean >= 0 ? '+' : '') + Number(f.lean).toFixed(2) : 'n/a'}\n` +
        'Net ≈ premium × lean. Lean = (ask-side − bid-side volume, puts sign-flipped) ÷ sided volume, so the net is an ' +
        'estimate — the cache has no premium split by side, and aggressor side cannot tell opening from closing.';
      if (fn) txt = `<span class="sr-flow-net ${fn.net > 0 ? 'sigv-pos' : fn.net < 0 ? 'sigv-neg' : ''}">${_esc(SR_.fmtUsd(fn.net))}</span>`;
    }
    if (flow7dCache.stale) tip += '\n(stale)';
    return `<span class="sr-flow" title="${_esc(tip)}">${g.html}${txt}</span>`;
  }

  function _srCtxHtml(t) {
    const c = ctxCache[t];
    const d = c && c.data;
    if (!d) return '';
    let h = '';
    if (d.theme && d.theme.name) {
      h += `<span class="sr-theme" title="${_esc(`Theme: ${d.theme.name} basket (config/tickers.py TICKER_BASKET_MAP` +
        `${d.theme.etf ? '; group proxy ' + d.theme.etf : ''}) — one basket per ticker`)}">${_esc(d.theme.name)}</span>`;
    }
    const e = d.earnings;
    if (e && Number.isFinite(e.days)) {
      const when = e.days === 0 ? 'today' : `in ${e.days}`;
      const tm = e.time === 'premarket' ? 'before the open' : e.time === 'postmarket' ? 'after the close' : (e.time || 'time n/a');
      const tip = `Next earnings ${e.date} (${tm}) — ${e.days === 0 ? 'today' : e.days + ' calendar day' + (e.days === 1 ? '' : 's') + ' away'}.` +
        (e.expected_move_pct != null ? ` Options-implied move ±${Number(e.expected_move_pct).toFixed(1)}%.` : '') +
        ` Source: the daily Unusual Whales earnings calendar cache (data/cache/earnings_cache.json), shown when 0–7 days out.` +
        (e.stale ? ` Cache last refreshed ${e.cache_refreshed_at || 'unknown'} — may be stale.` : '');
      h += `<span class="sr-badge sr-earn${e.days <= 3 ? ' sr-earn-hard' : ''}${e.stale ? ' sr-stale' : ''}" title="${_esc(tip)}">EARNINGS ${_esc(when)}</span>`;
    }
    const n = d.news;
    if (n && n.count > 0) {
      const lines = (n.latest || []).map(it => {
        const ts = Date.parse(it.created_at);
        return `${Number.isFinite(ts) ? _fmtClockET(ts / 1000) + ' ET · ' : ''}${it.headline || ''}`;
      });
      const tip = `${n.count} ticker-tagged headline${n.count === 1 ? '' : 's'} today (the session news feed behind the News ` +
        `drawer — Unusual Whales headlines, RTH poller, reset each ET day). Latest:\n` + lines.join('\n');
      h += `<span class="sr-badge sr-news" title="${_esc(tip)}">NEWS${n.count > 1 ? ' ' + n.count : ''}</span>`;
    }
    return h;
  }

  async function _ctxLoad(wanted) {
    if (!authToken || document.hidden || ctxInFlight) return;
    const now = Date.now();
    const due = wanted.filter(t => !ctxCache[t] || now - ctxCache[t].ts >= CTX_TTL_MS - 2000);
    if (!due.length) return;
    ctxInFlight = true;
    try {
      for (let i = 0; i < due.length; i += CS_BATCH_MAX) {
        const chunk = due.slice(i, i + CS_BATCH_MAX);
        try {
          const d = await apiFetch('/api/signal-context?tickers=' + encodeURIComponent(chunk.join(',')));
          const ctx = d && d.context ? d.context : {};
          chunk.forEach(t => { if (ctx[t]) ctxCache[t] = { ts: Date.now(), data: ctx[t] };
                               else if (!ctxCache[t]) ctxCache[t] = { ts: Date.now() - CTX_TTL_MS + 30_000, data: null }; });
        } catch (e) {
          console.warn('[readability] /api/signal-context failed:', e.message || e);
          chunk.forEach(t => { if (!ctxCache[t]) ctxCache[t] = { ts: Date.now() - CTX_TTL_MS + 30_000, data: null }; });
        }
      }
    } finally {
      ctxInFlight = false;
    }
    _paintReadability();
  }

  // Header countdown: "next 10m close in m:ss", ET 10-minute boundaries in regular hours.
  function _hdrCountdownTick() {
    let el = document.getElementById('rcCellNextClose');
    if (!el) {
      const anchor = document.getElementById('rcCellRisk') || document.getElementById('rcHealthCell');
      if (!anchor || !anchor.parentNode) return;
      el = document.createElement('div');
      el.className = 'cmd-regime-cell cmd-rc-nextclose';
      el.id = 'rcCellNextClose';
      el.innerHTML = '<div class="cmd-rc-label">Next 10m close</div><div class="cmd-rc-value" id="rcNextClose"></div>';
      el.title = 'Time to the next 10-minute bar close: ET boundaries anchored to the 09:30 open (:00, :10, :20 …), ' +
        'Mon–Fri 09:30–16:00 ET only (exchange holidays / half days not known). The 10m clouds and signals update on these closes.';
      anchor.parentNode.insertBefore(el, anchor);
    }
    const nc = SR_ ? SR_.nextClose(Date.now()) : null;
    el.hidden = !nc;
    el.style.display = nc ? '' : 'none';
    if (nc) {
      const v = document.getElementById('rcNextClose');
      v.textContent = `in ${nc.label}`;
      v.classList.toggle('cmd-rc-soon', nc.secs <= 30);
      v.title = `next 10m close at ${nc.closeAt} ET`;
    }
  }
  setInterval(() => { try { _hdrCountdownTick(); } catch (e) { /* display only */ } }, 1000);

  function _srWlRow(t) { return (watchlistDataCache || []).find(r => r && r.ticker === t) || null; }
  // Live underlying: watchlist row (10 s poll) → header tick (SPY / QQQ) → strip (stream / last 10m).
  function _srLivePx(t) {
    const w = _srWlRow(t);
    if (w && _sigvNum(w.current_price) > 0) return _sigvNum(w.current_price);
    if (window.HeaderCells && window.HeaderCells.livePriceOf) {
      const hp = window.HeaderCells.livePriceOf(t);
      if (hp > 0) return hp;
    }
    const c = csCache[t];
    return c && c.data && _sigvNum(c.data.price) > 0 ? _sigvNum(c.data.price) : null;
  }
  function _srAtr(t) {
    const c = csCache[t];
    if (c && c.data && _sigvNum(c.data.atr) > 0) return _sigvNum(c.data.atr);
    const w = _srWlRow(t);
    return w && _sigvNum(w.daily_atr) > 0 ? _sigvNum(w.daily_atr) : null;
  }
  // → { tape, px, band } — header cells first (1 s), then the strip's SPY entry.
  function _srTape() {
    if (!SR_) return { tape: null };
    const hc = window.HeaderCells && window.HeaderCells.tapeInput ? window.HeaderCells.tapeInput() : null;
    if (hc && hc.price > 0 && hc.band) return { tape: SR_.tape(hc.price, hc.band), px: hc.price, band: hc.band };
    const c = csCache[SR_.C.TAPE_TICKER];
    const cl = c && c.data && Array.isArray(c.data.clouds) ? c.data.clouds.find(x => x.tf === '10m' && x.name === '34/50') : null;
    if (cl && cl.low != null && _sigvNum(c.data.price) > 0) {
      const band = { low: cl.low, high: cl.high };
      return { tape: SR_.tape(c.data.price, band), px: _sigvNum(c.data.price), band };
    }
    return { tape: null };
  }

  const SR_STATES = ['FRESH', 'EXTENDED', 'OFFSIDE'];
  function _paintReadability(root) {
    if (!SR_) return;
    const scope = root || document;
    try {
      scope.querySelectorAll('[data-sr-fresh]').forEach(el => {
        const t = el.dataset.t, dir = el.dataset.dir, fpx = _sigvNum(el.dataset.fpx);
        const px = _srLivePx(t);
        const fr = SR_.freshness(dir, fpx, px, _srAtr(t));
        const st = SR_STATES.includes(fr.state) ? fr.state : 'NA';
        el.className = 'sr-fresh sr-st-' + st.toLowerCase();
        if (fr.movePct == null) { el.textContent = ''; el.removeAttribute('title'); return; }
        const txt = SR_.freshnessText(fr);
        const sp = txt.indexOf(' ');
        const rest = txt.slice(sp + 1), dot = rest.indexOf(' · ');
        el.innerHTML = `<b>${_esc(txt.slice(0, sp))}</b>` + (dot < 0 ? `<span class="sr-f-pct">${_esc(rest)}</span>`
          : `<span class="sr-f-pct">${_esc(rest.slice(0, dot))}</span><span class="sr-f-sep">·</span>` +
            `<span class="sr-f-atr">${_esc(rest.slice(dot + 3))}</span>`);
        el.title = SR_.freshnessTip(fr, fpx, px, dir);
      });
      const tp = _srTape();
      scope.querySelectorAll('[data-sr-tape]').forEach(el => {
        const on = SR_.againstTape(el.dataset.dir, tp.tape);
        el.hidden = !on;
        if (on) el.title = SR_.tapeTip(el.dataset.dir, tp.tape, tp.px, tp.band);
      });
      scope.querySelectorAll('[data-cs]').forEach(el => {
        const t = el.dataset.cs, c = csCache[t];
        const strip = c && c.data && c.data.available !== false ? c.data : null;
        const sq = SR_.stripSquares(strip);
        const key = sq.map(s => s.cls + (s.stale ? 's' : '')).join('');
        if (el.dataset.k !== key) {
          el.dataset.k = key;
          el.innerHTML = sq.map((s, i) =>
            `<i class="cs-sq cs-${s.cls}${s.stale ? ' cs-stale' : ''}${i % 2 === 1 && i < 5 ? ' cs-gap' : ''}"></i>`).join('');
        }
        el.title = strip ? SR_.stripTip(t, strip) : `${t}: cloud strip loading…`;
      });
      // Batch 1b
      scope.querySelectorAll('[data-sr-atru]').forEach(el => {
        const t = el.dataset.srAtru, strip = _srStrip(t);
        const u = SR_.atrUsed(_srAtrUsedFrac(t));          // = the chart gauge (HeaderCells.atrUsedTR)
        const st = ['ok', 'warn', 'exhausted'].includes(u.state) ? u.state : 'na';
        el.className = 'sr-atru sr-atru-' + st;
        el.textContent = u.pct == null ? (strip ? 'ATR —' : '') : SR_.atrUsedText(u);
        el.title = u.pct == null ? (strip ? 'ATR used: no session range yet (before the open) or no daily ATR'
                                          : 'ATR used: loading…')
                                 : SR_.atrUsedTip(u, strip);
      });
      scope.querySelectorAll('[data-sr-spread]').forEach(el => {
        const sp = SR_.cloudSpread(_srStrip(el.dataset.srSpread));
        el.textContent = sp ? sp.pct.toFixed(2) + '%' : '—';
        el.title = SR_.cloudSpreadTip(sp);
      });
      scope.querySelectorAll('[data-sr-ctx]').forEach(el => {
        const h = _srCtxHtml(el.dataset.srCtx);
        if (el.dataset.k !== h) { el.dataset.k = h; el.innerHTML = h; }
        el.hidden = !h;
      });
    } catch (e) {
      console.warn('[readability] paint failed:', e && e.message ? e.message : e);
    }
  }

  // Tickers whose list row / card carries a 6-cloud strip.
  function _csListTickers() {
    const set = new Set();
    (watchlistDataCache || []).forEach(r => r && r.ticker && set.add(r.ticker));
    (cockpitSigsCache || []).forEach(s => s && s.ticker && set.add(s.ticker));
    if (signalsTodayCache && Array.isArray(signalsTodayCache.signals)) {
      signalsTodayCache.signals.forEach(r => r && r.ticker && set.add(r.ticker));
    }
    return set;
  }
  function _csWanted() {
    const set = new Set([SR_ ? SR_.C.TAPE_TICKER : 'SPY', ..._csListTickers()]);
    if (focusedTicker) set.add(focusedTicker);      // the focused ticker's strip (header / ATR fallback)
    return [...set].filter(t => /^[A-Z][A-Z0-9.]{0,9}$/.test(t));
  }
  // Focused ticker with no list row / card (off-universe search): its strip goes beside the
  // price in the focus header, so it reads the same as an on-universe row.
  function _priceStripCs(ticker, tickerEl) {
    if (!tickerEl) return;
    let el = document.getElementById('priceStripCs');
    const show = !!ticker && !_csListTickers().has(ticker);
    if (!show) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement('span');
      el.id = 'priceStripCs';
      el.className = 'price-strip-cs';
      tickerEl.insertAdjacentElement('afterend', el);
    }
    if (el.dataset.t === ticker) return;            // already holds this ticker's strip
    el.dataset.t = ticker;
    el.innerHTML = _csPh(ticker);
    _paintReadability(el);
    _csLoadSoon();
  }
  function _csLoadSoon() {
    if (csSoonTimer) return;
    csSoonTimer = setTimeout(() => { csSoonTimer = null; _csLoad(); }, 250);   // coalesce list renders
  }
  async function _csLoad() {
    if (!authToken || document.hidden || csInFlight || !SR_) return;
    const now = Date.now();
    _ctxLoad(_csWanted());          // theme / earnings / news for the same tickers (own TTL)
    const due = _csWanted().filter(t => !csCache[t] || now - csCache[t].ts >= CS_TTL_MS - 2000);
    if (!due.length) return;
    csInFlight = true;
    try {
      for (let i = 0; i < due.length; i += CS_BATCH_MAX) {
        const chunk = due.slice(i, i + CS_BATCH_MAX);
        try {
          const d = await apiFetch('/api/cloud-strip?tickers=' + encodeURIComponent(chunk.join(',')));
          const strips = d && d.strips ? d.strips : {};
          chunk.forEach(t => {
            // a failed ticker keeps its last good strip; the next pass retries it
            if (strips[t] && strips[t].available !== false) csCache[t] = { ts: Date.now(), data: strips[t] };
            else if (!csCache[t]) csCache[t] = { ts: Date.now() - CS_TTL_MS + 15_000, data: null };
          });
        } catch (e) {
          console.warn('[readability] /api/cloud-strip failed:', e.message || e);
          chunk.forEach(t => { if (!csCache[t]) csCache[t] = { ts: Date.now() - CS_TTL_MS + 15_000, data: null }; });
        }
      }
    } finally {
      csInFlight = false;
    }
    _paintReadability();
  }
  setInterval(() => { if (!document.hidden) { _paintReadability(); _csLoad(); } }, SR_PAINT_MS);

  function _markWlFocused() {
    document.querySelectorAll('#watchlistBody .wl-row').forEach(r =>
      r.classList.toggle('wl-focused', !!focusedTicker && r.dataset.ticker === focusedTicker));
  }

  // ── keyboard: ↑/↓ through the Signals list / cockpit watchlist, Enter → cockpit ──
  // Ignored while typing, with a modifier, or while a modal / popover is open.
  let srKbdFocusTimer = null;
  const SR_KBD_FOCUS_MS = 160;       // holding ↓ highlights each row; the cockpit loads where it stops
  function _srOverlayOpen() {
    const sel = '.dash-modal-overlay, .card-modal-overlay, .gex-modal-overlay, #cpModal, #xwPop, ' +
                '.svg-drawer, .svg-popout, .cc-lv-pop:not([hidden])';
    return [...document.querySelectorAll(sel)].some(el => el.getClientRects().length > 0);
  }
  function _cockpitVisible() { return !signalsMode && !universeMode && !journalMode && !flow0dteMode; }
  function _srKbdSignals(e) {
    const rows = [...document.querySelectorAll('#sigvTableWrap .sigv-row[data-key]')];
    if (e.key === 'Enter') {
      const r = signalsTodayCache && (signalsTodayCache.signals || []).find(x => _sigvKey(x) === signalsSelId);
      if (!r || !r.ticker) return false;
      _enterCockpitMode(); focusOn(r.ticker, r.setup_type || null);
      return true;
    }
    if (!rows.length) return false;
    const cur = rows.findIndex(b => b.dataset.key === signalsSelId);
    const i = SR_.stepIndex(cur, rows.length, e.key === 'ArrowDown' ? 1 : -1);
    if (i < 0 || i === cur) return true;
    signalsSelId = rows[i].dataset.key;
    if (signalsTodayCache) _renderSignalsTable(signalsTodayCache);
    _renderSignalsDrawer();
    const sel = [...document.querySelectorAll('#sigvTableWrap .sigv-row[data-key]')].find(b => b.dataset.key === signalsSelId);
    if (sel) { sel.scrollIntoView({ block: 'nearest' }); sel.focus({ preventScroll: true }); }
    return true;
  }
  function _srKbdWatchlist(e) {
    const rows = [...document.querySelectorAll('#watchlistBody .wl-row[data-ticker]')].filter(r => r.dataset.ticker);
    if (!rows.length) return false;
    const pending = rows.find(r => r.classList.contains('wl-kbd'));
    if (e.key === 'Enter') {
      if (!pending) return false;
      clearTimeout(srKbdFocusTimer);
      pending.classList.remove('wl-kbd');
      focusOn(pending.dataset.ticker);
      return true;
    }
    const curT = pending ? pending.dataset.ticker : focusedTicker;
    const cur = rows.findIndex(r => r.dataset.ticker === curT);
    const i = SR_.stepIndex(cur, rows.length, e.key === 'ArrowDown' ? 1 : -1);
    if (i < 0 || i === cur) return true;
    const t = rows[i].dataset.ticker;
    rows.forEach(r => r.classList.toggle('wl-kbd', r === rows[i]));
    rows[i].scrollIntoView({ block: 'nearest' });
    clearTimeout(srKbdFocusTimer);
    srKbdFocusTimer = setTimeout(() => {
      document.querySelectorAll('#watchlistBody .wl-kbd').forEach(r => r.classList.remove('wl-kbd'));
      focusOn(t);                                   // chart, chain and levels follow
    }, SR_KBD_FOCUS_MS);
    return true;
  }

  // ── full chart modes ──
  //   'rail' (F, ⛶ click): hide the watchlist column, the option chain and the bottom strip;
  //          the right column (Positions / History / Order) stays and the chart fills the
  //          rest. The Order tab gets a compact strike picker (the chain is hidden).
  //   'pure' (Shift+F, ⛶ long-press or ▾ menu): the chart panel fills the window.
  // Esc exits either and restores the layout from before entering (chart / chain collapse
  // overrides, right-column tab). Never persisted; always starts in normal mode.
  let chartFull = null;               // null | 'rail' | 'pure'
  let chartFullPrev = null;           // {override, tab, armed} snapshot taken on entering
  const RIGHT_TABS = ['tabPositions', 'tabHistory', 'tabOrder'];
  function _activeRightTab() { return RIGHT_TABS.find(id => document.getElementById(id)?.classList.contains('active')) || null; }

  function _setChartFull(mode) {
    const next = mode === 'rail' || mode === 'pure' ? mode : null;
    if (next === chartFull) return;
    if (!chartFull && next) {
      chartFullPrev = { override: { ..._centerOverride }, tab: _activeRightTab(), armed: !!armedContract };
    }
    chartFull = next;
    // refit the visible bars to the new width once the layout settles (no empty left space)
    try { window.CockpitChart?.refitAfterLayout?.(); } catch (e) { /* display only */ }
    document.body.classList.toggle('cc-full', next === 'pure');
    document.body.classList.toggle('cc-full-rail', next === 'rail');
    if (next === 'rail') {
      _activateOrderTab();
      const ph = document.getElementById('orderPlaceholder');
      if (ph) ph.style.display = armedContract ? 'none' : '';
      _ospRender();
    }
    if (!next && chartFullPrev) {
      const p = chartFullPrev;
      chartFullPrev = null;
      _centerOverride.chart = p.override.chart;
      _centerOverride.chain = p.override.chain;
      // back to the tab the member was on — unless a contract was armed meanwhile (ticket in use)
      if (p.tab && p.tab !== 'tabOrder' && !(armedContract && !p.armed)) document.getElementById(p.tab)?.click();
      _updateCenterLayout();
    }
    const b = document.getElementById('chartFullBtn');
    if (b) {
      b.classList.toggle('active', !!next);
      b.setAttribute('aria-pressed', String(!!next));
      b.title = next ? 'Exit full chart (Esc)' : 'Chart + trading rail (F) — long-press or ▾ for the pure full chart (Shift+F)';
    }
    const pop = document.getElementById('chartFullPop');
    if (pop) pop.querySelectorAll('[data-full]').forEach(it => it.classList.toggle('active', it.dataset.full === next));
    _fullMenu(false);
    window.dispatchEvent(new Event('resize'));
  }

  function _fullMenu(open) {
    const pop = document.getElementById('chartFullPop'), btn = document.getElementById('chartFullMenuBtn');
    if (!pop) return;
    pop.hidden = !open;
    if (btn) btn.setAttribute('aria-expanded', String(!!open));
  }
  function _setupFullChartControls() {
    const btn = document.getElementById('chartFullBtn');
    let pressT = null, longFired = false;
    if (btn) {
      btn.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        longFired = false;
        clearTimeout(pressT);
        pressT = setTimeout(() => { longFired = true; _setChartFull(chartFull === 'pure' ? null : 'pure'); }, 500);
      });
      ['pointerup', 'pointerleave', 'pointercancel'].forEach(t => btn.addEventListener(t, () => clearTimeout(pressT)));
      btn.addEventListener('click', e => {
        if (longFired) { longFired = false; e.preventDefault(); return; }   // the long-press already acted
        _setChartFull(chartFull ? null : 'rail');
      });
    }
    document.getElementById('chartFullMenuBtn')?.addEventListener('click', e => {
      e.stopPropagation();
      _fullMenu(document.getElementById('chartFullPop').hidden);
    });
    document.getElementById('chartFullPop')?.addEventListener('click', e => {
      const it = e.target.closest('[data-full]');
      if (!it) return;
      const m = it.dataset.full;
      _setChartFull(chartFull === m ? null : m);
    });
    document.addEventListener('click', e => {
      const pop = document.getElementById('chartFullPop');
      if (pop && !pop.hidden && !e.target.closest('#chartFullPop, #chartFullMenuBtn')) _fullMenu(false);
    });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') _fullMenu(false); });
  }

  // ── Order-panel strike picker (rail mode only — the chain is hidden) ──
  // Reads the chain's own state: #chainBias / #chainExpiry and chainLastStrikesData. The
  // calls/puts toggle and expiry dropdown drive the chain's own controls (same loads); a
  // strike pick goes through _chainSelectStrike, the chain row's click path → armContract.
  // Lists every strike the chain loaded, in a fixed-height scroll box (sticky header). It
  // re-centres on ATM when the chain context (ticker · expiry · calls/puts) changes or the
  // rail opens; otherwise re-renders keep the scroll position. ↑/↓ move the cursor row while
  // the list has focus, Enter arms it.
  let _ospCtx = null;                 // 'ticker|expiry|bias' last rendered — a change re-centres
  let _ospCenter = true;              // re-centre on the next render that has a visible list
  let _ospCur = -1;                   // keyboard cursor (chain strike index)
  let _ospAtm = -1;
  function _ospAtmIdx(st) {
    let atm = st.findIndex(s => s.is_target);
    if (atm < 0 && chainCurrentPrice > 0) {
      atm = 0;
      st.forEach((s, i) => { if (Math.abs(s.strike - chainCurrentPrice) < Math.abs(st[atm].strike - chainCurrentPrice)) atm = i; });
    }
    return atm < 0 ? Math.floor(st.length / 2) : atm;
  }
  // first cell of row i (rows are display:contents — the cells carry the boxes)
  function _ospCell(list, i) { return list.querySelector(`.osp-row[data-osp-idx="${i}"] > span`); }
  function _ospScrollTo(list, i, mode) {
    const c = _ospCell(list, i);
    if (!c || !list.clientHeight) return false;
    const head = list.querySelector('.osp-h');
    const hh = head ? head.offsetHeight : 0;
    const cr = c.getBoundingClientRect(), lr = list.getBoundingClientRect();
    const top = cr.top - lr.top - list.clientTop + list.scrollTop, h = cr.height;
    if (mode === 'center') list.scrollTop = Math.max(0, top - hh - (list.clientHeight - hh - h) / 2);
    else if (top - hh < list.scrollTop) list.scrollTop = top - hh;
    else if (top + h > list.scrollTop + list.clientHeight) list.scrollTop = top + h - list.clientHeight;
    return true;
  }
  function _ospSetCur(list, i) {
    _ospCur = i;
    list.querySelectorAll('.osp-row.osp-cur').forEach(r => r.classList.remove('osp-cur'));
    const r = list.querySelector(`.osp-row[data-osp-idx="${i}"]`);
    if (r) { r.classList.add('osp-cur'); list.setAttribute('aria-activedescendant', r.id); }
  }
  function _ospRender() {
    const el = document.getElementById('ordStrikePicker');
    if (!el || chartFull !== 'rail') { _ospCenter = true; return; }
    try {
      const biasEl = document.getElementById('chainBias'), expEl = document.getElementById('chainExpiry');
      const bias = biasEl ? biasEl.value : 'bullish';
      const exps = expEl ? [...expEl.options].filter(o => o.value) : [];
      const d = chainLastStrikesData;
      const fresh = !!(d && d.bias === bias && chainLastParams && chainLastParams.ticker === focusedTicker &&
                    expEl && chainLastParams.expiry === expEl.value && Array.isArray(d.strikes) && d.strikes.length);
      const oldList = el.querySelector('.osp-list');
      const hadFocus = !!(oldList && oldList.contains(document.activeElement));
      const keepTop = oldList ? oldList.scrollTop : 0;
      const head =
        `<div class="osp-head"><span class="osp-tk">${_esc(focusedTicker || '—')}</span>` +
        '<span class="osp-seg" role="group" aria-label="Calls or puts">' +
          `<button type="button" class="osp-b${bias === 'bullish' ? ' active' : ''}" data-osp-bias="bullish">calls</button>` +
          `<button type="button" class="osp-b${bias === 'bearish' ? ' active' : ''}" data-osp-bias="bearish">puts</button></span>` +
        `<button type="button" class="osp-atm-btn" data-osp-atm title="Scroll back to the at-the-money strike"${fresh ? '' : ' disabled'}>ATM</button>` +
        `<select class="chain-select osp-exp" aria-label="Expiry"${exps.length ? '' : ' disabled'}>` +
          (exps.length ? exps.map(o => `<option value="${_esc(o.value)}"${o.value === expEl.value ? ' selected' : ''}>${_esc(o.textContent)}</option>`).join('')
                       : '<option>— expiry —</option>') + '</select></div>';
      if (!fresh) {
        const ph = document.querySelector('#chainBody .dash-placeholder');
        el.innerHTML = head + `<div class="osp-msg">${_esc(ph ? ph.textContent : (focusedTicker ? 'Loading chain…' : 'Select a ticker'))}</div>`;
        _ospCenter = true; _ospCur = -1;
        return;
      }
      const st = d.strikes;
      const ctx = `${focusedTicker}|${expEl.value}|${bias}`;
      if (ctx !== _ospCtx) { _ospCtx = ctx; _ospCenter = true; _ospCur = -1; }
      const atm = _ospAtmIdx(st);
      _ospAtm = atm;
      const atOn = chainAtPrice != null;
      const armedK = armedContract && armedContract.bias === bias &&
        (armedContract.expiration == null || armedContract.expiration === expEl.value) ? armedContract.strike : null;
      if (_ospCur < 0 || _ospCur >= st.length) {
        const ai = armedK != null ? st.findIndex(s => s.strike === armedK) : -1;
        _ospCur = ai >= 0 ? ai : atm;
      }
      const cp = bias === 'bullish' ? 'call' : 'put';
      const body = `<div class="osp-list" tabindex="0" role="listbox" aria-label="Strikes — up/down to move, Enter to arm">` +
        `<div class="osp-grid${atOn ? ' osp-at-on' : ''}"><span class="osp-h">strike</span><span class="osp-h osp-r">mid</span>` +
        (atOn ? `<span class="osp-h osp-r" title="Projected contract value with the stock at the chart's @ price">@ ${_esc(Number(chainAtPrice).toFixed(2))}</span>` : '') +
        st.map((s, i) => {
          const bid = parseFloat(s.bid) || 0, ask = parseFloat(s.ask) || 0;
          const mid = bid > 0 ? optionMid(bid, ask) : null;
          const at = !atOn ? '' : s._atFor !== chainAtPrice ? '…' : s.at_value == null ? '—' : '$' + Number(s.at_value).toFixed(2);
          const armed = s.strike === armedK;
          return `<button type="button" tabindex="-1" role="option" id="osp-o${i}" aria-selected="${armed}"` +
            ` class="osp-row${i === atm ? ' osp-atm' : ''}${armed ? ' osp-armed' : ''}${i === _ospCur ? ' osp-cur' : ''}" data-osp-idx="${i}"` +
            ` title="Arm the ${_esc(String(s.strike))} ${cp} — same as clicking its chain row">` +
            `<span class="osp-k"><span class="chain-badge ${_esc(s.badge || '')}">${_esc(s.badge || '')}</span> $${_esc(String(s.strike))}</span>` +
            `<span class="osp-r">${mid != null && mid > 0 ? '$' + mid.toFixed(2) : (ask > 0 ? 'ask $' + ask.toFixed(2) : '—')}</span>` +
            (atOn ? `<span class="osp-r osp-at">${at}</span>` : '') + '</button>';
        }).join('') + '</div></div>';
      el.innerHTML = head + body;
      const list = el.querySelector('.osp-list');
      list.setAttribute('aria-activedescendant', `osp-o${_ospCur}`);
      if (_ospCenter) { if (_ospScrollTo(list, atm, 'center')) _ospCenter = false; }   // hidden → retry next render
      else list.scrollTop = keepTop;
      if (hadFocus) list.focus({ preventScroll: true });
    } catch (e) {
      console.warn('[strike picker] render failed:', e && e.message ? e.message : e);
    }
  }
  function _setupStrikePicker() {
    const el = document.getElementById('ordStrikePicker');
    if (!el) return;
    el.addEventListener('click', e => {
      const b = e.target.closest('[data-osp-bias]');
      if (b) {
        const cur = document.getElementById('chainBias')?.value;
        if (b.dataset.ospBias !== cur) document.getElementById(b.dataset.ospBias === 'bullish' ? 'chainBiasCall' : 'chainBiasPut')?.click();
        return;
      }
      const list = el.querySelector('.osp-list');
      if (e.target.closest('[data-osp-atm]')) {
        if (list && _ospAtm >= 0) { _ospSetCur(list, _ospAtm); _ospScrollTo(list, _ospAtm, 'center'); list.focus({ preventScroll: true }); }
        return;
      }
      const r = e.target.closest('[data-osp-idx]');
      if (r) {
        const i = parseInt(r.dataset.ospIdx, 10);
        _ospCur = i;
        if (list) list.focus({ preventScroll: true });   // keys keep working after a click
        _chainSelectStrike(i);
      }
    });
    el.addEventListener('keydown', e => {
      const list = e.target.closest && e.target.closest('.osp-list');
      if (!list || e.metaKey || e.ctrlKey || e.altKey) return;
      const n = list.querySelectorAll('.osp-row').length;
      if (!n) return;
      let i = _ospCur < 0 ? _ospAtm : _ospCur;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') i += e.key === 'ArrowDown' ? 1 : -1;
      else if (e.key === 'PageDown' || e.key === 'PageUp') i += e.key === 'PageDown' ? 9 : -9;
      else if (e.key === 'Home') i = 0;
      else if (e.key === 'End') i = n - 1;
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault(); e.stopPropagation();
        if (_ospCur >= 0) _chainSelectStrike(_ospCur);
        return;
      } else return;
      e.preventDefault(); e.stopPropagation();
      i = Math.max(0, Math.min(n - 1, i));
      _ospSetCur(list, i);
      _ospScrollTo(list, i, 'nearest');
    });
    el.addEventListener('change', e => {
      if (!e.target.classList.contains('osp-exp')) return;
      const expEl = document.getElementById('chainExpiry');
      if (!expEl || expEl.value === e.target.value) return;
      expEl.value = e.target.value;
      expEl.dispatchEvent(new Event('change'));          // the chain's own expiry handler
    });
  }

  function _srOnKey(e) {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
    if (SR_ && SR_.isTypingTarget(e.target)) return;
    const k = e.key;
    if (k === 'Escape') {
      if (chartFull && !_srOverlayOpen()) _setChartFull(null);    // popovers / modals close first
      return;
    }
    if (_srOverlayOpen() || !SR_) return;
    if ((k === 'f' || k === 'F') && _cockpitVisible()) {
      // F = chart + trading rail, Shift+F = pure full chart; the same key again exits
      const want = e.shiftKey ? 'pure' : 'rail';
      e.preventDefault(); _setChartFull(chartFull === want ? null : want); return;
    }
    if (k !== 'ArrowDown' && k !== 'ArrowUp' && k !== 'Enter') return;
    // the Order-panel strike picker owns the arrow keys / Enter while its list has focus
    if (e.target && e.target.closest && e.target.closest('#ordStrikePicker .osp-list')) return;
    // Enter on a focused button is the browser's click — leave it to the button.
    if (k === 'Enter' && e.target && e.target.closest && e.target.closest('button, a, [role="button"]') &&
        !e.target.closest('.sigv-row')) return;
    let used = false;
    if (signalsMode) used = _srKbdSignals(e);
    else if (_cockpitVisible()) used = _srKbdWatchlist(e);
    if (used) e.preventDefault();
  }
  // Capture on window: runs before the popovers' own Escape handlers close them, so one
  // Esc closes the popover and leaves full chart mode on.
  window.addEventListener('keydown', _srOnKey, true);

  // ── Journal tab ───────────────────────────────────────────────────────────

  function _jEsc(s) {
    if (s == null) return '';
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function _jFmtHold(secs) {
    if (secs == null) return '—';
    const h = Math.floor(secs / 3600);
    const m = Math.floor((secs % 3600) / 60);
    return h > 0 ? h + 'h ' + m + 'm' : m + 'm';
  }

  function _jFmtTidePrem(val) {
    if (val == null) return '—';
    const abs  = Math.abs(val);
    const sign = val >= 0 ? '+' : '−';
    if (abs >= 1e6) return sign + '$' + (abs / 1e6).toFixed(1) + 'M';
    if (abs >= 1e3) return sign + '$' + (abs / 1e3).toFixed(0) + 'K';
    return sign + '$' + abs.toFixed(0);
  }

  function _jShortReason(reason) {
    if (!reason) return '—';
    const map = {
      TAKE_PROFIT_1:           'TP1',
      TAKE_PROFIT_2:           'TP2',
      STOP_HIT:                'SL',
      TRAIL_STOP:              'Trail',
      MANUAL_CLOSE:            'Manual',
      RECONCILED_PHANTOM:      'Phantom',
      RECONCILED_UNKNOWN_EXIT: 'Rcncl',
      RECONCILED_UNKNOWN:      'Rcncl',
      TIME_STOP:               'TimeStop',
      BIAS_FLIP:               'BiasFlip',
    };
    return map[reason] || reason.replace(/_/g, ' ').toLowerCase();
  }

  function _jFillBadge(trade) {
    if (trade.exit_tracking_absent)
      return '<span class="jt-badge jt-badge-absent" title="Predates pnl_log — exit never recorded">absent</span>';
    switch (trade.fill_source) {
      case 'tradier_confirmed':
        return '<span class="jt-badge jt-badge-conf" title="Broker-confirmed">conf</span>';
      case 'estimated':
        return '<span class="jt-badge jt-badge-est" title="Estimated fill">est</span>';
      case 'unavailable':
        return '<span class="jt-badge jt-badge-unav" title="Fill unavailable">unav</span>';
      default:
        return _jEsc(trade.fill_source || '—');
    }
  }

  function _injectJournalToggle() {
    const toggle = document.querySelector('.univ-view-toggle');
    if (!toggle || document.getElementById('journalViewBtn')) return;
    const btn = document.createElement('button');
    btn.className   = 'univ-view-btn';
    btn.id          = 'journalViewBtn';
    btn.textContent = 'Journal';
    toggle.appendChild(btn);
    btn.addEventListener('click', _enterJournalMode);
  }

  function _injectJournalView() {
    if (document.getElementById('journalWrap')) return;
    const uWrap = document.getElementById('universeWrap');
    const wrap  = document.createElement('div');
    wrap.id        = 'journalWrap';
    wrap.className = 'journal-wrap';
    wrap.style.display = 'none';
    wrap.innerHTML =
      '<div class="journal-cal-wrap">' +
        '<div class="journal-nav">' +
          '<button class="journal-nav-btn" id="journalPrev">&#9664;</button>' +
          '<span class="journal-nav-month" id="journalMonthLabel">—</span>' +
          '<button class="journal-nav-btn" id="journalNext">&#9654;</button>' +
          '<span class="journal-nav-loading" id="journalLoading" style="display:none">Loading…</span>' +
        '</div>' +
        '<div class="journal-cal-dow-row">' +
          ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'].map(d =>
            '<div class="journal-cal-dow">' + d + '</div>'
          ).join('') +
        '</div>' +
        '<div id="journalCalGrid" class="journal-cal-grid"></div>' +
      '</div>' +
      '<div id="journalDetail" class="journal-detail">' +
        '<div class="dash-placeholder" style="padding:1.5rem">Click a day to see details</div>' +
      '</div>';
    if (uWrap && uWrap.parentNode) {
      uWrap.parentNode.insertBefore(wrap, uWrap.nextSibling);
    } else {
      const main = document.querySelector('.cmd-main');
      if (main && main.parentNode) main.parentNode.insertBefore(wrap, main.nextSibling);
    }
    document.getElementById('journalPrev').addEventListener('click', () => {
      if (!journalMonth) return;
      const [y, m] = journalMonth.split('-').map(Number);
      const prev   = m === 1 ? (y - 1) + '-12' : y + '-' + String(m - 1).padStart(2, '0');
      loadJournalCalendar(prev);
    });
    document.getElementById('journalNext').addEventListener('click', () => {
      if (!journalMonth) return;
      const [y, m] = journalMonth.split('-').map(Number);
      const next   = m === 12 ? (y + 1) + '-01' : y + '-' + String(m + 1).padStart(2, '0');
      loadJournalCalendar(next);
    });
  }

  function _enterJournalMode() {
    _leaveSignalsMode();
    journalMode  = true;
    universeMode = false;
    flow0dteMode = false;
    const main  = document.querySelector('.cmd-main');
    const uWrap = document.getElementById('universeWrap');
    const jWrap = document.getElementById('journalWrap');
    const fWrap = document.getElementById('flow0dteWrap');
    if (main)  main.style.display  = 'none';
    if (uWrap) uWrap.style.display = 'none';
    if (jWrap) jWrap.style.display = 'flex';
    if (fWrap) fWrap.style.display = 'none';
    document.getElementById('journalViewBtn')?.classList.add('active');
    document.getElementById('cockpitViewBtn')?.classList.remove('active');
    document.getElementById('univViewBtn')?.classList.remove('active');
    document.getElementById('flow0dteViewBtn')?.classList.remove('active');
    if (!journalMonth) {
      const now = new Date();
      journalMonth = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0');
    }
    if (journalCalCache && journalCalCache.month === journalMonth) {
      _renderJournalCalendar(journalCalCache);
    } else {
      loadJournalCalendar(journalMonth);
    }
  }

  async function loadJournalCalendar(month) {
    journalMonth = month;
    const label   = document.getElementById('journalMonthLabel');
    const loading = document.getElementById('journalLoading');
    if (label) {
      const [y, m] = month.split('-').map(Number);
      label.textContent = new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    }
    if (loading) loading.style.display = '';
    const grid = document.getElementById('journalCalGrid');
    if (grid) grid.innerHTML = '<div class="dash-placeholder" style="padding:1rem">Loading…</div>';
    try {
      const data = await apiFetch('/api/journal/calendar?month=' + encodeURIComponent(month));
      journalCalCache = data;
      _renderJournalCalendar(data);
    } catch (err) {
      if (grid) grid.innerHTML = '<div class="dash-placeholder" style="padding:1rem">Could not load calendar</div>';
    } finally {
      if (loading) loading.style.display = 'none';
    }
  }

  function _renderJournalCalendar(data) {
    const grid = document.getElementById('journalCalGrid');
    if (!grid) return;

    const byDate = {};
    (data.days || []).forEach(d => { byDate[d.date] = d; });

    const [y, m]   = (data.month || journalMonth).split('-').map(Number);
    const firstDow = new Date(y, m - 1, 1).getDay();  // 0=Sun
    const lastDay  = new Date(y, m, 0).getDate();

    // Today's ET date approximated as UTC date (close enough for cell highlight)
    const todayStr = new Date().toISOString().slice(0, 10);

    let html = '';

    // Empty cells before day 1
    for (let i = 0; i < firstDow; i++) {
      html += '<div class="journal-cal-cell journal-cal-empty"></div>';
    }

    for (let day = 1; day <= lastDay; day++) {
      const dateStr  = y + '-' + String(m).padStart(2, '0') + '-' + String(day).padStart(2, '0');
      const dow      = (firstDow + day - 1) % 7;
      const isWeekend = dow === 0 || dow === 6;
      const cell     = byDate[dateStr];
      const isToday  = dateStr === todayStr;
      const isSel    = dateStr === journalSelDate;

      let cls = 'journal-cal-cell';
      if (isWeekend)          cls += ' journal-cal-weekend';
      if (!cell)              cls += ' journal-cal-nodata';
      if (cell && cell.trade_count > 0) cls += ' journal-cal-has-trades';
      if (isToday)            cls += ' journal-cal-today';
      if (isSel)              cls += ' journal-cal-selected';

      let inner = '<div class="journal-cal-date">' + day + '</div>';

      if (cell) {
        // Confirmed P&L
        if (cell.confirmed_count > 0) {
          const v   = cell.confirmed_pnl;
          const cls2 = v >= 0 ? 'pos' : 'neg';
          inner += '<div class="journal-cal-pnl ' + cls2 + '">' +
            (v >= 0 ? '+' : '') + '$' + Math.abs(v).toLocaleString('en-US', {maximumFractionDigits: 0}) +
            '<span class="journal-pnl-tag"> ✓</span></div>';
        }
        // Estimated / unverified P&L (estimated + unavailable rows with estimated_pnl)
        const hasEst = (cell.estimated_count || 0) + (cell.unavailable_count || 0) > 0;
        if (hasEst && cell.estimated_pnl != null) {
          const v    = cell.estimated_pnl;
          const cls2 = v >= 0 ? 'pos' : 'neg';
          inner += '<div class="journal-cal-pnl journal-cal-pnl-est ' + cls2 + '">' +
            (v >= 0 ? '+' : '') + '$' + Math.abs(v).toLocaleString('en-US', {maximumFractionDigits: 0}) +
            '<span class="journal-pnl-tag"> ~</span></div>';
        }
        // Trade count
        if (cell.trade_count > 0) {
          inner += '<div class="journal-cal-count">' + cell.trade_count + 't</div>';
        }
        // Context-only day (daily_market exists, no trades)
        if (cell.trade_count === 0 && cell.has_market_context && cell.directive) {
          inner += '<div class="journal-cal-regime">' + _jEsc(cell.directive) + '</div>';
        }
        // Markers
        let markers = '';
        if (cell.has_macro_event)     markers += '<span class="jcal-marker jcal-macro" title="Macro event scheduled">M</span>';
        if (cell.has_unresolved_fill) markers += '<span class="jcal-marker jcal-unresolved" title="Unresolved fill — tracking present but unconfirmed">⚠</span>';
        if (cell.has_tracking_absent) markers += '<span class="jcal-marker jcal-absent" title="Exit tracking absent — predates pnl_log">◦</span>';
        if (markers) inner += '<div class="journal-cal-markers">' + markers + '</div>';
      }

      html += '<div class="' + cls + '" data-date="' + dateStr + '">' + inner + '</div>';
    }

    // Pad final row
    const totalCells = firstDow + lastDay;
    const remainder  = totalCells % 7;
    if (remainder > 0) {
      for (let i = remainder; i < 7; i++) {
        html += '<div class="journal-cal-cell journal-cal-empty"></div>';
      }
    }

    grid.innerHTML = html;

    grid.querySelectorAll('.journal-cal-cell[data-date]').forEach(cellEl => {
      cellEl.addEventListener('click', () => {
        grid.querySelectorAll('.journal-cal-cell').forEach(c => c.classList.remove('journal-cal-selected'));
        cellEl.classList.add('journal-cal-selected');
        journalSelDate = cellEl.dataset.date;
        loadJournalDay(cellEl.dataset.date);
      });
    });
  }

  async function loadJournalDay(dateStr) {
    const detail = document.getElementById('journalDetail');
    if (!detail) return;
    detail.innerHTML = '<div class="dash-placeholder" style="padding:1.5rem">Loading…</div>';
    try {
      const data = await apiFetch('/api/journal/day?date=' + encodeURIComponent(dateStr));
      _renderJournalDay(data);
    } catch (err) {
      detail.innerHTML = '<div class="dash-placeholder" style="padding:1.5rem">Could not load day detail</div>';
    }
  }

  function _renderJournalDay(data) {
    const detail = document.getElementById('journalDetail');
    if (!detail) return;

    const mk = data.market;
    const s  = data.pnl_summary || {};
    const trades = data.trades || [];

    // ── Left column: market state, index vs walls, tide, macro, catalysts ────

    let leftHtml = '';

    if (!mk) {
      leftHtml += '<div class="journal-section"><div class="journal-section-hd">Market Context</div><div class="journal-no-data">No market context recorded for this date</div></div>';
    } else {
      // Market state
      const vix  = mk.vix_close      != null ? mk.vix_close.toFixed(1)                      : (mk.market_state_ok ? '—' : 'not fetched');
      const adv  = mk.breadth_pct_adv != null ? mk.breadth_pct_adv.toFixed(1) + '%'          : (mk.market_state_ok ? '—' : 'not fetched');
      const dir  = mk.directive       || (mk.system_state_ok ? '—' : 'not fetched');
      const reg  = mk.regime_label    || (mk.system_state_ok ? '—' : 'not fetched');
      leftHtml +=
        '<div class="journal-section">' +
          '<div class="journal-section-hd">Market State</div>' +
          '<div class="journal-kv"><span class="journal-kv-lbl">Directive</span><span class="journal-kv-val">' + _jEsc(dir) + '</span></div>' +
          '<div class="journal-kv"><span class="journal-kv-lbl">Regime</span><span class="journal-kv-val">' + _jEsc(reg) + '</span></div>' +
          '<div class="journal-kv"><span class="journal-kv-lbl">VIX</span><span class="journal-kv-val">' + vix + '</span></div>' +
          '<div class="journal-kv"><span class="journal-kv-lbl">Advancing</span><span class="journal-kv-val">' + adv + '</span></div>' +
        '</div>';

      // Index vs walls — flag-aware nulls
      const idxs = [
        { sym: 'SPY', close: mk.spy_close, chg: mk.spy_chg_pct, pw: mk.spy_put_wall, cw: mk.spy_call_wall, band: mk.spy_closed_in_band },
        { sym: 'QQQ', close: mk.qqq_close, chg: mk.qqq_chg_pct, pw: mk.qqq_put_wall, cw: mk.qqq_call_wall, band: mk.qqq_closed_in_band },
        { sym: 'IWM', close: mk.iwm_close, chg: mk.iwm_chg_pct, pw: mk.iwm_put_wall, cw: mk.iwm_call_wall, band: mk.iwm_closed_in_band },
      ];
      let idxRows = '';
      idxs.forEach(ix => {
        const close = mk.index_prices_ok
          ? (ix.close != null ? ix.close.toFixed(2) : '—')
          : 'not fetched';
        const chgStr = mk.index_prices_ok && ix.chg != null
          ? (ix.chg >= 0 ? '+' : '') + ix.chg.toFixed(2) + '%' : '';
        const chgCls = ix.chg != null ? (ix.chg >= 0 ? 'positive' : 'negative') : '';
        const pw = mk.index_gex_ok ? (ix.pw != null ? ix.pw.toFixed(0) : '—') : 'not fetched';
        const cw = mk.index_gex_ok ? (ix.cw != null ? ix.cw.toFixed(0) : '—') : 'not fetched';
        const bandMark = ix.band === 1 ? ' <span class="journal-band-in" title="Closed inside band">✓</span>'
                       : ix.band === 0 ? ' <span class="journal-band-out" title="Closed outside band">✗</span>' : '';
        idxRows +=
          '<div class="journal-idx-row">' +
            '<span class="journal-idx-sym">' + ix.sym + '</span>' +
            '<span class="journal-idx-close">' + close + '</span>' +
            '<span class="journal-idx-chg ' + chgCls + '">' + chgStr + '</span>' +
            '<span class="journal-idx-walls">PW ' + pw + ' · CW ' + cw + bandMark + '</span>' +
          '</div>';
      });
      leftHtml +=
        '<div class="journal-section">' +
          '<div class="journal-section-hd">Index vs Walls</div>' +
          idxRows +
        '</div>';

      // Market tide
      if (mk.tide_ok) {
        const bias = mk.tide_bias || '—';
        leftHtml +=
          '<div class="journal-section">' +
            '<div class="journal-section-hd">Market Tide</div>' +
            '<div class="journal-kv"><span class="journal-kv-lbl">Bias</span><span class="journal-kv-val">' + _jEsc(bias) + '</span></div>' +
            '<div class="journal-kv"><span class="journal-kv-lbl">Net calls</span><span class="journal-kv-val">' + _jFmtTidePrem(mk.tide_call_premium) + '</span></div>' +
            '<div class="journal-kv"><span class="journal-kv-lbl">Net puts</span><span class="journal-kv-val">' + _jFmtTidePrem(mk.tide_put_premium) + '</span></div>' +
          '</div>';
      }
    }

    // Macro events
    if (data.macro_events && data.macro_events.length > 0) {
      let mrows = '';
      data.macro_events.forEach(e => {
        const time = e.scheduled_time ? '<span class="journal-macro-time">' + _jEsc(e.scheduled_time) + '</span> ' : '';
        const est  = e.estimate ? ' · est ' + _jEsc(e.estimate) : '';
        const pri  = e.prior    ? ' · prior ' + _jEsc(e.prior)  : '';
        mrows += '<div class="journal-macro-row">' + time + '<span class="journal-macro-name">' + _jEsc(e.event_name) + '</span><span class="journal-macro-vals">' + est + pri + '</span></div>';
      });
      leftHtml += '<div class="journal-section"><div class="journal-section-hd">Macro Events</div>' + mrows + '</div>';
    }

    // Catalysts — published headlines only, no linking to trades
    if (data.catalysts && data.catalysts.length > 0) {
      let crows = '';
      data.catalysts.forEach(c => {
        let pub = '';
        if (c.published_at) {
          try {
            const dt = new Date(c.published_at);
            pub = dt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'America/New_York' }) + ' ET';
          } catch (_) {}
        }
        const src  = c.source ? '<span class="journal-cat-src">' + _jEsc(c.source) + '</span>' : '';
        const meta = (pub || src) ? '<div class="journal-cat-meta">' + (pub ? '<span class="journal-cat-time">' + pub + '</span>' : '') + src + '</div>' : '';
        crows += '<div class="journal-cat-row">' + meta + '<div class="journal-cat-title">' + _jEsc(c.title) + '</div></div>';
      });
      leftHtml += '<div class="journal-section journal-section-cats"><div class="journal-section-hd">Market Catalysts <span class="journal-section-note">' + data.catalysts.length + ' published</span></div>' + crows + '</div>';
    }

    // ── Right column: P&L summary cards + trade rows ──────────────────────

    // P&L cards — confirmed and estimated are strictly separate
    let pnlCards = '<div class="journal-pnl-cards">';

    if (s.confirmed_count > 0) {
      const v   = s.confirmed_pnl;
      const cls = v >= 0 ? 'positive' : 'negative';
      pnlCards +=
        '<div class="journal-pnl-card journal-pnl-conf">' +
          '<div class="journal-pnl-label">Confirmed</div>' +
          '<div class="journal-pnl-value ' + cls + '">' + (v >= 0 ? '+' : '') + '$' + Math.abs(v).toFixed(2) + '</div>' +
          '<div class="journal-pnl-sub">' + s.confirmed_count + ' trade' + (s.confirmed_count !== 1 ? 's' : '') + ' · broker-verified</div>' +
        '</div>';
    }

    const estTotal = (s.estimated_count || 0) + (s.unavailable_count || 0);
    if (estTotal > 0) {
      const v    = s.estimated_pnl;
      const cls  = v != null ? (v >= 0 ? 'positive' : 'negative') : '';
      const vStr = v != null ? ((v >= 0 ? '+' : '') + '$' + Math.abs(v).toFixed(2)) : 'no figure';
      const parts = [];
      if (s.estimated_count)   parts.push(s.estimated_count + ' estimated');
      if (s.unavailable_count) parts.push(s.unavailable_count + ' unavailable');
      pnlCards +=
        '<div class="journal-pnl-card journal-pnl-est">' +
          '<div class="journal-pnl-label">Estimated / unverified</div>' +
          '<div class="journal-pnl-value ' + cls + '">' + vStr + '</div>' +
          '<div class="journal-pnl-sub">' + parts.join(' · ') + ' · not broker-confirmed</div>' +
        '</div>';
    }

    if (s.tracking_absent_count > 0) {
      const n = s.tracking_absent_count;
      pnlCards +=
        '<div class="journal-pnl-card journal-pnl-absent">' +
          '<div class="journal-pnl-label">Tracking absent</div>' +
          '<div class="journal-pnl-value">—</div>' +
          '<div class="journal-pnl-sub">' + n + ' trade' + (n !== 1 ? 's' : '') + ' · predates pnl_log</div>' +
        '</div>';
    }
    pnlCards += '</div>';

    // Trade rows
    let tradeRows = '';
    if (!trades.length) {
      tradeRows = '<div class="dash-placeholder" style="padding:0.75rem 0">No trades this session</div>';
    } else {
      tradeRows =
        '<div class="journal-trade-hdr">' +
          '<span class="jt-col jt-ticker">Ticker</span>' +
          '<span class="jt-col jt-dir">Dir</span>' +
          '<span class="jt-col jt-strike">Strike</span>' +
          '<span class="jt-col jt-dte">DTE</span>' +
          '<span class="jt-col jt-tier">Tier</span>' +
          '<span class="jt-col jt-pnl">P&amp;L</span>' +
          '<span class="jt-col jt-fill">Fill</span>' +
          '<span class="jt-col jt-reason">Exit</span>' +
          '<span class="jt-col jt-hold">Hold</span>' +
          '<span class="jt-col jt-mfe">MFE%</span>' +
        '</div>';
      trades.forEach(t => {
        const pnlVal = t.realized_pnl != null ? t.realized_pnl : t.estimated_pnl;
        const pnlStr = pnlVal != null ? ((pnlVal >= 0 ? '+' : '') + '$' + Math.abs(pnlVal).toFixed(2)) : '—';
        const pnlCls = pnlVal != null ? (pnlVal >= 0 ? 'positive' : 'negative') : '';
        const dir    = (t.direction || '').toLowerCase().includes('put') ? 'put' : 'call';
        const mfe    = t.mfe_pct != null
          ? t.mfe_pct.toFixed(1) + '%'
          : (t.peak_untracked ? 'untracked' : '—');
        const bfTag  = t.backfilled ? ' <span class="jt-bf" title="Backfilled">bf</span>' : '';
        tradeRows +=
          '<div class="journal-trade-row">' +
            '<span class="jt-col jt-ticker">' + _jEsc(t.ticker || '?') + bfTag + '</span>' +
            '<span class="jt-col jt-dir"><span class="hist-dir ' + dir + '">' + (dir === 'put' ? 'P' : 'C') + '</span></span>' +
            '<span class="jt-col jt-strike">' + (t.strike || '—') + '</span>' +
            '<span class="jt-col jt-dte">' + (t.dte != null ? t.dte : '—') + '</span>' +
            '<span class="jt-col jt-tier">' + _jEsc(t.tier || '—') + '</span>' +
            '<span class="jt-col jt-pnl ' + pnlCls + '">' + pnlStr + '</span>' +
            '<span class="jt-col jt-fill">' + _jFillBadge(t) + '</span>' +
            '<span class="jt-col jt-reason">' + _jEsc(_jShortReason(t.exit_reason)) + '</span>' +
            '<span class="jt-col jt-hold">' + _jFmtHold(t.hold_seconds) + '</span>' +
            '<span class="jt-col jt-mfe">' + mfe + '</span>' +
          '</div>';
      });
    }

    detail.innerHTML =
      '<div class="journal-detail-inner">' +
        '<div class="journal-detail-left">' + leftHtml + '</div>' +
        '<div class="journal-detail-right">' +
          '<div class="journal-section">' + pnlCards + '</div>' +
          '<div class="journal-section journal-section-trades">' + tradeRows + '</div>' +
        '</div>' +
      '</div>';
  }

  // ── Boot ──────────────────────────────────────────────────────────────────

  init();
})();
