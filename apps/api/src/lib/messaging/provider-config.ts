/**
 * @blasti/api — ProviderConfig service (Task 22)
 *
 * Loads/saves per-channel provider configuration with AES-encrypted secrets.
 * All provider services (email/sms/whatsapp) read their credentials through
 * here; the admin providers API writes through here.
 */

import { db } from '@blasti/db'
import { encrypt, decrypt, isEncryptedEnvelope } from '../encryption'
import { PROVIDER_REGISTRY, type Channel } from './provider-registry'

export interface ResolvedProviderConfig {
  id: string
  channel: Channel
  provider: string
  enabled: boolean
  apiKey: string
  /** false when the STORED secret is an encrypted envelope that no longer
   *  decrypts with the current ENCRYPTION_KEY (secret rotated / DB restored
   *  elsewhere). The unreadable ciphertext must NEVER be sent to the provider
   *  as a credential — services surface a precise "re-enter and save" error
   *  instead of the provider's generic 401 "invalid key". */
  apiKeyReadable: boolean
  senderId: string
  phoneNumberId: string
  accountId: string
  apiUrl: string
  extra: Record<string, string>
}

/** Shape of OUR own encrypted envelopes (lib/encryption.ts — v2 GCM or legacy v1 CBC). */
function looksLikeEncryptedEnvelope(value: string): boolean {
  return isEncryptedEnvelope(value)
}

/** extraConfig keys that must be encrypted at rest */
const EXTRA_SECRET_KEYS = new Set(['webhookVerifyToken', 'webhookSigningSecret', 'metaAppSecret'])

function maskSecret(value: string): string {
  if (!value) return ''
  if (value.length <= 8) return '••••••••'
  return value.slice(0, 4) + '••••••••' + value.slice(-4)
}

export function maskApiKey(value: string): string {
  return maskSecret(value)
}

/**
 * Get the raw config row (decrypted) for a channel. Returns null when the
 * channel has never been configured.
 */
export async function getProviderConfig(channel: Channel): Promise<ResolvedProviderConfig | null> {
  const row = await db.providerConfig.findUnique({ where: { channel } })
  if (!row) return null

  let extra: Record<string, string> = {}
  try {
    extra = JSON.parse(row.extraConfig || '{}')
  } catch {
    extra = {}
  }
  for (const key of Object.keys(extra)) {
    if (EXTRA_SECRET_KEYS.has(key) && extra[key]) {
      try {
        extra[key] = decrypt(extra[key])
      } catch {
        // Value was stored unencrypted (or key rotation) — keep as-is
      }
    }
  }

  let apiKey = row.apiKey
  let apiKeyReadable = true
  if (apiKey) {
    try {
      apiKey = decrypt(apiKey)
    } catch {
      if (looksLikeEncryptedEnvelope(apiKey)) {
        // Encrypted with a DIFFERENT/rotated ENCRYPTION_KEY — unreadable.
        // Blank it out so no service ever sends ciphertext as a credential.
        apiKey = ''
        apiKeyReadable = false
      }
      // else: legacy plaintext key — keep as-is
    }
  }

  return {
    id: row.id,
    channel,
    provider: row.provider,
    enabled: row.enabled,
    apiKey,
    apiKeyReadable,
    senderId: row.senderId,
    phoneNumberId: row.phoneNumberId,
    accountId: row.accountId,
    apiUrl: row.apiUrl,
    extra,
  }
}

/**
 * Get config with defaults applied (registry defaults) — what the services use.
 * When the channel was never configured, falls back to env vars.
 */
export async function getResolvedConfig(channel: Channel): Promise<ResolvedProviderConfig> {
  const registry = PROVIDER_REGISTRY[channel]
  const stored = await getProviderConfig(channel)

  const useSmsPro =
    (process.env.SMS_PROVIDER || '').toUpperCase() === 'SMS_PRO_PLUS' ||
    Boolean(process.env.SMS_PRO_API_KEY)
  const useSmtp = Boolean(process.env.SMTP_HOST)

  const envKey: Record<Channel, string | undefined> = {
    EMAIL: process.env.RESEND_API_KEY,
    SMS: useSmsPro ? process.env.SMS_PRO_API_KEY : process.env.ESMS_AFRICA_API_KEY,
    WHATSAPP: process.env.WHATSAPP_ACCESS_TOKEN,
  }

  const resolvedProvider =
    channel === 'SMS' && useSmsPro && (!stored?.apiKey || stored.provider === 'sms_pro_plus')
      ? 'sms_pro_plus'
      : channel === 'EMAIL' && useSmtp && (!stored?.apiKey || stored.provider === 'hostarts_smtp')
        ? 'hostarts_smtp'
        : (stored?.provider ?? registry.id)

  const resolvedApiUrl =
    channel === 'SMS' && resolvedProvider === 'sms_pro_plus'
      ? (process.env.SMS_PRO_API_BASE || stored?.apiUrl || 'https://sms.netbeopen.dz/api/v1')
      : (stored?.apiUrl || registry.defaultApiUrl)

  return {
    id: stored?.id ?? '',
    channel,
    provider: resolvedProvider,
    enabled: stored?.enabled ?? (channel === 'SMS' ? Boolean(envKey.SMS) : channel === 'EMAIL' ? (useSmtp || Boolean(envKey.EMAIL)) : false),
    apiKey: stored?.apiKey || envKey[channel] || '',
    apiKeyReadable: stored ? stored.apiKeyReadable || !stored.apiKey : true,
    senderId: stored?.senderId || (channel === 'EMAIL' ? (process.env.SMTP_FROM || process.env.EMAIL_FROM || '') : (channel === 'SMS' ? (process.env.SMS_SENDER_ID || 'BLASTI') : '')),
    phoneNumberId: stored?.phoneNumberId || '',
    accountId: stored?.accountId || '',
    apiUrl: resolvedApiUrl,
    extra: stored?.extra ?? {},
  }
}

