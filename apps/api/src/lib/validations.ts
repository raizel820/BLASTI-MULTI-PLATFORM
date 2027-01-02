/**
 * Zod validation schemas for API write endpoints.
 *
 * Every POST/PUT/PATCH/DELETE endpoint should validate its input
 * against these schemas before processing.
 */
import { z } from 'zod'

/**
 * Task 5 — Algeria address selectors. Official two-digit ANI wilaya codes
 * '01'-'58'. Only the canonical padded form passes; route handlers normalize
 * client values with padStart(2,'0') before persisting.
 *
 * Task 2-c — CORRECTED the class: the old pattern (0[1-9]|[1-5][0-8]) had a
 * latent typo ([0-8] excludes 9) that silently rejected the REAL wilaya
 * codes 19 (Sétif), 29 (El M'Ghair), 39 (El Meniaa), 49 (Timimoun) — the
 * exact "wilaya must be a two-digit wilaya code (01-58)" failure users hit
 * when geocoding auto-filled Sétif. The corrected form covers exactly
 * 01-09, 10-49 and 50-58 and still rejects 00, 59+ and non-canonical
 * values.
 */
export const wilayaCodeRegex = /^(0[1-9]|[1-4][0-9]|5[0-8])$/

/**
 * Task 2-c — tolerant wilaya-code canonicalization (fixes "wilaya must be a
 * two-digit wilaya code" 400s on geocode-filled values). Maps Arabic-Indic
 * digits ٠١٢٣٤٥٦٧٨٩ (U+0660-0669) AND Eastern Arabic-Indic ۰۱۲۳۴۵۶۷۸۹
 * (U+06F0-06F9) to ASCII, strips non-digits, and pads a 1-2 digit value to
 * the canonical two-digit form. Anything else (3+ digits, letters, "019")
 * is returned unchanged so the schema regex still rejects it — e.g. a
 * 5-digit postal code must NOT be mistaken for a wilaya code.
 */
export function canonicalWilayaCode(input: unknown): string {
  const raw = String(input ?? '')
    .replace(/[\u0660-\u0669]/g, (ch) => String(ch.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (ch) => String(ch.charCodeAt(0) - 0x06F0));
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 1 && digits.length <= 2) return digits.padStart(2, '0');
  return raw;
}

/** Task 2-c — tolerant wilaya field: string OR number in, canonical
 * two-digit code out (regex still rejects non-canonical garbage). The
 * transformed value is what handlers receive via validateBody. */
const wilayaField = z
  .union([z.string(), z.number()])
  .transform(canonicalWilayaCode)
  .refine((v) => wilayaCodeRegex.test(v), 'wilaya must be a two-digit wilaya code (01-58)');

// ─── Auth ────────────────────────────────────────────────────────────────────

/**
 * Upload-file URL validator (Task 2-c companion).
 *
 * Uploads return the canonical RELATIVE `/api/upload/file/...` path since
 * Task 2-c, but these fields still validated with `z.string().url()` — which
 * REJECTS every relative path — so the profile PATCH answered
 * 400 "Invalid URL" and the avatar never reached the database (the picture
 * stayed a placeholder everywhere). Accept BOTH shapes plus '' (clear):
 *   • relative upload path  /api/upload/file/<bucket>/...   (canonical)
 *   • absolute http(s) URL                                   (legacy rows,
 *                                                            external CDNs)
 * 0.6.38 — ALSO accept small inline image data URIs: 0.6.36/37 field clients
 * still send preset avatars as tiny SVG data URIs (~1–2 KB). Current clients
 * submit the preset's SHARED static path instead
 * (/api/upload/file/avatar/preset-N.svg — already covered by the first arm).
 * Size-capped because avatarUrl rides the session JWT on every request.
 */
export const uploadFileUrlSchema = z
  .string()
  .refine(
    (v) =>
      v === '' ||
      v.startsWith('/api/upload/file/') ||
      /^https?:\/\//i.test(v) ||
      (/^data:image\/[a-z0-9.+-]+(;base64)?,/i.test(v) && v.length <= 8192),
    'Invalid file URL',
  );

export const loginSchema = z.object({
  username: z.string().min(1, 'Username is required'),
  password: z.string().min(1, 'Password is required'),
  expectedRole: z.enum(['CUSTOMER', 'AGENCY_OWNER', 'AGENCY_STAFF', 'SUPER_ADMIN']).optional(),
  // Task 81 — remember-me sessions: a checked box shortens the token/cookie
  // lifetime to 3 days AND lets the client keep it alive with
  // POST /auth/refresh while the customer actively uses the app.
  rememberMe: z.boolean().optional(),
})

// ─── 0.6.60 — Algerian phone normalization (FIELD-INCIDENT fix) ─────────────
//
// Desktop 0.6.58 incident: the register form had NO client-side phone check,
// the server rejected slightly-off formats with a 400 the user never saw
// (tiny inline label), and every 400 still consumed the 3/min register rate
// bucket → three retries → "Too many requests" lockout. Two of the fixes live
// here: ACCEPT every format a real Algerian user types, and STORE one
// canonical form so uniqueness checks compare like-for-like instead of
// registering +213555123456 and 0555123456 as two different phones.
//
// Mirrors apps/web/src/lib/phone.ts — KEEP THE TWO IN SYNC.

const ARABIC_INDIC_RE = /[\u0660-\u0669]/g // ٠-٩
const EXT_ARABIC_INDIC_RE = /[\u06F0-\u06F9]/g // ۰-۹
const FULLWIDTH_DIGIT_RE = /[\uFF10-\uFF19]/g // ０-９
const PHONE_JUNK_RE = /[\s\u00A0\u202F.\-–—−()]+/g

