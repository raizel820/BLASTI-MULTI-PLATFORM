import { z } from 'zod'
import { Hono } from 'hono'
import { db, Prisma } from '@blasti/db'
import { requireRole, requireAgencyAccess, authErrorResponse, createSessionToken, resolveClientPlatform, readSessionIdFromContext } from '../lib/auth'
import { adminCreateAgencySchema, updateAgencyProfileSchema, validateBody, wilayaCodeRegex } from '../lib/validations'
// 0.6.164 — Fraud Guard: phone-hash registry, disposable emails, device
// fingerprinting + creation rate limits, retired-code binding.
import {
  checkPhoneHashRegistry,
  enforceAgencyCreationRateLimit,
  extractClientFraudSignals,
  getFraudGuardSettings,
  isPublicCodeRetired,
  recordConsumedFreeTrial,
} from '../lib/fraud-guard'
// Task 5-a (0.6.120) — owner consent ledger for self-service agency creation.
import { recordUserConsents } from '../lib/legal-server'
import { enforceRateLimit, getClientIp, AGENCY_LISTING_RATE_LIMIT, AGENCY_SEARCH_RATE_LIMIT, PUBLIC_RATE_LIMIT, isRateLimitError, rateLimitErrorResponse, recordFailedRequest, recordSuccessfulRequest } from '../lib/rate-limit'
import { recordSyncChangeNow } from '../lib/sync-helpers'
// Performance Round — eager invalidation of the public GET response cache.
import { invalidateResponseCacheTag } from '../lib/response-cache'
// Task 51 — Agency Location & Maps: location pair rule + timestamp stamping
import { buildAgencyLocationPatch } from '../lib/map-settings'
// Agencies Management — category/specialty validation + payload enrichment.
import { attachSpecialties, categorySlugError, getActiveSpecialtyMap, serializeSpecialtyIds, specialtyIdsError } from '../lib/categories'
// 0.6.61 — AI Translation Agent: dictionary-first translation of everything
// the owner typed in ONE language + the wizard's brand-new category flow.
import { createPendingCategory, enqueueAgencyContentTranslations, sanitizeLang } from '../lib/translation-agent'
// 0.6.54 — the agency phone must be a DEDICATED number or one of the
// owner's/staff's own numbers (the create path checks holder users inline).

// ─── 0.6.128 — server-side card ETA ("approximate time to serve all current
// reservations") ────────────────────────────────────────────────────────────
// The discovery cards used to estimate client-side (waitingCount × avg,
// ×0.75/×1.3) from a RAW WAITING+CALLED count — which included ghost tickets
// (>2h old) and future-scheduled/fixed-time tickets. The listing endpoints
// now ship a canonical, ghost-filtered, date-eligible count + an ETA range
// computed server-side from the owner-set service durations when available
// (same fallback chain as the ETA engine: durationMinutes → agency
// averageServiceTime → 10).
import { todayLocalDateString } from '../lib/queue-waiting'

/** Per-agency queue load used by the customer cards. */
interface AgencyQueueLoad {
  waiting: number
  /** Mean owner-set service duration (minutes) — null when none is set. */
  avgMinutes: number | null
}

async function getReservationLoadByAgency(agencyIds: string[]): Promise<Map<string, AgencyQueueLoad>> {
  const map = new Map<string, AgencyQueueLoad>()
  if (agencyIds.length === 0) return map
  const nowPlus30 = new Date(Date.now() + 30 * 60 * 1000)
  const windowEdge = `${String(nowPlus30.getHours()).padStart(2, '0')}:${String(nowPlus30.getMinutes()).padStart(2, '0')}`
  const [loads, services] = await Promise.all([
    db.reservation.groupBy({
      by: ['agencyId'],
      where: {
        agencyId: { in: agencyIds },
        status: { in: ['WAITING', 'CALLED'] },
        // Ghost filter — WAITING tickets older than 2h (same rule as the
        // ETA engine's filterGhostTickets).
        joinedAt: { gte: new Date(Date.now() - 2 * 60 * 60 * 1000) },
        // Future-dated scheduled tickets do not delay today's line.
        OR: [{ reservedDate: null }, { reservedDate: { lte: todayLocalDateString() } }],
        // Fixed-time tickets whose slot is not imminent are not callable —
        // excluded from the "serve now" load (same rule as
        // filterImmediateServiceWindow).
        NOT: {
          AND: [
            { fixedTimeEnabled: true },
            { preferredTime: { gt: windowEdge } },
          ],
        },
      },
      _count: { _all: true },
    }),
    db.service.findMany({
      where: { agencyId: { in: agencyIds }, isActive: true },
      select: { agencyId: true, durationMinutes: true },
    }),
  ])
  const durationsByAgency = new Map<string, number[]>()
  for (const svc of services) {
    if (typeof svc.durationMinutes === 'number' && svc.durationMinutes > 0) {
      const arr = durationsByAgency.get(svc.agencyId) ?? []
      arr.push(svc.durationMinutes)
      durationsByAgency.set(svc.agencyId, arr)
    }
  }
  const loadByAgency = new Map<string, number>(
    (loads as Array<{ agencyId: string; _count: { _all: number } }>).map(
      (row) => [row.agencyId, Number(row._count?._all ?? 0)]
    )
  )
  for (const agencyId of agencyIds) {
    const durations = durationsByAgency.get(agencyId)
    const avgMinutes = durations && durations.length > 0
      ? Math.round(durations.reduce((sum, d) => sum + d, 0) / durations.length)
      : null
    map.set(agencyId, { waiting: loadByAgency.get(agencyId) ?? 0, avgMinutes })
  }
  return map
}

function etaRangeFromLoad(load: AgencyQueueLoad, fallbackAvg?: number | null): { minMinutes: number; maxMinutes: number } {
  const avg = load.avgMinutes ?? (fallbackAvg ?? 10)
  return {
    minMinutes: Math.max(1, Math.round(load.waiting * avg * 0.75)),
    maxMinutes: Math.max(1, Math.round(load.waiting * avg * 1.3)),
  }
}

// ─── Case-insensitive search (field-fix: agency & branch search) ───────────
// Prisma `contains` is CASE-SENSITIVE on PostgreSQL but case-insensitive on
// SQLite (LIKE semantics). The cloud DB is Postgres, so searching "main"
// failed to match "Main Branch" and "my agency" failed to match "My Agency"
// — the customer search looked broken. `mode: 'insensitive'` fixes Postgres
// and is only valid there, so gate it on the connector in use.
const IS_POSTGRES = /^(postgres|postgresql):/i.test(process.env.DATABASE_URL ?? '')

/** Contains filter that is case-insensitive wherever the DB supports it. */
function containsQuery(value: string): Record<string, unknown> {
  return IS_POSTGRES
    ? { contains: value, mode: 'insensitive' }
    : { contains: value }
}

const app = new Hono()

