/**
 * plan-benefits.ts — Subscription BENEFITS ENGINE (0.6.142 rebuild)
 *
 * One library that answers "what may this agency do RIGHT NOW?" from its
 * SubscriptionPlan catalog row. Every enforcement surface (routes) resolves
 * limits through this module — no route may read plan columns directly.
 *
 * Core rules (mirroring the checkPlanLimit convention in routes/agency.ts):
 *   - A missing plan row NEVER blocks operations: every check FAILS OPEN
 *     (ok:true) when the catalog is missing. A broken catalog must not stop
 *     a working agency.
 *   - Numeric limits use -1 = UNLIMITED and 0 = BLOCKED, like maxBranches.
 *   - `assertOperational` is the DORMANT gate: a non-operational agency
 *     (subscription not ACTIVE or expired) answers HTTP 402
 *     SUBSCRIPTION_DORMANT on operational endpoints. Login, profile/settings
 *     updates and subscription reads stay reachable (dormantLoginAllowed).
 *
 * Monthly-ticket counting uses a small in-memory TTL cache so the hot
 * queue-join paths don't run a COUNT on every join. The cache is TTL-only
 * (60s) — a stale entry can admit a few extra tickets past the cap for up
 * to one minute; correctness is intentionally traded for latency on the
 * hottest path.
 */

import { db, Prisma } from '@blasti/db'

// ─── Types ──────────────────────────────────────────────────────────────────

export type AnalyticsLevel = 'NONE' | 'BASIC' | 'ADVANCED' | 'FULL'

export interface AgencySubscriptionSnapshot {
  id: string
  name: string
  subscriptionPlanId: string | null
  subscriptionStatus: string
  subscriptionExpiresAt: Date | null
  subscriptionTier: string
}

/** The subset of SubscriptionPlan the engine evaluates. */
export interface AgencyPlan {
  id: string
  name: string
  displayName: string
  maxCountersPerBranch: number
  maxActiveQueuesPerBranch: number
  monthlyTicketsCap: number
  analyticsLevel: string
  analyticsEnabled: boolean
  onlineReservation: boolean
  walkInReservation: boolean
  maxKiosks: number
  maxPrinters: number
  priorityListing: boolean
  // 0.6.157 — AI poster service
  /** Prompt-based AI poster generations per month. -1 = unlimited. */
  aiPostersPerMonth: number
  /** Custom image uploads for poster backgrounds (paid-tier flag). */
  posterImageUploads: boolean
  // 0.7.17 — internal agency chat feature (agency accounts only).
  agencyChat: boolean
  // 0.6.164 — DORMANT OPERATIONS ALLOWANCE (plan-driven). When true, a
  // NON-ACTIVE subscription may still run the full queue workflow — bounded
  // by THIS plan's limits. Replaces the hardcoded plan-name==='FREE' check
  // so the admin can dial (or retire) the allowance per plan at any time.
  dormantOperations: boolean
}

export interface ResolvedAgencyPlan {
  agency: AgencySubscriptionSnapshot
  /** null = catalog row missing → every benefit check FAILS OPEN. */
  plan: AgencyPlan | null
}

export type PlanBenefitKind =
  | 'countersPerBranch'
  | 'activeQueuesPerBranch'
  | 'monthlyTickets'
  | 'onlineReservation'
  | 'walkInReservation'
  | 'kiosks'
  | 'printers'
  | 'analytics'
  | 'aiPosters'
  | 'posterImageUploads'
  | 'agencyChat'

export type PlanBenefitResult =
  | { ok: true; benefit: PlanBenefitKind }
  | {
      ok: false
      benefit: PlanBenefitKind
      code: 'PLAN_LIMIT'
      /** 402 — Payment Required semantics for every plan-limit denial. */
      status: 402
      limit: number
      current: number
      message: string
    }

export type OperationalResult =
  | { ok: true; /** 0.6.164 — true when admitted via the plan's dormantOperations allowance (status not ACTIVE, plan row opts in). */ freeTierTicketing?: boolean }
  | {
      ok: false
      code: 'SUBSCRIPTION_DORMANT'
      status: 402
      message: string
      /** true = status EXPIRED past its date (vs. never activated/cancelled). */
      expired: boolean
    }

