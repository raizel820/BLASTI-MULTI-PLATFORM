-- E12 fix (0.7.10) — race-free ServiceDurationStats rows.
--
-- The old recorder (findFirst → update-or-create) let two concurrent
-- completions of the same (agency, service, staff) key double-create rows,
-- after which loadServiceStats returned whichever row findFirst found first
-- and the ETA engine silently used half the data.
--
-- Step 1: dedupe existing rows, keeping the OLDEST row per key (the
--         ~~~null~~ sentinel folds the NULL staffId tier into one group).
-- Step 2: replace the Prisma-generated standard unique index (NULLs distinct
--         — two NULL-staffId service rows would NOT conflict) with a
--         NULLS NOT DISTINCT index so the recorder's compound-key upsert is
--         atomic for every tier. Requires PostgreSQL 15+ (embedded PG 18).

DELETE FROM "ServiceDurationStats"
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id", ROW_NUMBER() OVER (
      PARTITION BY "agencyId", "serviceId", COALESCE("staffId", '~~null~~')
      ORDER BY "createdAt" ASC, "id" ASC
    ) AS rn
    FROM "ServiceDurationStats"
  ) ranked
  WHERE ranked.rn > 1
);

DROP INDEX IF EXISTS "ServiceDurationStats_agencyId_serviceId_staffId_key";

CREATE UNIQUE INDEX "ServiceDurationStats_agencyId_serviceId_staffId_key"
  ON "ServiceDurationStats" ("agencyId", "serviceId", "staffId")
  NULLS NOT DISTINCT;
