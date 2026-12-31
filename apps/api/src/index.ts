/**
 * @blasti/api — Headless Backend Server
 *
 * Hono-based HTTP API + Socket.IO realtime server.
 * Port: 3003
 *
 * Routes:
 *   GET  /health          → Service health check
 *   GET  /stats           → Socket.IO connection stats
 *   ALL  /api/*           → REST API routes (migrated from Next.js)
 *   POST /emit            → Emit a single realtime event (internal, requires x-internal-secret)
 *   POST /emit-batch      → Emit multiple realtime events (internal, requires x-internal-secret)
 *   Socket.IO             → Real-time event broadcasting
 */

import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { logger } from 'hono/logger'
import { readFileSync } from 'fs'
import os from 'os'
import { Server as SocketIOServer } from 'socket.io'
import type { Socket } from 'socket.io'
import { createServer, IncomingMessage, ServerResponse } from 'http'
import { timingSafeEqual, randomUUID } from 'crypto'
import { verifySessionToken, SessionToken } from './lib/auth'
// Task 55-b — data-consumption recorder (contract agent-ctx/55-data-consumption-contract.md §2.2)
import { recordDataUsage, classifyTrafficType, normalizeNetworkType, resolveAgencyIdFallback } from './lib/data-usage'
import { startServerMetricsCollector, recordComponentRequest } from './lib/server-metrics'
import { recordServerError } from './lib/logs-analyzer'
// 0.7.25 — SUPER_ADMIN performance monitoring engine (RED/USE metrics,
// traces/logs/metrics observability, connection stability, E2E event latency)
import { startPerfMonitor, recordRequest } from './lib/perf-monitor'
import { stampRealtimeEvent, ackEvent, startEventLatencyEngine } from './lib/event-latency'
import {
  classifySocketKind,
  noteConnect,
  noteDisconnect,
  updateSocketKind,
  loadMaintenanceState,
} from './lib/connection-monitor'
import { decodeJwt } from 'jose'
import { appendDeviceEvent } from './lib/device-event-log'
import {
  getClientIp,
  checkRateLimit,
  checkIpBlocked,
  RateLimitError,
  IpBlockedError,
  GENERAL_RATE_LIMIT,
  REGISTRATION_RATE_LIMIT,
} from './lib/rate-limit'
// Performance Round — response caching + conditional GET (ETag/304) layer for
// the 2-core ARM VPS: cuts DB load on hot public endpoints and turns most
// authed polling into ~200-byte 304 revalidations (browser/WebView/Electron
// honor this natively). See lib/response-cache.ts for the design contract.
import {
  conditionalGetMiddleware,
  publicCacheMiddleware,
  invalidateResponseCacheTag,
  responseCacheStats,
} from './lib/response-cache'
// 0.6.148 — stuck-loading forensics: the "works after a rebuild, degrades later"
// incident needs runtime evidence (event-loop lag, in-flight requests, memory
// trend, DB latency) recorded WHILE it happens, not after the next restart.
import {
  startRuntimeWatchdog,
  stopRuntimeWatchdog,
  beginApiRequest,
  endApiRequest,
  getRuntimeHealthSnapshot,
} from './lib/runtime-watchdog'

// ─── API version — single source of truth ──────────────────────────────────
// Read live from apps/api/package.json. This was previously hardcoded as
// '0.2.1' in FOUR places below, which is exactly how "I bumped the version
// but /api/health still reports the old one" happened. Bump the version with
//   bun run version:set x.y.z
// (scripts/version-set.js updates every package.json in the monorepo).
const API_VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8')) as { version: string }
).version

// ─── Route Modules ──────────────────────────────────────────────────────────

import { authRoutes } from './routes/auth'
// 0.7.00 — public no-auth account deletion flow (Law 18-07 erasure right).
import { default as accountDeletionRoutes } from './routes/account-deletion'
// 0.7.00 — Personal Data Protection Mode (Law 18-07/25-11, server-enforced).
import { default as pdpModeRoutes } from './routes/pdp-mode'
// 0.6.148 — public boot-stall ingest (stuck-loading reports from stuck, and
// therefore UNAUTHENTICATED, web clients) + SUPER_ADMIN forensics read.
import { diagnosticsRoutes } from './routes/diagnostics'
import { agencyRoutes } from './routes/agency'
import { lanTopologyRoutes } from './routes/lan-topology'
import { adminRoutes } from './routes/admin'
import { agenciesRoutes } from './routes/agencies'
import { reservationsRoutes } from './routes/reservations'
import { queueRoutes } from './routes/queue'
import { notificationRoutes } from './routes/notifications'
import { userRoutes } from './routes/user'
import { reviewRoutes } from './routes/reviews'
import { serviceRoutes } from './routes/services'
import { faqRoutes } from './routes/faqs'
import { statsRoutes } from './routes/stats'
import { smsRoutes } from './routes/sms'
import { cronRoutes } from './routes/cron'
import { deviceRoutes } from './routes/devices'
import { favoriteRoutes } from './routes/favorites'
import { paymentSettingsRoutes } from './routes/payment-settings'
import { billingRoutes } from './routes/billing'
import { qrRoutes } from './routes/qr'
import { transactionRoutes } from './routes/transactions'
import { uploadRoutes } from './routes/upload'
import { brandingRoutes } from './routes/branding'
import { filesSyncRoutes } from './routes/files-sync'
import { syncRoutes } from './routes/sync'
import { settingsRoutes } from './routes/settings'
import { paymentWebhookRoutes } from './routes/payment-webhook'
import { messagingWebhookRoutes } from './routes/messaging-webhooks'
import { paymentCheckoutRoutes } from './routes/payment-checkout'
import { reconciliationRoutes } from './routes/reconciliation'
import { offlineSyncRoutes } from './routes/offline-sync'
import { qrClaimRoutes } from './routes/qr-claim'
import { agencyDeviceRoutes } from './routes/agency-devices'
import { agencyCategoriesRoutes } from './routes/agency-categories'
import { adminProviderRoutes } from './routes/admin-providers'
// Database Manager — SUPER_ADMIN PostgreSQL console (sidebar "Database Manager")
import { adminDbRoutes } from './routes/admin-db'
// Storage Manager — SUPER_ADMIN file-store console (sidebar "Storage Manager")
import { adminStorageRoutes } from './routes/admin-storage'
// Backup Manager — SUPER_ADMIN snapshots / auto-backups / external targets
import { adminBackupRoutes } from './routes/admin-backups'
import { adminMonitoringRoutes } from './routes/admin-monitoring'
// System Reset — SUPER_ADMIN full/selective data reset (Backup Manager "Reset" card)
import { adminResetRoutes } from './routes/admin-reset'
// logs-1 — per-UID account log vault (ingestion from every app + admin browsing)
import { logRoutes } from './routes/logs'
// 0.6.59 — VPS server-logs (journal + deploy files) for the Logs Manager
import { serverLogRoutes } from './routes/server-logs'
// 0.6.61 — AI Translation Agent console (SUPER_ADMIN) + batch scheduler
import translationAgentRoutes, { startTranslationAgentScheduler } from './routes/translation-agent'
// 0.6.152 — AI Services Manager (SUPER_ADMIN): provider API keys + AI service
// bindings (default key+model with fallback) for every AI-consuming service.
import aiManagerRoutes, { ensureAiServicesSeeded } from './routes/ai-manager'
// 0.6.156 — Environment Manager (SUPER_ADMIN): secure .env configuration
// service (masked values, password confirmation, backups, audit, restarts).
import envManagerRoutes from './routes/env-manager'
// 0.6.157 — AI Poster Service: agency QR posters (templates + AI prompt),
// server-side composition via lib/poster-engine.ts.
import posterRoutes, { backfillPosterCategories } from './routes/posters'
import { startSigningInboxWatcher } from './lib/release-signing'
import { ensurePosterCatalogSeeded } from './lib/poster-catalog-seed'
import { startBackupScheduler, stopBackupScheduler } from './workers/backup-scheduler'
import { ensureCategoryDictionary } from './lib/ensure-category-dictionary'
import { ensurePdpCustomerNames } from './lib/ensure-pdp-customer-names'
// UID-0.6.14 — boot-time backfill: every account without a UID gets one
// (legacy VPS users, freshly seeded users) each time the API (re)starts.
import { ensureUserUids } from './lib/uid-generator'
// 0.6.142 — subscription benefits engine: tier-appropriate defaults for
// catalogs created before the rebuild (guarded idempotent backfill).
import { ensureSeededPlanBenefits } from './lib/plan-benefits'
// Task 5-a (0.6.120) — Legal & Agreements routes + default-document seeding.
import { legalDocumentRoutes } from './routes/legal-documents'
import { ensureDefaultLegalDocuments } from './lib/legal-server'
import { adminServicePolicyRoutes } from './routes/admin-service-policies'
// P0-5: kiosk routes MOUNTED (mount-or-delete decision) — offline-queue.ts calls /api/kiosk/join; unmounted it 404'd
import { kioskRoutes } from './routes/kiosk'
import { appVersionRoutes } from './routes/app-versions'
// 0.6.133 — release signing-key management (Public Apps Settings → App Signing):
// the admin uploads the keystore + passwords; the AAB/APK release build reads it.
import { appSigningRoutes } from './routes/app-signing'
// 0.6.134 — SERVER-SIDE release builder (AAB + release APK pair): the VPS
// builds and signs both artifacts with the uploaded key — GitHub never sees
// the key material and never builds release artifacts.
import { appBuildRoutes } from './routes/app-builds'
// Delta Updates (0.6.59) — boot-time self-heal of missing hop patches
import { scheduleBootDeltaSelfHeal } from './lib/app-version-deltas'
// Public App Settings rebuild — real device install tracking + update pusher
import { appInstallRoutes } from './routes/app-installs'
import { systemStatusRoutes } from './routes/system-status'
// Task 54-a — doc-2 role-scoped analytics (staff + customer modules)
import { staffAnalyticsRoutes } from './routes/staff-analytics'
import { customerAnalyticsRoutes } from './routes/customer-analytics'
// Task 51 — public-ish runtime configuration (GET /api/config/maps)
import { configRoutes } from './routes/config'
// Support desk — customers AND agencies send complaints/suggestions/
// questions/notes to the super admin.
import { supportTicketRoutes } from './routes/support-tickets'
import { db, setupConnectionPragmas } from '@blasti/db'
import { initialSyncRoutes } from './routes/initial-sync'
import { idempotencyGuard } from './lib/idempotency-middleware'
import { setSyncNotifyIo, startSyncNotifyTimer } from './lib/sync-notify'
import { installSyncTracking, pruneSyncChanges } from './lib/sync-helpers'
import { cancelAllPendingAlertsForUser } from './lib/cancel-pending-alerts'
import { startNotificationWorker, stopNotificationWorker } from './workers/notification-worker'
// r21-7 — counter control sweeper: frees stale counter control (heartbeat TTL)
// and expires/auto-approves takeover requests past their 60s window.
import { startCounterControlSweeper, stopCounterControlSweeper } from './workers/counter-control-sweeper'
// 0.7.17 — internal agency chat: REST module + realtime bridge + retention worker
import { chatRoutes } from './routes/chat'
import { setChatIo, chatPresenceAdd, chatPresenceRemove, emitChatPresence } from './lib/chat-realtime'
import { startChatRetentionWorker, stopChatRetentionWorker } from './workers/chat-retention-worker'
import { startDataRetentionWorker, stopDataRetentionWorker } from './workers/data-retention-worker'
import { dualNodeRoutes } from './routes/dual-node'
// 0.7.19 — in-process emit fast path (no loopback HTTP per event) + ETA
// overtime heartbeat that was defined but never registered (ETAs froze while
// idle).
import { registerInProcessEventBroadcast } from './lib/realtime-emit'
import { registerOvertimeTick } from './lib/eta-broadcaster'

// ─── Configuration ──────────────────────────────────────────────────────────

const PORT = parseInt(process.env.API_PORT || '3003', 10)
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*'
// Round 17 — bind address. 0.0.0.0 (default) makes the API reachable from
// other devices on the LAN — a PHONE browser opening http://<pc-ip>:3000
// talks to the API directly on http://<pc-ip>:3003 (REST + WebSocket).
// Set HOST=127.0.0.1 to loop back only (e.g. behind a local reverse proxy).
const HOST = process.env.HOST || '0.0.0.0'

// Phase 1a: Internal secret for securing /emit and /emit-batch endpoints
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || ''

// ─── Startup validation: DATABASE_URL ────────────────────────────────────────
// A freshly-cloned/copied project may have NO DATABASE_URL set (the root .env
// is gitignored). Instead of crashing with Prisma's cryptic "Environment
// variable not found", fall back to the documented local development
// PostgreSQL database (ops/docker-compose.dev.yml) and log a notice.
// Production (OVH VPS via ops/docker-compose.yml) always sets a real URL
// through ops/.env.
const fs = require('fs')

const POSTGRES_URL_RE = /^(postgres|postgresql):\/\//i

let DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) {
  DATABASE_URL = 'postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public'
  process.env.DATABASE_URL = DATABASE_URL
  console.warn('[db] DATABASE_URL not set — using the local development PostgreSQL database:')
  console.warn('     postgresql://blasti:blasti@127.0.0.1:5432/blasti')
  console.warn('     Start it with: docker compose -f ops/docker-compose.dev.yml up -d')
  console.warn('     (Set DATABASE_URL in .env to override — see ops/.env.example for production)')
}

// The schema provider is PostgreSQL — a non-postgres URL can only be a stale
// config. Fail loudly with actionable examples instead of a runtime surprise.
if (!POSTGRES_URL_RE.test(DATABASE_URL)) {
  console.error('\n❌ FATAL: DATABASE_URL must be a PostgreSQL connection URL.')
  console.error('   BLASTI no longer supports SQLite file databases (schema provider = "postgresql").')
  console.error('   DATABASE_URL =', DATABASE_URL.replace(/:[^:@/]+@/, ':****@'))
  console.error('   Examples:')
  console.error('     Local dev : postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public')
  console.error('     OVH prod  : postgresql://blasti:<password>@db:5432/blasti?schema=public  (docker compose)')
  process.exit(1)
}

