'use client';

/**
 * LandingNew (0.6.159) — the modern design showcase page (#/landing-new),
 * rebuilt from the uploaded BLASTI DZ landing design package
 * (blastilandingpagesscreenshots.pdf + the shipped assets).
 * ─────────────────────────────────────────────────────────────────────────────
 * 0.6.159 — the home page is the CLASSIC homepage again; this design-package
 * page is a SEPARATE showcase that is reached ONLY through the home header's
 * Explore dropdown (home-header.tsx). It follows the design package:

 *   sticky header (logo → home · compact category menu · CTAs)
 *   → hero (badge, headline, subtitle, dual CTA, 3 quick-benefit chips,
 *     floating collage of the category illustrations)
 *   → "a day's story" video showcase (the 5 per-category story MP4s, chip
 *     selector, only the active video loads/plays)
 *   → category cards grid (the five dedicated landing pages, real art)
 *   → live platform stats (real /api/stats numbers, animated counters)
 *   → quick start steps → platform downloads → CTA → footer
 *
 * The five per-category pages themselves (#/category/<slug>) keep rendering
 * CategoryLanding with the package's full copy — this index links into them.
 *
 * Copy: self-contained trilingual L objects (same pattern as
 * category-landing.tsx) — NOT wired into the global i18n dictionaries.
 * Motion budget: whileInView+once everywhere, tiny float loops, nothing
 * background-positioned — built mobile-first like the rest of the app.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { motion, useInView } from 'framer-motion';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  BellRing,
  Building2,
  Clock,
  Menu,
  Play,
  Search,
  Sparkles,
  TicketCheck,
  Users,
  X,
  Activity,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { LanguageSwitcher } from '@/components/shared/language-switcher';
import { ThemeToggle } from '@/components/shared/theme-toggle';
import { DownloadSection } from '@/components/platform/download-section';
import { DownloadAppButton } from '@/components/platform/download-app-button';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { apiFetch } from '@/lib/api-fetch';
import { APP_VERSION } from '@/lib/version';
import { CATEGORY_LANDINGS, pick, type LandingLanguage } from './category-content';
import { CategoryMenuDropdown } from './category-menu';

const viewportOnce = { once: true, margin: '-60px' } as const;

/** Reveal wrapper — matches CategoryLanding's scroll-reveal. */
function Reveal({ children, delay = 0, className }: { children: React.ReactNode; delay?: number; className?: string }) {
  return (
    <motion.div
      className={className}
      initial={{ opacity: 0, y: 22 }}
      whileInView={{ opacity: 1, y: 0 }}
      viewport={viewportOnce}
      transition={{ duration: 0.55, delay, ease: [0.22, 1, 0.36, 1] }}
    >
      {children}
    </motion.div>
  );
}