/** Arabic/fullwidth digit glyphs → ASCII, junk stripped, prefix unified. */
export function normalizeAlgerianPhoneInput(v: unknown): string {
  let s = String(v ?? '')
    .replace(ARABIC_INDIC_RE, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(EXT_ARABIC_INDIC_RE, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(FULLWIDTH_DIGIT_RE, (d) => String(d.charCodeAt(0) - 0xff10))
    .replace(PHONE_JUNK_RE, '')
    .trim()
  if (s.startsWith('00213')) s = s.slice(5)
  else if (s.startsWith('+213')) s = s.slice(4)
  else if (/^213\d{9}$/.test(s)) s = s.slice(3)
  return s
}

/** Canonical stored/transport form: 0XXXXXXXXX (mobile 05/06/07), or null. */
export function canonicalAlgerianPhone(v: unknown): string | null {
  const s = normalizeAlgerianPhoneInput(v)
  if (/^[5-7]\d{8}$/.test(s)) return `0${s}`
  if (/^0[5-7]\d{8}$/.test(s)) return s
  return null
}

/** Zod pipeline: normalize → validate → canonicalize. */
const dzPhoneNumberSchema = z.preprocess(
  normalizeAlgerianPhoneInput,
  z
    .string()
    .min(1, 'Phone number is required')
    .refine(
      (v) => canonicalAlgerianPhone(v) !== null,
      'Enter a valid Algerian phone number (e.g. 0555123456)',
    )
    .transform((v) => canonicalAlgerianPhone(v) as string),
)

export const registerSchema = z.object({
  username: z.string().min(3, 'Username must be at least 3 characters').max(30),
  fullName: z.string().min(1, 'Full name is required').max(100),
  password: z.string().min(6, 'Password must be at least 6 characters').max(128),
  // Task 22: email + phone are REQUIRED and both verified via OTP at signup
  // 0.6.60: normalized + canonicalized — accepts ٠٥٥٥… / +213 … / 213 … /
  // 05 55 12 34 56 and stores 0555123456.
  email: z.string().email('A valid email address is required'),
  phoneNumber: dzPhoneNumberSchema,
  // SECURITY (0.6.126 audit T1-1): SUPER_ADMIN was REMOVED from the public
  // register enum — it let any unauthenticated caller mint a platform admin
  // (immediate creation + full session). SUPER_ADMINs are created ONLY via
  // the DB seed (packages/db/prisma/seed.ts). The register route rejects the
  // role again server-side (defense in depth — see routes/auth.ts).
  role: z.enum(['CUSTOMER', 'AGENCY_OWNER']).optional().default('CUSTOMER'),
  agencyCode: z.string().optional(),
  // 0.6.54 — staged-registration continuation token: when the user goes BACK
  // from the OTP step to fix a typo (e.g. the email) and re-submits, the form
  // sends the token it received earlier so the server UPDATES that same
  // pending row (keeps the username/identifiers reserved for THEM, releases
  // the abandoned contact, re-issues OTPs for changed targets only).
  pendingToken: z.string().max(4096).optional(),
  avatarUrl: uploadFileUrlSchema.optional(),
  // Task 5-a (0.6.120) — MANDATORY legal consent (Law 18-07): the register
  // body must carry agreeTerms=true. The UI renders the two-checkbox
  // LegalConsentBlock (role agreement + privacy policy, each viewable before
  // consent); the server refuses any submission without it.
  agreeTerms: z.boolean().refine((v) => v === true, {
    message: 'You must agree to the User Agreement and the Privacy Policy',
  }),
  // Task 5 — optional Algeria address (register form location selectors).
  // wilaya = two-digit official code, commune = baladiya Latin name.
  // Task 2-c — tolerant pipeline (string|number → canonical two-digit code).
  wilaya: wilayaField.optional(),
  commune: z.string().min(1).max(120).optional(),
})

// 0.7.12 — PDP-MODE register contract. When the platform Personal Data
// Protection mode is ACTIVE, a signup carries NO personal data at all:
// username + password (+ the optional wilaya/commune location, avatar,
// agency code and staged token). The strict schema above REQUIRES
// fullName/email/phone, so a minimal PDP payload could never pass
// validation — the route picks THIS schema instead whenever the mode is
// active for the registering role. The three personal fields become
// OPTIONAL: minimal PDP clients omit them entirely, and any legacy client
// that still sends them has the values DISCARDED by the route (the mode's
// server-side rule — nothing personal is ever stored).
export const registerSchemaPdp = registerSchema.extend({
  fullName: z.string().min(1, 'Full name is required').max(100).optional(),
  email: z.string().email('A valid email address is required').optional(),
  phoneNumber: dzPhoneNumberSchema.optional(),
})

// 0.7.13 — PDP re-onboarding completion contract (POST /api/pdp-mode/
// complete-profile). When the Personal Data Protection mode is DISABLED,
// accounts created under it (no personal info at all) complete their missing
// profile data: real full name and/or contact channels. Every field is
// optional individually but at least ONE must be present; email/phone ride
// the same canonicalization as registration (phone → canonical DZ form, so
// the stored value matches the register contract exactly).
export const pdpCompleteProfileSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Full name is required').max(100).optional(),
    email: z.string().trim().toLowerCase().email('A valid email address is required').max(200).optional(),
    phoneNumber: dzPhoneNumberSchema.optional(),
  })
  .refine(
    (v) => v.fullName !== undefined || v.email !== undefined || v.phoneNumber !== undefined,
    { message: 'At least one field (fullName, email or phoneNumber) is required' },
  )

// 0.7.13 — the confirm step (POST /api/pdp-mode/complete-profile/confirm):
// one channel + its OTP. The saved contact value comes from the pending
// code row server-side, never from this body.
export const pdpCompleteProfileConfirmSchema = z.object({
  channel: z.enum(['email', 'phone']),
  code: z.string().trim().min(4, 'Verification code is required').max(12),
})

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z.string().min(6, 'New password must be at least 6 characters').max(128),
})

// 0.6.50 — admin account self-service: change the LOGIN username.
// Rules mirror registerSchema.username (3–30 chars) so no account can end up
// with a username the register/login validators would reject. The current
// password is mandatory — a hijacked session must not be able to rename the
// account without knowing the secret.
export const changeUsernameSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newUsername: z.string().min(3, 'Username must be at least 3 characters').max(30),
})

// 0.6.51 — ADMIN-scoped password policy: longer than the customer minimum
// (8+ vs 6) and must mix letters with digits. Applied only on the admin
// account route — existing customer/agency accounts keep the 6-char rule.
export const adminChangePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required'),
  newPassword: z
    .string()
    .min(8, 'Admin password must be at least 8 characters')
    .max(128, 'Password is too long')
    .regex(/[A-Za-z]/, 'Admin password must contain at least one letter')
    .regex(/\d/, 'Admin password must contain at least one digit'),
})

export const forgotPasswordSchema = z.object({
  username: z.string().min(1, 'Username is required'),
})