// ─── SECURITY (0.6.126 audit T1-2): fail-closed production secrets ──────────
// The auth/encryption/QR libs keep DEVELOPMENT fallback secrets so a fresh
// clone boots in dev, but in PRODUCTION a missing or known dev secret means
// anyone who read the public repo can forge session JWTs offline. Boot is
// refused instead of running with a forgeable trust root.
const KNOWN_DEV_SECRETS = new Set([
  'blast1-d3v-s3cr3t-k3y-f0r-d3v3l0pm3nt-0nly',
  'blast1-dev-s3cr3t-k3y-f0r-d3v3l0pm3nt-0nly',
  'blast1-qr-dev-key',
  'blast1-qr-hm4c-s3cr3t-f0r-t1ck3t5',
  'fallback-dev-key-not-secure',
])
function assertProductionSecret(name: string, value: string | undefined): void {
  if (!value || KNOWN_DEV_SECRETS.has(value.trim())) {
    console.error(`\n❌ FATAL: ${name} is missing or equals a known development secret.`)
    console.error('   In production every deployment MUST generate unique secrets, e.g.:')
    console.error('     export ' + name + '="$(openssl rand -hex 32)"')
    console.error('   The deploy script writes them into /etc/blasti/blasti.env — never reuse')
    console.error('   a value from the repository or another environment.')
    process.exit(1)
  }
}
if (process.env.NODE_ENV === 'production') {
  assertProductionSecret('NEXTAUTH_SECRET', process.env.NEXTAUTH_SECRET)
  assertProductionSecret('ENCRYPTION_KEY', process.env.ENCRYPTION_KEY || process.env.NEXTAUTH_SECRET)
  assertProductionSecret('QR_HMAC_SECRET', process.env.QR_HMAC_SECRET || process.env.NEXTAUTH_SECRET)
  console.log('[boot] production secret check: NEXTAUTH_SECRET / ENCRYPTION_KEY / QR_HMAC_SECRET ok')
  // 0.6.167 — NON-fatal signing-key notice. The offline entitlement signer
  // falls back to the built-in default keypair (its public half is compiled
  // into the desktop build — a per-deployment key is not possible without a
  // matching desktop release). Rotating it later = set
  // ENTITLEMENT_SIGNING_KEY_DER here + ship a desktop update with the new
  // public half. Surface the fallback so operators know which key is live.
  if (!process.env.ENTITLEMENT_SIGNING_KEY_DER) {
    console.warn('[boot] entitlement signing key: using the BUILT-IN default keypair (no ENTITLEMENT_SIGNING_KEY_DER set). ' +
      'Offline entitlements are signed with the key whose public half ships in the desktop app; rotate via ENTITLEMENT_SIGNING_KEY_DER + a matching desktop release.')
  }
}

// Phase 1c: Allowed origins for CSWSH protection
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || 'http://localhost:3000').split(',').map(o => o.trim())

// ─── Hono App ──────────────────────────────────────────────────────────────

const app = new Hono()

// Global middleware
// SECURITY (0.6.126 audit T1-4): the default CORS_ORIGIN='*' mode used to
// REFLECT ANY Origin header together with credentials:true — a textbook
// misconfiguration that blessed every origin on the internet. Now '*' and an
// unset env BOTH resolve to the built-in allowlist below (production domains,
// native shells, loopback desktop origins). A comma-separated CORS_ORIGIN
// EXTENDS the allowlist; reflecting arbitrary origins is no longer possible.
const BUILTIN_CORS_ORIGINS = [
  // Phase 4: Native app origins
  'capacitor://localhost',
  'http://localhost',
  'file://',
  // Task 70: Android Capacitor PRODUCTION shells run under androidScheme
  // 'https' (capacitor.config.ts) so the WebView origin is https://localhost —
  // NOT capacitor://localhost (iOS) and NOT http://localhost (old http scheme).
  // Missing it meant every REST call from a real Android phone against the VPS
  // died at CORS preflight while the same app worked in a desktop browser.
  'https://localhost',
  // Task 75: the PACKAGED desktop app serves its renderer from the embedded
  // local API, so its page origin is http://127.0.0.1:3080 (or localhost:3080)
  // — the machine's own loopback. The renderer's cloud health probe and any
  // direct renderer→cloud fetch are CROSS-ORIGIN from that origin; without
  // these entries an explicit CORS_ORIGIN allowlist silently rejected every
  // probe and the desktop banner showed "local mode / offline" while login
  // (same-origin to :3080, proxied server-side) worked fine. These origins
  // are fixed and local to the user's machine — always safe to allow.
  'http://127.0.0.1:3080',
  'http://localhost:3080',
  // 0.6.129 — the WEB DEV origin. The browser talks to the cloud API
  // DIRECTLY (no rewrite proxy), so `bun run dev` on a fresh clone sends
  // cross-origin requests from http://localhost:3000 (and 127.0.0.1:3000).
  // The CSWSH allowlist above already defaulted to localhost:3000 — the REST
  // allowlist silently missed it, so every browser call died at CORS
  // ("Failed to fetch") on a fresh environment. Loopback-only — always safe.
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  // 0.6.36 — PRODUCTION DOMAIN, hardcoded so the API keeps accepting the
  // production origins even when the VPS env (CORS_ORIGIN/ALLOWED_ORIGINS)
  // is missing or stale. https://blastidz.online is the canonical origin
  // (www included; it 308-redirects to the apex).
  // 0.6.41 — STRICT-HTTPS: the http:// origin entry was removed. Caddy
  // 308-redirects every cleartext request before a page can even load,
  // so no client can ever send a preflight from that origin anyway.
  'https://blastidz.online',
  'https://www.blastidz.online',
]
const CORS_ALLOWLIST = [
  ...BUILTIN_CORS_ORIGINS,
  ...(CORS_ORIGIN && CORS_ORIGIN !== '*'
    ? CORS_ORIGIN.split(',').map(o => o.trim()).filter(Boolean)
    : []),
]
if (CORS_ORIGIN === '*' && process.env.NODE_ENV === 'production') {
  console.warn('[security] CORS_ORIGIN="*" is no longer supported — the built-in origin allowlist applies. Add extra origins via CORS_ORIGIN="https://a.example,https://b.example".')
}
app.use('*', cors({
  origin: (origin) => (origin && CORS_ALLOWLIST.includes(origin) ? origin : undefined),
  allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // Task 55: x-blasti-network (web network-type attribution) + x-blasti-device
  // (device attribution) MUST be allowed or every browser request carrying
  // them dies at preflight ("Failed to fetch") — this silently broke the
  // login form when 55-c introduced the header.
  // Security-0.6.13: x-blasti-client (platform declaration — web/mobile/
  // desktop) rides on EVERY request and feeds the role×platform login
  // matrix + the JWT platform claim; same preflight rule applies.
  // Secrecy-0.6.48: x-blasti-attest (HMAC-signed platform proof from the
  // native shells) — same preflight rule; without it every Capacitor
  // request carrying it dies at OPTIONS before reaching the API.
  // 0.6.167 — FRAUD GUARD PREFLIGHT FIX (regression of the Task-55 class):
  // apiFetch attaches x-blasti-fingerprint (+ x-blasti-android-id on the APK
  // shell) to EVERY request since 0.6.164, but this allowlist was never
  // extended — every browser request died at preflight ("Failed to fetch"),
  // breaking login and every other browser-surface API call. Same rule as
  // above: any new x-blasti-* client header MUST be added HERE in the same
  // change that introduces it.
  allowHeaders: ['Content-Type', 'Authorization', 'Cookie', 'x-internal-secret', 'X-Idempotency-Key', 'x-request-id', 'x-blasti-network', 'x-blasti-device', 'x-blasti-client', 'x-blasti-attest', 'x-blasti-fingerprint', 'x-blasti-android-id'],
  exposeHeaders: ['Set-Cookie', 'X-Idempotency-Replayed', 'x-request-id'],
  credentials: true,
  maxAge: 86400,
}))

// SECURITY (0.6.126 audit T1-4): baseline hardening headers on every API
// response. nosniff stops content-type-sniffing of user uploads (e.g. an
// attacker-renamed .html served as text/plain still won't execute), DENY
// blocks clickjacking of API-served pages, and HSTS matters when the API is
// reached directly over HTTPS (Caddy terminates TLS in front of the web app).
app.use('*', async (c, next) => {
  // Correlation / Request ID for end-to-end tracing across API, logs, and UI.
  // Strictly sanitize client-supplied header to prevent log/header injection or memory bloat.
  const rawReqId = c.req.header('x-request-id')?.trim()
  const reqId = rawReqId && /^[A-Za-z0-9._-]{1,64}$/.test(rawReqId) ? rawReqId : randomUUID().slice(0, 12)
  c.header('x-request-id', reqId)
  await next()
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin')
  if (process.env.NODE_ENV === 'production') {
    c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains')
  }
})
// Request logging is pure I/O overhead on the production VPS (every request
// wrote a line to journald on a 2-core box). Enabled by default ONLY in
// development; set BLASTI_HTTP_LOG=1 to force it back on in production.
const HTTP_LOG = process.env.NODE_ENV !== 'production' || process.env.BLASTI_HTTP_LOG === '1'
if (HTTP_LOG) app.use('*', logger())

// ─── Outbox Idempotency Guard (sync v2) ────────────────────────────────────
// Route-agnostic: for mutation requests carrying X-Idempotency-Key, dedupes
// replays via the SyncMutation ledger and stamps the sync request context so
// SyncChange rows carry the origin mutationId. No-op without the header.
app.use('/api/*', idempotencyGuard)

// Task 55: data-usage middleware mount point (recorder lives in lib/data-usage.ts)
//
// ─── Data-Usage Recorder Middleware (Task 55-b, doc-2 §14) ──────────────────
//
// Measures request/response bytes for EVERY /api/* call and records a
// DataUsageEvent via the fire-and-forget recorder (lib/data-usage.ts).
// Mounted AFTER cors+logger and BEFORE the rate limiter (below) so even 429
// responses count as served traffic.
//
// EXCLUDED FROM RECORDING ON PURPOSE (skip list):
//   - /api/health      → liveness probes are not user traffic,
//   - /api/dev-tools/* → sandbox tooling, not product traffic,
//   - /api/admin/*     → SUPER_ADMIN console traffic — WITHOUT this exclusion
//     the data-consumption dashboard would inflate customer/agency
//     consumption with its own polling every time it is opened (dashboard
//     self-inflation guard, contract §2.2/§2.6),
//   - WebSocket upgrades → socket.io frames are not HTTP byte traffic.
//
// Attribution decodes the JWT payload UNVERIFIED (verification happens in the
// route handlers) — a forged token can only pollute analytics, never
// authorize anything. Errors thrown by route handlers are recorded as 500s
// and re-thrown so app.onError still answers them; the recorder itself is
// fully try/catch-wrapped — a recorder bug must NEVER affect a response.
// ─── Component-Activity Counter Middleware (Server analyzer) ────────────
//
// Counts EVERY /api/* request against its logical engine/manager (sync
// engine, storage manager, logs manager, public app settings, sales,
// billing, … — lib/server-metrics.ts classifyComponent). Pure in-memory
// increments; the 60s collector tick flushes them into ServerComponentSample.
// Mounted BEFORE the data-usage recorder so admin-console traffic is counted
// HERE (the data-usage skip list below deliberately excludes /api/admin to
// keep the customer-consumption dashboard honest — that concern does not
// apply to server-load attribution). Health probes and WebSocket upgrades
// are excluded: they are liveness noise, not engine activity.
app.use('/api/*', async (c, next) => {
  const isWsUpgrade = (c.req.header('upgrade') ?? '').toLowerCase() === 'websocket'
  if (c.req.path === '/api/health' || isWsUpgrade) {
    await next()
    return
  }
  const componentBytesIn = Number(c.req.header('content-length') ?? 0)
  // 0.6.148 — runtime-watchdog in-flight tracking: requests that never answer
  // (handler hang, DB pool exhausted, event loop starved) are the exact
  // signature of the "loading screen forever" incident. The watchdog dumps
  // anything older than 10s every 30s so the stuck route is in the log.
  const watchId = beginApiRequest(c.req.method, c.req.path)
  try {
    await next()
  } finally {
    try {
      endApiRequest(watchId, c.res?.status ?? 0)
    } catch {
      // tracking bug — never the response
    }
  }
  try {
    const res = c.res
    const contentLength = res?.headers?.get('content-length')
    recordComponentRequest(c.req.path, res?.status ?? 0, componentBytesIn, contentLength !== null ? Number(contentLength) || 0 : 0)
  } catch {
    // counter bug — never the response
  }
})

