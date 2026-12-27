'use strict';
/**
 * Verarbeitet Quelldateien in abspielfertige Medien im Cache.
 *
 * Jede Datei wird – auch wenn sie nicht umgewandelt werden muss – in den
 * Cache kopiert. Die Player bekommen nur Cache-Adressen; Löschen oder
 * Ersetzen im Backend stört laufende Screens daher nicht.
 *
 * Cache-Layout:
 *   cache/items/<key>/meta.json + Ausgabedateien   (fertig, unveränderlich)
 *   cache/tmp/<key>-<zufall>/                       (Arbeitsverzeichnis)
 *   cache/lo-profile/                               (LibreOffice-Profil)
 *
 * <key> = Hash aus Screen, Dateiname, Größe, Änderungszeit, Werkzeugen und
 * relevanten Einstellungen. Ändert sich etwas davon, entsteht ein neuer
 * Eintrag; alte werden nach cacheGraceHours aufgeräumt.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const EventEmitter = require('events');
const { sha1, runOk, naturalCompare, decodeText } = require('./util');
const { BROWSER_VIDEO } = require('./filenames');

const PROCESSOR_VERSION = '1';
const BROWSER_VCODECS = new Set(['h264', 'vp8', 'vp9', 'av1', 'theora']);
const BROWSER_ACODECS = new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']);
const BROWSER_PIXFMT = /^(yuv420p|yuvj420p|nv12)$/;
const DIRECT_CONTAINER = new Set(['mp4', 'm4v', 'webm', 'ogv', 'ogg']);

class Processor extends EventEmitter {
  constructor({ cacheDir, processing, toolCfg }, log) {
    super();
    this.itemsDir = path.join(cacheDir, 'items');
    this.tmpDir = path.join(cacheDir, 'tmp');
    this.profileDir = path.join(cacheDir, 'lo-profile');
    this.opts = processing;
    this.toolCfg = toolCfg;
    this.log = log;
    this.tools = {};
    this.states = new Map(); // key -> { status, since, error?, meta?, label }
    this.queue = [];
    this.active = 0;
    this.officeLock = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(this.itemsDir, { recursive: true });
    await fsp.rm(this.tmpDir, { recursive: true, force: true });
    await fsp.mkdir(this.tmpDir, { recursive: true });
  }

  setTools(tools) {
    this.tools = tools;
  }

  has(name) {
    return !!(this.tools[name] && this.tools[name].available);
  }

  /** Tatsächlicher Aufruf (konfiguriert oder automatisch gefunden). */
  cmd(name) {
    return (this.tools[name] && this.tools[name].available && this.tools[name].cmd) || this.toolCfg[name] || name;
  }

  /** Welche Werkzeuge das Ergebnis beeinflussen – damit nach Installation neu verarbeitet wird. */
  toolSignature(kind) {
    const s = (n) => (this.has(n) ? n[0] : '-');
    switch (kind) {
      case 'video': return s('ffprobe') + s('ffmpeg') + this.opts.videoMaxHeight;
      case 'pdf': return s('pdftoppm') + this.opts.renderMaxSize + '/' + this.opts.maxPdfPages;
      case 'office': return s('soffice') + s('pdftoppm') + this.opts.renderMaxSize + '/' + this.opts.maxPdfPages;
      case 'imageConvert': return s('ffmpeg');
      case 'image': return s('ffprobe');
      default: return '';
    }
  }

  keyFor(f) {
    return sha1([PROCESSOR_VERSION, f.screen, f.name, f.size, Math.round(f.mtimeMs), f.kind, this.toolSignature(f.kind)].join('|'));
  }

  /** Aktueller Zustand eines Schlüssels (Fehler verfallen nach retryErrorsAfterMinutes). */
  state(key) {
    const st = this.states.get(key);
    if (st && st.status === 'error' && Date.now() - st.since > this.opts.retryErrorsAfterMinutes * 60e3) {
      this.states.delete(key);
      return undefined;
    }
    return st;
  }

  /** Bereits fertig im Cache (z.B. nach Neustart)? */
  async lookupCache(key) {
    if (this.states.has(key)) return true;
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(this.itemsDir, key, 'meta.json'), 'utf8'));
      this.states.set(key, { status: 'ready', since: Date.now(), meta });
      return true;
    } catch {
      return false;
    }
  }

  enqueue(key, job) {
    if (this.states.has(key)) return;
    this.states.set(key, { status: 'queued', since: Date.now(), label: `${job.screen}/${job.name}` });
    this.queue.push({ key, ...job });
    this.pump();
  }

  stats() {
    let running = 0;
    for (const s of this.states.values()) if (s.status === 'running') running++;
    return { queued: this.queue.length, running };
  }

  pump() {
    while (this.active < Math.max(1, this.opts.concurrency) && this.queue.length) {
      const job = this.queue.shift();
      this.active++;
      this.run(job).finally(() => {
        this.active--;
        this.pump();
      });
    }
  }

  async run(job) {
    const st = this.states.get(job.key);
    if (!st) return; // inzwischen verworfen
    st.status = 'running';
    st.since = Date.now();
    const work = path.join(this.tmpDir, `${job.key}-${crypto.randomBytes(4).toString('hex')}`);
    const out = path.join(work, 'out');
    const t0 = Date.now();
    try {
      await fsp.mkdir(out, { recursive: true });
      const meta = await this.process(job, work, out);
      Object.assign(meta, {
        key: job.key,
        screen: job.screen,
        source: job.name,
        kind: job.kind,
        createdAt: new Date().toISOString(),
      });
      await fsp.writeFile(path.join(out, 'meta.json'), JSON.stringify(meta, null, 1));
      const final = path.join(this.itemsDir, job.key);
      await fsp.rm(final, { recursive: true, force: true });
      await fsp.rename(out, final);
      this.states.set(job.key, { status: 'ready', since: Date.now(), meta });
      this.log.info(`fertig: ${job.screen}/${job.name} (${((Date.now() - t0) / 1000).toFixed(1)} s${meta.info && meta.info.action ? ', ' + meta.info.action : ''})`);
    } catch (e) {
      this.states.set(job.key, { status: 'error', since: Date.now(), error: e.message });
      this.log.warn(`Fehler bei ${job.screen}/${job.name}: ${e.message}`);
    } finally {
      fsp.rm(work, { recursive: true, force: true }).catch(() => {});
      this.emit('changed', job.screen);
    }
  }

  timeout(extraSeconds = 0) {
    return Math.max(this.opts.timeoutSeconds, extraSeconds) * 1000;
  }

  // ------------------------------------------------------------ Typen

  async process(job, work, out) {
    switch (job.kind) {
      case 'image': {
        const dest = path.join(out, `media.${job.ext}`);
        await this.copyChecked(job, dest);
        const info = await this.checkImage(dest, job.ext);
        return { outputs: [{ type: 'image', file: `media.${job.ext}` }], info };
      }

      case 'html':
        await this.copyChecked(job, path.join(out, 'page.html'));
        return { outputs: [{ type: 'web', file: 'page.html' }] };

      case 'web':
        return { outputs: [{ type: 'web', url: await this.readUrlFile(job) }] };

      case 'imageConvert':
        return this.convertImage(job, work, out);

      case 'video':
        return this.video(job, work, out);

      case 'pdf': {
        const pdf = path.join(work, 'doc.pdf');
        await this.copyChecked(job, pdf);
        return this.pdf(pdf, out);
      }

      case 'office':
        return this.office(job, work, out);

      default:
        throw new Error(`Unbekannter Typ ${job.kind}`);
    }
  }

  /** Kopieren und prüfen, dass sich die Quelle dabei nicht verändert hat. */
  async copyChecked(job, dest) {
    await fsp.copyFile(job.src, dest);
    const [a, b] = await Promise.all([fsp.stat(job.src), fsp.stat(dest)]);
    if (a.size !== job.size || b.size !== job.size || Math.round(a.mtimeMs) !== Math.round(job.mtimeMs)) {
      throw new Error('Datei hat sich während der Verarbeitung geändert – neuer Versuch folgt');
    }
  }

  async readUrlFile(job) {
    const text = decodeText(await fsp.readFile(job.src));
    let url = null;
    if (job.ext === 'url') {
      const m = /^\s*URL\s*=\s*(.+?)\s*$/im.exec(text);
      url = m && m[1];
    } else {
      try {
        url = JSON.parse(text).url;
      } catch (e) {
        throw new Error(`JSON ungültig: ${e.message}`);
      }
    }
    if (!url || !/^https?:\/\//i.test(url)) throw new Error('Keine gültige http(s)-Adresse gefunden');
    return url;
  }

  async convertImage(job, work, out) {
    if (!this.has('ffmpeg')) throw new Error('ffmpeg nicht installiert – Format kann nicht umgewandelt werden');
    const src = path.join(work, `src.${job.ext}`);
    await this.copyChecked(job, src);
    await runOk(this.cmd('ffmpeg'), ['-y', '-v', 'error', '-i', src, '-frames:v', '1', path.join(out, 'media.png')], { timeoutMs: this.timeout() });
    return { outputs: [{ type: 'image', file: 'media.png' }], info: { action: 'umgewandelt' } };
  }

  /** Beschädigte Bilder schon hier erkennen (wenn ffprobe vorhanden), nicht erst am Screen. */
  async checkImage(file, ext) {
    if (!this.has('ffprobe') || ['svg', 'svgz', 'ico'].includes(ext)) return null;
    let probe;
    try {
      probe = await this.probe(file);
    } catch {
      throw new Error('Bild ist beschädigt oder kein gültiges Bildformat');
    }
    const v = (probe.streams || []).find((s) => s.codec_type === 'video');
    if (!v || !v.width) throw new Error('Bild ist beschädigt oder kein gültiges Bildformat');
    return { width: v.width, height: v.height };
  }

  async probe(file) {
    const r = await runOk(this.cmd('ffprobe'), ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeoutMs: 60000 });
    return JSON.parse(r.stdout);
  }

  async video(job, work, out) {
    if (!this.has('ffprobe') || !this.has('ffmpeg')) {
      if (!BROWSER_VIDEO.has(job.ext)) throw new Error(`ffmpeg nicht installiert – .${job.ext} kann nicht umgewandelt werden`);
      await this.copyChecked(job, path.join(out, `media.${job.ext}`));
      return { outputs: [{ type: 'video', file: `media.${job.ext}`, duration: null }], info: { action: 'ungeprüft übernommen (ffmpeg fehlt)' } };
    }

    // Erst ins Arbeitsverzeichnis kopieren, dann prüfen/umwandeln.
    const src = path.join(work, `src.${job.ext}`);
    await this.copyChecked(job, src);
    const probe = await this.probe(src);
    const streams = probe.streams || [];
    const v = streams.find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
    if (!v) throw new Error('Keine Videospur gefunden');
    const audio = streams.filter((s) => s.codec_type === 'audio');
    const duration = parseFloat(probe.format && probe.format.duration) || parseFloat(v.duration) || null;

    const maxH = this.opts.videoMaxHeight || 0;
    const maxW = maxH ? Math.round((maxH * 16) / 9) : 0;
    // gilt für Quer- und Hochformat: lange Kante <= maxW, kurze Kante <= maxH
    const tooBig = maxH > 0 && (Math.max(v.width, v.height) > maxW || Math.min(v.width, v.height) > maxH);
    const vOk = BROWSER_VCODECS.has(v.codec_name) && (!v.pix_fmt || BROWSER_PIXFMT.test(v.pix_fmt));
    const aOk = audio.every((a) => BROWSER_ACODECS.has(a.codec_name));
    const info = { width: v.width, height: v.height, codec: v.codec_name, duration };

    if (vOk && aOk && !tooBig && DIRECT_CONTAINER.has(job.ext)) {
      await fsp.rename(src, path.join(out, `media.${job.ext}`));
      return { outputs: [{ type: 'video', file: `media.${job.ext}`, duration }], info: { ...info, action: 'direkt' } };
    }

    const dest = path.join(out, 'media.mp4');
    if (vOk && aOk && !tooBig && v.codec_name === 'h264') {
      // nur Container wechseln (z.B. .mov/.mkv mit H.264) – schnell, verlustfrei
      await runOk(this.cmd('ffmpeg'), ['-y', '-v', 'error', '-i', src, '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-sn', '-dn', '-movflags', '+faststart', dest], { timeoutMs: this.timeout() });
      return { outputs: [{ type: 'video', file: 'media.mp4', duration }], info: { ...info, action: 'Container gewechselt' } };
    }

    const portrait = v.height > v.width;
    const W = (portrait ? maxH : maxW) || 99999;
    const H = (portrait ? maxW : maxH) || 99999;
    const args = [
      '-y', '-v', 'error', '-i', src,
      '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
      '-vf', `scale=w='min(iw,${W})':h='min(ih,${H})':force_original_aspect_ratio=decrease:force_divisible_by=2`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k',
      '-movflags', '+faststart',
      dest,
    ];
    await runOk(this.cmd('ffmpeg'), args, { timeoutMs: this.timeout((duration || 0) * 4) });
    return { outputs: [{ type: 'video', file: 'media.mp4', duration }], info: { ...info, action: 'umgewandelt (H.264)' } };
  }

  async pdf(pdfPath, out) {
    if (!this.has('pdftoppm')) {
      await fsp.copyFile(pdfPath, path.join(out, 'doc.pdf'));
      return { outputs: [{ type: 'pdf', file: 'doc.pdf' }], info: { action: 'Browser rendert PDF (pdftoppm fehlt)' } };
    }
    await runOk(this.cmd('pdftoppm'), [
      '-png', '-scale-to', String(this.opts.renderMaxSize), '-l', String(this.opts.maxPdfPages),
      pdfPath, path.join(out, 'page'),
    ], { timeoutMs: this.timeout() });
    const pages = (await fsp.readdir(out)).filter((f) => /^page-\d+\.png$/.test(f)).sort(naturalCompare);
    if (!pages.length) throw new Error('PDF enthält keine darstellbaren Seiten');
    return { outputs: pages.map((f) => ({ type: 'image', file: f })), info: { pages: pages.length, action: `${pages.length} Seite(n) gerendert` } };
  }

  async office(job, work, out) {
    if (!this.has('soffice')) throw new Error('LibreOffice nicht installiert – Office-Dateien können nicht angezeigt werden');
    // Kopie mit neutralem Namen: keine Sonderzeichen-Probleme
    const input = path.join(work, `input.${job.ext}`);
    await this.copyChecked(job, input);
    await this.withOfficeLock(() => runOk(this.cmd('soffice'), [
      '--headless', '--invisible', '--norestore', '--nolockcheck', '--nodefault', '--nofirststartwizard',
      `-env:UserInstallation=${pathToFileURL(this.profileDir).href}`,
      '--convert-to', 'pdf', '--outdir', work, input,
    ], { timeoutMs: this.timeout(), cwd: work }));
    const pdf = path.join(work, 'input.pdf');
    if (!fs.existsSync(pdf)) throw new Error('LibreOffice hat keine PDF erzeugt');
    const res = await this.pdf(pdf, out);
    res.info = { ...res.info, action: `Office → ${res.info.action}` };
    return res;
  }

  /** LibreOffice kann mit einem Profil nicht parallel laufen. */
  withOfficeLock(fn) {
    const run = this.officeLock.then(fn, fn);
    this.officeLock = run.catch(() => {});
    return run;
  }

  // ------------------------------------------------------------ Aufräumen

  async gc(activeKeys) {
    this.queue = this.queue.filter((j) => {
      if (activeKeys.has(j.key)) return true;
      this.states.delete(j.key);
      return false;
    });
    for (const [k, st] of this.states) {
      if (!activeKeys.has(k) && st.status !== 'running') this.states.delete(k);
    }
    let removed = 0;
    try {
      const limit = Date.now() - this.opts.cacheGraceHours * 3600e3;
      for (const d of await fsp.readdir(this.itemsDir)) {
        if (activeKeys.has(d)) continue;
        const p = path.join(this.itemsDir, d);
        const st = await fsp.stat(p).catch(() => null);
        if (st && st.mtimeMs < limit) {
          await fsp.rm(p, { recursive: true, force: true });
          removed++;
        }
      }
    } catch (e) {
      this.log.warn(`Cache-Aufräumen fehlgeschlagen: ${e.message}`);
    }
    if (removed) this.log.info(`Cache: ${removed} alte Einträge entfernt`);
  }
}

module.exports = { Processor };
