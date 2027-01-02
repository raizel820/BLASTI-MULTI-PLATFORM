/**
 * BLASTI AI Translation Agent (0.6.61) — GLM-flash powered, dictionary-first.
 *
 * WHAT IT DOES (and NOTHING else — the prompt contract is deliberately
 * rigid): translate user-typed content between the three app languages
 * (ar/en/fr) and, ONLY for a brand-new agency category, pick ONE suitable
 * emoji icon. Everything the agent produces is stored in the local
 * dictionary (TranslationEntry) with its translation key, and the dictionary
 * is consulted FIRST on every future need — the agent is only called for
 * vocabulary it has never seen. The dictionary unit is the WHOLE source
 * string (normalized, sha256-keyed), so it handles single words AND full
 * sentences equally.
 *
 * CAPACITY GATE: the agent NEVER runs per-request. Jobs accumulate in
 * TranslationJob and are processed in ONE batched LLM call every N minutes
 * (config.intervalMinutes, default 5) by startTranslationAgentScheduler().
 * Results are validated, sorted, and applied to the referencing rows
 * (agency name/description, service names, category names, category terms)
 * — only EMPTY target fields are filled, so manual edits are never overrun.
 *
 * PROVIDERS: an active TranslationApiKey with real key material (an explicit
 * 'openai-compatible' entry, or a z.ai platform key pasted under 'zai') wins
 * — z.ai base is the default; otherwise the bundled z-ai-web-dev-sdk is used.
 * 0.6.64: the model is PINNED to glm-4.7-flash (free flash tier) in ALL
 * cases. Transient flash-tier errors (1305/429/5xx) are retried automatically.
 */

import { createHash } from 'node:crypto'
import { db } from '@blasti/db'
import { CATEGORY_TERM_KEYS, createMissingBuiltInTermRows } from './ensure-category-dictionary'
import { invalidateResponseCacheTag } from './response-cache'
// 0.6.152 — AI SERVICES MANAGER: when a registered service (translation-agent
// / category-creation) has a default/fallback key+model bound on the AI
// Services Manager page, the managed chain resolves BEFORE the legacy
// TranslationApiKey path below.
import { aiChatForService } from './ai-manager'

// ─── Action trail (0.6.62 — Logs Manager + Category Language page) ──────────

export type AgentLogAction =
  | 'ENQUEUE_AGENCY' | 'ENQUEUE_CATEGORY' | 'CREATE_CATEGORY'
  | 'BATCH_RUN' | 'BATCH_FAIL' | 'KEY_TEST' | 'PROCESS_NOW'
  | 'SETTINGS_UPDATE' | 'KEY_CREATE' | 'KEY_UPDATE' | 'KEY_DELETE'
  | 'DICTIONARY_EDIT' | 'DICTIONARY_DELETE'
  | 'RETRY_JOB' | 'RETRY_ALL_FAILED' | 'RETRY_QUEUE_HEAL' | 'TERMS_AUDIT_TOPUP'
  | 'LOGS_EXPORT'

export interface AgentLogInput {
  action: AgentLogAction
  status?: 'success' | 'error' | 'info'
  summary: string
  details?: Record<string, unknown>
  refType?: string | null
  refId?: string | null
  /** 'scheduler' | 'admin:<userId>' | 'owner:<userId>' | 'system'. */
  actor?: string
  provider?: string | null
  durationMs?: number | null
}

/**
 * Append ONE row to the agent action trail (TranslationAgentLog). The trail
 * feeds the Logs Manager's "Translation agent" tab AND the per-category call
 * log on the Category Language page. Logging must NEVER break its caller —
 * every failure is swallowed after a console warning.
 */
export async function logAgentAction(input: AgentLogInput): Promise<void> {
  try {
    await db.translationAgentLog.create({
      data: {
        action: input.action,
        status: input.status ?? 'success',
        summary: String(input.summary || '').slice(0, 500),
        details: input.details ? JSON.stringify(input.details).slice(0, 8000) : null,
        refType: input.refType ?? null,
        refId: input.refId ?? null,
        actor: input.actor || 'system',
        provider: input.provider ?? null,
        durationMs:
          typeof input.durationMs === 'number' && Number.isFinite(input.durationMs)
            ? Math.round(input.durationMs)
            : null,
      },
    })
  } catch (error) {
    console.warn('[translation-agent] action-log failed:', (error as Error)?.message || error)
  }
}

// ─── Constants ───────────────────────────────────────────────────────────────

export const AGENT_LANGS = ['ar', 'en', 'fr'] as const
export type AgentLang = (typeof AGENT_LANGS)[number]

/** Maximum source text accepted (agency descriptions stay well under this). */
const MAX_SOURCE_CHARS = 2000
/**
 * 0.6.98 — RETRY QUEUE: a failed job goes back to 'pending' with
 * nextRetryAt = now + RETRY_DELAY_MS (the WAITING QUEUE) and is retried
 * automatically up to FIVE attempts, then parked as 'failed'. Parked jobs
 * never retry on their own — the admin's "Retry" button (single + retry-all)
 * re-queues them with a fresh attempt budget any time.
 */
const MAX_JOB_ATTEMPTS = 5
/** Delay before the automatic retry of a failed job (3 minutes). */
const RETRY_DELAY_MS = 3 * 60_000
/** create-category jobs processed per window (each also asks for an icon). */
const MAX_CATEGORY_JOBS_PER_RUN = 5
/**
 * 0.6.98 — specialty catalog size the agent is asked to derive for a category
 * without one (the "specialties words" list of the category-language
 * directive). Enough to be useful, small enough for one flash window.
 */
const CATEGORY_SPECIALTIES_COUNT = 12
/** Hard LLM call timeout — a stuck provider must never wedge the window. */
const LLM_TIMEOUT_MS = 120_000

// ─── Provider constants (0.6.63 — verified against the live z.ai platform) ──

/** Default OpenAI-compatible base for the z.ai open platform. */
const ZAI_DEFAULT_BASE = 'https://api.z.ai/api/paas/v4'
/**
 * 0.6.64 — PINNED MODEL, admin decision: the agent calls the free flash
 * model on the z.ai open platform in ALL cases. Nothing can point it at a
 * different model anymore — not a hand-typed id on a stored key, not the
 * editable settings field (now display-only), nothing. `glm-4.6-flash` —
 * the old default — DOES NOT EXIST on api.z.ai (live-verified: error 1211
 * "Unknown Model"), which is exactly why stored-key connections kept
 * failing; every stored/typed id is ignored and every DB row is re-stamped
 * with the pinned id at boot (see the heal in startTranslationAgentScheduler).
 */
export const DEFAULT_AGENT_MODEL = 'glm-4.7-flash'

/** A stored 'zai'-provider key counts as REAL key material unless it is the placeholder. */
function isRealKeyMaterial(apiKey: string | null | undefined): boolean {
  const s = String(apiKey ?? '').trim()
  return s.length > 0 && s !== 'SDK-MANAGED'
}

/**
 * Transient provider failures worth retrying: HTTP 429, any 5xx, and the
 * z.ai flash-tier saturation error 1305 ("temporarily overloaded") —
 * live-verified to clear within a few seconds on retry. Definitive errors
 * (401/403 auth, 1113 balance, 1211 unknown model, 400 body) fail fast.
 */
function isRetryableHttpFailure(status: number, body: string): boolean {
  if (status === 429 || status >= 500) return true
  return /"code"\s*:\s*"1305"/.test(body)
}

/** True when the base URL is a GLM-native endpoint that accepts `thinking`. */
function supportsThinkingDisable(base: string): boolean {
  return /z\.ai|bigmodel\.cn/i.test(base)
}

const REF_TYPES = ['agency', 'service', 'branch', 'counter', 'agency-category', 'category-term', 'user'] as const
type RefType = (typeof REF_TYPES)[number]

/** Fields the agent may ever write, per ref type (strict whitelist). */
const APPLYABLE_FIELDS: Record<RefType, ReadonlySet<string>> = {
  // 0.6.98 — agency gains the address columns; 'user' covers staff/owner
  // display names (transliteration into the other app languages).
  // 0.7.00 (audit A9) — branches and counters joined the coverage: the UI
  // allows trilingual entry, but owners typing one language left the other
  // columns empty forever (the agent never covered these ref types).
  agency: new Set(['nameAr', 'nameFr', 'descriptionAr', 'descriptionFr', 'addressAr', 'addressFr']),
  service: new Set(['nameAr', 'nameFr']),
  branch: new Set(['nameAr', 'nameFr']),
  counter: new Set(['nameAr', 'nameFr']),
  'agency-category': new Set(['nameAr', 'nameFr']),
  'category-term': new Set(['valueAr', 'valueEn', 'valueFr']),
  user: new Set(['fullNameAr', 'fullNameFr']),
}

// ─── Small helpers ───────────────────────────────────────────────────────────

export function sanitizeLang(v: unknown): AgentLang {
  const s = String(v ?? '').trim().toLowerCase()
  return (AGENT_LANGS as readonly string[]).includes(s) ? (s as AgentLang) : 'en'
}

