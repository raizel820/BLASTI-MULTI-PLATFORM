/**
 * @blasti/api — AI Poster Service routes (0.6.157)
 *
 * Agencies generate printable front-door / front-desk posters carrying the
 * service's QR codes (website download page, Google Play, scan-to-join-queue)
 * plus their name/logo/contact block. Creation paths:
 *   • TEMPLATE  — admin-curated template art, UNLIMITED on every tier
 *   • AI_PROMPT — prompt-driven AI art, monthly quota per SubscriptionPlan
 *                 (plan benefit `aiPosters`; -1 = unlimited)
 * Composition + QR stamping happen server-side (lib/poster-engine.ts) in an
 * async job; clients poll GET /:id until status READY/FAILED.
 *
 * Agency routes (owner session):
 *   GET  /templates            → active templates for the agency's category
 *   GET  /prompts              → active preset prompts for the category
 *   GET  /usage                → plan limits snapshot (aiUsed/aiLimit/uploads)
 *   GET  /assets               → uploaded poster assets
 *   POST /assets               → multipart upload (plan benefit
 *                                `posterImageUploads` gate, images ≤5MB)
 *   DELETE /assets/:id
 *   POST /generate             → enqueue a poster job
 *   GET  /mine                 → latest posters of this agency
 *   GET  /:id                  → status poll (ownership enforced)
 *   DELETE /:id                → delete poster + its files
 *
 * Admin routes (SUPER_ADMIN):
 *   GET/POST /admin/templates · PATCH/DELETE /admin/templates/:id
 *   GET/POST /admin/prompts   · PATCH/DELETE /admin/prompts/:id
 *   GET/PUT  /admin/settings  → poster service settings (QR target URLs,
 *                                watermark)
 *   GET      /admin/stats     → service-wide usage counters
 */

import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAuth, requireAdmin, authErrorResponse, type SessionUser } from '../lib/auth'
import {
  enforceRateLimit,
  GENERAL_RATE_LIMIT,
  isRateLimitError,
  rateLimitErrorResponse,
  recordSuccessfulRequest,
  recordFailedRequest,
} from '../lib/rate-limit'
import {
  assertOperational,
  checkPlanBenefit,
  planLimitResponse,
  resolveAgencyPlan,
} from '../lib/plan-benefits'
import {
  saveUpload,
  deleteByStoragePath,
  makeFilename,
  SAFE_TYPE_RE,
} from '../lib/storage'
import {
  normalizeSizeKey,
  getPosterSettings,
  kickPosterJob,
  parseElements,
} from '../lib/poster-engine'

const app = new Hono()

// ─── Shared helpers ─────────────────────────────────────────────────────────

const POSTER_ASSET_MAX_BYTES = 5 * 1024 * 1024
const POSTER_ASSET_MAX_COUNT = 24
const ASSET_MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
}
const ASSET_EXTENSIONS = new Set(Object.keys(ASSET_MIME_BY_EXT))

/**
 * 0.6.158 — poster categories come from the AGENCY CATEGORIES MANAGER
 * (AgencyCategory dictionary), not a hardcoded list. Templates/prompts store
 * the dictionary SLUG (e.g. 'DOCTOR', or a custom row's slug) or the special
 * 'general' bucket (visible to every agency). Legacy rows seeded by 0.6.157
 * used lowercase landing slugs — the resolver below canonicalizes them and
 * backfillPosterCategories() rewrites stored rows at boot.
 */

/** 0.6.157 seed slugs → built-in dictionary slugs. */
const LEGACY_POSTER_CATEGORY_MAP: Record<string, string> = {
  doctors: 'DOCTOR',
  clinics: 'CLINIC',
  lawyers: 'LAW_FIRM',
  barbers: 'BARBER',
  banks: 'BANK',
}

let posterCategoryCache: { slugs: Array<{ slug: string; name: string }>; at: number } | null = null
const POSTER_CATEGORY_CACHE_MS = 30_000

