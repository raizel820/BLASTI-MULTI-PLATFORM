#!/usr/bin/env node
/**
 * Cross-platform Gradle wrapper runner.
 *
 * `./gradlew` (POSIX shell script) does not exist as an executable on
 * Windows — it needs `gradlew.bat`. This helper picks the right launcher
 * for the current OS so npm/bun scripts stay identical on Linux and
 * Windows:
 *
 *   node scripts/gradle.js assembleDebug
 *   node scripts/gradle.js assembleRelease
 *
 * Always targets apps/mobile/android regardless of the caller's CWD.
 *
 * Task 52 additions (so `bun run mobile:apk:debug` works from a plain terminal,
 * without opening Android Studio first):
 *   • Auto-detects JAVA_HOME (Android Studio's bundled JBR → system JDKs)
 *   • Auto-detects the Android SDK and writes local.properties if missing
 *   • On success, copies the APK to the repo root as
 *       BLASTI-v<versionName>-<variant>.apk
 *     and prints the full path + install instructions.
 *
 * 0.6.133 — ANDROID APP BUNDLE (AAB) support:
 *   • `node scripts/gradle.js bundleRelease` (also bundleDebug) builds the
 *     signed Android App Bundle — the Play-Store upload format.
 *   • On success the AAB is copied to the repo root as
 *       BLASTI-v<versionName>-<variant>.aab
 *   • Before every build the ACTIVE SIGNING KEY is reported (uploaded key
 *     from Public Apps Settings → App Signing, CI env override, or the
 *     stable distribution keystore) so "was this AAB signed, and with
 *     which key?" always has an obvious answer in the build output.
 *
 * 0.6.135 — EDITION GATE (Google Play Payments policy):
 *   The AAB (Play) and the release APK (website) are now DIFFERENT products:
 *     • bundle*  (AAB)   → requires the PLAY edition export (in-app payments
 *                          stripped: no checkout dialog, no purchase CTAs, no
 *                          external payment links — subscriptions/SMS/hardware
 *                          become read-only).
 *     • assembleRelease (APK) → requires the DIRECT edition export (payments
 *                          fully enabled — this is the distribution users pay
 *                          through).
 *   gradle.js verifies apps/web/out/blasti-edition.json (baked by
 *   next.config.ts on every web build) and REFUSES to start a Gradle run when
 *   edition and task disagree. bundle* + assemble* in ONE invocation is no
 *   longer possible — build the pair via `bun run mobile:release:pair` /
 *   `build:android:pair` (two exports) or the server-side builder, which
 *   runs the two passes automatically.
 */
'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const args = process.argv.slice(2);
const ROOT = path.resolve(__dirname, '..');
const androidDir = path.join(ROOT, 'apps', 'mobile', 'android');
const isWindows = process.platform === 'win32';

function log(msg) { console.log(`[gradle] ${msg}`); }
function warn(msg) { console.warn(`[gradle] ${msg}`); }
function die(msg) {
  console.error(`[gradle] ${msg}`);
  process.exit(1);
}

if (!fs.existsSync(androidDir)) {
  die(`Android project directory not found: ${androidDir}`);
}

const launcher = isWindows ? 'gradlew.bat' : path.join(androidDir, 'gradlew');
if (!fs.existsSync(isWindows ? path.join(androidDir, 'gradlew.bat') : launcher)) {
  die(`Gradle wrapper not found: ${launcher}`);
}

// ─── Self-healing exec bit (CI safety) ───────────────────────────────────────
// Repos committed from Windows often lose the executable bit on `gradlew`
// (stored as git mode 100644) — on Linux/macOS the spawn then dies with
// EACCES: "Failed to start Gradle: spawn …/gradlew EACCES". Restore +x here
// so the wrapper always starts, even from a fresh Windows-touched clone.
if (!isWindows) {
  try {
    fs.chmodSync(launcher, 0o755);
    log('Ensured gradlew is executable (+x).');
  } catch (err) {
    warn(`Could not set gradlew executable bit (${err.message})`);
  }
}

