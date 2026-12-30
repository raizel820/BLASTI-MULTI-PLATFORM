/**
 * entitlements.ts — SIGNED OFFLINE ENTITLEMENTS (0.6.166)
 *
 * The desktop app runs the queue from a LOCAL SQLite mirror while offline.
 * Historically that mirror trusted plain synced rows: anyone with file-system
 * access could edit `Agency.subscriptionStatus` or a `SubscriptionPlan` cap in
 * the DB file and unlock paid limits forever. This module closes that gap:
 *
 *   · The CLOUD signs a compact JSON snapshot of the agency's CURRENT
 *     plan benefits (status, expiry, every enforced cap/flag) with an
 *     Ed25519 private key that never leaves the server.
 *   · The DESKTOP ships only the matching PUBLIC key. It verifies the
 *     signature before trusting the snapshot and stores it as
 *     `entitlement.json` (verified before write — unverified data is never
 *     persisted). The local-api issuance gate prefers the verified
 *     entitlement over the local DB rows.
 *   · Snapshots expire (30-day offline grace). Admin edits to a plan flow
 *     through the normal sync → the next successful sync re-fetches a fresh
 *     signed snapshot, so offline enforcement follows the CURRENT catalog.
 *
 * Threat model (honest scope): the desktop runs on the customer's machine.
 * A determined attacker who rebuilds the app or extracts the embedded public
 * key cannot FORGE entitlements (no private key on device), but software
 * tampering below the app layer (patching the binary) is out of scope — the
 * signed snapshot raises tampering from "edit a SQLite row" to "reverse the
 * app". Cloud-side enforcement remains the authoritative gate whenever online.
 *
 * Key management: the signing key is `ENTITLEMENT_SIGNING_KEY_DER` env
 * (PKCS8 DER, base64) when set; otherwise the built-in default key below.
 * Rotating the key requires shipping a matching desktop update (public key is
 * compiled into apps/desktop/local-api/lib/entitlement-pubkey.js).
 */

import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'crypto'
import { db } from '@blasti/db'

// ─── Keys ───────────────────────────────────────────────────────────────────

/** Built-in Ed25519 private key (PKCS8 DER, base64). Env override wins. */
const DEFAULT_SIGNING_KEY_DER_B64 =
  'MC4CAQAwBQYDK2VwBCIEIIVSWOfVbfRd4U9wpYv7N+/NW/gz9Ytp0j6j4mS0wW9D'

/** Matching public key (SPKI DER, base64) — embedded verbatim in the desktop. */
export const ENTITLEMENT_PUBLIC_KEY_DER_B64 =
  'MCowBQYDK2VwAyEA9s0/33ROWKSD0JIwq6pKgKCOAUzeowZfiuXS7aKX4ys='

/** Key id lets future rotations coexist (desktop tries each known key). */
export const ENTITLEMENT_KEY_ID = 'ed25519-2026-12-a'

let cachedPrivateKey: ReturnType<typeof createPrivateKey> | null = null

function getSigningKey() {
  if (cachedPrivateKey) return cachedPrivateKey
  const derB64 = process.env.ENTITLEMENT_SIGNING_KEY_DER || DEFAULT_SIGNING_KEY_DER_B64
  cachedPrivateKey = createPrivateKey({ key: Buffer.from(derB64, 'base64'), format: 'der', type: 'pkcs8' })
  return cachedPrivateKey
}

function getVerifyKey() {
  return createPublicKey({ key: Buffer.from(ENTITLEMENT_PUBLIC_KEY_DER_B64, 'base64'), format: 'der', type: 'spki' })
}

// ─── Payload ────────────────────────────────────────────────────────────────

export const ENTITLEMENT_TTL_MS = 30 * 24 * 60 * 60 * 1000 // 30-day offline grace

