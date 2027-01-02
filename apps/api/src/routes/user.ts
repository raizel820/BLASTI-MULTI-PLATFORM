import { Hono } from 'hono'
import { z } from 'zod'
import { db, dbRaw } from '@blasti/db'
import { requireAuth, authErrorResponse } from '../lib/auth'
import { validateBody, updateProfileSchema, updatePreferencesSchema, changePasswordSchema, onboardingStatusSchema, onboardingCompleteSchema } from '../lib/validations'
import { hashPassword, verifyPassword } from '../lib/password'
import { checkRateLimit, RateLimitError, PASSWORD_RESET_RATE_LIMIT } from '../lib/rate-limit'
import { normalizeRecordFileUrls } from '../lib/file-url'
// 0.6.54 — one phone number must never alias two unrelated identities: the
// user↔agency ownership rule + friendly duplicate detection live here.
import { assertUserPhoneAvailable, assertUserPhoneNotAgencyConflicting } from '../lib/phone-contacts'

const app = new Hono()

// ─── Validation Schemas ─────────────────────────────────────────────────────

// Task 47-b — FCM push token registration (POST /push-token)
const pushTokenSchema = z.object({
  token: z.string().min(10).max(4096),
  platform: z.string().max(20).optional(),
  deviceId: z.string().max(100).optional(),
})

