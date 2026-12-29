import { db } from '@blasti/db'
import { etaForJoin } from './eta-engine'
import { todayLocalDateString, APP_TIMEZONE } from './queue-waiting'

export interface ClosingTimeGateResult {
  allowed: boolean
  code?: 'CLOSING_TIME_CUTOFF'
  message?: string
  projectedCompleteAt?: string
  projectedCompleteMin?: number
  closingTime?: string
  cutoffMin?: number
  graceMinutes?: number
}

/** Current minute-of-day (0..1439) in Africa/Algiers — never server UTC! */
export function currentMinuteInAppTz(now: Date = new Date()): number {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: APP_TIMEZONE,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now)
    const hh = parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10) % 24
    const mm = parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10)
    return hh * 60 + mm
  } catch {
    const alg = new Date(now.getTime() + 60 * 60 * 1000)
    return alg.getUTCHours() * 60 + alg.getUTCMinutes()
  }
}

/** Parse "HH:MM" → minutes from midnight ("24:00" → 1440). */
export function parseHhMmToMinutes(raw: string | null | undefined): number | null {
  if (!raw || typeof raw !== 'string') return null
  const m = raw.trim().match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (!Number.isInteger(h) || !Number.isInteger(min) || min < 0 || min > 59) return null
  if (h === 24 && min === 0) return 1440
  if (h < 0 || h > 23) return null
  return h * 60 + min
}

export function formatMinutesHhMm(totalMinutes: number): string {
  const m = ((Math.round(totalMinutes) % 1440) + 1440) % 1440
  const hh = String(Math.floor(m / 60)).padStart(2, '0')
  const mm = String(m % 60).padStart(2, '0')
  return `${hh}:${mm}`
}

/**
 * Resolve closing minute relative to start minute (handles overnight shifts
 * like 20:00 → 02:00 by shifting closingAtMin +1440).
 */
export function resolveClosingCutoffMin(
  workingHoursStart: string | null | undefined,
  workingHoursEnd: string | null | undefined,
  graceMinutes: number,
  nowMin: number,
): { startMin: number; closingAtMin: number; cutoffMin: number } | null {
  const endRaw = parseHhMmToMinutes(workingHoursEnd)
  if (endRaw === null) return null
  const startRaw = parseHhMmToMinutes(workingHoursStart) ?? 0
  let closingAtMin = endRaw
  let effectiveNow = nowMin
  if (endRaw <= startRaw) {
    // Overnight shift (e.g. 20:00 -> 02:00)
    closingAtMin = endRaw + 1440
    if (nowMin < startRaw && nowMin <= endRaw) {
      effectiveNow = nowMin + 1440
    }
  }
  const safeGrace = Math.min(120, Math.max(0, Math.round(graceMinutes)))
  // Return relative to effective clock origin
  const shiftDelta = effectiveNow - nowMin
  return {
    startMin: startRaw,
    closingAtMin: closingAtMin - shiftDelta,
    cutoffMin: closingAtMin - shiftDelta + safeGrace,
  }
}

/**
 * Gate new same-day reservations when `autoStopBeforeClosing` is enabled and
 * projected completion time (now + wait + service duration) exceeds
 * `workingHoursEnd + closingGraceMinutes` (default 20 min tolerance).
 *
 * Future-date reservations (`reservedDate > today`) are always allowed.
 */
export async function checkClosingTimeGate(
  agencyId: string,
  serviceId: string,
  options?: { reservedDate?: string | null; bypass?: boolean },
): Promise<ClosingTimeGateResult> {
  if (options?.bypass) return { allowed: true }
  const today = todayLocalDateString()
  if (options?.reservedDate && options.reservedDate > today) {
    return { allowed: true }
  }

  const agency = await db.agency.findUnique({
    where: { id: agencyId },
    select: {
      workingHoursStart: true,
      workingHoursEnd: true,
      autoStopBeforeClosing: true,
      closingGraceMinutes: true,
      averageServiceTime: true,
      isQueueOpen: true,
    },
  })
  if (!agency || !agency.autoStopBeforeClosing) return { allowed: true }

  const graceMinutes = Number.isFinite(agency.closingGraceMinutes) ? agency.closingGraceMinutes : 20
  const nowMin = currentMinuteInAppTz()
  const bounds = resolveClosingCutoffMin(agency.workingHoursStart, agency.workingHoursEnd, graceMinutes, nowMin)
  if (!bounds) return { allowed: true }

  // Estimate completion minute for a new joiner on this service (wait + own service duration)
  const [joinEta, service] = await Promise.all([
    etaForJoin(agencyId, serviceId).catch(() => null),
    db.service.findUnique({ where: { id: serviceId }, select: { durationMinutes: true } }).catch(() => null),
  ])
  const waitMin = Math.max(0, Math.round(joinEta?.p50 ?? 0))
  const ownDurationMin =
    (service?.durationMinutes && service.durationMinutes > 0)
      ? service.durationMinutes
      : (joinEta?.avgServiceTimeSeconds ? Math.max(1, Math.round(joinEta.avgServiceTimeSeconds / 60)) : (agency.averageServiceTime || 10))
  const projectedCompleteMin = nowMin + waitMin + ownDurationMin

  if (projectedCompleteMin > bounds.cutoffMin) {
    return {
      allowed: false,
      code: 'CLOSING_TIME_CUTOFF',
      message: `Reservations paused: estimated completion (${formatMinutesHhMm(projectedCompleteMin)}) exceeds closing time (${agency.workingHoursEnd}) + ${graceMinutes} min grace.`,
      projectedCompleteAt: formatMinutesHhMm(projectedCompleteMin),
      projectedCompleteMin,
      closingTime: agency.workingHoursEnd,
      cutoffMin: bounds.cutoffMin,
      graceMinutes,
    }
  }

  return {
    allowed: true,
    projectedCompleteAt: formatMinutesHhMm(projectedCompleteMin),
    projectedCompleteMin,
    closingTime: agency.workingHoursEnd,
    cutoffMin: bounds.cutoffMin,
    graceMinutes,
  }
}