export interface PlanBenefitOptions {
  /** Branch scope for the per-branch counters/queues checks. */
  branchId?: string
  /** How many NEW slots the caller wants to take (kiosks/printers). */
  proposed?: number
  /**
   * Service ids being bound/activated that are NOT yet counted in the
   * branch's active-queue set (binding/activation pre-checks).
   */
  proposedServiceIds?: string[]
  /**
   * Replace-all binding rewrite: this counter's CURRENT bindings are dropped
   * by the caller, so services bound ONLY to it leave the branch's set before
   * the proposed ids are added (PATCH /branches/:id/counters/:counterId).
   */
  replaceCounterId?: string
  /** Minimum analytics tier required ('BASIC' | 'ADVANCED' | 'FULL'). */
  required?: AnalyticsLevel
}

// ─── Plan resolution ────────────────────────────────────────────────────────

const PLAN_SELECT = {
  id: true,
  name: true,
  displayName: true,
  maxCountersPerBranch: true,
  maxActiveQueuesPerBranch: true,
  monthlyTicketsCap: true,
  analyticsLevel: true,
  analyticsEnabled: true,
  onlineReservation: true,
  walkInReservation: true,
  maxKiosks: true,
  maxPrinters: true,
  priorityListing: true,
  aiPostersPerMonth: true,
  posterImageUploads: true,
  dormantOperations: true,
  // 0.7.17 — internal agency chat feature flag
  agencyChat: true,
} satisfies Prisma.SubscriptionPlanSelect

/**
 * Load the agency + its effective SubscriptionPlan.
 *
 * Resolution order: the agency's linked plan row → the catalog plan named
 * 'FREE' (same fallback as routes/agency.ts checkPlanLimit) → null plan
 * (fail-open). Returns null only when the AGENCY row itself is missing.
 */
export async function resolveAgencyPlan(agencyId: string): Promise<ResolvedAgencyPlan | null> {
  if (!agencyId) return null

  const agency = await db.agency.findUnique({
    where: { id: agencyId },
    select: {
      id: true,
      name: true,
      subscriptionPlanId: true,
      subscriptionStatus: true,
      subscriptionExpiresAt: true,
      subscriptionTier: true,
    },
  })
  if (!agency) return null

  let plan: AgencyPlan | null = null
  // Fail-closed paid-plan downgrade: only resolve the linked paid plan while
  // the subscription is actively operational (ACTIVE/TRIAL and unexpired).
  // Once expired or inactive, drop straight to the FREE catalog plan so a
  // dormant paid plan can never grant paid caps even if dormantOperations=true.
  const operational = isSubscriptionOperational(agency)
  if (operational && agency.subscriptionPlanId) {
    plan = await db.subscriptionPlan.findUnique({
      where: { id: agency.subscriptionPlanId },
      select: PLAN_SELECT,
    })
  }
  if (!plan) {
    plan = await db.subscriptionPlan.findFirst({ where: { name: 'FREE' }, select: PLAN_SELECT })
  }
  // plan may still be null here — deliberate FAIL-OPEN (missing catalog must
  // never block operations); callers branch on `plan == null`.

  return { agency, plan }
}

// ─── Dormant / operational gate ─────────────────────────────────────────────

/**
 * Operational = the agency may run live queue operations.
 * - status 'ACTIVE' (plus legacy 'TRIAL', which routes/agency.ts
 *   hasActiveSubscription already treats as active) — anything else
 *   (INACTIVE, EXPIRED, PENDING, CANCELLED…) is dormant.
 * - subscriptionExpiresAt null = no expiry (ONE_TIME plans) — operational.
 * - subscriptionExpiresAt in the past = dormant even if the status column
 *   still reads ACTIVE (the lazy EXPIRED flip may not have run yet).
 */
export function isSubscriptionOperational(
  agency: Pick<AgencySubscriptionSnapshot, 'subscriptionStatus' | 'subscriptionExpiresAt'> | null | undefined,
): boolean {
  if (!agency) return false
  const active = agency.subscriptionStatus === 'ACTIVE' || agency.subscriptionStatus === 'TRIAL'
  if (!active) return false
  if (!agency.subscriptionExpiresAt) return true
  return agency.subscriptionExpiresAt.getTime() > Date.now()
}

