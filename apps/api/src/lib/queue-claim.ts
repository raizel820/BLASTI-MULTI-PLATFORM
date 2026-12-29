/**
 * queue-claim.ts — UNIFIED QUEUE: atomic next-ticket claiming.
 *
 * The central PostgreSQL API is the definitive source of truth for staff
 * workstations (Enhanced Online Operational Mode). This module is the ONE
 * implementation both call-next routes delegate to.
 *
 * WHY THIS EXISTS (Unified Queue Management among branch staff):
 * The historic call-next flow selected a candidate with a plain read and then
 * updated it UNCONDITIONALLY inside a READ COMMITTED transaction. Two desks
 * (or a desk + the auto-skip cron) could both pass the read-recheck and both
 * flip the SAME ticket to CALLED — the only DB guard was
 * Counter.currentReservationId uniqueness, which only covers same-counter
 * cases, and the staff/counter assignment itself was not atomic.
 *
 * THE CONTRACT:
 *  1. DB-LEVEL MUTUAL EXCLUSION — the claim is an optimistic-concurrency
 *     `updateMany({ where: { id, status: 'WAITING' } })`: exactly ONE desk's
 *     UPDATE matches a given ticket; every loser sees count===0 and moves to
 *     the NEXT candidate inside the same transaction. The same ticket can
 *     never be called by multiple staff simultaneously.
 *  2. ATOMIC STAFF + COUNTER ASSIGNMENT — the reservation (status CALLED +
 *     calledAt + counterId), the counter (currentReservationId) and the
 *     queueSettings (currentServingNumber) — plus the QUEUE_CALLED customer
 *     notification and the audit log — commit in ONE transaction, with all
 *     recordSyncChange rows captured INSIDE it (Spec Part O: transactional
 *     writes are invisible to the auto-tracking extension).
 *  3. AUTOMATIC CONFLICT RETRY — the transaction is wrapped in withTxRetry
 *     (write-conflict/serialization backoff). Candidate races are absorbed by
 *     the candidate loop, so `CONFLICT` is only returned after EVERY callable
 *     candidate was taken by concurrent desks mid-transaction (the client
 *     retry then re-evaluates the queue).
 *  4. IDEMPOTENCY — callers send X-Idempotency-Key (the global
 *     idempotencyGuard replays the stored response for retransmissions, so
 *     the same operation never executes twice).
 *  5. SHARED SELECTION CRITERIA — candidates are partitioned through
 *     lib/queue-waiting.ts (the SAME predicate the waiting list and stats
 *     counts use), so "the list says N waiting" and "claim says none" can
 *     never disagree.
 */
import { db } from '@blasti/db'
import { partitionWaiting, WAITING_CRITERIA_SELECT } from './queue-waiting'
import { recordSyncChange } from './sync-helpers'
import { withTxRetry } from './tx-retry'
import { recordServiceCompletion } from './duration-stats'
// Task 4-a — server-authoritative queue mutations land in the unified queue
// event stream (logs/_queue/<day>.ndjson). This lib is THE choke point for
// every call-next surface, so the claim lifecycle (claimed / contention /
// failed) is logged here ONCE — callers only pass the acting identity.
import { appendQueueEvent, type QueueEventIdentity } from './queue-event-log'
import { queueCalledClaimCopy } from './notification-copy'

export interface ClaimNextTicketParams {
  agencyId: string
  /** Counter to assign the ticket to (currentReservationId link). */
  counterId?: string | null
  /** Optional service filter — claims across all services when omitted. */
  serviceId?: string | null
  /** Authenticated staff id for the QUEUE_CALL audit row. */
  actorUserId?: string | null
  /** Caller identity for the queue event stream (who pressed call-next). */
  identity?: QueueEventIdentity | null
}

export interface ClaimCounts {
  waitingCount: number
  callableCount: number
  scheduledCount: number
}

export type ClaimNextTicketResult =
  | {
      ok: true
      reservation: Record<string, unknown>
      autoCompleted: { id: string; displayNumber: string }[]
      counts: ClaimCounts
    }
  | { ok: false; kind: 'NO_CALLABLE'; counts: ClaimCounts }
  | { ok: false; kind: 'CONFLICT'; counts: ClaimCounts }
  // 0.7.11 — س1-09 (audit): the queue-pause gate is now evaluated INSIDE the
  // claim transaction (previously every route read isPaused before the
  // transaction, so a pause landing between the read and the claim let one
  // ticket through a momentarily-paused queue).
  | { ok: false; kind: 'QUEUE_PAUSED'; counts: ClaimCounts }

