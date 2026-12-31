/**
 * Download Engine (0.7.20) — the integrated download & update delivery governor.
 * ─────────────────────────────────────────────────────────────────────────────
 * ONE engine now governs every binary byte this server serves: full
 * installers (web landing + desktop updater), delta patches (desktop hops +
 * Android APK hops), every platform — EXCEPT the Play-store AAB, which never
 * reaches this code at all (Google Play serves the bundle and builds its own
 * device-targeted deltas; 'android-bundle' activations never route through
 * the download routes — unchanged by design).
 *
 * WHY IT EXISTS (0.7.20 field complaints):
 *   • "the full installer from the web eats the entire line, but delta
 *     patches crawl" — historically every response raced for bandwidth with
 *     no arbitration at all; whoever opened more connections won. Small
 *     patches lost the race against 155 MB installers exactly when the VPS
 *     was busiest.
 *   • "manage the available download speed across the number of ACTIVE
 *     downloads" — this module is that manager.
 *
 * DESIGN (fair-share token-bucket governor):
 *
 *   SESSION = one user's update/download operation. Keyed by
 *             (clientKey, x-blasti-dl-session) — the client header groups
 *             the SEVERAL parallel Range streams one operation opens (3
 *             desktop installer parts, ≤6 desktop delta parts, 4 Android
 *             patch parts) into a SINGLE session, so parallelism inside one
 *             client can never buy that client more than its fair share.
 *             The clientKey (X-Forwarded-For → X-Real-IP → socket addr) is
 *             part of the key, so a forged header can only merge the
 *             forger's OWN streams — never steal another client's session.
 *
 *   STREAM  = one HTTP response serving bytes (a Range part or a whole
 *             download). Rate = sessionShare / activeStreams(session).
 *
 *   MODE    quiet  — fewer than STEADY_SESSIONS active sessions: pacing is
 *                    DISABLED and responses stream through the zero-copy
 *                    Bun file slice at full line speed (exactly the current
 *                    fast path; nothing regresses when the server is idle).
 *           governed — at or above the threshold: the total budget
 *                    (BLASTI_DL_TOTAL_MBPS) is split across active sessions
 *                    WEIGHTED (mandatory update 2.0 > delta patch 1.5 >
 *                    plain installer 1.0), clamped to a per-session floor
 *                    (nobody starves) and cap (one client never hogs).
 *
 *   OVERLOAD — above MAX_SESSIONS/MAX_STREAMS the engine answers 429 +
 *              Retry-After instead of admitting a session that would
 *              degrade everyone; thresholds are deliberately far above real
 *              traffic (flash-crowd guard, not a normal-day limit).
 *
 *   LIFECYCLE — every stream registers on first admission and MUST end via
 *              endStream (finally + stream cancel callback, both
 *              idempotent). A janitor interval drops sessions whose streams
 *              went silent (aborted sockets that never hit finally) so
 *              bandwidth accounting can never leak.
 *
 * SECURITY NOTE: this module touches NO auth, NO upload validation and NO
 * client data — it only meters and paces responses of the already-public
 * download routes. Range/206/ETag/304 semantics upstream are untouched.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'

export type DownloadKind = 'installer' | 'delta'

export interface DownloadClass {
  kind: DownloadKind
  /** platform of the served artifact ('windows', 'android', …). */
  platform: string
  /** isMandatory flag of the target AppVersion — weighted higher. */
  mandatory: boolean
  /** best-effort expected size (Content-Length); 0 when unknown. */
  totalBytes: number
}

interface GovConfig {
  /** Physical/VPS link speed in Mbps (default 1000 for 1 Gbps National Node). */
  linkMbps: number
  /** TOTAL budget in Mbps (explicit override or dynamic from linkMbps). */
  totalMbps: number
  /** Legacy session-count fallback threshold (only used when NIC sampler is unavailable). */
  steadySessions: number
  /** Trigger governed mode when live server TX >= this % of linkMbps (default 75). */
  pressureHighPct: number
  /** Release back to quiet mode when live server TX < this % for 5s (default 60). */
  pressureLowPct: number
  /** Event-loop lag ceiling (ms) above which governed pacing engages (default 80). */
  lagThresholdMs: number
  /** per-session floor/cap in Mbps while governed. */
  floorMbps: number
  capMbps: number
  maxSessions: number
  maxStreams: number
  /** force governed mode even with one session (env BLASTI_DL_GOVERN=1). */
  forcedGovern: boolean
  engineOff: boolean
}

