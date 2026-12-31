'use client'

/**
 * Task 79-a — CustomerNavigation v2 (Design System v2 rebuild).
 *
 * THE single notification bell for the customer platform lives here.
 * (Bug the rebuild fixes: bells used to exist in the top chrome strip in
 * page.tsx, in the home header and in the More trigger badge — 3-4 at once.)
 *
 * Platform-adaptive structure preserved:
 *  - Electron/desktop-web → CustomerTopTabBar: brand mark + nav tabs, right
 *    side = ONE bell (unread badge) + ConnectionDot + LanguageSwitcher +
 *    ThemeToggle, then a compact "More" menu (favorites/analytics/support/
 *    settings + platform switcher + logout).
 *  - Mobile (Capacitor + phone browsers) → slim top strip (avatar/initials +
 *    greeting + bell + theme) and a 5-item bottom nav whose More sheet keeps
 *    the full grouped list (favorites, notifications, analytics, support,
 *    settings, language, platform, logout).
 *
 * Unread-count polling logic is byte-identical to the pre-rebuild version:
 * GET /api/notifications?userId=…&unreadOnly=true every 30s + refetch on the
 * `blasti:notifications-read` window event.
 */

import { apiFetch } from '@/lib/api-fetch';

import { useEffect, useState } from 'react';
import { useAppStore, type ViewName } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { type TranslationKeys } from '@/i18n';
import { useAvatarSrc } from '@/lib/avatar-src';
import { usePlatform } from '@/hooks/use-platform';
import { nativeBridge } from '@/lib/native-bridge';
import { useAppUpdateStore } from '@/store/use-app-update-store';
import { SERVER_APP_UPDATES_ENABLED } from '@/lib/app-edition';
import { runManualUpdateCheck } from '@/components/shared/app-update-manager';
import { LanguageSwitcher } from '@/components/shared/language-switcher';
import { ThemeToggle } from '@/components/shared/theme-toggle';
import { PlatformSwitcher } from '@/components/shared/platform-switcher';
// 0.6.131 — the shared modern bell trigger (one design language for every
// account type + platform).
import { NotificationBell } from '@/components/shared/notification-bell';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from '@/components/ui/sheet';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  Home as HomeIcon,
  TicketCheck,
  CalendarDays,
  User,
  MoreHorizontal,
  Bell,
  Heart,
  Settings2,
  LogOut,
  BarChart3,
  LifeBuoy,
  Search,
  RefreshCw,
} from 'lucide-react';
import { motion } from 'framer-motion';

// ─── Shared Types ─────────────────────────────────────────────────────────────

interface NavItem {
  view: 'customer-home' | 'customer-queue' | 'customer-history' | 'customer-profile' | 'customer-search';
  icon: typeof HomeIcon;
  label: string;
}

interface MoreView {
  view: 'customer-favorites' | 'customer-notifications' | 'customer-settings' | 'customer-analytics' | 'customer-support';
  icon: typeof Heart;
  label: string;
}

interface NavUser {
  avatarUrl?: string;
  fullName?: string;
  username?: string;
}

// ─── Haptic Helper ────────────────────────────────────────────────────────────

function triggerHaptic() {
  try {
    nativeBridge.vibrate(10);
  } catch {
    // silent fallback
  }
}

// ─── Brand mark ───────────────────────────────────────────────────────────────

function BrandMark({ compact = false }: { compact?: boolean }) {
  // 0.6.131 — same brand treatment as the agency/admin AppHeader: real logo
  // in a gradient ring + gradient wordmark (one brand language everywhere).
  return (
    <div className="flex items-center gap-2 flex-shrink-0 select-none">
      <span className="relative h-7 w-7 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 p-[3px] shadow-md shadow-emerald-500/20">
        <img
          src="/logo.png"
          alt="BLASTI"
          className="h-full w-full rounded-[9px] bg-background object-cover"
          draggable={false}
        />
      </span>
      {!compact && (
        <span className="hidden sm:block text-sm font-extrabold tracking-tight bg-gradient-to-r from-emerald-600 to-teal-600 dark:from-emerald-400 dark:to-teal-400 bg-clip-text text-transparent">
          BLASTI
        </span>
      )}
    </div>
  );
}

