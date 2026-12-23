/**
 * i18n dictionary dedupe v2 — simple, verified approach.
 * Scan ONLY 2-space-indented key lines (the dictionary's flat style).
 * Duplicate key → delete the FIRST occurrence (last occurrence wins =
 * exact current runtime semantics, zero visible-text changes).
 * Multi-line first occurrences: walk to the terminator line (ends with `,`).
 * Run: bun scripts/i18n-dedupe2.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';

const FILES = ['ar', 'fr', 'en'].map(f => `/home/z/my-project/apps/web/src/i18n/${f}.ts`);
const KEY_RE = /^ {2}(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_$]+))\s*:/;

for (const file of FILES) {
  const lines = readFileSync(file, 'utf8').split('\n');
  const byKey = new Map<string, number[]>();
  lines.forEach((l, i) => {
    if (l.trim().startsWith('//')) return;
    const m = l.match(KEY_RE);
    if (!m) return;
    const key = m[1] || m[2] || m[3];
    (byKey.get(key) ?? byKey.set(key, []).get(key))!.push(i);
  });

  const delRanges: [number, number][] = []; // [start, end] 0-based inclusive
  let removed = 0;
  for (const [, ls] of byKey) {
    if (ls.length < 2) continue;
    const first = ls[0];
    const line = lines[first];
    // single-line entry? (ends with comma, opens no braces/arrays/functions)
    const stripped = line.replace(/\/\/.*$/, '').trim();
    const isSingleLine = /,\s*$/.test(stripped) && !/[{[]\s*$/.test(stripped) && !/\bfunction\b|\(\)\s*=>\s*\{/.test(stripped);
    if (isSingleLine) {
      delRanges.push([first, first]);
      removed++;
      continue;
    }
    // multi-line: walk forward to terminator — line at depth 1 ending with `,`
    let depth = 0;
    let end = -1;
    for (let i = first; i < lines.length; i++) {
      const s = lines[i].replace(/\/\/.*$/, '').replace(/'[^']*'|"[^"]*"|`[^`]*`/g, 'S');
      const o = (s.match(/\{/g) || []).length;
      const c = (s.match(/\}/g) || []).length;
      depth += o - c;
      if (i > first && depth <= 0 && /,\s*$/.test(s.trim())) { end = i; break; }
      if (i > first + 200) break; // safety
    }
    if (end > first) { delRanges.push([first, end]); removed++; }
    else console.log(`${file}: SKIP unresolved multi-line first at line ${first + 1}`);
  }

  delRanges.sort((a, b) => b[0] - a[0]);
  for (const [s, e] of delRanges) lines.splice(s, e - s + 1);
  writeFileSync(file, lines.join('\n'));
  console.log(`${file}: removed ${removed} duplicate first-occurrences`);
}
