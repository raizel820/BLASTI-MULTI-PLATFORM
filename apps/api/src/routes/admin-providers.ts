/**
 * @blasti/api — Admin Providers & Templates routes (Task 22)
 *
 * SUPER_ADMIN-only CRUD for the messaging provider configuration and the
 * editable notification templates. Mounted at /api/admin/providers.
 *
 * Channels: SMS (eSMS Africa) · EMAIL (Resend) · WHATSAPP (Meta Cloud API)
 *
 * Routes:
 *   GET   /                            → all channel configs (masked) + registry metadata
 *   PUT   /:channel                    → save channel config (secrets encrypted)
 *   POST  /:channel/test               → channel test — body { to?, mode?: 'connection' | 'otp' | 'message' }:
 *                                          connection (free key probe, no message) · otp (real verification
 *                                          template path) · message (raw free-form test, default)
 *   GET   /:channel/provider-templates → list provider-side templates (WhatsApp Graph)
 *   GET   /templates                   → list app templates (optionally ?channel=&key=)
 *   POST  /templates                   → create a template
 *   PUT   /templates/:id               → update a template
 *   DELETE /templates/:id              → delete a template
 *   POST  /templates/seed              → re-create any missing default templates
 *   POST  /templates/preview           → render a template with sample variables
 *   GET   /verification-mode           → platform verification gate (none|email|phone|both)
 *   PUT   /verification-mode           → persist the platform verification gate
 *   GET   /logs                        → recent SmsLog entries (sms+whatsapp)
 */

import { Hono } from 'hono'
import { z } from 'zod'
import { db } from '@blasti/db'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import { validateBody } from '../lib/validations'
import {
  PROVIDER_REGISTRY,
  CHANNELS,
  type Channel,
} from '../lib/messaging/provider-registry'
import {
  getProviderConfig,
  getProviderConfigMasked,
  saveProviderConfig,
  recordTestResult,
} from '../lib/messaging/provider-config'
import {
  DEV_BYPASS_CODES,
  getVerificationMode,
  getVerificationModeMatrix,
  setVerificationMode,
  setVerificationModeForRole,
  verificationRoleKey,
  type VerificationMode,
  type VerificationRoleKey,
} from '../lib/verification-service'
// 0.6.164 — Fraud Guard settings + registry export (Platform Settings section).
import {
  getFraudGuardSettings,
  setFraudGuardSetting,
  type FraudGuardKey,
} from '../lib/fraud-guard'
import { sendTestEmail, checkEmailConnection } from '../lib/messaging/email-service'
import { sendTestSms, getEsmsBalance } from '../lib/messaging/sms-sender'
import {
  sendTestWhatsApp,
  listWhatsAppTemplates,
  verifyWhatsAppConnection,
} from '../lib/messaging/whatsapp-service'
import {
  ensureDefaultTemplates,
  renderTemplate,
  deliverTemplate,
  applyTemplateVars,
  TEMPLATE_CATALOG,
} from '../lib/messaging/template-service'
import { forBrowserPreview, isFullHtmlDocument, wrapEmailHtml } from '../lib/messaging/email-layout'

const app = new Hono()

function isChannel(value: string): value is Channel {
  return (CHANNELS as string[]).includes(value)
}

// ─── GET / — configs + registry ──────────────────────────────────────────────

