'use strict';
/**
 * Baut aus der Datenbank (Screens + hochgeladene Dateien) die Playlists für
 * die Player und stößt die Verarbeitung neuer Dateien an.
 *
 * Ablauf: Jede Änderung im Backend ruft requestSync() auf. sync() geht alle
 * Screens durch, reiht unverarbeitete Dateien in die Verarbeitung ein und
 * schickt eine geänderte Playlist sofort per Socket.IO an die Player.
 * Zusätzlich läuft sync() regelmäßig (Fehler werden nach einer Weile neu
 * versucht, Werkzeuge können nachinstalliert werden).
 */
const fsp = require('fs').promises;
const path = require('path');
const EventEmitter = require('events');
const { parseName } = require('./filenames');
const { sha1 } = require('./util');

const SETTING_RULES = {
  duration: (v) => typeof v === 'number' && v >= 1 && v <= 86400,
  background: (v) => typeof v === 'string' && /^#[0-9a-f]{3,8}$/i.test(v),
  fit: (v) => v === 'contain' || v === 'cover',
  clock: (v) => typeof v === 'boolean',
  transition: (v) => v === 'fade' || v === 'none',
  transitionMs: (v) => typeof v === 'number' && v >= 0 && v <= 10000,
  tickerSpeed: (v) => typeof v === 'number' && v >= 10 && v <= 2000,
};

/** Gespeicherte Screen-Einstellungen prüfen; ungültige Werte fallen weg. */
function cleanSettings(raw) {
  const out = {};
  const problems = [];
  for (const [k, v] of Object.entries(raw || {})) {
    if (!SETTING_RULES[k]) problems.push(`Unbekannte Einstellung "${k}"`);
    else if (!SETTING_RULES[k](v)) problems.push(`Ungültiger Wert für "${k}": ${JSON.stringify(v)}`);
    else out[k] = v;
  }
  return { settings: out, problems };
}

