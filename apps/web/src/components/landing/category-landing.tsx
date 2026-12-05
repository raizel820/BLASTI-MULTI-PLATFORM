'use client';

/**
 * CategoryLanding — dedicated marketing landing page per category (0.6.148).
 * ─────────────────────────────────────────────────────────────────────────────
 * Public, hash-routed view (#/category/<slug>) reached from the homepage
 * header "Categories" dropdown and the "other categories" chips. Each page
 * is fully driven by its CategoryLandingDef (see category-content.ts):
 *
 *   sticky mini-header → animated hero → stat strip → SCENARIO (0.6.153):
 *   three numbered chapters, each pairing an everyday-issue scene with its
 *   BLASTI fix (animated Ken Burns illustrations + issue→fix connector) →
 *   benefits grid → 3-step timeline → fun fact + quote → other categories →
 *   final CTA → footer
 *
 * Design notes:
 *  - framer-motion whileInView with once:true keeps scroll animations cheap;
 *    every accent color comes from the def's STATIC Tailwind class strings.
 *  - RTL-safe: layout uses logical properties (ms/me/start/end); the document
 *    direction is already managed by the app store.
 *  - Anonymous-first: like invoice-verify, this view renders with NO session;
 *    "create account" / "login" jump into the auth views.
 */

import { useEffect, useState } from 'react';
import { motion } from 'framer-motion';
import {
  ArrowRight,
  ArrowDown,
  ChevronDown,
  CloudRain,
  Clock,
  BellRing,
  Smartphone,
  Sparkles,
  Quote,
  Home,
  BarChart3,
  TicketCheck,
  Users,
  Zap,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LanguageSwitcher } from '@/components/shared/language-switcher';
import { ThemeToggle } from '@/components/shared/theme-toggle';
import { DownloadAppButton } from '@/components/platform/download-app-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { parseCategorySlugFromHash } from '@/store/use-app-store';
import { CATEGORY_LANDINGS, getCategoryLanding, pick, type CategoryLandingDef, type LandingLanguage } from './category-content';

const viewportOnce = { once: true, margin: '-60px' } as const;

/* ─── Scenario section copy (0.6.153) ────────────────────────────────────
 * Self-contained like the rest of the landing copy: local trilingual L
 * objects, NOT wired into the global i18n files. */
const SCENARIO_COPY = {
  badge: { ar: 'قصة يوم كامل', fr: 'L\u2019histoire d\u2019une journée', en: 'A whole day\u2019s story' },
  title: {
    ar: 'يوم واحد من الحياة… قبل بلاصتي وبعدها',
    fr: 'Une journée sans BLASTI… puis avec',
    en: 'One ordinary day… before BLASTI, and with it',
  },
  sub: {
    ar: 'ثلاثة مشاهد صغيرة يتكررها كل جزائري — وكيف تتحوّل تماماً مع بلاصتي.',
    fr: 'Trois petites scènes que tout Algérien connaît — et comment BLASTI les transforme.',
    en: 'Three little scenes every Algerian knows — and how BLASTI flips them.',
  },
  sceneLabel: { ar: 'المشهد', fr: 'Scène', en: 'Scene' },
  issueChip: { ar: 'المشكلة اليومية', fr: 'Le quotidien', en: 'The everyday problem' },
  fixChip: { ar: 'مع بلاصتي', fr: 'Avec BLASTI', en: 'With BLASTI' },
  fixBadge: { ar: 'دورك الآن!', fr: 'C\u2019est votre tour !', en: 'Your turn is up!' },
  heroAnchor: { ar: 'شاهد الفرق في يوم واحد', fr: 'Voir la différence en une journée', en: 'See the difference in one day' },
} as const;

/**
 * Ken Burns pan/zoom variants (0.6.153) — rotated per scene so the six
 * images on a page never move in lockstep. Keyframe values are kept safe
 * for object-cover: offsets never exceed the zoom margin, so no background
 * edge ever peeks out (framer-motion drives it inline — no global CSS).
 */
const KEN_BURNS: Array<{ scale: number[]; x: number[]; y: number[] }> = [
  { scale: [1, 1.08, 1], x: [0, -6, 0], y: [0, 4, 0] },
  { scale: [1.06, 1.03, 1.06], x: [4, -4, 4], y: [0, 0, 0] },
  { scale: [1.04, 1.1, 1.04], x: [0, 0, 0], y: [-4, 4, -4] },
];

