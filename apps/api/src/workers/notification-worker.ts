/**
 * @blasti/api — Background Notification Worker
 *
 * Runs a 30-second interval loop that:
 * 1. Fetches DelayedJob records where executeAt <= now() and status === PENDING
 * 2. Processes each job by parsing payload, checking SMS balance (agency vs user),
 *    sending the notification, and updating the job status
 * 3. Logs each processed job for observability
 */

import { db } from '@blasti/db'
import { sendSms, type SendSmsResult } from '../lib/sms-service'
import { sendDataPush } from '../lib/notification-router'

const POLL_INTERVAL_MS = 30_000 // 30 seconds
let workerInterval: ReturnType<typeof setInterval> | null = null

// ─── Public API ──────────────────────────────────────────────────────────────

let isProcessingJobs = false

export function startNotificationWorker(): void {
  if (workerInterval) return // Already running

  console.log('[notification-worker] Starting background worker (30s interval)')

  workerInterval = setInterval(async () => {
    if (isProcessingJobs) return
    isProcessingJobs = true
    try {
      await processPendingJobs()
    } catch (error) {
      console.error('[notification-worker] Error processing jobs:', error)
    } finally {
      isProcessingJobs = false
    }
  }, POLL_INTERVAL_MS)
  workerInterval.unref?.()

  // Process immediately on start
  isProcessingJobs = true
  processPendingJobs()
    .catch(console.error)
    .finally(() => { isProcessingJobs = false })
}

export function stopNotificationWorker(): void {
  if (workerInterval) {
    clearInterval(workerInterval)
    workerInterval = null
    console.log('[notification-worker] Stopped')
  }
}

// ─── Core Processing ─────────────────────────────────────────────────────────

interface DelayedJobPayload {
  phone: string
  message: string
  agencyId: string
  userId: string
  channel?: 'SMS' | 'WHATSAPP' | 'BOTH' // defaults to SMS
  reservationId?: string
  ticketNumber?: string
  counterName?: string
  type?: string // TURN_CALL | ADVANCE_WARNING | ...
}