async function activePosterCategories(): Promise<Array<{ slug: string; name: string }>> {
  if (posterCategoryCache && Date.now() - posterCategoryCache.at < POSTER_CATEGORY_CACHE_MS) {
    return posterCategoryCache.slugs
  }
  const rows = await db.agencyCategory.findMany({
    where: { isActive: true },
    select: { slug: true, name: true },
    orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
  })
  posterCategoryCache = { slugs: rows, at: Date.now() }
  return rows
}

/** Invalidate the cache (category CRUD keeps the resolver fresh). */
export function invalidatePosterCategoryCache(): void {
  posterCategoryCache = null
}

/**
 * Resolve ANY incoming category value (dictionary slug, custom name, or a
 * 0.6.157 legacy seed slug) to the canonical ACTIVE dictionary slug, or the
 * `fallback` ('general' on create, the stored value on patch).
 */
async function safeCategory(value: unknown, fallback = 'general'): Promise<string> {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw || raw.toLowerCase() === 'general') return 'general'
  const lower = raw.toLowerCase()
  const cats = await activePosterCategories()
  // Exact/case-insensitive dictionary slug or name match (the dictionary is
  // the single source of truth).
  const hit = cats.find((r) => r.slug.toLowerCase() === lower || r.name.toLowerCase() === lower)
  if (hit) return hit.slug
  // Legacy seed slug (0.6.157) → built-in dictionary slug, only if alive.
  const legacy = LEGACY_POSTER_CATEGORY_MAP[lower]
  if (legacy && cats.some((r) => r.slug.toLowerCase() === legacy.toLowerCase())) return legacy
  return fallback
}

/**
 * Boot-time backfill: canonicalize every stored PosterTemplate / preset
 * prompt / poster category value onto the live dictionary. Idempotent —
 * runs once per boot, touches only rows whose value actually resolves
 * differently (0.6.157 lowercase seed rows → dictionary slugs; unknown
 * values → 'general').
 */
export async function backfillPosterCategories(): Promise<void> {
  try {
    for (const table of ['posterTemplate', 'posterPresetPrompt'] as const) {
      const rows = await (db[table] as typeof db.posterTemplate).findMany({
        select: { id: true, category: true },
      })
      for (const row of rows) {
        const canonical = await safeCategory(row.category, 'general')
        if (canonical !== row.category) {
          await (db[table] as typeof db.posterTemplate).update({
            where: { id: row.id },
            data: { category: canonical },
          })
        }
      }
    }
  } catch (err) {
    console.warn('[POSTERS] category backfill skipped:', err instanceof Error ? err.message : err)
  }
}

function str(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null
  const v = value.trim()
  return v.length > 0 ? v.slice(0, max) : null
}

/** The agency owned by this session user (owner-only surface). */
async function agencyForUser(user: SessionUser) {
  if (!user?.id) return null
  return db.agency.findFirst({
    where: { ownerId: user.id },
    select: {
      id: true, name: true, customCode: true, category: true,
      subscriptionStatus: true, subscriptionExpiresAt: true, subscriptionPlanId: true, subscriptionTier: true,
    },
  })
}

/** Usage snapshot for the studio UI (limits + month counters). */
async function posterUsage(agencyId: string) {
  const resolved = await resolveAgencyPlan(agencyId)
  const plan = resolved?.plan ?? null
  const monthStart = new Date()
  monthStart.setUTCDate(1)
  monthStart.setUTCHours(0, 0, 0, 0)
  const monthEnd = new Date(monthStart)
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1)
  const aiUsed = await db.poster.count({
    where: { agencyId, kind: 'AI_PROMPT', createdAt: { gte: monthStart, lt: monthEnd } },
  })
  return {
    planName: plan?.displayName ?? null,
    aiLimit: plan ? plan.aiPostersPerMonth : null, // null = fail-open → treated as unlimited client-side
    aiUsed,
    templateUnlimited: true,
    canUploadImages: plan ? plan.posterImageUploads : true,
  }
}