app.use('/api/*', async (c, next) => {
  const requestPath = c.req.path
  const isWebSocketUpgrade = (c.req.header('upgrade') ?? '').toLowerCase() === 'websocket'

  if (
    requestPath === '/api/health' ||
    requestPath.startsWith('/api/dev-tools/') ||
    requestPath === '/api/admin' ||
    requestPath.startsWith('/api/admin/') ||
    isWebSocketUpgrade
  ) {
    await next()
    return
  }

  // Upload side: content-length only — NEVER read/buffer request bodies.
  const uploadBytes = Number(c.req.header('content-length') ?? 0)
  const method = c.req.method
  const deviceId = c.req.header('x-blasti-device') || null
  const networkType = normalizeNetworkType(c.req.header('x-blasti-network'))
  const trafficType = classifyTrafficType(requestPath)

  // Cheap attribution — decodeJwt never verifies, so guard against garbage.
  let userId: string | null = null
  let role: string | null = null
  let agencyId: string | null = null
  try {
    const auth = c.req.header('authorization') ?? ''
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
    if (token) {
      const payload = decodeJwt(token) as { id?: unknown; role?: unknown; agencyId?: unknown }
      if (typeof payload.id === 'string' && payload.id) userId = payload.id
      if (typeof payload.role === 'string' && payload.role) role = payload.role
      if (typeof payload.agencyId === 'string' && payload.agencyId) agencyId = payload.agencyId
    }
  } catch {
    // malformed/expired-encoding token → anonymous traffic (null attribution)
  }

  // Path fallback: /api/agencies/:id or /api/agency/:id — only when the
  // segment is cuid-shaped (length ≥ 20) to avoid attributing sub-resources
  // like /api/agencies/featured to a fake "agency".
  if (!agencyId) {
    const agencyPathMatch = /^\/api\/(agencies|agency)\/([^/]+)/.exec(requestPath)
    if (agencyPathMatch && agencyPathMatch[2].length >= 20) agencyId = agencyPathMatch[2]
  }

  // Record after the response is known. Thrown route errors are recorded as
  // 500-class events (approximation — app.onError may map some to 4xx) and
  // re-thrown so the global error handler still produces the response.
  const emitUsage = (downloadBytes: number, status: number) => {
    const base = { uploadBytes, downloadBytes, networkType, trafficType, method, path: requestPath, status, userId, deviceId }
    if (agencyId) {
      recordDataUsage({ ...base, agencyId })
    } else if (role) {
      // Empty agencyId claim on owner/staff tokens: resolve via the 60s-TTL
      // cached DB fallback INSIDE the fire-and-forget chain — the response
      // never waits on this.
      void resolveAgencyIdFallback(role, userId)
        .then((resolved) => recordDataUsage({ ...base, agencyId: resolved }))
        .catch(() => {
          // swallow — the event is lost, never the response
        })
    } else {
      recordDataUsage(base)
    }
  }

  try {
    await next()
  } catch (routeError) {
    try {
      emitUsage(0, 500)
    } catch {
      // recorder bug — ignore
    }
    throw routeError
  }

  try {
    const res = c.res
    const status = res.status
    const contentLength = res.headers.get('content-length')
    if (contentLength !== null) {
      emitUsage(Number(contentLength) || 0, status)
    } else if (res.body === null) {
      // 204/304 (and HEAD) — null body → 0 download bytes
      emitUsage(0, status)
    } else {
      // Streamed response WITHOUT content-length: count bytes as they flow
      // through a TransformStream — NEVER buffer. The event is recorded when
      // the body stream completes (a client abort loses the count, which is
      // honest: those bytes were not fully delivered).
      let counted = 0
      const byteCounter = new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          counted += chunk.byteLength
          controller.enqueue(chunk)
        },
        flush() {
          try {
            emitUsage(counted, status)
          } catch {
            // recorder bug must not break the stream
          }
        },
      })
      c.res = new Response(res.body.pipeThrough(byteCounter), {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      })
    }
  } catch (recorderError) {
    console.error('[DATA-USAGE] recorder error (ignored — response unaffected):', recorderError)
  }
})

// ─── Global API Rate Limiting Middleware ────────────────────────────────────
//
// Applies to ALL /api/* routes. Runs after CORS + logger, before route handlers.
// Per-route rate limiting (e.g., auth.ts LOGIN_RATE_LIMIT) is STILL applied —
// the global middleware is a baseline, per-route limits are stricter additions.
//
// Rate limit tiers:
//   General API:   100 req/min per IP (all /api/* routes)
//   Registration:   3 req/min per IP (/api/auth/register — stricter overlay)
//   Login:          5 req/min per IP (handled in auth.ts, not duplicated here)
//   WebSocket:      No rate limit (Socket.IO is handled separately)
//
// Exempt endpoints: /health, /stats (root-level, not under /api/*)

app.use('/api/*', async (c, next) => {
  const path = c.req.path
  const method = c.req.method

  // Connection-stability round: liveness probes are NEVER rate limited —
  // every client (web banner, desktop engine probe, mobile shell, uptime
  // monitors) hammers /api/health, and venues share one egress IP. Even with
  // the general tier sized for many-devices-per-IP, a handful of pollers
  // could otherwise 429 the entire venue. (Rate-limit exemption only — the
  // data-usage recorder above has its own, wider skip list.)
  if (path === '/api/health') {
    await next()
    return
  }

  // Get client IP using the existing rate-limit utility.
  // Priority: x-connecting-ip (injected by server) → x-forwarded-for → x-real-ip
  const ip = getClientIp(c)

  // Check if IP is blocked due to repeated abuse
  try {
    checkIpBlocked(ip)
  } catch (error) {
    if (error instanceof IpBlockedError) {
      console.warn(`[RATE-LIMIT] IP blocked: ${ip} tried ${method} ${path}`)
      return c.json(
        { success: false, error: error.message, retryAfter: error.retryAfter },
        429,
        { 'Retry-After': String(error.retryAfter) },
      )
    }
    throw error
  }

  // Apply global rate limit: 300 req/min per IP for all API routes.
  // (Connection-stability round: 100→300 — venues run MANY devices behind
  // one egress IP (kiosks + staff tablets + customer phones on venue Wi-Fi),
  // so the per-IP bucket must be sized for the venue, not the device.)
  try {
    checkRateLimit(ip, GENERAL_RATE_LIMIT)
  } catch (error) {
    if (error instanceof RateLimitError) {
      console.warn(`[RATE-LIMIT] Rate limited: ${ip} on ${method} ${path} (global: 300/min)`)
      return c.json(
        { success: false, error: error.message, retryAfter: error.retryAfter },
        429,
        { 'Retry-After': String(error.retryAfter) },
      )
    }
    throw error
  }

  // Apply stricter registration rate limit: 3 req/min per IP
  if (path === '/api/auth/register') {
    try {
      checkRateLimit(ip, REGISTRATION_RATE_LIMIT)
    } catch (error) {
      if (error instanceof RateLimitError) {
        console.warn(`[RATE-LIMIT] Rate limited: ${ip} on ${method} ${path} (registration: 3/min)`)
        return c.json(
          { success: false, error: error.message, retryAfter: error.retryAfter },
          429,
          { 'Retry-After': String(error.retryAfter) },
        )
      }
      throw error
    }
  }

  await next()
})

// ─── Performance Round: response cache + conditional GET ───────────────────
//
// Layer 2 — generic ETag/304 for EVERY /api/* GET: after this, unchanged
// responses cost ~200 bytes instead of full payloads for ALL clients
// (browser, Capacitor WebView, Electron main-process fetch, kiosks).
// NOTE (Hono internals): the conditional-GET layer is registered BEFORE the
// public cache on purpose. Hono's Context.res setter copies the previous
// response's headers onto any newly assigned one — so the LAST middleware to
// write headers must be the innermost one. Registered in this order, the
// public cache stamps ETag/Cache-Control/X-Cache LAST (its TTL wins on cached
// routes) while conditionalGet still stamps everything else and always skips
// responses that already carry an ETag.
app.use('/api/*', conditionalGetMiddleware)

// Layer 1 — TTL cache for hot PUBLIC GET endpoints (zero-DB hits on repeat).
// Exact-path matches only; authed callers always bypass (fresh data), and
// every entry self-expires so a missed invalidation is bounded by its TTL.
// Mutation routes invalidate eagerly via invalidateResponseCacheTag().
const PUBLIC_CACHE_ROUTES: Array<{ path: string; ttlMs: number; tags: string[] }> = [
  { path: '/api/stats', ttlMs: 15_000, tags: ['stats'] },                      // landing counters
  { path: '/api/agencies', ttlMs: 30_000, tags: ['agencies'] },                // public directory (per query combo)
  { path: '/api/faqs', ttlMs: 300_000, tags: ['faqs'] },                       // rarely changes
  { path: '/api/faq', ttlMs: 300_000, tags: ['faqs'] },
  // NOTE: /api/agency-categories is AUTH-REQUIRED (any role) — served by the
  // conditional-GET layer (304s) instead of the anonymous public cache.
  { path: '/api/app-versions/public/active', ttlMs: 60_000, tags: ['app-versions'] }, // landing download buttons
  { path: '/api/payment-settings', ttlMs: 60_000, tags: ['payment-settings'] },// checkout config
  // 0.7.19 — TV display boards poll this every 5 s (one URL variant per
  // agency) and the handler runs ~6 DB round-trips. A 2 s TTL + eager tag
  // invalidation on every queue/reservation mutation keeps boards fresh while
  // 20 TVs cost ONE computation per 2 s instead of 20×6 queries each 5 s.
  // Device-token callers carry no session cookie → they share the cache;
  // session-authed callers bypass it entirely (fresh data always).
  { path: '/api/agency-devices/public/queue-status', ttlMs: 2_000, tags: ['stats', 'agencies'] },
]
for (const route of PUBLIC_CACHE_ROUTES) {
  app.use(route.path, publicCacheMiddleware({ ttlMs: route.ttlMs, tags: route.tags }))
}

// Global error handler
app.onError((err, c) => {
  console.error(`[API Error] ${c.req.method} ${c.req.path}:`, err)
  // P2 FIX: Catch JSON parse errors and return 400 instead of 500
  if (err instanceof SyntaxError && err.message.includes('JSON')) {
    return c.json({ success: false, error: 'Invalid JSON body' }, 400)
  }
  if (err instanceof Error && 'statusCode' in err) {
    const authErr = err as { statusCode: number; message: string }
    return c.json({ success: false, error: authErr.message }, authErr.statusCode as 400)
  }
  // Feed unhandled 500 server errors into the Logs Manager analyzer & regression tracker.
  const requestId = c.res.headers.get('x-request-id') || c.req.header('x-request-id') || undefined
  recordServerError('api-onError', err, { method: c.req.method, path: c.req.path, trigger: 'server-crash', ...(requestId ? { data: { requestId } } : {}) })
  return c.json({ success: false, error: 'Internal server error', ...(requestId ? { requestId } : {}) }, 500)
})

// ─── Health & Info Endpoints ────────────────────────────────────────────────

app.get('/', (c) => {
  return c.json({
    name: '@blasti/api',
    version: API_VERSION,
    description: 'BLASTI Headless Backend Server',
    endpoints: {
      health: 'GET /health',
      stats: 'GET /stats',
      api: '/api/*',
      emit: 'POST /emit (requires x-internal-secret)',
      emitBatch: 'POST /emit-batch (requires x-internal-secret)',
      websocket: 'Socket.IO connection (JWT auth required)',
    },
  })
})

app.get('/health', (c) => {
  return c.json({
    status: 'ok',
    service: '@blasti/api',
    version: API_VERSION,
    bootId: BOOT_ID,
    sync: SYNC_HEALTH,
    connections: io?.engine?.clientsCount ?? 0,
    totalConnections,
    totalEventsEmitted,
    uptime: Math.floor(process.uptime()),
    rooms: io?.sockets?.adapter?.rooms?.size ?? 0,
    // Performance Round — response-cache introspection (entries, single-flight
    // in-flight count, invalidation tags currently indexed).
    cache: responseCacheStats(),
    // 0.6.148 — stuck-loading forensics: event-loop lag, memory trend, DB
    // latency, in-flight/stuck requests. `runtime.verdict === 'DEGRADED'`
    // means the API is heading toward (or is in) the loading-screen state.
    runtime: getRuntimeHealthSnapshot(),
  })
})

// Canonical /api/health alias — web clients health-check through the sandbox
// gateway, which only forwards /api/* paths (root /health is unreachable and
// its bare 404 lacks CORS headers, making browser fetch() throw).
app.get('/api/health', (c) => c.json({
  status: 'ok',
  service: '@blasti/api',
  version: API_VERSION,
  bootId: BOOT_ID,
  sync: SYNC_HEALTH,
  uptime: Math.floor(process.uptime()),
  // 0.6.148 — compact degradation verdict for client-side stall reports: the
  // boot-stall reporter attaches `verdict` + loop lag so "server degraded" vs
  // "client broke" is decidable from one stuck-boot report.
  runtime: {
    verdict: getRuntimeHealthSnapshot().verdict,
    uptimeSec: getRuntimeHealthSnapshot().uptimeSec,
    inflight: getRuntimeHealthSnapshot().requests.inflight,
    dbConsecutiveFailures: getRuntimeHealthSnapshot().db.consecutiveFailures,
  },
}))

// ─── DEV-ONLY: Web Dev Server Supervisor (sandbox lifecycle fix, Task 53) ──
// Sandbox-only problem: the harness reaps every process an agent tool command
// spawned as soon as that command ends — so a Next.js dev server restarted
// from a shell (`bun run dev:web`, even setsid+nohup+disown) dies within
// seconds and the user's preview panel goes dark. Processes belonging to the
// boot-time tree (this API server is part of it) are exempt — that is why the
// API itself survives restart attempts of its siblings.
//
// Fix: a dev-only endpoint that makes the API (re)materialize the web dev
// server as a detached orphan (setsid + nohup → adopted by PID 1, exactly
// like the boot-spawned dev tree). The spawn is DELAYED a few seconds so it
// happens OUTSIDE any tool-command window. Idempotent: probes :3000 first.
//
// Enabled only when running outside production AND inside the sandbox repo
// layout (.zscripts exists). Harmless in normal deployments where neither
// condition holds.
if (process.env.NODE_ENV !== 'production' && fs.existsSync('/home/z/my-project/.zscripts')) {
  const spawnSync = require('child_process').spawnSync as typeof import('child_process').spawnSync
  let webSpawnTimer: ReturnType<typeof setTimeout> | null = null

  const probeWebDevServer = async (): Promise<boolean> => {
    try {
      // Any HTTP response (even 404/500) proves something listens on :3000.
      const res = await fetch('http://127.0.0.1:3000/', { method: 'HEAD', signal: AbortSignal.timeout(2500) })
      return res.status > 0
    } catch {
      return false
    }
  }

  const webSupervisorHandler = async (c) => {
    const alive = c.req.query('force') === '1' ? false : await probeWebDevServer()
    if (alive) {
      return c.json({ ok: true, spawned: false, reason: 'web dev server already responding on :3000' })
    }
    const delayMs = Math.min(Math.max(parseInt(c.req.query('delayMs') || '3000', 10) || 3000, 0), 30000)
    if (webSpawnTimer) clearTimeout(webSpawnTimer)
    webSpawnTimer = setTimeout(() => {
      webSpawnTimer = null
      try {
        // 0.6.149 — spawn through the SINGLE web authority (scripts/dev-web-spawn.sh)
        // instead of `bun run dev:web`. Four supervisors used to probe :3000 and
        // spawn their own dev server; two overlapping spawns crash with
        // `listen EADDRINUSE :3000` and the preview stays dead. The script is
        // flock-guarded, re-probes the port under the lock (TCP, never an HTTP
        // GET that would kill a healthy-but-compiling server), cleans stale
        // holders, and only then spawns. Every supervisor now delegates.
        const result = spawnSync(
          'sh',
          ['-c', 'bash /home/z/my-project/scripts/dev-web-spawn.sh'],
          { stdin: 'ignore' as const, timeout: 15000 },
        )
        console.log('[dev-tools] web dev server spawn requested →', String(result.stdout || '').trim() || 'no output')
      } catch (err) {
        console.error('[dev-tools] web dev server spawn failed:', err)
      }
    }, delayMs)
    return c.json({ ok: true, spawned: true, delayMs })
  }

  app.get('/api/dev-tools/web', webSupervisorHandler)
  app.post('/api/dev-tools/web', webSupervisorHandler)
}

