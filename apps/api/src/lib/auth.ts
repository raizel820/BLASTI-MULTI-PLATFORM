/**
 * @blasti/api — JWT Authentication Module
 *
 * Replaces next-auth with custom JWT verification using jose.
 * Session tokens are created at login and verified on every authenticated request.
 * The token format is compatible with the existing NextAuth session cookie.
 */

import { jwtVerify, SignJWT, decodeJwt } from 'jose'
import type { Context } from 'hono'
// Secrecy-0.6.48 — HMAC attestation: proof that a native-platform claim
// really comes from the genuine desktop (Electron) / mobile (Android) binary.
import { verifyClientAttestation } from './client-attestation'

// ─── Types ─────────────────────────────────────────────────────────────────

export interface SessionUser {
  id: string
  username: string
  fullName: string
  role: string
  language: string
  avatarUrl: string | null
  agencyId: string | null
  /**
   * Security-0.6.13 — the client platform the token was minted for
   * ('web' | 'mobile' | 'desktop', from the x-blasti-client header at
   * login). Tokens minted for the mobile/desktop apps can NEVER touch the
   * admin API (requireAdmin / requireRole('SUPER_ADMIN') reject them),
   * regardless of role. Legacy tokens without the claim read as 'web'.
   */
  platform?: ClientPlatform
}

export interface SessionToken {
  id: string
  username: string
  fullName: string
  role: string
  language: string
  avatarUrl: string | null
  agencyId: string
  platform?: ClientPlatform
  iat?: number  // Phase 2b: issued-at claim for stale JWT detection
  /// 0.6.145 — SINGLE-DEVICE SESSION ENFORCEMENT: the id of the session this
  /// JWT belongs to. The account's `activeSessionId` (User row) is the ONLY
  /// accepted value once set — any other token (older login, other device)
  /// fails verification and the device is returned to its login screen.
  sid?: string
}

// ─── Client Platform Policy (Security-0.6.13) ──────────────────────────────

/**
 * The platform a session was minted for, as declared by the client via the
 * `x-blasti-client` header on every API request (see apps/web
 * lib/api-client.ts buildAuthHeaders — 'mobile' for the Capacitor shell,
 * 'desktop' for the Electron shell, 'web' for plain browsers).
 */
export type ClientPlatform = 'web' | 'mobile' | 'desktop'

/**
 * Which roles may hold a session on each platform. The mobile app serves
 * CUSTOMERS and AGENCY users; the desktop console is AGENCY-ONLY; the plain
 * web app (browser) hosts the admin console and accepts every role.
 * null = no restriction.
 */
const PLATFORM_ALLOWED_ROLES: Record<ClientPlatform, string[] | null> = {
  web: null,
  mobile: ['CUSTOMER', 'AGENCY_OWNER', 'AGENCY_STAFF'],
  desktop: ['AGENCY_OWNER', 'AGENCY_STAFF'],
}

/**
 * Read (and validate) the declared client platform from a request.
 *
 * Secrecy-0.6.48 — resolution order:
 *   1. SIGNED attestation (`x-blasti-attest`, HMAC-SHA256 with the app
 *      binary's secret — lib/client-attestation.ts). This is the ONLY
 *      trustworthy way to claim 'desktop'/'mobile'; it also carries a
 *      fresh timestamp + replay-protected nonce.
 *   2. Legacy `x-blasti-client` header — kept as a GRACE path for native
 *      apps already in the field (pre-0.6.48 builds). Each unattested
 *      native claim is logged so spoofing attempts are visible.
 *   3. Absent/unknown → 'web' (plain browsers, phone browsers included —
 *      a browser is NEVER treated as a native app: the distinction is the
 *      app shell itself — window.electronAPI / window.Capacitor — and its
 *      binary secret, never the user-agent or the screen size).
 *
 * The enforcement teeth stay in the platform claim baked into the JWT at
 * mint time and in requireAdmin's claim check.
 */