/** Dictionary identity: collapse all whitespace variants, then hash. */
export function normalizeForDictionary(text: string): string {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

export function hashText(text: string): string {
  return createHash('sha256').update(normalizeForDictionary(text), 'utf8').digest('hex')
}

/**
 * Light source-language guess for fields whose language is NOT known
 * (e.g. a category base `name` typed months ago). The creation flow does not
 * need this — it passes the UI language explicitly (authoritative).
 * French must also match UNACCENTED text ("Cabinet dentaire") — hence the
 * stopword markers, safe inside the 3-language universe (ar/en/fr).
 */
const FRENCH_MARKERS_RE =
  /\b(le|la|les|des|du|de|un|une|et|pour|avec|dans|sur|au|aux|d'|l'|qu'|centre|cabinet|clinique|institut|salon|agence|societe|société|pharmacie|laboratoire)\b/i

export function detectLang(text: string): AgentLang {
  const s = String(text || '')
  if (/[\u0600-\u06FF]/.test(s)) return 'ar'
  if (/[àâçéèêëîïôùûüœÀÂÇÉÈÊËÎÏÔÙÛÜŒ]/.test(s)) return 'fr'
  if (FRENCH_MARKERS_RE.test(s)) return 'fr'
  return 'en'
}

/** Exactly one emoji glyph (the icon contract for new categories). */
function isValidEmojiIcon(v: unknown): v is string {
  const s = String(v ?? '').trim()
  try {
    return [...s].length === 1 && /\p{Extended_Pictographic}/u.test(s)
  } catch {
    return /\u{1F300}-\u{1FAFF}|[\u{2600}-\u{27BF}]/u.test(s)
  }
}

function empty(v: unknown): boolean {
  return v === null || v === undefined || String(v).trim() === ''
}

// ─── Config ──────────────────────────────────────────────────────────────────

export async function getAgentConfig() {
  const existing = await db.translationAgentConfig.findUnique({ where: { id: 'singleton' } })
  if (existing) return existing
  return db.translationAgentConfig.create({ data: { id: 'singleton' } })
}

// ─── Apply (dictionary hits + batch results) ────────────────────────────────

/**
 * Write a translation into ONE whitelisted field of the referencing row —
 * ONLY when that field is currently empty (manual content always wins).
 * Returns true when a write actually happened.
 */
async function applyTranslation(
  refType: RefType,
  refId: string,
  field: string,
  targetText: string,
): Promise<boolean> {
  const text = String(targetText || '').trim()
  if (!text || !REF_TYPES.includes(refType)) return false
  if (!APPLYABLE_FIELDS[refType]?.has(field)) return false

  try {
    if (refType === 'agency') {
      const row = await db.agency.findUnique({ where: { id: refId }, select: { [field]: true } })
      if (!row || !empty((row as Record<string, unknown>)[field])) return false
      await db.agency.update({ where: { id: refId }, data: { [field]: text } })
      return true
    }
    if (refType === 'service') {
      const row = await db.service.findUnique({ where: { id: refId }, select: { [field]: true } })
      if (!row || !empty((row as Record<string, unknown>)[field])) return false
      await db.service.update({ where: { id: refId }, data: { [field]: text } })
      return true
    }
    // 0.7.00 (audit A9) — branch / counter name columns.
    if (refType === 'branch') {
      const row = await db.branch.findUnique({ where: { id: refId }, select: { [field]: true } })
      if (!row || !empty((row as Record<string, unknown>)[field])) return false
      await db.branch.update({ where: { id: refId }, data: { [field]: text } })
      return true
    }
    if (refType === 'counter') {
      const row = await db.counter.findUnique({ where: { id: refId }, select: { [field]: true } })
      if (!row || !empty((row as Record<string, unknown>)[field])) return false
      await db.counter.update({ where: { id: refId }, data: { [field]: text } })
      return true
    }
    if (refType === 'agency-category') {
      const row = await db.agencyCategory.findUnique({ where: { id: refId }, select: { [field]: true } })
      if (!row || !empty((row as Record<string, unknown>)[field])) return false
      await db.agencyCategory.update({ where: { id: refId }, data: { [field]: text } })
      return true
    }
    // 0.6.98 — staff/owner display names (transliteration).
    if (refType === 'user') {
      const row = await db.user.findUnique({ where: { id: refId }, select: { [field]: true } })
      if (!row || !empty((row as Record<string, unknown>)[field])) return false
      await db.user.update({ where: { id: refId }, data: { [field]: text } })
      return true
    }
    // category-term
    const row = await db.categoryTerm.findUnique({ where: { id: refId }, select: { [field]: true } })
    if (!row || !empty((row as Record<string, unknown>)[field])) return false
    await db.categoryTerm.update({ where: { id: refId }, data: { [field]: text } })
    return true
  } catch (error) {
    console.warn(`[translation-agent] apply failed (${refType}/${field}):`, (error as Error)?.message || error)
    return false
  }
}

async function storeDictionaryEntry(input: {
  sourceText: string
  sourceLang: AgentLang
  targetLang: AgentLang
  targetText: string
  domain: string
  key?: string | null
  origin?: 'agent' | 'manual'
}): Promise<void> {
  const sourceText = normalizeForDictionary(input.sourceText).slice(0, MAX_SOURCE_CHARS)
  const targetText = String(input.targetText || '').trim()
  if (!sourceText || !targetText) return
  try {
    await db.translationEntry.upsert({
      where: {
        sourceHash_sourceLang_targetLang: {
          sourceHash: hashText(sourceText),
          sourceLang: input.sourceLang,
          targetLang: input.targetLang,
        },
      },
      create: {
        sourceHash: hashText(sourceText),
        sourceLang: input.sourceLang,
        sourceText,
        targetLang: input.targetLang,
        targetText: targetText.slice(0, 4000),
        domain: input.domain || 'general',
        key: input.key ?? null,
        origin: input.origin ?? 'agent',
      },
      update: {
        targetText: targetText.slice(0, 4000),
        origin: input.origin ?? 'agent',
        usageCount: { increment: 1 },
      },
    })
  } catch (error) {
    console.warn('[translation-agent] dictionary store failed:', (error as Error)?.message || error)
  }
}

// ─── Enqueue (dictionary-first) ─────────────────────────────────────────────

export interface EnqueueTextOptions {
  text: string
  sourceLang: AgentLang
  domain: string
  key?: string | null
  refType: RefType
  refId: string
  field: string
}

export interface EnqueueSummary {
  queued: number
  applied: number
  skipped: number
}

/**
 * Queue ONE source string for translation into the two other languages —
 * dictionary hits apply IMMEDIATELY (no agent cost), misses become jobs for
 * the next 5-minute window.
 */
export async function enqueueTextTranslation(opts: EnqueueTextOptions): Promise<EnqueueSummary> {
  const summary: EnqueueSummary = { queued: 0, applied: 0, skipped: 0 }
  const text = normalizeForDictionary(opts.text)
  if (!text || text.length > MAX_SOURCE_CHARS) {
    summary.skipped++
    return summary
  }
  const sourceLang = sanitizeLang(opts.sourceLang)
  const hash = hashText(text)

  for (const targetLang of AGENT_LANGS) {
    if (targetLang === sourceLang) continue
    try {
      const entry = await db.translationEntry.findUnique({
        where: { sourceHash_sourceLang_targetLang: { sourceHash: hash, sourceLang, targetLang } },
      })
      if (entry?.targetText) {
        // Dictionary hit — apply now, count the usage, zero agent cost.
        if (await applyTranslation(opts.refType, opts.refId, opts.field, entry.targetText)) summary.applied++
        else summary.skipped++
        await db.translationEntry.update({ where: { id: entry.id }, data: { usageCount: { increment: 1 } } })
        continue
      }
      const dup = await db.translationJob.findFirst({
        where: {
          type: 'translate-text',
          status: { in: ['pending', 'processing'] },
          sourceHash: hash,
          sourceLang,
          targetLang,
          refType: opts.refType,
          refId: opts.refId,
          field: opts.field,
        },
        select: { id: true },
      })
      if (dup) {
        summary.skipped++
        continue
      }
      await db.translationJob.create({
        data: {
          type: 'translate-text',
          status: 'pending',
          sourceHash: hash,
          sourceLang,
          targetLang,
          sourceText: text,
          domain: opts.domain,
          key: opts.key ?? null,
          refType: opts.refType,
          refId: opts.refId,
          field: opts.field,
        },
      })
      summary.queued++
    } catch (error) {
      console.warn('[translation-agent] enqueue failed:', (error as Error)?.message || error)
      summary.skipped++
    }
  }
  return summary
}

function mergeSummaries(target: EnqueueSummary, add: EnqueueSummary): void {
  target.queued += add.queued
  target.applied += add.applied
  target.skipped += add.skipped
}

/**
 * 0.7.00 (audit A8/A9) — trilingual name coverage for a simple-named entity
 * (service / branch / counter) created or renamed AFTER the agency-setup
 * path (which only covered its inline services). Dictionary-first, batched
 * for the agent windows, never blocks or fails the caller.
 */
export async function enqueueEntityNameTranslations(input: {
  refType: 'service' | 'branch' | 'counter'
  refId: string
  name: string
  nameAr?: string | null
  nameFr?: string | null
  contentLanguage?: string | null
}): Promise<EnqueueSummary> {
  const total: EnqueueSummary = { queued: 0, applied: 0, skipped: 0 }
  try {
    const text = normalizeForDictionary(input.name)
    if (!text || text.length > MAX_SOURCE_CHARS) return total
    const sourceLang = input.contentLanguage ? sanitizeLang(input.contentLanguage) : detectLang(text)
    const canonField = nameFieldFor(sourceLang)
    if (canonField && empty(canonField === 'nameAr' ? input.nameAr : input.nameFr)) {
      await copySourceCanonical(input.refType, input.refId, canonField, text)
    }
    for (const targetLang of AGENT_LANGS) {
      if (targetLang === sourceLang) continue
      const field = nameFieldFor(targetLang)
      if (!field) continue
      if (!empty(targetLang === 'ar' ? input.nameAr : input.nameFr)) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text,
        sourceLang,
        domain: input.refType,
        refType: input.refType,
        refId: input.refId,
        field,
      }))
    }
  } catch (error) {
    console.warn(`[translation-agent] entity-name enqueue failed (${input.refType}):`, (error as Error)?.message || error)
  }
  return total
}

/**
 * Fill the source-language canonical column by COPY (never via the agent):
 * text typed in the Arabic UI also lands in nameAr/descriptionAr, etc. The
 * base `name`/`description` column doubles as the English display, so an
 * English-typed string needs no copy.
 */
async function copySourceCanonical(
  refType: RefType,
  refId: string,
  field: 'nameAr' | 'nameFr' | 'descriptionAr' | 'descriptionFr' | 'valueAr' | 'valueEn' | 'valueFr',
  text: string,
): Promise<void> {
  if (!text.trim()) return
  await applyTranslation(refType, refId, field, text)
}

/** Explicit target column for a language on agency/service rows (base column = EN display). */
function nameFieldFor(lang: AgentLang): 'nameAr' | 'nameFr' | null {
  if (lang === 'ar') return 'nameAr'
  if (lang === 'fr') return 'nameFr'
  return null // 'en' lives in the base column — never overwritten by the agent
}

/**
 * One-call enqueue for the agency-creation flow: agency name, description,
 * ADDRESS, owner display name and every service name the owner typed in ONE
 * language. The base column keeps exactly what was typed; the agent fills
 * only the EMPTY explicit language columns. 0.6.98 — coverage extended with
 * the address (addressAr/addressFr) and person names (User.fullNameAr/Fr,
 * transliteration) per the agencies-language directive. Never throws.
 */