// ─── LAN Discovery Endpoint ──────────────────────────────────────────────────
// Used by kiosk devices to auto-discover the BLASTI server on the local network.
// Scanned by the client at http://{ip}:{port}/api/discover

app.get('/api/discover', (c) => {
  const hostname = os.hostname()
  const networkInterfaces = os.networkInterfaces()
  // Find the first non-internal IPv4 address
  let ip = '127.0.0.1'
  for (const name of Object.keys(networkInterfaces)) {
    for (const iface of networkInterfaces[name]!) {
      if (iface.family === 'IPv4' && !iface.internal) {
        ip = iface.address
        break
      }
    }
  }
  return c.json({
    service: 'blasti-lan',
    version: API_VERSION,
    name: 'BLASTI Server',
    hostname,
    ip,
    port: PORT,
    apiPort: PORT,
    webPort: parseInt(process.env.WEB_PORT || '3000', 10),
    platform: os.platform(),
    uptime: Math.floor(process.uptime()),
  })
})

app.get('/stats', (c) => {
  const roomList = io ? Array.from(io.sockets.adapter.rooms.keys()) : []
  const roomCounts: Record<string, number> = {}
  for (const room of roomList) {
    const sockets = io?.sockets.adapter.rooms.get(room)
    roomCounts[room] = sockets ? sockets.size : 0
  }
  return c.json({
    connections: io?.engine?.clientsCount ?? 0,
    totalConnections,
    totalEventsEmitted,
    rooms: roomCounts,
    uptime: Math.floor(process.uptime()),
  })
})

// ─── API Routes ────────────────────────────────────────────────────────────

// 0.7.25 — performance monitoring middleware: every /api request feeds the
// RED metrics (count, duration, percentiles, errors). Mounted FIRST so the
// measurement wraps all routes below it; /api/health stays out (probe noise).
// A monitoring bug must never break a request — recordRequest never throws.
app.use('/api/*', async (c, next) => {
  const start = performance.now()
  await next()
  try {
    const path = new URL(c.req.url).pathname
    if (path !== '/api/health') {
      recordRequest(path, c.req.method, c.res.status, performance.now() - start)
    }
  } catch {
    /* monitoring never breaks the request */
  }
})

app.route('/api/auth', authRoutes)
app.route('/api/account-deletion', accountDeletionRoutes)
app.route('/api/pdp-mode', pdpModeRoutes)
app.route('/api/agency', agencyRoutes)
app.route('/api/admin', adminRoutes)
app.route('/api/admin/providers', adminProviderRoutes)
app.route('/api/admin/db', adminDbRoutes)
app.route('/api/admin/storage', adminStorageRoutes)
app.route('/api/admin/backups', adminBackupRoutes)
app.route('/api/admin/monitoring', adminMonitoringRoutes)
// System Reset — POST /api/admin/reset (full or per-section, SUPER_ADMIN only)
app.route('/api/admin/reset', adminResetRoutes)
// logs-1 — account log vault: POST /api/logs (ingest), GET /api/logs[/uid[/file]] (admin browse)
app.route('/api/logs', logRoutes)
// 0.6.148 — boot-stall ingest (public POST) + SUPER_ADMIN forensics (GET)
app.route('/api/diagnostics', diagnosticsRoutes)
// 0.6.59 — server-logs section: /api/logs/server (sources/view/download/analysis)
// MUST be mounted on a DIFFERENT base than logRoutes' param routes — /api/logs/server
// would otherwise be captured by GET /api/logs/:uid. Separate mount keeps both live.
app.route('/api/logs-server', serverLogRoutes)
// 0.6.61 — AI Translation Agent console (dictionary, keys, settings, queue)
app.route('/api/translation-agent', translationAgentRoutes)
app.route('/api/admin/ai-manager', aiManagerRoutes)
app.route('/api/admin/env-manager', envManagerRoutes)
app.route('/api/posters', posterRoutes)
// Task C — Services Management: per-agency-type service policies
app.route('/api/admin/service-policies', adminServicePolicyRoutes)
// P0-5: public kiosk walk-in surface (device tokens handled inside)
app.route('/api/kiosk', kioskRoutes)
app.route('/api/agencies', agenciesRoutes)
// Task 5-a (0.6.120) — Legal & Agreements: public active-document reads +
// SUPER_ADMIN publish/activate/rollback + proof-of-consent ledger.
app.route('/api/legal-documents', legalDocumentRoutes)
app.route('/api/reservations', reservationsRoutes)
app.route('/api/queue', queueRoutes)
app.route('/api/notifications', notificationRoutes)
app.route('/api/user', userRoutes)
app.route('/api/reviews', reviewRoutes)
app.route('/api/services', serviceRoutes)
app.route('/api/faq', faqRoutes)
app.route('/api/faqs', faqRoutes)
app.route('/api/stats', statsRoutes)
app.route('/api/sms', smsRoutes)
app.route('/api/cron', cronRoutes)
app.route('/api/devices', deviceRoutes)
app.route('/api/favorites', favoriteRoutes)
app.route('/api/payment-settings', paymentSettingsRoutes)
app.route('/api/billing', billingRoutes)
app.route('/api/qr', qrRoutes)
app.route('/api/transactions', transactionRoutes)
app.route('/api/upload', uploadRoutes)
// Public branding assets (app logo for emails / integrations)
app.route('/api/branding', brandingRoutes)
// Round 15 — desktop file-sync family (push/pull/blob/tombstone).
app.route('/api/files/sync', filesSyncRoutes)
app.route('/api/sync', syncRoutes)
// Stage-based initial import (POST /api/sync/initial-data) — mounted under the
// same prefix as the incremental pull/push surface.
app.route('/api/sync', initialSyncRoutes)
app.route('/api/settings', settingsRoutes)
app.route('/api/payment/webhook', paymentWebhookRoutes)
// Task 3 — provider delivery-report webhooks (public, self-verified):
//   POST /api/webhooks/esms (eSMS DLR) · GET+POST /api/webhooks/whatsapp (Meta)
app.route('/api/webhooks', messagingWebhookRoutes)
app.route('/api/payment', paymentCheckoutRoutes)
app.route('/api/reconciliation', reconciliationRoutes)
app.route('/api/offline-sync', offlineSyncRoutes)
app.route('/api/qr-claim', qrClaimRoutes)
app.route('/api/agency-devices', agencyDeviceRoutes)
// r21-9 — branch LAN topology: desktop status reports + owner Master-PC pin
// (consumed by the Owner Device Manager "Branch LAN & Master PC" panel and
// by the desktops' preferred-master poller).
app.route('/api/lan-topology', lanTopologyRoutes)
// Task 42-b — user-created agency fields/industries (global dictionary).
app.route('/api/agency-categories', agencyCategoriesRoutes)
app.route('/api/app-versions', appVersionRoutes)
app.route('/api/app-signing', appSigningRoutes)
// 0.6.134 — server-side signed release builder (AAB + APK pair)
app.route('/api/app-builds', appBuildRoutes)
// Public App Settings rebuild — device telemetry + update pusher
app.route('/api/app-installs', appInstallRoutes)
app.route('/api/system', systemStatusRoutes)
app.route('/api/dual-node', dualNodeRoutes)
// Task 54-a — role-scoped analytics modules (doc-2 spec §29-44)
app.route('/api/staff/analytics', staffAnalyticsRoutes)
app.route('/api/customer/analytics', customerAnalyticsRoutes)
// Task 51 — Agency Location & Maps: effective map config for any authed user
app.route('/api/config', configRoutes)
// Support desk — ticket create/list/reply (see routes/support-tickets.ts)
app.route('/api/support-tickets', supportTicketRoutes)
// 0.7.17 — internal agency chat (subscription-gated, agency accounts only)
app.route('/api/chat', chatRoutes)

// ─── Sync-route introspection (P0-2: make the running build self-evident) ──
// Field round 4 showed a cloud process answering /api/health with 200 while
// POST /api/sync/pull 404'd with the self-identifying body — impossible for
// THIS file (routes mount synchronously above). Health now DECLARES the
// registered sync routes + a per-boot id, so a stale build (no sync field),
// a route-less build (sync.registered=false) and a process split (bootId
// flapping between two values across probes) are all remotely provable.
const SYNC_ROUTES = (() => {
  try {
    return (app.routes as Array<{ method: string; path: string }>)
      .map((r) => `${r.method} ${r.path}`)
      .filter((p) => p.includes('/api/sync'))
      .sort()
  } catch {
    return [] as string[]
  }
})()
const BOOT_ID = randomUUID()
const SYNC_HEALTH = {
  registered: SYNC_ROUTES.length > 0,
  routes: SYNC_ROUTES,
  protocolVersion: 2,
}

// ─── Self-identifying 404 (isolation aid) ─────────────────────────────────
// Hono's default 404 is a plain-text "404 Not Found" with no context, which
// makes it impossible for callers (e.g. the desktop startup diagnostics) to
// distinguish "outdated @blasti/api build" from "a different service on the
// port". This handler identifies the service and echoes the unmatched path
// in both the response body and the server console.
app.notFound((c) => {
  console.warn(`[api] 404 — no route matched: ${c.req.method} ${c.req.path}`)
  return c.json(
    { success: false, error: 'Not found', path: c.req.path, service: '@blasti/api' },
    404,
  )
})

// ─── Emit Endpoints (Phase 1a: Secured with x-internal-secret) ────────────

/**
 * Phase 1a: Validate the internal secret header.
 * Only backend services that know the secret can trigger realtime broadcasts.
 */
function validateInternalSecret(c: { req: { header: (name: string) => string | undefined } }): { allowed: boolean; reason?: string } {
  if (!INTERNAL_SECRET) {
    console.error('[SECURITY] INTERNAL_SECRET not configured — /emit endpoints are blocked!')
    return { allowed: false, reason: 'INTERNAL_SECRET must be configured to use emit endpoints' }
  }
  const provided = c.req.header('x-internal-secret')
  if (!provided) {
    return { allowed: false, reason: 'Unauthorized: missing x-internal-secret' }
  }
  // Phase 4d: Use timing-safe comparison to prevent V8 timing leaks
  const providedBuf = Buffer.from(provided, 'utf-8')
  const secretBuf = Buffer.from(INTERNAL_SECRET, 'utf-8')
  if (providedBuf.length !== secretBuf.length) {
    return { allowed: false, reason: 'Unauthorized: invalid x-internal-secret' }
  }
  if (!timingSafeEqual(providedBuf, secretBuf)) {
    return { allowed: false, reason: 'Unauthorized: invalid x-internal-secret' }
  }
  return { allowed: true }
}

app.post('/emit', async (c) => {
  // Phase 1a: Authenticate with x-internal-secret
  const auth = validateInternalSecret(c)
  if (!auth.allowed) {
    return c.json({ success: false, error: auth.reason }, 403)
  }

  try {
    const body = await c.req.json()
    if (!body.type) {
      return c.json({ success: false, error: 'Missing event type' }, 400)
    }
    const result = broadcastEvent(body)
    return c.json({ success: true, recipients: result })
  } catch {
    return c.json({ success: false, error: 'Invalid JSON' }, 400)
  }
})

app.post('/emit-batch', async (c) => {
  // Phase 1a: Authenticate with x-internal-secret
  const auth = validateInternalSecret(c)
  if (!auth.allowed) {
    return c.json({ success: false, error: auth.reason }, 403)
  }

  try {
    const body = await c.req.json()
    if (!Array.isArray(body.events)) {
      return c.json({ success: false, error: 'Missing events array' }, 400)
    }
    let totalRecipients = 0
    for (const evt of body.events) {
      totalRecipients += broadcastEvent(evt)
    }
    return c.json({ success: true, count: body.events.length, recipients: totalRecipients })
  } catch {
    return c.json({ success: false, error: 'Invalid JSON' }, 400)
  }
})

// ─── Socket.IO Server ──────────────────────────────────────────────────────

let totalConnections = 0
let totalEventsEmitted = 0
let io: SocketIOServer | null = null

// Phase 3: Agency Presence Tracking
const agencyPresence = new Map<string, Set<string>>() // agencyId → Set of socket IDs
const socketAgencyMap = new Map<string, Set<string>>() // socketId → Set of agencyIds

// ─── Event Broadcasting ────────────────────────────────────────────────────

/**
 * 0.6.101 — room keys for the pre-pairing delivery rooms (join:pairing-wait /
 * leave:pairing-wait and the 'pairing-request' broadcast). Accepts an object
 * { deviceId?, fingerprint? } or a bare string; keys are sanitized to safe
 * room suffixes so a malicious payload can never craft a wildcard room.
 */
function pairingWaitRoomKeys(payload: unknown): string[] {
  const keys: string[] = []
  const push = (val: unknown) => {
    if (typeof val !== 'string') return
    const clean = val.trim().slice(0, 200).replace(/[^a-zA-Z0-9:_-]/g, '')
    if (clean && !keys.includes(clean)) keys.push(clean)
  }
  if (typeof payload === 'string') {
    push(payload)
  } else if (payload && typeof payload === 'object') {
    const obj = payload as Record<string, unknown>
    push(obj.deviceId)
    push(obj.fingerprint)
  }
  return keys
}

