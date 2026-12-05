import { Hono } from 'hono'
import type { Context } from 'hono'
import { requireRole, authErrorResponse, getSessionUser } from '../lib/auth'
import { db } from '@blasti/db'
import { verifyPassword } from '../lib/password'
import {
  applyChanges,
  createBackup,
  diffBackup,
  listBackups,
  listEnvAudit,
  logEnvAction,
  readManagedConfig,
  resolveManagedFile,
  restoreBackup,
  restartAllowed,
  restartInstructions,
  runEnvTest,
  validateEnvValue,
  envVarSpecOf,
  type EnvChange,
  type EnvScope,
  type EnvTestTarget,
} from '../lib/env-manager'

/**
 * BLASTI Environment Manager API (0.6.156) — SUPER_ADMIN-only, platform-level
 * configuration service behind Platform Settings → Environment Manager.
 * Ordinary agency admins can NEVER reach these routes (requireRole below),
 * and every mutating action re-confirms the acting admin's password.
 *
 *   GET    /api/admin/env-manager/config?scope=api|web    → registry + masked values
 *   POST   /api/admin/env-manager/validate                → validate one value
 *   POST   /api/admin/env-manager/save                    → password + changes → backup → write → audit
 *   GET    /api/admin/env-manager/backups?scope=          → backup list
 *   GET    /api/admin/env-manager/backups/diff?scope=&file= → variable-level diff (masked)
 *   POST   /api/admin/env-manager/restore                 → password + backup file → restore → audit
 *   GET    /api/admin/env-manager/audit                   → recent audit rows (masked)
 *   POST   /api/admin/env-manager/test                    → database / email / payments test
 *   POST   /api/admin/env-manager/restart                 → password + service → controlled restart
 *
 * SECURITY: no endpoint returns the full .env contents; secret values are
 * masked before they leave env-manager.ts; no shell execution; SSH/signing
 * material is listed as locked and never read or written.
 */

const app = new Hono()

app.use('*', async (c, next) => {
  try {
    await requireRole(c, 'SUPER_ADMIN')
    // HTTPS-only outside localhost (production hardening per the spec).
    const host = c.req.header('host') || ''
    const isLocal = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
    const proto = c.req.header('x-forwarded-proto') || 'http'
    if (process.env.NODE_ENV === 'production' && !isLocal && proto === 'http') {
      return c.json({ success: false, error: 'Environment Manager requires HTTPS' }, 403)
    }
    await next()
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 401 | 403)
  }
})

function scopeOf(c: Context): EnvScope {
  return c.req.query('scope') === 'web' ? 'web' : 'api'
}

/** Verify the acting super admin's password (scrypt) — every mutation calls this. */
async function confirmActorPassword(c: Context, password: string): Promise<{ actorId: string; actorName: string } | { error: string }> {
  const user = await getSessionUser(c)
  if (!user) return { error: 'session expired — reload and try again' }
  if (!password || typeof password !== 'string') return { error: 'password confirmation is required' }
  const row = await db.user.findUnique({ where: { id: user.id }, select: { passwordHash: true, fullName: true } })
  if (!row?.passwordHash) return { error: 'account has no password set — contact the server operator' }
  const ok = await verifyPassword(password, row.passwordHash)
  if (!ok) return { error: 'password confirmation failed' }
  return { actorId: user.id, actorName: row.fullName || user.username || user.id }
}

// ─── Config view ─────────────────────────────────────────────────────────────

app.get('/config', async (c) => {
  try {
    const scope = scopeOf(c)
    const config = readManagedConfig(scope)
    const auditTotal = await db.envChangeAudit.count()
    return c.json({ success: true, data: { ...config, auditTotal } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to read configuration' }, 500)
  }
})

// ─── Validate one value ──────────────────────────────────────────────────────

app.post('/validate', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const key = String(body.key || '')
    const value = String(body.value ?? '')
    const spec = envVarSpecOf(key)
    const result = validateEnvValue(spec, key, value)
    return c.json({ success: true, data: result })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'validation failed' }, 500)
  }
})

// ─── Save (backup → write → audit) ───────────────────────────────────────────

app.post('/save', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const scope: EnvScope = body.scope === 'web' ? 'web' : 'api'
    const changes: EnvChange[] = Array.isArray(body.changes) ? body.changes : []
    if (changes.length === 0) return c.json({ success: false, error: 'no changes submitted' }, 400)
    const confirmation = await confirmActorPassword(c, String(body.password || ''))
    if ('error' in confirmation) return c.json({ success: false, error: confirmation.error }, 403)
    let result
    try {
      result = applyChanges(scope, changes)
    } catch (applyError) {
      await logEnvAction({
        ...confirmation,
        action: 'save',
        variables: changes.map((ch) => ({ key: ch.key, change: ch.action })),
        success: false,
        detail: (applyError as Error).message,
      })
      return c.json({ success: false, error: (applyError as Error).message }, 400)
    }
    await logEnvAction({
      ...confirmation,
      action: 'save',
      variables: result.applied,
      success: true,
      detail: `scope=${scope}${body.reason ? ` — ${String(body.reason).slice(0, 300)}` : ''}${result.backupFile ? ` — backup ${result.backupFile}` : ''}`,
    })
    return c.json({ success: true, data: result })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'save failed' }, 500)
  }
})

