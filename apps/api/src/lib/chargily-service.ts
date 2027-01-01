/**
 * @blasti/api — Chargily Payment Service
 *
 * Integrates with Chargily Pay API v2 for Algerian payment processing
 * (EDAHABIA of Algérie Poste + CIB of SATIM).
 * Supports checkout session creation, webhook verification, status queries
 * and balance retrieval (key validation).
 *
 * Documentation: https://dev.chargily.com/pay-v2/introduction
 *
 * Configuration (via config-manager — set by the SUPER ADMIN in
 * Platform Settings → Payment Engine, NO server env restart needed):
 *   chargily_api_key     — API key for Chargily (payment category, encrypted)
 *   chargily_secret_key  — Secret key for webhook HMAC verification (payment category, encrypted)
 *   chargily_mode        — "sandbox" or "live" (payment category)
 *
 * Chargily uses DZD (Algerian Dinar) as the default currency.
 * AMOUNTS ARE MAJOR UNITS (DZD, NOT centimes): Pay v2 checkout creation takes
 * the amount exactly as displayed (amount: 1200 → a "1 200,00 DZD" checkout
 * page). The old ×100 "centimes" conversion made every hosted checkout show
 * 100× the intended price (field report Oct 2026: a 1,200 DZD SMS pack opened
 * as "120 000 DZD"). The balance-endpoint unit is unrelated and untouched.
 *
 * IMPORTANT (2025 API contract): POST /checkouts no longer accepts a nested
 * `customer` object — only `customer_id`, referencing a customer created
 * beforehand via POST /customers. Sending the old nested object makes the
 * gateway answer 422 and reject the WHOLE checkout (the balance probe keeps
 * working, which is why the keys test fine but agency payments failed).
 *
 * Optional env overrides (mainly for testing):
 *   CHARGILY_API_URL   — overrides the live-mode base URL
 *   CHARGILY_TEST_URL  — overrides the sandbox-mode base URL
 */

import { getConfig } from './config-manager'
import { createHmac, timingSafeEqual } from 'crypto'

// ─── Constants ──────────────────────────────────────────────────────────────

const CHARGILY_BASE_URL = process.env.CHARGILY_API_URL || 'https://pay.chargily.net/api/v2'
const CHARGILY_TEST_URL = process.env.CHARGILY_TEST_URL || 'https://pay.chargily.net/test/api/v2'

// ─── Helpers ────────────────────────────────────────────────────────────────

async function getBaseUrl(): Promise<string> {
  const mode = await getConfig('chargily_mode')
  return mode === 'live' ? CHARGILY_BASE_URL : CHARGILY_TEST_URL
}

/**
 * Chargily Pay v2 key model (https://dev.chargily.com/pay-v2/introduction):
 *   • SECRET key (…_sk_…) — authenticates EVERY server-side API call
 *     (Bearer token) AND signs the webhook payloads (HMAC-SHA256).
 *   • PUBLIC key (…_pk_…) — client-side only. The Pay v2 REST API ALWAYS
 *     answers 401 "Unauthenticated" to it (verified against the live API).
 *
 * The Chargily dashboard shows both keys side by side, so it is easy to
 * paste the public key into the wrong field. Instead of trusting the field
 * names, we simply use whichever stored value is a real SECRET key — the
 * integration then works no matter which field the admin pasted it into.
 */
/**
 * Classify a Chargily key WITHOUT ever exposing its secret characters.
 * Pay v2 key prefixes: `test_pk_`, `test_sk_`, `live_pk_`, `live_sk_` (plus legacy `pk_` / `sk_`).
 */
export interface ChargilyKeyMeta {
  prefix: string
  kind: 'secret' | 'public' | 'masked' | 'empty' | 'invalid'
  mode: 'sandbox' | 'live' | null
  length: number
}

