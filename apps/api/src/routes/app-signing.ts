import { Hono } from 'hono'
import type { Context } from 'hono'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import { auditLog } from '../lib/audit'

/**
 * app-signing — release signing-key management for the Android build
 * (0.6.133, Public Apps Settings → App Signing).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY THIS ROUTE EXISTS
 *
 * Every BLASTI build used the committed distribution keystore
 * (apps/mobile/android/app/blasti-signing.p12). Agencies that publish to
 * Google Play need the AAB signed with THEIR OWN upload key. The admin now
 * uploads the keystore + passwords from the cloud UI; this route stores the
 * key material where the Gradle build reads it and verifies the credentials
 * BEFORE they are ever needed by a build, so a wrong password can never
 * surface as a mysterious failed `bundleRelease` hours later.
 *
 * CONTRACT WITH THE BUILD (app/build.gradle):
 *
 *   Keystore file  → <android>/uploaded-signing/release-key.<jks|keystore|p12>
 *   Config         → <android>/blasti-release-signing.json
 *     { storeFile, storeType, storePassword, keyAlias, keyPassword,
 *       originalName, sha256, verified, updatedAt }
 *
 * build.gradle resolves the RELEASE signing source in priority order:
 * uploaded key (this route) > CI env vars (BLASTI_KEYSTORE_PATH) >
 * stable committed keystore. bundleRelease (AAB) and assembleRelease (APK)
 * both consume it. This file + the keystore are GITIGNORED.
 *
 * SECURITY
 *   • GET never returns passwords — only presence flags + non-secret metadata.
 *   • POST/DELETE require an admin session (deploy-token is deliberately NOT
 *     accepted here — replacing the signing key is a secret-management op).
 *   • Every accepted/removed key is written to the audit log.
 */

const app = new Hono()

// ─── Build-machine paths ────────────────────────────────────────────────────
// The API runs from apps/api/src/routes — the monorepo root is four levels
// up. BLASTI_ANDROID_DIR overrides for non-standard checkouts (same env var
// idea as BLASTI_STORAGE_DIR).

function androidProjectDir(): string {
  const fromEnv = (process.env.BLASTI_ANDROID_DIR || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  const here = path.dirname(fileURLToPath(import.meta.url))
  // here = <repo>/apps/api/src/routes → four levels up = <repo> root
  return path.resolve(here, '..', '..', '..', '..', 'apps', 'mobile', 'android')
}

const KEY_DIR_NAME = 'uploaded-signing'
const CONFIG_NAME = 'blasti-release-signing.json'
const KEY_EXTENSIONS = ['.jks', '.keystore', '.p12']
const MAX_KEY_BYTES = 10 * 1024 * 1024 // keystores are KB-sized; 10 MB is generous

function configPath(): string {
  return path.join(androidProjectDir(), CONFIG_NAME)
}

function keyDir(): string {
  return path.join(androidProjectDir(), KEY_DIR_NAME)
}

/** Keystore container type from magic bytes — no keytool needed. */
function detectStoreType(buffer: Buffer): 'PKCS12' | 'JKS' {
  // JKS starts with the magic 0xFEEDFEED; PKCS12 is DER → ASN.1 SEQUENCE (0x30 0x82 …)
  if (buffer.length >= 4 && buffer[0] === 0xfe && buffer[1] === 0xed && buffer[2] === 0xfe && buffer[3] === 0xed) {
    return 'JKS'
  }
  return 'PKCS12'
}

// ─── keytool verification (available wherever a JDK is) ─────────────────────

interface KeytoolResult {
  available: boolean
  ok: boolean
  /** Honest failure reason for the admin UI (wrong password / alias missing / corrupt file). */
  error?: string
  sha256?: string
}

function keytoolBinary(): string | null {
  const javaHome = process.env.JAVA_HOME
  if (javaHome) {
    const candidate = path.join(javaHome, 'bin', process.platform === 'win32' ? 'keytool.exe' : 'keytool')
    if (fs.existsSync(candidate)) return candidate
  }
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['keytool'], { encoding: 'utf8' })
  if (probe.status === 0) {
    const first = String(probe.stdout || '').split(/\r?\n/)[0]?.trim()
    if (first) return first
  }
  return null
}

