import { Hono } from 'hono'
import { z } from 'zod'
import { db } from '@blasti/db'
import { requireAdmin, authErrorResponse, requireAuth } from '../lib/auth'
import { validateBody } from '../lib/validations'
import {
  isPdpModeEnabled,
  getPdpDisableEpoch,
  setPdpMode,
  isPdpReOnboardingPending,
} from '../lib/pdp-mode'
import { recordUserConsents } from '../lib/legal-server'

// ─── Personal Data Protection Mode — control + status routes (0.7.00) ───────
//
//   GET  /api/pdp-mode            PUBLIC — clients read the mode (registration
//                                 forms, ticket cards, re-onboarding dialogs).
//   POST /api/pdp-mode/consent    AUTH — records the user's normal-mode
//                                 re-onboarding consent (Law 18-07 proof).
//   GET  /api/admin/pdp-mode      ADMIN — toggle state + disable epoch.
//   POST /api/admin/pdp-mode      ADMIN — toggle; sets the re-onboarding
//                                 epoch when DISABLED. Server-enforced.

const app = new Hono()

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

// ─── Re-onboarding consent (auth) ───────────────────────────────────────────
app.post('/consent', async (c) => {
  try {
    const user = await requireAuth(c)
    const row = await db.user.findUnique({
      where: { id: user.id },
      select: { id: true, role: true, pdpConsentAt: true },
    })
    if (!row) return c.json({ success: false, error: 'User not found' }, 404)

    const pending = await isPdpReOnboardingPending(row.pdpConsentAt)
    if (!pending) {
      return c.json({ success: true, alreadyConsented: true, pending: false })
    }

    const now = new Date()
    await db.user.update({ where: { id: row.id }, data: { pdpConsentAt: now } })
    // Durable proof-of-consent rows (normal-mode docs at their CURRENT versions).
    await recordUserConsents(row.id, row.role, { context: 'registration' })

    // Still incomplete profile? The client opens the missing-info dialog next.
    return c.json({ success: true, pending: false, consentedAt: now.toISOString() })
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
    const body = await c.req.json()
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
