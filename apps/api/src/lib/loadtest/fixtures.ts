// ─── loadtest/fixtures — isolated [LOADTEST] data + guaranteed cleanup ───────
//
// Every load test runs against a DEDICATED fixture island so real data is
// never polluted and cleanup is provable:
//
//   Agency  "[LOADTEST] Agency"  (customCode LOADTEST, maxActiveReservations
//                                 raised, FREE tier — operational for kiosk)
//   Owner   loadtest_owner / loadtest-owner-pass   (role OWNER)
//   Customer loadtest_cust / loadtest-cust-pass   (role CUSTOMER)
//   3 services LT-A/LT-B/LT-C (+ one QueueSettings row)
//
// Run data (walk-in reservations via POST /api/kiosk/join, notifications for
// the loadtest customer, SyncChange feed rows, DataUsageEvent attributions)
// all lives UNDER the fixtures or inside the run window — cleanupRunData()
// deletes exactly that set and VERIFIES the tables are clean again (the
// verification result is stored on the LoadTestRun row).
//
// Fixtures persist across runs (reused, not recreated); only run data is
// deleted. The admin can hard-remove everything via cleanupFixturesAll().

import { db } from '@blasti/db'
import { hashPassword } from '../password'
import { invalidateResponseCacheTag } from '../response-cache'

export const FIXTURE_CODE = 'LOADTEST'
export const FIXTURE_MARK = '[LOADTEST]'
export const FIXTURE_OWNER = 'loadtest_owner'
export const FIXTURE_OWNER_PASS = 'loadtest-owner-pass'
export const FIXTURE_CUST = 'loadtest_cust'
export const FIXTURE_CUST_PASS = 'loadtest-cust-pass'

export interface LoadTestFixtures {
  agencyId: string
  ownerId: string
  customerId: string
  services: Array<{ id: string; name: string }>
}

let cached: LoadTestFixtures | null = null

/**
 * Reuse-or-create the fixture island. Idempotent and race-tolerant (unique
 * constraints are re-read on conflict).
 */
export async function ensureFixtures(): Promise<LoadTestFixtures> {
  if (cached) {
    const still = await db.agency.findUnique({ where: { customCode: FIXTURE_CODE }, select: { id: true } })
    if (still) return cached
    cached = null
  }

  // Owner + customer users
  const ownerPass = await hashPassword(FIXTURE_OWNER_PASS)
  const custPass = await hashPassword(FIXTURE_CUST_PASS)
  const owner = await db.user.upsert({
    where: { username: FIXTURE_OWNER },
    create: {
      username: FIXTURE_OWNER,
      fullName: `${FIXTURE_MARK} Owner`,
      email: 'loadtest-owner@blasti.invalid',
      passwordHash: ownerPass,
      role: 'OWNER',
      emailVerified: true,
    },
    update: { passwordHash: ownerPass, isActive: true },
    select: { id: true },
  })
  const customer = await db.user.upsert({
    where: { username: FIXTURE_CUST },
    create: {
      username: FIXTURE_CUST,
      fullName: `${FIXTURE_MARK} Customer`,
      email: 'loadtest-cust@blasti.invalid',
      passwordHash: custPass,
      role: 'CUSTOMER',
      emailVerified: true,
    },
    update: { passwordHash: custPass, isActive: true },
    select: { id: true },
  })

  // Agency
  let agency = await db.agency.findUnique({ where: { customCode: FIXTURE_CODE }, select: { id: true } })
  if (!agency) {
    agency = await db.agency.create({
      data: {
        name: `${FIXTURE_MARK} Agency`,
        customCode: FIXTURE_CODE,
        category: 'general',
        city: 'M\u2019Sila',
        wilaya: '28',
        isQueueOpen: true,
        isActive: true,
        maxActiveReservations: 50000,
        ownerId: owner.id,
      },
      select: { id: true },
    })
  } else {
    // Re-homed owner (a fixture owner was deleted previously) — repoint.
    await db.agency.update({ where: { customCode: FIXTURE_CODE }, data: { ownerId: owner.id, isActive: true, isQueueOpen: true } }).catch(() => undefined)
  }
  const agencyId = agency.id

  // Link the island to an ACTIVE PREMIUM plan: the kiosk join path runs the
  // dormant/plan-benefits gates, and a FREE-tier monthlyTicketsCap would
  // 400-cap the write traffic the test exists to measure.
  try {
    const premium = await db.subscriptionPlan.findFirst({ where: { name: 'PREMIUM' }, select: { id: true } })
    if (premium) {
      await db.agency.update({
        where: { id: agencyId },
        data: {
          subscriptionPlanId: premium.id,
          subscriptionTier: 'PREMIUM',
          subscriptionStatus: 'ACTIVE',
          subscriptionStartsAt: new Date(),
          subscriptionExpiresAt: new Date(Date.now() + 365 * 24 * 60 * 60 * 1000),
        },
      })
    }
  } catch {
    // plan catalog missing → the FREE fallback applies; joins may cap on
    // monthlyTickets — acceptable degradation, never a crash.
  }

  // Services (LT-A/B/C)
  const serviceDefs = [
    { key: 'LT-A', name: `${FIXTURE_MARK} Service A`, prefix: 'LA' },
    { key: 'LT-B', name: `${FIXTURE_MARK} Service B`, prefix: 'LB' },
    { key: 'LT-C', name: `${FIXTURE_MARK} Service C`, prefix: 'LC' },
  ]
  const services: Array<{ id: string; name: string }> = []
  for (const def of serviceDefs) {
    const existing = await db.service.findUnique({ where: { agencyId_name: { agencyId, name: def.name } }, select: { id: true, name: true } })
    if (existing) {
      services.push(existing)
      continue
    }
    const created = await db.service.create({
      data: { agencyId, name: def.name, prefix: def.prefix, isActive: true },
      select: { id: true, name: true },
    }).catch(async () => db.service.findUnique({ where: { agencyId_name: { agencyId, name: def.name } }, select: { id: true, name: true } }))
    if (created) services.push(created)
  }
  if (services.length === 0) throw new Error('loadtest fixture services missing')

  // QueueSettings
  await db.queueSettings.upsert({
    where: { agencyId },
    create: { agencyId, isPaused: false },
    update: { isPaused: false },
    select: { id: true },
  })

  cached = { agencyId, ownerId: owner.id, customerId: customer.id, services }
  return cached
}