app.get('/', async (c) => {
  try {
    await requireAdmin(c)

    const configs = await Promise.all(CHANNELS.map(ch => getProviderConfigMasked(ch)))

    return c.json({
      success: true,
      channels: configs,
      registry: CHANNELS.map(ch => ({
        ...PROVIDER_REGISTRY[ch],
        fields: PROVIDER_REGISTRY[ch].fields.map(f => ({ ...f, help: f.help })),
        extraFields: PROVIDER_REGISTRY[ch].extraFields ?? [],
      })),
      catalog: TEMPLATE_CATALOG,
      devBypass: process.env.NODE_ENV !== 'production' || process.env.VERIFICATION_DEV_BYPASS === 'true',
      devCodes: process.env.NODE_ENV !== 'production' ? { SMS: DEV_BYPASS_CODES.SMS, EMAIL: DEV_BYPASS_CODES.EMAIL } : undefined,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── Verification & Security — platform verification mode ──────────────

/**
 * GET /verification-mode — the mandatory-verification gate, now (0.6.164) a
 * PER-ACCOUNT-TYPE matrix. `mode` = the platform-wide default applied to
 * every account type without an override; `roles` carries each type's
 * override (null = inherit). Modes: 'both' (default) · 'email' · 'phone' ·
 * 'none' — which contacts are mandatory at account creation/login (strict
 * reset rule is INDEPENDENT: password reset only ever uses VERIFIED
 * contacts).
 */
app.get('/verification-mode', async (c) => {
  try {
    await requireAdmin(c)
    const matrix = await getVerificationModeMatrix()
    return c.json({ success: true, mode: matrix.mode, roles: matrix.roles })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

/**
 * PUT /verification-mode — persist the gate. Two shapes:
 *   · { mode }                          → platform-wide default (all types
 *                                         WITHOUT an own override follow it);
 *   · { role, mode|null }               → per-account-type override for
 *                                         role = customer | agency_owner |
 *                                         agency_staff (null clears the
 *                                         override — the type inherits).
 */
app.put('/verification-mode', async (c) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json().catch(() => ({}))
    const VALID_MODES = ['none', 'email', 'phone', 'both']

    // Per-account-type override form.
    if (body?.role) {
      const roleKey = verificationRoleKey(String(body.role))
      if (!roleKey) {
        return c.json({ success: false, error: "role must be 'customer' | 'agency_owner' | 'agency_staff'" }, 400)
      }
      if (body.mode !== null && !VALID_MODES.includes(body.mode)) {
        return c.json({ success: false, error: "mode must be 'none' | 'email' | 'phone' | 'both' | null" }, 400)
      }
      await setVerificationModeForRole(roleKey as VerificationRoleKey, body.mode as VerificationMode | null)
      const matrix = await getVerificationModeMatrix()
      return c.json({ success: true, mode: matrix.mode, roles: matrix.roles })
    }

    // Platform-wide default form.
    const mode = body?.mode as VerificationMode
    if (!VALID_MODES.includes(mode)) {
      return c.json({ success: false, error: "mode must be 'none' | 'email' | 'phone' | 'both'" }, 400)
    }
    await setVerificationMode(mode)
    return c.json({ success: true, mode })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── 0.6.164 — FRAUD GUARD (Platform Settings → Fraud Guard) ─────────────

/**
 * GET /fraud-guard — the five toggles + registry sizes for the settings UI.
 */
app.get('/fraud-guard', async (c) => {
  try {
    await requireAdmin(c)
    const settings = await getFraudGuardSettings()
    let registryCount: number | null = null
    let retiredCodesCount: number | null = null
    try {
      registryCount = await db.consumedFreeTrial.count()
    } catch {
      registryCount = null // pre-migration DB
    }
    try {
      retiredCodesCount = await db.retiredAgencyCode.count()
    } catch {
      retiredCodesCount = null
    }
    return c.json({ success: true, settings, registryCount, retiredCodesCount })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

/**
 * PUT /fraud-guard — { key, enabled }: toggle ONE defense.
 * key = phone_registry | email_normalization | disposable_email |
 *       device_fingerprint | qr_binding
 */
app.put('/fraud-guard', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const body = await c.req.json().catch(() => ({}))
    const key = body?.key as FraudGuardKey
    const enabled = body?.enabled
    const VALID_KEYS: FraudGuardKey[] = ['phone_registry', 'email_normalization', 'disposable_email', 'device_fingerprint', 'qr_binding']
    if (!VALID_KEYS.includes(key)) {
      return c.json({ success: false, error: `key must be one of ${VALID_KEYS.join(' | ')}` }, 400)
    }
    if (typeof enabled !== 'boolean') {
      return c.json({ success: false, error: 'enabled must be a boolean' }, 400)
    }
    await setFraudGuardSetting(key, enabled)
    await db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'FRAUD_GUARD_TOGGLE',
        entityType: 'PLATFORM_SETTING',
        entityId: `fraud.${key}`,
        details: JSON.stringify({ key, enabled }),
      },
    }).catch(() => undefined)
    const settings = await getFraudGuardSettings()
    return c.json({ success: true, settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

/**
 * GET /fraud-guard/export — CSV export of the Persistent Phone Hash
 * Registry (consumed_free_trials) for the admin Data Manager. Hashes only —
 * raw phone numbers were never stored.
 */
app.get('/fraud-guard/export', async (c) => {
  try {
    await requireAdmin(c)
    let rows: Array<Record<string, unknown>> = []
    try {
      rows = await db.consumedFreeTrial.findMany({ orderBy: { createdAt: 'asc' } })
    } catch {
      rows = [] // pre-migration DB → empty export
    }
    const header = 'id,phoneHash,phoneMasked,role,agencyCode,requestIp,deviceFingerprint,androidId,createdAt'
    const lines = rows.map((row) => {
      const values = [
        row.id,
        row.phoneHash,
        row.phoneMasked ?? '',
        row.role ?? '',
        row.agencyCode ?? '',
        row.requestIp ?? '',
        row.deviceFingerprint ?? '',
        row.androidId ?? '',
        row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
      ]
      return values.map((v) => {
        const s = String(v)
        return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
      }).join(',')
    })
    const csv = [header, ...lines].join('\n')
    return new Response(csv, {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=UTF-8',
        'Content-Disposition': `attachment; filename="consumed_free_trials_${new Date().toISOString().slice(0, 10)}.csv"`,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /webhook-urls — URLs to paste into the provider dashboards ────────
//
// Resolves the PUBLIC base of this API so the admin can copy the exact
// webhook URL for each provider:
//   1. PUBLIC_BASE_URL env (production — set once on the VPS)
//   2. CORS_ORIGIN env
//   3. ?origin= hint from the browser (works behind preview gateways)
//   4. the request's own origin (dev fallback)
// Also reports which enforcement secrets are configured, so the UI can badge
// each channel's webhook with "signature enforced" / "open (no secret)".

app.get('/webhook-urls', async (c) => {
  try {
    await requireAdmin(c)

    const explicit = (process.env.PUBLIC_BASE_URL || process.env.CORS_ORIGIN || '').replace(/\/+$/, '')
    const originHint = c.req.query('origin') || ''
    const requestOrigin = new URL(c.req.url).origin
    const base =
      (explicit && /^https?:\/\//i.test(explicit) && explicit) ||
      (/^https?:\/\//i.test(originHint) ? originHint.replace(/\/+$/, '') : '') ||
      requestOrigin

    const [smsCfg, waCfg] = await Promise.all([getProviderConfig('SMS'), getProviderConfig('WHATSAPP')])

    return c.json({
      success: true,
      baseUrl: base,
      resolvedFrom: explicit ? 'env' : originHint ? 'origin-hint' : 'request',
      urls: {
        SMS: { url: `${base}/api/webhooks/esms`, signatureEnforced: !!smsCfg?.extra?.webhookSigningSecret },
        WHATSAPP: {
          url: `${base}/api/webhooks/whatsapp`,
          verifyTokenConfigured: !!waCfg?.extra?.webhookVerifyToken,
          signatureEnforced: !!waCfg?.extra?.metaAppSecret,
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /:channel/provider-templates — provider-side templates ─────────────

app.get('/:channel/provider-templates', async (c) => {
  try {
    await requireAdmin(c)
    const channel = c.req.param('channel')

    if (channel === 'WHATSAPP') {
      const r = await listWhatsAppTemplates()
      return c.json({
        success: r.success,
        error: r.error,
        templates: r.templates.filter(t => t.status === 'APPROVED'),
      })
    }
    // Resend and eSMS Africa have no server-side template gallery:
    // app-side templates are THE templates for those channels.
    return c.json({
      success: true,
      templates: [],
      note: channel === 'EMAIL'
        ? 'Resend has no server-side template gallery — manage email templates in the Templates tab (they are delivered through the Resend /emails endpoint).'
        : 'eSMS Africa has no server-side template gallery — manage SMS templates in the Templates tab.',
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── Templates CRUD ──────────────────────────────────────────────────────────

const templateSchema = z.object({
  key: z.string().min(1).max(64),
  channel: z.enum(['EMAIL', 'SMS', 'WHATSAPP']),
  language: z.enum(['ar', 'fr', 'en']).default('en'),
  name: z.string().min(1).max(120),
  subject: z.string().max(200).optional().nullable(),
  body: z.string().min(1).max(4000),
  htmlBody: z.string().max(20000).optional().nullable(),
  variables: z.array(z.string().max(40)).optional(),
  useProviderTemplate: z.boolean().optional(),
  providerTemplateId: z.string().max(120).optional().nullable(),
  providerTemplateLang: z.string().max(20).optional().nullable(),
  enabled: z.boolean().optional(),
})

app.get('/templates', async (c) => {
  try {
    await requireAdmin(c)
    await ensureDefaultTemplates()

    const channel = c.req.query('channel')
    const key = c.req.query('key')
    const templates = await db.notificationTemplate.findMany({
      where: {
        ...(channel && isChannel(channel) ? { channel } : {}),
        ...(key ? { key } : {}),
      },
      orderBy: [{ key: 'asc' }, { channel: 'asc' }, { language: 'asc' }],
    })
    return c.json({ success: true, templates, catalog: TEMPLATE_CATALOG })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.post('/templates', async (c) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json()
    const validation = validateBody(templateSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }
    const d = validation.data
    const template = await db.notificationTemplate.upsert({
      where: { key_channel_language: { key: d.key, channel: d.channel, language: d.language } },
      create: {
        key: d.key,
        channel: d.channel,
        language: d.language,
        name: d.name,
        subject: d.subject ?? null,
        body: d.body,
        htmlBody: d.htmlBody ?? null,
        variables: JSON.stringify(d.variables ?? []),
        useProviderTemplate: d.useProviderTemplate ?? false,
        providerTemplateId: d.providerTemplateId ?? null,
        providerTemplateLang: d.providerTemplateLang ?? null,
        enabled: d.enabled ?? true,
      },
      update: {
        name: d.name,
        subject: d.subject ?? null,
        body: d.body,
        htmlBody: d.htmlBody ?? null,
        variables: JSON.stringify(d.variables ?? []),
        useProviderTemplate: d.useProviderTemplate ?? false,
        providerTemplateId: d.providerTemplateId ?? null,
        providerTemplateLang: d.providerTemplateLang ?? null,
        enabled: d.enabled ?? true,
      },
    })
    return c.json({ success: true, template }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.put('/templates/:id', async (c) => {
  try {
    await requireAdmin(c)
    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(templateSchema.partial(), body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }
    const d = validation.data
    const existing = await db.notificationTemplate.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ success: false, error: 'Template not found' }, 404)
    }
    const template = await db.notificationTemplate.update({
      where: { id },
      data: {
        name: d.name ?? undefined,
        subject: d.subject !== undefined ? d.subject : undefined,
        body: d.body ?? undefined,
        htmlBody: d.htmlBody !== undefined ? d.htmlBody : undefined,
        variables: d.variables ? JSON.stringify(d.variables) : undefined,
        useProviderTemplate: d.useProviderTemplate ?? undefined,
        providerTemplateId: d.providerTemplateId !== undefined ? d.providerTemplateId : undefined,
        providerTemplateLang: d.providerTemplateLang !== undefined ? d.providerTemplateLang : undefined,
        enabled: d.enabled ?? undefined,
      },
    })
    return c.json({ success: true, template })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.delete('/templates/:id', async (c) => {
  try {
    await requireAdmin(c)
    const id = c.req.param('id')
    const existing = await db.notificationTemplate.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ success: false, error: 'Template not found' }, 404)
    }
    await db.notificationTemplate.delete({ where: { id } })
    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.post('/templates/seed', async (c) => {
  try {
    await requireAdmin(c)
    await ensureDefaultTemplates()
    const count = await db.notificationTemplate.count()
    return c.json({ success: true, message: 'Defaults ensured', totalTemplates: count })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

const previewSchema = z.object({
  key: z.string().min(1),
  channel: z.enum(['EMAIL', 'SMS', 'WHATSAPP']),
  language: z.enum(['ar', 'fr', 'en']).default('en'),
  vars: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  /**
   * Unsaved editor draft — when present the preview renders THESE values
   * (WYSIWYG: the admin sees exactly what will be sent before saving).
   * Missing fields fall back to the saved template row.
   */
  draft: z.object({
    subject: z.string().max(200).optional(),
    body: z.string().max(4000).optional(),
    htmlBody: z.string().max(20000).optional(),
  }).optional(),
})

app.post('/templates/preview', async (c) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json()
    const validation = validateBody(previewSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }
    const { key, channel, language, vars, draft } = validation.data
    const rendered = await renderTemplate(key, channel, language, vars ?? {})
    if (!rendered && !draft) {
      return c.json({ success: false, error: 'Template missing or disabled' }, 404)
    }

    // Draft overrides (unsaved editor content win — WYSIWYG preview).
    // Variables are substituted into draft values too, so the admin sees the
    // final rendered message exactly as the customer will receive it.
    const varsMap = vars ?? {}
    const subject = draft?.subject !== undefined ? applyTemplateVars(draft.subject, varsMap) : rendered?.subject ?? null
    const text = draft?.body !== undefined ? applyTemplateVars(draft.body, varsMap) : rendered?.text ?? ''
    let html = draft?.htmlBody !== undefined
      ? (draft.htmlBody ? applyTemplateVars(draft.htmlBody, varsMap) : null)
      : rendered?.html ?? null

    // Apply the SAME professional branded layout used at delivery time so the
    // preview shows the final look (app logo header + agency-style footer).
    if (channel === 'EMAIL' && html && !isFullHtmlDocument(html)) {
      html = wrapEmailHtml({ bodyHtml: html, language })
    }

    // 0.6.131 — the delivered email references the logo as a MIME cid:
    // attachment, which a BROWSER cannot resolve — the preview iframe used to
    // show an EMPTY PLACEHOLDER in the header. Swap cid: → data-URI of the
    // real logo.png for preview rendering only (the send path is untouched).
    if (html) {
      html = forBrowserPreview(html)
    }

    return c.json({
      success: true,
      rendered: {
        subject,
        text,
        html,
        useProviderTemplate: rendered?.useProviderTemplate ?? false,
        providerTemplateId: rendered?.providerTemplateId ?? null,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /logs — recent outbound messages ────────────────────────────────────

app.get('/logs', async (c) => {
  try {
    await requireAdmin(c)
    const limit = Math.min(Number(c.req.query('limit') || 20), 100)
    const logs = await db.smsLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true, userId: true, phoneNumber: true, message: true,
        status: true, provider: true, errorMessage: true, createdAt: true,
      },
    })
    return c.json({ success: true, logs })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── PUT /:channel — save config ─────────────────────────────────────────────

const saveConfigSchema = z.object({
  enabled: z.boolean().optional(),
  apiKey: z.string().max(512).optional(),
  apiKeyIsMasked: z.boolean().optional(),
  senderId: z.string().max(120).optional(),
  phoneNumberId: z.string().max(64).optional(),
  accountId: z.string().max(64).optional(),
  apiUrl: z.string().max(256).optional(),
  extra: z.record(z.string(), z.string().max(512).optional()).optional(),
})

app.put('/:channel', async (c) => {
  try {
    await requireAdmin(c)
    const channel = c.req.param('channel')
    if (!isChannel(channel)) {
      return c.json({ success: false, error: `Invalid channel. Allowed: ${CHANNELS.join(', ')}` }, 400)
    }

    const body = await c.req.json()
    const validation = validateBody(saveConfigSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }
    const data = validation.data

    const saved = await saveProviderConfig({
      channel,
      enabled: data.enabled,
      apiKey: data.apiKey,
      apiKeyIsMasked: data.apiKeyIsMasked,
      senderId: data.senderId,
      phoneNumberId: data.phoneNumberId,
      accountId: data.accountId,
      apiUrl: data.apiUrl,
      extra: data.extra as Record<string, string | undefined>,
    })

    // Sender ID sanity (SMS alphanumeric sender max 11 chars)
    if (channel === 'SMS' && saved.senderId && saved.senderId.length > 11) {
      await recordTestResult(channel, false, 'Sender ID must be 11 characters or fewer')
      return c.json({ success: false, error: 'Sender ID must be 11 characters or fewer' }, 400)
    }

    return c.json({ success: true, config: await getProviderConfigMasked(channel) })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── POST /:channel/test — connection / OTP / message test ──────────────────

type TestMode = 'connection' | 'otp' | 'message'

app.post('/:channel/test', async (c) => {
  try {
    await requireAdmin(c)
    const channel = c.req.param('channel')
    if (!isChannel(channel)) {
      return c.json({ success: false, error: `Invalid channel. Allowed: ${CHANNELS.join(', ')}` }, 400)
    }

    const body = await c.req.json().catch(() => ({}))
    const { to, mode } = body as { to?: string; mode?: string }
    if (mode !== undefined && mode !== 'connection' && mode !== 'otp' && mode !== 'message') {
      return c.json({ success: false, error: "Invalid mode. Allowed: 'connection' (free probe) | 'otp' | 'message'" }, 400)
    }
    const testMode: TestMode = mode ?? 'message'

    // ── mode='connection' — FREE probe: validates the stored credentials reach
    //    the provider without sending any message. Works with an empty target. ──
    if (testMode === 'connection') {
      let probe: { ok: boolean; error?: string; responseRaw?: string; details?: Record<string, unknown> }
      if (channel === 'SMS') probe = await getEsmsBalance()
      else if (channel === 'EMAIL') probe = await checkEmailConnection()
      else probe = await verifyWhatsAppConnection()

      await recordTestResult(channel, probe.ok, probe.error)
      return c.json({
        success: probe.ok,
        error: probe.error,
        responseRaw: probe.responseRaw,
        details: probe.details,
      })
    }

    if (!to) {
      return c.json({ success: false, error: 'Test recipient (to) is required' }, 400)
    }

    // ── mode='otp' — real end-to-end test of the verification path: sends the
    //    ACTUAL template used at signup (verify_phone / verify_email) with a
    //    sample code to the test target. ──
    if (testMode === 'otp') {
      const templateKey = channel === 'EMAIL' ? 'verify_email' : 'verify_phone'
      const vars = channel === 'EMAIL'
        ? { fullName: 'BLASTI Test', code: '87654321', expiryMinutes: 10 }
        : { fullName: 'BLASTI Test', code: '654321', expiryMinutes: 10 }
      const delivered = await deliverTemplate({ key: templateKey, channel, target: to, language: 'ar', vars })

      await recordTestResult(channel, delivered.success, delivered.error)
      return c.json({
        success: delivered.success,
        error: delivered.error,
        responseRaw: delivered.responseRaw,
        providerMessageId: delivered.providerMessageId,
        details: { mode: 'otp', templateKey, deliveredVia: delivered.deliveredVia },
      })
    }

    // ── mode='message' (default) — raw free-form test message (unchanged) ──
    let result: { success: boolean; error?: string; responseRaw?: string; providerMessageId?: string }
    if (channel === 'EMAIL') result = await sendTestEmail(to)
    else if (channel === 'SMS') result = await sendTestSms(to)
    else result = await sendTestWhatsApp(to)

    return c.json({ success: result.success, error: result.error, responseRaw: result.responseRaw, providerMessageId: result.providerMessageId })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

export const adminProviderRoutes = app
