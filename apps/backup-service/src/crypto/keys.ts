/**
 * Key management (spec 10):
 *  - 256-bit KEK lives ONLY in <keysDir>/key-<keyId>.bin (mode 0600).
 *    <keysDir> is OUTSIDE the backup data dir and is never uploaded.
 *  - Every blob is sealed with a per-file subkey derived via HKDF-SHA256
 *    (salt random per file) from the KEK; the header records the keyId.
 *  - VPS-loss recovery: a recovery kit wraps the KEK with a key derived from
 *    a human recovery code via scrypt. The kit is stored in <keysDir> and,
 *    opt-in (settings.encryption.escrowEnabled), uploaded to providers as
 *    keys/escrow-<keyId>.json - still useless to the provider without the
 *    code (spec 10.6 + 10.5 satisfied together).
 *  - Rotation: initRotation() creates a new key; old key files stay for old
 *    blobs. Blob headers carry their keyId.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { newKeyId } from '../core/ids'
import { mkdirp, atomicWriteJson } from '../core/util'

const SCRYPT_N = 1 << 15
const SCRYPT_R = 8
const SCRYPT_P = 1

export interface RecoveryKit {
  keyId: string
  createdAt: string
  scrypt: { salt: string; n: number; r: number; p: number }
  wrapped: { nonce: string; tag: string; ct: string }
}

export class KeyStore {
  constructor(readonly keysDir: string) {}

  private keyFile(keyId: string): string {
    return path.join(this.keysDir, `key-${keyId}.bin`)
  }

  currentKeyId(): string | null {
    const pointer = this.readPointer()
    return pointer?.keyId ?? null
  }

  private readPointer(): { keyId: string } | null {
    const file = path.join(this.keysDir, 'current.json')
    if (!fs.existsSync(file)) return null
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as { keyId: string }
    } catch {
      return null
    }
  }

  listKeyIds(): string[] {
    mkdirp(this.keysDir)
    return fs
      .readdirSync(this.keysDir)
      .filter((f) => /^key-.*\.bin$/.test(f))
      .map((f) => f.replace(/^key-/, '').replace(/\.bin$/, ''))
  }

  /** create the first key + recovery kit; returns the one-time recovery code */
  initialize(): { keyId: string; recoveryCode: string; created: boolean } {
    mkdirp(this.keysDir)
    const existing = this.currentKeyId()
    if (existing && fs.existsSync(this.keyFile(existing))) {
      const kit = this.loadRecoveryKit()
      if (kit) return { keyId: existing, recoveryCode: '', created: false }
      // key exists but kit lost: regenerate kit with a new code
      const key = this.readKey(existing)
      const code = generateRecoveryCode()
      this.writeRecoveryKit(existing, key, code)
      return { keyId: existing, recoveryCode: code, created: true }
    }
    const keyId = newKeyId()
    const key = crypto.randomBytes(32)
    fs.writeFileSync(this.keyFile(keyId), key, { mode: 0o600 })
    fs.chmodSync(this.keyFile(keyId), 0o600)
    atomicWriteJson(path.join(this.keysDir, 'current.json'), { keyId })
    const code = generateRecoveryCode()
    this.writeRecoveryKit(keyId, key, code)
    return { keyId, recoveryCode: code, created: true }
  }

  /** new key for future blobs; old keys retained for old snapshots */
  rotate(): { keyId: string; recoveryCode: string } {
    const keyId = newKeyId()
    const key = crypto.randomBytes(32)
    mkdirp(this.keysDir)
    fs.writeFileSync(this.keyFile(keyId), key, { mode: 0o600 })
    fs.chmodSync(this.keyFile(keyId), 0o600)
    atomicWriteJson(path.join(this.keysDir, 'current.json'), { keyId })
    const code = generateRecoveryCode()
    this.writeRecoveryKit(keyId, key, code)
    return { keyId, recoveryCode: code }
  }

  key(keyId: string | null): Buffer {
    const id = keyId ?? this.currentKeyId()
    if (!id) throw new Error('vault keys not initialized')
    const file = this.keyFile(id)
    if (!fs.existsSync(file)) throw new Error(`key ${id} not found in ${this.keysDir}`)
    return fs.readFileSync(file)
  }

  private writeRecoveryKit(keyId: string, key: Buffer, code: string): void {
    const salt = crypto.randomBytes(16)
    const wrapKey = Buffer.from(
      crypto.scryptSync(code.normalize('NFKC'), salt, 32, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, maxmem: 128 * 1024 * 1024 }),
    )
    const nonce = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', wrapKey, nonce)
    const ct = Buffer.concat([cipher.update(key), cipher.final()])
    const kit: RecoveryKit = {
      keyId,
      createdAt: new Date().toISOString(),
      scrypt: { salt: salt.toString('base64'), n: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      wrapped: { nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') },
    }
    atomicWriteJson(path.join(this.keysDir, `recovery-kit-${keyId}.json`), kit)
  }

  loadRecoveryKit(keyId?: string): RecoveryKit | null {
    const id = keyId ?? this.currentKeyId()
    if (!id) return null
    const file = path.join(this.keysDir, `recovery-kit-${id}.json`)
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8')) as RecoveryKit
    } catch {
      return null
    }
  }

  /** re-create the key from a kit + recovery code (fresh VPS scenario) */
  recoverFromKit(kit: RecoveryKit, code: string): string {
    const wrapKey = Buffer.from(
      crypto.scryptSync(code.normalize('NFKC'), Buffer.from(kit.scrypt.salt, 'base64'), 32, {
        N: kit.scrypt.n,
        r: kit.scrypt.r,
        p: kit.scrypt.p,
        maxmem: 128 * 1024 * 1024,
      }),
    )
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      wrapKey,
      Buffer.from(kit.wrapped.nonce, 'base64'),
    )
    decipher.setAuthTag(Buffer.from(kit.wrapped.tag, 'base64'))
    let key: Buffer
    try {
      key = Buffer.concat([decipher.update(Buffer.from(kit.wrapped.ct, 'base64')), decipher.final()])
    } catch {
      throw new Error('recovery code rejected: authentication failed')
    }
    if (key.length !== 32) throw new Error('recovery kit corrupted')
    mkdirp(this.keysDir)
    fs.writeFileSync(this.keyFile(kit.keyId), key, { mode: 0o600 })
    fs.chmodSync(this.keyFile(kit.keyId), 0o600)
    atomicWriteJson(path.join(this.keysDir, 'current.json'), { keyId: kit.keyId })
    fs.writeFileSync(path.join(this.keysDir, `recovery-kit-${kit.keyId}.json`), JSON.stringify(kit, null, 2))
    return kit.keyId
  }

  readKey(keyId: string): Buffer {
    return this.key(keyId)
  }

  /** encrypt/decrypt small JSON payloads (provider configs) with the current key */
  sealJson(value: unknown, keyId?: string): { keyId: string; nonce: string; tag: string; ct: string } {
    const id = keyId ?? this.currentKeyId()
    if (!id) throw new Error('vault keys not initialized')
    const key = this.key(id)
    const nonce = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce)
    const aad = Buffer.from(`json:${id}`)
    cipher.setAAD(aad)
    const plain = Buffer.from(JSON.stringify(value), 'utf8')
    const ct = Buffer.concat([cipher.update(plain), cipher.final()])
    return { keyId: id, nonce: nonce.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') }
  }

  openJson<T>(sealed: { keyId: string; nonce: string; tag: string; ct: string }): T {
    const key = this.key(sealed.keyId)
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.nonce, 'base64'))
    decipher.setAAD(Buffer.from(`json:${sealed.keyId}`))
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'))
    try {
      const plain = Buffer.concat([decipher.update(Buffer.from(sealed.ct, 'base64')), decipher.final()])
      return JSON.parse(plain.toString('utf8')) as T
    } catch {
      throw new Error(`sealed config failed authentication (key ${sealed.keyId})`)
    }
  }
}

/** 20-char grouped recovery code (5 x 4, unambiguous alphabet) */
export function generateRecoveryCode(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
  const bytes = crypto.randomBytes(20)
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length])
  return [0, 1, 2, 3, 4].map((g) => chars.slice(g * 4, g * 4 + 4).join('')).join('-')
}
