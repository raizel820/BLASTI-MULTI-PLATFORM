/**
 * entitlement-store.js — SIGNED ENTITLEMENT STORE (0.6.166)
 *
 * Desktop-side half of the signed-offline-entitlement design (cloud signer:
 * apps/api/src/lib/entitlements.ts). Answers the audit question "how does the
 * desktop defend offline state against tampering?":
 *
 *   · `entitlement.json` (next to the local SQLite file, i.e.
 *     BLASTI_LOCAL_DB_DIR / userData/blasti-local) holds the cloud-signed
 *     snapshot: { alg, keyId, payload(base64url bytes), signature(base64) }.
 *   · Every load VERIFIES the Ed25519 signature with the EMBEDDED public key
 *     (entitlement-pubkey.js) + expiry + agency binding. No key on device can
 *     forge a snapshot.
 *   · saveEntitlement() verifies BEFORE writing — unverified data is never
 *     persisted, so a hand-crafted or truncated file can never promote itself
 *     to "valid".
 *   · A file that exists but FAILS verification is treated as an attack
 *     (locked-down): the gate falls back to the most restrictive dormant-FREE
 *     contract instead of trusting the local DB rows. A MISSING file (legacy
 *     installs / never-online first boot) keeps the old DB-row behavior.
 *
 * Behavioral mirror of verifySignedEntitlement() in the cloud lib — keep the
 * two in lockstep.
 */

'use strict'

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { PUBLIC_KEY_DER_B64, KEY_ID } = require('./entitlement-pubkey')

const ENTITLEMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000 // mirrors the cloud signer
const VERIFY_CLOCK_SKEW_MS = 5 * 60 * 1000 // tight on purpose: an expired snapshot failing closed is safe (the next online sync refetches it)

const FILE_NAME = 'entitlement.json'

let verifyKey = null
try {
  verifyKey = crypto.createPublicKey({
    key: Buffer.from(PUBLIC_KEY_DER_B64, 'base64'),
    format: 'der',
    type: 'spki',
  })
} catch {
  verifyKey = null // embedded-key build error — verify() below fails closed
}

/** Same dir resolution as lib/db.js (BLASTI_LOCAL_DB_DIR / ~/.blasti/local). */
function resolveEntitlementDir(explicitDir) {
  if (explicitDir) return explicitDir
  const home = process.env.HOME || process.env.USERPROFILE || '/tmp'
  return process.env.BLASTI_LOCAL_DB_DIR || path.join(home, '.blasti', 'local')
}

function entitlementFilePath(explicitDir) {
  return path.join(resolveEntitlementDir(explicitDir), FILE_NAME)
}

/** Most-restrictive dormant-FREE contract (attack response / no-plan default). */
function lockedDownPayload(agencyId) {
  const now = Date.now()
  return {
    v: 1,
    agencyId: agencyId || '',
    agencyCode: '',
    planId: null,
    planName: 'FREE',
    displayName: 'Free',
    status: 'INACTIVE',
    subscriptionExpiresAt: null,
    benefits: {
      maxBranches: 1,
      maxServices: 3,
      maxStaff: 2,
      maxActiveReservations: 30,
      maxCountersPerBranch: 1,
      maxActiveQueuesPerBranch: 2,
      monthlyTicketsCap: 100,
      analyticsLevel: 'NONE',
      analyticsEnabled: false,
      onlineReservation: true,
      walkInReservation: true,
      maxKiosks: 0,
      maxPrinters: 0,
      dormantOperations: true,
      aiPostersPerMonth: 10,
      posterImageUploads: false,
      kioskModeEnabled: false,
    },
    iat: now,
    exp: now + ENTITLEMENT_TTL_MS,
  }
}

/**
 * Verify a signed entitlement envelope. Returns the payload or null.
 * Checks: envelope shape → keyId binding (0.6.167: an envelope minted under
 * any OTHER key generation is rejected) → Ed25519 signature (embedded key) →
 * schema → expiry (+5min skew) → optional agency binding.
 */
