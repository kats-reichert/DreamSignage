'use strict';
/**
 * Screens und Dateien in Datenbank + Ablage (data/media/<screen-id>/).
 *
 * Hochgeladene Dateien bekommen einen zufälligen Ablagenamen; der Originalname
 * steht nur in der Datenbank. Dadurch gibt es keine Probleme mit Umlauten,
 * Sonderzeichen oder doppelten Namen im Dateisystem.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { tx } = require('./db');
const { kindOf, parseName } = require('./filenames');
const { cleanSettings } = require('./library');

const RESERVED = new Set(['api', 'admin', 'player', 'vendor', 'fonts', 'img', 'cache', 'socket.io', 'sw.js', 'healthz', 'favicon.ico']);

/** URL-Name eines Screens: Buchstaben, Ziffern, - _ . (keine Leerzeichen, nicht mit . oder _ beginnend). */
function checkSlug(slug) {
  const s = String(slug || '').trim();
  if (!s) return 'Name für die Adresse fehlt';
  if (s.length > 60) return 'Adresse ist zu lang (max. 60 Zeichen)';
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(s)) return 'Adresse darf nur Buchstaben, Ziffern, "-", "_" und "." enthalten und muss mit Buchstabe/Ziffer beginnen';
  if (RESERVED.has(s.toLowerCase())) return `"${s}" ist reserviert`;
  return null;
}

/** Dateinamen säubern (Pfadanteile, Steuerzeichen) und auf 200 Zeichen kürzen. */
function cleanName(name) {
  let n = path.basename(String(name || '').replace(/\\/g, '/'));
  // eslint-disable-next-line no-control-regex
  n = n.replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (n.length > 200) {
    const ext = path.extname(n);
    n = n.slice(0, 200 - ext.length) + ext;
  }
  return n;
}

class Store {
  constructor(db, mediaDir, log) {
    this.db = db;
    this.mediaDir = mediaDir;
    this.log = log;
  }

  dirOf(screenId) {
    return path.join(this.mediaDir, String(screenId));
  }

  // ---------------------------------------------------------- Screens

  screens() {
    return this.db.prepare('SELECT * FROM screens ORDER BY slug COLLATE NOCASE').all();
  }

  screen(id) {
    return this.db.prepare('SELECT * FROM screens WHERE id = ?').get(id);
  }

  /** Screen-IDs, die ein Benutzer bearbeiten darf (Admin: alle). */
  allowedScreens(user) {
    if (!user) return new Set();
    if (user.role === 'admin') return new Set(this.db.prepare('SELECT id FROM screens').all().map((r) => r.id));
    return new Set(this.db.prepare('SELECT screen_id FROM screen_editors WHERE user_id = ?').all(user.id).map((r) => r.screen_id));
  }