/* ─── Self-contained trilingual copy ─────────────────────────────────────── */
const COPY = {
  badge: { ar: 'بلاصتي — صفحات الهبوط الجديدة', fr: 'BLASTI — les nouvelles pages d\u2019accueil', en: 'BLASTI — the new landing pages' },
  heroTitle: {
    ar: 'صفحات هبوط مخصصة… لكل صنف في الجزائر',
    fr: 'Des pages d\u2019accueil dédiées… pour chaque secteur en Algérie',
    en: 'Dedicated landing pages… for every field in Algeria',
  },
  heroSubtitle: {
    ar: 'ملف صفحات هبوط كاملة ومصممة لصناف الخمسة: الأطباء، العيادات، المحاماة، الحلاقة، والبنوك — نصوص دقيقة لكل مهنة، صور جاهزة، ومقاطع متحركة تشرح الفرق في يوم واحد.',
    fr: 'Un dossier complet de pages d\u2019accueil pour les cinq secteurs : médecins, cliniques, avocats, coiffeurs et banques — un vocabulaire précis, des visuels prêts et des vidéos qui montrent la différence en une journée.',
    en: 'A complete set of landing pages for the five fields: doctors, clinics, lawyers, barbers and banks — precise vocabulary for each trade, ready-made visuals and videos showing the difference in one day.',
  },
  ctaPrimary: { ar: 'أنشئ حساب مؤسستك الآن', fr: 'Créez le compte de votre institution', en: 'Create your organization account' },
  ctaSecondary: { ar: 'استكشف الأصناف', fr: 'Explorer les secteurs', en: 'Explore the categories' },
  trustChips: [
    { title: { ar: 'قلّة انتظار', fr: 'Moins d\u2019attente', en: 'Less waiting' }, text: { ar: 'الزبون يحضور عند اقتراب دوره', fr: 'Le client arrive quand son tour approche', en: 'Customers arrive as their turn nears' } },
    { title: { ar: 'شفافية تامة', fr: 'Transparence totale', en: 'Total transparency' }, text: { ar: 'لا معارك ولا خلافات على الدور', fr: 'Ni disputes ni favoritisme', en: 'No fights over turns' } },
    { title: { ar: 'دقيقة بالثانية', fr: 'Précis à la seconde', en: 'Minute by minute' }, text: { ar: 'تتبع الطابور لحظة بلحظة', fr: 'Suivez la file en direct', en: 'Track the queue live' } },
  ],
  storyBadge: { ar: 'قصة يوم واحد', fr: 'L\u2019histoire d\u2019une journée', en: 'A day\u2019s story' },
  storyTitle: {
    ar: 'يوم واحد… قبل بلاصتي وبعدها — بالصور والمتحركة',
    fr: 'Une journée… avant et après BLASTI — en images',
    en: 'One day… before and after BLASTI — in pictures',
  },
  storySub: {
    ar: 'خمسة مقاطع قصيرة — واحد لكل صنف — تُظهر كيف يتغير يوم كامل مع بلاصتي.',
    fr: 'Cinq courtes vidéos — une par secteur — qui montrent une journée transformée par BLASTI.',
    en: 'Five short clips — one per field — showing a whole day flipped by BLASTI.',
  },
  categoriesTitle: { ar: 'اختر صفحتك المخصصة', fr: 'Choisissez votre page dédiée', en: 'Choose your dedicated page' },
  categoriesSub: {
    ar: 'كل صنف له صفحة كاملة بمصطلحاته ومشاهده ومزاياه الخاصة.',
    fr: 'Chaque secteur a sa page complète avec ses termes, scènes et avantages.',
    en: 'Every field gets a full page with its own terms, scenes and features.',
  },
  openPage: { ar: 'افتح الصفحة', fr: 'Ouvrir la page', en: 'Open page' },
  statsTitle: { ar: 'منصة تعمل فعلاً', fr: 'Une plateforme qui tourne vraiment', en: 'A platform that actually runs' },
  stepsTitle: { ar: 'خطوات البدء السريع', fr: 'Démarrage rapide', en: 'Quick start' },
  ctaTitle: { ar: 'جاهز لتجربته؟', fr: 'Prêt à l\u2019essayer ?', en: 'Ready to try it?' },
  ctaSub: {
    ar: 'أنشئ حسابك المجاني أو حمّل التطبيق — وأنتقل إلى طابور يعمل من أجلك.',
    fr: 'Créez votre compte gratuit ou téléchargez l\u2019application — et laissez la file travailler pour vous.',
    en: 'Create your free account or download the app — and let the queue work for you.',
  },
  footerTagline: { ar: 'إدارة ذكية للطوابير — مصنوعة للجزائر', fr: 'Gestion intelligente des files — conçue pour l\u2019Algérie', en: 'Smart queue management — built for Algeria' },
  footerRights: { ar: 'جميع الحقوق محفوظة', fr: 'Tous droits réservés', en: 'All rights reserved' },
  home: { ar: 'الصفحة الرئيسية', fr: "Page d'accueil", en: 'Home page' },
} as const;

