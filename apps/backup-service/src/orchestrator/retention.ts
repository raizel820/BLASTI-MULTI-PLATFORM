/**
 * Retention engine (spec 9): per-source GFS tiers (hourly/daily/weekly/
 * monthly) with windows, min-version floors, protected tags, exemptions,
 * deletion grace for user media, quota ceilings, and a refcount-safe blob
 * GC that is the ONLY code path in the vault allowed to delete (spec 10.8).
 *
 * Safety rules enforced here (spec 9.6):
 *  - dedup never deletes a blob still referenced by ANY retained snapshot
 *    (refCount > 0);
 *  - a blob is deleted only when ALL references expired AND the grace window
 *    passed;
 *  - every deletion writes an audit event;
 *  - protected tags ('published', 'important') and explicit exemptions are
 *    never expired;
 *  - min-versions floors keep at least N snapshots per source;
 *  - quota ceilings warn at 85% and refuse new uploads above max;
 *  - orphan cleanup (staging leftovers, half-pushed blobs) never touches
 *    blobs referenced by live snapshots.
 */
import type { Clock } from '../core/clock'
import type { EventBus } from '../core/events'
import type { ManifestComponent, RetentionPolicy, SnapshotManifest } from '../core/types'
import type { MetaStore } from '../meta/store'
import { ProviderRegistry } from '../providers/registry'

const DAY_MS = 86_400_000

export const DEFAULT_RETENTION: RetentionPolicy[] = [
  {
    id: 'ret-db',
    source: 'db',
    hourlyKeep: 72, // hourly x 3 days (spec 9.2)
    hourlyWindowDays: 3,
    dailyKeep: 14,
    dailyWindowDays: 14,
    weeklyKeep: 8,
    monthlyKeep: 6,
    minVersions: 3,
    graceDays: 0,
    protectedTags: ['published', 'important'],
    exemptSnapshotIds: [],
    quotaWarnBytes: null,
    quotaMaxBytes: null,
  },
  {
    id: 'ret-media',
    source: 'media',
    hourlyKeep: 0,
    hourlyWindowDays: 1,
    dailyKeep: 14,
    dailyWindowDays: 14,
    weeklyKeep: 8,
    monthlyKeep: 6,
    minVersions: 2,
    graceDays: 30, // deleted user media keeps blobs >= 30 days (spec 9.4)
    protectedTags: ['published', 'important'],
    exemptSnapshotIds: [],
    quotaWarnBytes: null,
    quotaMaxBytes: null,
  },
  {
    id: 'ret-logs',
    source: 'logs',
    hourlyKeep: 0,
    hourlyWindowDays: 1,
    dailyKeep: 30, // ops logs 30 days (spec 9.5)
    dailyWindowDays: 30,
    weeklyKeep: 0,
    monthlyKeep: 0,
    minVersions: 1,
    graceDays: 1,
    protectedTags: [],
    exemptSnapshotIds: [],
    quotaWarnBytes: null,
    quotaMaxBytes: null,
  },
  {
    id: 'ret-security',
    source: 'logs:security',
    hourlyKeep: 0,
    hourlyWindowDays: 1,
    dailyKeep: 180, // security/audit 180 days (spec 9.5)
    dailyWindowDays: 180,
    weeklyKeep: 0,
    monthlyKeep: 0,
    minVersions: 1,
    graceDays: 1,
    protectedTags: [],
    exemptSnapshotIds: [],
    quotaWarnBytes: null,
    quotaMaxBytes: null,
  },
  {
    id: 'ret-audit',
    source: 'logs:audit',
    hourlyKeep: 0,
    hourlyWindowDays: 1,
    dailyKeep: 180,
    dailyWindowDays: 180,
    weeklyKeep: 0,
    monthlyKeep: 0,
    minVersions: 1,
    graceDays: 1,
    protectedTags: [],
    exemptSnapshotIds: [],
    quotaWarnBytes: null,
    quotaMaxBytes: null,
  },
  {
    id: 'ret-apps',
    source: 'apps',
    hourlyKeep: 0,
    hourlyWindowDays: 1,
    dailyKeep: 5, // at least the last 5 app versions (spec 9.6)
    dailyWindowDays: 365,
    weeklyKeep: 8,
    monthlyKeep: 6,
    minVersions: 5,
    graceDays: 7,
    protectedTags: ['published', 'important'], // released versions protected
    exemptSnapshotIds: [],
    quotaWarnBytes: null,
    quotaMaxBytes: null,
  },
  {
    id: 'ret-configs',
    source: 'configs',
    hourlyKeep: 0,
    hourlyWindowDays: 1,
    dailyKeep: 14,
    dailyWindowDays: 14,
    weeklyKeep: 8,
    monthlyKeep: 6,
    minVersions: 5,
    graceDays: 3,
    protectedTags: [],
    exemptSnapshotIds: [],
    quotaWarnBytes: null,
    quotaMaxBytes: null,
  },
]