/**
 * 0.6.164 — DORMANT OPERATIONS ALLOWANCE (plan-driven).
 *
 * Plan contract (user directive): the FREE plan is not a dead catalog row —
 * its listed benefits (monthlyTicketsCap tickets, maxCountersPerBranch
 * counters, maxActiveQueuesPerBranch queues, …) must be USABLE before any
 * payment. Whether a non-ACTIVE subscription may keep operating the queue is
 * now a PER-PLAN flag (SubscriptionPlan.dormantOperations) the admin dials
 * in the plans editor — the engine no longer hardcodes plan.name === 'FREE'.
 * Admin edits to the flag or to any limit take effect on the next request
 * (the catalog is read fresh on every check — nothing to redeploy).
 */
export function isDormantOperationsAllowed(
  plan: Pick<AgencyPlan, 'dormantOperations'> | null | undefined,
): boolean {
  return !!plan && plan.dormantOperations === true
}

/**
 * Dormant gate for operational endpoints. Non-throwing: routes do
 * `const op = assertOperational(agency, plan); if (!op.ok) return
 * planLimitResponse(op)`.
 *
 * 0.6.164 — the second argument is the agency's RESOLVED plan row
 * (resolveAgencyPlan). Passing it opts the call site into the plan's
 * dormantOperations allowance: a dormant agency on a plan that sets the
 * flag keeps running the queue workflow within that plan's benefit limits.
 * Call sites WITHOUT the plan keep the strict dormant semantics.
 */
export function assertOperational(
  agency: Pick<AgencySubscriptionSnapshot, 'subscriptionStatus' | 'subscriptionExpiresAt'> | null | undefined,
  plan?: Pick<AgencyPlan, 'dormantOperations'> | null,
): OperationalResult {
  if (isSubscriptionOperational(agency)) return { ok: true }
  if (isDormantOperationsAllowed(plan)) return { ok: true, freeTierTicketing: true }
  const expired = !!(agency?.subscriptionExpiresAt && agency.subscriptionExpiresAt.getTime() <= Date.now())
  return {
    ok: false,
    code: 'SUBSCRIPTION_DORMANT',
    status: 402,
    expired,
    message:
      'Your subscription is inactive, so queue operations are paused. Only agency settings and profile updates are available right now — renew your subscription to resume serving tickets.',
  }
}

// ─── 0.6.164 — plan-driven subscription gates for routes ───────────────────

export type QueueSubscriptionGate =
  | { ok: true; agency: AgencySubscriptionSnapshot; plan: AgencyPlan | null; dormantOps: boolean }
  | { ok: false; status: 402 | 403; code: 'SUBSCRIPTION_DORMANT'; message: string }

/**
 * THE queue-features gate. Replaces the old two-step pattern
 * (`hasActiveSubscription` 403 + strict `assertOperational` 402) with ONE
 * plan-driven decision:
 *
 *   · subscription ACTIVE/TRIAL (and unexpired)              → allowed, full plan;
 *   · subscription dormant + plan.dormantOperations === true → allowed, the plan's
 *     benefit limits (applied by the caller's checkPlanLimit/checkPlanBenefit)
 *     keep it inside the catalog contract — this is how a never-paid FREE
 *     agency actually gets its 100 tickets/month, 1 counter and 2 queues;
 *   · anything else                                          → 403/402 denial.
 *
 * The catalog row is re-read on every call, so an admin changing a plan's
 * dormantOperations flag or limits adapts the platform on the next request —
 * no redeploy, no restart.
 */
export async function requireQueueSubscription(agencyId: string): Promise<QueueSubscriptionGate> {
  const resolved = await resolveAgencyPlan(agencyId)
  if (!resolved) {
    return { ok: false, status: 403, code: 'SUBSCRIPTION_DORMANT', message: 'Agency not found' }
  }
  const { agency, plan } = resolved
  if (isSubscriptionOperational(agency)) {
    return { ok: true, agency, plan, dormantOps: false }
  }
  if (isDormantOperationsAllowed(plan)) {
    return { ok: true, agency, plan, dormantOps: true }
  }
  return {
    ok: false,
    status: 403,
    code: 'SUBSCRIPTION_DORMANT',
    message: 'An active subscription is required to use queue features',
  }
}