export interface SaveProviderConfigInput {
  channel: Channel
  enabled?: boolean
  apiKey?: string
  senderId?: string
  phoneNumberId?: string
  accountId?: string
  apiUrl?: string
  extra?: Record<string, string | undefined>
  /** true when apiKey is a masked value that must NOT overwrite the stored secret */
  apiKeyIsMasked?: boolean
}

export async function saveProviderConfig(input: SaveProviderConfigInput): Promise<ResolvedProviderConfig> {
  const registry = PROVIDER_REGISTRY[input.channel]

  // Merge extras: existing row extras + incoming (undefined removes a key)
  const existing = await getProviderConfig(input.channel)
  const extra: Record<string, string> = { ...(existing?.extra ?? {}) }
  for (const [key, value] of Object.entries(input.extra ?? {})) {
    if (value === undefined) delete extra[key]
    else extra[key] = value
  }
  // Encrypt secret extras
  const extraPersisted: Record<string, string> = {}
  for (const [key, value] of Object.entries(extra)) {
    extraPersisted[key] = EXTRA_SECRET_KEYS.has(key) && value ? encrypt(value) : value
  }

  const data = {
    channel: input.channel,
    provider: registry.id,
    enabled: input.enabled ?? existing?.enabled ?? false,
    // Empty/masked apiKey keeps the stored value
    apiKey: input.apiKey && !input.apiKeyIsMasked ? encrypt(input.apiKey) : (existing?.id ? undefined : ''),
    senderId: input.senderId ?? existing?.senderId ?? '',
    phoneNumberId: input.phoneNumberId ?? existing?.phoneNumberId ?? '',
    accountId: input.accountId ?? existing?.accountId ?? '',
    apiUrl: input.apiUrl || registry.defaultApiUrl,
    extraConfig: JSON.stringify(extraPersisted),
  }

  await db.providerConfig.upsert({
    where: { channel: input.channel },
    create: data as never,
    update: data as never,
  })

  const resolved = await getProviderConfig(input.channel)
  return resolved as ResolvedProviderConfig
}

/** Admin-facing masked view of a channel config */
export async function getProviderConfigMasked(channel: Channel) {
  const row = await db.providerConfig.findUnique({ where: { channel } })
  const resolved = await getProviderConfig(channel)

  let extraMasked: Record<string, string> = {}
  try {
    extraMasked = JSON.parse(row?.extraConfig || '{}')
  } catch {
    extraMasked = {}
  }
  for (const key of Object.keys(extraMasked)) {
    if (EXTRA_SECRET_KEYS.has(key) && extraMasked[key]) extraMasked[key] = maskSecret('xxxxxxxx')
  }

  return {
    channel,
    provider: resolved?.provider ?? PROVIDER_REGISTRY[channel].id,
    enabled: resolved?.enabled ?? false,
    apiKey: resolved?.apiKey ? maskApiKey(resolved.apiKey) : '',
    hasApiKey: Boolean(resolved?.apiKey),
    apiKeyUnreadable: resolved?.apiKeyReadable === false,
    senderId: resolved?.senderId ?? '',
    phoneNumberId: resolved?.phoneNumberId ?? '',
    accountId: resolved?.accountId ?? '',
    apiUrl: resolved?.apiUrl ?? PROVIDER_REGISTRY[channel].defaultApiUrl,
    extra: extraMasked,
    lastTestAt: row?.lastTestAt ?? null,
    lastTestOk: row?.lastTestOk ?? null,
    lastTestError: row?.lastTestError ?? null,
    configured: Boolean(resolved?.apiKey),
  }
}

export async function recordTestResult(channel: Channel, ok: boolean, error?: string) {
  await db.providerConfig.updateMany({
    where: { channel },
    data: { lastTestAt: new Date(), lastTestOk: ok, lastTestError: ok ? null : (error || 'Unknown error').slice(0, 400) },
  })
}
