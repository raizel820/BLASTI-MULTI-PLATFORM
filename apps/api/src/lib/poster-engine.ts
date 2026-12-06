/**
 * poster-engine.ts — AI Poster Service composition engine (0.6.157)
 *
 * Turns (AI art | template art | uploaded asset) + agency info + QR codes
 * into a print-ready PNG poster, entirely server-side:
 *
 *   1. BACKGROUND — AI art via z-ai-web-dev-sdk (AI_PROMPT kind), an admin
 *      template image (TEMPLATE kind) or an uploaded agency photo
 *      (elements.backgroundAssetId, paid tiers).
 *   2. QR CODES  — evergreen deep links, rendered as PNG buffers with the
 *      `qrcode` library and embedded into the poster SVG:
 *        • JOIN      →  {site}/?code={agencyCode}   (scan in the app/web to
 *          take a ticket — NO HMAC timestamp/signature: printed posters must
 *          never expire, unlike the rotating ticket QRs)
 *        • DOWNLOAD  →  poster.download_url setting (website download page)
 *        • PLAY      →  poster.play_store_url setting (Google Play listing)
 *   3. INFO BAND — agency name / logo / address / phone / email / website
 *      stamped over the art's lower third.
 *
 * Rendering pipeline: everything becomes ONE SVG (art embedded as data-URI
 * raster, QRs as PNG data-URIs, text as shaped runs) rasterized by
 * @resvg/resvg-js with the repo-bundled Noto Sans Arabic + Noto Sans fonts —
 * full Arabic shaping (rustybuzz) with ZERO system-font dependency, so the
 * exact same bytes render on the sandbox and on the VPS.
 *
 * Storage: final PNGs land in the `posters` bucket (posters/yyyy/mm/…),
 * served through the existing /api/upload/file route. AI art (pre-composition)
 * is kept alongside for future re-composition.
 */

import QRCode from 'qrcode'
import { Resvg } from '@resvg/resvg-js'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { db } from '@blasti/db'
import {
  saveUpload,
  readByStoragePath,
  publicFilePathForStoragePath,
  makeFilename,
  storagePathFromUrl,
} from './storage'
import { aiImageForService } from './ai-manager'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// ─── Fonts (bundled — no system font dependency) ────────────────────────────

const FONT_FILES = (() => {
  // engine lives in src/lib → fonts live in src/assets/fonts
  const dir = path.join(__dirname, '..', 'assets', 'fonts')
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.ttf')).map((f) => path.join(dir, f))
  } catch {
    return []
  }
})()

/** Name used inside the generated SVG <text font-family="…"> attributes. */
export const POSTER_FONT_FAMILY = 'Noto Sans Arabic'

// ─── Sizes & accents ────────────────────────────────────────────────────────

export type PosterSizeKey = 'PAPER_PORTRAIT' | 'PAPER_LANDSCAPE' | 'SQUARE'

type AiImageSize = '1024x1024' | '768x1344' | '864x1152' | '1344x768' | '1152x864' | '1440x720' | '720x1440'

export const POSTER_SIZES: Record<PosterSizeKey, {
  width: number
  height: number
  /** z-ai images API size string */
  aiSize: AiImageSize
  bandH: number
  qrPx: number
  capFont: number
  nameFont: number
  lineFont: number
}> = {
  PAPER_PORTRAIT:  { width: 864,  height: 1152, aiSize: '864x1152',  bandH: 250, qrPx: 176, capFont: 16, nameFont: 30, lineFont: 19 },
  PAPER_LANDSCAPE: { width: 1152, height: 864,  aiSize: '1152x864',  bandH: 204, qrPx: 150, capFont: 14, nameFont: 26, lineFont: 17 },
  SQUARE:          { width: 1024, height: 1024, aiSize: '1024x1024', bandH: 234, qrPx: 164, capFont: 15, nameFont: 27, lineFont: 18 },
}

export function normalizeSizeKey(size: unknown): PosterSizeKey {
  return size === 'PAPER_LANDSCAPE' || size === 'SQUARE' ? size : 'PAPER_PORTRAIT'
}

/**
 * Category accent palette — mirrors the landing pages' color language.
 * 0.6.158 — keys cover BOTH the dictionary slugs (AgencyCategory manager —
 * the canonical values on templates since the 0.6.158 backfill) AND the
 * 0.6.157 legacy lowercase slugs; anything else gets a stable hash-picked
 * palette entry so custom categories never fall through to one color.
 */
