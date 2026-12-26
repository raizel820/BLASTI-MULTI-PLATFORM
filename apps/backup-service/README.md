# BLASTI Vault

نظام النسخ الاحتياطي والاسترجاع من الكوارث المستقل لـ BLASTI (VPS فقط). يعمل
بمعزل تام عن واجهة BLASTI API وقاعدة بياناتها — يستمر بالعمل والاسترجاع حتى لو
توقفت BLASTI بالكامل (المواصفة §1، §12).

**النطاق (قرار معتمد):** ينسخ فقط ما هو على السيرفر — قواعد البيانات (PostgreSQL
+ SQLite محلياً)، الوسائط المرفوعة، السجلات، إصدارات التطبيق، والإعدادات.
أجهزة العملاء (Desktop/Mobile) خارج النطاق عمداً.

## Architecture

```
Data Sources          ->  Backup Orchestrator        ->  Storage Providers
 db adapters (PG/SQLite)   scheduling, persistent        local, google drive,
 media (SHA-256 dedup)     job queue, manifests,         s3 (AWS/R2/compat),
 logs (11 types)           AES-256-GCM sealing,          azure blob
 app artifacts             retention + refcount GC       (one snapshot ->
 configs                   restore + DR bootstrap        many providers)
```

Zero runtime dependencies beyond Bun itself - the `apps/backup-service`
directory is self-contained and can be copied to a fresh VPS as-is.

## First boot

```bash
cd apps/backup-service
bun src/index.ts            # prints the ONE-TIME recovery code - store it off the VPS!
# API + panel on http://127.0.0.1:3010/api/panel (bearer: $BLASTI_VAULT_TOKEN)
```

Add a remote provider (credentials are sealed with AES-256-GCM at rest):

```bash
bun src/cli/main.ts provider add --name drive --kind gdrive \
  --config '{"clientId":"...","clientSecret":"...","refreshToken":"...","rootFolder":"BLASTI_BACKUPS"}'
# or S3-compatible (AWS S3, Cloudflare R2, B2, Minio, Wasabi...):
bun src/cli/main.ts provider add --name r2 --kind s3 \
  --config '{"endpoint":"https://<account>.r2.cloudflarestorage.com","region":"auto","bucket":"blasti","accessKeyId":"...","secretAccessKey":"..."}'
```

## Daily operations

```bash
bun src/cli/main.ts status              # health, last success per source
bun src/cli/main.ts backup              # backup all sources now
bun src/cli/main.ts backup db:primary   # one source
bun src/cli/main.ts snapshots | jobs | events | drills
bun src/cli/main.ts restore <snapshotId> --dry-run
bun src/cli/main.ts restore <snapshotId> --components db:primary
bun src/cli/main.ts restore-legacy <old-backup-dir>   # OLD engine backups
bun src/cli/main.ts gc                  # retention sweep + refcount-safe GC
bun src/cli/main.ts verify              # provider integrity check (samples)
```

## Disaster recovery (fresh VPS)

```bash
# keys lost with the VPS: recover from the recovery kit + code
bun src/cli/main.ts bootstrap \
  --providers '[{"name":"drive","kind":"gdrive","config":{...}}]' \
  --kit recovery-kit-k1-xxx.json --code XXXXX-XXXXX-XXXXX-XXXXX-XXXXX
# then restore exactly like on the old host (CLI/API/panel)
```

The bootstrap path needs NO BLASTI code, NO BLASTI database and NO old meta
store - only the provider repository and the recovery code (spec 12.10).

## Schedules & retention (editable via API/panel)

Defaults per the approved spec: DB hourly (3d) + daily (14) + weekly (8w) +
monthly (6m); media versioned with 30-day deletion grace; logs 30d;
security/audit logs 180d; apps keep last 5 + protected releases. Quotas warn
at 85% and refuse uploads at 100%. Every deletion is an audit event.

## Tests

```bash
bun test tests/unit.test.ts        # crypto, refcount, queue, retention, redaction
bun e2e/run-scenarios.ts           # 20 real-world chaos scenarios (real PostgreSQL)
bun e2e/run-month.ts               # compressed production month + measured RPO/RTO
```

## Scope note - retired targets

The old engine's Cloudflare D1 and external-PostgreSQL push targets are NOT
part of the vault provider layer by design: D1 was a SQLite-dialect copy
target (not a storage backend) and an external PostgreSQL is a live-migration
tool, not a DR copy. Both remain available through the legacy engine
(`apps/api` admin-backups) until its retirement; existing legacy backups stay
restorable via `restore-legacy` (spec: backward compatibility).
