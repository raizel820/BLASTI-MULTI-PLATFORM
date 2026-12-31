'use client'
import { apiFetch } from '@/lib/api-fetch';;
import { apiErrorText } from '@/lib/api-error-i18n';

import { useEffect, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { useAgencyAuthority, canAccessAgencySection, type AgencySectionView } from '@/hooks/use-agency-authority';
import { isRTL, type TranslationKeys } from '@/i18n';
import { useAvatarSrc } from '@/lib/avatar-src';
import { usePlatform } from '@/hooks/use-platform';
import { nativeBridge } from '@/lib/native-bridge';
import { useAppUpdateStore } from '@/store/use-app-update-store';
import { SERVER_APP_UPDATES_ENABLED } from '@/lib/app-edition';
import { runManualUpdateCheck } from '@/components/shared/app-update-manager';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import {
  LayoutDashboard,
  Settings,
  Settings2,
  Server,
  BellRing,
  ShieldCheck,
  ShieldAlert,
  HelpCircle,
  SlidersHorizontal,
  FileCog,
  CreditCard,
  Building2,
  Wallet,
  Tags,
  LogOut,
  Menu,
  X,
  Star,
  KeyRound,
  Loader2,
  UserCog,
  GitBranch,
  ClipboardList,
  Users,
  MapPin,
  BarChart3,
  Crown,
  Monitor,
  Smartphone,
  Cpu,
  MailCheck,
  Briefcase,
  Package,
  Database,
  DatabaseBackup,
  LayoutGrid,
  Languages,
  Bot,
  HardDrive,
  ScrollText,
  Activity,
  ChevronDown,
  ChevronRight,
  ChevronLeft,
  History,
  LifeBuoy,
  MessagesSquare,
  RefreshCw,
  BookOpen,
  QrCode,
  ImageIcon,
  Search,
  Sparkles,
} from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { toast } from 'sonner';
import { Toaster } from 'sonner';
import { AgencyHistorySheet } from '@/components/agency/agency-history-sheet';
import { ResetAppDataButton } from '@/components/shared/reset-app-data-button';

// ─── Haptic Helper ────────────────────────────────────────────────────────────

function triggerHaptic() {
  try {
    nativeBridge.vibrate(10);
  } catch {
    // silent
  }
}

// ─── Types ────────────────────────────────────────────────────────────────────

interface SidebarNavItem {
  view: string;
  icon: typeof LayoutDashboard;
  label: string;
  children?: SidebarNavItem[];
}

// ─── Mobile Bottom Action Bar ─────────────────────────────────────────────────

function MobileBottomActionBar({
  onMenuOpen,
  onHome,
  onSecondary,
  secondaryLabel,
  secondaryIcon: SecondaryIcon,
  t,
}: {
  onMenuOpen: () => void;
  onHome: () => void;
  onSecondary: () => void;
  secondaryLabel: string;
  secondaryIcon: React.ComponentType<{ className?: string }>;
  t: (key: TranslationKeys, params?: Record<string, string>) => string;
}) {
  const { capabilities } = usePlatform();

  return (
    <nav className="fixed bottom-0 inset-x-0 z-50 bg-background/95 backdrop-blur-xl border-t border-border safe-area-bottom">
      <div className="flex items-center justify-around h-14 max-w-lg mx-auto px-2">
        <button
          type="button"
          onClick={() => {
            onHome();
            if (capabilities.canUseVibration) triggerHaptic();
          }}
          className="flex flex-col items-center justify-center gap-0.5 flex-1 h-full text-muted-foreground hover:text-foreground transition-colors"
        >
          <LayoutDashboard className="h-5 w-5" />
          <span className="text-[11px] font-medium">{t('dashboard')}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            onSecondary();
            if (capabilities.canUseVibration) triggerHaptic();
          }}
          className="flex flex-col items-center justify-center gap-0.5 flex-1 h-full text-muted-foreground hover:text-foreground transition-colors"
        >
          <SecondaryIcon className="h-5 w-5" />
          <span className="text-[11px] font-medium">{secondaryLabel}</span>
        </button>
        <button
          type="button"
          onClick={() => {
            onMenuOpen();
            if (capabilities.canUseVibration) triggerHaptic();
          }}
          className="flex flex-col items-center justify-center gap-0.5 flex-1 h-full text-muted-foreground hover:text-foreground transition-colors"
        >
          <Menu className="h-5 w-5" />
          <span className="text-[11px] font-medium">{t('more')}</span>
        </button>
      </div>
    </nav>
  );
}

// ─── Agency Sidebar ───────────────────────────────────────────────────────────

/**
 * 0.6.51 mobile audit — shared drawer chrome for the web/tablet overlay
 * drawers (framer-motion path) and the Capacitor Sheet path:
 *   • body scroll-lock while the drawer is open — the page behind the
 *     overlay used to scroll on touch drag (no lock on the motion.aside
 *     path; Radix locks it only inside the Sheet).
 *   • Escape closes the drawer (parity with Radix Sheet/Dialog behavior).
 *
 * 0.6.77 — counter-based lock ownership + view-change self-close. The old
 * stale-`prev` restore could resurrect an older lock value (or wipe a newer
 * one written by another owner) and leave the body permanently
 * `overflow:hidden` — the "page can't scroll until refresh" report. The
 * drawer also closes itself when the view swaps underneath it
 * (blasti:view-changed from setView), so the lock can never outlive the
 * navigation that opened it.
 */
