import { Hono } from 'hono'
import { z } from 'zod'
import { db } from '@blasti/db'
import { requireAdmin, authErrorResponse, requireAuth } from '../lib/auth'
import { validateBody, pdpCompleteProfileSchema, pdpCompleteProfileConfirmSchema } from '../lib/validations'
import {
  isPdpModeEnabled,
  getPdpDisableEpoch,
  setPdpMode,
  isPdpReOnboardingPending,
} from '../lib/pdp-mode'
import { recordUserConsents } from '../lib/legal-server'
import { emailCollidesNormalized } from '../lib/fraud-guard'
import {
  getVerificationMode,
  issueVerification,
  verifyAndApplyContactCode,
  maskTarget,
  type VerificationMode,
} from '../lib/verification-service'

// ─── Personal Data Protection Mode — control + re-onboarding routes ─────────
//
//   GET  /api/pdp-mode                        PUBLIC — clients read the mode
//                                             (registration forms, ticket
//                                             cards, re-onboarding dialogs).
//   GET  /api/pdp-mode/re-onboarding          AUTH — the CURRENT user's
//                                             re-onboarding state: whether
//                                             the normal-mode consent is owed
//                                             and WHICH profile fields are
//                                             still missing (computed
//                                             SERVER-SIDE per account type
//                                             and the verification settings).
//   POST /api/pdp-mode/consent                AUTH — records the user's
//                                             normal-mode re-onboarding
//                                             consent (Law 18-07 proof).
//   POST /api/pdp-mode/complete-profile       AUTH — consent-gated: saves the
//                                             real full name immediately and
//                                             stages the contact channels
//                                             (uniqueness-checked) with OTPs
//                                             issued per the verification
//                                             settings.
//   POST /api/pdp-mode/complete-profile/confirm AUTH — confirms one staged
//                                             contact channel; the value
//                                             saved is the one the code was
//                                             issued for (never client-
//                                             supplied).
//   GET  /api/pdp-mode/admin                  ADMIN — toggle state + epoch.
//   POST /api/pdp-mode/admin                  ADMIN — toggle; sets the re-
//                                             onboarding epoch when DISABLED.
//
// 0.7.13 — SUPER_ADMIN (the app owner) is EXEMPT from the whole re-
// onboarding flow: /re-onboarding reports exempt=true, /consent is a no-op,
// /complete-profile is refused 403. The admin never sees consent notices and
// is never asked to add data.

const app = new Hono()

// ─── Shared helpers ─────────────────────────────────────────────────────────

const USER_PROJECTION = {
  id: true,
  username: true,
  fullName: true,
  role: true,
  language: true,
  avatarUrl: true,
  email: true,
  phoneNumber: true,
  emailVerified: true,
  phoneVerified: true,
  wilaya: true,
  commune: true,
} as const

type ReOnboardingRow = {
  id: string
  role: string
  username: string
  fullName: string
  email: string | null
  phoneNumber: string | null
  pdpConsentAt: Date | null
  createdAt?: Date | null
}

/**
 * Which profile fields the given account still owes after the PDP mode was
 * disabled — computed SERVER-SIDE from the account type and the platform
 * verification settings (the same contract normal-mode registration
 * enforces: real full name + email + phone for both CUSTOMER and
 * AGENCY_OWNER; the OTP confirmation follows verification.mode[.role]).
 *
 * "Anonymous" accounts (created under the mode: NO email AND NO phone, real
 * name never collected — fullName still holds the owner-chosen username)
 * owe the full set. Accounts missing only one channel owe that channel.
 */
async function computeReOnboardingState(row: ReOnboardingRow): Promise<{
  anonymous: boolean
  pending: boolean
  missingFields: string[]
  verificationMode: VerificationMode
  requireVerify: { email: boolean; phone: boolean }
}> {
  const pending = await isPdpReOnboardingPending(row.pdpConsentAt, row.createdAt)
  const mode = await getVerificationMode(row.role)
  const anonymous = !row.email && !row.phoneNumber

  const missingFields: string[] = []
  if (anonymous) missingFields.push('fullName')
  // Normal-mode registration REQUIRES email + phone for every account type
  // (registerSchema), so a null channel is missing data regardless of the
  // verification mode — the mode only decides the OTP confirmation.
  if (!row.email) missingFields.push('email')
  if (!row.phoneNumber) missingFields.push('phoneNumber')

  const requireVerify = {
    email: mode === 'email' || mode === 'both',
    phone: mode === 'phone' || mode === 'both',
  }

  return { anonymous, pending, missingFields, verificationMode: mode, requireVerify }
}

