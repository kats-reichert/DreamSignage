'use strict';
/**
 * Anmeldung und Sitzungen.
 *
 *  - Lokale Konten: Passwort mit scrypt (Node-eigen, kein natives Modul).
 *  - AD-Konten: Bind gegen den Domänencontroller (ldapts). Die Rolle ergibt sich
 *    bei JEDER Anmeldung aus der Gruppenmitgliedschaft:
 *        ldap_admin_group  -> Admin
 *        ldap_editor_group -> Redakteur
 *        keine von beiden  -> Anmeldung abgelehnt
 *    Unbekannte AD-Benutzer werden beim ersten Login automatisch angelegt;
 *    welche Screens ein Redakteur bearbeiten darf, legt ein Admin im Backend fest.
 *  - Sitzung: zufälliges Token im Cookie (HttpOnly, SameSite=Strict); in der DB
 *    steht nur sein SHA-256-Hash.
 *  - Änderungen (POST/PUT/PATCH/DELETE) brauchen den Header "X-DS: 1". Den kann
 *    eine fremde Seite nicht setzen -> Schutz gegen CSRF.
 */
const crypto = require('crypto');
const { Client } = require('ldapts');
const { getSettings } = require('./db');

const COOKIE = 'ds_session';
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };

// ------------------------------------------------------------ Passwörter

function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(pw, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const got = crypto.scryptSync(String(pw), Buffer.from(saltB64, 'base64'), expected.length, { N: Number(N), r: Number(r), p: Number(p) });
  return crypto.timingSafeEqual(got, expected);
}

/** Gleiche Rechenzeit auch bei unbekanntem Benutzer (verrät nicht, ob es ihn gibt). */
const DUMMY_HASH = hashPassword(crypto.randomBytes(8).toString('hex'));

function randomPassword(len = 16) {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(len), (b) => abc[b % abc.length]).join('');
}

function checkPasswordRules(pw) {
  if (typeof pw !== 'string' || pw.length < 10) return 'Passwort muss mindestens 10 Zeichen lang sein';
  if (pw.length > 200) return 'Passwort ist zu lang';
  return null;
}

// ------------------------------------------------------------ AD / LDAP

function ldapEscape(v) {
  return String(v).replace(/[\\*()\x00]/g, (c) => '\\' + c.charCodeAt(0).toString(16).padStart(2, '0'));
}

/** Gruppe als CN ("GRP-Signage-Admins") oder vollständiger DN. */
function inGroup(groupDNs, target) {
  const t = String(target || '').trim().toLowerCase();
  if (!t) return false;
  return groupDNs.some((dn) => {
    const d = String(dn).toLowerCase();
    if (d === t) return true;
    const m = /^cn=([^,]+)/.exec(d);
    return !!m && m[1] === t;
  });
}

/**
 * Prüft Benutzer/Passwort am AD und liefert { ok, role, displayName, groups, error }.
 * role = 'admin' | 'editor' | null (in keiner der beiden Gruppen).
 */
async function adAuthenticate(username, password, s, log) {
  if (!s.ldap_url) return { ok: false, error: 'Keine AD-Server-Adresse eingestellt' };
  if (!username || !password) return { ok: false, error: 'Benutzername/Passwort fehlt' };
  const upn = s.ldap_bind_format === 'upn' && s.ldap_upn_suffix;
  const bindDN = upn ? `${username}@${s.ldap_upn_suffix}` : `${s.ldap_domain}\\${username}`;
  const client = new Client({
    url: s.ldap_url,
    connectTimeout: 8000,
    timeout: 8000,
    tlsOptions: s.ldap_tls_reject === '0' ? { rejectUnauthorized: false } : undefined,
  });
  try {
    await client.bind(bindDN, password);
  } catch (e) {
    try { await client.unbind(); } catch { /* egal */ }
    const msg = /data 52e|invalid credentials/i.test(e.message) ? 'Benutzername oder Passwort falsch' : e.message;
    log.warn(`AD-Bind ${bindDN} fehlgeschlagen: ${e.message}`);
    return { ok: false, error: msg };
  }

  let groups = [];
  let displayName = null;
  try {
    if (!s.ldap_base_dn) throw new Error('Kein Base-DN eingestellt – Gruppen können nicht geprüft werden');
    const filter = upn
      ? `(|(sAMAccountName=${ldapEscape(username)})(userPrincipalName=${ldapEscape(`${username}@${s.ldap_upn_suffix}`)}))`
      : `(sAMAccountName=${ldapEscape(username)})`;
    const { searchEntries } = await client.search(s.ldap_base_dn, { scope: 'sub', filter, attributes: ['memberOf', 'displayName'], sizeLimit: 2 });
    const entry = searchEntries[0];
    if (!entry) throw new Error('Benutzer im Verzeichnis nicht gefunden');
    const attr = (name) => entry[Object.keys(entry).find((k) => k.toLowerCase() === name.toLowerCase())];
    const raw = attr('memberOf');
    groups = (Array.isArray(raw) ? raw : raw ? [raw] : []).map(String);
    const dn = attr('displayName');
    if (dn) displayName = String(Array.isArray(dn) ? dn[0] : dn);
  } catch (e) {
    try { await client.unbind(); } catch { /* egal */ }
    log.warn(`AD-Suche für ${username}: ${e.message}`);
    return { ok: false, error: e.message };
  }
  try { await client.unbind(); } catch { /* egal */ }

  const role = inGroup(groups, s.ldap_admin_group) ? 'admin' : inGroup(groups, s.ldap_editor_group) ? 'editor' : null;
  return { ok: true, role, displayName, groups };
}

