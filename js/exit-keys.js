// exit-keys.js — keyboard shortcuts for the cockpit fast exit (admin only).
//
//   Hold S   press-and-hold Exit for the strip's position (js/cockpit-strip.js): same hold duration
//            and progress ring as the Exit button (ExitHold.beginExternal). Releasing S before the
//            hold completes sends nothing. Key auto-repeat never starts a second hold. Completion
//            sends one exit and toasts "Exiting QQQ 12/19 630C ×1".
//   B        Fill now (straight to the bid) — only while an exit is working for that position.
//   Esc      Cancel the working exit (original protection restored) — only while one is working,
//            and only when no other Esc owner is active (see CONFLICTS).
// Target: the position selected in the strip (the chart's ticker). None → the keys do nothing.
// Ignored while focus is in an input / textarea / select / contenteditable, with Ctrl / Cmd / Alt,
// or while a modal / popover is open.
//
// CONFLICTS with existing bindings — reported, not overridden. Esc already:
//   · leaves full-chart mode (dashboard.js _srOnKey, F / Shift+F)  → in full-chart mode Esc keeps
//     that meaning and does NOT cancel the exit (use the Cancel button)
//   · cancels a protective-line drag / closes its confirm modal (chart-protect.js)
//   · closes popovers / panels (levels, layers, full-chart menu, watches panel, grid popout, exit
//     settings)
// S and B were unbound.
(() => {
  'use strict';

  let deps = { isAdmin: () => false, cockpitVisible: () => true };
  let holdPid = null;            // position the current S hold targets
  let bound = false;

  const OVERLAYS = '.dash-modal-overlay, .card-modal-overlay, .gex-modal-overlay, #cpModal, #xwPop, ' +
    '#xwPanel, .svg-drawer, .svg-popout, .cc-lv-pop:not([hidden]), #chartFullPop:not([hidden]), ' +
    '.fx-set-pop:not([hidden]), [aria-modal="true"]';

  function overlayOpen() {
    return [...document.querySelectorAll(OVERLAYS)].some(el => !el.hidden && el.getClientRects().length > 0);
  }
  function typing(t) {
    if (!t || !t.tagName) return false;
    const n = t.tagName.toUpperCase();
    return n === 'INPUT' || n === 'TEXTAREA' || n === 'SELECT' || !!t.isContentEditable ||
      !!(t.closest && t.closest('[contenteditable=""], [contenteditable="true"]'));
  }
  function ignored(e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return true;
    if (!deps.isAdmin() || !window.FastExit || !window.CockpitProtect) return true;
    if (typing(e.target) || typing(document.activeElement)) return true;
    if ((snap && snap.ev === e && snap.overlay) || overlayOpen()) return true;
    return !deps.cockpitVisible();
  }
  function target() {
    const p = window.CockpitProtect.selected();
    return p && (p.state === 'open' || p.state === 'closing_pending') ? p : null;
  }
  function holdButton(pid) {
    const sel = `.fx-slot[data-fx-pid="${CSS.escape(pid)}"] [data-fx-act="exit"]`;
    const cands = [window.CockpitStrip && window.CockpitStrip.exitButton(),
      document.querySelector('#fxSticky ' + sel), document.querySelector('.pos-card ' + sel)];
    return cands.find(b => b && !b.disabled && b.getClientRects().length > 0) || null;
  }
  function label(p) {
    const qty = p.qty != null ? p.qty : '?';
    return `${p.contract} ×${qty}`;
  }
  function toast(msg, kind) { if (window.CockpitToast) window.CockpitToast(msg, kind); }
  function escOwnedNow() {
    const b = document.body.classList;
    if (b.contains('cc-full') || b.contains('cc-full-rail')) return true;           // leaves full chart
    const CP = window.CockpitProtect;
    const d = CP && CP._debug ? CP._debug() : null;
    return !!(d && (d.dragging || d.modal)) || overlayOpen();                      // drag / confirm / popover
  }
  // Snapshot BEFORE any other keydown handler runs (capture listener added at script load, ahead
  // of dashboard.js / chart.js): those Esc owners close full chart / popovers without
  // preventDefault, so by the bubble phase the page no longer shows that they took the key.
  let snap = null;                // {ev, escOwned, overlay}
  window.addEventListener('keydown', e => {
    snap = { ev: e, escOwned: e.key === 'Escape' ? escOwnedNow() : false, overlay: overlayOpen() };
  }, true);
  const escOwnedElsewhere = e => (snap && snap.ev === e ? snap.escOwned : escOwnedNow());

  function releaseHold() {
    if (holdPid == null) return;
    holdPid = null;
    if (window.ExitHold) window.ExitHold.releaseExternal();
  }

  function onKeyDown(e) {
    const k = e.key;
    const isS = k === 's' || k === 'S', isB = k === 'b' || k === 'B';
    if (!isS && !isB && k !== 'Escape') return;
    if (isS && e.repeat) { if (holdPid != null) e.preventDefault(); return; }     // auto-repeat: never a new press
    if (e.defaultPrevented || ignored(e)) return;
    const p = target();
    if (!p) return;
    const pid = p.position_id, FX = window.FastExit;
    if (isS) {
      if (holdPid != null || !FX.canStart(pid)) return;
      const btn = holdButton(pid);
      if (!btn) return;
      const what = label(p);
      const ok = window.ExitHold.beginExternal(btn, {
        onComplete: () => {
          holdPid = null;
          // the position may have changed under the hold — only exit what the hold started on
          const now = target();
          if (!now || now.position_id !== pid || !FX.canStart(pid)) return;
          FX.start(pid);
          toast('Exiting ' + what, 'info');
        },
      });
      if (ok) { holdPid = pid; e.preventDefault(); }
      return;
    }
    if (e.repeat) return;
    if (isB) {
      if (!FX.canFillNow(pid)) return;
      e.preventDefault();
      FX.fillNow(pid);
      toast('Fill now — ' + label(p) + ' to the bid', 'info');
      return;
    }
    // Escape
    if (!FX.canCancel(pid) || escOwnedElsewhere(e)) return;
    e.preventDefault();
    e.stopPropagation();
    FX.cancel(pid);
    toast('Exit cancelled — restoring protection on ' + label(p), 'info');
  }

  function onKeyUp(e) {
    if ((e.key === 's' || e.key === 'S') && holdPid != null) releaseHold();
  }

  window.ExitKeys = {
    init(d) {
      deps = { ...deps, ...(d || {}) };
      if (bound) return;
      bound = true;
      // bubble phase on window: field / button handlers and the capture-phase Esc owners
      // (full chart, line drag) see the key first; a key they consumed (defaultPrevented) is skipped
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      window.addEventListener('blur', releaseHold);
      document.addEventListener('visibilitychange', () => { if (document.hidden) releaseHold(); });
    },
    _debug: () => ({ holdPid }),
  };
})();
