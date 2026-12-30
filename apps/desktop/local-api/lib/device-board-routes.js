// device-board-routes.js — Device-facing endpoints for the desktop local API.
// ─────────────────────────────────────────────────────────────────────────────
// The desktop TV/kiosk screens are the SAME webapp UI as the cloud (loaded
// from the static export). They call /api/agency-devices/public/* and
// /device/* — endpoints that historically existed ONLY on the cloud API.
// On the desktop they 404'd, so the TV window could never load data at all.
//
// This module ports those endpoints against the LOCAL SQLite mirror
// (deviceToken auth, not session auth), making the TV board work fully
// offline / LAN-mode:
//   - POST /api/agency-devices/public/register        (deviceToken create)
//   - GET  /api/agency-devices/public/agency?code=    (resolve agency)
//   - GET  /api/agency-devices/public/queue-status    (TV/kiosk board data)
//   - GET  /api/agency-devices/device/config          (Bearer deviceToken)
//   - POST /api/agency-devices/device/heartbeat       (+ pending commands)
//   - POST /api/agency-devices/device/command/:id/ack
//   - POST /api/agency-devices/discovery/probe        (session auth — the
//     shared discovery panel "Test" button; TCP reachability check)
//
// Kiosk discovery flow (Task 2-b, ported 1:1 from the cloud route file so
// device-kiosk.tsx works UNMODIFIED against the local API):
//   - POST /api/agency-devices/public/discover-register (orphan device)
//   - GET  /api/agency-devices/public/device-status     (poll pairing reqs)
//   - POST /api/agency-devices/public/kiosk-auth        (pairing code login)
//   - POST /api/agency-devices/public/join-queue        (kiosk walk-in ticket)
//   - POST /api/agency-devices/device/accept-pairing    (kiosk approves)
//   - POST /api/agency-devices/device/reject-pairing    (kiosk declines)
//   - POST /api/agency-devices/device/pair              (pairing-code link)
//   - POST /api/agency-devices/device/sync              (offline handshake)
//
// All output/comments in English. No new npm dependencies.

'use strict'

const crypto = require('crypto')
const net = require('node:net')
// 0.6.119 — deleted-fingerprint blocklist: a manager-deleted device must not
// resurrect itself through the register routes (ghost kiosk devices).
const deviceTombstones = require('./device-tombstones')
// 0.6.122 — preset LAN port registry (raw-print probe port etc.).
const { BLASTI_LAN_PORTS } = require('./lan-ports')

// ─── Helpers (mirror cloud route) ────────────────────────────────────────────

function parseJSON(str) {
  if (typeof str !== 'string') return str == null ? {} : str
  try { return JSON.parse(str || '{}') } catch { return {} }
}

function generatePairingCode() {
  // 0.7.11 — س3-13 (audit): the LOCAL pairing code was 4 hex chars
  // (randomBytes(2) — 65,536 possibilities) while the 0.6.126 cloud fix
  // already moved to 4 BYTES (8 hex). The local kiosk-auth route hands the
  // device token on a code match — parity with the cloud strength now.
  return crypto.randomBytes(4).toString('hex').toUpperCase()
}

function errorMessage(err) {
  return err && err.message ? err.message : 'Internal server error'
}

// Compact local ETA: waiting × avg service time, parallelised across active
// counters. (The cloud adds historical variance — good enough parity for a
// LAN display while staying fully deterministic offline.)
function estimateWaitMinutes(waiting, avgServiceTimeMinutes, activeCounters) {
  if (!waiting || waiting <= 0) return 0
  const avg = avgServiceTimeMinutes && avgServiceTimeMinutes > 0 ? avgServiceTimeMinutes : 5
  const counters = activeCounters && activeCounters > 0 ? activeCounters : 1
  return Math.ceil((waiting * avg) / counters)
}

async function requireDeviceAuth(db, c) {
  const authHeader = c.req.header('Authorization')
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null
  const token = authHeader.slice(7)
  try {
    // 0.7.00 (audit D3): DISABLED devices can no longer authenticate any
    // device-board route (parity with the cloud printAuth/requireDeviceAuth).
    return await db.agencyDevice.findFirst({ where: { deviceToken: token, status: { not: 'DISABLED' } } })
  } catch {
    return null
  }
}

// ─── Watchdog-lite: flip stale ONLINE devices OFFLINE (90s, 120s grace) ─────
// 0.6.123 — PRINTER rows are EXCLUDED from the blind stale sweep (field fault
// 2026-11-25: the Canon G2010 kept printing while its registered row showed
// "not connected" — a printer can never heartbeat for itself, so 90s after
// registration the sweep flipped it OFFLINE). Printer liveness now rides its
// HOST PC: the heartbeat routes touch printer rows at the host's address, and
// the printer pass below flips a printer OFFLINE only when that host row is
// itself stale. Loopback / host-unknown printers are never blind-flipped.
let lastWatchdogRun = 0
async function runHeartbeatWatchdog(db) {
  const staleThreshold = new Date(Date.now() - 90_000)
  const graceThreshold = new Date(Date.now() - 120_000)
  try {
    await db.agencyDevice.updateMany({
      where: { lastHeartbeatAt: { lt: staleThreshold }, status: 'ONLINE', createdAt: { lt: graceThreshold }, type: { not: 'PRINTER' } },
      data: { status: 'OFFLINE', statusChangedAt: new Date() },
    })
    await db.agencyDevice.updateMany({
      where: { lastHeartbeatAt: { lt: staleThreshold }, status: 'PAIRING', agencyId: null, createdAt: { lt: graceThreshold } },
      data: { status: 'OFFLINE', statusChangedAt: new Date() },
    })
    // PRINTER-DETERMINED LIVENESS (0.6.123): flip a printer OFFLINE only when
    // the (non-printer) device row at its HOST address is itself stale. No
    // host row → cannot prove the host is dead → leave the row untouched
    // (the local API process running this sweep IS the host being alive).
    const printers = await db.agencyDevice.findMany({
      where: { type: 'PRINTER', status: 'ONLINE' },
      select: { id: true, agencyId: true, ipAddress: true },
      take: 200,
    })
    for (const p of printers) {
      const hostIp = typeof p.ipAddress === 'string' ? p.ipAddress : ''
      if (!hostIp || hostIp === '127.0.0.1' || hostIp === 'localhost' || hostIp === '::1') continue
      const host = await db.agencyDevice.findFirst({
        where: { ipAddress: hostIp, type: { not: 'PRINTER' }, ...(p.agencyId ? { agencyId: p.agencyId } : {}) },
        select: { id: true, lastHeartbeatAt: true },
        orderBy: { lastHeartbeatAt: 'desc' },
      })
      if (!host || !host.lastHeartbeatAt) continue
      if (host.lastHeartbeatAt < staleThreshold) {
        await db.agencyDevice.update({
          where: { id: p.id },
          data: { status: 'OFFLINE', statusChangedAt: new Date() },
        }).catch(() => null)
      }
    }
  } catch { /* best-effort */ }
}

/**
 * 0.6.123 — PRINTER TOUCH (shared by every local heartbeat route): whenever a
 * device AT AN ADDRESS beats, PRINTER rows registered at that same address
 * (their HOST PC) are alive too — refresh their lastHeartbeatAt and bring
 * OFFLINE rows back ONLINE so the manager sees "connected" while the printer
 * actually prints. DISABLED rows stay disabled.
 */
async function touchPrintersForHost(db, agencyId, hostIp) {
  if (!db || !hostIp || !agencyId) return
  try {
    const printers = await db.agencyDevice.findMany({
      where: { agencyId, type: 'PRINTER', ipAddress: hostIp, status: { not: 'DISABLED' } },
      select: { id: true, status: true },
      take: 20,
    })
    const now = new Date()
    for (const pr of printers) {
      const bringOnline = pr.status !== 'ONLINE'
      await db.agencyDevice.update({
        where: { id: pr.id },
        data: bringOnline
          ? { lastHeartbeatAt: now, status: 'ONLINE', statusChangedAt: now }
          : { lastHeartbeatAt: now },
      }).catch(() => null)
    }
  } catch { /* best-effort */ }
}

// ─── Cloud-parity device response select (never includes deviceToken) ──────
// Mirrors DEVICE_SELECT in apps/api/src/routes/agency-devices.ts — every
// field exists on the local AgencyDevice mirror (apps/desktop/prisma).
const DEVICE_SELECT = {
  id: true,
  agencyId: true,
  name: true,
  nameAr: true,
  nameFr: true,
  type: true,
  status: true,
  connectionType: true,
  ipAddress: true,
  port: true,
  pairingCode: true,
  deviceFingerprint: true,
  appVersion: true,
  autoDiscovery: true,
  displaySettings: true,
  printerConfig: true,
  screenLayout: true,
  branchId: true,
  serviceFilter: true,
  lastHeartbeatAt: true,
  statusChangedAt: true,
  connectedAt: true,
  totalUptimeSec: true,
  offlineCapable: true,
  createdAt: true,
  updatedAt: true,
  branch: { select: { id: true, name: true, nameAr: true, nameFr: true } },
}

/**
 * HMAC-signed QR import token (cloud parity — kiosk ticket → customer app).
 * Same payload/sig format as apps/api/src/routes/agency-devices.ts so the
 * printed QR scans against either backend.
 */
function generateImportToken(reservationId, agencyId, customerName) {
  const secret = process.env.NEXTAUTH_SECRET || 'blast1-qr-dev-key'
  const exp = Math.floor(Date.now() / 1000) + 30 * 60 // 30 min
  const payload = JSON.stringify({ reservationId, agencyId, customerId: customerName || 'Anonymous', exp })
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex')
  return Buffer.from(payload).toString('base64url') + '.' + sig
}

/** Resolve the branch display names for a kiosk join response (cloud parity). */
async function branchNamesForDevice(db, device) {
  let branchName = null
  let branchNameAr = null
  let branchNameFr = null
  if (!device) return { branchName, branchNameAr, branchNameFr }
  let branch = null
  if (device.branchId) {
    branch = await db.branch.findUnique({
      where: { id: device.branchId },
      select: { name: true, nameAr: true, nameFr: true },
    }).catch(() => null)
  }
  if (!branch && device.agencyId) {
    branch = await db.branch.findFirst({
      where: { agencyId: device.agencyId, isActive: true },
      select: { name: true, nameAr: true, nameFr: true },
      orderBy: { createdAt: 'asc' },
    }).catch(() => null)
  }
  if (branch) {
    branchName = branch.name
    branchNameAr = branch.nameAr
    branchNameFr = branch.nameFr
  }
  return { branchName, branchNameAr, branchNameFr }
}

async function expireOldDeliveredCommands(db, deviceId) {
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000)
  try {
    await db.deviceCommand.updateMany({
      where: { deviceId, status: 'DELIVERED', deliveredAt: { lt: fiveMinAgo } },
      data: { status: 'EXPIRED' },
    })
  } catch { /* table may be empty/absent on very old local DBs */ }
}

