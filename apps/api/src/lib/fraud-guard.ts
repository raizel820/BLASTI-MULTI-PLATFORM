/**
 * fraud-guard.ts — PLATFORM FRAUD GUARD (0.6.164)
 *
 * Five admin-toggled defenses, persisted as PlatformSetting `fraud.*` keys
 * (each independently enable/disable from Platform Settings → Fraud Guard):
 *
 *  1. fraud.phone_registry      — Persistent Phone Hash Registry
 *     ("consumed_free_trials"): a SHA-256 hash of every VERIFIED phone that
 *     claimed the free-plan benefit on an agency account. Rows are PERMANENT
 *     (they outlive account deletion) so the same number can never claim a
 *     second free plan/trial. Purged only by the admin app reset; exportable
 *     from the Data Manager.
 *  2. fraud.email_normalization — Gmail canonicalization before uniqueness
 *     checks: dots and +aliases are stripped (a.b+1@gmail.com → ab@gmail.com)
 *     so one Gmail inbox cannot pre-register itself twice.
 *  3. fraud.disposable_email    — registrations using known temporary /
 *     disposable email domains are rejected. Applies to ALL account types.
 *  4. fraud.device_fingerprint  — Android ID (APK) / browser fingerprint
 *     hashes are captured on signup + agency creation and rate-limited
 *     alongside the client IP on the agency-creation endpoints.
 *  5. fraud.qr_binding          — Fixed QR & Public Link Binding: when an
 *     agency/branch is deleted its public codes (customCode / subCode) are
 *     tombstoned and can NEVER be re-issued, so daily account switching
 *     breaks the printed door-poster QR and saved booking bookmarks instead
 *     of silently re-pointing them at a new account.
 *
 * Every check FAILS OPEN on storage errors — a broken registry must never
 * wedge the registration funnel; the toggle itself is the kill switch.
 */

import { createHash } from 'crypto'
import { db } from '@blasti/db'
import { normalizeAlgerianPhoneInput } from './validations'
import { checkRateLimit, getClientIp, type RateLimitOptions } from './rate-limit'

// ─── Settings ───────────────────────────────────────────────────────────────

export type FraudGuardKey =
  | 'phone_registry'
  | 'email_normalization'
  | 'disposable_email'
  | 'device_fingerprint'
  | 'qr_binding'

const FRAUD_KEYS: FraudGuardKey[] = [
  'phone_registry',
  'email_normalization',
  'disposable_email',
  'device_fingerprint',
  'qr_binding',
]

const SETTING_PREFIX = 'fraud.'

export interface FraudGuardSettings {
  phone_registry: boolean
  email_normalization: boolean
  disposable_email: boolean
  device_fingerprint: boolean
  qr_binding: boolean
}

/** Read all five toggles. Defaults: ALL ON (the platform ships protected). */
export async function getFraudGuardSettings(): Promise<FraudGuardSettings> {
  const settings: FraudGuardSettings = {
    phone_registry: true,
    email_normalization: true,
    disposable_email: true,
    device_fingerprint: true,
    qr_binding: true,
  }
  try {
    const rows = await db.platformSetting.findMany({
      where: { key: { startsWith: SETTING_PREFIX } },
    })
    for (const row of rows) {
      const key = row.key.slice(SETTING_PREFIX.length) as FraudGuardKey
      if (!FRAUD_KEYS.includes(key)) continue
      settings[key] = row.value === 'true'
    }
  } catch {
    // Fail-open: settings unreadable → the shipped defaults (all ON) apply.
  }
  return settings
}

/** Persist one toggle. Unknown keys throw. */
export async function setFraudGuardSetting(key: FraudGuardKey, enabled: boolean): Promise<void> {
  if (!FRAUD_KEYS.includes(key)) throw new Error(`INVALID_FRAUD_GUARD_KEY:${key}`)
  await db.platformSetting.upsert({
    where: { key: `${SETTING_PREFIX}${key}` },
    create: { key: `${SETTING_PREFIX}${key}`, value: enabled ? 'true' : 'false' },
    update: { value: enabled ? 'true' : 'false' },
  })
}

// ─── 2. Email normalization + 3. disposable blocking ───────────────────────

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com'])

/** Canonical Gmail local part: dots + "+alias" suffixes removed. */
function gmailCanonicalLocal(local: string): string {
  const bare = local.split('+', 1)[0] ?? local
  return bare.replace(/\./g, '')
}