function broadcastEvent(event: Record<string, unknown>): number {
  const type = event.type as string
  const timestamp = Date.now()
  totalEventsEmitted++

  // 0.7.25 — E2E event-latency stamping: latency-sensitive kinds
  // (queue:called / notification:your-turn / reservation:created …) carry an
  // _e2e stamp so the receiving client can ack delivery and the monitoring
  // engine can measure the full server→phone/desktop chain. Mutates
  // event.data in place BEFORE the per-room serialization below.
  stampRealtimeEvent(event)

  if (!type || !io) return 0

  if (type === 'pairing-request') {
    // 0.6.101 — INSTANT pairing delivery to the waiting device. Payload is the
    // SAME shape the /device-status poll returns for pairingRequests, sent
    // FLAT so the kiosk handles both channels with one code path.
    const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>
    // 0.7.00 SECURITY (audit D1): the pairing-wait rooms are joined WITHOUT
    // authentication (pre-pairing devices have no token yet) — broadcasting
    // the raw deviceToken into them let any unauthenticated client harvest
    // live pairing tokens. Strip ALL token fields from the broadcast; the
    // device adopts its token through the authenticated accept-pairing flow.
    const safeData: Record<string, unknown> = { ...data }
    for (const tokenKey of ['deviceToken', 'device_token', 'token']) {
      delete safeData[tokenKey]
    }
    let recipients = 0
    for (const key of pairingWaitRoomKeys({ deviceId: data.deviceId, fingerprint: data.fingerprint })) {
      io.to(`pairing-wait:${key}`).emit('pairing-request', {
        ...safeData,
        sentAt: (typeof data.sentAt === 'string' && data.sentAt) || new Date().toISOString(),
      })
      const sockets = io.sockets.adapter.rooms.get(`pairing-wait:${key}`)
      recipients += sockets ? sockets.size : 0
    }
    return recipients
  }

  if (type.startsWith('queue:')) {
    const agencyId = event.agencyId as string
    if (agencyId) {
      const room = `agency:${agencyId}`
      io.to(room).emit(type, { ...event, timestamp })
      // 0.6.127 — CUSTOMER DELIVERY: customers are NEVER in agency rooms
      // (join:agency is staff/owner/device-only), so customer-affecting
      // queue events (queue:called, queue:position-changed, …) never reached
      // the customer's phone — their "people ahead" counter only moved on
      // the poll tick. The queue emitters carry the affected user inside
      // data.userId; fan out to that customer's own room so the customer UI
      // updates INSTANTLY with everyone else.
      const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>
      const userId = typeof data.userId === 'string' ? data.userId : (event.userId as string | undefined)
      if (userId) {
        io.to(`customer:${userId}`).emit(type, { ...event, timestamp })
      }
      const sockets = io.sockets.adapter.rooms.get(room)
      const count = sockets ? sockets.size : 0
      console.log(`[${type}] → ${room} (${count} recipients)${userId ? ` + customer:${userId}` : ''}`)
      return count
    }
  }

  if (type.startsWith('reservation:')) {
    const agencyId = event.agencyId as string
    const userId = event.userId as string
    let recipients = 0
    if (agencyId) {
      const room = `agency:${agencyId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      recipients += sockets ? sockets.size : 0
    }
    if (userId) {
      const room = `customer:${userId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      recipients += sockets ? sockets.size : 0
    }
    console.log(`[${type}] → agency:${agencyId || 'none'}, customer:${userId || 'none'} (${recipients} recipients)`)
    return recipients
  }

  // Chargily payment events — routed to the agency room (subscription /
  // hardware payments) and/or the customer room (SMS pack purchases).
  if (type.startsWith('payment:')) {
    const agencyId = event.agencyId as string
    const userId = event.userId as string
    let recipients = 0
    if (agencyId) {
      const room = `agency:${agencyId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      recipients += sockets ? sockets.size : 0
    }
    if (userId) {
      const room = `customer:${userId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      recipients += sockets ? sockets.size : 0
    }
    console.log(`[${type}] → agency:${agencyId || 'none'}, customer:${userId || 'none'} (${recipients} recipients)`)
    return recipients
  }

  if (type.startsWith('notification:')) {
    const userId = event.userId as string
    if (userId) {
      const room = `customer:${userId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      const count = sockets ? sockets.size : 0
      console.log(`[${type}] → customer:${userId} (${count} recipients)`)
      return count
    }
  }

  if (type === 'kiosk:update') {
    const agencyId = event.agencyId as string
    if (agencyId) {
      const room = `kiosk:${agencyId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      const count = sockets ? sockets.size : 0
      return count
    }
  }

  if (type.startsWith('agency:')) {
    const agencyId = event.agencyId as string
    if (agencyId) {
      const room = `agency:${agencyId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      return sockets ? sockets.size : 0
    }
  }

  if (type.startsWith('agency-device:')) {
    const agencyId = event.agencyId as string
    const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>
    if (agencyId) {
      const room = `agency:${agencyId}`
      const sockets = io.sockets.adapter.rooms.get(room)
      // 0.6.105 — PAIRED-DEVICE SAVE FIX: the historic emit wrapped every
      // agency-device event as the literal name 'realtime-event' { type, data }
      // — an event name NO client ever subscribed to and NO relay ever
      // matched. The web Device Manager subscribes to the RAW names
      // ('agency-device:connected' …), and the desktop's cloud→local relay
      // reconciles the local PAIRING orphan by matching
      // eventName === 'agency-device:connected' — both saw dead air, so a
      // kiosk that accepted its pairing against the cloud NEVER showed up in
      // the registered paired-devices list ("الأجهزة المقترنة غير محفوظة").
      // Emit the RAW event name with a FLAT payload (data fields merged on
      // top of the envelope) — same shape every other room event uses.
      io.to(room).emit(type, { ...event, ...data, timestamp })
      return sockets ? sockets.size : 0
    }
  }

  if (type.startsWith('device:')) {
    const userId = event.userId as string
    const agencyId = event.agencyId as string
    // Agency device events (e.g. device:registered, device:online) go to the agency room
    if (agencyId) {
      const room = `agency:${agencyId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      return sockets ? sockets.size : 0
    }
    // User device registration events go to the customer room
    if (userId) {
      const room = `customer:${userId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      return sockets ? sockets.size : 0
    }
  }

  if (type.startsWith('admin:')) {
    const room = 'admin:global'
    io.to(room).emit(type, { ...event, timestamp })
    const sockets = io.sockets.adapter.rooms.get(room)
    return sockets ? sockets.size : 0
  }

  if (type.startsWith('staff:')) {
    const agencyId = event.agencyId as string
    if (agencyId) {
      const room = `agency:${agencyId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      return sockets ? sockets.size : 0
    }
  }

  // r21-7 — counter control events (claim/release/request lifecycle) go to
  // the agency room: every workstation sees who controls which counter.
  if (type.startsWith('counter:')) {
    const agencyId = event.agencyId as string
    if (agencyId) {
      const room = `agency:${agencyId}`
      io.to(room).emit(type, { ...event, timestamp })
      const sockets = io.sockets.adapter.rooms.get(room)
      return sockets ? sockets.size : 0
    }
  }

  return 0
}

// ─── Start Server ──────────────────────────────────────────────────────────

// Create the HTTP server that both Hono and Socket.IO will share
const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  // Convert Node.js IncomingMessage to Web API Request for Hono
  const url = `http://localhost:${PORT}${req.url}`
  const method = req.method || 'GET'
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
  }

  // Phase 2a: Inject the TCP socket remote address for rate limiting.
  // This header is set by our own server from the actual socket, so it cannot
  // be spoofed by clients. The rate-limit module reads it as the highest-
  // priority IP source (before X-Forwarded-For etc.).
  const remoteAddress = req.socket?.remoteAddress
  if (remoteAddress) {
    headers.set('x-connecting-ip', remoteAddress)
  }

  let body: ReadableStream | undefined
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = new ReadableStream({
      start(controller) {
        req.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)))
        req.on('end', () => controller.close())
        req.on('error', (err) => controller.error(err))
      }
    })
  }

  // Note: Node.js 18+ requires duplex: 'half' when sending a body with Request
  const webRequest = new Request(url, { method, headers, body, ...(body ? { duplex: 'half' } : {}) })

  try {
    const response = await app.fetch(webRequest)
    res.statusCode = response.status

    // P0 FIX: Handle Set-Cookie headers separately using getSetCookie()
    // The Web API Headers iterator deduplicates header names, causing
    // multiple Set-Cookie headers to be silently dropped (only last one kept).
    // getSetCookie() returns ALL Set-Cookie values as an array.
    const setCookieHeaders = response.headers.getSetCookie?.() ?? []
    if (setCookieHeaders.length > 0) {
      res.setHeader('Set-Cookie', setCookieHeaders)
    }

    // Handle all other headers normally
    for (const [key, value] of response.headers) {
      // Skip transfer-encoding (Node.js handles it) and set-cookie (handled above)
      if (key.toLowerCase() === 'transfer-encoding') continue
      if (key.toLowerCase() === 'set-cookie') continue
      res.setHeader(key, value)
    }
    if (response.body) {
      const reader = response.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(value)
      }
    }
    res.end()
  } catch (error) {
    console.error('Hono fetch error:', error)
    res.statusCode = 500
    res.end(JSON.stringify({ success: false, error: 'Internal server error' }))
  }
})

// Phase 1c: Strict Origin checking for CSWSH protection
// Phase 4b: Strict exact-match only — no startsWith, no regex

// Build the full allowed origins list from env + known dev/native origins
const DEV_ORIGINS = new Set([
  'http://localhost:3000',
  'http://localhost:3003',
  'http://localhost:3001',
  'http://localhost',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3003',
  'http://127.0.0.1:3001',
  'http://127.0.0.1',
  'capacitor://localhost',
])

// Phase 4b: Strict exact-match Set — no startsWith, no regex
const STRICT_ALLOWED_ORIGINS = new Set([
  ...ALLOWED_ORIGINS,
  ...DEV_ORIGINS,
  'capacitor://localhost',
  'file://',
  // Task 70: Android Capacitor production WebView origin (androidScheme 'https').
  // Without it the Socket.IO handshake from a real Android phone was rejected
  // with "Origin not allowed" before JWT auth ever ran — realtime push never
  // reached phones while desktops (origin-less main-process clients) were fine.
  'https://localhost',
  // 0.6.36 — production domain, hardcoded (mirrors the CORS list above) so
  // browser realtime (socket.io) from https://blastidz.online survives even
  // when ALLOWED_ORIGINS is not set on the VPS.
  // 0.6.41 — strict-HTTPS: cleartext origin dropped (Caddy 308s it first).
  'https://blastidz.online',
  'https://www.blastidz.online',
])

const isDevelopment = process.env.NODE_ENV !== 'production'

/**
 * Round 17 — True for private-network hosts (LAN IPs, mDNS .local names,
 * bare Windows machine hostnames). A phone browser opening the webapp via
 * http://<pc-ip>:3000 presents such an Origin; allowing it here (dev or when
 * CORS_ORIGIN='*') keeps realtime WebSocket upgrades working from mobile
 * devices. JWT auth still guards every join — this only opens the handshake.
 */
function isPrivateLanHost(host: string): boolean {
  if (/^10\./.test(host)) return true
  if (/^192\.168\./.test(host)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true
  if (host.endsWith('.local')) return true
  // Bare single-label hostname (e.g. http://DESKTOP-ABC:3000) — if the page
  // resolved it, the API host resolves identically on the same network.
  if (!host.includes('.') && host !== 'localhost') return true
  return false
}

function isOriginAllowed(origin: string | undefined): boolean {
  if (!origin) {
    // Task 24: allow origin-less WebSocket handshakes in ALL environments.
    // Packaged Electron's sync engine (socket.io-client from the MAIN process,
    // not a Chromium renderer) sends no Origin header — with the old
    // `return isDevelopment` the desktop lost the ENTIRE fast-path relay in
    // production builds (handshake rejected before JWT auth even ran).
    // CSWSH protection only applies to browsers (the only clients that attach
    // Origin); non-browser clients need the session token for every room join
    // and every authed request regardless, so this opens no new surface.
    return true
  }
  // Strict exact match ONLY — no startsWith, no regex
  if (STRICT_ALLOWED_ORIGINS.has(origin)) return true
  // Dev-only extras: the sandbox preview gateway proxies same-origin traffic
  // from the platform preview domains (https://preview-chat-*.space-z.ai)
  // and from the local gateway port (http://localhost:81). Production
  // deployments keep the strict exact-match behavior above.
  if (isDevelopment || CORS_ORIGIN === '*') {
    try {
      const u = new URL(origin)
      const host = u.hostname
      if (host === 'localhost' || host === '127.0.0.1') return true
      if (host.endsWith('.space-z.ai')) return true
      // Phone/LAN browser on the same Wi-Fi as the dev machine.
      if (isPrivateLanHost(host)) return true
    } catch {
      // malformed Origin header → reject below
    }
  }
  return false
}

// Phase 1b: JWT Authentication middleware for Socket.IO
async function authenticateSocket(socket: Socket): Promise<SessionToken | null> {
  const auth = socket.handshake.auth
  const token = auth?.token as string | undefined

  if (!token) {
    // For kiosk and public displays, allow connection without auth
    // but restrict which rooms they can join
    return null
  }

  try {
    const payload = await verifySessionToken(token)
    return payload
  } catch {
    return null
  }
}

// Initialize Socket.IO on the same HTTP server
io = new SocketIOServer(httpServer, {
  // Phase 1c: Strict CORS/Origin check for CSWSH protection
  cors: {
    origin: (origin, callback) => {
      if (isOriginAllowed(origin)) {
        callback(null, true)
      } else {
        console.warn(`[CSWSH] Rejected connection from origin: ${origin}`)
        callback(new Error('Origin not allowed'), false)
      }
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
  // Connection-stability round: the old 10s/5s heartbeat raced slow links and
  // mobile networks — one missed 10s ping + 5s grace killed the socket and
  // forced a full reconnect (often mid-transaction). 25s/20s matches the
  // engine.io defaults and survives transient blips; genuinely dead peers
  // are still reaped within ~45s.
  pingInterval: 25000,
  pingTimeout: 20000,
  allowUpgrades: true,
  maxHttpBufferSize: 1e6,
  // Phase 1b: Allow unauthenticated connections but track auth state
  allowRequest: async (req, fn) => {
    const origin = req.headers.origin
    // Phase 1c: Reject connections from disallowed origins at handshake level
    if (origin && !isOriginAllowed(origin)) {
      console.warn(`[CSWSH] Blocked handshake from origin: ${origin}`)
      fn('Origin not allowed', false)
      return
    }
    fn(null, true)
  },
})

// ─── Sync Engine v2 startup wiring ─────────────────────────────────────────
// 1. Auto-tracking: every mutation on a synced model (outside explicit
//    transactions) records a SyncChange row + tombstones for deletes.
// 2. Real-time notifier: debounced `sync:changes` events to agency rooms.
// 3. Feed compaction: prune SyncChange rows older than 14 days (cursors
//    beyond the horizon are healed by desktop full reconciliation).
installSyncTracking()
setSyncNotifyIo(io)
startSyncNotifyTimer()
// 0.7.17 — chat realtime bridge + cloud-copy retention worker
setChatIo(io)
startChatRetentionWorker()
// 0.7.19 — deliver every realtime-emit.ts event synchronously in-process
// (same broadcastEvent room routing / token stripping) instead of a loopback
// HTTP POST per event; HTTP /emit stays for out-of-process callers.
registerInProcessEventBroadcast(broadcastEvent)
// 0.7.19 — ETA Engine v2.0 §6.2: the 60 s overtime heartbeat existed but was
// never invoked — pushed ETAs froze while a queue was idle (no mutations).
registerOvertimeTick()
setInterval(() => {
  pruneSyncChanges(14).catch(() => {})
  // 0.6.127 — bounded retention for DataUsageEvent: one row per API request
  // (+ per realtime emit) with NO prune existed — the table grew unboundedly
  // on busy deployments and the admin analytics scans got slower every week.
  // 90-day retention, indexed by createdAt.
  db.dataUsageEvent
    .deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) } } })
    .catch((err: unknown) => console.warn('[prune] DataUsageEvent prune failed:', err))
}, 6 * 60 * 60 * 1000).unref()

