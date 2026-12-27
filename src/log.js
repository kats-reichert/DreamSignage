'use strict';
/**
 * Minimaler Logger ohne Abhängigkeiten: Konsole (-> journald) + Tagesdatei
 * log/ds-YYYY-MM-DD.log, alte Dateien werden nach retentionDays gelöscht.
 */
const fs = require('fs');
const path = require('path');

let dir = null;
let retentionDays = 14;
let debugEnabled = false;
let stream = null;
let streamDay = null;

function day() {
  return new Date().toISOString().slice(0, 10);
}

function cleanup() {
  if (!dir) return;
  fs.readdir(dir, (err, files) => {
    if (err) return;
    const limit = Date.now() - retentionDays * 86400e3;
    for (const f of files) {
      const m = /^ds-(\d{4}-\d{2}-\d{2})\.log$/.exec(f);
      if (m && Date.parse(m[1]) < limit) fs.unlink(path.join(dir, f), () => {});
    }
  });
}

function getStream() {
  if (!dir) return null;
  const d = day();
  if (stream && streamDay === d) return stream;
  if (stream) stream.end();
  streamDay = d;
  stream = fs.createWriteStream(path.join(dir, `ds-${d}.log`), { flags: 'a' });
  stream.on('error', () => { stream = null; });
  cleanup();
  return stream;
}

function write(level, tag, msg) {
  if (level === 'debug' && !debugEnabled) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${tag}] ${msg}`;
  if (level === 'error' || level === 'warn') console.error(line);
  else console.log(line);
  const s = getStream();
  if (s) s.write(line + '\n');
}

function init(logDir, opts = {}) {
  dir = logDir;
  retentionDays = opts.retentionDays || 14;
  debugEnabled = !!opts.debug;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (e) {
    console.error(`Logverzeichnis ${dir} nicht anlegbar: ${e.message}`);
    dir = null;
  }
}

function tagged(tag) {
  return {
    debug: (m) => write('debug', tag, m),
    info: (m) => write('info', tag, m),
    warn: (m) => write('warn', tag, m),
    error: (m) => write('error', tag, m),
  };
}

module.exports = { init, tagged };