// ─── THE bell (single instance platform-wide for customers) ──────────────────

function CustomerBell({ unreadCount, onClick, label }: {
  unreadCount: number;
  onClick: () => void;
  label: string;
}) {
  // 0.6.131 — the shared modern trigger (identical design language to the
  // agency/admin header: glass tile, gradient spring badge, hover ring).
  return (
    <NotificationBell
      unreadCount={unreadCount}
      onClick={onClick}
      label={label}
      size="sm"
    />
  );
}

// ─── Shared nav handlers ──────────────────────────────────────────────────────

function useNavItems(t: (key: TranslationKeys, params?: Record<string, string>) => string) {
  const mainItems: NavItem[] = [
    { view: 'customer-home', icon: HomeIcon, label: t('home') },
    { view: 'customer-queue', icon: TicketCheck, label: t('myQueue') },
    { view: 'customer-history', icon: CalendarDays, label: t('history') },
    { view: 'customer-profile', icon: User, label: t('profile') },
  ];
  // Search is NOT a More-list entry — on mobile it is the raised rounded
  // button in the CENTER of the bottom nav, and on desktop a regular tab.
  const searchItem: NavItem = { view: 'customer-search', icon: Search, label: t('search') };
  const moreItems: MoreView[] = [
    { view: 'customer-favorites', icon: Heart, label: t('favorites') },
    { view: 'customer-notifications', icon: Bell, label: t('notifications') },
    { view: 'customer-analytics', icon: BarChart3, label: t('myAnalytics.nav.title') },
    { view: 'customer-support', icon: LifeBuoy, label: t('supportDesk' as TranslationKeys) },
    { view: 'customer-settings', icon: Settings2, label: t('settings') },
  ];
  return { mainItems, searchItem, moreItems };
}

// ─── Electron / desktop-web top tab bar ──────────────────────────────────────