// ─── Backups ─────────────────────────────────────────────────────────────────

app.get('/backups', async (c) => {
  try {
    const file = resolveManagedFile(scopeOf(c))
    return c.json({ success: true, data: { file: file.path, exists: file.exists, backups: listBackups(file) } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to list backups' }, 500)
  }
})

app.get('/backups/diff', async (c) => {
  try {
    const file = resolveManagedFile(scopeOf(c))
    const backupFile = String(c.req.query('file') || '')
    const rows = diffBackup(file, backupFile)
    return c.json({ success: true, data: { backupFile, rows } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to diff backup' }, 400)
  }
})

app.post('/restore', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const scope: EnvScope = body.scope === 'web' ? 'web' : 'api'
    const backupFile = String(body.file || '')
    const confirmation = await confirmActorPassword(c, String(body.password || ''))
    if ('error' in confirmation) return c.json({ success: false, error: confirmation.error }, 403)
    let applied
    try {
      applied = restoreBackup(scope, backupFile)
    } catch (restoreError) {
      await logEnvAction({ ...confirmation, action: 'restore', variables: [{ key: backupFile }], success: false, detail: (restoreError as Error).message })
      return c.json({ success: false, error: (restoreError as Error).message }, 400)
    }
    await logEnvAction({
      ...confirmation,
      action: 'restore',
      variables: applied,
      success: true,
      detail: `scope=${scope} — restored ${backupFile} (current state backed up first)`,
    })
    return c.json({ success: true, data: { applied, restart: { api: true, web: scope === 'web' }, requiresRebuild: scope === 'web' } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'restore failed' }, 500)
  }
})

// ─── Audit trail ─────────────────────────────────────────────────────────────

app.get('/audit', async (c) => {
  try {
    const limit = Number(c.req.query('limit') || 50)
    const rows = await listEnvAudit(Number.isFinite(limit) ? limit : 50)
    return c.json({ success: true, data: { rows } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'failed to load audit trail' }, 500)
  }
})

// ─── Connectivity tests ──────────────────────────────────────────────────────

app.post('/test', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const scope: EnvScope = body.scope === 'web' ? 'web' : 'api'
    const target = String(body.target || '') as EnvTestTarget
    if (!['database', 'email', 'payments'].includes(target)) {
      return c.json({ success: false, error: 'target must be database | email | payments' }, 400)
    }
    const result = await runEnvTest(scope, target, body.values && typeof body.values === 'object' ? body.values : undefined)
    const user = await getSessionUser(c)
    await logEnvAction({
      actorId: user?.id || 'unknown',
      actorName: user?.fullName || user?.username || 'unknown',
      action: 'test',
      variables: [{ key: target, change: 'test' }],
      success: result.ok,
      detail: result.message.slice(0, 400),
    })
    return c.json({ success: true, data: result })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'test failed' }, 500)
  }
})

// ─── Controlled restart ──────────────────────────────────────────────────────

app.post('/restart', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}))
    const service = body.service === 'web' ? 'web' : 'api'
    const confirmation = await confirmActorPassword(c, String(body.password || ''))
    if ('error' in confirmation) return c.json({ success: false, error: confirmation.error }, 403)
    if (service === 'web' || !restartAllowed()) {
      const instructions = restartInstructions(service)
      await logEnvAction({
        ...confirmation,
        action: 'restart',
        variables: [{ key: service, change: 'restart-requested' }],
        success: false,
        detail: `supervisor restart required — ${instructions}`,
      })
      return c.json({ success: false, error: instructions }, 400)
    }
    await logEnvAction({
      ...confirmation,
      action: 'restart',
      variables: [{ key: service, change: 'restart' }],
      success: true,
      detail: 'API process exit scheduled (supervisor restarts with the new environment)',
    })
    // Graceful exit AFTER the response flushes — the supervisor brings us back.
    setTimeout(() => process.exit(0), 400)
    return c.json({ success: true, data: { restarting: 'api', instructions: restartInstructions('api') } })
  } catch (error: unknown) {
    return c.json({ success: false, error: (error as Error)?.message || 'restart failed' }, 500)
  }
})

export default app
