/**
 * BLASTI Desktop — Controlled Local SQLite Schema Management
 * ═════════════════════════════════════════════════════════════════════════
 *
 * THE authoritative, NON-DESTRUCTIVE schema lifecycle for the desktop local
 * database. This module REPLACES the old `prisma db push --accept-data-loss`
 * startup mechanism, which was destructive: when the shared Prisma schema
 * drifted from the local database it dropped untracked tables — including
 * `_sync_meta` — silently destroying the sync cursor and local sync state
 * ("no such table: _sync_meta" after every schema-affecting release).
 *
 * Lifecycle implemented here (spec §3):
 *
 *   detect current DB schema/version
 *        ↓
 *   apply only required safe migrations
 *        ↓
 *   preserve existing data
 *        ↓
 *   verify required tables
 *        ↓
 *   continue
 *
 * Rules enforced by this module:
 *   - NEVER drops a table. NEVER drops a column. NEVER recreates an existing
 *     database. There is no code path here that can erase user/agency data.
 *   - The sync infrastructure tables (`_sync_meta`, `_sync_conflicts`,
 *     `_pending_mutations`, `_sync_applied_mutations`) are created with
 *     CREATE TABLE IF NOT EXISTS and are additionally declared in the shared
 *     Prisma schema (LocalSyncMeta / LocalSyncConflict / LocalPendingMutation /
 *     LocalSyncAppliedMutation) so even a dev-time `prisma db push` cannot
 *     remove them.
 *   - Schema version is stamped in `_sync_meta` ('schema_version'). Existing
 *     databases created by the legacy db-push mechanism are recognized,
 *     verified, topped-up with any missing infrastructure, and stamped —
 *     their data is never touched.
 *   - First-time creation applies the full embedded DDL
 *     (lib/schema-init-sql.js, generated from the shared Prisma schema) with
 *     IF NOT EXISTS hardening, so creation is idempotent and safe to
 *     re-run over any partial state.
 *   - Works fully self-contained at runtime (no Prisma CLI, no monorepo
 *     directory, no network) — packaged-app safe.
 *
 * Future schema upgrades: append a step to MIGRATION_STEPS with the next
 * version number. Only missing versions run. Upgrades must be additive
 * (CREATE ... IF NOT EXISTS / ALTER TABLE ADD COLUMN guarded by introspection).
 */

const fs = require('fs')
const path = require('path')

// ─── Versioning ─────────────────────────────────────────────────────────────

/** Current local schema version. Bump when adding MIGRATION_STEPS. */
// v10 = user-uid (UID-0.6.14). NOTE: v8/v9 predate this bump — they were
// added without raising the constant, so the version-gated runner skipped
// them (their columns still converged through the DDL column top-up).
// Bumping to 10 lets the gated runner apply v8/v9/v10 once on stamped DBs;
// every statement is guarded/tolerant so re-runs are harmless.
// v12 = payment-settings transfer details (r21-6).
// v13 = counter control (claim/heartbeat lease + control requests — r21-8).
// v14 = per-device new-user onboarding state (0.6.129).
// v17 = SubscriptionPlan.agencyChat + AgencyDevice.isDefaultDisplay (0.8.30).
const LOCAL_SCHEMA_VERSION = 17

/**
 * Incremental upgrade steps BETWEEN versions. Each step:
 *   { version: <int>, name: <string>, statements: [sql, ...] }
 * Steps run in ascending order for any DB whose stamped version is lower
 * than the step version. Statements must be idempotent/additive.
 *
 * v2 (Task 14 — User sync/auth contract):
 *   - LocalDeviceCredential: desktop-only per-(user, device) unlock
 *     verifier. NEVER synced; the cloud copy of this table stays empty.
 *   - User.passwordHash becomes NULLABLE. SQLite cannot relax a NOT NULL
 *     constraint in place, so the column-shape change is applied by the
 *     guarded, data-preserving table rebuild in
 *     _rebuildUserPasswordHashNullable() (convergence pass below) which
 *     runs on EVERY ensureSchema call regardless of the version stamp —
 *     legacy-adopted databases skip version-gated steps, so the rebuild
 *     deliberately does NOT live here.
 */
