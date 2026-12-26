/**
 * Persistent job queue (spec 11): survives restarts, detects stuck jobs,
 * backs off exponentially, prevents conflicts via a slot system.
 *
 * Slots: 'backup' (parallel up to maxParallelBackups), 'exclusive'
 * (restore/gc/prune/bootstrap/verify - conflicts with everything).
 * The queue pump is driven by Orchestrator.tick() so the same code runs on
 * the real 15s interval and on the accelerated virtual clock in e2e.
 */
import type { Clock } from '../core/clock'
import type { EventBus } from '../core/events'
import type { JobRecord, VaultSettings } from '../core/types'
import type { MetaStore } from '../meta/store'
import { sleep } from '../core/util'

export type JobRunner = (job: JobRecord, heartbeat: () => void, reportProgress: (retryState: Record<string, unknown>) => void) => Promise<void>

const BACKUP_SLOT = 'backup'
const EXCLUSIVE_SLOT = 'exclusive'

export function slotsForKind(kind: JobRecord['kind']): string[] {
  switch (kind) {
    case 'backup':
    case 'push':
      return [BACKUP_SLOT]
    case 'restore':
    case 'gc':
    case 'prune':
    case 'bootstrap':
    case 'verify':
    case 'verify-provider':
      return [EXCLUSIVE_SLOT]
    default:
      return [BACKUP_SLOT]
  }
}

export class JobQueue {
  private runners = new Map<JobRecord['kind'], JobRunner>()
  private running = new Map<string, { abort: AbortController }>()
  private stopped = false

  constructor(
    private store: MetaStore,
    private clock: Clock,
    private bus: EventBus,
    private settings: () => VaultSettings,
  ) {}

  register(kind: JobRecord['kind'], runner: JobRunner): void {
    this.runners.set(kind, runner)
  }

  enqueue(j: {
    kind: JobRecord['kind']
    payload: Record<string, unknown>
    priority?: number
    maxAttempts?: number
    nextRunAt?: string
    createdFrom?: JobRecord['createdFrom']
    slots?: string[]
  }): JobRecord {
    return this.store.enqueueJob({
      kind: j.kind,
      slots: j.slots ?? slotsForKind(j.kind),
      payload: j.payload,
      priority: j.priority,
      maxAttempts: j.maxAttempts,
      nextRunAt: j.nextRunAt ?? this.clock.now().toISOString(),
      createdFrom: j.createdFrom,
    })
  }

  cancel(id: string): void {
    this.store.cancelJob(id)
    const running = this.running.get(id)
    running?.abort.abort()
  }

  pause(id: string): void {
    this.store.pauseJob(id)
    const running = this.running.get(id)
    running?.abort.abort()
  }

  resume(id: string): void {
    this.store.resumeJob(id)
  }

  /** boot recovery: running jobs from a previous life are stale (spec 11.7) */
  recoverOrphans(): Array<JobRecord> {
    const settings = this.settings()
    const stale = this.store.staleRunningJobs(settings.stuckTimeoutMs, this.clock.now().getTime())
    for (const job of stale) {
      this.store.finishJob(job.id, 'failed', `orphaned at boot: heartbeat stopped while running (${job.kind})`)
      this.bus.warn('queue', 'job.orphaned', `recovered orphaned job ${job.kind} ${job.id}`, { jobId: job.id })
      if (job.kind === 'backup' && job.createdFrom === 'scheduler') {
        this.enqueue({ kind: 'backup', payload: job.payload, createdFrom: 'recovery', maxAttempts: job.maxAttempts })
      }
    }
    return stale
  }

  /** watchdog: running jobs with stale heartbeats (a hung subprocess, a
   *  frozen provider call) are failed and retried - no job can wedge the
   *  queue forever (fixes the audited runningJob-stuck defect, spec 11.7) */
  reapStuck(): Array<JobRecord> {
    const settings = this.settings()
    const stale = this.store.staleRunningJobs(settings.stuckTimeoutMs, this.clock.now().getTime())
    for (const job of stale) {
      const running = this.running.get(job.id)
      if (running) {
        // still actively executing in THIS process - abort it
        running.abort.abort()
        this.running.delete(job.id)
      }
      this.store.finishJob(job.id, 'failed', `stuck: no heartbeat for ${settings.stuckTimeoutMs[job.kind] ?? 900000}ms`)
      this.bus.warn('queue', 'job.stuck', `stuck job ${job.kind} ${job.id} reaped`, { jobId: job.id })
      if (job.kind === 'backup') {
        this.enqueue({ kind: 'backup', payload: job.payload, createdFrom: 'recovery', maxAttempts: job.maxAttempts })
      }
    }
    return stale
  }

