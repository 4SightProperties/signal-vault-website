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
  };

  const num = v => { const n = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(n) ? n : null; };
  const isShort = dir => /bear|put|short/i.test(String(dir || ''));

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
    return `${ticker || ''} clouds${px != null ? ' vs ' + px.toFixed(2) : ''}\n` + lines.join('\n') +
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
      if (!l || l.kind !== 'cloud' || !C.MTF_TFS.includes(l.tf)) return;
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
                stripSquares, stripTip, nextMtf, stepIndex, isTypingTarget };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SignalRead = api;
})(typeof window !== 'undefined' ? window : globalThis);