const MIGRATION_STEPS = [
  {
    version: 2,
    name: 'local-device-credential (desktop unlock verifier; passwordHash → nullable handled by convergence rebuild)',
    statements: [
      'CREATE TABLE "LocalDeviceCredential" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "deviceId" TEXT NOT NULL, "verifierHash" TEXT NOT NULL, "salt" TEXT NOT NULL, "algo" TEXT NOT NULL DEFAULT \'scrypt\', "scryptN" INTEGER NOT NULL DEFAULT 16384, "scryptR" INTEGER NOT NULL DEFAULT 8, "scryptP" INTEGER NOT NULL DEFAULT 1, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL, "revokedAt" DATETIME, CONSTRAINT "LocalDeviceCredential_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE CASCADE ON UPDATE CASCADE)',
      'CREATE INDEX "LocalDeviceCredential_userId_idx" ON "LocalDeviceCredential"("userId")',
      'CREATE UNIQUE INDEX "LocalDeviceCredential_userId_deviceId_key" ON "LocalDeviceCredential"("userId", "deviceId")',
    ],
  },
  {
    // Task 22 — email/phone verification flags. The regenerated shared
    // Prisma client now includes these columns on User, so the local SQLite
    // User table MUST have them for every local profile write to succeed.
    version: 3,
    name: 'user-verification-flags (emailVerified/phoneVerified — Task 22)',
    statements: [
      'ALTER TABLE "User" ADD COLUMN "emailVerified" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "User" ADD COLUMN "phoneVerified" BOOLEAN NOT NULL DEFAULT false',
    ],
  },
  {
    // Round 15 — file system: (a) Agency.workingDays rides beside the working
    // hours through the v2 sync engine; (b) the FileAsset registry tracks
    // every locally stored file for the desktop file-sync worker (the shared
    // Prisma client now includes the model, so the local table MUST exist).
    // The convergence column/table top-up below additionally self-heals any
    // database shape that skipped this step.
    version: 4,
    name: 'agency-working-days + FileAsset file-sync registry (Round 15)',
    statements: [
      'ALTER TABLE "Agency" ADD COLUMN "workingDays" TEXT NOT NULL DEFAULT \'1,2,3,4,5\'',
      'CREATE TABLE "FileAsset" ("id" TEXT NOT NULL PRIMARY KEY, "deviceFileId" TEXT NOT NULL, "bucket" TEXT NOT NULL, "storagePath" TEXT NOT NULL, "originalName" TEXT, "mimeType" TEXT, "size" INTEGER NOT NULL DEFAULT 0, "checksum" TEXT, "url" TEXT NOT NULL, "ownerId" TEXT, "agencyId" TEXT, "syncState" TEXT NOT NULL DEFAULT \'LOCAL_ONLY\', "remoteFileId" TEXT, "remoteUrl" TEXT, "syncedAt" DATETIME, "lastError" TEXT, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL, "deletedAt" DATETIME)',
      'CREATE UNIQUE INDEX "FileAsset_deviceFileId_key" ON "FileAsset"("deviceFileId")',
      'CREATE INDEX "FileAsset_updatedAt_idx" ON "FileAsset"("updatedAt")',
      'CREATE INDEX "FileAsset_ownerId_idx" ON "FileAsset"("ownerId")',
      'CREATE INDEX "FileAsset_agencyId_idx" ON "FileAsset"("agencyId")',
    ],
  },
  {
    // Task 37-d — 2-tier staff authority + counter occupation:
    //   AgencyStaff.canCreateBranches / canDeleteBranches /
    //   canPurchaseSubscription / canManageSubscription (normalized boolean
    //   columns mirroring the cloud schema) and Counter.occupiedAt (occupation
    //   timestamp for the repurposed Counter.staffId "occupied by" pointer).
    // The shared Prisma client is generated from the same schema, so the local
    // SQLite tables MUST carry these columns for every authority write to
    // succeed. The convergence pass below additionally self-heals any database
    // shape that skipped this step (legacy-adopted DBs, crash mid-step).
    version: 5,
    name: 'staff-authority booleans + counter occupation timestamp (Task 37-d)',
    statements: [
      'ALTER TABLE "AgencyStaff" ADD COLUMN "canCreateBranches" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "AgencyStaff" ADD COLUMN "canDeleteBranches" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "AgencyStaff" ADD COLUMN "canPurchaseSubscription" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "AgencyStaff" ADD COLUMN "canManageSubscription" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "Counter" ADD COLUMN "occupiedAt" DATETIME',
    ],
  },
  {
    // Support tickets (complaints/suggestions/questions/notes to the super
    // admin). Agency tickets sync down to owning desktops (agency-scoped in
    // the sync registry); customer tickets stay cloud-side. The regenerated
    // shared Prisma client includes the model, so the local SQLite table
    // MUST exist for the local support routes to read/write it. The
    // convergence pass below additionally self-heals any database shape
    // that skipped this step.
    version: 6,
    name: 'SupportTicket table (super-admin support desk)',
    statements: [
      'CREATE TABLE "SupportTicket" ("id" TEXT NOT NULL PRIMARY KEY, "userId" TEXT NOT NULL, "agencyId" TEXT, "subject" TEXT NOT NULL, "category" TEXT NOT NULL DEFAULT \'QUESTION\', "status" TEXT NOT NULL DEFAULT \'OPEN\', "priority" TEXT NOT NULL DEFAULT \'NORMAL\', "message" TEXT NOT NULL, "reply" TEXT, "repliedAt" DATETIME, "repliedBy" TEXT, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "SupportTicket_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE, CONSTRAINT "SupportTicket_agencyId_fkey" FOREIGN KEY ("agencyId") REFERENCES "Agency" ("id") ON DELETE SET NULL ON UPDATE CASCADE)',
      'CREATE INDEX "SupportTicket_userId_createdAt_idx" ON "SupportTicket"("userId", "createdAt")',
      'CREATE INDEX "SupportTicket_agencyId_createdAt_idx" ON "SupportTicket"("agencyId", "createdAt")',
      'CREATE INDEX "SupportTicket_status_createdAt_idx" ON "SupportTicket"("status", "createdAt")',
    ],
  },
  {
    // Task 3 (messaging providers) — delivery-report correlation: eSMS Africa
    // and Meta WhatsApp webhooks land with the PROVIDER's message id; the
    // idempotent DLR handler matches SmsLog rows through this column to
    // advance PENDING → SENT → DELIVERED → READ. The regenerated shared
    // Prisma client includes the field, so every local write path needs it.
    version: 7,
    name: 'smslog-provider-message-id (DLR webhook correlation — Task 3)',
    statements: [
      'ALTER TABLE "SmsLog" ADD COLUMN "providerMessageId" TEXT',
    ],
  },
  {
    // P2-10 — Service.durationMinutes + Service.priority (queue priority +
    // per-service ETA estimate) and the CounterService join table (the
    // Counter↔Service binding). Mirror of the cloud Prisma schema so pulled
    // cloud records pass the schema-aware sanitizer and the local call-next
    // can honor priority/binding offline.
    version: 8,
    name: 'P2-10 service duration/priority + CounterService binding',
    statements: [
      'ALTER TABLE "Service" ADD COLUMN "durationMinutes" INTEGER',
      'ALTER TABLE "Service" ADD COLUMN "priority" INTEGER NOT NULL DEFAULT 0',
      'CREATE TABLE IF NOT EXISTS "CounterService" ("counterId" TEXT NOT NULL, "serviceId" TEXT NOT NULL, "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "CounterService_pkey" PRIMARY KEY ("counterId", "serviceId"), CONSTRAINT "CounterService_counterId_fkey" FOREIGN KEY ("counterId") REFERENCES "Counter" ("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "CounterService_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service" ("id") ON DELETE CASCADE ON UPDATE CASCADE)',
      'CREATE INDEX IF NOT EXISTS "CounterService_serviceId_idx" ON "CounterService"("serviceId")',
    ],
  },
  {
    version: 9,
    name: 'Agencies Management — AgencyCategory slug/isActive/sortOrder + Agency.specialtyIds',
    statements: [
      'ALTER TABLE "AgencyCategory" ADD COLUMN "slug" TEXT',
      'ALTER TABLE "AgencyCategory" ADD COLUMN "isActive" BOOLEAN NOT NULL DEFAULT true',
      'ALTER TABLE "AgencyCategory" ADD COLUMN "sortOrder" INTEGER NOT NULL DEFAULT 0',
      // Backfill slug = name (the legacy contract: the name IS the value in
      // Agency.category). Built-in slugs arrive via the cloud pull.
      "UPDATE \"AgencyCategory\" SET \"slug\" = \"name\" WHERE \"slug\" IS NULL",
      // Unique index may already exist on fresh DBs created from the full DDL.
      'CREATE UNIQUE INDEX IF NOT EXISTS "AgencyCategory_slug_key" ON "AgencyCategory"("slug")',
      'ALTER TABLE "Agency" ADD COLUMN "specialtyIds" TEXT',
    ],
  },
  {
    // UID-0.6.14 — immutable BLASTI UID on User ({TYPE}-{WILAYA}-{SEQ},
    // e.g. "CU-16-00042"). Assigned once on the cloud; the desktop only ever
    // MIRRORS it from the sync feed (it is in the User immutableFields set,
    // so pushes can never alter it). All-NULL existing rows are fine: SQLite
    // unique indexes allow any number of NULLs.
    version: 10,
    name: 'user-uid (immutable BLASTI account identifier — UID-0.6.14)',
    statements: [
      'ALTER TABLE "User" ADD COLUMN "uid" TEXT',
      'CREATE UNIQUE INDEX IF NOT EXISTS "User_uid_key" ON "User"("uid")',
    ],
  },
  {
    // 0.6.20 parity audit — Service.price (cloud schema has it; the desktop
    // sanitizer silently DROPPED it from every pulled service row, so prices
    // edited on the webapp vanished offline and agency-settings could not
    // show/edit them). Nullable INTEGER, cloud default 0.
    version: 11,
    name: 'service-price (cloud parity — Task C pricing)',
    statements: [
      'ALTER TABLE "Service" ADD COLUMN "price" INTEGER',
    ],
  },
  {
    // r21-6 — PaymentSettings transfer details (cloud parity): holder name /
    // address for the CCP + bank accounts (displayed to agencies picking a
    // manual payment method) and the BaridiMob toggle + number. All nullable
    // / defaulted — additive and data-preserving. Mirrors the schema v12 DDL
    // in schema-init-sql.js and the desktop prisma schema (client regenerated).
    version: 12,
    name: 'payment-settings transfer details (ccp/bank holder+address, BaridiMob)',
    statements: [
      'ALTER TABLE "PaymentSettings" ADD COLUMN "ccpHolderName" TEXT',
      'ALTER TABLE "PaymentSettings" ADD COLUMN "ccpAddress" TEXT',
      'ALTER TABLE "PaymentSettings" ADD COLUMN "bankHolderName" TEXT',
      'ALTER TABLE "PaymentSettings" ADD COLUMN "bankAddress" TEXT',
      'ALTER TABLE "PaymentSettings" ADD COLUMN "baridiMobEnabled" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "PaymentSettings" ADD COLUMN "baridiMobNumber" TEXT',
    ],
  },
  {
    // r21-8 — counter CONTROL model (claim/heartbeat/release + requests):
    //   Counter gains the control lease columns (who controls it + when it
    //   was claimed / last heartbeated — the sweeper releases counters whose
    //   heartbeat is older than 3 minutes), and CounterControlRequest stores
    //   the 60s "request control" window (holder approves/rejects; the
    //   sweeper auto-transfers on expiry while the requester is still an
    //   active member, else stamps EXPIRED). All additive / nullable —
    //   data-preserving. Mirrors the schema v13 DDL in schema-init-sql.js and
    //   the desktop prisma schema (client regenerated).
    version: 13,
    name: 'counter control lease columns + CounterControlRequest table',
    statements: [
      'ALTER TABLE "Counter" ADD COLUMN "controlledByUserId" TEXT',
      'ALTER TABLE "Counter" ADD COLUMN "controlledByStaffId" TEXT',
      'ALTER TABLE "Counter" ADD COLUMN "controlClaimedAt" DATETIME',
      'ALTER TABLE "Counter" ADD COLUMN "controlHeartbeatAt" DATETIME',
      'CREATE TABLE IF NOT EXISTS "CounterControlRequest" ("id" TEXT NOT NULL PRIMARY KEY, "counterId" TEXT NOT NULL, "agencyId" TEXT NOT NULL, "fromUserId" TEXT NOT NULL, "fromStaffId" TEXT, "requestedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "expiresAt" DATETIME NOT NULL, "status" TEXT NOT NULL DEFAULT \'PENDING\', "resolvedByUserId" TEXT, "resolvedAt" DATETIME, CONSTRAINT "CounterControlRequest_counterId_fkey" FOREIGN KEY ("counterId") REFERENCES "Counter" ("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "CounterControlRequest_agencyId_fkey" FOREIGN KEY ("agencyId") REFERENCES "Agency" ("id") ON DELETE CASCADE ON UPDATE CASCADE)',
      'CREATE INDEX IF NOT EXISTS "CounterControlRequest_counterId_idx" ON "CounterControlRequest"("counterId")',
      'CREATE INDEX IF NOT EXISTS "CounterControlRequest_agencyId_idx" ON "CounterControlRequest"("agencyId")',
      'CREATE INDEX IF NOT EXISTS "CounterControlRequest_status_expiresAt_idx" ON "CounterControlRequest"("status", "expiresAt")',
    ],
  },
  {
    // 0.6.129 — per-device new-user welcome-dialog state. The CLOUD API owns
    // the first-session/new-device gate
    // (DeviceRegistration.onboardingCompletedAt); the local mirror MUST carry
    // the column because the shared Prisma client (regenerated from
    // packages/db) now includes it and any local DeviceRegistration write
    // would fail without it. Nullable / additive — data-preserving. Mirrors
    // the schema v14 DDL in schema-init-sql.js and the desktop prisma schema.
    version: 14,
    name: 'device-onboarding-state (DeviceRegistration.onboardingCompletedAt — 0.6.129)',
    statements: [
      'ALTER TABLE "DeviceRegistration" ADD COLUMN "onboardingCompletedAt" DATETIME',
    ],
  },
  {
    // 0.6.164 — SubscriptionPlan benefits-engine columns. The desktop prisma
    // schema (regenerated client) now models the cloud benefit columns
    // (0.6.142/157/164): the local plan row drives the offline dormant-gate
    // (checkQueueIssuanceGates) and must carry dormantOperations to honor
    // the plan-driven FREE allowance. Additive / data-preserving; each ALTER
    // is guarded by the tolerant runner so partially-migrated DBs re-run
    // cleanly. Mirrors the schema-init-sql.js DDL.
    version: 15,
    name: 'subscription-plan benefits columns (0.6.142/157/164)',
    statements: [
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "triennialDiscount" INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "maxCountersPerBranch" INTEGER NOT NULL DEFAULT -1',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "maxActiveQueuesPerBranch" INTEGER NOT NULL DEFAULT -1',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "monthlyTicketsCap" INTEGER NOT NULL DEFAULT -1',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "analyticsLevel" TEXT NOT NULL DEFAULT \'BASIC\'',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "onlineReservation" BOOLEAN NOT NULL DEFAULT true',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "walkInReservation" BOOLEAN NOT NULL DEFAULT true',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "maxKiosks" INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "maxPrinters" INTEGER NOT NULL DEFAULT 0',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "dormantLoginAllowed" BOOLEAN NOT NULL DEFAULT true',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "dormantOperations" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "aiPostersPerMonth" INTEGER NOT NULL DEFAULT 10',
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "posterImageUploads" BOOLEAN NOT NULL DEFAULT false',
    ],
  },
  {
    // 0.7.10 — E12 fix: race-free ServiceDurationStats rows. The old recorder
    // (findFirst → update-or-create) let two concurrent completions of the
    // same (agency, service, staff) row double-create it, silently halving
    // the engine's data. This migration dedupes existing rows (keeping the
    // oldest) and adds the COALESCE expression unique index (SQLite counts
    // NULLs as distinct, so the expression makes NULL-staffId rows conflict
    // too). Mirrors the schema-init-sql.js DDL and the nullsNotDistinct
    // unique key in the cloud Prisma schema.
    version: 16,
    name: 'ServiceDurationStats dedupe + unique key (E12 — 0.7.10)',
    statements: [
      'DELETE FROM "ServiceDurationStats" WHERE rowid NOT IN (SELECT MIN(rowid) FROM "ServiceDurationStats" GROUP BY "agencyId", "serviceId", COALESCE("staffId", \x27\x27))',
      'CREATE UNIQUE INDEX IF NOT EXISTS "ServiceDurationStats_unique_key" ON "ServiceDurationStats"("agencyId", "serviceId", COALESCE("staffId", \x27\x27))',
    ],
  },
  {
    // 0.8.30 — Desktop schema parity fix: SubscriptionPlan.agencyChat and
    // AgencyDevice.isDefaultDisplay exist in apps/desktop/prisma/schema.prisma
    // (generated client queries them on every upsert), but were missing from
    // schema-init-sql.js, causing stage=subscriptionPlans to fail and cascade
    // 635+ FK violations + 30s transaction timeout during initial sync.
    version: 17,
    name: 'SubscriptionPlan.agencyChat + AgencyDevice.isDefaultDisplay parity (0.8.30)',
    statements: [
      'ALTER TABLE "SubscriptionPlan" ADD COLUMN "agencyChat" BOOLEAN NOT NULL DEFAULT false',
      'ALTER TABLE "AgencyDevice" ADD COLUMN "isDefaultDisplay" BOOLEAN NOT NULL DEFAULT false',
    ],
  },
]

