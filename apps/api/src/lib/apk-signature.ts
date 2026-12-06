/**
 * APK/AAB signature verification (0.6.143) — server-side gate for every
 * artifact that reaches the installer registry.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY: "Gradle exited 0" proves the BUILD was fine, and scripts/gradle.js
 * verifies ITS OWN artifacts — but the Installers tab also accepts MANUAL
 * uploads (POST /api/app-versions/upload, admin or CI token). A wrong-key or
 * unsigned binary uploaded there used to register silently: devices then can
 * never install it over the previous build (INSTALL_FAILED_UPDATE_INCOMPATIBLE)
 * and the delta chain breaks for everyone. This module gives the upload route
 * the same two gates gradle.js applies after every release build:
 *
 *   1. SIGNED gate       — apksigner verify (APK) / keytool -printcert (AAB)
 *   2. CORRECT-KEY gate  — the signer certificate's SHA-256 must equal the
 *                          certificate of the keystore build.gradle actually
 *                          signs with (same precedence: uploaded key →
 *                          BLASTI_KEYSTORE_PATH env → stable blasti-signing.p12)
 *
 * Failure policy (deliberately conservative):
 *   - toolchain present + artifact PROVEN unsigned/invalid → REJECT (400)
 *   - signer digest + expected keystore digest BOTH readable + mismatch → REJECT (400)
 *   - toolchain missing (dev box) or digests unreadable (locale/exotic
 *     build-tools) → ALLOW with signatureCheck:'skipped:<reason>' so an admin
 *     can still register artifacts on a bare machine (the threat here is a
 *     mistake, not an adversary — the route already requires admin/CI auth).
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { resolveJavaHome, resolveKeytool, resolveAndroidSdk } from './android-env'
import { readSigningConfig } from './signing-config'

export interface SignatureCheckResult {
  ok: boolean
  /** 'verified' = signed (+ correct key when comparable); 'skipped' = could not evaluate */
  status: 'verified' | 'skipped' | 'rejected'
  reason: string
  signerSha256?: string
  expectedSha256?: string
  tool?: string
}

function run(tool: string, args: string[], timeoutMs = 120000): { status: number; stdout: string; stderr: string } {
  try {
    const r = execFileSync(tool, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 })
    return { status: 0, stdout: r || '', stderr: '' }
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string; message?: string }
    return { status: e.status ?? -1, stdout: e.stdout || '', stderr: e.stderr || String(e.message || err) }
  }
}

function normalizeFp(hex: string | null | undefined): string {
  return String(hex || '').replace(/[^0-9a-fA-F]/g, '').toLowerCase()
}

/** Newest <sdk>/build-tools/<ver>/apksigner (highest version first). */
function resolveApksigner(sdkDir: string | null): string | null {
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
    for (const v of versions) {
      const bin = path.join(btDir, v, process.platform === 'win32' ? 'apksigner.bat' : 'apksigner')
      if (fs.existsSync(bin)) return bin
    }
  } catch { /* no build-tools */ }
  return null
}

interface KeystoreInfo {
  file: string
  pass: string
  alias: string
  storeType: string | null
  source: string
}

/**
 * WHICH keystore signs release builds? Mirrors apps/mobile/android/app/
 * build.gradle precedence EXACTLY: uploaded key → CI env key → stable key.
 *
 * 0.6.159 — the UPLOADED key now resolves through the hardened v2 config
 * (readSigningConfig — AES-256-GCM passwords in ~/.blasti/signing), the SAME
 * chain the release-signing pipeline signs with. Previously this function
 * could only read the LEGACY plaintext config, so when the uploaded key was
 * stored hardened it silently fell through to the committed stable p12 — the
 * verify gate then rejected every CI artifact signed with the uploaded key as
 * "SIGNED WITH THE WRONG KEY" (the 0.6.157/0.6.158 release-apk/aab signing
 * failures). The signer and the gate now ALWAYS evaluate the same key.
 */
