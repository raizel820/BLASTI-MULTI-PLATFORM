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
 *     visual language: rounded-2xl, thin border, blurred surface, soft
 *     emerald shadow, compact accent-tile rows;
 *   • the panel's footer row is the ONLY door to the modern design showcase
 *     page (#/landing-new) — nothing else on the home page links there;
 *   • the mobile menu mirrors the exact same content and styling.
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
  DropdownMenuLabel,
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
        <nav className="hidden md:flex items-center gap-6" aria-label="Home">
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
              className="w-72 min-w-72 rounded-2xl border-border/60 bg-popover/95 backdrop-blur-xl p-1.5 shadow-xl shadow-emerald-900/5"
            >
              <DropdownMenuLabel className="px-2 py-1.5 text-[11px] font-bold uppercase tracking-widest text-muted-foreground/70">
                {pick(COPY.explore, lang)}
              </DropdownMenuLabel>
              <DropdownMenuSeparator className="my-1" />
              {CATEGORY_LANDINGS.map((cat) => (
                <DropdownMenuItem
                  key={cat.slug}
                  onClick={() => pickCategory(cat.slug)}
                  className="group flex cursor-pointer items-center gap-2.5 rounded-xl px-2 py-1.5 focus-visible:outline-none hover:bg-muted/60"
                >
                  <span
                    className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br ${cat.accent.gradient} text-[13px] shadow-sm ${cat.accent.shadow} transition-transform duration-200 group-hover:scale-105`}
                    aria-hidden
                  >
                    {cat.emoji}
                  </span>
                  <span className="flex min-w-0 flex-col">
                    <span className="truncate text-[13px] font-bold leading-tight">{pick(cat.name, lang)}</span>
                    <span className="truncate text-[10px] text-muted-foreground leading-tight">{pick(cat.menuHint, lang)}</span>
                  </span>
                  <span className="ms-auto shrink-0 text-muted-foreground opacity-0 transition-opacity duration-200 group-hover:opacity-100" aria-hidden>
                    {dirArrow}
                  </span>
                </DropdownMenuItem>
              ))}

              {/* ── The ONLY door to the modern design showcase page ── */}
              <DropdownMenuSeparator className="my-1" />
              <DropdownMenuItem
                onClick={openNewDesign}
                className="group flex cursor-pointer items-center gap-2.5 rounded-xl border border-emerald-200/60 dark:border-emerald-800/40 bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-950/40 dark:to-teal-950/30 px-2 py-2 focus-visible:outline-none hover:from-emerald-100 hover:to-teal-100 dark:hover:from-emerald-950/60 dark:hover:to-teal-950/50"
              >
                <span
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-sm shadow-emerald-500/30 transition-transform duration-200 group-hover:scale-105"
                  aria-hidden
                >
                  <Sparkles className="h-3.5 w-3.5" />
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-[13px] font-bold leading-tight text-emerald-700 dark:text-emerald-300">
                    {pick(COPY.newDesign, lang)}
                  </span>
                  <span className="truncate text-[10px] text-muted-foreground leading-tight">
                    {pick(COPY.newDesignHint, lang)}
                  </span>
                </span>
                <span className="ms-auto shrink-0 text-emerald-600 dark:text-emerald-400 opacity-0 transition-opacity duration-200 group-hover:opacity-100" aria-hidden>
                  {dirArrow}
                </span>
              </DropdownMenuItem>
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
            aria-label={mobileMenuOpen ? 'Close menu' : 'Open menu'}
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
            <nav className="flex flex-col p-4 gap-3" aria-label="Home mobile">
              <MobileRow onClick={() => scrollToSection('features')}>{learnMore}</MobileRow>

              {/* Categories group — same compact accent-tile rows */}
              <div className="py-1">
                <p className="text-[11px] font-bold uppercase tracking-widest text-muted-foreground/70 mb-2">
                  {pick(COPY.explore, lang)}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {CATEGORY_LANDINGS.map((cat) => (
                    <button
                      key={cat.slug}
                      onClick={() => pickCategory(cat.slug)}
                      className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-border/60 px-3 text-start text-sm font-semibold transition-all hover:bg-muted hover:shadow-sm"
                    >
                      <span
                        aria-hidden
                        className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br ${cat.accent.gradient} text-sm shadow-sm`}
                      >
                        {cat.emoji}
                      </span>
                      <span className="truncate">{pick(cat.name, lang)}</span>
                    </button>
                  ))}
                </div>
              </div>

              {/* The ONLY door to the modern design showcase page */}
              <button
                onClick={openNewDesign}
                className="flex min-h-11 items-center gap-2.5 rounded-xl border border-emerald-200/60 dark:border-emerald-800/40 bg-gradient-to-r from-emerald-50 to-teal-50 dark:from-emerald-950/40 dark:to-teal-950/30 px-3 text-start transition-all hover:from-emerald-100 hover:to-teal-100 dark:hover:from-emerald-950/60 dark:hover:to-teal-950/50"
              >
                <span
                  aria-hidden
                  className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-sm shadow-emerald-500/30"
                >
                  <Sparkles className="h-3.5 w-3.5" />
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate text-sm font-bold leading-tight text-emerald-700 dark:text-emerald-300">
                    {pick(COPY.newDesign, lang)}
                  </span>
                  <span className="truncate text-[11px] text-muted-foreground leading-tight">
                    {pick(COPY.newDesignHint, lang)}
                  </span>
                </span>
                <span className="ms-auto shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden>
                  {dirArrow}
                </span>
              </button>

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
