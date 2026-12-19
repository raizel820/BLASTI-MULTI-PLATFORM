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
 * 0.6.141 — AAPT2 PROVISIONING SURVIVES A BROKEN / UNIVERSE-LESS APT:
 *   build-1796132874405 (v0.6.140) proved the field case the ladder could
 *   not survive: Ubuntu ARM with universe disabled → "Package
 *   'qemu-user-static' has no installation candidate" AND `apt-get download`
 *   producing no .deb → die() BEFORE Gradle ran. The provisioning ladder now:
 *     • also tries the `qemu-user` package name (the emulator binary ships
 *       there on some releases — the wrapper approach needs no binfmt),
 *     • ENABLES universe automatically (add-apt-repository -y universe,
 *       falling back to an in-place deb822 / one-line sources edit +
 *       apt-get update — backups land as *.blasti-backup),
 *     • fetches the .deb DIRECTLY from the distro pool when the apt lists
 *       are hopeless: a browsable-directory-index scrape picks the newest
 *       matching package (qemu-user-static from deb.debian.org /
 *       ports.ubuntu.com; libc6-amd64-cross, libstdc++6-amd64-cross,
 *       libgcc-s1-amd64-cross likewise), then dpkg -x into the SDK-local
 *       sysroot — no root, no dpkg database, no apt lists required.
 *   Nothing else changed: the qemu wrapper →
 *   -Pandroid.aapt2FromMavenOverride pipeline from 0.6.138/0.6.140 is
 *   untouched, and every candidate is still proven with a real
 *   "aapt2 version" run before Gradle starts.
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
 * 0.6.136 — VPS TOOLCHAIN BOOTSTRAP + POST-BUILD CLEANUP:
 *   A bare VPS has no JDK (→ no keytool either — keytool SHIPS INSIDE the
 *   JDK) and no Android SDK, so the server-side release builder died with
 *   "No JDK found." at build-1796111598988. Two fixes:
 *     1. `bash scripts/setup-android-build-env.sh` (new) installs JDK 17 +
 *        the Android SDK with a no-root fallback and writes
 *        <repoRoot>/.android-env.json — a PATHS-ONLY resolution file this
 *        script (and the API prechecks + keytool verification) read FIRST
 *        when the environment does not already carry JAVA_HOME/ANDROID_HOME
 *        (systemd services have no login shell env). JDK candidates are now
 *        version-aware: AGP 8.13 needs 17+, so an old Java 8 no longer
 *        satisfies the check; every failure message names the exact fix.
 *     2. The server-side builder (app-builds.ts) garbage-collects the build
 *        workspace after EVERY job — success, failure or cancel — keeping
 *        only the signed AAB/APK (already copied into the installer store),
 *        the build log and the Gradle caches.
 *
 * 0.6.137 — JDK 21 + KEYTOOL PRECHECK + SIGNING SECRETS ENCRYPTED AT REST:
 *   The admin installed JDK 21 on the VPS — that is the RIGHT version and it
 *   STAYS: Gradle 8.14.3 runs on Java 17–24 and AGP 8.13.0 requires 17+, so
 *   21 is fully supported (keytool ships INSIDE it — the keystore checker the
 *   App-Signing page needs). Changes:
 *     • the detected JDK's major version is probed (release marker) and
 *       logged; anything 17–24 is accepted, <17 is rejected, >24 warns,
 *     • an explicit keytool PRECHECK runs before Gradle starts (a JRE-only
 *       install has java but no keytool — the build fails with one line
 *       instead of a cryptic signing error),
 *     • when the uploaded signing config carries ENCRYPTED passwords
 *       (enc:v1:… — written by the API since 0.6.137), they are decrypted IN
 *       MEMORY here and passed to Gradle as env vars — the JSON on disk no
 *       longer holds plaintext passwords.
 *
 * 0.6.140 — AAPT2 PROVISIONING FIELD FIX (build-1796129461856 died silently):
 *   every failed apt command now prints its exit code + last output lines
 *   into the build log (0.6.138 swallowed them, so the log could only say
 *   "provisioning failed"); Ubuntu ARM skips the impossible libc6:amd64
 *   multiarch route — ports.ubuntu.com carries NO amd64 packages (those
 *   live on archive.ubuntu.com), so Ubuntu goes straight to the arch:all
 *   cross packages (libc6-amd64-cross / libstdc++6-amd64-cross); new final
 *   fallback extracts the .debs with dpkg -x into an SDK-local sysroot —
 *   no dpkg-database install and no root required; qemu likewise: apt
 *   install → download+extract; a lib64 → lib symlink is ensured in the
 *   sysroot because qemu -L resolves the x86_64 loader through lib64/.
 *   setup-android-build-env.sh pre-provisions the emulation stack at setup
 *   time so a release build never gambles on apt mid-flight.
 *
 * 0.6.138 — ARM64 AAPT2 FIX + SIGNED-ARTIFACT VERIFICATION + SIGNING FIXES:
 *   build-1796118899501 (v0.6.137) failed on the ARM64 VPS at
 *   :app:mergeReleaseResources — Google Maven ships AAPT2 for Linux as an
 *   x86_64-only ELF, the kernel refuses to exec it ("Syntax error: word
 *   unexpected") and the AAPT2 daemon dies. gradle.js now makes the OFFICIAL
 *   x86_64 aapt2 runnable on ARM64 hosts: a native aarch64 aapt2 at
 *   <sdk>/aapt2-arm64/aapt2 is used when placed, an OS binfmt handler is
 *   detected, otherwise qemu-user-static + the x86_64 glibc runtime are
 *   AUTO-PROVISIONED and a wrapper is passed to Gradle as
 *   -Pandroid.aapt2FromMavenOverride. Also:
 *     • every RELEASE artifact is signature-verified before exit 0 (AAB via
 *       keytool -printcert -jarfile, APK via apksigner verify) — an unsigned
 *       artifact now FAILS the build instead of being registered,
 *     • the uploaded keystore is opened with keytool BEFORE the Gradle run
 *       (wrong password/alias = one log line, not a 40-minute dead build),
 *     • keystore hygiene: 0600 on the key file, its config and master key,
 *     • app/build.gradle: bare String(...) calls that made Groovy silently
 *       IGNORE the uploaded signing config are fixed — the uploaded key now
 *       really signs release builds (that JSON was logged "present but
 *       unreadable" in build-1796118899501).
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

const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');

const args = process.argv.slice(2);
const ROOT = path.resolve(__dirname, '..');
const androidDir = path.join(ROOT, 'apps', 'mobile', 'android');
const isWindows = process.platform === 'win32';

// ─── EDITION FLAVOR MAPPING (0.7.05) ────────────────────────────────────────
// app/build.gradle now declares the direct/play product flavors (dimension
// "edition"), so every assemble*/bundle* task is flavor-qualified:
//   bundlePlayRelease       → the Google Play AAB   (no update engine, no
//                             REQUEST_INSTALL_PACKAGES, payments stubbed)
//   assembleDirectRelease   → the website APK       (full edition + update
//                             engine + install permission)
// Every existing caller (npm scripts, the server-side builder in
// apps/api/src/routes/app-builds.ts, CI) still passes the LEGACY task names
// (bundleRelease / assembleRelease / …); the flavor comes from BLASTI_EDITION
// (the same env the web export ran with) and this runner maps the names for
// the Gradle invocation only — all internal gates/reporting below keep using
// the legacy names in `args`.
//
// 0.7.06 FLAVOR-RESOLUTION HARDENING (the CI AAB failure — "EDITION FLAVOR
// MISMATCH … bundleDirectRelease … but the synced web bundle is the 'play'
// edition"): `cross-env BLASTI_EDITION=play` in the npm scripts prefixed ONLY
// the web-export command in the `&&` chain — by the time
// `node scripts/gradle.js bundleRelease` ran, the env var was GONE and the
// runner silently fell back to the direct flavor → bundleDirectRelease → the
// Gradle-side guard refused AFTER 4m20s of compiling. Resolution is now:
//   1. BLASTI_EDITION env (explicit — wins),
//   2. the baked export marker apps/web/out/blasti-edition.json (what the
//      last web export actually produced — the safest fallback, because the
//      flavor MUST match the synced web bundle),
//   3. 'direct' (legacy default when neither exists).
// Plus a FAIL-FAST conflict check: when the env and the export marker
// disagree on an edition-critical task, die HERE (before JDK/SDK detection
// and before Gradle burns minutes on a build the guard will refuse anyway).
const envEdition = String(process.env.BLASTI_EDITION || '').trim().toLowerCase();
const exportEdition = readExportEdition();
const gradleFlavor = (envEdition === 'play' || envEdition === 'direct')
  ? envEdition
  : (exportEdition || 'direct');
const gradleFlavorSource = (envEdition === 'play' || envEdition === 'direct')
  ? 'BLASTI_EDITION env'
  : (exportEdition ? 'apps/web/out/blasti-edition.json (the current export)' : 'legacy default (no BLASTI_EDITION, no export marker)');
const gradleFlavorPascal = gradleFlavor === 'play' ? 'Play' : 'Direct';
function flavorizeGradleTask(task) {
  const m = /^(assemble|bundle)(Debug|Release)$/.exec(String(task));
  return m ? `${m[1]}${gradleFlavorPascal}${m[2]}` : task;
}
const gradleTasks = args.map(flavorizeGradleTask);
log(`Edition flavor: ${gradleFlavor} (from ${gradleFlavorSource}) → ${gradleTasks.join(', ')}`);

// Fail fast on env ↔ export disagreements (release-grade tasks only —
// assembleDebug stays unconstrained, matching verifyExportEdition below).
const editionCriticalTask = args.find((t) => ['bundleRelease', 'bundleDebug', 'assembleRelease'].includes(String(t)));
if (envEdition && exportEdition && envEdition !== exportEdition && editionCriticalTask) {
  die(
    `EDITION CONFLICT — BLASTI_EDITION=${envEdition}, but the current web export (apps/web/out/blasti-edition.json) is the "${exportEdition}" edition, and "${editionCriticalTask}" refuses mismatched pairs.\n` +
    `  Fix: re-run the full npm script (mobile:aab:release / mobile:apk:release / build:android:aab / build:android:release) so the export and the Gradle task are produced from the same BLASTI_EDITION.`
  );
}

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
// 0.6.136: when the environment carries no JAVA_HOME (systemd services,
// cron — no login shell), the PATHS-ONLY .android-env.json written by
// scripts/setup-android-build-env.sh is consulted next. JDK candidates are
// version-ranked: AGP 8.13 requires 17+, so a Java 8 in /usr/lib/jvm is
// picked only as a very last resort (and warned about).

function isJavaHome(dir) {
  if (!dir) return false;
  try {
    const bin = path.join(dir, 'bin');
    return fs.existsSync(path.join(bin, isWindows ? 'java.exe' : 'java'));
  } catch { return false; }
}

/** AGP 8.13 needs JDK 17+ — probe the `release` marker (JAVA_VERSION="17.x"). */
function isJdk17Plus(dir) {
  try {
    const rel = fs.readFileSync(path.join(dir, 'release'), 'utf8');
    const m = rel.match(/JAVA_VERSION="(\d+)/);
    if (m) return Number(m[1]) >= 17;
  } catch { /* no marker — treat as unknown */ }
  return null; // unknown
}

/** Major JDK version from the release marker (21 for JDK 21) — null when unknown. */
function jdkMajorVersion(dir) {
  try {
    const rel = fs.readFileSync(path.join(dir, 'release'), 'utf8');
    const m = rel.match(/JAVA_VERSION="(\d+)/);
    if (m) return Number(m[1]);
  } catch { /* no marker */ }
  return null;
}

/**
 * keytool PRECHECK (0.6.137): the keystore checker the App-Signing page and
 * the signing verification rely on ships INSIDE the JDK. A JRE-only install
 * has bin/java but no bin/keytool — catch that in one line before Gradle
 * burns minutes and dies with a cryptic signing error instead.
 */
function assertKeytool(javaHome) {
  const kt = path.join(javaHome, 'bin', isWindows ? 'keytool.exe' : 'keytool');
  if (fs.existsSync(kt)) {
    log(`keytool available: ${kt}`);
    return;
  }
  die(
    `keytool is NOT available in the detected JDK at ${javaHome}.\n` +
    '  keytool ships INSIDE a full JDK — this looks like a JRE-only install.\n' +
    '  Fix it in ONE command:  bash scripts/setup-android-build-env.sh\n' +
    '  (or install a full JDK 17–24 — e.g. `apt install openjdk-21-jdk-headless` —\n' +
    '   and set JAVA_HOME to it).'
  );
}

/** PATHS-ONLY resolution file written by scripts/setup-android-build-env.sh. */
function readAndroidEnvFile() {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ROOT, '.android-env.json'), 'utf8'));
    return data && typeof data === 'object' ? data : null;
  } catch { return null; }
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

  const envFile = readAndroidEnvFile();
  if (envFile && isJavaHome(envFile.javaHome)) {
    log(`Using JAVA_HOME from .android-env.json (scripts/setup-android-build-env.sh): ${envFile.javaHome}`);
    return String(envFile.javaHome);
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
    // 17+ JDKs first — AGP 8.13 refuses older ones, so they must outrank
    // any cohabiting Java 8/11 in the same directories.
    candidates.push(
      ...listDirs('/usr/lib/jvm', 'java-'),
      ...listDirs('/usr/lib/jvm', 'jdk'),
      ...listDirs('/usr/lib/jvm', 'android-studio'),
      ...listDirs('/opt/java', 'jdk'),
      ...listDirs('/usr/java', 'jdk'),
      ...listDirs(path.join(os.homedir(), '.blasti', 'jdk'), 'jdk'),
      ...listDirs(path.join(os.homedir(), '.sdkman', 'candidates', 'java'), 'current'),
      ...listDirs(path.join(os.homedir(), '.sdkman', 'candidates', 'java'), '17'),
      ...listDirs(path.join(os.homedir(), '.sdkman', 'candidates', 'java'), '21'),
      '/opt/android-studio/jbr',
      '/usr/local/android-studio/jbr',
      ...listDirs('/usr/lib/jvm', 'java-1') // debian alt-name links, last
    );
  }

  const valid = candidates.filter((c) => c && isJavaHome(c));
  const modern = valid.filter((c) => isJdk17Plus(c) === true);
  const unknown = valid.filter((c) => isJdk17Plus(c) === null);
  const chosen = modern[0] || unknown[0] || null;
  if (!chosen) return null;
  if (!modern.length && unknown.length) {
    warn(`No JDK 17+ was found — using ${chosen}. AGP 8.13 requires JDK 17+; an older Java WILL fail the build. Fix: bash scripts/setup-android-build-env.sh`);
  }
  // 0.6.137 — log the exact JDK version so "which Java will this build use?"
  // is answered in the build log itself (JDK 17–24 supported: Gradle 8.14.3
  // runs on 17–24, AGP 8.13 requires 17+; the VPS standard is JDK 21).
  const major = jdkMajorVersion(chosen);
  if (major !== null && major < 17) {
    warn(`Detected JDK ${major} at ${chosen} — AGP 8.13 requires JDK 17+; this Java WILL fail the build.`);
  } else if (major !== null && major > 24) {
    warn(`Detected JDK ${major} at ${chosen} — supported range for Gradle 8.14 is 17–24; a newer Java may fail unexpectedly.`);
  } else {
    log(`Detected JDK ${major !== null ? major : '(version unknown)'} at: ${chosen}`);
  }
  return chosen;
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

  // 0.6.136 — PATHS-ONLY env file written by scripts/setup-android-build-env.sh.
  const envFile = readAndroidEnvFile();
  if (envFile && looksLikeSdk(envFile.androidHome)) {
    log(`Using Android SDK from .android-env.json (scripts/setup-android-build-env.sh): ${envFile.androidHome}`);
    return String(envFile.androidHome);
  }

  const candidates = [];
  if (isWindows) {
    candidates.push(path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk'));
    candidates.push(path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Android', 'Sdk'));
  } else if (process.platform === 'darwin') {
    candidates.push(path.join(os.homedir(), 'Library', 'Android', 'sdk'));
  } else {
    candidates.push(path.join(os.homedir(), 'Android', 'Sdk'));
    // 0.6.136 — the setup script's default install location + server conventions.
    candidates.push(path.join(os.homedir(), '.blasti', 'android-sdk'));
    candidates.push('/opt/android-sdk');
    candidates.push('/usr/local/android-sdk');
  }

  return candidates.find((c) => c && looksLikeSdk(c)) || null;
}

function ensureSdk() {
  const sdk = detectSdkDir();
  if (!sdk) {
    die(
      'Android SDK not found.\n' +
      '  Fix it in ONE command:  bash scripts/setup-android-build-env.sh\n' +
      '  (installs cmdline-tools + platform-tools + android-36 + build-tools into\n' +
      '   ~/.blasti/android-sdk — no root required), or set ANDROID_HOME to an\n' +
      '   existing SDK folder.'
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

// ─── Signing secrets: encrypted-at-rest support (0.6.137) ────────────────────
// The API (apps/api/src/lib/signing-config.ts) stores the uploaded keystore's
// passwords AES-256-GCM-ENCRYPTED inside blasti-release-signing.json
// ("enc:v1:<iv>:<ciphertext>:<tag>" — the master key lives OUTSIDE the repo
// at ~/.blasti/signing-master.key, 0600). Gradle's JsonSlurper can only read
// PLAINTEXT, so this script decrypts IN MEMORY and passes the secrets as
// env vars (build.gradle's uploaded signingConfig falls back to them when
// the JSON has no plaintext password fields). Same wire format, same master
// key precedence as the API — the two implementations MUST stay in sync.
function signingMasterKey() {
  const envKey = (process.env.BLASTI_SIGNING_MASTER_KEY || '').trim();
  if (/^[0-9a-fA-F]{64}$/.test(envKey)) return Buffer.from(envKey, 'hex');
  try {
    const masterPath = path.join(os.homedir(), '.blasti', 'signing-master.key');
    const raw = fs.readFileSync(masterPath, 'utf8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(raw)) {
      try { fs.chmodSync(masterPath, 0o600); } catch { /* best-effort hardening */ }
      return Buffer.from(raw, 'hex');
    }
  } catch { /* no master key yet */ }
  return null;
}

function decryptSigningSecret(payload) {
  if (typeof payload !== 'string' || !payload.startsWith('enc:v1:')) return null;
  const parts = payload.split(':'); // enc | v1 | iv | ciphertext | tag
  if (parts.length !== 5) return null;
  const key = signingMasterKey();
  if (!key) {
    warn('Signing passwords are ENCRYPTED in blasti-release-signing.json but no master key was found (~/.blasti/signing-master.key or BLASTI_SIGNING_MASTER_KEY) — the release build cannot sign with the uploaded key.');
    return null;
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[2], 'base64'));
    decipher.setAuthTag(Buffer.from(parts[4], 'base64'));
    const plain = Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()]);
    return plain.toString('utf8');
  } catch {
    warn('Could not decrypt the signing passwords (wrong/corrupt master key?) — the uploaded key cannot sign this build.');
    return null;
  }
}

/**
 * When the uploaded signing config has no PLAINTEXT passwords (v2 encrypted
 * format), resolve them in memory and export the env vars build.gradle's
 * uploaded signingConfig falls back to. Never logs the secret values.
 */
function injectSigningEnvFromConfig() {
  // CI env vars already set → build.gradle priority keeps the uploaded
  // storeFile; passwords fall back to env ONLY when the JSON lacks them, so
  // an explicit CI key still wins on machines where both exist.
  const envReady = process.env.BLASTI_KEYSTORE_PATH && process.env.BLASTI_KEYSTORE_PASSWORD
    && fs.existsSync(String(process.env.BLASTI_KEYSTORE_PATH));
  const cfgPath = path.join(androidDir, 'blasti-release-signing.json');
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { return; }
  if (!cfg || !cfg.storeFile) return;
  const storeAbs = path.resolve(androidDir, String(cfg.storeFile));
  if (!fs.existsSync(storeAbs)) return;

  // 0.6.138 — keystore hygiene (defense in depth): the key material and its
  // machine-local config must never be group/world readable.
  try { fs.chmodSync(storeAbs, 0o600); } catch { /* best effort */ }
  try { fs.chmodSync(cfgPath, 0o600); } catch { /* best effort */ }

  const storePassEnc = typeof cfg.storePasswordEnc === 'string' ? cfg.storePasswordEnc : '';
  const keyPassEnc = typeof cfg.keyPasswordEnc === 'string' ? cfg.keyPasswordEnc : '';
  const legacyPlain = typeof cfg.storePassword === 'string' && cfg.storePassword.length > 0;
  if (legacyPlain || (!storePassEnc && !keyPassEnc)) return; // v1 plaintext (build.gradle reads it) or metadata-only

  const storePassword = decryptSigningSecret(storePassEnc);
  const keyPassword = decryptSigningSecret(keyPassEnc) || storePassword;
  if (!storePassword) return;
  if (!envReady) {
    process.env.BLASTI_KEYSTORE_PATH = storeAbs;
    process.env.BLASTI_KEYSTORE_PASSWORD = storePassword;
    process.env.BLASTI_KEY_ALIAS = String(cfg.keyAlias || 'blasti');
    process.env.BLASTI_KEY_PASSWORD = keyPassword;
    log('Signing passwords decrypted in memory → passed to Gradle via env (never written back to disk in plaintext).');
  }
}

// ─── 0.6.144 — register built artifacts into the API storage bucket ────────
// The admin Storage Manager (and the Public Apps → Installers tab) lists the
// API's storage bucket: STORAGE_ROOT/app-versions/<subpath>/<file> where
// STORAGE_ROOT = $BLASTI_STORAGE_DIR, default <repo>/apps/api/uploads.
// Only TWO flows ever wrote there (the server-side "Build on server" route
// and POST /api/app-versions/upload) — a plain CLI build (`bun run
// mobile:apk:release`) left artifacts in Gradle outputs + the repo root and
// NOTHING appeared in the manager ("release apk and aab files are not
// visible in storage manager"). This copies every finished artifact into the
// bucket using the API's parser convention
//   <platform>-<version>-<timestamp>-<name>
// (apps/api/src/lib/app-version-layout.ts classifyBucketFile) so the file
// shows up — correctly platform-labeled — in BOTH admin views immediately.
// 0.6.147 — CANONICAL TYPE-AWARE LAYOUT (mirror of apps/api/src/lib/
// app-version-layout.ts artifactStorageKey()): the FOLDERS carry
// group + channel + type, so the manager tree separates
//   mobile/release/apk · mobile/debug/apk · mobile/play-store/aab ·
//   mobile/release/patch (deltas) · desktop/installer · desktop/patch
// instead of mixing installers, bundles and patches in one folder.
function storageRootForCli() {
  if (process.env.BLASTI_STORAGE_DIR) return path.resolve(process.env.BLASTI_STORAGE_DIR);
  return path.join(ROOT, 'apps', 'api', 'uploads');
}

function artifactSubpathFor(platform) {
  switch (platform) {
    case 'android': return ['mobile', 'release', 'apk'];
    case 'android-debug': return ['mobile', 'debug', 'apk'];
    case 'android-bundle': return ['mobile', 'play-store', 'aab'];
    case 'ios': return ['mobile', 'release', 'ipa'];
    case 'windows':
    case 'mac':
    case 'linux':
    case 'electron': return ['desktop', 'installer'];
    default: return ['mobile'];
  }
}

function registerArtifactInStorageBucket(platform, version, finalPath) {
  try {
    const bucket = path.join(storageRootForCli(), 'app-versions', ...artifactSubpathFor(platform));
    fs.mkdirSync(bucket, { recursive: true });
    const base = path.basename(finalPath).replace(/[^a-zA-Z0-9._-]/g, '_');
    const target = path.join(bucket, `${platform}-${version}-${Date.now()}-${base}`);
    fs.copyFileSync(finalPath, target);
    console.log(`  Registered into the app storage bucket:`);
    console.log(`    ${target}`);
    console.log('  → visible under Admin → Database & Storage → Storage Manager');
    console.log(`    (app-versions/${artifactSubpathFor(platform).join('/')}) and Admin → Public Apps Settings → Installers.`);
  } catch (err) {
    warn(`Could not register the artifact into the storage bucket (${err.message}).`);
  }
}

// ─── Unsigned-release escape hatch (0.6.154) ───────────────────────────────
// The release pair is now built by GitHub Actions (build-installers.yml →
// job mobile-release): CI HIDES the committed stable keystore so Gradle has
// NO signing source and emits UNSIGNED artifacts — the BLASTI VPS then signs
// them with the real release key (apps/api/src/lib/release-signing.ts),
// resource-limited. This module's own "an unsigned release must fail the
// build" gate (0.6.138) would kill that CI job, so the env var below is the
// explicit CI-only opt-out. It ONLY skips the release signature gates —
// everything else (edition-marker verification, version sync, keytool
// prechecks) still applies, and the hatch is NOT set for local/VPS builds
// where an unsigned release stays a hard failure.
function unsignedReleaseAllowed() {
  const v = String(process.env.BLASTI_ALLOW_UNSIGNED_RELEASE || '').trim().toLowerCase();
  return v === '1' || v === 'true';
}

function reportBundle(variant, version) {
  // 0.7.05 — flavor-qualified bundle output. Gradle's AAB output folder is
  // app/build/outputs/bundle/<flavor><Variant> with the flavor name
  // camelCased lowercase-first: playRelease / directRelease.
  const outDir = path.join(androidDir, 'app', 'build', 'outputs', 'bundle', `${gradleFlavor}${variant === 'debug' ? 'Debug' : 'Release'}`);
  const bundles = findArtifacts(outDir, '.aab', []);
  if (bundles.length === 0) {
    warn(`Build succeeded but no ${variant} AAB was found under ${outDir}`);
    return;
  }
  const aab = bundles.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

  // 0.6.138 — prove the release AAB really is signed BEFORE gradle.js can
  // exit 0 (an ignored signing config used to produce unsigned artifacts).
  // 0.6.143 — AND prove it was signed with the EXPECTED key.
  if (variant === 'release') {
    const sig = verifyReleaseSignature('aab', aab);
    if (sig.ok) {
      console.log(`  Signature: VERIFIED via ${sig.tool}.`);
    } else if (unsignedReleaseAllowed()) {
      console.warn('  ⚠ BLASTI_ALLOW_UNSIGNED_RELEASE=1 — UNSIGNED release AAB accepted (CI → VPS signing pipeline: GitHub Actions builds unsigned, the BLASTI VPS signs with the release key).');
    } else {
      verificationFailed = true;
      console.error(`  UNSIGNED/invalid release AAB — ${sig.tool} failed${sig.detail ? ` (${sig.detail})` : ''}.`);
      console.error('  The build is failed so an unsigned bundle can never be registered or distributed.');
    }
    const keyFailure = checkSignedWithCorrectKey('aab', 'Release AAB', sig);
    if (keyFailure) {
      verificationFailed = true;
      console.error(keyFailure);
    }
  }

  let finalPath = aab;
  try {
    const friendly = path.join(ROOT, `BLASTI-v${version}-${variant}.aab`);
    fs.copyFileSync(aab, friendly);
    finalPath = friendly;
  } catch (err) {
    warn(`Could not copy AAB to the repo root (${err.message}) — using the original path.`);
  }

  // 0.7.07 — GOOGLE PLAY COMPLIANCE GATE (play flavor only): the produced AAB
  // is scanned BEFORE it is registered/distributed. A play bundle carrying
  // REQUEST_INSTALL_PACKAGES (own manifest regression or a dependency that
  // declares it) or real payment/self-update engine code (a missed play
  // stub alias) FAILS the build right here instead of at Google Play Console
  // days later. The verifier is dependency-free (minimal zip reader).
  if (gradleFlavor === 'play') {
    console.log('');
    console.log('  Google Play compliance gate (verify-play-bundle)…');
    const verify = spawnSync(
      process.execPath,
      [path.join(ROOT, 'scripts', 'verify-play-bundle.mjs'), '--aab', finalPath],
      { stdio: 'inherit' },
    );
    if (verify.status !== 0) {
      verificationFailed = true;
      console.error('  Play-compliance verifier FAILED — treat this AAB as non-distributable.');
      if (variant === 'release' || variant === 'debug') {
        // The artifact is NOT registered into the storage bucket below
        // (verificationFailed guard) and gradle.js exits non-zero.
        console.error('  Fix the play edition exclusions and rebuild — see scripts/verify-play-bundle.mjs.');
      }
    } else {
      console.log('  Play-compliance verifier passed.');
    }
  }

  // 0.6.144 — make the bundle visible in the admin Storage Manager +
  // Installers tab (the CLI build path never wrote into the storage bucket).
  // A release bundle that FAILED signature/key verification is NOT registered
  // — same policy as the API upload gate (an unverifiable artifact must not
  // become a distributable installer).
  if (!(variant === 'release' && verificationFailed)) {
    registerArtifactInStorageBucket('android-bundle', version, finalPath);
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
  console.log('  sideloading: convert it to a universal APK — Admin → Public Apps');
  console.log('  Settings → Installers → AAB → APK conversion).');
  console.log('  It can also be attached to the matching version from');
  console.log('  Admin → Public Apps Settings → Installers (Upload).');
  console.log('══════════════════════════════════════════════════════════');
  console.log('');
}

function reportVariant(variant, version) {
  // 0.7.05 — flavor-qualified APK output: app/build/outputs/apk/<flavor>/<variant>/
  const outDir = path.join(androidDir, 'app', 'build', 'outputs', 'apk', gradleFlavor, variant);
  const apks = findApks(outDir, []);
  if (apks.length === 0) {
    warn(`Build succeeded but no ${variant} APK was found under ${outDir}`);
    return;
  }
  // Newest (largest mtime) wins — Gradle may keep multiple outputs.
  const apk = apks.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];

  // 0.6.138 — same proof for the release APK (v1/v2/v3 via apksigner).
  // 0.6.143 — AND proof it was signed with the EXPECTED key (fingerprint match
  // against the keystore build.gradle actually used for this build).
  if (variant === 'release') {
    const sig = verifyReleaseSignature('apk', apk);
    if (sig.ok) {
      console.log(`  Signature: VERIFIED via ${sig.tool}.`);
    } else if (unsignedReleaseAllowed()) {
      console.warn('  ⚠ BLASTI_ALLOW_UNSIGNED_RELEASE=1 — UNSIGNED release APK accepted (CI → VPS signing pipeline: GitHub Actions builds unsigned, the BLASTI VPS signs with the release key).');
    } else {
      verificationFailed = true;
      console.error(`  UNSIGNED/invalid release APK — ${sig.tool} failed${sig.detail ? ` (${sig.detail})` : ''}.`);
      console.error('  The build is failed so an unsigned APK can never be registered or distributed.');
    }
    const keyFailure = checkSignedWithCorrectKey('apk', 'Release APK', sig);
    if (keyFailure) {
      verificationFailed = true;
      console.error(keyFailure);
    }
  }

  let finalPath = apk;
  try {
    const friendly = path.join(ROOT, `BLASTI-v${version}-${variant}.apk`);
    fs.copyFileSync(apk, friendly);
    finalPath = friendly;
  } catch (err) {
    warn(`Could not copy APK to the repo root (${err.message}) — using the original path.`);
  }

  // 0.6.144 — same storage-bucket registration for APKs (debug builds use the
  // dedicated 'android-debug' platform label so the Installers tab parses
  // them separately from release installers).
  if (!(variant === 'release' && verificationFailed)) {
    registerArtifactInStorageBucket(variant === 'debug' ? 'android-debug' : 'android', version, finalPath);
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

// ─── ARM64 (aarch64) AAPT2 compatibility (0.6.138) ───────────────────────
// build-1796118899501 (v0.6.137) died at :app:mergeReleaseResources on the
// ARM64 VPS with:
//   "AAPT2 aapt2-8.13.0-…-linux Daemon #0: Daemon startup failed"
//   "…/aapt2: 1: Syntax error: word unexpected (expecting \")\")"
// ROOT CAUSE: Google's Maven ships AAPT2 for the `linux` classifier as an
// x86_64 ELF ONLY. The VPS is ARM64 (aarch64) — the kernel refuses to exec
// it, the shell tries to parse the binary as a script, and the AAPT2 daemon
// dies. Google publishes no official aarch64 AAPT2, so this script makes the
// OFFICIAL x86_64 binary runnable on ARM64, trying in order:
//   1. a native aarch64 AAPT2 pre-placed at <sdk>/aapt2-arm64/aapt2,
//   2. an x86_64 AAPT2 that already executes (binfmt_misc + qemu registered),
//   3. AUTO-PROVISION (0.6.140 ladder, with FULL apt diagnostics in the log):
//      qemu-x86_64:    apt install qemu-user-static → apt download + dpkg -x
//                      into <sdk>/aapt2-emul/qemu (no dpkg database needed),
//      x86_64 runtime: multiarch libc6:amd64 (DEBIAN only — deb.debian.org
//                      serves amd64; Ubuntu ports does NOT, so libc6:amd64
//                      can never resolve there) → arch:all cross packages
//                      libc6-amd64-cross + libstdc++6-amd64-cross → apt
//                      download + dpkg -x into an SDK-local sysroot,
//      and pass Gradle -Pandroid.aapt2FromMavenOverride=<wrapper> — a tiny
//      sh wrapper that exec's qemu-x86_64(-static) with the official Maven
//      AAPT2 (exact AGP version, extracted with the JDK's jar tool) or the
//      build-tools aapt2.
// Everything provisioned lives OUTSIDE the repo (inside the Android SDK dir)
// and every candidate is proven with a real `aapt2 version` run BEFORE Gradle
// starts. Signing material is never touched.
// FIELD NOTE (build-1796129461856, v0.6.139): the first ladder failed
// SILENTLY — apt output was swallowed, so the log only said "failed". Every
// failed apt command now prints its last output lines, and Ubuntu hosts
// skip the impossible multiarch route up front.

let verificationFailed = false;
let resolvedJavaHome = null;
let resolvedSdkDir = null;

/** Run a tool synchronously; never throws — callers inspect status/output. */
function runTool(cmd, toolArgs, opts = {}) {
  try {
    return spawnSync(cmd, toolArgs, {
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 16 * 1024 * 1024,
      ...opts,
    });
  } catch (err) {
    return { status: -1, stdout: '', stderr: String((err && err.message) || err), error: err };
  }
}

function detectHostArch() {
  const r = runTool('uname', ['-m'], { timeout: 5000 });
  const m = (r.stdout || '').trim();
  if (m) return m; // aarch64 | x86_64 | armv7l | …
  return process.arch === 'arm64' ? 'aarch64' : process.arch;
}

/** `aapt2 version` — the universal "this binary actually runs here" probe. */
function canExecuteTool(file) {
  if (!file || !fs.existsSync(file)) return false;
  const r = runTool(file, ['version']);
  return r.status === 0;
}

/** Numeric-aware build-tools version compare ("35.0.0" > "9.0.0"). */
function newerVersionDir(a, b) {
  const pa = path.basename(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = path.basename(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Newest <sdk>/build-tools/[version]/aapt2 or apksigner (highest version first). */
function newestBuildToolsBinary(sdk, name) {
  const dirs = listDirs(path.join(sdk, 'build-tools'), '').sort(newerVersionDir);
  for (const dir of dirs) {
    const bin = path.join(dir, name);
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

function gradleUserHome() {
  return process.env.GRADLE_USER_HOME || path.join(os.homedir(), '.gradle');
}

/** Newest Google Maven AAPT2 jar (exact AGP version) in the Gradle cache. */
function newestMavenAapt2Jar() {
  const base = path.join(
    gradleUserHome(),
    'caches', 'modules-2', 'files-2.1',
    'com.android.tools.build', 'aapt2',
  );
  const jars = [];
  findArtifacts(base, '.jar', jars);
  const linux = jars.filter((j) => /aapt2-[\d.]+-\d+-linux\.jar$/.test(path.basename(j)));
  if (linux.length === 0) return null;
  return linux.sort((a, b) => {
    try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs; } catch { return 0; }
  })[0];
}

/** Extract the x86_64 aapt2 binary from the Maven jar (JDK jar tool). */
function extractMavenAapt2(jarPath, javaHome, sdk) {
  const destDir = path.join(sdk, 'aapt2-x86_64');
  try {
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.mkdirSync(destDir, { recursive: true });
  } catch { return null; }
  const jarTool = path.join(javaHome, 'bin', isWindows ? 'jar.exe' : 'jar');
  const r = runTool(jarTool, ['xf', jarPath], { cwd: destDir, timeout: 120000 });
  const bin = path.join(destDir, 'aapt2');
  if (r.status !== 0 || !fs.existsSync(bin)) return null;
  try { fs.chmodSync(bin, 0o755); } catch { /* best effort */ }
  return bin;
}

function findQemuX64(sdk) {
  for (const name of ['qemu-x86_64-static', 'qemu-x86_64']) {
    const r = runTool('which', [name], { timeout: 5000 });
    const p = (r.stdout || '').trim().split('\n')[0];
    if (p && fs.existsSync(p)) return p;
  }
  const paths = ['/usr/bin/qemu-x86_64-static', '/usr/bin/qemu-x86_64', '/usr/local/bin/qemu-x86_64-static'];
  if (sdk) {
    // 0.6.141 — BOTH names: modern Debian/Ubuntu qemu-user-static is a
    // shim package (qemu-x86_64-static → symlink → qemu-x86_64 from the
    // qemu-user package), while older releases ship real static binaries.
    paths.push(path.join(sdk, 'aapt2-emul', 'qemu', 'usr', 'bin', 'qemu-x86_64-static'));
    paths.push(path.join(sdk, 'aapt2-emul', 'qemu', 'usr', 'bin', 'qemu-x86_64'));
  }
  for (const p of paths) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Where the x86_64 glibc loader lives: '' = system paths, or a -L sysroot. */
function x64LoaderPrefix(sdk) {
  const candidates = [
    { dir: '', ld: '/lib64/ld-linux-x86-64.so.2' },                                          // multiarch
    { dir: '/usr/x86_64-linux-gnu', ld: '/usr/x86_64-linux-gnu/lib/ld-linux-x86-64.so.2' },  // cross packages
    { dir: '/usr/x86_64-linux-gnu', ld: '/usr/x86_64-linux-gnu/lib64/ld-linux-x86-64.so.2' },
  ];
  if (sdk) {
    // SDK-local sysroot laid down by the apt-download + dpkg -x fallback.
    const sys = path.join(sdk, 'aapt2-emul', 'x64-sysroot', 'usr', 'x86_64-linux-gnu');
    candidates.push({ dir: sys, ld: path.join(sys, 'lib', 'ld-linux-x86-64.so.2') });
    candidates.push({ dir: sys, ld: path.join(sys, 'lib64', 'ld-linux-x86-64.so.2') });
  }
  for (const c of candidates) {
    if (fs.existsSync(c.ld)) return c.dir;
  }
  return null; // missing
}

/** Distro id from /etc/os-release ("debian", "ubuntu", …) — '' when unknown. */
function linuxDistroId() {
  try {
    const rel = fs.readFileSync('/etc/os-release', 'utf8');
    const m = rel.match(/^ID=["']?([A-Za-z0-9._-]+)["']?\s*$/m);
    return m ? m[1].toLowerCase() : '';
  } catch { return ''; }
}

function hasCommand(cmd) {
  const r = runTool('sh', ['-c', `command -v ${cmd} >/dev/null 2>&1`], { timeout: 5000 });
  return r.status === 0;
}

function runningAsRoot() {
  return process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() === 0;
}

// ─── apt plumbing with REAL diagnostics (0.6.140) ──────────────────────────
// build-1796129461856 proved "silent failure" is the worst failure mode:
// every apt command's output was swallowed, so the build log could only say
// "provisioning failed". Every apt call now reports its exit code and the
// last output lines. DPkg::Lock::Timeout keeps a concurrently running
// unattended-upgrades from insta-killing the install.

const APT_LOCK_OPTS = ['-o', 'DPkg::Lock::Timeout=300'];

function aptLogTail(r, what) {
  const lines = `${r.stdout || ''}\n${r.stderr || ''}`
    .split('\n').map((l) => l.trim()).filter(Boolean);
  warn(`${what} failed (exit ${r.status}${r.error ? `, ${r.error.message}` : ''}) — last output:`);
  for (const line of lines.slice(-10)) warn(`    | ${line}`);
  if (lines.length === 0) warn('    | (no output captured)');
}

/** One apt-get update per failed install — enough for stale package lists. */
function aptUpdateOnce() {
  const r = runTool('apt-get', ['update', ...APT_LOCK_OPTS], { timeout: 600000 });
  if (r.status !== 0) aptLogTail(r, 'apt-get update');
  return r.status === 0;
}

/** apt-get install with an update+retry pass; false + logged tail on failure. */
function aptInstallLogged(pkgs) {
  const env = { ...process.env, DEBIAN_FRONTEND: 'noninteractive' };
  let r = runTool('apt-get', ['install', '-y', ...APT_LOCK_OPTS, ...pkgs], { env, timeout: 600000 });
  if (r.status !== 0) {
    aptUpdateOnce();
    r = runTool('apt-get', ['install', '-y', ...APT_LOCK_OPTS, ...pkgs], { env, timeout: 600000 });
  }
  if (r.status !== 0) aptLogTail(r, `apt-get install ${pkgs.join(' ')}`);
  else log(`Installed: ${pkgs.join(' ')}`);
  return r.status === 0;
}

/** apt-get download per package (no install, no dpkg database) → .deb paths. */
function aptDownloadEach(pkgs, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const p of pkgs) {
    runTool('apt-get', ['download', p], { cwd: destDir, timeout: 300000 });
  }
  const debs = fs.readdirSync(destDir)
    .filter((f) => f.endsWith('.deb'))
    .map((f) => path.join(destDir, f));
  if (debs.length > 0) {
    log(`Downloaded ${debs.length} .deb package(s) → ${destDir}`);
    return debs;
  }
  aptLogTail(
    { status: 1, stdout: '', stderr: 'apt-get download produced no .deb files (package unknown to the apt lists? universe disabled?)' },
    `apt-get download ${pkgs.join(' ')}`,
  );
  return null;
}

/** dpkg -x — pure archive extraction: no dpkg state, no root required. */
function dpkgExtract(debs, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  let ok = 0;
  for (const deb of debs) {
    const r = runTool('dpkg', ['-x', deb, destDir], { timeout: 120000 });
    if (r.status === 0) ok++;
    else aptLogTail(r, `dpkg -x ${path.basename(deb)}`);
  }
  return ok;
}

// ─── 0.6.141 — direct pool downloads (NO apt lists required) ────────────────
// Field reality (build-1796132874405): the VPS apt lists did not contain
// qemu-user-static AT ALL ("no installation candidate" AND `apt-get download`
// produced no .deb — universe disabled on Ubuntu ARM). Instead of trusting
// the apt lists, the last-resort route fetches the .deb STRAIGHT from the
// distro archive: every Debian/Ubuntu pool serves a browsable directory
// index, and qemu-user-static / the amd64 cross libc have stable filenames
// we can scrape and version-pick without any metadata.

const DEB_POOL_SOURCES = {
  // All paths below verified against the live archives (0.6.141):
  //   deb.debian.org …/q/qemu/                → qemu-user-static_*_arm64.deb   (5 hits)
  //   deb.debian.org …/c/cross-toolchain-base/ → libc6-amd64-cross_*_all.deb    (4 hits)
  //   deb.debian.org …/g/gcc-14-cross/         → libstdc++6-amd64-cross + libgcc-s1-amd64-cross (all arch)
  //   ports.ubuntu.com …/universe/q/qemu/       → qemu-user-static_*_arm64.deb   (19 hits)
  //   ports.ubuntu.com …/universe/c/cross-toolchain-base/ → libc6-amd64-cross_*_all.deb
  //   ports.ubuntu.com …/universe/g/gcc-14-cross/         → libstdc++6-amd64-cross + libgcc-s1
  debian: {
    qemu: ['https://deb.debian.org/debian/pool/main/q/qemu/'],
    // libc6-amd64-cross comes from the cross-toolchain-base source — NOT glibc.
    glibc: ['https://deb.debian.org/debian/pool/main/c/cross-toolchain-base/'],
    // libstdc++6-amd64-cross and libgcc-s1-amd64-cross come from gcc-N-cross
    // (gcc-14 on current releases; 13/12 for older ones).
    gcc: [
      'https://deb.debian.org/debian/pool/main/g/gcc-14-cross/',
      'https://deb.debian.org/debian/pool/main/g/gcc-13-cross/',
      'https://deb.debian.org/debian/pool/main/g/gcc-12-cross/',
    ],
  },
  ubuntu: {
    qemu: [
      'https://ports.ubuntu.com/ubuntu-ports/pool/universe/q/qemu/',
      'https://ports.ubuntu.com/ubuntu-ports/pool/main/q/qemu/',
    ],
    glibc: [
      'https://ports.ubuntu.com/ubuntu-ports/pool/universe/c/cross-toolchain-base/',
      'https://ports.ubuntu.com/ubuntu-ports/pool/main/c/cross-toolchain-base/',
    ],
    gcc: [
      'https://ports.ubuntu.com/ubuntu-ports/pool/universe/g/gcc-14-cross/',
      'https://ports.ubuntu.com/ubuntu-ports/pool/universe/g/gcc-13-cross/',
      'https://ports.ubuntu.com/ubuntu-ports/pool/universe/g/gcc-12-cross/',
    ],
  },
};

function httpFetchText(url) {
  for (const [cmd, args] of [
    ['curl', ['-fsSL', '--max-time', '60', url]],
    ['wget', ['-qO-', '--timeout=60', url]],
  ]) {
    if (!hasCommand(cmd)) continue;
    const r = runTool(cmd, args, { timeout: 90000 });
    if (r.status === 0 && (r.stdout || '').trim()) return r.stdout;
  }
  return null;
}

function httpDownloadTo(url, destFile) {
  log(`Downloading ${path.basename(destFile)} from the distro pool…`);
  for (const [cmd, args] of [
    ['curl', ['-fL', '--retry', '3', '--max-time', '600', '-o', destFile, url]],
    ['wget', ['-q', '--tries=3', '--timeout=120', '-O', destFile, url]],
  ]) {
    if (!hasCommand(cmd)) continue;
    const r = runTool(cmd, args, { timeout: 700000 });
    if (r.status === 0 && fs.existsSync(destFile) && fs.statSync(destFile).size > 1024) return true;
  }
  try { fs.rmSync(destFile, { force: true }); } catch { /* never existed */ }
  return false;
}

/** Numeric-ish .deb version compare — good enough to pick the newest.
 *  Parts beyond 99,999 are date-stamped snapshot revisions (gcc
 *  "14-20240412") — clamped to 0 so a real "14.2.0" outranks them. */
function debVersionKey(debName) {
  const m = /_(\d[^_/]*)_[^_/]+\.deb$/.exec(debName);
  const v = m ? m[1].replace(/^\d+:/, '') : '';
  return v.split(/[+.~:-]/).map((p) => {
    const n = parseInt(p, 10) || 0;
    return n > 99999 ? 0 : n;
  });
}

function newerDebVersion(a, b) {
  const pa = debVersionKey(a);
  const pb = debVersionKey(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Scrape distro pool directory indexes for `fileRegex`, download the NEWEST
 * match into destDir, return the local .deb path (or null). Hrefs in the
 * index are URL-encoded (%3a for the epoch) — download uses the RAW href,
 * the on-disk name the DECODED one.
 */
function poolFetchNewestDeb(indexUrls, fileRegex, destDir, label) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const idx of indexUrls) {
    const html = httpFetchText(idx);
    if (!html) continue;
    const found = [];
    for (const m of html.matchAll(/href=["']([^"'?#]+\.deb)["']/g)) {
      const raw = m[1].replace(/^\.\//, '');
      let decoded = raw;
      try { decoded = decodeURIComponent(raw); } catch { /* keep raw */ }
      if (fileRegex.test(decoded)) found.push({ raw, decoded });
    }
    if (found.length === 0) continue;
    found.sort((a, b) => newerDebVersion(a.decoded, b.decoded));
    const chosen = found[0];
    const url = `${idx.replace(/\/+$/, '')}/${chosen.raw}`;
    if (httpDownloadTo(url, path.join(destDir, chosen.decoded))) {
      log(`Fetched ${label}: ${chosen.decoded}`);
      return path.join(destDir, chosen.decoded);
    }
  }
  warn(`No ${label} .deb could be fetched from the distro pool indexes above.`);
  return null;
}

/**
 * 0.6.141 — Ubuntu ARM: qemu-user-static AND the amd64-cross libc live in
 * universe. A universe-less VPS reports "no installation candidate" for
 * both, and `apt-get download` finds nothing either (field-proven). When
 * running as root, enable universe in place: add-apt-repository when
 * available, otherwise a direct deb822 / one-line sources edit (backups
 * land as *.blasti-backup). The CALLER must re-run apt-get update.
 */
function ensureUniverseUbuntu() {
  if (linuxDistroId() !== 'ubuntu' || !runningAsRoot()) return false;
  const sourcesFiles = ['/etc/apt/sources.list'];
  try {
    for (const f of fs.readdirSync('/etc/apt/sources.list.d')) {
      if (f.endsWith('.sources') || f.endsWith('.list')) {
        sourcesFiles.push(path.join('/etc/apt/sources.list.d', f));
      }
    }
  } catch { /* no sources.list.d */ }
  const readAll = () => sourcesFiles
    .map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } })
    .join('\n');
  if (/^\s*Components:.*\buniverse\b/m.test(readAll()) || /^\s*deb\b.*\buniverse\b/m.test(readAll())) {
    return true;
  }

  log('Ubuntu: universe (carries qemu-user-static + the amd64-cross libc) is not enabled — enabling it…');
  if (hasCommand('add-apt-repository')) {
    const r = runTool('add-apt-repository', ['-y', 'universe'], {
      timeout: 300000,
      env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' },
    });
    if (r.status === 0) return true;
    warn(`add-apt-repository universe failed (exit ${r.status}) — editing the apt sources directly.`);
  }

  let edited = 0;
  for (const f of sourcesFiles) {
    try {
      const text = fs.readFileSync(f, 'utf8');
      let out = text;
      if (f.endsWith('.sources')) {
        // deb822: give every stanza the full component set
        out = out.replace(/^Components:\s*[^\n]*$/m, (line) =>
          (/\buniverse\b/.test(line) ? line : 'Components: main restricted universe multiverse'));
      } else {
        // one-line style: append universe to deb lines that lack it
        out = out.split('\n').map((line) => {
          if (/^\s*deb\b/.test(line) && /\bmain\b/.test(line) && !/\buniverse\b/.test(line)) {
            return `${line} universe`;
          }
          return line;
        }).join('\n');
      }
      if (out !== text) {
        fs.copyFileSync(f, `${f}.blasti-backup`);
        fs.writeFileSync(f, out);
        edited++;
      }
    } catch { /* unreadable — skip */ }
  }
  if (edited > 0) {
    log(`Enabled universe in ${edited} apt source file(s) (backups: *.blasti-backup).`);
    return true;
  }
  warn('Could not enable universe automatically — add "universe" to the apt sources manually.');
  return false;
}

/** qemu -L resolves the x86_64 loader at <sysroot>/lib64/… — add the symlink
 *  when a cross/sysroot layout only ships lib/ (no-op when lib64 exists). */
function ensureLib64Link(prefixDir) {
  try {
    const lib64 = path.join(prefixDir, 'lib64');
    if (fs.existsSync(path.join(prefixDir, 'lib', 'ld-linux-x86-64.so.2')) && !fs.existsSync(lib64)) {
      fs.symlinkSync('lib', lib64);
      log(`Added ${lib64} → lib so qemu -L finds the x86_64 loader.`);
    }
  } catch (err) {
    warn(`Could not add the lib64 symlink (${err.message}) — emulation may still work.`);
  }
}

/**
 * qemu-x86_64 discovery + provisioning:
 *   1. already on PATH / standard paths / a previous SDK-local extract,
 *   2. apt-get install qemu-user-static / qemu-user (root),
 *      2b. 0.6.141 — Ubuntu with universe disabled: enable universe + retry,
 *   3. apt-get download + dpkg -x into <sdk>/aapt2-emul/qemu (works without
 *      root and without touching the dpkg database),
 *   4. 0.6.141 — apt lists useless: fetch qemu-user-static DIRECTLY from
 *      the distro pool (index scrape + dpkg -x, no lists needed).
 */
function ensureQemuX64(sdk) {
  let qemu = findQemuX64(sdk);
  if (qemu) return qemu;

  const debArch = detectHostArch() === 'aarch64' ? 'arm64' : detectHostArch();

  if (hasCommand('apt-get')) {
    const tryInstalls = (pkgs) => {
      for (const pkg of pkgs) {
        if (aptInstallLogged([pkg])) {
          qemu = findQemuX64(sdk);
          if (qemu) return qemu;
        }
      }
      return null;
    };
    if (runningAsRoot()) {
      log('Installing qemu-user-static (runs the official x86_64 AAPT2 on this ARM64 server)…');
      qemu = tryInstalls(['qemu-user-static', 'qemu-user']);
      if (qemu) return qemu;
      // 0.6.141 — field case: universe disabled → BOTH names have no
      // candidate and no .deb downloads. Enable universe and retry once.
      if (ensureUniverseUbuntu()) {
        log('Retrying the qemu-user install with universe enabled…');
        qemu = tryInstalls(['qemu-user-static', 'qemu-user']);
        if (qemu) return qemu;
      }
    }
    log('Extracting the qemu-user .deb into the SDK dir (no dpkg install needed)…');
    const debs = aptDownloadEach(['qemu-user-static', 'qemu-user'], path.join(sdk, 'aapt2-emul', 'qemu-pkgs'));
    if (debs) {
      dpkgExtract(debs, path.join(sdk, 'aapt2-emul', 'qemu'));
      qemu = findQemuX64(sdk);
      if (qemu) return qemu;
    }
  }

  // 0.6.141 — LAST RESORT, no apt lists required: the browsable pool index.
  // BOTH packages are fetched together: modern qemu-user-static is a shim
  // (symlink qemu-x86_64-static → qemu-x86_64) whose TARGET lives in the
  // qemu-user package — extracting the shim alone yields a broken symlink.
  const distroId = linuxDistroId();
  const poolHosts = DEB_POOL_SOURCES[distroId]
    ? [DEB_POOL_SOURCES[distroId]]
    : [DEB_POOL_SOURCES.debian, DEB_POOL_SOURCES.ubuntu];
  log('apt did not yield qemu-user — fetching the .debs directly from the distro pool…');
  const debArchPool = debArch;
  for (const src of poolHosts) {
    const fetchedDebs = [];
    const debStatic = poolFetchNewestDeb(
      src.qemu,
      new RegExp(`^qemu-user-static_[^/]+_${debArchPool}\\.deb$`),
      path.join(sdk, 'aapt2-emul', 'qemu-pkgs'),
      'qemu-user-static',
    );
    if (debStatic) fetchedDebs.push(debStatic);
    const debUser = poolFetchNewestDeb(
      src.qemu,
      new RegExp(`^qemu-user_[^/]+_${debArchPool}\\.deb$`),
      path.join(sdk, 'aapt2-emul', 'qemu-pkgs'),
      'qemu-user',
    );
    if (debUser) fetchedDebs.push(debUser);
    if (fetchedDebs.length > 0) {
      dpkgExtract(fetchedDebs, path.join(sdk, 'aapt2-emul', 'qemu'));
      qemu = findQemuX64(sdk);
      if (qemu) return qemu;
    }
  }

  warn('No qemu-x86_64 emulator could be provisioned (see the diagnostics above).');
  return null;
}

/**
 * x86_64 glibc runtime discovery + provisioning (the libs aapt2 links):
 *   1. already present: multiarch (/lib64) or cross packages (/usr/x86_64-linux-gnu)
 *      or a previous SDK-local sysroot,
 *   2. multiarch libc6:amd64 + libstdc++6:amd64 — DEBIAN ONLY: deb.debian.org
 *      serves amd64; Ubuntu ARM reads ports.ubuntu.com which does NOT carry
 *      amd64, so this route can never succeed there (field-proven 0.6.139),
 *   3. arch:all cross packages libc6-amd64-cross + libstdc++6-amd64-cross —
 *      present in every Debian/Ubuntu repo INCLUDING ports,
 *   4. apt-get download + dpkg -x into <sdk>/aapt2-emul/x64-sysroot — no root,
 *      no dpkg database.
 * Returns { qemu, prefix } (prefix '' = system paths) or null when impossible.
 */
function ensureX64Runtime(sdk) {
  const qemu = ensureQemuX64(sdk);
  if (!qemu) return null;
  let prefix = x64LoaderPrefix(sdk);
  if (prefix !== null) {
    if (prefix) ensureLib64Link(prefix);
    return { qemu, prefix };
  }

  const distro = linuxDistroId();
  const hasApt = hasCommand('apt-get');

  if (hasApt && distro === 'ubuntu') {
    log('Ubuntu ARM detected — libc6:amd64 multiarch is impossible via ports.ubuntu.com; using the cross-packages route.');
  } else if (hasApt && runningAsRoot()) {
    const foreign = runTool('dpkg', ['--print-foreign-architectures'], { timeout: 30000 });
    if (!(foreign.stdout || '').includes('amd64')) {
      runTool('dpkg', ['--add-architecture', 'amd64'], { timeout: 30000 });
      log('Added the amd64 foreign architecture to dpkg.');
    }
    log('Installing the x86_64 runtime libraries (libc6:amd64, libstdc++6:amd64)…');
    if (aptInstallLogged(['libc6:amd64', 'libstdc++6:amd64'])) {
      prefix = x64LoaderPrefix(sdk);
    }
  }

  if (prefix === null && hasApt && runningAsRoot()) {
    // 0.6.141 — the -cross packages sit in universe on Ubuntu; enable it
    // BEFORE the install attempt instead of merely warning afterwards.
    if (distro === 'ubuntu' && ensureUniverseUbuntu()) {
      const upd = runTool('apt-get', ['update', ...APT_LOCK_OPTS], { timeout: 600000 });
      if (upd.status !== 0) aptLogTail(upd, 'apt-get update (after enabling universe)');
    }
    log('Installing the x86_64 runtime via cross packages (libc6-amd64-cross, libstdc++6-amd64-cross)…');
    if (aptInstallLogged(['libc6-amd64-cross', 'libstdc++6-amd64-cross'])) {
      prefix = x64LoaderPrefix(sdk);
    }
    if (prefix === null && distro === 'ubuntu') {
      warn('Ubuntu: if the apt log above says "Unable to locate package …-amd64-cross", enable universe first:');
      warn('    add-apt-repository universe && apt-get update');
    }
  }

  if (prefix === null && hasApt) {
    log('apt install failed — extracting the cross-library .debs into an SDK-local sysroot…');
    const debs = aptDownloadEach(
      ['libc6-amd64-cross', 'libstdc++6-amd64-cross', 'libgcc-s1-amd64-cross', 'libgcc1-amd64-cross'],
      path.join(sdk, 'aapt2-emul', 'x64-pkgs'),
    );
    if (debs) {
      dpkgExtract(debs, path.join(sdk, 'aapt2-emul', 'x64-sysroot'));
      prefix = x64LoaderPrefix(sdk);
    }
  }

  // 0.6.141 — apt lists useless as well? Fetch the arch:all cross debs
  // DIRECTLY from the distro pool (browsable index, no lists involved).
  if (prefix === null) {
    const distroId = linuxDistroId();
    const poolSrc = DEB_POOL_SOURCES[distroId] || DEB_POOL_SOURCES.debian;
    log('apt lists did not yield the cross libraries — fetching the .debs from the distro pool…');
    const fetched = [];
    const libcDeb = poolFetchNewestDeb(
      poolSrc.glibc,
      /^libc6-amd64-cross_[^/]+_all\.deb$/,
      path.join(sdk, 'aapt2-emul', 'x64-pkgs'),
      'libc6-amd64-cross',
    );
    if (libcDeb) fetched.push(libcDeb);
    const stdcxxDeb = poolFetchNewestDeb(
      poolSrc.gcc,
      /^libstdc\+\+6-amd64-cross_[^/]+_all\.deb$/,
      path.join(sdk, 'aapt2-emul', 'x64-pkgs'),
      'libstdc++6-amd64-cross',
    );
    if (stdcxxDeb) fetched.push(stdcxxDeb);
    const libgccDeb = poolFetchNewestDeb(
      poolSrc.gcc,
      /^libgcc-(?:s1|1)-amd64-cross_[^/]+_all\.deb$/,
      path.join(sdk, 'aapt2-emul', 'x64-pkgs'),
      'libgcc-*-amd64-cross',
    );
    if (libgccDeb) fetched.push(libgccDeb);
    if (fetched.length > 0) {
      dpkgExtract(fetched, path.join(sdk, 'aapt2-emul', 'x64-sysroot'));
      prefix = x64LoaderPrefix(sdk);
    }
  }

  if (prefix !== null) {
    if (prefix) ensureLib64Link(prefix);
    return { qemu, prefix };
  }
  warn('No x86_64 glibc runtime could be provisioned (diagnostics above).');
  return null;
}

/** Tiny sh wrapper — AGP exec's this as THE aapt2; it routes into qemu. */
function writeAapt2Wrapper(wrapperPath, qemu, realAapt2, prefix) {
  const envPart = prefix ? `LD_LIBRARY_PATH=${prefix}/lib64:${prefix}/lib ` : '';
  const qemuArgs = prefix ? `-L ${prefix} ` : '';
  const script = [
    '#!/bin/sh',
    '# BLASTI helper (scripts/gradle.js 0.6.140): runs the OFFICIAL x86_64 AAPT2',
    '# from Google Maven on an ARM64 host through qemu-user. Regenerated per build.',
    `${envPart}exec '${qemu}' ${qemuArgs}-cpu max '${realAapt2}' "$@"`,
    '',
  ].join('\n');
  fs.mkdirSync(path.dirname(wrapperPath), { recursive: true });
  fs.writeFileSync(wrapperPath, script);
  fs.chmodSync(wrapperPath, 0o755);
}

/**
 * ARM64 resolution entry point:
 *   null   → nothing needed (x86_64 host, macOS/Windows, or binfmt already
 *            runs the x86_64 AAPT2),
 *   a path → pass as -Pandroid.aapt2FromMavenOverride=<path>.
 * Dies with a precise fix when the host is aarch64 (Linux) and AAPT2 cannot
 * be made runnable — the Gradle build would fail at :merge*Resources anyway.
 */
function resolveAapt2OverrideForHost(javaHome, sdk) {
  if (isWindows || process.platform === 'darwin') return null; // AGP ships native/universal AAPT2 there
  const arch = detectHostArch();
  if (arch !== 'aarch64') return null; // x86_64 and everything else — untouched

  log('ARM64 (aarch64) build host — Google Maven ships AAPT2 for Linux as an x86_64-only ELF.');
  const wrapper = path.join(sdk, 'aapt2-x86_64-emul', 'aapt2');

  // 1. Pre-placed native aarch64 AAPT2 (server-local escape hatch).
  const native = path.join(sdk, 'aapt2-arm64', 'aapt2');
  if (fs.existsSync(native)) {
    if (canExecuteTool(native)) {
      log(`Using the native ARM64 AAPT2: ${native}`);
      return native;
    }
    warn(`${native} exists but does not execute — falling back to emulation.`);
  }

  // 2. Already able to run x86_64 binaries (binfmt_misc + qemu registered)?
  const buildToolsAapt2 = newestBuildToolsBinary(sdk, 'aapt2');
  if (buildToolsAapt2 && canExecuteTool(buildToolsAapt2)) {
    log('x86_64 AAPT2 executes natively (binfmt_misc active) — no override needed.');
    return null;
  }

  // 3. Wrapper provisioned by an earlier pass and still working → reuse it.
  if (fs.existsSync(wrapper) && canExecuteTool(wrapper)) {
    log(`AAPT2 qemu-user wrapper already provisioned: ${wrapper}`);
    return wrapper;
  }

  // 4. Provision qemu-user + the x86_64 runtime, then wrap the OFFICIAL
  //    aapt2 — the exact Google Maven binary when cached, else build-tools.
  const runtime = ensureX64Runtime(sdk);
  if (!runtime) {
    die(
      'AAPT2 cannot run on this ARM64 host and automatic provisioning failed — the apt\n' +
      '  diagnostics printed above show exactly why. Manual fixes (as root):\n' +
      '    Ubuntu:  add-apt-repository universe && apt-get update && apt-get install -y qemu-user-static libc6-amd64-cross libstdc++6-amd64-cross\n' +
      '    Debian:  dpkg --add-architecture amd64 && apt-get update && apt-get install -y qemu-user-static libc6:amd64 libstdc++6:amd64\n' +
      '  …or place a native aarch64 AAPT2 binary at:\n' +
      `    ${native}`
    );
  }

  const candidates = [];
  const mavenJar = newestMavenAapt2Jar();
  if (mavenJar) {
    const bin = extractMavenAapt2(mavenJar, javaHome, sdk);
    if (bin) candidates.push({ bin, why: `official Google Maven aapt2 ${path.basename(mavenJar, '.jar')} (exact AGP version)` });
  }
  if (buildToolsAapt2) {
    candidates.push({ bin: buildToolsAapt2, why: `SDK build-tools aapt2 (${path.basename(path.dirname(buildToolsAapt2))})` });
  }
  for (const candidate of candidates) {
    writeAapt2Wrapper(wrapper, runtime.qemu, candidate.bin, runtime.prefix);
    if (canExecuteTool(wrapper)) {
      log(`AAPT2 emulation ready: ${wrapper}`);
      log(`  wraps ${candidate.why}`);
      log(`  via ${runtime.qemu}${runtime.prefix ? ` (sysroot ${runtime.prefix})` : ''} — verified with a real "aapt2 version" run.`);
      return wrapper;
    }
  }

  die(
    `qemu-user is present but the wrapped AAPT2 still refuses to run (${wrapper}).\n` +
    '  The x86_64 runtime libraries (glibc/libstdc++ for amd64) are probably incomplete.\n' +
    `  Reproduce by hand to see the real loader error:  sh -x '${wrapper}' version\n` +
    '  Fix as root (Ubuntu ARM):  apt-get install -y libc6-amd64-cross libstdc++6-amd64-cross\n' +
    '  Fix as root (Debian):      apt-get install -y libc6:amd64 libstdc++6:amd64'
  );
}

// ─── Signed-artifact verification (0.6.138) ────────────────────────────
// "Gradle exited 0" is NOT proof the artifact is signed — a silently ignored
// signing config (exactly what the bare String(...) bug in app/build.gradle
// caused) still produces an AAB/APK that Android refuses to install and Play
// Console rejects. Every RELEASE artifact is now verified with the signature
// tools before gradle.js may exit 0:
//   AAB → keytool -printcert -jarfile (AABs carry JAR/v1 signatures),
//   APK → apksigner verify (v1/v2/v3 aware — jarsigner only sees v1).
// A failed verification FAILS THE BUILD so an unsigned artifact can never be
// registered in Public Apps Settings or downloaded by users.

function verifyReleaseSignature(kind, file) {
  if (kind === 'apk') {
    const apksigner = resolvedSdkDir ? newestBuildToolsBinary(resolvedSdkDir, 'apksigner') : null;
    if (apksigner) {
      const r = runTool(apksigner, ['verify', '--print-certs', file], { timeout: 180000 });
      if (r.status === 0) {
        // 0.6.143 — capture the signer certificate digest so the caller can
        // prove the artifact was signed with the EXPECTED key, not just any key.
        const m = /Signer\s+\d+\s+certificate SHA-256 digest:\s*([0-9a-fA-F:]+)/.exec(r.stdout || '');
        return { ok: true, tool: 'apksigner verify', certSha256: m ? m[1] : null };
      }
      const detail = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(0, 2).join(' — ');
      return { ok: false, tool: 'apksigner verify', detail: detail || `exit ${r.status}` };
    }
  }
  const kt = path.join(resolvedJavaHome || '', 'bin', isWindows ? 'keytool.exe' : 'keytool');
  const r = runTool(kt, ['-printcert', '-jarfile', file], { timeout: 120000 });
  if (r.status === 0) {
    // keytool -printcert -jarfile prints "SHA256: AA:BB:…" for the leaf cert.
    const m = /SHA256:\s*([0-9a-fA-F:]{20,})/.exec(r.stdout || '');
    return { ok: true, tool: 'keytool -printcert -jarfile', certSha256: m ? m[1] : null };
  }
  const detail = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(0, 2).join(' — ');
  return { ok: false, tool: 'keytool -printcert -jarfile', detail: detail || `exit ${r.status}` };
}

// ─── Expected-key fingerprint check (0.6.143) ───────────────────────────────
// "Signed" is not the same as "signed with THE key". A stale uploaded keystore
// or a leftover BLASTI_KEYSTORE_PATH once produced an artifact signed with a
// DIFFERENT certificate — installed devices then can never update in place
// (signature mismatch) and the delta chain breaks for everyone holding the
// previous build. build.gradle signs release artifacts with (in priority
// order): 1. the UPLOADED keystore (blasti-release-signing.json, passwords may
// arrive via the decrypted env), 2. the CI env keystore (BLASTI_KEYSTORE_PATH),
// 3. the STABLE distribution keystore (app/blasti-signing.p12). The resolver
// below mirrors that EXACT precedence, reads the key's own SHA-256 certificate
// fingerprint with one `keytool -list` call, and every release artifact report
// compares it against the artifact's signer digest. Mismatch ⇒ build FAILED
// (same gate as the unsigned check) so a wrong-key artifact can never be
// registered or distributed.

function normalizeCertFingerprint(hex) {
  return String(hex || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase();
}

function activeSigningKeyInfo() {
  // 1) CI/env keystore — the same guard build.gradle uses (both vars required).
  const envPath = String(process.env.BLASTI_KEYSTORE_PATH || '').trim();
  const envPass = String(process.env.BLASTI_KEYSTORE_PASSWORD || '');
  if (envPath && envPass) {
    const abs = path.resolve(envPath);
    if (fs.existsSync(abs)) {
      return {
        file: abs,
        pass: envPass,
        alias: String(process.env.BLASTI_KEY_ALIAS || 'blasti').trim() || 'blasti',
        storeType: null,
        source: 'BLASTI_KEYSTORE_PATH env',
      };
    }
  }
  // 2) Uploaded keystore (plaintext password in the legacy v1 JSON, otherwise
  //    the env password injected by injectSigningEnvFromConfig()).
  try {
    const cfgPath = path.join(androidDir, 'blasti-release-signing.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    if (cfg && cfg.storeFile) {
      const abs = path.resolve(androidDir, String(cfg.storeFile));
      if (fs.existsSync(abs)) {
        const pass = String(cfg.storePassword || '').trim() || envPass;
        if (pass) {
          return {
            file: abs,
            pass,
            alias: String(cfg.keyAlias || 'blasti').trim() || 'blasti',
            storeType: cfg.storeType ? String(cfg.storeType) : null,
            source: 'uploaded signing key',
          };
        }
      }
    }
  } catch { /* no config / unreadable — fall through */ }
  // 3) Stable distribution keystore (committed, fixed password — build.gradle).
  const stable = path.join(androidDir, 'app', 'blasti-signing.p12');
  if (fs.existsSync(stable)) {
    return { file: stable, pass: 'blasti-mobile', alias: 'blasti', storeType: 'PKCS12', source: 'stable distribution key' };
  }
  return null;
}

/** The keystore certificate's own SHA-256 fingerprint, via `keytool -list`. */
function keystoreCertSha256(info) {
  if (!info) return null;
  const kt = path.join(resolvedJavaHome || '', 'bin', isWindows ? 'keytool.exe' : 'keytool');
  const toolArgs = ['-list', '-keystore', info.file, '-storepass', info.pass, '-alias', info.alias];
  if (info.storeType) toolArgs.push('-storetype', info.storeType);
  const r = runTool(kt, toolArgs, { timeout: 60000 });
  if (r.status !== 0) return null;
  // "Certificate fingerprint (SHA-256): AA:BB:…" (keytool may localize the
  // label — the fallback scans for any long colon-hex token as a last resort).
  let m = /Certificate fingerprint \(SHA-256\)\s*:\s*([0-9a-fA-F:]+)/.exec(r.stdout || '');
  if (!m) m = /([0-9A-F]{2}:){15}[0-9A-F]{2}/.exec(r.stdout || '');
  return m ? m[1] : null;
}

/**
 * 0.6.143 — the release-artifact gate: signed AND signed with the EXPECTED key.
 * Returns null when the check is a pass (or cannot be evaluated — e.g. no
 * keystore resolvable), or a human-readable failure string that must fail the
 * build.
 */
function checkSignedWithCorrectKey(kind, label, sig) {
  if (!sig || !sig.ok) return null; // unsigned/invalid is handled by the caller
  const expectedInfo = activeSigningKeyInfo();
  if (!expectedInfo) {
    warn(`${label} is signed but no keystore resolves to verify WHICH key signed it (no uploaded key, no BLASTI_KEYSTORE_PATH, no stable keystore).`);
    return null;
  }
  if (!sig.certSha256) {
    // Tool output did not carry the digest (odd build-tools/locale) — keep the
    // build alive; the signed/unsigned gate above still held.
    warn(`${label} signature verified but the signer digest was not printed — skipping the expected-key comparison.`);
    return null;
  }
  const expected = keystoreCertSha256(expectedInfo);
  if (!expected) {
    warn(`${label} is signed but the expected keystore (${expectedInfo.source}) could not be read with keytool — skipping the expected-key comparison.`);
    return null;
  }
  const got = normalizeCertFingerprint(sig.certSha256);
  const want = normalizeCertFingerprint(expected);
  if (got === want) {
    console.log(`  Key check: signed with the CORRECT key (${expectedInfo.source}) — SHA-256 ${want.slice(0, 16)}…`);
    return null;
  }
  return (
    `${label} is SIGNED WITH THE WRONG KEY.\n` +
    `  Artifact signer SHA-256: ${got.slice(0, 32)}…\n` +
    `  Expected key (${expectedInfo.source}) SHA-256: ${want.slice(0, 32)}…\n` +
    '  Devices holding the previous build can NEVER install this artifact\n' +
    '  (signature mismatch) and delta updates would break. The build is failed\n' +
    '  so a wrong-key artifact can never be registered or distributed.\n' +
    '  Fix: upload/verify the intended keystore in Public Apps Settings → App\n' +
    '  Signing (or clear the stale BLASTI_KEYSTORE_PATH env) and rebuild.'
  );
}

// ─── Uploaded-keystore precheck (0.6.138) ───────────────────────────────
// The App-Signing page validates keys at upload time, but the server build
// should never burn a 40-minute Gradle run on a keystore/password/alias
// mismatch either. When the UPLOADED key signs this build, ONE keytool -list
// call proves the keystore + password + alias all work BEFORE Gradle starts.
function verifyUploadedKeystore(javaHome) {
  const cfgPath = path.join(androidDir, 'blasti-release-signing.json');
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { return; }
  if (!cfg || !cfg.storeFile) return;
  const storeAbs = path.resolve(androidDir, String(cfg.storeFile));
  if (!fs.existsSync(storeAbs)) return;
  const storePass = process.env.BLASTI_KEYSTORE_PASSWORD;
  if (!storePass) return; // no decrypted env — the Gradle-side warning covers it
  const alias = String(cfg.keyAlias || 'blasti');
  const kt = path.join(javaHome, 'bin', isWindows ? 'keytool.exe' : 'keytool');
  const cmdArgs = ['-list', '-keystore', storeAbs, '-storepass', storePass, '-alias', alias];
  if (cfg.storeType) cmdArgs.push('-storetype', String(cfg.storeType));
  const r = runTool(kt, cmdArgs, { timeout: 60000 });
  if (r.status !== 0) {
    const detail = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(0, 2).join(' — ');
    die(
      `The UPLOADED signing keystore cannot be opened with its stored password/alias ("${alias}").\n` +
      `  keytool: ${detail || `exit ${r.status}`}\n` +
      '  Fix: re-upload the keystore + passwords in Public Apps Settings → App Signing.\n' +
      '  (Failing BEFORE Gradle so no 40-minute build is wasted on a broken key.)'
    );
  }
  log(`Uploaded keystore verified with keytool — password + alias "${alias}" valid.`);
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
    'No JDK found (keytool comes WITH the JDK — installing the JDK fixes both).\n' +
    '  Fix it in ONE command:  bash scripts/setup-android-build-env.sh\n' +
    '  (installs a JDK 21 — via apt/dnf when possible, otherwise a user-local\n' +
    '   Eclipse Temurin tarball, no root required — then records it in\n' +
    '   .android-env.json so every BLASTI process finds it), or install a\n' +
    '   full JDK 17–24 (JDK 21 recommended) manually and set JAVA_HOME.'
  );
}
// 0.6.137 — keytool PRECHECK (JRE-only installs have java but no keytool).
assertKeytool(javaHome);
const sdkDir = ensureSdk();
resolvedJavaHome = javaHome;
resolvedSdkDir = sdkDir;

// 0.6.137 — when the uploaded signing config carries ENCRYPTED passwords,
// decrypt them in memory and hand them to Gradle as env vars (the JSON on
// disk holds no plaintext anymore). Plain-text/legacy configs are untouched.
injectSigningEnvFromConfig();

// 0.6.138 — fail FAST on a bad uploaded keystore (one keytool call instead of
// a 40-minute Gradle run that dies at :validateSigningRelease).
verifyUploadedKeystore(javaHome);

// 0.6.138 — ARM64 hosts: make Google's x86_64-only AAPT2 runnable BEFORE
// Gradle starts (native aarch64 binary → OS binfmt → qemu-user wrapper).
const aapt2Override = resolveAapt2OverrideForHost(javaHome, sdkDir);
// 0.7.05 — flavorize the legacy task names (bundleRelease → bundlePlayRelease
// when BLASTI_EDITION=play, assembleRelease → assembleDirectRelease otherwise).
const gradleArgs = [
  ...(aapt2Override ? [`-Pandroid.aapt2FromMavenOverride=${aapt2Override}`] : []),
  ...gradleTasks,
];

console.log(`[gradle] cd ${androidDir}`);
console.log(`[gradle] ${isWindows ? 'gradlew.bat' : './gradlew'} ${gradleArgs.join(' ')}`);

// Windows requires shell:true so gradlew.bat resolves. Node warns (DEP0190)
// when an args ARRAY is combined with shell:true, so on Windows we join the
// command into a single string ourselves. The pieces are trusted inputs
// (the constant launcher name and gradle task names — no spaces, no user
// input), so the "unescaped arguments" concern does not apply.
const child = spawn(
  isWindows ? [launcher, ...gradleArgs].join(' ') : launcher,
  isWindows ? [] : gradleArgs,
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
  if (verificationFailed) {
    console.error('[gradle] UNSIGNED release artifact detected — exiting 1 so the release builder never registers it.');
    process.exit(1);
  }
  process.exit(code === null ? 1 : code);
});
child.on('error', (err) => {
  console.error(`[gradle] Failed to start Gradle: ${err.message}`);
  process.exit(1);
});
