// chart-protect.js — protective stop / TP lines on the cockpit chart (Phase 5).
//
// Data   GET  /api/orders/protective-lines?ticker=      every 30 s, on ticker change, and after
//                                                       any order / position change (noteOrders /
//                                                       notePositions from dashboard.js)
//        POST /api/orders/protective-lines/preview      on drag release (admin)
//        POST /api/orders/protective-lines/commit       on Confirm (admin)
//        GET  /api/orders/tick-table                    once — drag label rounding
//
// Lines are STOCK levels mapped from each leg's option premium (server: BS solve with IV from the
// live option mid; vendor IV as the fallback). Always labelled "≈": the map assumes IV holds and
// Tradier's trigger semantics (bid vs last) are not known.
//   live-mid IV        solid line, draggable (admin, OCO bracket legs)
//   vendor-IV fallback dashed line, draggable
//   premium-only       no stock line (no IV / < 30 trading min / unsolvable): tag at the axis
//   stale quote (>20s) grey line, not draggable
//   bot-held level     dim dotted line labelled "bot", read-only
//   0DTE after 14:30   shaded ± band around the line
// Broker-held lines (and bands) extend the price autoscale so they are never off-screen.
// Every line is keyed to its position (contract + lot) and labelled with strike + side first:
// "630C Stop 692.50 · broker $0.64", "600P TP 681.20 …", scale-in lots "630C L2 Stop …". Calls: stop
// red / TP green; puts: stop orange / TP teal (a put's stop sits ABOVE price, a call's below — both
// render, autoscale and drag the same way: the premium ↔ stock map is per contract).
//
// Drag (admin, draggable legs): grab within 6 px of a line; the line follows the pointer and a
// live label shows the locally computed premium (Black-Scholes with the server's σ / T) rounded
// with the tick table (stops down, TPs up). Esc cancels. Release → preview → confirm modal (old →
// new premium, est stock level, mark, est P/L, refusal reason; Confirm disabled when refused) →
// commit → the line snaps to the broker's returned leg. Error → reason shown, line snaps back.
// version_changed → lines refreshed, user told the bracket changed.
//
// Entry line: each position's entry as a stock level (stock price at entry when recorded, else the
// entry premium mapped like the legs), blue dotted, read-only, axis label only (no title, nothing
// rides on it). The Exit control lives in the position strip above the chart (js/cockpit-strip.js).
//
// Stock anchors + drift (server: tradebot/core/bracket_anchors.py): when the user's STOCK level for
// a leg is known (TP level picked at arm, or a dragged line) the line sits at that level and reads
// "Stop 692.50 · broker $0.64 · now ≈ $0.58" — broker premium vs the model premium at that level
// now. Axis label amber + "⚠" when they differ by > 10 % (server drift.warn). Re-sync (strip
// button, resync()) recomputes both legs from the anchors; nothing changes orders automatically.
//
// Option est. (legend toggle, default on when a contract is armed or held): line labels append
// "now ≈ $X · ±Y%" (vs the entry premium), live while dragging; legendEst() feeds the crosshair
// legend; estimates()/state() feed the strip. Same model as the projection grid (σ back-solved from
// the mid on the trading-time basis; T = now for the grid's "Now" column, T_close for its "Close").
// Armed contracts: GET /api/orders/option-model (admin) every 30 s and on every strike switch.
//
// Pop-out (chart.html) runs this read-only (init({readOnly:true})). Display + order entry only
// through the endpoints above; nothing here talks to the broker directly. Errors log with a
// [protect] prefix and never propagate into the cockpit.

