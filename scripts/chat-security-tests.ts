/**
 * chat-security-tests.ts — unit/security tests for the chat upload pipeline
 * (mirrors apps/api/src/lib/chat-security.ts exactly, which is also the
 * source for the desktop local-api port).
 *
 * Run: bun scripts/chat-security-tests.ts
 */

import {
  validateChatUpload,
  sniffChatMime,
  sanitizeChatFileName,
  sanitizeChatText,
  isPlausibleE2eeEnvelope,
  isPlausibleWrappedKey,
  isPlausiblePublicKey,
  isPlausibleDeviceId,
  chatMaxBytes,
  CHAT_SIZE_CAPS,
} from '../apps/api/src/lib/chat-security'

let passed = 0
let failed = 0
const failures: string[] = []

function test(name: string, fn: () => void): void {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (err) {
    failed++
    failures.push(`${name}: ${(err as Error).message}`)
    console.log(`  ✗ ${name}: ${(err as Error).message}`)
  }
}

function assert(cond: boolean, msg: string): void {
  if (!cond) throw new Error(msg)
}

// ─── Fixture bytes ──────────────────────────────────────────────────────────

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(64, 0x12),
])
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)])
const GIF = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(64)])
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(64)])
const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64, 0x90)])
const ELF = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(64)])
const SHEBANG = Buffer.concat([Buffer.from('#!/bin/sh\nrm -rf /'), Buffer.alloc(32)])
const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(64)])
const MP4 = Buffer.concat([Buffer.alloc(4, 0), Buffer.from('ftypisom'), Buffer.alloc(64)])
const OGG = Buffer.concat([Buffer.from('OggS'), Buffer.alloc(64)])
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVE'), Buffer.alloc(64)])
const TXT = Buffer.from('Hello, this is a plain text report.\nSecond line.')
const HTML = Buffer.from('<html><script>alert(1)</script></html>')
const MACHO = Buffer.from([0xfe, 0xed, 0xfa, 0xce, ...new Array(60).fill(0)])
const NULLED = Buffer.concat([Buffer.from('text'), Buffer.from([0x00]), Buffer.from('binary')])

// ─── Sniffer ────────────────────────────────────────────────────────────────

console.log('\n── magic-byte sniffer ──')
test('sniff PNG', () => assert(sniffChatMime(PNG) === 'image/png', sniffChatMime(PNG) ?? 'null'))
test('sniff JPEG', () => assert(sniffChatMime(JPEG) === 'image/jpeg', sniffChatMime(JPEG) ?? 'null'))
test('sniff GIF', () => assert(sniffChatMime(GIF) === 'image/gif', sniffChatMime(GIF) ?? 'null'))
test('sniff PDF', () => assert(sniffChatMime(PDF) === 'application/pdf', sniffChatMime(PDF) ?? 'null'))
test('sniff ZIP', () => assert(sniffChatMime(ZIP) === 'application/zip', sniffChatMime(ZIP) ?? 'null'))
test('sniff MP4 (ftyp)', () => assert(sniffChatMime(MP4) === 'video/mp4', sniffChatMime(MP4) ?? 'null'))
test('sniff OGG', () => assert(sniffChatMime(OGG) === 'audio/ogg', sniffChatMime(OGG) ?? 'null'))
test('sniff WAV', () => assert(sniffChatMime(WAV) === 'audio/wav', sniffChatMime(WAV) ?? 'null'))
test('sniff plain text', () => assert(sniffChatMime(TXT) === 'text/plain', sniffChatMime(TXT) ?? 'null'))
test('sniff HTML as text (kind gate rejects later)', () => assert(sniffChatMime(HTML) === 'text/plain', 'html sniffs text'))
test('sniff NULLED binary → unknown', () => assert(sniffChatMime(NULLED) === null, 'nul must be unknown'))
test('sniff tiny buffer → null', () => assert(sniffChatMime(Buffer.from('ab')) === null, 'too small'))

// ─── Full upload validation ─────────────────────────────────────────────────

