/**
 * plan-seal.js — PLAN-INTEGRITY SEAL (0.6.167)
 *
 * Desktop-side companion to the signed-offline-entitlement design
 * (lib/entitlement-store.js). Closes the residual DELETE-attack hole the
 * entitlement snapshot alone cannot cover:
 *
 *   An attacker deletes entitlement.json AND hand-edits the synced SQLite
 *   rows (SubscriptionPlan caps, Agency.subscriptionStatus='ACTIVE', …).
 *   entitlement.json is missing → the issuance gate's db-fallback branch
 *   would trust the edited rows → offline premium for free.
 *
 * Defense: every successful pull (and the initial snapshot) HMACs the
 * CURRENT plan/agency rows into a SystemSetting row (key
 * 'plan-integrity-seal'). The gate then verifies the seal BEFORE trusting
 * DB rows:
 *   · seal recompute mismatches the rows  → the rows were edited → locked
 *     down to the dormant-FREE contract.
 *   · seal says a signed entitlement WAS delivered before
 *     (entitlementSeen=true) but entitlement.json is now missing → the file
 *     was deleted → same locked-down response.
 *
 * Embedded secret (defense-in-depth) — same honest threat model as
 * entitlement-pubkey.js: it defeats casual SQLite row editing, not a
 * determined attacker who reverses the app bundle.
 *
 * Fail-open convention: a broken integrity layer must never brick business.
 * verifyPlanSeal returns 'missing' on internal error (legacy DB-row mode);
 * writePlanSeal throws nothing (logs + returns false).
 */

'use strict'

const crypto = require('crypto')

// Embedded seal secret (32 random bytes, base64) — same honest threat model
// as entitlement-pubkey.js: it defeats casual SQLite row editing, not a
// determined attacker who reverses the app bundle.
const SEAL_SECRET_B64 = 'WAeUaNG0q5juAZpDH7iwdE6qJmXKQbdu0E6i/RIilJ4='

const SEAL_KEY = 'plan-integrity-seal'

function _sealKeyBuffer() {
  try {
    return Buffer.from(SEAL_SECRET_B64, 'base64')
  } catch {
    return null
  }
}

function _hmac(canonical) {
  const key = _sealKeyBuffer()
  if (!key) return null
  return crypto.createHmac('sha256', key).update(canonical).digest('base64')
}

/**
 * Canonical serialization of everything the seal covers. BOTH write and
 * verify rebuild this string with the SAME fixed key order and the SAME
 * explicit column lists (never SELECT *), so any row edit — plan cap, flag,
 * status, expiry, binding — changes the bytes and breaks the HMAC.
 * `entitlementSeen` is passed in by the caller: writePlanSeal stamps the new
 * flag, verifyPlanSeal re-passes the STORED flag so ONLY row content is
 * compared (the flag's own integrity comes from being inside the HMAC'd
 * value). Prisma returns keys in select order; the row mappers below list
 * them in the identical fixed order regardless.
 */
async function _canonical(db, agencyId, entitlementSeen) {
  // The whole plan catalog (any cap/flag edit breaks the seal).
  const plans = await db.subscriptionPlan.findMany({
    select: {
      id: true,
      name: true,
      isActive: true,
      monthlyTicketsCap: true,
      maxBranches: true,
      maxCountersPerBranch: true,
      maxActiveQueuesPerBranch: true,
      maxActiveReservations: true,
      walkInReservation: true,
      dormantOperations: true,
      price: true,
    },
    orderBy: { name: 'asc' },
  })
  const agency = await db.agency.findUnique({
    where: { id: agencyId },
    select: {
      id: true,
      customCode: true,
      subscriptionStatus: true,
      subscriptionTier: true,
      subscriptionPlanId: true,
      subscriptionExpiresAt: true,
      maxActiveReservations: true,
    },
  })
  // Fixed-order row mappers — dates → ISO strings, booleans normalized, so
  // JSON.stringify is byte-stable across writes and verifications.
  const planRows = plans.map((p) => ({
    id: p.id,
    name: p.name,
    isActive: p.isActive === true,
    monthlyTicketsCap: p.monthlyTicketsCap,
    maxBranches: p.maxBranches,
    maxCountersPerBranch: p.maxCountersPerBranch,
    maxActiveQueuesPerBranch: p.maxActiveQueuesPerBranch,
    maxActiveReservations: p.maxActiveReservations,
    walkInReservation: p.walkInReservation === true,
    dormantOperations: p.dormantOperations === true,
    price: p.price,
  }))
  const agencyRow = agency
    ? {
        id: agency.id,
        customCode: agency.customCode,
        subscriptionStatus: agency.subscriptionStatus,
        subscriptionTier: agency.subscriptionTier,
        subscriptionPlanId: agency.subscriptionPlanId,
        subscriptionExpiresAt: agency.subscriptionExpiresAt
          ? new Date(agency.subscriptionExpiresAt).toISOString()
          : null,
        maxActiveReservations: agency.maxActiveReservations,
      }
    : null
  return JSON.stringify({
    v: 1,
    agencyId,
    entitlementSeen: entitlementSeen === true,
    plans: planRows,
    agency: agencyRow,
  })
}