function verifySignedEntitlement(signed, expectedAgencyId) {
  try {
    if (!verifyKey) return null
    if (!signed || typeof signed !== 'object') return null
    if (signed.alg !== 'ed25519') return null
    // 0.6.167 — keyId hygiene: an envelope that CARRIES a keyId minted under
    // any other signing-key generation is rejected outright (replay defense);
    // a keyId-less legacy envelope still passes the signature check below.
    if (signed.keyId !== undefined && signed.keyId !== KEY_ID) return null
    if (typeof signed.payload !== 'string' || typeof signed.signature !== 'string') return null

    const bytes = Buffer.from(signed.payload, 'base64url') // throws on junk
    const sig = Buffer.from(signed.signature, 'base64')
    const ok = crypto.verify(null, bytes, verifyKey, sig)
    if (!ok) return null

    const payload = JSON.parse(bytes.toString('utf8'))
    if (!payload || payload.v !== 1) return null
    if (typeof payload.agencyId !== 'string' || !payload.agencyId) return null
    if (!payload.benefits || typeof payload.benefits !== 'object') return null
    if (typeof payload.exp !== 'number' || payload.exp + VERIFY_CLOCK_SKEW_MS < Date.now()) return null
    if (expectedAgencyId && payload.agencyId !== expectedAgencyId) return null
    return payload
  } catch {
    return null
  }
}

/**
 * Load + verify the stored entitlement.
 * Returns { state: 'valid'|'invalid'|'missing', payload, filePath }.
 *  - 'valid'   → payload is the verified snapshot (use it as ground truth).
 *  - 'invalid' → file exists but failed verification = TAMPERING — treat the
 *                agency as locked-down (dormant FREE), never DB-fallback.
 *  - 'missing' → no file yet (legacy install / first boot offline) — caller
 *                keeps the historical DB-row behavior.
 */
function loadEntitlement(explicitDir, expectedAgencyId) {
  const filePath = entitlementFilePath(explicitDir)
  let raw = null
  try {
    raw = fs.readFileSync(filePath, 'utf8')
  } catch {
    return { state: 'missing', payload: null, filePath }
  }
  let parsed = null
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { state: 'invalid', payload: null, filePath }
  }
  const payload = verifySignedEntitlement(parsed, expectedAgencyId)
  if (!payload) return { state: 'invalid', payload: null, filePath }
  return { state: 'valid', payload, filePath }
}

/**
 * Fetch-fresh path: verify THEN atomically persist. Never writes unverified
 * data (a malicious sync response can't plant a forged snapshot).
 * Returns { saved: boolean, verified: boolean, payload }.
 */
function saveEntitlement(explicitDir, signed, expectedAgencyId) {
  const payload = verifySignedEntitlement(signed, expectedAgencyId)
  if (!payload) return { saved: false, verified: false, payload: null }
  try {
    const dir = resolveEntitlementDir(explicitDir)
    fs.mkdirSync(dir, { recursive: true })
    const filePath = path.join(dir, FILE_NAME)
    const tmp = filePath + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(signed, null, 2), 'utf8')
    fs.renameSync(tmp, filePath) // atomic on same volume
    return { saved: true, verified: true, payload }
  } catch {
    return { saved: false, verified: true, payload }
  }
}

/**
 * THE decision helper for the local gates.
 *   source 'entitlement' → payload is verified ground truth for this agency.
 *   source 'locked-down' → file existed but failed verification (tampered) —
 *                          enforce the dormant-FREE contract payload.
 *   source 'db-fallback' → no file (legacy/first-boot-offline) — caller uses
 *                          the synced DB rows exactly as pre-0.6.166.
 */
function resolveEffectiveEntitlement(explicitDir, agencyId) {
  const loaded = loadEntitlement(explicitDir, agencyId)
  if (loaded.state === 'valid') {
    return { source: 'entitlement', payload: loaded.payload, verified: true, filePath: loaded.filePath }
  }
  if (loaded.state === 'invalid') {
    return { source: 'locked-down', payload: lockedDownPayload(agencyId), verified: false, filePath: loaded.filePath }
  }
  return { source: 'db-fallback', payload: null, verified: false, filePath: loaded.filePath }
}

module.exports = {
  FILE_NAME,
  ENTITLEMENT_TTL_MS,
  verifySignedEntitlement,
  loadEntitlement,
  saveEntitlement,
  resolveEffectiveEntitlement,
  lockedDownPayload,
  resolveEntitlementDir,
}
