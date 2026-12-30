'use client';

/**
 * AppHeader — the modern top bar for the agency/admin shell (0.6.131).
 *
 * Replaces the inline header block that used to live in app/page.tsx.
 * One component = one design language for BOTH account types on every
 * platform (web browser, Electron desktop, Capacitor mobile):
 *
 *   ┌───────────────────────────────────────────────────────────────────────┐
 *   │ [☰] [◉ logo BLASTI]        [● live] │ 🔔 ⟦platforms⟧ 🌐 ☾ [◍ user ▾] │
 *   └───────────────────────────────────────────────────────────────────────┘
 *
 * Design tokens (shared with NotificationBell / NotificationCenter):
 *   - sticky glass bar (backdrop-blur + bg-background/80) with a hairline
 *     gradient bottom edge instead of a flat border
 *   - rounded-2xl control tiles, consistent h-10 touch targets
 *   - brand chip with the real app logo (hidden ≥ lg where the sidebar
 *     already carries the brand block)
 *   - the controls strip scrolls (never page-wide overflow — Task 54-b)
 *   - safe-area notch offset preserved (0.6.51)
 *
 * 0.6.131 — the header now OWNS IDENTITY: a spring avatar menu with the
 * signed-in name, @username, role badge, agency chip and sign-out (mirrors
 * the sidebar footer identity block so the same contract exists on both
 * surfaces; admin gets the ShieldCheck fallback like its sidebar).
 *
 * Everything functional is IDENTICAL to the previous header: same children,
 * same one-bell rule (agency/admin get exactly one rich NotificationCenter).
 */

import { Suspense } from 'react';
import { motion } from 'framer-motion';
import { Menu, ChevronDown, LogOut, Building2, ShieldCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PlatformSwitcher } from '@/components/shared/platform-switcher';
import { PlatformBadge } from '@/components/shared/platform-badge';
import { LanguageSwitcher } from '@/components/shared/language-switcher';
import { ThemeToggle } from '@/components/shared/theme-toggle';
import { BlastiSkeletonCompact } from '@/components/shared/blasti-skeleton';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { useAvatarSrc } from '@/lib/avatar-src';
import { lazyNamed } from '@/lib/lazy-view';

// Code-split: the rich slide-out panel stays lazy (same as the previous
// inline header in page.tsx — bundle size parity).
const NotificationCenter = lazyNamed(
  () => import('@/components/shared/NotificationCenter'),
  'NotificationCenter',
);

export interface AppHeaderProps {
  /** Opens the sidebar drawer (mobile/tablet — lg:hidden button) */
  onMenu: () => void;
  /** Passed to NotificationCenter → realtime room join */
  userId?: string;
}