const ACCENTS: Record<string, string> = {
  // dictionary slugs
  DOCTOR: '#047857',
  CLINIC: '#0369a1',
  LAW_FIRM: '#1e3a5f',
  BARBER: '#b45309',
  BANK: '#0f766e',
  // 0.6.157 legacy seed slugs (pre-backfill rows still on disk)
  doctors: '#047857',
  clinics: '#0369a1',
  lawyers: '#1e3a5f',
  barbers: '#b45309',
  banks: '#0f766e',
  general: '#059669',
}

/** Deterministic fallback palette for custom dictionary categories. */
const FALLBACK_ACCENTS = ['#059669', '#0f766e', '#7c3aed', '#b45309', '#be123c', '#0e7490', '#4d7c0f']

function hashString(v: string): number {
  let h = 0
  for (let i = 0; i < v.length; i++) h = (h * 31 + v.charCodeAt(i)) >>> 0
  return h
}

export function accentForCategory(category: string | null | undefined): string {
  if (!category) return ACCENTS.general
  const direct = ACCENTS[category]
  if (direct) return direct
  return FALLBACK_ACCENTS[hashString(category) % FALLBACK_ACCENTS.length]
}

/** English activity label injected into AI prompts for better subject matter. */
const CATEGORY_SUBJECTS: Record<string, string> = {
  // dictionary slugs
  DOCTOR: "a doctor's private clinic",
  CLINIC: 'a multi-department medical clinic',
  LAW_FIRM: 'a law office',
  BARBER: 'a barbershop / hair salon',
  BANK: 'a bank branch',
  // 0.6.157 legacy seed slugs
  doctors: "a doctor's private clinic",
  clinics: 'a multi-department medical clinic',
  lawyers: 'a law office',
  barbers: 'a barbershop / hair salon',
  banks: 'a bank branch',
  general: 'a local service agency',
}

// ─── Settings (PlatformSetting-backed, fail-safe defaults) ──────────────────

export interface PosterSettings {
  /** Base site URL for the join-queue QR (/{site}/?code=…). */
  siteUrl: string
  /** Website app-download page URL (QR #1). */
  downloadUrl: string
  /** Google Play listing URL (QR #2). */
  playStoreUrl: string
  /** Corner watermark text (empty = hidden). */
  watermark: string
}

const SETTING_DEFAULTS: PosterSettings = {
  siteUrl: process.env.NEXT_PUBLIC_APP_URL || 'https://blastidz.online',
  downloadUrl: process.env.NEXT_PUBLIC_APP_URL || 'https://blastidz.online',
  playStoreUrl: 'https://play.google.com/store/apps/details?id=com.blasti.dz',
  watermark: 'BLASTI · بلاصتي',
}

const SETTING_KEYS: Record<keyof PosterSettings, string> = {
  siteUrl: 'poster.site_url',
  downloadUrl: 'poster.download_url',
  playStoreUrl: 'poster.play_store_url',
  watermark: 'poster.watermark',
}

function cleanUrl(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const v = value.trim()
  return /^https?:\/\/.+/i.test(v) ? v.replace(/\/+$/, '') : fallback
}

export async function getPosterSettings(): Promise<PosterSettings> {
  const out = { ...SETTING_DEFAULTS }
  try {
    const rows = await db.platformSetting.findMany({
      where: { key: { in: Object.values(SETTING_KEYS) } },
    })
    for (const row of rows) {
      for (const [field, key] of Object.entries(SETTING_KEYS)) {
        if (row.key === key) {
          if (field === 'watermark') {
            out.watermark = typeof row.value === 'string' ? row.value.trim() : SETTING_DEFAULTS.watermark
          } else {
            out[field as 'siteUrl' | 'downloadUrl' | 'playStoreUrl'] = cleanUrl(row.value, SETTING_DEFAULTS[field as 'siteUrl' | 'downloadUrl' | 'playStoreUrl'])
          }
        }
      }
    }
  } catch {
    // fail open with defaults
  }
  return out
}

// ─── Element selection ──────────────────────────────────────────────────────

export interface PosterElements {
  name?: boolean
  logo?: boolean
  address?: boolean
  phone?: boolean
  email?: boolean
  website?: boolean
  qrDownload?: boolean
  qrPlay?: boolean
  qrJoin?: boolean
  /** Uploaded PosterAsset id used as the poster BACKGROUND (paid tiers). */
  backgroundAssetId?: string | null
}