export function activeKeystoreInfo(repoRoot?: string): KeystoreInfo | null {
  const androidDir = path.join(repoRoot || process.cwd(), 'apps', 'mobile', 'android')
  const envPass = String(process.env.BLASTI_KEYSTORE_PASSWORD || '')

  // 0) Uploaded app-signing key via the hardened v2 config (absolute path
  //    OUTSIDE the repo, encrypted passwords) — precedence matches
  //    resolveSigningMaterial() in lib/release-signing.ts.
  try {
    const hardened = readSigningConfig()
    if (hardened && fs.existsSync(hardened.keystorePath) && hardened.secrets.storePassword) {
      return {
        file: hardened.keystorePath,
        pass: hardened.secrets.storePassword,
        alias: hardened.config.keyAlias || 'blasti',
        storeType: hardened.config.storeType || 'PKCS12',
        source: 'uploaded app-signing key (hardened config)',
      }
    }
  } catch { /* fall through to the legacy chains */ }

  // 1) CI/env keystore
  const envPath = String(process.env.BLASTI_KEYSTORE_PATH || '').trim()
  if (envPath && envPass) {
    const abs = path.resolve(envPath)
    if (fs.existsSync(abs)) {
      return {
        file: abs,
        pass: envPass,
        alias: String(process.env.BLASTI_KEY_ALIAS || 'blasti').trim() || 'blasti',
        storeType: null,
        source: 'BLASTI_KEYSTORE_PATH env',
      }
    }
  }
  // 2) Uploaded keystore (LEGACY plaintext blasti-release-signing.json — the
  //    v2/hardened config was already consumed by branch 0 above; a hardened
  //    config reaching this branch means its secrets could NOT be decrypted,
  //    and using its ciphertext as a password would only confuse keytool).
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(androidDir, 'blasti-release-signing.json'), 'utf8'))
    const isHardened = typeof cfg?.storePasswordEnc === 'string'
    if (cfg && cfg.storeFile && !isHardened) {
      const abs = path.resolve(androidDir, String(cfg.storeFile))
      if (fs.existsSync(abs)) {
        const pass = String(cfg.storePassword || '').trim() || envPass
        if (pass) {
          return {
            file: abs,
            pass,
            alias: String(cfg.keyAlias || 'blasti').trim() || 'blasti',
            storeType: cfg.storeType ? String(cfg.storeType) : null,
            source: 'uploaded signing key',
          }
        }
      }
    }
  } catch { /* absent / unreadable */ }
  // 3) Stable distribution keystore
  const stable = path.join(androidDir, 'app', 'blasti-signing.p12')
  if (fs.existsSync(stable)) {
    return { file: stable, pass: 'blasti-mobile', alias: 'blasti', storeType: 'PKCS12', source: 'stable distribution key' }
  }
  return null
}

/** The keystore certificate's SHA-256 fingerprint via keytool -list. */
function keystoreCertSha256(info: KeystoreInfo, keytool: string): string | null {
  const args = ['-list', '-keystore', info.file, '-storepass', info.pass, '-alias', info.alias]
  if (info.storeType) args.push('-storetype', info.storeType)
  const r = run(keytool, args, 60000)
  if (r.status !== 0) return null
  let m = /Certificate fingerprint \(SHA-256\)\s*:\s*([0-9a-fA-F:]+)/.exec(r.stdout)
  if (!m) m = /([0-9A-F]{2}:){15}[0-9A-F]{2}/.exec(r.stdout)
  return m ? m[1] : null
}

/** Signer SHA-256 out of `apksigner verify --print-certs` output. */
function signerShaFromApksignerOutput(out: string): string | null {
  const m = /Signer\s+\d+\s+certificate SHA-256 digest:\s*([0-9a-fA-F:]+)/.exec(out || '')
  return m ? m[1] : null
}

/** Signer SHA-256 out of `keytool -printcert -jarfile` output. */
function signerShaFromKeytoolOutput(out: string): string | null {
  const m = /SHA256:\s*([0-9a-fA-F:]{20,})/.exec(out || '')
  return m ? m[1] : null
}

/**
 * The full gate for an uploaded android artifact (release APK or AAB).
 * Writes NO files, spawns only the verification tools. `repoRoot` locates
 * .android-env.json and the mobile android project (signing sources).
 */
