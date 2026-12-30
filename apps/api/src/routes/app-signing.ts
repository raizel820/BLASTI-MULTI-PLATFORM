import { Hono } from 'hono'
import type { Context } from 'hono'
import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { fileURLToPath } from 'url'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import { auditLog } from '../lib/audit'
import { setupEnvCommand } from '../lib/android-env'
import {
  fetchOracleSigningStatus,
  verifyOracleSigningKey,
  isOracleSigningConfigured,
} from '../lib/oracle-signing-proxy'
import {
  androidProjectDir,
  configPath,
  readSigningConfig,
  writeSigningConfig,
  removeSigningMaterial,
  updateVerificationState,
  resolveSigningSource,
  verifyKeystore,
  keytoolBinary,
  detectStoreType,
  signingSecurityStatus,
  KEY_EXTENSIONS,
  MAX_KEY_BYTES,
  type KeytoolResult,
} from '../lib/signing-config'

/**
 * app-signing — release signing-key management for the Android build
 * (0.6.133, hardened 0.6.137 — Public Apps Settings → App Signing).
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
 *   Keystore file  → ~/.blasti/signing/release-key.<jks|keystore|p12>  (0600,
 *                     OUTSIDE the repo — see lib/signing-config.ts)
 *   Config         → <android>/blasti-release-signing.json (0600)
 *     v2: { storeFile(ABSOLUTE), storeType, keyAlias, originalName,
 *           sha256, verified, updatedAt, storePasswordEnc, keyPasswordEnc }
 *     — storePassword/keyPassword are AES-256-GCM CIPHERTEXT ("enc:v1:…");
 *       the master key lives at ~/.blasti/signing-master.key (0600). The
 *       build route + scripts/gradle.js decrypt IN MEMORY and hand the
 *       secrets to Gradle as env vars; the JSON on disk has no plaintext.
 *     Legacy v1 configs (plaintext storePassword/keyPassword, repo-stored
 *     keystore) are MIGRATED to this layout automatically on first access.
 *
 * build.gradle resolves the RELEASE signing source in priority order:
 * uploaded key (this route) > CI env vars (BLASTI_KEYSTORE_PATH) >
 * stable committed keystore. bundleRelease (AAB) and assembleRelease (APK)
 * both consume it. The config and the key are GITIGNORED / machine-local —
 * they never leave the build machine by git.
 *
 * SECURITY (audit findings → fixes, all implemented in lib/signing-config.ts)
 *   • Passwords ENCRYPTED at rest (AES-256-GCM + machine master key) — a
 *     leaked file or backup no longer yields the signing credentials.
 *   • Keystore + master key stored OUTSIDE the repo (~/.blasti/signing) so
 *     repo zips/backups/exports cannot carry them away.
 *   • Permissions enforced on every access: 0700 dir, 0600 files.
 *   • GET never returns passwords — only presence flags + non-secret metadata
 *     (fingerprint, alias, sizes, the security-audit block).
 *   • POST/DELETE/verify require an admin session (deploy-token is
 *     deliberately NOT accepted — replacing the signing key is a
 *     secret-management op).
 *   • Every accepted/removed/verified key is written to the audit log.
 */

const app = new Hono()