export const resetPasswordSchema = z.object({
  token: z.string().min(1, 'Reset token is required'),
  newPassword: z.string().min(6, 'New password must be at least 6 characters').max(128),
})

// ─── User Profile ────────────────────────────────────────────────────────────

export const updateProfileSchema = z.object({
  fullName: z.string().min(1).max(100).optional(),
  // Email is editable by the account owner; '' clears it (nullable column).
  email: z.string().email().max(255).optional().or(z.literal('')),
  phoneNumber: z.string().optional(),
  language: z.enum(['en', 'ar', 'fr']).optional(),
  avatarUrl: uploadFileUrlSchema.optional(),
  notificationPreferences: z.record(z.string(), z.boolean()).optional(),
  reminderMinutes: z.number().int().min(1).max(1440).optional(),
  smsNotificationsEnabled: z.boolean().optional(),
  notificationPref: z.enum(['APP_ONLY', 'SMS', 'WHATSAPP', 'BOTH']).optional(),
})

export const updatePreferencesSchema = z.object({
  language: z.enum(['en', 'ar', 'fr']).optional(),
  notificationsEnabled: z.boolean().optional(),
  smsNotificationsEnabled: z.boolean().optional(),
  emailNotificationsEnabled: z.boolean().optional(),
})

// ─── Reservations ────────────────────────────────────────────────────────────

export const createReservationSchema = z.object({
  agencyId: z.string().min(1, 'Agency ID is required'),
  serviceId: z.string().optional(),
  preferredTime: z.string().optional(),
  reservedDate: z.string().optional(),
  fixedTimeEnabled: z.boolean().optional(),
  userId: z.string().optional(),
})

export const updateReservationStatusSchema = z.object({
  status: z.enum(['WAITING', 'CALLED', 'SERVING', 'COMPLETED', 'CANCELLED', 'NO_SHOW']),
})

export const postponeReservationSchema = z.object({
  reason: z.string().optional(),
})

export const rateReservationSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(500).optional(),
})

// ─── Agency ──────────────────────────────────────────────────────────────────

/** Round 15 — shared working-days CSV validation (0=Sunday … 6=Saturday). */
export const workingDaysRegex = /^([0-6])(,[0-6])*$/

export const updateAgencyProfileSchema = z.object({
  // Task 42: null-tolerant profile saves. The webapp spreads the GET response
  // straight back into the PATCH body — nullable columns (String? in Prisma)
  // legitimately carry `null` ("not set by the user yet" / "clear this field"),
  // and `z.string().optional()` REJECTS null with a 400. Every nullable column
  // now accepts null; the three NOT-NULL-with-default schedule fields accept
  // null in the schema but the handler strips it (they must never write null).
  name: z.string().min(1).max(100).optional(),
  nameAr: z.string().nullable().optional(),
  nameFr: z.string().nullable().optional(),
  description: z.string().max(500).nullable().optional(),
  descriptionAr: z.string().max(500).nullable().optional(),
  descriptionFr: z.string().max(500).nullable().optional(),
  address: z.string().max(200).nullable().optional(),
  phone: z.string().max(20).nullable().optional(),
  // Task A (R-6): agency types reduced to 4 built-ins — but the Agencies
  // Management dictionary (AgencyCategory table) can now add custom ones, so
  // the slug is shape-validated here and existence-checked against the table
  // in the route handler (lib/categories.ts categorySlugError).
  category: z.string().min(2).max(40).optional(),
  /// Agencies Management — specialties the agency serves. Null clears the
  /// selection ("spread the GET response back" semantics). Ids are validated
  /// against the (possibly updated) category in the handler.
  specialtyIds: z.array(z.string()).max(50).nullable().optional(),
  website: z.string().url().optional().or(z.literal('')).nullable().optional(),
  // Task 31 (bug 13): nullable so desktop-synced profile saves that carry
  // explicit nulls ("clear this field") no longer fail validation with a 400 —
  // the outbox replay classifies 400s as permanent_failed and never retries.
  logoUrl: z.string().max(2048).nullable().optional(),
  coverUrl: z.string().max(2048).nullable().optional(),
  workingHoursStart: z.string().nullable().optional(),
  workingHoursEnd: z.string().nullable().optional(),
  /// CSV of weekday numbers 0=Sunday…6=Saturday, e.g. "0,1,2,3,4"
  workingDays: z.string().regex(workingDaysRegex, 'workingDays must be a comma-separated list of weekday numbers 0-6').nullable().optional(),
  // Task 5 — Algeria address selectors (agency profile). Nullable to follow
  // the established null-tolerant spread-the-GET-response pattern; wilaya is
  // the two-digit official code, city is the commune (baladiya) Latin name.
  // Task 2-c — tolerant pipeline (string|number → canonical two-digit code);
  // null/undefined short-circuit BEFORE the transform, so optionality and
  // "explicit null clears the field" semantics are unchanged.
  wilaya: wilayaField.nullable().optional(),
  city: z.string().min(1).max(120).nullable().optional(),
  // Task 51 — Agency Location & Maps (spec §2): canonical provider-independent
  // location fields. Nullable so "spread the GET response back" saves can
  // clear them; lat/lng range violations 400 at validation time, and the
  // handlers enforce pair semantics + locationUpdatedAt stamping via
  // buildAgencyLocationPatch (lib/map-settings.ts).
  latitude: z.number().min(-90, 'latitude must be between -90 and 90').max(90, 'latitude must be between -90 and 90').nullable().optional(),
  longitude: z.number().min(-180, 'longitude must be between -180 and 180').max(180, 'longitude must be between -180 and 180').nullable().optional(),
  postalCode: z.string().max(20).nullable().optional(),
  locationVerified: z.enum(['VERIFIED', 'UNVERIFIED', 'MANUAL']).nullable().optional(),
  locationSource: z.enum(['GOOGLE', 'OPENFREEMAP', 'MANUAL', 'DEVICE_GPS']).nullable().optional(),
  // ── Billing / legal identity (NOT public — invoices only) ──
  // Nullable + optional to follow the spread-the-GET-response pattern; these
  // fields are never returned by public agency endpoints and only appear on
  // the authenticated profile GET + invoice documents.
  legalNif: z.string().max(60).nullable().optional(),
  legalNis: z.string().max(60).nullable().optional(),
  legalRib: z.string().max(80).nullable().optional(),
  legalRc: z.string().max(60).nullable().optional(),
  legalServicePhone: z.string().max(200).nullable().optional(),
  legalName: z.string().max(120).nullable().optional(),
  legalAddress: z.string().max(300).nullable().optional(),
})