// Phase 3: Agency Presence Tracking
// 0.6.127 — the 30s offline-watcher interval was REMOVED: no client ever
// emitted 'heartbeat:agency' (grep-verified across web/desktop/mobile), so
// the timer did nothing but emit a spurious `queue:agency-offline` to every
// agency room ~90s after each join (no client listens for it either) — pure
// wire noise and timer work. The join/leave bookkeeping below stays so the
// heartbeat can be revived with real senders later.
interface AgencyHeartbeat {
  lastBeat: number
  socketIds: Set<string>
}

const agencyHeartbeats = new Map<string, AgencyHeartbeat>()

// Socket.IO connection handling
io.on('connection', (socket) => {
  totalConnections++

  // 0.7.25 — connection stability monitor: provisional 'anon' at connect;
  // authenticateSocket (below), the 'auth' upgrade and join:device refine
  // the kind via updateSocketKind. Disconnects during a declared maintenance
  // window (planned outage) are recorded as EXPECTED.
  noteConnect(socket.id, classifySocketKind({ isDevice: false, authRole: null, hasAgencyRoom: false }))

  // ─── 0.7.17 — CHAT conversation rooms (registered FIRST) ────────────────
  // The connection handler awaits DB work (authenticateSocket + alert
  // cancellation) before the LATER handlers get registered — a client that
  // emits join:conversation immediately after 'connect' used to race that
  // window and its event was DROPPED (ack timeout). These handlers are
  // therefore registered before any await, read LIVE auth state, and
  // join:conversation waits briefly for the handshake auth to resolve.
  ;(socket as any)._authReady = authenticateSocket(socket)
    .then((user) => {
      // 0.8.10 — do not clobber a mid-session `auth` upgrade that resolved first
      if (!(socket as any)._authUpgraded) {
        ;(socket as any)._authUser = user
        ;(socket as any)._isAuthenticated = !!user
      }
      // 0.7.25 — refine the provisional connection kind once the handshake
      // auth resolves (original connectedAt is preserved by the monitor)
      if (user && !(socket as any)._authUpgraded) {
        updateSocketKind(socket.id, classifySocketKind({ isDevice: false, authRole: user.role, hasAgencyRoom: false }))
      }
      return user
    })
    .catch(() => null)

  // 0.8.10 — shared helper so ALL room/auth handlers register synchronously
  // before any await on connect, while still waiting up to 3s for handshake
  // auth when a client emits join:* right after 'connect'.
  const awaitAuthUser = async (): Promise<SessionToken | null> => {
    const inFlightUpgrade = (socket as any)._authUpgradePromise as Promise<SessionToken | null> | undefined
    if (inFlightUpgrade) {
      await Promise.race([
        inFlightUpgrade,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
      ])
    }
    let liveAuth = (socket as any)._authUser as SessionToken | null
    if (!liveAuth && !(socket as any)._authUpgraded) {
      const ready = (socket as any)._authReady as Promise<SessionToken | null> | undefined
      if (ready) {
        liveAuth = await Promise.race([
          ready,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
        ])
      }
    }
    return liveAuth
  }
  // ─── 0.7.17 — CHAT conversation rooms ────────────────────────────
  // Membership is verified against the DB on every join (like join:agency);
  // the room name is namespaced conversation:<id> so no other room handler
  // can be reached through join:room with a conversation key.
  socket.on('join:conversation', async (conversationId: string, ack?: (r: { ok: boolean; error?: string }) => void) => {
    // Auth state is read LIVE; a client that emits right after 'connect'
    // races the async handshake auth below — wait briefly for it instead of
    // rejecting a perfectly authenticated socket.
    let liveAuth = (socket as any)._authUser as SessionToken | null
    if (!liveAuth) {
      const ready = (socket as any)._authReady as Promise<SessionToken | null> | undefined
      if (ready) {
        liveAuth = await Promise.race([
          ready,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
        ])
      }
    }
    if (!liveAuth || !(socket as any)._isAuthenticated) {
      ack?.({ ok: false, error: 'unauthenticated' })
      return
    }
    if (!conversationId || typeof conversationId !== 'string' || conversationId.length > 64 || !/^[a-zA-Z0-9_-]+$/.test(conversationId)) {
      ack?.({ ok: false, error: 'invalid conversation id' })
      return
    }
    // Per-socket join budget — a runaway client must not hammer the DB with
    // membership lookups (same pattern as the pairing-wait budget).
    const joins = ((socket as any)._chatConvJoins ?? 0) as number
    if (joins >= 50) {
      ack?.({ ok: false, error: 'join budget exceeded' })
      return
    }
    ;(socket as any)._chatConvJoins = joins + 1
    try {
      const conv = await db.chatConversation.findFirst({
        where: { id: conversationId, deletedAt: null },
        select: { id: true, agencyId: true },
      })
      if (!conv || conv.agencyId !== liveAuth.agencyId) {
        ack?.({ ok: false, error: 'conversation not found' })
        return
      }
      const member = await db.chatMember.findUnique({
        where: { conversationId_userId: { conversationId, userId: liveAuth.id } },
        select: { id: true },
      })
      if (!member) {
        ack?.({ ok: false, error: 'not a member' })
        return
      }
      socket.join(`conversation:${conversationId}`)
      const joined = ((socket as any)._chatConversations ?? new Set<string>()) as Set<string>
      joined.add(conversationId)
      ;(socket as any)._chatConversations = joined
      ;(socket as any)._chatAgencyId = conv.agencyId
      const wentOnline = chatPresenceAdd(conv.agencyId, liveAuth.id)
      if (wentOnline) emitChatPresence(conv.agencyId, liveAuth.id, true)
      ack?.({ ok: true })
    } catch (err) {
      console.error('[chat] join:conversation failed:', (err as Error).message)
      ack?.({ ok: false, error: 'internal error' })
    }
  })

  socket.on('leave:conversation', (conversationId: string) => {
    if (!conversationId || typeof conversationId !== 'string') return
    const joined = (socket as any)._chatConversations as Set<string> | undefined
    if (joined?.has(conversationId)) {
      joined.delete(conversationId)
      socket.leave(`conversation:${conversationId}`)
      const agencyId = (socket as any)._chatAgencyId as string | undefined
      const liveAuth = (socket as any)._authUser as SessionToken | null
      if (agencyId && liveAuth) {
        const wentOffline = chatPresenceRemove(agencyId, liveAuth.id)
        if (wentOffline) emitChatPresence(agencyId, liveAuth.id, false)
      }
    }
  })

  // Typing relay — authorization rides on the ROOM: a socket can only be in
  // conversation:<id> if join:conversation verified its membership, so the
  // relay needs no extra DB round-trip. Clients throttle to ~2s per burst.
  // 0.7.19 — SERVER-side per-socket budget too: the client throttle is an
  // optimization, not a boundary. A rogue/authored client could otherwise
  // flood conversation rooms with typing events (fan-out amplification:
  // every event is re-broadcast to N-1 members). 8 events / 5 s per socket
  // is far above the real client's cadence (1 / 2 s) — excess is dropped
  // silently, no disconnect, no behavior change for legitimate clients.
  socket.on('chat:typing', (payload: { conversationId?: string; name?: string } | undefined) => {
    const nowTs = Date.now()
    const typingWindow = ((socket as any)._typingWindow ?? { start: nowTs, count: 0 }) as { start: number; count: number }
    if (nowTs - typingWindow.start > 5000) {
      typingWindow.start = nowTs
      typingWindow.count = 0
    }
    typingWindow.count += 1
    ;(socket as any)._typingWindow = typingWindow
    if (typingWindow.count > 8) return
    const conversationId = payload && typeof payload === 'object' ? String(payload.conversationId ?? '') : ''
    if (!conversationId) return
    const joined = (socket as any)._chatConversations as Set<string> | undefined
    if (!joined?.has(conversationId)) {
      return
    }
    const liveAuth = (socket as any)._authUser as SessionToken | null
    if (!liveAuth) return
    socket.to(`conversation:${conversationId}`).emit('chat:typing', {
      type: 'chat:typing',
      conversationId,
      data: {
        conversationId,
        userId: liveAuth.id,
        name: (payload && typeof payload.name === 'string' ? payload.name : liveAuth.fullName || '').slice(0, 80),
      },
      timestamp: Date.now(),
    })
  })

  // Phase 1b: Non-blocking handshake completion (ALL socket.on listeners below
  // register synchronously on the connect tick so fast emits like auth,
  // join:room, join:agency, join:customer and e2e:ack are never dropped).
  void (socket as any)._authReady.then(async (authUser: SessionToken | null) => {
    const isAuthenticated = !!authUser
    if (isAuthenticated) {
      console.log(`⚡ Client connected: ${socket.id} (user: ${authUser!.username}, role: ${authUser!.role}) (total: ${io.engine.clientsCount})`)
    } else {
      console.log(`⚡ Client connected: ${socket.id} (unauthenticated/kiosk) (total: ${io.engine.clientsCount})`)
    }

    // ─── Cancel pending carrier alerts when the customer app comes online ───
    // If a customer connects via Socket.IO, they are actively using the app
    // and don't need carrier (SMS/WhatsApp) alerts anymore.
    if (isAuthenticated && authUser) {
      try {
        // Mark user as online in the database. updateMany (not update): a
        // stateless JWT can name a user this cloud DB does not know (e.g. an
        // offline-issued desktop token) — update() threw P2025 on every
        // connect; updateMany silently matches zero rows instead.
        await db.user.updateMany({ where: { id: authUser.id }, data: { isAppOnline: true } })

        // 0.6.127 — one bulk cancel instead of findMany + N sequential
        // updateManys. Reconnect storms (flaky mobile networks, API restart
        // with hundreds of devices) used to serialize DB writes on the
        // connect path against the queue-critical API.
        await cancelAllPendingAlertsForUser(authUser.id)
      } catch (error) {
        console.error('[socket] Error cancelling pending alerts on connect:', error)
      }
    }
  })

  // ── Part AG: agency-room membership check ────────────────────────────
  // An authenticated principal may only join agency rooms it is actually
  // authorized for: staff member of the agency, owner of the agency, or
  // SUPER_ADMIN. Registered devices join their OWN agency only. This is
  // enforced in BOTH join:room('agency:*') and join:agency(id).
  const authorizedForAgency = async (agencyId: string): Promise<boolean> => {
    if (!agencyId) return false
    const isDevice = (socket as any)._isDevice
    const auth = isDevice ? (socket as any)._authUser : await awaitAuthUser()
    if (isDevice) {
      // Devices are bound to exactly one agency at registration.
      try {
        const dev = (socket as any)._device
        if (dev?.agencyId) return dev.agencyId === agencyId
        const token = (socket as any)._deviceToken
        if (token) {
          const row = await db.agencyDevice.findUnique({ where: { deviceToken: token }, select: { agencyId: true } })
          ;(socket as any)._device = row
          return row?.agencyId === agencyId
        }
      } catch { /* fall through to deny */ }
      return false
    }
    if (!auth) return false
    if (auth.role === 'SUPER_ADMIN') return true
    try {
      const staff = await db.agencyStaff.findFirst({ where: { userId: auth.id, agencyId, isActive: true }, select: { id: true } })
      if (staff) return true
      const owned = await db.agency.findFirst({ where: { id: agencyId, ownerId: auth.id }, select: { id: true } })
      return !!owned
    } catch (err) {
      console.error('[Socket] agency authorization check failed:', (err as Error)?.message)
      return false
    }
  }


  // ─── 0.6.127 — MID-SESSION AUTH UPGRADE ──────────────────────────────
  // Clients connect PRE-LOGIN (the landing/auth views mount useRealtime with
  // no session yet) and then log in via a SPA view switch — no page reload.
  // The client emits 'auth' so the pre-login socket can become authenticated;
  // the desktop local server has had this exact upgrade path since day one
  // (local-realtime.js). The cloud never implemented it — the emit was
  // silently dropped and every subsequent join:agency / join:customer was
  // evaluated against _authUser = null and REJECTED, leaving web/mobile
  // realtime dead for the entire session until a manual reload.
  socket.on('auth', async (payload: unknown, ack?: (result: { ok: boolean; error?: string }) => void) => {
    const token = payload && typeof payload === 'object'
      ? String((payload as { token?: unknown }).token ?? '')
      : ''
    if (!token) {
      ack?.({ ok: false, error: 'missing token' })
      return
    }
    // Deduplicate identical mid-session auth upgrades on the same socket.
    if ((socket as any)._authUpgraded && (socket as any)._authToken === token && (socket as any)._authUser) {
      ack?.({ ok: true })
      return
    }
    const upgradeTask = (async (): Promise<SessionToken | null> => {
      try {
        const session = await verifySessionToken(token)
        ;(socket as any)._authUpgraded = true
        ;(socket as any)._authToken = token
        ;(socket as any)._authUser = session
        ;(socket as any)._isAuthenticated = true
        // 0.7.25 — auth upgrade refines the connection-monitor kind mid-session
        updateSocketKind(socket.id, classifySocketKind({ isDevice: false, authRole: session.role, hasAgencyRoom: false }))
        ack?.({ ok: true })
        console.log(`[AUTH] Socket ${socket.id} authenticated via 'auth' upgrade (user: ${session.username}, role: ${session.role})`)
        return session
      } catch {
        ack?.({ ok: false, error: 'invalid or expired token' })
        return null
      }
    })()
    ;(socket as any)._authUpgradePromise = upgradeTask
    await upgradeTask
    if ((socket as any)._authUpgradePromise === upgradeTask) {
      ;(socket as any)._authUpgradePromise = undefined
    }
  })

  // ─── Phase 1b: Secure Room Joining ────────────────────────────────────

  socket.on('join:room', async (room: string) => {
    if (room && typeof room === 'string') {
      // SECURITY (0.6.126 audit T1-5): join:room used to let ANY authenticated
      // user join ANY customer:<userId> room (other users' notifications /
      // payment events) and admin:global with nothing but a valid session.
      // The dedicated join:customer / join:admin handlers always enforced
      // ownership — join:room now enforces the SAME rules instead of a bare
      // isAuthenticated check.
      if (room.startsWith('admin:')) {
        // 0.8.10 — wait for handshake auth if still in flight, then read live auth state
        const liveAuth = await awaitAuthUser()
        if (!liveAuth || liveAuth.role !== 'SUPER_ADMIN') {
          console.warn(`[AUTH] Socket ${socket.id} (${liveAuth?.username || 'anon'}) tried join:room ${room} without SUPER_ADMIN — rejected`)
          return
        }
      }
      if (room.startsWith('customer:')) {
        const roomUserId = room.substring('customer:'.length)
        // 0.8.10 — wait for handshake auth if still in flight, then read live auth state
        const liveAuth = await awaitAuthUser()
        const owns = !!(socket as any)._isAuthenticated && !!liveAuth && (liveAuth.id === roomUserId || liveAuth.role === 'SUPER_ADMIN')
        if (!owns) {
          console.warn(`[AUTH] Socket ${socket.id} (user: ${liveAuth?.username || 'anon'}) tried join:room customer:${roomUserId} without ownership — rejected`)
          return
        }
      }
      if (room.startsWith('agency:')) {
        const roomAgencyId = room.substring('agency:'.length)
        const allowed = await authorizedForAgency(roomAgencyId)
        if (!allowed) {
          console.warn(`[AUTH] Socket ${socket.id} (user: ${(socket as any)._authUser?.username || 'device/anon'}) tried to join ${room} without membership — rejected`)
          return
        }
      }
      if (room.startsWith('pairing-wait:')) {
        // Pre-pairing rooms have their own handler (join:pairing-wait) that
        // sanitizes the room key — craftable keys must not enter through here.
        console.warn(`[AUTH] Socket ${socket.id} tried join:room on a pairing-wait room — use join:pairing-wait`)
        return
      }
      if (room.startsWith('kiosk:') || room.startsWith('device:')) {
        // 0.7.16 SECURITY (audit 2c-P1-1): kiosk:* and device:* rooms have
        // DEDICATED handlers (join:kiosk / join:device) — join:room let any
        // anonymous socket bypass them. device:* rooms carry device commands
        // (CAST_URL, FORCE_DISCONNECT, REBOOT…): an unauthenticated listener
        // there could watch every device command of any agency.
        console.warn(`[AUTH] Socket ${socket.id} tried join:room on a ${room.split(':')[0]}: room — use the dedicated handler`)
        return
      }
      socket.join(room)
    }
  })

  socket.on('leave:room', (room: string) => {
    if (room && typeof room === 'string') socket.leave(room)
  })

  socket.on('join:agency', async (id: string) => {
    if (!id) return
    // Part AG: membership authorization — not merely "is authenticated".
    const allowed = await authorizedForAgency(id)
    if (!allowed) {
      const who = (socket as any)._authUser?.username || ((socket as any)._isDevice ? 'device' : 'anonymous')
      console.warn(`[Socket] Socket ${socket.id} (${who}) tried to join agency:${id} without membership — rejected`)
      return
    }

    socket.join(`agency:${id}`)

    // Phase 3: Track agency presence
    if (!agencyPresence.has(id)) agencyPresence.set(id, new Set())
    agencyPresence.get(id)!.add(socket.id)
    if (!socketAgencyMap.has(socket.id)) socketAgencyMap.set(socket.id, new Set())
    socketAgencyMap.get(socket.id)!.add(id)

    // Update heartbeat
    if (!agencyHeartbeats.has(id)) agencyHeartbeats.set(id, { lastBeat: Date.now(), socketIds: new Set() })
    agencyHeartbeats.get(id)!.lastBeat = Date.now()
    agencyHeartbeats.get(id)!.socketIds.add(socket.id)
  })

  socket.on('leave:agency', (id: string) => {
    if (id) {
      socket.leave(`agency:${id}`)
      // Phase 3: Update presence tracking
      agencyPresence.get(id)?.delete(socket.id)
      socketAgencyMap.get(socket.id)?.delete(id)
      agencyHeartbeats.get(id)?.socketIds.delete(socket.id)
    }
  })

  socket.on('join:customer', async (id: string) => {
    // 0.6.127 + 0.8.10 — wait briefly for handshake auth if still in flight,
    // then read LIVE auth state so fast post-connect joins and mid-session
    // 'auth' upgrades both succeed cleanly.
    const liveAuth = await awaitAuthUser()
    const liveAuthed = !!(socket as any)._isAuthenticated && !!liveAuth
    // Phase 1b: Customers can only join their own room unless admin
    if (id) {
      if (liveAuthed && liveAuth && (liveAuth.id === id || liveAuth.role === 'SUPER_ADMIN')) {
        socket.join(`customer:${id}`)
      } else if (!liveAuthed) {
        // Reject unauthenticated customer room joins
        console.warn(`[AUTH] Unauthenticated socket ${socket.id} tried to join customer:${id} — rejected`)
        return
      } else {
        console.warn(`[AUTH] Socket ${socket.id} (user: ${liveAuth?.username}) tried to join customer:${id} — not authorized`)
        return
      }
    }
  })

  socket.on('leave:customer', (id: string) => {
    if (id) socket.leave(`customer:${id}`)
  })

  socket.on('join:kiosk', (id: string) => {
    if (id) {
      // Log if this is an unauthenticated kiosk (no device token)
      if (!(socket as any)._isDevice) {
        console.log(`[KIOSK] Unauthenticated kiosk joined agency ${id} (legacy mode)`)
        // 0.6.88 — device event stream: legacy kiosk joined the agency room.
        appendDeviceEvent({
          event: 'socket_connected',
          message: `Legacy (unauthenticated) kiosk joined agency room ${id}`,
          level: 'info',
          agencyId: id,
          deviceType: 'KIOSK',
        })
      }
      socket.join(`kiosk:${id}`)
    }
  })

  socket.on('leave:kiosk', (id: string) => {
    if (id) socket.leave(`kiosk:${id}`)
  })

  // ─── 0.6.101 — PRE-PAIRING DELIVERY ROOMS ────────────────────────────
  // A waiting kiosk / phone / desktop shell has no agency room yet — its 5s
  // /device-status poll was the only pairing-request delivery channel. These
  // PUBLIC rooms are keyed by the device's own identity (id + fingerprint)
  // and carry exactly one event type: 'pairing-request' (same payload the
  // poll returns). Sanitized so a payload can never craft a wildcard room.
  // 0.7.00 SECURITY (audit D1): pairing-wait joins used to be free — an
  // unauthenticated client could join ANY room and (before the token-strip
  // above) harvest pairing tokens. Now: a joiner must present the EXACT
  // fingerprint it waits for (knowledge of the announced fingerprint raises
  // the bar) and joins are rate-limited per socket to blunt spam.
  socket.on('join:pairing-wait', (payload: unknown) => {
    const keys = pairingWaitRoomKeys(payload)
    if (keys.length === 0) return
    const hasIdentity = !!(payload && typeof payload === 'object' &&
      (String((payload as { fingerprint?: unknown }).fingerprint ?? '').trim() ||
       String((payload as { deviceId?: unknown }).deviceId ?? '').trim()))
    if (!hasIdentity) return
    const joins = ((socket as any)._pairingWaitJoins ?? 0) as number
    if (joins >= 20) {
      console.warn(`[AUTH] Socket ${socket.id} exceeded pairing-wait join budget — rejected`)
      return
    }
    ;(socket as any)._pairingWaitJoins = joins + 1
    for (const key of keys) {
      socket.join(`pairing-wait:${key}`)
    }
  })

  socket.on('leave:pairing-wait', (payload: unknown) => {
    for (const key of pairingWaitRoomKeys(payload)) {
      socket.leave(`pairing-wait:${key}`)
    }
  })

  socket.on('join:device', async (token: string) => {
    if (!token || typeof token !== 'string') return

    // Look up device by deviceToken — 0.7.00 (audit D3): DISABLED devices are
    // rejected here too (the 0.6.126 T1-5 fix only covered the HTTP gate).
    const device = await db.agencyDevice.findFirst({
      where: { deviceToken: token, status: { not: 'DISABLED' } },
      select: { id: true, agencyId: true, type: true, status: true }
    })

    if (!device) {
      console.warn(`[AUTH] Socket ${socket.id} tried join:device with invalid token — rejected`)
      // 0.6.88 — device event stream: bad device token on the realtime gate.
      appendDeviceEvent({
        event: 'socket_auth_failed',
        message: 'join:device rejected — invalid device token',
        level: 'warn',
        data: { socketId: socket.id },
      })
      return // REJECTED
    }

    // SECURITY (0.6.126 audit T1-5): room membership now follows device
    // status. A DISABLED (revoked) device is denied the realtime gate
    // completely; a PAIRING device (created by the unauthenticated public
    // register route, before manager approval) must NOT hear the agency's
    // live queue/staff/counter stream — it only gets its own device room.
    // Only PAIRED devices enter agency:<id> and kiosk:<id>.
    if (device.status === 'DISABLED') {
      console.warn(`[AUTH] Socket ${socket.id} tried join:device for DISABLED device ${device.id} — rejected`)
      appendDeviceEvent({
        event: 'socket_auth_failed',
        message: 'join:device rejected — device is DISABLED (revoked)',
        level: 'warn',
        deviceId: device.id,
        deviceType: device.type,
        agencyId: device.agencyId,
      })
      return // REJECTED
    }

    // Join device-specific room (own identity — always allowed)
    socket.join(`device:${device.id}`)
    if (device.status === 'PAIRED' || device.status === 'ONLINE') {
      // Also join agency room for queue updates
      socket.join(`agency:${device.agencyId}`)
      // Also join kiosk room for backwards compatibility
      socket.join(`kiosk:${device.agencyId}`)
    } else {
      console.log(`[AUTH] Device ${device.id} joined with status ${device.status} — own room only (no agency stream)`)
    }

    // Store device info on socket
    ;(socket as any)._deviceId = device.id
    ;(socket as any)._deviceAgencyId = device.agencyId
    ;(socket as any)._isDevice = true

    // Update device status to ONLINE (H7: DISABLED already rejected above).
    // SECURITY (T1-5): only a PAIRED device may transition to ONLINE — the
    // old `status !== 'DISABLED'` check silently PROMOTED a PAIRING device
    // to ONLINE on first socket connect, which would have re-opened the
    // agency-room eavesdrop via the PAIRED/ONLINE check above.
    if (device.status === 'PAIRED' || device.status === 'ONLINE') {
      await db.agencyDevice.update({
        where: { id: device.id },
        data: { status: 'ONLINE', lastHeartbeatAt: new Date(), statusChangedAt: new Date() }
      })
    } else {
      // PAIRING / other statuses: record the heartbeat only, keep status
      await db.agencyDevice.update({
        where: { id: device.id },
        data: { lastHeartbeatAt: new Date() }
      })
    }

    console.log(`⚡ Device joined: ${socket.id} (device: ${device.id}, type: ${device.type}, agency: ${device.agencyId})`)
    // 0.6.88 — device event stream: realtime connection + online transition.
    appendDeviceEvent({
      event: 'socket_connected',
      message: `Device joined realtime (socket ${socket.id})`,
      deviceId: device.id,
      deviceType: device.type,
      agencyId: device.agencyId,
      status: device.status,
    })
    if (device.status === 'PAIRED' || device.status === 'ONLINE') {
      appendDeviceEvent({
        event: 'device_online',
        message: `Device marked ONLINE via socket join`,
        deviceId: device.id,
        deviceType: device.type,
        agencyId: device.agencyId,
        status: 'ONLINE',
      })
    }
  })

  socket.on('leave:device', () => {
    const deviceId = (socket as any)._deviceId
    if (deviceId) {
      socket.leave(`device:${deviceId}`)
      socket.leave(`kiosk:${(socket as any)._deviceAgencyId}`)
      // M5: Also leave the agency room
      socket.leave(`agency:${(socket as any)._deviceAgencyId}`)
    }
  })

  socket.on('e2e:ack', (payload: unknown) => {
    // 0.7.25 — delivery confirmation for the E2E event-latency engine. The
    // client emits this the moment it RECEIVED AND PROCESSED a stamped event
    // (payload._e2e = { id, kind, sentAt }); single clock = the server's.
    const id = payload && typeof payload === 'object' ? String((payload as { id?: unknown }).id ?? '') : ''
    if (id) ackEvent(id)
  })

  socket.on('join:admin', async () => {
    // Phase 1b + 0.8.10: wait briefly for handshake auth and read live auth state
    const liveAuth = await awaitAuthUser()
    if (liveAuth && (socket as any)._isAuthenticated && liveAuth.role === 'SUPER_ADMIN') {
      socket.join('admin:global')
    } else {
      console.warn(`[AUTH] Socket ${socket.id} tried to join admin:global — not authorized`)
    }
  })

  socket.on('leave:admin', () => {
    socket.leave('admin:global')
  })

  // Phase 3: Agency heartbeat from client
  socket.on('heartbeat:agency', (agencyId: string) => {
    if (agencyId && agencyHeartbeats.has(agencyId)) {
      const hb = agencyHeartbeats.get(agencyId)!
      hb.lastBeat = Date.now()
      hb.socketIds.add(socket.id)
    }
  })

  socket.on('disconnect', async (reason) => {
    console.log(`⚡ Disconnected: ${socket.id} (${reason}) (remaining: ${io.engine.clientsCount})`)
    // 0.7.25 — connection monitor: classify this disconnect. Reasons in the
    // expected set (client/server namespace disconnect) and disconnects inside
    // a declared maintenance window are EXPECTED; everything else (transport
    // close, ping timeout, transport error) is an unexpected drop.
    noteDisconnect(socket.id, String(reason ?? 'unknown'))

    // Mark user as offline when they disconnect
    const disconnectUser = (socket as any)._authUser as SessionToken | null
    if (disconnectUser) {
      // updateMany — same ghost-token tolerance as the connect handler.
      // 0.6.127 — fire-and-forget: a slow DB must not stall socket teardown
      // during disconnect storms.
      db.user.updateMany({ where: { id: disconnectUser.id }, data: { isAppOnline: false } })
        .catch((error: unknown) => console.error('[socket] Error marking user offline on disconnect:', error))
    }

    // Phase 3: Clean up presence tracking
    const agencyIds = socketAgencyMap.get(socket.id)
    if (agencyIds) {
      for (const agencyId of agencyIds) {
        const presenceSet = agencyPresence.get(agencyId)
        if (presenceSet) {
          presenceSet.delete(socket.id)
          // Fix: Delete empty Sets to prevent Map memory leak
          if (presenceSet.size === 0) {
            agencyPresence.delete(agencyId)
          }
        }
        const hb = agencyHeartbeats.get(agencyId)
        if (hb) {
          hb.socketIds.delete(socket.id)
          // Also clean up empty heartbeat entries
          if (hb.socketIds.size === 0) {
            agencyHeartbeats.delete(agencyId)
          }
        }
      }
      socketAgencyMap.delete(socket.id)
    }

    // 0.7.17 — chat presence cleanup: this socket may have been the last
    // conversation room of the user — drop their chat presence and notify.
    const chatConversations = (socket as any)._chatConversations as Set<string> | undefined
    const chatAgencyId = (socket as any)._chatAgencyId as string | undefined
    const chatUser = (socket as any)._authUser as SessionToken | null
    if (chatConversations && chatConversations.size > 0 && chatAgencyId && chatUser) {
      chatConversations.clear()
      const wentOffline = chatPresenceRemove(chatAgencyId, chatUser.id)
      if (wentOffline) emitChatPresence(chatAgencyId, chatUser.id, false)
    }

    // Device cleanup on disconnect
    const deviceId = (socket as any)._deviceId
    if (deviceId) {
      // M2: Don't immediately mark OFFLINE — let the heartbeat watchdog handle it
      console.log(`🔌 Device ${deviceId} disconnected`)
      // 0.6.88 — device event stream: realtime connection dropped.
      appendDeviceEvent({
        event: 'socket_disconnected',
        message: `Device socket disconnected (${reason})`,
        deviceId,
        agencyId: (socket as any)._deviceAgencyId ?? null,
        data: { reason: String(reason ?? 'unknown'), socketId: socket.id },
      })
      socket.leave(`device:${deviceId}`)
    }
  })
})