export function resolveClientPlatform(c: Context): ClientPlatform {
  // 1. Signed attestation wins — it proves the binary.
  const attest = verifyClientAttestation(c.req.header('x-blasti-attest'))
  if (attest.attested && attest.platform) {
    return attest.platform
  }

  // 2. Legacy grace path (pre-0.6.48 native builds in the field).
  const raw = (c.req.header('x-blasti-client') || '').toLowerCase().trim()
  if (raw === 'mobile' || raw === 'desktop') {
    // A SPOOF attempt: the client explicitly sent a bogus/absent attestation
    // while claiming to be a native app. Old genuine builds simply don't
    // send the header at all — both land here and keep the legacy grant,
    // but the attempt is logged for observability.
    if (c.req.header('x-blasti-attest')) {
      console.warn(
        `[AUTH] Attestation rejected (${attest.reason ?? 'unknown'}) for native claim '${raw}' — ` +
        'falling back to the legacy grant. If this repeats it is a forged client.',
      )
    }
    return raw
  }

  return 'web'
}

/**
 * Enforce the role×platform login matrix.
 *
 * Secrecy-0.6.48 — ACCOUNT-TYPE SECRECY: when the credentials are CORRECT
 * but this platform does not support the account's role, the caller gets
 * EXACTLY the same answer as a wrong password — generic 401
 * 'Invalid username or password'. We never say (nor hint) that the account
 * exists, what its type is, or which platforms support it. The server
 * simply compares the credentials against the roles ALLOWED here and, when
 * nothing matches, reports wrong credentials (user requirement:
 * "قارن المعلومات فقط بنوع الحسابات المسموحة وإن لم يوجد فأوصل رسالة أن
 *  المعلومات غير صحيحة").
 */
export function assertPlatformLoginAllowed(platform: ClientPlatform, role: string): void {
  const allowed = PLATFORM_ALLOWED_ROLES[platform]
  if (allowed === null || allowed.includes(role)) return
  // Same body, same status, same everything as the wrong-password path —
  // including for SUPER_ADMIN (an admin attempt from the apk/exe must not
  // even confirm that an admin account exists behind the username).
  throw new AuthError('Invalid username or password', 401)
}

/**
 * True when the session's mint platform may touch the ADMIN API. Only plain
 * web sessions (and legacy tokens without a claim) qualify.
 */
function platformMayUseAdminApi(platform: ClientPlatform | undefined): boolean {
  return platform !== 'mobile' && platform !== 'desktop'
}

// ─── Configuration ─────────────────────────────────────────────────────────

const FALLBACK_SECRET = 'blast1-d3v-s3cr3t-k3y-f0r-d3v3l0pm3nt-0nly'
export const SESSION_MAX_AGE = 30 * 24 * 60 * 60 // 30 days
// Task 81 — remember-me policy: the session may live AT MOST 3 days from
// login. While the customer actively uses the app the client refreshes the
// token (POST /auth/refresh), but the total window never exceeds 3 days.
export const REMEMBER_ME_MAX_AGE = 3 * 24 * 60 * 60 // 3 days

function getAuthSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET
  if (!secret) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('FATAL: NEXTAUTH_SECRET must be set in production')
    }
    return FALLBACK_SECRET
  }
  return secret
}

// ─── Short-TTL Auth User Cache (prevents DB lookup on every request at high VU) ──
const AUTH_USER_CACHE_TTL_MS = 5_000
const AUTH_USER_CACHE_MAX = 5_000
interface CachedAuthUser {
  value: { lastRoleChangeAt: Date | null; passwordHash: string | null; activeSessionId: string | null } | null
  expiresAt: number
}
const authUserCache = new Map<string, CachedAuthUser>()

export function invalidateAuthUserCache(userId?: string): void {
  if (userId) {
    authUserCache.delete(userId)
  } else {
    authUserCache.clear()
  }
}