async function processPendingJobs(): Promise<number> {
  const now = new Date()

  const pendingJobs = await db.delayedJob.findMany({
    where: {
      status: 'PENDING',
      executeAt: { lte: now },
    },
    include: {
      user: {
        select: {
          id: true,
          phoneNumber: true,
          notificationPref: true,
          freeSmsCount: true,
          isAppOnline: true,
          fcmToken: true,
        },
      },
    },
    take: 50, // Process in batches to avoid memory spikes
  })

  if (pendingJobs.length === 0) return 0

  console.log(`[notification-worker] Processing ${pendingJobs.length} pending jobs`)

  let processed = 0
  for (const job of pendingJobs) {
    try {
      const payload: DelayedJobPayload = JSON.parse(job.payload)
      const { phone, message, agencyId, userId, channel } = payload

      // ── Step 1: Look up agency to decide who pays for SMS ──
      const agency = await db.agency.findUnique({
        where: { id: agencyId },
        select: {
          id: true,
          sponsorSms: true,
          smsBalance: true,
          name: true,
        },
      })

      if (!agency) {
        console.warn(`[notification-worker] Agency ${agencyId} not found for job ${job.id} — cancelling`)
        await db.delayedJob.update({
          where: { id: job.id },
          data: { status: 'CANCELLED' },
        })
        continue
      }

      // ── Step 2: Determine the channel ──
      // If user is APP_ONLY or already online, cancel the carrier alert
      if (job.user.isAppOnline) {
        console.log(`[notification-worker] User ${userId} is online — cancelling carrier alert job ${job.id}`)
        await db.delayedJob.update({
          where: { id: job.id },
          data: { status: 'CANCELLED' },
        })
        continue
      }

      const effectiveChannel = channel || resolveChannel(job.user.notificationPref)

      // ── Step 2.5: Try free FCM push before any paid carrier channel ──
      // Push costs 0 DZD and works regardless of the user's carrier-channel
      // preference (even APP_ONLY users should receive free push). If the
      // push infrastructure is not configured (no FIREBASE_SERVICE_ACCOUNT_*)
      // or the token is stale, this returns false and we fall through to
      // the carrier flow below, unchanged.
      if (job.user.fcmToken) {
        try {
          // 0.6.126 — data-only FCM: the message reaches
          // BlastiFirebaseMessagingService even when the app process is dead,
          // which renders a MINIMAL lock-screen notification with a Stop
          // action (the old notification-message push could not carry the
          // Stop button or guarantee background delivery).
          const pushSent = await sendDataPush(job.user.fcmToken, {
            type: payload.type || 'ADVANCE_WARNING',
            title: payload.type === 'TURN_CALL' ? 'دورك الآن!' : 'BLASTI',
            body: message,
            reservationId: payload.reservationId ?? '',
            ticketNumber: payload.ticketNumber ?? '',
            agencyName: agency.name ?? '',
            counterName: payload.counterName ?? '',
            agencyId,
          })
          if (pushSent) {
            await db.delayedJob.update({
              where: { id: job.id },
              data: { status: 'SENT' },
            })
            console.log(`[notification-worker] Job ${job.id} SENT via FCM push (free) — carrier SMS skipped`)
            processed++
            continue
          }
          console.log(
            `[notification-worker] Push unavailable for job ${job.id} — falling back to carrier channel ${effectiveChannel}`
          )
        } catch (pushError) {
          console.warn(
            `[notification-worker] Push attempt failed for job ${job.id} — falling back to carrier channel:`,
            pushError instanceof Error ? pushError.message : pushError
          )
        }
      }

      // APP_ONLY preference → no carrier alert needed
      if (effectiveChannel === 'APP_ONLY') {
        console.log(`[notification-worker] User ${userId} pref is APP_ONLY — cancelling job ${job.id}`)
        await db.delayedJob.update({
          where: { id: job.id },
          data: { status: 'CANCELLED' },
        })
        continue
      }

      // ── Step 3: Check balance / credits ──
      let hasBalance = false

      if (agency.sponsorSms) {
        // Agency sponsors SMS — check agency's smsBalance
        hasBalance = agency.smsBalance > 0
      } else {
        // User pays — check user's freeSmsCount
        hasBalance = job.user.freeSmsCount > 0
      }

      if (!hasBalance) {
        console.warn(
          `[notification-worker] Insufficient balance for job ${job.id} ` +
          `(agency.sponsorSms=${agency.sponsorSms}, agency.smsBalance=${agency.smsBalance}, user.freeSmsCount=${job.user.freeSmsCount}) — cancelling`
        )
        await db.delayedJob.update({
          where: { id: job.id },
          data: { status: 'CANCELLED' },
        })
        continue
      }

      // ── Step 4: Send the notification ──
      const targetPhone = phone || job.user.phoneNumber

      if (!targetPhone) {
        console.warn(`[notification-worker] No phone number for user ${userId} — cancelling job ${job.id}`)
        await db.delayedJob.update({
          where: { id: job.id },
          data: { status: 'CANCELLED' },
        })
        continue
      }

      let sendResult: SendSmsResult

      if (effectiveChannel === 'WHATSAPP') {
        // For now, WhatsApp sends are not implemented — fall back to SMS
        // 0.8.00 (P1): match SMS branch so sponsored agencies are never double-charged.
        console.log(`[notification-worker] WhatsApp not yet available — falling back to SMS for job ${job.id}`)
        sendResult = await sendSms(targetPhone, message, agency.sponsorSms ? undefined : userId)
      } else {
        // SMS or BOTH — send via SMS
        sendResult = await sendSms(targetPhone, message, agency.sponsorSms ? undefined : userId)
      }

      // ── Step 5: Update status and deduct balance ──
      if (sendResult.success) {
        // Deduct 1 from the appropriate balance — P0-1: atomic conditional
        // decrement (gte:1) so concurrent workers can never drive the balance
        // negative; the stale pre-check in Step 3 races by design.
        if (agency.sponsorSms) {
          const dec = await db.agency.updateMany({
            where: { id: agencyId, smsBalance: { gte: 1 } },
            data: { smsBalance: { decrement: 1 } },
          })
          if (dec.count === 0) {
            console.warn(`[notification-worker] Balance exhausted mid-flight for job ${job.id} — sent on grace, skipping deduction`)
          }
        }
        // Note: sendSms() already deducts from user.freeSmsCount when userId is passed,
        // so we only need to handle the agency-sponsored case explicitly.

        await db.delayedJob.update({
          where: { id: job.id },
          data: { status: 'SENT' },
        })

        console.log(
          `[notification-worker] Job ${job.id} SENT to ${targetPhone} ` +
          `via ${effectiveChannel} (agency-sponsored: ${agency.sponsorSms})`
        )
        processed++
      } else {
        console.error(
          `[notification-worker] Failed to send job ${job.id}: ${sendResult.error} — cancelling`
        )
        await db.delayedJob.update({
          where: { id: job.id },
          data: { status: 'CANCELLED' },
        })
      }
    } catch (error) {
      console.error(`[notification-worker] Failed to process job ${job.id}:`, error)
      try {
        await db.delayedJob.update({
          where: { id: job.id },
          data: { status: 'CANCELLED' },
        })
      } catch {
        // Best-effort status update
      }
    }
  }

  return processed
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

type NotificationChannel = 'SMS' | 'WHATSAPP' | 'BOTH' | 'APP_ONLY'

/**
 * Resolve the effective carrier channel from the user's notification preference.
 * Maps the Prisma enum values to the channel we should use.
 */
function resolveChannel(pref: string): NotificationChannel {
  switch (pref) {
    case 'SMS':
      return 'SMS'
    case 'WHATSAPP':
      return 'WHATSAPP'
    case 'BOTH':
      return 'BOTH'
    case 'APP_ONLY':
      return 'APP_ONLY'
    default:
      return 'SMS' // Safe default
  }
}