function repoRootDir(): string {
  const fromEnv = (process.env.BLASTI_REPO_ROOT || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  // here = <repo>/apps/api/src/routes → four levels up = <repo> root
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
}

// ─── Shared status builder ──────────────────────────────────────────────────

function statusPayload() {
  const res = readSigningConfig()
  const security = signingSecurityStatus()
  return {
    configured: !!res,
    signing: res
      ? {
          fileName: res.config.originalName || path.basename(res.keystorePath),
          storedAs: path.basename(res.keystorePath),
          fileSize: (() => { try { return fs.statSync(res.keystorePath).size } catch { return null } })(),
          storeType: res.config.storeType,
          keyAlias: res.config.keyAlias,
          // presence flags only — secrets NEVER leave the server
          storePasswordSet: res.secrets.storePassword.length > 0,
          keyPasswordSet: res.secrets.keyPassword.length > 0,
          sha256: res.config.sha256 || null,
          verified: res.config.verified ?? null,
          updatedAt: res.config.updatedAt || null,
        }
      : null,
    buildSource: resolveSigningSource(),
    stableKeyPresent: fs.existsSync(path.join(androidProjectDir(), 'app', 'blasti-signing.p12')),
    keytoolAvailable: !!keytoolBinary(),
    // 0.6.136 — exact one-command fix shown in the UI when keytool (i.e. the
    // JDK) is missing on this server.
    setupHint: setupEnvCommand(repoRootDir()),
    // 0.6.137 — SECURITY AUDIT BLOCK (honest state of the hardened store):
    // encryption-at-rest, keystore location, master-key source, permissions.
    security,
    // Non-fatal migration warnings (e.g. "plaintext upgraded to encrypted").
    migrationWarnings: res?.warnings ?? [],
  }
}

// ─── Routes ─────────────────────────────────────────────────────────────────

app.get('/', async (c: Context) => {
  try {
    await requireAdmin(c)
    const local = statusPayload()
    // 0.8.10 — On the lightweight National Node (no JDK / keystore), report
    // the real signing toolchain & keystore status from the Oracle node so
    // Admin stops falsely claiming signing tools/key are missing.
    if ((!local.keytoolAvailable || !local.configured) && isOracleSigningConfigured()) {
      const oracle = await fetchOracleSigningStatus()
      if (oracle?.reachable) {
        return c.json({
          success: true,
          ...local,
          executionNode: 'oracle',
          oracleSigning: oracle,
          configured: oracle.configured || local.configured,
          signing: oracle.signing ?? local.signing,
          buildSource: oracle.buildSource !== 'none' ? oracle.buildSource : local.buildSource,
          stableKeyPresent: oracle.stableKeyPresent || local.stableKeyPresent,
          keytoolAvailable: oracle.keytoolAvailable || local.keytoolAvailable,
          security: oracle.security ?? local.security,
          migrationWarnings: oracle.migrationWarnings ?? local.migrationWarnings,
        })
      }
    }
    return c.json({ success: true, executionNode: 'local', ...local })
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

    // 0.8.10 — Prevent silently writing a dead local-only copy on the
    // lightweight National Node while Oracle holds the active signing keystore.
    const localState = statusPayload()
    if ((!localState.keytoolAvailable || !localState.configured) && isOracleSigningConfigured()) {
      const oracle = await fetchOracleSigningStatus()
      if (oracle?.reachable && oracle.configured) {
        return c.json(
          {
            success: false,
            error: 'The active release keystore is managed on the Oracle node (downloads.blastidz.online). Local upload on the National Node is blocked to avoid split-brain signing keys — update the key directly on Oracle if you need to rotate it.',
          },
          409,
        )
      }
    }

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
    const verification = verifyKeystoreBuffer(buffer, ext, storeType, storePassword, keyAlias, keyPassword)
    if (verification.available && !verification.ok) {
      return c.json({ success: false, error: verification.error || 'Keystore verification failed' }, 400)
    }

    // Persist through the hardened lib: keystore → ~/.blasti/signing (0600),
    // passwords → AES-256-GCM ciphertext in the v2 config (0600).
    const sha256 = verification.sha256 || crypto.createHash('sha256').update(buffer).digest('hex')
    const written = writeSigningConfig({
      keystoreBuffer: buffer,
      extension: ext,
      storeType,
      storePassword,
      keyAlias,
      keyPassword,
      originalName,
      sha256,
      verified: verification.ok,
    })
    if (!written.ok) {
      return c.json({ success: false, error: `Could not store the signing key: ${written.error}` }, 500)
    }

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
          encryptedAtRest: !written.degraded,
          storedOutsideRepo: !written.degraded,
        },
      })
    } catch { /* audit is best-effort */ }

    return c.json({
      success: true,
      message: verification.ok
        ? (written.degraded
          ? 'Signing key saved and verified (degraded storage: master key unavailable — credentials kept with 0600 permissions).'
          : 'Signing key saved and verified — encrypted at rest, stored outside the repo; the next release AAB/APK build will be signed with it.')
        : (written.degraded
          ? 'Signing key saved (keytool not available on the server — credentials could not be pre-verified; degraded storage: 0600 only).'
          : 'Signing key saved, encrypted at rest (keytool not available on the server — credentials could not be pre-verified).'),
      ...statusPayload(),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

app.post('/verify', async (c: Context) => {
  let sessionUserId = ''
  try {
    const session = await requireAdmin(c)
    sessionUserId = session?.id || ''

    const res = readSigningConfig()
    if (!res) {
      // 0.8.10 — delegate verification to Oracle when key lives there
      if (isOracleSigningConfigured()) {
        const remote = await verifyOracleSigningKey()
        return c.json(remote.payload, remote.status as never)
      }
      return c.json({ success: false, error: 'No signing key is configured — upload one first.' }, 400)
    }

    const tool = keytoolBinary()
    if (!tool) {
      if (isOracleSigningConfigured()) {
        const remote = await verifyOracleSigningKey()
        return c.json(remote.payload, remote.status as never)
      }
      return c.json(
        {
          success: false,
          error: `keytool is not available on this server — it ships INSIDE a JDK (the VPS standard is JDK 21), so install one first: ${setupEnvCommand(repoRootDir())}`,
        },
        400,
      )
    }

    // keytool needs a real file on disk — verify via a temp file, always cleaned up.
    const keyFile = res.keystorePath
    const tmp = path.join(path.dirname(keyFile), `.verify-${Date.now()}${path.extname(keyFile) || '.jks'}`)
    fs.writeFileSync(tmp, fs.readFileSync(keyFile), { mode: 0o600 })
    let verification: KeytoolResult
    try {
      verification = verifyKeystore(tmp, res.config.storeType, res.secrets.storePassword, res.config.keyAlias, res.secrets.keyPassword || res.secrets.storePassword)
    } finally {
      try { fs.rmSync(tmp, { force: true }) } catch { /* best-effort */ }
    }

    if (!verification.ok) {
      // Persist the honest state — a key that just failed verification must
      // not keep displaying as verified.
      updateVerificationState(false)
      return c.json({ success: false, error: verification.error || 'Keystore verification failed.', ...statusPayload() }, 400)
    }

    updateVerificationState(true, verification.sha256)

    try {
      await auditLog.userAction({
        userId: sessionUserId,
        action: 'SETTINGS_UPDATE',
        entityType: 'QUEUE_SETTINGS',
        entityId: 'app-signing',
        details: {
          action: 'app-signing-key-verified',
          keyAlias: res.config.keyAlias,
          storeType: res.config.storeType,
        },
      })
    } catch { /* audit is best-effort */ }

    return c.json({
      success: true,
      message: 'Signing key verified — the stored credentials open it and the fingerprint was captured.',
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

    const localState = statusPayload()
    if (!localState.configured && isOracleSigningConfigured()) {
      const oracle = await fetchOracleSigningStatus()
      if (oracle?.reachable && oracle.configured) {
        return c.json(
          {
            success: false,
            error: 'The active release keystore lives on the Oracle node (downloads.blastidz.online) — nothing exists locally on the National Node to remove.',
          },
          409,
        )
      }
    }

    const hadConfig = !!readSigningConfig()
    // Remove config + hardened keystore + any legacy copies (idempotent —
    // deleting when nothing is configured still succeeds so a UI glitch can
    // never wedge the admin out of the "reset" button).
    removeSigningMaterial()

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
        ? 'Signing key removed (keystore + encrypted credentials wiped) — release builds fall back to the stable distribution key.'
        : 'No signing key was configured.',
      ...statusPayload(),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

/** keytool needs a real file on disk — verify via a temp file, always cleaned up. */
function verifyKeystoreBuffer(
  buffer: Buffer,
  ext: string,
  storeType: string,
  storePassword: string,
  keyAlias: string,
  keyPassword: string,
): KeytoolResult {
  const tool = keytoolBinary()
  if (!tool) return { available: false, ok: false }
  // Temp file lives NEXT TO the (0700) hardened dir — never inside the repo
  // and never world-readable.
  const tmpPath = path.resolve(path.join(configPath(), '..', `.verify-${Date.now()}${ext}`))
  fs.mkdirSync(path.dirname(tmpPath), { recursive: true })
  fs.writeFileSync(tmpPath, buffer, { mode: 0o600 })
  try {
    return verifyKeystore(tmpPath, storeType, storePassword, keyAlias, keyPassword)
  } finally {
    try { fs.rmSync(tmpPath, { force: true }) } catch { /* best-effort */ }
  }
}

export const appSigningRoutes = app
