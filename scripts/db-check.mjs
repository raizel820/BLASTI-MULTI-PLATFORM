/** db-check.mjs — quick BLASTI DB sanity check (tables + seed row counts). */
const SQL = globalThis.Bun?.SQL;
if (!SQL) throw new Error("run with bun");
const s = new SQL("postgres://blasti:blasti@127.0.0.1:5432/blasti");
const tables = await s`
  SELECT table_name FROM information_schema.tables
  WHERE table_schema = current_schema()
    AND table_name NOT LIKE '_prisma%'
  ORDER BY table_name`;
console.log("tables:", tables.map((r) => r.table_name).join(", "));
for (const t of ["User", "Organization", "Branch", "Counter", "Ticket", "SubscriptionPlan", "Plan"]) {
  try {
    const r = await s.unsafe(`SELECT count(*) AS n FROM "${t}"`);
    console.log(`${t}: ${r[0].n}`);
  } catch { /* table absent */ }
}
await s.end();
