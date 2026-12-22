/**
 * chat-security.ts — 0.7.17 INTERNAL AGENCY CHAT security primitives.
 *
 * Single source of truth for every chat upload/safety decision (mirrored in
 * apps/desktop/local-api/lib/chat.js for the local server):
 *
 *  1. KINDS + MIME WHITELISTS — a fixed table kind → allowed extensions +
 *     allowed MIME families. SVG is deliberately EXCLUDED (scriptable when
 *     served inline); HTML/JS/SVG can never pass.
 *  2. SIZE CAPS — per kind, per profile: 'cloud' (tighter) and 'lan'
 *     (local/desktop server — the agency's own machine, more headroom).
 *     Env overrides: CHAT_MAX_IMAGE_MB / CHAT_MAX_AUDIO_MB / CHAT_MAX_VIDEO_MB /
 *     CHAT_MAX_FILE_MB / CHAT_LAN_VIDEO_MB (clamped to sane minima).
 *  3. MAGIC-BYTE SNIFFING — the first bytes of the stream decide the real
 *     content type; a mismatch with the declared kind is a REJECTION (never
 *     a silent re-type). Executable/polyglot signatures (PE 'MZ', ELF,
 *     Mach-O, shell shebang) are hard-rejected for every kind.
 *  4. FILENAME SANITIZING — the client name is display-only: basename,
 *     control-char strip, length cap; disk names are always server-generated
 *     (makeFilename) so no traversal or spoofing surface exists.
 *  5. QUOTA — per-agency rolling daily upload budget (sum of ChatAttachment
 *     rows created today), computed in the route (DB) not here.
 *
 * The route layer (routes/chat.ts) owns auth/membership/subscription checks;
 * this module is pure validation so the desktop port and the unit tests can
 * exercise the exact same rules.
 */

// ─── Attachment kinds ───────────────────────────────────────────────────────

export const CHAT_KINDS = ['image', 'audio', 'video', 'file'] as const
export type ChatAttachmentKind = (typeof CHAT_KINDS)[number]

export function isChatAttachmentKind(v: unknown): v is ChatAttachmentKind {
  return typeof v === 'string' && (CHAT_KINDS as readonly string[]).includes(v)
}

/** extension → canonical MIME (the ONLY mime we will ever store/serve). */
export const CHAT_MIME_BY_EXT: Record<string, string> = {
  // images
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  // audio
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  // video
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mkv: 'video/x-matroska',
  // documents / archives ('file' kind)
  pdf: 'application/pdf',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  zip: 'application/zip',
}

export const CHAT_KIND_EXTENSIONS: Record<ChatAttachmentKind, Set<string>> = {
  image: new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp']),
  audio: new Set(['mp3', 'ogg', 'oga', 'opus', 'wav', 'm4a', 'aac']),
  video: new Set(['mp4', 'm4v', 'webm', '3gp', 'mkv']),
  file: new Set(['pdf', 'txt', 'csv', 'json', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'zip']),
}

/** kinds whose bytes the client may render inline in the thread. */
export function isInlineRenderable(kind: ChatAttachmentKind, mime: string): boolean {
  if (kind === 'image') return /^image\//.test(mime) && mime !== 'image/svg+xml'
  if (kind === 'audio' || kind === 'video') return true
  return mime === 'application/pdf'
}

// ─── Size caps ──────────────────────────────────────────────────────────────

function envMb(name: string): number | null {
  const raw = process.env[name]
  if (!raw) return null
  const n = Number.parseFloat(raw)
  return Number.isFinite(n) && n > 0 ? n : null
}

function clampMb(n: number, minMb: number): number {
  return Math.max(minMb, n) * 1024 * 1024
}

/**
 * Per-kind byte caps. The 'lan' profile (desktop local API / self-hosted LAN
 * server) allows heavier media — the traffic never leaves the agency's own
 * network. Cloud stays tight to protect vendor bandwidth/storage.
 */
export const CHAT_SIZE_CAPS = {
  cloud: {
    image: clampMb(envMb('CHAT_MAX_IMAGE_MB') ?? 15, 1),
    audio: clampMb(envMb('CHAT_MAX_AUDIO_MB') ?? 25, 1),
    video: clampMb(envMb('CHAT_MAX_VIDEO_MB') ?? 100, 1),
    file: clampMb(envMb('CHAT_MAX_FILE_MB') ?? 25, 1),
  },
  lan: {
    image: clampMb(envMb('CHAT_LAN_IMAGE_MB') ?? 30, 1),
    audio: clampMb(envMb('CHAT_LAN_AUDIO_MB') ?? 50, 1),
    video: clampMb(envMb('CHAT_LAN_VIDEO_MB') ?? 300, 1),
    file: clampMb(envMb('CHAT_LAN_FILE_MB') ?? 200, 1),
  },
} as const