// GET /user/profile — Fetch user profile
app.get('/profile', async (c) => {
  try {
    const user = await requireAuth(c)

    const profile = await db.user.findUnique({
      where: { id: user.id },
      select: {
        id: true, username: true, fullName: true, email: true, phoneNumber: true,
        emailVerified: true, phoneVerified: true,
        // UID-0.6.14 — immutable account identifier shown in the profile.
        uid: true,
        role: true, language: true, avatarUrl: true, freeSmsCount: true,
        notificationPreferences: true, reminderMinutes: true, smsNotificationsEnabled: true,
        notificationPref: true, isActive: true, createdAt: true,
      },
    })

    if (!profile) return c.json({ error: 'User not found' }, 404)

    return c.json({ success: true, ...profile })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PATCH /user/profile — Update user profile
app.patch('/profile', async (c) => {
  try {
    const user = await requireAuth(c)
    const body = await c.req.json()
    const validation = validateBody(updateProfileSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { phoneNumber, email, language, avatarUrl, fullName, notificationPreferences, reminderMinutes, smsNotificationsEnabled, notificationPref } = validation.data

    const updateData: Record<string, unknown> = {}
    // requireAuth returns the JWT payload (no email/phone on it) — fetch the
    // current row so contact CHANGES can be detected reliably.
    const current = await db.user.findUnique({
      where: { id: user.id },
      select: { email: true, phoneNumber: true },
    })
    if (phoneNumber !== undefined) {
      // STRICT verification rule: a CHANGED phone number starts unverified —
      // a user must never inherit the old number's verified status.
      if (phoneNumber !== current?.phoneNumber) updateData.phoneVerified = false
      if (phoneNumber !== current?.phoneNumber) {
        // 0.6.54 — friendly duplicate detection (instead of a raw P2002 500)
        // PLUS the user↔agency rule: a phone number already used by an agency
        // may only be adopted by that agency's owner/staff.
        const phoneError = await assertUserPhoneAvailable(user.id, phoneNumber)
        if (phoneError) {
          return c.json({ success: false, error: phoneError }, 409)
        }
        const agencyRule = await assertUserPhoneNotAgencyConflicting(user.id, phoneNumber)
        if (!agencyRule.ok) {
          return c.json({ success: false, error: 'This phone number is already used by an agency account' }, 409)
        }
      }
      updateData.phoneNumber = phoneNumber
    }
    if (email !== undefined) {
      // '' clears the email; a value must be globally unique (User.email @unique).
      const normalizedEmail = email.trim().toLowerCase()
      if (normalizedEmail === '') {
        updateData.email = null
        updateData.emailVerified = false
      } else {
        const taken = await db.user.findFirst({
          where: { email: normalizedEmail, id: { not: user.id } },
          select: { id: true },
        })
        if (taken) {
          return c.json({ success: false, error: 'This email is already used by another account' }, 409)
        }
        // STRICT verification rule: a CHANGED email starts unverified.
        if (normalizedEmail !== current?.email) updateData.emailVerified = false
        updateData.email = normalizedEmail
      }
    }
    if (notificationPreferences !== undefined) {
      updateData.notificationPreferences = typeof notificationPreferences === 'string' ? notificationPreferences : JSON.stringify(notificationPreferences)
    }
    if (reminderMinutes !== undefined) updateData.reminderMinutes = Number(reminderMinutes)
    if (smsNotificationsEnabled !== undefined) updateData.smsNotificationsEnabled = Boolean(smsNotificationsEnabled)
    if (avatarUrl !== undefined) {
      // Task 2-c — normalize on write: any upload-file URL shape (desktop
      // local, request-origin absolute, or already relative) is stored as the
      // canonical RELATIVE /api/upload/file/... path, valid from every device.
      updateData.avatarUrl = normalizeRecordFileUrls({ avatarUrl }).avatarUrl
    }
    if (fullName !== undefined) updateData.fullName = fullName
    if (notificationPref !== undefined) updateData.notificationPref = notificationPref
    if (language !== undefined) updateData.language = language

    if (Object.keys(updateData).length === 0) return c.json({ error: 'No fields to update' }, 400)

    const updated = await db.user.update({
      where: { id: user.id },
      data: updateData,
      select: {
        id: true, username: true, fullName: true, email: true, phoneNumber: true,
        emailVerified: true, phoneVerified: true,
        // UID-0.6.14 — returned unchanged; NEVER editable (no write path).
        uid: true,
        role: true, language: true, avatarUrl: true, freeSmsCount: true,
        notificationPreferences: true, reminderMinutes: true, smsNotificationsEnabled: true, isActive: true,
      },
    })

    return c.json({ success: true, ...updated })
  } catch (error: unknown) {
    // phoneNumber is @unique — a duplicate must surface as a friendly 409,
    // not a raw 500 (customers editing their profile phone hit this).
    if ((error as { code?: string })?.code === 'P2002') {
      return c.json({ success: false, error: 'This phone number is already used by another account' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /user/preferences — Get user preferences
app.get('/preferences', async (c) => {
  try {
    const user = await requireAuth(c)

    const dbUser = await db.user.findUnique({
      where: { id: user.id },
      select: { id: true, notificationPreferences: true, language: true, smsNotificationsEnabled: true },
    })

    if (!dbUser) return c.json({ error: 'User not found' }, 404)

    let parsedPreferences = {}
    try {
      parsedPreferences = dbUser.notificationPreferences ? JSON.parse(dbUser.notificationPreferences) : {}
    } catch { parsedPreferences = {} }

    return c.json({ notificationPreferences: parsedPreferences, language: dbUser.language, smsNotificationsEnabled: dbUser.smsNotificationsEnabled })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PATCH /user/preferences — Update user preferences
app.patch('/preferences', async (c) => {
  try {
    const user = await requireAuth(c)
    const body = await c.req.json()
    const { preferences } = body

    if (!preferences || typeof preferences !== 'object') return c.json({ error: 'preferences object is required' }, 400)

    const validation = validateBody(updatePreferencesSchema, preferences)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const prefsStr = JSON.stringify(preferences)

    const updated = await db.user.update({
      where: { id: user.id },
      data: { notificationPreferences: prefsStr },
      select: { id: true, notificationPreferences: true },
    })

    return c.json({ notificationPreferences: JSON.parse(updated.notificationPreferences) })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── New-user onboarding (0.6.129) ──────────────────────────────────────
// Server-side gate for the first-session welcome dialog. State lives on
// DeviceRegistration.onboardingCompletedAt (per user+device), so the dialog:
//   - FIRES for a brand-new account (no device rows exist anywhere yet),
//   - FIRES on the first sign-in from a NEW device (unknown deviceId),
//   - STAYS SILENT on known devices — reloads, re-logins, later sessions.
// A lightweight browser fingerprint covers the "localStorage wiped on the
// SAME physical device" edge: a completed row with the same fingerprint
// re-binds the current deviceId instead of nagging the user again.

// POST /user/onboarding/status — should THIS device show the welcome dialog?
app.post('/onboarding/status', async (c) => {
  try {
    const user = await requireAuth(c)
    const body = await c.req.json()
    const validation = validateBody(onboardingStatusSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }
    const { deviceId, deviceFingerprint } = validation.data

    let row = await db.deviceRegistration.findUnique({
      where: { userId_deviceId: { userId: user.id, deviceId } },
    })

    if (!row?.onboardingCompletedAt) {
      // Account-level DB check (zero migration): if the user ALREADY completed
      // onboarding on ANY device/browser (matching fingerprint first, then any
      // completed DeviceRegistration row for this userId), stop re-showing the
      // welcome wizard in fresh browsers, incognito tabs, or new PCs, and bind
      // the completed timestamp to the current deviceId.
      const completedRow =
        (deviceFingerprint
          ? await db.deviceRegistration.findFirst({
              where: { userId: user.id, deviceFingerprint, onboardingCompletedAt: { not: null } },
              orderBy: { lastActiveAt: 'desc' },
            })
          : null) ??
        (await db.deviceRegistration.findFirst({
          where: { userId: user.id, onboardingCompletedAt: { not: null } },
          orderBy: { onboardingCompletedAt: 'desc' },
        }))
      if (completedRow) {
        row = await db.deviceRegistration.upsert({
          where: { userId_deviceId: { userId: user.id, deviceId } },
          create: {
            userId: user.id,
            deviceId,
            platform: completedRow.platform,
            deviceFingerprint: deviceFingerprint ?? completedRow.deviceFingerprint,
            onboardingCompletedAt: completedRow.onboardingCompletedAt,
          },
          update: {
            ...(deviceFingerprint ? { deviceFingerprint } : {}),
            onboardingCompletedAt: completedRow.onboardingCompletedAt,
            lastActiveAt: new Date(),
          },
        })
      }
    }

    return c.json({
      success: true,
      showOnboarding: !row?.onboardingCompletedAt,
      deviceOnboarded: Boolean(row?.onboardingCompletedAt),
    })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /user/onboarding/complete — mark THIS device onboarded. Called after
// the welcome dialog finishes (it either applied its settings or was
// skipped — skipping keeps the account defaults, which stay editable in the
// settings pages).
app.post('/onboarding/complete', async (c) => {
  try {
    const user = await requireAuth(c)
    const body = await c.req.json()
    const validation = validateBody(onboardingCompleteSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }
    const { deviceId, deviceFingerprint, platform } = validation.data
    const now = new Date()

    await db.deviceRegistration.upsert({
      where: { userId_deviceId: { userId: user.id, deviceId } },
      create: {
        userId: user.id,
        deviceId,
        platform: platform ?? 'web',
        deviceFingerprint: deviceFingerprint ?? null,
        onboardingCompletedAt: now,
        lastActiveAt: now,
      },
      update: {
        onboardingCompletedAt: now,
        lastActiveAt: now,
        ...(deviceFingerprint ? { deviceFingerprint } : {}),
        ...(platform ? { platform } : {}),
      },
    })

    // Cover sibling rows sharing this physical device's fingerprint (the
    // localStorage-wipe edge) so they never re-trigger the dialog either.
    if (deviceFingerprint) {
      await db.deviceRegistration.updateMany({
        where: { userId: user.id, deviceFingerprint, onboardingCompletedAt: null },
        data: { onboardingCompletedAt: now },
      })
    }

    return c.json({ success: true })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PATCH /user/change-password — Change password
app.patch('/change-password', async (c) => {
  try {
    const user = await requireAuth(c)

    checkRateLimit(user.id, PASSWORD_RESET_RATE_LIMIT)

    const body = await c.req.json()
    const validation = validateBody(changePasswordSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { currentPassword, newPassword } = validation.data

    const dbUser = await db.user.findUnique({ where: { id: user.id }, select: { id: true, passwordHash: true } })
    if (!dbUser) return c.json({ error: 'User not found' }, 404)

    // passwordHash is nullable (Task 14): a NULL hash means no password is
    // set cloud-side — the current-password check can never succeed.
    const isCorrect = !!dbUser.passwordHash && (await verifyPassword(currentPassword, dbUser.passwordHash))
    if (!isCorrect) return c.json({ error: 'Current password is incorrect' }, 401)

    const newHash = await hashPassword(newPassword)
    await db.user.update({ where: { id: user.id }, data: { passwordHash: newHash } })

    // 0.6.51 — audit trail on every self-service password rotation (the
    // password itself NEVER lands here). Best-effort: audit failure must not
    // block the change.
    await db.auditLog
      .create({
        data: {
          userId: user.id,
          action: 'PASSWORD_CHANGED',
          entityType: 'USER',
          entityId: user.id,
        },
      })
      .catch(() => {})

    return c.json({ success: true })
  } catch (error: unknown) {
    if (error instanceof RateLimitError) {
      return c.json({ success: false, error: error.message, retryAfter: error.retryAfter }, 429)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE /user/delete-account — Delete user account
app.delete('/delete-account', async (c) => {
  try {
    const user = await requireAuth(c)
    const userId = user.id

    if (user.role === 'SUPER_ADMIN') return c.json({ success: false, error: 'Admin accounts cannot be deleted' }, 403)

    const dbUser = await db.user.findUnique({ where: { id: userId }, select: { id: true, role: true } })
    if (!dbUser) return c.json({ success: false, error: 'User not found' }, 404)

    // Uses dbRaw to bypass the ghost-delete extension (deleteMany crashes
    // inside $transaction in Prisma 6.x).
    await dbRaw.$transaction(async (tx) => {
      await tx.auditLog.deleteMany({ where: { userId } })
      await tx.notification.deleteMany({ where: { userId } })
      await tx.smsPurchase.deleteMany({ where: { userId } })
      await tx.favorite.deleteMany({ where: { userId } })
      await tx.review.deleteMany({ where: { userId } })
      await tx.delayedJob.deleteMany({ where: { userId } })
      await tx.deviceRegistration.deleteMany({ where: { userId } })
      // P2 fix: SupportTicket.userId is a required FK — without this the
      // user.delete below threw P2003 → 500 for any user with tickets.
      await tx.supportTicket.deleteMany({ where: { userId } })
      await tx.transaction.updateMany({ where: { reviewedBy: userId }, data: { reviewedBy: null } })
      await tx.reservation.deleteMany({ where: { userId } })

      if (dbUser.role === 'AGENCY_OWNER') {
        // 0.8.00 (P1): handle ALL owned agencies (not just findFirst) and check legal Invoice FK.
        const ownedAgencies = await tx.agency.findMany({ where: { ownerId: userId }, select: { id: true } })
        for (const ownedAgency of ownedAgencies) {
          const agencyId = ownedAgency.id
          const invCount = await tx.invoice.count({ where: { agencyId } })
          if (invCount > 0) {
            throw Object.assign(new Error('INVOICE_RETENTION_REQUIRED'), { statusCode: 409 })
          }
          // Complete cascade for the owned agency
          await tx.review.deleteMany({ where: { agencyId } })
          await tx.favorite.deleteMany({ where: { agencyId } })
          await tx.hardwareOrderItem.deleteMany({ where: { order: { agencyId } } })
          await tx.hardwareOrder.deleteMany({ where: { agencyId } })
          await tx.enterpriseContractRequest.deleteMany({ where: { agencyId } })
          await tx.agencyDevice.deleteMany({ where: { agencyId } })
          await tx.agencyStaff.deleteMany({ where: { agencyId } })
          await tx.reservation.deleteMany({ where: { agencyId } })
          await tx.service.deleteMany({ where: { agencyId } })
          await tx.queueSettings.deleteMany({ where: { agencyId } })
          await tx.announcement.deleteMany({ where: { agencyId } })
          await tx.transaction.deleteMany({ where: { agencyId } })
          await tx.branch.deleteMany({ where: { agencyId } })
          await tx.agency.delete({ where: { id: agencyId } })
        }
      }
      const userInvCount = await tx.invoice.count({ where: { userId } })
      if (userInvCount > 0) {
        throw Object.assign(new Error('INVOICE_RETENTION_REQUIRED'), { statusCode: 409 })
      }

      if (dbUser.role === 'AGENCY_STAFF') {
        await tx.agencyStaff.deleteMany({ where: { userId } })
      }

      await tx.user.delete({ where: { id: userId } })
    })

    return c.json({ success: true, message: 'Account deleted successfully' })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /user/stats — Get user stats
app.get('/stats', async (c) => {
  try {
    const user = await requireAuth(c)
    const userId = user.id

    const now = new Date()
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)

    const totalQueues = await db.reservation.count({ where: { userId } })
    const thisMonthCount = await db.reservation.count({ where: { userId, joinedAt: { gte: monthStart } } })

    const completedReservations = await db.reservation.findMany({
      where: { userId, status: 'COMPLETED' },
      include: { agency: { select: { id: true, name: true, nameAr: true, nameFr: true } } },
      orderBy: { completedAt: 'desc' },
    })

    let totalWaitMinutes = 0
    let waitCount = 0
    completedReservations.forEach((r) => {
      const start = r.joinedAt
      const end = r.completedAt || r.calledAt
      if (start && end) {
        const diffMs = end.getTime() - start.getTime()
        totalWaitMinutes += Math.round(diffMs / 60000)
        waitCount++
      }
    })
    const avgWaitTime = waitCount > 0 ? Math.round(totalWaitMinutes / waitCount) : 0

    const agencyVisits = new Map<string, { count: number; name: string; nameAr?: string; nameFr?: string }>()
    completedReservations.forEach((r) => {
      const existing = agencyVisits.get(r.agency.id)
      if (existing) existing.count++
      else agencyVisits.set(r.agency.id, { count: 1, name: r.agency.name, nameAr: r.agency.nameAr || undefined, nameFr: r.agency.nameFr || undefined })
    })

    let favoriteAgency: { name: string; nameAr?: string; nameFr?: string } | null = null
    let maxVisits = 0
    for (const [, data] of agencyVisits) {
      if (data.count > maxVisits) { maxVisits = data.count; favoriteAgency = data }
    }

    return c.json({ totalQueues, thisMonth: thisMonthCount, avgWaitTime, favoriteAgency })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /user/customer/service-stats — Customer service duration stats
app.get('/customer/service-stats', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = c.req.query('agencyId')
    if (!agencyId) return c.json({ success: false, error: 'agencyId is required' }, 400)

    const now = new Date()

    // Find currently CALLED reservation for this customer at this agency
    const currentServing = await db.reservation.findFirst({
      where: { userId: user.id, agencyId, status: 'CALLED' },
      include: { service: { select: { name: true, nameAr: true, nameFr: true } } },
    })

    let currentServingResult: Record<string, unknown> | null = null
    if (currentServing && currentServing.calledAt) {
      const calledAt = new Date(currentServing.calledAt)
      const liveDurationMinutes = (now.getTime() - calledAt.getTime()) / 60000
      const startedSecondsAgo = Math.floor((now.getTime() - calledAt.getTime()) / 1000)
      currentServingResult = {
        reservationId: currentServing.id,
        queueNumber: currentServing.displayNumber,
        serviceName: currentServing.service.name,
        calledAt: currentServing.calledAt.toISOString(),
        liveDurationMinutes: Math.round(liveDurationMinutes * 100) / 100,
        startedSecondsAgo,
      }
    }

    // Find last 10 completed reservations for this customer at this agency
    const completedReservations = await db.reservation.findMany({
      where: {
        userId: user.id,
        agencyId,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { not: null },
      },
      orderBy: { completedAt: 'desc' },
      take: 10,
      select: {
        id: true,
        calledAt: true,
        completedAt: true,
      },
    })

    const durations = completedReservations.map((r) => {
      const diffMs = new Date(r.completedAt!).getTime() - new Date(r.calledAt!).getTime()
      return Math.round((diffMs / 60000) * 100) / 100
    })

    const recentDurations: Record<string, unknown> = {
      last1: durations.length >= 1 ? durations[0] : null,
      last2: durations.length >= 2 ? durations.slice(0, 2) : null,
      last3: durations.length >= 3 ? durations.slice(0, 3) : null,
      last5: durations.length >= 5 ? durations.slice(0, 5) : null,
      last10: durations.length >= 1 ? durations : null,
    }

    // Average of ALL completed reservations for this customer at this agency
    const totalCompleted = await db.reservation.count({
      where: {
        userId: user.id,
        agencyId,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { not: null },
      },
    })

    let averageAll: number | null = null
    if (totalCompleted > 0 && durations.length > 0) {
      // If we have all completed records (10 or fewer), use the exact average
      // Otherwise, query all to compute the true average
      if (totalCompleted <= 10) {
        averageAll = Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 100) / 100
      } else {
        const allCompleted = await db.reservation.findMany({
          where: {
            userId: user.id,
            agencyId,
            status: 'COMPLETED',
            calledAt: { not: null },
            completedAt: { not: null },
          },
          select: { calledAt: true, completedAt: true },
        })
        const allDurations = allCompleted.map((r) => {
          const diffMs = new Date(r.completedAt!).getTime() - new Date(r.calledAt!).getTime()
          return diffMs / 60000
        })
        averageAll = Math.round((allDurations.reduce((a, b) => a + b, 0) / allDurations.length) * 100) / 100
      }
    }

    return c.json({
      currentServing: currentServingResult,
      recentDurations,
      totalCompleted,
      averageAll,
    })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /user/push-token — Register the current user's FCM push token (Task 47-b)
// Called by the mobile app (apps/web/src/lib/push-registration.ts) after the
// Capacitor PushNotifications plugin fires its 'registration' event.
app.post('/push-token', async (c) => {
  try {
    const user = await requireAuth(c)

    const body = await c.req.json()
    const validation = pushTokenSchema.safeParse(body)
    if (!validation.success) {
      return c.json({ success: false, error: 'Invalid input', details: validation.error.errors }, 400)
    }

    const { token, platform, deviceId } = validation.data

    // 1. Store the token on the user — the notification router uses
    //    user.fcmToken for free-channel push delivery.
    await db.user.update({
      where: { id: user.id },
      data: { fcmToken: token },
    })

    // 2. Optionally track the device registration for multi-device support.
    if (deviceId) {
      await db.deviceRegistration.upsert({
        where: { userId_deviceId: { userId: user.id, deviceId } },
        create: {
          userId: user.id,
          deviceId,
          deviceToken: token,
          platform: platform ?? 'unknown',
        },
        update: {
          deviceToken: token,
          platform: platform ?? 'unknown',
          lastActiveAt: new Date(),
        },
      })
    }

    return c.json({ success: true })
  } catch (error: unknown) {
    if ((error as { message?: string })?.message === 'INVOICE_RETENTION_REQUIRED') {
      return c.json({ success: false, error: 'Cannot delete account with legal invoices retained by law. Use anonymization/account-deletion flow instead.' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

/**
 * GET /api/user/bootstrap
 * Unified role-scoped startup payload (replaces 6–10 sequential boot GETs
 * with a single parallel DB round-trip to cut cold-start latency).
 */
app.get('/bootstrap', async (c) => {
  try {
    const authUser = await requireAuth(c)
    const [dbUser, unreadNotifications] = await Promise.all([
      db.user.findUnique({
        where: { id: authUser.id },
        select: {
          id: true,
          username: true,
          fullName: true,
          email: true,
          phoneNumber: true,
          role: true,
          language: true,
          avatarUrl: true,
          wilaya: true,
          commune: true,
          uid: true,
        },
      }),
      db.notification.count({ where: { userId: authUser.id, isRead: false } }),
    ])
    if (!dbUser) {
      return c.json({ success: false, error: 'User not found' }, 404)
    }

    if (dbUser.role === 'CUSTOMER') {
      const activeReservationsCount = await db.reservation.count({
        where: { userId: dbUser.id, status: { in: ['WAITING', 'CALLED', 'SERVING'] } },
      })
      return c.json({
        success: true,
        data: { user: dbUser, unreadNotifications, activeReservationsCount },
      })
    }

    if (dbUser.role === 'AGENCY_OWNER' || dbUser.role === 'AGENCY_STAFF') {
      const agency = authUser.agencyId
        ? await db.agency.findUnique({
            where: { id: authUser.agencyId },
            select: {
              id: true,
              name: true,
              nameAr: true,
              nameFr: true,
              customCode: true,
              subscriptionStatus: true,
              subscriptionExpiresAt: true,
              isQueueOpen: true,
              queueSettings: { take: 1, select: { isPaused: true } },
            },
          })
        : null
      const activeCounters = agency
        ? await db.counter.count({
            where: {
              isActive: true,
              OR: [{ staffId: { not: null } }, { controlledByUserId: { not: null } }],
              branch: { agencyId: agency.id, isActive: true },
            },
          })
        : 0
      return c.json({
        success: true,
        data: { user: dbUser, unreadNotifications, agency, activeCounters },
      })
    }

    return c.json({
      success: true,
      data: { user: dbUser, unreadNotifications },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const userRoutes = app
