/**
 * BLASTI AI Services Manager (0.6.152) — central registry + runtime resolver.
 *
 * WHAT THIS IS: the single place where every AI-consuming platform service
 * (translation agent, category creation, …) resolves WHICH provider key and
 * model to call. Admins register API keys (ZAI GLM / Google Gemini / Claude /
 * DeepSeek / ChatGPT / Cloudflare Workers AI) on the "AI Services Manager"
 * page, test them, pick the model allowed for each key from the provider's
 * live model list, and bind each service to a DEFAULT (key + model) with an
 * optional FALLBACK (key + model) that transparently takes over when the
 * default call fails.
 *
 * TWO MODELS (schema.prisma):
 *   AiApiKey   — one encrypted key per row, per provider, with discovered
 *                models (discoveredModels JSON) and one selected model.
 *   AiService  — one row per logical service (serviceKey), default key+model
 *                and fallback key+model.
 *
 * RUNTIME CONTRACT: aiChatForService(serviceKey, …) walks default → fallback;
 * if NO service row is configured (no keys bound) it returns configured=false
 * so callers can fall back to their legacy in-app key paths (the translation
 * agent keeps its TranslationApiKey + bundled-SDK chain as a last resort).
 *
 * PROVIDER SHAPES:
 *   ZAI / DEEPSEEK / OPENAI — OpenAI-compatible (/chat/completions, /models).
 *   GEMINI  — generateContent + ListModels on generativelanguage.googleapis.com.
 *   CLAUDE  — /v1/messages + /v1/models with x-api-key + anthropic-version.
 *   CLOUDFLARE — Workers AI REST: /accounts/{id}/ai/run/{model} +
 *                /accounts/{id}/ai/models/search with Bearer token. The
 *                account id rides INSIDE the key field ("ACCOUNT_ID:TOKEN”)
 *                or inside an account-scoped Base URL — see
 *                parseCloudflareCredentials() (0.6.154).
 */

import { db } from '@blasti/db'
import { encrypt, decrypt } from './encryption'

// ─── Provider registry ───────────────────────────────────────────────────────

export type AiProviderId = 'ZAI' | 'GEMINI' | 'CLAUDE' | 'DEEPSEEK' | 'OPENAI' | 'CLOUDFLARE'

export const AI_PROVIDER_IDS: AiProviderId[] = ['ZAI', 'GEMINI', 'CLAUDE', 'DEEPSEEK', 'OPENAI', 'CLOUDFLARE']

export function isAiProviderId(v: unknown): v is AiProviderId {
  return typeof v === 'string' && (AI_PROVIDER_IDS as string[]).includes(v)
}

interface ProviderSpec {
  id: AiProviderId
  /** Default OpenAI-compatible / native API origin (trailing slash trimmed). */
  defaultBase: string
  /** Wire protocol used for chat + model listing. */
  kind: 'openai-compatible' | 'gemini' | 'anthropic' | 'cloudflare'
  /** Shown when live discovery is unavailable — known-good ids per provider. */
  staticModels: string[]
  /** Docs hint shown in the UI next to the key input. */
  keyHint: string
}

