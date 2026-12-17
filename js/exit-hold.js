// exit-hold.js — press-and-hold confirmation for the cockpit fast exit.
//
// ExitHold.attach(btn, { onComplete, label })  wires one button:
//   pointerdown → setPointerCapture → progress ring (larger than the button, so it shows
//   around a thumb) fills over the hold duration → onComplete() + navigator.vibrate.
//   Releasing early, pointercancel, lostpointercapture, moving > 10 px, or leaving the
//   button cancels — nothing is sent. Space / Enter held does the same for keyboards.
//   The button gets touch-action:none, user-select:none, -webkit-touch-callout:none
//   (CSS .fx-hold) and contextmenu is prevented so a long press never opens a menu.
// Hold duration: cockpit setting, localStorage sv_exit_hold_ms, 300–1500 ms, default 600.
// ExitHold.active() is true while a hold is in progress — dashboard.js defers position
// re-renders so the held button is never replaced under the finger.
// ExitHold.beginExternal(btn, { onComplete }) / ExitHold.releaseExternal(): a hold driven by a
// global key (js/exit-keys.js, "Hold S") — same duration and ring, centred on btn; releasing
// before it completes (releaseExternal) sends nothing.
(() => {
  'use strict';

  const LS_KEY = 'sv_exit_hold_ms';
  const MIN_MS = 300, MAX_MS = 1500, DEF_MS = 600;
  const MOVE_PX = 10;
  let current = null;              // {btn, id, x0, y0, t0, ms, raf, ring, onComplete, key}
  const listeners = new Set();     // notified when a hold ends (completed or not)

  function clampMs(v) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n)) return DEF_MS;
    return Math.min(MAX_MS, Math.max(MIN_MS, n));
  }
  function getHoldMs() {
    try { const v = localStorage.getItem(LS_KEY); return v == null ? DEF_MS : clampMs(v); }
    catch (_) { return DEF_MS; }
  }
  function setHoldMs(v) {
    const ms = clampMs(v);
    try { localStorage.setItem(LS_KEY, String(ms)); } catch (_) { /* storage blocked */ }
    return ms;
  }

  // ── ring ───────────────────────────────────────────────────────────────────
  // Centred on the press point (the thumb), sized from the button's height so a wide bar
  // button gets a thumb-sized ring, not one as wide as the bar. Keyboard: button centre.
  function makeRing(btn, px, py) {
    const r = btn.getBoundingClientRect();
    const size = Math.max(88, Math.min(r.width, r.height) + 48);
    const cx = px != null ? px : r.left + r.width / 2;
    const cy = py != null ? py : r.top + r.height / 2;
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('class', 'fx-ring');
    svg.setAttribute('width', size); svg.setAttribute('height', size);
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    svg.setAttribute('aria-hidden', 'true');
    svg.style.left = (cx - size / 2) + 'px';
    svg.style.top = (cy - size / 2) + 'px';
    const rad = size / 2 - 5, circ = 2 * Math.PI * rad;
    const bg = document.createElementNS(ns, 'circle');
    bg.setAttribute('class', 'fx-ring-bg');
    const fg = document.createElementNS(ns, 'circle');
    fg.setAttribute('class', 'fx-ring-fg');
    for (const c of [bg, fg]) {
      c.setAttribute('cx', size / 2); c.setAttribute('cy', size / 2); c.setAttribute('r', rad);
    }
    fg.setAttribute('stroke-dasharray', String(circ));
    fg.setAttribute('stroke-dashoffset', String(circ));
    fg.setAttribute('transform', `rotate(-90 ${size / 2} ${size / 2})`);
    svg.append(bg, fg);
    document.body.appendChild(svg);
    return { svg, fg, circ };
  }

  function end(completed) {
    const h = current;
    if (!h) return;
    current = null;
    cancelAnimationFrame(h.raf);
    clearTimeout(h.timer);
    if (h.ring) h.ring.svg.remove();
    h.btn.classList.remove('fx-holding');
    if (h.id != null) { try { h.btn.releasePointerCapture(h.id); } catch (_) { /* already released */ } }
    if (completed) {
      try { if (navigator.vibrate) navigator.vibrate(40); } catch (_) { /* unsupported */ }
      try { h.onComplete(); } catch (e) { console.error('[exit-hold] onComplete failed', e); }
    }
    for (const fn of listeners) { try { fn(completed); } catch (_) { /* listener */ } }
  }

  function tick() {
    const h = current;
    if (!h) return;
    const p = Math.min(1, (performance.now() - h.t0) / h.ms);
    h.ring.fg.setAttribute('stroke-dashoffset', String(h.ring.circ * (1 - p)));
    if (p < 1) h.raf = requestAnimationFrame(tick);
  }

  function begin(btn, opts, id, x, y) {
    if (current || btn.disabled) return false;
    current = { btn, id, x0: x, y0: y, t0: performance.now(), ms: getHoldMs(),
                onComplete: opts.onComplete, ring: makeRing(btn, id == null ? null : x, id == null ? null : y),
                raf: 0 };
    btn.classList.add('fx-holding');
    current.raf = requestAnimationFrame(tick);                 // ring only
    current.timer = setTimeout(() => end(true), current.ms);   // completion: exact, not frame-bound
    return true;
  }

  function attach(btn, opts) {
    if (!btn || btn.__fxHold) return;
    btn.__fxHold = true;
    btn.classList.add('fx-hold');
    btn.addEventListener('contextmenu', e => e.preventDefault());
    btn.addEventListener('pointerdown', e => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      e.preventDefault();
      e.stopPropagation();
      if (!begin(btn, opts, e.pointerId, e.clientX, e.clientY)) return;
      try { btn.setPointerCapture(e.pointerId); } catch (_) { /* synthetic events */ }
    });
    btn.addEventListener('pointermove', e => {
      const h = current;
      if (!h || h.btn !== btn || h.id !== e.pointerId) return;
      if (Math.hypot(e.clientX - h.x0, e.clientY - h.y0) > MOVE_PX) return end(false);
      const r = btn.getBoundingClientRect();     // captured pointer still reports outside points
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) end(false);
    });
    for (const t of ['pointerup', 'pointercancel', 'lostpointercapture', 'pointerleave']) {
      btn.addEventListener(t, e => {
        const h = current;
        if (h && h.btn === btn && (h.id === e.pointerId || h.id == null)) end(false);
      });
    }
    btn.addEventListener('keydown', e => {
      if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) {
        e.preventDefault();
        begin(btn, opts, null, 0, 0);
      }
    });
    btn.addEventListener('keyup', e => {
      if ((e.key === ' ' || e.key === 'Enter') && current && current.btn === btn) end(false);
    });
    btn.addEventListener('blur', () => { if (current && current.btn === btn) end(false); });
    btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); });
  }

  function beginExternal(btn, opts) {
    if (!btn || !opts || typeof opts.onComplete !== 'function') return false;
    if (!begin(btn, opts, null, 0, 0)) return false;
    current.external = true;
    return true;
  }
  function releaseExternal() {
    if (current && current.external) end(false);
  }

  window.ExitHold = {
    attach, getHoldMs, setHoldMs, clampMs, beginExternal, releaseExternal,
    externalActive: () => !!(current && current.external),
    active: () => !!current,
    onEnd: fn => listeners.add(fn),
    cancel: () => end(false),
    MIN_MS, MAX_MS, DEF_MS,
  };
})();
