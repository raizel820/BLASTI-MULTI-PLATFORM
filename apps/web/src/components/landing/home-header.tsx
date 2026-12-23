'use client';

/**
 * HomeHeader (0.6.159) — the home page header AND its dropdown lists as ONE
 * component.
 * ─────────────────────────────────────────────────────────────────────────────
 * Why a dedicated component: the header used to be assembled from separate
 * objects bolted onto the bar (a standalone CategoryMenuDropdown with its own
 * trigger chrome, a version switcher, ad-hoc mobile menus) — each piece
 * looked and animated slightly differently. This component owns the ENTIRE
 * header surface so everything shares one art style and theme:
 *
 *   • the sticky bar (logo · nav links · utility cluster · CTAs) with the
 *     app's glass/blur treatment and emerald→teal brand gradient;
 *   • ONE "Explore" dropdown designed INTO the header — the trigger is a
 *     plain nav-row text button (identical styling to the neighboring nav
 *     links, no pill/chrome of its own) and the panel continues the same
 *     visual language. 0.6.160 — the panel is a CARD-GRID mega-menu (user's
 *     mockup): a header row (pulsing dot + activity label + featured badge),
 *     ONE highlighted featured card and a 2-column grid of category cards
 *     (gradient icon tile + bold title + hint) — rounded-3xl glass surface,
 *     thin borders, emerald→teal accents, soft emerald shadow;
 *   • the featured card is the ONLY door to the modern design showcase page
 *     (#/landing-new) — nothing else on the home page links there;
 *   • the mobile menu mirrors the EXACT same card grid via shared builders.
 *
 * Self-contained: scroll tracking (hysteresis-guarded, like the home page),
 * mobile menu state, section scrolling and the t() labels all live here —
 * the parent passes only the navigation callbacks.
 */

import { useEffect, useState, useCallback } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  Menu,
  Sparkles,
  X,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Button } from '@/components/ui/button';
import { LanguageSwitcher } from '@/components/shared/language-switcher';
import { ThemeToggle } from '@/components/shared/theme-toggle';
import { DownloadAppButton } from '@/components/platform/download-app-button';
import { CATEGORY_LANDINGS, pick, type LandingLanguage } from './category-content';
import { useLanguage } from '@/hooks/use-language';
import { type TranslationKeys } from '@/i18n';

/** Component-scoped trilingual micro-copy (same pattern as the landing COPY maps). */
const COPY = {
  explore: {
    ar: 'استكشف الأقسام',
    en: 'Explore categories',
    fr: 'Explorer les catégories',
  },
  newDesign: {
    ar: 'التصميم العصري',
    en: 'Modern design',
    fr: 'Design moderne',
  },
  newDesignHint: {
    ar: 'واجهة BLASTI الجديدة بالكامل',
    en: "BLASTI's fresh new interface",
    fr: 'La nouvelle interface de BLASTI',
  },
} as const;

