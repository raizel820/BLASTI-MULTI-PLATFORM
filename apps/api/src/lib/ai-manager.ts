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
 * PROVIDER SHAPES (0.6.156 — per-provider credential fields):
 *   ZAI / DEEPSEEK / OPENAI — OpenAI-compatible (/chat/completions, /models);
 *                credentials = apiKey only.
 *   GEMINI  — generateContent + ListModels on generativelanguage.googleapis.com;
 *                credentials = apiKey only.
 *   CLAUDE  — /v1/messages + /v1/models with x-api-key + anthropic-version;
 *                credentials = apiKey only.
 *   CLOUDFLARE — Workers AI REST: /accounts/{id}/ai/run/{model} +
 *                /accounts/{id}/ai/models/search with Bearer token. TWO
 *                credentials: the API TOKEN (key field) + the ACCOUNT ID
 *                (extraEncrypted, 0.6.156) — NOT all providers use the same
 *                credentials. Legacy shapes ("ACCOUNT_ID:TOKEN" inside the
 *                key, account-scoped Base URL) keep working — see
 *                parseCloudflareCredentials().
 *
 * MODEL SPECIALTIES (0.6.156): discovery attaches a specialty to every model
 * (llm | image | embedding | audio | video | other) — Cloudflare alone lists
 * hundreds of models across tasks, so the manager UI filters by specialty.
 */

import { db } from '@blasti/db'
import { encrypt, decrypt, isEncryptedEnvelope } from './encryption'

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
  /**
   * 0.6.156 — provider-specific credential fields. NOT all providers use the
   * same credentials: Cloudflare needs BOTH the API token AND the account id.
   * `apiKey` is the primary field (apiKeyEncrypted column); every OTHER field
   * rides in extraEncrypted (JSON, encrypted). `secret` fields are masked in
   * every API response and never returned in full.
   */
  credentialFields: AiCredentialFieldSpec[]
}

/** One provider-specific credential field (rendered by the manager UI). */
export interface AiCredentialFieldSpec {
  id: string
  label: { en: string; fr: string; ar: string }
  required: boolean
  /** Masked in every response; sent once at creation/rotation, never back. */
  secret: boolean
  hint?: string
  /** Validation regex (source form) the value must match. */
  pattern?: string
  /** Static placeholder for the UI input. */
  placeholder?: string
}

const CF_ACCOUNT_ID_FIELD: AiCredentialFieldSpec = {
  id: 'accountId',
  label: { en: 'Account ID', fr: 'ID de compte', ar: 'معرّف الحساب' },
  required: true,
  secret: false, // account ids are not secrets — they appear in every REST URL
  pattern: '^[0-9a-f]{32}$',
  hint: 'dash.cloudflare.com → Workers AI (right sidebar) — 32 hex characters.',
  placeholder: '0123456789abcdef0123456789abcdef',
}

/** Primary credential field — every provider has exactly one (the API key). */
const PRIMARY_KEY_FIELD: AiCredentialFieldSpec = {
  id: 'apiKey',
  label: { en: 'API key', fr: 'Clé API', ar: 'مفتاح API' },
  required: true,
  secret: true,
}

export const AI_PROVIDERS: Record<AiProviderId, ProviderSpec> = {
  ZAI: {
    id: 'ZAI',
    defaultBase: 'https://api.z.ai/api/paas/v4',
    kind: 'openai-compatible',
    staticModels: ['glm-4.7-flash', 'glm-4.6', 'glm-4.5-flash', 'glm-4.5-air', 'glm-4-plus'],
    keyHint: 'Z.ai open platform key (api.z.ai) — same key family as the GLM flash models.',
    credentialFields: [PRIMARY_KEY_FIELD],
  },
  GEMINI: {
    id: 'GEMINI',
    defaultBase: 'https://generativelanguage.googleapis.com/v1beta',
    kind: 'gemini',
    // 0.7.15 — refreshed against the OFFICIAL Gemini models page
    // (ai.google.dev/gemini-api/docs/models, checked 2026-12-21):
    //   gemini-2.5-flash / gemini-2.5-pro  → DEPRECATED (auto-route only,
    //     access limited to accounts that used them before)
    //   gemini-2.0-flash / -lite, gemini-1.5-*  → SHUT DOWN
    //   gemini-3-pro-preview                    → SHUT DOWN
    // The old all-2.5 static list made every probe/auto default land on a
    // retired id that no longer answers (the admin could not change the test
    // target either — the UI never sent it). Current stable chat lineup:
    staticModels: [
      'gemini-4-hydrogen',
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-3.8-flash',
      'gemini-3.6-flash',
      'gemini-3.5-flash-lite',
      'gemini-2.5-flash-lite',
    ],
    keyHint: 'Google AI Studio key (aistudio.google.com/apikey) — starts with "AIza".',
    credentialFields: [PRIMARY_KEY_FIELD],
  },
  CLAUDE: {
    id: 'CLAUDE',
    defaultBase: 'https://api.anthropic.com/v1',
    kind: 'anthropic',
    // 0.7.15 — the 4.x/3.x lineup aged out of the current catalog (checked
    // 2026-12-21); the current generation is the 5.x family. Sonnet stays the
    // first entry so probes and auto-defaults stay mid-tier, not Opus-priced.
    staticModels: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5'],
    keyHint: 'Anthropic Console key (console.anthropic.com) — starts with "sk-ant-".',
    credentialFields: [PRIMARY_KEY_FIELD],
  },
  DEEPSEEK: {
    id: 'DEEPSEEK',
    defaultBase: 'https://api.deepseek.com/v1',
    kind: 'openai-compatible',
    staticModels: ['deepseek-chat', 'deepseek-reasoner'],
    keyHint: 'DeepSeek platform key (platform.deepseek.com) — starts with "sk-".',
    credentialFields: [PRIMARY_KEY_FIELD],
  },
  OPENAI: {
    id: 'OPENAI',
    defaultBase: 'https://api.openai.com/v1',
    kind: 'openai-compatible',
    // 0.7.15 — refreshed against the OFFICIAL OpenAI models page
    // (developers.openai.com/api/docs/models, checked 2026-12-21): the
    // gpt-4o/gpt-4.1/o4 family and the GPT-5/o3 snapshots are retired
    // (last snapshots shut down 2026-12-11). Current chat lineup:
    staticModels: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna'],
    keyHint: 'OpenAI platform key (platform.openai.com) — starts with "sk-".',
    credentialFields: [PRIMARY_KEY_FIELD],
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
      'Cloudflare Workers AI needs TWO credentials: the API token (My Profile → API Tokens, Workers AI:Edit template) AND the Account ID (dash.cloudflare.com → Workers AI). Enter them in the two fields below.',
    credentialFields: [
      { ...PRIMARY_KEY_FIELD, label: { en: 'API token', fr: 'Jeton API', ar: 'رمز API' } },
      CF_ACCOUNT_ID_FIELD,
    ],
  },
}