// ─── Benefits engine ────────────────────────────────────────────────────────

const ANALYTICS_RANK: Record<string, number> = { NONE: 0, BASIC: 1, ADVANCED: 2, FULL: 3 }

/** Legacy plan.analyticsEnabled===false downgrades the tier to NONE. */
function effectiveAnalyticsLevel(plan: AgencyPlan): AnalyticsLevel {
  if (!plan.analyticsEnabled) return 'NONE'
  const level = (plan.analyticsLevel || 'BASIC').toUpperCase() as AnalyticsLevel
  return ANALYTICS_RANK[level] !== undefined ? level : 'BASIC'
}

function limitMessage(plan: AgencyPlan, limit: number, unit: string): string {
  if (limit === 0) {
    return `Your ${plan.displayName} plan does not include ${unit}. Upgrade your subscription to unlock it.`
  }
  return `Your ${plan.displayName} plan allows up to ${limit} ${unit}. Upgrade your subscription to add more.`
}

// ── Monthly-ticket TTL cache ────────────────────────────────────────────────
// Key `${agencyId}:${YYYY-MM}` → { count, expiresAt }. TTL-only invalidation
// (per spec): a failed check does NOT invalidate — the next join within the
// TTL window sees the same count and fails again without a fresh COUNT.

const MONTHLY_TICKETS_TTL_MS = 60_000
const MONTHLY_TICKETS_CACHE_MAX = 10_000
const monthlyTicketsCache = new Map<string, { count: number; expiresAt: number }>()

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
}

function cachedMonthlyTickets(agencyId: string, key: string): number | null {
  const entry = monthlyTicketsCache.get(`${agencyId}:${key}`)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    monthlyTicketsCache.delete(`${agencyId}:${key}`)
    return null
  }
  return entry.count
}

async function countMonthlyTickets(agencyId: string): Promise<number> {
  const key = monthKey(new Date())
  const cached = cachedMonthlyTickets(agencyId, key)
  if (cached !== null) return cached

  const monthStart = new Date()
  monthStart.setUTCDate(1)
  monthStart.setUTCHours(0, 0, 0, 0)
  const monthEnd = new Date(monthStart)
  monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1)

  const count = await db.reservation.count({
    where: { agencyId, joinedAt: { gte: monthStart, lt: monthEnd } },
  })

  // Bound the cache: drop expired entries when it grows past the cap.
  if (monthlyTicketsCache.size >= MONTHLY_TICKETS_CACHE_MAX) {
    const now = Date.now()
    for (const [k, entry] of monthlyTicketsCache) {
      if (now > entry.expiresAt) monthlyTicketsCache.delete(k)
    }
  }
  monthlyTicketsCache.set(`${agencyId}:${key}`, { count, expiresAt: Date.now() + MONTHLY_TICKETS_TTL_MS })
  return count
}

/**
 * "Connected" device slot = an AgencyDevice row bound to the agency that the
 * manager has not disabled. Unpaired/deleted rows carry agencyId null (slot
 * freed); DISABLED frees the slot too; OFFLINE-but-paired keeps occupying it
 * (a rebooted kiosk must not open a second slot).
 */
function deviceSlotWhere(agencyId: string, type: 'KIOSK' | 'PRINTER') {
  return { agencyId, type, status: { not: 'DISABLED' } }
}

/**
 * Evaluate ONE plan benefit for the agency. ALWAYS fail-open (ok:true) when
 * the plan row is missing. Denials are `{ ok:false, code:'PLAN_LIMIT',
 * benefit, limit, current, message }` with an agency-facing English message.
 */
