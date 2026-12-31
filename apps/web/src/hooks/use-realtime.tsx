/**
 * BLASTI Realtime Hook — Client-side Socket.IO connection (v2)
 *
 * Provides managed Socket.IO connections with:
 * - Auto-connect / reconnect with exponential backoff
 * - Room management based on user role (agency, customer, admin, kiosk)
 * - Auto-rejoin rooms on reconnect
 * - Connection status tracking
 * - Toast notifications on disconnect/reconnect
 * - Cross-platform URL resolution (web via Caddy gateway, native via NEXT_PUBLIC_REALTIME_URL)
 * - Cleanup on unmount
 *
 * Three hook variants:
 * - useRealtime()         → low-level: full control over rooms & event subscriptions
 * - useAgencyRealtime()   → agency staff: auto-joins agency room, listens for queue/agency/staff events
 * - useCustomerRealtime() → customer: auto-joins customer room, listens for notification/reservation/queue events
 *
 * Usage:
 *   const { connected, on, off, emit, joinRoom, leaveRoom } = useRealtime()
 *   const { lastEvent, connected } = useAgencyRealtime(agencyId)
 *   const { lastEvent, connected } = useCustomerRealtime()
 */

'use client'

import { useEffect, useRef, useCallback, useState, useMemo } from 'react'
import { io, Socket } from 'socket.io-client'
import { useAppStore } from '@/store/use-app-store'
import { shouldShowAlert, enterSleepMode, clearSleep, subscribe as subscribeSleep, isReactivationDue, markReactivationShown, getSleepRecord, closeTurnNotifications } from '@/lib/turn-alert-sleep'
import { markReservationConfirmed, stopNotificationSound } from '@/lib/sounds'
import { wasTurnAlertDismissedNatively } from '@/lib/notification-channel'
import { getNativeCloudUrl, ensureNativeCloudUrl, onNativeCloudStateChange } from '@/lib/native-cloud-resolver'
// 0.6.107 — the pinned branch desktop (device-to-device realtime for kiosks).
import { getKioskLanBase } from '@/lib/kiosk-lan-base'
// 0.6.110 — LAN-authority follower repoint: when a counter PC / tablet JOINS
// a branch master (offline multi-counter), the socket singleton must ride the
// MASTER's local Socket.IO with the per-device lanToken — otherwise follower
// counters never receive queue:called pushes while offline.
import { getLanAuthorityOverride, getLanAuthorityLanToken, onLanAuthorityChange } from '@/lib/lan-authority-client'
import { handleRealtimeCacheEvent } from '@/lib/realtime-cache-invalidation'
// 0.6.91 — device event stream: realtime connect/disconnect is now visible
// in the Logs Manager "Devices" tab for web AND mobile (this hook runs in the
// Capacitor WebView too).
import { logDevice } from '@/lib/remote-logger'
import { onResume } from '@/lib/resume-refresh'
import { getCurrentLanguage } from '@/hooks/use-language'

// ─── Trilingual turn-alert copy (lock-screen / local notification text) ────

function turnAlertTitle(): string {
  const lang = getCurrentLanguage();
  return lang === 'ar' ? 'إنه دورك!' : lang === 'fr' ? 'C’est votre tour !' : 'It\'s Your Turn!';
}

function turnAlertBody(ticketNumber: string, agencyName: string): string {
  const lang = getCurrentLanguage();
  return lang === 'ar'
    ? `التذكرة ${ticketNumber} في ${agencyName}`
    : lang === 'fr'
      ? `Ticket ${ticketNumber} à ${agencyName}`
      : `Ticket ${ticketNumber} at ${agencyName}`;
}

// ─── Types ─────────────────────────────────────────────────────────────────

export type ConnectionStatus = 'connected' | 'disconnected' | 'connecting'

export interface RealtimeEventData {
  type: string
  agencyId?: string
  userId?: string
  data: Record<string, unknown>
  timestamp: number
}

export type QueueEventData = RealtimeEventData
export type NotificationEventData = RealtimeEventData
export type KioskEventData = RealtimeEventData
export type ReservationEventData = RealtimeEventData
export type AgencyEventData = RealtimeEventData
export type StaffEventData = RealtimeEventData

type EventHandler<T = RealtimeEventData> = (event: T) => void
type SocketHandler = (...args: unknown[]) => void

// ─── URL Resolution ────────────────────────────────────────────────────────

const REALTIME_PORT = 3003

// Client-side token for Socket.IO handshake auth (matches REALTIME_SECRET on the server)
const REALTIME_TOKEN = process.env.NEXT_PUBLIC_REALTIME_TOKEN || ''

/**
 * Resolves the correct Socket.IO connection URL based on the runtime platform:
 *
 * - Electron (local-first, spec §7/§8): connect to the EMBEDDED LOCAL API on
 *   http://127.0.0.1:3080. The local API is the operational source of truth
 *   for the desktop UI, and agent 7-b attaches a Socket.IO server to it that
 *   emits the same event names + relays sync events — so realtime must not
 *   depend on cloud availability (must work offline).
 * - Other native (Capacitor): connect directly to cloud API / realtime server.
 *   The renderer is at a different origin than the API server, and the gateway
 *   cannot proxy WebSocket upgrades reliably. Use BLASTI_CLOUD_URL or localhost:3003.
 * - If NEXT_PUBLIC_REALTIME_URL is explicitly set, use it (non-Electron only).
 * - Otherwise (web browser): use relative path "/" so the Caddy gateway proxies
 *   the connection, and pass XTransformPort=3003 as a query parameter.
 */
function isElectronPlatform(): boolean {
  return typeof window !== 'undefined' && !!(window as any).electronAPI
}

function isLoopbackHost(h: string): boolean {
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '0.0.0.0'
}

/**
 * Round 17 — private-network host (LAN IP / .local / bare machine hostname).
 * A phone browser opening the webapp via http://<pc-ip>:3000 presents such a
 * host; the realtime server on :3003 is directly reachable from it.
 */