// ─── Service registry (code is the source of truth for the LIST of services) ─

export interface KnownAiService {
  serviceKey: string
  name: { en: string; fr: string; ar: string }
  description: { en: string; fr: string; ar: string }
  /**
   * 0.6.158 — execution kind. 'chat' services run through aiChatForService;
   * 'image' services run through aiImageForService (image-capable providers
   * only). The manager's "Test now" probe branches on this.
   */
  kind?: 'chat' | 'image'
}

export const KNOWN_AI_SERVICES: KnownAiService[] = [
  {
    serviceKey: 'translation-agent',
    kind: 'chat',
    name: { en: 'AI Translation Agent', fr: 'Agent de traduction IA', ar: 'وكيل الترجمة الذكي' },
    description: {
      en: 'Batched translation windows + local dictionary (agency names, descriptions, services, terminology, specialty catalogs).',
      fr: 'Fenêtres de traduction groupées + dictionnaire local (noms d’agences, descriptions, services, terminologie, catalogues de spécialités).',
      ar: 'دفعات الترجمة المجمّعة والقاموس المحلي (أسماء الوكالات، الأوصاف، الخدمات، المصطلحات، قوائم التخصصات).',
    },
  },
  {
    serviceKey: 'category-creation',
    kind: 'chat',
    name: { en: 'Category Creation Agent', fr: 'Agent de création de catégories', ar: 'وكيل إنشاء الفئات' },
    description: {
      en: 'Creates new categories: trilingual names, emoji icon, specialized terminology and the domain specialty catalog.',
      fr: 'Crée de nouvelles catégories : noms trilingues, icône emoji, terminologie spécialisée et catalogue de spécialités.',
      ar: 'ينشئ الفئات الجديدة: الأسماء الثلاثية، أيقونة الإيموجي، المصطلحات المتخصصة وقائمة تخصصات المجال.',
    },
  },
  {
    // 0.6.158 — the AI Poster Service joins the manager (STRICT RULE: every
    // AI service is registered here with its default/fallback key+model
    // managed from the AI Services Manager UI).
    serviceKey: 'poster-generation',
    kind: 'image',
    name: { en: 'AI Poster Generation', fr: 'Génération d’affiches IA', ar: 'توليد الملصقات بالذكاء الاصطناعي' },
    description: {
      en: 'Generates poster background art for the AI Poster Service (agency QR posters). Bind an image-capable key (Z.ai cogview / OpenAI images).',
      fr: 'Génère le fond artistique des affiches du service affiches IA (affiches QR des agences). Liez une clé compatible images (Z.ai cogview / OpenAI images).',
      ar: 'يولّد الخلفيات الفنية لملصقات الوكالات (خدمة الملصقات). اربط مفتاحاً يدعم توليد الصور (Z.ai cogview / OpenAI images).',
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
  } catch (err) {
    // If the stored value is a real encrypted envelope (e.g. ENCRYPTION_KEY rotated),
    // fail explicitly instead of sending raw ciphertext to the AI provider.
    if (typeof encrypted === 'string' && isEncryptedEnvelope(encrypted)) {
      throw new Error('Failed to decrypt stored API key — ENCRYPTION_KEY may have changed; re-enter this key.')
    }
    // Legacy plaintext rows remain readable.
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

// ─── Cloudflare Workers AI credentials (0.6.154, extra field 0.6.156) ────────
// Workers AI is account-scoped: every REST path needs /accounts/{account_id}/…
// next to the Bearer token. 0.6.156: the Account ID is a DEDICATED credential
// field stored in extraEncrypted — the legacy shapes ("ACCOUNT_ID:TOKEN"
// pasted inside the key, account-scoped Base URL) keep working so existing
// rows never break.

const CF_ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i
const CF_ACCOUNT_URL_RE = /\/accounts\/([0-9a-f]{32})/i

export type CloudflareCredentials = { accountId: string; token: string } | { error: string }

/** Parse the extraEncrypted JSON column into a plain record (never throws). */
export function parseKeyExtra(extraEncrypted: string | null | undefined): Record<string, string> {
  if (!extraEncrypted) return {}
  try {
    const obj = JSON.parse(decryptKey(extraEncrypted)) as unknown
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === 'string' && v.trim()) out[k] = v.trim()
    }
    return out
  } catch {
    return {}
  }
}

/**
 * Resolve (accountId, token) for a Cloudflare Workers AI key row.
 * Account-id precedence: dedicated extra field (0.6.156) → "ACCOUNT_ID:TOKEN"
 * inside the key → /accounts/ACCOUNT_ID inside the base URL. Token = the key
 * field itself (the "ACCOUNT_ID:TOKEN" pair form strips its prefix).
 * Anything else → { error } with the exact fix for the admin.
 */
export function parseCloudflareCredentials(apiKey: string, baseUrl?: string | null, extra?: Record<string, string> | null): CloudflareCredentials {
  const raw = String(apiKey || '').trim()
  const urlBase = trimBase(baseUrl)
  let accountId = ''
  let token = raw

  // Dedicated Account ID field wins when present.
  const fromExtra = String(extra?.accountId || '').trim()
  if (fromExtra && CF_ACCOUNT_ID_RE.test(fromExtra)) accountId = fromExtra

  if (!accountId) {
    // "ACCOUNT_ID<sep>TOKEN" — the separator forms Cloudflare dashboards are
    // copy-pasted into: ':', '/', ',', or plain whitespace around a 32-hex id.
    const pair = /^([0-9a-f]{32})\s*[:\/,.]\s*([\w\-]+)$/i.exec(raw)
    if (pair) {
      accountId = pair[1]
      token = pair[2]
    }
  }
  if (!accountId && urlBase) {
    const fromUrl = CF_ACCOUNT_URL_RE.exec(urlBase)
    if (fromUrl) accountId = fromUrl[1]
  }
  if (!accountId || !CF_ACCOUNT_ID_RE.test(accountId)) {
    return {
      error:
        'Cloudflare needs the Account ID together with the API token — fill the Account ID field (dash.cloudflare.com → Workers AI shows it, 32 hex characters).',
    }
  }
  if (!token) return { error: 'Cloudflare API token missing' }
  return { accountId, token }
}

/**
 * Validate the provider-specific extra credential fields (0.6.156) BEFORE a
 * key is saved/tested: required fields present, patterns matched, unknown
 * fields dropped. Returns { ok:true, values } (only known non-primary fields
 * of the provider) or { ok:false, error } naming the offending field.
 *
 * BACKWARD COMPATIBILITY: a Cloudflare key that already embeds its Account ID
 * ("ACCOUNT_ID:TOKEN" inside the key, or an account-scoped Base URL) passes
 * WITHOUT a dedicated accountId extra field — parseCloudflareCredentials()
 * resolves those legacy shapes at runtime, and the admin can migrate them to
 * the dedicated field any time via the edit dialog.
 */
export function validateProviderCredentials(
  provider: AiProviderId,
  extra?: Record<string, unknown> | null,
  context?: { apiKey?: string; baseUrl?: string | null },
): { ok: true; values: Record<string, string> } | { ok: false; error: string } {
  const input = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}
  const fields = AI_PROVIDERS[provider].credentialFields.filter((f) => f.id !== 'apiKey')
  const values: Record<string, string> = {}
  for (const field of fields) {
    const raw = String(input[field.id] ?? '').trim()
    if (!raw) {
      if (field.required) {
        // Cloudflare legacy shapes satisfy the Account ID requirement without
        // a dedicated field value.
        if (provider === 'CLOUDFLARE' && field.id === 'accountId') {
          const key = String(context?.apiKey || '')
          const base = String(context?.baseUrl || '')
          if (/^[0-9a-f]{32}\s*[:\/,.]\s*[\w\-]+$/i.test(key) || /\/accounts\/([0-9a-f]{32})/i.test(base)) continue
        }
        return { ok: false, error: `${field.label.en} is required for ${provider} keys` }
      }
      continue
    }
    if (field.pattern && !new RegExp(field.pattern, 'i').test(raw)) {
      return { ok: false, error: `${field.label.en} has an invalid format — ${field.hint || field.id}` }
    }
    values[field.id] = raw
  }
  return { ok: true, values }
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

// ─── Model-id heuristics (0.6.154, specialties 0.6.156) ───────────────────────

/**
 * 0.6.156 — MODEL SPECIALTIES. Discovery attaches one specialty per model so
 * the manager UI can filter (Cloudflare alone lists 100+ models across text,
 * image, audio, video and embedding tasks). Chat services only ever run 'llm'
 * models, so the probe/default pickers prefer that bucket.
 */
export type ModelSpecialty = 'llm' | 'image' | 'embedding' | 'audio' | 'video' | 'other'

export interface DiscoveredModel {
  id: string
  specialty: ModelSpecialty
}

/** Cloudflare Workers AI task.name → specialty. */
function specialtyOfCloudflareTask(task: string, id: string): ModelSpecialty {
  const t = String(task || '').toLowerCase()
  const m = String(id || '').toLowerCase()
  if (/text generation|summarization|translation|text classification|text-to-text/.test(t) || /\b(llama|qwen|gemma|mistral|glm|instruct|gpt-oss|deepseek-r|phi)/.test(m)) return 'llm'
  if (/embed/.test(t) || /embed/.test(m)) return 'embedding'
  if (/text-to-image|image-to-image|image generation/.test(t) || /(stable-diffusion|sdxl|flux|imagen)/.test(m)) return 'image'
  if (/image-to-text/.test(t) || /(vision|llava|vl)/.test(m)) return 'llm' // multimodal chat models
  if (/speech|audio|voice/.test(t) || /(whisper|tts|melotts|voz)/.test(m)) return 'audio'
  if (/video/.test(t) || /(video|sora)/.test(m)) return 'video'
  return 'other'
}

/** Id-shape fallback for providers whose list endpoints carry no task info. */
function specialtyOfModelId(id: string): ModelSpecialty {
  const m = String(id || '').toLowerCase()
  if (/embed/.test(m)) return 'embedding'
  if (/(dall-e|dalle|imagen|stable-diffusion|sdxl|flux|image-gen|cogview|gpt-image)/i.test(m)) return 'image'
  if (/(whisper|tts|audio|speech|voice)/.test(m)) return 'audio'
  if (/(sora|video|veo)/.test(m)) return 'video'
  if (/(vision|llava|-vl|-vlm)/.test(m)) return 'llm'
  return 'llm'
}

/**
 * Best probe/default candidate for a provider: prefer the registry's
 * known-good LLM ids, then any discovered llm-specialty id. Live discovery
 * lists EVERYTHING (preview, tts, image, embedding variants) whose first
 * alphabetical entry is often NOT a sane chat default — the probe used to
 * run on those and fail.
 */
function pickProbeModel(provider: AiProviderId, models: DiscoveredModel[]): string {
  const ids = models.map((m) => m.id)
  const statics = AI_PROVIDERS[provider].staticModels
  for (const s of statics) if (ids.includes(s)) return s
  const llmIds = models.filter((m) => m.specialty === 'llm').map((m) => m.id)
  if (llmIds.length > 0) {
    const unsuitable = /preview|exp[-_]|aqa|learnlm/i
    const sane = llmIds.filter((m) => !unsuitable.test(m))
    return sane[0] || llmIds[0]
  }
  return ids[0] || ''
}

/**
 * True when a model id PROVABLY belongs to a provider OTHER than `provider`
 * (glm-* on a Gemini key, gemini-* on a ZAI key, …). Stale service/key model
 * bindings left over from a previous provider used to ride along into the new
 * key's requests and 404 the whole chain — foreign ids are ignored in favour
 * of the key's own selection. Custom ids matching no pattern (private
 * gateways) are always trusted.
 */
function isForeignModel(provider: AiProviderId, model: string): boolean {
  const id = String(model || '').trim()
  if (!id) return false
  const patterns: Array<[AiProviderId, RegExp]> = [
    ['ZAI', /^glm[-_]/i],
    ['GEMINI', /^gemini/i],
    ['CLAUDE', /^claude[-_]/i],
    ['DEEPSEEK', /^deepseek/i],
    ['OPENAI', /^(gpt[-_]|chatgpt|o[1-9](-|$))/i],
    ['CLOUDFLARE', /^@cf\//i],
  ]
  return patterns.some(([p, re]) => p !== provider && re.test(id))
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
  /** Provider-specific extra credential values (e.g. Cloudflare accountId). */
  extra?: Record<string, string> | null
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
      const creds = parseCloudflareCredentials(opts.apiKey, opts.baseUrl, opts.extra)
      if ('error' in creds) return { ok: false, error: creds.error }
      const encodedModel = opts.model.split('/').map(encodeURIComponent).join('/')
      res = await fetch(`${cloudflareBase(opts.baseUrl)}/accounts/${creds.accountId}/ai/run/${encodedModel}`, {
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
      res = await fetch(`${base}/models/${encodeURIComponent(opts.model)}:generateContent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': opts.apiKey },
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
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string; thought?: boolean }> }
          finishReason?: string
        }>
        promptFeedback?: { blockReason?: string }
        error?: { message?: string; status?: string }
      }
      if (data.error?.message) return { ok: false, error: data.error.message, status: res.status }
      if (data.promptFeedback?.blockReason) {
        return { ok: false, error: `blocked by Gemini safety filters (${data.promptFeedback.blockReason})`, status: res.status }
      }
      // Thinking models (gemini-2.5-*) prepend reasoning parts flagged
      // thought:true — join ONLY the real answer parts or the strict JSON
      // contract downstream (translation windows) breaks with prose prefixes.
      const candidate = data.candidates?.[0]
      const content = (candidate?.content?.parts || [])
        .filter((p) => p.thought !== true)
        .map((p) => String(p.text || ''))
        .join('')
        .trim()
      if (!content) {
        const reason = candidate?.finishReason || ''
        return { ok: false, error: `empty response${reason ? ` (finishReason=${reason})` : ''}` }
      }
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
          ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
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
  /** Models WITH their specialty (0.6.156) — the UI filters on it. */
  models: DiscoveredModel[]
  /** 'live' = from the provider's list endpoint; 'static' = known-good ids. */
  source: 'live' | 'static'
  error?: string
}

const staticEntries = (provider: AiProviderId): DiscoveredModel[] =>
  AI_PROVIDERS[provider].staticModels.map((id) => ({ id, specialty: 'llm' as ModelSpecialty }))

/** Discover the models a key is allowed to use (live list → static fallback). */
export async function listProviderModels(
  provider: AiProviderId,
  apiKey: string,
  baseUrl?: string | null,
  extra?: Record<string, string> | null,
): Promise<ModelDiscovery> {
  const spec = AI_PROVIDERS[provider]
  const base = baseOf(provider, baseUrl)
  try {
    let entries: DiscoveredModel[] | null = null
    let discoveryError: string | undefined
    if (spec.kind === 'cloudflare') {
      // Workers AI /ai/models/search — paginated. 0.6.156: keep EVERY model
      // and attach its task-derived specialty (the UI filters; chat probing
      // only ever picks llm entries). Walk up to 6 pages of 100.
      const creds = parseCloudflareCredentials(apiKey, baseUrl, extra)
      if ('error' in creds) {
        return { ok: false, models: staticEntries(provider), source: 'static', error: creds.error }
      }
      entries = []
      const cfBase = cloudflareBase(baseUrl)
      for (let page = 1; page <= 6; page++) {
        const res = await fetch(`${cfBase}/accounts/${creds.accountId}/ai/models/search?per_page=100&page=${page}`, {
          headers: { Authorization: `Bearer ${creds.token}` },
          signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
        })
        if (!res.ok) {
          const body = await res.text().catch(() => '')
          discoveryError = `HTTP ${res.status} — ${body.slice(0, 200) || 'models search failed'}`
          entries = null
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
          entries = null
          break
        }
        for (const m of data.result || []) {
          const name = String(m.name || '')
          if (name) entries.push({ id: name, specialty: specialtyOfCloudflareTask(m.task?.name || '', name) })
        }
        const totalPages = Number(data.result_info?.total_pages || 1)
        if (page >= totalPages) break
      }
      if (entries !== null && entries.length === 0 && !discoveryError) {
        discoveryError = 'the account lists no models'
      }
    } else if (spec.kind === 'gemini') {
      const res = await fetch(`${base}/models?pageSize=200`, {
        headers: { 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      })
      if (res.ok) {
        const data = JSON.parse(await res.text().catch(() => '{}')) as {
          models?: Array<{ name?: string; supportedGenerationMethods?: string[] }>
        }
        // 0.6.156 — keep embeddings/tts/image models too (specialty-tagged):
        // the chat filter happens client-side so admins can SEE the whole
        // catalog; probe picks llm entries only.
        entries = (data.models || [])
          .map((m) => ({
            id: String(m.name || '').replace(/^models\//, ''),
            methods: m.supportedGenerationMethods || [],
          }))
          .filter((m) => m.id)
          .map((m) => ({
            id: m.id,
            specialty: (m.methods.includes('embedContent') ? 'embedding' : specialtyOfModelId(m.id)) as ModelSpecialty,
          }))
      }
    } else if (spec.kind === 'anthropic') {
      const res = await fetch(`${base}/models?limit=100`, {
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      })
      if (res.ok) {
        const data = JSON.parse(await res.text().catch(() => '{}')) as { data?: Array<{ id?: string }> }
        entries = (data.data || []).map((m) => String(m.id || '')).filter(Boolean).map((id) => ({ id, specialty: 'llm' as ModelSpecialty }))
      }
    } else {
      const res = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
      })
      if (res.ok) {
        const data = JSON.parse(await res.text().catch(() => '{}')) as { data?: Array<{ id?: string }> }
        entries = (data.data || []).map((m) => String(m.id || '')).filter(Boolean).map((id) => ({ id, specialty: specialtyOfModelId(id) }))
      }
    }
    if (entries && entries.length > 0) {
      // Sorted for a stable select list; duplicates removed.
      const seen = new Set<string>()
      const unique = entries.filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true))).sort((a, b) => a.id.localeCompare(b.id))
      return { ok: true, models: unique, source: 'live' }
    }
    return {
      ok: false,
      models: staticEntries(provider),
      source: 'static',
      error: discoveryError || (entries ? 'provider returned an empty model list' : 'model list endpoint unavailable — showing known-good ids'),
    }
  } catch (error) {
    return {
      ok: false,
      models: staticEntries(provider),
      source: 'static',
      error: (error as Error)?.message || 'model discovery failed — showing known-good ids',
    }
  }
}

// ─── Key testing (unregistered key material) ─────────────────────────────────

export interface KeyTestResult {
  ok: boolean
  message: string
  models: DiscoveredModel[]
  source: 'live' | 'static'
  /** Chat probe result when a model was testable. */
  chatOk?: boolean
  chatMessage?: string
}

/**
 * Test UNREGISTERED key material straight from the "Add key" form:
 * 1) list the models the key is allowed to use (validates auth),
 * 2) tiny chat round-trip with the provided/first LLM model (validates inference).
 */
export async function testAiKeyMaterial(opts: {
  provider: AiProviderId
  apiKey: string
  extra?: Record<string, string> | null
  baseUrl?: string | null
  model?: string | null
}): Promise<KeyTestResult> {
  const discovery = await listProviderModels(opts.provider, opts.apiKey, opts.baseUrl, opts.extra)
  const model = String(opts.model || '').trim() || pickProbeModel(opts.provider, discovery.models)
  const result: KeyTestResult = {
    ok: discovery.ok,
    message: discovery.ok ? 'key accepted — model list discovered' : discovery.error || 'key rejected',
    models: discovery.models,
    source: discovery.source,
  }
  if (!model) return result
  const explicitModel = String(opts.model || '').trim()
  if (explicitModel && specialtyOfModelId(explicitModel) === 'image') {
    result.chatOk = discovery.ok
    result.chatMessage = `image model ${explicitModel} selected — chat probe skipped`
    result.ok = discovery.ok
    if (discovery.ok) {
      result.message = `key OK — ${discovery.models.length} models available (image model ${explicitModel}; chat probe skipped)`
    }
    return result
  }
  const probe = await aiChatAttempt({
    provider: opts.provider,
    apiKey: opts.apiKey,
    extra: opts.extra ?? null,
    baseUrl: opts.baseUrl,
    model,
    messages: [
      { role: 'system', content: 'You are a connectivity probe. Reply with exactly: OK' },
      { role: 'user', content: 'Reply with OK' },
    ],
    // Thinking models (gemini-2.5-*, deepseek-reasoner…) can burn hundreds of
    // tokens reasoning before the one-word answer — 20 made the probe lie.
    maxTokens: 512,
    timeoutMs: TEST_TIMEOUT_MS,
  })
  result.chatOk = probe.ok
  result.chatMessage = probe.ok ? `model ${model} replied — OK` : `model ${model} probe failed: ${probe.error}`
  // 0.6.154 — the test tells the WHOLE truth: a key passes ONLY when the model
  // list answers (auth) AND the chat probe replies (inference). Before, a
  // probe failure was tolerated, so keys "passed" in the Add-key dialog and
  // then failed in real services — the translation agency fell back to the
  // legacy GLM key with no hint why.
  result.ok = discovery.ok && probe.ok
  if (!discovery.ok) {
    result.message = discovery.error || 'key rejected — the provider refused the model list request'
  } else if (!probe.ok) {
    result.message = `key auth OK — ${discovery.models.length} models listed, but the chat probe FAILED on ${model}: ${probe.error}. Pick another model below and re-test.`
  } else {
    result.message = `key OK — ${discovery.models.length} models available (probe ${model} replied)`
  }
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
  /** Provider-specific extra credential values (e.g. Cloudflare accountId). */
  extra: Record<string, string>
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
  key: {
    id: string
    label: string
    provider: string
    apiKeyEncrypted: string
    extraEncrypted?: string | null
    baseUrl: string | null
    model: string | null
    discoveredModels?: string | null
  } | null,
  model: string | null | undefined,
): AiServiceChainLink | null {
  if (!key) return null
  const provider = key.provider as AiProviderId
  if (!isAiProviderId(provider)) return null
  // Model precedence, with the 0.6.154 foreign-id guard AND the 0.7.15
  // live-list guard: the service's explicit model → the key's selected model
  // → the best model of the key's OWN discovered list → the provider's first
  // static known-good id.
  //
  // 0.7.15 — two dead-end paths this closes:
  //   1. A stale id from a DIFFERENT provider (glm-4.7-flash left on the
  //      service row when a Gemini key was bound) — skipped since 0.6.154.
  //   2. A RETIRED id that still looks native (gemini-2.5-flash pinned on the
  //      service or key row) — when the key owns a discovered model list and
  //      the stored id is no longer in it, it is skipped in favour of the
  //      list, instead of 404-ing every call forever on a model the provider
  //      shut down.
  // Keys without a discovered list (custom gateways, never probed) keep the
  // old trust-the-stored-id behaviour.
  const entries = parseDiscoveredModelEntries(key.discoveredModels)
  const known = new Set(entries.map((e) => e.id))
  const trusted = (id: string): boolean => Boolean(id) && !isForeignModel(provider, id) && (known.size === 0 || known.has(id))
  const serviceModel = String(model || '').trim()
  const keyModel = String(key.model || '').trim()
  const modelId = trusted(serviceModel)
    ? serviceModel
    : trusted(keyModel)
      ? keyModel
      : pickProbeModel(provider, entries) || AI_PROVIDERS[provider].staticModels[0]
  return {
    keyId: key.id,
    keyLabel: key.label,
    provider,
    apiKey: decryptKey(key.apiKeyEncrypted),
    extra: parseKeyExtra(key.extraEncrypted),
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
  // 0.7.00 (audit A7): an explicitly DISABLED service is a HARD block —
  // the admin kill-switch used to be illusory because disabled services
  // reported configured:false and callers silently fell back to the legacy
  // TranslationApiKey / bundled-SDK paths. enabled:false only occurs when a
  // service ROW exists (the missing-row case reports enabled:true), so this
  // guard never blocks an unconfigured service.
  if (!runtime.enabled) {
    void recordServiceCall(serviceKey, false, 'service disabled by the administrator')
    return { configured: true, ok: false, error: 'service disabled by the administrator' }
  }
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
      extra: link.extra,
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

// ─── IMAGE services (0.6.158 — poster generation) ─────────────────────────────

export interface AiImageServiceResult {
  configured: boolean
  ok: boolean
  /** Base64 PNG/JPEG payload (no data: prefix). */
  b64?: string
  mime?: string
  used?: 'default' | 'fallback'
  provider?: string
  model?: string
  error?: string
  attempts?: Array<{ used: 'default' | 'fallback'; provider: string; model: string; ok: boolean; error?: string }>
}

/**
 * Managed IMAGE call for a registered service (default → fallback), same
 * contract as aiChatForService. Image-capable wire paths:
 *   • ZAI          → POST {base}/images/generations  {model, prompt, size}
 *   • OPENAI       → POST {base}/images/generations  {model, prompt, size, n:1, response_format:'b64_json'}
 *   • others       → explicit "provider does not support image generation"
 *                     error so the chain walks to the fallback key.
 */
async function aiImageAttempt(input: {
  provider: AiProviderId
  apiKey: string
  extra: Record<string, string>
  baseUrl: string
  model: string
  prompt: string
  size?: string
  timeoutMs?: number
}): Promise<{ ok: boolean; b64?: string; mime?: string; error?: string }> {
  const { provider, apiKey, extra, baseUrl, model, prompt } = input
  const size = input.size || '1024x1024'
  // 0.6.158 — the service binding may carry a TEXT model id (linkOf falls
  // back to the provider's first static chat model). Normalize onto the
  // provider's IMAGE model family so a chat-model binding still generates.
  const IMAGE_MODEL_RE = /cogview|image|dall|flux|stable-?diffusion|sd3/i
  const effectiveModel = IMAGE_MODEL_RE.test(model)
    ? model
    : provider === 'ZAI'
      ? 'cogview-3-flash'
      : provider === 'OPENAI'
        ? 'gpt-image-2.6-flare' // 0.7.15 — gpt-image-1 retired (official models page, 2026-12-21)
        : model
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), input.timeoutMs ?? 180_000)
  try {
    if (provider === 'ZAI') {
      const res = await fetch(`${baseUrl}/images/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: effectiveModel, prompt, size }),
        signal: controller.signal,
      })
      const body = (await res.json().catch(() => null)) as { data?: Array<{ b64_json?: string; base64?: string; url?: string }>; error?: { message?: string } | string } | null
      if (!res.ok || !body) {
        const msg = typeof body?.error === 'string' ? body.error : (body?.error as { message?: string })?.message || `HTTP ${res.status}`
        return { ok: false, error: msg }
      }
      const item = body.data?.[0]
      if (item?.b64_json || item?.base64) return { ok: true, b64: (item.b64_json || item.base64) as string, mime: 'image/png' }
      if (item?.url) {
        const imgRes = await fetch(item.url, { signal: controller.signal })
        if (!imgRes.ok) return { ok: false, error: `artifact download failed (HTTP ${imgRes.status})` }
        const buf = Buffer.from(await imgRes.arrayBuffer())
        return { ok: true, b64: buf.toString('base64'), mime: imgRes.headers.get('content-type') || 'image/png' }
      }
      return { ok: false, error: 'image response contained no data' }
    }
    if (provider === 'OPENAI') {
      const res = await fetch(`${baseUrl}/images/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: effectiveModel, prompt, size, n: 1, response_format: 'b64_json' }),
        signal: controller.signal,
      })
      const body = (await res.json().catch(() => null)) as { data?: Array<{ b64_json?: string }>; error?: { message?: string } } | null
      if (!res.ok || !body) return { ok: false, error: body?.error?.message || `HTTP ${res.status}` }
      const b64 = body.data?.[0]?.b64_json
      return b64 ? { ok: true, b64, mime: 'image/png' } : { ok: false, error: 'image response contained no data' }
    }
    return { ok: false, error: `${provider} does not support image generation — bind a ZAI or OPENAI image key` }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return { ok: false, error: /abort/i.test(msg) ? 'image generation timed out' : msg }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * ONE managed image call for a registered image service (poster-generation):
 * default (key+model) first, on ANY failure the fallback. Writes the outcome
 * back onto the service row for the manager's health line.
 */
export async function aiImageForService(
  serviceKey: string,
  opts: { prompt: string; size?: string; timeoutMs?: number },
): Promise<AiImageServiceResult> {
  const runtime = await getAiServiceRuntime(serviceKey)
  // 0.7.00 (audit A7): hard block for explicitly disabled services (see
  // aiChatForService) — the poster engine must NOT bypass the manager with
  // the platform credential when the admin disabled the service.
  if (!runtime.enabled) {
    void recordServiceCall(serviceKey, false, 'service disabled by the administrator')
    return { configured: true, ok: false, error: 'service disabled by the administrator' }
  }
  if (!runtime.configured) {
    return { configured: false, ok: false, error: 'service not configured' }
  }

  const attempts: NonNullable<AiImageServiceResult['attempts']> = []
  const links: Array<{ used: 'default' | 'fallback'; link: AiServiceChainLink }> = []
  if (runtime.default) links.push({ used: 'default', link: runtime.default })
  if (runtime.fallback) links.push({ used: 'fallback', link: runtime.fallback })

  let lastError = 'no usable key'
  for (const { used, link } of links) {
    const attempt = await aiImageAttempt({
      provider: link.provider,
      apiKey: link.apiKey,
      extra: link.extra,
      baseUrl: link.baseUrl,
      model: link.model,
      prompt: opts.prompt,
      size: opts.size,
      timeoutMs: opts.timeoutMs,
    })
    attempts.push({ used, provider: link.provider, model: link.model, ok: attempt.ok, error: attempt.error })
    if (attempt.ok) {
      void recordServiceCall(serviceKey, true, `ok via ${used} (${link.provider} · ${link.model})`)
      return {
        configured: true,
        ok: true,
        b64: attempt.b64,
        mime: attempt.mime,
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
  const result = await testAiKeyMaterial({
    provider,
    apiKey: decryptKey(key.apiKeyEncrypted),
    extra: parseKeyExtra(key.extraEncrypted),
    baseUrl: key.baseUrl,
    model: model ?? key.model,
  })
  const update: Record<string, unknown> = {
    discoveredModels: JSON.stringify(result.models),
    lastTestAt: new Date(),
    lastTestOk: result.ok,
    lastTestMessage: result.message + (result.chatMessage ? ` — ${result.chatMessage}` : ''),
  }
  // 0.7.15 — STALE-SELECTION SELF-HEAL: when the fresh LIVE list no longer
  // contains the stored model id (provider retired it — gemini-2.5-flash,
  // gpt-4o…), drop the selection so runtime re-picks a known-good model
  // instead of calling the dead id forever. Static fallbacks never clear.
  if (result.source === 'live' && result.models.length > 0 && String(key.model || '').trim()) {
    const ids = new Set(result.models.map((m) => m.id))
    if (!ids.has(String(key.model).trim())) update.model = null
  }
  await db.aiApiKey.update({
    where: { id: keyId },
    data: update,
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
  const discovery = await listProviderModels(provider, decryptKey(key.apiKeyEncrypted), key.baseUrl, parseKeyExtra(key.extraEncrypted))
  const data: Record<string, unknown> = { discoveredModels: JSON.stringify(discovery.models) }
  // 0.7.15 — same stale-selection self-heal as testStoredAiKey: a LIVE list
  // that dropped the stored id clears it (auto re-pick beats a retired id).
  if (discovery.source === 'live' && discovery.models.length > 0 && String(key.model || '').trim()) {
    const ids = new Set(discovery.models.map((m) => m.id))
    if (!ids.has(String(key.model).trim())) data.model = null
  }
  await db.aiApiKey.update({
    where: { id: keyId },
    data,
  })
  return discovery
}

/** Parse the discoveredModels JSON column into plain ids (legacy + current). */
export function parseDiscoveredModels(json: string | null | undefined): string[] {
  return parseDiscoveredModelEntries(json).map((m) => m.id)
}

/**
 * Parse the discoveredModels JSON column into {id, specialty} entries.
 * 0.6.156 rows are objects; pre-0.6.156 rows hold plain string ids — those
 * get an id-shape specialty so old rows render correctly without migration.
 */
export function parseDiscoveredModelEntries(json: string | null | undefined): DiscoveredModel[] {
  try {
    const arr = JSON.parse(String(json || '[]')) as unknown
    if (!Array.isArray(arr)) return []
    const out: DiscoveredModel[] = []
    for (const item of arr) {
      if (typeof item === 'string' && item.length > 0) {
        out.push({ id: item, specialty: specialtyOfModelId(item) })
      } else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id) {
        const s = (item as { specialty?: unknown }).specialty
        const specialty: ModelSpecialty =
          s === 'llm' || s === 'image' || s === 'embedding' || s === 'audio' || s === 'video' || s === 'other' ? s : specialtyOfModelId((item as { id: string }).id)
        out.push({ id: (item as { id: string }).id, specialty })
      }
    }
    return out
  } catch {
    return []
  }
}