/**
 * Claim the next callable ticket as ONE atomic, retried transaction.
 * Returns a discriminated result — callers map the kinds to their own
 * response shapes (the two call-next routes keep their legacy contracts).
 */
export async function claimNextTicket(
  params: ClaimNextTicketParams,
): Promise<ClaimNextTicketResult> {
  const result = await withTxRetry((tx) => claimNextTicketTx(tx, params))
  // ETA Engine v2.0 §2 — 0.7.00 RESTORE: feed the cloud duration learner at
  // the auto-complete site (service duration = called → auto-completed).
  // Fire-and-forget: a stats failure must never affect the claim result.
  if (result.ok && result.autoCompleted.length > 0) {
    void recordAutoCompletedDurations(params.agencyId, result.autoCompleted)
  }
  return result
}

interface AutoCompletedEntry {
  id: string
  displayNumber: string
  serviceId: string | null
  calledAt: Date | null
  completedAt: Date
  businessDefaultMinutes: number | null
}

/** Best-effort cloud learner feed for the auto-completed tickets. */
async function recordAutoCompletedDurations(
  agencyId: string,
  entries: AutoCompletedEntry[],
): Promise<void> {
  try {
    for (const entry of entries) {
      if (!entry.serviceId || !entry.calledAt) continue
      const durationMinutes = (entry.completedAt.getTime() - new Date(entry.calledAt).getTime()) / 60000
      if (!(durationMinutes > 0)) continue
      await recordServiceCompletion({
        agencyId,
        serviceId: entry.serviceId,
        staffId: null,
        businessDefaultMinutes: entry.businessDefaultMinutes ?? 10,
        durationMinutes,
        completedAt: entry.completedAt,
      })
    }
  } catch (error) {
    console.warn('[ETA-STATS] auto-complete feed failed:', error instanceof Error ? error.message : error)
  }
}

