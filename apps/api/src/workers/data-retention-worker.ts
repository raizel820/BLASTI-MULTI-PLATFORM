/**
 * data-retention-worker.ts — Automated retention & disk-budget pruning.
 *
 * Enforces:
 *   1. Dual-Node Proposal §11.1 (40 GB SSD protection on the national node):
 *      Prunes `DataUsageEvent` older than `DATA_USAGE_RETENTION_DAYS` (default: 14).
 *   2. Algerian Privacy Policy retention commitments & Law 18-07/25-11 Art. 9:
 *      - Consumed/expired `VerificationCode` rows older than 12 months
 *      - Optional `AuditLog` pruning after `AUDIT_LOG_RETENTION_DAYS` (default: 365
 *        days = 1 year, aligned with Law 09-04 Art. 11 traffic-data retention;
 *        set to `0` to disable deletion).
 *      - Optional `SmsLog` pruning after `SMS_LOG_RETENTION_DAYS` (default: 365 days;
 *        set to `0` to keep indefinitely).
 *   3. NEVER touches `Invoice`, `Transaction`, or `ConsentRecord` (10-year
 *      statutory Algerian tax/commercial retention under Executive Decree 05-468).
 */

import { db } from '@blasti/db'

const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000 // every 6 hours
const INITIAL_DELAY_MS = 2 * 60 * 1000       // 2 min after boot

function parseDays(envName: string, fallback: number): number {
  const raw = process.env[envName]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export interface DataRetentionResult {
  dataUsageDeleted: number
  verificationCodesDeleted: number
  auditLogsDeleted: number
  smsLogsDeleted: number
}

export async function runDataRetentionSweep(): Promise<DataRetentionResult> {
  const result: DataRetentionResult = {
    dataUsageDeleted: 0,
    verificationCodesDeleted: 0,
    auditLogsDeleted: 0,
    smsLogsDeleted: 0,
  }

  const now = Date.now()
  const usageDays = parseDays('DATA_USAGE_RETENTION_DAYS', 14)
  const auditDays = parseDays('AUDIT_LOG_RETENTION_DAYS', 365)
  const smsDays = parseDays('SMS_LOG_RETENTION_DAYS', 365)
  const otpCutoff = new Date(now - 365 * 24 * 60 * 60 * 1000)

  try {
    if (usageDays > 0) {
      const cutoff = new Date(now - usageDays * 24 * 60 * 60 * 1000)
      const del = await db.dataUsageEvent.deleteMany({ where: { createdAt: { lt: cutoff } } })
      result.dataUsageDeleted = del.count
    }
  } catch (err) {
    console.warn('[data-retention] DataUsageEvent prune failed:', err instanceof Error ? err.message : err)
  }

  try {
    const del = await db.verificationCode.deleteMany({
      where: {
        OR: [
          { expiresAt: { lt: otpCutoff } },
          { consumedAt: { lt: otpCutoff } },
        ],
      },
    })
    result.verificationCodesDeleted = del.count
  } catch (err) {
    console.warn('[data-retention] VerificationCode prune failed:', err instanceof Error ? err.message : err)
  }

  try {
    if (auditDays > 0) {
      const cutoff = new Date(now - auditDays * 24 * 60 * 60 * 1000)
      const del = await db.auditLog.deleteMany({ where: { createdAt: { lt: cutoff } } })
      result.auditLogsDeleted = del.count
    }
  } catch (err) {
    console.warn('[data-retention] AuditLog prune failed:', err instanceof Error ? err.message : err)
  }

  try {
    if (smsDays > 0) {
      const cutoff = new Date(now - smsDays * 24 * 60 * 60 * 1000)
      const del = await db.smsLog.deleteMany({ where: { createdAt: { lt: cutoff } } })
      result.smsLogsDeleted = del.count
    }
  } catch (err) {
    console.warn('[data-retention] SmsLog prune failed:', err instanceof Error ? err.message : err)
  }

  const total =
    result.dataUsageDeleted +
    result.verificationCodesDeleted +
    result.auditLogsDeleted +
    result.smsLogsDeleted
  if (total > 0) {
    console.log(
      `[data-retention] pruned DataUsageEvent=${result.dataUsageDeleted}, ` +
        `VerificationCode=${result.verificationCodesDeleted}, ` +
        `AuditLog=${result.auditLogsDeleted}, SmsLog=${result.smsLogsDeleted}`,
    )
  }
  return result
}

let timer: ReturnType<typeof setInterval> | null = null

export function startDataRetentionWorker(): void {
  if (timer) return
  if (process.env.DATA_RETENTION_DISABLED === '1') {
    console.log('[data-retention] worker DISABLED via DATA_RETENTION_DISABLED=1')
    return
  }
  setTimeout(() => {
    void runDataRetentionSweep()
  }, INITIAL_DELAY_MS).unref()
  timer = setInterval(() => {
    void runDataRetentionSweep()
  }, SWEEP_INTERVAL_MS)
  timer.unref()
  console.log(
    `[data-retention] worker started (6h sweep, DataUsageEvent=${parseDays('DATA_USAGE_RETENTION_DAYS', 14)}d, ` +
      `AuditLog=${parseDays('AUDIT_LOG_RETENTION_DAYS', 365)}d, SmsLog=${parseDays('SMS_LOG_RETENTION_DAYS', 365)}d)`,
  )
}

export function stopDataRetentionWorker(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
