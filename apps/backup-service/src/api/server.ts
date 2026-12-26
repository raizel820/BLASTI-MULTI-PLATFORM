/**
 * Standalone vault API (spec 1.7): a tiny zero-dependency HTTP server.
 * Works while BLASTI is completely down - it talks only to the vault.
 * Auth: Bearer token (sha256-checked against settings.apiTokenHash);
 * /health is the only unauthenticated endpoint (monitoring probes).
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { timingSafeEqualStr } from '../core/security'
import type { Vault } from '../vault'

export interface ApiServerOptions {
  port: number
  token: string | null // plaintext token at boot (from env or settings)
}

function sha256(v: string): string {
  return crypto.createHash('sha256').update(v).digest('hex')
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body, null, 2)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data) })
  res.end(data)
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => {
      data += c
      if (data.length > 10 * 1024 * 1024) req.destroy()
    })
    req.on('end', () => resolve(data))
  })
}

export class VaultApiServer {
  private server: http.Server | null = null
  private tokenHash: string | null

  constructor(
    private vault: Vault,
    private opts: ApiServerOptions,
  ) {
    const settings = vault.settings()
    if (opts.token) {
      this.tokenHash = sha256(opts.token)
      if (settings.apiTokenHash !== this.tokenHash) {
        settings.apiTokenHash = this.tokenHash
        vault.store.setSettings(settings)
      }
    } else {
      this.tokenHash = settings.apiTokenHash
    }
  }

  private authorized(req: http.IncomingMessage): boolean {
    if (!this.tokenHash) {
      // auth not configured (first boot): READ-only endpoints stay reachable
      // so the operator can see status and configure a token, but every
      // state-changing endpoint (restore, key rotation, provider writes,
      // queue actions) is refused until BLASTI_VAULT_TOKEN is set
      return !['POST', 'PUT', 'DELETE'].includes(req.method ?? '')
    }
    const header = req.headers.authorization ?? ''
    const m = header.match(/^Bearer\s+(.+)$/i)
    return !!m && timingSafeEqualStr(sha256(m[1]), this.tokenHash)
  }

  listen(): Promise<number> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res)
    })
    return new Promise((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.opts.port, '127.0.0.1', () => resolve(this.opts.port))
    })
  }

  close(): void {
    this.server?.close()
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    try {
      if (path === '/health') {
        return json(res, 200, { ok: true, service: 'blasti-vault', now: this.vault.clock.now().toISOString() })
      }
      if (!this.authorized(req)) {
        return json(res, this.tokenHash ? 401 : 503, this.tokenHash ? { error: 'unauthorized' } : { error: 'vault auth not configured - set BLASTI_VAULT_TOKEN to enable state-changing endpoints' })
      }
      const vault = this.vault
      const body = ['POST', 'PUT', 'DELETE'].includes(req.method ?? '') ? JSON.parse((await readBody(req)) || '{}') as Record<string, unknown> : {}

      if (req.method === 'GET' && path === '/api/status') {
        return json(res, 200, vault.orchestrator.health())
      }
      if (req.method === 'GET' && path === '/api/snapshots') {
        return json(res, 200, {
          snapshots: vault.store.listSnapshots({
            limit: Number(url.searchParams.get('limit') ?? 100),
            status: url.searchParams.get('status') ?? undefined,
          }),
        })
      }
      const snapMatch = path.match(/^\/api\/snapshots\/([^/]+)$/)
      if (req.method === 'GET' && snapMatch) {
        const m = vault.store.snapshotManifest(snapMatch[1])
        return m ? json(res, 200, m) : json(res, 404, { error: 'snapshot not found' })
      }
      const protectMatch = path.match(/^\/api\/snapshots\/([^/]+)\/protect$/)
      if (req.method === 'POST' && protectMatch) {
        vault.store.setProtectedTag(protectMatch[1], (body.tag as string) ?? 'important')
        vault.bus.audit('api', 'snapshot.protect', `snapshot ${protectMatch[1]} tagged ${(body.tag as string) ?? 'important'}`, {})
        return json(res, 200, { ok: true })
      }
      if (req.method === 'POST' && path === '/api/backups') {
        const job = vault.orchestrator.queue.enqueue({
          kind: 'backup',
          payload: { source: (body.source as string) ?? 'all', trigger: 'manual', label: body.label as string | undefined },
          createdFrom: 'manual',
        })
        return json(res, 202, { job })
      }
      if (req.method === 'POST' && path === '/api/restore') {
        const job = vault.orchestrator.queue.enqueue({ kind: 'restore', payload: body, createdFrom: 'manual', priority: 1, maxAttempts: 1 })
        vault.bus.audit('api', 'restore.request', `restore requested for ${String(body.snapshotId)}`, { components: body.components })
        return json(res, 202, { job })
      }
      if (req.method === 'POST' && path === '/api/gc') {
        const job = vault.orchestrator.queue.enqueue({ kind: 'gc', payload: {}, createdFrom: 'manual' })
        return json(res, 202, { job })
      }
      if (req.method === 'POST' && path === '/api/verify') {
        const job = vault.orchestrator.queue.enqueue({ kind: 'verify-provider', payload: { provider: body.provider as string | undefined, sample: body.sample as number | undefined }, createdFrom: 'manual' })
        return json(res, 202, { job })
      }
      if (req.method === 'GET' && path === '/api/jobs') {
        return json(res, 200, {
          jobs: vault.store.listJobs({
            limit: Number(url.searchParams.get('limit') ?? 50),
            state: url.searchParams.get('state') ?? undefined,
            kind: url.searchParams.get('kind') ?? undefined,
          }),
        })
      }
      const jobAction = path.match(/^\/api\/jobs\/([^/]+)\/(cancel|pause|resume)$/)
      if (req.method === 'POST' && jobAction) {
        const [id, action] = [jobAction[1], jobAction[2] as 'cancel' | 'pause' | 'resume']
        if (action === 'cancel') vault.queueCancel(id)
        if (action === 'pause') vault.queuePause(id)
        if (action === 'resume') vault.queueResume(id)
        return json(res, 200, { ok: true })
      }
      if (req.method === 'GET' && path === '/api/providers') {
        return json(res, 200, {
          providers: vault.store.allProviders().map((p) => ({
            name: p.name,
            kind: p.kind,
            enabled: p.enabled,
            lastCheckOk: p.lastCheckOk,
            lastError: p.lastError,
            usageBytes: p.usageBytes,
            quotaBytes: p.quotaMaxBytes,
          })),
        })
      }
      if (req.method === 'PUT' && path === '/api/providers') {
        const name = String(body.name ?? '')
        const kind = String(body.kind ?? '')
        const config = (body.config ?? {}) as Record<string, unknown>
        if (!name || !['local', 'gdrive', 's3', 'azure'].includes(kind)) return json(res, 400, { error: 'name and kind (local|gdrive|s3|azure) required' })
        const sealed = vault.keys.sealJson(config)
        vault.store.upsertProvider({ id: `prov-${name}`, kind, name, configEnc: JSON.stringify(sealed), enabled: body.enabled !== false })
        vault.providers.invalidateCache(name)
        vault.bus.audit('api', 'provider.saved', `provider ${name} (${kind}) credentials sealed and stored`, {})
        return json(res, 200, { ok: true })
      }
      if (req.method === 'DELETE' && path.startsWith('/api/providers/')) {
        const name = decodeURIComponent(path.split('/').pop() ?? '')
        if (body.confirm !== 'DELETE') return json(res, 400, { error: 'deletion requires confirm:"DELETE" in the body (deletion is separated from upload rights, spec 10.8)' })
        if (name === 'local') return json(res, 400, { error: 'the local provider cannot be removed' })
        vault.store.deleteProvider(name)
        vault.providers.invalidateCache(name)
        vault.bus.audit('api', 'provider.removed', `provider ${name} removed`, {})
        return json(res, 200, { ok: true })
      }
      if (req.method === 'GET' && path === '/api/sources') {
        return json(res, 200, { sources: vault.sources.all() })
      }
      if (req.method === 'PUT' && path === '/api/sources') {
        const src = body as never as Parameters<Vault['store']['upsertSource']>[0]
        vault.store.upsertSource(src)
        vault.sources.reload()
        return json(res, 200, { ok: true })
      }
      if (req.method === 'GET' && path === '/api/retention') {
        return json(res, 200, { policies: vault.store.listRetentionPolicies() })
      }
      if (req.method === 'PUT' && path === '/api/retention') {
        vault.store.setRetentionPolicy(body as never)
        return json(res, 200, { ok: true })
      }
      if (req.method === 'GET' && path === '/api/schedules') {
        return json(res, 200, { schedules: vault.store.listSchedules() })
      }
      if (req.method === 'PUT' && path === '/api/schedules') {
        vault.store.upsertSchedule(body as { id: string; source: string; kind: string; value: string; enabled?: boolean })
        return json(res, 200, { ok: true })
      }
      if (req.method === 'GET' && path === '/api/events') {
        return json(res, 200, {
          events: vault.store.listEvents(
            Number(url.searchParams.get('limit') ?? 100),
            url.searchParams.get('level') ?? undefined,
          ),
        })
      }
      if (req.method === 'GET' && path === '/api/drills') {
        return json(res, 200, { drills: vault.store.listDrills(Number(url.searchParams.get('limit') ?? 100)) })
      }
      if (req.method === 'GET' && path === '/api/capabilities') {
        return json(res, 200, { adapters: vault.adapters.capabilityMatrix() })
      }
      if (req.method === 'GET' && path === '/api/keys/recovery-kit') {
        const kit = vault.keys.loadRecoveryKit()
        return kit ? json(res, 200, { kit }) : json(res, 404, { error: 'no recovery kit found' })
      }
      if (req.method === 'POST' && path === '/api/keys/rotate') {
        const res2 = vault.keys.rotate()
        vault.bus.audit('api', 'keys.rotated', `new key ${res2.keyId} created (old keys retained for old blobs)`, {})
        return json(res, 200, { keyId: res2.keyId, recoveryCode: res2.recoveryCode })
      }
      if (req.method === 'GET' && path === '/api/panel') {
        const { panelHtml } = await import('./panel')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(panelHtml())
        return
      }
      return json(res, 404, { error: `no route: ${req.method} ${path}` })
    } catch (err) {
      return json(res, 500, { error: err instanceof Error ? err.message : String(err) })
    }
  }
}

