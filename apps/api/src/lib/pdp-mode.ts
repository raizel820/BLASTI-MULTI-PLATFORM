import { db } from '@blasti/db'
import { getConfig, setConfig } from '../lib/config-manager'

// ─── Personal Data Protection Mode (وضع حماية البيانات ذات الطابع الشخصي) ────
//
// 0.7.00 — PLATFORM-WIDE privacy mode, toggled from the ADMIN console and
// enforced SERVER-SIDE (never merely UI-hidden — the single source of truth
// is the Config store read here, and every enforcement point calls these
// helpers on the server). When ACTIVE, Algerian Law 18-07/25-11 data-
// minimisation rules apply across ALL platforms:
//
//   · Customer accounts are created with ONLY username + password + wilaya +
//     commune (no real name, no email, no phone — and the real name must
//     never be usable as the username).
//   · Agency creation skips the natural-person OWNER account: the agency
//     account carries COMMERCIAL information only.
//   · Booking/ticket surfaces show the TICKET NUMBER only — no customer
//     names (server strips them from the responses).
//   · IP-address logging is suspended EVERYWHERE (audit logs, consent proofs,
//     log ingest, security events).
//
// On DISABLE every user re-consents to the normal-mode terms and completes
// the missing profile data (re-onboarding; see User.pdpConsentAt +
// platform.pdp.disableEpoch).

const ENABLED_KEY = 'platform.pdp.enabled'
const DISABLE_EPOCH_KEY = 'platform.pdp.disableEpoch'

/** Short in-process cache so hot paths (every queue read) don't hit Config. */
let cacheEnabled: boolean | null = null
let cacheEpochMs: number | null = null
let cacheAt = 0
const CACHE_TTL_MS = 5_000

function invalidate(): void {
  cacheEnabled = null
  cacheEpochMs = null
  cacheAt = 0
}

export async function isPdpModeEnabled(): Promise<boolean> {
  if (cacheEnabled !== null && Date.now() - cacheAt < CACHE_TTL_MS) return cacheEnabled
  try {
    cacheEnabled = (await getConfig(ENABLED_KEY)) === 'true'
  } catch {
    cacheEnabled = false
  }
  cacheAt = Date.now()
  return cacheEnabled
}

/**
 * The moment PDP mode was last DISABLED (epoch ms), used by the re-onboarding
 * gate: a user with pdpConsentAt older than this must re-consent.
 */
export async function getPdpDisableEpoch(): Promise<number> {
  if (cacheEpochMs !== null && Date.now() - cacheAt < CACHE_TTL_MS) return cacheEpochMs
  try {
    const raw = await getConfig(DISABLE_EPOCH_KEY)
    cacheEpochMs = raw ? Number(raw) || 0 : 0
  } catch {
    cacheEpochMs = 0
  }
  cacheAt = Date.now()
  return cacheEpochMs
}

/** Toggle the mode. Records the disable epoch for the re-onboarding gate. */
export async function setPdpMode(enabled: boolean, adminId: string): Promise<void> {
  await setConfig(ENABLED_KEY, enabled ? 'true' : 'false', {
    category: 'privacy',
    description: 'Personal Data Protection Mode (Law 18-07/25-11 data-minimisation mode) — server-enforced platform-wide',
    valueType: 'boolean',
  })
  if (!enabled) {
    await setConfig(DISABLE_EPOCH_KEY, String(Date.now()), {
      category: 'privacy',
      description: 'Epoch (ms) of the last PDP-mode disable — drives the user re-onboarding gate',
      valueType: 'number',
    })
  }
  invalidate()
  try {
    await db.auditLog.create({
      data: {
        userId: adminId,
        action: enabled ? 'PDP_MODE_ENABLED' : 'PDP_MODE_DISABLED',
        entityType: 'PLATFORM',
        entityId: 'pdp-mode',
        // NOTE: no IP here by design — the mode's own rule (and when turning
        // the mode ON the rule applies from this instant).
        details: JSON.stringify({ enabled, at: new Date().toISOString() }),
      },
    })
  } catch (error) {
    console.warn('[pdp-mode] audit write failed (non-blocking):', error instanceof Error ? error.message : error)
  }
}

/**
 * True when the user still owes the post-disable re-onboarding (normal-mode
 * terms consent + missing-info completion). Pending when the mode was EVER
 * disabled at an epoch later than the user's last consent (or the user was
 * created BEFORE the disable epoch and never consented).
 *
 * Accounts created AFTER `disableEpoch` in normal mode already accepted
 * normal-mode terms at signup and must NEVER be interrupted by re-onboarding.
 */
export async function isPdpReOnboardingPending(
  pdpConsentAt: Date | null,
  createdAt?: Date | null,
): Promise<boolean> {
  const epoch = await getPdpDisableEpoch()
  if (!epoch) return false
  if (createdAt && createdAt.getTime() >= epoch) return false
  if (!pdpConsentAt) return true
  return pdpConsentAt.getTime() < epoch
}

/**
 * Display name for a reservation owner under the current mode: while PDP is
 * ACTIVE the customer name NEVER leaves the server (ticket number only).
 * Pass the resolved display name for the normal mode; this helper returns
 * the redaction when active. Also redacts walk-in customer names.
 */
export async function pdpRedactCustomerName(displayName: string | null | undefined): Promise<string | null> {
  if (await isPdpModeEnabled()) return null
  return displayName ?? null
}

/**
 * 0.7.00 PDP — strip EVERY personal field from ticket/booking rows in one
 * call (the mode's rule: booking/ticket cards show the TICKET NUMBER only).
 * Handles both the flat mapper shape (customerName/customerPhone/
 * walkInCustomerName) and any embedded user object. Applies to agency-side
 * queues, history lists and activity feeds; returns the SAME array when the
 * mode is off (zero cost beyond one cached flag read).
 */
export async function pdpScrubTicketRows<T extends Record<string, unknown>>(rows: T[]): Promise<T[]> {
  if (!(await isPdpModeEnabled())) return rows
  return rows.map((row) => {
    const scrubbed: Record<string, unknown> = { ...row }
    for (const key of ['customerName', 'customerPhone', 'walkInCustomerName', 'customerAvatar', 'userName', 'userPhone']) {
      if (key in scrubbed) scrubbed[key] = null
    }
    if ('user' in scrubbed) scrubbed.user = null
    return scrubbed as T
  })
}
