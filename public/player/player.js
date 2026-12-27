/*
 * DreamSignageX – Player
 *
 * Grundsätze für den Dauerbetrieb:
 *  - Es sind höchstens zwei Inhalte gleichzeitig geladen (sichtbarer Slot + nächster).
 *    Der Speicherverbrauch bleibt dadurch auch nach Wochen konstant.
 *  - Ein Inhalt, der nicht lädt, wird übersprungen und an den Server gemeldet –
 *    er blockiert nie die ganze Playlist.
 *  - Jeder Inhalt hat eine Zeitgrenze (Watchdog); hängende Videos werden erkannt.
 *  - Die letzte Playlist liegt im localStorage, Medien (wenn möglich) im
 *    Service-Worker-Cache: ohne Server läuft der Screen weiter.
 *  - Playlist-Änderungen werden beim nächsten Wechsel übernommen, nicht mitten im Inhalt.
 */
(function () {
  'use strict';

  // ------------------------------------------------------------ Grundlagen

  const screenName = decodeURIComponent(location.pathname.split('/').filter(Boolean)[0] || '');
  const params = new URLSearchParams(location.search);
  const preview = params.get('preview') === '1';
  if (preview) document.documentElement.classList.add('preview'); // Vorschau: Mauszeiger sichtbar lassen
  const STORE_KEY = 'ds.playlist.' + screenName.toLowerCase();

  const PREPARE_TIMEOUT = 30000;      // max. Ladezeit eines Inhalts
  const WEB_LOAD_GRACE = 10000;       // Webseiten werden spätestens danach gezeigt
  const FAIL_SKIP_MS = 5 * 60000;     // fehlerhafte Inhalte so lange überspringen
  const FROZEN_VIDEO_MS = 30000;      // Video ohne Fortschritt -> weiter
  const OFFLINE_HINT_MS = 30000;      // roter Punkt nach so langer Trennung
  const MAX_PDF_PAGES = 200;

  const DEFAULT_SETTINGS = { duration: 15, background: '#141414', fit: 'contain', clock: true, transition: 'fade', transitionMs: 800, tickerSpeed: 200 };

  const $ = (id) => document.getElementById(id);
  const stageEl = $('stage');
  const idleEl = $('idle');
  const idleTextEl = $('idleText');

  let settings = Object.assign({}, DEFAULT_SETTINGS);
  let playlist = null;          // angewendete Playlist
  let pendingPlaylist = null;   // wartet auf den nächsten Wechsel
  let queue = [];               // abspielbare Elemente (PDF-Fallback bereits in Seiten aufgeteilt)
  let index = -1;
  let current = null;
  let currentSince = null;
  let activeSlot = null;
  let busy = false;
  let advanceTimer = null;
  let watchdogTimer = null;
  let retryTimer = null;
  const failed = new Map();     // item.id -> Zeitpunkt
  const startedAt = Date.now();
  let socket = null;
  let build = null;
  let offlineCache = 'aus';

  // Kennung dieses Players: Gerät (dauerhaft) + Fenster/Tab (übersteht Neuladen).
  // Damit unterscheidet die Statusseite auch mehrere Player hinter derselben IP.
  function makeId() {
    return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
  }
  function storedId(getStorage, key) {
    try {
      const st = getStorage();
      let v = st.getItem(key);
      if (!v) { v = makeId(); st.setItem(key, v); }
      return v;
    } catch (e) {
      return makeId();
    }
  }
  const deviceId = storedId(function () { return localStorage; }, 'ds.deviceId');
  const tabId = storedId(function () { return sessionStorage; }, 'ds.tabId');

  if (!screenName) {
    idleTextEl.textContent = 'Keine Screen-Adresse angegeben (z.B. http://server/empfang)';
    return;
  }
  document.title = 'DS – ' + screenName;

  // ------------------------------------------------------------ Hilfen

  function storageGet(key) {
    try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* voll/gesperrt – egal */ }
  }

  function withTimeout(promise, ms, message) {
    let t;
    return Promise.race([
      promise,
      new Promise(function (_, reject) { t = setTimeout(function () { reject(new Error(message)); }, ms); }),
    ]).finally(function () { clearTimeout(t); });
  }

  function clearTimers() {
    clearTimeout(advanceTimer);
    clearTimeout(watchdogTimer);
    clearTimeout(retryTimer);
    advanceTimer = watchdogTimer = retryTimer = null;
  }

  function reportError(item, err) {
    const message = (err && err.message) || String(err);
    console.warn('[DS]', item && item.name, message);
    if (socket && socket.connected) {
      socket.emit('itemError', { item: item ? { id: item.id, name: item.name, file: item.file } : null, message: message });
    }
  }

  // ------------------------------------------------------------ Slots

  function createSlot(el) {
    return {
      el: el,
      gen: 0,
      media: null,

      clear: function () {
        this.gen++;
        const v = this.el.querySelector('video');
        if (v) {
          try { v.onended = v.onerror = null; v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { /* egal */ }
        }
        const f = this.el.querySelector('iframe');
        if (f) {
          try { f.src = 'about:blank'; } catch (e) { /* egal */ }
        }
        this.el.replaceChildren();
        this.media = null;
      },

      load: async function (item, single) {
        this.clear();
        const gen = this.gen;
        // Eigener Container je Ladevorgang: Ein verspätet fertig werdender,
        // bereits abgebrochener Ladevorgang hängt sich so nur in einen
        // ausgehängten Container und stört den nächsten Inhalt nicht.
        const box = document.createElement('div');
        box.className = 'box';
        this.el.appendChild(box);
        let node;
        switch (item.type) {
          case 'image': node = await loadImage(box, item.src); break;
          case 'video': node = await loadVideo(box, item, single); break;
          case 'web': node = await loadWeb(box, item.src); break;
          case 'pdfpage': node = await renderPdfPage(box, item.src, item.page); break;
          default: throw new Error('Unbekannter Typ: ' + item.type);
        }
        if (gen !== this.gen) throw new Error('abgebrochen');
        node.style.objectFit = item.fit || settings.fit || 'contain';
        this.media = node;
      },

      start: function (onEnded, onError) {
        const v = this.media && this.media.tagName === 'VIDEO' ? this.media : null;
        if (!v) return;
        v.onended = onEnded;
        v.onerror = function () {
          const e = v.error;
          onError(new Error('Videofehler während der Wiedergabe' + (e ? ' (Code ' + e.code + (e.message ? ': ' + e.message : '') + ')' : '')));
        };
        try { v.currentTime = 0; } catch (e) { /* egal */ }
        const p = v.play();
        if (p && p.catch) {
          p.catch(function (err) {
            // Autoplay mit Ton blockiert? Dann stumm abspielen.
            if (!v.muted) { v.muted = true; return v.play(); }
            throw err;
          }).catch(onError);
        }
      },
    };
  }

  const slots = [createSlot($('slotA')), createSlot($('slotB'))];

  function loadImage(container, src) {
    return new Promise(function (resolve, reject) {
      const img = new Image();
      img.className = 'media';
      img.decoding = 'async';
      img.draggable = false;
      img.onload = function () {
        const ready = img.decode ? img.decode().catch(function () {}) : Promise.resolve();
        ready.then(function () { container.appendChild(img); resolve(img); });
      };
      img.onerror = function () { reject(new Error('Bild konnte nicht geladen werden')); };
      img.src = src;
    });
  }

  function loadVideo(container, item, loop) {
    return new Promise(function (resolve, reject) {
      const v = document.createElement('video');
      v.className = 'media';
      v.muted = !item.audio;
      v.playsInline = true;
      v.preload = 'auto';
      v.loop = !!loop && !item.duration;
      v.disablePictureInPicture = true;
      function cleanup() {
        v.removeEventListener('canplay', ok);
        v.removeEventListener('error', fail);
      }
      function ok() { cleanup(); resolve(v); }
      function fail() {
        cleanup();
        reject(new Error('Video konnte nicht geladen werden' + (v.error ? ' (Code ' + v.error.code + ')' : '')));
      }
      v.addEventListener('canplay', ok);
      v.addEventListener('error', fail);
      container.appendChild(v);
      v.src = item.src;
    });
  }

  function loadWeb(container, src) {
    return new Promise(function (resolve) {
      const f = document.createElement('iframe');
      f.className = 'media';
      f.setAttribute('allow', 'autoplay; fullscreen');
      f.setAttribute('scrolling', 'no');
      let done = false;
      function finish() { if (!done) { done = true; resolve(f); } }
      f.addEventListener('load', finish);
      setTimeout(finish, WEB_LOAD_GRACE); // manche Seiten melden "load" nie
      f.src = src;
      container.appendChild(f);
    });
  }

  // ---- PDF im Browser (nur wenn auf dem Server pdftoppm fehlt)

  let pdfLib = null;
  const pdfDocs = new Map();

  function loadPdfLib() {
    if (!pdfLib) {
      pdfLib = import('/vendor/pdfjs/pdf.min.mjs').then(function (lib) {
        lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
        return lib;
      }).catch(function () {
        pdfLib = null;
        throw new Error('pdf.js konnte nicht geladen werden');
      });
    }
    return pdfLib;
  }

  function getPdf(src) {
    if (!pdfDocs.has(src)) {
      // Härtung: kein eval für Schriften, keine Skripte/Formulare aus dem PDF
      const p = loadPdfLib().then(function (lib) {
        return lib.getDocument({ url: src, isEvalSupported: false, enableXfa: false }).promise;
      });
      p.catch(function () { pdfDocs.delete(src); });
      pdfDocs.set(src, p);
      while (pdfDocs.size > 2) {
        const oldest = pdfDocs.keys().next().value;
        const doc = pdfDocs.get(oldest);
        pdfDocs.delete(oldest);
        doc.then(function (d) { d.destroy(); }).catch(function () {});
      }
    }
    return pdfDocs.get(src);
  }

  async function renderPdfPage(container, src, pageNo) {
    const doc = await getPdf(src);
    const page = await doc.getPage(pageNo);
    const dpr = window.devicePixelRatio || 1;
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min((innerWidth * dpr) / base.width, (innerHeight * dpr) / base.height);
    const vp = page.getViewport({ scale: scale });
    const canvas = document.createElement('canvas');
    canvas.className = 'media';
    canvas.width = Math.floor(vp.width);
    canvas.height = Math.floor(vp.height);
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    page.cleanup();
    container.appendChild(canvas);
    return canvas;
  }

  async function expandItems(items) {
    const out = [];
    for (const it of items) {
      if (it.type !== 'pdf') { out.push(it); continue; }
      try {
        const doc = await withTimeout(getPdf(it.src), PREPARE_TIMEOUT, 'PDF lädt zu lange');
        const n = Math.min(doc.numPages, MAX_PDF_PAGES);
        for (let p = 1; p <= n; p++) {
          out.push(Object.assign({}, it, { type: 'pdfpage', page: p, id: it.id + '-p' + p, name: it.name + (n > 1 ? ' – Seite ' + p + '/' + n : '') }));
        }
      } catch (e) {
        reportError(it, e);
      }
    }
    return out;
  }

  // ------------------------------------------------------------ Ablauf

  function showIdle(text) {
    idleTextEl.textContent = text;
    idleEl.classList.add('visible');
  }
  function hideIdle() {
    idleEl.classList.remove('visible');
  }

  function idleText() {
    if (!playlist) return 'Verbinde mit Server …';
    if (playlist.exists === false) return 'Screen „' + screenName + '“ ist nicht eingerichtet (im Backend anlegen).';
    return 'Noch keine Inhalte für „' + screenName + '“.';
  }

  function fadeMs() {
    return settings.transition === 'none' ? 0 : Number(settings.transitionMs) || 0;
  }

  function retireSlot(slot) {
    if (!slot) return;
    slot.el.classList.remove('visible');
    const gen = slot.gen;
    setTimeout(function () { if (slot.gen === gen && slot !== activeSlot) slot.clear(); }, fadeMs() + 200);
  }

  function goIdle(text) {
    retireSlot(activeSlot);
    activeSlot = null;
    current = null;
    currentSince = null;
    showIdle(text);
    sendStatus();
  }

  async function applyPending() {
    const pl = pendingPlaylist;
    pendingPlaylist = null;
    playlist = pl;
    const items = await expandItems(Array.isArray(pl.items) ? pl.items : []);
    // Position halten: nach dem aktuellen Element weitermachen
    index = current ? items.findIndex(function (i) { return i.id === current.id; }) : -1;
    queue = items;
    failed.forEach(function (_, id) { if (!items.some(function (i) { return i.id === id; })) failed.delete(id); });
  }

  /** Zum nächsten Inhalt wechseln. force: auch bei Einzelinhalt neu laden. */
  async function advance(force) {
    if (busy) return;
    busy = true;
    try {
      await step(force === true);
    } catch (e) {
      console.error('[DS] Ablauffehler', e);
      retryTimer = setTimeout(advance, 10000);
    } finally {
      busy = false;
      if (pendingPlaylist && !current) setTimeout(advance, 0);
    }
  }

  async function step(force) {
    clearTimers();
    if (pendingPlaylist) await applyPending();

    const items = queue;
    if (!items.length) {
      goIdle(idleText());
      return;
    }
    const single = items.length === 1;
    if (single && !force && current && current.id === items[0].id && activeSlot) {
      scheduleEnd(activeSlot, current, true);
      return;
    }

    const now = Date.now();
    for (let tries = 0; tries < items.length; tries++) {
      index = (index + 1) % items.length;
      const item = items[index];
      const failedAt = failed.get(item.id);
      if (failedAt && now - failedAt < FAIL_SKIP_MS && !single) continue;
      const target = slots[0] === activeSlot ? slots[1] : slots[0];
      try {
        await withTimeout(target.load(item, single), PREPARE_TIMEOUT, 'Zeitüberschreitung beim Laden');
      } catch (e) {
        target.clear();
        failed.set(item.id, Date.now());
        reportError(item, e);
        continue;
      }
      failed.delete(item.id);
      show(target, item, single);
      return;
    }

    // nichts abspielbar
    if (activeSlot) {
      // Letzten funktionierenden Inhalt stehen lassen und später erneut versuchen
      retryTimer = setTimeout(advance, 30000);
    } else {
      showIdle('Inhalte können derzeit nicht geladen werden – neuer Versuch läuft …');
      retryTimer = setTimeout(advance, 30000);
    }
  }

  function show(target, item, single) {
    const previous = activeSlot;
    stageEl.style.setProperty('--fade', fadeMs() + 'ms');
    activeSlot = target;
    current = item;
    currentSince = Date.now();
    hideIdle();
    target.el.classList.add('visible');
    retireSlot(previous);
    target.start(
      function () { if (activeSlot === target) advance(true); },
      function (err) {
        if (activeSlot !== target) return;
        failed.set(item.id, Date.now());
        reportError(item, err);
        advance(true);
      }
    );
    scheduleEnd(target, item, single);
    sendStatus();
  }

  function scheduleEnd(slot, item, single) {
    if (item.type === 'video') {
      if (item.duration) advanceTimer = setTimeout(function () { advance(true); }, item.duration * 1000);
      if (single && !item.duration) return; // Endlosschleife, Hänger fängt checkFrozen()
      const v = slot.media;
      const len = (v && isFinite(v.duration) && v.duration) || item.mediaDuration || 6 * 3600;
      watchdogTimer = setTimeout(function () {
        reportError(item, new Error('Video endet nicht – Watchdog'));
        advance(true);
      }, (Math.min(len, item.duration || len) + 20) * 1000);
      return;
    }
    if (single) return; // einzelnes Bild/Webseite bleibt einfach stehen
    advanceTimer = setTimeout(advance, Math.max(1, Number(item.duration) || settings.duration) * 1000);
  }

  // Hängendes Video erkennen (z.B. Decoder-Problem): Zeit läuft nicht weiter
  let lastVideoTime = -1;
  let lastVideoProgress = Date.now();
  setInterval(function () {
    const v = activeSlot && activeSlot.media;
    if (!v || v.tagName !== 'VIDEO' || busy) { lastVideoProgress = Date.now(); lastVideoTime = -1; return; }
    if (v.currentTime !== lastVideoTime) {
      lastVideoTime = v.currentTime;
      lastVideoProgress = Date.now();
    } else if (Date.now() - lastVideoProgress > FROZEN_VIDEO_MS) {
      lastVideoProgress = Date.now();
      reportError(current, new Error('Video hängt – wird neu geladen'));
      advance(true);
    }
  }, 5000);

  // ------------------------------------------------------------ Playlist & Einstellungen

  function applySettings(s) {
    settings = Object.assign({}, DEFAULT_SETTINGS, s || {});
    document.body.style.background = settings.background;
    document.body.classList.toggle('no-clock', settings.clock === false);
  }

  function receivePlaylist(pl, fromStore) {
    if (!pl || typeof pl !== 'object' || !Array.isArray(pl.items)) return;
    applySettings(pl.settings);
    if (!fromStore && !preview) storageSet(STORE_KEY, pl);
    const known = pendingPlaylist || playlist;
    if (known && known.version === pl.version) return;
    pendingPlaylist = pl;
    syncOfflineCache(pl);
    // Sofort umschalten, wenn nichts läuft oder nur ein Element dauerhaft steht
    if (!current || queue.length <= 1) advance(true);
  }

  async function fetchPlaylist() {
    try {
      const res = await fetch('/api/screens/' + encodeURIComponent(screenName) + '/playlist', { cache: 'no-store' });
      if (res.ok) receivePlaylist(await res.json());
    } catch (e) { /* Server nicht erreichbar – gespeicherte Playlist läuft weiter */ }
  }

  async function fetchTickers() {
    try {
      const res = await fetch('/api/screens/' + encodeURIComponent(screenName) + '/tickers', { cache: 'no-store' });
      if (res.ok) applyTickers(await res.json());
    } catch (e) { /* egal */ }
  }

  // ------------------------------------------------------------ Laufschriften

  const tickerQueue = { urgentMsg: null, infoMsg: null };

  function applyTickerText(id, text) {
    const el = $(id);
    const bar = id === 'urgentMsg' ? $('urgent') : $('bottombar');
    el.textContent = text;
    el.classList.remove('scrolling');
    if (!text || !text.trim()) {
      bar.classList.remove('active');
      return;
    }
    bar.classList.add('active');
    void el.offsetWidth; // Neustart der Animation erzwingen
    const speed = Number(settings.tickerSpeed) || 200;
    const duration = (window.innerWidth + el.scrollWidth) / speed;
    el.style.setProperty('--ticker-duration', duration.toFixed(1) + 's');
    el.classList.add('scrolling');
  }

  function setTickerText(id, text) {
    text = text || '';
    const el = $(id);
    if (tickerQueue[id] === null && el.textContent === text) return;
    if (el.classList.contains('scrolling') && text) {
      tickerQueue[id] = text; // nach dem aktuellen Durchlauf wechseln
    } else {
      tickerQueue[id] = null;
      applyTickerText(id, text);
    }
  }

  ['urgentMsg', 'infoMsg'].forEach(function (id) {
    $(id).addEventListener('animationiteration', function () {
      if (tickerQueue[id] !== null) {
        const next = tickerQueue[id];
        tickerQueue[id] = null;
        applyTickerText(id, next);
      }
    });
  });

  function applyTickers(t) {
    if (!t) return;
    if (!preview) storageSet(STORE_KEY + '.tickers', t);
    setTickerText('urgentMsg', t.urgent);
    setTickerText('infoMsg', t.info);
  }

  // ------------------------------------------------------------ Uhr

  function updateClock() {
    const now = new Date();
    const tag = now.toLocaleDateString('de-DE', { weekday: 'long' });
    const zeit = now.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    $('clock').textContent = tag + ', ' + zeit;
  }
  updateClock();
  setInterval(updateClock, 1000);

  // ------------------------------------------------------------ Server-Verbindung

  let offlineTimer = null;
  function setOnline(online) {
    clearTimeout(offlineTimer);
    if (online) document.body.classList.remove('offline');
    else offlineTimer = setTimeout(function () { document.body.classList.add('offline'); }, OFFLINE_HINT_MS);
  }

  function sendStatus() {
    if (!socket || !socket.connected) return;
    socket.emit('status', {
      version: playlist && playlist.version,
      current: current ? { id: current.id, name: current.name, type: current.type } : null,
      since: currentSince,
      items: queue.length,
      resolution: window.screen.width + 'x' + window.screen.height,
      viewport: innerWidth + 'x' + innerHeight + ' @' + (window.devicePixelRatio || 1),
      uptime: Math.round((Date.now() - startedAt) / 1000),
      offlineCache: offlineCache,
      userAgent: navigator.userAgent,
    });
  }
  setInterval(sendStatus, 15000);

  function connect() {
    if (typeof window.io !== 'function') {
      // socket.io-Client nicht geladen (Server war beim Start weg): per HTTP nachfragen
      setOnline(false);
      setInterval(function () { fetchPlaylist(); fetchTickers(); }, 30000);
      fetchPlaylist();
      fetchTickers();
      return;
    }
    socket = window.io({
      query: { screen: screenName, preview: preview ? '1' : '0', device: deviceId, tab: tabId, name: params.get('name') || '' },
      reconnectionDelayMax: 10000,
    });
    socket.on('connect', function () { setOnline(true); sendStatus(); });
    socket.on('disconnect', function () { setOnline(false); });
    socket.on('hello', function (d) {
      // Neue Player-Version auf dem Server -> neu laden (nur wenn Server erreichbar, also hier)
      if (build && d && d.build && d.build !== build) location.reload();
      build = d && d.build;
    });
    socket.on('playlist', function (pl) { receivePlaylist(pl); });
    socket.on('tickers', applyTickers);
    socket.on('reload', function () { location.reload(); });
  }

  // ------------------------------------------------------------ Offline-Cache (Service Worker)

  function registerServiceWorker() {
    if (preview) { offlineCache = 'aus (Vorschau)'; return; }
    if (!('serviceWorker' in navigator)) { offlineCache = 'nicht unterstützt'; return; }
    if (!window.isSecureContext) { offlineCache = 'nicht verfügbar (HTTP ohne Freigabe-Flag)'; return; }
    navigator.serviceWorker.register('/sw.js', { scope: '/' })
      .then(function () { offlineCache = 'aktiv'; })
      .catch(function (e) { offlineCache = 'Fehler: ' + e.message; });
  }

  function syncOfflineCache(pl) {
    if (preview || !navigator.serviceWorker || !window.isSecureContext) return;
    const urls = pl.items.map(function (i) { return i.src; }).filter(function (u) { return u && u.indexOf('/cache/') === 0; });
    navigator.serviceWorker.ready.then(function (reg) {
      if (reg.active) reg.active.postMessage({ type: 'playlist', urls: urls });
    }).catch(function () {});
  }

  // ------------------------------------------------------------ Start

  registerServiceWorker();
  const stored = preview ? null : storageGet(STORE_KEY);
  if (stored) receivePlaylist(stored, true);
  const storedTickers = preview ? null : storageGet(STORE_KEY + '.tickers');
  if (storedTickers) applyTickers(storedTickers);
  connect();
})();
