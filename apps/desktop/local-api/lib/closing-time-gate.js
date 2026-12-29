/**
 * Local offline mirror of closing-time-gate.ts (0.8.10).
 * Stops accepting new same-day reservations when projected completion time
 * exceeds workingHoursEnd + closingGraceMinutes (default 20 min) in Africa/Algiers.
 */

function currentMinuteInAlgiers(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Algiers',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now)
    const hh = parseInt((parts.find((p) => p.type === 'hour') || {}).value || '0', 10) % 24
    const mm = parseInt((parts.find((p) => p.type === 'minute') || {}).value || '0', 10)
    return hh * 60 + mm
  } catch {
    const alg = new Date(now.getTime() + 60 * 60 * 1000)
    return alg.getUTCHours() * 60 + alg.getUTCMinutes()
  }
}

function parseHhMmToMinutes(raw) {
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

function formatMinutesHhMm(totalMinutes) {
  const m = ((Math.round(totalMinutes) % 1440) + 1440) % 1440
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

function resolveClosingCutoffMin(workingHoursStart, workingHoursEnd, graceMinutes, nowMin) {
  const endRaw = parseHhMmToMinutes(workingHoursEnd)
  if (endRaw === null) return null
  const startRaw = parseHhMmToMinutes(workingHoursStart) ?? 0
  let closingAtMin = endRaw
  let effectiveNow = nowMin
  if (endRaw <= startRaw) {
    closingAtMin = endRaw + 1440
    if (nowMin < startRaw && nowMin <= endRaw) effectiveNow = nowMin + 1440
  }
  const safeGrace = Math.min(120, Math.max(0, Math.round(graceMinutes)))
  const delta = effectiveNow - nowMin
  return {
    startMin: startRaw,
    closingAtMin: closingAtMin - delta,
    cutoffMin: closingAtMin - delta + safeGrace,
  }
}

function checkLocalClosingTimeGate({ agency, waitMinutes, ownDurationMinutes, reservedDate, todayDate }) {
  if (!agency || !agency.autoStopBeforeClosing) return { allowed: true }
  if (reservedDate && todayDate && reservedDate > todayDate) return { allowed: true }
  const graceMinutes = Number.isFinite(agency.closingGraceMinutes) ? agency.closingGraceMinutes : 20
  const nowMin = currentMinuteInAlgiers()
  const bounds = resolveClosingCutoffMin(agency.workingHoursStart, agency.workingHoursEnd, graceMinutes, nowMin)
  if (!bounds) return { allowed: true }
  const projectedCompleteMin = nowMin + Math.max(0, Math.round(waitMinutes || 0)) + Math.max(1, Math.round(ownDurationMinutes || agency.averageServiceTime || 10))
  if (projectedCompleteMin > bounds.cutoffMin) {
    return {
      allowed: false,
      code: 'CLOSING_TIME_CUTOFF',
      message: `Reservations paused: estimated completion (${formatMinutesHhMm(projectedCompleteMin)}) exceeds closing time (${agency.workingHoursEnd}) + ${graceMinutes} min grace.`,
      projectedCompleteAt: formatMinutesHhMm(projectedCompleteMin),
      closingTime: agency.workingHoursEnd,
      graceMinutes,
    }
  }
  return { allowed: true, projectedCompleteAt: formatMinutesHhMm(projectedCompleteMin) }
}

module.exports = {
  currentMinuteInAlgiers,
  parseHhMmToMinutes,
  formatMinutesHhMm,
  resolveClosingCutoffMin,
  checkLocalClosingTimeGate,
}