export async function checkPlanBenefit(
  agencyId: string,
  benefit: PlanBenefitKind,
  opts: PlanBenefitOptions = {},
): Promise<PlanBenefitResult> {
  const resolved = await resolveAgencyPlan(agencyId)
  const plan = resolved?.plan ?? null
  if (!plan) return { ok: true, benefit } // FAIL-OPEN: no catalog row
  if (!agencyId) return { ok: true, benefit }

  switch (benefit) {
    case 'countersPerBranch': {
      const limit = plan.maxCountersPerBranch
      if (limit === -1) return { ok: true, benefit }
      if (!opts.branchId) return { ok: true, benefit } // fail-open without scope
      const current = await db.counter.count({ where: { branchId: opts.branchId, isActive: true } })
      if (current >= limit) {
        return {
          ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
          limit, current,
          message: limitMessage(plan, limit, 'counters per branch'),
        }
      }
      return { ok: true, benefit }
    }

    case 'activeQueuesPerBranch': {
      const limit = plan.maxActiveQueuesPerBranch
      if (limit === -1) return { ok: true, benefit }
      if (!opts.branchId) return { ok: true, benefit }
      // DISTINCT active services bound via CounterService rows to ACTIVE
      // counters of the branch. FREE (unbound) services are served by every
      // empty-binding counter and are NOT part of this per-branch set.
      const bound = await db.counterService.findMany({
        where: { counter: { branchId: opts.branchId, isActive: true }, service: { isActive: true } },
        select: { serviceId: true, counterId: true },
      })
      const serviceIds = new Set(bound.map((row) => row.serviceId))
      // Replace-all rewrite: the caller deletes this counter's old bindings —
      // a service bound ONLY to that counter leaves the set before the new
      // ids join it (otherwise a same-size re-bind would look like growth).
      if (opts.replaceCounterId) {
        for (const row of bound) {
          if (row.counterId !== opts.replaceCounterId) continue
          const stillBoundElsewhere = bound.some(
            (other) => other.serviceId === row.serviceId && other.counterId !== opts.replaceCounterId,
          )
          if (!stillBoundElsewhere) serviceIds.delete(row.serviceId)
        }
      }
      for (const id of opts.proposedServiceIds ?? []) serviceIds.add(id)
      const current = serviceIds.size
      if (current > limit) {
        return {
          ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
          limit, current,
          message: limitMessage(plan, limit, 'active queues per branch'),
        }
      }
      return { ok: true, benefit }
    }

    case 'monthlyTickets': {
      const limit = plan.monthlyTicketsCap
      if (limit === -1) return { ok: true, benefit }
      const current = await countMonthlyTickets(agencyId)
      if (current >= limit) {
        return {
          ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
          limit, current,
          message: limitMessage(plan, limit, 'tickets per month'),
        }
      }
      return { ok: true, benefit }
    }

    case 'onlineReservation':
    case 'walkInReservation': {
      const allowed = benefit === 'onlineReservation' ? plan.onlineReservation : plan.walkInReservation
      if (allowed) return { ok: true, benefit }
      return {
        ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
        limit: 0, current: 1,
        message: limitMessage(
          plan,
          0,
          benefit === 'onlineReservation' ? 'online reservations' : 'walk-in tickets',
        ),
      }
    }

    case 'kiosks':
    case 'printers': {
      const limit = benefit === 'kiosks' ? plan.maxKiosks : plan.maxPrinters
      if (limit === -1) return { ok: true, benefit }
      const type = benefit === 'kiosks' ? 'KIOSK' : 'PRINTER'
      const current = await db.agencyDevice.count({ where: deviceSlotWhere(agencyId, type) })
      const proposed = Math.max(1, opts.proposed ?? 1)
      if (current + proposed > limit) {
        return {
          ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
          limit, current: current + proposed,
          message: limitMessage(plan, limit, benefit === 'kiosks' ? 'kiosk devices' : 'printers'),
        }
      }
      return { ok: true, benefit }
    }

    case 'analytics': {
      const required = (opts.required ?? 'BASIC').toUpperCase() as AnalyticsLevel
      const planRank = ANALYTICS_RANK[effectiveAnalyticsLevel(plan)]
      const requiredRank = ANALYTICS_RANK[required] ?? 1
      if (planRank >= requiredRank) return { ok: true, benefit }
      return {
        ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
        limit: planRank, current: requiredRank,
        message: `Your ${plan.displayName} plan does not include ${required} analytics. Upgrade your subscription for deeper insights.`,
      }
    }

    // ── 0.6.157 — AI poster service ────────────────────────────────────
    // 'aiPosters' counts AI_PROMPT poster rows created THIS calendar month
    // (Template posters are unlimited on every tier and never checked).
    case 'aiPosters': {
      const limit = plan.aiPostersPerMonth
      if (limit === -1) return { ok: true, benefit }
      const monthStart = new Date()
      monthStart.setUTCDate(1)
      monthStart.setUTCHours(0, 0, 0, 0)
      const monthEnd = new Date(monthStart)
      monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1)
      const current = await db.poster.count({
        where: { agencyId, kind: 'AI_PROMPT', createdAt: { gte: monthStart, lt: monthEnd } },
      })
      if (current >= limit) {
        return {
          ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
          limit, current,
          message: limitMessage(plan, limit, 'AI-generated posters per month'),
        }
      }
      return { ok: true, benefit }
    }

    // Boolean flag: uploading custom poster backgrounds is a paid-tier
    // feature the admin dials per plan.
    case 'posterImageUploads': {
      if (plan.posterImageUploads) return { ok: true, benefit }
      return {
        ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
        limit: 0, current: 1,
        message: `Your ${plan.displayName} plan does not include custom poster image uploads. Upgrade your subscription to use your own photos.`,
      }
    }

    // 0.7.17 — internal agency chat (boolean feature, dial per plan).
    case 'agencyChat': {
      if (plan.agencyChat) return { ok: true, benefit }
      return {
        ok: false, benefit, code: 'PLAN_LIMIT', status: 402,
        limit: 0, current: 1,
        message: `Internal chat is not included in the ${plan.displayName} plan. Upgrade your subscription to enable staff messaging.`,
      }
    }

    default:
      // Unknown benefit kind — fail-open, never block on engine gaps.
      return { ok: true, benefit: benefit as PlanBenefitKind }
  }
}

