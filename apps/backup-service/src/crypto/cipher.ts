/**
 * BLASTI-ENC-1 framed AES-256-GCM encryption (spec 10.1-10.3).
 *
 * Layout (all integers big-endian):
 *   magic 'BLASTIENC1' (10 bytes)
 *   u32 headerLen
 *   header JSON: { fmt, alg, keyId, salt(b64), noncePrefix(b64), chunkSize, createdAt }
 *   frames...: u32 frameLen | u32 frameIndex | 16B tag | ct (<= chunkSize)
 *   final frame carries role:'footer' with ct = footer JSON:
 *     { role:'footer', plainSha256, plainBytes, frameCount }
 *
 * Per-frame: nonce = noncePrefix(4B) || counter(8B) (unique per file, NIST
 * SP 800-38D safe); per-file subkey = HKDF-SHA256(KEK, salt,
 * 'blasti-vault/file'); frame AAD = `${saltHex}|${frameIndex}|${role}`.
 * Plaintext/ciphertext hashes computed while streaming - large artifacts
 * never sit in RAM (spec 14). The footer frame is authenticated with role
 * 'footer' so data frames can never be re-interpreted.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { createHash } from 'node:crypto'
import type { KeyStore } from './keys'
import { mkdirp } from '../core/util'

export const MAGIC = Buffer.from('BLASTIENC1', 'ascii')
export const DEFAULT_CHUNK = 4 * 1024 * 1024

export interface SealResult {
  keyId: string
  plainSha256: string
  plainBytes: number
  ctSha256: string
  ctBytes: number
  chunkSize: number
}

export interface OpenResult {
  keyId: string
  plainSha256: string
  plainBytes: number
  footer: FooterJson
}

interface HeaderJson {
  fmt: 'BLASTI-ENC-1'
  alg: 'AES-256-GCM'
  keyId: string
  salt: string
  noncePrefix: string
  chunkSize: number
  createdAt: string
}

interface FooterJson {
  role: 'footer'
  plainSha256: string
  plainBytes: number
  frameCount: number
}

const HEADER_MAX = 64 * 1024

function hkdfSubkey(kek: Buffer, salt: Buffer): Buffer {
  return Buffer.from(crypto.hkdfSync('sha256', kek, salt, Buffer.from('blasti-vault/file'), 32))
}

function encryptFrame(
  subkey: Buffer,
  nonce: Buffer,
  aad: Buffer,
  plain: Buffer,
): { body: Buffer; tag: Buffer } {
  const cipher = crypto.createCipheriv('aes-256-gcm', subkey, nonce)
  cipher.setAAD(aad)
  const ct = Buffer.concat([cipher.update(plain), cipher.final()])
  return { body: ct, tag: cipher.getAuthTag() }
}

function decryptFrame(subkey: Buffer, nonce: Buffer, aad: Buffer, tag: Buffer, ct: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', subkey, nonce)
  decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ct), decipher.final()])
}

export class CipherEngine {
  constructor(
    private keys: KeyStore,
    public chunkSize = DEFAULT_CHUNK,
  ) {}

  async sealFile(src: string, dest: string): Promise<SealResult> {
    const keyId = this.keys.currentKeyId()
    if (!keyId) throw new Error('vault keys not initialized')
    const kek = this.keys.key(keyId)
    const salt = crypto.randomBytes(16)
    const noncePrefix = crypto.randomBytes(4)
    const subkey = hkdfSubkey(kek, salt)
    const header: HeaderJson = {
      fmt: 'BLASTI-ENC-1',
      alg: 'AES-256-GCM',
      keyId,
      salt: salt.toString('base64'),
      noncePrefix: noncePrefix.toString('base64'),
      chunkSize: this.chunkSize,
      createdAt: new Date().toISOString(),
    }
    const headerBuf = Buffer.from(JSON.stringify(header), 'utf8')

    mkdirp(path.dirname(dest))
    const tmp = `${dest}.tmp-${process.pid}`
    const out = fs.openSync(tmp, 'w')
    const plainHash = createHash('sha256')
    const ctHash = createHash('sha256')
    let plainBytes = 0
    let frameCount = 0
    let plainSha256 = ''

    try {
      const writeAll = (buf: Buffer) => {
        let off = 0
        while (off < buf.length) off += fs.writeSync(out, buf, off, buf.length - off)
        ctHash.update(buf)
        return buf.length
      }
      writeAll(MAGIC)
      const lenBuf = Buffer.alloc(4)
      lenBuf.writeUInt32BE(headerBuf.length, 0)
      writeAll(lenBuf)
      writeAll(headerBuf)

      const pushFrame = (frameIndex: number, plain: Buffer, role: 'data' | 'footer'): void => {
        const counter = Buffer.alloc(8)
        counter.writeUInt32BE(0, 0)
        counter.writeUInt32BE(frameIndex, 4)
        const nonce = Buffer.concat([noncePrefix, counter])
        const { body, tag } = encryptFrame(subkey, nonce, Buffer.from(`${salt.toString('hex')}|${frameIndex}|${role}`), plain)
        const fl = Buffer.alloc(4)
        fl.writeUInt32BE(4 + 16 + body.length, 0)
        const fi = Buffer.alloc(4)
        fi.writeUInt32BE(frameIndex, 0)
        writeAll(fl)
        writeAll(fi)
        writeAll(tag)
        if (body.length > 0) writeAll(body)
      }

      const stream = fs.createReadStream(src, { highWaterMark: this.chunkSize })
      for await (const chunk of stream) {
        const buf = chunk as Buffer
        plainHash.update(buf)
        plainBytes += buf.length
        pushFrame(frameCount++, buf, 'data')
      }

      plainSha256 = plainHash.digest('hex')
      const footer: FooterJson = { role: 'footer', plainSha256, plainBytes, frameCount }
      pushFrame(frameCount, Buffer.from(JSON.stringify(footer), 'utf8'), 'footer')
    } catch (err) {
      fs.closeSync(out)
      try {
        fs.unlinkSync(tmp)
      } catch {
        /* best effort */
      }
      throw err
    }
    fs.closeSync(out)

    const finalPath = `${dest}.be1`
    fs.renameSync(tmp, finalPath)
    const ctBytes = fs.statSync(finalPath).size
    const ctSha256 = ctHash.digest('hex')
    return { keyId, plainSha256, plainBytes, ctSha256, ctBytes, chunkSize: this.chunkSize }
  }

  openFile(
    src: string,
    dest: string,
    opts?: { expectPlainSha256?: string; expectPlainBytes?: number },
  ): OpenResult {
    const fd = fs.openSync(src, 'r')
    const tmp = `${dest}.tmp-${process.pid}`
    let out: number | null = null
    try {
      const magic = Buffer.alloc(10)
      readFull(fd, magic, 0)
      if (!magic.equals(MAGIC)) throw new Error(`not a BLASTI-ENC-1 file: ${path.basename(src)}`)

      const lenBuf = Buffer.alloc(4)
      readFull(fd, lenBuf, 10)
      const headerLen = lenBuf.readUInt32BE(0)
      if (headerLen <= 0 || headerLen > HEADER_MAX) throw new Error('corrupt header length')
      const headerBuf = Buffer.alloc(headerLen)
      readFull(fd, headerBuf, 14)
      const header = JSON.parse(headerBuf.toString('utf8')) as HeaderJson
      if (header.fmt !== 'BLASTI-ENC-1' || header.alg !== 'AES-256-GCM') throw new Error('unsupported encryption format')
      const kek = this.keys.key(header.keyId)
      const salt = Buffer.from(header.salt, 'base64')
      const noncePrefix = Buffer.from(header.noncePrefix, 'base64')
      const subkey = hkdfSubkey(kek, salt)

      mkdirp(path.dirname(dest))
      out = fs.openSync(tmp, 'w')
      const plainHash = createHash('sha256')
      let plainBytes = 0
      let expectedFrame = 0
      let footer: FooterJson | null = null
      const fileSize = fs.fstatSync(fd).size
      let offset = 14 + headerLen

      while (offset < fileSize) {
        const flBuf = Buffer.alloc(4)
        readFull(fd, flBuf, offset)
        const frameLen = flBuf.readUInt32BE(0)
        if (frameLen < 20 || frameLen > 20 + header.chunkSize + 4096) {
          throw new Error(`corrupt frame length at offset ${offset}`)
        }
        const fiBuf = Buffer.alloc(4)
        readFull(fd, fiBuf, offset + 4)
        const idx = fiBuf.readUInt32BE(0)
        const tag = Buffer.alloc(16)
        readFull(fd, tag, offset + 8)
        const ctLen = frameLen - 20
        const ct = Buffer.alloc(ctLen)
        readFull(fd, ct, offset + 24)

        const counter = Buffer.alloc(8)
        counter.writeUInt32BE(0, 0)
        counter.writeUInt32BE(idx, 4)
        const nonce = Buffer.concat([noncePrefix, counter])

        // the footer is the ONLY frame with role 'footer'; try data role at
        // its expected index first, footer role as fallback for the last frame
        let plain: Buffer | null = null
        let role: 'data' | 'footer' = 'data'
        if (idx === expectedFrame) {
          const aad = Buffer.from(`${salt.toString('hex')}|${idx}|data`)
          try {
            plain = decryptFrame(subkey, nonce, aad, tag, ct)
          } catch {
            plain = null
          }
        }
        if (!plain) {
          const aad = Buffer.from(`${salt.toString('hex')}|${idx}|footer`)
          try {
            plain = decryptFrame(subkey, nonce, aad, tag, ct)
            role = 'footer'
          } catch {
            throw new Error(`frame ${idx} failed authentication (corrupt or tampered artifact)`)
          }
        }

        if (role === 'footer') {
          footer = JSON.parse(plain.toString('utf8')) as FooterJson
        } else {
          plainHash.update(plain)
          plainBytes += plain.length
          writeAllSync(out, plain)
          expectedFrame += 1
        }
        offset += 4 + frameLen
      }
      if (!footer) throw new Error('missing footer - truncated artifact')

      // integrity verification BEFORE any restore consumes the data (spec 3)
      const computed = plainHash.digest('hex')
      if (computed !== footer.plainSha256) {
        throw new Error(`plaintext integrity failed: expected ${footer.plainSha256}, got ${computed}`)
      }
      if (plainBytes !== footer.plainBytes) throw new Error('plaintext size mismatch vs footer')
      if (opts?.expectPlainSha256 && opts.expectPlainSha256 !== computed) {
        throw new Error('manifest sha256 mismatch for artifact')
      }
      if (opts?.expectPlainBytes != null && opts.expectPlainBytes !== plainBytes) {
        throw new Error('manifest size mismatch for artifact')
      }
      fs.closeSync(out)
      out = null
      fs.renameSync(tmp, dest)
      return { keyId: header.keyId, plainSha256: computed, plainBytes, footer }
    } finally {
      if (out !== null) fs.closeSync(out)
      fs.closeSync(fd)
      if (fs.existsSync(tmp) && !fs.existsSync(dest)) {
        try {
          fs.unlinkSync(tmp)
        } catch {
          /* keep disk clean best-effort */
        }
      }
    }
  }

  // bytes-level helpers for small payloads (manifests, escrow, provider cfg)
  async sealBytes(data: Uint8Array): Promise<Uint8Array> {
    const dir = fs.mkdtempSync('/tmp/vault-seal-')
    try {
      const src = path.join(dir, 'in')
      fs.writeFileSync(src, data)
      await this.sealFile(src, path.join(dir, 'out'))
      return fs.readFileSync(`${path.join(dir, 'out')}.be1`)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }

  openBytes(data: Uint8Array, opts?: { expectPlainSha256?: string }): Uint8Array {
    const dir = fs.mkdtempSync('/tmp/vault-open-')
    try {
      const src = path.join(dir, 'in.be1')
      fs.writeFileSync(src, data)
      this.openFile(src, path.join(dir, 'out'), opts)
      return fs.readFileSync(path.join(dir, 'out'))
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

function writeAllSync(fd: number, buf: Buffer): void {
  let off = 0
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off)
}

function readFull(fd: number, buf: Buffer, position: number): void {
  let total = 0
  while (total < buf.length) {
    const n = fs.readSync(fd, buf, total, buf.length - total, position + total)
    if (n <= 0) throw new Error('unexpected EOF')
    total += n
  }
}
