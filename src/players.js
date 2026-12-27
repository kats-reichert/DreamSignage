'use strict';
/**
 * Register der verbundenen Player (Kiosk-Browser). Nur im Speicher – nach
 * einem Server-Neustart melden sich die Player einfach neu an.
 * Getrennte Player bleiben keepOfflineDays als "offline" sichtbar.
 */
const dns = require('dns').promises;

const ERROR_TTL_MS = 24 * 3600e3;
const DNS_TTL_MS = 3600e3;
const DNS_TIMEOUT_MS = 3000;

function clientIp(socket, trustProxy) {
  const xf = socket.handshake.headers['x-forwarded-for'];
  const ip = (trustProxy && xf ? String(xf).split(',')[0].trim() : socket.handshake.address) || '';
  return ip.replace(/^::ffff:/, '');
}

function str(v, max = 200) {
  return v === undefined || v === null ? null : String(v).slice(0, max);
}

class Players {
  constructor({ trustProxy = false, keepOfflineDays = 7 } = {}) {
    this.trustProxy = !!trustProxy;
    this.keepOfflineMs = Math.max(0, Number(keepOfflineDays) || 0) * 86400e3;
    this.map = new Map();
    this.dnsCache = new Map(); // ip -> { name, at }
  }

  /** Hostname per Reverse-DNS (PTR), mit Cache und Zeitlimit. Fehlt der Eintrag: null. */
  async resolveHost(ip) {
    const hit = this.dnsCache.get(ip);
    if (hit && Date.now() - hit.at < DNS_TTL_MS) return hit.name;
    let name = null;
    if (ip) {
      try {
        const names = await Promise.race([
          dns.reverse(ip),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), DNS_TIMEOUT_MS)),
        ]);
        name = names && names[0] ? names[0].replace(/\.$/, '') : null;
      } catch {
        name = null;
      }
    }
    this.dnsCache.set(ip, { name, at: Date.now() });
    return name;
  }

  /**
   * Schlüssel = Geräte-ID + Tab-ID + Screen (vom Player mitgeschickt). So
   * werden auch mehrere Player hinter derselben IP (ein PC mit zwei Monitoren,
   * NAT, Tests auf localhost) getrennt geführt. Alte Player ohne Kennung
   * bekommen einen Eintrag pro Verbindung.
   */
  connect(socket, screen, preview, device, tab, name) {
    const ip = clientIp(socket, this.trustProxy);
    const screenId = screen.toLowerCase();
    const valid = (v) => typeof v === 'string' && /^[a-z0-9-]{4,40}$/i.test(v);
    const dev = valid(device) ? device : null;
    const tb = valid(tab) ? tab : null;
    const key = dev && tb ? `${dev}.${tb}.${screenId}${preview ? '.p' : ''}` : `s.${socket.id}`;
    let e = this.map.get(key);
    if (!e) {
      // Ein neuer Player ersetzt Offline-Einträge desselben Screens, die vom
      // selben Gerät oder derselben IP stammen (Kiosk-Neustart, auch wenn das
      // Browser-Profil dabei gelöscht wurde). Ein bloßes Neuladen behält den
      // Schlüssel und landet gar nicht hier.
      for (const [k, old] of this.map) {
        if (!old.online && old.screenId === screenId && old.preview === preview && ((dev && old.device === dev) || old.ip === ip)) {
          this.map.delete(k);
        }
      }
      e = { key, screen, screenId, ip, preview, device: dev, tab: tb, sockets: new Set(), errors: [], status: {} };
      this.map.set(key, e);
    }
    e.ip = ip;
    e.name = typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : null;
    this.resolveHost(ip).then((h) => { e.hostname = h; });
    e.sockets.add(socket.id);
    e.online = true;
    e.connectedAt = Date.now();
    e.lastSeen = Date.now();
    socket.data.playerKey = key;
    return e;
  }

  get(socket) {
    return this.map.get(socket.data.playerKey);
  }

  /** Offline-Eintrag manuell entfernen. Online-Player bleiben (sie würden sofort wiederkommen). */
  forget(key) {
    const e = this.map.get(key);
    if (!e || e.online) return false;
    this.map.delete(key);
    return true;
  }

  /** Socket-IDs eines Players (für gezieltes Neuladen). */
  socketsOf(key) {
    const e = this.map.get(key);
    return e ? [...e.sockets] : [];
  }

  status(socket, d) {
    const e = this.get(socket);
    if (!e || !d || typeof d !== 'object') return;
    const now = Date.now();
    e.lastSeen = now;
    const current = d.current && typeof d.current === 'object'
      ? { id: str(d.current.id, 60), name: str(d.current.name), type: str(d.current.type, 20) }
      : null;
    // Startzeit nach Server-Uhr (Kiosk-Uhren können abweichen); der Player
    // meldet jeden Wechsel sofort, daher ist das genau genug.
    const prevId = e.status && e.status.current ? e.status.current.id : null;
    const since = current && current.id === prevId && e.status.since ? e.status.since : current ? now : null;
    e.status = {
      version: str(d.version, 40),
      current,
      since,
      items: Number(d.items) || 0,
      resolution: str(d.resolution, 30),
      viewport: str(d.viewport, 30),
      uptime: Number(d.uptime) || 0,
      offlineCache: str(d.offlineCache, 80),
      userAgent: str(d.userAgent, 300),
    };
    // Fehler gilt als erledigt, sobald derselbe Inhalt danach erfolgreich läuft
    const cur = e.status.current;
    if (cur && e.status.since) {
      e.errors = e.errors.filter((err) => !(err.item === cur.name && err.at < e.status.since));
    }
  }

  error(socket, d) {
    const e = this.get(socket);
    if (!e || !d || typeof d !== 'object') return null;
    const err = { at: Date.now(), item: str(d.item && d.item.name), file: str(d.item && d.item.file), message: str(d.message, 300) };
    e.errors.unshift(err);
    e.errors.length = Math.min(e.errors.length, 10);
    return { player: e, err };
  }

  disconnect(socket) {
    const e = this.get(socket);
    if (!e) return;
    e.sockets.delete(socket.id);
    if (e.sockets.size === 0) {
      e.online = false;
      e.lastSeen = Date.now();
      if (e.preview) this.map.delete(e.key);
    }
  }

  list() {
    const now = Date.now();
    const out = [];
    for (const [k, e] of this.map) {
      if (!e.online && now - e.lastSeen > this.keepOfflineMs) {
        this.map.delete(k);
        continue;
      }
      e.errors = e.errors.filter((err) => now - err.at < ERROR_TTL_MS);
      out.push({
        id: e.key,
        name: e.name || null,
        hostname: e.hostname || null,
        device: e.device,
        tab: e.tab,
        screen: e.screen,
        screenId: e.screenId,
        ip: e.ip,
        preview: e.preview,
        online: e.online,
        connectedAt: e.connectedAt,
        lastSeen: e.lastSeen,
        status: e.status,
        errors: e.errors,
      });
    }
    return out;
  }
}

module.exports = { Players };