// ------------------------------------------------------------ Bremse bei Fehlversuchen

class Throttle {
  constructor(freeAttempts = 5) {
    this.free = freeAttempts;
    this.map = new Map(); // key -> { fails, until }
  }

  /** Sekunden bis zum nächsten erlaubten Versuch (0 = sofort). */
  wait(key) {
    const e = this.map.get(key);
    return e && e.until > Date.now() ? Math.ceil((e.until - Date.now()) / 1000) : 0;
  }

  fail(key) {
    const e = this.map.get(key) || { fails: 0, until: 0 };
    e.fails++;
    // nach den freien Versuchen: 30 s, 60 s, 120 s … max. 15 min
    if (e.fails >= this.free) e.until = Date.now() + Math.min(15 * 60, 30 * 2 ** (e.fails - this.free)) * 1000;
    e.last = Date.now();
    this.map.set(key, e);
    if (this.map.size > 5000) this.prune();
  }

  ok(key) {
    this.map.delete(key);
  }

  prune() {
    const old = Date.now() - 3600e3;
    for (const [k, e] of this.map) if (e.last < old && e.until < Date.now()) this.map.delete(k);
  }
}

// ------------------------------------------------------------ Auth-Dienst

class Auth {
  constructor(db, { sessionHours = 12 } = {}, log) {
    this.db = db;
    this.sessionMs = sessionHours * 3600e3;
    this.log = log;
    this.throttle = new Throttle(5);    // pro Benutzer + IP
    this.ipThrottle = new Throttle(25); // pro IP (mehrere Kollegen hinter einer NAT-Adresse)
    this.lastPrune = 0;
  }

  /** Erster Start: lokales Admin-Konto anlegen. */
  ensureAdmin(preset) {
    const n = this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;
    if (n > 0) return null;
    const username = (preset && preset.user) || 'admin';
    const password = (preset && preset.password) || randomPassword();
    const existing = this.db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (existing) {
      this.db.prepare("UPDATE users SET role = 'admin', active = 1, auth_source = 'local', password_hash = ? WHERE id = ?").run(hashPassword(password), existing.id);
    } else {
      this.db.prepare("INSERT INTO users (username, display_name, auth_source, password_hash, role) VALUES (?, 'Administrator', 'local', ?, 'admin')").run(username, hashPassword(password));
    }
    return { username, password, fromConfig: !!(preset && preset.password) };
  }

