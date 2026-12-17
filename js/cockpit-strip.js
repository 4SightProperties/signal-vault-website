// cockpit-strip.js — position strip pinned to the top edge of the cockpit chart (admin cockpit).
//
// A row ABOVE the chart canvas (a sibling before .cc-chart-body in the chart panel's flex column),
// so the chart area shrinks to make room and the strip can never cover candles, price lines or
// their labels. Shown only while there is something to show:
//   held      one ROW PER CONTRACT HELD on the chart's ticker (a different strike or a call + put on the
//             same ticker = separate rows; a scale-in = several lots of one contract = one row, "· 2 lots"):
//             strike+side · contract · ×qty · entry (qty-weighted) · live mid · P&L $ and % (summed over the
//             row's lots) · option est. (selected row) · Re-sync (per lot: each lot's own anchors / OCO) ·
//             Exit control (js/fast-exit.js "strip" slot; a scale-in row exits EVERY lot, each on its own
//             bracket — per-lot exit is on each position card). Click a row to make it the S / B / Esc target.
//             More than one position on the ticker → a total line on top: combined P&L for the ticker +
//             "Exit all <ticker>" (same press-and-hold; one fast exit per position).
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
  let el = null, totalEl = null, rowsEl = null;
  let groups = [];               // [{key: option_symbol, lots: [protective-lines rows], pids, qty, …}]
  let sig = '';                  // row skeleton signature (rebuilt only when the set of rows changes)
  const resyncBusy = new Set();  // group keys with a re-sync in flight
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
    el.setAttribute('aria-label', 'Positions');
    el.innerHTML = '<div class="cps-total" hidden></div><div class="cps-rows"></div>';
    body.parentElement.insertBefore(el, body);
    totalEl = el.querySelector('.cps-total');
    rowsEl = el.querySelector('.cps-rows');
    sig = '';
    // a click on a row (not on its buttons) selects it: the S / B / Esc target
    rowsEl.addEventListener('click', e => {
      if (e.target.closest('button, .fx-slot')) return;
      const row = e.target.closest('.cps-row[data-key]');
      const g = row && groups.find(x => x.key === row.dataset.key);
      if (g && window.CockpitProtect) window.CockpitProtect.select(g.lots[0].position_id);
    });
    rowsEl.addEventListener('click', e => {
      const b = e.target.closest('.cps-resync');
      if (!b || b.disabled) return;
      const g = groups.find(x => x.key === b.dataset.key);
      if (g) onResync(g);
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

  // ── data ───────────────────────────────────────────────────────────────────
  function liveFor(pid) {
    return (deps.getPositions() || []).find(p => p.position_id === pid) || null;
  }
  // One position (lot): qty, entry, mid, P&L and cost, live stream first, protective-lines row second.
  function figures(pos) {
    const live = liveFor(pos.position_id) || {};
    const qty = num(live.contracts_open) != null ? num(live.contracts_open) : num(pos.qty);
    const entry = num(live.entry_price) != null ? num(live.entry_price) : num(pos.entry_price);
    const q = pos.quote || {};
    const mid = num(live.current_price) != null ? num(live.current_price) : num(q.mid);
    let pnl = num(live.unrealized_pnl);
    if (pnl == null && mid != null && entry) pnl = (mid - entry) * (qty || 0) * 100;
    const cost = entry && qty ? entry * qty * 100 : null;
    return { qty, entry, mid, pnl, cost };
  }
  // Positions grouped by contract: a scale-in (several lots on one option symbol) is ONE row whose
  // exit defaults to every lot; a different strike or side is its own row.
  function groupRows(rows) {
    const by = new Map();
    for (const p of rows) {
      const k = p.option_symbol || p.position_id;
      if (!by.has(k)) by.set(k, { key: k, lots: [] });
      by.get(k).lots.push(p);
    }
    const out = [...by.values()];
    for (const g of out) {
      g.lots.sort((a, b) => (a.lot || 1) - (b.lot || 1));
      const f = g.lots.map(figures);
      g.qty = f.reduce((a, x) => a + (x.qty || 0), 0);
      const cost = f.reduce((a, x) => a + (x.cost || 0), 0);
      g.entry = g.qty ? cost / (g.qty * 100) : null;
      g.mid = f.map(x => x.mid).find(v => v != null);
      g.mid = g.mid == null ? null : g.mid;
      g.pnl = f.some(x => x.pnl != null) ? f.reduce((a, x) => a + (x.pnl || 0), 0) : null;
      g.cost = cost || null;
      g.pct = g.pnl != null && g.cost ? g.pnl / g.cost * 100 : null;
      g.pids = g.lots.map(p => p.position_id);
      const p0 = g.lots[0];
      g.label = String(p0.contract || '') + (g.lots.length > 1 ? ` · ${g.lots.length} lots` : '');
      g.toast = `${p0.contract} ×${g.qty}` + (g.lots.length > 1 ? ` (${g.lots.length} lots)` : '');
    }
    return out;
  }
  function selectedGroup() {
    const CP = window.CockpitProtect;
    if (!CP) return null;
    const pid = CP.state().selectedPid;
    return groups.find(g => g.pids.includes(pid)) || null;
  }

  // ── render ─────────────────────────────────────────────────────────────────
  function rowSkeleton(g) {
    const multi = g.lots.length > 1;
    const slot = multi
      ? `<div class="fx-slot" data-fx-kind="strip" data-fx-group="${esc(g.pids.join(','))}" data-fx-text="Hold to exit" data-fx-toast="${esc(g.toast)}"></div>`
      : `<div class="fx-slot" data-fx-kind="strip" data-fx-pid="${esc(g.pids[0])}"></div>`;
    return `<div class="cps-row" data-key="${esc(g.key)}" data-side="${esc(String(g.lots[0].direction || '').toLowerCase())}">` +
      `<div class="cps-info"></div><div class="cps-acts">` +
      `<button type="button" class="cps-resync" data-key="${esc(g.key)}" hidden>Re-sync</button>${slot}</div></div>`;
  }
  function render() {
    const CP = window.CockpitProtect;
    if (!CP || !ensureEl()) return;
    const st = CP.state();
    if (st.readOnly || !deps.isAdmin()) { el.hidden = true; return; }
    const holding = !!el.querySelector('.fx-holding');
    const rows = st.positions;
    if (rows.length) {
      groups = groupRows(rows);
      const nsig = 'held|' + groups.map(g => g.key + ':' + g.pids.join('+')).join(',');
      if (nsig !== sig && !holding) {
        sig = nsig;
        rowsEl.innerHTML = groups.map(rowSkeleton).join('');
        totalEl.innerHTML = '';
      }
      const sel = selectedGroup() || groups[0];
      const many = groups.length > 1;
      for (const g of groups) {
        const row = rowsEl.querySelector(`.cps-row[data-key="${CSS.escape(g.key)}"]`);
        if (!row) continue;
        const isSel = g === sel;
        row.classList.toggle('cps-row--sel', many && isSel);
        row.setAttribute('aria-current', isSel ? 'true' : 'false');
        row.title = many && !isSel ? 'Click to make this the S / B / Esc target' : '';
        const cls = g.pnl == null ? '' : g.pnl >= 0 ? ' cps-pos' : ' cps-neg';
        row.querySelector('.cps-info').innerHTML =
          `<span class="cps-side cps-side--${g.lots[0].direction === 'put' ? 'p' : 'c'}">${esc(g.lots[0].side_label || '')}</span>` +
          `<span class="cps-k">${esc(g.label)}</span>` +
          `<span class="cps-v">×${g.qty || '—'}</span>` +
          `<span class="cps-v"><i>entry</i> ${$(g.entry)}</span>` +
          `<span class="cps-v"><i>mid</i> ${$(g.mid)}</span>` +
          `<span class="cps-pnl${cls}">${signed$(g.pnl)} ${signedPct(g.pct)}</span>` +
          (isSel ? estHtml() : '');
        renderResync(row.querySelector('.cps-resync'), g);
        const slot = row.querySelector('.fx-slot');
        slot.dataset.fxKbd = isSel ? '1' : '0';
        if (window.FastExit) window.FastExit.fill(slot);
      }
      // ticker total + Exit all (more than one position on the ticker)
      const all = groups.flatMap(g => g.pids);
      if (all.length > 1) {
        const pnl = groups.some(g => g.pnl != null) ? groups.reduce((a, g) => a + (g.pnl || 0), 0) : null;
        const cost = groups.reduce((a, g) => a + (g.cost || 0), 0);
        const pct = pnl != null && cost ? pnl / cost * 100 : null;
        const cls = pnl == null ? '' : pnl >= 0 ? ' cps-pos' : ' cps-neg';
        if (!totalEl.querySelector('.fx-slot')) {
          totalEl.innerHTML = '<div class="cps-info"></div><div class="cps-acts"><div class="fx-slot" data-fx-kind="strip" data-fx-kbd="0"></div></div>';
        }
        totalEl.querySelector('.cps-info').innerHTML =
          `<span class="cps-tag">${esc(st.ticker || '')} total</span>` +
          `<span class="cps-v">${all.length} positions</span>` +
          `<span class="cps-pnl${cls}">${signed$(pnl)} ${signedPct(pct)}</span>`;
        const slot = totalEl.querySelector('.fx-slot');
        if (!totalEl.querySelector('.fx-holding')) {
          slot.dataset.fxGroup = all.join(',');
          slot.dataset.fxText = `Exit all ${st.ticker || ''}`.trim();
          slot.dataset.fxToast = `Exit all ${st.ticker || ''} (${all.length} positions)`;
          if (window.FastExit) window.FastExit.fill(slot);
        }
        totalEl.hidden = false;
      } else if (!totalEl.querySelector('.fx-holding')) {
        totalEl.hidden = true;
        totalEl.innerHTML = '';
      }
      el.dataset.mode = 'held';
      el.dataset.rows = String(groups.length);
      el.hidden = false;
      return;
    }
    if (holding) return;
    groups = [];
    totalEl.hidden = true;
    totalEl.innerHTML = '';
    const a = st.armed;
    if (a && a.ticker === st.ticker) {
      if (sig !== 'armed') {
        sig = 'armed';
        rowsEl.innerHTML = '<div class="cps-row"><div class="cps-info"></div></div>';
      }
      const q = (st.armedModel && st.armedModel.quote) || {};
      const mid = num(a.mid) != null ? num(a.mid) : num(q.mid);
      const est = st.armedModel ? estHtml() : `<span class="cps-muted">pricing…</span>`;
      rowsEl.querySelector('.cps-info').innerHTML = `<span class="cps-tag">Armed</span><span class="cps-k">${esc(a.label)}</span>` +
        `<span class="cps-v"><i>mid</i> ${$(mid)}</span>` + est;
      el.dataset.mode = 'armed';
      el.dataset.rows = '1';
      el.hidden = false;
      return;
    }
    sig = '';
    rowsEl.innerHTML = '';
    el.hidden = true;
    el.dataset.mode = '';
  }

  // Re-sync is per position (lot): its own stock anchors, its own OCO. A scale-in row re-syncs
  // each lot that has something to change, one request per lot; other rows are never touched.
  function resyncable(p) { return p.shape === 'oco_bracket' && p.resync; }
  function renderResync(btn, g) {
    const lots = g.lots.filter(resyncable);
    btn.hidden = !lots.length;
    if (!lots.length) return;
    const due = lots.filter(p => p.resync.available && (p.resync.changed || []).length);
    const busy = resyncBusy.has(g.key);
    btn.disabled = !due.length || busy;
    btn.textContent = busy ? 'Re-syncing…' : (g.lots.length > 1 && due.length ? `Re-sync ${due.length}/${g.lots.length}` : 'Re-sync');
    btn.title = lots.map(p => (g.lots.length > 1 ? `Lot ${p.lot}: ` : '') + resyncTitle(p, p.resync)).join('\n');
    btn.classList.toggle('cps-resync--due', !!due.length && due.some(p => (p.legs || []).some(l => l.drift && l.drift.warn)));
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
    return `Re-sync ${pos.side_label || pos.contract}${pos.lots > 1 ? ' lot ' + pos.lot : ''} to your stock levels: ${parts.join(' · ')}${fl}. Modifies this position's OCO legs in place; nothing else changes.`;
  }

  async function onResync(g) {
    const CP = window.CockpitProtect;
    if (!CP || resyncBusy.has(g.key)) return;
    const due = g.lots.filter(p => resyncable(p) && p.resync.available && (p.resync.changed || []).length);
    if (!due.length) return;
    resyncBusy.add(g.key);
    render();
    const ok = [], bad = [];
    for (const pos of due) {
      const tag = pos.side_label + (pos.lots > 1 ? ' L' + pos.lot : '');
      try {
        const r = await CP.resync(pos.position_id);
        const res = (r && r.result) || {};
        if (r && r.ok) {
          const ch = (r.plan && r.plan.changed) || [];
          ok.push(`${tag} ` + ch.map(l => `${l === 'stop' ? 'stop' : 'TP'} ${$((r.plan[l] || {}).new)}`).join(' · '));
        } else {
          bad.push(`${tag} rejected — old bracket kept. ${res.error || ''}`.trim());
        }
      } catch (e) {
        const d = (e && e.data && e.data.detail) || (e && e.message) || 'request failed';
        bad.push(`${tag} not sent — ` + String(typeof d === 'string' ? d : JSON.stringify(d)).slice(0, 160));
        console.warn(TAG, 'resync failed', pos.position_id, e);
      }
    }
    resyncBusy.delete(g.key);
    if (bad.length) toast('Re-sync: ' + [...ok.map(x => 'Re-synced ' + x), ...bad].join(' · '), 'error');
    else toast(`Re-synced ${g.lots[0].contract}: ` + ok.join(' · '), 'ok');
    render();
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
    // the SELECTED row's Exit button (S holds it; the ring centres on it)
    exitButton() {
      if (!el || el.hidden) return null;
      const g = selectedGroup() || groups[0];
      const row = g && rowsEl.querySelector(`.cps-row[data-key="${CSS.escape(g.key)}"]`);
      return row ? row.querySelector('.fx-slot [data-fx-act="exit"]') : null;
    },
    // the S / B / Esc target: every lot of the selected contract row
    selectedGroup() {
      const g = selectedGroup() || groups[0];
      return g ? { key: g.key, pids: g.pids.slice(), label: g.toast, lots: g.lots.length, qty: g.qty } : null;
    },
    _debug() {
      return { hidden: !el || el.hidden, mode: el ? el.dataset.mode : null,
               text: el ? el.textContent.replace(/\s+/g, ' ').trim() : '',
               height: el && !el.hidden ? el.offsetHeight : 0,
               rows: groups.map(g => ({ key: g.key, pids: g.pids, qty: g.qty, pnl: g.pnl, label: g.label,
                                        text: (rowsEl.querySelector(`.cps-row[data-key="${CSS.escape(g.key)}"]`) || {}).textContent })),
               total: totalEl && !totalEl.hidden ? totalEl.textContent.replace(/\s+/g, ' ').trim() : null };
    },
  };
})();