export function classifyChargilyKey(key: string | null | undefined): ChargilyKeyMeta {
  if (!key || !key.trim()) {
    return { prefix: '', kind: 'empty', mode: null, length: 0 }
  }
  const trimmed = key.trim()
  if (trimmed.includes('••••') || trimmed.includes('***')) {
    return { prefix: 'masked', kind: 'masked', mode: null, length: trimmed.length }
  }
  if (/\s/.test(trimmed)) {
    return { prefix: 'whitespace', kind: 'invalid', mode: null, length: trimmed.length }
  }
  if (trimmed.startsWith('test_sk_')) return { prefix: 'test_sk_', kind: 'secret', mode: 'sandbox', length: trimmed.length }
  if (trimmed.startsWith('live_sk_')) return { prefix: 'live_sk_', kind: 'secret', mode: 'live', length: trimmed.length }
  if (trimmed.startsWith('test_pk_')) return { prefix: 'test_pk_', kind: 'public', mode: 'sandbox', length: trimmed.length }
  if (trimmed.startsWith('live_pk_')) return { prefix: 'live_pk_', kind: 'public', mode: 'live', length: trimmed.length }
  if (trimmed.startsWith('sk_')) return { prefix: 'sk_', kind: 'secret', mode: null, length: trimmed.length }
  if (trimmed.startsWith('pk_')) return { prefix: 'pk_', kind: 'public', mode: null, length: trimmed.length }
  // Legacy fallback: base62 bodies never contain '_'
  if (trimmed.includes('pk_')) return { prefix: 'pk_', kind: 'public', mode: null, length: trimmed.length }
  if (trimmed.includes('sk_')) return { prefix: 'sk_', kind: 'secret', mode: null, length: trimmed.length }
  return { prefix: 'other', kind: 'invalid', mode: null, length: trimmed.length }
}

function isUsableSecretValue(key: string | null | undefined): key is string {
  return classifyChargilyKey(key).kind === 'secret'
}

/**
 * In-memory cache of created Chargily customer ids (per base URL + name),
 * so a returning payer reuses the same remote customer instead of creating
 * a duplicate on every checkout.
 */
const customerCache = new Map<string, { id: string; expiresAt: number }>()
const CUSTOMER_CACHE_TTL = 24 * 60 * 60 * 1000
const CUSTOMER_CACHE_MAX = 200

/**
 * Create (or reuse a cached) Chargily customer for the payer — best-effort.
 *
 * The Pay v2 API only accepts `customer_id` on checkout creation (a reference
 * to a customer created via POST /customers); a nested customer object is
 * rejected with 422. This helper never blocks the checkout: on ANY failure
 * it returns null and the checkout is created without a customer_id (the
 * field is optional).
 *
 * Full contact details (phone/address) are sent so the hosted checkout page
 * shows the payer's complete information. If the gateway rejects the richer
 * payload (422/400), it retries ONCE with the minimal name+email body so a
 * conservative API version can never block the checkout.
 */
export async function ensureCustomerId(
  baseUrl: string,
  apiKey: string,
  name?: string,
  email?: string,
  phone?: string,
  address?: string,
): Promise<string | null> {
  const cleanName = (name || '').trim()
  const cleanEmail = (email || '').trim()
  const cleanPhone = (phone || '').trim()
  const cleanAddress = (address || '').trim()
  if (!cleanName && !cleanEmail) return null

  const cacheKey = `${baseUrl}|${cleanName}|${cleanEmail}|${cleanPhone}|${cleanAddress}`
  const cached = customerCache.get(cacheKey)
  if (cached) {
    if (cached.expiresAt > Date.now()) return cached.id
    customerCache.delete(cacheKey)
  }

  const createCustomer = async (body: Record<string, unknown>): Promise<{ id?: string } | null> => {
    const res = await fetch(`${baseUrl}/customers`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) {
      console.warn(
        `[chargily] customer creation failed (${res.status}) — continuing without customer_id`,
      )
      return null
    }
    return (await res.json()) as { id?: string }
  }

  try {
    // Rich payload first (full contact info on the hosted checkout page);
    // fall back to the minimal body if the gateway rejects extra fields.
    let customer = await createCustomer({
      ...(cleanName && { name: cleanName }),
      ...(cleanEmail && { email: cleanEmail }),
      ...(cleanPhone && { phone: cleanPhone }),
      ...(cleanAddress && { address: cleanAddress }),
    })
    if (!customer?.id && (cleanPhone || cleanAddress)) {
      customer = await createCustomer({
        ...(cleanName && { name: cleanName }),
        ...(cleanEmail && { email: cleanEmail }),
      })
    }
    if (!customer?.id) return null
    if (customerCache.size >= CUSTOMER_CACHE_MAX) {
      const oldest = customerCache.keys().next().value
      if (oldest) customerCache.delete(oldest)
    }
    customerCache.set(cacheKey, { id: customer.id, expiresAt: Date.now() + CUSTOMER_CACHE_TTL })
    return customer.id
  } catch (err) {
    console.warn('[chargily] customer creation error — continuing without customer_id:', err)
    return null
  }
}

