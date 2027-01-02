import { Hono } from 'hono'
import { z } from 'zod'
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto'
import { db } from '@blasti/db'
import {
  enforceRateLimit,
  isRateLimitError,
  rateLimitErrorResponse,
  recordSuccessfulRequest,
  GENERAL_RATE_LIMIT,
  PASSWORD_RESET_RATE_LIMIT,
} from '../lib/rate-limit'
import { sendSms } from '../lib/sms-service'
import { sendEmail } from '../lib/messaging/email-service'
import { cancelAllPendingAlertsForUser } from '../lib/cancel-pending-alerts'
import { invalidateAuthUserCache } from '../lib/auth'

// ─── Public no-auth account deletion (Law 18-07 §34-36 erasure right) ───────
//
// 0.7.00 — the #/legal/delete-account page used to be a GUIDE only; this flow
// makes it FUNCTIONAL without a login (the whole point: a user who lost their
// session can still exercise the erasure right):
//
//   1. POST /request    { identifier }              → OTP sent (SMS or email)
//   2. POST /verify     { identifier, code }        → short-lived deletion token
//   3. POST /confirm    { token }                   → PII erased, access revoked
//
// Security posture:
//   - Codes are stored ONLY as SHA-256 hashes (never persisted plaintext).
//   - OTP TTL 10 min, max 5 verify attempts, 60s resend cooldown per account,
//     3 requests / hour / IP (PASSWORD_RESET bucket) on every endpoint.
//   - The deletion token is single-use, 10-minute TTL, delivered only after a
//     verified OTP — it never contains identity data.
//   - Agency owners with an active agency are REFUSED (they must delete or
//     transfer the agency first — cascading an entire business is not a
//     self-service operation).
//   - Erasure = anonymize + revoke (Law 18-07 allows "deleted or anonymized"):
//     every personal-data column is nulled, favorites/notifications/verification
//     codes are deleted, the password hash is cleared (login impossible).
//     Tickets/transactions are retained as agency operational/statutory
//     records but no longer reference any personal identity.

const CODE_TTL_MS = 10 * 60 * 1000
const DELETION_TOKEN_TTL_MS = 10 * 60 * 1000
const MAX_VERIFY_ATTEMPTS = 5
const RESEND_COOLDOWN_MS = 60 * 1000
const MAX_STORE = 200

interface DeletionRequest {
  userId: string
  identifierKind: 'email' | 'phone'
  maskedTarget: string
  codeHash: string
  createdAt: number
  expiresAt: number
  attempts: number
  verified: boolean
  deletionTokenHash: string | null
  deletionTokenExpiresAt: number
}

/** Bounded, per-process store (single-process API — pairing nonces use the same pattern). */
const requests = new Map<string, DeletionRequest>()
const lastRequestAt = new Map<string, number>() // userId → resend cooldown

function pruneStore(): void {
  const now = Date.now()
  for (const [id, req] of requests) {
    if (req.deletionTokenExpiresAt < now || req.expiresAt + RESEND_COOLDOWN_MS < now) requests.delete(id)
  }
  if (requests.size <= MAX_STORE) return
  for (const id of requests.keys()) {
    requests.delete(id)
    if (requests.size <= MAX_STORE) break
  }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return timingSafeEqual(ba, bb)
}

/** Mask an identifier for the response/UI: j***@gmail.com / +213***12. */
function maskIdentifier(kind: 'email' | 'phone', value: string): string {
  try {
    if (kind === 'email') {
      const [user, domain] = value.split('@')
      return `${(user || '').slice(0, 1)}***@${domain || ''}`
    }
    const digits = value.replace(/\D/g, '')
    return `${digits.slice(0, 3)}***${digits.slice(-2) || '**'}`
  } catch {
    return '***'
  }
}

function normalizeIdentifier(raw: string): { kind: 'email' | 'phone'; value: string } | null {
  const value = raw.trim()
  if (!value) return null
  if (value.includes('@') && value.includes('.')) return { kind: 'email', value: value.toLowerCase() }
  const digits = value.replace(/\D/g, '')
  if (digits.length >= 9) return { kind: 'phone', value: value.replace(/[\s()-]/g, '') }
  return null
}