export interface NormalizedEmail {
  /** lowercased/trimmed input as it will be STORED (original local part). */
  stored: string
  /** Collision-canonical form: gmail dots/+aliases collapsed. */
  canonical: string
  isGmail: boolean
  domain: string
}

/**
 * Normalize an email for uniqueness checks (fraud.email_normalization):
 *  · always lowercase + trim;
 *  · Gmail/Googlemail: strip dots and +aliases from the local part and map
 *    googlemail.com → gmail.com (they are the same inbox).
 * The STORED email keeps the user's original spelling — only comparisons are
 * canonicalized, so we never mangle what the user typed.
 */
export function normalizeEmailForCheck(email: string | null | undefined): NormalizedEmail | null {
  const trimmed = (email ?? '').trim().toLowerCase()
  if (!trimmed || !trimmed.includes('@') || trimmed.startsWith('@') || trimmed.endsWith('@')) return null
  const at = trimmed.lastIndexOf('@')
  const local = trimmed.slice(0, at)
  const domain = trimmed.slice(at + 1)
  const gmailDomain = GMAIL_DOMAINS.has(domain) ? 'gmail.com' : domain
  const isGmail = GMAIL_DOMAINS.has(domain)
  return {
    stored: trimmed,
    canonical: isGmail ? `${gmailCanonicalLocal(local)}@gmail.com` : `${local}@${domain}`,
    isGmail,
    domain: gmailDomain,
  }
}

/**
 * True when a new email collides with an EXISTING one under the
 * normalization rules. Runs an exact match first (indexed), then — for Gmail
 * inputs — a canonical sweep over the (bounded) gmail/googlemail user base.
 */
export async function emailCollidesNormalized(
  email: string,
  opts: { excludeUserId?: string; excludePendingId?: string } = {},
): Promise<{ collides: boolean; reason: string | null }> {
  const settings = await getFraudGuardSettings()
  const normalized = normalizeEmailForCheck(email)
  if (!normalized) return { collides: false, reason: null }

  // Fast path: exact stored match (always enforced — even with the toggle
  // OFF this is just the pre-existing unique-constraint check).
  const exactUser = await db.user.findFirst({
    where: { email: normalized.stored, ...(opts.excludeUserId ? { id: { not: opts.excludeUserId } } : {}) },
    select: { id: true },
  })
  if (exactUser) return { collides: true, reason: 'email_in_use' }
  const exactPending = await db.pendingRegistration.findFirst({
    where: { email: normalized.stored, ...(opts.excludePendingId ? { id: { not: opts.excludePendingId } } : {}) },
    select: { id: true },
  })
  if (exactPending) return { collides: true, reason: 'email_in_use' }

  if (!settings.email_normalization || !normalized.isGmail) {
    return { collides: false, reason: null }
  }

  // Gmail canonical sweep — compare canonical forms in JS (dots/+aliases are
  // not expressible as a SQL filter without storing a derived column).
  const candidates = await db.user.findMany({
    where: { email: { endsWith: '@gmail.com' }, ...(opts.excludeUserId ? { id: { not: opts.excludeUserId } } : {}) },
    select: { email: true },
  })
  const candidatesPending = await db.pendingRegistration.findMany({
    where: { email: { endsWith: '@gmail.com' }, ...(opts.excludePendingId ? { id: { not: opts.excludePendingId } } : {}) },
    select: { email: true },
  })
  // googlemail.com spellings count too.
  const googlemailUsers = await db.user.findMany({
    where: { email: { endsWith: '@googlemail.com' }, ...(opts.excludeUserId ? { id: { not: opts.excludeUserId } } : {}) },
    select: { email: true },
  })
  const googlemailPending = await db.pendingRegistration.findMany({
    where: { email: { endsWith: '@googlemail.com' }, ...(opts.excludePendingId ? { id: { not: opts.excludePendingId } } : {}) },
    select: { email: true },
  })

  const targetLocal = gmailCanonicalLocal(normalized.stored.slice(0, normalized.stored.lastIndexOf('@')))
  for (const row of [...candidates, ...candidatesPending, ...googlemailUsers, ...googlemailPending]) {
    const other = normalizeEmailForCheck(row.email)
    if (!other || !other.isGmail) continue
    if (gmailCanonicalLocal(other.stored.slice(0, other.stored.lastIndexOf('@'))) === targetLocal) {
      return { collides: true, reason: 'email_in_use' }
    }
  }
  return { collides: false, reason: null }
}