// ─── HTTP helper ────────────────────────────────────────────────────────────

export type PlanLimitResponseBody = {
  success: false
  error: string
  code: 'PLAN_LIMIT' | 'SUBSCRIPTION_DORMANT'
  benefit?: PlanBenefitKind
  limit?: number
  current?: number
}

/**
 * Build the standard denial envelope: `{ success:false, error, code }` with
 * HTTP 402 (Payment Required) for BOTH PLAN_LIMIT and SUBSCRIPTION_DORMANT.
 * Returns a ready-to-return Hono/Response object: `return planLimitResponse(res)`.
 */
export function planLimitResponse(
  result:
    | Extract<PlanBenefitResult, { ok: false }>
    | Extract<OperationalResult, { ok: false }>,
): Response {
  const body: PlanLimitResponseBody = {
    success: false,
    error: result.message,
    code: result.code,
  }
  if ('benefit' in result) {
    body.benefit = result.benefit
    body.limit = result.limit
    body.current = result.current
  }
  return new Response(JSON.stringify(body), {
    status: 402,
    headers: { 'Content-Type': 'application/json; charset=UTF-8' },
  })
}

// ─── 0.6.142 — one-time benefit backfill for catalogs created pre-0.6.142 ──
//
// db:push adds the new benefit columns with SCHEMA defaults (unlimited
// tickets, BASIC analytics, 0 kiosks/printers …), and the seed only runs on
// an EMPTY database. A VPS upgrading from 0.6.141 would therefore keep its
// FREE/BASIC/PREMIUM rows sitting on those schema defaults — the FREE tier
// would silently gain unlimited tickets + BASIC analytics. This ensure runs
// at every API boot but only WRITES when a row is still at the raw schema
// defaults for the new columns (guarded WHERE) — an admin-tuned plan is
// never touched, making it idempotent and safe to re-run forever.
const SCHEMA_DEFAULT_BENEFITS = {
  maxCountersPerBranch: -1,
  maxActiveQueuesPerBranch: -1,
  monthlyTicketsCap: -1,
  analyticsLevel: 'BASIC',
  maxKiosks: 0,
  maxPrinters: 0,
  triennialDiscount: 0,
  // 0.6.157 — raw schema defaults for the AI-poster columns (10/month,
  // uploads off) — every pre-0.6.157 plan row sits exactly here.
  aiPostersPerMonth: 10,
  posterImageUploads: false,
  // 0.7.17 — raw schema default for the chat flag (OFF on every pre-existing
  // row; the tier backfill below turns BASIC/PREMIUM on).
  agencyChat: false,
  // 0.6.164 — raw schema default for the dormant-operations flag (paid-tier
  // posture: dormant = settings-only). The FREE row is flipped separately
  // below so admin-tuned FREE catalogs still get the allowance.
  dormantOperations: false,
} as const

