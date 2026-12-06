import fs from 'fs'
import os from 'os'
import path from 'path'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'

/**
 * android-env — shared Android build-toolchain resolution (0.6.136).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY THIS EXISTS
 *   A bare VPS ships with NO JDK and NO Android SDK, so every release build
 *   died at "[gradle] No JDK found." and the App-Signing page reported
 *   "keytool is not available on the server — can not check the key".
 *   `scripts/setup-android-build-env.sh` bootstraps the toolchain (a full
 *   JDK — which is also where keytool lives — plus the Android SDK) and
 *   persists the resolved paths into <repoRoot>/.android-env.json.
 *
 * 0.6.137 — JDK VERSION POLICY: the VPS standard is JDK 21 (the admin
 *   installed it — it STAYS). Supported range: 17–24 (Gradle 8.14.3 runs on
 *   17–24, AGP 8.13.0 requires 17+). Resolution accepts 17–24, ranks newer
 *   candidates first, and exposes jdkMajorVersion() so the build prechecks
 *   and the VPS overview page can show exactly WHICH Java was resolved.
 *
 *   THIS module is how the API process finds that toolchain EVEN WHEN it was
 *   started by systemd without JAVA_HOME/ANDROID_HOME in its environment:
 *
 *     1. process env vars (validated — a stale JAVA_HOME pointing nowhere is
 *        ignored, not trusted),
 *     2. .android-env.json (written by the setup script),
 *     3. well-known filesystem locations (scan).
 *
 *   scripts/gradle.js implements the SAME precedence in CommonJS for its
 *   standalone invocations — keep the two lists in sync.
 *
 * SECURITY: the env file contains PATHS ONLY — no keystore, no passwords,
 * nothing secret. It is gitignored because it is machine-specific, not
 * because it is sensitive.
 */

export interface AndroidEnvFile {
  javaHome?: string
  androidHome?: string
  keytool?: string
  sdkmanager?: string
  /** Major JDK version recorded by the setup script (21) — display only. */
  javaVersion?: number
  source?: string
  updatedAt?: string
}

/** <repoRoot>/.android-env.json, or null when missing/unreadable. */
export function readAndroidEnvFile(repoRootDir?: string): AndroidEnvFile | null {
  let root = repoRootDir
  if (!root) {
    // Default: this file lives at <repo>/apps/api/src/lib → four levels up.
    root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
  }
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(root, '.android-env.json'), 'utf8')) as AndroidEnvFile
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

function hasJavaBin(dir: string | undefined | null): boolean {
  if (!dir) return false
  try {
    return fs.existsSync(path.join(dir, 'bin', 'java'))
  } catch {
    return false
  }
}

function listDirs(base: string, prefix: string): string[] {
  try {
    return fs
      .readdirSync(base)
      .filter((d) => d.startsWith(prefix))
      .sort()
      .reverse()
      .map((d) => path.join(base, d))
  } catch {
    return []
  }
}

/**
 * JDK 17–24 probe via the `release` marker file (JAVA_VERSION="21.0.x").
 * Gradle 8.14 + AGP 8.13 refuse to run on anything older, so a Java 8 in
 * /usr/lib/jvm must NOT satisfy the precheck.
 */
function isJdk17Plus(dir: string): boolean {
  const major = jdkMajorVersion(dir)
  if (major !== null) return major >= 17 && major <= 24
  return true // unknown → accepted, but only after 17+ candidates were tried
}

/**
 * Major JDK version from the `release` marker (21 for JDK 21) — null when
 * the marker is missing/unreadable. Exported for the build prechecks and
 * the VPS overview page ("which Java is installed, exactly?").
 */
export function jdkMajorVersion(dir: string): number | null {
  try {
    const rel = fs.readFileSync(path.join(dir, 'release'), 'utf8')
    const m = /JAVA_VERSION="(\d+)/.exec(rel)
    if (m) return Number(m[1])
  } catch {
    /* no release marker */
  }
  return null
}

/**
 * Resolve JAVA_HOME with the documented precedence. `repoRootDir` locates
 * .android-env.json (pass repoRoot() from the caller for env overrides).
 */
