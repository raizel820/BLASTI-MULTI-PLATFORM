/**
 * BLASTI Vault service entrypoint (systemd-friendly, spec 1.1: runs
 * independently of the BLASTI API - BLASTI can be completely down).
 * Boot: keys (first run prints the one-time recovery code), registries,
 * orphan recovery, scheduler + queue, admin API + panel.
 */
import { createVault, initializeVaultKeys, defaultPaths } from './vault'
import { VaultApiServer } from './api/server'

async function main(): Promise<void> {
  const { dataDir, keysDir } = defaultPaths()
  const init = initializeVaultKeys(keysDir)
  if (init.created && init.recoveryCode) {
    // shown exactly once - the only way to recover keys if the VPS is lost
    console.log('══════════════════════════════════════════════════════════════')
    console.log('  BLASTI Vault first boot: RECOVERY CODE (store it OFF this VPS)')
    console.log(`  ${init.recoveryCode}`)
    console.log('  Without this code (or a key backup) encrypted backups are')
    console.log('  unrecoverable when the VPS is lost. Keep it in a password manager.')
    console.log('══════════════════════════════════════════════════════════════')
  }

  const vault = createVault()
  const settings = vault.settings()

  // boot recovery: jobs left 'running' by a crash are failed + requeued
  const orphans = vault.orchestrator.queue.recoverOrphans()
  if (orphans.length > 0) console.log(`[vault] recovered ${orphans.length} orphaned job(s) from the previous run`)

  vault.orchestrator.start(15_000)

  const port = Number(process.env.BLASTI_VAULT_PORT ?? settings.apiPort ?? 3010)
  const token = process.env.BLASTI_VAULT_TOKEN ?? null
  const api = new VaultApiServer(vault, { port, token })
  await api.listen()
  console.log(`[vault] orchestrator running - API+panel on http://127.0.0.1:${port}/api/panel (data: ${dataDir})`)

  const shutdown = () => {
    console.log('[vault] shutting down...')
    api.close()
    vault.close()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

void main().catch((err) => {
  console.error('[vault] fatal boot error:', err)
  process.exit(1)
})