/**
 * Resolve the usable SECRET key from settings — prefers `chargily_secret_key`
 * first (and prefers a key whose prefix mode matches `chargily_mode`), falling
 * back to `chargily_api_key` only if `chargily_secret_key` has no valid secret.
 */
async function resolveChargilyCredentials(): Promise<{
  mode: 'sandbox' | 'live'
  baseUrl: string
  apiKey: string | null
  activeSlot: 'chargily_secret_key' | 'chargily_api_key' | null
  keyMeta: ChargilyKeyMeta
  modeMismatch: boolean
}> {
  const [rawApiKey, rawSecretKey, rawMode] = await Promise.all([
    getConfig('chargily_api_key').catch(() => null),
    getConfig('chargily_secret_key').catch(() => null),
    getConfig('chargily_mode').catch(() => null),
  ])
  const mode: 'sandbox' | 'live' = rawMode === 'live' ? 'live' : 'sandbox'
  const baseUrl = mode === 'live' ? CHARGILY_BASE_URL : CHARGILY_TEST_URL
  const secretMeta = classifyChargilyKey(rawSecretKey)
  const apiMeta = classifyChargilyKey(rawApiKey)

  let chosen: { key: string; slot: 'chargily_secret_key' | 'chargily_api_key'; meta: ChargilyKeyMeta } | null = null
  // Prefer secret key matching configured mode, then api_key matching mode,
  // then secret_key regardless of mode, then api_key regardless of mode.
  if (isUsableSecretValue(rawSecretKey) && (!secretMeta.mode || secretMeta.mode === mode)) {
    chosen = { key: rawSecretKey.trim(), slot: 'chargily_secret_key', meta: secretMeta }
  } else if (isUsableSecretValue(rawApiKey) && (!apiMeta.mode || apiMeta.mode === mode)) {
    chosen = { key: rawApiKey.trim(), slot: 'chargily_api_key', meta: apiMeta }
  } else if (isUsableSecretValue(rawSecretKey)) {
    chosen = { key: rawSecretKey.trim(), slot: 'chargily_secret_key', meta: secretMeta }
  } else if (isUsableSecretValue(rawApiKey)) {
    chosen = { key: rawApiKey.trim(), slot: 'chargily_api_key', meta: apiMeta }
  }

  const modeMismatch = Boolean(chosen?.meta.mode && chosen.meta.mode !== mode)
  return {
    mode,
    baseUrl,
    apiKey: chosen?.key ?? null,
    activeSlot: chosen?.slot ?? null,
    keyMeta: chosen?.meta ?? { prefix: '', kind: 'empty', mode: null, length: 0 },
    modeMismatch,
  }
}

async function getUsableSecretKey(): Promise<string | null> {
  return (await resolveChargilyCredentials()).apiKey
}

async function getApiKey(): Promise<string> {
  const creds = await resolveChargilyCredentials()
  if (!creds.apiKey) {
    throw new Error(
      'Chargily keys not configured correctly — the SECRET key (test_sk_… in sandbox / live_sk_… or sk_… in live) is required; the public key (test_pk_…) is never valid server-side',
    )
  }
  if (creds.modeMismatch) {
    throw new Error(
      `Chargily mode mismatch: mode is "${creds.mode}" but the stored secret key (${creds.keyMeta.prefix}…) belongs to "${creds.keyMeta.mode}". Switch mode to "${creds.keyMeta.mode}" or enter a ${creds.mode === 'live' ? 'live_sk_…' : 'test_sk_…'} key.`,
    )
  }
  return creds.apiKey
}