function verifyKeystore(
  filePath: string,
  storeType: string,
  storePassword: string,
  keyAlias: string,
  keyPassword: string,
): KeytoolResult {
  const tool = keytoolBinary()
  if (!tool) return { available: false, ok: false }

  const run = (args: string[]) =>
    spawnSync(tool, args, {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    })

  // 1. The keystore password itself.
  const list = run([
    '-list', '-v',
    '-keystore', filePath,
    '-storetype', storeType,
    '-storepass', storePassword,
  ])
  if (list.error) return { available: true, ok: false, error: `keytool failed to run: ${list.error.message}` }
  if (list.status !== 0) {
    const out = `${list.stderr || ''}\n${list.stdout || ''}`
    if (/password/i.test(out)) return { available: true, ok: false, error: 'Keystore password is incorrect.' }
    return { available: true, ok: false, error: 'The file is not a valid keystore (or is corrupt).' }
  }

  // 2. The alias must exist AND its private key must be retrievable with the
  //    key password (the JVM checks both together in one listing pass).
  const aliasList = run([
    '-list', '-v',
    '-keystore', filePath,
    '-storetype', storeType,
    '-storepass', storePassword,
    '-alias', keyAlias,
    '-keypass', keyPassword,
  ])
  if (aliasList.status !== 0) {
    const out = `${aliasList.stderr || ''}\n${aliasList.stdout || ''}`
    if (/password/i.test(out)) {
      return { available: true, ok: false, error: 'Key password is incorrect for this alias.' }
    }
    return { available: true, ok: false, error: `Alias "${keyAlias}" was not found in this keystore.` }
  }

  const combined = `${list.stdout || ''}\n${aliasList.stdout || ''}`
  const fp = /SHA256:\s*([0-9A-F:]{40,})/i.exec(combined)
  return { available: true, ok: true, sha256: fp ? fp[1].trim() : undefined }
}

// ─── Shared status builder ──────────────────────────────────────────────────

interface StoredSigningConfig {
  storeFile: string
  storeType: string
  storePassword: string
  keyAlias: string
  keyPassword: string
  originalName?: string
  sha256?: string
  verified?: boolean
  updatedAt?: string
}

function readConfig(): StoredSigningConfig | null {
  try {
    const raw = JSON.parse(fs.readFileSync(configPath(), 'utf8')) as Partial<StoredSigningConfig>
    const keyFile = raw.storeFile ? path.resolve(androidProjectDir(), String(raw.storeFile)) : null
    if (!keyFile || !fs.existsSync(keyFile)) return null
    return {
      storeFile: String(raw.storeFile),
      storeType: String(raw.storeType || 'PKCS12'),
      storePassword: String(raw.storePassword || ''),
      keyAlias: String(raw.keyAlias || 'blasti'),
      keyPassword: String(raw.keyPassword || raw.storePassword || ''),
      originalName: raw.originalName ? String(raw.originalName) : path.basename(keyFile),
      sha256: raw.sha256 ? String(raw.sha256) : undefined,
      verified: typeof raw.verified === 'boolean' ? raw.verified : undefined,
      updatedAt: raw.updatedAt ? String(raw.updatedAt) : undefined,
    }
  } catch {
    return null
  }
}

/** Which signing source the NEXT release build resolves to (build.gradle priority). */
function resolveBuildSource(): 'uploaded' | 'env' | 'stable' | 'none' {
  if (readConfig()) return 'uploaded'
  const envPath = (process.env.BLASTI_KEYSTORE_PATH || '').trim()
  if (envPath && process.env.BLASTI_KEYSTORE_PASSWORD && fs.existsSync(envPath)) return 'env'
  if (fs.existsSync(path.join(androidProjectDir(), 'app', 'blasti-signing.p12'))) return 'stable'
  return 'none'
}

function statusPayload() {
  const cfg = readConfig()
  const keyFile = cfg ? path.resolve(androidProjectDir(), cfg.storeFile) : null
  return {
    configured: !!cfg,
    signing: cfg
      ? {
          fileName: cfg.originalName,
          storedAs: path.basename(keyFile || ''),
          fileSize: keyFile ? fs.statSync(keyFile).size : null,
          storeType: cfg.storeType,
          keyAlias: cfg.keyAlias,
          // presence flags only — secrets NEVER leave the server
          storePasswordSet: cfg.storePassword.length > 0,
          keyPasswordSet: cfg.keyPassword.length > 0,
          sha256: cfg.sha256 || null,
          verified: cfg.verified ?? null,
          updatedAt: cfg.updatedAt || null,
        }
      : null,
    buildSource: resolveBuildSource(),
    stableKeyPresent: fs.existsSync(path.join(androidProjectDir(), 'app', 'blasti-signing.p12')),
    keytoolAvailable: !!keytoolBinary(),
  }
}

// ─── Routes ─────────────────────────────────────────────────────────────────