  /** pump: start every runnable job whose slots are free (up to limits) */
  async pump(): Promise<number> {
    if (this.stopped) return 0
    const settings = this.settings()
    const busySlots = new Set<string>()
    let backupCount = 0
    for (const id of this.running.keys()) {
      const job = this.store.getJob(id)
      if (!job) continue
      for (const s of job.slots) busySlots.add(s)
      if (job.slots.includes(BACKUP_SLOT)) backupCount++
    }
    let started = 0
    for (;;) {
      const job = this.store.nextRunnableJob(busySlots, this.clock.now().toISOString())
      if (!job) break
      if (job.slots.includes(BACKUP_SLOT) && backupCount >= settings.maxParallelBackups) break
      if (job.slots.includes(EXCLUSIVE_SLOT) && this.running.size > 0) break

      const claimed = this.store.claimJob(job.id)
      if (!claimed) continue
      const abort = new AbortController()
      this.running.set(claimed.id, { abort })
      if (job.slots.includes(BACKUP_SLOT)) backupCount++
      for (const s of claimed.slots) busySlots.add(s)
      started++
      // fire and forget - the pump must return quickly; failures handled in runner
      void this.execute(claimed).finally(() => {
        this.running.delete(claimed.id)
      })
    }
    return started
  }

  private async execute(job: JobRecord): Promise<void> {
    const runner = this.runners.get(job.kind)
    if (!runner) {
      this.store.finishJob(job.id, 'failed', `no runner registered for kind ${job.kind}`)
      return
    }
    const settings = this.settings()
    const heartbeat = () => this.store.heartbeatJob(job.id)
    const reportProgress = (retryState: Record<string, unknown>) => this.store.saveJobProgress(job.id, { retryState })
    const hbTimer = setInterval(heartbeat, Math.max(5_000, settings.backoffBaseMs / 3))
    try {
      await runner(job, heartbeat, reportProgress)
      this.store.finishJob(job.id, 'succeeded')
      this.bus.info('queue', 'job.done', `${job.kind} job succeeded`, { jobId: job.id })
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const j = this.store.getJob(job.id)
      const attempts = j?.attempts ?? job.attempts
      if (attempts < (j?.maxAttempts ?? job.maxAttempts)) {
        // exponential backoff with full jitter (spec 11.5) - computed on the
        // injected clock so virtual-time simulations back off correctly
        const base = settings.backoffBaseMs * 2 ** (attempts - 1)
        const delay = Math.min(Math.round(Math.random() * base), settings.backoffMaxMs)
        this.store.requeueJobAt(job.id, this.clock.now().getTime() + delay, message)
        this.bus.warn('queue', 'job.retry', `${job.kind} attempt ${attempts} failed; retry in ${Math.round(delay / 1000)}s`, {
          jobId: job.id,
          error: message,
        })
      } else {
        this.store.finishJob(job.id, 'failed', message)
        this.bus.error('queue', 'job.failed', `${job.kind} job failed permanently`, { jobId: job.id, error: message })
        await this.notifyFailure(job, message)
      }
    } finally {
      clearInterval(hbTimer)
    }
  }

  private async notifyFailure(job: JobRecord, error: string): Promise<void> {
    const url = this.settings().notificationWebhookUrl
    if (!url) return
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: `BLASTI Vault: ${job.kind} job ${job.id} failed: ${error}` }),
        signal: AbortSignal.timeout(10_000),
      })
    } catch {
      this.bus.warn('queue', 'notify.failed', 'admin notification webhook failed', { jobId: job.id })
    }
  }

  stop(): void {
    this.stopped = true
    for (const [, r] of this.running) r.abort.abort()
  }

  isRunning(id: string): boolean {
    return this.running.has(id)
  }

  runningIds(): string[] {
    return [...this.running.keys()]
  }

  /** test/e2e helper: wait until the queue is fully drained */
  async drain(pump: () => Promise<number>, maxMs = 120_000): Promise<void> {
    const deadline = Date.now() + maxMs
    while (Date.now() < deadline) {
      await pump()
      if (this.running.size === 0 && this.store.listJobs({ state: 'queued', limit: 1 }).length === 0) {
        await sleep(20)
        if (this.running.size === 0) return
      }
      await sleep(50)
    }
  }
}
