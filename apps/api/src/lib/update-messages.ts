import { db } from '@blasti/db'

/**
 * update-messages — ADMIN-EDITABLE UPDATE MESSAGES (0.6.137).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY THIS EXISTS
 *
 * Every published installer used to carry the CI's hardcoded release notes —
 * "Automated build from commit ${GITHUB_SHA::7} (run #${GITHUB_RUN_NUMBER})" —
 * so every user-facing update dialog showed git plumbing instead of a real
 * message. The admin can now write the update message for EVERY kind of
 * update in Admin → Public Apps Settings → Update Messages:
 *
 *   • app   — shown when a new version is published/uploaded (the installer's
 *             release notes; every client renders this in the update dialog).
 *   • delta — shown when the update is delivered as a DIFFERENTIAL patch
 *             (exposed via /check as updateMessages.delta; the client update
 *             dialog prefers it when a delta chain is offered).
 *   • push  — the default message for a pushed update campaign (used when
 *             the admin sends a push without typing a message).
 *
 * Each kind carries EN/AR/FR variants. Templates support placeholders:
 *   {version} {commit} {run} {platform} {date}
 * ({commit}/{run} arrive from CI via publish-installer.mjs --commit/--run-number;
 *  server-built artifacts interpolate {version}/{platform}/{date} and empty
 *  commit/run.)
 *
 * STORAGE: one PlatformSetting row (key "app_update_messages", JSON value).
 * No configured template → behaviour is UNCHANGED (the provided notes win),
 * so enabling this feature is purely additive.
 */

const SETTING_KEY = 'app_update_messages'

export interface LocalizedTemplate {
  en?: string
  ar?: string
  fr?: string
}

export interface UpdateMessageTemplates {
  app?: LocalizedTemplate
  delta?: LocalizedTemplate
  push?: LocalizedTemplate
}

export interface UpdateMessageVars {
  version?: string
  commit?: string
  run?: string
  platform?: string
  date?: string
}

export const UPDATE_MESSAGE_KINDS = ['app', 'delta', 'push'] as const
export type UpdateMessageKind = (typeof UPDATE_MESSAGE_KINDS)[number]

export const UPDATE_MESSAGE_PLACEHOLDERS = ['{version}', '{commit}', '{run}', '{platform}', '{date}'] as const

export function platformSettingKey(): string {
  return SETTING_KEY
}

// ─── Load / save ────────────────────────────────────────────────────────────

function sanitizeLocalized(input: unknown): LocalizedTemplate | undefined {
  if (!input || typeof input !== 'object') return undefined
  const raw = input as Record<string, unknown>
  const out: LocalizedTemplate = {}
  for (const lang of ['en', 'ar', 'fr'] as const) {
    const v = raw[lang]
    if (typeof v === 'string' && v.trim()) out[lang] = v.trim().slice(0, 2000)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function sanitizeTemplates(input: unknown): UpdateMessageTemplates {
  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const out: UpdateMessageTemplates = {}
  for (const kind of UPDATE_MESSAGE_KINDS) {
    const tpl = sanitizeLocalized(raw[kind])
    if (tpl) out[kind] = tpl
  }
  return out
}

/** Configured templates ({} when none — every consumer then keeps its default). */
export async function loadUpdateMessageTemplates(): Promise<UpdateMessageTemplates> {
  try {
    const row = await db.platformSetting.findUnique({ where: { key: SETTING_KEY } })
    if (!row?.value) return {}
    return sanitizeTemplates(JSON.parse(row.value))
  } catch {
    return {}
  }
}

export async function saveUpdateMessageTemplates(templates: UpdateMessageTemplates): Promise<void> {
  const value = JSON.stringify(sanitizeTemplates(templates))
  await db.platformSetting.upsert({
    where: { key: SETTING_KEY },
    create: { key: SETTING_KEY, value },
    update: { value },
  })
}

// ─── Interpolation ──────────────────────────────────────────────────────────

/** Replaces {version} {commit} {run} {platform} {date}; unknown vars → ''. */
export function interpolateTemplate(template: string, vars: UpdateMessageVars): string {
  return template.replace(/\{(version|commit|run|platform|date)\}/g, (_m, name: string) => {
    const v = (vars as Record<string, string | undefined>)[name]
    return v ? String(v) : ''
  })
}

function templateHasContent(tpl: LocalizedTemplate | undefined): boolean {
  return !!(tpl && (tpl.en || tpl.ar || tpl.fr))
}

/** tpl[lang] → tpl.en → '' (never cross-language surprises). */
export function pickLocalized(tpl: LocalizedTemplate | undefined, lang: 'en' | 'ar' | 'fr'): string {
  if (!tpl) return ''
  return tpl[lang] || tpl.en || ''
}

/**
 * Build the trilingual notes for a kind. When the kind has NO configured
 * template the caller-provided notes pass through untouched (back-compat).
 * When it DOES, each language uses its template (fallback: the EN template);
 * languages without any template content keep the provided value.
 */
export async function applyUpdateMessageNotes(opts: {
  kind: UpdateMessageKind
  provided?: { en?: string | null; ar?: string | null; fr?: string | null }
  vars: UpdateMessageVars
}): Promise<{ en: string; ar: string; fr: string; applied: boolean }> {
  const templates = await loadUpdateMessageTemplates()
  const tpl = templates[opts.kind]
  const providedEn = opts.provided?.en ?? ''
  const providedAr = opts.provided?.ar ?? ''
  const providedFr = opts.provided?.fr ?? ''

  if (!templateHasContent(tpl)) {
    return { en: providedEn, ar: providedAr, fr: providedFr, applied: false }
  }

  return {
    en: (tpl?.en ? interpolateTemplate(tpl.en, opts.vars) : providedEn) || '',
    ar: (tpl?.ar ? interpolateTemplate(tpl.ar, opts.vars) : providedAr) || '',
    fr: (tpl?.fr ? interpolateTemplate(tpl.fr, opts.vars) : providedFr) || '',
    applied: true,
  }
}