/* ─── Animated counter (ported from the classic landing) ─────────────────── */
function AnimatedCounter({ target, suffix = '' }: { target: number; suffix?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const isInView = useInView(ref, { once: true });
  const [display, setDisplay] = useState(0);

  useEffect(() => {
    if (!isInView) return;
    let start = 0;
    const duration = 2200;
    const startTime = performance.now();
    const ease = (t: number) => (t === 0 || t === 1 ? t : 1 - Math.pow(2, -10 * t));
    const step = (now: number) => {
      const progress = Math.min((now - startTime) / duration, 1);
      setDisplay(Math.round(ease(progress) * target));
      if (progress < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }, [isInView, target]);

  return (
    <span ref={ref} className="tabular-nums">
      {display.toLocaleString()}{suffix}
    </span>
  );
}

/* ─── Story video showcase ───────────────────────────────────────────────── */
function StoryShowcase({ lang }: { lang: LandingLanguage }) {
  const [active, setActive] = useState(0);
  const wrapRef = useRef<HTMLDivElement>(null);
  const inView = useInView(wrapRef, { margin: '-80px' });
  const cat = CATEGORY_LANDINGS[active] ?? CATEGORY_LANDINGS[0];

  return (
    <section className="px-4 py-16 md:py-20" aria-labelledby="story-title">
      <div className="max-w-5xl mx-auto" ref={wrapRef}>
        <Reveal className="text-center mb-7">
          <span className="inline-flex items-center gap-2 rounded-full bg-emerald-100 dark:bg-emerald-900/40 px-4 py-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-300 mb-4">
            <Play className="h-3.5 w-3.5" aria-hidden />
            {pick(COPY.storyBadge, lang)}
          </span>
          <h2 id="story-title" className="text-2xl md:text-3xl font-extrabold tracking-tight">
            {pick(COPY.storyTitle, lang)}
          </h2>
          <p className="mt-3 text-sm md:text-base text-muted-foreground max-w-2xl mx-auto leading-relaxed">
            {pick(COPY.storySub, lang)}
          </p>
        </Reveal>

        {/* Category chips */}
        <Reveal delay={0.1}>
          <div className="flex flex-wrap items-center justify-center gap-2 mb-6" role="tablist" aria-label={pick(COPY.storyBadge, lang)}>
            {CATEGORY_LANDINGS.map((c, i) => (
              <button
                key={c.slug}
                role="tab"
                aria-selected={i === active}
                onClick={() => setActive(i)}
                className={`inline-flex min-h-9 items-center gap-1.5 rounded-full px-3.5 text-xs font-bold transition-all ${
                  i === active
                    ? `bg-gradient-to-r ${c.accent.gradient} text-white shadow-md ${c.accent.shadow}`
                    : 'bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground'
                }`}
              >
                <span aria-hidden>{c.emoji}</span>
                {pick(c.name, lang)}
              </button>
            ))}
          </div>
        </Reveal>

        {/* Active video card */}
        <Reveal delay={0.15}>
          <motion.div
            key={cat.slug}
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.4, ease: [0.22, 1, 0.36, 1] }}
            className={`relative mx-auto max-w-3xl rounded-3xl border bg-card p-2.5 shadow-xl ${cat.accent.shadow} ${cat.accent.border}`}
          >
            <video
              src={cat.beforeAfter?.storyVideo}
              poster={cat.image}
              autoPlay={inView}
              muted
              loop
              playsInline
              preload="metadata"
              className="w-full aspect-[16/10] rounded-2xl object-cover bg-muted/40"
              aria-label={pick(cat.name, lang)}
            />
            <div className="pointer-events-none absolute bottom-5 start-5 rounded-xl bg-background/85 backdrop-blur px-3 py-2 border border-border/60 shadow-sm">
              <p className="text-[11px] font-bold leading-tight">
                <span aria-hidden className="me-1">{cat.emoji}</span>
                {pick(cat.name, lang)}
              </p>
              <p className="text-[10px] text-muted-foreground leading-tight">{pick(cat.menuHint, lang)}</p>
            </div>
          </motion.div>
        </Reveal>
      </div>
    </section>
  );
}

/* ─── The page ───────────────────────────────────────────────────────────── */
export function LandingNew() {
  const { t, lang: uiLang } = useLanguage();
  const setView = useAppStore((s) => s.setView);
  const lang: LandingLanguage = uiLang === 'en' || uiLang === 'fr' ? uiLang : 'ar';

  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [stats, setStats] = useState<{ totalAgencies: number; totalCustomers: number; totalReservations: number; activeQueues: number } | null>(null);

  useEffect(() => {
    const handleScroll = () => setScrolled(window.scrollY > 64);
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const res = await apiFetch('/api/stats');
        if (res.ok) setStats(await res.json());
      } catch {
        // honest zeros while the API is unreachable
      }
    })();
  }, []);

  const openCategory = useCallback((slug: string) => {
    setMobileMenuOpen(false);
    window.location.hash = `#/category/${slug}`;
    setView('category-landing');
  }, [setView]);

  const scrollToCategories = useCallback(() => {
    document.getElementById('categories')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const statItems = [
    { icon: Users, value: stats?.totalCustomers ?? 0, suffix: '+', label: t('landingStatActiveCustomers') as string },
    { icon: Building2, value: stats?.totalAgencies ?? 0, suffix: '+', label: t('landingStatInstitutions') as string },
    { icon: TicketCheck, value: stats?.totalReservations ?? 0, suffix: '+', label: t('landingStatTickets') as string },
    { icon: Activity, value: stats?.activeQueues ?? 0, suffix: '', label: t('landingStatActiveQueues') as string },
  ];

  const steps = [
    { icon: Search, title: t('step1') as string, desc: t('step1Desc') as string },
    { icon: TicketCheck, title: t('step2') as string, desc: t('step2Desc') as string },
    { icon: BellRing, title: t('step3') as string, desc: t('step3Desc') as string },
  ];

  return (
    <div className="min-h-dvh flex flex-col bg-background text-foreground overflow-x-hidden">
      {/* ─── Sticky header ─────────────────────────────────────────────── */}
      <header
        className={`sticky top-0 z-50 w-full px-4 py-3 flex items-center justify-between transition-all duration-300 ${
          scrolled ? 'bg-background/85 backdrop-blur-xl border-b border-border/60 shadow-sm' : 'bg-transparent'
        }`}
      >
        <button onClick={() => setView('landing')} className="flex items-center gap-2" aria-label="BLASTI">
          <span className="h-9 w-9 rounded-xl overflow-hidden shadow-md shadow-emerald-500/20">
            <img src="/logo.png" alt="BLASTI" width={36} height={36} className="h-full w-full object-contain" />
          </span>
          <span className="font-bold text-lg bg-gradient-to-r from-emerald-700 to-teal-600 dark:from-emerald-400 dark:to-teal-300 bg-clip-text text-transparent">
            BLASTI
          </span>
        </button>

        <div className="hidden md:flex items-center gap-1">
          <CategoryMenuDropdown
            lang={lang}
            label={t('categoriesNav') as string}
            hint={t('exploreCategories') as string}
            onPick={openCategory}
          />
          <button
            onClick={scrollToCategories}
            className="text-sm text-muted-foreground hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors px-2"
          >
            {pick(COPY.categoriesTitle, lang)}
          </button>
          <button
            onClick={() => document.getElementById('quick-start')?.scrollIntoView({ behavior: 'smooth' })}
            className="text-sm text-muted-foreground hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors px-2"
          >
            {pick(COPY.stepsTitle, lang)}
          </button>
        </div>

        <div className="flex items-center gap-1.5">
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
          <button
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className="md:hidden p-2 rounded-lg hover:bg-muted transition-colors"
            aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={mobileMenuOpen}
          >
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </header>

      {/* Mobile menu */}
      {mobileMenuOpen && (
        <motion.div
          initial={{ opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0 }}
          className="fixed top-[58px] start-0 end-0 z-40 bg-background/95 backdrop-blur-xl border-b border-border/60 shadow-md md:hidden"
        >
          <div className="p-4 space-y-2">
            {CATEGORY_LANDINGS.map((c) => (
              <button
                key={c.slug}
                onClick={() => openCategory(c.slug)}
                className="flex w-full items-center gap-3 rounded-xl p-2.5 text-start hover:bg-muted transition-colors"
              >
                <span className={`inline-flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br ${c.accent.gradient} text-base shadow-sm`} aria-hidden>
                  {c.emoji}
                </span>
                <span className="flex flex-col">
                  <span className="text-sm font-bold leading-tight">{pick(c.name, lang)}</span>
                  <span className="text-[11px] text-muted-foreground leading-tight">{pick(c.menuHint, lang)}</span>
                </span>
              </button>
            ))}
            <div className="pt-2 border-t border-border/60 flex items-center justify-between">
              <Button size="sm" onClick={() => setView('register')} className="bg-gradient-to-r from-emerald-600 to-teal-600 text-white font-bold">
                {pick(COPY.ctaPrimary, lang)}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setView('landing')} className="text-sm font-semibold text-muted-foreground hover:text-emerald-600 dark:hover:text-emerald-400">
                {pick(COPY.home, lang)}
              </Button>
            </div>
          </div>
        </motion.div>
      )}

      <main className="flex-1">
        {/* ─── Hero ─────────────────────────────────────────────────────── */}
        <section className="relative px-4 pt-12 pb-16 md:pt-16 md:pb-24 overflow-hidden">
          <div className="absolute inset-0 -z-10 bg-gradient-to-br from-emerald-50 via-teal-50 to-emerald-100 dark:from-gray-950 dark:via-gray-900 dark:to-emerald-950/30" aria-hidden />
          <div
            className="absolute inset-0 -z-10 opacity-[0.03] dark:opacity-[0.05] text-foreground"
            style={{ backgroundImage: 'radial-gradient(circle at 1px 1px, currentColor 1px, transparent 0)', backgroundSize: '30px 30px' }}
            aria-hidden
          />
          <motion.div
            className="absolute top-0 end-[10%] -z-10 h-72 w-72 rounded-full bg-emerald-200/40 dark:bg-emerald-800/15 blur-3xl"
            animate={{ y: [0, -14, 0] }}
            transition={{ duration: 9, repeat: Infinity, ease: 'easeInOut' }}
            aria-hidden
          />

          <div className="max-w-6xl mx-auto grid grid-cols-1 lg:grid-cols-2 gap-10 lg:gap-14 items-center">
            <div className="text-center lg:text-start order-2 lg:order-1">
              <Reveal>
                <span className="inline-flex items-center gap-2 rounded-full border border-emerald-200/70 dark:border-emerald-800/50 bg-white/70 dark:bg-gray-900/60 backdrop-blur px-3.5 py-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-300 shadow-sm">
                  <Sparkles className="h-3.5 w-3.5" aria-hidden />
                  {pick(COPY.badge, lang)}
                </span>
                <h1 className="mt-5 text-3xl md:text-5xl font-extrabold tracking-tight leading-[1.15]">
                  {pick(COPY.heroTitle, lang)}
                </h1>
                <p className="mt-5 text-base md:text-lg text-muted-foreground leading-relaxed max-w-2xl mx-auto lg:mx-0">
                  {pick(COPY.heroSubtitle, lang)}
                </p>
              </Reveal>

              <Reveal delay={0.15}>
                <div className="mt-7 flex flex-col sm:flex-row items-center justify-center lg:justify-start gap-3">
                  <Button
                    size="lg"
                    onClick={() => setView('register')}
                    className="min-h-12 w-full sm:w-auto px-6 text-base font-bold text-white bg-gradient-to-r from-emerald-600 to-teal-600 hover:opacity-95 shadow-lg shadow-emerald-500/30 rounded-xl"
                  >
                    <Sparkles className="h-5 w-5 me-2" aria-hidden />
                    {pick(COPY.ctaPrimary, lang)}
                  </Button>
                  <Button
                    size="lg"
                    variant="outline"
                    onClick={scrollToCategories}
                    className="min-h-12 w-full sm:w-auto px-6 text-base font-bold rounded-xl border-emerald-200/70 dark:border-emerald-800/50 hover:bg-muted"
                  >
                    {pick(COPY.ctaSecondary, lang)}
                    <ArrowDown className="h-5 w-5 ms-2" aria-hidden />
                  </Button>
                </div>
              </Reveal>

              <Reveal delay={0.25}>
                <div className="mt-7 grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                  {COPY.trustChips.map((chip) => (
                    <div key={chip.title.ar} className="rounded-2xl border border-border/60 bg-card/80 backdrop-blur px-3.5 py-2.5 text-start shadow-sm">
                      <p className="text-xs font-extrabold text-emerald-600 dark:text-emerald-400 leading-tight">{pick(chip.title, lang)}</p>
                      <p className="text-[11px] text-muted-foreground leading-tight mt-0.5">{pick(chip.text, lang)}</p>
                    </div>
                  ))}
                </div>
              </Reveal>
            </div>

            {/* Floating collage of the five category illustrations */}
            <Reveal delay={0.1} className="order-1 lg:order-2">
              <div className="relative mx-auto max-w-xl">
                <motion.span
                  animate={{ rotate: 360 }}
                  transition={{ duration: 40, repeat: Infinity, ease: 'linear' }}
                  className="absolute -inset-3 rounded-[2.25rem] border-2 border-dashed border-emerald-300/50 dark:border-emerald-700/30 opacity-60"
                  aria-hidden
                />
                <div className="relative rounded-3xl bg-gradient-to-br from-emerald-400/20 to-teal-500/10 p-2.5 shadow-2xl shadow-emerald-500/30">
                  <div className="grid grid-cols-2 gap-2.5">
                    {CATEGORY_LANDINGS.slice(0, 4).map((c, i) => (
                      <motion.button
                        key={c.slug}
                        onClick={() => openCategory(c.slug)}
                        whileHover={{ y: -4, scale: 1.02 }}
                        transition={{ type: 'spring', stiffness: 300, damping: 22 }}
                        className="relative overflow-hidden rounded-2xl border border-border/60 bg-card shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                        aria-label={pick(c.name, lang)}
                      >
                        <img
                          src={c.image}
                          alt={pick(c.name, lang)}
                          loading={i === 0 ? 'eager' : 'lazy'}
                          className="block w-full aspect-square object-cover"
                        />
                        <span className="absolute bottom-1.5 start-1.5 rounded-lg bg-background/85 backdrop-blur px-2 py-0.5 text-[10px] font-bold">
                          <span aria-hidden className="me-1">{c.emoji}</span>
                          {pick(c.name, lang)}
                        </span>
                      </motion.button>
                    ))}
                  </div>
                  {/* Fifth category floats over the grid seam */}
                  <motion.button
                    onClick={() => openCategory(CATEGORY_LANDINGS[4]?.slug ?? 'banks')}
                    whileHover={{ scale: 1.06 }}
                    className="absolute inset-0 m-auto h-[38%] w-[38%] overflow-hidden rounded-2xl border-2 border-background shadow-xl z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500"
                    aria-label={pick(CATEGORY_LANDINGS[4]?.name ?? { ar: '', fr: '', en: '' }, lang)}
                  >
                    <img
                      src={CATEGORY_LANDINGS[4]?.image}
                      alt={pick(CATEGORY_LANDINGS[4]?.name ?? { ar: '', fr: '', en: '' }, lang)}
                      loading="lazy"
                      className="block h-full w-full object-cover"
                    />
                  </motion.button>
                </div>
              </div>
            </Reveal>
          </div>
        </section>

        {/* ─── Story videos ─────────────────────────────────────────────── */}
        <StoryShowcase lang={lang} />

        {/* ─── Category pages grid ──────────────────────────────────────── */}
        <section id="categories" className="px-4 py-16 md:py-20 scroll-mt-16" aria-labelledby="categories-title">
          <div className="max-w-6xl mx-auto">
            <Reveal className="text-center mb-10">
              <h2 id="categories-title" className="text-2xl md:text-3xl font-extrabold tracking-tight">
                {pick(COPY.categoriesTitle, lang)}
              </h2>
              <p className="mt-3 text-sm md:text-base text-muted-foreground max-w-2xl mx-auto leading-relaxed">
                {pick(COPY.categoriesSub, lang)}
              </p>
            </Reveal>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {CATEGORY_LANDINGS.map((c, i) => (
                <Reveal key={c.slug} delay={i * 0.06}>
                  <motion.button
                    onClick={() => openCategory(c.slug)}
                    whileHover={{ y: -5 }}
                    transition={{ type: 'spring', stiffness: 300, damping: 24 }}
                    className={`group flex h-full w-full flex-col overflow-hidden rounded-3xl border bg-card text-start shadow-sm transition-shadow hover:shadow-xl ${c.accent.border} focus-visible:outline-none focus-visible:ring-2 ${c.accent.ring}`}
                  >
                    <div className="relative">
                      <img
                        src={c.image}
                        alt={pick(c.name, lang)}
                        loading="lazy"
                        className="block w-full aspect-[16/10] object-cover"
                      />
                      <span
                        className={`absolute top-3 start-3 inline-flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br ${c.accent.gradient} text-lg shadow-md ${c.accent.shadow}`}
                        aria-hidden
                      >
                        {c.emoji}
                      </span>
                    </div>
                    <div className="flex flex-1 flex-col p-4">
                      <h3 className="text-base font-extrabold leading-snug">{pick(c.name, lang)}</h3>
                      <p className="mt-1 text-xs text-muted-foreground leading-relaxed">{pick(c.menuHint, lang)}</p>
                      <span className={`mt-3 inline-flex items-center gap-1.5 text-xs font-bold ${c.accent.text}`}>
                        {pick(COPY.openPage, lang)}
                        {lang === 'ar' ? <ArrowLeft className="h-3.5 w-3.5" /> : <ArrowRight className="h-3.5 w-3.5" />}
                      </span>
                    </div>
                  </motion.button>
                </Reveal>
              ))}
            </div>
          </div>
        </section>

        {/* ─── Live stats ───────────────────────────────────────────────── */}
        <section className="px-4 pb-16" aria-label={pick(COPY.statsTitle, lang)}>
          <Reveal className="max-w-5xl mx-auto">
            <div className="rounded-3xl border border-emerald-200/70 dark:border-emerald-800/40 bg-gradient-to-br from-emerald-50 to-teal-50 dark:from-emerald-950/30 dark:to-teal-950/20 p-6">
              <p className="text-center text-xs font-bold uppercase tracking-widest text-emerald-700 dark:text-emerald-400 mb-5">
                {pick(COPY.statsTitle, lang)}
              </p>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-5">
                {statItems.map((s) => (
                  <div key={s.label} className="flex flex-col items-center text-center gap-1.5">
                    <span className="inline-flex h-10 w-10 items-center justify-center rounded-xl bg-white/80 dark:bg-gray-900/70 shadow-sm">
                      <s.icon className="h-5 w-5 text-emerald-600 dark:text-emerald-400" aria-hidden />
                    </span>
                    <p className="text-2xl font-extrabold leading-none">
                      <AnimatedCounter target={s.value} suffix={s.suffix} />
                    </p>
                    <p className="text-[11px] text-muted-foreground leading-tight">{s.label}</p>
                  </div>
                ))}
              </div>
            </div>
          </Reveal>
        </section>

        {/* ─── Quick start steps ────────────────────────────────────────── */}
        <section id="quick-start" className="px-4 pb-16 md:pb-20 scroll-mt-16" aria-labelledby="steps-title">
          <div className="max-w-5xl mx-auto">
            <Reveal className="text-center mb-9">
              <h2 id="steps-title" className="text-2xl md:text-3xl font-extrabold tracking-tight">
                {pick(COPY.stepsTitle, lang)}
              </h2>
            </Reveal>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {steps.map((s, i) => (
                <Reveal key={s.title} delay={i * 0.08}>
                  <div className="relative h-full rounded-3xl border border-border/60 bg-card p-5 shadow-sm">
                    <span className="absolute top-4 end-4 inline-flex h-7 w-7 items-center justify-center rounded-full bg-gradient-to-br from-emerald-600 to-teal-600 text-xs font-extrabold text-white shadow-md">
                      {i + 1}
                    </span>
                    <span className="inline-flex h-11 w-11 items-center justify-center rounded-2xl bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400">
                      <s.icon className="h-5 w-5" aria-hidden />
                    </span>
                    <h3 className="mt-3 text-base font-extrabold leading-snug">{s.title}</h3>
                    <p className="mt-1.5 text-sm text-muted-foreground leading-relaxed">{s.desc}</p>
                  </div>
                </Reveal>
              ))}
            </div>
          </div>
        </section>

        {/* ─── Platform downloads ───────────────────────────────────────── */}
        <DownloadSection />

        {/* ─── Final CTA ────────────────────────────────────────────────── */}
        <section className="px-4 pb-16">
          <Reveal className="max-w-4xl mx-auto">
            <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-emerald-600 via-emerald-500 to-teal-500 p-8 md:p-12 text-center text-white shadow-2xl shadow-emerald-500/30">
              <div className="absolute -top-10 -end-10 h-40 w-40 rounded-full bg-white/10" aria-hidden />
              <div className="absolute -bottom-12 -start-8 h-36 w-36 rounded-full bg-teal-300/20" aria-hidden />
              <h2 className="relative text-2xl md:text-3xl font-extrabold tracking-tight">{pick(COPY.ctaTitle, lang)}</h2>
              <p className="relative mt-3 text-sm md:text-base text-emerald-50/90 max-w-2xl mx-auto leading-relaxed">
                {pick(COPY.ctaSub, lang)}
              </p>
              <div className="relative mt-7 flex flex-col sm:flex-row items-center justify-center gap-3">
                <Button
                  size="lg"
                  onClick={() => setView('register')}
                  className="min-h-12 w-full sm:w-auto px-7 text-base font-bold bg-white text-emerald-700 hover:bg-emerald-50 shadow-lg rounded-xl"
                >
                  <Sparkles className="h-5 w-5 me-2" aria-hidden />
                  {pick(COPY.ctaPrimary, lang)}
                </Button>
                <Button
                  size="lg"
                  variant="outline"
                  onClick={() => setView('login')}
                  className="min-h-12 w-full sm:w-auto px-7 text-base font-bold rounded-xl border-white/40 bg-white/10 text-white hover:bg-white/20 hover:text-white"
                >
                  {t('login')}
                </Button>
              </div>
            </div>
          </Reveal>
        </section>
      </main>

      {/* ─── Footer (sticky bottom via mt-auto) ─────────────────────────── */}
      <footer className="mt-auto border-t border-border/60 bg-muted/30">
        <div className="max-w-6xl mx-auto px-4 py-8">
          <div className="flex flex-col md:flex-row items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <span className="h-8 w-8 rounded-lg overflow-hidden shadow-sm">
                <img src="/logo.png" alt="BLASTI" width={32} height={32} className="h-full w-full object-contain" />
              </span>
              <div className="text-start">
                <p className="text-sm font-bold">BLASTI <span className="font-normal text-muted-foreground">v{APP_VERSION}</span></p>
                <p className="text-[11px] text-muted-foreground">{pick(COPY.footerTagline, lang)}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap justify-center">
              <button
                onClick={() => setView('landing')}
                className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400 hover:underline"
              >
                {pick(COPY.home, lang)}
              </button>
              <span className="text-[11px] text-muted-foreground">
                © {new Date().getFullYear()} BLASTI — {pick(COPY.footerRights, lang)}
              </span>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