export interface CleanupResult {
  deleted: Record<string, number>
  remaining: Record<string, number>
  ok: boolean
  notes: string[]
}

/**
 * Delete EVERYTHING a run created (and reset counters), then verify the
 * fixture island holds no run data. Called automatically when a run ends.
 */
export async function cleanupRunData(runWindowStart: Date): Promise<CleanupResult> {
  const notes: string[] = []
  const deleted: Record<string, number> = {}

  const agency = await db.agency.findUnique({ where: { customCode: FIXTURE_CODE }, select: { id: true } })
  if (!agency) {
    return { deleted, remaining: {}, ok: true, notes: ['no fixture island — nothing to clean'] }
  }
  const agencyId = agency.id

  // 1. Reservations (walk-in tickets) + their SyncChange feed rows
  const res = await db.reservation.deleteMany({ where: { agencyId } })
  deleted.reservations = res.count
  const sync = await db.syncChange.deleteMany({ where: { agencyId } })
  deleted.syncChanges = sync.count

  // 2. Counter/queue bookkeeping reset
  await db.queueSettings.updateMany({ where: { agencyId }, data: { lastIssuedNumber: 0, currentServingNumber: 0 } })

  // 3. Notifications created for the fixture customer during runs
  const cust = await db.user.findUnique({ where: { username: FIXTURE_CUST }, select: { id: true } })
  if (cust) {
    const notif = await db.notification.deleteMany({ where: { userId: cust.id, createdAt: { gte: runWindowStart } } })
    deleted.notifications = notif.count
    // 4. Data-usage ledger rows attributable to the fixtures (run window)
    const usage = await db.dataUsageEvent.deleteMany({
      where: {
        OR: [
          { userId: cust.id, createdAt: { gte: runWindowStart } },
          { agencyId, createdAt: { gte: runWindowStart } },
        ],
      },
    })
    deleted.dataUsageEvents = usage.count
  }

  invalidateResponseCacheTag('stats', 'agencies')

  // ── Verification: nothing run-scoped may remain ──
  // Post-run stragglers exist: async side effects (sync feed compaction,
  // delayed jobs, emit-triggered writes) can land a row AFTER the deleteMany
  // above. Sweep-and-verify in short rounds so the verdict is honest.
  let remainingReservations = 0
  let remainingSync = 0
  let remainingNotif = 0
  for (let round = 0; round < 4; round++) {
    remainingReservations = await db.reservation.count({ where: { agencyId } })
    remainingSync = await db.syncChange.count({ where: { agencyId } })
    remainingNotif = cust
      ? await db.notification.count({ where: { userId: cust.id, createdAt: { gte: runWindowStart } } })
      : 0
    if (remainingReservations === 0 && remainingSync === 0 && remainingNotif === 0) break
    // Sweep again then give async writers a moment to settle.
    await db.reservation.deleteMany({ where: { agencyId } })
    await db.syncChange.deleteMany({ where: { agencyId } })
    if (cust) await db.notification.deleteMany({ where: { userId: cust.id, createdAt: { gte: runWindowStart } } })
    await new Promise((resolve) => setTimeout(resolve, 1500))
  }
  const remaining = { reservations: remainingReservations, syncChanges: remainingSync, notifications: remainingNotif }
  const ok = remainingReservations === 0 && remainingSync === 0 && remainingNotif === 0
  if (!ok) notes.push('verification found leftovers — see remaining counts')

  return { deleted, remaining, ok, notes }
}

/** Hard-remove the whole fixture island (admin button). */
export async function cleanupFixturesAll(): Promise<CleanupResult> {
  const runData = await cleanupRunData(new Date(0))
  const deleted: Record<string, number> = { ...runData.deleted }
  const notes = [...runData.notes]
  const agency = await db.agency.findUnique({ where: { customCode: FIXTURE_CODE }, select: { id: true } })
  if (agency) {
    const a = await db.agency.delete({ where: { id: agency.id } }).then(() => 1).catch(() => 0)
    deleted.agency = a
    if (!a) notes.push('agency delete failed (external references?)')
  }
  const o = await db.user.deleteMany({ where: { username: FIXTURE_OWNER } })
  const c = await db.user.deleteMany({ where: { username: FIXTURE_CUST } })
  deleted.ownerUser = o.count
  deleted.customerUser = c.count
  cached = null
  const ok = (deleted.agency ?? 0) >= 1 && o.count + c.count >= 1
  return { deleted, remaining: {}, ok, notes }
}

export function getFixtureSummary(): Promise<{ exists: boolean; reservations: number }> {
  return (async () => {
    const agency = await db.agency.findUnique({ where: { customCode: FIXTURE_CODE }, select: { id: true } })
    if (!agency) return { exists: false, reservations: 0 }
    const reservations = await db.reservation.count({ where: { agencyId: agency.id } })
    return { exists: true, reservations }
  })()
}
