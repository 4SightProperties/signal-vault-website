// fast-exit.js — cockpit fast exit UI (admin only). Engine: trading_system tradebot/core/fast_exit.py.
//
// Three places show the same control, all as `.fx-slot[data-fx-pid][data-fx-kind]` elements that
// this module fills and re-fills on every status poll:
//   card    each position card (dashboard.js renderPositions)
//   strip   the position strip pinned to the top of the chart (js/cockpit-strip.js creates it),
//           mouse devices; carries the keyboard hints "Hold S" / "B" / "Esc" (js/exit-keys.js)
//   sticky  a bar under the chart: on touch devices (pointer: coarse) it carries the Exit buttons
//           for the chart's ticker instead of the strip's control; hidden on mouse devices (the
//           strip shows the live status there).
// Idle → "Hold to exit" (ExitHold press-and-hold, no dialog). Working → "working @ $X · n/N
// filled", "Fill now" (one click: straight to the bid) and "Cancel" (one click: original
// protection back).
//
// Group slots (`.fx-slot[data-fx-group="pid1,pid2"]`): one hold → one exit PER position (each on its
// own orders, its own qty): every lot of a scale-in contract (strip row default) or "Exit all
// <ticker>". Live status sums the group; Fill now / Cancel act on every working exit in it.
//
// Data   GET  /api/trading/fast-exit/status   1 s while an exit works, 15 s otherwise
//        POST /api/trading/fast-exit/start | fill-now | cancel   {position_id}
//        POST /api/trading/fast-exit/start-many                  {position_ids}
(() => {
  'use strict';

  const TAG = '[fast-exit]';
  const FAST_MS = 1000, IDLE_MS = 15000, SHOW_DONE_MS = 30000;
  const TERMINAL = new Set(['filled', 'restored', 'aborted', 'unprotected', 'attention', 'stuck']);
  const BAD = new Set(['unprotected', 'attention', 'stuck']);

  let deps = { apiFetch: null, apiPost: null, isAdmin: () => false, getPositions: () => [],
               getChartTicker: () => null, onChange: () => {}, toast: null };
  const exits = new Map();         // position_id → latest snapshot
  const localErr = new Map();      // position_id → {msg, at}
  const pending = new Set();       // position_ids with a start/fill/cancel request in flight
  let timer = null, lastTerminalSig = '';

  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const $ = n => (n == null ? '—' : '$' + Number(n).toFixed(2));

  function active(pid) {
    const x = exits.get(pid);
    return !!x && !TERMINAL.has(x.status);
  }
  function canFillNow(pid) {
    const x = exits.get(pid);
    if (!x || !active(pid) || pending.has(pid)) return false;
    const atBid = x.price != null && x.bid != null && x.price <= x.bid + 1e-6;
    return x.status === 'working' && !atBid;
  }
  function canCancelExit(pid) {
    const x = exits.get(pid);
    return !!x && active(pid) && !pending.has(pid) && (x.status === 'working' || x.status === 'starting');
  }
  function canStart(pid) {
    if (!deps.isAdmin() || pending.has(pid) || active(pid)) return false;
    const pos = (deps.getPositions() || []).find(p => p.position_id === pid);
    return !disableReason(pos);
  }
  function recentDone(pid) {
    const x = exits.get(pid);
    return x && TERMINAL.has(x.status) && x._seenDoneAt && (Date.now() - x._seenDoneAt) < SHOW_DONE_MS ? x : null;
  }

  // ── text ───────────────────────────────────────────────────────────────────
  function statusLine(x) {
    const fill = `${x.filled}/${x.qty} filled`;
    switch (x.status) {
      case 'starting':   return x.mode === 'stop' ? 'Starting — cancelling stop…' : 'Starting exit…';
      case 'cancelling': return x.mode === 'oco' ? 'TP move rejected — cancelling OCO to sell…' : 'Cancelling stop…';
      case 'working':    return `Working @ ${$(x.price)} · ${fill}`;
      case 'restoring':  return `Stopping — restoring protection · ${fill}`;
      case 'filled':     return `Filled ${x.qty}/${x.qty}` + (x.avg_fill ? ` @ ${$(x.avg_fill)}` : '');
      case 'restored':   return 'Exit stopped — ' + (x.detail || 'protection restored');
      case 'aborted':    return 'Exit aborted — ' + (x.detail || '');
      default:           return '⚠ ' + (x.detail || x.status);
    }
  }
  function subLine(x) {
    if (TERMINAL.has(x.status)) return '';
    const parts = [];
    if (x.bid != null) parts.push(`bid ${$(x.bid)} · ask ${$(x.ask)}`);
    if (x.at_bid && x.at_bid_left_s != null) parts.push(`at bid · restores in ${Math.ceil(x.at_bid_left_s)}s`);
    else if (x.status === 'working') parts.push('walking to bid');
    parts.push(x.path === 'cancel_and_sell' ? 'fallback sell · OCO cancelled, re-placed if unfilled' :
               x.mode === 'oco' ? 'stop leg live' : x.mode === 'stop' ? 'stop cancelled' : x.mode === 'none' ? 'no stop' : 'limit');
    return parts.join(' · ');
  }
  function disableReason(pos) {
    if (!pos) return 'position not loaded';
    if (pos.state !== 'open') return pos.state === 'closing_pending' ? 'close pending' : String(pos.state || '');
    if (!(pos.contracts_open > 0)) return 'no contracts';
    return null;
  }

  // ── groups ─────────────────────────────────────────────────────────────────
  const groupKey = pids => 'g:' + pids.join(',');
  function slotPids(el) {
    const g = el.dataset.fxGroup;
    return g ? g.split(',').filter(Boolean) : [el.dataset.fxPid];
  }
  const anyActive = pids => pids.some(active);
  const canStartAny = pids => deps.isAdmin() && !pids.some(p => pending.has(p) || active(p)) &&
    pids.some(canStart);
  const canFillAny = pids => pids.some(canFillNow);
  const canCancelAny = pids => pids.some(canCancelExit);
  function groupInner(pids, kind, label, text, sKey) {
    const kb = kind === 'strip';
    const hint = k => (kb ? ` <kbd class="fx-kbd">${k}</kbd>` : '');
    const lbl = label ? `<span class="fx-lbl">${esc(label)}</span>` : '';
    const busy = pids.some(p => pending.has(p));
    const err = localErr.get(groupKey(pids));
    const xs = pids.map(p => exits.get(p)).filter(Boolean);
    if (anyActive(pids)) {
      const live = xs.filter(x => !TERMINAL.has(x.status));
      const filled = xs.reduce((a, x) => a + (x.filled || 0), 0);
      const qty = xs.reduce((a, x) => a + (x.qty || 0), 0);
      const st = live.length === 1 ? statusLine(live[0])
        : `${live.length} exits working · ${filled}/${qty} filled`;
      return `<div class="fx-live fx-live--pill" role="status" aria-live="polite">${lbl}` +
        `<span class="fx-st">${esc(st)}</span><span class="fx-acts">` +
        `<button type="button" class="fx-btn fx-fill" data-fx-act="fill"${canFillAny(pids) && !busy ? '' : ' disabled'}` +
        ` title="Move every working sell in this group straight to its bid${kb ? ' (B)' : ''}">Fill now${hint('B')}</button>` +
        `<button type="button" class="fx-btn fx-cancel" data-fx-act="cancel"${canCancelAny(pids) && !busy ? '' : ' disabled'}` +
        ` title="Stop every exit in this group and put the original protection back${kb ? ' (Esc)' : ''}">Cancel${hint('Esc')}</button>` +
        `</span></div>`;
    }
    const done = xs.filter(x => recentDone(x.position_id));
    const doneHtml = done.length ? `<span class="fx-done${done.some(x => BAD.has(x.status)) ? ' fx-done--bad' : done.every(x => x.status === 'filled') ? ' fx-done--ok' : ''}">` +
      esc(done.length === 1 ? statusLine(done[0]) : `${done.filter(x => x.status === 'filled').length}/${done.length} exits filled`) + '</span>' : '';
    const errHtml = err && Date.now() - err.at < SHOW_DONE_MS ? `<span class="fx-err">${esc(err.msg)}</span>` : '';
    const can = canStartAny(pids);
    if (!can && !busy && done.length && done.every(x => x.status === 'filled')) return doneHtml;
    const t = busy ? 'Starting…' : (text || 'Hold to exit all');
    return `<div class="fx-idle">${lbl}` +
      `<button type="button" class="fx-exit-btn fx-exit-btn--${kind} fx-exit-btn--group" data-fx-act="exit"${can && !busy ? '' : ' disabled'}` +
      ` aria-label="Press and hold to ${esc(t.replace(/^Hold to /i, '').toLowerCase())} (${pids.length} positions)"` +
      ` title="${esc(can ? 'Press and hold ' + window.ExitHold.getHoldMs() + ' ms: one exit per position (' + pids.length + '), each sells its own contracts at the mid and walks to the bid' : 'Exit unavailable — nothing startable in this group')}">` +
      `${esc(t)}${busy || !sKey ? '' : hint('Hold S')}</button>${doneHtml}${errHtml}</div>`;
  }

  // ── slot HTML ──────────────────────────────────────────────────────────────
  function slotInner(pid, kind, label, noKbd) {
    const pos = (deps.getPositions() || []).find(p => p.position_id === pid);
    const x = exits.get(pid);
    const busy = pending.has(pid);
    const err = localErr.get(pid);
    const lbl = label ? `<span class="fx-lbl">${esc(label)}</span>` : '';
    const kb = kind === 'strip' && !noKbd;
    const hint = k => (kb ? ` <kbd class="fx-kbd">${k}</kbd>` : '');
    if (x && active(pid)) {
      const canFill = canFillNow(pid);
      const canCancel = canCancelExit(pid);
      const compact = kind === 'pill' || kind === 'strip';
      return `<div class="fx-live${compact ? ' fx-live--pill' : ''}" role="status" aria-live="polite">` +
        lbl +
        `<span class="fx-st">${esc(statusLine(x))}</span>` +
        (compact ? '' : `<span class="fx-sub">${esc(subLine(x))}</span>`) +
        `<span class="fx-acts">` +
        `<button type="button" class="fx-btn fx-fill" data-fx-act="fill"${canFill && !busy ? '' : ' disabled'}` +
        ` title="Move the sell straight to the bid${kb ? ' (B)' : ''}">${kind === 'pill' ? 'Fill' : 'Fill now'}${x.bid != null && !compact ? ' @ ' + $(x.bid) : ''}${hint('B')}</button>` +
        `<button type="button" class="fx-btn fx-cancel" data-fx-act="cancel"${canCancel && !busy ? '' : ' disabled'}` +
        ` title="Stop exiting and put the original protection back${kb ? ' (Esc)' : ''}">Cancel${hint('Esc')}</button>` +
        `</span></div>`;
    }
    const done = recentDone(pid);
    const doneHtml = done ? `<span class="fx-done${BAD.has(done.status) ? ' fx-done--bad' : done.status === 'filled' ? ' fx-done--ok' : ''}">${esc(statusLine(done))}</span>` : '';
    const errHtml = err && Date.now() - err.at < SHOW_DONE_MS ? `<span class="fx-err">${esc(err.msg)}</span>` : '';
    if (!pos || pos.state === 'closed' || (done && done.status === 'filled')) {
      return doneHtml || errHtml || '';
    }
    const why = disableReason(pos);
    const dis = why || busy ? ' disabled' : '';
    const text = (busy ? 'Starting…' : kind === 'pill' ? 'Exit' : 'Hold to exit') + (busy ? '' : hint('Hold S'));
    return `<div class="fx-idle">${lbl}` +
      `<button type="button" class="fx-exit-btn fx-exit-btn--${kind}" data-fx-act="exit"${dis}` +
      ` aria-label="Press and hold to exit ${esc(pos.ticker || '')} ${esc(label || '')}"` +
      ` title="${esc(why ? 'Exit unavailable — ' + why : 'Press and hold ' + window.ExitHold.getHoldMs() + ' ms to exit: sell at the mid, walk to the bid' + (kb ? ' (or hold S)' : ''))}">` +
      `${text}</button>${doneHtml}${errHtml}</div>`;
  }

  function fillSlot(el) {
    if (!el || !deps.isAdmin()) { if (el) el.innerHTML = ''; return; }
    const holding = el.querySelector('.fx-holding');
    if (holding) return;                                  // never replace a button under the finger
    const kind = el.dataset.fxKind || 'card';
    if (el.dataset.fxGroup) {
      const pids = slotPids(el);
      el.innerHTML = groupInner(pids, kind, el.dataset.fxLabel || '', el.dataset.fxText || '',
        kind === 'strip' && el.dataset.fxKbd !== '0');
      el.classList.toggle('fx-slot--active', anyActive(pids));
    } else {
      const pid = el.dataset.fxPid;
      el.innerHTML = slotInner(pid, kind, el.dataset.fxLabel || '', el.dataset.fxKbd === '0');
      el.classList.toggle('fx-slot--active', active(pid));
    }
    wireSlot(el);
  }

  function wireSlot(el) {
    const group = !!el.dataset.fxGroup;
    const pids = slotPids(el), pid = pids[0];
    const btn = el.querySelector('[data-fx-act="exit"]');
    if (btn && !btn.disabled) {
      window.ExitHold.attach(btn, { onComplete: () => {
        if (group) { startMany(pids, el.dataset.fxToast || ''); } else start(pid);
      } });
    }
    for (const b of el.querySelectorAll('[data-fx-act="fill"], [data-fx-act="cancel"]')) {
      b.addEventListener('pointerdown', e => e.stopPropagation());
      b.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        if (b.disabled) return;
        if (b.dataset.fxAct === 'fill') pids.filter(canFillNow).forEach(fillNow);
        else pids.filter(canCancelExit).forEach(cancel);
      });
    }
  }

  function refreshAll() {
    document.querySelectorAll('.fx-slot[data-fx-pid]').forEach(fillSlot);
    renderSticky();
  }

  // ── sticky bar under the chart ────────────────────────────────────────────
  function renderSticky() {
    const bar = document.getElementById('fxSticky');
    if (!bar) return;
    if (window.ExitHold.active() && bar.querySelector('.fx-holding')) return;
    const t = (deps.getChartTicker() || '').toUpperCase();
    const list = deps.isAdmin() && t ? (deps.getPositions() || []).filter(p =>
      String(p.ticker || '').toUpperCase() === t && (p.state === 'open' || p.state === 'closing_pending'
        || exits.has(p.position_id))) : [];
    const multi = list.length > 1;
    const sig = list.map(p => p.position_id).join(',');
    if (bar.dataset.sig !== sig) {
      bar.dataset.sig = sig;
      bar.innerHTML = list.map(p => {
        const label = multi ? `${p.strike}${(p.direction || '').includes('put') ? 'P' : 'C'} ${String(p.expiry || '').slice(5).replace('-', '/')}` +
          (p.lots > 1 ? ` · lot ${p.lot}/${p.lots}` : '') : '';
        return `<div class="fx-row"><span class="fx-row-tk">${esc(p.ticker)} ${esc(p.contracts_open)}×</span>` +
          `<div class="fx-slot" data-fx-kind="sticky" data-fx-pid="${esc(p.position_id)}" data-fx-label="${esc(label)}"></div></div>`;
      }).join('');
    }
    let anyActive = false;
    bar.querySelectorAll('.fx-row').forEach(row => {
      const slot = row.querySelector('.fx-slot');
      fillSlot(slot);
      const on = active(slot.dataset.fxPid) || !!recentDone(slot.dataset.fxPid);
      row.classList.toggle('fx-row--active', on);
      row.classList.toggle('fx-row--idle', !on);
      anyActive = anyActive || on;
    });
    bar.classList.toggle('fx-sticky--has-active', anyActive);
    bar.hidden = !list.length;
  }

  // ── requests ───────────────────────────────────────────────────────────────
  function errText(e) {
    const d = (e && e.data && e.data.detail) || (e && e.message) || 'request failed';
    return String(d).slice(0, 140);
  }
  async function start(pid) {
    if (pending.has(pid) || active(pid)) return;
    pending.add(pid);
    localErr.delete(pid);
    refreshAll();
    try {
      const r = await deps.apiPost('/api/trading/fast-exit/start', { position_id: pid });
      if (r && r.exit) exits.set(pid, r.exit);
      else throw Object.assign(new Error('unexpected response'), { data: { detail: JSON.stringify(r).slice(0, 120) } });
    } catch (e) {
      localErr.set(pid, { msg: 'Exit not started — ' + errText(e), at: Date.now() });
      console.warn(TAG, 'start failed', e);
      if (deps.toast) deps.toast('Exit not started — ' + errText(e), 'error');
    } finally {
      pending.delete(pid);
      refreshAll();
      schedule(0);
    }
  }
  // One hold → one exit per position. Refusals come back per position (the rest still start).
  async function startMany(pids, what) {
    pids = (pids || []).filter(p => canStart(p));
    if (!pids.length) return;
    if (pids.length === 1) return start(pids[0]);
    const gk = groupKey(pids);
    pids.forEach(p => { pending.add(p); localErr.delete(p); });
    localErr.delete(gk);
    refreshAll();
    try {
      const r = await deps.apiPost('/api/trading/fast-exit/start-many', { position_ids: pids });
      for (const x of (r && r.exits) || []) exits.set(x.position_id, x);
      const refused = (r && r.refused) || [];
      for (const f of refused) localErr.set(f.position_id, { msg: 'Exit not started — ' + f.code + ': ' + f.detail, at: Date.now() });
      if (refused.length) {
        const msg = `${refused.length} of ${pids.length} not started — ` + refused.map(f => f.detail).join('; ');
        localErr.set(gk, { msg, at: Date.now() });
        if (deps.toast) deps.toast((what ? what + ': ' : '') + msg, 'error');
      }
    } catch (e) {
      localErr.set(gk, { msg: 'Exit not started — ' + errText(e), at: Date.now() });
      console.warn(TAG, 'start-many failed', e);
      if (deps.toast) deps.toast('Exit not started — ' + errText(e), 'error');
    } finally {
      pids.forEach(p => pending.delete(p));
      refreshAll();
      schedule(0);
    }
  }

  async function act(pid, path) {
    if (pending.has(pid)) return;
    pending.add(pid);
    refreshAll();
    try {
      const r = await deps.apiPost(path, { position_id: pid });
      if (r && r.exit) exits.set(pid, r.exit);
    } catch (e) {
      localErr.set(pid, { msg: errText(e), at: Date.now() });
      console.warn(TAG, path, 'failed', e);
    } finally {
      pending.delete(pid);
      refreshAll();
      schedule(0);
    }
  }
  const fillNow = pid => act(pid, '/api/trading/fast-exit/fill-now');
  const cancel = pid => act(pid, '/api/trading/fast-exit/cancel');

  // ── poll ───────────────────────────────────────────────────────────────────
  async function poll() {
    timer = null;
    if (!deps.isAdmin() || !deps.apiFetch) return;
    try {
      const r = await deps.apiFetch('/api/trading/fast-exit/status');
      for (const x of (r && r.exits) || []) {
        const prev = exits.get(x.position_id);
        const same = prev && prev.exit_id === x.exit_id;
        if (TERMINAL.has(x.status)) {
          // result shows for SHOW_DONE_MS from when this page saw it end; an exit that ended
          // long before the page loaded is not re-announced
          x._seenDoneAt = (same && prev._seenDoneAt) ||
            (same || Date.now() - x.started_at * 1000 < 4 * SHOW_DONE_MS ? Date.now() : 1);
        }
        exits.set(x.position_id, x);
      }
      const sig = [...exits.values()].filter(x => TERMINAL.has(x.status)).map(x => x.exit_id + x.status).join('|');
      if (sig !== lastTerminalSig) {
        const first = lastTerminalSig === '';
        lastTerminalSig = sig;
        if (!first) { try { deps.onChange(); } catch (e) { console.warn(TAG, 'onChange', e); } }
      }
    } catch (e) {
      if (!(e && (e.status === 403 || e.status === 404))) console.warn(TAG, 'status poll failed', e && e.message);
    }
    refreshAll();
    schedule();
  }
  function schedule(ms) {
    if (timer) clearTimeout(timer);
    const anyActive = [...exits.keys()].some(active) || pending.size > 0;
    timer = setTimeout(poll, ms != null ? ms : (anyActive ? FAST_MS : IDLE_MS));
  }

  // ── hold-duration setting ─────────────────────────────────────────────────
  function wireSetting(btn, pop) {
    if (!btn || !pop) return;
    const inp = pop.querySelector('input[type="range"]');
    const out = pop.querySelector('output');
    const sync = () => { inp.value = window.ExitHold.getHoldMs(); out.textContent = inp.value + ' ms'; };
    btn.addEventListener('click', e => {
      e.stopPropagation();
      sync();
      pop.hidden = !pop.hidden;
      btn.setAttribute('aria-expanded', String(!pop.hidden));
    });
    inp.addEventListener('input', () => {
      out.textContent = window.ExitHold.setHoldMs(inp.value) + ' ms';
      refreshAll();
    });
    document.addEventListener('click', e => {
      if (!pop.hidden && !pop.contains(e.target) && e.target !== btn) { pop.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
    });
  }

  window.FastExit = {
    init(d) {
      deps = { ...deps, ...(d || {}) };
      wireSetting(document.getElementById('fxSettingsBtn'), document.getElementById('fxSettingsPop'));
      schedule(0);
    },
    // Card slot (dashboard.js renderPositions). Empty for non-admins.
    cardSlotHtml(pos) {
      // scale-in: the card's exit is PER LOT (the strip row exits every lot of the contract)
      const lbl = pos.lots > 1 ? ` data-fx-label="lot ${esc(pos.lot)}/${esc(pos.lots)}"` : '';
      return `<div class="fx-slot" data-fx-kind="card" data-fx-pid="${esc(pos.position_id)}"${lbl}></div>`;
    },
    fill: fillSlot,
    refresh: refreshAll,
    isExiting: active,
    // keyboard shortcuts (js/exit-keys.js): same requests as the buttons
    start, fillNow, cancel, canStart, canFillNow, canCancel: canCancelExit,
    startMany, canStartAny, canFillAny, canCancelAny, anyActive,
    isPending: pid => pending.has(pid),
    snapshot: pid => exits.get(pid) || null,
    _debug: () => ({ exits: [...exits.values()], pending: [...pending] }),
  };
})();