// GET /agencies — Public agency listing
app.get('/', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, AGENCY_LISTING_RATE_LIMIT)

    const search = c.req.query('search') || ''
    const category = c.req.query('category') || ''
    const specialty = c.req.query('specialty') || ''
    const rawLimit = parseInt(c.req.query('limit') || '20', 10)
    const rawOffset = parseInt(c.req.query('offset') || '0', 10)
    const limit = Math.min(Math.max(rawLimit, 1), 50)
    const offset = Math.max(rawOffset, 0)

    const where: Record<string, unknown> = {
      isActive: true,
    }

    if (search) {
      where.OR = [
        { name: containsQuery(search) },
        { nameFr: containsQuery(search) },
        { nameAr: containsQuery(search) },
        { customCode: containsQuery(search) },
      ]
    }

    if (category) {
      where.category = category
    }

    // Specialty filter — Agency.specialtyIds is a JSON string; the quoted id
    // makes `contains` boundary-exact (ids are cuids, never substrings of
    // each other once quoted).
    if (specialty) {
      where.specialtyIds = { contains: `"${specialty}"` }
    }

    // ─── 0.6.142 — Search priority: priorityListing plans rank FIRST ─────────
    // The plan's priorityListing flag must lift an agency above non-priority
    // ones. A plain `orderBy: { subscriptionPlan: { priorityListing: 'desc' } }`
    // cannot express this on PostgreSQL: agencies with NO plan row sort as
    // NULL, and NULLS FIRST is the DESC default — plan-less agencies would
    // rank ABOVE paying priority agencies. So the page is stitched from two
    // segments sharing the same filter + ordering: priority agencies first,
    // then the rest (sponsored desc, newest desc INSIDE each segment).
    // `total` stays the count of the FULL filter (priority ∪ rest == where).
    const LISTING_INCLUDE = {
      _count: {
        select: {
          services: { where: { isActive: true } },
          // Performance Round — the old shape loaded EVERY matching
          // reservation id per agency (`reservations: { select: { id } }`)
          // just to read `.length`. A filtered `_count` runs server-side
          // COUNT(*) with the (agencyId, status) index instead — on a
          // busy agency this drops thousands of rows per request to a
          // single aggregate on the hottest public endpoint.
          reservations: { where: { status: { in: ['WAITING', 'CALLED'] } } },
        },
      },
      queueSettings: {
        select: { isPaused: true },
        take: 1,
        orderBy: { updatedAt: 'desc' },
      },
    } as const
    const LISTING_ORDER_BY = [
      { isSponsored: 'desc' },
      { createdAt: 'desc' },
    ] as const
    const fetchListingPage = (segmentWhere: Record<string, unknown>, take: number, skip: number) =>
      db.agency.findMany({
        where: segmentWhere,
        include: LISTING_INCLUDE,
        orderBy: LISTING_ORDER_BY,
        take,
        skip,
      })

    const priorityPlanIds = (
      await db.subscriptionPlan.findMany({
        where: { priorityListing: true, isActive: true },
        select: { id: true },
      })
    ).map((p) => p.id)

    let agencies
    let total
    if (priorityPlanIds.length > 0) {
      const priorityWhere = { AND: [where, { subscriptionPlanId: { in: priorityPlanIds } }] }
      // NOT (id IN priority) also matches agencies with NO plan (NULL) — the
      // rest segment must keep them, or plan-less agencies would vanish.
      const restWhere = { AND: [where, { NOT: { subscriptionPlanId: { in: priorityPlanIds } } }] }
      const [priorityRows, priorityTotal, totalCount] = await Promise.all([
        fetchListingPage(priorityWhere, limit, offset),
        db.agency.count({ where: priorityWhere }),
        db.agency.count({ where }),
      ])
      total = totalCount
      agencies =
        priorityRows.length >= limit
          ? priorityRows
          : [
              ...priorityRows,
              ...(await fetchListingPage(
                restWhere,
                limit - priorityRows.length,
                Math.max(0, offset - priorityTotal),
              )),
            ]
    } else {
      const [rows, totalCount] = await Promise.all([
        fetchListingPage(where, limit, offset),
        db.agency.count({ where }),
      ])
      agencies = rows
      total = totalCount
    }

    const agencyIds = agencies.map(a => a.id)
    const ratingResults = agencyIds.length > 0
      ? await db.$queryRaw<Array<{ agencyId: string; avgRating: number | null; reviewCount: number }>>`
          SELECT "agencyId",
                 (ROUND(AVG("rating") * 10) / 10.0)::float8 as "avgRating",
                 CAST(COUNT(*) AS INTEGER) as "reviewCount"
          FROM "Review"
          WHERE "agencyId" IN (${Prisma.join(agencyIds)})
          GROUP BY "agencyId"
        `
      : []

    const ratingMap = new Map(ratingResults.map(r => [r.agencyId, { avgRating: r.avgRating ?? 0, reviewCount: Number(r.reviewCount) }]))

    // 0.6.128 — server-side card ETA (ghost-filtered load per agency).
    const loadByAgency = await getReservationLoadByAgency(agencyIds)

    // Agencies Management — resolve specialty ids → localized names in one
    // shot (the specialty table is small) instead of per-agency queries.
    const specialtyMap = await getActiveSpecialtyMap()

    const formattedAgencies = agencies.map((agency) => {
      const ratingInfo = ratingMap.get(agency.id) || { avgRating: 0, reviewCount: 0 }
      const enriched = attachSpecialties(agency, specialtyMap)
      const load = loadByAgency.get(agency.id) ?? { waiting: 0, avgMinutes: null }
      return {
        id: agency.id,
        name: agency.name,
        nameFr: agency.nameFr,
        nameAr: agency.nameAr,
        customCode: agency.customCode,
        category: agency.category,
        specialtyIds: enriched.specialtyIds,
        specialties: enriched.specialties,
        address: agency.address,
        city: agency.city,
        phone: agency.phone,
        email: agency.email,
        logoUrl: agency.logoUrl,
        isSponsored: agency.isSponsored,
        isQueueOpen: agency.isQueueOpen,
        serviceCount: agency._count.services,
        waitingCount: agency._count.reservations,
        workingHoursStart: agency.workingHoursStart,
        workingHoursEnd: agency.workingHoursEnd,
        // 0.6.128 — working-days CSV + canonical ETA range for the card
        // redesign (open/closed status + "time to serve all reservations").
        workingDays: agency.workingDays,
        estimatedWaitRange: etaRangeFromLoad(load, agency.averageServiceTime),
        // Task 51 — canonical location fields (customer map/list rendering,
        // spec §2/§36). locationVerified lets the UI badge verified agencies.
        latitude: agency.latitude,
        longitude: agency.longitude,
        postalCode: agency.postalCode,
        locationVerified: agency.locationVerified,
        isPaused: agency.queueSettings.length > 0 ? agency.queueSettings[0].isPaused : false,
        avgServiceTime: agency.averageServiceTime,
        averageRating: ratingInfo.avgRating,
        reviewCount: ratingInfo.reviewCount,
        subscriptionStatus: agency.subscriptionStatus,
        createdAt: agency.createdAt,
      }
    })

    if (clientIp) recordSuccessfulRequest(clientIp)

    return c.json({
      success: true,
      agencies: formattedAgencies,
      total,
      limit,
      offset,
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    console.error('[AGENCIES] Error fetching agencies:', error)
    return c.json(
      { success: false, error: 'Internal server error' },
      500
    )
  }
})