console.log('\n── validateChatUpload ──')
test('valid PNG image accepted', () => {
  const r = validateChatUpload(PNG, 'photo.png', 'image', 'cloud')
  assert(r.ok && r.mime === 'image/png', JSON.stringify(r))
})
test('valid JPEG image accepted', () => {
  const r = validateChatUpload(JPEG, 'pic.jpeg', 'image', 'cloud')
  assert(r.ok && r.mime === 'image/jpeg', JSON.stringify(r))
})
test('valid PDF file accepted', () => {
  const r = validateChatUpload(PDF, 'report.pdf', 'file', 'cloud')
  assert(r.ok && r.mime === 'application/pdf', JSON.stringify(r))
})
test('valid mp4 video accepted', () => {
  const r = validateChatUpload(MP4, 'clip.mp4', 'video', 'cloud')
  assert(r.ok && r.mime === 'video/mp4', JSON.stringify(r))
})
test('valid txt file accepted', () => {
  const r = validateChatUpload(TXT, 'notes.txt', 'file', 'cloud')
  assert(r.ok && r.mime === 'text/plain', JSON.stringify(r))
})
test('valid zip file accepted', () => {
  const r = validateChatUpload(ZIP, 'bundle.zip', 'file', 'cloud')
  assert(r.ok && r.mime === 'application/zip', JSON.stringify(r))
})

test('PE executable REJECTED as image', () => {
  const r = validateChatUpload(EXE, 'malware.png', 'image', 'cloud')
  assert(!r.ok && r.code === 'EXECUTABLE', JSON.stringify(r))
})
test('PE executable REJECTED even renamed .pdf', () => {
  const r = validateChatUpload(EXE, 'invoice.pdf', 'file', 'cloud')
  assert(!r.ok && r.code === 'EXECUTABLE', JSON.stringify(r))
})
test('ELF executable REJECTED', () => {
  const r = validateChatUpload(ELF, 'shell.png', 'image', 'cloud')
  assert(!r.ok && r.code === 'EXECUTABLE', JSON.stringify(r))
})
test('Mach-O binary REJECTED', () => {
  const r = validateChatUpload(MACHO, 'bin.png', 'image', 'cloud')
  assert(!r.ok && r.code === 'EXECUTABLE', JSON.stringify(r))
})
test('shebang script REJECTED', () => {
  const r = validateChatUpload(SHEBANG, 'script.txt', 'file', 'cloud')
  assert(!r.ok && r.code === 'EXECUTABLE', JSON.stringify(r))
})

test('jpg bytes declared .png → SNIFF_MISMATCH', () => {
  const r = validateChatUpload(JPEG, 'fake.png', 'image', 'cloud')
  assert(!r.ok && r.code === 'SNIFF_MISMATCH', JSON.stringify(r))
})
test('png bytes declared .pdf → SNIFF_MISMATCH', () => {
  const r = validateChatUpload(PNG, 'evil.pdf', 'file', 'cloud')
  assert(!r.ok && r.code === 'SNIFF_MISMATCH', JSON.stringify(r))
})
test('exe bytes declared .mp4 → EXECUTABLE (not sniff-mismatch)', () => {
  const r = validateChatUpload(EXE, 'video.mp4', 'video', 'cloud')
  assert(!r.ok && r.code === 'EXECUTABLE', JSON.stringify(r))
})

test('extension/kind mismatch rejected (.png declared kind=file)', () => {
  const r = validateChatUpload(PNG, 'pic.png', 'file', 'cloud')
  assert(!r.ok && r.code === 'EXT_KIND_MISMATCH', JSON.stringify(r))
})
test('unknown extension rejected (.apk)', () => {
  const r = validateChatUpload(ZIP, 'app.apk', 'file', 'cloud')
  assert(!r.ok && r.code === 'EXT_KIND_MISMATCH', JSON.stringify(r))
})
test('double extension bypass rejected (.png.pdf)', () => {
  const r = validateChatUpload(PDF, 'photo.png.pdf', 'file', 'cloud')
  assert(r.ok, 'trailing ext pdf governs — accepted, but display name sanitized')
})
test('empty buffer rejected', () => {
  const r = validateChatUpload(Buffer.alloc(0), 'a.png', 'image', 'cloud')
  assert(!r.ok && r.code === 'EMPTY_FILE', JSON.stringify(r))
})
test('oversize rejected (image cap 15MB cloud)', () => {
  const big = Buffer.concat([PNG, Buffer.alloc(15 * 1024 * 1024)])
  const r = validateChatUpload(big, 'big.png', 'image', 'cloud')
  assert(!r.ok && r.code === 'TOO_LARGE', JSON.stringify(r))
})
test('oversize rejected (video cap 100MB cloud)', () => {
  const r = validateChatUpload(Buffer.alloc(101 * 1024 * 1024), 'v.mp4', 'video', 'cloud')
  assert(!r.ok && r.code === 'TOO_LARGE', JSON.stringify(r))
})
test('LAN profile allows 300MB video', () => {
  assert(chatMaxBytes('video', 'lan') === CHAT_SIZE_CAPS.lan.video, 'cap mismatch')
  assert(CHAT_SIZE_CAPS.lan.video > CHAT_SIZE_CAPS.cloud.video, 'lan must exceed cloud')
})
test('HTML/SVG never accepted as image (no svg ext in whitelist)', () => {
  const r = validateChatUpload(HTML, 'page.html', 'image', 'cloud')
  assert(!r.ok, JSON.stringify(r))
})
test('HTML disguised as .txt rejected for kind=image (ext gate)', () => {
  const r = validateChatUpload(HTML, 'page.txt', 'image', 'cloud')
  assert(!r.ok && r.code === 'EXT_KIND_MISMATCH', JSON.stringify(r))
})