/** Safe non-secret diagnostics for Admin Platform Keys / payment test endpoints. */
export async function getChargilyKeyDiagnostics(): Promise<{
  enabled: boolean
  configured: boolean
  mode: 'sandbox' | 'live'
  activeSlot: 'chargily_secret_key' | 'chargily_api_key' | null
  modeMismatch: boolean
  apiKey: ChargilyKeyMeta & { decryptOk: boolean }
  secretKey: ChargilyKeyMeta & { decryptOk: boolean }
}> {
  let apiDecryptOk = true
  let secretDecryptOk = true
  const [enabled, rawMode, rawApiKey, rawSecretKey] = await Promise.all([
    isChargilyEnabledFlag(),
    getConfig('chargily_mode').catch(() => null),
    getConfig('chargily_api_key').catch(() => { apiDecryptOk = false; return null }),
    getConfig('chargily_secret_key').catch(() => { secretDecryptOk = false; return null }),
  ])
  const creds = await resolveChargilyCredentials()
  const mode: 'sandbox' | 'live' = rawMode === 'live' ? 'live' : 'sandbox'
  return {
    enabled,
    configured: enabled && Boolean(creds.apiKey),
    mode,
    activeSlot: creds.activeSlot,
    modeMismatch: creds.modeMismatch,
    apiKey: { ...classifyChargilyKey(rawApiKey), decryptOk: apiDecryptOk },
    secretKey: { ...classifyChargilyKey(rawSecretKey), decryptOk: secretDecryptOk },
  }
}

/**
 * Whether Chargily is usable (a SECRET key exists in either field) — used by
 * the public payment-settings endpoint so clients only show EDAHABIA/CIB
 * options when the super admin has entered a working key.
 *
 * r21-6 — gated by the `chargily_enabled` SystemSetting (payment category,
 * 'true'/'false') so the super admin can turn the gateway OFF without
 * deleting the keys (keys are encrypted server-side; re-entering them just
 * to pause payments would be absurd). ABSENT row → enabled (backward
 * compatible: every deployment that never wrote the flag keeps working).
 */
export async function isChargilyEnabledFlag(): Promise<boolean> {
  try {
    const flag = await getConfig('chargily_enabled')
    // Absent / empty → default ON. Only the explicit string 'false' disables.
    return flag !== 'false'
  } catch {
    // Config store unavailable → stay permissive (same as pre-r21-6).
    return true
  }
}

export async function isChargilyConfigured(): Promise<boolean> {
  if (!(await isChargilyEnabledFlag())) return false
  return !!(await getUsableSecretKey())
}

/**
 * Whether the API is running in Chargily live mode.
 */
export async function isChargilyLiveMode(): Promise<boolean> {
  const mode = await getConfig('chargily_mode')
  return mode === 'live'
}

// ─── Types ──────────────────────────────────────────────────────────────────

export interface CheckoutParams {
  amount: number        // Amount in DZD major units — sent to Chargily as-is (v2 contract)
  description: string
  metadata: Record<string, string>
  successUrl: string
  failureUrl: string
  customerName?: string
  customerEmail?: string
  customerPhone?: string  // shown on the hosted checkout page (customer record)
  customerAddress?: string
  customerId?: string   // Pre-created Chargily customer id (optional)
  paymentMethod?: string  // 'edahabia' | 'cib' — defaults to 'edahabia'
  locale?: string         // 'ar' | 'en' | 'fr' — language of the hosted checkout page
  webhookEndpoint?: string // optional per-checkout webhook override
}

export interface ChargilyCheckout {
  id: string
  amount: number
  status: string
  currency: string
  description: string | null
  metadata: Record<string, string> | null
  checkout_url: string
  success_url: string
  failure_url: string | null
  payment_method: string | null
  created_at: string
  updated_at: string
  livemode?: boolean
  fees?: number
  invoice_id?: string | null
  customer_id?: string | null
  qr_code_url?: string | null
}

export interface ChargilyWebhookEvent {
  id: string
  type: string  // 'checkout.paid', 'checkout.failed', etc.
  data: {
    id: string
    status: string
    amount: number
    currency: string
    description: string | null
    metadata: Record<string, string> | null
    payment_method: string | null
    checkout_url: string
    created_at: string
    updated_at: string
  }
  created_at: string
  livemode: boolean | string
}

export interface ChargilyBalance {
  entity: string
  livemode: boolean
  wallets: Array<{
    currency: string
    balance: number
    ready_for_payout: string | number
    on_hold: number
  }>
}

// ─── Checkout Operations ────────────────────────────────────────────────────

/**
 * Create a Chargily checkout session.
 *
 * @param params - Checkout parameters including amount (in DZD), description, URLs, and optional customer info
 * @returns The Chargily checkout object including the checkout_url to redirect the user to
 * @throws Error if the API key is not configured or the API call fails
 */