// ─── Java (JAVA_HOME) detection ──────────────────────────────────────────────
// Gradle needs a JDK. Android Studio ships a private one (jbr) — prefer it so
// users who installed Android Studio never have to configure anything.

function isJavaHome(dir) {
  if (!dir) return false;
  try {
    const bin = path.join(dir, 'bin');
    return fs.existsSync(path.join(bin, isWindows ? 'java.exe' : 'java'));
  } catch { return false; }
}

function listDirs(base, prefix) {
  try {
    return fs.readdirSync(base)
      .filter((d) => d.startsWith(prefix))
      .sort()
      .reverse() // prefer the highest version
      .map((d) => path.join(base, d));
  } catch { return []; }
}

function detectJavaHome() {
  if (isJavaHome(process.env.JAVA_HOME)) {
    log(`Using JAVA_HOME from environment: ${process.env.JAVA_HOME}`);
    return process.env.JAVA_HOME;
  }

  const candidates = [];
  if (isWindows) {
    candidates.push(
      'C:\\Program Files\\Android\\Android Studio\\jbr',
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Android Studio', 'jbr'),
      'C:\\Program Files\\Android\\Android Studio Preview\\jbr'
    );
    candidates.push(...listDirs('C:\\Program Files\\Java', 'jdk'));
    candidates.push(...listDirs('C:\\Program Files\\Eclipse Adoptium', 'jdk'));
    candidates.push(...listDirs('C:\\Program Files\\Microsoft', 'jdk'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Android Studio.app/Contents/jbr/Contents/Home');
    candidates.push(...listDirs('/Library/Java/JavaVirtualMachines', 'jdk')
      .map((d) => path.join(d, 'Contents', 'Home')));
  } else {
    candidates.push(...listDirs('/usr/lib/jvm', 'android-studio'));
    candidates.push(...listDirs('/usr/lib/jvm', 'java-'));
  }

  const found = candidates.find((c) => c && isJavaHome(c));
  if (!found) return null;
  log(`Detected Java at: ${found}`);
  return found;
}

// ─── Android SDK detection (+ local.properties) ──────────────────────────────

function looksLikeSdk(dir) {
  if (!dir) return false;
  try {
    return ['platform-tools', 'platforms', 'build-tools'].some(
      (sub) => fs.existsSync(path.join(dir, sub))
    );
  } catch { return false; }
}

function detectSdkDir() {
  const localProps = path.join(androidDir, 'local.properties');
  if (fs.existsSync(localProps)) {
    // Already configured (Android Studio writes this file) — trust it.
    const content = fs.readFileSync(localProps, 'utf8');
    const m = content.match(/sdk\.dir\s*=\s*(.+)/);
    if (m) {
      log(`Using SDK from local.properties: ${m[1].trim()}`);
      return m[1].trim().replace(/\\\\/g, '\\');
    }
  }

  if (looksLikeSdk(process.env.ANDROID_HOME)) return process.env.ANDROID_HOME;
  if (looksLikeSdk(process.env.ANDROID_SDK_ROOT)) return process.env.ANDROID_SDK_ROOT;

  const candidates = [];
  if (isWindows) {
    candidates.push(path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk'));
    candidates.push(path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Android', 'Sdk'));
  } else if (process.platform === 'darwin') {
    candidates.push(path.join(os.homedir(), 'Library', 'Android', 'sdk'));
  } else {
    candidates.push(path.join(os.homedir(), 'Android', 'Sdk'));
  }

  return candidates.find((c) => c && looksLikeSdk(c)) || null;
}

function ensureSdk() {
  const sdk = detectSdkDir();
  if (!sdk) {
    die(
      'Android SDK not found.\n' +
      '  Install Android Studio (https://developer.android.com/studio) — it bundles the SDK —\n' +
      '  or set the ANDROID_HOME environment variable to your SDK folder\n' +
      '  (default Windows location: %LOCALAPPDATA%\\Android\\Sdk).'
    );
  }
  if (!looksLikeSdk(process.env.ANDROID_HOME) && !looksLikeSdk(process.env.ANDROID_SDK_ROOT)) {
    // Persist the location so Gradle/Android Studio both agree on it.
    const localProps = path.join(androidDir, 'local.properties');
    if (!fs.existsSync(localProps)) {
      const escaped = sdk.replace(/\\/g, '/');
      fs.writeFileSync(localProps, `sdk.dir=${escaped}\n`);
      log(`Wrote ${localProps} (sdk.dir=${escaped})`);
    }
  }
  return sdk;
}

// ─── APK reporting ───────────────────────────────────────────────────────────

function readVersionName() {
  try {
    const gradle = fs.readFileSync(path.join(androidDir, 'app', 'build.gradle'), 'utf8');
    const m = gradle.match(/versionName\s+"([^"]+)"/);
    if (m) return m[1];
  } catch { /* fall through */ }
  return '1.0.0';
}

// ─── Version sync safety net ─────────────────────────────────────────────────
// "I bumped package.json but the APK is still named with the old version" —
// the APK name comes from build.gradle versionName, NOT from package.json.
// Before every Gradle run, sync versionName (+ derived versionCode) from
// apps/mobile/package.json — THE mobile source of truth — into build.gradle,
// so a manual package.json-only bump can never produce a stale-named APK.
// The canonical way to bump everything at once is:  bun run version:set x.y.z
function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'apps', 'mobile', 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version)) return pkg.version;
  } catch { /* unreadable — keep build.gradle as-is */ }
  return null;
}