  canEdit(user, screenId) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    return !!this.db.prepare('SELECT 1 FROM screen_editors WHERE user_id = ? AND screen_id = ?').get(user.id, screenId);
  }

  createScreen({ slug, title, settings }) {
    const err = checkSlug(slug);
    if (err) throw userError(err);
    if (this.db.prepare('SELECT 1 FROM screens WHERE slug = ?').get(slug)) throw userError(`Screen "${slug}" gibt es schon`);
    const r = this.db.prepare('INSERT INTO screens (slug, title, settings) VALUES (?, ?, ?)')
      .run(slug.trim(), String(title || '').trim().slice(0, 100), JSON.stringify(settings || {}));
    return Number(r.lastInsertRowid);
  }

  updateScreen(id, { slug, title, settings }) {
    const s = this.screen(id);
    if (!s) throw userError('Screen nicht gefunden', 404);
    if (slug !== undefined && slug !== s.slug) {
      const err = checkSlug(slug);
      if (err) throw userError(err);
      if (this.db.prepare('SELECT 1 FROM screens WHERE slug = ? AND id <> ?').get(slug, id)) throw userError(`Screen "${slug}" gibt es schon`);
      this.db.prepare('UPDATE screens SET slug = ? WHERE id = ?').run(slug.trim(), id);
    }
    if (title !== undefined) this.db.prepare('UPDATE screens SET title = ? WHERE id = ?').run(String(title).trim().slice(0, 100), id);
    if (settings !== undefined) {
      const { settings: clean, problems } = cleanSettings(settings);
      if (problems.length) throw userError(problems.join('; '));
      this.db.prepare('UPDATE screens SET settings = ? WHERE id = ?').run(JSON.stringify(clean), id);
    }
  }

  async deleteScreen(id) {
    this.db.prepare('DELETE FROM screens WHERE id = ?').run(id);
    await fsp.rm(this.dirOf(id), { recursive: true, force: true });
  }

  setTickers(id, { urgent, info }) {
    const clip = (t) => String(t || '').replace(/\r\n/g, '\n').slice(0, 5000);
    this.db.prepare('UPDATE screens SET ticker_urgent = ?, ticker_info = ? WHERE id = ?').run(clip(urgent), clip(info), id);
  }

  editorsOf(screenId) {
    return this.db.prepare(`SELECT u.id, u.username, u.display_name FROM screen_editors e JOIN users u ON u.id = e.user_id
      WHERE e.screen_id = ? ORDER BY u.display_name COLLATE NOCASE`).all(screenId);
  }

  // ---------------------------------------------------------- Dateien

  media(id) {
    return this.db.prepare('SELECT * FROM media WHERE id = ?').get(id);
  }

  /**
   * Datei in die Ablage übernehmen. move=true: verschieben (Upload aus data/tmp),
   * sonst kopieren. Optionen aus dem Dateinamen ([30s] usw.)
   * werden als Vorbelegung übernommen.
   */
  async addMedia(screenId, srcPath, originalName, { user = '', move = false, enabled = true } = {}) {
    const name = cleanName(originalName);
    const { kind, ext } = kindOf(name);
    if (!name || !kind) throw userError(`${name || 'Datei'}: Dateityp ${ext ? '.' + ext : '(ohne Endung)'} wird nicht unterstützt`);
    const stored = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
    const dir = this.dirOf(screenId);
    await fsp.mkdir(dir, { recursive: true });
    const dest = path.join(dir, stored);
    if (move) {
      try {
        await fsp.rename(srcPath, dest);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await fsp.copyFile(srcPath, dest);
        await fsp.rm(srcPath, { force: true });
      }
    } else {
      await fsp.copyFile(srcPath, dest);
    }
    const st = await fsp.stat(dest);
    if (st.size === 0) {
      await fsp.rm(dest, { force: true });
      throw userError(`${name}: Datei ist leer`);
    }
    const o = parseName(name).opts;
    const pos = (this.db.prepare('SELECT MAX(position) AS p FROM media WHERE screen_id = ?').get(screenId).p || 0) + 10;
    const r = this.db.prepare(`INSERT INTO media (screen_id, original_name, stored_name, ext, kind, size, mtime_ms, position, duration, fit, audio, enabled, uploaded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(screenId, name, stored, ext, kind, st.size, Math.round(st.mtimeMs), pos, o.duration || null, o.fit || null, o.audio ? 1 : 0, enabled ? 1 : 0, user);
    return Number(r.lastInsertRowid);
  }

  updateMedia(id, patch) {
    const m = this.media(id);
    if (!m) throw userError('Datei nicht gefunden', 404);
    const set = {};
    if ('duration' in patch) {
      const d = patch.duration === null || patch.duration === '' ? null : Number(patch.duration);
      if (d !== null && !(d >= 1 && d <= 86400)) throw userError('Dauer muss zwischen 1 und 86400 Sekunden liegen');
      set.duration = d;
    }
    if ('fit' in patch) {
      if (![null, 'contain', 'cover'].includes(patch.fit)) throw userError('Ungültige Darstellung');
      set.fit = patch.fit;
    }
    if ('audio' in patch) set.audio = patch.audio ? 1 : 0;
    if ('enabled' in patch) set.enabled = patch.enabled ? 1 : 0;
    const keys = Object.keys(set);
    if (!keys.length) return;
    this.db.prepare(`UPDATE media SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => set[k]), id);
  }

  /** Neue Reihenfolge: Liste aller Datei-IDs eines Screens. */
  reorder(screenId, ids) {
    const have = this.db.prepare('SELECT id FROM media WHERE screen_id = ?').all(screenId).map((r) => r.id);
    const want = (Array.isArray(ids) ? ids : []).map(Number);
    if (want.length !== have.length || !have.every((id) => want.includes(id))) throw userError('Reihenfolge passt nicht zum aktuellen Stand – bitte Seite neu laden', 409);
    const upd = this.db.prepare('UPDATE media SET position = ? WHERE id = ?');
    tx(this.db, () => want.forEach((id, i) => upd.run((i + 1) * 10, id)));
  }

  async deleteMedia(id) {
    const m = this.media(id);
    if (!m) return false;
    this.db.prepare('DELETE FROM media WHERE id = ?').run(id);
    await fsp.rm(path.join(this.dirOf(m.screen_id), m.stored_name), { force: true });
    return true;
  }

  /** Datei für den Download (Original). */
  mediaFile(m) {
    return path.join(this.dirOf(m.screen_id), m.stored_name);
  }
}

function userError(message, status = 400) {
  const e = new Error(message);
  e.status = status;
  e.expose = true;
  return e;
}

module.exports = { Store, userError, RESERVED };
