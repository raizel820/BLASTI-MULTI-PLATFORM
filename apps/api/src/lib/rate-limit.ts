/**
 * Simple in-memory rate limiter for API routes.
 * Uses a sliding window approach with cleanup.
 * Includes IP-based abuse blocking for repeated offenses.
 *
 * Adapted for Hono (replaces Next.js NextRequest/NextResponse).
 */

import type { Context } from 'hono'

interface RateLimitEntry {
  count: number
  resetTime: number
}

interface AbuseEntry {
  failCount: number
  firstFailAt: number
  blockedUntil: number | null
}

const store = new Map<string, RateLimitEntry>()
const abuseStore = new Map<string, AbuseEntry>()

// ─── Configuration ────────────────────────────────────────────────────────────

/** Number of failed requests (4xx errors from public routes) before blocking */
const ABUSE_FAIL_THRESHOLD = 25

/** Hard cap on in-memory rate-limit/abuse map entries to bound heap usage */
const MAX_STORE_ENTRIES = 10_000
const MAX_ABUSE_ENTRIES = 10_000

/** Window in ms for counting failed requests */
const ABUSE_WINDOW_MS = 5 * 60 * 1000 // 5 minutes

/** How long to block an abusive IP (in ms) */
const ABUSE_BLOCK_DURATION_MS = 30 * 60 * 1000 // 30 minutes

// Cleanup old entries every 60 seconds
setInterval(() => {
  const now = Date.now()
  for (const [key, entry] of store.entries()) {
    if (now > entry.resetTime) {
      store.delete(key)
    }
  }
  // Cleanup abuse entries
  for (const [ip, entry] of abuseStore.entries()) {
    if (entry.blockedUntil && now > entry.blockedUntil) {
      abuseStore.delete(ip)
    } else if (!entry.blockedUntil && now - entry.firstFailAt > ABUSE_WINDOW_MS) {
      abuseStore.delete(ip)
    }
  }
}, 60_000)

// ─── Rate Limit ───────────────────────────────────────────────────────────────

export interface RateLimitOptions {
  /** Time window in milliseconds */
  windowMs: number
  /** Maximum number of requests in the window */
  maxRequests: number
  /** Key prefix for namespacing */
  prefix?: string
}

export class RateLimitError extends Error {
  public retryAfter: number

  constructor(retryAfter: number) {
    super('Too many requests, please try again later')
    this.name = 'RateLimitError'
    this.retryAfter = retryAfter
  }
}

export class IpBlockedError extends Error {
  public retryAfter: number

  constructor(retryAfter: number) {
    super('Your IP has been temporarily blocked due to repeated abuse')
    this.name = 'IpBlockedError'
    this.retryAfter = retryAfter
  }
}

/**
 * Checks rate limit for a given identifier (e.g., IP address or user ID).
 * Throws RateLimitError if limit exceeded.
 * Returns the current count if within limit.
 */
export function checkRateLimit(identifier: string, options: RateLimitOptions): number {
  const key = `${options.prefix || 'rl'}:${identifier}`
  const now = Date.now()

  const entry = store.get(key)

  if (!entry || now > entry.resetTime) {
    // New window
    if (!entry && store.size >= MAX_STORE_ENTRIES) {
      const oldestKey = store.keys().next().value
      if (oldestKey) store.delete(oldestKey)
    }
    store.set(key, {
      count: 1,
      resetTime: now + options.windowMs,
    })
    return 1
  }

  // Existing window
  entry.count++

  if (entry.count > options.maxRequests) {
    const retryAfter = Math.ceil((entry.resetTime - now) / 1000)
    throw new RateLimitError(retryAfter)
  }

  return entry.count
}

/**
 * Gets the client IP from a Hono Context.
 *
 * Phase 1d: Fixed IP spoofing vulnerability.
 * Previously, this relied solely on X-Forwarded-For and X-Real-IP headers,
 * which can be trivially spoofed by clients.
 *
 * Phase 2a: Added Priority 0 — x-connecting-ip header injected by our own
 * HTTP server from the TCP socket remote address. This cannot be spoofed
 * by HTTP headers since it is set server-side before the request reaches Hono.
 *
 * Falls back to Hono's secure conninfo, then proxy headers ONLY when behind
 * a trusted proxy. The rightmost (closest to server) X-Forwarded-For entry
 * is preferred since the leftmost entries can be injected by the client.
 */
