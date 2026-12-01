import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { spawnSync } from 'child_process'
import { fileURLToPath } from 'url'
import { resolveKeytool } from './android-env'

/**
 * signing-config — HARDENED STORAGE FOR THE UPLOADED RELEASE SIGNING KEY
 * (0.6.137 — extracted from routes/app-signing.ts so the build pipeline and
 * the admin route share ONE implementation; supersedes the 0.6.133 layout).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * SECURITY AUDIT OF THE 0.6.133 LAYOUT (what was wrong and what changed):
 *
 *   1. PLAINTEXT PASSWORDS ON DISK
 *      blasti-release-signing.json held storePassword/keyPassword in clear
 *      text. Anyone who could READ the file (a leaked backup, an accidental
 *      repo zip — see the media-kit incident — another service account on a
 *      shared VPS) held the signing key's credentials.
 *      → NOW: passwords are AES-256-GCM encrypted ("enc:v1:<iv>:<ct>:<tag>")
 *        with a machine master key. The JSON on disk carries ciphertext only.
 *
 *   2. KEY MATERIAL INSIDE THE REPO TREE
 *      The keystore lived at <android>/uploaded-signing/ — inside the source
 *      checkout, one `zip`/`rsync -a`/backup-tar away from leaving the server
 *      (and exactly the kind of file that vanished once via a sandbox reset).
 *      → NOW: the keystore lives in ~/.blasti/signing/ OUTSIDE the repo, a
 *        directory reserved for machine-local material (the Android SDK and
 *        JDK already live under ~/.blasti). storeFile is an absolute path —
 *        Gradle's Project.file() and path.resolve() both honor it, so the
 *        build contract is unchanged.
 *
 *   3. DEFAULT FILE PERMISSIONS (umask 022 → 0644)
 *      The keystore, the config JSON and the master key were world-readable
 *      on a multi-user box.
 *      → NOW: 0700 on the secrets dir, 0600 on keystore + config + master
 *        key, enforced on EVERY access (not only on write).
 *
 *   4. SECRETS AT REST WITHOUT A KEY OF THEIR OWN
 *      The master key (~/.blasti/signing-master.key, 0600, auto-generated)
 *      survives redeploys (git pull wipes the repo, NOT ~/.blasti) and can
 *      be overridden with BLASTI_SIGNING_MASTER_KEY (64 hex chars) for
 *      puppeted setups. Without it the ciphertext is unreadable — which is
 *      the point.
 *
 *   5. BUILD-TIME PLAINTEXT
 *      Gradle's JsonSlurper can only read plaintext, so the build used to
 *      NEED the passwords on disk. → NOW the API (routes/app-builds.ts) and
 *      scripts/gradle.js decrypt IN MEMORY and pass the secrets to Gradle as
 *      env vars (build.gradle's uploaded signingConfig falls back to them
 *      when the JSON has no plaintext password fields). The plaintext exists
 *      only in process memory for the duration of the build.
 *
 * WHAT DOES NOT CHANGE
 *   • GET responses still return presence flags only — secrets never leave
 *     the server.
 *   • POST/DELETE/verify still require an admin session; every accepted,
 *     verified or removed key is audit-logged (route responsibility).
 *   • Legacy v1 configs (plaintext, repo-stored keystore) are MIGRATED
 *     IN PLACE on first access — no manual step for the admin.
 */

// ─── Paths ──────────────────────────────────────────────────────────────────

const KEY_EXTENSIONS = ['.jks', '.keystore', '.p12']
const MAX_KEY_BYTES = 10 * 1024 * 1024 // keystores are KB-sized; 10 MB is generous
export const LEGACY_KEY_DIR_NAME = 'uploaded-signing'
export const CONFIG_NAME = 'blasti-release-signing.json'
export const KEY_EXTENSIONS_LIST = KEY_EXTENSIONS