  async login(username, password, ip) {
    username = String(username || '').trim().slice(0, 100);
    password = String(password || '');
    const key = `${ip}|${username.toLowerCase()}`;
    const wait = Math.max(this.throttle.wait(key), this.ipThrottle.wait(ip));
    if (wait) return { ok: false, status: 429, error: `Zu viele Fehlversuche – bitte ${wait} s warten` };
    const fail = (error, status = 401) => {
      this.throttle.fail(key);
      this.ipThrottle.fail(ip);
      this.log.warn(`Anmeldung fehlgeschlagen: "${username}" von ${ip} (${error})`);
      return { ok: false, status, error };
    };
    if (!username || !password) return fail('Benutzername und Passwort angeben', 400);

    const s = getSettings(this.db, 'ldap_');
    const adOn = s.ldap_enabled === '1';
    const find = (n) => this.db.prepare('SELECT * FROM users WHERE username = ?').get(n);
    let user = find(username);
    // "DOMÄNE\\name" oder "name@domäne" wie an Windows eingegeben -> "name" (nur AD, lokale Namen bleiben unverändert)
    if (adOn && !user) {
      const short = username.replace(/^[^\\@]+\\/, '').replace(/@[^@]+$/, '');
      if (short && short !== username) { username = short; user = find(username); }
    }

    if (user && user.auth_source === 'local') {
      if (!verifyPassword(password, user.password_hash) || !user.active) return fail('Benutzername oder Passwort falsch');
    } else if (!user && !adOn) {
      verifyPassword(password, DUMMY_HASH);
      return fail('Benutzername oder Passwort falsch');
    } else {
      // AD-Konto (bekannt oder neu)
      if (!adOn) return fail('AD-Anmeldung ist deaktiviert');
      if (user && !user.active) return fail('Konto ist gesperrt', 403);
      const r = await adAuthenticate(username, password, s, this.log);
      if (!r.ok) return fail(r.error === 'Benutzername oder Passwort falsch' ? r.error : `AD: ${r.error}`);
      if (!r.role) return fail('Dein Konto ist in keiner der Signage-Gruppen (Admin/Redakteur)', 403);
      if (user) {
        if (user.role !== r.role) this.log.info(`Rolle von ${user.username} laut AD geändert: ${user.role} → ${r.role}`);
        this.db.prepare('UPDATE users SET role = ?, display_name = COALESCE(?, display_name) WHERE id = ?').run(r.role, r.displayName, user.id);
      } else {
        const res = this.db.prepare("INSERT INTO users (username, display_name, auth_source, role) VALUES (?, ?, 'ad', ?)").run(username, r.displayName || username, r.role);
        this.log.info(`AD-Benutzer ${username} angelegt (${r.role})`);
        user = { id: Number(res.lastInsertRowid) };
      }
      user = this.db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    }

    this.throttle.ok(key);
    const token = crypto.randomBytes(32).toString('base64url');
    const now = Date.now();
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at, ip) VALUES (?, ?, ?, ?, ?)').run(sha256(token), user.id, now, now + this.sessionMs, String(ip).slice(0, 60));
    this.db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(user.id);
    this.log.info(`Anmeldung: ${user.username} (${user.role}, ${user.auth_source}) von ${ip}`);
    return { ok: true, token, user: publicUser(user) };
  }

  logout(token) {
    if (token) this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  /** Alle Sitzungen eines Benutzers beenden (Passwort geändert, gesperrt, gelöscht). */
  dropSessions(userId, exceptToken) {
    if (exceptToken) this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, sha256(exceptToken));
    else this.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  /** Sitzung prüfen und gleitend verlängern. */
  resolve(token) {
    if (!token) return null;
    const now = Date.now();
    if (now - this.lastPrune > 3600e3) {
      this.lastPrune = now;
      this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now);
    }
    const h = sha256(token);
    const row = this.db.prepare(`SELECT s.expires_at, u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1`).get(h, now);
    if (!row) return null;
    if (row.expires_at - now < this.sessionMs - 5 * 60e3) {
      this.db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(now + this.sessionMs, h);
    }
    return publicUser(row);
  }

  // ---------------------------------------------------------- Middleware

  cookieOf(req) {
    const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`).exec(req.headers.cookie || '');
    return m ? decodeURIComponent(m[1]) : null;
  }

  // "secure", sobald die Anmeldung per HTTPS kam (hinter nginx: X-Forwarded-Proto, trustProxy nötig)
  setCookie(req, res, token) {
    res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: this.sessionMs });
  }

  clearCookie(req, res) {
    res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/' });
  }

  /** Hängt req.user an (oder null). Prüft bei Änderungen den CSRF-Header. */
  middleware() {
    return (req, res, next) => {
      req.sessionToken = this.cookieOf(req);
      req.user = this.resolve(req.sessionToken);
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('X-DS') !== '1') {
        return res.status(403).json({ error: 'Anfrage abgelehnt (X-DS-Header fehlt)' });
      }
      next();
    };
  }
}

function sha256(s) {
  return crypto.createHash('sha256').update(s).digest('hex');
}

function publicUser(u) {
  return { id: u.id, username: u.username, displayName: u.display_name || u.username, role: u.role, authSource: u.auth_source };
}

function requireUser(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Nicht angemeldet' });
  next();
}

function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Nicht angemeldet' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Nur für Administratoren' });
  next();
}

module.exports = { Auth, hashPassword, verifyPassword, checkPasswordRules, adAuthenticate, requireUser, requireAdmin };