function isPrivateLanHost(h: string): boolean {
  if (/^10\./.test(h)) return true
  if (/^192\.168\./.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  if (h.endsWith('.local')) return true
  if (!h.includes('.') && h !== 'localhost') return true
  return false
}

/**
 * True when the page's host can reach the realtime server on :3003 DIRECTLY
 * (same machine or same LAN) — no gateway in between.
 */
function isDirectRealtimeHost(h: string): boolean {
  return isLoopbackHost(h) || isPrivateLanHost(h)
}

function resolveSocketUrl(): string {
  // 0.6.110 — LAN-AUTHORITY OVERRIDE FIRST (checked before the platform
  // defaults): a device JOINED to a branch master as a follower — another
  // counter PC (Electron), a staff tablet (Capacitor) or a browser session —
  // must point its socket at the MASTER's local Socket.IO (http://<ip>:3080),
  // exactly like its API base. Without this the follower desktop kept its
  // socket on its own follower local API (which emits no queue events) and
  // browser followers stayed on the unreachable cloud — offline counters
  // never saw live queue pushes.
  // A MASTER desktop has no override state (its own discovery path never
  // joins itself), so the common single-PC case is unchanged.
  const lanOverride = typeof window !== 'undefined' ? getLanAuthorityOverride() : null
  if (lanOverride) {
    return lanOverride.baseUrl
  }
  // Electron: connect to the LOCAL API socket server (local-first; offline-capable)
  if (isElectronPlatform()) {
    return 'http://127.0.0.1:3080'
  }
  // Other native platforms (Capacitor): 0.6.107 — DEVICE-TO-DEVICE MANDATE.
  // A kiosk/tablet paired with a branch desktop runs its realtime against
  // THAT desktop's local Socket.IO (:3080) over Wi-Fi/LAN — queue calls,
  // pairing pushes and kiosk updates are local operations and must work with
  // the internet down. The cloud URL is only the fallback when no desktop is
  // pinned (genuinely remote / cloud-paired device).
  if (isNativePlatform()) {
    const lanBase = getKioskLanBase()
    if (lanBase) return lanBase
    return getNativeCloudUrl()
      || process.env.NEXT_PUBLIC_API_URL
      || (typeof process !== 'undefined' && (process as any).env?.BLASTI_CLOUD_URL)
      || `http://10.0.2.2:${REALTIME_PORT}`
  }
  // Explicit env override (e.g. for Capacitor builds with a specific URL)
  const nativeUrl = process.env.NEXT_PUBLIC_REALTIME_URL
  if (nativeUrl) {
    return nativeUrl
  }
  // Web served from the same machine (loopback) or the same network (phone
  // / tablet on the Wi-Fi) as the cloud API: connect DIRECTLY to the
  // realtime server on :3003 — there is no gateway on a normal machine, so
  // a relative "/" would hit the Next.js dev server which has no socket.io
  // endpoint (silent connect_error loop).
  const h = typeof window !== 'undefined' ? window.location.hostname : ''
  if (isDirectRealtimeHost(h)) {
    return `http://${h === '0.0.0.0' ? 'localhost' : h}:${REALTIME_PORT}`
  }
  // Web behind a single-port gateway: connect via relative path
  return '/'
}

function resolveSocketOptions(): Parameters<typeof io>[1] {
  const isNative = isNativePlatform()
  const nativeUrl = process.env.NEXT_PUBLIC_REALTIME_URL

  // Handshake credential: for the LOCAL server (Electron), the JWT session
  // token is the right credential — prefer it over the shared realtime secret.
  // Capacitor/web keep the previous precedence (env token first).
  // 0.6.110 — while the LAN-authority override is ACTIVE the credential is
  // the per-device lanToken (`blan-…`): the master's local Socket.IO verifies
  // it against its join registry and resolves the follower's agency scope,
  // so join:agency works for offline follower counters. The `auth` upgrade
  // on every connect (below) re-evaluates this mid-session as well.
  const getLatestAuthToken = () =>
    getLanAuthorityLanToken()
    || (isElectronPlatform()
      ? useAppStore.getState().sessionToken || process.env.NEXT_PUBLIC_REALTIME_TOKEN || ''
      : process.env.NEXT_PUBLIC_REALTIME_TOKEN || useAppStore.getState().sessionToken || '')

  const baseOptions: Parameters<typeof io>[1] = {
    path: '/socket.io',
    transports: ['websocket', 'polling'],
    reconnection: true,
    // Always keep reconnecting — capping at 5 on native cold boot before
    // native-cloud-resolver settled left mobile realtime permanently dead
    // until app restart.
    reconnectionAttempts: Infinity,
    // Sync-speed 0.6.48 — snappier reconnect on ALL platforms: the old
    // native backoff (3s start / 30s ceiling) left screens stale for up to
    // half a minute after the socket silently died (OS-suspended WebView,
    // flaky mobile handover). 0.8s start / 15s ceiling restores the push
    // channel much faster without spamming a dead endpoint.
    reconnectionDelay: isNative ? 800 : 500,
    reconnectionDelayMax: 15000,
    timeout: 10000,
    // Dynamic auth callback so every reconnect sends the FRESH session/LAN
    // token rather than a stale pre-login or replaced-session token.
    auth: (cb) => cb({ token: getLatestAuthToken() }),
  }

  // Direct connection (native, explicit URL, or loopback web): no gateway needed
  if (isNative || nativeUrl) {
    return baseOptions
  }
  const h = typeof window !== 'undefined' ? window.location.hostname : ''
  if (isDirectRealtimeHost(h)) {
    return baseOptions
  }

  // Web behind a single-port gateway: route through it via XTransformPort
  return {
    ...baseOptions,
    query: {
      XTransformPort: String(REALTIME_PORT),
    },
  }
}

// ─── Singleton Socket Management ───────────────────────────────────────────
// We use a singleton pattern so multiple hook instances share the same socket.
// The socket is created lazily and destroyed when the last consumer unmounts.

let globalSocket: Socket | null = null
let connectionCount = 0

// Single-flight singleton auth upgrade coordinator: prevents 5 mounted hooks
// from emitting 5 duplicate 'auth' events per connect AND guarantees room
// joins wait for the server's 'auth' ack instead of racing as 'anon'.
let _lastAuthedSocketId: string | null = null
let _lastAuthedToken: string | null = null
let _inFlightAuthKey: string | null = null
let _inFlightAuthPromise: Promise<boolean> | null = null
let _resumeProbeWired = false

/**
 * 0.8.30 — Eliminate the 45-second zombie-socket window on Mobile/Desktop wake:
 * when the app resumes from background or the OS regains network (`online`),
 * probe the singleton socket with a 2s timeout. If it's disconnected, reconnect
 * immediately; if it claims `connected` but doesn't ack within 2s (half-open
 * TCP after OS sleep), force a clean disconnect → connect immediately instead
 * of waiting 25s pingInterval + 20s pingTimeout.
 */
function wireSocketResumeProbe(): void {
  if (_resumeProbeWired || typeof window === 'undefined') return
  _resumeProbeWired = true
  const probeSocket = () => {
    const s = globalSocket
    if (!s) return
    if (!s.connected) {
      try { s.connect() } catch { /* ignore */ }
      return
    }
    const token = getLanAuthorityLanToken()
      || useAppStore.getState().sessionToken
      || REALTIME_TOKEN
    if (!token) return
    let acked = false
    const timer = setTimeout(() => {
      if (acked || globalSocket !== s) return
      // Half-open zombie TCP detected — force immediate reconnect
      _lastAuthedSocketId = null
      _lastAuthedToken = null
      try {
        s.disconnect()
        s.connect()
      } catch { /* ignore */ }
    }, 2000)
    try {
      s.emit('auth', { token }, () => {
        acked = true
        clearTimeout(timer)
      })
    } catch {
      clearTimeout(timer)
    }
  }
  onResume(probeSocket)
  window.addEventListener('online', probeSocket)
}

function ensureSocketAuthed(socket: Socket, token: string): Promise<boolean> {
  if (!token || !socket) return Promise.resolve(false)
  const sid = socket.id || 'pending'
  if (_lastAuthedSocketId === sid && _lastAuthedToken === token && socket.connected) {
    return Promise.resolve(true)
  }
  const key = `${sid}:${token}`
  if (_inFlightAuthKey === key && _inFlightAuthPromise) {
    return _inFlightAuthPromise
  }
  _inFlightAuthKey = key
  _inFlightAuthPromise = new Promise<boolean>((resolve) => {
    let settled = false
    const done = (ok: boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (ok) {
        _lastAuthedSocketId = socket.id || sid
        _lastAuthedToken = token
      }
      if (_inFlightAuthKey === key) {
        _inFlightAuthKey = null
        _inFlightAuthPromise = null
      }
      resolve(ok)
    }
    const timer = setTimeout(() => done(false), 3000)
    try {
      socket.emit('auth', { token }, (res?: { ok?: boolean }) => {
        done(res ? !!res.ok : true)
      })
    } catch {
      done(false)
    }
  })
  return _inFlightAuthPromise
}

// LAN Socket.IO fallback (connects to desktop's local server when cloud is unreachable)
let lanSocket: Socket | null = null
let lanSocketConnected = false

function isNativePlatform(): boolean {
  return !!(window as any).electronAPI || !!(window as any).Capacitor
}

function getSocket(): Socket {
  if (!globalSocket) {
    globalSocketCreatedAtUrl = resolveSocketUrl()
    globalSocket = io(globalSocketCreatedAtUrl, resolveSocketOptions())
  }
  return globalSocket
}

/** URL the global socket singleton was created with (for repointing). */
let globalSocketCreatedAtUrl: string | null = null

/**
 * Re-point the ALREADY-ALLOCATED socket singleton at a newly resolved cloud
 * URL and reconnect it. Same object, same listeners — socket.io-client 4.x
 * re-reads Manager.uri on every open(), so mutating it + disconnect/connect
 * is sufficient. This covers the case where the native cloud resolver finds
 * the PC's LAN address AFTER the socket already started connecting to the
 * (emulator-default) build-time URL.
 */
function repointGlobalSocket(newUrl: string): void {
  if (!globalSocket || !newUrl || globalSocketCreatedAtUrl === newUrl) return
  console.log(`[Realtime] repointing socket ${globalSocketCreatedAtUrl} → ${newUrl}`)
  globalSocketCreatedAtUrl = newUrl
  try {
    ;(globalSocket.io as unknown as { uri: string }).uri = newUrl
  } catch { /* manager shape changed — next reconnect will handle it */ }
  try {
    globalSocket.disconnect()
    globalSocket.connect()
  } catch { /* ignore */ }
}

/**
 * 0.6.107 — DEVICE-TO-DEVICE repoint, callable from pairing surfaces.
 * When the kiosk pins (or re-pins) its branch desktop (UDP pairing offer,
 * LAN sweep, direct-IP entry, LAN-direct accept), the already-allocated
 * socket singleton must follow — queue calls and pairing pushes then ride
 * the desktop's local Socket.IO with zero cloud involvement. Same object,
 * same listeners; socket.io-client re-reads the manager URI on reconnect.
 */
export function repointRealtimeToLanBase(url: string): void {
  try {
    if (typeof window === 'undefined') return
    repointGlobalSocket(url)
  } catch { /* never break the caller */ }
}

// 0.6.110 — FOLLOW THE LAN AUTHORITY: repoint the already-allocated socket
// singleton whenever the LAN-authority override ACTIVATES (join / 409 hint)
// or CLEARS (master lost / expired) — the socket must always target the same
// server the API base targets. The per-hook 'connect' handlers re-run their
// room joins + auth upgrade after the repoint reconnects, so a follower
// counter is back in its agency room within one reconnect cycle.
if (typeof window !== 'undefined') {
  onLanAuthorityChange(() => {
    try {
      const override = getLanAuthorityOverride()
      if (override) {
        repointGlobalSocket(override.baseUrl)
      } else {
        const fallbackUrl = resolveSocketUrl()
        if (fallbackUrl) repointGlobalSocket(fallbackUrl)
      }
    } catch { /* repoint must never break the authority */ }
  })
}

function releaseSocket(): void {
  connectionCount--
  if (connectionCount <= 0) {
    if (globalSocket) {
      globalSocket.disconnect()
      // M35: Never destroy the socket singleton — just disconnect.
      // This prevents premature destruction when one consumer unmounts
      // while another is about to mount (e.g., during hot reload).
      // globalSocket stays allocated; getSocket() will reconnect it.
    }
    connectionCount = 0
  }
}

// ─── Core Hook: useRealtime ────────────────────────────────────────────────

interface UseRealtimeOptions {
  /** Auto-connect on mount (default: true) */
  autoConnect?: boolean
  /** Rooms to join on connect */
  rooms?: string[]
}

// ── LAN Socket Connection ──────────────────────────────────────────────────

async function connectLanSocket() {
  try {
    const { getGlobalLanServer } = await import('@/hooks/use-lan-mode')
    const server = getGlobalLanServer()
    if (!server) return

    // Skip LAN socket connection — under local-first the LOCAL API (:3080) IS
    // the primary socket for Electron (see resolveSocketUrl), so this separate
    // LAN fallback is dead code for the desktop. For Capacitor the local API
    // is HTTP-only from the client's perspective; cloud Socket.IO handles all
    // realtime events. Kept as an early return to preserve the structure.
    //
    // Hotfix 0.6.12 — the previously unreachable handler bodies below the
    // return referenced `setConnectionStatus`, which was never in this
    // module-level function's scope (it only exists inside the hooks below).
    // Dead code that would throw a ReferenceError the moment anyone removed
    // the early return — removed rather than left as a landmine. The
    // `lanSocket` module variable stays: the disconnect cleanup below still
    // references it.
    return
  } catch (err) {
    console.warn('[Realtime] LAN fallback failed:', err)
  }
}

export function useRealtime(options?: UseRealtimeOptions) {
  const { autoConnect = true, rooms: initialRooms = [] } = options ?? {}
  const sessionToken = useAppStore(s => s.sessionToken)
  const socketRef = useRef<Socket | null>(null)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const joinedRoomsRef = useRef<Set<string>>(new Set(initialRooms))
  const listenersRef = useRef<Map<string, Set<SocketHandler>>>(new Map())
  // Device credential for join:device (TV boards / kiosks) — re-emitted on
  // every reconnect from the connection effect below.
  const deviceTokenRef = useRef<string | null>(null)
  // 0.6.91 — device event stream dedupe: one socket_connected entry per mount.
  const mountedConnectedOnce = useRef(false)

  // ─── Connection Lifecycle ─────────────────────────────────────────────

  useEffect(() => {
    if (!autoConnect) return

    let cancelled = false
    let teardown: (() => void) | null = null

    const boot = async () => {
      // Native shells (Capacitor): give the runtime cloud resolver a short
      // window BEFORE the first socket connect — the build-time URL may be
      // the emulator alias, unreachable from a physical phone. Bounded by an
      // 8s race so a hopeless LAN never blocks the app from starting.
      if (isNativePlatform() && !isElectronPlatform() && !getNativeCloudUrl()) {
        await Promise.race([
          ensureNativeCloudUrl().catch(() => null),
          new Promise((r) => setTimeout(r, 8000)),
        ])
      }
      if (cancelled) return

      const socket = getSocket()
      socketRef.current = socket
      connectionCount++

      // 0.7.00 FIX (audit R1): handlers registered during the native boot
      // window (while socketRef.current was still null) were tracked in
      // listenersRef but NEVER attached to the socket — mobile cold-boot
      // subscribers (turn alerts, notifications) silently lost every socket
      // event for the whole session. Replay every tracked listener onto the
      // now-live socket. Idempotent: an already-attached handler is skipped.
      for (const [event, handlers] of listenersRef.current) {
        const attached = new Set(socket.listeners(event) as SocketHandler[])
        for (const handler of handlers) {
          if (!attached.has(handler)) socket.on(event, handler)
        }
      }

      const onConnect = () => {
        wireSocketResumeProbe()
        setConnectionStatus('connected')
        // 0.6.91 — device event stream: cloud realtime (re)connected. The
        // server ALSO logs the authoritative join/leave — this covers the
        // client view for web AND mobile (this hook runs in the Capacitor
        // WebView too). Deduped per hook mount: socket.io fires 'connect' on
        // every reconnection, and a per-mount Set keeps the stream lean.
        if (!mountedConnectedOnce.current) {
          mountedConnectedOnce.current = true
          try { logDevice('socket_connected', 'Realtime connection to the server established') } catch { /* never block */ }
        }
        // Task 75: (re)authenticate BEFORE re-joining rooms. The singleton
        // socket may have been created before the session existed (handshake
        // auth is captured once and reused on every reconnect) — without this
        // every re-join was evaluated against the pre-login credential and
        // rejected, so the dashboard never entered its agency room and the
        // UI only updated on a manual refresh. socket.io delivers events in
        // emit order, so auth lands before the joins below.
        // 0.6.110 — while a LAN-authority override is active the credential
        // is the per-device lanToken: the MASTER's socket server does not
        // know this follower's cloud session, but it DOES know its join
        // registry — the lanToken resolves the follower's agency scope.
        const currentToken = getLanAuthorityLanToken()
          || useAppStore.getState().sessionToken
          || REALTIME_TOKEN
        const rejoinRooms = () => {
          for (const room of joinedRoomsRef.current) {
            if (room.startsWith('agency:')) {
              socket.emit('join:agency', room.replace('agency:', ''))
            } else if (room.startsWith('customer:')) {
              socket.emit('join:customer', room.replace('customer:', ''))
            } else if (room.startsWith('kiosk:')) {
              socket.emit('join:kiosk', room.replace('kiosk:', ''))
            } else if (room === 'admin:global') {
              socket.emit('join:admin')
            } else {
              socket.emit('join:room', room)
            }
          }
        }
        if (currentToken) {
          void ensureSocketAuthed(socket, currentToken).then(rejoinRooms)
        } else {
          rejoinRooms()
        }
        // Devices must re-run the FULL join:device handshake after a reconnect
        // (it re-joins agency/kiosk rooms server-side and flips status ONLINE)
        if (deviceTokenRef.current) {
          socket.emit('join:device', deviceTokenRef.current)
        }
        // 0.6.127 — RESYNC ON RECONNECT: events emitted while the socket was
        // down are gone forever; re-joining rooms alone left every screen
        // showing stale queue state until its next poll tick. Hard-invalidate
        // the live cache families so every mounted surface's very next fetch
        // (poll tick, event handler, reconnect watcher) pulls REAL data.
        handleRealtimeCacheEvent('queue:updated')
        handleRealtimeCacheEvent('reservation:updated')
        // 0.7.11 — س1-11 (audit): missed user notifications are now fetched
        // on reconnect too — a customer whose "your turn" alert fired inside
        // the outage no longer waits for a manual refresh to see it.
        handleRealtimeCacheEvent('notification:new')
        handleRealtimeCacheEvent('notification:turn-approaching')
        handleRealtimeCacheEvent('notification:your-turn')
        // Disconnect LAN socket — cloud is back
        if (lanSocket) {
          lanSocket.disconnect()
          lanSocket = null
          lanSocketConnected = false
        }
      }

      const onDisconnect = (reason: string) => {
        setConnectionStatus('disconnected')
        // 0.6.91 — device event stream: realtime dropped (previously console-only).
        try { logDevice('socket_disconnected', `Realtime connection dropped (${reason})`, { reason: String(reason ?? 'unknown') }, 'warn') } catch { /* never block */ }

        // On native platforms, try connecting to LAN server after 5s delay
        if (isNativePlatform() && !lanSocket) {
          setTimeout(() => {
            if (globalSocket?.connected) return // cloud reconnected
            connectLanSocket()
          }, 5000)
        }
      }

      const onConnecting = () => {
        setConnectionStatus('connecting')
      }

      // When all reconnection attempts are exhausted (native: 5 attempts),
      // stop trying and accept offline mode. The HTTP LAN fallback handles data.
      const onReconnectFailed = () => {
        setConnectionStatus('disconnected')
        console.log('[Realtime] Cloud reconnection failed — staying in offline mode')
        // 0.6.91 — device event stream: every reconnect attempt exhausted.
        try { logDevice('connect_failed', 'Realtime reconnection attempts exhausted — staying offline', undefined, 'error') } catch { /* never block */ }
      }

      socket.on('connect', onConnect)
      socket.on('disconnect', onDisconnect)
      socket.on('reconnect_attempt', onConnecting)
      socket.on('connect_error', onConnecting)
      socket.on('reconnect_failed', onReconnectFailed)

      // 0.7.25 — E2E delivery ack for the performance monitoring engine:
      // stamped realtime events carry payload.data._e2e; the web shell (this
      // hook also runs in the Capacitor mobile WebView) acks the instant the
      // event is received, so the engine measures the REAL server→client
      // delivery chain ("call next" → phone, online booking → agency screen).
      const E2E_ACK_EVENTS = ['queue:called', 'notification:your-turn', 'notification:turn-approaching', 'reservation:created']
      const e2eAck = (payload: { data?: { _e2e?: { id?: string } } }) => {
        const id = payload?.data?._e2e?.id
        if (id) socket.emit('e2e:ack', { id })
      }
      for (const evt of E2E_ACK_EVENTS) {
        socket.on(evt, e2eAck as SocketHandler)
      }

      if (!socket.connected) {
        socket.connect()
        setConnectionStatus('connecting')
      } else {
        setConnectionStatus('connected')
      }

      // Late resolution: if the native cloud resolver finds the server AFTER
      // the socket started dialing the wrong (build-time) URL, repoint the
      // singleton and reconnect — same object, listeners stay attached.
      const unsubResolve = onNativeCloudStateChange((s) => {
        if (s.status === 'found' && s.url) repointGlobalSocket(s.url)
      })

      teardown = () => {
        unsubResolve()
        socket.off('connect', onConnect)
        socket.off('disconnect', onDisconnect)
        socket.off('reconnect_attempt', onConnecting)
        socket.off('connect_error', onConnecting)
        socket.off('reconnect_failed', onReconnectFailed)
        // 0.7.25 — E2E ack listeners share the same lifecycle
        for (const evt of E2E_ACK_EVENTS) {
          socket.off(evt, e2eAck as SocketHandler)
        }

        releaseSocket()
        socketRef.current = null
      }
    }

    void boot()

    return () => {
      cancelled = true
      teardown?.()
      teardown = null
    }
  }, [autoConnect])

  // C3: Send auth with session token when it changes — Task 75 hardening:
  // - no `connected` gate: socket.io-client BUFFERS emissions while the
  //   socket is connecting/disconnected, so an early emit flushes (in order)
  //   right after the handshake instead of being silently skipped forever
  //   (the old `if connected` gate lost the upgrade whenever the token
  //   arrived mid-handshake — a pre-session socket then stayed
  //   unauthenticated for the WHOLE session).
  // - after the upgrade, RE-JOIN the tracked rooms: joins attempted before
  //   the session existed were rejected server-side and never retried, so
  //   the agency room stayed empty until a full page refresh.
  useEffect(() => {
    // 0.6.110 — lanToken preferred while the LAN-authority override is active
    // (the master verifies it against its join registry).
    const authToken = getLanAuthorityLanToken() || sessionToken || REALTIME_TOKEN
    const socket = socketRef.current
    if (!authToken || !socket) return
    void ensureSocketAuthed(socket, authToken).then(() => {
      if (!socket.connected) return
      for (const room of joinedRoomsRef.current) {
        if (room.startsWith('agency:')) {
          socket.emit('join:agency', room.replace('agency:', ''))
        } else if (room.startsWith('customer:')) {
          socket.emit('join:customer', room.replace('customer:', ''))
        } else if (room.startsWith('kiosk:')) {
          socket.emit('join:kiosk', room.replace('kiosk:', ''))
        } else if (room === 'admin:global') {
          socket.emit('join:admin')
        } else {
          socket.emit('join:room', room)
        }
      }
    })
  }, [sessionToken])

  // ─── Room Management ─────────────────────────────────────────────────

  const joinRoom = useCallback((room: string) => {
    joinedRoomsRef.current.add(room)
    socketRef.current?.emit('join:room', room)
  }, [])

  const leaveRoom = useCallback((room: string) => {
    joinedRoomsRef.current.delete(room)
    socketRef.current?.emit('leave:room', room)
  }, [])

  // Convenience methods that map to the server's room protocol
  const joinAgency = useCallback((agencyId: string) => {
    joinedRoomsRef.current.add(`agency:${agencyId}`)
    socketRef.current?.emit('join:agency', agencyId)
  }, [])

  const leaveAgency = useCallback((agencyId: string) => {
    joinedRoomsRef.current.delete(`agency:${agencyId}`)
    socketRef.current?.emit('leave:agency', agencyId)
  }, [])

  const joinCustomer = useCallback((userId: string) => {
    joinedRoomsRef.current.add(`customer:${userId}`)
    socketRef.current?.emit('join:customer', userId)
  }, [])

  const leaveCustomer = useCallback((userId: string) => {
    joinedRoomsRef.current.delete(`customer:${userId}`)
    socketRef.current?.emit('leave:customer', userId)
  }, [])

  const joinKiosk = useCallback((agencyId: string) => {
    joinedRoomsRef.current.add(`kiosk:${agencyId}`)
    socketRef.current?.emit('join:kiosk', agencyId)
  }, [])

  const leaveKiosk = useCallback((agencyId: string) => {
    joinedRoomsRef.current.delete(`kiosk:${agencyId}`)
    socketRef.current?.emit('leave:kiosk', agencyId)
  }, [])

  const joinAdmin = useCallback(() => {
    joinedRoomsRef.current.add('admin:global')
    socketRef.current?.emit('join:admin')
  }, [])

  const leaveAdmin = useCallback(() => {
    joinedRoomsRef.current.delete('admin:global')
    socketRef.current?.emit('leave:admin')
  }, [])

  // ─── Device room (TV boards / kiosks authenticated by deviceToken) ────
  // The server's `join:device` handler validates the deviceToken against the
  // AgencyDevice table, then joins device:* + agency:* + kiosk:* rooms and
  // marks the socket as _isDevice — the ONLY way an unauthenticated display
  // device can receive queue:* events.
  const joinDevice = useCallback((deviceToken: string) => {
    if (!deviceToken) return
    deviceTokenRef.current = deviceToken
    socketRef.current?.emit('join:device', deviceToken)
  }, [])

  const leaveDevice = useCallback(() => {
    deviceTokenRef.current = null
    socketRef.current?.emit('leave:device')
  }, [])

  // ─── Generic Event Subscription ──────────────────────────────────────

  const on = useCallback((event: string, handler: SocketHandler) => {
    if (!listenersRef.current.has(event)) {
      listenersRef.current.set(event, new Set())
    }
    listenersRef.current.get(event)!.add(handler)
    socketRef.current?.on(event, handler)
    return () => {
      listenersRef.current.get(event)?.delete(handler)
      socketRef.current?.off(event, handler)
    }
  }, [])

  const off = useCallback((event: string, handler: SocketHandler) => {
    listenersRef.current.get(event)?.delete(handler)
    socketRef.current?.off(event, handler)
  }, [])

  const emit = useCallback((event: string, ...args: unknown[]) => {
    socketRef.current?.emit(event, ...args)
  }, [])

  // ─── Typed Event Subscriptions (Queue) ──────────────────────────────

  const onQueueCreated = useCallback((handler: EventHandler) => on('queue:created', handler as SocketHandler), [on])
  const onQueueUpdated = useCallback((handler: EventHandler) => on('queue:updated', handler as SocketHandler), [on])
  const onQueueCalled = useCallback((handler: EventHandler) => on('queue:called', handler as SocketHandler), [on])
  const onQueueCompleted = useCallback((handler: EventHandler) => on('queue:completed', handler as SocketHandler), [on])
  const onQueueNoShow = useCallback((handler: EventHandler) => on('queue:no-show', handler as SocketHandler), [on])
  const onQueueCancelled = useCallback((handler: EventHandler) => on('queue:cancelled', handler as SocketHandler), [on])
  const onQueueJoined = useCallback((handler: EventHandler) => on('queue:joined', handler as SocketHandler), [on])
  const onQueueWalkIn = useCallback((handler: EventHandler) => on('queue:walk-in', handler as SocketHandler), [on])
  const onQueuePaused = useCallback((handler: EventHandler) => on('queue:paused', handler as SocketHandler), [on])
  const onQueueResumed = useCallback((handler: EventHandler) => on('queue:resumed', handler as SocketHandler), [on])
  const onQueuePositionChanged = useCallback((handler: EventHandler) => on('queue:position-changed', handler as SocketHandler), [on])
  const onQueueSettingsUpdated = useCallback((handler: EventHandler) => on('queue:settings-updated', handler as SocketHandler), [on])
  // Task 75 (desktop local-first): fired by the LOCAL API after a sync pull
  // committed rows for ANY model (services, branches, counters, settings…).
  // Cloud never emits it — web/mobile rely on their own realtime + cloud
  // fetches; the desktop uses it to refetch views driven by non-Reservation
  // data without waiting for a poll tick or a section swap.
  const onSyncDataApplied = useCallback((handler: EventHandler) => on('sync:data-applied', handler as SocketHandler), [on])

  // ─── Typed Event Subscriptions (Reservation) ────────────────────────

  const onReservationCreated = useCallback((handler: EventHandler) => on('reservation:created', handler as SocketHandler), [on])
  const onReservationUpdated = useCallback((handler: EventHandler) => on('reservation:updated', handler as SocketHandler), [on])
  const onReservationCancelled = useCallback((handler: EventHandler) => on('reservation:cancelled', handler as SocketHandler), [on])

  // ─── Typed Event Subscriptions (Notification) ────────────────────────

  const onNotification = useCallback((handler: EventHandler) => on('notification:new', handler as SocketHandler), [on])
  const onTurnApproaching = useCallback((handler: EventHandler) => on('notification:turn-approaching', handler as SocketHandler), [on])
  const onYourTurn = useCallback((handler: EventHandler) => on('notification:your-turn', handler as SocketHandler), [on])

  // ─── Typed Event Subscriptions (Kiosk) ──────────────────────────────

  const onKioskUpdate = useCallback((handler: EventHandler) => on('kiosk:update', handler as SocketHandler), [on])

  // ─── Typed Event Subscriptions (Agency) ─────────────────────────────

  const onAgencyUpdated = useCallback((handler: EventHandler) => on('agency:updated', handler as SocketHandler), [on])

  // ─── Typed Event Subscriptions (Staff) ──────────────────────────────

  const onStaffUpdated = useCallback((handler: EventHandler) => on('staff:updated', handler as SocketHandler), [on])

  // ─── Typed Event Subscriptions (Counter control — r21-8) ────────────
  // Emitted by the cloud agency room AND the desktop local realtime bridge
  // (same names). Payload shape: { agencyId, counterId, counterName,
  // counterNumber, ... } — request events additionally carry requestId,
  // userId, expiresAt; 'lost' marks an expired/stolen control.
  const onCounterClaimed = useCallback((handler: EventHandler) => on('counter:claimed', handler as SocketHandler), [on])
  const onCounterReleased = useCallback((handler: EventHandler) => on('counter:released', handler as SocketHandler), [on])
  const onCounterRequestCreated = useCallback((handler: EventHandler) => on('counter:request-created', handler as SocketHandler), [on])
  const onCounterRequestApproved = useCallback((handler: EventHandler) => on('counter:request-approved', handler as SocketHandler), [on])
  const onCounterRequestRejected = useCallback((handler: EventHandler) => on('counter:request-rejected', handler as SocketHandler), [on])
  const onCounterRequestExpired = useCallback((handler: EventHandler) => on('counter:request-expired', handler as SocketHandler), [on])
  const onCounterLost = useCallback((handler: EventHandler) => on('counter:lost', handler as SocketHandler), [on])

  // ─── Any Event (debug/logging) ──────────────────────────────────────

  const onAnyEvent = useCallback((handler: (...args: unknown[]) => void) => {
    socketRef.current?.onAny(handler)
    return () => {
      socketRef.current?.offAny(handler)
    }
  }, [])

  // ─── Backward-compatible subscribe/unsubscribe ──────────────────────

  const subscribe = useCallback((event: string, handler: SocketHandler) => {
    return on(event, handler)
  }, [on])

  const unsubscribe = useCallback((event: string, handler: SocketHandler) => {
    off(event, handler)
  }, [off])

  return useMemo(() => ({
    // Connection state
    isConnected: connectionStatus === 'connected',
    connectionStatus,
    connected: connectionStatus === 'connected',
    // True when a user session token exists (in-app preview vs standalone device)
    hasSession: !!sessionToken,

    // Low-level
    on,
    off,
    emit,

    // Room management (generic)
    joinRoom,
    leaveRoom,

    // Room management (typed)
    joinAgency,
    leaveAgency,
    joinCustomer,
    leaveCustomer,
    joinKiosk,
    leaveKiosk,
    joinAdmin,
    leaveAdmin,
    joinDevice,
    leaveDevice,

    // Queue event subscriptions
    onQueueCreated,
    onQueueUpdated,
    onQueueCalled,
    onQueueCompleted,
    onQueueNoShow,
    onQueueCancelled,
    onQueueJoined,
    onQueueWalkIn,
    onQueuePaused,
    onQueueResumed,
    onQueuePositionChanged,
    onQueueSettingsUpdated,
    onSyncDataApplied,

    // Reservation event subscriptions
    onReservationCreated,
    onReservationUpdated,
    onReservationCancelled,

    // Notification event subscriptions
    onNotification,
    onTurnApproaching,
    onYourTurn,

    // Kiosk event subscriptions
    onKioskUpdate,

    // Agency event subscriptions
    onAgencyUpdated,

    // Staff event subscriptions
    onStaffUpdated,

    // Counter-control event subscriptions (r21-8)
    onCounterClaimed,
    onCounterReleased,
    onCounterRequestCreated,
    onCounterRequestApproved,
    onCounterRequestRejected,
    onCounterRequestExpired,
    onCounterLost,

    // Generic (backward compat)
    subscribe,
    unsubscribe,
    onAnyEvent,
  }), [
    connectionStatus, sessionToken,
    on, off, emit,
    joinRoom, leaveRoom,
    joinAgency, leaveAgency, joinCustomer, leaveCustomer,
    joinKiosk, leaveKiosk, joinAdmin, leaveAdmin,
    joinDevice, leaveDevice,
    onQueueCreated, onQueueUpdated, onQueueCalled, onQueueCompleted,
    onQueueNoShow, onQueueCancelled, onQueueJoined, onQueueWalkIn,
    onQueuePaused, onQueueResumed, onQueuePositionChanged, onQueueSettingsUpdated,
    onSyncDataApplied,
    onReservationCreated, onReservationUpdated, onReservationCancelled,
    onNotification, onTurnApproaching, onYourTurn,
    onKioskUpdate, onAgencyUpdated, onStaffUpdated,
    onCounterClaimed, onCounterReleased, onCounterRequestCreated,
    onCounterRequestApproved, onCounterRequestRejected, onCounterRequestExpired,
    onCounterLost,
    subscribe, unsubscribe, onAnyEvent,
  ])
}

// ─── Role-Specific Hook: useAgencyRealtime ────────────────────────────────

/**
 * Hook specifically for agency staff to listen for queue events.
 * Automatically joins the agency room on connect and re-joins on reconnect.
 *
 * @param agencyId - The agency ID to join. If null, no room is joined.
 * @returns lastEvent and connected status
 */
export function useAgencyRealtime(agencyId: string | null) {
  const userId = useAppStore((s) => s.user?.id)
  const userRole = useAppStore((s) => s.user?.role)
  const isAuthenticated = useAppStore((s) => s.isAuthenticated)
  const [lastEvent, setLastEvent] = useState<RealtimeEventData | null>(null)
  const [connected, setConnected] = useState(false)
  const prevAgencyIdRef = useRef<string | null>(null)

  const socketRef = useRef<Socket | null>(null)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const joinedRoomsRef = useRef<Set<string>>(new Set())
  const userRoleRef = useRef(userRole)
  useEffect(() => { userRoleRef.current = userRole }, [userRole])

  useEffect(() => {
    if (!isAuthenticated || !userId) return
    if (userRoleRef.current !== 'AGENCY_OWNER' && userRoleRef.current !== 'AGENCY_STAFF' && userRoleRef.current !== 'SUPER_ADMIN') return

    const socket = getSocket()
    socketRef.current = socket
    connectionCount++

    // Auto-join rooms
    const roomsToJoin = new Set<string>()
    if (agencyId) {
      roomsToJoin.add(`agency:${agencyId}`)
    }
    if (userRoleRef.current === 'SUPER_ADMIN') {
      roomsToJoin.add('admin:global')
    }
    joinedRoomsRef.current = roomsToJoin

    const onConnect = () => {
      setConnectionStatus('connected')
      setConnected(true)
      // Task 75: authenticate before (re-)joining — same ordering rationale
      // as in useRealtime's onConnect (handshake auth is captured once;
      // a socket created before login must upgrade FIRST or the join is
      // rejected and no agency events ever arrive).
      // 0.6.110 — lanToken preferred while a LAN-authority override is
      // active (the master's socket server verifies its own join registry).
      const currentToken = getLanAuthorityLanToken()
        || useAppStore.getState().sessionToken
        || REALTIME_TOKEN
      const rejoinAgencyRooms = () => {
        for (const room of joinedRoomsRef.current) {
          if (room.startsWith('agency:')) {
            socket.emit('join:agency', room.replace('agency:', ''))
          } else if (room === 'admin:global') {
            socket.emit('join:admin')
          } else {
            socket.emit('join:room', room)
          }
        }
      }
      if (currentToken) {
        void ensureSocketAuthed(socket, currentToken).then(rejoinAgencyRooms)
      } else {
        rejoinAgencyRooms()
      }
    }

    const onDisconnect = () => {
      setConnectionStatus('disconnected')
      setConnected(false)
    }

    const onConnecting = () => {
      setConnectionStatus('connecting')
    }

    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    socket.on('reconnect_attempt', onConnecting)
    socket.on('connect_error', onConnecting)

    // 0.7.25 — E2E delivery ack (agency shell): see useRealtime — same
    // stamp-and-ack protocol, so agency screens measure their own delivery
    // latency for queue:called / reservation:created.
    const E2E_ACK_EVENTS = ['queue:called', 'notification:your-turn', 'notification:turn-approaching', 'reservation:created']
    const e2eAck = (payload: { data?: { _e2e?: { id?: string } } }) => {
      const id = payload?.data?._e2e?.id
      if (id) socket.emit('e2e:ack', { id })
    }
    for (const evt of E2E_ACK_EVENTS) {
      socket.on(evt, e2eAck as SocketHandler)
    }
    const agencyEvents = [
      'queue:created', 'queue:updated', 'queue:called', 'queue:completed',
      'queue:no-show', 'queue:cancelled', 'queue:joined', 'queue:walk-in',
      'queue:paused', 'queue:resumed', 'queue:position-changed', 'queue:settings-updated',
      'agency:updated', 'staff:updated',
    ]

    const handleEvent = (data: RealtimeEventData) => {
      // cache-1: mark the affected GET-cache families stale + revalidate in
      // the background BEFORE page listeners refetch — their refetches then
      // bypass/refresh the cache coherently.
      handleRealtimeCacheEvent(data.type || '')
      setLastEvent(data)
    }

    for (const evt of agencyEvents) {
      socket.on(evt, handleEvent as SocketHandler)
    }

    if (!socket.connected) {
      socket.connect()
      setConnectionStatus('connecting')
    } else {
      onConnect() // Already connected, trigger join
    }

    // Track agencyId changes for room updates
    prevAgencyIdRef.current = agencyId

    return () => {
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('reconnect_attempt', onConnecting)
      socket.off('connect_error', onConnecting)
      // 0.7.25 — E2E ack listeners share the same lifecycle
      for (const evt of E2E_ACK_EVENTS) {
        socket.off(evt, e2eAck as SocketHandler)
      }

      for (const evt of agencyEvents) {
        socket.off(evt, handleEvent as SocketHandler)
      }

      // M32: Leave agency room on unmount
      if (prevAgencyIdRef.current) {
        socket.emit('leave:agency', prevAgencyIdRef.current)
      }

      releaseSocket()
      socketRef.current = null
    }
  }, [isAuthenticated, userId, agencyId])

  return {
    lastEvent,
    connected,
    connectionStatus,
    isConnected: connectionStatus === 'connected',
  }
}

// ─── Role-Specific Hook: useCustomerRealtime ──────────────────────────────

/**
 * Hook specifically for customers to listen for their personal events.
 * Automatically joins the customer room on connect and re-joins on reconnect.
 *
 * @returns lastEvent and connected status
 */
export function useCustomerRealtime() {
  const userId = useAppStore((s) => s.user?.id)
  const userRole = useAppStore((s) => s.user?.role)
  const isAuthenticated = useAppStore((s) => s.isAuthenticated)
  const [lastEvent, setLastEvent] = useState<RealtimeEventData | null>(null)
  const [connected, setConnected] = useState(false)

  const socketRef = useRef<Socket | null>(null)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const joinedRoomsRef = useRef<Set<string>>(new Set())
  const userIdRef = useRef(userId)
  useEffect(() => { userIdRef.current = userId }, [userId])

  useEffect(() => {
    if (!isAuthenticated || !userIdRef.current) return
    if (userRole !== 'CUSTOMER') return

    const socket = getSocket()
    socketRef.current = socket
    connectionCount++

    // Auto-join customer room
    const roomsToJoin = new Set<string>()
    roomsToJoin.add(`customer:${userIdRef.current}`)
    joinedRoomsRef.current = roomsToJoin

    const onConnect = () => {
      setConnectionStatus('connected')
      setConnected(true)
      // Re-join customer room
      socket.emit('join:customer', userIdRef.current)
    }

    const onDisconnect = () => {
      setConnectionStatus('disconnected')
      setConnected(false)
    }

    const onConnecting = () => {
      setConnectionStatus('connecting')
    }

    socket.on('connect', onConnect)
    socket.on('disconnect', onDisconnect)
    socket.on('reconnect_attempt', onConnecting)
    socket.on('connect_error', onConnecting)

    // Event listeners for customer-relevant events
    const customerEvents = [
      'notification:new', 'notification:turn-approaching', 'notification:your-turn',
      'reservation:created', 'reservation:updated', 'reservation:cancelled',
      'queue:position-changed', 'queue:called', 'queue:completed',
      'queue:no-show', 'queue:cancelled',
    ]

    const handleEvent = (data: RealtimeEventData) => {
      // cache-1: same coherence bridge as the agency side.
      handleRealtimeCacheEvent(data.type || '')
      setLastEvent(data)
    }

    for (const evt of customerEvents) {
      socket.on(evt, handleEvent as SocketHandler)
    }

    if (!socket.connected) {
      socket.connect()
      setConnectionStatus('connecting')
    } else {
      onConnect() // Already connected, trigger join
    }

    return () => {
      socket.off('connect', onConnect)
      socket.off('disconnect', onDisconnect)
      socket.off('reconnect_attempt', onConnecting)
      socket.off('connect_error', onConnecting)

      for (const evt of customerEvents) {
        socket.off(evt, handleEvent as SocketHandler)
      }

      // M33: Leave customer room on unmount
      if (userIdRef.current) {
        socket.emit('leave:customer', userIdRef.current)
      }

      releaseSocket()
      socketRef.current = null
    }
  }, [isAuthenticated, userId])

  return {
    lastEvent,
    connected,
    connectionStatus,
    isConnected: connectionStatus === 'connected',
  }
}

// ─── Aggressive Turn Alert Hook ─────────────────────────────────────────────

/**
 * useTurnAlert — Hook for the aggressive turn alert system.
 * 
 * Listens for TURN_CALLED events via Socket.IO and manages the full-screen
 * alert state. Also fires local notifications via the notification channel.
 */
export function useTurnAlert(userId: string | undefined) {
  const [showTurnAlert, setShowTurnAlert] = useState(false)
  // r21-8 — the queue:called / notification:your-turn payloads now carry
  // counter: { id, name, number, nameAr?, nameFr? }; surfaced so the alert
  // overlay can point the customer at the right counter.
  const [turnAlertData, setTurnAlertData] = useState<{
    reservationId?: string;
    ticketNumber: string;
    agencyName: string;
    counterName?: string;
  } | null>(null)
  // When the CURRENT alert fired — compared against the native lock-screen
  // dismissal timestamp so a swipe/Stop on the OS notification also silences
  // the in-app banner (full swipe-to-stop parity, app-side half).
  const turnAlertFiredAtRef = useRef<number>(0)
  // 0.6.126 — mirror for the pending-turn-call pickup effect (avoids stale
  // closures in the visibility/resume listeners).
  const turnAlertDataRef = useRef<{ reservationId?: string; ticketNumber: string; agencyName: string; counterName?: string } | null>(null)
  const showTurnAlertRef = useRef(false)
  useEffect(() => { turnAlertDataRef.current = turnAlertData }, [turnAlertData])
  useEffect(() => { showTurnAlertRef.current = showTurnAlert }, [showTurnAlert])
  const { subscribe, joinRoom, leaveRoom } = useRealtime()

  // H17: Join customer room for turn alerts
  const userIdRef = useRef(userId)
  useEffect(() => { userIdRef.current = userId }, [userId])

  useEffect(() => {
    if (!userId) return
    joinRoom(`customer:${userId}`)
    return () => { leaveRoom(`customer:${userId}`) }
  }, [userId, joinRoom, leaveRoom])

  useEffect(() => {
    if (!userId) return

    // Listen for notification:your-turn events
    const unsubYourTurn = subscribe('notification:your-turn', (event: any) => {
      const data = event?.data || event
      // Task 24: userId may ride inside data (new) or on the relayed envelope top level — accept both
      if (data?.userId === userId || event?.userId === userId) {
        const reservationId = data?.reservationId || data?.id
        // Sleep-state check: if the alert is suppressed (sleep mode), do not show
        if (reservationId && !shouldShowAlert(reservationId)) return
        const ticketNumber = data?.ticketNumber || data?.displayNumber || '---'
        const agencyName = data?.agencyName || ''
        // r21-8 — counter pointer from the enriched payload (name, falling
        // back to the counter number when the name is absent).
        const counter = (data?.counter || event?.counter) as { name?: string; number?: number } | undefined
        const counterName = counter
          ? (counter.name || (counter.number != null ? `#${counter.number}` : ''))
          : undefined

        turnAlertFiredAtRef.current = Date.now()
        setTurnAlertData({ reservationId, ticketNumber, agencyName, counterName })
        setShowTurnAlert(true)

        // Also fire a local notification (wakes phone, drops banner).
        // 0.6.126 — reservationId rides along so the notification posts under
        // the SAME stable tag+id as the native FCM service (dedupe: one
        // notification no matter which path fired first).
        import('@/lib/notification-channel').then(({ scheduleTurnNotification }) => {
          scheduleTurnNotification(
            turnAlertTitle(),
            turnAlertBody(ticketNumber, agencyName),
            ticketNumber,
            undefined,
            'called',
            { reservationId }
          )
        }).catch(() => {})
      }
    })

    // Also listen for queue:called events as backup
    const unsubQueueCalled = subscribe('queue:called', (event: any) => {
      const data = event?.data || event
      // Task 24: userId may ride inside data (new) or on the relayed envelope top level — accept both
      if (data?.userId === userId || event?.userId === userId) {
        const reservationId = data?.reservationId || data?.id
        // Sleep-state check: if the alert is suppressed (sleep mode), do not show
        if (reservationId && !shouldShowAlert(reservationId)) return
        const ticketNumber = data?.displayNumber || data?.ticketNumber || '---'
        const agencyName = data?.agencyName || ''
        // r21-8 — counter pointer (same shape as notification:your-turn).
        const counter = (data?.counter || event?.counter) as { name?: string; number?: number } | undefined
        const counterName = counter
          ? (counter.name || (counter.number != null ? `#${counter.number}` : ''))
          : undefined

        turnAlertFiredAtRef.current = Date.now()
        setTurnAlertData({ reservationId, ticketNumber, agencyName, counterName })
        setShowTurnAlert(true)

        import('@/lib/notification-channel').then(({ scheduleTurnNotification }) => {
          scheduleTurnNotification(
            turnAlertTitle(),
            turnAlertBody(ticketNumber, agencyName),
            ticketNumber,
            undefined,
            'called',
            { reservationId }
          )
        }).catch(() => {})
      }
    })

    return () => {
      unsubYourTurn()
      unsubQueueCalled()
    }
  }, [userId, subscribe])

  // Sync with sleep-state module: re-show alert ONCE when 10-min sleep expires,
  // and hide while sleeping.
  useEffect(() => {
    const unsub = subscribeSleep(() => {
      const rec = getSleepRecord()
      if (!rec) return
      if (isReactivationDue(rec.reservationId)) {
        markReactivationShown(rec.reservationId)
        setShowTurnAlert(true)
        // Fire local notification for reactivation
        if (turnAlertData) {
          import('@/lib/notification-channel').then(({ scheduleTurnNotification }) => {
            scheduleTurnNotification(
              turnAlertTitle(),
              turnAlertBody(turnAlertData.ticketNumber, turnAlertData.agencyName),
              turnAlertData.ticketNumber
            )
          }).catch(() => {})
        }
      } else if (!shouldShowAlert(rec.reservationId)) {
        // Sleeping or done — keep hidden
        setShowTurnAlert(false)
      }
    })
    return unsub
  }, [turnAlertData])

  const dismissTurnAlert = useCallback(() => {
    if (turnAlertData?.reservationId) {
      enterSleepMode(turnAlertData.reservationId)
    }
    closeTurnNotifications()
    // 0.6.126 — consume the native pending-turn-call so the FSI/tap launch
    // does not re-show an alert the user just dismissed.
    try {
      const status = (window as any)?.Capacitor?.Plugins?.BlastiNativeStatus;
      void status?.clearPendingTurnCall?.().catch?.(() => {});
    } catch { /* non-native shell */ }
    setShowTurnAlert(false)
  }, [turnAlertData])

  // ── 0.6.126 — Native pending-turn-call pickup (full-screen-intent half) ──
  // When the customer's app was DEAD/backgrounded, the call arrived as FCM:
  // BlastiFirebaseMessagingService posted the call-style notification AND
  // persisted the pending call. Tapping the notification (or the full-screen
  // intent over the keyguard) cold-starts/resumes the app — the socket event
  // can NEVER replay here. This effect reads the pending call on boot, on
  // resume (blasti:app-resume) and on visibility, and renders the same
  // full-screen call layout instantly. Stale (>5 min) or already-shown
  // pickups are dropped; natively-dismissed alerts never replay.
  useEffect(() => {
    if (!userId) return
    let cancelled = false
    const pickup = () => {
      try {
        const status = (window as any)?.Capacitor?.Plugins?.BlastiNativeStatus;
        if (!status?.getPendingTurnCall) return;
        void Promise.resolve(status.getPendingTurnCall()).then((pending: any) => {
          if (cancelled) return;
          const reservationId = pending?.reservationId || null;
          if (!reservationId) return;
          // Already showing this exact call (socket beat the pickup) — done.
          if (showTurnAlertRef.current && turnAlertDataRef.current?.reservationId === reservationId) return;
          const at = typeof pending?.at === 'number' ? pending.at : 0;
          // Stale (>5 min) → the call is long past; drop it + clear.
          if (!at || Date.now() - at > 5 * 60 * 1000) {
            void status.clearPendingTurnCall?.().catch?.(() => {});
            return;
          }
          // Sleep-mode suppression parity with the socket paths.
          if (!shouldShowAlert(reservationId)) return;
          // If the user ALREADY stopped this alert from the lock screen,
          // never replay it (swipe-to-stop parity).
          void wasTurnAlertDismissedNatively(at).then((dismissed) => {
            if (dismissed || cancelled) return;
            turnAlertFiredAtRef.current = Date.now();
            setTurnAlertData({
              reservationId,
              ticketNumber: pending?.ticketNumber || '---',
              agencyName: pending?.agencyName || '',
              counterName: pending?.counterName || undefined,
            });
            setShowTurnAlert(true);
            // Consumed — do not re-show on the next resume.
            void status.clearPendingTurnCall?.().catch?.(() => {});
          }).catch(() => {});
        }).catch(() => {});
      } catch { /* non-native shell / older APK */ }
    };
    pickup();
    const onVisible = () => {
      // Only pick up when the app is actually visible (visibilitychange also
      // fires when the app goes to the background).
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') pickup();
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('blasti:app-resume', pickup);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('blasti:app-resume', pickup);
    };
  }, [userId])

  // ── Lock-screen swipe-to-stop reconciliation (app-side half) ──────────
  // The user can stop the turn alert from the LOCK SCREEN itself — swipe the
  // OS notification away or tap its "Stop" action
  // (BlastiNotificationDismissReceiver records the dismissal natively).
  // When the app becomes visible again, an alert whose fire-time predates
  // that dismissal must NOT replay its full-screen banner + sound loop:
  // mirror the in-app slide-to-stop semantics (mark confirmed client-side so
  // the sound cannot restart, stop the loop, close OS notifications, sleep).
  useEffect(() => {
    const reconcile = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      if (!showTurnAlert || !turnAlertData?.reservationId) return;
      const firedAt = turnAlertFiredAtRef.current;
      if (!firedAt) return;
      void wasTurnAlertDismissedNatively(firedAt).then((dismissed) => {
        if (!dismissed) return;
        markReservationConfirmed(turnAlertData.reservationId as string);
        stopNotificationSound();
        closeTurnNotifications();
        enterSleepMode(turnAlertData.reservationId as string);
        setShowTurnAlert(false);
      });
    };
    document.addEventListener('visibilitychange', reconcile);
    return () => document.removeEventListener('visibilitychange', reconcile);
  }, [showTurnAlert, turnAlertData]);

  return { showTurnAlert, turnAlertData, dismissTurnAlert }
}
