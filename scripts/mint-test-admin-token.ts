/**
 * Mint a SUPER_ADMIN session token for local API testing (sandbox only).
 * Hand-rolled HS256 JWT (same header/payload/secret as lib/auth.ts) — avoids
 * module-resolution issues outside apps/api.
 */
import { createHmac } from 'node:crypto'
import { SQL } from 'bun'

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

const s = new SQL('postgres://blasti:blasti@127.0.0.1:5432/blasti')
const rows = await s`SELECT id, username, "fullName", role, language, "avatarUrl", "activeSessionId" FROM "User" WHERE role = 'SUPER_ADMIN' ORDER BY "createdAt" ASC LIMIT 1`
await s.end()
if (rows.length === 0) {
  console.error('NO_SUPER_ADMIN')
  process.exit(1)
}
const u = rows[0]
const secret = process.env.NEXTAUTH_SECRET || 'blast1-d3v-s3cr3t-k3y-f0r-d3v3l0pm3nt-0nly'
const now = Math.floor(Date.now() / 1000)
const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
const payload = b64url(JSON.stringify({
  id: u.id,
  username: u.username,
  fullName: u.fullName,
  role: u.role,
  language: u.language ?? 'ar',
  avatarUrl: u.avatarUrl ?? null,
  agencyId: '',
  platform: 'web',
  // single-device gate: ride the account's ACTIVE session id (dev-only mint)
  ...(u.activeSessionId ? { sid: u.activeSessionId } : {}),
  iat: now,
  exp: now + 30 * 24 * 60 * 60,
}))
const sig = b64url(createHmac('sha256', new TextEncoder().encode(secret)).update(`${header}.${payload}`).digest())
console.log(`${header}.${payload}.${sig}`)