function tickerText(raw) {
  return String(raw || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join('   +++   ');
}

class Library extends EventEmitter {
  constructor({ db, mediaDir, syncSeconds, defaults }, processor, log) {
    super();
    this.db = db;
    this.mediaDir = mediaDir;
    this.syncSeconds = syncSeconds;
    this.defaults = defaults;
    this.processor = processor;
    this.log = log;
    this.screens = new Map(); // slug (klein) -> Zustand
    this.lastSync = null;
    this.lastGc = 0;
    this.running = null;
    this.next = null;
  }

  async start() {
    await fsp.mkdir(this.mediaDir, { recursive: true });
    this.processor.on('changed', () => this.requestSync());
    await this.sync();
    this.timer = setInterval(() => this.sync(), this.syncSeconds * 1000);
  }

  stop() {
    clearInterval(this.timer);
    clearTimeout(this.debounce);
  }

  requestSync() {
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => this.sync(), 150);
  }

  filePath(screenId, storedName) {
    return path.join(this.mediaDir, String(screenId), storedName);
  }

  keyOf(m) {
    return this.processor.keyFor({ screen: `m${m.id}`, name: m.stored_name, size: m.size, mtimeMs: m.mtime_ms, kind: m.kind });
  }

  /**
   * Abgleich ausführen. Läuft schon einer, wird danach genau einer nachgeholt;
   * das Promise erfüllt sich erst, wenn ein Abgleich NACH dem Aufruf fertig ist
   * (die API antwortet also erst, wenn die Änderung in Playlist/Status steckt).
   */
  sync() {
    if (this.running) {
      if (!this.next) this.next = new Promise((resolve) => { this.nextResolve = resolve; });
      return this.next;
    }
    this.running = this.syncAll()
      .catch((e) => this.log.error(`Abgleich fehlgeschlagen: ${e.stack || e.message}`))
      .finally(() => {
        this.running = null;
        if (this.next) {
          const resolve = this.nextResolve;
          this.next = null;
          this.nextResolve = null;
          this.sync().then(resolve);
        }
      });
    return this.running;
  }

  async syncAll() {
    const rows = this.db.prepare('SELECT * FROM screens ORDER BY slug COLLATE NOCASE').all();
    const media = this.db.prepare('SELECT * FROM media ORDER BY screen_id, position, id').all();
    const byScreen = new Map(rows.map((r) => [r.id, []]));
    for (const m of media) if (byScreen.has(m.screen_id)) byScreen.get(m.screen_id).push(m);

    const seen = new Set();
    const active = new Set();
    for (const r of rows) {
      const id = r.slug.toLowerCase();
      seen.add(id);
      let s = this.screens.get(id);
      if (!s) {
        s = { id, playlist: null, tickers: { urgent: '', info: '' } };
        this.screens.set(id, s);
      }
      s.dbId = r.id;
      s.slug = r.slug;
      s.title = r.title || r.slug;
      const { settings, problems } = cleanSettings(safeJson(r.settings));
      s.ownSettings = settings;
      s.settings = { ...this.defaults, ...settings };
      s.settingsProblems = problems;

      const entries = [];
      for (const m of byScreen.get(r.id)) {
        const key = this.keyOf(m);
        active.add(key);
        let st = this.processor.state(key);
        if (!st && (await this.processor.lookupCache(key))) st = this.processor.state(key);
        if (!st) {
          this.processor.enqueue(key, {
            screen: r.slug, name: m.original_name, src: this.filePath(r.id, m.stored_name),
            size: m.size, mtimeMs: m.mtime_ms, kind: m.kind, ext: m.ext,
          });
          st = this.processor.state(key);
        }
        entries.push(this.entry(m, key, st));
      }
      s.entries = entries;
      this.buildPlaylist(s);

      const tickers = { urgent: tickerText(r.ticker_urgent), info: tickerText(r.ticker_info) };
      if (tickers.urgent !== s.tickers.urgent || tickers.info !== s.tickers.info) {
        s.tickers = tickers;
        this.emit('tickers', id, { ...tickers });
      }
      s.tickerRaw = { urgent: r.ticker_urgent, info: r.ticker_info };
    }

    for (const id of [...this.screens.keys()]) {
      if (seen.has(id)) continue;
      this.log.info(`Screen entfernt: ${this.screens.get(id).slug}`);
      this.screens.delete(id);
      this.emit('playlist', id, this.emptyPlaylist(id, false));
      this.emit('tickers', id, { urgent: '', info: '' });
    }
    this.lastSync = Date.now();

    if (Date.now() - this.lastGc > 10 * 60e3) {
      this.lastGc = Date.now();
      this.processor.gc(active);
    }
  }

  entry(m, key, st) {
    const meta = st && st.meta;
    const outs = (meta && meta.outputs) || [];
    const first = outs[0];
    return {
      id: m.id,
      name: m.original_name,
      title: parseName(m.original_name).title,
      kind: m.kind,
      size: m.size,
      position: m.position,
      duration: m.duration,
      fit: m.fit,
      audio: !!m.audio,
      enabled: !!m.enabled,
      uploadedBy: m.uploaded_by,
      uploadedAt: m.uploaded_at,
      key,
      status: st ? st.status : 'queued',
      message: (st && (st.error || st.message)) || null,
      outputs: outs.length,
      info: meta ? meta.info || null : null,
      url: first && first.url && /^https?:/i.test(first.url) ? first.url : null, // Webseiten-Links
      // Vorschaubild für die Liste (Bilder, PDF-/Office-Seiten)
      thumb: first && first.type === 'image' && first.file ? `/cache/${key}/${encodeURIComponent(first.file)}` : null,
    };
  }

  buildPlaylist(s) {
    const items = [];
    for (const e of s.entries) {
      if (!e.enabled || e.status !== 'ready') continue;
      const st = this.processor.state(e.key);
      const outs = (st && st.meta && st.meta.outputs) || [];
      outs.forEach((out, i) => {
        const item = {
          id: `${e.key.slice(0, 16)}-${i}`,
          name: outs.length > 1 ? `${e.title} – Seite ${i + 1}/${outs.length}` : e.title,
          file: e.name,
          type: out.type,
          src: out.url || `/cache/${e.key}/${encodeURIComponent(out.file)}`,
        };
        if (out.type === 'video') {
          item.duration = e.duration || null; // null = Video bis zum Ende
          item.mediaDuration = out.duration || null;
          item.audio = e.audio;
        } else {
          item.duration = e.duration || s.settings.duration; // PDF/Office: pro Seite
        }
        if (e.fit) item.fit = e.fit;
        items.push(item);
      });
    }
    const settings = { ...s.settings };
    const version = sha1(JSON.stringify({ settings, items })).slice(0, 16);
    if (s.playlist && s.playlist.version === version) return;
    s.playlist = { screen: s.slug, exists: true, version, generatedAt: new Date().toISOString(), settings, items };
    this.log.info(`Playlist ${s.slug}: ${items.length} Element(e), Version ${version}`);
    this.emit('playlist', s.id, s.playlist);
  }

  emptyPlaylist(name, exists) {
    return { screen: name, exists, version: exists ? 'empty' : 'missing', generatedAt: new Date().toISOString(), settings: { ...this.defaults }, items: [] };
  }

  getPlaylist(name) {
    const s = this.screens.get(String(name).toLowerCase());
    if (!s) return this.emptyPlaylist(name, false);
    return s.playlist || this.emptyPlaylist(s.slug, true);
  }

  getTickers(name) {
    const s = this.screens.get(String(name).toLowerCase());
    return s ? { ...s.tickers } : { urgent: '', info: '' };
  }

  /** Status aller (oder der erlaubten) Screens; dbIds = Set oder null für alle. */
  status(dbIds = null) {
    return [...this.screens.values()]
      .filter((s) => !dbIds || dbIds.has(s.dbId))
      .map((s) => ({
        id: s.id,
        dbId: s.dbId,
        slug: s.slug,
        title: s.title,
        settings: s.settings,
        ownSettings: s.ownSettings,
        settingsProblems: s.settingsProblems,
        tickers: s.tickers,
        tickerRaw: s.tickerRaw,
        version: s.playlist ? s.playlist.version : null,
        items: s.playlist ? s.playlist.items.length : 0,
        entries: s.entries,
      }));
  }

  info() {
    return { lastSync: this.lastSync, screens: this.screens.size, mediaDir: this.mediaDir };
  }
}

function safeJson(t) {
  try {
    const v = JSON.parse(t || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

module.exports = { Library, cleanSettings };