async function findUserByIdentifier(kind: 'email' | 'phone', value: string) {
  if (kind === 'email') {
    return db.user.findFirst({ where: { email: { equals: value, mode: 'insensitive' } }, select: USER_SELECT })
  }
  const exact = await db.user.findFirst({ where: { phoneNumber: value }, select: USER_SELECT })
  if (exact) return exact
  // Normalization tolerance: match on the last 9 digits (local vs +213 formats).
  const tail = value.replace(/\D/g, '').slice(-9)
  if (tail.length < 9) return null
  const candidates = await db.user.findMany({
    where: { phoneNumber: { not: null } },
    select: USER_SELECT,
    take: 5000,
  })
  return candidates.find((u) => (u.phoneNumber || '').replace(/\D/g, '').endsWith(tail)) || null
}

const USER_SELECT = {
  id: true,
  username: true,
  fullName: true,
  email: true,
  phoneNumber: true,
  role: true,
  isActive: true,
  passwordHash: true,
  language: true,
} as const

const DELETION_RATE_LIMIT = {
  ...PASSWORD_RESET_RATE_LIMIT,
  prefix: 'acctdel',
}

const app = new Hono()

const requestSchema = z.object({
  identifier: z.string().min(3, 'Email or phone number is required').max(200),
  reason: z.string().max(500).optional().or(z.literal('')),
})

const verifySchema = z.object({
  identifier: z.string().min(3).max(200),
  code: z.string().min(4, 'Verification code is required').max(10),
})

const confirmSchema = z.object({
  token: z.string().min(16).max(200),
})

// ─── POST /api/account-deletion/request — step 1 ────────────────────────────
app.post('/request', async (c) => {
  try {
    const clientIp = enforceRateLimit(c, DELETION_RATE_LIMIT)
    pruneStore()
    const body = await c.req.json().catch(() => ({}))
    const parsed = requestSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: parsed.error.issues[0]?.message || 'Invalid request' }, 400)
    }
    const identifier = normalizeIdentifier(parsed.data.identifier)
    if (!identifier) {
      return c.json({ success: false, error: 'Provide a valid email address or phone number' }, 400)
    }

    const user = await findUserByIdentifier(identifier.kind, identifier.value)
    // Uniform response: never disclose whether an account exists.
    if (!user || !user.isActive) {
      if (clientIp) recordSuccessfulRequest(clientIp)
      return c.json({
        success: true,
        channel: identifier.kind,
        maskedTarget: maskIdentifier(identifier.kind, identifier.value),
        message: 'If this account exists, a verification code has been sent.',
      })
    }

    // Resend cooldown per account.
    const last = lastRequestAt.get(user.id) || 0
    if (Date.now() - last < RESEND_COOLDOWN_MS) {
      return c.json({
        success: false,
        error: 'A code was sent recently — wait a minute before requesting another.',
        retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - (Date.now() - last)) / 1000),
      }, 429)
    }

    // Invalidate any previous pending request for this user.
    for (const [id, req] of requests) {
      if (req.userId === user.id) requests.delete(id)
    }

    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    const requestId = randomBytes(16).toString('hex')
    requests.set(requestId, {
      userId: user.id,
      identifierKind: identifier.kind,
      maskedTarget: maskIdentifier(identifier.kind, identifier.value),
      codeHash: sha256(code),
      createdAt: Date.now(),
      expiresAt: Date.now() + CODE_TTL_MS,
      attempts: 0,
      verified: false,
      deletionTokenHash: null,
      deletionTokenExpiresAt: 0,
    })
    lastRequestAt.set(user.id, Date.now())

    // Delivery (best-effort: a gateway outage surfaces as a send failure, the
    // request row stays pending so the user can retry once the gateway is back).
    const firstName = (user.fullName || '').split(' ')[0] || 'there'
    let delivered = false
    let sendError: string | undefined
    if (identifier.kind === 'phone') {
      const result = await sendSms(identifier.value, `${firstName}, your Blasti account-deletion verification code is ${code}. It expires in 10 minutes. If you did not request it, ignore this message.`)
      delivered = !!result.success
      sendError = result.success ? undefined : (result.error || 'SMS gateway unavailable')
    } else {
      const result = await sendEmail({
        to: identifier.value,
        subject: 'Blasti — Account deletion verification code',
        text: `${firstName},\n\nYour Blasti account-deletion verification code is: ${code}\n\nIt expires in 10 minutes. If you did not request a deletion, you can safely ignore this email — your account is untouched.\n\n— The Blasti Team`,
        html: `<p>${firstName},</p><p>Your Blasti account-deletion verification code is: <strong style="font-size:20px;letter-spacing:4px">${code}</strong></p><p>It expires in 10 minutes. If you did not request a deletion, you can safely ignore this email — your account is untouched.</p><p>— The Blasti Team</p>`,
      })
      delivered = !!result.success
      sendError = result.success ? undefined : (result.error || 'Email gateway unavailable')
    }

    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({
      success: true,
      requestId,
      channel: identifier.kind,
      maskedTarget: maskIdentifier(identifier.kind, identifier.value),
      delivered,
      ...(delivered ? {} : { warning: sendError || 'The message could not be delivered right now — please retry shortly.' }),
      message: 'If this account exists, a verification code has been sent.',
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    console.error('[account-deletion request]', error)
    return c.json({ success: false, error: 'Operation failed' }, 500)
  }
})