// ─── GET /public/queue-status — the TV board's primary data feed ─────────────
async function queueStatusResponse(db, agencyId, deviceId) {
  const agency = await db.agency.findUnique({
    where: { id: agencyId, isActive: true },
    include: {
      services: { where: { isActive: true }, select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
      queueSettings: { select: { isPaused: true, currentServingNumber: true }, take: 1, orderBy: { updatedAt: 'desc' } },
    },
  })
  if (!agency) return { status: 404, body: { success: false, error: 'Agency not found' } }

  const isPaused = agency.queueSettings.length > 0 ? agency.queueSettings[0].isPaused : false

  const servingReservations = await db.reservation.findMany({
    where: { agencyId, status: { in: ['CALLED', 'SERVING'] } },
    select: {
      id: true, displayNumber: true, status: true, serviceId: true, calledAt: true,
      service: { select: { id: true, name: true, prefix: true } },
      counter: { select: { id: true, name: true, number: true } },
    },
    orderBy: { calledAt: 'desc' },
  })

  const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
  const totalActiveCounters = await db.counter.count({
    where: { isActive: true, staffId: { not: null }, branch: { agencyId, isActive: true }, updatedAt: { gte: fortyFiveMinsAgo } },
  })

  const serviceStats = await Promise.all(agency.services.map(async (service) => {
    const waiting = await db.reservation.count({ where: { agencyId, serviceId: service.id, status: 'WAITING' } })
    return {
      serviceId: service.id,
      serviceName: service.name,
      serviceNameAr: service.nameAr,
      serviceNameFr: service.nameFr,
      prefix: service.prefix,
      waiting,
      estimatedWait: estimateWaitMinutes(waiting, agency.averageServiceTime, totalActiveCounters),
    }
  }))

  const recentCalls = await db.reservation.findMany({
    where: { agencyId, status: { in: ['CALLED', 'SERVING', 'COMPLETED'] }, calledAt: { not: null } },
    select: {
      id: true, displayNumber: true, status: true, calledAt: true,
      service: { select: { prefix: true, name: true } },
      counter: { select: { name: true } },
    },
    orderBy: { calledAt: 'desc' },
    take: 5,
  })

  const totalWaiting = serviceStats.reduce((sum, s) => sum + s.waiting, 0)
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0)
  const totalServedToday = await db.reservation.count({
    where: { agencyId, status: 'COMPLETED', completedAt: { gte: startOfToday } },
  })

  // ── Active CLAIMED counters with their current ticket (0.6.74 TV screens,
    // cloud parity with apps/api/src/routes/agency-devices.ts queue-status).
    // Only counters that are active, on a live branch, touched within 45min
    // AND claimed (controlled by a user / mirrored-occupied) are returned.
  let counters = []
  try {
    const claimedCounters = await db.counter.findMany({
      where: {
        isActive: true,
        branch: { agencyId, isActive: true },
        updatedAt: { gte: fortyFiveMinsAgo },
        OR: [{ controlledByUserId: { not: null } }, { staffId: { not: null } }],
      },
      select: {
        id: true, number: true, name: true, nameAr: true, nameFr: true, controlClaimedAt: true,
        currentReservation: {
          select: {
            id: true, displayNumber: true, status: true, calledAt: true,
            service: { select: { name: true, nameAr: true, nameFr: true, prefix: true } },
          },
        },
      },
      orderBy: { number: 'asc' },
    })
    counters = claimedCounters.map((ctr) => ({
      id: ctr.id,
      number: ctr.number,
      name: ctr.name,
      nameAr: ctr.nameAr,
      nameFr: ctr.nameFr,
      claimedAt: ctr.controlClaimedAt,
      ticket: ctr.currentReservation && (ctr.currentReservation.status === 'CALLED' || ctr.currentReservation.status === 'SERVING')
        ? {
            id: ctr.currentReservation.id,
            ticketNumber: ctr.currentReservation.displayNumber,
            status: ctr.currentReservation.status,
            calledAt: ctr.currentReservation.calledAt,
            serviceName: ctr.currentReservation.service.name,
            serviceNameAr: ctr.currentReservation.service.nameAr,
            serviceNameFr: ctr.currentReservation.service.nameFr,
            servicePrefix: ctr.currentReservation.service.prefix,
          }
        : null,
    }))
  } catch { /* very old local mirrors may lack control columns */ }

  // Average SERVING time today (cloud parity — completedAt − calledAt,
  // outliers >4h excluded, null when nothing completed yet today).
  let avgServiceTimeSec = null
  try {
    const todayServedTimes = await db.reservation.findMany({
      where: { agencyId, status: 'COMPLETED', calledAt: { not: null }, completedAt: { gte: startOfToday } },
      select: { calledAt: true, completedAt: true },
      take: 500,
      orderBy: { completedAt: 'desc' },
    })
    const todayDurations = todayServedTimes
      .filter((r) => r.completedAt && r.calledAt)
      .map((r) => new Date(r.completedAt).getTime() - new Date(r.calledAt).getTime())
      .filter((ms) => ms > 0 && ms < 4 * 3_600_000)
    if (todayDurations.length) {
      avgServiceTimeSec = Math.round(todayDurations.reduce((a, b) => a + b, 0) / todayDurations.length / 1000)
    }
  } catch { /* best-effort */ }

  const nowForAnnouncements = new Date()
  let announcements = []
  try {
    const [agencyAnnouncements, globalAnnouncements] = await Promise.all([
      db.announcement.findMany({
        where: { agencyId, isActive: true, OR: [{ expiresAt: null }, { expiresAt: { gt: nowForAnnouncements } }] },
        select: { id: true, message: true, type: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),
      db.globalAnnouncement.findMany({
        select: { id: true, message: true, type: true, createdAt: true },
        orderBy: { updatedAt: 'desc' },
        take: 3,
      }),
    ])
    announcements = [...agencyAnnouncements, ...globalAnnouncements]
  } catch { /* announcement tables may be absent on very old mirrors */ }

  return {
    status: 200,
    body: {
      success: true,
      agency: {
        id: agency.id, name: agency.name, nameAr: agency.nameAr, nameFr: agency.nameFr,
        logoUrl: agency.logoUrl, isQueueOpen: agency.isQueueOpen, isPaused,
        // 0.6.76 — mirrors the cloud queue-status: TV boards use it to
        // activate the agency's specialized terminology scope.
        category: agency.category || null,
      },
      currentlyServing: servingReservations.map((r) => ({
        id: r.id, ticketNumber: r.displayNumber, serviceId: r.serviceId, serviceName: r.service.name,
        status: r.status, calledAt: r.calledAt, counterName: r.counter ? r.counter.name : null,
      })),
      serviceStats,
      totalWaiting,
      totalServedToday,
      avgServiceTimeSec,
      counters,
      totalEstimatedWait: estimateWaitMinutes(totalWaiting, agency.averageServiceTime, totalActiveCounters),
      activeCounters: totalActiveCounters,
      recentCalls: recentCalls.map((r) => ({
        id: r.id, ticketNumber: r.displayNumber, status: r.status, calledAt: r.calledAt,
        counterName: r.counter ? r.counter.name : null,
      })),
      announcements,
      deviceId: deviceId || null,
    },
  }
}

// ─── Registration ────────────────────────────────────────────────────────────

function registerDeviceBoardRoutes(app, ctx) {
  const {
    getDb, broadcast, authMiddleware, diagLog,
    // Cloud-sync plumbing (join-queue walk-ins reach the cloud via the
    // canonical outbox — same transactional pattern as /api/agency/queue/walk-in).
    withOutboxTransaction, logDeterministicOutcome, checkQueueIssuanceGates,
    // 0.6.104 — branch queue write lock: serializes kiosk joins against the
    // desktop's own walk-ins so two concurrent issuances can never read the
    // same lastIssuedNumber (ticket number collision).
    withQueueWriteLock,
  } = ctx
  // Defensive fallbacks: never let a missing helper break the kiosk flow.
  const txRunner = withOutboxTransaction || ((work) => getDb().$transaction(work))
  const logOutcome = logDeterministicOutcome || (() => {})
  const queueLock = withQueueWriteLock || ((work) => work())

  const log = (...args) => { try { (diagLog || console.log)('[device-board]', ...args) } catch { /* ignore */ } }

  // 0.8.10 — Canonical handlers for these 10 paths live in agency-devices.js.
  // Because registerDeviceBoardRoutes runs BEFORE registerAgencyDeviceRoutes
  // (so static POST /device/pair beats dynamic POST /:id/pair), registering
  // them here shadowed agency-devices.js. Skip them by default so canonical
  // agency-devices.js handles all 10 routes; set BLASTI_LEGACY_BOARD_ROUTES=1
  // only for emergency rollback.
  const ENABLE_LEGACY_SHADOWED = process.env.BLASTI_LEGACY_BOARD_ROUTES === '1'
  const SHADOWED_BY_CANONICAL = new Set([
    'GET /api/agency-devices/public/agency',
    'GET /api/agency-devices/public/queue-status',
    'POST /api/agency-devices/device/heartbeat',
    'POST /api/agency-devices/device/command/:id/ack',
    'GET /api/agency-devices/public/device-status',
    'POST /api/agency-devices/public/kiosk-auth',
    'POST /api/agency-devices/public/join-queue',
    'POST /api/agency-devices/device/accept-pairing',
    'POST /api/agency-devices/device/reject-pairing',
    'POST /api/agency-devices/discovery/probe',
  ])
  const routeApp = {
    get: (p, ...handlers) => (!ENABLE_LEGACY_SHADOWED && SHADOWED_BY_CANONICAL.has(`GET ${p}`)) ? undefined : app.get(p, ...handlers),
    post: (p, ...handlers) => (!ENABLE_LEGACY_SHADOWED && SHADOWED_BY_CANONICAL.has(`POST ${p}`)) ? undefined : app.post(p, ...handlers),
  }

  // ═══ POST /public/register — auto-register a device ═══════════════════════
  routeApp.post('/api/agency-devices/public/register', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const body = await c.req.json().catch(() => ({}))
      const agencyCode = body.agencyCode
      if (!agencyCode) return c.json({ success: false, error: 'Agency code is required' }, 400)

      const deviceType = ['KIOSK', 'TV', 'DISPLAY', 'PRINTER', 'APP', 'PHONE'].includes(body.deviceType) ? body.deviceType : 'KIOSK'
      const connectionType = ['LAN', 'WIFI', 'CABLE', 'MANUAL'].includes(body.connectionType) ? body.connectionType : 'LAN'
      const deviceName = typeof body.deviceName === 'string' && body.deviceName.trim() ? body.deviceName.trim().slice(0, 100) : 'Auto-Kiosk'
      const deviceFingerprint = typeof body.deviceFingerprint === 'string' ? body.deviceFingerprint.slice(0, 200) : null

      // 1. Agency by customCode, fallback to ID (same contract as cloud)
      let agency = await db.agency.findUnique({ where: { customCode: agencyCode, isActive: true } })
      if (!agency) agency = await db.agency.findUnique({ where: { id: agencyCode, isActive: true } })
      if (!agency) return c.json({ success: false, error: 'Agency not found or inactive' }, 404)

      // 2. Existing device with the same fingerprint? re-issue token
      const existingDevice = deviceFingerprint
        ? await db.agencyDevice.findFirst({ where: { agencyId: agency.id, type: deviceType, deviceFingerprint } })
        : null

      if (existingDevice) {
        if (existingDevice.status === 'DISABLED') {
          return c.json({ success: false, error: 'DEVICE_REMOVED_BY_MANAGER', removed: true }, 409)
        }
        const callerToken =
          c.req.header('X-Device-Token') ||
          (c.req.header('Authorization') || '').replace(/^Bearer\s+/i, '').trim()
        const tokenMatches = Boolean(callerToken && existingDevice.deviceToken && callerToken === existingDevice.deviceToken)
        const heartbeatFresh = existingDevice.lastHeartbeatAt
          ? (Date.now() - new Date(existingDevice.lastHeartbeatAt).getTime()) < 150_000
          : false
        if (!tokenMatches && existingDevice.status === 'ONLINE' && heartbeatFresh) {
          return c.json({ success: false, error: 'DEVICE_IN_USE' }, 409)
        }
        let token = existingDevice.deviceToken
        if (!token) {
          token = crypto.randomBytes(32).toString('hex')
          await db.agencyDevice.update({
            where: { id: existingDevice.id },
            data: { deviceToken: token, status: 'PAIRING', name: deviceName, connectionType },
          })
        }
        return c.json({
          success: true,
          device: { id: existingDevice.id, name: existingDevice.name, type: existingDevice.type, status: existingDevice.status },
          deviceToken: token,
        })
      }

      // 3. Create new — BUT a fingerprint the manager deliberately deleted
      // must never resurrect itself here (the kiosk auto-registers on every
      // mount with its saved branch code; without this gate every deletion
      // was undone within seconds and the ghost returned).
      if (deviceFingerprint && deviceTombstones.isDeviceTombstoned(deviceFingerprint)) {
        return c.json({
          success: false,
          error: 'DEVICE_REMOVED_BY_MANAGER',
          removed: true,
        }, 409)
      }
      const pairingCode = generatePairingCode()
      const deviceToken = crypto.randomBytes(32).toString('hex')
      const screenLayout = deviceType === 'KIOSK' ? 'SERVICE_SELECTOR' : 'QUEUE_BOARD'
      const newDevice = await db.agencyDevice.create({
        data: {
          agencyId: agency.id,
          name: deviceName,
          type: deviceType,
          status: 'PAIRING',
          connectionType,
          pairingCode,
          deviceToken,
          deviceFingerprint: deviceFingerprint || null,
          screenLayout,
          offlineCapable: deviceType === 'KIOSK',
          autoDiscovery: true,
        },
      })

      try {
        broadcast('device:registered', { agencyId: agency.id, deviceId: newDevice.id, deviceName: newDevice.name, deviceType: newDevice.type })
      } catch { /* non-fatal */ }

      return c.json({
        success: true,
        device: { id: newDevice.id, name: newDevice.name, type: newDevice.type, status: newDevice.status },
        deviceToken,
      }, 201)
    } catch (err) {
      log('register failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ═══ GET /public/agency?code= — resolve agency by short code ══════════════
  routeApp.get('/api/agency-devices/public/agency', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const code = c.req.query('code')
      if (!code) return c.json({ success: false, error: 'Agency code is required' }, 400)

      const agency = await db.agency.findUnique({
        where: { customCode: code, isActive: true },
        include: {
          services: { where: { isActive: true }, select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
          queueSettings: { select: { id: true, isPaused: true }, take: 1, orderBy: { updatedAt: 'desc' } },
        },
      })
      if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)

      const waiting = await db.reservation.count({ where: { agencyId: agency.id, status: 'WAITING' } })
      const currentServing = await db.reservation.findFirst({
        where: { agencyId: agency.id, status: { in: ['CALLED', 'SERVING'] } },
        select: { displayNumber: true },
        orderBy: { calledAt: 'desc' },
      })
      const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
      const activeCounters = await db.counter.count({
        where: { isActive: true, staffId: { not: null }, branch: { agencyId: agency.id, isActive: true }, updatedAt: { gte: fortyFiveMinsAgo } },
      })
      const isPaused = agency.queueSettings.length > 0 ? agency.queueSettings[0].isPaused : false

      // Cloud parity: every service carries avgTime, and the envelope carries
      // deviceId (null when the caller has no deviceToken).
      const device = await requireDeviceAuth(db, c)
      const servicesWithAvg = agency.services.map((s) => ({ ...s, avgTime: agency.averageServiceTime }))

      return c.json({
        success: true,
        agency: {
          id: agency.id, name: agency.name, nameAr: agency.nameAr, nameFr: agency.nameFr,
          category: agency.category, logoUrl: agency.logoUrl,
          workingHoursStart: agency.workingHoursStart, workingHoursEnd: agency.workingHoursEnd,
          isQueueOpen: agency.isQueueOpen, isPaused,
        },
        services: servicesWithAvg,
        queueStats: {
          waiting,
          currentServing: currentServing ? currentServing.displayNumber : null,
          estimatedWait: estimateWaitMinutes(waiting, agency.averageServiceTime, activeCounters),
        },
        deviceId: device ? device.id : null,
      })
    } catch (err) {
      log('public/agency failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ═══ GET /public/queue-status — TV board primary data feed ════════════════
  routeApp.get('/api/agency-devices/public/queue-status', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      const agencyId = c.req.query('agencyId')
      if (!agencyId) return c.json({ success: false, error: 'Agency ID is required' }, 400)
      const result = await queueStatusResponse(db, agencyId, device ? device.id : undefined)
      return c.json(result.body, result.status)
    } catch (err) {
      log('queue-status failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ═══ GET /device/config — display settings for a paired device ════════════
  app.get('/api/agency-devices/device/config', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)

      const fullDevice = await db.agencyDevice.findUnique({
        where: { id: device.id },
        select: {
          id: true, name: true, type: true, status: true, screenLayout: true,
          displaySettings: true, printerConfig: true, serviceFilter: true,
          agency: { select: { id: true, name: true, nameAr: true, nameFr: true, logoUrl: true, category: true } },
          branch: { select: { id: true, name: true, nameAr: true, nameFr: true, address: true, phone: true } },
        },
      })
      if (!fullDevice) return c.json({ success: false, error: 'Device not found' }, 404)

      return c.json({
        success: true,
        config: {
          displaySettings: parseJSON(fullDevice.displaySettings),
          printerConfig: parseJSON(fullDevice.printerConfig),
          screenLayout: fullDevice.screenLayout,
          serviceFilter: fullDevice.serviceFilter,
          agency: fullDevice.agency,
          branch: fullDevice.branch,
        },
      })
    } catch (err) {
      log('device/config failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ═══ POST /device/heartbeat — presence + pending command delivery ═════════
  routeApp.post('/api/agency-devices/device/heartbeat', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)

      const body = await c.req.json().catch(() => ({}))
      const updateData = { lastHeartbeatAt: new Date() }

      // Cap uptime delta like the cloud (max 24h between beats)
      if (typeof body.appVersion === 'string' && body.appVersion) updateData.appVersion = body.appVersion.slice(0, 32)
      if (typeof body.ipAddress === 'string' && body.ipAddress) updateData.ipAddress = body.ipAddress.slice(0, 64)
      if (device.lastHeartbeatAt) {
        const deltaSec = Math.floor((Date.now() - new Date(device.lastHeartbeatAt).getTime()) / 1000)
        if (deltaSec > 0 && deltaSec < 86400) {
          updateData.totalUptimeSec = (device.totalUptimeSec || 0) + deltaSec
        }
      }

      if (device.status === 'OFFLINE' || device.status === 'PAIRING') {
        if (device.agencyId && device.status !== 'DISABLED') {
          updateData.status = 'ONLINE'
          updateData.statusChangedAt = new Date()
        }
      }

      const updated = await db.agencyDevice.update({
        where: { id: device.id },
        data: updateData,
        select: { id: true, status: true, lastHeartbeatAt: true, totalUptimeSec: true, appVersion: true, ipAddress: true },
      })

      // 0.6.123 — the host PC's beat keeps its USB printers "connected".
      await touchPrintersForHost(db, device.agencyId, updated.ipAddress)

      await expireOldDeliveredCommands(db, device.id)

      // Pending commands with TTL filtering (parity with cloud)
      let pendingCommands = []
      try {
        const rows = await db.deviceCommand.findMany({
          where: { deviceId: device.id, status: 'PENDING' },
          orderBy: { createdAt: 'asc' },
        })
        const cmdNow = Date.now()
        pendingCommands = rows.filter((cmd) => cmdNow - new Date(cmd.createdAt).getTime() < (cmd.ttl || 300) * 1000)
        const expiredIds = rows
          .filter((cmd) => cmdNow - new Date(cmd.createdAt).getTime() >= (cmd.ttl || 300) * 1000)
          .map((cmd) => cmd.id)
        if (expiredIds.length > 0) {
          await db.deviceCommand.updateMany({ where: { id: { in: expiredIds } }, data: { status: 'EXPIRED' } })
        }
      } catch { /* DeviceCommand table absent on very old mirrors */ }

      // Watchdog-lite, throttled to 30s
      if (Date.now() - lastWatchdogRun > 30_000) {
        lastWatchdogRun = Date.now()
        runHeartbeatWatchdog(db)
      }

      return c.json({ success: true, device: updated, pendingCommands })
    } catch (err) {
      log('heartbeat failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ═══ POST /device/command/:id/ack — device acknowledges a command ═════════
  routeApp.post('/api/agency-devices/device/command/:id/ack', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)
      const commandId = c.req.param('id')
      const body = await c.req.json().catch(() => ({}))
      const cmd = await db.deviceCommand.findUnique({ where: { id: commandId } })
      if (!cmd || cmd.deviceId !== device.id) {
        return c.json({ success: false, error: 'Command not found' }, 404)
      }
      const validStatuses = ['DELIVERED', 'COMPLETED', 'FAILED']
      const nextStatus = validStatuses.includes(body.status) ? body.status : 'COMPLETED'
      const updated = await db.deviceCommand.update({
        where: { id: commandId },
        data: {
          status: nextStatus,
          deliveredAt: new Date(),
        },
      })
      return c.json({ success: true, command: updated })
    } catch (err) {
      log('command ack failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ═════════════════════════════════════════════════════════════════════════
  //  KIOSK DISCOVERY FLOW — ported 1:1 from apps/api/src/routes/
  //  agency-devices.ts so device-kiosk.tsx works UNMODIFIED against the
  //  desktop local API (LAN / offline). Request+response shapes match the
  //  cloud exactly; writes go to the local SQLite mirror.
  // ═════════════════════════════════════════════════════════════════════════

  // ─── POST /public/discover-register — REMOVED (0.6.119, ghost fix) ───────
  // This old status-filtered copy (`status: 'PAIRING'` match) was SHADOWING
  // the 0.6.115 status-independent handler in agency-devices.js (Hono serves
  // the FIRST registered route). Every kiosk re-announce after the local
  // watchdog aged its row out of PAIRING minted ANOTHER orphan row — the
  // batch ghost pattern (cmwu9l… / cmwubl… / cmwubmn…) in the field logs.
  // The single canonical handler (with the 0.6.119 tombstone gate) lives in
  // agency-devices.js; device-kiosk.tsx needs zero changes — the response
  // shape is identical.

  // ─── POST /public/pairing-offer — LAN DIRECT pairing delivery (0.6.99) ────
  // THE missing half of "pairing request is not reaching to the kiosk device":
  // a kiosk shell (BLASTI app in kiosk mode on its own PC) polls ITS OWN local
  // API, but the manager's pairing request used to be written ONLY to the
  // MANAGER's store — two databases, zero delivery. The manager's local API
  // now ALSO posts the offer straight to the discovered device's HTTP API
  // (this route), which lands the PAIRING_REQUEST command in the store the
  // kiosk actually polls.
  // 0.6.100 — MANDATORY ACCEPTANCE:
  //   • The command payload now carries the manager-minted deviceToken — the
  //     device ADOPTS it on accept, so the manager store and the device share
  //     ONE token (this is what lets print jobs forward to the host PC later).
  //   • A DESKTOP target (body.deviceType 'desktop'/'pc') that never created a
  //     kiosk orphan gets one here, and ctx.onPairingOffer fires a NATIVE
  //     Accept/Reject dialog on THIS machine — the PC operator must accept
  //     before the pairing completes. Kiosk targets keep the on-screen
  //     Accept/Reject cards (the 0.6.95 auto-accept is REMOVED).
  //   target row match order:
  //     1. deviceFingerprint === body.fingerprint (current builds)
  //     2. newest unpaired PAIRING orphan (legacy beacons without uid)
  //     3. desktop shell → create the orphan on the spot
  // Public (device-surface route, like discover-register) — the offer only
  // CREATES a request; the device still has to accept it. Rate-limited per IP.
  // 0.7.11 — س3-09 (audit): the map is bounded (stale entries pruned every
  // window sweep) and the client-key reads X-Forwarded-For ONLY when the
  // request came from loopback (the Electron renderer's own proxy) — on the
  // direct LAN path a client-set XFF header must not fragment the limit key.
  const pairingOfferHits = new Map()
  const PAIRING_OFFER_LIMIT = 12
  const PAIRING_OFFER_WINDOW_MS = 60_000
  const PAIRING_OFFER_MAX_KEYS = 5_000

  function pairingOfferClientKey(c) {
    const remoteIp = c.req.header('x-real-ip') || ''
    const xff = c.req.header('x-forwarded-for') || ''
    const isLoopback = remoteIp === '127.0.0.1' || remoteIp === '::1' || remoteIp === ''
    return isLoopback && xff ? xff.split(',')[0].trim() || 'lan' : (remoteIp || 'lan')
  }

  function prunePairingOfferHits(now) {
    if (pairingOfferHits.size <= PAIRING_OFFER_MAX_KEYS) return
    for (const [key, entry] of pairingOfferHits) {
      if (now - entry.windowStart > PAIRING_OFFER_WINDOW_MS) pairingOfferHits.delete(key)
    }
  }

  app.post('/api/agency-devices/public/pairing-offer', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      // ── Per-IP rate limit (simple, in-memory) ──
      const clientIp = pairingOfferClientKey(c)
      const now = Date.now()
      const entry = pairingOfferHits.get(clientIp) || { count: 0, windowStart: now }
      if (now - entry.windowStart > PAIRING_OFFER_WINDOW_MS) {
        entry.count = 0
        entry.windowStart = now
      }
      entry.count += 1
      pairingOfferHits.set(clientIp, entry)
      prunePairingOfferHits(now)
      if (entry.count > PAIRING_OFFER_LIMIT) {
        return c.json({ success: false, error: 'Too many pairing offers — slow down' }, 429)
      }

      const body = await c.req.json().catch(() => ({}))
      const fingerprint = typeof body.fingerprint === 'string' && body.fingerprint
        ? body.fingerprint.slice(0, 200)
        : ''
      const agencyName = typeof body.agencyName === 'string' && body.agencyName.trim()
        ? body.agencyName.trim().slice(0, 100)
        : ''
      if (!agencyName) {
        return c.json({ success: false, error: 'agencyName is required' }, 400)
      }

      // ── Find the target device row on THIS machine's store ──
      let device = null
      if (fingerprint) {
        try {
          device = await db.agencyDevice.findFirst({ where: { deviceFingerprint: fingerprint } })
        } catch { /* non-fatal */ }
        // 0.7.11 — س3-01 (audit): the PUBLIC offer route no longer lifts the
        // deleted-device blocklist. Any LAN host could previously erase a
        // manager's tombstone with one forged offer, resurrecting a device
        // the operator had deliberately deleted. Tombstones now clear ONLY
        // through the command-gated accept-pairing (operator-approved).
      }
      if (!device) {
        // Legacy fallback: the newest unpaired orphan heartbeat (≤90s) — the
        // device that is currently WAITING on this machine.
        try {
          const ninetySecAgo = new Date(now - 90 * 1000)
          device = await db.agencyDevice.findFirst({
            where: { agencyId: null, status: 'PAIRING', lastHeartbeatAt: { gte: ninetySecAgo } },
            orderBy: { lastHeartbeatAt: 'desc' },
          })
        } catch { /* non-fatal */ }
      }
      const offerDeviceType = typeof body.deviceType === 'string' ? body.deviceType.toLowerCase() : ''
      const isDesktopTarget = offerDeviceType === 'desktop' || offerDeviceType === 'pc'
      if (!device && isDesktopTarget) {
        // 0.6.100 — DESKTOP SHELL TARGET: a PC running the BLASTI desktop app
        // has no kiosk orphan, so the match above 404s and the pairing request
        // never reached it. Create the shell's row here (the desktop's own
        // fingerprint rides the offer) — then the native dialog asks the
        // operator to accept.
        try {
          // 0.7.11 — س3-01 (audit): tombstone lifting removed from the public
          // route (see above). The shell row below also NO LONGER accepts a
          // client-supplied deviceToken — the token is minted on this store
          // so a forged offer can never plant an attacker-known credential.
          device = await db.agencyDevice.create({
            data: {
              name: typeof body.deviceName === 'string' && body.deviceName.trim()
                ? body.deviceName.trim().slice(0, 100)
                : 'BLASTI Desktop',
              type: 'APP',
              status: 'PAIRING',
              connectionType: 'LAN',
              deviceToken: crypto.randomBytes(32).toString('hex'),
              deviceFingerprint: fingerprint || null,
              offlineCapable: true,
              autoDiscovery: true,
              lastHeartbeatAt: new Date(),
            },
          })
        } catch (createErr) {
          log('pairing-offer desktop orphan create failed:', errorMessage(createErr))
        }
      }
      if (!device) {
        return c.json({ success: false, error: 'No waiting device found on this machine' }, 404)
      }
      if (device.agencyId) {
        // 0.6.110 — ALREADY-PAIRED RECONCILE (not a bare 409 dead end): tell
        // the manager WHO this device is bound to. A manager whose own orphan
        // row never settled (missed accept-callback — the historic "pair
        // accepted but never saved" bug) settles its row from this response
        // instantly; re-pairing the same PC no longer hits a wall.
        return c.json({
          success: false,
          error: 'Device is already paired',
          alreadyPaired: true,
          pairing: {
            paired: true,
            agencyId: device.agencyId,
            branchId: device.branchId || null,
            status: device.status,
            name: device.name || null,
          },
          deviceId: device.id,
          fingerprint: device.deviceFingerprint || fingerprint || undefined,
        }, 409)
      }

      // ── Land the PAIRING_REQUEST in the store the kiosk POLLS ──
      // 0.6.100 — the manager's token rides the payload: when the row has no
      // token yet it is adopted NOW (single canonical token across stores);
      // the device also receives it in the device-status payload so it uses
      // the same id after accept.
      // 0.7.11 — س3-01 (audit): the offer body's deviceToken is no longer
      // adopted onto the device ROW. The manager-minted token still rides
      // INSIDE the PAIRING_REQUEST payload below, so the command-gated
      // accept-pairing bootstrap can resolve the device (same protocol as
      // the cloud), but a forged offer can no longer overwrite a stored
      // credential before any operator approval.
      const managerToken = typeof body.deviceToken === 'string' && /^[0-9a-f]{64}$/i.test(body.deviceToken)
        ? body.deviceToken
        : null
      // 0.6.117 — DELIVERY-LEG DEDUPE: the manager now races the UDP :3082
      // offer and the LAN HTTP offer in parallel (plus a 3-datagram UDP
      // burst), and the desktop UDP receiver forwards every datagram into
      // THIS route. Without this check one manager click produced several
      // PAIRING_REQUEST commands — duplicate Accept/Reject dialogs on the
      // target PC. A PENDING PAIRING_REQUEST for the same device younger than
      // 20s collapses into the original command.
      try {
        const dedupeSince = new Date(Date.now() - 20_000)
        const recent = await db.deviceCommand.findFirst({
          where: { deviceId: device.id, type: 'PAIRING_REQUEST', status: 'PENDING', createdAt: { gte: dedupeSince } },
          orderBy: { createdAt: 'desc' },
        })
        if (recent) {
          return c.json({
            success: true,
            delivered: true,
            needsApproval: true,
            deduped: true,
            deviceId: device.id,
            commandId: recent.id,
          })
        }
      } catch { /* dedupe is best-effort — fall through to create */ }
      const command = await db.deviceCommand.create({
        data: {
          deviceId: device.id,
          type: 'PAIRING_REQUEST',
          payload: JSON.stringify({
            agencyId: typeof body.agencyId === 'string' ? body.agencyId : undefined,
            agencyName,
            agencyNameAr: typeof body.agencyNameAr === 'string' ? body.agencyNameAr : undefined,
            agencyNameFr: typeof body.agencyNameFr === 'string' ? body.agencyNameFr : undefined,
            branchId: typeof body.branchId === 'string' ? body.branchId : undefined,
            branchName: typeof body.branchName === 'string' ? body.branchName : undefined,
            customCode: typeof body.customCode === 'string' ? body.customCode : undefined,
            sentByName: typeof body.sentByName === 'string' ? body.sentByName.slice(0, 100) : undefined,
            // 0.6.110 — manager address + command id ride the payload so ANY
            // accept surface (native dialog, kiosk card, socket consumer) can
            // call the manager back device-to-device and bind its orphan row.
            managerIp: typeof body.managerIp === 'string' ? body.managerIp.slice(0, 50) : undefined,
            managerPort: Number.isFinite(Number(body.managerPort)) ? Number(body.managerPort) : undefined,
            managerCommandId: typeof body.commandId === 'string' ? body.commandId : undefined,
            fingerprint: fingerprint || undefined,
            deviceToken: managerToken || device.deviceToken || undefined,
            // 0.7.16 (F-1): the socket/poll delivery carries this single-use
            // nonce instead of the raw token; the device redeems it via
            // POST /public/adopt-pairing-token (fingerprint-proof, one shot).
            adoptionNonce: crypto.randomBytes(16).toString('hex'),
            source: 'lan-offer',
          }),
          status: 'PENDING',
          ttl: 600,
        },
      })

      // Refresh the orphan's presence so the unpaired strip stays accurate.
      // 0.6.110 — do NOT store the MANAGER's IP as this device's own
      // ipAddress (the row describes THIS machine; the old write corrupted
      // it with the sender's address).
      try {
        await db.agencyDevice.update({
          where: { id: device.id },
          data: { lastHeartbeatAt: new Date() },
        })
      } catch { /* non-fatal */ }

      try {
        broadcast('agency-device:pairing-request', {
          agencyId: body.agencyId || undefined,
          deviceId: device.id,
          deviceName: device.name,
          commandId: command.id,
          agencyName,
        })
      } catch { /* non-fatal */ }

      // 0.6.101 — INSTANT socket delivery: this store is the one the waiting
      // device polls, so the pairing request rides the same machine's local
      // realtime into the device's pre-pairing room. The 5s /device-status
      // poll stays as the fallback — the socket makes it sub-second.
      try {
        broadcast('pairing-request', {
          id: command.id,
          agencyId: typeof body.agencyId === 'string' ? body.agencyId : undefined,
          agencyName,
          agencyNameAr: typeof body.agencyNameAr === 'string' ? body.agencyNameAr : undefined,
          agencyNameFr: typeof body.agencyNameFr === 'string' ? body.agencyNameFr : undefined,
          branchId: typeof body.branchId === 'string' ? body.branchId : undefined,
          branchName: typeof body.branchName === 'string' ? body.branchName : undefined,
          sentByName: typeof body.sentByName === 'string' ? body.sentByName : undefined,
          deviceId: device.id,
          fingerprint: device.deviceFingerprint || fingerprint || undefined,
          // 0.7.16 (F-1): nonce delivery — the minted token never rides the
          // open pairing-wait rooms; the device redeems it single-use.
          adoptionNonce: (() => { try { return JSON.parse(command.payload).adoptionNonce } catch { return undefined } })(),
          // 0.6.110 — manager callback coordinates on the socket path too.
          managerIp: typeof body.managerIp === 'string' ? body.managerIp : undefined,
          managerPort: Number.isFinite(Number(body.managerPort)) ? Number(body.managerPort) : undefined,
          managerCommandId: typeof body.commandId === 'string' ? body.commandId : undefined,
          sentAt: command.createdAt,
        })
      } catch { /* non-fatal */ }

      try {
        require('./device-event').deviceEvent(
          'pairing_requested',
          `Pairing offer (LAN direct) delivered to ${device.name || device.id} from ${agencyName}`,
          { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyName, sessionId: command.id, source: 'lan-offer' },
        )
      } catch { /* never block */ }

      // 0.6.100 — DESKTOP TARGET: pop the native Accept/Reject dialog. The PC
      // operator must accept BEFORE the pairing completes (mandatory
      // acceptance). Kiosk targets keep their on-screen approval cards.
      if (isDesktopTarget && typeof ctx.onPairingOffer === 'function') {
        try {
          ctx.onPairingOffer({
            deviceId: device.id,
            deviceName: device.name,
            commandId: command.id,
            agencyId: typeof body.agencyId === 'string' ? body.agencyId : null,
            branchId: typeof body.branchId === 'string' ? body.branchId : null,
            agencyName,
            sentByName: typeof body.sentByName === 'string' ? body.sentByName : '',
            // 0.6.110 — MANAGER CALLBACK COORDINATES: the accept/reject
            // handler needs the manager's LAN address + port, the MANAGER's
            // command id, the manager-minted device token (Bearer for the
            // callback) and the fingerprint — without them the accept only
            // ever updated THIS machine's row and the pair was never saved
            // on the manager side.
            managerIp: typeof body.managerIp === 'string' && body.managerIp ? body.managerIp : null,
            managerPort: Number.isFinite(Number(body.managerPort)) ? Number(body.managerPort) : null,
            managerCommandId: typeof body.commandId === 'string' && body.commandId ? body.commandId : null,
            deviceToken: managerToken || device.deviceToken || null,
            fingerprint: device.deviceFingerprint || fingerprint || null,
          })
        } catch { /* dialog must never break the offer */ }
      }

      return c.json({
        success: true,
        delivered: true,
        needsApproval: true,
        deviceId: device.id,
        commandId: command.id,
        matchedBy: fingerprint && device.deviceFingerprint === fingerprint ? 'fingerprint' : isDesktopTarget && device.deviceFingerprint === fingerprint ? 'desktop-shell' : 'newest-orphan',
        message: `Pairing offer delivered to ${device.name || 'device'} — the device must accept it`,
      })
    } catch (err) {
      log('pairing-offer failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ─── GET /public/device-status — poll status + pending pairing requests ───
  routeApp.get('/api/agency-devices/public/device-status', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)

      // Pending PAIRING_REQUEST commands (sent by the agency manager panel).
      let pairingRequests = []
      try {
        const pending = await db.deviceCommand.findMany({
          where: { deviceId: device.id, type: 'PAIRING_REQUEST', status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          take: 5,
        })
        pairingRequests = pending.map((cmd) => {
          let payload = {}
          try { payload = JSON.parse(cmd.payload || '{}') } catch { /* corrupt payload */ }
          return {
            id: cmd.id,
            agencyId: payload.agencyId,
            agencyName: payload.agencyName,
            agencyNameAr: payload.agencyNameAr,
            agencyNameFr: payload.agencyNameFr,
            branchId: payload.branchId,
            branchName: payload.branchName,
            sentByName: payload.sentByName,
            // 0.8.10 SECURITY: never expose raw deviceToken in device-status poll
            adoptionNonce: payload.adoptionNonce || undefined,
            sentAt: cmd.createdAt,
          }
        })
      } catch { /* DeviceCommand absent on very old mirrors */ }

      // When paired, return the full agency context (kiosk switches screens).
      let agencyData = null
      if (device.agencyId) {
        const agency = await db.agency.findUnique({
          where: { id: device.agencyId, isActive: true },
          select: {
            id: true, name: true, nameAr: true, nameFr: true, customCode: true,
            isQueueOpen: true, logoUrl: true, category: true,
            workingHoursStart: true, workingHoursEnd: true,
          },
        })
        if (agency) {
          const services = await db.service.findMany({
            where: { agencyId: device.agencyId, isActive: true },
            select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
          })
          const queueSettings = await db.queueSettings.findFirst({
            where: { agencyId: device.agencyId },
            select: { isPaused: true, currentServingNumber: true, lastIssuedNumber: true },
            orderBy: { updatedAt: 'desc' },
          })
          agencyData = {
            ...agency,
            isPaused: queueSettings ? queueSettings.isPaused : false,
            services,
            queueStats: queueSettings
              ? { currentServingNumber: queueSettings.currentServingNumber, lastIssuedNumber: queueSettings.lastIssuedNumber }
              : null,
          }
        }
      }

      return c.json({
        success: true,
        status: device.status,
        agency: agencyData,
        pairingRequests,
      })
    } catch (err) {
      log('device-status failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ─── Pairing brute-force guard (0.6.74 — cloud parity) ────────────────────
  // Locks a pairing code for 10 minutes after 6 consecutive failed kiosk-auth
  // attempts, on top of any per-IP limiting. In-memory (resets on restart).
  const pairingFailures = new Map()
  const PAIRING_MAX_FAILURES = 6
  const PAIRING_LOCKOUT_MS = 10 * 60 * 1000

  function isPairingCodeLocked(pairingCode) {
    const entry = pairingFailures.get(pairingCode)
    if (!entry) return false
    if (entry.lockedUntil > Date.now()) return true
    if (entry.lockedUntil !== 0 && entry.lockedUntil <= Date.now()) {
      pairingFailures.delete(pairingCode)
    }
    return false
  }

  function recordPairingFailure(pairingCode) {
    const entry = pairingFailures.get(pairingCode) || { count: 0, lockedUntil: 0 }
    entry.count += 1
    if (entry.count >= PAIRING_MAX_FAILURES) {
      entry.lockedUntil = Date.now() + PAIRING_LOCKOUT_MS
    }
    pairingFailures.set(pairingCode, entry)
  }

  function clearPairingFailures(pairingCode) {
    pairingFailures.delete(pairingCode)
  }

  // ─── POST /public/kiosk-auth — login with pairing code + device token ─────
  routeApp.post('/api/agency-devices/public/kiosk-auth', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const body = await c.req.json().catch(() => ({}))
      const pairingCode = typeof body.pairingCode === 'string' ? body.pairingCode.trim().toUpperCase() : ''
      const deviceToken = typeof body.deviceToken === 'string' ? body.deviceToken : ''
      if (!pairingCode || !deviceToken) {
        return c.json({ success: false, error: 'Pairing code and device token are required' }, 400)
      }

      // Brute-force guard (0.6.74): a code with too many recent failures is
      // rejected even for the correct token until the lockout expires.
      if (isPairingCodeLocked(pairingCode)) {
        return c.json({ success: false, error: 'Too many failed attempts for this pairing code. Try again later.' }, 429)
      }

      const foundDevice = await db.agencyDevice.findUnique({
        where: { pairingCode },
        include: {
          branch: { select: { id: true, name: true, nameAr: true, nameFr: true } },
          agency: {
            select: {
              id: true, name: true, nameAr: true, nameFr: true,
              customCode: true, category: true, logoUrl: true,
              isQueueOpen: true, isActive: true,
              workingHoursStart: true, workingHoursEnd: true,
              queueSettings: { select: { isPaused: true, currentServingNumber: true }, take: 1, orderBy: { updatedAt: 'desc' } },
              services: { where: { isActive: true }, select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
            },
          },
        },
      })

      if (!foundDevice) {
        recordPairingFailure(pairingCode)
        return c.json({ success: false, error: 'Device not found. Check pairing code.' }, 404)
      }
      // 0.7.11 — س2-04 parity: a revoked (DISABLED) device never comes back
      // through the local kiosk-auth either.
      if (foundDevice.status === 'DISABLED') {
        recordPairingFailure(pairingCode)
        return c.json({ success: false, error: 'Device has been disabled by your agency admin.' }, 403)
      }
      if (foundDevice.deviceToken !== deviceToken) {
        recordPairingFailure(pairingCode)
        return c.json({ success: false, error: 'Invalid device token. Contact your agency admin.' }, 401)
      }
      clearPairingFailures(pairingCode)
      if (!foundDevice.agency || !foundDevice.agency.isActive) {
        return c.json({ success: false, error: 'Agency is not active' }, 403)
      }

      // Mark the device ONLINE (parity with the cloud route).
      await db.agencyDevice.update({
        where: { id: foundDevice.id },
        data: {
          status: 'ONLINE',
          statusChangedAt: new Date(),
          lastHeartbeatAt: new Date(),
          connectedAt: foundDevice.connectedAt || new Date(),
        },
      })

      try {
        broadcast('agency-device:connected', {
          agencyId: foundDevice.agencyId, deviceId: foundDevice.id,
          deviceName: foundDevice.name, deviceType: foundDevice.type,
        })
      } catch { /* non-fatal */ }

      return c.json({
        success: true,
        device: {
          id: foundDevice.id,
          name: foundDevice.name,
          type: foundDevice.type,
          status: 'ONLINE',
          branch: foundDevice.branch,
          screenLayout: foundDevice.screenLayout,
          serviceFilter: foundDevice.serviceFilter,
          displaySettings: parseJSON(foundDevice.displaySettings),
        },
        deviceToken: foundDevice.deviceToken,
        agency: {
          id: foundDevice.agency.id,
          name: foundDevice.agency.name,
          nameAr: foundDevice.agency.nameAr,
          nameFr: foundDevice.agency.nameFr,
          customCode: foundDevice.agency.customCode,
          category: foundDevice.agency.category,
          logoUrl: foundDevice.agency.logoUrl,
          isQueueOpen: foundDevice.agency.isQueueOpen,
          isPaused: foundDevice.agency.queueSettings.length > 0 ? foundDevice.agency.queueSettings[0].isPaused : false,
          workingHoursStart: foundDevice.agency.workingHoursStart,
          workingHoursEnd: foundDevice.agency.workingHoursEnd,
          services: foundDevice.agency.services,
        },
      })
    } catch (err) {
      log('kiosk-auth failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ─── POST /public/join-queue — kiosk walk-in ticket ───────────────────────
  // Cloud semantics: per-service numbering ("R-001"), QR import token,
  // WAITING reservation + lastIssuedNumber bump — with the local outbox so
  // the cloud learns the walk-in once online. Broadcasts queue events so the
  // desktop dashboard sees the new ticket in realtime.
  routeApp.post('/api/agency-devices/public/join-queue', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)

      const body = await c.req.json().catch(() => ({}))
      const { agencyId, serviceId } = body
      const customerName = typeof body.customerName === 'string' ? body.customerName.slice(0, 100) : undefined
      if (!agencyId || typeof agencyId !== 'string') return c.json({ success: false, error: 'Agency ID is required' }, 400)
      if (!serviceId || typeof serviceId !== 'string') return c.json({ success: false, error: 'Service ID is required' }, 400)

      // 0.7.16 SECURITY (audit P0-1, cloud 0.6.124 parity): this route used
      // to issue tickets to ANY anonymous caller — requireDeviceAuth may
      // return null and the code fell through to issuance. The hardened
      // agency-devices.js twin never ran (registration order shadowed it).
      // Now: 401 without a device token, 403 for un-paired orphans (the
      // orphan auto-bind is gone — pairing acceptance is what binds a row).
      if (!device) {
        return c.json({ success: false, error: 'Device not authenticated' }, 401)
      }
      if (!device.agencyId) {
        return c.json({ success: false, error: 'DEVICE_NOT_PAIRED' }, 403)
      }
      if (agencyId !== device.agencyId) {
        return c.json({ success: false, error: 'Device not authorized for this agency' }, 403)
      }

      // Open / not paused / not full (shared with the local walk-in route).
      // NOTE: the gate returns null both for "may proceed" and "unknown
      // agency" — the explicit agency lookup below still yields the 404.
      if (checkQueueIssuanceGates) {
        const gate = await checkQueueIssuanceGates(agencyId)
        if (gate) return c.json(gate.body, gate.status)
      }

      const agency = await db.agency.findUnique({
        where: { id: agencyId, isActive: true },
        include: { queueSettings: { take: 1, orderBy: { updatedAt: 'desc' } } },
      })
      if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)
      if (!agency.isQueueOpen) return c.json({ success: false, error: 'Queue is currently closed' }, 400)
      if (agency.queueSettings.length > 0 && agency.queueSettings[0].isPaused) {
        return c.json({ success: false, error: 'Queue is currently paused' }, 400)
      }

      const service = await db.service.findUnique({ where: { id: serviceId } })
      if (!service || service.agencyId !== agencyId || !service.isActive) {
        return c.json({ success: false, error: 'Service not found or inactive' }, 404)
      }

      const activeCount = await db.reservation.count({ where: { agencyId, status: { in: ['WAITING', 'CALLED'] } } })
      if (activeCount >= agency.maxActiveReservations) {
        return c.json({ success: false, error: 'Queue is full' }, 400)
      }

      // Compact local ETA (same helper the TV board uses).
      const waitingCount = await db.reservation.count({ where: { agencyId, serviceId, status: 'WAITING' } })
      const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
      const activeCounters = await db.counter.count({
        where: { isActive: true, staffId: { not: null }, branch: { agencyId, isActive: true }, updatedAt: { gte: fortyFiveMinsAgo } },
      })
      const estimatedWait = estimateWaitMinutes(waitingCount, agency.averageServiceTime, activeCounters)

      // Create the reservation with the GLOBAL issuance cursor (0.6.104 —
      // collision fix): the historic per-service numbering OVERWROTE
      // queueSettings.lastIssuedNumber with a per-service counter, so a
      // kiosk ticket for service B could collide with the next desktop
      // walk-in on service A (both got the same number). The desktop's own
      // walk-in path (index.js /api/agency/queue/walk-in) uses the GLOBAL
      // cursor — the kiosk now does exactly the same, atomically inside the
      // outbox transaction and under the branch queue write lock.
      const reservation = await queueLock(() => txRunner(async (tx) => {
        const qsTx = await tx.queueSettings.findFirst({ where: { agencyId } })
        const nextNumber = ((qsTx && qsTx.lastIssuedNumber) || 0) + 1
        const displayNumber = `${service.prefix || 'A'}${String(nextNumber).padStart(3, '0')}`

        const created = await tx.reservation.create({
          data: {
            id: crypto.randomBytes(16).toString('hex'),
            agencyId,
            serviceId,
            queueNumber: nextNumber,
            displayNumber,
            status: 'WAITING',
            estimatedWait,
            isWalkIn: true,
            walkInCustomerName: (customerName && customerName.trim()) || 'Anonymous',
            userId: null,
            joinedAt: new Date(),
          },
        })
        // Keep the global issued-number cursor in lockstep (same transaction).
        if (qsTx) {
          await tx.queueSettings.update({
            where: { id: qsTx.id },
            data: { lastIssuedNumber: nextNumber },
          })
        } else {
          await tx.queueSettings.create({
            data: { agencyId, lastIssuedNumber: nextNumber, currentServingNumber: 0, isPaused: false },
          })
        }
        // Awaited (Task 2-b fix): the outbox INSERT must join THIS open
        // transaction — floating it commits the business write first and the
        // INSERT then hits the closed transaction (Prisma P2028).
        await logOutcome('Reservation', created.id, 'create', created, null, { tx })
        return created
      }))

      // QR import token so a customer can claim the ticket into their app.
      let importToken = ''
      try {
        importToken = generateImportToken(reservation.id, agencyId, customerName)
        await db.reservation.update({ where: { id: reservation.id }, data: { importToken } })
      } catch (tokenErr) {
        log('import token generation failed (non-fatal):', errorMessage(tokenErr))
      }

      const position = await db.reservation.count({
        where: { agencyId, serviceId, status: 'WAITING', joinedAt: { lte: reservation.joinedAt } },
      })

      // Realtime: desktop dashboard (data.reservation consumer) + kiosk event.
      const queueEventData = {
        agencyId,
        reservation,
        reservationId: reservation.id,
        displayNumber: reservation.displayNumber,
        customerName: (customerName && customerName.trim()) || 'Anonymous',
        serviceId,
        estimatedWait,
        importToken,
      }
      if (device) queueEventData.deviceId = device.id
      try {
        broadcast('queue:walk-in', queueEventData)
        // 0.6.126 — REALTIME EVENT-NAME FIX: the old 'kiosk:kiosk:update' is a
        // typo channel NO client ever joins (use-realtime listens for
        // 'kiosk:update', the cloud emits 'kiosk:update'). Kiosks pinned to
        // the LAN master silently lost every push from this site and fell
        // back to their 10s/30s polls — the "customer takes time to appear /
        // update" report. Same payload shape as the cloud emit.
        broadcast('kiosk:update', {
          agencyId,
          action: 'kiosk-join',
          displayNumber: reservation.displayNumber,
          deviceId: device ? device.id : null,
        })
      } catch { /* non-fatal */ }

      // 0.6.89 — QUEUE event: the kiosk walk-in ticket was created LOCALLY
      // (canonical outbox row → the sync engine replays it; the cloud logs
      // its own copy only when that replay lands).
      // NOTE: this file lives INSIDE lib/ — the sibling module is './queue-event'.
      require('./queue-event').queueEvent(
        'ticket_created_kiosk',
        'Kiosk ticket created: ' + reservation.displayNumber + ' (queued for cloud push)',
        {
          agencyId,
          ticketId: reservation.id,
          ticketNumber: reservation.displayNumber,
          serviceId,
          serviceName: service.name,
          source: 'kiosk',
          status: 'WAITING',
          deviceId: device ? device.id : undefined,
        },
      )

      const branchInfo = await branchNamesForDevice(db, device)

      return c.json({
        success: true,
        reservation: {
          id: reservation.id,
          ticketNumber: reservation.displayNumber,
          position,
          estimatedWaitMinutes: estimatedWait,
          customerName: (customerName && customerName.trim()) || 'Anonymous',
          serviceName: service.name,
          serviceNameAr: service.nameAr,
          serviceNameFr: service.nameFr,
          agencyName: agency.name,
          agencyNameAr: agency.nameAr,
          agencyNameFr: agency.nameFr,
          branchName: branchInfo.branchName,
          branchNameAr: branchInfo.branchNameAr,
          branchNameFr: branchInfo.branchNameFr,
          method: 'WALK_IN',
          joinedAt: reservation.joinedAt,
          importToken,
        },
        deviceId: device ? device.id : null,
      }, 201)
    } catch (err) {
      if (err && err.message === 'FULL') {
        return c.json({ success: false, error: 'Queue is full' }, 400)
      }
      log('join-queue failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ─── POST /device/accept-pairing — kiosk approves a pairing request ───────
  routeApp.post('/api/agency-devices/device/accept-pairing', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      // 0.7.11 — س2-01 mirror + bootstrap auth (parity with the cloud fix):
      // (a) a caller presenting the PAIRING_REQUEST command's own minted
      //     deviceToken (delivered exclusively inside the pairing offer) IS
      //     the intended device — resolved through the command when the row
      //     still carries its locally-minted token;
      // (b) commandId is MANDATORY and the bound agency comes from the
      //     command payload, never from the request body. Before this fix
      //     any authenticated device could self-bind to any mirrored agency
      //     id it knew, bypassing the operator's Accept dialog entirely.
      let device = await requireDeviceAuth(db, c)
      const body = await c.req.json().catch(() => ({}))
      const { commandId, agencyId: bodyAgencyId, branchId, fingerprint: acceptFingerprint } = body
      let bootstrapToken = ''
      if (!device && commandId) {
        const authHeader = c.req.header('Authorization') || ''
        const presented = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : ''
        if (presented) {
          const cmd = await db.deviceCommand.findFirst({
            where: { id: commandId, type: 'PAIRING_REQUEST', status: 'PENDING' },
          }).catch(() => null)
          let minted = ''
          if (cmd) {
            try {
              const payload = JSON.parse(cmd.payload || '{}')
              if (typeof payload.deviceToken === 'string') minted = payload.deviceToken
            } catch { /* payload parse — stay unauthenticated */ }
          }
          // Timing-safe compare — the presented token is a live credential.
          if (cmd && minted && presented.length === minted.length) {
            try {
              if (crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(minted))) {
                device = await db.agencyDevice.findFirst({ where: { id: cmd.deviceId, status: { not: 'DISABLED' } } })
                if (device) bootstrapToken = presented
              }
            } catch { /* length mismatch already guarded — stay unauthenticated */ }
          }
        }
      }
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)

      if (!commandId) {
        return c.json({ success: false, error: 'commandId is required — pairing is completed only through a manager-issued PAIRING_REQUEST' }, 400)
      }
      const pairCommand = await db.deviceCommand.findFirst({
        where: { id: commandId, deviceId: device.id, type: 'PAIRING_REQUEST' },
      }).catch(() => null)
      if (!pairCommand || pairCommand.status !== 'PENDING') {
        return c.json({ success: false, error: 'Pairing request not found, already handled, or not pending' }, 403)
      }
      const pairCmdAge = Date.now() - new Date(pairCommand.createdAt).getTime()
      if (pairCmdAge >= (pairCommand.ttl || 600) * 1000) {
        await db.deviceCommand.updateMany({ where: { id: pairCommand.id, status: 'PENDING' }, data: { status: 'EXPIRED' } }).catch(() => {})
        return c.json({ success: false, error: 'Pairing request expired — ask the manager to re-send it' }, 403)
      }
      let pairPayload = {}
      try { pairPayload = JSON.parse(pairCommand.payload || '{}') } catch { /* malformed payload — fail closed */ }
      const commandAgencyId = typeof pairPayload.agencyId === 'string' ? pairPayload.agencyId : ''
      if (!commandAgencyId) {
        return c.json({ success: false, error: 'Pairing request carries no agency binding' }, 403)
      }
      if (bodyAgencyId && bodyAgencyId !== commandAgencyId) {
        return c.json({ success: false, error: 'agencyId does not match the manager-issued pairing request' }, 403)
      }
      const agencyId = commandAgencyId

      const agency = await db.agency.findUnique({
        where: { id: agencyId, isActive: true },
        select: {
          id: true, name: true, nameAr: true, nameFr: true, customCode: true,
          isQueueOpen: true, logoUrl: true, category: true,
          workingHoursStart: true, workingHoursEnd: true,
        },
      })
      if (!agency) return c.json({ success: false, error: 'Agency not found or inactive' }, 404)

      const now = new Date()
      const updatedDevice = await db.agencyDevice.update({
        where: { id: device.id },
        data: {
          agencyId,
          branchId: branchId || null,
          status: 'ONLINE',
          statusChangedAt: now,
          connectedAt: now,
          lastHeartbeatAt: now,
        },
        select: DEVICE_SELECT,
      })

      // 0.7.11 — CANONICAL TOKEN ADOPTION (safe now): the offer no longer
      // plants body tokens, so a bootstrap-authenticated accept (presented
      // token == command payload token == manager-minted) writes that token
      // onto the row HERE — after the operator-approved, command-gated
      // accept. Row, kiosk and manager stores converge on one credential.
      if (bootstrapToken && device.deviceToken !== bootstrapToken) {
        try {
          await db.agencyDevice.update({ where: { id: device.id }, data: { deviceToken: bootstrapToken } })
          device.deviceToken = bootstrapToken
        } catch { /* non-fatal — read-back below still decides */ }
      }

      // Mark the accepted request COMPLETED and every other pending one FAILED.
      if (commandId) {
        await db.deviceCommand.updateMany({
          where: { id: commandId, deviceId: device.id, type: 'PAIRING_REQUEST' },
          data: { status: 'COMPLETED', completedAt: now },
        }).catch(() => { /* DeviceCommand absent on very old mirrors */ })
      }
      await db.deviceCommand.updateMany({
        where: { deviceId: device.id, type: 'PAIRING_REQUEST', status: 'PENDING', id: { not: commandId || '___none___' } },
        data: { status: 'FAILED', error: 'Rejected — another pairing was accepted' },
      }).catch(() => { /* non-fatal */ })

      // ── 0.6.113 — HARDENED PROTOCOL: READ-BACK REGISTRATION VERIFICATION ──
      // The response is NOT access. Before this endpoint reports success the
      // written row is RE-READ from the store and must PROVE the registration
      // persisted: agency bound (exactly the requested one) + ONLINE status +
      // the authenticating token still on the row. Any miss → registered:false
      // and the kiosk withholds the token and stays on the waiting screen.
      let registeredRow = null
      try {
        registeredRow = await db.agencyDevice.findUnique({
          where: { id: device.id },
          select: { id: true, name: true, status: true, agencyId: true, branchId: true, deviceToken: true, connectedAt: true },
        })
      } catch { /* read failure = unverified */ }
      const registrationVerified = !!(
        registeredRow &&
        registeredRow.agencyId === agencyId &&
        registeredRow.status === 'ONLINE' &&
        (!registeredRow.deviceToken || !device.deviceToken || registeredRow.deviceToken === device.deviceToken)
      )
      if (!registrationVerified) {
        log('accept-pairing: registration NOT persisted for device', device.id, '— access token withheld')
        return c.json({
          success: false,
          registered: false,
          error: 'Registration could not be persisted — access token not granted',
        }, 500)
      }

      // 0.6.119 — the pair is live: lift any deleted-device blocklist so a
      // previously deleted (ghosted) fingerprint can exist again.
      try { if (device.deviceFingerprint) deviceTombstones.clearDeviceTombstone(device.deviceFingerprint) } catch { /* non-fatal */ }

      const services = await db.service.findMany({
        where: { agencyId, isActive: true },
        select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
      })
      const queueSettings = await db.queueSettings.findFirst({
        where: { agencyId },
        select: { isPaused: true, currentServingNumber: true, lastIssuedNumber: true },
        orderBy: { updatedAt: 'desc' },
      })

      try {
        broadcast('agency-device:connected', {
          agencyId, deviceId: device.id, deviceName: device.name, deviceType: device.type,
        })
      } catch { /* non-fatal */ }

      return c.json({
        success: true,
        registered: true,
        registration: {
          verified: true,
          deviceId: registeredRow.id,
          deviceName: registeredRow.name,
          agencyId: registeredRow.agencyId,
          branchId: registeredRow.branchId || null,
          status: registeredRow.status,
          registeredAt: registeredRow.connectedAt || now,
          verifiedAt: new Date(),
        },
        device: updatedDevice,
        agency: { ...agency, isPaused: queueSettings ? queueSettings.isPaused : false },
        services,
      })
    } catch (err) {
      log('accept-pairing failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ─── GET /public/pairing-verify — FINAL REGISTRATION CHECK (0.6.113) ──────
  // Hardened pairing protocol, phase B: the kiosk does NOT adopt the access
  // token or navigate to the service selector on the bare accept response.
  // It first INDEPENDENTLY re-reads the registration from this endpoint — a
  // second, read-only view of the same store — and only proceeds when the
  // device row PROVES: bound to the requested agency + ONLINE (+, when the
  // caller passes commandId, that specific PAIRING_REQUEST completed).
  // Query: ?agencyId=<expected>&commandId=<pairing command id>  Auth: Bearer
  // deviceToken (the candidate token the kiosk would adopt).
  app.get('/api/agency-devices/public/pairing-verify', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, registered: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      if (!device) return c.json({ success: true, registered: false, reason: 'NOT_AUTHENTICATED' })

      const expectedAgencyId = c.req.query('agencyId') || ''
      const commandId = c.req.query('commandId') || ''

      const row = await db.agencyDevice.findUnique({
        where: { id: device.id },
        select: {
          id: true, name: true, type: true, status: true,
          agencyId: true, branchId: true, screenLayout: true, deviceToken: true,
        },
      })
      if (!row) return c.json({ success: true, registered: false, reason: 'DEVICE_GONE' })

      const bound = !!row.agencyId && (!expectedAgencyId || row.agencyId === expectedAgencyId)
      const online = row.status === 'ONLINE'
      let commandConfirmed = true
      if (commandId) {
        try {
          const cmd = await db.deviceCommand.findFirst({
            where: { id: commandId, deviceId: row.id, type: 'PAIRING_REQUEST' },
            select: { status: true },
          })
          // A still-PENDING command means the accept never landed on the
          // pairing itself — not registered. A missing row is tolerated (the
          // offer may predate the command store on legacy mirrors).
          if (cmd && cmd.status !== 'COMPLETED') commandConfirmed = false
        } catch { /* legacy mirror without DeviceCommand — tolerated */ }
      }

      if (!(bound && online && commandConfirmed)) {
        return c.json({
          success: true,
          registered: false,
          reason: !bound ? 'NOT_BOUND' : !online ? 'NOT_ONLINE' : 'COMMAND_PENDING',
          device: { id: row.id, name: row.name, status: row.status, agencyId: row.agencyId || null, branchId: row.branchId || null },
        })
      }

      const agency = await db.agency.findUnique({
        where: { id: row.agencyId, isActive: true },
        select: {
          id: true, name: true, nameAr: true, nameFr: true, customCode: true,
          isQueueOpen: true, logoUrl: true, category: true,
          workingHoursStart: true, workingHoursEnd: true,
        },
      })
      if (!agency) {
        return c.json({ success: true, registered: false, reason: 'AGENCY_INACTIVE', device: { id: row.id, name: row.name, status: row.status, agencyId: row.agencyId } })
      }

      const services = await db.service.findMany({
        where: { agencyId: row.agencyId, isActive: true },
        select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
      })
      const queueSettings = await db.queueSettings.findFirst({
        where: { agencyId: row.agencyId },
        select: { isPaused: true },
        orderBy: { updatedAt: 'desc' },
      })

      return c.json({
        success: true,
        registered: true,
        registration: {
          verified: true,
          deviceId: row.id,
          deviceName: row.name,
          agencyId: row.agencyId,
          branchId: row.branchId || null,
          status: row.status,
          verifiedAt: new Date(),
        },
        device: { id: row.id, name: row.name, status: row.status, agencyId: row.agencyId, branchId: row.branchId, screenLayout: row.screenLayout },
        agency: { ...agency, isPaused: queueSettings ? queueSettings.isPaused : false },
        services,
      })
    } catch (err) {
      log('pairing-verify failed:', errorMessage(err))
      return c.json({ success: false, registered: false, error: errorMessage(err) }, 500)
    }
  })

  // ─── POST /device/reject-pairing — kiosk declines a pairing request ───────
  routeApp.post('/api/agency-devices/device/reject-pairing', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)

      const body = await c.req.json().catch(() => ({}))
      if (!body.commandId) return c.json({ success: false, error: 'commandId is required' }, 400)

      const result = await db.deviceCommand.updateMany({
        where: { id: body.commandId, deviceId: device.id, type: 'PAIRING_REQUEST', status: 'PENDING' },
        data: { status: 'FAILED', error: 'Rejected by kiosk operator' },
      }).catch(() => ({ count: 0 }))

      if (result.count === 0) {
        return c.json({ success: false, error: 'Pairing request not found or already processed' }, 404)
      }
      return c.json({ success: true })
    } catch (err) {
      log('reject-pairing failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ─── POST /device/pair — link via a pairing code shown on another device ──
  app.post('/api/agency-devices/device/pair', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)

      const body = await c.req.json().catch(() => ({}))
      const pairingCode = typeof body.pairingCode === 'string' ? body.pairingCode.trim() : ''
      if (!pairingCode) return c.json({ success: false, error: 'Invalid input' }, 400)

      const targetDevice = await db.agencyDevice.findUnique({
        where: { pairingCode },
        include: {
          agency: { select: { id: true, name: true, nameAr: true, nameFr: true, logoUrl: true, category: true } },
          branch: { select: { id: true, name: true, nameAr: true, nameFr: true, address: true, phone: true } },
        },
      })
      if (!targetDevice) return c.json({ success: false, error: 'Invalid pairing code' }, 404)

      // C2: cross-agency protection (cloud parity).
      // 0.6.96 — ORPHAN ADOPTION FIX: an unpaired device (agencyId null) has
      // no agency yet, so strict equality ALWAYS 403'd it with "Pairing code
      // not valid for your agency" — the kiosk-visible error that looked like
      // a missing-permission problem. An orphan may adopt the target's agency.
      if (targetDevice.agencyId && device.agencyId && targetDevice.agencyId !== device.agencyId) {
        return c.json({ success: false, error: 'Pairing code not valid for your agency' }, 403)
      }

      const now = new Date()
      const updatedDevice = await db.agencyDevice.update({
        where: { id: device.id },
        data: {
          agencyId: targetDevice.agencyId,
          branchId: targetDevice.branchId,
          status: 'ONLINE',
          connectedAt: now,
          statusChangedAt: now,
          lastHeartbeatAt: now,
          pairingCode: null,
          screenLayout: targetDevice.screenLayout,
          displaySettings: targetDevice.displaySettings,
          printerConfig: targetDevice.printerConfig,
          serviceFilter: targetDevice.serviceFilter,
        },
        select: DEVICE_SELECT,
      })
      // The pairing code is single-use.
      await db.agencyDevice.update({ where: { id: targetDevice.id }, data: { pairingCode: null } })

      return c.json({
        success: true,
        device: updatedDevice,
        agency: targetDevice.agency,
        branch: targetDevice.branch,
      })
    } catch (err) {
      log('device/pair failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ─── POST /device/sync — offline reconciliation handshake (cloud parity) ──
  app.post('/api/agency-devices/device/sync', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await requireDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)

      const body = await c.req.json().catch(() => ({}))
      if (Array.isArray(body.offlineData) && body.offlineData.length > 0) {
        // Same acknowledgement contract as the cloud (queue reconciliation
        // is not implemented on either side yet).
        return c.json({ success: true, syncedCount: 0, message: 'Offline sync not yet implemented' })
      }

      const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
      const waitingCount = await db.reservation.count({
        where: { agencyId: device.agencyId, status: 'WAITING' },
      }).catch(() => 0)
      // Local status vocabulary: COMPLETED is the served terminal state.
      // NOTE: the local Reservation mirror has NO createdAt column (Task 24
      // established joinedAt as the arrival timestamp) — filtering on
      // createdAt threw a Prisma validation error and silently degraded to 0.
      const servedTodayCount = await db.reservation.count({
        where: { agencyId: device.agencyId, status: { in: ['COMPLETED', 'NO_SHOW', 'CANCELLED'] }, joinedAt: { gte: todayStart } },
      }).catch(() => 0)

      const latestDevice = await db.agencyDevice.findUnique({
        where: { id: device.id },
        select: { updatedAt: true, status: true },
      })

      return c.json({
        success: true,
        syncedCount: 0,
        queueStatus: { waitingCount, servedTodayCount },
        configVersion: latestDevice && latestDevice.updatedAt ? new Date(latestDevice.updatedAt).toISOString() : null,
        deviceStatus: latestDevice ? latestDevice.status : device.status,
      })
    } catch (err) {
      log('device/sync failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ═══ POST /discovery/probe — TCP reachability for the panel "Test" button ══
  // Session-authenticated (agency-side action, same as the cloud contract).
  routeApp.post('/api/agency-devices/discovery/probe', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      if (!body.ip && body.usbPath) {
        return c.json({ success: true, reachable: true, target: body.usbPath, detail: 'USB device — locally attached' })
      }
      if (!body.ip) return c.json({ success: false, reachable: false, error: 'ip or usbPath is required' }, 400)
      // 0.6.122 — the probe's default raw-print port comes from the preset
      // registry (lib/lan-ports.js PRINTER_JETDIRECT), not a literal.
      const port = Number(body.port) > 0 ? Number(body.port) : BLASTI_LAN_PORTS.PRINTER_JETDIRECT
      const timeoutMs = Number(body.timeoutMs) > 0 ? Math.min(Number(body.timeoutMs), 10000) : 3000
      const startedAt = Date.now()

      const reachable = await new Promise((resolve) => {
        const socket = new net.Socket()
        let settled = false
        const finish = (ok) => {
          if (settled) return
          settled = true
          try { socket.destroy() } catch { /* already closed */ }
          resolve(ok)
        }
        socket.setTimeout(timeoutMs)
        socket.once('connect', () => finish(true))
        socket.once('timeout', () => finish(false))
        socket.once('error', () => finish(false))
        socket.connect(port, body.ip)
      })

      return c.json({
        success: true,
        reachable,
        target: body.ip + ':' + port,
        latencyMs: reachable ? Date.now() - startedAt : undefined,
        detail: reachable ? 'TCP connection accepted' : 'No response within ' + timeoutMs + 'ms',
      })
    } catch (err) {
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // ═════════════════════════════════════════════════════════════════════════
  // 0.6.100 — HOST PRINT SERVICE (cascade peripherals / shared printer)
  // ═════════════════════════════════════════════════════════════════════════
  // A USB printer attached to THIS PC is usable by EVERY branch device: any
  // kiosk / PC / manager sends its ticket here (directly or forwarded by the
  // manager's store through POST /discovery/print) and THIS machine — the one
  // with the physical USB link — does the OS printing.
  //
  // Auth: any registered device token (the caller device), the master's LAN
  // token (blan-…), or the local session token — a kiosk paired on another
  // store reaches this endpoint only through its manager's forward, which
  // authenticates with the HOST's adopted token.
  //
  // Strategies (first match wins):
  //   1. escposBase64 + CUPS queue  → raw ESC/POS via `lp -d <queue> -o raw`
  //      (thermal receipts keep their exact formatting: QR + cut).
  //   2. ticket JSON → HTML receipt rendered in a hidden Electron window and
  //      silently printed to the named printer (cross-platform default).
  const hostPrintLimiter = new Map()
  const HOST_PRINT_LIMIT = 30
  const HOST_PRINT_WINDOW_MS = 60_000

  // 0.6.103 — OS-print helpers moved to lib/os-print.js so the discovery
  // print route (agency-devices.js) shares ONE implementation for USB/loopback
  // printers (raw JetDirect :9100 can never reach a locally-attached printer).
  // 0.6.122 — receipt printing goes through print-relay-handler →
  // os-print.printLocalTicket; the HTML/QR builders stay internal to that
  // module (locally-generated QR, offline-safe).

  function hostPrintLimiterCheck(ip) {
    const now = Date.now()
    if (hostPrintLimiter.size > 500) {
      for (const [k, v] of hostPrintLimiter) {
        if (now - v.windowStart > HOST_PRINT_WINDOW_MS) hostPrintLimiter.delete(k)
      }
    }
    const entry = hostPrintLimiter.get(ip) || { count: 0, windowStart: now }
    if (now - entry.windowStart > HOST_PRINT_WINDOW_MS) { entry.count = 0; entry.windowStart = now }
    entry.count += 1
    hostPrintLimiter.set(ip, entry)
    return entry.count <= HOST_PRINT_LIMIT
  }

  // GET /api/agency-devices/host/printers — the OS printers of THIS machine
  // (the manager uses it to pick a target for a USB-attached printer).
  app.get('/api/agency-devices/host/printers', async (c) => {
    const token = c.req.header('Authorization')?.replace('Bearer ', '') || c.req.header('X-Device-Token') || ''
    const isLocalCaller = !!(ctx.sessionToken && token && token === ctx.sessionToken)
    const db = getDb()
    let isDeviceCaller = false
    if (db && token) {
      // 0.8.00 SECURITY: require paired (agencyId != null) + non-DISABLED device
      try { isDeviceCaller = !!(await db.agencyDevice.findFirst({ where: { deviceToken: token, status: { not: 'DISABLED' }, agencyId: { not: null } } })) } catch { /* not a device */ }
    }
    if (!isDeviceCaller) {
      // 0.7.16 (audit P1-6): this file LIVES in lib/ — the old
      // './lib/lan-authority' path resolved to lib/lib/… and threw
      // MODULE_NOT_FOUND (swallowed), so lan-token callers never passed and
      // the "pick a USB printer from this host" flow was dead.
      try { isDeviceCaller = !!require('./lan-authority').verifyDeviceToken(token) } catch { /* not a lan token */ }
    }
    if (!isLocalCaller && !isDeviceCaller) {
      return c.json({ success: false, error: 'Device or session token required' }, 401)
    }
    try {
      const scanner = require('./discovery-scanner')
      const printers = typeof scanner.getLocalPeripheralsCached === 'function' ? scanner.getLocalPeripheralsCached() : []
      return c.json({ success: true, host: { platform: process.platform }, printers })
    } catch (err) {
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  // POST /api/agency-devices/host/print-job — print a ticket/receipt/invoice
  // on THIS machine's printer. Body: { printerName?, cupsName?, ticket?, escposBase64? }
  // 0.6.118 — this compat route now DELEGATES to the dedicated print-relay
  // handler (lib/print-relay-handler.js): selected-printer resolution (the
  // caller's pinned printer), the SERIAL job queue, one free retry and the
  // secondary forward to a printer-host PC — identical behavior to the
  // dedicated :3083 listener, one pipeline.
  app.post('/api/agency-devices/host/print-job', async (c) => {
    // 0.7.16 (audit P2-9): key the limiter on the REAL socket address —
    // x-forwarded-for is client-controlled on the direct LAN path.
    let clientIp = ''
    try {
      const incoming = c.env && c.env.incoming
      clientIp = (incoming && incoming.socket && incoming.socket.remoteAddress) || ''
    } catch { /* fall through */ }
    if (!clientIp) clientIp = c.req.header('x-real-ip') || c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || 'lan'
    if (!hostPrintLimiterCheck(clientIp)) {
      return c.json({ success: false, error: 'Too many print jobs — slow down' }, 429)
    }
    const bearer = c.req.header('Authorization')?.replace('Bearer ', '') || ''
    const deviceHeader = c.req.header('X-Device-Token') || ''
    const token = bearer || deviceHeader
    const db = getDb()
    let callerRow = null
    if (db && token) {
      // 0.8.00 SECURITY: require paired (agencyId != null) + non-DISABLED device
      try { callerRow = await db.agencyDevice.findFirst({ where: { deviceToken: token, status: { not: 'DISABLED' }, agencyId: { not: null } } }) } catch { /* not a device */ }
    }
    let isDeviceCaller = !!callerRow
    if (!isDeviceCaller) {
      try { isDeviceCaller = !!require('./lan-authority').verifyDeviceToken(token) } catch { /* not a lan token */ }
    }
    if (!isDeviceCaller && !!(ctx.sessionToken && token === ctx.sessionToken)) isDeviceCaller = true
    if (!isDeviceCaller) {
      return c.json({ success: false, error: 'Device or session token required' }, 401)
    }
    try {
      const body = await c.req.json().catch(() => ({}))
      const result = await require('./print-relay-handler').handleRelayedPrintJob({
        db,
        deviceRow: callerRow,
        body,
        source: 'host-print-job',
      })
      return c.json(result.payload, result.status && result.status !== 200 ? result.status : 200)
    } catch (err) {
      log('host print-job failed:', errorMessage(err))
      return c.json({ success: false, error: errorMessage(err) }, 500)
    }
  })

  log('device board routes registered (public/*, device/*, discovery/probe, host/print-*)')
}

module.exports = { registerDeviceBoardRoutes }
