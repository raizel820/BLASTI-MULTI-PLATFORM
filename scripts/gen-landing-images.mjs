/**
 * 0.6.153 — generates the Algeria-scenario illustration set for the five
 * category landing pages (doctors, clinics, lawyers, barbers, banks).
 *
 * Each category gets THREE scenario chapters; every chapter has ONE "issue"
 * image (the everyday Algerian problem) and ONE "solution" image (BLASTI
 * solving it). 5 categories × 3 chapters × 2 = 30 images, batched 4 at a
 * time, retried twice. Output: apps/web/public/landing/scenarios/<name>.png
 *
 * Run: bun scripts/gen-landing-images.mjs
 */
import ZAI from 'z-ai-web-dev-sdk';
import fs from 'fs';
import path from 'path';

const OUT_DIR = path.resolve(process.cwd(), 'apps/web/public/landing/scenarios');
const SIZE = '1152x864';

// Shared brand style — flat editorial vector, BLASTI emerald/teal palette,
// Algerian context, NEVER any text (AI-rendered letters come out mangled).
const STYLE =
  'Flat vector illustration, modern editorial infographic style, soft rounded shapes, ' +
  'clean minimal composition, emerald green and teal color palette with warm cream and sand background, ' +
  'Algerian daily life setting, Mediterranean architecture details, warm natural lighting, ' +
  'high quality, detailed, no text, no letters, no numbers, no words, no watermark, no signage';

const SCENES = [
  // ── Doctors ──
  ['doctors-1-issue', 'A very long queue of tired patients lined up outside a small medical clinic at dawn in Algiers, white Mediterranean buildings, morning haze, people sitting on the stairs and standing in a line stretching down the street, some holding medicine folders'],
  ['doctors-1-fix', 'A man in pajamas comfortably taking a medical queue ticket on his smartphone from his bed at home at sunrise, cozy bedroom, phone screen glowing with an abstract green ticket icon and check mark, relaxed smile'],
  ['doctors-2-issue', 'A crowded clinic waiting room, rows of plastic chairs fully occupied, standing patients fanning themselves with paper sheets, confused people asking each questions, cluttered reception desk in the corner'],
  ['doctors-2-fix', 'A patient relaxing on his home sofa with a glass of tea, smartphone on his lap showing a live queue progress screen with abstract progress bars and position bubbles, calm peaceful atmosphere'],
  ['doctors-3-issue', 'A worried patient rushing back to a clinic reception desk afraid he missed his turn, receptionist pointing at a wall covered with paper tickets, confusion, crowded doorway behind him'],
  ['doctors-3-fix', 'A man walking calmly into a modern bright clinic while his smartphone vibrates with a large abstract notification bell and badge floating above the screen, organized reception, green accent glow'],

  // ── Clinics / labs ──
  ['clinics-1-issue', 'A confused visitor standing at a medical center reception with three corridors diverging ahead, abstract directional arrows above each corridor, chaotic crowd of visitors asking directions, scribbled paper notes'],
  ['clinics-1-fix', 'A visitor walking confidently down a clean modern medical center corridor guided by his smartphone showing an abstract department badge with a green arrow pointing forward'],
  ['clinics-2-issue', 'Paper tickets flying and scattered across a clinic waiting hall, people searching their pockets and picking tickets off the floor, frustrated crowd, windy mess of small papers'],
  ['clinics-2-fix', 'A relaxed visitor sitting in a tidy waiting room holding a coffee, his smartphone showing a clean digital ticket with a green badge, serene organized atmosphere'],
  ['clinics-3-issue', 'An exhausted receptionist at a medical center front desk juggling many phone calls at once, stacks of paper files around, a crowd of people leaning in to ask questions'],
  ['clinics-3-fix', 'A visitor at home checking live department status on his smartphone showing abstract open and busy indicator dots in green and amber, keys and jacket ready on the table before leaving'],

  // ── Lawyers / notaries ──
  ['lawyers-1-issue', 'A long queue of people holding folders and stacked paper documents outside a notary office in an Algerian city, large stone government-style building, tired crowd in business clothes under the sun'],
  ['lawyers-1-fix', 'A client taking a virtual queue ticket on his smartphone inside a tidy law office with bookshelves and legal volumes, desk with documents, phone screen showing an abstract green ticket'],
  ['lawyers-2-issue', 'A frustrated man standing in a hot afternoon street holding a stack of documents, an office door half closing in front of him, wasted trip, discouraged expression, dusty wind'],
  ['lawyers-2-fix', 'A man relieved at his home desk receiving a smartphone notification with an abstract document badge and green check mark, organized papers, bright calm room'],
  ['lawyers-3-issue', 'A chaotic office desk covered with sticky notes, torn calendar pages, stacked case files and tangled phone cords, an overwhelmed secretary rubbing her forehead'],
  ['lawyers-3-fix', 'A clean modern law office desk with a tablet showing an abstract digital reservation calendar with green highlighted slots, neatly organized files, calm professional atmosphere'],

  // ── Barbers ──
  ['barbers-1-issue', 'A huge Friday evening crowd waiting outside a traditional barbershop in an Algerian medina street, a long line of men along a stone alley, warm lantern light, crowded sidewalk'],
  ['barbers-1-fix', 'A man booking a haircut time slot on his smartphone app while sitting at home with mint tea, phone screen showing an abstract calendar slot with scissors icon in green'],
  ['barbers-2-issue', 'Bored customers waiting for hours on a bench inside a small crowded barbershop, a tired child leaning on his father, old newspapers, cluttered mirrors with shelves'],
  ['barbers-2-fix', 'A man walking directly to the barber chair exactly when called, smartphone in hand with an abstract ticket badge floating above, a friendly barber welcoming him, clean modern shop'],
  ['barbers-3-issue', 'An overwhelmed barber shouting toward a crowd while flipping through a messy paper notebook, chaotic small shop, people standing everywhere bumping into each other'],
  ['barbers-3-fix', 'A calm barber tapping a tablet with a one-tap call screen showing abstract queue cards, organized modern barbershop with green accent lighting'],

  // ── Banks / post offices ──
  ['banks-1-issue', 'A dawn queue outside a post office bank branch in Algeria, a crowd waiting for the metal shutters to open, warm terracotta facade, people in coats in the morning fog'],
  ['banks-1-fix', 'A person taking a bank queue ticket on his smartphone at a home breakfast table, phone showing an abstract ticket number badge with a green check, coffee and bread on the table'],
  ['banks-2-issue', 'A panicked man searching his pockets for a tiny lost paper ticket in a crowded bank hall, people standing in long lines, tall marble columns behind him'],
  ['banks-2-fix', 'A man receiving a smartphone vibration alert with an abstract counter badge, walking confidently toward a bank counter, clean organized hall'],
  ['banks-3-issue', 'A crowded bank hall with confused customers pointing toward different counters, long lines snaking everywhere, abstract hanging signs above counters'],
  ['banks-3-fix', 'A modern bank hall with a large digital display board and a customer checking his smartphone showing his counter badge, short organized lines, green accents'],
];

