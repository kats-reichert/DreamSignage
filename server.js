'use strict';
/**
 * DreamSignageX – Server
 *
 * Start:  node server.js
 * Konfiguration: config/default.json, config/local.json (siehe README)
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const cfg = require('./src/config');
const logger = require('./src/log');
logger.init(cfg.paths.log, cfg.log);
const log = logger.tagged('server');

const { detectTools, signature } = require('./src/tools');
const { Processor } = require('./src/processor');
const { Library } = require('./src/library');
const { Players } = require('./src/players');
const { createApp, attachSockets, playerBuildId } = require('./src/web');
const db = require('./src/db');
const { Auth } = require('./src/auth');
const { Store } = require('./src/store');
const { killAll } = require('./src/util');

process.on('unhandledRejection', (e) => log.error(`Unbehandelter Fehler: ${e && e.stack ? e.stack : e}`));
process.on('uncaughtException', (e) => {
  log.error(`Absturz: ${e && e.stack ? e.stack : e}`);
  killAll();
  process.exit(1); // systemd startet neu
});

async function main() {
  log.info(`Starte DreamSignageX (Node ${process.version})`);
  log.info(`Konfiguration: ${cfg.loadedFiles.map((f) => path.relative(cfg.root, f)).join(', ') || 'nur Standardwerte'}`);
  log.info(`Daten: ${cfg.paths.data}`);
  log.info(`Cache: ${cfg.paths.cache}`);

  const { db: database, applied } = db.open(cfg.paths.data);
  for (const m of applied) log.info(`Datenbank-Migration ausgeführt: ${m}`);
  const mediaDir = path.join(cfg.paths.data, 'media');
  const store = new Store(database, mediaDir, logger.tagged('ablage'));
  const auth = new Auth(database, { sessionHours: cfg.auth.sessionHours }, logger.tagged('anmeldung'));

  // Erster Start: Admin-Konto anlegen
  const firstAdminFile = path.join(cfg.paths.data, 'ERSTES-ADMIN-PASSWORT.txt');
  const created = auth.ensureAdmin(cfg.admin);
  let firstAdminId = null;
  if (created) {
    firstAdminId = database.prepare('SELECT id FROM users WHERE username = ?').get(created.username).id;
    if (created.fromConfig) {
      log.info(`Admin-Konto "${created.username}" mit Passwort aus der Konfiguration angelegt`);
    } else {
      fs.writeFileSync(firstAdminFile, `Benutzer: ${created.username}\nPasswort: ${created.password}\n\nBitte nach der ersten Anmeldung unter "Mein Konto" ändern – diese Datei wird dann automatisch gelöscht.\n`, { mode: 0o600 });
      log.warn(`Admin-Konto "${created.username}" angelegt – Passwort steht in ${firstAdminFile}`);
    }
  }

  const processor = new Processor({ cacheDir: cfg.paths.cache, processing: cfg.processing, toolCfg: cfg.tools }, logger.tagged('verarbeitung'));
  await processor.init();

  let tools = await detectTools(cfg.tools);
  processor.setTools(tools);
  for (const [k, t] of Object.entries(tools)) log.info(`Werkzeug ${k}: ${t.available ? t.version : t.error}`);

  const library = new Library({ db: database, mediaDir, syncSeconds: cfg.scan.intervalSeconds, defaults: cfg.defaults }, processor, logger.tagged('inhalte'));
  const players = new Players({ trustProxy: cfg.server.trustProxy, keepOfflineDays: cfg.status.keepOfflineDays });

  const ctx = {
    cfg,
    log,
    db: database,
    auth,
    store,
    library,
    processor,
    players,
    tools: () => tools,
    startedAt: Date.now(),
    build: playerBuildId(path.join(cfg.root, 'public')),
    io: null,
    firstAdminPending: () => fs.existsSync(firstAdminFile),
    onPasswordChanged: (userId) => {
      if (userId === firstAdminId || fs.existsSync(firstAdminFile)) {
        const u = database.prepare('SELECT username FROM users WHERE id = ?').get(userId);
        const txt = fs.existsSync(firstAdminFile) ? fs.readFileSync(firstAdminFile, 'utf8') : '';
        if (u && txt.includes(`Benutzer: ${u.username}\n`)) fs.rmSync(firstAdminFile, { force: true });
      }
    },
  };

  // Werkzeuge regelmäßig neu prüfen: nach Nachinstallation (z.B. poppler-utils)
  // wird ohne Neustart neu verarbeitet.
  setInterval(async () => {
    const next = await detectTools(cfg.tools);
    if (signature(next) !== signature(tools)) {
      log.info('Verfügbare Werkzeuge haben sich geändert – Inhalte werden neu verarbeitet');
      tools = next;
      processor.setTools(next);
      library.requestSync();
    }
  }, 5 * 60e3).unref();

  // Nur HTTP. HTTPS übernimmt nginx davor (scripts/install-server.sh,
  // scripts/configure-intranet.sh) – so bleiben die Kiosks auch per HTTP erreichbar.
  const app = createApp(ctx);
  const httpServer = http.createServer(app);

  ctx.io = new Server(httpServer, { serveClient: true, pingInterval: 20000, pingTimeout: 20000 });
  attachSockets(ctx.io, ctx);

  await library.start();

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(cfg.server.httpPort, cfg.server.bind, () => {
      log.info(`Lausche auf ${cfg.server.bind}:${cfg.server.httpPort} (http)`);
      resolve();
    });
  });

  let stopping = false;
  const shutdown = (sig) => {
    if (stopping) return;
    stopping = true;
    log.info(`${sig} empfangen – fahre herunter`);
    library.stop();
    killAll();
    ctx.io.close();
    httpServer.close();
    try { database.close(); } catch { /* egal */ }
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((e) => {
  log.error(`Start fehlgeschlagen: ${e.stack || e.message}`);
  killAll();
  process.exit(1);
});