// GET /agencies/check-code?code=XXX — Live agency-code availability for the
// create-agency wizard (same UX as /auth/check-username). Public + rate
// limited; only answers { available } — never echoes agency data.
const CODE_CHECK_RATE_LIMIT = {
  windowMs: 60 * 1000,
  maxRequests: 30,
  prefix: 'agency-code-check',
}

app.get('/check-code', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, CODE_CHECK_RATE_LIMIT)

    const raw = (c.req.query('code') || '').trim().toUpperCase()

    // Short/missing codes: report available so early typing isn't blocked
    // (mirrors check-username's minimum-length behavior).
    if (!raw || raw.length < 2) {
      if (clientIp) recordSuccessfulRequest(clientIp)
      return c.json({ available: true })
    }

    // Impossible codes (too long / invalid characters) are never available —
    // the wizard's own validation would reject them at submit anyway.
    if (raw.length > 10 || !/^[A-Z0-9_-]+$/.test(raw)) {
      if (clientIp) recordSuccessfulRequest(clientIp)
      return c.json({ available: false })
    }

    // Exact match first (hits the unique index), then a case-insensitive
    // safety net: SQLite has no case-insensitive unique constraint and older
    // rows may hold mixed-case codes. Prisma's `contains` maps to LIKE on
    // SQLite, which is ASCII case-insensitive.
    const exact = await db.agency.findUnique({
      where: { customCode: raw },
      select: { id: true },
    })
    if (!exact) {
      const ciMatches = await db.agency.findMany({
        where: { customCode: { contains: raw } },
        select: { customCode: true },
        take: 50,
      })
      if (ciMatches.some((row) => (row.customCode || '').toUpperCase() === raw)) {
        if (clientIp) recordSuccessfulRequest(clientIp)
        return c.json({ available: false })
      }
    }

    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ available: !exact })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    // On error, report available to not block the wizard — better UX than a
    // false "taken" (the create endpoint still enforces uniqueness).
    console.error('[AGENCIES] check-code error:', error)
    return c.json({ available: true })
  }
})

// GET /agencies/code/:code — Lookup agency by code
app.get('/code/:code', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, PUBLIC_RATE_LIMIT)

    const code = c.req.param('code')

    // 0.6.164 Fraud Guard — Fixed QR & Public Link Binding: a retired code
    // answers 410 GONE (clear "permanently closed" signal for the printed
    // door poster / stale bookmark) instead of a plain 404.
    const retiredAgencyCodeHit = await isPublicCodeRetired(code)
    if (retiredAgencyCodeHit.retired) {
      return c.json({
        success: false,
        error: 'This agency code is no longer active — the agency it belonged to has been closed.',
        code: 'RETIRED_AGENCY_CODE',
      }, 410)
    }

    const agency = await db.agency.findUnique({
      where: { customCode: code },
      include: {
        services: {
          where: { isActive: true },
          select: {
            id: true,
            name: true,
            nameFr: true,
            nameAr: true,
            prefix: true,
            // 0.6.128 — home detail service rows show price + duration too.
            price: true,
            durationMinutes: true,
            _count: {
              select: {
                reservations: {
                  where: { status: { in: ['WAITING', 'CALLED'] } },
                },
              },
            },
          },
        },
        queueSettings: {
          select: {
            id: true,
            currentServingNumber: true,
            lastIssuedNumber: true,
            isPaused: true,
            openedAt: true,
          },
          take: 1,
          orderBy: { updatedAt: 'desc' },
        },
      },
    })

    if (!agency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    if (!agency.isActive) {
      return c.json({ success: false, error: 'Agency is not active' }, 404)
    }

    const servicesWithCount = agency.services.map((service) => ({
      ...service,
      waitingCount: service._count.reservations,
    }))

    if (clientIp) recordSuccessfulRequest(clientIp)

    return c.json({
      success: true,
      agency: {
        id: agency.id,
        name: agency.name,
        nameFr: agency.nameFr,
        nameAr: agency.nameAr,
        customCode: agency.customCode,
        category: agency.category,
        address: agency.address,
        // 0.6.98 — localized address columns (agent-filled; UI falls back).
        addressAr: agency.addressAr,
        addressFr: agency.addressFr,
        city: agency.city,
        phone: agency.phone,
        email: agency.email,
        logoUrl: agency.logoUrl,
        coverUrl: agency.coverUrl,
        description: agency.description,
        isQueueOpen: agency.isQueueOpen,
        isPaused: agency.queueSettings.length > 0 ? agency.queueSettings[0].isPaused : false,
        isSponsored: agency.isSponsored ?? false,
        currentServingNumber: agency.queueSettings.length > 0 ? agency.queueSettings[0].currentServingNumber : 0,
        lastIssuedNumber: agency.queueSettings.length > 0 ? agency.queueSettings[0].lastIssuedNumber : 0,
        workingHoursStart: agency.workingHoursStart,
        workingHoursEnd: agency.workingHoursEnd,
        avgServiceTime: agency.averageServiceTime,
        subscriptionStatus: agency.subscriptionStatus,
        services: servicesWithCount,
      },
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    return c.json({ success: false, error: 'Internal server error' }, 500)
  }
})

// ─── Task 83 — BRANCH-CENTRIC PUBLIC ENDPOINTS ───────────────────────────────
// Registered BEFORE GET /:id so "branches" is never swallowed by the id route.