function outPath(name) {
  return path.join(OUT_DIR, `${name}.png`);
}

async function generateOne(zai, name, subject) {
  const prompt = `${subject}. ${STYLE}`;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await zai.images.generations.create({ prompt, size: SIZE });
      const b64 = res?.data?.[0]?.base64;
      if (!b64) throw new Error('empty response');
      fs.writeFileSync(outPath(name), Buffer.from(b64, 'base64'));
      return { name, ok: true };
    } catch (err) {
      console.error(`[gen] ${name} attempt ${attempt} failed: ${err?.message || err}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  return { name, ok: false };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const zai = await ZAI.create();
  const missing = SCENES.filter(([name]) => {
    const p = outPath(name);
    return !fs.existsSync(p) || fs.statSync(p).size < 20000;
  });
  console.log(`[gen] total scenes: ${SCENES.length}, to generate: ${missing.length}`);
  const results = [];
  const BATCH = 4;
  for (let i = 0; i < missing.length; i += BATCH) {
    const batch = missing.slice(i, i + BATCH);
    const done = await Promise.all(batch.map(([name, subject]) => generateOne(zai, name, subject)));
    results.push(...done);
    console.log(`[gen] ${Math.min(i + BATCH, missing.length)}/${missing.length} done`);
  }
  const failed = results.filter((r) => !r.ok);
  console.log(`[gen] COMPLETE ok=${results.length - failed.length} failed=${failed.length}${failed.length ? ' — ' + failed.map((f) => f.name).join(', ') : ''}`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((e) => {
  console.error('[gen] fatal:', e?.message || e);
  process.exit(1);
});
