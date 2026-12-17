// chart-popout.js — bootstrap for chart.html (the cockpit chart in its own window).
//
// Auth: reuses the cockpit's Discord token from localStorage (same origin); no sign-in here.
// Ticker: follows the cockpit over BroadcastChannel 'sv.chart.bus.v1' ({type:'focus'}),
//         asking for the current one on open ({type:'hello'}); ?t= seeds it.
// Live bar: the cockpit relays its websocket's forming_bar messages ({type:'ws'}); with no
//         cockpit open, chart.js falls back to polling /api/bars once the stream goes quiet.
(() => {
  'use strict';
  const TAG = '[chart-popout]';
  const BUS = 'sv.chart.bus.v1';

  function msg(text) {
    const m = document.getElementById('chartMsg');
    if (m) { m.textContent = text; m.style.display = text ? '' : 'none'; }
  }
  function setTitle(t) {
    const el = document.getElementById('popTicker');
    if (el) el.textContent = t || '—';
    document.title = (t ? t + ' · ' : '') + 'Chart — Signal Vault';
  }

  try {
    if (!window.CockpitChart) { msg('Chart module failed to load'); return; }
    // discord-auth.js declares `const DiscordAuth` (a global binding, not a window property)
    const token = typeof DiscordAuth !== 'undefined' ? DiscordAuth.getToken() : null;
    if (!token) { msg('Not signed in — sign in on the cockpit, then reopen the pop-out'); return; }
    const API = CONFIG.backendUrl;

    async function apiFetch(path, opts) {
      // opts: { signal, priority } from chart.js (abort on ticker change, queue hint)
      const o = opts || {};
      const res = await fetch(API + path, { headers: { Authorization: 'Bearer ' + token },
                                            signal: o.signal, priority: o.priority });
      if (res.status === 401 || res.status === 403) msg('Session expired — refresh the cockpit, then reopen the pop-out');
      if (!res.ok) throw Object.assign(new Error(res.status + ' ' + path), { status: res.status });
      return res.json();
    }

    // wsSend: the socket is the cockpit's (which subscribes to the same ticker), so report
    // the subscription as sent; forming bars arrive relayed over the channel.
    CockpitChart.init({ apiFetch, wsSend: () => true });
    // GEX levels: Elite / admin only, same gate as the cockpit
    apiFetch('/api/me').then(me => CockpitChart.setGexAccess(!!(me && (me.is_admin || me.tier === 'elite'))))
      .catch(() => { /* stays off */ });
    // Protective stop / TP lines: read-only here in v1 (drag + commit live in the cockpit).
    if (window.CockpitProtect) window.CockpitProtect.init({ apiFetch, readOnly: true });

    let current = null;
    const follow = (t) => {
      const next = t ? String(t).toUpperCase() : null;
      if (!next || next === current) return;
      current = next;
      setTitle(next);
      CockpitChart.setTicker(next);
      if (window.CockpitProtect) window.CockpitProtect.setTicker(next);
    };

    const seed = new URLSearchParams(location.search).get('t');
    if (seed && /^[A-Za-z0-9.^$:]{1,10}$/.test(seed)) follow(seed);

    if (!('BroadcastChannel' in window)) {
      console.warn(TAG, 'BroadcastChannel unsupported — pop-out will not follow the cockpit');
      return;
    }
    const bus = new BroadcastChannel(BUS);
    bus.onmessage = (ev) => {
      const m = ev && ev.data;
      if (!m || typeof m !== 'object') return;
      try {
        if (m.type === 'focus') {
          follow(m.ticker);
          CockpitChart.setSignalSetup(typeof m.setup === 'string' ? m.setup : null);
        }
        else if (m.type === 'ws' && m.msg && typeof m.msg === 'object') CockpitChart.onWsMessage(m.msg);
      } catch (e) { console.warn(TAG, 'bus message failed:', e && e.message ? e.message : e); }
    };
    bus.postMessage({ type: 'hello' });
  } catch (e) {
    console.warn(TAG, 'init failed:', e && e.message ? e.message : e);
    msg('Pop-out failed to start');
  }
})();