// ─── 3. Disposable email domains ────────────────────────────────────────────

// Known temporary/disposable providers (curated static list — no network
// dependency; the most-abused domains first). Matching is on the DOMAIN part.
const DISPOSABLE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  '0-mail.com', '0clickemail.com', '10minutemail.com', '10minutemail.net', '10minmail.com',
  '20minutemail.com', '33mail.com', 'altmails.com', 'anonbox.net', 'anonymbox.com',
  'armyspy.com', 'artlover.com', 'burnermail.io', 'cool.fr.nf', 'courriel.fr.nf',
  'cuvox.de', 'dayrep.com', 'deadaddress.com', 'despam.it', 'discard.email',
  'dispostable.com', 'dodgeit.com', 'dodgit.com', 'email-fake.com', 'emailfake.com',
  'emailondeck.com', 'emailsensei.com', 'emltmp.com', 'fakeinbox.com', 'fakemail.net',
  'fakemailgenerator.com', 'fleckens.hu', 'gcmail.top', 'gedmail.win', 'getairmail.com',
  'getmail.top', 'getnada.com', 'grr.la', 'guerrillamail.biz', 'guerrillamail.com',
  'guerrillamail.de', 'guerrillamail.info', 'guerrillamail.net', 'guerrillamail.org',
  'guerrillamailblock.com', 'harakirimail.com', 'herp.in', 'hidebox.org', 'inboxbear.com',
  'inboxkitten.com', 'incognitomail.com', 'jetable.org', 'jourrapide.com', 'kurzepost.de',
  'lroid.com', 'mail-temp.com', 'mail-temporaire.fr', 'mail.tm', 'mail4.online',
  'mailcatch.com', 'maildrop.cc', 'mailinator.com', 'mailinator.net', 'mailismagic.com',
  'mailme.gq', 'mailmetrash.com', 'mailnesia.com', 'mailnull.com', 'mailsac.com',
  'mailtemp.info', 'meltmail.com', 'mintemail.com', 'mohmal.com', 'moakt.com',
  'mvrht.net', 'mytemp.email', 'mytrashmail.com', 'no-spam.ws', 'nomail.xl.cx',
  'nospam.ze.tc', 'notmailinator.com', 'nowmymail.com', 'objectmail.com', 'one-time.email',
  'onetimemail.org', 'openmail.live', 'pokemail.net', 'proxymail.eu', 'rcpt.at',
  'reallymymail.com', 'rhyta.com', 'safetymail.info', 'sharklasers.com', 'shieldedmail.com',
  'spam4.me', 'spamavert.com', 'spambog.com', 'spambox.us', 'spamgourmet.com',
  'spamhole.com', 'spaml.de', 'superrito.com', 'supermailer.jp', 'teleworm.us',
  'temp-mail.io', 'temp-mail.org', 'temp.email', 'tempail.com', 'tempinbox.com',
  'tempmail.address.com', 'tempmail.dev', 'tempmail.email', 'tempmail.net', 'tempmail.plus',
  'tempmailo.com', 'tempomail.fr', 'temporaryemail.net', 'temporaryinbox.com', 'thankyou2010.com',
  'throwawaymail.com', 'tmail.ws', 'tmailinator.com', 'trash-mail.at', 'trash-mail.com',
  'trashmail.at', 'trashmail.com', 'trashmail.de', 'trashmail.me', 'trashmail.net',
  'trbvm.com', 'trbvn.com', 'vomoto.com', 'vpn.st', 'webm8.site',
  'wegwerfmail.de', 'wegwerfmail.net', 'wh4f.org', 'willselfdestruct.com', 'yopmail.com',
  'yopmail.fr', 'yopmail.net', 'zetmail.com',
])

/** True when the email's domain is a known disposable provider. */
export function isDisposableEmail(email: string | null | undefined): boolean {
  const normalized = normalizeEmailForCheck(email)
  if (!normalized) return false
  return DISPOSABLE_EMAIL_DOMAINS.has(normalized.domain)
}

// ─── 1. Persistent Phone Hash Registry ──────────────────────────────────────