export function resolveJavaHome(repoRootDir?: string): string | null {
  // 1. Environment (validated).
  if (hasJavaBin(process.env.JAVA_HOME)) return process.env.JAVA_HOME as string

  // 2. Env file (validated).
  const envFile = readAndroidEnvFile(repoRootDir)
  if (hasJavaBin(envFile?.javaHome)) return String(envFile?.javaHome)

  // 3. Filesystem scan — 17–24 JDKs first (AGP 8.13 requires 17+, and the
  //    VPS standard is 21), anything outside the range only as a last resort.
  const scanRoots = [
    ...listDirs('/usr/lib/jvm', 'java-'),
    ...listDirs('/usr/lib/jvm', 'jdk'),
    ...listDirs('/usr/lib/jvm', 'temurin-'),
    ...listDirs('/usr/lib/jvm', 'zulu-'),
    ...listDirs('/usr/lib/jvm', 'android-studio'),
    ...listDirs('/opt/java', 'jdk'),
    ...listDirs('/usr/java', 'jdk'),
    ...listDirs(path.join(os.homedir(), '.blasti', 'jdk'), 'jdk'),
    ...listDirs(path.join(os.homedir(), '.sdkman', 'candidates', 'java'), 'current'),
    ...listDirs(path.join(os.homedir(), '.sdkman', 'candidates', 'java'), '21'),
    ...listDirs(path.join(os.homedir(), '.sdkman', 'candidates', 'java'), '17'),
  ]
  const valid = scanRoots.filter((d) => hasJavaBin(d))
  const modern = valid.filter((d) => isJdk17Plus(d))
  return modern[0] || valid[0] || null
}

function looksLikeSdk(dir: string | undefined | null): boolean {
  if (!dir) return false
  try {
    return ['platform-tools', 'platforms', 'build-tools'].some((sub) =>
      fs.existsSync(path.join(dir, sub)),
    )
  } catch {
    return false
  }
}

/**
 * Resolve the Android SDK. `androidProjectDir` is the Capacitor android
 * project (local.properties wins when valid); `repoRootDir` locates
 * .android-env.json.
 */
export function resolveAndroidSdk(androidProjectDir?: string, repoRootDir?: string): string | null {
  // 1. local.properties (Android Studio / a previous build wrote it).
  if (androidProjectDir) {
    try {
      const props = fs.readFileSync(path.join(androidProjectDir, 'local.properties'), 'utf8')
      const m = /sdk\.dir\s*=\s*(.+)/.exec(props)
      const dir = m?.[1]?.trim().replace(/\\\\/g, '\\')
      if (looksLikeSdk(dir)) return dir as string
    } catch {
      /* no local.properties */
    }
  }
  // 2. Environment (validated).
  if (looksLikeSdk(process.env.ANDROID_HOME)) return process.env.ANDROID_HOME as string
  if (looksLikeSdk(process.env.ANDROID_SDK_ROOT)) return process.env.ANDROID_SDK_ROOT as string
  // 3. Env file (validated).
  const envFile = readAndroidEnvFile(repoRootDir)
  if (looksLikeSdk(envFile?.androidHome)) return String(envFile?.androidHome)
  // 4. Filesystem scan.
  const candidates = [
    path.join(os.homedir(), 'Android', 'Sdk'),
    path.join(os.homedir(), '.blasti', 'android-sdk'),
    '/opt/android-sdk',
    '/usr/local/android-sdk',
  ]
  return candidates.find((c) => looksLikeSdk(c)) || null
}

/**
 * Resolve the keytool binary. Same precedence as the JDK itself (keytool
 * ships INSIDE every JDK — "keytool is not available" on a VPS simply means
 * "no JDK is installed"), then the env file's explicit path, then PATH.
 */
export function resolveKeytool(repoRootDir?: string): string | null {
  const isWin = process.platform === 'win32'
  const javaHome = resolveJavaHome(repoRootDir)
  if (javaHome) {
    const candidate = path.join(javaHome, 'bin', isWin ? 'keytool.exe' : 'keytool')
    if (fs.existsSync(candidate)) return candidate
  }
  const envFile = readAndroidEnvFile(repoRootDir)
  if (envFile?.keytool && fs.existsSync(String(envFile.keytool))) return String(envFile.keytool)
  try {
    const probe = spawnSync(isWin ? 'where' : 'which', ['keytool'], { encoding: 'utf8' })
    if (probe.status === 0) {
      const first = String(probe.stdout || '').split(/\r?\n/)[0]?.trim()
      if (first) return first
    }
  } catch {
    /* which missing — ignore */
  }
  return null
}