function useDrawerChrome(open: boolean, onClose: () => void): void {
  useEffect(() => {
    if (!open) return;
    // 0.6.77 — the drawer markup is `lg:hidden` (≥lg shows the permanent
    // aside instead). An open state on a wide viewport = an INVISIBLE drawer
    // — locking the body there left the page unscrollable with nothing on
    // screen to explain it (observed live: body overflow=hidden, backdrop
    // display:none at 1280px). Only lock when the drawer can actually show.
    if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
      const onKeyWide = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
      const onViewChangedWide = () => onClose();
      window.addEventListener('keydown', onKeyWide);
      window.addEventListener('blasti:view-changed', onViewChangedWide);
      return () => {
        window.removeEventListener('keydown', onKeyWide);
        window.removeEventListener('blasti:view-changed', onViewChangedWide);
      };
    }
    // Lock only if no other owner already locked the body — and release only
    // what WE locked (removeProperty, never a stale captured value).
    const weLocked = document.body.style.overflow !== 'hidden';
    if (weLocked) document.body.style.overflow = 'hidden';
    const onViewChanged = () => onClose();
    window.addEventListener('blasti:view-changed', onViewChanged);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      if (weLocked) document.body.style.removeProperty('overflow');
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blasti:view-changed', onViewChanged);
    };
  }, [open, onClose]);
}

