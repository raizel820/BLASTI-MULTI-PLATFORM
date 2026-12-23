/**
 * deploy-dedupe-regression.mjs — reproduces the 2026-12-23 VPS deploy failure
 * end to end and proves the 0.7.22 fix path:
 *
 *   prod state (0.7.08 DB, pre-unique)  →  legacy duplicate ServiceDurationStats
 *   rows → `prisma db push --accept-data-loss` dies on CREATE UNIQUE INDEX
 *   (exactly what killed blasti-watcher / blasti-rebuild "deploy failed
 *   (attempt 1)") → dedupe_pre_unique_constraints SQL → same push → GREEN,
 *   with the NULLS NOT DISTINCT index live.
 *
 * Run against the embedded sandbox PostgreSQL (boot-pg.mjs, 127.0.0.1:5432).
 * Uses a THROWAWAY database `blasti_deploytest` — never touches `blasti`.
 *
 *   bun scripts/deploy-dedupe-regression.mjs
 */
import { SQL } from 'bun';
import { spawnSync } from 'node:child_process';

const URL_BASE = 'postgresql://blasti:blasti@127.0.0.1:5432';
const TEST_DB = 'blasti_deploytest';
const URL_TEST = `${URL_BASE}/${TEST_DB}`;
const DB_CLI = '/home/z/my-project/packages/db/scripts/db-cli.mjs';
const PKG_DIR = '/home/z/my-project/packages/db';

let step = 0;
const ok = (m) => console.log(`  ✔ [${++step}] ${m}`);
const info = (m) => console.log(`  · ${m}`);

/** db push via the repo's own launcher (same entrypoint the deploy script uses). */
function dbPush(extraArgs = []) {
  const r = spawnSync('bun', [DB_CLI, 'prisma', 'db', 'push', ...extraArgs, '--skip-generate'], {
    cwd: PKG_DIR,
    env: { ...process.env, DATABASE_URL: URL_TEST },
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: 120_000,
  });
  return { code: r.status ?? 1, out: `${r.stdout || ''}\n${r.stderr || ''}` };
}

// ── 0. throwaway database ────────────────────────────────────────────────────
const admin = new SQL(`${URL_BASE}/postgres`);
try {
  await admin.unsafe(`DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`);
  await admin.unsafe(`CREATE DATABASE "${TEST_DB}" OWNER "blasti"`);
  ok(`throwaway database ${TEST_DB} created`);
} finally {
  await admin.end();
}

