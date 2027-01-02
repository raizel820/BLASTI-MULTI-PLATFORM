// agency-devices.js — Agency device management + embedded LAN discovery + cast.
// ─────────────────────────────────────────────────────────────────────────────
// CommonJS port of apps/api/src/routes/agency-devices.ts for the desktop's
// embedded local API (Electron main process). Works fully OFFLINE against the
// local SQLite mirror — the same REST contract the agency UI already uses on
// the cloud (web) is now served by 127.0.0.1:3080.
//
// Registered into the Hono app by local-api/index.js BEFORE the static-UI
// catch-all. ctx = { authMiddleware, requireAgencyId, broadcast, diagLog,
//   getDb, cloudFetch, getSessionToken, withQueueWriteLock,
//   withOutboxTransaction, logDeterministicOutcome, checkQueueIssuanceGates }.
//
// Scope:
//   - Management: list / unpaired / create / get / patch / delete / pair /
//     unpair / pairing-request / command / commands / kiosk-credentials
//     (+ regenerate) / reboot / refresh / connect / disconnect / scan-network /
//     scan / discovery-token
//   - Discovery (embedded scanner, lib/discovery-scanner.js): health, devices,
//     scan start/stop/status, protocols, diagnostics
//   - Saved TVs + Default Printer (per-agency, upsert semantics)
//   - Cast: /discovery/cast (cloud contract) plus per-protocol endpoints the
//     cast dialog calls (dlna/samsung/lg/roku, stop, protocols) via
//     lib/cast-service.js — these do not exist on the cloud API; on desktop
//     they make real device casting work offline.
//
// Device-side (kiosk) endpoints (/public/*, /device/*) authenticate with a
// deviceToken instead of a staff session. 0.6.104 — they ARE part of this
// module now (see the "KIOSK PUBLIC ROUTES" section at the end of
// registerAgencyDeviceRoutes): a kiosk that pins its API base to this desktop
// (apps/web/src/lib/kiosk-lan-base.ts) must be served LOCAL-FIRST —
// reservations created in the local store, queue:walk-in pushed over the
// local realtime socket, the cloud copy replayed by the outbox.
// NOTE on precedence: lib/device-board-routes.js (registered EARLIER in
// index.js for /device/pair + /device/config shadowing reasons) serves some
// of the same paths in the current build; where they overlap, Hono keeps the
// FIRST registration. This module's own section keeps it self-contained and
// carries the stricter issuance discipline (queue write lock, rate limits).
//
// All output/comments in English. No new npm dependencies.

'use strict'

const os = require('os')
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const net = require('net')
const scanner = require('./lib/discovery-scanner')
const castService = require('./lib/cast-service')
// 0.6.134 — OFFLINE ETA ENGINE WIRING: the desktop's eta-core v2 adapter
// (deterministic mode, 'local_offline') now drives the kiosk join + status
// estimates instead of the naive people×avg math; completions feed the local
// stats mirror (see index.js). Every call degrades internally, and the old
// closed-form stays as the explicit fallback — offline ETAs get smarter
// without ever becoming a new failure mode.
const etaLocal = require('./lib/eta-local')
// 0.6.106 — device-to-device pairing delivery: unicast the offer to the
// discovered phone/tablet's own UDP pairing listener (:3082).
const { sendPairingOfferUdp } = require('./lib/pairing-offer-udp')
// 0.6.118 — dedicated print-relay services: the SENDER packages ticket
// payloads and delivers them to the master/host PC over the predetermined
// ports (see lib/lan-ports.js); the HANDLER (lib/print-relay-handler.js)
// receives and prints on the master's connected + selected printer.
const printRelaySender = require('./lib/print-relay-sender')
const { BLASTI_LAN_PORTS, DISCOVERY_PROBE_PORTS, BLASTI_API_PORTS } = require('./lib/lan-ports')
// 0.6.119 — deleted-fingerprint blocklist (ghost kiosk fix): a manager-deleted
// device must never resurrect itself through discover-register / register,
// and the desktop↔cloud reconcile must not re-mirror it.
const deviceTombstones = require('./lib/device-tombstones')
// 0.6.96 — live BLASTI beacon registry (lan-authority listener): ACTIVE apps
// between scans + the auto-connect-on-detection hook.
const lanAuthority = require('./lib/lan-authority')
// 0.6.88 — DEVICE EVENT STREAM producer (module-level: runEmbeddedScan and
// stopEmbeddedScan live outside the route-registration closure).
const deviceEvents = require('./lib/device-event')
// 0.6.113 — LOCAL-ONLY vs CLOUD connection mode (Device Manager switch).
// When mode === 'local' the cloud is NEVER part of the discovery/connection
// protocol: no cloud merges, no cloud relays, no cloud reconciles — a deleted
// device cannot be resurrected by a cloud mirror and pairing cannot be
// interrupted by cloud state. See lib/connection-mode.js.
const connectionMode = require('./lib/connection-mode')

// ─── Helpers (mirror cloud route) ────────────────────────────────────────────

function parseJSON(str) {
  if (typeof str !== 'string') return str == null ? {} : str
  try { return JSON.parse(str || '{}') } catch { return {} }
}

function generatePairingCode() {
  // SECURITY (0.6.126 audit T1-8): was randomBytes(2) → 4 hex chars = 65,536
  // combinations — trivially brute-forceable via /public/kiosk-auth, which
  // RETURNS the full 256-bit deviceToken on success. 4 random bytes → 8 hex
  // chars (4.3 billion) makes online guessing impractical; the per-code
  // attempt lockout on kiosk-auth closes the remaining grind.
  return crypto.randomBytes(4).toString('hex').toUpperCase()
}

// SECURITY (T1-8): per-code failed-attempt lockout for /public/kiosk-auth.
// In-memory (resets on desktop restart — acceptable for a pairing code that
// regenerates on each pairing session); keyed by the PRESENTED code so a
// attacker cannot sidestep it by rotating spoofed X-Forwarded-For values.
const KIOSK_AUTH_MAX_ATTEMPTS = 5
const KIOSK_AUTH_LOCKOUT_MS = 10 * 60 * 1000
const kioskAuthAttempts = new Map() // code -> { fails, lockedUntil }
function kioskAuthAttemptFailed(code) {
  const entry = kioskAuthAttempts.get(code) || { fails: 0, lockedUntil: 0 }
  entry.fails += 1
  if (entry.fails >= KIOSK_AUTH_MAX_ATTEMPTS) {
    entry.lockedUntil = Date.now() + KIOSK_AUTH_LOCKOUT_MS
    entry.fails = 0
  }
  kioskAuthAttempts.set(code, entry)
}
function kioskAuthAttemptSucceeded(code) {
  kioskAuthAttempts.delete(code)
}
function kioskAuthIsLocked(code) {
  const entry = kioskAuthAttempts.get(code)
  if (!entry) return false
  if (entry.lockedUntil && entry.lockedUntil > Date.now()) return true
  if (entry.lockedUntil && entry.lockedUntil <= Date.now()) {
    kioskAuthAttempts.delete(code) // lockout expired
  }
  return false
}


const DEVICE_SELECT_FIELDS = {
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
  isDefaultDisplay: true,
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
}

const BRANCH_SELECT = { id: true, name: true, nameAr: true, nameFr: true }

const DEVICE_TYPES = ['TV', 'KIOSK', 'DISPLAY', 'PRINTER', 'APP', 'PHONE']
const CONNECTION_TYPES = ['LAN', 'WIFI', 'CABLE', 'MANUAL']
const SCREEN_LAYOUTS = ['QUEUE_BOARD', 'TICKET_PRINTER', 'SERVICE_SELECTOR', 'CUSTOM', 'TV_CLASSIC', 'TV_COUNTERS', 'TV_FOCUS', 'TV_MINIMAL']
const DEVICE_STATUSES = ['ONLINE', 'OFFLINE', 'PAIRING', 'DISABLED', 'UPDATING']

// 0.6.105 — throttle for the /unpaired route's pairing-state backstop (the
// cloud orphan-reconcile poll runs at most once every 15s across all callers).
let _lastPairingStateCheckAt = 0
// 0.6.110 — LAN pairing-state probe throttle (shares the 15s cadence).
let _lastLanPairingStateCheckAt = 0
// 0.6.112 — registered-list reconcile throttle (cloud-paired mirrors, 15s).
let _lastRegisteredReconcileAt = 0

// Hand-rolled validators (zod is not available in the local API). They accept
// exactly the same values as the cloud zod schemas and return
// { ok: true, data } or { ok: false, issues }.
function str(v, max) {
  if (typeof v !== 'string') return null
  if (max && v.length > max) return null
  return v
}
function optStr(v, max) {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || (max && v.length > max)) return null // null = invalid
  return v
}
function optInt(v, min, max) {
  if (v === undefined || v === null) return undefined
  const n = Number(v)
  if (!Number.isInteger(n) || n < min || n > max) return null
  return n
}
function optBool(v) {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'boolean') return null
  return v
}
function optEnum(v, list) {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string' || !list.includes(v)) return null
  return v
}
function optRecord(v) {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'object' || Array.isArray(v)) return null
  return v
}

function validateCreateDevice(body) {
  const issues = []
  const name = str(body.name, 100)
  if (!name) issues.push('name: required string (max 100)')
  const type = optEnum(body.type, DEVICE_TYPES)
  if (type === null) issues.push('type: invalid device type')
  const connectionType = optEnum(body.connectionType, CONNECTION_TYPES)
  if (connectionType === null) issues.push('connectionType: invalid connection type')
  const ipAddress = optStr(body.ipAddress, 50)
  if (ipAddress === null) issues.push('ipAddress: invalid')
  const port = optInt(body.port, 1, 65535)
  if (port === null) issues.push('port: invalid')
  const autoDiscovery = optBool(body.autoDiscovery)
  if (autoDiscovery === null) issues.push('autoDiscovery: invalid')
  const screenLayout = optEnum(body.screenLayout, SCREEN_LAYOUTS)
  if (screenLayout === null) issues.push('screenLayout: invalid screen layout')
  const branchId = optStr(body.branchId, 100)
  if (branchId === null) issues.push('branchId: invalid')
  const displaySettings = optRecord(body.displaySettings)
  if (displaySettings === null) issues.push('displaySettings: invalid')
  const printerConfig = optRecord(body.printerConfig)
  if (printerConfig === null) issues.push('printerConfig: invalid')
  const serviceFilter = optStr(body.serviceFilter, 5000)
  if (serviceFilter === null) issues.push('serviceFilter: invalid')
  if (issues.length) return { ok: false, issues }
  return {
    ok: true,
    data: {
      name,
      nameAr: optStr(body.nameAr, 100),
      nameFr: optStr(body.nameFr, 100),
      type: type === undefined ? 'TV' : type,
      connectionType: connectionType === undefined ? 'LAN' : connectionType,
      ipAddress,
      port,
      autoDiscovery: autoDiscovery === undefined ? true : autoDiscovery,
      screenLayout: screenLayout === undefined ? 'QUEUE_BOARD' : screenLayout,
      branchId,
      displaySettings: displaySettings === undefined ? {} : displaySettings,
      printerConfig: printerConfig === undefined ? {} : printerConfig,
      serviceFilter: serviceFilter === undefined ? '' : serviceFilter,
    },
  }
}

function validateUpdateDevice(body) {
  const issues = []
  const out = {}
  const checks = [
    ['name', () => { const v = optStr(body.name, 100); if (v === null) issues.push('name: invalid'); else out.name = v }],
    ['nameAr', () => { const v = optStr(body.nameAr, 100); if (v === null) issues.push('nameAr: invalid'); else out.nameAr = v }],
    ['nameFr', () => { const v = optStr(body.nameFr, 100); if (v === null) issues.push('nameFr: invalid'); else out.nameFr = v }],
    ['type', () => { const v = optEnum(body.type, DEVICE_TYPES); if (v === null) issues.push('type: invalid'); else out.type = v }],
    ['status', () => { const v = optEnum(body.status, DEVICE_STATUSES); if (v === null) issues.push('status: invalid'); else out.status = v }],
    ['connectionType', () => { const v = optEnum(body.connectionType, CONNECTION_TYPES); if (v === null) issues.push('connectionType: invalid'); else out.connectionType = v }],
    ['ipAddress', () => { const v = optStr(body.ipAddress, 50); if (v === null) issues.push('ipAddress: invalid'); else out.ipAddress = v }],
    ['port', () => { const v = optInt(body.port, 1, 65535); if (v === null) issues.push('port: invalid'); else out.port = v }],
    ['autoDiscovery', () => { const v = optBool(body.autoDiscovery); if (v === null) issues.push('autoDiscovery: invalid'); else out.autoDiscovery = v }],
    ['screenLayout', () => { const v = optEnum(body.screenLayout, SCREEN_LAYOUTS); if (v === null) issues.push('screenLayout: invalid'); else out.screenLayout = v }],
    ['branchId', () => { if (body.branchId === null) { out.branchId = null; return } const v = optStr(body.branchId, 100); if (v === null) issues.push('branchId: invalid'); else out.branchId = v }],
    ['displaySettings', () => { const v = optRecord(body.displaySettings); if (v === null) issues.push('displaySettings: invalid'); else out.displaySettings = v }],
    ['printerConfig', () => { const v = optRecord(body.printerConfig); if (v === null) issues.push('printerConfig: invalid'); else out.printerConfig = v }],
    ['serviceFilter', () => { const v = optStr(body.serviceFilter, 5000); if (v === null) issues.push('serviceFilter: invalid'); else out.serviceFilter = v }],
    ['appVersion', () => { const v = optStr(body.appVersion, 50); if (v === null) issues.push('appVersion: invalid'); else out.appVersion = v }],
    ['offlineCapable', () => { const v = optBool(body.offlineCapable); if (v === null) issues.push('offlineCapable: invalid'); else out.offlineCapable = v }],
  ]
  for (const [, fn] of checks) fn()
  if (issues.length) return { ok: false, issues }
  return { ok: true, data: out }
}

function validateSendCommand(body) {
  const issues = []
  const type = str(body.type, 100)
  if (!type) issues.push('type: required string')
  const payload = optRecord(body.payload)
  if (payload === null) issues.push('payload: invalid')
  const ttl = optInt(body.ttl, 10, 3600)
  if (ttl === null) issues.push('ttl: must be 10..3600')
  if (issues.length) return { ok: false, issues }
  return { ok: true, data: { type, payload, ttl } }
}

function validateSaveTv(body) {
  const issues = []
  const name = str(body.name, 200)
  if (!name) issues.push('name: required string (max 200)')
  const ip = str(body.ip, 50)
  if (!ip) issues.push('ip: required string (max 50)')
  const port = body.port === undefined ? 0 : optInt(body.port, 0, 65535)
  if (port === null) issues.push('port: invalid')
  if (issues.length) return { ok: false, issues }
  return {
    ok: true,
    data: {
      name,
      nameAr: optStr(body.nameAr, 200),
      nameFr: optStr(body.nameFr, 200),
      ip,
      port: port === undefined ? 0 : port,
      mac: optStr(body.mac, 50),
      manufacturer: optStr(body.manufacturer, 200),
      model: optStr(body.model, 200),
      ssdpLocation: optStr(body.ssdpLocation, 500),
      mdnsService: optStr(body.mdnsService, 200),
      source: str(body.source, 50) || 'ssdp',
    },
  }
}

function validateSavePrinter(body) {
  const issues = []
  const name = str(body.name, 200)
  if (!name) issues.push('name: required string (max 200)')
  // 0.6.122 — default raw-print port from the preset registry (lan-ports.js).
  const port = body.port === undefined ? BLASTI_LAN_PORTS.PRINTER_JETDIRECT : optInt(body.port, 0, 65535)
  if (port === null) issues.push('port: invalid')
  const connectionType = body.connectionType === undefined ? 'LAN' : optEnum(body.connectionType, ['LAN', 'WIFI', 'USB'])
  if (connectionType === null) issues.push('connectionType: invalid')
  if (issues.length) return { ok: false, issues }
  return {
    ok: true,
    data: {
      name,
      nameAr: optStr(body.nameAr, 200),
      nameFr: optStr(body.nameFr, 200),
      ip: optStr(body.ip, 50),
      port: port === undefined ? BLASTI_LAN_PORTS.PRINTER_JETDIRECT : port,
      mac: optStr(body.mac, 50),
      manufacturer: optStr(body.manufacturer, 200),
      model: optStr(body.model, 200),
      cupsName: optStr(body.cupsName, 200),
      cupsUri: optStr(body.cupsUri, 500),
      usbVendorId: optStr(body.usbVendorId, 20),
      usbProductId: optStr(body.usbProductId, 20),
      connectionType: connectionType === undefined ? 'LAN' : connectionType,
      source: str(body.source, 50) || 'http_probe',
    },
  }
}

// Attach the branch relation without relying on Prisma include (the local
// schema mirrors the cloud one, but this keeps the module resilient).
async function attachBranches(db, devices) {
  if (!Array.isArray(devices) || devices.length === 0) return devices
  const branchIds = [...new Set(devices.map((d) => d.branchId).filter(Boolean))]
  if (branchIds.length === 0) return devices
  let branches = []
  try {
    branches = await db.branch.findMany({ where: { id: { in: branchIds } }, select: BRANCH_SELECT })
  } catch { /* branch table unavailable — return devices without branch */ }
  const byId = new Map(branches.map((b) => [b.id, b]))
  return devices.map((d) => ({ ...d, branch: d.branchId ? (byId.get(d.branchId) || null) : null }))
}

// ─── Embedded discovery scanner state (mirror cloud runEmbeddedScan) ────────

let scanState = {
  scanning: false,
  scanId: null,
  totalIPs: 0,
  scannedIPs: 0,
  currentSubnet: '',
  phase: 'idle',
  devicesFound: 0,
  subnets: [],
  protocolsUsed: [],
  elapsed: 0,
}
let scanDevices = []
let scanAbort = null
let scanTimer = null

// ─── Persistent discovery cache (0.6.78) ─────────────────────────────────────
// The last scan's results are written to ~/.blasti/discovery-cache.json so the
// Device Manager opens with the PREVIOUSLY DISCOVERED devices (typed, named,
// marked STALE) instead of an empty list. Live scan results replace them as
// they stream in; the cache is refreshed (debounced) during the scan.

function discoveryCachePath() {
  return process.env.BLASTI_DISCOVERY_CACHE
    ? path.resolve(process.env.BLASTI_DISCOVERY_CACHE)
    : path.join(os.homedir(), '.blasti', 'discovery-cache.json')
}

function loadDiscoveryCache() {
  try {
    const raw = fs.readFileSync(discoveryCachePath(), 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || !Array.isArray(parsed.devices)) return []
    return parsed.devices
      .filter((d) => d && typeof d.ip === 'string' && !d.ip.startsWith('local:'))
      // 0.6.124 — SELF-HEAL: caches written before the virtual-printer filter
      // (0.6.123) still carry "Send To OneNote 16" / "OneNote for Windows 10"
      // / PDF / XPS / fax queue cards and re-served them on every boot (field
      // fault: "discovery still show OneNote…"). Drop them at load time so an
      // old cache purges itself instead of leaking into the manager again.
      .filter((d) => {
        try {
          return !(scanner.isVirtualPrinterName(d.name) || scanner.isVirtualPrinterName(d.cupsName)
            || scanner.isVirtualPrinterName(d.model) || scanner.isVirtualPrinterName(d.httpTitle))
        } catch { return true }
      })
      .slice(0, 500)
  } catch { return [] }
}

function markCachedDevice(d) {
  return { ...d, status: 'STALE', cached: true, capabilities: Array.isArray(d.capabilities) ? d.capabilities : [] }
}

let discoveryCacheSaveTimer = null
function scheduleDiscoveryCacheSave() {
  if (discoveryCacheSaveTimer) return
  discoveryCacheSaveTimer = setTimeout(() => {
    discoveryCacheSaveTimer = null
    try {
      const file = discoveryCachePath()
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const payload = {
        savedAt: new Date().toISOString(),
        devices: scanDevices
          .filter((d) => d && typeof d.ip === 'string' && !d.ip.startsWith('local:'))
          .slice(0, 500),
      }
      fs.writeFileSync(`${file}.tmp`, JSON.stringify(payload))
      fs.renameSync(`${file}.tmp`, file)
    } catch { /* best-effort — cache must never break a scan */ }
  }, 2000)
}

// Preload the cache so the UI shows previously discovered devices instantly.
scanDevices = loadDiscoveryCache().map(markCachedDevice)

  async function runEmbeddedScan() {
  if (scanState.scanning) return
  const scanId = `scan-${Date.now()}`
  const subnets = scanner.getLocalSubnets()
  // 0.6.88 — device event stream: scan started.
  deviceEvents.deviceEvent('scan_started', `Multi-protocol LAN scan started (${subnets.length} subnet(s))`, { sessionId: scanId, subnets: subnets.length })
  scanState = {
    scanning: true,
    scanId,
    totalIPs: subnets.length * 254,
    scannedIPs: 0,
    currentSubnet: '',
    phase: 'arp',
    devicesFound: 0,
    subnets,
    protocolsUsed: [],
    elapsed: 0,
  }
  // Start from the cached devices (STALE) — live results replace them as the
  // scanner streams each identified device, so the UI never shows an empty
  // list and previously discovered entries keep their type/name while the
  // fresh scan runs.
  scanDevices = loadDiscoveryCache().map(markCachedDevice)
  scanAbort = { aborted: false }
  const startTime = Date.now()
  scanTimer = setInterval(() => {
    scanState.elapsed = Math.floor((Date.now() - startTime) / 1000)
  }, 1000)
  try {
    await scanner.runDiscoveryScan(subnets, {
      isAborted: () => (scanAbort ? scanAbort.aborted : false),
      onProgress: (p) => {
        scanState.scannedIPs = p.scannedIPs
        scanState.currentSubnet = p.currentSubnet
        scanState.phase = p.phase
        scanState.protocolsUsed = p.protocolsUsed
        scanState.devicesFound = p.devicesFound
      },
      onDevice: (d) => {
        // 0.6.101 — dedupe by CARD IDENTITY first, IP second. The IP-only rule
        // collapsed every locally-attached printer (all keyed ip 127.0.0.1)
        // into one entry — only the last USB printer survived the scan.
        // Local printer cards carry unique ids ('local-cups:*'/'local-usb:*');
        // network cards fall back to the IP merge as before.
        let idx = -1
        if (d && d.id && !String(d.id).startsWith('beacon:')) {
          idx = scanDevices.findIndex((x) => x.id === d.id)
        }
        if (idx < 0 && d && d.ip && d.ip !== '127.0.0.1') {
          // 0.7.11 — س3-06 (audit): an IP match must not let a PERIPHERAL
          // card (printer / USB / cast — register-peripheral keys printer
          // rows at the HOST's IP) hijack and overwrite the BLASTI host card
          // sharing that address. Replace by IP only within the same
          // identity class; otherwise append as its own card.
          const existingCard = scanDevices.find((x) => x.ip === d.ip)
          if (existingCard) {
            const isBlastiCard = (card) => !!(card && (card.blastiMode || card.category === 'BLASTI' || card.service === 'blasti-local'))
            if (isBlastiCard(d) === isBlastiCard(existingCard)) idx = scanDevices.indexOf(existingCard)
          }
        }
        if (idx >= 0) scanDevices[idx] = d
        else scanDevices.push(d)
        scheduleDiscoveryCacheSave()
      },
    })
    scanState.phase = scanAbort && scanAbort.aborted ? 'idle' : 'complete'
    // 0.6.88 — device event stream: scan outcome.
    deviceEvents.deviceEvent(
      scanAbort && scanAbort.aborted ? 'scan_stopped' : 'scan_completed',
      `LAN scan ${scanAbort && scanAbort.aborted ? 'stopped' : 'completed'} — ${scanDevices.length} device(s) known`,
      { sessionId: scanId, devicesFound: scanDevices.length, elapsedSec: Math.floor((Date.now() - startTime) / 1000) },
    )
  } catch (err) {
    scanState.phase = 'error'
    console.error('[agency-devices] scan failed:', err && err.message ? err.message : err)
    // 0.6.88 — device event stream: scan crashed.
    deviceEvents.deviceEvent('scan_failed', `LAN scan failed: ${err && err.message ? String(err.message).slice(0, 200) : String(err).slice(0, 200)}`, { sessionId: scanId }, 'error')
  } finally {
    scanState.scanning = false
    scanState.devicesFound = scanDevices.length
    scanState.elapsed = Math.floor((Date.now() - startTime) / 1000)
    if (scanTimer) {
      clearInterval(scanTimer)
      scanTimer = null
    }
    scheduleDiscoveryCacheSave()
  }
}

function stopEmbeddedScan() {
  if (scanAbort) scanAbort.aborted = true
  if (scanTimer) {
    clearInterval(scanTimer)
    scanTimer = null
  }
  scanState.scanning = false
  scanState.phase = 'idle'
  // 0.6.88 — device event stream: operator stopped the scan.
  try {
    deviceEvents.deviceEvent('scan_stopped', 'LAN scan stopped by operator', { sessionId: scanState.scanId, devicesFound: scanDevices.length })
  } catch { /* logging must never break the stop path */ }
}

// ─── Discovery response shapers (identical to the cloud contract) ───────────

function healthResponse() {
  return {
    status: 'ok',
    message: 'Embedded multi-protocol discovery active (ARP + Ping + TCP + mDNS + SSDP + WS-Discovery + HTTP)',
    fallback: 'embedded',
    uptime: process.uptime(),
    version: '2.2.0-embedded',
  }
}

// 0.6.99 — SIGNAL-BACKED WHITELIST (user requirement: "device manager
// discovery should discover ONLY devices with the BLASTI app running on them
// (by responding to the app signal) or TVs, printers and kiosk mode on the
// BLASTI app (responding to the signal)"). The predicate lives in the scanner
// port (1:1 with apps/api) and requires POSITIVE signal evidence:
//   BLASTI apps — answered the beacon / mDNS _blasti / /api/discover probe
//   TVs         — answered cast mDNS/SSDP/TCP/HTTP signals
//   Printers    — answered IPP/JetDirect/WSD/SSDP/USB/HTTP signals
// PCs, routers, IoT, generic phones and UNKNOWN are never listed. An OUI
// vendor guess alone does NOT qualify. `?include=all` bypasses the whitelist
// for the diagnostics surface.

/** Live BLASTI beacons → manager cards (source 'live-beacon', status ONLINE). */
function liveBeaconDeviceCards() {
  let beacons = []
  try { beacons = lanAuthority.getLiveBlastiBeacons() || [] } catch { beacons = [] }
  return beacons.map((b) => ({
    id: 'beacon:' + b.ip,
    source: 'live-beacon',
    category: 'BLASTI',
    // 0.6.102 — STRICT result-filter categories (audit fix): the announcing
    // mode decides the card type. A phone beacon in kiosk mode must render
    // as KIOSK ("PHONE/TABLET WITH BLASTI APP IN KIOSK MODE"), NOT as a
    // generic phone — the old `blasti-phone → PHONE` first-match hid the
    // kiosk category entirely for phones/tablets running kiosk mode.
    type: String(b.mode || '').toUpperCase() === 'KIOSK'
      ? 'KIOSK'
      : b.service === 'blasti-phone' || String(b.mode || '').toUpperCase() === 'PHONE'
        ? 'PHONE'
        : 'APP',
    name: b.name || `BLASTI @ ${b.ip}`,
    ip: b.ip,
    port: b.httpPort || 0,
    status: 'ONLINE',
    lastSeen: b.lastSeenAt,
    firstSeen: b.firstSeenAt,
    connectionType: 'LAN',
    capabilities: ['UDP_BEACON', 'BLASTI_APP', 'LIVE'],
    appVersion: b.appVersion,
    platform: b.platform,
    deviceTypeShared: b.deviceType,
    fingerprint: b.uid || b.instanceId || undefined,
    blastiMode: b.mode || (b.service === 'blasti-phone' ? 'phone' : 'desktop'),
    blastiInfo: { instanceId: b.instanceId || undefined, fingerprint: b.uid || undefined, pairingStatus: b.status || undefined },
    confidence: 97,
    identitySource: 'self-announced',
    identitySourcePriority: 97,
    pairable: true,
  }))
}

function devicesResponse(category, status, includeAll) {
  let devices = [...scanDevices]
  if (category) devices = devices.filter((d) => String(d.category).toUpperCase() === String(category).toUpperCase())
  if (status) devices = devices.filter((d) => String(d.status).toUpperCase() === String(status).toUpperCase())
  // 0.6.99 — signal-based whitelist (routers AND generic PC/IoT/phone/unknown
  // noise filtered; TVs and printers must have answered a discovery signal).
  if (!includeAll) {
    devices = devices.filter((d) => {
      try { return scanner.isSignalBackedDevice(d) } catch { return false }
    })
  }
  // 0.6.124 — FINAL virtual-printer gate (response level): cached cards from
  // pre-0.6.123 scans, stale scan entries and any future leak are stripped
  // here so host-side spooler queues (OneNote / PDF / XPS / fax writers)
  // NEVER reach the manager's discovered list, regardless of how they got in.
  devices = devices.filter((d) => {
    try {
      return !(scanner.isVirtualPrinterName(d.name) || scanner.isVirtualPrinterName(d.cupsName)
        || scanner.isVirtualPrinterName(d.model) || scanner.isVirtualPrinterName(d.httpTitle))
    } catch { return true }
  })
  // 0.6.96 — merge LIVE beacon cards so ACTIVE BLASTI apps appear INSTANTLY
  // (before/without a scan). Scan cards at the same IP win (they are richer).
  // 0.6.101 — dedupe by FINGERPRINT too: a beacon card and a scan card for the
  // same physical device (same uid, transiently different IPs) must never
  // both render — "discovered apps double appeared in results".
  const seenIps = new Set(devices.map((d) => d.ip).filter(Boolean))
  const seenFingerprints = new Set(
    devices
      .map((d) => String(d.fingerprint || (d.blastiInfo && d.blastiInfo.fingerprint) || (d.blastiInfo && d.blastiInfo.instanceId) || '').toLowerCase())
      .filter(Boolean),
  )
  for (const card of liveBeaconDeviceCards()) {
    const cardFp = String(card.fingerprint || '').toLowerCase()
    if (card.ip && !seenIps.has(card.ip) && !(cardFp && seenFingerprints.has(cardFp))) {
      devices.push(card)
      seenIps.add(card.ip)
      if (cardFp) seenFingerprints.add(cardFp)
    }
  }
  return {
    devices,
    total: devices.length,
    source: 'embedded',
    scannedAt: scanState.scanId ? new Date().toISOString() : null,
  }
}