/** Every cap/flag the desktop offline gate enforces (mirror the catalog). */
export interface EntitlementBenefits {
  maxBranches: number
  maxServices: number
  maxStaff: number
  maxActiveReservations: number
  maxCountersPerBranch: number
  maxActiveQueuesPerBranch: number
  monthlyTicketsCap: number
  analyticsLevel: string
  analyticsEnabled: boolean
  onlineReservation: boolean
  walkInReservation: boolean
  maxKiosks: number
  maxPrinters: number
  dormantOperations: boolean
  aiPostersPerMonth: number
  posterImageUploads: boolean
  kioskModeEnabled: boolean
  // 0.7.17 — internal agency chat flag (offline gate on the desktop)
  agencyChat: boolean
}

export interface EntitlementPayload {
  v: 1
  agencyId: string
  agencyCode: string
  planId: string | null
  planName: string
  displayName: string
  status: string
  subscriptionExpiresAt: string | null
  benefits: EntitlementBenefits
  iat: number
  /** Snapshot expiry (iat + 30d) — an expired snapshot is untrusted. */
  exp: number
}

export interface SignedEntitlement {
  alg: 'ed25519'
  keyId: string
  /** Base64url of the EXACT signed JSON bytes (no re-canonicalization). */
  payload: string
  /** Base64 Ed25519 signature over the payload bytes. */
  signature: string
  exp: number
}

const BENEFITS_SELECT = {
  maxBranches: true,
  maxServices: true,
  maxStaff: true,
  maxActiveReservations: true,
  maxCountersPerBranch: true,
  maxActiveQueuesPerBranch: true,
  monthlyTicketsCap: true,
  analyticsLevel: true,
  analyticsEnabled: true,
  onlineReservation: true,
  walkInReservation: true,
  maxKiosks: true,
  maxPrinters: true,
  dormantOperations: true,
  aiPostersPerMonth: true,
  posterImageUploads: true,
  kioskModeEnabled: true,
  agencyChat: true,
} satisfies Record<string, boolean>

type BenefitsRow = { [K in keyof typeof BENEFITS_SELECT]: unknown }

function benefitsFromPlan(plan: BenefitsRow | null): EntitlementBenefits {
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
  const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback)
  const str = (v: unknown, fallback: string) => (typeof v === 'string' && v ? v : fallback)
  // Strict fail-closed FREE defaults when NO plan row resolves (NEVER -1/unlimited!).
  return {
    maxBranches: num(plan?.maxBranches, 1),
    maxServices: num(plan?.maxServices, 3),
    maxStaff: num(plan?.maxStaff, 1),
    maxActiveReservations: num(plan?.maxActiveReservations, 50),
    maxCountersPerBranch: num(plan?.maxCountersPerBranch, 1),
    maxActiveQueuesPerBranch: num(plan?.maxActiveQueuesPerBranch, 1),
    monthlyTicketsCap: num(plan?.monthlyTicketsCap, 200),
    analyticsLevel: str(plan?.analyticsLevel, 'NONE'),
    analyticsEnabled: bool(plan?.analyticsEnabled, false),
    onlineReservation: bool(plan?.onlineReservation, true),
    walkInReservation: bool(plan?.walkInReservation, true),
    maxKiosks: num(plan?.maxKiosks, 0),
    maxPrinters: num(plan?.maxPrinters, 0),
    dormantOperations: bool(plan?.dormantOperations, false),
    aiPostersPerMonth: num(plan?.aiPostersPerMonth, 0),
    posterImageUploads: bool(plan?.posterImageUploads, false),
    kioskModeEnabled: bool(plan?.kioskModeEnabled, false),
    agencyChat: bool(plan?.agencyChat, false),
  }
}

/** Safe default when NO plan row resolves (fail-closed to dormant FREE). */
export function dormantFreeBenefits(): EntitlementBenefits {
  return benefitsFromPlan(null)
}

// ─── Sign / verify ──────────────────────────────────────────────────────────

/**
 * Build + sign the CURRENT entitlement snapshot for an agency. The catalog
 * is read fresh on every call (resolveAgencyPlan semantics: linked plan →
 * FREE catalog fallback → null fail-closed to dormant FREE benefits — for a
 * SIGNED artifact we prefer fail-closed over fail-open).
 */