function serializeTemplate(t: {
  id: string; name: string; nameAr: string | null; nameFr: string | null
  category: string; imageUrl: string | null; layout: string | null
  headline: string | null; isActive: boolean; sortOrder: number
}) {
  return {
    id: t.id,
    name: t.name,
    nameAr: t.nameAr,
    nameFr: t.nameFr,
    category: t.category,
    imageUrl: t.imageUrl,
    layout: t.layout,
    headline: t.headline,
    isActive: t.isActive,
    sortOrder: t.sortOrder,
  }
}

function serializePoster(p: {
  id: string; agencyId: string; kind: string; templateId: string | null
  prompt: string | null; presetId: string | null; status: string; statusText: string | null
  size: string; elements: string | null; imageUrl: string | null; error: string | null
  createdAt: Date; updatedAt: Date; template?: { name: string } | null
}) {
  return {
    id: p.id,
    agencyId: p.agencyId,
    kind: p.kind,
    templateId: p.templateId,
    templateName: p.template?.name ?? null,
    prompt: p.prompt,
    presetId: p.presetId,
    status: p.status,
    statusText: p.statusText,
    size: p.size,
    elements: parseElements(p.elements),
    imageUrl: p.imageUrl,
    error: p.error,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }
}

// ═══ AGENCY ROUTES ══════════════════════════════════════════════════════════

// GET /templates — active templates for the agency's category (+ general)
app.get('/templates', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const templates = await db.posterTemplate.findMany({
      where: { isActive: true, category: { in: [agency.category, 'general'] } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    })
    const usage = await posterUsage(agency.id)
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, templates: templates.map(serializeTemplate), usage })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// GET /prompts — active preset prompts for the agency's category
app.get('/prompts', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const prompts = await db.posterPresetPrompt.findMany({
      where: { isActive: true, category: { in: [agency.category, 'general'] } },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: { id: true, category: true, prompt: true, label: true, styleHints: true },
    })
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, prompts })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// GET /usage — plan limit snapshot
app.get('/usage', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const usage = await posterUsage(agency.id)
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, usage })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ── Assets (paid-tier uploads) ──

app.get('/assets', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const assets = await db.posterAsset.findMany({
      where: { agencyId: agency.id },
      orderBy: { createdAt: 'desc' },
      take: 60,
    })
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, assets })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.post('/assets', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    // Operational gate + the paid-tier upload flag. 0.6.164 — plan-aware:
    // dormantOperations plans (FREE tier) keep poster/printing setup usable;
    // the upload flag + AI-poster limits below still enforce the plan.
    const uploadPlanRes = await resolveAgencyPlan(agency.id)
    const op = assertOperational(agency, uploadPlanRes?.plan ?? null)
    if (!op.ok) return planLimitResponse(op)
    const uploadGate = await checkPlanBenefit(agency.id, 'posterImageUploads')
    if (!uploadGate.ok) return planLimitResponse(uploadGate)

    const formData = await c.req.formData()
    const file = formData.get('file') as File | null
    if (!file || typeof file === 'string') {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No file provided' }, 400)
    }
    const ext = (file.name.split('.').pop() || '').toLowerCase()
    if (!ASSET_EXTENSIONS.has(ext)) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Only jpg/jpeg/png/webp/gif images are allowed' }, 400)
    }
    const buf = Buffer.from(await file.arrayBuffer())
    if (buf.length === 0 || buf.length > POSTER_ASSET_MAX_BYTES) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Image must be between 1 byte and 5 MB' }, 400)
    }
    const count = await db.posterAsset.count({ where: { agencyId: agency.id } })
    if (count >= POSTER_ASSET_MAX_COUNT) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: `You can keep up to ${POSTER_ASSET_MAX_COUNT} poster images — delete some first` }, 400)
    }
    const kindRaw = str(formData.get('kind') as string | null, 10)
    const kind = kindRaw === 'logo' ? 'logo' : 'image'
    const saved = await saveUpload('posters', buf, makeFilename(ext))
    const asset = await db.posterAsset.create({
      data: {
        agencyId: agency.id,
        kind,
        name: str(file.name, 120) || null,
        url: `/api/upload/file/${saved.storagePath}`,
        storagePath: saved.storagePath,
      },
    })
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, asset })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.delete('/assets/:id', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const id = c.req.param('id')
    const asset = await db.posterAsset.findFirst({ where: { id, agencyId: agency.id } })
    if (!asset) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Asset not found' }, 404)
    }
    await db.posterAsset.delete({ where: { id: asset.id } })
    await deleteByStoragePath(asset.storagePath)
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ── Generation ──