export async function createCheckout(params: CheckoutParams): Promise<ChargilyCheckout> {
  const baseUrl = await getBaseUrl()
  const apiKey = await getApiKey()

  // Pay v2 takes MAJOR units (DZD) — do NOT multiply by 100. The old centimes
  // conversion made the hosted checkout page show 100× the intended amount
  // (e.g. a 1,200 DZD SMS pack rendered as "120 000 DZD" on the gateway).
  const body: Record<string, unknown> = {
    amount: params.amount,
    currency: 'dzd',
    description: params.description,
    metadata: params.metadata,
    success_url: params.successUrl,
    failure_url: params.failureUrl,
    payment_method: params.paymentMethod || 'edahabia',
    locale: params.locale || 'ar',
  }

  if (params.webhookEndpoint) {
    body.webhook_endpoint = params.webhookEndpoint
  }

  // The API accepts ONLY a pre-created customer reference here — never a
  // nested customer object (that shape is retired and triggers a 422).
  const customerId =
    params.customerId ||
    (await ensureCustomerId(
      baseUrl,
      apiKey,
      params.customerName,
      params.customerEmail,
      params.customerPhone,
      params.customerAddress,
    ))
  if (customerId) {
    body.customer_id = customerId
  }

  const response = await fetch(`${baseUrl}/checkouts`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  })

  if (!response.ok) {
    const error = await response.text()
    throw new Error(`Chargily API error: ${response.status} - ${error}`)
  }

  return response.json() as Promise<ChargilyCheckout>
}

/**
 * Verify a Chargily webhook signature using HMAC-SHA256.
 *
 * The signature is computed over the RAW request body with the API secret key
 * (see https://dev.chargily.com/pay-v2/webhooks).
 *
 * @param payload - The raw request body (as string)
 * @param signature - The signature from the `signature` header
 * @returns true if the signature is valid, false otherwise
 * @throws Error if the secret key is not configured
 */
export async function verifyWebhookSignature(payload: string, signature: string): Promise<boolean> {
  const secretKey = await getUsableSecretKey()
  if (!secretKey) {
    throw new Error(
      'Chargily secret key not configured — use the SECRET key (test_sk_… / sk_…), the same one used for API calls',
    )
  }

  const expectedSig = createHmac('sha256', secretKey)
    .update(payload)
    .digest('hex')

  // Timing-safe comparison to prevent timing attacks
  if (signature.length !== expectedSig.length) return false
  try {
    return timingSafeEqual(Buffer.from(signature, 'utf8'), Buffer.from(expectedSig, 'utf8'))
  } catch {
    return false
  }
}

/**
 * Get the status of a Chargily checkout session.
 *
 * @param checkoutId - The Chargily checkout ID
 * @returns The checkout object with current status
 * @throws Error if the API key is not configured or the API call fails
 */
export async function getCheckoutStatus(checkoutId: string): Promise<ChargilyCheckout> {
  const baseUrl = await getBaseUrl()
  const apiKey = await getApiKey()

  const response = await fetch(`${baseUrl}/checkouts/${checkoutId}`, {
    headers: {
      'Authorization': `Bearer ${apiKey}`,
    },
  })

  if (!response.ok) {
    throw new Error(`Chargily API error: ${response.status}`)
  }

  return response.json() as Promise<ChargilyCheckout>
}

/**
 * Retrieve the Chargily account balance — used by the super-admin
 * "Test connection" button to validate the configured API keys.
 *
 * @returns The balance object with the three wallets (DZD, USD, EUR)
 * @throws Error if the API key is not configured or invalid
 */
export async function getBalance(): Promise<ChargilyBalance> {
  const baseUrl = await getBaseUrl()
  const apiKey = await getApiKey()

  const response = await fetch(`${baseUrl}/balance`, {
    headers: {
      'Authorization': `Bearer ${apiKey}`,
    },
  })

  if (!response.ok) {
    const error = await response.text().catch(() => '')
    throw new Error(`Chargily API error: ${response.status} ${error}`.trim())
  }

  return response.json() as Promise<ChargilyBalance>
}

/**
 * Expire a pending Chargily checkout (e.g. when the user cancels locally).
 */
export async function expireCheckout(checkoutId: string): Promise<ChargilyCheckout> {
  const baseUrl = await getBaseUrl()
  const apiKey = await getApiKey()

  const response = await fetch(`${baseUrl}/checkouts/${checkoutId}/expire`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
    },
  })

  if (!response.ok) {
    throw new Error(`Chargily API error: ${response.status}`)
  }

  return response.json() as Promise<ChargilyCheckout>
}