export function verifyAndroidArtifactSignature(
  kind: 'apk' | 'aab',
  filePath: string,
  repoRoot?: string,
): SignatureCheckResult {
  const keytool = resolveKeytool(repoRoot)
  if (kind === 'aab' && !keytool) {
    return { ok: true, status: 'skipped', reason: 'no JDK/keytool on this machine — signature not evaluated' }
  }
  const javaHome = resolveJavaHome(repoRoot)
  const apksigner = resolveApksigner(resolveAndroidSdk(path.join(repoRoot || process.cwd(), 'apps', 'mobile', 'android'), repoRoot))
  if (kind === 'apk' && !apksigner && !keytool) {
    return { ok: true, status: 'skipped', reason: 'no Android build-tools (apksigner) and no JDK (keytool) on this machine — signature not evaluated' }
  }

  // ── Signed gate ───────────────────────────────────────────────────────────
  let signerSha: string | null = null
  let tool = ''
  if (kind === 'apk' && apksigner) {
    const r = run(apksigner, ['verify', '--print-certs', filePath], 180000)
    tool = 'apksigner verify'
    if (r.status !== 0) {
      const detail = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(0, 2).join(' — ')
      return { ok: false, status: 'rejected', reason: `unsigned or invalid APK (${tool} failed${detail ? `: ${detail}` : ''})`, tool }
    }
    signerSha = signerShaFromApksignerOutput(r.stdout)
  } else if (keytool) {
    // AAB always; APK falls back here only when apksigner is missing — keytool
    // sees the JAR/v1 signature (an APK signed v2-only would read as unsigned,
    // so this fallback only ever runs on machines without build-tools).
    const r = run(keytool, ['-printcert', '-jarfile', filePath], 120000)
    tool = 'keytool -printcert -jarfile'
    if (r.status !== 0) {
      if (kind === 'apk' && !apksigner) {
        return { ok: true, status: 'skipped', reason: 'APK carries no v1 JAR signature and no apksigner exists to check v2/v3 — signature not evaluated', tool }
      }
      const detail = ((r.stderr || '') + (r.stdout || '')).trim().split('\n').slice(0, 2).join(' — ')
      return { ok: false, status: 'rejected', reason: `unsigned or invalid ${kind.toUpperCase()} (${tool} failed${detail ? `: ${detail}` : ''})`, tool }
    }
    signerSha = signerShaFromKeytoolOutput(r.stdout)
  } else {
    return { ok: true, status: 'skipped', reason: 'no signature tool available — signature not evaluated' }
  }

  // ── Correct-key gate ──────────────────────────────────────────────────────
  const expectedInfo = activeKeystoreInfo(repoRoot)
  if (!expectedInfo) {
    return { ok: true, status: 'verified', reason: `signed (${tool}) — no keystore configured to compare the key against`, signerSha256: signerSha ? normalizeFp(signerSha) : undefined, tool }
  }
  if (!signerSha) {
    return { ok: true, status: 'verified', reason: `signed (${tool}) — signer digest not printed, key not compared`, tool }
  }
  if (!keytool) {
    return { ok: true, status: 'verified', reason: `signed (${tool}) — key comparison unavailable (no keytool)`, signerSha256: normalizeFp(signerSha), tool }
  }
  const expectedSha = keystoreCertSha256(expectedInfo, keytool)
  if (!expectedSha) {
    return { ok: true, status: 'verified', reason: `signed (${tool}) — expected keystore (${expectedInfo.source}) unreadable, key not compared`, signerSha256: normalizeFp(signerSha), tool }
  }
  const got = normalizeFp(signerSha)
  const want = normalizeFp(expectedSha)
  if (got !== want) {
    return {
      ok: false,
      status: 'rejected',
      reason: `SIGNED WITH THE WRONG KEY — artifact signer ${got.slice(0, 16)}… ≠ expected ${expectedInfo.source} ${want.slice(0, 16)}… (devices holding the previous build can never install this; upload the artifact signed with the configured key)`,
      signerSha256: got,
      expectedSha256: want,
      tool,
    }
  }
  return { ok: true, status: 'verified', reason: `signed with the CORRECT key (${expectedInfo.source}) via ${tool}`, signerSha256: got, expectedSha256: want, tool }
}

/** Legacy upload location (pre-Round-15 binaries) — shared shape with app-versions.ts. */
export const LEGACY_UPLOAD_DIR = path.join(os.tmpdir(), 'blasti-app-uploads')