function policySourceOf(component: ManifestComponent): string {
  if (component.type === 'logs') {
    if (component.id === 'logs:security' || component.id === 'logs:audit') return component.id
    return 'logs'
  }
  switch (component.type) {
    case 'database':
      return 'db'
    case 'files':
      return 'media'
    case 'apps':
      return 'apps'
    case 'configs':
      return 'configs'
    default:
      return component.source
  }
}

/** GFS tier buckets: newest-per-key within each window, keep last N */
function buildTierKeeps(manifests: SnapshotManifest[], policy: RetentionPolicy, nowMs: number) {
  const weekKey = (iso: string) => {
    const d = new Date(iso)
    const jan1 = Date.UTC(d.getUTCFullYear(), 0, 1)
    const week = Math.ceil(((d.getTime() - jan1) / DAY_MS + new Date(jan1).getUTCDay() + 1) / 7)
    return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`
  }
  const monthKey = (iso: string) => iso.slice(0, 7)
  const keepSet = (keyFn: (iso: string) => string, n: number, windowMs: number): Set<string> => {
    const set = new Set<string>()
    if (n <= 0 || windowMs <= 0) return set
    const byKey = new Map<string, SnapshotManifest[]>()
    for (const m of manifests) {
      if (nowMs - Date.parse(m.createdAt) > windowMs) continue
      const k = keyFn(m.createdAt)
      const arr = byKey.get(k) ?? []
      arr.push(m)
      byKey.set(k, arr)
    }
    const newestPerKey = [...byKey.values()].map((arr) =>
      arr.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0],
    )
    for (const m of newestPerKey.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, n)) set.add(m.id)
    return set
  }
  return {
    hourly: keepSet((iso) => iso.slice(0, 13), policy.hourlyKeep, policy.hourlyWindowDays * DAY_MS),
    daily: keepSet((iso) => iso.slice(0, 10), policy.dailyKeep, policy.dailyWindowDays * DAY_MS),
    weekly: keepSet(weekKey, policy.weeklyKeep, Math.max(policy.weeklyKeep, 1) * 7 * DAY_MS),
    monthly: keepSet(monthKey, policy.monthlyKeep, Math.max(policy.monthlyKeep, 1) * 31 * DAY_MS),
  }
}

export interface RetentionRunResult {
  droppedComponents: Array<{ snapshotId: string; componentId: string; source: string }>
  deletedSnapshots: string[]
  garbageBlobs: Array<{ hash: string; bytes: number }>
  skipped: Array<{ snapshotId: string; source: string; reason: string }>
}

export class RetentionEngine {
  constructor(
    private store: MetaStore,
    private providers: ProviderRegistry,
    private clock: Clock,
    private bus: EventBus,
  ) {}

  seedDefaults(): void {
    for (const p of DEFAULT_RETENTION) {
      if (!this.store.retentionForSource(p.source)) this.store.setRetentionPolicy(p)
    }
  }

  /** phase 1: expire components per policy and drop their blob refs */
  sweep(): RetentionRunResult {
    const nowMs = this.clock.now().getTime()
    const result: RetentionRunResult = { droppedComponents: [], deletedSnapshots: [], garbageBlobs: [], skipped: [] }
    const policies = this.store.listRetentionPolicies()
    const manifests = this.store.listSnapshots({ limit: 5000 })
    const protectedIds = this.store.protectedSnapshotIds()

    for (const policy of policies) {
      const matching = manifests.filter((m) => m.components.some((c) => policySourceOf(c) === policy.source))
      if (matching.length === 0) continue
      const tiers = buildTierKeeps(matching, policy, nowMs)
      let droppedForPolicy = 0

      for (const m of matching) {
        const inTier = tiers.hourly.has(m.id) || tiers.daily.has(m.id) || tiers.weekly.has(m.id) || tiers.monthly.has(m.id)
        if (inTier) continue
        const reasons: string[] = []
        if (protectedIds.has(m.id)) reasons.push('protected')
        if (policy.exemptSnapshotIds.includes(m.id)) reasons.push('exempt')
        // floor: the source's LIVE count after this drop must stay >= minVersions
        const remainingAfter = matching.length - droppedForPolicy - 1
        if (remainingAfter < policy.minVersions) reasons.push(`min-versions floor (${policy.minVersions})`)
        if (reasons.length > 0) {
          result.skipped.push({ snapshotId: m.id, source: policy.source, reason: reasons.join(', ') })
          continue
        }
        const component = m.components.find((c) => policySourceOf(c) === policy.source)
        if (!component) continue
        this.store.dropSnapshotBlobRefsForComponent(m.id, component.id)
        this.bus.audit('retention', 'component.expired', `component ${component.id} of snapshot ${m.id} expired (${policy.id})`, {
          snapshotId: m.id,
          componentId: component.id,
          source: policy.source,
          ageDays: Math.round((nowMs - Date.parse(m.createdAt)) / DAY_MS),
        })
        result.droppedComponents.push({ snapshotId: m.id, componentId: component.id, source: policy.source })
        droppedForPolicy++
      }
    }

    // a snapshot row dies only when EVERY component was dropped by policy
    for (const m of this.store.listSnapshots({ limit: 5000 })) {
      if (this.store.allComponentsDropped(m.id) && protectedIds.has(m.id) === false) {
        this.store.deleteSnapshotRow(m.id)
        this.bus.audit('retention', 'snapshot.deleted', `snapshot ${m.id} fully expired`, { snapshotId: m.id })
        result.deletedSnapshots.push(m.id)
      }
    }

    // phase 2: garbage blobs (refCount == 0, grace passed)
    const garbage = this.collectGarbage(policies, nowMs)
    result.garbageBlobs = garbage
    return result
  }

  /** returns blobs eligible for provider deletion; caller (GC job) deletes
   *  the copies through providers with per-object audit events */
  private collectGarbage(policies: RetentionPolicy[], nowMs: number): Array<{ hash: string; bytes: number }> {
    const out: Array<{ hash: string; bytes: number }> = []
    for (const blob of this.store.unreferencedBlobs()) {
      const ageMs = nowMs - Date.parse(blob.createdAt)
      const policy =
        policies.find((p) => p.source === blob.contentKind) ??
        policies.find((p) => p.source === 'media') ??
        null
      const graceDays = policy?.graceDays ?? 30
      if (ageMs < graceDays * DAY_MS) continue
      out.push({ hash: blob.hash, bytes: blob.size })
    }
    return out
  }

  /** delete garbage blob copies from providers (only called by the gc job) */
  async deleteGarbageCopies(blobs: Array<{ hash: string; bytes: number }>): Promise<{ deleted: number; bytes: number; errors: string[] }> {
    let deleted = 0
    let bytes = 0
    const errors: string[] = []
    for (const blob of blobs) {
      const copies = this.store.blobCopies(blob.hash)
      let allDeleted = true
      for (const copy of copies) {
        const provider = this.providers.byName(copy.provider)
        if (!provider) continue
        try {
          await provider.del(copy.key)
          this.store.removeBlobCopy(blob.hash, copy.provider)
          this.bus.audit('retention', 'blob.deleted', `blob ${blob.hash.slice(0, 12)}… deleted from ${copy.provider}`, {
            hash: blob.hash,
            provider: copy.provider,
            bytes: blob.bytes,
          })
        } catch (err) {
          allDeleted = false
          errors.push(`${copy.provider}: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
      if (allDeleted) {
        this.store.deleteBlobRow(blob.hash)
        deleted++
        bytes += blob.bytes
      }
    }
    return { deleted, bytes, errors }
  }

  /** quota ceilings per provider (spec 9.7) */
  async checkQuotas(): Promise<Array<{ provider: string; usageBytes: number; quotaBytes: number | null; warn: boolean; exceeded: boolean }>> {
    const out: Array<{ provider: string; usageBytes: number; quotaBytes: number | null; warn: boolean; exceeded: boolean }> = []
    for (const row of this.store.allProviders()) {
      const quota = row.quotaMaxBytes ?? null
      const usage = row.usageBytes
      if (quota == null) {
        out.push({ provider: row.name, usageBytes: usage, quotaBytes: null, warn: false, exceeded: false })
        continue
      }
      const warn = usage >= quota * 0.85
      const exceeded = usage >= quota
      if (warn) {
        this.bus.warn('storage', 'quota.warn', `provider ${row.name} at ${Math.round((usage / quota) * 100)}% of quota`, {
          provider: row.name,
          usageBytes: usage,
          quotaBytes: quota,
        })
      }
      if (exceeded) {
        this.bus.error('storage', 'quota.exceeded', `provider ${row.name} quota exhausted - uploads blocked until cleanup`, {
          provider: row.name,
        })
      }
      out.push({ provider: row.name, usageBytes: usage, quotaBytes: quota, warn, exceeded })
    }
    return out
  }

  providersRef(): ProviderRegistry {
    return this.providers
  }
}
