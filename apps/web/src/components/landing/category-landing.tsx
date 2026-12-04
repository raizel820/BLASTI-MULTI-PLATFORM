'use client';

/**
 * CategoryLanding — dedicated marketing landing page per category (0.6.148).
 * ─────────────────────────────────────────────────────────────────────────────
 * Public, hash-routed view (#/category/<slug>) reached from the homepage
 * header "Categories" dropdown and the "other categories" chips. Each page
 * is fully driven by its CategoryLandingDef (see category-content.ts):
 *
 *   sticky mini-header → animated hero → stat strip → "sound familiar?"
 *   pain cards → benefits grid → 3-step timeline → fun fact + quote →
 *   other categories → final CTA → footer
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
  ChevronDown,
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

        {/* ─── Pain points ──────────────────────────────────────────────── */}
        <section className="px-4 pb-20">
          <div className="max-w-5xl mx-auto">
            <Reveal className="text-center mb-10">
              <h2 className="text-2xl md:text-3xl font-extrabold tracking-tight">{t('categoryPainTitle')}</h2>
              <p className="mt-2 text-sm md:text-base text-muted-foreground">{t('categoryPainSub')}</p>
            </Reveal>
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