/** Deterministic, always-monotonic Android versionCode: major*1e6 + minor*1e3 + patch. */
function versionCodeFrom(version) {
  const [maj = '0', min = '0', pat = '0'] = String(version).split('-')[0].split('.');
  return Number(maj) * 1_000_000 + Number(min) * 1_000 + Number(pat);
}

function syncGradleVersionFromPackage() {
  const pkgVersion = readPackageVersion();
  if (!pkgVersion) return; // no readable package.json — never guess
  const gradlePath = path.join(androidDir, 'app', 'build.gradle');
  let src = '';
  try { src = fs.readFileSync(gradlePath, 'utf8'); } catch { return; }
  const m = src.match(/versionName\s+"([^"]+)"/);
  if (!m || m[1] === pkgVersion) return; // in sync (or unparseable) — untouched

  const code = versionCodeFrom(pkgVersion);
  const prevCode = (src.match(/versionCode\s+(\d+)/) || [])[1];
  const updated = src
    .replace(/versionName\s+"[^"]*"/, `versionName "${pkgVersion}"`)
    .replace(/versionCode\s+\d+/, `versionCode ${code}`);
  try {
    fs.writeFileSync(gradlePath, updated);
    log(`Synced Android version from apps/mobile/package.json: versionName "${m[1]}" → "${pkgVersion}", versionCode ${prevCode || '?'} → ${code}.`);
    log('(package.json is the mobile source of truth — or use `bun run version:set` to bump everywhere at once.)');
  } catch (err) {
    warn(`Could not sync versionName into build.gradle: ${err.message}`);
  }
}

function findArtifacts(dir, ext, out) {
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) findArtifacts(full, ext, out);
      else if (entry.name.endsWith(ext)) out.push(full);
    }
  } catch { /* output dir may not exist */ }
  return out;
}

function findApks(dir, out) {
  return findArtifacts(dir, '.apk', out);
}