export function AdaptiveAgencySidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const currentView = useAppStore((s) => s.currentView);
  const setView = useAppStore((s) => s.setView);
  const logout = useAppStore((s) => s.logout);
  const user = useAppStore((s) => s.user);
  // Avatar with retry + native-fetch fallback (mobile placeholder fix).
  const { src: avatarSrc, handleError: onAvatarError } = useAvatarSrc(user?.avatarUrl);
  const { t, lang } = useLanguage();
  const { platform, capabilities } = usePlatform();
  // App-update delivery — manual check sits at the bottom of the sidebar
  // (same footer is reused as the mobile More sheet) and flips to
  // "Update now" once the user postponed an available update.
  const updateChecking = useAppUpdateStore((s) => s.checking);
  const updatePostponedPending = useAppUpdateStore(
    (s) => s.status === 'available' && !!s.postponedVersion && s.info?.version === s.postponedVersion,
  );
  // Task 37-e: authority-aware navigation — sections a staff/manager has no
  // authority for are hidden (matrix shared with the page guards).
  const { authority } = useAgencyAuthority();
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [cpCurrentPwd, setCpCurrentPwd] = useState('');
  const [cpNewPwd, setCpNewPwd] = useState('');
  const [cpConfirmPwd, setCpConfirmPwd] = useState('');
  const [cpLoading, setCpLoading] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  // 0.6.51 — body scroll-lock + Escape-to-close while any drawer is open.
  useDrawerChrome(open, onClose);

  // 0.6.77 — a programmatic view swap (browser back, deep link, authority
  // gate) must not leave OUR dialogs open under the new view: their Radix
  // scroll lock (body[data-scroll-locked]) would survive the navigation and
  // block page scrolling until a full refresh.
  useEffect(() => {
    const closeSidebarOverlays = () => {
      setChangePasswordOpen(false);
      setHistoryOpen(false);
    };
    window.addEventListener('blasti:view-changed', closeSidebarOverlays);
    return () => window.removeEventListener('blasti:view-changed', closeSidebarOverlays);
  }, []);

  const handleChangePassword = async () => {
    if (!cpCurrentPwd || !cpNewPwd || !cpConfirmPwd) {
      toast.error(t('requiredField'));
      return;
    }
    if (cpNewPwd.length < 6) {
      toast.error(t('passwordMinLength'));
      return;
    }
    if (cpNewPwd !== cpConfirmPwd) {
      toast.error(t('passwordMismatch'));
      return;
    }
    setCpLoading(true);
    try {
      const res = await apiFetch('/api/user/change-password', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user?.id, currentPassword: cpCurrentPwd, newPassword: cpNewPwd }),
      });
      const data = await res.json();
      if (res.ok) {
        toast.success(t('passwordChanged'));
        setChangePasswordOpen(false);
        setCpCurrentPwd('');
        setCpNewPwd('');
        setCpConfirmPwd('');
      } else {
        toast.error(data.error === 'Current password is incorrect' ? t('wrongCurrentPassword') : (data.error ? apiErrorText(data.error, lang) : t('error')));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setCpLoading(false);
    }
  };

  // 0.8.00 UX (Phase 4): 3 clear navigation groups instead of a flat 13-item list.
  const navGroups: Array<{ id: string; label: string; items: SidebarNavItem[] }> = [
    {
      id: 'operations',
      label: lang === 'ar' ? 'العمليات اليومية' : lang === 'fr' ? 'Opérations' : 'Operations',
      items: [
        { view: 'agency-dashboard', icon: LayoutDashboard, label: t('dashboard') },
        { view: 'agency-history', icon: History, label: t('history') },
        { view: 'agency-chat', icon: MessagesSquare, label: t('internalChat' as TranslationKeys) },
      ],
    },
    {
      id: 'setup',
      label: lang === 'ar' ? 'الإعداد والأجهزة' : lang === 'fr' ? 'Configuration' : 'Setup & Devices',
      items: [
        { view: 'agency-branches', icon: GitBranch, label: t('branchesCounters') },
        { view: 'agency-branches-profile', icon: QrCode, label: t('branchProfiles' as TranslationKeys) },
        { view: 'agency-employees', icon: UserCog, label: t('employeeManagement') },
        { view: 'agency-devices', icon: Monitor, label: t('devicesConnection') },
      ],
    },
    {
      id: 'business',
      label: lang === 'ar' ? 'الأعمال والإدارة' : lang === 'fr' ? 'Activité' : 'Business',
      items: [
        { view: 'agency-analytics', icon: BarChart3, label: t('analyticsStatistics' as TranslationKeys) },
        { view: 'agency-reviews', icon: Star, label: t('reviewsPage') },
        { view: 'agency-profile', icon: Building2, label: t('agencyProfile') },
        { view: 'agency-subscription', icon: CreditCard, label: t('subscription') },
        { view: 'agency-settings', icon: Settings, label: t('settings') },
        { view: 'agency-support', icon: LifeBuoy, label: t('supportDesk' as TranslationKeys) },
      ],
    },
  ];

  // Task 37-e: filter each group by the caller's agency authority.
  const visibleGroups = navGroups
    .map((g) => ({
      ...g,
      items: g.items.filter((item) =>
        canAccessAgencySection(item.view as AgencySectionView, authority, user?.role)
      ),
    }))
    .filter((g) => g.items.length > 0);

  const sidebar = (
    <div className="flex flex-col h-full">
      {/* Clean Header */}
      <div className="relative px-4 py-4 border-b border-border overflow-hidden bg-gradient-to-br from-emerald-50/80 via-teal-50/40 to-transparent dark:from-emerald-950/30 dark:via-teal-950/20 dark:to-transparent">
        <div className="relative flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="h-11 w-11 rounded-xl overflow-hidden shadow-lg shadow-emerald-500/10 ring-1 ring-emerald-200/50 dark:ring-emerald-800/30">
              <img src="/logo.png" alt="BLASTI" width={44} height={44} className="h-full w-full object-contain" />
            </div>
            <div>
              <span className="font-bold text-gradient text-sm">BLASTI</span>
              {user?.agencyName && (
                <p className="text-[10px] text-emerald-600 dark:text-emerald-400 font-medium truncate max-w-[120px]">{user.agencyName}</p>
              )}
            </div>
          </div>
          <Button variant="ghost" size="icon" className="lg:hidden h-8 w-8 relative" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Navigation — 3 grouped sections (Operations / Setup / Business) */}
      <nav className="flex-1 px-3 py-3 space-y-4 overflow-y-auto">
        {visibleGroups.map((group) => (
          <div key={group.id} className="space-y-1">
            <p className="px-3 pb-1 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground/80">
              {group.label}
            </p>
            {group.items.map((item) => {
              const active = currentView === item.view;
              const Icon = item.icon;
              return (
                <motion.button
                  key={item.view}
                  onClick={() => {
                    if (item.view === 'agency-history') {
                      setHistoryOpen(true);
                      onClose();
                      if (capabilities.canUseVibration) triggerHaptic();
                      return;
                    }
                    setView(item.view as Parameters<typeof setView>[0]);
                    onClose();
                    if (capabilities.canUseVibration) triggerHaptic();
                  }}
                  aria-current={active ? 'page' : undefined}
                  whileHover={{ x: active ? 0 : 2 }}
                  whileTap={{ scale: 0.98 }}
                  className={`relative flex items-center gap-3 w-full px-3 py-2 rounded-xl text-sm font-medium transition-all duration-200 ${
                    active
                      ? 'bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-400 shadow-sm shadow-emerald-500/5'
                      : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                  }`}
                >
                  {active && (
                    <motion.div
                      layoutId="agency-sidebar-active"
                      className="absolute start-0 top-1/2 -translate-y-1/2 h-6 w-1.5 rounded-e-full bg-emerald-500 shadow-sm shadow-emerald-500/30"
                      transition={{ type: 'spring', stiffness: 350, damping: 30 }}
                    />
                  )}
                  <div className={`flex items-center justify-center h-7 w-7 rounded-lg transition-colors ${
                    active
                      ? 'bg-emerald-200/60 dark:bg-emerald-800/30'
                      : 'bg-transparent'
                  }`}>
                    <Icon className={`h-4 w-4 ${active ? 'text-emerald-600 dark:text-emerald-400' : ''}`} />
                  </div>
                  <span className="truncate">{item.label}</span>
                </motion.button>
              );
            })}
          </div>
        ))}
      </nav>

      {/* User Section */}
      <div className="mx-3 border-t border-border" />
      <div className="px-3 py-3 space-y-1">
        <div className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl bg-muted/30">
          <div className="relative h-9 w-9 rounded-full bg-gradient-to-br from-emerald-100 to-teal-100 dark:from-emerald-900/40 dark:to-teal-900/30 flex items-center justify-center overflow-hidden ring-2 ring-emerald-200/50 dark:ring-emerald-800/30">
            {avatarSrc ? (
              <img key={avatarSrc} src={avatarSrc} alt={user?.fullName} width={36} height={36} className="h-full w-full object-cover" onError={onAvatarError} />
            ) : (
              <span className="text-xs font-bold text-emerald-700 dark:text-emerald-400">
                {user?.fullName?.charAt(0)?.toUpperCase() || 'A'}
              </span>
            )}
            <div className="absolute -bottom-0.5 -end-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-gray-950" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-foreground truncate">{user?.fullName}</p>
            <p className="text-[11px] text-muted-foreground truncate">{user?.role === 'AGENCY_OWNER' ? t('agencyOwner') : t('agencyStaff')}</p>
          </div>
        </div>
        <button
          onClick={() => setChangePasswordOpen(true)}
          className="flex items-center gap-3 w-full px-3 py-2 rounded-xl text-sm text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
        >
          <KeyRound className="h-5 w-5" />
          {t('changePassword')}
        </button>
        {/* 0.6.171 — play edition: no server updates (Play store owns them). */}
        {SERVER_APP_UPDATES_ENABLED && (
          <button
            onClick={() => { void runManualUpdateCheck(lang); }}
            className="flex items-center gap-3 w-full px-3 py-2 rounded-xl text-sm text-muted-foreground hover:bg-muted hover:text-foreground transition-colors"
          >
            <RefreshCw className={`h-5 w-5 ${updateChecking ? 'animate-spin text-emerald-600 dark:text-emerald-400' : ''}`} />
            {updateChecking ? t('updateChecking') : updatePostponedPending ? t('updateNow') : t('updateCheckForUpdates')}
          </button>
        )}
        {/* 0.6.20 — desktop-only fresh-install reset (renders null on web/mobile) */}
        <ResetAppDataButton onDismiss={onClose} />
        <button
          onClick={() => { logout(); onClose(); }}
          className="flex items-center gap-3 w-full px-3 py-2 rounded-xl text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/10 transition-colors"
        >
          <LogOut className="h-5 w-5" />
          {t('logout')}
        </button>
      </div>
      <Dialog open={changePasswordOpen} onOpenChange={(o) => { setChangePasswordOpen(o); if (!o) { setCpCurrentPwd(''); setCpNewPwd(''); setCpConfirmPwd(''); } }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRound className="h-5 w-5 text-emerald-500" />
              {t('changePassword')}
            </DialogTitle>
            <DialogDescription>{t('changePassword')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{t('currentPassword')}</Label>
              <Input type="password" value={cpCurrentPwd} onChange={(e) => setCpCurrentPwd(e.target.value)} placeholder={t('currentPassword')} className="h-11" />
            </div>
            <div className="space-y-2">
              <Label>{t('newPassword')}</Label>
              <Input type="password" value={cpNewPwd} onChange={(e) => setCpNewPwd(e.target.value)} placeholder={t('newPassword')} className="h-11" />
            </div>
            <div className="space-y-2">
              <Label>{t('confirmNewPassword')}</Label>
              <Input type="password" value={cpConfirmPwd} onChange={(e) => setCpConfirmPwd(e.target.value)} placeholder={t('confirmNewPassword')} className="h-11" onKeyDown={(e) => { if (e.key === 'Enter') handleChangePassword(); }} />
            </div>
          </div>
          <div className="flex gap-2 justify-end">
            <Button variant="outline" onClick={() => setChangePasswordOpen(false)}>{t('cancel')}</Button>
            <Button className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={handleChangePassword} disabled={cpLoading || !cpCurrentPwd || !cpNewPwd || !cpConfirmPwd}>
              {cpLoading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : <KeyRound className="h-4 w-4 me-1" />}
              {t('changePassword')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );

  // ── Mobile (Capacitor): Hamburger menu with slide-out drawer ──
  if (platform.isMobile) {
    return (
      <>
        {/* Hamburger menu button in top bar */}
        {/* The actual Sheet-based drawer */}
        <Sheet open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
          <SheetContent
            side={isRTL(user?.language ?? 'ar') ? 'right' : 'left'}
            // 0.6.51 — suppress the built-in top-corner Close: the sidebar
            // header already renders its own X (and in RTL the built-in one
            // landed on the logo block).
            className="w-72 p-0 [&>button]:hidden"
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Navigation</SheetTitle>
            </SheetHeader>
            {sidebar}
          </SheetContent>
        </Sheet>

        {/* Bottom action bar for mobile */}
        <MobileBottomActionBar
          onMenuOpen={() => useAppStore.getState().toggleSidebar()}
          onHome={() => { setView('agency-dashboard'); onClose(); }}
          onSecondary={() => { setView('agency-devices'); onClose(); }}
          secondaryLabel={t('devicesConnection')}
          secondaryIcon={Monitor}
          t={t}
        />
        <AgencyHistorySheet open={historyOpen} onOpenChange={setHistoryOpen} />
      </>
    );
  }

  // ── Desktop (Electron) & Web: Full persistent sidebar ──
  return (
    <>
      {/* Mobile overlay */}
      <AnimatePresence>
        {open && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-40 bg-black/50 lg:hidden"
              onClick={onClose}
            />
            <motion.aside
              initial={{ x: isRTL(user?.language ?? 'ar') ? '100%' : '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: isRTL(user?.language ?? 'ar') ? '100%' : '-100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 200 }}
              className="fixed inset-y-0 start-0 z-50 w-72 bg-white/90 dark:bg-gray-950/90 backdrop-blur-xl border-e border-border lg:hidden shadow-xl"
            >
              {sidebar}
            </motion.aside>
          </>
        )}
      </AnimatePresence>

      {/* Desktop sidebar */}
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 bg-white/90 dark:bg-gray-950/90 backdrop-blur-xl border-e border-border">
        {sidebar}
      </aside>
      <AgencyHistorySheet open={historyOpen} onOpenChange={setHistoryOpen} />
    </>
  );
}