// GET /agencies/branches — branch-level customer search. Every active branch
// is an INDEPENDENT search entity (user requirement: "when customer is
// searching for an agency, each branch is independent and each branch can
// have a special name"). Matching fields: branch name(s), specialName,
// subCode, agency name(s) and the agency customCode.
app.get('/branches', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, AGENCY_SEARCH_RATE_LIMIT)

    const search = c.req.query('search') || ''
    const category = c.req.query('category') || ''
    const specialty = c.req.query('specialty') || ''
    const rawLimit = parseInt(c.req.query('limit') || '20', 10)
    const rawOffset = parseInt(c.req.query('offset') || '0', 10)
    const limit = Math.min(Math.max(rawLimit, 1), 50)
    const offset = Math.max(rawOffset, 0)

    const branchWhere: Record<string, unknown> = {
      isActive: true,
      agency: {
        isActive: true,
        ...(category ? { category } : {}),
        ...(specialty ? { specialtyIds: { contains: `"${specialty}"` } } : {}),
      },
    }

    if (search) {
      branchWhere.OR = [
        { name: containsQuery(search) },
        { nameFr: containsQuery(search) },
        { nameAr: containsQuery(search) },
        { specialName: containsQuery(search) },
        { subCode: containsQuery(search) },
        { agency: { is: { name: containsQuery(search) } } },
        { agency: { is: { nameFr: containsQuery(search) } } },
        { agency: { is: { nameAr: containsQuery(search) } } },
        { agency: { is: { customCode: containsQuery(search) } } },
      ]
    }

    const [branches, total] = await Promise.all([
      db.branch.findMany({
        where: branchWhere,
        include: {
          agency: {
            select: {
              id: true,
              name: true,
              nameFr: true,
              nameAr: true,
              customCode: true,
              category: true,
              specialtyIds: true,
              logoUrl: true,
              coverUrl: true,
              isSponsored: true,
              isQueueOpen: true,
              phone: true,
              workingHoursStart: true,
              workingHoursEnd: true,
              workingDays: true,
              subscriptionStatus: true,
              // 0.6.128 — queue-live fields for the redesigned branch card.
              averageServiceTime: true,
              queueSettings: {
                select: { isPaused: true },
                take: 1,
                orderBy: { updatedAt: 'desc' },
              },
              _count: {
                select: {
                  reservations: { where: { status: { in: ['WAITING', 'CALLED'] } } },
                },
              },
            },
          },
          _count: { select: { counters: { where: { isActive: true } } } },
        },
        orderBy: [
          { agency: { isSponsored: 'desc' } },
          { isMain: 'desc' },
          { createdAt: 'asc' },
        ],
        take: limit,
        skip: offset,
      }),
      db.branch.count({ where: branchWhere }),
    ])

    // Branch-scoped ratings (Review.branchId — Task 83): one grouped raw
    // query for the whole page, same pattern as the agency listing.
    const branchIds = branches.map(b => b.id)
    const ratingResults = branchIds.length > 0
      ? await db.$queryRaw<Array<{ branchId: string; avgRating: number | null; reviewCount: number }>>`
          SELECT "branchId",
                 (ROUND(AVG("rating") * 10) / 10.0)::float8 as "avgRating",
                 CAST(COUNT(*) AS INTEGER) as "reviewCount"
          FROM "Review"
          WHERE "branchId" IN (${Prisma.join(branchIds)})
          GROUP BY "branchId"
        `
      : []
    const ratingMap = new Map(ratingResults.map(r => [r.branchId, { avgRating: r.avgRating ?? 0, reviewCount: Number(r.reviewCount) }]))

    const specialtyMap = await getActiveSpecialtyMap()

    // 0.6.128 — branch card queue-live fields (parent agency = the queue).
    const branchAgencyIds = [...new Set(branches.map(b => b.agency.id))]
    const loadByBranchAgency = await getReservationLoadByAgency(branchAgencyIds)

    const formattedBranches = branches.map((branch) => {
      const ratingInfo = ratingMap.get(branch.id) || { avgRating: 0, reviewCount: 0 }
      const load = loadByBranchAgency.get(branch.agency.id) ?? { waiting: 0, avgMinutes: null }
      return {
        id: branch.id,
        name: branch.name,
        nameFr: branch.nameFr,
        nameAr: branch.nameAr,
        specialName: branch.specialName,
        subCode: branch.subCode,
        isMain: branch.isMain,
        address: branch.address,
        city: branch.city,
        wilaya: branch.wilaya,
        postalCode: branch.postalCode,
        latitude: branch.latitude,
        longitude: branch.longitude,
        locationVerified: branch.locationVerified,
        phone: branch.phone,
        counterCount: branch._count.counters,
        branchAverageRating: ratingInfo.avgRating,
        branchReviewCount: ratingInfo.reviewCount,
        agency: {
          ...attachSpecialties(branch.agency, specialtyMap),
          // 0.6.128 — queue-live fields for the branch card (status dot,
          // waiting chip, ETA chip). Ghost-filtered count → honest numbers.
          isPaused: branch.agency.queueSettings.length > 0 ? branch.agency.queueSettings[0].isPaused : false,
          waitingCount: load.waiting,
          averageServiceTime: branch.agency.averageServiceTime,
          estimatedWaitRange: etaRangeFromLoad(load, branch.agency.averageServiceTime),
        },
      }
    })

    if (clientIp) recordSuccessfulRequest(clientIp)

    return c.json({
      success: true,
      branches: formattedBranches,
      total,
      limit,
      offset,
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    console.error('[AGENCIES] Error fetching branches:', error)
    return c.json({ success: false, error: 'Internal server error' }, 500)
  }
})

// GET /agencies/branches/by-code/:subCode — public QR deep-link resolver.
// The branch QR encodes <app>/?branch=<subCode>; the web bootstrap calls
// this to resolve the human-readable sub-code ("ABC-B2") into a branch id
// before opening the branch profile. Registered BEFORE /:branchId.
app.get('/branches/by-code/:subCode', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, AGENCY_LISTING_RATE_LIMIT)

    const rawCode = c.req.param('subCode').trim()
    if (!rawCode) {
      return c.json({ success: false, error: 'Branch not found' }, 404)
    }

    // 0.6.164 Fraud Guard — retired branch sub-codes answer 410 GONE (see the
    // /code/:code resolver) so dead printed signage never 404s silently.
    const retiredBranchCodeHit = await isPublicCodeRetired(rawCode)
    if (retiredBranchCodeHit.retired) {
      return c.json({
        success: false,
        error: 'This branch code is no longer active — the branch it belonged to has been closed.',
        code: 'RETIRED_AGENCY_CODE',
      }, 410)
    }

    // Sub-codes derive from the agency customCode (user-chosen codes may be
    // mixed case) — try the exact code first, then the upper-cased form.
    let branch = await db.branch.findUnique({
      where: { subCode: rawCode },
      select: {
        id: true,
        subCode: true,
        isActive: true,
        agency: { select: { isActive: true } },
      },
    })
    if (!branch && rawCode.toUpperCase() !== rawCode) {
      branch = await db.branch.findUnique({
        where: { subCode: rawCode.toUpperCase() },
        select: {
          id: true,
          subCode: true,
          isActive: true,
          agency: { select: { isActive: true } },
        },
      })
    }

    if (!branch || !branch.isActive || !branch.agency.isActive) {
      return c.json({ success: false, error: 'Branch not found' }, 404)
    }

    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, branch: { id: branch.id, subCode: branch.subCode } })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    console.error('[AGENCIES] Error resolving branch sub-code:', error)
    return c.json({ success: false, error: 'Internal server error' }, 500)
  }
})

