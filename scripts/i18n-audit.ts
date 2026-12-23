/**
 * i18n audit — 0.7.17
 * 1) Key parity across ar/fr/en (base dictionaries + every additions module).
 * 2) Hardcoded-UI-text detection in apps/web/src (Arabic chars / English-French
 *    literals inside JSX that bypass t()).
 * 3) Error-notify pattern inventory (setError / toast / alert with literals).
 * Run: bun scripts/i18n-audit.ts [--source-only]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = '/home/z/my-project';
const WEB_SRC = join(ROOT, 'apps/web/src');
const I18N_DIR = join(WEB_SRC, 'i18n');

// ─────────────────────────────── helpers ───────────────────────────────
const ARABIC = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

function* walk(dir: string, exts: string[]): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.next' || name.startsWith('.')) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) yield* walk(p, exts);
    else if (exts.some(e => name.endsWith(e))) yield p;
  }
}

type Report = { label: string; items: string[] };
const reports: Report[] = [];
const push = (label: string, items: string[]) => reports.push({ label, items: [...new Set(items)].sort() });

// ───────────────────── 1) key parity: base dictionaries ─────────────────────
const extractKeys = (src: string): Set<string> => {
  const keys = new Set<string>();
  // top-level keys of the default-export object literal (single-quote keys)
  const re = /^\s{2}'?([A-Za-z0-9_]+)'?\s*:/gm;
  let m: RegExpExecArray | null;
  let depth = 0;
  // naive: only count lines at brace depth 1 of the exported object
  const lines = src.split('\n');
  let inObject = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!inObject) {
      if (/export default \{/.test(line) || (/^const \w+ = \{/.test(line) && !/as const/.test(line) === false)) {
        inObject = true;
      }
      continue;
    }
    const km = trimmed.match(/^'?([A-Za-z0-9_]+)'?:/);
    if (km) keys.add(km[1]);
    // crude depth tracking via braces at line ends
    const opens = (line.match(/\{/g) || []).length;
    const closes = (line.match(/\}/g) || []).length;
    depth += opens - closes;
    if (depth < 0) { inObject = false; depth = 0; }
  }
  return keys;
};

const basePaths: Record<string, string> = {
  ar: join(I18N_DIR, 'ar.ts'),
  fr: join(I18N_DIR, 'fr.ts'),
  en: join(I18N_DIR, 'en.ts'),
};
const baseKeys: Record<string, Set<string>> = {};
for (const [lang, p] of Object.entries(basePaths)) {
  baseKeys[lang] = extractKeys(readFileSync(p, 'utf8'));
}
{
  const arK = baseKeys.ar, frK = baseKeys.fr, enK = baseKeys.en;
  const frOnly = [...frK].filter(k => !arK.has(k));
  const enOnly = [...enK].filter(k => !arK.has(k));
  const frMissing = [...arK].filter(k => !frK.has(k));
  const enMissing = [...arK].filter(k => !enK.has(k));
  push('base: keys in fr but NOT in ar', frOnly.map(k => `${k}`));
  push('base: keys in en but NOT in ar', enOnly.map(k => `${k}`));
  push('base: keys in ar but MISSING in fr', frMissing.map(k => `${k}`));
  push('base: keys in ar but MISSING in en', enMissing.map(k => `${k}`));
}

// ───────────────────── 1b) additions modules: pipe format ─────────────────────
const addFiles = readdirSync(I18N_DIR).filter(f => f.endsWith('-additions.ts')).sort();
const pipeIssues: string[] = [];
for (const f of addFiles) {
  const src = readFileSync(join(I18N_DIR, f), 'utf8');
  // entries like  key: 'ar|fr|en',
  const entryRe = /^\s{2}(?:'([A-Za-z0-9_]+)'|([A-Za-z0-9_]+)):\s*(?:'([^']*)'|`([^`]*)`)/gm;
  let m: RegExpExecArray | null;
  const seen = new Set<string>();
  while ((m = entryRe.exec(src))) {
    const key = m[1] || m[2];
    const val = m[3] ?? m[4] ?? '';
    if (seen.has(key)) continue;
    seen.add(key);
    const parts = val.split('|');
    if (parts.length !== 3) pipeIssues.push(`${f}: ${key} → ${parts.length} parts`);
    else if (parts.some(p => !p.trim())) pipeIssues.push(`${f}: ${key} → empty language part`);
    else if (!ARABIC.test(parts[0])) pipeIssues.push(`${f}: ${key} → ar part has no Arabic chars`);
  }
}
push('additions: pipe-format issues (≠3 langs / empty / non-Arabic ar)', pipeIssues);

// keys defined in additions but referenced nowhere in src (dead keys) — sample check
// (kept cheap: only count)
let totalAddKeys = 0;
for (const f of addFiles) {
  const src = readFileSync(join(I18N_DIR, f), 'utf8');
  totalAddKeys += (src.match(/^\s{2}(?:'[A-Za-z0-9_]+'|[A-Za-z0-9_]+):\s*'/gm) || []).length;
}

// ───────────────────── 2) hardcoded UI text in components ─────────────────────
const srcFiles = [...walk(WEB_SRC, ['.tsx', '.ts'])].filter(p => !p.startsWith(I18N_DIR));
const hardAr: string[] = [];
const hardEnSusp: string[] = [];
const errPatterns: string[] = [];

// English words that almost certainly are UI copy when inside JSX text or
// string literals assigned to label/error/title/placeholder props.
const UI_WORDS = /\b(Save|Cancel|Delete|Confirm|Loading|Error|Failed|Success|Retry|Submit|Search|Close|Back|Next|Previous|Edit|Update|Remove|Create|Add|Send|Download|Upload|Settings|Warning|Required|Optional|Password|Username|Email|Phone|Name|Address|Details|Description|Title|Status|Actions|Enabled|Disabled|Active|Inactive|Offline|Online|Connected|Disconnected|Not found|Try again|Something went wrong|No data|Empty|All|None|Yes|No)\b/;

for (const file of srcFiles) {
  const rel = relative(WEB_SRC, file);
  const src = readFileSync(file, 'utf8');
  const lines = src.split('\n');

  lines.forEach((line, i) => {
    const ln = i + 1;
    // skip comments and import lines
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
    if (/^import\s/.test(trimmed)) return;

    // Strip inline comments before scanning for Arabic (JSDoc noise)
    let codeOnly = line
      .replace(/\/\*[^]*?\*\//g, ' ')
      .replace(/\/\/.*$/, ' ')
      .replace(/\{\/\*[^]*?\*\/\}/g, ' ');
    // strip string contents for the comment-heuristic? No — we NEED strings.
    if (ARABIC.test(codeOnly)) {
      hardAr.push(`${rel}:${ln}: ${trimmed.slice(0, 140)}`);
    }

    // English UI words in JSX text nodes (>Text<) — crude but effective
    if (/>\s*[A-Za-z][A-Za-z\s]{2,}\s*</.test(line) && UI_WORDS.test(line) && !/\bt\(/.test(line)) {
      const m = line.match(/>\s*([A-Za-z][A-Za-z\s'!?.,]{2,})\s*</);
      if (m && UI_WORDS.test(m[1])) hardEnSusp.push(`${rel}:${ln}: "${m[1].trim().slice(0, 80)}"`);
    }

    // error-notify patterns with literal strings
    const errAssign = /(setError|setErr|toast|Toast|showToast|pushToast|alert|notify|notificationMessage|errorMessage|errorText)\w*\(\s*[\{]?\s*(message|title|text|label|description)?\s*:?\s*(['"`])([^'"`]{3,})\3/;
    const em = line.match(errAssign);
    if (em && em[4] && !/^\s*\{?['"`]?\$/.test(em[4])) {
      errPatterns.push(`${rel}:${ln}: ${em[1]}(… "${em[4].slice(0, 90)}"`);
    }
    // throw new Error('literal') that later surfaces on UI (best-effort)
    const throwM = trimmed.match(/throw new Error\((['"`])([^'"`]{3,})\1\)/);
    if (throwM && UI_WORDS.test(throwM[2])) {
      errPatterns.push(`${rel}:${ln}: throw new Error("${throwM[2].slice(0, 90)}")`);
    }
  });
}
push('hardcoded: Arabic text outside i18n/', hardAr);
push('hardcoded: English UI words in JSX text nodes (no t())', hardEnSusp);
push('error-notify literals (candidate untranslated)', errPatterns);

// ───────────────────── output ─────────────────────
const sourceOnly = process.argv.includes('--source-only');
let total = 0;
console.log(`# i18n audit — ${new Date().toISOString().slice(0, 19)}`);
console.log(`additions modules: ${addFiles.length}, additions keys: ~${totalAddKeys}`);
for (const r of reports) {
  if (sourceOnly && r.label.startsWith('base:')) continue;
  console.log(`\n## ${r.label} — ${r.items.length}`);
  for (const it of r.items.slice(0, 400)) console.log(`  ${it}`);
}

// Full JSON dump (unsliced) for batch processing
import { writeFileSync } from 'node:fs';
const byFile: Record<string, { line: number; text: string; kind: string }[]> = {};
for (const item of reports.find(r => r.label.startsWith('hardcoded: Arabic'))!.items) {
  const m = item.match(/^(.+?):(\d+): (.*)$/);
  if (!m) continue;
  const [, file, line, text] = m;
  const kind = /lang === 'ar' \?|lang==='ar'\?|locale === 'ar-DZ' \?|lang === "ar"/.test(text)
    ? 'ternary3'
    : /isRTL \?/.test(text)
      ? 'isRTL2'
      : 'plain';
  (byFile[file] ??= []).push({ line: Number(line), text, kind });
}
writeFileSync('/tmp/i18n-hardar.json', JSON.stringify(byFile, null, 2));
const perFile = Object.entries(byFile).map(([f, items]) => `${f}\t${items.length}\t${items.map(i => i.kind[0]).join('')}`);
writeFileSync('/tmp/i18n-hardar-perfile.txt', perFile.join('\n'));