/**
 * Evaluate and persist `QueueSettings.autoStoppedForClosing` (distinct from manual
 * `isPaused` / `isQueueOpen` so auto-resume NEVER overrides an owner pause).
 * Call after completions, cancellations, no-shows, joins, and settings saves.
 */
export async function evaluateAndUpdateClosingAutoStop(agencyId: string): Promise<{
  changed: boolean
  autoStoppedForClosing: boolean
}> {
  const agency = await db.agency.findUnique({
    where: { id: agencyId },
    select: {
      workingHoursStart: true,
      workingHoursEnd: true,
      autoStopBeforeClosing: true,
      closingGraceMinutes: true,
      averageServiceTime: true,
      isQueueOpen: true,
      queueSettings: true,
    },
  })
  if (!agency) return { changed: false, autoStoppedForClosing: false }
  const qs = agency.queueSettings
  if (!qs) return { changed: false, autoStoppedForClosing: false }

  if (!agency.autoStopBeforeClosing || !agency.isQueueOpen || qs.isPaused) {
    if (qs.autoStoppedForClosing && !agency.autoStopBeforeClosing) {
      await db.queueSettings.update({
        where: { agencyId },
        data: { autoStoppedForClosing: false, autoStoppedAt: null, autoStopReason: null, autoStopProjectedEndMin: null, autoStopCutoffMin: null },
      }).catch(() => null)
      return { changed: true, autoStoppedForClosing: false }
    }
    return { changed: false, autoStoppedForClosing: qs.autoStoppedForClosing }
  }

  const graceMinutes = Number.isFinite(agency.closingGraceMinutes) ? agency.closingGraceMinutes : 20
  const nowMin = currentMinuteInAppTz()
  const bounds = resolveClosingCutoffMin(agency.workingHoursStart, agency.workingHoursEnd, graceMinutes, nowMin)
  if (!bounds) return { changed: false, autoStoppedForClosing: qs.autoStoppedForClosing }

  const activeServices = await db.service.findMany({
    where: { agencyId, isActive: true },
    select: { id: true, durationMinutes: true },
  })
  let maxProjectedMin = nowMin
  for (const svc of activeServices) {
    const joinEta = await etaForJoin(agencyId, svc.id).catch(() => null)
    const own = (svc.durationMinutes && svc.durationMinutes > 0) ? svc.durationMinutes : (agency.averageServiceTime || 10)
    const end = nowMin + Math.max(0, Math.round(joinEta?.p50 ?? 0)) + own
    if (end > maxProjectedMin) maxProjectedMin = end
  }

  const shouldStop = maxProjectedMin > bounds.cutoffMin
  if (shouldStop && !qs.autoStoppedForClosing) {
    await db.queueSettings.update({
      where: { agencyId },
      data: {
        autoStoppedForClosing: true,
        autoStoppedAt: new Date(),
        autoStopReason: 'CLOSING_TIME_ETA_EXCEEDED',
        autoStopProjectedEndMin: maxProjectedMin,
        autoStopCutoffMin: bounds.cutoffMin,
      },
    }).catch(() => null)
    return { changed: true, autoStoppedForClosing: true }
  }
  if (!shouldStop && qs.autoStoppedForClosing) {
    await db.queueSettings.update({
      where: { agencyId },
      data: {
        autoStoppedForClosing: false,
        autoStoppedAt: null,
        autoStopReason: null,
        autoStopProjectedEndMin: null,
        autoStopCutoffMin: null,
      },
    }).catch(() => null)
    return { changed: true, autoStoppedForClosing: false }
  }
  return { changed: false, autoStoppedForClosing: qs.autoStoppedForClosing }
}