// ─── POST /api/account-deletion/verify — step 2 ─────────────────────────────
app.post('/verify', async (c) => {
  try {
    enforceRateLimit(c, DELETION_RATE_LIMIT)
    pruneStore()
    const body = await c.req.json().catch(() => ({}))
    const parsed = verifySchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: parsed.error.issues[0]?.message || 'Invalid request' }, 400)
    }
    const identifier = normalizeIdentifier(parsed.data.identifier)
    if (!identifier) return c.json({ success: false, error: 'Provide a valid email address or phone number' }, 400)

    // 0.8.00 SECURITY (P1): look up the pending request by userId FIRST so
    // failed verification codes actually increment `attempts` and enforce MAX_VERIFY_ATTEMPTS.
    const user = await findUserByIdentifier(identifier.kind, identifier.value)
    if (!user) {
      return c.json({ success: false, error: 'Invalid or expired verification code' }, 403)
    }
    const codeHash = sha256(parsed.data.code.trim())
    let matched: { id: string; req: DeletionRequest } | null = null
    for (const [id, req] of requests) {
      if (req.userId !== user.id || req.identifierKind !== identifier.kind) continue
      if (req.expiresAt <= Date.now()) continue
      matched = { id, req }
      break
    }
    if (!matched) {
      return c.json({ success: false, error: 'Invalid or expired verification code' }, 403)
    }
    matched.req.attempts += 1
    if (matched.req.attempts > MAX_VERIFY_ATTEMPTS) {
      requests.delete(matched.id)
      return c.json({ success: false, error: 'Too many attempts — start the request again' }, 429)
    }
    if (!safeEqual(matched.req.codeHash, codeHash)) {
      return c.json({ success: false, error: 'Invalid or expired verification code' }, 403)
    }

    matched.req.verified = true
    const deletionToken = randomBytes(32).toString('hex')
    matched.req.deletionTokenHash = sha256(deletionToken)
    matched.req.deletionTokenExpiresAt = Date.now() + DELETION_TOKEN_TTL_MS

    recordSuccessfulRequest(c.req.header('x-forwarded-for') || 'verify')
    return c.json({ success: true, deletionToken, expiresInMinutes: Math.ceil(DELETION_TOKEN_TTL_MS / 60000) })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    console.error('[account-deletion verify]', error)
    return c.json({ success: false, error: 'Operation failed' }, 500)
  }
})