// ─── Embedded first-creation DDL ────────────────────────────────────────────

const SCHEMA_INIT_SQL = require('./schema-init-sql')

// ─── Protected sync infrastructure tables ───────────────────────────────────
// Must stay byte-compatible with the Prisma models (LocalSyncMeta etc.) and
// with the runtime DDL in sync-service.js / index.js.

const SYNC_INFRA_DDL = [
  'CREATE TABLE IF NOT EXISTS "_sync_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS "_sync_conflicts" ("id" TEXT PRIMARY KEY, "modelName" TEXT NOT NULL, "recordId" TEXT NOT NULL, "agencyId" TEXT, "localVersion" BIGINT, "cloudVersion" BIGINT, "localData" TEXT, "cloudData" TEXT, "resolution" TEXT DEFAULT \'pending\', "resolvedAt" BIGINT, "createdAt" BIGINT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS "idx_sync_conflicts_model" ON "_sync_conflicts"("modelName")',
  'CREATE INDEX IF NOT EXISTS "idx_sync_conflicts_resolution" ON "_sync_conflicts"("resolution")',
  'CREATE TABLE IF NOT EXISTS "_pending_mutations" ("id" TEXT PRIMARY KEY, "method" TEXT NOT NULL, "path" TEXT NOT NULL, "body" TEXT, "headers" TEXT, "status" TEXT NOT NULL DEFAULT \'pending\', "attempts" INTEGER NOT NULL DEFAULT 0, "max_attempts" INTEGER NOT NULL DEFAULT 5, "created_at" BIGINT NOT NULL, "last_attempt_at" BIGINT, "next_retry_at" BIGINT, "last_http_status" INTEGER, "last_error" TEXT, "response_data" TEXT, "idempotency_key" TEXT)',
  'CREATE INDEX IF NOT EXISTS "idx_pending_mutations_status" ON "_pending_mutations"("status")',
  'CREATE UNIQUE INDEX IF NOT EXISTS "idx_pending_mutations_idem" ON "_pending_mutations"("idempotency_key")',
  'CREATE TABLE IF NOT EXISTS "_sync_applied_mutations" ("key" TEXT PRIMARY KEY, "appliedAt" BIGINT NOT NULL)',
  // Part K: durable deferred-change queue — a dependency-failed change is
  // PERSISTED here before the pull cursor may advance past it. Never in-memory.
  'CREATE TABLE IF NOT EXISTS "_deferred_changes" ("id" TEXT PRIMARY KEY, "agencyId" TEXT NOT NULL, "source" TEXT NOT NULL DEFAULT \'pull\', "sequence" INTEGER, "stage" TEXT, "model" TEXT NOT NULL, "recordId" TEXT NOT NULL, "operation" TEXT NOT NULL, "payload" TEXT, "dependencyError" TEXT, "retryCount" INTEGER NOT NULL DEFAULT 0, "firstSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastRetryAt" DATETIME, "nextRetryAt" DATETIME, "status" TEXT NOT NULL DEFAULT \'PENDING\', "lastError" TEXT)',
  'CREATE INDEX IF NOT EXISTS "idx_deferred_agency_status" ON "_deferred_changes"("agencyId", "status")',
  'CREATE INDEX IF NOT EXISTS "idx_deferred_status_next" ON "_deferred_changes"("status", "nextRetryAt")',
]