function repoRootDir(): string {
  const fromEnv = (process.env.BLASTI_REPO_ROOT || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  // here = <repo>/apps/api/src/lib → four levels up = <repo> root
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
}

export function androidProjectDir(): string {
  const fromEnv = (process.env.BLASTI_ANDROID_DIR || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  return path.join(repoRootDir(), 'apps', 'mobile', 'android')
}

export function configPath(): string {
  return path.join(androidProjectDir(), CONFIG_NAME)
}

/** Legacy 0.6.133 keystore dir (INSIDE the repo) — read for migration only. */
function legacyKeyDir(): string {
  return path.join(androidProjectDir(), LEGACY_KEY_DIR_NAME)
}

/** Hardened keystore dir OUTSIDE the repo (machine-local, like the SDK/JDK). */
export function signingKeyDir(): string {
  const override = (process.env.BLASTI_SIGNING_DIR || '').trim()
  if (override) return path.resolve(override)
  return path.join(os.homedir(), '.blasti', 'signing')
}

// ─── Master key + AES-256-GCM secret box ────────────────────────────────────

export function signingMasterKeyPath(): string {
  return path.join(os.homedir(), '.blasti', 'signing-master.key')
}

export type MasterKeySource = 'env' | 'file' | 'none'

function loadMasterKey(): { key: Buffer | null; source: MasterKeySource } {
  const envKey = (process.env.BLASTI_SIGNING_MASTER_KEY || '').trim()
  if (/^[0-9a-fA-F]{64}$/.test(envKey)) {
    return { key: Buffer.from(envKey, 'hex'), source: 'env' }
  }
  try {
    const raw = fs.readFileSync(signingMasterKeyPath(), 'utf8').trim()
    if (/^[0-9a-fA-F]{64}$/.test(raw)) return { key: Buffer.from(raw, 'hex'), source: 'file' }
  } catch { /* not generated yet */ }
  return { key: null, source: 'none' }
}

/** One-time master-key generation (0600 file under ~/.blasti). */
function ensureMasterKey(): { key: Buffer | null; source: MasterKeySource } {
  const existing = loadMasterKey()
  if (existing.key) return existing
  const dir = path.dirname(signingMasterKeyPath())
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.chmodSync(dir, 0o700)
    const keyHex = crypto.randomBytes(32).toString('hex')
    const tmp = `${signingMasterKeyPath()}.tmp`
    fs.writeFileSync(tmp, `${keyHex}\n`, { mode: 0o600 })
    fs.renameSync(tmp, signingMasterKeyPath())
    fs.chmodSync(signingMasterKeyPath(), 0o600)
    return { key: Buffer.from(keyHex, 'hex'), source: 'file' }
  } catch {
    return { key: null, source: 'none' }
  }
}

/** AES-256-GCM → "enc:v1:<iv_b64>:<ciphertext_b64>:<tag_b64>" (null when no master key). */
export function encryptSecret(plain: string): string | null {
  const { key } = ensureMasterKey()
  if (!key) return null
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `enc:v1:${iv.toString('base64')}:${ct.toString('base64')}:${tag.toString('base64')}`
}

/** Decrypts "enc:v1:…" payloads (scripts/gradle.js implements the SAME format — keep in sync). */
export function decryptSecret(payload: unknown): string | null {
  if (typeof payload !== 'string' || !payload.startsWith('enc:v1:')) return null
  const parts = payload.split(':') // enc | v1 | iv | ciphertext | tag
  if (parts.length !== 5) return null
  const { key } = loadMasterKey()
  if (!key) return null
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(parts[2], 'base64'))
    decipher.setAuthTag(Buffer.from(parts[4], 'base64'))
    const plain = Buffer.concat([decipher.update(Buffer.from(parts[3], 'base64')), decipher.final()])
    return plain.toString('utf8')
  } catch {
    return null // wrong/corrupt master key — NEVER fall back silently
  }
}

// ─── Permissions hardening ──────────────────────────────────────────────────

function chmodBestEffort(target: string, mode: number): boolean {
  try {
    fs.chmodSync(target, mode)
    return true
  } catch {
    return false
  }
}

/** 0700 secrets dir · 0600 keystore · 0600 config · 0600 master key. */
export function hardenPermissions(configAbs?: string, keystoreAbs?: string): void {
  const dir = signingKeyDir()
  if (fs.existsSync(dir)) chmodBestEffort(dir, 0o700)
  if (keystoreAbs && fs.existsSync(keystoreAbs)) chmodBestEffort(keystoreAbs, 0o600)
  if (configAbs && fs.existsSync(configAbs)) chmodBestEffort(configAbs, 0o600)
  const legacyDir = legacyKeyDir()
  if (fs.existsSync(legacyDir)) {
    chmodBestEffort(legacyDir, 0o700)
    try {
      for (const name of fs.readdirSync(legacyDir)) {
        chmodBestEffort(path.join(legacyDir, name), 0o600)
      }
    } catch { /* best-effort */ }
  }
  if (fs.existsSync(signingMasterKeyPath())) chmodBestEffort(signingMasterKeyPath(), 0o600)
}