(() => {
  'use strict';

  const TAG        = '[protect]';
  const REFRESH_MS = 30_000;
  const HIT_PX     = 6;
  const MIN_MOVE_PX = 2;
  const DEFAULT_TICKS = [{ below: 3.0, tick: 0.05 }, { below: null, tick: 0.10 }];
  const STYLE = {
    entry: '#60a5fa',
    drift: '#f59e0b',
    stop: '#ef4444', tp: '#22c55e',                       // calls
    stopPut: '#f97316', tpPut: '#2dd4bf',                 // puts: distinct hue, same stop/TP meaning
    stopBot: 'rgba(239,68,68,0.55)', tpBot: 'rgba(34,197,94,0.55)',
    stopBotPut: 'rgba(249,115,22,0.55)', tpBotPut: 'rgba(45,212,191,0.55)',
    stale: '#6b7280',
    bandStop: 'rgba(239,68,68,0.10)', bandTp: 'rgba(34,197,94,0.10)',
    bandEdgeStop: 'rgba(239,68,68,0.35)', bandEdgeTp: 'rgba(34,197,94,0.35)',
    bandStopPut: 'rgba(249,115,22,0.10)', bandTpPut: 'rgba(45,212,191,0.10)',
    bandEdgeStopPut: 'rgba(249,115,22,0.35)', bandEdgeTpPut: 'rgba(45,212,191,0.35)',
    drag: '#fbbf24',
  };
  const LS = { solid: 0, dotted: 1, dashed: 2 };

  let deps = { apiFetch: null, apiPost: null, readOnly: false, toast: null, esc: null };
  let ticker = null;
  let data = null;               // last GET payload for `ticker`
  let seq = 0;
  let timer = null;
  let lines = [];                // [{pl, leg, pos, price}]
  let entries = [];              // [{pl, pos, price}] entry lines (read-only)
  let selectedPid = null;        // the strip's position (S / B / Esc target)
  let armed = null;              // {ticker, option_symbol, strike, expiry, direction, label, mid}
  let armedModel = null;         // option-model payload for `armed`
  let armedSeq = 0, armedTimer = null;
  let estPref = null;            // null = auto (on); true / false = legend toggle
  const listeners = new Set();   // strip etc.: called after data / selection / armed changes
  let attachedTo = null;         // candles series the band primitive is attached to
  let band = null;
  let drag = null;               // {line, startPrice, startY, price, moved}
  let modal = null;              // {line, pending, done}
  let ticks = DEFAULT_TICKS;
  let ordSig = '', posSig = '';
  let bound = false;

  const _num = v => { const n = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(n) ? n : null; };
  const _el = id => document.getElementById(id);
  const _esc = s => (deps.esc ? deps.esc(s) : String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  const $ = n => (n == null ? '—' : '$' + Number(n).toFixed(2));
  function _safe(fn, what) {
    return function (...a) {
      try { return fn.apply(this, a); } catch (e) { console.warn(TAG, what + ' failed:', e && e.message ? e.message : e); }
    };
  }
  function _lwc() { return window.CockpitChart && window.CockpitChart._lwc ? window.CockpitChart._lwc() : null; }

  // ── pricing (mirrors engine/options/projection.bs_*; display only — the server re-prices) ──
  function _erf(x) {                                   // Abramowitz-Stegun 7.1.26, |err| < 1.5e-7
    const s = x < 0 ? -1 : 1; x = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * x);
    const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
    return s * y;
  }
  const _ncdf = x => 0.5 * (1 + _erf(x / Math.SQRT2));
  function bsPrice(m, S) {
    if (!m || !m.sigma || !(S > 0)) return null;
    const K = m.strike, T = m.T, sig = m.sigma, r = m.r || 0;
    const intr = m.is_call ? Math.max(S - K, 0) : Math.max(K - S, 0);
    if (!(T > 0)) return intr;
    const d1 = (Math.log(S / K) + (r + 0.5 * sig * sig) * T) / (sig * Math.sqrt(T));
    const d2 = d1 - sig * Math.sqrt(T);
    const px = m.is_call ? S * _ncdf(d1) - K * Math.exp(-r * T) * _ncdf(d2)
                         : K * Math.exp(-r * T) * _ncdf(-d2) - S * _ncdf(-d1);
    return Math.max(px, intr);
  }
  function tickAt(p) {
    for (const r of ticks) if (r.below == null || p < r.below - 1e-9) return r.tick;
    return 0.10;
  }
  function roundLeg(leg, p) {                          // stops round down, TPs round up
    const t = tickAt(p);
    const v = leg === 'stop' ? Math.floor(p / t + 1e-9) * t : Math.ceil(p / t - 1e-9) * t;
    return Math.round(v * 100) / 100;
  }

  // ── band primitive (0DTE late-day ± range) ────────────────────────────────────
  class BandPrim {
    constructor() { this.bands = []; this._p = null; }
    attached(p) { this._p = p; }
    detached() { this._p = null; }
    updateAllViews() {}
    // Unlike level lines, a position's protective levels stretch the autoscale range so a stop
    // or TP is never off-screen. Uses the lines' committed prices (l.price is not moved by a
    // drag), so the axis does not chase the pointer mid-drag.
    autoscaleInfo() {
      const ps = [];
      for (const l of lines) if (l.leg.source !== 'bot' && l.price > 0) ps.push(l.price);
      for (const b of this.bands) ps.push(b.lo, b.hi);
      if (!ps.length) return null;
      return { priceRange: { minValue: Math.min(...ps), maxValue: Math.max(...ps) } };
    }
    set(b) { this.bands = b; if (this._p) this._p.requestUpdate(); }
    paneViews() {
      const self = this;
      return [{ zOrder: () => 'bottom', renderer: () => ({ draw() {}, drawBackground(t) { self._draw(t); } }) }];
    }
    _draw(target) {
      if (!this._p || !this.bands.length) return;
      const s = this._p.series;
      target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
        const W = mediaSize.width;
        for (const b of this.bands) {
          const y1 = s.priceToCoordinate(b.hi), y2 = s.priceToCoordinate(b.lo);
          if (y1 == null || y2 == null) continue;
          const top = Math.min(y1, y2), h = Math.max(1, Math.abs(y2 - y1));
          ctx.fillStyle = b.fill;
          ctx.fillRect(0, top, W, h);
          ctx.strokeStyle = b.edge; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
          ctx.beginPath(); ctx.moveTo(0, top + 0.5); ctx.lineTo(W, top + 0.5);
          ctx.moveTo(0, top + h - 0.5); ctx.lineTo(W, top + h - 0.5); ctx.stroke();
          ctx.setLineDash([]);
        }
      });
    }
  }

  // ── labels ──────────────────────────────────────────────────────────────────
  function _short(pos) {                                // "12/18 600C"
    const c = String(pos.contract || '');
    return c.split(' ').slice(1).join(' ') || c;
  }
  const _f2 = v => (v == null ? '—' : Number(v).toFixed(2));
  const _isPut = pos => String(pos.direction || '').toLowerCase() === 'put';
  // "630C" / "600P" (+ " L2" for the 2nd lot of a scale-in) — leads every line label
  function _sideTag(pos) {
    let k = pos.side_label;
    if (!k) { const last = String(pos.contract || '').split(' ').pop(); k = /\d[CP]$/.test(last) ? last : ''; }
    return k + (pos.lots > 1 ? ' L' + pos.lot : '');
  }
  function _pct(v, base) {
    if (v == null || !(base > 0)) return '';
    const x = (v / base - 1) * 100;
    return (x >= 0 ? '+' : '−') + Math.abs(x).toFixed(0) + '%';
  }
  function estOn() { return estPref == null ? true : estPref; }
  function _lineStock(leg) { return leg.anchor_stock != null ? leg.anchor_stock : leg.est_stock; }
  // "Stop 692.50 · broker $0.64 · now ≈ $0.58"   (anchored; amber ⚠ when drifted)
  // "Stop ≈ 692.10 · broker $0.64"               (no anchor: the premium's mapped level)
  // dragging: "Stop 690.00 · → $0.55 · now ≈ $0.55 · −54%"  (→ = tick-rounded order price)
  function _title(leg, pos, multi, stockOverride, premOverride) {
    const name = leg.leg === 'stop' ? 'Stop' : 'TP';
    const dragging = stockOverride != null;
    const anchored = !dragging && leg.anchor_stock != null;
    const S = dragging ? stockOverride : _lineStock(leg);
    const warn = anchored && leg.drift && leg.drift.warn;
    const tag = _sideTag(pos);
    let t = (warn ? '⚠ ' : '') + (tag ? tag + ' ' : '') + (leg.source === 'bot' ? 'bot ' : '') + name
      + (anchored || dragging ? ' ' : ' ≈ ') + _f2(S);
    t += dragging ? ' · → ' + $(premOverride)
                  : ' · ' + (leg.source === 'broker' ? 'broker ' : '') + $(leg.premium);
    // Kept short on purpose (several positions' lines share the pane): the model premium only
    // where it says something — anchored legs (drift vs broker) and while dragging (+ ±% vs entry).
    // An unanchored leg sits at the premium's own mapped level, so model = broker there.
    let v = null;
    if (anchored && leg.drift) v = leg.drift.model_premium;
    else if (dragging) v = bsPrice(pos.model, S);
    if (v != null) t += ' · now ≈ ' + $(v);
    if (v != null && dragging) { const pc = _pct(v, _num(pos.entry_price)); if (pc) t += ' · ' + pc; }
    if (leg.band && stockOverride == null) {
      t += ' ±' + ((leg.band.hi - leg.band.lo) / 2).toFixed(2);
    }
    if (multi && !tag) t += ' · ' + _short(pos);
    if (leg.reliability === 'stale' && stockOverride == null) t += ' · stale';
    return t;
  }
  function _style(leg, pos) {
    const isStop = leg.leg === 'stop';
    const put = !!pos && _isPut(pos);
    const drift = leg.anchor_stock != null && leg.drift && leg.drift.warn;
    if (leg.source === 'bot') {
      return { color: isStop ? (put ? STYLE.stopBotPut : STYLE.stopBot) : (put ? STYLE.tpBotPut : STYLE.tpBot),
               lineStyle: LS.dotted, lineWidth: 1 };
    }
    if (leg.reliability === 'stale') return { color: STYLE.stale, lineStyle: leg.iv_source === 'vendor_iv' ? LS.dashed : LS.solid, lineWidth: 1 };
    const color = isStop ? (put ? STYLE.stopPut : STYLE.stop) : (put ? STYLE.tpPut : STYLE.tp);
    return { color, lineStyle: leg.reliability === 'vendor_iv' ? LS.dashed : LS.solid,
             lineWidth: leg.draggable ? 2 : 1,
             axisLabelColor: drift ? STYLE.drift : color, axisLabelTextColor: drift ? '#111827' : '#ffffff' };
  }

  // ── render ──────────────────────────────────────────────────────────────────
  function _clearLines(candles) {
    for (const l of lines.concat(entries)) { try { (candles || l.series).removePriceLine(l.pl); } catch (_) { /* gone */ } }
    lines = [];
    entries = [];
  }

  function _tagsEl() {
    const L = _lwc();
    if (!L || !L.host) return null;
    const body = L.host.parentElement;
    let el = body.querySelector(':scope > .cp-tags');
    if (!el) {
      el = document.createElement('div');
      el.className = 'cp-tags';
      body.appendChild(el);
    }
    return el;
  }

  function _render() {
    const L = _lwc();
    if (!L || !L.candles) return;
    const candles = L.candles;
    if (attachedTo !== candles) {
      band = new BandPrim();
      try { candles.attachPrimitive(band); attachedTo = candles; } catch (e) { console.warn(TAG, 'band attach failed', e); }
    }
    _clearLines(candles);
    const tagsEl = _tagsEl();
    const tags = [];
    const bands = [];
    const rows = data && data.ticker === ticker ? data.positions || [] : [];
    const multi = rows.length > 1;
    for (const pos of rows) {
      if (pos.error) tags.push({ cls: 'cp-tag-err', text: _short(pos) + ' · orders unreadable', title: pos.error });
      for (const leg of pos.legs || []) {
        if (leg.est_stock == null) {
          tags.push({ cls: 'cp-tag-' + leg.leg + (leg.source === 'bot' ? ' cp-tag-bot' : '') + (_isPut(pos) ? ' cp-tag-put' : ''),
                      text: (_sideTag(pos) ? _sideTag(pos) + ' ' : '') + (leg.source === 'bot' ? 'bot ' : '')
                            + (leg.leg === 'stop' ? 'Stop ' : 'TP ') + $(leg.premium) + ' · premium only',
                      title: leg.premium_only_reason || leg.not_draggable_reason || 'no stock-level mapping' });
          continue;
        }
        const st = _style(leg, pos);
        const at = _lineStock(leg);
        const pl = candles.createPriceLine({
          price: at, color: st.color, lineWidth: st.lineWidth, lineStyle: st.lineStyle,
          axisLabelVisible: true, title: _title(leg, pos, multi),       // LWC hides the title without it
          ...(st.axisLabelColor ? { axisLabelColor: st.axisLabelColor, axisLabelTextColor: st.axisLabelTextColor } : {}),
        });
        lines.push({ pl, leg, pos, price: at, series: candles, multi });
        if (leg.band) {
          const P = _isPut(pos) ? 'Put' : '';
          bands.push({ lo: leg.band.lo, hi: leg.band.hi,
                       fill: leg.leg === 'stop' ? STYLE['bandStop' + P] : STYLE['bandTp' + P],
                       edge: leg.leg === 'stop' ? STYLE['bandEdgeStop' + P] : STYLE['bandEdgeTp' + P] });
        }
      }
    }
    for (const pos of rows) {
      const es = _num(pos.entry_stock);
      if (es == null) continue;
      const pl = candles.createPriceLine({           // thin line + axis label only
        price: es, color: STYLE.entry, lineWidth: 1, lineStyle: LS.dotted, axisLabelVisible: true, title: '',
      });
      entries.push({ pl, pos, price: es, series: candles });
    }
    if (band) band.set(bands);
    _fixSelection();
    _notify();
    if (tagsEl) {
      tagsEl.innerHTML = tags.map(t => `<span class="cp-tag ${t.cls}" title="${_esc(t.title || '')}">${_esc(t.text)}</span>`).join('');
      tagsEl.hidden = !tags.length;
    }
  }

  // ── data ────────────────────────────────────────────────────────────────────
  async function _load() {
    if (!ticker || !deps.apiFetch) return;
    const my = ++seq, t = ticker;
    let r;
    try {
      r = await deps.apiFetch('/api/orders/protective-lines?ticker=' + encodeURIComponent(t));
    } catch (e) {
      if (e && e.status === 404) return;            // backend without the route — quiet
      console.warn(TAG, 'load failed:', e && e.message ? e.message : e);
      return;
    }
    if (my !== seq || t !== ticker) return;
    if (drag || modal) { data = r; return; }        // don't yank a line mid-edit; render after
    data = r;
    _render();
  }

  async function _loadTicks() {
    if (!deps.apiFetch) return;
    try {
      const r = await deps.apiFetch('/api/orders/tick-table');
      if (r && Array.isArray(r.table) && r.table.length) ticks = r.table;
    } catch (_) { /* keep the default table — same values */ }
  }

  function _replacePosition(p) {
    if (!data || !p) return;
    const i = (data.positions || []).findIndex(x => x.position_id === p.position_id);
    if (i >= 0) data.positions[i] = p;
  }

  // ── drag ────────────────────────────────────────────────────────────────────
  function _paneY(e) {
    const L = _lwc();
    if (!L || !L.host) return null;
    const rect = L.host.getBoundingClientRect();
    const y = e.clientY - rect.top, x = e.clientX - rect.left;
    let mainH = null, axisW = 0;
    try { mainH = L.chart.panes()[0].getHeight(); } catch (_) { /* older LWC */ }
    try { axisW = L.chart.priceScale('right').width(); } catch (_) { /* ignore */ }
    if (y < 0 || (mainH != null && y > mainH)) return null;
    if (x < 0 || x > rect.width - axisW + 2) return null;
    return y;
  }

  function _hit(e) {
    if (deps.readOnly || modal) return null;
    const y = _paneY(e);
    if (y == null) return null;
    const L = _lwc();
    let best = null, bestD = HIT_PX + 0.01;
    for (const l of lines) {
      if (!l.leg.draggable) continue;
      const ly = L.candles.priceToCoordinate(l.price);
      if (ly == null) continue;
      const d = Math.abs(ly - y);
      if (d < bestD) { best = l; bestD = d; }
    }
    return best;
  }

  function _labelEl() {
    const L = _lwc();
    const body = L.host.parentElement;
    let el = body.querySelector(':scope > .cp-drag-label');
    if (!el) { el = document.createElement('div'); el.className = 'cp-drag-label'; body.appendChild(el); }
    return el;
  }

  function _dragPreview(l, S) {
    const prem = bsPrice(l.pos.model, S);
    const rounded = prem != null ? roundLeg(l.leg.leg, prem) : null;
    return { prem, rounded };
  }

  function _onDown(e) {
    if (e.button !== 0) return;
    const l = _hit(e);
    if (!l) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    const L = _lwc();
    drag = { line: l, startPrice: l.price, startY: e.clientY, price: l.price, moved: false };
    try { L.chart.applyOptions({ handleScroll: false, handleScale: false }); } catch (_) { /* ignore */ }
    if (window.CockpitChart && window.CockpitChart.suppressClick) window.CockpitChart.suppressClick(800);
    L.host.style.cursor = 'ns-resize';
    _dragMove(e);
  }

  function _dragMove(e) {
    if (!drag) return;
    const L = _lwc();
    const rect = L.host.getBoundingClientRect();
    const y = Math.max(0, Math.min(rect.height, e.clientY - rect.top));
    const p = L.candles.coordinateToPrice(y);
    if (p == null || !(p > 0)) return;
    if (Math.abs(e.clientY - drag.startY) >= MIN_MOVE_PX) drag.moved = true;
    drag.price = Math.round(p * 100) / 100;
    const l = drag.line;
    const { prem, rounded } = _dragPreview(l, drag.price);
    l.pl.applyOptions({ price: drag.price, color: STYLE.drag,
                        title: _title(l.leg, l.pos, l.multi, drag.price, rounded) });
    const lab = _labelEl();
    lab.hidden = false;
    lab.innerHTML = `<b>${_esc(_sideTag(l.pos))} ${l.leg.leg === 'stop' ? 'Stop' : 'TP'} ≈ ${$(drag.price)}</b>`
      + `<span>${$(l.leg.premium)} → ${rounded != null ? $(rounded) : '—'}`
      + (prem != null ? ` · now ≈ ${$(prem)}${_pct(prem, _num(l.pos.entry_price)) ? ' · ' + _pct(prem, _num(l.pos.entry_price)) : ''}` : '')
      + `</span>`
      + (prem != null && rounded != null && Math.abs(prem - rounded) > 0.004
         ? `<em>${prem.toFixed(3)} rounds ${l.leg.leg === 'stop' ? 'down' : 'up'}</em>` : '')
      + `<em>Esc cancels</em>`;
    const by = L.host.parentElement.getBoundingClientRect();
    lab.style.top = Math.max(2, y + (rect.top - by.top) - 58) + 'px';          // just above the pointer
    lab.style.left = Math.max(4, e.clientX - by.left + 14) + 'px';
  }

  function _endDrag(restore) {
    const L = _lwc();
    if (L) {
      try { L.chart.applyOptions({ handleScroll: true, handleScale: { axisPressedMouseMove: { price: true, time: true },
                                                                    axisDoubleClickReset: { price: true, time: true } } }); } catch (_) { /* ignore */ }
      L.host.style.cursor = '';
      const lab = L.host.parentElement.querySelector(':scope > .cp-drag-label');
      if (lab) lab.hidden = true;
    }
    const d = drag;
    drag = null;
    if (restore && d) _render();                     // snap back to the server's legs
    return d;
  }

  function _onUp(e) {
    if (!drag) return;
    e.preventDefault(); e.stopPropagation();
    const d = _endDrag(false);
    if (!d.moved || Math.abs(d.price - d.startPrice) < 0.005) { _render(); return; }
    _openModal(d.line, d.price);
  }

  function _onMove(e) {
    if (drag) { e.preventDefault(); _dragMove(e); return; }
    if (modal || deps.readOnly) return;
    const L = _lwc();
    if (!L || !L.host) return;
    const l = _hit(e);
    L.host.style.cursor = l ? 'ns-resize' : '';
    L.host.title = l ? `Drag to move the ${_sideTag(l.pos)} ${l.leg.leg === 'stop' ? 'stop' : 'TP'} (≈ stock level; edits that position's broker order only)` : '';
  }

  function _onKey(e) {
    if (e.key !== 'Escape') return;
    if (drag) { e.preventDefault(); _endDrag(true); return; }
    if (modal && !modal.pending) { e.preventDefault(); _closeModal(true); }
  }

  // ── confirm modal ───────────────────────────────────────────────────────────
  function _modalEl() {
    let el = _el('cpModal');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'cpModal';
    el.className = 'dash-modal-overlay cp-modal';
    el.style.display = 'none';
    el.innerHTML = `<div class="dash-modal-card" role="dialog" aria-modal="true" aria-labelledby="cpModalTitle">
      <div class="dash-modal-title" id="cpModalTitle"></div>
      <div class="dash-modal-body" id="cpModalBody"></div>
      <div class="dash-modal-actions">
        <button class="dash-modal-btn dash-modal-btn-cancel" id="cpModalCancel">Cancel</button>
        <button class="dash-modal-btn dash-modal-btn-ok danger" id="cpModalOk" disabled>Confirm — modify at broker</button>
      </div>
      <div class="dash-modal-status" id="cpModalStatus"></div></div>`;
    document.body.appendChild(el);
    _el('cpModalCancel').addEventListener('click', _safe(() => { if (!modal || !modal.pending) _closeModal(true); }, 'cancel'));
    _el('cpModalOk').addEventListener('click', _safe(_commit, 'commit'));
    el.addEventListener('click', _safe(ev => { if (ev.target === el && modal && !modal.pending) _closeModal(true); }, 'overlay'));
    return el;
  }

  function _status(msg, cls) {
    const s = _el('cpModalStatus');
    if (!s) return;
    s.textContent = msg || '';
    s.className = 'dash-modal-status' + (cls ? ' ' + cls : '');
  }

  function _fmtPl(v) {
    if (v == null) return '—';
    return (v < 0 ? '−$' : '+$') + Math.abs(v).toFixed(2);
  }

  function _modalBody(l, pv, S) {
    const leg = l.leg, pos = l.pos;
    const name = leg.leg === 'stop' ? 'stop' : 'TP';
    const qty = leg.qty || pos.qty;
    const m = pv ? pv.mark || {} : {};
    const ivTxt = pos.model && pos.model.iv_source === 'vendor_iv' ? 'vendor IV (fallback)' : 'IV from the live option mid';
    if (!pv) {
      return `<div class="cp-mrow"><span>Stock level</span><b>≈ ${$(S)}</b></div><div class="cp-mnote">Checking the rules…</div>`;
    }
    const ref = pv.refusal;
    return `
      <div class="cp-mrow"><span>Premium</span><b>${$(pv.current_premium)} → ${$(pv.rounded_premium)}</b>
        <small>${pv.premium != null ? 'model ' + Number(pv.premium).toFixed(3) + ', ' + (leg.leg === 'stop' ? 'stops round down' : 'TPs round up') : ''}</small></div>
      <div class="cp-mrow"><span>Est. stock level</span><b>≈ ${$(pv.est_stock != null ? pv.est_stock : S)}</b>
        <small>was ≈ ${$(pv.current_est_stock)}</small></div>
      <div class="cp-mrow"><span>Option mark</span><b>bid ${$(m.bid)} · ask ${$(m.ask)}</b>
        <small>${m.mid != null ? 'mid ' + $(m.mid) : ''}${m.age_s != null ? ' · ' + Math.round(m.age_s) + 's old' : ''}</small></div>
      <div class="cp-mrow"><span>Est. P/L at level</span><b class="${pv.est_pl < 0 ? 'cp-neg' : 'cp-pos'}">${_fmtPl(pv.est_pl)}</b>
        <small>${qty || '?'} contract${qty === 1 ? '' : 's'} vs entry ${$(pos.entry_price)}</small></div>
      ${ref ? `<div class="cp-refusal"><b>Refused:</b> ${_esc(ref.message || ref.code)}</div>` : ''}
      <div class="cp-mnote">≈ Approximate: the stock level is mapped with ${ivTxt} and today's time to expiry.
        The broker order is on the option premium; Tradier may trigger the ${name} on bid or last.
        Edited in place (no cancel).</div>`;
  }

  async function _openModal(l, S) {
    const el = _modalEl();
    modal = { line: l, stock: S, preview: null, pending: true };
    _el('cpModalTitle').textContent = `Move ${l.leg.leg === 'stop' ? 'Stop' : 'TP'} — ${l.pos.contract}` +
      (l.pos.lots > 1 ? ` (lot ${l.pos.lot}/${l.pos.lots})` : '');
    _el('cpModalBody').innerHTML = _modalBody(l, null, S);
    _el('cpModalOk').disabled = true;
    _status('');
    el.style.display = 'flex';
    let pv = null;
    try {
      pv = await deps.apiPost('/api/orders/protective-lines/preview',
                              { position_id: l.pos.position_id, leg: l.leg.leg, stock_price: S });
    } catch (e) {
      if (!modal) return;
      modal.pending = false;
      const d = e && e.data && e.data.detail ? e.data.detail : (e && e.message) || 'preview failed';
      _el('cpModalBody').innerHTML = _modalBody(l, null, S).replace('Checking the rules…', '');
      _status('Preview failed: ' + (typeof d === 'string' ? d : JSON.stringify(d)), 'error');
      return;
    }
    if (!modal) return;
    modal.preview = pv;
    modal.pending = false;
    _el('cpModalBody').innerHTML = _modalBody(l, pv, S);
    _el('cpModalOk').disabled = !!pv.refusal || pv.rounded_premium == null;
    _el('cpModalOk').title = pv.refusal ? (pv.refusal.message || pv.refusal.code) : '';
  }

  function _closeModal(snapBack) {
    const el = _el('cpModal');
    if (el) el.style.display = 'none';
    modal = null;
    if (snapBack) _render();
  }

  function _failedLegsText(fl) {
    return (fl || []).map(f => `${String(f.leg || '').toUpperCase()} leg ${f.order_id}: ${f.error}`).join('; ');
  }

  async function _commit() {
    if (!modal || modal.pending || !modal.preview || modal.preview.refusal) return;
    const l = modal.line, pv = modal.preview;
    modal.pending = true;
    _el('cpModalOk').disabled = true;
    _el('cpModalCancel').disabled = true;
    _status('Sending to broker…');
    let r;
    try {
      r = await deps.apiPost('/api/orders/protective-lines/commit', {
        position_id: l.pos.position_id, leg: l.leg.leg,
        premium: pv.rounded_premium, version: l.pos.version, stock_price: modal.stock,
      });
    } catch (e) {
      _el('cpModalCancel').disabled = false;
      modal.pending = false;
      const d = e && e.data && e.data.detail ? e.data.detail : (e && e.message) || 'commit failed';
      const txt = typeof d === 'string' ? d : JSON.stringify(d);
      if (/^version_changed/.test(txt)) {
        _status('The bracket changed at the broker since this chart read it — lines refreshed. Drag again if needed.', 'warn');
        data = null; _render(); _load();
      } else {
        _status('Not changed: ' + txt, 'error');
        _render();                                   // snap back
      }
      return;
    }
    _el('cpModalCancel').disabled = false;
    modal.pending = false;
    if (r && r.position) _replacePosition(r.position);
    _render();                                       // snap to the broker's returned leg
    const res = (r && r.result) || {};
    if (r && r.ok) {
      _status(res.message || 'Updated at the broker', 'ok');
      setTimeout(() => { if (modal && !modal.pending) _closeModal(false); }, 1500);
      if (deps.onCommitted) deps.onCommitted(r);
    } else {
      const fl = _failedLegsText(res.failed_legs);
      _status((res.error || 'Broker rejected the change') + (fl && !(res.error || '').includes(fl) ? ' — ' + fl : ''), 'error');
    }
  }


  // ── selection / armed contract / estimates (strip, legend, shortcuts) ────────
  function _openRows() {
    const rows = data && data.ticker === ticker ? data.positions || [] : [];
    return rows.filter(p => p.state === 'open' || p.state === 'closing_pending');
  }
  function _fixSelection() {
    const rows = _openRows();
    if (!rows.some(p => p.position_id === selectedPid)) selectedPid = rows.length ? rows[0].position_id : null;
  }
  function _notify() {
    for (const fn of listeners) { try { fn(); } catch (e) { console.warn(TAG, 'listener', e && e.message); } }
  }
  function _selectedRow() {
    return _openRows().find(p => p.position_id === selectedPid) || null;
  }
  // The contract the estimates describe: the selected held position on this ticker, else the
  // armed contract (same ticker, model loaded). basis = what ±% is measured against.
  function _focus() {
    const pos = _selectedRow();
    if (pos && pos.model && pos.model.sigma) {
      return { kind: 'held', label: String(pos.contract || _short(pos)), model: pos.model, basis: _num(pos.entry_price), basisName: 'entry' };
    }
    if (armed && armed.ticker === ticker && armedModel && armedModel.model && armedModel.model.sigma) {
      const q = armedModel.quote || {};
      const mid = _num(armed.mid) || _num(q.mid);
      return { kind: 'armed', label: armed.label, model: armedModel.model, basis: mid, basisName: 'mid' };
    }
    return null;
  }
  function estimate(S, f) {
    f = f || _focus();
    if (!f || !(S > 0)) return null;
    const now = bsPrice(f.model, S);
    const close = f.model.T_close != null ? bsPrice({ ...f.model, T: f.model.T_close }, S) : null;
    return { contract: f.label, kind: f.kind, now, close, pct: now != null ? _pct(now, f.basis) : '',
             basis: f.basis, basisName: f.basisName };
  }

  async function _loadArmed() {
    if (!armed || !deps.apiFetch) return;
    const my = ++armedSeq, a = armed;
    let r;
    try {
      r = await deps.apiFetch('/api/orders/option-model?ticker=' + encodeURIComponent(a.ticker)
        + '&option_symbol=' + encodeURIComponent(a.option_symbol) + '&strike=' + encodeURIComponent(a.strike)
        + '&expiry=' + encodeURIComponent(a.expiry) + '&direction=' + encodeURIComponent(a.direction));
    } catch (e) {
      if (!(e && (e.status === 403 || e.status === 404))) console.warn(TAG, 'option model failed:', e && e.message ? e.message : e);
      return;
    }
    if (my !== armedSeq || !armed || armed.option_symbol !== a.option_symbol) return;
    armedModel = r;
    _notify();
  }

  // ── bind ────────────────────────────────────────────────────────────────────
  function _bind() {
    if (bound) return;
    const L = _lwc();
    if (!L || !L.host) return;
    bound = true;
    // capture phase: a grab on a line never reaches the chart (no pan, no "@ price" click)
    L.host.addEventListener('pointerdown', _safe(_onDown, 'drag start'), true);
    L.host.addEventListener('mousedown', _safe(e => { if (drag) { e.stopPropagation(); e.preventDefault(); } }, 'mousedown'), true);
    window.addEventListener('pointermove', _safe(_onMove, 'drag move'), true);
    window.addEventListener('pointerup', _safe(_onUp, 'drag end'), true);
    window.addEventListener('pointercancel', _safe(() => { if (drag) _endDrag(true); }, 'drag cancel'), true);
    window.addEventListener('keydown', _safe(_onKey, 'key'), true);
  }

  const api = {
    init: _safe(function (d) {
      deps = { ...deps, ...(d || {}) };
      _loadTicks();
      if (!timer) timer = setInterval(_safe(() => { if (!document.hidden) _load(); }, 'poll'), REFRESH_MS);
      document.addEventListener('visibilitychange', _safe(() => { if (!document.hidden) _load(); }, 'visibility'));
    }, 'init'),

    setTicker: _safe(function (t) {
      const next = t ? String(t).toUpperCase() : null;
      if (next === ticker) return;
      if (drag) _endDrag(false);
      if (modal && !modal.pending) _closeModal(false);
      ticker = next;
      data = null;
      ordSig = ''; posSig = '';
      _bind();
      _render();
      if (ticker) _load();
    }, 'setTicker'),

    refresh: _safe(function () { _load(); }, 'refresh'),

    // ── strip / legend / shortcuts ──
    onChange(fn) { if (typeof fn === 'function') listeners.add(fn); },
    // Open positions on the chart's ticker (protective-lines rows) + the strip's selection.
    state() {
      return { ticker, isAdmin: !!(data && data.is_admin), readOnly: !!deps.readOnly,
               positions: _openRows(), selectedPid, armed, armedModel, estOn: estOn(),
               estAvailable: !!_focus() };
    },
    select: _safe(function (pid) {
      if (_openRows().some(p => p.position_id === pid) && pid !== selectedPid) { selectedPid = pid; _notify(); }
    }, 'select'),
    selected() { return _selectedRow(); },
    // dashboard.js armContract / disarm. Same symbol → mid update only; a new strike re-fetches.
    setArmed: _safe(function (a) {
      if (!a) {
        if (!armed) return;
        armed = null; armedModel = null; armedSeq++;
        if (armedTimer) { clearInterval(armedTimer); armedTimer = null; }
        _notify(); return;
      }
      const t = String(a.ticker || '').toUpperCase();
      if (armed && armed.option_symbol === a.option_symbol) { armed = { ...armed, ...a, ticker: t }; _notify(); return; }
      armed = { ...a, ticker: t };
      armedModel = null;
      estPref = null;                                // default on for each newly armed contract
      if (!armedTimer) armedTimer = setInterval(_safe(() => { if (armed && !document.hidden) _loadArmed(); }, 'armed poll'), REFRESH_MS);
      _notify();
      _loadArmed();
    }, 'setArmed'),
    setEst: _safe(function (on) { estPref = !!on; _render(); _notify(); }, 'setEst'),
    estOn,
    estimate,
    // Crosshair legend line: "@ 692.50 → 12/19 630C ≈ $1.42 (+18%) · now". null = nothing armed/held.
    legendEst(S) {
      const f = _focus();
      if (!f) return null;
      const e = estimate(S, f);
      return { on: estOn(), text: e && e.now != null
        ? `@ ${_f2(S)} → ${e.contract} ≈ ${$(e.now)}${e.pct ? ' (' + e.pct + ')' : ''} · now`
        : null,
        title: e && e.close != null ? `by close ≈ ${$(e.close)} · ±% vs ${e.basisName} ${$(e.basis)} · same model as the projection grid`
                                     : `±% vs ${f.basisName} · same model as the projection grid (Now column)` };
    },
    // Manual re-sync of the selected (or given) position's OCO from its stock levels.
    resync: async function (pid) {
      const pos = _openRows().find(p => p.position_id === (pid || selectedPid));
      if (!pos) throw new Error('no position');
      try {
        const r = await deps.apiPost('/api/orders/protective-lines/resync', { position_id: pos.position_id, version: pos.version });
        if (r && r.position) _replacePosition(r.position);
        _render();
        if (deps.onCommitted) deps.onCommitted(r);
        return r;
      } finally {
        _load();
      }
    },

    // Working orders from dashboard.js' /api/orders/working poll: refresh when anything on this
    // ticker's contracts changes (fill, cancel, re-price, re-protect).
    noteOrders: _safe(function (orders) {
      if (!ticker || !Array.isArray(orders)) return;
      const syms = new Set(((data && data.positions) || []).map(p => p.option_symbol));
      const sig = orders.filter(o => syms.has(o.option_symbol) || String(o.option_symbol || '').startsWith(ticker))
        .map(o => [o.id, o.status, o.price, o.stop_price, o.quantity].join(':')).sort().join('|');
      if (sig !== ordSig) { const first = ordSig === ''; ordSig = sig; if (!first) _load(); }
    }, 'noteOrders'),

    // Positions pushes (ws): refresh when this ticker's positions open / close / resize / relayer.
    notePositions: _safe(function (list) {
      if (!ticker || !Array.isArray(list)) return;
      const sig = list.filter(p => String(p.ticker || '').toUpperCase() === ticker)
        .map(p => [p.position_id, p.contracts_open, p.exit_layer, p.state].join(':')).sort().join('|');
      if (sig !== posSig) { const first = posSig === ''; posSig = sig; if (!first) _load(); }
    }, 'notePositions'),

    // Read-only state for the dev harness.
    _debug() {
      return {
        ticker, dragging: !!drag, modal: modal ? { pending: modal.pending, refusal: modal.preview && modal.preview.refusal } : null,
        lines: lines.map(l => ({ pos: l.pos.position_id, leg: l.leg.leg, source: l.leg.source, price: l.price,
                                 draggable: l.leg.draggable, reliability: l.leg.reliability,
                                 y: (_lwc() && _lwc().candles) ? _lwc().candles.priceToCoordinate(l.price) : null,
                                 opts: l.pl.options() })),
        bands: band ? band.bands.slice() : [],
        entries: entries.map(e => ({ pos: e.pos.position_id, price: e.price, title: e.pl.options().title })),
        selectedPid, armed, armedModel: !!armedModel, estOn: estOn(),
        tags: Array.from(document.querySelectorAll('.cp-tags .cp-tag')).map(x => x.textContent),
      };
    },
    _bsPrice: bsPrice,
    _roundLeg: roundLeg,
  };

  window.CockpitProtect = api;
})();
