/**
 * Standalone ZERO-DB, ZERO-PII Oracle Public Mirror server (Channel 9.4 receiver).
 *
 * Runs on Oracle VPS (127.0.0.1:3004) as `blasti-oracle-mirror.service`:
 *   - ZERO PostgreSQL connection, ZERO personal secrets, ~25 MB RAM.
 *   - Receives outbound one-way allowlisted snapshots from the Algerian
 *     national node (`POST /api/dual-node/ingest`).
 *   - Serves read-only mirror at `GET /api/dual-node/public-mirror`.
 *   - Exposes machine-token-authenticated node telemetry & safe Debian package
 *     management for the Admin Server Info page (ZERO personal data):
 *       GET  /api/dual-node/node-info
 *       GET  /api/dual-node/packages
 *       POST /api/dual-node/packages/update
 *       POST /api/dual-node/packages/uninstall
 */

import { createHash, timingSafeEqual } from 'crypto'
import fs from 'fs'
import path from 'path'
import {
  collectNodeSnapshot,
  listInstalledPackages,
  updateSystemPackage,
  uninstallSystemPackage,
} from '../apps/api/src/lib/node-packages'

const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number.parseInt(process.env.API_PORT || '3004', 10) || 3004
const MIRROR_DIR = path.resolve(process.env.BLASTI_PUBLIC_MIRROR_DIR || '/var/lib/blasti/public-mirror')
const SNAPSHOT_FILE = path.join(MIRROR_DIR, 'snapshot.json')

const FORBIDDEN_PII_KEYS = new Set([
  'userid', 'ownerid', 'email', 'phonenumber', 'phone', 'passwordhash',
  'fcmtoken', 'devicetoken', 'devicefingerprint', 'ipaddress', 'requestip',
  'walkincustomername', 'fullname', 'fullnamear', 'fullnamefr',
  'nif', 'nis', 'rib', 'rc', 'taxid', 'nrc',
])

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

function verifyToken(received: string | null): boolean {
  const expected = (process.env.DUAL_NODE_PUSH_TOKEN || '').trim()
  if (!expected || !received) return false
  const a = Buffer.from(received.trim(), 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function findForbiddenKey(value: unknown, trail = ''): string | null {
  if (!value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenKey(value[i], `${trail}[${i}]`)
      if (hit) return hit
    }
    return null
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PII_KEYS.has(k.toLowerCase())) return trail ? `${trail}.${k}` : k
    const hit = findForbiddenKey(v, trail ? `${trail}.${k}` : k)
    if (hit) return hit
  }
  return null
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url)

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/dual-node/status')) {
      return json({
        status: 'ok',
        role: 'oracle',
        mirrorSnapshotPresent: fs.existsSync(SNAPSHOT_FILE),
        kAnonymityThreshold: 5,
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/dual-node/ingest') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const raw = await req.text()
      const digest = sha256Hex(raw)
      const expected = (req.headers.get('x-payload-sha256') || '').trim().toLowerCase()
      if (expected && expected !== digest) {
        return json({ success: false, error: 'SHA-256 mismatch' }, 400)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return json({ success: false, error: 'Invalid JSON payload' }, 400)
      }
      const leak = findForbiddenKey(parsed)
      if (leak) {
        console.error(`[oracle-mirror] REJECTED forbidden PII key="${leak}" sha256=${digest}`)
        return json({ success: false, error: `Rejected by PII guard: ${leak}` }, 422)
      }
      await fs.promises.mkdir(MIRROR_DIR, { recursive: true })
      const tmp = `${SNAPSHOT_FILE}.tmp`
      await fs.promises.writeFile(tmp, raw, 'utf8')
      await fs.promises.rename(tmp, SNAPSHOT_FILE)
      console.log(`[oracle-mirror] ingest ok bytes=${Buffer.byteLength(raw, 'utf8')} sha256=${digest}`)
      return json({ success: true, bytes: Buffer.byteLength(raw, 'utf8'), sha256: digest })
    }

    if (req.method === 'GET' && url.pathname === '/api/dual-node/public-mirror') {
      if (!fs.existsSync(SNAPSHOT_FILE)) {
        return json({ success: false, error: 'No public snapshot ingested yet' }, 404)
      }
      const raw = await fs.promises.readFile(SNAPSHOT_FILE, 'utf8')
      return new Response(raw, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    // ── Machine-token-protected node telemetry & safe package ops ──
    if (url.pathname === '/api/dual-node/node-info' && req.method === 'GET') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const snapshot = await collectNodeSnapshot('oracle')
      return json({ success: true, node: snapshot })
    }

    if (url.pathname === '/api/dual-node/packages' && req.method === 'GET') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const packages = await listInstalledPackages()
      return json({ success: true, node: 'oracle', packages })
    }

    if (url.pathname === '/api/dual-node/packages/update' && req.method === 'POST') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const body = (await req.json().catch(() => ({}))) as { packageName?: string }
      const result = await updateSystemPackage(String(body.packageName || ''))
      return json(result, result.success ? 200 : (result.statusCode || 500))
    }

    if (url.pathname === '/api/dual-node/packages/uninstall' && req.method === 'POST') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const body = (await req.json().catch(() => ({}))) as { packageName?: string }
      const result = await uninstallSystemPackage(String(body.packageName || ''))
      return json(result, result.success ? 200 : (result.statusCode || 500))
    }

    return json({ success: false, error: 'Not found' }, 404)
  },
})

console.log(`[oracle-mirror] listening on http://${HOST}:${PORT} (ZERO-DB, ZERO-PII)`)