export function HomeHeader({
  lang,
  onPickCategory,
  onOpenNewDesign,
  onLogin,
}: {
  /** Landing language (ar/en/fr) for the category-content picks. */
  lang: LandingLanguage;
  /** Open a per-category landing page (#/category/<slug>). */
  onPickCategory: (slug: string) => void;
  /** Navigate to the modern design showcase page — the ONLY entry point. */
  onOpenNewDesign: () => void;
  /** Open the login view. */
  onLogin: () => void;
}) {
  const [scrolled, setScrolled] = useState(false);
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { t } = useLanguage();

  const learnMore = t('learnMore' as TranslationKeys) as string;
  const howItWorks = t('howItWorks' as TranslationKeys) as string;
  const testimonials = t('testimonialsTitle' as TranslationKeys) as string;
  const login = t('login' as TranslationKeys) as string;
  const categoriesNav = t('categoriesNav' as TranslationKeys) as string;
  // 0.6.160 — card-grid mega-menu chrome (panel header label + featured badge)
  const explorePanelLabel = t('explorePanelLabel' as TranslationKeys) as string;
  const explorePanelBadge = t('explorePanelBadge' as TranslationKeys) as string;
  const exploreNewDesignHint = t('exploreNewDesignHint' as TranslationKeys) as string;

  // Sticky style flip with the same hysteresis the home page uses (the mobile
  // URL bar collapses/expands while scrolling — a single threshold flickers).
  useEffect(() => {
    const handleScroll = () => {
      const y = window.scrollY;
      setScrolled((prev) => (y > 64 ? true : y < 40 ? false : prev));
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  const closeMobileMenu = useCallback(() => setMobileMenuOpen(false), []);

  const scrollToSection = useCallback((id: string) => {
    closeMobileMenu();
    document.getElementById(id)?.scrollIntoView({ behavior: 'smooth' });
  }, [closeMobileMenu]);

  const pickCategory = useCallback((slug: string) => {
    closeMobileMenu();
    onPickCategory(slug);
  }, [closeMobileMenu, onPickCategory]);

  const openNewDesign = useCallback(() => {
    closeMobileMenu();
    onOpenNewDesign();
  }, [closeMobileMenu, onOpenNewDesign]);

  const dirArrow = lang === 'ar'
    ? <ArrowLeft className="h-3.5 w-3.5" aria-hidden />
    : <ArrowRight className="h-3.5 w-3.5" aria-hidden />;

  // ── 0.6.160 — CARD-GRID mega-menu pieces (design reference: the user's
  //    mockup) ── a wide panel with a header row (dot + label, featured
  //    badge), one HIGHLIGHTED featured card and a 2-column grid of category
  //    cards: gradient icon tile + bold title + one-line hint. The desktop
  //    panel and the mobile sheet render the SAME builders → one art style.

  /** The featured card — the ONLY door to the modern design showcase page. */
  const featuredCard = (
    <div className="group relative flex cursor-pointer items-center gap-3 rounded-2xl border border-emerald-400/70 dark:border-emerald-600/60 bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-950/50 dark:to-teal-950/30 p-3 transition-all duration-200 hover:shadow-md hover:shadow-emerald-500/10 hover:border-emerald-500 dark:hover:border-emerald-500/70">
      <span
        aria-hidden
        className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-md shadow-emerald-500/30 transition-transform duration-200 group-hover:scale-105"
      >
        <Sparkles className="h-[18px] w-[18px]" />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-[13px] font-bold leading-tight text-emerald-700 dark:text-emerald-300">
          {pick(COPY.newDesign, lang)}
        </span>
        <span className="line-clamp-1 text-[11px] text-muted-foreground leading-snug">
          {exploreNewDesignHint || pick(COPY.newDesignHint, lang)}
        </span>
      </span>
      <span className="ms-auto shrink-0 text-emerald-600 dark:text-emerald-400 transition-transform duration-200 group-hover:translate-x-0.5 rtl:group-hover:-translate-x-0.5" aria-hidden>
        {dirArrow}
      </span>
    </div>
  );

  /** One category card of the grid (icon tile + title + hint + hover arrow). */
  const categoryCard = (cat: (typeof CATEGORY_LANDINGS)[number]) => (
    <div className="group flex cursor-pointer items-center gap-3 rounded-2xl border border-border/60 bg-card/60 p-3 transition-all duration-200 hover:bg-muted/40 hover:border-emerald-300/70 dark:hover:border-emerald-700/60 hover:shadow-sm">
      <span
        aria-hidden
        className={`inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br ${cat.accent.gradient} text-white shadow-md ${cat.accent.shadow} transition-transform duration-200 group-hover:scale-105`}
      >
        <cat.icon className="h-[18px] w-[18px]" />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="truncate text-[13px] font-bold leading-tight">{pick(cat.name, lang)}</span>
        <span className="line-clamp-2 text-[11px] text-muted-foreground leading-snug">
          {pick(cat.menuHint, lang)}
        </span>
      </span>
      <span className="ms-auto shrink-0 text-muted-foreground opacity-0 transition-opacity duration-200 group-hover:opacity-100" aria-hidden>
        {dirArrow}
      </span>
    </div>
  );

  /** Panel header row: dot + activity label (start) · featured badge (end). */
  const panelHeader = (
    <div className="flex items-center justify-between gap-3 px-1 pb-2">
      <span className="flex items-center gap-2 text-[13px] font-bold">
        <span className="relative flex h-2 w-2" aria-hidden>
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-60" />
          <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
        </span>
        {explorePanelLabel}
      </span>
      <span
        className="rounded-full border border-emerald-300/70 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-bold text-emerald-600 dark:border-emerald-700/60 dark:text-emerald-400"
        aria-hidden
      >
        {explorePanelBadge}
      </span>
    </div>
  );

  return (
    <>
      {/* ─── Sticky header bar ─────────────────────────────────────────── */}
      <header
        className={`w-full px-4 py-3 flex items-center justify-between sticky top-0 z-50 transition-all duration-300 ${
          scrolled
            ? 'bg-white/80 dark:bg-gray-950/80 backdrop-blur-xl shadow-sm border-b border-border/40'
            : 'bg-transparent'
        }`}
      >
        {/* Logo + wordmark — scrolls back to the hero */}
        <button
          onClick={() => scrollToSection('hero')}
          className="flex items-center gap-2"
          aria-label="BLASTI"
        >
          <motion.span
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            transition={{ duration: 0.6, delay: 0.1, ease: 'easeInOut' }}
            className="h-10 w-10 rounded-2xl overflow-hidden shadow-lg shadow-emerald-500/25 inline-block"
          >
            <img src="/logo.png" alt="BLASTI" width={48} height={48} className="h-full w-full object-contain" />
          </motion.span>
          <span className="font-bold text-lg bg-gradient-to-r from-emerald-700 to-teal-600 dark:from-emerald-400 dark:to-teal-300 bg-clip-text text-transparent">
            BLASTI
          </span>
        </button>

        {/* Desktop navigation — the Explore dropdown trigger is styled EXACTLY
            like the neighboring nav links (one seamless row, no separate
            object chrome). */}
        <nav className="hidden md:flex items-center gap-6" aria-label={lang === 'ar' ? 'التنقل الرئيسي' : lang === 'fr' ? 'Navigation principale' : 'Home'}>
          <NavTextButton onClick={() => scrollToSection('features')}>{learnMore}</NavTextButton>

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 rounded-md px-0.5 py-0.5"
                aria-label={categoriesNav}
              >
                {categoriesNav}
                <ChevronDown className="h-3.5 w-3.5 opacity-70" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="center"
              sideOffset={10}
              className="w-[540px] max-w-[calc(100vw-2rem)] rounded-3xl border-border/60 bg-popover/95 backdrop-blur-xl p-3 shadow-2xl shadow-emerald-900/10"
            >
              {/*
                0.6.160 — CARD-GRID mega-menu (user mockup): header row with the
                pulsing activity label + featured badge, the HIGHLIGHTED
                featured card first (the ONLY door to the modern design
                showcase page), then the category cards in a 2-column grid.
                Same art style as the bar: rounded-3xl glass surface, thin
                borders, emerald→teal accent tiles, soft emerald shadow.
              */}
              {panelHeader}
              <DropdownMenuSeparator className="mb-2.5" />
              <DropdownMenuItem
                onClick={openNewDesign}
                className="cursor-pointer rounded-none bg-transparent p-0 focus-visible:outline-none focus-visible:bg-transparent"
                asChild
              >
                {featuredCard}
              </DropdownMenuItem>
              <div className="mt-2.5 grid grid-cols-2 gap-2.5">
                {CATEGORY_LANDINGS.map((cat) => (
                  <DropdownMenuItem
                    key={cat.slug}
                    onClick={() => pickCategory(cat.slug)}
                    className="cursor-pointer rounded-none bg-transparent p-0 focus-visible:outline-none focus-visible:bg-transparent"
                    asChild
                  >
                    {categoryCard(cat)}
                  </DropdownMenuItem>
                ))}
              </div>
            </DropdownMenuContent>
          </DropdownMenu>

          <NavTextButton onClick={() => scrollToSection('how-it-works')}>{howItWorks}</NavTextButton>
          <NavTextButton onClick={() => scrollToSection('testimonials')}>{testimonials}</NavTextButton>
        </nav>

        {/* Utility cluster */}
        <div className="flex items-center gap-1">
          <LanguageSwitcher />
          <ThemeToggle />
          {/* Login + Download pair on md+ — the download button opens the
              real-installer OS picker (windows/mac/linux + android release/
              debug + ios). Icon-only variant on phones. */}
          <div className="hidden md:flex items-center gap-1.5 ms-1">
            <Button
              variant="ghost"
              size="sm"
              className="h-9 px-3 text-sm font-semibold text-emerald-700 dark:text-emerald-300 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
              onClick={onLogin}
            >
              {login}
            </Button>
            <DownloadAppButton tone="solid" size="sm" />
          </div>
          {/* Phones: icon-only download in the header (login stays in the hero) */}
          <div className="md:hidden ms-1">
            <DownloadAppButton tone="solid" size="sm" iconOnly />
          </div>
          {/* Mobile hamburger menu button */}
          <button
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className="md:hidden ms-1 p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            aria-label={
              lang === 'ar'
                ? (mobileMenuOpen ? 'إغلاق القائمة' : 'فتح القائمة')
                : lang === 'fr'
                  ? (mobileMenuOpen ? 'Fermer le menu' : 'Ouvrir le menu')
                  : (mobileMenuOpen ? 'Close menu' : 'Open menu')
            }
            aria-expanded={mobileMenuOpen}
          >
            {mobileMenuOpen ? <X className="h-5 w-5" /> : <Menu className="h-5 w-5" />}
          </button>
        </div>
      </header>

      {/* ─── Mobile menu — same content, same art style ──────────────────── */}
      <AnimatePresence>
        {mobileMenuOpen && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.2 }}
            className="fixed top-[56px] start-0 end-0 z-40 bg-white/95 dark:bg-gray-950/95 backdrop-blur-xl shadow-md border-b border-border/40 md:hidden"
          >
            <nav className="flex flex-col p-4 gap-3" aria-label={lang === 'ar' ? 'قائمة الجوال' : lang === 'fr' ? 'Menu mobile' : 'Home mobile'}>
              <MobileRow onClick={() => scrollToSection('features')}>{learnMore}</MobileRow>

              {/* 0.6.160 — categories mega-menu (same card-grid design as the
                  desktop panel: header row, featured card, 2-col cards) */}
              <div className="py-1">
                {panelHeader}
                <button
                  onClick={openNewDesign}
                  className="block w-full text-start"
                  aria-label={pick(COPY.newDesign, lang)}
                >
                  {featuredCard}
                </button>
                <div className="mt-2.5 grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {CATEGORY_LANDINGS.map((cat) => (
                    <button
                      key={cat.slug}
                      onClick={() => pickCategory(cat.slug)}
                      className="block w-full text-start"
                      aria-label={pick(cat.name, lang)}
                    >
                      {categoryCard(cat)}
                    </button>
                  ))}
                </div>
              </div>

              <MobileRow onClick={() => scrollToSection('how-it-works')}>{howItWorks}</MobileRow>
              <MobileRow onClick={() => scrollToSection('testimonials')}>{testimonials}</MobileRow>
            </nav>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
}

/** A desktop nav text link — the shared styling every header nav row uses. */
function NavTextButton({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className="text-sm text-muted-foreground hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors"
    >
      {children}
    </button>
  );
}

/** A mobile menu row — same styling for every text entry. */
function MobileRow({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      onClick={onClick}
      className="text-sm text-muted-foreground hover:text-emerald-600 dark:hover:text-emerald-400 transition-colors text-start py-2"
    >
      {children}
    </button>
  );
}