export const updateAgencySettingsSchema = z.object({
  // Task 37: maxReservations is the PRIMARY capacity key (what GET /settings
  // returns and what the UI PATCHes back). maxQueueSize is kept as a legacy
  // alias for older clients. The route resolves:
  //   maxQueueSize = data.maxQueueSize ?? data.maxReservations
  maxQueueSize: z.number().int().min(1).max(1000).optional(),
  maxReservations: z.number().int().min(1).max(1000).optional(),
  avgServiceTime: z.number().int().min(1).max(480).optional(),
  sponsorSms: z.boolean().optional(),
  // 0.8.10: validate previously unvalidated settings fields via Zod
  isQueueOpen: z.boolean().optional(),
  workingHoursStart: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
  workingHoursEnd: z.string().regex(/^\d{1,2}:\d{2}$/).optional(),
  autoPauseWhenFull: z.boolean().optional(),
  kioskModeEnabled: z.boolean().optional(),
  // 0.8.10: closing-time auto-stop & grace minutes (default 20)
  autoStopBeforeClosing: z.boolean().optional(),
  closingGraceMinutes: z.number().int().min(0).max(120).optional(),
  // P0-1: smsBalance REMOVED from the settings schema — the wallet is owned
  // by APPROVED purchases + guarded decrements only; it is never a free-edit
  // settings field (self-serve credit top-ups would bypass the ledger).
})

export const createServiceSchema = z.object({
  name: z.string().min(1, 'Service name is required').max(100),
  nameAr: z.string().optional(),
  nameFr: z.string().optional(),
  description: z.string().max(300).optional(),
  /// Task C — price in DZD; required at runtime when the agency-type
  /// ServicePolicy is MANDATORY + enforce (checked in routes/agency.ts).
  price: z.number().nonnegative().max(10_000_000).nullable().optional(),
  /// P2-10 — owner-set service duration (minutes); the authoritative ETA
  /// estimate for this service when set (overrides 7-day history).
  durationMinutes: z.number().int().min(1).max(600).nullable().optional(),
  /// P2-10 — queue priority; higher-priority services are called first
  /// (order: priority DESC, queueNumber ASC). 0 = normal.
  priority: z.number().int().min(0).max(99).optional(),
  isActive: z.boolean().optional().default(true),
})

export const updateServiceSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  nameAr: z.string().optional(),
  nameFr: z.string().optional(),
  description: z.string().max(300).optional(),
  price: z.number().nonnegative().max(10_000_000).nullable().optional(),
  durationMinutes: z.number().int().min(1).max(600).nullable().optional(),
  priority: z.number().int().min(0).max(99).optional(),
  isActive: z.boolean().optional(),
})

// ─── Staff ───────────────────────────────────────────────────────────────────

export const createStaffSchema = z.object({
  username: z.string().min(3).max(30),
  fullName: z.string().min(1).max(100),
  password: z.string().min(6).max(128),
  phoneNumber: z.string().optional(),
  role: z.enum(['STAFF', 'MANAGER']).optional().default('STAFF'),
  // Task 31 (bug 8): staff must be associated with a branch of the same agency.
  branchId: z.string().min(1).optional(),
  // Task 5-a (0.6.120) — mandatory staff legal consent (Law 18-07), captured
  // by the LegalConsentBlock in the staff-create dialog (STAFF agreement +
  // privacy policy) and recorded in the consent ledger by the route.
  agreeTerms: z.boolean().refine((v) => v === true, {
    message: 'The staff member must agree to the Staff User Agreement and the Privacy Policy',
  }),
})

export const updateStaffSchema = z.object({
  fullName: z.string().min(1).max(100).optional(),
  phoneNumber: z.string().optional(),
  role: z.enum(['STAFF', 'MANAGER']).optional(),
  isActive: z.boolean().optional(),
  // Task 31 (bug 8): allow reassigning a staff member to another branch.
  branchId: z.string().min(1).nullable().optional(),
})

// ─── Admin ───────────────────────────────────────────────────────────────────

export const adminUserActionSchema = z.object({
  userId: z.string().min(1, 'User ID is required'),
  action: z.enum(['suspend', 'activate', 'delete']),
})

export const adminResetPasswordSchema = z.object({
  newPassword: z.string().min(6, 'Password must be at least 6 characters').max(128),
})

export const adminCreateAgencySchema = z.object({
  name: z.string().min(1).max(100),
  nameAr: z.string().optional(),
  nameFr: z.string().optional(),
  description: z.string().max(500).optional(),
  address: z.string().max(200).optional(),
  phone: z.string().max(20).optional(),
  email: z.string().optional(),
  category: z.string().min(2).max(40).default('CLINIC'),
  // 0.6.61 — AI Translation Agent: the UI language the content was typed in
  // (authoritative source language for the translation queue) and the wizard's
  // brand-new category name (sent with category='__new__').
  contentLanguage: z.enum(['ar', 'en', 'fr']).optional(),
  newCategoryName: z.string().min(2, 'Category name must be at least 2 characters').max(60).optional(),
  /// Agencies Management — specialties the agency serves (ids from the
  /// Specialty dictionary; validated to belong to `category` in the handler).
  specialtyIds: z.array(z.string()).max(50).optional(),
  ownerId: z.string().optional(), // Optional: derived from session for non-SUPER_ADMIN
  customCode: z.string().min(2).max(10).optional(),
  workingHoursStart: z.string().optional(),
  workingHoursEnd: z.string().optional(),
  /// Round 15 — CSV of weekday numbers 0=Sunday…6=Saturday (default Mon–Fri).
  workingDays: z.string().regex(workingDaysRegex, 'workingDays must be a comma-separated list of weekday numbers 0-6').optional(),
  /// Round 15 — services created together with the agency (atomic onboarding).
  services: z.array(z.object({
    name: z.string().min(1).max(100),
    nameAr: z.string().max(100).optional(),
    nameFr: z.string().max(100).optional(),
    description: z.string().max(500).optional(),
    /// Single uppercase letter A–Z (auto-assigned when omitted).
    prefix: z.string().regex(/^[A-Z]$/, 'prefix must be a single uppercase letter A-Z').optional(),
  })).max(20).optional(),
  // Task 5 — Algeria address selectors (create-agency wizard address step).
  // wilaya = two-digit official code, city = commune (baladiya) Latin name.
  // Both optional — when omitted the Agency row keeps its DB defaults.
  // Task 2-c — tolerant pipeline (string|number → canonical two-digit code).
  wilaya: wilayaField.optional(),
  city: z.string().min(1).max(120).optional(),
  // Task 51 — Agency Location & Maps (spec §27/§28): optional location picked
  // on the create-agency map. Range violations 400 at validation time; the
  // routes enforce pair semantics (lat/lng together) and stamp
  // locationUpdatedAt when a valid pair lands.
  latitude: z.number().min(-90, 'latitude must be between -90 and 90').max(90, 'latitude must be between -90 and 90').nullable().optional(),
  longitude: z.number().min(-180, 'longitude must be between -180 and 180').max(180, 'longitude must be between -180 and 180').nullable().optional(),
  postalCode: z.string().max(20).nullable().optional(),
  locationVerified: z.enum(['VERIFIED', 'UNVERIFIED', 'MANUAL']).nullable().optional(),
  locationSource: z.enum(['GOOGLE', 'OPENFREEMAP', 'MANUAL', 'DEVICE_GPS']).nullable().optional(),
})

