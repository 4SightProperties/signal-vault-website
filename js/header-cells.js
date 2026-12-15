// js/header-cells.js — SPY / QQQ / VIX market cells in the regime strip.
// DISPLAY ONLY: nothing here feeds signals, V6, exits or the regime cell. Colors follow
// the market convention for everyone (SPY/QQQ up = green, VIX up = red), never a position.
//
// Data:
//   /api/header-cells (60 s, regime cadence) → prior close, daily ATR, today's session
//     series, 10m/1h cloud bands, MTF (1h/1d 5/12 + 34/50 edges) + GEX level candidates.
//   ws {type:"header_tick"} (~1 s) → live SPY / QQQ (Polygon stream) and VIX (Tradier 5 s).
// Round-number levels depend on the live price and are generated here.
//
// The pure rules (levels, near-level, crossings, divergence, VIX band, slope, cloud
// state) are exported for node tests (dev/header-cells.test.js).
(function (root) {
  'use strict';

  // ── constants (one place) ────────────────────────────────────────────────
  const C = {
    STOCK_ROUND_STEP: 5,          // SPY/QQQ round levels every $5 …
    STOCK_ROUND_HEAVY: 10,        // … $10 multiples weighted heavier
    STOCK_ROUND_SPAN_ATR: 3,      // generate rounds within ±3 daily ATR of price
    VIX_ROUND_MIN: 18,            // VIX: every whole number at/above this …
    VIX_LOW_ROUNDS: [15, 10],     // … and only these below it
    VIX_HEAVY_STEP: 5,            // 20 / 25 / 30 … weighted heavier
    VIX_HEAVY_FROM: 20,
    VIX_ROUND_MAX_ABOVE: 12,      // generate whole numbers up to price + 12
    // Near-level outline (+ amber line + tag). Turns on within the tight threshold and, with
    // hysteresis, stays on until price is back beyond the loose one. Replay results for
    // 2026-12-14 are in trading_system/HEADER_MARKET_CELLS.md.
    // Spacing-based: the threshold depends on the level's type, not one band for all.
    NEAR_ROUND_USD: 0.50,         // SPY/QQQ round numbers: within $0.50
    NEAR_LEVEL_ATR: 0.04,         // SPY/QQQ cloud + GEX levels: within 0.04 × daily ATR
    NEAR_VIX_PTS: 0.10,           // VIX, every level: within 0.10 points
    NEAR_OFF_MULT: 1.5,           // hysteresis release = on-threshold × this (only when NEAR_HYSTERESIS)
    NEAR_HYSTERESIS: false,
    NEAR_EXCLUDE: ['1h 5/12'],    // never trigger the outline (still drawn + listed in the popover)
    NEAR_HEAVY_ONLY: false,       // outline only heavy levels ($10 / 20-25-30 rounds, 34/50, 1d, GEX walls/flip)
    NEAR_FALLBACK_PCT: 0.0005,    // SPY/QQQ cloud/GEX levels when ATR is unknown (× price)
    // Chart near-price emphasis (js/chart.js reads this): any level / zone band within
    // NEAR_EMPHASIS_ATR × daily ATR of the live price gets a brighter tag + thicker line.
    // Deliberately separate from NEAR_LEVEL_ATR (0.04, tuned for how often the header outline
    // fires): the chart emphasis is visual only and wider. Decided 2026-12-15.
    NEAR_EMPHASIS_ATR: 0.10,
    CROSS_TAG_MS: 5 * 60e3,       // "above/below <level>" shows for 5 min after a cross
    VIX_BANDS: [                  // upper bounds, exclusive except the last named band
      { name: 'calm',     below: 15 },
      { name: 'normal',   below: 20 },
      { name: 'elevated', atMost: 25 },
      { name: 'stressed' },
    ],
    DIV_WINDOW_MS: 15 * 60e3,     // SPY vs VIX direction window
    DIV_SPY_MIN_PCT: 0.05,        // moves smaller than this are "no direction"
    DIV_VIX_MIN_PCT: 0.5,
    SLOPE_WINDOW_MS: 5 * 60e3,    // arrow: last ~5 min
    SLOPE_FLAT_ATR: 0.04,         // SPY/QQQ |Δ5m| < 0.04 ATR → flat
    SLOPE_STEEP_ATR: 0.15,        //               ≥ 0.15 ATR → steep
    SLOPE_FLAT_VIX_PCT: 0.4,      // VIX |Δ5m %|
    SLOPE_STEEP_VIX_PCT: 1.5,
    TICK_STALE_MS: 60e3,          // ws tick older than this → fall back to REST price
    BUFFER_MS: 20 * 60e3,         // live tick memory (slope + divergence)
    GEX_STALE_MIN: 20,
    KIND_RANK: { gex: 3, mtf: 2, round: 1 },
  };
  const SYMS = ['SPY', 'QQQ', 'VIX'];
  const isVix = s => s === 'VIX';

  // ── pure rules ───────────────────────────────────────────────────────────
  function fmtLevel(p) {
    return Math.abs(p - Math.round(p)) < 1e-9 ? String(Math.round(p)) : p.toFixed(2);
  }

  function roundLevels(sym, price, atr) {
    const out = [];
    if (!(price > 0)) return out;
    if (isVix(sym)) {
      const top = Math.ceil(price) + C.VIX_ROUND_MAX_ABOVE;
      for (let n = C.VIX_ROUND_MIN; n <= top; n++) {
        out.push({ id: 'r_' + n, name: String(n), price: n, kind: 'round',
          weight: n >= C.VIX_HEAVY_FROM && n % C.VIX_HEAVY_STEP === 0 ? 2 : 1 });
      }
      C.VIX_LOW_ROUNDS.forEach(n => {
        if (n < C.VIX_ROUND_MIN) out.push({ id: 'r_' + n, name: String(n), price: n, kind: 'round', weight: 1 });
      });
      return out.sort((a, b) => a.price - b.price);
    }
    const step = C.STOCK_ROUND_STEP;
    const span = atr > 0 ? atr * C.STOCK_ROUND_SPAN_ATR : price * 0.03;
    for (let n = Math.floor((price - span) / step) * step; n <= price + span + step; n += step) {
      if (n <= 0) continue;
      out.push({ id: 'r_' + n, name: String(n), price: n, kind: 'round',
        weight: n % C.STOCK_ROUND_HEAVY === 0 ? 2 : 1 });
    }
    return out;
  }

  // Merge levels at the same price (e.g. CW 705 on the 705 round): keep the more
  // specific kind's name (gex > mtf > round) and the heavier weight.
  function mergeLevels(list, eps) {
    const sorted = list.filter(l => l && Number.isFinite(l.price)).slice().sort((a, b) => a.price - b.price);
    const out = [];
    sorted.forEach(l => {
      const prev = out[out.length - 1];
      if (prev && Math.abs(prev.price - l.price) <= eps) {
        const keep = (C.KIND_RANK[l.kind] || 0) > (C.KIND_RANK[prev.kind] || 0) ? { ...l } : prev;
        keep.weight = Math.max(prev.weight || 1, l.weight || 1);
        keep.also = [...(prev.also || []), ...(keep === prev ? [l.name] : [prev.name])];
        out[out.length - 1] = keep;
      } else out.push({ ...l });
    });
    return out;
  }

  function allLevels(sym, price, atr, candidates) {
    const eps = isVix(sym) ? 0.005 : 0.01;
    return mergeLevels([...roundLevels(sym, price, atr), ...(candidates || [])], eps);
  }

  function nearestAboveBelow(levels, price) {
    let above = null, below = null;
    levels.forEach(l => {
      if (l.price > price) { if (!above || l.price < above.price) above = l; }
      else if (!below || l.price > below.price) below = l;
    });
    return { above, below };
  }

  // Near threshold for one level. edge 'on' turns the outline on; 'off' is the hysteresis
  // release (on × NEAR_OFF_MULT). VIX: fixed points. SPY/QQQ: rounds in dollars, cloud /
  // GEX levels in ATR (a merged level uses the kind it kept: gex > mtf > round).
  function nearThreshold(sym, price, atr, edge, level) {
    let t;
    if (isVix(sym)) t = C.NEAR_VIX_PTS;
    else if (level && level.kind === 'round') t = C.NEAR_ROUND_USD;
    else t = atr > 0 ? atr * C.NEAR_LEVEL_ATR : price * C.NEAR_FALLBACK_PCT;
    return edge === 'off' ? t * C.NEAR_OFF_MULT : t;
  }

  const thrOf = (thr, l) => typeof thr === 'function' ? thr(l) : thr;

  // Level within thr of price: closest wins; at equal distance the heavier one.
  function nearLevel(levels, price, thr) {
    let best = null;
    levels.forEach(l => {
      const d = Math.abs(l.price - price);
      if (d > thrOf(thr, l) + 1e-9) return;
      if (!best || d < best.d - 1e-9 || (Math.abs(d - best.d) <= 1e-9 && (l.weight || 1) > (best.l.weight || 1))) best = { l, d };
    });
    return best ? best.l : null;
  }

  function tagText(l) {
    return l.kind === 'round' ? l.name : `${l.name} ${fmtLevel(l.price)}`;
  }

  // Levels that may trigger the outline: excluded names drop out (a merged level only when
  // every name it carries is excluded, so a round under the 1h 5/12 still counts), and
  // with NEAR_HEAVY_ONLY only heavy levels remain.
  function outlineCandidates(levels, opts) {
    const o = opts || C, ex = o.NEAR_EXCLUDE || [];
    return levels.filter(l => {
      if (o.NEAR_HEAVY_ONLY && !((l.weight || 1) > 1)) return false;
      const names = [l.name, ...(l.also || [])];
      return !names.every(n => ex.includes(n));
    });
  }

  // Crossing memory per symbol: state = {sides: {id: 'above'|'below'}, last: {level, dir, t}}.
  // A crossing is a side flip of a level that was already known; new level ids are
  // only recorded. Returns the tag to show: near-level first, else a <5-min-old cross.
  // thrOn / thrOff: a number, or a function level → threshold (per-kind spacing).
  // Near: on within thrOn; with hysteresis the held level stays on until beyond thrOff
  // (a closer level inside thrOn takes the tag over without the outline going off).
  function updateTag(state, levels, price, thrOn, thrOff, now, opts) {
    const sides = state.sides || (state.sides = {});
    levels.forEach(l => {
      const side = price > l.price ? 'above' : price < l.price ? 'below' : null;
      if (!side) return;
      const prev = sides[l.id];
      if (prev && prev !== side) state.last = { level: l, dir: side, t: now };
      sides[l.id] = side;
    });
    const o = opts || C;
    const cands = outlineCandidates(levels, o);
    let near = nearLevel(cands, price, thrOn);
    if (!near && o.NEAR_HYSTERESIS && state.held) {
      const h = cands.find(l => l.id === state.held);
      if (h && Math.abs(h.price - price) <= thrOf(thrOff, h) + 1e-9) near = h;
    }
    state.held = near ? near.id : null;
    if (near) return { kind: 'near', level: near, text: tagText(near) };
    if (state.last && now - state.last.t < C.CROSS_TAG_MS) {
      return { kind: 'cross', level: state.last.level, text: `${state.last.dir} ${tagText(state.last.level)}` };
    }
    if (state.last) state.last = null;
    return null;
  }

  function vixBand(v) {
    for (const b of C.VIX_BANDS) {
      if (b.below != null && v < b.below) return b.name;
      if (b.atMost != null && v <= b.atMost) return b.name;
      if (b.below == null && b.atMost == null) return b.name;
    }
    return null;
  }

  // Percent change over windowMs from a time-sorted [[tMs, price], …] buffer. Uses the
  // last point at/before now−window; if the buffer starts later but covers ≥60 % of the
  // window, its first point. Otherwise null (not enough history).
  function changeOver(buf, now, windowMs) {
    if (!buf || buf.length < 2) return null;
    const target = now - windowMs;
    let base = null;
    for (let i = buf.length - 1; i >= 0; i--) { if (buf[i][0] <= target) { base = buf[i]; break; } }
    if (!base && now - buf[0][0] >= windowMs * 0.6) base = buf[0];
    if (!base || !(base[1] > 0)) return null;
    const last = buf[buf.length - 1][1];
    return { pct: (last - base[1]) / base[1] * 100, abs: last - base[1] };
  }

  function divergence(spyPct, vixPct) {
    if (spyPct == null || vixPct == null) return 'unknown';
    const s = Math.abs(spyPct) >= C.DIV_SPY_MIN_PCT ? Math.sign(spyPct) : 0;
    const v = Math.abs(vixPct) >= C.DIV_VIX_MIN_PCT ? Math.sign(vixPct) : 0;
    if (!s || !v) return 'quiet';
    return s === v ? 'divergent' : 'normal';
  }

  function slope(sym, chg, atr) {
    if (!chg) return { dir: 'flat', steep: false, known: false };
    let mag, flat, steep;
    if (isVix(sym)) { mag = Math.abs(chg.pct); flat = C.SLOPE_FLAT_VIX_PCT; steep = C.SLOPE_STEEP_VIX_PCT; }
    else if (atr > 0) { mag = Math.abs(chg.abs) / atr; flat = C.SLOPE_FLAT_ATR; steep = C.SLOPE_STEEP_ATR; }
    else { mag = Math.abs(chg.pct); flat = 0.03; steep = 0.12; }
    if (mag < flat) return { dir: 'flat', steep: false, known: true };
    return { dir: chg.abs > 0 ? 'up' : 'down', steep: mag >= steep, known: true };
  }

  // Price vs both clouds of a timeframe: above both = bull, below both = bear, else mixed.
  function cloudState(price, tfBands) {
    const a = tfBands && tfBands['5_12'], b = tfBands && tfBands['34_50'];
    if (!a || !b || !(price > 0)) return 'na';
    if (price > a.high && price > b.high) return 'bull';
    if (price < a.low && price < b.low) return 'bear';
    return 'mixed';
  }

  // ── state ────────────────────────────────────────────────────────────────
  const S = {};      // sym -> {data, tick, buf: [[ms, p]], tagState, view}
  SYMS.forEach(s => { S[s] = { data: null, tick: null, buf: [], tagState: {} }; });
  let pop = null, popSym = null, nowFn = () => Date.now();

  function livePrice(sym, now) {
    const st = S[sym];
    if (st.tick && now - st.tick.t * 1000 <= C.TICK_STALE_MS) return { p: st.tick.p, src: 'live' };
    if (st.data && st.data.price != null) return { p: st.data.price, src: 'rest' };
    return null;
  }

  function mergedBuffer(sym) {
    const st = S[sym];
    const ser = (st.data && st.data.series || []).map(([s, p]) => [s * 1000, p]);
    const firstTick = st.buf.length ? st.buf[0][0] : Infinity;
    return ser.filter(x => x[0] < firstTick).concat(st.buf);
  }

  function compute(sym, now) {
    const st = S[sym], d = st.data;
    const lp = livePrice(sym, now);
    if (!d || !lp) return { sym, price: lp && lp.p, ready: false };
    const price = lp.p, atr = d.atr;
    const levels = allLevels(sym, price, atr, d.levels);
    const nb = nearestAboveBelow(levels, price);
    const thr = l => nearThreshold(sym, price, atr, 'on', l), thrOff = l => nearThreshold(sym, price, atr, 'off', l);
    const buf = mergedBuffer(sym);
    const chg5 = changeOver(buf, now, C.SLOPE_WINDOW_MS);
    const tag = updateTag(st.tagState, levels, price, thr, thrOff, now);
    const v = {
      sym, ready: true, price, src: lp.src, atr, levels, thr, thrOff, tag,
      above: nb.above, below: nb.below,
      dayPct: d.prior_close ? (price - d.prior_close) / d.prior_close * 100 : null,
      slope: slope(sym, chg5, atr),
      clouds: { '10m': cloudState(price, d.clouds && d.clouds['10m']), '1h': cloudState(price, d.clouds && d.clouds['1h']) },
      series: buf, gex: d.gex,
    };
    if (isVix(sym)) {
      v.band = vixBand(price);
      const spy = S.SPY.data ? changeOver(mergedBuffer('SPY'), now, C.DIV_WINDOW_MS) : null;
      const vix = changeOver(buf, now, C.DIV_WINDOW_MS);
      v.spy15 = spy && spy.pct; v.vix15 = vix && vix.pct;
      v.div = divergence(v.spy15, v.vix15);
    }
    return v;
  }

  // ── rendering ────────────────────────────────────────────────────────────
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const upCls = (sym, x) => x > 0 ? (isVix(sym) ? 'hc-neg' : 'hc-pos') : x < 0 ? (isVix(sym) ? 'hc-pos' : 'hc-neg') : 'hc-flat';
  const ARROW = { up: ['↗', '↑'], down: ['↘', '↓'], flat: ['→', '→'] };
  const W = 120, H = 30;

  function sparkSvg(v) {
    const pts = v.series.filter(x => x[1] > 0);
    const now = nowFn();
    if (!pts.length || pts[pts.length - 1][0] < now - 1000) pts.push([now, v.price]);
    else pts[pts.length - 1] = [pts[pts.length - 1][0], v.price];
    const lines = [v.above, v.below].filter(Boolean);
    const ys = pts.map(p => p[1]).concat(lines.map(l => l.price));
    let lo = Math.min(...ys), hi = Math.max(...ys);
    if (hi - lo < 1e-9) { hi += 0.5; lo -= 0.5; }
    const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
    const t0 = pts[0][0], t1 = Math.max(pts[pts.length - 1][0], t0 + 1);
    const X = t => ((t - t0) / (t1 - t0) * (W - 4) + 1).toFixed(1);
    const Y = p => ((hi - p) / (hi - lo) * (H - 2) + 1).toFixed(1);
    const near = v.tag && v.tag.kind === 'near' ? v.tag.level : null;
    let s = `<svg class="hc-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">`;
    lines.forEach(l => {
      const isNear = near && near.id === l.id;
      s += `<line class="hc-lv${isNear ? ' hc-lv-near' : ''}${l.weight > 1 ? ' hc-lv-heavy' : ''}${l.stale ? ' hc-lv-stale' : ''}"` +
        ` x1="0" x2="${W}" y1="${Y(l.price)}" y2="${Y(l.price)}" vector-effect="non-scaling-stroke"/>`;
    });
    const path = pts.map((p, i) => (i ? 'L' : 'M') + X(p[0]) + ' ' + Y(p[1])).join('');
    const dir = v.dayPct == null ? 0 : v.dayPct;
    s += `<path class="hc-line ${upCls(v.sym, dir)}" d="${path}" vector-effect="non-scaling-stroke"/>`;
    const lx = X(pts[pts.length - 1][0]), ly = Y(v.price);
    s += `<line class="hc-dotp" x1="${lx}" x2="${lx}" y1="${ly}" y2="${ly}" vector-effect="non-scaling-stroke"/>`;
    return s + '</svg>';
  }

  const LINK_WHOLE = '<svg viewBox="0 0 14 10" aria-hidden="true"><rect x="1" y="2.5" width="7" height="5" rx="2.5"/><rect x="6" y="2.5" width="7" height="5" rx="2.5"/></svg>';
  const LINK_BROKEN = '<svg viewBox="0 0 14 10" aria-hidden="true"><rect x="0.5" y="2.5" width="5.5" height="5" rx="2.5"/><rect x="8" y="2.5" width="5.5" height="5" rx="2.5"/><path d="M6.8 1.2 L7.2 3 M7.2 7 L6.8 8.8"/></svg>';

  function cellHtml(sym) {
    return `<div class="hc-main"><span class="hc-sym">${sym}</span><span class="hc-px">—</span>` +
      `<span class="hc-arrow"></span><span class="hc-chg"></span></div>` +
      `<div class="hc-spark"><span class="hc-tag"></span></div>` +
      `<div class="hc-side"><span class="hc-dot" data-tf="10m"></span><span class="hc-dot" data-tf="1h"></span></div>` +
      (isVix(sym) ? `<span class="hc-link"></span>` : '');
  }

  function renderCell(cell, v) {
    const sym = v.sym;
    const px = cell.querySelector('.hc-px'), ar = cell.querySelector('.hc-arrow'), ch = cell.querySelector('.hc-chg');
    cell.classList.toggle('hc-nodata', !v.ready);
    if (!v.ready) {
      px.textContent = v.price != null ? v.price.toFixed(2) : '—';
      ar.textContent = ''; ch.textContent = '';
      return;
    }
    cell.classList.toggle('hc-rest', v.src !== 'live');
    px.textContent = v.price.toFixed(2);
    const sl = v.slope;
    ar.textContent = ARROW[sl.dir][sl.steep ? 1 : 0];
    ar.className = 'hc-arrow ' + (sl.dir === 'flat' ? 'hc-flat' : upCls(sym, sl.dir === 'up' ? 1 : -1)) + (sl.steep ? ' hc-steep' : '');
    ar.title = sl.known ? `last ~5 min: ${sl.dir}${sl.steep ? ' (fast)' : ''}` : 'not enough history yet';
    ch.textContent = v.dayPct == null ? '' : (v.dayPct >= 0 ? '+' : '') + v.dayPct.toFixed(2) + '%';
    ch.className = 'hc-chg ' + upCls(sym, v.dayPct || 0);

    const spark = cell.querySelector('.hc-spark');
    const tagEl = spark.querySelector('.hc-tag');
    spark.innerHTML = sparkSvg(v);
    spark.appendChild(tagEl);
    tagEl.textContent = v.tag ? v.tag.text + (v.tag.level.stale ? ' (stale)' : '') : '';
    tagEl.className = 'hc-tag' + (v.tag ? ' hc-tag-' + v.tag.kind : '');
    cell.classList.toggle('hc-near', !!(v.tag && v.tag.kind === 'near'));

    cell.querySelectorAll('.hc-dot').forEach(d => { d.className = 'hc-dot hc-c-' + v.clouds[d.dataset.tf]; });
    if (isVix(sym)) {
      ['calm', 'normal', 'elevated', 'stressed'].forEach(b => cell.classList.toggle('hc-band-' + b, v.band === b));
      const ln = cell.querySelector('.hc-link');
      const broken = v.div === 'divergent';
      ln.innerHTML = broken ? LINK_BROKEN : LINK_WHOLE;
      ln.className = 'hc-link hc-link-' + v.div;
    }
    if (popSym === sym && pop && pop.classList.contains('visible')) pop.innerHTML = popHtml(v);
  }

  const CLOUD_WORDS = { bull: 'bullish — price above both clouds (5/12 and 34/50)',
    bear: 'bearish — price below both clouds', mixed: 'mixed — price inside or between the clouds',
    na: 'not available' };
  const VIX_CLOUD_NOTE = { bull: '(VIX rising — shown red)', bear: '(VIX falling — shown green)' };
  const BAND_WORDS = { calm: 'calm (< 15)', normal: 'normal (15–20)', elevated: 'elevated (20–25)', stressed: 'stressed (> 25)' };
  const fmtPct = x => x == null ? 'n/a' : (x >= 0 ? '+' : '') + x.toFixed(2) + '%';

  function popHtml(v) {
    if (!v.ready) return `<div class="hc-pop-hd">${v.sym}</div><div class="hc-pop-row">Waiting for data…</div>`;
    const sym = v.sym;
    let h = `<div class="hc-pop-hd">${sym} ${v.price.toFixed(2)} <span class="${upCls(sym, v.dayPct || 0)}">${fmtPct(v.dayPct)}</span>` +
      `${v.src !== 'live' ? ' <span class="hc-pop-dim">(not live — last REST price)</span>' : ''}</div>`;
    const sorted = v.levels.slice().sort((a, b) => b.price - a.price);
    const ai = sorted.findIndex(l => l.price <= v.price);
    const above = (ai < 0 ? sorted : sorted.slice(0, ai)).slice(-4);
    const below = (ai < 0 ? [] : sorted.slice(ai)).slice(0, 4);
    const alias = l => {
      const a = (l.also || []).filter(n => n !== fmtLevel(l.price) && n !== l.name);
      return a.length ? ` <span class="hc-pop-dim">(also ${esc(a.join(', '))})</span>` : '';
    };
    const row = l => {
      const d = l.price - v.price;
      const extra = isVix(sym) ? `${fmtPct(d / v.price * 100)}` : `${fmtPct(d / v.price * 100)}${v.atr ? ` · ${(d / v.atr >= 0 ? '+' : '') + (d / v.atr).toFixed(2)} ATR` : ''}`;
      const near = !!(v.tag && v.tag.kind === 'near' && v.tag.level.id === l.id);
      return `<div class="hc-pop-lv${near ? ' hc-pop-near' : ''}${l.stale ? ' hc-pop-dim' : ''}"><span>${esc(tagText(l))}${alias(l)}</span>` +
        `<span>${(d >= 0 ? '+' : '') + d.toFixed(2)} · ${extra}${l.stale ? ' · stale' : ''}</span></div>`;
    };
    h += '<div class="hc-pop-sec">Nearby levels</div>' + above.map(row).join('') +
      `<div class="hc-pop-lv hc-pop-px"><span>price</span><span>${v.price.toFixed(2)}</span></div>` + below.map(row).join('');
    h += `<div class="hc-pop-note">Outline: within ${isVix(sym) ? C.NEAR_VIX_PTS.toFixed(2) + ' pts of any level'
        : '$' + C.NEAR_ROUND_USD.toFixed(2) + ' of a round number, ' + C.NEAR_LEVEL_ATR + ' × ATR (±' + v.thr({ kind: 'gex' }).toFixed(2) + ') of a cloud/GEX level'}` +
      `${C.NEAR_HYSTERESIS ? `; off beyond ×${C.NEAR_OFF_MULT}` : ''}` +
      `${C.NEAR_EXCLUDE.length ? '; ' + esc(C.NEAR_EXCLUDE.join(', ')) + ' never triggers it' : ''}` +
      `${C.NEAR_HEAVY_ONLY ? '; heavy levels only' : ''}.</div>`;
    if (v.tag) h += `<div class="hc-pop-row">Tag: <b>${esc(v.tag.text)}</b>${v.tag.kind === 'cross' ? ' (crossed within the last 5 min)' : ''}</div>`;
    if (!isVix(sym)) {
      const g = v.gex || {};
      h += '<div class="hc-pop-sec">GEX</div>' + (g.available
        ? `<div class="hc-pop-row${g.stale ? ' hc-pop-warn' : ''}">Updated ${g.age_s != null ? Math.round(g.age_s / 60) + ' min ago' : 'at unknown time'}${g.stale ? ` — stale (> ${C.GEX_STALE_MIN} min)` : ''}</div>`
        : `<div class="hc-pop-row hc-pop-dim">${g.locked ? 'GEX levels are an Elite feature' : 'No GEX levels available'}</div>`);
    }
    h += '<div class="hc-pop-sec">Clouds</div>' +
      ['10m', '1h'].map(tf => `<div class="hc-pop-row">${tf}: ${CLOUD_WORDS[v.clouds[tf]]}` +
        (isVix(sym) && VIX_CLOUD_NOTE[v.clouds[tf]] ? ` <span class="hc-pop-dim">${VIX_CLOUD_NOTE[v.clouds[tf]]}</span>` : '') + '</div>').join('');
    if (isVix(sym)) {
      h += `<div class="hc-pop-sec">VIX band</div><div class="hc-pop-row">${BAND_WORDS[v.band]}</div>`;
      const DIV = {
        normal: 'Normal: SPY and VIX moved in opposite directions over the last ~15 min.',
        divergent: 'Divergence: SPY and VIX moved the same way over the last ~15 min (both up or both down) — the reverse of their usual relationship.',
        quiet: 'No clear direction: at least one of them moved less than the noise floor (SPY 0.05%, VIX 0.5%).',
        unknown: 'Not enough history yet to compare the last 15 min.',
      };
      h += `<div class="hc-pop-sec">SPY ↔ VIX</div><div class="hc-pop-row">SPY ${fmtPct(v.spy15)} · VIX ${fmtPct(v.vix15)} (15 min)</div>` +
        `<div class="hc-pop-row${v.div === 'divergent' ? ' hc-pop-warn' : ''}">${DIV[v.div]}</div>`;
    }
    return h + '<div class="hc-pop-note">Display only — not used by signals or exits.</div>';
  }

  function strip() { return document.getElementById('idxStrip'); }

  // SPY / QQQ cells load that ticker into the Cockpit (js/dashboard.js sets api.onSelect).
  const CLICKABLE = new Set(['SPY', 'QQQ']);
  function select(sym) {
    if (!CLICKABLE.has(sym) || typeof api.onSelect !== 'function') return;
    try { api.onSelect(sym); } catch (e) { console.warn('[header-cells] select failed:', e); }
  }

  function renderAll() {
    const el = strip();
    if (!el || el.style.display === 'none') return;
    const now = nowFn();
    SYMS.forEach(sym => {
      const cell = el.querySelector(`.hc-cell[data-sym="${sym}"]`);
      if (cell) renderCell(cell, compute(sym, now));
    });
  }

  function showPop(cell) {
    if (!pop) { pop = document.createElement('div'); pop.className = 'hc-pop'; pop.setAttribute('role', 'tooltip'); document.body.appendChild(pop); }
    popSym = cell.dataset.sym;
    pop.innerHTML = popHtml(compute(popSym, nowFn()));
    const r = cell.getBoundingClientRect();
    pop.classList.add('visible');
    const w = pop.offsetWidth;
    pop.style.left = Math.max(6, Math.min(window.innerWidth - w - 6, r.left)) + 'px';
    pop.style.top = (r.bottom + 4) + 'px';
  }
  function hidePop() { if (pop) pop.classList.remove('visible'); popSym = null; }

  function init() {
    const el = strip();
    if (!el || el.dataset.hcInit) return;
    el.dataset.hcInit = '1';
    el.innerHTML = SYMS.map(s => {
      const click = CLICKABLE.has(s);
      return `<div class="hc-cell${click ? ' hc-click' : ''}" data-sym="${s}" tabindex="0"` +
        (click ? ` role="button" aria-label="${s} — open in Cockpit"` : '') + `>${cellHtml(s)}</div>`;
    }).join('');
    el.querySelectorAll('.hc-cell').forEach(c => {
      c.addEventListener('mouseenter', () => showPop(c));
      c.addEventListener('mouseleave', hidePop);
      c.addEventListener('focus', () => showPop(c));
      c.addEventListener('blur', hidePop);
      if (!CLICKABLE.has(c.dataset.sym)) return;           // VIX: no chain to trade
      // Anywhere on the cell (not just the price) — same as typing it + Go.
      c.addEventListener('click', () => select(c.dataset.sym));
      c.addEventListener('keydown', e => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(c.dataset.sym); }
      });
    });
  }

  function setData(payload) {
    init();
    const cells = (payload && payload.cells) || {};
    SYMS.forEach(s => { if (cells[s] && cells[s].available !== false) S[s].data = cells[s]; });
    renderAll();
  }

  let rafPending = false;
  function onTick(msg) {
    const ticks = (msg && msg.ticks) || {};
    SYMS.forEach(s => {
      const t = ticks[s];
      if (!t || !(t.p > 0)) return;
      const st = S[s];
      if (st.tick && st.tick.t === t.t && st.tick.p === t.p) return;
      st.tick = { p: +t.p, t: +t.t };
      const ms = t.t * 1000;
      if (!st.buf.length || ms > st.buf[st.buf.length - 1][0]) st.buf.push([ms, +t.p]);
      const cut = ms - C.BUFFER_MS;
      while (st.buf.length && st.buf[0][0] < cut) st.buf.shift();
    });
    if (!rafPending) { rafPending = true; requestAnimationFrame(() => { rafPending = false; renderAll(); }); }
  }

  // For js/dashboard.js' readability tags (display only): live price of SPY / QQQ / VIX,
  // and the tape input — SPY's live price + its 10m 34/50 band.
  function livePriceOf(sym) {
    if (!S[sym]) return null;
    const lp = livePrice(sym, nowFn());
    return lp && lp.p > 0 ? lp.p : null;
  }
  function tapeInput() {
    const d = S.SPY && S.SPY.data;
    const b = d && d.clouds && d.clouds['10m'] && d.clouds['10m']['34_50'];
    const p = livePriceOf('SPY');
    return b && p ? { price: p, band: { low: b.low, high: b.high, stale: !!b.stale } } : null;
  }

  // ── ATR used (true range) — ONE function for every surface: the chart's gauge, the
  // Signals rows and the cockpit signal cards. Display only.
  //   DTR = max(session high, prior close) − min(session low, prior close)   (gap counts)
  //   frac = DTR / ATR, ATR = the fixed daily ATR14 from completed daily bars.
  // Independent of the ATR zones, which stay anchored to the prior close all day.
  // src: an /api/levels payload or an /api/cloud-strip row (same fields: prior_close,
  // day_high, day_low, atr; day_range_pct is the server's value of the same formula and is
  // the fallback when prior_close is missing). → {frac, dtr, atr, trHigh, trLow} | null
  // (null before the open — no session range — or without a daily ATR).
  const _n = v => { const x = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(x) ? x : null; };
  function atrUsedTR(src) {
    if (!src) return null;
    const a = _n(src.atr), hi = _n(src.day_high), lo = _n(src.day_low), pc = _n(src.prior_close);
    if (!(a > 0)) return null;
    if (hi == null || lo == null || pc == null) {
      const f = _n(src.day_range_pct);
      return f == null ? null : { frac: f, dtr: f * a, atr: a, trHigh: null, trLow: null };
    }
    const trHigh = Math.max(hi, pc), trLow = Math.min(lo, pc);
    const dtr = trHigh - trLow;
    return { frac: dtr / a, dtr, atr: a, trHigh, trLow };
  }

  // ATR zones' anchor: today's regular-session open (the 09:30 bar's open, /api/levels
  // day_open — fixed once set) from the bell; the prior close before it. Bands = anchor ±
  // 0.75 / 1 × ATR14 (the fixed daily ATR). null without an ATR or an anchor.
  function atrZoneAnchor(src) {
    if (!src) return null;
    const a = _n(src.atr), op = _n(src.day_open), pc = _n(src.prior_close);
    if (!(a > 0)) return null;
    const anchor = op != null ? op : pc;
    if (anchor == null) return null;
    return { basis: op != null ? 'open' : 'close', anchor, atr: a,
             u1: anchor + a, u075: anchor + 0.75 * a, l075: anchor - 0.75 * a, l1: anchor - a };
  }

  const api = {
    livePriceOf, tapeInput,
    atrUsedTR, atrZoneAnchor,
    C, roundLevels, mergeLevels, allLevels, nearestAboveBelow, nearThreshold, nearLevel, tagText,
    updateTag, outlineCandidates, vixBand, changeOver, divergence, slope, cloudState, fmtLevel,
    init, setData, onTick, renderAll, select, onSelect: null,
    _state: S, _setNow(fn) { nowFn = fn; },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.HeaderCells = api;
})(typeof window !== 'undefined' ? window : globalThis);