app.post('/generate', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const generatePlanRes = await resolveAgencyPlan(agency.id)
    const op = assertOperational(agency, generatePlanRes?.plan ?? null)
    if (!op.ok) return planLimitResponse(op)

    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Invalid request body' }, 400)
    }
    const kind = body.kind === 'AI_PROMPT' ? 'AI_PROMPT' : 'TEMPLATE'
    const size = normalizeSizeKey((body as { size?: unknown }).size)

    // Elements: boolean allow-list + optional background asset
    const rawElements = parseElements((body as { elements?: unknown }).elements)
    const elements: Record<string, boolean | string | null> = {
      name: rawElements.name === true,
      logo: rawElements.logo === true,
      address: rawElements.address === true,
      phone: rawElements.phone === true,
      email: rawElements.email === true,
      website: rawElements.website === true,
      qrDownload: rawElements.qrDownload === true,
      qrPlay: rawElements.qrPlay === true,
      qrJoin: rawElements.qrJoin === true,
      backgroundAssetId: null,
    }

    // Custom background asset (paid-tier flag + ownership check)
    if (rawElements.backgroundAssetId) {
      const uploadGate = await checkPlanBenefit(agency.id, 'posterImageUploads')
      if (!uploadGate.ok) return planLimitResponse(uploadGate)
      const asset = await db.posterAsset.findFirst({
        where: { id: rawElements.backgroundAssetId, agencyId: agency.id },
      })
      if (!asset) {
        if (clientIp) recordFailedRequest(clientIp)
        return c.json({ success: false, error: 'Selected poster image not found' }, 404)
      }
      elements.backgroundAssetId = asset.id
    }

    let templateId: string | null = null
    let prompt: string | null = null
    let presetId: string | null = null

    if (kind === 'TEMPLATE') {
      templateId = typeof (body as { templateId?: unknown }).templateId === 'string'
        ? (body as { templateId: string }).templateId
        : null
      if (!templateId) {
        if (clientIp) recordFailedRequest(clientIp)
        return c.json({ success: false, error: 'templateId is required for template posters' }, 400)
      }
      const template = await db.posterTemplate.findFirst({
        where: { id: templateId, isActive: true },
      })
      if (!template) {
        if (clientIp) recordFailedRequest(clientIp)
        return c.json({ success: false, error: 'Template not found or inactive' }, 404)
      }
      // Templates are UNLIMITED on every tier — no plan check.
    } else {
      // AI_PROMPT: the monthly quota gate (plan benefit, -1 = unlimited)
      const quota = await checkPlanBenefit(agency.id, 'aiPosters')
      if (!quota.ok) return planLimitResponse(quota)

      const presetIdRaw = typeof (body as { presetId?: unknown }).presetId === 'string'
        ? (body as { presetId: string }).presetId
        : null
      if (presetIdRaw) {
        const preset = await db.posterPresetPrompt.findFirst({ where: { id: presetIdRaw, isActive: true } })
        if (!preset) {
          if (clientIp) recordFailedRequest(clientIp)
          return c.json({ success: false, error: 'Preset prompt not found' }, 404)
        }
        presetId = preset.id
        prompt = str((body as { prompt?: unknown }).prompt, 600) || preset.prompt
      } else {
        prompt = str((body as { prompt?: unknown }).prompt, 600)
        if (!prompt || prompt.length < 3) {
          if (clientIp) recordFailedRequest(clientIp)
          return c.json({ success: false, error: 'Describe your poster in a few words (3–600 characters)' }, 400)
        }
      }
    }

    const poster = await db.poster.create({
      data: {
        agencyId: agency.id,
        kind,
        templateId,
        prompt,
        presetId,
        size,
        status: 'PENDING',
        elements: JSON.stringify(elements),
      },
    })
    kickPosterJob(poster.id)
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, poster: serializePoster(poster) }, 201)
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// GET /mine — latest posters of this agency
app.get('/mine', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const posters = await db.poster.findMany({
      where: { agencyId: agency.id },
      orderBy: { createdAt: 'desc' },
      take: 60,
      include: { template: { select: { name: true } } },
    })
    const usage = await posterUsage(agency.id)
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, posters: posters.map(serializePoster), usage })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// GET /:id — status poll (ownership enforced)
app.get('/:id', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    const isAdmin = user.role === 'SUPER_ADMIN'
    if (!agency && !isAdmin) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const poster = await db.poster.findUnique({
      where: { id: c.req.param('id') },
      include: { template: { select: { name: true } } },
    })
    if (!poster || (!isAdmin && poster.agencyId !== agency!.id)) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Poster not found' }, 404)
    }
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, poster: serializePoster(poster) })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// DELETE /:id — delete poster + files
app.delete('/:id', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)
    const user = await requireAuth(c)
    const agency = await agencyForUser(user)
    const isAdmin = user.role === 'SUPER_ADMIN'
    if (!agency && !isAdmin) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'No agency linked to this account' }, 403)
    }
    const poster = await db.poster.findUnique({ where: { id: c.req.param('id') } })
    if (!poster || (!isAdmin && poster.agencyId !== agency!.id)) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Poster not found' }, 404)
    }
    await db.poster.delete({ where: { id: poster.id } })
    if (poster.imageStoragePath) await deleteByStoragePath(poster.imageStoragePath)
    if (poster.artStoragePath) await deleteByStoragePath(poster.artStoragePath)
    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true })
  } catch (error) {
    if (isRateLimitError(error)) {
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429, res.headers)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ═══ ADMIN ROUTES ═══════════════════════════════════════════════════════════

function ensureSafeBucketName(bucket: string): string {
  if (!SAFE_TYPE_RE.test(bucket)) throw new Error('Invalid bucket')
  return bucket
}
// GET /admin/templates — ALL templates (incl. inactive)
app.get('/admin/templates', async (c) => {
  try {
    await requireAdmin(c)
    const templates = await db.posterTemplate.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'desc' }],
    })
    return c.json({ success: true, templates: templates.map(serializeTemplate) })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// POST /admin/templates — multipart (image optional)