async function getCachedAuthUser(userId: string) {
  const now = Date.now()
  const hit = authUserCache.get(userId)
  if (hit && hit.expiresAt > now) {
    return hit.value
  }
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { lastRoleChangeAt: true, passwordHash: true, activeSessionId: true },
  })
  if (authUserCache.size >= AUTH_USER_CACHE_MAX) {
    const oldestKey = authUserCache.keys().next().value
    if (oldestKey) authUserCache.delete(oldestKey)
  }
  authUserCache.set(userId, { value: user, expiresAt: now + AUTH_USER_CACHE_TTL_MS })
  return user
}

function getSecretKey(): Uint8Array {
  return new TextEncoder().encode(getAuthSecret())
}

// ─── Token Creation ────────────────────────────────────────────────────────

/**
 * Create a signed JWT session token for a user.
 * This replaces the NextAuth `encode()` function.
 * Task 81: `maxAgeSeconds` parametrizes the lifetime — remember-me logins
 * issue 3-day tokens, everything else keeps the 30-day default.
 * Security-0.6.13: `platform` bakes the minting client's platform into the
 * token (default 'web' for legacy callers) so requireAdmin can deny admin-API
 * access to sessions minted inside the mobile/desktop apps.
 */
export async function createSessionToken(user: SessionUser, maxAgeSeconds: number = SESSION_MAX_AGE, platform: ClientPlatform = 'web', sessionId?: string): Promise<string> {
  const secret = getSecretKey()
  const token = await new SignJWT({
    id: user.id,
    username: user.username,
    fullName: user.fullName,
    role: user.role,
    language: user.language,
    avatarUrl: user.avatarUrl ?? null,
    agencyId: user.agencyId ?? '',
    platform,
    // 0.6.145 — single-device enforcement: ride the session id when the
    // caller minted one. Tokens without sid stay valid only while the
    // account has no activeSessionId (legacy tokens until the next login).
    ...(sessionId ? { sid: sessionId } : {}),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime(`${maxAgeSeconds}s`)
    .sign(secret)
  return token
}

// ─── Token Verification ────────────────────────────────────────────────────

/**
 * Verify a JWT session token and return the decoded payload.
 * Returns null if the token is invalid or expired.
 *
 * Phase 2b: Optionally checks the `iat` (issued-at) claim against the user's
 * `lastRoleChangeAt` timestamp from the database. If the JWT was issued BEFORE
 * a role change, the token's role claim is stale — reject it and force
 * re-authentication.
 */
export async function verifySessionToken(token: string, options?: { checkStaleRole?: boolean }): Promise<SessionToken | null> {
  try {
    const secret = getSecretKey()
    // Phase 2d: Enforce HS256 algorithm to prevent algorithm confusion attacks.
    // Without this, an attacker could craft a token with alg: 'none' (bypassing
    // signature verification) or alg: 'RS256' (using the HS256 secret as an
    // RSA public key) to forge valid tokens.
    const { payload } = await jwtVerify(token, secret, { algorithms: ['HS256'] })
    const sessionToken = payload as unknown as SessionToken

    // ── Task 36: database-reset invalidation ─────────────────────────────────
    // scripts/reset-all.ts stamps .db-generation.json with the reset epoch.
    // EVERY session JWT issued before that moment is dead — even when its
    // signature still verifies and (while the API is still serving the deleted
    // pre-reset database file through its old handle) the account behind it
    // still "exists". Without this, a desktop or browser session survives a
    // full cloud reset and keeps loading the deleted account. The 1s grace
    // absorbs the JWT `iat` second-flooring: a token legitimately created in
    // the same wall-second as the epoch write must stay valid.
    const invalidationEpoch = getInvalidationEpochMs()
    if (invalidationEpoch !== null) {
      const issuedAt = sessionToken.iat
      if (!issuedAt || issuedAt * 1000 < invalidationEpoch - 1000) {
        console.warn(
          `[AUTH] Pre-reset session rejected: user=${sessionToken.id} (${sessionToken.username ?? 'unknown'}) ` +
          `iat=${issuedAt ?? 'none'} is older than resetEpoch=${invalidationEpoch} — forcing re-authentication`,
        )
        return null
      }
    }

    // Phase 2b/0.6.145: ONE user fetch per verified token serves both the
    // stale-role check (option-gated, unchanged) and the SINGLE-DEVICE
    // session gate (always on — this is what makes a second login anywhere
    // invalidate every other device's session for the account).
    if (sessionToken.id) {
      const user = await getCachedAuthUser(sessionToken.id)
      if (!user) {
        // Ghost session guard: the JWT signature is valid, but the account it
        // refers to no longer exists in the cloud database (e.g. the DB was
        // reset/re-seeded while a desktop or browser session survived).
        // Without this check the ghost token passed EVERY route and the first
        // write blew up with a raw Prisma P2003 FK violation (500) — e.g.
        // POST /api/agencies with ownerId pointing at a non-existent User.
        // A session for a non-existent account is not a session: force
        // re-authentication so the client can show the login screen with a
        // clear message instead of an "Internal server error".
        console.warn(
          `[AUTH] Ghost JWT rejected: user=${sessionToken.id} (${sessionToken.username ?? 'unknown'}) does not exist in the database — forcing re-authentication`,
        )
        return null
      }
      if (user) {
        // ── 0.6.145 — SINGLE-DEVICE SESSION GATE (always on) ──────────────
        // Once the account has an activeSessionId (set at every fresh
        // login/verify mint), only the token carrying THAT sid verifies.
        // Everything else — a login on another phone, an older browser
        // session, a token minted before the feature — is rejected, which
        // is what enforces "the same account cannot be opened on two
        // devices": the newest login wins, the older device is returned to
        // its login screen by the client's standard 401 handling.
        if (user.activeSessionId && sessionToken.sid !== user.activeSessionId) {
          console.warn(
            `[AUTH] Session replaced (single-device): user=${sessionToken.id} (${sessionToken.username ?? 'unknown'}) ` +
            `tokenSid=${sessionToken.sid ?? 'none'} != activeSession=${user.activeSessionId} — forcing re-authentication`,
          )
          return null
        }
        const iat = sessionToken.iat // seconds since epoch
        // Phase 2b — stale-role rejection stays OPTION-GATED exactly as
        // before (0.6.145 only widened the FETCH, not this rejection rule).
        if (options?.checkStaleRole && iat && user.lastRoleChangeAt) {
          // Round 15 FIX: compare in SECONDS on both sides. The JWT `iat`
          // claim has second resolution (floored), while lastRoleChangeAt
          // carries milliseconds — a token issued in the SAME second as the
          // role change compared iatMs (= second * 1000) < lastRoleChangeAt
          // (e.g. .500s) by up to 999ms and was rejected as "stale". That is
          // exactly the register → verify flow: the fresh session token was
          // 401'd ("Authentication required") whenever OTP verification
          // completed within the same second as account creation (always in
          // dev, often in production with fast OTP entry).
          const lastChangeSec = Math.floor(user.lastRoleChangeAt.getTime() / 1000)
          if (iat < lastChangeSec) {
            console.warn(
              `[AUTH] Stale JWT rejected: token iat=${new Date(iat * 1000).toISOString()} ` +
              `< lastRoleChangeAt=${user.lastRoleChangeAt.toISOString()} for user=${sessionToken.id}`,
            )
            return null
          }
        }
      }
    }
    return sessionToken
  } catch {
    return null
  }
}

// ─── Session Extraction from Hono Context ──────────────────────────────

const SESSION_COOKIE_NAME = 'next-auth.session-token'
const SECURE_COOKIE_NAME = '__Secure-next-auth.session-token'

/**
 * Extract the session token from the request (cookie or Authorization header).
 */
function extractTokenFromRequest(c: Context): string | null {
  // Try Authorization header first (for native clients)
  const authHeader = c.req.header('Authorization')
  if (authHeader?.startsWith('Bearer ')) {
    return authHeader.slice(7)
  }

  // Try session cookie
  const cookieHeader = c.req.header('Cookie') || ''
  const isSecure = process.env.NODE_ENV === 'production'
  const cookieName = isSecure ? SECURE_COOKIE_NAME : SESSION_COOKIE_NAME

  const cookies = cookieHeader.split(';').map(c => c.trim())
  for (const cookie of cookies) {
    if (cookie.startsWith(`${cookieName}=`)) {
      return cookie.slice(cookieName.length + 1)
    }
  }

  return null
}

/**
 * 0.6.145 — SINGLE-DEVICE SESSION ENFORCEMENT helpers.
 *
 * Read the `sid` claim off a session JWT WITHOUT verifying it. Callers use
 * this AFTER the request's authenticity was already established (requireAuth
 * / getSessionUser passed) to carry the SAME session id into a re-minted
 * token (refresh / refresh-session heal / agency-creation upgrade) — so a
 * kept-alive or upgraded session never fails the single-device gate.
 */
export function readSessionIdFromToken(token: string | null | undefined): string | undefined {
  if (!token) return undefined
  try {
    const payload = decodeJwt(token) as { sid?: string }
    return payload?.sid || undefined
  } catch {
    return undefined
  }
}

/**
 * Read the caller's session id from the request context (cookie or Bearer).
 */
export function readSessionIdFromContext(c: Context): string | undefined {
  try {
    return readSessionIdFromToken(extractTokenFromRequest(c))
  } catch {
    return undefined
  }
}

/**
 * Extract and verify the session from a Hono context.
 * Returns the user object or null if not authenticated.
 *
 * Phase 2b: Now checks for stale JWTs by comparing the token's `iat` claim
 * against the user's `lastRoleChangeAt` timestamp. If the JWT was issued
 * before a role change, it is rejected to prevent privilege escalation.
 */
export async function getSessionUser(c?: Context): Promise<SessionUser | null> {
  if (!c) return null
  try {
    const token = extractTokenFromRequest(c)
    if (!token) return null

    const payload = await verifySessionToken(token, { checkStaleRole: true })
    if (!payload?.id) return null

    return {
      id: payload.id,
      username: payload.username,
      fullName: payload.fullName,
      role: payload.role,
      language: payload.language,
      avatarUrl: payload.avatarUrl ?? null,
      agencyId: payload.agencyId ?? null,
      // Security-0.6.13 — mint platform rides with the session. Tokens
      // without the claim (pre-0.6.13) read as 'web' (legacy allowance).
      platform: payload.platform ?? 'web',
    }
  } catch {
    return null
  }
}

// ─── Error Class ───────────────────────────────────────────────────────────

export class AuthError extends Error {
  public statusCode: number

  constructor(message: string, statusCode: number = 401) {
    super(message)
    this.name = 'AuthError'
    this.statusCode = statusCode
  }
}

// ─── Auth Requirements (same API as original auth-guard.ts) ────────────────

import { db, getInvalidationEpochMs } from '@blasti/db'

/**
 * Requires authentication. Throws AuthError if not logged in.
 */
export async function requireAuth(c: Context): Promise<SessionUser> {
  const user = await getSessionUser(c)
  if (!user) {
    throw new AuthError('Authentication required', 401)
  }
  return user
}

/**
 * Requires SUPER_ADMIN role. Throws AuthError if not admin.
 *
 * Security-0.6.13 — PLATFORM GATE: sessions minted inside the mobile
 * (Capacitor) or desktop (Electron) apps are rejected even when the role is
 * SUPER_ADMIN. Those apps have nothing to do with the admin API; only
 * sessions minted for the plain web console (or legacy claim-less tokens)
 * may use it.
 */
export async function requireAdmin(c: Context): Promise<SessionUser> {
  const user = await requireAuth(c)
  if (user.role !== 'SUPER_ADMIN') {
    throw new AuthError('Admin access required', 403)
  }
  if (!platformMayUseAdminApi(user.platform)) {
    throw new AuthError('Admin API is not accessible from this app.', 403)
  }
  return user
}

/**
 * Requires auth + specific role(s). Throws AuthError if wrong role.
 * Security-0.6.13 — platform gate: a session minted inside the mobile/desktop
 * apps may not drive the ADMIN console, even when the role is SUPER_ADMIN.
 *
 * 0.6.72 — the gate keys on the CALLER'S ACTUAL ROLE, no longer on whether
 * 'SUPER_ADMIN' merely appears in the accepted-roles list. Mixed-role
 * surfaces that legitimately serve AGENCY_OWNER/AGENCY_STAFF from the
 * desktop/mobile workspace — above all POST /agencies (agency onboarding,
 * including the new-category path) and POST /agency-categories — used to be
 * unreachable from those apps with "Admin API is not accessible from this
 * app." (field incident: an owner could not get past the confirmation
 * page). Single-role admin surfaces (requireRole(c, 'SUPER_ADMIN'), logs,
 * server-logs, translation-agent, category admin ops) keep the exact same
 * protection: a SUPER_ADMIN session minted in an app is still rejected.
 */
export async function requireRole(c: Context, ...roles: string[]): Promise<SessionUser> {
  const user = await requireAuth(c)
  if (!roles.includes(user.role)) {
    throw new AuthError('Insufficient permissions', 403)
  }
  if (user.role === 'SUPER_ADMIN' && !platformMayUseAdminApi(user.platform)) {
    throw new AuthError('Admin API is not accessible from this app.', 403)
  }
  return user
}

/**
 * Requires auth + verifies the user has access to the specified agency.
 */
export async function requireAgencyAccess(c: Context, agencyId: string): Promise<SessionUser> {
  const user = await requireAuth(c)
  if (user.role === 'SUPER_ADMIN') return user
  if (user.role === 'CUSTOMER') {
    throw new AuthError('Customers cannot access agency resources', 403)
  }
  const ownership = await verifyAgencyOwnership(user.id, agencyId)
  if (!ownership) {
    throw new AuthError('You do not have access to this agency', 403)
  }
  return user
}

/**
 * Requires auth + verifies the authenticated user owns the resource (or is SUPER_ADMIN).
 */
export async function requireResourceOwnership(c: Context, resourceUserId: string): Promise<SessionUser> {
  const user = await requireAuth(c)
  if (user.role === 'SUPER_ADMIN') return user
  if (user.id !== resourceUserId) {
    throw new AuthError('You do not have access to this resource', 403)
  }
  return user
}

// ─── Staff Permission Verification (Phase 2b) ───────────────────────────────

/**
 * Staff permission field names on the AgencyStaff model.
 * These correspond to the boolean columns added in Phase 2 (+ Task 37-c).
 */
export type StaffPermission =
  | 'canManageQueue'
  | 'canManageServices'
  | 'canManageStaff'
  | 'canViewAnalytics'
  | 'canManageBranches'
  | 'canManageWorkingHours'
  | 'canExportData'
  | 'canManageProfile'
  // Task 37-c: 2-tier staff authority — manager-only grants the owner can
  // limit per staff member. canManageQueue/canViewAnalytics stay ALWAYS-SHARED.
  | 'canCreateBranches'
  | 'canDeleteBranches'
  | 'canPurchaseSubscription'
  | 'canManageSubscription'

/** Every StaffPermission key, used to build full-true maps for owners. */
export const STAFF_PERMISSION_KEYS: StaffPermission[] = [
  'canManageQueue',
  'canManageServices',
  'canManageStaff',
  'canViewAnalytics',
  'canManageBranches',
  'canManageWorkingHours',
  'canExportData',
  'canManageProfile',
  'canCreateBranches',
  'canDeleteBranches',
  'canPurchaseSubscription',
  'canManageSubscription',
]

/** Role of the caller inside an agency (Task 37-c authority model). */
export type AgencyRole = 'OWNER' | 'MANAGER' | 'STAFF'

export interface AgencyAuthority {
  isOwner: boolean
  role: AgencyRole | null
  staffId: string | null
  /**
   * 0.6.105 — the caller's assigned branch (AgencyStaff.branchId). Owners
   * have no staff row → null (agency-wide scope). Staff/manager device-manager
   * views use it to scope paired PCs + counters to THEIR branch.
   */
  branchId: string | null
  permissions: Record<StaffPermission, boolean>
}

function allPermissionsTrue(): Record<StaffPermission, boolean> {
  const map = {} as Record<StaffPermission, boolean>
  for (const key of STAFF_PERMISSION_KEYS) map[key] = true
  return map
}

/**
 * Task 37-c: resolve the caller's authority inside an agency.
 *
 * - OWNER: resolved via Agency.ownerId — isOwner=true, ALL permissions true,
 *   staffId=null (owners have no AgencyStaff row).
 * - MANAGER/STAFF: resolved via the ACTIVE AgencyStaff row — role + the
 *   normalized boolean columns.
 * - Nobody: nulls + all-false (the record itself is still returned so callers
 *   can render a consistent shape).
 *
 * SUPER_ADMIN is intentionally NOT handled here — callers decide how the
 * platform admin bypasses (usually by treating them as owner upstream).
 */
export async function getAgencyAuthority(userId: string, agencyId: string): Promise<AgencyAuthority> {
  const ownership = await db.agency.findFirst({
    where: { id: agencyId, ownerId: userId },
    select: { id: true },
  })
  if (ownership) {
    return { isOwner: true, role: 'OWNER', staffId: null, branchId: null, permissions: allPermissionsTrue() }
  }

  const staffRow = await db.agencyStaff.findFirst({
    where: { userId, agencyId, isActive: true },
  })
  if (staffRow) {
    const role: AgencyRole = staffRow.role === 'OWNER' ? 'OWNER' : staffRow.role === 'MANAGER' ? 'MANAGER' : 'STAFF'
    const permissions = {} as Record<StaffPermission, boolean>
    for (const key of STAFF_PERMISSION_KEYS) {
      permissions[key] = Boolean((staffRow as Record<string, unknown>)[key])
    }
    return { isOwner: role === 'OWNER', role, staffId: staffRow.id, branchId: staffRow.branchId ?? null, permissions }
  }

  const none = {} as Record<StaffPermission, boolean>
  for (const key of STAFF_PERMISSION_KEYS) none[key] = false
  return { isOwner: false, role: null, staffId: null, branchId: null, permissions: none }
}

/**
 * Task 37-c: require the caller to hold EVERY listed permission inside an
 * agency. Resolution order:
 *   1. requireAuth (401 when anonymous)
 *   2. SUPER_ADMIN passes (platform admin bypass)
 *   3. Agency owner passes (Agency.ownerId)
 *   4. ACTIVE AgencyStaff row must carry ALL listed permissions
 * On failure: AuthError 403 with a single detectable string:
 *   'PERMISSION_DENIED:<permission>' (first missing permission wins).
 */
export async function requireAgencyAuthority(
  c: Context,
  agencyId: string,
  permission: StaffPermission | StaffPermission[],
): Promise<SessionUser> {
  const user = await requireAuth(c)

  if (user.role === 'SUPER_ADMIN') return user

  const required = Array.isArray(permission) ? permission : [permission]
  const authority = await getAgencyAuthority(user.id, agencyId)

  if (authority.isOwner) return user

  for (const perm of required) {
    if (!authority.permissions[perm]) {
      throw new AuthError(`PERMISSION_DENIED:${perm}`, 403)
    }
  }
  return user
}

/**
 * Requires the authenticated user to have a specific staff permission.
 * Performs a LIVE database lookup to prevent stale JWT privilege escalation.
 *
 * Problem: The JWT payload doesn't include granular boolean permissions.
 * If an admin changes a staff member's permissions, the old JWT would still
 * grant the old permissions. This function queries the DB every time to get
 * the current state of the staff record.
 *
 * Bypasses:
 * - SUPER_ADMIN always passes (no staff record needed)
 * - Agency owners always pass (isOwner check)
 */
export async function requireStaffPermission(
  c: Context,
  agencyId: string,
  permission: StaffPermission
): Promise<SessionUser> {
  const user = await requireAuth(c)

  // Super admins bypass permission checks
  if (user.role === 'SUPER_ADMIN') return user

  // Agency owners bypass permission checks
  const ownership = await verifyAgencyOwnership(user.id, agencyId)
  if (ownership?.isOwner) return user

  // Live DB lookup for staff permissions — prevents stale JWT privilege escalation
  const staffRecord = await db.agencyStaff.findFirst({
    where: { userId: user.id, agencyId, isActive: true },
    select: { [permission]: true },
  })

  if (!staffRecord || !staffRecord[permission]) {
    throw new AuthError(`You do not have the ${permission} permission`, 403)
  }

  return user
}

// ─── Agency Ownership Verification ────────────────────────────────────────

export async function getUserAgencyId(userId: string): Promise<string | null> {
  const ownedAgency = await db.agency.findFirst({
    where: { ownerId: userId },
    // Task 43: WITHOUT an explicit order, SQLite's pick among multiple owned
    // agencies is undefined — login/ownership/sync could each bind a DIFFERENT
    // agency (split-brain: branches visible in webapp, empty on desktop).
    // Deterministic: the OLDEST owned agency wins everywhere.
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  if (ownedAgency) return ownedAgency.id

  const staffRecord = await db.agencyStaff.findFirst({
    where: { userId, isActive: true },
    select: { agencyId: true },
  })
  return staffRecord?.agencyId ?? null
}

export async function verifyAgencyOwnership(
  userId: string,
  requestedAgencyId?: string | null
): Promise<{ agencyId: string; isOwner: boolean } | null> {
  const ownedAgency = await db.agency.findFirst({
    where: { ownerId: userId },
    // Task 43: same deterministic pick as getUserAgencyId/resolveUserAgencyId.
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  if (ownedAgency) {
    if (requestedAgencyId && requestedAgencyId !== ownedAgency.id) return null
    return { agencyId: ownedAgency.id, isOwner: true }
  }

  const staffRecord = await db.agencyStaff.findFirst({
    where: { userId, isActive: true },
    select: { agencyId: true },
  })
  if (staffRecord) {
    if (requestedAgencyId && requestedAgencyId !== staffRecord.agencyId) return null
    return { agencyId: staffRecord.agencyId, isOwner: false }
  }

  return null
}

export async function resolveUserAgencyId(user: SessionUser): Promise<string | null> {
  if (user.agencyId) return user.agencyId
  if (user.role === 'SUPER_ADMIN') return null
  const ownedAgency = await db.agency.findFirst({
    where: { ownerId: user.id },
    // Task 43: same deterministic pick as getUserAgencyId/verifyAgencyOwnership.
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  if (ownedAgency) return ownedAgency.id
  const staffRecord = await db.agencyStaff.findFirst({
    where: { userId: user.id, isActive: true },
    select: { agencyId: true },
  })
  return staffRecord?.agencyId ?? null
}

/**
 * Converts an AuthError (or any error) into a Hono JSON response.
 */
export function authErrorResponse(error: unknown): { success: boolean; error: string; status: number } {
  if (error instanceof AuthError) {
    return { success: false, error: error.message, status: error.statusCode }
  }
  console.error('[AUTH] Unexpected error:', error)
  return { success: false, error: 'Internal server error', status: 500 }
}