const MB = 1024 * 1024
const MBPS_TO_BPS = 125_000 // 1 Mbps = 125,000 bytes/sec

function loadConfig(): GovConfig {
  const num = (v: string | undefined, d: number) => {
    const raw = String(v ?? '').trim()
    if (!raw) return d
    const n = Number(raw)
    return Number.isFinite(n) && n >= 0 ? n : d
  }
  const linkMbps = num(process.env.BLASTI_DL_LINK_MBPS, 1000) || 1000
  const explicitBudget = num(process.env.BLASTI_DL_TOTAL_MBPS, 0)
  return {
    linkMbps,
    totalMbps: explicitBudget > 0 ? explicitBudget : Math.round(linkMbps * 0.92),
    steadySessions: num(process.env.BLASTI_DL_STEADY_SESSIONS, 8),
    pressureHighPct: num(process.env.BLASTI_DL_PRESSURE_HIGH_PCT, 75),
    pressureLowPct: num(process.env.BLASTI_DL_PRESSURE_LOW_PCT, 60),
    lagThresholdMs: num(process.env.BLASTI_DL_LAG_MS, 80),
    floorMbps: num(process.env.BLASTI_DL_FLOOR_MBPS, 2),
    capMbps: num(process.env.BLASTI_DL_CAP_MBPS, 0), // 0 = unlimited per session cap
    maxSessions: num(process.env.BLASTI_DL_MAX_SESSIONS, 128),
    maxStreams: num(process.env.BLASTI_DL_MAX_STREAMS, 256),
    forcedGovern: String(process.env.BLASTI_DL_GOVERN || '').trim() === '1',
    engineOff: String(process.env.BLASTI_DL_ENGINE || '').trim() === '0',
  }
}

/** Read total non-loopback TX bytes from Linux /proc/net/dev (zero-overhead). */
function readLinuxNicTxBytes(): number | null {
  if (process.platform !== 'linux') return null
  try {
    const raw = fs.readFileSync('/proc/net/dev', 'utf8')
    let total = 0
    let found = false
    for (const line of raw.split('\n')) {
      const idx = line.indexOf(':')
      if (idx < 0) continue
      const iface = line.slice(0, idx).trim()
      if (!iface || iface === 'lo' || iface.startsWith('docker') || iface.startsWith('br-') || iface.startsWith('veth')) continue
      const cols = line.slice(idx + 1).trim().split(/\s+/)
      // Column 8 (0-indexed) in /proc/net/dev after ':' is TX bytes
      const tx = Number(cols[8])
      if (Number.isFinite(tx) && tx >= 0) {
        total += tx
        found = true
      }
    }
    return found ? total : null
  } catch {
    return null
  }
}

interface DownloadStream {
  id: string
  startedAt: number
  lastByteAt: number
  bytesOut: number
  ended: boolean
}

interface DownloadSession {
  key: string
  clientKey: string
  sessionId: string
  firstSeen: number
  lastByteAt: number
  /** weight of the most privileged stream in this session. */
  weight: number
  kind: DownloadKind
  platform: string
  mandatory: boolean
  totalBytes: number
  bytesOut: number
  /** rolling 2s consumed bytes for work-conserving water-filling redistribution */
  recentBytes: number
  recentWindowAt: number
  actualBps: number
  streams: Map<string, DownloadStream>
  /** smooth mm rate used by the last take() — metrics only. */
  rateBps: number
}

/** Weight of a session in the fair-share split. */
function sessionWeight(c: DownloadClass): number {
  if (c.mandatory) return 2.0 // boot-blocker update — first in line
  if (c.kind === 'delta') return 1.5 // small, time-critical, server-cheap
  return 1.0
}