// ─── Active signing-key report (0.6.133) ───────────────────────────────────
// Mirrors the EXACT priority app/build.gradle applies:
//   1. uploaded key  — Public Apps Settings → App Signing
//                      (apps/mobile/android/blasti-release-signing.json)
//   2. CI env        — BLASTI_KEYSTORE_PATH + BLASTI_KEYSTORE_PASSWORD
//   3. stable key    — the committed distribution keystore
//   (none of them    → release artifacts come out UNSIGNED)
function signingReport() {
  const releaseOnly = args.some((a) => a === 'bundleRelease' || a === 'assembleRelease');
  const debugIncluded = args.some((a) => a === 'bundleDebug' || a === 'assembleDebug');
  if (!releaseOnly && !debugIncluded) return;

  const cfgPath = path.join(androidDir, 'blasti-release-signing.json');
  let uploaded = null;
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (cfg && cfg.storeFile && fs.existsSync(path.resolve(androidDir, cfg.storeFile))) uploaded = cfg;
  } catch { /* no config / unreadable */ }

  const env = process.env.BLASTI_KEYSTORE_PATH;
  const envOk = env && env.trim() && process.env.BLASTI_KEYSTORE_PASSWORD && fs.existsSync(env);
  const stable = fs.existsSync(path.join(androidDir, 'app', 'blasti-signing.p12'));

  console.log('  Signing key:');
  if (debugIncluded) {
    console.log(`    debug   → ${stable ? 'blasti-signing.p12 (stable distribution key — updates install in place)' : 'unsigned'}`);
  }
  if (releaseOnly) {
    if (uploaded) {
      console.log(`    release → UPLOADED key "${uploaded.originalName || path.basename(String(uploaded.storeFile))}" (alias: ${uploaded.keyAlias || 'blasti'})`);
      console.log('              set from Public Apps Settings → App Signing');
    } else if (envOk) {
      console.log(`    release → CI env keystore ${env} (alias: ${process.env.BLASTI_KEY_ALIAS || 'blasti'})`);
    } else if (stable) {
      console.log('    release → blasti-signing.p12 (stable distribution key — no uploaded key configured)');
    } else {
      console.log('    release → ⚠ UNSIGNED (no signing source at all) — Play Console will reject it');
    }
  }
}

function reportBundle(variant, version) {
  const outDir = path.join(androidDir, 'app', 'build', 'outputs', 'bundle', variant);
  const bundles = findArtifacts(outDir, '.aab', []);
  if (bundles.length === 0) {
    warn(`Build succeeded but no ${variant} AAB was found under ${outDir}`);
    return;
  }
  const aab = bundles.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

  let finalPath = aab;
  try {
    const friendly = path.join(ROOT, `BLASTI-v${version}-${variant}.aab`);
    fs.copyFileSync(aab, friendly);
    finalPath = friendly;
  } catch (err) {
    warn(`Could not copy AAB to the repo root (${err.message}) — using the original path.`);
  }

  console.log('');
  console.log('══════════════════════════════════════════════════════════');
  console.log(`  ✅ BLASTI ${variant.toUpperCase()} AAB built successfully!`);
  console.log('');
  console.log(`  ${finalPath}`);
  console.log('');
  // 0.6.135 — the AAB is ALWAYS the play edition (verified pre-build); state
  // it explicitly so the Play Console upload can't be confused with the APK.
  console.log('  EDITION: PLAY — in-app payments stripped (Google Play policy).');
  console.log('  Users of this bundle pay via the website APK / desktop / web app.');
  console.log('  The Android App Bundle is the Google Play upload format —');
  console.log('  upload it in the Play Console (or distribute it manually;');
  console.log('  sideloading an AAB needs bundletool: build-apks + install-apks).');
  console.log('  It can also be attached to the matching version from');
  console.log('  Admin → Public Apps Settings → Installers (Upload).');
  console.log('══════════════════════════════════════════════════════════');
  console.log('');
}

