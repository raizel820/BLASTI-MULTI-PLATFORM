/**
 * Unit tests: crypto, refcount GC, queue persistence, retention, dedup.
 * Run: bun test tests/unit.test.ts
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { CipherEngine } from '../src/crypto/cipher'
import { KeyStore, generateRecoveryCode } from '../src/crypto/keys'
import { MetaStore } from '../src/meta/store'
import { VirtualClock } from '../src/core/clock'
import { EventBus } from '../src/core/events'
import { LocalProvider } from '../src/providers/local'
import { RetentionEngine, DEFAULT_RETENTION } from '../src/orchestrator/retention'
import { ProviderRegistry } from '../src/providers/registry'
import { redactText } from '../src/sources/logs'

const BASE = '/tmp/vault-unit'

function freshDir(name: string): string {
  const dir = path.join(BASE, name)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

// ── crypto ────────────────────────────────────────────────────────────────

describe('crypto engine', () => {
  test('seal/open roundtrip preserves bytes and hashes', async () => {
    const dir = freshDir('crypto')
    const keys = new KeyStore(dir)
    keys.initialize()
    const cipher = new CipherEngine(keys, 64 * 1024)
    const src = path.join(dir, 'plain.bin')
    const data = Buffer.alloc(300 * 1024)
    for (let i = 0; i < data.length; i++) data[i] = i % 251
    fs.writeFileSync(src, data)
    const res = await cipher.sealFile(src, path.join(dir, 'sealed'))
    expect(res.plainBytes).toBe(data.length)
    expect(fs.existsSync(`${path.join(dir, 'sealed')}.be1`)).toBe(true)

    const opened = cipher.openFile(`${path.join(dir, 'sealed')}.be1`, path.join(dir, 'opened.bin'), {
      expectPlainSha256: res.plainSha256,
    })
    expect(opened.plainBytes).toBe(data.length)
    expect(fs.readFileSync(path.join(dir, 'opened.bin')).equals(data)).toBe(true)
  })

  test('tampered ciphertext is refused', async () => {
    const dir = freshDir('crypto-tamper')
    const keys = new KeyStore(dir)
    keys.initialize()
    const cipher = new CipherEngine(keys, 32 * 1024)
    const src = path.join(dir, 'plain.txt')
    fs.writeFileSync(src, 'hello blasti vault '.repeat(500))
    await cipher.sealFile(src, path.join(dir, 'sealed'))
    const ctFile = `${path.join(dir, 'sealed')}.be1`
    // flip one byte in the middle of the ciphertext
    const buf = fs.readFileSync(ctFile)
    buf[Math.floor(buf.length / 2)] ^= 0x40
    fs.writeFileSync(ctFile, buf)
    expect(() => cipher.openFile(ctFile, path.join(dir, 'out.bin'))).toThrow()
  })

  test('truncated artifact is refused (missing footer)', async () => {
    const dir = freshDir('crypto-trunc')
    const keys = new KeyStore(dir)
    keys.initialize()
    const cipher = new CipherEngine(keys, 32 * 1024)
    const src = path.join(dir, 'plain.txt')
    fs.writeFileSync(src, 'x'.repeat(100_000))
    await cipher.sealFile(src, path.join(dir, 'sealed'))
    const ctFile = `${path.join(dir, 'sealed')}.be1`
    const buf = fs.readFileSync(ctFile)
    fs.writeFileSync(ctFile, buf.subarray(0, buf.length - 64))
    expect(() => cipher.openFile(ctFile, path.join(dir, 'out.bin'))).toThrow()
  })

  test('recovery kit restores the key from the code (VPS-loss scenario)', async () => {
    const dir = freshDir('crypto-recovery')
    const keys = new KeyStore(dir)
    const init = keys.initialize()
    expect(init.recoveryCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    const kit = keys.loadRecoveryKit()!
    const sealed = keys.sealJson({ secret: 42 })

    // simulate VPS loss: brand new empty keys dir
    const dir2 = freshDir('crypto-recovery2')
    const keys2 = new KeyStore(dir2)
    const recoveredKeyId = keys2.recoverFromKit(kit, init.recoveryCode)
    expect(recoveredKeyId).toBe(sealed.keyId)
    const opened = keys2.openJson<{ secret: number }>(sealed)
    expect(opened.secret).toBe(42)

    // wrong code must be rejected
    const keys3 = new KeyStore(freshDir('crypto-recovery3'))
    expect(() => keys3.recoverFromKit(kit, 'AAAA-BBBB-CCCC-DDDD-EEEE')).toThrow('recovery code rejected')
    void generateRecoveryCode
  })
})

// ── meta store + refcount GC ──────────────────────────────────────────────

describe('meta store refcounting', () => {
  let store: MetaStore
  let clock: VirtualClock

  beforeEach(() => {
    fs.rmSync(BASE + '/store', { recursive: true, force: true })
    clock = new VirtualClock('2026-12-01T00:00:00Z')
    store = new MetaStore(BASE + '/store/vault.db', clock)
  })
  afterEach(() => store.close())

  test('shared blob refcount survives one snapshot deletion (audited bug fixed)', () => {
    // blob referenced by two snapshots
    store.addBlobRef({ hash: 'aa'.repeat(32), size: 10, ctSize: 30, keyId: 'k', contentKind: 'media', snapshotId: 's1', componentId: 'media', logicalPath: 'uploads/a.png' })
    store.addBlobRef({ hash: 'aa'.repeat(32), size: 10, ctSize: 30, keyId: 'k', contentKind: 'media', snapshotId: 's2', componentId: 'media', logicalPath: 'uploads/a.png' })
    store.registerBlobCopy('aa'.repeat(32), 'local', 'blobs/aa/' + 'aa'.repeat(32) + '.be1')
    expect(store.blob('aa'.repeat(32))!.refCount).toBe(2)

    // snapshot s1 expires: blob MUST survive (still referenced by s2)
    store.dropSnapshotBlobRefs('s1')
    expect(store.blob('aa'.repeat(32))!.refCount).toBe(1)
    expect(store.blob('aa'.repeat(32))!.refCount).toBeGreaterThan(0)

    // only when ALL references expire does the blob become garbage
    store.dropSnapshotBlobRefs('s2')
    expect(store.blob('aa'.repeat(32))!.refCount).toBe(0)
    expect(store.unreferencedBlobs().length).toBe(1)
  })

  test('job queue survives store reopen (persistence, spec 11.4)', () => {
    const job = store.enqueueJob({ kind: 'backup', slots: ['backup'], payload: { source: 'all' } })
    store.claimJob(job.id)
    const before = store.getJob(job.id)!
    expect(before.state).toBe('running')

    // "restart": new store instance on the same file
    store.close()
    const store2 = new MetaStore(BASE + '/store/vault.db', clock)
    const after = store2.getJob(job.id)!
    expect(after.state).toBe('running')
    // boot recovery reaps it
    const stale = store2.staleRunningJobs({ backup: 60_000 }, Date.now())
    expect(stale.length).toBe(1)
    expect(stale[0].id).toBe(job.id)
    store2.finishJob(job.id, 'failed', 'orphaned')
    expect(store2.getJob(job.id)!.state).toBe('failed')
    store2.close()
  })
})

// ── retention ─────────────────────────────────────────────────────────────

describe('retention engine', () => {
  test('GFS tiers keep hourly/daily/weekly/monthly windows', () => {
    const dir = freshDir('retention')
    const clock = new VirtualClock('2027-06-30T00:00:00Z')
    const store = new MetaStore(path.join(dir, 'vault.db'), clock)
    const bus = new EventBus(clock)
    const local = new LocalProvider('local', { root: path.join(dir, 'repo') })
    const providers = { byName: () => local, enabled: () => [local], build: () => local } as unknown as ProviderRegistry
    const engine = new RetentionEngine(store, providers, clock, bus)
    for (const p of DEFAULT_RETENTION) store.setRetentionPolicy(p)

    // seed db snapshots hourly for 40 days
    for (let d = 0; d < 40; d++) {
      for (let h = 0; h < 4; h++) {
        const created = new Date(Date.parse('2027-06-30T00:00:00Z') - (d * 4 + h + 1) * 6 * 3600_000)
        const manifest = makeManifest(`bs-${d}-${h}`, created.toISOString())
        store.insertSnapshot(manifest, null)
      }
    }
    const before = store.listSnapshots({ limit: 5000 }).length
    const sweep = engine.sweep()
    const after = store.listSnapshots({ limit: 5000 }).length
    // hourly(12 within 3d) + daily(14) + weekly(~6) + monthly(2) - overlaps ~ 30
    expect(before).toBe(160)
    expect(after).toBeLessThan(before)
    expect(after).toBeGreaterThanOrEqual(20) // floors respected
    expect(after).toBeLessThanOrEqual(40)
    expect(sweep.deletedSnapshots.length).toBeGreaterThan(0)
    store.close()
  })

  test('protected + exempt snapshots are never expired', () => {
    const dir = freshDir('retention-protected')
    const clock = new VirtualClock('2027-06-30T00:00:00Z')
    const store = new MetaStore(path.join(dir, 'vault.db'), clock)
    const bus = new EventBus(clock)
    const local = new LocalProvider('local', { root: path.join(dir, 'repo') })
    const providers = { byName: () => local, enabled: () => [local] } as unknown as ProviderRegistry
    const engine = new RetentionEngine(store, providers, clock, bus)
    for (const p of DEFAULT_RETENTION) {
      const policy = { ...p }
      if (policy.source === 'db') policy.exemptSnapshotIds = ['bs-old-exempt']
      store.setRetentionPolicy(policy)
    }

    const old = new Date(Date.parse('2027-06-30T00:00:00Z') - 200 * 86_400_000).toISOString()
    store.insertSnapshot(makeManifest('bs-old-protected', old), 'published')
    store.insertSnapshot(makeManifest('bs-old-exempt', old), null)
    for (let i = 0; i < 6; i++) store.insertSnapshot(makeManifest(`bs-old-plain-${i}`, old), null)
    const sweep = engine.sweep()
    expect(store.snapshotManifest('bs-old-protected')).not.toBeNull()
    expect(store.snapshotManifest('bs-old-exempt')).not.toBeNull()
    // min-versions floor keeps the last 3 plain ones (all same timestamp
    // here, so assert the COUNT): 6 plains - 5 dropped = 1 + protected + exempt
    expect(store.listSnapshots({ limit: 5000 }).length).toBe(3)
    expect(sweep.skipped.some((s) => s.snapshotId === 'bs-old-protected')).toBe(true)
    store.close()
  })
})

function makeManifest(id: string, createdAt: string) {
  return {
    manifestVersion: 1 as const,
    id,
    createdAt,
    trigger: 'scheduled' as const,
    status: 'complete' as const,
    label: 'test',
    appVersion: '1.0.0',
    host: { name: 'test', platform: 'linux' },
    encryption: { alg: 'AES-256-GCM' as const, keyId: 'k1', frameFormat: 'BLASTI-ENC-1' as const },
    components: [
      { id: 'db:primary', type: 'database' as const, source: 'db:primary', status: 'complete' as const, critical: true, blobs: [{ hash: id + '00'.repeat(16), bytes: 1, ctBytes: 2, keyId: 'k1' }], meta: {} },
    ],
    totals: { blobs: 1, plainBytes: 1, ctBytes: 2 },
    dependsOn: [],
    providers: [{ name: 'local', kind: 'local' as const }],
  }
}

// ── log redaction ─────────────────────────────────────────────────────────

describe('log redaction (spec 5.7)', () => {
  test('secrets never survive redaction', () => {
    const input = [
      'POST /login password=SuperSecret123 ok',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c',
      'postgres://admin:p4ssw0rd@db:5432/blasti',
      '"refreshToken":"abc123secret"',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----',
      'x-api-key: sk-live-abcdef1234567890abcdef',
    ].join('\n')
    const out = redactText(input)
    expect(out).not.toContain('SuperSecret123')
    expect(out).not.toContain('p4ssw0rd')
    expect(out).not.toContain('abc123secret')
    expect(out).not.toContain('MIIEow')
    expect(out).not.toContain('sk-live')
    expect(out).toContain('[REDACTED]')
  })
})
