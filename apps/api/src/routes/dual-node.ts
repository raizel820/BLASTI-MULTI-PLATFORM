/**
 * @blasti/api — Dual-Node Channel 9.4 (Algeria National Node → Oracle Public Node)
 *
 * Implements the strict one-way, allowlisted, machine-authenticated sync
 * channel described in BLASTI-Dual-Node-Architecture.pdf §9.2, §9.4, §10.2, §14.5:
 *
 *   - Direction: National Node initiates OUTBOUND HTTPS POST to Oracle ONLY.
 *     Oracle NEVER holds DB credentials to the Algerian node (port 5432 shut).
 *   - Auth: dedicated machine token (`DUAL_NODE_PUSH_TOKEN`), separate from
 *     user JWTs and `NEXTAUTH_SECRET`.
 *   - Allowlist: ONLY non-personal public catalog rows (legal-entity fields
 *     with NO `ownerId`/`userId`/personal phone/fiscal secrets) and
 *     pre-aggregated anonymous statistics with `k >= 5` suppression.
 *   - Audit: every outbound push and inbound ingest logs type, byte size,
 *     SHA-256 digest, and timestamp (never personal values).
 *   - Leak guard: rejects payloads containing personal-identifier keys
 *     (`email`, `phoneNumber`, `userId`, `ownerId`, `passwordHash`, `fcmToken`,
 *     `ipAddress`, `requestIp`, `walkInCustomerName`, `fullName`).
 */

import { Hono } from 'hono'
import { createHash, timingSafeEqual } from 'crypto'
import fs from 'fs'
import path from 'path'
import { db } from '@blasti/db'
import { requireAdmin, authErrorResponse } from '../lib/auth'

const app = new Hono()

const MIN_K_ANONYMITY = 5

const FORBIDDEN_PII_KEYS = new Set([
  'userid',
  'ownerid',
  'email',
  'phonenumber',
  'phone',
  'passwordhash',
  'fcmtoken',
  'devicetoken',
  'devicefingerprint',
  'ipaddress',
  'requestip',
  'walkincustomername',
  'fullname',
  'fullnamear',
  'fullnamefr',
  'nif',
  'nis',
  'rib',
  'rc',
  'taxid',
  'nrc',
])

const PUBLIC_SNAPSHOT_DIR = process.env.BLASTI_PUBLIC_MIRROR_DIR
  ? path.resolve(process.env.BLASTI_PUBLIC_MIRROR_DIR)
  : path.join(process.cwd(), 'public-mirror')

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

function timingSafeMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

function verifyMachineToken(received: string | undefined): boolean {
  const expected = (process.env.DUAL_NODE_PUSH_TOKEN || '').trim()
  if (!expected || !received) return false
  return timingSafeMatch(received.trim(), expected)
}

function verifyDeployToken(received: string | undefined): boolean {
  const expected = (process.env.BLASTI_DEPLOY_TOKEN || process.env.DEPLOY_TOKEN || '').trim()
  if (!expected || !received) return false
  return timingSafeMatch(received.trim(), expected)
}

/** Recursively scans a JSON payload for any forbidden personal-data key. */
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
    if (FORBIDDEN_PII_KEYS.has(k.toLowerCase())) {
      return trail ? `${trail}.${k}` : k
    }
    const hit = findForbiddenKey(v, trail ? `${trail}.${k}` : k)
    if (hit) return hit
  }
  return null
}

/** Build the strict non-personal public export on the National Node. */
export async function buildPublicExportPayload() {
  const [agencies, categories, faqs, plans, totalAgencies, totalReservations] = await Promise.all([
    db.agency.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        nameFr: true,
        nameAr: true,
        customCode: true,
        category: true,
        address: true,
        addressAr: true,
        addressFr: true,
        city: true,
        wilaya: true,
        website: true,
        logoUrl: true,
      },
      take: 5000,
    }),
    db.agencyCategory.findMany({
      select: { id: true, slug: true, name: true, nameAr: true, nameFr: true },
      take: 500,
    }),
    db.fAQ.findMany({
      where: { isActive: true },
      select: {
        id: true,
        question: true,
        questionAr: true,
        questionFr: true,
        answer: true,
        answerAr: true,
        answerFr: true,
        category: true,
        order: true,
      },
      take: 500,
    }),
    db.subscriptionPlan.findMany({
      where: { isActive: true },
      select: {
        id: true,
        name: true,
        displayName: true,
        displayNameAr: true,
        displayNameFr: true,
        price: true,
        currency: true,
        billingCycle: true,
        sortOrder: true,
      },
      take: 100,
    }).catch(() => []),
    db.agency.count({ where: { isActive: true } }),
    db.reservation.count(),
  ])

  // Wilaya distribution with strict k >= 5 anonymity suppression (§10.2)
  const wilayaRaw = await db.agency.groupBy({
    by: ['wilaya'],
    where: { isActive: true },
    _count: { _all: true },
  })
  const agenciesByWilaya = wilayaRaw
    .filter((row) => (row._count?._all ?? 0) >= MIN_K_ANONYMITY)
    .map((row) => ({ wilaya: row.wilaya, count: row._count._all }))

  const payload = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    sourceNode: 'national',
    kAnonymityThreshold: MIN_K_ANONYMITY,
    catalog: {
      agencies,
      categories,
      faqs,
      plans,
    },
    aggregateStats: {
      totalActiveAgencies: totalAgencies >= MIN_K_ANONYMITY ? totalAgencies : 0,
      totalReservations: totalReservations >= MIN_K_ANONYMITY ? totalReservations : 0,
      agenciesByWilaya,
    },
  }

  const leak = findForbiddenKey(payload)
  if (leak) {
    throw new Error(`DUAL_NODE_PII_GUARD_BLOCKED: forbidden key "${leak}" in public export`)
  }
  return payload
}