class DownloadEngine {
  cfg: GovConfig
  sessions = new Map<string, DownloadSession>()
  /** janitor */
  private janitor: ReturnType<typeof setInterval> | null = null
  /** 1s live NIC TX & event-loop lag sampler */
  private sampler: ReturnType<typeof setInterval> | null = null
  private lastNicTxBytes: number | null = null
  private lastNicSampleAt = 0
  private lastLagTickAt = 0
  private dlBytesSinceSample = 0
  private liveTxMbps = 0
  private downloadTxMbps = 0
  private otherTrafficMbps = 0
  private eventLoopLagMs = 0
  private pressureActive = false
  private lowPressureSince = 0
  private nicTelemetryAvailable = false
  /** live counters */
  private bytesToday = 0
  private bytesTodayDay = new Date().toISOString().slice(0, 10)
  /** last 24 hourly buckets (rolling, in-memory) */
  private hourly: number[] = new Array(24).fill(0)
  private currentHour = new Date().getUTCHours()
  private startedAt = Date.now()

  constructor() {
    this.cfg = loadConfig()
    this.startJanitor()
    this.startTelemetrySampler()
  }

  private startTelemetrySampler() {
    if (this.sampler) return
    const initialTx = readLinuxNicTxBytes()
    if (initialTx !== null) {
      this.nicTelemetryAvailable = true
      this.lastNicTxBytes = initialTx
      this.lastNicSampleAt = Date.now()
    }
    this.lastLagTickAt = Date.now()
    this.sampler = setInterval(() => {
      try {
        const now = Date.now()
        // Measure event-loop lag (1000ms expected interval)
        const lag = Math.max(0, (now - this.lastLagTickAt) - 1000)
        this.lastLagTickAt = now
        this.eventLoopLagMs = this.eventLoopLagMs === 0 ? lag : (this.eventLoopLagMs * 0.6 + lag * 0.4)

        const elapsedSec = Math.max(0.25, (now - (this.lastNicSampleAt || now - 1000)) / 1000)
        const dlMbps = (this.dlBytesSinceSample / elapsedSec) / MBPS_TO_BPS
        this.dlBytesSinceSample = 0
        this.downloadTxMbps = this.downloadTxMbps * 0.5 + dlMbps * 0.5

        const txNow = readLinuxNicTxBytes()
        if (txNow !== null && this.lastNicTxBytes !== null && txNow >= this.lastNicTxBytes) {
          this.nicTelemetryAvailable = true
          const totalMbps = ((txNow - this.lastNicTxBytes) / elapsedSec) / MBPS_TO_BPS
          this.liveTxMbps = this.liveTxMbps * 0.5 + totalMbps * 0.5
          this.otherTrafficMbps = Math.max(0, this.liveTxMbps - this.downloadTxMbps)
        } else if (txNow === null) {
          // Non-Linux fallback: approximate from download bytes
          this.liveTxMbps = this.downloadTxMbps
          this.otherTrafficMbps = 0
        }
        if (txNow !== null) {
          this.lastNicTxBytes = txNow
          this.lastNicSampleAt = now
        }

        // Hysteresis pressure state: engage >= 75% link OR lag >= 80ms; release < 60% for 5s
        const highMbps = (this.cfg.linkMbps * this.cfg.pressureHighPct) / 100
        const lowMbps = (this.cfg.linkMbps * this.cfg.pressureLowPct) / 100
        if (this.liveTxMbps >= highMbps || this.eventLoopLagMs >= this.cfg.lagThresholdMs) {
          this.pressureActive = true
          this.lowPressureSince = 0
        } else if (this.pressureActive) {
          if (this.liveTxMbps < lowMbps && this.eventLoopLagMs < this.cfg.lagThresholdMs * 0.6) {
            if (!this.lowPressureSince) this.lowPressureSince = now
            else if (now - this.lowPressureSince >= 5000) {
              this.pressureActive = false
              this.lowPressureSince = 0
            }
          } else {
            this.lowPressureSince = 0
          }
        }
      } catch { /* sampler must never throw */ }
    }, 1000)
    const anySampler = this.sampler as unknown as { unref?: () => void }
    if (typeof anySampler.unref === 'function') anySampler.unref()
  }

  /** Available download budget (Mbps) right now, reserving headroom for API/Socket.IO. */
  availableDownloadMbps(): number {
    const usableLink = Math.min(this.cfg.totalMbps, this.cfg.linkMbps * 0.92)
    const afterOther = usableLink - this.otherTrafficMbps
    return Math.max(this.cfg.floorMbps * Math.max(1, this.sessions.size), afterOther)
  }

