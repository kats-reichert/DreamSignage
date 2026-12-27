'use strict';
const crypto = require('crypto');
const { spawn } = require('child_process');

const collator = new Intl.Collator('de', { numeric: true, sensitivity: 'base' });

/** "2_x" < "10_x", Groß/Klein egal, Umlaute korrekt. */
function naturalCompare(a, b) {
  return collator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

function sha1(s) {
  return crypto.createHash('sha1').update(String(s)).digest('hex');
}

const utf8 = new TextDecoder('utf-8', { fatal: true });
let ansi;
try {
  ansi = new TextDecoder('windows-1252');
} catch {
  ansi = new TextDecoder('latin1');
}

/**
 * Textdatei robust dekodieren: UTF-8 (mit/ohne BOM), UTF-16 (Notepad "Unicode")
 * und als Rückfall ANSI/Windows-1252 (ältere Windows-Editoren).
 */
function decodeText(buf) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  let text;
  try {
    text = utf8.decode(buf);
  } catch {
    text = ansi.decode(buf);
  }
  return text.replace(/^﻿/, '');
}

// ---------------------------------------------------------------- Prozesse

const running = new Set();

function killTree(child) {
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      process.kill(-child.pid, 'SIGKILL'); // ganze Prozessgruppe (soffice startet Kindprozesse)
    }
  } catch {
    try { child.kill('SIGKILL'); } catch { /* egal */ }
  }
}

/** Alle laufenden Hilfsprozesse beenden (beim Herunterfahren). */
function killAll() {
  for (const c of running) killTree(c);
  running.clear();
}

/**
 * Externes Programm ausführen. Löst mit {code, stdout, stderr} auf,
 * wirft bei Startfehler (z.B. ENOENT) oder Zeitüberschreitung.
 */
function runCmd(cmd, args, { timeoutMs = 60000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      reject(e);
      return;
    }
    running.add(child);
    let out = '';
    let err = '';
    let done = false;
    const cap = (s, d) => (s.length < 200000 ? s + d : s);
    child.stdout.on('data', (d) => { out = cap(out, d.toString()); });
    child.stderr.on('data', (d) => { err = cap(err, d.toString()); });

    const timer = setTimeout(() => {
      killTree(child);
      const e = new Error(`Zeitüberschreitung nach ${Math.round(timeoutMs / 1000)} s`);
      e.code = 'ETIMEDOUT';
      finish(e);
    }, timeoutMs);

    function finish(e, code) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      running.delete(child);
      if (e) {
        e.stdout = out;
        e.stderr = err;
        reject(e);
      } else {
        resolve({ code, stdout: out, stderr: err });
      }
    }

    child.on('error', (e) => finish(e));
    child.on('close', (code) => finish(null, code));
  });
}

function lastLines(text, n = 3) {
  return String(text || '').trim().split(/\r?\n/).filter(Boolean).slice(-n).join(' | ');
}

/** Wie runCmd, wirft aber auch bei Exitcode != 0. */
async function runOk(cmd, args, opts) {
  const r = await runCmd(cmd, args, opts);
  if (r.code !== 0) {
    const name = require('path').basename(cmd);
    throw new Error(`${name} meldet Fehler (Code ${r.code}): ${lastLines(r.stderr || r.stdout) || 'keine Ausgabe'}`);
  }
  return r;
}

module.exports = { naturalCompare, sha1, decodeText, runCmd, runOk, killAll };