export const adminUpdateAgencySchema = z.object({
  name: z.string().min(1).max(100).optional(),
  nameAr: z.string().optional(),
  nameFr: z.string().optional(),
  description: z.string().max(500).optional(),
  address: z.string().max(200).optional(),
  phone: z.string().max(20).optional(),
  // adminUpdateAgencySchema is currently imported nowhere (dead schema) —
  // kept in sync with the dictionary-backed category model anyway.
  category: z.string().min(2).max(40).optional(),
  isActive: z.boolean().optional(),
  ownerId: z.string().optional(),
  customCode: z.string().min(2).max(10).optional(),
})

// ─── SMS Settings ────────────────────────────────────────────────────────────

export const smsSettingsSchema = z.object({
  provider: z.enum(['winsms', 'notifsend', 'algeria_sms', 'green_send', 'mtarget', 'twilio', 'vonage', 'generic']).optional(),
  apiUrl: z.string().url().optional().or(z.literal('')),
  apiKey: z.string().optional(),
  senderName: z.string().max(11).optional(),
  enabled: z.boolean().optional(),
  templateTurnApproaching: z.string().max(500).optional(),
  templateYourTurn: z.string().max(500).optional(),
  templateNoShow: z.string().max(500).optional(),
  templateCustom: z.string().max(500).optional(),
})

// ─── Payment Settings ────────────────────────────────────────────────────────

export const paymentSettingsSchema = z.object({
  ccpEnabled: z.boolean().optional(),
  bankEnabled: z.boolean().optional(),
  electronicEnabled: z.boolean().optional(),
  ccpAccount: z.string().max(30).optional(),
  ccpKey: z.string().max(10).optional(),
  bankName: z.string().max(100).optional(),
  bankAccount: z.string().max(30).optional(),
  bankRib: z.string().max(30).optional(),
  ewalletNumber: z.string().max(30).optional(),
  // r21-6 — display-safe transfer details (holder/address) + BaridiMob.
  ccpHolderName: z.string().max(120).nullish(),
  ccpAddress: z.string().max(300).nullish(),
  bankHolderName: z.string().max(120).nullish(),
  bankAddress: z.string().max(300).nullish(),
  baridiMobEnabled: z.boolean().optional(),
  baridiMobNumber: z.string().max(30).nullish(),
})

// ─── Notifications ───────────────────────────────────────────────────────────

export const markReadSchema = z.object({
  notificationIds: z.array(z.string()).min(1).optional(),
})

// ─── Reviews ─────────────────────────────────────────────────────────────────

export const createReviewSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().max(500).optional(),
})

export const replyToReviewSchema = z.object({
  reply: z.string().min(1, 'Reply is required').max(500),
})

// ─── FAQ ─────────────────────────────────────────────────────────────────────

export const faqSchema = z.object({
  question: z.string().min(1, 'Question is required').max(300),
  answer: z.string().min(1, 'Answer is required').max(1000),
  questionAr: z.string().optional(),
  answerAr: z.string().optional(),
  questionFr: z.string().optional(),
  answerFr: z.string().optional(),
  category: z.string().optional(),
  isActive: z.boolean().optional().default(true),
  order: z.number().int().min(0).optional(),
})

// ─── Branch ──────────────────────────────────────────────────────────────────

// Task 83 — shared branch location fields (mirrors the Agency Task 51
// contract: lat/lng pair validated by the route, city/wilaya/postalCode
// free-form, value enums for the provenance badges).
const branchLocationCreateSchema = {
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  city: z.string().max(100).optional(),
  wilaya: z.string().max(10).optional(),
  postalCode: z.string().max(20).optional(),
  locationVerified: z.enum(['VERIFIED', 'UNVERIFIED', 'MANUAL']).optional(),
  locationSource: z.enum(['GOOGLE', 'OPENFREEMAP', 'MANUAL', 'DEVICE_GPS']).optional(),
}

const branchLocationUpdateSchema = {
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  city: z.string().max(100).nullable().optional(),
  wilaya: z.string().max(10).nullable().optional(),
  postalCode: z.string().max(20).nullable().optional(),
  locationVerified: z.enum(['VERIFIED', 'UNVERIFIED', 'MANUAL']).nullable().optional(),
  locationSource: z.enum(['GOOGLE', 'OPENFREEMAP', 'MANUAL', 'DEVICE_GPS']).nullable().optional(),
}

export const createBranchSchema = z.object({
  name: z.string().min(1, 'Branch name is required').max(100),
  nameAr: z.string().optional(),
  nameFr: z.string().optional(),
  /// Task 83 — customer-facing display name ("Downtown Branch", "Mall Kiosk"…)
  specialName: z.string().max(100).optional(),
  address: z.string().max(200).optional(),
  phone: z.string().max(20).optional(),
  isMain: z.boolean().optional().default(false),
  // Task 83 — a branch MUST carry its location at creation (user requirement:
  // "each branch has to input its locations when creating").
  ...branchLocationCreateSchema,
})

