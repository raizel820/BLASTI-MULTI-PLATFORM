/**
 * poster-catalog-seed.ts — first-boot catalog for the AI Poster Service
 * (0.6.157).
 *
 * Seeds, ONLY when the tables are EMPTY (admin-created content is never
 * touched, re-run safe forever):
 *   • 6 PosterTemplates — one bundled AI art per category (doctors, clinics,
 *     lawyers, barbers, banks + general). The art files ship in the repo
 *     (src/assets/poster-art) and are copied into the `posters` storage
 *     bucket at seed time, so the VPS needs no manual upload.
 *   • Preset prompts per category — the one-tap chips in the agency studio.
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { db } from '@blasti/db'
import { saveUpload, makeFilename } from './storage'
import { ensureCategoryDictionary } from './ensure-category-dictionary'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

/**
 * 0.6.158 — categories are DICTIONARY slugs (AgencyCategory manager), not
 * the 0.6.157 lowercase landing slugs. The seed resolves each legacy slug
 * against the live dictionary (self-healed first) and falls back to the
 * special 'general' bucket when the category does not exist yet.
 */
const SEED_LEGACY_MAP: Record<string, string> = {
  doctors: 'DOCTOR',
  clinics: 'CLINIC',
  lawyers: 'LAW_FIRM',
  barbers: 'BARBER',
  banks: 'BANK',
}

async function resolveSeedCategory(legacy: string): Promise<string> {
  if (legacy === 'general') return 'general'
  try {
    await ensureCategoryDictionary()
    const rows = await db.agencyCategory.findMany({ where: { isActive: true }, select: { slug: true, name: true } })
    const lower = legacy.toLowerCase()
    const hit = rows.find((r) => r.slug.toLowerCase() === lower || r.name.toLowerCase() === lower)
    if (hit) return hit.slug
    const mapped = SEED_LEGACY_MAP[lower]
    if (mapped && rows.some((r) => r.slug.toLowerCase() === mapped.toLowerCase())) return mapped
  } catch { /* dictionary unavailable — fall through to general */ }
  return 'general'
}

interface SeedTemplate {
  slug: string
  name: string
  nameAr: string
  nameFr: string
  category: string
  artFile: string
  headline: string
  sortOrder: number
}

const SEED_TEMPLATES: SeedTemplate[] = [
  {
    slug: 'doctors-front-door', name: 'Doctors front door', nameAr: 'باب العيادة — الأطباء', nameFr: 'Porte du cabinet — Médecins',
    category: 'doctors', artFile: 'doctors.png',
    headline: JSON.stringify({ ar: 'خذ دورك من البيت', fr: 'Prenez votre tour de chez vous', en: 'Take your ticket from home' }),
    sortOrder: 10,
  },
  {
    slug: 'clinics-front-desk', name: 'Clinics front desk', nameAr: 'استقبال العيادات', nameFr: 'Accueil des cliniques',
    category: 'clinics', artFile: 'clinics.png',
    headline: JSON.stringify({ ar: 'كل مصلحة لها طابورها', fr: 'Chaque service a sa file', en: 'Every desk has its queue' }),
    sortOrder: 20,
  },
  {
    slug: 'lawyers-office', name: 'Law office door', nameAr: 'باب مكتب المحاماة', nameFr: 'Porte du cabinet d’avocat',
    category: 'lawyers', artFile: 'lawyers.png',
    headline: JSON.stringify({ ar: 'استشارة بدون انتظار', fr: 'Consultation sans attente', en: 'Consult without waiting' }),
    sortOrder: 30,
  },
  {
    slug: 'barbers-shop', name: 'Barbershop window', nameAr: 'واجهة الحلاق', nameFr: 'Vitrine du barbier',
    category: 'barbers', artFile: 'barbers.png',
    headline: JSON.stringify({ ar: 'كرسيك محجوز… بلا زحمة', fr: 'Votre fauteuil réservé… sans foule', en: 'Your chair reserved… no crowd' }),
    sortOrder: 40,
  },
  {
    slug: 'banks-branch', name: 'Bank branch hall', nameAr: 'قاعة الوكالة البنكية', nameFr: 'Hall de l’agence bancaire',
    category: 'banks', artFile: 'banks.png',
    headline: JSON.stringify({ ar: 'تذكرة رقمية فورية', fr: 'Ticket numérique instantané', en: 'Instant digital ticket' }),
    sortOrder: 50,
  },
  {
    slug: 'general-front-desk', name: 'General front desk', nameAr: 'الاستقبال العام', nameFr: 'Accueil général',
    category: 'general', artFile: 'general.png',
    headline: JSON.stringify({ ar: 'أهلاً بكم — خذوا دوركم', fr: 'Bienvenue — prenez votre tour', en: 'Welcome — take your ticket' }),
    sortOrder: 60,
  },
]