function scanStartResponse() {
  if (scanState.scanning) {
    return {
      status: 'already_scanning',
      scanId: scanState.scanId,
      totalIPs: scanState.totalIPs,
      subnets: scanState.subnets,
    }
  }
  const subnets = scanner.getLocalSubnets()
  runEmbeddedScan().catch(() => { /* scan logs its own errors */ })
  return {
    scanId: scanState.scanId,
    totalIPs: subnets.length * 254,
    subnets,
  }
}

function scanStopResponse() {
  if (!scanState.scanning && !(scanAbort && scanAbort.aborted) && scanState.phase === 'idle') {
    return { status: 'not_scanning' }
  }
  stopEmbeddedScan()
  return { status: 'stopped', scanId: scanState.scanId }
}

function scanStatusResponse() {
  return {
    ...scanState,
    devicesFound: scanDevices.length,
  }
}

function protocolsResponse() {
  return {
    protocols: scanner.getProtocolAvailability(),
    source: 'embedded',
  }
}

function diagnosticsResponse() {
  const cpus = os.cpus()
  const totalMem = os.totalmem()
  const freeMem = os.freemem()
  const mem = process.memoryUsage()
  return {
    timestamp: new Date().toISOString(),
    system: {
      hostname: os.hostname(),
      platform: os.platform(),
      arch: os.arch(),
      nodeVersion: process.version,
      uptime: process.uptime(),
      cpuCount: cpus.length,
      cpuModel: (cpus[0] && cpus[0].model) || 'unknown',
      totalMemoryMB: Math.round(totalMem / 1024 / 1024),
      freeMemoryMB: Math.round(freeMem / 1024 / 1024),
      memoryUsagePercent: Math.round((1 - freeMem / totalMem) * 100),
      networkInterfaces: scanner.getNetworkInterfacesDetailed().map((i) => ({ name: i.name, ip: i.ip, mac: i.mac })),
    },
    discovery: {
      mode: 'embedded',
      scanPorts: scanner.SCAN_PORTS,
      scannedSubnets: scanner.getLocalSubnets(),
      devicesFound: scanDevices.length,
      lastScanId: scanState.scanId,
      protocols: scanner.getProtocolAvailability(),
    },
    memoryUsage: {
      rss: mem.rss,
      heapUsed: mem.heapUsed,
      heapTotal: mem.heapTotal,
    },
    source: 'embedded',
  }
}

// ─── Raw ESC/POS network printing (0.6.78 connect protocol) ─────────────────
// Kiosk / counter ticket printing over the LAN without any OS driver:
// a raw TCP socket to the printer's JetDirect port (default 9100) carrying an
// ESC/POS receipt (header, big ticket number, service lines, optional QR,
// paper cut). Works for every ESC/POS thermal printer — Epson, Xprinter,
// GPrinter, Rongta, HP, Bixolon, … — as long as :9100 is reachable.

/** Build one ESC/POS receipt buffer. All inputs optional; sane defaults. */
function buildEscposTicket({ title, subtitle, ticketNumber, lines = [], qrData, footer, widthCols = 42 }) {
  const ESC = 0x1b
  const GS = 0x1d
  const chunks = []
  const push = (...bytes) => chunks.push(Buffer.from(bytes))
  const sanitizeEscposText = (s) => String(s == null ? '' : s).replace(/[\x00-\x1f\x7f]/g, ' ')
  const text = (s) => chunks.push(Buffer.from(sanitizeEscposText(s), 'latin1'))
  const textLine = (s) => { text(sanitizeEscposText(s).slice(0, widthCols)); push(0x0a) }
  const sep = () => textLine('-'.repeat(Math.max(16, Math.min(48, widthCols))))

  // init — reset styles
  push(ESC, 0x40)
  // codepage CP437-ish; keep latin1 (Arabic receipts should use the OS print path)
  // centered ON
  push(ESC, 0x61, 0x01)
  if (title) {
    // double height+width for the header
    push(GS, 0x21, 0x11)
    textLine(title)
    push(GS, 0x21, 0x00)
  }
  if (subtitle) textLine(subtitle)
  // normal style, center
  push(ESC, 0x61, 0x01)
  sep()
  if (ticketNumber) {
    // 4× tall for the ticket number
    push(GS, 0x21, 0x33)
    textLine(ticketNumber)
    push(GS, 0x21, 0x00)
  }
  sep()
  // left-aligned detail lines
  push(ESC, 0x61, 0x00)
  for (const line of lines) {
    if (line == null) continue
    if (typeof line === 'object' && line.bold) {
      push(ESC, 0x45, 0x01)
      textLine(line.text)
      push(ESC, 0x45, 0x00)
    } else {
      textLine(typeof line === 'string' ? line : line.text)
    }
  }
  // QR (standard ESC/POS GS ( k commands)
  if (qrData) {
    try {
      const data = Buffer.from(String(qrData), 'utf8')
      if (data.length > 0 && data.length < 1024) {
        push(ESC, 0x61, 0x01)
        // function 165: model
        push(GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00)
        // function 167: module size (6)
        push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x06)
        // function 169: error correction M
        push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31)
        // function 180: store data
        const pl = (data.length + 3) & 0xff
        const ph = ((data.length + 3) >> 8) & 0xff
        push(GS, 0x28, 0x6b, pl, ph, 0x31, 0x50, 0x30)
        chunks.push(data)
        // function 181: print
        push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30)
      }
    } catch { /* skip QR on any error */ }
  }
  push(ESC, 0x61, 0x01)
  if (footer) textLine(footer)
  // feed + partial cut
  push(0x0a, 0x0a, 0x0a)
  push(GS, 0x56, 0x42, 0x00)
  return Buffer.concat(chunks)
}

/**
 * Open a raw TCP socket to ip:port and write the payload.
 * Resolves {ok, bytesSent, latencyMs} or {ok:false, error}.
 */
function sendRawToPrinter(ip, port, payload, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const startedAt = Date.now()
    let settled = false
    const sock = new net.Socket()
    const finish = (result) => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch { /* already closed */ }
      resolve(result)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => {
      sock.write(payload, (err) => {
        if (err) finish({ ok: false, error: err.message })
        // give the printer a moment to accept the buffer, then close
        setTimeout(() => finish({ ok: true, bytesSent: payload.length, latencyMs: Date.now() - startedAt }), 250)
      })
    })
    sock.once('timeout', () => finish({ ok: false, error: 'timeout' }))
    sock.once('error', (err) => finish({ ok: false, error: err && err.message ? err.message : 'connect failed' }))
    try { sock.connect(port, ip) } catch (err) { finish({ ok: false, error: err && err.message }) }
  })
}

/**
 * Deep-identification probe behind POST /discovery/connect.
 * TCP-connects the device's ports, asks for the BLASTI /api/discover marker,
 * and returns a connection profile the UI can act on.
 */
async function buildConnectionProfile(ip, preferredPort) {
  // 0.6.122 — the sweep ladder is the PRESET probe list from the registry
  // (lib/lan-ports.js DISCOVERY_PROBE_PORTS): BLASTI nodes first, printers,
  // then generic infra — the sweep and the classifier agree by construction.
  const portsToTry = preferredPort ? [preferredPort] : DISCOVERY_PROBE_PORTS
  const openPorts = []
  for (const p of portsToTry.slice(0, 12)) {
    // eslint-disable-next-line no-await-in-loop — bounded sequential probes
    if (await scanner.tcpProbePort(ip, p, 900)) openPorts.push(p)
  }
  // BLASTI identity (kiosk vs desktop, version, role)
  let blasti = null
  const blastiPorts = [...new Set([preferredPort, ...BLASTI_API_PORTS].filter(Boolean))]
  for (const p of blastiPorts) {
    // eslint-disable-next-line no-await-in-loop — bounded (≤4) sequential probes
    const found = await scanner.blastiIdentifyProbe(ip, p, 1200)
    if (found) { blasti = { ...found, apiPort: p }; break }
  }
  // HTTP title on the first open non-BLASTI port (best-effort name hint)
  let httpTitle
  const httpPort = openPorts.find((p) => p === 80 || p === 8080 || p === 5000) || openPorts[0]
  if (httpPort && !blasti) {
    const probe = await scanner.httpProbe(ip, httpPort, { timeoutMs: 1200 })
    if (probe && probe.title) httpTitle = probe.title
  }
  const fp = scanner.fingerprintDevice({
    ip,
    port: preferredPort || openPorts[0] || 0,
    httpTitle,
    httpServer: blasti ? 'blasti-local' : undefined,
    tcpServices: openPorts.map((p) => {
      const entry = scanner.TCP_SWEEP_PORTS.find((t) => t.port === p)
      return entry ? entry.service : `port-${p}`
    }),
    blastiMode: blasti ? blasti.mode : undefined,
  })
  return {
    reachable: openPorts.length > 0 || !!blasti,
    latencyMs: null,
    openPorts,
    type: fp.type,
    name: blasti ? blasti.name : (fp.name && !fp.name.startsWith('Device @') ? fp.name : (httpTitle || fp.name)),
    manufacturer: undefined,
    confidence: fp.confidence,
    blasti,
    connection: {
      ip,
      port: preferredPort || openPorts[0] || 0,
      protocols: {
        rawPrint: openPorts.includes(BLASTI_LAN_PORTS.PRINTER_JETDIRECT),
        ipp: openPorts.includes(BLASTI_LAN_PORTS.CUPS_IPP),
        blastiApi: !!blasti,
        castSamsung: openPorts.includes(8001),
        castRoku: openPorts.includes(8060),
        smb: openPorts.includes(445),
        rdp: openPorts.includes(3389),
      },
    },
  }
}

// ─── Route registration ──────────────────────────────────────────────────────