// GET /agencies/branches/:branchId — PUBLIC branch profile (customer side).
// Returns the branch card data + its parent agency's public profile data +
// active services — everything the customer branch-profile page needs in one
// round-trip (reviews come from GET /api/reviews?agencyId&branchId).
app.get('/branches/:branchId', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, AGENCY_LISTING_RATE_LIMIT)

    const branchId = c.req.param('branchId')
    const branch = await db.branch.findUnique({
      where: { id: branchId },
      include: {
        agency: {
          include: {
            services: {
              where: { isActive: true },
              select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true },
            },
            queueSettings: {
              select: { isPaused: true, currentServingNumber: true, lastIssuedNumber: true },
              take: 1,
              orderBy: { updatedAt: 'desc' },
            },
            _count: {
              select: { services: { where: { isActive: true } } },
            },
          },
        },
        _count: { select: { counters: { where: { isActive: true } } } },
      },
    })

    if (!branch || !branch.agency.isActive || !branch.isActive) {
      return c.json({ success: false, error: 'Branch not found' }, 404)
    }

    const ratingStats = await db.review.aggregate({
      where: { branchId },
      _avg: { rating: true },
      _count: { rating: true },
    })

    const a = branch.agency
    if (clientIp) recordSuccessfulRequest(clientIp)

    return c.json({
      success: true,
      branch: {
        id: branch.id,
        name: branch.name,
        nameFr: branch.nameFr,
        nameAr: branch.nameAr,
        specialName: branch.specialName,
        subCode: branch.subCode,
        isMain: branch.isMain,
        address: branch.address,
        city: branch.city,
        wilaya: branch.wilaya,
        postalCode: branch.postalCode,
        latitude: branch.latitude,
        longitude: branch.longitude,
        locationVerified: branch.locationVerified,
        locationSource: branch.locationSource,
        locationUpdatedAt: branch.locationUpdatedAt,
        phone: branch.phone,
        counterCount: branch._count.counters,
      },
      agency: {
        id: a.id,
        name: a.name,
        nameFr: a.nameFr,
        nameAr: a.nameAr,
        customCode: a.customCode,
        category: a.category,
        address: a.address,
        city: a.city,
        wilaya: a.wilaya,
        postalCode: a.postalCode,
        latitude: a.latitude,
        longitude: a.longitude,
        phone: a.phone,
        email: a.email,
        website: a.website,
        logoUrl: a.logoUrl,
        coverUrl: a.coverUrl,
        description: a.description,
        descriptionFr: a.descriptionFr,
        descriptionAr: a.descriptionAr,
        isQueueOpen: a.isQueueOpen,
        isPaused: a.queueSettings.length > 0 ? a.queueSettings[0].isPaused : false,
        isSponsored: a.isSponsored,
        workingHoursStart: a.workingHoursStart,
        workingHoursEnd: a.workingHoursEnd,
        workingDays: a.workingDays,
        serviceCount: a._count.services,
        services: a.services,
      },
      rating: {
        averageRating: ratingStats._avg.rating ? Math.round(ratingStats._avg.rating * 10) / 10 : 0,
        reviewCount: ratingStats._count.rating,
      },
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    console.error('[AGENCIES] Error fetching branch profile:', error)
    return c.json({ success: false, error: 'Internal server error' }, 500)
  }
})

