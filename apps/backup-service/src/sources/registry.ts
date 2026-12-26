/**
 * Source registry: one configurable source per data class (spec 1.4, 9.1).
 * Defaults are seeded on first boot from the BLASTI layout and stay fully
 * editable (paths, schedules, retention) via the API/CLI - adding a future
 * source (or the 5 not-yet-implemented DB engines) never touches the engine.
 */
import fs from 'node:fs'
import path from 'node:path'
import { FilesSource, type FilesSourceOptions } from './files'
import { LogsSource, DEFAULT_LOG_TYPES, type LogsSourceOptions } from './logs'
import { AppsSource, type AppsSourceOptions } from './apps'
import { ConfigsSource, type ConfigsSourceOptions } from './apps'
import type { MetaStore } from '../meta/store'
import type { SourceCollector, SourceConfig } from '../core/types'

export interface SourceRegistryOptions {
  repoRoot: string
  storageRoot: string
  apiLogDir?: string | null
  extraSourceRoots?: string[]
}

export function detectRepoRoot(): string {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(dir, 'apps')) && fs.existsSync(path.join(dir, 'packages'))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return process.cwd()
}

export const STORAGE_ROOT = process.env.BLASTI_STORAGE_DIR
  ? path.resolve(process.env.BLASTI_STORAGE_DIR)
  : path.join(detectRepoRoot(), 'uploads')

export class SourceRegistry {
  private sources = new Map<string, SourceCollector>()
  readonly storageRootPath: string

  constructor(
    private store: MetaStore,
    private opts: SourceRegistryOptions,
  ) {
    this.storageRootPath = opts.storageRoot
    this.seedDefaults()
    this.buildCollectors()
  }

  storageRoot(): string {
    return this.storageRootPath
  }

  private seedDefaults(): void {
    const existing = new Set(this.store.allSources().map((s) => s.name))
    const defaults: SourceConfig[] = [
      {
        name: 'db:primary',
        kind: 'database',
        enabled: true,
        schedule: { hourlyMinute: 5 },
        options: { adapter: 'postgresql' },
      },
      {
        name: 'media',
        kind: 'files',
        enabled: true,
        schedule: { dailyAt: '02:10' },
        options: { roots: [this.opts.storageRoot, ...(this.opts.extraSourceRoots ?? [])] } satisfies Partial<FilesSourceOptions>,
      },
      {
        name: 'logs',
        kind: 'logs',
        enabled: true,
        schedule: { dailyAt: '03:10' },
        options: { types: this.defaultLogTypes() } satisfies Partial<LogsSourceOptions>,
      },
      {
        name: 'apps',
        kind: 'apps',
        enabled: true,
        schedule: { weeklyOn: 'Mon 04:00' },
        options: {
          repoRoot: this.opts.repoRoot,
          appVersionsDir: path.join(this.opts.storageRoot, 'app-versions'),
          releasesDir: fs.existsSync(path.join(this.opts.repoRoot, 'apps/web/.next')) ? path.join(this.opts.repoRoot, 'apps/web/.next') : null,
          migrationsDir: path.join(this.opts.repoRoot, 'packages/db/prisma/migrations'),
          includeSource: true,
          includeGit: true,
        } satisfies Partial<AppsSourceOptions>,
      },
      {
        name: 'configs',
        kind: 'configs',
        enabled: true,
        schedule: { dailyAt: '02:40' },
        options: {
          paths: [
            // logical paths land EXACTLY like this under the restore target
            // (repoRoot for a fresh VPS rebuild, spec 6.11)
            { abs: path.join(this.opts.repoRoot, 'ops/docker-compose.dev.yml'), logical: 'ops/docker-compose.dev.yml' },
            { abs: path.join(this.opts.repoRoot, 'ops/postgres.compose.yml'), logical: 'ops/postgres.compose.yml' },
            { abs: path.join(this.opts.repoRoot, 'ops/Caddyfile'), logical: 'ops/Caddyfile' },
            { abs: path.join(this.opts.repoRoot, '.env.example'), logical: '.env.example' },
            { abs: '/etc/systemd/system/blasti-vault.service', logical: 'systemd/blasti-vault.service' },
            { abs: '/etc/caddy/Caddyfile', logical: 'caddy/Caddyfile' },
            { abs: '/etc/postgresql', logical: 'postgresql' },
          ],
          includeCrontab: true,
        } satisfies Partial<ConfigsSourceOptions>,
      },
    ]
    for (const d of defaults) {
      if (!existing.has(d.name)) this.store.upsertSource(d)
    }
  }

  private defaultLogTypes(): Record<string, { paths: string[]; patterns?: string[]; journalctl?: { since?: string } }> {
    const types: Record<string, { paths: string[]; patterns?: string[]; journalctl?: { since?: string } }> = JSON.parse(JSON.stringify(DEFAULT_LOG_TYPES))
    // wire the BLASTI api log dir when present
    if (this.opts.apiLogDir) {
      types.api = { paths: [this.opts.apiLogDir], patterns: ['*.log'] }
      types.web = { paths: [this.opts.apiLogDir], patterns: ['web-*.log'] }
    }
    return types
  }

  private buildCollectors(): void {
    for (const src of this.store.allSources()) {
      switch (src.kind) {
        case 'files':
          this.sources.set(src.name, new FilesSource(src.options as unknown as FilesSourceOptions))
          break
        case 'logs':
          this.sources.set(src.name, new LogsSource(src.name, src.options as unknown as LogsSourceOptions))
          break
        case 'apps':
          this.sources.set(src.name, new AppsSource(src.options as unknown as AppsSourceOptions))
          break
        case 'configs':
          this.sources.set(src.name, new ConfigsSource(src.options as unknown as ConfigsSourceOptions))
          break
        case 'database':
          // database collection goes through the adapter registry, not a collector
          break
      }
    }
  }

  collector(name: string): SourceCollector | null {
    return this.sources.get(name) ?? null
  }

  all(): SourceConfig[] {
    return this.store.allSources()
  }

  reload(): void {
    this.sources.clear()
    this.buildCollectors()
  }
}