export function parseElements(raw: unknown): PosterElements {
  let parsed: Record<string, unknown> = {}
  if (typeof raw === 'string' && raw.length > 0) {
    try { parsed = JSON.parse(raw) } catch { parsed = {} }
  } else if (raw && typeof raw === 'object') {
    parsed = raw as Record<string, unknown>
  }
  const bool = (k: string) => parsed[k] === true
  return {
    name: bool('name'),
    logo: bool('logo'),
    address: bool('address'),
    phone: bool('phone'),
    email: bool('email'),
    website: bool('website'),
    qrDownload: bool('qrDownload'),
    qrPlay: bool('qrPlay'),
    qrJoin: bool('qrJoin'),
    backgroundAssetId: typeof parsed.backgroundAssetId === 'string' && parsed.backgroundAssetId.length > 0
      ? parsed.backgroundAssetId
      : null,
  }
}

// ─── Text helpers ───────────────────────────────────────────────────────────

/** XML-escape + print-safe cleanup (ellipsis → "...", dashes → "-", strip control chars). */
function esc(value: unknown): string {
  let s = String(value ?? '')
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
  s = s.replace(/\u2026/g, '...')
  s = s.replace(/[\u2012-\u2015]/g, '-') // en/em dashes missing from the Arabic font
  s = s.replace(/\u00B7/g, '-')
  s = s.replace(/[\r\n\t]+/g, ' ')
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function truncate(value: unknown, max: number): string {
  const s = String(value ?? '').trim()
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}...`
}

/**
 * Rough width-aware font shrink: Arabic glyphs average ~0.52em at regular
 * weight in Noto Sans Arabic. Keeps stamped text inside its box without a
 * real text-measure pass.
 */
function fitFontSize(text: string, base: number, maxWidth: number, min = 12): number {
  const len = Math.max(1, text.length)
  const est = len * 0.52 * base
  if (est <= maxWidth) return base
  return Math.max(min, Math.floor(maxWidth / (len * 0.52)))
}

const ARABIC_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/

/**
 * Sniff the REAL image format from magic bytes. The AI image service and
 * several upload paths save JPEG/WEBP bytes under .png names — resvg trusts
 * the data-URI MIME, so a wrong label silently renders as nothing.
 */
function sniffImageMime(buf: Buffer): string {
  if (buf.length > 8 && buf.slice(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg'
  if (buf.length > 12 && buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  if (buf.length > 4 && buf.slice(0, 4).toString('latin1').startsWith('GIF8')) return 'image/gif'
  return 'image/png'
}

/**
 * Split a string into its Arabic and non-Arabic segments (neutrals — digits,
 * spaces, punctuation — stick to the segment they sit inside).
 *
 * WHY: resvg shapes ONE primary script per text run — a mixed Arabic+Latin
 * run renders the secondary script as tofu (verified empirically). Every
 * stamped text element is therefore rendered per-segment, single-script.
 */
function splitScripts(value: string): { arabic: string; latin: string } {
  const src = String(value ?? '')
  let arabic = ''
  let latin = ''
  let current: 'ar' | 'lat' | null = null
  let buf = ''
  const flush = () => {
    // trim neutral separators that ended up at segment edges (dash/dot/comma)
    const t = buf.trim().replace(/^[-\u2012-\u2015\u00B7,،;:|.]+|[-\u2012-\u2015\u00B7,،;:|.]+$/g, '').trim()
    buf = ''
    if (!t) return
    if (current === 'ar') arabic = arabic ? `${arabic} ${t}` : t
    else latin = latin ? `${latin} ${t}` : t
  }
  for (const ch of src) {
    const isAr = ARABIC_RE.test(ch)
    const isStrong = isAr || /[A-Za-z]/.test(ch)
    if (isStrong) {
      const type = isAr ? 'ar' : 'lat'
      if (current !== null && current !== type) flush()
      current = type
      buf += ch
    } else {
      buf += ch
    }
  }
  flush()
  return { arabic: arabic.trim(), latin: latin.trim() }
}

// ─── QR codes ───────────────────────────────────────────────────────────────

async function qrDataUri(text: string, px: number, dark: string): Promise<string | null> {
  try {
    const buf = await QRCode.toBuffer(text, {
      type: 'png',
      width: px * 3,
      margin: 1,
      color: { dark, light: '#FFFFFF' },
      errorCorrectionLevel: 'M',
    })
    return `data:image/png;base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

async function imageDataUriFromStoragePath(storagePath: string | null | undefined): Promise<string | null> {
  if (!storagePath) return null
  try {
    const buf = await readByStoragePath(storagePath)
    if (!buf || buf.length === 0) return null
    return `data:${sniffImageMime(buf)};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

async function imageDataUriFromUrl(url: string | null | undefined): Promise<string | null> {
  if (!url) return null
  const storagePath = storagePathFromUrl(url)
  if (!storagePath) return null
  return imageDataUriFromStoragePath(storagePath)
}

// ─── AI art generation ──────────────────────────────────────────────────────

/**
 * Build the FULL image-model prompt: user text + preset style hints + the
 * "no text" + "clear bottom third" directives (posters' text is stamped by
 * the engine — AI-drawn text always comes out garbled, especially Arabic).
 */
export function buildArtPrompt(userPrompt: string, category: string | null | undefined, styleHints?: string | null): string {
  const subject = CATEGORY_SUBJECTS[category || 'general'] || CATEGORY_SUBJECTS.general
  const clean = String(userPrompt || '').trim().slice(0, 600)
  const style = String(styleHints || '').trim()
  return [
    `Print poster background artwork for ${subject} in Algeria.`,
    clean ? `Scene: ${clean}.` : '',
    style ? `Style hints: ${style}.` : '',
    'Flat modern vector illustration, clean professional print design, vibrant harmonious colors.',
    'IMPORTANT: absolutely no text, no letters, no words, no numbers, no typography anywhere in the image.',
    'Leave the bottom third of the composition as a simple, low-detail area (plain gradient or minimal shapes) — a white information panel will be placed there.',
    'High quality, detailed, poster-ready.',
  ].filter(Boolean).join(' ')
}

/**
 * 0.6.158 — image generation is a MANAGED AI service: when the
 * 'poster-generation' service is bound in the AI Services Manager (default /
 * fallback key+model), the art comes through that chain and its health is
 * recorded on the service row. Only when the service is NOT configured does
 * this fall back to the bundled z-ai-web-dev-sdk platform credential
 * (sandbox / pre-registration behavior).
 */
async function generateArtBuffer(prompt: string, sizeKey: PosterSizeKey): Promise<Buffer> {
  const size = POSTER_SIZES[sizeKey].aiSize

  // 1) Managed path — AI Services Manager binding owns the key + model.
  // aiImageForService returns errors instead of throwing; the belt-and-braces
  // catch only guards against unexpected runtime faults (treat as unmanaged).
  const managed = await aiImageForService('poster-generation', { prompt, size }).catch(() => null)
  if (managed?.configured) {
    if (managed.ok && managed.b64) {
      const buf = Buffer.from(managed.b64, 'base64')
      if (buf.length < 1000) throw new Error('AI_IMAGE_TOO_SMALL')
      return buf
    }
    // A configured-but-failed managed call is a REAL failure — do NOT
    // silently bypass the manager with the platform credential.
    throw new Error(managed.error || 'AI_IMAGE_MANAGED_FAILED')
  }

  // 2) Legacy platform-SDK path (poster-generation service NOT configured
  //    in the AI Services Manager).
  const { default: ZAI } = await import('z-ai-web-dev-sdk')
  const zai = await ZAI.create()
  const response = await zai.images.generations.create({ prompt, size })
  const base64 = response?.data?.[0]?.base64
  if (!base64) throw new Error('AI_IMAGE_EMPTY')
  const buf = Buffer.from(base64, 'base64')
  if (buf.length < 1000) throw new Error('AI_IMAGE_TOO_SMALL')
  return buf
}

function isContentFilterError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /contentFilter|1301|敏感内容|sensitive/i.test(message)
}

/**
 * Rewrite the user's poster prompt into a short safe English art description
 * via the bundled chat model — used as the retry path when the image model's
 * content filter rejects the raw (often Arabic) prompt (error 1301).
 */
async function sanitizePromptViaChat(userPrompt: string): Promise<string | null> {
  try {
    const { default: ZAI } = await import('z-ai-web-dev-sdk')
    const zai = await ZAI.create()
    const completion = await zai.chat.completions.create({
      model: 'glm-4.7-flash',
      messages: [
        {
          role: 'assistant',
          content:
            'You rewrite poster background art prompts for an image generator. Reply with ONLY a safe, neutral English art description of at most 35 words based on the user text — scenes, objects, colors, mood. Never include people in medical settings, never include text/letters. No explanations, no quotes.',
        },
        { role: 'user', content: userPrompt.slice(0, 600) },
      ],
      thinking: { type: 'disabled' },
    })
    const content = completion?.choices?.[0]?.message?.content
    if (!content) return null
    const clean = content.trim().replace(/^"|"$/g, '').slice(0, 400)
    return clean.length >= 3 ? clean : null
  } catch {
    return null
  }
}

// ─── SVG composition ────────────────────────────────────────────────────────

interface QrSpec {
  kind: 'download' | 'play' | 'join'
  data: string
  caption: string
}

interface BandRow {
  text: string
  size: number
  weight: 400 | 700
  fill: string
  rtl: boolean
}

export interface ComposeInput {
  art: Buffer
  sizeKey: PosterSizeKey
  accent: string
  category: string | null | undefined
  agency: {
    name: string
    customCode: string
    address?: string | null
    phone?: string | null
    email?: string | null
    website?: string | null
  }
  /** Data-URI of the agency logo (null when absent / deselected). */
  logoDataUri: string | null
  /** Optional headline stamped at the top (template-provided). */
  headline?: string | null
  elements: PosterElements
  settings: PosterSettings
}

export async function composePosterSvg(input: ComposeInput): Promise<string> {
  const { width: W, height: H, bandH, qrPx, capFont, nameFont, lineFont } = POSTER_SIZES[input.sizeKey]
  const pad = Math.round(W * 0.037)
  const accent = input.accent
  const ink = '#0f172a'
  const muted = '#475569'

  // ── QR specs (only the selected ones, stable order). Captions are
  // SINGLE-SCRIPT (mixed runs tofu in resvg — see splitScripts). ──
  const qrSpecs: QrSpec[] = []
  if (input.elements.qrDownload) {
    qrSpecs.push({ kind: 'download', data: input.settings.downloadUrl, caption: 'حمّل التطبيق' })
  }
  if (input.elements.qrPlay) {
    qrSpecs.push({ kind: 'play', data: input.settings.playStoreUrl, caption: 'Google Play' })
  }
  if (input.elements.qrJoin) {
    qrSpecs.push({ kind: 'join', data: `${input.settings.siteUrl}/?code=${encodeURIComponent(input.agency.customCode)}`, caption: 'خذ دورك من هاتفك' })
  }
  const qrDataUris = await Promise.all(qrSpecs.map((s) => qrDataUri(s.data, POSTER_SIZES[input.sizeKey].qrPx, accent)))

  // ── Info band rows (only selected + non-empty) ──
  // Mixed-script agency fields are SPLIT into per-script rows — each stamped
  // <text> is single-script (resvg limitation).
  const rows: BandRow[] = []
  const pushRows = (text: string, baseSize: number, weight: 400 | 700, fill: string) => {
    const segs = splitScripts(text)
    if (segs.arabic) rows.push({ text: segs.arabic, size: fitFontSize(segs.arabic, baseSize, 10_000), weight, fill, rtl: true })
    if (segs.latin) rows.push({ text: segs.latin, size: fitFontSize(segs.latin, baseSize, 10_000), weight, fill, rtl: false })
  }

  const nameText = input.elements.name === true ? truncate(input.agency.name, 46) : ''
  const showName = Boolean(nameText)
  const showLogo = input.elements.logo === true && !!input.logoDataUri

  const agencyLines: Array<[boolean, string, 400 | 700]> = [
    [input.elements.address === true, truncate(input.agency.address, 64), 400],
    [input.elements.phone === true, truncate(input.agency.phone, 40), 700],
    [input.elements.email === true, truncate(input.agency.email, 48), 400],
    [input.elements.website === true, truncate(input.agency.website, 48), 400],
  ]

  // ── Geometry ──
  const bandY = H - bandH
  const cardPad = 12
  const cardW = qrPx + cardPad * 2
  const cardH = qrPx + cardPad + capFont + 14
  const gap = 16
  const rowW = qrSpecs.length * cardW + (qrSpecs.length - 1) * gap
  const rowX = (W - rowW) / 2
  const rowY = bandY - cardH - Math.round(pad * 0.9)

  const logoR = showLogo ? Math.round(bandH * 0.21) : 0
  const textRightX = showLogo ? W - pad - logoR * 2 - 18 : W - pad
  const textMaxW = textRightX - pad

  // Band row layout: name first (larger), then contact lines, budget-capped.
  const maxRows = input.sizeKey === 'PAPER_LANDSCAPE' ? 4 : 6
  if (showName) pushRows(nameText, nameFont, 700, ink)
  for (const [on, text, weight] of agencyLines) {
    if (on && text) pushRows(text, lineFont, weight, weight === 700 ? ink : muted)
  }
  const visibleRows = rows.slice(0, maxRows).map((r) => ({ ...r, size: Math.min(r.size, fitFontSize(r.text, r.size, textMaxW)) }))

  const nameFirstSize = showName && visibleRows.length > 0 ? visibleRows[0].size : nameFont
  let rowCursorY = bandY + Math.round(nameFirstSize * 1.45)
  const rowPositions: Array<{ row: BandRow; y: number }> = []
  for (const row of visibleRows) {
    rowPositions.push({ row, y: rowCursorY })
    rowCursorY += Math.round(row.size * 1.58)
  }

  // ── SVG pieces ──
  const artUri = `data:${sniffImageMime(input.art)};base64,${input.art.toString('base64')}`

  const defs: string[] = [
    `<clipPath id="canvasClip"><rect x="0" y="0" width="${W}" height="${H}" rx="20"/></clipPath>`,
  ]
  if (showLogo) {
    defs.push(`<clipPath id="logoClip"><circle cx="${W - pad - logoR}" cy="${bandY + Math.round(bandH / 2)}" r="${logoR}"/></clipPath>`)
  }

  // QR cards
  const qrCards: string[] = []
  qrSpecs.forEach((spec, i) => {
    const x = rowX + i * (cardW + gap)
    const uri = qrDataUris[i]
    if (!uri) return
    const qrX = x + cardPad
    const qrY = rowY + cardPad
    const capCenterX = x + cardW / 2
    const capSize = fitFontSize(spec.caption, capFont, cardW - 8)
    qrCards.push(`<rect x="${x}" y="${rowY}" width="${cardW}" height="${cardH}" rx="16" fill="#FFFFFF" opacity="0.97"/>`)
    qrCards.push(`<rect x="${x}" y="${rowY}" width="${cardW}" height="${cardH}" rx="16" fill="none" stroke="${accent}" stroke-opacity="0.35" stroke-width="2"/>`)
    qrCards.push(`<image x="${qrX}" y="${qrY}" width="${qrPx}" height="${qrPx}" href="${uri}" xlink:href="${uri}" preserveAspectRatio="xMidYMid meet"/>`)
    qrCards.push(`<text x="${capCenterX}" y="${qrY + qrPx + capSize + 7}" font-family="${POSTER_FONT_FAMILY}" font-weight="700" font-size="${capSize}" fill="${ink}" text-anchor="middle"${ARABIC_RE.test(spec.caption) ? ' direction="rtl"' : ''}>${esc(spec.caption)}</text>`)
  })

  // Headline strip (templates only) — split scripts like the band rows
  const headlineBlock: string[] = []
  if (input.headline) {
    const stripH = Math.round(H * 0.085)
    const headText = truncate(input.headline, 60)
    const segs = splitScripts(headText)
    const segSize = (t: string, base: number) => fitFontSize(t, base, W - pad * 6)
    if (segs.arabic && segs.latin) {
      // two stacked centered lines inside one strip
      const arSize = segSize(segs.arabic, Math.round(stripH * 0.34))
      const latSize = segSize(segs.latin, Math.round(stripH * 0.26))
      headlineBlock.push(`<rect x="0" y="0" width="${W}" height="${stripH}" fill="#FFFFFF" opacity="0.88"/>`)
      headlineBlock.push(`<text x="${W / 2}" y="${Math.round(stripH * 0.44)}" font-family="${POSTER_FONT_FAMILY}" font-weight="700" font-size="${arSize}" fill="${accent}" text-anchor="middle" direction="rtl">${esc(segs.arabic)}</text>`)
      headlineBlock.push(`<text x="${W / 2}" y="${Math.round(stripH * 0.44) + latSize + 4}" font-family="${POSTER_FONT_FAMILY}" font-weight="700" font-size="${latSize}" fill="${accent}" text-anchor="middle">${esc(segs.latin)}</text>`)
    } else {
      const seg = segs.arabic || segs.latin || headText
      const rtl = Boolean(segs.arabic)
      const headSize = segSize(seg, Math.round(stripH * 0.42))
      headlineBlock.push(`<rect x="0" y="0" width="${W}" height="${stripH}" fill="#FFFFFF" opacity="0.88"/>`)
      headlineBlock.push(`<text x="${W / 2}" y="${stripH / 2 + Math.round(headSize * 0.72)}" font-family="${POSTER_FONT_FAMILY}" font-weight="700" font-size="${headSize}" fill="${accent}" text-anchor="middle"${rtl ? ' direction="rtl"' : ''}>${esc(seg)}</text>`)
    }
  }

  // Info band
  const band: string[] = [
    `<rect x="0" y="${bandY}" width="${W}" height="${bandH}" fill="#FFFFFF" opacity="0.97"/>`,
    `<rect x="0" y="${bandY}" width="${W}" height="4" fill="${accent}"/>`,
  ]
  for (const { row, y } of rowPositions) {
    band.push(`<text x="${textRightX}" y="${y}" font-family="${POSTER_FONT_FAMILY}" font-weight="${row.weight}" font-size="${row.size}" fill="${row.fill}" text-anchor="end"${row.rtl ? ' direction="rtl"' : ''}>${esc(row.text)}</text>`)
  }
  if (showLogo && input.logoDataUri) {
    const cx = W - pad - logoR
    const cy = bandY + Math.round(bandH / 2)
    band.push(`<circle cx="${cx}" cy="${cy}" r="${logoR + 3}" fill="none" stroke="${accent}" stroke-opacity="0.4" stroke-width="3"/>`)
    band.push(`<image x="${cx - logoR}" y="${cy - logoR}" width="${logoR * 2}" height="${logoR * 2}" href="${input.logoDataUri}" xlink:href="${input.logoDataUri}" preserveAspectRatio="xMidYMid slice" clip-path="url(#logoClip)"/>`)
  }

  // Watermark (bottom-left corner of the band) — single-script stacked lines
  const watermark: string[] = []
  if (input.settings.watermark) {
    const wmSegs = splitScripts(truncate(input.settings.watermark, 40))
    const wmSize = Math.round(capFont * 0.8)
    const wmArabic = wmSegs.arabic
    const wmLatin = wmSegs.latin
    const linesWm: Array<{ text: string; rtl: boolean }> = []
    if (wmArabic) linesWm.push({ text: wmArabic, rtl: true })
    if (wmLatin) linesWm.push({ text: wmLatin, rtl: false })
    linesWm.forEach((seg, i) => {
      const y = bandY + bandH - 10 - (linesWm.length - 1 - i) * (wmSize + 4)
      watermark.push(`<text x="${pad}" y="${y}" font-family="${POSTER_FONT_FAMILY}" font-weight="400" font-size="${wmSize}" fill="#94a3b8" text-anchor="start"${seg.rtl ? ' direction="rtl"' : ''}>${esc(seg.text)}</text>`)
    })
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>${defs.join('')}</defs>
  <g clip-path="url(#canvasClip)">
    <rect x="0" y="0" width="${W}" height="${H}" fill="${accent}"/>
    <image x="0" y="0" width="${W}" height="${H}" href="${artUri}" xlink:href="${artUri}" preserveAspectRatio="xMidYMid slice"/>
    ${headlineBlock.join('\n    ')}
    ${qrCards.join('\n    ')}
    ${band.join('\n    ')}
    ${watermark.join('\n    ')}
  </g>
</svg>`
}

// ─── SVG → PNG ──────────────────────────────────────────────────────────────

export function rasterizeSvg(svg: string): Buffer {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'original' },
    font: {
      fontFiles: FONT_FILES,
      loadSystemFonts: false,
      defaultFontFamily: POSTER_FONT_FAMILY,
    },
  })
  return resvg.render().asPng()
}