export const updateBranchSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  nameAr: z.string().optional(),
  nameFr: z.string().optional(),
  specialName: z.string().max(100).nullable().optional(),
  address: z.string().max(200).optional(),
  phone: z.string().max(20).optional(),
  isActive: z.boolean().optional(),
  isMain: z.boolean().optional(),
  ...branchLocationUpdateSchema,
})

// ─── Counter ─────────────────────────────────────────────────────────────────

export const createCounterSchema = z.object({
  number: z.number().int().min(1),
  name: z.string().min(1, 'Counter name is required').max(50),
  nameAr: z.string().optional(),
  nameFr: z.string().optional(),
  /// P2-10 — services this counter serves. Omitted/empty = serves EVERY
  /// service (back-compat); a non-empty list narrows its call-next
  /// candidates to tickets of these services only.
  serviceIds: z.array(z.string().min(1)).max(50).optional(),
})

export const updateCounterSchema = z.object({
  name: z.string().min(1).max(50).optional(),
  nameAr: z.string().optional(),
  nameFr: z.string().optional(),
  isActive: z.boolean().optional(),
  staffId: z.string().nullable().optional(),
  /// P2-10 — replace the counter's service binding. null/[] clears it
  /// (counter serves every service again); a list rewrites the binding.
  serviceIds: z.array(z.string().min(1)).max(50).nullable().optional(),
})

// ─── Kiosk ──────────────────────────────────────────────────────────────────

export const kioskJoinSchema = z.object({
  agencyId: z.string().min(1, 'Agency ID is required'),
  serviceId: z.string().min(1, 'Service ID is required'),
  customerName: z.string().max(100).optional(),
})

// ─── Announcements ───────────────────────────────────────────────────────────

export const createAnnouncementSchema = z.object({
  agencyId: z.string().min(1, 'Agency ID is required'),
  message: z.string().min(1, 'Message is required').max(500),
  type: z.enum(['INFO', 'WARNING', 'URGENT']).optional().default('INFO'),
  expiresAt: z.string().optional(), // ISO date string
})

// ─── Subscription ────────────────────────────────────────────────────────────

export const subscriptionPaySchema = z.object({
  // Phase 2: Plan name is validated against the DB (SubscriptionPlan.name) —
  // any non-empty string is accepted here so admin-managed dynamic plan names
  // (FREE / BASIC / PREMIUM / PRO / custom) all work without schema churn.
  plan: z.string().min(1, 'Plan is required'),
  // r21-6 — BARIDIMOB added so BaridiMob transfer receipts flow through the
  // exact same upload + admin-review pipeline as CCP / bank receipts.
  // Transaction.paymentMethod stores the string as-is (no enum migration).
  method: z.enum(['CCP', 'BANK', 'BANK_TRANSFER', 'ELECTRONIC', 'BARIDIMOB'], {
    message: 'Payment method must be CCP, BANK, BANK_TRANSFER, ELECTRONIC, or BARIDIMOB',
  }),
  receiptUrl: z.string().max(500).optional(),
  // Billing period (in months). 1 = monthly (default), 3 = quarterly,
  // 6 = semi-annual, 12 = annual, 24 = biennial, 36 = triennial. The plan's
  // discount fields are looked up by period to compute the discounted total.
  period: z.number().int().refine(
    (v) => [1, 3, 6, 12, 24, 36].includes(v),
    { message: 'period must be one of 1, 3, 6, 12, 24, 36' },
  ).optional(),
})

export const subscriptionUnsubscribeSchema = z.object({
  agencyId: z.string().optional(),
})

// ─── Working Hours ───────────────────────────────────────────────────────────

const timeFormatRegex = /^([01]?[0-9]|2[0-3]):[0-5][0-9]$/

export const updateWorkingHoursSchema = z.object({
  agencyId: z.string().min(1, 'Agency ID is required'),
  workingHoursStart: z.string().regex(timeFormatRegex, 'Invalid time format. Use HH:MM').optional(),
  workingHoursEnd: z.string().regex(timeFormatRegex, 'Invalid time format. Use HH:MM').optional(),
  /// Round 15 — CSV of weekday numbers 0=Sunday…6=Saturday.
  workingDays: z.string().regex(workingDaysRegex, 'workingDays must be a comma-separated list of weekday numbers 0-6').optional(),
})

// ─── Device Registration ────────────────────────────────────────────────────

export const deviceRegistrationSchema = z.object({
  platform: z.enum(['web', 'electron', 'android', 'ios'], {
    message: 'Invalid platform. Must be one of: web, electron, android, ios',
  }),
  deviceId: z.string().min(1, 'Device ID is required').max(200),
  deviceToken: z.string().max(500).optional(),
  appVersion: z.string().max(50).optional(),
  deviceFingerprint: z.string().max(200).optional(),
})

// ─── New-user onboarding (0.6.129) ──────────────────────────────────────────
// First-session / new-device gate for the welcome dialog. The client sends
// its persisted deviceId (localStorage UUID) plus the lightweight browser
// fingerprint, so a wiped localStorage on the SAME physical device can be
// recognized through an already-completed row instead of re-triggering the
// dialog.
export const onboardingStatusSchema = z.object({
  deviceId: z.string().min(1, 'Device ID is required').max(200),
  deviceFingerprint: z.string().max(200).optional(),
})

export const onboardingCompleteSchema = z.object({
  deviceId: z.string().min(1, 'Device ID is required').max(200),
  deviceFingerprint: z.string().max(200).optional(),
  platform: z.enum(['web', 'electron', 'android', 'ios']).optional(),
})

// ─── Subscription Plan (Admin) ──────────────────────────────────────────────