function CustomerTopTabBar({ currentView, setView, unreadCount, user, logout, t }: {
  currentView: ViewName;
  setView: (view: ViewName) => void;
  unreadCount: number;
  user: NavUser | null;
  logout: () => void;
  t: (key: TranslationKeys, params?: Record<string, string>) => string;
}) {
  // Avatar with retry + native-fetch fallback (mobile placeholder fix).
  const { src: topAvatarSrc, handleError: onTopAvatarError } = useAvatarSrc(user?.avatarUrl);
  const { mainItems, searchItem, moreItems } = useNavItems(t);

  return (
    <motion.nav
      initial={{ y: -10, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ duration: 0.35, ease: [0.22, 1, 0.36, 1] }}
      className="sticky top-0 z-30 h-12 bg-background/85 dark:bg-background/80 backdrop-blur-xl supports-[backdrop-filter]:bg-background/70 border-b border-border/60 shadow-[0_1px_0_0_rgba(16,185,129,0.06)] flex items-center gap-1 px-3 lg:px-4"
      aria-label={t('customerNavigation' as TranslationKeys)}
    >
      <BrandMark />

      <div className="flex items-center gap-0.5 ms-2 min-w-0 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {[...mainItems, searchItem].map((item) => {
          const active = currentView === item.view;
          const Icon = item.icon;
          return (
            <motion.button
              key={item.view}
              whileTap={{ scale: 0.96 }}
              onClick={() => {
                setView(item.view);
                triggerHaptic();
              }}
              aria-current={active ? 'page' : undefined}
              className={`relative flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-[13px] font-medium whitespace-nowrap transition-colors ${
                active
                  ? 'bg-emerald-100 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400'
                  : 'text-muted-foreground hover:bg-muted hover:text-foreground'
              }`}
            >
              <Icon className="h-4 w-4" />
              {item.label}
            </motion.button>
          );
        })}
      </div>

      {/* Right cluster: ONE bell + language + theme + more.
          0.6.143: the connection dot chip was removed — users read the bare
          dot as a detached notification badge next to the bell (field
          report); the connection state still has the banner when it matters. */}
      <div className="ms-auto flex items-center gap-1 flex-shrink-0">
        <CustomerBell
          unreadCount={unreadCount}
          label={t('notifications')}
          onClick={() => {
            triggerHaptic();
            setView('customer-notifications');
          }}
        />
        <div className="hidden md:block">
          <LanguageSwitcher />
        </div>
        <ThemeToggle />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="h-9 w-9 rounded-xl text-muted-foreground" aria-label={t('more')}>
              <MoreHorizontal className="h-[18px] w-[18px]" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56 rounded-2xl">
            <DropdownMenuLabel className="flex items-center gap-2.5">
              <span className="h-8 w-8 rounded-full bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center overflow-hidden flex-shrink-0">
                {topAvatarSrc ? (
                  <img key={topAvatarSrc} src={topAvatarSrc} alt={user?.fullName ?? ''} width={32} height={32} className="h-full w-full object-cover" onError={onTopAvatarError} />
                ) : (
                  <span className="text-xs font-bold text-white">{user?.fullName?.charAt(0)?.toUpperCase() || 'U'}</span>
                )}
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-foreground truncate">{user?.fullName}</span>
                <span className="block text-[11px] text-muted-foreground truncate">@{user?.username}</span>
              </span>
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            {moreItems.map((item) => {
              const Icon = item.icon;
              return (
                <DropdownMenuItem
                  key={item.view}
                  onClick={() => setView(item.view)}
                  className="gap-2.5 rounded-xl cursor-pointer"
                >
                  <Icon className="h-4 w-4 text-muted-foreground" />
                  {item.label}
                  {item.view === 'customer-notifications' && unreadCount > 0 && (
                    <span className="ms-auto h-4 min-w-4 px-1 flex items-center justify-center rounded-full bg-red-500 text-white text-[9px] font-bold">
                      {unreadCount > 99 ? '99+' : unreadCount}
                    </span>
                  )}
                </DropdownMenuItem>
              );
            })}
            <DropdownMenuSeparator />
            <DropdownMenuItem className="rounded-xl cursor-pointer">
              <PlatformSwitcher />
            </DropdownMenuItem>
            <DropdownMenuItem
              onClick={logout}
              className="gap-2.5 rounded-xl cursor-pointer text-red-600 dark:text-red-400 focus:text-red-600 dark:focus:text-red-400"
            >
              <LogOut className="h-4 w-4" />
              {t('logout')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </motion.nav>
  );
}

// ─── Mobile: slim top strip ──────────────────────────────────────────────────

function CustomerMobileTopStrip({ unreadCount, setView, t }: {
  unreadCount: number;
  setView: (view: ViewName) => void;
  t: (key: TranslationKeys, params?: Record<string, string>) => string;
}) {
  const user = useAppStore((s) => s.user);

  return (
    <header className="sticky top-0 z-30 h-11 bg-background/85 dark:bg-background/80 backdrop-blur-xl border-b border-border/60 flex items-center gap-2 px-3">
      {/* Brand wordmark — the personal greeting lives in the page content
          (customer-home header), not duplicated here (Task 79-a polish). */}
      <button
        onClick={() => setView('customer-home')}
        className="flex items-center gap-2 min-w-0 flex-1"
        aria-label={t('home')}
      >
        <BrandMark compact />
        <span className="text-[13px] font-bold tracking-tight bg-gradient-to-r from-emerald-600 to-teal-600 dark:from-emerald-400 dark:to-teal-400 bg-clip-text text-transparent">BLASTI</span>
      </button>
      {/* Compact controls: bell + theme (language lives in the More sheet) */}
      <CustomerBell
        unreadCount={unreadCount}
        label={t('notifications')}
        onClick={() => {
          triggerHaptic();
          setView('customer-notifications');
        }}
      />
      <ThemeToggle />
    </header>
  );
}