// ─── Public status ──────────────────────────────────────────────────────────
app.get('/', async (c) => {
  try {
    const enabled = await isPdpModeEnabled()
    const disableEpoch = await getPdpDisableEpoch()
    return c.json({
      success: true,
      enabled,
      disableEpoch: disableEpoch || null,
    })
  } catch (error) {
    console.error('[pdp-mode GET]', error)
    return c.json({ success: false, error: 'Operation failed' }, 500)
  }
})

// ─── Re-onboarding state (auth) ─────────────────────────────────────────────
app.get('/re-onboarding', async (c) => {
  try {
    const user = await requireAuth(c)
    const row = await db.user.findUnique({
      where: { id: user.id },
      select: { ...USER_PROJECTION, pdpConsentAt: true, createdAt: true },
    })
    if (!row) return c.json({ success: false, error: 'User not found' }, 404)

    // 0.7.13 — the app owner (SUPER_ADMIN) is exempt from every re-onboarding
    // surface: no consent notice, no data-adding prompt, ever.
    if (row.role === 'SUPER_ADMIN') {
      return c.json({
        success: true,
        exempt: true,
        engaged: false,
        pending: false,
        anonymous: false,
        missingFields: [],
        requireVerify: { email: false, phone: false },
      })
    }

    const enabled = await isPdpModeEnabled()
    const disableEpoch = await getPdpDisableEpoch()
    // The flow ENGAGES only while the mode is actually OFF with a disable
    // epoch on record. Re-enabling the mode pauses every prompt (personal
    // data must not be collected while the mode runs); the pending state
    // survives and resumes on the next disable.
    const engaged = !enabled && Boolean(disableEpoch)
    const state = await computeReOnboardingState(row)
    return c.json({
      success: true,
      exempt: false,
      engaged,
      pending: engaged ? state.pending : false,
      disableEpoch: disableEpoch || null,
      anonymous: state.anonymous,
      missingFields: engaged ? state.missingFields : [],
      verificationMode: state.verificationMode,
      requireVerify: state.requireVerify,
      user: row,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Re-onboarding consent (auth) ───────────────────────────────────────────
app.post('/consent', async (c) => {
  try {
    const user = await requireAuth(c)
    const row = await db.user.findUnique({
      where: { id: user.id },
      select: { id: true, role: true, pdpConsentAt: true, createdAt: true },
    })
    if (!row) return c.json({ success: false, error: 'User not found' }, 404)

    // 0.7.13 — the app owner never consents: report exempt WITHOUT touching
    // the record (no proof rows, no pdpConsentAt write).
    if (row.role === 'SUPER_ADMIN') {
      return c.json({ success: true, alreadyConsented: true, exempt: true, pending: false })
    }

    const pending = await isPdpReOnboardingPending(row.pdpConsentAt, row.createdAt)
    if (!pending) {
      return c.json({ success: true, alreadyConsented: true, pending: false })
    }

    const now = new Date()
    await db.user.update({ where: { id: row.id }, data: { pdpConsentAt: now } })
    // Durable proof-of-consent rows (normal-mode docs at their CURRENT versions).
    await recordUserConsents(row.id, row.role, { context: 'registration' })

    // Still incomplete profile? The client opens the missing-info form next.
    return c.json({ success: true, pending: false, consentedAt: now.toISOString() })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Complete-profile (auth) — consent-gated, per-settings verification ─────
app.post('/complete-profile', async (c) => {
  try {
    const user = await requireAuth(c)
    const row = await db.user.findUnique({
      where: { id: user.id },
      select: { id: true, role: true, username: true, fullName: true, email: true, phoneNumber: true, language: true, pdpConsentAt: true, createdAt: true },
    })
    if (!row) return c.json({ success: false, error: 'User not found' }, 404)

    // 0.7.13 — the app owner is exempt: their profile is managed from the
    // admin surfaces, never via a data-adding prompt.
    if (row.role === 'SUPER_ADMIN') {
      return c.json({ success: false, error: 'The platform admin account is exempt from this flow', code: 'ADMIN_EXEMPT' }, 403)
    }

    // The mode must be OFF: while it runs, personal data may not be added.
    if (await isPdpModeEnabled()) {
      return c.json({ success: false, error: 'The Personal Data Protection Mode is active', code: 'PDP_MODE_ACTIVE' }, 409)
    }

    // Consent FIRST (the client posts /consent before this endpoint).
    if (await isPdpReOnboardingPending(row.pdpConsentAt, row.createdAt)) {
      return c.json({ success: false, error: 'Consent to the normal-mode terms is required first', code: 'CONSENT_REQUIRED' }, 409)
    }

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ success: false, error: 'Invalid JSON body' }, 400)
    }
    const validation = validateBody(pdpCompleteProfileSchema, body)
    if (validation.error) {
      return c.json(
        { success: validation.error.success, error: validation.error.error, details: validation.error.details },
        validation.error.status,
      )
    }
    const data = validation.data

    const mode = await getVerificationMode(row.role)
    const emailMandated = mode === 'email' || mode === 'both'
    const phoneMandated = mode === 'phone' || mode === 'both'

    // ── PHASE 1 — ALL uniqueness checks run BEFORE any write or OTP dispatch:
    // a validation failure (e.g. a phone already registered) must never leave
    // a half-staged request behind (name written, email code issued, …).
    let emailToStage: string | null = null   // OTP-mandated channel
    let emailToSave: string | null = null    // trust-on-entry channel
    let phoneToStage: string | null = null
    let phoneToSave: string | null = null

    if (data.email !== undefined && data.email !== row.email) {
      const email = data.email
      const dup = await db.user.findUnique({ where: { email }, select: { id: true } })
      if (dup && dup.id !== row.id) {
        return c.json({ success: false, error: 'Email already registered', code: 'EMAIL_TAKEN' }, 409)
      }
      const pendingDup = await db.pendingRegistration.findFirst({ where: { email }, select: { id: true } })
      if (pendingDup) {
        return c.json({ success: false, error: 'Email already registered', code: 'EMAIL_TAKEN' }, 409)
      }
      const normalizedCollision = await emailCollidesNormalized(email, { excludeUserId: row.id })
      if (normalizedCollision.collides) {
        return c.json({ success: false, error: 'Email already registered', code: 'EMAIL_TAKEN' }, 409)
      }
      if (emailMandated) emailToStage = email
      else emailToSave = email
    }

    if (data.phoneNumber !== undefined && data.phoneNumber !== row.phoneNumber) {
      const phone = data.phoneNumber
      const dup = await db.user.findUnique({ where: { phoneNumber: phone }, select: { id: true } })
      if (dup && dup.id !== row.id) {
        return c.json({ success: false, error: 'Phone number already registered', code: 'PHONE_TAKEN' }, 409)
      }
      const pendingDup = await db.pendingRegistration.findFirst({ where: { phoneNumber: phone }, select: { id: true } })
      if (pendingDup) {
        return c.json({ success: false, error: 'Phone number already registered', code: 'PHONE_TAKEN' }, 409)
      }
      if (phoneMandated) phoneToStage = phone
      else phoneToSave = phone
    }

    // ── PHASE 2 — writes, then independent per-channel OTP issuance ──
    // Real full name: no channel to prove → saved immediately.
    if (data.fullName !== undefined) {
      await db.user.update({ where: { id: row.id }, data: { fullName: data.fullName } })
    }
    // Mode mandates no OTP for a channel → trust-on-entry, mirroring the
    // verification.mode 'none' registration contract.
    if (emailToSave) {
      await db.user.update({ where: { id: row.id }, data: { email: emailToSave, emailVerified: true } })
    }
    if (phoneToSave) {
      await db.user.update({ where: { id: row.id }, data: { phoneNumber: phoneToSave, phoneVerified: true } })
    }

    const staged: { email?: boolean; phone?: boolean } = {}
    const targets: { email?: string; phone?: string } = {}
    const issued: { email?: Record<string, unknown>; phone?: Record<string, unknown> } = {}
    const issueErrors: { email?: Record<string, unknown>; phone?: Record<string, unknown> } = {}

    if (emailToStage) {
      // Staged: the OTP is issued against the NEW value; the value lands on
      // the row only when its code is confirmed (verifyAndApplyContactCode
      // persists the code row's own target — never a client-supplied one).
      const r = await issueVerification({
        userId: row.id,
        purpose: 'EMAIL_VERIFY',
        target: emailToStage,
        language: row.language || 'en',
      })
      if (r.success) {
        staged.email = true
        targets.email = maskTarget(emailToStage)
        issued.email = { channel: r.channel, expiresInMinutes: r.expiresInMinutes, ...(r.devBypass ? { devBypass: true, devCode: r.devCode } : {}) }
      } else {
        issueErrors.email = { error: r.error || 'OTP_ISSUE_FAILED', retryAfterSeconds: r.retryAfterSeconds ?? null }
      }
    }

    if (phoneToStage) {
      const r = await issueVerification({
        userId: row.id,
        purpose: 'PHONE_VERIFY',
        target: phoneToStage,
        language: row.language || 'en',
      })
      if (r.success) {
        staged.phone = true
        targets.phone = maskTarget(phoneToStage)
        issued.phone = { channel: r.channel, expiresInMinutes: r.expiresInMinutes, ...(r.devBypass ? { devBypass: true, devCode: r.devCode } : {}) }
      } else {
        issueErrors.phone = { error: r.error || 'OTP_ISSUE_FAILED', retryAfterSeconds: r.retryAfterSeconds ?? null }
      }
    }

    const requiresVerification = Object.keys(staged).length > 0
    const allIssuedFailed = !requiresVerification && Object.keys(issueErrors).length > 0
    if (allIssuedFailed) {
      // Nothing staged — surface the first delivery failure so the client can
      // retry (the name, when provided, IS saved: it needs no verification).
      const first = issueErrors.email ?? issueErrors.phone
      return c.json({
        success: false,
        error: (first?.error as string) || 'OTP_ISSUE_FAILED',
        retryAfterSeconds: (first?.retryAfterSeconds as number | null) ?? undefined,
        ...(first?.devCode ? { devBypass: true, devCode: first.devCode } : {}),
      }, 429)
    }
    const fresh = await db.user.findUnique({ where: { id: row.id }, select: USER_PROJECTION })
    return c.json({
      success: true,
      requiresVerification,
      staged,
      targets,
      issued,
      ...(Object.keys(issueErrors).length > 0 ? { issueErrors } : {}),
      // The fresh row rides along whenever no OTP is pending so the client
      // can refresh its user state in one round-trip.
      ...(requiresVerification ? {} : { user: fresh }),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Complete-profile confirm (auth) — one staged channel per call ──────────
app.post('/complete-profile/confirm', async (c) => {
  try {
    const user = await requireAuth(c)
    const row = await db.user.findUnique({
      where: { id: user.id },
      select: { id: true, role: true },
    })
    if (!row) return c.json({ success: false, error: 'User not found' }, 404)

    if (row.role === 'SUPER_ADMIN') {
      return c.json({ success: false, error: 'The platform admin account is exempt from this flow', code: 'ADMIN_EXEMPT' }, 403)
    }
    if (await isPdpModeEnabled()) {
      return c.json({ success: false, error: 'The Personal Data Protection Mode is active', code: 'PDP_MODE_ACTIVE' }, 409)
    }

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ success: false, error: 'Invalid JSON body' }, 400)
    }
    const validation = validateBody(pdpCompleteProfileConfirmSchema, body)
    if (validation.error) {
      return c.json(
        { success: validation.error.success, error: validation.error.error, details: validation.error.details },
        validation.error.status,
      )
    }

    const r = await verifyAndApplyContactCode({
      userId: row.id,
      channel: validation.data.channel,
      code: validation.data.code,
    })
    if (!r.success) {
      return c.json({
        success: false,
        error: r.error,
        remainingAttempts: r.remainingAttempts,
        expired: r.expired,
      }, 400)
    }

    const fresh = await db.user.findUnique({ where: { id: row.id }, select: USER_PROJECTION })
    // Any staged channel still pending? (the other one of a 'both' pair)
    const stillPending = await db.verificationCode.findFirst({
      where: {
        userId: row.id,
        consumedAt: null,
        expiresAt: { gt: new Date() },
        purpose: { in: ['EMAIL_VERIFY', 'PHONE_VERIFY'] },
      },
      select: { purpose: true },
    })
    return c.json({
      success: true,
      applied: r.target ? maskTarget(r.target) : undefined,
      channel: validation.data.channel,
      // done=true when every staged channel has been confirmed — the client
      // closes the flow and refreshes its user state.
      done: !stillPending,
      user: fresh,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Admin surface ──────────────────────────────────────────────────────────
const toggleSchema = z.object({
  enabled: z.boolean(),
})

app.get('/admin', async (c) => {
  try {
    await requireAdmin(c)
    const enabled = await isPdpModeEnabled()
    const disableEpoch = await getPdpDisableEpoch()
    return c.json({ success: true, enabled, disableEpoch: disableEpoch || null })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.post('/admin', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const body = await c.req.json().catch(() => null)
    if (!body) return c.json({ success: false, error: 'Invalid JSON body' }, 400)
    const { data, error } = validateBody(toggleSchema, body)
    if (error) {
      return c.json({ success: false, error: error.error, details: error.details }, 400)
    }
    await setPdpMode(data.enabled, admin.id)
    const disableEpoch = await getPdpDisableEpoch()
    return c.json({ success: true, enabled: data.enabled, disableEpoch: disableEpoch || null })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export default app
