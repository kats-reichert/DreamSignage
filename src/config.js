'use strict';
/**
 * Konfiguration laden.
 *
 * Reihenfolge (spätere überschreiben frühere):
 *   1. eingebaute Standardwerte (DEFAULTS)
 *   2. config/default.json      (im Repo)
 *   3. config/local.json        (pro Installation, nicht im Repo)
 *   4. Datei aus $DS_CONFIG     (optional)
 *   5. einzelne Umgebungsvariablen (DS_HTTP_PORT, DS_DATA_DIR, DS_CACHE_DIR)
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const DEFAULTS = {
  server: {
    httpPort: 3000,
    bind: '0.0.0.0',
    trustProxy: false,          // hinter nginx: "loopback"
  },
  paths: {
    data: './data',             // Datenbank + hochgeladene Dateien (sichern!)
    cache: './cache',           // verarbeitete Medien (kann jederzeit gelöscht werden)
    log: './log',
  },
  scan: {
    intervalSeconds: 10,        // Abgleich Datenbank <-> Verarbeitung (Änderungen wirken sofort)
  },
  upload: {
    maxFileMb: 2048,
    minFreeMb: 2048,            // Upload ablehnen, wenn danach weniger frei wäre
  },
  auth: {
    sessionHours: 12,           // Abmeldung nach so langer Inaktivität
  },
  processing: {
    concurrency: 1,
    renderMaxSize: 1920,        // PDF/Office-Seiten: längste Kante in Pixel
    videoMaxHeight: 1080,       // größere Videos werden herunterskaliert (0 = nie)
    maxPdfPages: 200,
    timeoutSeconds: 900,
    retryErrorsAfterMinutes: 10,
    cacheGraceHours: 24,        // nicht mehr benutzte Cache-Einträge so lange behalten
  },
  tools: {
    ffmpeg: 'ffmpeg',
    ffprobe: 'ffprobe',
    pdftoppm: 'pdftoppm',
    soffice: 'soffice',
  },
  defaults: {
    duration: 15,
    background: '#141414',
    fit: 'contain',
    transition: 'fade',
    transitionMs: 800,
    clock: true,
    tickerSpeed: 200,
  },
  admin: {
    user: '',                   // nur beim allerersten Start: lokales Admin-Konto
    password: '',               // (leer = Zufallspasswort, steht dann in data/ERSTES-ADMIN-PASSWORT.txt)
  },
  status: {
    keepOfflineDays: 7,         // getrennte Player so lange auf der Statusseite zeigen
  },
  log: {
    retentionDays: 14,
    debug: false,
  },
};

function isObject(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function deepMerge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) {
    if (k.startsWith('_')) continue; // "_comment" o.ä.
    out[k] = isObject(v) && isObject(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function readJson(file) {
  let text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`Konfigurationsdatei ${file} ist kein gültiges JSON: ${e.message}`);
  }
}

function load() {
  let cfg = DEFAULTS;
  const files = [
    path.join(ROOT, 'config', 'default.json'),
    path.join(ROOT, 'config', 'local.json'),
  ];
  if (process.env.DS_CONFIG) files.push(path.resolve(process.env.DS_CONFIG));

  const loaded = [];
  for (const f of files) {
    if (!fs.existsSync(f)) continue;
    cfg = deepMerge(cfg, readJson(f) || {});
    loaded.push(f);
  }

  if (process.env.DS_HTTP_PORT) cfg.server.httpPort = Number(process.env.DS_HTTP_PORT);
  if (process.env.DS_DATA_DIR) cfg.paths.data = process.env.DS_DATA_DIR;
  if (process.env.DS_CACHE_DIR) cfg.paths.cache = process.env.DS_CACHE_DIR;

  for (const k of Object.keys(cfg.paths)) cfg.paths[k] = path.resolve(ROOT, cfg.paths[k]);

  cfg.root = ROOT;
  cfg.loadedFiles = loaded;
  return cfg;
}

module.exports = load();
