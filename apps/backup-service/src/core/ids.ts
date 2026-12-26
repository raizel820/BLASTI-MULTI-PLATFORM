/** Sortable unique ids: 10-char millisecond time + 16 chars randomness
 *  (Crockford base32, ULID-compatible shape). Sorts by creation time. */
const ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function encodeTime(ms: number, len: number): string {
  let t = ms
  let out = ''
  for (let i = 0; i < len; i++) {
    out = ALPHA[t % 32] + out
    t = Math.floor(t / 32)
  }
  return out
}

function encodeRandom(len: number): string {
  const bytes = new Uint8Array(len)
  crypto.getRandomValues(bytes)
  let out = ''
  for (let i = 0; i < len; i++) out += ALPHA[bytes[i] % 32]
  return out
}

export function newId(prefix?: string): string {
  const id = encodeTime(Date.now(), 10) + encodeRandom(16)
  return prefix ? `${prefix}_${id}` : id
}

export function newSnapshotId(): string {
  return newId('bs')
}

export function newJobId(): string {
  return newId('job')
}

export function newKeyId(): string {
  return `k1-${encodeTime(Date.now(), 8)}-${encodeRandom(8).toLowerCase()}`
}
