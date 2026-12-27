'use strict';
/**
 * JSON-API für das Backend (/admin/).
 *
 * Rollen:
 *   admin   – alles: Screens anlegen/ändern/löschen, Benutzer, Zuweisungen, AD-Einstellungen
 *   editor  – nur zugewiesene Screens: Dateien hochladen/löschen, Dauer/Darstellung/Ton/aktiv,
 *             Reihenfolge, Lauftexte, Player dieser Screens sehen und neu laden
 *
 * Öffentlich (für die Player) sind nur Playlist und Lauftexte.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const { requireUser, requireAdmin, hashPassword, verifyPassword, checkPasswordRules, adAuthenticate } = require('./auth');
const { getSettings, setSetting, SETTING_DEFAULTS } = require('./db');
const { userError } = require('./store');

function createApi(ctx) {
  const { cfg, db, auth, store, library, processor, players, tools, startedAt } = ctx;
  const api = express.Router();
  const log = ctx.log;
  const changed = () => library.sync();

  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  api.use(express.json({ limit: '100kb' }));

  const id = (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw userError('Ungültige ID', 404);
    return n;
  };
  const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res, next)).catch(next);

  /** Screen laden und Berechtigung prüfen. */
  function screenFor(req) {
    const s = store.screen(id(req.params.id));
    if (!s) throw userError('Screen nicht gefunden', 404);
    if (!store.canEdit(req.user, s.id)) throw userError('Keine Berechtigung für diesen Screen', 403);
    return s;
  }

  function mediaFor(req) {
    const m = store.media(id(req.params.id));
    if (!m) throw userError('Datei nicht gefunden', 404);
    if (!store.canEdit(req.user, m.screen_id)) throw userError('Keine Berechtigung für diesen Screen', 403);
    return m;
  }

  const who = (req) => (req.user ? req.user.username : '?');

  // ---------------------------------------------------------- Player (öffentlich)

  api.get('/screens/:screen/playlist', (req, res) => res.json(library.getPlaylist(req.params.screen)));
  api.get('/screens/:screen/tickers', (req, res) => res.json(library.getTickers(req.params.screen)));

  // ---------------------------------------------------------- Anmeldung

  api.post('/login', wrap(async (req, res) => {
    const { username, password } = req.body || {};
    const r = await auth.login(username, password, req.ip);
    if (!r.ok) return res.status(r.status).json({ error: r.error });
    auth.setCookie(req, res, r.token);
    res.json({ user: r.user });
  }));

  api.post('/logout', (req, res) => {
    auth.logout(req.sessionToken);
    auth.clearCookie(req, res);
    res.json({ ok: true });
  });

  api.get('/me', requireUser, (req, res) => res.json({ user: req.user }));

  api.post('/me/password', requireUser, (req, res) => {
    if (req.user.authSource !== 'local') throw userError('Das Passwort von AD-Konten wird im AD geändert');
    const { current, next } = req.body || {};
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!verifyPassword(current, u.password_hash)) throw userError('Aktuelles Passwort ist falsch', 403);
    const err = checkPasswordRules(next);
    if (err) throw userError(err);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(next), req.user.id);
    auth.dropSessions(req.user.id, req.sessionToken);
    ctx.onPasswordChanged(req.user.id);
    log.info(`${who(req)}: eigenes Passwort geändert`);
    res.json({ ok: true });
  });

  // ---------------------------------------------------------- Übersicht / Status

  api.get('/overview', requireUser, wrap(async (req, res) => {
    const admin = req.user.role === 'admin';
    const allowed = store.allowedScreens(req.user);
    const all = players.list();
    const screens = library.status(allowed).map((s) => ({
      ...s,
      players: all.filter((p) => p.screenId === s.id),
      editors: admin ? store.editorsOf(s.dbId).map((u) => u.display_name || u.username) : undefined,
    }));
    const known = new Set(library.status().map((s) => s.id));
    const out = {
      me: req.user,
      now: Date.now(),
      defaults: cfg.defaults,
      upload: { maxFileMb: cfg.upload.maxFileMb },
      queue: processor.stats(),
      screens,
    };
    if (admin) {
      out.server = { startedAt, node: process.version, build: ctx.build, configFiles: cfg.loadedFiles.map((f) => path.relative(cfg.root, f)), dataDir: cfg.paths.data };
      out.tools = tools();
      out.disk = await diskInfo(cfg.paths.data);
      out.unknownPlayers = all.filter((p) => !known.has(p.screenId));
      out.firstAdmin = ctx.firstAdminPending();
    }
    res.json(out);
  }));

  // ---------------------------------------------------------- Screens (Admin)

  api.post('/screens', requireAdmin, async (req, res) => {
    const { slug, title } = req.body || {};
    const newId = store.createScreen({ slug: String(slug || '').trim(), title });
    log.info(`${who(req)}: Screen ${slug} angelegt`);
    await changed();
    res.status(201).json({ id: newId });
  });

  api.patch('/screens/:id', requireAdmin, async (req, res) => {
    const s = screenFor(req);
    const { slug, title, settings } = req.body || {};
    store.updateScreen(s.id, { slug: slug === undefined ? undefined : String(slug).trim(), title, settings });
    log.info(`${who(req)}: Screen ${s.slug} geändert`);
    await changed();
    res.json({ ok: true });
  });

  api.delete('/screens/:id', requireAdmin, wrap(async (req, res) => {
    const s = screenFor(req);
    await store.deleteScreen(s.id);
    log.info(`${who(req)}: Screen ${s.slug} gelöscht`);
    await changed();
    res.json({ ok: true });
  }));

  // ---------------------------------------------------------- Inhalte (Redakteur)

  api.put('/screens/:id/tickers', requireUser, async (req, res) => {
    const s = screenFor(req);
    store.setTickers(s.id, req.body || {});
    log.info(`${who(req)}: Lauftexte ${s.slug} geändert`);
    await changed();
    res.json({ ok: true });
  });

  api.put('/screens/:id/order', requireUser, async (req, res) => {
    const s = screenFor(req);
    store.reorder(s.id, (req.body || {}).ids);
    await changed();
    res.json({ ok: true });
  });

  const uploadTmp = path.join(cfg.paths.data, 'tmp', 'uploads');
  fs.mkdirSync(uploadTmp, { recursive: true });
  for (const f of fs.readdirSync(uploadTmp)) fs.rmSync(path.join(uploadTmp, f), { force: true }); // Reste nach Absturz
  const upload = multer({
    storage: multer.diskStorage({
      destination: uploadTmp,
      filename: (req, file, cb) => cb(null, crypto.randomBytes(12).toString('hex')),
    }),
    limits: { fileSize: cfg.upload.maxFileMb * 1024 * 1024, files: 100, fields: 10, fieldSize: 1024 },
    defParamCharset: 'utf8', // Umlaute in Dateinamen
  }).array('files', 100);

  api.post('/screens/:id/media', requireUser, (req, res, next) => {
    let s;
    try {
      s = screenFor(req);
    } catch (e) {
      return next(e);
    }
    diskInfo(cfg.paths.data).then((d) => {
      const len = Number(req.get('content-length')) || 0;
      if (d && len && d.free - len < cfg.upload.minFreeMb * 1024 * 1024) {
        return next(userError(`Zu wenig Speicherplatz auf dem Server (frei: ${Math.round(d.free / 1e9)} GB)`, 507));
      }
      upload(req, res, async (err) => {
        const files = req.files || [];
        const cleanup = () => Promise.all(files.map((f) => fsp.rm(f.path, { force: true })));
        if (err) {
          await cleanup();
          const msg = err.code === 'LIMIT_FILE_SIZE' ? `Datei ist zu groß (max. ${cfg.upload.maxFileMb} MB)` : `Hochladen fehlgeschlagen: ${err.message}`;
          return next(userError(msg, err.code === 'LIMIT_FILE_SIZE' ? 413 : 400));
        }
        const added = [];
        const errors = [];
        for (const f of files) {
          try {
            added.push(await store.addMedia(s.id, f.path, f.originalname, { user: req.user.displayName || req.user.username, move: true }));
            log.info(`${who(req)}: ${s.slug}/${f.originalname} hochgeladen (${Math.round(f.size / 1024)} kB)`);
          } catch (e) {
            await fsp.rm(f.path, { force: true });
            errors.push(e.message);
          }
        }
        if (added.length) await changed();
        res.status(added.length || !errors.length ? 200 : 400).json({ added, errors });
      });
    }).catch(next);
  });

  /** Webseiten-Link ohne .url-Datei anlegen – intern wird daraus eine .url-Datei. */
  api.post('/screens/:id/links', requireUser, async (req, res) => {
    const s = screenFor(req);
    const body = req.body || {};
    const url = String(body.url || '').trim();
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw userError('Bitte eine vollständige Adresse angeben (http:// oder https://)');
    }
    if (!/^https?:$/.test(parsed.protocol) || /[\r\n]/.test(url) || url.length > 2000) {
      throw userError('Nur http:// oder https:// Adressen sind möglich');
    }
    const title = String(body.title || '').replace(/[\\/:*?"<>|\u0000-\u001f\u007f[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 150)
      || parsed.hostname;
    const tmp = path.join(uploadTmp, crypto.randomBytes(12).toString('hex'));
    await fsp.writeFile(tmp, `[InternetShortcut]\r\nURL=${parsed.href}\r\n`);
    let m;
    try {
      m = await store.addMedia(s.id, tmp, `${title}.url`, { user: req.user.displayName || req.user.username, move: true });
    } catch (e) {
      await fsp.rm(tmp, { force: true });
      throw e;
    }
    log.info(`${who(req)}: ${s.slug}: Link ${parsed.href} hinzugefügt`);
    await changed();
    res.json({ added: [m] });
  });

  api.patch('/media/:id', requireUser, async (req, res) => {
    const m = mediaFor(req);
    store.updateMedia(m.id, req.body || {});
    await changed();
    res.json({ ok: true });
  });

  api.delete('/media/:id', requireUser, wrap(async (req, res) => {
    const m = mediaFor(req);
    await store.deleteMedia(m.id);
    log.info(`${who(req)}: Datei ${m.original_name} gelöscht (Screen ${m.screen_id})`);
    await changed();
    res.json({ ok: true });
  }));

  api.get('/media/:id/download', requireUser, (req, res, next) => {
    const m = mediaFor(req);
    res.set('Content-Security-Policy', 'sandbox');
    res.download(store.mediaFile(m), m.original_name, (err) => {
      if (err && !res.headersSent) next(userError('Datei nicht gefunden', 404));
    });
  });

  // ---------------------------------------------------------- Neu laden / Player

  api.post('/screens/:id/reload', requireUser, (req, res) => {
    const s = screenFor(req);
    ctx.io.to(`screen:${s.slug.toLowerCase()}`).emit('reload');
    res.json({ ok: true });
  });

  /** Player gehört zu einem Screen, den der Benutzer bearbeiten darf? (unbekannte Screens: nur Admin) */
  function playerFor(req) {
    const p = players.list().find((x) => x.id === req.params.pid);
    if (!p) throw userError('Player nicht gefunden', 404);
    if (req.user.role === 'admin') return p;
    const s = library.status(store.allowedScreens(req.user)).find((x) => x.id === p.screenId);
    if (!s) throw userError('Keine Berechtigung für diesen Player', 403);
    return p;
  }

  api.post('/players/:pid/reload', requireUser, (req, res) => {
    const p = playerFor(req);
    const sids = players.socketsOf(p.id);
    for (const sid of sids) ctx.io.to(sid).emit('reload');
    res.status(sids.length ? 200 : 404).json({ ok: sids.length > 0 });
  });

  api.post('/players/:pid/forget', requireUser, (req, res) => {
    const p = playerFor(req);
    const ok = players.forget(p.id);
    res.status(ok ? 200 : 409).json({ ok });
  });

  api.post('/reload', requireAdmin, (req, res) => {
    ctx.io.emit('reload');
    res.json({ ok: true });
  });

  // ---------------------------------------------------------- Benutzer (Admin)

  const userRow = (u) => ({
    id: u.id,
    username: u.username,
    displayName: u.display_name,
    authSource: u.auth_source,
    role: u.role,
    active: !!u.active,
    createdAt: u.created_at,
    lastLogin: u.last_login,
    screens: db.prepare('SELECT screen_id FROM screen_editors WHERE user_id = ?').all(u.id).map((r) => r.screen_id),
  });

  api.get('/users', requireAdmin, (req, res) => {
    res.json({
      users: db.prepare('SELECT * FROM users ORDER BY username COLLATE NOCASE').all().map(userRow),
      screens: store.screens().map((s) => ({ id: s.id, slug: s.slug, title: s.title })),
      adEnabled: getSettings(db, 'ldap_').ldap_enabled === '1',
    });
  });

  function setScreens(userId, screens) {
    if (!Array.isArray(screens)) return;
    const valid = new Set(store.screens().map((s) => s.id));
    db.prepare('DELETE FROM screen_editors WHERE user_id = ?').run(userId);
    const ins = db.prepare('INSERT OR IGNORE INTO screen_editors (screen_id, user_id) VALUES (?, ?)');
    for (const sid of screens.map(Number)) if (valid.has(sid)) ins.run(sid, userId);
  }

  function activeAdmins(exceptId) {
    return db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?").get(exceptId).n;
  }

  api.post('/users', requireAdmin, (req, res) => {
    const b = req.body || {};
    const username = String(b.username || '').trim();
    const source = b.authSource === 'ad' ? 'ad' : 'local';
    if (!/^[\p{L}\p{N}._@-]{2,100}$/u.test(username)) throw userError('Benutzername: 2–100 Zeichen, Buchstaben, Ziffern, . _ @ -');
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) throw userError(`Benutzer "${username}" gibt es schon`);
    const role = b.role === 'admin' ? 'admin' : 'editor';
    let hash = '';
    if (source === 'local') {
      const err = checkPasswordRules(b.password);
      if (err) throw userError(err);
      hash = hashPassword(b.password);
    }
    const r = db.prepare('INSERT INTO users (username, display_name, auth_source, password_hash, role) VALUES (?, ?, ?, ?, ?)')
      .run(username, String(b.displayName || username).trim().slice(0, 100), source, hash, role);
    const newId = Number(r.lastInsertRowid);
    setScreens(newId, b.screens);
    log.info(`${who(req)}: Benutzer ${username} angelegt (${source}, ${role})`);
    res.status(201).json({ id: newId });
  });

  api.patch('/users/:id', requireAdmin, (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id(req.params.id));
    if (!u) throw userError('Benutzer nicht gefunden', 404);
    const b = req.body || {};
    const self = u.id === req.user.id;
    if (b.displayName !== undefined) db.prepare('UPDATE users SET display_name = ? WHERE id = ?').run(String(b.displayName).trim().slice(0, 100), u.id);
    if (b.role !== undefined && b.role !== u.role) {
      if (u.auth_source === 'ad') throw userError('Die Rolle von AD-Konten ergibt sich aus der AD-Gruppe');
      if (!['admin', 'editor'].includes(b.role)) throw userError('Ungültige Rolle');
      if (u.role === 'admin' && !activeAdmins(u.id)) throw userError('Der letzte aktive Admin kann nicht herabgestuft werden');
      if (self) throw userError('Die eigene Rolle kann nicht geändert werden');
      db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role, u.id);
    }
    if (b.active !== undefined && !!b.active !== !!u.active) {
      if (self) throw userError('Das eigene Konto kann nicht gesperrt werden');
      if (!b.active && u.role === 'admin' && !activeAdmins(u.id)) throw userError('Der letzte aktive Admin kann nicht gesperrt werden');
      db.prepare('UPDATE users SET active = ? WHERE id = ?').run(b.active ? 1 : 0, u.id);
      if (!b.active) auth.dropSessions(u.id);
    }
    if (b.password) {
      if (u.auth_source !== 'local') throw userError('AD-Konten haben kein lokales Passwort');
      const err = checkPasswordRules(b.password);
      if (err) throw userError(err);
      db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(b.password), u.id);
      auth.dropSessions(u.id, self ? req.sessionToken : null);
      ctx.onPasswordChanged(u.id);
    }
    setScreens(u.id, b.screens);
    log.info(`${who(req)}: Benutzer ${u.username} geändert`);
    res.json({ ok: true });
  });

  api.delete('/users/:id', requireAdmin, (req, res) => {
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(id(req.params.id));
    if (!u) throw userError('Benutzer nicht gefunden', 404);
    if (u.id === req.user.id) throw userError('Das eigene Konto kann nicht gelöscht werden');
    if (u.role === 'admin' && !activeAdmins(u.id)) throw userError('Der letzte aktive Admin kann nicht gelöscht werden');
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    log.info(`${who(req)}: Benutzer ${u.username} gelöscht`);
    res.json({ ok: true });
  });

  // ---------------------------------------------------------- AD-Einstellungen (Admin)

  api.get('/settings/ldap', requireAdmin, (req, res) => res.json(getSettings(db, 'ldap_')));

  api.put('/settings/ldap', requireAdmin, (req, res) => {
    const b = req.body || {};
    for (const k of Object.keys(SETTING_DEFAULTS)) {
      if (!k.startsWith('ldap_') || b[k] === undefined) continue;
      const v = String(b[k]).trim().slice(0, 500);
      if (k === 'ldap_url' && v && !/^ldaps?:\/\/[^\s/]+(:\d+)?\/?$/i.test(v)) throw userError('Server-Adresse muss mit ldap:// oder ldaps:// beginnen');
      setSetting(db, k, v);
    }
    log.info(`${who(req)}: AD-Einstellungen geändert`);
    res.json({ ok: true });
  });

  api.post('/settings/ldap/test', requireAdmin, wrap(async (req, res) => {
    const { username, password, settings } = req.body || {};
    const s = { ...getSettings(db, 'ldap_'), ...(settings || {}) };
    const r = await adAuthenticate(String(username || ''), String(password || ''), s, log);
    res.json({
      ok: r.ok,
      error: r.error || null,
      role: r.role || null,
      displayName: r.displayName || null,
      groups: (r.groups || []).map((g) => (/^cn=([^,]+)/i.exec(g) || [null, g])[1]),
    });
  }));

  // ---------------------------------------------------------- Fehler

  // eslint-disable-next-line no-unused-vars
  api.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Anfrage zu groß' });
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Ungültiges JSON' });
    if (err.expose) return res.status(err.status || 400).json({ error: err.message });
    log.error(`API ${req.method} ${req.originalUrl}: ${err.stack || err.message}`);
    res.status(500).json({ error: 'Interner Fehler' });
  });

  api.use((req, res) => res.status(404).json({ error: 'Nicht gefunden' }));
  return api;
}

async function diskInfo(dir) {
  try {
    const s = await fsp.statfs(dir);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

module.exports = { createApi };