export async function enqueueAgencyContentTranslations(input: {
  agencyId: string
  name: string
  nameAr?: string | null
  nameFr?: string | null
  description?: string | null
  descriptionAr?: string | null
  descriptionFr?: string | null
  /** Street address as typed — language detected heuristically. */
  address?: string | null
  addressAr?: string | null
  addressFr?: string | null
  /** The agency OWNER's display name (User.fullName). */
  owner?: { id: string; fullName: string; fullNameAr?: string | null; fullNameFr?: string | null } | null
  /** Staff members to cover (User rows linked to the agency). */
  staff?: Array<{ id: string; fullName: string; fullNameAr?: string | null; fullNameFr?: string | null }>
  services?: Array<{ id: string; name: string; nameAr?: string | null; nameFr?: string | null }>
  contentLanguage?: string | null
  /** Trail actor (who triggered the enqueue) — defaults to 'system'. */
  actor?: string
}): Promise<EnqueueSummary> {
  const total: EnqueueSummary = { queued: 0, applied: 0, skipped: 0 }
  // 0.6.98 — on UPDATE the content language is unknown → detect it from the
  // name itself (Arabic script / French markers), instead of defaulting to
  // 'en' which would mistranslate an Arabic-typed name.
  const nameProbe = normalizeForDictionary(input.name || input.description || '')
  const sourceLang = input.contentLanguage ? sanitizeLang(input.contentLanguage) : detectLang(nameProbe)

  // ── Agency name ──
  const name = normalizeForDictionary(input.name)
  if (name) {
    // Canonical copy for the source language column (ar→nameAr, fr→nameFr).
    const canonField = nameFieldFor(sourceLang)
    if (canonField && empty(canonField === 'nameAr' ? input.nameAr : input.nameFr)) {
      await copySourceCanonical('agency', input.agencyId, canonField, name)
    }
    for (const targetLang of AGENT_LANGS) {
      if (targetLang === sourceLang) continue
      const field = nameFieldFor(targetLang)
      if (!field) continue // en target → base column holds the typed text already
      if (!empty(targetLang === 'ar' ? input.nameAr : input.nameFr)) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text: name, sourceLang, domain: 'agency', refType: 'agency', refId: input.agencyId, field,
      }))
    }
  }

  // ── Agency description ──
  const description = normalizeForDictionary(input.description || '')
  if (description) {
    const canonField = sourceLang === 'ar' ? 'descriptionAr' : sourceLang === 'fr' ? 'descriptionFr' : null
    if (canonField && empty(canonField === 'descriptionAr' ? input.descriptionAr : input.descriptionFr)) {
      await copySourceCanonical('agency', input.agencyId, canonField, description)
    }
    for (const targetLang of AGENT_LANGS) {
      if (targetLang === sourceLang) continue
      const field = targetLang === 'ar' ? 'descriptionAr' : targetLang === 'fr' ? 'descriptionFr' : null
      if (!field) continue
      if (!empty(targetLang === 'ar' ? input.descriptionAr : input.descriptionFr)) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text: description, sourceLang, domain: 'agency', refType: 'agency', refId: input.agencyId, field,
      }))
    }
  }

  // ── Agency address (0.6.98) — the address language is NOT authoritative
  // (owners type it in any script), so it is detected heuristically. Only
  // the ar/fr columns are agent-filled; the base column stays the EN display.
  const address = normalizeForDictionary(input.address || '')
  if (address && address.length <= MAX_SOURCE_CHARS) {
    const addressSourceLang = detectLang(address)
    for (const targetLang of AGENT_LANGS) {
      if (targetLang === addressSourceLang || targetLang === 'en') continue
      const field = targetLang === 'ar' ? 'addressAr' : 'addressFr'
      if (!empty(targetLang === 'ar' ? input.addressAr : input.addressFr)) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text: address, sourceLang: addressSourceLang, domain: 'agency',
        refType: 'agency', refId: input.agencyId, field,
      }))
    }
  }

  // ── Person names (0.6.98) — owner + staff: transliteration into the two
  // other languages (e.g. "أحمد بن عمر" → "Ahmed Ben Omar"). Only EMPTY
  // explicit columns are filled; the base fullName is never touched.
  for (const person of [input.owner, ...(input.staff || [])]) {
    if (!person?.id) continue
    const personName = normalizeForDictionary(person.fullName)
    if (!personName || personName.length > 120) continue
    const personSourceLang = detectLang(personName)
    for (const targetLang of AGENT_LANGS) {
      if (targetLang === personSourceLang || targetLang === 'en') continue
      const field = targetLang === 'ar' ? 'fullNameAr' : 'fullNameFr'
      if (!empty(targetLang === 'ar' ? person.fullNameAr : person.fullNameFr)) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text: personName, sourceLang: personSourceLang, domain: 'staff',
        refType: 'user', refId: person.id, field,
      }))
    }
  }

  // ── Service names ──
  for (const svc of input.services || []) {
    const svcName = normalizeForDictionary(svc.name)
    if (!svcName) continue
    const canonField = nameFieldFor(sourceLang)
    if (canonField && empty(canonField === 'nameAr' ? svc.nameAr : svc.nameFr)) {
      await copySourceCanonical('service', svc.id, canonField, svcName)
    }
    for (const targetLang of AGENT_LANGS) {
      if (targetLang === sourceLang) continue
      const field = nameFieldFor(targetLang)
      if (!field) continue
      if (!empty(targetLang === 'ar' ? svc.nameAr : svc.nameFr)) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text: svcName, sourceLang, domain: 'service', refType: 'service', refId: svc.id, field,
      }))
    }
  }

  // Action trail — one row per agency-content enqueue (never per string).
  if (total.queued > 0 || total.applied > 0) {
    await logAgentAction({
      action: 'ENQUEUE_AGENCY',
      status: total.queued > 0 ? 'success' : 'info',
      summary: `agency content → ${total.queued} queued for the agent, ${total.applied} served from the dictionary, ${total.skipped} skipped`,
      details: {
        ...total,
        name: (input.name || '').slice(0, 80),
        contentLanguage: sourceLang,
        services: (input.services || []).length,
      },
      refType: 'agency',
      refId: input.agencyId,
      actor: input.actor,
    })
  }

  return total
}

/**
 * 0.6.98 — queue the transliteration of ONE person's display name (a newly
 * created/linked staff member or an owner whose name changed). Fire-and-forget
 * safe: never throws, one trail row when something was queued/applied.
 */
export async function enqueueUserNameTranslation(person: {
  id: string
  fullName: string
  fullNameAr?: string | null
  fullNameFr?: string | null
}, actor?: string): Promise<EnqueueSummary> {
  const total: EnqueueSummary = { queued: 0, applied: 0, skipped: 0 }
  try {
    const personName = normalizeForDictionary(person.fullName)
    if (!personName || personName.length > 120) return total
    const personSourceLang = detectLang(personName)
    for (const targetLang of AGENT_LANGS) {
      if (targetLang === personSourceLang || targetLang === 'en') continue
      const field = targetLang === 'ar' ? 'fullNameAr' : 'fullNameFr'
      if (!empty(targetLang === 'ar' ? person.fullNameAr : person.fullNameFr)) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text: personName, sourceLang: personSourceLang, domain: 'staff',
        refType: 'user', refId: person.id, field,
      }))
    }
    if (total.queued > 0 || total.applied > 0) {
      await logAgentAction({
        action: 'ENQUEUE_AGENCY',
        status: 'success',
        summary: `person name → ${total.queued} queued, ${total.applied} applied from the dictionary ("${personName.slice(0, 60)}")`,
        details: { ...total, userId: person.id, name: personName.slice(0, 80) },
        refType: 'user',
        refId: person.id,
        actor: actor || 'system',
      })
    }
  } catch (error) {
    console.warn('[translation-agent] user-name enqueue failed:', (error as Error)?.message || error)
  }
  return total
}

/**
 * Category Language page — enqueue the category NAME + every term override
 * still missing translations. Source language per string: explicit columns
 * carry their own language; the base `name` is detected heuristically.
 */
export async function enqueueCategoryTranslations(categoryId: string, actor?: string): Promise<EnqueueSummary> {
  const total: EnqueueSummary = { queued: 0, applied: 0, skipped: 0 }
  const category = await db.agencyCategory.findUnique({
    where: { id: categoryId },
    include: { terms: true },
  })
  if (!category) return total

  // ── Category name: fill only the EMPTY explicit columns ──
  const candidates: Array<{ lang: AgentLang; text: string }> = []
  if (category.nameAr?.trim()) candidates.push({ lang: 'ar', text: category.nameAr.trim() })
  if (category.nameFr?.trim()) candidates.push({ lang: 'fr', text: category.nameFr.trim() })
  if (category.name.trim()) candidates.push({ lang: detectLang(category.name), text: category.name.trim() })
  const source = candidates[0]
  if (source) {
    for (const targetLang of AGENT_LANGS) {
      if (targetLang === source.lang) continue
      const field = nameFieldFor(targetLang)
      if (!field) continue
      if (!empty(targetLang === 'ar' ? category.nameAr : category.nameFr)) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text: source.text, sourceLang: source.lang, domain: 'category',
        refType: 'agency-category', refId: category.id, field,
      }))
    }
  }

  // ── Terms: pick first filled value as source, queue ONLY empty missing target columns ──
  for (const term of category.terms) {
    const allFields: Array<{ lang: AgentLang; field: 'valueAr' | 'valueEn' | 'valueFr'; text: string }> = [
      { lang: 'ar', field: 'valueAr', text: term.valueAr || '' },
      { lang: 'en', field: 'valueEn', text: term.valueEn || '' },
      { lang: 'fr', field: 'valueFr', text: term.valueFr || '' },
    ]
    const termSource = allFields.find((v) => v.text.trim())
    if (!termSource) continue
    for (const target of allFields) {
      if (target.lang === termSource.lang) continue
      if (target.text.trim()) continue
      mergeSummaries(total, await enqueueTextTranslation({
        text: termSource.text, sourceLang: termSource.lang, domain: 'term', key: term.key,
        refType: 'category-term', refId: term.id, field: target.field,
      }))
    }
  }

  // Action trail — the Category Language page reads this back as its call log.
  if (total.queued > 0 || total.applied > 0) {
    await logAgentAction({
      action: 'ENQUEUE_CATEGORY',
      status: total.queued > 0 ? 'success' : 'info',
      summary: `category "${category.name}" → ${total.queued} queued for the agent, ${total.applied} served from the dictionary, ${total.skipped} skipped`,
      details: {
        ...total,
        categorySlug: category.slug,
        categoryName: category.name,
        terms: category.terms.length,
        termIds: category.terms.map((term) => term.id).slice(0, 60),
      },
      refType: 'agency-category',
      refId: categoryId,
      actor,
    })
  }

  return total
}

// ─── New-category flow (create-agency wizard) ────────────────────────────────

function slugifyCategoryName(raw: string): string {
  const ascii = raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
    .slice(0, 32)
  return ascii.length >= 2 ? ascii : ''
}

/**
 * The create-agency wizard accepted a NEW category name: create the row NOW
 * (so Agency.category references a real slug — the agency dashboard works
 * immediately) and queue the agent job that translates the name into the
 * three languages + picks the emoji icon. The agent's window merge makes the
 * category a fully integrated, trilingual citizen of the app within minutes.
 */