/** Canonical Algerian mobile → the hash input (same rules as signup). */
export function canonicalizePhone(phone: string | null | undefined): string | null {
  if (!phone) return null
  const normalized = normalizeAlgerianPhoneInput(phone)
  return normalized || null
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(`blasti-fraud:${input}`).digest('hex')
}

/** Registry hash for a raw phone input (normalizes, then SHA-256). */
export function hashPhone(phone: string | null | undefined): string | null {
  const canonical = canonicalizePhone(phone)
  return canonical ? sha256Hex(canonical) : null
}

/** Admin-facing masked hint — never the raw number (e.g. "05** *** 21"). */
export function maskPhone(phone: string | null | undefined): string | null {
  const canonical = canonicalizePhone(phone)
  if (!canonical || canonical.length < 6) return null
  return `${canonical.slice(0, 2)}** *** ${canonical.slice(-2)}`
}

export interface PhoneRegistryHit {
  blocked: boolean
  createdAt?: Date
}

/**
 * Registry check — has this phone already consumed the free-plan benefit?
 * Only runs when the toggle is ON (disabled toggle → never blocks).
 */
export async function checkPhoneHashRegistry(phone: string | null | undefined): Promise<PhoneRegistryHit> {
  const settings = await getFraudGuardSettings()
  if (!settings.phone_registry) return { blocked: false }
  const hash = hashPhone(phone)
  if (!hash) return { blocked: false }
  try {
    const row = await db.consumedFreeTrial.findUnique({ where: { phoneHash: hash } })
    if (row) return { blocked: true, createdAt: row.createdAt }
    return { blocked: false }
  } catch {
    // Table not migrated yet → fail open.
    return { blocked: false }
  }
}

/**
 * Record a consumed free trial (VERIFIED phone + agency context). Upsert by
 * hash so re-registration attempts keep the earliest consumption date and
 * refresh the audit context. Best-effort: a registry write failure never
 * fails the registration that is being recorded.
 */
export async function recordConsumedFreeTrial(opts: {
  phone: string | null | undefined
  userId?: string | null
  agencyId?: string | null
  agencyCode?: string | null
  role?: string
  requestIp?: string | null
  deviceFingerprint?: string | null
  androidId?: string | null
}): Promise<void> {
  const settings = await getFraudGuardSettings()
  if (!settings.phone_registry) return
  const hash = hashPhone(opts.phone)
  if (!hash) return
  try {
    await db.consumedFreeTrial.upsert({
      where: { phoneHash: hash },
      create: {
        phoneHash: hash,
        phoneMasked: maskPhone(opts.phone),
        role: opts.role || 'AGENCY_OWNER',
        userId: opts.userId ?? null,
        agencyId: opts.agencyId ?? null,
        agencyCode: opts.agencyCode ?? null,
        requestIp: opts.requestIp ?? null,
        deviceFingerprint: opts.deviceFingerprint ?? null,
        androidId: opts.androidId ?? null,
      },
      update: {
        userId: opts.userId ?? undefined,
        agencyId: opts.agencyId ?? undefined,
        agencyCode: opts.agencyCode ?? undefined,
        requestIp: opts.requestIp ?? undefined,
        deviceFingerprint: opts.deviceFingerprint ?? undefined,
        androidId: opts.androidId ?? undefined,
      },
    })
  } catch {
    // Pre-migration DB or transient failure — never block the caller.
  }
}

// ─── 4. Device fingerprinting ───────────────────────────────────────────────

export interface ClientFraudSignals {
  ip: string | null
  /** Browser fingerprint hash (web clients, x-blasti-fingerprint header). */
  fingerprintHash: string | null
  /** Android ID / device-identifier hash (APK, x-blasti-android-id header). */
  androidIdHash: string | null
}

/**
 * Extract the client fraud signals for this request. Raw client values are
 * hashed server-side before storage so the DB never holds replayable
 * identifiers.
 */
export function extractClientFraudSignals(c: { req: { header(name: string): string | undefined } }): ClientFraudSignals {
  let ip: string | null = null
  try {
    ip = getClientIp(c as never)
  } catch {
    ip = null
  }
  const rawFingerprint = c.req.header('x-blasti-fingerprint')?.trim() || null
  const rawAndroidId = c.req.header('x-blasti-android-id')?.trim() || null
  return {
    ip,
    fingerprintHash: rawFingerprint ? sha256Hex(rawFingerprint.slice(0, 256)) : null,
    androidIdHash: rawAndroidId ? sha256Hex(rawAndroidId.slice(0, 256)) : null,
  }
}

