/**
 * Security helpers: path traversal guards and identifier validation for the
 * restore paths (defense in depth - manifests are authenticated by the
 * cipher layer, but a restored tree must never be able to escape its target
 * root even if a manifest is tampered with by someone holding the key).
 */
import path from 'node:path'

/** join targetRoot + a manifest logicalPath, refusing traversal */
export function safeJoin(root: string, logicalPath: string): string {
  if (typeof logicalPath !== 'string' || logicalPath.length === 0 || logicalPath.length > 1024) {
    throw new Error(`unsafe restore path (length): ${String(logicalPath).slice(0, 40)}`)
  }
  if (logicalPath.includes('\0') || /(^|\/)\.\.(\/|$)/.test(logicalPath) || path.isAbsolute(logicalPath)) {
    throw new Error(`unsafe restore path (traversal): ${logicalPath.slice(0, 80)}`)
  }
  const resolved = path.resolve(root, logicalPath)
  const normalizedRoot = path.resolve(root)
  if (resolved !== normalizedRoot && !resolved.startsWith(normalizedRoot + path.sep)) {
    throw new Error(`unsafe restore path (escape): ${logicalPath.slice(0, 80)}`)
  }
  return resolved
}

/** SQL identifier guard (tables/columns replayed from backup artifacts) */
export function isValidSqlIdentifier(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(name)
}

/** constant-time string comparison for secrets */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) {
    // still burn comparable time to avoid length oracle
    crypto.timingSafeEqual(ab, ab)
    return false
  }
  return crypto.timingSafeEqual(ab, bb)
}

import crypto from 'node:crypto'