// ─── Mobile: bottom navigation + More sheet ──────────────────────────────────

function CustomerMobileBottomNav({ currentView, setView, unreadCount, user, logout, t }: {
  currentView: ViewName;
  setView: (view: ViewName) => void;
  unreadCount: number;
  user: NavUser | null;
  logout: () => void;
  t: (key: TranslationKeys, params?: Record<string, string>) => string;
}) {
  const { mainItems, searchItem, moreItems } = useNavItems(t);
  const { lang } = useLanguage();
  // Avatar with retry + native-fetch fallback (mobile placeholder fix).
  const { src: bottomAvatarSrc, handleError: onBottomAvatarError } = useAvatarSrc(user?.avatarUrl);
  const [moreOpen, setMoreOpen] = useState(false);
  const searchActive = currentView === searchItem.view;
  // App-update delivery — More-sheet row (mirrors the agency sidebar footer):
  // "Check for updates", turning into "Update now" after a postponed update.
  const updateChecking = useAppUpdateStore((s) => s.checking);
  const updatePostponedPending = useAppUpdateStore(
    (s) => s.status === 'available' && !!s.postponedVersion && s.info?.version === s.postponedVersion,
  );

  const handleMoreNav = (view: MoreView['view']) => {
    setMoreOpen(false);
    setView(view);
  };

  const renderNavItem = (item: NavItem) => {
    const active = currentView === item.view;
    const Icon = item.icon;
    return (
      <motion.button
        key={item.view}
        whileTap={{ scale: 0.9 }}
        transition={{ type: 'spring', stiffness: 400, damping: 17 }}
        onClick={() => {
          setView(item.view);
          triggerHaptic();
        }}
        aria-current={active ? 'page' : undefined}
        className="relative flex flex-col items-center justify-center gap-0.5 flex-1 h-full"
      >
        {active && (
          <motion.span
            layoutId="customer-nav-dot"
            className="absolute top-0 h-0.5 w-8 rounded-full bg-emerald-600 dark:bg-emerald-400"
            transition={{ type: 'spring', stiffness: 350, damping: 30 }}
          />
        )}
        <Icon className={`h-5 w-5 transition-colors ${active ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}`} />
        <span className={`text-[10px] transition-colors ${active ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-muted-foreground'}`}>
          {item.label}
        </span>
      </motion.button>
    );
  };

  return (
    <>
      <CustomerMobileTopStrip unreadCount={unreadCount} setView={setView} t={t} />

      <nav className="fixed bottom-0 inset-x-0 z-50 bg-background/92 dark:bg-background/92 backdrop-blur-xl safe-area-bottom border-t border-border/70 shadow-[0_-1px_0_0_rgba(16,185,129,0.05)]">
        <div className="flex items-stretch h-16 max-w-lg mx-auto px-2">
          {/* Left cluster: home · queue · history */}
          <div className="flex-1 flex items-stretch">
            {mainItems.slice(0, 3).map((item) => renderNavItem(item))}
          </div>

          {/* Center: raised rounded SEARCH button — dead center of the bar */}
          <div className="w-16 shrink-0 relative">
            <div className="absolute left-1/2 -translate-x-1/2 -top-5">
              <motion.button
                whileTap={{ scale: 0.92 }}
                transition={{ type: 'spring', stiffness: 400, damping: 17 }}
                onClick={() => {
                  setView(searchItem.view);
                  triggerHaptic();
                }}
                aria-label={searchItem.label}
                aria-current={searchActive ? 'page' : undefined}
                className={`flex h-14 w-14 items-center justify-center rounded-full text-white shadow-lg transition-shadow ${
                  searchActive
                    ? 'bg-gradient-to-br from-emerald-500 to-teal-500 shadow-emerald-600/40 ring-4 ring-emerald-400/40'
                    : 'bg-gradient-to-br from-emerald-600 to-teal-600 shadow-emerald-900/20 ring-4 ring-white dark:ring-gray-950'
                }`}
              >
                <Search className="h-6 w-6" />
              </motion.button>
            </div>
          </div>

          {/* Right cluster: profile · more */}
          <div className="flex-1 flex items-stretch">
            {renderNavItem(mainItems[3])}

            {/* More */}
            <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
            <SheetTrigger asChild>
              <motion.button
                whileTap={{ scale: 0.9 }}
                transition={{ type: 'spring', stiffness: 400, damping: 17 }}
                onClick={() => triggerHaptic()}
                className="relative flex flex-col items-center justify-center gap-0.5 flex-1 h-full"
              >
                <MoreHorizontal className={`h-5 w-5 ${moreOpen ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'}`} />
                <span className="text-[10px] font-medium text-muted-foreground">{t('more')}</span>
              </motion.button>
            </SheetTrigger>
            <SheetContent side="bottom" className="rounded-t-3xl max-h-[75vh] overflow-y-auto">
              <div className="flex justify-center pt-2 pb-1">
                <div className="h-1.5 w-10 rounded-full bg-gray-300 dark:bg-gray-600" />
              </div>
              <SheetHeader>
                <SheetTitle className="sr-only">{t('more')}</SheetTitle>
              </SheetHeader>

              {/* Account header */}
              <div className="flex items-center gap-3 px-5 pb-3">
                <div className="h-11 w-11 rounded-full bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-sm ring-2 ring-emerald-200/60 dark:ring-emerald-800/40 flex-shrink-0 overflow-hidden relative">
                  {bottomAvatarSrc ? (
                    <img key={bottomAvatarSrc} src={bottomAvatarSrc} alt={user?.fullName ?? ''} width={44} height={44} className="h-full w-full object-cover" onError={onBottomAvatarError} />
                  ) : (
                    <span className="text-base font-bold text-white">{user?.fullName?.charAt(0)?.toUpperCase() || 'U'}</span>
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <p className="font-semibold text-foreground truncate">{user?.fullName}</p>
                  <p className="text-xs text-muted-foreground truncate">@{user?.username}</p>
                </div>
                <span className="h-2 w-2 rounded-full bg-emerald-500 ring-2 ring-background shrink-0" aria-hidden="true" />
              </div>

              <div className="h-px bg-border mx-5" />

              {/* Grouped nav list */}
              <div className="px-3 py-3 space-y-0.5">
                {moreItems.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.view}
                      onClick={() => handleMoreNav(item.view)}
                      className="w-full flex items-center gap-3 px-3 h-11 rounded-xl hover:bg-muted dark:hover:bg-gray-800 transition-colors"
                    >
                      <Icon className="h-[18px] w-[18px] text-emerald-600 dark:text-emerald-400" />
                      <span className="text-sm font-medium text-foreground">{item.label}</span>
                      {item.view === 'customer-notifications' && unreadCount > 0 && (
                        <span className="ms-auto h-5 min-w-5 px-1.5 flex items-center justify-center rounded-full bg-red-500 text-white text-[10px] font-bold">
                          {unreadCount > 99 ? '99+' : unreadCount}
                        </span>
                      )}
                    </button>
                  );
                })}

                {/* Language switcher + dev-only platform override kept reachable
                    (they used to live in the deleted chrome strip in page.tsx) */}
                <div className="flex items-center justify-between px-3 h-11 rounded-xl bg-muted/50 dark:bg-gray-800/50">
                  <span className="text-xs font-medium text-muted-foreground">{t('language')}</span>
                  <LanguageSwitcher />
                </div>
                {process.env.NODE_ENV === 'development' && (
                  <div className="flex items-center justify-center px-3 py-2 rounded-xl bg-muted/50 dark:bg-gray-800/50">
                    <PlatformSwitcher />
                  </div>
                )}

                {/* App-update manual check / update now — 0.6.171: hidden on
                    the play edition (Google Play delivers updates). */}
                {SERVER_APP_UPDATES_ENABLED && (
                  <button
                    onClick={() => { void runManualUpdateCheck(lang); }}
                    className="w-full flex items-center gap-3 px-3 h-11 rounded-xl hover:bg-muted dark:hover:bg-gray-800 transition-colors"
                  >
                    <RefreshCw className={`h-[18px] w-[18px] text-emerald-600 dark:text-emerald-400 ${updateChecking ? 'animate-spin' : ''}`} />
                    <span className="text-sm font-medium text-foreground">
                      {updateChecking ? t('updateChecking') : updatePostponedPending ? t('updateNow') : t('updateCheckForUpdates')}
                    </span>
                  </button>
                )}
              </div>

              <div className="h-px bg-border mx-5" />

              <div className="px-3 py-3 pb-6">
                <button
                  onClick={() => { logout(); setMoreOpen(false); }}
                  className="w-full flex items-center gap-3 px-3 h-11 rounded-xl hover:bg-red-50 dark:hover:bg-red-900/10 transition-colors"
                >
                  <LogOut className="h-[18px] w-[18px] text-red-500" />
                  <span className="text-sm font-medium text-red-600 dark:text-red-400">{t('logout')}</span>
                </button>
              </div>
            </SheetContent>
          </Sheet>
          </div>
        </div>
      </nav>
    </>
  );
}

