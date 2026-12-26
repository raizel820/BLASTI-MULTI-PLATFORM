import { createVault } from '../src/vault'
import fs from 'node:fs'

const dir = '/tmp/vault-smoke2'
fs.rmSync(dir, { recursive: true, force: true })
fs.rmSync('/tmp/vault-smoke2-keys', { recursive: true, force: true })
process.env.BLASTI_VAULT_PG_URL = 'postgresql://blasti:blasti@127.0.0.1:5432/blasti'
const vault = createVault({ dataDir: dir, keysDir: '/tmp/vault-smoke2-keys' })
const pg = vault.adapters.get('postgresql')!
console.log('1. detect...')
const info = await pg.detect()
console.log('   detect ok:', info?.version)
console.log('2. snapshot...')
const t0 = Date.now()
const artifact = await pg.snapshot(dir + '/staging-test')
console.log('   snapshot ok in', Date.now() - t0, 'ms, bytes:', artifact.bytes, 'tables:', Object.keys((artifact.meta.tableCounts as Record<string, number>) || {}).length)
console.log('3. verify...')
const v = await pg.verifyArtifact(artifact, { tableCounts: (artifact.meta.tableCounts as Record<string, number>) ?? {} })
console.log('   verify:', v.ok, v.checks.map(c => `${c.name}:${c.ok}`).join(' '))
console.log('4. seal via orchestrator sealFn...')
const seal = (vault.orchestrator as any).sealFn('test-snap')
const ref = await seal(artifact.file, { componentId: 'db:primary', contentKind: 'db' })
console.log('   sealed:', ref.hash.slice(0, 12), 'deduped:', ref.deduped, 'ctBytes:', ref.ctBytes)
console.log('5. materialize back...')
const mat = await vault.orchestrator.materialize(ref.hash, dir + '/mat.bin', ref.hash)
console.log('   materialized bytes:', mat.bytes, 'from', mat.source)
console.log('6. push state...')
await vault.orchestrator.pushVaultState()
console.log('   state pushed')
vault.close()
console.log('SMOKE2 OK')
process.exit(0)