const SYNC_INFRA_TABLES = [
  '_sync_meta',
  '_sync_conflicts',
  '_pending_mutations',
  '_sync_applied_mutations',
  '_deferred_changes',
]

// ─── Required-table verification list ───────────────────────────────────────
// The 19 synced models come from the sync registry when available; core
// operational/infrastructure tables are always required.

const CORE_REQUIRED_TABLES = [
  // sessions & identity
  'User',
  // desktop-only local unlock credential (Task 14 — never synced)
  'LocalDeviceCredential',
  // desktop-only file-sync registry (Round 15 — never synced as records;
  // blobs mirror through /api/files/sync/* instead)
  'FileAsset',
  // agency + dataset
  'Agency', 'AgencyStaff', 'Service', 'Branch', 'Counter',
  'QueueSettings', 'Reservation',
  // sync engine infrastructure
  'SyncChange', 'SyncMutation', 'AgencyLocalState', 'DeletedRecord',
  // protected sync tables
  ...SYNC_INFRA_TABLES,
  // ETA Engine v2.0 — offline duration learner (eta-local.js raw SQL).
  // 0.7.00 RESTORE: the table had been lost from the embedded DDL, so the
  // offline learner silently stayed cold forever. Listed as REQUIRED so the
  // missing-table top-up creates it on legacy databases and the readiness
  // gate verifies it on fresh ones.
  'ServiceDurationStats',
]

function loadRegistryModels() {
  const candidates = [
    path.join(__dirname, '..', '..', '..', '..', 'packages', 'core', 'sync-registry.json'),
    path.join(__dirname, 'sync-registry.json'), // packaged copy
  ]
  for (const p of candidates) {
    try {
      const reg = JSON.parse(fs.readFileSync(p, 'utf-8'))
      if (Array.isArray(reg.syncedModels) && reg.syncedModels.length > 0) {
        return reg.syncedModels
      }
    } catch { /* try next */ }
  }
  // Frozen fallback mirrors packages/core/sync-registry.json (protocol v2)
  return ['Agency', 'User', 'AgencyStaff', 'Service', 'Branch', 'Counter', 'QueueSettings',
    'Reservation', 'Transaction', 'SmsSettings', 'PaymentSettings', 'Notification',
    'Announcement', 'GlobalAnnouncement', 'Review', 'Favorite', 'FAQ',
    'SubscriptionPlan', 'PlanFeature', 'AgencyCategory', 'SupportTicket']
}

// ─── SQL utilities ──────────────────────────────────────────────────────────

/**
 * Split a SQL script into individual statements. Quote-aware: semicolons
 * inside single-quoted string literals never split.
 */
function splitSqlStatements(sql) {
  const out = []
  let current = ''
  let inString = false
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i]
    if (c === "'") {
      inString = !inString
      current += c
    } else if (c === ';' && !inString) {
      if (current.trim()) out.push(current.trim())
      current = ''
    } else {
      current += c
    }
  }
  if (current.trim()) out.push(current.trim())
  return out
}

