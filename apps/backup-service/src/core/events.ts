import fs from 'node:fs'
import path from 'node:path'
import type { Clock } from './clock'
import type { EventLevel, VaultEvent } from './types'

export type EventSink = (event: VaultEvent) => void

/**
 * Central event bus: every meaningful action lands here (audit trail,
 * monitoring, admin panel feed). Mirrors to <dataDir>/events.jsonl for
 * crash-safe auditability (spec 10.9) and is persisted in the meta store.
 */
export class EventBus {
  private sinks: EventSink[] = []
  constructor(
    private clock: Clock,
    private jsonlFile: string | null = null,
    private minLevel: EventLevel = 'debug',
  ) {}

  on(sink: EventSink): void {
    this.sinks.push(sink)
  }

  private static LEVEL_ORDER: Record<EventLevel, number> = {
    debug: 0,
    info: 1,
    audit: 1,
    warn: 2,
    error: 3,
  }

  emit(level: EventLevel, scope: string, code: string, message: string, data?: Record<string, unknown>): void {
    const event: VaultEvent = {
      at: this.clock.now().toISOString(),
      level,
      scope,
      code,
      message,
      data: data ? JSON.parse(JSON.stringify(data)) : undefined,
    }
    if (EventBus.LEVEL_ORDER[level] < EventBus.LEVEL_ORDER[this.minLevel]) return
    if (this.jsonlFile) {
      try {
        fs.mkdirSync(path.dirname(this.jsonlFile), { recursive: true })
        fs.appendFileSync(this.jsonlFile, JSON.stringify(event) + '\n')
      } catch {
        /* jsonl mirror must never break the flow */
      }
    }
    for (const sink of this.sinks) {
      try {
        sink(event)
      } catch {
        /* sink errors never crash the emitter */
      }
    }
  }

  info(scope: string, code: string, message: string, data?: Record<string, unknown>): void {
    this.emit('info', scope, code, message, data)
  }
  warn(scope: string, code: string, message: string, data?: Record<string, unknown>): void {
    this.emit('warn', scope, code, message, data)
  }
  error(scope: string, code: string, message: string, data?: Record<string, unknown>): void {
    this.emit('error', scope, code, message, data)
  }
  audit(scope: string, code: string, message: string, data?: Record<string, unknown>): void {
    this.emit('audit', scope, code, message, data)
  }
  debug(scope: string, code: string, message: string, data?: Record<string, unknown>): void {
    this.emit('debug', scope, code, message, data)
  }
}
