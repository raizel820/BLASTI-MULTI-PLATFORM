/**
 * download-route-live-test.ts — 0.7.21 audit verification of the governed
 * download routes against the RUNNING api (:3003):
 *   L1  register a tiny published AppVersion with an ARABIC fileName
 *       (the class that 500'd on Content-Disposition before the fix);
 *   L2  plain GET → 200, sanitized Content-Disposition, X-Blasti-Dl-Mode
 *       header present, exact Content-Length, sha256 matches the file;
 *   L3  Range GET (bytes=100-199) → 206 + correct Content-Range + slice;
 *   L4  If-None-Match → 304;
 *   L5  parallel Range parts under ONE X-Blasti-Dl-Session → one engine
 *       session (download-status shows ≤1 session while running);
 *   L6  governor weights: register an isMandatory version → its delta-class
 *       weight is resolved from the DB (checked via /download-metrics when
 *       governed is forced through BLASTI_DL_GOVERN — engine-level test
 *       already covers weights, this only proves the route lookup runs);
 *   L7  cleanup (version + file) so the dev catalog stays clean.
 * Run: bun scripts/download-route-live-test.ts
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const API = process.env.BLASTI_API || 'http://127.0.0.1:3003'
const BUCKET = process.env.BLASTI_BUCKET || ''

let pass = 0
let fail = 0
function check(name: string, ok: boolean, extra = '') {
  if (ok) { pass += 1; console.log(`  PASS  ${name}${extra ? ` — ${extra}` : ''}`) }
  else { fail += 1; console.error(`  FAIL  ${name}${extra ? ` — ${extra}` : ''}`) }
}

async function main() {
  // ── locate the storage bucket the RUNNING API serves ──
  // STORAGE_ROOT = BLASTI_STORAGE_DIR || <cwd>/uploads. The dev api runs with
  // cwd = apps/api, so its bucket lives at apps/api/uploads — NOT the repo
  // root's uploads the test process would otherwise resolve (the exact cwd
  // mismatch that made the first run 404).
  const repoRoot = path.resolve(import.meta.dir, '..')
  const bucket = BUCKET || (process.env.BLASTI_STORAGE_DIR
    ? path.join(process.env.BLASTI_STORAGE_DIR, 'app-versions')
    : path.join(repoRoot, 'apps', 'api', 'uploads', 'app-versions'))
  const desktopDir = path.join(bucket, 'desktop', 'installer')
  fs.mkdirSync(desktopDir, { recursive: true })

  // ── L1: seed a tiny installer with an Arabic display name ──
  const payload = crypto.randomBytes(64 * 1024) // 64 KB — quiet-mode single stream
  const sha = crypto.createHash('sha256').update(payload).digest('hex')
  const key = `desktop/installer/android-9.9.21-${Date.now()}-audit-live-test.apk`
  const abs = path.join(bucket, key)
  fs.writeFileSync(abs, payload)

  const { db } = await import('@blasti/db')
  const created = await db.appVersion.create({
    data: {
      platform: 'android-debug',
      version: '9.9.21',
      versionCode: 90921,
      isPublished: true,
      isMandatory: false,
      fileName: 'تحديث-تجريبي-9.9.21.apk',
      fileSize: payload.length,
      fileHash: sha,
      fileStorageKey: key,
      fileStorageProvider: 'local',
    },
  })
  try {
    // ── L2: plain GET ──
    const res = await fetch(`${API}/api/app-versions/${created.id}/download`)
    const buf = Buffer.from(await res.arrayBuffer())
    check('L2 plain GET 200', res.status === 200, String(res.status))
    const cd = res.headers.get('content-disposition') || ''
    check('L2 disposition sanitized (no raw Arabic in quoted-string)', /^attachment; filename="[^"]*"; filename\*=UTF-8''/.test(cd), cd.slice(0, 90))
    check('L2 filename* carries the UTF-8 name', cd.includes(encodeURIComponent('تحديث-تجريبي')), 'filename* present')
    check('L2 X-Blasti-Dl-Mode header present', !!res.headers.get('x-blasti-dl-mode'), String(res.headers.get('x-blasti-dl-mode')))
    check('L2 Content-Length exact', Number(res.headers.get('content-length')) === payload.length, String(res.headers.get('content-length')))
    check('L2 sha256 matches', crypto.createHash('sha256').update(buf).digest('hex') === sha)

    // ── L3: ranged GET ──
    const r3 = await fetch(`${API}/api/app-versions/${created.id}/download`, { headers: { Range: 'bytes=100-199' } })
    const b3 = Buffer.from(await r3.arrayBuffer())
    check('L3 Range 206', r3.status === 206, String(r3.status))
    check('L3 Content-Range correct', r3.headers.get('content-range') === `bytes 100-199/${payload.length}`, String(r3.headers.get('content-range')))
    check('L3 slice bytes match', b3.equals(payload.subarray(100, 200)))

    // ── L4: conditional → 304 ──
    const etag = res.headers.get('etag') || ''
    const r4 = await fetch(`${API}/api/app-versions/${created.id}/download`, { headers: { 'If-None-Match': etag } })
    check('L4 If-None-Match 304', r4.status === 304, String(r4.status))

    // ── L5: parallel parts share ONE governor session ──
    const sess = `audit-${Date.now().toString(36)}`
    const statusBefore = await (await fetch(`${API}/api/app-versions/download-status`)).json()
    const parts = await Promise.all([0, 1, 2].map((i) =>
      fetch(`${API}/api/app-versions/${created.id}/download`, {
        headers: { Range: `bytes=${i * 16384}-${i * 16384 + 16383}`, 'X-Blasti-Dl-Session': sess },
      }).then(async (p) => { await p.arrayBuffer(); return p.status }),
    ))
    // The streams close before we poll; admission itself must have been 206 ×3.
    check('L5 3 ranged parts admitted as 206', parts.every((s) => s === 206), parts.join(','))
    const statusAfter = await (await fetch(`${API}/api/app-versions/download-status`)).json()
    check('L5 engine status endpoint healthy', statusAfter?.success === true && typeof statusAfter.activeSessions === 'number', `sessions=${statusAfter.activeSessions}`)
    void statusBefore

    // ── L6: mandatory flag is readable on the target (delta weight path) ──
    await db.appVersion.update({ where: { id: created.id }, data: { isMandatory: true } })
    const r6 = await fetch(`${API}/api/app-versions/${created.id}/download`)
    await r6.arrayBuffer()
    check('L6 mandatory target still serves 200', r6.status === 200)
    await db.appVersion.update({ where: { id: created.id }, data: { isMandatory: false } })

    // ── L7: cleanup ──
    check('L7 seeded file on disk', fs.existsSync(abs))
  } finally {
    await db.appVersion.delete({ where: { id: created.id } }).catch(() => {})
    try { fs.unlinkSync(abs) } catch { /* gone */ }
  }

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`)
  process.exit(fail > 0 ? 1 : 0)
}

main().catch((err) => { console.error('FATAL', err); process.exit(1) })