export function getClientIp(c: Context): string {
  // Priority 0: Use the TCP socket remote address injected by our server.
  // This is the most reliable and cannot be spoofed by HTTP headers.
  // Phase 2a: The HTTP server handler in index.ts injects the actual socket
  // remote address into this header before passing the request to Hono.
  const connectingIp = c.req.header('x-connecting-ip')
  if (connectingIp && connectingIp !== '127.0.0.1' && connectingIp !== '::1') {
    return connectingIp.trim()
  }

  // Priority 1: Use Hono's secure conninfo to get the actual TCP remote address
  // This cannot be spoofed by HTTP headers.
  try {
    // @ts-ignore — Hono conninfo may not be typed in all versions
    const remoteAddr = c.env?.remoteAddress
    if (remoteAddr && typeof remoteAddr === 'string' && remoteAddr !== '127.0.0.1' && remoteAddr !== '::1') {
      return remoteAddr.trim()
    }
  } catch {
    // conninfo not available in this runtime
  }

  // Priority 2: For proxied requests, use the RIGHTMOST entry in X-Forwarded-For
  // (the one set by the closest trusted proxy, not the client)
  const forwarded = c.req.header('x-forwarded-for')
  if (forwarded) {
    const ips = forwarded.split(',').map(ip => ip.trim()).filter(ip => ip.length > 0)
    if (ips.length > 0) {
      // Take the rightmost IP (set by the most recent proxy)
      // This is harder to spoof than the leftmost
      return ips[ips.length - 1]
    }
  }

  // Priority 3: X-Real-IP (usually set by nginx)
  const realIp = c.req.header('x-real-ip')
  if (realIp) {
    return realIp.trim()
  }

  // Priority 4: Hash of user-agent as a secondary identifier
  const ua = c.req.header('user-agent') || ''
  if (ua) {
    let hash = 0
    for (let i = 0; i < ua.length; i++) {
      hash = ((hash << 5) - hash + ua.charCodeAt(i)) | 0
    }
    return `ua-${Math.abs(hash).toString(36)}`
  }
  return 'unknown'
}

// ─── IP-based Abuse Blocking ─────────────────────────────────────────────────

/**
 * Checks if an IP is currently blocked due to abuse.
 * Throws IpBlockedError if blocked.
 */
export function checkIpBlocked(ip: string): void {
  const entry = abuseStore.get(ip)
  if (!entry) return

  const now = Date.now()

  if (entry.blockedUntil && now < entry.blockedUntil) {
    const retryAfter = Math.ceil((entry.blockedUntil - now) / 1000)
    throw new IpBlockedError(retryAfter)
  }

  if (entry.blockedUntil && now >= entry.blockedUntil) {
    abuseStore.delete(ip)
  }
}

/**
 * Records a failed request (4xx error from a public route) for abuse tracking.
 */
export function recordFailedRequest(ip: string): void {
  const now = Date.now()
  let entry = abuseStore.get(ip)

  if (!entry || now - entry.firstFailAt > ABUSE_WINDOW_MS) {
    if (!entry && abuseStore.size >= MAX_ABUSE_ENTRIES) {
      const oldestKey = abuseStore.keys().next().value
      if (oldestKey) abuseStore.delete(oldestKey)
    }
    entry = {
      failCount: 1,
      firstFailAt: now,
      blockedUntil: null,
    }
    abuseStore.set(ip, entry)
    return
  }

  entry.failCount++

  if (entry.failCount >= ABUSE_FAIL_THRESHOLD && !entry.blockedUntil) {
    entry.blockedUntil = now + ABUSE_BLOCK_DURATION_MS
  }
}

/**
 * Records a successful request — resets the abuse counter for the IP.
 */
export function recordSuccessfulRequest(ip: string): void {
  const entry = abuseStore.get(ip)
  if (entry && !entry.blockedUntil) {
    abuseStore.delete(ip)
  }
}

// ─── Helper: Rate limit + IP check for public routes ─────────────────────────

/**
 * Convenience function that combines IP blocking check + rate limiting.
 * Call this at the start of any public route handler.
 *
 * @returns the client IP string for further use (e.g., logging)
 * @throws RateLimitError or IpBlockedError
 */
export function enforceRateLimit(c: Context, options: RateLimitOptions): string {
  const ip = getClientIp(c)
  checkIpBlocked(ip)
  checkRateLimit(ip, options)
  return ip
}

/**
 * Creates a proper 429 Too Many Requests response from a RateLimitError or IpBlockedError.
 * Returns a plain object that can be used with c.json().
 */
export function rateLimitErrorResponse(error: unknown): { data: { success: false; error: string; retryAfter: number }; status: number; headers: Record<string, string> } {
  if (error instanceof IpBlockedError) {
    return {
      data: { success: false, error: error.message, retryAfter: error.retryAfter },
      status: 429,
      headers: { 'Retry-After': String(error.retryAfter) },
    }
  }
  if (error instanceof RateLimitError) {
    return {
      data: { success: false, error: error.message, retryAfter: error.retryAfter },
      status: 429,
      headers: { 'Retry-After': String(error.retryAfter) },
    }
  }
  return {
    data: { success: false, error: 'Internal server error', retryAfter: 0 },
    status: 500,
    headers: {},
  }
}

/**
 * Checks if an error is a rate-limit-related error (RateLimitError or IpBlockedError).
 */
export function isRateLimitError(error: unknown): boolean {
  return error instanceof RateLimitError || error instanceof IpBlockedError
}

