// js/signal-read.js — signal readability rules (Batch 1). DISPLAY ONLY: nothing here
// feeds signals, tiers, V6 or exits. Pure functions + constants; dashboard.js renders.
//
//   freshness   move from the fire price, signed by direction (+ = in the signal's favour),
//               in % and daily-ATR units → FRESH / EXTENDED / OFFSIDE
//   tape        SPY vs its 10m 34/50 cloud → bull / bear / mixed; againstTape flags a long
//               on a bear tape or a short on a bull tape (nothing on mixed / unknown)
//   cloud strip 6 squares (10m/1h/1d × 5/12, 34/50) from GET /api/cloud-strip
//   nextMtf     nearest 1h / daily cloud edge beyond price in the signal's direction
//   stepIndex   ↑/↓ list stepping
//   Batch 1b:
//   setupName   internal setup_type → readable name (SETUP_NAMES, the one mapping table)
//   atrUsed     today's true range (gap counts) / daily ATR → amber ≥ 75 %, EXHAUSTED ≥ 100 %
//   cloudSpread 10m 5/12 width / price (%)
//   flowNet     <7DTE flow row → signed premium estimate (premium × aggressor lean)
//   nextClose   seconds to the next ET 10-minute boundary in regular hours
//   filterRows / sortRows   Signals filters (dir, min price, setup types) and sort
//
// Exported for node tests (trading_system/Tests/signal_read_logic.test.cjs).
(function (root) {
  'use strict';

  const C = {
    FRESH_MAX_ATR: 0.3,      // 0 … +0.3 ATR in the signal's favour = FRESH; beyond = EXTENDED (chasing)
    OFFSIDE_BELOW: 0,        // any move against the signal (< 0) = OFFSIDE
    TAPE_TICKER: 'SPY',
    TAPE_CLOUD: '34_50',     // SPY 10m 34/50
    STRIP: [['10m', '5_12'], ['10m', '34_50'], ['1h', '5_12'], ['1h', '34_50'], ['1d', '5_12'], ['1d', '34_50']],
    MTF_TFS: ['1h', '1d'],   // NEXT MTF considers these cloud bands (both edges)
    STRIP_EXTRA: [['1h', '20_21'], ['1d', '20_21'], ['1d', '50_55']],   // hover only (Batch 1b)
    ATR_WARN: 0.75,          // ATR used ≥ 75 % → amber
    ATR_EXHAUSTED: 1.0,      // ATR used ≥ 100 % → red EXHAUSTED
    RTH_OPEN_M: 570,         // 09:30 ET
    RTH_CLOSE_M: 960,        // 16:00 ET
    BAR_M: 10,
    TIER_RANK: { PRIME: 0, HIGH: 1, MODERATE: 2, LOW: 3 },
    SORTS: ['time', 'tier', 'fresh', 'atr'],
  };

  const num = v => { const n = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(n) ? n : null; };
  const isShort = dir => /bear|put|short/i.test(String(dir || ''));

  // ── setup names (Batch 1b) — THE mapping table ──────────────────────────────
  // Every setup_type value the engine writes (signal_tracking.json `setup_type`):
  //   crossover / pullback / flip   engine/ripster/cloud_filter_v1.py (CF pipeline)
  //   saty_cross                    engine/ripster/price_trigger.py
  //   manual                        tradebot/commands/trade.py (/trade)
  //   null / ""                     legacy + flow / soft-warn paths that set none
  // Unknown values fall back to the raw value; the hover always shows the raw type.
  const SETUP_NAMES = {
    crossover:  { name: '5/12 Cloud Cross',   tip: 'close crosses through the 10m 5/12 cloud with the 34/50 cloud confirming (dual-cloud)' },
    pullback:   { name: '5/12 Pullback',      tip: 'pullback into the 10m 5/12 cloud and reclaim, after 5 bars closing beyond it' },
    flip:       { name: '5/12 Cloud Flip',    tip: 'the 10m 5/12 cloud just changed colour (EMA5 crossed EMA12) with the close beyond it' },
    saty_cross: { name: 'Saty Trigger Cross', tip: 'price crossed the Saty ATR trigger (prior close ± 0.236 daily ATR)' },
    manual:     { name: 'Manual Entry',       tip: 'entered by hand with /trade — not an engine signal' },
  };
  // → {name, base, raw, known, tip}. name carries Long / Short from the direction.
  function setupName(type, dir) {
    const raw = type == null ? '' : String(type).trim();
    const side = dir == null || dir === '' ? '' : (isShort(dir) ? ' Short' : ' Long');
    if (!raw) {
      return { name: 'Unlabeled' + side, base: 'Unlabeled', raw: '', known: false,
               tip: 'setup_type: (none) — fired by a path that records no setup type' };
    }
    const m = SETUP_NAMES[raw.toLowerCase()];
    if (!m) return { name: raw + side, base: raw, raw, known: false, tip: 'setup_type: ' + raw + ' (no readable name mapped)' };
    return { name: m.name + side, base: m.name, raw, known: true, tip: 'setup_type: ' + raw + ' — ' + m.tip };
  }
  // Filter key for a setup type: the lower-cased raw value, '(none)' for a missing one.
  function setupKey(type) {
    const r = type == null ? '' : String(type).trim().toLowerCase();
    return r || '(none)';
  }

  // ── ATR used ───────────────────────────────────────────────────────────────
  // frac = day_range_pct (today's TRUE range / daily ATR, a ratio: max(high, prior close) −
  // min(low, prior close), so an opening gap counts). → {pct, state};
  // state 'ok' | 'warn' (≥ 75 %) | 'exhausted' (≥ 100 %) | null (no data).
  function atrUsed(frac) {
    const f = num(frac);
    if (f == null || f < 0) return { pct: null, state: null };
    return { pct: f * 100, state: f >= C.ATR_EXHAUSTED ? 'exhausted' : f >= C.ATR_WARN ? 'warn' : 'ok' };
  }
  function atrUsedText(u) {
    if (!u || u.pct == null) return '';
    return (u.state === 'exhausted' ? 'EXHAUSTED ' : 'ATR ') + Math.round(u.pct) + '%';
  }
  function atrUsedTip(u, strip) {
    const g = k => (strip ? num(strip[k]) : null);
    const pc = g('prior_close');
    let hi = g('day_high'), lo = g('day_low');
    if (pc != null && hi != null && lo != null) { hi = Math.max(hi, pc); lo = Math.min(lo, pc); }
    else { hi = g('tr_high'); lo = g('tr_low'); }
    const a = g('atr');
    let s = "ATR used: today's true range ÷ daily ATR14 (prior sessions) — independent of the open-anchored " +
            'ATR zones. True range = max(session high, prior close) − min(session low, prior close), so an opening gap counts. ';
    if (hi != null && lo != null && a != null) {
      s += 'DTR ' + hi.toFixed(2) + ' − ' + lo.toFixed(2) + ' = ' + (hi - lo).toFixed(2) + ' ÷ ATR ' + a.toFixed(2) +
           ' = ' + (u && u.pct != null ? Math.round(u.pct) + '%' : '—') + '. ';
    }
    return s + 'Amber ≥ ' + (C.ATR_WARN * 100) + '%, red EXHAUSTED ≥ ' + (C.ATR_EXHAUSTED * 100) + '%. ' +
      "Same value as the chart's DTR gauge (regular-session bars; /api/levels).";
  }

  // ── cloud spread ───────────────────────────────────────────────────────────
  // 10m 5/12 band width / price × 100, from the strip (same band + price as its square).
  function cloudSpread(strip) {
    const clouds = strip && Array.isArray(strip.clouds) ? strip.clouds : [];
    const c = clouds.find(x => x && x.tf === '10m' && x.name === '5/12');
    const p = strip ? num(strip.price) : null;
    if (!c || num(c.low) == null || num(c.high) == null || !(p > 0)) return null;
    return { pct: (num(c.high) - num(c.low)) / p * 100, low: num(c.low), high: num(c.high), px: p };
  }
  function cloudSpreadTip(sp) {
    if (!sp) return '10m 5/12 cloud spread: no data';
    return 'Cloud spread: 10m 5/12 cloud width ÷ price = (' + sp.high.toFixed(2) + ' − ' + sp.low.toFixed(2) + ') ÷ ' +
      sp.px.toFixed(2) + ' = ' + sp.pct.toFixed(2) + "%. Closed-bar EMA5 / EMA12 (the ladder's band) and the strip's price " +
      '(live stream, else last closed 10m).';
  }

  // ── <7DTE flow net premium (estimate) ────────────────────────────────────────
  // The flow-7dte cache holds total premium and an aggressor VOLUME lean (−1…+1), not a
  // premium split, so the signed figure is premium × lean — an estimate, labelled as such.
  function flowNet(f) {
    if (!f) return null;
    const p = num(f.premium), l = num(f.lean);
    if (p == null || l == null) return null;
    return { net: p * l, premium: p, lean: l };
  }
  function fmtUsd(v) {
    const n = num(v);
    if (n == null) return '—';
    const a = Math.abs(n), s = n > 0 ? '+' : n < 0 ? '−' : '';
    if (a >= 1e9) return s + '$' + (a / 1e9).toFixed(1) + 'B';
    if (a >= 1e6) return s + '$' + (a / 1e6).toFixed(1) + 'M';
    if (a >= 1e3) return s + '$' + Math.round(a / 1e3) + 'K';
    return s + '$' + Math.round(a);
  }

  // ── next 10m close countdown ─────────────────────────────────────────────────
  let etFmt = null;
  // ET wall-clock parts for epoch ms (Intl, DST-safe).
  function etParts(ms) {
    if (!etFmt) {
      etFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23',
        weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
    const o = {};
    etFmt.formatToParts(new Date(ms)).forEach(p => { o[p.type] = p.value; });
    return { wd: o.weekday, h: parseInt(o.hour, 10) % 24, m: parseInt(o.minute, 10), s: parseInt(o.second, 10) };
  }
  // → {secs, label 'm:ss', closeAt 'HH:MM'} in regular hours (Mon–Fri 09:30–16:00 ET), else
  // null. 10m bars are anchored to 09:30, so the boundaries are :00 / :10 / … ET.
  // Exchange holidays and half days are not known here.
  function nextClose(ms) {
    const p = etParts(ms);
    if (p.wd === 'Sat' || p.wd === 'Sun') return null;
    const sod = p.h * 3600 + p.m * 60 + p.s;
    if (sod < C.RTH_OPEN_M * 60 || sod >= C.RTH_CLOSE_M * 60) return null;
    const step = C.BAR_M * 60;
    const nxt = C.RTH_OPEN_M * 60 + (Math.floor((sod - C.RTH_OPEN_M * 60) / step) + 1) * step;
    const secs = nxt - sod;
    const two = n => String(n).padStart(2, '0');
    return { secs, label: Math.floor(secs / 60) + ':' + two(secs % 60),
             closeAt: two(Math.floor(nxt / 3600)) + ':' + two(Math.floor(nxt % 3600 / 60)) };
  }

  // ── Signals filters + sort ──────────────────────────────────────────────────
  // f = {dir: 'both'|'calls'|'puts', minPx: number|null, setups: {key: true} (none = all)}.
  // ctx.px(row) → the price min-price compares (the underlying at fire).
  function filterRows(rows, f, ctx) {
    const minPx = num(f && f.minPx);
    const sel = f && f.setups ? Object.keys(f.setups).filter(k => f.setups[k]) : [];
    return (rows || []).filter(r => {
      if (f && f.dir === 'calls' && isShort(r.direction)) return false;
      if (f && f.dir === 'puts' && !isShort(r.direction)) return false;
      if (minPx != null && minPx > 0) {
        const p = ctx && ctx.px ? num(ctx.px(r)) : num(r.fire_px);
        if (!(p >= minPx)) return false;
      }
      if (sel.length && !sel.includes(setupKey(r.setup_type))) return false;
      return true;
    });
  }
  // key: time (newest first) | tier (PRIME → LOW, then newest) | fresh (FRESH by smallest
  // move, then EXTENDED by smallest, OFFSIDE by least adverse, unknown last) | atr (least
  // ATR used first, unknown last). ctx.fresh(row) → freshness(); ctx.atr(row) → fraction.
  function sortRows(rows, key, ctx) {
    const t = r => num(r.fire_time) || 0;
    const byTime = (a, b) => t(b) - t(a);
    const out = (rows || []).slice();
    if (key === 'tier') {
      const rk = r => { const v = C.TIER_RANK[String(r.tier || r.conviction_tier || '').toUpperCase()]; return v == null ? 9 : v; };
      return out.sort((a, b) => rk(a) - rk(b) || byTime(a, b));
    }
    if (key === 'fresh') {
      const S = { FRESH: 0, EXTENDED: 1, OFFSIDE: 2 };
      const k = r => {
        const fr = ctx && ctx.fresh ? ctx.fresh(r) : null;
        if (!fr || !(fr.state in S)) return [3, 0];
        const mv = fr.moveAtr == null ? fr.movePct : fr.moveAtr;
        return [S[fr.state], fr.state === 'OFFSIDE' ? -mv : mv];
      };
      return out.sort((a, b) => { const x = k(a), y = k(b); return x[0] - y[0] || x[1] - y[1] || byTime(a, b); });
    }
    if (key === 'atr') {
      const k = r => { const v = ctx && ctx.atr ? num(ctx.atr(r)) : null; return v == null ? Infinity : v; };
      return out.sort((a, b) => {
        const x = k(a), y = k(b);
        if (x === y) return byTime(a, b);
        return x === Infinity ? 1 : y === Infinity ? -1 : x - y;
      });
    }
    return out.sort(byTime);
  }

  // ── re-fires + filter notice (Signals tab) ──────────────────────────────────
  // 1 → "1st", 2 → "2nd", 11 → "11th", 23 → "23rd".
  function ordinal(n) {
    const v = Math.trunc(num(n) || 0);
    const m100 = v % 100, m10 = v % 10;
    const suf = (m100 >= 11 && m100 <= 13) ? 'th' : m10 === 1 ? 'st' : m10 === 2 ? 'nd' : m10 === 3 ? 'rd' : 'th';
    return v + suf;
  }
  // Badge for a fire in the flat list, from the server's fire_seq / prev / next links.
  // → {kind: 'refire', text: '2nd fire', target: prev id} for a re-fire,
  //   {kind: 'first', text: 're-fired 10:51', target: next id} for a first fire that re-fired,
  //   null otherwise. nextTime(id) → the linked fire's clock text ('' when unknown).
  function fireBadge(row, nextTime) {
    if (!row) return null;
    const seq = Math.trunc(num(row.fire_seq) || 0);
    if (seq > 1 && row.prev_signal_id != null) {
      return { kind: 'refire', text: ordinal(seq) + ' fire', target: String(row.prev_signal_id) };
    }
    if (seq === 1 && row.next_signal_id != null) {
      const t = nextTime ? nextTime(String(row.next_signal_id)) : '';
      return { kind: 'first', text: t ? 're-fired ' + t : 're-fired', target: String(row.next_signal_id) };
    }
    return null;
  }
  // total = rows the status chip selects, shown = rows left after tier / side / min $ /
  // setup filters. → null when nothing is hidden.
  function filterNotice(total, shown) {
    const t = Math.max(0, Math.trunc(num(total) || 0));
    const s = Math.max(0, Math.min(t, Math.trunc(num(shown) || 0)));
    if (s >= t) return null;
    return { shown: s, total: t, hidden: t - s,
             text: 'Showing ' + s + ' of ' + t + ' · ' + (t - s) + ' hidden by filters' };
  }
  // Group rows (already sorted) by ticker. Groups keep the order of their first row;
  // within a group rows keep their order. head = the group's latest fire (fire_time).
  function groupByTicker(rows) {
    const groups = [], idx = {};
    (rows || []).forEach(r => {
      const k = r && r.ticker != null ? String(r.ticker) : '';
      if (idx[k] == null) { idx[k] = groups.length; groups.push({ ticker: k, rows: [] }); }
      groups[idx[k]].rows.push(r);
    });
    groups.forEach(g => {
      g.head = g.rows.reduce((a, b) => ((num(b.fire_time) || 0) > (num(a.fire_time) || 0) ? b : a), g.rows[0]);
      g.rest = g.rows.filter(r => r !== g.head);
    });
    return groups;
  }

  // ── freshness ────────────────────────────────────────────────────────────
  // → {state: 'FRESH'|'EXTENDED'|'OFFSIDE'|null, movePct, moveAtr} ; state null = no inputs.
  // Without an ATR a favourable move cannot be split into FRESH vs EXTENDED → state null,
  // movePct still given; an adverse move is OFFSIDE regardless.
  function freshness(dir, firePx, livePx, atr) {
    const f = num(firePx), p = num(livePx), a = num(atr);
    if (!(f > 0) || !(p > 0)) return { state: null, movePct: null, moveAtr: null };
    const sign = isShort(dir) ? -1 : 1;
    const move = sign * (p - f);
    const movePct = move / f * 100;
    const moveAtr = a > 0 ? move / a : null;
    let state;
    if (move < C.OFFSIDE_BELOW) state = 'OFFSIDE';
    else if (moveAtr == null) state = null;
    else state = moveAtr > C.FRESH_MAX_ATR ? 'EXTENDED' : 'FRESH';
    return { state, movePct, moveAtr };
  }

  function signed(n, digits, suffix) {
    if (n == null || !Number.isFinite(n)) return '—';
    const r = Number(n.toFixed(digits));
    const s = r > 0 ? '+' : r < 0 ? '−' : '';
    return s + Math.abs(r).toFixed(digits) + suffix;
  }

  // "FRESH +0.14% · +0.02 ATR"
  function freshnessText(fr) {
    if (!fr || fr.movePct == null) return '';
    const head = fr.state || 'MOVE';
    return `${head} ${signed(fr.movePct, 2, '%')} · ${fr.moveAtr == null ? 'ATR n/a' : signed(fr.moveAtr, 2, ' ATR')}`;
  }

  function freshnessTip(fr, firePx, livePx, dir) {
    const side = isShort(dir) ? 'short (put): a move down is in its favour' : 'long (call): a move up is in its favour';
    return `From trigger: underlying now ${num(livePx) != null ? num(livePx).toFixed(2) : '—'} vs fired at ` +
      `${num(firePx) != null ? num(firePx).toFixed(2) : '—'}, signed for a ${side}. ` +
      `FRESH = 0 to +${C.FRESH_MAX_ATR} daily ATR in its favour · EXTENDED = more than +${C.FRESH_MAX_ATR} ATR ` +
      `(chasing) · OFFSIDE = moved against it.` + (fr && fr.moveAtr == null ? ' Daily ATR unavailable — state needs it.' : '');
  }

  // ── tape ─────────────────────────────────────────────────────────────────
  // band = {low, high}; → 'bull' (above) | 'bear' (below) | 'mixed' (inside) | null
  function tape(spyPx, band) {
    const p = num(spyPx), lo = band ? num(band.low) : null, hi = band ? num(band.high) : null;
    if (!(p > 0) || lo == null || hi == null) return null;
    if (p > hi) return 'bull';
    if (p < lo) return 'bear';
    return 'mixed';
  }
  function againstTape(dir, t) {
    if (t === 'bear') return !isShort(dir);
    if (t === 'bull') return isShort(dir);
    return false;
  }
  function tapeTip(dir, t, spyPx, band) {
    const where = t === 'bull' ? 'above' : t === 'bear' ? 'below' : 'inside';
    return `Against tape: SPY ${num(spyPx) != null ? num(spyPx).toFixed(2) : '—'} is ${where} its 10m 34/50 cloud ` +
      `(${band ? num(band.low).toFixed(2) + '–' + num(band.high).toFixed(2) : '—'}) → ${t} tape, and this is a ` +
      `${isShort(dir) ? 'short' : 'long'}. Flagged only for a long on a bearish tape or a short on a bullish tape; ` +
      'nothing when SPY is inside the cloud. Informational.';
  }

  // ── cloud strip ──────────────────────────────────────────────────────────
  const SQ = { above: 'up', below: 'dn', inside: 'in' };
  function stripSquares(strip) {
    const clouds = strip && Array.isArray(strip.clouds) ? strip.clouds : [];
    return C.STRIP.map(([tf, name]) => {
      const c = clouds.find(x => x && x.tf === tf && x.name === name.replace('_', '/')) || null;
      return { tf, name: name.replace('_', '/'), cls: c && SQ[c.state] ? SQ[c.state] : 'na',
               low: c ? num(c.low) : null, high: c ? num(c.high) : null, stale: !!(c && c.stale) };
    });
  }
  function stripTip(ticker, strip) {
    const W = { up: 'price above', dn: 'price below', in: 'inside', na: 'n/a' };
    const px = strip ? num(strip.price) : null;
    const lines = stripSquares(strip).map(s =>
      `${(s.tf === '1d' ? 'D' : s.tf)} ${s.name}: ${s.low != null ? s.low.toFixed(2) + '–' + s.high.toFixed(2) : '—'} · ${W[s.cls]}${s.stale ? ' (stale)' : ''}`);
    // Batch 1b: 1h 20/21, D 20/21, D 50/55 — hover only, the six squares are unchanged
    const extra = strip && Array.isArray(strip.extra) ? strip.extra : [];
    const xl = C.STRIP_EXTRA.map(([tf, name]) => {
      const nm = name.replace('_', '/');
      const c = extra.find(x => x && x.tf === tf && x.name === nm) || null;
      const st = c && SQ[c.state] ? SQ[c.state] : 'na';
      return `${(tf === '1d' ? 'D' : tf)} ${nm}: ${c && num(c.low) != null ? num(c.low).toFixed(2) + '–' + num(c.high).toFixed(2) : '—'} · ${W[st]}${c && c.stale ? ' (stale)' : ''}`;
    });
    return `${ticker || ''} clouds${px != null ? ' vs ' + px.toFixed(2) : ''}\n` + lines.join('\n') +
      '\nalso (no square):\n' + xl.join('\n') +
      '\nGreen = price above the cloud · red = below · amber = inside';
  }

  // ── NEXT MTF ─────────────────────────────────────────────────────────────
  // levels = /api/levels `levels`; → {level, edge, pct, atr} | null. The nearest 1h / 1d
  // cloud edge strictly above price for a long, strictly below for a short.
  function nextMtf(levels, px, atr, dir) {
    const p = num(px);
    if (!(p > 0) || !Array.isArray(levels)) return null;
    const up = !isShort(dir);
    let best = null;
    levels.forEach(l => {
      // Batch 1 set only (1h / 1d 5/12 + 34/50): the Batch 1b 20/21 and 50/55 clouds are not NEXT MTF
      if (!l || l.kind !== 'cloud' || !C.MTF_TFS.includes(l.tf) || !/_(5_12|34_50)$/.test(String(l.id || ''))) return;
      [num(l.low), num(l.high)].forEach(e => {
        if (e == null) return;
        if (up ? e > p : e < p) {
          if (!best || Math.abs(e - p) < Math.abs(best.edge - p)) best = { level: l, edge: e };
        }
      });
    });
    if (!best) return null;
    const a = num(atr);
    return { ...best, pct: (best.edge - p) / p * 100, atr: a > 0 ? (best.edge - p) / a : null };
  }

  // ── list stepping ────────────────────────────────────────────────────────
  // cur = current index (-1 = none); → new index clamped to [0, n-1]; -1 when the list is empty.
  function stepIndex(cur, n, delta) {
    if (!(n > 0)) return -1;
    if (cur < 0 || cur >= n) return delta > 0 ? 0 : n - 1;
    return Math.max(0, Math.min(n - 1, cur + delta));
  }

  // Typing in a field (or a contenteditable) → list keys are ignored.
  function isTypingTarget(el) {
    if (!el || !el.tagName) return false;
    const t = el.tagName.toUpperCase();
    if (t === 'TEXTAREA' || t === 'SELECT') return true;
    if (t === 'INPUT') {
      const ty = String(el.type || 'text').toLowerCase();
      return !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(ty);
    }
    return !!el.isContentEditable;
  }

  const api = { C, isShort, freshness, freshnessText, freshnessTip, signed, tape, againstTape, tapeTip,
                stripSquares, stripTip, nextMtf, stepIndex, isTypingTarget,
                SETUP_NAMES, setupName, setupKey, atrUsed, atrUsedText, atrUsedTip, cloudSpread, cloudSpreadTip,
                flowNet, fmtUsd, etParts, nextClose, filterRows, sortRows,
                ordinal, fireBadge, filterNotice, groupByTicker };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SignalRead = api;
})(typeof window !== 'undefined' ? window : globalThis);