app.post('/admin/templates', async (c) => {
  try {
    await requireAdmin(c)
    const form = await c.req.formData()
    const name = str(form.get('name') as string | null, 80)
    if (!name) return c.json({ success: false, error: 'Template name is required' }, 400)
    const category = await safeCategory(form.get('category') as string | null)

    let imageUrl: string | null = null
    let imageStoragePath: string | null = null
    const file = form.get('image') as File | null
    if (file && typeof file !== 'string') {
      const ext = (file.name.split('.').pop() || '').toLowerCase()
      if (!ASSET_EXTENSIONS.has(ext)) {
        return c.json({ success: false, error: 'Template art must be jpg/png/webp/gif' }, 400)
      }
      const buf = Buffer.from(await file.arrayBuffer())
      if (buf.length === 0 || buf.length > 10 * 1024 * 1024) {
        return c.json({ success: false, error: 'Template art must be ≤ 10 MB' }, 400)
      }
      ensureSafeBucketName('posters')
      const saved = await saveUpload('posters', buf, makeFilename(ext))
      imageUrl = `/api/upload/file/${saved.storagePath}`
      imageStoragePath = saved.storagePath
    }

    const layout = str(form.get('layout') as string | null, 2000)
    if (layout) {
      try { JSON.parse(layout) } catch { return c.json({ success: false, error: 'layout must be valid JSON' }, 400) }
    }
    const headline = str(form.get('headline') as string | null, 400)
    if (headline) {
      try { JSON.parse(headline) } catch { return c.json({ success: false, error: 'headline must be valid JSON ({ar,fr,en})' }, 400) }
    }
    const isActive = String(form.get('isActive') ?? 'true') !== 'false'
    const sortOrderRaw = Number(form.get('sortOrder') ?? 0)
    const template = await db.posterTemplate.create({
      data: {
        name,
        nameAr: str(form.get('nameAr') as string | null, 80),
        nameFr: str(form.get('nameFr') as string | null, 80),
        category,
        imageUrl,
        imageStoragePath,
        layout,
        headline,
        isActive,
        sortOrder: Number.isFinite(sortOrderRaw) ? Math.trunc(sortOrderRaw) : 0,
      },
    })
    return c.json({ success: true, template: serializeTemplate(template) }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// PATCH /admin/templates/:id — JSON body (no image swap) or multipart (with image)
app.patch('/admin/templates/:id', async (c) => {
  try {
    await requireAdmin(c)
    const id = c.req.param('id')
    const existing = await db.posterTemplate.findUnique({ where: { id } })
    if (!existing) return c.json({ success: false, error: 'Template not found' }, 404)

    const contentType = c.req.header('content-type') || ''
    const data: Record<string, unknown> = {}

    if (contentType.includes('multipart/form-data')) {
      const form = await c.req.formData()
      const name = str(form.get('name') as string | null, 80)
      if (name) data.name = name
      const nameAr = str(form.get('nameAr') as string | null, 80)
      if (nameAr !== null) data.nameAr = nameAr
      const nameFr = str(form.get('nameFr') as string | null, 80)
      if (nameFr !== null) data.nameFr = nameFr
      const categoryRaw = form.get('category') as string | null
      if (categoryRaw) data.category = await safeCategory(categoryRaw, existing.category)
      const layout = str(form.get('layout') as string | null, 2000)
      if (layout !== null) {
        try { JSON.parse(layout) } catch { return c.json({ success: false, error: 'layout must be valid JSON' }, 400) }
        data.layout = layout
      }
      const headline = str(form.get('headline') as string | null, 400)
      if (headline !== null) {
        try { JSON.parse(headline) } catch { return c.json({ success: false, error: 'headline must be valid JSON ({ar,fr,en})' }, 400) }
        data.headline = headline
      }
      const isActiveRaw = form.get('isActive')
      if (isActiveRaw !== null) data.isActive = String(isActiveRaw) !== 'false'
      const sortOrderRaw = Number(form.get('sortOrder'))
      if (Number.isFinite(sortOrderRaw)) data.sortOrder = Math.trunc(sortOrderRaw)
      const file = form.get('image') as File | null
      if (file && typeof file !== 'string') {
        const ext = (file.name.split('.').pop() || '').toLowerCase()
        if (!ASSET_EXTENSIONS.has(ext)) {
          return c.json({ success: false, error: 'Template art must be jpg/png/webp/gif' }, 400)
        }
        const buf = Buffer.from(await file.arrayBuffer())
        if (buf.length === 0 || buf.length > 10 * 1024 * 1024) {
          return c.json({ success: false, error: 'Template art must be ≤ 10 MB' }, 400)
        }
        const saved = await saveUpload('posters', buf, makeFilename(ext))
        data.imageUrl = `/api/upload/file/${saved.storagePath}`
        data.imageStoragePath = saved.storagePath
        // Best-effort cleanup of the replaced art
        if (existing.imageStoragePath) await deleteByStoragePath(existing.imageStoragePath)
      }
    } else {
      const body = await c.req.json().catch(() => ({}))
      const b = (body ?? {}) as Record<string, unknown>
      if (typeof b.name === 'string' && b.name.trim()) data.name = b.name.trim().slice(0, 80)
      if (typeof b.nameAr === 'string' || b.nameAr === null) data.nameAr = b.nameAr ? String(b.nameAr).slice(0, 80) : null
      if (typeof b.nameFr === 'string' || b.nameFr === null) data.nameFr = b.nameFr ? String(b.nameFr).slice(0, 80) : null
      if (typeof b.category === 'string') data.category = await safeCategory(b.category, existing.category)
      if (typeof b.layout === 'string' || b.layout === null) {
        if (b.layout) { try { JSON.parse(b.layout) } catch { return c.json({ success: false, error: 'layout must be valid JSON' }, 400) } }
        data.layout = b.layout ?? null
      }
      if (typeof b.headline === 'string' || b.headline === null) {
        if (b.headline) { try { JSON.parse(b.headline) } catch { return c.json({ success: false, error: 'headline must be valid JSON ({ar,fr,en})' }, 400) } }
        data.headline = b.headline ?? null
      }
      if (typeof b.isActive === 'boolean') data.isActive = b.isActive
      if (typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder)) data.sortOrder = Math.trunc(b.sortOrder)
    }

    const template = await db.posterTemplate.update({ where: { id }, data })
    return c.json({ success: true, template: serializeTemplate(template) })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// DELETE /admin/templates/:id — deletes row + art file
app.delete('/admin/templates/:id', async (c) => {
  try {
    await requireAdmin(c)
    const id = c.req.param('id')
    const existing = await db.posterTemplate.findUnique({ where: { id } })
    if (!existing) return c.json({ success: false, error: 'Template not found' }, 404)
    await db.posterTemplate.delete({ where: { id } })
    if (existing.imageStoragePath) await deleteByStoragePath(existing.imageStoragePath)
    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ── Preset prompts ──

app.get('/admin/prompts', async (c) => {
  try {
    await requireAdmin(c)
    const prompts = await db.posterPresetPrompt.findMany({
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    })
    return c.json({ success: true, prompts })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.post('/admin/prompts', async (c) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ success: false, error: 'Invalid body' }, 400)
    const b = body as Record<string, unknown>
    const prompt = str(b.prompt, 600)
    if (!prompt || prompt.length < 3) return c.json({ success: false, error: 'prompt (3–600 chars) is required' }, 400)
    const label = typeof b.label === 'object' && b.label !== null ? JSON.stringify(b.label).slice(0, 400) : null
    const preset = await db.posterPresetPrompt.create({
      data: {
        category: await safeCategory(b.category),
        prompt,
        label,
        styleHints: str(b.styleHints, 300),
        isActive: b.isActive !== false,
        sortOrder: typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder) ? Math.trunc(b.sortOrder) : 0,
      },
    })
    return c.json({ success: true, prompt: preset }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.patch('/admin/prompts/:id', async (c) => {
  try {
    await requireAdmin(c)
    const existing = await db.posterPresetPrompt.findUnique({ where: { id: c.req.param('id') } })
    if (!existing) return c.json({ success: false, error: 'Preset prompt not found' }, 404)
    const body = await c.req.json().catch(() => ({}))
    const b = (body ?? {}) as Record<string, unknown>
    const data: Record<string, unknown> = {}
    if (typeof b.prompt === 'string' && b.prompt.trim().length >= 3) data.prompt = b.prompt.trim().slice(0, 600)
    if (typeof b.category === 'string') data.category = await safeCategory(b.category, existing.category)
    if (typeof b.label === 'object' && b.label !== null) data.label = JSON.stringify(b.label).slice(0, 400)
    if (b.label === null) data.label = null
    if (typeof b.styleHints === 'string' || b.styleHints === null) data.styleHints = b.styleHints ? String(b.styleHints).slice(0, 300) : null
    if (typeof b.isActive === 'boolean') data.isActive = b.isActive
    if (typeof b.sortOrder === 'number' && Number.isFinite(b.sortOrder)) data.sortOrder = Math.trunc(b.sortOrder)
    const prompt = await db.posterPresetPrompt.update({ where: { id: existing.id }, data })
    return c.json({ success: true, prompt })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.delete('/admin/prompts/:id', async (c) => {
  try {
    await requireAdmin(c)
    const existing = await db.posterPresetPrompt.findUnique({ where: { id: c.req.param('id') } })
    if (!existing) return c.json({ success: false, error: 'Preset prompt not found' }, 404)
    await db.posterPresetPrompt.delete({ where: { id: existing.id } })
    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ── Settings ──

app.get('/admin/settings', async (c) => {
  try {
    await requireAdmin(c)
    const settings = await getPosterSettings()
    return c.json({ success: true, settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

app.put('/admin/settings', async (c) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json().catch(() => null)
    if (!body || typeof body !== 'object') return c.json({ success: false, error: 'Invalid body' }, 400)
    const b = (body ?? {}) as Record<string, unknown>
    const current = await getPosterSettings()

    const pairs: Array<[string, string]> = []
    const siteUrl = typeof b.siteUrl === 'string' ? b.siteUrl.trim() : current.siteUrl
    const downloadUrl = typeof b.downloadUrl === 'string' ? b.downloadUrl.trim() : current.downloadUrl
    const playStoreUrl = typeof b.playStoreUrl === 'string' ? b.playStoreUrl.trim() : current.playStoreUrl
    for (const [value, key] of [
      [siteUrl, 'poster.site_url'],
      [downloadUrl, 'poster.download_url'],
      [playStoreUrl, 'poster.play_store_url'],
    ] as Array<[string, string]>) {
      if (!/^https?:\/\/.+/i.test(value)) {
        return c.json({ success: false, error: `${key} must be a valid http(s) URL` }, 400)
      }
      pairs.push([key, value.replace(/\/+$/, '')])
    }
    const watermark = typeof b.watermark === 'string' ? b.watermark.trim().slice(0, 40) : current.watermark
    pairs.push(['poster.watermark', watermark])

    for (const [key, value] of pairs) {
      await db.platformSetting.upsert({
        where: { key },
        create: { key, value },
        update: { value },
      })
    }
    const settings = await getPosterSettings()
    return c.json({ success: true, settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ── Stats ──

app.get('/admin/stats', async (c) => {
  try {
    await requireAdmin(c)
    const monthStart = new Date()
    monthStart.setUTCDate(1)
    monthStart.setUTCHours(0, 0, 0, 0)
    const [total, aiTotal, templateTotal, thisMonth, failed, ready, agencies] = await Promise.all([
      db.poster.count(),
      db.poster.count({ where: { kind: 'AI_PROMPT' } }),
      db.poster.count({ where: { kind: 'TEMPLATE' } }),
      db.poster.count({ where: { createdAt: { gte: monthStart } } }),
      db.poster.count({ where: { status: 'FAILED' } }),
      db.poster.count({ where: { status: 'READY' } }),
      db.poster.groupBy({ by: ['agencyId'], _count: { _all: true }, orderBy: { _count: { agencyId: 'desc' } }, take: 10 }),
    ])
    const agencyIds = agencies.map((a) => a.agencyId)
    const agencyRows = agencyIds.length
      ? await db.agency.findMany({ where: { id: { in: agencyIds } }, select: { id: true, name: true, customCode: true, category: true } })
      : []
    const templateCount = await db.posterTemplate.count()
    const activeTemplates = await db.posterTemplate.count({ where: { isActive: true } })
    const promptCount = await db.posterPresetPrompt.count()
    return c.json({
      success: true,
      stats: {
        total, aiTotal, templateTotal, thisMonth, failed, ready,
        templateCount, activeTemplates, promptCount,
        topAgencies: agencies.map((a) => ({
          agencyId: a.agencyId,
          count: a._count._all,
          agency: agencyRows.find((r) => r.id === a.agencyId) ?? null,
        })),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ── Admin: list ALL recent posters (support desk view) ──
app.get('/admin/posters', async (c) => {
  try {
    await requireAdmin(c)
    const posters = await db.poster.findMany({
      orderBy: { createdAt: 'desc' },
      take: 60,
      include: {
        template: { select: { name: true } },
        agency: { select: { id: true, name: true, customCode: true, category: true } },
      },
    })
    return c.json({
      success: true,
      posters: posters.map((p) => ({
        ...serializePoster(p),
        agency: p.agency,
      })),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

export default app