/** Strip comment-only lines from a Prisma migrate diff script. */
function stripCommentLines(sql) {
  return sql
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n')
}

/** Harden CREATE statements so they can run safely over existing objects. */
function hardenCreate(sql) {
  return sql
    .replace(/CREATE TABLE "/g, 'CREATE TABLE IF NOT EXISTS "')
    .replace(/CREATE UNIQUE INDEX "/g, 'CREATE UNIQUE INDEX IF NOT EXISTS "')
    .replace(/CREATE INDEX "/g, 'CREATE INDEX IF NOT EXISTS "')
}

async function listTables(db) {
  const rows = await db.$queryRawUnsafe(
    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
  )
  return (rows || []).map((r) => r.name)
}

async function tableColumns(db, table) {
  try {
    const rows = await db.$queryRawUnsafe(`PRAGMA table_info("${table}")`)
    return (rows || []).map((r) => r.name)
  } catch {
    return []
  }
}

/**
 * Parse the embedded init DDL into { table: { column: addColumnSqlFragment } }.
 * Used for additive column top-up on databases created by older schema
 * versions (the historic destructive db-push handled this by recreating
 * tables — we do it with guarded ALTER TABLE ADD COLUMN instead).
 */
function parseDdlColumns(initSql) {
  const map = {}
  const statements = splitSqlStatements(stripCommentLines(initSql))
  for (const stmt of statements) {
    const m = stmt.match(/^CREATE TABLE "([^"]+)"\s*\(([\s\S]*)\)\s*$/)
    if (!m) continue
    const table = m[1]
    const body = m[2]
    // Split top-level commas only (respect nested parens in FOREIGN KEY(...)).
    const parts = []
    let depth = 0
    let cur = ''
    let inStr = false
    for (const c of body) {
      if (c === "'") { inStr = !inStr; cur += c; continue }
      if (!inStr) {
        if (c === '(') depth++
        else if (c === ')') depth--
        else if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue }
      }
      cur += c
    }
    if (cur.trim()) parts.push(cur)
    const cols = {}
    for (const raw of parts) {
      const part = raw.trim()
      const cm = part.match(/^"([^"]+)"\s+(.*)$/s)
      if (!cm) continue // table-level constraint (PRIMARY KEY / FOREIGN KEY / UNIQUE)
      const colName = cm[1]
      let def = cm[2].trim()
      // Transform to an ADD COLUMN fragment SQLite accepts:
      def = def.replace(/\bPRIMARY KEY\b/gi, '')
      // NOT NULL without DEFAULT is illegal in ADD COLUMN → make nullable.
      const hasDefault = /\bDEFAULT\b/i.test(def)
      if (!hasDefault) def = def.replace(/\bNOT NULL\b/gi, '')
      // Non-constant defaults (now()) are illegal in ADD COLUMN → drop them.
      const dm = def.match(/\bDEFAULT\s+(now\(\)|CURRENT_TIMESTAMP)/i)
      if (dm) def = def.replace(dm[0], '')
      // REFERENCES cannot always be attached via ADD COLUMN — strip (FKs are
      // enforced at the application layer for top-up columns).
      def = def.replace(/\bREFERENCES\s+[^,]*/gi, '')
      def = def.replace(/\s+/g, ' ').trim().replace(/,$/, '')
      cols[colName] = def
    }
    map[table] = cols
  }
  return map
}

// ─── Meta helpers (self-bootstrapping) ──────────────────────────────────────

async function ensureMetaTable(db) {
  await db.$executeRawUnsafe(
    'CREATE TABLE IF NOT EXISTS "_sync_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)'
  )
}

async function getMeta(db, key) {
  try {
    const rows = await db.$queryRawUnsafe('SELECT value FROM "_sync_meta" WHERE key = ?', key)
    return rows && rows[0] ? String(rows[0].value) : null
  } catch {
    return null
  }
}

async function setMeta(db, key, value) {
  await db.$executeRawUnsafe(
    'INSERT INTO "_sync_meta" ("key", "value") VALUES (?, ?) ' +
    'ON CONFLICT("key") DO UPDATE SET "value" = excluded."value"',
    key, String(value)
  )
}

// ─── Execution ──────────────────────────────────────────────────────────────