/**
 * Look a bare executable name up on PATH without spawning a shell — the
 * API process may run under systemd with a trimmed environment, but PATH is
 * still where a distro JDK/SDK puts its tools when no JAVA_HOME exists.
 */
export function whichBin(name: string): string | null {
  const isWin = process.platform === 'win32'
  const exts = isWin ? ['.exe', '.bat', '.cmd', ''] : ['']
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    for (const ext of exts) {
      const bin = path.join(dir, name + ext)
      try {
        fs.accessSync(bin, fs.constants.X_OK)
        return bin
      } catch { /* next candidate */ }
    }
  }
  return null
}

/**
 * 0.6.160 — VENDORED apksigner (apps/api/assets/apksigner/apksigner.jar).
 * The BUILD moved to GitHub Actions, so a signing-only VPS no longer needs a
 * full Android SDK — yet the old resolution REQUIRED <sdk>/build-tools for
 * apksigner, and without it every release-APK signing job died with
 * "apksigner not found". The vendored jar is apksig 0.9 taken straight from
 * Google's build-tools 34 distribution (checked into the repo, ~1 MB) and
 * runs on any JDK via `java -jar`. Result: APK signing + the upload verify
 * gate work with JUST a JDK — the setup script stays the upgrade path, no
 * longer a hard prerequisite.
 */
export function resolveVendoredApksignerJar(repoRootDir?: string): string | null {
  const root = repoRootDir || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
  const jar = path.join(root, 'apps', 'api', 'assets', 'apksigner', 'apksigner.jar')
  try { return fs.existsSync(jar) ? jar : null } catch { return null }
}

/** java executable for `java -jar` invocations (JDK resolution, then PATH). */
export function resolveJavaBin(repoRootDir?: string): string | null {
  const isWin = process.platform === 'win32'
  const javaHome = resolveJavaHome(repoRootDir)
  if (javaHome) {
    const candidate = path.join(javaHome, 'bin', isWin ? 'java.exe' : 'java')
    if (fs.existsSync(candidate)) return candidate
  }
  return whichBin('java')
}

/** Newest <sdk>/build-tools/<ver>/apksigner binary (highest version first). */
function newestBuildToolsApksigner(sdkDir: string | null): string | null {
  if (!sdkDir) return null
  const btDir = path.join(sdkDir, 'build-tools')
  try {
    const versions = fs.readdirSync(btDir)
      .filter((d) => /^\d+(\.\d+)*[-.a-zA-Z]*$/.test(d))
      .sort((a, b) => {
        const pa = a.split(/[.\-]/).map((n) => parseInt(n, 10) || 0)
        const pb = b.split(/[.\-]/).map((n) => parseInt(n, 10) || 0)
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          if ((pa[i] || 0) > (pb[i] || 0)) return -1
          if ((pa[i] || 0) < (pb[i] || 0)) return 1
        }
        return 0
      })
    const isWin = process.platform === 'win32'
    for (const v of versions) {
      const bin = path.join(btDir, v, isWin ? 'apksigner.bat' : 'apksigner')
      if (fs.existsSync(bin)) return bin
    }
  } catch { /* no build-tools */ }
  return null
}

/**
 * Resolve the apksigner CLI as a full ARGV PREFIX (not a single path): either
 * the native build-tools binary, or ['<java>', '-jar', '<vendored jar>'].
 * Callers spread it in front of the apksigner sub-command — every existing
 * call site keeps its arguments unchanged.
 */
export function resolveApksignerArgv(androidProjectDir?: string, repoRootDir?: string): string[] | null {
  const native = newestBuildToolsApksigner(resolveAndroidSdk(androidProjectDir, repoRootDir))
  if (native) return [native]
  const jar = resolveVendoredApksignerJar(repoRootDir)
  if (jar) {
    const java = resolveJavaBin(repoRootDir)
    if (java) return [java, '-jar', jar]
  }
  const pathBin = whichBin(process.platform === 'win32' ? 'apksigner.bat' : 'apksigner')
  if (pathBin) return [pathBin]
  return null
}

/** The exact command an admin runs to fix a missing toolchain, prefilled with the repo path. */
export function setupEnvCommand(repoRootDir?: string): string {
  const root = repoRootDir || '<repo>'
  return `bash ${path.join(root, 'scripts', 'setup-android-build-env.sh')}`
}