  private startJanitor() {
    if (this.janitor) return
    this.janitor = setInterval(() => {
      try { this.reap() } catch { /* janitor must never throw */ }
    }, 15_000)
    // Bun/Node interval keeps the loop alive only while the server lives —
    // unref so a graceful shutdown is never blocked by the janitor.
    const anyInterval = this.janitor as unknown as { unref?: () => void }
    if (typeof anyInterval.unref === 'function') anyInterval.unref()
  }

  /** Drop sessions whose every stream went silent (aborted sockets). */
  private reap() {
    const now = Date.now()
    for (const [key, s] of this.sessions) {
      let live = 0
      for (const [sid, st] of s.streams) {
        if (st.ended) {
          s.streams.delete(sid)
          continue
        }
        // A stream serving no bytes for 90s is a dead socket (a healthy
        // governed stream re-arms its bucket well under 1s; quiet streams
        // finish or get cancelled long before that).
        if (now - st.lastByteAt > 90_000) {
          s.streams.delete(sid)
          continue
        }
        live += 1
      }
      if (live === 0) {
        this.sessions.delete(key)
      } else {
        s.lastByteAt = Math.max(...[...s.streams.values()].map((x) => x.lastByteAt))
      }
    }
  }

  private bumpHourly(bytes: number) {
    const now = new Date()
    const day = now.toISOString().slice(0, 10)
    if (day !== this.bytesTodayDay) {
      this.bytesTodayDay = day
      this.bytesToday = 0
    }
    const h = now.getUTCHours()
    if (h !== this.currentHour) {
      // roll: shift buckets by the hour delta
      const shift = (h - this.currentHour + 24) % 24
      for (let i = 0; i < shift; i++) {
        this.hourly.shift()
        this.hourly.push(0)
      }
      this.currentHour = h
    }
    this.bytesToday += bytes
    this.hourly[23] += bytes
  }