/** Parsed stored seal row value, or null (no row / unreadable). */
async function readSeal(db) {
  try {
    if (!db) return null
    const row = await db.systemSetting.findUnique({ where: { key: SEAL_KEY } })
    if (!row || typeof row.value !== 'string') return null
    const parsed = JSON.parse(row.value)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * HMAC-and-upsert the seal over the CURRENT plan/agency rows. Upsert pattern
 * mirrors lib/connection-mode.js (findUnique → update/create). Never throws:
 * logs + returns false so callers can stay non-fatal. `opts.entitlementSeen`
 * is OR-MERGED with the stored flag (same agency): "this device HAS seen a
 * signed entitlement" is inherently monotonic — a pull whose entitlement
 * fetch failed must never un-see a previously delivered snapshot, or the
 * gate's DELETE-attack rule could be reset by one offline cycle.
 */
async function writePlanSeal(db, agencyId, opts) {
  try {
    if (!db || !agencyId) return false
    opts = opts || {}
    const existing = await readSeal(db)
    const entitlementSeen =
      opts.entitlementSeen === true ||
      (existing && existing.agencyId === agencyId && existing.entitlementSeen === true)
    const canonical = await _canonical(db, agencyId, entitlementSeen)
    const hmac = _hmac(canonical)
    if (!hmac) return false
    const value = JSON.stringify({ v: 1, agencyId, entitlementSeen, hmac, at: Date.now() })
    const row = await db.systemSetting.findUnique({ where: { key: SEAL_KEY } })
    if (row) {
      await db.systemSetting.update({
        where: { key: SEAL_KEY },
        data: { value, updatedAt: new Date() },
      })
    } else {
      await db.systemSetting.create({
        data: {
          key: SEAL_KEY,
          value,
          category: 'integrity',
          valueType: 'json',
          description: 'Plan-integrity seal (0.6.167): HMAC over the synced plan/agency rows; detects hand-edited SQLite rows offline.',
          encrypted: false,
        },
      })
    }
    return true
  } catch (err) {
    console.warn('[plan-seal] write failed (non-fatal):', err && err.message)
    return false
  }
}

/**
 * Verify the seal against the CURRENT rows. Returns:
 *   'ok'       → seal row exists for THIS agency, recompute matches.
 *   'tampered' → seal row exists for THIS agency but the recompute MISMATCHES
 *                (rows were hand-edited), or the stored HMAC is broken.
 *   'missing'  → no usable seal row (legacy device / first boot) — caller
 *                keeps the historical DB-row behavior. Also the fail-open
 *                answer for internal errors.
 *   'mismatch' → seal row belongs to a DIFFERENT agencyId — treat as no
 *                evidence (same legacy behavior).
 */
async function verifyPlanSeal(db, agencyId) {
  try {
    if (!db || !agencyId) return 'missing'
    const row = await readSeal(db)
    if (!row) return 'missing'
    // Ownership first: a seal from another agency is no evidence here.
    if (row.agencyId !== agencyId) return 'mismatch'
    if (typeof row.hmac !== 'string' || !row.hmac) return 'tampered'
    // Recompute over the CURRENT rows, passing the STORED entitlementSeen so
    // only row content is compared (the flag itself is HMAC-protected).
    const canonical = await _canonical(db, agencyId, row.entitlementSeen === true)
    const expected = _hmac(canonical)
    if (!expected) return 'tampered'
    const a = Buffer.from(row.hmac, 'base64')
    const b = Buffer.from(expected, 'base64')
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return 'tampered'
    return 'ok'
  } catch {
    return 'missing' // fail-open to legacy — never brick business
  }
}

module.exports = {
  SEAL_KEY,
  readSeal,
  writePlanSeal,
  verifyPlanSeal,
}
