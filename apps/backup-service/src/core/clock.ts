/**
 * Clock abstraction. The orchestrator, scheduler and retention read time
 * ONLY through the injected clock so the month-long e2e simulation can run
 * on an accelerated virtual clock while every timestamp stays consistent.
 */
export interface Clock {
  now(): Date
}

export class RealClock implements Clock {
  now(): Date {
    return new Date()
  }
}

export class VirtualClock implements Clock {
  private current: number
  /** real ms consumed while advancing 1 virtual ms (acceleration factor) */
  constructor(startIso?: string, readonly timeScale = 1) {
    this.current = startIso ? Date.parse(startIso) : Date.now()
  }
  now(): Date {
    return new Date(this.current)
  }
  set(iso: string | number): void {
    this.current = typeof iso === 'number' ? iso : Date.parse(iso)
  }
  advanceMs(ms: number): void {
    this.current += ms
  }
  advanceHours(h: number): void {
    this.current += Math.round(h * 3600_000)
  }
  advanceDays(d: number): void {
    this.current += Math.round(d * 86_400_000)
  }
  /** virtual ms -> real ms at the configured acceleration */
  toRealMs(virtualMs: number): number {
    return virtualMs / this.timeScale
  }
}