// ─── POST /api/account-deletion/confirm — step 3 (the actual erasure) ───────
app.post('/confirm', async (c) => {
  try {
    enforceRateLimit(c, GENERAL_RATE_LIMIT)
    pruneStore()
    const body = await c.req.json().catch(() => ({}))
    const parsed = confirmSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: parsed.error.issues[0]?.message || 'Invalid request' }, 400)
    }
    const tokenHash = sha256(parsed.data.token.trim())
    let matched: { id: string; req: DeletionRequest } | null = null
    for (const [id, req] of requests) {
      if (req.verified && req.deletionTokenHash && req.deletionTokenExpiresAt > Date.now()
          && safeEqual(req.deletionTokenHash, tokenHash)) {
        matched = { id, req }
        break
      }
    }
    if (!matched) {
      return c.json({ success: false, error: 'Deletion session not found or expired — start again' }, 403)
    }

    const user = await db.user.findUnique({
      where: { id: matched.req.userId },
      select: {
        id: true,
        role: true,
        username: true,
        isActive: true,
        avatarUrl: true,
        ownedAgencies: { select: { id: true, name: true, isActive: true } },
      },
    })
    if (!user || !user.isActive) {
      requests.delete(matched.id)
      return c.json({ success: true, message: 'Account already deleted.' })
    }

    // Agency owners must dissolve/transfer the agency first — deleting the
    // owner row would orphan a live business (tickets, counters, staff).
    const activeAgency = (user.ownedAgencies || []).find((a) => a.isActive)
    if (activeAgency) {
      return c.json({
        success: false,
        code: 'AGENCY_OWNER_DELETE_BLOCKED',
        error: 'This account owns an active agency. Delete or transfer the agency from the agency settings first, then delete your personal account.',
      }, 409)
    }

    // Best-effort removal of stored avatar blob from disk (Law 18-07 §34-36 erasure).
    if (user.avatarUrl) {
      try {
        const { storagePathFromUrl, deleteByStoragePath } = await import('../lib/storage')
        const avatarPath = storagePathFromUrl(user.avatarUrl)
        if (avatarPath) await deleteByStoragePath(avatarPath)
      } catch { /* best-effort blob cleanup */ }
    }

    // ── Erasure: anonymize + revoke (Law 18-07 §8/§10: deleted OR anonymized) ──
    const anonMarker = `deleted-${user.id.slice(-8)}-${Date.now().toString(36)}`
    await db.user.update({
      where: { id: user.id },
      data: {
        isActive: false,
        fullName: 'Deleted user',
        fullNameAr: null,
        fullNameFr: null,
        email: null,
        phoneNumber: null,
        avatarUrl: null,
        avatarStorageProvider: null,
        avatarStorageKey: null,
        passwordHash: null,            // login impossible
        fcmToken: null,                // no push
        activeSessionId: null,
        emailVerified: false,
        phoneVerified: false,
        wilaya: null,
        commune: null,
        notificationPreferences: '{"queue_called":false,"turn_approaching":false,"completed":false}',
        smsNotificationsEnabled: false,
        isAppOnline: false,
        // username is @unique and reused by nothing — stamp it so a future
        // registration can never collide with (or impersonate) this account.
        username: `deleted.${anonMarker}`,
      },
    })
    invalidateAuthUserCache(user.id)

    // Personal-data tables that exist ONLY for this user.
    await db.favorite.deleteMany({ where: { userId: user.id } })
    await db.notification.deleteMany({ where: { userId: user.id } })
    await db.verificationCode.deleteMany({ where: { userId: user.id } })
    // Cancel any scheduled turn-alert / push / SMS delayed jobs so deleted users stop receiving alerts.
    try { await cancelAllPendingAlertsForUser(user.id) } catch { /* best-effort */ }
    // Remove registered push devices / fingerprints / FCM tokens for this user.
    try { await db.deviceRegistration.deleteMany({ where: { userId: user.id } }) } catch { /* best-effort */ }
    // Scrub personal content from reviews (preserve numeric rating aggregate only).
    try { await db.review.updateMany({ where: { userId: user.id }, data: { comment: null } }) } catch { /* best-effort */ }
    // Scrub walk-in personal name references on the user's own reservations.
    try { await db.reservation.updateMany({ where: { userId: user.id }, data: { walkInCustomerName: null, notes: null, feedback: null } }) } catch { /* best-effort */ }
    // Staff memberships end immediately.
    try { await db.agencyStaff.updateMany({ where: { userId: user.id }, data: { isActive: false } }) } catch { /* legacy shape */ }
    // Close & scrub support ticket message body while retaining statutory audit trail.
    try {
      await db.supportTicket.updateMany({
        where: { userId: user.id },
        data: { status: 'CLOSED', message: '[erased by account deletion]' },
      })
    } catch { /* best-effort */ }

    // Durable evidence row (no IP stored here — see PDP-mode policy).
    try {
      void db.auditLog.create({
        data: {
          userId: user.id,
          action: 'ACCOUNT_SELF_DELETED',
          entityType: 'USER',
          entityId: user.id,
          details: JSON.stringify({ role: user.role, erasedAt: new Date().toISOString(), method: 'public-deletion-flow' }),
        },
      }).catch(() => {})
    } catch { /* evidence is best-effort — the erasure already happened */ }

    requests.delete(matched.id)
    recordSuccessfulRequest(c.req.header('x-forwarded-for') || 'confirm')
    return c.json({ success: true, message: 'Your account and personal data have been deleted.' })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    console.error('[account-deletion confirm]', error)
    return c.json({ success: false, error: 'Operation failed' }, 500)
  }
})

export default app
