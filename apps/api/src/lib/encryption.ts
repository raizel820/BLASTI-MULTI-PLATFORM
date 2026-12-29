/**
 * @blasti/api — Authenticated Encryption Utility (AES-256-GCM + legacy CBC)
 *
 * Law 18-07 / 25-11 Art. 38 hardening:
 *   - New encryptions use AES-256-GCM (authenticated encryption with 12-byte
 *     random nonce and 16-byte authentication tag), stored as a versioned
 *     JSON envelope: `{"v":2,"alg":"aes-256-gcm","iv":"...","data":"...","authTag":"..."}`.
 *   - `decrypt()` seamlessly reads BOTH v2 AES-256-GCM envelopes AND legacy
 *     v1 AES-256-CBC strings (`base64(iv):base64(ciphertext)`) so existing DB
 *     rows remain readable during upgrade/migration without data loss.
 *   - In production, fails closed if neither ENCRYPTION_KEY nor NEXTAUTH_SECRET
 *     is set (never falls back to a hardcoded dev key).
 */

import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'crypto'

const GCM_ALGORITHM = 'aes-256-gcm'
const GCM_IV_LENGTH = 12
const CBC_ALGORITHM = 'aes-256-cbc'

// Cache derived key in memory (scryptSync is expensive per call).
// Key cache keys off secret+salt so unit tests rotating env vars never read stale keys.
let _cachedKey: Buffer | null = null
let _cachedFingerprint = ''

function getKey(): Buffer {
  const secret = process.env.ENCRYPTION_KEY || process.env.NEXTAUTH_SECRET
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('ENCRYPTION_KEY (or NEXTAUTH_SECRET) must be set in production')
    }
  }
  const effectiveSecret = secret || 'fallback-dev-key-not-secure'
  // Salt defaults to the historical v1 salt so migrated legacy rows keep decrypting;
  // operators may override via ENCRYPTION_SALT on fresh deployments.
  const salt = process.env.ENCRYPTION_SALT || 'blast1-salt-v1'
  const fp = `${effectiveSecret.length}:${salt}:${effectiveSecret.slice(0, 4)}:${effectiveSecret.slice(-4)}`
  if (_cachedKey && _cachedFingerprint === fp) return _cachedKey
  _cachedKey = scryptSync(effectiveSecret, salt, 32)
  _cachedFingerprint = fp
  return _cachedKey
}

/**
 * Returns true when `value` matches either our v2 AES-256-GCM JSON envelope
 * or our legacy v1 AES-256-CBC `base64(iv):base64(ciphertext)` shape.
 */
export function isEncryptedEnvelope(value: string): boolean {
  const v = value.trim()
  if (v.startsWith('{')) {
    try {
      const o = JSON.parse(v) as Record<string, unknown>
      return typeof o.iv === 'string' && typeof o.data === 'string' && typeof o.authTag === 'string'
    } catch {
      return false
    }
  }
  const parts = v.split(':')
  if (parts.length !== 2) return false
  const [ivB64, dataB64] = parts
  if (!ivB64 || !dataB64) return false
  const b64Re = /^[A-Za-z0-9+/]+=*$/
  if (!b64Re.test(ivB64) || !b64Re.test(dataB64)) return false
  try {
    return Buffer.from(ivB64, 'base64').length === 16 && Buffer.from(dataB64, 'base64').length >= 16
  } catch {
    return false
  }
}

/**
 * Encrypt a plaintext string using AES-256-GCM.
 * Returns a JSON envelope string `{ v: 2, alg: 'aes-256-gcm', iv, data, authTag }`.
 */
export function encrypt(plaintext: string): string {
  const iv = randomBytes(GCM_IV_LENGTH)
  const key = getKey()
  const cipher = createCipheriv(GCM_ALGORITHM, key, iv)
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  const authTag = cipher.getAuthTag()
  return JSON.stringify({
    v: 2,
    alg: GCM_ALGORITHM,
    iv: iv.toString('base64'),
    data: encrypted.toString('base64'),
    authTag: authTag.toString('base64'),
  })
}

/**
 * Decrypt either a v2 AES-256-GCM JSON envelope or a legacy v1 AES-256-CBC
 * `base64(iv):base64(ciphertext)` string produced by older versions.
 */
export function decrypt(ciphertext: string): string {
  const trimmed = ciphertext.trim()
  const key = getKey()

  // v2 authenticated AES-256-GCM envelope
  if (trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as { iv?: string; data?: string; authTag?: string }
    if (!parsed.iv || !parsed.data || !parsed.authTag) {
      throw new Error('Invalid encrypted envelope')
    }
    const iv = Buffer.from(parsed.iv, 'base64')
    const data = Buffer.from(parsed.data, 'base64')
    const authTag = Buffer.from(parsed.authTag, 'base64')
    const decipher = createDecipheriv(GCM_ALGORITHM, key, iv)
    decipher.setAuthTag(authTag)
    return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
  }

  // Legacy v1 AES-256-CBC (`iv:ciphertext`) — read-only compatibility
  const parts = trimmed.split(':')
  if (parts.length !== 2) throw new Error('Invalid encrypted format')
  const iv = Buffer.from(parts[0], 'base64')
  const decipher = createDecipheriv(CBC_ALGORITHM, key, iv)
  let decrypted = decipher.update(parts[1], 'base64', 'utf8')
  decrypted += decipher.final('utf8')
  return decrypted
}