// ─── GET /api/dual-node/status — role & channel health ──────────────────────
app.get('/status', (c) => {
  const role = process.env.BLASTI_ROLE || 'single'
  const oracleUrl = process.env.ORACLE_API_URL || null
  const mirrorPath = path.join(PUBLIC_SNAPSHOT_DIR, 'snapshot.json')
  const hasSnapshot = fs.existsSync(mirrorPath)
  return c.json({
    success: true,
    role,
    channel94Configured: Boolean(process.env.DUAL_NODE_PUSH_TOKEN),
    oracleTargetConfigured: Boolean(oracleUrl),
    mirrorSnapshotPresent: hasSnapshot,
    kAnonymityThreshold: MIN_K_ANONYMITY,
  })
})

// ─── POST /api/dual-node/push — National Node pushes snapshot → Oracle ──────
app.post('/push', async (c) => {
  try {
    // Allow internal deploy-token automation (trigger-dual-node-update.sh) alongside admin UI
    if (!verifyDeployToken(c.req.header('x-deploy-token'))) {
      await requireAdmin(c)
    }
    if ((process.env.BLASTI_ROLE || 'single') === 'oracle') {
      return c.json({ success: false, error: 'Oracle node is read-only — push must originate from national node' }, 403)
    }
    const oracleUrl = (process.env.ORACLE_API_URL || '').replace(/\/+$/, '')
    const token = (process.env.DUAL_NODE_PUSH_TOKEN || '').trim()
    if (!oracleUrl || !token) {
      return c.json({ success: false, error: 'ORACLE_API_URL and DUAL_NODE_PUSH_TOKEN are required' }, 400)
    }
    const payload = await buildPublicExportPayload()
    const raw = JSON.stringify(payload)
    const digest = sha256Hex(raw)
    const res = await fetch(`${oracleUrl}/api/dual-node/ingest`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-dual-node-token': token,
        'x-payload-sha256': digest,
      },
      body: raw,
      signal: AbortSignal.timeout(20000),
    })
    const text = await res.text()
    console.log(
      `[dual-node:push] target=${oracleUrl} bytes=${Buffer.byteLength(raw, 'utf8')} sha256=${digest} status=${res.status}`,
    )
    if (!res.ok) {
      return c.json({ success: false, error: `Oracle ingest failed (${res.status})`, details: text.slice(0, 300) }, 502)
    }
    return c.json({ success: true, bytes: Buffer.byteLength(raw, 'utf8'), sha256: digest })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /api/dual-node/ingest — Oracle receives one-way public snapshot ────
app.post('/ingest', async (c) => {
  if (!verifyMachineToken(c.req.header('x-dual-node-token'))) {
    return c.json({ success: false, error: 'Unauthorized machine token' }, 401)
  }
  const raw = await c.req.text()
  const actualDigest = sha256Hex(raw)
  const expectedDigest = (c.req.header('x-payload-sha256') || '').trim().toLowerCase()
  if (expectedDigest && expectedDigest !== actualDigest) {
    return c.json({ success: false, error: 'SHA-256 checksum mismatch' }, 400)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return c.json({ success: false, error: 'Invalid JSON payload' }, 400)
  }
  // Strict PII leak guard (§9.4 / §14.5)
  const leak = findForbiddenKey(parsed)
  if (leak) {
    console.error(`[dual-node:ingest] REJECTED PII key "${leak}" sha256=${actualDigest}`)
    return c.json({ success: false, error: `Payload rejected by PII allowlist guard (forbidden key: ${leak})` }, 422)
  }
  await fs.promises.mkdir(PUBLIC_SNAPSHOT_DIR, { recursive: true })
  const tmpFile = path.join(PUBLIC_SNAPSHOT_DIR, 'snapshot.json.tmp')
  const finalFile = path.join(PUBLIC_SNAPSHOT_DIR, 'snapshot.json')
  await fs.promises.writeFile(tmpFile, raw, 'utf8')
  await fs.promises.rename(tmpFile, finalFile)
  console.log(
    `[dual-node:ingest] accepted bytes=${Buffer.byteLength(raw, 'utf8')} sha256=${actualDigest}`,
  )
  return c.json({ success: true, bytes: Buffer.byteLength(raw, 'utf8'), sha256: actualDigest })
})

// ─── GET /api/dual-node/public-mirror — read-only public mirror on Oracle ───
app.get('/public-mirror', async (c) => {
  const finalFile = path.join(PUBLIC_SNAPSHOT_DIR, 'snapshot.json')
  if (!fs.existsSync(finalFile)) {
    return c.json({ success: false, error: 'No public snapshot ingested yet' }, 404)
  }
  const raw = await fs.promises.readFile(finalFile, 'utf8')
  return new Response(raw, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=60',
    },
  })
})

export const dualNodeRoutes = app