app.get('/', async (c: Context) => {
  try {
    await requireAdmin(c)
    return c.json({ success: true, ...statusPayload() })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

app.post('/', async (c: Context) => {
  let sessionUserId = ''
  try {
    const session = await requireAdmin(c)
    sessionUserId = session?.id || ''

    const formData = await c.req.formData()
    const file = formData.get('file') as File | null
    const storePassword = String(formData.get('storePassword') ?? '').trim()
    const keyAlias = String(formData.get('keyAlias') ?? '').trim()
    const keyPasswordRaw = String(formData.get('keyPassword') ?? '').trim()
    const storeTypeOverride = String(formData.get('storeType') ?? '').trim().toUpperCase()

    if (!file || typeof file === 'string') {
      return c.json({ success: false, error: 'No keystore file provided' }, 400)
    }
    if (!storePassword) {
      return c.json({ success: false, error: 'Keystore password is required' }, 400)
    }
    if (!keyAlias) {
      return c.json({ success: false, error: 'Key alias is required' }, 400)
    }

    const originalName = path.basename(file.name || 'release-key.jks')
    const ext = originalName.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || ''
    if (!KEY_EXTENSIONS.includes(ext)) {
      return c.json({ success: false, error: 'Unsupported key file type — upload a .jks, .keystore or .p12 file' }, 400)
    }
    if (file.size <= 0 || file.size > MAX_KEY_BYTES) {
      return c.json({ success: false, error: 'Keystore file is empty or too large (max 10 MB)' }, 400)
    }

    const buffer = Buffer.from(await file.arrayBuffer())
    const storeType =
      storeTypeOverride === 'PKCS12' || storeTypeOverride === 'JKS'
        ? storeTypeOverride
        : detectStoreType(buffer)
    const keyPassword = keyPasswordRaw || storePassword

    // Verify BEFORE writing anything the build could pick up — a wrong
    // password must be rejected here, not explode during a later bundleRelease.
    const verification = verifyKeystoreInMemory(buffer, ext, storeType, storePassword, keyAlias, keyPassword)
    if (verification.available && !verification.ok) {
      return c.json({ success: false, error: verification.error || 'Keystore verification failed' }, 400)
    }

    // Persist: fixed keystore filename keeps the dir clean across re-uploads;
    // config is written atomically (tmp + rename) so a build racing the save
    // can never read a half-written JSON.
    const dir = keyDir()
    fs.mkdirSync(dir, { recursive: true })
    const storedName = `release-key${ext}`
    const storedPath = path.join(dir, storedName)
    fs.writeFileSync(storedPath, buffer)

    const config: StoredSigningConfig = {
      // Relative to the ANDROID project dir — portable across clone locations.
      storeFile: `${KEY_DIR_NAME}/${storedName}`,
      storeType,
      storePassword,
      keyAlias,
      keyPassword,
      originalName,
      sha256: verification.sha256 || crypto.createHash('sha256').update(buffer).digest('hex'),
      verified: verification.ok,
      updatedAt: new Date().toISOString(),
    }
    const cfgPath = configPath()
    const tmpPath = `${cfgPath}.tmp`
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2))
    fs.renameSync(tmpPath, cfgPath)

    try {
      await auditLog.userAction({
        userId: sessionUserId,
        action: 'SETTINGS_UPDATE',
        entityType: 'QUEUE_SETTINGS',
        entityId: 'app-signing',
        details: {
          action: 'app-signing-key-replaced',
          fileName: originalName,
          storeType,
          keyAlias,
          verified: verification.ok,
        },
      })
    } catch { /* audit is best-effort */ }

    return c.json({
      success: true,
      message: verification.ok
        ? 'Signing key saved and verified — the next release AAB/APK build will be signed with it.'
        : 'Signing key saved (keytool not available on the server — credentials could not be pre-verified).',
      ...statusPayload(),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

app.delete('/', async (c: Context) => {
  let sessionUserId = ''
  try {
    const session = await requireAdmin(c)
    sessionUserId = session?.id || ''

    const hadConfig = !!readConfig()
    // Remove both artifacts + any stale tmp file. Deleting when nothing is
    // configured still succeeds (idempotent) so a UI glitch can never wedge
    // the admin out of the "reset" button.
    try { fs.rmSync(configPath(), { force: true }) } catch { /* best-effort */ }
    try { fs.rmSync(`${configPath()}.tmp`, { force: true }) } catch { /* best-effort */ }
    try { fs.rmSync(keyDir(), { recursive: true, force: true }) } catch { /* best-effort */ }

    if (hadConfig) {
      try {
        await auditLog.userAction({
          userId: sessionUserId,
          action: 'SETTINGS_UPDATE',
          entityType: 'QUEUE_SETTINGS',
          entityId: 'app-signing',
          details: { action: 'app-signing-key-removed' },
        })
      } catch { /* audit is best-effort */ }
    }

    return c.json({
      success: true,
      message: hadConfig
        ? 'Signing key removed — release builds fall back to the stable distribution key.'
        : 'No signing key was configured.',
      ...statusPayload(),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

/** keytool needs a real file on disk — verify via a temp file, always cleaned up. */
function verifyKeystoreInMemory(
  buffer: Buffer,
  ext: string,
  storeType: string,
  storePassword: string,
  keyAlias: string,
  keyPassword: string,
): KeytoolResult {
  const tool = keytoolBinary()
  if (!tool) return { available: false, ok: false }
  const tmp = path.join(keyDir(), `.verify-${Date.now()}${ext}`)
  fs.mkdirSync(path.dirname(tmp), { recursive: true })
  fs.writeFileSync(tmp, buffer)
  try {
    return verifyKeystore(tmp, storeType, storePassword, keyAlias, keyPassword)
  } finally {
    try { fs.rmSync(tmp, { force: true }) } catch { /* best-effort */ }
  }
}

export const appSigningRoutes = app