export function AppHeader({ onMenu, userId }: AppHeaderProps) {
  const user = useAppStore((s) => s.user);
  const logout = useAppStore((s) => s.logout);
  const { t, lang } = useLanguage();
  const { src: avatarSrc, handleError: onAvatarError } = useAvatarSrc(user?.avatarUrl);

  const isAdminRole = user?.role === 'SUPER_ADMIN';
  const roleText = isAdminRole
    ? t('superAdmin')
    : user?.role === 'AGENCY_OWNER'
      ? t('agencyOwner')
      : t('agencyStaff');

  // Agency display name follows the active language (ar/fr/en) — same rule
  // as the agency dashboards' localized agency chip.
  const agencyName = user?.agencyName
    ? (lang === 'ar' ? user.agencyNameAr || user.agencyName
      : lang === 'fr' ? user.agencyNameFr || user.agencyName
        : user.agencyName)
    : null;

  const initials = (user?.fullName || user?.username || 'B').charAt(0).toUpperCase();

  return (
    <motion.header
      initial={{ y: -12, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
      className="sticky top-[env(safe-area-inset-top,0px)] z-30 h-14 md:h-16 bg-background/80 dark:bg-background/75 backdrop-blur-xl supports-[backdrop-filter]:bg-background/65 border-b border-border/60 shadow-[0_1px_0_0_rgba(16,185,129,0.06)] flex items-center px-3 md:px-4 overflow-x-clip"
    >
      <div className="flex h-full w-full items-center gap-2">
        {/* Menu (mobile/tablet) */}
        <Button
          variant="ghost"
          size="icon"
          className="lg:hidden h-10 w-10 flex-shrink-0 rounded-2xl hover:bg-muted/70"
          onClick={onMenu}
          aria-label={t('menu')}
        >
          <Menu className="h-5 w-5" />
        </Button>

        {/* Brand chip — visible while the sidebar (with the full brand
            block) is hidden; ≥lg the sidebar owns the brand. */}
        <div className="lg:hidden flex items-center gap-1.5 flex-shrink-0 select-none">
          <span className="relative h-8 w-8 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 p-[3px] shadow-md shadow-emerald-500/20">
            <img
              src="/logo.png"
              alt="BLASTI"
              className="h-full w-full rounded-[9px] bg-background object-cover"
              draggable={false}
            />
          </span>
          {/* Brand text hides below 380px so the controls strip always fits
              without scrolling (0.6.143 header scroll fix). */}
          <span className="max-[379px]:hidden text-[15px] font-extrabold tracking-tight bg-gradient-to-r from-emerald-600 to-teal-600 dark:from-emerald-400 dark:to-teal-400 bg-clip-text text-transparent">
            BLASTI
          </span>
        </div>

        {/* Controls strip — ms-auto. 0.6.143: the strip no longer scrolls.
            The overflow-x-auto here used to let Radix's focus management
            scroll the whole header sideways whenever a dropdown opened
            (the "Platform Admin" menu, the language menu…) — the strip
            jumped and the bell/dot slid out of view. Every control now
            fits down to 320px (the connection chip was removed — same
            field report), and any hypothetical overflow is clipped by the
            header's overflow-x-clip instead of becoming a scrollbar. */}
        <div className="flex items-center gap-1 md:gap-1.5 lg:gap-2 ms-auto min-w-0 max-w-[calc(100vw-8rem)]">
          {/* One-bell rule (field report): agency/admin get exactly ONE bell —
              the rich NotificationCenter slide-out panel. */}
          <Suspense fallback={<BlastiSkeletonCompact />}>
            <NotificationCenter userId={userId} />
          </Suspense>

          <PlatformSwitcher />
          <PlatformBadge />
          <LanguageSwitcher />
          <ThemeToggle />

          <span className="flex-shrink-0 h-5 w-px bg-border/70" aria-hidden="true" />

          {/* 0.6.131 — identity menu: the top bar owns who is signed in
              (spring tile + avatar, gradient dropdown with role badge and
              sign-out; mirrors the sidebar footer block). */}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <motion.button
                type="button"
                whileTap={{ scale: 0.94 }}
                whileHover={{ scale: 1.03 }}
                transition={{ type: 'spring', stiffness: 380, damping: 22 }}
                aria-label={user?.fullName || user?.username || 'account'}
                className="group flex-shrink-0 inline-flex items-center gap-2 h-10 rounded-2xl ps-1 pe-1.5 md:pe-2.5 border border-transparent bg-muted/40 hover:border-emerald-200/70 hover:bg-emerald-50 dark:hover:border-emerald-800/50 dark:hover:bg-emerald-900/20 transition-[background-color,border-color,box-shadow] duration-200"
              >
                {/* Avatar (initial / shield fallback + online dot) */}
                <span className="relative h-7 w-7 rounded-full bg-gradient-to-br from-emerald-100 to-teal-100 dark:from-emerald-900/40 dark:to-teal-900/30 flex items-center justify-center overflow-hidden ring-2 ring-emerald-200/60 dark:ring-emerald-800/40">
                  {avatarSrc ? (
                    <img
                      key={avatarSrc}
                      src={avatarSrc}
                      alt={user?.fullName || user?.username || 'avatar'}
                      width={28}
                      height={28}
                      className="h-full w-full object-cover"
                      onError={onAvatarError}
                      draggable={false}
                    />
                  ) : isAdminRole ? (
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  ) : (
                    <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-400">
                      {initials}
                    </span>
                  )}
                  <span className="absolute -bottom-px -end-px h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-background" />
                </span>
                <span className="hidden md:flex flex-col items-start leading-none">
                  <span className="text-[12px] font-semibold text-foreground max-w-[140px] truncate">
                    {user?.fullName || user?.username}
                  </span>
                </span>
                <ChevronDown className="hidden md:block h-3.5 w-3.5 text-muted-foreground transition-transform duration-200 group-data-[state=open]:rotate-180" />
              </motion.button>
            </DropdownMenuTrigger>

            <DropdownMenuContent
              align="end"
              sideOffset={10}
              className="w-64 rounded-2xl border-border/60 shadow-xl shadow-emerald-500/10 overflow-hidden p-0"
            >
              {/* Identity header — soft gradient wash, mirrors the panel */}
              <div className="relative px-4 pt-4 pb-3">
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-emerald-500/10 via-teal-500/5 to-transparent dark:from-emerald-500/10 dark:via-teal-500/5" aria-hidden="true" />
                <div className="relative flex items-center gap-3 min-w-0">
                  <div className="relative h-11 w-11 rounded-full bg-gradient-to-br from-emerald-100 to-teal-100 dark:from-emerald-900/40 dark:to-teal-900/30 flex items-center justify-center overflow-hidden ring-2 ring-emerald-200/60 dark:ring-emerald-800/40 flex-shrink-0">
                    {avatarSrc ? (
                      <img
                        key={avatarSrc}
                        src={avatarSrc}
                        alt={user?.fullName || user?.username || 'avatar'}
                        width={44}
                        height={44}
                        className="h-full w-full object-cover"
                        onError={onAvatarError}
                        draggable={false}
                      />
                    ) : isAdminRole ? (
                      <ShieldCheck className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                    ) : (
                      <span className="text-sm font-bold text-emerald-700 dark:text-emerald-400">
                        {initials}
                      </span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className="text-sm font-bold text-foreground truncate">
                      {user?.fullName || user?.username}
                    </p>
                    <p className="text-[11px] text-muted-foreground truncate" dir="ltr">
                      @{user?.username}
                    </p>
                  </div>
                </div>
                <span className="relative mt-2.5 inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-600 dark:text-emerald-400">
                  <ShieldCheck className="h-3 w-3" />
                  {roleText}
                </span>
              </div>

              {/* Agency chip (owners/staff only) */}
              {agencyName && (
                <>
                  <DropdownMenuSeparator className="my-0" />
                  <div className="flex items-center gap-2.5 px-4 py-2.5 text-xs text-muted-foreground">
                    <Building2 className="h-3.5 w-3.5 text-emerald-500 flex-shrink-0" />
                    <span className="truncate">{agencyName}</span>
                  </div>
                </>
              )}

              <DropdownMenuSeparator className="my-0" />
              <DropdownMenuItem
                onSelect={() => logout()}
                className="gap-2.5 rounded-none py-2.5 text-sm text-red-600 dark:text-red-400 focus:text-red-600 dark:focus:text-red-400 focus:bg-red-50 dark:focus:bg-red-900/20 cursor-pointer"
              >
                <LogOut className="h-4 w-4" />
                {t('logout')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </motion.header>
  );
}
