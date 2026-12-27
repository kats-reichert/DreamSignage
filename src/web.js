'use strict';
/**
 * HTTP-Routen und Socket.IO.
 *
 *   /<screen>                     Player (Kiosk-URL), funktioniert auch für noch nicht angelegte Screens
 *   /<screen>?preview=1           Vorschau (wird nicht als Screen gezählt, kein Offline-Cache)
 *   /admin/                       Backend (Anmeldung, Inhalte, Status, Benutzer)
 *   /api/…                        siehe src/api.js
 *   /cache/<key>/<datei>          verarbeitete Medien (unveränderlich, lange cachebar)
 *   /healthz                      für Monitoring
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const { RESERVED } = require('./store');
const { createApi } = require('./api');

function playerBuildId(pubDir) {
  const h = crypto.createHash('sha1');
  const dir = path.join(pubDir, 'player');
  for (const f of fs.readdirSync(dir).sort()) h.update(f).update(fs.readFileSync(path.join(dir, f)));
  return h.digest('hex').slice(0, 12);
}

function createApp(ctx) {
  const { cfg, processor, auth } = ctx;
  const pub = path.join(cfg.root, 'public');
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', cfg.server.trustProxy);
  const noCache = (res) => res.set('Cache-Control', 'no-cache');

  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'SAMEORIGIN',
      'Referrer-Policy': 'no-referrer',
    });
    next();
  });

  app.use('/player', express.static(path.join(pub, 'player'), { setHeaders: noCache }));
  app.use('/vendor', express.static(path.join(pub, 'vendor'), { maxAge: '1d' }));
  app.use('/fonts', express.static(path.join(pub, 'fonts'), { maxAge: '30d' }));
  app.use('/img', express.static(path.join(pub, 'img'), { maxAge: '1d' }));
  app.get('/favicon.ico', (req, res) => res.sendFile(path.join(pub, 'img', 'DreamSignage-Logo-Light-Icon.ico')));
  app.get('/sw.js', (req, res) => {
    res.set({ 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' });
    res.sendFile(path.join(pub, 'player', 'sw.js'));
  });
  // Backend: Seite selbst ist öffentlich (zeigt Anmeldung), alle Daten kommen über /api mit Sitzung
  app.use('/admin', express.static(path.join(pub, 'admin'), {
    setHeaders: (res) => res.set({
      'Cache-Control': 'no-cache',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
    }),
  }));

  // Verarbeitete Medien. URL enthält den Inhalts-Hash -> unveränderlich.
  app.get('/cache/:key/:file', (req, res) => {
    const { key, file } = req.params;
    if (!/^[a-f0-9]{40}$/.test(key) || !/^[\w.-]+$/.test(file) || file === 'meta.json') return res.status(404).end();
    // Hochgeladene Inhalte können fremder Code sein (HTML, SVG): eigene, isolierte
    // Herkunft, damit sie nicht das Backend/die API im Namen eines angemeldeten Benutzers aufrufen können.
    // Für Bilder/Videos in <img>/<video> hat der Header keine Wirkung.
    const headers = { 'Content-Security-Policy': 'sandbox allow-scripts allow-forms allow-popups' };
    if (file.endsWith('.svgz')) Object.assign(headers, { 'Content-Type': 'image/svg+xml', 'Content-Encoding': 'gzip' });
    res.sendFile(path.join(processor.itemsDir, key, file), { maxAge: '365d', immutable: true, headers }, (err) => {
      if (err && !res.headersSent) res.status(err.statusCode || 404).end();
    });
  });

  app.use('/api', auth.middleware(), createApi(ctx));

  app.get('/healthz', (req, res) => {
    let ok = true;
    try {
      ctx.db.prepare('SELECT 1').get();
    } catch {
      ok = false;
    }
    res.status(ok ? 200 : 503).json({ ok, uptime: Math.round((Date.now() - ctx.startedAt) / 1000), screens: ctx.library.info().screens });
  });

  app.get('/', (req, res) => res.redirect('/admin/'));

  // Jeder andere einstufige Pfad ist ein Screen. Der Player läuft auch, wenn
  // der Screen (noch) nicht angelegt ist, und startet automatisch, sobald es ihn gibt.
  app.get('/:screen', (req, res, next) => {
    if (RESERVED.has(req.params.screen.toLowerCase())) return next();
    res.set({ 'Cache-Control': 'no-cache', 'X-DS-Player': '1' });
    res.sendFile(path.join(pub, 'player', 'index.html'));
  });

  app.use((req, res) => res.status(404).type('text').send('Nicht gefunden'));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    ctx.log.error(`HTTP ${req.method} ${req.url}: ${err.message}`);
    if (!res.headersSent) res.status(500).type('text').send('Interner Fehler');
  });

  return app;
}

function attachSockets(io, ctx) {
  const { library, players, log } = ctx;

  io.on('connection', (socket) => {
    const q = socket.handshake.query || {};
    const screen = String(q.screen || '').trim().slice(0, 100);
    if (!screen) {
      socket.disconnect(true);
      return;
    }
    const preview = q.preview === '1';
    const id = screen.toLowerCase();
    socket.join(`screen:${id}`);
    const p = players.connect(socket, screen, preview, q.device, q.tab, q.name);
    const who = `${p.name ? p.name + ', ' : ''}${p.ip}${p.device ? ', Gerät ' + p.device.slice(0, 4) : ''}`;
    if (!preview) log.info(`Player verbunden: ${screen} (${who})`);

    socket.emit('hello', { build: ctx.build });
    socket.emit('playlist', library.getPlaylist(screen));
    socket.emit('tickers', library.getTickers(screen));

    socket.on('status', (d) => players.status(socket, d));
    socket.on('itemError', (d) => {
      const r = players.error(socket, d);
      if (r && !preview) log.warn(`Player ${screen} (${who}): ${r.err.file || r.err.item}: ${r.err.message}`);
    });
    socket.on('disconnect', (reason) => {
      players.disconnect(socket);
      if (!preview) log.info(`Player getrennt: ${screen} (${who}, ${reason})`);
    });
  });

  library.on('playlist', (id, pl) => io.to(`screen:${id}`).emit('playlist', pl));
  library.on('tickers', (id, t) => io.to(`screen:${id}`).emit('tickers', t));
}

module.exports = { createApp, attachSockets, playerBuildId };