async function runStatements(db, statements, { tolerant = false } = {}) {
  const errors = []
  for (const stmt of statements) {
    try {
      await db.$executeRawUnsafe(stmt)
    } catch (err) {
      const msg = err?.message || String(err)
      // Benign when running hardened DDL over existing objects. "duplicate
      // column name" is equally benign for ALTER TABLE ADD COLUMN steps: it
      // means a previous run (or the convergence top-up) already added the
      // column — e.g. a crash between one ALTER and the version stamp must
      // never wedge the next startup (Task 37-d idempotency requirement).
      const benign = /already exists|duplicate column/i.test(msg)
      if (tolerant && benign) continue
      errors.push({ statement: stmt.substring(0, 100), error: msg })
    }
  }
  return errors
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Ensure the local database schema is present, current, and verified —
 * WITHOUT any destructive operation. Safe to call on every startup.
 *
 * @param {PrismaClient} db  The local Prisma client (SQLite).
 * @param {object} [opts]    { log?: (msg:string)=>void }
 * @returns {Promise<{ok:boolean, action:string, version:number,
 *                   tables:number, errors:object[], verified:string[]}>}
 */
async function ensureSchema(db, opts = {}) {
  const log = opts.log || ((m) => console.log(`[LocalDB] ${m}`))
  const result = { ok: false, action: 'unknown', version: 0, tables: 0, errors: [], verified: [] }

  if (!db) {
    result.action = 'no-database-client'
    result.errors.push({ error: 'Prisma client is not available' })
    return result
  }

  // 0. Bootstrap metadata table (never fails an existing DB — IF NOT EXISTS)
  await ensureMetaTable(db)

  // 1. Detect current state
  const tables = await listTables(db)
  result.tables = tables.length
  const stampedVersion = parseInt(await getMeta(db, 'schema_version') || '0', 10) || 0
  const businessTables = tables.filter((t) => !SYNC_INFRA_TABLES.includes(t))
  const isFresh = businessTables.length === 0

  // 2. Apply the correct path — every branch preserves data.
  if (isFresh) {
    // First-time creation: full embedded DDL (harden → idempotent).
    log('No existing tables — creating local schema (first-time initialization)')
    const statements = splitSqlStatements(stripCommentLines(SCHEMA_INIT_SQL)).map(hardenCreate)
    const errs = await runStatements(db, statements)
    if (errs.length) {
      result.action = 'create-failed'
      result.errors.push(...errs)
      log(`ERROR: schema creation had ${errs.length} failing statement(s): ${errs[0]?.error}`)
      return result
    }
    await setMeta(db, 'schema_version', LOCAL_SCHEMA_VERSION)
    await setMeta(db, 'schema_created_at', String(Date.now()))
    result.action = 'created'
    result.version = LOCAL_SCHEMA_VERSION
    log(`Schema created (version ${LOCAL_SCHEMA_VERSION}, ${statements.length} statements)`)
  } else if (stampedVersion === 0) {
    // Existing database from the legacy db-push era: no version stamp.
    // DO NOT recreate. Verify + top up missing infrastructure + stamp.
    log(`Existing local database detected (${tables.length} tables, no schema version) — adopting non-destructively`)
    const infraErrs = await runStatements(db, SYNC_INFRA_DDL.map(hardenCreate), { tolerant: true })
    if (infraErrs.length) {
      result.action = 'adopt-failed'
      result.errors.push(...infraErrs)
      log(`ERROR: infrastructure top-up failed: ${infraErrs[0]?.error}`)
      return result
    }
    await _ensurePendingMutationsIdempotencyColumn(db, log)
    await _ensureUserVerificationColumns(db, log)
    await setMeta(db, 'schema_version', LOCAL_SCHEMA_VERSION)
    await setMeta(db, 'schema_adopted_at', String(Date.now()))
    result.action = 'adopted-legacy'
    result.version = LOCAL_SCHEMA_VERSION
    log(`Legacy database adopted and stamped as schema version ${LOCAL_SCHEMA_VERSION} — data preserved`)
  } else {
    // Stamped database — run any pending incremental upgrades.
    let applied = 0
    for (const step of MIGRATION_STEPS) {
      if (step.version > stampedVersion && step.version <= LOCAL_SCHEMA_VERSION) {
        log(`Applying migration v${step.version}: ${step.name}`)
        // tolerant: benign "already exists / duplicate column" failures are
        // skipped so a crash between two statements of one step (ALTER is
        // auto-committed per statement) re-runs cleanly on the next start.
        const errs = await runStatements(db, step.statements.map(hardenCreate), { tolerant: true })
        if (errs.length) {
          result.action = 'upgrade-failed'
          result.errors.push(...errs)
          log(`ERROR: migration v${step.version} failed: ${errs[0]?.error}`)
          result.version = stampedVersion
          return result
        }
        await setMeta(db, 'schema_version', step.version)
        result.version = step.version
        applied++
      }
    }
    result.action = applied > 0 ? 'upgraded' : 'up-to-date'
    result.version = applied > 0 ? LOCAL_SCHEMA_VERSION : stampedVersion
    if (applied === 0) log(`Schema version ${stampedVersion} is up to date`)
    // Opportunistic top-up of protected tables (IF NOT EXISTS — zero-risk).
    await runStatements(db, SYNC_INFRA_DDL.map(hardenCreate), { tolerant: true })
    await _ensurePendingMutationsIdempotencyColumn(db, log)
    await _ensureUserVerificationColumns(db, log)
  }

  // 3b. CONVERGENCE (Task 22) — ensure User.emailVerified/phoneVerified on
  //     EVERY path (fresh DDL has them → no-op; legacy adoption skipped the
  //     version-gated step → adds them; stamped upgrades already migrated).
  await _ensureUserVerificationColumns(db, log)

  // 3b-bis. CONVERGENCE (Task 37-d) — ensure the staff-authority booleans on
  //     AgencyStaff + Counter.occupiedAt on EVERY path (same rationale as the
  //     Task 22 pass: legacy-adopted databases skip version-gated steps, and
  //     a crash mid-step must self-heal on the next start).
  await _ensureStaffAuthorityColumns(db, log)

  // 3. CONVERGENCE REBUILD (v2) — relax User.passwordHash to NULL-allowed.
  //    Self-guarding (no-op when already nullable) so it is safe on every
  //    call path: fresh creation (new DDL already nullable → no-op), legacy
  //    adoption (skips version-gated steps → NEEDS this pass), and stamped
  //    upgrades. Failure is FATAL to startup (ok=false): a database that
  //    still requires passwordHash would fail initial sync anyway, and the
  //    transactional rebuild rolls back completely on any error.
  try {
    const rebuild = await _rebuildUserPasswordHashNullable(db, log)
    if (rebuild && rebuild.rebuilt) {
      result.userPasswordHashRebuilt = true
    }
  } catch (err) {
    result.action = 'user-pwhash-rebuild-failed'
    result.errors.push({ error: `User.passwordHash rebuild failed: ${err?.message || err}` })
    log(`ERROR: User.passwordHash rebuild failed: ${err?.message || err}`)
    return result
  }

  // 3. CONVERGENCE TOP-UP — bring ANY database shape up to the current schema
  //    additively (data never touched):
  //    a. missing TABLES ← init DDL (hardened CREATE IF NOT EXISTS)
  //    b. missing COLUMNS on required tables ← guarded ALTER TABLE ADD COLUMN
  const finalTables = await listTables(db)
  result.tables = finalTables.length
  const registryModels = loadRegistryModels()
  const required = [...new Set([...CORE_REQUIRED_TABLES, ...registryModels])]
  const missingTables = required.filter((t) => !finalTables.includes(t))
  if (missingTables.length > 0) {
    // Apply only the DDL statements for missing tables (+ their indexes).
    const allStatements = splitSqlStatements(stripCommentLines(SCHEMA_INIT_SQL)).map(hardenCreate)
    const relevant = allStatements.filter((s) => {
      const tm = s.match(/CREATE TABLE IF NOT EXISTS "([^"]+)"/)
      const target = tm ? tm[1] : null
      if (target) return missingTables.includes(target)
      // Index statements: keep only when their parent table is among the
      // tables being created — an index over an absent table would fail
      // (SQLite validates FK/index parent tables at prepare time).
      const im = s.match(/ON "([^"]+)"/)
      return im ? missingTables.includes(im[1]) : false
    })
    const errs = await runStatements(db, relevant, { tolerant: true })
    if (errs.length) {
      result.action = 'topup-failed'
      result.errors.push(...errs)
      log(`ERROR: missing-table top-up failed: ${errs[0]?.error}`)
      return result
    }
    log(`Top-up created missing tables: ${missingTables.join(', ')}`)
  }

  // Column top-up (additive only).
  try {
    const expected = parseDdlColumns(SCHEMA_INIT_SQL)
    const addedCols = []
    for (const table of required) {
      const cols = expected[table]
      if (!cols) continue
      const existingCols = new Set(await tableColumns(db, table))
      if (existingCols.size === 0) continue // table missing entirely — handled above
      for (const [colName, colDef] of Object.entries(cols)) {
        if (existingCols.has(colName)) continue
        try {
          await db.$executeRawUnsafe(`ALTER TABLE "${table}" ADD COLUMN "${colName}" ${colDef}`)
          addedCols.push(`${table}.${colName}`)
        } catch (err) {
          log(`Warning: column top-up ${table}.${colName} skipped: ${err?.message || err}`)
        }
      }
    }
    if (addedCols.length > 0) log(`Column top-up added ${addedCols.length} missing column(s): ${addedCols.join(', ')} — data preserved`)
  } catch (err) {
    log(`Warning: column top-up skipped: ${err?.message || err}`)
  }

  // 4. Verify required tables exist (gate — this is what makes readiness mean
  //    something more than "the file exists").
  const verifiedTables = await listTables(db)
  result.tables = verifiedTables.length
  const stillMissing = required.filter((t) => !verifiedTables.includes(t))
  if (stillMissing.length > 0) {
    result.action = `verify-failed-after-${result.action}`
    result.errors.push({ error: `Missing required tables: ${stillMissing.join(', ')}` })
    log(`ERROR: required tables missing after schema step: ${stillMissing.join(', ')}`)
    return result
  }
  result.verified = required

  // 5. Integrity check (with non-destructive self-heal)
  // KNOWN QUIRK: SQLite 3.46 (bundled with Prisma/quaint) + pooled DDL
  // connections can leave an index missing entries when CREATE INDEX is
  // followed by further ALTER TABLE ADD COLUMN statements in the same top-up
  // pass — integrity_check then reports "row N missing from index X". This
  // is fully repairable WITHOUT touching any data by rebuilding the affected
  // indexes (REINDEX). Real corruption (any other problem type) still fails
  // the gate loudly.
  try {
    const runCheck = async () => {
      const rows = await db.$queryRawUnsafe('PRAGMA integrity_check')
      return (rows || []).map((r) => String(r.integrity_check))
    }
    const isClean = (probs) => probs.length === 0 || (probs.length === 1 && probs[0].toLowerCase() === 'ok')

    let problems = await runCheck()
    if (!isClean(problems)) {
      const healable = problems.length > 0 && problems.every((p) => /missing from index/i.test(p))
      if (healable) {
        const idxNames = [...new Set(problems
          .map((p) => (p.match(/missing from index ([^\s"]+)/i) || [])[1])
          .filter(Boolean))]
        for (const idx of idxNames) {
          try { await db.$executeRawUnsafe(`REINDEX "${idx}"`) } catch (err) {
            log(`Warning: REINDEX ${idx} failed: ${err?.message || err}`)
          }
        }
        problems = await runCheck()
        if (isClean(problems)) {
          log(`Self-heal: rebuilt ${idxNames.join(', ')} via REINDEX — integrity now OK (no data touched)`)
        }
      }
    }

    if (!isClean(problems)) {
      result.errors.push({ error: `integrity_check: ${problems.join(' | ')}` })
      const detail = problems.slice(0, 5).map((p) => p.substring(0, 120)).join(' | ')
      log(`ERROR: SQLite integrity_check reported ${problems.length} problem(s): ${detail || '(no detail)'}`)
      return result
    }
  } catch (err) {
    result.errors.push({ error: `integrity_check failed: ${err?.message || err}` })
    return result
  }

  result.ok = true
  log(`Sync metadata verified — schema version ${result.version}, ${result.tables} tables, integrity OK`)
  return result
}

/**
 * CONVERGENCE MIGRATION (schema v2): make User.passwordHash NULL-allowed on
 * databases created before the User sync/auth contract change.
 *
 * WHY: SQLite cannot ALTER a column's NOT NULL constraint. The cloud sync
 * feed never sends passwordHash (explicit USER_SYNC projection), so synced
 * desktop profiles must be able to store NULL — otherwise EVERY fresh
 * initial sync dies on the Users stage with "Argument passwordHash is
 * missing" and READY is never reached.
 *
 * HOW: in-place column surgery (see the detailed comment at the operation
 * below): ADD nullable column → UPDATE copy → DROP the NOT NULL original →
 * RENAME the replacement. The parent table is never renamed or dropped, so
 * NO foreign-key machinery is ever involved — swap-by-rename strategies are
 * provably dead ends (child FK clauses are always repointed on rename, and
 * a referenced parent's DROP leaves an unresolvable deferred RESTRICT
 * violation). All inside ONE transaction: any failure rolls the table back
 * to its exact prior shape. Post-conditions verify nullability, hash
 * preservation, and PRAGMA foreign_key_check cleanliness.
 *
 * Idempotent: exits without side effects when passwordHash is already
 * nullable (or the table/column is absent — the verify gate handles that).
 */
async function _rebuildUserPasswordHashNullable(db, log) {
  let cols
  try {
    cols = await db.$queryRawUnsafe('PRAGMA table_info("User")')
  } catch {
    return { rebuilt: false, reason: 'user-table-unreadable' }
  }
  if (!cols || cols.length === 0) return { rebuilt: false, reason: 'no-user-table' }
  const pwh = cols.find((c) => String(c.name) === 'passwordHash')
  if (!pwh) return { rebuilt: false, reason: 'no-passwordHash-column' }
  if (!Number(pwh.notnull)) return { rebuilt: false, reason: 'already-nullable' }

  log('User.passwordHash is NOT NULL (pre-v2 local shape) — relaxing to NULL-allowed non-destructively (all rows preserved)')

  // Views/triggers bound to User would break column surgery (and a rebuild
  // would silently drop them) — refuse loudly instead.
  const deps = await db.$queryRawUnsafe(
    "SELECT name, type FROM sqlite_master WHERE tbl_name = 'User' AND type IN ('view','trigger')"
  )
  if (deps && deps.length > 0) {
    throw new Error(`User table has ${deps.length} view/trigger object(s) (${deps.map((d) => d.name).join(', ')}) — refusing automatic migration (manual migration required)`)
  }

  // Refuse if passwordHash participates in any index (none in the schema;
  // a legacy db-push-era DB could differ — fail loudly, never guess).
  const userIndexes = await db.$queryRawUnsafe('PRAGMA index_list("User")')
  for (const idx of userIndexes || []) {
    const idxCols = await db.$queryRawUnsafe(`PRAGMA index_info("${idx.name}")`)
    if (idxCols.some((ic) => String(ic.name) === 'passwordHash')) {
      throw new Error(`User.passwordHash is indexed by "${idx.name}" — refusing automatic migration (manual migration required)`)
    }
  }

  // Engine capability: ADD/DROP/RENAME COLUMN surgery needs SQLite ≥ 3.35.
  // The desktop ALWAYS uses Prisma's bundled engine (≥3.46 for Prisma 6), so
  // this is a formality — but a version gate makes failure impossible to
  // miss if that ever changes.
  const ver = await db.$queryRawUnsafe('SELECT sqlite_version() AS v')
  const sqliteVersion = String(ver?.[0]?.v || '0')
  const [maj, min] = sqliteVersion.split('.').map((n) => parseInt(n, 10) || 0)
  if (maj < 3 || (maj === 3 && min < 35)) {
    throw new Error(`SQLite ${sqliteVersion} cannot relax a NOT NULL column in place (needs ≥3.35) — manual migration required`)
  }

  // ══ HOW (proven — see the diagnosis notes below) ═══════════════════════
  // SQLite ≥3.25 ALWAYS repoints child FK clauses when a referenced table is
  // RENAMEd (even with legacy_alter_table=ON), and DROPPing a referenced
  // parent leaves an unresolvable deferred violation (RESTRICT fires even
  // under defer_foreign_keys) — both swap-by-rename strategies die at COMMIT
  // with "Foreign key constraint violated". The operation below NEVER drops
  // or renames the parent table, so no FK machinery is ever involved:
  //
  //   1. ADD COLUMN "passwordHash__v2" TEXT          (NULL-able, no default)
  //   2. UPDATE User SET passwordHash__v2 = passwordHash
  //   3. DROP COLUMN "passwordHash"                  (no index/FK/trigger
  //       dependents — guarded above — so the engine allows it; it rewrites
  //       rows in place)
  //   4. RENAME COLUMN "passwordHash__v2" → "passwordHash"
  //
  // Column ORDER changes (passwordHash moves to the end of the column list)
  // — irrelevant: Prisma maps columns BY NAME, and INSERT/SELECT in this
  // codebase always use explicit column lists. All inside ONE interactive
  // transaction: any failure rolls the table back to its exact prior shape.
  const NEW_COL = 'passwordHash__nullable_v2'
  const nonNullBefore = await db.$queryRawUnsafe('SELECT COUNT(*) AS n FROM "User" WHERE "passwordHash" IS NOT NULL')
  await db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`ALTER TABLE "User" ADD COLUMN "${NEW_COL}" TEXT`)
    await tx.$executeRawUnsafe(`UPDATE "User" SET "${NEW_COL}" = "passwordHash"`)
    await tx.$executeRawUnsafe(`ALTER TABLE "User" DROP COLUMN "passwordHash"`)
    await tx.$executeRawUnsafe(`ALTER TABLE "User" RENAME COLUMN "${NEW_COL}" TO "passwordHash"`)
  }, { maxWait: 5000, timeout: 120000 })

  // Post-conditions (outside the transaction).
  const post = await db.$queryRawUnsafe('PRAGMA table_info("User")')
  const postPwh = post.find((c) => String(c.name) === 'passwordHash')
  if (!postPwh || Number(postPwh.notnull)) {
    throw new Error('User migration verification failed: passwordHash is still NOT NULL')
  }
  const nonNullAfter = await db.$queryRawUnsafe('SELECT COUNT(*) AS n FROM "User" WHERE "passwordHash" IS NOT NULL')
  if (Number(nonNullAfter?.[0]?.n) !== Number(nonNullBefore?.[0]?.n)) {
    throw new Error(`User migration verification failed: existing hashes changed (${nonNullBefore?.[0]?.n} → ${nonNullAfter?.[0]?.n})`)
  }
  const fk = await db.$queryRawUnsafe('PRAGMA foreign_key_check')
  if (fk && fk.length > 0) {
    throw new Error(`User migration left ${fk.length} foreign-key violation(s) — see foreign_key_check`)
  }
  log(`User.passwordHash is now NULL-allowed: all rows preserved (${nonNullAfter?.[0]?.n} existing hash(es) intact), FKs clean — no table rebuild needed`)
  return { rebuilt: true, rows: Number(nonNullAfter?.[0]?.n) }
}

/**
 * Ensure the outbox idempotency column + unique index exist (v2 contract).
 * Additive-only; existing rows are never modified beyond NULL-key backfill
 * which is owned by index.js — here we only guarantee the column/index.
 */
async function _ensurePendingMutationsIdempotencyColumn(db, log) {
  try {
    const cols = await tableColumns(db, '_pending_mutations')
    if (cols.length && !cols.includes('idempotency_key')) {
      await db.$executeRawUnsafe('ALTER TABLE "_pending_mutations" ADD COLUMN "idempotency_key" TEXT')
      log('Added _pending_mutations.idempotency_key column')
    }
    await db.$executeRawUnsafe(
      'CREATE UNIQUE INDEX IF NOT EXISTS "idx_pending_mutations_idem" ON "_pending_mutations"("idempotency_key")'
    )
  } catch (err) {
    log(`Warning: idempotency column/index check skipped: ${err?.message || err}`)
  }
}

/**
 * Task 22 convergence pass — runs on EVERY ensureSchema call (legacy-adopted
 * databases skip version-gated steps, so the User verification columns are
 * guarded here too). Additive + idempotent: only adds what is missing.
 */
async function _ensureUserVerificationColumns(db, log) {
  try {
    const cols = await tableColumns(db, 'User')
    if (cols.length && !cols.includes('emailVerified')) {
      await db.$executeRawUnsafe('ALTER TABLE "User" ADD COLUMN "emailVerified" BOOLEAN NOT NULL DEFAULT false')
      log('Added User.emailVerified column')
    }
    if (cols.length && !cols.includes('phoneVerified')) {
      await db.$executeRawUnsafe('ALTER TABLE "User" ADD COLUMN "phoneVerified" BOOLEAN NOT NULL DEFAULT false')
      log('Added User.phoneVerified column')
    }
  } catch (err) {
    log(`Warning: User verification columns check skipped: ${err?.message || err}`)
  }
}

/**
 * Task 37-d convergence pass — runs on EVERY ensureSchema call (mirrors the
 * Task 22 pass above): PRAGMA table_info checks + guarded ALTER TABLE ADD
 * COLUMN for the 2-tier staff authority booleans (AgencyStaff) and the
 * counter occupation timestamp (Counter.occupiedAt). Additive + idempotent:
 * only adds what is missing; existing rows keep their defaults (booleans
 * false — fail-closed — and occupiedAt NULL = unoccupied).
 */
async function _ensureStaffAuthorityColumns(db, log) {
  try {
    const staffCols = await tableColumns(db, 'AgencyStaff')
    if (staffCols.length) {
      const staffAdds = [
        ['canCreateBranches', 'BOOLEAN NOT NULL DEFAULT false'],
        ['canDeleteBranches', 'BOOLEAN NOT NULL DEFAULT false'],
        ['canPurchaseSubscription', 'BOOLEAN NOT NULL DEFAULT false'],
        ['canManageSubscription', 'BOOLEAN NOT NULL DEFAULT false'],
      ]
      for (const [col, def] of staffAdds) {
        if (staffCols.includes(col)) continue
        try {
          await db.$executeRawUnsafe(`ALTER TABLE "AgencyStaff" ADD COLUMN "${col}" ${def}`)
          log(`Added AgencyStaff.${col} column`)
        } catch (err) {
          if (!/duplicate column|already exists/i.test(err?.message || '')) throw err
        }
      }
    }
    const counterCols = await tableColumns(db, 'Counter')
    if (counterCols.length && !counterCols.includes('occupiedAt')) {
      try {
        await db.$executeRawUnsafe('ALTER TABLE "Counter" ADD COLUMN "occupiedAt" DATETIME')
        log('Added Counter.occupiedAt column')
      } catch (err) {
        if (!/duplicate column|already exists/i.test(err?.message || '')) throw err
      }
    }
  } catch (err) {
    log(`Warning: staff authority columns check skipped: ${err?.message || err}`)
  }
}

module.exports = {
  ensureSchema,
  LOCAL_SCHEMA_VERSION,
  SYNC_INFRA_TABLES,
  SYNC_INFRA_DDL,
  CORE_REQUIRED_TABLES,
  loadRegistryModels,
  splitSqlStatements,
  stripCommentLines,
  hardenCreate,
  parseDdlColumns,
  _rebuildUserPasswordHashNullable,
}