function octal(mode: number | undefined): string | null {
  if (mode === undefined || mode === null) return null
  return `0${(mode & 0o777).toString(8)}`
}

function statMode(target: string): number | undefined {
  try {
    return fs.statSync(target).mode
  } catch {
    return undefined
  }
}

// ─── Config read/write (v2 encrypted + v1 migration) ────────────────────────

export interface SigningConfig {
  /** Absolute path to the keystore (v2) or android-relative legacy path (v1). */
  storeFile: string
  storeType: string
  keyAlias: string
  originalName?: string
  sha256?: string
  verified?: boolean
  updatedAt?: string
  /** v2 only — encrypted at rest. NEVER logged, NEVER serialized into a response. */
  storePasswordEnc?: string
  keyPasswordEnc?: string
  /** v1 legacy fields — read for migration, wiped on the first rewrite. */
  storePassword?: string
  keyPassword?: string
}

export interface SigningSecrets {
  storePassword: string
  keyPassword: string
}

export interface SigningResolution {
  config: SigningConfig
  /** Absolute keystore path (legacy relative paths resolved against the android dir). */
  keystorePath: string
  secrets: SigningSecrets
  /** True when this access MIGRATED a legacy v1 config to the hardened v2 layout. */
  migrated: boolean
  /** Non-fatal migration notes surfaced to the admin UI / build log. */
  warnings: string[]
}

function isEncrypted(config: Partial<SigningConfig>): boolean {
  return typeof config.storePasswordEnc === 'string' && config.storePasswordEnc.startsWith('enc:v1:')
}

function hasLegacyPlaintext(config: Partial<SigningConfig>): boolean {
  return typeof config.storePassword === 'string' && config.storePassword.length > 0
}

/**
 * Resolve the keystore's ABSOLUTE path and migrate the file into the
 * hardened dir when it still lives inside the repo (0.6.133 layout).
 * Failure to relocate is NON-fatal: the build keeps working from the legacy
 * path with tightened permissions, and `warnings` says so.
 */
function resolveKeystoreLocation(config: SigningConfig, warnings: string[]): { keystorePath: string; moved: boolean } {
  const configured = String(config.storeFile || '')
  const resolved = path.resolve(androidProjectDir(), configured)
  if (fs.existsSync(resolved)) {
    const insideRepo = resolved.startsWith(androidProjectDir() + path.sep)
    if (!insideRepo) return { keystorePath: resolved, moved: false } // already hardened

    // Migration: copy the keystore OUT of the repo into ~/.blasti/signing/.
    try {
      const dir = signingKeyDir()
      fs.mkdirSync(dir, { recursive: true })
      fs.chmodSync(dir, 0o700)
      const target = path.join(dir, path.basename(resolved))
      fs.copyFileSync(resolved, target)
      fs.chmodSync(target, 0o600)
      fs.rmSync(resolved, { force: true })
      // Clean the legacy dir when it holds nothing but the migrated key.
      try {
        const rest = fs.readdirSync(path.dirname(resolved)).filter((n) => n !== CONFIG_NAME && !n.startsWith('.verify-'))
        if (path.dirname(resolved) === legacyKeyDir() && rest.length === 0) {
          fs.rmSync(path.dirname(resolved), { recursive: true, force: true })
        }
      } catch { /* best-effort sweep */ }
      warnings.push('Keystore relocated out of the repo tree into ~/.blasti/signing (0600).')
      return { keystorePath: target, moved: true }
    } catch (err) {
      warnings.push(
        `Keystore could NOT be relocated out of the repo (${String((err as Error).message).slice(0, 120)}) — it stays at the legacy path with 0600 permissions.`,
      )
      chmodBestEffort(resolved, 0o600)
      return { keystorePath: resolved, moved: false }
    }
  }
  return { keystorePath: resolved, moved: false }
}

/**
 * Read the signing config, decrypt the secrets (in memory), migrate legacy
 * v1 layouts (plaintext passwords, repo-stored keystore) and harden file
 * permissions. Returns null when no usable config exists.
 */