export async function createPendingCategory(
  rawName: string,
  sourceLang: AgentLang,
  createdBy?: string | null,
): Promise<{ id: string; slug: string; name: string; alreadyExisted: boolean }> {
  const name = normalizeForDictionary(rawName).slice(0, 60)
  if (!name) throw new Error('EMPTY_CATEGORY_NAME')

  // Case-insensitive dedup across English, Arabic, French, and slug — an existing category is REUSED, never duplicated.
  const existing = await db.agencyCategory.findFirst({
    where: {
      OR: [
        { name: { equals: name, mode: 'insensitive' } },
        { nameAr: { equals: name, mode: 'insensitive' } },
        { nameFr: { equals: name, mode: 'insensitive' } },
        { slug: { equals: name, mode: 'insensitive' } },
      ],
    },
    select: { id: true, slug: true, name: true },
  })
  if (existing) {
    // Still queue enrichment in case its translations/icon/terms are
    // incomplete — the payload carries generateTerms since 0.6.76, so the
    // agent also creates any audited terminology keys the row is missing.
    const pending = await db.translationJob.findFirst({
      where: {
        type: 'create-category', status: { in: ['pending', 'processing'] },
        AND: [{ payload: { contains: existing.id } }, { payload: { contains: 'generateTerms' } }],
      },
      select: { id: true },
    })
    if (!pending) {
      await db.translationJob.create({
        data: {
          type: 'create-category', status: 'pending',
          payload: JSON.stringify({
            categoryRowId: existing.id, slug: existing.slug, name, sourceLang,
            generateTerms: true, termKeys: [...CATEGORY_TERM_KEYS],
            // 0.6.98 — the agent also builds the domain's SPECIALTY catalog
            // (only applied when the category has zero specialties).
            generateSpecialties: true, specialtiesCount: CATEGORY_SPECIALTIES_COUNT,
          }),
        },
      })
    }
    await logAgentAction({
      action: 'CREATE_CATEGORY',
      status: 'info',
      summary: `category "${name}" reused (existing slug ${existing.slug}) — ${pending ? 'enrichment already queued' : 'enrichment queued for the agent'}`,
      details: { slug: existing.slug, name, sourceLang, reused: true },
      refType: 'agency-category',
      refId: existing.id,
      actor: createdBy ? `owner:${createdBy}` : 'system',
    })
    return { ...existing, alreadyExisted: true }
  }

  // Unique slug: ASCII fold of the name, random fallback, numeric suffix loop.
  let slug = slugifyCategoryName(name)
  if (!slug) slug = `CUSTOM_${createHash('sha256').update(name).digest('hex').slice(0, 6).toUpperCase()}`
  for (let i = 0; i < 20; i++) {
    const candidate = i === 0 ? slug : `${slug}_${i + 1}`
    const clash = await db.agencyCategory.findUnique({ where: { slug: candidate }, select: { id: true } })
    if (!clash) { slug = candidate; break }
    if (i === 19) slug = `CUSTOM_${Date.now().toString(36).toUpperCase()}`
  }

  const row = await db.$transaction(async (tx) => {
    const created = await tx.agencyCategory.create({
      data: { slug, name, isCustom: true, createdBy: createdBy ?? null, isActive: true, sortOrder: 100 },
      select: { id: true, slug: true, name: true },
    })
    await tx.servicePolicy.createMany({
      data: [{ agencyCategory: created.slug }],
      skipDuplicates: true,
    })
    return created
  })
  invalidateResponseCacheTag('categories')
  void import('../routes/posters').then((m) => m.invalidatePosterCategoryCache()).catch(() => {})

  await db.translationJob.create({
    data: {
      type: 'create-category', status: 'pending',
      // 0.6.76 — generateTerms: the agent also derives the category's
      // SPECIALIZED terminology (Patient/Client/Customer...) for every
      // audited key — new categories no longer stay on generic words.
      // 0.6.98 — generateSpecialties: it ALSO builds the domain's specialty
      // catalog (trilingual), so a brand-new category arrives with real,
      // translatable specialties instead of an empty picker.
      payload: JSON.stringify({
        categoryRowId: row.id, slug: row.slug, name, sourceLang,
        generateTerms: true, termKeys: [...CATEGORY_TERM_KEYS],
        generateSpecialties: true, specialtiesCount: CATEGORY_SPECIALTIES_COUNT,
      }),
    },
  })

  await logAgentAction({
    action: 'CREATE_CATEGORY',
    status: 'success',
    summary: `new category "${name}" created (slug ${row.slug}) — trilingual names + emoji icon queued for the agent`,
    details: { slug: row.slug, name, sourceLang, reused: false },
    refType: 'agency-category',
    refId: row.id,
    actor: createdBy ? `owner:${createdBy}` : 'system',
  })

  return { ...row, alreadyExisted: false }
}

/**
 * 0.6.76 — queue the SPECIALIZED terminology generation for a category:
 * one `create-category` job that asks the agent to derive CategoryTerm values
 * ("Patient" vs "Customer" vs "Client"...) for every audited key in
 * CATEGORY_TERM_KEYS. Used by the super-admin direct creation route (which
 * previously queued NOTHING — new categories stayed on generic words) and by
 * the Category Language page ("Translate via agent" also fills any audited
 * keys the category is still missing — admin deletions stay respected).
 * @returns true when a generation job was actually queued.
 */
export async function enqueueCategoryTermGeneration(categoryId: string, actor?: string): Promise<boolean> {
  const category = await db.agencyCategory.findUnique({
    where: { id: categoryId },
    select: { id: true, slug: true, name: true, _count: { select: { specialties: true } } },
  })
  if (!category) return false
  // Dedup: only skip when a TERMS-generation job for THIS category is already
  // queued/running — a legacy name-only job does not cover the terms.
  const pending = await db.translationJob.findFirst({
    where: {
      type: 'create-category',
      status: { in: ['pending', 'processing'] },
      AND: [{ payload: { contains: category.id } }, { payload: { contains: 'generateTerms' } }],
    },
    select: { id: true },
  })
  if (pending) return false
  await db.translationJob.create({
    data: {
      type: 'create-category', status: 'pending',
      payload: JSON.stringify({
        categoryRowId: category.id, slug: category.slug, name: category.name,
        sourceLang: detectLang(category.name), generateTerms: true, termKeys: [...CATEGORY_TERM_KEYS],
        // 0.6.98 — the same window also fills an EMPTY specialty catalog.
        ...(category._count.specialties === 0
          ? { generateSpecialties: true, specialtiesCount: CATEGORY_SPECIALTIES_COUNT }
          : {}),
      }),
    },
  })
  await logAgentAction({
    action: 'CREATE_CATEGORY',
    status: 'success',
    summary: `specialized terminology (${CATEGORY_TERM_KEYS.length} audited keys) queued for category "${category.name}"`,
    details: { slug: category.slug, name: category.name, termKeys: [...CATEGORY_TERM_KEYS] },
    refType: 'agency-category',
    refId: category.id,
    actor: actor || 'system',
  })
  return true
}

// ─── LLM call (strict contract) ─────────────────────────────────────────────

const AGENT_SYSTEM_PROMPT = `You are the BLASTI translation agent. You do EXACTLY ONE job: translate the given strings between Arabic (ar), English (en) and French (fr), and — only when an item is marked as a category — pick ONE emoji icon for it and, when the category carries "termKeys" or "specialties", derive that business domain's SPECIALIZED UI terminology and service catalog.
ABSOLUTE RULES:
1. Output ONLY one minified JSON object. No markdown fences, no commentary, no extra keys, no trailing text.
2. Exact shape: {"items":[{"id":"<as given>","t":{"<lang>":"<translation>"}}],"categories":[{"id":"<as given>","name":"<english name>","nameAr":"<arabic name>","nameFr":"<french name>","icon":"<one emoji>"}]}
   When a category item carries "termKeys", ALSO add to it "terms":[{"key":"<as given>","ar":"...","en":"...","fr":"..."}] with EXACTLY one entry per requested key, same order.
   When a category item carries "specialties", ALSO add to it "specialties":[{"en":"...","ar":"...","fr":"..."}] — EXACTLY that many distinct entries (same order as requested), the concrete specialties/sub-services a typical business of this category offers, in professional English + Arabic + French (see rule 9).
3. Omit "items" when there are none; omit "categories" when there are none.
4. Translate faithfully, concisely and professionally. Keep numbers, codes and brand names as-is. Do not add quotes, notes or explanations around translations.
5. "icon" MUST be exactly ONE emoji character suitable for the business category. Never a word, never more than one emoji.
6. If a string is already written in a target language, return it unchanged for that language.
7. Never invent content beyond the provided strings — except the category terminology and specialty catalog the category item explicitly asks you to derive (rules 8-9). Never answer anything that is not this JSON.
8. SPECIALIZED TERMINOLOGY (only for categories carrying "termKeys"): the terms name the PERSON the business serves, its queue wording and its service wording — they MUST use the vocabulary of THAT exact business domain (the category name is the domain), never the generic platform word. Medical (doctor, clinic, dentist, laboratory...) → "Patient" / "مريض"; legal (law firm, attorney) → "Client" / "موكّل"; beauty (barber, salon, spa) → "Customer" / "زبون"; food (restaurant, café) → "Guest" / "ضيف"; anything else → the most natural professional word a business of that kind uses for the person it serves. Key meanings, so every language reads naturally: customer = the served person (singular noun); totalCustomers = "Total <term>s"; customersServed = "<term>s served"; waitingCustomers = "Waiting <term>s"; customerReviews = "<term> reviews"; customersPerHour = short throughput label ("patients/hr" / "مرضى/ساعة"); noQueue = "No <term>s in queue"; noCustomersWaiting = "No <term>s waiting"; customerJoinedQueue = "<name> joined the queue"; noQueueHint = "All <term>s have been served. Great job!"; customerWasCalled = "<term> was called"; customerCompletedService = "<name> completed the <service>" — phrased so the rendered sentence works with ONLY the {name} placeholder (never write a literal {service} placeholder); customerSatisfaction = "<term> satisfaction"; customerGrowth = "<term> growth"; customerInfo = "<term> info"; walkInCustomerName = "<term> name" (a form label); addWalkInCustomer = "Add walk-in <term>"; walkInCustomerAdded = "Walk-in <term> added to the queue"; service = the word ONE bookable/queueable offering of that business is called (medical → "Consultation" / "استشارة"; legal → "Legal service" / "خدمة قانونية"; barber → "Hair service" / "خدمة شعر"); services = the plural label of that same word; addService = "Add <service>"; serviceName = "<service> name"; ticket = the issued queue slip ("Ticket" / "تذكرة" — or the domain word); counter = the serving desk ("Desk"/"Box"/"Office" per domain); counterLabel = the same word standalone; queueNumber = "Queue number" with the domain flavor; joinQueue = the call-to-action to join; queueManagement = "Queue management"; currentTicket = "Current ticket". The {name} placeholder MUST be kept verbatim in every language wherever it appears.
9. SPECIALTY CATALOG (only for categories carrying "specialties"): list the concrete specialties/sub-services a typical business of that category offers (for a dental clinic: "Dental Implants", "Orthodontics"...; for a law office: "Family Law", "Criminal Law"...). Each entry: professional name in English ("en"), Arabic ("ar") and French ("fr"), 2-60 characters, title-case, NO numbering, NO duplicates, ONE row per requested count.`