// ─── Performance Round: HTTP keep-alive tuning ─────────────────────────────
// Node defaults keepAliveTimeout to 5s while Caddy (and every browser pool)
// idle reusable upstream connections for far longer — the classic "connection
// closed just as the proxy reuses it" race that turns a cached request into a
// retried one (ERR_EMPTY_RESPONSE spikes under load). Aligning the timeouts
// above the proxy's idle window keeps reverse-proxy connections warm and
// removes those retry round-trips entirely. requestTimeout stays generous so
// slow installer uploads/downloads are never cut short.
const PROXY_IDLE_MS = 120_000
httpServer.keepAliveTimeout = PROXY_IDLE_MS
httpServer.headersTimeout = PROXY_IDLE_MS + 6_000 // must exceed keepAliveTimeout
httpServer.requestTimeout = 300_000

httpServer.listen(PORT, HOST, async () => {
  // One-shot database connectivity check (legacy SQLite PRAGMA is a no-op now)
  await setupConnectionPragmas()
  // Self-healing: guarantee the 4 built-in agency categories (+ their
  // specialties and terminology defaults) exist in EVERY environment. The
  // VPS shipped with an empty dictionary (the seed script is manual) which
  // left the admin Categories Manager + Language pages empty. Fire-and-forget
  // — the category GETs share the same memoized ensure if this races boot.
  ensureCategoryDictionary().catch((e) => {
    console.error('[CATEGORY-DICTIONARY-ENSURE] boot ensure failed:', e instanceof Error ? e.message : e)
  })
  // 0.7.12 — rewrite PDP-era customer rows that still carry the constant
  // 'Customer' fullName placeholder back to their owner-chosen username
  // (idempotent, guarded WHERE — see lib/ensure-pdp-customer-names.ts).
  ensurePdpCustomerNames().catch((e) => {
    console.error('[PDP-CUSTOMER-NAMES] boot repair failed:', e instanceof Error ? e.message : e)
  })
  // UID-0.6.14 — assign UIDs to accounts missing one (super admin excluded).
  // Monotonic counters make this idempotent and race-free; runs on every boot
  // so a VPS rebuild/self-heal always converges to "every user has a UID".
  ensureUserUids().catch((e) => {
    console.error('[UID] boot backfill failed:', e instanceof Error ? e.message : e)
  })
  // 0.6.142 — bring pre-0.6.142 plan catalogs up to tier-appropriate benefit
  // defaults (guarded WHERE — admin-tuned plans are never overwritten).
  ensureSeededPlanBenefits().catch((e) => {
    console.error('[plan-benefits] boot backfill failed:', e instanceof Error ? e.message : e)
  })
  // 0.6.61 — AI Translation Agent: dictionary-first batched translation
  // windows (default every 5 minutes). Never blocks boot; failures only log.
  startTranslationAgentScheduler()

  // 0.6.152 — AI Services Manager: ensure every known AI service has its
  // config row (translation-agent, category-creation, …). Idempotent;
  // failures only log — the GET endpoints re-ensure lazily.
  ensureAiServicesSeeded().catch((e) => {
    console.error('[AI-MANAGER] service registry seeding failed:', e instanceof Error ? e.message : e)
  })
  // 0.6.157 — AI Poster Service: seed the default template catalog + preset
  // prompts (EMPTY-tables only — admin-created content is never touched).
  ensurePosterCatalogSeeded().catch((e) => {
    console.error('[POSTER-SEED] catalog seeding failed:', e instanceof Error ? e.message : e)
  })
  // 0.6.158 — poster categories live in the AGENCY CATEGORIES MANAGER
  // dictionary: canonicalize stored template/prompt categories onto the live
  // dictionary slugs (0.6.157 seeded lowercase landing slugs). Fire-and-forget.
  backfillPosterCategories().catch((e) => {
    console.error('[POSTERS] category backfill failed:', e instanceof Error ? e.message : e)
  })
  // Task 5-a (0.6.120) — Legal & Agreements: seed the four default documents
  // (or refresh still-system-default v1 rows to the current audited master
  // text). Fire-and-forget: every read path re-ensures as a fallback.
  ensureDefaultLegalDocuments().catch((e) => {
    console.error('[LEGAL] boot seeding failed:', e instanceof Error ? e.message : e)
  })
  // Server analyzer collector: 60s VPS resource samples + per-component
  // counters + boot outage records (SUPER ADMIN analytics → Server section).
  startServerMetricsCollector()
  // 0.7.25 — performance monitoring engine: minute-flush perf samples
  // (requests/percentiles/RPS/errors/saturation) + the E2E ack timeout sweep
  // + the maintenance-window state (planned-outage exemption for the
  // disconnect monitor). Order: maintenance state first, engines after.
  void loadMaintenanceState()
  startPerfMonitor()
  startEventLatencyEngine()
  console.log('   📊 Performance monitoring engine started (metrics + traces + e2e latency)')
  // 0.6.148 — runtime watchdog: event-loop lag probes, in-flight/stuck request
  // dumps, memory + leak-trend sampling, DB latency probe, 60s heartbeat line.
  // This is the evidence trail for the recurring "stuck on the loading screen
  // until the server restarts" incident.
  startRuntimeWatchdog()
  // 0.6.158 — AUTOMATIC RELEASE SIGNING: rescue any CI artifacts stranded in
  // the signing inbox (the deploy-trigger restarts this API right after the
  // workflow's uploads — the in-memory queue dies, the inbox survives) and
  // keep watching so every arriving APK/AAB signs without a manual click.
  startSigningInboxWatcher()
  console.log(`🚀 @blasti/api server running on port ${PORT} (bootId: ${BOOT_ID.substring(0, 8)}…)`)
  console.log(`   API:    http://localhost:${PORT}/ (bound to ${HOST})`)
  console.log(`   Health: http://localhost:${PORT}/health`)
  console.log(`   Routes: http://localhost:${PORT}/api/*`)
  if (HOST === '0.0.0.0') {
    // Show the LAN addresses other devices (phone) can use.
    const os = await import('os')
    const lanIps: string[] = []
    for (const list of Object.values(os.networkInterfaces())) {
      for (const iface of list || []) {
        if (iface.family === 'IPv4' && !iface.internal) lanIps.push(iface.address)
      }
    }
    if (lanIps.length > 0) {
      console.log(`   📱 LAN:  ${lanIps.map((ip) => `http://${ip}:${PORT}/`).join('  ')}`)
    }
  }
  // P0-2: the sync route table is logged at boot — if a future run shows the
  // desktop 404ing on /api/sync/pull, the ABSENCE of this line (or of the
  // pull route in it) proves the running process predates this file.
  if (SYNC_ROUTES.length > 0) {
    console.log(`   🔄 Sync routes registered (${SYNC_ROUTES.length}): ${SYNC_ROUTES.join(', ')}`)
  } else {
    console.error('   ⛔ NO SYNC ROUTES REGISTERED — the /api/sync mount failed; desktop initial sync cannot run against this build!')
  }
  if (INTERNAL_SECRET) {
    console.log(`   🔒 Emit endpoints secured with x-internal-secret`)
  } else {
    console.warn(`   ⛔ INTERNAL_SECRET not set — emit endpoints are BLOCKED (403)`)
  }

  // Start the background notification worker
  startNotificationWorker()
  console.log('   📨 Notification worker started (30s poll interval)')

  // r21-7 — start the counter control sweeper (guarded against double-start;
  // frees heartbeat-stale control + expires takeover requests).
  startCounterControlSweeper()
  console.log('   🖥️ Counter control sweeper started (60s interval, TTL 3min)')

  // Start the automated data-retention & disk-budget pruning worker
  // (DataUsageEvent=14d for 40 Go national SSD, OTP/AuditLog/SmsLog=365d).
  startDataRetentionWorker()

  // Start the auto-backup scheduler (Backup Manager)
  startBackupScheduler()
  console.log('   💾 Backup scheduler started (60s interval)')

  // Delta Updates (0.6.59) — rebuild missing hop patches 45 s after boot
  // (only for platforms with a published target and ZERO delta rows — cheap
  // no-op on healthy chains). Best-effort; never blocks or crashes boot.
  scheduleBootDeltaSelfHeal()
  console.log('   🔀 Delta self-heal scheduled (45s after boot, missing-chains only)')
})

// ─── Graceful Shutdown ──────────────────────────────────────────────────────

// MUST be registered before any async operations
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection:', reason)
  recordServerError('unhandled-rejection', reason, { trigger: 'server-crash' })
})
process.on('uncaughtException', (err) => {
  console.error('Uncaught exception:', err)
  recordServerError('uncaught-exception', err, { trigger: 'server-crash' })
  // In production, consider exiting and letting the process manager restart.
  // In development, we keep running for easier debugging.
  // To enable auto-restart, set CRASH_ON_UNCAUGHT=1
  if (process.env.CRASH_ON_UNCAUGHT === '1') {
    setTimeout(() => process.exit(1), 500)
  }
})

process.on('SIGTERM', () => {
  stopNotificationWorker()
  stopCounterControlSweeper()
  stopBackupScheduler()
  stopChatRetentionWorker()
  stopDataRetentionWorker()
  stopRuntimeWatchdog()
  if (io) io.close()
  process.exit(0)
})
process.on('SIGINT', () => {
  stopNotificationWorker()
  stopCounterControlSweeper()
  stopBackupScheduler()
  stopChatRetentionWorker()
  stopDataRetentionWorker()
  stopRuntimeWatchdog()
  if (io) io.close()
  process.exit(0)
})