export const AI_PROVIDERS: Record<AiProviderId, ProviderSpec> = {
  ZAI: {
    id: 'ZAI',
    defaultBase: 'https://api.z.ai/api/paas/v4',
    kind: 'openai-compatible',
    staticModels: ['glm-4.7-flash', 'glm-4.6', 'glm-4.5-flash', 'glm-4.5-air', 'glm-4-plus'],
    keyHint: 'Z.ai open platform key (api.z.ai) — same key family as the GLM flash models.',
  },
  GEMINI: {
    id: 'GEMINI',
    defaultBase: 'https://generativelanguage.googleapis.com/v1beta',
    kind: 'gemini',
    staticModels: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash'],
    keyHint: 'Google AI Studio key (aistudio.google.com/apikey) — starts with "AIza".',
  },
  CLAUDE: {
    id: 'CLAUDE',
    defaultBase: 'https://api.anthropic.com/v1',
    kind: 'anthropic',
    staticModels: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5', 'claude-3-5-haiku-latest', 'claude-3-7-sonnet-latest'],
    keyHint: 'Anthropic Console key (console.anthropic.com) — starts with "sk-ant-".',
  },
  DEEPSEEK: {
    id: 'DEEPSEEK',
    defaultBase: 'https://api.deepseek.com/v1',
    kind: 'openai-compatible',
    staticModels: ['deepseek-chat', 'deepseek-reasoner'],
    keyHint: 'DeepSeek platform key (platform.deepseek.com) — starts with "sk-".',
  },
  OPENAI: {
    id: 'OPENAI',
    defaultBase: 'https://api.openai.com/v1',
    kind: 'openai-compatible',
    staticModels: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
    keyHint: 'OpenAI platform key (platform.openai.com) — starts with "sk-".',
  },
  CLOUDFLARE: {
    id: 'CLOUDFLARE',
    defaultBase: 'https://api.cloudflare.com/client/v4',
    kind: 'cloudflare',
    staticModels: [
      '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
      '@cf/meta/llama-3.1-8b-instruct',
      '@cf/meta/llama-3.1-8b-instruct-fp8',
      '@cf/qwen/qwen2.5-14b-instruct',
      '@cf/mistralai/mistral-7b-instruct-v0.3',
      '@cf/google/gemma-7b-it',
    ],
    keyHint:
      'Cloudflare Workers AI: paste "ACCOUNT_ID:API_TOKEN" — dash.cloudflare.com → Workers AI (copy the Account ID) + My Profile → API Tokens (create a token with Workers AI:Edit). An account-scoped Base URL (…/client/v4/accounts/<ACCOUNT_ID>) with a bare token also works.',
  },
}

// ─── Service registry (code is the source of truth for the LIST of services) ─

export interface KnownAiService {
  serviceKey: string
  name: { en: string; fr: string; ar: string }
  description: { en: string; fr: string; ar: string }
}

export const KNOWN_AI_SERVICES: KnownAiService[] = [
  {
    serviceKey: 'translation-agent',
    name: { en: 'AI Translation Agent', fr: 'Agent de traduction IA', ar: 'وكيل الترجمة الذكي' },
    description: {
      en: 'Batched translation windows + local dictionary (agency names, descriptions, services, terminology, specialty catalogs).',
      fr: 'Fenêtres de traduction groupées + dictionnaire local (noms d’agences, descriptions, services, terminologie, catalogues de spécialités).',
      ar: 'دفعات الترجمة المجمّعة والقاموس المحلي (أسماء الوكالات، الأوصاف، الخدمات، المصطلحات، قوائم التخصصات).',
    },
  },
  {
    serviceKey: 'category-creation',
    name: { en: 'Category Creation Agent', fr: 'Agent de création de catégories', ar: 'وكيل إنشاء الفئات' },
    description: {
      en: 'Creates new categories: trilingual names, emoji icon, specialized terminology and the domain specialty catalog.',
      fr: 'Crée de nouvelles catégories : noms trilingues, icône emoji, terminologie spécialisée et catalogue de spécialités.',
      ar: 'ينشئ الفئات الجديدة: الأسماء الثلاثية، أيقونة الإيموجي، المصطلحات المتخصصة وقائمة تخصصات المجال.',
    },
  },
]

// ─── Timeouts ────────────────────────────────────────────────────────────────

const DISCOVERY_TIMEOUT_MS = 15_000
const CHAT_TIMEOUT_MS = 90_000
const TEST_TIMEOUT_MS = 30_000

// ─── Small helpers ───────────────────────────────────────────────────────────

/** `sk-ant-…abcd` → `sk-a…abcd` (safe display form — never the full key). */
export function maskApiKey(plain: string): string {
  const s = String(plain || '')
  if (s.length <= 10) return `${s.slice(0, 2)}…`
  return `${s.slice(0, 4)}…${s.slice(-4)}`
}

