'use strict';
/**
 * Prüft, welche externen Werkzeuge vorhanden sind. Alle sind optional:
 *   ffmpeg/ffprobe  Videos prüfen/umwandeln, TIFF/HEIC umwandeln
 *   pdftoppm        PDF-Seiten als Bilder (Paket poppler-utils)
 *   soffice         PowerPoint/Word/Excel -> PDF (LibreOffice)
 *
 * Unter Windows wird zusätzlich in den winget-Paketordnern und im
 * LibreOffice-Programmordner gesucht, falls das Werkzeug nicht im PATH ist
 * (winget-Pfade enthalten Versionsnummern und ändern sich bei Updates;
 * laufende Prozesse/Terminals sehen PATH-Änderungen erst nach Neustart).
 */
const fs = require('fs');
const path = require('path');
const { runCmd, naturalCompare } = require('./util');

const CHECKS = {
  ffmpeg: ['-version'],
  ffprobe: ['-version'],
  pdftoppm: ['-v'],
  soffice: ['--version'],
};

const WIN_PACKAGE_HINTS = {
  ffmpeg: /ffmpeg/i,
  ffprobe: /ffmpeg/i,
  pdftoppm: /poppler/i,
};

/** Datei <name>.exe bis maxDepth Ebenen unter dir suchen. */
function findExe(dir, exe, maxDepth) {
  const hits = [];
  const walk = (d, depth) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isFile() && e.name.toLowerCase() === exe) hits.push(p);
      else if (e.isDirectory() && depth < maxDepth) walk(p, depth + 1);
    }
  };
  walk(dir, 0);
  return hits;
}

/** Windows-Rückfall: neueste Version aus winget-Paketen bzw. LibreOffice-Standardpfad. */
function windowsCandidates(name) {
  if (process.platform !== 'win32') return [];
  const out = [];
  if (name === 'soffice') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (base) out.push(path.join(base, 'LibreOffice', 'program', 'soffice.com'));
    }
    return out.filter((p) => fs.existsSync(p));
  }
  const hint = WIN_PACKAGE_HINTS[name];
  const pkgRoot = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Packages');
  if (!hint || !pkgRoot || !fs.existsSync(pkgRoot)) return out;
  for (const pkg of fs.readdirSync(pkgRoot)) {
    if (hint.test(pkg)) out.push(...findExe(path.join(pkgRoot, pkg), `${name}.exe`, 4));
  }
  // höchste Versionsnummer im Pfad zuerst
  return out.sort((a, b) => naturalCompare(b, a));
}

async function probe(cmd, args, name) {
  const r = await runCmd(cmd, args, { timeoutMs: name === 'soffice' ? 60000 : 10000 });
  const first = (r.stdout || r.stderr).split(/\r?\n/).find((l) => l.trim()) || '';
  return first.trim().slice(0, 100) || 'vorhanden';
}

async function detectOne(name, args, configured) {
  const cmd = configured || name;
  try {
    return { available: true, cmd, version: await probe(cmd, args, name) };
  } catch (e) {
    // Nur suchen, wenn kein eigener Pfad konfiguriert ist
    if (cmd === name) {
      for (const cand of windowsCandidates(name)) {
        try {
          return { available: true, cmd: cand, version: await probe(cand, args, name), found: 'automatisch gefunden' };
        } catch { /* nächster Kandidat */ }
      }
    }
    return { available: false, cmd, error: e.code === 'ENOENT' ? 'nicht installiert' : e.message };
  }
}

/**
 * Ergebnis: { name: { available, cmd, version|error } }. cmd ist der tatsächlich
 * zu verwendende Aufruf (ggf. automatisch gefundener Pfad).
 */
async function detectTools(toolCfg) {
  const result = {};
  await Promise.all(Object.entries(CHECKS).map(async ([name, args]) => {
    result[name] = await detectOne(name, args, toolCfg[name]);
  }));
  return result;
}

function signature(tools) {
  return Object.keys(CHECKS).map((k) => (tools[k] && tools[k].available ? tools[k].cmd : '-')).join('|');
}

module.exports = { detectTools, signature };