module.exports = function registerAgencyDeviceRoutes(app, ctx) {
  const {
    authMiddleware, requireAgencyId, broadcast, diagLog, getDb,
    // 0.6.104 — kiosk public routes (local-first): the same queue-issuance
    // plumbing the staff walk-in route uses in index.js. All optional — the
    // defensive fallbacks in the route section keep the module working when
    // an older index.js does not pass them.
    withQueueWriteLock, withOutboxTransaction, logDeterministicOutcome,
    checkQueueIssuanceGates,
  } = ctx
  // 0.6.88 — DEVICE EVENT STREAM: every scan/pair/link/kiosk event below is
  // emitted through lib/device-event.js (local diag trail + cloud _devices
  // stream via the local /api/logs forward pipeline).
  deviceEvents.setDiagLogger(diagLog)

  // Optional-auth wrapper for GET /discovery/default-printer (cloud parity:
  // a kiosk may look up its agency's printer via ?agencyId= without a staff
  // session; a staff request without the query goes through full auth).
  const defaultPrinterAuth = async (c, next) => {
    const queryAgencyId = c.req.query('agencyId')
    if (queryAgencyId) {
      const db = typeof getDb === 'function' ? getDb() : null
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      // 0.8.00 SECURITY (P0): require a valid non-disabled device token bound to
      // the requested agency (or fall through to staff session auth).
      const bearer = (c.req.header('Authorization') || '').replace(/^Bearer\s+/i, '').trim()
      const rawTok = c.req.header('X-Device-Token') || bearer
      if (rawTok) {
        const dev = await db.agencyDevice.findFirst({
          where: { deviceToken: rawTok, status: { not: 'DISABLED' }, agencyId: queryAgencyId },
          select: { id: true, agencyId: true },
        }).catch(() => null)
        if (dev) {
          c.set('db', db)
          await next()
          return
        }
      }
      return authMiddleware(c, next)
    }
    return authMiddleware(c, next)
  }

  const broadcastSafe = (type, payload) => {
    try {
      if (typeof broadcast === 'function') broadcast(type, payload)
    } catch { /* realtime must never break a route */ }
  }

  // ─── 0.6.112 — transient-SQLite resilience for the pairing path ──────────
  // Field log 2026-11-23: pairing-request-by-identity 500'd within 19ms — the
  // pairing flow then never created the orphan row NOR fired the LAN offers,
  // and the manager fell back to the slow cloud relay (the store-split class
  // again: "pairing request does not reach the kiosk", "kiosk never shows as
  // paired"). SQLite under the busy Electron main process can reject a
  // statement instantly (SQLITE_BUSY / pool fetch timeout) — those failures
  // are transient, so the DB operations retry with a short backoff, and the
  // 500 responses carry a SAFE detail (message only — never the stack) so the
  // next log export diagnoses the true cause instead of a bare string.
  const TRANSIENT_DB_PATTERNS = [
    'SQLITE_BUSY',
    'database is locked',
    'database table is locked',
    'Timed out fetching connection',
    'Connection closed',
    'Cannot fetch data from server',
    'connection idle timeout',
  ]
  const isTransientDbError = (err) => {
    const msg = String((err && err.message) || '')
    return TRANSIENT_DB_PATTERNS.some((p) => msg.includes(p))
  }
  const withDbRetry = async (fn, retries = 2, gapMs = 250) => {
    let lastErr = null
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        return await fn()
      } catch (err) {
        lastErr = err
        if (attempt >= retries || !isTransientDbError(err)) throw err
        if (diagLog) diagLog('AGENCY-DEVICE transient DB error (retry ' + (attempt + 1) + '/' + retries + '): ' + (err && err.message))
        await new Promise((r) => setTimeout(r, gapMs))
      }
    }
    throw lastErr
  }
  const safeDbDetail = (err) => String((err && err.message) || 'unknown error').slice(0, 180)

  // ─── 0.6.104 — device-surface helpers (kiosk public routes) ──────────────

  // Device auth WITHOUT a staff session: resolves the Bearer token or the
  // X-Device-Token header to an AgencyDevice row (same mechanism printAuth
  // uses — the kiosk sends `Authorization: Bearer <deviceToken>`).
  const kioskDeviceAuth = async (db2, c) => {
    const header = c.req.header('authorization') || ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const token = bearer || (c.req.header('x-device-token') || '').trim()
    if (!token) return null
    try {
      // 0.8.10 SECURITY: revoked/disabled devices must never authenticate
      return await db2.agencyDevice.findFirst({ where: { deviceToken: token, status: { not: 'DISABLED' } } })
    } catch { return null }
  }

  // HMAC-signed QR import token — payload/sig format IDENTICAL to the cloud
  // route (apps/api/src/routes/agency-devices.ts) so a locally-issued ticket
  // scans against either backend. 30-minute expiry, base64url payload + hex sig.
  const generateKioskImportToken = (reservationId, agencyId2, customerId) => {
    const secret = process.env.NEXTAUTH_SECRET || 'blast1-qr-dev-key'
    const exp = Math.floor(Date.now() / 1000) + 30 * 60
    const payload = JSON.stringify({ reservationId, agencyId: agencyId2, customerId: customerId || 'Anonymous', exp })
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex')
    return Buffer.from(payload).toString('base64url') + '.' + sig
  }

  // Per-IP in-memory rate limiter (minimal local version of the cloud
  // KIOSK_RATE_LIMIT): max 30 requests per minute per IP, 429 beyond that.
  // Device-token-authenticated callers skip it (same dual-auth rule as the
  // cloud kiosk routes).
  const kioskRateHits = new Map()
  const KIOSK_RATE_LIMIT_MAX = 30
  const KIOSK_RATE_WINDOW_MS = 60_000
  const kioskRateLimitOk = (c) => {
    const ip = (c.req.header('x-forwarded-for') || '').split(',')[0].trim()
      || c.req.header('x-real-ip') || 'lan'
    const now = Date.now()
    const entry = kioskRateHits.get(ip) || { count: 0, windowStart: now }
    if (now - entry.windowStart > KIOSK_RATE_WINDOW_MS) {
      entry.count = 0
      entry.windowStart = now
    }
    entry.count += 1
    kioskRateHits.set(ip, entry)
    if (kioskRateHits.size > 500) kioskRateHits.clear()
    return entry.count <= KIOSK_RATE_LIMIT_MAX
  }

  // Compact local ETA (no 200-row historical scan — keep the kiosk join fast):
  // people ahead × average service time, floored at 5 min per person.
  const kioskSimpleEta = (waiting, avgMinutes) => {
    if (!waiting || waiting <= 0) return 0
    const avg = Number(avgMinutes) > 0 ? Math.round(Number(avgMinutes)) : 5
    return waiting * Math.max(1, avg)
  }

  // Branch display names for the kiosk join response (the device's own branch
  // first, then the agency's oldest active branch — cloud parity).
  const kioskBranchNames = async (db2, deviceRow, agencyId2) => {
    let branch = null
    try {
      if (deviceRow && deviceRow.branchId) {
        branch = await db2.branch.findUnique({
          where: { id: deviceRow.branchId },
          select: { name: true, nameAr: true, nameFr: true },
        })
      }
      if (!branch && agencyId2) {
        branch = await db2.branch.findFirst({
          where: { agencyId: agencyId2, isActive: true },
          select: { name: true, nameAr: true, nameFr: true },
          orderBy: { createdAt: 'asc' },
        })
      }
    } catch { /* branch tables optional on very old mirrors */ }
    return {
      branchName: branch ? branch.name : null,
      branchNameAr: branch ? branch.nameAr : null,
      branchNameFr: branch ? branch.nameFr : null,
    }
  }

  // ═══ Discovery (embedded scanner) — registered BEFORE /:id routes ════════

  app.get('/api/agency-devices/discovery/health', authMiddleware, (c) => {
    return c.json(healthResponse())
  })

  app.get('/api/agency-devices/discovery/devices', authMiddleware, (c) => {
    const category = c.req.query('category')
    const status = c.req.query('status')
    const includeAll = c.req.query('include') === 'all'
    return c.json(devicesResponse(category, status, includeAll))
  })

  app.post('/api/agency-devices/discovery/scan/start', authMiddleware, (c) => {
    return c.json(scanStartResponse())
  })

  app.post('/api/agency-devices/discovery/scan/stop', authMiddleware, (c) => {
    return c.json(scanStopResponse())
  })

  app.get('/api/agency-devices/discovery/scan/status', authMiddleware, (c) => {
    return c.json(scanStatusResponse())
  })

  app.get('/api/agency-devices/discovery/protocols', authMiddleware, (c) => {
    return c.json(protocolsResponse())
  })

  app.get('/api/agency-devices/discovery/diagnostics', authMiddleware, (c) => {
    return c.json(diagnosticsResponse())
  })

  // ═══ 0.6.113 — CONNECTION MODE (Device Manager "Local only / Cloud" switch)
  // 'local' → strict LAN/Wi-Fi device-to-device: the cloud is NEVER part of
  //           the discovery/connection/pairing protocol and cannot interrupt
  //           it (no merges, no relays, no reconciles).
  // 'cloud' → LAN first, cloud relay/merge paths allowed (historic default).
  app.get('/api/agency-devices/connection-mode', authMiddleware, async (c) => {
    const db = c.get('db')
    try {
      const mode = await connectionMode.getConnectionMode(db)
      return c.json({ success: true, mode, cloudAllowed: mode !== 'local' })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE connection-mode GET error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load connection mode' }, 500)
    }
  })

  app.put('/api/agency-devices/connection-mode', authMiddleware, async (c) => {
    const db = c.get('db')
    try {
      const body = await c.req.json().catch(() => ({}))
      const mode = body && (body.mode === 'local' || body.mode === 'cloud') ? body.mode : null
      if (!mode) {
        return c.json({ success: false, error: "mode must be 'local' or 'cloud'" }, 400)
      }
      const saved = await connectionMode.setConnectionMode(db, mode)
      // 0.6.113 — device event trail: the protocol switch is an operator action.
      try {
        const user = c.get('user')
        deviceEvents.deviceEvent(
          saved === 'local' ? 'connection_mode_local' : 'connection_mode_cloud',
          saved === 'local'
            ? 'Device connection mode set to LOCAL ONLY (LAN/Wi-Fi) — the cloud is excluded from discovery & pairing'
            : 'Device connection mode set to CLOUD ALLOWED — cloud relay/merge paths re-enabled',
          { by: (user && (user.fullName || user.username)) || undefined },
        )
      } catch { /* event trail must never break the route */ }
      if (diagLog) diagLog('AGENCY-DEVICE connection-mode set to ' + saved)
      return c.json({ success: true, mode: saved, cloudAllowed: saved !== 'local' })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE connection-mode PUT error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to save connection mode' }, 500)
    }
  })

  // ═══ 0.6.96 — pair-by-identity + probe + cast snapshot ═══════════════════

  // POST /discovery/probe — TCP reachability probe (CLOUD PARITY: this route
  // existed only on the cloud API, so the manager's printer "Test" button 404'd
  // inside Electron forever). Body { ip, port?, timeoutMs? }.
  app.post('/api/agency-devices/discovery/probe', authMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const ip = str(body.ip, 50)
    if (!ip) return c.json({ success: false, error: 'ip: required string' }, 400)
    // 0.6.103 — a locally-attached USB printer has NO JetDirect listener on
    // 127.0.0.1:9100, so the old TCP probe always failed ("الطابعة لا تستجيب").
    // For loopback targets the honest reachability check is the OS printer
    // list: the card is reachable when the named/any local printer exists.
    if (ip === '127.0.0.1' || ip === 'localhost' || ip === '::1') {
      try {
        const peripherals = typeof scanner.getLocalPeripheralsCached === 'function' ? scanner.getLocalPeripheralsCached() : []
        const wanted = typeof body.cupsName === 'string' ? body.cupsName : ''
        const match = wanted
          ? peripherals.find((p) => p && (p.cupsName === wanted || p.name === wanted))
          : (peripherals.find((p) => p && p.cupsName) || peripherals[0] || null)
        if (match) {
          return c.json({ success: true, reachable: true, latencyMs: 1, ip, via: 'os-printer', printer: match.name || match.cupsName || null })
        }
        return c.json({ success: true, reachable: false, latencyMs: null, ip, error: 'No OS printer found on this machine' })
      } catch (err) {
        return c.json({ success: true, reachable: false, latencyMs: null, ip, error: (err && err.message) || 'OS printer enumeration failed' })
      }
    }
    const port = optInt(body.port, 1, 65535) || BLASTI_LAN_PORTS.PRINTER_JETDIRECT
    const timeoutMs = Math.min(Math.max(Number(body.timeoutMs || body.timeout || 3000), 300), 8000)
    const startedAt = Date.now()
    const reachable = await scanner.tcpProbePort(ip, port, timeoutMs)
    return c.json({ success: true, reachable, latencyMs: reachable ? Date.now() - startedAt : null, ip, port })
  })

  // GET /discovery/cast/snapshot.jpg — the TV-board snapshot pushed to DLNA /
  // Chromecast / Roku renderers. PUBLIC on purpose: the TV cannot authenticate,
  // and the payload is just the last captured board image (LAN-only surface,
  // no tokens, no secrets). main.js registers the real capture provider.
  app.get('/api/agency-devices/discovery/cast/snapshot.jpg', async (c) => {
    const buf = await castService.getLastSnapshot()
    if (!buf) return c.json({ success: false, error: 'No board snapshot captured yet' }, 404)
    return c.body(new Uint8Array(buf), 200, {
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    })
  })

  // POST /discovery/pairing-request-by-identity — "Request pairing" button on
  // the SCAN RESULTS (user requirement 0.6.96): a discovered BLASTI card
  // (phone in pairing standby, kiosk shell, desktop app) carries its
  // self-announced fingerprint; the manager pairs it directly WITHOUT waiting
  // for the /unpaired strip (which only lists devices that already managed a
  // discover-register round-trip).
  //   fingerprint found + already ours  → auto-connect (mark ONLINE)
  //   fingerprint found + orphan        → PAIRING_REQUEST command
  //   fingerprint unknown               → create the orphan, then request
  app.post('/api/agency-devices/discovery/pairing-request-by-identity', authMiddleware, async (c) => {
    const db = c.get('db')
    const user = c.get('user')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    // 0.6.112 — an absent DB must answer 503 (retryable) instead of crashing
    // into the 500 catch below.
    if (!db) return c.json({ success: false, error: 'Local database not ready', code: 'DB_NOT_READY' }, 503)
    try {
      const body = await c.req.json().catch(() => ({}))
      const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.slice(0, 200) : ''
      const ip = optStr(body.ip, 50) || null
      const port = optInt(body.port, 1, 65535) || null
      const rawName = typeof body.name === 'string' ? body.name.slice(0, 100) : ''
      const rawType = String(body.deviceType || body.blastiMode || '').toUpperCase()
      // 0.6.102 — audit fix: a PHONE card pairs into a PHONE row. The old
      // mapping collapsed every non-TV/KIOSK/PRINTER type into APP, so a
      // paired phone rendered as "BLASTI App" (desktop) in the registry and
      // the device tree — wrong role for the shared-queue purpose.
      const deviceType = rawType === 'TV' ? 'TV'
        : rawType === 'KIOSK' ? 'KIOSK'
          : rawType === 'PRINTER' ? 'PRINTER'
            : rawType === 'PHONE' ? 'PHONE'
              : 'APP'
      if (!fingerprint && !ip) {
        return c.json({ success: false, error: 'fingerprint or ip required' }, 400)
      }

      let device = fingerprint
        ? await withDbRetry(() => db.agencyDevice.findFirst({ where: { deviceFingerprint: fingerprint } }))
        : null
      if (!device && ip && fingerprint) {
        device = await withDbRetry(() => db.agencyDevice.findFirst({ where: { ipAddress: ip, status: 'PAIRING' } }))
      }
      // 0.6.119 — the manager is explicitly pairing this fingerprint, which is
      // consent: lift any deleted-device blocklist so the row can be created.
      if (fingerprint) deviceTombstones.clearDeviceTombstone(fingerprint)

      if (device && device.agencyId && device.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Device is already paired with another agency' }, 409)
      }

      let created = false
      if (!device) {
        device = await withDbRetry(() => db.agencyDevice.create({
          data: {
            agencyId: null,
            name: rawName || 'BLASTI Device',
            type: deviceType,
            status: 'PAIRING',
            connectionType: 'LAN',
            // 0.6.100 — the manager MINTS the device token: the device adopts
            // it on accept, so both stores share ONE canonical token (this is
            // what later authorizes USB print forwards to the host PC).
            deviceToken: crypto.randomBytes(32).toString('hex'),
            ipAddress: ip,
            port,
            deviceFingerprint: fingerprint || null,
            lastHeartbeatAt: new Date(),
            statusChangedAt: new Date(),
          },
        }))
        created = true
      }

      if (device.agencyId === agencyId) {
        // Already ours → auto-connect (it was detected on the LAN again).
        const now = new Date()
        const wasOffline = device.status !== 'ONLINE'
        const updated = await withDbRetry(() => db.agencyDevice.update({
          where: { id: device.id },
          data: {
            status: 'ONLINE',
            statusChangedAt: now,
            connectedAt: device.connectedAt || now,
            lastHeartbeatAt: now,
            ...(ip && device.ipAddress !== ip ? { ipAddress: ip } : {}),
            ...(port && device.port !== port ? { port } : {}),
          },
          select: DEVICE_SELECT_FIELDS,
        }))
        broadcastSafe('agency-device:connected', { agencyId, deviceId: device.id, deviceName: device.name })
        broadcastSafe('device:online', { agencyId, deviceId: device.id })
        deviceEvents.deviceEvent('connect_success', `Auto-connected detected device: ${device.name || device.id}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyId, status: 'ONLINE' })
        return c.json({ success: true, autoConnected: true, wasOffline, device: updated })
      }

      // Orphan (existing or just created) → refresh presence + pairing request.
      const now = new Date()
      await withDbRetry(() => db.agencyDevice.update({
        where: { id: device.id },
        data: { status: 'PAIRING', lastHeartbeatAt: now, ...(ip ? { ipAddress: ip } : {}), ...(port ? { port } : {}) },
      }))
      const agency = await withDbRetry(() => db.agency.findUnique({
        where: { id: agencyId },
        select: { id: true, name: true, nameAr: true, nameFr: true, customCode: true },
      }))
      if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)
      // 0.7.16 SECURITY (audit F-1, cloud D1 parity): the socket/poll payload
      // carries a single-use adoptionNonce instead of the raw device token.
      // The waiting device redeems it via POST /public/adopt-pairing-token
      // (fingerprint-proof + single-use) — a LAN eavesdropper that joins the
      // PUBLIC pairing-wait room (fingerprint is beaconed) can no longer
      // harvest the device's live credential from the broadcast.
      const adoptionNonce = require('crypto').randomBytes(16).toString('hex')
      const command = await withDbRetry(() => db.deviceCommand.create({
        data: {
          deviceId: device.id,
          type: 'PAIRING_REQUEST',
          payload: JSON.stringify({
            agencyId: agency.id,
            agencyName: agency.name,
            agencyNameAr: agency.nameAr,
            agencyNameFr: agency.nameFr,
            customCode: agency.customCode || undefined,
            sentBy: user.id,
            sentByName: user.fullName || user.username,
            adoptionNonce,
          }),
          status: 'PENDING',
          ttl: 600,
        },
      }))
      broadcastSafe('agency-device:pairing-request', {
        agencyId: agency.id,
        deviceId: device.id,
        deviceName: device.name,
        commandId: command.id,
        agencyName: agency.name,
      })
      // 0.6.101 — INSTANT delivery: push the request into the waiting device's
      // pre-pairing socket room (keyed by device id + fingerprint). The 5s
      // poll stays as the fallback, but the socket push removes the whole
      // "pairing request never reached the kiosk" class of delays.
      broadcastSafe('pairing-request', {
        id: command.id,
        agencyId: agency.id,
        agencyName: agency.name,
        agencyNameAr: agency.nameAr,
        agencyNameFr: agency.nameFr,
        sentByName: user.fullName || user.username,
        deviceId: device.id,
        fingerprint: device.deviceFingerprint || fingerprint || undefined,
        // 0.7.16 (F-1): the device already holds its own discovery token —
        // the broadcast delivers the nonce instead of the raw credential.
        adoptionNonce,
        sentAt: command.createdAt,
      })

      deviceEvents.deviceEvent('pairing_requested', `Pairing request (scan-result) sent to ${device.name} by ${user.fullName || user.username}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type || deviceType, agencyId: agency.id, sessionId: command.id })

      // ── 0.6.99 → 0.6.106 — CROSS-STORE DELIVERY, NOW FULLY PARALLEL ──────
      // The command above lives in THIS store. The waiting device may poll a
      // DIFFERENT store (a kiosk shell polls its own local API; a tablet that
      // missed the LAN sweep polls the cloud) — then the request never
      // arrives ("pairing request is not reaching to the kiosk device").
      // THREE delivery channels now race IN PARALLEL (the 0.6.105- code ran
      // them SEQUENTIALLY: a 2.5s LAN-offer stall before the cloud relay
      // even started — measured up to ~8.5s per manager click):
      //   (1) UDP DIRECT (0.6.106, NEW) — unicast the offer to the device's
      //       own pairing listener (:3082, lives in the Android plugin while
      //       its beacon runs). True device-to-device over Wi-Fi/LAN, ACKed,
      //       NO cloud round-trip — this is the channel that kills the
      //       "pairing is extremely slow" class for phones/tablets.
      //   (2) LAN HTTP DIRECT — for targets that run a BLASTI local API
      //       (another PC): POST the offer straight to it.
      //   (3) CLOUD RELAY — land the command in the cloud store the device
      //       polls; the fallback for AP-isolated networks.
      const managerIp = typeof ctx.getLanIp === 'function' ? ctx.getLanIp() : null
      const managerPort = (typeof ctx.getHttpPort === 'function' && ctx.getHttpPort()) || 3080
      const offerPayload = {
        fingerprint: device.deviceFingerprint || fingerprint || undefined,
        deviceName: device.name || undefined,
        // 0.8.10 SECURITY: never transmit plaintext deviceToken over UDP :3082
        // or LAN HTTP offers — use single-use adoptionNonce instead.
        deviceType: deviceType === 'APP' ? 'desktop' : deviceType.toLowerCase(),
        adoptionNonce,
        managerIp: managerIp || undefined,
        // 0.6.106 — the port rides with the address so the device can accept
        // DIRECTLY against this desktop over the LAN (accept-pairing).
        managerPort,
        commandId: command.id,
        agencyId: agency.id,
        agencyName: agency.name,
        agencyNameAr: agency.nameAr || undefined,
        agencyNameFr: agency.nameFr || undefined,
        customCode: agency.customCode || undefined,
        sentByName: user.fullName || user.username,
        sentAt: command.createdAt,
      }
      const udpTask = ip
        ? sendPairingOfferUdp(ip, offerPayload).catch(() => false)
        : Promise.resolve(false)
      // 0.6.117 — port-fallback sweep: a scan card's port can be stale (the
      // scanner fingerprints unrelated web services on a PC; the beacon may
      // not carry an HTTP port at all). Try the discovered port FIRST, then
      // always fall back to 3080 — the BLASTI local API port — so the offer
      // reaches the target even when the recorded port is wrong.
      const lanTask = ip
        ? (async () => {
            const portsL = [...new Set([Number(port) > 0 ? Number(port) : 3080, 3080])]
            for (const p of portsL) {
              try {
                const offerCtl = new AbortController()
                const offerTimer = setTimeout(() => offerCtl.abort(), 1500)
                const offerRes = await fetch(`http://${ip}:${p}/api/agency-devices/public/pairing-offer`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(offerPayload),
                  signal: offerCtl.signal,
                })
                clearTimeout(offerTimer)
                const offerData = await offerRes.json().catch(() => null)
                // 0.6.110 — ALREADY-PAIRED RECONCILE: the target reports it is
                // bound to THIS agency → our orphan row missed its accept
                // callback at some point (manager rebooting at accept time).
                // Settle it right here so the pair becomes visible without any
                // re-pairing round-trip — fully offline, device-to-device.
                if (offerData && offerData.alreadyPaired && offerData.pairing
                    && String((offerData.pairing.agencyId || '')) === String(agency.id)) {
                  try {
                    const nowP = new Date()
                    await db.agencyDevice.update({
                      where: { id: device.id },
                      data: {
                        agencyId: agency.id,
                        status: 'ONLINE',
                        statusChangedAt: nowP,
                        connectedAt: device.createdAt || nowP,
                        lastHeartbeatAt: nowP,
                      },
                    })
                    broadcastSafe('agency-device:connected', { agencyId: agency.id, deviceId: device.id, deviceName: device.name, deviceType: device.type, reconciled: true, via: 'already-paired-offer-response' })
                    deviceEvents.deviceEvent('pairing_reconciled', 'Already-paired target reconciled from the pairing-offer response: ' + (device.name || device.id), { deviceId: device.id, deviceName: device.name, deviceType: device.type, status: 'ONLINE' })
                    return 'reconciled'
                  } catch { /* fall through to the plain result */ }
                }
                if (offerData && offerData.success) return true
                // Understood answer on this port but no success — try the 3080
                // fallback before giving up (stale-port case).
              } catch { /* next port */ }
            }
            return false
          })()
        : Promise.resolve(false)
      // 0.6.101 → 0.6.107 — STRICT DEVICE-TO-DEVICE DELIVERY. The user
      // mandate: "PAIRING AND CONNECTION AND ALL RELATED OPERATION SHOULD BE
      // ABLE TO WORK FINE IN OFFLINE MODE, IN FACT KIOSK, PRINTER SHOULD ONLY
      // WORK DEVICE TO DEVICE AND NEVER GO THROUGH CLOUD CAUSE THEY OPERATE
      // LOCALLY ONLY".
      //   - Device with a discovered LAN address (ip) → UDP + LAN HTTP ONLY.
      //     The cloud relay is NEVER fired for it, even as a racer: a cloud
      //     landing would put the request in a DIFFERENT store than the one
      //     this manager watches (the historic store-split bug class) and
      //     makes pairing depend on internet reachability it must not have.
      //   - Device with NO LAN address (genuinely remote / cloud-only
      //     registration) → cloud relay is the only possible channel.
      const token = typeof ctx.getSessionToken === 'function' ? ctx.getSessionToken() : null
      // 0.6.113 — LOCAL-ONLY mode: the cloud relay is NEVER fired, even for a
      // device with no discovered LAN address. The operator pairs it over the
      // LAN (or flips the mode back to cloud) — the cloud cannot interrupt.
      const cloudAllowedIdentity = await connectionMode.isCloudAllowed(db).catch(() => true)
      const cloudTask = (!ip && cloudAllowedIdentity && token && typeof ctx.cloudFetch === 'function')
        ? (async () => {
            try {
              const cloudRes = await ctx.cloudFetch('/api/agency-devices/discovery/pairing-request-by-identity', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                body: JSON.stringify({
                  fingerprint: fingerprint || undefined,
                  name: rawName || device.name || undefined,
                  ip: ip || undefined,
                  port: port || undefined,
                  deviceType: deviceType,
                }),
              }, { timeoutMs: 5000, attempts: 1 })
              const cloudData = await cloudRes.json().catch(() => null)
              return !!(cloudData && cloudData.success)
            } catch (relayErr) {
              if (diagLog) diagLog('AGENCY-DEVICE pairing cloud relay skipped: ' + (relayErr && relayErr.message))
              return false
            }
          })()
        : Promise.resolve(false)
      const [udpOffer, lanOffer, cloudRelay] = await Promise.all([udpTask, lanTask, cloudTask])
      const delivery = { udpOffer, lanOffer, cloudRelay, needsApproval: true }
      if (udpOffer) {
        deviceEvents.deviceEvent('pairing_delivered_lan', `Pairing offer delivered DEVICE-TO-DEVICE over the LAN (UDP ack) to ${device.name} @ ${ip}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type || deviceType, status: 'DELIVERED' })
      }

      return c.json({
        success: true,
        created,
        deviceId: device.id,
        commandId: command.id,
        delivery,
        message: `Pairing request sent to ${device.name}`,
      })
    } catch (err) {
      // 0.6.112 — the 500 now carries a SAFE detail (message + Prisma code) so
      // the manager toast and the log vault show the true cause instead of a
      // bare string that could be anything from SQLITE_BUSY to a schema gap.
      if (diagLog) diagLog('AGENCY-DEVICE pairing-by-identity error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to send pairing request', detail: safeDbDetail(err), code: (err && err.code) || undefined }, 500)
    }
  })

  // ═══ Connect protocol (0.6.78) ═══════════════════════════════════════════
  // Deep-identify one discovered device and return its connection profile —
  // the ports that are actually open, whether it is a BLASTI instance (and in
  // which mode), and which cast/print protocols the UI can offer. Also marks
  // the device as verified in the persistent discovery cache.

  app.post('/api/agency-devices/discovery/connect', authMiddleware, async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const ip = str(body.ip, 50)
    if (!ip) return c.json({ success: false, error: 'ip: required string' }, 400)
    const port = optInt(body.port, 1, 65535)
    const startedAt = Date.now()
    try {
      const profile = await buildConnectionProfile(ip, port)
      profile.latencyMs = Date.now() - startedAt
      // Mark verified in the in-memory list + refresh the cache entry
      const entry = scanDevices.find((d) => d.ip === ip)
      if (entry) {
        entry.status = 'ONLINE'
        entry.lastSeen = Date.now()
        entry.cached = false
        entry.verifiedAt = Date.now()
        if (profile.type && entry.type !== profile.type) entry.type = profile.type
        if (profile.blasti) {
          entry.blastiMode = profile.blasti.mode
          entry.appVersion = profile.blasti.version || entry.appVersion
          entry.blastiInfo = { ...(entry.blastiInfo || {}), instanceId: profile.blasti.instanceId, master: profile.blasti.master, role: profile.blasti.role }
        }
        scheduleDiscoveryCacheSave()
      }
      // 0.6.88 — device event stream: deep-identify probe outcome.
      deviceEvents.deviceEvent(
        profile.reachable ? 'connect_success' : 'connect_failed',
        `Connection probe ${ip}:${port || 0} — ${profile.reachable ? `reachable as ${profile.type || 'unknown'}` : 'unreachable'}`,
        { deviceType: profile.type, status: profile.reachable ? 'ONLINE' : 'OFFLINE', latencyMs: profile.latencyMs, ip, port: port || undefined },
        profile.reachable ? 'info' : 'warn',
      )
      return c.json({ success: true, verified: profile.reachable, profile })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE connect error: ' + (err && err.message))
      // 0.6.88 — device event stream: probe crashed.
      deviceEvents.deviceEvent('connect_failed', `Connection probe ${ip} failed: ${err && err.message ? String(err.message).slice(0, 150) : 'unknown error'}`, { ip, port: port || undefined }, 'error')
      return c.json({ success: false, error: 'Connect probe failed' }, 500)
    }
  })

  // Raw ESC/POS ticket print — accepts EITHER a staff session (manager "print
  // test page") OR a kiosk deviceToken in the X-Device-Token header, so a
  // kiosk can print its tickets on the agency's LAN printer without any OS
  // driver. The printer target: explicit ip:port, else the kiosk's own default
  // printer (printerConfig.defaultPrinterDeviceId — 0.6.104), else the
  // agency's saved default printer.
  const printAuth = async (c, next) => {
    // 0.6.124 — accept the kiosk device token from EITHER header convention:
    // `X-Device-Token` (the direct LAN print fetch) OR `Authorization: Bearer
    // <deviceToken>` (the api-client failover path reuses the kiosk's bearer
    // form — the field log showed the LAN print leg dying with bare
    // AUTH_NO_TOKEN although the kiosk DID hold a token, because only one
    // header shape was read). The resolved reason is stashed on the context
    // so the 401 below can say WHY instead of a blind printer-name error.
    const header = c.req.header('authorization') || ''
    const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : ''
    const deviceToken = bearer || (c.req.header('x-device-token') || '').trim()
    if (deviceToken && typeof getDb === 'function') {
      try {
        const db = getDb()
        // 0.7.00 (audit D3): DISABLED devices can no longer authenticate the
        // print path (parity with the cloud printAuth fix).
        // 0.7.16 (audit P0-2): ORPHAN rows (agencyId null — what discover-
        // register mints for ANY unauthenticated LAN caller) can no longer
        // print either. A valid print caller is a PAIRED device row.
        const device = await db.agencyDevice.findFirst({ where: { deviceToken, status: { not: 'DISABLED' }, agencyId: { not: null } } })
        if (device) {
          c.set('db', db)
          c.set('printDevice', device)
          await next()
          return
        }
        c.set('printAuthReason', 'DEVICE_TOKEN_UNKNOWN')
      } catch { /* fall through to staff auth */ }
    } else {
      c.set('printAuthReason', 'NO_DEVICE_TOKEN')
    }
    // 0.6.124 — when staff auth ALSO rejects, answer with a print-specific,
    // actionable 401 (the field fault: the kiosk surfaced the bare printer
    // name / AUTH_NO_TOKEN and nobody could tell WHY the job was refused).
    const staffRes = await authMiddleware(c, next)
    if (staffRes && staffRes.status === 401) {
      const reason = c.get('printAuthReason') || 'NO_DEVICE_TOKEN'
      const hint = reason === 'DEVICE_TOKEN_UNKNOWN'
        ? 'the device token does not match any registered device on this branch PC — re-pair the kiosk (Device Manager → Pair) and try again'
        : 'no device token was sent — pair this kiosk with the branch desktop so print jobs can be authenticated'
      return c.json({ success: false, error: `Print rejected — ${hint}`, code: reason }, 401)
    }
    return staffRes
  }

  // 0.6.104 — KIOSK DEFAULT PRINTER RESOLUTION. The device manager UI (Task
  // 1-d) writes the kiosk's chosen printer into its printerConfig JSON as
  // `defaultPrinterDeviceId`. This helper loads that PRINTER AgencyDevice row
  // and classifies it the same way the print route already supports:
  //   { mode: 'host-forward', hostIp, hostPort, cupsName, printerRow }
  //       — USB printer attached to a HOST branch PC (attachment USB + hostIp)
  //   { mode: 'os-print', cupsName, printerRow }
  //       — locally-attached on THIS machine (USB without host, loopback ip)
  //   { mode: 'raw', ip, port, cupsName, printerRow }
  //       — network printer with a real JetDirect target
  // Returns null when the kiosk has no usable default (the caller then falls
  // back to the agency DefaultPrinter, which stays the LAST resort).
  const resolveKioskDefaultPrinter = async (db2, kioskDeviceRow) => {
    if (!kioskDeviceRow || kioskDeviceRow.type !== 'KIOSK') return null
    const cfg = typeof kioskDeviceRow.printerConfig === 'string'
      ? parseJSON(kioskDeviceRow.printerConfig)
      : (kioskDeviceRow.printerConfig || {})
    const wantedId = cfg && typeof cfg.defaultPrinterDeviceId === 'string' ? cfg.defaultPrinterDeviceId : ''
    if (!wantedId) return null
    let printerRow = null
    try {
      printerRow = await db2.agencyDevice.findUnique({ where: { id: wantedId } })
    } catch { return null }
    if (!printerRow || printerRow.type !== 'PRINTER') return null
    const pCfg = typeof printerRow.printerConfig === 'string'
      ? parseJSON(printerRow.printerConfig)
      : (printerRow.printerConfig || {})
    // 1. USB printer physically attached to a HOST branch PC → forward there.
    if (pCfg && pCfg.attachment === 'USB' && pCfg.hostIp) {
      return {
        printerRow,
        mode: 'host-forward',
        hostIp: pCfg.hostIp,
        hostPort: Number(pCfg.hostPort) > 0 ? Number(pCfg.hostPort) : BLASTI_LAN_PORTS.HTTP_API,
        cupsName: pCfg.cupsName || pCfg.osPrinterName || printerRow.name || null,
      }
    }
    const rowIp = printerRow.ipAddress || pCfg.ip || null
    const rowPort = Number(printerRow.port) > 0 ? Number(printerRow.port)
      : (Number(pCfg.port) > 0 ? Number(pCfg.port) : BLASTI_LAN_PORTS.PRINTER_JETDIRECT)
    // 2. Locally-attached on THIS machine (USB without a host, loopback ip).
    const isLoopbackRow = rowIp === '127.0.0.1' || rowIp === 'localhost' || rowIp === '::1'
    if (isLoopbackRow || (printerRow.connectionType === 'USB' && !(pCfg && pCfg.hostIp))) {
      return {
        printerRow,
        mode: 'os-print',
        cupsName: pCfg.cupsName || pCfg.osPrinterName || printerRow.name || null,
      }
    }
    // 3. Network printer → raw JetDirect target.
    if (rowIp) {
      return { printerRow, mode: 'raw', ip: rowIp, port: rowPort, cupsName: pCfg.cupsName || printerRow.name || null }
    }
    return null
  }

  app.post('/api/agency-devices/discovery/print', printAuth, async (c) => {
    const body = await c.req.json().catch(() => ({}))
    const db = c.get('db')
    const kioskDevice = c.get('printDevice')
    let ip = optStr(body.ip, 50)
    let port = optInt(body.port, 1, 65535)

    // 0.6.100 — registered USB-attached printer (cascade peripherals): the
    // printer is physically plugged into a HOST branch PC — the raw TCP path
    // below cannot reach it. Resolve the AgencyDevice row and forward the job
    // to the host's local API, authenticated with the host's adopted token.
    const printerDeviceId = typeof body.printerDeviceId === 'string' ? body.printerDeviceId : ''
    if (printerDeviceId) {
      try {
        const printerRow = await db.agencyDevice.findFirst({
          where: kioskDevice && kioskDevice.agencyId
            ? { id: printerDeviceId, agencyId: kioskDevice.agencyId }
            : { id: printerDeviceId },
        })
        const cfg = printerRow && typeof printerRow.printerConfig === 'string'
          ? JSON.parse(printerRow.printerConfig || '{}')
          : (printerRow && printerRow.printerConfig) || {}
        if (printerRow && printerRow.type === 'PRINTER' && cfg && cfg.attachment === 'USB' && cfg.hostIp) {
          const hostPort = Number(cfg.hostPort) > 0 ? Number(cfg.hostPort) : BLASTI_LAN_PORTS.HTTP_API
          const hostToken = printerRow.deviceToken || ''
          if (!hostToken) {
            return c.json({ success: false, error: 'HOST_NOT_PAIRED — pair the host PC first so print jobs can be authenticated' }, 409)
          }
          // 0.6.118 — the dedicated SENDER service delivers the job: the
          // master/host PC's print-relay listener (:3083) first, then the
          // compat route (:3080), two bounded rounds, real print outcome back.
          const fwd = await printRelaySender.submitPrintJob({
            hostIp: cfg.hostIp,
            hostPort,
            token: hostToken,
            ticket: body.ticket || undefined,
            escposBase64: body.escposBase64 || undefined,
            printerName: cfg.cupsName || cfg.osPrinterName || printerRow.name || undefined,
            cupsName: cfg.cupsName || undefined,
            source: 'usb-forward',
            timeoutMs: 6000,
            log: (m) => diagLog && diagLog('PRINT-RELAY sender: ' + m),
          })
          if (fwd.ok) {
            try { deviceEvents.deviceEvent('print_job_done', `USB print job forwarded to host ${fwd.host} for ${printerRow.name}`, { deviceType: 'PRINTER', status: 'OK', sessionId: printerDeviceId, source: 'usb-forward' }) } catch { /* log only */ }
            return c.json({ success: true, via: 'host-forward', host: fwd.host })
          }
          return c.json({ success: false, error: fwd.error || 'Host print failed', host: fwd.host }, 502)
        }
      } catch (fwdErr) {
        if (diagLog) diagLog('AGENCY-DEVICE print usb-forward error: ' + (fwdErr && fwdErr.message))
      }
    }

    // No explicit target → the agency's saved default printer
    let defaultPrinterRow = null

    // 0.6.104 — KIOSK DEFAULT PRINTER: when the authenticated caller is a
    // KIOSK and the body carries no explicit target (no ip, no
    // printerDeviceId), resolve the printer row pinned in the kiosk's own
    // printerConfig (`defaultPrinterDeviceId` — Task 1-d convention). This
    // runs BEFORE the agency DefaultPrinter fallback below, which remains the
    // last resort. The existing USB host-forward, os-print and raw-TCP paths
    // are untouched:
    //   host-forward → handled right here (same contract as the 0.6.100 branch)
    //   os-print     → pre-fills defaultPrinterRow + loopback ip so the
    //                  EXISTING isLoopbackTarget path below performs the print
    //   raw          → pre-fills ip/port for the EXISTING raw TCP path
    if (!ip && !printerDeviceId && kioskDevice && kioskDevice.type === 'KIOSK') {
      let kioskDefault = null
      try {
        kioskDefault = await resolveKioskDefaultPrinter(db, kioskDevice)
      } catch (kdErr) {
        if (diagLog) diagLog('AGENCY-DEVICE print kiosk-default resolve error: ' + (kdErr && kdErr.message))
      }
      if (kioskDefault && kioskDefault.mode === 'host-forward') {
        const hostToken = kioskDefault.printerRow.deviceToken || ''
        if (!hostToken) {
          return c.json({ success: false, error: 'HOST_NOT_PAIRED — pair the host PC first so print jobs can be authenticated' }, 409)
        }
        // 0.6.118 — the dedicated SENDER service (ports :3083 dedicated →
        // :3080 compat, two bounded rounds) replaces the single inline fetch.
        const fwd = await printRelaySender.submitPrintJob({
          hostIp: kioskDefault.hostIp,
          token: hostToken,
          ticket: body.ticket || undefined,
          escposBase64: body.escposBase64 || undefined,
          printerName: kioskDefault.cupsName || undefined,
          cupsName: kioskDefault.cupsName || undefined,
          source: 'kiosk-default-host-forward',
          timeoutMs: 6000,
          log: (m) => diagLog && diagLog('PRINT-RELAY sender: ' + m),
        })
        if (fwd.ok) {
          try { deviceEvents.deviceEvent('print_job_done', `Kiosk default printer forwarded to host ${fwd.host} for ${kioskDefault.printerRow.name}`, { deviceType: 'PRINTER', status: 'OK', sessionId: kioskDefault.printerRow.id, source: 'kiosk-default-host-forward' }) } catch { /* log only */ }
          return c.json({ success: true, via: 'host-forward', host: fwd.host })
        }
        return c.json({ success: false, error: fwd.error || 'Host print failed', host: fwd.host }, 502)
      } else if (kioskDefault && kioskDefault.mode === 'os-print') {
        // Loopback / locally-attached → let the EXISTING 0.6.103 os-print path
        // below handle it (test pages included) by pointing it at the row.
        defaultPrinterRow = {
          id: kioskDefault.printerRow.id,
          name: kioskDefault.printerRow.name,
          cupsName: kioskDefault.cupsName,
          connectionType: 'USB',
          ip: '127.0.0.1',
          port: 0,
          source: 'kiosk-default',
        }
        ip = '127.0.0.1'
      } else if (kioskDefault && kioskDefault.mode === 'raw') {
        ip = kioskDefault.ip
        port = port || kioskDefault.port || BLASTI_LAN_PORTS.PRINTER_JETDIRECT
      }
    }

    if (!ip) {
      const agencyId = kioskDevice ? kioskDevice.agencyId : requireAgencyId(c)
      if (!agencyId) return c.json({ success: false, error: 'ip required (no default printer context)' }, 400)
      try {
        const def = await db.defaultPrinter.findUnique({ where: { agencyId } })
        if (def && def.ip) {
          defaultPrinterRow = def
          ip = def.ip
          port = port || (def.port || BLASTI_LAN_PORTS.PRINTER_JETDIRECT)
        }
      } catch { /* fall through */ }
    }
    // 0.6.118 — KIOSK → MASTER PC RELAY (the dedicated print service chain):
    // when THIS store cannot resolve any printer target (the usual kiosk case
    // — its own store carries no printer rows), the kiosk SENDS the ticket
    // information to the MASTER PC (the elected LAN master / freshest desktop
    // beacon), whose dedicated print-relay handler prints it on the CONNECTED
    // and SELECTED printer (the kiosk row in the master's store pins it via
    // printerConfig.defaultPrinterDeviceId). Device-to-device, no cloud.
    if (!ip) {
      const kioskToken = (kioskDevice && kioskDevice.deviceToken)
        || c.req.header('x-device-token')
        || (c.req.header('Authorization') || '').replace(/^Bearer\s+/i, '')
      const master = printRelaySender.resolveMasterPcAddress()
      if (master && master.ip && kioskToken && body.ticket && typeof body.ticket === 'object' && !body.test) {
        const relay = await printRelaySender.submitPrintJob({
          hostIp: master.ip,
          token: kioskToken,
          ticket: body.ticket,
          escposBase64: typeof body.escposBase64 === 'string' ? body.escposBase64 : undefined,
          source: 'kiosk-master-relay',
          timeoutMs: 6000,
          log: (m) => diagLog && diagLog('PRINT-RELAY sender: ' + m),
        })
        if (relay.ok) {
          try { deviceEvents.deviceEvent('print_job_done', `Ticket relayed to master PC ${relay.host} (${master.via}) and printed on the selected printer`, { deviceType: 'KIOSK', status: 'OK', sessionId: relay.jobId, source: 'kiosk-master-relay' }) } catch { /* log only */ }
          return c.json({ success: true, via: 'master-relay', host: relay.host, master: master.name || master.ip })
        }
        if (diagLog) diagLog('PRINT-RELAY master relay failed: ' + (relay.error || 'unknown') + ' — falling through to the target error')
      }
      return c.json({ success: false, error: 'No printer target — save a default printer or pass ip' }, 400)
    }

    // 0.6.103 — LOCALLY-ATTACHED (USB / loopback) printers: raw JetDirect TCP
    // can never reach a printer plugged into THIS PC's USB port — the old code
    // probed 127.0.0.1:9100 and always answered "connect ECONNREFUSED 127.0.0.1:9100"
    // ("the printer does not respond"). Route these jobs through the OS print
    // service (CUPS raw / Electron silent print) instead.
    const isLoopbackTarget = ip === '127.0.0.1' || ip === 'localhost' || ip === '::1'
      || (defaultPrinterRow && defaultPrinterRow.connectionType === 'USB')
      || (!defaultPrinterRow && !port && typeof body.connectionType === 'string' && body.connectionType.toUpperCase() === 'USB')
    if (isLoopbackTarget) {
      const osPrint = require('./lib/os-print')
      const isTest = !!body.test
      const ticket = body.ticket && typeof body.ticket === 'object' ? body.ticket : {}
      const printerName = (body.cupsName || (defaultPrinterRow && (defaultPrinterRow.cupsName || defaultPrinterRow.name)) || (isTest ? undefined : ticket.printerName) || '').trim()
      const localTicket = isTest
        ? {
            agencyName: 'BLASTI',
            branchName: 'Printer test page (OS print service)',
            ticketNumber: 'T-001',
            lines: [
              { left: 'Date', right: new Date().toISOString().slice(0, 19).replace('T', ' ') },
              { left: 'Printer', right: printerName || 'system default' },
              { left: 'Path', right: 'USB / OS print service' },
            ],
            footer: 'If you can read this, the printer works.',
          }
        : ticket
      const localRes = await osPrint.printLocalTicket({
        printerName: printerName || undefined,
        cupsName: (body.cupsName || (defaultPrinterRow && defaultPrinterRow.cupsName) || undefined),
        ticket: localTicket,
        escposBase64: typeof body.escposBase64 === 'string' ? body.escposBase64 : undefined,
      })
      try { deviceEvents.deviceEvent(localRes.ok ? 'print_job_done' : 'print_job_failed', localRes.ok
        ? `Local USB print job completed on ${printerName || 'system default'}`
        : `Local USB print failed: ${localRes.error}`, { deviceType: 'PRINTER', status: localRes.ok ? 'OK' : 'FAILED', source: 'usb-local' }) } catch { /* log only */ }
      if (!localRes.ok) {
        return c.json({ success: false, error: localRes.error || 'Local OS print failed', target: printerName || 'system default' }, 502)
      }
      return c.json({ success: true, via: localRes.via || 'os-print', target: printerName || 'system default' })
    }

    // Ticket content: either a structured ticket, or a simple test page
    const isTest = !!body.test
    const ticket = body.ticket && typeof body.ticket === 'object' ? body.ticket : {}
    const payload = buildEscposTicket({
      title: ticket.agencyName || (isTest ? 'BLASTI' : undefined),
      subtitle: ticket.branchName || (isTest ? 'Printer test page' : undefined),
      ticketNumber: ticket.ticketNumber || (isTest ? 'T-001' : undefined),
      lines: isTest
        ? [
            { text: `Date: ${new Date().toISOString()}`, bold: false },
            { text: `Target: ${ip}:${port || BLASTI_LAN_PORTS.PRINTER_JETDIRECT}` },
            'Connection: raw TCP / ESC-POS',
            'If you can read this, the',
            'printer is connected.',
          ]
        : (Array.isArray(ticket.lines) ? ticket.lines : []),
      qrData: ticket.qrData,
      footer: ticket.footer || (isTest ? 'BLASTI' : 'Thank you'),
    })
    const result = await sendRawToPrinter(ip, port || BLASTI_LAN_PORTS.PRINTER_JETDIRECT, payload, 6000)
    if (!result.ok) {
      return c.json({ success: false, error: result.error || 'Printer unreachable', target: `${ip}:${port || BLASTI_LAN_PORTS.PRINTER_JETDIRECT}` }, 502)
    }
    return c.json({ success: true, bytesSent: result.bytesSent, latencyMs: result.latencyMs, target: `${ip}:${port || BLASTI_LAN_PORTS.PRINTER_JETDIRECT}` })
  })

  // ═══ Saved TVs ═══════════════════════════════════════════════════════════

  app.get('/api/agency-devices/discovery/saved-tvs', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return // 403 already sent
    try {
      const tvs = await db.savedTv.findMany({
        where: { agencyId },
        orderBy: { createdAt: 'desc' },
      })
      return c.json({ success: true, savedTvs: tvs })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE saved-tvs GET error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load saved TVs' }, 500)
    }
  })

  app.post('/api/agency-devices/discovery/saved-tvs', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const body = await c.req.json().catch(() => ({}))
      const v = validateSaveTv(body)
      if (!v.ok) {
        return c.json({ success: false, error: 'Invalid input', details: v.issues }, 400)
      }
      // Upsert by (agencyId, ip) — re-saving the same TV updates its metadata
      const existing = await db.savedTv.findFirst({ where: { agencyId, ip: v.data.ip } })
      let tv
      if (existing) {
        tv = await db.savedTv.update({
          where: { id: existing.id },
          data: {
            name: v.data.name, nameAr: v.data.nameAr, nameFr: v.data.nameFr,
            port: v.data.port, mac: v.data.mac, manufacturer: v.data.manufacturer,
            model: v.data.model, ssdpLocation: v.data.ssdpLocation,
            mdnsService: v.data.mdnsService, source: v.data.source,
            lastSeenAt: new Date(),
          },
        })
      } else {
        tv = await db.savedTv.create({
          data: { ...v.data, agencyId, lastSeenAt: new Date() },
        })
      }
      // ── 0.6.119 — "SAVE TV" ALSO REGISTERS THE DEVICE ──
      // The saved-tvs table is display-only metadata ("may not run the BLASTI
      // agent"); the registered-devices list reads AgencyDevice. Without this
      // row the TV never appeared in "registered devices" and the screen
      // template picker was unreachable. Keyed by agency + IP, same as cast.
      try {
        const layoutInput = ['TV_CLASSIC', 'TV_COUNTERS', 'TV_FOCUS', 'TV_MINIMAL', 'QUEUE_BOARD'].includes(String(body.screenLayout || ''))
          ? String(body.screenLayout)
          : null
        const existingDev = await db.agencyDevice.findFirst({
          where: { agencyId, type: { in: ['TV', 'DISPLAY'] }, ipAddress: v.data.ip },
          select: { id: true },
        }).catch(() => null)
        if (existingDev) {
          await db.agencyDevice.update({
            where: { id: existingDev.id },
            data: {
              name: String(v.data.name || 'BLASTI TV').slice(0, 100),
              ...(v.data.port > 0 ? { port: v.data.port } : {}),
              ...(layoutInput ? { screenLayout: layoutInput } : {}),
            },
          }).catch(() => null)
        } else {
          await db.agencyDevice.create({
            data: {
              agencyId,
              name: String(v.data.name || 'BLASTI TV').slice(0, 100),
              type: 'TV',
              status: 'OFFLINE',
              connectionType: 'LAN',
              ipAddress: v.data.ip,
              ...(v.data.port > 0 ? { port: v.data.port } : {}),
              screenLayout: layoutInput || 'TV_CLASSIC',
              autoDiscovery: true,
            },
          }).catch(() => null)
        }
      } catch { /* display-only — never fail the save */ }
      return c.json({ success: true, savedTv: tv })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE saved-tvs POST error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to save TV' }, 500)
    }
  })

  app.delete('/api/agency-devices/discovery/saved-tvs/:id', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const id = c.req.param('id')
      const existing = await db.savedTv.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Saved TV not found' }, 404)
      }
      await db.savedTv.delete({ where: { id } })
      return c.json({ success: true })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE saved-tvs DELETE error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to delete saved TV' }, 500)
    }
  })

  // ═══ Default Printer (per-agency) ════════════════════════════════════════

  // 0.6.100 — CASCADE PERIPHERAL REGISTRATION: a discovered USB printer that
  // is physically attached to ANOTHER branch PC (source 'peripheral-report',
  // hostIp/hostName carry the host) is registered here as a PRINTER
  // AgencyDevice. The printerConfig JSON pins the attachment: hostIp/hostPort
  // is where print jobs get forwarded, cupsName/usb ids identify the queue.
  app.post('/api/agency-devices/discovery/register-peripheral', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const body = await c.req.json().catch(() => ({}))
      const printer = body.printer && typeof body.printer === 'object' ? body.printer : {}
      const name = (typeof printer.name === 'string' && printer.name.trim() && printer.name.trim()) ||
        (typeof body.name === 'string' && body.name.trim() && body.name.trim()) || ''
      if (!name) return c.json({ success: false, error: 'printer.name is required' }, 400)
      // 0.6.124 — a host-side spooler queue (OneNote / PDF / XPS / fax) must
      // never become a REGISTERED printer row: the field manager could save
      // "Send To OneNote 16" before the 0.6.123 discovery filter existed and
      // the ghost then haunted every printer selector. Reject at the door.
      try {
        const cfgName = typeof printer.cupsName === 'string' ? printer.cupsName : ''
        if (scanner.isVirtualPrinterName(name) || (cfgName && scanner.isVirtualPrinterName(cfgName))) {
          return c.json({ success: false, error: `"${name.slice(0, 80)}" is a virtual/software printer queue, not a physical printer — it cannot be registered` }, 422)
        }
      } catch { /* guard must never crash the route */ }
      const hostIp = (typeof body.hostIp === 'string' && body.hostIp.trim()) || (typeof printer.hostIp === 'string' && printer.hostIp.trim()) || ''
      if (!hostIp) return c.json({ success: false, error: 'hostIp is required (which PC owns the USB printer?)' }, 400)
      const hostPort = optInt(body.hostPort, 1, 65535) || 3080
      // Idempotent: same host + same USB/CUPS identity updates the same row.
      const cupsName = typeof printer.cupsName === 'string' ? printer.cupsName.slice(0, 120) : null
      const usbVendorId = typeof printer.usbVendorId === 'string' ? printer.usbVendorId.slice(0, 20) : null
      const usbProductId = typeof printer.usbProductId === 'string' ? printer.usbProductId.slice(0, 20) : null
      const fingerprintKey = [cupsName || '', usbVendorId || '', usbProductId || '', name].join('|')
      const existing = await db.agencyDevice.findFirst({
        where: { agencyId, type: 'PRINTER', connectionType: 'USB' },
      })
      let row = null
      for (const cand of (existing ? [existing] : [])) {
        try {
          const cfg = typeof cand.printerConfig === 'string' ? JSON.parse(cand.printerConfig || '{}') : (cand.printerConfig || {})
          const candKey = [cfg.cupsName || '', cfg.usbVendorId || '', cfg.usbProductId || '', cand.name || ''].join('|')
          if (cfg.hostIp === hostIp && candKey === fingerprintKey) { row = cand; break }
        } catch { /* corrupt config — skip */ }
      }
      const printerConfig = JSON.stringify({
        attachment: 'USB',
        hostIp,
        hostPort,
        hostDeviceId: typeof body.hostDeviceId === 'string' ? body.hostDeviceId.slice(0, 80) : null,
        hostInstanceId: typeof body.hostInstanceId === 'string' ? body.hostInstanceId.slice(0, 80) : null,
        hostName: typeof body.hostName === 'string' ? body.hostName.slice(0, 100) : null,
        cupsName,
        cupsUri: typeof printer.cupsUri === 'string' ? printer.cupsUri.slice(0, 200) : null,
        usbVendorId,
        usbProductId,
        osPrinterName: typeof printer.osPrinterName === 'string' ? printer.osPrinterName.slice(0, 120) : null,
        registeredFrom: 'cascade-discovery',
        registeredAt: new Date().toISOString(),
      })
      if (row) {
        row = await db.agencyDevice.update({
          where: { id: row.id },
          data: { name: name.slice(0, 100), printerConfig, ipAddress: hostIp, port: hostPort, lastHeartbeatAt: new Date() },
        })
      } else {
        row = await db.agencyDevice.create({
          data: {
            agencyId,
            branchId: typeof body.branchId === 'string' && body.branchId ? body.branchId : null,
            name: name.slice(0, 100),
            type: 'PRINTER',
            status: 'ONLINE',
            statusChangedAt: new Date(),
            connectionType: 'USB',
            ipAddress: hostIp,
            port: hostPort,
            printerConfig,
            autoDiscovery: true,
            lastHeartbeatAt: new Date(),
          },
        })
      }
      broadcastSafe('device:registered', { agencyId, deviceId: row.id, deviceName: row.name, deviceType: row.type })
      deviceEvents.deviceEvent('peripheral_registered', `USB printer "${row.name}" registered via host ${hostIp}:${hostPort} (cascade discovery)`, { deviceId: row.id, deviceName: row.name, deviceType: 'PRINTER', agencyId, status: 'ONLINE', source: 'cascade' })
      return c.json({ success: true, device: row })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE register-peripheral error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to register peripheral' }, 500)
    }
  })

  app.post('/api/agency-devices/discovery/default-printer', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const body = await c.req.json().catch(() => ({}))
      const v = validateSavePrinter(body)
      if (!v.ok) {
        return c.json({ success: false, error: 'Invalid input', details: v.issues }, 400)
      }
      // Upsert by agencyId — only one default printer per agency
      const existing = await db.defaultPrinter.findUnique({ where: { agencyId } })
      let printer
      if (existing) {
        printer = await db.defaultPrinter.update({
          where: { id: existing.id },
          data: {
            name: v.data.name, nameAr: v.data.nameAr, nameFr: v.data.nameFr,
            ip: v.data.ip, port: v.data.port, mac: v.data.mac,
            manufacturer: v.data.manufacturer, model: v.data.model,
            cupsName: v.data.cupsName, cupsUri: v.data.cupsUri,
            usbVendorId: v.data.usbVendorId, usbProductId: v.data.usbProductId,
            connectionType: v.data.connectionType, source: v.data.source,
            lastSeenAt: new Date(),
          },
        })
      } else {
        printer = await db.defaultPrinter.create({
          data: { ...v.data, agencyId, lastSeenAt: new Date() },
        })
      }
      return c.json({ success: true, defaultPrinter: printer })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE default-printer POST error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to save default printer' }, 500)
    }
  })

  // GET /discovery/default-printer — allow agencyId query (kiosk lookup) OR auth
  app.get('/api/agency-devices/discovery/default-printer', defaultPrinterAuth, async (c) => {
    const db = c.get('db')
    let agencyId = c.req.query('agencyId')
    if (!agencyId) {
      // Authenticated staff lookup (authMiddleware populated the user)
      const user = c.get('user')
      agencyId = user && user.agencyId ? user.agencyId : null
      if (!agencyId) {
        return c.json({ success: false, error: 'agencyId required' }, 400)
      }
    }
    try {
      const printer = await db.defaultPrinter.findUnique({ where: { agencyId } })
      return c.json({ success: true, defaultPrinter: printer })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE default-printer GET error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load default printer' }, 500)
    }
  })

  app.delete('/api/agency-devices/discovery/default-printer', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      await db.defaultPrinter.deleteMany({ where: { agencyId } })
      return c.json({ success: true })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE default-printer DELETE error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to delete default printer' }, 500)
    }
  })

  // ═══ Default TV (per-agency / per-branch preferred casting display) ═══════
  //
  // 0.6.131 — mirrors the DefaultPrinter pattern: exactly ONE AgencyDevice
  // row (type TV/DISPLAY) carries `isDefaultDisplay` per agency — or per
  // BRANCH when the device rows are branch-scoped (each branch can pin its
  // own waiting-room screen). The flag lives on the registered TV row itself,
  // so:
  //   - the manager's device list already carries it (no extra fetch),
  //   - GET /discovery/default-tv resolves branch-preferred → agency-wide,
  //   - POST /discovery/cast { useDefault: true } casts to it in one click.

  /**
   * Resolve the default TV row for an agency: the flagged TV of the given
   * branch first (when branchId is provided), then any flagged TV of the
   * agency. Returns the full row or null.
   */
  const resolveDefaultTv = async (db2, agencyIdForLookup, branchId) => {
    if (branchId) {
      const branchTv = await db2.agencyDevice.findFirst({
        where: { agencyId: agencyIdForLookup, type: { in: ['TV', 'DISPLAY'] }, isDefaultDisplay: true, branchId },
        orderBy: { updatedAt: 'desc' },
      }).catch(() => null)
      if (branchTv) return branchTv
    }
    return db2.agencyDevice.findFirst({
      where: { agencyId: agencyIdForLookup, type: { in: ['TV', 'DISPLAY'] }, isDefaultDisplay: true },
      orderBy: { updatedAt: 'desc' },
    }).catch(() => null)
  }

  app.post('/api/agency-devices/discovery/default-tv', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const body = await c.req.json().catch(() => ({}))
      const deviceId = typeof body.deviceId === 'string' ? body.deviceId : null
      const ip = typeof body.ip === 'string' && body.ip.trim() ? body.ip.trim() : null
      if (!deviceId && !ip) {
        return c.json({ success: false, error: 'deviceId or ip is required' }, 400)
      }
      // Resolve the target TV row (registered rows only — the flag lives there)
      const target = deviceId
        ? await db.agencyDevice.findFirst({
            where: { id: deviceId, agencyId, type: { in: ['TV', 'DISPLAY'] } },
          }).catch(() => null)
        : await db.agencyDevice.findFirst({
            where: { agencyId, type: { in: ['TV', 'DISPLAY'] }, ipAddress: ip },
          }).catch(() => null)
      if (!target) {
        return c.json({ success: false, error: 'TV not found — save/register it first' }, 404)
      }
      // Scope: a branch-pinned TV unsets only its own branch's flag; a
      // branch-less (agency-wide) TV unsets every flag of the agency.
      const scope = target.branchId || (typeof body.branchId === 'string' && body.branchId ? body.branchId : null)
      await db.agencyDevice.updateMany({
        where: {
          agencyId,
          type: { in: ['TV', 'DISPLAY'] },
          isDefaultDisplay: true,
          ...(scope ? { branchId: scope } : {}),
        },
        data: { isDefaultDisplay: false },
      })
      const defaultTv = await db.agencyDevice.update({
        where: { id: target.id },
        data: { isDefaultDisplay: true },
      }).catch(() => null)
      if (!defaultTv) return c.json({ success: false, error: 'Failed to set default TV' }, 500)
      try {
        broadcastSafe('agency-device:updated', { agencyId, deviceId: defaultTv.id })
      } catch { /* non-fatal */ }
      if (diagLog) diagLog(`AGENCY-DEVICE default-tv SET: ${defaultTv.name} (${defaultTv.ipAddress || 'no-ip'}) scope=${scope || 'agency'}`)
      return c.json({ success: true, defaultTv, scope: scope || 'agency' })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE default-tv POST error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to set default TV' }, 500)
    }
  })

  // GET /discovery/default-tv — branch-preferred resolution (kiosk/TV lookup
  // allowed via agencyId query, same contract as GET /discovery/default-printer)
  app.get('/api/agency-devices/discovery/default-tv', defaultPrinterAuth, async (c) => {
    const db = c.get('db')
    let agencyId = c.req.query('agencyId')
    if (!agencyId) {
      const user = c.get('user')
      agencyId = user && user.agencyId ? user.agencyId : null
      if (!agencyId) {
        return c.json({ success: false, error: 'agencyId required' }, 400)
      }
    }
    try {
      const branchId = typeof c.req.query('branchId') === 'string' && c.req.query('branchId') ? c.req.query('branchId') : null
      const defaultTv = await resolveDefaultTv(db, agencyId, branchId)
      return c.json({ success: true, defaultTv: defaultTv || null })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE default-tv GET error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load default TV' }, 500)
    }
  })

  app.delete('/api/agency-devices/discovery/default-tv', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const branchId = typeof c.req.query('branchId') === 'string' && c.req.query('branchId') ? c.req.query('branchId') : null
      const result = await db.agencyDevice.updateMany({
        where: {
          agencyId,
          type: { in: ['TV', 'DISPLAY'] },
          isDefaultDisplay: true,
          ...(branchId ? { branchId } : {}),
        },
        data: { isDefaultDisplay: false },
      })
      try {
        broadcastSafe('agency-device:updated', { agencyId })
      } catch { /* non-fatal */ }
      return c.json({ success: true, cleared: result && result.count != null ? result.count : 0 })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE default-tv DELETE error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to clear default TV' }, 500)
    }
  })

  // ═══ Cast to TV ══════════════════════════════════════════════════════════

  // 0.6.119 — template support: the board URL carries &layout=<urlParam> so a
  // cast (or CAST_URL command) opens the screen style chosen in the manager
  // (TV 1 Classic / TV 2 Counters / TV 3 Focus / TV 4 Minimal / Detailed).
  const TV_LAYOUT_URL_PARAM = {
    TV_CLASSIC: 'classic',
    TV_COUNTERS: 'counters',
    TV_FOCUS: 'focus',
    TV_MINIMAL: 'minimal',
    QUEUE_BOARD: 'board',
  }
  const tvLayoutUrlParam = (screenLayout) => {
    const key = typeof screenLayout === 'string' ? screenLayout.trim().toUpperCase() : ''
    return TV_LAYOUT_URL_PARAM[key] || null
  }

  // 0.6.96 — LAN-REACHABLE URL BUILDER. The historic code built the board URL
  // from the REQUEST origin — inside Electron that is http://127.0.0.1:3080,
  // a loopback address NO TV can fetch. Every cast URL is now built from the
  // host's real LAN IP (lan-origin.bestLanIp), so Samsung/LG/DLNA/Chromecast
  // targets load the actual board. 0.6.119 — the configured BIND interface
  // wins over bestLanIp (multi-NIC hosts), and the template rides along.
  const buildLanTvBoardUrl = (agencyIdForUrl, layoutParam) => {
    let lanIp = null
    let apiPort = Number(process.env.BLASTI_LOCAL_PORT) || 3080
    try {
      if (typeof ctx.getLanIp === 'function') lanIp = ctx.getLanIp() || null
    } catch { /* fall through */ }
    if (!lanIp) {
      try {
        const lanOrigin = require('./lib/lan-origin')
        lanIp = lanOrigin.bestLanIp()
      } catch { /* fall through to loopback */ }
    }
    const base = lanIp ? `http://${lanIp}:${apiPort}` : `http://127.0.0.1:${apiPort}`
    const layoutQ = layoutParam ? `&layout=${encodeURIComponent(layoutParam)}` : ''
    return `${base}/?mode=device&type=TV&agencyId=${agencyIdForUrl || ''}${layoutQ}`
  }

  // Capture (or reuse a fresh) board snapshot and return its LAN URL — the
  // media form DLNA / Chromecast / Roku renderers can actually display.
  const snapshotMediaUrl = async (boardUrl, lanBase) => {
    const buf = await castService.captureSnapshot(boardUrl)
    if (!buf) return null
    const ts = castService.getLastSnapshotTs() || Date.now()
    return `${lanBase}/api/agency-devices/discovery/cast/snapshot.jpg?ts=${ts}`
  }

  // POST /discovery/cast — 0.6.96 rework. Cast order:
  //   1. 'blasti-tv' (DIRECT): the target is a REGISTERED TV of this agency
  //      (by deviceId or by IP) → CAST_URL device command → the TV's board
  //      app navigates to the board. Live, LAN-direct, no browser involved.
  //   2. Vendor protocols: Samsung Tizen WS, LG webOS WS (they load the board
  //      URL in the TV's own web engine).
  //   3. Media protocols: DLNA SOAP, Chromecast CASTv2, Roku ECP — these push
  //      the board SNAPSHOT JPEG (a media renderer cannot load a web page).
  //   4. NO browser fallback — if everything fails we say so honestly.
  app.post('/api/agency-devices/discovery/cast', authMiddleware, async (c) => {
    const user = c.get('user')
    const db = c.get('db')
    try {
      if (!user || !user.agencyId) {
        return c.json({ success: false, error: 'No agency assigned' }, 403)
      }
      const body = await c.req.json().catch(() => ({}))
      let ip = String(body.ip || '')
      const port = Number(body.port) || 0
      const manufacturer = String(body.manufacturer || '')
      const ssdpLocation = String(body.ssdpLocation || '')
      const mdnsService = String(body.mdnsService || '')
      const protocol = body.protocol ? String(body.protocol) : null
      let deviceId = body.deviceId ? String(body.deviceId) : null

      // ── 0.6.131 — ONE-CLICK "CAST TO DEFAULT TV" ── the manager sends
      // { useDefault: true } (no ip/deviceId): resolve the agency's (or
      // branch's) flagged default TV row and cast to it. A registered TV
      // resolves to the direct CAST_URL path; a vendor-protocol TV falls
      // through to the Samsung/LG/DLNA/CASTv2/Roku chain by its IP.
      if (body.useDefault === true && !ip && !deviceId) {
        const defaultTv = await resolveDefaultTv(db, user.agencyId, typeof body.branchId === 'string' && body.branchId ? body.branchId : null)
        if (!defaultTv) {
          return c.json({ success: false, error: 'No default TV set — pick "Set as default screen" on a TV first' }, 404)
        }
        deviceId = defaultTv.id
        ip = defaultTv.ipAddress || ''
      }

      if (!ip && !deviceId) {
        return c.json({ success: false, error: 'IP required' }, 400)
      }

      const apiPort = Number(process.env.BLASTI_LOCAL_PORT) || 3080
      const lanIp = (() => {
        try { if (typeof ctx.getLanIp === 'function') { const ipCtx = ctx.getLanIp(); if (ipCtx) return ipCtx } } catch { /* fall through */ }
        try { return require('./lib/lan-origin').bestLanIp() } catch { return null }
      })()
      const lanBase = lanIp ? `http://${lanIp}:${apiPort}` : new URL(c.req.url).origin
      // 0.6.119 — template: the manager picks the screen style; it rides the
      // cast so the TV opens the chosen design (not always the default board).
      const layoutParam = tvLayoutUrlParam(body.screenLayout)
      const tvBoardUrl = buildLanTvBoardUrl(user.agencyId, layoutParam)

      // ── 1. BLASTI-TV DIRECT ── a registered TV renders the board itself;
      // casting = one CAST_URL command over the existing command channel.
      let registeredTv = null
      if (deviceId) {
        registeredTv = await db.agencyDevice.findFirst({
          where: { id: deviceId, agencyId: user.agencyId, type: { in: ['TV', 'DISPLAY'] }, status: { not: 'DISABLED' } },
          select: { id: true, name: true, type: true, ipAddress: true },
        })
      } else if (ip) {
        registeredTv = await db.agencyDevice.findFirst({
          where: { agencyId: user.agencyId, type: { in: ['TV', 'DISPLAY'] }, ipAddress: ip, status: { not: 'DISABLED' } },
          select: { id: true, name: true, type: true, ipAddress: true },
        })
      }
      const wantsDirect = !protocol || protocol === 'blasti-tv' || protocol === 'direct'
      if (registeredTv && wantsDirect) {
        // The TV runs the BLASTI board app itself — any snapshot loop for this
        // target is now redundant (the app polls the live queue).
        try { if (ip) castService.stopLiveSnapshotLoop(ip) } catch { /* non-fatal */ }
        const command = await db.deviceCommand.create({
          data: {
            deviceId: registeredTv.id,
            type: 'CAST_URL',
            payload: JSON.stringify({ url: tvBoardUrl, agencyId: user.agencyId }),
            status: 'PENDING',
            ttl: 300,
          },
        })
        broadcastSafe('agency-device:updated', { agencyId: user.agencyId, deviceId: registeredTv.id })
        deviceEvents.deviceEvent('cast_sent', `Direct board cast to registered TV ${registeredTv.name || registeredTv.id} (CAST_URL)`, { deviceId: registeredTv.id, deviceName: registeredTv.name, deviceType: registeredTv.type, agencyId: user.agencyId, sessionId: command.id })
        return c.json({
          success: true,
          protocol: 'blasti-tv',
          castKind: 'direct',
          tvBoardUrl,
          message: `Board cast sent directly to ${registeredTv.name || 'TV'} (BLASTI app)`,
        })
      }

      // ── 0.6.119 — DISCOVERED TVs ARE REGISTERED ────────────────────────
      // "The smart TV did not register as a saved device": casting used to be
      // fire-and-forget. Every cast target now upserts an AgencyDevice row
      // (type TV, keyed by agency + IP) so the TV appears in the registered
      // list, is configurable (name, branch, screen template) and can be
      // re-cast / deleted like any other device.
      let savedTvDeviceId = registeredTv ? registeredTv.id : null
      if (ip) {
        try {
          const layoutInput = ['TV_CLASSIC', 'TV_COUNTERS', 'TV_FOCUS', 'TV_MINIMAL', 'QUEUE_BOARD'].includes(String(body.screenLayout || ''))
            ? String(body.screenLayout)
            : null
          const tvNameInput = String(body.name || '').trim()
          const existingTv = await db.agencyDevice.findFirst({
            where: { agencyId: user.agencyId, type: { in: ['TV', 'DISPLAY'] }, ipAddress: ip },
            select: { id: true },
          }).catch(() => null)
          if (existingTv) {
            await db.agencyDevice.update({
              where: { id: existingTv.id },
              data: {
                ...(tvNameInput ? { name: tvNameInput.slice(0, 100) } : {}),
                ...(port > 0 ? { port } : {}),
                ...(layoutInput ? { screenLayout: layoutInput } : {}),
              },
            }).catch(() => null)
            savedTvDeviceId = existingTv.id
          } else {
            const createdTv = await db.agencyDevice.create({
              data: {
                agencyId: user.agencyId,
                name: (tvNameInput || `TV @ ${ip}`).slice(0, 100),
                type: 'TV',
                status: 'OFFLINE',
                connectionType: 'LAN',
                ipAddress: ip,
                ...(port > 0 ? { port } : {}),
                screenLayout: layoutInput || 'TV_CLASSIC',
                autoDiscovery: true,
              },
            }).catch(() => null)
            if (createdTv) {
              savedTvDeviceId = createdTv.id
              try {
                deviceEvents.deviceEvent('tv_registered', `Discovered TV registered: ${createdTv.name} (${ip})`, { deviceId: createdTv.id, deviceName: createdTv.name, deviceType: 'TV', status: 'OFFLINE' })
              } catch { /* log only */ }
            }
          }
        } catch { /* display-only — never block the cast */ }
      }

      // ── 2/3. Vendor + media protocols ──
      const target = { ip, port, manufacturer, ssdpLocation, mdnsService, name: String(body.name || 'BLASTI TV') }
      // 0.6.119 — LIVE REFRESH for media renderers: Chromecast/DLNA/Roku show
      // ONE static JPEG; without a loop the TV froze on the cast-time frame
      // while the queue moved on. Media success starts the snapshot loop
      // (fresh capture + re-push every interval); webview success (the TV's
      // own web engine shows the LIVE board) stops any loop.
      const liveSec = Number(body.liveRefreshSec)
      const liveIntervalMs = Number.isFinite(liveSec) && liveSec >= 10 && liveSec <= 300 ? Math.round(liveSec * 1000) : undefined
      const mediaCastSucceeded = (proto) => {
        if (!ip) return
        try {
          if (proto === 'dlna' || proto === 'google-cast' || proto === 'roku-ecp' || proto === 'roku') {
            if (lanBase) castService.startLiveSnapshotLoop(target, proto, tvBoardUrl, lanBase, { intervalMs: liveIntervalMs })
          } else {
            castService.stopLiveSnapshotLoop(ip)
          }
        } catch { /* non-fatal */ }
      }
      const sendVia = async (proto) => {
        // Webview-capable protocols load the live board URL; media renderers
        // get the JPEG snapshot (captured from the real board).
        const mediaProto = proto === 'dlna' || proto === 'roku-ecp' || proto === 'roku' || proto === 'google-cast'
        let mediaUrl = tvBoardUrl
        if (mediaProto && lanIp) {
          mediaUrl = (await snapshotMediaUrl(tvBoardUrl, lanBase)) || tvBoardUrl
        }
        if (proto === 'dlna') return castService.castViaDlna(target, mediaUrl)
        if (proto === 'samsung-tizen' || proto === 'samsung') return castService.castViaSamsungTizen(target, tvBoardUrl)
        if (proto === 'lg-webos' || proto === 'lg') return castService.castViaLgWebOS(target, tvBoardUrl)
        if (proto === 'roku-ecp' || proto === 'roku') return castService.castViaRokuEcp(target, mediaUrl)
        if (proto === 'google-cast') return castService.castViaGoogleCast(target, mediaUrl, { title: 'BLASTI Queue Board' })
        return { success: false, message: `Unknown protocol ${proto}` }
      }

      if (protocol && protocol !== 'url' && protocol !== 'auto') {
        try {
          const result = await sendVia(protocol)
          if (result && result.success !== false) {
            const normalizedProto = protocol.startsWith('samsung') ? 'samsung-tizen' : protocol.startsWith('lg') ? 'lg-webos' : protocol.startsWith('roku') ? 'roku-ecp' : protocol
            mediaCastSucceeded(normalizedProto)
            return c.json({
              success: true,
              protocol: normalizedProto,
              castKind: protocol,
              tvBoardUrl,
              ...(savedTvDeviceId ? { deviceId: savedTvDeviceId, registered: true } : {}),
              liveLoop: ip ? castService.isLiveLoopActive(ip) : false,
              message: result.message || `Cast sent via ${protocol} to ${ip}`,
            })
          }
          return c.json({
            success: false,
            protocol,
            tvBoardUrl,
            message: (result && result.message) || `Cast via ${protocol} failed`,
            error: (result && result.error) || null,
          })
        } catch (castErr) {
          return c.json({
            success: false,
            protocol,
            tvBoardUrl,
            message: 'Cast failed: ' + (castErr && castErr.message ? castErr.message : 'unknown error'),
          })
        }
      }

      // Auto order: brand-native first, then CASTv2, then DLNA, then Roku.
      const man = manufacturer.toLowerCase()
      const autoOrder = []
      if (man.includes('samsung') || port === 8001 || port === 9197) autoOrder.push('samsung-tizen')
      if (man.includes('lg') || man.includes('webos') || port === 3000) autoOrder.push('lg-webos')
      if (mdnsService.toLowerCase().includes('googlecast') || man.includes('google') || port === 8009 || port === 8008) autoOrder.push('google-cast')
      autoOrder.push('dlna')
      if (man.includes('roku') || port === 8060) autoOrder.push('roku-ecp')
      for (const proto of autoOrder) {
        try {
          const result = await sendVia(proto)
          if (result && result.success !== false) {
            const normalizedProto = proto.startsWith('samsung') ? 'samsung-tizen' : proto.startsWith('lg') ? 'lg-webos' : proto.startsWith('roku') ? 'roku-ecp' : proto
            mediaCastSucceeded(normalizedProto)
            return c.json({
              success: true,
              protocol: normalizedProto,
              castKind: proto,
              tvBoardUrl,
              ...(savedTvDeviceId ? { deviceId: savedTvDeviceId, registered: true } : {}),
              liveLoop: ip ? castService.isLiveLoopActive(ip) : false,
              message: result.message || `Cast sent via ${proto} to ${ip}`,
            })
          }
        } catch { /* try the next protocol */ }
      }
      return c.json({
        success: false,
        castKind: 'none',
        tvBoardUrl,
        ssdpLocation,
        message: 'No cast protocol reachable on this TV (DLNA/Tizen/webOS/CASTv2/Roku all failed). Save it and retry, or use HDMI.',
      }, 200)
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE cast error: ' + (err && err.message))
      return c.json({ success: false, error: 'Cast failed' }, 500)
    }
  })

  // Per-protocol cast endpoints the cast dialog calls (no cloud equivalent —
  // desktop implements them for real device casting). 0.6.96: all URLs are
  // LAN-reachable and DLNA pushes the board snapshot JPEG.
  app.post('/api/agency-devices/discovery/cast/dlna', authMiddleware, async (c) => {
    const user = c.get('user')
    try {
      const body = await c.req.json().catch(() => ({}))
      const tvBoardUrl = buildLanTvBoardUrl(user && user.agencyId)
      const lanIp = (() => { try { return require('./lib/lan-origin').bestLanIp() } catch { return null } })()
      const lanBase = lanIp ? `http://${lanIp}:${Number(process.env.BLASTI_LOCAL_PORT) || 3080}` : new URL(c.req.url).origin
      const mediaUrl = lanIp ? ((await snapshotMediaUrl(tvBoardUrl, lanBase)) || tvBoardUrl) : tvBoardUrl
      const target = {
        ip: String(body.ip || ''),
        port: Number(body.port) || 0,
        manufacturer: String(body.manufacturer || ''),
        ssdpLocation: String(body.ssdpLocation || ''),
        mdnsService: String(body.mdnsService || ''),
      }
      if (!target.ip) return c.json({ success: false, error: 'IP required' }, 400)
      const result = await castService.castViaDlna(target, mediaUrl)
      return c.json({ success: !!(result && result.ok !== false && result.success !== false), protocol: 'dlna', tvBoardUrl, ...result })
    } catch (err) {
      return c.json({ success: false, protocol: 'dlna', message: err && err.message ? err.message : 'DLNA cast failed' })
    }
  })

  app.post('/api/agency-devices/discovery/cast/samsung', authMiddleware, async (c) => {
    const user = c.get('user')
    try {
      const body = await c.req.json().catch(() => ({}))
      const tvBoardUrl = buildLanTvBoardUrl(user && user.agencyId)
      const target = { ip: String(body.ip || ''), port: Number(body.port) || 8001, manufacturer: String(body.manufacturer || '') }
      if (!target.ip) return c.json({ success: false, error: 'IP required' }, 400)
      const result = await castService.castViaSamsungTizen(target, tvBoardUrl)
      return c.json({ success: !!(result && result.ok !== false && result.success !== false), protocol: 'samsung-tizen', tvBoardUrl, ...result })
    } catch (err) {
      return c.json({ success: false, protocol: 'samsung-tizen', message: err && err.message ? err.message : 'Samsung cast failed' })
    }
  })

  app.post('/api/agency-devices/discovery/cast/lg', authMiddleware, async (c) => {
    const user = c.get('user')
    try {
      const body = await c.req.json().catch(() => ({}))
      const tvBoardUrl = buildLanTvBoardUrl(user && user.agencyId)
      const target = { ip: String(body.ip || ''), port: Number(body.port) || 3000, manufacturer: String(body.manufacturer || '') }
      if (!target.ip) return c.json({ success: false, error: 'IP required' }, 400)
      const result = await castService.castViaLgWebOS(target, tvBoardUrl)
      return c.json({ success: !!(result && result.ok !== false && result.success !== false), protocol: 'lg-webos', tvBoardUrl, ...result })
    } catch (err) {
      return c.json({ success: false, protocol: 'lg-webos', message: err && err.message ? err.message : 'LG cast failed' })
    }
  })

  app.post('/api/agency-devices/discovery/cast/roku', authMiddleware, async (c) => {
    const user = c.get('user')
    try {
      const body = await c.req.json().catch(() => ({}))
      const tvBoardUrl = buildLanTvBoardUrl(user && user.agencyId)
      const lanIp = (() => { try { return require('./lib/lan-origin').bestLanIp() } catch { return null } })()
      const lanBase = lanIp ? `http://${lanIp}:${Number(process.env.BLASTI_LOCAL_PORT) || 3080}` : new URL(c.req.url).origin
      const mediaUrl = lanIp ? ((await snapshotMediaUrl(tvBoardUrl, lanBase)) || tvBoardUrl) : tvBoardUrl
      const target = { ip: String(body.ip || ''), port: Number(body.port) || 8060, manufacturer: String(body.manufacturer || '') }
      if (!target.ip) return c.json({ success: false, error: 'IP required' }, 400)
      const result = await castService.castViaRokuEcp(target, mediaUrl)
      return c.json({ success: !!(result && result.ok !== false && result.success !== false), protocol: 'roku-ecp', tvBoardUrl, ...result })
    } catch (err) {
      return c.json({ success: false, protocol: 'roku-ecp', message: err && err.message ? err.message : 'Roku cast failed' })
    }
  })

  app.post('/api/agency-devices/discovery/cast/google-cast', authMiddleware, async (c) => {
    const user = c.get('user')
    try {
      const body = await c.req.json().catch(() => ({}))
      const tvBoardUrl = buildLanTvBoardUrl(user && user.agencyId)
      const lanIp = (() => { try { return require('./lib/lan-origin').bestLanIp() } catch { return null } })()
      const lanBase = lanIp ? `http://${lanIp}:${Number(process.env.BLASTI_LOCAL_PORT) || 3080}` : new URL(c.req.url).origin
      const mediaUrl = lanIp ? ((await snapshotMediaUrl(tvBoardUrl, lanBase)) || tvBoardUrl) : tvBoardUrl
      const target = { ip: String(body.ip || ''), port: 8009, manufacturer: String(body.manufacturer || '') }
      if (!target.ip) return c.json({ success: false, error: 'IP required' }, 400)
      const result = await castService.castViaGoogleCast(target, mediaUrl, { title: 'BLASTI Queue Board' })
      return c.json({ success: !!(result && result.success !== false), protocol: 'google-cast', tvBoardUrl, ...result })
    } catch (err) {
      return c.json({ success: false, protocol: 'google-cast', message: err && err.message ? err.message : 'Google Cast failed' })
    }
  })

  app.post('/api/agency-devices/discovery/cast/stop', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const target = {
        ip: String(body.ip || ''),
        port: Number(body.port) || 0,
        ssdpLocation: String(body.ssdpLocation || ''),
        manufacturer: String(body.manufacturer || ''),
      }
      if (!target.ip) return c.json({ success: false, error: 'IP required' }, 400)
      // 0.6.119 — stopping a cast also stops the live snapshot refresh loop.
      try { castService.stopLiveSnapshotLoop(target.ip) } catch { /* non-fatal */ }
      const result = await castService.stopDlnaCast(target)
      return c.json({ success: true, ...(result || {}) })
    } catch (err) {
      return c.json({ success: false, message: err && err.message ? err.message : 'Stop cast failed' })
    }
  })

  app.get('/api/agency-devices/discovery/cast/protocols', authMiddleware, async (c) => {
    try {
      const target = {
        ip: c.req.query('ip') || '',
        port: Number(c.req.query('port')) || 0,
        manufacturer: c.req.query('manufacturer') || '',
        ssdpLocation: c.req.query('ssdpLocation') || '',
        mdnsService: c.req.query('mdnsService') || '',
      }
      if (!target.ip) return c.json({ success: false, error: 'IP required' }, 400)
      const protocols = castService.detectCastProtocols(target)
      return c.json({ success: true, protocols })
    } catch (err) {
      return c.json({ success: false, error: err && err.message ? err.message : 'Protocol detection failed' })
    }
  })


  // ═══ Management ══════════════════════════════════════════════════════════

  // GET /unpaired — devices broadcasting for pairing (heartbeat ≤ 90 s)
  // 0.6.95 — split-brain fix: ALSO merge the CLOUD's unpaired orphans. A
  // kiosk that could not find this desktop on the LAN registers against the
  // cloud store, so it never appeared here and the desktop manager could not
  // send a pairing request. Cloud entries arrive prefixed `cloud-` (the
  // manager routes their pairing requests to the cloud API), deduped against
  // local entries by deviceFingerprint.
  app.get('/api/agency-devices/unpaired', authMiddleware, async (c) => {
    const db = c.get('db')
    // 0.6.124 — CAPTURE the agency id: the tombstone filter further down
    // scopes blocked fingerprints to the caller's agency and referenced a
    // bare `agencyId` that never existed in this scope — every /unpaired
    // poll with at least one deleted fingerprint threw
    // `ReferenceError: agencyId is not defined` (one of the "multiple
    // different errors" the manager showed while pairing in LAN mode).
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      // 0.6.113 — LOCAL-ONLY mode: BOTH cloud backstops and the cloud merge
      // below are skipped. Pairing state is healed by the LAN probe only and
      // no cloud-registered orphan can appear (or resurrect after a delete).
      const cloudAllowed = await connectionMode.isCloudAllowed(db).catch(() => true)
      const ninetySecAgo = new Date(Date.now() - 90 * 1000)
      const devices = await db.agencyDevice.findMany({
        where: {
          agencyId: null,
          status: 'PAIRING',
          lastHeartbeatAt: { gte: ninetySecAgo },
        },
        select: {
          id: true, name: true, nameAr: true, nameFr: true, type: true,
          status: true, connectionType: true, ipAddress: true, port: true,
          deviceFingerprint: true, appVersion: true, autoDiscovery: true,
          screenLayout: true, lastHeartbeatAt: true, statusChangedAt: true,
          createdAt: true,
        },
        orderBy: { lastHeartbeatAt: 'desc' },
        take: 50,
      })

      // 0.6.105 — PAIRED-DEVICE BACKSTOP (cloud-accept reconcile, poll path).
      // The realtime relay settles a cloud-accepted pairing instantly, but an
      // event can be missed (engine socket down at accept time) — the local
      // orphan then stayed PAIRING forever and the paired device never showed
      // up in the registered list. Throttled (max once / 15s) ask the CLOUD
      // which of our orphan fingerprints is now paired with THIS agency and
      // settle those rows locally (adopt the canonical token, flip ONLINE).
      try {
        const orphansWithFp = devices.filter((d) => d.deviceFingerprint)
        const token0 = typeof ctx.getSessionToken === 'function' ? ctx.getSessionToken() : null
        if (cloudAllowed && orphansWithFp.length > 0 && token0 && typeof ctx.cloudFetch === 'function'
            && Date.now() - _lastPairingStateCheckAt > 15000) {
          _lastPairingStateCheckAt = Date.now()
          const stateRes = await ctx.cloudFetch('/api/agency-devices/discovery/pairing-state', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token0 },
            body: JSON.stringify({ fingerprints: orphansWithFp.map((d) => d.deviceFingerprint).slice(0, 50) }),
          }, { timeoutMs: 6000, attempts: 1 })
          const stateData = await stateRes.json().catch(() => null)
          if (stateRes.ok && stateData && stateData.success && stateData.states) {
            for (const orphan of orphansWithFp) {
              const st = stateData.states[orphan.deviceFingerprint]
              if (!st || st.paired !== true) continue
              const nowR = new Date()
              const settleData = {
                agencyId: requireAgencyId(c),
                status: 'ONLINE',
                statusChangedAt: nowR,
                connectedAt: orphan.createdAt || nowR,
                lastHeartbeatAt: nowR,
              }
              if (st.deviceToken) settleData.deviceToken = st.deviceToken
              await db.agencyDevice.update({ where: { id: orphan.id }, data: settleData }).catch(async () => {
                delete settleData.deviceToken
                await db.agencyDevice.update({ where: { id: orphan.id }, data: settleData }).catch(() => null)
              })
              broadcastSafe('agency-device:connected', {
                agencyId: requireAgencyId(c),
                deviceId: orphan.id,
                deviceName: orphan.name,
                deviceType: orphan.type,
                reconciled: true,
                via: 'pairing-state-poll',
              })
              deviceEvents.deviceEvent('pairing_reconciled',
                'Cloud-accepted pairing reconciled from the pairing-state poll: ' + (orphan.name || orphan.id),
                { deviceId: orphan.id, deviceName: orphan.name, deviceType: orphan.type, status: 'ONLINE' })
            }
          }
        }
      } catch (backstopErr) {
        if (diagLog) diagLog('AGENCY-DEVICE pairing-state backstop skipped: ' + (backstopErr && backstopErr.message))
      }

      // 0.6.110 — LAN PAIRING-STATE RECONCILE (offline backstop): the accept
      // callback (target → manager, device-to-device) is the primary binding
      // path now, but it can be missed (manager busy/rebooting at accept
      // time, older target build). Throttled (once / 15s) probe each orphan's
      // own local API (/api/discover now carries a `pairing` signal) and
      // settle rows the target reports bound to THIS agency — fully offline,
      // no cloud involved. Runs alongside the cloud backstop below so BOTH
      // transports heal missed pairs.
      try {
        const orphansLan = devices.filter((d) => d.deviceFingerprint && d.ipAddress && d.port)
        if (orphansLan.length > 0 && Date.now() - _lastLanPairingStateCheckAt > 15000) {
          _lastLanPairingStateCheckAt = Date.now()
          const sessionAgency = requireAgencyId(c)
          await Promise.all(orphansLan.slice(0, 8).map(async (orphan) => {
            try {
              const ctl = new AbortController()
              const timer = setTimeout(() => ctl.abort(), 2000)
              const res = await fetch(`http://${orphan.ipAddress}:${orphan.port}/api/discover`, { signal: ctl.signal })
              clearTimeout(timer)
              if (!res.ok) return
              const data = await res.json().catch(() => null)
              if (!data || data.service !== 'blasti-local') return
              if (!data.pairing || data.pairing.paired !== true) return
              if (String(data.pairing.agencyId || '') !== String(sessionAgency)) return
              // Identity guard: the probe must be the SAME machine the row
              // describes (fingerprint match when both sides know it).
              if (data.uid && orphan.deviceFingerprint && String(data.uid) !== String(orphan.deviceFingerprint)) return
              const nowR = new Date()
              await db.agencyDevice.update({
                where: { id: orphan.id },
                data: {
                  agencyId: sessionAgency,
                  status: 'ONLINE',
                  statusChangedAt: nowR,
                  connectedAt: orphan.createdAt || nowR,
                  lastHeartbeatAt: nowR,
                },
              }).catch(() => null)
              broadcastSafe('agency-device:connected', {
                agencyId: sessionAgency,
                deviceId: orphan.id,
                deviceName: orphan.name,
                deviceType: orphan.type,
                reconciled: true,
                via: 'lan-pairing-state-probe',
              })
              deviceEvents.deviceEvent('pairing_reconciled',
                'LAN pairing-state probe reconciled: ' + (orphan.name || orphan.id),
                { deviceId: orphan.id, deviceName: orphan.name, deviceType: orphan.type, status: 'ONLINE' })
            } catch { /* unreachable — the next sweep retries */ }
          }))
        }
      } catch (lanBackstopErr) {
        if (diagLog) diagLog('AGENCY-DEVICE lan pairing-state backstop skipped: ' + (lanBackstopErr && lanBackstopErr.message))
      }

      // Cloud merge (best-effort — an offline desktop just sees local orphans).
      // 0.6.113 — LOCAL-ONLY mode: never merged (no `cloud-` entries can reach
      // the manager, so no pairing request can be routed to the cloud either).
      let cloudDevices = []
      try {
        const token = typeof ctx.getSessionToken === 'function' ? ctx.getSessionToken() : null
        if (cloudAllowed && token && typeof ctx.cloudFetch === 'function') {
          const cloudRes = await ctx.cloudFetch('/api/agency-devices/unpaired', {
            headers: { Accept: 'application/json', Authorization: 'Bearer ' + token },
          }, { timeoutMs: 6000, attempts: 1 })
          if (cloudRes.ok) {
            const cloudData = await cloudRes.json().catch(() => null)
            if (cloudData && cloudData.success && Array.isArray(cloudData.devices)) cloudDevices = cloudData.devices
          }
        }
      } catch (cloudErr) {
        if (diagLog) diagLog('AGENCY-DEVICE unpaired cloud merge skipped: ' + (cloudErr && cloudErr.message))
      }
      const localFingerprints = new Set(devices.map((d) => d.deviceFingerprint).filter(Boolean))
      const merged = [...devices]
      for (const cd of cloudDevices) {
        if (cd.deviceFingerprint && localFingerprints.has(cd.deviceFingerprint)) continue
        // 0.6.119 — a fingerprint the manager deleted here must not be
        // re-imported from the cloud registry (ghost resurrection via merge).
        if (cd.deviceFingerprint && deviceTombstones.isDeviceTombstoned(cd.deviceFingerprint)) continue
        if (devices.some((d) => d.id === cd.id)) continue
        merged.push({ ...cd, id: 'cloud-' + cd.id, cloudDevice: true })
      }
      // ── 0.6.115 — ONE CARD PER PHYSICAL DEVICE (legacy duplicate collapse) ──
      // discover-register before 0.6.115 could mint several rows for the same
      // fingerprint; collapse the merged strip (local + cloud) to one entry
      // per fingerprint — newest heartbeat wins. Display-only, no writes.
      const seenStripFps = new Set()
      const collapsed = merged.filter((d) => {
        const fp = typeof d.deviceFingerprint === 'string' && d.deviceFingerprint
        if (!fp) return true
        const key = fp.toLowerCase()
        if (seenStripFps.has(key)) return false
        seenStripFps.add(key)
        return true
      })
      // ── 0.6.119 — BLOCKED (deleted) fingerprints stay visible ──
      // A deliberately deleted device no longer re-registers, but it must not
      // become invisible either: the manager sees a "Removed — re-registration
      // blocked" chip and can explicitly ALLOW re-discovery when the physical
      // device should rejoin.
      try {
        const liveFps = new Set(collapsed.map((d) => (typeof d.deviceFingerprint === 'string' ? d.deviceFingerprint : '')).filter(Boolean))
        for (const t of deviceTombstones.listDeviceTombstones()) {
          if (liveFps.has(t.fingerprint)) continue
          if (t.agencyId && agencyId && t.agencyId !== agencyId) continue
          collapsed.push({
            id: 'tombstone-' + t.fingerprint,
            name: t.name || 'Removed device',
            type: t.type || 'KIOSK',
            status: 'REMOVED',
            deviceFingerprint: t.fingerprint,
            ipAddress: t.ipAddress || null,
            tombstoned: true,
            tombstonedAt: t.deletedAt,
          })
        }
      } catch { /* display-only — never break the strip */ }
      return c.json({ success: true, devices: collapsed })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE unpaired error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load unpaired devices' }, 500)
    }
  })


  // GET / — List devices for the agency
  app.get('/api/agency-devices', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      // ── 0.6.112 — REGISTERED-LIST RECONCILE (paired-device visibility) ────
      // Field fault 2026-11-23: a kiosk whose discover-register landed in the
      // CLOUD store completed its pairing accept against the cloud as well;
      // the desktop's local store never learned about it, so the paired
      // device NEVER appeared in the Device Manager ("pairing is done but
      // the kiosk is not registered as a paired device"). The /unpaired
      // backstops only settle rows the local store already tracks — this
      // reconcile closes the last gap: throttled (once / 15s, best-effort),
      // pull the agency's cloud registry and (1) CREATE local rows for
      // paired fingerprints the local store misses, (2) SETTLE local orphan
      // rows whose fingerprint the cloud shows paired with THIS agency.
      // Skipped entirely when offline — the LAN accept path already binds
      // both ends locally; this only heals cloud-completed pairs.
      try {
        const reconcileToken = typeof ctx.getSessionToken === 'function' ? ctx.getSessionToken() : null
        if (reconcileToken && typeof ctx.cloudFetch === 'function' && Date.now() - _lastRegisteredReconcileAt > 15000) {
          _lastRegisteredReconcileAt = Date.now()
          const cloudListRes = await ctx.cloudFetch('/api/agency-devices', {
            headers: { Accept: 'application/json', Authorization: 'Bearer ' + reconcileToken },
          }, { timeoutMs: 6000, attempts: 1 })
          if (cloudListRes.ok) {
            const cloudList = await cloudListRes.json().catch(() => null)
            const cloudDevices = (cloudList && cloudList.success && Array.isArray(cloudList.devices)) ? cloudList.devices : []
            const localRows = await db.agencyDevice.findMany({
              where: { deviceFingerprint: { not: null } },
              select: { id: true, agencyId: true, status: true, deviceFingerprint: true, deviceToken: true },
            })
            const localByFp = new Map(localRows.map((row) => [row.deviceFingerprint, row]))
            for (const cd of cloudDevices) {
              const fp = typeof cd.deviceFingerprint === 'string' && cd.deviceFingerprint ? cd.deviceFingerprint : null
              if (!fp) continue
              // 0.6.119 — never re-mirror a fingerprint the manager deleted
              // on this machine (the reconcile used to resurrect ghosts).
              if (deviceTombstones.isDeviceTombstoned(fp)) continue
              const local = localByFp.get(fp)
              const nowR = new Date()
              if (!local) {
                // (1) missing locally → mirror the cloud-paired row.
                try {
                  const createdRow = await db.agencyDevice.create({
                    data: {
                      agencyId,
                      name: String(cd.name || 'Device').slice(0, 100),
                      type: DEVICE_TYPES.includes(cd.type) ? cd.type : 'APP',
                      status: DEVICE_STATUSES.includes(cd.status) ? cd.status : 'ONLINE',
                      connectionType: CONNECTION_TYPES.includes(cd.connectionType) ? cd.connectionType : 'LAN',
                      deviceToken: typeof cd.deviceToken === 'string' && cd.deviceToken ? cd.deviceToken : undefined,
                      deviceFingerprint: fp,
                      ipAddress: typeof cd.ipAddress === 'string' && cd.ipAddress ? cd.ipAddress : null,
                      port: Number.isInteger(cd.port) ? cd.port : null,
                      branchId: typeof cd.branchId === 'string' && cd.branchId ? cd.branchId : null,
                      appVersion: typeof cd.appVersion === 'string' && cd.appVersion ? cd.appVersion : null,
                      screenLayout: SCREEN_LAYOUTS.includes(cd.screenLayout) ? cd.screenLayout : undefined,
                      lastHeartbeatAt: cd.lastHeartbeatAt ? new Date(cd.lastHeartbeatAt) : nowR,
                      statusChangedAt: nowR,
                      connectedAt: cd.connectedAt ? new Date(cd.connectedAt) : nowR,
                    },
                  })
                  broadcastSafe('agency-device:connected', { agencyId, deviceId: createdRow.id, deviceName: createdRow.name, deviceType: createdRow.type, reconciled: true, via: 'registered-list-reconcile' })
                  deviceEvents.deviceEvent('pairing_reconciled', 'Cloud-paired device mirrored into the local registry: ' + (createdRow.name || fp), { deviceId: createdRow.id, deviceName: createdRow.name, deviceType: createdRow.type, status: createdRow.status })
                } catch (mkErr) {
                  if (diagLog) diagLog('AGENCY-DEVICE registered-reconcile create skipped: ' + (mkErr && mkErr.message))
                }
              } else if (!local.agencyId) {
                // (2) local orphan the cloud shows paired with THIS agency → settle
                // (adopt the canonical token so cross-store commands keep working).
                const settleData = {
                  agencyId,
                  status: DEVICE_STATUSES.includes(cd.status) ? cd.status : 'ONLINE',
                  statusChangedAt: nowR,
                  lastHeartbeatAt: nowR,
                }
                if (typeof cd.deviceToken === 'string' && cd.deviceToken && cd.deviceToken !== local.deviceToken) settleData.deviceToken = cd.deviceToken
                await db.agencyDevice.update({ where: { id: local.id }, data: settleData }).catch(() => null)
                broadcastSafe('agency-device:connected', { agencyId, deviceId: local.id, deviceName: cd.name, deviceType: cd.type, reconciled: true, via: 'registered-list-reconcile' })
                deviceEvents.deviceEvent('pairing_reconciled', 'Cloud-paired orphan settled from the registered-list reconcile: ' + (cd.name || fp), { deviceId: local.id, deviceName: cd.name, status: settleData.status })
              } else if (local.agencyId === agencyId && cd.status === 'ONLINE' && local.status !== 'ONLINE') {
                // (3) known device the cloud sees ONLINE but this store shows
                // stale (PAIRING/OFFLINE) → bring it up. Never downgrade: a
                // local ONLINE always wins (the heartbeat owns liveness here).
                await db.agencyDevice.update({
                  where: { id: local.id },
                  data: { status: 'ONLINE', statusChangedAt: nowR, lastHeartbeatAt: nowR },
                }).catch(() => null)
                deviceEvents.deviceEvent('pairing_reconciled', 'Stale device row brought ONLINE from the cloud registry: ' + (cd.name || fp), { deviceId: local.id, deviceName: cd.name, status: 'ONLINE' })
              }
            }
          }
        }
      } catch (reconcileErr) {
        if (diagLog) diagLog('AGENCY-DEVICE registered-list reconcile skipped: ' + (reconcileErr && reconcileErr.message))
      }

      const status = c.req.query('status')
      const type = c.req.query('type')
      const where = { agencyId }
      if (status) where.status = status
      if (type) where.type = type
      let devices = await db.agencyDevice.findMany({
        where,
        select: DEVICE_SELECT_FIELDS,
        orderBy: { createdAt: 'desc' },
      })
      devices = await attachBranches(db, devices)
      // ── 0.6.115 — ONE ROW PER PHYSICAL DEVICE (legacy duplicate collapse) ──
      // Legacy pairing bugs could leave two rows with the same fingerprint in
      // one agency ("phone" + "kiosk mode" for one tablet). Collapse to the
      // newest row — display-only, ids stay valid for actions.
      const seenListFps = new Set()
      devices = devices.filter((d) => {
        const fp = typeof d.deviceFingerprint === 'string' && d.deviceFingerprint
        if (!fp) return true
        const key = fp.toLowerCase()
        if (seenListFps.has(key)) return false
        seenListFps.add(key)
        return true
      })
      // M7: parse JSON string fields before returning
      const parsedDevices = devices.map((d) => ({
        ...d,
        displaySettings: parseJSON(d.displaySettings),
        printerConfig: parseJSON(d.printerConfig),
      }))
      return c.json({ success: true, devices: parsedDevices })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE list error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load devices' }, 500)
    }
  })

  // POST / — Create a new device (kiosk/TV)
  app.post('/api/agency-devices', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const body = await c.req.json().catch(() => ({}))
      const v = validateCreateDevice(body)
      if (!v.ok) {
        return c.json({ success: false, error: 'Invalid input', details: v.issues }, 400)
      }
      const data = v.data
      // Generate a unique pairing code
      let pairingCode = generatePairingCode()
      let attempts = 0
      while (attempts < 10) {
        const existing = await db.agencyDevice.findUnique({ where: { pairingCode } })
        if (!existing) break
        pairingCode = generatePairingCode()
        attempts++
      }
      // Device token — returned ONLY on creation
      const deviceToken = crypto.randomBytes(32).toString('hex')
      const device = await db.agencyDevice.create({
        data: {
          agencyId,
          name: data.name,
          nameAr: data.nameAr,
          nameFr: data.nameFr,
          type: data.type,
          status: 'OFFLINE',
          connectionType: data.connectionType,
          ipAddress: data.ipAddress,
          port: data.port,
          pairingCode,
          deviceToken,
          autoDiscovery: data.autoDiscovery,
          displaySettings: JSON.stringify(data.displaySettings),
          printerConfig: JSON.stringify(data.printerConfig),
          screenLayout: data.screenLayout,
          branchId: data.branchId,
          serviceFilter: data.serviceFilter,
        },
        select: DEVICE_SELECT_FIELDS,
      })
      broadcastSafe('device:registered', { agencyId, deviceId: device.id, deviceName: device.name, deviceType: device.type })
      return c.json({ success: true, device, deviceToken })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE create error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to create device' }, 500)
    }
  })

  // GET /:id — Device detail
  app.get('/api/agency-devices/:id', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      let device = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
        select: DEVICE_SELECT_FIELDS,
      })
      if (!device) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      const [withBranch] = await attachBranches(db, [device])
      device = withBranch
      return c.json({
        success: true,
        device: {
          ...device,
          displaySettings: parseJSON(device.displaySettings),
          printerConfig: parseJSON(device.printerConfig),
        },
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE get error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load device' }, 500)
    }
  })

  // PATCH /:id — Update a device
  app.patch('/api/agency-devices/:id', authMiddleware, async (c) => {
    const db = c.get('db')
    const user = c.get('user')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const body = await c.req.json().catch(() => ({}))
      const v = validateUpdateDevice(body)
      if (!v.ok) {
        return c.json({ success: false, error: 'Invalid input', details: v.issues }, 400)
      }
      const data = v.data
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      const updateData = {}
      if (data.name !== undefined) updateData.name = data.name
      if (data.nameAr !== undefined) updateData.nameAr = data.nameAr
      if (data.nameFr !== undefined) updateData.nameFr = data.nameFr
      if (data.type !== undefined) updateData.type = data.type
      if (data.status !== undefined) {
        updateData.status = data.status
        updateData.statusChangedAt = new Date()
      }
      if (data.connectionType !== undefined) updateData.connectionType = data.connectionType
      if (data.ipAddress !== undefined) updateData.ipAddress = data.ipAddress
      if (data.port !== undefined) updateData.port = data.port
      if (data.autoDiscovery !== undefined) updateData.autoDiscovery = data.autoDiscovery
      if (data.screenLayout !== undefined) updateData.screenLayout = data.screenLayout
      if (data.serviceFilter !== undefined) updateData.serviceFilter = data.serviceFilter
      if (data.appVersion !== undefined) updateData.appVersion = data.appVersion
      if (data.offlineCapable !== undefined) updateData.offlineCapable = data.offlineCapable
      if (data.branchId !== undefined) updateData.branchId = data.branchId
      if (data.displaySettings !== undefined) updateData.displaySettings = JSON.stringify(data.displaySettings)
      if (data.printerConfig !== undefined) updateData.printerConfig = JSON.stringify(data.printerConfig)
      const device = await db.agencyDevice.update({
        where: { id: existing.id },
        data: updateData,
        select: DEVICE_SELECT_FIELDS,
      })
      // Auto-create CONFIG_UPDATE command when settings change on an ONLINE device
      const configChanged = data.displaySettings !== undefined || data.printerConfig !== undefined
      if (configChanged && existing.status === 'ONLINE') {
        await db.deviceCommand.create({
          data: {
            deviceId: existing.id,
            type: 'CONFIG_UPDATE',
            payload: JSON.stringify({
              displaySettings: data.displaySettings !== undefined ? data.displaySettings : undefined,
              printerConfig: data.printerConfig !== undefined ? data.printerConfig : undefined,
              screenLayout: data.screenLayout !== undefined ? data.screenLayout : undefined,
              serviceFilter: data.serviceFilter !== undefined ? data.serviceFilter : undefined,
            }),
            status: 'PENDING',
          },
        })
      }
      broadcastSafe('agency-device:updated', { agencyId, deviceId: existing.id })
      broadcastSafe('device:status-changed', { agencyId, deviceId: existing.id, status: device.status })
      return c.json({ success: true, device })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE patch error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to update device' }, 500)
    }
  })

  // DELETE /:id — Delete a device (+ its commands)
  // 0.6.119 — GHOST FIX: the deletion now also (a) tombstones the device
  // fingerprint so discover-register / public-register can never mint the row
  // again, and (b) lifts the deletion to the CLOUD store (best-effort) so a
  // kiosk registering against the cloud hits the same wall. The tombstone is
  // lifted automatically when the device is genuinely re-paired, or manually
  // via POST /tombstones/clear ("allow re-discovery" in the manager UI).
  app.delete('/api/agency-devices/:id', authMiddleware, async (c) => {
    const db = c.get('db')
    const user = c.get('user')
    try {
      const whereClause = { id: c.req.param('id') }
      if (user && user.agencyId) whereClause.agencyId = user.agencyId
      const existing = await db.agencyDevice.findFirst({ where: whereClause })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      await db.deviceCommand.deleteMany({ where: { deviceId: existing.id } })
      await db.agencyDevice.delete({ where: { id: existing.id } })
      broadcastSafe('agency-device:disconnected', {
        agencyId: existing.agencyId || 'system',
        deviceId: existing.id,
        deviceName: existing.name,
        deviceType: existing.type,
      })
      if (existing.deviceFingerprint) {
        deviceTombstones.addDeviceTombstone(existing.deviceFingerprint, {
          name: existing.name,
          type: existing.type,
          ipAddress: existing.ipAddress,
          agencyId: existing.agencyId,
        })
      }
      let cloudDeleted = false
      if (existing.deviceFingerprint && typeof ctx.getSessionToken === 'function' && typeof ctx.cloudFetch === 'function') {
        try {
          const token = ctx.getSessionToken()
          if (token) {
            const cloudRes = await ctx.cloudFetch('/api/agency-devices/delete-by-fingerprint', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
              body: JSON.stringify({ fingerprint: existing.deviceFingerprint }),
            }, { timeoutMs: 6000, attempts: 1 })
            cloudDeleted = !!(cloudRes && cloudRes.ok)
            // 0.6.124 — REVOCATION PROPAGATION: when the direct delete could
            // not land (cloud unreachable — the exact case where the deleted
            // kiosk kept operating against its still-valid cloud row), push
            // the whole local blocklist to the cloud merge route instead.
            // Idempotent server-side; the LAN status reporter also pushes it
            // every ~90s as a self-healing backstop.
            if (!cloudDeleted) {
              try {
                const syncRes = await ctx.cloudFetch('/api/agency-devices/tombstones/sync', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
                  body: JSON.stringify({ tombstones: deviceTombstones.listDeviceTombstones().slice(0, 500) }),
                }, { timeoutMs: 6000, attempts: 1 })
                if (diagLog) diagLog('AGENCY-DEVICE delete tombstone-sync fallback applied: ' + !!(syncRes && syncRes.ok))
              } catch { /* offline — the periodic reporter retries later */ }
            }
          }
        } catch { /* offline — the local tombstone still blocks locally */ }
      }
      return c.json({ success: true, tombstoned: !!existing.deviceFingerprint, cloudDeleted })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE delete error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to delete device' }, 500)
    }
  })

  // POST /tombstones/clear — "Allow re-discovery": lift the deleted-device
  // blocklist for one fingerprint (manager UI action on the unpaired strip).
  // Also cleared on the cloud store when reachable.
  app.post('/api/agency-devices/tombstones/clear', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const fp = typeof body.fingerprint === 'string' ? body.fingerprint.trim().slice(0, 200) : ''
      if (!fp) return c.json({ success: false, error: 'fingerprint required' }, 400)
      const cleared = deviceTombstones.clearDeviceTombstone(fp)
      let cloudCleared = false
      if (typeof ctx.getSessionToken === 'function' && typeof ctx.cloudFetch === 'function') {
        try {
          const token = ctx.getSessionToken()
          if (token) {
            const res = await ctx.cloudFetch('/api/agency-devices/tombstones/clear', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
              body: JSON.stringify({ fingerprint: fp }),
            }, { timeoutMs: 6000, attempts: 1 })
            cloudCleared = !!(res && res.ok)
          }
        } catch { /* offline — local clear already applied */ }
      }
      return c.json({ success: true, cleared, cloudCleared })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE tombstone clear error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to clear tombstone' }, 500)
    }
  })

  // POST /:id/pair — (re)generate pairing credentials, status → PAIRING
  app.post('/api/agency-devices/:id/pair', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      let pairingCode = generatePairingCode()
      let attempts = 0
      while (attempts < 10) {
        const dupe = await db.agencyDevice.findUnique({ where: { pairingCode } })
        if (!dupe) break
        pairingCode = generatePairingCode()
        attempts++
      }
      const deviceToken = crypto.randomBytes(32).toString('hex')
      const device = await db.agencyDevice.update({
        where: { id: existing.id },
        data: {
          pairingCode,
          deviceToken,
          status: 'PAIRING',
          statusChangedAt: new Date(),
        },
        select: DEVICE_SELECT_FIELDS,
      })
      // 0.6.88 — device event stream: pairing initiated (credentials issued).
      deviceEvents.deviceEvent('pair_started', `Pairing initiated for ${existing.name || existing.id} — new pairing code issued`, { deviceId: existing.id, deviceName: existing.name, deviceType: existing.type, agencyId, status: 'PAIRING' })
      return c.json({ success: true, pairingCode: device.pairingCode, deviceToken })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE pair error: ' + (err && err.message))
      // 0.6.88 — device event stream: pair attempt crashed.
      deviceEvents.deviceEvent('pair_failed', `Pair attempt failed: ${err && err.message ? String(err.message).slice(0, 150) : 'unknown error'}`, { deviceId: c.req.param('id'), agencyId }, 'error')
      return c.json({ success: false, error: 'Failed to initiate pairing' }, 500)
    }
  })

  // POST /:id/connect — Mark device connected (manual staff action)
  app.post('/api/agency-devices/:id/connect', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      const now = new Date()
      const device = await db.agencyDevice.update({
        where: { id: existing.id },
        data: {
          status: 'ONLINE',
          statusChangedAt: now,
          connectedAt: existing.connectedAt || now,
        },
        select: DEVICE_SELECT_FIELDS,
      })
      broadcastSafe('agency-device:connected', { agencyId, deviceId: device.id, deviceName: device.name })
      broadcastSafe('device:online', { agencyId, deviceId: device.id })
      // 0.6.88 — device event stream: manual connect.
      deviceEvents.deviceEvent('connect_success', `Device marked connected: ${device.name || device.id}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyId, status: 'ONLINE' })
      return c.json({ success: true, device })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE connect error: ' + (err && err.message))
      // 0.6.88 — device event stream: connect crashed.
      deviceEvents.deviceEvent('connect_failed', `Connect failed: ${err && err.message ? String(err.message).slice(0, 150) : 'unknown error'}`, { deviceId: c.req.param('id'), agencyId }, 'error')
      return c.json({ success: false, error: 'Failed to connect device' }, 500)
    }
  })

  // POST /:id/disconnect — Mark device disconnected (manual staff action)
  app.post('/api/agency-devices/:id/disconnect', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      const device = await db.agencyDevice.update({
        where: { id: existing.id },
        data: {
          status: 'OFFLINE',
          statusChangedAt: new Date(),
        },
        select: DEVICE_SELECT_FIELDS,
      })
      broadcastSafe('agency-device:disconnected', { agencyId, deviceId: device.id, deviceName: device.name })
      // 0.6.88 — device event stream: manual disconnect.
      deviceEvents.deviceEvent('disconnect', `Device disconnected: ${device.name || device.id}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyId, status: 'OFFLINE' })
      return c.json({ success: true, device })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE disconnect error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to disconnect device' }, 500)
    }
  })

  // POST /:id/unpair — Detach from the agency, invalidate credentials
  app.post('/api/agency-devices/:id/unpair', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const deviceId = c.req.param('id')
      const existing = await db.agencyDevice.findFirst({
        where: { id: deviceId, agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      if (!existing.agencyId) {
        return c.json({ success: false, error: 'Device is not paired with any agency' }, 400)
      }
      // FORCE_DISCONNECT so a live kiosk drops immediately via heartbeat
      await db.deviceCommand.create({
        data: {
          deviceId: existing.id,
          type: 'FORCE_DISCONNECT',
          payload: JSON.stringify({ reason: 'unpaired_by_admin', agencyName: existing.name }),
          status: 'PENDING',
          ttl: 300,
        },
      })
      const device = await db.agencyDevice.update({
        where: { id: deviceId },
        data: {
          agencyId: null,
          branchId: null,
          status: 'OFFLINE',
          deviceToken: null,
          pairingCode: null,
          statusChangedAt: new Date(),
          connectedAt: null,
        },
        select: DEVICE_SELECT_FIELDS,
      })
      broadcastSafe('agency-device:disconnected', {
        agencyId,
        deviceId: existing.id,
        deviceName: existing.name,
        deviceType: existing.type,
        reason: 'unpaired',
      })
      // 0.6.88 — device event stream: device unlinked from the agency.
      deviceEvents.deviceEvent('unpair', `Device unpaired: ${existing.name || existing.id} (credentials invalidated)`, { deviceId: existing.id, deviceName: existing.name, deviceType: existing.type, agencyId, status: 'OFFLINE' })
      return c.json({ success: true, device })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE unpair error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to unpair device' }, 500)
    }
  })

  // POST /:id/reboot — Send REBOOT command
  app.post('/api/agency-devices/:id/reboot', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      const command = await db.deviceCommand.create({
        data: { deviceId: existing.id, type: 'REBOOT', payload: '{}', status: 'PENDING' },
      })
      broadcastSafe('agency-device:updated', { agencyId, deviceId: existing.id })
      return c.json({ success: true, command })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE reboot error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to send reboot command' }, 500)
    }
  })

  // POST /:id/refresh — Send REFRESH command
  app.post('/api/agency-devices/:id/refresh', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      const command = await db.deviceCommand.create({
        data: { deviceId: existing.id, type: 'REFRESH', payload: '{}', status: 'PENDING' },
      })
      broadcastSafe('agency-device:updated', { agencyId, deviceId: existing.id })
      return c.json({ success: true, command })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE refresh error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to send refresh command' }, 500)
    }
  })

  // POST /:id/cast — Cast the board to a REGISTERED TV directly (0.6.96).
  // Sends one CAST_URL command over the device command channel — the TV's
  // BLASTI board app navigates to the board URL. Live board, LAN-direct,
  // no browser, works offline through the local store.
  app.post('/api/agency-devices/:id/cast', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      if (!['TV', 'DISPLAY', 'KIOSK'].includes(existing.type)) {
        return c.json({ success: false, error: `Casting applies to TV/DISPLAY devices (this is a ${existing.type})` }, 400)
      }
      const body = await c.req.json().catch(() => ({}))
      // 0.6.119 — the registered device's stored screen template rides the
      // CAST_URL command, so "Cast" from a registered TV card opens the
      // design chosen in the device form (Screen style).
      let url = buildLanTvBoardUrl(agencyId, tvLayoutUrlParam(existing.screenLayout))
      if (typeof body.url === 'string' && /^https?:\/\//.test(body.url)) url = body.url
      const command = await db.deviceCommand.create({
        data: {
          deviceId: existing.id,
          type: 'CAST_URL',
          payload: JSON.stringify({ url, agencyId }),
          status: 'PENDING',
          ttl: 300,
        },
      })
      broadcastSafe('agency-device:updated', { agencyId, deviceId: existing.id })
      deviceEvents.deviceEvent('cast_sent', `Board cast sent to ${existing.name || existing.id} (CAST_URL)`, { deviceId: existing.id, deviceName: existing.name, deviceType: existing.type, agencyId, sessionId: command.id })
      return c.json({ success: true, command, url, message: `Cast sent to ${existing.name || 'TV'}` })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE cast-to-device error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to send cast command' }, 500)
    }
  })

  // POST /:id/command — Send a custom command
  app.post('/api/agency-devices/:id/command', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      const body = await c.req.json().catch(() => ({}))
      const v = validateSendCommand(body)
      if (!v.ok) {
        return c.json({ success: false, error: 'Invalid input', details: v.issues }, 400)
      }
      const command = await db.deviceCommand.create({
        data: {
          deviceId: existing.id,
          type: v.data.type,
          payload: JSON.stringify(v.data.payload == null ? {} : v.data.payload),
          status: 'PENDING',
          ttl: v.data.ttl == null ? 300 : v.data.ttl,
        },
      })
      broadcastSafe('agency-device:updated', { agencyId, deviceId: existing.id })
      return c.json({ success: true, command })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE command error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to send command' }, 500)
    }
  })

  // GET /:id/commands — Command history for a device
  app.get('/api/agency-devices/:id/commands', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const deviceId = c.req.param('id')
      const device = await db.agencyDevice.findFirst({
        where: { id: deviceId, agencyId },
        select: { id: true },
      })
      if (!device) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      const statusFilter = c.req.query('status')
      const where = { deviceId }
      if (statusFilter) where.status = statusFilter
      const commands = await db.deviceCommand.findMany({
        where,
        orderBy: { createdAt: 'desc' },
      })
      return c.json({ success: true, commands })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE commands list error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load commands' }, 500)
    }
  })

  // POST /:id/pairing-request — Ask an unpaired (broadcasting) device to pair
  app.post('/api/agency-devices/:id/pairing-request', authMiddleware, async (c) => {
    const db = c.get('db')
    const user = c.get('user')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    // 0.6.112 — absent DB answers 503 (retryable), never a bare 500.
    if (!db) return c.json({ success: false, error: 'Local database not ready', code: 'DB_NOT_READY' }, 503)
    try {
      const deviceId = c.req.param('id')
      const device = await withDbRetry(() => db.agencyDevice.findUnique({
        where: { id: deviceId },
        // 0.6.101 — deviceFingerprint selected: the socket push and the cloud
        // relay both key the delivery on the device's stable identity.
        // 0.6.117 — port selected: the LAN HTTP offer leg needs the target's
        // discovered API port.
        select: { id: true, name: true, type: true, status: true, agencyId: true, lastHeartbeatAt: true, deviceFingerprint: true, deviceToken: true, ipAddress: true, port: true, connectionType: true },
      }))
      if (!device) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      if (device.agencyId) {
        return c.json({ success: false, error: 'Device is already paired with an agency' }, 409)
      }
      if (device.status !== 'PAIRING') {
        return c.json({ success: false, error: `Device is not in PAIRING status (current: ${device.status})` }, 409)
      }
      // 0.6.95 — widened 90s → 10min (mirrors the cloud fix): the kiosk
      // beats every 30s but may skip a beat inside the server's dedupe
      // window; the PAIRING_REQUEST command TTL (10 min) bounds delivery.
      const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000)
      if (!device.lastHeartbeatAt || device.lastHeartbeatAt < tenMinAgo) {
        return c.json({ success: false, error: 'Device is not currently online' }, 400)
      }
      const agency = await withDbRetry(() => db.agency.findUnique({
        where: { id: agencyId },
        select: { id: true, name: true, nameAr: true, nameFr: true },
      }))
      if (!agency) {
        return c.json({ success: false, error: 'Agency not found' }, 404)
      }
      // 0.7.16 (F-1, cloud D1 parity): nonce replaces the raw token in the
      // socket delivery; the token stays server-side, redeemable once.
      const adoptionNonce = require('crypto').randomBytes(16).toString('hex')
      const command = await withDbRetry(() => db.deviceCommand.create({
        data: {
          deviceId,
          type: 'PAIRING_REQUEST',
          payload: JSON.stringify({
            agencyId: agency.id,
            agencyName: agency.name,
            agencyNameAr: agency.nameAr,
            agencyNameFr: agency.nameFr,
            sentBy: user.id,
            sentByName: user.fullName || user.username,
            adoptionNonce,
          }),
          status: 'PENDING',
          ttl: 600,
        },
      }))
      broadcastSafe('agency-device:pairing-request', {
        agencyId: agency.id,
        deviceId: device.id,
        deviceName: device.name,
        commandId: command.id,
        agencyName: agency.name,
      })
      // 0.6.101 — INSTANT delivery into the waiting device's pre-pairing room
      // (same channel + payload shape as pairing-request-by-identity above).
      // 0.7.16 (F-1): nonce delivery — the raw row token never rides the
      // open pairing-wait rooms again.
      broadcastSafe('pairing-request', {
        id: command.id,
        agencyId: agency.id,
        agencyName: agency.name,
        agencyNameAr: agency.nameAr,
        agencyNameFr: agency.nameFr,
        sentByName: user.fullName || user.username,
        deviceId: device.id,
        fingerprint: device.deviceFingerprint || undefined,
        adoptionNonce,
        sentAt: command.createdAt,
      })
      // ── 0.6.117 — LAN DELIVERY LEGS (the "pairing request does not reach
      // other pc devices" root-cause fix): this route used to write the
      // command ONLY into THIS manager's store — a PC/kiosk waiting on its
      // OWN local API never saw it (the two-stores bug the by-identity route
      // fixed for scan cards in 0.6.106). The unpaired-strip route now
      // delivers device-to-device the SAME way:
      //   (1) UDP :3082 unicast — ACKed by phones (Android plugin) AND PCs
      //       (lib/pairing-offer-udp-receiver, new in 0.6.117).
      //   (2) LAN HTTP DIRECT — POST the offer straight to the target's
      //       /api/agency-devices/public/pairing-offer, with a 3080 fallback
      //       when the stored port is stale (a scan card's port can point at
      //       an unrelated web service the scanner fingerprinted).
      // The cloud relay below stays the ONLY channel for devices with no LAN
      // address, and it keeps the connection-mode gate.
      const managerIpP = typeof ctx.getLanIp === 'function' ? ctx.getLanIp() : null
      const managerPortP = (typeof ctx.getHttpPort === 'function' && ctx.getHttpPort()) || 3080
      const offerTypeP = device.type === 'TV' ? 'TV'
        : device.type === 'KIOSK' ? 'KIOSK'
          : device.type === 'PRINTER' ? 'PRINTER'
            : device.type === 'PHONE' ? 'PHONE'
              : 'APP'
      const offerPayloadP = {
        fingerprint: device.deviceFingerprint || undefined,
        deviceName: device.name || undefined,
        deviceType: offerTypeP === 'APP' ? 'desktop' : offerTypeP.toLowerCase(),
        adoptionNonce,
        managerIp: managerIpP || undefined,
        managerPort: managerPortP,
        commandId: command.id,
        agencyId: agency.id,
        agencyName: agency.name,
        agencyNameAr: agency.nameAr || undefined,
        agencyNameFr: agency.nameFr || undefined,
        sentByName: user.fullName || user.username,
        sentAt: command.createdAt,
      }
      const targetIpP = device.ipAddress
      const udpTaskP = targetIpP
        ? sendPairingOfferUdp(targetIpP, offerPayloadP).catch(() => false)
        : Promise.resolve(false)
      const lanTaskP = targetIpP
        ? (async () => {
            const portsP = [...new Set([Number(device.port) > 0 ? Number(device.port) : 3080, 3080])]
            for (const p of portsP) {
              try {
                const ctlP = new AbortController()
                const timerP = setTimeout(() => ctlP.abort(), 1500)
                const resP = await fetch(`http://${targetIpP}:${p}/api/agency-devices/public/pairing-offer`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(offerPayloadP),
                  signal: ctlP.signal,
                })
                clearTimeout(timerP)
                const dataP = await resP.json().catch(() => null)
                if (dataP && dataP.alreadyPaired && dataP.pairing
                    && String((dataP.pairing.agencyId || '')) === String(agency.id)) {
                  // 0.6.117 — already-paired reconcile (mirrors the
                  // by-identity route): our orphan row missed its accept
                  // callback at some point — settle it here so the pair is
                  // visible without any re-pairing round-trip.
                  try {
                    const nowP = new Date()
                    await db.agencyDevice.update({
                      where: { id: device.id },
                      data: {
                        agencyId: agency.id,
                        status: 'ONLINE',
                        statusChangedAt: nowP,
                        connectedAt: nowP,
                        lastHeartbeatAt: nowP,
                      },
                    })
                    broadcastSafe('agency-device:connected', { agencyId: agency.id, deviceId: device.id, deviceName: device.name, reconciled: true, via: 'id-pairing-offer-response' })
                    return 'reconciled'
                  } catch { /* fall through to the plain result */ }
                }
                if (dataP && dataP.success) return true
                // A 4xx/5xx that the target understood — a second port on the
                // same host will not answer better UNLESS this was a wrong-port
                // hit (404/no BLASTI API). Continue to the fallback port.
              } catch { /* try the next port */ }
            }
            return false
          })()
        : Promise.resolve(false)
      const [udpOfferP, lanOfferP] = await Promise.all([udpTaskP, lanTaskP])
      if (udpOfferP) {
        deviceEvents.deviceEvent('pairing_delivered_lan', `Pairing offer delivered DEVICE-TO-DEVICE over the LAN (UDP ack) to ${device.name} @ ${targetIpP}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyId: agency.id, status: 'DELIVERED' })
      }
      // 0.6.101 → 0.6.107 — cross-store relay ONLY for genuinely remote
      // devices. A LAN-discovered orphan (ipAddress set) must receive its
      // pairing request DEVICE-TO-DEVICE (it lives on this network, works
      // offline, and a cloud landing would split the request across stores).
      // The relay fires exclusively when the device has no LAN address.
      // 0.6.113 — LOCAL-ONLY mode: the relay NEVER fires (the cloud is not
      // part of the pairing protocol in this mode at all).
      if (!device.ipAddress && (await connectionMode.isCloudAllowed(db).catch(() => true))) {
        try {
          const token = typeof ctx.getSessionToken === 'function' ? ctx.getSessionToken() : null
          if (token && device.deviceFingerprint && typeof ctx.cloudFetch === 'function') {
            await ctx.cloudFetch('/api/agency-devices/discovery/pairing-request-by-identity', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
              body: JSON.stringify({
                fingerprint: device.deviceFingerprint,
                name: device.name || undefined,
                deviceType: device.type === 'TV' ? 'TV' : device.type === 'KIOSK' ? 'KIOSK' : 'APP',
              }),
            }, { timeoutMs: 6000, attempts: 1 })
          }
        } catch { /* relay is best-effort */ }
      }
      // 0.6.88 — device event stream: agency sent a pairing request to a kiosk.
      deviceEvents.deviceEvent('pairing_requested', `Pairing request sent to ${device.name} by ${user.fullName || user.username}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyId: agency.id, sessionId: command.id })
      return c.json({
        success: true,
        message: `Pairing request sent to ${device.name}`,
        commandId: command.id,
        delivery: {
          udpOffer: udpOfferP === true,
          lanOffer: lanOfferP === true || lanOfferP === 'reconciled',
          reconciled: lanOfferP === 'reconciled',
          needsApproval: true,
        },
      })
    } catch (err) {
      // 0.6.112 — safe detail in the 500 body (see pairing-request-by-identity).
      if (diagLog) diagLog('AGENCY-DEVICE pairing-request error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to send pairing request', detail: safeDbDetail(err), code: (err && err.code) || undefined }, 500)
    }
  })

  // POST /:id/kiosk-credentials — Return existing credentials or create them
  app.post('/api/agency-devices/:id/kiosk-credentials', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      if (existing.pairingCode && existing.deviceToken) {
        return c.json({
          success: true,
          pairingCode: existing.pairingCode,
          deviceToken: existing.deviceToken,
          regenerated: false,
        })
      }
      let pairingCode = generatePairingCode()
      let attempts = 0
      while (attempts < 10) {
        const dupe = await db.agencyDevice.findUnique({ where: { pairingCode } })
        if (!dupe) break
        pairingCode = generatePairingCode()
        attempts++
      }
      const deviceToken = crypto.randomBytes(32).toString('hex')
      await db.agencyDevice.update({
        where: { id: existing.id },
        data: {
          pairingCode,
          deviceToken,
          status: existing.status === 'DISABLED' ? 'OFFLINE' : existing.status,
        },
      })
      // 0.6.88 — device event stream: kiosk credentials issued.
      deviceEvents.deviceEvent('kiosk_credentials_issued', `Kiosk credentials generated for ${existing.name || existing.id}`, { deviceId: existing.id, deviceName: existing.name, deviceType: existing.type, agencyId })
      return c.json({ success: true, pairingCode, deviceToken, regenerated: true })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk-credentials error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to get kiosk credentials' }, 500)
    }
  })

  // POST /:id/kiosk-credentials/regenerate — Force-regenerate credentials
  app.post('/api/agency-devices/:id/kiosk-credentials/regenerate', authMiddleware, async (c) => {
    const db = c.get('db')
    const agencyId = requireAgencyId(c)
    if (!agencyId) return
    try {
      const existing = await db.agencyDevice.findFirst({
        where: { id: c.req.param('id'), agencyId },
      })
      if (!existing) {
        return c.json({ success: false, error: 'Device not found' }, 404)
      }
      let pairingCode = generatePairingCode()
      let attempts = 0
      while (attempts < 10) {
        const dupe = await db.agencyDevice.findUnique({ where: { pairingCode } })
        if (!dupe) break
        pairingCode = generatePairingCode()
        attempts++
      }
      const deviceToken = crypto.randomBytes(32).toString('hex')
      await db.agencyDevice.update({
        where: { id: existing.id },
        data: {
          pairingCode,
          deviceToken,
          status: 'PAIRING',
          statusChangedAt: new Date(),
        },
      })
      // 0.6.88 — device event stream: credentials force-regenerated.
      deviceEvents.deviceEvent('kiosk_credentials_issued', `Kiosk credentials FORCE-regenerated for ${existing.name || existing.id} (old tokens invalidated)`, { deviceId: existing.id, deviceName: existing.name, deviceType: existing.type, agencyId, status: 'PAIRING' })
      return c.json({ success: true, pairingCode, deviceToken, regenerated: true })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk-credentials regenerate error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to regenerate kiosk credentials' }, 500)
    }
  })

  // ═══ 0.6.96 — AUTO-CONNECT on detection (beacon-driven) ═════════════════
  // "After pairing the device becomes a registered device eligible for auto
  // connection when detected." The lan-authority UDP listener hears every
  // BLASTI beacon (desktop shells + phones in pairing standby); when the
  // announcing identity matches a PAIRED device of ANY stored agency
  // (deviceFingerprint == beacon uid, or same LAN IP) the device is flipped
  // ONLINE immediately — no operator action, no scan required.
  const beaconAutoConnectState = new Map() // ip → { deviceId, lastTouchAt }
  const autoConnectFromBeacon = async (rec) => {
    if (!rec || (!rec.ip && !rec.uid)) return
    const db = typeof getDb === 'function' ? getDb() : null
    if (!db) return
    try {
      const now = Date.now()
      const seen = beaconAutoConnectState.get(rec.ip)
      if (seen && now - seen.lastTouchAt < 60_000) return // throttle: one touch/minute per IP
      const fingerprint = rec.uid || rec.instanceId || null
      const candidates = await db.agencyDevice.findMany({
        where: { agencyId: { not: null }, status: { not: 'DISABLED' } },
        select: { id: true, name: true, type: true, status: true, agencyId: true, ipAddress: true, deviceFingerprint: true, port: true, connectedAt: true, appVersion: true },
        take: 300,
      })
      const match = candidates.find((d) =>
        (fingerprint && d.deviceFingerprint === fingerprint)
        || (rec.ip && d.ipAddress === rec.ip))
      if (!match) return
      const wasOffline = match.status !== 'ONLINE'
      const touchAt = new Date()
      await db.agencyDevice.update({
        where: { id: match.id },
        data: {
          status: 'ONLINE',
          statusChangedAt: wasOffline ? touchAt : undefined,
          lastHeartbeatAt: touchAt,
          connectedAt: match.connectedAt || touchAt,
          ...(rec.ip && match.ipAddress !== rec.ip ? { ipAddress: rec.ip } : {}),
          ...(rec.appVersion && match.appVersion !== rec.appVersion ? { appVersion: rec.appVersion.slice(0, 32) } : {}),
          ...(fingerprint && !match.deviceFingerprint ? { deviceFingerprint: fingerprint.slice(0, 200) } : {}),
        },
      })
      beaconAutoConnectState.set(rec.ip, { deviceId: match.id, lastTouchAt: now })
      if (beaconAutoConnectState.size > 200) beaconAutoConnectState.clear()
      if (wasOffline) {
        broadcastSafe('agency-device:connected', { agencyId: match.agencyId, deviceId: match.id, deviceName: match.name })
        broadcastSafe('device:online', { agencyId: match.agencyId, deviceId: match.id })
        deviceEvents.deviceEvent('device_online', `Auto-connected detected device: ${match.name || match.id} (beacon @ ${rec.ip})`, { deviceId: match.id, deviceName: match.name, deviceType: match.type, agencyId: match.agencyId, status: 'ONLINE' })
      }
    } catch { /* auto-connect is best-effort */ }
  }
  try {
    lanAuthority.onBlastiBeacon((rec) => { autoConnectFromBeacon(rec).catch(() => {}) })
  } catch { /* hook registration is best-effort */ }

  // ═══ 0.6.104 — KIOSK PUBLIC ROUTES (local-first) ═════════════════════════
  //
  // Device-side (kiosk/tablet) endpoints the kiosk webapp calls when it pins
  // its API base to THIS desktop (apps/web/src/lib/kiosk-lan-base.ts →
  // http://<desktop-ip>:3080). Served here, a kiosk walk-in is created in the
  // LOCAL store, the local realtime socket (local-realtime.js) pushes
  // queue:walk-in INSTANTLY to the desktop full-screen display, and the
  // canonical outbox (logDeterministicOutcome inside withOutboxTransaction)
  // replays the reservation to the cloud asynchronously — no more "every
  // kiosk request 404s locally, hits the cloud, and the desktop only sees it
  // after the 5s polling loop".
  //
  // PRECEDENCE NOTE: lib/device-board-routes.js (registered EARLIER in
  // index.js — it must precede this module so its static /device/pair and
  // /device/config routes are not shadowed by the dynamic /:id routes here)
  // serves some of these same paths in the current build, and Hono keeps the
  // FIRST registration. This in-module section keeps the management module
  // self-contained (builds without the board module) and carries the stricter
  // issuance discipline: withQueueWriteLock numbering, per-IP rate limiting
  // and COMPLETED command acks.
  //
  // 0.6.104-a POST /public/join-queue        — local walk-in ticket + outbox
  // 0.6.104-b GET  /public/agency?code=      — resolve agency by code
  // 0.6.104-c GET  /public/queue-status      — waiting/serving snapshot
  // 0.6.104-d POST /public/discover-register — orphan kiosk row + token
  // 0.6.104-e GET  /public/device-status     — pairing requests + agency ctx
  // 0.6.104-f POST /device/heartbeat         — presence + pending commands
  // 0.6.104-g POST /device/command/:id/ack   — COMPLETED (+ FORCE_DISCONNECT)
  // 0.6.104-h POST /device/accept-pairing    — bind + token adoption
  // 0.6.104-i POST /device/reject-pairing    — FAILED
  // 0.6.104-j POST /public/kiosk-auth        — pairing-code login
  //
  // All routes resolve the DB via getDb() (no staff session is involved) and
  // every optional subsystem (outbox, gates, realtime, logs) fails soft.

  const kioskLocalDb = () => {
    const db2 = typeof getDb === 'function' ? getDb() : null
    return db2
  }

  // ─── 0.6.104-a — POST /public/join-queue (local-first walk-in) ────────────
  // Contract mirrors the cloud route (apps/api/src/routes/agency-devices.ts):
  // body { agencyId, serviceId, customerName? } →
  //   { success, reservation: { ticketNumber, importToken, ... }, deviceId? }
  // with the SAME error strings the kiosk handles: 'Device not authorized for
  // this agency' (403), 'Queue is currently closed' / 'Queue is currently
  // paused' / 'Queue is full' (400), 'Service not found or inactive' (404).
  app.post('/api/agency-devices/public/join-queue', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      // 0.6.124 — REVOCATION ENFORCEMENT (field fault: "unpair/delete should
      // revoke device access but the kiosk can connect normally after been
      // deleted"). The old route let ANY caller join: an unauthenticated
      // request only had to pass the IP rate limit, and an authenticated
      // orphan (agencyId null — exactly what a kiosk becomes after the
      // manager deletes/unpairs its row) was silently AUTO-BOUND to the
      // requested agency. A deleted kiosk therefore kept issuing tickets
      // forever. Now a ticket may only be issued by a device row that STILL
      // exists in THIS store AND is paired to THIS agency — unpair/delete
      // cuts both the row and the service in the same stroke.
      const device = await kioskDeviceAuth(db, c)
      if (!device) {
        if (!kioskRateLimitOk(c)) {
          return c.json({ success: false, error: 'Too many requests — slow down' }, 429)
        }
        return c.json({
          success: false,
          error: 'Device not authenticated — this kiosk must be paired with the branch desktop before it can issue tickets',
          code: 'DEVICE_AUTH_REQUIRED',
        }, 401)
      }
      const body = await c.req.json().catch(() => ({}))
      const agencyId = typeof body.agencyId === 'string' ? body.agencyId : ''
      const serviceId = typeof body.serviceId === 'string' ? body.serviceId : ''
      const customerName = typeof body.customerName === 'string' ? body.customerName.slice(0, 100) : ''
      if (!agencyId) return c.json({ success: false, error: 'Agency ID is required' }, 400)
      if (!serviceId) return c.json({ success: false, error: 'Service ID is required' }, 400)

      // C1 — cross-agency guard (STRICT, no auto-bind): a device bound to
      // ANOTHER agency may never join this one, and an unpaired device
      // (agencyId null — deleted, unpaired, or freshly registered) must be
      // paired by the manager first. It stays discoverable in the unpaired
      // strip so the manager can approve it.
      if (agencyId !== device.agencyId) {
        return c.json({ success: false, error: 'Device not authorized for this agency', code: 'DEVICE_NOT_PAIRED' }, 403)
      }

      // Open / paused / full gates — the SAME helper the staff walk-in route
      // uses in index.js (exact cloud error strings). It returns null for
      // "may proceed" and "unknown agency" — the explicit lookups below yield
      // the 404s. Defensive .catch keeps a gate failure non-fatal.
      const gate = typeof checkQueueIssuanceGates === 'function'
        ? await Promise.resolve(checkQueueIssuanceGates(agencyId)).catch(() => null)
        : null
      if (gate) return c.json(gate.body, gate.status)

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

      const waitingCount = await db.reservation.count({ where: { agencyId, serviceId, status: 'WAITING' } })
      // 0.6.134 — offline ETA: the deterministic eta-core v2 engine (learned
      // local stats → ladder → conditional survival) replaces the naive
      // people×avg estimate; kioskSimpleEta stays the fallback whenever the
      // engine is unavailable (bundle missing, cold DB, internal error).
      let estimatedWait
      try {
        const localEta = await etaLocal.computeLocalEta(db, agencyId, { serviceId })
        const svcEta = localEta && localEta.available
          ? (localEta.services || []).find((s) => s.serviceId === serviceId)
          : null
        estimatedWait = (svcEta && Number.isFinite(svcEta.p90) && svcEta.p90 > 0)
          ? Math.max(1, svcEta.p90)
          : kioskSimpleEta(waitingCount, agency.averageServiceTime)
      } catch {
        estimatedWait = kioskSimpleEta(waitingCount, agency.averageServiceTime)
      }
      const walkInName = (customerName && customerName.trim()) || 'Anonymous'
      const joinedAt = new Date()

      // Issuance inside the branch queue write lock + outbox transaction —
      // the LOCAL walk-in pattern (index.js POST /api/agency/queue/walk-in):
      // the number cursor is read INSIDE the tx, displayNumber follows the
      // desktop's own walk-ins (`<prefix>00N` — NOT the cloud's per-service
      // numbering), and logDeterministicOutcome joins the SAME tx so the
      // canonical outbox row commits atomically with the ticket (the sync
      // engine then pushes the reservation to the cloud in the background).
      const queueLock = typeof withQueueWriteLock === 'function' ? withQueueWriteLock : (fn) => fn()
      const outboxTx = typeof withOutboxTransaction === 'function'
        ? withOutboxTransaction
        : (fn) => db.$transaction(fn)
      const created = await queueLock(() => outboxTx(async (tx) => {
        // Cheap re-check inside the lock (cloud parity — 'FULL' throw).
        const cnt = await tx.reservation.count({ where: { agencyId, status: { in: ['WAITING', 'CALLED'] } } })
        if (cnt >= agency.maxActiveReservations) throw new Error('FULL')
        const qsTx = await tx.queueSettings.findFirst({ where: { agencyId } })
        const nextNumber = ((qsTx && qsTx.lastIssuedNumber) || 0) + 1
        const displayNumber = `${service.prefix || 'A'}${String(nextNumber).padStart(3, '0')}`
        const row = await tx.reservation.create({
          data: {
            id: crypto.randomUUID(),
            agencyId,
            serviceId,
            userId: null,
            queueNumber: nextNumber,
            displayNumber,
            status: 'WAITING',
            estimatedWait,
            isWalkIn: true,
            walkInCustomerName: walkInName,
            joinedAt,
          },
        })
        // Keep the global issued-number cursor in lockstep (same transaction).
        if (qsTx) {
          await tx.queueSettings.update({ where: { id: qsTx.id }, data: { lastIssuedNumber: nextNumber } })
        } else {
          await tx.queueSettings.create({ data: { agencyId, lastIssuedNumber: nextNumber, currentServingNumber: 0, isPaused: false } })
        }
        // Outbox row joins THIS transaction — the sync engine replays the
        // create to the cloud (deterministic record-level push).
        if (typeof logDeterministicOutcome === 'function') {
          await logDeterministicOutcome('Reservation', row.id, 'create', row, null, { tx })
        }
        return row
      }))

      // QR import token (cloud-compatible HMAC) persisted on the reservation.
      let importToken = ''
      try {
        importToken = generateKioskImportToken(created.id, agencyId, walkInName)
        await db.reservation.update({ where: { id: created.id }, data: { importToken } })
      } catch (tokenErr) {
        if (diagLog) diagLog('AGENCY-DEVICE kiosk join import token failed: ' + (tokenErr && tokenErr.message))
      }

      const branchNames = await kioskBranchNames(db, device, agencyId)
      const position = waitingCount + 1
      const reservationPayload = {
        ...created,
        ticketNumber: created.displayNumber,
        importToken,
      }

      // INSTANT desktop update: broadcast = emitEvent +
      // broadcastLocalRealtime (index.js deps pass). The local realtime
      // router sends queue:* by payload.agencyId into the `agency:<id>` room
      // the desktop full-screen display joins (use-realtime → 127.0.0.1:3080)
      // — sub-second, no polling loop involved. The payload shape mirrors the
      // staff walk-in emit ({ agencyId, reservation }).
      broadcastSafe('queue:walk-in', {
        agencyId,
        reservation: reservationPayload,
        deviceId: device ? device.id : undefined,
      })

      // QUEUE event trail (the cloud logs its own copy when the outbox lands).
      try {
        require('./lib/queue-event').queueEvent(
          'ticket_created_kiosk',
          'Kiosk ticket ' + created.displayNumber + ' issued (local)',
          {
            agencyId,
            ticketId: created.id,
            ticketNumber: created.displayNumber,
            serviceId,
            serviceName: service.name,
            deviceId: device ? device.id : undefined,
            source: 'kiosk',
            status: 'WAITING',
          },
        )
      } catch { /* logging must never break the join */ }

      return c.json({
        success: true,
        reservation: {
          ...reservationPayload,
          agencyName: agency.name,
          agencyNameAr: agency.nameAr,
          agencyNameFr: agency.nameFr,
          branchName: branchNames.branchName,
          branchNameAr: branchNames.branchNameAr,
          branchNameFr: branchNames.branchNameFr,
          serviceName: service.name,
          serviceNameAr: service.nameAr,
          serviceNameFr: service.nameFr,
          method: 'WALK_IN',
          customerName: walkInName,
          estimatedWaitMinutes: estimatedWait,
          position,
          joinedAt: created.joinedAt,
        },
        deviceId: device ? device.id : null,
      }, 201)
    } catch (err) {
      if (err && err.message === 'FULL') {
        return c.json({ success: false, error: 'Queue is full' }, 400)
      }
      if (diagLog) diagLog('AGENCY-DEVICE kiosk join-queue error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to join queue' }, 500)
    }
  })

  // ─── 0.6.104-b — GET /public/agency?code= (resolve agency by code) ────────
  // Mirrors the cloud response: { success, agency{...}, services[...],
  // queueStats{...}, deviceId }. customCode is included (the kiosk uses it to
  // persist the agency code after pairing), plus currentlyServingList with
  // counter names for LAN displays. Accepts Authorization: Bearer
  // <deviceToken> and echoes back deviceId (cloud parity).
  app.get('/api/agency-devices/public/agency', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await kioskDeviceAuth(db, c)
      if (!device && !kioskRateLimitOk(c)) {
        return c.json({ success: false, error: 'Too many requests — slow down' }, 429)
      }
      const code = c.req.query('code')
      if (!code) return c.json({ success: false, error: 'Agency code is required' }, 400)
      // Cloud semantics: lookup by customCode (the branch code), id fallback
      // for local convenience — same order as /public/register.
      let agency = null
      try {
        agency = await db.agency.findUnique({ where: { customCode: code, isActive: true } })
      } catch { /* fall through to id lookup */ }
      if (!agency) {
        try { agency = await db.agency.findUnique({ where: { id: code, isActive: true } }) } catch { /* invalid id shape */ }
      }
      if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)

      const qs = await db.queueSettings.findFirst({
        where: { agencyId: agency.id },
        select: { isPaused: true },
        orderBy: { updatedAt: 'desc' },
      }).catch(() => null)
      const services = await db.service.findMany({
        where: { agencyId: agency.id, isActive: true },
        select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true, durationMinutes: true },
        orderBy: { createdAt: 'asc' },
      }).catch(() => [])
      const waiting = await db.reservation.count({ where: { agencyId: agency.id, status: 'WAITING' } }).catch(() => 0)
      const servingRows = await db.reservation.findMany({
        where: { agencyId: agency.id, status: { in: ['CALLED', 'SERVING'] } },
        select: { id: true, displayNumber: true, calledAt: true, counter: { select: { name: true } } },
        orderBy: { calledAt: 'desc' },
        take: 5,
      }).catch(() => [])
      const currentlyServingList = servingRows.map((r) => ({
        ticketNumber: r.displayNumber,
        counterName: r.counter ? r.counter.name : null,
      }))
      return c.json({
        success: true,
        agency: {
          id: agency.id, name: agency.name, nameAr: agency.nameAr, nameFr: agency.nameFr,
          category: agency.category, customCode: agency.customCode, logoUrl: agency.logoUrl,
          workingHoursStart: agency.workingHoursStart, workingHoursEnd: agency.workingHoursEnd,
          isQueueOpen: agency.isQueueOpen,
          isPaused: qs ? qs.isPaused : false,
        },
        // P2-10 parity: per-service duration wins over the agency average.
        services: services.map((s) => ({
          id: s.id, name: s.name, nameAr: s.nameAr, nameFr: s.nameFr, prefix: s.prefix,
          avgTime: (s.durationMinutes != null && s.durationMinutes > 0) ? s.durationMinutes : agency.averageServiceTime,
        })),
        queueStats: {
          waiting,
          currentServing: currentlyServingList.length > 0 ? currentlyServingList[0].ticketNumber : null,
          // 0.6.134 — engine-driven offline estimate (deterministic eta-core),
          // naive closed-form fallback. Best-effort: a failure keeps the old math.
          estimatedWait: await (async () => {
            try {
              const localEta = await etaLocal.computeLocalEta(db, agency.id, {})
              if (localEta && localEta.available) {
                const maxP90 = (localEta.services || []).reduce((acc, s) => Math.max(acc, Number.isFinite(s.p90) ? s.p90 : 0), 0)
                if (maxP90 > 0) return Math.round(maxP90)
              }
            } catch { /* fall through to the closed-form */ }
            return kioskSimpleEta(waiting, agency.averageServiceTime)
          })(),
          currentlyServingList,
        },
        deviceId: device ? device.id : null,
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk public/agency error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to resolve agency' }, 500)
    }
  })

  // ─── 0.6.104-c — GET /public/queue-status?agencyId= (kiosk status poll) ───
  // { success, totalWaiting, currentlyServing: [{ticketNumber, counterName}],
  //   totalEstimatedWait } — the exact shape refreshKioskStatus in
  // device-kiosk.tsx reads. totalEstimatedWait is the sum of the waiting
  // rows' ETA snapshots (0 when none carry one).
  app.get('/api/agency-devices/public/queue-status', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await kioskDeviceAuth(db, c)
      if (!device && !kioskRateLimitOk(c)) {
        return c.json({ success: false, error: 'Too many requests — slow down' }, 429)
      }
      const agencyId = c.req.query('agencyId')
      if (!agencyId) return c.json({ success: false, error: 'Agency ID is required' }, 400)
      const agency = await db.agency.findUnique({
        where: { id: agencyId, isActive: true },
        select: { id: true },
      })
      if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)
      const waitingRows = await db.reservation.findMany({
        where: { agencyId, status: 'WAITING' },
        select: { estimatedWait: true },
        orderBy: { joinedAt: 'asc' },
        take: 500,
      }).catch(() => [])
      const servingRows = await db.reservation.findMany({
        where: { agencyId, status: { in: ['CALLED', 'SERVING'] } },
        select: { id: true, displayNumber: true, calledAt: true, counter: { select: { name: true } } },
        orderBy: { calledAt: 'desc' },
        take: 20,
      }).catch(() => [])
      return c.json({
        success: true,
        totalWaiting: waitingRows.length,
        currentlyServing: servingRows.map((r) => ({
          ticketNumber: r.displayNumber,
          counterName: r.counter ? r.counter.name : null,
        })),
        totalEstimatedWait: waitingRows.reduce((sum, r) => sum + (Number(r.estimatedWait) || 0), 0),
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk queue-status error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load queue status' }, 500)
    }
  })

  // ─── 0.6.104-d — POST /public/discover-register (orphan kiosk row) ────────
  // "Wait for Discovery": creates an ORPHAN AgencyDevice (agencyId null,
  // status PAIRING) with a locally-minted deviceToken — the same token scheme
  // every local pairing flow uses (crypto.randomBytes(32).toString('hex')).
  // Re-registration with the same fingerprint re-issues the SAME row's token.
  app.post('/api/agency-devices/public/discover-register', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      if (!kioskRateLimitOk(c)) {
        return c.json({ success: false, error: 'Too many requests — slow down' }, 429)
      }
      const body = await c.req.json().catch(() => ({}))
      // PHONE included (0.6.102): a phone in kiosk standby may wait for
      // approval like any other shell. Default stays KIOSK.
      const deviceType = ['KIOSK', 'TV', 'DISPLAY', 'PRINTER', 'APP', 'PHONE'].includes(body.deviceType)
        ? body.deviceType
        : 'KIOSK'
      const connectionType = ['LAN', 'WIFI', 'CABLE', 'MANUAL'].includes(body.connectionType)
        ? body.connectionType
        : 'LAN'
      const deviceName = (typeof body.deviceName === 'string' && body.deviceName.trim())
        ? body.deviceName.trim().slice(0, 100)
        : 'BLASTI Kiosk'
      const deviceFingerprint = (typeof body.deviceFingerprint === 'string' && body.deviceFingerprint)
        ? body.deviceFingerprint.slice(0, 200)
        : null
      const appVersion = (typeof body.appVersion === 'string' && body.appVersion)
        ? body.appVersion.slice(0, 50)
        : null

      let existing = null
      if (deviceFingerprint) {
        try {
          // ── 0.6.115 — ONE ROW PER DEVICE (status-independent match) ──
          // The old filter `status: 'PAIRING'` minted a SECOND row whenever
          // the same physical phone re-announced after its row went OFFLINE
          // ("phone + kiosk shown as separate devices"). Match by fingerprint
          // regardless of status; unpaired rows win over paired ones.
          const candidates = await db.agencyDevice.findMany({
            where: { deviceFingerprint },
            orderBy: { createdAt: 'desc' },
            take: 5,
          })
          existing = candidates.find((d) => !d.agencyId) || candidates[0] || null
        } catch { /* non-fatal */ }
      }
      if (existing) {
        // 0.6.115 — ALWAYS refresh the row to the surface that is announcing
        // NOW (type/name/connection). The old code reused the row but left
        // the type untouched, so a kiosk surface over a PHONE row stayed
        // "PHONE" forever — the manager then "could not discover the kiosk".
        const now = new Date()
        const wasUnpaired = !existing.agencyId
        await db.agencyDevice.update({
          where: { id: existing.id },
          data: {
            type: deviceType,
            name: deviceName,
            connectionType,
            ...(deviceType === 'KIOSK' ? { screenLayout: 'SERVICE_SELECTOR', offlineCapable: true } : {}),
            ...(wasUnpaired && existing.status !== 'PAIRING'
              ? { status: 'PAIRING', statusChangedAt: now }
              : {}),
            ...(appVersion ? { appVersion } : {}),
            lastHeartbeatAt: now,
          },
        }).catch(() => null)
        let token = existing.deviceToken
        if (!token) {
          token = crypto.randomBytes(32).toString('hex')
          await db.agencyDevice.update({ where: { id: existing.id }, data: { deviceToken: token } }).catch(() => null)
        }
        return c.json({
          success: true,
          deviceToken: token,
          device: { id: existing.id, name: deviceName, type: deviceType, status: wasUnpaired ? 'PAIRING' : existing.status },
        })
      }

      const deviceToken = crypto.randomBytes(32).toString('hex')
      // ── 0.6.119 — GHOST GATE (discover-register) ──
      // A fingerprint the manager deliberately deleted never re-registers:
      // the kiosk's 10s waiting-mode retry would otherwise mint a fresh row
      // seconds after every delete (the cmwu9l…/cmwubl…/cmwubmn… batch
      // pattern). 409 + removed:true lets the kiosk clear its stored identity
      // and stop the retry loop.
      if (deviceFingerprint && deviceTombstones.isDeviceTombstoned(deviceFingerprint)) {
        return c.json({ success: false, error: 'DEVICE_REMOVED_BY_MANAGER', removed: true }, 409)
      }
      const row = await db.agencyDevice.create({
        data: {
          agencyId: null,
          name: deviceName,
          type: deviceType,
          status: 'PAIRING',
          connectionType,
          deviceToken,
          deviceFingerprint,
          ...(appVersion ? { appVersion } : {}),
          screenLayout: deviceType === 'KIOSK' ? 'SERVICE_SELECTOR' : 'QUEUE_BOARD',
          offlineCapable: deviceType === 'KIOSK',
          autoDiscovery: true,
          lastHeartbeatAt: new Date(),
          statusChangedAt: new Date(),
        },
      })
      try {
        deviceEvents.deviceEvent('device_registered', `Kiosk registered for discovery: ${row.name}`, { deviceId: row.id, deviceName: row.name, deviceType: row.type, status: 'PAIRING' })
      } catch { /* log only */ }
      return c.json({
        success: true,
        deviceToken,
        device: { id: row.id, name: row.name, type: row.type, status: row.status },
      }, 201)
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk discover-register error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to register device' }, 500)
    }
  })

  // ─── 0.6.104-e — GET /public/device-status (pairing poll + agency ctx) ────
  // deviceToken auth; touches lastHeartbeatAt (the poll IS a heartbeat for
  // pairing-stage devices); returns the PENDING PAIRING_REQUEST commands in
  // the cloud pairingRequests shape (payload.deviceToken rides along — the
  // manager-minted token the device adopts on accept), and — once paired —
  // the agency (incl. customCode, which the kiosk uses to auto-connect via
  // /public/agency?code=) + the active services.
  app.get('/api/agency-devices/public/device-status', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await kioskDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)
      try {
        await db.agencyDevice.update({ where: { id: device.id }, data: { lastHeartbeatAt: new Date() } })
      } catch { /* presence touch is best-effort */ }

      let pairingRequests = []
      try {
        const pending = await db.deviceCommand.findMany({
          where: { deviceId: device.id, type: 'PAIRING_REQUEST', status: 'PENDING' },
          orderBy: { createdAt: 'desc' },
          take: 5,
        })
        pairingRequests = pending.map((cmd) => {
          const payload = parseJSON(cmd.payload)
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

      let agencyData = null
      if (device.agencyId && device.status !== 'DISABLED') {
        const agency = await db.agency.findUnique({
          where: { id: device.agencyId, isActive: true },
          select: {
            id: true, name: true, nameAr: true, nameFr: true, customCode: true,
            category: true, logoUrl: true, isQueueOpen: true,
            workingHoursStart: true, workingHoursEnd: true,
          },
        })
        if (agency) {
          const services = await db.service.findMany({
            where: { agencyId: device.agencyId, isActive: true },
            select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
          }).catch(() => [])
          const qs = await db.queueSettings.findFirst({
            where: { agencyId: device.agencyId },
            select: { isPaused: true },
            orderBy: { updatedAt: 'desc' },
          }).catch(() => null)
          agencyData = { ...agency, isPaused: qs ? qs.isPaused : false, services }
        }
      }

      return c.json({
        success: true,
        status: device.status,
        agency: agencyData,
        pairingRequests,
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk device-status error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load device status' }, 500)
    }
  })

  // ─── 0.7.16 — POST /public/adopt-pairing-token (F-1, cloud D1 parity) ──────
  // Single-use redemption of a pairing command's adoptionNonce. The waiting
  // device proves it owns the announced fingerprint and receives the pairing
  // token — so the raw token never has to ride the PUBLIC pairing-wait socket
  // rooms, the UDP offer or the device-status payload of NEW commands.
  // Rate-limited by the REAL socket address (not the spoofable x-forwarded-for).
  app.post('/api/agency-devices/public/adopt-pairing-token', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      // Real remote address — 0.7.16 (audit P2-9): x-forwarded-for is client
      // controlled on the direct LAN path.
      let realIp = ''
      try {
        const incoming = c.env && c.env.incoming
        realIp = (incoming && incoming.socket && incoming.socket.remoteAddress) || ''
      } catch { /* fall through to the header chain */ }
      if (!realIp) realIp = (c.req.header('x-real-ip') || c.req.header('x-forwarded-for') || 'unknown').split(',')[0].trim()
      if (!adoptPairingLimiterOk(realIp)) {
        return c.json({ success: false, error: 'Too many attempts' }, 429)
      }
      const body = await c.req.json().catch(() => ({}))
      const commandId = typeof body.commandId === 'string' ? body.commandId : ''
      const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : ''
      const fingerprint = typeof body.fingerprint === 'string' ? body.fingerprint.trim() : ''
      if (!commandId || !/^[0-9a-f]{32}$/i.test(nonce)) {
        return c.json({ success: false, error: 'commandId and a valid nonce are required' }, 400)
      }
      const command = await db.deviceCommand.findUnique({ where: { id: commandId } }).catch(() => null)
      if (!command || command.type !== 'PAIRING_REQUEST' || command.status !== 'PENDING') {
        return c.json({ success: false, error: 'Pairing request not found or already processed' }, 404)
      }
      const payload = parseJSON(command.payload)
      const mintedNonce = payload && typeof payload.adoptionNonce === 'string' ? payload.adoptionNonce : ''
      // Timing-safe compare — the nonce is a bearer capability.
      const nonceBuf = Buffer.from(nonce)
      const mintedBuf = Buffer.from(mintedNonce || '')
      if (!mintedNonce || nonceBuf.length !== mintedBuf.length || !crypto.timingSafeEqual(nonceBuf, mintedBuf)) {
        return c.json({ success: false, error: 'Invalid pairing nonce' }, 403)
      }
      const device = await db.agencyDevice.findUnique({ where: { id: command.deviceId } }).catch(() => null)
      if (!device || device.status === 'DISABLED') {
        return c.json({ success: false, error: 'Device not available' }, 404)
      }
      // Fingerprint proof: the redeeming caller must announce the fingerprint
      // the command was aimed at (payload fingerprint, else the row's).
      const expectedFp = (typeof payload.fingerprint === 'string' && payload.fingerprint)
        || device.deviceFingerprint || ''
      if (expectedFp && (!fingerprint || fingerprint !== expectedFp)) {
        return c.json({ success: false, error: 'Fingerprint mismatch' }, 403)
      }
      const pairingToken = (payload && typeof payload.deviceToken === 'string' && payload.deviceToken)
        || device.deviceToken || ''
      if (!pairingToken) {
        return c.json({ success: false, error: 'No pairing token available for this command' }, 409)
      }
      // Single-use: consume the nonce and record adoptedAt so the redeemed
      // device token can authorize accept-pairing/reject-pairing bootstrap.
      try {
        payload.adoptionNonce = null
        payload.adoptedAt = new Date().toISOString()
        await db.deviceCommand.update({
          where: { id: command.id },
          data: { payload: JSON.stringify(payload) },
        })
      } catch { /* consume is best-effort — the command TTL bounds the window */ }
      try {
        deviceEvents.deviceEvent('pairing_requested', 'Pairing token redeemed via adoption nonce for ' + (device.name || device.id), { deviceId: device.id, deviceName: device.name, deviceType: device.type, status: 'PAIRING' })
      } catch { /* log only */ }
      return c.json({
        success: true,
        deviceToken: pairingToken,
        device: { id: device.id, name: device.name, type: device.type, status: device.status },
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE adopt-pairing-token error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to adopt pairing token' }, 500)
    }
  })

  // 0.7.16 — limiter for the adoption endpoint: 30 attempts / 5 min / IP,
  // bounded map (audit P2-3 hygiene).
  const _adoptPairingHits = new Map()
  function adoptPairingLimiterOk(ip) {
    const now = Date.now()
    if (_adoptPairingHits.size > 500) {
      for (const [k, v] of _adoptPairingHits) {
        if (now - v.start > 5 * 60 * 1000) _adoptPairingHits.delete(k)
      }
    }
    const rec = _adoptPairingHits.get(ip)
    if (!rec || now - rec.start > 5 * 60 * 1000) {
      _adoptPairingHits.set(ip, { start: now, count: 1 })
      return true
    }
    rec.count += 1
    return rec.count <= 30
  }

  // ─── 0.6.104-f — POST /device/heartbeat (presence + pending commands) ─────
  // Updates lastHeartbeatAt + status ONLINE (paired devices only — orphan
  // PAIRING rows must stay PAIRING so the manager's strip keeps them),
  // returns PENDING DeviceCommands as [{ id, type, payload }] (TTL filtered;
  // expired rows flipped to EXPIRED). The kiosk understands FORCE_DISCONNECT,
  // REBOOT, REFRESH and CONFIG_UPDATE.
  app.post('/api/agency-devices/device/heartbeat', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await kioskDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)
      const body = await c.req.json().catch(() => ({}))
      const updateData = { lastHeartbeatAt: new Date() }
      if (typeof body.ipAddress === 'string' && body.ipAddress) updateData.ipAddress = body.ipAddress.slice(0, 50)
      if (typeof body.appVersion === 'string' && body.appVersion) updateData.appVersion = body.appVersion.slice(0, 50)
      // Cap the uptime delta like the cloud (max 24h between beats).
      if (device.lastHeartbeatAt) {
        const deltaSec = Math.floor((Date.now() - new Date(device.lastHeartbeatAt).getTime()) / 1000)
        if (deltaSec > 0 && deltaSec < 86400) updateData.totalUptimeSec = (device.totalUptimeSec || 0) + deltaSec
      }
      if (device.agencyId && device.status !== 'ONLINE' && device.status !== 'DISABLED') {
        updateData.status = 'ONLINE'
        updateData.statusChangedAt = new Date()
        updateData.connectedAt = device.connectedAt || new Date()
      }
      const updated = await db.agencyDevice.update({
        where: { id: device.id },
        data: updateData,
        select: { id: true, status: true, lastHeartbeatAt: true },
      })
      // 0.6.123 — PRINTER TOUCH (kiosk heartbeat path): a PRINTER row can
      // never heartbeat for itself (passive hardware — the watchdog used to
      // flip it "not connected" 90s after registration while the Canon kept
      // printing). When a device AT THE HOST'S ADDRESS beats, refresh the
      // printer rows registered at that address so the manager sees the
      // printer connected exactly as long as its host PC is alive.
      if (updated.ipAddress && device.agencyId) {
        try {
          const printers = await db.agencyDevice.findMany({
            where: { agencyId: device.agencyId, type: 'PRINTER', ipAddress: updated.ipAddress, status: { not: 'DISABLED' } },
            select: { id: true, status: true },
            take: 20,
          })
          const touchNow = new Date()
          for (const pr of printers) {
            const bringOnline = pr.status !== 'ONLINE'
            await db.agencyDevice.update({
              where: { id: pr.id },
              data: bringOnline
                ? { lastHeartbeatAt: touchNow, status: 'ONLINE', statusChangedAt: touchNow }
                : { lastHeartbeatAt: touchNow },
            }).catch(() => null)
          }
        } catch { /* printer touch is best-effort */ }
      }
      let pendingCommands = []
      try {
        const rows = await db.deviceCommand.findMany({
          where: { deviceId: device.id, status: 'PENDING' },
          orderBy: { createdAt: 'asc' },
        })
        const nowMs = Date.now()
        pendingCommands = rows
          .filter((cmd) => nowMs - new Date(cmd.createdAt).getTime() < (cmd.ttl || 300) * 1000)
          .map((cmd) => ({ id: cmd.id, type: cmd.type, payload: cmd.payload }))
        const expiredIds = rows
          .filter((cmd) => nowMs - new Date(cmd.createdAt).getTime() >= (cmd.ttl || 300) * 1000)
          .map((cmd) => cmd.id)
        if (expiredIds.length > 0) {
          await db.deviceCommand.updateMany({ where: { id: { in: expiredIds } }, data: { status: 'EXPIRED' } })
        }
      } catch { /* DeviceCommand absent on very old mirrors */ }
      return c.json({ success: true, pendingCommands, device: updated })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk heartbeat error: ' + (err && err.message))
      return c.json({ success: false, error: 'Heartbeat failed' }, 500)
    }
  })

  // ─── 0.6.104-g — POST /device/command/:id/ack (command acknowledgement) ───
  // The kiosk acks every command it received ({ status: 'DELIVERED' }).
  // Locally the ack means COMPLETED (deliveredAt kept for the audit) so the
  // command is never re-delivered; FORCE_DISCONNECT additionally detaches the
  // local row (idempotent — the manager's /:id/unpair usually did it already)
  // and tells the manager UI instantly.
  app.post('/api/agency-devices/device/command/:id/ack', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await kioskDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)
      const commandId = c.req.param('id')
      await c.req.json().catch(() => ({}))
      const cmd = await db.deviceCommand.findUnique({ where: { id: commandId } }).catch(() => null)
      if (!cmd || cmd.deviceId !== device.id) {
        return c.json({ success: false, error: 'Command not found' }, 404)
      }
      const now = new Date()
      const updated = await db.deviceCommand.update({
        where: { id: commandId },
        data: { status: 'COMPLETED', deliveredAt: cmd.deliveredAt || now, completedAt: now },
      }).catch(() => null)
      if (cmd.type === 'FORCE_DISCONNECT' && device.agencyId) {
        try {
          const detachedAgencyId = device.agencyId
          await db.agencyDevice.update({
            where: { id: device.id },
            data: {
              agencyId: null,
              branchId: null,
              status: 'OFFLINE',
              deviceToken: null,
              pairingCode: null,
              statusChangedAt: now,
              connectedAt: null,
            },
          })
          broadcastSafe('agency-device:disconnected', {
            agencyId: detachedAgencyId,
            deviceId: device.id,
            deviceName: device.name,
            reason: 'force-disconnect-ack',
          })
          deviceEvents.deviceEvent('disconnect', `Device detached after FORCE_DISCONNECT ack: ${device.name || device.id}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyId: detachedAgencyId, status: 'OFFLINE' })
        } catch { /* non-fatal */ }
      }
      return c.json({ success: true, command: updated })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk command ack error: ' + (err && err.message))
      return c.json({ success: false, error: 'Command ack failed' }, 500)
    }
  })

  // ─── 0.6.104-h — POST /device/accept-pairing (kiosk approves pairing) ─────
  // deviceToken auth; locates the PAIRING_REQUEST command, verifies it
  // targets THIS device and is still PENDING, binds the device to the agency
  // (payload branchId wins over the body, the existing branchId is kept),
  // ADOPTS the manager-minted deviceToken from the command payload when one
  // is carried (shared-token model), marks the command COMPLETED (the rest
  // FAILED), broadcasts agency-device:connected so the manager list updates
  // INSTANTLY, and answers with the cloud shape: { success, agency{...},
  // services[...] }.
  app.post('/api/agency-devices/device/accept-pairing', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      // 0.6.126 — BOOTSTRAP-TOLERANT AUTH (field log 2026-11-25/26: 112×
      // "[LAN 401] POST /api/agency-devices/device/accept-pairing — Device
      // not authenticated" — the manager's pairing request reached the
      // device, the device accepted, and the DESKTOP still answered 401).
      // Why: a FIRST-TIME device holds no token registered in THIS store
      // (the offer's canonical token may be minted in a different store, or
      // the row was re-paired and re-minted). The old gate resolved the
      // caller by token ONLY, so the accept — the one request whose entire
      // purpose is to ESTABLISH the token — failed forever.
      // The bootstrap rule: a caller that presents the PAIRING_REQUEST
      // command's own minted deviceToken IS the intended device — that
      // token is a secret delivered exclusively inside the pairing offer.
      // Body first (the auth fallback needs commandId), then token auth,
      // then the command-payload token match.
      const body = await c.req.json().catch(() => ({}))
      const commandId = typeof body.commandId === 'string' ? body.commandId : ''
      let device = await kioskDeviceAuth(db, c)
      let command = null
      let commandPayload = {}
      if (!device && commandId) {
        command = await db.deviceCommand.findUnique({ where: { id: commandId } }).catch(() => null)
        commandPayload = command ? parseJSON(command.payload) : {}
        const header = c.req.header('authorization') || ''
        const presented = header.startsWith('Bearer ') ? header.slice(7).trim()
          : (c.req.header('x-device-token') || '').trim()
        const cmdDevice = await db.agencyDevice.findUnique({ where: { id: command.deviceId } }).catch(() => null)
        const expected = (commandPayload && typeof commandPayload.deviceToken === 'string' && commandPayload.deviceToken)
          || (commandPayload && commandPayload.adoptedAt && cmdDevice && cmdDevice.deviceToken ? cmdDevice.deviceToken : '')
        const crypto = require('crypto')
        const presBuf = Buffer.from(presented, 'utf8')
        const expBuf = Buffer.from(expected, 'utf8')
        if (command && command.type === 'PAIRING_REQUEST' && command.status === 'PENDING'
            && cmdDevice && expected && presented && presBuf.length === expBuf.length
            && crypto.timingSafeEqual(presBuf, expBuf)) {
          device = cmdDevice
        }
      }
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)
      if (!command && commandId) {
        command = await db.deviceCommand.findUnique({ where: { id: commandId } }).catch(() => null)
        commandPayload = command ? parseJSON(command.payload) : {}
      }
      if (commandId) {
        if (!command || command.deviceId !== device.id || command.type !== 'PAIRING_REQUEST') {
          return c.json({ success: false, error: 'Pairing request not found' }, 404)
        }
        if (command.status !== 'PENDING') {
          return c.json({ success: false, error: 'Pairing request already processed' }, 409)
        }
      }
      const agencyId = (commandPayload && commandPayload.agencyId)
        || (typeof body.agencyId === 'string' ? body.agencyId : '')
      if (!agencyId) return c.json({ success: false, error: 'agencyId is required' }, 400)
      const agency = await db.agency.findUnique({
        where: { id: agencyId, isActive: true },
        select: {
          id: true, name: true, nameAr: true, nameFr: true, customCode: true,
          category: true, logoUrl: true, isQueueOpen: true,
          workingHoursStart: true, workingHoursEnd: true,
        },
      })
      if (!agency) return c.json({ success: false, error: 'Agency not found or inactive' }, 404)
      const now = new Date()
      const updated = await db.agencyDevice.update({
        where: { id: device.id },
        data: {
          agencyId,
          branchId: (commandPayload && commandPayload.branchId)
            || (typeof body.branchId === 'string' && body.branchId)
            || device.branchId
            || null,
          status: 'ONLINE',
          statusChangedAt: now,
          connectedAt: device.connectedAt || now,
          lastHeartbeatAt: now,
        },
        select: DEVICE_SELECT_FIELDS,
      })
      // Token adoption (0.6.100 shared-token model): when the command payload
      // carries the manager-minted token, make the LOCAL row hold exactly it
      // so later cross-store commands (shared printing etc.) authorize.
      const canonicalToken = commandPayload && typeof commandPayload.deviceToken === 'string'
        ? commandPayload.deviceToken
        : ''
      if (canonicalToken && canonicalToken !== device.deviceToken) {
        try {
          await db.agencyDevice.update({ where: { id: device.id }, data: { deviceToken: canonicalToken } })
        } catch { /* token uniqueness race — keep the local token */ }
      }
      // Settle the commands: the accepted one COMPLETED, every other pending
      // PAIRING_REQUEST FAILED (only one agency can win).
      if (commandId) {
        try {
          await db.deviceCommand.updateMany({
            where: { id: commandId, deviceId: device.id, type: 'PAIRING_REQUEST' },
            data: { status: 'COMPLETED', completedAt: now },
          })
        } catch { /* non-fatal */ }
      }
      try {
        await db.deviceCommand.updateMany({
          where: { deviceId: device.id, type: 'PAIRING_REQUEST', status: 'PENDING', id: { not: commandId || '___none___' } },
          data: { status: 'FAILED', error: 'Rejected — another pairing was accepted' },
        })
      } catch { /* non-fatal */ }
      // 0.6.119 — the pair is live: lift any deleted-device blocklist so a
      // previously ghosted fingerprint can exist again.
      try { if (device.deviceFingerprint) deviceTombstones.clearDeviceTombstone(device.deviceFingerprint) } catch { /* non-fatal */ }
      const services = await db.service.findMany({
        where: { agencyId, isActive: true },
        select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
      }).catch(() => [])
      const qs = await db.queueSettings.findFirst({
        where: { agencyId },
        select: { isPaused: true },
        orderBy: { updatedAt: 'desc' },
      }).catch(() => null)
      // ── Read-back registration verification (cloud 0.6.113 parity) ──
      let registeredRow = null
      try {
        registeredRow = await db.agencyDevice.findUnique({
          where: { id: device.id },
          select: { id: true, name: true, status: true, agencyId: true, branchId: true, deviceToken: true, connectedAt: true },
        })
      } catch { /* read failure = unverified */ }
      const expectedToken = canonicalToken || device.deviceToken || ''
      const registrationVerified = !!(
        registeredRow &&
        registeredRow.agencyId === agencyId &&
        registeredRow.status === 'ONLINE' &&
        (!registeredRow.deviceToken || !expectedToken || registeredRow.deviceToken === expectedToken)
      )
      if (!registrationVerified) {
        return c.json({
          success: false,
          registered: false,
          error: 'Registration could not be persisted — access token not granted',
        }, 500)
      }
      broadcastSafe('agency-device:connected', {
        agencyId,
        deviceId: device.id,
        deviceName: device.name,
        deviceType: device.type,
        deviceFingerprint: device.deviceFingerprint || undefined,
      })
      try {
        deviceEvents.deviceEvent('pairing_accepted', `Kiosk accepted pairing with agency ${agency.name}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyId, status: 'ONLINE' })
      } catch { /* log only */ }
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
        device: updated,
        agency: { ...agency, isPaused: qs ? qs.isPaused : false },
        services,
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk accept-pairing error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to accept pairing' }, 500)
    }
  })

  // ─── GET /public/pairing-verify — FINAL REGISTRATION CHECK (cloud parity) ─
  // Phase B of the kiosk hardened pairing protocol calls this route on the
  // accepting manager desktop to independently verify the device row is
  // bound to the agency, ONLINE, and that the PAIRING_REQUEST completed.
  app.get('/api/agency-devices/public/pairing-verify', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, registered: false, error: 'Local database not ready' }, 503)
    try {
      const device = await kioskDeviceAuth(db, c)
      if (!device) {
        return c.json({ success: true, registered: false, reason: 'NOT_AUTHENTICATED' })
      }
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
          if (cmd && cmd.status !== 'COMPLETED') commandConfirmed = false
        } catch { /* legacy store without DeviceCommand — tolerated */ }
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
          category: true, logoUrl: true, isQueueOpen: true,
          workingHoursStart: true, workingHoursEnd: true,
        },
      })
      if (!agency) {
        return c.json({ success: true, registered: false, reason: 'AGENCY_INACTIVE', device: { id: row.id, name: row.name, status: row.status, agencyId: row.agencyId } })
      }
      const services = await db.service.findMany({
        where: { agencyId: row.agencyId, isActive: true },
        select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
      }).catch(() => [])
      const qs = await db.queueSettings.findFirst({
        where: { agencyId: row.agencyId },
        select: { isPaused: true },
        orderBy: { updatedAt: 'desc' },
      }).catch(() => null)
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
        agency: { ...agency, isPaused: qs ? qs.isPaused : false },
        services,
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk pairing-verify error: ' + (err && err.message))
      return c.json({ success: false, registered: false, error: 'Failed to verify pairing' }, 500)
    }
  })

  // ─── 0.6.104-i — POST /device/reject-pairing (kiosk declines pairing) ─────
  // 0.6.126 — bootstrap-tolerant auth, same rule as accept-pairing: the
  // rejecting device may hold only the offer's minted token (not yet
  // registered in THIS store), so resolve it through the command.
  app.post('/api/agency-devices/device/reject-pairing', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const body = await c.req.json().catch(() => ({}))
      let device = await kioskDeviceAuth(db, c)
      if (!device && body && typeof body.commandId === 'string' && body.commandId) {
        const cmd = await db.deviceCommand.findUnique({ where: { id: body.commandId } }).catch(() => null)
        const payload = cmd ? parseJSON(cmd.payload) : {}
        const header = c.req.header('authorization') || ''
        const presented = header.startsWith('Bearer ') ? header.slice(7).trim()
          : (c.req.header('x-device-token') || '').trim()
        const cmdDevice = await db.agencyDevice.findUnique({ where: { id: cmd ? cmd.deviceId : '' } }).catch(() => null)
        const expected = (payload && typeof payload.deviceToken === 'string' && payload.deviceToken)
          || (payload && payload.adoptedAt && cmdDevice && cmdDevice.deviceToken ? cmdDevice.deviceToken : '')
        const crypto = require('crypto')
        const presBuf = Buffer.from(presented, 'utf8')
        const expBuf = Buffer.from(expected, 'utf8')
        if (cmd && cmd.type === 'PAIRING_REQUEST' && cmdDevice && expected && presented
            && presBuf.length === expBuf.length && crypto.timingSafeEqual(presBuf, expBuf)) {
          device = cmdDevice
        }
      }
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)
      if (!body.commandId) return c.json({ success: false, error: 'commandId is required' }, 400)
      const result = await db.deviceCommand.updateMany({
        where: { id: body.commandId, deviceId: device.id, type: 'PAIRING_REQUEST', status: 'PENDING' },
        data: { status: 'FAILED', error: 'Rejected by device' },
      }).catch(() => ({ count: 0 }))
      if (!result || result.count === 0) {
        return c.json({ success: false, error: 'Pairing request not found or already processed' }, 404)
      }
      try {
        deviceEvents.deviceEvent('pairing_rejected', `Device rejected pairing request ${body.commandId}`, { deviceId: device.id, deviceName: device.name, deviceType: device.type })
      } catch { /* log only */ }
      return c.json({ success: true })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk reject-pairing error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to reject pairing' }, 500)
    }
  })

  // ─── 0.6.104-j — POST /public/kiosk-auth (pairing-code login) ─────────────
  // body { pairingCode, deviceToken? }: resolves the AgencyDevice by its
  // pairingCode (the code the manager issued via /:id/kiosk-credentials —
  // that route keeps the row's agencyId, so a valid code implies a bound
  // agency). A presented token must match (brute-force cost); with no token
  // presented a fresh one is minted (refresh). Responds with the cloud
  // shape: { success, agency{..., services}, services, deviceToken, device }.
  app.post('/api/agency-devices/public/kiosk-auth', async (c) => {
    const db = kioskLocalDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      if (!kioskRateLimitOk(c)) {
        return c.json({ success: false, error: 'Too many requests — slow down' }, 429)
      }
      const body = await c.req.json().catch(() => ({}))
      const pairingCode = typeof body.pairingCode === 'string' ? body.pairingCode.trim().toUpperCase() : ''
      if (!pairingCode) return c.json({ success: false, error: 'Pairing code is required' }, 400)
      // SECURITY (T1-8): per-code lockout — 5 failed attempts lock the code
      // for 10 minutes. Keyed on the presented code itself so rotating a
      // spoofed X-Forwarded-For cannot reset the counter.
      if (kioskAuthIsLocked(pairingCode)) {
        return c.json({ success: false, error: 'Too many failed attempts — this pairing code is locked, ask your agency admin to re-issue it' }, 429)
      }
      const foundDevice = await db.agencyDevice.findUnique({ where: { pairingCode } }).catch(() => null)
      if (!foundDevice) {
        kioskAuthAttemptFailed(pairingCode)
        return c.json({ success: false, error: 'Invalid pairing code' }, 404)
      }
      if (foundDevice.status === 'DISABLED') {
        return c.json({ success: false, error: 'Device is disabled' }, 403)
      }
      if (!foundDevice.agencyId) {
        return c.json({ success: false, error: 'Device is not paired with an agency' }, 409)
      }
      const agency = await db.agency.findUnique({
        where: { id: foundDevice.agencyId, isActive: true },
        select: {
          id: true, name: true, nameAr: true, nameFr: true, customCode: true,
          category: true, logoUrl: true, isQueueOpen: true,
          workingHoursStart: true, workingHoursEnd: true,
        },
      })
      if (!agency) return c.json({ success: false, error: 'Agency is not active' }, 403)
      // Token: a presented token must match the row (cloud parity); with no
      // token presented, mint a fresh one so the kiosk keeps THIS store.
      let deviceToken = foundDevice.deviceToken
      const presented = typeof body.deviceToken === 'string' && body.deviceToken ? body.deviceToken : ''
      if (presented && deviceToken && presented !== deviceToken) {
        kioskAuthAttemptFailed(pairingCode)
        return c.json({ success: false, error: 'Invalid device token. Contact your agency admin.' }, 401)
      }
      const now = new Date()
      const updateData = {
        status: 'ONLINE',
        statusChangedAt: now,
        lastHeartbeatAt: now,
        connectedAt: foundDevice.connectedAt || now,
      }
      if (!presented || !deviceToken) {
        deviceToken = crypto.randomBytes(32).toString('hex')
        updateData.deviceToken = deviceToken
      }
      await db.agencyDevice.update({ where: { id: foundDevice.id }, data: updateData })
      kioskAuthAttemptSucceeded(pairingCode)
      const services = await db.service.findMany({
        where: { agencyId: foundDevice.agencyId, isActive: true },
        select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
      }).catch(() => [])
      const qs = await db.queueSettings.findFirst({
        where: { agencyId: foundDevice.agencyId },
        select: { isPaused: true },
        orderBy: { updatedAt: 'desc' },
      }).catch(() => null)
      broadcastSafe('agency-device:connected', {
        agencyId: foundDevice.agencyId,
        deviceId: foundDevice.id,
        deviceName: foundDevice.name,
        deviceType: foundDevice.type,
      })
      try {
        deviceEvents.deviceEvent('kiosk_auth_success', `Kiosk authenticated with pairing code (${foundDevice.name})`, { deviceId: foundDevice.id, deviceName: foundDevice.name, deviceType: foundDevice.type, agencyId: foundDevice.agencyId, status: 'ONLINE' })
      } catch { /* log only */ }
      return c.json({
        success: true,
        deviceToken,
        device: {
          id: foundDevice.id,
          name: foundDevice.name,
          type: foundDevice.type,
          status: 'ONLINE',
          screenLayout: foundDevice.screenLayout,
          branchId: foundDevice.branchId,
        },
        agency: { ...agency, isPaused: qs ? qs.isPaused : false, services },
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE kiosk-auth error: ' + (err && err.message))
      return c.json({ success: false, error: 'Kiosk authentication failed' }, 500)
    }
  })

  // ─── 0.6.114 — KIOSK PRINTER SETTINGS (the setting ON the kiosk) ──────────
  // User requirement: "there is no setting for select default printer for
  // kiosk among registered printers". The Device Manager kiosk card already
  // carries the Default-printer select (0.6.104), but the operator standing
  // IN FRONT of the kiosk has no surface — and a kiosk whose pair was saved
  // only on the cloud store never showed a local card at all. These two
  // device-token routes give the KIOSK APP ITSELF a printer-settings sheet:
  //   GET  /device/printer-options  — the agency's REGISTERED printers
  //                                  (PRINTER AgencyDevice rows) + this
  //                                  kiosk's current assignment + the
  //                                  agency DefaultPrinter for context.
  //   POST /device/printer-default  — persist the choice on the KIOSK's OWN
  //                                  row (printerConfig
  //                                  .defaultPrinterDeviceId — the same key
  //                                  resolveKioskDefaultPrinter reads when
  //                                  the receipt is printed), so the kiosk
  //                                  prints on the printer the operator
  //                                  picked right here.
  app.get('/api/agency-devices/device/printer-options', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await kioskDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)
      if (!device.agencyId) return c.json({ success: false, error: 'Device is not paired with an agency yet' }, 409)
      const printers = await db.agencyDevice.findMany({
        where: { agencyId: device.agencyId, type: 'PRINTER' },
        select: { id: true, name: true, nameAr: true, nameFr: true, connectionType: true, ipAddress: true, port: true, printerConfig: true },
        orderBy: { createdAt: 'asc' },
      })
      const items = printers.map((p) => {
        const pCfg = parseJSON(p.printerConfig || '{}') || {}
        return {
          id: p.id,
          name: p.name,
          nameAr: p.nameAr || null,
          nameFr: p.nameFr || null,
          connectionType: p.connectionType || 'LAN',
          ipAddress: p.ipAddress || null,
          port: p.port || null,
          // attachment/hostIp tell the sheet HOW the print would travel
          // (USB-on-host → forwarded to that PC; LAN → raw/ESC-POS direct).
          attachment: pCfg.attachment || null,
          hostIp: pCfg.hostIp || null,
          cupsName: pCfg.cupsName || pCfg.osPrinterName || null,
        }
      })
      const kioskCfg = parseJSON(device.printerConfig || '{}') || {}
      const agencyDefault = await db.defaultPrinter.findUnique({ where: { agencyId: device.agencyId } }).catch(() => null)
      return c.json({
        success: true,
        printers: items,
        assignedPrinterId: typeof kioskCfg.defaultPrinterDeviceId === 'string' ? kioskCfg.defaultPrinterDeviceId : '',
        agencyDefault: agencyDefault ? { name: agencyDefault.name || null, ip: agencyDefault.ip || null } : null,
      })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE printer-options error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to load printer options' }, 500)
    }
  })

  app.post('/api/agency-devices/device/printer-default', async (c) => {
    const db = getDb()
    if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
    try {
      const device = await kioskDeviceAuth(db, c)
      if (!device) return c.json({ success: false, error: 'Device not authenticated' }, 401)
      if (!device.agencyId) return c.json({ success: false, error: 'Device is not paired with an agency yet' }, 409)
      if (device.type !== 'KIOSK') return c.json({ success: false, error: 'Only kiosk devices can set a default printer this way' }, 403)
      const body = await c.req.json().catch(() => ({}))
      const printerId = typeof body.printerId === 'string' ? body.printerId.trim() : ''
      const kioskCfg = parseJSON(device.printerConfig || '{}') || {}
      const nextCfg = { ...kioskCfg }
      if (printerId) {
        // The chosen printer MUST be one of the agency's registered printers —
        // an id from another store/agency would silently break receipt printing.
        const printerRow = await db.agencyDevice.findUnique({ where: { id: printerId } })
        if (!printerRow || printerRow.type !== 'PRINTER' || printerRow.agencyId !== device.agencyId) {
          return c.json({ success: false, error: 'Selected printer is not a registered printer of this agency' }, 400)
        }
        nextCfg.defaultPrinterDeviceId = printerId
      } else {
        // Empty printerId clears the assignment → the agency DefaultPrinter
        // becomes the print target again.
        delete nextCfg.defaultPrinterDeviceId
      }
      await db.agencyDevice.update({
        where: { id: device.id },
        data: { printerConfig: JSON.stringify(nextCfg) },
      })
      broadcastSafe('agency-device:updated', { agencyId: device.agencyId, deviceId: device.id })
      try {
        deviceEvents.deviceEvent('kiosk_printer_default_set', printerId
          ? `Kiosk "${device.name}" default printer set to a registered printer (set on the kiosk itself)`
          : `Kiosk "${device.name}" default printer cleared (agency default applies)`,
          { deviceId: device.id, deviceName: device.name, deviceType: 'KIOSK', agencyId: device.agencyId, printerId: printerId || null })
      } catch { /* log only */ }
      return c.json({ success: true, assignedPrinterId: printerId })
    } catch (err) {
      if (diagLog) diagLog('AGENCY-DEVICE printer-default error: ' + (err && err.message))
      return c.json({ success: false, error: 'Failed to save the default printer' }, 500)
    }
  })

  if (diagLog) diagLog('AGENCY-DEVICES routes registered (management + embedded discovery + cast + live beacons + kiosk public routes)')
}
