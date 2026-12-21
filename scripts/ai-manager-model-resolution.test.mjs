/**
 * 0.7.15 — FUNCTIONAL TEST of the AI manager model-resolution logic
 * (the exact bugs the admin reported: model stuck on the retired
 * gemini-2.5-flash, test target not changeable).
 *
 * Runs the REAL lib code (getAiServiceRuntime → linkOf) against the real
 * database with crafted AiApiKey/AiService rows, asserting the resolved
 * model for each scenario. Rows are cleaned up afterwards.
 *
 *   node scripts/ai-manager-model-resolution.test.mjs
 */
process.env.DATABASE_URL ||= 'postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public';
process.env.NEXTAUTH_SECRET ||= 'blast1-dev-s3cr3t-k3y-f0r-d3v3l0pm3nt-0nly';

import { db } from '@blasti/db';
import { getAiServiceRuntime, ensureAiServicesSeeded } from '../apps/api/src/lib/ai-manager.ts';

const TAG = 'ztest07015';
let pass = 0;
let fail = 0;

function check(name, actual, expected) {
  const ok = actual === expected;
  ok ? pass++ : fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} — ${name}: got "${actual}"${ok ? '' : ` — expected "${expected}"`}`);
}

async function keyRow(label, provider, model, discovered) {
  return db.aiApiKey.create({
    data: {
      label: `${TAG} ${label}`,
      provider,
      apiKeyEncrypted: 'test-material-' + label,
      model,
      discoveredModels: discovered ? JSON.stringify(discovered.map((id) => ({ id, specialty: 'llm' }))) : null,
      isActive: true,
    },
  });
}

async function main() {
  await ensureAiServicesSeeded();

  // The OLD live list a Gemini key would have discovered months ago, plus the
  // CURRENT one (what Google returns after the 2.5/2.0/1.5 retirements).
  const OLD_GEMINI = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash', 'gemini-2.0-flash-lite'];
  const NEW_GEMINI = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.8-flash', 'gemini-3.5-flash-lite'];

  // ── Scenario A: KEY row carries the retired gemini-2.5-flash selection, and
  //    its (refreshed) live list no longer contains it. The service row is in
  //    "auto" (no explicit model). Expected: runtime re-picks from the live
  //    list (statics-first → gemini-4-hydrogen) instead of the dead id.
  {
    const k = await keyRow('A-key', 'GEMINI', 'gemini-2.5-flash', NEW_GEMINI);
    await db.aiService.upsert({ where: { serviceKey: 'translation-agent' }, create: { serviceKey: 'translation-agent', defaultKeyId: k.id, defaultModel: null }, update: { defaultKeyId: k.id, defaultModel: null, enabled: true } });
    const rt = await getAiServiceRuntime('translation-agent');
    check('A: stale KEY model skipped → live list pick', rt.default.model, 'gemini-4-hydrogen');
    await db.aiApiKey.delete({ where: { id: k.id } });
  }

  // ── Scenario B: SERVICE row pinned to the retired id (explicit binding from
  //    months ago), key list refreshed without it. Expected: the dead service
  //    model is skipped in favour of the key's own selection.
  {
    const k = await keyRow('B-key', 'GEMINI', 'gemini-3.8-flash', NEW_GEMINI);
    await db.aiService.upsert({ where: { serviceKey: 'translation-agent' }, create: { serviceKey: 'translation-agent', defaultKeyId: k.id, defaultModel: 'gemini-2.5-flash' }, update: { defaultKeyId: k.id, defaultModel: 'gemini-2.5-flash', enabled: true } });
    const rt = await getAiServiceRuntime('translation-agent');
    check('B: stale SERVICE model skipped → key model', rt.default.model, 'gemini-3.8-flash');
    await db.aiApiKey.delete({ where: { id: k.id } });
  }

  // ── Scenario C: VALID explicit service model, present in the live list —
  //    must stay honored (no behaviour regression for correct bindings).
  {
    const k = await keyRow('C-key', 'GEMINI', 'gemini-4-neon', NEW_GEMINI);
    await db.aiService.upsert({ where: { serviceKey: 'translation-agent' }, create: { serviceKey: 'translation-agent', defaultKeyId: k.id, defaultModel: 'gemini-3.8-flash' }, update: { defaultKeyId: k.id, defaultModel: 'gemini-3.8-flash', enabled: true } });
    const rt = await getAiServiceRuntime('translation-agent');
    check('C: valid service model honored', rt.default.model, 'gemini-3.8-flash');
    await db.aiApiKey.delete({ where: { id: k.id } });
  }

  // ── Scenario D: FOREIGN id (glm-… on a GEMINI key) — 0.6.154 guard intact.
  {
    const k = await keyRow('D-key', 'GEMINI', null, NEW_GEMINI);
    await db.aiService.upsert({ where: { serviceKey: 'translation-agent' }, create: { serviceKey: 'translation-agent', defaultKeyId: k.id, defaultModel: 'glm-4.7-flash' }, update: { defaultKeyId: k.id, defaultModel: 'glm-4.7-flash', enabled: true } });
    const rt = await getAiServiceRuntime('translation-agent');
    check('D: foreign service model skipped → probe pick', rt.default.model, 'gemini-4-hydrogen');
    await db.aiApiKey.delete({ where: { id: k.id } });
  }

  // ── Scenario E: NO discovered list (custom gateway, never probed) — stored
  //    ids stay trusted (old behaviour preserved for private endpoints).
  {
    const k = await keyRow('E-key', 'GEMINI', 'my-private-gateway-model', null);
    await db.aiService.upsert({ where: { serviceKey: 'translation-agent' }, create: { serviceKey: 'translation-agent', defaultKeyId: k.id, defaultModel: null }, update: { defaultKeyId: k.id, defaultModel: null, enabled: true } });
    const rt = await getAiServiceRuntime('translation-agent');
    check('E: custom-gateway model trusted without list', rt.default.model, 'my-private-gateway-model');
    await db.aiApiKey.delete({ where: { id: k.id } });
  }

  // ── Scenario F: everything empty → provider static default. The static list
  //    is now the refreshed one, so the default is a CURRENT id (the old list
  //    defaulted to the retired gemini-2.5-flash — the reported bug).
  {
    const k = await keyRow('F-key', 'GEMINI', null, null);
    await db.aiService.upsert({ where: { serviceKey: 'translation-agent' }, create: { serviceKey: 'translation-agent', defaultKeyId: k.id, defaultModel: null }, update: { defaultKeyId: k.id, defaultModel: null, enabled: true } });
    const rt = await getAiServiceRuntime('translation-agent');
    check('F: bare default lands on a CURRENT static id', rt.default.model, 'gemini-4-hydrogen');
    await db.aiApiKey.delete({ where: { id: k.id } });
  }

  // ── Cleanup: unbind services + delete tagged rows.
  await db.aiService.updateMany({ where: { defaultKeyId: null }, data: {} });
  const leftovers = await db.aiApiKey.findMany({ where: { label: { startsWith: TAG } } });
  for (const row of leftovers) await db.aiApiKey.delete({ where: { id: row.id } });
  await db.aiService.updateMany({ data: { defaultKeyId: null, defaultModel: null } });

  console.log(`\n${pass} passed, ${fail} failed`);
  await db.$disconnect();
  process.exit(fail === 0 ? 0 : 1);
}

main().catch(async (e) => {
  console.error('TEST CRASH:', e);
  await db.$disconnect().catch(() => {});
  process.exit(2);
});