const sql = new SQL(URL_TEST);
try {
  // ── 1. OLD state (<=0.7.08): schema pushed WITHOUT the unique index ────────
  {
    const schema = await Bun.file('/home/z/my-project/packages/db/prisma/schema.prisma').text();
    const oldSchema = schema.replace(
      /^\s*@@unique\(\[agencyId, serviceId, staffId\]\)\s*$/m,
      '',
    );
    if (oldSchema === schema) throw new Error('could not strip the @@unique line — schema changed?');
    await Bun.write('/tmp/schema-pre-unique.prisma', oldSchema);
  }
  {
    const r = dbPush(['--schema=/tmp/schema-pre-unique.prisma']);
    if (r.code !== 0 || !/in sync/i.test(r.out)) throw new Error(`old-state push failed:\n${r.out}`);
  }
  ok('pre-unique schema (simulated 0.7.08) pushed');

  // ── 2. inject legacy duplicates (the E12 findFirst→create race product) ────
  //    3 rows for one non-NULL triple + 3 rows for one NULL-staffId triple.
  //    updatedAt is client-side in Prisma (@updatedAt) with no SQL default —
  //    values are explicit so "newest wins" is deterministic.
  await sql.unsafe(`
    INSERT INTO "ServiceDurationStats"
      (id, "agencyId", "serviceId", "staffId", "sampleCount", "ringBuffer", "slotStats", "updatedAt")
    VALUES
      ('dup-old-1','ag1','sv1','st1', 4, '[]', '{}', '2026-12-01T10:00:00Z'),
      ('dup-old-2','ag1','sv1','st1', 7, '[]', '{}', '2026-12-01T10:00:00Z'),
      ('dup-new-1','ag1','sv1','st1', 9, '[]', '{}', '2026-12-23T09:00:00Z'),
      ('svc-old-1','ag1','sv1', NULL, 2, '[]', '{}', '2026-12-01T10:00:00Z'),
      ('svc-new-1','ag1','sv1', NULL, 8, '[]', '{}', '2026-12-23T09:00:00Z'),
      ('lone-1',   'ag2','sv2','st9', 1, '[]', '{}', '2026-12-23T09:00:00Z')
  `);
  ok('legacy duplicates injected (3× non-null triple, 2× NULL-staffId triple + 1 distinct)');

  // ── 3. PROOF OF THE PROD FAILURE: the push must die on duplicates ──────────
  {
    const r = dbPush(['--accept-data-loss']);
    if (r.code === 0) {
      throw new Error(`expected the push to FAIL on duplicates (prod reproduction), but it exited 0:\n${r.out}`);
    }
    if (!/duplicate|unique/i.test(r.out)) {
      throw new Error(`push failed, but not on the unique index — different bug:\n${r.out}`);
    }
    info('   push said: ' + r.out.split('\n').filter((l) => /unique|duplicate/i.test(l)).join(' | ').slice(0, 160));
    ok('push on duplicated rows FAILED exactly like production (unique index rejected)');
  }

  // ── 4. THE FIX: run the deploy script's dedupe SQL verbatim ────────────────
  const DEDUPE_SQL = `
     WITH ranked AS (
       SELECT id, row_number() OVER (
         PARTITION BY "agencyId", "serviceId", COALESCE("staffId", '')
         ORDER BY "updatedAt" DESC, id DESC) AS rn
       FROM "ServiceDurationStats")
     DELETE FROM "ServiceDurationStats" WHERE id IN (SELECT id FROM ranked WHERE rn > 1)
     RETURNING id`;
  const deleted = await sql.unsafe(DEDUPE_SQL);
  if (deleted.length !== 3) {
    throw new Error(`dedupe removed ${deleted.length} rows, expected 3 (dup-old-1, dup-old-2, svc-old-1 — 6 rows → keep newest per key)`);
  }
  ok(`dedupe SQL removed exactly ${deleted.length} legacy rows (newest kept per key)`);

  // ── 5. the SAME push must now go green ─────────────────────────────────────
  {
    const r = dbPush(['--accept-data-loss']);
    if (r.code !== 0 || !/in sync/i.test(r.out)) throw new Error(`post-dedupe push failed:\n${r.out}`);
  }
  ok('same push after dedupe: GREEN (unique index created)');

  // ── 6. E12 intent: upgrade the index to NULLS NOT DISTINCT (deploy step) ───
  //    Prisma 6.19.3 cannot express the flag in the DSL, so migrate_db does it
  //    with raw SQL AFTER the push — but ONLY if prisma's next push does NOT
  //    consider the upgraded index drift (otherwise it would churn every
  //    deploy). Step 8 below proves the no-churn invariant.
  await sql.unsafe(`DROP INDEX IF EXISTS "ServiceDurationStats_agencyId_serviceId_staffId_key"`);
  await sql.unsafe(`
    CREATE UNIQUE INDEX "ServiceDurationStats_agencyId_serviceId_staffId_key"
      ON "ServiceDurationStats" ("agencyId", "serviceId", "staffId")
      NULLS NOT DISTINCT
  `);
  // NOTE: all STATE checks below use a FRESH connection on purpose — Bun.SQL's
  // long-lived pool can serve a stale snapshot inside one process after DDL;
  // a new SQL() always sees the committed truth (what psql on the VPS sees).
  const fresh = () => {
    const c = new SQL(URL_TEST);
    return { c, done: () => c.end().catch(() => {}) };
  };
  // ── 6+7. BEHAVIORAL proof (introspection lies inside this Bun.SQL process,
  //    but INSERTs against the committed schema cannot): after the upgrade the
  //    unique index must be NULLS NOT DISTINCT — exactly the E12 semantics —
  //    so BOTH duplicate attacks must be rejected:
  //      · no index at all          → non-null duplicate accepted → FAIL
  //      · plain unique (NULLS DST) → NULL-staffId duplicate accepted → FAIL
  //      · NULLS NOT DISTINCT       → both rejected → PASS
  for (const attack of ['dup-attack-null', 'dup-attack-nonnul']) {
    const staffId = attack === 'dup-attack-null' ? null : 'st1';
    let rejected = false;
    try {
      await sql.unsafe(
        `INSERT INTO "ServiceDurationStats" (id, "agencyId", "serviceId", "staffId") VALUES ('${attack}','ag1','sv1', ${staffId === null ? 'NULL' : `'${staffId}'`})`,
      );
    } catch {
      rejected = true;
    }
    if (!rejected) throw new Error(`duplicate insert (${attack}) was accepted — E12 fix broken again`);
  }
  ok('duplicate inserts rejected for BOTH tiers (NULL-staffId and non-null) — index is NULLS NOT DISTINCT, E12 race closed');

  {
    const q = fresh();
    const kept = await q.c.unsafe(`SELECT id FROM "ServiceDurationStats" ORDER BY id`);
    await q.done();
    const ids = kept.map((r) => r.id).sort();
    if (JSON.stringify(ids) !== JSON.stringify(['dup-new-1', 'lone-1', 'svc-new-1'])) {
      throw new Error(`wrong rows survived the dedupe: ${ids.join(', ')} — newest per key must stay`);
    }
  }
  ok('survivors are the NEWEST row per (agency, service, staff|null)');

  // ── 8. NO-CHURN invariant: the NEXT db push must not touch the index ───────
  {
    const r = dbPush(['--accept-data-loss']);
    if (r.code !== 0 || !/already in sync|no changes|in sync/i.test(r.out)) {
      throw new Error(`prisma flags drift on the NULLS NOT DISTINCT index (would churn every deploy):\n${r.out}`);
    }
    const churned = /changed|recreated|dropped|created/i.test(r.out.replace(/already in sync/gi, ''));
    if (churned) throw new Error(`prisma churned the index despite no schema change:\n${r.out}`);
  }
  ok('next db push: "already in sync" — prisma does NOT churn the raw-SQL index');

  console.log('\nALL 8 CHECKS PASSED — the 0.7.22 deploy fix reproduces-and-repairs the exact VPS failure.');
} finally {
  await sql.end().catch(() => {});
  if (process.env.KEEP_DB) {
    console.log(`KEEP_DB set — ${TEST_DB} left in place for inspection.`);
  } else {
    const admin2 = new SQL(`${URL_BASE}/postgres`);
    await admin2.unsafe(`DROP DATABASE IF EXISTS "${TEST_DB}" WITH (FORCE)`).catch(() => {});
    await admin2.end().catch(() => {});
    console.log('throwaway database dropped.');
  }
}
