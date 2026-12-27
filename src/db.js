'use strict';
/**
 * Datenbank (node:sqlite, eingebaut – keine nativen Module).
 *
 * Migrationen werden der Reihe nach genau einmal ausgeführt. Neue Anforderungen
 * (z.B. Zeitfenster pro Datei) = neue Migration unten anhängen, alte nie ändern.
 */
const fs = require('fs');
const path = require('path');

// node:sqlite gibt beim ersten Laden eine ExperimentalWarning aus – die ist hier bekannt.
const emitWarning = process.emitWarning;
process.emitWarning = (w, ...a) => (String(w).includes('SQLite') ? undefined : emitWarning.call(process, w, ...a));
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = emitWarning;

const MIGRATIONS = [
  ['001_grundschema', `
    CREATE TABLE users (
      id            INTEGER PRIMARY KEY,
      username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name  TEXT NOT NULL DEFAULT '',
      auth_source   TEXT NOT NULL DEFAULT 'local' CHECK (auth_source IN ('local','ad')),
      password_hash TEXT NOT NULL DEFAULT '',
      role          TEXT NOT NULL DEFAULT 'editor' CHECK (role IN ('admin','editor')),
      active        INTEGER NOT NULL DEFAULT 1,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      last_login    TEXT
    );

    CREATE TABLE screens (
      id            INTEGER PRIMARY KEY,
      slug          TEXT NOT NULL UNIQUE COLLATE NOCASE,
      title         TEXT NOT NULL DEFAULT '',
      settings      TEXT NOT NULL DEFAULT '{}',
      ticker_urgent TEXT NOT NULL DEFAULT '',
      ticker_info   TEXT NOT NULL DEFAULT '',
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE screen_editors (
      screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
      user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (screen_id, user_id)
    );

    CREATE TABLE media (
      id            INTEGER PRIMARY KEY,
      screen_id     INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
      original_name TEXT NOT NULL,
      stored_name   TEXT NOT NULL,
      ext           TEXT NOT NULL,
      kind          TEXT NOT NULL,
      size          INTEGER NOT NULL,
      mtime_ms      INTEGER NOT NULL,
      position      INTEGER NOT NULL DEFAULT 0,
      duration      REAL,
      fit           TEXT CHECK (fit IS NULL OR fit IN ('contain','cover')),
      audio         INTEGER NOT NULL DEFAULT 0,
      enabled       INTEGER NOT NULL DEFAULT 1,
      uploaded_by   TEXT NOT NULL DEFAULT '',
      uploaded_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX media_screen ON media(screen_id, position);

    CREATE TABLE settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ip         TEXT NOT NULL DEFAULT ''
    );
  `],
];

const SETTING_DEFAULTS = {
  ldap_enabled: '0',
  ldap_url: '',              // ldap://dc01.domain.local oder ldaps://…:636
  ldap_tls_reject: '1',      // Zertifikat prüfen
  ldap_bind_format: 'netbios', // netbios = DOMÄNE\name, upn = name@suffix
  ldap_domain: '',
  ldap_upn_suffix: '',
  ldap_base_dn: '',
  ldap_admin_group: '',      // CN oder vollständiger DN
  ldap_editor_group: '',
};

function open(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'ds.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec('CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
  const done = new Set(db.prepare('SELECT name FROM migrations').all().map((r) => r.name));
  const applied = [];
  for (const [name, sql] of MIGRATIONS) {
    if (done.has(name)) continue;
    tx(db, () => {
      db.exec(sql);
      db.prepare('INSERT INTO migrations (name) VALUES (?)').run(name);
    });
    applied.push(name);
  }
  const ins = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries(SETTING_DEFAULTS)) ins.run(k, v);
  return { db, applied };
}

/** Transaktion; bei Fehler alles zurück. */
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function getSettings(db, prefix = '') {
  const out = {};
  for (const r of db.prepare('SELECT key, value FROM settings WHERE key LIKE ?').all(prefix + '%')) out[r.key] = r.value;
  return out;
}

function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

module.exports = { open, tx, getSettings, setSetting, SETTING_DEFAULTS };
