(function () {
  'use strict';

  // ================================================================ Hilfen

  const $ = (sel, el) => (el || document).querySelector(sel);
  const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const KIND = {
    image: ['Bild', 'bi-image'],
    imageConvert: ['Bild', 'bi-image'],
    video: ['Video', 'bi-film'],
    pdf: ['PDF', 'bi-file-earmark-pdf'],
    office: ['Office', 'bi-file-earmark-slides'],
    web: ['Webseite', 'bi-globe'],
    html: ['HTML', 'bi-filetype-html'],
  };
  const STATUS = {
    ready: ['bereit', 'text-bg-success'],
    queued: ['wartet auf Verarbeitung', 'text-bg-secondary'],
    running: ['wird verarbeitet …', 'text-bg-info'],
    error: ['Fehler', 'text-bg-danger'],
  };
  const ACCEPT = '.jpg,.jpeg,.jfif,.png,.apng,.gif,.webp,.avif,.svg,.svgz,.bmp,.ico,.tif,.tiff,.heic,.heif,' +
    '.mp4,.m4v,.webm,.ogv,.ogg,.mov,.mkv,.avi,.wmv,.mpg,.mpeg,.ts,.m2ts,.mts,.3gp,.flv,.pdf,' +
    '.ppt,.pptx,.pps,.ppsx,.odp,.doc,.docx,.odt,.rtf,.xls,.xlsx,.ods,.url,.json,.html,.htm';

  function ago(ts, now) {
    if (!ts) return '–';
    const s = Math.max(0, Math.round(((now || Date.now()) - ts) / 1000));
    if (s < 60) return `vor ${s} s`;
    if (s < 3600) return `vor ${Math.round(s / 60)} min`;
    if (s < 86400) return `vor ${Math.round(s / 3600)} h`;
    return `vor ${Math.round(s / 86400)} d`;
  }
  const since = (ts, now) => ago(ts, now).replace('vor ', '');

  /** SQLite-Zeit (UTC, "YYYY-MM-DD HH:MM:SS") lesbar in Ortszeit. */
  function dbDate(s) {
    if (!s) return '–';
    const d = new Date(String(s).replace(' ', 'T') + 'Z');
    return isNaN(d) ? s : d.toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
  }

  function fmtDur(sec) {
    if (!sec && sec !== 0) return '';
    sec = Math.round(sec);
    if (sec < 60) return `${sec} s`;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')} h` : `${m}:${String(s).padStart(2, '0')} min`;
  }

  /** Wert für Eingabefelder: "30" bzw. "1:30" bzw. "1:05:00" – wird von parseDur wieder gelesen. */
  function durInput(sec) {
    if (!sec) return '';
    sec = Math.round(sec);
    if (sec < 60) return String(sec);
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = String(sec % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  }

  /** "30", "30s", "1:30", "1:05:00", "2m", "1m30s" -> Sekunden; "" -> null; ungültig -> NaN */
  function parseDur(t) {
    t = String(t || '').trim().toLowerCase().replace(/\s+/g, '').replace(',', '.').replace(/(min|sek|s|h)$/, (x) => (/^\d+:\d/.test(t) ? '' : x));
    if (!t) return null;
    let m = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(t);
    if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    m = /^(\d+):(\d{1,2})$/.exec(t);
    if (m) return Number(m[1]) * 60 + Number(m[2]);
    m = /^(?:(\d+)h)?(?:(\d+)(?:min|m))?(?:(\d+(?:\.\d+)?)(?:sek|sec|s)?)?$/.exec(t);
    if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return NaN;
    return Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  }

  function size(b) {
    if (b >= 1e9) return (b / 1e9).toFixed(1).replace('.', ',') + ' GB';
    if (b >= 1e6) return (b / 1e6).toFixed(1).replace('.', ',') + ' MB';
    if (b >= 1e3) return Math.round(b / 1e3) + ' kB';
    return b + ' B';
  }

  class ApiError extends Error {
    constructor(msg, status) {
      super(msg);
      this.status = status;
    }
  }

  async function api(method, url, body) {
    const opt = { method, headers: { 'X-DS': '1' }, cache: 'no-store' };
    if (body !== undefined) {
      opt.headers['Content-Type'] = 'application/json';
      opt.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(url, opt);
    } catch (e) {
      throw new ApiError('Server nicht erreichbar', 0);
    }
    let data = null;
    try {
      data = await res.json();
    } catch { /* kein JSON */ }
    if (res.status === 401 && url !== '/api/login') {
      showLogin();
      throw new ApiError('Nicht angemeldet', 401);
    }
    if (!res.ok) throw new ApiError((data && data.error) || `Fehler ${res.status}`, res.status);
    return data;
  }

  function toast(msg, type) {
    const el = document.createElement('div');
    el.className = `toast align-items-center border-0 text-bg-${type || 'success'}`;
    el.setAttribute('role', 'status');
    el.innerHTML = `<div class="d-flex"><div class="toast-body">${esc(msg)}</div><button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast" aria-label="Schließen"></button></div>`;
    $('#toasts').appendChild(el);
    const t = new bootstrap.Toast(el, { delay: type === 'danger' ? 7000 : 2500 });
    el.addEventListener('hidden.bs.toast', () => el.remove());
    t.show();
  }
  const fail = (e) => toast(e.message || String(e), 'danger');

  // ---------------------------------------------------------------- Dialog

  const dlg = {
    el: $('#dlg'),
    modal: null,
    submit: null,
    open({ title, body, ok = 'Speichern', danger = false, wide = false, onSubmit, onOpen }) {
      this.modal = this.modal || new bootstrap.Modal(this.el);
      $('#dlgTitle').textContent = title;
      $('#dlgBody').innerHTML = body;
      $('#dlgError').textContent = '';
      const btn = $('#dlgOk');
      btn.textContent = ok;
      btn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
      btn.hidden = !onSubmit;
      this.el.querySelector('.modal-dialog').classList.toggle('modal-lg', wide);
      this.submit = onSubmit;
      if (onOpen) onOpen($('#dlgBody'));
      this.modal.show();
    },
    close() {
      if (this.modal) this.modal.hide();
    },
  };
  $('#dlgForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!dlg.submit) return;
    const btn = $('#dlgOk');
    btn.disabled = true;
    $('#dlgError').textContent = '';
    try {
      if ((await dlg.submit($('#dlgForm'))) !== false) dlg.close();
    } catch (e) {
      $('#dlgError').textContent = e.message;
    } finally {
      btn.disabled = false;
    }
  });
  dlg.el.addEventListener('shown.bs.modal', () => {
    const f = $('#dlgBody input:not([type=hidden]):not([disabled]), #dlgBody select, #dlgBody textarea');
    if (f) f.focus();
  });

  function confirmBox(title, text, ok, fn) {
    dlg.open({ title, body: `<p class="mb-0">${text}</p>`, ok, danger: true, onSubmit: fn });
  }

  // ================================================================ Zustand

  const S = {
    me: null,
    data: null,       // /api/overview
    route: { page: 'overview' },
    listSig: '',
    dragging: false,
    uploads: [],      // { id, name, size, screenId, progress, state, error }
    uploading: false,
  };

  function route() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    if (parts[0] === 'screen' && parts[1]) return { page: 'screen', id: Number(parts[1]), tab: parts[2] || 'inhalte' };
    if (['users', 'settings', 'account'].includes(parts[0])) return { page: parts[0] };
    return { page: 'overview' };
  }

  const isAdmin = () => S.me && S.me.role === 'admin';
  const screenById = (id) => S.data && S.data.screens.find((s) => s.dbId === id);

  // ================================================================ Anmeldung

  function showLogin() {
    S.me = null;
    S.data = null;
    $('#app').hidden = true;
    $('#login').hidden = false;
    $('#loginPass').value = '';
    setTimeout(() => ($('#loginUser').value ? $('#loginPass') : $('#loginUser')).focus(), 50);
  }

  $('#loginForm').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const err = $('#loginError');
    err.hidden = true;
    const btn = ev.target.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const r = await api('POST', '/api/login', { username: $('#loginUser').value, password: $('#loginPass').value });
      S.me = r.user;
      await startApp();
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      $('#loginPass').select();
    } finally {
      btn.disabled = false;
    }
  });

  $('#btnLogout').addEventListener('click', async (ev) => {
    ev.preventDefault();
    if (S.uploading && !confirm('Es laufen noch Uploads. Trotzdem abmelden?')) return;
    try {
      await api('POST', '/api/logout');
    } catch { /* egal */ }
    history.replaceState(null, '', '#/');
    showLogin();
  });

  $('#btnMenu').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
  document.addEventListener('click', (ev) => {
    if (ev.target.closest('.sidebar a')) $('#sidebar').classList.remove('open');
  });

  async function startApp() {
    $('#login').hidden = true;
    $('#app').hidden = false;
    $('#meName').textContent = S.me.displayName;
    $('#navAdmin').hidden = !isAdmin();
    await refresh(true);
  }

  // ================================================================ Laden / Polling

  let refreshing = false;
  async function refresh(force) {
    if (!S.me || refreshing) return;
    refreshing = true;
    try {
      S.data = await api('GET', '/api/overview');
      S.me = S.data.me;
      renderNav();
      render(force);
    } catch (e) {
      if (e.status !== 401 && force) fail(e);
    } finally {
      refreshing = false;
    }
  }

  setInterval(() => {
    if (document.hidden) return;
    const p = S.route.page;
    if (p === 'overview' || p === 'screen') refresh(false);
  }, 3000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh(false);
  });

  window.addEventListener('hashchange', () => render(true));
  window.addEventListener('beforeunload', (ev) => {
    if (S.uploading) {
      ev.preventDefault();
      ev.returnValue = '';
    }
  });

  function renderNav() {
    const r = S.route;
    $('#navScreens').innerHTML = S.data.screens.map((s) => {
      const online = s.players.filter((p) => p.online && !p.preview).length;
      const errs = s.entries.some((e) => e.status === 'error') || s.players.some((p) => p.errors && p.errors.length);
      return `<a class="nav-item ${r.page === 'screen' && r.id === s.dbId ? 'active' : ''}" href="#/screen/${s.dbId}" title="${esc(s.title)} (/${esc(s.slug)})">
        <i class="bi bi-display"></i> <span class="text-truncate">${esc(s.title)}</span>
        <span class="dots">${errs ? '<span class="dot warn" title="Problem"></span> ' : ''}<span class="dot ${online ? 'on' : 'off'}" title="${online} Player online"></span></span></a>`;
    }).join('') || '<div class="px-2 small-muted">keine</div>';
    $$('.nav-item[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === r.page));
  }

  function render(force) {
    let r = route();
    // Admin-Seiten (z.B. nach Abmelden eines Admins noch in der Adresse) für Redakteure umleiten
    if (S.me && !isAdmin() && (r.page === 'users' || r.page === 'settings' || (r.page === 'screen' && r.tab === 'einstellungen'))) {
      r = r.page === 'screen' ? { page: 'screen', id: r.id, tab: 'inhalte' } : { page: 'overview' };
      history.replaceState(null, '', r.page === 'screen' ? `#/screen/${r.id}` : '#/');
    }
    const changedPage = force || r.page !== S.route.page || r.id !== S.route.id || r.tab !== S.route.tab;
    S.route = r;
    if (!S.data) return;
    renderNav();
    const v = $('#view');
    switch (r.page) {
      case 'overview': return renderOverview(v);
      case 'screen': return renderScreen(v, changedPage);
      case 'users': return changedPage && renderUsers(v);
      case 'settings': return changedPage && renderSettings(v);
      case 'account': return changedPage && renderAccount(v);
      default: return null;
    }
  }

  // ================================================================ Übersicht

  function playtime(s) {
    let sum = 0;
    let unknown = false;
    for (const e of s.entries) {
      if (!e.enabled || e.status !== 'ready') continue;
      if (e.kind === 'video') {
        const d = e.duration || (e.info && e.info.duration);
        if (d) sum += e.duration && e.info && e.info.duration ? Math.min(e.duration, e.info.duration) : d;
        else unknown = true;
      } else {
        sum += (e.duration || s.settings.duration) * Math.max(1, e.outputs);
      }
    }
    return sum ? `${fmtDur(sum)}${unknown ? '+' : ''}` : '–';
  }

  function renderOverview(v) {
    const d = S.data;
    const now = d.now;
    const alerts = [];
    if (isAdmin()) {
      if (d.firstAdmin) alerts.push(`<div class="alert alert-warning"><i class="bi bi-key me-1"></i>Das Start-Passwort des Admin-Kontos ist noch aktiv. Bitte unter <a href="#/account">Mein Konto</a> ändern.</div>`);
      const missing = Object.entries(d.tools || {}).filter(([, t]) => !t.available).map(([k]) => k);
      if (missing.length) alerts.push(`<div class="alert alert-warning">Nicht installiert: <b>${esc(missing.join(', '))}</b>. Betroffene Formate werden eingeschränkt oder nicht angezeigt (Details im README).</div>`);
      if (d.disk && d.disk.free / d.disk.total < 0.1) alerts.push(`<div class="alert alert-danger">Nur noch ${size(d.disk.free)} Speicher frei.</div>`);
    }
    const q = d.queue.queued + d.queue.running;

    const cards = d.screens.map((s) => {
      const online = s.players.filter((p) => p.online && !p.preview);
      const offline = s.players.filter((p) => !p.online && !p.preview);
      const active = s.entries.filter((e) => e.enabled).length;
      const errs = s.entries.filter((e) => e.status === 'error').length;
      const busy = s.entries.filter((e) => e.status === 'queued' || e.status === 'running').length;
      const perr = s.players.filter((p) => p.errors && p.errors.length).length;
      const chips = [...online, ...offline].slice(0, 8).map((p) => `<span class="player-chip" title="${esc(p.ip)}"><span class="dot ${p.online ? 'on' : 'off'}"></span>${esc(p.name || p.hostname || p.ip)}</span>`).join('');
      return `<div class="col-12 col-md-6 col-xxl-4"><div class="card screen-card h-100 shadow-sm"><div class="card-body d-flex flex-column gap-2">
        <div class="d-flex align-items-start gap-2">
          <div class="flex-grow-1 min-w-0"><h2 class="card-title text-truncate">${esc(s.title)}</h2><div class="small-muted mono">/${esc(s.slug)}</div></div>
          <a class="btn btn-sm btn-outline-secondary" href="/${encodeURIComponent(s.slug)}?preview=1" target="_blank" rel="noopener" title="Vorschau in neuem Fenster"><i class="bi bi-box-arrow-up-right"></i></a>
        </div>
        <div class="stats">
          <span><i class="bi bi-collection"></i> ${s.entries.length} Datei(en)${active !== s.entries.length ? `, ${active} aktiv` : ''}</span>
          <span><i class="bi bi-clock"></i> Durchlauf ${playtime(s)}</span>
          <span><i class="bi bi-tv"></i> ${online.length} online${offline.length ? `, ${offline.length} offline` : ''}</span>
        </div>
        ${busy ? `<div class="small text-info"><span class="spinner-border spinner-border-sm me-1"></span>${busy} Datei(en) in Verarbeitung</div>` : ''}
        ${errs ? `<div class="small text-danger"><i class="bi bi-exclamation-triangle"></i> ${errs} Datei(en) mit Fehler</div>` : ''}
        ${perr ? `<div class="small text-danger"><i class="bi bi-exclamation-triangle"></i> ${perr} Player meldet Fehler</div>` : ''}
        ${s.tickers.urgent ? `<div class="ticker-preview urgent small" title="${esc(s.tickers.urgent)}">${esc(s.tickers.urgent)}</div>` : ''}
        ${chips ? `<div class="players-mini">${chips}</div>` : ''}
        ${s.editors ? `<div class="small-muted"><i class="bi bi-person"></i> ${s.editors.length ? esc(s.editors.join(', ')) : 'kein Redakteur zugewiesen'}</div>` : ''}
        <div class="mt-auto pt-1"><a class="btn btn-primary btn-sm" href="#/screen/${s.dbId}"><i class="bi bi-pencil-square me-1"></i>Inhalte bearbeiten</a></div>
      </div></div></div>`;
    }).join('');

    const unknown = (d.unknownPlayers || []).filter((p) => !p.preview);
    const toolBadges = isAdmin() ? Object.entries(d.tools).map(([k, t]) =>
      `<span class="badge ${t.available ? 'text-bg-light border' : 'text-bg-warning'}" title="${esc(t.version || t.error)}">${esc(k)} ${t.available ? '✓' : '✗'}</span>`).join(' ') : '';

    v.innerHTML = `
      <div class="page-head">
        <h1>Übersicht</h1>
        <span class="small-muted">${d.screens.length} Screen(s)${q ? ` · <b>${q} Datei(en) in Verarbeitung</b>` : ''}</span>
        <span class="grow"></span>
        ${isAdmin() ? `<button class="btn btn-outline-secondary btn-sm" data-act="reload-all"><i class="bi bi-arrow-clockwise me-1"></i>Alle Screens neu laden</button>
        <button class="btn btn-primary btn-sm" data-act="new-screen"><i class="bi bi-plus-lg me-1"></i>Screen anlegen</button>` : ''}
      </div>
      ${alerts.join('')}
      ${d.screens.length ? `<div class="row g-3">${cards}</div>` : isAdmin()
        ? '<div class="alert alert-info">Noch keine Screens angelegt. Mit „Screen anlegen“ beginnen.</div>'
        : '<div class="alert alert-info">Dir sind noch keine Screens zugewiesen. Bitte wende dich an einen Administrator.</div>'}
      ${unknown.length ? `<h2 class="h5 mt-4">Player ohne angelegten Screen</h2>
        <p class="small-muted">Diese Geräte rufen eine Adresse auf, für die es keinen Screen gibt (Tippfehler oder Screen umbenannt?). Sobald es den Screen gibt, starten sie automatisch.</p>
        <div class="row g-2">${sortPlayers(unknown).map((p) => `<div class="col-12 col-lg-6 col-xxl-4">${playerCard(p, now, `„/${esc(p.screen)}“ · `)}</div>`).join('')}</div>` : ''}
      ${isAdmin() ? `<div class="small-muted mt-4 d-flex flex-wrap gap-3 align-items-center">
        <span class="tools">${toolBadges}</span>
        <span>Server läuft seit ${since(d.server.startedAt, now)} · Node ${esc(d.server.node)}</span>
        ${d.disk ? `<span>Speicher frei: ${size(d.disk.free)} von ${size(d.disk.total)}</span>` : ''}
      </div>` : ''}`;
  }

  // ================================================================ Player-Karten

  function sortPlayers(list) {
    const perDevice = {};
    list.forEach((p) => { if (p.device) perDevice[p.device] = (perDevice[p.device] || 0) + 1; });
    return list
      .map((p) => Object.assign({}, p, { multiTab: p.device && perDevice[p.device] > 1 }))
      .sort((a, b) => (b.online - a.online) || ((a.connectedAt || 0) - (b.connectedAt || 0)));
  }

  function playerCard(p, now, prefix) {
    const st = p.status || {};
    const title = p.name || p.hostname || p.ip;
    const sub = [];
    if (p.name || p.hostname) sub.push(esc(p.ip));
    if (p.device) sub.push(`Gerät ${esc(p.device.slice(0, 4))}${p.multiTab ? ' / Fenster ' + esc(p.tab.slice(0, 3)) : ''}`);
    const tip = [p.hostname ? 'Host ' + p.hostname : '', p.device ? `Geräte-ID ${p.device}, Fenster ${p.tab}` : ''].filter(Boolean).join(' · ');
    const errs = (p.errors || []).slice(0, 3).map((e) => `<div title="${esc(new Date(e.at).toLocaleString('de-DE'))}">${ago(e.at, now)} · ${esc(e.file || e.item || '')}: ${esc(e.message)}</div>`).join('');
    return `<div class="player-card">
      <div class="top"><span class="dot ${p.online ? 'on' : 'off'}"></span>
        <span class="grow" title="${esc(tip)}">${prefix || ''}${esc(title)}${sub.length ? ` <span class="small-muted fw-normal">· ${sub.join(' · ')}</span>` : ''}${p.preview ? ' <span class="badge text-bg-light border">Vorschau</span>' : ''}</span>
        ${p.online
          ? `<button type="button" class="btn btn-sm btn-outline-secondary py-0" data-act="player-reload" data-id="${esc(p.id)}" title="Diesen Player neu laden"><i class="bi bi-arrow-clockwise"></i></button>`
          : `<button type="button" class="btn btn-sm btn-outline-secondary py-0" data-act="player-forget" data-id="${esc(p.id)}" title="Eintrag entfernen (erscheint wieder, sobald sich der Player meldet)"><i class="bi bi-x-lg"></i></button>`}
      </div>
      <div class="small-muted">${p.online ? 'online seit ' + since(p.connectedAt, now) : 'offline, zuletzt ' + ago(p.lastSeen, now)}</div>
      ${p.online ? `<div>zeigt: ${st.current ? `${esc(st.current.name)} <span class="small-muted">seit ${since(st.since, now)}</span>` : '<span class="small-muted">nichts</span>'}</div>` : ''}
      ${st.resolution ? `<div class="small-muted">Bildschirm ${esc(st.resolution)} · Offline-Cache: ${esc(st.offlineCache || '?')}</div>` : ''}
      ${errs ? `<div class="errs">${errs}</div>` : ''}
    </div>`;
  }

  // ================================================================ Screen-Seite

  const TABS = [
    ['inhalte', 'bi-collection', 'Inhalte'],
    ['lauftexte', 'bi-megaphone', 'Lauftexte'],
    ['player', 'bi-tv', 'Player'],
    ['einstellungen', 'bi-sliders', 'Einstellungen', true],
  ];

  function renderScreen(v, changedPage) {
    const s = screenById(S.route.id);
    if (!s) {
      v.innerHTML = '<div class="alert alert-warning">Screen nicht gefunden oder keine Berechtigung. <a href="#/">Zur Übersicht</a></div>';
      return;
    }
    const tab = S.route.tab;
    if (changedPage || !$('#screenPage')) {
      S.listSig = '';
      v.innerHTML = `<div id="screenPage">
        <div class="page-head">
          <div class="min-w-0"><h1 class="text-truncate">${esc(s.title)}</h1>
            <div class="small-muted">Kiosk-Adresse: <a class="mono" href="/${encodeURIComponent(s.slug)}" target="_blank" rel="noopener">${esc(location.origin)}/${esc(s.slug)}</a></div></div>
          <span class="grow"></span>
          <a class="btn btn-outline-secondary btn-sm" href="/${encodeURIComponent(s.slug)}?preview=1" target="_blank" rel="noopener"><i class="bi bi-eye me-1"></i>Vorschau</a>
          <button class="btn btn-outline-secondary btn-sm" data-act="screen-reload" data-id="${s.dbId}" title="Alle Player dieses Screens neu laden"><i class="bi bi-arrow-clockwise me-1"></i>Neu laden</button>
        </div>
        <ul class="nav nav-tabs mb-3">${TABS.filter((t) => !t[3] || isAdmin()).map(([k, icon, label]) =>
          `<li class="nav-item"><a class="nav-link ${k === tab ? 'active' : ''}" href="#/screen/${s.dbId}/${k}"><i class="bi ${icon} me-1"></i>${label}<span data-tabcount="${k}"></span></a></li>`).join('')}</ul>
        <div id="tabBody"></div>
      </div>`;
      const body = $('#tabBody');
      if (tab === 'inhalte') body.innerHTML = mediaTabShell(s);
      if (tab === 'lauftexte') renderTickers(body, s);
      if (tab === 'einstellungen' && isAdmin()) renderScreenSettings(body, s);
    }
    // laufend aktualisierte Teile
    const online = s.players.filter((p) => p.online && !p.preview).length;
    const pc = $('[data-tabcount="player"]');
    if (pc) pc.innerHTML = ` <span class="badge rounded-pill ${online ? 'text-bg-success' : 'text-bg-secondary'}">${online}</span>`;
    const ic = $('[data-tabcount="inhalte"]');
    if (ic) ic.innerHTML = ` <span class="badge rounded-pill text-bg-light border">${s.entries.length}</span>`;
    if (tab === 'inhalte') updateMediaList(s);
    if (tab === 'player') renderPlayers($('#tabBody'), s);
  }

  // ---------------------------------------------------------------- Inhalte

  function mediaTabShell(s) {
    return `
      <div class="dropzone mb-3" id="dropzone" role="button" tabindex="0">
        <i class="bi bi-cloud-arrow-up"></i>
        <b>Dateien hierher ziehen</b> oder klicken zum Auswählen
        <div class="small mt-1">Bilder, Videos, PDF, PowerPoint/Word/Excel, Webseiten-Links (.url) · max. ${esc(S.data.upload.maxFileMb)} MB pro Datei</div>
        <input type="file" id="fileInput" multiple accept="${ACCEPT}" hidden>
      </div>
      <div id="uploads" class="mb-3"></div>
      <div class="d-flex flex-wrap align-items-center gap-2 mb-2">
        <button class="btn btn-outline-primary btn-sm" type="button" data-act="add-link" title="Eine Webseite als Eintrag anzeigen"><i class="bi bi-link-45deg me-1"></i>Webseite hinzufügen</button>
        <span class="small-muted" id="listInfo"></span>
        <span class="flex-grow-1"></span>
        <span class="small-muted"><i class="bi bi-info-circle"></i> Reihenfolge per Ziehen am <i class="bi bi-grip-vertical"></i> ändern · Dauer leer = Standard (${fmtDur(s.settings.duration)})</span>
      </div>
      <ul class="media-list" id="mediaList"></ul>`;
  }

  function listSignature(s) {
    return JSON.stringify([s.settings.duration, s.settings.fit, s.entries.map((e) => [e.id, e.status, e.message, e.duration, e.fit, e.audio, e.enabled, e.thumb, e.outputs])]);
  }

  function updateMediaList(s) {
    renderUploads();
    const list = $('#mediaList');
    if (!list) return;
    const sig = listSignature(s);
    if (sig === S.listSig) return;
    // Nicht neu zeichnen, während jemand tippt oder zieht – kommt beim nächsten Durchlauf
    if (S.dragging || (document.activeElement && list.contains(document.activeElement) && document.activeElement.matches('input[type=text]'))) return;
    S.listSig = sig;
    const active = s.entries.filter((e) => e.enabled).length;
    $('#listInfo').textContent = s.entries.length
      ? `${s.entries.length} Datei(en), ${active} aktiv · Durchlauf ca. ${playtime(s)}`
      : '';
    list.innerHTML = s.entries.length ? s.entries.map((e, i) => mediaRow(s, e, i)).join('')
      : '<li class="text-center small-muted py-4">Noch keine Dateien. Einfach oben hineinziehen.</li>';
  }

  function mediaRow(s, e, i) {
    const [kindLabel, icon] = KIND[e.kind] || ['Datei', 'bi-file-earmark'];
    const [stLabel, stClass] = STATUS[e.status] || [e.status, 'text-bg-secondary'];
    const isVideo = e.kind === 'video';
    const isWeb = e.kind === 'web' || e.kind === 'html';
    const pages = e.outputs > 1 ? `${e.outputs} Seiten` : '';
    const videoLen = isVideo && e.info && e.info.duration ? fmtDur(e.info.duration) : '';
    const meta = [
      kindLabel,
      e.url ? e.url : size(e.size),
      pages,
      videoLen ? `Länge ${videoLen}` : '',
      e.status === 'ready' && e.info && e.info.action && !/^direkt$/.test(e.info.action) ? e.info.action : '',
      `hochgeladen ${dbDate(e.uploadedAt)}${e.uploadedBy ? ' von ' + e.uploadedBy : ''}`,
    ].filter(Boolean).map(esc).join(' · ');
    const ph = isVideo ? 'ganz' : durInput(s.settings.duration);
    const durTitle = isVideo ? 'Maximale Laufzeit (leer = ganzes Video)' : e.outputs > 1 ? 'Anzeigedauer pro Seite (leer = Standard)' : 'Anzeigedauer (leer = Standard)';
    const thumb = e.thumb ? `<img src="${esc(e.thumb)}" alt="" loading="lazy">` : `<i class="bi ${icon}"></i>`;
    const fitStd = s.settings.fit === 'cover' ? 'füllen' : 'einpassen';
    return `<li class="media-row ${e.enabled ? '' : 'disabled'}" data-id="${e.id}">
      <div class="handle" title="Ziehen zum Sortieren"><i class="bi bi-grip-vertical"></i></div>
      <div class="thumb">${thumb}</div>
      <div class="min-w-0">
        <div class="name" title="${esc(e.name)}">${esc(e.title)} <span class="badge ${stClass} fw-normal ms-1">${e.status === 'running' ? '<span class="spinner-border spinner-border-sm me-1" style="width:.7rem;height:.7rem"></span>' : ''}${esc(stLabel)}</span>${e.enabled ? '' : ' <span class="badge text-bg-light border fw-normal">pausiert</span>'}</div>
        <div class="meta text-truncate" title="${esc(e.name)}">${meta}</div>
        ${e.status === 'error' && e.message ? `<div class="meta"><span class="err"><i class="bi bi-exclamation-triangle"></i> ${esc(e.message)}</span></div>` : ''}
      </div>
      <div class="opts">
        <div class="input-group input-group-sm dur" title="${esc(durTitle)}">
          <span class="input-group-text px-2"><i class="bi bi-clock"></i></span>
          <input type="text" class="form-control" data-field="duration" value="${esc(durInput(e.duration))}" placeholder="${esc(ph)}" inputmode="text" aria-label="Dauer">
        </div>
        ${isWeb ? '' : `<select class="form-select form-select-sm fit" data-field="fit" title="Darstellung" aria-label="Darstellung">
          <option value="" ${!e.fit ? 'selected' : ''}>Standard (${fitStd})</option>
          <option value="contain" ${e.fit === 'contain' ? 'selected' : ''}>einpassen</option>
          <option value="cover" ${e.fit === 'cover' ? 'selected' : ''}>füllen</option>
        </select>`}
        ${isVideo ? `<div class="form-check form-switch" title="Video mit Ton abspielen"><input class="form-check-input" type="checkbox" data-field="audio" id="a${e.id}" ${e.audio ? 'checked' : ''}><label class="form-check-label small" for="a${e.id}">Ton</label></div>` : ''}
        <div class="form-check form-switch" title="Aktiv = wird angezeigt; aus = pausiert, bleibt aber gespeichert"><input class="form-check-input" type="checkbox" data-field="enabled" id="e${e.id}" ${e.enabled ? 'checked' : ''}><label class="form-check-label small" for="e${e.id}">aktiv</label></div>
        <div class="dropdown">
          <button class="btn btn-sm btn-outline-secondary" type="button" data-bs-toggle="dropdown" aria-expanded="false" aria-label="Weitere Aktionen"><i class="bi bi-three-dots"></i></button>
          <ul class="dropdown-menu dropdown-menu-end">
            <li><button class="dropdown-item" type="button" data-act="move" data-dir="-1" ${i === 0 ? 'disabled' : ''}><i class="bi bi-arrow-up me-2"></i>Nach oben</button></li>
            <li><button class="dropdown-item" type="button" data-act="move" data-dir="1" ${i === s.entries.length - 1 ? 'disabled' : ''}><i class="bi bi-arrow-down me-2"></i>Nach unten</button></li>
            <li><a class="dropdown-item" href="/api/media/${e.id}/download"><i class="bi bi-download me-2"></i>Original herunterladen</a></li>
            <li><hr class="dropdown-divider"></li>
            <li><button class="dropdown-item text-danger" type="button" data-act="delete-media"><i class="bi bi-trash me-2"></i>Löschen</button></li>
          </ul>
        </div>
      </div>
    </li>`;
  }

  async function patchMedia(id, patch) {
    try {
      await api('PATCH', `/api/media/${id}`, patch);
      S.listSig = '';
      await refresh(false);
    } catch (e) {
      fail(e);
      S.listSig = '';
      await refresh(false);
    }
  }

  // Änderungen an Dauer/Darstellung/Ton/aktiv sofort speichern
  document.addEventListener('change', (ev) => {
    const el = ev.target.closest('.media-row [data-field]');
    if (!el) return;
    const id = Number(el.closest('.media-row').dataset.id);
    const f = el.dataset.field;
    if (f === 'duration') {
      const d = parseDur(el.value);
      if (Number.isNaN(d) || (d !== null && (d < 1 || d > 86400))) {
        el.classList.add('is-invalid');
        toast('Dauer z.B. als 30, 1:30 oder 2m angeben', 'danger');
        return;
      }
      el.classList.remove('is-invalid');
      patchMedia(id, { duration: d });
    } else if (f === 'fit') {
      patchMedia(id, { fit: el.value || null });
    } else {
      patchMedia(id, { [f]: el.checked });
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && ev.target.matches('.media-row input[data-field="duration"]')) {
      ev.preventDefault();
      ev.target.blur();
    }
  });
  document.addEventListener('focusout', (ev) => {
    if (ev.target.matches && ev.target.matches('.media-row input[type=text]')) setTimeout(() => refresh(false), 300);
  });

  async function saveOrder(ids) {
    const s = screenById(S.route.id);
    try {
      await api('PUT', `/api/screens/${s.dbId}/order`, { ids });
    } catch (e) {
      fail(e);
    }
    S.listSig = '';
    await refresh(false);
  }

  // ---------- Ziehen zum Sortieren (nur am Griff)
  let dragId = null;
  document.addEventListener('pointerdown', (ev) => {
    const h = ev.target.closest('.media-row .handle');
    if (h) h.closest('.media-row').draggable = true;
  });
  document.addEventListener('dragstart', (ev) => {
    const row = ev.target.closest && ev.target.closest('.media-row');
    if (!row || !row.draggable) return;
    dragId = Number(row.dataset.id);
    S.dragging = true;
    row.classList.add('dragging');
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', String(dragId));
  });
  function clearDropMarks() {
    $$('.media-row.drop-before, .media-row.drop-after').forEach((r) => r.classList.remove('drop-before', 'drop-after'));
  }
  document.addEventListener('dragover', (ev) => {
    if (dragId === null) return;
    const row = ev.target.closest && ev.target.closest('.media-row');
    if (!row) return;
    ev.preventDefault();
    clearDropMarks();
    const r = row.getBoundingClientRect();
    row.classList.add(ev.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
  });
  document.addEventListener('drop', (ev) => {
    if (dragId === null) return;
    const row = ev.target.closest && ev.target.closest('.media-row');
    if (!row) return;
    ev.preventDefault();
    const s = screenById(S.route.id);
    const ids = s.entries.map((e) => e.id).filter((id) => id !== dragId);
    const target = Number(row.dataset.id);
    if (target !== dragId) {
      const r = row.getBoundingClientRect();
      const idx = ids.indexOf(target) + (ev.clientY < r.top + r.height / 2 ? 0 : 1);
      ids.splice(idx, 0, dragId);
      const list = $('#mediaList');
      const moved = list.querySelector(`.media-row[data-id="${dragId}"]`);
      if (ev.clientY < r.top + r.height / 2) row.before(moved); else row.after(moved);
      saveOrder(ids);
    }
  });
  document.addEventListener('dragend', () => {
    if (dragId === null) return;
    $$('.media-row').forEach((r) => { r.draggable = false; r.classList.remove('dragging'); });
    clearDropMarks();
    dragId = null;
    S.dragging = false;
  });

  // ---------- Upload
  function addUploads(files) {
    const s = screenById(S.route.id);
    if (!s) return;
    const max = S.data.upload.maxFileMb * 1024 * 1024;
    for (const f of files) {
      const u = { id: Math.random().toString(36).slice(2), file: f, name: f.name, size: f.size, screenId: s.dbId, progress: 0, state: 'wait', error: null };
      if (f.size > max) Object.assign(u, { state: 'error', error: `zu groß (max. ${S.data.upload.maxFileMb} MB)` });
      else if (f.size === 0) Object.assign(u, { state: 'error', error: 'Datei ist leer (oder ein Ordner)' });
      S.uploads.push(u);
    }
    renderUploads();
    pumpUploads();
  }

  function pumpUploads() {
    if (S.uploading) return;
    const u = S.uploads.find((x) => x.state === 'wait');
    if (!u) return;
    S.uploading = true;
    u.state = 'run';
    const fd = new FormData();
    fd.append('files', u.file, u.file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/screens/${u.screenId}/media`);
    xhr.setRequestHeader('X-DS', '1');
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable) {
        u.progress = ev.loaded / ev.total;
        renderUploads();
      }
    };
    const done = (ok, msg) => {
      u.state = ok ? 'done' : 'error';
      u.error = msg || null;
      u.file = null;
      S.uploading = false;
      renderUploads();
      if (ok) {
        S.listSig = '';
        refresh(false);
        setTimeout(() => {
          S.uploads = S.uploads.filter((x) => x !== u);
          renderUploads();
        }, 4000);
      }
      pumpUploads();
    };
    xhr.onload = () => {
      let r = {};
      try {
        r = JSON.parse(xhr.responseText);
      } catch { /* leer */ }
      if (xhr.status === 401) {
        done(false, 'nicht mehr angemeldet');
        showLogin();
      } else if (xhr.status >= 200 && xhr.status < 300 && !(r.errors && r.errors.length)) done(true);
      else done(false, (r.errors && r.errors.join('; ')) || r.error || `Fehler ${xhr.status}`);
    };
    xhr.onerror = () => done(false, 'Verbindung abgebrochen');
    xhr.send(fd);
  }

  function renderUploads() {
    const box = $('#uploads');
    if (!box) return;
    const mine = S.uploads.filter((u) => u.screenId === S.route.id);
    const others = S.uploads.filter((u) => u.screenId !== S.route.id && (u.state === 'wait' || u.state === 'run')).length;
    box.innerHTML = (mine.length || others ? `<div class="card"><div class="card-body py-2">
      ${mine.map((u) => `<div class="upload-item py-1">
        <div class="d-flex gap-2 align-items-center">
          <i class="bi ${u.state === 'done' ? 'bi-check-circle text-success' : u.state === 'error' ? 'bi-x-circle text-danger' : 'bi-cloud-arrow-up text-primary'}"></i>
          <span class="text-truncate flex-grow-1">${esc(u.name)} <span class="small-muted">${size(u.size)}</span></span>
          <span class="small-muted">${u.state === 'run' ? Math.round(u.progress * 100) + ' %' : u.state === 'wait' ? 'wartet' : u.state === 'done' ? 'hochgeladen' : ''}</span>
          ${u.state === 'error' ? `<button class="btn btn-sm btn-link p-0" data-act="upload-dismiss" data-id="${u.id}" title="Ausblenden"><i class="bi bi-x-lg"></i></button>` : ''}
        </div>
        ${u.state === 'run' ? `<div class="progress mt-1"><div class="progress-bar" style="width:${Math.round(u.progress * 100)}%"></div></div>` : ''}
        ${u.error ? `<div class="small text-danger">${esc(u.error)}</div>` : ''}
      </div>`).join('')}
      ${others ? `<div class="small-muted">${others} Upload(s) für andere Screens laufen noch.</div>` : ''}
    </div></div>` : '');
  }

  document.addEventListener('click', (ev) => {
    if (ev.target.closest('#dropzone')) $('#fileInput').click();
  });
  document.addEventListener('keydown', (ev) => {
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.id === 'dropzone') {
      ev.preventDefault();
      $('#fileInput').click();
    }
  });
  document.addEventListener('change', (ev) => {
    if (ev.target.id === 'fileInput') {
      addUploads(Array.from(ev.target.files));
      ev.target.value = '';
    }
  });
  // Dateien von außen (Explorer) – auf die ganze Seite erlaubt, wenn der Inhalte-Tab offen ist
  const hasFiles = (ev) => ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files');
  document.addEventListener('dragover', (ev) => {
    if (dragId !== null || !hasFiles(ev)) return;
    ev.preventDefault();
    const z = $('#dropzone');
    if (z) z.classList.add('over');
    ev.dataTransfer.dropEffect = z ? 'copy' : 'none';
  });
  document.addEventListener('dragleave', (ev) => {
    if (!ev.relatedTarget) { const z = $('#dropzone'); if (z) z.classList.remove('over'); }
  });
  document.addEventListener('drop', (ev) => {
    if (dragId !== null || !hasFiles(ev)) return;
    ev.preventDefault();
    const z = $('#dropzone');
    if (!z) return;
    z.classList.remove('over');
    addUploads(Array.from(ev.dataTransfer.files));
  });

  // ---------------------------------------------------------------- Lauftexte

  function renderTickers(body, s) {
    body.innerHTML = `<form id="tickerForm" class="card"><div class="card-body">
      <p class="small-muted">Jede Zeile ist eine Meldung; mehrere Meldungen laufen nacheinander (mit „+++“ getrennt). Leer = Balken wird nicht angezeigt.</p>
      <div class="mb-3">
        <label class="form-label fw-semibold" for="tUrgent"><span class="badge" style="background:#c62828">oben, rot</span> Dringende Meldung</label>
        <textarea class="form-control" id="tUrgent" rows="3" maxlength="5000">${esc(s.tickerRaw.urgent)}</textarea>
      </div>
      <div class="mb-3">
        <label class="form-label fw-semibold" for="tInfo"><span class="badge" style="background:#1565c0">unten, blau</span> Information</label>
        <textarea class="form-control" id="tInfo" rows="3" maxlength="5000">${esc(s.tickerRaw.info)}</textarea>
      </div>
      <div class="mb-3" id="tickerPreview"></div>
      <button class="btn btn-primary" type="submit"><i class="bi bi-check-lg me-1"></i>Speichern</button>
      <span class="small-muted ms-2">Wird sofort auf allen Screens angezeigt.</span>
    </div></form>`;
    const preview = () => {
      const join = (t) => t.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join('   +++   ');
      const u = join($('#tUrgent').value);
      const i = join($('#tInfo').value);
      $('#tickerPreview').innerHTML = (u ? `<div class="ticker-preview urgent mb-1">${esc(u)}</div>` : '') + (i ? `<div class="ticker-preview info">${esc(i)}</div>` : '');
    };
    preview();
    body.addEventListener('input', preview);
    $('#tickerForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await api('PUT', `/api/screens/${s.dbId}/tickers`, { urgent: $('#tUrgent').value, info: $('#tInfo').value });
        toast('Lauftexte gespeichert');
        refresh(false);
      } catch (e) {
        fail(e);
      }
    });
  }

  // ---------------------------------------------------------------- Player

  function renderPlayers(body, s) {
    const list = sortPlayers(s.players);
    body.innerHTML = list.length
      ? `<div class="row g-2">${list.map((p) => `<div class="col-12 col-lg-6 col-xxl-4">${playerCard(p, S.data.now)}</div>`).join('')}</div>
         <p class="small-muted mt-3">Offline-Player verschwinden nach einigen Tagen automatisch aus der Liste. Namen vergeben: Kiosk-Adresse mit <code>?name=Foyer-links</code> aufrufen, sonst wird der Hostname (DNS) angezeigt.</p>`
      : `<div class="alert alert-info">Noch kein Player hat diesen Screen aufgerufen. Kiosk-Adresse: <code>${esc(location.origin)}/${esc(s.slug)}</code></div>`;
  }

  // ---------------------------------------------------------------- Screen-Einstellungen (Admin)

  function renderScreenSettings(body, s) {
    const o = s.ownSettings || {};
    const d = S.data.defaults;
    const opt = (v, cur, label) => `<option value="${v}" ${String(cur) === String(v) ? 'selected' : ''}>${label}</option>`;
    body.innerHTML = `<form id="screenForm" class="card"><div class="card-body">
      <div class="row g-3">
        <div class="col-md-6"><label class="form-label" for="sTitle">Bezeichnung</label>
          <input class="form-control" id="sTitle" value="${esc(s.title)}" maxlength="100" required></div>
        <div class="col-md-6"><label class="form-label" for="sSlug">Adresse (Kiosk-URL)</label>
          <div class="input-group"><span class="input-group-text">${esc(location.origin)}/</span><input class="form-control mono" id="sSlug" value="${esc(s.slug)}" maxlength="60" required></div>
          <div class="form-text">Achtung: Nach einer Änderung müssen die Kiosks die neue Adresse aufrufen.</div></div>
      </div>
      <hr>
      <p class="small-muted">Leere Felder = Standardwert des Servers (in Klammern).</p>
      <div class="row g-3">
        <div class="col-md-4"><label class="form-label" for="sDur">Anzeigedauer pro Bild/Seite</label>
          <div class="input-group"><input class="form-control" id="sDur" value="${esc(durInput(o.duration))}" placeholder="${esc(fmtDur(d.duration))}"><span class="input-group-text">z.B. 20 / 1:30</span></div></div>
        <div class="col-md-4"><label class="form-label" for="sFit">Darstellung</label>
          <select class="form-select" id="sFit">${opt('', o.fit || '', `Standard (${d.fit === 'cover' ? 'füllen' : 'einpassen'})`)}${opt('contain', o.fit, 'einpassen (ganz sichtbar)')}${opt('cover', o.fit, 'füllen (Ränder abschneiden)')}</select></div>
        <div class="col-md-4"><label class="form-label" for="sBg">Hintergrundfarbe</label>
          <div class="input-group"><input type="color" class="form-control form-control-color" id="sBgPick" value="${esc(o.background || d.background)}" title="Farbe wählen"><input class="form-control mono" id="sBg" value="${esc(o.background || '')}" placeholder="${esc(d.background)}"></div></div>
        <div class="col-md-4"><label class="form-label" for="sClock">Uhr einblenden</label>
          <select class="form-select" id="sClock">${opt('', o.clock === undefined ? '' : String(o.clock), `Standard (${d.clock ? 'an' : 'aus'})`)}${opt('true', o.clock, 'an')}${opt('false', o.clock, 'aus')}</select></div>
        <div class="col-md-4"><label class="form-label" for="sTrans">Übergang</label>
          <select class="form-select" id="sTrans">${opt('', o.transition || '', `Standard (${d.transition === 'none' ? 'hart' : 'überblenden'})`)}${opt('fade', o.transition, 'überblenden')}${opt('none', o.transition, 'hart umschalten')}</select></div>
        <div class="col-md-4"><label class="form-label" for="sTransMs">Überblenddauer (ms)</label>
          <input class="form-control" id="sTransMs" type="number" min="0" max="10000" step="100" value="${o.transitionMs !== undefined ? o.transitionMs : ''}" placeholder="${d.transitionMs}"></div>
        <div class="col-md-4"><label class="form-label" for="sTicker">Lauftext-Geschwindigkeit (Pixel/s)</label>
          <input class="form-control" id="sTicker" type="number" min="10" max="2000" step="10" value="${o.tickerSpeed !== undefined ? o.tickerSpeed : ''}" placeholder="${d.tickerSpeed}"></div>
      </div>
      ${(s.settingsProblems || []).map((p) => `<div class="alert alert-warning mt-3 py-2">${esc(p)}</div>`).join('')}
      <div class="mt-4 d-flex flex-wrap gap-2 align-items-center">
        <button class="btn btn-primary" type="submit"><i class="bi bi-check-lg me-1"></i>Speichern</button>
        <span class="flex-grow-1"></span>
        <button class="btn btn-outline-danger" type="button" data-act="delete-screen" data-id="${s.dbId}"><i class="bi bi-trash me-1"></i>Screen löschen</button>
      </div>
      <hr>
      <div class="small-muted"><i class="bi bi-person"></i> Redakteure: ${s.editors && s.editors.length ? esc(s.editors.join(', ')) : 'keine'} – Zuweisung unter <a href="#/users">Benutzer</a>.</div>
    </div></form>`;
    $('#sBgPick').addEventListener('input', (ev) => { $('#sBg').value = ev.target.value; });
    $('#screenForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const settings = {};
      const dur = parseDur($('#sDur').value);
      if (Number.isNaN(dur)) return toast('Anzeigedauer z.B. als 20 oder 1:30 angeben', 'danger');
      if (dur) settings.duration = dur;
      if ($('#sFit').value) settings.fit = $('#sFit').value;
      if ($('#sBg').value.trim()) settings.background = $('#sBg').value.trim();
      if ($('#sClock').value) settings.clock = $('#sClock').value === 'true';
      if ($('#sTrans').value) settings.transition = $('#sTrans').value;
      if ($('#sTransMs').value !== '') settings.transitionMs = Number($('#sTransMs').value);
      if ($('#sTicker').value !== '') settings.tickerSpeed = Number($('#sTicker').value);
      try {
        await api('PATCH', `/api/screens/${s.dbId}`, { title: $('#sTitle').value, slug: $('#sSlug').value, settings });
        toast('Einstellungen gespeichert');
        await refresh(false);
        render(true);
      } catch (e) {
        fail(e);
      }
    });
  }

  // ================================================================ Benutzer (Admin)

  async function renderUsers(v) {
    v.innerHTML = '<div class="text-center p-5"><span class="spinner-border"></span></div>';
    let d;
    try {
      d = await api('GET', '/api/users');
    } catch (e) {
      v.innerHTML = `<div class="alert alert-danger">${esc(e.message)}</div>`;
      return;
    }
    S.users = d;
    const screenName = new Map(d.screens.map((s) => [s.id, s.title || s.slug]));
    const rows = d.users.map((u) => `<tr data-act="edit-user" data-id="${u.id}" role="button" class="${u.active ? '' : 'text-body-tertiary'}">
      <td><div class="fw-semibold">${esc(u.displayName || u.username)}</div><div class="small-muted mono">${esc(u.username)}</div></td>
      <td>${u.authSource === 'ad' ? '<span class="badge text-bg-primary">AD</span>' : '<span class="badge text-bg-secondary">lokal</span>'}</td>
      <td>${u.role === 'admin' ? '<span class="badge text-bg-dark">Admin</span>' : '<span class="badge text-bg-light border">Redakteur</span>'}${u.active ? '' : ' <span class="badge text-bg-danger">gesperrt</span>'}</td>
      <td class="small">${u.role === 'admin' ? '<span class="small-muted">alle</span>' : u.screens.length ? u.screens.map((id) => `<span class="badge text-bg-light border fw-normal me-1">${esc(screenName.get(id) || id)}</span>`).join('') : '<span class="text-danger">keine</span>'}</td>
      <td class="small-muted small">${dbDate(u.lastLogin)}</td>
    </tr>`).join('');
    v.innerHTML = `
      <div class="page-head"><h1>Benutzer</h1><span class="grow"></span>
        <button class="btn btn-primary btn-sm" data-act="new-user"><i class="bi bi-person-plus me-1"></i>Benutzer anlegen</button></div>
      <div class="alert alert-light border small">
        <b>So funktioniert's:</b> AD-Benutzer melden sich mit ihrer Windows-Anmeldung an und werden beim ersten Login automatisch angelegt.
        Die Rolle kommt aus der AD-Gruppe (Admin- bzw. Redakteursgruppe, siehe <a href="#/settings">AD-Anmeldung</a>).
        Welche Screens ein <b>Redakteur</b> bearbeiten darf, legst du hier fest – AD-Benutzer kannst du dafür auch schon vor ihrer ersten Anmeldung anlegen.
        ${d.adEnabled ? '' : '<br><span class="text-danger">AD-Anmeldung ist derzeit ausgeschaltet.</span>'}
      </div>
      <div class="card"><div class="table-responsive"><table class="table table-hover align-middle mb-0">
        <thead><tr><th>Name</th><th>Quelle</th><th>Rolle</th><th>Screens</th><th>Letzte Anmeldung</th></tr></thead>
        <tbody>${rows}</tbody></table></div></div>`;
  }

  function userDialog(u) {
    const d = S.users;
    const isNew = !u;
    u = u || { username: '', displayName: '', authSource: d.adEnabled ? 'ad' : 'local', role: 'editor', active: true, screens: [] };
    const self = !isNew && u.id === S.me.id;
    const screens = d.screens.map((s) => `<div class="form-check">
      <input class="form-check-input" type="checkbox" name="screen" value="${s.id}" id="us${s.id}" ${u.screens.includes(s.id) ? 'checked' : ''}>
      <label class="form-check-label" for="us${s.id}">${esc(s.title || s.slug)} <span class="small-muted mono">/${esc(s.slug)}</span></label></div>`).join('') || '<div class="small-muted">Noch keine Screens angelegt.</div>';
    dlg.open({
      title: isNew ? 'Benutzer anlegen' : `Benutzer ${u.username}`,
      wide: true,
      body: `<div class="row g-3">
        <div class="col-md-6"><label class="form-label" for="uSource">Anmeldung über</label>
          <select class="form-select" id="uSource" ${isNew ? '' : 'disabled'}>
            <option value="ad" ${u.authSource === 'ad' ? 'selected' : ''}>Active Directory (Windows-Konto)</option>
            <option value="local" ${u.authSource === 'local' ? 'selected' : ''}>lokales Konto (Passwort hier)</option></select></div>
        <div class="col-md-6"><label class="form-label" for="uName">Benutzername</label>
          <input class="form-control mono" id="uName" value="${esc(u.username)}" ${isNew ? '' : 'disabled'} required placeholder="z.B. mmustermann"></div>
        <div class="col-md-6"><label class="form-label" for="uDisplay">Anzeigename</label>
          <input class="form-control" id="uDisplay" value="${esc(u.displayName)}" maxlength="100" placeholder="wird bei AD automatisch übernommen"></div>
        <div class="col-md-6" id="uRoleBox"><label class="form-label" for="uRole">Rolle</label>
          <select class="form-select" id="uRole" ${self ? 'disabled' : ''}>
            <option value="editor" ${u.role === 'editor' ? 'selected' : ''}>Redakteur</option>
            <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>Admin</option></select>
          <div class="form-text" id="uRoleHint"></div></div>
        <div class="col-md-6" id="uPassBox"><label class="form-label" for="uPass">${isNew ? 'Passwort' : 'Neues Passwort'}</label>
          <input class="form-control" id="uPass" type="password" autocomplete="new-password" placeholder="${isNew ? 'mind. 10 Zeichen' : 'leer = unverändert'}"></div>
        <div class="col-md-6 d-flex align-items-end"><div class="form-check form-switch">
          <input class="form-check-input" type="checkbox" id="uActive" ${u.active ? 'checked' : ''} ${self ? 'disabled' : ''}>
          <label class="form-check-label" for="uActive">Konto aktiv</label></div></div>
        <div class="col-12"><label class="form-label">Screens, die dieser Benutzer bearbeiten darf</label>
          <div class="border rounded p-2" style="max-height:220px;overflow:auto">${screens}</div>
          <div class="form-text">Admins dürfen ohnehin alle Screens bearbeiten.</div></div>
        ${!isNew && !self ? `<div class="col-12 text-end"><button type="button" class="btn btn-sm btn-outline-danger" data-act="delete-user" data-id="${u.id}"><i class="bi bi-trash me-1"></i>Benutzer löschen</button></div>` : ''}
      </div>`,
      onOpen: (b) => {
        const sync = () => {
          const ad = $('#uSource', b).value === 'ad';
          $('#uPassBox', b).hidden = ad;
          $('#uRole', b).disabled = ad || self;
          $('#uRoleHint', b).textContent = ad ? 'Bei AD-Konten ergibt sich die Rolle bei jeder Anmeldung aus der AD-Gruppe.' : self ? 'Die eigene Rolle kann nicht geändert werden.' : '';
        };
        $('#uSource', b).addEventListener('change', sync);
        sync();
      },
      onSubmit: async () => {
        const body = {
          displayName: $('#uDisplay').value,
          active: $('#uActive').checked,
          screens: $$('#dlgBody input[name=screen]:checked').map((c) => Number(c.value)),
        };
        const ad = $('#uSource').value === 'ad';
        if (!ad) body.role = $('#uRole').value;
        if (!ad && $('#uPass').value) body.password = $('#uPass').value;
        if (isNew) {
          Object.assign(body, { username: $('#uName').value.trim(), authSource: ad ? 'ad' : 'local' });
          if (ad) body.role = 'editor';
          await api('POST', '/api/users', body);
          toast('Benutzer angelegt');
        } else {
          if (ad || self) delete body.role;
          if (self) delete body.active;
          await api('PATCH', `/api/users/${u.id}`, body);
          toast('Gespeichert');
        }
        renderUsers($('#view'));
        refresh(false);
      },
    });
  }

  // ================================================================ AD-Einstellungen (Admin)

  async function renderSettings(v) {
    let s;
    try {
      s = await api('GET', '/api/settings/ldap');
    } catch (e) {
      v.innerHTML = `<div class="alert alert-danger">${esc(e.message)}</div>`;
      return;
    }
    const f = (id, label, val, ph, help, extra) => `<div class="col-md-6"><label class="form-label" for="${id}">${label}</label>
      <input class="form-control ${extra || ''}" id="${id}" value="${esc(val)}" placeholder="${esc(ph || '')}">${help ? `<div class="form-text">${help}</div>` : ''}</div>`;
    v.innerHTML = `
      <div class="page-head"><h1>AD-Anmeldung</h1></div>
      <form id="ldapForm" class="card mb-4"><div class="card-body">
        <div class="form-check form-switch mb-3">
          <input class="form-check-input" type="checkbox" id="lEnabled" ${s.ldap_enabled === '1' ? 'checked' : ''}>
          <label class="form-check-label fw-semibold" for="lEnabled">Anmeldung mit AD-Konten erlauben</label></div>
        <div class="row g-3">
          ${f('lUrl', 'Server', s.ldap_url, 'ldaps://dc01.domain.local', 'ldap://… (Port 389) oder ldaps://… (Port 636, empfohlen)', 'mono')}
          <div class="col-md-6 d-flex align-items-end"><div class="form-check">
            <input class="form-check-input" type="checkbox" id="lTls" ${s.ldap_tls_reject !== '0' ? 'checked' : ''}>
            <label class="form-check-label" for="lTls">Zertifikat prüfen (bei ldaps://)</label></div></div>
          <div class="col-md-6"><label class="form-label" for="lFormat">Anmeldeformat</label>
            <select class="form-select" id="lFormat">
              <option value="netbios" ${s.ldap_bind_format !== 'upn' ? 'selected' : ''}>DOMÄNE\\benutzer</option>
              <option value="upn" ${s.ldap_bind_format === 'upn' ? 'selected' : ''}>benutzer@domain.local</option></select></div>
          ${f('lDomain', 'NetBIOS-Domäne', s.ldap_domain, 'BRK', 'für DOMÄNE\\benutzer')}
          ${f('lUpn', 'UPN-Suffix', s.ldap_upn_suffix, 'domain.local', 'für benutzer@suffix')}
          ${f('lBase', 'Base-DN (Suche)', s.ldap_base_dn, 'DC=domain,DC=local', 'Hier werden Benutzer und ihre Gruppen gesucht.', 'mono')}
          ${f('lAdmin', 'Gruppe Admins', s.ldap_admin_group, 'GRP-Signage-Admins', 'Name (CN) oder vollständiger DN. Mitglieder = Admin.')}
          ${f('lEditor', 'Gruppe Redakteure', s.ldap_editor_group, 'GRP-Signage-Redakteure', 'Mitglieder = Redakteur; Screens weist ein Admin unter „Benutzer“ zu.')}
        </div>
        <div class="alert alert-light border small mt-3 mb-0">Wer in keiner der beiden Gruppen ist, kann sich nicht anmelden. Es zählt die direkte Gruppenmitgliedschaft (keine verschachtelten Gruppen).
          Lokale Konten (z.B. der erste Admin) funktionieren immer – auch wenn das AD nicht erreichbar ist.</div>
        <button class="btn btn-primary mt-3" type="submit"><i class="bi bi-check-lg me-1"></i>Speichern</button>
      </div></form>

      <form id="ldapTest" class="card"><div class="card-body">
        <h2 class="h6">Verbindung testen</h2>
        <p class="small-muted">Prüft mit den Werten oben (auch ungespeichert), ob sich ein Konto anmelden kann und welche Rolle es bekäme.</p>
        <div class="row g-2">
          <div class="col-md-4"><input class="form-control" id="tUser" placeholder="Benutzername" autocomplete="off"></div>
          <div class="col-md-4"><input class="form-control" id="tPass" type="password" placeholder="Passwort" autocomplete="new-password"></div>
          <div class="col-md-4"><button class="btn btn-outline-primary w-100" type="submit"><i class="bi bi-plug me-1"></i>Testen</button></div>
        </div>
        <div id="testResult" class="mt-3"></div>
      </div></form>`;
    const values = () => ({
      ldap_enabled: $('#lEnabled').checked ? '1' : '0',
      ldap_url: $('#lUrl').value.trim(),
      ldap_tls_reject: $('#lTls').checked ? '1' : '0',
      ldap_bind_format: $('#lFormat').value,
      ldap_domain: $('#lDomain').value.trim(),
      ldap_upn_suffix: $('#lUpn').value.trim(),
      ldap_base_dn: $('#lBase').value.trim(),
      ldap_admin_group: $('#lAdmin').value.trim(),
      ldap_editor_group: $('#lEditor').value.trim(),
    });
    let saved = JSON.stringify(values());
    $('#ldapForm').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      try {
        await api('PUT', '/api/settings/ldap', values());
        saved = JSON.stringify(values());
        toast('AD-Einstellungen gespeichert');
      } catch (e) {
        fail(e);
      }
    });
    $('#ldapTest').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const out = $('#testResult');
      out.innerHTML = '<span class="spinner-border spinner-border-sm"></span> verbinde …';
      try {
        const r = await api('POST', '/api/settings/ldap/test', { username: $('#tUser').value, password: $('#tPass').value, settings: values() });
        out.innerHTML = r.ok
          ? `<div class="alert ${r.role ? 'alert-success' : 'alert-warning'} mb-0">
              Anmeldung OK${r.displayName ? ` (${esc(r.displayName)})` : ''} – Rolle: <b>${r.role === 'admin' ? 'Admin' : r.role === 'editor' ? 'Redakteur' : 'keine (in keiner der beiden Gruppen)'}</b>
              <div class="small mt-1">Gruppen: ${r.groups.length ? r.groups.map(esc).join(', ') : 'keine gefunden'}</div>
              ${!$('#lEnabled').checked ? '<div class="small mt-2 fw-semibold">Achtung: „AD-Anmeldung aktiv“ ist nicht angehakt – AD-Benutzer können sich noch nicht anmelden.</div>' : ''}
              ${JSON.stringify(values()) !== saved ? '<div class="small mt-2 fw-semibold">Achtung: Die Einstellungen sind noch nicht gespeichert – die Anmeldung nutzt erst die gespeicherten Werte.</div>' : ''}</div>`
          : `<div class="alert alert-danger mb-0">${esc(r.error)}</div>`;
      } catch (e) {
        out.innerHTML = `<div class="alert alert-danger mb-0">${esc(e.message)}</div>`;
      }
      $('#tPass').value = '';
    });
  }

  // ================================================================ Mein Konto

  function renderAccount(v) {
    const me = S.me;
    v.innerHTML = `
      <div class="page-head"><h1>Mein Konto</h1></div>
      <div class="card mb-3"><div class="card-body">
        <div><b>${esc(me.displayName)}</b> <span class="small-muted mono">${esc(me.username)}</span></div>
        <div class="small-muted">${me.role === 'admin' ? 'Admin' : 'Redakteur'} · ${me.authSource === 'ad' ? 'Active Directory' : 'lokales Konto'}</div>
      </div></div>
      ${me.authSource === 'local' ? `<form id="pwForm" class="card" style="max-width:480px"><div class="card-body">
        <h2 class="h6">Passwort ändern</h2>
        <input type="text" autocomplete="username" value="${esc(me.username)}" hidden>
        <div class="mb-2"><label class="form-label" for="pwOld">Aktuelles Passwort</label><input class="form-control" id="pwOld" type="password" autocomplete="current-password" required></div>
        <div class="mb-2"><label class="form-label" for="pwNew">Neues Passwort</label><input class="form-control" id="pwNew" type="password" autocomplete="new-password" minlength="10" required></div>
        <div class="mb-3"><label class="form-label" for="pwNew2">Wiederholen</label><input class="form-control" id="pwNew2" type="password" autocomplete="new-password" required></div>
        <button class="btn btn-primary" type="submit">Passwort ändern</button>
        <div class="form-text">Mindestens 10 Zeichen. Andere Sitzungen werden dabei abgemeldet.</div>
      </div></form>` : '<p class="small-muted">Das Passwort deines AD-Kontos änderst du wie gewohnt in Windows.</p>'}`;
    const f = $('#pwForm');
    if (f) {
      f.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if ($('#pwNew').value !== $('#pwNew2').value) return toast('Die neuen Passwörter stimmen nicht überein', 'danger');
        try {
          await api('POST', '/api/me/password', { current: $('#pwOld').value, next: $('#pwNew').value });
          toast('Passwort geändert');
          f.reset();
          refresh(false);
        } catch (e) {
          fail(e);
        }
      });
    }
  }

  // ================================================================ Aktionen (Klicks)

  document.addEventListener('click', async (ev) => {
    const b = ev.target.closest('[data-act]');
    if (!b) return;
    const act = b.dataset.act;
    const s = S.route.page === 'screen' ? screenById(S.route.id) : null;
    try {
      switch (act) {
        case 'new-screen':
          dlg.open({
            title: 'Screen anlegen',
            body: `<div class="mb-3"><label class="form-label" for="nTitle">Bezeichnung</label>
                <input class="form-control" id="nTitle" maxlength="100" placeholder="z.B. Foyer Erdgeschoss" required></div>
              <div><label class="form-label" for="nSlug">Adresse (Kiosk-URL)</label>
                <div class="input-group"><span class="input-group-text">${esc(location.origin)}/</span><input class="form-control mono" id="nSlug" maxlength="60" placeholder="foyer-eg" required></div>
                <div class="form-text">Buchstaben, Ziffern, „-“, „_“. Diese Adresse ruft der Kiosk-Browser auf.</div></div>`,
            ok: 'Anlegen',
            onOpen: (body) => {
              let touched = false;
              $('#nSlug', body).addEventListener('input', () => { touched = true; });
              $('#nTitle', body).addEventListener('input', (e) => {
                if (touched) return;
                $('#nSlug', body).value = e.target.value.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
                  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
              });
            },
            onSubmit: async () => {
              const r = await api('POST', '/api/screens', { title: $('#nTitle').value, slug: $('#nSlug').value });
              await refresh(false);
              location.hash = `#/screen/${r.id}`;
            },
          });
          break;
        case 'delete-screen':
          confirmBox('Screen löschen', `Screen <b>${esc(s.title)}</b> mit allen ${s.entries.length} Datei(en) und Lauftexten endgültig löschen? Die Kiosks zeigen danach „nicht eingerichtet“.`, 'Endgültig löschen', async () => {
            await api('DELETE', `/api/screens/${s.dbId}`);
            toast('Screen gelöscht');
            location.hash = '#/';
            await refresh(true);
          });
          break;
        case 'reload-all':
          confirmBox('Alle Screens neu laden', 'Alle Kiosk-Browser laden die Seite neu (kurzer schwarzer Bildschirm).', 'Neu laden', async () => {
            await api('POST', '/api/reload');
            toast('Neu laden ausgelöst');
          });
          break;
        case 'screen-reload':
          await api('POST', `/api/screens/${b.dataset.id}/reload`);
          toast('Neu laden ausgelöst');
          break;
        case 'player-reload':
          await api('POST', `/api/players/${encodeURIComponent(b.dataset.id)}/reload`);
          toast('Neu laden ausgelöst');
          break;
        case 'player-forget':
          await api('POST', `/api/players/${encodeURIComponent(b.dataset.id)}/forget`);
          refresh(false);
          break;
        case 'add-link':
          dlg.open({
            title: 'Webseite hinzufügen',
            body: `<div class="mb-3"><label class="form-label" for="lUrl">Adresse</label>
                <input class="form-control mono" id="lUrl" type="text" inputmode="url" maxlength="2000" placeholder="http://intranet/dienstplan" required></div>
              <div><label class="form-label" for="lTitle">Bezeichnung <span class="small-muted">(optional)</span></label>
                <input class="form-control" id="lTitle" maxlength="150" placeholder="z.B. Dienstplan"></div>
              <div class="form-text mt-2">Die Seite wird am Screen live geladen – sie muss vom Kiosk aus erreichbar sein und das Einbetten (iframe) erlauben. Dauer, aktiv und Reihenfolge danach in der Liste einstellen.</div>`,
            ok: 'Hinzufügen',
            onSubmit: async () => {
              let url = $('#lUrl').value.trim();
              if (url && !/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `http://${url}`;
              await api('POST', `/api/screens/${s.dbId}/links`, { url, title: $('#lTitle').value });
              toast('Webseite hinzugefügt');
              S.listSig = '';
              await refresh(false);
            },
          });
          break;
        case 'delete-media': {
          const id = Number(b.closest('.media-row').dataset.id);
          const e = s.entries.find((x) => x.id === id);
          confirmBox('Datei löschen', `<b>${esc(e ? e.name : id)}</b> endgültig löschen?<br><span class="small-muted">Tipp: Mit dem Schalter „aktiv“ lässt sich eine Datei auch nur pausieren.</span>`, 'Löschen', async () => {
            await api('DELETE', `/api/media/${id}`);
            toast('Datei gelöscht');
            S.listSig = '';
            await refresh(false);
          });
          break;
        }
        case 'move': {
          const id = Number(b.closest('.media-row').dataset.id);
          const ids = s.entries.map((e) => e.id);
          const i = ids.indexOf(id);
          const j = i + Number(b.dataset.dir);
          if (j < 0 || j >= ids.length) break;
          [ids[i], ids[j]] = [ids[j], ids[i]];
          await saveOrder(ids);
          break;
        }
        case 'upload-dismiss':
          S.uploads = S.uploads.filter((u) => u.id !== b.dataset.id);
          renderUploads();
          break;
        case 'new-user':
          userDialog(null);
          break;
        case 'edit-user':
          userDialog(S.users.users.find((u) => u.id === Number(b.dataset.id)));
          break;
        case 'delete-user': {
          const u = S.users.users.find((x) => x.id === Number(b.dataset.id));
          dlg.close();
          setTimeout(() => confirmBox('Benutzer löschen', `Benutzer <b>${esc(u.username)}</b> löschen?${u.authSource === 'ad' ? ' (Meldet er sich erneut per AD an, wird er neu angelegt – ohne Screens. Zum dauerhaften Sperren besser „Konto aktiv“ ausschalten.)' : ''}`, 'Löschen', async () => {
            await api('DELETE', `/api/users/${u.id}`);
            toast('Benutzer gelöscht');
            renderUsers($('#view'));
          }), 350);
          break;
        }
        default:
          break;
      }
    } catch (e) {
      fail(e);
    }
  });

  // ================================================================ Start

  (async function boot() {
    try {
      const r = await api('GET', '/api/me');
      S.me = r.user;
      await startApp();
    } catch {
      showLogin();
    }
  })();
})();
