/**
 * minizip (0.6.147) — MINIMAL zip ENTRY EXTRACTOR (reader only, zero deps).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * bundletool wraps the universal APK in an `.apks` ARCHIVE (a plain zip whose
 * entries include `universal.apk` / `splits/universal.apk`). Pulling one entry
 * out of an archive does not justify a dependency: this reads the END OF
 * CENTRAL DIRECTORY record, walks the central directory to find the requested
 * entry, then inflates its data straight from the local file header —
 * supporting method 0 (stored) and method 8 (deflate), which is everything
 * bundletool's java.util.zip output produces. Memory stays bounded: only the
 * requested entry is decompressed.
 */

import fs from 'fs'
import path from 'path'
import zlib from 'zlib'

const EOCD_SIG = 0x06054b50 // PK\x05\x06
const CDH_SIG = 0x02014b50 // PK\x01\x02
const LFH_SIG = 0x04034b50 // PK\x03\x04

interface ZipEntry {
  name: string
  /** Absolute offset of the LOCAL file header. */
  localHeaderOffset: number
  compressedSize: number
  method: number
}

function findEocd(buf: Buffer): number {
  // EOCD is at least 22 bytes; the comment may be up to 65535 — scan back.
  const minStart = Math.max(0, buf.length - 22 - 65535)
  for (let i = buf.length - 22; i >= minStart; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i
  }
  return -1
}

function readCentralDirectory(fd: number, fileSize: number): ZipEntry[] {
  const maxScan = Math.min(fileSize, 22 + 65535)
  const tailStart = Math.max(0, fileSize - maxScan)
  const tail = Buffer.alloc(fileSize - tailStart)
  fs.readSync(fd, tail, 0, tail.length, tailStart)
  const eocdRel = findEocd(tail)
  if (eocdRel < 0) throw new Error('Not a zip archive (no EOCD record)')
  const eocdAbs = tailStart + eocdRel

  const entryCount = tail.readUInt16LE(eocdRel + 10)
  const cdSize = tail.readUInt32LE(eocdRel + 12)
  const cdOffset = tail.readUInt32LE(eocdRel + 16)

  const cd = Buffer.alloc(cdSize)
  fs.readSync(fd, cd, 0, cdSize, cdOffset)

  const entries: ZipEntry[] = []
  let off = 0
  for (let i = 0; i < entryCount && off + 46 <= cd.length; i++) {
    if (cd.readUInt32LE(off) !== CDH_SIG) break
    const method = cd.readUInt16LE(off + 10)
    const compressedSize = cd.readUInt32LE(off + 20)
    const nameLen = cd.readUInt16LE(off + 28)
    const extraLen = cd.readUInt16LE(off + 30)
    const commentLen = cd.readUInt16LE(off + 32)
    const localHeaderOffset = cd.readUInt32LE(off + 42)
    const name = cd.toString('utf8', off + 46, off + 46 + nameLen)
    entries.push({ name, localHeaderOffset, compressedSize, method })
    off += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

/**
 * Extract ONE entry from a zip file to `outPath`. Throws when the archive or
 * the entry is missing / unsupported. Returns the extracted byte count.
 */
export function extractZipEntry(zipPath: string, entryName: string, outPath: string): number {
  const fd = fs.openSync(zipPath, 'r')
  try {
    const fileSize = fs.fstatSync(fd).size
    const entries = readCentralDirectory(fd, fileSize)
    const entry = entries.find((e) => e.name === entryName)
      ?? entries.find((e) => e.name.replace(/^\/+/, '') === entryName.replace(/^\/+/, ''))
    if (!entry) {
      throw new Error(
        `Entry "${entryName}" not found in archive (has: ${entries.slice(0, 12).map((e) => e.name).join(', ')}${entries.length > 12 ? ' …' : ''})`,
      )
    }

    // Local file header: signature(4) version(2) flags(2) method(2) time(2)
    // date(2) crc(4) csize(4) usize(4) nameLen(2) extraLen(2) → 30 bytes.
    const lfh = Buffer.alloc(30)
    fs.readSync(fd, lfh, 0, 30, entry.localHeaderOffset)
    if (lfh.readUInt32LE(0) !== LFH_SIG) throw new Error('Corrupt zip entry (bad local header)')
    const nameLen = lfh.readUInt16LE(26)
    const extraLen = lfh.readUInt16LE(28)
    const dataStart = entry.localHeaderOffset + 30 + nameLen + extraLen

    const raw = Buffer.alloc(entry.compressedSize)
    fs.readSync(fd, raw, 0, entry.compressedSize, dataStart)

    let out: Buffer
    if (entry.method === 0) {
      out = raw
    } else if (entry.method === 8) {
      out = zlib.inflateRawSync(raw)
    } else {
      throw new Error(`Unsupported zip compression method ${entry.method}`)
    }

    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, out)
    return out.length
  } finally {
    fs.closeSync(fd)
  }
}

/** List the entry names of a zip (bounded — first 200). */
export function listZipEntries(zipPath: string): string[] {
  const fd = fs.openSync(zipPath, 'r')
  try {
    const fileSize = fs.fstatSync(fd).size
    return readCentralDirectory(fd, fileSize).map((e) => e.name).slice(0, 200)
  } finally {
    fs.closeSync(fd)
  }
}