const TIER_BENEFIT_BACKFILL: Record<string, Partial<Record<keyof typeof SCHEMA_DEFAULT_BENEFITS, number | string | boolean>>> = {
  FREE: {
    maxCountersPerBranch: 1,
    maxActiveQueuesPerBranch: 2,
    monthlyTicketsCap: 100,
    analyticsLevel: 'NONE',
    aiPostersPerMonth: 10,
    posterImageUploads: false,
    agencyChat: false,
  },
  BASIC: {
    maxCountersPerBranch: 3,
    maxActiveQueuesPerBranch: 5,
    monthlyTicketsCap: 2000,
    analyticsLevel: 'BASIC',
    maxKiosks: 1,
    maxPrinters: 1,
    aiPostersPerMonth: 50,
    posterImageUploads: true,
    agencyChat: true,
  },
  PREMIUM: {
    maxCountersPerBranch: -1,
    maxActiveQueuesPerBranch: -1,
    monthlyTicketsCap: -1,
    analyticsLevel: 'FULL',
    maxKiosks: -1,
    maxPrinters: -1,
    triennialDiscount: 5,
    aiPostersPerMonth: -1,
    posterImageUploads: true,
    agencyChat: true,
  },
}

let planBenefitsBackfillDone = false

export async function ensureSeededPlanBenefits(): Promise<void> {
  if (planBenefitsBackfillDone) return
  planBenefitsBackfillDone = true
  try {
    for (const [name, benefits] of Object.entries(TIER_BENEFIT_BACKFILL)) {
      await db.subscriptionPlan.updateMany({
        where: {
          name,
          // Guard: only rows still sitting on the raw 0.6.142 schema
          // defaults. Any admin-tuned value (e.g. FREE moved to 5 counters)
          // makes the WHERE miss → no write → tuning preserved.
          maxCountersPerBranch: SCHEMA_DEFAULT_BENEFITS.maxCountersPerBranch,
          maxActiveQueuesPerBranch: SCHEMA_DEFAULT_BENEFITS.maxActiveQueuesPerBranch,
          monthlyTicketsCap: SCHEMA_DEFAULT_BENEFITS.monthlyTicketsCap,
          analyticsLevel: SCHEMA_DEFAULT_BENEFITS.analyticsLevel,
          maxKiosks: SCHEMA_DEFAULT_BENEFITS.maxKiosks,
          maxPrinters: SCHEMA_DEFAULT_BENEFITS.maxPrinters,
          triennialDiscount: SCHEMA_DEFAULT_BENEFITS.triennialDiscount,
          // 0.6.157 — poster-limit backfill guard: only rows still on the raw
          // schema defaults (10/month, uploads off) get tier-tuned.
          aiPostersPerMonth: SCHEMA_DEFAULT_BENEFITS.aiPostersPerMonth,
          posterImageUploads: SCHEMA_DEFAULT_BENEFITS.posterImageUploads,
          // 0.7.17 — chat-flag backfill guard: only rows still OFF get tier-tuned.
          agencyChat: SCHEMA_DEFAULT_BENEFITS.agencyChat,
        },
        data: benefits as Record<string, number | string | boolean>,
      })
    }
    // 0.6.164 — flip the built-in FREE tier's dormant-operations allowance ON
    // regardless of how tuned its OTHER columns are (the guarded backfill
    // above skips admin-tuned rows, but a FREE row that predates the flag
    // must still gain the allowance — it IS the free-plan benefit). Idempotent:
    // an admin who turns the flag OFF in the plans editor is respected — the
    // WHERE only ever matches rows still at the schema default.
    await db.subscriptionPlan.updateMany({
      where: { name: 'FREE', dormantOperations: false },
      data: { dormantOperations: true },
    })
  } catch (err) {
    console.warn('[plan-benefits] benefit backfill skipped:', err instanceof Error ? err.message : err)
  }
}