const SEED_PROMPTS: Array<{ category: string; label: { ar: string; fr: string; en: string }; prompt: string; styleHints?: string; sortOrder: number }> = [
  {
    category: 'general', sortOrder: 10,
    label: { ar: 'واجهة المحل', fr: 'Vitrine du magasin', en: 'Storefront' },
    prompt: 'Welcoming storefront of a local service agency in Algeria, morning light, warm and professional mood',
  },
  {
    category: 'general', sortOrder: 20,
    label: { ar: 'طابور هادئ', fr: 'File calme', en: 'Calm waiting hall' },
    prompt: 'Calm organized waiting hall with comfortable seats and a digital display, serene atmosphere, no crowd',
  },
  {
    category: 'doctors', sortOrder: 10,
    label: { ar: 'عيادة دافئة', fr: 'Cabinet chaleureux', en: 'Warm practice' },
    prompt: 'Friendly doctor consultation room, soft teal palette, reassuring mood, stethoscope on the desk',
    styleHints: 'soft gradients, rounded shapes, teal green emerald palette',
  },
  {
    category: 'clinics', sortOrder: 10,
    label: { ar: 'استقبال منظم', fr: 'Accueil organisé', en: 'Organized reception' },
    prompt: 'Modern clinic reception desk with clear signage-free counters, blue palette, orderly and calm',
    styleHints: 'cool blue palette, clean geometry',
  },
  {
    category: 'lawyers', sortOrder: 10,
    label: { ar: 'طابع رسمي', fr: 'Style formel', en: 'Formal tone' },
    prompt: 'Elegant law office library with scales of justice, navy and gold palette, dignified atmosphere',
    styleHints: 'navy blue with gold accents, classic elegance',
  },
  {
    category: 'barbers', sortOrder: 10,
    label: { ar: 'جو حيوي', fr: 'Ambiance vivante', en: 'Lively vibe' },
    prompt: 'Lively barbershop scene with barber chair and mirror, warm amber palette, friendly neighborhood feel',
    styleHints: 'warm amber orange palette, playful flat shapes',
  },
  {
    category: 'banks', sortOrder: 10,
    label: { ar: 'ثقة وأمان', fr: 'Confiance', en: 'Trust' },
    prompt: 'Modern bank branch interior with service counters, teal palette, trustworthy and calm mood',
    styleHints: 'teal palette, clean professional lines',
  },
]

let posterCatalogSeeded = false

export async function ensurePosterCatalogSeeded(): Promise<void> {
  if (posterCatalogSeeded) return
  posterCatalogSeeded = true
  try {
    // ── Templates: seed ONLY into an empty table ──
    const templateCount = await db.posterTemplate.count()
    if (templateCount === 0) {
      // seed lib lives in src/lib → bundled art lives in src/assets/poster-art
      const artDir = path.join(__dirname, '..', 'assets', 'poster-art')
      for (const tpl of SEED_TEMPLATES) {
        try {
          const artPath = path.join(artDir, tpl.artFile)
          if (!fs.existsSync(artPath)) {
            console.warn(`[POSTER-SEED] bundled art missing for ${tpl.slug} — skipping`)
            continue
          }
          const buf = await fs.promises.readFile(artPath)
          const saved = await saveUpload('posters', buf, makeFilename('png'))
          await db.posterTemplate.create({
            data: {
              name: tpl.name,
              nameAr: tpl.nameAr,
              nameFr: tpl.nameFr,
              category: await resolveSeedCategory(tpl.category),
              imageUrl: `/api/upload/file/${saved.storagePath}`,
              imageStoragePath: saved.storagePath,
              headline: tpl.headline,
              isActive: true,
              sortOrder: tpl.sortOrder,
            },
          })
        } catch (err) {
          console.warn(`[POSTER-SEED] template ${tpl.slug} failed:`, err instanceof Error ? err.message : err)
        }
      }
      console.log('[POSTER-SEED] default poster templates seeded')
    }

    // ── Preset prompts: seed ONLY into an empty table ──
    const promptCount = await db.posterPresetPrompt.count()
    if (promptCount === 0) {
      for (const p of SEED_PROMPTS) {
        try {
          await db.posterPresetPrompt.create({
            data: {
              category: await resolveSeedCategory(p.category),
              prompt: p.prompt,
              label: JSON.stringify(p.label),
              styleHints: p.styleHints ?? null,
              isActive: true,
              sortOrder: p.sortOrder,
            },
          })
        } catch { /* non-fatal */ }
      }
      console.log('[POSTER-SEED] preset prompts seeded')
    }
  } catch (err) {
    posterCatalogSeeded = false // allow retry on next boot
    console.warn('[POSTER-SEED] catalog seeding skipped:', err instanceof Error ? err.message : err)
  }
}
