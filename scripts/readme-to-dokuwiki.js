#!/usr/bin/env node
'use strict';
/**
 * README.md -> README.dokuwiki.txt (DokuWiki-Syntax)
 *
 *   npm run wiki        bzw.  node scripts/readme-to-dokuwiki.js [ein.md] [aus.txt]
 *
 * Unterstützt genau das, was im README vorkommt: Überschriften, Absätze,
 * Listen (auch verschachtelt), Tabellen, Code-Blöcke, Zitate, Trennlinien,
 * **fett**, `code` und [Links](…). Inline-Code wird mit %%…%% geschützt, damit
 * DokuWiki z.B. "//" in Adressen nicht als Kursivschrift liest.
 */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const src = process.argv[2] || path.join(root, 'README.md');
const dst = process.argv[3] || path.join(root, 'README.dokuwiki.txt');

function inline(text) {
  const parts = [];
  // Inline-Code zuerst heraustrennen, damit darin nichts umgewandelt wird
  const re = /`([^`]+)`/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    parts.push(plain(text.slice(last, m.index)));
    parts.push(`''%%${m[1]}%%''`);
    last = re.lastIndex;
  }
  parts.push(plain(text.slice(last)));
  return parts.join('');
}

function plain(t) {
  return t
    // Links: [Text](#anker) / [Text](url)
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (all, label, url) => `[[${url}|${label}]]`)
    // DokuWiki-Sonderzeichen im Fließtext entschärfen: "//" (kursiv) und "__" (unterstrichen)
    // außerhalb von Links
    .replace(/(^|[^:[|])\/\//g, '$1%%//%%')
    .replace(/__/g, '%%__%%');
}

function tableRow(line, header) {
  const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
  const sep = header ? '^' : '|';
  return `${sep} ${cells.map((c) => c || ' ').join(` ${sep} `)} ${sep}`;
}

const lines = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n').split('\n');
const out = [];
let inCode = false;

for (let i = 0; i < lines.length; i++) {
  const line = lines[i];

  const fence = /^```\s*(\S*)\s*$/.exec(line);
  if (fence) {
    if (!inCode) {
      out.push(fence[1] ? `<code ${fence[1]}>` : '<code>');
      inCode = true;
    } else {
      out.push('</code>');
      inCode = false;
    }
    continue;
  }
  if (inCode) {
    out.push(line);
    continue;
  }

  const h = /^(#{1,5})\s+(.*)$/.exec(line);
  if (h) {
    const eq = '='.repeat(7 - h[1].length); // # -> ======, ## -> =====, ...
    out.push(`${eq} ${h[2].trim()} ${eq}`);
    continue;
  }

  if (/^---+\s*$/.test(line)) {
    out.push('----');
    continue;
  }

  if (/^\s*\|/.test(line)) {
    const next = lines[i + 1] || '';
    const isHeader = /^\s*\|?\s*:?-{3,}/.test(next);
    out.push(tableRow(line, isHeader));
    if (isHeader) i++; // Trennzeile |---|---| überspringen
    continue;
  }

  const li = /^(\s*)[-*]\s+(.*)$/.exec(line);
  if (li) {
    const level = Math.floor(li[1].length / 2) + 1;
    out.push(`${'  '.repeat(level)}* ${inline(li[2])}`);
    continue;
  }

  const q = /^>\s?(.*)$/.exec(line);
  if (q) {
    out.push(`> ${inline(q[1])}`);
    continue;
  }

  out.push(inline(line));
}

fs.writeFileSync(dst, out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n');
console.log(`${path.relative(root, dst)} geschrieben (${out.length} Zeilen)`);