export async function signEntitlementForAgency(agencyId: string): Promise<SignedEntitlement | null> {
  if (!agencyId) return null

  const agency = await db.agency.findUnique({
    where: { id: agencyId },
    select: { id: true, customCode: true, subscriptionStatus: true, subscriptionExpiresAt: true, subscriptionPlanId: true, subscriptionTier: true },
  })
  if (!agency) return null

  let plan: BenefitsRow | null = null
  let planName = agency.subscriptionTier || 'FREE'
  let effectiveStatus = agency.subscriptionStatus
  // Fail-closed expiry check: if ACTIVE/TRIAL has already passed expiry before
  // the cron sweeper flipped it, NEVER sign a 30-day offline paid snapshot.
  const isExpired =
    Boolean(agency.subscriptionExpiresAt) &&
    agency.subscriptionExpiresAt!.getTime() <= Date.now() &&
    ['ACTIVE', 'TRIAL'].includes(String(agency.subscriptionStatus || '').toUpperCase())
  if (isExpired) {
    effectiveStatus = 'FREE'
    planName = 'FREE'
  } else if (agency.subscriptionPlanId) {
    plan = await db.subscriptionPlan.findUnique({ where: { id: agency.subscriptionPlanId }, select: BENEFITS_SELECT })
    if (plan) {
      const named = await db.subscriptionPlan.findUnique({ where: { id: agency.subscriptionPlanId }, select: { name: true, displayName: true } })
      if (named) {
        planName = named.name
      }
    }
  }
  if (!plan) {
    plan = await db.subscriptionPlan.findFirst({ where: { name: 'FREE' }, select: BENEFITS_SELECT })
  }

  const now = Date.now()
  const payload: EntitlementPayload = {
    v: 1,
    agencyId: agency.id,
    agencyCode: agency.customCode || '',
    planId: isExpired ? null : (agency.subscriptionPlanId ?? null),
    planName,
    displayName: planName === 'FREE' ? 'Free' : planName,
    status: String(effectiveStatus || 'INACTIVE').toUpperCase(),
    subscriptionExpiresAt: isExpired ? null : (agency.subscriptionExpiresAt ? agency.subscriptionExpiresAt.toISOString() : null),
    benefits: benefitsFromPlan(plan),
    iat: now,
    exp: now + ENTITLEMENT_TTL_MS,
  }

  const bytes = Buffer.from(JSON.stringify(payload), 'utf8')
  const signature = cryptoSign(null, bytes, getSigningKey())

  return {
    alg: 'ed25519',
    keyId: ENTITLEMENT_KEY_ID,
    payload: bytes.toString('base64url'),
    signature: signature.toString('base64'),
    exp: payload.exp,
  }
}

/** 5-minute clock-skew tolerance for desktop clocks. */
const CLOCK_SKEW_MS = 5 * 60 * 1000

/**
 * Verify a signed entitlement with the EMBEDDED public key. Returns the
 * payload or null (bad signature, wrong key, expired, or agency mismatch).
 * Desktop-side mirror lives in local-api/lib/entitlement-store.js — keep the
 * two in behavioral lockstep.
 */
export function verifySignedEntitlement(
  signed: SignedEntitlement | null | undefined,
  expectedAgencyId?: string,
): EntitlementPayload | null {
  try {
    if (!signed || signed.alg !== 'ed25519' || typeof signed.payload !== 'string' || typeof signed.signature !== 'string') {
      return null
    }
    const bytes = Buffer.from(signed.payload, 'base64url')
    const ok = cryptoVerify(null, bytes, getVerifyKey(), Buffer.from(signed.signature, 'base64'))
    if (!ok) return null
    const payload = JSON.parse(bytes.toString('utf8')) as EntitlementPayload
    if (!payload || payload.v !== 1 || typeof payload.agencyId !== 'string') return null
    if (typeof payload.exp !== 'number' || payload.exp + CLOCK_SKEW_MS < Date.now()) return null
    if (expectedAgencyId && payload.agencyId !== expectedAgencyId) return null
    return payload
  } catch {
    return null
  }
}
