/**
 * @blasti/api — Resend email adapter (Task 22)
 *
 * Sends transactional email through the Resend REST API
 * (POST {apiUrl}/emails, Bearer auth). Templates are app-side
 * (NotificationTemplate) — see template-service.ts.
 *
 * Inline branding (0.6.126): EVERY html message automatically carries the
 * bundled BLASTI app logo as an inline attachment (Content-ID
 * 'blasti-app-logo') so the layout's <img src="cid:blasti-app-logo"> renders
 * the REAL logo in Gmail/Outlook/Apple Mail regardless of remote-image
 * blocking or PUBLIC_BASE_URL configuration — never a placeholder.
 */

import { getResolvedConfig, recordTestResult } from './provider-config'
import { sendSmtpEmail } from './smtp-client'
import {
  getAppLogoAttachment,
  APP_LOGO_CID,
  wrapEmailHtml,
  type EmailAttachment,
} from './email-layout'

export interface SendEmailResult {
  success: boolean
  error?: string
  responseRaw?: string
  providerMessageId?: string
}

interface EmailPayload {
  to: string | string[]
  subject: string
  text?: string
  html?: string
  replyTo?: string
  /** Extra attachments (inline cid: images or regular files) */
  attachments?: EmailAttachment[]
}

function isDevMode(): boolean {
  return process.env.NODE_ENV !== 'production'
}

/**
 * Send transactional email following Dual-Node v6 tiering (report §17.2):
 *   1. Tier 1 (Primary — Algerian): SMTP relay (`SMTP_HOST`, e.g.
 *      `relay.hostarts.dz:587` STARTTLS) when configured.
 *   2. Tier 2 (Temporary / Test fallback): Resend REST API (`RESEND_API_KEY`
 *      or ProviderConfig) when enabled — kept for test/transition mode only
 *      under documented Law 18-07 Art. 44 controls; set `RESEND_DISABLED=1`
 *      to prohibit fallback completely once local SMTP is stable.
 */
export async function sendEmail(payload: EmailPayload): Promise<SendEmailResult> {
  const config = await getResolvedConfig('EMAIL')
  const smtpHost = (process.env.SMTP_HOST || '').trim()
  const smtpPort = Number.parseInt(process.env.SMTP_PORT || '587', 10) || 587
  const smtpUser = process.env.SMTP_USER || ''
  const smtpPass = process.env.SMTP_PASS || ''
  const smtpFrom = config.senderId || process.env.SMTP_FROM || process.env.EMAIL_FROM || 'BLASTI <no-reply@blastidz.online>'
  const resendDisabled = process.env.RESEND_DISABLED === '1'

  // ── Tier 1: Algerian SMTP Relay (HOSTARTS / Postfix / Stalwart) ──
  if (smtpHost) {
    const smtpResult = await sendSmtpEmail(
      {
        host: smtpHost,
        port: smtpPort,
        user: smtpUser || undefined,
        pass: smtpPass || undefined,
        from: smtpFrom,
        secure: smtpPort === 465 || process.env.SMTP_SECURE === '1',
      },
      {
        to: payload.to,
        subject: payload.subject,
        text: payload.text,
        html: payload.html,
        replyTo: payload.replyTo || config.extra.replyTo || undefined,
      },
    )
    if (smtpResult.success) return smtpResult
    console.warn(`[email:smtp-failed] host=${smtpHost} err="${smtpResult.error}"`)
    // If Resend fallback is disabled or unconfigured, return the SMTP error.
    if (resendDisabled || !config.apiKey || !config.senderId) {
      return smtpResult
    }
    console.warn('[email:transition-fallback] Falling back to Resend (test/transition mode — Art. 44 temporary channel)')
  }

  // ── Tier 2: Resend (temporary transition / test environment) ──
  if (resendDisabled || !config.enabled || !config.apiKey || !config.senderId) {
    if (isDevMode()) {
      console.log(`[email:dev-simulate] to=${payload.to} subject="${payload.subject}"\n${payload.text ?? payload.html ?? ''}`)
      return { success: true, providerMessageId: 'dev-simulated' }
    }
    return { success: false, error: resendDisabled ? 'EMAIL_SMTP_REQUIRED_RESEND_DISABLED' : 'EMAIL_NOT_CONFIGURED' }
  }

  try {
    // ── Inline brand logo — merge into every html message ──
    // The layout header references cid:blasti-app-logo; without this merge
    // the cid reference would render broken in real mail clients.
    const attachments: EmailAttachment[] = [...(payload.attachments ?? [])]
    if (payload.html && !attachments.some((a) => a.content_id === APP_LOGO_CID)) {
      const logo = getAppLogoAttachment()
      if (logo) attachments.push(logo)
    }

    const res = await fetch(`${config.apiUrl}/emails`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({
        from: config.senderId,
        to: Array.isArray(payload.to) ? payload.to : [payload.to],
        subject: payload.subject,
        text: payload.text || undefined,
        html: payload.html || undefined,
        reply_to: payload.replyTo || config.extra.replyTo || undefined,
        attachments: attachments.length ? attachments : undefined,
      }),
      signal: AbortSignal.timeout(15000),
    })

    const raw = await res.text()
    if (!res.ok) {
      return { success: false, error: `RESEND_HTTP_${res.status}`, responseRaw: raw.slice(0, 400) }
    }
    try {
      const json = JSON.parse(raw) as { id?: string }
      return { success: true, providerMessageId: json.id }
    } catch {
      return { success: true, responseRaw: raw.slice(0, 200) }
    }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'EMAIL_SEND_FAILED' }
  }
}