// ─── Main Exported Component ──────────────────────────────────────────────────

export function CustomerNavigation() {
  const currentView = useAppStore((s) => s.currentView);
  const setView = useAppStore((s) => s.setView);
  const user = useAppStore((s) => s.user);
  const logout = useAppStore((s) => s.logout);
  const { t } = useLanguage();
  const { platform } = usePlatform();
  const [unreadCount, setUnreadCount] = useState(0);

  // Unread polling — identical logic to the pre-rebuild implementation.
  useEffect(() => {
    if (!user?.id) return;
    const fetchUnread = async () => {
      try {
        const res = await apiFetch(`/api/notifications?userId=${user.id}&unreadOnly=true`);
        if (res.ok) {
          const data = await res.json();
          setUnreadCount(data.notifications?.length ?? 0);
        }
      } catch {
        // silent
      }
    };
    fetchUnread();
    // Performance Round — skip the poll while the tab/app is hidden (the
    // realtime socket still pushes notification events, so the badge only
    // self-heals a beat later on return).
    const interval = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      fetchUnread();
    }, 30000);
    const handleNotificationsRead = () => { fetchUnread(); };
    window.addEventListener('blasti:notifications-read', handleNotificationsRead);
    return () => {
      clearInterval(interval);
      window.removeEventListener('blasti:notifications-read', handleNotificationsRead);
    };
  }, [user?.id]);

  const sharedProps = {
    currentView,
    setView,
    unreadCount,
    user: user ? { avatarUrl: user.avatarUrl, fullName: user.fullName, username: user.username } : null,
    logout,
    t,
  };

  // Electron: top tab bar (desktop-appropriate)
  if (platform.isElectron) {
    return <CustomerTopTabBar {...sharedProps} />;
  }

  // Mobile native (Capacitor): slim top strip + bottom navigation
  if (platform.isCapacitor) {
    return <CustomerMobileBottomNav {...sharedProps} />;
  }

  // 0.8.00 UX fix: Desktop web browsers (>= md) use CustomerTopTabBar so the
  // mobile bottom bar never floats over wide screens or hides sticky Reserve CTAs.
  return (
    <>
      <div className="hidden md:block">
        <CustomerTopTabBar {...sharedProps} />
      </div>
      <div className="md:hidden">
        <CustomerMobileBottomNav {...sharedProps} />
      </div>
    </>
  );
}

// Also export a hook that tells the layout whether customer nav is at the top or bottom
export function useCustomerNavPosition() {
  const { platform } = usePlatform();
  if (platform.isElectron) return 'top' as const;
  if (platform.isCapacitor) return 'bottom' as const;
  if (typeof window !== 'undefined' && window.innerWidth >= 768) return 'top' as const;
  return 'bottom' as const;
}