interface LLMCallResult {
  ok: boolean
  content?: string
  error?: string
  provider: string
}

interface ChatMessage {
  role: 'system' | 'assistant' | 'user'
  content: string
}

interface HTTPAttemptResult {
  ok: boolean
  content?: string
  error?: string
  /** true → the failure is transient (retryable); false → definitive. */
  retryable?: boolean
}

/**
 * ONE OpenAI-compatible chat attempt. Z.ai is live-verified: it returns
 * proper HTTP error codes with a JSON body {error:{code,message}}, and the
 * flash model may answer with `reasoning_content` alongside `content` —
 * only `content` is ever used (strict contract).
 */
async function chatCompletionAttempt(opts: {
  base: string
  apiKey: string
  model: string
  messages: ChatMessage[]
  temperature: number
  timeoutMs: number
}): Promise<HTTPAttemptResult> {
  const base = opts.base.replace(/\/+$/, '')
  try {
    const res = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opts.apiKey}` },
      body: JSON.stringify({
        model: opts.model,
        temperature: opts.temperature,
        stream: false,
        ...(supportsThinkingDisable(base) ? { thinking: { type: 'disabled' } } : {}),
        messages: opts.messages,
      }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    })
    const body = await res.text().catch(() => '')
    if (!res.ok) {
      const detail = body.slice(0, 300) || `HTTP ${res.status}`
      return { ok: false, error: `HTTP ${res.status} — ${detail}`, retryable: isRetryableHttpFailure(res.status, body) }
    }
    const data = JSON.parse(body || '{}') as {
      choices?: Array<{ message?: { content?: string } }>
      error?: { code?: string; message?: string }
    }
    // Some gateways answer HTTP 200 with an error object inside — treat it honestly.
    if (data?.error?.message) {
      const code = data.error.code ? ` (${data.error.code})` : ''
      const transient = String(data.error.code) === '1305'
      return { ok: false, error: `${data.error.message}${code}`, retryable: transient }
    }
    const content = data?.choices?.[0]?.message?.content
    if (!content) return { ok: false, error: 'empty response', retryable: true }
    return { ok: true, content }
  } catch (error) {
    const msg = (error as Error)?.message || 'request failed'
    const isTimeout = (error as Error)?.name === 'TimeoutError' || /timeout|abort/i.test(msg)
    return { ok: false, error: msg, retryable: isTimeout }
  }
}

/**
 * OpenAI-compatible chat WITH retries for transient failures (the z.ai flash
 * tier saturates regularly — a single attempt fails the whole batch window;
 * live-verified that later attempts succeed once capacity frees up).
 * 4 attempts, escalating delays 3s → 8s → 15s.
 */
async function chatCompletionWithRetry(opts: {
  base: string
  apiKey: string
  model: string
  messages: ChatMessage[]
  temperature: number
  timeoutMs: number
  attempts?: number
}): Promise<HTTPAttemptResult> {
  const attempts = Math.max(1, Math.min(5, opts.attempts ?? 4))
  const DELAYS_MS = [3_000, 8_000, 15_000, 20_000]
  let last: HTTPAttemptResult = { ok: false, error: 'unreachable' }
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, DELAYS_MS[Math.min(i - 1, DELAYS_MS.length - 1)]))
    last = await chatCompletionAttempt(opts)
    if (last.ok || !last.retryable) return last
  }
  return last
}

/**
 * 0.6.152 — AI SERVICES MANAGER resolution. Walks the registered service
 * bindings IN ORDER (category windows prefer 'category-creation', falling
 * back to the general 'translation-agent' binding; pure text windows use only
 * 'translation-agent'). Each binding already chains its own default →
 * fallback key/model. Returns null when NO service in the chain is configured
 * so the legacy TranslationApiKey + bundled-SDK path below stays in charge.
 */
async function callManagedLLM(
  serviceKeys: string[],
  userPrompt: string,
): Promise<LLMCallResult | null> {
  for (const serviceKey of serviceKeys) {
    const managed = await aiChatForService(
      serviceKey,
      [
        { role: 'system', content: AGENT_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      { temperature: 0.2, timeoutMs: LLM_TIMEOUT_MS },
    )
    if (managed.configured) {
      if (managed.ok) {
        const via = `${managed.provider}·${managed.model}${managed.used === 'fallback' ? ' (fallback)' : ''}`
        return { ok: true, content: managed.content, provider: `ai-manager:${serviceKey}→${via}` }
      }
      return { ok: false, error: managed.error, provider: `ai-manager:${serviceKey}` }
    }
  }
  return null
}

async function callTranslationLLM(
  userPrompt: string,
  serviceKeys: string[] = ['translation-agent'],
): Promise<LLMCallResult> {
  // 0.6.152 — AI SERVICES MANAGER first: a bound service (default key+model
  // with its own fallback) wins over the legacy key resolution below.
  const managed = await callManagedLLM(serviceKeys, userPrompt)
  if (managed) return managed

  // Key priority: an explicit openai-compatible key first; then a REAL key
  // material stored under the 'zai' provider (0.6.63 — admins paste their
  // z.ai platform key there, the UI even invites them to — never ignore it).
  // 0.6.64 — the config row is no longer consulted: the model is pinned.
  const [compatKey, zaiKey] = await Promise.all([
    db.translationApiKey.findFirst({
      where: { isActive: true, provider: 'openai-compatible' },
      orderBy: { updatedAt: 'desc' },
    }),
    db.translationApiKey.findFirst({
      where: { isActive: true, provider: 'zai' },
      orderBy: { updatedAt: 'desc' },
    }),
  ])

  const httpKey =
    compatKey && compatKey.apiKey
      ? { key: compatKey, base: compatKey.baseUrl?.trim() || ZAI_DEFAULT_BASE }
      : zaiKey && isRealKeyMaterial(zaiKey.apiKey)
        ? { key: zaiKey, base: zaiKey.baseUrl?.trim() || ZAI_DEFAULT_BASE }
        : null

  if (httpKey) {
    const provider = `key:${httpKey.key.label}`
    const result = await chatCompletionWithRetry({
      base: httpKey.base,
      apiKey: httpKey.key.apiKey,
      // 0.6.64 — pinned in ALL cases: any id stored on the key or in the
      // config is ignored by design (they kept pointing at dead model ids).
      model: DEFAULT_AGENT_MODEL,
      messages: [
        { role: 'system', content: AGENT_SYSTEM_PROMPT },
        { role: 'user', content: userPrompt },
      ],
      temperature: 0.2,
      timeoutMs: LLM_TIMEOUT_MS,
    })
    if (result.ok) return { ok: true, content: result.content, provider }
    // 0.6.63 — TRANSIENT key-path failures (z.ai flash saturation 1305/429,
    // 5xx, timeouts) fall back to the bundled SDK so the window still ships:
    // the two tiers run on SEPARATE capacity pools (live-verified: the SDK
    // answered in 357ms while the platform key was being 429'd). DEFINITIVE
    // failures (401/403 auth, 1113 balance, 1211 unknown model) do NOT fall
    // back — the admin must see the real key problem in the trail.
    if (!result.retryable) return { ok: false, error: result.error, provider }
    const fallback = await runSdkPath(userPrompt)
    return fallback.ok
      ? { ok: true, content: fallback.content, provider: `${provider}→zai-sdk (fallback)` }
      : { ok: false, error: `${result.error} | sdk fallback: ${fallback.error}`, provider }
  }

  return runSdkPath(userPrompt)
}

/** The bundled SDK path (free GLM flash) with one retry on transient replies. */
async function runSdkPath(userPrompt: string): Promise<LLMCallResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (attempt > 0) await new Promise((r) => setTimeout(r, 3_000))
      const { default: ZAI } = await import('z-ai-web-dev-sdk')
      const zai = await ZAI.create()
      const completion = await zai.chat.completions.create({
        // 0.6.64 — the SDK path calls the SAME pinned flash model.
        model: DEFAULT_AGENT_MODEL,
        messages: [
          { role: 'system', content: AGENT_SYSTEM_PROMPT },
          { role: 'user', content: userPrompt },
        ],
        thinking: { type: 'disabled' },
      })
      const content = completion.choices[0]?.message?.content
      if (!content) continue // transient empty reply → one retry
      return { ok: true, content, provider: 'zai-sdk' }
    } catch (error) {
      if (attempt === 1) return { ok: false, error: (error as Error)?.message || 'SDK failed', provider: 'zai-sdk' }
    }
  }
  return { ok: false, error: 'empty response (2 attempts)', provider: 'zai-sdk' }
}

/** Test one stored API key with a tiny real translation round-trip. */
export async function testTranslationApiKey(
  keyId: string,
  actor?: string,
): Promise<{ ok: boolean; message: string; sample?: string }> {
  const key = await db.translationApiKey.findUnique({ where: { id: keyId } })
  if (!key) return { ok: false, message: 'key not found' }

  const TEST_MESSAGES: ChatMessage[] = [
    { role: 'system', content: 'You are a translator. Reply with the translation only.' },
    { role: 'user', content: 'Translate to French: "Welcome to Blasti"' },
  ]
  let ok = false
  let message = ''
  let sample: string | undefined

  try {
    if (key.provider === 'openai-compatible' || isRealKeyMaterial(key.apiKey)) {
      // Real key material — hit the OpenAI-compatible endpoint directly.
      // 0.6.63: provider 'zai' with a pasted platform key is tested THROUGH
      // that key (previously it silently tested the SDK instead — the exact
      // "key connection failing" confusion). baseUrl is optional for z.ai.
      if (!key.apiKey) throw new Error('apiKey is required')
      const base = key.baseUrl?.trim() || ZAI_DEFAULT_BASE
      // 0.6.64 — pinned in ALL cases (the key's stored id is never used).
      const model = DEFAULT_AGENT_MODEL
      const result = await chatCompletionWithRetry({
        base,
        apiKey: key.apiKey,
        model,
        messages: TEST_MESSAGES,
        temperature: 0,
        timeoutMs: 60_000,
        attempts: 4,
      })
      if (!result.ok) throw new Error(result.error || 'request failed')
      sample = result.content?.trim()
      ok = true
      message = `OK — model ${model} replied`
    } else {
      // 'zai' without key material — the bundled SDK path.
      const { default: ZAI } = await import('z-ai-web-dev-sdk')
      const zai = await ZAI.create()
      const completion = await zai.chat.completions.create({
        // 0.6.64 — pinned flash model here too (ALL cases).
        model: DEFAULT_AGENT_MODEL,
        messages: TEST_MESSAGES,
        thinking: { type: 'disabled' },
      })
      sample = completion.choices[0]?.message?.content?.trim()
      if (!sample) throw new Error('empty response')
      ok = true
      message = 'OK — bundled GLM SDK replied'
    }
  } catch (error) {
    ok = false
    message = (error as Error)?.message || 'test failed'
  }

  await db.translationApiKey.update({
    where: { id: keyId },
    data: { lastTestAt: new Date(), lastTestOk: ok, lastTestMessage: message.slice(0, 500) },
  })
  await logAgentAction({
    action: 'KEY_TEST',
    status: ok ? 'success' : 'error',
    summary: `API key "${key.label}" test ${ok ? 'passed' : 'failed'}: ${message}`,
    details: { ok, message, sample: sample?.slice(0, 200), keyProvider: key.provider, keyModel: key.model },
    refType: 'api-key',
    refId: keyId,
    actor,
    provider: key.provider,
  })
  return { ok, message, sample }
}

// ─── Batch processor (the 5-minute window) ──────────────────────────────────

interface PromptItem {
  id: string
  kind: 'text' | 'category'
  sourceLang: AgentLang
  sourceText: string
  targets: AgentLang[]
}

function extractJsonBlock(raw: string): Record<string, unknown> | null {
  const text = String(raw || '').trim()
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = (fenced ? fenced[1] : text).trim()
  const start = candidate.indexOf('{')
  const end = candidate.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1))
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function failJobs(ids: string[], error: string): Promise<void> {
  return (async () => {
    for (const id of ids) {
      const job = await db.translationJob.findUnique({ where: { id }, select: { attempts: true } })
      if (!job) continue
      const attempts = job.attempts + 1
      const exhausted = attempts >= MAX_JOB_ATTEMPTS
      await db.translationJob.update({
        where: { id },
        data: {
          attempts,
          // 0.6.98 — WAITING QUEUE: still alive → back to 'pending' with a
          // 3-minute cooldown (the batch claim only picks due jobs);
          // exhausted → parked as 'failed' (nextRetryAt cleared, the row
          // waits for the admin's manual Retry button).
          status: exhausted ? 'failed' : 'pending',
          error: error.slice(0, 500),
          processedAt: exhausted ? new Date() : null,
          nextRetryAt: exhausted ? null : new Date(Date.now() + RETRY_DELAY_MS),
        },
      })
    }
  })()
}

/**
 * 0.6.98 — manually re-queue ONE job (the admin Retry button): attempts are
 * reset to a fresh budget so it gets the full 5 automatic tries again, and
 * nextRetryAt is cleared so the very next window picks it up. Works on
 * 'failed' jobs AND on stuck 'processing' rows (a wedged claim from a dead
 * process would otherwise never be reclaimed).
 */
export async function retryTranslationJob(jobId: string, actor?: string): Promise<boolean> {
  const job = await db.translationJob.findUnique({ where: { id: jobId } })
  if (!job) return false
  await db.translationJob.update({
    where: { id: jobId },
    data: { status: 'pending', attempts: 0, nextRetryAt: null, error: null, processedAt: null },
  })
  await logAgentAction({
    action: 'RETRY_JOB',
    status: 'success',
    summary: `job re-queued manually — "${String(job.sourceText || job.type).slice(0, 60)}" (was ${job.status}, ${job.attempts} attempts)`,
    details: { jobId, previousStatus: job.status, previousAttempts: job.attempts },
    refType: 'translation-job',
    refId: jobId,
    actor: actor || 'system',
  })
  return true
}

/**
 * 0.6.98 — re-queue EVERY parked 'failed' job (the "Retry all failed"
 * button). Each job gets a fresh attempt budget + cleared nextRetryAt so the
 * next window processes them all. @returns how many jobs were re-queued.
 */
export async function retryAllFailedJobs(actor?: string): Promise<number> {
  const result = await db.translationJob.updateMany({
    where: { status: 'failed' },
    data: { status: 'pending', attempts: 0, nextRetryAt: null, error: null, processedAt: null },
  })
  if (result.count > 0) {
    await logAgentAction({
      action: 'RETRY_ALL_FAILED',
      status: 'success',
      summary: `all failed jobs re-queued manually — ${result.count} job(s) back in the waiting queue`,
      details: { requeued: result.count },
      actor: actor || 'system',
    })
  }
  return result.count
}

export interface BatchRunStats {
  ran: boolean
  reason?: string
  textJobs: number
  categoryJobs: number
  applied: number
  stored: number
  provider?: string
  message?: string
}

/**
 * ONE agent window: claim pending jobs → single batched LLM call → validate
 * → store dictionary entries → apply to rows. NEVER throws (scheduler-safe).
 */
export async function runTranslationBatch(force = false, actor = 'scheduler'): Promise<BatchRunStats> {
  const startedAt = Date.now()
  const stats: BatchRunStats = { ran: false, textJobs: 0, categoryJobs: 0, applied: 0, stored: 0 }
  const config = await getAgentConfig()
  if (!config.enabled && !force) {
    stats.reason = 'disabled'
    return stats
  }

  // 0.6.98 — the claim only picks jobs whose retry cooldown has elapsed
  // (nextRetryAt null = never failed; due = the 3-minute waiting queue
  // elapsed). Jobs in cooldown stay 'pending' but invisible to this window.
  const retryDueFilter = {
    OR: [{ nextRetryAt: null }, { nextRetryAt: { lte: new Date() } }],
  }

  const [textJobs, categoryJobs] = await Promise.all([
    db.translationJob.findMany({
      where: { type: 'translate-text', status: 'pending', ...retryDueFilter },
      orderBy: { createdAt: 'asc' },
      take: Math.max(1, Math.min(100, config.batchSize || 40)),
    }),
    db.translationJob.findMany({
      where: { type: 'create-category', status: 'pending', ...retryDueFilter },
      orderBy: { createdAt: 'asc' },
      take: MAX_CATEGORY_JOBS_PER_RUN,
    }),
  ])

  if (!textJobs.length && !categoryJobs.length) {
    stats.reason = 'empty'
    return stats
  }

  // Claim atomically — another run (or another API instance) cannot double-claim.
  const allIds = [...textJobs, ...categoryJobs].map((j) => j.id)
  const claim = await db.translationJob.updateMany({
    where: { id: { in: allIds }, status: 'pending' },
    data: { status: 'processing' },
  })
  if (claim.count === 0) {
    stats.reason = 'nothing-claimed'
    return stats
  }

  // Group text jobs by (hash, sourceLang) → ONE prompt item per unique string.
  const groups = new Map<string, { item: PromptItem; jobs: typeof textJobs }>()
  for (const job of textJobs) {
    const key = `${job.sourceHash}|${job.sourceLang}`
    const g = groups.get(key)
    if (g) {
      g.jobs.push(job)
      const t = job.targetLang as AgentLang
      if (AGENT_LANGS.includes(t) && !g.item.targets.includes(t)) g.item.targets.push(t)
    } else {
      groups.set(key, {
        item: {
          id: `g${groups.size}`,
          kind: 'text',
          sourceLang: sanitizeLang(job.sourceLang),
          sourceText: String(job.sourceText || ''),
          targets: [sanitizeLang(job.targetLang)],
        },
        jobs: [job],
      })
    }
  }

  const promptPayload = {
    items: [...groups.values()].map((g) => ({
      id: g.item.id,
      sourceLang: g.item.sourceLang,
      translateTo: g.item.targets,
      text: g.item.sourceText,
    })),
    categories: categoryJobs.map((job, index) => {
      let payload: { categoryRowId?: string; name?: string; termKeys?: unknown; specialtiesCount?: unknown } = {}
      try { payload = JSON.parse(String(job.payload || '{}')) } catch { /* malformed → empty */ }
      // 0.6.76 — categories with generateTerms also request their SPECIALIZED
      // terminology (the agent derives "Patient"-style terms per domain).
      const requestedTermKeys = Array.isArray(payload.termKeys)
        ? (payload.termKeys as unknown[]).filter((k): k is string => typeof k === 'string' && /^[A-Za-z][A-Za-z0-9_.]{1,59}$/.test(k))
        : []
      // 0.6.98 — categories with generateSpecialties also request the domain's
      // specialty catalog (trilingual rows created only when none exist).
      const specialtiesCount = Number(payload.specialtiesCount)
      return {
        id: `c${index}`,
        name: String(payload.name || ''),
        sourceLang: 'auto',
        ...(requestedTermKeys.length > 0 ? { termKeys: requestedTermKeys } : {}),
        ...(Number.isFinite(specialtiesCount) && specialtiesCount > 0
          ? { specialties: Math.min(20, Math.max(3, Math.round(specialtiesCount))) }
          : {}),
      }
    }),
  }

  const llm = await callTranslationLLM(
    `Translate for a queue-management platform. For any category carrying "termKeys", also produce its specialized domain terminology (system rule 8); for any category carrying "specialties", also produce its trilingual specialty catalog (system rule 9). Return ONLY the JSON object.\n${JSON.stringify(promptPayload)}`,
    // 0.6.152 — category windows resolve through the 'category-creation'
    // binding first (falling back to the general 'translation-agent'
    // binding); pure text windows use 'translation-agent' only.
    categoryJobs.length > 0 ? ['category-creation', 'translation-agent'] : ['translation-agent'],
  )

  if (!llm.ok) {
    await failJobs(allIds, `${llm.provider}: ${llm.error}`)
    await db.translationAgentConfig.update({
      where: { id: 'singleton' },
      data: { lastRunAt: new Date(), lastRunOk: false, lastRunMessage: `${llm.provider}: ${String(llm.error).slice(0, 400)}` },
    })
    await logAgentAction({
      action: 'BATCH_FAIL',
      status: 'error',
      summary: `batch window failed — ${llm.provider}: ${String(llm.error).slice(0, 300)} (${textJobs.length} text + ${categoryJobs.length} category jobs re-queued/parked)`,
      details: {
        provider: llm.provider,
        error: String(llm.error).slice(0, 500),
        textJobs: textJobs.length,
        categoryJobs: categoryJobs.length,
      },
      actor,
      provider: llm.provider,
      durationMs: Date.now() - startedAt,
    })
    stats.reason = 'llm-failed'
    stats.message = llm.error
    return stats
  }

  const parsed = extractJsonBlock(llm.content || '')
  const itemResults = new Map<string, Record<string, string>>()
  interface GeneratedTerm { key: string; ar?: string; en?: string; fr?: string }
  /** 0.6.98 — one trilingual specialty row the agent derived for a category. */
  interface GeneratedSpecialty { en: string; ar: string; fr: string }
  const categoryResults = new Map<string, {
    name?: string; nameAr?: string; nameFr?: string; icon?: string
    terms?: GeneratedTerm[]; specialties?: GeneratedSpecialty[]
  }>()
  if (parsed) {
    for (const raw of Array.isArray(parsed.items) ? parsed.items : []) {
      const it = raw as { id?: string; t?: Record<string, unknown> }
      if (!it?.id || typeof it.t !== 'object' || !it.t) continue
      const t: Record<string, string> = {}
      for (const lang of AGENT_LANGS) {
        const v = it.t[lang]
        if (typeof v === 'string' && v.trim()) t[lang] = v.trim()
      }
      itemResults.set(String(it.id), t)
    }
    for (const raw of Array.isArray(parsed.categories) ? parsed.categories : []) {
      const ct = raw as { id?: string; name?: unknown; nameAr?: unknown; nameFr?: unknown; icon?: unknown; terms?: unknown; specialties?: unknown }
      if (!ct?.id) continue
      // 0.6.76 — parse the generated terminology entries (validated again at
      // apply time against the REQUESTED keys — hallucinated keys are dropped).
      // 0.6.98 — {name} is the ONLY placeholder a term may carry; the agent
      // occasionally invents {service}/{count}-style placeholders that no
      // renderer substitutes, so they are stripped defensively here.
      const stripUnexpectedPlaceholders = (v: string): string =>
        v.replace(/\{(?!name\})[A-Za-z_]+\}/g, '').replace(/\s{2,}/g, ' ').trim()
      const terms: GeneratedTerm[] = Array.isArray(ct.terms)
        ? (ct.terms as Array<Record<string, unknown>>)
          .map((term): GeneratedTerm | null => {
            if (!term || typeof term.key !== 'string' || !term.key.trim()) return null
            return {
              key: term.key.trim(),
              ar: typeof term.ar === 'string' ? stripUnexpectedPlaceholders(term.ar).slice(0, 120) : undefined,
              en: typeof term.en === 'string' ? stripUnexpectedPlaceholders(term.en).slice(0, 120) : undefined,
              fr: typeof term.fr === 'string' ? stripUnexpectedPlaceholders(term.fr).slice(0, 120) : undefined,
            }
          })
          .filter((t): t is GeneratedTerm => t !== null)
        : []
      // 0.6.98 — parse the generated specialty catalog (validated again at
      // apply time: every entry needs ALL three languages 2-60 chars).
      const specialties: GeneratedSpecialty[] = Array.isArray(ct.specialties)
        ? (ct.specialties as Array<Record<string, unknown>>)
          .map((s): GeneratedSpecialty | null => {
            if (!s) return null
            const en = typeof s.en === 'string' ? s.en.trim() : ''
            const ar = typeof s.ar === 'string' ? s.ar.trim() : ''
            const fr = typeof s.fr === 'string' ? s.fr.trim() : ''
            if (en.length < 2 || en.length > 60 || ar.length < 2 || ar.length > 60 || fr.length < 2 || fr.length > 60) return null
            return { en, ar, fr }
          })
          .filter((s): s is GeneratedSpecialty => s !== null)
          // De-dup by English name (the catalog identity).
          .filter((s, i, all) => all.findIndex((o) => o.en.toLowerCase() === s.en.toLowerCase()) === i)
        : []
      categoryResults.set(String(ct.id), {
        name: typeof ct.name === 'string' ? ct.name.trim().slice(0, 60) : undefined,
        nameAr: typeof ct.nameAr === 'string' ? ct.nameAr.trim().slice(0, 60) : undefined,
        nameFr: typeof ct.nameFr === 'string' ? ct.nameFr.trim().slice(0, 60) : undefined,
        icon: isValidEmojiIcon(ct.icon) ? ct.icon : undefined,
        ...(terms.length > 0 ? { terms } : {}),
        ...(specialties.length > 0 ? { specialties } : {}),
      })
    }
  }

  // ── Apply text results (sorted: items first, then rows, then jobs) ──
  const doneTextIds: string[] = []
  const failedTextIds: string[] = []
  /** Trail payload — every row the window actually wrote. */
  const appliedRefs: Array<Record<string, unknown>> = []
  for (const g of groups.values()) {
    const result = itemResults.get(g.item.id)
    if (!result) { failedTextIds.push(...g.jobs.map((j) => j.id)); continue }
    for (const job of g.jobs) {
      const targetLang = sanitizeLang(job.targetLang)
      const translated = result[targetLang]
      if (!translated) { failedTextIds.push(job.id); continue }
      await storeDictionaryEntry({
        sourceText: String(job.sourceText || ''),
        sourceLang: sanitizeLang(job.sourceLang),
        targetLang,
        targetText: translated,
        domain: job.domain || 'general',
        key: job.key,
      })
      stats.stored++
      if (await applyTranslation(job.refType as RefType, String(job.refId || ''), String(job.field || ''), translated)) {
        stats.applied++
        appliedRefs.push({
          refType: job.refType,
          refId: job.refId,
          field: job.field,
          targetLang,
          sourceText: String(job.sourceText || '').slice(0, 80),
        })
      }
      doneTextIds.push(job.id)
    }
  }
  if (doneTextIds.length) {
    await db.translationJob.updateMany({
      where: { id: { in: doneTextIds } },
      data: { status: 'done', processedAt: new Date(), error: null },
    })
  }
  if (failedTextIds.length) await failJobs(failedTextIds, 'agent returned no translation for this item')

  // ── Apply category results (trilingual name + icon → merge into the app) ──
  const doneCategoryIds: string[] = []
  const failedCategoryIds: string[] = []
  for (let index = 0; index < categoryJobs.length; index++) {
    const job = categoryJobs[index]
    const result = categoryResults.get(`c${index}`)
    let payload: { categoryRowId?: string; name?: string; sourceLang?: string; termKeys?: unknown; generateSpecialties?: unknown; specialtiesCount?: unknown } = {}
    try { payload = JSON.parse(String(job.payload || '{}')) } catch { /* malformed */ }
    if (!result || (!result.name && !result.nameAr && !result.nameFr)) {
      failedCategoryIds.push(job.id)
      continue
    }
    const row = await db.agencyCategory.findUnique({ where: { id: String(payload.categoryRowId || '') } })
    if (!row) {
      // Row deleted while queued — the job simply completes.
      doneCategoryIds.push(job.id)
      continue
    }
    // Base name = the ENGLISH canonical (built-in convention). Collision-safe.
    let finalName = row.name
    const en = result.name?.trim()
    if (en && en.toLowerCase() !== row.name.toLowerCase()) {
      const clash = await db.agencyCategory.findFirst({
        where: { name: { equals: en, mode: 'insensitive' }, NOT: { id: row.id } },
        select: { id: true },
      })
      if (!clash) finalName = en
    }
    const sourceLang = sanitizeLang(payload.sourceLang)
    await db.agencyCategory.update({
      where: { id: row.id },
      data: {
        name: finalName,
        // Source-language column keeps the owner's original wording.
        ...(sourceLang === 'ar' ? { nameAr: row.nameAr || payload.name || row.name } : result.nameAr ? { nameAr: result.nameAr } : {}),
        ...(sourceLang === 'fr' ? { nameFr: row.nameFr || payload.name || row.name } : result.nameFr ? { nameFr: result.nameFr } : {}),
        ...(sourceLang === 'en' && result.nameAr ? { nameAr: row.nameAr || result.nameAr } : {}),
        ...(sourceLang === 'en' && result.nameFr ? { nameFr: row.nameFr || result.nameFr } : {}),
        ...(result.icon ? { icon: result.icon } : {}),
      },
    })
    // Feed the dictionary so future categories with the same wording cost zero.
    if (payload.name) {
      for (const [lang, text] of [['ar', result.nameAr], ['fr', result.nameFr], ['en', result.name]] as const) {
        if (lang === sourceLang || !text) continue
        await storeDictionaryEntry({
          sourceText: String(payload.name), sourceLang, targetLang: lang as AgentLang,
          targetText: text, domain: 'category',
        })
        stats.stored++
      }
    }

    // ── 0.6.76 — apply the generated SPECIALIZED terminology ──
    // Upsert CategoryTerm rows for the requested keys only (hallucinated keys
    // are dropped). Existing rows get their EMPTY values filled — admin wording
    // is never overrun — missing rows are created.
    const requestedTermKeys = Array.isArray(payload.termKeys)
      ? (payload.termKeys as unknown[]).filter(
          (k): k is string => typeof k === 'string' && /^[A-Za-z][A-Za-z0-9_.]{1,59}$/.test(k),
        )
      : []
    const generatedTerms = Array.isArray(result.terms) ? result.terms : []
    if (requestedTermKeys.length > 0 && generatedTerms.length > 0) {
      const requested = new Set(requestedTermKeys)
      let termsWritten = 0
      for (const term of generatedTerms) {
        if (!requested.has(term.key)) continue
        const valueAr = (term.ar || '').trim()
        const valueEn = (term.en || '').trim()
        const valueFr = (term.fr || '').trim()
        if (!valueAr && !valueEn && !valueFr) continue
        try {
          const existing = await db.categoryTerm.findFirst({
            where: { categoryId: row.id, key: term.key },
            select: { id: true, valueAr: true, valueEn: true, valueFr: true },
          })
          if (existing) {
            const updates = {
              ...(valueAr && !existing.valueAr?.trim() ? { valueAr } : {}),
              ...(valueEn && !existing.valueEn?.trim() ? { valueEn } : {}),
              ...(valueFr && !existing.valueFr?.trim() ? { valueFr } : {}),
            }
            if (Object.keys(updates).length > 0) {
              await db.categoryTerm.update({ where: { id: existing.id }, data: updates })
              termsWritten++
            }
          } else {
            await db.categoryTerm.create({
              data: {
                categoryId: row.id, key: term.key,
                valueAr: valueAr || valueEn, valueEn: valueEn || valueAr, valueFr: valueFr || valueEn,
              },
            })
            termsWritten++
          }
          // Feed the dictionary (EN is the canonical term source) so future
          // categories in the same domain cost zero LLM calls.
          if (valueEn) {
            if (valueAr) {
              await storeDictionaryEntry({ sourceText: valueEn, sourceLang: 'en', targetLang: 'ar', targetText: valueAr, domain: 'term', key: term.key })
              stats.stored++
            }
            if (valueFr) {
              await storeDictionaryEntry({ sourceText: valueEn, sourceLang: 'en', targetLang: 'fr', targetText: valueFr, domain: 'term', key: term.key })
              stats.stored++
            }
          }
        } catch (termErr) {
          console.warn('[translation-agent] term upsert failed:', (termErr as Error)?.message || termErr)
        }
      }
      if (termsWritten > 0) {
        appliedRefs.push({
          refType: 'category-term',
          refId: row.id,
          termsWritten,
          keys: generatedTerms.map((t) => t.key).slice(0, 20),
        })
      }
    }

    // ── 0.6.98 — apply the generated SPECIALTY catalog ──
    // Created ONLY when the category has zero specialties (fresh category or
    // an existing one that never got a catalog) — admin-curated specialty
    // lists are never overrun. Each entry lands as a real Specialty row
    // (trilingual), so the new category is immediately selectable in the
    // agencies/services flows like the four built-ins.
    const wantsSpecialties = payload.generateSpecialties === true || Number(payload.specialtiesCount) > 0
    const generatedSpecialties = Array.isArray(result.specialties) ? result.specialties : []
    if (wantsSpecialties && generatedSpecialties.length > 0) {
      try {
        const specCount = await db.specialty.count({ where: { categoryId: row.id } })
        if (specCount === 0) {
          await db.specialty.createMany({
            data: generatedSpecialties.slice(0, 20).map((s, i) => ({
              categoryId: row.id, nameEn: s.en, nameAr: s.ar, nameFr: s.fr,
              sortOrder: i + 1, isActive: true,
            })),
            skipDuplicates: true,
          })
          stats.applied++
          appliedRefs.push({
            refType: 'specialty',
            refId: row.id,
            specialtiesCreated: generatedSpecialties.length,
            names: generatedSpecialties.map((s) => s.en).slice(0, 20),
          })
          invalidateResponseCacheTag('categories')
        }
      } catch (specErr) {
        console.warn('[translation-agent] specialty creation failed:', (specErr as Error)?.message || specErr)
      }
    }

    stats.applied++
    appliedRefs.push({
      refType: 'agency-category',
      refId: row.id,
      name: finalName,
      icon: result.icon || row.icon || null,
    })
    doneCategoryIds.push(job.id)
  }
  if (doneCategoryIds.length) {
    await db.translationJob.updateMany({
      where: { id: { in: doneCategoryIds } },
      data: { status: 'done', processedAt: new Date(), error: null, result: 'category enriched' },
    })
  }
  if (failedCategoryIds.length) await failJobs(failedCategoryIds, 'agent returned no usable category data')

  const message = `text ${doneTextIds.length}/${textJobs.length}, categories ${doneCategoryIds.length}/${categoryJobs.length}, applied ${stats.applied}, stored ${stats.stored}`
  await db.translationAgentConfig.update({
    where: { id: 'singleton' },
    data: { lastRunAt: new Date(), lastRunOk: true, lastRunMessage: message.slice(0, 400) },
  })
  await logAgentAction({
    action: 'BATCH_RUN',
    status: 'success',
    summary: `batch window done — ${message} via ${llm.provider}`,
    details: {
      textJobs: doneTextIds.length,
      textTotal: textJobs.length,
      categories: doneCategoryIds.length,
      categoryTotal: categoryJobs.length,
      applied: stats.applied,
      stored: stats.stored,
      refs: appliedRefs.slice(0, 50),
    },
    actor,
    provider: llm.provider,
    durationMs: Date.now() - startedAt,
  })
  stats.ran = true
  stats.textJobs = doneTextIds.length
  stats.categoryJobs = doneCategoryIds.length
  stats.provider = llm.provider
  stats.message = message
  return stats
}

// ─── Scheduler ───────────────────────────────────────────────────────────────

let schedulerStarted = false
let runInFlight = false

/**
 * 0.6.98 — ONE-TIME boot heal for OLD failed translations: every 'failed'
 * job parked by the pre-0.6.98 engine (which gave up after 3 attempts and
 * never retried) goes back into the waiting queue with a FRESH attempt
 * budget, so it is retried automatically like any new job (5 tries, 3-minute
 * cooldown). Guarded by a RETRY_QUEUE_HEAL trail row — the heal runs exactly
 * once per deployment, never ping-pongs across restarts.
 */
async function healLegacyFailedJobs(): Promise<void> {
  try {
    const healed = await db.translationAgentLog.count({ where: { action: 'RETRY_QUEUE_HEAL' } })
    if (healed > 0) return
    const result = await db.translationJob.updateMany({
      where: { status: 'failed' },
      data: { status: 'pending', attempts: 0, nextRetryAt: null, error: null, processedAt: null },
    })
    await logAgentAction({
      action: 'RETRY_QUEUE_HEAL',
      status: 'success',
      summary: `legacy failed translations healed — ${result.count} job(s) re-queued with a fresh 5-try budget`,
      details: { requeued: result.count },
      actor: 'system',
    })
    if (result.count > 0) {
      console.log(`[translation-agent] retry-queue heal: ${result.count} old failed job(s) re-queued`)
    }
  } catch (error) {
    console.warn('[translation-agent] retry-queue heal failed:', (error as Error)?.message || error)
  }
}

/** Guard key for the terminology-audit top-up (runs once per version). */
const TERMS_AUDIT_SETTING_KEY = 'translation-agent.terms-audit-version'
const TERMS_AUDIT_VERSION = '0.6.98'

/**
 * 0.6.98 — ONE-TIME terminology-audit top-up: the audited key set grew from
 * 9 to 29 per-category terms. Existing deployments get the new vocabulary:
 *   - built-in categories: the MISSING audited keys are created from the
 *     curated trilingual defaults (createMissingBuiltInTermRows — create-only,
 *     existing values never touched);
 *   - custom categories: a specialized terminology generation job is queued
 *     so the agent derives domain values for the new keys (and the specialty
 *     catalog when the category has none).
 * Guarded by a PlatformSetting version marker — admin deletions after the
 * top-up survive every restart.
 */
async function ensureTermsAuditTopUp(): Promise<void> {
  try {
    const marker = await db.platformSetting.findUnique({ where: { key: TERMS_AUDIT_SETTING_KEY } })
    if (marker?.value === TERMS_AUDIT_VERSION) return
    const builtInCreated = await createMissingBuiltInTermRows()
    let customsQueued = 0
    const customs = await db.agencyCategory.findMany({
      where: { slug: { notIn: ['DOCTOR', 'CLINIC', 'LAW_FIRM', 'BARBER'] }, isActive: true },
      select: { id: true, name: true },
    })
    for (const cat of customs) {
      try {
        if (await enqueueCategoryTermGeneration(cat.id, 'system:terms-audit')) customsQueued++
      } catch (e) {
        console.warn(`[translation-agent] terms top-up queue failed for "${cat.name}":`, (e as Error)?.message || e)
      }
    }
    await db.platformSetting.upsert({
      where: { key: TERMS_AUDIT_SETTING_KEY },
      create: { key: TERMS_AUDIT_SETTING_KEY, value: TERMS_AUDIT_VERSION },
      update: { value: TERMS_AUDIT_VERSION },
    })
    await logAgentAction({
      action: 'TERMS_AUDIT_TOPUP',
      status: 'success',
      summary: `terminology audit v${TERMS_AUDIT_VERSION} — ${builtInCreated} built-in term row(s) created, ${customsQueued} custom categorie(s) queued for generation`,
      details: { version: TERMS_AUDIT_VERSION, builtInCreated, customsQueued, auditedKeys: CATEGORY_TERM_KEYS.length },
      actor: 'system',
    })
    if (builtInCreated || customsQueued) {
      console.log(`[translation-agent] terms audit v${TERMS_AUDIT_VERSION}: +${builtInCreated} built-in rows, ${customsQueued} custom categories queued`)
    }
  } catch (error) {
    console.warn('[translation-agent] terms audit top-up failed:', (error as Error)?.message || error)
  }
}

/**
 * Starts the 60s due-check loop: when `intervalMinutes` elapsed since the
 * last run (default 5), ONE batch window executes. Overlap-proof.
 */
export function startTranslationAgentScheduler(): void {
  if (schedulerStarted) return
  schedulerStarted = true

  // 0.6.98 — boot heal + terminology-audit top-up (both one-time, both
  // best-effort). Delayed a few seconds so the boot DB connection is warm.
  void (async () => {
    await new Promise((r) => setTimeout(r, 5_000))
    await healLegacyFailedJobs()
    await ensureTermsAuditTopUp()
  })()

  // 0.6.65 — one-time boot heal: re-stamp EVERY stored model id (keys with a
  // hand-typed/wrong/empty id and the config row) with the pinned flash id so
  // admin displays always match what the engine actually calls. Purely
  // cosmetic on top of the use-time pinning — the engine ignores stored ids.
  // NOTE: TranslationApiKey.model is nullable (null branch is valid there),
  // but TranslationAgentConfig.model is NOT — filtering a non-nullable column
  // with null makes Prisma reject the whole query ("Argument `model` is
  // missing"), so the config heal uses the not-clause only (0.6.64 bug).
  void (async () => {
    try {
      const [keys, cfg] = await Promise.all([
        db.translationApiKey.updateMany({
          where: { OR: [{ model: null }, { model: { not: DEFAULT_AGENT_MODEL } }] },
          data: { model: DEFAULT_AGENT_MODEL },
        }),
        db.translationAgentConfig.updateMany({
          where: { model: { not: DEFAULT_AGENT_MODEL } },
          data: { model: DEFAULT_AGENT_MODEL },
        }),
      ])
      if (keys.count || cfg.count) {
        console.log(`[translation-agent] model pinned to ${DEFAULT_AGENT_MODEL} — healed ${keys.count} key(s), ${cfg.count} config row(s)`)
      }
    } catch (error) {
      console.warn('[translation-agent] model heal failed:', (error as Error)?.message || error)
    }
  })()

  const tick = async (): Promise<void> => {
    if (runInFlight) return
    try {
      const config = await getAgentConfig()
      if (!config.enabled) return
      const intervalMs = Math.max(1, Math.min(120, config.intervalMinutes || 5)) * 60_000
      const last = config.lastRunAt ? config.lastRunAt.getTime() : 0
      if (Date.now() - last < intervalMs - 1500) return
      runInFlight = true
      try {
        const stats = await runTranslationBatch(false)
        if (stats.ran) console.log(`[translation-agent] window done — ${stats.message} (${stats.provider})`)
      } finally {
        runInFlight = false
      }
    } catch (error) {
      runInFlight = false
      console.warn('[translation-agent] scheduler tick failed:', (error as Error)?.message || error)
    }
  }

  // First window 45s after boot, then a due-check every 60s.
  setTimeout(() => { void tick() }, 45_000)
  setInterval(() => { void tick() }, 60_000)
  console.log('[translation-agent] scheduler started (batched windows, dictionary-first)')
}