/** Scroll-reveal wrapper — one motion.div per block, staggered by index. */
function Reveal({ children, delay = 0, className }: { children: React.ReactNode; delay?: number; className?: string }) {
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 24 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={viewportOnce}
      transition={{ duration: 0.55, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

/**
 * One scene card of the scenario section (0.6.153): the ISSUE (muted — amber
 * chip, slightly grayscale illustration) or the FIX (emerald chip, subtle
 * glow ring, floating "your turn" notification badge with a pulsing green
 * dot over the image). The illustration is animated with a slow, infinitely
 * looping Ken Burns zoom/pan via framer-motion keyframes — inline styles,
 * no global CSS keyframes needed.
 */
function ScenarioScene({ kind, index, lang, imageBorder, title, text, image, alt }: {
  kind: 'issue' | 'fix';
  /** 0-based chapter index — picks the Ken Burns variant. */
  index: number;
  lang: LandingLanguage;
  /** Category accent border classes (STATIC strings from the def). */
  imageBorder: string;
  title: string;
  text: string;
  image: string;
  alt: string;
}) {
  const isFix = kind === 'fix';
  const kbIdx = (index + (isFix ? 1 : 0)) % KEN_BURNS.length;
  const kb = KEN_BURNS[kbIdx] ?? { scale: [1, 1.08, 1], x: [0, -6, 0], y: [0, 4, 0] };
  return (
    <motion.div
      whileHover={{ y: -4 }}
      transition={{ type: 'spring', stiffness: 300, damping: 24 }}
      className={`relative flex h-full flex-col rounded-3xl border bg-card p-4 shadow-sm sm:p-5 ${
        isFix
          ? 'border-emerald-200/80 shadow-[0_10px_36px_rgba(16,185,129,0.16)] ring-1 ring-emerald-500/15 dark:border-emerald-800/50'
          : 'border-amber-200/70 dark:border-amber-900/40'
      }`}
    >
      <span
        className={`inline-flex w-fit items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold ${
          isFix
            ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
            : 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300'
        }`}
      >
        {isFix ? <Sparkles className="h-3.5 w-3.5" aria-hidden /> : <CloudRain className="h-3.5 w-3.5" aria-hidden />}
        {pick(isFix ? SCENARIO_COPY.fixChip : SCENARIO_COPY.issueChip, lang)}
      </span>

      {/* Ken Burns illustration — the overflow-hidden wrapper crops the slow zoom/pan */}
      <div className={`relative mt-3 overflow-hidden rounded-2xl border bg-muted/30 ${imageBorder}`}>
        <motion.img
          src={image}
          alt={alt}
          loading="lazy"
          width={1152}
          height={864}
          className={`block aspect-[4/3] w-full object-cover ${isFix ? '' : 'grayscale-[15%]'}`}
          animate={{ scale: kb.scale, x: kb.x, y: kb.y }}
          transition={{ duration: 14, repeat: Infinity, ease: 'easeInOut' }}
        />
        {isFix && (
          <motion.div
            className="absolute end-2.5 top-2.5 inline-flex items-center gap-1.5 rounded-full border border-emerald-200/80 bg-white/90 px-2.5 py-1 shadow-md backdrop-blur dark:border-emerald-700/60 dark:bg-gray-900/90"
            animate={{ y: [0, -3, 0] }}
            transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}
          >
            <span className="relative flex h-2 w-2" aria-hidden>
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
            </span>
            <BellRing className="h-3 w-3 text-emerald-600 dark:text-emerald-300" aria-hidden />
            <span className="text-[10px] font-extrabold text-emerald-700 dark:text-emerald-300">
              {pick(SCENARIO_COPY.fixBadge, lang)}
            </span>
          </motion.div>
        )}
      </div>

      <h3 className="mt-4 text-base font-bold leading-snug">{title}</h3>
      <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{text}</p>
    </motion.div>
  );
}

export function CategoryLanding() {
  const { t, lang: uiLang } = useLanguage();
  const setView = useAppStore((s) => s.setView);
  const lang: LandingLanguage = (uiLang === 'en' || uiLang === 'fr') ? uiLang : 'ar';

  const [slug, setSlug] = useState<string>(() => parseCategorySlugFromHash(typeof window !== 'undefined' ? window.location.hash : '') || 'doctors');
  const cat: CategoryLandingDef = getCategoryLanding(slug);

  // Keep the rendered category in sync with the hash (switching categories
  // from the header dropdown / chips only changes the hash tail).
  useEffect(() => {
    const syncFromHash = () => {
      const parsed = parseCategorySlugFromHash(window.location.hash);
      if (parsed) setSlug(parsed);
    };
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, []);

  const switchCategory = (targetSlug: string) => {
    if (targetSlug === slug) return;
    // Hash-first: the category view keeps its slug across setView rewrites
    // (updateHashForView guard), and this component syncs via hashchange.
    window.location.hash = `#/category/${targetSlug}`;
    setSlug(targetSlug);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const Icon = cat.icon;
  const a = cat.accent;

  // 0.6.153 — scenario section data & helpers
  const scenario = cat.scenario ?? [];
  const isRtl = lang === 'ar';
  const scrollToScenario = () => {
    document.getElementById('scenario')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  // Design-package refresh — the zip's "before vs after" story (optional per def).
  const ba = cat.beforeAfter;

  return (
    <div className="min-h-dvh flex flex-col bg-background text-foreground overflow-x-hidden">
      {/* ─── Mini header ─────────────────────────────────────────────── */}
      <header className="sticky top-0 z-50 w-full px-4 py-3 flex items-center justify-between bg-background/85 backdrop-blur-xl border-b border-border/60">
        <button
          onClick={() => setView('landing')}
          className="flex items-center gap-2 group"
          aria-label={t('categoryBackHome')}
        >
          <span className="h-9 w-9 rounded-xl overflow-hidden shadow-md shadow-emerald-500/20">
            <img src="/logo.png" alt="BLASTI" width={36} height={36} className="h-full w-full object-contain" />
          </span>
          <span className="font-bold text-lg bg-gradient-to-r from-emerald-700 to-teal-600 dark:from-emerald-400 dark:to-teal-300 bg-clip-text text-transparent">
            BLASTI
          </span>
        </button>

        <div className="flex items-center gap-1.5">
          {/* Category switcher */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className={`inline-flex min-h-9 items-center gap-1.5 rounded-xl px-3 text-sm font-semibold ${a.chipBg} ${a.text} transition-transform hover:scale-[1.03] focus-visible:outline-none focus-visible:ring-2 ${a.ring}`}
                aria-label={t('categoriesNav')}
              >
                <span aria-hidden>{cat.emoji}</span>
                <span className="hidden sm:inline">{pick(cat.name, lang)}</span>
                <ChevronDown className="h-4 w-4" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuLabel className="text-xs text-muted-foreground">{t('exploreCategories')}</DropdownMenuLabel>
              {CATEGORY_LANDINGS.map((c) => (
                <DropdownMenuItem
                  key={c.slug}
                  onClick={() => switchCategory(c.slug)}
                  className={`gap-3 cursor-pointer ${c.slug === slug ? `${c.accent.chipBg} ${c.accent.text}` : ''}`}
                >
                  <span className="text-base" aria-hidden>{c.emoji}</span>
                  <span className="flex flex-col">
                    <span className="text-sm font-semibold leading-tight">{pick(c.name, lang)}</span>
                    <span className="text-[11px] text-muted-foreground leading-tight">{pick(c.menuHint, lang)}</span>
                  </span>
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          <LanguageSwitcher />
          <ThemeToggle />
          <div className="hidden md:flex items-center gap-1.5 ms-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-9 px-3 text-sm font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
              onClick={() => setView('login')}
            >
              {t('login')}
            </Button>
            <DownloadAppButton tone="solid" size="sm" />
          </div>
          <div className="md:hidden ms-1">
            <DownloadAppButton tone="solid" size="sm" iconOnly />
          </div>
        </div>
      </header>

      <main className="flex-1">
        {/* ─── Hero ──────────────────────────────────────────────────────── */}
        <section className="relative px-4 pt-14 pb-20 md:pt-20 md:pb-28 overflow-hidden">
          {/* Accent wash */}
          <div className={`absolute inset-0 -z-10 bg-gradient-to-br ${a.gradientSoft}`} aria-hidden />
          <motion.div
            className="absolute inset-0 -z-10"
            animate={{ background: [
              `radial-gradient(ellipse at 20% 50%, rgba(16,185,129,0.06) 0%, transparent 50%)`,
              `radial-gradient(ellipse at 80% 50%, rgba(20,184,166,0.06) 0%, transparent 50%)`,
              `radial-gradient(ellipse at 20% 50%, rgba(16,185,129,0.06) 0%, transparent 50%)`,
            ] }}
            transition={{ duration: 10, repeat: Infinity, ease: 'easeInOut' }}
            aria-hidden
          />
          {/* Floating blobs */}
          <motion.div
            className={`absolute -top-10 end-[8%] h-40 w-40 rounded-full bg-gradient-to-br ${a.gradientSoft} blur-2xl`}
            animate={{ y: [0, -18, 0] }}
            transition={{ duration: 7, repeat: Infinity, ease: 'easeInOut' }}
            aria-hidden
          />
          <motion.div
            className={`absolute bottom-0 start-[5%] h-32 w-32 rounded-full bg-gradient-to-tr ${a.gradientSoft} blur-2xl`}
            animate={{ y: [0, 14, 0] }}
            transition={{ duration: 9, repeat: Infinity, ease: 'easeInOut', delay: 1.5 }}
            aria-hidden
          />

          {/* 0.6.149 — hero with dedicated category illustration: text column
              (title + CTAs) beside a floating image card on desktop, stacked
              on mobile. The image is the category's "life with BLASTI" scene. */}
          <div className="max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-2 gap-10 lg:gap-14 items-center">
            <div className="text-center lg:text-start order-2 lg:order-1">
              <motion.div
                initial={{ opacity: 0, scale: 0.6, y: 14 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
                className="inline-flex mb-6 relative"
              >
                <motion.span
                  animate={{ rotate: 360 }}
                  transition={{ duration: 22, repeat: Infinity, ease: 'linear' }}
                  className={`absolute -inset-3 rounded-[2rem] border-2 border-dashed ${a.border}`}
                  aria-hidden
                />
                <motion.span
                  animate={{ y: [0, -10, 0] }}
                  transition={{ duration: 4.5, repeat: Infinity, ease: 'easeInOut' }}
                  className={`relative inline-flex h-20 w-20 md:h-24 md:w-24 items-center justify-center rounded-3xl bg-gradient-to-br ${a.gradient} shadow-2xl ${a.shadow}`}
                >
                  <Icon className="h-10 w-10 md:h-12 md:w-12 text-white" aria-hidden />
                </motion.span>
              </motion.div>

              <Reveal>
                <p className={`text-sm font-bold uppercase tracking-widest ${a.text} mb-3`}>
                  BLASTI · {pick(cat.name, lang)}
                </p>
                <h1 className="text-3xl md:text-5xl font-extrabold tracking-tight leading-tight">
                  {pick(cat.heroTitle, lang)}
                </h1>
                <p className="mt-5 text-base md:text-lg text-muted-foreground leading-relaxed max-w-2xl mx-auto lg:mx-0">
                  {pick(cat.heroSubtitle, lang)}
                </p>
              </Reveal>

              <Reveal delay={0.15}>
                <div className="mt-8 flex flex-col sm:flex-row items-center justify-center lg:justify-start gap-3">
                  <Button
                    size="lg"
                    onClick={() => setView('register')}
                    className={`min-h-12 w-full sm:w-auto px-6 text-base font-bold text-white bg-gradient-to-r ${a.gradient} hover:opacity-95 shadow-lg ${a.shadow} rounded-xl`}
                  >
                    <Sparkles className="h-5 w-5 me-2" aria-hidden />
                    {t('categoryCtaRegister')}
                  </Button>
                  <Button
                    size="lg"
                    variant="outline"
                    onClick={() => setView('login')}
                    className={`min-h-12 w-full sm:w-auto px-6 text-base font-bold rounded-xl ${a.border} hover:bg-muted`}
                  >
                    {t('login')}
                    <ArrowRight className="h-5 w-5 ms-2 rtl:rotate-180" aria-hidden />
                  </Button>
                </div>
              </Reveal>
              {/* 0.6.153 — anchor CTA scrolling to the scenario section */}
              <Reveal delay={0.25}>
                <button
                  type="button"
                  onClick={scrollToScenario}
                  className="mt-5 inline-flex min-h-10 items-center gap-2 rounded-xl px-3 text-sm font-bold text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                >
                  <span aria-hidden>🎬</span>
                  {pick(SCENARIO_COPY.heroAnchor, lang)}
                  <motion.span
                    animate={{ y: [0, 4, 0] }}
                    transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
                    aria-hidden
                  >
                    <ArrowDown className="h-4 w-4" />
                  </motion.span>
                </button>
              </Reveal>
            </div>

            {/* Floating illustration card */}
            <Reveal delay={0.1} className="order-1 lg:order-2">
              <motion.div
                animate={{ y: [0, -12, 0] }}
                transition={{ duration: 6.5, repeat: Infinity, ease: 'easeInOut' }}
                className="relative max-w-xl mx-auto"
              >
                {/* Rotating dashed halo behind the card */}
                <motion.span
                  animate={{ rotate: 360 }}
                  transition={{ duration: 40, repeat: Infinity, ease: 'linear' }}
                  className={`absolute -inset-3 rounded-[2.25rem] border-2 border-dashed ${a.border} opacity-60`}
                  aria-hidden
                />
                <div className={`relative rounded-3xl bg-gradient-to-br ${a.gradientSoft} p-2.5 shadow-2xl ${a.shadow}`}>
                  <img
                    src={cat.image}
                    alt={pick(cat.name, lang)}
                    loading="eager"
                    className="w-full h-auto rounded-[1.35rem] object-cover aspect-[4/3] bg-card"
                  />
                  {/* Floating emoji badge */}
                  <motion.span
                    animate={{ y: [0, -6, 0], rotate: [0, 4, 0] }}
                    transition={{ duration: 4, repeat: Infinity, ease: 'easeInOut', delay: 0.8 }}
                    className={`absolute -bottom-4 -start-4 inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-card border-2 ${a.border} text-2xl shadow-lg ${a.shadow}`}
                    aria-hidden
                  >
                    {cat.emoji}
                  </motion.span>
                </div>
              </motion.div>
            </Reveal>
          </div>
        </section>

        {/* ─── Stat strip ───────────────────────────────────────────────── */}
        <section className="px-4 pb-16">
          <Reveal className="max-w-4xl mx-auto">
            <div className={`grid grid-cols-1 sm:grid-cols-3 gap-3 rounded-3xl border ${a.border} ${a.softBg} p-5`}>
              {([
                { icon: Clock, value: '-83%', label: t('categoryStatWait') },
                { icon: BellRing, value: '100%', label: t('categoryStatCalls') },
                { icon: Users, value: '2×', label: t('categoryStatShowup') },
              ] as const).map((s) => (
                <div key={s.label} className="flex items-center gap-3 justify-center sm:justify-start">
                  <span className={`h-10 w-10 rounded-xl ${a.chipBg} flex items-center justify-center shrink-0`}>
                    <s.icon className={`h-5 w-5 ${a.text}`} aria-hidden />
                  </span>
                  <div className="text-start">
                    <p className="text-xl font-extrabold tabular-nums leading-none">{s.value}</p>
                    <p className="text-[11px] text-muted-foreground mt-1 leading-tight">{s.label}</p>
                  </div>
                </div>
              ))}
            </div>
          </Reveal>
        </section>

        {/* ─── Before / After story (design-package refresh) ───────────────
            The zip's scene-1 comparison: rose problem card vs emerald fix
            card, each with its photo, then the per-category animated GIF
            story. Rendered only when the def ships a beforeAfter block. */}
        {ba && (
          <section className="px-4 pb-20">
            <div className="max-w-5xl mx-auto">
              <Reveal className="text-center mb-8">
                <span className={`inline-flex items-center gap-2 rounded-full ${a.chipBg} ${a.text} px-4 py-1.5 text-xs font-bold mb-4`}>
                  <Sparkles className="h-3.5 w-3.5" aria-hidden />
                  {pick(cat.name, lang)}
                </span>
                <h2 className="text-2xl md:text-3xl font-extrabold tracking-tight">{pick(ba.sectionTitle, lang)}</h2>
              </Reveal>

              {/* Comparison grid — problem (rose) vs fix (emerald) */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 items-stretch">
                {/* BEFORE — the everyday problem */}
                <Reveal>
                  <motion.div
                    whileHover={{ y: -4 }}
                    transition={{ type: 'spring', stiffness: 300, damping: 24 }}
                    className="h-full rounded-2xl p-5 border bg-rose-50 dark:bg-rose-950/20 border-rose-200 dark:border-rose-900/40"
                  >
                    <span className="inline-flex w-fit items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300">
                      <CloudRain className="h-3.5 w-3.5" aria-hidden />
                      {pick(ba.problemBadge, lang)}
                    </span>
                    <h3 className="mt-3 text-base font-bold leading-snug text-rose-950 dark:text-rose-100">
                      {pick(ba.problemTitle, lang)}
                    </h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                      {pick(ba.problemText, lang)}
                    </p>
                    <img
                      src={ba.problemImg}
                      alt={pick(ba.problemTitle, lang)}
                      loading="lazy"
                      className="mt-4 rounded-xl w-full aspect-[4/3] object-cover"
                    />
                  </motion.div>
                </Reveal>

                {/* AFTER — the practical fix with BLASTI */}
                <Reveal delay={0.12}>
                  <motion.div
                    whileHover={{ y: -4 }}
                    transition={{ type: 'spring', stiffness: 300, damping: 24 }}
                    className="h-full rounded-2xl p-5 border bg-emerald-50 dark:bg-emerald-950/20 border-emerald-200 dark:border-emerald-900/40"
                  >
                    <span className="inline-flex w-fit items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
                      <Sparkles className="h-3.5 w-3.5" aria-hidden />
                      {pick(ba.fixBadge, lang)}
                    </span>
                    <h3 className="mt-3 text-base font-bold leading-snug text-emerald-950 dark:text-emerald-100">
                      {pick(ba.fixTitle, lang)}
                    </h3>
                    <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">
                      {pick(ba.fixText, lang)}
                    </p>
                    <img
                      src={ba.fixImg}
                      alt={pick(ba.fixTitle, lang)}
                      loading="lazy"
                      className="mt-4 rounded-xl w-full aspect-[4/3] object-cover"
                    />
                  </motion.div>
                </Reveal>
              </div>

              {/* Animated GIF story card — plain <img> so the browser loops it */}
              <Reveal delay={0.15} className="mt-4">
                <div className="rounded-2xl border border-border/60 bg-card p-4">
                  <span className={`inline-flex items-center gap-1.5 rounded-full ${a.chipBg} ${a.text} px-3 py-1 text-[11px] font-bold`}>
                    <Sparkles className="h-3 w-3" aria-hidden />
                    {pick(ba.sectionTitle, lang)}
                  </span>
                  <img
                    src={ba.gif}
                    alt={pick(ba.sectionTitle, lang)}
                    loading="lazy"
                    className="mt-3 w-full rounded-xl"
                  />
                </div>
              </Reveal>
            </div>
          </section>
        )}

        {/* ─── Scenario — one day, before & after (0.6.153) ─────────────── */}
        <section id="scenario" className="scroll-mt-24 px-4 pb-20">
          <div className="max-w-6xl mx-auto">
            <Reveal className="text-center mb-10">
              {scenario.length > 0 ? (
                <>
                  <span className={`inline-flex items-center gap-2 rounded-full ${a.chipBg} ${a.text} px-4 py-1.5 text-xs font-bold mb-4`}>
                    <Sparkles className="h-3.5 w-3.5" aria-hidden />
                    {pick(SCENARIO_COPY.badge, lang)}
                  </span>
                  <h2 className="text-2xl md:text-3xl font-extrabold tracking-tight">{pick(SCENARIO_COPY.title, lang)}</h2>
                  <p className="mt-2 text-sm md:text-base text-muted-foreground">{pick(SCENARIO_COPY.sub, lang)}</p>
                </>
              ) : (
                <>
                  <h2 className="text-2xl md:text-3xl font-extrabold tracking-tight">{t('categoryPainTitle')}</h2>
                  <p className="mt-2 text-sm md:text-base text-muted-foreground">{t('categoryPainSub')}</p>
                </>
              )}
            </Reveal>

            {scenario.length > 0 ? (
              scenario.map((ch, ci) => (
                <article key={ch.chapter} className="mb-12 last:mb-0">
                  {/* Chapter header: big numbered badge + spine */}
                  <Reveal className="mb-5 flex items-center gap-3">
                    <span
                      className={`inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br ${a.gradient} text-lg font-extrabold text-white shadow-lg ${a.shadow}`}
                      aria-hidden
                    >
                      {ch.chapter}
                    </span>
                    <span className="text-xs font-bold uppercase tracking-widest text-muted-foreground">
                      {pick(SCENARIO_COPY.sceneLabel, lang)} · {ch.chapter}/3
                    </span>
                    <span className="h-px flex-1 bg-border/60" aria-hidden />
                  </Reveal>

                  <div className="relative grid grid-cols-1 items-stretch gap-4 lg:grid-cols-2 lg:gap-10">
                    {/* ISSUE — the everyday problem (muted). First in DOM; RTL
                        puts it on the right, which is correct for Arabic. */}
                    <Reveal>
                      <ScenarioScene
                        kind="issue"
                        index={ci}
                        lang={lang}
                        imageBorder={a.border}
                        title={pick(ch.issueTitle, lang)}
                        text={pick(ch.issueText, lang)}
                        image={ch.issueImage}
                        alt={pick(ch.issueTitle, lang)}
                      />
                    </Reveal>

                    {/* Connector — bouncing downward arrow on mobile */}
                    <div className="flex items-center justify-center lg:hidden" aria-hidden>
                      <motion.span
                        animate={{ y: [0, 6, 0] }}
                        transition={{ duration: 1.5, repeat: Infinity, ease: 'easeInOut' }}
                      >
                        <ArrowDown className="h-6 w-6 text-emerald-500" />
                      </motion.span>
                    </div>

                    {/* FIX — the same moment with BLASTI */}
                    <Reveal delay={0.12}>
                      <ScenarioScene
                        kind="fix"
                        index={ci}
                        lang={lang}
                        imageBorder={a.border}
                        title={pick(ch.fixTitle, lang)}
                        text={pick(ch.fixText, lang)}
                        image={ch.fixImage}
                        alt={pick(ch.fixTitle, lang)}
                      />
                    </Reveal>

                    {/* Connector — animated arrow line between the two cards on
                        desktop; the dot travels issue→fix (flipped in RTL). */}
                    <div
                      className="pointer-events-none absolute left-1/2 top-1/2 z-10 hidden -translate-x-1/2 -translate-y-1/2 items-center lg:flex"
                      aria-hidden
                    >
                      <span className="flex items-center rounded-full border border-border/60 bg-background/90 px-2 py-1.5 shadow-md backdrop-blur">
                        <span className="relative h-0.5 w-12 rounded-full bg-gradient-to-r from-amber-400/80 to-emerald-500/80 rtl:bg-gradient-to-l">
                          <span className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2">
                            <motion.span
                              className="block h-2.5 w-2.5 rounded-full bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.9)]"
                              animate={{ x: isRtl ? [10, -10, 10] : [-10, 10, -10] }}
                              transition={{ duration: 1.5, repeat: Infinity, ease: 'easeInOut' }}
                            />
                          </span>
                        </span>
                        <ArrowRight className="ms-1 h-4 w-4 text-emerald-500 rtl:rotate-180" aria-hidden />
                      </span>
                    </div>
                  </div>
                </article>
              ))
            ) : (
              /* Defensive fallback — legacy pains cards when a def ships no scenario */
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {cat.pains.map((pain, i) => (
                  <Reveal key={pick(pain.title, lang)} delay={i * 0.12}>
                    <motion.div
                      whileHover={{ y: -6 }}
                      transition={{ type: 'spring', stiffness: 300, damping: 22 }}
                      className={`h-full rounded-2xl border ${a.border} bg-card p-6 shadow-sm`}
                    >
                      <span className={`inline-flex h-11 w-11 items-center justify-center rounded-xl ${a.chipBg} mb-4`}>
                        <span className="text-xl" aria-hidden>{['⏳', '🗣️', '🙈'][i] ?? '•'}</span>
                      </span>
                      <h3 className="text-base font-bold mb-2">{pick(pain.title, lang)}</h3>
                      <p className="text-sm text-muted-foreground leading-relaxed">{pick(pain.text, lang)}</p>
                    </motion.div>
                  </Reveal>
                ))}
              </div>
            )}
          </div>
        </section>

        {/* ─── Benefits ─────────────────────────────────────────────────── */}
        <section className={`px-4 py-20 ${a.softBg}`}>
          <div className="max-w-5xl mx-auto">
            <Reveal className="text-center mb-10">
              <span className={`inline-flex items-center gap-2 rounded-full ${a.chipBg} ${a.text} px-4 py-1.5 text-xs font-bold mb-4`}>
                <Zap className="h-3.5 w-3.5" aria-hidden />
                {t('categoryHowItHelps')}
              </span>
              <h2 className="text-2xl md:text-3xl font-extrabold tracking-tight">
                {t('exploreCategories')} · {pick(cat.name, lang)}
              </h2>
            </Reveal>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {cat.benefits.map((b, i) => (
                <Reveal key={pick(b.title, lang)} delay={(i % 3) * 0.1}>
                  <motion.div
                    whileHover={{ y: -5, scale: 1.015 }}
                    transition={{ type: 'spring', stiffness: 320, damping: 24 }}
                    className="h-full rounded-2xl border border-border/60 bg-card p-5 shadow-sm"
                  >
                    <span className={`mb-3 inline-flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br ${a.gradient} text-white text-sm font-extrabold shadow ${a.shadow}`}>
                      {i + 1}
                    </span>
                    <h3 className="text-sm font-bold mb-1.5">{pick(b.title, lang)}</h3>
                    <p className="text-xs text-muted-foreground leading-relaxed">{pick(b.text, lang)}</p>
                  </motion.div>
                </Reveal>
              ))}
            </div>
          </div>
        </section>

        {/* ─── Steps ────────────────────────────────────────────────────── */}
        <section className="px-4 py-20">
          <div className="max-w-4xl mx-auto">
            <Reveal className="text-center mb-12">
              <h2 className="text-2xl md:text-3xl font-extrabold tracking-tight">{t('categoryStepsTitle')}</h2>
              <p className="mt-2 text-sm md:text-base text-muted-foreground">{t('categoryStepsSub')}</p>
            </Reveal>
            <ol className="relative space-y-8">
              {/* Timeline spine */}
              <span className={`absolute top-2 bottom-2 start-[22px] w-0.5 bg-gradient-to-b ${a.gradient} opacity-30`} aria-hidden />
              {cat.steps.map((step, i) => (
                <Reveal key={pick(step.title, lang)} delay={i * 0.12}>
                  <li className="relative flex gap-5">
                    <motion.span
                      initial={{ scale: 0 }}
                      whileInView={{ scale: 1 }}
                      viewport={viewportOnce}
                      transition={{ type: 'spring', stiffness: 260, damping: 18, delay: 0.1 + i * 0.12 }}
                      className={`relative z-10 flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br ${a.gradient} text-white font-extrabold shadow-lg ${a.shadow}`}
                    >
                      {i + 1}
                    </motion.span>
                    <div className={`flex-1 rounded-2xl border ${a.border} bg-card p-5`}>
                      <h3 className="text-base font-bold mb-1.5">{pick(step.title, lang)}</h3>
                      <p className="text-sm text-muted-foreground leading-relaxed">{pick(step.text, lang)}</p>
                    </div>
                  </li>
                </Reveal>
              ))}
            </ol>
          </div>
        </section>

        {/* ─── Fun fact + quote ─────────────────────────────────────────── */}
        <section className="px-4 pb-20">
          <div className="max-w-4xl mx-auto grid grid-cols-1 md:grid-cols-2 gap-4">
            <Reveal>
              <div className={`h-full rounded-2xl border ${a.border} bg-gradient-to-br ${a.gradientSoft} p-6 relative overflow-hidden`}>
                <Sparkles className={`absolute -top-3 -end-3 h-16 w-16 ${a.text} opacity-15`} aria-hidden />
                <span className={`inline-flex items-center gap-1.5 rounded-full ${a.chipBg} ${a.text} px-3 py-1 text-[11px] font-bold mb-3`}>
                  <Sparkles className="h-3 w-3" aria-hidden />
                  {t('categoryFunFactLabel')}
                </span>
                <p className="text-sm md:text-[15px] leading-relaxed font-medium">
                  {pick(cat.funFact, lang)}
                </p>
              </div>
            </Reveal>
            <Reveal delay={0.12}>
              <div className="h-full rounded-2xl border border-border/60 bg-card p-6 relative overflow-hidden">
                <Quote className={`absolute -top-3 -end-3 h-16 w-16 ${a.text} opacity-15`} aria-hidden />
                <span className={`inline-flex items-center gap-1.5 rounded-full ${a.chipBg} ${a.text} px-3 py-1 text-[11px] font-bold mb-3`}>
                  <Quote className="h-3 w-3" aria-hidden />
                  {t('categoryQuoteLabel')}
                </span>
                <p className="text-sm md:text-[15px] leading-relaxed font-medium italic">
                  “{pick(cat.quote.text, lang)}”
                </p>
                <p className={`mt-3 text-xs font-semibold ${a.text}`}>— {pick(cat.quote.author, lang)}</p>
              </div>
            </Reveal>
          </div>
        </section>

        {/* ─── Other categories ─────────────────────────────────────────── */}
        <section className="px-4 pb-16">
          <div className="max-w-4xl mx-auto text-center">
            <Reveal>
              <p className="text-xs font-bold uppercase tracking-widest text-muted-foreground mb-4">
                {t('categoryOtherCategories')}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {CATEGORY_LANDINGS.filter((c) => c.slug !== slug).map((c) => (
                  <motion.button
                    key={c.slug}
                    whileHover={{ scale: 1.05, y: -2 }}
                    whileTap={{ scale: 0.97 }}
                    onClick={() => switchCategory(c.slug)}
                    className="inline-flex min-h-10 items-center gap-2 rounded-full border border-border/70 bg-card px-4 text-sm font-semibold transition-colors hover:bg-muted"
                  >
                    <span aria-hidden>{c.emoji}</span>
                    {pick(c.name, lang)}
                  </motion.button>
                ))}
              </div>
            </Reveal>
          </div>
        </section>

        {/* ─── Final CTA ────────────────────────────────────────────────── */}
        <section className="px-4 pb-20">
          <Reveal className="max-w-3xl mx-auto">
            <div className={`relative overflow-hidden rounded-3xl bg-gradient-to-br ${a.gradient} p-8 md:p-10 text-center text-white shadow-2xl ${a.shadow}`}>
              <motion.span
                className="absolute top-0 start-0 h-full w-full opacity-20"
                animate={{ backgroundPosition: ['0% 0%', '100% 100%'] }}
                transition={{ duration: 12, repeat: Infinity, repeatType: 'reverse', ease: 'linear' }}
                style={{ backgroundImage: 'radial-gradient(circle at 30% 30%, rgba(255,255,255,0.5) 0, transparent 40%)' }}
                aria-hidden
              />
              <Smartphone className="mx-auto h-10 w-10 mb-3 opacity-90" aria-hidden />
              <h2 className="text-2xl md:text-3xl font-extrabold tracking-tight mb-2">{t('categoryCtaTitle')}</h2>
              <p className="text-sm md:text-base opacity-90 max-w-xl mx-auto mb-6">{t('categoryCtaSub')}</p>
              <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
                <Button
                  size="lg"
                  onClick={() => setView('register')}
                  className="min-h-12 w-full sm:w-auto px-7 text-base font-bold rounded-xl bg-white text-gray-900 hover:bg-white/90 shadow-lg"
                >
                  <TicketCheck className="h-5 w-5 me-2" aria-hidden />
                  {t('categoryCtaRegister')}
                </Button>
                <div className="w-full sm:w-auto">
                  <DownloadAppButton tone="onDark" size="lg" className="w-full sm:w-auto" />
                </div>
              </div>
              <div className="mt-6 flex items-center justify-center gap-5 text-xs opacity-80">
                <span className="inline-flex items-center gap-1.5"><Clock className="h-3.5 w-3.5" aria-hidden />{t('categoryStatWait')}</span>
                <span className="inline-flex items-center gap-1.5"><BarChart3 className="h-3.5 w-3.5" aria-hidden />{t('categoryStatCalls')}</span>
              </div>
            </div>
          </Reveal>
        </section>
      </main>

      {/* ─── Footer (mt-auto keeps it pinned when the page is short) ──────── */}
      <footer className="mt-auto border-t border-border/60 bg-background/80 backdrop-blur px-4 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="max-w-5xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-3">
          <button
            onClick={() => setView('landing')}
            className="inline-flex min-h-10 items-center gap-2 text-sm font-semibold text-muted-foreground hover:text-foreground transition-colors rounded-lg px-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
          >
            <Home className="h-4 w-4" aria-hidden />
            {t('categoryBackHome')}
          </button>
          <p className="text-[11px] text-muted-foreground text-center">
            BLASTI · بلاصتي — {pick(cat.name, lang)}
          </p>
          <LanguageSwitcher />
        </div>
      </footer>
    </div>
  );
}

export default CategoryLanding;
