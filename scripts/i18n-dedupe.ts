/**
 * i18n dictionary dedupe — remove duplicate top-level keys from ar/fr/en.ts.
 * Keeps the LAST occurrence (exact current runtime semantics: later wins).
 * String-literal aware brace tracking (values may contain {placeholders}).
 * Run: bun scripts/i18n-dedupe.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';

const FILES = [
  '/home/z/my-project/apps/web/src/i18n/ar.ts',
  '/home/z/my-project/apps/web/src/i18n/fr.ts',
  '/home/z/my-project/apps/web/src/i18n/en.ts',
];

function stripLiterals(line: string): string {
  let out = '';
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '\\') { i++; continue; }
      if (ch === q) q = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { q = ch; continue; }
    if (ch === '/' && line[i + 1] === '/') break; // line comment
    out += ch;
  }
  return out;
}

for (const file of FILES) {
  const lines = readFileSync(file, 'utf8').split('\n');
  let inObj = false;
  let depth = 0;
  const seen = new Map<string, { start: number; end: number }>(); // key → range (0-based)
  const dupRanges: [number, number][] = [];
  let curKey: string | null = null;
  let curStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const code = stripLiterals(raw);
    const t = code.trim();
    if (!inObj) {
      if (/^const (ar|fr|en) = \{/.test(code)) { inObj = true; depth = 1; }
      continue;
    }
    const opens = (code.match(/\{/g) || []).length;
    const closes = (code.match(/\}/g) || []).length;

    if (depth === 1) {
      const m = t.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_$]+))\s*:/);
      if (m && !t.startsWith('//')) {
        const key = m[1] || m[2] || m[3];
        // close out any open pending key first (same-line single-line entry)
        if (curKey) {
          const prev = seen.get(curKey)!;
          if (prev.end < 0) prev.end = i - 1; // previous entry ended on prior line
          if (seen.has(curKey) && seen.get(curKey) !== prev) {} // noop
          curKey = null;
        }
        if (seen.has(key)) {
          // duplicate: finalize previous occurrence range if pending
          const prev = seen.get(key)!;
          if (prev.end < 0) prev.end = i - 1;
          dupRanges.push([prev.start, prev.end]);
          seen.delete(key);
        }
        curKey = key;
        curStart = i;
        seen.set(key, { start: i, end: -1 });
        // single-line entry? ends with ',' at depth 1 after this line's braces
        const depthAfter = depth + opens - closes;
        if (depthAfter === 1 && /,\s*$/.test(code.replace(/\/\*.*?\*\//g, '')) && !/[{[]\s*$/.test(code)) {
          seen.set(key, { start: i, end: i });
          curKey = null;
        } else if (depthAfter === 1 && closes > opens) {
          seen.set(key, { start: i, end: i });
          curKey = null;
        }
        depth = depthAfter;
        continue;
      }
      // continuation line of a multi-line entry
      const depthAfter = depth + opens - closes;
      if (depthAfter === 1 && /,\s*$/.test(code) && curKey) {
        seen.set(curKey, { start: curStart, end: i });
        curKey = null;
      } else if (depthAfter === 1 && closes > 0 && curKey) {
        seen.set(curKey, { start: curStart, end: i });
        curKey = null;
      }
      depth = depthAfter;
      continue;
    }
    depth += opens - closes;
    if (depth <= 0) { inObj = false; depth = 0; curKey = null; }
  }
  if (curKey && seen.get(curKey)!.end < 0) seen.get(curKey)!.end = lines.length - 1;

  console.log(`${file}: ${dupRanges.length} duplicate first-occurrences to remove`);
  // delete ranges descending
  const sorted = [...dupRanges].sort((a, b) => b[0] - a[0]);
  for (const [s, e] of sorted) {
    if (e < s) { console.log(`  skip invalid range ${s + 1}..${e + 1}`); continue; }
    lines.splice(s, e - s + 1);
  }
  writeFileSync(file, lines.join('\n'));
}
console.log('done');
