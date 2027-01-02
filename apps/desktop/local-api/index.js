/**
 * BLASTI Embedded Local API Server
 *
 * A Hono-based HTTP server that runs inside Electron on localhost.
 * Agent-scoped: every query is filtered by the logged-in agent's agencyId.
 *
 * Architecture:
 *   Electron BrowserWindow → http://127.0.0.1:3080/api/* → Hono → SQLite
 *                                                         → Background Sync → Cloud API (when online)
 *
 * Security:
 *   - Binds 127.0.0.1 by default; LAN-reachable only when explicitly enabled
 *     (BLASTI_LAN_BIND=lan/<ip> or BLASTI_ENABLE_LAN=1 — the packaged desktop
 *     app enables LAN mode by default so kiosks/TV boards can discover it)
 *   - Per-launch session token (random hex, timing-safe comparison)
 *   - All requests (except health/login/discover/sync-status) require valid session token
 *   - NO admin endpoints — agent-level only
 *
 * This file is meant to be run inside Electron's main process,
 * NOT as a standalone Node.js script.
 */

const { Hono } = require('hono')
const { cors } = require('hono/cors')
const { createServer } = require('http')
const { randomBytes, timingSafeEqual, createHash, scryptSync, createHmac } = require('crypto')
const os = require('os')
const { localDb, setupPragmas, ensureDatabaseReady } = require('./lib/db')
const { adoptChildrenThenDelete } = require('./lib/stale-unique')
const localRealtime = require('./local-realtime')
const fileStore = require('./lib/file-store')
const { createFileSync } = require('./lib/file-sync')

// ─── Diagnostic file logger ("data loading failed" investigation) ───────────
// Shared with the main process (initial sync) so both sides land in ONE
// rolling timeline: <userData>/logs/local-api-diag.log. See lib/diag-log.js.
const { diagLog } = require('./lib/diag-log')

// Agency device management + embedded LAN discovery + cast (Task A 2-c).
// Port of apps/api/src/routes/agency-devices.ts — serves the device-management
// UI fully offline against the local SQLite mirror.
const registerAgencyDeviceRoutes = require('./agency-devices')

// Device-facing endpoints (/public/*, /device/*) — lets TV boards & kiosks
// register, pair, heartbeat and pull live queue data from the LOCAL API
// (LAN mode / offline), closing the parity gap with the cloud API.
const { registerDeviceBoardRoutes } = require('./lib/device-board-routes')

// R-21F: offline LAN authority — election (spec+OS specScore, term), per-device
// join tokens, follower write-gate. See lib/lan-authority.js header comment.
const lanAuthority = require('./lib/lan-authority')

// ─── Configuration ────────────────────────────────────────────────────────

const DEFAULT_PORT = 3080
// ─── LAN reachability (P0: kiosks could not discover the desktop) ──────────
// Bind address is configurable via lib/lan-origin.js:
//   BLASTI_LAN_BIND  = 'loopback' (default) | 'lan' (→ 0.0.0.0) | explicit IP
//   BLASTI_ENABLE_LAN = 1/true — shorthand for BLASTI_LAN_BIND=lan
// When bound to the LAN the CORS layer also accepts private http origins
// (http://192.168.x.y:port) and the /api/discover beacon carries the LAN IP.
const { resolveLanBind, isLanHttpOrigin, bestLanIp, primaryLanInterface } = require('./lib/lan-origin')
const LAN_BIND = resolveLanBind()
const LAN_ENABLED = LAN_BIND.lan
const BIND_ADDRESS = LAN_BIND.bind
const CORS_ORIGINS = [
  'http://localhost:3000',
  'http://localhost:3080',
  'http://localhost:3111',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3080',
  'http://127.0.0.1:3111',
  // Capacitor mobile shell origins (Android WebView = https://localhost, iOS = capacitor://localhost)
  // — required so kiosk/phone APKs can complete LAN /api/discover, adopt-pairing-token,
  // accept-pairing, and pairing-verify directly against this desktop over Wi-Fi.
  'https://localhost',
  'capacitor://localhost',
]

// ─── Module-level State ───────────────────────────────────────────────────

let db = null
let httpServer = null
// 0.6.124 — the ACTUAL local API HTTP port, mirrored here at module scope.
// WHY: the agency-device routes (registered at module scope, before
// startLocalApi runs) embed `ctx.getHttpPort()` in every device-to-device
// pairing offer. The callback used to close over `port` — a parameter of
// startLocalApi that does NOT exist in that scope — so the FIRST pairing
// click threw `ReferenceError: port is not defined` and the route answered
// 500 before any UDP/LAN offer left the machine (field fault 2026-11-25:
// "LAN/Wi-Fi only mode — cannot send pairing request, multiple different
// errors"). startLocalApi mirrors the real port here on every boot.
let localApiHttpPort = 3080
// 0.6.117 — UDP :3082 device-to-device pairing receiver (PC-side offer intake).
let pairingOfferUdpReceiver = null
// 0.6.118 — dedicated print-relay listener (:3083) + runtime refs.
let printRelayListener = null
// 0.6.121 — dedicated offline voice-calling listener (:3084).
let voiceListener = null
let sessionToken = null
let sessionUser = null

// Task 41 — token-rotation grace.
// WHY: the cloud re-issues the session token on every import-session /
// refresh-session validation. The MAIN process imports the session at startup
// and adopts the refreshed token, while the RENDERER keeps presenting the
// previous token from localStorage until it re-imports. With a strict
// current-token-only compare, every renderer request in that window 401s —
// the direct cause of the intermittent "data loading failed" dashboard popup
// (all 4 dashboard fetches fail at once) and of the local-realtime
// "auth event rejected" spam. We therefore keep the IMMEDIATE predecessor
// token (same session, rotated by our own code) valid for a grace window.
let previousSessionToken = null
let previousSessionTokenAt = 0
const SESSION_TOKEN_GRACE_MS = 30 * 60 * 1000 // 30 minutes

let eventListeners = []
let mutationListeners = []
let idemColumnEnsured = false
let outboxV3Ensured = false

// Round 15 — local file store origin + file-sync worker handle. The local
// origin is what every locally stored file URL is built against; it is
// refreshed at startLocalApi() with the actual bound port.
let localOrigin = `http://${BIND_ADDRESS}:${DEFAULT_PORT}`
let fileSync = null

// ─── Task 51: Map configuration cache (GET /api/config/maps) ────────────────
// Desktop parity of the cloud's public map config (spec §39 Electron: "use the
// same provider abstraction"; §40: offline behavior). The route tries the
// cloud FIRST (freshest Super-Admin configuration), and falls back to the last
// cached config while offline.
//
// SECRETS (spec §45/§46) — the Google Maps JS key (jsApiKey) is
// referrer-restricted by design and the cloud serves it to browsers, but the
// desktop must NEVER persist API keys in the local SQLite database:
//   - `mapsConfigMemoryCache` (module variable) holds the FULL cloud response,
//     jsApiKey included, for the lifetime of this process only (memory).
//   - the `_sync_meta` persisted copy (`maps_config_cache`) carries
//     jsApiKey: null — see stripMapsSecretsForPersist() below.
// Server-side Google keys (maps.google.apiKey / maps.geocoding.apiKey) never
// appear in this config at any layer — the cloud itself withholds them.
let mapsConfigMemoryCache = null // { config, fetchedAt (epoch ms) }
const MAPS_CONFIG_MEMORY_TTL_MS = 30 * 1000 // serve from memory without re-probing the cloud
const MAPS_CONFIG_META_KEY = 'maps_config_cache'
const MAPS_CLOUD_PROBE_TIMEOUT_MS = 5000

/**
 * Task 51 — the built-in default map configuration (offline fallback tier 3).
 * Mirrors the cloud's MAPS_DEFAULTS + buildMapsConfig() output (apps/api/src/
 * lib/map-settings.ts) and the verified 51-a contract envelope byte-for-byte:
 * OpenFreeMap-first so the map works with zero configuration.
 */
const DEFAULT_MAPS_CONFIG = {
  provider: 'OPENFREEMAP',
  fallbackProvider: 'NONE',
  mapsEnabled: true,
  directionsEnabled: true,
  openfreemap: { styleUrl: 'https://tiles.openfreemap.org/styles/liberty' },
  google: { configured: false, geocodingEnabled: true, jsApiKey: null },
  geocoding: { provider: 'OSM' },
  directions: {
    destinationMode: 'COORDINATES',
    origin: 'CURRENT_LOCATION',
    openBehavior: 'AUTO',
    buttonLabel: null,
  },
}

/**
 * Task 51 (spec §45/§46) — copy of a maps config that is SAFE TO PERSIST.
 * Strips the Google Maps JS key (jsApiKey → null) so no API key is ever
 * written to the local database; the live value passes through memory only.
 */
function stripMapsSecretsForPersist(config) {
  if (!config || typeof config !== 'object') return config
  let copy
  try { copy = JSON.parse(JSON.stringify(config)) } catch { return null }
  if (copy.google && typeof copy.google === 'object') copy.google.jsApiKey = null
  return copy
}

// ─── Local Device Identity & Unlock Credentials (Task 14) ───────────────
// Desktop authentication model:
//
//   CLOUD LOGIN (password enters ONLY here, over 127.0.0.1 or the cloud)
//        → create/update the LOCAL OPERATIONAL User (profile-only)
//        → create LocalDeviceCredential for THIS user on THIS device
//        → logout / restart
//        → LOCAL UNLOCK (scrypt verifier check — no cloud, no User.passwordHash)
//
// User.passwordHash stays NULL for synced profiles: the cloud sync feed
// never ships authentication secrets. Only the user who actually logged in
// on THIS device receives a credential — every other synced user has none.
// The optional "keep signed in" flag is persisted in _sync_meta and controls
// whether the app auto-restores the session on restart or requires unlock.

const UNLOCK_SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 }

async function getLocalMeta(key) {
  try {
    const rows = await db.$queryRawUnsafe('SELECT value FROM "_sync_meta" WHERE key = ?', key)
    return rows && rows[0] ? String(rows[0].value) : null
  } catch { return null }
}

async function setLocalMeta(key, value) {
  await db.$executeRawUnsafe(
    'INSERT INTO "_sync_meta" ("key", "value") VALUES (?, ?) ' +
    'ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"',
    key, String(value)
  )
}

// ─── Authorization (workspace lock) state — Task 33-C ─────────────────────
// The workspace lock lives in _sync_meta ('authorization_status') and is
// cached in memory so requireAuth() never adds a SQL query per request.
//   'AUTHORIZED' → fresh proof of authorization (cloud refresh 200 / fresh
//                  cloud login / validated import).
//   'REVOKED'    → the cloud EXPLICITLY rejected the session (401/403 from a
//                  REACHABLE cloud) — every protected route 423s, offline
//                  unlock is rejected, sync + file-sync are stopped.
//   null         → unknown — behaves exactly like the pre-33-C local API.
// The cache uses a short TTL (covers cross-module writes from sync-service)
// plus explicit invalidation on every write performed here.
let authzStatusCache = null
let authzStatusReadAt = 0
const AUTHZ_CACHE_TTL_MS = 5000

function invalidateAuthzCache() {
  authzStatusCache = null
  authzStatusReadAt = 0
}

async function getAuthorizationStatus() {
  const now = Date.now()
  if (authzStatusCache && now - authzStatusReadAt < AUTHZ_CACHE_TTL_MS) {
    return authzStatusCache
  }
  try {
    const v = await getLocalMeta('authorization_status')
    authzStatusCache = (v === 'REVOKED' || v === 'AUTHORIZED') ? v : null
    authzStatusReadAt = now
  } catch {
    authzStatusCache = null
  }
  return authzStatusCache
}

/**
 * Task 33-C — record FRESH PROOF of authorization. Called after a REAL cloud
 * login (local login path 3 / main.js cloud-sync:set-auth) or a validated
 * import-session. Clears the workspace lock (meta + cache + sync engine).
 * Returns true when a REVOKED lock was actually lifted (restore logging).
 */
async function markAuthorizationAuthorized() {
  let prev = null
  try { prev = await getAuthorizationStatus() } catch { /* best effort */ }
  authzStatusCache = 'AUTHORIZED'
  authzStatusReadAt = Date.now()
  try {
    if (db) await setLocalMeta('authorization_status', 'AUTHORIZED')
  } catch { /* best effort */ }
  try {
    const syncService = require('./sync-service')
    if (typeof syncService.markAuthorizationAuthorized === 'function') {
      syncService.markAuthorizationAuthorized()
    }
  } catch { /* engine not loaded — degrade gracefully */ }
  if (prev === 'REVOKED') {
    console.log('[LocalAPI] Authorization restored via fresh login')
  }
  return true
}

/**
 * Task 33-C — the LOCAL revocation routine (workspace LOCK). Invoked by the
 * sync engine (confirmed cloud rejection) and by the import-session
 * validator. Hard user requirements honored:
 *   - offline unlock credentials are REVOKED (revokedAt set), NEVER deleted;
 *   - data tables (Agency, branches, reservations, transactions, …) are
 *     NEVER touched — access is locked, data is kept for recovery/audit;
 *   - the local session is cleared and the file-sync worker stopped;
 *   - the sync engine is stopped + its auth cleared (guarded — safe if the
 *     caller already did it; stopSync/clearAuth are idempotent).
 */
async function revokeLocalAuthorization(reason) {
  const revokedReason = String(reason || 'token-rejected')
  console.log(`[LocalAPI] Workspace LOCKED — authorization revoked (${revokedReason})`)
  try {
    if (db) {
      await setLocalMeta('authorization_status', 'REVOKED')
      await setLocalMeta('authorization_revoked_at', new Date().toISOString())
      await setLocalMeta('authorization_reason', revokedReason)
    }
  } catch (metaErr) {
    console.warn('[LocalAPI] Could not persist revocation meta:', metaErr?.message || metaErr)
  }
  try {
    if (db && db.localDeviceCredential && sessionUser && sessionUser.id) {
      const res = await db.localDeviceCredential.updateMany({
        where: { userId: sessionUser.id, revokedAt: null },
        data: { revokedAt: new Date() },
      })
      if (res && res.count) {
        console.log(`[LocalAPI] Revoked ${res.count} local device credential(s) — offline unlock disabled while locked (rows kept)`)
      }
    }
  } catch (credErr) {
    console.warn('[LocalAPI] Could not revoke device credentials:', credErr?.message || credErr)
  }
  // Clear the local session — every protected route now fails (401/423).
  try { clearSession() } catch { /* already cleared */ }
  // Stop the file-sync worker (no more blob pushes/pulls while locked).
  try { if (fileSync && typeof fileSync.stop === 'function') fileSync.stop() } catch { /* not started */ }
  // Stop + clear the sync engine (guarded — the engine may have stopped
  // itself already; both calls are idempotent).
  try {
    const syncService = require('./sync-service')
    if (typeof syncService.markAuthorizationRevoked === 'function') syncService.markAuthorizationRevoked(revokedReason)
    if (typeof syncService.clearAuth === 'function') syncService.clearAuth()
    if (typeof syncService.stopSync === 'function') syncService.stopSync()
  } catch { /* engine not loaded — degrade gracefully */ }
  // Immediate cache hit for requireAuth (no TTL wait).
  authzStatusCache = 'REVOKED'
  authzStatusReadAt = Date.now()
  // Notify in-process listeners + LAN realtime clients.
  try { emitEvent('auth:revoked', { reason: revokedReason }) } catch { /* never fatal */ }
  return true
}

/**
 * Round 15 — LOCALIZE a file URL: when the URL points at a file that ALSO
 * exists in this device's local file store, rewrite it to the local API
 * origin so <img> tags render instantly and OFFLINE. Anything else (cloud
 * URLs for files we never downloaded, data: URIs, …) passes through
 * untouched — the cloud remains the cross-device source of truth.
 */
async function localizeFileUrl(url) {
  try {
    if (!url || typeof url !== 'string' || url.indexOf('/api/upload/file/') === -1) return url
    const storagePath = fileStore.storagePathFromUrl(url)
    if (!storagePath) return url
    const abs = fileStore.resolveRelativeStoragePath(storagePath)
    if (abs && require('fs').existsSync(abs)) {
      return localOrigin + fileStore.publicFilePath(storagePath)
    }
    return url
  } catch {
    return url
  }
}

/**
 * Resolve the agency id the current session may read/write, mirroring the
 * cloud's ensureAgencyIdOwnership/requireAgencyAccess pair.
 *
 * The web UI always sends ?agencyId=<user.agencyId> on /api/agency/* reads,
 * but the local endpoints used to ignore it and read sessionUser.agencyId —
 * when the local session carried no agencyId (e.g. an owner re-login before
 * the owner fallback existed) every read 403'd and the profile/settings
 * pages rendered empty. This helper accepts the explicit param ONLY when the
 * session user genuinely has access to that agency.
 */
// ─── Task 40: shared local agency resolution (owner fallback) ───────────────
//
// Wizard-created agency owners are bound via Agency.ownerId ONLY — the real
// create flow never creates an AgencyStaff row and the cloud User row keeps
// agencyId NULL. The local-unlock login path already resolved the agency via
// buildStaffAgencyId(), but the CLOUD-login path and import-session copied
// `agencyId` from the payload verbatim — a null there produced a session (and
// a renderer user object) with agencyId:null, and every route that trusts the
// session agency (branch list, staff, profile …) then 403'd or silently
// returned an empty list on desktop while the SAME account worked on the
// webapp (cloud routes self-resolve per request via resolveUserAgencyId).
//
// This module-level helper mirrors the cloud contract (auth.ts
// resolveUserAgencyId) against the LOCAL database: staff row first, then
// owned agency. Safe to call with any partial user object.

async function lookupLocalAgencyIdForUser(userData) {
  if (!userData || !userData.id || !db) return null
  try {
    if (userData.role === 'AGENCY_OWNER' || userData.role === 'AGENCY_STAFF') {
      const staff = await db.agencyStaff.findFirst({
        where: { userId: userData.id, isActive: true },
      })
      if (staff) return staff.agencyId
      if (userData.role === 'AGENCY_OWNER') {
        const owned = await db.agency.findFirst({
          where: { ownerId: userData.id },
          // Task 43: deterministic pick — mirrors the cloud contract
          // (oldest owned agency wins) so the local session can never bind
          // a different agency than the cloud login did.
          orderBy: { createdAt: 'asc' },
        })
        if (owned) return owned.id
      }
    }
  } catch (e) {
    console.warn('[LocalAPI] Agency lookup for user failed (non-fatal):', e && e.message)
  }
  return null
}

/**
 * Task 40: fill in a null/blank agencyId on a session-shaped user object.
 * Mutates and returns the same object; returns the input untouched when an
 * agencyId is already present. Used by the cloud-login and import-session
 * paths so the renderer ALWAYS receives a usable agencyId for owners/staff.
 */
async function hydrateSessionAgencyId(sessionData) {
  if (!sessionData || sessionData.agencyId) return sessionData
  try {
    const resolved = await lookupLocalAgencyIdForUser(sessionData)
    if (resolved) {
      sessionData.agencyId = resolved
      console.log('[LocalAPI] Session agencyId hydrated from local ownership:', sessionData.username, '→', resolved)
    }
  } catch { /* keep null — routes will report the actionable 403 */ }
  return sessionData
}

async function resolveSessionAgencyId(explicitAgencyId) {
  const sessionAgencyId = sessionUser ? sessionUser.agencyId : null
  if (!explicitAgencyId) return sessionAgencyId
  if (sessionAgencyId && explicitAgencyId === sessionAgencyId) return explicitAgencyId
  if (!sessionUser) return null
  try {
    if (sessionUser.role === 'AGENCY_OWNER') {
      const owned = await db.agency.findFirst({ where: { id: explicitAgencyId, ownerId: sessionUser.id } })
      if (owned) return explicitAgencyId
    }
    const staff = await db.agencyStaff.findFirst({
      where: { agencyId: explicitAgencyId, userId: sessionUser.id, isActive: true },
    })
    if (staff) return explicitAgencyId
  } catch { /* fall through */ }
  // Task 37-a: an explicit agencyId that fails ownership used to hard-null
  // here — every route resolving through this helper then 403'd (and the UI
  // silently rendered empty lists) whenever the renderer carried a stale
  // user.agencyId. Fall back to the SESSION agency instead; still null only
  // when the session itself has none.
  if (sessionAgencyId) {
    console.warn('[branches] requested agencyId %s failed ownership — falling back to session agency %s', explicitAgencyId, sessionAgencyId)
    return sessionAgencyId
  }
  // Task 40: the session has no agencyId (cloud login for an account row
  // without one, or an import-session payload snapshot) — try the LOCAL
  // ownership lookup once before giving up, mirroring the cloud's
  // resolveUserAgencyId contract.
  const hydrated = await lookupLocalAgencyIdForUser(sessionUser)
  if (hydrated) {
    try {
      sessionUser.agencyId = hydrated
    } catch { /* session object read-only — ignore */ }
    console.warn('[branches] session agencyId was null — hydrated from local ownership:', hydrated)
    return explicitAgencyId === hydrated ? explicitAgencyId : hydrated
  }
  return null
}

// ─── Task 37-d: 2-tier staff authority (mirror of the cloud contract) ──────
//
// Authority model (apps/api/src/routes/agency.ts — the parallel cloud task
// implements the SAME contract):
//   - OWNER  : sessionUser.role === 'AGENCY_OWNER', or SUPER_ADMIN, or the
//              Agency row's ownerId matches the session user id. Bypasses ALL
//              permission checks.
//   - MANAGER/STAFF : an ACTIVE AgencyStaff row for (session user, agency).
//              Permissions come from the normalized boolean columns (the 12
//              keys below); the legacy JSON `permissions` column is kept in
//              sync and used as fallback when the local Prisma client
//              predates one of the new columns (transition window).

const STAFF_PERMISSION_KEYS = [
  'canManageQueue',
  'canManageServices',
  'canManageStaff',
  'canViewAnalytics',
  'canManageBranches',
  'canManageWorkingHours',
  'canExportData',
  'canManageProfile',
  'canCreateBranches',
  'canDeleteBranches',
  'canPurchaseSubscription',
  'canManageSubscription',
]

// Columns added in Task 37-d — used to detect (and gracefully degrade when)
// a stale generated Prisma client does not know them yet.
const NEW_STAFF_PERMISSION_COLUMNS = [
  'canCreateBranches',
  'canDeleteBranches',
  'canPurchaseSubscription',
  'canManageSubscription',
]
const NEW_COUNTER_COLUMNS = ['occupiedAt']

// Tier defaults applied on a role change (mirror the cloud exactly):
//   STAFF   → queue + analytics only.
//   MANAGER → queue, analytics, branch create/delete, subscription
//             purchase/manage, profile — NOT staff/services/branches/
//             working-hours/export.
const STAFF_TIER_DEFAULTS = {
  canManageQueue: true,
  canManageServices: false,
  canManageStaff: false,
  canViewAnalytics: true,
  canManageBranches: false,
  canManageWorkingHours: false,
  canExportData: false,
  canManageProfile: false,
  canCreateBranches: false,
  canDeleteBranches: false,
  canPurchaseSubscription: false,
  canManageSubscription: false,
}
const MANAGER_TIER_DEFAULTS = {
  canManageQueue: true,
  canManageServices: false,
  canManageStaff: false,
  canViewAnalytics: true,
  canManageBranches: false,
  canManageWorkingHours: false,
  canExportData: false,
  canManageProfile: true,
  canCreateBranches: true,
  canDeleteBranches: true,
  canPurchaseSubscription: true,
  canManageSubscription: true,
}

function allPermissionsTrue() {
  const out = {}
  for (const key of STAFF_PERMISSION_KEYS) out[key] = true
  return out
}

function parseLegacyPermissionsJson(json) {
  if (!json) return {}
  if (typeof json === 'object') return json
  try { return JSON.parse(json) || {} } catch { return {} }
}

/**
 * Effective permission map for a staff row. The normalized boolean columns
 * are authoritative; when a column is missing from the row (stale local
 * Prisma client in the transition window) the parsed legacy JSON decides.
 */
function permissionsFromStaffRow(row) {
  const legacy = parseLegacyPermissionsJson(row ? row.permissions : null)
  const out = {}
  for (const key of STAFF_PERMISSION_KEYS) {
    const value = row ? row[key] : undefined
    out[key] = typeof value === 'boolean' ? value : legacy[key] === true
  }
  return out
}

/** Owner test per the contract: role flag OR agency.ownerId match. SUPER_ADMIN bypasses too. */
function isAgencyOwnerUser(user, agency) {
  if (!user) return false
  if (user.role === 'AGENCY_OWNER' || user.role === 'SUPER_ADMIN') return true
  return Boolean(agency && agency.ownerId && user && user.id && agency.ownerId === user.id)
}

/**
 * Resolve the caller's agency + authority context in one place.
 * Returns null when no agency can be attributed to the session (the caller
 * then gets the route's regular "no agency" 403).
 */
async function resolveAuthorityContext(explicitAgencyId) {
  if (!db || !sessionUser) return null
  const isSuperAdmin = sessionUser.role === 'SUPER_ADMIN'
  let agencyId = await resolveSessionAgencyId(explicitAgencyId)
  if (!agencyId && isSuperAdmin && explicitAgencyId) {
    // SUPER_ADMIN has neither a session agency nor a staff row — platform
    // admins address an agency explicitly (cloud admin parity).
    agencyId = explicitAgencyId
  }
  if (!agencyId) return null
  const agency = await db.agency.findUnique({ where: { id: agencyId } }).catch(() => null)
  if (!agency) return null
  const isOwner = isAgencyOwnerUser(sessionUser, agency)
  let staffRow = null
  if (!isOwner) {
    staffRow = await db.agencyStaff.findFirst({
      where: { userId: sessionUser.id, agencyId, isActive: true },
    }).catch(() => null)
  }
  return {
    agencyId,
    agency,
    isOwner,
    isSuperAdmin: sessionUser.role === 'SUPER_ADMIN',
    userId: sessionUser.id,
    staffRow,
    staffId: staffRow ? staffRow.id : null,
    // 0.6.105 — the staff's assigned branch (device-manager Paired-PC scope).
    branchId: staffRow ? (staffRow.branchId || null) : null,
    role: isOwner ? 'OWNER' : (staffRow ? staffRow.role : null),
    permissions: isOwner ? allPermissionsTrue() : permissionsFromStaffRow(staffRow),
  }
}

function permissionDeniedBody(permission) {
  return { success: false, error: `PERMISSION_DENIED:${permission}` }
}

/**
 * Enforcement-matrix gate (Task 37-d). Owner/SUPER_ADMIN bypass; everyone
 * else needs AT LEAST ONE of the given permissions on their ACTIVE
 * AgencyStaff row of the resolved agency (most routes pass exactly one; the
 * branch PATCH/PUT route passes the create/delete pair per the matrix).
 * Denials report the FIRST permission in the list. Returns
 * { ok:true, ctx } or { ok:false, status, body }.
 */
async function checkAgencyPermission(explicitAgencyId, ...permissions) {
  const primary = permissions[0]
  const ctx = await resolveAuthorityContext(explicitAgencyId)
  if (!ctx) {
    return { ok: false, status: 403, body: { success: false, error: 'No agency associated with this account' } }
  }
  if (!ctx.isOwner && !permissions.some((permission) => ctx.permissions[permission])) {
    return { ok: false, status: 403, body: permissionDeniedBody(primary) }
  }
  return { ok: true, ctx }
}

/**
 * Strict OWNER-ONLY gate (staff management routes). Unlike
 * checkAgencyPermission there is deliberately NO session-agency fallback:
 * when the request names an explicit agency, the caller must own THAT
 * agency — a stale/foreign agencyId can never pass by silently resolving
 * to the session's own agency. Staff-management failures are reported as
 * PERMISSION_DENIED:canManageStaff (the permission that semantically covers
 * the action; per the contract only owners can ever pass).
 */
async function checkAgencyOwnerOnly(explicitAgencyId) {
  if (!db || !sessionUser) {
    return { ok: false, status: 403, body: { success: false, error: 'No agency associated with this account' } }
  }
  const targetId = explicitAgencyId || sessionUser.agencyId
  if (!targetId) {
    return { ok: false, status: 403, body: { success: false, error: 'No agency associated with this account' } }
  }
  const agency = await db.agency.findUnique({ where: { id: targetId } }).catch(() => null)
  if (!agency || !isAgencyOwnerUser(sessionUser, agency)) {
    return { ok: false, status: 403, body: permissionDeniedBody('canManageStaff') }
  }
  return {
    ok: true,
    ctx: {
      agencyId: targetId,
      agency,
      isOwner: true,
      staffRow: null,
      staffId: null,
      role: 'OWNER',
      permissions: allPermissionsTrue(),
    },
  }
}

/**
 * Queue-action counter gate — r23 CONTROL semantics (cloud parity with
 * enforceQueueStaffAuthority). EVERY agency account — the OWNER included —
 * must CONTROL (claim) an active counter before managing the queue; only
 * SUPER_ADMIN keeps the platform bypass.
 *   - COUNTER_SETUP_REQUIRED   — the agency has no ACTIVE counter at all.
 *   - COUNTER_CONTROL_REQUIRED (legacy alias OCCUPY_COUNTER_FIRST kept for
 *     the pre-existing UI toasts) — counters exist but the caller controls
 *     none, or a counterId was passed that they do not control.
 * Returns the caller's controlled counter so the call routes can bind the
 * ticket to the caller's desk when the request omitted the counter.
 */
async function checkCounterOccupancy(ctx, counterId) {
  if (ctx.isSuperAdmin) return { ok: true, counter: null }
  const controlled = await db.counter.findFirst({
    where: {
      controlledByUserId: ctx.userId,
      branch: { agencyId: ctx.agencyId },
      isActive: true,
    },
    select: { id: true },
  }).catch(() => null)
  if (!controlled) {
    const activeCounters = await db.counter.count({
      where: { branch: { agencyId: ctx.agencyId }, isActive: true },
    }).catch(() => 0)
    if (activeCounters === 0) {
      return { ok: false, body: { success: false, error: 'COUNTER_SETUP_REQUIRED' } }
    }
    return { ok: false, body: { success: false, error: 'COUNTER_CONTROL_REQUIRED', legacyError: 'OCCUPY_COUNTER_FIRST' } }
  }
  if (counterId && counterId !== controlled.id) {
    return { ok: false, body: { success: false, error: 'COUNTER_CONTROL_REQUIRED', legacyError: 'OCCUPY_COUNTER_FIRST' } }
  }
  // 0.6.104 (r25) — liveness touch: any queue operation from the controlling
  // account refreshes its control heartbeat, so an actively working user can
  // never look stale even when the client heartbeat timer is throttled
  // (cloud parity with enforceCounterControlGate). Best-effort, never fails
  // the gate.
  await db.counter.updateMany({
    where: { id: controlled.id, controlledByUserId: ctx.userId },
    data: { controlHeartbeatAt: new Date() },
  }).catch(() => null)
  return { ok: true, counter: controlled }
}

/**
 * Task 37-d ticket-issuance gates (mirror of the cloud walk-in route,
 * apps/api/src/routes/agency.ts — same order, same messages, same
 * comparison style):
 *   1. agency.isQueueOpen === false        → 400 'Queue is currently closed'
 *   2. QueueSettings.isPaused              → 400 'Queue is currently paused'
 *   3. active (WAITING|CALLED) >= maxActiveReservations → 400 'Queue is full'
 * Returns null when issuance may proceed, else { status, body }.
 */
async function checkQueueIssuanceGates(agencyId) {
  const agency = await db.agency.findUnique({
    where: { id: agencyId },
    include: { queueSettings: { take: 1, orderBy: { updatedAt: 'desc' } } },
  }).catch(() => null)
  if (!agency) return null // unknown agency — the route's own 404/403 paths apply

  // 0.6.168 FIX — FUNCTION-SCOPE anchor: the queue-full gate at the bottom of
  // this function reads `effectiveMaxActiveReservations` OUTSIDE the plan
  // block below. Declaring it inside the block (`let`, 0.6.166) threw
  // ReferenceError on EVERY fall-through issuance → HTTP 500 on all desktop
  // ticket creation (field: launch self-test "فشل إنشاء الطابور (HTTP 500)").
  // null → queue-full gate keeps the agency row.
  let effectiveMaxActiveReservations = null

  // ── 0.6.163 — PLAN ENFORCEMENT (offline parity with the cloud walk-in
  // route, apps/api/src/routes/agency.ts): issuance used to run with NO
  // subscription checks — a dormant or FREE-tier desktop could issue tickets
  // forever while offline. Cloud contract, mirrored:
  //   · dormant gate WITH the FREE-tier allowance — a never-paid agency on
  //     the FREE catalog plan may still ISSUE tickets (up to the monthly
  //     cap below); a paid tier that expired stays blocked (402).
  //   · walk-in switch — plans with walkInReservation=false cannot issue.
  //   · monthly ticket cap — COUNT(Reservation joinedAt in UTC month) vs
  //     plan.monthlyTicketsCap (-1 = unlimited).
  // Fail-open when no plan row exists locally (same convention as the cloud
  // engine — a missing catalog must never brick a working agency).
  //
  // ── 0.6.166 — SIGNED ENTITLEMENT PREFERENCE (tamper defense): when a
  // verified cloud-signed snapshot exists for THIS agency, its status +
  // benefits REPLACE the local DB rows as ground truth — editing the SQLite
  // file (status='ACTIVE', cap=-1) no longer unlocks anything offline. A file
  // that exists but FAILS signature verification is treated as tampering and
  // locks the gate to the dormant-FREE contract. Only a MISSING file (legacy
  // install / first boot offline) falls back to the DB rows below.
  {
    const entStore = (function () { try { return require('./lib/entitlement-store') } catch { return null } })()
    const ent = entStore ? entStore.resolveEffectiveEntitlement(null, agencyId) : { source: 'db-fallback', payload: null }

    let status, expiryOk, dormantOpsAllowed, walkInAllowed, monthlyCap
    // (effectiveMaxActiveReservations lives at FUNCTION scope — see 0.6.168 FIX above.)

    // ── 0.6.167 — PLAN-INTEGRITY SEAL (db-fallback hardening): a synced device
    // ALWAYS carries a seal row (written after every pull + the initial
    // snapshot — lib/plan-seal.js). If the synced plan rows exist but the seal
    // no longer recomputes against them, the SQLite file was hand-edited — the
    // DB rows may no longer be trusted. And a seal stamped
    // entitlementSeen=true with a MISSING entitlement.json is equally a tamper
    // (the signed snapshot file was deleted — the DELETE-attack).
    let sealTampered = false
    if (ent.source === 'db-fallback') {
      let sealState = 'missing'
      let sealRow = null
      try {
        const planSeal = require('./lib/plan-seal')
        sealState = await planSeal.verifyPlanSeal(db, agencyId)
        if (sealState !== 'missing') sealRow = await planSeal.readSeal(db)
      } catch { sealState = 'missing' }
      if (sealState === 'tampered') {
        sealTampered = true
        console.warn('[LocalAPI] PLAN SEAL TAMPER DETECTED — local DB rows edited by hand; gate locked to dormant-FREE for agency', agencyId)
      } else if (sealState === 'ok' && sealRow && sealRow.entitlementSeen === true) {
        sealTampered = true
        console.warn('[LocalAPI] entitlement.json missing although a signed snapshot was previously delivered — treating as tamper; locked to dormant-FREE')
      } else if (sealState === 'missing') {
        // 0.6.167 hardening — the SEAL-DELETE attack: a device synced by THIS
        // build always carries a seal row (written after every pull + the
        // initial snapshot), so plan rows WITHOUT a seal mean the seal itself
        // was hand-deleted (the same "erase the evidence, edit the rows"
        // move as deleting entitlement.json). Same tamper class, same
        // response. A genuinely never-synced device has NO plan rows and
        // stays on the legacy path (which fails closed on its own — no plan
        // row ⇒ no dormant allowance).
        const planRowCount = await db.subscriptionPlan.count().catch(() => 0)
        if (planRowCount > 0) {
          sealTampered = true
          console.warn('[LocalAPI] PLAN SEAL MISSING although', planRowCount, 'synced plan rows exist — seal row deleted or written by a foreign build; gate locked to dormant-FREE for agency', agencyId)
        }
      }
      // 'mismatch' → seal from another agency binding — no evidence here,
      // EXACTLY the historical DB-row behavior below.
    }

    // 0.6.167 — ONE shared dormant-FREE code path for both tamper classes:
    // invalid-signature ('locked-down') and plan-seal tamper (above).
    const lockedDown = ent.source === 'locked-down' || sealTampered

    if (ent.source === 'entitlement' && ent.payload) {
      const p = ent.payload
      status = String(p.status || '').toUpperCase()
      expiryOk = !p.subscriptionExpiresAt || new Date(p.subscriptionExpiresAt).getTime() > Date.now()
      dormantOpsAllowed = p.benefits.dormantOperations === true
      walkInAllowed = p.benefits.walkInReservation !== false
      monthlyCap = Number(p.benefits.monthlyTicketsCap)
      effectiveMaxActiveReservations = Number(p.benefits.maxActiveReservations)
    } else if (lockedDown && entStore) {
      // entitlement.json existed but FAILED verification — tamper response:
      // enforce the most restrictive dormant-FREE contract, DB ignored.
      // 0.6.167: plan-seal tamper (hand-edited rows / deleted snapshot file)
      // lands on the SAME contract via entStore.lockedDownPayload.
      const p = ent.payload || entStore.lockedDownPayload(agencyId)
      status = String(p.status).toUpperCase()
      expiryOk = true
      dormantOpsAllowed = true
      walkInAllowed = true
      monthlyCap = p.benefits.monthlyTicketsCap
      effectiveMaxActiveReservations = p.benefits.maxActiveReservations
      if (ent.source === 'locked-down') {
        console.warn('[LocalAPI] ENTITLEMENT TAMPER DETECTED (signature invalid) — gate locked to dormant-FREE for agency', agencyId)
      }
    } else if (!lockedDown) {
      // Pre-0.6.166 behavior — synced DB rows (legacy installs / no file yet).
      status = String(agency.subscriptionStatus || '').toUpperCase()
      expiryOk = !agency.subscriptionExpiresAt || new Date(agency.subscriptionExpiresAt).getTime() > Date.now()
      let planRow = agency.subscriptionPlanId
        ? await db.subscriptionPlan.findUnique({ where: { id: agency.subscriptionPlanId } }).catch(() => null)
        : null
      if (!planRow) {
        planRow = await db.subscriptionPlan.findFirst({ where: { name: 'FREE' } }).catch(() => null)
      }
      // 0.6.164 — PLAN-DRIVEN allowance (cloud parity with plan-benefits.ts):
      // whether a NON-ACTIVE subscription may still operate is the plan row's
      // dormantOperations flag (admin-dialed per plan), with the FREE-name
      // fallback for rows synced before the column existed. The walk-in switch
      // + monthly cap checks below still bound whatever the plan grants.
      dormantOpsAllowed = !!planRow && (planRow.dormantOperations === true || planRow.name === 'FREE')
      // 0.6.168 FIX — walk-in must FAIL OPEN when no plan row exists locally
      // (the documented fail-open convention: "a missing catalog must never
      // brick a working agency"). The 0.6.166 rewrite (`!!planRow && …`)
      // inverted it: a device with NO synced plan catalog got walkInAllowed
      // = false → every walk-in 402'd (fresh install / catalog-less device).
      // 0.6.164/0.6.165 semantics restored: only an EXISTING plan row with an
      // explicit walkInReservation === false blocks walk-in.
      walkInAllowed = planRow ? planRow.walkInReservation !== false : true
      monthlyCap = planRow ? Number(planRow.monthlyTicketsCap) : -1
      // effectiveMaxActiveReservations stays null → queue-full keeps the agency row
    }
    // (lockedDown with entStore unavailable leaves the vars unset — the
    //  dormant gate below then answers 402, i.e. still fail-closed.)

    if (!operationalStatus(status) || !expiryOk) {
      if (!dormantOpsAllowed) {
        return {
          status: 402,
          body: {
            success: false,
            code: 'SUBSCRIPTION_DORMANT',
            error: 'Your subscription is inactive, so queue operations are paused. Only agency settings and profile updates are available right now — renew your subscription to resume serving tickets.',
          },
        }
      }
    }
    if (walkInAllowed === false) {
      return {
        status: 402,
        body: {
          success: false,
          code: 'PLAN_LIMIT',
          error: 'Your plan does not include walk-in tickets. Upgrade your subscription to unlock it.',
        },
      }
    }
    const cap = Number(monthlyCap)
    if (Number.isFinite(cap) && cap !== -1) {
      const monthStart = new Date()
      monthStart.setUTCDate(1)
      monthStart.setUTCHours(0, 0, 0, 0)
      const monthEnd = new Date(monthStart)
      monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1)
      const monthlyCount = await db.reservation.count({
        where: { agencyId, joinedAt: { gte: monthStart, lt: monthEnd } },
      }).catch(() => 0)
      if (monthlyCount >= cap) {
        return {
          status: 402,
          body: {
            success: false,
            code: 'PLAN_LIMIT',
            error: `Your plan allows up to ${cap} tickets per month. Upgrade your subscription to add more.`,
          },
        }
      }
    }
  }

  if (!agency.isQueueOpen) {
    return { status: 400, body: { success: false, error: 'Queue is currently closed' } }
  }
  if (agency.queueSettings.length > 0 && agency.queueSettings[0].isPaused) {
    return { status: 400, body: { success: false, error: 'Queue is currently paused' } }
  }
  const activeCount = await db.reservation.count({
    where: { agencyId, status: { in: ['WAITING', 'CALLED'] } },
  }).catch(() => 0)
  // 0.6.166 — when a signed entitlement drives the gate, its
  // maxActiveReservations cap outranks the (user-editable) agency row.
  const maxActiveCap = (effectiveMaxActiveReservations !== null && Number.isFinite(effectiveMaxActiveReservations) && effectiveMaxActiveReservations > 0)
    ? effectiveMaxActiveReservations
    : agency.maxActiveReservations
  if (activeCount >= maxActiveCap) {
    return { status: 400, body: { success: false, error: 'Queue is full' } }
  }
  return null
}

/** ACTIVE/TRIAL subscription statuses (mirror of cloud isSubscriptionOperational status rule). */
function operationalStatus(status) {
  return status === 'ACTIVE' || status === 'TRIAL'
}

// ─── 0.6.167 — resolve the agency's CURRENT plan limits: verified signed
// entitlement first (offline tamper-proof), locked-down contract on tamper,
// synced DB rows as legacy fallback. Mirrors checkQueueIssuanceGates.
// Used by the per-resource plan-limit checks (branches, counters, queues).
async function resolveEffectivePlanLimits(agencyId) {
  const entStore = (function () { try { return require('./lib/entitlement-store') } catch { return null } })()
  const ent = entStore ? entStore.resolveEffectiveEntitlement(null, agencyId) : { source: 'db-fallback', payload: null }
  if ((ent.source === 'entitlement' || ent.source === 'locked-down') && ent.payload) {
    const b = ent.payload.benefits
    return { source: ent.source, benefits: b, planName: ent.payload.planName, displayName: ent.payload.displayName || ent.payload.planName }
  }
  // db-fallback (+ plan-seal tamper → locked-down, same contract)
  try {
    const planSeal = require('./lib/plan-seal')
    const sealState = await planSeal.verifyPlanSeal(db, agencyId)
    if (sealState === 'tampered') {
      const fallback = entStore ? entStore.lockedDownPayload(agencyId) : null
      if (fallback) return { source: 'locked-down', benefits: fallback.benefits, planName: 'FREE', displayName: 'Free' }
    }
  } catch { /* seal layer unavailable — legacy rows */ }
  const agencyRow = await db.agency.findUnique({ where: { id: agencyId }, select: { subscriptionPlanId: true } })
  let plan = agencyRow && agencyRow.subscriptionPlanId ? await db.subscriptionPlan.findUnique({ where: { id: agencyRow.subscriptionPlanId } }) : null
  if (!plan) plan = await db.subscriptionPlan.findFirst({ where: { name: 'FREE' } })
  if (!plan) return null
  return { source: 'db', benefits: plan, planName: plan.name, displayName: plan.displayName || plan.name }
}

/**
 * Defensive write helper for the transition window: when the generated local
 * Prisma client predates a Task 37-d column, a write naming it throws
 * PrismaClientValidationError ("Unknown argument `x`"). `run(withoutColumns)`
 * is invoked once with the offending column names so the caller can retry
 * the write without them (the columns themselves are added to the local
 * SQLite file by the schema convergence pass regardless).
 */
function isUnknownColumnError(err, columns) {
  const msg = String((err && (err.message || err)) || '')
  if (!/Unknown argument|Unknown arg|does not exist in the type/i.test(msg)) return false
  return columns.some((col) => msg.includes(col))
}

/**
 * Stable per-installation device id, persisted in _sync_meta on first use.
 * LocalDeviceCredential is scoped to (user, device) — never global.
 */
async function getDeviceId() {
  const existing = await getLocalMeta('device_id')
  if (existing) return existing
  const id = 'dev-' + randomBytes(12).toString('hex')
  try { await setLocalMeta('device_id', id) } catch { /* next call retries */ }
  return id
}

/** Derive the scrypt verifier hex for a password + salt hex. */
function deriveUnlockVerifier(password, saltHex, params) {
  const p = params || UNLOCK_SCRYPT
  return scryptSync(
    String(password),
    Buffer.from(saltHex, 'hex'),
    p.keylen,
    { N: p.N, r: p.r, p: p.p, maxmem: 128 * 1024 * 1024 }
  ).toString('hex')
}

/** Timing-safe verification of a password against a stored credential. */
function verifierMatches(cred, password) {
  try {
    if (!cred || !cred.verifierHash || !cred.salt) return false
    const candidate = scryptSync(
      String(password),
      Buffer.from(cred.salt, 'hex'),
      UNLOCK_SCRYPT.keylen,
      { N: cred.scryptN || UNLOCK_SCRYPT.N, r: cred.scryptR || UNLOCK_SCRYPT.r, p: cred.scryptP || UNLOCK_SCRYPT.p, maxmem: 128 * 1024 * 1024 }
    )
    const stored = Buffer.from(cred.verifierHash, 'hex')
    if (stored.length !== candidate.length) return false
    return timingSafeEqual(stored, candidate)
  } catch { return false }
}

function cloudBaseUrl() {
  return process.env.BLASTI_CLOUD_URL || 'http://localhost:3003'
}

/**
 * 0.6.67 — cloud fetch with TRANSPARENT retry on transient network failures.
 *
 * Field pattern (stable internet, first try always fails, second passes): the
 * FIRST fetch a freshly-booted local API process makes to the cloud pays the
 * one-time connection costs — DNS resolution (IPv6 fallback on Windows can
 * burn seconds), TCP connect, TLS handshake — and when that budget exceeds
 * the caller's timeout the user sees "requires an internet connection" even
 * though the network is fine. The SECOND attempt reuses the warm connection
 * pool and lands instantly. Instead of forcing the user to be the retry
 * loop, the proxy itself retries thrown network failures (never HTTP error
 * STATUSES — a 400/409/404 is a deterministic answer, not a flake).
 */
async function cloudFetchWithRetry(path, init, opts = {}) {
  const timeoutMs = opts.timeoutMs || 15000
  const attempts = opts.attempts || 2
  const delayMs = opts.delayMs || 1200
  let lastErr = null
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fetch(cloudBaseUrl() + path, { ...init, signal: AbortSignal.timeout(timeoutMs) })
    } catch (err) {
      lastErr = err
      if (attempt < attempts) {
        console.warn(`[LocalAPI] Cloud fetch ${init?.method || 'GET'} ${path} failed (attempt ${attempt}/${attempts}) — retrying in ${delayMs}ms:`, err?.message || err)
        await new Promise((r) => setTimeout(r, delayMs))
      }
    }
  }
  throw lastErr
}

/**
 * 0.6.67 — boot-time cloud warm-up. Right after the local API starts
 * listening, quietly establish the cloud connection (DNS + TCP + TLS land in
 * the SAME connection pool the auth/agency proxies use) so the user's FIRST
 * register/verify/agency-create request of the session is already warm.
 * Best-effort: stops on the first success, gives up silently after ~6 tries,
 * and never blocks or fails the boot.
 */
async function warmCloudConnection() {
  const attempts = 6
  const delayMs = 3000
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(cloudBaseUrl() + '/api/health', { signal: AbortSignal.timeout(5000) })
      if (res.ok) {
        console.log(`[LocalAPI] Cloud warm-up OK (attempt ${attempt}/${attempts}) — connection pool ready for the auth/agency proxies`)
        return true
      }
      console.warn(`[LocalAPI] Cloud warm-up attempt ${attempt}/${attempts}: health answered ${res.status}`)
    } catch (err) {
      console.warn(`[LocalAPI] Cloud warm-up attempt ${attempt}/${attempts} failed:`, err?.message || err)
    }
    if (attempt < attempts) await new Promise((r) => setTimeout(r, delayMs))
  }
  console.warn('[LocalAPI] Cloud warm-up gave up — the proxies still retry per-request, no action needed')
  return false
}

// Secrecy-0.6.48 — the desktop local API signs its cloud login proxy with
// the SAME desktop attestation secret as the Electron main process. Before
// this, the proxy sent NO platform identity at all, so the cloud minted
// every desktop-proxied session JWT with platform:'web' — silently
// bypassing the role×platform matrix (Security-0.6.13).
const { buildDesktopAttestation } = require('../client-attestation');

/**
 * Attempt a cloud login (username + password) from the local API. Used when
 * the local profile has no unlock credential yet (first login through the
 * LAN-failover path) or no local profile at all. NEVER throws.
 */
async function cloudLoginProxy(username, password, extra) {
  const base = cloudBaseUrl()
  try {
    const res = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Security-0.6.13 identity + Secrecy-0.6.48 signed proof: the cloud
        // now bakes 'desktop' (verified) into the minted session JWT, so the
        // desktop app can only ever hold AGENCY sessions — exactly like the
        // direct browser→cloud path already did.
        'x-blasti-client': 'desktop',
        'x-blasti-attest': buildDesktopAttestation(),
      },
      body: JSON.stringify(Object.assign({ username, password }, extra || {})),
      signal: AbortSignal.timeout(8000),
    })
    let data = null
    try { data = await res.json() } catch { /* non-JSON error body */ }
    return { ok: res.ok, status: res.status, data }
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || 'cloud unreachable' }
  }
}

/**
 * Fast cloud reachability probe (Task 67). MUST hit /api/health — behind the
 * VPS Caddy gateway only /api/* reaches the API; bare /health is answered by
 * the Next.js web app (404), which made online users look offline.
 */
async function isCloudReachable(timeoutMs) {
  try {
    const res = await fetch(cloudBaseUrl() + '/api/health', {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs || 2500),
    })
    return res.ok
  } catch {
    return false
  }
}

// ─── UNIFIED QUEUE / Enhanced Online Operational Mode ────────────────────────
//
// When the central API is reachable it is the DEFINITIVE source of truth for
// every branch-staff queue operation: ticket-calling, reservation-creation
// and status updates are executed there as ONE atomic, idempotent,
// OCC-guarded PostgreSQL transaction, then mirrored into the local SQLite
// mirror. When the cloud is unreachable, the proven local-first outbox path
// still applies below each route's online branch.
//
// NEVER log an outbox row for an operation the CENTRAL API already applied —
// Reservation pushes replay unconditionally (no updatedAt column), so a
// replayed local outcome could clobber a newer central state.

/**
 * Cached online verdict from the sync engine (fast path: zero round trips
 * when the cloud socket is live or the verdict is <15s old). Returns
 * true/false, or null when the engine has no verdict yet (treat as offline).
 */
function cloudOnlineFast() {
  try {
    // Lazy require — sync-service lazily requires ./index (circular dep).
    const syncService = require('./sync-service')
    if (syncService && typeof syncService.cloudReachableFast === 'function') {
      return syncService.cloudReachableFast()
    }
  } catch { /* engine not started — treat as offline */ }
  return null
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Forward a queue mutation to the central API with an idempotency key.
 *
 * Idempotency contract: the SAME X-Idempotency-Key is reused across internal
 * retries — if the first attempt actually landed, the cloud's
 * idempotencyGuard replays the STORED response instead of executing twice
 * ("prevent the same operation executing twice due to request
 * retransmission"). The renderer's own key is forwarded when present so a
 * renderer-level retransmission maps to the same central execution.
 *
 * Retry contract (automatic retries on concurrent-operation conflicts):
 *   - 409 conflict → retry with the same key (a fresh execution claims the
 *     NEXT ticket; a stored one replays).
 *   - network error / timeout / 5xx / 429 / 408 → retry with backoff.
 *   - 401 / 423 → NEVER retried and NEVER masked as offline — the session
 *     was rejected (Task 33-C principle): surfaced as errorKind 'AUTH'.
 *   - other 4xx → definitive business answer, errorKind 'CLIENT'.
 * Exhausted retryable failures → errorKind 'UNREACHABLE' (caller falls back
 * to the local outbox path — full offline-mode behavior preserved).
 *
 * Returns { ok, status, data, errorKind, error } — never throws.
 */
async function callCentralQueueApi(method, path, body, opts) {
  opts = opts || {}
  const base = cloudBaseUrl()
  const maxAttempts = opts.maxAttempts || 3
  const idempotencyKey = opts.idempotencyKey || ('qop-' + require('crypto').randomUUID())
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetch(base + path, {
        method,
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': idempotencyKey,
          ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(opts.timeoutMs || 6000),
      })
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      if (res.ok) return { ok: true, status: res.status, data, errorKind: null }
      // Auth rejection is definitive — surface it, never go local silently.
      if (res.status === 401 || res.status === 423) {
        return { ok: false, status: res.status, data, errorKind: 'AUTH' }
      }
      // Concurrent-operation conflict: the central claim/tx lost a race —
      // retrying re-evaluates the queue (a landed attempt replays instead).
      if (res.status === 409) {
        if (attempt < maxAttempts) { await sleep(350); continue }
        return { ok: false, status: res.status, data, errorKind: 'CONFLICT' }
      }
      // Transient failures (cloud hiccup / rate limit / gateway timeout).
      if (res.status >= 500 || res.status === 429 || res.status === 408) {
        if (attempt < maxAttempts) { await sleep(400 * attempt); continue }
        return { ok: false, status: res.status, data, errorKind: 'UNREACHABLE' }
      }
      // Definitive business answer (paused, closed, ONLY_SCHEDULED_WAITING,
      // OCCUPY_COUNTER_FIRST, PERMISSION_DENIED, …) — pass through verbatim.
      return { ok: false, status: res.status, data, errorKind: 'CLIENT' }
    } catch (err) {
      // Network error / timeout — retry with the SAME idempotency key: if the
      // request landed despite the client-side timeout, the replay path
      // returns the stored response instead of double-executing.
      if (attempt < maxAttempts) { await sleep(400 * attempt); continue }
      return { ok: false, status: 0, data: null, error: err?.message || 'cloud unreachable', errorKind: 'UNREACHABLE' }
    }
  }
  return { ok: false, status: 0, data: null, errorKind: 'UNREACHABLE' }
}

/**
 * Map a queue action to the exact local/central state delta (both paths use
 * THIS mapping so the local mirror always matches the central outcome).
 */
function queueActionUpdateData(action, now) {
  if (action === 'complete') return { status: 'COMPLETED', completedAt: now }
  if (action === 'no_show') return { status: 'NO_SHOW', skippedAt: now }
  if (action === 'cancel') return { status: 'CANCELLED', cancelledAt: now }
  if (action === 'serve') return { status: 'SERVING' }
  if (action === 'recall') return { status: 'CALLED', calledAt: now }
  return { status: action }
}

/**
 * Apply an authoritative CENTRAL claim (call-next) to the local mirror —
 * WITHOUT an outbox row (the cloud owns this change; the immediate pull
 * reconciles counter links and anything else).
 */
async function applyCentralClaimLocally(centralRes, agencyId) {
  if (!centralRes || !centralRes.id || !db) return
  try {
    const localRow = await db.reservation.findUnique({ where: { id: centralRes.id } }).catch(() => null)
    if (localRow && localRow.status === 'WAITING') {
      const data = { status: 'CALLED', calledAt: centralRes.calledAt ? new Date(centralRes.calledAt) : new Date() }
      if (centralRes.counterId !== undefined) data.counterId = centralRes.counterId
      await db.reservation.update({ where: { id: centralRes.id }, data })
    }
    // Mirror the authoritative "now serving" number for kiosks/dashboards.
    if (typeof centralRes.queueNumber === 'number') {
      const qs = await db.queueSettings.findFirst({ where: { agencyId } }).catch(() => null)
      if (qs) {
        await db.queueSettings.update({ where: { id: qs.id }, data: { currentServingNumber: centralRes.queueNumber } }).catch(() => {})
      }
    }
    try {
      const syncService = require('./sync-service')
      if (syncService && syncService.triggerSyncNow) syncService.triggerSyncNow()
    } catch { /* non-fatal */ }
  } catch (e) {
    // The mirror is best-effort — the pull brings the authoritative row.
    console.warn('[LocalAPI] applyCentralClaimLocally failed (pull will reconcile):', e?.message || e)
  }
}

/**
 * Mirror a CENTRALLY-created reservation into the local DB (walk-ins) —
 * skipped when the row already exists (idempotent); never outboxed.
 */
async function mirrorCentralReservationCreate(centralRes) {
  if (!centralRes || !centralRes.id || !db) return
  try {
    const existing = await db.reservation.findUnique({ where: { id: centralRes.id } }).catch(() => null)
    if (existing) return
    await db.reservation.create({
      data: {
        id: centralRes.id,
        agencyId: centralRes.agencyId,
        serviceId: centralRes.serviceId,
        userId: centralRes.userId ?? null,
        queueNumber: typeof centralRes.queueNumber === 'number' ? centralRes.queueNumber : 0,
        displayNumber: centralRes.displayNumber || '',
        status: centralRes.status || 'WAITING',
        isWalkIn: !!centralRes.isWalkIn,
        walkInCustomerName: centralRes.walkInCustomerName ?? null,
        joinedAt: centralRes.joinedAt ? new Date(centralRes.joinedAt) : new Date(),
        estimatedWait: typeof centralRes.estimatedWait === 'number' ? centralRes.estimatedWait : 0,
      },
    })
    try {
      const syncService = require('./sync-service')
      if (syncService && syncService.triggerSyncNow) syncService.triggerSyncNow()
    } catch { /* non-fatal */ }
  } catch (e) {
    console.warn('[LocalAPI] mirrorCentralReservationCreate failed (pull will reconcile):', e?.message || e)
  }
}

/**
 * Apply an authoritative CENTRAL status update to the local mirror — same
 * delta mapping as the local path, plus the counter unlink on terminal
 * actions (parity with the cloud PATCH), never outboxed.
 */
async function applyCentralStatusLocally(reservationId, action) {
  if (!db) return
  try {
    const updateData = queueActionUpdateData(action, new Date())
    const row = await db.reservation.findUnique({ where: { id: reservationId } }).catch(() => null)
    if (row) await db.reservation.update({ where: { id: reservationId }, data: updateData })
    if (['complete', 'no_show', 'cancel'].includes(action)) {
      await db.counter.updateMany({
        where: { currentReservationId: reservationId },
        data: { currentReservationId: null },
      }).catch(() => {})
    }
    try {
      const syncService = require('./sync-service')
      if (syncService && syncService.triggerSyncNow) syncService.triggerSyncNow()
    } catch { /* non-fatal */ }
  } catch (e) {
    console.warn('[LocalAPI] applyCentralStatusLocally failed (pull will reconcile):', e?.message || e)
  }
}

/**
 * Create/update the LOCAL OPERATIONAL User row from a cloud login user
 * object — PROFILE-ONLY. Authentication secrets are never written here
 * (passwordHash stays NULL for synced profiles).
 *
 * Task 5: `overrides` carries Algeria address fields captured from a
 * register request body (wilaya two-digit code + commune Latin name) — the
 * cloud register projection may not include them on older clouds, so the
 * request body is the source of truth at registration time. Only non-empty
 * string values are written; login/verify flows pass no overrides and never
 * clear existing values.
 */
async function upsertLocalUserFromCloud(cloudUser, overrides) {
  if (!cloudUser || !cloudUser.id || !db.user) return null
  const profile = {
    username: cloudUser.username || cloudUser.email || ('user-' + String(cloudUser.id).slice(-8)),
    fullName: cloudUser.fullName || cloudUser.name || '',
    email: cloudUser.email ?? null,
    phoneNumber: cloudUser.phoneNumber ?? null,
    shortAppId: cloudUser.shortAppId ?? null,
    // UID-0.6.14 — mirror the cloud-assigned immutable UID (null for legacy
    // clouds / super admin). Never written from any local path afterwards.
    uid: cloudUser.uid ?? null,
    role: cloudUser.role || 'CUSTOMER',
    language: cloudUser.language || 'ar',
    avatarUrl: cloudUser.avatarUrl ?? null,
    isActive: cloudUser.isActive !== false,
  }
  // Task 5 — Algeria address (cloud value first, request-body override as
  // fallback; only non-empty strings, never cleared).
  const wilaya = (typeof overrides?.wilaya === 'string' && overrides.wilaya.trim())
    ? overrides.wilaya.trim().padStart(2, '0')
    : (typeof cloudUser.wilaya === 'string' && cloudUser.wilaya.trim() ? cloudUser.wilaya.trim().padStart(2, '0') : null)
  const commune = (typeof overrides?.commune === 'string' && overrides.commune.trim())
    ? overrides.commune.trim()
    : (typeof cloudUser.commune === 'string' && cloudUser.commune.trim() ? cloudUser.commune.trim() : null)
  if (wilaya) profile.wilaya = wilaya
  if (commune) profile.commune = commune
  // Task 48 (layer 3): login-path stale-generation rescue. The cloud may
  // have re-seeded — same email/username, NEW user id — while the local User
  // table still holds the previous generation's row. Upsert-by-id then dies
  // with P2002 on the unique columns. Probe the identity columns, delete the
  // stale row (different id), and retry the upsert exactly once.
  try {
    await db.user.upsert({
      where: { id: cloudUser.id },
      update: profile,
      create: Object.assign({ id: cloudUser.id }, profile),
    })
  } catch (e) {
    const isUnique = (e && e.code === 'P2002') || /UNIQUE constraint failed/i.test(String((e && e.message) || ''))
    if (!isUnique) throw e
    let rescued = false
    for (const field of ['email', 'username']) {
      const value = profile[field]
      if (!value) continue
      const stale = await db.user.findFirst({ where: { [field]: value } }).catch(() => null)
      if (stale && stale.id !== cloudUser.id) {
        try {
          await db.user.delete({ where: { id: stale.id } })
        } catch (delErr) {
          // FIELD FIX — the stale row is FK-referenced (locally synced staff,
          // reservations…). ADOPT the children into the cloud id, then delete.
          await adoptChildrenThenDelete(db, 'User', stale.id, cloudUser.id)
        }
        rescued = true
      }
    }
    if (!rescued) throw e
    await db.user.upsert({
      where: { id: cloudUser.id },
      update: profile,
      create: Object.assign({ id: cloudUser.id }, profile),
    })
    console.warn('[LocalAPI] Unique-conflict resolved for user ' + cloudUser.id + ' — stale-generation row replaced')
  }
  return Object.assign({ id: cloudUser.id }, profile)
}

// ─── Task 51: Agency location payload builder (spec §2/§3) ──────────────────
// Mirrors the CLOUD contract exactly — apps/api/src/lib/validations.ts range/
// enum checks + buildAgencyLocationPatch (apps/api/src/lib/map-settings.ts)
// pair semantics — so an offline save written locally replays to the cloud
// with the SAME acceptance rules (a locally-accepted payload the cloud would
// 400 would otherwise loop as permanent_failed in the outbox).
//
//   - latitude  −90..90 or null   → else 400 "latitude must be between -90 and 90"
//   - longitude −180..180 or null → else 400 "longitude must be between -180 and 180"
//   - both numbers → pair write + locationUpdatedAt = now (SERVER-stamped,
//     never client-set — the UI strips it from the body)
//   - both null   → explicit clear ("not set by the user yet" round-trip);
//     locationUpdatedAt is left untouched, same as the cloud
//   - half pair   → 400 "latitude and longitude must be provided together ..."
//   - postalCode: string ≤ 20 chars or null
//   - locationVerified ∈ VERIFIED | UNVERIFIED | MANUAL
//   - locationSource  ∈ GOOGLE | OPENFREEMAP | MANUAL | DEVICE_GPS
//
// Returns { ok: true, data } where data contains ONLY the location fields
// present in the body (undefined = unchanged), or { ok: false, error } for the
// caller to answer 400.
const AGENCY_LOCATION_VERIFIED_VALUES = ['VERIFIED', 'UNVERIFIED', 'MANUAL']
const AGENCY_LOCATION_SOURCE_VALUES = ['GOOGLE', 'OPENFREEMAP', 'MANUAL', 'DEVICE_GPS']

function buildAgencyLocationUpdate(body) {
  const data = {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: true, data }

  // Coordinate range/type checks (before pair semantics — same order as the
  // cloud: zod rejects a bad coordinate 400 before buildAgencyLocationPatch).
  // null is NOT a type error here — it is nullable in the cloud schema and
  // drives the explicit-clear case in the pair semantics below.
  for (const field of ['latitude', 'longitude']) {
    const v = body[field]
    if (v === undefined || v === null) continue
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      return { ok: false, error: `${field} must be a number` }
    }
    const min = field === 'latitude' ? -90 : -180
    const max = field === 'latitude' ? 90 : 180
    if (v < min || v > max) {
      return { ok: false, error: `${field} must be between ${min} and ${max}` }
    }
  }

  // Pair semantics (mirrors buildAgencyLocationPatch).
  const latPresent = body.latitude !== undefined
  const lngPresent = body.longitude !== undefined
  if (latPresent || lngPresent) {
    const lat = latPresent ? body.latitude : undefined
    const lng = lngPresent ? body.longitude : undefined
    if (lat === null && lng === null) {
      data.latitude = null
      data.longitude = null
    } else if (typeof lat === 'number' && typeof lng === 'number') {
      data.latitude = lat
      data.longitude = lng
      data.locationUpdatedAt = new Date()
    } else {
      return {
        ok: false,
        error: 'latitude and longitude must be provided together (both numbers, or both null to clear the location)',
      }
    }
  }

  if (body.postalCode !== undefined) {
    if (body.postalCode !== null && (typeof body.postalCode !== 'string' || body.postalCode.length > 20)) {
      return { ok: false, error: 'postalCode must be a string of at most 20 characters' }
    }
    data.postalCode = body.postalCode
  }

  if (body.locationVerified !== undefined) {
    if (!AGENCY_LOCATION_VERIFIED_VALUES.includes(body.locationVerified)) {
      return { ok: false, error: 'locationVerified must be one of VERIFIED, UNVERIFIED, MANUAL' }
    }
    data.locationVerified = body.locationVerified
  }

  if (body.locationSource !== undefined) {
    if (!AGENCY_LOCATION_SOURCE_VALUES.includes(body.locationSource)) {
      return { ok: false, error: 'locationSource must be one of GOOGLE, OPENFREEMAP, MANUAL, DEVICE_GPS' }
    }
    data.locationSource = body.locationSource
  }

  return { ok: true, data }
}

/**
 * Store/refresh THIS user's LocalDeviceCredential for THIS device from a
 * plaintext password (the only moment the password exists locally), and
 * optionally persist the keep-signed-in preference.
 */
async function storeDeviceCredential(userId, password, keepSignedIn) {
  if (!db.localDeviceCredential) {
    console.warn('[LocalAPI] localDeviceCredential model unavailable — regenerate the Prisma client (cd packages/db && npx prisma generate)')
    return null
  }
  const deviceId = await getDeviceId()
  const salt = randomBytes(16).toString('hex')
  const verifierHash = deriveUnlockVerifier(password, salt)
  const existing = await db.localDeviceCredential.findUnique({
    where: { userId_deviceId: { userId, deviceId } },
  }).catch(() => null)
  if (existing) {
    await db.localDeviceCredential.update({
      where: { id: existing.id },
      data: { verifierHash, salt, revokedAt: null },
    })
  } else {
    await db.localDeviceCredential.create({ data: { userId, deviceId, verifierHash, salt } })
  }
  if (typeof keepSignedIn === 'boolean') {
    await setLocalMeta('keep_signed_in', keepSignedIn ? 'true' : 'false')
  }
  return deviceId
}

// ─── Event Emitter (UI reactivity) ────────────────────────────────────────

/**
 * Emit a local event to all registered UI listeners.
 * @param {string} event
 * @param {object} payload
 */
function emitEvent(event, payload) {
  for (const cb of eventListeners) {
    try {
      cb(event, payload)
    } catch (err) {
      console.error('[LocalAPI] Event listener error:', err)
    }
  }
}

/**
 * Register a callback for local events.
 * @param {(event: string, payload: any) => void} callback
 * @returns {() => void} unsubscribe function
 */
function onEvent(callback) {
  eventListeners.push(callback)
  return () => {
    eventListeners = eventListeners.filter((cb) => cb !== callback)
  }
}

// ─── Mutation Listeners (local→cloud sync immediacy) ──────────────────

/**
 * Register a callback fired (fire-and-forget) after every pending mutation
 * is logged. main.js wires this to syncService.onLocalMutation() so the
 * outbox replays to the cloud immediately when online.
 * NOTE: do NOT require sync-service from inside this module at top level —
 * sync-service lazily requires ./index (circular dependency).
 * @param {() => void} callback
 * @returns {() => void} unsubscribe function
 */
function setMutationListener(callback) {
  mutationListeners.push(callback)
  return () => {
    mutationListeners = mutationListeners.filter((cb) => cb !== callback)
  }
}

function notifyMutationLogged() {
  for (const cb of mutationListeners) {
    try {
      cb()
    } catch (err) {
      console.error('[LocalAPI] Mutation listener error:', err)
    }
  }
}

// ─── Auth Middleware ──────────────────────────────────────────────────────

/** Short fingerprint of a token for SAFE console logging (never the full token). */
function tokenFingerprint(token) {
  if (!token) return '(null)'
  const s = String(token)
  return s.slice(0, 10) + '…(len ' + s.length + ')'
}

/**
 * Is the given token the previous session token, still inside the grace
 * window? (Task 41 — see the rotation-grace note at the top of this file.)
 * Timing-safe, same as the current-token compare.
 */
function matchesPreviousSessionToken(token) {
  if (!token || !previousSessionToken) return false
  if (Date.now() - previousSessionTokenAt > SESSION_TOKEN_GRACE_MS) return false
  try {
    const a = Buffer.from(previousSessionToken, 'utf-8')
    const b = Buffer.from(token, 'utf-8')
    return a.length === b.length && timingSafeEqual(a, b)
  } catch {
    return false
  }
}

function previousSessionTokenValid() {
  return !!previousSessionToken && Date.now() - previousSessionTokenAt <= SESSION_TOKEN_GRACE_MS
}

/**
 * Assign a new session (token + user). Whenever the token CHANGES, the
 * outgoing token is kept as the rotation-grace predecessor so in-flight
 * renderer sessions (stale localStorage token) keep working instead of
 * 401-ing mid-rotation. `source` labels the rotation in the console log.
 */
function assignSession(token, user, source) {
  if (!token || !user || typeof user !== 'object') {
    console.warn('[LocalAPI] assignSession called with invalid args — skipping (source=' + (source || 'unknown') + ')')
    diagLog('SESSION assign REJECTED — invalid args (source=' + (source || 'unknown') + ')')
    return
  }
  const rotated = !!sessionToken && sessionToken !== token
  if (rotated) {
    previousSessionToken = sessionToken
    previousSessionTokenAt = Date.now()
    // Token rotation is the #1 suspect for transient 401s → always record it.
    diagLog('SESSION token ROTATED (source=' + (source || 'unknown') + ') ' +
      tokenFingerprint(sessionToken) + ' → ' + tokenFingerprint(token) +
      ' — predecessor valid for ' + Math.round(SESSION_TOKEN_GRACE_MS / 60000) + 'm grace')
  } else if (!sessionToken) {
    diagLog('SESSION established (source=' + (source || 'unknown') + ') token=' + tokenFingerprint(token) + ' user=' + (user.username || user.id))
  }
  sessionToken = token
  sessionUser = user
}

/**
 * Middleware that validates the session token and attaches user + db to context.
 */
// ─── 0.6.108 — OFFLINE customer session verification (QR walk-in import) ────
// A CUSTOMER phone on the branch WiFi imports a kiosk walk-in ticket by
// POSTing its CLOUD session JWT to POST /api/reservations/import-walk-in on
// this local API. The local requireAuth() only knows the desktop's own
// session token + LAN device tokens, so without this helper the phone could
// NEVER authenticate locally and the offline import was impossible (a hard
// violation of the offline-first directive for kiosk flows).
//
// The cloud session JWT is HS256-signed with NEXTAUTH_SECRET (apps/api
// lib/auth.ts — createSessionToken), and the desktop process already holds
// that secret (it mints the QR import tokens with it), so we can verify the
// customer's token FULLY OFFLINE with plain Node crypto — no cloud hop, no
// new dependency. Only accepts HS256 (algorithm-confusion safe, mirroring the
// cloud's `algorithms: ['HS256']` guard) and a non-expired `exp`.
// 0.7.11 — س3-14 (audit): the hardcoded development fallback secret is GONE.
// When NEXTAUTH_SECRET is absent we now use a per-installation RANDOM secret
// (persisted under <userData>/secrets.json) via lib/install-secrets — an
// attacker who read the public source can no longer forge customer-session
// JWTs offline.
const { effectiveJwtSecret } = require('./lib/install-secrets')

function verifyCustomerSessionJwtOffline(token) {
  try {
    const parts = String(token || '').split('.')
    if (parts.length !== 3) return null
    const [h64, p64, s64] = parts
    const header = JSON.parse(Buffer.from(h64, 'base64url').toString('utf8'))
    if (!header || header.alg !== 'HS256') return null
    const secret = Buffer.from(effectiveJwtSecret(), 'utf8')
    const expected = createHmac('sha256', secret).update(h64 + '.' + p64).digest('base64url')
    const a = Buffer.from(expected, 'utf8')
    const b = Buffer.from(String(s64), 'utf8')
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null
    const claims = JSON.parse(Buffer.from(p64, 'base64url').toString('utf8'))
    if (!claims || !claims.id || !claims.exp) return null
    if (Math.floor(Date.now() / 1000) >= claims.exp) return null
    return claims
  } catch {
    return null
  }
}

function requireAuth() {
  return async (c, next) => {
    const token =
      c.req.header('Authorization')?.replace('Bearer ', '') ||
      c.req.header('X-Local-Token') ||
      c.req.query('token')

    if (!token) {
      diagLog('AUTH 401 AUTH_NO_TOKEN — request presented no token')
      return c.json({ success: false, error: 'Authentication required', code: 'AUTH_NO_TOKEN' }, 401)
    }

    if (!sessionToken) {
      diagLog('AUTH 401 AUTH_NO_SESSION — local API has no active session (IPC import not yet fired?)')
      return c.json({ success: false, error: 'No active session', code: 'AUTH_NO_SESSION' }, 401)
    }

    // Critical: also check sessionUser is non-null.
    // After a Fast Refresh or app reload, the renderer rehydrates from
    // localStorage (token + user) but the IPC setLocalApiSession may not
    // have fired yet, leaving sessionToken set (from a previous import-session
    // HTTP call or IPC) but sessionUser null.
    if (!sessionUser) {
      diagLog('AUTH 401 AUTH_USER_NOT_LOADED — token present but sessionUser null (sessionUser/token desync)')
      return c.json({ success: false, error: 'No active session (user not loaded)', code: 'AUTH_USER_NOT_LOADED' }, 401)
    }

    // Timing-safe comparison — current token first, then the rotation-grace
    // predecessor (Task 41). A stale renderer token must NOT 401 mid-rotation.
    let tokenValid = false
    let viaGrace = false
    try {
      const expectedBuf = Buffer.from(sessionToken, 'utf-8')
      const providedBuf = Buffer.from(token, 'utf-8')
      tokenValid =
        expectedBuf.length === providedBuf.length &&
        timingSafeEqual(expectedBuf, providedBuf)
      if (!tokenValid && matchesPreviousSessionToken(token)) {
        tokenValid = true
        viaGrace = true
      }
    } catch {
      tokenValid = false
    }
    if (!tokenValid) {
      // R-21F: per-device LAN tokens (answer 3) — a follower device that
      // joined this master presents its HMAC token instead of the shared
      // cloud session. Verified against the joined-device registry; the
      // device's identity snapshot (captured at join) becomes the user.
      const deviceRec = lanAuthority.verifyDeviceToken(token)
      if (deviceRec) {
        if (db) {
          c.set('user', {
            id: deviceRec.userId || 'lan-device-' + deviceRec.deviceId,
            username: deviceRec.username || deviceRec.name || 'lan-device',
            role: deviceRec.role || 'STAFF',
            agencyId: deviceRec.agencyId || null,
            branchId: deviceRec.branchId || null,
            lanDevice: { deviceId: deviceRec.deviceId, platform: deviceRec.platform, joinedAt: deviceRec.joinedAt },
          })
          c.set('db', db)
          try { diagLog('LAN-AUTH device-token accept device=' + deviceRec.deviceId + ' platform=' + deviceRec.platform) } catch { /* ignore */ }
          await next()
          return
        }
        diagLog('LAN-AUTH device-token valid but 503 DB_NOT_READY')
        return c.json({ success: false, error: 'Local database not ready', code: 'DB_NOT_READY' }, 503)
      }
      // Task 41 — actionable rejection log: fingerprints of what was presented
      // vs what the session holds, so token-mismatch reports are diagnosable
      // from the console alone. Also written to the rolling diag file.
      diagLog('AUTH 401 AUTH_TOKEN_MISMATCH — presented=' + tokenFingerprint(token) +
        ' current=' + tokenFingerprint(sessionToken) +
        ' previous=' + (previousSessionTokenValid() ? tokenFingerprint(previousSessionToken) : '(none/expired)'))
      return c.json({ success: false, error: 'Invalid session token', code: 'AUTH_TOKEN_MISMATCH' }, 401)
    }
    if (viaGrace) {
      // Task 67: tell the renderer (cross-origin-readably) that a fresher
      // token exists — api-client/fetch-with-retry then run one adopt-session
      // catch-up instead of presenting the predecessor for the whole grace
      // window (the old endless "grace-window accept" log spam).
      try { c.header('X-Blasti-Session-Rotated', '1') } catch { /* header is best-effort */ }
      diagLog('AUTH grace-window accept — predecessor (rotated) token accepted (user=' + (sessionUser.username || sessionUser.id) + ') — renderer should adopt the fresh token via POST /api/auth/adopt-session')
    }

    // Task 33-C: honor the workspace LOCK. A REVOKED authorization blocks
    // every protected route (423 Locked) even when the token itself still
    // matches — e.g. a renderer that re-imports a stale session from
    // localStorage after the cloud confirmed the revocation. Cache-backed
    // (short TTL) so this adds no per-request SQL query.
    try {
      const authz = await getAuthorizationStatus()
      if (authz === 'REVOKED') {
        return c.json({
          success: false,
          error: 'Authorization revoked — please sign in again',
          code: 'AUTHORIZATION_REVOKED',
        }, 423)
      }
    } catch { /* meta read failure must never wedge auth */ }

    // Guard: if db (PrismaClient) is not initialized, no data queries can run.
    // Return 503 so the client knows to retry later rather than getting a
    // cryptic 500 from a null-pointer crash inside the route handler.
    if (!db) {
      diagLog('AUTH ok but 503 DB_NOT_READY — PrismaClient not initialized yet (dashboard must retry)')
      return c.json({ success: false, error: 'Local database not ready (PrismaClient not initialized)', code: 'DB_NOT_READY' }, 503)
    }

    // Attach user and db to context
    c.set('user', sessionUser)
    c.set('db', db)
    await next()
  }
}

/**
 * Helper: get agencyId from session user, return 403 if missing.
 */
function requireAgencyId(c) {
  const user = c.get('user')
  const agencyId = user?.agencyId
  if (!agencyId) {
    c.json({ success: false, error: 'No agency associated with this account' }, 403)
    return null
  }
  return agencyId
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function parsePagination(c) {
  return {
    take: Math.min(parseInt(c.req.query('take') || '50', 10), 200),
    skip: parseInt(c.req.query('skip') || '0', 10),
  }
}

function todayStartMs() {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d
}

function todayEndMs() {
  const d = new Date()
  d.setHours(23, 59, 59, 999)
  return d
}

// ─── Offline Mutation Queue (write-ahead log) ───────────────────────────

let _pendingMutationsBigintDone = false

/**
 * One-time in-place migration: legacy `_pending_mutations` tables declared
 * `created_at`/`last_attempt_at` as INTEGER. quaint binds INTEGER columns as
 * Int32 and epoch-millis values (Date.now()) overflow — every outbox insert
 * would fail with "does not fit in an INT column". SQLite cannot ALTER a
 * column type, so the table is rebuilt (rows preserved) with BIGINT columns.
 */
async function _migratePendingMutationsBigint() {
  if (_pendingMutationsBigintDone || !db) return
  try {
    const cols = await db.$queryRawUnsafe('PRAGMA table_info("_pending_mutations")')
    if (!cols || cols.length === 0) return
    const createdCol = cols.find((c) => c.name === 'created_at')
    if (!createdCol || String(createdCol.type || '').toUpperCase() === 'BIGINT') {
      _pendingMutationsBigintDone = true
      return
    }
    console.log('[LocalAPI] Migrating _pending_mutations timestamps INTEGER → BIGINT')
    await db.$executeRawUnsafe('ALTER TABLE "_pending_mutations" RENAME TO "_pending_mutations_old"')
    await db.$executeRawUnsafe(
      'CREATE TABLE "_pending_mutations" (' +
      '"id" TEXT PRIMARY KEY,' +
      '"method" TEXT NOT NULL,' +
      '"path" TEXT NOT NULL,' +
      '"body" TEXT,' +
      '"headers" TEXT,' +
      '"status" TEXT NOT NULL DEFAULT \'pending\',' +
      '"attempts" INTEGER NOT NULL DEFAULT 0,' +
      '"max_attempts" INTEGER NOT NULL DEFAULT 5,' +
      '"created_at" BIGINT NOT NULL,' +
      '"last_attempt_at" BIGINT,' +
      '"last_error" TEXT,' +
      '"response_data" TEXT,' +
      '"idempotency_key" TEXT' +
      ')'
    )
    // The old table's shape varies by install age — introspect before copying.
    const oldCols = await db.$queryRawUnsafe('PRAGMA table_info("_pending_mutations_old")')
    const oldNames = new Set((oldCols || []).map((c) => c.name))
    const headersExpr = oldNames.has('headers') ? '"headers"' : 'NULL'
    const idemExpr = oldNames.has('idempotency_key') ? '"idempotency_key"' : 'NULL'
    const attemptsExpr = oldNames.has('attempts') ? '"attempts"' : '0'
    const maxAttemptsExpr = oldNames.has('max_attempts') ? '"max_attempts"' : '5'
    const lastAttemptExpr = oldNames.has('last_attempt_at') ? '"last_attempt_at"' : 'NULL'
    const lastErrorExpr = oldNames.has('last_error') ? '"last_error"' : 'NULL'
    const statusExpr = oldNames.has('status') ? '"status"' : "'pending'"
    await db.$executeRawUnsafe(
      'INSERT OR IGNORE INTO "_pending_mutations" ' +
      '("id","method","path","body","headers","status","attempts","max_attempts","created_at","last_attempt_at","last_error","response_data","idempotency_key") ' +
      'SELECT "id","method","path","body",' + headersExpr + ',' + statusExpr + ',' + attemptsExpr + ',' + maxAttemptsExpr + ',"created_at",' + lastAttemptExpr + ',' + lastErrorExpr + ',"response_data",' + idemExpr + ' ' +
      'FROM "_pending_mutations_old"'
    )
    await db.$executeRawUnsafe('DROP TABLE "_pending_mutations_old"')
    await db.$executeRawUnsafe(
      'CREATE INDEX IF NOT EXISTS "idx_pending_mutations_status" ON "_pending_mutations"("status")'
    )
    await db.$executeRawUnsafe(
      'CREATE UNIQUE INDEX IF NOT EXISTS "idx_pending_mutations_idem" ON "_pending_mutations"("idempotency_key")'
    ).catch(() => {})
    _pendingMutationsBigintDone = true
    console.log('[LocalAPI] _pending_mutations timestamps migrated to BIGINT')
  } catch (e) {
    console.warn('[LocalAPI] _pending_mutations BIGINT migration skipped:', e.message)
  }
}

/**
 * Create the _pending_mutations table if it doesn't exist.
 * Also (guarded) adds the v2 `idempotency_key` column + unique index and
 * backfills legacy rows. Existing table name/columns are never changed
 * (backward compat).
 */
async function ensurePendingMutationsTable() {
  if (!db) return
  try {
    await db.$executeRawUnsafe(
      'CREATE TABLE IF NOT EXISTS "_pending_mutations" (' +
      '"id" TEXT PRIMARY KEY,' +
      '"method" TEXT NOT NULL,' +
      '"path" TEXT NOT NULL,' +
      '"body" TEXT,' +
      '"headers" TEXT,' +
      '"status" TEXT NOT NULL DEFAULT \'pending\',' +
      '"attempts" INTEGER NOT NULL DEFAULT 0,' +
      '"max_attempts" INTEGER NOT NULL DEFAULT 5,' +
      '"created_at" BIGINT NOT NULL,' +
      '"last_attempt_at" BIGINT,' +
      '"next_retry_at" BIGINT,' +
      '"last_http_status" INTEGER,' +
      '"last_error" TEXT,' +
      '"response_data" TEXT' +
      ')'
    )
    await db.$executeRawUnsafe(
      'CREATE INDEX IF NOT EXISTS "idx_pending_mutations_status" ON "_pending_mutations"("status")'
    )

    await _migratePendingMutationsBigint()

    // ── v3 (Parts R/S): retry-scheduling columns + legacy status sweep ──
    if (!outboxV3Ensured) {
      try {
        const cols = await db.$queryRawUnsafe('PRAGMA table_info("_pending_mutations")')
        const colNames = new Set((cols || []).map((c) => c && c.name))
        for (const [col, ddl] of [
          ['next_retry_at', 'ALTER TABLE "_pending_mutations" ADD COLUMN "next_retry_at" BIGINT'],
          ['last_http_status', 'ALTER TABLE "_pending_mutations" ADD COLUMN "last_http_status" INTEGER'],
        ]) {
          if (!colNames.has(col)) {
            await db.$executeRawUnsafe(ddl)
            console.log('[LocalAPI] Added _pending_mutations.' + col + ' column')
          }
        }
      } catch (e) {
        console.warn('[LocalAPI] retry-column ensure skipped:', e.message)
      }
      try {
        // Legacy rows: 'failed' was a permanent-quarantine bug — they become
        // retryable again; 'abandoned' becomes visible permanent_failed.
        const r1 = await db.$executeRawUnsafe('UPDATE "_pending_mutations" SET status = \'retry\', "next_retry_at" = NULL WHERE status = \'failed\'')
        const r2 = await db.$executeRawUnsafe('UPDATE "_pending_mutations" SET status = \'permanent_failed\' WHERE status = \'abandoned\'')
        // Crash sweep: 'sending' rows older than 10 min were in-flight when
        // the process died — back to pending.
        const r3 = await db.$executeRawUnsafe('UPDATE "_pending_mutations" SET status = \'pending\' WHERE status = \'sending\' AND "last_attempt_at" IS NOT NULL AND "last_attempt_at" < ?', Date.now() - 10 * 60 * 1000)
        const swept = Number(r1) + Number(r2) + Number(r3)
        if (swept > 0) console.log('[LocalAPI] Outbox legacy/crash sweep:', swept, 'row(s) rescheduled')
      } catch (e) {
        console.warn('[LocalAPI] outbox status sweep skipped:', e.message)
      }
      outboxV3Ensured = true
    }

    // ── v2: stable idempotency key column ──
    if (!idemColumnEnsured) {
      try {
        // Introspection-guarded: the schema-migrations top-up (lib/db.js) or
        // the BIGINT rebuild DDL above may already have added this column.
        // An unguarded ALTER fails with "duplicate column name" and Prisma
        // logs noisy prisma:error output even when the failure is swallowed.
        const colsNow = await db.$queryRawUnsafe('PRAGMA table_info("_pending_mutations")')
        const hasIdemCol = (colsNow || []).some((c) => c && c.name === 'idempotency_key')
        if (!hasIdemCol) {
          await db.$executeRawUnsafe('ALTER TABLE "_pending_mutations" ADD COLUMN "idempotency_key" TEXT')
          console.log('[LocalAPI] Added _pending_mutations.idempotency_key column')
        }
      } catch (e) {
        // ALTER unsupported or introspection failed — non-fatal (the derived
        // -key replay fallback still works without the physical column).
        console.warn('[LocalAPI] idempotency_key column ensure skipped:', e.message)
      }
      try {
        await db.$executeRawUnsafe(
          'CREATE UNIQUE INDEX IF NOT EXISTS "idx_pending_mutations_idem" ON "_pending_mutations"("idempotency_key")'
        )
      } catch (e) {
        // Pre-existing duplicate non-NULL keys would block the index — log
        // loudly; replay still works via the derived-key fallback.
        console.warn('[LocalAPI] Could not create idempotency unique index:', e.message)
      }
      try {
        // Backfill legacy rows (NULL keys) with the same derivation.
        const backfillRows = await db.$queryRawUnsafe(
          'SELECT id, method, path, body FROM "_pending_mutations" WHERE "idempotency_key" IS NULL'
        )
        for (const row of backfillRows || []) {
          const key = deriveStableIdempotencyKey(row.method, row.path, row.body)
          await db.$executeRawUnsafe(
            'UPDATE "_pending_mutations" SET "idempotency_key" = ? WHERE id = ?',
            key, row.id
          ).catch(() => {}) // duplicate key on backfill → leave NULL (unique index allows NULLs)
        }
        if ((backfillRows || []).length > 0) {
          console.log('[LocalAPI] Backfilled idempotency keys for', (backfillRows || []).length, 'pending mutation rows')
        }
      } catch (e) {
        console.warn('[LocalAPI] idempotency key backfill failed:', e.message)
      }
      idemColumnEnsured = true
    }
  } catch (e) {
    console.error('[LocalAPI] Failed to create _pending_mutations table:', e.message)
  }
}

// Volatile fields stripped before hashing (they never repeat across retries
// of the same logical operation and would defeat content-derived keys).
const VOLATILE_IDEM_FIELDS = ['clientTimestamp', 'clientTime', 'timestamp', 'issuedAt', 'nonce', 'requestId', 'localId']

/**
 * Recursively sort object keys and strip volatile fields, returning a
 * deterministic JSON string (for content-derived idempotency keys).
 */
function stableStringify(value) {
  if (Array.isArray(value)) return value.map(stableStringify)
  if (value && typeof value === 'object') {
    const sorted = {}
    Object.keys(value).sort().forEach((k) => {
      if (VOLATILE_IDEM_FIELDS.includes(k)) return
      sorted[k] = stableStringify(value[k])
    })
    return sorted
  }
  return value
}

/**
 * Derive the stable idempotency key for an outbox mutation:
 *   `${method}:${path}:${sha256(sorted-JSON of body)}`
 * Volatile fields (clientTimestamp, timestamp, nonce, ...) are stripped
 * recursively before hashing so retries hash identically.
 * @param {string} method
 * @param {string} path
 * @param {string|object|null} body - raw JSON string (as stored) or object
 * @returns {string}
 */
function deriveStableIdempotencyKey(method, path, body) {
  let parsed = {}
  if (body) {
    try {
      parsed = typeof body === 'string' ? JSON.parse(body) : body
    } catch {
      parsed = { _unparseable: String(body).substring(0, 128) }
    }
  }
  const hash = createHash('sha256').update(JSON.stringify(stableStringify(parsed))).digest('hex')
  return `${method}:${path}:${hash}`
}

/**
 * Log a mutation to the pending outbox.
 * Called by write handlers (POST/PUT/PATCH/DELETE) after EVERY local
 * business mutation. The sync service replays the queue to the cloud with a
 * stable X-Idempotency-Key header (route rows) or as canonical /api/sync/push
 * mutations (SYNC_PUSH rows), so the cloud applies each logical operation
 * exactly once.
 *
 * Part T (identity): the idempotency key is a UUID generated when the
 * business operation runs — ONE logical operation = ONE mutationId, reused
 * across every retry. Two separate legitimate operations with identical
 * payloads get DIFFERENT keys (the old content-hash collapsed them).
 *
 * Part Q (durability): pass opts.tx (the interactive-transaction client of
 * the business write) to commit the business mutation and the outbox row
 * ATOMICALLY. Without tx the row is still persisted immediately (SQLite,
 * awaited) — a smaller but real durability window.
 *
 * Canonical rows (Part V): method='SYNC_PUSH', path='/api/sync/push', body =
 * JSON { model, recordId, operation, data, localUpdatedAt } — replayed via
 * the cloud push protocol as a deterministic outcome instead of re-running
 * a business action.
 */
async function logPendingMutation(method, path, body, responseData, opts) {
  opts = opts || {}
  const executor = opts.tx || db
  if (!executor) return
  try {
    if (!opts.tx) await ensurePendingMutationsTable()
    const id = require('crypto').randomUUID()
    const bodyStr = body ? JSON.stringify(body) : null
    const mutationId = 'mut-' + id
    const stmt = 'INSERT OR IGNORE INTO "_pending_mutations" (id, method, path, body, status, created_at, response_data, idempotency_key) VALUES (?, ?, ?, ?, \'pending\', ?, ?, ?)'
    const params = [id, method, path, bodyStr, Date.now(), responseData ? JSON.stringify(responseData) : null, mutationId]
    if (opts.tx) {
      await opts.tx.$executeRawUnsafe(stmt, ...params)
    } else {
      await executor.$executeRawUnsafe(stmt, ...params)
    }
    console.log('[LocalAPI] Logged outbox mutation:', method, path, 'id:', mutationId)
    // 0.6.89 — QUEUE event: a LAN device made a QUEUE change that is now
    // queued for the cloud push. Only queue-related mutations are logged
    // (queue/reservation routes, or canonical SYNC_PUSH rows for the
    // Reservation model) — services/branding/etc. stay out of the stream.
    if (
      (typeof path === 'string' && (path.indexOf('/queue') !== -1 || path.indexOf('/reservations') !== -1)) ||
      (body && typeof body === 'object' && body.model === 'Reservation')
    ) {
      require('./lib/queue-event').queueEvent(
        'sync_mutation_queued',
        'LAN queue mutation queued for the cloud: ' + method + ' ' + path,
        {
          path,
          method,
          mutationId,
          model: body && typeof body === 'object' ? body.model || undefined : undefined,
        },
      )
    }
    if (!opts.tx) {
      // Immediate replay trigger (skip when transactional — the caller emits
      // after commit).
      notifyMutationLogged()
    }
  } catch (e) {
    console.error('[LocalAPI] Failed to log pending mutation:', e.message)
    if (opts.tx) throw e // transactional callers MUST know the outbox row failed
  }
}

/**
 * Canonical push payload (Parts V/W): a deterministic record-level mutation
 * for the cloud /api/sync/push protocol - "Reservation R was set to state S",
 * never "please run action X again".
 */
function canonicalPushPayload(model, recordId, operation, data, localUpdatedAt) {
  const clean = data && typeof data === 'object'
    ? JSON.parse(JSON.stringify(data, (k, v) => (typeof v === 'bigint' ? Number(v) : v === undefined ? null : v)))
    : {}
  return {
    model,
    recordId,
    operation,
    data: clean,
    localUpdatedAt: localUpdatedAt || new Date().toISOString(),
  }
}

/**
 * Log a canonical outcome mutation (replayed via POST /api/sync/push).
 * Use for every state-changing action whose cloud replay must be
 * DETERMINISTIC (queue actions, :id routes, deletes).
 */
async function logDeterministicOutcome(model, recordId, operation, data, localUpdatedAt, opts) {
  // Defensive arg-shim: callers sometimes write (..., data, { tx }) placing the
  // opts object in the localUpdatedAt slot — shift it so the outbox row really
  // joins the caller's transaction instead of corrupting the payload.
  // (Dates and arrays are legitimate localUpdatedAt values and are NOT opts.)
  if (
    localUpdatedAt &&
    typeof localUpdatedAt === 'object' &&
    !Array.isArray(localUpdatedAt) &&
    !(localUpdatedAt instanceof Date)
  ) {
    if (!opts) opts = localUpdatedAt
    localUpdatedAt = undefined
  }
  return logPendingMutation('SYNC_PUSH', '/api/sync/push',
    canonicalPushPayload(model, recordId, operation, data, localUpdatedAt), null, opts)
}

/**
 * P1-5 (spec Part Q): run a business mutation and its outbox row in ONE
 * SQLite transaction — the historic pattern (business write commits, then
 * `logPendingMutation()` afterwards) had a crash window that could produce
 * an APPLIED local mutation with NO outbox entry: the cloud would never
 * learn the mutation happened.
 *
 * The callback receives the interactive-transaction client `tx` — perform
 * ALL business writes through it and log the outbox row inside the same
 * callback via logDeterministicOutcome(..., { tx }) / logPendingMutation(..., { tx }).
 * An outbox INSERT failure rolls the business write back (the client sees
 * the 500 and retries) — the two sides can never diverge.
 * notifyMutationLogged() fires only AFTER commit so the replay never races
 * an uncommitted row.
 */
async function withOutboxTransaction(work) {
  if (!db) throw new Error('Local database not initialized')
  const result = await db.$transaction(async (tx) => work(tx), { maxWait: 5000, timeout: 20000 })
  notifyMutationLogged()
  return result
}

/**
 * withQueueWriteLock — branch-wide queue read/write discipline (0.6.97 audit).
 * ─────────────────────────────────────────────────────────────────────────────
 * The MASTER desktop is the branch's single write target (followers are
 * write-gated via lan-authority.followerWriteGate and every kiosk / counter /
 * TV client is repointed here), so ONE Node process owns every queue
 * mutation. SQLite serializes the writes themselves — but the CANDIDATE and
 * NUMBER-cursor READS must happen inside the same serialized section or two
 * concurrent requests observe the same WAITING ticket / lastIssuedNumber
 * (classic TOCTOU) and mint a DOUBLE-CALL (same customer at two counters) or
 * a DUPLICATE ticket number. The lock serializes the whole critical section:
 *
 *   POST /api/reservations        — ticket number allocation + create
 *   POST /api/agency/queue/walk-in— same allocation (offline path)
 *   POST /api/queue/call-next     — candidate selection + OCC claim
 *   POST /api/queue/call/:id      — conditional claim of a specific ticket
 *
 * The OCC conditional flip (updateMany WHERE status='WAITING', mirroring the
 * cloud lib/queue-claim.ts) stays as the second line of defense.
 * Simple promise-chain mutex — queued requests run in FIFO order, and a
 * failed section can never poison the chain.
 */
let _queueWriteTail = Promise.resolve()
function withQueueWriteLock(work) {
  const run = _queueWriteTail.then(() => work(), () => work())
  _queueWriteTail = run.then(() => undefined, () => undefined)
  return run
}

/**
 * Get due outbox mutations (for sync service replay).
 * Part R: 'retry' rows re-join the queue once their backoff expires — a
 * transient failure NEVER removes a mutation from the retry pool.
 * Legacy 'failed' rows (pre-v3 quarantine bug) are also retryable again.
 */
async function getPendingMutations() {
  if (!db) return []
  try {
    await ensurePendingMutationsTable()
    const rows = await db.$queryRawUnsafe(
      'SELECT * FROM "_pending_mutations" ' +
      'WHERE status IN (\'pending\', \'retry\', \'failed\') ' +
      'AND ("next_retry_at" IS NULL OR "next_retry_at" <= ?) ' +
      'ORDER BY created_at ASC LIMIT 100',
      Date.now()
    )
    return (rows || []).map(row => ({
      ...row,
      // BIGINT columns arrive as JS BigInt — JSON.stringify throws on BigInt,
      // so convert timestamp fields to Numbers for the response payload.
      created_at: typeof row.created_at === 'bigint' ? Number(row.created_at) : row.created_at,
      last_attempt_at: typeof row.last_attempt_at === 'bigint' ? Number(row.last_attempt_at) : row.last_attempt_at,
      next_retry_at: typeof row.next_retry_at === 'bigint' ? Number(row.next_retry_at) : row.next_retry_at,
      body: row.body ? JSON.parse(row.body) : null,
      responseData: row.response_data ? JSON.parse(row.response_data) : null,
    }))
  } catch (e) {
    console.error('[LocalAPI] Failed to get pending mutations:', e.message)
    return []
  }
}

/**
 * Get outbox counters for /api/db-status (Part AT).
 */
async function getOutboxStats() {
  if (!db) return { pending: 0, retry: 0, permanentFailed: 0, conflict: 0, completedToday: 0 }
  try {
    await ensurePendingMutationsTable()
    const rows = await db.$queryRawUnsafe(
      'SELECT status, COUNT(*) as n FROM "_pending_mutations" GROUP BY status'
    )
    const byStatus = {}
    for (const r of rows || []) byStatus[r.status] = Number(r.n)
    return {
      pending: (byStatus.pending || 0),
      retry: (byStatus.retry || 0) + (byStatus.failed || 0),
      permanentFailed: (byStatus.permanent_failed || 0) + (byStatus.abandoned || 0),
      conflict: (byStatus.conflict || 0),
      sending: (byStatus.sending || 0),
    }
  } catch {
    return { pending: 0, retry: 0, permanentFailed: 0, conflict: 0, sending: 0 }
  }
}

/**
 * Mark a mutation as completed (successfully synced to cloud).
 */
async function markMutationCompleted(id, responseData) {
  if (!db) return
  try {
    if (responseData !== undefined) {
      await db.$executeRawUnsafe(
        'UPDATE "_pending_mutations" SET status = \'completed\', "response_data" = COALESCE(?, "response_data") WHERE id = ?',
        responseData ? JSON.stringify(responseData) : null, id
      )
    } else {
      await db.$executeRawUnsafe(
        'UPDATE "_pending_mutations" SET status = \'completed\' WHERE id = ?', id
      )
    }
  } catch (e) {
    console.error('[LocalAPI] Failed to mark mutation completed:', e.message)
  }
}

// --- Part R/S: failure classification + bounded exponential backoff ------

/** HTTP statuses that can NEVER succeed by retrying. */
const PERMANENT_HTTP_STATUSES = new Set([400, 401, 403, 404, 405, 410, 422])
/** Transient statuses that MUST be retried (spec Part R). */
const RETRYABLE_HTTP_STATUSES = new Set([408, 409, 425, 429, 500, 502, 503, 504])

/**
 * Classify a replay failure: 'permanent' | 'transient'.
 * Network-level errors (no HTTP status) are transient by definition — a
 * dropped connection must never permanently silence a business operation.
 */
function classifyMutationFailure(httpStatus, errorMessage) {
  const msg = String(errorMessage || '')
  if (httpStatus === undefined || httpStatus === null || httpStatus === 0) {
    return /validation|malformed|schema/i.test(msg) ? 'permanent' : 'transient'
  }
  if (RETRYABLE_HTTP_STATUSES.has(httpStatus)) return 'transient'
  if (PERMANENT_HTTP_STATUSES.has(httpStatus)) return 'permanent'
  if (httpStatus >= 500) return 'transient'
  return 'transient' // unknown 4xx — retryable rather than data loss
}

/** Bounded exponential backoff with jitter: 15s * 2^n, capped at 15 min. */
function computeRetryBackoffMs(attempts) {
  const base = 15000 * Math.pow(2, Math.max(0, attempts - 1))
  const capped = Math.min(base, 15 * 60 * 1000)
  const jitter = capped * (0.15 * Math.random())
  return Math.round(capped + jitter)
}

/**
 * Mark a mutation as 'sending' before the replay fetch (crash-safe in-flight
 * marker). The boot sweep returns stale 'sending' rows (>10 min) to 'pending'.
 */
async function markMutationSending(id) {
  if (!db) return
  try {
    await db.$executeRawUnsafe(
      'UPDATE "_pending_mutations" SET status = \'sending\', "last_attempt_at" = ? WHERE id = ?',
      Date.now(), id
    )
  } catch (e) {
    console.error('[LocalAPI] Failed to mark mutation sending:', e.message)
  }
}

// Legacy create-row repair map (round-7): path → Prisma model for locally
// created records whose HTTP-replay rows could never succeed.
const LEGACY_CREATE_PATH_MODELS = [
  { path: '/api/reservations', model: 'Reservation' },
  { path: '/api/agency/queue/walk-in', model: 'Reservation' },
  { path: '/api/services', model: 'Service' },
  { path: '/api/agency/services', model: 'Service' },
  { path: '/api/agency/branches', model: 'Branch' },
  { path: '/api/agency/counters', model: 'Counter' },
]

/**
 * One-time startup repair (round-7): rows logged BEFORE the canonical
 * SYNC_PUSH conversion as HTTP create replays are permanently failed by
 * definition (the cloud route is customer-only / schema-incompatible), so
 * their outbox rows sit in permanent_failed forever and any dependent
 * SYNC_PUSH update rows retry against a cloud record that never existed.
 *
 * Repair: for each permanent_failed legacy create row, re-log its stored
 * response record as a CANONICAL id-preserving SYNC_PUSH create (idempotent
 * cloud upsert — safe even if the record already reached the cloud by
 * another path). The original row is kept untouched as truthful history;
 * the new canonical row tracks the real delivery exactly-once.
 */
async function repairLegacyReservationCreates() {
  if (!db) return
  try {
    await ensurePendingMutationsTable()
    for (const { path, model } of LEGACY_CREATE_PATH_MODELS) {
      let rows = []
      try {
        rows = await db.$queryRawUnsafe(
          'SELECT id, response_data FROM "_pending_mutations" ' +
          "WHERE status = 'permanent_failed' AND method = 'POST' AND path = ? ORDER BY created_at ASC",
          path
        )
      } catch (e) {
        console.warn('[LocalAPI] Legacy create repair scan failed for', path, ':', e.message)
        continue
      }
      for (const row of rows || []) {
        let record = null
        try {
          const parsed = row.response_data ? JSON.parse(row.response_data) : null
          // response_data stored by logPendingMutation is the created record
          // itself (reservations/walk-in) — unwrap common wrappers too.
          record = parsed && typeof parsed === 'object'
            ? (parsed.data || parsed.reservation || parsed.record || parsed)
            : null
        } catch { record = null }
        if (!record || typeof record !== 'object' || !record.id || typeof record.id !== 'string') {
          continue
        }
        // Idempotence: skip only if a canonical CREATE row for this record
        // already exists (a previous repair already scheduled the delivery).
        // A SYNC_PUSH update row for the same record must NOT suppress the
        // create repair — the update is useless until the create lands.
        let already = []
        try {
          already = await db.$queryRawUnsafe(
            'SELECT id FROM "_pending_mutations" WHERE method = \'SYNC_PUSH\' AND body LIKE ? AND body LIKE ? LIMIT 1',
            '%"recordId":"' + record.id + '"%',
            '%"operation":"create"%'
          )
        } catch { already = [] }
        if (already && already.length > 0) continue
        await logDeterministicOutcome(model, record.id, 'create', record, record.updatedAt || null, {})
        console.log('[LocalAPI] Legacy create repair: re-queued', model, record.id, 'as canonical SYNC_PUSH create (was permanently-failed HTTP replay', row.id + ')')
      }
    }
  } catch (e) {
    console.warn('[LocalAPI] Legacy create repair error (non-fatal):', e.message)
  }
}

/**
 * Mark a mutation failed with Part R/S semantics:
 *   transient (network/timeout/5xx/429) -> status='retry' + exponential
 *     backoff with jitter - retried INDEFINITELY (never abandoned;
 *     bounded backoff keeps it visible and eligible forever).
 *   permanent (400/401/403/404/422/malformed) -> status='permanent_failed'
 *     - surfaced loudly; requires remediation/reconciliation.
 */
async function markMutationFailed(id, error, httpStatus) {
  if (!db) return
  try {
    const verdict = classifyMutationFailure(httpStatus, error)
    const now = Date.now()
    if (verdict === 'permanent') {
      await db.$executeRawUnsafe(
        'UPDATE "_pending_mutations" SET status = \'permanent_failed\', attempts = attempts + 1, "last_attempt_at" = ?, "last_http_status" = ?, "last_error" = ?, "next_retry_at" = NULL WHERE id = ?',
        now, httpStatus ?? null, String(error || '').substring(0, 500), id
      )
      console.error('[LocalAPI] Outbox mutation PERMANENTLY FAILED (needs attention - not retried):', id, httpStatus || '', String(error || '').substring(0, 160))
      emitEvent('mutation:permanent-failure', { id, httpStatus: httpStatus ?? null, error: String(error || '').substring(0, 200) })
    } else {
      const row = await db.$queryRawUnsafe('SELECT attempts FROM "_pending_mutations" WHERE id = ?', id)
      const attempts = Number(row?.[0]?.attempts || 0) + 1
      const nextRetryAt = now + computeRetryBackoffMs(attempts)
      await db.$executeRawUnsafe(
        'UPDATE "_pending_mutations" SET status = \'retry\', attempts = ?, "last_attempt_at" = ?, "last_http_status" = ?, "last_error" = ?, "next_retry_at" = ? WHERE id = ?',
        attempts, now, httpStatus ?? null, String(error || '').substring(0, 500), nextRetryAt, id
      )
      console.warn('[LocalAPI] Outbox mutation failed (transient) - retry', attempts, 'scheduled in', Math.round((nextRetryAt - now) / 1000) + 's:', String(error || '').substring(0, 120))
    }
  } catch (e) {
    console.error('[LocalAPI] Failed to mark mutation failed:', e.message)
  }
}

/**
 * Mark a mutation as conflicted (cloud rejected with a conflict verdict) -
 * kept OUT of the retry pool; surfaced via _sync_conflicts reconciliation.
 */
async function markMutationConflict(id, error) {
  if (!db) return
  try {
    await db.$executeRawUnsafe(
      'UPDATE "_pending_mutations" SET status = \'conflict\', attempts = attempts + 1, "last_attempt_at" = ?, "last_error" = ? WHERE id = ?',
      Date.now(), String(error || '').substring(0, 500), id
    )
    console.warn('[LocalAPI] Outbox mutation CONFLICT - needs reconciliation:', id)
    // 0.7.11 — س1-07 (audit): the losing offline edit was parked silently
    // (a diagnostic line only). Surface it in the support-visible queue
    // event stream (same channel the pull-conflict vault uses) so the
    // manager sees a parked mutation instead of discovering the loss later.
    try {
      require('./lib/queue-event').queueEvent(
        'sync_conflict',
        'Offline edit parked as CONFLICT (needs reconciliation) — outbox mutation ' + String(id).substring(0, 40),
        { mutationId: id, error: String(error || '').substring(0, 200) },
        'warn'
      )
    } catch { /* event stream is best-effort */ }
  } catch (e) {
    console.error('[LocalAPI] Failed to mark mutation conflict:', e.message)
  }
}

// ─── Agency analytics dashboard (Task 42-c) ──────────────────────────────
// Standalone, pure computation — NO db access — so the harness can drive it
// directly with synthetic rows (module.exports). The route below only fetches
// (current range, previous range, Service/Branch/Counter lookups) and delegates.

const ANALYTICS_PERIODS = ['7d', '30d', '90d', '12m']
const ANALYTICS_STATUSES = ['WAITING', 'CALLED', 'SERVING', 'COMPLETED', 'CANCELLED', 'NO_SHOW']

function asAnalyticsDate(value) {
  if (value == null) return null
  const d = value instanceof Date ? value : new Date(value)
  return isNaN(d.getTime()) ? null : d
}

function round1(n) {
  return Math.round(n * 10) / 10
}

/** Percent change (1 decimal); null when the previous value is 0/absent. */
function analyticsPctChange(current, previous) {
  if (previous == null || previous === 0) return null
  return round1((((current || 0) - previous) / previous) * 100)
}

function computeAnalyticsRange(period, now) {
  const end = asAnalyticsDate(now) || new Date()
  let start
  if (period === '12m') {
    // 00:00 UTC of the month 11 months before the CURRENT month (12 buckets).
    start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 11, 1, 0, 0, 0, 0))
  } else {
    const days = period === '7d' ? 7 : period === '90d' ? 90 : 30
    start = new Date(end.getTime() - days * 86400000)
  }
  const spanMs = end.getTime() - start.getTime()
  const previousEnd = new Date(start.getTime())
  const previousStart = new Date(start.getTime() - spanMs)
  return { start, end, previousStart, previousEnd }
}

/**
 * Normalize one reservation record into the plain shape the aggregation uses.
 * Accepts Prisma rows (Date objects, boolean isWalkIn) and raw test records
 * (ISO strings, 0/1 booleans) alike.
 */
function normalizeAnalyticsReservation(raw) {
  return {
    status: raw.status,
    joinedAt: asAnalyticsDate(raw.joinedAt),
    calledAt: asAnalyticsDate(raw.calledAt),
    completedAt: asAnalyticsDate(raw.completedAt),
    rating: raw.rating == null ? null : Number(raw.rating),
    isWalkIn: raw.isWalkIn === 1 || raw.isWalkIn === true,
    userId: raw.userId || null,
    serviceId: raw.serviceId || null,
    counterId: raw.counterId || null,
  }
}

/** Zero-filled timeseries buckets (UTC). 7d/30d/90d → daily 'YYYY-MM-DD' from
 * range.start's day through range.end's day inclusive; 12m → monthly 'YYYY-MM'. */
function buildAnalyticsBuckets(period, range) {
  const buckets = []
  const indexByKey = new Map()
  if (period === '12m') {
    const endKey = range.end.toISOString().slice(0, 7)
    let y = range.start.getUTCFullYear()
    let m = range.start.getUTCMonth()
    for (let i = 0; i < 24; i++) { // 12 real buckets; 24 = hard safety bound
      const key = `${y}-${String(m + 1).padStart(2, '0')}`
      indexByKey.set(key, buckets.length)
      buckets.push({ date: key, total: 0, completed: 0, cancelled: 0, noShow: 0, walkIn: 0, online: 0, _waitSum: 0, _waitN: 0 })
      if (key === endKey) break
      m += 1
      if (m > 11) { m = 0; y += 1 }
    }
  } else {
    const startDay = Date.UTC(range.start.getUTCFullYear(), range.start.getUTCMonth(), range.start.getUTCDate())
    const endDay = Date.UTC(range.end.getUTCFullYear(), range.end.getUTCMonth(), range.end.getUTCDate())
    for (let t = startDay; t <= endDay; t += 86400000) {
      const key = new Date(t).toISOString().slice(0, 10)
      indexByKey.set(key, buckets.length)
      buckets.push({ date: key, total: 0, completed: 0, cancelled: 0, noShow: 0, walkIn: 0, online: 0, _waitSum: 0, _waitN: 0 })
    }
  }
  return { buckets, indexByKey }
}

function analyticsMeanWaitMinutes(rows) {
  let sum = 0
  let n = 0
  for (const r of rows) {
    if (r.calledAt && r.joinedAt) {
      sum += (r.calledAt.getTime() - r.joinedAt.getTime()) / 60000
      n += 1
    }
  }
  return n > 0 ? round1(sum / n) : null
}

function analyticsMeanServiceMinutes(rows) {
  let sum = 0
  let n = 0
  for (const r of rows) {
    if (r.completedAt && r.calledAt) {
      sum += (r.completedAt.getTime() - r.calledAt.getTime()) / 60000
      n += 1
    }
  }
  return n > 0 ? round1(sum / n) : null
}

function analyticsRatingStats(rows) {
  let sum = 0
  let n = 0
  const distribution = [1, 2, 3, 4, 5].map((stars) => ({ stars, count: 0 }))
  for (const r of rows) {
    if (r.rating != null && r.rating >= 1 && r.rating <= 5) {
      const stars = Math.round(r.rating)
      sum += stars
      n += 1
      distribution[stars - 1].count += 1
    }
  }
  return { average: n > 0 ? round1(sum / n) : null, count: n, distribution }
}

/**
 * Compute the agency analytics dashboard payload (Task 42-c contract — the
 * SAME shape the cloud route implements).
 *
 * @param {Array} rows     reservations with joinedAt in the CURRENT range
 * @param {Array} prevRows reservations with joinedAt in the PREVIOUS range
 * @param {Object} lookups { services: {id:name}, branches: {id:name},
 *                           counters: {id:{name,branchId}} }
 * @param {string} period  '7d' | '30d' | '90d' | '12m'
 * @param {Object} range   { start, end, previousStart, previousEnd } Dates
 */
function computeAgencyAnalyticsDashboard(rows, prevRows, lookups, period, range) {
  const cur = (rows || []).map(normalizeAnalyticsReservation)
  const prev = (prevRows || []).map(normalizeAnalyticsReservation)
  lookups = lookups || {}
  const serviceName = (id) => (id && lookups.services && lookups.services[id]) || 'Unknown'
  const branchName = (id) => (id && lookups.branches && lookups.branches[id]) || 'Unknown'
  const counterInfo = (id) => (id && lookups.counters && lookups.counters[id]) || null

  // ── Current-range KPIs ──────────────────────────────────────────────────
  const total = cur.length
  let completed = 0
  let cancelled = 0
  let noShow = 0
  for (const r of cur) {
    if (r.status === 'COMPLETED') completed += 1
    else if (r.status === 'CANCELLED') cancelled += 1
    else if (r.status === 'NO_SHOW') noShow += 1
  }
  const completionRate = total > 0 ? round1((completed / total) * 100) : 0
  const cancellationRate = total > 0 ? round1((cancelled / total) * 100) : 0
  const noShowRate = total > 0 ? round1((noShow / total) * 100) : 0
  const avgWaitMinutes = analyticsMeanWaitMinutes(cur)
  const avgServiceMinutes = analyticsMeanServiceMinutes(cur)
  // SAME walk-in / online convention as GET /api/agency/stats:
  //   walkIn = isWalkIn true · online = isWalkIn false with a userId.
  const walkInCount = cur.filter((r) => r.isWalkIn).length
  const onlineCount = cur.filter((r) => !r.isWalkIn && r.userId).length
  // Task 46 — online vs walk-in rates (0-100, one decimal; 0 when empty)
  const walkInRate = total > 0 ? round1((walkInCount / total) * 100) : 0
  const onlineRate = total > 0 ? round1((onlineCount / total) * 100) : 0
  const uniqueCustomers = new Set(cur.map((r) => r.userId).filter(Boolean)).size
  const ratings = analyticsRatingStats(cur)

  // ── Previous-range aggregates (for deltas) ─────────────────────────────
  const prevTotal = prev.length
  const prevCompleted = prev.filter((r) => r.status === 'COMPLETED').length
  const prevNoShow = prev.filter((r) => r.status === 'NO_SHOW').length
  const prevNoShowRate = prevTotal > 0 ? round1((prevNoShow / prevTotal) * 100) : 0
  const prevAvgWaitMinutes = analyticsMeanWaitMinutes(prev)
  const prevRatings = analyticsRatingStats(prev)
  const prevUniqueCustomers = new Set(prev.map((r) => r.userId).filter(Boolean)).size

  // ── Timeseries (zero-filled over joinedAt, UTC) ────────────────────────
  const { buckets, indexByKey } = buildAnalyticsBuckets(period, range)
  const hourly = new Array(24).fill(0)
  const weekdayCounts = new Array(7).fill(0)
  const matrix = new Map()
  const dailyCounts = new Map() // always daily — busiestDay, any period
  for (const r of cur) {
    const j = r.joinedAt
    if (j) {
      const key = period === '12m' ? j.toISOString().slice(0, 7) : j.toISOString().slice(0, 10)
      const bi = indexByKey.get(key)
      if (bi != null) {
        const b = buckets[bi]
        b.total += 1
        if (r.status === 'COMPLETED') b.completed += 1
        else if (r.status === 'CANCELLED') b.cancelled += 1
        else if (r.status === 'NO_SHOW') b.noShow += 1
        // Task 46 — channel split per bucket (same convention as KPIs)
        if (r.isWalkIn) b.walkIn += 1
        else if (r.userId) b.online += 1
        if (r.calledAt && r.joinedAt) {
          b._waitSum += (r.calledAt.getTime() - r.joinedAt.getTime()) / 60000
          b._waitN += 1
        }
      }
      hourly[j.getUTCHours()] += 1
      weekdayCounts[j.getUTCDay()] += 1
      const mk = j.getUTCDay() + ':' + j.getUTCHours()
      matrix.set(mk, (matrix.get(mk) || 0) + 1)
      const dayKey = j.toISOString().slice(0, 10)
      dailyCounts.set(dayKey, (dailyCounts.get(dayKey) || 0) + 1)
    }
  }

  // ── Per-service / per-branch / per-counter rollups ──────────────────────
  const serviceAgg = new Map()
  const branchAgg = new Map()
  const counterAgg = new Map()
  for (const r of cur) {
    // services
    const sKey = r.serviceId
    if (!serviceAgg.has(sKey)) serviceAgg.set(sKey, { count: 0, completed: 0, cancelled: 0, noShow: 0, _waitSum: 0, _waitN: 0 })
    const s = serviceAgg.get(sKey)
    s.count += 1
    if (r.status === 'COMPLETED') s.completed += 1
    else if (r.status === 'CANCELLED') s.cancelled += 1
    else if (r.status === 'NO_SHOW') s.noShow += 1
    if (r.calledAt && r.joinedAt) {
      s._waitSum += (r.calledAt.getTime() - r.joinedAt.getTime()) / 60000
      s._waitN += 1
    }
    // branches — via counterId → Counter.branchId → Branch
    let branchId = null
    if (r.counterId) {
      const info = counterInfo(r.counterId)
      branchId = info ? info.branchId : r.counterId + ':missing-counter'
    }
    if (!branchAgg.has(branchId)) branchAgg.set(branchId, { count: 0, completed: 0, noShow: 0, _waitSum: 0, _waitN: 0 })
    const br = branchAgg.get(branchId)
    br.count += 1
    if (r.status === 'COMPLETED') br.completed += 1
    else if (r.status === 'NO_SHOW') br.noShow += 1
    if (r.calledAt && r.joinedAt) {
      br._waitSum += (r.calledAt.getTime() - r.joinedAt.getTime()) / 60000
      br._waitN += 1
    }
    // counters — rows actually served by a counter
    if (r.counterId) {
      if (!counterAgg.has(r.counterId)) counterAgg.set(r.counterId, { served: 0, _svcSum: 0, _svcN: 0 })
      const ct = counterAgg.get(r.counterId)
      if (r.status === 'COMPLETED') {
        ct.served += 1
        if (r.completedAt && r.calledAt) {
          ct._svcSum += (r.completedAt.getTime() - r.calledAt.getTime()) / 60000
          ct._svcN += 1
        }
      }
    }
  }

  const timeseries = buckets.map((b) => ({
    date: b.date,
    total: b.total,
    completed: b.completed,
    cancelled: b.cancelled,
    noShow: b.noShow,
    walkIn: b.walkIn,
    online: b.online,
    avgWaitMinutes: b._waitN > 0 ? round1(b._waitSum / b._waitN) : null,
  }))

  // Task 46 — online vs walk-in channel block (mirrors the cloud payload)
  const channel = {
    onlineCount,
    walkInCount,
    total,
    onlineRate,
    walkInRate,
    daily: buckets.map((b) => ({ date: b.date, online: b.online, walkIn: b.walkIn })),
  }

  const statusDistribution = ANALYTICS_STATUSES.map((status) => ({
    status,
    count: cur.filter((r) => r.status === status).length,
  }))

  const hourlyTraffic = hourly.map((count, hour) => ({ hour, count }))

  const weekdayHourMatrix = []
  for (const [mk, count] of matrix) {
    const [weekday, hour] = mk.split(':').map((v) => parseInt(v, 10))
    weekdayHourMatrix.push({ weekday, hour, count })
  }
  weekdayHourMatrix.sort((a, b) => (a.weekday - b.weekday) || (a.hour - b.hour))

  const services = [...serviceAgg.entries()]
    .map(([serviceId, s]) => ({
      serviceId,
      name: serviceName(serviceId),
      count: s.count,
      completed: s.completed,
      cancelled: s.cancelled,
      noShow: s.noShow,
      completionRate: s.count > 0 ? round1((s.completed / s.count) * 100) : 0,
      avgWaitMinutes: s._waitN > 0 ? round1(s._waitSum / s._waitN) : null,
    }))
    .sort((a, b) => (b.count - a.count) || String(a.serviceId).localeCompare(String(b.serviceId)))

  const branches = [...branchAgg.entries()]
    .map(([branchId, b]) => ({
      branchId: branchId && !String(branchId).includes(':missing-counter') ? branchId : null,
      name: branchId === null ? '—' : branchName(branchId),
      count: b.count,
      completed: b.completed,
      noShowRate: b.count > 0 ? round1((b.noShow / b.count) * 100) : 0,
      avgWaitMinutes: b._waitN > 0 ? round1(b._waitSum / b._waitN) : null,
    }))
    .sort((a, b) => (b.count - a.count) || String(a.name).localeCompare(String(b.name)))

  const counters = [...counterAgg.entries()]
    .map(([counterId, ct]) => {
      const info = counterInfo(counterId)
      return {
        counterId,
        name: info ? info.name : 'Unknown',
        branchName: info && info.branchId ? branchName(info.branchId) : 'Unknown',
        served: ct.served,
        avgServiceMinutes: ct._svcN > 0 ? round1(ct._svcSum / ct._svcN) : null,
      }
    })
    .sort((a, b) => (b.served - a.served) || String(a.counterId).localeCompare(String(b.counterId)))
    .slice(0, 12)

  // ── Peaks ───────────────────────────────────────────────────────────────
  const argmax = (arr) => {
    let best = -1
    let bestIndex = -1
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] > best) { best = arr[i]; bestIndex = i }
    }
    return bestIndex
  }
  let busiestDay = null
  let busiestDayCount = 0
  for (const [dayKey, count] of dailyCounts) {
    if (count > busiestDayCount) { busiestDayCount = count; busiestDay = dayKey }
  }
  const peak = total > 0
    ? { busiestHour: argmax(hourly), busiestWeekday: argmax(weekdayCounts), busiestDay }
    : { busiestHour: null, busiestWeekday: null, busiestDay: null }

  return {
    period,
    generatedAt: new Date().toISOString(),
    range: {
      start: range.start.toISOString(),
      end: range.end.toISOString(),
      previousStart: range.previousStart.toISOString(),
      previousEnd: range.previousEnd.toISOString(),
    },
    kpis: {
      total,
      completed,
      cancelled,
      noShow,
      completionRate,
      cancellationRate,
      noShowRate,
      avgWaitMinutes,
      avgServiceMinutes,
      avgRating: ratings.average,
      ratingCount: ratings.count,
      walkInCount,
      onlineCount,
      walkInRate,
      onlineRate,
      uniqueCustomers,
      deltas: {
        total: analyticsPctChange(total, prevTotal),
        completed: analyticsPctChange(completed, prevCompleted),
        noShowRate: round1(noShowRate - prevNoShowRate), // percentage POINTS
        avgWaitMinutes: analyticsPctChange(avgWaitMinutes, prevAvgWaitMinutes),
        avgRating: analyticsPctChange(ratings.average, prevRatings.average),
        uniqueCustomers: analyticsPctChange(uniqueCustomers, prevUniqueCustomers),
      },
    },
    timeseries,
    statusDistribution,
    hourlyTraffic,
    weekdayHourMatrix,
    services,
    branches,
    counters,
    ratings: { distribution: ratings.distribution, average: ratings.average, count: ratings.count },
    peak,
    channel,
  }
}

// ─── Create Hono App ─────────────────────────────────────────────────────

function createApp() {
  const app = new Hono()

  // CORS — loopback origins always; LAN/private http origins additionally
  // when the API is bound beyond loopback (kiosk/TV webviews on the same
  // network). Requests WITHOUT an Origin header (curl, Electron renderer,
  // native shells) never enter CORS and are unaffected.
  app.use(
    '*',
    cors({
      origin: (origin) => {
        if (!origin) return null // no Origin header → nothing to allow
        if (CORS_ORIGINS.includes(origin)) return origin
        if (LAN_ENABLED && isLanHttpOrigin(origin)) return origin
        return null
      },
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization', 'X-Local-Token', 'X-Device-Token', 'x-blasti-client', 'x-blasti-attest'],
      // Task 41/67: the grace-window accept signals the stale renderer to
      // catch up — the custom header must be readable cross-origin.
      exposeHeaders: ['X-Blasti-Session-Rotated'],
      credentials: true,
      maxAge: 86400,
    }),
  )

  // ─── R-21F: follower write-gate — the offline master owns all writes ─────
  // While this node is a FOLLOWER with a live master, mutating HTTP requests
  // are rejected 409 NOT_MASTER (with the master hint so the client repoints).
  // Reads stay local (followers keep a read cache by design) and the
  // infrastructure allowlist (lan/auth/sync-pull/…) is unaffected.
  app.use('/api/*', async (c, next) => {
    try {
      let gatePath = ''
      try { gatePath = new URL(c.req.url).pathname } catch { /* keep '' */ }
      const gate = lanAuthority.followerWriteGate(c.req.method, gatePath)
      if (gate) {
        try { diagLog(`LAN-AUTH write-gate → 409 ${c.req.method} ${gatePath} (follower of term=${gate.body.master && gate.body.master.term})`) } catch { /* ignore */ }
        return c.json(gate.body, gate.status)
      }
    } catch { /* gate must never wedge a request */ }
    await next()
  })

  // ─── Request diagnostics — "data loading failed" investigation ───────────
  // Every /api/* request is timed. Failures (status ≥ 400) are ALWAYS logged
  // with a response-body snippet; slow responses (>1500 ms) and
  // auth/session/sync-relevant paths are logged too. Output goes to the
  // console AND the rolling diag file, giving the exact server-side answer
  // (401 AUTH_*, 503 db-warming, 404 route-missing, …) that pairs with the
  // renderer's persistent diagnostic timeline.
  app.use('/api/*', async (c, next) => {
    const startedAt = Date.now()
    const method = c.req.method
    let path = '/api'
    try { path = new URL(c.req.url).pathname } catch { /* keep fallback */ }
    const alwaysLog = /\/api\/(auth\/|sync|initial-sync|agency\/(stats|queue|services))/.test(path)
    try {
      await next()
    } catch (err) {
      const ms = Date.now() - startedAt
      const stack = err && err.stack ? String(err.stack).split('\n').slice(0, 4).join(' | ') : String(err)
      diagLog(`API ${method} ${path} → THREW after ${ms}ms :: ${stack}`)
      throw err
    }
    const ms = Date.now() - startedAt
    const status = c.res && typeof c.res.status === 'number' ? c.res.status : 0
    if (status >= 400) {
      let snippet = ''
      try {
        const text = await c.res.clone().text()
        snippet = ' :: ' + text.slice(0, 240)
      } catch { /* body unreadable */ }
      diagLog(`API ${method} ${path} → ${status} ${ms}ms${snippet}`)
    } else if (alwaysLog || ms > 1500) {
      diagLog(`API ${method} ${path} → ${status} ${ms}ms`)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 1. HEALTH / DISCOVERY (no auth)
  // ═══════════════════════════════════════════════════════════════════════

  app.get('/health', (c) => {
    return c.json({
      status: 'ok',
      mode: 'local',
      uptime: Math.floor(process.uptime()),
      dbReady: !!db,
    })
  })

  // Alias: /api/health (used by loading-screen diagnostics probe)
  // 0.6.68 — /api/cloud-status: the renderer's internet-gated flows (the
  // register-view ConnectivityGate) probe THIS route instead of the cloud
  // directly: the local API always answers even fully offline, and the
  // `reachable` field is ITS live view of the cloud — the sync engine's fast
  // verdict when fresh, otherwise a real 2.5 s /api/health probe. A stale
  // false verdict is re-probed for real (a false negative would lock a
  // working user out of the sign-up page for a full retry cycle).
  app.get('/api/cloud-status', async (c) => {
    const fast = cloudOnlineFast()
    const reachable = fast === true ? true : await isCloudReachable(2500)
    return c.json({ success: true, reachable, checkedAt: new Date().toISOString() })
  })
  // ─── R-21F: LAN authority routes (join/status) ─────────────────────────────
  // POST /api/lan/join — a device holding a valid CLOUD session token joins
  // this workspace's offline master: scope re-validated (agency + branch),
  // per-device HMAC token minted (answer 3), device registered. Auto-join by
  // design (answer 4) — no approval step; the client validated reachability.
  app.post('/api/lan/join', async (c) => {
    let body = null
    try { body = await c.req.json() } catch { /* body optional */ }
    const bearer = c.req.header('Authorization')?.replace('Bearer ', '') || c.req.header('X-Local-Token') || ''
    const result = await lanAuthority.joinHandler(body, bearer)
    return c.json(result.body, result.status)
  })

  // GET /api/lan/status — public subset (role/term/master) for discovery UIs;
  // authenticated callers additionally get the joined-device registry.
  app.get('/api/lan/status', async (c) => {
    const snapshot = lanAuthority.statusSnapshot()
    const token = c.req.header('Authorization')?.replace('Bearer ', '') || c.req.header('X-Local-Token') || c.req.query('token') || ''
    const isLocalCaller = !!(token && sessionToken && token === sessionToken)
    const isDeviceCaller = !!lanAuthority.verifyDeviceToken(token)
    if (isLocalCaller || isDeviceCaller) {
      try {
        snapshot.devices = (await db.$queryRawUnsafe("SELECT value FROM '_sync_meta' WHERE key = 'lan_authority_devices'").catch(() => []))
        const rows = snapshot.devices
        snapshot.devices = rows && rows[0] ? (JSON.parse(rows[0].value) || []).slice(-50) : []
      } catch { snapshot.devices = [] }
    }
    return c.json({ success: true, data: snapshot })
  })

  // POST /api/lan/preferred-master — r21-9 MANUAL master selection from the
  // branch itself (the web Device Manager pins via the cloud; this route lets
  // an on-LAN owner session pin DIRECTLY on any desktop node). Body:
  // { instanceId: "<durable id>" } — or { instanceId: null } to return to
  // automatic election. Auth: the shared session token or a device token.
  app.post('/api/lan/preferred-master', async (c) => {
    const token = c.req.header('Authorization')?.replace('Bearer ', '') || c.req.header('X-Local-Token') || ''
    const isLocalCaller = !!(token && sessionToken && token === sessionToken)
    const isDeviceCaller = !!lanAuthority.verifyDeviceToken(token)
    if (!isLocalCaller && !isDeviceCaller) {
      return c.json({ success: false, code: 'AUTH_NO_TOKEN', error: 'Session or device token required' }, 401)
    }
    let body = null
    try { body = await c.req.json() } catch { /* body optional → treated as clear */ }
    const instanceId = body && typeof body.instanceId === 'string' ? body.instanceId : null
    const applied = await lanAuthority.setPreferredMaster(instanceId)
    return c.json({ success: true, data: { preferredMasterInstanceId: applied, ...lanAuthority.statusSnapshot() } })
  })

  // ─── 0.6.100: LAN join-approval routes (devices must ACCEPT before pairing)
  // GET    /api/lan/join-requests            — pending pairing requests
  // POST   /api/lan/join-requests/:id/accept — grant access/authority on the
  //                                            device's next join attempt
  // POST   /api/lan/join-requests/:id/reject — refuse it (403 on retry)
  // Auth: the shared session token (the master's own UI) or any device token.
  app.get('/api/lan/join-requests', async (c) => {
    const token = c.req.header('Authorization')?.replace('Bearer ', '') || c.req.header('X-Local-Token') || ''
    const isLocalCaller = !!(token && sessionToken && token === sessionToken)
    const isDeviceCaller = !!lanAuthority.verifyDeviceToken(token)
    if (!isLocalCaller && !isDeviceCaller) {
      return c.json({ success: false, code: 'AUTH_NO_TOKEN', error: 'Session or device token required' }, 401)
    }
    return c.json({ success: true, data: { requests: lanAuthority.listJoinRequests().filter((r) => r.status === 'PENDING'), role: lanAuthority.statusSnapshot().role } })
  })
  app.post('/api/lan/join-requests/:id/:verdict', async (c) => {
    const token = c.req.header('Authorization')?.replace('Bearer ', '') || c.req.header('X-Local-Token') || ''
    const isLocalCaller = !!(token && sessionToken && token === sessionToken)
    const isDeviceCaller = !!lanAuthority.verifyDeviceToken(token)
    if (!isLocalCaller && !isDeviceCaller) {
      return c.json({ success: false, code: 'AUTH_NO_TOKEN', error: 'Session or device token required' }, 401)
    }
    const deviceId = c.req.param('id')
    const verdict = String(c.req.param('verdict') || '').toUpperCase()
    if (verdict !== 'ACCEPT' && verdict !== 'REJECT') {
      return c.json({ success: false, error: 'verdict must be accept or reject' }, 400)
    }
    const result = verdict === 'ACCEPT'
      ? await lanAuthority.approveJoinRequest(deviceId)
      : await lanAuthority.rejectJoinRequest(deviceId)
    if (!result.ok) return c.json({ success: false, error: result.error }, 404)
    return c.json({ success: true, verdict: verdict.toLowerCase() })
  })

  app.get('/api/health', async (c) => {
    // Task 42: build identity — lets diagnostics (and the second-launch guard
    // in main.js) tell a CURRENT local API from a STALE one left running by an
    // older install (the recurring "old server on :3080" divergence).
    //   version = desktop package version; build = prebuild stamp (absent in
    //   dev/source runs — see scripts/prebuild.js). Older builds return none
    //   of these fields, which is itself the staleness fingerprint.
    let build = null
    try { build = require('../build-stamp.json').builtAt || null } catch { /* dev run — no stamp */ }
    let version = null
    try { version = require('../package.json').version || null } catch { /* never in a packaged app */ }

    // Task 45: workspace identity — WHAT the synced workspace actually holds.
    // This is the decisive diagnostic for the recurring "created a branch but
    // the list stays empty" reports: the UI (and any human reading /api/health)
    // can now see whether the SERVER's workspace is READY, which agency it is
    // bound to, and how many branches/services it holds — i.e. WHICH side of
    // the divergence is empty, with zero guessing.
    let workspace = null
    try {
      if (db) {
        const state = await db.agencyLocalState.findFirst({
          select: { agencyId: true, initializationStatus: true, recordsImported: true, lastError: true },
        }).catch(() => null)
        if (state && state.agencyId) {
          const branchCount = await db.branch.count({ where: { agencyId: state.agencyId } }).catch(() => null)
          const serviceCount = await db.service.count({ where: { agencyId: state.agencyId } }).catch(() => null)
          workspace = {
            agencyId: state.agencyId,
            status: state.initializationStatus || null,
            recordsImported: state.recordsImported ?? null,
            branchCount,
            serviceCount,
            lastError: state.lastError || null,
          }
        }
      }
    } catch { /* health must never fail because of diagnostics */ }

    return c.json({
      status: 'ok',
      mode: 'local',
      service: 'blasti-local-api',
      version,
      build,
      uptime: Math.floor(process.uptime()),
      dbReady: !!db,
      workspace,
    })
  })

  app.get('/api/discover', async (c) => {
    // Identity fields (hostname/displayName/platform) let the webapp's LAN
    // discovery show a real server label instead of "BLASTI Server (IP)".
    let hostname = ''
    let platform = ''
    try {
      const os = require('os')
      hostname = os.hostname() || ''
      platform = `${os.type()} ${os.arch()}`.trim()
    } catch { /* non-fatal */ }
    // 0.6.66 — report the REAL desktop version (same source as /api/health).
    // This used to be a hardcoded '1.0.0', so the desktop loading screen's
    // server identity label ("إصدار …") always said 1.0.0 while the actual
    // release train was 0.6.x.
    let version = null
    try { version = require('../package.json').version || null } catch { /* dev run */ }
    // LAN-reachability fields — clients treat extra fields safely. When bound
    // to the LAN, lanIp tells the scanner WHICH address answered (the UDP
    // beacon carries the same pair).
    const lanIp = LAN_ENABLED ? bestLanIp() : null
    // R-21F: offline-authority identity (role/term/specScore/instance/scope).
    // Additive — legacy clients ignore the extra fields entirely.
    let lanAuth = null
    try { lanAuth = lanAuthority.publicIdentity() } catch { /* non-fatal */ }
    // 0.6.100 — CASCADE DISCOVERY: the USB peripherals (printers) attached to
    // this machine ride the identity response, so a scan launched from ANY
    // other branch device sees them (the host answered the BLASTI signal →
    // its peripherals inherit that trust) and can register + use them.
    // 0.6.101 — FIX: getLocalPeripheralsCached is ASYNC — the old un-awaited
    // call serialized the Promise to `{}` in JSON, so the probe transport
    // never carried peripherals (only the UDP beacon did).
    let peripherals = []
    try {
      const scanner = require('./lib/discovery-scanner')
      if (typeof scanner.getLocalPeripheralsCached === 'function') {
        peripherals = await scanner.getLocalPeripheralsCached()
      }
    } catch { /* non-fatal */ }
    // 0.6.101 — STABLE IDENTITY: the beacon uid (same fingerprint the device
    // registers with) so a scanner probing THIS endpoint can correlate the
    // host with its registered row and pair by identity instead of IP.
    let uid = null
    try {
      const scanner = require('./lib/discovery-scanner')
      const identity = typeof scanner.getBlastiMdnsIdentity === 'function' ? scanner.getBlastiMdnsIdentity() : null
      uid = identity && typeof identity.uid === 'string' ? identity.uid : null
    } catch { /* non-fatal */ }
    // 0.6.110 — PAIRING-STATE SIGNAL (offline reconcile): which agency THIS
    // machine's own device row is bound to (row matched by this machine's own
    // fingerprint — the same identity scanners probe with). LAN device
    // managers use it to settle orphan rows whose accept-callback was missed
    // (manager briefly down at accept time) — fully device-to-device, no
    // cloud pairing-state poll needed. uid may be absent on plain desktops;
    // fall back to the LAN-authority instanceId (the discovery scanner's
    // fingerprint derivation is uid → instanceId, mirrored here).
    let pairing = null
    try {
      const ownFp = uid || (lanAuth && typeof lanAuth.instanceId === 'string' ? lanAuth.instanceId : null)
      if (ownFp && db) {
        const own = await db.agencyDevice.findFirst({
          where: { deviceFingerprint: ownFp },
          select: { agencyId: true, branchId: true, status: true, name: true },
        })
        if (own && own.agencyId) {
          pairing = { paired: true, agencyId: own.agencyId, branchId: own.branchId || null, status: own.status, name: own.name || null }
        }
      }
    } catch { /* non-fatal */ }
    return c.json({
      service: 'blasti-local',
      version,
      mode: 'local-first',
      hostname,
      displayName: hostname ? `BLASTI Desktop — ${hostname}` : 'BLASTI Desktop',
      platform,
      port: DEFAULT_PORT,
      apiPort: DEFAULT_PORT,
      webPort: 3000,
      lanIp: lanIp || null,
      uptime: Math.floor(process.uptime()),
      networkInterface: LAN_ENABLED ? primaryLanInterface(lanIp) : null,
      syncReady: true,
      ...(lanAuth || {}),
      uid: uid || undefined,
      pairing,
      peripherals,
      capabilities: [
        'auth',
        'agency',
        'services',
        'branches',
        'counters',
        'staff',
        'reservations',
        'queue',
        'notifications',
        'user',
        'settings',
        'sync',
        'devices',
        'discovery',
      ],
    })
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 2. AUTH (no auth)
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Desktop login = CLOUD LOGIN → LOCAL UNLOCK (Task 14).
   *
   * Resolution order (generic for every role — no per-user special cases):
   *   1. LOCAL UNLOCK — LocalDeviceCredential (user+device) scrypt verifier.
   *      Works with the cloud completely offline. Only the user who logged
   *      in on THIS device has one.
   *   2. LEGACY LOCAL HASH — pre-contract local rows that still carry a
   *      passwordHash (dev fixtures / accounts created before the sync
   *      contract change). A mismatch FALLS THROUGH to the cloud so a
   *      password changed on the cloud still logs in.
   *   3. CLOUD LOGIN PROXY — forwards the credentials to the cloud API; on
   *      success upserts the local profile (profile-only), imports the
   *      cloud session, and creates THIS user's device credential so the
   *      next restart can unlock offline.
   *   4. NO LOCAL CREDENTIAL — an explicit, machine-readable verdict so the
   *      UI can say "log in with the cloud once to enable offline unlock".
   */
  app.post('/api/auth/login', async (c) => {
    try {
      const body = await c.req.json()
      const { username, password } = body

      if (!username || !password) {
        return c.json({ success: false, error: 'Username and password required' }, 400)
      }
      if (!db) {
        return c.json({ success: false, error: 'Local database not ready' }, 503)
      }

      const invalid = () => c.json({ success: false, error: 'Invalid username or password' }, 401)
      const deactivated = () => c.json({ success: false, error: 'Account is deactivated' }, 403)

      const buildStaffAgencyId = async (user) => {
        if (user.role === 'AGENCY_OWNER' || user.role === 'AGENCY_STAFF') {
          const staff = await db.agencyStaff.findFirst({
            where: { userId: user.id, isActive: true },
          })
          if (staff) return staff.agencyId
          // Owner fallback: the cloud's agency-create flow binds an owner via
          // Agency.ownerId ONLY (no AgencyStaff row is ever created), so a
          // wizard-created owner syncing locally has no staff row. Without
          // this fallback the local session gets agencyId: null after
          // re-login and every /api/agency/* read returns 403 → the profile,
          // settings and QR pages all render empty (mirrors cloud auth.ts).
          if (user.role === 'AGENCY_OWNER') {
            const owned = await db.agency.findFirst({ where: { ownerId: user.id } })
            if (owned) return owned.id
          }
          return null
        }
        return null
      }

      // Find user in local SQLite (may be absent on a fresh machine)
      const user = await db.user.findUnique({ where: { username } }).catch(() => null)

      // ── 1. Local unlock via device credential (fully offline) ──
      // Task 33-C: when the workspace is LOCKED (authorization REVOKED), the
      // device credential must NOT establish a session. We deliberately fall
      // through to the cloud path below so a FRESH online login can restore
      // authorization (Case-B recovery); only when the cloud cannot validate
      // fresh credentials does the tail answer the explicit 423.
      let unlockBlockedByRevocation = false
      // Task 67: an ONLINE login must produce a CLOUD session. A device-
      // credential unlock creates a local-only token the cloud cannot
      // recognize — importing it afterwards used to LOCK the whole workspace
      // ("session rejected by cloud"). So when the cloud IS reachable, defer
      // the offline unlock and let the cloud-login path below authenticate
      // for real; the device unlock only fires when the cloud is unreachable
      // (fast offline path) or flaps mid-login (fallback further down).
      const cloudUp = await isCloudReachable().catch(() => false)
      let deferredUnlock = null
      if (user && db.localDeviceCredential) {
        const deviceId = await getDeviceId()
        const cred = await db.localDeviceCredential.findUnique({
          where: { userId_deviceId: { userId: user.id, deviceId } },
        }).catch(() => null)
        if (cred && !cred.revokedAt && verifierMatches(cred, password)) {
          const authzNow = await getAuthorizationStatus()
          if (authzNow === 'REVOKED') {
            unlockBlockedByRevocation = true
            console.warn('[LocalAPI] Offline unlock BLOCKED — authorization REVOKED (fresh cloud login required)')
          } else if (cloudUp) {
            if (!user.isActive) return deactivated()
            deferredUnlock = {
              source: 'login:device-unlock',
              sessionData: {
                id: user.id,
                username: user.username,
                fullName: user.fullName,
                role: user.role,
                language: user.language || 'ar',
                avatarUrl: user.avatarUrl || null,
                agencyId: await buildStaffAgencyId(user),
              },
            }
            console.log('[LocalAPI] Device credential matches — cloud is reachable, using a fresh cloud login instead of the offline unlock')
          } else {
            if (!user.isActive) return deactivated()
            const sessionData = {
              id: user.id,
              username: user.username,
              fullName: user.fullName,
              role: user.role,
              language: user.language || 'ar',
              avatarUrl: user.avatarUrl || null,
              agencyId: await buildStaffAgencyId(user),
            }
            // Task 41 — route through assignSession so the outgoing token
            // becomes the rotation-grace predecessor (never 401 a stale renderer).
            assignSession(randomBytes(32).toString('hex'), sessionData, 'login:device-unlock')
            emitEvent('auth:login', { user: sessionData })
            console.log('[LocalAPI] Local unlock via device credential:', sessionData.username)
            return c.json({ success: true, user: sessionData, token: sessionToken, unlockedLocally: true })
          }
        }
      }

      // ── 2. Legacy local passwordHash (pre-contract rows only) ──
      // NOTE: a mismatch falls through to the cloud (the local hash may be
      // stale after a cloud-side password change) — it does NOT return 401.
      if (user && user.passwordHash) {
        const inputHash = createHash('sha256').update(password).digest('hex')
        try {
          const storedBuf = Buffer.from(user.passwordHash, 'utf-8')
          const inputBuf = Buffer.from(inputHash, 'utf-8')
          let ok = storedBuf.length === inputBuf.length && timingSafeEqual(storedBuf, inputBuf)
          if (!ok && user.passwordHash.startsWith('$2')) {
            try {
              const bcrypt = require('bcryptjs')
              ok = await bcrypt.compare(password, user.passwordHash)
            } catch { ok = false }
          }
          if (ok) {
            if (!user.isActive) return deactivated()
            // Task 33-C: legacy unlock is also subject to the workspace lock.
            const authzNowLegacy = await getAuthorizationStatus()
            if (authzNowLegacy === 'REVOKED') {
              unlockBlockedByRevocation = true
              console.warn('[LocalAPI] Legacy local unlock BLOCKED — authorization REVOKED (fresh cloud login required)')
              // fall through to the cloud path
            } else if (cloudUp) {
              // Task 67: online → prefer the cloud session (same reasoning as
              // the device-credential branch above).
              deferredUnlock = {
                source: 'login:legacy-unlock',
                sessionData: {
                  id: user.id,
                  username: user.username,
                  fullName: user.fullName,
                  role: user.role,
                  language: user.language || 'ar',
                  avatarUrl: await localizeFileUrl(user.avatarUrl || null),
                  agencyId: await buildStaffAgencyId(user),
                },
              }
              console.log('[LocalAPI] Legacy credential matches — cloud is reachable, using a fresh cloud login instead of the offline unlock')
            } else {
              const sessionData = {
                id: user.id,
                username: user.username,
                fullName: user.fullName,
                role: user.role,
                language: user.language || 'ar',
                avatarUrl: await localizeFileUrl(user.avatarUrl || null),
                agencyId: await buildStaffAgencyId(user),
              }
              // Task 41 — rotation-grace-aware assignment (see assignSession).
              assignSession(randomBytes(32).toString('hex'), sessionData, 'login:legacy-unlock')
              emitEvent('auth:login', { user: sessionData })
              return c.json({ success: true, user: sessionData, token: sessionToken })
            }
          }
        } catch { /* fall through to the cloud */ }
      }

      // ── 3. Cloud login through the local API (+ device credential) ──
      const cloud = await cloudLoginProxy(username, password, body && body.rememberMe ? { rememberMe: true } : undefined)

      // ── Task 22: cloud requires email/phone OTP verification ──
      // The account exists but is NOT verified: pass the verification payload
      // through and DO NOT establish any session (local or cloud) until the
      // codes are confirmed via POST /api/auth/verify.
      if (cloud.ok && cloud.data && cloud.data.requiresVerification) {
        console.log(`[LocalAPI] Cloud login requires verification for: ${username}`)
        return c.json(cloud.data, 200)
      }

      if (cloud.ok && cloud.data && cloud.data.user && cloud.data.token) {
        const cloudUser = cloud.data.user
        try {
          await upsertLocalUserFromCloud(cloudUser)
        } catch (e) {
          console.warn('[LocalAPI] Local profile upsert after cloud login failed:', e?.message || e)
        }
        try {
          await storeDeviceCredential(cloudUser.id, password, body ? body.keepSignedIn : undefined)
        } catch (e) {
          console.warn('[LocalAPI] Device credential store failed:', e?.message || e)
        }
        // Task 41 — assignSession keeps the pre-login token (if any) valid for
        // the grace window, so a renderer that still presents it never 401s.
        assignSession(cloud.data.token, {
          id: cloudUser.id,
          username: cloudUser.username || cloudUser.email || 'imported',
          fullName: cloudUser.fullName || cloudUser.name || '',
          role: cloudUser.role || 'CUSTOMER',
          language: cloudUser.language || 'ar',
          avatarUrl: await localizeFileUrl(cloudUser.avatarUrl || null),
          agencyId: cloudUser.agencyId || null,
        }, 'login:cloud')
        // Task 40: wizard-created owners have a NULL cloud User.agencyId (the
        // agency binds via Agency.ownerId) — hydrate from LOCAL ownership so
        // the renderer receives a usable agencyId and the branch/staff lists
        // stop rendering silently empty on desktop.
        await hydrateSessionAgencyId(sessionUser)
        // Task 33-C: a fresh CLOUD login is fresh proof of authorization —
        // clears a previous workspace lock and (via storeDeviceCredential's
        // upsert semantics: revokedAt: null on update) makes offline unlock
        // work again for the re-login recovery case.
        try {
          await markAuthorizationAuthorized()
        } catch (authzErr) {
          console.warn('[LocalAPI] Could not record fresh authorization:', authzErr?.message || authzErr)
        }
        emitEvent('auth:login', { user: sessionUser })
        // Round 15 — push any local-only files (e.g. an avatar uploaded
        // offline) now that a session exists.
        if (fileSync) fileSync.schedule('login')
        console.log('[LocalAPI] Cloud login via local API — device credential stored:', sessionUser.username)
        return c.json({ success: true, user: sessionUser, token: sessionToken })
      }

      // The cloud REJECTED the credentials — a definitive wrong-password (not offline).
      if (cloud.status === 401 || cloud.status === 403) return invalid()

      // Task 67: the cloud login could not complete (unreachable mid-flight or
      // a 5xx) although an offline credential was verified earlier — fall back
      // to the deferred local unlock so a network flap never locks the user
      // out of their own machine. A definitive cloud rejection (401/403) above
      // still wins: the cloud is the authority on wrong passwords.
      if (deferredUnlock && cloud.status !== 401 && cloud.status !== 403 && !unlockBlockedByRevocation) {
        assignSession(randomBytes(32).toString('hex'), deferredUnlock.sessionData, deferredUnlock.source)
        emitEvent('auth:login', { user: deferredUnlock.sessionData })
        console.log('[LocalAPI] Cloud login unavailable — falling back to the verified local unlock:', deferredUnlock.sessionData.username)
        return c.json({
          success: true,
          user: deferredUnlock.sessionData,
          token: sessionToken,
          unlockedLocally: true,
        })
      }

      // Task 33-C: the device credential matched but the workspace is locked
      // and the cloud could not validate fresh credentials (unreachable or
      // wrong password answered by an unreachable cloud). Never unlock.
      if (unlockBlockedByRevocation && cloud.status !== 401 && cloud.status !== 403) {
        return c.json({
          success: false,
          error: 'Authorization revoked — please sign in again with an internet connection',
          code: 'AUTHORIZATION_REVOKED',
        }, 423)
      }

      // Cloud unreachable and no local unlock is possible for this profile.
      if (user) {
        return c.json({
          success: false,
          error: 'Invalid username or password',
          code: 'NO_LOCAL_CREDENTIAL',
          cloudLoginRequired: true,
        }, 401)
      }
      return invalid()
    } catch (error) {
      console.error('[LocalAPI] Login error:', error)
      return c.json({ success: false, error: 'Login failed' }, 500)
    }
  })

  /**
   * Plaintext passwords stashed between REGISTER and VERIFY (Task 22).
   * Keyed by verificationToken; only used to derive the offline unlock
   * credential the moment verification completes. Memory-only — a restart
   * simply means the credential is stored at the next successful login.
   */
  const pendingVerificationPasswords = new Map()

  /**
   * Legal & Agreements cloud proxy (0.6.120). The desktop keeps NO legal
   * tables: the versioned agreements (per-role user agreements + privacy
   * policy) and the proof-of-consent ledger live in the cloud database.
   * Every /api/legal-documents* verb is forwarded transparently:
   *   - GET  /api/legal-documents            — public active documents
   *     (register forms, staff-create dialog, create-agency wizard viewers)
   *   - GET/POST /api/legal-documents/admin, PUT …/admin/activate,
   *     GET …/admin/consents — SUPER_ADMIN Legal console (auth header
   *     forwarded unchanged; the cloud's requireAdmin enforces the role).
   * Offline → 503 CLOUD_UNREACHABLE; the consent block keeps its checkboxes
   * usable in that case and the server still gates the actual submission.
   */
  const legalDocsProxy = async (c) => {
    const search = new URL(c.req.url).search
    const method = c.req.method.toUpperCase()
    try {
      const headers = { 'Content-Type': 'application/json' }
      const auth = c.req.header('authorization')
      if (auth) headers.Authorization = auth
      const init = { method, headers }
      if (method !== 'GET' && method !== 'HEAD') {
        const raw = await c.req.text()
        init.body = raw
      }
      const res = await cloudFetchWithRetry(c.req.path + search, init, { timeoutMs: 12000, attempts: 1 })
      const text = await res.text()
      let data = null
      try { data = JSON.parse(text) } catch { data = null }
      if (data !== null) return c.json(data, res.status)
      return c.newResponse(text, res.status, { 'Content-Type': res.headers.get('content-type') || 'text/plain' })
    } catch (err) {
      console.warn('[LocalAPI] Legal-documents proxy: cloud unreachable:', err?.message || err)
      return c.json({
        success: false,
        error: 'Legal documents require an internet connection — the cloud API is unreachable',
        code: 'CLOUD_UNREACHABLE',
      }, 503)
    }
  }
  app.get('/api/legal-documents', legalDocsProxy)
  app.all('/api/legal-documents/*', legalDocsProxy)

  /**
   * Register a new account — CLOUD-NATIVE operation proxied through the
   * local API. The desktop UI always targets 127.0.0.1:3080 (local-first
   * contract), so without this route account creation was impossible in the
   * desktop app even though the web register form existed.
   *
   * Flow (registration REQUIRES the cloud — an offline-created account would
   * never exist on the cloud and could never sync or log in elsewhere):
   *   1. Forward the payload to the cloud POST /api/auth/register.
   *   2. Cloud rejection (409 username/phone taken, validation, …) is passed
   *      through verbatim so the form can map field errors.
   *   3. Task 22: the cloud now returns requiresVerification=true + a
   *      verificationToken — OTP codes are sent for email + phone and NO
   *      session exists until the codes are confirmed (POST /api/auth/verify).
   *      The plaintext password is stashed in memory so the offline unlock
   *      credential can be derived the moment verification completes.
   *   4. Legacy path (cloud WITHOUT verification enforcement): sign in
   *      immediately as before.
   */
  app.post('/api/auth/register', async (c) => {
    try {
      if (!db) {
        return c.json({ success: false, error: 'Local database not ready' }, 503)
      }

      let body
      try { body = await c.req.json() } catch { body = null }
      if (!body || typeof body !== 'object' || !String(body.username || '').trim() || !String(body.password || '') || !String(body.fullName || '').trim()) {
        return c.json({ success: false, error: 'username, fullName and password are required' }, 400)
      }
      if (String(body.password).length < 6) {
        return c.json({ success: false, error: 'Password must be at least 6 characters' }, 400)
      }

      let reg
      try {
        // 0.6.67 — signed desktop identity (parity with cloudLoginProxy): the
        // cloud resolves the platform from the attestation when it enforces
        // the role×platform matrix at verify time AND when it picks the
        // welcome-email variant — without it a desktop signup looked 'web'.
        // The fetch itself retries transient network failures transparently.
        // PRODUCTION FIX (429 amplification): register is charged at the
        // cloud BEFORE validation (10/min) AND after validation (5/15min).
        // The old attempts:2 meant one SLOW click (renderer timeout → proxy
        // timeout retry) could burn up to 4 upstream POSTs — two slow clicks
        // emptied the whole 15-minute bucket and real users got HTTP 429.
        // Boot-time warmCloudConnection() already covers the cold-connection
        // case this retry existed for, so OTP-dispatching auth POSTs now
        // send exactly ONE upstream attempt per renderer attempt.
        const res = await cloudFetchWithRetry('/api/auth/register', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-blasti-client': 'desktop',
            'x-blasti-attest': buildDesktopAttestation(),
          },
          body: JSON.stringify(body),
        }, { timeoutMs: 15000, attempts: 1 })
        let data = null
        try { data = await res.json() } catch { /* non-JSON error body */ }
        reg = { ok: res.ok, status: res.status, data }
      } catch (err) {
        console.warn('[LocalAPI] Register proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'Account creation requires an internet connection — the cloud API is unreachable',
          code: 'CLOUD_UNREACHABLE',
        }, 503)
      }

      if (!reg.ok || !reg.data || !reg.data.user) {
        const status = reg.status || 500
        const errBody = reg.data && typeof reg.data === 'object'
          ? reg.data
          : { success: false, error: 'Registration failed' }
        console.warn(`[LocalAPI] Register rejected by cloud: HTTP ${status} — ${errBody.error || '(no error body)'}`)
        return c.json(errBody, status)
      }

      const cloudUser = reg.data.user
      const password = String(body.password)
      const username = String(body.username).trim()

      // ── Task 22: account created but UNVERIFIED — no session yet ──
      if (reg.data.requiresVerification && reg.data.verificationToken) {
        // 0.6.54 — STAGED registration: the cloud NO LONGER creates the User
        // row at register time (it lands in PendingRegistration and the real
        // account is created at verify time). Mirroring the staged payload
        // into the local User table would key a ghost row by the pending id
        // that never matches the real account — skip the upsert entirely;
        // POST /api/auth/verify upserts the REAL profile when it arrives.
        if (reg.data.stagedRegistration !== true) {
          try {
            // Task 5 — mirror the Algeria address onto the local User row from
            // the register request body (cloud value preferred inside the
            // helper; the body is the fallback for older clouds).
            await upsertLocalUserFromCloud(cloudUser, { wilaya: body.wilaya, commune: body.commune })
          } catch (e) {
            console.warn('[LocalAPI] Register: local profile upsert failed:', e?.message || e)
          }
        }
        pendingVerificationPasswords.set(reg.data.verificationToken, {
          userId: cloudUser.id,
          // 0.6.54 — staged signups carry the PENDING id here (no real user
          // exists yet); the verify handler detects `staged` and re-keys the
          // credential onto the verified account's id.
          staged: reg.data.stagedRegistration === true,
          password,
          storedAt: Date.now(),
        })
        // Prune stashes older than 90 minutes (0.6.54 pending token TTL is 1h;
        // the old 15-minute token only needed 30).
        for (const [k, v] of pendingVerificationPasswords) {
          if (Date.now() - v.storedAt > 90 * 60 * 1000) pendingVerificationPasswords.delete(k)
        }
        console.log(`[LocalAPI] Registration staged — awaiting email/phone verification${reg.data.stagedRegistration === true ? ' (no account created yet)' : ''}: ${cloudUser.username || username}`)
        return c.json(reg.data, 201)
      }

      // Legacy path — cloud without verification enforcement: sign in now

      // Sign in immediately — acquire the cloud session token (best effort).
      let token = null
      try {
        const cloud = await cloudLoginProxy(username, password)
        if (cloud.ok && cloud.data && cloud.data.user && cloud.data.token) {
          token = cloud.data.token
        }
      } catch { /* tolerated — local token minted below */ }
      if (!token) {
        token = randomBytes(32).toString('hex')
        console.warn('[LocalAPI] Register: cloud token unavailable — minted a LOCAL session token (a cloud token will be acquired at the next login)')
      }

      try {
        // Task 5 — mirror the Algeria address onto the local User row (see
        // the requiresVerification path above for the override rationale).
        await upsertLocalUserFromCloud(cloudUser, { wilaya: body.wilaya, commune: body.commune })
      } catch (e) {
        console.warn('[LocalAPI] Register: local profile upsert failed:', e?.message || e)
      }
      try {
        await storeDeviceCredential(cloudUser.id, password)
      } catch (e) {
        console.warn('[LocalAPI] Register: device credential store failed:', e?.message || e)
      }

      sessionToken = token
      sessionUser = {
        id: cloudUser.id,
        username: cloudUser.username || username,
        fullName: cloudUser.fullName || '',
        role: cloudUser.role || 'CUSTOMER',
        language: cloudUser.language || 'ar',
        avatarUrl: cloudUser.avatarUrl || null,
        agencyId: cloudUser.agencyId || null,
      }
      emitEvent('auth:login', { user: sessionUser })
      console.log(`[LocalAPI] Account registered + session established: ${sessionUser.username} (${sessionUser.role})`)
      return c.json({
        success: true,
        user: { ...sessionUser, phoneNumber: cloudUser.phoneNumber ?? null },
        token,
        isNewUser: true,
      }, 201)
    } catch (error) {
      console.error('[LocalAPI] Register error:', error)
      return c.json({ success: false, error: 'Registration failed' }, 500)
    }
  })

  // ── Task 22: OTP verification proxies (cloud-native operations) ─────────

  /**
   * POST /api/auth/verify — proxy to the cloud. On FULL verification the
   * cloud returns { verified: true, user, token }: the local profile is
   * upserted, the offline unlock credential is derived from the stashed
   * register password (when available), and the local session is established
   * with the CLOUD token — exactly the pre-Task-22 register success shape.
   */
  app.post('/api/auth/verify', async (c) => {
    try {
      let body
      try { body = await c.req.json() } catch { body = null }
      if (!body || !body.verificationToken) {
        return c.json({ success: false, error: 'verificationToken is required' }, 400)
      }
      let cloud
      try {
        // 0.6.67 — desktop attestation + transparent retry (see the register
        // proxy): the verify response is where the cloud mints the session
        // (platform matrix + welcome-email variant both read the platform).
        // PRODUCTION FIX: attempts:1 — same 429-amplification reasoning as
        // register (verify dispatches OTP/SMS and is charged per attempt).
        const res = await cloudFetchWithRetry('/api/auth/verify', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-blasti-client': 'desktop',
            'x-blasti-attest': buildDesktopAttestation(),
          },
          body: JSON.stringify(body),
        }, { timeoutMs: 15000, attempts: 1 })
        let data = null
        try { data = await res.json() } catch { /* non-JSON */ }
        cloud = { ok: res.ok, status: res.status, data }
      } catch (err) {
        return c.json({
          success: false,
          error: 'Verification requires an internet connection — the cloud API is unreachable',
          code: 'CLOUD_UNREACHABLE',
        }, 503)
      }

      if (!cloud.ok || !cloud.data) {
        return c.json(cloud.data || { success: false, error: 'Verification failed' }, cloud.status || 500)
      }

      // Partial verification (one channel done, the other pending) → pass through
      if (!cloud.data.verified) {
        return c.json(cloud.data, cloud.status || 200)
      }

      // FULL verification → establish the local session (parity with register)
      const verifiedUser = cloud.data.user
      const token = cloud.data.token
      try {
        await upsertLocalUserFromCloud(verifiedUser)
      } catch (e) {
        console.warn('[LocalAPI] Verify: local profile upsert failed:', e?.message || e)
      }

      const stashed = pendingVerificationPasswords.get(body.verificationToken)
      // 0.6.54 — staged signups stash the PENDING id (no real user existed at
      // register time), so the id match only applies to legacy stashes; the
      // credential is derived onto the REAL verified account id either way.
      if (stashed && (stashed.staged || stashed.userId === verifiedUser.id)) {
        try {
          await storeDeviceCredential(verifiedUser.id, stashed.password)
        } catch (e) {
          console.warn('[LocalAPI] Verify: device credential store failed:', e?.message || e)
        }
        pendingVerificationPasswords.delete(body.verificationToken)
      }

      sessionToken = token
      sessionUser = {
        id: verifiedUser.id,
        username: verifiedUser.username || 'verified',
        fullName: verifiedUser.fullName || '',
        role: verifiedUser.role || 'CUSTOMER',
        language: verifiedUser.language || 'ar',
        avatarUrl: await localizeFileUrl(verifiedUser.avatarUrl || null),
        agencyId: verifiedUser.agencyId || null,
      }
      emitEvent('auth:login', { user: sessionUser })
      console.log(`[LocalAPI] Account VERIFIED + session established: ${sessionUser.username} (${sessionUser.role})`)
      // Round 15 — with a session in hand the file-sync worker can finally
      // push the register-time avatar (and any other local-only files) to
      // the cloud. Fire it now so the avatar appears on the user's OTHER
      // devices within seconds.
      if (fileSync) fileSync.schedule('verified')
      return c.json({
        success: true,
        verified: true,
        user: { ...sessionUser, email: verifiedUser.email ?? null, phoneNumber: verifiedUser.phoneNumber ?? null },
        token,
        isNewUser: true,
      })
    } catch (error) {
      console.error('[LocalAPI] Verify error:', error)
      return c.json({ success: false, error: 'Verification failed' }, 500)
    }
  })

  /** POST /api/auth/resend-verification — thin proxy (rate limits live on the cloud). */
  app.post('/api/auth/resend-verification', async (c) => {
    try {
      let body
      try { body = await c.req.json() } catch { body = null }
      if (!body || !body.verificationToken || !body.channel) {
        return c.json({ success: false, error: 'verificationToken and channel are required' }, 400)
      }
      const res = await cloudFetchWithRetry('/api/auth/resend-verification', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-blasti-client': 'desktop',
          'x-blasti-attest': buildDesktopAttestation(),
        },
        body: JSON.stringify(body),
      }, { timeoutMs: 15000, attempts: 2 })
      let data = null
      try { data = await res.json() } catch { /* non-JSON */ }
      return c.json(data || { success: false, error: 'Resend failed' }, res.ok ? 200 : (res.status || 500))
    } catch (err) {
      return c.json({
        success: false,
        error: 'Resending the code requires an internet connection — the cloud API is unreachable',
        code: 'CLOUD_UNREACHABLE',
      }, 503)
    }
  })

  /** POST /api/auth/verification-status — thin proxy (resume an interrupted flow). */
  app.post('/api/auth/verification-status', async (c) => {
    try {
      let body
      try { body = await c.req.json() } catch { body = null }
      if (!body || !body.verificationToken) {
        return c.json({ success: false, error: 'verificationToken is required' }, 400)
      }
      // 0.6.68 — transient-failure retry (same rationale as register/verify):
      // this proxy resumes an interrupted confirmation, i.e. it runs right
      // after boot/reconnect when the cloud pool is cold — the exact moment
      // the "fails first try" pattern hits hardest.
      const res = await cloudFetchWithRetry('/api/auth/verification-status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, { timeoutMs: 10000, attempts: 2, delayMs: 1000 })
      let data = null
      try { data = await res.json() } catch { /* non-JSON */ }
      return c.json(data || { success: false, error: 'Status check failed' }, res.ok ? 200 : (res.status || 500))
    } catch (err) {
      return c.json({
        success: false,
        error: 'The cloud API is unreachable',
        code: 'CLOUD_UNREACHABLE',
      }, 503)
    }
  })

  /**
   * Task 23: file-upload proxies — the desktop UI (apiClient) always targets
   * 127.0.0.1:3080 (local-first contract), but file STORAGE is a cloud
   * property (the returned URL must be reachable from every device), so the
   * local API forwards the multipart/JSON body to the cloud verbatim. Offline
   * → explicit 503 CLOUD_UNREACHABLE, same contract as the register/verify
   * proxies.
   *
   * POST is deliberately NOT session-gated here: account creation uploads an
   * avatar BEFORE the account exists (no session until OTP verification), so
   * the cloud's own per-type policy applies (public avatar path under strict
   * limits, every other type requires the forwarded cloud token).
   */

  /**
   * Round 15 — POST /api/upload is now LOCAL-FIRST. The previous
   * implementation forwarded the multipart body verbatim to the cloud, so a
   * registration-time avatar upload failed the instant the cloud was
   * unreachable (the reported "the image never shows in the preview") and
   * the desktop stored no files at all. Now:
   *   1. The file is written to THIS device's organized file store
   *      (lib/file-store.js → <files>/<bucket>/<yyyy>/<mm>/…).
   *   2. A local FileAsset row is created (syncState LOCAL_ONLY).
   *   3. The response URL points at THIS local API, so the preview renders
   *      immediately and offline.
   *   4. lib/file-sync.js mirrors the file to the cloud in the background
   *      (POST /api/files/sync/push) and flips the row to SYNCED.
   * Cloud-side URL normalization (apps/api/src/lib/file-url.ts) rewrites the
   * local URL carried in records (avatarUrl, receiptUrl, …) to the cloud's
   * public URL at sync intake, so other devices keep working.
   *
   * Validation mirrors the cloud's per-type policy: the avatar path stays
   * PUBLIC (register-time upload, no session yet) with the strict image-only
   * whitelist + 2MB cap; every other bucket requires a session.
   */
  const UPLOAD_LIMITS = {
    avatar: 2 * 1024 * 1024,
    logo: 2 * 1024 * 1024,
    receipt: 5 * 1024 * 1024,
    document: 10 * 1024 * 1024,
    general: 5 * 1024 * 1024,
  }
  const PUBLIC_AVATAR_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp'])
  const ALL_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'pdf'])

  app.post('/api/upload', async (c) => {
    try {
      let formData
      try {
        formData = await c.req.formData()
      } catch (parseErr) {
        return c.json({ success: false, error: 'multipart/form-data body required' }, 400)
      }
      const file = formData.get('file')
      const rawType = String(formData.get('type') || c.req.query('type') || 'general').trim().toLowerCase()
      const bucket = ['general', 'avatar', 'logo', 'receipt', 'document'].includes(rawType) && /^[a-z][a-z0-9-]{0,23}$/.test(rawType)
        ? rawType
        : 'general'

      if (!file || typeof file === 'string') {
        return c.json({ success: false, error: 'No file provided' }, 400)
      }

      const ext = (String(file.name || '').split('.').pop() || '').toLowerCase()

      // ── Auth + extension policy (mirrors the cloud route) ──
      if (bucket === 'avatar') {
        // PUBLIC path — registration uploads an avatar before any session exists.
        if (!PUBLIC_AVATAR_EXTENSIONS.has(ext)) {
          return c.json({ success: false, error: `Invalid image type ".${ext}" — allowed: ${[...PUBLIC_AVATAR_EXTENSIONS].join(', ')}` }, 400)
        }
      } else {
        if (!sessionToken) {
          return c.json({ success: false, error: 'Authentication required' }, 401)
        }
        if (!ALL_EXTENSIONS.has(ext)) {
          return c.json({ success: false, error: `Invalid file type ".${ext}" — allowed: ${[...ALL_EXTENSIONS].join(', ')}` }, 400)
        }
      }

      const maxBytes = UPLOAD_LIMITS[bucket] || UPLOAD_LIMITS.general
      if (file.size > maxBytes) {
        return c.json({ success: false, error: `File too large — max ${Math.round(maxBytes / 1024 / 1024)}MB` }, 400)
      }

      const buffer = Buffer.from(await file.arrayBuffer())
      const filename = fileStore.makeFilename(ext)
      const saved = await fileStore.saveUpload(bucket, buffer, filename)

      const checksum = createHash('sha256').update(buffer).digest('hex')
      const deviceFileId = 'dev-' + randomBytes(12).toString('hex')
      const url = fileStore.absoluteFileUrl(localOrigin, saved.storagePath)

      try {
        await db.fileAsset.create({
          data: {
            deviceFileId,
            bucket,
            storagePath: saved.storagePath,
            originalName: String(file.name || filename).slice(0, 200),
            mimeType: file.type || 'application/octet-stream',
            size: buffer.length,
            checksum,
            url,
            ownerId: sessionUser ? sessionUser.id : null,
            agencyId: sessionUser && sessionUser.agencyId ? sessionUser.agencyId : null,
            syncState: 'LOCAL_ONLY',
          },
        })
      } catch (regErr) {
        // The blob is durably stored; a registry hiccup must not fail the upload.
        console.warn('[LocalAPI] FileAsset registration failed:', regErr?.message || regErr)
      }

      // Kick the file-sync worker — the blob reaches the cloud in the background.
      if (fileSync) fileSync.schedule('upload')

      return c.json({
        success: true,
        url,
        path: fileStore.publicFilePath(saved.storagePath),
        filename,
        storagePath: saved.storagePath,
        deviceFileId,
        provider: 'local-device',
        size: buffer.length,
        type: bucket,
        syncState: 'LOCAL_ONLY',
      }, 201)
    } catch (error) {
      console.error('[LocalAPI] Upload error:', error)
      return c.json({ success: false, error: 'Upload failed' }, 500)
    }
  })

  /**
   * Round 15 — GET /api/upload/file/* serves the LOCAL file store (both the
   * organized <bucket>/<yyyy>/<mm>/<name> shape and the legacy flat
   * <bucket>/<name> shape). Public like the cloud (capability URLs — the
   * filenames are unguessable); this is what makes uploaded avatars/logos/
   * receipts render instantly in the desktop UI, OFFLINE included.
   */
  const MIME_BY_EXT = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    webp: 'image/webp', svg: 'image/svg+xml', pdf: 'application/pdf',
  }
  const serveLocalFile = async (c) => {
    const type = c.req.param('type')
    const yyyy = c.req.param('yyyy')
    const mm = c.req.param('mm')
    const name = c.req.param('name') || c.req.param('rest')
    if (!type || !name || !/^[a-z][a-z0-9-]{0,23}$/.test(type)) {
      return c.json({ success: false, error: 'Invalid file path' }, 400)
    }
    // cache-1 parity with the cloud API: strong ETag (size-mtime) + Last-Modified
    // so WebView revalidations answer with a tiny 304 instead of a full re-read.
    // Organized route has yyyy/mm params; legacy flat route passes only the name.
    const storagePath = yyyy && mm ? `${type}/${yyyy}/${mm}/${name}` : `${type}/${name}`
    const fileEtagFor = (buf) => {
      try {
        const abs = fileStore.resolveRelativeStoragePath(storagePath)
        const st = abs ? require('fs').statSync(abs) : null
        return `"${buf.length.toString(16)}-${Math.floor(st ? st.mtimeMs : Date.now()).toString(16)}"`
      } catch {
        return `"${buf.length.toString(16)}-0"`
      }
    }
    const notModified304 = (etag) => new Response(null, {
      status: 304,
      headers: { ETag: etag, 'Cache-Control': 'public, max-age=31536000, immutable' },
    })
    const clientHasCurrentLocal = (etag) => {
      const inm = c.req.header('If-None-Match')
      if (inm) return inm.split(',').map((t) => t.trim().replace(/^W\//, '')).some((t) => t === '*' || t === etag)
      return false
    }
    // ── 0.6.38 — SHARED preset avatars (static, zero per-user copies) ────
    // The twelve presets ship inside the app bundle
    // (local-api/static/avatars/presets — packaged via local-api/**) and ride
    // the SAME /api/upload/file/avatar/… namespace as real uploads, so every
    // client rebase branch treats them like any avatar. Serve straight from
    // the bundle — no store read, no cloud proxy, fully offline. The
    // whitelist is strict; the store's filename scheme never sees these names.
    if (type === 'avatar' && /^preset-(1[0-2]|[1-9])\.svg$/.test(name)) {
      try {
        const presetData = require('fs').readFileSync(require('path').join(__dirname, 'static', 'avatars', 'presets', name))
        const presetEtag = `"${presetData.length.toString(16)}-0"`
        if (clientHasCurrentLocal(presetEtag)) return notModified304(presetEtag)
        return new Response(new Uint8Array(presetData), {
          status: 200,
          headers: {
            'Content-Type': 'image/svg+xml',
            'Content-Length': String(presetData.length),
            'Cache-Control': 'public, max-age=31536000, immutable',
            'Content-Disposition': 'inline',
            ETag: presetEtag,
          },
        })
      } catch { /* missing file → fall through to the store/cloud proxy */ }
    }
    // Organized route has yyyy/mm params; legacy flat route passes only the name.
    // (storagePath declared above, next to the ETag helpers.)
    const data = await fileStore.readByStoragePath(storagePath)
    if (!data) {
      // ── Cloud-fallback proxy (avatar/logo placeholder fix) ──────────────
      // The desktop UI rebases every upload-file URL onto THIS origin (the
      // packaged shell CSP blocks plain-http remote hosts, and :3003 is
      // usually firewalled — see web utils.getProxiedUrl). A blob that has
      // not been file-synced to this device yet (e.g. an avatar uploaded
      // from the phone) used to 404 here → initials placeholder again.
      // Proxy the miss from the cloud's public capability URL once, cache
      // it into the local store, and serve — the next render is instant and
      // offline-safe. Every failure path degrades to the previous 404.
      try {
        const target = cloudBaseUrl() + '/api/upload/file/' + storagePath
        const upstream = await fetch(target, { signal: AbortSignal.timeout(15000) })
        if (upstream.ok) {
          const buf = Buffer.from(await upstream.arrayBuffer())
          if (buf.length > 0) {
            // Best-effort cache — a failed write must never fail the response.
            try {
              const abs = fileStore.resolveRelativeStoragePath(storagePath)
              if (abs) {
                await require('fs').promises.mkdir(require('path').dirname(abs), { recursive: true })
                await require('fs').promises.writeFile(abs, buf)
              }
            } catch { /* cache write is opportunistic */ }
            const ext = (name.split('.').pop() || '').toLowerCase()
            const mime = MIME_BY_EXT[ext] || 'application/octet-stream'
            return new Response(new Uint8Array(buf), {
              status: 200,
              headers: {
                'Content-Type': mime,
                'Content-Length': String(buf.length),
                'Cache-Control': 'public, max-age=31536000, immutable',
                'Content-Disposition': 'inline',
              },
            })
          }
        }
      } catch { /* offline / cloud unreachable → keep the original 404 */ }
      return c.json({ success: false, error: 'File not found' }, 404)
    }
    const ext = (name.split('.').pop() || '').toLowerCase()
    const mime = MIME_BY_EXT[ext] || 'application/octet-stream'
    const etag = fileEtagFor(data)
    if (clientHasCurrentLocal(etag)) return notModified304(etag)
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(data.length),
        'Cache-Control': 'public, max-age=31536000, immutable',
        'Content-Disposition': 'inline',
        ETag: etag,
      },
    })
  }
  app.get('/api/upload/file/:type/:yyyy/:mm/:name', serveLocalFile)
  app.get('/api/upload/file/:type/:name', serveLocalFile)

  /**
   * Round 15 — GET /api/files/status: local file store + sync diagnostics.
   */
  app.get('/api/files/status', requireAuth(), async (c) => {
    try {
      const status = fileStore.getStatus()
      const counts = { LOCAL_ONLY: 0, DIRTY: 0, SYNCED: 0, DELETED: 0 }
      try {
        const rows = await db.$queryRawUnsafe('SELECT "syncState", COUNT(*) as n FROM "FileAsset" GROUP BY "syncState"')
        for (const row of rows || []) counts[String(row.syncState)] = Number(row.n)
      } catch { /* table may be absent on ancient DBs */ }
      const cursor = await getLocalMeta('file_sync_cursor')
      return c.json({ success: true, store: status, counts, pullCursor: cursor })
    } catch (error) {
      return c.json({ success: false, error: 'File status failed' }, 500)
    }
  })

  /**
   * Round 15 — POST /api/files/sync-now: run one file-sync round on demand
   * (diagnostics / Settings → Sync recovery).
   */
  app.post('/api/files/sync-now', requireAuth(), async (c) => {
    try {
      if (!fileSync) return c.json({ success: false, error: 'File sync not initialized' }, 503)
      const result = await fileSync.syncNow('manual')
      return c.json({ success: true, result })
    } catch (error) {
      return c.json({ success: false, error: 'File sync failed' }, 500)
    }
  })

  /**
   * Round 15 — DELETE /api/upload removes the LOCAL copy first (offline-safe)
   * and mirrors the deletion to the cloud: a SYNCED file is tombstoned right
   * away (best-effort) or, when offline, the row flips to DELETED so the
   * file-sync worker replays the tombstone once the cloud is reachable.
   */
  app.delete('/api/upload', requireAuth(), async (c) => {
    try {
      let body
      try { body = await c.req.json() } catch { body = {} }
      const url = body && body.url
      if (!url) {
        return c.json({ success: false, error: 'No URL provided' }, 400)
      }
      const storagePath = fileStore.storagePathFromUrl(url)
      if (!storagePath) {
        return c.json({ success: false, error: 'Invalid file URL — only /api/upload/file/* paths are allowed' }, 400)
      }

      // Local removal + registry update.
      await fileStore.deleteByStoragePath(storagePath)
      const row = await db.fileAsset.findFirst({ where: { storagePath } })
      if (row) {
        if (row.syncState === 'SYNCED') {
          // Already on the cloud — tombstone there immediately (best-effort).
          let cloudDeleted = false
          try {
            const res = await fetch(cloudBaseUrl() + `/api/files/sync/${encodeURIComponent(row.deviceFileId)}`, {
              method: 'DELETE',
              headers: { ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
              signal: AbortSignal.timeout(10000),
            })
            cloudDeleted = res.ok || res.status === 404
          } catch { /* offline — replay via the worker */ }
          if (cloudDeleted) {
            await db.fileAsset.delete({ where: { id: row.id } }).catch(() => {})
          } else {
            await db.fileAsset.update({ where: { id: row.id }, data: { syncState: 'DELETED' } }).catch(() => {})
            if (fileSync) fileSync.schedule('delete')
          }
        } else if (row.syncState === 'LOCAL_ONLY' || row.syncState === 'DIRTY') {
          // Never reached the cloud — the local row is enough.
          await db.fileAsset.delete({ where: { id: row.id } }).catch(() => {})
        } else {
          await db.fileAsset.update({ where: { id: row.id }, data: { syncState: 'DELETED' } }).catch(() => {})
        }
      }
      return c.json({ success: true, message: 'File deleted' })
    } catch (error) {
      console.error('[LocalAPI] Upload delete error:', error)
      return c.json({ success: false, error: 'Delete failed' }, 500)
    }
  })

  /**
   * Task 24: /api/app-versions cloud passthrough — app binaries and version
   * records exist ONLY on the cloud, but the admin panel (rendered inside the
   * desktop shell too) posts uploads to the local-first base URL and used to
   * get a bare local 404. Every method is forwarded verbatim — multipart
   * bodies included — with the cloud session token attached when one exists.
   * Authorization is enforced by the cloud (requireAdmin); without a session
   * the forwarded request simply carries no token and the cloud answers 401.
   */
  const forwardAppVersions = async (c) => {
    try {
      const reqUrl = new URL(c.req.url)
      const base = cloudBaseUrl()
      const target = base + reqUrl.pathname + (reqUrl.search || '')
      const method = c.req.method
      const isBodyful = method !== 'GET' && method !== 'HEAD'
      const contentType = c.req.header('Content-Type')
      let bodyBuffer = null
      if (isBodyful) {
        try { bodyBuffer = Buffer.from(await c.req.arrayBuffer()) } catch { bodyBuffer = null }
      }
      let res
      try {
        res = await fetch(target, {
          method,
          headers: {
            ...(contentType ? { 'Content-Type': contentType } : {}),
            ...(bodyBuffer ? { 'Content-Length': String(bodyBuffer.length) } : {}),
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: bodyBuffer,
          signal: AbortSignal.timeout(120000),
        })
      } catch (err) {
        console.warn('[LocalAPI] App-versions proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'App version management requires an internet connection — the cloud API is unreachable',
          code: 'CLOUD_UNREACHABLE',
        }, 503)
      }
      const resContentType = res.headers.get('Content-Type') || ''
      if (resContentType.includes('application/json')) {
        let data = null
        try { data = await res.json() } catch { /* non-JSON body */ }
        return c.json(data || { success: res.ok }, res.status)
      }
      // Binary passthrough (e.g. /download) — stream the bytes back untouched.
      const buf = Buffer.from(await res.arrayBuffer())
      return new Response(buf, {
        status: res.status,
        headers: {
          'Content-Type': resContentType || 'application/octet-stream',
          'Content-Length': String(buf.length),
        },
      })
    } catch (error) {
      console.error('[LocalAPI] App-versions proxy error:', error)
      return c.json({ success: false, error: 'App version request failed' }, 500)
    }
  }
  app.all('/api/app-versions', forwardAppVersions)
  app.all('/api/app-versions/*', forwardAppVersions)

  /**
   * Public App Settings rebuild — /api/app-installs cloud passthrough.
   * Device install registration/heartbeats and the admin update-pusher live
   * on the cloud only; the desktop reports its own installs through this
   * proxy and the admin panel (rendered inside the shell) manages pushes
   * through it. Same verbatim forwarding as /api/app-versions above.
   */
  app.all('/api/app-installs', forwardAppVersions)
  app.all('/api/app-installs/*', forwardAppVersions)

  // ─── STRICT LOGS (0.6.30) — /api/logs ingest for the LOCAL-FIRST world ────
  // The user's field report: "logs autoupload is not working". One root cause
  // lived here — LAN web/mobile clients (and kiosk webviews pointing at this
  // box) POST to the local-first base URL and used to get a bare 404, entered
  // the renderer's 15-minute stale-server cooldown and never uploaded again.
  // The local API now accepts the batches itself:
  //   1. appends them to <userData>/logs/client-logs/<platform>-<date>.ndjson
  //      (day-rotated, byte-capped — the offline-safe trail),
  //   2. queues the batch for CLOUD forwarding — flushed as soon as a session
  //      token exists, retried on every later ingest (cap 40 batches).
  const pendingCloudLogBatches = []
  const PENDING_LOG_BATCH_CAP = 40

  function localClientLogsDir() {
    try {
      // userData comes from the main process via the bootstrap context —
      // fall back to a sibling of the diag log dir when unavailable.
      const electron = require('electron')
      const ud = (electron && electron.app && typeof electron.app.getPath === 'function')
        ? electron.app.getPath('userData')
        : (global.__blastiUserData || require('os').homedir() + '/.blasti')
      const dir = require('path').join(ud, 'logs', 'client-logs')
      require('fs').mkdirSync(dir, { recursive: true })
      return dir
    } catch {
      try { return require('path').join(require('os').tmpdir(), 'blasti-client-logs') } catch { return '/tmp/blasti-client-logs' }
    }
  }

  const forwardPendingLogs = async () => {
    // 0.6.88 — DEVICE EVENT STREAM drain: events emitted by the local device
    // routes, the discovery scanner and main.js kiosk windows ride the same
    // cloud-forward pipeline as client batches (platform 'desktop', channel
    // 'device' — the cloud ingest mirrors them into the _devices stream).
    try {
      const deviceEvents = require('./lib/device-event').drainDeviceEvents()
      if (deviceEvents.length > 0) {
        pendingCloudLogBatches.push({
          platform: 'desktop',
          appVersion: global.__blastiAppVersion || undefined,
          entries: deviceEvents,
        })
      }
    } catch { /* the drain never breaks the forwarder */ }
    // 0.6.89 — QUEUE EVENT STREAM drain: LAN queue mutations (local routes,
    // kiosk board, outbox enqueues) and sync-engine replay/pull/conflict
    // events ride the SAME cloud-forward pipeline (platform 'desktop',
    // channel 'queue' — the cloud ingest mirrors them into the _queue stream
    // the Logs Manager "Queue" tab reads).
    try {
      const queueEvents = require('./lib/queue-event').drainQueueEvents()
      if (queueEvents.length > 0) {
        pendingCloudLogBatches.push({
          platform: 'desktop',
          appVersion: global.__blastiAppVersion || undefined,
          entries: queueEvents,
        })
      }
    } catch { /* the drain never breaks the forwarder */ }
    if (pendingCloudLogBatches.length === 0) return
    // 0.6.55 — ANONYMOUS FORWARD: the old gate (`!sessionToken → return`) kept
    // update-failure trails hostage on machines where NOBODY signed in. The
    // cloud vault now accepts tokenless batches (anon-<deviceId> folder), so
    // batches without a session go out WITHOUT the Authorization header —
    // same retry semantics, nothing dropped, nothing blocked on login.
    const batches = pendingCloudLogBatches.splice(0, pendingCloudLogBatches.length)
    for (const batch of batches) {
      try {
        const res = await fetch(cloudBaseUrl() + '/api/logs', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: JSON.stringify(batch),
          signal: AbortSignal.timeout(15000),
        })
        if (!res.ok && res.status !== 400) {
          // 4xx ≠ 400 → auth/server problems — put it back (cap applies).
          if (pendingCloudLogBatches.length < PENDING_LOG_BATCH_CAP) pendingCloudLogBatches.push(batch)
        }
      } catch {
        if (pendingCloudLogBatches.length < PENDING_LOG_BATCH_CAP) pendingCloudLogBatches.push(batch)
        return // cloud unreachable — keep the rest queued for the next call
      }
    }
  }

  app.post('/api/logs', async (c) => {
    try {
      const body = await c.req.json()
      const entries = Array.isArray(body && body.entries) ? body.entries.slice(0, 200) : []
      const platformRaw = String((body && body.platform) || 'web').replace(/[^a-z0-9_-]/gi, '').slice(0, 20) || 'web'
      if (entries.length === 0) return c.json({ success: true, accepted: 0 })
      const day = new Date().toISOString().slice(0, 10)
      const envelope = {
        ts: new Date().toISOString(),
        level: 'meta',
        tag: 'session',
        message: `batch via LOCAL API (${body && body.manual ? 'MANUAL' : 'auto'}) from ${platformRaw}`,
        data: { localForward: true, appVersion: body && body.appVersion, count: entries.length },
      }
      const lines = [JSON.stringify(envelope), ...entries.slice(0, 200).map((e) => {
        try {
          const t = typeof e === 'object' && e ? e : {}
          // 0.6.81 — preserve channel/data/trigger in the OFFLINE copy too:
          // transaction-funnel entries (channel 'transactions') and analyzer
          // metadata used to be stripped here, making the local trail lossy
          // while the cloud forward carried the full shape.
          const out = {
            ts: String(t.ts || new Date().toISOString()).slice(0, 40),
            level: String(t.level || 'info').slice(0, 10),
            tag: String(t.tag || 'app').slice(0, 60),
            message: String(t.message ?? '').slice(0, 8000),
          }
          if (t.channel) out.channel = String(t.channel).slice(0, 20)
          if (t.trigger) out.trigger = String(t.trigger).slice(0, 40)
          if (t.data !== undefined) {
            try {
              const json = JSON.stringify(t.data)
              if (json && json.length <= 8000) out.data = t.data
              else out.data = { truncated: json.slice(0, 8000) + '…' }
            } catch { /* skip unserializable data */ }
          }
          return JSON.stringify(out)
        } catch { return null }
      }).filter(Boolean)]
      try {
        const fsMod = require('fs')
        const pathMod = require('path')
        const file = pathMod.join(localClientLogsDir(), `${platformRaw}-${day}.ndjson`)
        fsMod.appendFileSync(file, lines.join('\n') + '\n', 'utf8')
        // Soft cap: 8 MB per platform stream — trim oldest half when over.
        try {
          const st = fsMod.statSync(file)
          if (st.size > 8 * 1024 * 1024) {
            const raw = fsMod.readFileSync(file, 'utf8').split('\n')
            fsMod.writeFileSync(file, raw.slice(Math.floor(raw.length / 2)).join('\n'), 'utf8')
          }
        } catch { /* cap is best-effort */ }
      } catch (err) {
        console.warn('[LocalAPI] client-log write failed:', err && err.message)
      }
      // Cloud forward — session-gated identities when a session exists;
      // 0.6.55: tokenless batches forward ANONYMOUSLY (see forwardPendingLogs).
      if (entries.length > 0 && pendingCloudLogBatches.length < PENDING_LOG_BATCH_CAP) {
        // Stamp the desktop install identity so anonymous batches land in the
        // per-device anon-<deviceId> folder even from old web builds that do
        // not send a deviceId themselves.
        try {
          if (body && typeof body === 'object' && !body.deviceId) {
            const identity = require('path').join(
              (global.__blastiUserData) || require('os').homedir() + '/.blasti',
              'app-device-identity.json',
            )
            // The identity file lives under the REAL userData dir — prefer it.
            let identityPath = identity
            try {
              const electron = require('electron')
              if (electron && electron.app && typeof electron.app.getPath === 'function') {
                identityPath = require('path').join(electron.app.getPath('userData'), 'app-device-identity.json')
              }
            } catch { /* bootstrap context without electron — keep the fallback */ }
            const parsedIdentity = JSON.parse(require('fs').readFileSync(identityPath, 'utf8'))
            const installId = parsedIdentity && (parsedIdentity.installId || parsedIdentity.deviceId || parsedIdentity.id)
            if (typeof installId === 'string' && installId) body.deviceId = String(installId).slice(0, 64)
          }
        } catch { /* identity unavailable — anonymous shared folder is fine */ }
        pendingCloudLogBatches.push(body)
      }
      void forwardPendingLogs()
      return c.json({ success: true, accepted: entries.length, stored: 'local', queued: pendingCloudLogBatches.length })
    } catch (error) {
      console.error('[LocalAPI] logs ingest error:', error)
      return c.json({ success: false, error: 'Log ingest failed' }, 500)
    }
  })

  /** Manual "upload logs now" from a LAN client also flushes the forward queue. */
  app.post('/api/logs/flush', async (c) => {
    try { await forwardPendingLogs(); return c.json({ success: true, queued: pendingCloudLogBatches.length }) }
    catch { return c.json({ success: false, error: 'flush failed' }, 503) }
  })
  // Back-compat alias — some web builds POST the manual flush to /flush only.
  app.post('/api/logs/flush/*', (c) => c.req.path.endsWith('/flush') ? c.json({ success: true }) : c.next())

  // 0.6.88 — periodic forward tick: device events (scan/pair/connect/kiosk)
  // flush within 30 s of emission even when no client ingest traffic flows.
  // Unref'd so it never keeps the process alive on shutdown.
  const deviceEventForwardTimer = setInterval(() => { void forwardPendingLogs() }, 30_000)
  try { if (deviceEventForwardTimer && typeof deviceEventForwardTimer.unref === 'function') deviceEventForwardTimer.unref() } catch { /* timers without unref are fine */ }

  /**
   * Round 15 — /api/agencies cloud proxy. Agency CREATION is a cloud-native
   * operation (customCode uniqueness, the owner relation, the web/mobile
   * catalogue), but the create-agency form posts to the local-first base
   * URL and the local API had NO /api/agencies route — every attempt 404'd
   * with the self-identifying "Not found" body. POST forwards to the cloud
   * with the session token, then kicks a sync round so the new agency (and
   * its services) land in the local DB immediately; GET forwards admin
   * listings. Authorization stays cloud-enforced.
   *
   * Task 51: the create/UPDATE payloads carry the map/location fields
   * (latitude, longitude, postalCode, locationVerified, locationSource —
   * see spec docs/chatgpt-doc1-map-location-spec.md §2/§27). They ride
   * through this proxy VERBATIM: the cloud validates the ranges/pair
   * (400 on violation) and stamps locationUpdatedAt, then the ordinary v2
   * sync brings the row (all 8 location columns) down to the local DB —
   * no second mechanism (spec §41).
   */
  const forwardAgencies = async (c) => {
    try {
      const reqUrl = new URL(c.req.url)
      // Strip the web-gateway routing hint — meaningless to the cloud.
      reqUrl.searchParams.delete('XTransformPort')
      const method = c.req.method
      let bodyBuffer = null
      if (method !== 'GET' && method !== 'HEAD') {
        try { bodyBuffer = Buffer.from(await c.req.arrayBuffer()) } catch { bodyBuffer = null }
      }
      // ── PRODUCTION FIX (desktop create-agency 400 INVALID_CATEGORY) ──────
      // Custom agency categories are created LOCALLY (POST /api/agency-
      // categories writes locally + queues an outbox replay to the cloud).
      // The agency-create POST is forwarded VERBATIM to the cloud, whose
      // dictionary may NOT contain the locally-created slug yet (replay
      // pending, offline, or the cloud DB re-seeded) → 400 INVALID_CATEGORY
      // from the cloud, surfaced as "[LAN 400] POST /api/agencies".
      // FIX: when the body carries a NON-BUILT-IN category slug that exists
      // in the LOCAL dictionary, inject `newCategoryName` (the local row's
      // name). The cloud's createPendingCategory is idempotent by name —
      // it REUSES the cloud category when the replay already landed and
      // CREATES it when not, so the forward always succeeds.
      if (
        bodyBuffer &&
        (method === 'POST' || method === 'PUT' || method === 'PATCH') &&
        (reqUrl.pathname === '/api/agencies')
      ) {
        try {
          const bodyObj = JSON.parse(bodyBuffer.toString('utf-8'))
          const BUILTIN_CATEGORY_SLUGS = ['DOCTOR', 'CLINIC', 'LAW_FIRM', 'BARBER']
          const catSlug = typeof bodyObj.category === 'string' ? bodyObj.category.trim() : ''
          if (catSlug && !BUILTIN_CATEGORY_SLUGS.includes(catSlug.toUpperCase()) && !bodyObj.newCategoryName) {
            let localCat = null
            try {
              localCat = await (db || localDb).agencyCategory.findFirst({
                where: { slug: catSlug },
                select: { slug: true, name: true, nameAr: true, nameFr: true },
              })
            } catch { /* local dictionary unavailable — forward as-is */ }
            if (localCat) {
              // Prefer the EN/FR base name (createPendingCategory normalizes
              // and dedups case-insensitively; Arabic names normalize to the
              // same key on the cloud too, so any stored name works).
              const localName = localCat.name || localCat.nameFr || localCat.nameAr || ''
              if (localName) {
                bodyObj.newCategoryName = String(localName).slice(0, 60)
                if (!bodyObj.category) bodyObj.category = catSlug
                bodyBuffer = Buffer.from(JSON.stringify(bodyObj), 'utf-8')
                console.log(`[LocalAPI] Agencies proxy: local-only custom category "${catSlug}" → injected newCategoryName "${localName}" so the cloud dictionary can adopt/create it`)
              }
            }
          }
        } catch (catFixErr) {
          console.warn('[LocalAPI] Agencies proxy: category pre-flight skipped:', catFixErr?.message || catFixErr)
        }
      }
      let res
      try {
        // 0.6.67 — transient-failure retry (the agency create is a rare,
        // user-initiated write; a cold first connection used to burn the
        // whole budget and surface "فشل إنشاء المؤسسة" until the 2nd try).
        res = await cloudFetchWithRetry(reqUrl.pathname + (reqUrl.search || ''), {
          method,
          headers: {
            'Content-Type': 'application/json',
            ...(bodyBuffer ? { 'Content-Length': String(bodyBuffer.length) } : {}),
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: bodyBuffer,
        }, { timeoutMs: 15000, attempts: 2 })
      } catch (err) {
        console.warn('[LocalAPI] Agencies proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'Creating an agency requires an internet connection — the cloud API is unreachable',
          code: 'CLOUD_UNREACHABLE',
        }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON */ }
      if (res.ok && (method === 'POST' || method === 'PUT' || method === 'PATCH') && data && data.success) {
        // Round 16 — agency CREATED: adopt it into the local session at once.
        // The cloud 201 now carries an upgraded token whose JWT embeds the new
        // agencyId; the renderer adopts it (setSessionToken → IPC setAuth),
        // but the local session must not stay agency-less until then — every
        // /api/agency/* read would 403 and the db-status readiness gate would
        // keep reporting NOT_INITIALIZED.
        if (method === 'POST' && data.agency && data.agency.id && sessionUser) {
          sessionUser.agencyId = data.agency.id
          console.log('[LocalAPI] Session agencyId updated after agency create:', data.agency.id)
          emitEvent('auth:login', { user: sessionUser })
        }
        // Kick a sync round so the created/updated agency appears locally at once.
        try { if (fileSync) fileSync.schedule('agency-created') } catch { /* non-fatal */ }
        try {
          // Lazy require — sync-service lazily requires ./index (circular dep).
          const syncService = require('./sync-service')
          if (syncService && syncService.triggerSyncNow) syncService.triggerSyncNow()
        } catch { /* non-fatal */ }
      }
      return c.json(data || { success: res.ok }, res.ok ? (res.status === 201 ? 201 : 200) : (res.status || 500))
    } catch (error) {
      console.error('[LocalAPI] Agencies proxy error:', error)
      return c.json({ success: false, error: 'Agency request failed' }, 500)
    }
  }
  app.post('/api/agencies', forwardAgencies)
  app.get('/api/agencies', forwardAgencies)
  // Round 17 — sub-path GETs forward too: the create-agency wizard live-checks
  // the chosen code via GET /api/agencies/check-code?code=XXX before submit.
  app.get('/api/agencies/*', forwardAgencies)
  app.put('/api/agencies/*', forwardAgencies)
  app.patch('/api/agencies/*', forwardAgencies)

  /**
   * Task 31-C (BUG 12) — password routes are cloud-native. Reset tokens live
   * in the cloud's in-memory store and mail/SMS sending happens cloud-side,
   * while User.passwordHash is never synced to the device — so the desktop
   * has nothing local to implement these with, and every password call used
   * to hit app.notFound with a bare "Not found". Three thin proxies now
   * forward the body verbatim and pass the cloud status+body through.
   */
  const forwardPasswordRoute = (cloudPath, opts = {}) => async (c) => {
    try {
      let bodyBuffer = null
      try { bodyBuffer = Buffer.from(await c.req.arrayBuffer()) } catch { bodyBuffer = null }
      let res
      try {
        // 0.6.67 — transient-failure retry (same rationale as the register proxy).
        res = await cloudFetchWithRetry(cloudPath, {
          method: c.req.method,
          headers: {
            'Content-Type': 'application/json',
            ...(bodyBuffer ? { 'Content-Length': String(bodyBuffer.length) } : {}),
            // forgot/reset are public (the user may have lost the session);
            // change-password carries the session the local middleware validated.
            ...(opts.withAuth && sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: bodyBuffer,
        }, { timeoutMs: 15000, attempts: 2 })
      } catch (err) {
        console.warn(`[LocalAPI] ${cloudPath} proxy: cloud unreachable:`, err?.message || err)
        return c.json({
          success: false,
          error: opts.unreachableMessage ||
            'Password reset requires an internet connection — the cloud API is unreachable',
          code: 'CLOUD_UNREACHABLE',
        }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON body */ }
      // GOTCHA: after a cloud-side password CHANGE, the local
      // LocalDeviceCredential verifier still matches the OLD password —
      // revoke it so offline unlock cannot keep authenticating the stale
      // secret. The next login re-derives and stores a fresh credential.
      if (res.ok && opts.revokeDeviceCredential && sessionUser && sessionUser.id && db && db.localDeviceCredential) {
        try {
          const removed = await db.localDeviceCredential.deleteMany({ where: { userId: sessionUser.id } })
          if (removed && removed.count) {
            console.log(`[LocalAPI] Revoked ${removed.count} local device credential(s) after password change — re-login required for offline unlock`)
          }
        } catch (credErr) {
          console.warn('[LocalAPI] Could not revoke local device credential after password change:', credErr?.message || credErr)
        }
      }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error(`[LocalAPI] ${cloudPath} proxy error:`, error)
      return c.json({ success: false, error: 'Password request failed' }, 500)
    }
  }
  // POST /api/auth/forgot-password — public: request a reset token (cloud
  // auth.ts, always answers the same message to prevent enumeration).
  app.post('/api/auth/forgot-password', forwardPasswordRoute('/api/auth/forgot-password'))
  // POST /api/auth/reset-password — public: redeem token + set new password.
  app.post('/api/auth/reset-password', forwardPasswordRoute('/api/auth/reset-password'))
  // PATCH /api/user/change-password — authenticated: swap current→new password.
  app.patch('/api/user/change-password', forwardPasswordRoute('/api/user/change-password', {
    withAuth: true,
    revokeDeviceCredential: true,
  }))

  /**
   * Round 16 — /api/auth/refresh-session proxy. Asks the cloud to re-issue
   * the session token from the DATABASE's current state (role + agency
   * ownership). This upgrades a stale snapshot token — the exact situation
   * of an AGENCY_OWNER whose token predates their agency (agencyId: '') —
   * and imports the fresh token + user into THIS local session so the sync
   * engine and every local agency endpoint see the agency immediately.
   * No local body needed; the CURRENT stored cloud token is forwarded.
   */
  app.post('/api/auth/refresh-session', async (c) => {
    try {
      if (!sessionToken) {
        return c.json({ success: false, error: 'No active session' }, 401)
      }
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/auth/refresh-session', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': 2,
            Authorization: 'Bearer ' + sessionToken,
          },
          body: '{}',
          signal: AbortSignal.timeout(15000),
        })
      } catch (err) {
        console.warn('[LocalAPI] Refresh-session proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Refreshing the session requires an internet connection', code: 'CLOUD_UNREACHABLE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON */ }
      if (res.ok && data && data.success && data.token && data.user) {
        // Adopt the refreshed session locally (same contract as import-session).
        // Task 41 — assignSession (NOT a raw overwrite): the outgoing token
        // stays valid for the grace window so a renderer presenting it does
        // not get 401s between the refresh and its own token catch-up.
        assignSession(data.token, {
          id: data.user.id,
          username: data.user.username || data.user.email || 'imported',
          fullName: data.user.fullName || data.user.name || '',
          role: data.user.role || 'CUSTOMER',
          language: data.user.language || 'ar',
          avatarUrl: await localizeFileUrl(data.user.avatarUrl || null),
          agencyId: data.user.agencyId || null,
        }, 'refresh-session')
        // Task 33-C: a successful refresh is FRESH PROOF of authorization —
        // the reachable cloud just re-issued this session from its CURRENT
        // DB state. Record it (and lift a lock if one existed).
        try {
          await markAuthorizationAuthorized()
        } catch (authzErr) {
          console.warn('[LocalAPI] Could not record fresh authorization after refresh:', authzErr?.message || authzErr)
        }
        console.log('[LocalAPI] Session refreshed from cloud:', sessionUser.username, 'agency:', sessionUser.agencyId || 'none')
        emitEvent('auth:login', { user: sessionUser })
        if (fileSync) fileSync.schedule('refresh-session')
      }
      return c.json(data || { success: res.ok }, res.ok ? 200 : (res.status || 500))
    } catch (error) {
      console.error('[LocalAPI] Refresh-session proxy error:', error)
      return c.json({ success: false, error: 'Session refresh failed' }, 500)
    }
  })

  // ─── 0.6.20 audit fix — POST /api/auth/refresh (session-keeper contract) ──
  // The web frontend's session-keeper (mounted globally in page.tsx) posts
  // /api/auth/refresh { rememberMe: true } on an interval and expects
  // { success, token, user } — the CLOUD auth route shape. The desktop only
  // proxied /api/auth/refresh-session (a different route/shape), so every
  // keeper tick 404'd locally. Mirrors refresh-session's proxy+adopt flow:
  // cloud re-issues the token → adoptSession locally (grace window) → return
  // the cloud JSON unchanged to the renderer.
  app.post('/api/auth/refresh', async (c) => {
    try {
      if (!sessionToken) {
        return c.json({ success: false, error: 'No active session' }, 401)
      }
      let body = {}
      try { body = await c.req.json() } catch { /* absent body fine — cloud defaults apply */ }
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/auth/refresh', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + sessionToken,
          },
          body: JSON.stringify(body && typeof body === 'object' ? body : {}),
          signal: AbortSignal.timeout(15000),
        })
      } catch (err) {
        console.warn('[LocalAPI] Refresh proxy: cloud unreachable:', err?.message || err)
        // 503 (not 401): session-keeper ignores network failures and retries
        // on the next tick — only a 401 must destroy the remembered session.
        return c.json({ success: false, error: 'Refreshing the session requires an internet connection', code: 'CLOUD_UNREACHABLE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON */ }
      if (res.ok && data && data.success && data.token && data.user) {
        assignSession(data.token, {
          id: data.user.id,
          username: data.user.username || data.user.email || 'imported',
          fullName: data.user.fullName || data.user.name || '',
          role: data.user.role || 'CUSTOMER',
          language: data.user.language || 'ar',
          avatarUrl: await localizeFileUrl(data.user.avatarUrl || null),
          agencyId: data.user.agencyId || null,
        }, 'refresh')
        try { await markAuthorizationAuthorized() } catch { /* non-fatal */ }
        console.log('[LocalAPI] Session refreshed (keeper contract):', sessionUser.username)
        emitEvent('auth:login', { user: sessionUser })
      }
      return c.json(data || { success: res.ok }, res.ok ? 200 : (res.status || 500))
    } catch (error) {
      console.error('[LocalAPI] Refresh proxy error:', error)
      return c.json({ success: false, error: 'Session refresh failed' }, 500)
    }
  })

  /**
   * Username availability check for the register form — cloud-first (global
   * uniqueness is a cloud property), with a LOCAL fallback so the form still
   * behaves sensibly when the cloud is briefly unreachable. Same response
   * contract as the cloud route: { available: boolean }.
   */
  app.get('/api/auth/check-username', async (c) => {
    const username = (c.req.query('username') || '').trim()
    const validShape = username.length >= 3 && username.length <= 30 && /^[a-zA-Z0-9_]+$/.test(username)
    if (!validShape) {
      // Short names never block typing (same as the cloud route); invalid
      // shapes are reported unavailable.
      return c.json({ available: username.length >= 3 })
    }
    try {
      // 0.6.68 — retry the cloud hop (2×5s): this check fires right after the
      // register form mounts, i.e. on the coldest connection of the session.
      // The local fallback below still covers a genuinely dead cloud.
      const res = await cloudFetchWithRetry('/api/auth/check-username?username=' + encodeURIComponent(username), {}, { timeoutMs: 5000, attempts: 2, delayMs: 800 })
      const data = await res.json().catch(() => null)
      if (data && typeof data.available === 'boolean') {
        return c.json({ available: data.available })
      }
    } catch { /* fall through to the local check */ }
    try {
      if (db) {
        const existing = await db.user.findUnique({ where: { username }, select: { id: true } }).catch(() => null)
        return c.json({ available: !existing })
      }
    } catch { /* ignore */ }
    // Never block registration on an unavailable check.
    return c.json({ available: true })
  })

  app.get('/api/auth/session', async (c) => {
    if (!sessionUser) {
      return c.json({ success: false, error: 'No active session' }, 401)
    }
    // "Keep signed in on this device" preference (Task 14). Default TRUE —
    // matches the historic auto-restore behavior — and only an explicit
    // 'false' in _sync_meta disables it.
    let keepSignedIn = true
    try { keepSignedIn = (await getLocalMeta('keep_signed_in')) !== 'false' } catch { keepSignedIn = true }
    // Return in NextAuth-compatible format (same as cloud API)
    return c.json({
      user: {
        id: sessionUser.id,
        username: sessionUser.username,
        fullName: sessionUser.fullName,
        role: sessionUser.role,
        language: sessionUser.language,
        avatarUrl: sessionUser.avatarUrl,
        agencyId: sessionUser.agencyId,
      },
      expires: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
      keepSignedIn,
    })
  })

  app.post('/api/auth/logout', (c) => {
    const previousUser = sessionUser
    sessionToken = null
    sessionUser = null
    // Task 41 — a logout invalidates the WHOLE session chain (no grace).
    previousSessionToken = null
    previousSessionTokenAt = 0
    emitEvent('auth:logout', { previousUser })
    return c.json({ success: true, data: { message: 'Logged out' } })
  })

  /**
   * POST /api/auth/adopt-session — Task 41 token catch-up (rotation grace).
   * ────────────────────────────────────────────────────────────────────────
   * WHY: the cloud re-issues the token whenever import-session /
   * refresh-session validate it, so the MAIN process can hold a NEWER token
   * than the renderer's localStorage. Instead of the renderer blindly
   * re-importing its STALE token over the fresh one (the tug-of-war that
   * produced the intermittent "data loading failed" dashboard error), the
   * renderer presents ITS token here and, when it matches the current OR the
   * rotation-grace predecessor of the SAME session, receives the CURRENT
   * token + user back — converging both sides on the newest credential.
   *
   * SECURITY: loopback-only server; the presented credential must be the
   * current token or its immediate predecessor (timing-safe compared) —
   * i.e. proof of possession of the same session chain. A foreign token is
   * answered 401 exactly like any other authenticated route.
   */
  app.post('/api/auth/adopt-session', async (c) => {
    try {
      const presented =
        c.req.header('Authorization')?.replace('Bearer ', '') ||
        c.req.header('X-Local-Token') ||
        null
      if (!presented || !sessionToken || !sessionUser) {
        return c.json({ success: false, error: 'No active session to adopt' }, 401)
      }

      let isCurrent = false
      try {
        const a = Buffer.from(sessionToken, 'utf-8')
        const b = Buffer.from(presented, 'utf-8')
        isCurrent = a.length === b.length && timingSafeEqual(a, b)
      } catch { isCurrent = false }

      const isPrev = matchesPreviousSessionToken(presented)
      if (!isCurrent && !isPrev) {
        console.warn('[LocalAPI] adopt-session rejected — presented=' + tokenFingerprint(presented) +
          ' current=' + tokenFingerprint(sessionToken) +
          ' previous=' + (previousSessionTokenValid() ? tokenFingerprint(previousSessionToken) : '(none/expired)'))
        return c.json({ success: false, error: 'Invalid session token' }, 401)
      }

      if (!isCurrent) {
        console.log('[LocalAPI] adopt-session: stale renderer token ' + tokenFingerprint(presented) +
          ' matched the rotation-grace predecessor — returning the CURRENT token ' + tokenFingerprint(sessionToken))
      }

      return c.json({
        success: true,
        token: sessionToken,
        user: sessionUser,
        adopted: !isCurrent,
        graceRemainingMs: isCurrent ? 0 : Math.max(0, SESSION_TOKEN_GRACE_MS - (Date.now() - previousSessionTokenAt)),
      })
    } catch (error) {
      console.error('[LocalAPI] adopt-session error:', error)
      return c.json({ success: false, error: 'Adopt failed' }, 500)
    }
  })

  /**
   * Import a cloud session into the local API.
   * Called by the renderer after cloud login to create a local session
   * that uses the same token, so LAN failover works seamlessly.
   *
   * This is critical for offline mode:
   * 1. User logs in via cloud API (gets cloud JWT + user data)
   * 2. Renderer calls this endpoint with the cloud token + user
   * 3. Local API creates a session with the SAME token
   * 4. When cloud goes down, LAN failover sends the same Bearer token
   * 5. Local API validates it → request succeeds
   *
   * Body: { token: string, user: { id, username, fullName, role, agencyId, language, avatarUrl } }
   */
  app.post('/api/auth/import-session', async (c) => {
    try {
      const body = c.req.json ? c.req.json.bind(c.req) : async () => ({})

      // Hono may have already parsed the body; handle both cases
      let data
      try {
        data = typeof body === 'function' ? await body() : body
      } catch {
        data = {}
      }

      const { token, user } = data

      if (!token || !user || !user.id) {
        return c.json({ success: false, error: 'Token and user required' }, 400)
      }

      // ── SECURITY (0.6.126 audit T1-7): import-session takeover fix ──────
      // This route used to accept ANY body { token, user } from ANY LAN host
      // with no auth: a non-JWT token skipped cloud validation entirely and
      // a JWT-shaped token was accepted offline — the caller then held a
      // local session with attacker-chosen role/agencyId. Now:
      //   • non-loopback callers MUST present a real cloud session JWT;
      //   • when the cloud is unreachable, the JWT signature is verified
      //     LOCALLY (HS256 + NEXTAUTH_SECRET, timing-safe) before any
      //     offline import;
      //   • user claims for non-loopback callers are derived from the
      //     verified JWT payload, never from the request body.
      // Loopback callers (the Electron renderer itself) keep today's
      // offline-first behavior.
      const incomingReq = (c.env && c.env.incoming) || null
      const remoteAddr = incomingReq && incomingReq.socket ? String(incomingReq.socket.remoteAddress || '') : ''
      const isLoopbackRequest = /^(127\.0\.0\.1$|::1$|::ffff:127\.0\.0\.1$)/.test(remoteAddr)
      const looksLikeCloudJwtT1 = typeof token === 'string' &&
        token.split('.').length === 3 && token.indexOf('eyJ') === 0

      const verifyHs256JwtLocally = (jwt) => {
        try {
          const secret = process.env.NEXTAUTH_SECRET
          if (!secret) return null
          const parts = String(jwt).split('.')
          if (parts.length !== 3) return null
          const b64 = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
          const expected = createHmac('sha256', secret).update(parts[0] + '.' + parts[1]).digest()
          const sig = b64(parts[2])
          if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null
          const payload = JSON.parse(b64(parts[1]).toString('utf8'))
          if (!payload || typeof payload !== 'object' || !payload.id) return null
          if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) return null
          return payload
        } catch { return null }
      }

      if (!isLoopbackRequest && !looksLikeCloudJwtT1) {
        console.warn(`[LocalAPI] import-session REFUSED — non-loopback caller (${remoteAddr}) presented a non-JWT token`)
        return c.json({ success: false, error: 'import-session refused — non-loopback callers must present a cloud session token' }, 403)
      }

      // ── Task 33-C: workspace-LOCK gate (closes the re-import hole) ──────
      // A locked workspace must never be resurrected by re-importing the
      // stale token (the loading-screen fallback and a renderer rehydration
      // both land here). Only a fresh cloud login can clear the lock.
      try {
        const currentAuthz = await getAuthorizationStatus()
        if (currentAuthz === 'REVOKED') {
          console.warn('[LocalAPI] import-session rejected — workspace authorization is REVOKED')
          return c.json({
            success: false,
            error: 'Authorization revoked — please sign in again',
            code: 'AUTHORIZATION_REVOKED',
          }, 403)
        }
      } catch { /* meta read failure must never wedge the import */ }

      // ── Task 33-C: cloud VALIDATION of the presented token (offline-first) ──
      // When the cloud is REACHABLE, the presented token must be accepted by
      // /api/auth/refresh-session — a ghost token (cloud DB reset / deleted
      // account / revoked device) is rejected and the workspace LOCKS. When
      // the cloud is unreachable the import is accepted as before (offline
      // first — never block on unavailability). Validation is capped at ~5s
      // per hop so reloads stay snappy.
      let adopted = null
      let offlineVerifiedPayload = null
      try {
        // Task 67: a LOCAL-ONLY token (offline device unlock / legacy unlock)
        // is raw hex — the cloud can NEVER recognize it. Validating it used to
        // produce a meaningless 401 that LOCKED the whole workspace ("session
        // rejected by cloud") even though the account was perfectly fine.
        // Import offline instead; cloud sync resumes after the next real
        // online password login (the login route now prefers the cloud when
        // reachable, so this path is rare and deliberate).
        const looksLikeCloudJwt = typeof token === 'string' &&
          token.split('.').length === 3 && token.indexOf('eyJ') === 0
        let cloudReachable = false
        if (looksLikeCloudJwt) {
          try {
            const healthRes = await fetch(cloudBaseUrl() + '/api/health', { signal: AbortSignal.timeout(5000) })
            cloudReachable = healthRes.ok
          } catch { cloudReachable = false }
        } else {
          console.log('[LocalAPI] Local-only token (offline unlock) — importing without cloud validation (cloud sync resumes after the next online password login)')
        }

        if (!cloudReachable) {
          if (isLoopbackRequest) {
            console.log('[LocalAPI] Cloud unreachable — importing session offline (loopback renderer, offline-first)')
          } else {
            // SECURITY (T1-7): a non-loopback offline import MUST present a
            // cryptographically verifiable cloud JWT — signature + expiry
            // checked against NEXTAUTH_SECRET right here. Previously any
            // LAN host could inject an arbitrary session while the cloud
            // was unreachable ("offline-first") with attacker-chosen claims.
            offlineVerifiedPayload = verifyHs256JwtLocally(token)
            if (!offlineVerifiedPayload) {
              console.warn(`[LocalAPI] import-session REFUSED — cloud unreachable and the token could not be verified locally (caller ${remoteAddr})`)
              return c.json({ success: false, error: 'Cloud unreachable — session token could not be verified' }, 403)
            }
            console.log('[LocalAPI] Cloud unreachable — importing session offline from a LOCALLY-VERIFIED cloud JWT (non-loopback caller)')
          }
        } else {
          let vStatus = 0
          let vData = null
          let vNetwork = false
          try {
            const vRes = await fetch(cloudBaseUrl() + '/api/auth/refresh-session', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + token,
              },
              body: '{}',
              signal: AbortSignal.timeout(5000),
            })
            vStatus = vRes.status
            try { vData = await vRes.json() } catch { /* non-JSON */ }
          } catch { vNetwork = true }

          if (vNetwork) {
            // Cloud flapped between the health check and the validation —
            // treat as unavailable (offline-first accept, status unchanged).
            console.log('[LocalAPI] Cloud unreachable — importing session offline (offline-first)')
          } else if (vStatus === 200 && vData && vData.success && vData.token && vData.user) {
            // Prefer the REFRESHED token+user: the response carries the
            // session re-issued from the cloud DB's CURRENT state (current
            // agencyId, current role) — not the possibly stale snapshot.
            adopted = { token: vData.token, user: vData.user }
          } else if (vStatus === 401 || vStatus === 403) {
            const bodyMsg = (vData && (vData.error || vData.message)) || ''
            const reason = String(bodyMsg).indexOf('Account not found') !== -1 ? 'account-not-found' : 'token-rejected'
            console.warn(`[LocalAPI] Session rejected by cloud (HTTP ${vStatus}) — this account is no longer authorized (${reason})`)
            await revokeLocalAuthorization(reason)
            return c.json({
              success: false,
              error: 'Session rejected by cloud — this account is no longer authorized',
              code: 'AUTHORIZATION_REVOKED',
            }, 401)
          } else {
            // Any other answer (5xx, malformed) — not an explicit auth
            // verdict; keep today's offline-first behavior.
            console.log(`[LocalAPI] Cloud session validation inconclusive (HTTP ${vStatus}) — importing session offline (offline-first)`)
          }
        }
      } catch (validationErr) {
        // Validation is a hardening layer, never a availability requirement.
        console.warn('[LocalAPI] import-session cloud validation skipped:', validationErr?.message || validationErr)
      }

      const finalToken = adopted ? adopted.token : token
      // SECURITY (T1-7): for a non-loopback offline import the user identity
      // is derived from the VERIFIED JWT payload — body claims are ignored.
      const finalUser = adopted
        ? adopted.user
        : (offlineVerifiedPayload
          ? {
              id: offlineVerifiedPayload.id,
              username: offlineVerifiedPayload.username || offlineVerifiedPayload.fullName || 'imported',
              fullName: offlineVerifiedPayload.fullName || '',
              role: offlineVerifiedPayload.role || 'CUSTOMER',
              language: offlineVerifiedPayload.language || 'ar',
              avatarUrl: offlineVerifiedPayload.avatarUrl || null,
              agencyId: offlineVerifiedPayload.agencyId || null,
            }
          : user)

      // Set session with the CLOUD token (so LAN failover works with the same token)
      // Task 41 — assignSession records the rotation (stale renderer token
      // stays valid via grace + POST /api/auth/adopt-session catch-up).
      assignSession(finalToken, {
        id: finalUser.id,
        username: finalUser.username || finalUser.email || 'imported',
        fullName: finalUser.fullName || finalUser.name || '',
        role: finalUser.role || 'CUSTOMER',
        language: finalUser.language || 'ar',
        avatarUrl: await localizeFileUrl(finalUser.avatarUrl || null),
        agencyId: finalUser.agencyId || null,
      }, adopted ? 'import-session:adopted' : 'import-session:offline')
      // R-21F: a FIRST-import adoption replaces a null session, so assignSession's
      // rotation bookkeeping never runs — the presented token would be forgotten.
      // Record it as the grace predecessor so same-session consumers (LAN join,
      // stale renderers) keep working across the cloud's token re-issue.
      if (adopted && finalToken !== token) {
        previousSessionToken = token
        previousSessionTokenAt = Date.now()
      }
      // Task 40: offline import of a payload snapshot whose agencyId is null
      // (stale renderer user, wizard-created owner) — hydrate from LOCAL
      // ownership so boot-restore lands with a usable agencyId every time.
      await hydrateSessionAgencyId(sessionUser)

      if (adopted) {
        // The cloud just proved this session valid against its CURRENT DB —
        // record AUTHORIZED (and lift a stale lock if one existed).
        try {
          await markAuthorizationAuthorized()
        } catch { /* non-fatal */ }
      }

      console.log('[LocalAPI] Session imported from cloud:', sessionUser.username, 'role:', sessionUser.role, adopted ? '(cloud-validated, refreshed token adopted)' : '')
      emitEvent('auth:login', { user: sessionUser })
      if (fileSync) fileSync.schedule('import-session')

      return c.json({
        success: true,
        user: sessionUser,
        token: sessionToken,
        cloudValidated: !!adopted || undefined,
      })
    } catch (error) {
      console.error('[LocalAPI] Import session error:', error)
      return c.json({ success: false, error: 'Import failed' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // PUBLIC FAQ (Task 2-d) — cloud parity with apps/api/src/routes/faqs.ts
  // L8-69 (mounted at /api/faq + /api/faqs). Public — no auth, same as the
  // cloud. The local FAQ table is populated by the sync engine (isSynced:
  // true in lib/sync-registry.json, syncOrder 19); an empty table simply
  // renders as an empty list.
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/faq — non-localized variant (cloud faqs.ts GET '/' L8-30):
  // full active rows ordered by (order asc, createdAt desc).
  app.get('/api/faq', async (c) => {
    try {
      if (!db) return c.json({ success: false, error: 'Database not initialized' }, 503)
      // The generated client exposes the FAQ model as `fAQ`; `faq` is a
      // defensive fallback for alternate client generations.
      const faqModel = db.fAQ || db.faq
      if (!faqModel) return c.json({ success: true, faqs: [] })
      const faqs = await faqModel.findMany({
        where: { isActive: true },
        orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
      })
      return c.json({ success: true, faqs })
    } catch (error) {
      console.error('[LocalAPI] /api/faq error:', error)
      return c.json({ success: false, error: 'Failed to load FAQs' }, 500)
    }
  })

  // GET /api/faqs — localized variant (cloud faqs.ts GET '/faqs' L33-69):
  // ?category filters; ?lang (ar|fr|en, default 'en') picks the localized
  // question/answer with fallback to the base field — trimmed row shape
  // { id, question, answer, category, order } mapped exactly as the cloud.
  app.get('/api/faqs', async (c) => {
    try {
      if (!db) return c.json({ success: false, error: 'Database not initialized' }, 503)
      const faqModel = db.fAQ || db.faq
      if (!faqModel) return c.json({ success: true, faqs: [] })
      const category = c.req.query('category')
      const lang = c.req.query('lang') || 'en'

      const where = { isActive: true }
      if (category) where.category = category

      const rows = await faqModel.findMany({
        where,
        orderBy: { order: 'asc' },
      })

      const faqs = rows.map((faq) => ({
        id: faq.id,
        question: lang === 'ar' && faq.questionAr ? faq.questionAr : lang === 'fr' && faq.questionFr ? faq.questionFr : faq.question,
        answer: lang === 'ar' && faq.answerAr ? faq.answerAr : lang === 'fr' && faq.answerFr ? faq.answerFr : faq.answer,
        category: faq.category,
        order: faq.order,
      }))

      return c.json({ success: true, faqs })
    } catch (error) {
      console.error('[LocalAPI] /api/faqs error:', error)
      return c.json({ success: false, error: 'Failed to load FAQs' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // ALL ROUTES BELOW REQUIRE AUTH
  // ═══════════════════════════════════════════════════════════════════════

  const authMiddleware = requireAuth()

  // ═════════════════════════════════════════════════════════════════
  // LOCAL DEVICE CREDENTIAL (desktop unlock — Task 14)
  // ═════════════════════════════════════════════════════════════════

  /**
   * Store/refresh the CURRENT session user's local unlock credential for
   * THIS device. Callable any time while the session is valid — after a
   * cloud login (the local login proxy already does this automatically) or
   * explicitly from the Electron main process/renderer.
   *
   * Body: { password?: string, verifier?: string, salt?: string, keepSignedIn?: boolean }
   *  - password  → server derives the scrypt verifier (request never leaves 127.0.0.1)
   *  - verifier+salt → pre-derived by the caller (Electron main process)
   * The credential is bound to (sessionUser.id, deviceId) — never global.
   */
  app.post('/api/auth/device-credential', authMiddleware, async (c) => {
    try {
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      if (!db.localDeviceCredential) {
        return c.json({ success: false, error: 'localDeviceCredential model unavailable — regenerate the Prisma client' }, 503)
      }
      const userId = sessionUser && sessionUser.id
      if (!userId) return c.json({ success: false, error: 'No active session user' }, 401)

      const body = await c.req.json().catch(() => ({}))
      let verifierHash = null
      let salt = null
      if (body && typeof body.password === 'string' && body.password.length > 0) {
        salt = randomBytes(16).toString('hex')
        verifierHash = deriveUnlockVerifier(body.password, salt)
      } else if (
        body && typeof body.verifier === 'string' && typeof body.salt === 'string' &&
        /^[0-9a-f]{32,}$/i.test(body.salt) && /^[0-9a-f]{64,}$/i.test(body.verifier)
      ) {
        verifierHash = body.verifier.toLowerCase()
        salt = body.salt.toLowerCase()
      } else {
        return c.json({ success: false, error: 'password or (verifier + salt) required' }, 400)
      }

      const deviceId = await getDeviceId()
      const existing = await db.localDeviceCredential.findUnique({
        where: { userId_deviceId: { userId, deviceId } },
      }).catch(() => null)
      if (existing) {
        await db.localDeviceCredential.update({
          where: { id: existing.id },
          data: { verifierHash, salt, revokedAt: null },
        })
      } else {
        await db.localDeviceCredential.create({ data: { userId, deviceId, verifierHash, salt } })
      }
      let keepSignedIn = null
      if (body && typeof body.keepSignedIn === 'boolean') {
        await setLocalMeta('keep_signed_in', body.keepSignedIn ? 'true' : 'false')
        keepSignedIn = body.keepSignedIn
      }
      console.log('[LocalAPI] Device credential stored for user', String(userId).substring(0, 8) + '…', 'device', deviceId.substring(0, 12) + '…')
      return c.json({ success: true, deviceId, keepSignedIn })
    } catch (error) {
      console.error('[LocalAPI] Device credential error:', error)
      return c.json({ success: false, error: 'Failed to store device credential' }, 500)
    }
  })

  /**
   * Revoke the CURRENT session user's local unlock credential for THIS
   * device (e.g. "sign out of this device"). Logout alone does NOT revoke —
   * the credential is what enables offline unlock after a restart.
   */
  app.delete('/api/auth/device-credential', authMiddleware, async (c) => {
    try {
      const userId = sessionUser && sessionUser.id
      if (!userId || !db || !db.localDeviceCredential) {
        return c.json({ success: false, error: 'No active session or model unavailable' }, 401)
      }
      const deviceId = await getDeviceId()
      const result = await db.localDeviceCredential.updateMany({
        where: { userId, deviceId, revokedAt: null },
        data: { revokedAt: new Date() },
      })
      return c.json({ success: true, revoked: result?.count || 0 })
    } catch (error) {
      console.error('[LocalAPI] Device credential revoke error:', error)
      return c.json({ success: false, error: 'Failed to revoke device credential' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // APP CONFIG (Task 51 — Maps & Location, spec §39/§40/§47)
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * GET /api/config/maps — desktop parity of the cloud's public map config.
   *
   * CONTRACT (identical envelope to the cloud GET /api/config/maps — Task 51,
   * do not deviate): { success: true, data: { provider, fallbackProvider,
   * mapsEnabled, directionsEnabled, openfreemap: { styleUrl },
   * google: { configured, geocodingEnabled, jsApiKey }, geocoding: { provider },
   * directions: { destinationMode, origin, openBehavior, buttonLabel } } }
   *
   * Behavior:
   *   1. FRESH — probe the cloud ({BLASTI_CLOUD_URL}/api/config/maps with the
   *      session token) unless the in-memory cache is younger than
   *      MAPS_CONFIG_MEMORY_TTL_MS (a config read happens on every map-view
   *      mount; the short TTL keeps the offline-path latency at zero without
   *      serving stale settings for long).
   *   2. Cache the successful cloud response: FULL config (jsApiKey included)
   *      in the module memory cache, and a STRIPPED copy (jsApiKey → null) in
   *      _sync_meta — see the Task 51 secrets note at the top of this file:
   *      NO API key is ever persisted to the local SQLite database (spec §45/
   *      §46); the live jsApiKey passes through memory only.
   *   3. OFFLINE FALLBACK (spec §40) — cloud unreachable/error: serve the last
   *      cached config (memory first, then the persisted stripped copy — it
   *      survives an app restart), else the built-in default (OpenFreeMap
   *      zero-config). The envelope shape is ALWAYS the same, so the UI map
   *      widgets degrade gracefully instead of crashing offline.
   */
  app.get('/api/config/maps', authMiddleware, async (c) => {
    try {
      // 1) Fresh probe — skipped while the memory cache is hot.
      const cacheHot = mapsConfigMemoryCache &&
        (Date.now() - mapsConfigMemoryCache.fetchedAt) < MAPS_CONFIG_MEMORY_TTL_MS &&
        mapsConfigMemoryCache.config
      if (!cacheHot && sessionToken) {
        try {
          const res = await fetch(cloudBaseUrl() + '/api/config/maps', {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${sessionToken}`,
            },
            signal: AbortSignal.timeout(MAPS_CLOUD_PROBE_TIMEOUT_MS),
          })
          if (res.ok) {
            const body = await res.json().catch(() => null)
            const cfg = body && body.success && body.data && typeof body.data === 'object' ? body.data : null
            if (cfg) {
              // Memory cache — full config (jsApiKey included, memory only).
              mapsConfigMemoryCache = { config: cfg, fetchedAt: Date.now() }
              // Persisted cache — STRIPPED copy (never store keys in the DB).
              try {
                await setLocalMeta(
                  MAPS_CONFIG_META_KEY,
                  JSON.stringify({ config: stripMapsSecretsForPersist(cfg), fetchedAt: Date.now() })
                )
              } catch (metaErr) {
                console.warn('[LocalAPI] Maps config cache persist failed (non-fatal):', metaErr?.message || metaErr)
              }
            }
          } else {
            // Reachable cloud refused (e.g. session revoked server-side) —
            // fall through to the cached/default config; the workspace-lock
            // machinery (Task 33-C) owns revocation handling elsewhere.
            console.warn('[LocalAPI] Maps config proxy: cloud answered HTTP', res.status, '— using cached/default config')
          }
        } catch (probeErr) {
          // Offline or cloud unreachable (spec §40) — fall through.
          console.warn('[LocalAPI] Maps config proxy: cloud unreachable:', probeErr?.message || probeErr)
        }
      }

      // 2) Success path — the probe just refreshed the memory cache.
      if (mapsConfigMemoryCache && mapsConfigMemoryCache.config) {
        return c.json({ success: true, data: mapsConfigMemoryCache.config })
      }

      // 3) Offline fallback (spec §40) — persisted stripped cache first
      //    (survives an app restart), then the built-in default.
      try {
        const raw = await getLocalMeta(MAPS_CONFIG_META_KEY)
        if (raw) {
          const parsed = JSON.parse(raw)
          if (parsed && parsed.config && typeof parsed.config === 'object') {
            console.log('[LocalAPI] Maps config served from persisted offline cache (fetchedAt', new Date(parsed.fetchedAt || 0).toISOString() + ')')
            return c.json({ success: true, data: parsed.config })
          }
        }
      } catch { /* corrupted cache row → default */ }

      return c.json({ success: true, data: DEFAULT_MAPS_CONFIG })
    } catch (error) {
      console.error('[LocalAPI] Maps config error:', error)
      return c.json({ success: false, error: 'Failed to load map configuration' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // CLOUD-ONLY STUBS — return 200 with available:false so the dashboard
  // knows the feature exists but requires a cloud connection, instead of
  // letting the request fall through to a 404 (which would incorrectly
  // mark the app as fully offline).
  // ═══════════════════════════════════════════════════════════════════════

  app.get('/api/agency/no-show-analytics', authMiddleware, async (c) => {
    const agencyId = requireAgencyId(c)
    if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)

    const periodDays = parseInt(c.req.query('period') || '30', 10)
    const periodAgo = new Date(Date.now() - periodDays * 86400000).toISOString()

    try {
      const [summaryRows, dailyRows, serviceRows, hourlyRows] = await Promise.all([
        db.$queryRawUnsafe(`
          SELECT
            COUNT(*) as totalReservations,
            SUM(CASE WHEN status = 'NO_SHOW' THEN 1 ELSE 0 END) as noShows,
            SUM(CASE WHEN status = 'CANCELLED' THEN 1 ELSE 0 END) as cancelled,
            SUM(CASE WHEN status = 'NO_SHOW' AND skippedForNoShow = 1 AND reclaimRequestedAt IS NOT NULL THEN 1 ELSE 0 END) as reclaimedNoShows
          FROM Reservation
          WHERE agencyId = ? AND joinedAt >= ?
        `, agencyId, periodAgo),
        db.$queryRawUnsafe(`
          SELECT
            DATE(joinedAt) as date,
            COUNT(*) as total,
            SUM(CASE WHEN status = 'NO_SHOW' THEN 1 ELSE 0 END) as noShows
          FROM Reservation
          WHERE agencyId = ? AND joinedAt >= ?
          GROUP BY DATE(joinedAt)
          ORDER BY date ASC
        `, agencyId, periodAgo),
        db.$queryRawUnsafe(`
          SELECT
            r.serviceId,
            s.name as serviceName,
            COUNT(*) as total,
            SUM(CASE WHEN r.status = 'NO_SHOW' THEN 1 ELSE 0 END) as noShows
          FROM Reservation r
          LEFT JOIN Service s ON r.serviceId = s.id
          WHERE r.agencyId = ? AND r.joinedAt >= ?
          GROUP BY r.serviceId, s.name
          ORDER BY noShows DESC
          LIMIT 10
        `, agencyId, periodAgo),
        db.$queryRawUnsafe(`
          SELECT
            CAST(strftime('%H', joinedAt) AS INTEGER) as hour,
            COUNT(*) as total,
            SUM(CASE WHEN status = 'NO_SHOW' THEN 1 ELSE 0 END) as noShows
          FROM Reservation
          WHERE agencyId = ? AND joinedAt >= ?
          GROUP BY hour
          ORDER BY hour ASC
        `, agencyId, periodAgo),
      ])

      const s = summaryRows[0]
      const totalReservations = Number(s.totalReservations)
      const noShows = Number(s.noShows)
      const cancelled = Number(s.cancelled)
      const reclaimedNoShows = Number(s.reclaimedNoShows)

      return c.json({
        success: true,
        analytics: {
          summary: {
            totalReservations,
            noShows,
            cancelled,
            noShowRate: totalReservations > 0 ? Math.round((noShows / totalReservations) * 100) : 0,
            cancelRate: totalReservations > 0 ? Math.round((cancelled / totalReservations) * 100) : 0,
            reclaimedNoShows,
            reclaimRate: noShows > 0 ? Math.round((reclaimedNoShows / noShows) * 100) : 0,
          },
          dailyTrend: dailyRows.map((d) => ({
            date: d.date,
            total: Number(d.total),
            noShows: Number(d.noShows),
            rate: Number(d.total) > 0 ? Math.round((Number(d.noShows) / Number(d.total)) * 100) : 0,
          })),
          byService: serviceRows.map((sv) => ({
            serviceId: sv.serviceId,
            serviceName: sv.serviceName || 'Unknown',
            total: Number(sv.total),
            noShows: Number(sv.noShows),
            rate: Number(sv.total) > 0 ? Math.round((Number(sv.noShows) / Number(sv.total)) * 100) : 0,
          })),
          byHour: hourlyRows.map((h) => ({
            hour: Number(h.hour),
            total: Number(h.total),
            noShows: Number(h.noShows),
            rate: Number(h.total) > 0 ? Math.round((Number(h.noShows) / Number(h.total)) * 100) : 0,
          })),
        },
      })
    } catch (err) {
      console.error('[LocalAPI] no-show-analytics error:', err)
      return c.json({ success: true, analytics: { summary: { totalReservations: 0, noShows: 0, cancelled: 0, noShowRate: 0, cancelRate: 0, reclaimedNoShows: 0, reclaimRate: 0 }, dailyTrend: [], byService: [], byHour: [] } })
    }
  })

  app.get('/api/agency/peak-hours', authMiddleware, async (c) => {
    const agencyId = requireAgencyId(c)
    if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)

    const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString()
    const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

    try {
      const [hourlyRows, weekdayRows, serviceRows, dailyRows] = await Promise.all([
        db.$queryRawUnsafe(`
          SELECT
            CAST(strftime('%H', joinedAt) AS INTEGER) as hour,
            COUNT(*) as count,
            COALESCE(AVG(estimatedWait), 0) as avgWait
          FROM Reservation
          WHERE agencyId = ? AND joinedAt >= ?
          GROUP BY hour
          ORDER BY hour ASC
        `, agencyId, thirtyDaysAgo),
        db.$queryRawUnsafe(`
          SELECT
            CAST(strftime('%w', joinedAt) AS INTEGER) as weekday,
            COUNT(*) as count,
            COALESCE(AVG(estimatedWait), 0) as avgWait
          FROM Reservation
          WHERE agencyId = ? AND joinedAt >= ?
          GROUP BY weekday
          ORDER BY weekday ASC
        `, agencyId, thirtyDaysAgo),
        db.$queryRawUnsafe(`
          SELECT
            r.serviceId,
            s.name as serviceName,
            CAST(strftime('%H', r.joinedAt) AS INTEGER) as peakHour,
            COUNT(*) as count
          FROM Reservation r
          LEFT JOIN Service s ON r.serviceId = s.id
          WHERE r.agencyId = ? AND r.joinedAt >= ?
          GROUP BY r.serviceId, s.name, peakHour
          ORDER BY r.serviceId, count DESC
        `, agencyId, thirtyDaysAgo),
        db.$queryRawUnsafe(`
          SELECT
            DATE(joinedAt) as date,
            COALESCE(AVG(estimatedWait), 0) as avgWait,
            COUNT(*) as count
          FROM Reservation
          WHERE agencyId = ? AND joinedAt >= ?
          GROUP BY DATE(joinedAt)
          ORDER BY date ASC
        `, agencyId, thirtyDaysAgo),
      ])

      const hourlyDemand = hourlyRows
        .map((h) => ({ hour: Number(h.hour), count: Number(h.count), avgWait: Math.round(Number(h.avgWait)) }))
        .sort((a, b) => b.count - a.count)

      const peakHours = hourlyDemand.slice(0, 3)

      const weekdayDemand = weekdayRows.map((d) => ({
        weekday: Number(d.weekday),
        name: weekdayNames[Number(d.weekday)],
        count: Number(d.count),
        avgWait: Math.round(Number(d.avgWait)),
      }))

      const busiestDay = weekdayDemand.length > 0
        ? [...weekdayDemand].sort((a, b) => b.count - a.count)[0]
        : null

      return c.json({
        success: true,
        analytics: {
          peakHours,
          busiestDay,
          hourlyDemand: hourlyRows.map((h) => ({
            hour: Number(h.hour),
            count: Number(h.count),
            avgWait: Math.round(Number(h.avgWait)),
          })),
          weekdayDemand,
          servicePeakHours: serviceRows.map((sv) => ({
            serviceId: sv.serviceId,
            serviceName: sv.serviceName || 'Unknown',
            peakHour: Number(sv.peakHour),
            count: Number(sv.count),
          })),
          dailyWaitTrend: dailyRows.map((d) => ({
            date: d.date,
            avgWait: Math.round(Number(d.avgWait)),
            count: Number(d.count),
          })),
        },
      })
    } catch (err) {
      console.error('[LocalAPI] peak-hours error:', err)
      return c.json({ success: true, analytics: { peakHours: [], busiestDay: null, hourlyDemand: [], weekdayDemand: [], servicePeakHours: [], dailyWaitTrend: [] } })
    }
  })

  // GET /api/agency/analytics/dashboard?period=7d|30d|90d|12m — Task 42-c
  // Cloud-parity analytics dashboard contract: the SAME JSON shape the cloud
  // route implements (KPIs + timeseries + distributions + rollups + peaks).
  // All aggregation lives in the pure computeAgencyAnalyticsDashboard() above;
  // this route only resolves the agency, computes the ranges, and fetches.
  app.get('/api/agency/analytics/dashboard', authMiddleware, async (c) => {
    try {
      const agencyId = requireAgencyId(c)
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)

      const periodParam = c.req.query('period') || '30d'
      const period = ANALYTICS_PERIODS.includes(periodParam) ? periodParam : '30d'
      const range = computeAnalyticsRange(period, new Date())

      const reservationSelect = {
        status: true,
        joinedAt: true,
        calledAt: true,
        completedAt: true,
        rating: true,
        isWalkIn: true,
        userId: true,
        serviceId: true,
        counterId: true,
      }

      // In-range reservations (current + previous) and dictionary lookups.
      // Lookups loaded with separate findMany calls (no joins) per contract.
      const [rows, prevRows, serviceRows, branchRows] = await Promise.all([
        db.reservation.findMany({
          where: { agencyId, joinedAt: { gte: range.start, lte: range.end } },
          select: reservationSelect,
        }),
        db.reservation.findMany({
          where: { agencyId, joinedAt: { gte: range.previousStart, lte: range.previousEnd } },
          select: reservationSelect,
        }),
        db.service.findMany({ where: { agencyId }, select: { id: true, name: true } }),
        db.branch.findMany({ where: { agencyId }, select: { id: true, name: true } }),
      ])
      const branchIds = branchRows.map((b) => b.id)
      const counterRows = branchIds.length > 0
        ? await db.counter.findMany({
            where: { branchId: { in: branchIds } },
            select: { id: true, name: true, branchId: true },
          })
        : []

      const lookups = {
        services: Object.fromEntries(serviceRows.map((s) => [s.id, s.name])),
        branches: Object.fromEntries(branchRows.map((b) => [b.id, b.name])),
        counters: Object.fromEntries(counterRows.map((ct) => [ct.id, { name: ct.name, branchId: ct.branchId }])),
      }

      const data = computeAgencyAnalyticsDashboard(rows, prevRows, lookups, period, range)
      console.log('[LocalAPI] /api/agency/analytics/dashboard period=' + period +
        ' rows=' + rows.length + ' prevRows=' + prevRows.length)
      return c.json({ success: true, data })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/analytics/dashboard error:', error)
      return c.json({ success: false, error: 'Failed to compute analytics dashboard', detail: error?.message || String(error) }, 500)
    }
  })

  app.get('/api/admin/announcements', authMiddleware, async (c) => {
    return c.json({
      success: true,
      data: { available: false, reason: 'offline', message: 'Announcements require cloud connection' },
    })
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 3. AGENCY (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/agency/profile — current agency with stats
  app.get('/api/agency/profile', authMiddleware, async (c) => {
    try {
      // The UI sends ?agencyId=<user.agencyId> — accept it when the session
      // genuinely has access (previously the param was ignored entirely and
      // a session without a bound agencyId 403'd, leaving the profile page
      // with no data at all).
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const agency = await db.agency.findUnique({ where: { id: agencyId } })
      if (!agency) {
        // Problem 6 (review): a session-based fallback must NEVER masquerade
        // as a valid workspace. Session exists ≠ agency workspace initialized.
        //   - pre-READY: fallback is legitimate bootstrap (data not imported
        //     yet) — but flagged so the frontend knows.
        //   - READY + missing Agency row: LOCAL DATA CORRUPTION / INCOMPLETE
        //     WORKSPACE — reported as an error, never as a working profile.
        let workspaceStatus = null
        try {
          const state = await db.agencyLocalState.findFirst({ where: { agencyId }, select: { initializationStatus: true } })
          workspaceStatus = state?.initializationStatus || null
        } catch { /* state table may not exist on ancient DBs */ }

        if (workspaceStatus === 'READY') {
          console.error(`[LocalAPI] CORRUPTION/INCOMPLETE WORKSPACE: status is READY but Agency ${agencyId} is missing locally — refusing the session-based fallback`)
          return c.json({
            success: false,
            error: 'Local workspace incomplete: READY but agency record missing — re-run initial sync (Settings → Sync recovery) or re-login while online',
            code: 'LOCAL_WORKSPACE_INCOMPLETE',
            agencyId,
            initializationStatus: workspaceStatus,
          }, 412)
        }
        console.log(`[LocalAPI] Agency ${agencyId} not in local DB, returning session-based fallback (workspace status: ${workspaceStatus || 'unknown'} — pre-READY bootstrap)`)
        return c.json({
          id: agencyId,
          name: sessionUser.agencyName || sessionUser.name || 'Unknown Agency',
          _partial: true,
          _reason: 'Agency not yet synced to local database',
          _workspaceInitialized: false,
          _workspaceStatus: workspaceStatus,
        })
      }

      const [serviceCount, staffCount, branchCount, branchIds] = await Promise.all([
        db.service.count({ where: { agencyId, isActive: true } }),
        db.agencyStaff.count({ where: { agencyId, isActive: true } }),
        db.branch.count({ where: { agencyId, isActive: true } }),
        db.branch.findMany({ where: { agencyId }, select: { id: true } }),
      ])
      const counterCount = branchIds.length > 0
        ? await db.counter.count({ where: { branchId: { in: branchIds.map(b => b.id) }, isActive: true } })
        : 0

      // Remove sensitive fields
      const { passwordHash, ...safeAgency } = agency

      return c.json({
        id: agency.id,
        name: agency.name,
        nameAr: agency.nameAr,
        nameFr: agency.nameFr,
        address: agency.address,
        category: agency.category,
        phone: agency.phone,
        email: agency.email,
        code: agency.customCode,
        // Task 5 — Algeria address (mirrors the cloud profile projection so
        // the profile page location selectors initialize from stored values).
        wilaya: agency.wilaya ?? null,
        city: agency.city ?? null,
        logoUrl: await localizeFileUrl(agency.logoUrl),
        coverUrl: agency.coverUrl ? await localizeFileUrl(agency.coverUrl) : null,
        workingHoursStart: agency.workingHoursStart,
        workingHoursEnd: agency.workingHoursEnd,
        workingDays: agency.workingDays || '1,2,3,4,5',
        // Task 51: canonical location fields (provider-independent; mirrors the
        // cloud GET /profile payload). locationVerified falls back to the
        // schema default for rows created before the additive column top-up.
        latitude: agency.latitude ?? null,
        longitude: agency.longitude ?? null,
        postalCode: agency.postalCode ?? null,
        locationVerified: agency.locationVerified ?? 'UNVERIFIED',
        locationSource: agency.locationSource ?? null,
        locationUpdatedAt: agency.locationUpdatedAt ?? null,
      })
    } catch (error) {
      console.error('[LocalAPI] Agency profile error:', error)
      return c.json({ success: false, error: 'Failed to load agency profile' }, 500)
    }
  })

  // GET /api/agency/dashboard — today's stats
  app.get('/api/agency/dashboard', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const startMs = todayStartMs()
      const endMs = todayEndMs()

      const [
        totalToday,
        waiting,
        serving,
        completed,
        noShow,
        cancelled,
      ] = await Promise.all([
        db.reservation.count({
          where: { agencyId, joinedAt: { gte: startMs, lte: endMs } },
        }),
        db.reservation.count({ where: { agencyId, status: 'WAITING' } }),
        db.reservation.count({
          where: { agencyId, status: { in: ['CALLED', 'SERVING'] } },
        }),
        db.reservation.count({
          where: { agencyId, status: 'COMPLETED', completedAt: { gte: startMs } },
        }),
        db.reservation.count({
          where: { agencyId, status: 'NO_SHOW', skippedAt: { gte: startMs } },
        }),
        db.reservation.count({
          where: { agencyId, status: 'CANCELLED', cancelledAt: { gte: startMs } },
        }),
      ])

      return c.json({
        success: true,
        data: {
          totalToday,
          waiting,
          serving,
          completed,
          noShow,
          cancelled,
          averageWaitMinutes: 0, // placeholder — would need actual wait calculations
        },
      })
    } catch (error) {
      console.error('[LocalAPI] Dashboard error:', error)
      return c.json({ success: false, error: 'Failed to load dashboard' }, 500)
    }
  })

  // PUT /api/agency/profile — update agency basic fields
  app.put('/api/agency/profile', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: agency profile/settings edits need canManageProfile
      // (owner-limited manager authority; owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageProfile')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)

      const body = await c.req.json()

      // Only allow basic fields (Round 15: + workingDays/coverUrl)
      const allowedFields = ['name', 'phone', 'workingHoursStart', 'workingHoursEnd', 'description', 'address', 'logoUrl', 'coverUrl', 'workingDays']
      const updateData = {}
      for (const field of allowedFields) {
        if (body[field] !== undefined) {
          updateData[field] = body[field]
        }
      }

      // Task 51: map/location fields (latitude, longitude, postalCode,
      // locationVerified, locationSource) — cloud-identical validation
      // (range/pair/enum → 400) + locationUpdatedAt stamping. Applied through
      // the same outbox transaction so the replay carries the exact fields.
      const locationUpdate = buildAgencyLocationUpdate(body)
      if (!locationUpdate.ok) {
        return c.json({ success: false, error: locationUpdate.error }, 400)
      }
      Object.assign(updateData, locationUpdate.data)

      if (Object.keys(updateData).length === 0) {
        return c.json({ success: false, error: 'No valid fields to update' }, 400)
      }

      // Part Q: business write + outbox row commit atomically — a crash can
      // no longer produce an agency update the cloud never learns about.
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.agency.update({
          where: { id: agencyId },
          data: updateData,
        })
        await logPendingMutation('PUT', '/api/agency/profile', body, row, { tx })
        return row
      })

      emitEvent('agency:updated', { agencyId, ...updateData })

      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] Update agency profile error:', error)
      return c.json({ success: false, error: 'Failed to update agency profile' }, 500)
    }
  })

  // PATCH /api/agency/queue-status — toggle queue open/paused
  app.patch('/api/agency/queue-status', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const body = await c.req.json()
      const newStatus = body.queueOpen // boolean or 0/1

      if (newStatus === undefined) {
        return c.json({ success: false, error: 'queueOpen field is required' }, 400)
      }

      // Update queue settings
      const qs = await db.queueSettings.findFirst({ where: { agencyId } })
      const isPaused = !newStatus

      // Part Q: settings write + outbox row commit atomically.
      await withOutboxTransaction(async (tx) => {
        if (qs) {
          await tx.queueSettings.update({
            where: { id: qs.id },
            data: { isPaused },
          })
        } else {
          await tx.queueSettings.create({
            data: {
              agencyId,
              isPaused,
              lastIssuedNumber: 0,
              currentServingNumber: 0,
            },
          })
        }
        await logPendingMutation('PATCH', '/api/agency/queue-status', body, { queueOpen: !isPaused }, { tx })
      })

      emitEvent('agency:queue-status', { agencyId, queueOpen: !isPaused })
      // 0.6.89 — QUEUE event: LAN open/pause flip hit the local mirror (the
      // outbox row replays it to the cloud, which logs its own copy there).
      require('./lib/queue-event').queueEvent(
        isPaused ? 'queue_paused' : 'queue_resumed',
        'LAN queue ' + (isPaused ? 'paused' : 'opened') + ' (agency ' + agencyId + ')',
        { agencyId, status: isPaused ? 'PAUSED' : 'OPEN' },
      )

      return c.json({
        success: true,
        data: { queueOpen: !isPaused },
      })
    } catch (error) {
      console.error('[LocalAPI] Queue status error:', error)
      return c.json({ success: false, error: 'Failed to update queue status' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 4. SERVICES (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/services — list active services for agency
  app.get('/api/services', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const services = await db.service.findMany({
        where: { agencyId, isActive: true },
        orderBy: { createdAt: 'asc' },
      })

      return c.json({ success: true, data: services })
    } catch (error) {
      console.error('[LocalAPI] List services error:', error)
      return c.json({ success: false, error: 'Failed to list services' }, 500)
    }
  })

  // POST /api/services — create service
  app.post('/api/services', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: service management needs canManageServices (owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageServices')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)

      // 0.6.167 — plan limit: maxActiveQueuesPerBranch (-1 = unlimited),
      // entitlement-first via resolveEffectivePlanLimits. Locally a "queue" IS
      // a Service row (SubscriptionPlan.maxActiveQueuesPerBranch = "Max ACTIVE
      // services (queues) per branch") and Service is AGENCY-scoped — every
      // branch's counters draw from this same catalog — so the ACTIVE service
      // count is the faithful local per-branch queue count. (Cloud nuance: the
      // cloud counts only CounterService-bound services per branch, but no
      // local route writes bindings — a binding-based count could never trip
      // at create time.) Fail-open on any error.
      try {
        const limits = await resolveEffectivePlanLimits(agencyId)
        if (limits && limits.benefits && limits.benefits.maxActiveQueuesPerBranch !== -1 && limits.benefits.maxActiveQueuesPerBranch != null) {
          const activeQueueCount = await db.service.count({ where: { agencyId, isActive: true } })
          if (activeQueueCount >= Number(limits.benefits.maxActiveQueuesPerBranch)) {
            return c.json({ success: false, code: 'PLAN_LIMIT_REACHED', error: `Your ${limits.displayName} plan allows up to ${limits.benefits.maxActiveQueuesPerBranch} active queues. Upgrade your subscription to add more.`, limit: Number(limits.benefits.maxActiveQueuesPerBranch), current: activeQueueCount }, 403)
          }
        }
      } catch (limitErr) { console.warn('[LocalAPI] Queue plan-limit check skipped:', limitErr && limitErr.message) }

      const body = await c.req.json()
      const { name, prefix, estimatedDuration, description, price, durationMinutes, priority, nameAr, nameFr } = body

      if (!name) {
        return c.json({ success: false, error: 'Service name is required' }, 400)
      }

      // Part Q: business write + outbox row commit atomically.
      const service = await withOutboxTransaction(async (tx) => {
        const created = await tx.service.create({
          data: {
            agencyId,
            name,
            nameAr: nameAr || null,
            nameFr: nameFr || null,
            prefix: prefix || name.charAt(0).toUpperCase(),
            // estimatedDuration: removed — not a Service schema field
            // 0.6.20 parity audit — full cloud Service field surface:
            price: price != null ? Number(price) : null,
            durationMinutes: durationMinutes != null ? Number(durationMinutes) : null,
            priority: priority != null ? Number(priority) : 0,
            description: description || null,
            isActive: true,
          },
        })
        // Canonical replay (round-7): record-level create preserves the LOCAL
        // id on the cloud — HTTP replays of create routes recreate the record
        // under a NEW cloud id, permanently breaking later updates by id.
        await logDeterministicOutcome('Service', created.id, 'create', created, null, { tx })
        return created
      })

      emitEvent('service:created', { agencyId, service })

      return c.json({ success: true, data: service }, 201)
    } catch (error) {
      console.error('[LocalAPI] Create service error:', error)
      return c.json({ success: false, error: 'Failed to create service' }, 500)
    }
  })

  // PUT /api/services/:id — update service
  app.put('/api/services/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: service management needs canManageServices (owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageServices')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)

      const id = c.req.param('id')
      const body = await c.req.json()

      // Verify service belongs to this agency
      const existing = await db.service.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Service not found' }, 404)
      }

      // 0.6.20 parity audit — price/durationMinutes/priority are real Service
      // columns (cloud schema + local DDL v11) the settings UI sends.
      const allowedFields = ['name', 'nameAr', 'nameFr', 'prefix', 'description', 'isActive', 'price', 'durationMinutes', 'priority'] // estimatedDuration removed — not a Service schema field
      const updateData = {}
      for (const field of allowedFields) {
        if (body[field] !== undefined) {
          updateData[field] = field === 'price' || field === 'durationMinutes' || field === 'priority'
            ? (body[field] === null ? null : Number(body[field]))
            : body[field]
        }
      }

      // Part Q: business write + outbox row commit atomically.
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.service.update({ where: { id }, data: updateData })
        await logDeterministicOutcome('Service', id, 'update', row, null, { tx })
        return row
      })

      emitEvent('service:updated', { agencyId, serviceId: id, ...updateData })

      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] Update service error:', error)
      return c.json({ success: false, error: 'Failed to update service' }, 500)
    }
  })

  // DELETE /api/services/:id — soft delete service
  app.delete('/api/services/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: service management needs canManageServices (owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageServices')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)

      const id = c.req.param('id')

      // Verify ownership
      const existing = await db.service.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Service not found' }, 404)
      }

      // Part Q: business write + outbox row commit atomically.
      await withOutboxTransaction(async (tx) => {
        await tx.service.update({
          where: { id },
          data: { isActive: false },
        })
        await logDeterministicOutcome('Service', id, 'delete', {}, null, { tx })
      })

      emitEvent('service:deleted', { agencyId, serviceId: id })

      return c.json({ success: true, data: { id, deleted: true } })
    } catch (error) {
      console.error('[LocalAPI] Delete service error:', error)
      return c.json({ success: false, error: 'Failed to delete service' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 4b. AGENCY CATEGORIES (Task 42-c — global dictionary, mirror of the
  // cloud /api/agency-categories routes). NOT agency-scoped: the rows are
  // platform-wide (Task 42-a sync registry — isAgencyScoped false). Offline
  // creates replay to the cloud via the outbox (logDeterministicOutcome →
  // /api/sync/push → registry-driven applyMutationInTx).

  // The 4 built-in category keys (cloud parity, task A reduction) —
  // case-insensitive collision targets for custom names.
  const AGENCY_CATEGORY_BUILTIN_KEYS = [
    'DOCTOR', 'CLINIC', 'LAW_FIRM', 'BARBER',
  ]

  /** Plain JSON record with booleans + ISO datetimes (also the outbox payload). */
  function serializeAgencyCategory(row) {
    return {
      id: row.id,
      slug: row.slug == null ? row.name : String(row.slug),
      name: row.name,
      isActive: row.isActive == null ? true : (row.isActive === 1 || row.isActive === true),
      sortOrder: typeof row.sortOrder === 'number' ? row.sortOrder : (parseInt(row.sortOrder, 10) || 0),
      nameFr: row.nameFr == null ? null : String(row.nameFr),
      nameAr: row.nameAr == null ? null : String(row.nameAr),
      icon: row.icon == null ? null : String(row.icon),
      isCustom: row.isCustom === 1 || row.isCustom === true,
      createdBy: row.createdBy == null ? null : String(row.createdBy),
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : (row.createdAt ? new Date(row.createdAt).toISOString() : null),
      updatedAt: row.updatedAt instanceof Date ? row.updatedAt.toISOString() : (row.updatedAt ? new Date(row.updatedAt).toISOString() : null),
    }
  }

  // GET /api/agency-categories — ANY authenticated session (any role incl. customer)
  app.get('/api/agency-categories', authMiddleware, async (c) => {
    try {
      const rows = await db.agencyCategory.findMany({ orderBy: [{ createdAt: 'asc' }] })
      const data = rows.map(serializeAgencyCategory)
      console.log('[LocalAPI] agency-categories list read: rows=' + data.length)
      return c.json({ success: true, data })
    } catch (error) {
      console.error('[LocalAPI] List agency-categories error:', error)
      return c.json({ success: false, error: 'Failed to list agency categories' }, 500)
    }
  })

  // POST /api/agency-categories — owners/staff/super-admin create a custom
  // category; commit + outbox row in ONE transaction (Part Q).
  app.post('/api/agency-categories', authMiddleware, async (c) => {
    try {
      const role = sessionUser ? sessionUser.role : null
      if (!['AGENCY_OWNER', 'AGENCY_STAFF', 'SUPER_ADMIN'].includes(role)) {
        return c.json({ success: false, error: 'Only agency owners, staff, or super admins can create agency categories' }, 403)
      }

      const body = await c.req.json().catch(() => ({}))
      // Normalize: trim + collapse internal whitespace; 2–40 chars required.
      const name = typeof body?.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : ''
      if (name.length < 2 || name.length > 40) {
        return c.json({ success: false, error: 'INVALID_NAME' }, 400)
      }
      const nameFr = typeof body?.nameFr === 'string' && body.nameFr.trim() !== '' ? body.nameFr.trim() : null
      const nameAr = typeof body?.nameAr === 'string' && body.nameAr.trim() !== '' ? body.nameAr.trim() : null
      const icon = typeof body?.icon === 'string' && body.icon.trim() !== '' ? body.icon.trim() : null

      // Case-insensitive collision check — built-in keys first, then local rows.
      const lower = name.toLowerCase()
      if (AGENCY_CATEGORY_BUILTIN_KEYS.some((k) => k.toLowerCase() === lower)) {
        return c.json({ success: false, error: 'CATEGORY_EXISTS' }, 409)
      }
      const existing = await db.agencyCategory.findMany({ select: { name: true, slug: true } })
      if (existing.some((r) => String(r.name || '').trim().toLowerCase() === lower || String(r.slug || '').trim().toLowerCase() === lower)) {
        return c.json({ success: false, error: 'CATEGORY_EXISTS' }, 409)
      }

      const categoryId = require('crypto').randomUUID()
      const created = await withOutboxTransaction(async (tx) => {
        const row = await tx.agencyCategory.create({
          data: {
            id: categoryId,
            slug: name, // legacy contract: the name IS the Agency.category value
            name,
            nameFr,
            nameAr,
            icon,
            isCustom: true,
            isActive: true,
            sortOrder: 100,
            createdBy: sessionUser.id || null,
          },
        })
        // Canonical replay (round-7): id-preserving record-level create with a
        // plain payload (ISO dates + booleans) so the cloud push is schema-clean.
        await logDeterministicOutcome('AgencyCategory', row.id, 'create', serializeAgencyCategory(row), new Date().toISOString(), { tx })
        return row
      })

      console.log('[LocalAPI] agency-category created: id=' + created.id + ' name="' + created.name + '"')
      return c.json({ success: true, data: serializeAgencyCategory(created) }, 201)
    } catch (error) {
      // Race with a concurrent create (or a synced row that landed between the
      // pre-check and the INSERT) → unique constraint on name → CATEGORY_EXISTS.
      if (error && (error.code === 'P2002' || /UNIQUE constraint failed/i.test(String(error?.message || '')))) {
        return c.json({ success: false, error: 'CATEGORY_EXISTS' }, 409)
      }
      console.error('[LocalAPI] Create agency-category error:', error)
      return c.json({ success: false, error: 'Failed to create agency category' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 5. BRANCHES (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/agency/branches
  app.get('/api/agency/branches', authMiddleware, async (c) => {
    try {
      // Task 35 (bug A): resolve the agency like the staff/subscription routes
      // do — accept the UI's ?agencyId= param (with owner/staff DB fallbacks)
      // instead of ONLY sessionUser.agencyId. A session whose agencyId is
      // null/blank (cloud login for an account row without agencyId) 403'd
      // here, which left the desktop branch list AND the staff-creation
      // dialog's branch selector empty even when branches existed.
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      // Cloud contract (apps/api/src/routes/agency.ts GET /branches): rows
      // carry counter/staff counts (_count) and main branches sort first.
      // The response is DUAL-KEYED — { branches } for cloud-shape readers and
      // { data } for the legacy local envelope — because the UI reads
      // data.branches (Task 31-C, BUG 6: the single-key { data } shape left
      // the desktop branch list structurally empty).
      const branches = await db.branch.findMany({
        where: { agencyId },
        include: {
          _count: { select: { counters: true, staff: true } },
        },
        orderBy: [{ isMain: 'desc' }, { name: 'asc' }],
      })

      // Task 46 [SyncDiag]: every list read is traceable — if the UI shows
      // "no branches yet" while this line says N rows, the defect is in the
      // client render layer, not the data.
      console.log(`[SyncDiag] branches list read: agencyId=${agencyId} rows=${branches.length}`)

      return c.json({ success: true, branches, data: branches })
    } catch (error) {
      console.error('[LocalAPI] List branches error:', error)
      return c.json({ success: false, error: 'Failed to list branches' }, 500)
    }
  })

  // POST /api/agency/branches — create branch
  app.post('/api/agency/branches', authMiddleware, async (c) => {
    try {
      // Task 37-a: parse the body FIRST and resolve via query || body. The
      // cloud contract (agency.ts POST /branches) REQUIRES body.agencyId and
      // the UI (agency-branches.tsx) sends agencyId in the BODY — resolving
      // from the query alone made the resolver see undefined → session agency,
      // so desktop-created branches always landed under the session's agency.
      const body = await c.req.json()
      // Task 37-d enforcement matrix: create → owner | canCreateBranches.
      const permGate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canCreateBranches')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      // Task 35 (bug A): same agency resolution fix as the GET route above.
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId') || body.agencyId)
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      // Task 31-C (BUG 6): the UI also sends nameAr/nameFr/isMain
      // (agency-branches.tsx) — dropping them silently lost translations and
      // the "set as main" flag on desktop. Cloud createBranchSchema accepts
      // all of these, so the canonical replay body stays valid cloud-side.
      // Task 83 — the UI now ALSO sends specialName + the location block
      // (latitude/longitude/city/wilaya/postalCode/locationSource/Verified);
      // dropping those would lose the mandatory branch location on desktop.
      const { name, nameAr, nameFr, specialName, address, phone, isActive, isMain,
              latitude, longitude, city, wilaya, postalCode, locationVerified, locationSource } = body

      if (!name) {
        return c.json({ success: false, error: 'Branch name is required' }, 400)
      }

      // Task 35: enforce the subscription plan's branch limit locally too
      // (cloud mirror — maxBranches, -1 = unlimited).
      // 0.6.167 — the limits now resolve ENTITLEMENT-FIRST via
      // resolveEffectivePlanLimits(): a verified signed snapshot outranks the
      // (hand-editable) synced plan row; a plan-seal tamper locks the limit to
      // the dormant-FREE contract; legacy installs keep the DB-row behavior.
      try {
        const limitInfo = await resolveEffectivePlanLimits(agencyId)
        if (limitInfo && limitInfo.benefits && limitInfo.benefits.maxBranches !== -1 && limitInfo.benefits.maxBranches !== null && limitInfo.benefits.maxBranches !== undefined) {
          const branchCount = await db.branch.count({ where: { agencyId } })
          if (branchCount >= Number(limitInfo.benefits.maxBranches)) {
            return c.json({
              success: false,
              code: 'PLAN_LIMIT_REACHED',
              error: `Your ${limitInfo.displayName} plan allows up to ${limitInfo.benefits.maxBranches} branches. Upgrade your subscription to add more.`,
              limit: Number(limitInfo.benefits.maxBranches),
              current: branchCount,
            }, 403)
          }
        }
      } catch (limitErr) {
        // Fail OPEN — a missing/corrupt plan catalog must never block business.
        console.warn('[LocalAPI] Branch plan-limit check skipped:', limitErr && limitErr.message)
      }

      // Task 83 — local sub-code derivation (same contract as the cloud
      // POST /branches): "<customCode>-M1" for the main branch,
      // "<customCode>-B<n>" otherwise. The agency row is synced locally so
      // its customCode is available offline; if it somehow is not, subCode
      // stays null (nullable column) and the cloud backfills on the next
      // edit — never fail the business write over a display code.
      let subCode = null
      try {
        const parentAgency = await db.agency.findUnique({
          where: { id: agencyId },
          select: { customCode: true },
        })
        if (parentAgency && parentAgency.customCode) {
          const base = isMain ? `${parentAgency.customCode}-M1` : `${parentAgency.customCode}-B`
          subCode = isMain ? base : `${base}1`
          for (let attempt = 2; attempt <= 60; attempt++) {
            const taken = await db.branch.findUnique({ where: { subCode }, select: { id: true } })
            if (!taken) break
            subCode = isMain ? `${parentAgency.customCode}-M${attempt}` : `${base}${attempt}`
          }
        }
      } catch (subErr) {
        console.warn('[LocalAPI] sub-code derivation skipped:', subErr && subErr.message)
        subCode = null
      }

      // Part Q: business write + outbox row commit atomically.
      const branch = await withOutboxTransaction(async (tx) => {
        // Cloud parity (agency.ts POST /branches): when the new branch is set
        // as main, unset the other main branches INSIDE the same transaction
        // — same sweep the PATCH route runs — so a crash cannot leave two mains.
        if (isMain) {
          await tx.branch.updateMany({
            where: { agencyId, isMain: true },
            data: { isMain: false },
          })
        }
        const created = await tx.branch.create({
          data: {
            agencyId,
            name,
            nameAr: nameAr || null,
            nameFr: nameFr || null,
            specialName: (specialName && String(specialName).trim()) || null,
            subCode,
            address: address || null,
            phone: phone || null,
            isMain: Boolean(isMain),
            isActive: isActive !== undefined ? Boolean(isActive) : true,
            // Task 83 — branch location (pair rule mirrors the cloud route:
            // both numbers, or neither).
            ...(typeof latitude === 'number' && typeof longitude === 'number'
              ? {
                  latitude,
                  longitude,
                  city: (city && String(city).trim()) || null,
                  wilaya: (wilaya && String(wilaya).trim()) || null,
                  postalCode: (postalCode && String(postalCode).trim()) || null,
                  locationVerified: locationVerified || 'UNVERIFIED',
                  locationSource: locationSource || null,
                  locationUpdatedAt: new Date(),
                }
              : {}),
          },
        })
        // Canonical replay (round-7): see the reservation create note —
        // id-preserving record-level create, never an HTTP route replay.
        await logDeterministicOutcome('Branch', created.id, 'create', created, null, { tx })
        return created
      })

      emitEvent('branch:created', { agencyId, branch })

      // Task 46 [SyncDiag]: the branch-visibility incident needs the CREATE
      // side to be as traceable as the import side — log the created row and
      // the resulting local table count so "created but list empty" is
      // attributable to the read/render layer, never ambiguous again.
      try {
        const localBranchCount = await db.branch.count({ where: { agencyId } })
        console.log(`[SyncDiag] branch created locally: id=${branch.id} name="${branch.name}" agencyId=${agencyId} — local Branch table now holds ${localBranchCount} row(s) for this agency`)
      } catch { /* diagnostics must never fail the request */ }

      // Dual-key response — the cloud route returns { success, branch } 201.
      return c.json({ success: true, branch, data: branch }, 201)
    } catch (error) {
      console.error('[LocalAPI] Create branch error:', error)
      return c.json({ success: false, error: 'Failed to create branch' }, 500)
    }
  })

  // PUT /api/agency/branches/:id — update branch
  // Also accepts PATCH for compatibility
  for (const method of ['put', 'patch']) {
    app[method]('/api/agency/branches/:id', authMiddleware, async (c) => {
      try {
        // Task 37-a: resolve like the GET/POST routes (query || body with the
        // session-agency fallback) instead of raw sessionUser.agencyId.
        const body = await c.req.json()
        // Task 37-d enforcement matrix: update → owner | canCreateBranches
        // | canDeleteBranches (managers hold both by tier default).
        const permGate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canCreateBranches', 'canDeleteBranches')
        if (!permGate.ok) return c.json(permGate.body, permGate.status)
        const agencyId = await resolveSessionAgencyId(c.req.query('agencyId') || body.agencyId)
        if (!agencyId) {
          return c.json({ success: false, error: 'No agency associated with this account' }, 403)
        }

        const id = c.req.param('id')

        // Verify ownership
        const existing = await db.branch.findUnique({ where: { id } })
        if (!existing || existing.agencyId !== agencyId) {
          return c.json({ success: false, error: 'Branch not found' }, 404)
        }

        const allowedFields = ['name', 'nameAr', 'nameFr', 'specialName', 'address', 'phone', 'isActive', 'isMain',
                               'latitude', 'longitude', 'city', 'wilaya', 'postalCode', 'locationVerified', 'locationSource']
        const updateData = {}
        for (const field of allowedFields) {
          if (body[field] !== undefined) {
            updateData[field] = body[field]
          }
        }
        // Task 83 — location pair rule (cloud parity): lat/lng arrive
        // together or both null; any location change stamps locationUpdatedAt.
        if ('latitude' in updateData !== 'longitude' in updateData) {
          return c.json({ success: false, error: 'latitude and longitude must be provided together' }, 400)
        }
        if ('latitude' in updateData) {
          updateData.locationUpdatedAt = new Date()
        }

        // Part Q: every write below (including the isMain sweep) + the outbox
        // row commit atomically — a crash cannot half-apply a main-branch flip.
        const updated = await withOutboxTransaction(async (tx) => {
          // If setting as main, unset other main branches
          if (updateData.isMain) {
            await tx.branch.updateMany({
              where: { agencyId, isMain: true },
              data: { isMain: false },
            })
          }
          const row = await tx.branch.update({ where: { id }, data: updateData })
          await logDeterministicOutcome('Branch', id, 'update', row, null, { tx })
          return row
        })

        emitEvent('branch:updated', { agencyId, branchId: id, ...updateData })

        return c.json({ success: true, data: updated })
      } catch (error) {
        console.error('[LocalAPI] Update branch error:', error)
        return c.json({ success: false, error: 'Failed to update branch' }, 500)
      }
    })
  }

  // DELETE /api/agency/branches/:id — delete branch
  app.delete('/api/agency/branches/:id', authMiddleware, async (c) => {
    try {
      // Task 37-a: resolve like the sibling branch routes (no body — query only).
      // Task 37-d enforcement matrix: delete → owner | canDeleteBranches.
      const permGate = await checkAgencyPermission(c.req.query('agencyId'), 'canDeleteBranches')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      const id = c.req.param('id')
      const existing = await db.branch.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Branch not found' }, 404)
      }
      // Soft delete: set isActive = false — Part Q: atomic with the outbox row.
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.branch.update({ where: { id }, data: { isActive: false } })
        await logDeterministicOutcome('Branch', id, 'delete', {}, null, { tx })
        return row
      })
      emitEvent('branch:deleted', { agencyId, branchId: id })
      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] Delete branch error:', error)
      return c.json({ success: false, error: 'Failed to delete branch' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 6. COUNTERS (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/agency/counters
  app.get('/api/agency/counters', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const branchId = c.req.query('branchId')

      // Counter has no agencyId — route through Branch
      let where = {}
      if (branchId) {
        where.branchId = branchId
      } else {
        // Get all branch IDs for this agency
        const branches = await db.branch.findMany({ where: { agencyId }, select: { id: true } })
        where = { branchId: { in: branches.map(b => b.id) } }
      }

      const counters = await db.counter.findMany({
        where,
        orderBy: { number: 'asc' },
      })

      return c.json({ success: true, data: counters })
    } catch (error) {
      console.error('[LocalAPI] List counters error:', error)
      return c.json({ success: false, error: 'Failed to list counters' }, 500)
    }
  })

  // POST /api/agency/counters — create counter
  app.post('/api/agency/counters', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: counter management is branch management (canManageBranches).
      const permGate = await checkAgencyPermission(undefined, 'canManageBranches')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)

      const body = await c.req.json()
      const { name, number, branchId, isActive } = body

      if (number === undefined) {
        return c.json({ success: false, error: 'Counter number is required' }, 400)
      }

      // 0.6.167 — plan limit: maxCountersPerBranch (-1 = unlimited),
      // entitlement-first via resolveEffectivePlanLimits (mirror of the cloud
      // countersPerBranch benefit — ACTIVE counters only). Unassigned counters
      // (no branchId) skip the cap — there is no branch to scope the count to.
      try {
        const limits = await resolveEffectivePlanLimits(agencyId)
        if (limits && limits.benefits && limits.benefits.maxCountersPerBranch !== -1 && limits.benefits.maxCountersPerBranch != null && branchId) {
          const branchIdStr = String(branchId)
          const counterCount = await db.counter.count({ where: { branchId: branchIdStr, isActive: true } })
          if (counterCount >= Number(limits.benefits.maxCountersPerBranch)) {
            return c.json({ success: false, code: 'PLAN_LIMIT_REACHED', error: `Your ${limits.displayName} plan allows up to ${limits.benefits.maxCountersPerBranch} counters per branch. Upgrade your subscription to add more.`, limit: Number(limits.benefits.maxCountersPerBranch), current: counterCount }, 403)
          }
        }
      } catch (limitErr) { console.warn('[LocalAPI] Counter plan-limit check skipped:', limitErr && limitErr.message) }

      // Part Q: business write + outbox row commit atomically.
      const counter = await withOutboxTransaction(async (tx) => {
        const created = await tx.counter.create({
          data: {
            // agencyId removed — Counter has no direct agencyId, only branchId
            name: name || `Counter ${number}`,
            number,
            branchId: branchId || null,
            isActive: isActive !== undefined ? Boolean(isActive) : true,
          },
        })
        // Canonical replay (round-7): id-preserving record-level create.
        await logDeterministicOutcome('Counter', created.id, 'create', created, null, { tx })
        return created
      })

      emitEvent('counter:created', { agencyId, counter })

      return c.json({ success: true, data: counter }, 201)
    } catch (error) {
      console.error('[LocalAPI] Create counter error:', error)
      return c.json({ success: false, error: 'Failed to create counter' }, 500)
    }
  })

  // PUT /api/agency/counters/:id — update counter
  app.put('/api/agency/counters/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: counter management is branch management (canManageBranches).
      const permGate = await checkAgencyPermission(undefined, 'canManageBranches')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)

      const id = c.req.param('id')
      const body = await c.req.json()

      const existing = await db.counter.findUnique({ where: { id } })
      if (!existing) {
        return c.json({ success: false, error: 'Counter not found' }, 404)
      }
      // Counter has no agencyId — verify ownership through Branch
      if (existing.branchId) {
        const branch = await db.branch.findUnique({ where: { id: existing.branchId } }).catch(() => null)
        if (!branch || branch.agencyId !== agencyId) {
          return c.json({ success: false, error: 'Counter not found' }, 404)
        }
      }

      const allowedFields = ['name', 'number', 'branchId', 'isActive']
      const updateData = {}
      for (const field of allowedFields) {
        if (body[field] !== undefined) {
          updateData[field] = body[field]
        }
      }

      // Part Q: business write + outbox row commit atomically.
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.counter.update({ where: { id }, data: updateData })
        await logDeterministicOutcome('Counter', id, 'update', row, null, { tx })
        return row
      })

      emitEvent('counter:updated', { agencyId, counterId: id, ...updateData })

      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] Update counter error:', error)
      return c.json({ success: false, error: 'Failed to update counter' }, 500)
    }
  })

  // ── Branch-nested counter routes (used by agency-branches.tsx) ──────
  // These proxy to the same counter logic but use the branch path pattern.

  // GET /api/agency/branches/:branchId/counters — list counters for a branch
  app.get('/api/agency/branches/:branchId/counters', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)
      const branchId = c.req.param('branchId')
      // Ownership first, then filter by branchId only — Counter has NO
      // agencyId column (branchId → Branch → agencyId), so the old
      // `where: { agencyId, branchId }` threw "Unknown argument" and the
      // route 500'd on every call. Same shape as the cloud route
      // (agency.ts GET /branches/:id/counters).
      const branch = await db.branch.findFirst({ where: { id: branchId, agencyId } })
      if (!branch) return c.json({ success: false, error: 'Branch not found' }, 404)
      const counters = await db.counter.findMany({
        where: { branchId },
        orderBy: { name: 'asc' },
      })
      // Dual-key — the UI reads data.counters, the cloud contract is { counters }.
      return c.json({ success: true, counters, data: counters })
    } catch (error) {
      console.error('[LocalAPI] List branch counters error:', error)
      return c.json({ success: false, error: 'Failed to list counters' }, 500)
    }
  })

  // GET /api/agency/branches/:branchId/counters/:counterId — get single counter
  app.get('/api/agency/branches/:branchId/counters/:counterId', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)
      const { counterId } = c.req.param()
      const counter = await db.counter.findUnique({ where: { id: counterId } })
      if (!counter || counter.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Counter not found' }, 404)
      }
      return c.json({ success: true, data: counter })
    } catch (error) {
      console.error('[LocalAPI] Get counter error:', error)
      return c.json({ success: false, error: 'Failed to get counter' }, 500)
    }
  })

  // PUT/PATCH /api/agency/branches/:branchId/counters/:counterId — update counter
  for (const method of ['put', 'patch']) {
    app[method]('/api/agency/branches/:branchId/counters/:counterId', authMiddleware, async (c) => {
      try {
        const agencyId = sessionUser.agencyId
        if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)
        const { counterId } = c.req.param()
        const body = await c.req.json()
        const existing = await db.counter.findUnique({ where: { id: counterId } })
        if (!existing || existing.agencyId !== agencyId) {
          return c.json({ success: false, error: 'Counter not found' }, 404)
        }
        const allowedFields = ['name', 'branchId', 'isActive', 'prefix']
        const updateData = {}
        for (const field of allowedFields) {
          if (body[field] !== undefined) updateData[field] = body[field]
        }
        // Part Q: business write + outbox row commit atomically.
        const updated = await withOutboxTransaction(async (tx) => {
          const row = await tx.counter.update({ where: { id: counterId }, data: updateData })
          await logDeterministicOutcome('Counter', counterId, 'update', row, null, { tx })
          return row
        })
        emitEvent('counter:updated', { agencyId, counterId, ...updateData })
        return c.json({ success: true, data: updated })
      } catch (error) {
        console.error('[LocalAPI] Update branch counter error:', error)
        return c.json({ success: false, error: 'Failed to update counter' }, 500)
      }
    })
  }

  // DELETE /api/agency/branches/:branchId/counters/:counterId — delete counter
  app.delete('/api/agency/branches/:branchId/counters/:counterId', authMiddleware, async (c) => {
    try {
      // Task 37-a: resolve like the sibling branch routes (query only — no body).
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)
      const { counterId } = c.req.param()
      const existing = await db.counter.findUnique({ where: { id: counterId } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Counter not found' }, 404)
      }
      // Part Q: business write + outbox row commit atomically.
      await withOutboxTransaction(async (tx) => {
        await tx.counter.delete({ where: { id: counterId } })
        await logDeterministicOutcome('Counter', counterId, 'delete', {}, null, { tx })
      })
      emitEvent('counter:deleted', { agencyId, counterId })
      return c.json({ success: true, data: { id: counterId, deleted: true } })
    } catch (error) {
      console.error('[LocalAPI] Delete branch counter error:', error)
      return c.json({ success: false, error: 'Failed to delete counter' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 6b. STAFF AUTHORITY + COUNTER OCCUPATION (Task 37-d — mirrors the cloud
  //     2-tier authority contract; the parallel cloud task implements the
  //     same endpoints against the same shapes).
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/agency/my-authority — the caller's effective authority for the
  // agency. Owner (role AGENCY_OWNER / SUPER_ADMIN / agency.ownerId match)
  // → isOwner true, role 'OWNER', staffId null, ALL permissions true.
  // Staff → the ACTIVE AgencyStaff row resolved by (userId, agencyId) with
  // the normalized boolean permission columns. No agency / no staff row →
  // role null + all-false permissions (the honest "no authority" answer).
  app.get('/api/agency/my-authority', authMiddleware, async (c) => {
    try {
      const noPermissions = {}
      for (const key of STAFF_PERMISSION_KEYS) noPermissions[key] = false
      const ctx = await resolveAuthorityContext(c.req.query('agencyId'))
      if (!ctx) {
        return c.json({
          success: true,
          agencyId: null,
          isOwner: false,
          role: null,
          staffId: null,
          branchId: null,
          permissions: noPermissions,
        })
      }
      return c.json({
        success: true,
        agencyId: ctx.agencyId,
        isOwner: ctx.isOwner,
        role: ctx.role,
        staffId: ctx.staffId,
        branchId: ctx.branchId || null,
        permissions: ctx.permissions,
      })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/my-authority error:', error)
      return c.json({ success: false, error: 'Failed to resolve authority' }, 500)
    }
  })

  // POST /api/agency/counters/:counterId/occupy — claim a service counter.
  // Contract: the counter must belong to the caller's agency (validated via
  // counter.branch.agencyId — Counter has NO agencyId column, join through
  // Branch). If Counter.staffId points at ANOTHER ACTIVE staff row → 409
  // COUNTER_OCCUPIED. Staff callers claim with their own AgencyStaff.id;
  // owners set occupiedAt only (staffId untouched). Persisted through the
  // SAME outbox pattern as the counter PATCH routes so the occupation
  // replays deterministically to the cloud.
  app.post('/api/agency/counters/:counterId/occupy', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const gate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageQueue')
      if (!gate.ok) return c.json(gate.body, gate.status)
      const { ctx } = gate

      const counterId = c.req.param('counterId')
      const counter = await db.counter.findUnique({
        where: { id: counterId },
        include: { branch: true },
      })
      if (!counter || !counter.branch || counter.branch.agencyId !== ctx.agencyId) {
        return c.json({ success: false, error: 'Counter not found' }, 404)
      }

      // Occupied by ANOTHER ACTIVE staff row → 409. A stale holder row
      // (deleted or deactivated) does not block a fresh occupation.
      if (counter.staffId && counter.staffId !== ctx.staffId) {
        const holder = await db.agencyStaff.findUnique({ where: { id: counter.staffId } }).catch(() => null)
        if (holder && holder.isActive) {
          return c.json({ success: false, error: 'COUNTER_OCCUPIED' }, 409)
        }
      }

      const now = new Date()
      const counterUpdated = await withOutboxTransaction(async (tx) => {
        const data = ctx.isOwner ? { occupiedAt: now } : { staffId: ctx.staffId, occupiedAt: now }
        let row
        try {
          row = await tx.counter.update({ where: { id: counterId }, data })
        } catch (err) {
          // Transition window: a stale generated client without occupiedAt.
          if (!isUnknownColumnError(err, NEW_COUNTER_COLUMNS)) throw err
          console.warn('[LocalAPI] occupy: local Prisma client lacks occupiedAt — writing staffId only (non-fatal)')
          row = await tx.counter.update({
            where: { id: counterId },
            data: ctx.isOwner ? {} : { staffId: ctx.staffId },
          })
        }
        await logDeterministicOutcome('Counter', counterId, 'update', row, null, { tx })
        return row
      })

      emitEvent('counter:occupied', {
        agencyId: ctx.agencyId,
        counterId,
        staffId: counterUpdated.staffId,
        occupiedAt: counterUpdated.occupiedAt || now,
        byOwner: ctx.isOwner,
      })
      // 0.6.89 — QUEUE event: LAN desk occupied (local write + outbox row).
      require('./lib/queue-event').queueEvent(
        'counter_claimed',
        'LAN counter occupied: ' + (counter.name || counterId),
        {
          agencyId: ctx.agencyId,
          counterId,
          counterName: counter.name || undefined,
          counterNumber: counter.number,
          branchId: counter.branchId || undefined,
          staffId: counterUpdated.staffId || undefined,
        },
      )
      return c.json({ success: true, counter: counterUpdated })
    } catch (error) {
      console.error('[LocalAPI] Occupy counter error:', error)
      return c.json({ success: false, error: 'Failed to occupy counter' }, 500)
    }
  })

  // POST /api/agency/counters/:counterId/release — free a service counter.
  // Staff may release only their own occupation (a counter held by ANOTHER
  // ACTIVE staff row → 409 COUNTER_OCCUPIED); an owner may release ANY
  // counter of the agency (clearing its staffId too — otherwise a staff-held
  // counter could never be freed). staffId is cleared only when it was the
  // caller's own row (or the caller is an owner); occupiedAt = null always.
  // Same outbox pattern as occupy.
  app.post('/api/agency/counters/:counterId/release', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const gate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageQueue')
      if (!gate.ok) return c.json(gate.body, gate.status)
      const { ctx } = gate

      const counterId = c.req.param('counterId')
      const counter = await db.counter.findUnique({
        where: { id: counterId },
        include: { branch: true },
      })
      if (!counter || !counter.branch || counter.branch.agencyId !== ctx.agencyId) {
        return c.json({ success: false, error: 'Counter not found' }, 404)
      }

      if (!ctx.isOwner && counter.staffId && counter.staffId !== ctx.staffId) {
        const holder = await db.agencyStaff.findUnique({ where: { id: counter.staffId } }).catch(() => null)
        if (holder && holder.isActive) {
          return c.json({ success: false, error: 'COUNTER_OCCUPIED' }, 409)
        }
      }

      const counterUpdated = await withOutboxTransaction(async (tx) => {
        const data = { occupiedAt: null }
        if (ctx.isOwner || counter.staffId === ctx.staffId) data.staffId = null
        let row
        try {
          row = await tx.counter.update({ where: { id: counterId }, data })
        } catch (err) {
          // Transition window: a stale generated client without occupiedAt.
          if (!isUnknownColumnError(err, NEW_COUNTER_COLUMNS)) throw err
          console.warn('[LocalAPI] release: local Prisma client lacks occupiedAt — clearing staffId only (non-fatal)')
          row = await tx.counter.update({
            where: { id: counterId },
            data: data.staffId !== undefined ? { staffId: data.staffId } : {},
          })
        }
        await logDeterministicOutcome('Counter', counterId, 'update', row, null, { tx })
        return row
      })

      emitEvent('counter:released', { agencyId: ctx.agencyId, counterId, staffId: counterUpdated.staffId })
      // 0.6.89 — QUEUE event: LAN desk released (local write + outbox row).
      require('./lib/queue-event').queueEvent(
        'counter_released',
        'LAN counter released: ' + (counter.name || counterId),
        {
          agencyId: ctx.agencyId,
          counterId,
          counterName: counter.name || undefined,
          counterNumber: counter.number,
          branchId: counter.branchId || undefined,
        },
      )
      return c.json({ success: true, counter: counterUpdated })
    } catch (error) {
      console.error('[LocalAPI] Release counter error:', error)
      return c.json({ success: false, error: 'Failed to release counter' }, 500)
    }
  })

  // ── Counter CONTROL lease (r21-8 desktop parity — mirrors cloud agency.ts) ──
  // claim/heartbeat/release-mine/request-control/approve/reject/assign.
  // The control columns (controlledByUserId/controlledByStaffId/controlClaimedAt/
  // controlHeartbeatAt) are the lease; staffId/occupiedAt stay mirrored for
  // back-compat with the older occupation semantics. The lease TTL (3min) and
  // the 60s request-control auto-claim window are enforced by the local
  // sweeper started next to the file-sync worker in startLocalApi().
  // NOTE: heartbeats intentionally bypass the outbox (pure runtime lease state;
  // replaying them to the cloud would flood _pending_mutations every minute).
  const CONTROL_COUNTER_COLUMNS = ['controlledByUserId', 'controlledByStaffId', 'controlClaimedAt', 'controlHeartbeatAt']
  const CONTROL_TTL_MS = 3 * 60 * 1000
  const CONTROL_REQUEST_WINDOW_MS = 60 * 1000

  async function loadAgencyCounter(counterId, agencyId) {
    const counter = await db.counter.findUnique({ where: { id: counterId }, include: { branch: true } }).catch(() => null)
    if (!counter || !counter.branch || counter.branch.agencyId !== agencyId) return null
    return counter
  }

  async function resolveControlHolderName(counter) {
    if (!counter.controlledByUserId) return null
    if (counter.controlledByStaffId) {
      const staffRow = await db.agencyStaff.findUnique({ where: { id: counter.controlledByStaffId }, include: { user: true } }).catch(() => null)
      if (staffRow && staffRow.user && staffRow.user.name) return staffRow.user.name
    }
    const user = await db.user.findUnique({ where: { id: counter.controlledByUserId } }).catch(() => null)
    return (user && user.name) || counter.controlledByUserId
  }

  // Writes the control lease (+ back-compat mirrors). Falls back to the legacy
  // columns when the generated client predates v13 (same guard pattern as occupy).
  async function applyCounterControl(counterId, agencyId, opts) {
    const { toUserId, toStaffId, isBoss, forced } = opts
    const now = new Date()
    return withOutboxTransaction(async (tx) => {
      const data = {
        controlledByUserId: toUserId,
        controlledByStaffId: toStaffId,
        controlClaimedAt: now,
        controlHeartbeatAt: now,
        occupiedAt: now,
      }
      if (toStaffId) data.staffId = toStaffId
      let row
      try {
        row = await tx.counter.update({ where: { id: counterId }, data })
      } catch (err) {
        if (!isUnknownColumnError(err, CONTROL_COUNTER_COLUMNS)) throw err
        console.warn('[LocalAPI] counter control: stale client without control columns — mirroring occupation only (non-fatal)')
        const legacy = { occupiedAt: now }
        if (toStaffId) legacy.staffId = toStaffId
        row = await tx.counter.update({ where: { id: counterId }, data: legacy })
      }
      await logDeterministicOutcome('Counter', counterId, 'update', row, null, { tx })
      return { row, forced, isBoss, at: now }
    })
  }

  // Clears the control lease (+ mirrors) regardless of which generation of
  // columns the local client knows about.
  async function clearCounterControl(counter) {
    return withOutboxTransaction(async (tx) => {
      const data = { controlledByUserId: null, controlledByStaffId: null, controlClaimedAt: null, controlHeartbeatAt: null, occupiedAt: null }
      if (counter.controlledByStaffId || counter.staffId) data.staffId = null
      let row
      try {
        row = await tx.counter.update({ where: { id: counter.id }, data })
      } catch (err) {
        if (!isUnknownColumnError(err, CONTROL_COUNTER_COLUMNS)) throw err
        row = await tx.counter.update({ where: { id: counter.id }, data: { occupiedAt: null, staffId: null } })
      }
      await logDeterministicOutcome('Counter', counter.id, 'update', row, null, { tx })
      return row
    })
  }

  // POST /api/agency/counters/:counterId/claim — atomic control claim.
  // Free → claim; held by the caller → idempotent re-stamp; held by someone
  // else → 409 COUNTER_CONTROLLED with the holder name (the web console then
  // offers request-control / forced-assign). Owners + SUPER_ADMIN force-claim.
  app.post('/api/agency/counters/:counterId/claim', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const gate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageQueue')
      if (!gate.ok) return c.json(gate.body, gate.status)
      const { ctx } = gate
      const isBoss = ctx.isOwner || sessionUser.role === 'SUPER_ADMIN'

      const counter = await loadAgencyCounter(c.req.param('counterId'), ctx.agencyId)
      if (!counter) return c.json({ success: false, error: 'Counter not found' }, 404)

      const held = !!counter.controlledByUserId
      if (held && counter.controlledByUserId !== sessionUser.id && !isBoss) {
        const holderName = await resolveControlHolderName(counter)
        return c.json({ success: false, error: 'COUNTER_CONTROLLED', holderName: holderName || 'staff' }, 409)
      }

      const forced = held && counter.controlledByUserId !== sessionUser.id
      const { row } = await applyCounterControl(counter.id, ctx.agencyId, {
        toUserId: sessionUser.id,
        toStaffId: ctx.isOwner ? null : ctx.staffId,
        isBoss,
        forced,
      })
      // 0.6.77 — mirror the cloud: tell the DISPLACED holder immediately on a
      // forced takeover so its console demotes to the loss banner instead of
      // discovering the loss at its next heartbeat (≤60s).
      if (forced) {
        const holderName = await resolveControlHolderName(counter)
        emitEvent('counter:lost', {
          agencyId: ctx.agencyId,
          counterId: counter.id,
          counterName: row.name || counter.name,
          counterNumber: counter.number,
          reason: 'FORCED_TRANSFER',
          previousController: {
            userId: counter.controlledByUserId,
            name: holderName || null,
          },
        })
      }
      emitEvent('counter:claimed', {
        agencyId: ctx.agencyId,
        counterId: counter.id,
        counterName: row.name || counter.name,
        counterNumber: counter.number,
        userId: sessionUser.id,
        assigned: forced,
      })
      // 0.6.89 — QUEUE event: LAN counter control claimed (forced = takeover).
      require('./lib/queue-event').queueEvent(
        'counter_claimed',
        'LAN counter control claimed: ' + (row.name || counter.name || counter.id) + (forced ? ' (forced takeover)' : ''),
        {
          agencyId: ctx.agencyId,
          counterId: counter.id,
          counterName: row.name || counter.name || undefined,
          counterNumber: counter.number,
          branchId: counter.branchId || undefined,
          userId: sessionUser.id,
        },
      )
      return c.json({ success: true, counter: row })
    } catch (error) {
      console.error('[LocalAPI] Claim counter error:', error)
      return c.json({ success: false, error: 'Failed to claim counter' }, 500)
    }
  })

  // POST /api/agency/counters/:counterId/heartbeat — renew the 3min lease.
  // Local-only write (no outbox). 403 COUNTER_CONTROL_LOST when the caller no
  // longer controls the counter so the console drops back to the claim screen.
  app.post('/api/agency/counters/:counterId/heartbeat', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const gate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageQueue')
      if (!gate.ok) return c.json(gate.body, gate.status)
      const { ctx } = gate
      const counter = await loadAgencyCounter(c.req.param('counterId'), ctx.agencyId)
      if (!counter) return c.json({ success: false, error: 'Counter not found' }, 404)
      if (counter.controlledByUserId !== sessionUser.id) {
        return c.json({ success: false, error: 'COUNTER_CONTROL_LOST' }, 403)
      }
      try {
        await db.counter.update({ where: { id: counter.id }, data: { controlHeartbeatAt: new Date() } })
      } catch (err) {
        if (!isUnknownColumnError(err, CONTROL_COUNTER_COLUMNS)) throw err
      }
      return c.json({ success: true, ok: true })
    } catch (error) {
      console.error('[LocalAPI] Counter heartbeat error:', error)
      return c.json({ success: false, error: 'Failed to heartbeat counter' }, 500)
    }
  })

  // POST /api/agency/counters/release-mine — release EVERY counter the caller
  // controls. Powers logout/pagehide/before-quit; must never require anything
  // beyond authentication.
  app.post('/api/agency/counters/release-mine', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const gate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageQueue')
      if (!gate.ok) return c.json(gate.body, gate.status)
      const { ctx } = gate
      const counters = await db.counter.findMany({ where: { controlledByUserId: sessionUser.id }, include: { branch: true } }).catch(() => [])
      const mine = (counters || []).filter((row) => row.branch && row.branch.agencyId === ctx.agencyId)
      for (const counter of mine) {
        await clearCounterControl(counter).catch((err) => {
          if (!isUnknownColumnError(err, CONTROL_COUNTER_COLUMNS)) throw err
        })
        emitEvent('counter:released', {
          agencyId: ctx.agencyId,
          counterId: counter.id,
          counterName: counter.name,
          counterNumber: counter.number,
          userId: sessionUser.id,
        })
      }
      return c.json({ success: true, released: mine.length })
    } catch (error) {
      console.error('[LocalAPI] Release-mine error:', error)
      return c.json({ success: false, error: 'Failed to release counters' }, 500)
    }
  })

  // POST /api/agency/counters/:counterId/request-control — takeover request.
  // A free counter is claimed outright (claimed:true); a held counter spawns a
  // CounterControlRequest with a 60s window; the current holder approves or the
  // sweeper auto-transfers on expiry (while the requester is still a member).
  app.post('/api/agency/counters/:counterId/request-control', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const gate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageQueue')
      if (!gate.ok) return c.json(gate.body, gate.status)
      const { ctx } = gate
      const counter = await loadAgencyCounter(c.req.param('counterId'), ctx.agencyId)
      if (!counter) return c.json({ success: false, error: 'Counter not found' }, 404)

      if (!counter.controlledByUserId || counter.controlledByUserId === sessionUser.id) {
        const { row } = await applyCounterControl(counter.id, ctx.agencyId, {
          toUserId: sessionUser.id,
          toStaffId: ctx.isOwner ? null : ctx.staffId,
          isBoss: ctx.isOwner || sessionUser.role === 'SUPER_ADMIN',
          forced: false,
        })
        emitEvent('counter:claimed', { agencyId: ctx.agencyId, counterId: counter.id, counterName: row.name || counter.name, counterNumber: counter.number, userId: sessionUser.id })
        // 0.6.89 — QUEUE event: free counter claimed outright on request-control.
        require('./lib/queue-event').queueEvent(
          'counter_claimed',
          'LAN counter claimed: ' + (row.name || counter.name || counter.id),
          {
            agencyId: ctx.agencyId,
            counterId: counter.id,
            counterName: row.name || counter.name || undefined,
            counterNumber: counter.number,
            branchId: counter.branchId || undefined,
            userId: sessionUser.id,
          },
        )
        return c.json({ success: true, claimed: true, counter: row })
      }

      const now = new Date()
      const expiresAt = new Date(now.getTime() + CONTROL_REQUEST_WINDOW_MS)
      const request = await db.counterControlRequest.create({
        data: {
          counterId: counter.id,
          agencyId: ctx.agencyId,
          fromUserId: sessionUser.id,
          fromStaffId: ctx.isOwner ? null : ctx.staffId,
          requestedAt: now,
          expiresAt,
          status: 'PENDING',
        },
      })
      emitEvent('counter:request-created', {
        agencyId: ctx.agencyId,
        counterId: counter.id,
        counterName: counter.name,
        counterNumber: counter.number,
        requestId: request.id,
        fromUserId: sessionUser.id,
        expiresAt: expiresAt.toISOString(),
      })
      // 0.6.89 — QUEUE event: takeover request created (held counter).
      require('./lib/queue-event').queueEvent(
        'counter_control_requested',
        'LAN counter control requested: ' + (counter.name || counter.id),
        {
          agencyId: ctx.agencyId,
          counterId: counter.id,
          counterName: counter.name || undefined,
          counterNumber: counter.number,
          branchId: counter.branchId || undefined,
          requestId: request.id,
          userId: sessionUser.id,
        },
      )
      return c.json({ success: true, requestId: request.id, expiresAt: expiresAt.toISOString() })
    } catch (error) {
      console.error('[LocalAPI] Request-control error:', error)
      return c.json({ success: false, error: 'Failed to request counter control' }, 500)
    }
  })

  // POST /api/agency/counters/requests/:requestId/approve|reject — the current
  // holder (or an owner) resolves a pending takeover request. Approve transfers
  // the lease to the requester immediately.
  const resolveCounterControlRequest = (approve) => async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const gate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageQueue')
      if (!gate.ok) return c.json(gate.body, gate.status)
      const { ctx } = gate
      const isBoss = ctx.isOwner || sessionUser.role === 'SUPER_ADMIN'

      const request = await db.counterControlRequest.findUnique({ where: { id: c.req.param('requestId') } }).catch(() => null)
      if (!request || request.agencyId !== ctx.agencyId) return c.json({ success: false, error: 'Request not found' }, 404)
      if (request.status !== 'PENDING') return c.json({ success: false, error: 'REQUEST_ALREADY_RESOLVED' }, 409)

      const counter = await loadAgencyCounter(request.counterId, ctx.agencyId)
      if (!counter) return c.json({ success: false, error: 'Counter not found' }, 404)
      if (!isBoss && counter.controlledByUserId !== sessionUser.id) {
        return c.json({ success: false, error: 'NOT_COUNTER_CONTROLLER' }, 403)
      }

      if (!approve) {
        await db.counterControlRequest.update({ where: { id: request.id }, data: { status: 'REJECTED', resolvedByUserId: sessionUser.id, resolvedAt: new Date() } })
        emitEvent('counter:request-rejected', { agencyId: ctx.agencyId, counterId: counter.id, counterName: counter.name, counterNumber: counter.number, requestId: request.id })
        // 0.6.89 — QUEUE event: takeover request rejected by the holder/owner.
        require('./lib/queue-event').queueEvent(
          'counter_control_rejected',
          'LAN counter control request rejected: ' + (counter.name || counter.id),
          {
            agencyId: ctx.agencyId,
            counterId: counter.id,
            counterName: counter.name || undefined,
            counterNumber: counter.number,
            requestId: request.id,
          },
        )
        return c.json({ success: true })
      }

      await applyCounterControl(counter.id, ctx.agencyId, {
        toUserId: request.fromUserId,
        toStaffId: request.fromStaffId,
        isBoss: true,
        forced: false,
      })
      await db.counterControlRequest.update({ where: { id: request.id }, data: { status: 'APPROVED', resolvedByUserId: sessionUser.id, resolvedAt: new Date() } })
      emitEvent('counter:request-approved', { agencyId: ctx.agencyId, counterId: counter.id, counterName: counter.name, counterNumber: counter.number, requestId: request.id, toUserId: request.fromUserId })
      // 0.6.89 — QUEUE event: takeover approved — lease moved to the requester.
      require('./lib/queue-event').queueEvent(
        'counter_control_approved',
        'LAN counter control approved: ' + (counter.name || counter.id),
        {
          agencyId: ctx.agencyId,
          counterId: counter.id,
          counterName: counter.name || undefined,
          counterNumber: counter.number,
          requestId: request.id,
          toUserId: request.fromUserId || undefined,
        },
      )
      return c.json({ success: true })
    } catch (error) {
      console.error('[LocalAPI] Resolve control request error:', error)
      return c.json({ success: false, error: 'Failed to resolve request' }, 500)
    }
  }
  app.post('/api/agency/counters/requests/:requestId/approve', authMiddleware, resolveCounterControlRequest(true))
  app.post('/api/agency/counters/requests/:requestId/reject', authMiddleware, resolveCounterControlRequest(false))

  // POST /api/agency/counters/:counterId/assign — OWNER force-grant of the
  // control lease to any agency member (body {userId}).
  app.post('/api/agency/counters/:counterId/assign', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const gate = await checkAgencyOwnerOnly(c.req.query('agencyId') || body.agencyId)
      if (!gate.ok) return c.json(gate.body, gate.status)
      const { ctx } = gate
      const targetUserId = body.userId
      if (!targetUserId) return c.json({ success: false, error: 'userId required' }, 400)

      const counter = await loadAgencyCounter(c.req.param('counterId'), ctx.agencyId)
      if (!counter) return c.json({ success: false, error: 'Counter not found' }, 404)

      const staffRow = await db.agencyStaff.findFirst({ where: { userId: targetUserId, agencyId: ctx.agencyId, isActive: true } }).catch(() => null)
      await applyCounterControl(counter.id, ctx.agencyId, {
        toUserId: targetUserId,
        toStaffId: staffRow ? staffRow.id : null,
        isBoss: true,
        forced: !!counter.controlledByUserId && counter.controlledByUserId !== targetUserId,
      })
      emitEvent('counter:claimed', { agencyId: ctx.agencyId, counterId: counter.id, counterName: counter.name, counterNumber: counter.number, userId: targetUserId, assigned: true })
      // 0.6.89 — QUEUE event: owner force-granted the control lease.
      require('./lib/queue-event').queueEvent(
        'counter_assigned',
        'LAN counter assigned: ' + (counter.name || counter.id) + ' → user ' + targetUserId,
        {
          agencyId: ctx.agencyId,
          counterId: counter.id,
          counterName: counter.name || undefined,
          counterNumber: counter.number,
          branchId: counter.branchId || undefined,
          toUserId: targetUserId,
        },
      )
      return c.json({ success: true })
    } catch (error) {
      console.error('[LocalAPI] Assign counter error:', error)
      return c.json({ success: false, error: 'Failed to assign counter' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 7. STAFF (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/agency/staff
  app.get('/api/agency/staff', authMiddleware, async (c) => {
    try {
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      // Cloud contract (apps/api/src/routes/agency.ts GET /staff): rows
      // include the joined user and permissions parsed from JSON, returned
      // as { staff: [...] } — the settings UI reads data.staff.
      const staffList = await db.agencyStaff.findMany({
        where: { agencyId },
        include: {
          user: {
            select: { id: true, username: true, fullName: true, role: true, isActive: true },
          },
        },
        orderBy: { joinedAt: 'desc' },
      })

      const staffWithPermissions = staffList.map((s) => {
        let permissions = {}
        try { permissions = s.permissions ? JSON.parse(s.permissions) : {} } catch { permissions = {} }
        return { ...s, permissions }
      })

      return c.json({ success: true, staff: staffWithPermissions, data: staffWithPermissions })
    } catch (error) {
      console.error('[LocalAPI] List staff error:', error)
      return c.json({ success: false, error: 'Failed to list staff' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 8. RESERVATIONS (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/reservations — list with filters
  app.get('/api/reservations', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const { take, skip } = parsePagination(c)
      const status = c.req.query('status')
      const serviceId = c.req.query('serviceId')
      const branchId = c.req.query('branchId')
      const dateFrom = c.req.query('dateFrom')
      const dateTo = c.req.query('dateTo')

      const where = { agencyId }
      if (status) where.status = status
      if (serviceId) where.serviceId = serviceId
      // branchId filter removed — Reservation has no branchId field

      // Date range filters
      if (dateFrom || dateTo) {
        where.joinedAt = {}
        if (dateFrom) where.joinedAt.gte = new Date(dateFrom).getTime()
        if (dateTo) where.joinedAt.lte = new Date(dateTo).getTime()
      }

      const [reservations, total] = await Promise.all([
        db.reservation.findMany({
          where,
          orderBy: { joinedAt: 'desc' },
          take,
          skip,
        }),
        db.reservation.count({ where }),
      ])

      return c.json({ success: true, data: reservations, total })
    } catch (error) {
      console.error('[LocalAPI] List reservations error:', error)
      return c.json({ success: false, error: 'Failed to list reservations' }, 500)
    }
  })

  // GET /api/reservations/history — the customer's completed-reservation
  // history (Task 31-C, BUG 4: the route did not exist locally and every
  // desktop History tap 404'd). Mirrors the cloud contract
  // (apps/api/src/routes/reservations.ts GET /history): scoped by the SESSION
  // user — the ?userId= query param is ignored — with terminal statuses only,
  // agency + service joins, localized logo, and { reservations, total,
  // limit, offset } pagination. An empty history renders as an empty list
  // (200), never an error.
  app.get('/api/reservations/history', authMiddleware, async (c) => {
    try {
      const userId = sessionUser.id
      const parsedLimit = parseInt(c.req.query('limit') || '20', 10)
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 100) : 20
      const parsedOffset = parseInt(c.req.query('offset') || '0', 10)
      const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0

      const completedStatuses = ['COMPLETED', 'CANCELLED', 'NO_SHOW', 'SERVED']
      const where = { userId, status: { in: completedStatuses } }

      const [reservations, total] = await Promise.all([
        db.reservation.findMany({
          where,
          include: {
            agency: { select: { id: true, name: true, nameFr: true, nameAr: true, customCode: true, category: true, logoUrl: true } },
            service: { select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
          },
          orderBy: { joinedAt: 'desc' },
          take: limit,
          skip: offset,
        }),
        db.reservation.count({ where }),
      ])

      // Same field projection as the cloud route; the agency logo is
      // localized to the local file store when the blob is on this device
      // so history rows render offline.
      const mappedReservations = await Promise.all(reservations.map(async (r) => ({
        id: r.id,
        userId: r.userId,
        agencyId: r.agencyId,
        serviceId: r.serviceId,
        queueNumber: r.queueNumber,
        displayNumber: r.displayNumber,
        status: r.status,
        estimatedWait: r.estimatedWait,
        reservedDate: r.reservedDate,
        joinedAt: r.joinedAt,
        calledAt: r.calledAt,
        completedAt: r.completedAt,
        cancelledAt: r.cancelledAt,
        rating: r.rating,
        feedback: r.feedback ?? null,
        ratedAt: r.ratedAt ?? null,
        agency: r.agency ? { ...r.agency, logoUrl: await localizeFileUrl(r.agency.logoUrl) } : null,
        service: r.service,
      })))

      return c.json({ success: true, reservations: mappedReservations, total, limit, offset })
    } catch (error) {
      console.error('[LocalAPI] Reservation history error:', error)
      return c.json({ success: false, error: 'Failed to load reservation history' }, 500)
    }
  })

  // ─── 0.6.108 — POST /api/reservations/import-walk-in (OFFLINE QR import) ───
  // LAN-direct counterpart of the cloud POST /api/reservations/import-walk-in:
  // a customer phone on the branch WiFi scans the kiosk ticket QR
  // (?claim=<importToken>) and imports the walk-in ticket into THEIR account
  // WITHOUT any cloud dependency — the write lands in the local SQLite mirror
  // and reaches the cloud through the deterministic outbox when online.
  //
  // Auth: the phone presents its CLOUD session JWT (apiClient Bearer header).
  // It is verified FULLY OFFLINE with verifyCustomerSessionJwtOffline()
  // (HS256 + NEXTAUTH_SECRET — the desktop already holds that secret). The
  // desktop's own session token also works (staff-assisted import).
  //
  // Import-token acceptance ladder (parity with the cloud route):
  //   a) strict HMAC QR token + not expired → reservation by payload id;
  //   b) otherwise EXACT STORED-TOKEN match (covers expired-but-stored HMAC
  //      tokens and legacy raw tokens) → reservation by importToken.
  // Guards mirror the cloud: isWalkIn, exact token match, not already linked,
  // status still WAITING.
  //
  // Realtime: queue:updated { action: 'walk_in_imported' } +
  // reservation:updated are broadcast on the LOCAL realtime layer so the
  // desktop full-screen display refreshes INSTANTLY (sub-second, LAN-direct).
  app.post('/api/reservations/import-walk-in', async (c) => {
    try {
      // ── Auth: offline customer JWT first, then the desktop session token ──
      const presented =
        c.req.header('Authorization')?.replace('Bearer ', '') ||
        c.req.header('X-Local-Token') ||
        c.req.query('token') ||
        ''
      if (!presented) {
        return c.json({ success: false, error: 'Authentication required', code: 'AUTH_NO_TOKEN' }, 401)
      }

      let importer = null
      const jwtClaims = verifyCustomerSessionJwtOffline(presented)
      if (jwtClaims) {
        importer = {
          id: jwtClaims.id,
          username: jwtClaims.username || '',
          fullName: jwtClaims.fullName || jwtClaims.username || 'Customer',
          role: jwtClaims.role || 'CUSTOMER',
        }
      } else if (sessionToken && sessionUser) {
        // Desktop session fallback (timing-safe, same as requireAuth)
        const expectedBuf = Buffer.from(sessionToken, 'utf-8')
        const providedBuf = Buffer.from(presented, 'utf-8')
        const ok =
          expectedBuf.length === providedBuf.length &&
          timingSafeEqual(expectedBuf, providedBuf)
        if (ok) {
          importer = {
            id: sessionUser.id,
            username: sessionUser.username || '',
            fullName: sessionUser.fullName || sessionUser.username || 'Staff',
            role: sessionUser.role || 'STAFF',
          }
        }
      }
      if (!importer) {
        return c.json({ success: false, error: 'Authentication required', code: 'AUTH_TOKEN_MISMATCH' }, 401)
      }

      const body = await c.req.json().catch(() => ({}))
      const token = typeof body?.token === 'string' ? body.token.trim() : ''
      if (!token) {
        return c.json({ success: false, error: 'Token is required' }, 400)
      }

      if (!db) {
        return c.json({ success: false, error: 'Local database not ready', code: 'DB_NOT_READY' }, 503)
      }

      // ── Import-token acceptance ladder (cloud parity, offline) ───────────
      const verifyImportTokenHmac = (t) => {
        try {
          const [encodedPayload, signature] = String(t).split('.')
          if (!encodedPayload || !signature) return null
          const payloadStr = Buffer.from(encodedPayload, 'base64url').toString('utf8')
          const secret = effectiveJwtSecret()
          const expectedSig = createHmac('sha256', secret).update(payloadStr).digest('hex')
          const a = Buffer.from(expectedSig, 'utf8')
          const b = Buffer.from(signature, 'utf8')
          if (a.length !== b.length || !timingSafeEqual(a, b)) return null
          return JSON.parse(payloadStr)
        } catch {
          return null
        }
      }
      const hmacPayload = verifyImportTokenHmac(token)

      const reservation = hmacPayload
        ? await db.reservation.findUnique({ where: { id: hmacPayload.reservationId } })
        : await db.reservation.findFirst({ where: { importToken: token } })

      if (!reservation) {
        return c.json({ success: false, error: 'Invalid or expired QR token' }, 400)
      }
      if (!reservation.isWalkIn) {
        return c.json({ success: false, error: 'This QR is not for a walk-in reservation' }, 400)
      }
      if (reservation.importToken !== token) {
        return c.json({ success: false, error: 'Token does not match this reservation' }, 400)
      }
      if (reservation.userId) {
        return c.json({
          success: false,
          error: 'already_linked',
          message: 'This ticket is already linked to an account',
          reservation: {
            id: reservation.id,
            displayNumber: reservation.displayNumber,
            status: reservation.status,
            queueNumber: reservation.queueNumber,
          },
        }, 409)
      }
      if (reservation.status !== 'WAITING') {
        return c.json({ success: false, error: `Reservation status '${reservation.status}' cannot be imported` }, 400)
      }

      // ── Link the ticket to the importer's account (outbox-atomic) ────────
      const nowDate = new Date()
      const updateData = {
        userId: importer.id,
        walkInCustomerName: importer.fullName,
        qrClaimedAt: nowDate,
      }
      const updatedReservation = await withOutboxTransaction(async (tx) => {
        const row = await tx.reservation.update({
          where: { id: reservation.id },
          data: updateData,
        })
        // Deterministic outcome row is atomic with the state change — the
        // sync engine replays this update to the cloud when online.
        await logDeterministicOutcome('Reservation', reservation.id, 'update', { ...reservation, ...updateData }, null, { tx })
        return row
      })

      // ── INSTANT local realtime → desktop full-screen refreshes sub-second ──
      const importEvent = {
        agencyId: reservation.agencyId,
        reservationId: reservation.id,
        userId: importer.id,
        displayNumber: reservation.displayNumber,
        customerName: importer.fullName,
        action: 'walk_in_imported',
        reservation: updatedReservation,
      }
      emitEvent('queue:updated', importEvent)
      localRealtime.broadcastLocalRealtime('queue:updated', importEvent)
      emitEvent('reservation:updated', {
        agencyId: reservation.agencyId,
        reservationId: reservation.id,
        status: reservation.status,
        importedByUser: true,
        userId: importer.id,
      })
      localRealtime.broadcastLocalRealtime('reservation:updated', {
        agencyId: reservation.agencyId,
        reservationId: reservation.id,
        status: reservation.status,
        importedByUser: true,
        userId: importer.id,
      })

      // Queue event trail — local import (the cloud logs its own copy when
      // the outbox update lands there).
      try {
        require('./lib/queue-event').queueEvent(
          'ticket_imported',
          'Walk-in ticket ' + (reservation.displayNumber || '?') + ' imported to customer account (LAN)',
          {
            agencyId: reservation.agencyId,
            serviceId: reservation.serviceId,
            ticketId: reservation.id,
            ticketNumber: reservation.displayNumber,
            source: 'import',
            status: reservation.status,
            userId: importer.id,
          },
        )
      } catch { /* logging must never break the import */ }

      return c.json({
        success: true,
        message: 'Walk-in reservation imported to your queue',
        reservation: {
          id: updatedReservation.id,
          displayNumber: updatedReservation.displayNumber,
          status: updatedReservation.status,
          queueNumber: updatedReservation.queueNumber,
          isWalkIn: true,
          walkInCustomerName: updatedReservation.walkInCustomerName,
          joinedAt: updatedReservation.joinedAt,
        },
      })
    } catch (error) {
      console.error('[LocalAPI] import-walk-in error:', error)
      return c.json({ success: false, error: 'Failed to import walk-in reservation' }, 500)
    }
  })

  // POST /api/reservations — create reservation with auto queue number
  app.post('/api/reservations', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      // Task 37-d: open/paused/full gates — mirror of the cloud join path.
      // A closed or paused queue (or a full one) must never issue tickets.
      const issuanceGate = await checkQueueIssuanceGates(agencyId)
      if (issuanceGate) return c.json(issuanceGate.body, issuanceGate.status)

      const body = await c.req.json()
      const {
        serviceId,
        // branchId removed — Reservation has no branchId,
        userId,
        walkInCustomerName,
        preferredTime,
        fixedTimeEnabled,
        estimatedWait,
        isWalkIn,
      } = body

      if (!serviceId) {
        return c.json({ success: false, error: 'serviceId is required' }, 400)
      }

      // Get service prefix
      const service = await db.service.findUnique({ where: { id: serviceId } })
      if (!service || service.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Service not found' }, 404)
      }

      // 0.6.97 audit — the number cursor read MOVED INSIDE the transaction and
      // the whole issuance is serialized by the branch queue write lock: two
      // kiosks (or a kiosk + walk-in counter) issuing at the same instant can
      // no longer both read the same lastIssuedNumber and mint DUPLICATE
      // ticket numbers. The cursor read, the create and the cursor advance
      // commit as one atomic unit.
      const reservation = await withQueueWriteLock(() => withOutboxTransaction(async (tx) => {
        const qsTx = await tx.queueSettings.findFirst({ where: { agencyId } })
        const lastNumber = qsTx?.lastIssuedNumber || 0
        const newNumber = lastNumber + 1
        const servicePrefix = service.prefix || 'A'
        const displayNumber = `${servicePrefix}${String(newNumber).padStart(3, '0')}`

        const created = await tx.reservation.create({
          data: {
            agencyId,
            serviceId,
            // branchId: removed — Reservation has no branchId field
            userId: userId || sessionUser.id,
            queueNumber: newNumber,
            displayNumber,
            status: 'WAITING',
          // position: removed — not a Reservation schema field
            estimatedWait: estimatedWait || 0,
            isWalkIn: !!isWalkIn,
            walkInCustomerName: walkInCustomerName || null,
            preferredTime: preferredTime || null,
            // Prisma 6 rejects Int 0/1 for Boolean fields (field-discovered by
            // Task-15 live repro — the old `? 1 : 0` 500'd every create).
            fixedTimeEnabled: !!fixedTimeEnabled,
          },
        })

        // Update queue settings (same transaction — the counter and the
        // ticket must commit or roll back together)
        if (qsTx) {
          await tx.queueSettings.update({
            where: { id: qsTx.id },
            data: { lastIssuedNumber: newNumber },
          })
        } else {
          await tx.queueSettings.create({
            data: {
              agencyId,
              lastIssuedNumber: newNumber,
              currentServingNumber: 0,
              isPaused: false,
            },
          })
        }

        // Part Q: the outbox row commits ATOMICALLY with the ticket — a crash
        // can no longer produce an issued ticket the cloud never learns about.
        //
        // Round-7 fix: replay as a CANONICAL SYNC_PUSH record-level CREATE,
        // NOT as an HTTP POST replay. The cloud's POST /api/reservations is
        // the CUSTOMER join-queue route — it 403s for AGENCY_OWNER
        // ("Only customers can join queues") and its Zod schema requires
        // agencyId (the local route derives it from the session), so every
        // replayed HTTP row failed permanently (400/403) and locally-issued
        // tickets NEVER reached the cloud. The canonical push applies the
        // exact local record (same id, full data) role-agnostically via
        // POST /api/sync/push — deterministic, idempotent, id-preserving.
        await logDeterministicOutcome('Reservation', created.id, 'create', created, null, { tx })
        return created
      }))

      emitEvent('reservation:created', { agencyId, reservation })
      // 0.6.89 — QUEUE event: LAN customer join created a LOCAL ticket
      // (canonical SYNC_PUSH outbox row → the sync engine replays it; the
      // cloud logs its own copy only when the replay lands).
      require('./lib/queue-event').queueEvent(
        'ticket_created_online',
        'LAN ticket created: ' + reservation.displayNumber + ' (queued for cloud push)',
        {
          agencyId,
          ticketId: reservation.id,
          ticketNumber: reservation.displayNumber,
          serviceId,
          serviceName: service.name,
          source: 'online',
          status: 'WAITING',
        },
      )

      return c.json({ success: true, data: reservation }, 201)
    } catch (error) {
      console.error('[LocalAPI] Create reservation error:', error)
      return c.json({ success: false, error: 'Failed to create reservation' }, 500)
    }
  })

  // PUT /api/reservations/:id — update reservation details
  app.put('/api/reservations/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const id = c.req.param('id')
      const body = await c.req.json()

      // Verify ownership
      const existing = await db.reservation.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      // Only allow certain fields to be updated
      const allowedFields = [
        'serviceId', 'walkInCustomerName', // branchId removed — Reservation has no branchId field
        'preferredTime', 'fixedTimeEnabled', 'estimatedWait',
        'notes',
      ]
      const updateData = {}
      for (const field of allowedFields) {
        if (body[field] !== undefined) {
          updateData[field] = body[field]
        }
      }

      if (Object.keys(updateData).length === 0) {
        return c.json({ success: false, error: 'No valid fields to update' }, 400)
      }

      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.reservation.update({
          where: { id },
          data: updateData,
        })
        // Part Q: outbox row is atomic with the business write.
        await logDeterministicOutcome('Reservation', id, 'update', row, null, { tx })
        return row
      })

      emitEvent('reservation:updated', { agencyId, reservationId: id, ...updateData })

      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] Update reservation error:', error)
      return c.json({ success: false, error: 'Failed to update reservation' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 9. QUEUE OPERATIONS (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/queue/active — waiting + called/serving
  app.get('/api/queue/active', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const branchId = c.req.query('branchId')
      const baseWhere = { agencyId }
      // branchId filter removed — Reservation has no branchId field

      const [waiting, called] = await Promise.all([
        db.reservation.findMany({
          where: { ...baseWhere, status: 'WAITING' },
          orderBy: { joinedAt: 'asc' },
        }),
        db.reservation.findMany({
          where: { ...baseWhere, status: { in: ['CALLED', 'SERVING'] } },
          orderBy: { calledAt: 'asc' },
        }),
      ])

      return c.json({
        success: true,
        data: {
          waiting,
          serving: called.filter((r) => r.status === 'SERVING'),
          called: called.filter((r) => r.status === 'CALLED'),
        },
      })
    } catch (error) {
      console.error('[LocalAPI] Active queue error:', error)
      return c.json({ success: false, error: 'Failed to load active queue' }, 500)
    }
  })

  // GET /api/queue/today — all today's reservations
  app.get('/api/queue/today', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const startMs = todayStartMs()
      const endMs = todayEndMs()

      const reservations = await db.reservation.findMany({
        where: { agencyId, joinedAt: { gte: startMs, lte: endMs } },
        orderBy: { joinedAt: 'desc' },
      })

      return c.json({ success: true, data: reservations, total: reservations.length })
    } catch (error) {
      console.error('[LocalAPI] Today queue error:', error)
      return c.json({ success: false, error: 'Failed to load today queue' }, 500)
    }
  })

  // Task 24 — local mirror of the cloud call-next selection rules
  // (api/src/lib/queue-scheduler.ts): future-date tickets are never callable
  // today, and fixed-time tickets wait until their preferred HH:MM.
  function isCallableNowLocal(r, now) {
    if (!r) return false
    const pad = (n) => String(n).padStart(2, '0')
    const todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    const nowMinutes = now.getHours() * 60 + now.getMinutes()
    const timePassed = (hhmm) => {
      try {
        const parts = String(hhmm).split(':').map(Number)
        if (Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return true
        return parts[0] * 60 + parts[1] <= nowMinutes
      } catch { return true }
    }
    if (r.reservedDate && String(r.reservedDate).slice(0, 10) > todayStr) return false
    if (r.preferredTime && r.fixedTimeEnabled && !timePassed(r.preferredTime)) return false
    return true
  }

  function pickNextLocalCustomer(candidates, now) {
    return (candidates || []).find((r) => isCallableNowLocal(r, now)) || null
  }

  // P2-10 — shared candidate selection for BOTH local call-next routes.
  // Mirrors the cloud contract (lib/queue-claim.ts):
  //   1. Counter↔Service binding — a counter with a non-empty binding can
  //      only call tickets of ITS bound services (strict; an explicit
  //      serviceId outside the binding yields NO candidates).
  //   2. Ordering (service priority DESC, queueNumber ASC) — higher-priority
  //      services are called first, FIFO within the same priority. JS sort
  //      keeps the SQL identical to the legacy query.
  // Returns { candidates, where } — `where` is the binding-aware WAITING
  // filter for the caller's "no candidate" fallback diagnostics.
  // 0.6.97 — `client` override: when called INSIDE the queue write lock's
  // outbox transaction the selection must read the SAME tx snapshot the claim
  // writes through (pass the `tx` client); the legacy callers omit it and
  // read the root `db` as before.
  async function loadLocalCallCandidates(agencyId, serviceId, counterId, client) {
    const dbc = client || db
    let boundServiceIds = null
    if (counterId) {
      try {
        const bound = await dbc.counterService.findMany({
          where: { counterId },
          select: { serviceId: true },
        })
        if (bound && bound.length > 0) boundServiceIds = bound.map((b) => b.serviceId)
      } catch (e) {
        // Legacy local DB without the CounterService table — binding unknown,
        // keep the unbound (serve-everything) behavior.
        console.warn('[LocalAPI] counterService lookup failed (legacy schema?):', e.message)
      }
    }
    const where = { agencyId, status: 'WAITING' }
    if (boundServiceIds && serviceId) {
      if (!boundServiceIds.includes(serviceId)) {
        return { candidates: [], where } // counter does not serve this service
      }
      where.serviceId = serviceId
    } else if (boundServiceIds && !serviceId) {
      where.serviceId = { in: boundServiceIds }
    } else if (serviceId) {
      where.serviceId = serviceId
    } else {
      // 0.8.10 FIX (Cloud↔Local parity): free-pool counters must NOT steal
      // tickets belonging to services exclusively bound to another active counter.
      try {
        const allBindings = await dbc.counterService.findMany({
          where: { counter: { agencyId, isActive: true } },
          select: { serviceId: true },
        })
        const agencyBoundIds = [...new Set((allBindings || []).map((b) => b.serviceId).filter(Boolean))]
        if (agencyBoundIds.length > 0) {
          where.serviceId = { notIn: agencyBoundIds }
        }
      } catch { /* legacy schema without CounterService relation */ }
    }
    const candidates = await dbc.reservation.findMany({
      where,
      orderBy: { queueNumber: 'asc' },
    })
    if (candidates.length > 1) {
      try {
        const svcIds = [...new Set(candidates.map((r) => r.serviceId))]
        const svcs = await dbc.service.findMany({ where: { id: { in: svcIds } }, select: { id: true, priority: true } })
        const prio = new Map(svcs.map((s) => [s.id, s.priority || 0]))
        candidates.sort((a, b) => {
          const pa = prio.get(a.serviceId) || 0
          const pb = prio.get(b.serviceId) || 0
          if (pa !== pb) return pb - pa
          return (a.queueNumber || 0) - (b.queueNumber || 0)
        })
      } catch (e) {
        // Legacy client/DB without Service.priority — FIFO order is correct.
        console.warn('[LocalAPI] priority sort skipped:', e.message)
      }
    }
    return { candidates, where }
  }

  // POST /api/queue/call-next — call next customer
  app.post('/api/queue/call-next', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const body = await c.req.json().catch(() => ({}))
      const { serviceId, counterId, branchId } = body

      // Task 37-d + r23: queue actions need canManageQueue AND a CONTROLLED
      // counter — EVERY account, the owner included (COUNTER_SETUP_REQUIRED /
      // COUNTER_CONTROL_REQUIRED, legacy alias OCCUPY_COUNTER_FIRST).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)
      const occupancyGate = await checkCounterOccupancy(queueGate.ctx, counterId)
      if (!occupancyGate.ok) return c.json(occupancyGate.body, 403)
      // r23 — bind the ticket to the caller's controlled counter when the
      // request omitted one (cloud parity).
      const effectiveCounterId = counterId || occupancyGate.counter?.id || null

      // Task 24: parity with the CLOUD call-next — order by queueNumber ASC
      // (Postpone Paradox fix), skip FUTURE-DATE tickets, and skip fixed-time
      // tickets whose preferred time has not arrived yet.
      // P2-10 — shared loader adds the Counter↔Service binding filter and
      // the (priority DESC, queueNumber ASC) ordering.
      const now = new Date()

      // BRANCH-WIDE CLAIM DISCIPLINE (0.6.97 audit — "prevent calling the same
      // customer from two counters"): the candidate selection AND the claim
      // happen inside ONE serialized section — the in-process queue write
      // lock (this master process owns every branch write) PLUS the outbox
      // transaction — and the flip itself is the same OCC conditional update
      // the CLOUD engine uses (lib/queue-claim.ts):
      //   updateMany({ where: { id, status: 'WAITING' } })
      // count===0 ⇒ a concurrent counter won THAT ticket — the loser advances
      // to the next candidate instead of double-calling it.
      const claim = await withQueueWriteLock(() => withOutboxTransaction(async (tx) => {
        const { candidates } = await loadLocalCallCandidates(agencyId, serviceId, effectiveCounterId, tx)
        let callableSeen = 0
        for (const cand of candidates) {
          if (!isCallableNowLocal(cand, now)) continue // Task 24: scheduled tickets stay put
          callableSeen++
          const occ = await tx.reservation.updateMany({
            where: { id: cand.id, status: 'WAITING' },
            data: {
              status: 'CALLED',
              calledAt: now,
              // calledBy: removed — not a Reservation schema field
              counterId: effectiveCounterId || null,
            },
          })
          if (occ.count === 0) continue // lost THIS ticket to a racing counter — next candidate

          // Update current serving number in queue settings (same tx)
          const qsTx = await tx.queueSettings.findFirst({ where: { agencyId } })
          if (qsTx) {
            await tx.queueSettings.update({
              where: { id: qsTx.id },
              data: { currentServingNumber: cand.queueNumber },
            })
          }

          // P1-5 (Part Q): the CALLED flip, the serving-number advance and the
          // outbox row commit as ONE transaction — a crash mid-call can never
          // leave the ticket called locally while the cloud believes it WAITING.
          const row = await tx.reservation.findUnique({ where: { id: cand.id } })
          await logDeterministicOutcome('Reservation', row && row.id, 'update', row, null, { tx })
          return { row, waitingCount: candidates.length, callableSeen }
        }
        return { row: null, waitingCount: candidates.length, callableSeen }
      }))

      const updated = claim && claim.row
      if (!updated) {
        if (!claim || claim.waitingCount === 0) {
          return c.json({ success: false, error: 'No customers in queue' }, 404)
        }
        return c.json({
          success: false,
          error: claim.callableSeen === 0
            ? 'All waiting reservations have preferred times in the future. No one to call yet.'
            : 'No callable ticket remained — a concurrent counter claimed it first.',
          hasPreferredTimeOnly: claim.callableSeen === 0,
        })
      }

      // Update positions of remaining waiting reservations
      const remainingWaiting = await db.reservation.findMany({
        where: { agencyId, status: 'WAITING' },
        orderBy: { joinedAt: 'asc' },
      })
      // position reassignment loop removed — position is not a schema field

      emitEvent('queue:called', { agencyId, reservation: updated })
      // 0.6.89 — QUEUE event: local claim (this legacy route is always local).
      require('./lib/queue-event').queueEvent(
        'ticket_claimed',
        'LAN call-next: ' + (updated.displayNumber || '?') + ' → CALLED',
        {
          agencyId,
          ticketId: updated.id,
          ticketNumber: updated.displayNumber,
          serviceId: updated.serviceId,
          counterId: updated.counterId || effectiveCounterId || undefined,
          status: 'CALLED',
          waitMs: updated && updated.joinedAt ? Date.now() - new Date(updated.joinedAt).getTime() : undefined,
        },
      )

      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] Call-next error:', error)
      return c.json({ success: false, error: 'Failed to call next customer' }, 500)
    }
  })

  // POST /api/queue/call/:id — call specific reservation
  app.post('/api/queue/call/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const id = c.req.param('id')
      const body = await c.req.json().catch(() => ({}))
      const { counterId } = body

      // Task 37-d + r23: queue actions need canManageQueue AND a CONTROLLED
      // counter — EVERY account, the owner included.
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)
      const occupancyGate = await checkCounterOccupancy(queueGate.ctx, counterId)
      if (!occupancyGate.ok) return c.json(occupancyGate.body, 403)
      const effectiveCounterId = counterId || occupancyGate.counter?.id || null

      const existing = await db.reservation.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      if (!['WAITING', 'CALLED'].includes(existing.status)) {
        return c.json(
          { success: false, error: `Cannot call a reservation with status: ${existing.status}` },
          400,
        )
      }

      const now = new Date()
      // 0.6.97 audit — the status check above happened OUTSIDE the transaction
      // (read-then-write TOCTOU): two counters calling the same ticket in the
      // same instant could both pass the check. The flip is now a CONDITIONAL
      // updateMany (status must still be WAITING/CALLED when the write lands)
      // under the branch queue write lock — the racing loser gets 409, never
      // a silent double-call.
      // 0.6.110 — OWNERSHIP GUARD (double-call prevention): the old where
      // clause allowed CALLED→CALLED for ANY caller, silently REBINDING
      // counterId to the second desk — a cross-counter steal with no conflict
      // signal. The authoritative re-read now happens INSIDE the lock: a
      // ticket already CALLED and owned by ANOTHER counter is refused (409);
      // same-desk re-clicks and unbound tickets still rebind normally.
      const claimOutcome = await withQueueWriteLock(() => withOutboxTransaction(async (tx) => {
        const cur = await tx.reservation.findUnique({ where: { id } })
        if (!cur || cur.agencyId !== agencyId) return { kind: 'missing' }
        if (!['WAITING', 'CALLED'].includes(cur.status)) return { kind: 'terminal' }
        if (cur.status === 'CALLED' && cur.counterId && cur.counterId !== effectiveCounterId) {
          return { kind: 'owned-elsewhere', owner: cur.counterId }
        }
        const occ = await tx.reservation.updateMany({
          where: { id, agencyId, status: { in: ['WAITING', 'CALLED'] } },
          data: {
            status: 'CALLED',
            calledAt: now,
            // calledBy: removed — not a Reservation schema field
            counterId: effectiveCounterId || null,
          },
        })
        if (occ.count === 0) return { kind: 'conflict' } // served/cancelled/completed mid-race
        const row = await tx.reservation.findUnique({ where: { id } })
        await logDeterministicOutcome('Reservation', id, 'update', row, null, { tx })
        return { kind: 'claimed', row }
      }))
      if (claimOutcome.kind === 'missing') {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }
      if (claimOutcome.kind === 'terminal') {
        return c.json({ success: false, error: `Cannot call a reservation with status: ${existing.status}` }, 400)
      }
      if (claimOutcome.kind === 'owned-elsewhere') {
        // 0.6.110 — double-call prevention: tell the caller WHO owns it.
        return c.json({
          success: false,
          error: 'This ticket is already being served at another counter. Complete or no-show it there first, or use Recall on your own ticket.',
          code: 'TICKET_OWNED_ELSEWHERE',
          ownedByCounterId: claimOutcome.owner,
        }, 409)
      }
      if (claimOutcome.kind === 'conflict') {
        return c.json({ success: false, error: 'Ticket is no longer callable — its status just changed (served, cancelled or completed)' }, 409)
      }
      const updated = claimOutcome.row

      emitEvent('queue:called', { agencyId, reservation: updated })
      // 0.6.89 — QUEUE event: local claim of a specific ticket.
      require('./lib/queue-event').queueEvent(
        'ticket_claimed',
        'LAN call: ' + (updated.displayNumber || '?') + ' → CALLED',
        {
          agencyId,
          ticketId: updated.id,
          ticketNumber: updated.displayNumber,
          serviceId: updated.serviceId,
          counterId: updated.counterId || effectiveCounterId || undefined,
          status: 'CALLED',
          waitMs: existing && existing.joinedAt ? Date.now() - new Date(existing.joinedAt).getTime() : undefined,
        },
      )

      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] Call specific error:', error)
      return c.json({ success: false, error: 'Failed to call reservation' }, 500)
    }
  })

  // POST /api/queue/complete/:id
  app.post('/api/queue/complete/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: queue actions need canManageQueue (owners bypass).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)

      const id = c.req.param('id')

      const existing = await db.reservation.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      const now = new Date()
      const reservation = await withOutboxTransaction(async (tx) => {
        const row = await tx.reservation.update({
          where: { id },
          data: {
            status: 'COMPLETED',
            completedAt: now,
            // completedBy: removed — not a Reservation schema field
          },
        })
        await logDeterministicOutcome('Reservation', id, 'update', row, null, { tx })
        return row
      })

      // Update positions of remaining waiting
      const remainingWaiting = await db.reservation.findMany({
        where: { agencyId, status: 'WAITING' },
        orderBy: { joinedAt: 'asc' },
      })
      // position reassignment loop removed — position is not a schema field

      emitEvent('queue:completed', { agencyId, reservation })
      // 0.6.134 — OFFLINE STATS RECORDING: feed the completed ACTIVE duration
      // (calledAt → completedAt) into the local ServiceDurationStats mirror so
      // the offline deterministic ETA engine (lib/eta-local.js, eta-core v2)
      // self-learns on this desktop exactly like the cloud does. Fire-and-
      // forget — a stats failure must never affect the business write.
      try {
        const etaLocal = require('./lib/eta-local')
        const durationMinutes =
          existing && existing.calledAt
            ? (now.getTime() - new Date(existing.calledAt).getTime()) / 60000
            : undefined
        if (Number.isFinite(durationMinutes) && durationMinutes > 0) {
          let staffId = null
          if (reservation.counterId) {
            try {
              const counterRow = await db.counter.findUnique({
                where: { id: reservation.counterId },
                select: { staffId: true },
              })
              staffId = counterRow ? counterRow.staffId : null
            } catch { /* staff tier optional */ }
          }
          // businessDefaultMinutes feeds the engine's hard-bounds gate — the
          // agency average when readable, else the engine default (10).
          let businessDefaultMinutes
          try {
            const agencyRow = await db.agency.findUnique({
              where: { id: agencyId },
              select: { averageServiceTime: true },
            })
            businessDefaultMinutes = agencyRow ? agencyRow.averageServiceTime : undefined
          } catch { /* hard-bounds default kicks in */ }
          etaLocal
            .recordLocalCompletion(db, {
              agencyId,
              serviceId: reservation.serviceId,
              staffId,
              businessDefaultMinutes,
              durationMinutes,
              completedAt: now,
            })
            .catch(() => { /* best-effort */ })
        }
      } catch { /* stats recording must never break the completion */ }
      // 0.6.89 — QUEUE event: local completion (service time when calledAt
      // survived on the pre-read).
      require('./lib/queue-event').queueEvent(
        'ticket_completed',
        'LAN complete: ' + (reservation.displayNumber || '?') + ' → COMPLETED',
        {
          agencyId,
          ticketId: reservation.id,
          ticketNumber: reservation.displayNumber,
          serviceId: reservation.serviceId,
          counterId: reservation.counterId || undefined,
          status: 'COMPLETED',
          serviceMs: existing && existing.calledAt ? Date.now() - new Date(existing.calledAt).getTime() : undefined,
        },
      )

      return c.json({ success: true, data: reservation })
    } catch (error) {
      console.error('[LocalAPI] Complete error:', error)
      return c.json({ success: false, error: 'Failed to complete reservation' }, 500)
    }
  })

  // POST /api/queue/no-show/:id
  app.post('/api/queue/no-show/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: queue actions need canManageQueue (owners bypass).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)

      const id = c.req.param('id')

      const existing = await db.reservation.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      const now = new Date()
      const reservation = await withOutboxTransaction(async (tx) => {
        const row = await tx.reservation.update({
          where: { id },
          data: {
            status: 'NO_SHOW',
            skippedAt: now,
          },
        })
        await logDeterministicOutcome('Reservation', id, 'update', row, null, { tx })
        return row
      })

      // Update positions
      const remainingWaiting = await db.reservation.findMany({
        where: { agencyId, status: 'WAITING' },
        orderBy: { joinedAt: 'asc' },
      })
      // position reassignment loop removed — position is not a schema field

      emitEvent('queue:no-show', { agencyId, reservation })
      // 0.6.89 — QUEUE event: local no-show flip.
      require('./lib/queue-event').queueEvent(
        'ticket_no_show',
        'LAN no-show: ' + (reservation.displayNumber || '?') + ' → NO_SHOW',
        {
          agencyId,
          ticketId: reservation.id,
          ticketNumber: reservation.displayNumber,
          serviceId: reservation.serviceId,
          counterId: reservation.counterId || undefined,
          status: 'NO_SHOW',
        },
      )

      return c.json({ success: true, data: reservation })
    } catch (error) {
      console.error('[LocalAPI] No-show error:', error)
      return c.json({ success: false, error: 'Failed to mark no-show' }, 500)
    }
  })

  // ─── 0.6.20 audit fix — PUT /api/reservations/:id/status (unified) ────────
  // The frontend's dashboards (SimpleMobileDashboard — the AGENCY mobile
  // dashboard the desktop renders — and customer-queue) drive status changes
  // through the CLOUD contract `PUT /api/reservations/:id/status` with body
  // { status: 'COMPLETED'|'NO_SHOW'|'CANCELLED'|'CALLED', agencyId? }. The
  // local API only exposed the per-action legacy shapes (/api/queue/complete
  // |no-show|cancel|call), so every unified call 404'd locally (no cloud
  // failover in Electron). This dispatcher applies the same transition rules
  // as the cloud route and reuses the local outbox/deterministic-outcome
  // primitives so the change replicates like every other local write.
  app.put('/api/reservations/:id/status', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)

      const id = c.req.param('id')
      let body = {}
      try { body = await c.req.json() } catch { /* handled below */ }
      const status = String(body?.status || '').toUpperCase()

      // Same transition matrix as the cloud reservations route.
      const VALID_TRANSITIONS = {
        WAITING: ['CALLED', 'CANCELLED'],
        CALLED: ['COMPLETED', 'CANCELLED', 'NO_SHOW'],
        SERVING: ['COMPLETED'],
      }

      const existing = await db.reservation.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }
      const allowed = VALID_TRANSITIONS[existing.status] || []
      if (!allowed.includes(status)) {
        return c.json({ success: false, error: `Cannot transition from ${existing.status} to ${status}` }, 400)
      }

      const now = new Date()
      const updateData = { status }
      if (status === 'CALLED') updateData.calledAt = now
      if (status === 'COMPLETED') updateData.completedAt = now
      if (status === 'CANCELLED') updateData.cancelledAt = now
      if (status === 'NO_SHOW') updateData.completedAt = now // cloud parity: no-show completes

      let reservation
      try {
        reservation = await withOutboxTransaction(async (tx) => {
          const row = await tx.reservation.update({ where: { id }, data: updateData })
          await logDeterministicOutcome('Reservation', id, 'update', row, null, { tx })
          return row
        })
      } catch (txErr) {
        // PARITY-SYNC_AUDIT: local-only status flips (SERVING etc.) that the
        // outbox layer may reject for append-only models must not 500.
        console.warn('[LocalAPI] status via plain update (outbox unavailable):', txErr?.message || txErr)
        reservation = await db.reservation.update({ where: { id }, data: updateData })
      }

      emitEvent('queue:status', { agencyId, reservation, status })
      // 0.6.89 — QUEUE event: unified status dispatcher (local write path —
      // slug maps to the terminal outcome when the target status is one).
      require('./lib/queue-event').queueEvent(
        status === 'COMPLETED' ? 'ticket_completed'
          : status === 'NO_SHOW' ? 'ticket_no_show'
            : status === 'CANCELLED' ? 'ticket_cancelled'
              : status === 'CALLED' ? 'ticket_claimed'
                : 'ticket_status_changed',
        'LAN status change: ' + (reservation.displayNumber || '?') + ' → ' + status,
        {
          agencyId,
          ticketId: id,
          ticketNumber: reservation.displayNumber,
          serviceId: reservation.serviceId,
          counterId: reservation.counterId || undefined,
          status,
          waitMs: status === 'CALLED' && existing.joinedAt ? Date.now() - new Date(existing.joinedAt).getTime() : undefined,
          serviceMs: status === 'COMPLETED' && existing.calledAt ? Date.now() - new Date(existing.calledAt).getTime() : undefined,
        },
      )
      return c.json({ success: true, data: reservation })
    } catch (error) {
      console.error('[LocalAPI] Reservation status error:', error)
      return c.json({ success: false, error: 'Failed to update reservation status' }, 500)
    }
  })

  // POST /api/queue/cancel/:id
  app.post('/api/queue/cancel/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: queue actions need canManageQueue (owners bypass).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)

      const id = c.req.param('id')

      const existing = await db.reservation.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      const now = new Date()
      const reservation = await withOutboxTransaction(async (tx) => {
        const row = await tx.reservation.update({
          where: { id },
          data: {
            status: 'CANCELLED',
            cancelledAt: now,
            // cancelledBy: removed — not a Reservation schema field
          },
        })
        await logDeterministicOutcome('Reservation', id, 'update', row, null, { tx })
        return row
      })

      // Update positions
      const remainingWaiting = await db.reservation.findMany({
        where: { agencyId, status: 'WAITING' },
        orderBy: { joinedAt: 'asc' },
      })
      // position reassignment loop removed — position is not a schema field

      emitEvent('queue:cancelled', { agencyId, reservation })
      // 0.6.89 — QUEUE event: local cancel.
      require('./lib/queue-event').queueEvent(
        'ticket_cancelled',
        'LAN cancel: ' + (reservation.displayNumber || '?') + ' → CANCELLED',
        {
          agencyId,
          ticketId: reservation.id,
          ticketNumber: reservation.displayNumber,
          serviceId: reservation.serviceId,
          counterId: reservation.counterId || undefined,
          status: 'CANCELLED',
        },
      )

      return c.json({ success: true, data: reservation })
    } catch (error) {
      console.error('[LocalAPI] Cancel error:', error)
      return c.json({ success: false, error: 'Failed to cancel reservation' }, 500)
    }
  })

  // POST /api/queue/postpone/:id
  app.post('/api/queue/postpone/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: queue actions need canManageQueue (owners bypass).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)

      const id = c.req.param('id')

      const existing = await db.reservation.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      if (!['WAITING', 'CALLED'].includes(existing.status)) {
        return c.json(
          { success: false, error: `Cannot postpone reservation with status: ${existing.status}` },
          400,
        )
      }

      // Task 24: mirror the CLOUD postpone semantics (api/src/routes/reservations.ts).
      // The old local behavior set status:'POSTPONED' — a status the cloud never
      // produces and every queue query filters out — so a postponed ticket
      // VANISHED from the local waiting list, and positions were never shifted.
      // Cloud semantics: status stays WAITING; the ticket swaps places with the
      // Nth WAITING ticket behind it (atomic temp-negative + raw shift).
      if (existing.status !== 'WAITING') {
        return c.json({ success: false, error: 'Can only postpone a waiting reservation' }, 400)
      }

      const postponeBody = await c.req.json().catch(() => ({}))
      const positions = Math.max(1, Math.min(10, Number(postponeBody && postponeBody.positions) || 1))

      const laterReservations = await db.reservation.findMany({
        where: { agencyId, status: 'WAITING', queueNumber: { gt: existing.queueNumber } },
        orderBy: { queueNumber: 'asc' },
        take: positions,
      })
      if (laterReservations.length === 0) {
        return c.json({ success: false, error: 'No one to postpone behind' }, 400)
      }
      const targetQueueNumber = laterReservations[laterReservations.length - 1].queueNumber

      const now = new Date()
      const reservation = await withOutboxTransaction(async (tx) => {
        const tempQueueNumber = -existing.queueNumber
        await tx.reservation.update({ where: { id }, data: { queueNumber: tempQueueNumber } })
        await tx.$executeRaw`UPDATE "Reservation" SET "queueNumber" = "queueNumber" - 1 WHERE "agencyId" = ${agencyId} AND "status" = 'WAITING' AND "queueNumber" > ${existing.queueNumber} AND "queueNumber" <= ${targetQueueNumber}`
        const row = await tx.reservation.update({
          where: { id },
          data: { queueNumber: targetQueueNumber, postponeCount: (existing.postponeCount || 0) + 1 },
        })
        await logDeterministicOutcome('Reservation', id, 'update', row, null, { tx })
        return row
      })

      // Update positions
      const remainingWaiting = await db.reservation.findMany({
        where: { agencyId, status: 'WAITING' },
        orderBy: { queueNumber: 'asc' },
      })
      // position reassignment loop removed — position is not a schema field

      // Task 24: emit the event name the dashboard actually subscribes to
      // (queue:position-changed, mirroring the cloud emit); keep the legacy
      // queue:postponed as an alias for any older listeners.
      emitEvent('queue:position-changed', { agencyId, reservationId: reservation.id, displayNumber: reservation.displayNumber, queueNumber: reservation.queueNumber, reservation })
      emitEvent('queue:postponed', { agencyId, reservation })
      // 0.6.89 — QUEUE event: local postpone (status stays WAITING, cloud
      // semantics — position swap).
      require('./lib/queue-event').queueEvent(
        'ticket_postponed',
        'LAN postpone: ' + (reservation.displayNumber || '?') + ' → position ' + reservation.queueNumber,
        {
          agencyId,
          ticketId: reservation.id,
          ticketNumber: reservation.displayNumber,
          serviceId: reservation.serviceId,
          queueNumber: reservation.queueNumber,
          status: 'WAITING',
        },
      )

      return c.json({ success: true, data: reservation })
    } catch (error) {
      console.error('[LocalAPI] Postpone error:', error)
      return c.json({ success: false, error: 'Failed to postpone reservation' }, 500)
    }
  })

  // POST /api/queue/recall/:id — re-call a CALLED reservation
  app.post('/api/queue/recall/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      // Task 37-d: queue actions need canManageQueue (owners bypass).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)

      const id = c.req.param('id')

      const existing = await db.reservation.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      if (existing.status !== 'CALLED') {
        return c.json(
          { success: false, error: 'Can only recall a CALLED reservation' },
          400,
        )
      }

      const now = new Date()
      const reservation = await withOutboxTransaction(async (tx) => {
        const row = await tx.reservation.update({
          where: { id },
          data: {
            calledAt: now,
          },
        })
        await logDeterministicOutcome('Reservation', id, 'update', row, null, { tx })
        return row
      })

      emitEvent('queue:recalled', { agencyId, reservation })
      // 0.6.89 — QUEUE event: local recall (re-announce a CALLED ticket).
      require('./lib/queue-event').queueEvent(
        'ticket_recalled',
        'LAN recall: ' + (reservation.displayNumber || '?') + ' re-announced',
        {
          agencyId,
          ticketId: reservation.id,
          ticketNumber: reservation.displayNumber,
          serviceId: reservation.serviceId,
          counterId: reservation.counterId || undefined,
          status: 'CALLED',
        },
      )

      return c.json({ success: true, data: reservation })
    } catch (error) {
      console.error('[LocalAPI] Recall error:', error)
      return c.json({ success: false, error: 'Failed to recall reservation' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 10. NOTIFICATIONS (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/notifications — list with pagination
  app.get('/api/notifications', authMiddleware, async (c) => {
    try {
      const user = sessionUser
      const { take, skip } = parsePagination(c)

      const [notifications, total, unreadCount] = await Promise.all([
        db.notification.findMany({
          where: { userId: user.id },
          orderBy: { createdAt: 'desc' },
          take,
          skip,
        }),
        db.notification.count({ where: { userId: user.id } }),
        db.notification.count({ where: { userId: user.id, isRead: false } }),
      ])

      return c.json({ success: true, notifications, unreadCount })
    } catch (error) {
      console.error('[LocalAPI] List notifications error:', error)
      return c.json({ success: false, error: 'Failed to list notifications' }, 500)
    }
  })

  // POST /api/notifications/read-all — mark all as read
  app.post('/api/notifications/read-all', authMiddleware, async (c) => {
    try {
      const user = sessionUser

      // Part Q: read-state sweep + outbox row commit atomically.
      // Logged with method PUT + the CLOUD path (cloud route is
      // PUT /api/notifications/read-all) so the replay hits the live route.
      await withOutboxTransaction(async (tx) => {
        await tx.notification.updateMany({
          where: { userId: user.id, isRead: false },
          data: { isRead: true },
        })
        await logPendingMutation('PUT', '/api/notifications/read-all', {}, { success: true }, { tx })
      })

      emitEvent('notifications:read-all', { userId: user.id })

      return c.json({ success: true, data: { message: 'All notifications marked as read' } })
    } catch (error) {
      console.error('[LocalAPI] Read-all notifications error:', error)
      return c.json({ success: false, error: 'Failed to mark notifications as read' }, 500)
    }
  })

  // PUT /api/notifications/:id — mark as read
  // Also accepts PATCH for compatibility (some web clients use PATCH)
  for (const method of ['put', 'patch']) {
    app[method]('/api/notifications/:id', authMiddleware, async (c) => {
      try {
        const id = c.req.param('id')
        const body = await c.req.json().catch(() => ({}))

        const existing = await db.notification.findUnique({ where: { id } })
        if (!existing || existing.userId !== sessionUser.id) {
          return c.json({ success: false, error: 'Notification not found' }, 404)
        }

        const updateData = {}
        if (body.isRead !== undefined) {
          updateData.isRead = body.isRead ? true : false
        }

        // Part Q: read-state is a business mutation — write + deterministic
        // outbox outcome atomically (this route previously had NO outbox at
        // all: an offline mark-read never reached the cloud or other devices).
        const updated = await withOutboxTransaction(async (tx) => {
          const row = await tx.notification.update({
            where: { id },
            data: updateData,
          })
          await logDeterministicOutcome('Notification', id, 'update', row, null, { tx })
          return row
        })

        return c.json({ success: true, data: updated })
      } catch (error) {
        console.error('[LocalAPI] Update notification error:', error)
        return c.json({ success: false, error: 'Failed to update notification' }, 500)
      }
    })
  }

  // DELETE /api/notifications/:id — delete a notification
  app.delete('/api/notifications/:id', authMiddleware, async (c) => {
    try {
      const id = c.req.param('id')
      const existing = await db.notification.findUnique({ where: { id } })
      if (!existing || existing.userId !== sessionUser.id) {
        return c.json({ success: false, error: 'Notification not found' }, 404)
      }
      // Part Q: delete + deterministic outbox outcome atomically (previously
      // NO outbox — an offline notification delete never reached the cloud).
      await withOutboxTransaction(async (tx) => {
        await tx.notification.delete({ where: { id } })
        await logDeterministicOutcome('Notification', id, 'delete', {}, null, { tx })
      })
      return c.json({ success: true, data: { deleted: true } })
    } catch (error) {
      console.error('[LocalAPI] Delete notification error:', error)
      return c.json({ success: false, error: 'Failed to delete notification' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 10b. SUPPORT TICKETS (auth required) — offline-first mirror of the cloud
  // route apps/api/src/routes/support-tickets.ts. SupportTicket is
  // agency-scoped in the sync registry (syncOrder 21), so admin replies /
  // status changes flow back in via the incremental pull while locally
  // created tickets reach the cloud through the outbox replay (the cloud
  // POST route is idempotent on the `id` field).
  // ═══════════════════════════════════════════════════════════════════════

  // Cuid-v1-SHAPED id generator. The cloud create route validates the replayed
  // id with z.string().cuid() (apps/api zod v4) — a plain randomUUID would 400
  // every outbox replay. Shape: 'c' + base36 timestamp + pid + counter + hex —
  // starts with 'c', ≥9 chars, no separators/hyphens (matches zod's CUID_RE);
  // pid + counter + 4 random bytes keep it collision-safe per workstation.
  let _supportTicketIdCounter = 0
  function newSupportTicketId() {
    _supportTicketIdCounter = (_supportTicketIdCounter + 1) % 1296
    return 'c' + Date.now().toString(36) + process.pid.toString(36) +
      _supportTicketIdCounter.toString(36) + randomBytes(4).toString('hex')
  }

  /** Cloud ticketDto mirror: ISO datetimes, trimmed user/agency includes;
   *  undefined user/agency keys drop from the JSON exactly like the cloud. */
  function serializeSupportTicket(t) {
    const iso = (v) => (v == null ? null : (v instanceof Date ? v.toISOString() : new Date(v).toISOString()))
    return {
      id: t.id,
      userId: t.userId,
      agencyId: t.agencyId == null ? null : String(t.agencyId),
      subject: t.subject,
      category: t.category,
      status: t.status,
      priority: t.priority,
      message: t.message,
      reply: t.reply == null ? null : String(t.reply),
      repliedAt: iso(t.repliedAt),
      repliedBy: t.repliedBy == null ? null : String(t.repliedBy),
      createdAt: iso(t.createdAt),
      updatedAt: iso(t.updatedAt),
      user: t.user ? { id: t.user.id, username: t.user.username, fullName: t.user.fullName, role: t.user.role } : undefined,
      agency: t.agency ? { id: t.agency.id, name: t.agency.name, customCode: t.agency.customCode } : undefined,
    }
  }

  // POST /api/support-tickets — create a ticket OFFLINE-FIRST (agency
  // workstation). Cloud contract: POST /api/support-tickets, idempotent on the
  // optional id (outbox replays carry the locally-generated id so cloud and
  // local rows share identity). agencyId resolves from the SESSION agency via
  // resolveSessionAgencyId (same ownership fallbacks as branches/staff) —
  // cross-agency tagging is not allowed, mirroring the cloud.
  app.post('/api/support-tickets', authMiddleware, async (c) => {
    try {
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)

      const body = await c.req.json().catch(() => ({}))
      const subject = typeof body.subject === 'string' ? body.subject : ''
      const message = typeof body.message === 'string' ? body.message : ''

      // Minimal validation mirroring the cloud zod schema.
      if (subject.trim().length < 3 || subject.length > 150) {
        return c.json({ success: false, error: 'Subject is required (min 3 chars, max 150)' }, 400)
      }
      if (message.length < 1 || message.length > 5000) {
        return c.json({ success: false, error: 'Message is required (max 5000 chars)' }, 400)
      }
      const category = body.category == null || body.category === '' ? 'QUESTION' : body.category
      if (['COMPLAINT', 'SUGGESTION', 'QUESTION', 'NOTE'].indexOf(category) === -1) {
        return c.json({ success: false, error: 'Invalid category' }, 400)
      }
      const priority = body.priority == null || body.priority === '' ? 'NORMAL' : body.priority
      if (['LOW', 'NORMAL', 'HIGH'].indexOf(priority) === -1) {
        return c.json({ success: false, error: 'Invalid priority' }, 400)
      }

      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId') || body.agencyId)
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const id = newSupportTicketId()
      const created = await withOutboxTransaction(async (tx) => {
        const row = await tx.supportTicket.create({
          data: {
            id,
            userId: sessionUser.id,
            agencyId,
            subject,
            category,
            status: 'OPEN',
            priority,
            message,
          },
        })
        // Part Q: the outbox row commits ATOMICALLY with the ticket. The body
        // carries the local id — the cloud route returns the existing record
        // (200, replayed:true) when it already knows it. AWAITED inside the tx
        // (a floating logPendingMutation caused a real P2028 bug here before).
        await logPendingMutation('POST', '/api/support-tickets', { id, subject, category, message, priority }, row, { tx })
        return row
      })

      console.log('[LocalAPI] support ticket created: id=' + created.id + ' category=' + created.category)

      // Re-read with the cloud's include shape so the response matches the
      // cloud ticketDto exactly (the frontend works against either API).
      const full = await db.supportTicket.findUnique({
        where: { id: created.id },
        include: {
          user: { select: { id: true, username: true, fullName: true, role: true } },
          agency: { select: { id: true, name: true, customCode: true } },
        },
      })
      return c.json({ success: true, ticket: serializeSupportTicket(full || created) }, 201)
    } catch (error) {
      console.error('[LocalAPI] Create support ticket error:', error)
      return c.json({ success: false, error: 'Failed to create support ticket' }, 500)
    }
  })

  // GET /api/support-tickets/agency — the caller's agency tickets
  // (owner/staff). Cloud-parity: orderBy createdAt desc, take 100, user +
  // agency includes, openCount counts OPEN + IN_PROGRESS.
  app.get('/api/support-tickets/agency', authMiddleware, async (c) => {
    try {
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const statusFilter = c.req.query('status')
      const where = { agencyId }
      if (statusFilter) where.status = statusFilter

      const tickets = await db.supportTicket.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 100,
        include: {
          user: { select: { id: true, username: true, fullName: true, role: true } },
          agency: { select: { id: true, name: true, customCode: true } },
        },
      })
      const openCount = await db.supportTicket.count({
        where: { agencyId, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      })

      console.log('[SyncDiag] support tickets agency read: agencyId=' + agencyId + ' rows=' + tickets.length)
      return c.json({ success: true, tickets: tickets.map(serializeSupportTicket), openCount })
    } catch (error) {
      console.error('[LocalAPI] List agency support tickets error:', error)
      return c.json({ success: false, error: 'Failed to list support tickets' }, 500)
    }
  })

  // GET /api/support-tickets/mine — the caller's own tickets (cloud parity:
  // no user/agency include, optional ?status= filter, openCount by user).
  app.get('/api/support-tickets/mine', authMiddleware, async (c) => {
    try {
      const statusFilter = c.req.query('status')
      const where = { userId: sessionUser.id }
      if (statusFilter) where.status = statusFilter

      const tickets = await db.supportTicket.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: 100,
      })
      const openCount = await db.supportTicket.count({
        where: { userId: sessionUser.id, status: { in: ['OPEN', 'IN_PROGRESS'] } },
      })

      return c.json({ success: true, tickets: tickets.map(serializeSupportTicket), openCount })
    } catch (error) {
      console.error('[LocalAPI] List my support tickets error:', error)
      return c.json({ success: false, error: 'Failed to list support tickets' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 11. USER PROFILE (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/user/profile
  app.get('/api/user/profile', authMiddleware, async (c) => {
    try {
      const user = sessionUser
      const fullUser = await db.user.findUnique({ where: { id: user.id } })
      if (!fullUser) {
        return c.json({ success: false, error: 'User not found' }, 404)
      }

      // Remove passwordHash from response
      const { passwordHash, ...safeUser } = fullUser
      // Round 15 — serve the local copy of the avatar when we have one.
      safeUser.avatarUrl = await localizeFileUrl(safeUser.avatarUrl)

      return c.json({ success: true, data: safeUser })
    } catch (error) {
      console.error('[LocalAPI] User profile error:', error)
      return c.json({ success: false, error: 'Failed to load user profile' }, 500)
    }
  })

  // PUT /api/user/profile — update name, language, avatar
  app.put('/api/user/profile', authMiddleware, async (c) => {
    try {
      const user = sessionUser
      const body = await c.req.json()

      const allowedFields = ['fullName', 'language', 'avatarUrl']
      const updateData = {}
      for (const field of allowedFields) {
        if (body[field] !== undefined) {
          updateData[field] = body[field]
        }
      }

      if (Object.keys(updateData).length === 0) {
        return c.json({ success: false, error: 'No valid fields to update' }, 400)
      }

      // Part Q: business write + outbox row commit atomically. Session-user
      // mirroring stays outside the tx — it touches no database rows.
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.user.update({
          where: { id: user.id },
          data: updateData,
        })
        const { passwordHash: _omit, ...safeRow } = row
        await logPendingMutation('PUT', '/api/user/profile', body, safeRow, { tx })
        return row
      })

      // Update session user if name/language/avatar changed
      if (updateData.fullName) sessionUser.fullName = updateData.fullName
      if (updateData.language) sessionUser.language = updateData.language
      if (updateData.avatarUrl !== undefined) sessionUser.avatarUrl = updateData.avatarUrl

      const { passwordHash, ...safeUser } = updated

      emitEvent('user:updated', { userId: user.id, ...updateData })

      return c.json({ success: true, data: safeUser })
    } catch (error) {
      console.error('[LocalAPI] Update user profile error:', error)
      return c.json({ success: false, error: 'Failed to update user profile' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 12. SETTINGS (auth required)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/agency/settings — MUST match the cloud contract exactly
  // (apps/api/src/routes/agency.ts GET /settings): a FLAT object with
  // services + working hours + queue knobs. The old local shape wrapped a
  // bare QueueSettings row in { success, data } with NO services and NO
  // working hours, so the desktop settings page rendered empty even when
  // the data existed locally.
  app.get('/api/agency/settings', authMiddleware, async (c) => {
    try {
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const agency = await db.agency.findUnique({
        where: { id: agencyId },
        include: {
          services: {
            where: { isActive: true },
            select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
          },
          queueSettings: true,
        },
      })

      if (!agency) {
        // Agency not pulled yet — same defaults the cloud returns for an
        // unknown agency (never 500, never an empty wrapped row).
        return c.json({
          success: true,
          _partial: true,
          _reason: 'Agency not yet synced to local database',
          avgServiceTime: 10,
          maxReservations: 50,
          isQueueOpen: true,
          services: [],
          workingHoursStart: '08:00',
          workingHoursEnd: '17:00',
          autoPauseWhenFull: false,
          kioskModeEnabled: false,
          sponsorSms: false,
          smsBalance: 0,
        })
      }

      const qs = agency.queueSettings
      const settings = {
        avgServiceTime: agency.averageServiceTime ?? qs?.avgServiceTime ?? 10,
        maxReservations: agency.maxActiveReservations ?? 50,
        isQueueOpen: agency.isQueueOpen ?? true,
        services: agency.services,
        workingHoursStart: agency.workingHoursStart ?? '08:00',
        workingHoursEnd: agency.workingHoursEnd ?? '17:00',
        autoPauseWhenFull: agency.autoPauseWhenFull ?? false,
        kioskModeEnabled: agency.kioskModeEnabled ?? false,
        sponsorSms: agency.sponsorSms ?? false,
        smsBalance: agency.smsBalance ?? 0,
        // Local queue runtime state (superset — other local consumers +
        // the queue UI read these from the same endpoint)
        workingDays: agency.workingDays || '1,2,3,4,5',
        lastIssuedNumber: qs?.lastIssuedNumber ?? 0,
        currentServingNumber: qs?.currentServingNumber ?? 0,
        isPaused: qs?.isPaused ?? false,
        maxDailyTickets: qs?.maxDailyTickets ?? 500,
      }
      // Flat (cloud contract) + legacy { success, data } envelope so older
      // local consumers keep working.
      return c.json({ success: true, data: settings, ...settings })
    } catch (error) {
      console.error('[LocalAPI] Queue settings error:', error)
      return c.json({ success: false, error: 'Failed to load queue settings', detail: error?.message || String(error) }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 13. FRONTEND ROUTE ALIASES (/api/agency/* paths)
  //    The frontend (page.tsx, dashboard, fullscreen) calls /api/agency/queue,
  //    /api/agency/stats, /api/agency/services etc. These are aliases that
  //    delegate to the existing routes above, keeping the response format
  //    compatible with the cloud API so the frontend works offline.
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/agency/queue?status=WAITING,CALLED — active queue entries
  app.get('/api/agency/queue', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated' }, 403)
      }

      const statusParam = c.req.query('status') || 'WAITING,CALLED'
      const statuses = statusParam.split(',').map(s => s.trim())
      const where = { agencyId }
      if (statuses.length === 1) {
        where.status = statuses[0]
      } else {
        where.status = { in: statuses }
      }

      const reservations = await db.reservation.findMany({
        where,
        orderBy: { joinedAt: statuses.includes('CALLED') ? 'desc' : 'asc' },
      })

      // Enrich with service/branch/counter data
      const entries = []
      for (const r of reservations) {
        const service = r.serviceId ? await db.service.findUnique({ where: { id: r.serviceId } }).catch(() => null) : null
        const user = r.userId ? await db.user.findUnique({ where: { id: r.userId } }).catch(() => null) : null
        // ── Walk-in-looking online customers (field report: "only his ticket
        // number shows as a walk-in customer, not online, and no data of the
        // customer like name"). The old endpoint returned
        // customerName = walkInCustomerName ONLY and customerAvatar = null
        // ALWAYS — an ONLINE customer's name/avatar/phone were never read
        // from the locally-synced User row, so the desktop queue rendered
        // every online customer with no identity (UI falls back to the
        // walk-in look). Use the user row first, walk-in fields as fallback;
        // localize the avatar URL for the local file store (cloud proxy
        // fallback inside localizeFileUrl for not-yet-downloaded blobs).
        let customerAvatar = null
        if (user && user.avatarUrl) {
          try {
            customerAvatar = await localizeFileUrl(user.avatarUrl)
          } catch { customerAvatar = user.avatarUrl }
        }
        entries.push({
          id: r.id,
          queueNumber: r.displayNumber,
          customerName: (user && user.fullName) || r.walkInCustomerName || null,
          customerPhone: (user && user.phoneNumber) || null,
          customerAvatar,
          customerId: r.userId || null,
          isOnlineCustomer: !!(r.userId && user),
          serviceName: service ? service.name : null,
          serviceNameAr: service?.nameAr || null,
          serviceNameFr: service?.nameFr || null,
          joinedAt: r.joinedAt instanceof Date ? r.joinedAt.toISOString() : String(r.joinedAt),
          status: r.status,
          position: r.status === 'WAITING' ? (entries.length - entries.filter((e) => e.status === 'WAITING').length + 1) : 0,
          isWalkIn: r.isWalkIn || false,
          walkInCustomerName: r.walkInCustomerName || null,
          // 0.6.108 — return the REAL import token. The old hardcoded null
          // killed the full-screen "show QR" affordance for walk-ins in LAN
          // mode (the cloud GET /queue returns res.importToken — parity).
          importToken: r.importToken || null,
          preferredTime: r.preferredTime || null,
          fixedTimeEnabled: r.fixedTimeEnabled || false,
          postponeCount: r.postponeCount || 0,
        })
      }

      return c.json({ entries })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/queue error:', error)
      return c.json({ success: false, error: 'Failed to load queue', detail: error?.message || String(error) }, 500)
    }
  })

  // PATCH /api/agency/queue/:id — complete / no_show / cancel
  app.patch('/api/agency/queue/:id', authMiddleware, async (c) => {
    try {
      const reservationId = c.req.param('id')
      const body = await c.req.json().catch(() => ({}))
      const { action } = body

      if (!['complete', 'no_show', 'cancel', 'serve', 'recall'].includes(action)) {
        return c.json({ success: false, error: 'Invalid action' }, 400)
      }

      // UNIFIED QUEUE parity: status updates are queue management — require
      // canManageQueue like every other queue route (the cloud PATCH
      // enforces enforceQueueStaffAuthority; the local gate was missing).
      const patchQueueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!patchQueueGate.ok) return c.json(patchQueueGate.body, patchQueueGate.status)

      const reservation = await db.reservation.findUnique({ where: { id: reservationId } })
      if (!reservation) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      // Both the central and local paths use THIS delta mapping, so the local
      // mirror always matches the authoritative central outcome.
      const updateData = queueActionUpdateData(action, new Date())

      // ── Enhanced Online Operational Mode (UNIFIED QUEUE) ──
      // Route the status update through the CENTRAL API when it is reachable
      // (definitive source of truth; atomic OCC-guarded transaction there),
      // then mirror the authoritative result locally. The renderer's
      // idempotency key is forwarded so a retransmission maps to the SAME
      // central execution.
      const patchIdempotencyKey = c.req.header('X-Idempotency-Key') || c.req.header('x-idempotency-key')
      if (cloudOnlineFast() === true) {
        const central = await callCentralQueueApi(
          'PATCH',
          `/api/agency/queue/${reservationId}`,
          { action },
          { idempotencyKey: patchIdempotencyKey },
        )
        if (central.ok && central.data && central.data.success !== false) {
          await applyCentralStatusLocally(reservationId, action)
          const mirrored = await db.reservation.findUnique({ where: { id: reservationId } }).catch(() => null)
          const merged = mirrored || { ...reservation, ...queueActionUpdateData(action, new Date()) }
          // Task 75: the payload MUST carry agencyId — broadcastLocalRealtime
          // routes queue:* events by data.agencyId.
          emitEvent('queue:updated', { agencyId: merged.agencyId || reservation.agencyId, reservationId, action, reservation: merged, ...updateData })
          return c.json({ success: true, reservation: merged, source: 'central' })
        }
        if (central.errorKind === 'AUTH') {
          return c.json({
            success: false,
            error: (central.data && central.data.error) || 'Session rejected by the central server — please sign in again',
            code: 'CENTRAL_AUTH_REJECTED',
          }, central.status === 423 ? 423 : 401)
        }
        if (central.errorKind === 'CLIENT') {
          return c.json(central.data || { success: false, error: 'Central queue rejected the request' }, central.status)
        }
        if (central.errorKind === 'CONFLICT') {
          return c.json({ success: false, error: 'Ticket state changed concurrently — please retry', shouldRetry: true }, 409)
        }
        // UNREACHABLE → fall through to the local outbox path below.
        console.warn('[LocalAPI] queue/:id PATCH: central update unavailable (' + (central.error || central.errorKind) + ') — using local outbox path')
      }

      // UNIFIED QUEUE (offline path): OCC conditional update — flip ONLY if
      // the status is unchanged since the pre-read, so a concurrent claim
      // (sync pull) can no longer be clobbered by a stale action click.
      const updatedReservation = await withOutboxTransaction(async (tx) => {
        const occ = await tx.reservation.updateMany({
          where: { id: reservationId, status: reservation.status },
          data: updateData,
        })
        if (occ.count === 0) {
          const conflictErr = new Error('Ticket state changed — concurrent update')
          conflictErr.code = 'QUEUE_ACTION_CONFLICT'
          throw conflictErr
        }
        // Part Q: outcome row is atomic with the state flip. The logged
        // outcome merges the pre-read with the intended delta (deterministic
        // desired-state replay per Part V).
        await logDeterministicOutcome('Reservation', reservationId, 'update', { ...reservation, ...updateData }, null, { tx })
        // Parity with the cloud PATCH: terminal actions unlink the counter.
        if (['complete', 'no_show', 'cancel'].includes(action)) {
          await tx.counter.updateMany({
            where: { currentReservationId: reservationId },
            data: { currentReservationId: null },
          })
        }
        return { ...reservation, ...updateData }
      })

      // Task 75: the payload MUST carry agencyId — broadcastLocalRealtime
      // routes queue:* events by data.agencyId, and without it the event was
      // silently dropped (no live update anywhere).
      emitEvent('queue:updated', { agencyId: updatedReservation.agencyId, reservationId, action, reservation: updatedReservation, ...updateData })
      // 0.6.89 — QUEUE event: LOCAL (offline) queue action only — the central
      // fast path above returns early, so reaching this line means the write
      // happened on the local outbox path (no cloud-side log yet).
      // 0.6.110 — CRASH FIX: this block read `existing.joinedAt`/`existing.calledAt`
      // but `existing` was never in scope (the pre-read row is `reservation`),
      // so complete/serve/recall THREW after the DB write had already
      // committed — the client got 500 "Failed to update reservation" although
      // the ticket actually changed. Use the pre-read row (joinedAt/calledAt
      // are never modified by queueActionUpdateData) and wrap the whole log
      // call so a logging failure can never turn a committed write into a 500.
      try {
        require('./lib/queue-event').queueEvent(
          action === 'complete' ? 'ticket_completed'
            : action === 'no_show' ? 'ticket_no_show'
              : action === 'cancel' ? 'ticket_cancelled'
                : action === 'recall' ? 'ticket_recalled'
                  : 'ticket_claimed',
          'LAN queue action ' + action + ': ' + (updatedReservation.displayNumber || reservationId) + ' → ' + (updatedReservation.status || '?'),
          {
            agencyId: updatedReservation.agencyId,
            ticketId: reservationId,
            ticketNumber: updatedReservation.displayNumber,
            serviceId: updatedReservation.serviceId,
            counterId: updatedReservation.counterId || undefined,
            status: updatedReservation.status,
            waitMs: (action === 'serve' || action === 'recall') && reservation.joinedAt ? Date.now() - new Date(reservation.joinedAt).getTime() : undefined,
            serviceMs: action === 'complete' && reservation.calledAt ? Date.now() - new Date(reservation.calledAt).getTime() : undefined,
          },
        )
      } catch (logErr) {
        console.warn('[LocalAPI] queue/:id PATCH queue-event log failed (write already committed):', logErr && logErr.message)
      }
      return c.json({ success: true, reservation: updatedReservation })
    } catch (error) {
      if (error && error.code === 'QUEUE_ACTION_CONFLICT') {
        return c.json({ success: false, error: 'Ticket state changed concurrently — please retry', shouldRetry: true }, 409)
      }
      console.error('[LocalAPI] /api/agency/queue/:id PATCH error:', error)
      return c.json({ success: false, error: 'Failed to update reservation' }, 500)
    }
  })

  // GET /api/agency/stats — queue statistics
  app.get('/api/agency/stats', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated' }, 403)
      }

      const startMs = todayStartMs()
      const endMs = todayEndMs()

      const agency = await db.agency.findUnique({ where: { id: agencyId } }).catch(() => null)
      const branchRows = await db.branch.findMany({ where: { agencyId }, select: { id: true } }).catch(() => [])
      const branchIds = branchRows.map((b) => b.id)

      const [waiting, called, serving, completed, cancelled, noShow, total, activeCounters, walkInCount, onlineReservationCount] = await Promise.all([
        db.reservation.count({ where: { agencyId, status: 'WAITING' } }),
        db.reservation.count({ where: { agencyId, status: 'CALLED' } }),
        db.reservation.count({ where: { agencyId, status: 'SERVING' } }),
        db.reservation.count({ where: { agencyId, status: 'COMPLETED', completedAt: { gte: startMs, lte: endMs } } }),
        db.reservation.count({ where: { agencyId, status: 'CANCELLED', cancelledAt: { gte: startMs, lte: endMs } } }),
        db.reservation.count({ where: { agencyId, status: 'NO_SHOW', skippedAt: { gte: startMs, lte: endMs } } }),
        db.reservation.count({ where: { agencyId, joinedAt: { gte: startMs, lte: endMs } } }),
        branchIds.length > 0
          ? db.counter.count({ where: { branchId: { in: branchIds }, isActive: true } })
          : Promise.resolve(0),
        db.reservation.count({ where: { agencyId, isWalkIn: true, joinedAt: { gte: startMs, lte: endMs } } }),
        db.reservation.count({ where: { agencyId, isWalkIn: false, userId: { not: null }, joinedAt: { gte: startMs, lte: endMs } } }),
      ])

      // Queue settings (paused state)
      const queueSettings = await db.queueSettings.findFirst({ where: { agencyId } }).catch(() => null)
      const isPaused = queueSettings ? queueSettings.isPaused === 1 || queueSettings.isPaused === true : false

      const result = {
        todayReservations: total,
        currentlyWaiting: waiting,
        servedToday: completed,
        noShowCount: noShow,
        cancelledCount: cancelled,
        avgWaitTime: agency?.averageServiceTime || 10,
        currentQueueNumber: queueSettings?.currentServingNumber ? String(queueSettings.currentServingNumber) : '—',
        isPaused,
        peakHour: '—',
        avgRating: 0,
        totalRatings: 0,
        completionRate: 0,
        noShowRate: 0,
        hourlyWaitTime: new Array(24).fill(0),
        ratingDistribution: new Array(5).fill(0),
        subscriptionStatus: agency?.subscriptionStatus
          || 'ACTIVE',  // Default to ACTIVE in offline mode if not set
        estimatedWaitRange: { minMinutes: 0, maxMinutes: 0, confidence: 'LOW' },
        activeCounters,
        walkInCount,
        onlineReservationCount,
      }
      return c.json(result)
    } catch (error) {
      console.error('[LocalAPI] /api/agency/stats error:', error)
      return c.json({ success: false, error: 'Failed to load stats', detail: error?.message || String(error) }, 500)
    }
  })

  // ─── 0.6.20 audit fix — GET /api/agency/services/policy ───────────────────
  // Cloud contract (Task C): { success, policy: { agencyCategory,
  // servicePriceMode, enforce } | null } — drives the "price required" UI in
  // agency-settings. The ServicePolicy model is cloud-managed (not part of
  // the sync registry / local schema yet), so the honest local answer is the
  // SAME shape with policy:null — exactly what the cloud returns when no
  // policy row is configured (the UI then treats price as optional).
  // MUST be declared before any /api/agency/services/:id-style route so
  // Hono never treats 'policy' as an id.
  app.get('/api/agency/services/policy', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: true, policy: null })
      const agencyRow = await db.agency.findUnique({ where: { id: agencyId }, select: { category: true } })
      // No local ServicePolicy table → no configured policy → null (cloud parity).
      void agencyRow
      return c.json({ success: true, policy: null })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/services/policy error:', error)
      return c.json({ success: true, policy: null })
    }
  })

  // GET /api/agency/services — list services (alias for /api/services)
  app.get('/api/agency/services', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated' }, 403)
      }
      const services = await db.service.findMany({
        where: { agencyId, isActive: true },
        orderBy: { name: 'asc' },
      })
      return c.json({ services })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/services error:', error)
      return c.json({ success: false, error: 'Failed to load services', detail: error?.message || String(error) }, 500)
    }
  })

  // POST /api/agency/services — create service (alias for /api/services)
  app.post('/api/agency/services', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)
      // Task 37-d: service management needs canManageServices (owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageServices')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      // 0.6.167 — plan limit: maxActiveQueuesPerBranch, same contract as the
      // /api/services twin above (a Service IS the local "queue"; ACTIVE
      // service count = the local per-branch active-queue count). Fail-open.
      try {
        const limits = await resolveEffectivePlanLimits(agencyId)
        if (limits && limits.benefits && limits.benefits.maxActiveQueuesPerBranch !== -1 && limits.benefits.maxActiveQueuesPerBranch != null) {
          const activeQueueCount = await db.service.count({ where: { agencyId, isActive: true } })
          if (activeQueueCount >= Number(limits.benefits.maxActiveQueuesPerBranch)) {
            return c.json({ success: false, code: 'PLAN_LIMIT_REACHED', error: `Your ${limits.displayName} plan allows up to ${limits.benefits.maxActiveQueuesPerBranch} active queues. Upgrade your subscription to add more.`, limit: Number(limits.benefits.maxActiveQueuesPerBranch), current: activeQueueCount }, 403)
          }
        }
      } catch (limitErr) { console.warn('[LocalAPI] Queue plan-limit check skipped:', limitErr && limitErr.message) }
      const body = await c.req.json()
      const { name, nameAr, nameFr, prefix } = body
      if (!name) return c.json({ success: false, error: 'Service name is required' }, 400)
      // Part Q: business write + outbox row commit atomically.
      const service = await withOutboxTransaction(async (tx) => {
        const created = await tx.service.create({
          data: {
            agencyId,
            name,
            nameAr: nameAr || null,
            nameFr: nameFr || null,
            // Task 37-a: Service has NO averageServiceTime column (it lives on
            // Agency — schema.prisma) — including it here threw a
            // PrismaClientValidationError and 500'd EVERY service add.
            // prefix is NOT NULL (String @default("A")) — an explicit null
            // would throw the same way, so fall back to '' instead.
            prefix: prefix || '',
            isActive: true,
          },
        })
        // Canonical replay (round-7): id-preserving record-level create.
        await logDeterministicOutcome('Service', created.id, 'create', created, null, { tx })
        return created
      })
      emitEvent('service:created', { agencyId, service })
      return c.json({ success: true, data: service }, 201)
    } catch (error) {
      console.error('[LocalAPI] Create service error:', error)
      return c.json({ success: false, error: 'Failed to create service' }, 500)
    }
  })

  // GET /api/agency/activity — recent activity events (for dashboard feed)
  app.get('/api/agency/activity', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated' }, 403)
      }
      // Fetch recent reservations with status changes as activity events
      const recent = await db.reservation.findMany({
        where: { agencyId },
        orderBy: { joinedAt: 'desc' },
        take: 10,
      })
      // Build service lookup map
      const servicesIds = new Set()
      for (const r of recent) {
        if (r.serviceId) servicesIds.add(r.serviceId)
      }
      const serviceList = servicesIds.size > 0 ? await db.service.findMany({ where: { id: { in: [...servicesIds] } } }).catch(() => []) : []
      const serviceMap = new Map(serviceList.map((s) => [s.id, s]))
      const events = recent.map((r) => ({
        id: r.id,
        eventType: r.status === 'COMPLETED' ? 'completed' : r.status === 'CANCELLED' ? 'cancelled' : r.status === 'NO_SHOW' ? 'no_show' : r.status === 'CALLED' ? 'called' : 'joined',
        eventKey: r.status === 'COMPLETED' ? 'customerCompletedService' : r.status === 'CANCELLED' ? 'customerCancelledRes' : r.status === 'NO_SHOW' ? 'customerNoShow' : r.status === 'CALLED' ? 'customerWasCalled' : 'customerJoinedQueue',
        customerName: r.walkInCustomerName || 'Walk-in',
        queueNumber: r.displayNumber || String(r.queueNumber),
        timestamp: r.joinedAt instanceof Date ? r.joinedAt.toISOString() : String(r.joinedAt),
        serviceName: serviceMap.get(r.serviceId)?.name || null,
      }))
      return c.json({ success: true, events })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/activity error:', error)
      return c.json({ success: false, error: 'Failed to load activity', detail: error?.message || String(error) }, 500)
    }
  })

  // POST /api/queue/pause — explicit pause (used by SimpleMobileDashboard)
  app.post('/api/queue/pause', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)
      // Task 37-d: queue actions need canManageQueue (owners bypass).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)
      const existing = await db.queueSettings.findFirst({ where: { agencyId } }).catch(() => null)
      // Part V: replayed as the DESIRED STATE (isPaused=true), not an action.
      // Part Q: state change + outbox row commit atomically.
      const qsOutcome = await withOutboxTransaction(async (tx) => {
        let row = null
        if (existing) {
          row = await tx.queueSettings.update({ where: { id: existing.id }, data: { isPaused: true, pausedAt: new Date() } })
        } else {
          row = await tx.queueSettings.create({ data: { agencyId, isPaused: true, pausedAt: new Date() } })
        }
        await logDeterministicOutcome('QueueSettings', row && row.id, 'update', row, null, { tx })
        return row
      })
      // Task 75: EMPTY payload meant the router dropped the event (no
      // agencyId) — dashboards never saw pause state change live.
      emitEvent('queue:paused', { agencyId, action: 'pause' })
      // 0.6.89 — QUEUE event: LAN pause (local state + outbox).
      require('./lib/queue-event').queueEvent(
        'queue_paused',
        'LAN queue paused (agency ' + agencyId + ')',
        { agencyId, status: 'PAUSED' },
      )
      return c.json({ success: true, isPaused: true })
    } catch (error) {
      console.error('[LocalAPI] /api/queue/pause error:', error)
      return c.json({ success: false, error: 'Failed to pause' }, 500)
    }
  })

  // POST /api/queue/resume — explicit resume (used by SimpleMobileDashboard)
  app.post('/api/queue/resume', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)
      // Task 37-d: queue actions need canManageQueue (owners bypass).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)
      const existing = await db.queueSettings.findFirst({ where: { agencyId } }).catch(() => null)
      // Part V: replayed as the DESIRED STATE (isPaused=false), not an action.
      // Part Q: state change + outbox row commit atomically.
      let qsOutcome = null
      if (existing) {
        qsOutcome = await withOutboxTransaction(async (tx) => {
          const row = await tx.queueSettings.update({ where: { id: existing.id }, data: { isPaused: false, pausedAt: null } })
          await logDeterministicOutcome('QueueSettings', row && row.id, 'update', row, null, { tx })
          return row
        })
      }
      // Task 75: EMPTY payload meant the router dropped the event (no
      // agencyId) — dashboards never saw resume state change live.
      emitEvent('queue:resumed', { agencyId, action: 'resume' })
      // 0.6.89 — QUEUE event: LAN resume (local state + outbox).
      require('./lib/queue-event').queueEvent(
        'queue_resumed',
        'LAN queue resumed (agency ' + agencyId + ')',
        { agencyId, status: 'OPEN' },
      )
      return c.json({ success: true, isPaused: false })
    } catch (error) {
      console.error('[LocalAPI] /api/queue/resume error:', error)
      return c.json({ success: false, error: 'Failed to resume' }, 500)
    }
  })

  // POST /api/agency/queue/toggle-pause
  app.post('/api/agency/queue/toggle-pause', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated' }, 403)
      }
      // Task 37-d: queue actions need canManageQueue (owners bypass).
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)
      const existing = await db.queueSettings.findFirst({ where: { agencyId } }).catch(() => null)
      const currentPaused = existing ? (existing.isPaused === 1 || existing.isPaused === true) : false
      const now = new Date()
      // Part V: the replayed mutation expresses the DESIRED STATE (paused=true/false),
      // never a toggle instruction whose effect depends on remote state.
      // Part Q: state change + outbox row commit atomically.
      const qsOutcome = await withOutboxTransaction(async (tx) => {
        let row = null
        if (existing) {
          row = await tx.queueSettings.update({
            where: { id: existing.id },
            data: { isPaused: !currentPaused, pausedAt: !currentPaused ? now : null },
          })
        } else {
          row = await tx.queueSettings.create({
            data: { agencyId, isPaused: true, pausedAt: now },
          })
        }
        await logDeterministicOutcome('QueueSettings', row && row.id, 'update', row, null, { tx })
        return row
      })
      emitEvent('queue:pause-toggled', { agencyId, isPaused: !currentPaused })
      // 0.6.89 — QUEUE event: LAN pause toggle (local state + outbox).
      require('./lib/queue-event').queueEvent(
        !currentPaused ? 'queue_paused' : 'queue_resumed',
        'LAN queue ' + (!currentPaused ? 'paused' : 'resumed') + ' via toggle (agency ' + agencyId + ')',
        { agencyId, status: !currentPaused ? 'PAUSED' : 'OPEN' },
      )
      return c.json({ success: true, isPaused: !currentPaused })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/queue/toggle-pause error:', error)
      return c.json({ success: false, error: 'Failed to toggle pause' }, 500)
    }
  })

  // POST /api/agency/queue/walk-in — create walk-in reservation
  app.post('/api/agency/queue/walk-in', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated' }, 403)
      }
      const body = await c.req.json().catch(() => ({}))
      const { customerName, serviceId, phone } = body
      if (!serviceId || !customerName) {
        return c.json({ success: false, error: 'Service and name are required' }, 400)
      }

      // 0.6.149 — manual walk-in CUSTOM SLOT (parity with the cloud route):
      // optional reservedDate (YYYY-MM-DD, not in the past) + preferredTime
      // (HH:MM 24h). The ticket is WAITING either way; the callable criteria
      // (FUTURE_DATE / FIXED_TIME_LATER) keep it non-callable until the slot.
      const slotReservedDate = typeof body.reservedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.reservedDate) ? body.reservedDate : ''
      const slotPreferredTime = typeof body.preferredTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(body.preferredTime) ? body.preferredTime : ''
      if (slotReservedDate) {
        const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Algiers', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
        if (slotReservedDate < p) {
          return c.json({ success: false, error: 'Walk-in reservation date cannot be in the past' }, 400)
        }
      }

      // Task 37-d: open/paused/full gates (mirror of the cloud walk-in path).
      const issuanceGate = await checkQueueIssuanceGates(agencyId)
      if (issuanceGate) return c.json(issuanceGate.body, issuanceGate.status)

      // Get next queue number. Task 37-d fix: Reservation.queueNumber is an
      // INT column and `customerName` does not exist on the model — the old
      // prefixed-string + unknown-field create was a guaranteed
      // PrismaClientValidationError 500 on every walk-in. Numbering now uses
      // the same source as POST /api/reservations (queueSettings.lastIssuedNumber).
      const service = await db.service.findUnique({ where: { id: serviceId } })
      if (!service || service.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Service not found' }, 404)
      }

      // ── Enhanced Online Operational Mode (UNIFIED QUEUE) ──
      // Reservation-creation is routed through the CENTRAL API when online:
      // the walk-in is created there inside one atomic transaction (queue
      // number allocation + capacity + audit + SyncChange), then mirrored
      // into the local DB. Bonus parity: the cloud response carries a REAL
      // cloud-verifiable QR importToken (the local path cannot mint one).
      const walkInIdempotencyKey = c.req.header('X-Idempotency-Key') || c.req.header('x-idempotency-key')
      if (cloudOnlineFast() === true) {
        const central = await callCentralQueueApi(
          'POST',
          '/api/agency/queue/walk-in',
          {
            agencyId,
            serviceId,
            customerName,
            // 0.6.149 — forward the custom slot to the central transaction.
            ...(slotReservedDate ? { reservedDate: slotReservedDate } : {}),
            ...(slotPreferredTime ? { preferredTime: slotPreferredTime } : {}),
          },
          { idempotencyKey: walkInIdempotencyKey },
        )
        if (central.ok && central.data && central.data.success && central.data.reservation) {
          await mirrorCentralReservationCreate(central.data.reservation)
          emitEvent('queue:walk-in', { agencyId, reservation: central.data.reservation })
          return c.json({ success: true, reservation: central.data.reservation, source: 'central' }, 201)
        }
        if (central.errorKind === 'AUTH') {
          return c.json({
            success: false,
            error: (central.data && central.data.error) || 'Session rejected by the central server — please sign in again',
            code: 'CENTRAL_AUTH_REJECTED',
          }, central.status === 423 ? 423 : 401)
        }
        if (central.errorKind === 'CLIENT') {
          return c.json(central.data || { success: false, error: 'Central queue rejected the walk-in' }, central.status)
        }
        if (central.errorKind === 'CONFLICT') {
          return c.json({ success: false, error: 'Walk-in conflict at the central queue — please retry', shouldRetry: true }, 409)
        }
        // UNREACHABLE → fall through to the local outbox path below.
        console.warn('[LocalAPI] walk-in: central creation unavailable (' + (central.error || central.errorKind) + ') — using local outbox path')
      }

      const now = new Date()
      // 0.6.97 audit — same issuance discipline as POST /api/reservations: the
      // number cursor read moved INSIDE the transaction and the whole walk-in
      // issuance is serialized by the branch queue write lock, so a walk-in
      // racing a kiosk ticket can never duplicate a ticket number.
      const reservation = await withQueueWriteLock(() => withOutboxTransaction(async (tx) => {
        const qsTx = await tx.queueSettings.findFirst({ where: { agencyId } })
        const newWalkInNumber = (qsTx?.lastIssuedNumber || 0) + 1
        const displayNumber = `${service.prefix || 'A'}${String(newWalkInNumber).padStart(3, '0')}`

        const created = await tx.reservation.create({
          data: {
            id: require('crypto').randomUUID(),
            agencyId,
            serviceId,
            userId: sessionUser.id,
            queueNumber: newWalkInNumber,
            displayNumber,
            status: 'WAITING',
            walkInCustomerName: customerName,
            isWalkIn: true,
            joinedAt: now,
            estimatedWait: 0,
            // 0.6.149 — offline custom-slot parity: same columns, same callable
            // criteria as the cloud, so an offline scheduled walk-in can never
            // be called early after a later sync/replay.
            reservedDate: slotReservedDate || null,
            preferredTime: slotPreferredTime || null,
            fixedTimeEnabled: !!slotPreferredTime,
          },
        })
        // Keep the global issued-number cursor in lockstep (same transaction).
        if (qsTx) {
          await tx.queueSettings.update({ where: { id: qsTx.id }, data: { lastIssuedNumber: newWalkInNumber } })
        } else {
          await tx.queueSettings.create({
            data: { agencyId, lastIssuedNumber: newWalkInNumber, currentServingNumber: 0, isPaused: false },
          })
        }
        // Part Q: the outbox row commits ATOMICALLY with the walk-in ticket.
        // Canonical replay (round-7): the cloud POST route is customer-only
        // (403 for owners) — replay as a record-level create like /api/reservations.
        await logDeterministicOutcome('Reservation', created.id, 'create', created, null, { tx })
        return created
      }))

      // Task 75: the payload MUST carry agencyId — the router routes queue:*
      // by data.agencyId and silently dropped this event before, so a staff
      // walk-in never appeared live on other views.
      emitEvent('queue:walk-in', { agencyId, reservation })
      // 0.6.89 — QUEUE event: LAN walk-in on the LOCAL outbox path (the
      // central fast path above returns early — the cloud logs that one).
      require('./lib/queue-event').queueEvent(
        'ticket_created_walkin',
        'Offline walk-in created: ' + (reservation.displayNumber || '?') + ' (queued for cloud push)',
        {
          agencyId,
          ticketId: reservation.id,
          ticketNumber: reservation.displayNumber,
          serviceId,
          serviceName: service.name,
          source: 'walkin',
          status: 'WAITING',
        },
      )
      return c.json({ success: true, reservation })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/queue/walk-in error:', error)
      return c.json({ success: false, error: 'Failed to create walk-in' }, 500)
    }
  })

  // GET /api/agency/announcements — list announcements
  app.get('/api/agency/announcements', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      // Round 16: a session without an agency used to feed Prisma
      // agencyId: null → validation error → 500. An empty list is the
      // honest pre-wizard answer.
      if (!agencyId) {
        return c.json({ announcements: [] })
      }
      const announcements = await db.announcement.findMany({
        where: { agencyId, isActive: true },
        orderBy: { createdAt: 'desc' },
        take: 10,
      })
      return c.json({ announcements })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/announcements error:', error)
      return c.json({ success: false, error: 'Failed to load announcements' }, 500)
    }
  })

  // POST /api/agency/announcements — create announcement
  app.post('/api/agency/announcements', authMiddleware, async (c) => {
    return c.json({ success: true, message: 'Announcement created (offline)' })
  })

  // DELETE /api/agency/announcements?id= — delete announcement
  app.delete('/api/agency/announcements', authMiddleware, async (c) => {
    return c.json({ success: true })
  })

  // GET /api/agency/analytics — service analytics
  app.get('/api/agency/analytics', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated' }, 403)
      }
      const startMs = todayStartMs()
      const endMs = todayEndMs()
      const services = await db.service.findMany({ where: { agencyId, isActive: true } })
      const result = services.map(async (s) => {
        const completed = await db.reservation.count({
          where: { agencyId, serviceId: s.id, status: 'COMPLETED', completedAt: { gte: startMs, lte: endMs } },
        })
        return { serviceId: s.id, name: s.name, prefix: s.prefix, served: completed }
      })
      return c.json({ success: true, services: await Promise.all(result) })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/analytics error:', error)
      return c.json({ success: false, error: 'Failed to load analytics' }, 500)
    }
  })

  // GET /api/agency/history — reservation history
  // Matches the cloud API response format expected by AgencyHistorySheet:
  //   { reservations: [...], total: N, page: N, limit: N, totalPages: N }
  app.get('/api/agency/history', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated' }, 403)
      }
      const status = c.req.query('status')
      const search = c.req.query('search')
      const page = parseInt(c.req.query('page') || '1', 10)
      const limit = parseInt(c.req.query('limit') || '20', 10)
      const skip = (page - 1) * limit
      const where = { agencyId }
      if (status && status !== 'ALL') where.status = status
      if (search) {
        where.OR = [
          { customerName: { contains: search } },
          { walkInCustomerName: { contains: search } },
          { displayNumber: { contains: search } },
          { customerPhone: { contains: search } },
        ]
      }

      const [reservations, total] = await Promise.all([
        db.reservation.findMany({
          where,
          orderBy: { joinedAt: 'desc' },
          take: limit,
          skip,
        }),
        db.reservation.count({ where }),
      ])
      const totalPages = Math.max(1, Math.ceil(total / limit))
      return c.json({
        success: true,
        reservations,
        total,
        page,
        limit,
        totalPages,
      })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/history error:', error)
      return c.json({ success: false, error: 'Failed to load history' }, 500)
    }
  })

  // GET /api/agency/history/:id — single reservation detail (for history sheet detail view)
  app.get('/api/agency/history/:id', authMiddleware, async (c) => {
    try {
      const reservationId = c.req.param('id')
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)

      const reservation = await db.reservation.findUnique({
        where: { id: reservationId },
      })
      if (!reservation || reservation.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation not found' }, 404)
      }

      // Enrich with service data
      const service = reservation.serviceId
        ? await db.service.findUnique({ where: { id: reservation.serviceId } }).catch(() => null)
        : null
      const user = reservation.userId
        ? await db.user.findUnique({ where: { id: reservation.userId } }).catch(() => null)
        : null

      return c.json({
        ...reservation,
        serviceName: service?.name || null,
        serviceNameAr: service?.nameAr || null,
        serviceNameFr: service?.nameFr || null,
        customerPhone: user?.phoneNumber || null,
        customerName: user?.fullName || reservation.walkInCustomerName || null,
      })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/history/:id error:', error)
      return c.json({ success: false, error: 'Failed to load reservation' }, 500)
    }
  })

  // GET /api/agency/subscription — subscription status from local Agency record
  // Subscription data (tier, status, dates) is embedded in the Agency table and
  // synced to local SQLite at login. Task 31-C (BUG 11): SubscriptionPlan +
  // PlanFeature ARE synced locally (sync-registry syncOrder 2/3 — the old
  // "NOT synced" comment was stale) and Transaction is synced APPEND_ONLY, so
  // the plan catalog and recent payments are mirrored with the exact cloud
  // queries (agency.ts GET /subscription) instead of hardcoded empty arrays.
  // Payment/cancellation/unsubscribe actions still require cloud.
  // ── 0.6.46 — subscription reconcile helper ────────────────────────────────
  // A Chargily checkout that settles on the CLOUD (hosted-page poll, webhook,
  // or another device's result view) used to leave the desktop mirror at
  // PENDING forever: the sync engine only re-carries the Agency row when the
  // cloud marks it dirty, so the stale status survived restarts AND data
  // resets. This helper upserts the cloud's subscription snapshot into the
  // local agency row so every local reader (subscription page, queue gates)
  // sees the truth. Best-effort by design — never throws.
  async function reconcileLocalSubscriptionFromCloud(agencyId, sub) {
    if (!db || !agencyId || !sub || typeof sub !== 'object') return false
    try {
      const data = {}
      if (typeof sub.currentPlan === 'string' && sub.currentPlan) data.subscriptionTier = sub.currentPlan
      if (typeof sub.status === 'string' && sub.status) data.subscriptionStatus = sub.status
      if (sub.subscriptionStartsAt) data.subscriptionStartsAt = sub.subscriptionStartsAt
      if (sub.subscriptionExpiresAt) data.subscriptionExpiresAt = sub.subscriptionExpiresAt
      if (Object.keys(data).length === 0) return false
      const current = await db.agency.findUnique({
        where: { id: agencyId },
        select: { subscriptionTier: true, subscriptionStatus: true, subscriptionStartsAt: true, subscriptionExpiresAt: true },
      })
      if (!current) return false
      const differs =
        current.subscriptionTier !== data.subscriptionTier ||
        current.subscriptionStatus !== data.subscriptionStatus ||
        String(current.subscriptionStartsAt || '') !== String(data.subscriptionStartsAt || '') ||
        String(current.subscriptionExpiresAt || '') !== String(data.subscriptionExpiresAt || '')
      if (!differs) return false
      await db.agency.update({ where: { id: agencyId }, data })
      console.log('[LocalAPI] subscription reconciled from cloud:', agencyId, '→', data.subscriptionStatus, '/', data.subscriptionTier)
      return true
    } catch (err) {
      console.warn('[LocalAPI] subscription reconcile failed (non-fatal):', err?.message || err)
      return false
    }
  }

  /** Cloud-first fetch of the caller's subscription snapshot (null offline). */
  async function fetchCloudSubscription(query) {
    if (!sessionToken) return null
    try {
      const res = await fetch(cloudBaseUrl() + '/api/agency/subscription' + (query || ''), {
        headers: { Authorization: `Bearer ${sessionToken}` },
        signal: AbortSignal.timeout(30000),
      })
      if (!res.ok) return null
      return await res.json().catch(() => null)
    } catch {
      return null // offline / cloud unreachable — caller falls back to local
    }
  }

  app.get('/api/agency/subscription', authMiddleware, async (c) => {
    try {
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))

      // ── 0.6.46 — CLOUD-FIRST with local reconcile ────────────────────────
      // The subscription page is payment-critical: when the desktop is
      // ONLINE the cloud snapshot is the truth (a checkout can settle there
      // through the hosted-page poll, the webhook or another device — none
      // of which touch this mirror until the next dirty-field sync). Serve
      // the cloud response and reconcile the local agency row; any failure
      // (offline, timeout, non-OK) falls through to the local mirror below.
      const cloudSub = await fetchCloudSubscription(c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : '')
      if (cloudSub && (cloudSub.success !== false)) {
        if (agencyId) {
          await reconcileLocalSubscriptionFromCloud(agencyId, cloudSub)
        }
        return c.json(cloudSub, 200)
      }

      // Cloud parity (agency.ts:3393-3403): the active plan catalog is
      // embedded in EVERY response — even when the session has no agency.
      // Enterprise custom plans appear only for their owner agency.
      let availablePlans = []
      try {
        availablePlans = await db.subscriptionPlan.findMany({
          where: {
            isActive: true,
            OR: [
              { isEnterprise: false },
              ...(agencyId ? [{ isEnterprise: true, ownerAgencyId: agencyId }] : []),
            ],
          },
          include: { features: true },
          orderBy: { sortOrder: 'asc' },
        })
      } catch (planErr) {
        console.warn('[LocalAPI] subscription plan catalog query failed:', planErr?.message || planErr)
      }

      // Cloud parity (agency.ts:3455-3469): last 10 payment transactions with
      // the snapshot fields the subscription page renders.
      let recentTransactions = []
      if (agencyId) {
        try {
          const transactions = await db.transaction.findMany({
            where: { agencyId },
            orderBy: { createdAt: 'desc' },
            take: 10,
          })
          recentTransactions = transactions.map((tx) => ({
            id: tx.id,
            amount: tx.amount,
            amountPaid: tx.amountPaid ?? null,
            planName: tx.planName ?? null,
            plan: tx.plan,
            method: tx.paymentMethod,
            status: tx.status,
            rejectionReason: tx.rejectionReason ?? null,
            reviewedAt: tx.reviewedAt ? new Date(tx.reviewedAt).toISOString() : null,
            createdAt: new Date(tx.createdAt).toISOString(),
          }))
        } catch (txErr) {
          console.warn('[LocalAPI] recent transactions query failed:', txErr?.message || txErr)
        }
      }

      if (!agencyId) {
        return c.json({
          // Task 32 (bug A companion): the built-in default tier is FREE, not
          // BASIC — mirrors the cloud's currentPlan fallback (agency.ts:3479).
          currentPlan: 'FREE',
          status: 'INACTIVE',
          subscriptionStartsAt: null,
          subscriptionExpiresAt: null,
          daysRemaining: null,
          isExpired: false,
          isExpiringSoon: false,
          availablePlans,
          recentTransactions,
        })
      }

      const agency = await db.agency.findUnique({
        where: { id: agencyId },
        select: {
          subscriptionTier: true,
          subscriptionStatus: true,
          subscriptionStartsAt: true,
          subscriptionExpiresAt: true,
          subscriptionPlanId: true,
        },
      })

      if (!agency) {
        return c.json({
          // Task 32 (bug A companion): FREE, not BASIC — cloud parity.
          currentPlan: 'FREE',
          status: 'INACTIVE',
          subscriptionStartsAt: null,
          subscriptionExpiresAt: null,
          daysRemaining: null,
          isExpired: false,
          isExpiringSoon: false,
          availablePlans,
          recentTransactions,
        })
      }

      // Task 32 (bug A companion) — local mirror of the cloud's one-time
      // self-heal (agency.ts:3511-3522): a never-paid agency (no transactions,
      // no linked SubscriptionPlan, INACTIVE) still carrying the legacy
      // "BASIC" default tier is corrected to FREE locally too, so the desktop
      // stops posing Basic as the built-in free tier. The update also syncs
      // back up through the regular sync engine.
      if (agency.subscriptionTier === 'BASIC' && agency.subscriptionStatus === 'INACTIVE' && !agency.subscriptionPlanId) {
        try {
          const paidTransactions = await db.transaction.count({ where: { agencyId } })
          if (paidTransactions === 0) {
            await db.agency.update({ where: { id: agencyId }, data: { subscriptionTier: 'FREE' } })
            agency.subscriptionTier = 'FREE'
          }
        } catch (healErr) {
          console.warn('[LocalAPI] subscription tier self-heal failed (non-fatal):', healErr?.message || healErr)
        }
      }

      // Calculate expiry flags (mirrors cloud's checkSubscriptionExpiry logic)
      const now = new Date()
      const expiresAt = agency.subscriptionExpiresAt
      let isExpired = false
      let isExpiringSoon = false
      let daysRemaining = null
      let status = agency.subscriptionStatus

      if (expiresAt) {
        const diffMs = expiresAt.getTime() - now.getTime()
        daysRemaining = Math.max(0, Math.ceil(diffMs / 86400000))
        isExpired = diffMs <= 0
        isExpiringSoon = !isExpired && daysRemaining <= 7
        if (isExpired && status === 'ACTIVE') {
          status = 'EXPIRED'
        }
      }

      // 0.6.166 — surface the SIGNED ENTITLEMENT state so the renderer (and
      // support diagnostics) can see what the offline gate actually trusts:
      // verified snapshot > tamper-locked-down > DB-row fallback.
      const entitlementInfo = (function () {
        try {
          const store = require('./lib/entitlement-store')
          const resolved = store.resolveEffectiveEntitlement(null, agencyId)
          return {
            source: resolved.source,
            verified: resolved.verified,
            planName: resolved.payload?.planName ?? null,
            status: resolved.payload?.status ?? null,
            benefits: resolved.payload?.benefits ?? null,
            expiresAt: resolved.payload ? new Date(resolved.payload.exp).toISOString() : null,
          }
        } catch {
          return { source: 'db-fallback', verified: false, planName: null, status: null, benefits: null, expiresAt: null }
        }
      })()

      return c.json({
        // Task 32 (bug A companion): the built-in default tier is FREE, not
        // BASIC — mirrors the cloud (agency.ts:3531 uses the healed tier).
        currentPlan: agency.subscriptionTier || 'FREE',
        status,
        subscriptionStartsAt: agency.subscriptionStartsAt?.toISOString() ?? null,
        subscriptionExpiresAt: agency.subscriptionExpiresAt?.toISOString() ?? null,
        daysRemaining,
        isExpired,
        isExpiringSoon,
        // 0.6.166 — signed entitlement ground truth (offline gate input).
        entitlement: entitlementInfo,
        availablePlans,
        recentTransactions,
      })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/subscription error:', error)
      return c.json({ success: false, error: 'Failed to load subscription' }, 500)
    }
  })

  // POST /api/agency/subscription/pay — cloud-forwarding proxy (Task 32, bug B).
  //
  // The desktop PaymentDialog (agency-subscription.tsx handleSubmitPayment)
  // uploads the receipt to the LOCAL /api/upload (which returns a
  // http://127.0.0.1:3080/api/upload/file/... URL), then POSTs multipart
  // FormData here — but this route did not exist, so every desktop payment
  // submission 404'd with the app's bare "not found". Payment submission is
  // CLOUD-native: the cloud validates the plan, applies the period discount,
  // creates the PENDING Transaction and flips the agency to
  // subscriptionStatus PENDING (apps/api agency.ts POST /subscription/pay).
  // Same proxy contract as the Task 31-C staff-create proxy: session Bearer
  // forwarding, cloud status+body passthrough, 503 CLOUD_UNREACHABLE offline.
  //
  // Deliberately NO local Transaction write and NO logPendingMutation/outbox
  // row — the cloud is authoritative and a replayed outbox row would
  // duplicate-create the transaction. The cloud-created Transaction + the
  // agency's PENDING state sync back down via the regular sync engine
  // (kicked below on success).
  app.post('/api/agency/subscription/pay', authMiddleware, async (c) => {
    try {
      // Task 37-d: paying needs canPurchaseSubscription (owner-limited
      // manager authority; owners bypass). Checked before any body parsing.
      const payGate = await checkAgencyPermission(undefined, 'canPurchaseSubscription')
      if (!payGate.ok) return c.json(payGate.body, payGate.status)
      // Parse the multipart form the UI sends. All fields are plain strings —
      // NO file blob in this form (the receipt was already uploaded to
      // /api/upload and is referenced by URL).
      let form
      try {
        form = await c.req.formData()
      } catch {
        return c.json({ success: false, error: 'multipart/form-data body required' }, 400)
      }
      const fields = {}
      for (const key of ['plan', 'method', 'receiptUrl', 'agencyId', 'period']) {
        const value = form.get(key)
        if (typeof value === 'string' && value.length > 0) fields[key] = value
      }

      // Task 32: BEFORE forwarding, force a file-sync pass so the receipt
      // blob reaches the cloud first — the cloud rewrites the local receipt
      // URL to a cloud URL preserving the /api/upload/file/<suffix> path
      // byte-exact, so the normalized URL becomes valid as soon as the blob
      // lands. syncNow() is the awaitable handle (schedule() merely defers
      // to it after 300ms); hard-capped at ~8s via Promise.race so a slow
      // sync can never stall the payment. Sync failure is NON-FATAL — never
      // block the payment because sync failed.
      try {
        if (fileSync && typeof fileSync.syncNow === 'function') {
          await Promise.race([
            fileSync.syncNow('subscription-payment'),
            new Promise((resolve) => setTimeout(resolve, 8000)),
          ])
        } else if (fileSync && typeof fileSync.schedule === 'function') {
          // Fallback: background pass (the /api/upload route already
          // scheduled one anyway — belt and braces).
          fileSync.schedule('subscription-payment')
        }
      } catch (syncErr) {
        console.warn('[LocalAPI] subscription/pay: pre-forward receipt file-sync failed (non-fatal):', syncErr?.message || syncErr)
      }

      // Rebuild the FormData from the parsed string fields — the original
      // body stream is never forwarded raw.
      const forwardForm = new FormData()
      for (const [key, value] of Object.entries(fields)) forwardForm.append(key, value)

      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/agency/subscription/pay', {
          method: 'POST',
          // NOTE: no manual Content-Type — fetch sets multipart/form-data
          // with the correct boundary for the FormData body.
          headers: {
            // Same session token requireAuth() validated — the cloud
            // enforces auth + resolves the agency from the session.
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: forwardForm,
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] Subscription-pay proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'Submitting a subscription payment requires an internet connection. Please connect and try again.',
          code: 'CLOUD_UNREACHABLE',
        }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      if (res.ok) {
        // Kick a sync round so the cloud-created PENDING Transaction and the
        // agency's PENDING subscription state pull down at once (regular
        // sync engine — no local subscription writes here).
        try { if (fileSync) fileSync.schedule('subscription-paid') } catch { /* non-fatal */ }
        try {
          // Lazy require — sync-service lazily requires ./index (circular dep).
          const syncService = require('./sync-service')
          if (syncService && syncService.triggerSyncNow) syncService.triggerSyncNow()
        } catch { /* non-fatal */ }
      }
      // Cloud status + body pass through verbatim ({ success, transaction } 200
      // or a 4xx { error }).
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] Subscription-pay proxy error:', error)
      return c.json({ success: false, error: 'Failed to submit subscription payment' }, 500)
    }
  })

  // POST /api/agency/subscription/cancel — cloud-forwarding proxy (Task 33).
  //
  // The Active-Plan card's "Manage Subscription" → Cancel flow (agency-
  // subscription.tsx handleCancelSubscription) POSTs this route; it did not
  // exist locally, so EVERY desktop cancel 404'd with the bare "Not found"
  // toast (the webapp's ApiClient in Electron is pinned to 127.0.0.1:3080).
  // Cancellation is CLOUD-native (apps/api agency.ts POST /subscription/cancel):
  // it flips subscriptionStatus to INACTIVE, nulls the start/expiry dates and
  // keeps the tier for history. Same proxy contract as the /pay route above.
  //
  // After a 2xx we ALSO mirror the status change onto the LOCAL Agency row —
  // the UI refetches GET /api/agency/subscription from the LOCAL API right
  // after canceling, and without the local mirror it would keep showing
  // ACTIVE until the next sync pull lands. No outbox row: the cloud is
  // authoritative and its own sequence bump pulls the truth back down
  // (triggerSyncNow below).
  app.post('/api/agency/subscription/cancel', authMiddleware, async (c) => {
    try {
      // Task 37-d: subscription management needs canManageSubscription
      // (owner-limited manager authority; owners bypass).
      const cancelGate = await checkAgencyPermission(undefined, 'canManageSubscription')
      if (!cancelGate.ok) return c.json(cancelGate.body, cancelGate.status)
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/agency/subscription/cancel', {
          method: 'POST',
          headers: {
            // Same session token requireAuth() validated — the cloud enforces
            // auth + resolves the agency from the session.
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] Subscription-cancel proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'Canceling your subscription requires an internet connection. Please connect and try again.',
          code: 'CLOUD_UNREACHABLE',
        }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      if (res.ok) {
        // Local mirror so the immediate local refetch reflects the cancel.
        try {
          const agencyId = sessionUser?.agencyId
          if (agencyId) {
            await db.agency.update({
              where: { id: agencyId },
              data: {
                subscriptionStatus: 'INACTIVE',
                subscriptionStartsAt: null,
                subscriptionExpiresAt: null,
                // subscriptionTier intentionally kept — mirrors the cloud.
              },
            })
          } else {
            console.warn('[LocalAPI] subscription/cancel: no agencyId in session — local mirror skipped')
          }
        } catch (mirrorErr) {
          console.warn('[LocalAPI] subscription/cancel: local mirror failed (non-fatal):', mirrorErr?.message || mirrorErr)
        }
        // Pull the cloud's authoritative state down immediately.
        try { if (fileSync) fileSync.schedule('subscription-cancelled') } catch { /* non-fatal */ }
        try {
          const syncService = require('./sync-service')
          if (syncService && syncService.triggerSyncNow) syncService.triggerSyncNow()
        } catch { /* non-fatal */ }
      }
      // Cloud status + body pass through verbatim ({ success: true } 200 or a
      // 4xx { error }). Idempotent on the cloud: canceling an INACTIVE agency
      // still returns success.
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] Subscription-cancel proxy error:', error)
      return c.json({ success: false, error: 'Failed to cancel subscription' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 13b-bis. PAYMENT SETTINGS + CHARGILY CHECKOUT (r21-6)
  //
  // Closes the payment parity gap: the desktop subscription dialog now sees
  // the super admin's CCP / bank / BaridiMob transfer details and the
  // Chargily availability flags, and the unified admin Payment Center page
  // (admin-payment-settings.tsx) works in Electron.
  //
  //   GET  /api/payment-settings          PUBLIC — local row (+ cloud merge online)
  //   GET/PUT /api/admin/payment-settings SUPER_ADMIN — local SQLite read/write
  //                                       + deterministic outbox replay so the
  //                                       singleton syncs back to the cloud.
  //   POST /api/payment/create-checkout   CLOUD-proxy (hosted checkout needs
  //   GET  /api/payment/checkout/:id      the internet) — 503 PAYMENT_OFFLINE.
  //   GET  /api/payment/test|test-checkout, /api/settings/category/payment,
  //   POST /api/settings/bulk, /api/reconciliation/*  CLOUD-proxy (the
  //                                       gateway keys + reconciliation live in
  //                                       cloud-only SystemSetting tables).
  // ═══════════════════════════════════════════════════════════════════════

  // Shared whitelist for the PaymentSettings write path — exactly the sync
  // registry's mutableFields (packages/core/src/sync-registry.ts) so the
  // outbox replay can never smuggle an unknown column into the cloud.
  const PAYMENT_SETTINGS_FIELDS = [
    'ccpEnabled', 'bankEnabled', 'electronicEnabled', 'ccpAccount', 'ccpKey',
    'bankName', 'bankAccount', 'bankRib', 'ewalletNumber',
    'ccpHolderName', 'ccpAddress', 'bankHolderName', 'bankAddress',
    'baridiMobEnabled', 'baridiMobNumber',
  ]

  /** Shape a local PaymentSettings row for the PUBLIC endpoint (display-safe). */
  function publicPaymentSettingsShape(row, chargilyEnabled) {
    return {
      ccpEnabled: row ? row.ccpEnabled : true,
      bankEnabled: row ? row.bankEnabled : true,
      electronicEnabled: row ? row.electronicEnabled : true,
      ccpAccount: row ? row.ccpAccount : '0000 0000 0000 0000',
      ccpKey: row ? row.ccpKey : '00',
      bankAccount: row ? row.bankAccount : '0000 0000 0000 0000',
      bankRib: row ? row.bankRib : '00 000 00000 000 0000 000',
      bankName: row ? row.bankName : 'BNA',
      ewalletNumber: row ? row.ewalletNumber : '0XXX XXX XXX',
      ccpHolderName: row ? (row.ccpHolderName ?? null) : null,
      ccpAddress: row ? (row.ccpAddress ?? null) : null,
      bankHolderName: row ? (row.bankHolderName ?? null) : null,
      bankAddress: row ? (row.bankAddress ?? null) : null,
      baridiMobEnabled: row ? !!row.baridiMobEnabled : false,
      baridiMobNumber: row ? (row.baridiMobNumber ?? null) : null,
      // Honest offline semantics: the hosted EDAHABIA/CIB checkout needs
      // internet, so the gateway methods stay hidden offline. When the cloud
      // is reachable its (authoritative) flag overrides this below.
      chargilyEnabled: chargilyEnabled === true,
      chargilyMode: 'sandbox',
      chargilyMethods: chargilyEnabled === true ? ['edahabia', 'cib'] : [],
    }
  }

  // GET /api/payment-settings — PUBLIC (mirrors cloud payment-settings.ts GET /).
  app.get('/api/payment-settings', async (c) => {
    try {
      if (!db || !db.paymentSettings) {
        return c.json(publicPaymentSettingsShape(null, false))
      }
      const row = await db.paymentSettings.findFirst().catch(() => null)
      // Cloud merge (best-effort, ≤5s): the cloud is authoritative for the
      // gateway flags AND the newest transfer details; when unreachable the
      // local row (synced via the sync engine) still carries everything the
      // payer needs for manual transfers.
      try {
        const res = await fetch(cloudBaseUrl() + '/api/payment-settings', {
          signal: AbortSignal.timeout(5000),
        })
        if (res.ok) {
          const cloud = await res.json().catch(() => null)
          if (cloud && typeof cloud === 'object') {
            return c.json({ ...publicPaymentSettingsShape(row, cloud.chargilyEnabled === true), ...cloud })
          }
        }
      } catch {
        // Offline — fall through to the local answer (chargilyEnabled=false).
      }
      return c.json(publicPaymentSettingsShape(row, false))
    } catch (error) {
      console.error('[LocalAPI] /api/payment-settings error:', error)
      return c.json(publicPaymentSettingsShape(null, false))
    }
  })

  // GET /api/admin/payment-settings — SUPER_ADMIN singleton read (local).
  // Mirrors the cloud admin.ts GET /payment-settings: creates the default row
  // when missing so the first save has a target.
  app.get('/api/admin/payment-settings', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      if (!db || !db.paymentSettings) {
        return c.json({ success: false, error: 'Local database not ready' }, 503)
      }
      let row = await db.paymentSettings.findFirst()
      if (!row) {
        row = await db.paymentSettings.create({ data: {} })
      }
      return c.json({ settings: row })
    } catch (error) {
      console.error('[LocalAPI] /api/admin/payment-settings GET error:', error)
      return c.json({ success: false, error: 'Failed to load payment settings' }, 500)
    }
  })

  // PUT /api/admin/payment-settings — SUPER_ADMIN local write + outbox.
  // The deterministic SYNC_PUSH replay carries the whitelisted fields to the
  // cloud (registry model PaymentSettings, LAST_WRITE_WINS on updatedAt), so
  // an offline admin edit converges as soon as the device is back online.
  app.put('/api/admin/payment-settings', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      if (!db || !db.paymentSettings) {
        return c.json({ success: false, error: 'Local database not ready' }, 503)
      }
      const body = await c.req.json().catch(() => ({}))
      const data = {}
      for (const field of PAYMENT_SETTINGS_FIELDS) {
        if (body && body[field] !== undefined) data[field] = body[field]
      }
      // Nullable strings: '' normalizes to null (mirrors the cloud admin.ts).
      for (const field of ['ccpHolderName', 'ccpAddress', 'bankHolderName', 'bankAddress', 'baridiMobNumber']) {
        if (data[field] !== undefined) data[field] = data[field] === '' ? null : data[field]
      }
      let row = await db.paymentSettings.findFirst()
      if (!row) {
        row = await db.paymentSettings.create({ data: { ...data, updatedAt: new Date() } })
      } else {
        row = await db.paymentSettings.update({ where: { id: row.id }, data: { ...data, updatedAt: new Date() } })
      }
      // Outbox replay — cloud converges (legacy mutableFields whitelist there
      // accepts these fields since the r21-6 registry regeneration).
      try {
        await logDeterministicOutcome('PaymentSettings', row.id, 'update', data, new Date().toISOString())
      } catch (outboxErr) {
        console.warn('[LocalAPI] payment-settings PUT: outbox log failed (non-fatal):', outboxErr?.message || outboxErr)
      }
      return c.json({ settings: row })
    } catch (error) {
      console.error('[LocalAPI] /api/admin/payment-settings PUT error:', error)
      return c.json({ success: false, error: 'Failed to save payment settings' }, 500)
    }
  })

  // ── 0.6.82 — cloud-auth-healed fetch for payment/billing/transactions ────
  // The proxies below forward the RENDERER session token to the cloud. That
  // token can be (a) a LOCAL-ONLY token (offline unlock — raw hex the cloud
  // can never recognize) or (b) a cloud JWT invalidated by an API restart —
  // the documented AUTH_TOKEN_MISMATCH 401 storm. Either way every proxied
  // cloud call used to 401 FOREVER: the checkout-status poll could never ask
  // Chargily, so the desktop waiting screen never settled even though the
  // payment succeeded. When the cloud answers 401/403, retry ONCE with the
  // sync engine's current cloud JWT (kept fresh by its refresh keeper).
  // Network failures still THROW — callers keep their offline 503 handling.
  async function fetchCloudAuthHealed(path, init) {
    const doFetch = (token) => fetch(cloudBaseUrl() + path, {
      ...(init || {}),
      headers: {
        ...((init && init.headers) || {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      signal: (init && init.signal) || AbortSignal.timeout(30000),
    })
    let res
    try {
      res = await doFetch(sessionToken)
    } catch (err) {
      // Propagate network failures — callers turn them into PAYMENT_OFFLINE.
      throw err
    }
    if ((res.status === 401 || res.status === 403) && sessionToken) {
      let altToken = null
      try {
        const syncService = require('./sync-service')
        altToken = typeof syncService.getAuthToken === 'function' ? syncService.getAuthToken() : null
      } catch { /* sync engine not running */ }
      if (altToken && altToken !== sessionToken) {
        console.warn('[LocalAPI] cloud proxy 401/403 — retrying with the sync engine cloud token:', path)
        try {
          const healed = await doFetch(altToken)
          if (!healed.status || healed.status < 400) return healed
          res = healed.status === 401 || healed.status === 403 ? res : healed
        } catch { /* keep the original 401/403 response */ }
      }
    }
    return res
  }

  // ── 0.6.82 — reconcile the LOCAL LEDGER from a settled checkout ──────────
  // The checkout-status proxy used to reconcile ONLY the Agency subscription
  // row, never the local Transaction/SmsPurchase row — the subscriptions
  // page's payment history (local SQLite) kept showing PENDING while the
  // cloud had settled, and later showed FAILED for an abandoned retry while
  // the subscription stayed ACTIVE ("payment pending → failed but the
  // subscription is active, and no invoice" report). Mirror the settled
  // status into the local ledger the moment a poll reveals it.
  async function reconcileLocalLedgerFromCheckout(settled) {
    if (!db || !settled || typeof settled !== 'object') return
    const normalized = settled.normalizedStatus
    if (normalized !== 'paid' && normalized !== 'failed') return
    const now = new Date()
    const finalStatus = normalized === 'paid' ? 'COMPLETED' : 'FAILED'
    const txId = typeof settled.transactionId === 'string' && settled.transactionId ? settled.transactionId : null
    const smsId = typeof settled.smsPurchaseId === 'string' && settled.smsPurchaseId ? settled.smsPurchaseId : null
    const checkoutId = typeof settled.checkoutId === 'string' && settled.checkoutId ? settled.checkoutId : null
    const amount = typeof settled.amount === 'number' && Number.isFinite(settled.amount) ? settled.amount : null

    const mirrorTx = (where) => db.transaction.update({
      where,
      data: {
        status: finalStatus,
        ...(amount != null ? { amountPaid: amount } : {}),
        webhookVerified: normalized === 'paid',
        reviewedAt: now,
        updatedAt: now,
      },
    })

    try {
      if (txId) {
        const local = await db.transaction.findUnique({ where: { id: txId }, select: { id: true, status: true } }).catch(() => null)
        if (local) {
          if (local.status !== finalStatus) {
            await mirrorTx({ id: txId })
            console.log('[LocalAPI] local Transaction reconciled from checkout status:', txId, '→', finalStatus)
          }
          return
        }
        if (checkoutId) {
          const byRef = await db.transaction.findFirst({ where: { providerRef: checkoutId }, select: { id: true, status: true } }).catch(() => null)
          if (byRef) {
            if (byRef.status !== finalStatus) {
              await mirrorTx({ id: byRef.id })
              console.log('[LocalAPI] local Transaction reconciled by providerRef:', byRef.id, '→', finalStatus)
            }
            return
          }
        }
        // The ledger row never reached this device via the pull — create a
        // minimal settled mirror so the payment history shows the TRUE
        // outcome instead of a phantom PENDING. Only when the response
        // carries enough truth to build an honest row.
        const agencyId = await resolveSessionAgencyId().catch(() => null)
        if (agencyId && amount != null) {
          await db.transaction.create({
            data: {
              ...(txId ? { id: txId } : {}),
              agencyId,
              amount,
              plan: typeof settled.plan === 'string' && settled.plan ? settled.plan : 'SUBSCRIPTION',
              paymentMethod: 'EDAHABIA',
              status: finalStatus,
              paymentProvider: 'chargily',
              providerRef: checkoutId || '',
              amountPaid: amount,
              planName: typeof settled.planName === 'string' && settled.planName ? settled.planName : null,
              webhookVerified: normalized === 'paid',
              reviewedAt: now,
              updatedAt: now,
            },
          }).catch((createErr) => {
            console.warn('[LocalAPI] settled-mirror Transaction create skipped:', createErr?.message || createErr)
          })
          console.log('[LocalAPI] settled-mirror Transaction created for', txId || checkoutId, '→', finalStatus)
        }
      } else if (smsId) {
        const local = await db.smsPurchase.findUnique({ where: { id: smsId }, select: { id: true, status: true } }).catch(() => null)
        if (local && local.status !== normalized) {
          const smsStatus = normalized === 'paid' ? 'APPROVED' : 'FAILED'
          if (local.status !== smsStatus) {
            await db.smsPurchase.update({ where: { id: smsId }, data: { status: smsStatus, updatedAt: now } })
            console.log('[LocalAPI] local SmsPurchase reconciled from checkout status:', smsId, '→', smsStatus)
          }
        }
      }
    } catch (err) {
      console.warn('[LocalAPI] checkout ledger reconcile failed (non-fatal):', err?.message || err)
    }
  }

  // POST /api/payment/create-checkout — CLOUD-proxy only. The hosted Chargily
  // checkout is inherently online (it opens pay.chargily.net); there is no
  // local gateway to hand off to. Offline → 503 PAYMENT_OFFLINE so the
  // dialog can show a clear "needs internet" message instead of a bare 404.
  app.post('/api/payment/create-checkout', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      let res
      try {
        // 0.6.82 — auth-healed: a local-only / invalidated renderer token no
        // longer poisons the checkout creation with a cloud 401.
        res = await fetchCloudAuthHealed('/api/payment/create-checkout', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body || {}),
        })
      } catch (err) {
        console.warn('[LocalAPI] create-checkout proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'Online card payments (EDAHABIA / CIB) require an internet connection. Please connect or pick a manual transfer method.',
          code: 'PAYMENT_OFFLINE',
        }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] create-checkout proxy error:', error)
      return c.json({ success: false, error: 'Failed to create the payment session' }, 500)
    }
  })

  // GET /api/payment/checkout/:id — CLOUD-proxy (the payment-result view
  // polls this; settlement + webhook verification happen on the cloud).
  app.get('/api/payment/checkout/:id', authMiddleware, async (c) => {
    try {
      const checkoutId = c.req.param('id')
      let res
      try {
        // 0.6.82 — auth-healed: the poll MUST reach Chargily even when the
        // renderer token is local-only or the cloud invalidated it — this was
        // the "desktop stuck on the waiting screen while the payment already
        // went through" root cause.
        res = await fetchCloudAuthHealed('/api/payment/checkout/' + encodeURIComponent(checkoutId))
      } catch (err) {
        console.warn('[LocalAPI] checkout-status proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'Checking this payment requires an internet connection. Please connect and try again.',
          code: 'PAYMENT_OFFLINE',
        }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }

      // ── 0.6.46 — reconcile the local subscription mirror on settlement ──
      // When the poll-fallback (or the webhook) just settled a SUBSCRIPTION
      // payment on the cloud, pull the fresh subscription snapshot and
      // upsert it locally — otherwise the desktop kept showing PENDING even
      // though the payment was confirmed (the mirror only refreshes on the
      // next dirty-field sync of the Agency row).
      const settled = data?.data || data
      if (
        settled && typeof settled === 'object' &&
        (settled.normalizedStatus === 'paid' || settled.normalizedStatus === 'failed') &&
        (settled.type === 'subscription' || settled.type === 'hardware' || settled.type === 'sms')
      ) {
        // 0.6.82 — mirror the settled status into the LOCAL ledger row too
        // (Transaction / SmsPurchase), not just the Agency subscription —
        // the payment history must show the true outcome immediately.
        reconcileLocalLedgerFromCheckout(settled).catch(() => undefined)
        if (settled.normalizedStatus === 'paid' && (settled.type === 'subscription' || settled.type === 'hardware')) {
          try {
            const localAgencyId = await resolveSessionAgencyId()
            if (localAgencyId) {
              const sub = await fetchCloudSubscription()
              if (sub) await reconcileLocalSubscriptionFromCloud(localAgencyId, sub)
            }
          } catch (recErr) {
            console.warn('[LocalAPI] checkout settlement reconcile failed (non-fatal):', recErr?.message || recErr)
          }
        }
      }

      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] checkout-status proxy error:', error)
      return c.json({ success: false, error: 'Failed to check the payment status' }, 500)
    }
  })

  // GET /api/payment/subscription-quote — CLOUD-proxy (0.6.84). The agency
  // payment dialog asks for the proration/discount quote BEFORE checkout.
  // This route existed on the cloud but had NO local proxy, so on Electron
  // the dialog's quote call 404'd (raw log 2026-11-17: GET
  // /api/payment/subscription-quote → 404 "Not found") and the dialog fell
  // back to its local estimate. Proxy it exactly like the other payment
  // reads so the quote breakdown renders inside the desktop app too.
  app.get('/api/payment/subscription-quote', authMiddleware, async (c) => {
    try {
      const query = c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : ''
      let res
      try {
        res = await fetchCloudAuthHealed('/api/payment/subscription-quote' + query)
      } catch (err) {
        console.warn('[LocalAPI] subscription-quote proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'Computing this payment quote requires an internet connection. Please connect and try again.',
          code: 'PAYMENT_OFFLINE',
        }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] subscription-quote proxy error:', error)
      return c.json({ success: false, error: 'Failed to compute the subscription quote' }, 500)
    }
  })

  // GET /api/payment/pending — CLOUD-proxy (0.6.82). The payment-result
  // view's last-resort checkout recovery calls this when it has neither a
  // return-URL ref nor a localStorage pending checkout (payment started on
  // another surface). Locally it used to 404 (no route) and the recovery
  // path died; proxy it exactly like the other payment reads.
  app.get('/api/payment/pending', authMiddleware, async (c) => {
    try {
      let res
      try {
        res = await fetchCloudAuthHealed('/api/payment/pending')
      } catch (err) {
        console.warn('[LocalAPI] payment/pending proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Requires an internet connection.', code: 'PAYMENT_OFFLINE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] payment/pending proxy error:', error)
      return c.json({ success: false, error: 'Failed to recover the pending payment' }, 500)
    }
  })

  // ── 0.6.82 — /api/billing/* CLOUD proxies (invoices work inside Electron) ─
  // Invoice records are CLOUD-ONLY (the local schema has no Invoice /
  // InvoiceCounter tables), but the desktop InvoicesPanel fetched
  // /api/billing/… against THIS local API, which had no such routes → 404 →
  // agencies could never extract an invoice after a successful Chargily
  // payment (the "subscription active but no invoice" report). Proxy every
  // read + the ensure/backfill/cancel mutations, auth-healed like the
  // payment proxies. ORDER MATTERS: literal segments (backfill-status,
  // ensure) BEFORE the :id wildcard, mirroring the cloud route order.
  async function proxyBilling(c, path, method = 'GET') {
    try {
      let init = { method }
      if (method === 'POST' || method === 'PUT') {
        const body = await c.req.json().catch(() => ({}))
        init = { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }
      }
      let res
      try {
        res = await fetchCloudAuthHealed(path, init)
      } catch (err) {
        console.warn('[LocalAPI] billing proxy: cloud unreachable:', path, err?.message || err)
        return c.json({ success: false, error: 'Invoices require an internet connection.', code: 'PAYMENT_OFFLINE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] billing proxy error:', path, error)
      return c.json({ success: false, error: 'Failed to reach the billing service' }, 500)
    }
  }

  app.get('/api/billing/invoices', authMiddleware, (c) =>
    proxyBilling(c, '/api/billing/invoices' + (c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : '')))
  app.get('/api/billing/invoices/backfill-status', authMiddleware, (c) => proxyBilling(c, '/api/billing/invoices/backfill-status'))
  app.post('/api/billing/invoices/backfill-all', authMiddleware, (c) => proxyBilling(c, '/api/billing/invoices/backfill-all', 'POST'))
  app.post('/api/billing/invoices/ensure', authMiddleware, (c) => proxyBilling(c, '/api/billing/invoices/ensure', 'POST'))
  app.get('/api/billing/legal-info', authMiddleware, (c) => proxyBilling(c, '/api/billing/legal-info'))
  app.put('/api/billing/legal-info', authMiddleware, (c) => proxyBilling(c, '/api/billing/legal-info', 'PUT'))
  app.get('/api/billing/invoices/:id', authMiddleware, (c) =>
    proxyBilling(c, '/api/billing/invoices/' + encodeURIComponent(c.req.param('id'))))
  app.get('/api/billing/invoices/:id/qr', authMiddleware, (c) =>
    proxyBilling(c, '/api/billing/invoices/' + encodeURIComponent(c.req.param('id')) + '/qr'))
  app.get('/api/billing/invoices/:id/verifications', authMiddleware, (c) =>
    proxyBilling(c, '/api/billing/invoices/' + encodeURIComponent(c.req.param('id')) + '/verifications'))
  app.post('/api/billing/invoices/:id/cancel', authMiddleware, (c) =>
    proxyBilling(c, '/api/billing/invoices/' + encodeURIComponent(c.req.param('id')) + '/cancel', 'POST'))

  // GET /api/payment/test + /api/payment/test-checkout — CLOUD-proxy (the
  // super admin's gateway probes; the Chargily keys live in cloud-only
  // SystemSetting rows so the test can only run against the cloud API).
  app.get('/api/payment/test', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/payment/test', {
          headers: { ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] payment/test proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Testing the gateway requires an internet connection.', code: 'PAYMENT_OFFLINE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] payment/test proxy error:', error)
      return c.json({ success: false, error: 'Connection test failed' }, 500)
    }
  })

  app.get('/api/payment/test-checkout', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/payment/test-checkout', {
          headers: { ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] payment/test-checkout proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Testing the gateway requires an internet connection.', code: 'PAYMENT_OFFLINE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] payment/test-checkout proxy error:', error)
      return c.json({ success: false, error: 'Checkout test failed' }, 500)
    }
  })

  // GET /api/settings/category/payment + POST /api/settings/bulk — CLOUD-proxy
  // (the Chargily keys/mode/enable flag are cloud-only SystemSetting rows).
  app.get('/api/settings/category/:category', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      const category = encodeURIComponent(c.req.param('category'))
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/settings/category/' + category, {
          headers: { ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] settings/category proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Gateway settings require an internet connection.', code: 'CLOUD_UNREACHABLE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] settings/category proxy error:', error)
      return c.json({ success: false, error: 'Failed to load settings' }, 500)
    }
  })

  app.post('/api/settings/bulk', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      const body = await c.req.json().catch(() => ({}))
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/settings/bulk', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: JSON.stringify(body || {}),
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] settings/bulk proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Saving gateway settings requires an internet connection.', code: 'CLOUD_UNREACHABLE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] settings/bulk proxy error:', error)
      return c.json({ success: false, error: 'Failed to save settings' }, 500)
    }
  })

  // /api/reconciliation/* — CLOUD-proxy (the reconciliation engine reads the
  // cloud Transaction table; 3 paths the Payment Center page calls).
  app.get('/api/reconciliation/report/:date', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      const date = encodeURIComponent(c.req.param('date'))
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/reconciliation/report/' + date, {
          headers: { ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] reconciliation/report proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Reconciliation requires an internet connection.', code: 'CLOUD_UNREACHABLE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] reconciliation/report proxy error:', error)
      return c.json({ success: false, error: 'Failed to load the reconciliation report' }, 500)
    }
  })

  app.post('/api/reconciliation/run', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      const body = await c.req.json().catch(() => ({}))
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/reconciliation/run', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: JSON.stringify(body || {}),
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] reconciliation/run proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Reconciliation requires an internet connection.', code: 'CLOUD_UNREACHABLE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] reconciliation/run proxy error:', error)
      return c.json({ success: false, error: 'Reconciliation failed' }, 500)
    }
  })

  app.get('/api/reconciliation/unreconciled', authMiddleware, async (c) => {
    try {
      if (!sessionUser || sessionUser.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden' }, 403)
      }
      const qs = c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : ''
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/reconciliation/unreconciled' + qs, {
          headers: { ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}) },
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] reconciliation/unreconciled proxy: cloud unreachable:', err?.message || err)
        return c.json({ success: false, error: 'Reconciliation requires an internet connection.', code: 'CLOUD_UNREACHABLE' }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] reconciliation/unreconciled proxy error:', error)
      return c.json({ success: false, error: 'Failed to load unreconciled transactions' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 13c. TRANSACTIONS / HARDWARE / ENTERPRISE REQUEST (Task 2-d)
  //
  // Cloud-parity gap routes ported LOCAL-FIRST from apps/api/src/routes:
  // transactions.ts L18-111 and agency.ts L5580-5867. Every handler scopes
  // to the session agency (resolveSessionAgencyId / lookupLocalAgencyIdForUser
  // — the local mirror of the cloud's resolveUserAgencyId). The desktop local
  // API is agent-level by design: there is NO SUPER_ADMIN branch and the
  // transaction-review endpoint (cloud transactions.ts PUT /:id/review,
  // super-admin-only) is deliberately NOT ported.
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/transactions — list (cloud transactions.ts GET '/' L62-111).
  // ?status filters; ?limit (default 50, clamped 1..200 — the local
  // parsePagination clamp) + ?offset page the result. Rows carry the same
  // agency/reviewer select projections the cloud includes. Sessions without
  // an agency get the cloud's empty envelope, never an error.
  // 0.6.82 — write-through: mirror the cloud-served Transaction statuses
  // into the local SQLite ledger (bounded to the page the cloud returned).
  // Rows tagged kind:'sms_purchase' belong to the SmsPurchase admin feed —
  // they have no local Transaction row and are skipped.
  async function writeThroughLocalTransactions(rows) {
    if (!db || !Array.isArray(rows)) return
    for (const row of rows.slice(0, 200)) {
      if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id) continue
      if (row.kind === 'sms_purchase') continue
      if (typeof row.status !== 'string' || !row.status) continue
      try {
        const local = await db.transaction.findUnique({ where: { id: row.id }, select: { status: true } }).catch(() => null)
        if (!local) continue // never delivered by the pull — nothing to mirror
        if (local.status === row.status) continue
        await db.transaction.update({
          where: { id: row.id },
          data: {
            status: row.status,
            ...(typeof row.rejectionReason === 'string' ? { rejectionReason: row.rejectionReason } : {}),
            ...(row.reviewedAt ? { reviewedAt: new Date(row.reviewedAt) } : {}),
            ...(typeof row.amountPaid === 'number' && Number.isFinite(row.amountPaid) ? { amountPaid: row.amountPaid } : {}),
            webhookVerified: row.webhookVerified === true,
            updatedAt: new Date(),
          },
        })
        console.log('[LocalAPI] transaction ledger write-through:', row.id, local.status, '→', row.status)
      } catch (err) {
        console.warn('[LocalAPI] transaction write-through failed (non-fatal):', row.id, err?.message || err)
      }
    }
  }

  app.get('/api/transactions', authMiddleware, async (c) => {
    try {
      // ── 0.6.82 — CLOUD-FIRST with local ledger write-through ──────────
      // The subscriptions page's payment history used to read ONLY the
      // local SQLite mirror: a checkout settled on the cloud (hosted-page
      // poll, webhook or another device) stayed PENDING here until a sync
      // pull happened to deliver it, and an abandoned retry showed FAILED
      // next to an ACTIVE subscription. When the cloud is reachable it is
      // the ledger truth — serve its response AND mirror the settled
      // statuses into the local rows; any failure (offline, timeout,
      // non-OK) falls through to the local read below.
      const txQuery = c.req.url.includes('?') ? '?' + c.req.url.split('?')[1] : ''
      let cloudRes = null
      try {
        cloudRes = await fetchCloudAuthHealed('/api/transactions' + txQuery)
      } catch { cloudRes = null }
      if (cloudRes && cloudRes.ok) {
        const data = await cloudRes.json().catch(() => null)
        if (data && data.success !== false && Array.isArray(data.transactions)) {
          await writeThroughLocalTransactions(data.transactions)
          return c.json(data, 200)
        }
      }

      if (!db) return c.json({ success: false, error: 'Database not initialized' }, 503)
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      const status = c.req.query('status')

      const parsedLimit = parseInt(c.req.query('limit') || '50', 10)
      const limit = Number.isFinite(parsedLimit) ? Math.min(Math.max(parsedLimit, 1), 200) : 50
      const parsedOffset = parseInt(c.req.query('offset') || '0', 10)
      const offset = Number.isFinite(parsedOffset) ? Math.max(parsedOffset, 0) : 0

      if (!agencyId) {
        return c.json({ success: true, transactions: [], total: 0, limit, offset })
      }

      const where = { agencyId }
      if (status) where.status = status

      const [transactions, total] = await Promise.all([
        db.transaction.findMany({
          where,
          include: {
            agency: { select: { id: true, name: true, customCode: true, category: true, subscriptionTier: true, subscriptionStatus: true } },
            reviewer: { select: { id: true, fullName: true, username: true } },
          },
          orderBy: { createdAt: 'desc' },
          take: limit,
          skip: offset,
        }),
        db.transaction.count({ where }),
      ])

      return c.json({ success: true, transactions, total, limit, offset })
    } catch (error) {
      console.error('[LocalAPI] /api/transactions error:', error)
      return c.json({ success: false, error: 'Failed to list transactions' }, 500)
    }
  })

  // POST /api/transactions — create a PENDING payment transaction
  // (cloud transactions.ts POST '/' L18-59). Body validation mirrors the
  // cloud's createTransactionSchema; the agency resolves LOCALLY — the
  // session agency wins and a differing body.agencyId is a 403 (the local
  // API has no SUPER_ADMIN bypass). planName/amountPaid are snapshotted from
  // the local SubscriptionPlan catalog when the plan row exists (cloud
  // parity), else they fall back to the request's plan/amount; the agency
  // flips to subscriptionStatus PENDING like the cloud does.
  //
  // Local-first write with the file's Part-Q convention: the business writes
  // and a canonical SYNC_PUSH outbox row commit ATOMICALLY, exactly like
  // POST /api/reservations. The push is id-preserving (Transaction is
  // APPEND_ONLY — create-only pushes are accepted by the cloud push engine),
  // so the cloud learns the SAME transaction record. Deliberately NO HTTP
  // POST replay / cloud /transactions forward — that WOULD double-create.
  app.post('/api/transactions', authMiddleware, async (c) => {
    try {
      if (!db) return c.json({ success: false, error: 'Database not initialized' }, 503)
      const body = (await c.req.json().catch(() => ({}))) || {}
      const bodyAgencyId = typeof body.agencyId === 'string' && body.agencyId.length > 0 ? body.agencyId : null
      const { amount, plan, paymentMethod } = body
      const receiptUrl = typeof body.receiptUrl === 'string' && body.receiptUrl.length > 0 ? body.receiptUrl : null

      // Cloud createTransactionSchema messages (transactions.ts L9-15).
      if (!bodyAgencyId) {
        return c.json({ success: false, error: 'Agency ID is required' }, 400)
      }
      if (!Number.isInteger(amount) || amount <= 0) {
        return c.json({ success: false, error: 'Amount must be a positive number' }, 400)
      }
      if (plan !== 'BASIC' && plan !== 'PREMIUM') {
        return c.json({ success: false, error: 'Invalid plan. Must be BASIC or PREMIUM' }, 400)
      }
      if (!['CCP', 'BANK_TRANSFER', 'E_WALLET', 'CASH'].includes(paymentMethod)) {
        return c.json({ success: false, error: 'Invalid payment method' }, 400)
      }

      // Local requireAgencyAccess equivalent: the SESSION agency wins; a
      // differing body.agencyId is rejected — no SUPER_ADMIN bypass locally.
      const sessionAgencyId = sessionUser ? sessionUser.agencyId : null
      if (sessionAgencyId && bodyAgencyId !== sessionAgencyId) {
        return c.json({ success: false, error: 'You do not have access to this agency' }, 403)
      }
      let agencyId = sessionAgencyId
      if (!agencyId) {
        // Session without an agencyId: accept the body agencyId only when the
        // session user genuinely has access (ownership/staff checks inside).
        agencyId = await lookupLocalAgencyIdForUser(sessionUser)
        if (!agencyId || agencyId !== bodyAgencyId) {
          return c.json({ success: false, error: 'No agency associated with this account' }, 403)
        }
      }

      const agency = await db.agency.findUnique({ where: { id: agencyId } })
      if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)

      // Snapshot: freeze the current SubscriptionPlan price & name (cloud L33-46).
      let planName
      let amountPaid
      let subscriptionPlan = null
      try {
        subscriptionPlan = await db.subscriptionPlan.findFirst({ where: { name: plan, isActive: true } })
      } catch (planErr) {
        console.warn('[LocalAPI] transaction plan snapshot lookup failed (non-fatal):', planErr?.message || planErr)
      }
      if (subscriptionPlan) {
        planName = subscriptionPlan.displayName || subscriptionPlan.name
        amountPaid = subscriptionPlan.price
      } else {
        planName = plan
        amountPaid = amount
      }

      // Part Q: business writes + the canonical outbox row commit atomically.
      const transaction = await withOutboxTransaction(async (tx) => {
        const created = await tx.transaction.create({
          data: {
            agencyId,
            amount,
            plan,
            paymentMethod,
            receiptUrl,
            status: 'PENDING',
            amountPaid,
            planName,
          },
        })
        await tx.agency.update({ where: { id: agencyId }, data: { subscriptionStatus: 'PENDING' } })
        // Canonical id-preserving SYNC_PUSH create — never an HTTP POST replay
        // (see the POST /api/reservations comment for why replays double-create).
        await logDeterministicOutcome('Transaction', created.id, 'create', created, null, { tx })
        return created
      })

      // Kick a file-sync round (receipt blob ride-along) + a record-sync pass —
      // the same non-fatal pairing the other local mutations use.
      try { if (fileSync) fileSync.schedule('transaction-created') } catch { /* non-fatal */ }
      try {
        const syncService = require('./sync-service')
        if (syncService && syncService.triggerSyncNow) syncService.triggerSyncNow()
      } catch { /* non-fatal */ }

      return c.json({ success: true, transaction }, 201)
    } catch (error) {
      console.error('[LocalAPI] POST /api/transactions error:', error)
      return c.json({ success: false, error: 'Failed to create transaction' }, 500)
    }
  })

  // GET /api/agency/hardware — catalog for the hardware ordering UI
  // (cloud agency.ts GET /hardware L5580-5612). Reads the LOCAL
  // HardwareSettings singleton. The Hardware* models are cloud-only
  // (isSynced: false in lib/sync-registry.json), so an unpopulated local
  // table degrades to the exact disabled shape the cloud returns and the UI
  // hides the ordering section. Success-branch shapes are cloud-identical.
  app.get('/api/agency/hardware', authMiddleware, async (c) => {
    try {
      if (!db || !db.hardwareSettings) {
        return c.json({ products: [], commitmentTiers: [], settings: { hardwareEnabled: false } })
      }
      const settings = await db.hardwareSettings.findUnique({ where: { id: 'singleton' } })
      if (!settings || !settings.hardwareEnabled) {
        return c.json({ products: [], commitmentTiers: [], settings: { hardwareEnabled: false } })
      }
      const [products, commitmentTiers] = await Promise.all([
        db.hardwareProduct.findMany({
          where: { isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        }),
        db.hardwareCommitmentTier.findMany({
          where: { isActive: true },
          orderBy: { sortOrder: 'asc' },
        }),
      ])
      return c.json({ products, commitmentTiers, settings })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/hardware error:', error)
      return c.json({ success: false, error: 'Failed to load hardware catalog' }, 500)
    }
  })

  // GET /api/agency/hardware/orders — agency-scoped order history
  // (cloud agency.ts GET /hardware/orders L5616-5637): items include their
  // product, newest first.
  app.get('/api/agency/hardware/orders', authMiddleware, async (c) => {
    try {
      if (!db) return c.json({ success: false, error: 'Database not initialized' }, 503)
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId || !db.hardwareOrder) {
        return c.json({ success: true, orders: [] })
      }
      const orders = await db.hardwareOrder.findMany({
        where: { agencyId },
        include: { items: { include: { product: true } } },
        orderBy: { createdAt: 'desc' },
      })
      return c.json({ success: true, orders })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/hardware/orders error:', error)
      return c.json({ success: false, error: 'Failed to load hardware orders' }, 500)
    }
  })

  // POST /api/agency/hardware/orders — create a hardware order
  // (cloud agency.ts POST /hardware/orders L5651-5768). Body validation
  // mirrors the cloud's createHardwareOrderSchema (validations.ts L491-513):
  // items[{productId, quantity>=1}], paymentModel 'UPFRONT'|'MONTHLY',
  // commitmentMonths one of 12/24/36/48/60 (required for MONTHLY). Price
  // math is byte-identical to the cloud:
  //   UPFRONT: upfrontTotal = round(total * (1 - upfrontDiscount/100))
  //   MONTHLY: monthlyExtra = round(total * (1 + extraPercentage/100) / months)
  // Line items snapshot each product's current basePrice; order + items are
  // created in ONE local $transaction with status PENDING. No auditLog row —
  // the local file has no audit-log convention. Hardware* models are
  // cloud-only locally, so an unpopulated catalog fails the same gates the
  // cloud enforces (403 disabled / 400 unavailable / 400 invalid tier).
  app.post('/api/agency/hardware/orders', authMiddleware, async (c) => {
    try {
      if (!db || !db.hardwareOrder) {
        return c.json({ success: false, error: 'Hardware order model unavailable — regenerate the Prisma client' }, 503)
      }
      // Cloud L5654: user.agencyId || resolveUserAgencyId(user) — the local
      // mirror is lookupLocalAgencyIdForUser.
      const agencyId = (sessionUser && sessionUser.agencyId) || await lookupLocalAgencyIdForUser(sessionUser)
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency found for this user' }, 404)
      }

      const body = (await c.req.json().catch(() => ({}))) || {}
      const items = Array.isArray(body.items) ? body.items : null
      if (!items || items.length === 0) {
        return c.json({ success: false, error: 'At least one item is required' }, 400)
      }
      for (const item of items) {
        if (!item || typeof item.productId !== 'string' || item.productId.length === 0) {
          return c.json({ success: false, error: 'Product ID is required' }, 400)
        }
        if (!Number.isInteger(item.quantity) || item.quantity < 1) {
          return c.json({ success: false, error: 'Quantity must be at least 1' }, 400)
        }
      }
      const paymentModel = body.paymentModel
      if (paymentModel !== 'UPFRONT' && paymentModel !== 'MONTHLY') {
        return c.json({ success: false, error: 'Payment model must be UPFRONT or MONTHLY' }, 400)
      }
      const commitmentMonths = body.commitmentMonths
      if (paymentModel === 'MONTHLY' && !commitmentMonths) {
        return c.json({ success: false, error: 'commitmentMonths is required when paymentModel is MONTHLY' }, 400)
      }
      if (commitmentMonths !== undefined && commitmentMonths !== null &&
          (!Number.isInteger(commitmentMonths) || ![12, 24, 36, 48, 60].includes(commitmentMonths))) {
        return c.json({ success: false, error: 'commitmentMonths must be one of 12, 24, 36, 48, 60' }, 400)
      }

      // 1. Hardware must be enabled globally (cloud L5668-5671 — 403).
      const settings = db.hardwareSettings
        ? await db.hardwareSettings.findUnique({ where: { id: 'singleton' } })
        : null
      if (!settings || !settings.hardwareEnabled) {
        return c.json({ success: false, error: 'Hardware ordering is currently disabled' }, 403)
      }

      // 2. Snapshot current product prices (only active products orderable).
      const productIds = items.map((i) => i.productId)
      const products = await db.hardwareProduct.findMany({
        where: { id: { in: productIds }, isActive: true },
      })
      const productMap = new Map(products.map((p) => [p.id, p]))
      for (const item of items) {
        if (!productMap.has(item.productId)) {
          return c.json({ success: false, error: `Product ${item.productId} is not available` }, 400)
        }
      }

      // 3. Compute totals — identical math to the cloud (L5687-5719).
      const orderItems = items.map((i) => {
        const product = productMap.get(i.productId)
        return { productId: i.productId, quantity: i.quantity, unitPrice: product.basePrice }
      })
      const totalBasePrice = orderItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0)

      let upfrontTotal = 0
      let monthlyExtra = 0
      let extraPercentage = 0
      let commitmentMonthsDb = null

      if (paymentModel === 'UPFRONT') {
        const discount = settings.upfrontDiscount || 0
        upfrontTotal = Math.round(totalBasePrice * (1 - discount / 100))
        monthlyExtra = 0
      } else {
        // MONTHLY — look up the commitment tier.
        const tier = await db.hardwareCommitmentTier.findFirst({
          where: { months: commitmentMonths, isActive: true },
        })
        if (!tier) {
          return c.json({ success: false, error: `Invalid commitment tier: ${commitmentMonths} months` }, 400)
        }
        extraPercentage = tier.extraPercentage
        commitmentMonthsDb = tier.months
        monthlyExtra = Math.round((totalBasePrice * (1 + extraPercentage / 100)) / tier.months)
        upfrontTotal = 0
      }

      // 4. Create the order + items in a single local transaction (cloud L5722).
      const order = await db.$transaction(async (tx) => {
        return tx.hardwareOrder.create({
          data: {
            agencyId,
            paymentModel,
            commitmentMonths: commitmentMonthsDb,
            totalBasePrice,
            extraPercentage,
            monthlyExtra,
            upfrontTotal,
            status: 'PENDING',
            items: { create: orderItems },
          },
          include: { items: { include: { product: true } } },
        })
      }, { maxWait: 5000, timeout: 20000 })

      return c.json({ success: true, order }, 201)
    } catch (error) {
      console.error('[LocalAPI] POST /api/agency/hardware/orders error:', error)
      return c.json({ success: false, error: 'Failed to create hardware order' }, 500)
    }
  })

  // POST /api/agency/enterprise-request — submit an enterprise contract
  // request (cloud agency.ts POST /enterprise-request L5776-5845).
  // CLOUD-MIRROR-FIRST (Task 2-d): enterprise requests need SUPER_ADMIN
  // attention in the cloud, so when online the validated payload is
  // forwarded to the cloud FIRST (session Bearer, 10s timeout) and the cloud
  // response passes through verbatim — NO local write (the cloud row is the
  // source of truth for admin-visible data and the local table is not
  // synced, so a local copy would be a dead-end duplicate). Only when the
  // forward is skipped (offline) or fails does the handler write locally
  // (status PENDING, agencyName snapshotted, requestedFeatures
  // JSON-stringified) so the submission is never lost.
  app.post('/api/agency/enterprise-request', authMiddleware, async (c) => {
    try {
      if (!db || !db.enterpriseContractRequest) {
        return c.json({ success: false, error: 'Enterprise request model unavailable — regenerate the Prisma client' }, 503)
      }
      const agencyId = (sessionUser && sessionUser.agencyId) || await lookupLocalAgencyIdForUser(sessionUser)
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency found for this user' }, 404)
      }

      const body = (await c.req.json().catch(() => ({}))) || {}
      const message = body.message
      const contactEmail = body.contactEmail
      const contactPhone = body.contactPhone
      const branchesNeeded = body.branchesNeeded
      const countersNeeded = body.countersNeeded
      const hardwareNeeded = body.hardwareNeeded
      const requestedFeatures = body.requestedFeatures

      // Manual mirror of the cloud's createEnterpriseRequestSchema
      // (apps/api/src/lib/validations.ts L517-525) — same fields, same bounds.
      if (typeof message !== 'string' || message.length === 0) {
        return c.json({ success: false, error: 'Message is required' }, 400)
      }
      if (message.length > 2000) {
        return c.json({ success: false, error: 'Message must be at most 2000 characters' }, 400)
      }
      if (typeof contactEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
        return c.json({ success: false, error: 'Valid contact email is required' }, 400)
      }
      if (contactPhone !== undefined && contactPhone !== null &&
          (typeof contactPhone !== 'string' || contactPhone.length > 30)) {
        return c.json({ success: false, error: 'Contact phone must be at most 30 characters' }, 400)
      }
      for (const pair of [['branchesNeeded', branchesNeeded], ['countersNeeded', countersNeeded]]) {
        const value = pair[1]
        if (value !== undefined && value !== null &&
            (!Number.isInteger(value) || value < 1 || value > 1000)) {
          return c.json({ success: false, error: `${pair[0]} must be an integer between 1 and 1000` }, 400)
        }
      }
      if (hardwareNeeded !== undefined && hardwareNeeded !== null && typeof hardwareNeeded !== 'boolean') {
        return c.json({ success: false, error: 'hardwareNeeded must be a boolean' }, 400)
      }
      if (requestedFeatures !== undefined && requestedFeatures !== null && !Array.isArray(requestedFeatures)) {
        return c.json({ success: false, error: 'requestedFeatures must be an array of strings' }, 400)
      }
      if (Array.isArray(requestedFeatures)) {
        if (requestedFeatures.length > 50) {
          return c.json({ success: false, error: 'requestedFeatures must contain at most 50 items' }, 400)
        }
        for (const feature of requestedFeatures) {
          if (typeof feature !== 'string' || feature.length === 0 || feature.length > 100) {
            return c.json({ success: false, error: 'Each requested feature must be a string of at most 100 characters' }, 400)
          }
        }
      }

      const agency = await db.agency.findUnique({
        where: { id: agencyId },
        select: { id: true, name: true },
      })
      if (!agency) {
        return c.json({ success: false, error: 'Agency not found' }, 404)
      }

      const payload = {
        message,
        contactEmail,
        contactPhone: contactPhone ?? null,
        branchesNeeded: branchesNeeded ?? 1,
        countersNeeded: countersNeeded ?? 1,
        hardwareNeeded: hardwareNeeded ?? true,
        requestedFeatures: requestedFeatures ?? [],
      }

      // Best-effort CLOUD MIRROR FIRST — failures are IGNORED (the local
      // fallback write below still succeeds); a cloud success short-circuits
      // the local write so the request is never double-created.
      try {
        const res = await fetch(cloudBaseUrl() + '/api/agency/enterprise-request', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(10000),
        })
        let data = null
        try { data = await res.json() } catch { /* non-JSON error body */ }
        if (res.ok && data && data.success && data.request) {
          console.log('[LocalAPI] enterprise-request created in the cloud — skipping local write (cloud is source of truth)')
          return c.json(data, res.status)
        }
        console.warn('[LocalAPI] enterprise-request cloud mirror failed (status ' + res.status + ') — falling back to the local write')
      } catch (mirrorErr) {
        console.warn('[LocalAPI] enterprise-request cloud mirror failed (cloud unreachable):', mirrorErr?.message || mirrorErr)
      }

      // Local fallback write — cloud L5808-5821 field-for-field.
      const request = await db.enterpriseContractRequest.create({
        data: {
          agencyId,
          agencyName: agency.name,
          contactEmail: payload.contactEmail,
          contactPhone: payload.contactPhone,
          message: payload.message,
          requestedFeatures: JSON.stringify(payload.requestedFeatures ?? []),
          branchesNeeded: payload.branchesNeeded ?? 1,
          countersNeeded: payload.countersNeeded ?? 1,
          hardwareNeeded: payload.hardwareNeeded ?? true,
          status: 'PENDING',
        },
      })

      return c.json({ success: true, request }, 201)
    } catch (error) {
      console.error('[LocalAPI] POST /api/agency/enterprise-request error:', error)
      return c.json({ success: false, error: 'Failed to submit enterprise request' }, 500)
    }
  })

  // GET /api/agency/enterprise-request — agency-scoped request history
  // (cloud agency.ts GET /enterprise-request L5849-5867). Local rows win;
  // when the local table is empty AND the cloud is reachable, the cloud's
  // rows are mirrored best-effort (source: 'cloud') so submissions created
  // through the cloud-mirror path still render offline. Simple precedence:
  // local rows if any, else cloud rows if reachable, else empty.
  app.get('/api/agency/enterprise-request', authMiddleware, async (c) => {
    try {
      if (!db || !db.enterpriseContractRequest) {
        return c.json({ success: true, requests: [] })
      }
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) {
        return c.json({ success: true, requests: [] })
      }

      const requests = await db.enterpriseContractRequest.findMany({
        where: { agencyId },
        orderBy: { createdAt: 'desc' },
      })
      if (requests.length > 0) {
        return c.json({ success: true, requests })
      }

      // Local table empty — best-effort cloud mirror (failures ignored).
      try {
        const res = await fetch(cloudBaseUrl() + '/api/agency/enterprise-request', {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          signal: AbortSignal.timeout(10000),
        })
        let data = null
        try { data = await res.json() } catch { /* non-JSON error body */ }
        if (res.ok && data && Array.isArray(data.requests)) {
          return c.json({ success: true, requests: data.requests, source: 'cloud' })
        }
      } catch (mirrorErr) {
        console.warn('[LocalAPI] enterprise-request cloud mirror (GET) failed:', mirrorErr?.message || mirrorErr)
      }

      return c.json({ success: true, requests })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/enterprise-request error:', error)
      return c.json({ success: false, error: 'Failed to load enterprise requests' }, 500)
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 13b. ADDITIONAL MISSING AGENCY ROUTES (offline parity with cloud API)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/agency/branches/:id — single branch with counters
  app.get('/api/agency/branches/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      const id = c.req.param('id')
      const branch = await db.branch.findUnique({
        where: { id },
        include: {
          counters: {
            where: { isActive: true },
            include: {
              staff: { include: { user: { select: { fullName: true, username: true } } } },
            },
            orderBy: { number: 'asc' },
          },
          _count: { select: { staff: true } },
        },
      })
      if (!branch || branch.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Branch not found' }, 404)
      }
      return c.json({ success: true, branch })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/branches/:id error:', error)
      return c.json({ success: false, error: 'Failed to load branch' }, 500)
    }
  })

  // POST /api/agency/branches/:id/counters — create counter under branch
  app.post('/api/agency/branches/:id/counters', authMiddleware, async (c) => {
    try {
      // Task 37-a: resolve like the branch routes (query || body, session fallback).
      const body = await c.req.json()
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId') || body.agencyId)
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      // Task 37-d: counter management is branch management (canManageBranches).
      const permGate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageBranches')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      const branchId = c.req.param('id')
      const { number, name, nameAr, nameFr } = body
      if (!number || !name) return c.json({ success: false, error: 'number and name required' }, 400)
      // Verify branch ownership
      const branch = await db.branch.findUnique({ where: { id: branchId } })
      if (!branch || branch.agencyId !== agencyId) return c.json({ success: false, error: 'Branch not found' }, 404)
      // Check duplicate
      const existing = await db.counter.findFirst({ where: { branchId, number } })
      if (existing) return c.json({ success: false, error: 'Counter number already exists in this branch' }, 409)
      // Part Q: business write + outbox row commit atomically.
      const counter = await withOutboxTransaction(async (tx) => {
        const created = await tx.counter.create({
          data: { number, name, nameAr: nameAr || null, nameFr: nameFr || null, branchId },
        })
        await logDeterministicOutcome('Counter', created && created.id, 'create', created, null, { tx })
        return created
      })
      emitEvent('counter:created', { agencyId, counterId: counter.id, branchId })
      return c.json({ success: true, counter }, 201)
    } catch (error) {
      console.error('[LocalAPI] /api/agency/branches/:id/counters POST error:', error)
      return c.json({ success: false, error: 'Failed to create counter' }, 500)
    }
  })

  // PATCH /api/agency/branches/:id/counters/:counterId — update counter
  app.patch('/api/agency/branches/:id/counters/:counterId', authMiddleware, async (c) => {
    try {
      // Task 37-a: resolve like the branch routes (query || body, session fallback).
      const body = await c.req.json()
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId') || body.agencyId)
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      // Task 37-d: counter management is branch management (canManageBranches).
      const permGate = await checkAgencyPermission(c.req.query('agencyId') || body.agencyId, 'canManageBranches')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      const branchId = c.req.param('id')
      const counterId = c.req.param('counterId')
      const counter = await db.counter.findUnique({ where: { id: counterId }, include: { branch: true } })
      if (!counter || counter.branchId !== branchId || counter.branch.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Counter not found' }, 404)
      }
      const allowedFields = ['name', 'nameAr', 'nameFr', 'isActive', 'staffId']
      const updateData = {}
      for (const field of allowedFields) {
        if (body[field] !== undefined) updateData[field] = body[field]
      }
      // Part Q: business write + outbox row commit atomically.
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.counter.update({ where: { id: counterId }, data: updateData })
        await logDeterministicOutcome('Counter', counterId, 'update', row, null, { tx })
        return row
      })
      emitEvent('counter:updated', { agencyId, counterId, branchId })
      return c.json({ success: true, counter: updated })
    } catch (error) {
      console.error('[LocalAPI] PATCH counter error:', error)
      return c.json({ success: false, error: 'Failed to update counter' }, 500)
    }
  })

  // PATCH /api/agency/profile — alias for PUT (cloud uses PATCH)
  app.patch('/api/agency/profile', authMiddleware, async (c) => {
    try {
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      // Task 37-d: profile edits need canManageProfile (owners bypass).
      const permGate = await checkAgencyPermission(c.req.query('agencyId'), 'canManageProfile')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      const body = await c.req.json()
      // Field whitelist extended to match PUT + the cloud PATCH route —
      // the profile form updates email/working hours/days and the cover.
      // Task 5: 'wilaya' joins 'city' (both Algeria address columns on the
      // Agency row) so desktop profile saves persist the full location.
      const allowedFields = ['name', 'nameAr', 'nameFr', 'phone', 'email', 'description', 'descriptionAr', 'descriptionFr', 'address', 'city', 'wilaya', 'category', 'website', 'logoUrl', 'coverUrl', 'workingHoursStart', 'workingHoursEnd', 'workingDays']
      const updateData = {}
      for (const field of allowedFields) {
        if (body[field] !== undefined) updateData[field] = body[field]
      }
      // The UI may send workingDays as an array — normalize to the CSV string
      // stored on the Agency row (same normalization the create wizard uses).
      if (Array.isArray(updateData.workingDays)) updateData.workingDays = updateData.workingDays.join(',')
      if (updateData.workingDays !== undefined && !/^([0-6])(,[0-6])*$/.test(String(updateData.workingDays))) {
        return c.json({ success: false, error: 'Invalid workingDays format' }, 400)
      }
      // Task 51: map/location fields (latitude, longitude, postalCode,
      // locationVerified, locationSource) — validated with the SAME rules the
      // cloud applies (range/pair/enum → 400) BEFORE both the local write and
      // the cloud-forward path below, so an offline save can never produce an
      // outbox payload the cloud replay would permanently reject. A valid
      // lat/lng pair gets locationUpdatedAt = now (server-stamped, never
      // client-set — the UI strips it from the body).
      const locationUpdate = buildAgencyLocationUpdate(body)
      if (!locationUpdate.ok) {
        return c.json({ success: false, error: locationUpdate.error }, 400)
      }
      Object.assign(updateData, locationUpdate.data)
      if (Object.keys(updateData).length === 0) return c.json({ success: false, error: 'No valid fields to update' }, 400)

      // The agency row may not exist locally yet (created on the cloud via
      // the wizard and the initial sync has not completed). The old code
      // ran tx.agency.update anyway → Prisma P2025 → 500 "Failed to update
      // profile". Now: apply on the cloud (source of truth) and let the
      // sync bring the row down; fail with an honest 412 when offline.
      const agencyExists = await db.agency.findUnique({ where: { id: agencyId }, select: { id: true } })
      if (!agencyExists) {
        if (sessionToken) {
          try {
            const target = `${cloudBaseUrl()}/api/agency/profile?agencyId=${encodeURIComponent(agencyId)}`
            const cloudRes = await fetch(target, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sessionToken}` },
              body: JSON.stringify(body),
              signal: AbortSignal.timeout(8000),
            })
            const cloudData = await cloudRes.json().catch(() => ({}))
            if (cloudRes.ok) {
              try { if (fileSync) fileSync.schedule('agency-profile-cloud-patch') } catch {}
              try { const syncService = require('./sync-service'); if (syncService.triggerSyncNow) syncService.triggerSyncNow() } catch {}
              return c.json({ success: true, appliedOn: 'cloud' })
            }
            if (cloudRes.status === 401 || cloudRes.status === 403) {
              return c.json({ success: false, error: cloudData.error || 'Session not valid for this agency — please log in again', code: 'SESSION_INVALID' }, cloudRes.status)
            }
            return c.json({ success: false, error: cloudData.error || 'Cloud update failed', code: 'CLOUD_UPDATE_FAILED' }, 502)
          } catch (cloudErr) {
            return c.json({ success: false, error: 'Agency not synced to this device yet and the cloud is unreachable — reconnect to the internet and try again', code: 'AGENCY_NOT_SYNCED' }, 412)
          }
        }
        return c.json({ success: false, error: 'Agency not synced to this device yet — connect to the internet and try again', code: 'AGENCY_NOT_SYNCED' }, 412)
      }

      // Part Q: business write + outbox row commit atomically.
      await withOutboxTransaction(async (tx) => {
        await tx.agency.update({ where: { id: agencyId }, data: updateData })
        await logPendingMutation('PATCH', '/api/agency/profile', body, updateData, { tx })
      })
      emitEvent('agency:updated', { agencyId, ...updateData })
      return c.json({ success: true })
    } catch (error) {
      console.error('[LocalAPI] PATCH /api/agency/profile error:', error)
      const msg = String((error && (error.message || error)) || '')
      if (msg.includes('P2025') || msg.toLowerCase().includes('not found')) {
        return c.json({ success: false, error: 'Agency not synced to this device yet — reconnect to the internet and try again', code: 'AGENCY_NOT_SYNCED' }, 412)
      }
      return c.json({ success: false, error: 'Failed to update profile' }, 500)
    }
  })

  // GET /api/agency/daily-chart — hourly chart data for today
  app.get('/api/agency/daily-chart', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: true, data: [] })
      const today = new Date()
      today.setHours(0, 0, 0, 0)
      const reservations = await db.reservation.findMany({
        where: { agencyId, joinedAt: { gte: today } },
        select: { joinedAt: true, status: true },
      })
      const hourlyData = []
      for (let h = 7; h <= 22; h++) {
        const hourReservations = reservations.filter((r) => new Date(r.joinedAt).getHours() === h)
        const completed = hourReservations.filter((r) => r.status === 'COMPLETED').length
        hourlyData.push({ hour: h, count: hourReservations.length, completed })
      }
      return c.json({ success: true, data: hourlyData })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/daily-chart error:', error)
      return c.json({ success: true, data: [] })
    }
  })

  // PATCH /api/agency/settings — update agency settings
  app.patch('/api/agency/settings', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ error: 'No agency found' }, 404)
      // Task 37-d: settings edits need canManageProfile (owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageProfile')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      const body = await c.req.json()
      const updateData = {}
      if (body.avgServiceTime !== undefined) updateData.averageServiceTime = body.avgServiceTime
      // Task 37-a: the cloud GET /settings returns the key as `maxReservations`
      // (Agency.maxActiveReservations) while PATCH accepts `maxQueueSize` —
      // clients echoing the GET shape back sent maxReservations, which was
      // silently dropped. Accept BOTH keys (schema: Agency.maxActiveReservations).
      if (body.maxQueueSize !== undefined) updateData.maxActiveReservations = body.maxQueueSize
      else if (body.maxReservations !== undefined) updateData.maxActiveReservations = body.maxReservations
      if (body.isQueueOpen !== undefined) updateData.isQueueOpen = Boolean(body.isQueueOpen)
      if (body.workingHoursStart !== undefined) updateData.workingHoursStart = body.workingHoursStart
      if (body.workingHoursEnd !== undefined) updateData.workingHoursEnd = body.workingHoursEnd
      if (body.autoPauseWhenFull !== undefined) updateData.autoPauseWhenFull = Boolean(body.autoPauseWhenFull)
      if (body.kioskModeEnabled !== undefined) updateData.kioskModeEnabled = Boolean(body.kioskModeEnabled)
      if (Object.keys(updateData).length === 0) return c.json({ success: false, error: 'No valid fields to update' }, 400)
      // Part Q: business write + outbox row commit atomically.
      await withOutboxTransaction(async (tx) => {
        const row = await tx.agency.update({ where: { id: agencyId }, data: updateData })
        await logPendingMutation('PATCH', '/api/agency/settings', body, row, { tx })
      })
      emitEvent('agency:updated', { agencyId, action: 'settings-updated', ...updateData })
      return c.json({ success: true })
    } catch (error) {
      console.error('[LocalAPI] PATCH /api/agency/settings error:', error)
      return c.json({ success: false, error: 'Failed to update settings' }, 500)
    }
  })

  // POST /api/agency/staff — add existing user as staff by username
  app.post('/api/agency/staff', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ error: 'agencyId required' }, 400)
      const { agencyId: bodyAgencyId, username } = await c.req.json()
      const targetAgencyId = bodyAgencyId || agencyId
      // Task 37-d: staff management is OWNER-only — the owner-limited manager
      // authority list deliberately excludes staff management.
      const ownerGate = await checkAgencyOwnerOnly(targetAgencyId)
      if (!ownerGate.ok) return c.json(ownerGate.body, ownerGate.status)
      if (!username) return c.json({ error: 'username required' }, 400)
      // Find user by username
      const user = await db.user.findUnique({ where: { username: username.trim() } })
      if (!user) return c.json({ error: 'User not found' }, 404)
      // Check if already staff
      const existing = await db.agencyStaff.findUnique({
        where: { userId_agencyId: { userId: user.id, agencyId: targetAgencyId } },
      })
      if (existing) return c.json({ error: 'Staff already exists in this agency' }, 409)
      // Part Q: business write + outbox row commit atomically. The pre-reads
      // (user lookup, duplicate check) stay outside — only writes join the tx.
      const staff = await withOutboxTransaction(async (tx) => {
        const created = await tx.agencyStaff.create({
          data: { userId: user.id, agencyId: targetAgencyId, role: user.role === 'AGENCY_OWNER' ? 'OWNER' : 'STAFF' },
          include: { user: { select: { id: true, username: true, fullName: true, role: true } } },
        })
        await logPendingMutation('POST', '/api/agency/staff', { username }, created, { tx })
        return created
      })
      emitEvent('staff:updated', { agencyId: targetAgencyId, action: 'staff-added', staffId: staff.id })
      return c.json({ staff }, 201)
    } catch (error) {
      console.error('[LocalAPI] POST /api/agency/staff error:', error)
      return c.json({ error: 'Failed to add staff' }, 500)
    }
  })

  // DELETE /api/agency/staff?staffId=xxx&agencyId=xxx — remove staff by query param
  app.delete('/api/agency/staff', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ error: 'agencyId required' }, 400)
      // Task 37-d: staff management is OWNER-only.
      const ownerGate = await checkAgencyOwnerOnly(c.req.query('agencyId') || agencyId)
      if (!ownerGate.ok) return c.json(ownerGate.body, ownerGate.status)
      const staffId = c.req.query('staffId')
      const queryAgencyId = c.req.query('agencyId') || agencyId
      if (!staffId) return c.json({ error: 'staffId required' }, 400)
      const staffMember = await db.agencyStaff.findUnique({ where: { id: staffId } })
      if (!staffMember) return c.json({ error: 'Staff member not found' }, 404)
      if (staffMember.agencyId !== queryAgencyId) return c.json({ error: 'Staff not in this agency' }, 403)
      if (staffMember.role === 'OWNER') return c.json({ error: 'Cannot remove agency owner' }, 403)
      // Part Q: business write + outbox row commit atomically.
      await withOutboxTransaction(async (tx) => {
        await tx.agencyStaff.delete({ where: { id: staffId } })
        await logPendingMutation('DELETE', '/api/agency/staff', { staffId }, null, { tx })
      })
      emitEvent('staff:updated', { agencyId: queryAgencyId, action: 'staff-removed', staffId })
      return c.json({ success: true })
    } catch (error) {
      console.error('[LocalAPI] DELETE /api/agency/staff error:', error)
      return c.json({ error: 'Failed to remove staff' }, 500)
    }
  })

  // PATCH /api/agency/staff/:id — update staff member
  app.patch('/api/agency/staff/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ error: 'No agency found' }, 403)
      const id = c.req.param('id')
      const body = await c.req.json()
      const staffMember = await db.agencyStaff.findUnique({
        where: { id },
        include: { user: { select: { id: true, username: true, fullName: true, role: true, isActive: true } } },
      })
      if (!staffMember) return c.json({ error: 'Staff member not found' }, 404)
      if (staffMember.agencyId !== agencyId) return c.json({ error: 'Not your agency' }, 403)
      if (staffMember.role === 'OWNER') return c.json({ error: 'Cannot modify owner' }, 403)
      // Task 37-d: staff management is OWNER-only.
      const ownerGate = await checkAgencyOwnerOnly(c.req.query('agencyId') || agencyId)
      if (!ownerGate.ok) return c.json(ownerGate.body, ownerGate.status)
      const { fullName, role, isActive, permissions, branchId } = body
      // Task 31-C (BUG 8 support): optional branch assignment — attach the
      // staff member to one of the agency's branches (string) or clear the
      // assignment (null). AgencyStaff.branchId exists in BOTH schemas but no
      // route accepted it before. A string must reference a branch of THIS
      // agency (same ownership rule the other branch routes enforce).
      if (branchId !== undefined && branchId !== null) {
        if (typeof branchId !== 'string' || !branchId) {
          return c.json({ success: false, error: 'branchId must be a non-empty string or null' }, 400)
        }
        const branch = await db.branch.findFirst({ where: { id: branchId, agencyId } })
        if (!branch) {
          return c.json({ success: false, error: 'Branch not found in this agency' }, 400)
        }
      }
      // Part Q: ALL staff/user writes below + the outbox row commit atomically
      // — a crash can no longer half-apply a staff edit (e.g. role changed but
      // name not, or activation written with no outbox entry).
      const updated = await withOutboxTransaction(async (tx) => {
        // Update user fullName
        if (fullName !== undefined && fullName.trim()) {
          await tx.user.update({ where: { id: staffMember.userId }, data: { fullName: fullName.trim() } })
        }
        // Update staff role. Task 37-d: a tier change re-applies the tier's
        // permission defaults (manager = owner-like minus staff management;
        // staff = queue + analytics only) before any explicitly submitted
        // permissions are overlaid below.
        if (role !== undefined && ['STAFF', 'MANAGER'].includes(role)) {
          const tierDefaults = role === 'MANAGER' ? MANAGER_TIER_DEFAULTS : STAFF_TIER_DEFAULTS
          const roleData = { role }
          for (const key of STAFF_PERMISSION_KEYS) {
            if (tierDefaults[key] !== undefined) roleData[key] = tierDefaults[key]
          }
          await tx.agencyStaff.update({ where: { id }, data: roleData })
        }
        // Update isActive
        if (isActive !== undefined) {
          await tx.user.update({ where: { id: staffMember.userId }, data: { isActive } })
          await tx.agencyStaff.update({ where: { id }, data: { isActive } })
        }
        // Update branch assignment (string to attach, null to clear)
        if (branchId !== undefined) {
          await tx.agencyStaff.update({ where: { id }, data: { branchId: branchId === null ? null : branchId } })
        }
        // Update permissions — Task 37-d: write BOTH the legacy JSON string
        // (old readers) AND the normalized boolean columns (the permission
        // enforcer reads those). Unknown-column validation errors degrade to
        // the JSON-only write (pre-regenerated-client transition window).
        if (permissions !== undefined) {
          const currentPerms = staffMember.permissions ? JSON.parse(staffMember.permissions) : {}
          const mergedPerms = { ...currentPerms, ...permissions }
          const boolData = {}
          for (const key of STAFF_PERMISSION_KEYS) {
            if (permissions[key] !== undefined) boolData[key] = Boolean(permissions[key])
          }
          try {
            await tx.agencyStaff.update({ where: { id }, data: { permissions: JSON.stringify(mergedPerms), ...boolData } })
          } catch (permErr) {
            if (!isUnknownColumnError(permErr, Object.keys(boolData))) throw permErr
            console.warn('[LocalAPI] staff PATCH: normalized permission columns unavailable — JSON-only write')
            await tx.agencyStaff.update({ where: { id }, data: { permissions: JSON.stringify(mergedPerms) } })
          }
        }
        // Fetch updated
        const row = await tx.agencyStaff.findUnique({
          where: { id },
          include: { user: { select: { id: true, username: true, fullName: true, role: true, isActive: true } } },
        })
        await logDeterministicOutcome('AgencyStaff', id, 'update', row, null, { tx })
        return row
      })
      emitEvent('staff:updated', { agencyId, action: 'staff-updated', staffId: id })
      return c.json({ staff: updated, success: true })
    } catch (error) {
      console.error('[LocalAPI] PATCH /api/agency/staff/:id error:', error)
      return c.json({ success: false, error: 'Failed to update staff' }, 500)
    }
  })

  // GET /api/agency/subscription-plans — list available plans
  // Task 31-C (BUG 11): SubscriptionPlan + PlanFeature ARE synced locally
  // (lib/sync-registry.json syncOrder 2/3 — the old "NOT synced locally"
  // comment was stale and the route always returned an empty catalog).
  // Mirrors the cloud query verbatim (agency.ts GET /subscription-plans,
  // which returns { plans }) — enterprise custom plans are included only
  // for the agency they were built for.
  app.get('/api/agency/subscription-plans', authMiddleware, async (c) => {
    try {
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      const plans = await db.subscriptionPlan.findMany({
        where: {
          isActive: true,
          OR: [
            { isEnterprise: false },
            ...(agencyId ? [{ isEnterprise: true, ownerAgencyId: agencyId }] : []),
          ],
        },
        include: { features: true },
        orderBy: { sortOrder: 'asc' },
      })
      return c.json({ plans })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/subscription-plans error:', error)
      return c.json({ plans: [] })
    }
  })

  // PATCH /api/agency/working-hours — update working hours
  app.patch('/api/agency/working-hours', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency found' }, 404)
      // Task 37-d: working-hours edits need canManageProfile (owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageProfile')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      const body = await c.req.json()
      const { workingHoursStart, workingHoursEnd, workingDays } = body
      if (workingHoursStart === undefined && workingHoursEnd === undefined && workingDays === undefined) {
        return c.json({ success: false, error: 'workingHoursStart, workingHoursEnd or workingDays required' }, 400)
      }
      if (workingDays !== undefined && !/^([0-6])(,[0-6])*$/.test(String(workingDays))) {
        return c.json({ success: false, error: 'workingDays must be a comma-separated list of weekday numbers 0-6' }, 400)
      }
      const updateData = {}
      if (workingHoursStart !== undefined) updateData.workingHoursStart = workingHoursStart
      if (workingHoursEnd !== undefined) updateData.workingHoursEnd = workingHoursEnd
      if (workingDays !== undefined) updateData.workingDays = String(workingDays)
      // Part Q: business write + outbox row commit atomically.
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.agency.update({
          where: { id: agencyId },
          data: updateData,
          select: { id: true, workingHoursStart: true, workingHoursEnd: true, workingDays: true },
        })
        await logPendingMutation('PATCH', '/api/agency/working-hours', body, row, { tx })
        return row
      })
      emitEvent('agency:updated', { agencyId, action: 'working-hours-updated', ...updateData })
      return c.json(updated)
    } catch (error) {
      console.error('[LocalAPI] PATCH /api/agency/working-hours error:', error)
      return c.json({ success: false, error: 'Failed to update working hours' }, 500)
    }
  })

  // DELETE /api/reviews — delete a review (by body.reviewId)
  app.delete('/api/reviews', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const { reviewId } = body
      if (!reviewId) return c.json({ error: 'reviewId is required' }, 400)
      const review = await db.review.findUnique({ where: { id: reviewId } })
      if (!review) return c.json({ error: 'Review not found' }, 404)
      if (review.agencyId !== sessionUser.agencyId && review.userId !== sessionUser.id) {
        return c.json({ error: 'Not authorized to delete this review' }, 403)
      }
      // Part Q: business write + outbox row commit atomically.
      await withOutboxTransaction(async (tx) => {
        await tx.review.delete({ where: { id: reviewId } })
        await logPendingMutation('DELETE', '/api/reviews', { reviewId }, null, { tx })
      })
      emitEvent('review:deleted', { agencyId: review.agencyId, reviewId })
      return c.json({ success: true })
    } catch (error) {
      console.error('[LocalAPI] DELETE /api/reviews error:', error)
      return c.json({ error: 'Failed to delete review' }, 500)
    }
  })

  // DELETE /api/agency/reviews — delete a review (agency-scoped alias)
  app.delete('/api/agency/reviews', authMiddleware, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({}))
      const { reviewId } = body
      if (!reviewId) return c.json({ error: 'reviewId is required' }, 400)
      const review = await db.review.findUnique({ where: { id: reviewId } })
      if (!review) return c.json({ error: 'Review not found' }, 404)
      if (review.agencyId !== sessionUser.agencyId) {
        return c.json({ error: 'Not authorized' }, 403)
      }
      // Part Q: business write + outbox row commit atomically.
      await withOutboxTransaction(async (tx) => {
        await tx.review.delete({ where: { id: reviewId } })
        await logPendingMutation('DELETE', '/api/agency/reviews', { reviewId }, null, { tx })
      })
      emitEvent('review:deleted', { agencyId: review.agencyId, reviewId })
      return c.json({ success: true })
    } catch (error) {
      console.error('[LocalAPI] DELETE /api/agency/reviews error:', error)
      return c.json({ error: 'Failed to delete review' }, 500)
    }
  })

  // POST /api/agency/reviews — create or update review (agency-scoped alias)
  app.post('/api/agency/reviews', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      const body = await c.req.json()
      const { rating, comment } = body
      if (!rating || rating < 1 || rating > 5) return c.json({ success: false, error: 'Rating must be 1-5' }, 400)
      // Check if user already reviewed this agency (upsert)
      // Task 83: the Review compound unique is now [userId, agencyId,
      // branchId] — this local flow writes the AGENCY-WIDE review (branchId
      // = null); findFirst because findUnique cannot filter a null component.
      const existing = await db.review.findFirst({
        where: { userId: sessionUser.id, agencyId, branchId: null },
      })
      // Part Q: business write + outbox row commit atomically. The upsert
      // branch decision uses the pre-read `existing` — both branches join tx.
      const review = await withOutboxTransaction(async (tx) => {
        const row = existing
          ? await tx.review.update({
              where: { id: existing.id },
              data: { rating, comment: comment || null },
              include: { user: { select: { id: true, fullName: true, avatarUrl: true } } },
            })
          : await tx.review.create({
              data: { agencyId, userId: sessionUser.id, rating, comment: comment || null },
              include: { user: { select: { id: true, fullName: true, avatarUrl: true } } },
            })
        await logPendingMutation('POST', '/api/agency/reviews', body, row, { tx })
        return row
      })
      emitEvent('review:created', { agencyId, review })
      return c.json({
        review: {
          id: review.id, rating: review.rating, comment: review.comment,
          createdAt: review.createdAt, user: review.user,
        },
        updated: !!existing,
      })
    } catch (error) {
      console.error('[LocalAPI] POST /api/agency/reviews error:', error)
      return c.json({ success: false, error: 'Failed to create review' }, 500)
    }
  })

  // GET /api/agency/reviews — list reviews (agency-scoped, matches cloud format)
  app.get('/api/agency/reviews', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ error: 'agencyId is required' }, 400)
      const page = parseInt(c.req.query('page') || '1', 10)
      const limit = parseInt(c.req.query('limit') || '10', 10)
      const skip = (page - 1) * limit
      const [reviews, totalReviews] = await Promise.all([
        db.review.findMany({
          where: { agencyId }, orderBy: { createdAt: 'desc' }, skip, take: limit,
          include: { user: { select: { id: true, fullName: true, avatarUrl: true } } },
        }),
        db.review.count({ where: { agencyId } }),
      ])
      // Rating distribution
      const ratingDistribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
      const allRatings = await db.review.findMany({ where: { agencyId }, select: { rating: true } })
      for (const r of allRatings) {
        if (r.rating >= 1 && r.rating <= 5) ratingDistribution[r.rating]++
      }
      const agg = await db.review.aggregate({ where: { agencyId }, _avg: { rating: true } })
      const avgRating = agg._avg.rating ? Math.round(agg._avg.rating * 10) / 10 : 0
      return c.json({
        reviews: reviews.map((r) => ({
          id: r.id, rating: r.rating, comment: r.comment,
          replyText: r.replyText, repliedAt: r.repliedAt?.toISOString() ?? null,
          createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
          user: r.user ? { id: r.user.id, fullName: r.user.fullName, avatarUrl: r.user.avatarUrl } : { id: '', fullName: 'Unknown' },
        })),
        avgRating, totalReviews, ratingDistribution,
        hasMore: skip + limit < totalReviews,
      })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/reviews error:', error)
      return c.json({ reviews: [], avgRating: 0, totalReviews: 0, ratingDistribution: {}, hasMore: false })
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 14. SYNC STATUS (no auth)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/sync/status — LAN discovery endpoint probed by the sync engine.
  // The sync engine (db/sync.ts _probeSyncEndpoint) fetches /api/sync/status and
  // checks for { service: 'blasti-lan-sync' } or { local: { ready: true } }.
  // Without this route, the sync engine never discovers the local API,
  // so WatermelonDB never syncs → offline mode has no data.
  //
  // v2: now also returns the LIVE background sync engine status (lazy
  // require of sync-service to avoid a circular module dependency; falls
  // back gracefully when the sync service isn't loadable).
  app.get('/api/sync/status', (c) => {
    const base = {
      service: 'blasti-lan-sync',
      local: { ready: !!db, mode: 'sqlite' },
      sessionActive: !!sessionToken,
    }
    try {
      const syncService = require('./sync-service')
      const status = syncService.getStatus()
      // getStatus is async — answer synchronously with the discovery
      // contract + a promise-resolved snapshot is not possible here, so
      // expose the non-async subset and let clients use /api/sync-status
      // for the full live snapshot.
      return c.json({
        ...base,
        syncServiceAvailable: true,
        isStarted: status.isStarted,
        hasAuth: status.hasAuth,
        socketConnected: status.socketConnected,
        cursor: status.cursor,
        syncProtocolVersion: status.syncProtocolVersion,
        syncModelCount: status.syncModelCount,
      })
    } catch {
      return c.json({ ...base, syncServiceAvailable: false })
    }
  })

  // POST /api/sync/pull — Task 41: protocol-v2 pull answer for the RENDERER's
  // web sync engine (apps/web/src/db/sync.ts). The embedded local API is the
  // renderer's primary base in Electron, so its periodic sync cycle POSTs
  // HERE first. This route previously did not exist → 404 noise in the
  // console ("no route matched: POST /api/sync/pull") AND, worse, the
  // renderer fell back to pulling the CLOUD directly behind the main
  // process's SyncService (duplicate puller, racing cursors, duplicate
  // 401-revocation risk). The authoritative cloud pulls belong to the
  // SyncService; this endpoint answers a well-formed EMPTY page so the
  // renderer's cycle completes cleanly against the local-first source.
  //
  // ── 0.7.11 — س1-01 (audit fix): the permanent EMPTY page starved every
  // LAN FOLLOWER (another staff PC, kiosk, staff browser) pulling v2 against
  // this master — mirrors stayed stale except for the transient socket
  // events. Now: when THIS master's SyncService holds a live cloud session
  // AND the cloud is reachable, the route PROXIES the pull to the cloud
  // with the master's own session token and answers with the cloud's real
  // page (changes + safe cursor + hasMore) — followers feed for real, the
  // master stays the single authenticated puller (no per-follower cloud
  // sessions). When the cloud is unreachable (LAN-only mode) the well-formed
  // empty page remains — the master IS the source of truth there and
  // followers ride its socket events.
  app.post('/api/sync/pull', authMiddleware, async (c) => {
    try {
      let body = {}
      try { body = await c.req.json() } catch { /* empty body is fine */ }
      const since = Number.isFinite(Number(body && body.sinceSequence))
        ? Math.max(0, Math.floor(Number(body.sinceSequence)))
        : 0
      const agencyId = sessionUser?.agencyId || body?.agencyId || null

      // Cloud-proxy leg (cloud reachable + live session).
      let syncServiceStatus = null
      try { syncServiceStatus = require('./sync-service').getStatus() } catch { /* sync engine absent */ }
      const masterToken = (() => { try { return require('./sync-service').getAuthToken() } catch { return null } })()
      const cloudOk = !!(syncServiceStatus && syncServiceStatus.cloudBaseUrl && syncServiceStatus.cloudProbeOk === true)
      if (cloudOk && masterToken) {
        try {
          const proxyBody = { sinceSequence: since }
          if (agencyId) proxyBody.agencyId = agencyId
          const proxyRes = await cloudFetchWithRetry('/api/sync/pull', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + masterToken },
            body: JSON.stringify(proxyBody),
          }, { timeoutMs: 12000, attempts: 1 })
          if (proxyRes.ok) {
            const page = await proxyRes.json().catch(() => null)
            if (page && page.success) {
              if (Math.random() < 0.15) {
                console.log('[LocalAPI] /api/sync/pull → CLOUD PROXY page (sinceSequence=' + since +
                  ', rows=' + (Array.isArray(page.changes) ? page.changes.length : 0) + ', hasMore=' + !!page.hasMore + ')')
              }
              return c.json({
                ...page,
                source: 'cloud-proxy-via-master',
              })
            }
          } else if (proxyRes.status === 401 || proxyRes.status === 403) {
            // The master session was rejected mid-proxy — do NOT fail the
            // follower; let it ride the empty-page leg (the SyncService's own
            // auth flow will heal or lock the workspace).
            console.warn('[LocalAPI] /api/sync/pull cloud-proxy got ' + proxyRes.status + ' — answering local-empty leg')
          } else {
            const errText = await proxyRes.text().catch(() => '')
            console.warn('[LocalAPI] /api/sync/pull cloud-proxy failed (HTTP ' + proxyRes.status + '):', errText.substring(0, 200))
          }
        } catch (proxyErr) {
          console.warn('[LocalAPI] /api/sync/pull cloud-proxy unreachable:', proxyErr && proxyErr.message)
        }
      }

      if (Math.random() < 0.15) { // log occasionally — a per-5-min cycle, but never spam
        console.log('[LocalAPI] /api/sync/pull (renderer cycle) → empty page answer (sinceSequence=' + since +
          ', agency=' + (agencyId ? agencyId.slice(0, 8) + '…' : 'none') + ', cloud=' + (cloudOk ? 'reachable' : 'offline') + ')')
      }
      return c.json({
        success: true,
        protocolVersion: 2,
        agencyId,
        sinceSequence: since,
        pageLastSequence: since,
        latestSequence: since,
        rows: [],
        changes: [],
        hasMore: false,
        source: 'local-embedded-api',
        ...(cloudOk ? {} : { cloudOffline: true }),
      })
    } catch (error) {
      console.error('[LocalAPI] /api/sync/pull error:', error)
      return c.json({ success: false, error: 'Pull failed' }, 500)
    }
  })

  // POST /api/sync/push — Task 2-b (sub-task 6): the RENDERER's sync engine
  // (apps/web/src/db/sync.ts) targets the local API in Electron and pushes
  // its WatermelonDB-shaped changes HERE every cycle. This route previously
  // did NOT exist → every push answered 404 → the cycle failed with
  // "Push failed with status 404", the LAN-404 cooldown kicked in, and the
  // desktop looked like "the sync engine is not working" while local business
  // writes created through the Hono routes kept flowing via the outbox.
  //
  // Contract (superset — accepts every legacy shape):
  //   { changes: { [table|model]: { created: rows, updated: rows, deleted: ids } },
  //     lastPulledAt?, agencyId?, mutations? }
  // Rows arrive in WDB storage shape (snake_case keys, epoch-ms dates, 0/1
  // booleans); they are converted to the cloud record shape and applied via
  // the SAME pipeline the cloud pull uses (schema-aware sanitizer + LWW +
  // FK-failure deferral) so a pushed row can never corrupt the local mirror.
  // Applied rows are counted; per-row failures are reported per model —
  // never silently swallowed.
  const WDB_TABLE_TO_MODEL = {
    agencies: 'Agency',
    services: 'Service',
    branches: 'Branch',
    counters: 'Counter',
    reservations: 'Reservation',
    notifications: 'Notification',
    queue_settings: 'QueueSettings',
    users: 'User',
    transactions: 'Transaction',
    reviews: 'Review',
    favorites: 'Favorite',
    announcements: 'Announcement',
    global_announcements: 'GlobalAnnouncement',
    globalannouncements: 'GlobalAnnouncement',
    faqs: 'FAQ',
    sms_settings: 'SmsSettings',
    payment_settings: 'PaymentSettings',
    subscription_plans: 'SubscriptionPlan',
    plan_features: 'PlanFeature',
    agency_categories: 'AgencyCategory',
    support_tickets: 'SupportTicket',
  }

  /** snake_case → camelCase (WDB rows → Prisma field names). */
  function wdbKeyToCamel(key) {
    return String(key).replace(/_([a-z0-9])/g, (_m, ch) => ch.toUpperCase())
  }

  const WDB_DATE_FIELDS = new Set([
    'joinedAt', 'calledAt', 'completedAt', 'cancelledAt', 'createdAt',
    'updatedAt', 'ratedAt', 'reminderSentAt', 'smsReminderSentAt',
    'skippedAt', 'reclaimRequestedAt', 'qrClaimedAt', 'offlineCreatedAt',
    'syncedAt', 'deletedAt', 'openedAt', 'resolvedAt', 'repliedAt',
    'lastActiveAt', 'reviewedAt', 'subscriptionStartsAt', 'subscriptionExpiresAt',
  ])
  const WDB_BOOLEAN_FIELDS = new Set([
    'reminderSent', 'smsReminderSent', 'syncConflict', 'skippedForNoShow',
    'fixedTimeEnabled', 'isWalkIn', 'isRead', 'isPaused', 'isOpen',
    'isActive', 'isRequired', 'allowWalkIn', 'autoComplete', 'verified',
  ])

  /**
   * One WDB row → cloud record shape (camelCase, ISO datetimes, true/false
   * booleans). Returns null for rows without an id (cannot be upserted).
   */
  function wdbRowToCloudRecord(row) {
    if (!row || typeof row !== 'object') return null
    const out = {}
    let hasId = false
    for (const [rawKey, value] of Object.entries(row)) {
      const key = rawKey === 'id' ? 'id' : wdbKeyToCamel(rawKey)
      if (key === 'id') {
        if (value === undefined || value === null || value === '') return null
        out.id = value
        hasId = true
        continue
      }
      if (value === undefined) continue
      if (WDB_DATE_FIELDS.has(key) && typeof value === 'number') {
        out[key] = new Date(value).toISOString()
      } else if (WDB_BOOLEAN_FIELDS.has(key) && (value === 0 || value === 1)) {
        out[key] = value === 1
      } else {
        out[key] = value
      }
    }
    return hasId ? out : null
  }

  app.post('/api/sync/push', authMiddleware, async (c) => {
    try {
      let body = {}
      try { body = await c.req.json() } catch { /* empty body — nothing to push */ }

      const changes = body && typeof body.changes === 'object' && body.changes ? body.changes : {}
      const agencyId = sessionUser?.agencyId || body?.agencyId || null

      // Normalize every WDB table bucket into the v2 model shape.
      const cloudChanges = {}
      let received = 0
      for (const [tableName, bucket] of Object.entries(changes)) {
        if (!bucket || typeof bucket !== 'object') continue
        const modelName = WDB_TABLE_TO_MODEL[tableName] ||
          (/^[A-Z]/.test(tableName) ? tableName : null)
        if (!modelName) {
          console.warn('[LocalAPI] /api/sync/push: unknown table "' + tableName + '" — skipped (not silently lost: reported here)')
          continue
        }
        const changed = []
        for (const row of [...(Array.isArray(bucket.created) ? bucket.created : []), ...(Array.isArray(bucket.updated) ? bucket.updated : [])]) {
          const rec = wdbRowToCloudRecord(row)
          if (rec) { changed.push(rec); received++ }
        }
        const deleted = Array.isArray(bucket.deleted) ? bucket.deleted.filter((id) => typeof id === 'string' && id) : []
        received += deleted.length
        if (changed.length === 0 && deleted.length === 0) continue
        const target = cloudChanges[modelName] || (cloudChanges[modelName] = { changed: [], deleted: [] })
        target.changed.push(...changed)
        target.deleted.push(...deleted)
      }

      if (received === 0) {
        // Empty pushes are NORMAL (WatermelonDB pushes only local deltas —
        // on the desktop the renderer's WDB cache is usually empty because
        // the UI reads the local API directly). Answer 200 so the cycle
        // completes cleanly instead of tripping the 404 cooldown.
        return c.json({ success: true, applied: 0, deferred: 0, received: 0, models: [] })
      }

      if (!db) {
        return c.json({ success: false, error: 'Local database is not ready' }, 503)
      }

      const syncService = require('./sync-service')
      const applyResult = await syncService.applyPullChanges(db, cloudChanges, {
        agencyId: agencyId || '',
        pageLastSequence: null,
      })
      console.log('[LocalAPI] /api/sync/push applied=' + applyResult.applied +
        ' deleted=' + applyResult.deleted + ' deferred=' + applyResult.deferred +
        ' received=' + received + ' models=[' + Object.keys(cloudChanges).join(',') + ']')
      return c.json({
        success: true,
        applied: applyResult.applied,
        deleted: applyResult.deleted,
        deferred: applyResult.deferred,
        conflicts: applyResult.conflicts,
        received,
        models: Object.keys(cloudChanges),
      })
    } catch (error) {
      // Task 2-b (sub-task 6): push failures are NEVER silent — the renderer
      // cycle and the diagnosis panel both key off this log line.
      console.error('[LocalAPI] /api/sync/push error:', error && (error.stack || error.message))
      return c.json({ success: false, error: 'Push failed: ' + (error && error.message || 'unknown') }, 500)
    }
  })

  // GET /api/sync-status — local sync status for diagnosis panel
  // v2: returns the live background sync engine status (awaited).
  app.get('/api/sync-status', async (c) => {
    const base = {
      success: true,
      localReady: !!db,
      sessionActive: !!sessionToken,
    }
    try {
      const syncService = require('./sync-service')
      const status = await syncService.getStatus()
      return c.json({
        ...base,
        syncServiceAvailable: true,
        cloudConnected: !!(status.socketConnected || (status.lastPullAt && status.lastError === null)),
        ...status,
      })
    } catch {
      return c.json({
        ...base,
        syncServiceAvailable: false,
        cloudConnected: false,
        lastSyncAt: null,
      })
    }
  })

  // GET /api/sync/initial-sync/status — Task 46: live workspace-import status
  // for the post-login loading gate. Read-only and loopback-only (the local
  // API binds 127.0.0.1), mirroring the /api/db-status exposure precedent.
  // Combines: the AgencyLocalState state machine (READY/INITIALIZING/…),
  // the live engine run (stage/counts via getInitialSyncSnapshot), core
  // table counts, deferred/quarantine stats and the [SyncDiag] ring buffer.
  app.get('/api/sync/initial-sync/status', async (c) => {
    try {
      const { checkInitialSyncStatus, getInitialSyncSnapshot } = require('./initial-sync')
      const agencyId = sessionUser?.agencyId || c.req.query('agencyId') || null

      let state = null
      if (db && agencyId) {
        state = await checkInitialSyncStatus(db, agencyId).catch((e) => {
          console.warn('[LocalAPI] initial-sync/status state check failed:', e.message)
          return null
        })
      }

      const snapshot = getInitialSyncSnapshot()

      // Core table counts (−1 on error) — the gate renders these as a
      // checklist so "what arrived" is visible without opening devtools.
      const counts = {}
      const countQueries = {
        Agency: () => db.agency.count(),
        Branch: () => db.branch.count({ where: agencyId ? { agencyId } : undefined }),
        Service: () => db.service.count({ where: agencyId ? { agencyId } : undefined }),
        Counter: () => db.counter.count({ where: agencyId ? { branch: { agencyId } } : undefined }),
        AgencyStaff: () => db.agencyStaff.count({ where: agencyId ? { agencyId } : undefined }),
        Reservation: () => db.reservation.count({ where: agencyId ? { agencyId } : undefined }),
        User: () => db.user.count(),
      }
      if (db) {
        for (const [model, fn] of Object.entries(countQueries)) {
          try { counts[model] = await fn() } catch { counts[model] = -1 }
        }
      }

      // Deferred/quarantined changes (FK-blocked rows awaiting parents)
      const deferred = { pending: 0, quarantined: 0 }
      if (db) {
        try {
          const rows = await db.$queryRawUnsafe(
            'SELECT status, COUNT(*) as cnt FROM "_deferred_changes" GROUP BY status'
          )
          for (const row of rows || []) {
            if (row.status === 'PENDING') deferred.pending = Number(row.cnt)
            if (row.status === 'QUARANTINED') deferred.quarantined = Number(row.cnt)
          }
        } catch { /* table may not exist yet */ }
      }

      return c.json({
        success: true,
        serverTime: new Date().toISOString(),
        sessionActive: !!sessionToken,
        agencyId,
        state: state?.status || (snapshot.active ? 'INITIALIZING' : 'UNKNOWN'),
        needsInitialSync: state ? !!state.needsInitialSync : null,
        lastError: state?.lastError || null,
        active: snapshot.active,
        activeSync: snapshot.activeSync,
        lastProgress: snapshot.lastProgress,
        counts,
        deferred,
        diag: snapshot.diag,
      })
    } catch (err) {
      console.error('[LocalAPI] /api/sync/initial-sync/status error:', err)
      return c.json({ success: false, error: err?.message || 'status failed' }, 500)
    }
  })

  // GET /api/sync/diagnostics — Task 46: one-shot branch-focused support
  // report (auth required). Everything needed to answer "why doesn't the
  // desktop show my branches" without reproducing the incident: workspace
  // identity, initialization state, core counts, the actual branch rows,
  // deferred/quarantine stats, engine cursor, and the [SyncDiag] ring.
  app.get('/api/sync/diagnostics', requireAuth(), async (c) => {
    try {
      const { checkInitialSyncStatus, getInitialSyncSnapshot } = require('./initial-sync')
      const user = c.get('user')
      const agencyId = user?.agencyId || sessionUser?.agencyId || null

      const state = agencyId && db
        ? await checkInitialSyncStatus(db, agencyId).catch(() => null)
        : null
      const snapshot = getInitialSyncSnapshot()

      const counts = {}
      for (const [model, fn] of Object.entries({
        Agency: () => db.agency.count(),
        Branch: () => db.branch.count({ where: agencyId ? { agencyId } : undefined }),
        Service: () => db.service.count({ where: agencyId ? { agencyId } : undefined }),
        Counter: () => db.counter.count({ where: agencyId ? { branch: { agencyId } } : undefined }),
        AgencyStaff: () => db.agencyStaff.count({ where: agencyId ? { agencyId } : undefined }),
        Reservation: () => db.reservation.count({ where: agencyId ? { agencyId } : undefined }),
      })) {
        try { counts[model] = await fn() } catch { counts[model] = -1 }
      }

      // The actual branch rows (first 50) — names/ids/timestamps for support
      let branches = []
      try {
        branches = await db.branch.findMany({
          where: agencyId ? { agencyId } : undefined,
          select: { id: true, name: true, phone: true, address: true, isActive: true, createdAt: true, updatedAt: true },
          take: 50,
          orderBy: { createdAt: 'asc' },
        })
      } catch { /* non-fatal */ }

      // Deferred summary by model
      const deferredByModel = {}
      try {
        const rows = await db.$queryRawUnsafe(
          "SELECT model, status, COUNT(*) as cnt FROM \"_deferred_changes\" WHERE agencyId = ? GROUP BY model, status",
          agencyId || ''
        )
        for (const row of rows || []) {
          deferredByModel[`${row.model}:${row.status}`] = Number(row.cnt)
        }
      } catch { /* non-fatal */ }

      // Engine cursor + ready-check receipt
      const meta = {}
      try {
        const rows = await db.$queryRawUnsafe(
          "SELECT key, value FROM \"_sync_meta\" WHERE key IN ('lastPulledSequence', 'initialSyncSnapshotSequence', 'readyChecks') OR key LIKE 'readyChecks:%'"
        )
        for (const row of rows || []) meta[row.key] = row.value
      } catch { /* non-fatal */ }

      return c.json({
        success: true,
        generatedAt: new Date().toISOString(),
        workspace: {
          agencyId,
          user: user ? { id: user.id, username: user.username, role: user.role } : null,
          initialization: state ? {
            status: state.status,
            needsInitialSync: state.needsInitialSync,
            currentStage: state.currentStage || null,
            recordsImported: state.recordsImported ?? null,
            lastError: state.lastError || null,
          } : null,
        },
        counts,
        branches,
        deferredByModel,
        engineCursor: meta,
        initialSync: snapshot,
        apiVersion: '0.3.0',
      })
    } catch (err) {
      console.error('[LocalAPI] /api/sync/diagnostics error:', err)
      return c.json({ success: false, error: err?.message || 'diagnostics failed' }, 500)
    }
  })

  // GET /api/db-status — database diagnostics for the diagnosis panel
  // v2: extended with initialization status (AgencyLocalState), required
  // dataset counts, sync timestamps, pending outbox size and a readiness
  // verdict (ready = initialization READY + Agency data present).
  app.get('/api/db-status', async (c) => {
    if (!db) {
      return c.json({ success: false, error: 'Database not initialized', tables: 0 })
    }
    try {
      // Count tables and records in the local SQLite database
      const tablesResult = await db.$queryRawUnsafe("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
      const tables = tablesResult ? tablesResult.map(r => r.name) : []

      // Get record counts for key tables
      const counts = {}
      for (const table of tables) {
        try {
          const r = await db.$queryRawUnsafe(`SELECT COUNT(*) as cnt FROM \"${table}\"`)
          // Prisma may return BigInt for COUNT(*) — convert to Number for JSON serialization
          const raw = Array.isArray(r) ? r[0]?.cnt : r?.cnt
          counts[table] = typeof raw === 'bigint' ? Number(raw) : (raw || 0)
        } catch {
          counts[table] = -1 // error
        }
      }

      // ── v2 additions: initialization + readiness ──
      const agencyId = sessionUser?.agencyId || null

      // Initialization status from AgencyLocalState (model exists in the
      // shared schema; older local DBs may predate it → NOT_INITIALIZED).
      let localState = null
      try {
        localState = await db.agencyLocalState.findUnique({ where: { agencyId: agencyId || '__none__' } })
      } catch {
        localState = null
      }
      const initializationStatus = localState?.initializationStatus || 'NOT_INITIALIZED'
      const effectiveAgencyId = agencyId || localState?.agencyId || null

      // Required dataset counts (-1 on error): the minimum tables the app
      // needs before it is usable offline.
      const requiredModels = ['Agency', 'AgencyStaff', 'Service', 'Branch', 'Counter', 'QueueSettings', 'Reservation']
      const requiredDataset = {}
      for (const model of requiredModels) {
        requiredDataset[model] = typeof counts[model] === 'number' ? counts[model] : -1
      }

      // Sync timestamps: prefer _sync_meta (live engine), fall back to
      // AgencyLocalState, then null.
      let lastFullSyncAt = null
      let lastIncrementalSyncAt = null
      let lastError = localState?.lastError || null
      try {
        const metaRows = await db.$queryRawUnsafe(
          "SELECT key, value FROM \"_sync_meta\" WHERE key IN ('lastFullSyncAt', 'lastIncrementalSyncAt', 'lastPulledSequence')"
        )
        for (const row of metaRows || []) {
          if (row.key === 'lastFullSyncAt' && row.value) lastFullSyncAt = row.value
          if (row.key === 'lastIncrementalSyncAt' && row.value) lastIncrementalSyncAt = row.value
        }
      } catch { /* _sync_meta may not exist yet */ }
      if (!lastFullSyncAt && localState?.lastFullSyncAt) {
        lastFullSyncAt = localState.lastFullSyncAt instanceof Date ? localState.lastFullSyncAt.toISOString() : String(localState.lastFullSyncAt)
      }
      if (!lastIncrementalSyncAt && localState?.lastIncrementalSyncAt) {
        lastIncrementalSyncAt = localState.lastIncrementalSyncAt instanceof Date ? localState.lastIncrementalSyncAt.toISOString() : String(localState.lastIncrementalSyncAt)
      }

      // Pending outgoing mutations (Part AT: full outbox breakdown)
      let pendingOutgoingMutations = 0
      let outbox = { pending: 0, retry: 0, permanentFailed: 0, conflict: 0, sending: 0 }
      try {
        const statusRows = await db.$queryRawUnsafe('SELECT status, COUNT(*) as cnt FROM "_pending_mutations" GROUP BY status')
        const byStatus = {}
        for (const row of statusRows || []) byStatus[row.status] = Number(row.cnt)
        outbox = {
          pending: byStatus.pending || 0,
          retry: (byStatus.retry || 0) + (byStatus.failed || 0),
          permanentFailed: (byStatus.permanent_failed || 0) + (byStatus.abandoned || 0),
          conflict: byStatus.conflict || 0,
          sending: byStatus.sending || 0,
        }
        pendingOutgoingMutations = outbox.pending + outbox.retry
      } catch { /* outbox table may not exist yet */ }

      // Part K/AT: durable deferred changes + conflicts + cursor
      let deferredChanges = 0
      let deferredQuarantined = 0
      try {
        const defRows = await db.$queryRawUnsafe(
          'SELECT status, COUNT(*) as cnt FROM "_deferred_changes" GROUP BY status'
        )
        for (const row of defRows || []) {
          if (row.status === 'PENDING') deferredChanges = Number(row.cnt)
          if (row.status === 'QUARANTINED') deferredQuarantined = Number(row.cnt)
        }
      } catch { /* deferred table may not exist yet */ }
      let conflictCount = 0
      try {
        const confRows = await db.$queryRawUnsafe(
          'SELECT COUNT(*) as cnt FROM "_sync_conflicts" WHERE resolution = \'pending\''
        )
        conflictCount = Number(confRows?.[0]?.cnt || 0)
      } catch { /* conflicts table may not exist yet */ }
      let cursor = null
      try {
        const curRows = await db.$queryRawUnsafe(
          "SELECT value FROM \"_sync_meta\" WHERE key = 'lastPulledSequence'"
        )
        cursor = curRows && curRows[0] ? parseInt(curRows[0].value, 10) || null : null
      } catch { /* meta table may not exist yet */ }

      // Task 33-C: authorization (workspace lock) state from _sync_meta.
      let authorizationStatus = null
      let authorizationRevokedAt = null
      let authorizationReason = null
      try {
        const authzRows = await db.$queryRawUnsafe(
          "SELECT key, value FROM \"_sync_meta\" WHERE key IN ('authorization_status', 'authorization_revoked_at', 'authorization_reason')"
        )
        for (const row of authzRows || []) {
          if (row.key === 'authorization_status') authorizationStatus = row.value || null
          if (row.key === 'authorization_revoked_at') authorizationRevokedAt = row.value || null
          if (row.key === 'authorization_reason') authorizationReason = row.value || null
        }
      } catch { /* meta table may not exist yet */ }

      // Readiness verdict: initialized AND agency data actually imported.
      const agencyCount = typeof counts.Agency === 'number' ? counts.Agency : -1
      const ready = initializationStatus === 'READY' && agencyCount > 0
      let reason = 'ready'
      if (initializationStatus !== 'READY') {
        reason = 'initialization ' + initializationStatus
      } else if (agencyCount <= 0) {
        reason = 'initialization READY but no Agency records imported'
      }

      // Spec §24 contract fields
      const { getDbStatus: _getDbStatus } = require('./lib/db')
      const dbFileStatus = _getDbStatus()
      let schemaVersion = null
      try {
        const vRows = await db.$queryRawUnsafe("SELECT value FROM \"_sync_meta\" WHERE key = 'schema_version'")
        schemaVersion = vRows && vRows[0] ? parseInt(vRows[0].value, 10) || null : null
      } catch { /* meta table may not exist yet */ }
      const syncInfraTables = ['_sync_meta', '_sync_conflicts', '_pending_mutations', '_sync_applied_mutations', '_deferred_changes']
      const syncTablesStatus = {}
      for (const t of syncInfraTables) syncTablesStatus[t] = tables.includes(t)
      let realtimeConnected = false
      try {
        realtimeConnected = !!require('./sync-service').getStatus()?.socketConnected
      } catch { /* engine not started */ }

      return c.json({
        success: true,
        tables: tables.length,
        tableNames: tables,
        counts,
        mode: 'sqlite',
        sessionActive: !!sessionToken,
        user: sessionUser ? { id: sessionUser.id, username: sessionUser.username, role: sessionUser.role } : null,
        // v2 fields
        agencyId: effectiveAgencyId,
        initializationStatus,
        initialization: {
          status: initializationStatus,
          currentStage: localState?.currentStage || null,
          recordsImported: localState?.recordsImported ?? null,
          snapshotSequence: localState?.snapshotSequence ?? null,
        },
        requiredDataset,
        lastFullSyncAt,
        lastIncrementalSyncAt,
        lastError,
        pendingOutgoingMutations,
        // Part AT observability contract
        cursor,
        outbox,
        deferredChanges,
        deferredQuarantined,
        conflicts: conflictCount,
        // Task 33-C: authorization (workspace lock) diagnostics
        authorizationStatus,
        authorizationRevokedAt: authorizationStatus === 'REVOKED' ? authorizationRevokedAt : undefined,
        authorizationReason: authorizationStatus === 'REVOKED' ? authorizationReason : undefined,
        ready,
        readiness: { ready, reason },
        // Spec §24 canonical names (aliases kept above for existing consumers)
        databasePath: dbFileStatus.path,
        databaseExists: dbFileStatus.path ? require('fs').existsSync(dbFileStatus.path) : false,
        schemaStatus: {
          ok: Object.values(syncTablesStatus).every(Boolean) && !!schemaVersion,
          version: schemaVersion,
          syncTables: syncTablesStatus,
        },
        initializationState: initializationStatus,
        pendingMutations: pendingOutgoingMutations,
        realtimeConnected,
        lastSyncError: lastError,
      })
    } catch (err) {
      return c.json({ success: false, error: String(err), tables: 0 })
    }
  })

  // POST /api/sync/initial-sync/run — run the stage-based initial sync
  // (local-api/initial-sync.js runInitialSync) with the current session.
  // This is the loading-screen fallback path (primary is the IPC bridge →
  // cloud-sync:initial-sync). Progress events are emitted on the local
  // event bus as 'initial-sync:progress'. On success the sync engine's
  // pull cursor is initialized from the snapshot sequence and the
  // background engine is started.
  app.post('/api/sync/initial-sync/run', authMiddleware, async (c) => {
    try {
      const { runInitialSync } = require('./initial-sync')
      const user = c.get('user')
      const agencyId = user?.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }
      const headerToken = c.req.header('Authorization')?.replace('Bearer ', '') || c.req.header('X-Local-Token')
      // Prefer the authoritative cloud-validated sessionToken held by local-api
      // over the request header (PostLoginSyncGate retry sends the local token).
      const token = sessionToken || headerToken
      const cloudUrl = process.env.BLASTI_CLOUD_URL || 'http://localhost:3003'

      const result = await runInitialSync({
        agencyId,
        cloudAuthToken: token,
        cloudUrl,
        db,
        // Task 48: session identity → stale-generation pre-flight (Step 0b).
        sessionUserId: user?.id || null,
        sessionUserEmail: user?.email || null,
        sessionUserUsername: user?.username || null,
        emitFn: (evt) => {
          emitEvent('initial-sync:progress', evt)
          console.log('[LocalAPI][InitialSync evt]', evt.type, evt.stage || '')
        },
      })

      // Initialize the engine cursor + start the background engine.
      try {
        const syncService = require('./sync-service')
        if (result && result.success && typeof result.snapshotSequence === 'number') {
          // CURSOR INVARIANT (field round 6): prefer the BRIDGE's final
          // sequence (ledger-proven coverage) over the raw snapshotSequence.
          const adoptedSeq = (typeof result.bridgeFinalSequence === 'number' && result.bridgeFinalSequence >= result.snapshotSequence)
            ? result.bridgeFinalSequence
            : result.snapshotSequence
          await syncService.setInitialCursor(adoptedSeq, { source: 'http-post-init', snapshotSequence: result.snapshotSequence, bridgeFinalSequence: result.bridgeFinalSequence ?? null })
        }
        if (!syncService.getStatus()?.isStarted) {
          syncService.startSync({ localDb: db, cloudBaseUrl: cloudUrl, agencyId })
        }
      } catch (syncErr) {
        console.warn('[LocalAPI] post-initial-sync engine wiring failed:', syncErr.message)
      }

      return c.json({
        success: !!result?.success,
        totalRecords: result?.totalRecords ?? 0,
        duration: result?.duration ?? 0,
        alreadyInitialized: !!result?.alreadyInitialized,
        snapshotSequence: result?.snapshotSequence,
        error: result?.error || undefined,
      })
    } catch (error) {
      console.error('[LocalAPI] /api/sync/initial-sync/run error:', error)
      return c.json({ success: false, error: error?.message || 'Initial sync failed' }, 500)
    }
  })

  // GET /api/cloud-health — check if local API can reach the cloud API
  // This endpoint is used by the diagnosis panel to verify local→cloud connectivity
  app.get('/api/cloud-health', async (c) => {
    const cloudUrl = process.env.BLASTI_CLOUD_URL || 'http://localhost:3003'
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 2000)
      const res = await fetch(`${cloudUrl}/health`, { signal: controller.signal })
      clearTimeout(timer)
      return c.json({
        success: res.ok,
        cloudReachable: true,
        cloudUrl,
        statusCode: res.status,
        latency: null, // measured externally
      })
    } catch (err) {
      return c.json({
        success: false,
        cloudReachable: false,
        cloudUrl,
        error: err.message || 'Connection failed',
      })
    }
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 15. ADDITIONAL OFFLINE ROUTES
  // ═══════════════════════════════════════════════════════════════════════

  // POST /api/agency/queue/call-next — alias (frontend calls this path)
  app.post('/api/agency/queue/call-next', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) {
        return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      }

      const body = await c.req.json().catch(() => ({}))
      const { serviceId, counterId, branchId } = body

      // Task 37-d + r23: queue actions need canManageQueue AND a CONTROLLED
      // counter — EVERY account, the owner included.
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)
      const occupancyGate = await checkCounterOccupancy(queueGate.ctx, counterId)
      if (!occupancyGate.ok) return c.json(occupancyGate.body, 403)
      // r23 — bind the ticket to the caller's controlled counter when the
      // request omitted one (cloud parity).
      const effectiveCounterId = counterId || occupancyGate.counter?.id || null

      // Task 24: parity with the CLOUD call-next — skip FUTURE-DATE tickets
      // and fixed-time tickets whose preferred time has not arrived yet
      // (P2-10: the binding filter + priority ordering live in the shared
      // loader below, right before the local claim).

      // ── Enhanced Online Operational Mode (UNIFIED QUEUE) ──
      // When the central API is reachable it is the DEFINITIVE source of
      // truth: the claim runs THERE as one atomic, idempotent, OCC-guarded
      // transaction (two desks can never call the same ticket; assignment to
      // staff + counter is a single DB transaction) and the authoritative
      // result is mirrored locally. The renderer's idempotency key is
      // forwarded so a retransmission maps to the SAME central execution.
      const incomingIdempotencyKey = c.req.header('X-Idempotency-Key') || c.req.header('x-idempotency-key')
      if (cloudOnlineFast() === true) {
        const central = await callCentralQueueApi(
          'POST',
          '/api/agency/queue/call-next',
          { agencyId, serviceId: serviceId || undefined, counterId: effectiveCounterId || undefined },
          { idempotencyKey: incomingIdempotencyKey },
        )
        if (central.ok && central.data && central.data.success !== false && central.data.reservation) {
          const cRes = central.data.reservation
          await applyCentralClaimLocally(cRes, agencyId)
          const localRow = await db.reservation.findUnique({ where: { id: cRes.id } }).catch(() => null)
          const merged = localRow || {
            id: cRes.id,
            agencyId,
            serviceId: cRes.serviceId || serviceId || null,
            displayNumber: cRes.displayNumber,
            queueNumber: cRes.queueNumber,
            status: 'CALLED',
            calledAt: cRes.calledAt ? new Date(cRes.calledAt) : new Date(),
            counterId: cRes.counterId || effectiveCounterId || null,
          }
          emitEvent('queue:called', { agencyId, reservation: merged })
          return c.json({ success: true, data: merged, reservation: merged, source: 'central' })
        }
        if (central.errorKind === 'AUTH') {
          // 401/423 is NEVER "offline" — the session was rejected; surface it
          // (Task 33-C principle) instead of silently claiming locally.
          return c.json({
            success: false,
            error: (central.data && central.data.error) || 'Session rejected by the central server — please sign in again',
            code: 'CENTRAL_AUTH_REJECTED',
          }, central.status === 423 ? 423 : 401)
        }
        if (central.errorKind === 'CLIENT') {
          // Definitive business answer from the central queue (paused, closed,
          // ONLY_SCHEDULED_WAITING, OCCUPY_COUNTER_FIRST, …) — verbatim.
          return c.json(central.data || { success: false, error: 'Central queue rejected the request' }, central.status)
        }
        if (central.errorKind === 'CONFLICT') {
          // Falling back locally could DOUBLE-call a ticket the central queue
          // just assigned — surface the conflict; the retry re-claims.
          return c.json({ success: false, error: 'Concurrent call detected. Please try again.', shouldRetry: true }, 409)
        }
        // UNREACHABLE → fall through to the proven local outbox path below.
        console.warn('[LocalAPI] call-next: central claim unavailable (' + (central.error || central.errorKind) + ') — using local outbox path')
      }

      // P2-10 — shared loader: binding filter + priority ordering, mirroring
      // the cloud claim (the central-first path above stays authoritative; the
      // local outbox path below uses the SAME selection when offline).
      // 0.6.110 — SERIALIZATION FIX: the whole offline claim (candidate READ +
      // pick + OCC flip) now runs under the branch queue write lock — the
      // same FIFO mutex /api/queue/call-next (kiosk-era) and /api/queue/call/:id
      // use. The candidate read used to happen OUTSIDE both the lock and the
      // outbox transaction, so two desks calling next simultaneously could
      // both select the same head-of-line ticket from the same pre-read
      // snapshot; OCC still prevented a double-CALL, but the serialization
      // discipline documented for this branch (0.6.97) was not actually
      // enforced on this route. Read and claim now share one lock section.
      const claimOutcome = await withQueueWriteLock(async () => {
        const loaded = await loadLocalCallCandidates(agencyId, serviceId, effectiveCounterId)
        const candidates = loaded.candidates
        const where = loaded.where

        const now = new Date()

        const next = pickNextLocalCustomer(candidates, now)

        if (!next) {
          const anyWaiting = await db.reservation.findFirst({ where, orderBy: { queueNumber: 'asc' } })
          if (!anyWaiting) return { kind: 'empty' }
          return { kind: 'future-only' }
        }

        // ── Call the customer + OUTBOX (field report: "the turn notification
        // never reaches the customer when the agency uses the desktop app").
        // This alias route updated the LOCAL row only — no outbox entry — so
        // the CALLED status never reached the cloud: sync-side-effects never
        // fired, the customer's phone never rang and the webapp queue never
        // moved. Route the flip through withOutboxTransaction + deterministic
        // outcomes exactly like PATCH /api/agency/queue/:id does.
        const calledData = {
          status: 'CALLED',
          calledAt: now,
          // calledBy: removed — not a Reservation schema field
        }
        if (effectiveCounterId) calledData.counterId = effectiveCounterId

        // UNIFIED QUEUE (offline path): OCC-guarded claim with a next-candidate
        // loop. The conditional updateMany (WHERE status='WAITING') makes a
        // double-claim impossible even when the sync pull flips a candidate
        // between our read and our write — the loser silently moves to the
        // NEXT candidate instead of double-calling the same ticket.
        const claimResult = await withOutboxTransaction(async (tx) => {
          let claimedRow = null
          for (const cand of candidates) {
            if (!isCallableNowLocal(cand, now)) continue
            const occ = await tx.reservation.updateMany({
              where: { id: cand.id, status: 'WAITING' },
              data: calledData,
            })
            if (occ.count === 0) continue // lost THIS ticket to a concurrent claimant
            // Part Q: outcome row atomic with the state flip.
            await logDeterministicOutcome('Reservation', cand.id, 'update', { ...cand, ...calledData }, null, { tx })
            claimedRow = { ...cand, ...calledData }
            break
          }
          if (!claimedRow) return { claimed: null }

          // Update current serving number in queue settings (synced table —
          // keeps kiosks / other devices on the same "now serving" number).
          const qs = await tx.queueSettings.findFirst({ where: { agencyId } })
          if (qs) {
            const qsData = { currentServingNumber: claimedRow.queueNumber }
            await tx.queueSettings.update({ where: { id: qs.id }, data: qsData })
            await logDeterministicOutcome('QueueSettings', qs.id, 'update', { ...qs, ...qsData }, null, { tx })
          }

          return { claimed: claimedRow }
        })

        if (!claimResult.claimed) return { kind: 'conflict' }
        return { kind: 'claimed', updated: claimResult.claimed }
      })

      if (claimOutcome.kind === 'empty') {
        return c.json({ success: false, error: 'No customers in queue' }, 404)
      }
      if (claimOutcome.kind === 'future-only') {
        return c.json({
          success: false,
          error: 'All waiting reservations have preferred times in the future. No one to call yet.',
          hasPreferredTimeOnly: true,
        })
      }
      if (claimOutcome.kind === 'conflict') {
        // Every candidate was claimed concurrently between the read and the
        // write — the client retry re-evaluates the whole queue.
        return c.json({ success: false, error: 'Concurrent call detected. Please try again.', shouldRetry: true }, 409)
      }

      const updated = claimOutcome.updated

      emitEvent('queue:called', { agencyId, reservation: updated })
      // 0.6.89 — QUEUE event: the unified call-next LOCAL fallback (offline)
      // — when the central claim succeeded the route returned early and the
      // cloud side already logged it, so only the outbox path lands here.
      require('./lib/queue-event').queueEvent(
        'ticket_claimed',
        'LAN call-next (offline fallback): ' + (updated.displayNumber || '?') + ' → CALLED',
        {
          agencyId,
          ticketId: updated.id,
          ticketNumber: updated.displayNumber,
          serviceId: updated.serviceId,
          counterId: updated.counterId || effectiveCounterId || undefined,
          status: 'CALLED',
          waitMs: updated.joinedAt ? Date.now() - new Date(updated.joinedAt).getTime() : undefined,
          lanFallback: true,
        },
      )

      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/queue/call-next error:', error)
      return c.json({ success: false, error: 'Failed to call next customer' }, 500)
    }
  })

  // POST /api/agency/queue/walk-in-token — mint an import token for an
  // EXISTING walk-in reservation (0.6.108 cloud parity rewrite).
  //
  // The old local route CREATED A NEW walk-in reservation on every call —
  // a guaranteed duplicate ticket whenever the full-screen token fallback
  // fired — and returned `{ data: { tokenCode } }` while the full-screen
  // reads `tokenData.token`, so the fallback never produced a usable token
  // in LAN mode. The cloud route (apps/api agency.ts POST /queue/walk-in-token)
  // takes { reservationId }, mints a cloud-verifiable HMAC token for THAT
  // reservation and returns `{ success, token }` — this local route now does
  // exactly the same (same secret, same format → the printed QR imports
  // against either backend).
  app.post('/api/agency/queue/walk-in-token', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      const body = await c.req.json().catch(() => ({}))
      const { reservationId } = body
      if (!reservationId) return c.json({ success: false, error: 'reservationId required' }, 400)

      const reservation = await db.reservation.findUnique({ where: { id: reservationId } })
      if (!reservation) return c.json({ success: false, error: 'Reservation not found' }, 404)
      if (reservation.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Reservation belongs to another agency' }, 403)
      }
      if (!reservation.isWalkIn) {
        return c.json({ success: false, error: 'This endpoint is only for walk-in reservations' }, 400)
      }

      // Mint the HMAC import token (identical format + secret to the cloud
      // route and the local kiosk join-queue) and persist it.
      const exp = Math.floor(Date.now() / 1000) + 30 * 60
      const payload = JSON.stringify({
        reservationId: reservation.id,
        agencyId,
        customerId: reservation.walkInCustomerName || '',
        exp,
      })
      const secret = effectiveJwtSecret()
      const sig = createHmac('sha256', secret).update(payload).digest('hex')
      const token = Buffer.from(payload).toString('base64url') + '.' + sig
      await db.reservation.update({ where: { id: reservation.id }, data: { importToken: token } })

      // 0.6.89 — QUEUE event: LAN walk-in import-token issuance.
      try {
        require('./lib/queue-event').queueEvent(
          'ticket_created_walkin',
          'Walk-in import token issued for ' + (reservation.displayNumber || '?') + ' (QR claim path, LAN)',
          {
            agencyId,
            ticketId: reservation.id,
            ticketNumber: reservation.displayNumber,
            serviceId: reservation.serviceId,
            source: 'walkin',
            status: reservation.status,
            data: { tokenIssued: true },
          },
        )
      } catch { /* logging must never break the token issuance */ }

      return c.json({ success: true, token })
    } catch (error) {
      console.error('[LocalAPI] walk-in-token error:', error)
      return c.json({ success: false, error: 'Failed to create walk-in import token' }, 500)
    }
  })

  // PATCH /api/agency/services/:id — update service
  app.patch('/api/agency/services/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      // Task 37-d: service management needs canManageServices (owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageServices')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      const id = c.req.param('id')
      const body = await c.req.json()
      const existing = await db.service.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) return c.json({ success: false, error: 'Service not found' }, 404)
      // Task 37-a: nameAr/nameFr are real Service columns (schema.prisma) the
      // UI sends — the old whitelist silently dropped translations on edits.
      // 0.6.20 parity audit — price/durationMinutes/priority joined them.
      const allowedFields = ['name', 'nameAr', 'nameFr', 'prefix', 'description', 'isActive', 'price', 'durationMinutes', 'priority'] // estimatedDuration removed — not a Service schema field
      const updateData = {}
      for (const field of allowedFields) {
        if (body[field] !== undefined) updateData[field] = field === 'price' || field === 'durationMinutes' || field === 'priority'
          ? (body[field] === null ? null : Number(body[field]))
          : body[field]
      }
      if (Object.keys(updateData).length === 0) return c.json({ success: false, error: 'No valid fields' }, 400)
      // Task 37-a: wrap in the same outbox transaction as branch create/update
      // so offline service edits replay to the cloud (deterministic record update).
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.service.update({ where: { id }, data: updateData })
        await logDeterministicOutcome('Service', id, 'update', row, null, { tx })
        return row
      })
      emitEvent('service:updated', { agencyId, serviceId: id, ...updateData })
      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] PATCH service error:', error)
      return c.json({ success: false, error: 'Failed to update service' }, 500)
    }
  })

  // DELETE /api/agency/services/:id — soft-delete service
  app.delete('/api/agency/services/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      // Task 37-d: service management needs canManageServices (owners bypass).
      const permGate = await checkAgencyPermission(undefined, 'canManageServices')
      if (!permGate.ok) return c.json(permGate.body, permGate.status)
      const id = c.req.param('id')
      const existing = await db.service.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) return c.json({ success: false, error: 'Service not found' }, 404)
      // Task 37-a: outbox-wrapped like the sibling branch delete so offline
      // service deletions replay to the cloud (deterministic record delete).
      await withOutboxTransaction(async (tx) => {
        await tx.service.update({ where: { id }, data: { isActive: false } })
        await logDeterministicOutcome('Service', id, 'delete', {}, null, { tx })
      })
      emitEvent('service:deleted', { agencyId, serviceId: id })
      return c.json({ success: true, data: { id, deleted: true } })
    } catch (error) {
      console.error('[LocalAPI] DELETE service error:', error)
      return c.json({ success: false, error: 'Failed to delete service' }, 500)
    }
  })

  // POST /api/agency/staff/create — cloud-forwarding proxy (Task 31-C, BUG 7).
  //
  // The previous local handler implemented an obsolete "link an existing user
  // by userId" contract and rejected the UI's body with "userId is required".
  // The UI (agency-employees.tsx) and the cloud route (agency.ts POST
  // /staff/create) both speak the "CREATE A NEW user account" contract —
  // user creation is cloud-native: the cloud verifies agency ownership,
  // hashes the password (scrypt), creates the User + AgencyStaff rows and
  // returns { staff, initialPassword } 201. Deliberately NO
  // logPendingMutation here — replaying this body would create a SECOND,
  // divergent cloud user. The new rows reach this device through the normal
  // sync pull instead (kicked below on success).
  app.post('/api/agency/staff/create', authMiddleware, async (c) => {
    try {
      let bodyBuffer = null
      try { bodyBuffer = Buffer.from(await c.req.arrayBuffer()) } catch { bodyBuffer = null }
      // Task 37-d: staff management is OWNER-only — local gate before the
      // cloud forward (the cloud enforces too; this gives a clean 403).
      let parsedCreateBody = null
      try { parsedCreateBody = bodyBuffer ? JSON.parse(bodyBuffer.toString('utf8')) : null } catch { parsedCreateBody = null }
      const createOwnerGate = await checkAgencyOwnerOnly(
        (parsedCreateBody && parsedCreateBody.agencyId) || c.req.query('agencyId') || sessionUser.agencyId,
      )
      if (!createOwnerGate.ok) return c.json(createOwnerGate.body, createOwnerGate.status)
      let res
      try {
        res = await fetch(cloudBaseUrl() + '/api/agency/staff/create', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(bodyBuffer ? { 'Content-Length': String(bodyBuffer.length) } : {}),
            // Same session token requireAuth() validated — the cloud enforces
            // agency ownership on the body's agencyId.
            ...(sessionToken ? { Authorization: `Bearer ${sessionToken}` } : {}),
          },
          body: bodyBuffer,
          signal: AbortSignal.timeout(30000),
        })
      } catch (err) {
        console.warn('[LocalAPI] Staff-create proxy: cloud unreachable:', err?.message || err)
        return c.json({
          success: false,
          error: 'Creating a staff account requires an internet connection — the cloud API is unreachable',
          code: 'CLOUD_UNREACHABLE',
        }, 503)
      }
      let data = null
      try { data = await res.json() } catch { /* non-JSON error body */ }
      if (res.ok) {
        // Kick a sync round so the new User + AgencyStaff pull down at once.
        try { if (fileSync) fileSync.schedule('staff-created') } catch { /* non-fatal */ }
        try {
          // Lazy require — sync-service lazily requires ./index (circular dep).
          const syncService = require('./sync-service')
          if (syncService && syncService.triggerSyncNow) syncService.triggerSyncNow()
        } catch { /* non-fatal */ }
      }
      // Cloud status + body pass through verbatim ({ staff, initialPassword } 201).
      return c.json(data || { success: res.ok }, res.status)
    } catch (error) {
      console.error('[LocalAPI] Staff-create proxy error:', error)
      return c.json({ success: false, error: 'Failed to create staff' }, 500)
    }
  })

  // PUT/PATCH /api/agency/staff/:id — update staff
  for (const method of ['put', 'patch']) {
    app[method]('/api/agency/staff/:id', authMiddleware, async (c) => {
      try {
        const agencyId = sessionUser.agencyId
        if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
        const id = c.req.param('id')
        const body = await c.req.json()
        const existing = await db.agencyStaff.findUnique({ where: { id } })
        if (!existing || existing.agencyId !== agencyId) return c.json({ success: false, error: 'Staff not found' }, 404)
        const allowedFields = ['role', 'permissions', 'isActive']
        const updateData = {}
        for (const field of allowedFields) {
          if (body[field] !== undefined) updateData[field] = body[field]
        }
        const updated = await db.agencyStaff.update({ where: { id }, data: updateData })
        emitEvent('staff:updated', { agencyId, staffId: id, ...updateData })
        return c.json({ success: true, data: updated })
      } catch (error) {
        console.error('[LocalAPI] Update staff error:', error)
        return c.json({ success: false, error: 'Failed to update staff' }, 500)
      }
    })
  }

  // DELETE /api/agency/staff/:id — remove staff
  app.delete('/api/agency/staff/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      // Task 37-d: staff management is OWNER-only.
      const ownerGate = await checkAgencyOwnerOnly(c.req.query('agencyId') || agencyId)
      if (!ownerGate.ok) return c.json(ownerGate.body, ownerGate.status)
      const id = c.req.param('id')
      const existing = await db.agencyStaff.findUnique({ where: { id } })
      if (!existing || existing.agencyId !== agencyId) return c.json({ success: false, error: 'Staff not found' }, 404)
      await db.agencyStaff.delete({ where: { id } })
      emitEvent('staff:deleted', { agencyId, staffId: id })
      return c.json({ success: true, data: { id, deleted: true } })
    } catch (error) {
      console.error('[LocalAPI] DELETE staff error:', error)
      return c.json({ success: false, error: 'Failed to delete staff' }, 500)
    }
  })

  // GET /api/agency/qr-code — QR code info (cloud-contract compatible)
  // Mirrors apps/api/src/routes/agency.ts GET /qr-code: with ?code= (or the
  // session agency's customCode) it returns a real SVG QR encoding the
  // public queue URL — fully offline. ?format=json returns the structured
  // info the local UI previously expected.
  app.get('/api/agency/qr-code', authMiddleware, async (c) => {
    try {
      const agencyId = await resolveSessionAgencyId(c.req.query('agencyId'))
      if (!agencyId) return c.json({ success: false, error: 'No agency associated with this account' }, 403)
      const agency = await db.agency.findUnique({ where: { id: agencyId } })
      if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)

      const code = c.req.query('code') || agency.customCode
      if (!code) return c.json({ success: false, error: 'Agency has no custom code' }, 400)

      // Same payload the cloud encodes: <app-url>/?code=<customCode>
      const appUrl = process.env.NEXT_PUBLIC_APP_URL || process.env.BLASTI_PUBLIC_BASE_URL || 'http://localhost:3000'
      const qrData = `${appUrl}/?code=${encodeURIComponent(code)}`

      if (c.req.query('format') === 'json') {
        return c.json({
          success: true,
          data: {
            qrCodeUrl: null,
            qrData,
            displayUrl: qrData,
            agencyName: agency.name,
            agencyCode: code,
            message: 'Use qrData with a client-side QR generator (works offline)',
          },
        })
      }

      // Default: SVG — identical content-type contract to the cloud route.
      let QRCode = null
      try { QRCode = require('qrcode') } catch { /* not bundled — optional */ }
      if (QRCode && typeof QRCode.toString === 'function') {
        const svg = await QRCode.toString(qrData, { type: 'svg', margin: 1, width: 240 })
        return c.body(svg, 200, { 'Content-Type': 'image/svg+xml' })
      }

      // qrcode module unavailable in this build → JSON describing the data
      // so the renderer can generate the QR client-side (qrcode npm package
      // is bundled with the web UI).
      return c.json({
        success: true,
        qrData,
        agencyName: agency.name,
        agencyCode: code,
        message: 'QR generation module unavailable — render client-side from qrData',
      })
    } catch (error) {
      console.error('[LocalAPI] QR code error:', error)
      return c.json({ success: false, error: 'Failed to generate QR' }, 500)
    }
  })

  // GET /api/reviews — list reviews (matches cloud API response format)
  app.get('/api/reviews', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      const limit = parseInt(c.req.query('limit') || '100', 10)

      const reviews = await db.review.findMany({
        where: { agencyId },
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          user: { select: { id: true, fullName: true, avatarUrl: true } },
        },
      })

      const totalReviews = await db.review.count({ where: { agencyId } })
      const agg = await db.review.aggregate({
        where: { agencyId },
        _avg: { rating: true },
      })
      const averageRating = agg._avg.rating ? Math.round(agg._avg.rating * 10) / 10 : 0

      return c.json({
        reviews: reviews.map((r) => ({
          id: r.id,
          rating: r.rating,
          comment: r.comment,
          replyText: r.replyText,
          repliedAt: r.repliedAt?.toISOString() ?? null,
          createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : String(r.createdAt),
          userId: r.userId,
          agencyId: r.agencyId,
          user: r.user ? { id: r.user.id, fullName: r.user.fullName, avatarUrl: r.user.avatarUrl } : { id: '', fullName: 'Unknown' },
        })),
        averageRating,
        totalCount: totalReviews,
      })
    } catch (error) {
      console.error('[LocalAPI] List reviews error:', error)
      return c.json({ reviews: [], averageRating: 0, totalCount: 0 })
    }
  })

  // POST /api/reviews/:id/reply — reply to a review
  app.post('/api/reviews/:id/reply', authMiddleware, async (c) => {
    try {
      const reviewId = c.req.param('id')
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency' }, 403)
      const body = await c.req.json()
      const { text } = body
      if (!text?.trim()) return c.json({ success: false, error: 'Reply text is required' }, 400)

      const review = await db.review.findUnique({ where: { id: reviewId } })
      if (!review || review.agencyId !== agencyId) {
        return c.json({ success: false, error: 'Review not found' }, 404)
      }

      // Part Q: business write + outbox row commit atomically.
      const updated = await withOutboxTransaction(async (tx) => {
        const row = await tx.review.update({
          where: { id: reviewId },
          data: { replyText: text.trim(), repliedAt: new Date() },
        })
        await logDeterministicOutcome('Review', reviewId, 'update', { replyText: text.trim() }, null, { tx })
        return row
      })
      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] Reply to review error:', error)
      return c.json({ success: false, error: 'Failed to reply' }, 500)
    }
  })

  // POST /api/reviews — create review
  app.post('/api/reviews', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      const body = await c.req.json()
      const { rating, comment } = body
      if (!rating || rating < 1 || rating > 5) return c.json({ success: false, error: 'Rating must be 1-5' }, 400)
      const review = await db.review.create({
        data: {
          agencyId,
          userId: sessionUser.id,
          rating,
          comment: comment || null,
        },
      })
      emitEvent('review:created', { agencyId, review })
      return c.json({ success: true, data: review }, 201)
    } catch (error) {
      console.error('[LocalAPI] Create review error:', error)
      return c.json({ success: false, error: 'Failed to create review' }, 500)
    }
  })

  // GET /api/agency/export-csv — export reservations as CSV
  app.get('/api/agency/export-csv', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      const dateFrom = c.req.query('dateFrom')
      const dateTo = c.req.query('dateTo')
      const where = { agencyId }
      if (dateFrom || dateTo) {
        where.joinedAt = {}
        if (dateFrom) where.joinedAt.gte = new Date(dateFrom).getTime()
        if (dateTo) where.joinedAt.lte = new Date(dateTo).getTime()
      }
      const reservations = await db.reservation.findMany({
        where,
        orderBy: { joinedAt: 'desc' },
        take: 5000,
      })
      // Build CSV
      const header = 'ID,Ticket,Display Number,Status,Service,Customer,Created At,Completed At\n'
      const rows = reservations.map(r => {
        const svc = r.serviceId || ''
        const name = r.walkInCustomerName || ''
        const created = r.joinedAt ? new Date(r.joinedAt).toISOString() : ''
        const completed = r.completedAt ? new Date(r.completedAt).toISOString() : ''
        return `${r.id},${r.displayNumber},${r.status},${svc},${name},${created},${completed}`
      })
      const csv = header + rows.join('\n')
      return c.text(csv, 200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename=export.csv',
      })
    } catch (error) {
      console.error('[LocalAPI] Export CSV error:', error)
      return c.json({ success: false, error: 'Failed to export CSV' }, 500)
    }
  })

  // POST /api/agency/queue/call/:id — call specific reservation
  app.post('/api/agency/queue/call/:id', authMiddleware, async (c) => {
    try {
      const agencyId = sessionUser.agencyId
      if (!agencyId) return c.json({ success: false, error: 'No agency associated' }, 403)
      const id = c.req.param('id')
      const body = await c.req.json().catch(() => ({}))
      const { counterId } = body
      // Task 37-d + r23: queue actions need canManageQueue AND a CONTROLLED
      // counter — EVERY account, the owner included.
      const queueGate = await checkAgencyPermission(undefined, 'canManageQueue')
      if (!queueGate.ok) return c.json(queueGate.body, queueGate.status)
      const occupancyGate = await checkCounterOccupancy(queueGate.ctx, counterId)
      if (!occupancyGate.ok) return c.json(occupancyGate.body, 403)
      const effectiveCounterId = counterId || occupancyGate.counter?.id || null
      // 0.8.10 FIX (P0 concurrency / double-call / cross-counter theft):
      // Wrap direct call inside withQueueWriteLock + withOutboxTransaction +
      // ownership check + optimistic concurrency guard (status WAITING -> CALLED).
      const now = new Date()
      const callOutcome = await withQueueWriteLock(async () => withOutboxTransaction(async (tx) => {
        const existing = await tx.reservation.findUnique({ where: { id } })
        if (!existing || existing.agencyId !== agencyId) {
          return { ok: false, status: 404, error: 'Reservation not found' }
        }
        if (!['WAITING', 'CALLED'].includes(existing.status)) {
          return { ok: false, status: 400, error: 'Cannot call reservation with status: ' + existing.status }
        }
        if (existing.status === 'CALLED' && existing.counterId && effectiveCounterId && existing.counterId !== effectiveCounterId) {
          return { ok: false, status: 409, code: 'TICKET_OWNED_ELSEWHERE', error: 'Ticket is already called by another counter' }
        }
        if (existing.status === 'WAITING') {
          const occ = await tx.reservation.updateMany({
            where: { id, status: 'WAITING' },
            data: { status: 'CALLED', calledAt: now, counterId: effectiveCounterId || null },
          })
          if (occ.count === 0) {
            return { ok: false, status: 409, code: 'CONFLICT', error: 'Ticket was already claimed by another counter' }
          }
        } else {
          await tx.reservation.update({
            where: { id },
            data: { calledAt: now, counterId: effectiveCounterId || null },
          })
        }
        if (effectiveCounterId) {
          await tx.counter.updateMany({
            where: { id: effectiveCounterId, agencyId },
            data: { currentReservationId: id },
          }).catch(() => {})
        }
        const updated = await tx.reservation.findUnique({ where: { id } })
        return { ok: true, existing, updated }
      }))
      if (!callOutcome.ok) {
        return c.json({ success: false, error: callOutcome.error, ...(callOutcome.code ? { code: callOutcome.code } : {}) }, callOutcome.status)
      }
      const { existing, updated } = callOutcome
      emitEvent('queue:called', { agencyId, reservation: updated })
      // 0.6.89 — QUEUE event: legacy alias route (plain local update).
      require('./lib/queue-event').queueEvent(
        'ticket_claimed',
        'LAN call (legacy alias): ' + (updated.displayNumber || '?') + ' → CALLED',
        {
          agencyId,
          ticketId: id,
          ticketNumber: updated.displayNumber,
          serviceId: updated.serviceId,
          counterId: updated.counterId || effectiveCounterId || undefined,
          status: 'CALLED',
          waitMs: existing && existing.joinedAt ? Date.now() - new Date(existing.joinedAt).getTime() : undefined,
        },
      )
      return c.json({ success: true, data: updated })
    } catch (error) {
      console.error('[LocalAPI] /api/agency/queue/call/:id error:', error)
      return c.json({ success: false, error: 'Failed to call reservation' }, 500)
    }
  })

  // GET /api/probe — health check used by frontend
  app.get('/api/probe', (c) => {
    return c.json({ success: true, mode: 'local', timestamp: Date.now() })
  })

  // ═══════════════════════════════════════════════════════════════════════
  // 16. OFFLINE MUTATION QUEUE (write-ahead log)
  // ═══════════════════════════════════════════════════════════════════════

  // GET /api/pending-mutations — get pending mutations (for sync service)
  app.get('/api/pending-mutations', authMiddleware, async (c) => {
    const mutations = await getPendingMutations()
    return c.json({ success: true, data: mutations, total: mutations.length })
  })

  // GET /api/pending-mutations/count — quick count
  // BUGFIX: the handler MUST return the awaited response to Hono. The old
  // fire-and-forget `.then(r => c.json(...))` returned undefined from the
  // handler → Hono threw "Context is not finalized" → 500 on every call.
  app.get('/api/pending-mutations/count', async (c) => {
    if (!db) return c.json({ success: true, count: 0 })
    try {
      const r = await db.$queryRawUnsafe(
        'SELECT COUNT(*) as cnt FROM "_pending_mutations" WHERE status = \'pending\''
      )
      const raw = r && r[0] ? r[0].cnt : 0
      return c.json({ success: true, count: typeof raw === 'bigint' ? Number(raw) : (raw || 0) })
    } catch {
      return c.json({ success: true, count: 0 })
    }
  })

  // Initialize the pending mutations table on startup
  ensurePendingMutationsTable().catch(() => {})

  // ═══════════════════════════════════════════════════════════════════════
  // GLOBAL ERROR HANDLER
  // ═══════════════════════════════════════════════════════════════════════

  app.onError((err, c) => {
    console.error(`[LocalAPI Error] ${c.req.method} ${c.req.path}:`, err)
    const detail = err?.message || String(err)
    // Include error detail so the renderer can log it for debugging
    return c.json({ success: false, error: 'Internal server error', detail }, 500)
  })

  // ── Middleware: require DB ───────────────────────────────────────────
  // Prevents 500 crashes when db is null (e.g. during startup race).
  // Must be applied AFTER authMiddleware so it runs after auth.
  const requireDb = async (c, next) => {
    if (!db) {
      return c.json({ success: false, error: 'Database not initialized' }, 503)
    }
    await next()
  }

  // Route count at registration-complete time (used by the 404 handler and
  // the startup registry summary to prove which build is actually running).
  let registeredRouteCount = -1
  try { registeredRouteCount = (app.routes || []).length } catch { /* older hono — unknown */ }

  // ═══ Device-facing board endpoints (public/* + device/*) ════════════
  // TV boards / kiosks authenticate with a deviceToken (NOT a session).
  // Registered BEFORE the static-UI catch-all so /api/* keeps priority.
  // Task 2-b ORDER MATTERS: these static /device/* routes MUST register
  // BEFORE the agency-devices management module below — the manager route
  // POST /:id/pair is dynamic and, when registered first, SHADOWS the kiosk
  // POST /device/pair (Hono resolves matching by registration order; the
  // cloud file has the same ordering — static /device/pair at 1206 before
  // /:id/pair at 2118).
  registerDeviceBoardRoutes(app, {
    authMiddleware,
    getDb: () => db,
    broadcast: (type, payload) => {
      try { emitEvent(type, payload) } catch { /* non-fatal */ }
      try { localRealtime.broadcastLocalRealtime(type, payload) } catch { /* non-fatal */ }
    },
    diagLog,
    // 0.6.104 — branch queue write lock for the kiosk join-queue (same
    // serialization the staff walk-in route uses — ticket number collision fix).
    withQueueWriteLock,
    // 0.6.100 — the local session token, so the host print service can accept
    // the master's own UI as a caller.
    sessionToken,
    // 0.6.100 — incoming pairing offer for a DESKTOP target: this PC's
    // operator must ACCEPT (native dialog) before the pairing completes.
    // 0.6.110 — MANAGER-BOUND RECONCILE (the "pair accepted but the PC never
    // appears in the paired list" root-cause fix): the accept used to update
    // ONLY this machine's own row — the manager's orphan row stayed
    // agencyId=null/PAIRING forever, so the pair was invisible in the device
    // manager on the manager side, aged out of the unpaired strip after 90s,
    // and a re-pair got 409 "already paired". After the local accept we now
    // call the MANAGER back over the LAN (offer carries managerIp/managerPort
    // + the manager-minted deviceToken) on /device/accept-pairing, which
    // binds the manager's orphan row — the pair is then SAVED on BOTH ends,
    // fully offline (device-to-device HTTP, no cloud hop).
    onPairingOffer: (offer) => {
      // Manager callback helper — best-effort with retries; never blocks the
      // dialog flow. Auth: the manager-minted token (Bearer) so the manager
      // resolves its own orphan row by token.
      const notifyManager = async (verb) => {
        const managerIp = offer.managerIp
        const managerPort = offer.managerPort || 3080
        const managerToken = offer.deviceToken
        if (!managerIp || !managerToken) return { ok: false, reason: 'no-manager-address' }
        const url = `http://${managerIp}:${managerPort}/api/agency-devices/device/${verb === 'accept' ? 'accept-pairing' : 'reject-pairing'}`
        const body = verb === 'accept'
          ? {
              commandId: offer.managerCommandId || undefined,
              agencyId: offer.agencyId || undefined,
              branchId: offer.branchId || null,
              fingerprint: offer.fingerprint || undefined,
            }
          : { commandId: offer.managerCommandId || undefined }
        for (let attempt = 1; attempt <= 3; attempt++) {
          const ctl = new AbortController()
          const timer = setTimeout(() => ctl.abort(), 2500)
          try {
            const res = await fetch(url, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + managerToken },
              body: JSON.stringify(body),
              signal: ctl.signal,
            })
            clearTimeout(timer)
            if (res.ok) return { ok: true }
            // 4xx the manager understood (already settled, auth mismatch) —
            // retrying will not change the answer.
            if (res.status >= 400 && res.status < 500) return { ok: false, reason: 'http-' + res.status }
          } catch { /* retry */ } finally { clearTimeout(timer) }
          await new Promise((r) => setTimeout(r, 500 * attempt))
        }
        return { ok: false, reason: 'manager-unreachable' }
      }
      try {
        const { dialog, BrowserWindow } = require('electron')
        const win = BrowserWindow.getFocusedWindow() || null
        const opts = {
          type: 'question',
          buttons: ['Accept', 'Reject'],
          defaultId: 0,
          cancelId: 1,
          title: 'BLASTI — Pairing request',
          message: `Allow "${offer.deviceName || 'this device'}" to pair?`,
          detail: `${offer.agencyName || 'An agency'}${offer.sentByName ? ` (sent by ${offer.sentByName})` : ''} wants to pair THIS PC with the branch devices. Accept to grant it access and authority.`,
          noLink: true,
        }
        const run = win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts)
        Promise.resolve(run).then(async ({ response }) => {
          const db2 = db
          if (!db2) return
          const now = new Date()
          if (response === 0) {
            try {
              await db2.agencyDevice.update({
                where: { id: offer.deviceId },
                data: {
                  agencyId: offer.agencyId || null,
                  branchId: offer.branchId || null,
                  status: 'ONLINE',
                  statusChangedAt: now,
                  connectedAt: now,
                  lastHeartbeatAt: now,
                },
              })
              if (offer.commandId) {
                await db2.deviceCommand.updateMany({
                  where: { id: offer.commandId, deviceId: offer.deviceId, type: 'PAIRING_REQUEST' },
                  data: { status: 'COMPLETED', completedAt: now },
                }).catch(() => {})
              }
              try {
                emitEvent('agency-device:connected', { agencyId: offer.agencyId, deviceId: offer.deviceId, deviceName: offer.deviceName })
                localRealtime.broadcastLocalRealtime('agency-device:connected', { agencyId: offer.agencyId, deviceId: offer.deviceId, deviceName: offer.deviceName })
              } catch { /* non-fatal */ }
              // 0.6.110 — BIND THE MANAGER'S ROW TOO (device-to-device, LAN).
              const managerAck = await notifyManager('accept').catch(() => ({ ok: false, reason: 'error' }))
              try {
                require('./lib/device-event').deviceEvent('pairing_accepted', `Desktop shell accepted pairing from ${offer.agencyName || 'manager'} (native dialog)${managerAck.ok ? ' — manager row bound' : ' — manager ack failed: ' + (managerAck.reason || '?')}`, { deviceId: offer.deviceId, deviceName: offer.deviceName, status: 'ONLINE', managerAck: managerAck.ok })
              } catch { /* log only */ }
            } catch (acceptErr) {
              console.warn('[LocalAPI] pairing dialog accept failed:', acceptErr && acceptErr.message)
            }
          } else {
            try {
              if (offer.commandId) {
                await db2.deviceCommand.updateMany({
                  where: { id: offer.commandId, deviceId: offer.deviceId, type: 'PAIRING_REQUEST', status: 'PENDING' },
                  data: { status: 'FAILED', error: 'Rejected by PC operator (native dialog)' },
                }).catch(() => {})
              }
              // 0.6.110 — tell the manager so its PAIRING_REQUEST command does
              // not stay PENDING forever.
              await notifyManager('reject').catch(() => ({ ok: false }))
              try { require('./lib/device-event').deviceEvent('pairing_rejected', `Desktop shell rejected pairing from ${offer.agencyName || 'manager'} (native dialog)`, { deviceId: offer.deviceId, deviceName: offer.deviceName }) } catch { /* log only */ }
            } catch { /* non-fatal */ }
          }
        }).catch(() => { /* dialog failed — device-status poll remains */ })
      } catch { /* Electron unavailable — non-fatal */ }
    },
    // Kiosk join-queue → local walk-in Reservation must reach the cloud via
    // the canonical outbox (same transactional pattern as /queue/walk-in).
    withOutboxTransaction,
    logDeterministicOutcome,
    checkQueueIssuanceGates,
  })

  // ═══ Agency devices + embedded discovery (Task A 2-c) ═══════════════════
  // Device management + multi-protocol LAN discovery + cast for the local
  // UI — registered BEFORE the static-UI catch-all below. Every route uses
  // the session-scoped authMiddleware; agencyId always comes from the
  // session (never from client query params).
  registerAgencyDeviceRoutes(app, {
    authMiddleware,
    requireAgencyId,
    getDb: () => db,
    broadcast: (type, payload) => {
      try { emitEvent(type, payload) } catch { /* non-fatal */ }
      try { localRealtime.broadcastLocalRealtime(type, payload) } catch { /* non-fatal */ }
    },
    diagLog,
    // 0.6.95 — split-brain fix: the local /unpaired strip also merges the
    // CLOUD's unpaired orphan kiosks (a kiosk that could not find this
    // desktop on the LAN registers against the cloud instead — without the
    // merge it was invisible to the desktop manager and pairing never
    // completed). cloudFetch reuses the shared retry proxy; sessionToken is
    // the local session used to authenticate the cloud call.
    cloudFetch: (path, init, opts) => cloudFetchWithRetry(path, init, opts),
    getSessionToken: () => sessionToken,
    // 0.6.106 — DEVICE-TO-DEVICE pairing delivery: the pairing routes embed
    // this desktop's LAN address + local API port in every offer so the
    // discovered device can accept DIRECTLY over the LAN (no cloud hop).
    getLanIp: () => (LAN_ENABLED ? bestLanIp() : null),
    // 0.6.124 — was `() => port` (ReferenceError at module scope — see the
    // localApiHttpPort declaration). Every pairing offer now carries the
    // real listening port again.
    getHttpPort: () => localApiHttpPort,
    // 0.6.104 — kiosk public routes (local-first): the module's new
    // /public/join-queue issues tickets with the SAME queue-issuance plumbing
    // the staff walk-in route above uses — branch queue write lock, outbox
    // transaction, deterministic outcome logging and the open/paused/full
    // gates — so a kiosk walk-in can never duplicate a ticket number against
    // a concurrent staff walk-in and always reaches the cloud via the outbox.
    withQueueWriteLock,
    withOutboxTransaction,
    logDeterministicOutcome,
    checkQueueIssuanceGates,
  })

  // 0.7.17 — INTERNAL AGENCY CHAT (local engine): same REST contract as the
  // cloud /api/chat — conversations, messages, attachments (LAN caps), E2EE
  // key passthrough, presence. Registered BEFORE the static-UI catch-all so
  // /api/chat/* always wins over the SPA file server.
  try {
    require('./lib/chat')(app, {
      authMiddleware,
      requireAgencyId,
      getDb: () => db,
      diagLog,
      fileStore,
      getSessionUser: () => sessionUser,
      emitLocalEvent: (event, payload) => {
        try { emitEvent(event, payload) } catch { /* non-fatal */ }
      },
      broadcast: (type, payload) => {
        try { emitEvent(type, payload) } catch { /* non-fatal */ }
        try { localRealtime.broadcastLocalRealtime(type, payload) } catch { /* non-fatal */ }
      },
    })
  } catch (chatErr) {
    diagLog('[CHAT] local chat routes FAILED to register: ' + (chatErr && chatErr.message))
    console.error('[LocalAPI] chat routes registration failed:', chatErr)
  }

  // ═══ Static UI server (Task 58) ═════════════════════════════════════════
  // Serves the bundled Next.js static export (../out) so the packaged desktop
  // window can load http://127.0.0.1:3080/ with WORKING absolute /_next/*
  // asset paths (file:// loading resolves those against the filesystem root
  // and yields a blank shell; a localhost:3000 dev server doesn't exist on
  // user machines). Registered LAST — every /api/* route above keeps
  // priority, unknown /api/* GETs fall through to a proper 404, and this
  // route is unauthenticated by design (it only exposes public static files,
  // mirroring any ordinary web server; the API itself stays token-gated).
  {
    const pathMod = require('path')
    const fsMod = require('fs')
    const STATIC_UI_ROOT = pathMod.resolve(__dirname, '..', 'out')
    // 0.6.127 — LRU for immutable /_next/static chunks (content-hashed →
    // never change). Caps at 24 entries × ≤2MB each.
    const STATIC_UI_CACHE_MAX = 256
    const staticUiCache = new Map()
    const STATIC_MIME = {
      html: 'text/html; charset=utf-8',
      js: 'text/javascript; charset=utf-8',
      mjs: 'text/javascript; charset=utf-8',
      css: 'text/css; charset=utf-8',
      json: 'application/json; charset=utf-8',
      txt: 'text/plain; charset=utf-8',
      svg: 'image/svg+xml',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      avif: 'image/avif',
      ico: 'image/x-icon',
      woff: 'font/woff',
      woff2: 'font/woff2',
      ttf: 'font/ttf',
      otf: 'font/otf',
      eot: 'application/vnd.ms-fontobject',
      map: 'application/json',
      wasm: 'application/wasm',
      mp3: 'audio/mpeg',
      wav: 'audio/wav',
      mp4: 'video/mp4',
      webm: 'video/webm',
      xml: 'application/xml',
      csv: 'text/csv',
      webmanifest: 'application/manifest+json',
    }
    // Resolve a URL pathname to a file under STATIC_UI_ROOT. Tries, in order:
    // the exact path, <path>/index.html (directory-style export) and
    // <path>.html (page-style export). Path traversal is rejected.
    const resolveStaticUiFile = (rawPathname) => {
      let pathname
      try { pathname = decodeURIComponent(new URL(rawPathname, 'http://x').pathname) } catch { return null }
      pathname = pathname.split('?')[0].split('#')[0]
      if (pathname.includes('\0')) return null
      const rel = pathname.replace(/^\/+/, '')
      if (staticPathCache.has(rel)) return staticPathCache.get(rel)
      const candidates = rel === ''
        ? ['index.html']
        : [rel, rel.replace(/\/$/, '') + '/index.html', rel.replace(/\/$/, '') + '.html']
      for (const candidate of candidates) {
        if (!candidate || candidate.endsWith('/') || candidate.endsWith('\\')) continue
        const abs = pathMod.resolve(STATIC_UI_ROOT, candidate)
        if (abs !== STATIC_UI_ROOT && !abs.startsWith(STATIC_UI_ROOT + pathMod.sep)) continue
        try {
          if (fsMod.statSync(abs).isFile()) {
            if (staticPathCache.size < 512) staticPathCache.set(rel, abs)
            return abs
          }
        } catch { /* try the next candidate */ }
      }
      return null
    }
    const staticPathCache = new Map()
    app.get('*', async (c) => {
      const file = resolveStaticUiFile(c.req.url)
      if (!file) {
        return c.json({ success: false, error: 'Not found', path: c.req.path }, 404)
      }
      const ext = pathMod.extname(file).slice(1).toLowerCase()
      const mime = STATIC_MIME[ext] || 'application/octet-stream'
      const isHtml = mime.startsWith('text/html')
      const isImmutableStatic = file.includes(pathMod.join('_next', 'static'))
      const cacheControl = isHtml
        ? 'no-cache'
        : isImmutableStatic
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=300'
      // 0.6.127 perf — this handler serves EVERY lazy view chunk / HTML /
      // RSC payload the SPA fetches during page navigation, and it used to
      // do a SYNCHRONOUS fs.readFileSync inside the Electron main process —
      // blocking the very thread the renderer needs for IPC at exactly the
      // moment of a navigation (multiplied by the handful of chunk requests
      // a view switch fires). Async read + a small LRU for immutable
      // content-hashed chunks keeps navigations smooth.
      const cached = staticUiCache.get(file)
      if (cached) {
        staticUiCache.delete(file)
        staticUiCache.set(file, cached)
        return c.body(cached, 200, { 'Content-Type': mime, 'Cache-Control': cacheControl })
      }
      try {
        const buf = await fsMod.promises.readFile(file)
        if (isImmutableStatic && buf.length > 0 && buf.length <= 2 * 1024 * 1024) {
          staticUiCache.set(file, buf)
          while (staticUiCache.size > STATIC_UI_CACHE_MAX) {
            const oldest = staticUiCache.keys().next().value
            if (oldest === undefined) break
            staticUiCache.delete(oldest)
          }
        }
        return c.body(buf, 200, { 'Content-Type': mime, 'Cache-Control': cacheControl })
      } catch (err) {
        return c.json({ success: false, error: 'Static read failed', detail: err.message }, 500)
      }
    })
    console.log(`[LocalAPI] Static UI server active — root: ${STATIC_UI_ROOT}`)
  }

  // 404 handler — self-identifying (isolation aid): logs the unmatched
  // method+path so a stale running build is immediately visible in the
  // console (e.g. a 404 on /api/auth/import-session, which IS registered in
  // the current checkout). The response also echoes the path so callers can
  // distinguish this local 404 from any other server's.
  app.notFound((c) => {
    console.warn(`[LocalAPI] 404 — no route matched: ${c.req.method} ${c.req.path} (registered routes: ${registeredRouteCount}) — if this path should exist, the RUNNING local-api build is older than the checkout; fully restart the app`)
    return c.json({ success: false, error: 'Not found', path: c.req.path }, 404)
  })

  return app
}

// ─── Start / Stop ─────────────────────────────────────────────────────────

/**
 * Start the embedded local API server.
 * @param {string} dbPath - Path to the SQLite database file
 * @param {number} [port] - Port to listen on (default: 3080)
 * @param {object} [options] - Additional options
 * @returns {Promise<{ port: number, db: SqliteDatabase }>}
 */
async function startLocalApi(dbPath, port, options) {
  port = port || DEFAULT_PORT
  options = options || {}
  // 0.6.124 — mirror the live port for the module-scope route context
  // (see the localApiHttpPort declaration above).
  localApiHttpPort = port

  // ── Authoritative local DB startup (spec §3/§28) ────────────────────────
  // Resolves the single authoritative path, migrates a legacy database if
  // present (copy + verify), applies the controlled NON-DESTRUCTIVE schema
  // lifecycle (create / adopt / upgrade / verify — never `prisma db push`
  // with --accept-data-loss), sets pragmas, and logs the durable
  // initialization state. Safe on every startup; idempotent.
  db = localDb
  const dbReady = await ensureDatabaseReady()
  if (!dbReady.ok) {
    console.error('[LocalAPI] Local database failed startup initialization:', dbReady.error)
    // Keep serving so /api/db-status can surface the diagnostic state; the
    // readiness gate will block the dashboard (no READY DB → no dashboard).
  }
  await setupPragmas()
  console.log(`[LocalAPI] Prisma database initialized (local SQLite)`)

  // ── PRODUCTION FIX: durable session restore at boot (AUTH_TOKEN_MISMATCH) ──
  // The local API session lived in MEMORY ONLY (sessionToken/sessionUser
  // module vars), so every app update / API restart dropped it. The renderer
  // then presented its persisted token while the local API had none (or one
  // re-created from a different surface) → 401 AUTH_TOKEN_MISMATCH storms
  // from the dashboard, notifications and the sync engine right after every
  // update, and users appeared logged out (authenticated=false in the
  // diagnostic dumps). The durable remember-me file (blasti-auth.json) is
  // written by cloud-sync:set-auth — restore the session from it HERE, at
  // the earliest possible point, so the local API holds the SAME token the
  // renderer will present before the first request can arrive. The loading
  // screen's import-session (cloud validation + possible rotation adoption)
  // still runs afterwards and simply ROTATES through the grace path now.
  // Policy-preserving: no durable file (non remember-me logins) → nothing
  // is restored, exactly like today.
  try {
    if (!sessionToken) {
      let authPath = null
      try {
        const electron = require('electron')
        authPath = require('path').join(
          electron && electron.app && typeof electron.app.getPath === 'function'
            ? electron.app.getPath('userData')
            : (global.__blastiUserData || require('os').homedir() + '/.blasti'),
          'blasti-auth.json',
        )
      } catch { authPath = null }
      if (authPath && require('fs').existsSync(authPath)) {
        const parsed = JSON.parse(require('fs').readFileSync(authPath, 'utf-8'))
        if (parsed && typeof parsed.token === 'string' && parsed.token.length > 0 && parsed.user && typeof parsed.user === 'object') {
          assignSession(parsed.token, parsed.user, 'boot:durable-auth-restore')
          console.log('[LocalAPI] Session restored from durable auth file at boot (remember-me) — user:', parsed.user.username || parsed.user.id)
          diagLog('SESSION boot-restored from blasti-auth.json (user=' + (parsed.user.username || parsed.user.id) + ')')
        }
      }
    }
  } catch (restoreErr) {
    console.warn('[LocalAPI] Durable session restore skipped (non-fatal):', restoreErr && restoreErr.message)
  }

  // ── R-21F: offline LAN authority boot (election / join / write-gate) ─────
  // Runs after the DB is ready (needs _sync_meta for term + device registry
  // persistence). Loopback-only dev runs keep election idle. All failures
  // are non-fatal — offline authority must never block API startup.
  try {
    await lanAuthority.initAuthority({
      metaGet: getLocalMeta,
      metaSet: setLocalMeta,
      getSession: () => (sessionToken && sessionUser ? { token: sessionToken, previousToken: previousSessionTokenValid() ? previousSessionToken : null, user: sessionUser } : null),
      getDb: () => db,
      diag: diagLog,
      broadcast: (event, payload) => { try { emitEvent(event, payload) } catch { /* ignore */ } },
      lanEnabled: LAN_ENABLED,
      instanceId: await getDeviceId(),
      identity: {
        name: os.hostname(),
        hostname: os.hostname(),
        lanIp: LAN_ENABLED ? bestLanIp() : null,
        httpPort: port,
      },
    })
    // r21-9 — report the branch-LAN status to the cloud every ~30s (Owner
    // Device Manager "Branch Connections & Master PC") and pull the owner's
    // manual master pin back so the web pick wins the offline election.
    const { startLanStatusReporter } = require('./lib/lan-status-reporter')
    startLanStatusReporter({
      getSession: () => (sessionToken && sessionUser ? { token: sessionToken, user: sessionUser } : null),
      statusSnapshot: () => lanAuthority.statusSnapshot(),
      setPreferredMaster: (id) => lanAuthority.setPreferredMaster(id),
      setWorkspaceBeaconSecret: (secret) => lanAuthority.setWorkspaceBeaconSecret(secret),
      // 0.6.100 — cloud verdict relay: the owner approved/rejected pending LAN
      // join requests from the web Device Manager on another device.
      applyJoinVerdicts: (verdicts) => lanAuthority.applyJoinVerdicts(verdicts),
      // 0.6.100 — USB peripherals (printers) attached to THIS machine ride the
      // report so every branch device can discover + register + use them.
      getPeripherals: () => {
        try {
          const scanner = require('./lib/discovery-scanner')
          return typeof scanner.getLocalPeripheralsCached === 'function'
            ? scanner.getLocalPeripheralsCached()
            : []
        } catch { return [] }
      },
      // 0.6.113 — LOCAL-ONLY gate: the whole cloud report/pin/verdict cycle
      // pauses when the Device Manager switch puts this branch in strict
      // LAN/Wi-Fi-only mode (the cloud is not part of the device protocol).
      isCloudAllowed: () => require('./lib/connection-mode').isCloudAllowed(db),
      // 0.6.124 — push the deleted-device blocklist to the cloud (~every 90s
      // of successful reports) so a delete made while offline STILL revokes
      // the device's cloud-store access (join/heartbeat/print).
      listTombstones: () => {
        try {
          return require('./lib/device-tombstones').listDeviceTombstones()
        } catch { return [] }
      },
      diag: diagLog,
    })
    // 0.6.100 — the master machine ASKS ITS OPERATOR: when an unknown device
    // asks to join, an Electron Accept/Reject dialog pops immediately (the
    // cloud relay + local routes stay available for remote approval).
    lanAuthority.setJoinRequestNotifier((req) => {
      try {
        const { dialog, BrowserWindow } = require('electron')
        const win = BrowserWindow.getFocusedWindow() || null
        const detail = `${req.name || 'A device'} (${req.platform || 'unknown platform'}) wants to pair with this branch PC and join the workspace of ${req.username || 'a staff member'}.`
        const opts = {
          type: 'question',
          buttons: ['Accept', 'Reject'],
          defaultId: 0,
          cancelId: 1,
          title: 'BLASTI — Pairing request',
          message: 'Allow this device to pair?',
          detail,
          noLink: true,
        }
        const run = win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts)
        Promise.resolve(run).then(({ response }) => {
          if (response === 0) {
            lanAuthority.approveJoinRequest(req.deviceId).catch(() => {})
          } else {
            lanAuthority.rejectJoinRequest(req.deviceId).catch(() => {})
          }
        }).catch(() => { /* dialog failed — routes/verdicts remain */ })
      } catch { /* Electron unavailable — non-fatal */ }
    })
  } catch (lanAuthErr) {
    console.warn('[LocalAPI] LAN authority init failed (non-fatal):', lanAuthErr?.message || lanAuthErr)
  }

  // ── 0.6.78: BLASTI mDNS self-advertisement (Device Manager discovery) ──
  // Answers mDNS queries for _blasti-kiosk._tcp / _blasti-desktop._tcp with
  // this instance's identity so phones/PCs running the Device Manager see
  // this machine as a typed, high-confidence BLASTI device with zero probing.
  // Purely additive: a firewall or a busy :5353 degrades to the UDP beacon +
  // TCP sweep, never breaks the API.
  if (LAN_ENABLED) {
    try {
      const advertiser = require('./lib/discovery-scanner')
      advertiser.startBlastiMdnsAdvertiser({
        deviceName: `BLASTI ${os.hostname()}`.slice(0, 60),
        deviceId: await getDeviceId(),
        appVersion: process.env.BLASTI_APP_VERSION || '',
        mode: 'desktop',
        apiPort: port,
        status: 'online',
      })
      console.log('[LocalAPI] BLASTI mDNS advertiser started (_blasti-desktop._tcp / _blasti-kiosk._tcp)')
    } catch (mdnsErr) {
      console.warn('[LocalAPI] mDNS advertiser unavailable (non-fatal):', mdnsErr?.message || mdnsErr)
    }
  }

  // ── Task 47: startup self-heal for the stale 'BASIC' tier default ─────
  // The pre-Task-32 local DDL defaulted Agency.subscriptionTier to 'BASIC',
  // so any agency row created LOCALLY (before its first sync pull) still
  // carries that legacy default on existing Windows databases — SQLite can't
  // ALTER a column DEFAULT, so the DDL fix alone can't reach them. Mirror of
  // the cloud's one-time heal (agency.ts) and the subscription-endpoint heal
  // below, hoisted to startup so the desktop never poses Basic as the built-in
  // free tier anywhere (profile cards, kiosk, sync pushes). Idempotent,
  // non-fatal; runs before the sync engine so pushes carry the healed tier.
  try {
    const healed = await db.$executeRawUnsafe(`
      UPDATE Agency SET subscriptionTier = 'FREE', updatedAt = '${new Date().toISOString()}'
      WHERE subscriptionTier = 'BASIC'
        AND subscriptionStatus = 'INACTIVE'
        AND subscriptionPlanId IS NULL
        AND id NOT IN (SELECT DISTINCT agencyId FROM "Transaction" WHERE agencyId IS NOT NULL)
    `)
    if (healed > 0) {
      console.log(`[LocalAPI] Startup tier heal: ${healed} never-paid agency row(s) 'BASIC' → 'FREE' (legacy local default)`)
    }
  } catch (tierHealErr) {
    console.warn('[LocalAPI] Startup tier heal skipped (non-fatal):', tierHealErr?.message || tierHealErr)
  }


  // ── Round 15: local FILE STORE + FILE SYNC worker ─────────────────────
  // Uploads land locally first (lib/file-store.js, under
  // BLASTI_LOCAL_FILES_DIR); this worker mirrors them with the cloud
  // (push local-only blobs / pull remote blobs / replay tombstones) as part
  // of the sync engine. The v2 record engine above is untouched.
  localOrigin = `http://${BIND_ADDRESS}:${port}`
  fileSync = createFileSync({
    db,
    getCloudBaseUrl: cloudBaseUrl,
    getSessionToken: () => sessionToken,
    getSyncMeta: getLocalMeta,
    setSyncMeta: setLocalMeta,
  })
  fileSync.start()
  console.log(`[LocalAPI] File store: ${fileStore.resolveFilesRoot()} — file-sync worker started`)

  // ── r21-8/r25: local counter-control sweeper (request resolution only) ──
  // Mirrors the cloud worker (apps/api/src/workers/counter-control-sweeper.ts)
  // against the local SQLite source of truth. r25 (user ruling — control is
  // lost ONLY when the owner reassigns the staff, the app closes, or a
  // handover request is accepted):
  //   1. The historic TTL auto-free of stale leases is REMOVED — an open app
  //      must never lose control because its heartbeat timer was throttled
  //      (backgrounded phone). Heartbeats are liveness TRACKING only.
  //   2. PENDING control requests past their 60s window still resolve: they
  //      auto-transfer control ONLY when the holder's lease has been silent
  //      for the 15-MINUTE CRASH WINDOW (app closed/crashed without a
  //      release) or there is no holder at all; a live holder keeps control
  //      and the request expires with HOLDER_ACTIVE.
  // Raw-SQL on purpose: runs on every boot regardless of generated-client
  // generation, and lease/request state is runtime state (no outbox rows).
  try {
    let counterSweeperBusy = false
    const counterControlSweeper = setInterval(async () => {
      if (counterSweeperBusy || !db) return
      counterSweeperBusy = true
      try {
        const nowIso = new Date().toISOString()
        const expired = await db.$queryRawUnsafe(
          `SELECT * FROM "CounterControlRequest"
            WHERE "status" = 'PENDING' AND "expiresAt" < ?`,
          nowIso
        ).catch(() => [])
        // r24/r25 holder-liveness gate (cloud parity — user ruling: "control
        // must only be lost when the owner reassigns the staff, the app
        // closes, or a takeover request is ACCEPTED"). A PENDING request past
        // its 60s window must NOT yank control from a LIVE holder. Auto-claim
        // fires ONLY when the holder's lease has been silent for the 15-minute
        // CRASH WINDOW (app closed / crashed with no release) or there is no
        // holder at all. 15 min covers Android backgrounded WebViews whose JS
        // timers freeze for many minutes while the app is still open.
        const holderCutoffMs = Date.now() - 15 * 60 * 1000
        for (const request of expired || []) {
          let holderAlive = false
          try {
            const lease = await db.$queryRawUnsafe(
              `SELECT "controlledByUserId", "controlHeartbeatAt", "controlClaimedAt"
                 FROM "Counter" WHERE "id" = ? LIMIT 1`,
              request.counterId
            )
            const c = lease && lease[0]
            if (c && c.controlledByUserId) {
              // Raw reads may surface DATETIME as Date objects OR ISO strings
              // depending on the client generation — normalize to epoch ms.
              const beatMs = c.controlHeartbeatAt ? new Date(c.controlHeartbeatAt).getTime() : 0
              const claimMs = c.controlClaimedAt ? new Date(c.controlClaimedAt).getTime() : 0
              holderAlive = beatMs >= holderCutoffMs || (!c.controlHeartbeatAt && claimMs >= holderCutoffMs)
            }
          } catch (leaseErr) {
            console.warn('[LocalAPI] counter sweeper lease check skipped:', leaseErr?.message || leaseErr)
          }
          if (holderAlive) {
            await db.$executeRawUnsafe(
              `UPDATE "CounterControlRequest" SET "status" = 'EXPIRED', "resolvedAt" = ? WHERE "id" = ?`,
              nowIso, request.id
            ).catch(() => null)
            emitEvent('counter:request-expired', { agencyId: request.agencyId, counterId: request.counterId, requestId: request.id, reason: 'HOLDER_ACTIVE' })
            continue
          }
          let stillMember = false
          try {
            const member = await db.$queryRawUnsafe(
              `SELECT 1 FROM "AgencyStaff" WHERE "userId" = ? AND "agencyId" = ? AND "isActive" = 1 LIMIT 1`,
              request.fromUserId, request.agencyId
            )
            if (member && member.length > 0) stillMember = true
            else {
              const owner = await db.$queryRawUnsafe(
                `SELECT 1 FROM "User" WHERE "id" = ? AND "agencyId" = ? LIMIT 1`,
                request.fromUserId, request.agencyId
              )
              stillMember = !!(owner && owner.length > 0)
            }
          } catch (memberErr) {
            console.warn('[LocalAPI] counter sweeper member check skipped:', memberErr?.message || memberErr)
          }
          if (stillMember) {
            await db.$executeRawUnsafe(
              `UPDATE "Counter"
                  SET "controlledByUserId" = ?, "controlledByStaffId" = ?,
                      "controlClaimedAt" = ?, "controlHeartbeatAt" = ?,
                      "occupiedAt" = ?, "staffId" = COALESCE(?, "staffId"), "updatedAt" = ?
                WHERE "id" = ?`,
              request.fromUserId, request.fromStaffId, nowIso, nowIso, nowIso, request.fromStaffId, nowIso, request.counterId
            ).catch(() => null)
            await db.$executeRawUnsafe(
              `UPDATE "CounterControlRequest" SET "status" = 'APPROVED', "resolvedAt" = ? WHERE "id" = ?`,
              nowIso, request.id
            ).catch(() => null)
            emitEvent('counter:request-approved', { agencyId: request.agencyId, counterId: request.counterId, requestId: request.id, toUserId: request.fromUserId, autoClaimed: true })
          } else {
            await db.$executeRawUnsafe(
              `UPDATE "CounterControlRequest" SET "status" = 'EXPIRED', "resolvedAt" = ? WHERE "id" = ?`,
              nowIso, request.id
            ).catch(() => null)
            emitEvent('counter:request-expired', { agencyId: request.agencyId, counterId: request.counterId, requestId: request.id })
          }
        }
      } catch (sweepErr) {
        console.warn('[LocalAPI] counter-control sweeper pass failed (non-fatal):', sweepErr?.message || sweepErr)
      } finally {
        counterSweeperBusy = false
      }
    }, 60 * 1000)
    counterControlSweeper.unref && counterControlSweeper.unref()
    console.log('[LocalAPI] Counter-control sweeper started (request window 60s, crash window 15min, TTL auto-free REMOVED r25)')
  } catch (sweeperBootErr) {
    console.warn('[LocalAPI] counter-control sweeper boot skipped (non-fatal):', sweeperBootErr?.message || sweeperBootErr)
  }

  // Round-7: repair legacy permanently-failed HTTP create rows before the
  // sync engine starts replaying (idempotent — safe on every startup).
  try {
    await repairLegacyReservationCreates()
  } catch (repairErr) {
    console.warn('[LocalAPI] Legacy create repair skipped (non-fatal):', repairErr.message)
  }

  // Create Hono app
  const app = createApp()

  // Route registry summary (isolation aid): proves which routes the RUNNING
  // build actually registered, so "404 on a known route" is instantly
  // diagnosable as a stale build/checkout.
  try {
    const registeredRoutes = (app.routes || []).map(function (r) { return r.method + ' ' + r.path })
    const hasImportSession = registeredRoutes.indexOf('POST /api/auth/import-session') !== -1
    console.log(`[LocalAPI] Router: ${registeredRoutes.length} routes registered — POST /api/auth/import-session: ${hasImportSession ? 'registered' : 'MISSING (stale build!)'}`)
  } catch (routeErr) {
    console.warn('[LocalAPI] Route registry summary unavailable:', routeErr.message)
  }

  // ── IMPORTANT: DO NOT pre-create httpServer and pass it via createServer ──
  // The @hono/node-server createAdaptorServer() attaches the Hono request
  // listener to the server internally. If you pre-create the server with
  // createServer() and pass it via createServer: () => httpServer, the
  // request listener is NOT attached because the pre-created server ignores
  // the requestListener argument. The server accepts connections but never
  // responds, causing health probes to timeout.
  //
  // Instead, use serve() directly and capture the returned server reference.
  // serve() creates the server with the listener attached, calls listen(),
  // and returns the server. We wrap it in a Promise to await the listen callback.

  const { serve } = require('@hono/node-server')

  await new Promise((resolve, reject) => {
    let settled = false

    const server = serve({
      fetch: app.fetch,
      port,
      hostname: BIND_ADDRESS,
    }, (serverInfo) => {
      // This callback fires when server.listen() succeeds
      if (!settled) {
        settled = true
        console.log(`[LocalAPI] BLASTI Embedded API running on http://${BIND_ADDRESS}:${port}`)
        resolve(serverInfo)
      }
    })

    // Store the server reference for stopLocalApi() and getStatus()
    httpServer = server

    // Handle listen errors (e.g. EADDRINUSE — port already in use)
    server.on('error', (err) => {
      if (!settled) {
        settled = true
        console.error(`[LocalAPI] Failed to listen on port ${port}:`, err.message)
        reject(err)
      }
    })
  })

  // 0.6.117 — DEVICE-TO-DEVICE PAIRING RECEIVER FOR PCs: bind UDP :3082 so
  // the manager's sendPairingOfferUdp() unicast actually reaches THIS desktop
  // (until now only the Android plugin listened there — a PC never ACKed and
  // the "pairing request does not reach other pc devices" class was born).
  // The receiver ACKs the manager instantly and forwards the offer into this
  // machine's own /api/agency-devices/public/pairing-offer route, which owns
  // orphan match/create, the PAIRING_REQUEST command and the native dialog.
  try {
    const { startPairingOfferUdpReceiver } = require('./lib/pairing-offer-udp-receiver')
    pairingOfferUdpReceiver = startPairingOfferUdpReceiver({ port, origin: localOrigin, log: (m) => console.log('[LocalAPI] ' + m) })
  } catch (err) {
    console.warn('[LocalAPI] pairing-offer UDP receiver unavailable (non-fatal):', err && err.message)
  }

  // 0.6.118 — DEDICATED PRINT-RELAY SERVICES (the two-service print chain):
  //   • HANDLER (this machine): initPrintRelayHandler wires the LAN-IP getter,
  //     then startPrintRelayListener opens the DEDICATED listener on the
  //     predetermined port :3083 (lib/lan-ports.js). Kiosks/staff PCs send
  //     ticket payloads here; the handler resolves the caller's SELECTED
  //     printer (printerConfig.defaultPrinterDeviceId on the caller's row in
  //     THIS store) and prints through the SERIAL job queue on the CONNECTED
  //     printer — or forwards one hop to the printer-host PC.
  //   • SENDER (kiosk side) lives in lib/print-relay-sender.js and is used by
  //     the print route's relay + host-forward legs.
  // Auth: the same token ladder as the compat route (device token → LAN
  // token → session token); the device ROW rides along so the selected
  // printer can be resolved. A failed bind degrades gracefully — the compat
  // route on :3080 keeps printing.
  try {
    const printRelayHandler = require('./lib/print-relay-handler')
    const { BLASTI_LAN_PORTS } = require('./lib/lan-ports')
    printRelayHandler.initPrintRelayHandler({
      getLanIp: () => (LAN_ENABLED ? bestLanIp() : null),
      log: (m) => console.log('[LocalAPI] [PRINT-RELAY] ' + m),
    })
    const verifyPrintRelayCaller = async (token) => {
      if (!token) return null
      try {
        if (db) {
          // 0.7.16 (audit P1-3): a DISABLED (revoked) device must never
          // authenticate the print-relay / voice listeners — parity with
          // printAuth + requireDeviceAuth.
          const row = await db.agencyDevice.findFirst({ where: { deviceToken: token, status: { not: 'DISABLED' }, agencyId: { not: null } } })
          if (row) return { deviceRow: row }
        }
      } catch { /* not a device token */ }
      try { if (require('./lib/lan-authority').verifyDeviceToken(token)) return { deviceRow: null } } catch { /* not a LAN token */ }
      if (sessionToken && token === sessionToken) return { deviceRow: null }
      return null
    }
    printRelayListener = printRelayHandler.startPrintRelayListener({
      port: BLASTI_LAN_PORTS.PRINT_RELAY,
      // SECURITY (T1-8): bind like the main API (BLASTI_LAN_BIND) — a
      // loopback-only desktop no longer exposes the print relay to the LAN.
      hostname: BIND_ADDRESS,
      verifyCaller: verifyPrintRelayCaller,
      getDb: () => db,
      log: (m) => console.log('[LocalAPI] [PRINT-RELAY] ' + m),
    })
  } catch (err) {
    console.warn('[LocalAPI] print-relay listener unavailable (non-fatal):', err && err.message)
  }

  // 0.6.121 — DEDICATED OFFLINE VOICE-CALLING SERVICE (user mandate: "to the
  // tv screen add voice calling in all three languages — dedicated service,
  // free and open source tools, works offline locally"): bind the tiny
  // espeak-ng-WASM synthesizer listener on the predetermined port :3084
  // (lib/lan-ports.js). TV boards fetch announcement WAVs (ar/fr/en) from
  // this LAN port instead of depending on any cloud TTS. A failed bind
  // degrades gracefully — the TV falls back to its browser voice.
  try {
    const { startVoiceService } = require('./lib/voice-service')
    const { BLASTI_LAN_PORTS: voicePorts } = require('./lib/lan-ports')
    voiceListener = startVoiceService({
      port: voicePorts.VOICE_TTS,
      // SECURITY (T1-8): bind like the main API + token-gate /speak for
      // non-loopback callers (device token or session token).
      hostname: BIND_ADDRESS,
      verifyCaller: verifyPrintRelayCaller,
      log: (m) => console.log('[LocalAPI] [VOICE] ' + m),
    })
  } catch (err) {
    console.warn('[LocalAPI] voice service unavailable (non-fatal):', err && err.message)
  }

  // 0.6.67 — warm the cloud connection NOW (background, non-blocking): the
  // user's first register/verify/agency-create of the session then reuses a
  // ready DNS/TLS/connection-pool instead of paying the cold-start budget
  // and failing "requires an internet connection" on the first try.
  try { warmCloudConnection().catch(() => undefined) } catch { /* never fatal */ }

  // ── Local realtime socket server (local-first, spec §7/§8) ────────────────
  // The desktop UI connects its Socket.IO client to THIS server (use-realtime
  // resolveSocketUrl → http://127.0.0.1:3080). Without it every UI realtime
  // connection 404'd and the dashboard showed "offline mode" even while the
  // cloud was healthy. Attach Socket.IO to the SAME HTTP server here.
  try {
    localRealtime.initLocalRealtime(httpServer, {
      getSession: () => (sessionToken && sessionUser ? { token: sessionToken, user: sessionUser } : null),
      // Device room joins (join:device) validate tokens against the LOCAL
      // AgencyDevice mirror — TV boards/kiosks get realtime while offline.
      getDb: () => db,
      // Task 41 — rotation-grace awareness for socket auth: a renderer socket
      // presenting the PREVIOUS token of the same session is accepted during
      // the grace window instead of being rejected with
      // "auth event rejected — token does not match the current local session".
      getPreviousSessionToken: () =>
        previousSessionTokenValid() ? previousSessionToken : null,
      // 0.6.110 — LAN-FOLLOWER SOCKET AUTH (multi-counter on one shared
      // queue): a device JOINED to this node as a LAN-authority follower
      // (another counter PC / tablet) presents its `blan-` per-device token.
      // Without this hook its socket connected but every room join was
      // rejected (the token is not THIS node's session), so follower counters
      // never received queue:called pushes while offline and depended on
      // periodic sync pulls. The token resolves to a scoped synthetic user
      // (agency/branch recorded at join time) so join:agency works.
      verifyLanToken: (token) => {
        try { return require('./lib/lan-authority').verifyDeviceToken(token) } catch { return null }
      },
    })
    // Bridge the in-process event stream (emitEvent) onto the socket server —
    // every local business mutation becomes a live UI event, OFFLINE included.
    onEvent((event, payload) => {
      try { localRealtime.broadcastLocalRealtime(event, payload) } catch { /* non-fatal */ }
    })
    // 0.6.103 — CLOUD-ACCEPT RECONCILE: when the kiosk accepts its pairing
    // request against the CLOUD store (LAN sweep failed → the device polls
    // the cloud), the local orphan row stayed PAIRING forever and the device
    // never appeared in the registered paired-devices list. The cloud
    // acceptance event now carries the stable fingerprint + the canonical
    // token; this callback completes the pairing in the LOCAL registry too.
    localRealtime.setCloudDeviceAcceptReconciler(async (event) => {
      try {
        if (!db || !event || typeof event !== 'object') return
        const agencyId = typeof event.agencyId === 'string' ? event.agencyId : ''
        if (!agencyId) return
        const fingerprint = typeof event.deviceFingerprint === 'string' && event.deviceFingerprint ? event.deviceFingerprint : ''
        let canonicalToken = typeof event.deviceToken === 'string' && event.deviceToken ? event.deviceToken : ''
        // 0.7.16 (audit F-2/P0-3 parity): the cloud no longer broadcasts the
        // canonical token into the agency room. When the reconciler knows the
        // fingerprint it fetches the token from the staff-authed pairing-state
        // endpoint so the cross-store token adoption (shared printing etc.)
        // keeps working even with no devices dialog open.
        if (!canonicalToken && fingerprint && sessionToken) {
          try {
            const stRes = await cloudFetchWithRetry('/api/agency-devices/discovery/pairing-state', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + sessionToken },
              body: JSON.stringify({ fingerprints: [fingerprint] }),
            }, { timeoutMs: 6000, attempts: 1 })
            const stData = await stRes.json().catch(() => null)
            const st = stData && stData.success && stData.states ? stData.states[fingerprint] : null
            if (st && typeof st.deviceToken === 'string' && st.deviceToken) canonicalToken = st.deviceToken
          } catch { /* best-effort — reconcile proceeds without token adoption */ }
        }
        let row = null
        if (fingerprint) {
          row = await db.agencyDevice.findFirst({ where: { deviceFingerprint: fingerprint } }).catch(() => null)
        }
        if (!row && canonicalToken) {
          row = await db.agencyDevice.findFirst({ where: { deviceToken: canonicalToken } }).catch(() => null)
        }
        if (!row && event.deviceName && typeof event.deviceName === 'string') {
          // Last resort — an unpaired orphan with the same display name.
          row = await db.agencyDevice.findFirst({
            where: { name: event.deviceName.slice(0, 100), status: 'PAIRING' },
          }).catch(() => null)
        }
        if (!row) return
        if (row.agencyId && row.agencyId !== agencyId) return // another agency's device
        const alreadySettled = row.agencyId === agencyId && row.status === 'ONLINE'
          && (!canonicalToken || row.deviceToken === canonicalToken)
        if (alreadySettled) return
        const data = {
          agencyId: row.agencyId || agencyId,
          status: 'ONLINE',
          statusChangedAt: new Date(),
          connectedAt: row.connectedAt || new Date(),
          lastHeartbeatAt: new Date(),
        }
        if (canonicalToken && row.deviceToken !== canonicalToken) {
          // Adopt the CLOUD-minted token as the CANONICAL device token: the
          // device authenticated with it against the cloud store, so later
          // cross-store commands (shared printing etc.) authorize locally too.
          data.deviceToken = canonicalToken
        }
        await db.agencyDevice.update({ where: { id: row.id }, data }).catch(async () => {
          // token uniqueness race — retry without the token adoption
          delete data.deviceToken
          await db.agencyDevice.update({ where: { id: row.id }, data }).catch(() => null)
        })
        try {
          require('./lib/device-event').deviceEvent('pairing_reconciled',
            `Cloud-accepted pairing reconciled into the local registry: ${row.name}`,
            { deviceType: row.type, status: 'ONLINE', agencyId })
        } catch { /* log only */ }
        emitEvent('agency-device:connected', {
          agencyId,
          deviceId: row.id,
          deviceName: row.name,
          deviceType: row.type,
          reconciled: true,
        })
      } catch (reconcileErr) {
        console.warn('[LocalAPI] cloud device-accept reconcile failed (non-fatal):', reconcileErr && reconcileErr.message)
      }
    })
    // 0.6.104 — CLOUD WALK-IN MIRROR: a kiosk that joined the queue against
    // the CLOUD store (its LAN pin failed) emits queue:walk-in there. The
    // relayed event reached the desktop UI instantly, but the RESERVATION ROW
    // only arrived at the next sync pull — the full-screen display refetched
    // and found nothing, so the ticket appeared ~5s late (poll cadence).
    // Mirror the row from the event payload BEFORE the relay fans out; the
    // sync pull remains the authority and reconciles any richer fields.
    // NEVER outboxed: the row originated in the cloud, pushing it back would
    // create a duplicate outbox replay.
    localRealtime.setCloudWalkInMirror(async (event) => {
      try {
        if (!db || !event || typeof event !== 'object') return
        const payload = (event.data && typeof event.data === 'object') ? event.data : event
        const reservationId = typeof payload.reservationId === 'string' ? payload.reservationId
          : (payload.reservation && typeof payload.reservation.id === 'string' ? payload.reservation.id : '')
        const agencyId = typeof payload.agencyId === 'string' ? payload.agencyId
          : (typeof event.agencyId === 'string' ? event.agencyId : '')
        if (!reservationId || !agencyId) return
        const existing = await db.reservation.findUnique({ where: { id: reservationId } }).catch(() => null)
        if (existing) return // idempotent — local join-queue rows are already present
        const src = (payload.reservation && typeof payload.reservation === 'object') ? payload.reservation : {}
        await db.reservation.create({
          data: {
            id: reservationId,
            agencyId,
            serviceId: typeof payload.serviceId === 'string' ? payload.serviceId
              : (typeof src.serviceId === 'string' ? src.serviceId : ''),
            userId: src.userId ?? null,
            queueNumber: typeof src.queueNumber === 'number' ? src.queueNumber : 0,
            displayNumber: typeof src.displayNumber === 'string' && src.displayNumber
              ? src.displayNumber
              : (typeof payload.displayNumber === 'string' ? payload.displayNumber : ''),
            status: typeof src.status === 'string' ? src.status : 'WAITING',
            isWalkIn: src.isWalkIn !== false,
            walkInCustomerName: src.walkInCustomerName
              ?? (typeof payload.customerName === 'string' ? payload.customerName : null),
            joinedAt: src.joinedAt ? new Date(src.joinedAt) : new Date(),
            estimatedWait: typeof payload.estimatedWait === 'number' ? payload.estimatedWait
              : (typeof src.estimatedWait === 'number' ? src.estimatedWait : 0),
          },
        }).catch(() => null)
        if (typeof payload.importToken === 'string' && payload.importToken) {
          await db.reservation.update({
            where: { id: reservationId },
            data: { importToken: payload.importToken },
          }).catch(() => null)
        }
        try {
          require('./lib/queue-event').queueEvent('ticket_mirror_cloud',
            'Cloud kiosk ticket mirrored locally: ' + (payload.displayNumber || reservationId),
            { agencyId, ticketId: reservationId, ticketNumber: payload.displayNumber || undefined, source: 'kiosk-cloud-relay', status: 'WAITING' })
        } catch { /* log only */ }
      } catch (mirrorErr) {
        console.warn('[LocalAPI] cloud walk-in mirror failed (non-fatal):', mirrorErr && mirrorErr.message)
      }
    })

    // 0.6.105 — CLOUD PRINT-JOB RELAY (background receipt printing). A kiosk
    // registered against the CLOUD prints through the cloud /discovery/print
    // route. When its assigned printer hangs off a branch PC's USB port the
    // cloud cannot reach the LAN — it now relays the job into the agency's
    // realtime room instead, and THIS handler executes it here when the local
    // machine is the printer's host. Match rule:
    //   1. job.hostInstanceId === the local BLASTI instance uid, OR
    //   2. job.hostIp === this machine's LAN IP, OR
    //   3. job.hostMatch === 'printer-name' → the OS print service owns the
    //      named queue (printLocalTicket answers "not found" harmlessly on
    //      every other PC, so exactly the host prints).
    localRealtime.setCloudPrintJobHandler(async (event) => {
      try {
        if (!event || typeof event !== 'object') return
        const job = (event.data && typeof event.data === 'object') ? event.data : event
        const hostInstanceId = typeof job.hostInstanceId === 'string' ? job.hostInstanceId : ''
        const hostIp = typeof job.hostIp === 'string' ? job.hostIp : ''
        const hostMatch = typeof job.hostMatch === 'string' ? job.hostMatch : 'host-identity'
        let myUid = null
        try {
          const scanner = require('./lib/discovery-scanner')
          const identity = typeof scanner.getBlastiMdnsIdentity === 'function' ? scanner.getBlastiMdnsIdentity() : null
          myUid = identity && typeof identity.uid === 'string' ? identity.uid : null
        } catch { /* identity optional */ }
        const isHost = (hostInstanceId && myUid && hostInstanceId === myUid)
          || (!!hostIp && bestLanIp() === hostIp)
          || (hostMatch === 'printer-name' && !hostInstanceId && !hostIp)
        if (!isHost) return // another branch PC is the printer host
        const osPrint = require('./lib/os-print')
        const result = await osPrint.printLocalTicket({
          printerName: typeof job.printerName === 'string' ? job.printerName : undefined,
          cupsName: typeof job.cupsName === 'string' ? job.cupsName : undefined,
          ticket: (job.ticket && typeof job.ticket === 'object') ? job.ticket : {},
        })
        if (result && result.ok === false) {
          // This PC does not own the named OS queue (printer-name fan-out) or
          // the spooler refused the job — log it and keep the relay harmless.
          try {
            require('./lib/device-event').deviceEvent('print_job_skipped',
              'Relayed cloud receipt not printed on this PC: ' + (result.error || 'spooler refused'),
              { deviceType: 'PRINTER', status: 'SKIPPED', source: 'cloud-print-relay', level: 'warn' })
          } catch { /* log only */ }
          return
        }
        try {
          require('./lib/device-event').deviceEvent('print_job_done',
            `Relayed cloud receipt printed on the local OS print service (${result && result.via ? result.via : 'os-print'})`,
            { deviceType: 'PRINTER', status: 'OK', source: 'cloud-print-relay' })
        } catch { /* log only */ }
      } catch (relayPrintErr) {
        console.warn('[LocalAPI] cloud print-job relay failed (non-fatal):', relayPrintErr && relayPrintErr.message)
        try {
          require('./lib/device-event').deviceEvent('print_job_failed',
            'Relayed cloud receipt print failed: ' + (relayPrintErr && relayPrintErr.message),
            { deviceType: 'PRINTER', status: 'FAILED', source: 'cloud-print-relay', level: 'warn' })
        } catch { /* log only */ }
      }
    })

    // 0.6.126 — CLOUD DEVICE REVOCATION: a device deleted or unpaired in the
    // CLOUD registry must lose access on the LAN too. The desktop keeps a
    // MIRROR row with the SAME canonical token; without this handler the
    // deleted kiosk kept heartbeating to the desktop and issuing tickets
    // forever (field fault: "the deleted devices from registered devices list
    // still can connect and access and create reservations normally"). The
    // mirror row is deleted (commands wiped), the fingerprint tombstoned (a
    // discover-register can never mint it again), and the manager UI is told
    // instantly. The kiosk's next heartbeat 401s → it clears its credentials
    // and returns to the waiting-for-pairing state.
    localRealtime.setCloudDeviceRevocationHandler(async (event) => {
      try {
        if (!db || !event || typeof event !== 'object') return
        const fingerprint = typeof event.deviceFingerprint === 'string' && event.deviceFingerprint ? event.deviceFingerprint : ''
        const revokedId = typeof event.deviceId === 'string' && event.deviceId ? event.deviceId : ''
        const revokedIp = typeof event.ipAddress === 'string' && event.ipAddress ? event.ipAddress : ''
        const deviceName = typeof event.deviceName === 'string' ? event.deviceName : (revokedId || 'device')
        const deviceType = typeof event.deviceType === 'string' ? event.deviceType : undefined
        const reason = typeof event.reason === 'string' ? event.reason : 'revoked-in-cloud'
        // Match the mirror row: the cloud row's id NEVER equals the local id,
        // so the fingerprint is the primary key; token/ip/name are fallbacks.
        let row = null
        if (fingerprint) {
          row = await db.agencyDevice.findFirst({ where: { deviceFingerprint: fingerprint } }).catch(() => null)
        }
        if (!row && revokedIp) {
          row = await db.agencyDevice.findFirst({ where: { ipAddress: revokedIp, status: { not: 'DISABLED' } } }).catch(() => null)
        }
        if (!row) return // no local mirror — nothing to revoke here
        const revokedAgencyId = row.agencyId || 'system'
        await db.deviceCommand.deleteMany({ where: { deviceId: row.id } }).catch(() => null)
        await db.agencyDevice.delete({ where: { id: row.id } }).catch(() => null)
        if (fingerprint) {
          try {
            require('./lib/device-tombstones').addDeviceTombstone(fingerprint, {
              name: row.name,
              type: row.type,
              ipAddress: row.ipAddress,
              agencyId: row.agencyId,
            })
          } catch { /* tombstone best-effort */ }
        }
        localRealtime.broadcastLocalRealtime('agency-device:disconnected', {
          agencyId: revokedAgencyId,
          deviceId: revokedId,
          deviceName: row.name || deviceName,
          deviceType: deviceType || row.type,
          reason: 'revoked-' + reason,
        })
        try {
          require('./lib/device-event').deviceEvent('revoke_applied',
            `Device revoked in the cloud — local mirror deleted: ${row.name || row.id}`,
            { deviceId: row.id, deviceName: row.name || deviceName, deviceType: deviceType || row.type, agencyId: revokedAgencyId, status: 'REVOKED', reason })
        } catch { /* log only */ }
        if (diagLog) diagLog('AGENCY-DEVICE cloud revocation applied to local mirror: ' + (row.name || row.id))
      } catch (revApplyErr) {
        console.warn('[LocalAPI] cloud device-revocation handler failed (non-fatal):', revApplyErr && revApplyErr.message)
      }
    })
  } catch (rtErr) {
    console.warn('[LocalAPI] Local realtime init failed (non-fatal — interval sync unaffected):', rtErr.message)
  }

  // ── Parent-liveness watchdog (Task 2-b, sub-task 5) ─────────────────────
  // The embedded API runs INSIDE the Electron main process, so it can only
  // outlive the app if a future build moves it into a spawned CHILD process.
  // When BLASTI_LOCAL_API_CHILD=1 (child layout), the module polls its parent
  // PID (BLASTI_PARENT_PID, set by main.js) every 15s and SELF-TERMINATES the
  // moment the parent disappears — the "local api keeps running after the app
  // died" bug can then never recur, even if the child outlived a crash. In
  // the current in-process layout the env is absent and the watchdog is a
  // no-op (zero timers).
  try {
    const childMode = process.env.BLASTI_LOCAL_API_CHILD === '1'
    const parentPid = parseInt(process.env.BLASTI_PARENT_PID || '', 10)
    if (childMode && parentPid > 0) {
      const parentWatchdog = setInterval(() => {
        try {
          // Signal 0 = liveness probe only (no signal delivered).
          process.kill(parentPid, 0)
        } catch {
          console.error('[LocalAPI] Parent process ' + parentPid + ' is gone — stopping the local API and exiting (orphan guard)')
          clearInterval(parentWatchdog)
          try { stopLocalApi() } catch { /* best-effort */ }
          process.exit(94)
        }
      }, 15000)
      // Never hold the event loop open for the watchdog itself.
      if (typeof parentWatchdog.unref === 'function') parentWatchdog.unref()
      console.log('[LocalAPI] Parent-liveness watchdog armed (parent pid ' + parentPid + ', 15s poll)')
    }
  } catch (wdErr) {
    console.warn('[LocalAPI] Parent watchdog could not be armed (non-fatal):', wdErr && wdErr.message)
  }

  return { port, db }
}

/**
 * Stop the embedded local API server.
 */
function stopLocalApi() {
  // 0.6.117 — release the UDP :3082 pairing receiver first (its loopback
  // forwards need the HTTP server alive, and the socket must not linger).
  try {
    if (pairingOfferUdpReceiver && typeof pairingOfferUdpReceiver.stop === 'function') {
      pairingOfferUdpReceiver.stop()
      pairingOfferUdpReceiver = null
    }
  } catch { /* non-fatal */ }
  // 0.6.118 — release the dedicated print-relay listener (:3083).
  try {
    if (printRelayListener && typeof printRelayListener.stop === 'function') {
      printRelayListener.stop()
      printRelayListener = null
    }
  } catch { /* non-fatal */ }
  // 0.6.121 — release the dedicated voice-calling listener (:3084).
  try {
    if (voiceListener && typeof voiceListener.stop === 'function') {
      voiceListener.stop()
      voiceListener = null
    }
  } catch { /* non-fatal */ }
  // r21-8: release counters controlled by the closing session BEFORE the DB
  // goes down — the local API is the queue's source of truth offline, so a
  // staff member who closes the app must not keep a counter lease alive past
  // shutdown (requirement: control is lost on logout/app close). The sweeper
  // TTL is the crash backstop; this is the eager path. Raw SQL + best-effort:
  // shutdown is NEVER blocked by this, and events may already be unreachable.
  if (db && sessionUser && sessionUser.id) {
    try {
      // stopLocalApi is sync; run the release as a promise and give the event
      // loop a bounded window (Atomics.wait) so the SQLite writes land before
      // $disconnect. Never longer than 1.5s — shutdown must never hang.
      const cleanup = (async () => {
        const nowIso = new Date().toISOString()
        const held = await db.$queryRawUnsafe(
          `SELECT c."id" AS id, c."name" AS name, c."number" AS number, b."agencyId" AS agencyId
             FROM "Counter" c JOIN "Branch" b ON b."id" = c."branchId"
            WHERE c."controlledByUserId" = ?`,
          sessionUser.id
        ).catch(() => [])
        for (const row of held || []) {
          await db.$executeRawUnsafe(
            `UPDATE "Counter"
                SET "controlledByUserId" = NULL, "controlledByStaffId" = NULL,
                    "controlClaimedAt" = NULL, "controlHeartbeatAt" = NULL,
                    "occupiedAt" = NULL, "staffId" = NULL, "updatedAt" = ?
              WHERE "id" = ?`,
            nowIso, row.id
          ).catch(() => null)
          emitEvent('counter:released', { agencyId: row.agencyId, counterId: row.id, counterName: row.name, counterNumber: row.number })
        }
        // Also cancel this user's PENDING control requests.
        await db.$executeRawUnsafe(
          `UPDATE "CounterControlRequest" SET "status" = 'CANCELLED', "resolvedAt" = ?
            WHERE "fromUserId" = ? AND "status" = 'PENDING'`,
          nowIso, sessionUser.id
        ).catch(() => null)
      })()
      // Bounded 1.5s drain: enough for these tiny statements, never enough to
      // hang the quit path (Windows force-kill territory otherwise).
      const drained = Promise.race([cleanup, new Promise((r) => setTimeout(r, 1500))])
      try {
        // stopLocalApi is sync; block the microtask queue just enough via
        // Atomics.wait on a shared buffer for up to 1.5s so SQLite writes land.
        const buf = new Int32Array(new SharedArrayBuffer(4))
        Atomics.store(buf, 0, 0)
        drained.then(() => Atomics.store(buf, 0, 1)).catch(() => Atomics.store(buf, 0, 1))
        const t0 = Date.now()
        while (Atomics.load(buf, 0) === 0 && Date.now() - t0 < 1500) {
          Atomics.wait(buf, 0, 0, 100)
        }
      } catch { /* Atomics.wait unavailable — best-effort */ }
    } catch (releaseErr) {
      console.warn('[LocalAPI] Counter release on shutdown failed (non-fatal):', releaseErr && releaseErr.message)
    }
  }
  // Close the realtime socket server BEFORE the HTTP server (it wraps it).
  try { localRealtime.closeLocalRealtime() } catch { /* not started */ }
  try { require('./lib/lan-status-reporter').stopLanStatusReporter() } catch { /* not started */ }
  try { lanAuthority.shutdownAuthority() } catch { /* not started */ }
  try { if (fileSync) fileSync.stop() } catch { /* not started */ }
  if (httpServer) {
    httpServer.close()
    // Task 2-b-1: close() only STOPS ACCEPTING new connections — established
    // keep-alive sockets (a LAN kiosk board that polled :3080 seconds ago)
    // would otherwise linger up to the socket timeout, holding the port open
    // during the app's quit window. closeAllConnections() (Node ≥ 18.2;
    // Electron 42 embeds Node 22) destroys them NOW so teardown is immediate.
    try {
      if (typeof httpServer.closeAllConnections === 'function') httpServer.closeAllConnections()
    } catch { /* best-effort — quit backstop covers the rest */ }
    httpServer = null
  }
  if (db) {
    try {
      db.$disconnect()
    } catch (e) {
      console.warn('[LocalAPI] Error disconnecting database:', e.message)
    }
    db = null
  }
  sessionToken = null
  sessionUser = null
  previousSessionToken = null
  previousSessionTokenAt = 0
  eventListeners = []
  console.log('[LocalAPI] Stopped')
}

/**
 * Get the current session info.
 * @returns {{ token: string, user: object } | null}
 */
function getSession() {
  if (!sessionToken || !sessionUser) return null
  return { token: sessionToken, user: sessionUser }
}

/**
 * Set an active session (called from Electron main process).
 * Task 41 — routed through assignSession: an IPC re-import of a STALE renderer
 * token after a cloud-validated rotation no longer hard-invalidates the fresh
 * token — it becomes the grace predecessor, ending the token tug-of-war that
 * produced the intermittent "data loading failed" dashboard error.
 * @param {string} token
 * @param {object} user
 */
function setSession(token, user) {
  // Defensive: never set a token without a valid user object.
  // If user is null/undefined, both should stay null to keep them in sync.
  if (!token || !user || typeof user !== 'object') {
    console.warn('[LocalAPI] setSession called with invalid args — skipping')
    return
  }
  assignSession(token, user, 'ipc:set-session')
}

/**
 * Clear the active session.
 */
function clearSession() {
  sessionToken = null
  sessionUser = null
  previousSessionToken = null
  previousSessionTokenAt = 0
}

/**
 * Get the current status of the local API.
 * @returns {{ port: number|null, dbReady: boolean, sessionActive: boolean, uptime: number }}
 */
function getStatus() {
  return {
    port: httpServer ? httpServer.address()?.port : null,
    dbReady: !!db,
    sessionActive: !!sessionToken,
    uptime: Math.floor(process.uptime()),
    address: BIND_ADDRESS,
  }
}

// ─── Module Exports ──────────────────────────────────────────────────────

module.exports = {
  startLocalApi,
  stopLocalApi,
  getSession,
  setSession,
  clearSession,
  onEvent,
  setMutationListener,
  getStatus,
  logPendingMutation,
  logDeterministicOutcome,
  withOutboxTransaction,
  notifyMutationLogged,
  getPendingMutations,
  getOutboxStats,
  markMutationCompleted,
  markMutationFailed,
  markMutationConflict,
  markMutationSending,
  classifyMutationFailure,
  computeRetryBackoffMs,
  deriveStableIdempotencyKey,
  broadcastLocalRealtime: (...args) => localRealtime.broadcastLocalRealtime(...args),
  setLocalRealtimeRelayContext: (...args) => localRealtime.setLocalRealtimeRelayContext(...args),
  relayCloudRealtime: (...args) => localRealtime.relayCloudRealtime(...args),
  getLocalRealtimeStats: () => localRealtime.getLocalRealtimeStats(),
  repairLegacyReservationCreates,
  // Task 42-c: pure analytics computation (harness-testable, no db access)
  computeAgencyAnalyticsDashboard,
  computeAnalyticsRange,
  // Task 33-C: workspace lock / authorization surface
  revokeLocalAuthorization,
  markAuthorizationAuthorized,
  getAuthorizationStatus,
  invalidateAuthzCache,
  DEFAULT_PORT,
}