function reportVariant(variant, version) {
  const outDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', variant);
  const apks = findApks(outDir, []);
  if (apks.length === 0) {
    warn(`Build succeeded but no ${variant} APK was found under ${outDir}`);
    return;
  }
  // Newest (largest mtime) wins — Gradle may keep multiple outputs.
  const apk = apks.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

  let finalPath = apk;
  try {
    const friendly = path.join(ROOT, `BLASTI-v${version}-${variant}.apk`);
    fs.copyFileSync(apk, friendly);
    finalPath = friendly;
  } catch (err) {
    warn(`Could not copy APK to the repo root (${err.message}) — using the original path.`);
  }

  console.log('');
  console.log('══════════════════════════════════════════════════════════');
  console.log(`  ✅ BLASTI ${variant.toUpperCase()} APK built successfully!`);
  console.log('');
  console.log(`  ${finalPath}`);
  console.log('');
  if (variant === 'release') {
    const stable = fs.existsSync(path.join(androidDir, 'app', 'blasti-signing.p12'));
    const uploaded = (() => {
      try {
        const cfg = JSON.parse(fs.readFileSync(path.join(androidDir, 'blasti-release-signing.json'), 'utf8'));
        return !!(cfg && cfg.storeFile && fs.existsSync(path.resolve(androidDir, String(cfg.storeFile))));
      } catch { return false; }
    })();
    if (!stable && !uploaded && !(process.env.BLASTI_KEYSTORE_PATH || '').trim()) {
      console.log('  ⚠️  This RELEASE APK is UNSIGNED (no keystore configured) —');
      console.log('     Android will refuse to install it. Upload a signing key in');
      console.log('     Admin → Public Apps Settings → App Signing, or use the');
      console.log('     debug APK (`bun run mobile:apk:debug`) for on-device testing.');
    }
  } else {
    console.log('  Install it on your phone — pick one:');
    console.log('    1. Copy the APK file to your phone (USB / cloud / chat)');
    console.log('       and tap it (allow "install unknown apps" if asked).');
    console.log('    2. USB debugging connected:  adb install -r "<path>"');
  }
  console.log('');
  console.log('  TIP: uninstall the old BLASTI from the phone first if it');
  console.log('  crashes on launch (signature mismatch between builds).');
  console.log('══════════════════════════════════════════════════════════');
  console.log('');
}

function reportApk() {
  // One invocation may request both tasks (assembleDebug assembleRelease) —
  // report every variant that was actually built.
  const variants = [];
  if (args.includes('assembleDebug')) variants.push('debug');
  if (args.includes('assembleRelease')) variants.push('release');
  if (variants.length === 0) variants.push('debug'); // assembleDefault safety net

  const version = readVersionName();
  for (const variant of variants) reportVariant(variant, version);
}

function reportBundles() {
  const variants = [];
  if (args.includes('bundleDebug')) variants.push('debug');
  if (args.includes('bundleRelease')) variants.push('release');

  const version = readVersionName();
  for (const variant of variants) reportBundle(variant, version);
}

// ─── Export edition gate (0.6.135 — Google Play policy) ────────────────────
// next.config.ts bakes apps/web/out/blasti-edition.json on EVERY web build:
//   { edition: 'play' | 'direct', inAppPaymentsEnabled, version, generatedAt }
//   'play'   → Google Play AAB — payment UI/functions/links stripped.
//   'direct' → website APK / desktop / web — payments fully available.
// The AAB and the release APK are now DIFFERENT products and can never be
// built from the same export: bundle*/AAB requires the play edition,
// assembleRelease requires the direct edition. If the current export carries
// the wrong edition the build REFUSES here with the exact fix — silently
// shipping a payments-enabled AAB to Play (policy rejection) or a
// payments-stripped APK to the website (users with no way to pay) is the
// failure mode this gate exists to prevent.
function readExportEdition() {
  const marker = path.join(ROOT, 'apps', 'web', 'out', 'blasti-edition.json');
  try {
    const data = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (data && (data.edition === 'play' || data.edition === 'direct')) return data.edition;
  } catch { /* missing marker (old export / out/ wiped) → null */ }
  return null;
}