export const createSubscriptionPlanSchema = z.object({
  name: z.string().min(1, 'Plan name is required').max(50),
  displayName: z.string().min(1, 'Display name is required').max(100),
  displayNameAr: z.string().max(100).optional(),
  displayNameFr: z.string().max(100).optional(),
  description: z.string().max(500).optional(),
  descriptionAr: z.string().max(500).optional(),
  descriptionFr: z.string().max(500).optional(),
  price: z.number().int().min(0).default(0),
  currency: z.string().max(10).optional().default('DZD'),
  billingCycle: z.enum(['MONTHLY', 'YEARLY', 'ONE_TIME']).optional().default('MONTHLY'),
  // Numeric limits: -1 = unlimited, 0 = blocked (consistent across plan dials).
  maxServices: z.number().int().min(-1).default(5),
  maxBranches: z.number().int().min(-1).default(1),
  maxStaff: z.number().int().min(-1).default(3),
  maxActiveReservations: z.number().int().min(-1).default(50),
  maxSmsPerMonth: z.number().int().min(0).default(50),
  kioskModeEnabled: z.boolean().optional().default(false),
  analyticsEnabled: z.boolean().optional().default(false),
  priorityListing: z.boolean().optional().default(false),
  customBranding: z.boolean().optional().default(false),
  apiAccess: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(0).optional().default(0),
  quarterlyDiscount: z.number().int().min(0).max(100).optional(),
  semiAnnualDiscount: z.number().int().min(0).max(100).optional(),
  annualDiscount: z.number().int().min(0).max(100).optional(),
  biennialDiscount: z.number().int().min(0).max(100).optional(),
  // ─── 0.6.142 benefits engine — every dial the admin can set per plan ────
  // Numeric limits: -1 = unlimited, 0 = blocked (mirrors maxBranches etc.).
  maxCountersPerBranch: z.number().int().min(-1).optional(),
  maxActiveQueuesPerBranch: z.number().int().min(-1).optional(),
  monthlyTicketsCap: z.number().int().min(-1).optional(),
  analyticsLevel: z.enum(['NONE', 'BASIC', 'ADVANCED', 'FULL']).optional(),
  onlineReservation: z.boolean().optional(),
  walkInReservation: z.boolean().optional(),
  maxKiosks: z.number().int().min(-1).optional(),
  maxPrinters: z.number().int().min(-1).optional(),
  // ─── 0.6.157 — AI poster service limits ──────────────────────────
  // aiPostersPerMonth: prompt-based AI poster generations per month
  // (-1 = unlimited); template posters are always unlimited. 0 = blocked.
  aiPostersPerMonth: z.number().int().min(-1).optional(),
  // posterImageUploads: paid-tier flag — custom poster background uploads.
  posterImageUploads: z.boolean().optional(),
  // 0.7.17 — internal agency chat feature flag.
  agencyChat: z.boolean().optional(),
  // Discount % for 36 months paid upfront.
  triennialDiscount: z.number().int().min(0).max(100).optional(),
  // Dormant posture: a non-operational subscription still allows login +
  // settings/profile updates (operational endpoints answer 402).
  dormantLoginAllowed: z.boolean().optional(),
  // 0.6.164 — dormant OPERATIONS allowance: a non-operational subscription
  // on this plan keeps the full queue workflow (within this plan's limits).
  dormantOperations: z.boolean().optional(),
})

export const updateSubscriptionPlanSchema = z.object({
  name: z.string().min(1).max(50).optional(),
  displayName: z.string().min(1).max(100).optional(),
  displayNameAr: z.string().max(100).optional(),
  displayNameFr: z.string().max(100).optional(),
  description: z.string().max(500).optional(),
  descriptionAr: z.string().max(500).optional(),
  descriptionFr: z.string().max(500).optional(),
  price: z.number().int().min(0).optional(),
  currency: z.string().max(10).optional(),
  billingCycle: z.enum(['MONTHLY', 'YEARLY', 'ONE_TIME']).optional(),
  // Numeric limits: -1 = unlimited, 0 = blocked (allows editing PREMIUM unlimited plans).
  maxServices: z.number().int().min(-1).optional(),
  maxBranches: z.number().int().min(-1).optional(),
  maxStaff: z.number().int().min(-1).optional(),
  maxActiveReservations: z.number().int().min(-1).optional(),
  maxSmsPerMonth: z.number().int().min(0).optional(),
  kioskModeEnabled: z.boolean().optional(),
  analyticsEnabled: z.boolean().optional(),
  priorityListing: z.boolean().optional(),
  customBranding: z.boolean().optional(),
  apiAccess: z.boolean().optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
  quarterlyDiscount: z.number().int().min(0).max(100).optional(),
  semiAnnualDiscount: z.number().int().min(0).max(100).optional(),
  annualDiscount: z.number().int().min(0).max(100).optional(),
  biennialDiscount: z.number().int().min(0).max(100).optional(),
  // ─── 0.6.142 benefits engine (same fields as the create schema) ─────────
  maxCountersPerBranch: z.number().int().min(-1).optional(),
  maxActiveQueuesPerBranch: z.number().int().min(-1).optional(),
  monthlyTicketsCap: z.number().int().min(-1).optional(),
  analyticsLevel: z.enum(['NONE', 'BASIC', 'ADVANCED', 'FULL']).optional(),
  onlineReservation: z.boolean().optional(),
  walkInReservation: z.boolean().optional(),
  maxKiosks: z.number().int().min(-1).optional(),
  maxPrinters: z.number().int().min(-1).optional(),
  // ─── 0.6.157 — AI poster service limits (same as create schema) ─────
  aiPostersPerMonth: z.number().int().min(-1).optional(),
  posterImageUploads: z.boolean().optional(),
  // 0.7.17 — internal agency chat feature flag.
  agencyChat: z.boolean().optional(),
  triennialDiscount: z.number().int().min(0).max(100).optional(),
  dormantLoginAllowed: z.boolean().optional(),
  // 0.6.164 — dormant OPERATIONS allowance (see the create schema).
  dormantOperations: z.boolean().optional(),
})

// ─── Hardware Ordering (Agency) ─────────────────────────────────────────────

export const createHardwareOrderSchema = z.object({
  items: z.array(
    z.object({
      productId: z.string().min(1, 'Product ID is required'),
      quantity: z.number().int().min(1, 'Quantity must be at least 1'),
    }),
  ).min(1, 'At least one item is required'),
  paymentModel: z.enum(['UPFRONT', 'MONTHLY'], {
    message: 'Payment model must be UPFRONT or MONTHLY',
  }),
  commitmentMonths: z.number().int().refine(
    (v) => [12, 24, 36, 48, 60].includes(v),
    { message: 'commitmentMonths must be one of 12, 24, 36, 48, 60' },
  ).optional(),
}).superRefine((data, ctx) => {
  if (data.paymentModel === 'MONTHLY' && !data.commitmentMonths) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['commitmentMonths'],
      message: 'commitmentMonths is required when paymentModel is MONTHLY',
    })
  }
})

// ─── Enterprise Contract Requests (Agency) ──────────────────────────────────