/** Agency-creation buckets: 6 creations / hour per IP, 6 / hour per device. */
const AGENCY_CREATE_IP_LIMIT: RateLimitOptions = {
  windowMs: 60 * 60 * 1000,
  maxRequests: 6,
  prefix: 'fraud-agency-ip',
}
const AGENCY_CREATE_DEVICE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 60 * 1000,
  maxRequests: 6,
  prefix: 'fraud-agency-device',
}
/** Signup buckets: 8 signups / hour per device fingerprint. */
const SIGNUP_DEVICE_LIMIT: RateLimitOptions = {
  windowMs: 60 * 60 * 1000,
  maxRequests: 8,
  prefix: 'fraud-signup-device',
}

export interface FraudRateLimitResult {
  blocked: boolean
  scope: 'ip' | 'device' | null
}

/**
 * Agency-creation rate limiting (fraud.device_fingerprint): counts per IP
 * AND per device hash. The CALLER gates this on the device_fingerprint
 * toggle (await getFraudGuardSettings() first) — this helper only does the
 * bucket math. IP limiting covers browser-only clients that sent no
 * fingerprint headers too.
 */
export function enforceAgencyCreationRateLimit(signals: ClientFraudSignals): FraudRateLimitResult {
  if (signals.ip) {
    try {
      checkRateLimit(signals.ip, AGENCY_CREATE_IP_LIMIT)
    } catch {
      return { blocked: true, scope: 'ip' }
    }
  }
  const deviceKey = signals.androidIdHash || signals.fingerprintHash
  if (deviceKey) {
    try {
      checkRateLimit(deviceKey, AGENCY_CREATE_DEVICE_LIMIT)
    } catch {
      return { blocked: true, scope: 'device' }
    }
  }
  return { blocked: false, scope: null }
}

/** Signup-side device bucket (register endpoint). */
export function enforceSignupDeviceRateLimit(signals: ClientFraudSignals): FraudRateLimitResult {
  const deviceKey = signals.androidIdHash || signals.fingerprintHash
  if (!deviceKey) return { blocked: false, scope: null }
  try {
    checkRateLimit(deviceKey, SIGNUP_DEVICE_LIMIT)
  } catch {
    return { blocked: true, scope: 'device' }
  }
  return { blocked: false, scope: null }
}

// ─── 5. Fixed QR & Public Link Binding ──────────────────────────────────────

/**
 * Tombstone an agency's public codes at deletion time (agency customCode +
 * every branch subCode). Best-effort: pre-migration DBs skip silently.
 */
export async function retireAgencyPublicCodes(agency: {
  id: string
  customCode: string
  name?: string | null
  ownerId?: string | null
  branchCodes?: string[]
}): Promise<void> {
  const settings = await getFraudGuardSettings()
  if (!settings.qr_binding) return
  try {
    const rows = [
      { code: agency.customCode, kind: 'AGENCY' },
      ...(agency.branchCodes ?? []).filter(Boolean).map((code) => ({ code, kind: 'BRANCH' })),
    ]
    for (const row of rows) {
      await db.retiredAgencyCode.upsert({
        where: { code: row.code },
        create: {
          code: row.code,
          kind: row.kind,
          agencyId: agency.id,
          agencyName: agency.name ?? null,
          ownerId: agency.ownerId ?? null,
        },
        update: { agencyId: agency.id, agencyName: agency.name ?? null, ownerId: agency.ownerId ?? null },
      })
    }
  } catch {
    // Pre-migration DB — binding tombstones unavailable until db:push runs.
  }
}

export interface RetiredCodeHit {
  retired: boolean
  kind?: string
  retiredAt?: Date
}

/** True when a public code was retired and must never be re-issued. */
export async function isPublicCodeRetired(code: string): Promise<RetiredCodeHit> {
  const settings = await getFraudGuardSettings()
  if (!settings.qr_binding) return { retired: false }
  try {
    const row = await db.retiredAgencyCode.findUnique({ where: { code } })
    if (row) return { retired: true, kind: row.kind, retiredAt: row.retiredAt }
    return { retired: false }
  } catch {
    return { retired: false }
  }
}