function verifyExportEdition() {
  const wantsPlay = args.includes('bundleRelease') || args.includes('bundleDebug');
  const wantsDirectRelease = args.includes('assembleRelease');
  const wantsDebugApk = args.includes('assembleDebug');
  // Debug APK: local testing only — never distributed, no policy constraint.
  if (!wantsPlay && !wantsDirectRelease) return;

  const edition = readExportEdition();
  const required = wantsPlay ? 'play' : 'direct';
  const tasks = wantsPlay
    ? 'bundle* (the AAB / Google Play artifact)'
    : 'assembleRelease (the website-distributed release APK)';

  if (edition !== required) {
    const found = edition
      ? `the current apps/web/out export is the "${edition}" edition`
      : 'no edition marker was found in apps/web/out (stale or non-editioned export)';
    const fix = wantsPlay
      ? 'bun run mobile:aab:release   (play edition → AAB)'
      : 'bun run mobile:apk:release   (direct/full edition → release APK)';
    die(
      `EXPORT EDITION MISMATCH — refusing to build.\n` +
      `  ${tasks} requires the "${required}" edition, but ${found}.\n` +
      `  Why: the Google Play AAB ships with in-app payments STRIPPED (Play\n` +
      `  policy), while the website release APK keeps payments ENABLED — they\n` +
      `  are built from two different web exports, never one.\n` +
      `  Fix: run:  ${fix}`
    );
  }
  console.log(`[gradle] Export edition verified: "${edition}" (${edition === 'play' ? 'Google Play — in-app payments stripped' : 'full edition — in-app payments enabled'}).`);
  if (wantsDebugApk && edition === 'play') {
    warn('assembleDebug is running on the PLAY edition export — this debug APK has payments stripped too (fine for UI testing, not for payment testing).');
  }
}

// ─── Run Gradle ──────────────────────────────────────────────────────────────

// Version sync FIRST — build.gradle always matches apps/mobile/package.json
// before any Gradle invocation (fixes "old version still in the APK file
// name"). Runs before the JDK/SDK checks so the version fixup is applied
// even when the build environment itself is incomplete.
syncGradleVersionFromPackage();

// Edition gate SECOND — the export must match the requested artifact type
// BEFORE any minutes-long Gradle run starts (see readExportEdition above).
verifyExportEdition();

// Signing-key report BEFORE the JDK/SDK checks — the admin wants to know
// which key signs the build even when the build environment itself is
// incomplete (the SDK error below then explains what else to fix).
signingReport();

const javaHome = detectJavaHome();
if (!javaHome) {
  die(
    'No JDK found.\n' +
    '  Install Android Studio (its bundled Java is detected automatically)\n' +
    '  or install a JDK 17+ and set JAVA_HOME.'
  );
}
ensureSdk();

console.log(`[gradle] cd ${androidDir}`);
console.log(`[gradle] ${isWindows ? 'gradlew.bat' : './gradlew'} ${args.join(' ')}`);

// Windows requires shell:true so gradlew.bat resolves. Node warns (DEP0190)
// when an args ARRAY is combined with shell:true, so on Windows we join the
// command into a single string ourselves. The pieces are trusted inputs
// (the constant launcher name and gradle task names — no spaces, no user
// input), so the "unescaped arguments" concern does not apply.
const child = spawn(
  isWindows ? [launcher, ...args].join(' ') : launcher,
  isWindows ? [] : args,
  {
    cwd: androidDir,
    stdio: 'inherit',
    shell: isWindows,
    env: {
      ...process.env,
      JAVA_HOME: javaHome,
      // Make sure Gradle uses THIS Java even if another JDK is first on PATH.
      PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH || ''}`,
    },
  }
);

child.on('exit', (code) => {
  if (code === 0 && args.some((a) => typeof a === 'string' && a.startsWith('assemble'))) {
    reportApk();
  }
  if (code === 0 && args.some((a) => typeof a === 'string' && a.startsWith('bundle'))) {
    reportBundles();
  }
  process.exit(code === null ? 1 : code);
});
child.on('error', (err) => {
  console.error(`[gradle] Failed to start Gradle: ${err.message}`);
  process.exit(1);
});