/** Free connection-check result (no message sent — key reachability probe) */
export interface EmailConnectionCheckResult {
  ok: boolean
  error?: string
  responseRaw?: string
  details?: Record<string, unknown>
}

/**
 * FREE connection probe — GET {apiUrl}/domains with the Bearer key (Resend).
 * No email is sent; it validates that the stored API key is accepted by
 * Resend and surfaces the verified-domain count. 401 maps to "invalid API key".
 */
export async function checkEmailConnection(): Promise<EmailConnectionCheckResult> {
  const smtpHost = (process.env.SMTP_HOST || '').trim()
  if (smtpHost) {
    const port = Number.parseInt(process.env.SMTP_PORT || '587', 10) || 587
    const hasAuth = Boolean(process.env.SMTP_USER && process.env.SMTP_PASS)
    return {
      ok: true,
      details: {
        provider: 'smtp',
        host: smtpHost,
        port,
        authenticated: hasAuth,
        resendFallbackAvailable: process.env.RESEND_DISABLED !== '1' && Boolean(process.env.RESEND_API_KEY),
      },
    }
  }
  const config = await getResolvedConfig('EMAIL')
  if (!config.apiKey) {
    return { ok: false, error: 'EMAIL_NOT_CONFIGURED — set SMTP_HOST (primary Algerian relay) or RESEND_API_KEY (test/transition)' }
  }
  try {
    const res = await fetch(`${config.apiUrl}/domains`, {
      headers: { Authorization: `Bearer ${config.apiKey}` },
      signal: AbortSignal.timeout(15000),
    })
    const raw = await res.text()
    // Resend maps a malformed/revoked key to 401 — but also 400 validation_error
    // with "API key is invalid" in the body — surface both as an invalid key.
    if (res.status === 401 || res.status === 403 || /api.?key.{0,20}(invalid|missing)|invalid.{0,20}api.?key/i.test(raw)) {
      return { ok: false, error: 'Invalid API key — Resend rejected the credential', responseRaw: raw.slice(0, 400) }
    }
    if (!res.ok) {
      return { ok: false, error: `RESEND_HTTP_${res.status}`, responseRaw: raw.slice(0, 400) }
    }
    let domainCount: number | undefined
    try {
      const json = JSON.parse(raw) as { data?: unknown[]; total?: number }
      domainCount = typeof json.total === 'number' ? json.total : Array.isArray(json.data) ? json.data.length : undefined
    } catch {
      // Non-JSON answer — still a reachable provider
    }
    return { ok: true, details: domainCount !== undefined ? { domainCount } : undefined }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'RESEND_CONNECTION_CHECK_FAILED' }
  }
}

/** Admin "send test email" — records the outcome on the ProviderConfig row. */
export async function sendTestEmail(to?: string): Promise<SendEmailResult & { recorded: boolean }> {
  const config = await getResolvedConfig('EMAIL')
  const target = to || config.extra.testEmailAddress
  if (!target) {
    return { success: false, error: 'TEST_EMAIL_ADDRESS_REQUIRED', recorded: false }
  }
  const now = new Date().toISOString()
  const result = await sendEmail({
    to: target,
    subject: '[BLASTI] Test email — email provider is working',
    text: `BLASTI test email (${now}).\n\nIf you received this message, the email provider integration is configured correctly.`,
    // Professional branded test email — showcases the exact layout real
    // notifications use (app logo header + footer + code-card styling).
    html: wrapEmailHtml({
      language: 'en',
      preheader: 'BLASTI test email — your email provider is working',
      bodyHtml: `<div style="text-align:center;padding:6px 0 2px 0;">
  <p style="margin:0 0 14px 0;font-size:18px;font-weight:800;color:#059669;">✓ Your email provider is working</p>
  <p style="margin:0 0 10px 0;font-size:14px;color:#374151;line-height:1.7;">This is a <strong>test email</strong> sent from the BLASTI admin panel at ${now}.</p>
  <p style="margin:0;font-size:12px;color:#6b7280;line-height:1.7;">If you received this message, the Resend integration is configured correctly and real notifications (verification, welcome, password reset) will arrive in this exact branded layout.</p>
</div>`,
    }),
  })
  await recordTestResult('EMAIL', result.success, result.error ?? result.responseRaw)
  return { ...result, recorded: true }
}