export type ChatProfile = keyof typeof CHAT_SIZE_CAPS

export function chatMaxBytes(kind: ChatAttachmentKind, profile: ChatProfile): number {
  return CHAT_SIZE_CAPS[profile][kind]
}

/** Rolling per-agency daily upload budget (bytes). */
export function chatDailyQuotaBytes(profile: ChatProfile): number {
  return profile === 'cloud' ? 500 * 1024 * 1024 : 5 * 1024 * 1024 * 1024
}

export const CHAT_MAX_ATTACHMENTS_PER_MESSAGE = 6
/** Plaintext body cap. Encrypted envelopes get double (base64 + IV/tag). */
export const CHAT_MAX_BODY_CHARS = 8000
export const CHAT_MAX_ENCRYPTED_BODY_CHARS = 16384

// ─── Magic-byte sniffing ────────────────────────────────────────────────────

/**
 * Detect the container family from the leading bytes. Returns the canonical
 * MIME we would store, or null when the format is unknown to the whitelist.
 */
export function sniffChatMime(buf: Buffer): string | null {
  if (buf.length < 12) return null
  const b = buf
  const ascii = (start: number, s: string) => b.subarray(start, start + s.length).toString('latin1') === s

  // ── Executable / polyglot hard-rejects (checked FIRST, before any
  //    allowlist — an 'MZ' prefix must never pass as anything else).
  if (ascii(0, 'MZ')) return 'executable/pe'
  if (b[0] === 0x7f && ascii(1, 'ELF')) return 'executable/elf'
  // Mach-O / universal-binary magics as RAW byte sequences (FEEDFACE,
  // FEEDFACF + byte-swapped variants + FAT 'CAFEBABE').
  if (
    (b[0] === 0xfe && b[1] === 0xed && b[2] === 0xfa && (b[3] === 0xce || b[3] === 0xcf)) ||
    (b[3] === 0xfe && b[2] === 0xed && b[1] === 0xfa && (b[0] === 0xce || b[0] === 0xcf)) ||
    (b[0] === 0xca && b[1] === 0xfe && b[2] === 0xba && b[3] === 0xbe)
  ) {
    return 'executable/mach-o'
  }
  if (b[0] === 0x23 && b[1] === 0x21) return 'executable/shebang' // "#!"

  // ── Images
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b[0] === 0x89 && ascii(1, 'PNG')) return 'image/png'
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif'
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp'
  if (ascii(0, 'BM')) return 'image/bmp'

  // ── Audio
  if (ascii(0, 'ID3')) return 'audio/mpeg'
  // Bare MPEG audio frame sync (0xFF Ex/Fx with valid layer bits) — mp3/aac.
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'audio/mpeg'
  if (ascii(0, 'OggS')) return 'audio/ogg'
  if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'audio/wav'

  // ── Containers (mp4/m4a/m4v/mov/3gp all share the ftyp box)
  if (ascii(4, 'ftyp')) {
    const brand = b.subarray(8, 12).toString('latin1')
    if (brand.startsWith('3g')) return 'video/3gpp'
    if (brand.startsWith('M4A')) return 'audio/mp4'
    if (brand.startsWith('M4V')) return 'video/mp4'
    return 'video/mp4' // isom/mp42/mp41 dash … — mp4 family
  }
  if (ascii(0, '\u{1a}\u{45}\u{df}\u{a3}')) {
    // EBML — Matroska/WebM family (distinguish by DocType later; WebM/MKV
    // both map to video/x-matroska in practice for our purposes).
    return 'video/x-matroska'
  }

  // ── Documents / archives
  if (ascii(0, '%PDF')) return 'application/pdf'
  if (ascii(0, 'PK\u{03}\u{04}') || ascii(0, 'PK\u{05}\u{06}') || ascii(0, 'PK\u{07}\u{08}')) {
    // ZIP container — could be docx/xlsx/pptx as well; resolved against the
    // declared extension below (OOXML = PK + [Content_Types].xml early).
    const head = b.subarray(0, Math.min(64, buf.length)).toString('latin1')
    if (head.includes('word/')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    if (head.includes('xl/')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    if (head.includes('ppt/')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    return 'application/zip'
  }

  // ── Text families (allow only declared text kinds)
  const isUtf8Text = (() => {
    let bad = 0
    for (let i = 0; i < Math.min(512, buf.length); i++) {
      const c = b[i]
      if (c === 0) return false // NUL → binary
      if (c < 0x09 || (c > 0x0d && c < 0x20)) bad++
    }
    return bad === 0
  })()
  if (isUtf8Text) return 'text/plain'

  return null
}

export interface ChatUploadValidationResult {
  ok: true
  kind: ChatAttachmentKind
  mime: string
  ext: string
  /** sniffed family must agree with the declared kind — recorded for logs */
  sniffedMime: string
}

export interface ChatUploadRejection {
  ok: false
  error: string
  code: 'EMPTY_FILE' | 'TOO_LARGE' | 'BAD_EXT' | 'EXT_KIND_MISMATCH' | 'SNIFF_MISMATCH' | 'EXECUTABLE' | 'UNKNOWN_FORMAT'
}

/** extension of a sanitized display name (lowercase, alphanumeric). */
function extOf(name: string): string {
  const parts = name.toLowerCase().split('.')
  const ext = parts.length > 1 ? parts[parts.length - 1] : ''
  return /^[a-z0-9]{1,10}$/.test(ext) ? ext : ''
}

/**
 * Full upload validation: size → extension whitelist (against the DECLARED
 * kind) → magic-byte sniff (against the REAL bytes). The declared MIME is
 * never trusted — the stored mimeType comes from the sniff/extension table.
 */
export function validateChatUpload(
  buffer: Buffer,
  declaredName: string,
  declaredKind: string,
  profile: ChatProfile = 'cloud',
): ChatUploadValidationResult | ChatUploadRejection {
  if (!buffer || buffer.length === 0) {
    return { ok: false, error: 'Empty file', code: 'EMPTY_FILE' }
  }

  const kind = isChatAttachmentKind(declaredKind) ? declaredKind : null
  if (!kind) {
    return { ok: false, error: 'Unknown attachment kind', code: 'BAD_EXT' }
  }

  if (buffer.length > chatMaxBytes(kind, profile)) {
    const mb = Math.round(chatMaxBytes(kind, profile) / 1024 / 1024)
    return { ok: false, error: `File too large — ${kind} limit is ${mb}MB`, code: 'TOO_LARGE' }
  }

  const ext = extOf(declaredName)
  if (!ext || !CHAT_KIND_EXTENSIONS[kind].has(ext)) {
    return {
      ok: false,
      error: `Extension ".${ext || '?'}" not allowed for ${kind} attachments`,
      code: kind === 'file' && !ext ? 'BAD_EXT' : 'EXT_KIND_MISMATCH',
    }
  }

  const sniffed = sniffChatMime(buffer)
  if (!sniffed) {
    return { ok: false, error: 'Unrecognized or unsupported file format', code: 'UNKNOWN_FORMAT' }
  }

  if (sniffed.startsWith('executable/')) {
    return { ok: false, error: 'Executable files are not allowed', code: 'EXECUTABLE' }
  }

  // The sniffed family must be compatible with the declared kind.
  // ISO-BMFF/EBML containers (ftyp/EBML boxes) get latitude: an .m4a file may
  // sniff as a generic mp4 ftyp box, a .webm as EBML/Matroska — all valid.
  const containerLatitude =
    sniffed === 'video/mp4' || sniffed === 'video/3gpp' || sniffed === 'video/x-matroska' || sniffed === 'audio/mp4'
  // Images have unique magic numbers — require the EXACT codec match with the
  // declared extension (jpeg bytes renamed .png is a classic polyglot trick).
  const canonical = CHAT_MIME_BY_EXT[ext]
  const familyOk =
    (kind === 'image' && sniffed === canonical) ||
    (kind === 'audio' && (sniffed.startsWith('audio/') || containerLatitude)) ||
    (kind === 'video' && (sniffed.startsWith('video/') || containerLatitude)) ||
    (kind === 'file' &&
      (sniffed === 'application/pdf' ||
        sniffed.startsWith('text/') ||
        sniffed === 'application/json' ||
        sniffed === 'application/zip' ||
        sniffed.startsWith('application/vnd.openxmlformats') ||
        sniffed === 'application/msword'))
  if (!familyOk) {
    return {
      ok: false,
      error: `Content does not match the declared type — looks like ${sniffed}`,
      code: 'SNIFF_MISMATCH',
    }
  }

  // Canonical stored MIME: the extension table wins (sniff only resolves the
  // family — e.g. every ftyp box sniffs as video/mp4 but .m4a stays audio/mp4).
  const mime = CHAT_MIME_BY_EXT[ext] ?? sniffed

  return { ok: true, kind, mime, ext, sniffedMime: sniffed }
}

// ─── Filename sanitizing ────────────────────────────────────────────────────

/**
 * Sanitize a client-supplied DISPLAY name. The result never touches the
 * disk (disk names are makeFilename()), but it still gets hardened because
 * it is echoed back in JSON payloads and UI chips:
 *   - basename only (no path separators, no traversal)
 *   - control chars + zero-width stripped
 *   - length capped at 120 chars
 *   - extension kept from the validated whitelist only
 */
export function sanitizeChatFileName(name: string, validatedExt: string): string {
  const base = String(name ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()!
    // strip control chars + zero-width + BOM
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .trim()
  const safeBase = base.slice(0, 120 - validatedExt.length - 1)
  if (!safeBase) return `attachment.${validatedExt}`
  // Ensure the stored name ends with the VALIDATED extension (never the raw one).
  const withoutExt = safeBase.replace(/\.[^.]{0,10}$/, '')
  return `${withoutExt || 'attachment'}.${validatedExt}`
}

// ─── Text hardening ────────────────────────────────────────────────────────

/**
 * Strip control characters (except \n \t \r) from a plaintext chat body.
 * Rendering happens client-side via React text nodes (no HTML), so this is
 * defense-in-depth for log sinks / notification previews.
 */
export function sanitizeChatText(text: string, maxLen: number): string {
  return String(text ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .slice(0, maxLen)
}

// ─── E2EE envelope shape validation (server-side passthrough guard) ────────

/**
 * A valid E2EE body envelope is: "v1.<ivB64>.<ciphertextB64>" (base64 std).
 * The server cannot decrypt it — this only enforces a bounded, structured
 * opaque payload so arbitrary junk cannot fill the DB column.
 */
const E2EE_ENVELOPE_RE = /^v1\.[A-Za-z0-9+/]{16,24}={0,2}\.[A-Za-z0-9+/]+=*$/

export function isPlausibleE2eeEnvelope(body: string): boolean {
  if (!body || body.length > CHAT_MAX_ENCRYPTED_BODY_CHARS) return false
  return E2EE_ENVELOPE_RE.test(body)
}

/**
 * Validate a wrapped conversation-key blob (self-describing):
 *   "v1.<senderSpkiPubB64>.<ivB64>.<wrappedKeyB64>"
 * The sender public key rides INSIDE the blob so the recipient can unwrap
 * without the server storing any extra metadata. Total ≈ 122+16+80 chars —
 * capped at 1200. Still fully opaque to the server.
 */
export function isPlausibleWrappedKey(wrapped: string): boolean {
  return (
    typeof wrapped === 'string' &&
    wrapped.length >= 64 &&
    wrapped.length <= 1200 &&
    /^v1\.[A-Za-z0-9+/]{100,600}={0,2}\.[A-Za-z0-9+/]{16,24}={0,2}\.[A-Za-z0-9+/]+=*$/.test(wrapped)
  )
}

/** Validate a base64 SPKI public key shape (ECDH P-256 SPKI ≈ 91 bytes → 120-128 b64 chars). */
export function isPlausiblePublicKey(pub: string): boolean {
  return typeof pub === 'string' && pub.length >= 100 && pub.length <= 512 && /^[A-Za-z0-9+/]+=*$/.test(pub)
}

/** Device id shape — client-generated opaque string, bounded. */
export function isPlausibleDeviceId(id: string): boolean {
  return typeof id === 'string' && id.length >= 6 && id.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(id)
}

/**
 * Server profile → cap table key. The DESKTOP local API (agency's own
 * machine) sets CHAT_PROFILE=lan; the vendor cloud stays 'cloud'.
 */
export function makeChatProfile(): ChatProfile {
  return process.env.CHAT_PROFILE === 'lan' ? 'lan' : 'cloud'
}