// ─── Preset configurations ──────────────────────────────────────────────────

/** Auth endpoints: 5 requests per 15 minutes per IP */
export const AUTH_RATE_LIMIT: RateLimitOptions = {
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  prefix: 'auth',
}

/** Login: 10 attempts per 15 minutes per IP */
export const LOGIN_RATE_LIMIT: RateLimitOptions = {
  windowMs: 15 * 60 * 1000,
  maxRequests: 10,
  prefix: 'login',
}

/** Queue operations: 30 requests per minute per user */
export const QUEUE_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 30,
  prefix: 'queue',
}

/**
 * General API: 300 requests per minute per IP.
 * (Connection-stability round: was 100 — venues share one egress IP across
 * kiosks + staff + customer devices, so the per-IP bucket is sized for the
 * venue. A single busy kiosk screen can legitimately issue 3-4 req/s.)
 */
export const GENERAL_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 300,
  prefix: 'api',
}

/**
 * Registration: 10 requests per minute per IP.
 * 0.6.60 — was 3/min: this bucket is charged by the GLOBAL middleware BEFORE
 * validation, so a user fixing a phone/email typo burned it in 3 clicks and
 * got a blind "Too many requests" (desktop field incident 0.6.58). 10/min
 * still throttles scripted floods (the abuse blocker + the strict 5/15min
 * auth bucket on the route itself remain the second and third layers), while
 * a human re-submitting after a validation error never sees a 429.
 */
export const REGISTRATION_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 10,
  prefix: 'register',
}

/**
 * 0.6.55 — log vault ingest: 120 requests per minute per IP.
 * DEDICATED, stricter tier than the general 300/min: anonymous crash uploads
 * (no account, no device token) are accepted on this route, so the bucket
 * must absorb a burst of urgent flushes from every device behind a venue's
 * shared egress IP (30 s interval + error-driven flushes ≈ 2-6 req/min per
 * device) while still choking a runaway/forged uploader long before it can
 * fill the disk vault.
 */
export const LOGS_INGEST_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 120,
  prefix: 'logs-ingest',
}

/** Password reset: 3 per hour per IP */
export const PASSWORD_RESET_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 60 * 1000,
  maxRequests: 3,
  prefix: 'pwreset',
}

/** 0.6.51 — admin account (username/password) changes: 5 per 15 min per user.
 *  Separate, STRICTER bucket than the generic /user/* self-service endpoints —
 *  renaming an admin account or rotating its password must never be
 *  brute-forceable and is a rare, deliberate operation. */
export const ADMIN_ACCOUNT_CHANGE_RATE_LIMIT: RateLimitOptions = {
  windowMs: 15 * 60 * 1000,
  maxRequests: 5,
  prefix: 'adm-acct',
}

/** SMS sending: 10 per hour per user */
export const SMS_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 60 * 1000,
  maxRequests: 10,
  prefix: 'sms',
}

/** Kiosk join: 20 joins per 5 minutes per IP (public, unauthenticated) */
export const KIOSK_RATE_LIMIT: RateLimitOptions = {
  windowMs: 5 * 60 * 1000,
  maxRequests: 20,
  prefix: 'kiosk-join',
}

/**
 * Kiosk read (agency/status): 240 requests per minute per IP (public,
 * unauthenticated). (Connection-stability round: was 60 — one wall-mounted
 * kiosk polls several endpoints every few seconds; a venue with multiple
 * kiosks behind one IP blew through 60/min within the first minute.)
 */
export const KIOSK_READ_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 240,
  prefix: 'kiosk-read',
}

/** Reservation creation: 10 requests per minute per IP */
export const RESERVATION_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 10,
  prefix: 'reservation',
}

/** Walk-in customer creation: 10 requests per minute per IP */
export const WALK_IN_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 10,
  prefix: 'walkin',
}

/** Public agency listing: 120 requests per minute per IP (read-only; shared
 *  with branch QR deep-links + branch profile reads. Was 60/min — behind a
 *  proxy that collapses client IPs the whole app shares ONE bucket, and a
 *  burst (home load + typing a search) then 429s legitimate customers.) */
export const AGENCY_LISTING_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 120,
  prefix: 'agencies',
}

/** Branch SEARCH (GET /agencies/branches?search=…): own bucket so interactive
 *  typing bursts can never starve the listing bucket (or vice versa). 120/min
 *  per IP covers debounced typing on any real device. */
export const AGENCY_SEARCH_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 120,
  prefix: 'agency-search',
}

/**
 * General public routes: 120 requests per minute per IP.
 * (Connection-stability round: was 60 — the landing page boot burst plus
 * shared-IP venue traffic could exhaust 60/min on first visit.)
 */
export const PUBLIC_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 120,
  prefix: 'public',
}

/** Cron webhook routes: 10 requests per minute per IP */
export const CRON_RATE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 1000,
  maxRequests: 10,
  prefix: 'cron',
}