// GET /agencies/:id — Get agency by ID
app.get('/:id', async (c) => {
  try {
    const id = c.req.param('id')

    const agency = await db.agency.findUnique({
      where: { id },
      include: {
        services: {
          where: { isActive: true },
          select: {
            id: true,
            name: true,
            nameFr: true,
            nameAr: true,
            prefix: true,
            // 0.6.128 — the reservation page's service list shows the owner-set
            // price + duration alongside the live waiting count.
            price: true,
            durationMinutes: true,
            _count: {
              select: {
                reservations: {
                  where: { status: { in: ['WAITING', 'CALLED'] } },
                },
              },
            },
          },
        },
        queueSettings: {
          select: {
            id: true,
            currentServingNumber: true,
            lastIssuedNumber: true,
            isPaused: true,
            openedAt: true,
          },
          take: 1,
          orderBy: { updatedAt: 'desc' },
        },
        owner: {
          select: {
            id: true,
            fullName: true,
            // 0.6.98 — localized display name for the UI.
            fullNameAr: true,
            fullNameFr: true,
            username: true,
          },
        },
        _count: {
          select: {
            reservations: {
              where: { status: { in: ['WAITING', 'CALLED'] } },
            },
          },
        },
      },
    })

    if (!agency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    // Billing/legal identity fields (legalNif/legalNis/legalRib/legalRc/
    // legalServicePhone/legalName/legalAddress) are NOT public — they are
    // only exposed to the authenticated agency via GET /api/agency/profile
    // and appear on invoice documents. Strip them from this public shape.
    const {
      legalNif: _l1, legalNis: _l2, legalRib: _l3, legalRc: _l4,
      legalServicePhone: _l5, legalName: _l6, legalAddress: _l7,
      ...publicAgency
    } = agency as typeof agency & Record<string, unknown>

    return c.json({
      success: true,
      agency: {
        ...publicAgency,
        activeQueueCount: agency._count.reservations,
        // 0.6.128 — services flattened for the reservation dialog: waitingCount
        // hoisted out of _count, price/durationMinutes passed through.
        services: agency.services.map((svc) => ({
          id: svc.id,
          name: svc.name,
          nameFr: svc.nameFr,
          nameAr: svc.nameAr,
          prefix: svc.prefix,
          price: svc.price,
          durationMinutes: svc.durationMinutes,
          waitingCount: svc._count.reservations,
        })),
      },
    })
  } catch (_error: unknown) {
    return c.json({ success: false, error: 'Internal server error' }, 500)
  }
})

// POST /agencies — Create agency (SUPER_ADMIN or AGENCY_OWNER only)
app.post('/', async (c) => {
  try {
    const user = await requireRole(c, 'SUPER_ADMIN', 'AGENCY_OWNER')

    const body = await c.req.json()
    // Task 5-a (0.6.120) — self-service agency creation requires the owner's
    // legal consent (Law 18-07): the create-agency wizard shows the
    // two-checkbox LegalConsentBlock (owner agreement + privacy policy) on
    // its final preview step. The SUPER_ADMIN console route (admin.ts) keeps
    // the base schema — no user account is created there, so no consent is
    // captured on that path.
    const ownerCreateAgencySchema = adminCreateAgencySchema.extend({
      agreeTerms: z.boolean().refine((v) => v === true, {
        message: 'You must agree to the Agency Owner Agreement and the Privacy Policy',
      }),
    })
    const validation = validateBody(ownerCreateAgencySchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { name, nameAr, nameFr, customCode, category, address, phone, ownerId, description, workingHoursStart, workingHoursEnd, workingDays, services } = validation.data

    // ── 0.6.164 FRAUD GUARD (agency creation endpoint) ────────────────────
    // Device fingerprint + IP capture and dedicated per-IP/per-device rate
    // limits (fraud.device_fingerprint), then the Persistent Phone Hash
    // Registry check (fraud.phone_registry): a phone number that already
    // consumed the free-plan benefit on a (possibly deleted) account can
    // never open a second free agency.
    const fraudSettings = await getFraudGuardSettings()
    const fraudSignals = extractClientFraudSignals(c)
    if (fraudSettings.device_fingerprint) {
      const rl = enforceAgencyCreationRateLimit(fraudSignals)
      if (rl.blocked) {
        console.warn('[agencies] fraud-guard creation rate-limited:', rl.scope, fraudSignals.ip)
        return c.json({
          success: false,
          error: 'Too many agency creation attempts from this device or network. Please try again later.',
          code: 'AGENCY_CREATE_RATE_LIMITED',
        }, 429)
      }
    }
    if (fraudSettings.phone_registry) {
      // SessionUser carries no phone — read it from the owner row. The
      // self-service path runs as the owner themselves (resolvedOwnerId is
      // assigned below = user.id for non-admin callers).
      const ownerRowForCheck = await db.user.findUnique({
        where: { id: user.id },
        select: { phoneNumber: true },
      }).catch(() => null)
      const ownerPhoneForCheck = ownerRowForCheck?.phoneNumber || phone || null
      const registryHit = await checkPhoneHashRegistry(ownerPhoneForCheck)
      if (registryHit.blocked) {
        return c.json({
          success: false,
          error: 'This phone number has already used its free plan benefit. Subscribe to a paid plan or contact support to continue.',
          code: 'FREE_TRIAL_CONSUMED',
        }, 403)
      }
    }

    // Task 51 — Agency Location & Maps: optional canonical location picked on
    // the create-agency map (spec §27/§28). PAIR rule enforced here (lat/lng
    // together, or absent); a valid pair stamps locationUpdatedAt=now. Range
    // checks already ran in adminCreateAgencySchema.
    const locationPatch = buildAgencyLocationPatch(validation.data as Record<string, unknown>)
    if (locationPatch.error) {
      return c.json({ success: false, error: locationPatch.error }, 400)
    }

    // Task 5 — Algeria address selectors (create-agency wizard address step).
    // wilaya is normalized to the canonical two-digit code and only stored
    // when it matches the official 01-58 set; city (commune Latin name) is
    // trimmed. When either is absent the Agency row keeps its DB defaults
    // (wilaya='28', city="M'Sila"). The UI may send wilaya alone (Task 2-c)
    // so a geocode-matched wilaya without a commune is no longer dropped.
    // Task 2-c — the schema itself canonicalizes wilaya (trims, Arabic-Indic
    // digits, padStart), so validation.data.wilaya is already canonical;
    // reading it here (instead of raw body.wilaya) is belt-and-braces and
    // keeps number/string inputs consistent.
    const bodyWilaya = typeof validation.data.wilaya === 'string' ? validation.data.wilaya : ''
    const agencyWilaya = wilayaCodeRegex.test(bodyWilaya) ? bodyWilaya : undefined
    const agencyCity = typeof validation.data.city === 'string' && validation.data.city.trim()
      ? validation.data.city
      : undefined

    const resolvedOwnerId = user.role === 'SUPER_ADMIN' ? (ownerId || user.id) : user.id

    // Agencies Management — category must exist in the dictionary (built-in
    // or custom), and any specialty ids must belong to that category.
    // 0.6.61 — NEW category from the create-agency wizard: the row is created
    // NOW (so Agency.category references a real slug and the dashboard works
    // immediately) and the agent enriches it — trilingual name + emoji icon —
    // in its next 5-minute window, merging it into every picker/filter.
    const newCategoryName = String((validation.data as { newCategoryName?: string }).newCategoryName || '').trim()
    let effectiveCategory = category || 'CLINIC'
    if (newCategoryName) {
      try {
        const row = await createPendingCategory(
          newCategoryName,
          sanitizeLang((validation.data as { contentLanguage?: string }).contentLanguage),
          resolvedOwnerId,
        )
        effectiveCategory = row.slug
      } catch (catErr) {
        console.warn('[agencies] new-category create failed:', (catErr as Error)?.message || catErr)
        return c.json({ success: false, error: 'Could not create the new agency category' }, 500)
      }
    }
    const categoryError = await categorySlugError(effectiveCategory)
    if (categoryError) {
      return c.json({ success: false, error: categoryError }, 400)
    }
    let specialtyIdsJson: string | undefined
    if (validation.data.specialtyIds?.length) {
      const cat = await db.agencyCategory.findUnique({
        where: { slug: effectiveCategory },
        select: { id: true },
      })
      const specError = await specialtyIdsError(cat!.id, validation.data.specialtyIds)
      if (specError) {
        return c.json({ success: false, error: specError }, 400)
      }
      specialtyIdsJson = serializeSpecialtyIds(validation.data.specialtyIds)
    }

    if (customCode) {
      const existingCode = await db.agency.findUnique({
        where: { customCode },
      })
      if (existingCode) {
        return c.json({ success: false, error: 'Agency code already taken' }, 409)
      }
    }

    // Round 16: the AUTO-DERIVED code (first 3 letters of the name) has no
    // client-side uniqueness — two agencies named "Probe…"/"Al Noor…" both
    // derived the same code and the create 500'd on the unique constraint.
    // Probe for a free code when the client did not choose one explicitly.
    let finalCustomCode = customCode || name.slice(0, 3).toUpperCase()
    if (!customCode) {
      const base = finalCustomCode
      for (let attempt = 2; attempt <= 60; attempt++) {
        const taken = await db.agency.findUnique({ where: { customCode: finalCustomCode }, select: { id: true } })
        if (!taken) break
        finalCustomCode = attempt <= 50
          ? `${base}${attempt}`
          : `${base}${Date.now().toString(36).toUpperCase().slice(-4)}`
      }
    }

    // 0.6.164 Fraud Guard — Fixed QR & Public Link Binding: a retired code
    // (from a deleted agency) can never be re-issued, so the original
    // account's printed door-poster QR and saved booking links are never
    // hijacked by a successor account. The derived branch sub-code
    // ("<CODE>-M1") is covered transitively by the same tombstone.
    const retiredCodeHit = await isPublicCodeRetired(finalCustomCode)
    if (retiredCodeHit.retired) {
      return c.json({
        success: false,
        error: 'This agency code belonged to a previously deleted agency and is permanently retired. Please choose a different code.',
        code: 'AGENCY_CODE_RETIRED',
      }, 409)
    }

    // Ghost-session guard (defense in depth): the auth layer now rejects
    // tokens whose user row no longer exists, but if a ghost token ever
    // reaches this route (or a SUPER_ADMIN passes a non-existent ownerId),
    // surface a clear actionable 401 instead of a raw Prisma P2003 500 —
    // ownerId → User is the ONLY parent FK on Agency.create, so a missing
    // owner IS the only possible FK failure here.
    const ownerExists = await db.user.findUnique({
      where: { id: resolvedOwnerId },
      select: { id: true },
    })
    if (!ownerExists) {
      console.warn(`[agencies] create rejected — owner user=${resolvedOwnerId} does not exist (ghost session)`)
      return c.json({
        success: false,
        error: 'Your session refers to an account that no longer exists. Please log in again.',
        code: 'SESSION_USER_MISSING',
      }, 401)
    }

    // 0.6.54 — the agency phone must be a DEDICATED number (used by no user
    // outside this agency's own circle). For a NEW agency the only allowed
    // holder is its owner-to-be; every other user holding that number is a
    // conflict.
    if (phone) {
      const holder = await db.user.findFirst({
        where: { phoneNumber: phone, id: { not: resolvedOwnerId } },
        select: { id: true, fullName: true, username: true },
      })
      if (holder) {
        return c.json({
          success: false,
          error: 'This phone number is used by another account — the agency phone must be a dedicated number or one of the owner/staff numbers',
        }, 409)
      }
    }

    // Task 83 — typed extraction of the agency location for the auto-created
    // main branch (locationPatch.data is a Record<string, unknown>).
    const mainBranchLat = typeof locationPatch.data.latitude === 'number' ? locationPatch.data.latitude : null
    const mainBranchLng = typeof locationPatch.data.longitude === 'number' ? locationPatch.data.longitude : null
    const mainBranchPostal = typeof locationPatch.data.postalCode === 'string' ? locationPatch.data.postalCode : null
    const mainBranchSource = typeof locationPatch.data.locationSource === 'string' ? locationPatch.data.locationSource : null

    let agency
    try {
      agency = await db.agency.create({
        data: {
          name,
          nameAr,
          nameFr,
          customCode: finalCustomCode,
          category: effectiveCategory,
          ...(specialtyIdsJson !== undefined ? { specialtyIds: specialtyIdsJson } : {}),
          address,
          phone,
          email: body.email,
          description,
          ...(workingHoursStart ? { workingHoursStart } : {}),
          ...(workingHoursEnd ? { workingHoursEnd } : {}),
          // Round 15 — working days ride along with the working hours.
          ...(workingDays ? { workingDays } : {}),
          // Task 5 — Algeria address selectors (absent → DB defaults).
          ...(agencyWilaya ? { wilaya: agencyWilaya } : {}),
          ...(agencyCity ? { city: agencyCity } : {}),
          // Task 51 — canonical location (lat/lng pair + stamp + metadata;
          // absent → nullable DB columns stay null).
          ...locationPatch.data,
          ownerId: resolvedOwnerId,
          queueSettings: {
            create: {},
          },
          // Task 83 — EVERY fresh agency starts with an auto-created MAIN
          // branch seeded with the agency's own location ("all fresh agencies
          // start as this location as the main branch"). Created inline in the
          // same atomic create — this deliberately bypasses the subscription
          // gates on POST /agency/branches (exemption applies ONLY to this
          // fresh-account main branch) while the row itself still COUNTS
          // toward the plan's maxBranches limit (checkPlanLimit counts Branch
          // rows). The sub-code derives from the agency code: "<CODE>-M1".
          branches: {
            create: {
              name,
              isMain: true,
              subCode: `${finalCustomCode}-M1`,
              ...(address ? { address } : {}),
              ...(phone ? { phone } : {}),
              ...(agencyCity ? { city: agencyCity } : {}),
              ...(agencyWilaya ? { wilaya: agencyWilaya } : {}),
              ...(mainBranchLat != null && mainBranchLng != null
                ? {
                    latitude: mainBranchLat,
                    longitude: mainBranchLng,
                    ...(mainBranchPostal ? { postalCode: mainBranchPostal } : {}),
                    ...(mainBranchSource ? { locationSource: mainBranchSource } : {}),
                    locationUpdatedAt: new Date(),
                  }
                : {}),
            },
          },
          // Round 15 — services submitted with the agency are created ATOMICALLY
          // in the same create (no ordering races with the desktop proxy, no
          // extra client round-trips). Prefixes auto-assign A, B, C… skipping
          // letters the client already used.
          ...(services && services.length ? {
            services: {
              create: services.map((svc, index) => ({
                name: svc.name,
                ...(svc.nameAr ? { nameAr: svc.nameAr } : {}),
                ...(svc.nameFr ? { nameFr: svc.nameFr } : {}),
                ...(svc.description ? { description: svc.description } : {}),
                prefix: svc.prefix || String.fromCharCode(65 + (index % 26)),
              })),
            },
          } : {}),
        },
        include: { services: true, branches: true },
      })
    } catch (createErr) {
      // Round 16 safety net: an explicit-code race between two concurrent
      // creates must surface as the client-handled 409 ("Agency code already
      // taken" — the form navigates back to step 1), never a raw 500.
      if (createErr instanceof Prisma.PrismaClientKnownRequestError && createErr.code === 'P2002') {
        return c.json({ success: false, error: 'Agency code already taken' }, 409)
      }
      // P2003 (FK violation): ownerId → User is the only parent FK on this
      // create — a ghost session (account deleted / DB reset while the token
      // survived) must surface as an actionable 401, never "Internal server
      // error". The client (create-agency-form) reacts to 401 by clearing the
      // stale session and routing to login.
      if (createErr instanceof Prisma.PrismaClientKnownRequestError && createErr.code === 'P2003') {
        console.warn(`[agencies] create P2003 — owner user=${resolvedOwnerId} missing (ghost session)`)
        return c.json({
          success: false,
          error: 'Your session refers to an account that no longer exists. Please log in again.',
          code: 'SESSION_USER_MISSING',
        }, 401)
      }
      throw createErr
    }

    // Spec Part O: the nested queueSettings.create, the nested services
    // create AND the Task 83 auto-created main branch are INVISIBLE to the
    // auto-tracking extension (it fires once for the top-level Agency op) —
    // a desktop initialized from the feed would miss those rows entirely.
    // Compensate with explicit captures.
    try {
      const createdQs = await db.queueSettings.findFirst({ where: { agencyId: agency.id }, select: { id: true } })
      if (createdQs) {
        await recordSyncChangeNow({ agencyId: agency.id, model: 'QueueSettings', recordId: createdQs.id, operation: 'create' })
      }
      for (const svc of (agency as { services?: Array<{ id: string }> }).services || []) {
        await recordSyncChangeNow({ agencyId: agency.id, model: 'Service', recordId: svc.id, operation: 'create' })
      }
      // Task 83 — the auto-created main branch must reach offline desktops too.
      const createdMainBranch = await db.branch.findFirst({
        where: { agencyId: agency.id, isMain: true },
        select: { id: true },
      })
      if (createdMainBranch) {
        await recordSyncChangeNow({ agencyId: agency.id, model: 'Branch', recordId: createdMainBranch.id, operation: 'create' })
      }
    } catch (qsErr) {
      console.warn('[agencies] nested create capture failed:', (qsErr as Error)?.message)
    }

    // 0.6.170 — AUTO-ACTIVATE THE FREE DEFAULT PLAN. The schema default leaves
    // a fresh agency INACTIVE on the FREE tier, which the old UI read as
    // "subscription not active" and locked the auto main branch, counter
    // creation and queue management — even though the FREE plan's listed
    // benefits (1 branch, 1 counter, 100 monthly tickets) are meant to be
    // usable before any payment. Every fresh agency now starts genuinely
    // ACTIVE on the catalog FREE row (no expiry — free never lapses); the
    // plan's benefit limits stay the only ceiling. Best-effort: a broken
    // catalog must never fail the registration.
    try {
      const freePlan = await db.subscriptionPlan.findFirst({
        where: { name: 'FREE', isActive: true },
        select: { id: true, price: true },
      })
      if (freePlan && freePlan.price === 0) {
        await db.agency.update({
          where: { id: agency.id },
          data: {
            subscriptionStatus: 'ACTIVE',
            subscriptionTier: 'FREE',
            subscriptionPlanId: freePlan.id,
            subscriptionStartsAt: new Date(),
            subscriptionExpiresAt: null,
          },
        })
      }
    } catch (freeActivateErr) {
      console.warn('[agencies] free-plan auto-activation failed (non-fatal):', (freeActivateErr as Error)?.message)
    }

    void db.auditLog.create({
      data: {
        userId: user.id,
        action: 'AGENCY_CREATE',
        entityType: 'AGENCY',
        entityId: agency.id,
        details: JSON.stringify({ name, customCode: finalCustomCode, category, ownerId: resolvedOwnerId }),
      },
    }).catch(() => {})

    // 0.6.164 Fraud Guard — Persistent Phone Hash Registry: the owner's
    // VERIFIED phone (OTP-verified at signup) is hashed into the permanent
    // consumed-free-trials registry the moment its free agency is opened.
    try {
      const ownerRowForRegistry = await db.user.findUnique({
        where: { id: resolvedOwnerId },
        select: { phoneNumber: true },
      }).catch(() => null)
      await recordConsumedFreeTrial({
        phone: ownerRowForRegistry?.phoneNumber || phone || null,
        userId: resolvedOwnerId,
        agencyId: agency.id,
        agencyCode: finalCustomCode,
        role: 'AGENCY_OWNER',
        requestIp: fraudSignals.ip,
        deviceFingerprint: fraudSignals.fingerprintHash,
        androidId: fraudSignals.androidIdHash,
      })
    } catch (fraudErr) {
      console.warn('[agencies] fraud-guard registry write failed (non-fatal):', (fraudErr as Error)?.message)
    }

    // Task 5-a (0.6.120) — record the agency owner's consent rows (context
    // 'agency_create') for the exact document versions shown in the wizard
    // (best-effort, never blocks the creation).
    recordUserConsents(resolvedOwnerId, 'AGENCY_OWNER', {
      context: 'agency_create',
      requestIp: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    })

    // Performance Round — the public directory cache must not advertise the
    // new agency one TTL-window late.
    invalidateResponseCacheTag('agencies', 'stats')

    // Round 16 — the freshly-created agency must be usable IMMEDIATELY. The
    // caller's session token is a snapshot issued BEFORE this agency existed
    // (agencyId: '') — without a re-issue the desktop sync engine keeps
    // seeing "no agency", the workspace never initializes, and the local API
    // session stays agency-less. Return an upgraded token alongside the
    // agency so the client can adopt it in one round-trip.
    let sessionToken: string | undefined
    try {
      // Security-0.6.13 — the upgraded token keeps the minting client's
      // platform claim (an app session stays an app session: still barred
      // from the admin API; web sessions keep full admin access).
      // 0.6.145 — and keeps the CALLER'S session id: this is an in-place
      // upgrade of the same session (requireRole just verified it), so the
      // single-device gate must keep accepting it.
      sessionToken = await createSessionToken({ ...user, agencyId: agency.id }, undefined, resolveClientPlatform(c), readSessionIdFromContext(c))
    } catch (tokErr) {
      console.warn('[agencies] session token re-issue failed (non-fatal):', (tokErr as Error)?.message)
    }

    // 0.6.61 — AI Translation Agent: queue trilingual coverage for everything
    // the owner typed in ONE language (agency name/description, service
    // names). Dictionary hits apply instantly; misses wait for the next
    // 5-minute agent window. NEVER blocks or fails the create.
    // 0.6.98 — coverage extended to the ADDRESS and the OWNER's display name.
    let translationQueued = 0
    try {
      const ownerUser = await db.user.findUnique({
        where: { id: resolvedOwnerId },
        select: { id: true, fullName: true, fullNameAr: true, fullNameFr: true },
      })
      const summary = await enqueueAgencyContentTranslations({
        agencyId: agency.id,
        name,
        nameAr: (agency as { nameAr?: string | null }).nameAr,
        nameFr: (agency as { nameFr?: string | null }).nameFr,
        description: (agency as { description?: string | null }).description,
        address: (agency as { address?: string | null }).address,
        owner: ownerUser,
        contentLanguage: (validation.data as { contentLanguage?: string }).contentLanguage,
        services: ((agency as { services?: Array<{ id: string; name: string; nameAr?: string | null; nameFr?: string | null }> }).services || [])
          .map((s) => ({ id: s.id, name: s.name, nameAr: s.nameAr, nameFr: s.nameFr })),
      })
      translationQueued = summary.queued
      if (summary.queued || summary.applied) {
        console.log(`[agencies] translation agent: ${summary.queued} queued, ${summary.applied} applied from dictionary (agency ${agency.id})`)
      }
    } catch (trErr) {
      console.warn('[agencies] translation enqueue failed (non-fatal):', (trErr as Error)?.message || trErr)
    }

    return c.json({ success: true, agency, ...(sessionToken ? { token: sessionToken } : {}), translationQueued }, 201)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PUT /agencies/:id — Update agency
app.put('/:id', async (c) => {
  try {
    const id = c.req.param('id')

    await requireAgencyAccess(c, id)

    const body = await c.req.json()

    const existingAgency = await db.agency.findUnique({ where: { id } })
    if (!existingAgency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    if (body.customCode && body.customCode !== existingAgency.customCode) {
      const duplicateCode = await db.agency.findUnique({
        where: { customCode: body.customCode },
      })
      if (duplicateCode) {
        return c.json({ success: false, error: 'Agency code already taken' }, 409)
      }
    }

    const validation = validateBody(updateAgencyProfileSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const updateData: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(validation.data)) {
      if (value !== undefined) {
        updateData[key] = value
      }
    }
    // Drop relations that may ride along from client payloads.
    delete (updateData as Record<string, unknown>).services

    // Task 51 — canonical location fields: replace the raw location keys with
    // the pair-checked, timestamp-stamped patch (half-set lat/lng → 400).
    const locationPatch = buildAgencyLocationPatch(updateData)
    if (locationPatch.error) {
      return c.json({ success: false, error: locationPatch.error }, 400)
    }
    for (const k of ['latitude', 'longitude', 'postalCode', 'locationVerified', 'locationSource']) {
      delete (updateData as Record<string, unknown>)[k]
    }
    Object.assign(updateData, locationPatch.data)

    const agency = await db.agency.update({
      where: { id },
      data: updateData,
    })

    // Performance Round — profile/queue/location edits reflect on the public
    // directory immediately instead of after the 30s TTL.
    invalidateResponseCacheTag('agencies')

    // 0.6.98 — translation coverage on UPDATE: whenever the owner edits the
    // name/description/address, re-enqueue so any language column still
    // EMPTY gets filled by the agent ("agency name if some language field
    // left empty"). The apply step only writes EMPTY columns — manual
    // translations are never overrun. Fire-and-forget, never fails the PUT.
    try {
      const ownerUser = await db.user.findUnique({
        where: { id: agency.ownerId },
        select: { id: true, fullName: true, fullNameAr: true, fullNameFr: true },
      })
      const summary = await enqueueAgencyContentTranslations({
        agencyId: agency.id,
        name: agency.name,
        nameAr: agency.nameAr,
        nameFr: agency.nameFr,
        description: agency.description,
        descriptionAr: agency.descriptionAr,
        descriptionFr: agency.descriptionFr,
        address: agency.address,
        owner: ownerUser,
        contentLanguage: null, // unknown on update → name language detected
        services: [],
      })
      if (summary.queued || summary.applied) {
        console.log(`[agencies] translation agent (update): ${summary.queued} queued, ${summary.applied} applied (agency ${agency.id})`)
      }
    } catch (trErr) {
      console.warn('[agencies] translation re-enqueue failed (non-fatal):', (trErr as Error)?.message || trErr)
    }

    return c.json({ success: true, agency })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const agenciesRoutes = app