// ─── The async job ──────────────────────────────────────────────────────────

export interface ProcessPosterResult {
  ok: boolean
  status: 'READY' | 'FAILED'
  imageUrl?: string | null
  error?: string
}

/**
 * Process one poster job: PENDING → GENERATING → READY/FAILED.
 * Atomic claim (updateMany status guard) makes concurrent/double triggers
 * idempotent — exactly one winner executes the generation.
 */
export async function processPosterJob(posterId: string): Promise<ProcessPosterResult> {
  const claimed = await db.poster.updateMany({
    where: { id: posterId, status: 'PENDING' },
    data: { status: 'GENERATING', statusText: null, error: null, updatedAt: new Date() },
  })
  if (claimed.count === 0) {
    const existing = await db.poster.findUnique({ where: { id: posterId }, select: { status: true, imageUrl: true } })
    return { ok: existing?.status === 'READY', status: existing?.status === 'READY' ? 'READY' : 'FAILED', imageUrl: existing?.imageUrl ?? null, error: 'ALREADY_CLAIMED' }
  }

  try {
    const poster = await db.poster.findUnique({
      where: { id: posterId },
      include: { template: true },
    })
    if (!poster) throw new Error('POSTER_VANISHED')
    const agency = await db.agency.findUnique({
      where: { id: poster.agencyId },
      select: {
        id: true, name: true, customCode: true, category: true,
        address: true, phone: true, email: true, website: true,
        logoStorageKey: true, logoUrl: true,
      },
    })
    if (!agency) throw new Error('AGENCY_VANISHED')

    const elements = parseElements(poster.elements)
    const sizeKey = normalizeSizeKey(poster.size)
    const settings = await getPosterSettings()
    const accent = accentForCategory(agency.category)

    // ── 1. Background art ──
    let art: Buffer | null = null
    if (elements.backgroundAssetId) {
      const asset = await db.posterAsset.findFirst({ where: { id: elements.backgroundAssetId, agencyId: agency.id } })
      const artData = asset ? await imageDataUriFromStoragePath(asset.storagePath) : null
      if (asset && artData) {
        const raw = await readByStoragePath(asset.storagePath)
        if (raw) art = raw
      }
      if (!art) throw new Error('ASSET_UNREADABLE')
    } else if (poster.kind === 'AI_PROMPT') {
      const preset = poster.presetId
        ? await db.posterPresetPrompt.findUnique({ where: { id: poster.presetId } })
        : null
      const fullPrompt = buildArtPrompt(poster.prompt || '', agency.category, preset?.styleHints)
      try {
        art = await generateArtBuffer(fullPrompt, sizeKey)
      } catch (artError) {
        // Content-filter rejection (error 1301): rewrite the user's prompt via
        // the chat model into safe English art directions and retry ONCE.
        if (isContentFilterError(artError) && poster.prompt) {
          const sanitized = await sanitizePromptViaChat(poster.prompt)
          if (sanitized) {
            await db.poster.update({
              where: { id: posterId },
              data: { statusText: 'PROMPT_SANITIZED' },
            })
            art = await generateArtBuffer(buildArtPrompt(sanitized, agency.category, preset?.styleHints), sizeKey)
          } else {
            throw artError
          }
        } else {
          throw artError
        }
      }
      // Keep the AI art for future re-composition
      try {
        const savedArt = await saveUpload('posters', art, makeFilename('png'))
        await db.poster.update({ where: { id: posterId }, data: { artStoragePath: savedArt.storagePath } })
      } catch { /* art persistence is best-effort */ }
    } else {
      const template = poster.template
      const artData = template?.imageStoragePath
        ? await readByStoragePath(template.imageStoragePath)
        : await imageDataUriFromUrl(template?.imageUrl ?? null).then(async (uri) => {
            if (!uri || !template?.imageUrl) return null
            const sp = storagePathFromUrl(template.imageUrl)
            return sp ? readByStoragePath(sp) : null
          })
      if (!artData) throw new Error('TEMPLATE_ART_UNREADABLE')
      art = artData
    }

    // ── 2. Logo ──
    let logoDataUri: string | null = null
    if (elements.logo) {
      if (agency.logoStorageKey) {
        const buf = await readByStoragePath(agency.logoStorageKey)
        if (buf) logoDataUri = `data:${sniffImageMime(buf)};base64,${buf.toString('base64')}`
      }
      if (!logoDataUri && agency.logoUrl) {
        const sp = storagePathFromUrl(agency.logoUrl)
        if (sp) {
          const buf = await readByStoragePath(sp)
          if (buf) logoDataUri = `data:${sniffImageMime(buf)};base64,${buf.toString('base64')}`
        }
      }
    }

    // ── 3. Compose ──
    const headline = poster.template?.headline
      ? (() => { try { const h = JSON.parse(poster.template.headline); return typeof h === 'string' ? h : (h.ar || h.fr || h.en || null) } catch { return null } })()
      : null

    const svg = await composePosterSvg({
      art,
      sizeKey,
      accent,
      category: agency.category,
      agency: {
        name: agency.name,
        customCode: agency.customCode,
        address: agency.address,
        phone: agency.phone,
        email: agency.email,
        website: agency.website,
      },
      logoDataUri,
      headline,
      elements,
      settings,
    })
    const png = rasterizeSvg(svg)

    // ── 4. Store + mark READY ──
    const saved = await saveUpload('posters', png, makeFilename('png'))
    const url = publicFilePathForStoragePath(saved.storagePath)
    await db.poster.update({
      where: { id: posterId },
      data: {
        status: 'READY',
        imageUrl: url,
        imageStoragePath: saved.storagePath,
        error: null,
        statusText: null,
      },
    })
    return { ok: true, status: 'READY', imageUrl: url }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try {
      await db.poster.update({
        where: { id: posterId },
        data: { status: 'FAILED', error: message.slice(0, 300) },
      })
    } catch { /* row vanished — nothing to mark */ }
    return { ok: false, status: 'FAILED', error: message }
  }
}

/** Fire-and-forget kick with a hard timeout guard (never crashes the API). */
export function kickPosterJob(posterId: string): void {
  void (async () => {
    try {
      await Promise.race([
        processPosterJob(posterId),
        new Promise<ProcessPosterResult>((_, reject) => setTimeout(() => reject(new Error('POSTER_JOB_TIMEOUT')), 180_000)),
      ])
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      try {
        await db.poster.updateMany({
          where: { id: posterId, status: { in: ['PENDING', 'GENERATING'] } },
          data: { status: 'FAILED', error: message.slice(0, 300) },
        })
      } catch { /* ignore */ }
    }
  })()
}