  /**
   * Admit a stream. Returns an admission object; `admitted: false` carries
   * the HTTP status the route must answer (429) with a Retry-After hint.
   */
  admit(c: DownloadClass, clientKey: string, clientSessionId: string): Admission {
    if (this.cfg.engineOff) {
      return { admitted: true, engine: 'off', sessionKey: '', streamId: '', pacing: async () => 0 }
    }
    const sid = String(clientSessionId || '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64) || crypto.randomUUID()
    const key = `${clientKey}|${sid}`
    const activeStreams = this.countStreams()
    if (activeStreams >= this.cfg.maxStreams || (this.sessions.size >= this.cfg.maxSessions && !this.sessions.has(key))) {
      return { admitted: false, engine: 'busy', sessionKey: key, streamId: '', retryAfter: 4 }
    }
    const now = Date.now()
    let s = this.sessions.get(key)
    if (!s) {
      s = {
        key,
        clientKey,
        sessionId: sid,
        firstSeen: now,
        lastByteAt: now,
        weight: sessionWeight(c),
        kind: c.kind,
        platform: c.platform,
        mandatory: c.mandatory,
        totalBytes: c.totalBytes,
        bytesOut: 0,
        recentBytes: 0,
        recentWindowAt: now,
        actualBps: 0,
        streams: new Map(),
        rateBps: 0,
      }
      this.sessions.set(key, s)
    } else {
      // Same operation — keep the highest privilege seen in the session.
      s.weight = Math.max(s.weight, sessionWeight(c))
      s.mandatory = s.mandatory || c.mandatory
      if (c.totalBytes > 0) s.totalBytes = c.totalBytes
    }
    const streamId = crypto.randomUUID()
    s.streams.set(streamId, { id: streamId, startedAt: now, lastByteAt: now, bytesOut: 0, ended: false })
    return { admitted: true, engine: 'on', sessionKey: key, streamId, pacing: (bytes) => this.take(s as DownloadSession, streamId, bytes) }
  }

  endStream(sessionKey: string, streamId: string) {
    if (!sessionKey || !streamId) return
    const s = this.sessions.get(sessionKey)
    if (!s) return
    const st = s.streams.get(streamId)
    if (!st) return
    st.ended = true
    s.streams.delete(streamId)
    if (s.streams.size === 0) this.sessions.delete(sessionKey)
  }

  private countStreams(): number {
    let n = 0
    for (const s of this.sessions.values()) n += s.streams.size
    return n
  }

  /**
   * Work-conserving weighted water-filling fair-share split.
   * Slow sessions that cannot consume their full weighted share are clamped
   * slightly above their measured consumption, and their unused surplus is
   * redistributed proportionally to high-speed sessions so 0 Mbps is wasted.
   */
  shares(): Map<string, number> {
    const out = new Map<string, number>()
    const budgetBps = this.availableDownloadMbps() * MBPS_TO_BPS
    const floorBps = this.cfg.floorMbps * MBPS_TO_BPS
    const capBps = this.cfg.capMbps > 0 ? this.cfg.capMbps * MBPS_TO_BPS : Infinity
    const now = Date.now()

    const active = [...this.sessions.values()]
    if (active.length === 0) return out

    // Compute remaining budget & unconstrained set iteratively (max 3 passes).
    const remaining = new Set<DownloadSession>(active)
    let remBudget = budgetBps

    for (let pass = 0; pass < 3 && remaining.size > 0; pass++) {
      let wsum = 0
      for (const s of remaining) wsum += s.weight
      let redistributed = false
      for (const s of [...remaining]) {
        const rawShare = wsum > 0 ? (remBudget * s.weight) / wsum : remBudget
        // After 2s warmup, if a session's measured consumption is below 85%
        // of its weighted share, it's client-limited — give it 1.25× headroom
        // and return the unused surplus to faster sessions.
        const warmedUp = (now - s.firstSeen) >= 2000 && s.actualBps > 0
        const demandCap = warmedUp && s.actualBps < rawShare * 0.85
          ? Math.max(floorBps, Math.min(capBps, s.actualBps * 1.25))
          : capBps
        if (rawShare > demandCap) {
          out.set(s.key, demandCap)
          remBudget = Math.max(0, remBudget - demandCap)
          remaining.delete(s)
          redistributed = true
        }
      }
      if (!redistributed) {
        for (const s of remaining) {
          const share = Math.max(floorBps, Math.min(capBps, wsum > 0 ? (remBudget * s.weight) / wsum : remBudget))
          out.set(s.key, share)
        }
        break
      }
    }
    return out
  }

  /**
   * Reserve `bytes` out of the stream's bucket; resolve after the pacing
   * delay this reservation costs. Returns 0 immediately whenever pacing is
   * disabled (quiet mode / engine off / under threshold) — the caller
   * streams untouched, zero overhead.
   *
   * The share is re-read on EVERY take, so a session joining (or leaving)
   * takes effect within one chunk — that is the "distribute the available
   * speed across the number of ACTIVE downloads" requirement, live.
   */
  private async take(s: DownloadSession, streamId: string, bytes: number): Promise<number> {
    const governed = this.isGoverned()
    if (!governed) {
      s.rateBps = 0
      return 0
    }
    const shares = this.shares()
    const sessionShare = shares.get(s.key) ?? this.cfg.floorMbps * MBPS_TO_BPS
    const perStream = Math.max(sessionShare / Math.max(1, s.streams.size), 256 * 1024)
    s.rateBps = perStream
    const now = Date.now()
    const st = s.streams.get(streamId)
    if (st) {
      st.bytesOut += bytes
      st.lastByteAt = now
      s.bytesOut += bytes
      s.recentBytes += bytes
      const dt = (now - s.recentWindowAt) / 1000
      if (dt >= 1.5) {
        const instantBps = s.recentBytes / dt
        s.actualBps = s.actualBps === 0 ? instantBps : (s.actualBps * 0.4 + instantBps * 0.6)
        s.recentBytes = 0
        s.recentWindowAt = now
      }
    }
    // Token-bucket pacing: sleep the exact delay the chunk costs at the
    // CURRENT share, re-reading the share every ≤250 ms slice — a download
    // joining mid-chunk throttles incumbents within one chunk, and the
    // sleep loop never blocks the event loop.
    const budgetMs = (bytes / perStream) * 1000
    let waited = 0
    while (waited < budgetMs) {
      const slice = Math.min(budgetMs - waited, 250)
      await new Promise((r) => setTimeout(r, slice))
      waited += slice
      if (!this.isGoverned()) break // load vanished mid-sleep → release immediately
    }
    return waited
  }

  /**
   * Governed mode engages ONLY on actual link saturation (liveTxMbps >= 75%
   * of linkMbps) or event-loop lag pressure — never purely because 5 slow
   * users happen to download at once on a 1 Gbps line.
   */
  isGoverned(): boolean {
    if (this.cfg.engineOff) return false
    if (this.cfg.forcedGovern) return true
    if (this.nicTelemetryAvailable) {
      return this.pressureActive && this.sessions.size >= 2
    }
    return this.pressureActive || this.sessions.size >= this.cfg.steadySessions
  }

  /** mode label for headers + the landing page hint. */
  mode(): 'quiet' | 'governed' | 'off' {
    if (this.cfg.engineOff) return 'off'
    return this.isGoverned() ? 'governed' : 'quiet'
  }

  /** Fire-and-forget byte accounting (called per streamed chunk). */
  account(bytes: number) {
    this.dlBytesSinceSample += bytes
    this.bumpHourly(bytes)
  }

  snapshot() {
    const sessions = [...this.sessions.values()].map((s) => ({
      clientKey: s.clientKey,
      sessionId: s.sessionId.slice(0, 8),
      kind: s.kind,
      platform: s.platform,
      mandatory: s.mandatory,
      streams: s.streams.size,
      bytesOut: s.bytesOut,
      actualMbps: Number((s.actualBps / MBPS_TO_BPS).toFixed(2)),
      rateMbps: Number((s.rateBps / MBPS_TO_BPS).toFixed(2)),
      ageSec: Math.round((Date.now() - s.firstSeen) / 1000),
    }))
    return {
      engine: this.mode(),
      config: {
        linkMbps: this.cfg.linkMbps,
        totalMbps: this.cfg.totalMbps,
        steadySessions: this.cfg.steadySessions,
        pressureHighPct: this.cfg.pressureHighPct,
        pressureLowPct: this.cfg.pressureLowPct,
        floorMbps: this.cfg.floorMbps,
        capMbps: this.cfg.capMbps || null,
        maxSessions: this.cfg.maxSessions,
        maxStreams: this.cfg.maxStreams,
      },
      telemetry: {
        nicAvailable: this.nicTelemetryAvailable,
        liveTxMbps: Number(this.liveTxMbps.toFixed(1)),
        downloadTxMbps: Number(this.downloadTxMbps.toFixed(1)),
        otherTrafficMbps: Number(this.otherTrafficMbps.toFixed(1)),
        availableDownloadMbps: Number(this.availableDownloadMbps().toFixed(1)),
        eventLoopLagMs: Number(this.eventLoopLagMs.toFixed(1)),
      },
      active: { sessions: this.sessions.size, streams: this.countStreams() },
      bytesToday: this.bytesToday,
      bytesLast24h: this.hourly.reduce((a, b) => a + b, 0),
      hourlyMB: this.hourly.map((b) => Number((b / MB).toFixed(2))),
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      sessions,
    }
  }
}

export interface Admission {
  admitted: boolean
  engine: 'on' | 'off' | 'busy'
  sessionKey: string
  streamId: string
  retryAfter?: number
  /** pace(bytes) → resolve after this chunk's governed delay (0 = none). */
  pacing?: (bytes: number) => Promise<number>
}

// ─── Client identity ────────────────────────────────────────────────────────

/**
 * Best-effort client key for fair-share accounting. Trust chain: Caddy is
 * the only ingress on the VPS and it APPENDS X-Forwarded-For; local-api
 * proxies never reach these cloud routes. The key feeds bandwidth shares —
 * it never authenticates anything.
 */
export function downloadClientKey(headers: Headers, fallbackAddr = ''): string {
  const xff = String(headers.get('x-forwarded-for') || '').split(',')[0].trim()
  if (xff) return xff
  const real = String(headers.get('x-real-ip') || '').trim()
  if (real) return real
  return fallbackAddr || 'unknown'
}

const engine = new DownloadEngine()
export function downloadEngine(): DownloadEngine {
  return engine
}