function decryptKey(encrypted: string): string {
  try {
    return decrypt(encrypted)
  } catch {
    // Legacy/plaintext rows (or a rotated ENCRYPTION_KEY) — use as-is rather
    // than fail the whole call; the admin will see the failure in testing.
    return encrypted
  }
}

/** Exported for the route's mask-only display — never returns the key elsewhere. */
export const decryptKeySafe = decryptKey

function trimBase(baseUrl?: string | null): string {
  return String(baseUrl || '').trim().replace(/\/+$/, '')
}

function baseOf(provider: AiProviderId, baseUrl?: string | null): string {
  return trimBase(baseUrl) || AI_PROVIDERS[provider].defaultBase
}

/** True when the base is a GLM-native endpoint that accepts `thinking`. */
function supportsThinkingDisable(base: string): boolean {
  return /z\.ai|bigmodel\.cn/i.test(base)
}

// ─── Cloudflare Workers AI credentials (0.6.154) ──────────────────────────────
// Workers AI is account-scoped: every REST path needs /accounts/{account_id}/…
// next to the Bearer token. The admin pastes the pair INSIDE the key field
// ("ACCOUNT_ID:TOKEN") OR leaves the key as a bare token and puts the
// account-scoped base URL in the Base URL field. Both shapes resolve here —
// no extra schema column needed and the row stays a normal AiApiKey.

const CF_ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i
const CF_ACCOUNT_URL_RE = /\/accounts\/([0-9a-f]{32})/i

export type CloudflareCredentials = { accountId: string; token: string } | { error: string }

/**
 * Resolve (accountId, token) for a Cloudflare Workers AI key row.
 * Accepted shapes:
 *   key = "ACCOUNT_ID:TOKEN"            (also '/', ',' or whitespace separator)
 *   key = "TOKEN" + baseUrl containing /accounts/ACCOUNT_ID
 *   key = "ACCOUNT_ID/TOKEN"            (alternative separator)
 * Anything else → { error } with the exact fix for the admin.
 */
export function parseCloudflareCredentials(apiKey: string, baseUrl?: string | null): CloudflareCredentials {
  const raw = String(apiKey || '').trim()
  const urlBase = trimBase(baseUrl)
  let accountId = ''
  let token = raw

  // "ACCOUNT_ID<sep>TOKEN" — the separator forms Cloudflare dashboards are
  // copy-pasted into: ':', '/', ',', or plain whitespace around a 32-hex id.
  const pair = /^([0-9a-f]{32})\s*[:\/,]\s*([\w\-]+)$/i.exec(raw)
  if (pair) {
    accountId = pair[1]
    token = pair[2]
  }
  if (!accountId && urlBase) {
    const fromUrl = CF_ACCOUNT_URL_RE.exec(urlBase)
    if (fromUrl) accountId = fromUrl[1]
  }
  if (!accountId || !CF_ACCOUNT_ID_RE.test(accountId)) {
    return {
      error:
        'Cloudflare needs the ACCOUNT ID together with the API token — paste the key as "ACCOUNT_ID:TOKEN" (dash.cloudflare.com → Workers AI shows the Account ID), or set the Base URL to the account-scoped endpoint (https://api.cloudflare.com/client/v4/accounts/<ACCOUNT_ID>).',
    }
  }
  if (!token) return { error: 'Cloudflare API token missing' }
  return { accountId, token }
}

/**
 * The API base for Workers AI REST calls: the stored base URL with any
 * account segment stripped (the account id is re-inserted per request),
 * defaulting to https://api.cloudflare.com/client/v4.
 */
function cloudflareBase(baseUrl?: string | null): string {
  const b = trimBase(baseUrl)
  if (!b) return AI_PROVIDERS.CLOUDFLARE.defaultBase
  return b.replace(CF_ACCOUNT_URL_RE, '') || AI_PROVIDERS.CLOUDFLARE.defaultBase
}

