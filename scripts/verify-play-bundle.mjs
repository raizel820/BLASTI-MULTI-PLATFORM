#!/usr/bin/env node
/**
 * verify-play-bundle.mjs — GOOGLE PLAY COMPLIANCE GATE (0.7.07).
 *
 * Proves a BLASTI Play-edition artifact is COMPLIANT before it can be
 * uploaded/distributed. Google Play rejects (or demands a sensitive-permission
 * declaration for) any bundle whose merged manifest carries
 * REQUEST_INSTALL_PACKAGES, and policy-scan flags bundles that still contain
 * their own payment / self-update (delta / APK-download) engine — Google Play
 * manages updates and payments for Play-distributed apps itself.
 *
 * 0.7.07 ROOT CAUSE THIS GATE Closes:
 *   Up to "major update 30" (v0.7.04 and older) REQUEST_INSTALL_PACKAGES was
 *   declared in the app's MAIN AndroidManifest.xml, so EVERY AAB the
 *   build-installers.yml workflow produced carried it and Play Console kept
 *   asking "Why do you need REQUEST_INSTALL_PACKAGES?". 0.7.05 moved the
 *   permission into the direct-only flavor (src/direct/AndroidManifest.xml)
 *   and 0.7.07 additionally force-strips it via tools:node="remove"
 *   (src/play/AndroidManifest.xml) so not even a dependency can reintroduce
 *   it. Payment execution code is aliased to play-edition-stubs (next.config
 *   PLAY_EDITION_ALIASES). This gate FAILS the build if any of that ever
 *   regresses — the violation is caught here, not by Play Console.
 *
 * Usage:
 *   node scripts/verify-play-bundle.mjs --aab <file.aab>          # a built AAB
 *   node scripts/verify-play-bundle.mjs --web-bundle <dir>        # a web export / cap-synced assets
 *
 * What is checked:
 *   1. AAB: every zip entry is inflated (dependency-free minimal zip reader)
 *      and scanned byte-wise for:
 *        • REQUEST_INSTALL_PACKAGES            — the permission, in the merged
 *          manifest (protobuf) or anywhere else (dex strings, resources).
 *        • ADVERTISING ID (manifest only)      — com.google.android.gms.permission.AD_ID
 *          + the Privacy-Sandbox ACCESS_ADSERVICES_* pair, in the merged
 *          manifest. Manifest-scoped BY DESIGN: firebase-analytics bytecode
 *          legitimately contains the string as a runtime permission CHECK,
 *          but only the manifest DECLARATION trips Play Console's
 *          "Does your app use an advertising ID?" declaration — a no-ads
 *          app must answer NO and strip the manifest entry (play flavor
 *          tools:node="remove").
 *        • payment-engine string literals that exist ONLY in the real
 *          (non-stubbed) payment modules — minified build output keeps string
 *          literals, so a stub regression or a missed alias shows up here:
 *            /api/payment/create-checkout       (chargily-checkout)
 *            /api/payment/checkout/             (payment-settle-watcher / payment-result)
 *            blasti://payment/result            (payment-deep-link / chargily-checkout)
 *        • self-update engine endpoint: /api/app-versions/check
 *          (use-app-update-store — Play-distributed apps are updated BY Google
 *          Play; the client-side checker must not ship).
 *   2. web-bundle dir: the same marker scan over the export files
 *      (apps/web/out after `build:export`, or the cap-synced
 *      android/app/src/main/assets/public tree). No REQUEST_INSTALL_PACKAGES
 *      check here (no manifest in a web export).
 *
 * Exit codes: 0 = compliant, 1 = violation(s) found, 2 = usage/io error.
 * Markers were verified (grep) to exist ONLY inside real payment modules or
 * stripped comments — never in stubs' runtime strings or i18n copy.
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { inflateRawSync } from 'zlib';
import path from 'path';

// ─── Compliance needles ─────────────────────────────────────────────────────

const PERMISSION_NEEDLE = 'REQUEST_INSTALL_PACKAGES';

// MANIFEST-ONLY needles (see the header: ad-ID strings also live in
// firebase-analytics bytecode as runtime checks — scanning dex would be a
// false positive; only the merged-manifest DECLARATION matters to Play).
const MANIFEST_AD_NEEDLES = [
  {
    needle: 'com.google.android.gms.permission.AD_ID',
    why: 'merged manifest declares the ADVERTISING ID (com.google.android.gms.permission.AD_ID — merged in by firebase-analytics). A no-ads app must answer "No" to Play\'s Advertising-ID declaration AND strip this entry (play flavor tools:node="remove")',
  },
  {
    needle: 'ACCESS_ADSERVICES_AD_ID',
    why: 'merged manifest declares ACCESS_ADSERVICES_AD_ID (Privacy Sandbox ad-services) — not applicable to the no-ads Play edition',
  },
  {
    needle: 'ACCESS_ADSERVICES_ATTRIBUTION',
    why: 'merged manifest declares ACCESS_ADSERVICES_ATTRIBUTION (Privacy Sandbox ad-services) — not applicable to the no-ads Play edition',
  },
];

const MARKERS = [
  {
    needle: '/api/payment/create-checkout',
    why: 'Chargily checkout-creation endpoint — real @/lib/chargily-checkout module (must be stubbed in play builds)',
  },
  {
    needle: '/api/payment/checkout/',
    why: 'checkout settlement-poll endpoint — real @/lib/payment-settle-watcher / payment-result (must be stubbed)',
  },
  {
    needle: 'blasti://payment/result',
    why: 'Chargily hosted-checkout deep link — real @/lib/payment-deep-link / chargily-checkout (must be stubbed)',
  },
  {
    needle: '/api/app-versions/check',
    why: 'client self-update check endpoint — real @/store/use-app-update-store (Play updates are Google-managed)',
  },
  {
    needle: 'pay.chargily.net',
    why: 'Chargily hosted-checkout domain must never appear in the Play bundle',
  },
  {
    needle: 'blasti:payment-settled',
    why: 'payment settlement event listener must be guarded out of the Play bundle (0.8.00)',
  },
];

// 0.7.18 — PHRASE needles. The "payments unavailable in this version" family
// of strings was DELETED from every i18n dictionary (product requirement:
// the Play AAB carries NO payment wording at all — no unavailability notices,
// no steering). These needles enforce the deletion forever: if any future
// edit reintroduces the key or the sentence, the Play bundle byte-scan fails
// here instead of reaching Google review. Arabic/French needles are UTF-8 —
// the scanner reads bytes as latin1, so each needle is pre-converted to the
// exact UTF-8 byte sequence it must match inside the bundle.
const utf8BytesLatin1 = (s) => Buffer.from(s, 'utf8').toString('latin1');

const PHRASE_MARKERS = [
  {
    needle: 'paymentsUnavailablePlay',
    why: 'deleted 0.7.18 — the play-edition "payments unavailable" i18n key must never ship again',
  },
  {
    needle: 'playPaymentsNote',
    why: 'deleted 0.7.18 — the play-edition "subscription and payment are not available" i18n key must never ship again',
  },
  {
    needle: utf8BytesLatin1('الدفع غير متاح في هذا الإصدار'),
    why: 'deleted 0.7.18 — Arabic "payments unavailable in this version" phrase (UTF-8 byte scan)',
  },
  {
    needle: utf8BytesLatin1('المدفوعات داخل التطبيق غير متاحة'),
    why: 'deleted 0.7.18 — Arabic in-app-payments-unavailable phrase (UTF-8 byte scan)',
  },
  {
    needle: utf8BytesLatin1('الاشتراك والدفع غير متاحين في هذه النسخة'),
    why: 'deleted 0.7.18 — Arabic "subscription and payment unavailable in this version" phrase (UTF-8 byte scan)',
  },
  {
    needle: utf8BytesLatin1('Paiements indisponibles dans cette version'),
    why: 'deleted 0.7.18 — French "payments unavailable" phrase (UTF-8 byte scan)',
  },
  {
    needle: utf8BytesLatin1('للاشتراك أو التجديد استخدم تطبيق الويب'),
    why: '0.8.00 — direct-only playStorePaymentNote steering phrase (AR) must never ship in Play bundle',
  },
  {
    needle: utf8BytesLatin1('pour vous abonner ou renouveler, utilisez'),
    why: '0.8.00 — direct-only playStorePaymentNote steering phrase (FR) must never ship in Play bundle',
  },
  {
    needle: 'use the web app, the desktop app, or the APK',
    why: '0.8.00 — direct-only playStorePaymentNote steering phrase (EN) must never ship in Play bundle',
  },
];

// ─── Minimal dependency-free zip reader (AAB = zip) ────────────────────────

function readZipCentralDirectory(buf) {
  const EOCD_SIG = 0x06054b50;
  let eocd = -1;
  // EOCD lives in the last 64KB+22 bytes (max possible comment length).
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65557); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('no End-Of-Central-Directory record — not a zip file');
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = [];
  for (let n = 0; n < total; n++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) {
      throw new Error('corrupt central directory');
    }
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    if (localOff + 30 > buf.length) throw new Error(`corrupt local header for ${name}`);
    const lhNameLen = buf.readUInt16LE(localOff + 26);
    const lhExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lhNameLen + lhExtraLen;
    entries.push({
      name,
      method,
      data: buf.slice(dataStart, dataStart + compSize),
    });
    off += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function entryContent(entry) {
  if (entry.method === 0) return entry.data; // stored
  if (entry.method === 8) return inflateRawSync(entry.data); // deflated
  throw new Error(`unsupported compression method ${entry.method} for ${entry.name}`);
}

// Latin1 round-trip keeps byte offsets stable and is exact for the ASCII
// needles we scan for.
function scanBuffer(buf, needles) {
  const text = buf.toString('latin1');
  const hits = [];
  for (const { needle, why } of needles) {
    if (text.includes(needle)) hits.push({ needle, why });
  }
  return hits;
}

// ─── Check 1: a built AAB ───────────────────────────────────────────────────

function verifyAab(aabPath) {
  if (!existsSync(aabPath)) {
    console.error(`VERIFY-PLAY-BUNDLE: AAB not found: ${aabPath}`);
    process.exit(2);
  }
  console.log(`VERIFY-PLAY-BUNDLE: scanning AAB ${aabPath}`);
  const buf = readFileSync(aabPath);
  const entries = readZipCentralDirectory(buf);
  console.log(`  ${entries.length} zip entries inflated + scanned (whole-archive byte scan)`);

  const violations = [];
  const manifestName = entries.find((e) => /(^|\/)manifest\/AndroidManifest\.xml$/.test(e.name));
  if (manifestName) {
    const hits = scanBuffer(entryContent(manifestName), [
      { needle: PERMISSION_NEEDLE, why: 'merged manifest declares REQUEST_INSTALL_PACKAGES' },
      ...MANIFEST_AD_NEEDLES,
    ]);
    for (const h of hits) violations.push({ where: `${aabPath} :: ${manifestName.name}`, ...h });
    if (hits.length === 0) {
      console.log(`  merged manifest (${manifestName.name}): NO ${PERMISSION_NEEDLE}, NO advertising ID (AD_ID / AdServices) — OK`);
    }
  } else {
    console.error('  merged manifest (base/manifest/AndroidManifest.xml) NOT found in the bundle — failing.');
    violations.push({ where: aabPath, needle: 'base/manifest/AndroidManifest.xml', why: 'manifest missing — cannot prove compliance' });
  }

  // Whole-archive scan: dex strings, resources, web assets — nothing anywhere
  // may carry the permission name or the payment/update engine literals.
  for (const entry of entries) {
    let content;
    try {
      content = entryContent(entry);
    } catch (err) {
      console.warn(`  (skipped unreadable entry ${entry.name}: ${err.message})`);
      continue;
    }
    const allNeedles = [
      { needle: PERMISSION_NEEDLE, why: 'REQUEST_INSTALL_PACKAGES present outside (or inside) the manifest — a dependency or code regression' },
      ...MARKERS,
      ...PHRASE_MARKERS,
    ];
    for (const { needle, why } of allNeedles) {
      if (content.toString('latin1').includes(needle)) {
        violations.push({ where: `${aabPath} :: ${entry.name}`, needle, why });
      }
    }
  }
  return violations;
}

// ─── Check 2: a web export / synced asset tree ─────────────────────────────

function walkFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) out.push(...walkFiles(p));
    else out.push(p);
  }
  return out;
}

function verifyWebBundle(bundleDir) {
  if (!existsSync(bundleDir)) {
    console.error(`VERIFY-PLAY-BUNDLE: web bundle dir not found: ${bundleDir}`);
    process.exit(2);
  }
  console.log(`VERIFY-PLAY-BUNDLE: scanning web bundle ${bundleDir}`);
  const files = walkFiles(bundleDir);
  console.log(`  ${files.length} files scanned`);
  const violations = [];
  for (const file of files) {
    let content;
    try {
      content = readFileSync(file);
    } catch {
      continue;
    }
    for (const { needle, why } of [...MARKERS, ...PHRASE_MARKERS]) {
      if (content.toString('latin1').includes(needle)) {
        violations.push({ where: file, needle, why });
      }
    }
  }
  return violations;
}

// ─── Main ───────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const aabIdx = args.indexOf('--aab');
const webIdx = args.indexOf('--web-bundle');
if (aabIdx === -1 && webIdx === -1) {
  console.error('Usage: node scripts/verify-play-bundle.mjs --aab <file.aab> [--web-bundle <dir>] | --web-bundle <dir>');
  process.exit(2);
}

let violations = [];
if (aabIdx !== -1) violations.push(...verifyAab(args[aabIdx + 1]));
if (webIdx !== -1) violations.push(...verifyWebBundle(args[webIdx + 1]));

if (violations.length > 0) {
  console.error('');
  console.error('══════════════════════════════════════════════════════════');
  console.error('  ❌ GOOGLE PLAY COMPLIANCE VIOLATION — this bundle MUST NOT be uploaded.');
  console.error('');
  const seen = new Set();
  for (const v of violations) {
    const key = `${v.where}|${v.needle}`;
    if (seen.has(key)) continue;
    seen.add(key);
    console.error(`  ✗ ${v.where}`);
    console.error(`      marker : ${v.needle}`);
    console.error(`      reason : ${v.why}`);
  }
  console.error('');
  console.error('  Fix: the play web export must be built with BLASTI_EDITION=play');
  console.error('  (next.config PLAY_EDITION_ALIASES stubs every payment/update module)');
  console.error('  and the play Gradle flavor must be used (no REQUEST_INSTALL_PACKAGES —');
  console.error('  src/play/AndroidManifest.xml force-removes it).');
  console.error('  See apps/mobile/android/PERMISSIONS.md.');
  console.error('══════════════════════════════════════════════════════════');
  process.exit(1);
}

console.log('');
console.log('  ✅ GOOGLE PLAY COMPLIANCE VERIFIED');
console.log('     • no REQUEST_INSTALL_PACKAGES anywhere in the bundle');
console.log('     • no advertising ID in the manifest (AD_ID / AdServices — "No" declaration)');
console.log('     • no payment-engine code (chargily checkout / settle / deep link)');
console.log('     • no client self-update engine (updates are Google-Play-managed)');
console.log('     • no deleted "payments unavailable" phrases (0.7.18 wording ban)');
console.log('');