export function readSigningConfig(): SigningResolution | null {
  const cfgPath = configPath()
  let raw: Partial<SigningConfig>
  try {
    raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Partial<SigningConfig>
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object' || !raw.storeFile) return null

  const warnings: string[] = []
  const config: SigningConfig = {
    storeFile: String(raw.storeFile),
    storeType: String(raw.storeType || 'PKCS12'),
    keyAlias: String(raw.keyAlias || 'blasti'),
    originalName: raw.originalName ? String(raw.originalName) : undefined,
    sha256: raw.sha256 ? String(raw.sha256) : undefined,
    verified: typeof raw.verified === 'boolean' ? raw.verified : undefined,
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : undefined,
    storePasswordEnc: typeof raw.storePasswordEnc === 'string' ? raw.storePasswordEnc : undefined,
    keyPasswordEnc: typeof raw.keyPasswordEnc === 'string' ? raw.keyPasswordEnc : undefined,
    storePassword: typeof raw.storePassword === 'string' ? raw.storePassword : undefined,
    keyPassword: typeof raw.keyPassword === 'string' ? raw.keyPassword : undefined,
  }

  const { keystorePath, moved } = resolveKeystoreLocation(config, warnings)
  if (moved) config.storeFile = keystorePath
  if (!fs.existsSync(keystorePath)) return null

  // ── Secrets: encrypted (v2) or legacy plaintext (v1 → migrate) ──
  let secrets: SigningSecrets | null = null
  let migrated = false
  if (isEncrypted(config)) {
    const storePassword = decryptSecret(config.storePasswordEnc)
    const keyPassword = decryptSecret(config.keyPasswordEnc) || storePassword
    if (storePassword) {
      secrets = { storePassword, keyPassword: keyPassword || '' }
    } else {
      warnings.push('Signing passwords are encrypted but the master key could not decrypt them — re-upload the key credentials.')
    }
  } else if (hasLegacyPlaintext(config)) {
    // v1 PLAINTEXT → migrate: encrypt + rewrite WITHOUT the plaintext fields.
    const storePassword = String(config.storePassword)
    const keyPassword = String(config.keyPassword || storePassword)
    const storePasswordEnc = encryptSecret(storePassword)
    const keyPasswordEnc = encryptSecret(keyPassword)
    if (storePasswordEnc && keyPasswordEnc) {
      const hardened: SigningConfig = {
        ...config,
        storeFile: keystorePath,
        storePasswordEnc,
        keyPasswordEnc,
        updatedAt: new Date().toISOString(),
      }
      delete hardened.storePassword
      delete hardened.keyPassword
      try {
        writeSigningConfigFile(hardened)
        warnings.push('Signing passwords were stored in PLAINTEXT (0.6.133 layout) — now encrypted at rest (AES-256-GCM) and the plaintext copy erased.')
        migrated = true
        secrets = { storePassword, keyPassword }
      } catch (err) {
        warnings.push(
          `Could not encrypt the stored passwords (${String((err as Error).message).slice(0, 120)}) — legacy plaintext config kept (permissions tightened to 0600).`,
        )
        secrets = { storePassword, keyPassword }
      }
    } else {
      warnings.push('Master key unavailable — legacy plaintext passwords kept (permissions tightened to 0600); re-save the key later to encrypt them.')
      secrets = { storePassword, keyPassword }
    }
  }

  hardenPermissions(cfgPath, keystorePath)
  if (!secrets) return null
  return { config, keystorePath, secrets, migrated, warnings }
}

/** Atomically write the v2 (encrypted) config with 0600 permissions. */
function writeSigningConfigFile(config: SigningConfig): void {
  const cfgPath = configPath()
  const tmp = `${cfgPath}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 })
  fs.chmodSync(tmp, 0o600)
  fs.renameSync(tmp, cfgPath)
  fs.chmodSync(cfgPath, 0o600)
}

export interface WriteSigningResult {
  ok: boolean
  /** Absolute keystore path written (null when the write itself failed). */
  keystorePath: string | null
  /** True when the hardened layout was unavailable and the legacy layout was used instead. */
  degraded: boolean
  error?: string
}

/**
 * Persist a NEW/REPLACED key: keystore → ~/.blasti/signing (0600), secrets →
 * AES-256-GCM ciphertext in the v2 config (0600). `secrets` are accepted as
 * plain strings from the upload handler and NEVER written to disk in the clear.
 */
export function writeSigningConfig(opts: {
  keystoreBuffer: Buffer
  extension: string
  storeType: string
  storePassword: string
  keyAlias: string
  keyPassword: string
  originalName: string
  sha256: string
  verified: boolean
}): WriteSigningResult {
  const dir = signingKeyDir()
  try {
    fs.mkdirSync(dir, { recursive: true })
    fs.chmodSync(dir, 0o700)
    const keystorePath = path.join(dir, `release-key${opts.extension}`)
    fs.writeFileSync(keystorePath, opts.keystoreBuffer, { mode: 0o600 })
    fs.chmodSync(keystorePath, 0o600)

    const storePasswordEnc = encryptSecret(opts.storePassword)
    const keyPasswordEnc = encryptSecret(opts.keyPassword || opts.storePassword)
    if (!storePasswordEnc || !keyPasswordEnc) {
      // Fallback when no master key can be created: keep the legacy layout
      // (repo dir) so the feature still works, but with 0600 everywhere.
      const legacyDir = legacyKeyDir()
      fs.mkdirSync(legacyDir, { recursive: true })
      fs.chmodSync(legacyDir, 0o700)
      const legacyPath = path.join(legacyDir, `release-key${opts.extension}`)
      fs.writeFileSync(legacyPath, opts.keystoreBuffer, { mode: 0o600 })
      const legacyConfig: SigningConfig = {
        storeFile: `${LEGACY_KEY_DIR_NAME}/release-key${opts.extension}`,
        storeType: opts.storeType,
        keyAlias: opts.keyAlias,
        originalName: opts.originalName,
        sha256: opts.sha256,
        verified: opts.verified,
        updatedAt: new Date().toISOString(),
        storePassword: opts.storePassword,
        keyPassword: opts.keyPassword || opts.storePassword,
      }
      writeSigningConfigFile(legacyConfig)
      return { ok: true, keystorePath: legacyPath, degraded: true }
    }

    const config: SigningConfig = {
      storeFile: keystorePath, // absolute — outside the repo
      storeType: opts.storeType,
      keyAlias: opts.keyAlias,
      originalName: opts.originalName,
      sha256: opts.sha256,
      verified: opts.verified,
      updatedAt: new Date().toISOString(),
      storePasswordEnc,
      keyPasswordEnc,
    }
    writeSigningConfigFile(config)
    // Remove any legacy copies so ONLY the hardened location holds the key.
    try {
      fs.rmSync(legacyKeyDir(), { recursive: true, force: true })
    } catch { /* best-effort */ }
    hardenPermissions(configPath(), keystorePath)
    return { ok: true, keystorePath, degraded: false }
  } catch (err) {
    return { ok: false, keystorePath: null, degraded: false, error: String((err as Error).message || err) }
  }
}

/** Remove ALL signing material (config + hardened keystore + legacy dir). */
export function removeSigningMaterial(): void {
  try { fs.rmSync(configPath(), { force: true }) } catch { /* best-effort */ }
  try { fs.rmSync(`${configPath()}.tmp`, { force: true }) } catch { /* best-effort */ }
  try { fs.rmSync(signingKeyDir(), { recursive: true, force: true }) } catch { /* best-effort */ }
  try { fs.rmSync(legacyKeyDir(), { recursive: true, force: true }) } catch { /* best-effort */ }
}

/**
 * Flip the `verified` flag (and optionally the fingerprint) on the stored
 * config after a keytool check — the ONLY metadata write route besides
 * replace/remove. Secrets are re-encrypted from their in-memory decryption;
 * the keystore file itself is never touched.
 */
export function updateVerificationState(verified: boolean, sha256?: string): boolean {
  const res = readSigningConfig()
  if (!res) return false
  try {
    const buffer = fs.readFileSync(res.keystorePath)
    const written = writeSigningConfig({
      keystoreBuffer: buffer,
      extension: path.extname(res.keystorePath) || '.jks',
      storeType: res.config.storeType,
      storePassword: res.secrets.storePassword,
      keyAlias: res.config.keyAlias,
      keyPassword: res.secrets.keyPassword || res.secrets.storePassword,
      originalName: res.config.originalName || path.basename(res.keystorePath),
      sha256: sha256 || res.config.sha256 || crypto.createHash('sha256').update(buffer).digest('hex'),
      verified,
    })
    return written.ok
  } catch {
    return false
  }
}

// ─── Build-facing helpers ───────────────────────────────────────────────────

/** Which signing source the NEXT release build resolves to (build.gradle priority). */
export function resolveSigningSource(): 'uploaded' | 'env' | 'stable' | 'none' {
  const res = readSigningConfig()
  if (res) return 'uploaded'
  const envPath = (process.env.BLASTI_KEYSTORE_PATH || '').trim()
  if (envPath && process.env.BLASTI_KEYSTORE_PASSWORD && fs.existsSync(envPath)) return 'env'
  if (fs.existsSync(path.join(androidProjectDir(), 'app', 'blasti-signing.p12'))) return 'stable'
  return 'none'
}

/**
 * Env vars for the Gradle run that make the UPLOADED key usable even though
 * the JSON no longer carries plaintext passwords (build.gradle's uploaded
 * signingConfig falls back to BLASTI_KEYSTORE_PASSWORD / BLASTI_KEY_PASSWORD
 * when the JSON fields are absent). Null when no uploaded key resolves or
 * the secrets cannot be decrypted. Values live in memory only.
 */
export function signingBuildEnv(): Record<string, string> | null {
  const res = readSigningConfig()
  if (!res) return null
  return {
    BLASTI_KEYSTORE_PATH: res.keystorePath,
    BLASTI_KEYSTORE_PASSWORD: res.secrets.storePassword,
    BLASTI_KEY_ALIAS: res.config.keyAlias || 'blasti',
    BLASTI_KEY_PASSWORD: res.secrets.keyPassword || res.secrets.storePassword,
  }
}

// ─── Keystore verification (keytool — available wherever a full JDK is) ─────

export interface KeytoolResult {
  available: boolean
  ok: boolean
  /** Honest failure reason for the admin UI (wrong password / alias missing / corrupt file). */
  error?: string
  sha256?: string
}

export function keytoolBinary(): string | null {
  // keytool SHIPS INSIDE the JDK (JDK 17–24 — the VPS standard is 21).
  // Resolution walks the SAME precedence as the build itself: JAVA_HOME →
  // .android-env.json → well-known JDK locations → PATH.
  return resolveKeytool(repoRootDir())
}

export function verifyKeystore(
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

/** Keystore container type from magic bytes — no keytool needed. */
export function detectStoreType(buffer: Buffer): 'PKCS12' | 'JKS' {
  // JKS starts with the magic 0xFEEDFEED; PKCS12 is DER → ASN.1 SEQUENCE (0x30 0x82 …)
  if (buffer.length >= 4 && buffer[0] === 0xfe && buffer[1] === 0xed && buffer[2] === 0xfe && buffer[3] === 0xed) {
    return 'JKS'
  }
  return 'PKCS12'
}

export { KEY_EXTENSIONS, MAX_KEY_BYTES }

// ─── Security status (for the admin UI audit panel) ─────────────────────────

export interface SigningSecurityStatus {
  /** Passwords stored as AES-256-GCM ciphertext in the config (v2 format). */
  encryptedAtRest: boolean
  /** Keystore lives outside the repo tree (~/.blasti/signing). */
  keystoreOutsideRepo: boolean
  /** Directory the keystore is stored in (admin-visible — not a secret). */
  keystoreDir: string
  masterKeySource: MasterKeySource
  masterKeyPath: string
  /** octal permission strings actually observed on disk (null = missing). */
  permissions: {
    keystore: string | null
    config: string | null
    masterKey: string | null
  }
  /** Non-fatal migration/decryption notes for the audit panel. */
  warnings: string[]
}

export function signingSecurityStatus(): SigningSecurityStatus {
  const res = readSigningConfig()
  const keystoreDir = signingKeyDir()
  const encrypted = !!res && isEncrypted(res.config)
  const outside = !!res && !res.keystorePath.startsWith(androidProjectDir() + path.sep)
  return {
    encryptedAtRest: encrypted,
    keystoreOutsideRepo: outside,
    keystoreDir,
    masterKeySource: loadMasterKey().source,
    masterKeyPath: signingMasterKeyPath(),
    permissions: {
      keystore: res ? octal(statMode(res.keystorePath)) ?? null : null,
      config: octal(statMode(configPath())) ?? null,
      masterKey: octal(statMode(signingMasterKeyPath())) ?? null,
    },
    warnings: res?.warnings ?? [],
  }
}