/** Transient failures worth one retry inside the SAME chain link. */
function isTransientStatus(status: number, body: string): boolean {
  if (status === 429 || status >= 500) return true
  // z.ai flash-tier saturation ("temporarily overloaded", code 1305).
  return /"code"\s*:\s*"?1305"?/.test(body)
}

// ─── Wire protocols ──────────────────────────────────────────────────────────

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface AiCallResult {
  ok: boolean
  content?: string
  error?: string
  /** HTTP status when the failure came from a provider response. */
  status?: number
}

/** ONE chat attempt against ANY registered provider (no retries here). */
export async function aiChatAttempt(opts: {
  provider: AiProviderId
  apiKey: string
  baseUrl?: string | null
  model: string
  messages: AiChatMessage[]
  temperature?: number
  /** When omitted, provider defaults apply (Anthropic gets 4096 — required). */
  maxTokens?: number
  timeoutMs?: number
}): Promise<AiCallResult> {
  const spec = AI_PROVIDERS[opts.provider]
  const base = baseOf(opts.provider, opts.baseUrl)
  const timeoutMs = opts.timeoutMs ?? CHAT_TIMEOUT_MS
  const system = opts.messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n')
  const nonSystem = opts.messages.filter((m) => m.role !== 'system')

  try {
    let res: Response
    if (spec.kind === 'cloudflare') {
      const creds = parseCloudflareCredentials(opts.apiKey, opts.baseUrl)
      if ('error' in creds) return { ok: false, error: creds.error }
      res = await fetch(`${cloudflareBase(opts.baseUrl)}/accounts/${creds.accountId}/ai/run/${encodeURIComponent(opts.model)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${creds.token}` },
        body: JSON.stringify({
          messages: opts.messages,
          stream: false,
          ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
          ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body = await res.text().catch(() => '')
      if (!res.ok) return { ok: false, error: `HTTP ${res.status} — ${body.slice(0, 300) || 'request failed'}`, status: res.status }
      const data = JSON.parse(body || '{}') as {
        response?: unknown
        result?: { response?: unknown }
        errors?: Array<{ message?: string; code?: number }>
      }
      if (Array.isArray(data.errors) && data.errors.length > 0) {
        return { ok: false, error: data.errors.map((e) => e.message || `code ${e.code}`).join('; '), status: res.status }
      }
      // Chat models answer { response: "…" }; structured-output models may
      // return an object — stringify so the caller still gets usable text.
      const raw = data.response ?? data.result?.response
      const content = typeof raw === 'string' ? raw.trim() : raw !== undefined && raw !== null ? JSON.stringify(raw) : ''
      if (!content) return { ok: false, error: 'empty response' }
      return { ok: true, content }
    }

    if (spec.kind === 'gemini') {
      res = await fetch(`${base}/models/${encodeURIComponent(opts.model)}:generateContent?key=${encodeURIComponent(opts.apiKey)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
          contents: nonSystem.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content }],
          })),
          ...(opts.temperature !== undefined || opts.maxTokens !== undefined
            ? {
                generationConfig: {
                  ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
                  ...(opts.maxTokens !== undefined ? { maxOutputTokens: opts.maxTokens } : {}),
                },
              }
            : {}),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body = await res.text().catch(() => '')
      if (!res.ok) return { ok: false, error: `HTTP ${res.status} — ${body.slice(0, 300) || 'request failed'}`, status: res.status }
      const data = JSON.parse(body || '{}') as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
        error?: { message?: string; status?: string }
      }
      if (data.error?.message) return { ok: false, error: data.error.message, status: res.status }
      const content = (data.candidates?.[0]?.content?.parts || [])
        .map((p) => String(p.text || ''))
        .join('')
        .trim()
      if (!content) return { ok: false, error: 'empty response' }
      return { ok: true, content }
    }

    if (spec.kind === 'anthropic') {
      res = await fetch(`${base}/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': opts.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: opts.model,
          // Anthropic REQUIRES max_tokens — default 4096 keeps answers whole.
          max_tokens: opts.maxTokens ?? 4096,
          ...(system ? { system } : {}),
          messages: nonSystem.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      const body = await res.text().catch(() => '')
      if (!res.ok) return { ok: false, error: `HTTP ${res.status} — ${body.slice(0, 300) || 'request failed'}`, status: res.status }
      const data = JSON.parse(body || '{}') as {
        content?: Array<{ type?: string; text?: string }>
        error?: { message?: string }
      }
      if (data.error?.message) return { ok: false, error: data.error.message, status: res.status }
      const content = (data.content || [])
        .filter((b) => b.type === 'text')
        .map((b) => String(b.text || ''))
        .join('')
        .trim()
      if (!content) return { ok: false, error: 'empty response' }
      return { ok: true, content }
    }

    // OpenAI-compatible (ZAI / DEEPSEEK / OPENAI).
    res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model,
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.maxTokens !== undefined ? { max_tokens: opts.maxTokens } : {}),
        stream: false,
        ...(supportsThinkingDisable(base) ? { thinking: { type: 'disabled' } } : {}),
        messages: opts.messages,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const body = await res.text().catch(() => '')
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} — ${body.slice(0, 300) || 'request failed'}`, status: res.status }
    const data = JSON.parse(body || '{}') as {
      choices?: Array<{ message?: { content?: string } }>
      error?: { code?: string | number; message?: string }
    }
    if (data.error?.message) return { ok: false, error: data.error.message, status: res.status }
    const content = data?.choices?.[0]?.message?.content
    if (!content) return { ok: false, error: 'empty response' }
    return { ok: true, content }
  } catch (error) {
    const msg = (error as Error)?.message || 'request failed'
    return { ok: false, error: msg }
  }
}

// ─── Model discovery ─────────────────────────────────────────────────────────

export interface ModelDiscovery {
  ok: boolean
  models: string[]
  /** 'live' = from the provider's list endpoint; 'static' = known-good ids. */
  source: 'live' | 'static'
  error?: string
}

/** Discover the models a key is allowed to use (live list → static fallback). */
export async function listProviderModels(provider: AiProviderId, apiKey: string, baseUrl?: string | null): Promise<ModelDiscovery> {
  const spec = AI_PROVIDERS[provider]
  const base = baseOf(provider, baseUrl)
  try {
    let ids: string[] | null = null
    let discoveryError: string | undefined
    if (spec.kind === 'cloudflare') {
      // Workers AI /ai/models/search — paginated; chat-capable models carry
      // task.name === 'Text Generation'. Walk up to 3 pages of 100.
      const creds = parseCloudflareCredentials(apiKey, baseUrl)
      if ('error' in creds) {
        return { ok: false, models: [...spec.staticModels], source: 'static', error: creds.error }
      }
      ids = []
      const cfBase = cloudflareBase(baseUrl)
      for (let page = 1; page <= 3; page++) {
        const res = await fetch(`${cfBase}/accounts/${creds.accountId}/ai/models/search?per_page=100&page=${page}`, {
          headers: { Authorization: `Bearer ${creds.token}` },
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        })
        if (!res.ok) {
          const body = await res.text().catch(() => '')
          discoveryError = `HTTP ${res.status} — ${body.slice(0, 200) || 'models search failed'}`
          ids = null
          break
        }
        const data = JSON.parse(await res.text().catch(() => '{}')) as {
          success?: boolean
          errors?: Array<{ message?: string; code?: number }>
          result?: Array<{ name?: string; task?: { name?: string } }>
          result_info?: { page?: number; total_pages?: number }
        }
        if (data.success === false) {
          discoveryError = (data.errors || []).map((e) => e.message || `code ${e.code}`).join('; ') || 'Cloudflare rejected the request'
          ids = null
          break
        }
        for (const m of data.result || []) {
          const name = String(m.name || '')
          const task = String(m.task?.name || '')
          if (name && /text generation/i.test(task)) ids.push(name)
        }
        const totalPages = Number(data.result_info?.total_pages || 1)
        if (page >= totalPages) break
      }
      if (ids !== null && ids.length === 0 && !discoveryError) {
        discoveryError = 'the account lists no Text Generation models (embeddings/image only?)'
      }
    } else if (spec.kind === 'gemini') {
      const res = await fetch(`${base}/models?key=${encodeURIComponent(apiKey)}&pageSize=200`, {
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      })
      if (res.ok) {
        const data = JSON.parse(await res.text().catch(() => '{}')) as {
          models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>
        }
        ids = (data.models || [])
          .filter((m) => !m.supportedGenerationMethods || m.supportedGenerationMethods.includes('generateContent'))
          .map((m) => String(m.name || '').replace(/^models\//, ''))
          .filter(Boolean)
      }
    } else if (spec.kind === 'anthropic') {
      const res = await fetch(`${base}/models?limit=100`, {
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      })
      if (res.ok) {
        const data = JSON.parse(await res.text().catch(() => '{}')) as { data?: Array<{ id?: string }> }
        ids = (data.data || []).map((m) => String(m.id || '')).filter(Boolean)
      }
    } else {
      const res = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      })
      if (res.ok) {
        const data = JSON.parse(await res.text().catch(() => '{}')) as { data?: Array<{ id?: string }> }
        ids = (data.data || []).map((m) => String(m.id || '')).filter(Boolean)
      }
    }
    if (ids && ids.length > 0) {
      // Sorted for a stable select list; duplicates removed.
      return { ok: true, models: Array.from(new Set(ids)).sort(), source: 'live' }
    }
    return {
      ok: false,
      models: [...spec.staticModels],
      source: 'static',
      error: discoveryError || (ids ? 'provider returned an empty model list' : 'model list endpoint unavailable — showing known-good ids'),
    }
  } catch (error) {
    return {
      ok: false,
      models: [...spec.staticModels],
      source: 'static',
      error: (error as Error)?.message || 'model discovery failed — showing known-good ids',
    }
  }
}

// ─── Key testing (unregistered key material) ─────────────────────────────────

export interface KeyTestResult {
  ok: boolean
  message: string
  models: string[]
  source: 'live' | 'static'
  /** Chat probe result when a model was testable. */
  chatOk?: boolean
  chatMessage?: string
}

/**
 * Test UNREGISTERED key material straight from the "Add key" form:
 * 1) list the models the key is allowed to use (validates auth),
 * 2) tiny chat round-trip with the provided/first model (validates inference).
 */
export async function testAiKeyMaterial(opts: {
  provider: AiProviderId
  apiKey: string
  baseUrl?: string | null
  model?: string | null
}): Promise<KeyTestResult> {
  const discovery = await listProviderModels(opts.provider, opts.apiKey, opts.baseUrl)
  const model = String(opts.model || '').trim() || discovery.models[0] || ''
  const result: KeyTestResult = {
    ok: discovery.ok,
    message: discovery.ok ? 'key accepted — model list discovered' : discovery.error || 'key rejected',
    models: discovery.models,
    source: discovery.source,
  }
  if (!model) return result
  const probe = await aiChatAttempt({
    provider: opts.provider,
    apiKey: opts.apiKey,
    baseUrl: opts.baseUrl,
    model,
    messages: [
      { role: 'system', content: 'You are a connectivity probe. Reply with exactly: OK' },
      { role: 'user', content: 'Reply with OK' },
    ],
    maxTokens: 20,
    timeoutMs: TEST_TIMEOUT_MS,
  })
  result.chatOk = probe.ok
  result.chatMessage = probe.ok ? `model ${model} replied — OK` : `model ${model} probe failed: ${probe.error}`
  // Auth verified (models listed) but the probe model failed → still a working
  // key; the admin picks another model from the discovered list.
  result.ok = discovery.ok
  if (discovery.ok) result.message = probe.ok ? `key OK — ${discovery.models.length} models available (probe ${model} replied)` : `key OK — ${discovery.models.length} models available (probe failed on ${model}: ${probe.error})`
  return result
}

// ─── Service registry seeding ────────────────────────────────────────────────

/** Ensure every known service has its AiService config row (idempotent). */
export async function ensureAiServicesSeeded(): Promise<void> {
  for (const svc of KNOWN_AI_SERVICES) {
    await db.aiService.upsert({
      where: { serviceKey: svc.serviceKey },
      create: { serviceKey: svc.serviceKey },
      update: {},
    })
  }
}

// ─── Runtime resolution (the part AI consumers call) ─────────────────────────

export interface AiServiceChainLink {
  keyId: string
  keyLabel: string
  provider: AiProviderId
  apiKey: string
  baseUrl: string
  model: string
}

export interface AiServiceRuntime {
  serviceKey: string
  enabled: boolean
  /** true when a usable DEFAULT (or fallback) chain exists. */
  configured: boolean
  default: AiServiceChainLink | null
  fallback: AiServiceChainLink | null
}

function linkOf(
  key: { id: string; label: string; provider: string; apiKeyEncrypted: string; baseUrl: string | null; model: string | null } | null,
  model: string | null | undefined,
): AiServiceChainLink | null {
  if (!key) return null
  const provider = key.provider as AiProviderId
  if (!isAiProviderId(provider)) return null
  // Model precedence: the service's explicit model → the key's selected model
  // → the provider's first static known-good id.
  const modelId = String(model || '').trim() || String(key.model || '').trim() || AI_PROVIDERS[provider].staticModels[0]
  return {
    keyId: key.id,
    keyLabel: key.label,
    provider,
    apiKey: decryptKey(key.apiKeyEncrypted),
    baseUrl: baseOf(provider, key.baseUrl),
    model: modelId,
  }
}

/** Resolve a service's default + fallback chains (enabled + active keys only). */
export async function getAiServiceRuntime(serviceKey: string): Promise<AiServiceRuntime> {
  const service = await db.aiService.findUnique({ where: { serviceKey } })
  if (!service) {
    return { serviceKey, enabled: true, configured: false, default: null, fallback: null }
  }
  const [defaultKey, fallbackKey] = await Promise.all([
    service.defaultKeyId
      ? db.aiApiKey.findFirst({ where: { id: service.defaultKeyId, isActive: true } })
      : Promise.resolve(null),
    service.fallbackKeyId
      ? db.aiApiKey.findFirst({ where: { id: service.fallbackKeyId, isActive: true } })
      : Promise.resolve(null),
  ])
  const defaultLink = service.enabled ? linkOf(defaultKey, service.defaultModel) : null
  const fallbackLink = service.enabled ? linkOf(fallbackKey, service.fallbackModel) : null
  return {
    serviceKey,
    enabled: service.enabled,
    configured: Boolean(defaultLink || fallbackLink),
    default: defaultLink,
    fallback: fallbackLink,
  }
}

export interface AiServiceCallResult {
  /** false → the service has NO configured keys; caller should use its legacy path. */
  configured: boolean
  ok: boolean
  content?: string
  /** 'default' | 'fallback' | undefined when nothing was configured. */
  used?: 'default' | 'fallback'
  provider?: string
  model?: string
  error?: string
  /** Both chain links were tried; joined error text for logs. */
  attempts?: Array<{ used: 'default' | 'fallback'; provider: string; model: string; ok: boolean; error?: string }>
}

/**
 * ONE managed call for a registered service: default (key+model) first, on ANY
 * failure the fallback (key+model). Writes the outcome back onto the service
 * row (lastUsedAt / lastResultOk / lastResultMessage) so the manager page can
 * show the live health of every service.
 */
export async function aiChatForService(
  serviceKey: string,
  messages: AiChatMessage[],
  opts?: { temperature?: number; maxTokens?: number; timeoutMs?: number },
): Promise<AiServiceCallResult> {
  const runtime = await getAiServiceRuntime(serviceKey)
  if (!runtime.configured) {
    return { configured: false, ok: false, error: 'service not configured' }
  }

  const attempts: NonNullable<AiServiceCallResult['attempts']> = []
  const links: Array<{ used: 'default' | 'fallback'; link: AiServiceChainLink }> = []
  if (runtime.default) links.push({ used: 'default', link: runtime.default })
  if (runtime.fallback) links.push({ used: 'fallback', link: runtime.fallback })

  let lastError = 'no usable key'
  for (const { used, link } of links) {
    const attempt = await aiChatAttempt({
      provider: link.provider,
      apiKey: link.apiKey,
      baseUrl: link.baseUrl,
      model: link.model,
      messages,
      temperature: opts?.temperature,
      maxTokens: opts?.maxTokens,
      timeoutMs: opts?.timeoutMs,
    })
    attempts.push({ used, provider: link.provider, model: link.model, ok: attempt.ok, error: attempt.error })
    if (attempt.ok) {
      void recordServiceCall(serviceKey, true, `ok via ${used} (${link.provider} · ${link.model})`)
      return {
        configured: true,
        ok: true,
        content: attempt.content,
        used,
        provider: link.provider,
        model: link.model,
        attempts,
      }
    }
    lastError = `${used} (${link.provider} · ${link.model}): ${attempt.error}`
  }

  void recordServiceCall(serviceKey, false, lastError.slice(0, 400))
  return { configured: true, ok: false, error: lastError, attempts }
}

/** Best-effort outcome write-back — never throws into the caller's path. */
async function recordServiceCall(serviceKey: string, ok: boolean, message: string): Promise<void> {
  try {
    await db.aiService.update({
      where: { serviceKey },
      data: { lastUsedAt: new Date(), lastResultOk: ok, lastResultMessage: message.slice(0, 400) },
    })
  } catch {
    /* service row may not exist yet (registry seeds at boot) — ignore */
  }
}

// ─── Stored-key testing (registered keys) ────────────────────────────────────

/**
 * Test a REGISTERED key (decrypts the stored material), refresh the discovered
 * model list on the row, and record the outcome for the manager UI.
 */
export async function testStoredAiKey(keyId: string, model?: string | null): Promise<KeyTestResult & { modelsSaved: boolean }> {
  const key = await db.aiApiKey.findUnique({ where: { id: keyId } })
  if (!key) throw new Error('key not found')
  const provider = key.provider as AiProviderId
  if (!isAiProviderId(provider)) throw new Error(`unknown provider: ${key.provider}`)
  const plain = decryptKey(key.apiKeyEncrypted)
  const result = await testAiKeyMaterial({
    provider,
    apiKey: plain,
    baseUrl: key.baseUrl,
    model: model ?? key.model,
  })
  await db.aiApiKey.update({
    where: { id: keyId },
    data: {
      discoveredModels: JSON.stringify(result.models),
      lastTestAt: new Date(),
      lastTestOk: result.ok,
      lastTestMessage: result.message + (result.chatMessage ? ` — ${result.chatMessage}` : ''),
    },
  })
  return { ...result, modelsSaved: true }
}

/**
 * Re-run model discovery for a REGISTERED key without a chat probe (fast
 * refresh of the model select lists in the manager UI).
 */
export async function refreshStoredKeyModels(keyId: string): Promise<ModelDiscovery> {
  const key = await db.aiApiKey.findUnique({ where: { id: keyId } })
  if (!key) throw new Error('key not found')
  const provider = key.provider as AiProviderId
  if (!isAiProviderId(provider)) throw new Error(`unknown provider: ${key.provider}`)
  const discovery = await listProviderModels(provider, decryptKey(key.apiKeyEncrypted), key.baseUrl)
  await db.aiApiKey.update({
    where: { id: keyId },
    data: { discoveredModels: JSON.stringify(discovery.models) },
  })
  return discovery
}

/** Parse the discoveredModels JSON column safely. */
export function parseDiscoveredModels(json: string | null | undefined): string[] {
  try {
    const arr = JSON.parse(String(json || '[]'))
    return Array.isArray(arr) ? arr.filter((m): m is string => typeof m === 'string' && m.length > 0) : []
  } catch {
    return []
  }
}