export const createEnterpriseRequestSchema = z.object({
  message: z.string().min(1, 'Message is required').max(2000),
  contactEmail: z.string().email('Valid contact email is required'),
  contactPhone: z.string().max(30).optional(),
  branchesNeeded: z.number().int().min(1).max(1000).optional().default(1),
  countersNeeded: z.number().int().min(1).max(1000).optional().default(1),
  hardwareNeeded: z.boolean().optional().default(true),
  requestedFeatures: z.array(z.string().max(100)).max(50).optional().default([]),
})

// ─── Admin Hardware ─────────────────────────────────────────────────────────

export const createHardwareProductSchema = z.object({
  name: z.string().min(1, 'Product name is required').max(100),
  nameAr: z.string().max(100).optional(),
  nameFr: z.string().max(100).optional(),
  description: z.string().max(500).optional(),
  descriptionAr: z.string().max(500).optional(),
  descriptionFr: z.string().max(500).optional(),
  category: z.string().min(1, 'Category is required').max(50),
  basePrice: z.number().int().min(0, 'Base price must be >= 0'),
  isActive: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(0).optional().default(0),
})

export const updateHardwareProductSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  nameAr: z.string().max(100).optional(),
  nameFr: z.string().max(100).optional(),
  description: z.string().max(500).optional(),
  descriptionAr: z.string().max(500).optional(),
  descriptionFr: z.string().max(500).optional(),
  category: z.string().min(1).max(50).optional(),
  basePrice: z.number().int().min(0).optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
})

export const updateHardwareSettingsSchema = z.object({
  hardwareEnabled: z.boolean().optional(),
  upfrontDiscount: z.number().int().min(0).max(100).optional(),
})

export const updateHardwareCommitmentTierSchema = z.object({
  extraPercentage: z.number().int().min(0).max(500).optional(),
  isActive: z.boolean().optional(),
})

// ─── Admin Enterprise Requests ──────────────────────────────────────────────

export const updateEnterpriseRequestStatusSchema = z.object({
  status: z.enum(['APPROVED', 'REJECTED', 'REVIEWING'], {
    message: 'Status must be APPROVED, REJECTED, or REVIEWING',
  }),
  adminNotes: z.string().max(2000).optional(),
})

export const createEnterprisePlanFromRequestSchema = z.object({
  name: z.string().min(1, 'Plan name is required').max(50),
  displayName: z.string().min(1, 'Display name is required').max(100),
  // 0.6.143 FIX: the UI sends null for the empty optional i18n fields —
  // plain .optional() rejects null with "expected string, received null",
  // so every plan creation with an empty Arabic/French name failed with 400.
  displayNameAr: z.string().max(100).nullable().optional(),
  displayNameFr: z.string().max(100).nullable().optional(),
  description: z.string().max(500).nullable().optional(),
  descriptionAr: z.string().max(500).nullable().optional(),
  descriptionFr: z.string().max(500).nullable().optional(),
  price: z.number().int().min(0).default(0),
  currency: z.string().max(10).optional().default('DZD'),
  billingCycle: z.enum(['MONTHLY', 'YEARLY', 'ONE_TIME']).optional().default('MONTHLY'),
  // Numeric limits: -1 = unlimited, 0 = blocked (consistent across plan dials).
  maxServices: z.number().int().min(-1).default(5),
  maxBranches: z.number().int().min(-1).default(1),
  maxStaff: z.number().int().min(-1).default(3),
  maxActiveReservations: z.number().int().min(-1).default(50),
  maxSmsPerMonth: z.number().int().min(0).default(50),
  kioskModeEnabled: z.boolean().optional().default(false),
  analyticsEnabled: z.boolean().optional().default(false),
  priorityListing: z.boolean().optional().default(false),
  customBranding: z.boolean().optional().default(false),
  apiAccess: z.boolean().optional().default(false),
  isActive: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(0).optional().default(0),
  // ─── 0.6.143 — NEW SUBSCRIPTION STANDARDS on enterprise custom plans ─────
  // Every custom plan now carries the SAME benefits the 0.6.142 engine
  // enforces (plan-benefits.ts), so an enterprise contract gets exactly the
  // guarantees the admin sold. Numeric limits: -1 = UNLIMITED, 0 = BLOCKED.
  maxCountersPerBranch: z.number().int().min(-1).optional().default(-1),
  maxActiveQueuesPerBranch: z.number().int().min(-1).optional().default(-1),
  monthlyTicketsCap: z.number().int().min(-1).optional().default(-1),
  analyticsLevel: z.enum(['NONE', 'BASIC', 'ADVANCED', 'FULL']).optional().default('FULL'),
  onlineReservation: z.boolean().optional().default(true),
  walkInReservation: z.boolean().optional().default(true),
  maxKiosks: z.number().int().min(-1).optional().default(-1),
  maxPrinters: z.number().int().min(-1).optional().default(-1),
  // ─── 0.6.157 — AI poster service limits on enterprise plans ────────
  aiPostersPerMonth: z.number().int().min(-1).optional().default(-1),
  posterImageUploads: z.boolean().optional().default(true),
  dormantLoginAllowed: z.boolean().optional().default(true),
  // Upfront-payment discounts (% off), 0–90.
  quarterlyDiscount: z.number().int().min(0).max(90).optional().default(0),
  semiAnnualDiscount: z.number().int().min(0).max(90).optional().default(0),
  annualDiscount: z.number().int().min(0).max(90).optional().default(0),
  biennialDiscount: z.number().int().min(0).max(90).optional().default(0),
  triennialDiscount: z.number().int().min(0).max(90).optional().default(0),
})

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Validates request body against a Zod schema.
 * Returns parsed data or a 400 error object (Hono-compatible).
 */
export function validateBody<T extends z.ZodType>(
  schema: T,
  body: unknown
): { data: z.infer<T>; error: null } | { data: null; error: { success: false; error: string; details: Array<{ field: string; message: string }>; status: 400 } } {
  const result = schema.safeParse(body)
  if (result.success) {
    return { data: result.data as z.infer<T>, error: null }
  }
  const zodErr = result.error
  const firstError = zodErr.issues[0]
  return {
    data: null,
    error: {
      success: false,
      error: firstError?.message || 'Validation error',
      details: zodErr.issues.map((e: z.ZodIssue) => ({
        field: e.path.join('.'),
        message: e.message,
      })),
      status: 400,
    },
  }
}