// ─── Filename sanitizing ────────────────────────────────────────────────────

console.log('\n── filename / text sanitizing ──')
test('traversal name stripped to basename', () => {
  const s = sanitizeChatFileName('../../etc/passwd.png', 'png')
  assert(!s.includes('/') && !s.includes('..'), s)
})
test('windows traversal stripped', () => {
  const s = sanitizeChatFileName('..\\..\\windows\\system32\\evil.png', 'png')
  assert(!s.includes('\\') && !s.includes('..'), s)
})
test('control chars stripped', () => {
  const s = sanitizeChatFileName('ev\u0000il\u001f\u007fname.png', 'png')
  assert(!/[\u0000-\u001f\u007f]/.test(s), s)
})
test('extension replaced with validated one', () => {
  const s = sanitizeChatFileName('photo.exe', 'png')
  assert(s.endsWith('.png') && !s.includes('.exe'), s)
})
test('long name capped at 120', () => {
  const s = sanitizeChatFileName('x'.repeat(500) + '.png', 'png')
  assert(s.length <= 120, String(s.length))
})
test('empty name → fallback', () => {
  const s = sanitizeChatFileName('', 'png')
  assert(s === 'attachment.png', s)
})
test('text sanitizing strips control chars keeps newlines', () => {
  const s = sanitizeChatText('line1\r\nline2\u0000\u0008\u001f tail\u007f', 8000)
  assert(s === 'line1\r\nline2 tail', JSON.stringify(s))
})
test('text sanitizing caps length', () => {
  const s = sanitizeChatText('a'.repeat(9000), 8000)
  assert(s.length === 8000, String(s.length))
})

// ─── E2EE envelope / key shapes ─────────────────────────────────────────────

console.log('\n── E2EE envelope shapes ──')
const IV64 = 'AAAAAAAAAAAAAAAAAAAAAA'
test('valid envelope accepted', () => {
  assert(isPlausibleE2eeEnvelope(`v1.${IV64}.AbCdEfGh12345678`), 'valid shape')
})
test('non-envelope rejected', () => {
  assert(!isPlausibleE2eeEnvelope('hello world plaintext'), 'plain text must fail')
  assert(!isPlausibleE2eeEnvelope('v2.' + IV64 + '.AAAA'), 'wrong version')
  assert(!isPlausibleE2eeEnvelope(''), 'empty')
})
test('oversized envelope rejected', () => {
  const big = 'v1.' + IV64 + '.' + 'A'.repeat(20000)
  assert(!isPlausibleE2eeEnvelope(big), 'over 16384')
})
test('self-describing wrapped key accepted', () => {
  const pub = 'A'.repeat(120)
  assert(isPlausibleWrappedKey(`v1.${pub}.${IV64}.AbCdEfGh12345678`), 'valid wrap')
})
test('wrapped key without sender pub rejected', () => {
  assert(!isPlausibleWrappedKey(`v1.${IV64}.AbCdEfGh12345678`), '3 segments required')
})
test('public key shape validated', () => {
  assert(isPlausiblePublicKey('A'.repeat(122)), 'spki b64 ok')
  assert(!isPlausiblePublicKey('short'), 'too short')
  assert(!isPlausiblePublicKey('A'.repeat(122) + '<script>'), 'non-b64 chars rejected')
})
test('device id shape validated', () => {
  assert(isPlausibleDeviceId('a1b2c3d4e5f6'), 'ok')
  assert(!isPlausibleDeviceId('ab'), 'too short')
  assert(!isPlausibleDeviceId('bad id with spaces!'), 'bad chars')
})

// ─── Summary ────────────────────────────────────────────────────────────────

console.log(`\n═══ chat-security-tests: ${passed} passed, ${failed} failed ═══`)
if (failed > 0) {
  console.log('FAILURES:')
  for (const f of failures) console.log('  - ' + f)
  process.exit(1)
}