/** Transaction-body variant — reusable when composing larger transactions. */
export async function claimNextTicketTx(
  // Prisma interactive-transaction client (loosely typed to match the
  // codebase's route-level `tx: any` convention — the delegatee models are
  // validated by Prisma itself at runtime).
  tx: any,
  params: ClaimNextTicketParams,
): Promise<ClaimNextTicketResult> {
  const { agencyId, counterId, serviceId, actorUserId } = params

  // ── 0.7.11 — س1-09 (audit): the pause gate INSIDE the transaction ──
  // Routes previously checked isPaused BEFORE calling this function, so a
  // pause committed between that read and the claim let exactly one ticket
  // through a momentarily-paused queue. Reading the setting here makes the
  // pause atomic with the claim (an empty counts payload — no candidates
  // were inspected).
  const pauseSettings = (await (tx as any).queueSettings.findFirst({
    where: { agencyId },
    select: { isPaused: true },
  })) as { isPaused: boolean } | null
  if (pauseSettings?.isPaused) {
    return { ok: false, kind: 'QUEUE_PAUSED' as const, counts: { waitingCount: 0, callableCount: 0, scheduledCount: 0 } }
  }

  // ── Auto-complete the PREVIOUS customer for THIS counter only ──
  // Scoping to counterId keeps multiple receptions serving simultaneously.
  const autoCompleted: AutoCompletedEntry[] = []
  if (counterId) {
    const counterCalled = (await tx.reservation.findMany({
      where: { counterId, status: { in: ['CALLED', 'SERVING'] } },
      select: { id: true, displayNumber: true, calledAt: true, serviceId: true },
    })) as { id: string; displayNumber: string; calledAt: Date | null; serviceId: string | null }[]
    // Business defaults for the hard-bounds gate (owner-set per-service durations).
    const serviceIds = [...new Set(counterCalled.map((r) => r.serviceId).filter(Boolean))] as string[]
    const serviceDurations = serviceIds.length
      ? await (tx as any).service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, durationMinutes: true } })
      : []
    const durationById = new Map(serviceDurations.map((s: { id: string; durationMinutes: number | null }) => [s.id, s.durationMinutes]))
    const completedAt = new Date()
    for (const called of counterCalled) {
      await tx.reservation.update({
        where: { id: called.id },
        data: { status: 'COMPLETED', completedAt },
      })
      await recordSyncChange({ tx, agencyId, model: 'Reservation', recordId: called.id, operation: 'update' })
      await (tx as any).auditLog.create({
        data: {
          action: 'QUEUE_AUTO_COMPLETE',
          entityType: 'RESERVATION',
          entityId: called.id,
          details: JSON.stringify({
            displayNumber: called.displayNumber,
            agencyId,
            counterId,
            reason: 'Auto-completed when counter called next customer',
          }),
        },
      })
      autoCompleted.push({
        id: called.id,
        displayNumber: called.displayNumber,
        serviceId: called.serviceId ?? null,
        calledAt: called.calledAt,
        completedAt,
        businessDefaultMinutes: called.serviceId ? durationById.get(called.serviceId) ?? null : null,
      })
      // Task 4-a — the implicit auto-complete is an authoritative mutation:
      // log it (service duration = called → auto-completed) so the ticket
      // timeline never shows a gap between CALLED and the next claim.
      appendQueueEvent({
        event: 'ticket_completed',
        message: `Auto-completed ${called.displayNumber} when the counter called next`,
        level: 'info',
        identity: params.identity ?? undefined,
        origin: 'server',
        platform: 'server',
        agencyId,
        counterId,
        ticketId: called.id,
        ticketNumber: called.displayNumber,
        status: 'COMPLETED',
        serviceMs: called.calledAt ? Date.now() - new Date(called.calledAt).getTime() : undefined,
      })
    }
  }

  // ── Shared callable criteria (list/stats/claim can never disagree) ──
  // r21-7 — QUEUE SEMANTICS (counter service-assignment model):
  //
  //   1. A counter WITH assigned services (CounterService binding) serves ONLY
  //      customers wanting THOSE services — each service has ONE queue managed
  //      by all counters serving it (ordering is global priority+queueNumber).
  //   2. A service bound to any ACTIVE counter of the agency can NOT be served
  //      by any other counter (agency-wide exclusivity).
  //   3. A counter with NO assigned services serves only the FREE services
  //      (assigned to no counter) — the shared free pool.
  //
  // The agency-wide bound set is computed ONCE per claim; the candidate
  // `where` below is scoped accordingly. Callers WITHOUT a counter (owner
  // flows) also see only the free pool.
  const agencyBoundRows = (await (tx as any).counterService.findMany({
    where: { counter: { branch: { agencyId }, isActive: true } },
    select: { serviceId: true },
  })) as { serviceId: string }[]
  const agencyBoundServiceIds = [...new Set(agencyBoundRows.map((b) => b.serviceId))]

  // THIS counter's own binding (empty = free-pool counter).
  let boundServiceIds: string[] | null = null
  if (counterId) {
    const boundRows = (await (tx as any).counterService.findMany({
      where: { counterId },
      select: { serviceId: true },
    })) as { serviceId: string }[]
    if (boundRows.length > 0) boundServiceIds = boundRows.map((b) => b.serviceId)
  }

  // Explicit serviceId filter interplay with the binding scoping:
  //   bound counter  + foreign serviceId → nothing to call for this desk.
  //   free counter   + bound serviceId   → that service belongs to another desk.
  if (serviceId) {
    if (boundServiceIds) {
      if (!boundServiceIds.includes(serviceId)) {
        appendQueueEvent({
          event: 'claim_failed',
          message: 'Call-next found no callable ticket — service is not bound to this counter',
          level: 'warn',
          identity: params.identity ?? undefined,
          origin: 'server',
          platform: 'server',
          agencyId,
          serviceId,
          counterId,
          data: { scope: 'counter-binding' },
        })
        return { ok: false, kind: 'NO_CALLABLE', counts: { waitingCount: 0, callableCount: 0, scheduledCount: 0 } }
      }
    } else if (agencyBoundServiceIds.includes(serviceId)) {
      appendQueueEvent({
        event: 'claim_failed',
        message: 'Call-next found no callable ticket — service is bound to another counter',
        level: 'warn',
        identity: params.identity ?? undefined,
        origin: 'server',
        platform: 'server',
        agencyId,
        serviceId,
        counterId,
        data: { scope: 'agency-binding' },
      })
      return { ok: false, kind: 'NO_CALLABLE', counts: { waitingCount: 0, callableCount: 0, scheduledCount: 0 } }
    }
  }

  // Candidate scope: bound counter → its services; free/unset counter → the
  // agency free pool (services bound to NO active counter).
  const candidateServiceScope = boundServiceIds
    ? { serviceId: { in: boundServiceIds } }
    : { serviceId: { notIn: agencyBoundServiceIds } }

  // P2-10 — ordering is (service priority DESC, queueNumber ASC): higher
  // priority services are called first, FIFO within the same priority. The
  // staff waiting list (GET /agency/queue) uses the SAME orderBy so
  // nextCallableId and the actual claim can never disagree.
  const waiting = (await tx.reservation.findMany({
    where: {
      agencyId,
      status: 'WAITING',
      ...(serviceId ? { serviceId } : candidateServiceScope),
    },
    orderBy: [
      { service: { priority: 'desc' } },
      { queueNumber: 'asc' },
    ],
    select: WAITING_CRITERIA_SELECT,
  })) as Parameters<typeof partitionWaiting>[0]

  const { callable, scheduled } = partitionWaiting(waiting)
  const counts: ClaimCounts = {
    waitingCount: waiting.length,
    callableCount: callable.length,
    scheduledCount: scheduled.length,
  }

  if (callable.length === 0) {
    // Task 4-a — "empty queue claim" is a logged failure outcome: staff pressed
    // call-next and nothing was callable. Distinguish scheduled-only queues
    // (tickets booked for later) from a genuinely empty queue.
    appendQueueEvent({
      event: 'claim_failed',
      message: scheduled.length > 0
        ? `Call-next found no callable ticket — ${scheduled.length} waiting booked for a later time`
        : 'Call-next found no callable ticket',
      level: 'warn',
      identity: params.identity ?? undefined,
      origin: 'server',
      platform: 'server',
      agencyId,
      serviceId: serviceId ?? null,
      counterId,
      data: { waitingCount: waiting.length, callableCount: 0, scheduledCount: scheduled.length },
    })
    // 0.8.10 fix: clear Counter.currentReservationId when returning NO_CALLABLE
    // after auto-completing the prior ticket so the counter isn't left pointing
    // to a COMPLETED row.
    if (counterId && autoCompleted.length > 0) {
      await (tx as any).counter.updateMany({
        where: { id: counterId },
        data: { currentReservationId: null },
      }).catch(() => {})
    }
    return { ok: false, kind: 'NO_CALLABLE', counts }
  }

  // ── OCC claim loop: first candidate whose WAITING row we atomically win ──
  // Task 4-a — every candidate taken by a concurrent desk mid-transaction is
  // claim contention; the count is reported once per claim (below).
  let candidatesLost = 0
  for (const cand of callable) {
    const occ = await tx.reservation.updateMany({
      where: { id: cand.id, status: 'WAITING' },
      data: {
        status: 'CALLED',
        calledAt: new Date(),
        ...(counterId ? { counterId } : {}),
      },
    })
    if (occ.count === 0) {
      // Another desk/cron won THIS ticket between our read and our write —
      // DB-level mutual exclusion held; advance to the next candidate.
      candidatesLost++
      continue
    }

    const claimed = (await tx.reservation.findUnique({
      where: { id: cand.id },
      include: {
        agency: { select: { id: true, name: true, nameFr: true, nameAr: true } },
        service: { select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
        user: { select: { id: true, username: true, fullName: true, language: true, phoneNumber: true, fcmToken: true } },
        // r21-7 — counter identity rides on the claim so every customer-facing
        // surface can say "go to counter X".
        counter: { select: { id: true, name: true, number: true, nameAr: true, nameFr: true } },
      },
    })) as Record<string, any> | null
    if (!claimed) continue // vanished mid-transaction (defensive) — next candidate

    await recordSyncChange({ tx, agencyId, model: 'Reservation', recordId: claimed.id, operation: 'update' })

    // Link the ticket to the counter as the active serving one.
    if (counterId) {
      await (tx as any).counter.update({
        where: { id: counterId },
        data: { currentReservationId: claimed.id },
      })
      await recordSyncChange({ tx, agencyId, model: 'Counter', recordId: counterId, operation: 'update' })
    }

    // Keep every surface on the same "now serving" number.
    const queueSettingsRow = await (tx as any).queueSettings.findFirst({ where: { agencyId } })
    if (queueSettingsRow) {
      await (tx as any).queueSettings.update({
        where: { id: queueSettingsRow.id },
        data: { currentServingNumber: claimed.queueNumber },
      })
      await recordSyncChange({ tx, agencyId, model: 'QueueSettings', recordId: queueSettingsRow.id, operation: 'update' })
    }

    // Customer notification (registered users only — walk-ins have none).
    // r21-7 — the QUEUE_CALLED text gains the counter pointer ONLY when the
    // claiming counter is known: "اذهب إلى الشباك: X".
    if (claimed.userId) {
      const counterLabel = claimed.counter?.name || (claimed.counter ? `#${claimed.counter.number}` : null)
      // 0.7.14 — trilingual copy (ar|fr|en) with the counter pointer (r21-7).
      const claimCopy = queueCalledClaimCopy(claimed.displayNumber, counterLabel)
      const notif = await (tx as any).notification.create({
        data: {
          userId: claimed.userId,
          type: 'QUEUE_CALLED',
          title: claimCopy.title,
          message: claimCopy.message,
        },
      })
      await recordSyncChange({ tx, agencyId, model: 'Notification', recordId: notif.id, operation: 'create' })
    }

    await (tx as any).auditLog.create({
      data: {
        userId: actorUserId || claimed.userId || null,
        action: 'QUEUE_CALL',
        entityType: 'RESERVATION',
        entityId: claimed.id,
        details: JSON.stringify({
          displayNumber: claimed.displayNumber,
          agencyId,
          serviceId: claimed.serviceId,
          isWalkIn: claimed.isWalkIn || false,
          walkInCustomerName: claimed.walkInCustomerName || null,
          counterId: counterId || null,
        }),
      },
    })

    // Task 4-a — ONE queue-event-stream line per claim (both call-next
    // surfaces share this lib, so the emission cannot drift between them).
    // waitMs = joinedAt → now (Reservation has NO createdAt column — Task 24).
    const claimCounterLabel = claimed.counter?.name
      ? `Counter ${claimed.counter.name}`
      : claimed.counter ? `Counter #${claimed.counter.number}` : 'counter'
    const staffLabel = params.identity?.username ? ` (${params.identity.username})` : ''
    appendQueueEvent({
      event: 'ticket_claimed',
      message: `Call-next: ${claimed.displayNumber} assigned to ${claimCounterLabel}${staffLabel}`,
      level: candidatesLost > 0 ? 'warn' : 'info',
      identity: params.identity ?? undefined,
      origin: 'server',
      platform: 'server',
      agencyId,
      serviceId: claimed.serviceId,
      serviceName: claimed.service?.name ?? null,
      counterId: counterId ?? claimed.counterId ?? null,
      counterName: claimed.counter?.name ?? null,
      ticketId: claimed.id,
      ticketNumber: claimed.displayNumber,
      source: claimed.isWalkIn ? 'walkin' : 'online',
      status: 'CALLED',
      waitMs: claimed.joinedAt ? Date.now() - new Date(claimed.joinedAt).getTime() : undefined,
      data: candidatesLost > 0 ? { candidatesLost } : undefined,
    })
    if (candidatesLost > 0) {
      appendQueueEvent({
        event: 'claim_contention',
        message: `Call-next contention: ${candidatesLost} ticket(s) taken by concurrent desks — next candidate claimed`,
        level: 'warn',
        identity: params.identity ?? undefined,
        origin: 'server',
        platform: 'server',
        agencyId,
        counterId,
        ticketId: claimed.id,
        ticketNumber: claimed.displayNumber,
        data: { candidatesLost },
      })
    }

    return { ok: true, reservation: claimed, autoCompleted, counts }
  }

  // Every callable candidate was taken by a concurrent claimant between our
  // read and our write. Surface CONFLICT so the caller can retry cleanly —
  // falling back to any local state here could double-call a ticket.
  if (candidatesLost > 0) {
    appendQueueEvent({
      event: 'claim_contention',
      message: `Call-next contention: ${candidatesLost} callable ticket(s) taken by concurrent desks — caller must retry`,
      level: 'warn',
      identity: params.identity ?? undefined,
      origin: 'server',
      platform: 'server',
      agencyId,
      serviceId: serviceId ?? null,
      counterId,
      data: { candidatesLost, callableCount: counts.callableCount },
    })
  }
  return { ok: false, kind: 'CONFLICT', counts }
}
