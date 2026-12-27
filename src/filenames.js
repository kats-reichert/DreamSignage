'use strict';
/**
 * Alles, was aus einem Dateinamen gelesen wird (beim Hochladen als Vorbelegung):
 *   - Dateityp (anhand der Endung)
 *   - Reihenfolge (natürliche Sortierung, z.B. "010_", "020_")
 *   - Optionen in eckigen Klammern, z.B.
 *       "010_Begrüßung [30s].jpg"        -> 30 Sekunden
 *       "020_Imagefilm [ton].mp4"        -> mit Ton
 *       "030_Plakat [1m, füllen].png"    -> 60 Sekunden, bildschirmfüllend
 *
 * Neue Optionen (z.B. Zeitfenster) werden hier ergänzt; unbekannte Angaben
 * werden ignoriert und auf der Statusseite als Hinweis angezeigt.
 */
const path = require('path');

const KINDS = {
  image: ['jpg', 'jpeg', 'jfif', 'pjpeg', 'png', 'apng', 'gif', 'webp', 'avif', 'svg', 'svgz', 'bmp', 'ico'],
  imageConvert: ['tif', 'tiff', 'heic', 'heif'],
  video: ['mp4', 'm4v', 'webm', 'ogv', 'ogg', 'mov', 'mkv', 'avi', 'wmv', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts', '3gp', 'flv'],
  pdf: ['pdf'],
  office: ['ppt', 'pptx', 'pps', 'ppsx', 'odp', 'doc', 'docx', 'odt', 'rtf', 'xls', 'xlsx', 'ods'],
  web: ['url', 'json'],
  html: ['html', 'htm'],
};

const EXT_TO_KIND = new Map();
for (const [kind, exts] of Object.entries(KINDS)) for (const e of exts) EXT_TO_KIND.set(e, kind);

/** Formate, die Chromium ohne Umwandlung abspielt (wenn ffprobe fehlt). */
const BROWSER_VIDEO = new Set(['mp4', 'm4v', 'webm', 'ogv', 'ogg']);

/** Typ einer hochgeladenen Datei (null = nicht unterstützt). */
function kindOf(name) {
  const ext = path.extname(String(name).toLowerCase()).slice(1);
  return EXT_TO_KIND.has(ext) ? { kind: EXT_TO_KIND.get(ext), ext } : { kind: null, ext };
}

// ------------------------------------------------------------ Optionen

const FIT = {
  cover: 'cover', fill: 'cover', 'füllen': 'cover', fuellen: 'cover', vollbild: 'cover',
  contain: 'contain', fit: 'contain', einpassen: 'contain',
};
const AUDIO = { ton: true, audio: true, sound: true, stumm: false, mute: false, muted: false };

/** "30", "30s", "30sek", "2m", "2min", "1m30s", "1h" -> Sekunden */
function parseDuration(t) {
  const m = /^(?:(\d+)h)?(?:(\d+)(?:min|m))?(?:(\d+(?:[.,]\d+)?)(?:sek|sec|s)?)?$/.exec(t);
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
  const s = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + parseFloat((m[3] || '0').replace(',', '.'));
  return s > 0 ? s : null;
}

function parseName(name) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  const opts = {};
  const warnings = [];

  const re = /\[([^\]]*)\]/g;
  let m;
  while ((m = re.exec(base))) {
    for (const raw of m[1].split(/[,;]|\s+/)) {
      const t = raw.trim().toLowerCase();
      if (!t) continue;
      const d = parseDuration(t);
      if (d !== null) opts.duration = d;
      else if (t in FIT) opts.fit = FIT[t];
      else if (t in AUDIO) opts.audio = AUDIO[t];
      else warnings.push(`Unbekannte Angabe [${raw.trim()}] wird ignoriert`);
    }
  }

  const title = base
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/^\s*\d+[\s._-]*/, '')
    .replace(/[_\s]+/g, ' ')
    .trim() || base;

  return { title, opts, warnings };
}

module.exports = { kindOf, parseName, BROWSER_VIDEO };