// ─── Admin Sidebar Nav Group (collapsible) ────────────────────────────────────

function AdminNavGroupItem({
  item,
  currentView,
  onNavigate,
  rtl,
}: {
  item: SidebarNavItem;
  currentView: string;
  onNavigate: (view: string) => void;
  rtl: boolean;
}) {
  const isChildActive = item.children?.some((c) => c.view === currentView) ?? false;
  const [open, setOpen] = useState(isChildActive);
  const Icon = item.icon;
  const ChevronClosed = rtl ? ChevronLeft : ChevronRight;

  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <CollapsibleTrigger asChild>
        <motion.button
          type="button"
          aria-expanded={open}
          whileHover={{ x: 2 }}
          whileTap={{ scale: 0.98 }}
          className={`relative flex items-center gap-3 w-full px-3 py-2.5 rounded-xl text-sm font-semibold transition-all duration-200 ${
            isChildActive
              ? 'bg-amber-50/80 dark:bg-amber-900/20 text-amber-700 dark:text-amber-400'
              : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
          }`}
        >
          <div
            className={`flex items-center justify-center h-7 w-7 rounded-lg transition-colors ${
              isChildActive ? 'bg-amber-200/60 dark:bg-amber-800/30' : 'bg-transparent'
            }`}
          >
            <Icon className={`h-4 w-4 ${isChildActive ? 'text-amber-600 dark:text-amber-400' : ''}`} />
          </div>
          <span className="flex-1 text-start">{item.label}</span>
          <motion.span
            animate={{ rotate: open ? (rtl ? -90 : 90) : 0 }}
            transition={{ duration: 0.2 }}
            className={`flex items-center justify-center h-5 w-5 ${
              isChildActive ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground'
            }`}
          >
            <ChevronClosed className="h-4 w-4" />
          </motion.span>
        </motion.button>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="mt-1 space-y-1">
          {item.children?.map((child) => {
            const childActive = currentView === child.view;
            const ChildIcon = child.icon;
            return (
              <motion.button
                key={child.view}
                type="button"
                onClick={() => onNavigate(child.view)}
                aria-current={childActive ? 'page' : undefined}
                whileHover={{ x: childActive ? 0 : 2 }}
                whileTap={{ scale: 0.98 }}
                className={`relative flex items-center gap-3 w-full ps-8 pe-3 py-2 rounded-xl text-[13px] font-medium transition-all duration-200 ${
                  childActive
                    ? 'bg-gradient-to-r from-amber-100 to-orange-50 dark:from-amber-900/30 dark:to-orange-900/20 text-amber-700 dark:text-amber-400 shadow-sm shadow-amber-500/5'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                }`}
              >
                {childActive && (
                  <motion.div
                    layoutId="admin-sidebar-active"
                    className="absolute start-0 top-1/2 -translate-y-1/2 h-5 w-1.5 rounded-e-full bg-gradient-to-b from-amber-500 to-orange-500 shadow-sm shadow-amber-500/30"
                    transition={{ type: 'spring', stiffness: 350, damping: 30 }}
                  />
                )}
                <div
                  className={`flex items-center justify-center h-6 w-6 rounded-lg transition-colors ${
                    childActive ? 'bg-amber-200/60 dark:bg-amber-800/30' : 'bg-transparent'
                  }`}
                >
                  <ChildIcon className={`h-3.5 w-3.5 ${childActive ? 'text-amber-600 dark:text-amber-400' : ''}`} />
                </div>
                {child.label}
              </motion.button>
            );
          })}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

// ─── Admin Sidebar ────────────────────────────────────────────────────────────

export function AdaptiveAdminSidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const currentView = useAppStore((s) => s.currentView);
  const setView = useAppStore((s) => s.setView);
  const logout = useAppStore((s) => s.logout);
  const user = useAppStore((s) => s.user);
  // Avatar with retry + native-fetch fallback (mobile placeholder fix).
  const { src: avatarSrc, handleError: onAvatarError } = useAvatarSrc(user?.avatarUrl);
  const { t, lang } = useLanguage();
  const { platform, capabilities } = usePlatform();
  const [cmdOpen, setCmdOpen] = useState(false);

  // Cmd+K / Ctrl+K quick-jump palette for all Admin Console views
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setCmdOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // 0.6.51 — body scroll-lock + Escape-to-close while any drawer is open.
  useDrawerChrome(open, onClose);

  const navItems: SidebarNavItem[] = [
    { view: 'admin-dashboard', icon: LayoutDashboard, label: t('dashboard') },
    // Task 2-b: Maps & Location promoted to its own findable entry.
    { view: 'admin-maps', icon: MapPin, label: t('adminMaps') },
    // Task 2: "Database and Storage Management" group — splits the flat
    // Database Manager entry into two subsections: the PostgreSQL console
    // and the on-disk file store browser (Storage Manager).
    {
      view: '__data_storage_group__',
      icon: Database,
      label: t('dataStorageGroup'),
      children: [
        { view: 'admin-db', icon: Database, label: t('dbManagerTitle') },
        { view: 'admin-storage', icon: HardDrive, label: t('storageManagerTitle') },
        // logs-2 (0.6.19): the Logs Manager moved OUT of the Storage Manager
        // into its own page here (realtime analysis + severity + reports).
        { view: 'admin-logs-manager', icon: ScrollText, label: t('logsManagerTitle') },
        { view: 'admin-backups', icon: DatabaseBackup, label: t('backupManagerTitle') },
        // 0.7.25 — Performance Monitoring Engine console (RED/USE + traces
        // + e2e latency + k6 load tests with automatic residue cleanup)
        { view: 'admin-monitoring', icon: Activity, label: t('perfMon.title') },
      ],
    },
    // Task 5: the old monolithic "Platform Settings" long-scroll page became
    // a collapsible sidebar group — one page per section, mirroring the
    // "Managing Sales & Operations" group pattern below. 'admin-settings'
    // stays the first child (General/Overview hub).
    {
      view: '__platform_settings_group__',
      icon: Settings,
      label: t('platformSettings'),
      children: [
        { view: 'admin-settings', icon: Settings2, label: t('settingsGeneral') },
        { view: 'admin-settings-vps', icon: Server, label: t('settingsVps') },
        { view: 'admin-settings-providers', icon: BellRing, label: t('settingsProviders') },
        { view: 'admin-settings-maps', icon: MapPin, label: t('settingsMapsSub') },
        // r21-6 — ONE unified "Payment Center" entry replaces the retired
        // admin-settings-payments (gateway) + admin-settings-financial
        // (financial engine) pair. The old views stay wired but unreachable
        // from this menu.
        { view: 'admin-payment-settings', icon: Wallet, label: t('settingsPaymentCenter') },
        { view: 'admin-settings-security', icon: ShieldCheck, label: t('settingsSecuritySub') },
        // 0.6.164 — Fraud Guard.
        { view: 'admin-settings-fraud', icon: ShieldAlert, label: t('fraudGuardTitle') },
        { view: 'admin-settings-faq', icon: HelpCircle, label: t('settingsFaqSub') },
        { view: 'admin-settings-config', icon: SlidersHorizontal, label: t('settingsSystemConfig') },
        // 0.6.156 — Environment Manager: super-admin secure configuration
        // service for the platform's .env file(s) (masked secrets, password
        // confirmation, backups, audit trail). Platform-level only.
        { view: 'admin-settings-env', icon: FileCog, label: t('settingsEnvSub') },
      ],
    },
    { view: 'admin-app-settings', icon: Smartphone, label: t('publicAppsSettings') },
    { view: 'admin-analytics', icon: BarChart3, label: t('analytics') },
    // Task 5-a: the flat Agencies + Services Management entries became a
    // collapsible group — same pattern as "__platform_settings_group__"
    // above. 'admin-agencies-management' is the first child (hub) and every
    // subsection page shows a back button to it.
    {
      view: '__agencies_management_group__',
      icon: Building2,
      label: t('agenciesManagement' as TranslationKeys),
      children: [
        { view: 'admin-agencies-management', icon: Building2, label: t('agenciesManagement' as TranslationKeys) },
        { view: 'admin-agencies', icon: Building2, label: t('agencies' as TranslationKeys) },
        { view: 'admin-services-management', icon: Tags, label: t('servicesManagement' as TranslationKeys) },
        { view: 'admin-category-manager', icon: LayoutGrid, label: t('agenciesMgmtCategories' as TranslationKeys) },
        { view: 'admin-category-language', icon: Languages, label: t('agenciesMgmtCategoryLanguage' as TranslationKeys) },
        { view: 'admin-translation-agent', icon: Bot, label: t('trAgentTitle' as TranslationKeys) },
      ],
    },
    // 0.6.154 — AI Services Manager is a DEDICATED top-level manager (same
    // level as Agencies Management), not a subsection of the agencies group:
    // it governs platform-wide provider keys + AI service bindings.
    { view: 'admin-ai-services-manager', icon: Sparkles, label: t('aiManagerTitle' as TranslationKeys) },
    // 0.6.157 — Posters Manager: AI poster service console (same dedicated
    // top-level manager level as the AI Services Manager above).
    { view: 'admin-posters-manager', icon: ImageIcon, label: t('postersManagerTitle' as TranslationKeys) },
    { view: 'admin-audit', icon: ClipboardList, label: t('auditLogsPage') },
    // Legal & Agreements — SUPER_ADMIN trilingual legal-document console
    // (edit-publish / download / rollback) + consent ledger.
    { view: 'admin-legal', icon: BookOpen, label: t('adminLegalTitle') },
    { view: 'admin-users', icon: Users, label: t('userManagement') },
    // Support desk — triage/reply incoming complaints, suggestions,
    // questions and notes from customers and agencies.
    { view: 'admin-tickets', icon: LifeBuoy, label: t('supportTickets' as TranslationKeys) },
    {
      view: '__sales_ops_group__',
      icon: Briefcase,
      label: t('managingSalesOps'),
      children: [
        // Task 5 (0.6.53): Billing Manager replaces the old transactions page
        // here (merged transactions + invoices + legal info). The legacy
        // 'admin-transactions' view stays wired for stale hashes.
        { view: 'admin-billing-manager', icon: Wallet, label: t('billingManager') },
        { view: 'admin-subscription-plans', icon: Crown, label: t('subscriptionPlans') },
        { view: 'admin-hardware', icon: Cpu, label: t('hardwareManagement') },
        { view: 'admin-hardware-requests', icon: Package, label: t('hardwareRequests') },
        { view: 'admin-enterprise-requests', icon: MailCheck, label: t('enterpriseContracts') },
      ],
    },
  ];

  const sidebar = (
    <div className="flex flex-col h-full">
      {/* Clean Admin Header */}
      <div className="relative px-4 py-4 border-b border-border overflow-hidden bg-gradient-to-br from-amber-50/80 via-orange-50/40 to-transparent dark:from-amber-950/30 dark:via-orange-950/20 dark:to-transparent">
        <div className="relative flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="h-11 w-11 rounded-xl overflow-hidden shadow-lg shadow-amber-500/10 ring-1 ring-amber-200/50 dark:ring-amber-800/30">
              <img src="/logo.png" alt="BLASTI" width={44} height={44} className="h-full w-full object-contain" />
            </div>
            <div>
              <span className="font-bold text-gradient text-sm">BLASTI</span>
              <p className="text-[10px] text-amber-600 dark:text-amber-400 font-medium">{t('adminPanel' as TranslationKeys)}</p>
            </div>
          </div>
          <Button variant="ghost" size="icon" className="lg:hidden h-8 w-8 relative" onClick={onClose}>
            <X className="h-4 w-4" />
          </Button>
        </div>
        <button
          type="button"
          onClick={() => setCmdOpen(true)}
          className="relative mt-3 flex w-full items-center gap-2 rounded-lg border border-border/70 bg-background/80 px-2.5 py-1.5 text-xs text-muted-foreground hover:text-foreground hover:border-border transition-colors"
        >
          <Search className="h-3.5 w-3.5 shrink-0" />
          <span className="flex-1 text-start truncate">
            {lang === 'ar' ? 'انتقال سريع...' : lang === 'fr' ? 'Aller à...' : 'Quick jump...'}
          </span>
          <kbd dir="ltr" className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
            Ctrl+K
          </kbd>
        </button>
      </div>
      <nav className="flex-1 px-3 py-3 space-y-1 overflow-y-auto">
        {navItems.map((item) => {
          // Task 5 + Task 2: all sentinel-named groups (data & storage,
          // sales ops + platform settings) get the section divider above
          // them — the flat platform-settings entry this check used to test
          // against no longer exists.
          const isGroup = item.view === '__sales_ops_group__' || item.view === '__platform_settings_group__' || item.view === '__data_storage_group__' || item.view === '__agencies_management_group__';
          if (item.children) {
            return (
              <div key={item.view}>
                {isGroup && <div className="my-2 mx-2 border-t border-border/50" />}
                <AdminNavGroupItem
                  item={item}
                  currentView={currentView}
                  rtl={isRTL(user?.language ?? 'ar')}
                  onNavigate={(v) => {
                    setView(v as Parameters<typeof setView>[0]);
                    onClose();
                    if (capabilities.canUseVibration) triggerHaptic();
                  }}
                />
              </div>
            );
          }
          const active = currentView === item.view;
          const Icon = item.icon;
          return (
            <div key={item.view}>
              <motion.button
                onClick={() => {
                  setView(item.view as Parameters<typeof setView>[0]);
                  onClose();
                  if (capabilities.canUseVibration) triggerHaptic();
                }}
                aria-current={active ? 'page' : undefined}
                whileHover={{ x: active ? 0 : 2 }}
                whileTap={{ scale: 0.98 }}
                className={`relative flex items-center gap-3 w-full px-3 py-2.5 rounded-xl text-sm font-medium transition-all duration-200 ${
                  active
                    ? 'bg-gradient-to-r from-amber-100 to-orange-50 dark:from-amber-900/30 dark:to-orange-900/20 text-amber-700 dark:text-amber-400 shadow-sm shadow-amber-500/5'
                    : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground'
                }`}
              >
                {active && (
                  <motion.div
                    layoutId="admin-sidebar-active"
                    className="absolute start-0 top-1/2 -translate-y-1/2 h-6 w-1.5 rounded-e-full bg-gradient-to-b from-amber-500 to-orange-500 shadow-sm shadow-amber-500/30"
                    transition={{ type: 'spring', stiffness: 350, damping: 30 }}
                  />
                )}
                <div className={`flex items-center justify-center h-7 w-7 rounded-lg transition-colors ${
                  active
                    ? 'bg-amber-200/60 dark:bg-amber-800/30'
                    : 'bg-transparent'
                }`}>
                  <Icon className={`h-4 w-4 ${active ? 'text-amber-600 dark:text-amber-400' : ''}`} />
                </div>
                {item.label}
              </motion.button>
            </div>
          );
        })}
      </nav>
      <div className="mx-3 border-t border-border" />
      <div className="px-3 py-3 space-y-1">
        <div className="flex items-center gap-2.5 px-3 py-2.5 rounded-xl bg-muted/30">
          <div className="relative h-9 w-9 rounded-full bg-gradient-to-br from-amber-100 to-orange-100 dark:from-amber-900/40 dark:to-orange-900/30 flex items-center justify-center overflow-hidden ring-2 ring-amber-200/50 dark:ring-amber-800/30">
            {avatarSrc ? (
              <img key={avatarSrc} src={avatarSrc} alt={user?.fullName} width={36} height={36} className="h-full w-full object-cover" onError={onAvatarError} />
            ) : (
              <ShieldCheck className="h-4 w-4 text-amber-700 dark:text-amber-400" />
            )}
            <div className="absolute -bottom-0.5 -end-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-gray-950" />
          </div>
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium text-foreground truncate">{user?.fullName}</p>
            <p className="text-[11px] text-muted-foreground truncate">{t('superAdmin')}</p>
          </div>
        </div>
        {/* 0.6.20 — desktop-only fresh-install reset (renders null on web/mobile) */}
        <ResetAppDataButton onDismiss={onClose} />
        <button
          onClick={() => { logout(); onClose(); }}
          className="flex items-center gap-3 w-full px-3 py-2 rounded-xl text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/10 transition-colors"
        >
          <LogOut className="h-5 w-5" />
          {t('logout')}
        </button>
      </div>
    </div>
  );

  const commandPalette = (
    <CommandDialog
      open={cmdOpen}
      onOpenChange={setCmdOpen}
      title={lang === 'ar' ? 'انتقال سريع بين صفحات المشرف' : lang === 'fr' ? 'Navigation rapide admin' : 'Admin Quick Jump'}
      description={lang === 'ar' ? 'ابحث عن أي صفحة أو إعداد للانتقال إليه فوراً' : lang === 'fr' ? 'Recherchez une page ou un paramètre' : 'Search any admin page or setting'}
    >
      <CommandInput
        placeholder={lang === 'ar' ? 'ابحث عن صفحة (المستخدمون، السجلات، الفواتير...)' : lang === 'fr' ? 'Rechercher une page...' : 'Search admin pages...'}
      />
      <CommandList>
        <CommandEmpty>
          {lang === 'ar' ? 'لا توجد نتائج مطابقة' : lang === 'fr' ? 'Aucun résultat' : 'No matching pages'}
        </CommandEmpty>
        <CommandGroup heading={lang === 'ar' ? 'الصفحات الرئيسية' : lang === 'fr' ? 'Pages principales' : 'Pages'}>
          {navItems
            .filter((item) => !item.children)
            .map((item) => {
              const Icon = item.icon;
              return (
                <CommandItem
                  key={item.view}
                  value={item.label}
                  onSelect={() => {
                    setView(item.view as Parameters<typeof setView>[0]);
                    setCmdOpen(false);
                    onClose();
                  }}
                >
                  <Icon className="h-4 w-4 me-2 text-muted-foreground" />
                  <span>{item.label}</span>
                </CommandItem>
              );
            })}
        </CommandGroup>
        {navItems
          .filter((item) => item.children && item.children.length > 0)
          .map((group) => (
            <CommandGroup key={group.view} heading={group.label}>
              {group.children!.map((child) => {
                const ChildIcon = child.icon;
                return (
                  <CommandItem
                    key={child.view}
                    value={`${group.label} ${child.label}`}
                    onSelect={() => {
                      setView(child.view as Parameters<typeof setView>[0]);
                      setCmdOpen(false);
                      onClose();
                    }}
                  >
                    <ChildIcon className="h-4 w-4 me-2 text-muted-foreground" />
                    <span>{child.label}</span>
                  </CommandItem>
                );
              })}
            </CommandGroup>
          ))}
      </CommandList>
    </CommandDialog>
  );

  // ── Mobile (Capacitor): Hamburger menu with slide-out drawer ──
  if (platform.isMobile) {
    return (
      <>
        {commandPalette}
        <Sheet open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
          <SheetContent
            side={isRTL(user?.language ?? 'ar') ? 'right' : 'left'}
            // 0.6.51 — suppress the built-in top-corner Close: the sidebar
            // header already renders its own X (and in RTL the built-in one
            // landed on the logo block).
            className="w-72 p-0 [&>button]:hidden"
          >
            <SheetHeader className="sr-only">
              <SheetTitle>Navigation</SheetTitle>
            </SheetHeader>
            {sidebar}
          </SheetContent>
        </Sheet>
        <MobileBottomActionBar
          onMenuOpen={() => useAppStore.getState().toggleSidebar()}
          onHome={() => { setView('admin-dashboard'); onClose(); }}
          onSecondary={() => { setView('admin-users'); onClose(); }}
          secondaryLabel={t('userManagement')}
          secondaryIcon={Users}
          t={t}
        />
      </>
    );
  }

  // ── Desktop (Electron) & Web: Full persistent sidebar ──
  return (
    <>
      {commandPalette}
      <AnimatePresence>
        {open && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              className="fixed inset-0 z-40 bg-black/50 lg:hidden"
              onClick={onClose}
            />
            <motion.aside
              initial={{ x: isRTL(user?.language ?? 'ar') ? '100%' : '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: isRTL(user?.language ?? 'ar') ? '100%' : '-100%' }}
              transition={{ type: 'spring', damping: 25, stiffness: 200 }}
              className="fixed inset-y-0 start-0 z-50 w-72 bg-white/90 dark:bg-gray-950/90 backdrop-blur-xl border-e border-border lg:hidden shadow-xl"
            >
              {sidebar}
            </motion.aside>
          </>
        )}
      </AnimatePresence>
      <aside className="hidden lg:flex lg:flex-col lg:w-64 lg:fixed lg:inset-y-0 bg-white/90 dark:bg-gray-950/90 backdrop-blur-xl border-e border-border">
        {sidebar}
      </aside>
    </>
  );
}
