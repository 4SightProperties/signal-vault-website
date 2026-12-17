// cockpit-strip.js — position strip pinned to the top edge of the cockpit chart (admin cockpit).
//
// A row ABOVE the chart canvas (a sibling before .cc-chart-body in the chart panel's flex column),
// so the chart area shrinks to make room and the strip can never cover candles, price lines or
// their labels. Shown only while there is something to show:
//   held      an open position on the chart's ticker:
//             contract · ×qty · entry · live mid · P&L $ and % · option est. at the nearest
//             resistance / support · Re-sync · Exit control (js/fast-exit.js "strip" slot:
//             hold-to-exit / working @ $X · n/N filled / Fill now / Cancel, with S / B / Esc hints)
//             More than one position on the ticker → ‹ n/N › picks which one (the S / B / Esc target).
//   armed     no position, a contract armed in the cockpit: contract · mid · option est. at the
//             nearest resistance / support. After entry the same values move into the held row.
// Touch devices: the Exit control stays in the sticky bar under the chart (CSS hides the strip's).
//
// Data: window.CockpitProtect (protective-lines rows, selection, armed model, estimates, resync),
// deps.getPositions (live mid / P&L from the positions stream), deps.getSR (nearest SR levels).
// Also provides window.CockpitToast (one small aria-live toast for the cockpit).
(() => {
  'use strict';

  const TAG = '[strip]';
  let deps = { getPositions: () => [], getSR: () => null, isAdmin: () => false };
  let el = null, infoEl = null, actsEl = null, slotEl = null, resyncBtn = null, navEl = null;
  let resyncBusy = false;
  let bound = false;

  const esc = s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const num = v => { const n = typeof v === 'number' ? v : parseFloat(v); return Number.isFinite(n) ? n : null; };
  const $ = n => (n == null ? '—' : '$' + Number(n).toFixed(2));
  const f2 = n => (n == null ? '—' : Number(n).toFixed(2));
  const signed$ = v => (v == null ? '—' : (v < 0 ? '−$' : '+$') + Math.abs(v).toFixed(2));
  const signedPct = v => (v == null ? '' : (v < 0 ? '−' : '+') + Math.abs(v).toFixed(1) + '%');

  // ── toast ──────────────────────────────────────────────────────────────────
  let toastEl = null, toastTimer = null;
  function toast(msg, kind) {
    if (!toastEl || !toastEl.isConnected) {
      toastEl = document.createElement('div');
      toastEl.className = 'ck-toast';
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'assertive');
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.className = 'ck-toast ck-toast--' + (kind || 'info') + ' ck-toast--on';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.className = 'ck-toast'; }, kind === 'error' ? 6000 : 3500);
  }
  window.CockpitToast = toast;

  // ── element ────────────────────────────────────────────────────────────────
  function ensureEl() {
    if (el && el.isConnected) return el;
    const L = window.CockpitChart && window.CockpitChart._lwc ? window.CockpitChart._lwc() : null;
    const body = L && L.host ? L.host.parentElement : document.querySelector('#chartPanel .cc-chart-body');
    if (!body || !body.parentElement) return null;
    el = document.createElement('div');
    el.className = 'cp-strip';
    el.hidden = true;
    el.setAttribute('aria-label', 'Position');
    el.innerHTML = '<div class="cps-nav"></div><div class="cps-info"></div>' +
      '<div class="cps-acts"><button type="button" class="cps-resync" hidden>Re-sync</button>' +
      '<div class="fx-slot" data-fx-kind="strip"></div></div>';
    body.parentElement.insertBefore(el, body);
    navEl = el.querySelector('.cps-nav');
    infoEl = el.querySelector('.cps-info');
    actsEl = el.querySelector('.cps-acts');
    slotEl = el.querySelector('.fx-slot');
    resyncBtn = el.querySelector('.cps-resync');
    resyncBtn.addEventListener('click', onResync);
    navEl.addEventListener('click', e => {
      const b = e.target.closest('[data-step]');
      if (!b) return;
      const st = window.CockpitProtect.state();
      const ids = st.positions.map(p => p.position_id);
      const i = ids.indexOf(st.selectedPid);
      const n = ids.length;
      if (n > 1) window.CockpitProtect.select(ids[(i + Number(b.dataset.step) + n) % n]);
    });
    return el;
  }

  // ── option estimates at the nearest resistance / support ──────────────────
  function srPair() {
    const sr = deps.getSR ? deps.getSR() : null;
    return { up: sr ? num(sr.up) : null, dn: sr ? num(sr.dn) : null };
  }
  function estHtml() {
    const CP = window.CockpitProtect;
    if (!CP.estOn()) return '';
    const { up, dn } = srPair();
    const one = (tag, S, cls) => {
      if (S == null) return '';
      const e = CP.estimate(S);
      if (!e || e.now == null) return '';
      const closeTxt = e.close != null ? ` · ${$(e.close)} by close` : '';
      return `<span class="cps-est ${cls}" title="Option value if the stock is at ${f2(S)}: now (projection grid Now column)` +
        `${e.close != null ? ' and at today’s close (grid Close column)' : ''}; ±% vs ${e.basisName} ${$(e.basis)}. Same model as the grid; σ held.">` +
        `${tag} ${f2(S)} ≈ ${$(e.now)} now${e.pct ? ' (' + e.pct + ')' : ''}${closeTxt}</span>`;
    };
    const parts = [one('R', up, 'cps-est--r'), one('S', dn, 'cps-est--s')].filter(Boolean);
    return parts.length ? `<span class="cps-group">${parts.join('')}</span>` : '';
  }

  // ── render ─────────────────────────────────────────────────────────────────
  function liveFor(pid) {
    return (deps.getPositions() || []).find(p => p.position_id === pid) || null;
  }
  function render() {
    const CP = window.CockpitProtect;
    if (!CP || !ensureEl()) return;
    const st = CP.state();
    if (st.readOnly || !deps.isAdmin()) { el.hidden = true; return; }
    const rows = st.positions;
    const pos = rows.find(p => p.position_id === st.selectedPid) || null;
    const holding = !!(slotEl.querySelector('.fx-holding'));
    if (pos) {
      const live = liveFor(pos.position_id) || {};
      const qty = num(live.contracts_open) != null ? num(live.contracts_open) : num(pos.qty);
      const entry = num(live.entry_price) != null ? num(live.entry_price) : num(pos.entry_price);
      const q = pos.quote || {};
      const mid = num(live.current_price) != null ? num(live.current_price) : num(q.mid);
      let pnl = num(live.unrealized_pnl), pnlPct = num(live.unrealized_pnl_pct);
      if (pnl == null && mid != null && entry) pnl = (mid - entry) * (qty || 0) * 100;
      if (pnlPct == null && mid != null && entry) pnlPct = (mid / entry - 1) * 100;
      const cls = pnl == null ? '' : pnl >= 0 ? ' cps-pos' : ' cps-neg';
      navEl.innerHTML = rows.length > 1
        ? `<button type="button" class="cps-nav-btn" data-step="-1" aria-label="Previous position">‹</button>` +
          `<span class="cps-nav-n">${rows.indexOf(pos) + 1}/${rows.length}</span>` +
          `<button type="button" class="cps-nav-btn" data-step="1" aria-label="Next position">›</button>`
        : '';
      infoEl.innerHTML =
        `<span class="cps-k">${esc(pos.contract)}</span>` +
        `<span class="cps-v">×${qty != null ? qty : '—'}</span>` +
        `<span class="cps-v"><i>entry</i> ${$(entry)}</span>` +
        `<span class="cps-v"><i>mid</i> ${$(mid)}</span>` +
        `<span class="cps-pnl${cls}">${signed$(pnl)} ${signedPct(pnlPct)}</span>` +
        estHtml();
      // Re-sync (OCO legs with a recorded stock level)
      const rs = pos.resync;
      const showRs = pos.shape === 'oco_bracket' && rs;
      resyncBtn.hidden = !showRs;
      if (showRs) {
        const can = !!rs.available && (rs.changed || []).length > 0 && !resyncBusy;
        resyncBtn.disabled = !can;
        resyncBtn.textContent = resyncBusy ? 'Re-syncing…' : 'Re-sync';
        resyncBtn.title = resyncTitle(pos, rs);
        resyncBtn.classList.toggle('cps-resync--due', can && (pos.legs || []).some(l => l.drift && l.drift.warn));
      }
      if (!holding && slotEl.dataset.fxPid !== pos.position_id) {
        slotEl.dataset.fxPid = pos.position_id;
        slotEl.dataset.fxLabel = '';
      }
      if (!holding && window.FastExit) window.FastExit.fill(slotEl);
      actsEl.hidden = false;
      el.dataset.mode = 'held';
      el.hidden = false;
      return;
    }
    if (holding) return;
    slotEl.removeAttribute('data-fx-pid');
    slotEl.innerHTML = '';
    resyncBtn.hidden = true;
    navEl.innerHTML = '';
    const a = st.armed;
    if (a && a.ticker === st.ticker) {
      const q = (st.armedModel && st.armedModel.quote) || {};
      const mid = num(a.mid) != null ? num(a.mid) : num(q.mid);
      const est = st.armedModel ? estHtml() : `<span class="cps-muted">pricing…</span>`;
      infoEl.innerHTML = `<span class="cps-tag">Armed</span><span class="cps-k">${esc(a.label)}</span>` +
        `<span class="cps-v"><i>mid</i> ${$(mid)}</span>` + est;
      actsEl.hidden = true;
      el.dataset.mode = 'armed';
      el.hidden = false;
      return;
    }
    el.hidden = true;
    el.dataset.mode = '';
  }

  function resyncTitle(pos, rs) {
    const parts = [];
    for (const leg of ['stop', 'tp']) {
      const d = rs[leg];
      if (!d) continue;
      const nm = leg === 'stop' ? 'stop' : 'TP';
      parts.push(`${nm} ${$(d.old)} → ${d.new != null ? $(d.new) : '—'} (stock ${f2(d.anchor_stock)}` +
        `${d.floored ? ', held at the floor' : ''})`);
    }
    const fl = pos.floor && pos.floor.premium != null
      ? ` · stop floor ${$(pos.floor.premium)} (${Math.round((pos.floor.pct || 0) * 100)}% of entry, fixed)` : '';
    if (!rs.available || !(rs.changed || []).length) {
      return `Re-sync unavailable — ${rs.reason || 'nothing to change'}${parts.length ? ' · ' + parts.join(' · ') : ''}${fl}`;
    }
    return `Re-sync the broker bracket to your stock levels: ${parts.join(' · ')}${fl}. Modifies the OCO legs in place; nothing else changes.`;
  }

  async function onResync() {
    const CP = window.CockpitProtect;
    const pos = CP && CP.selected();
    if (!pos || resyncBusy) return;
    resyncBusy = true;
    render();
    try {
      const r = await CP.resync(pos.position_id);
      const res = (r && r.result) || {};
      if (r && r.ok) {
        const ch = (r.plan && r.plan.changed) || [];
        toast(`Re-synced ${pos.contract}: ` + ch.map(l => `${l === 'stop' ? 'stop' : 'TP'} ${$((r.plan[l] || {}).new)}`).join(' · '), 'ok');
      } else {
        toast(`Re-sync rejected — old bracket kept. ${res.error || ''}`.trim(), 'error');
      }
    } catch (e) {
      const d = (e && e.data && e.data.detail) || (e && e.message) || 'request failed';
      toast('Re-sync not sent — ' + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 160), 'error');
      console.warn(TAG, 'resync failed', e);
    } finally {
      resyncBusy = false;
      render();
    }
  }

  window.CockpitStrip = {
    init(d) {
      deps = { ...deps, ...(d || {}) };
      if (!bound && window.CockpitProtect) {
        bound = true;
        window.CockpitProtect.onChange(() => {
          render();
          if (window.CockpitChart && window.CockpitChart.refreshLegend) window.CockpitChart.refreshLegend();
        });
      }
      render();
      // levels / SR / live mid can land after the last data event — cheap re-render while shown
      setInterval(() => { if (el && !el.hidden && !document.hidden) { try { render(); } catch (e) { console.warn(TAG, e); } } }, 2000);
    },
    refresh: render,
    // the strip's Exit button (S holds it; the ring centres on it)
    exitButton() {
      return el && !el.hidden ? el.querySelector('.fx-slot [data-fx-act="exit"]') : null;
    },
    _debug() {
      return { hidden: !el || el.hidden, mode: el ? el.dataset.mode : null,
               text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
               height: el && !el.hidden ? el.offsetHeight : 0 };
    },
  };
})();
