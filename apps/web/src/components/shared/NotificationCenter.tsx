'use client';

/**
 * NotificationCenter — agency/admin notification bell + slide-out panel
 * (0.6.131 complete redesign).
 *
 * Design system shared with the customer platform (notification-bell.tsx +
 * customer-notifications.tsx): glass tiles, gradient type icons, spring
 * physics, sticky date groups, hover row actions.
 *
 * What changed vs the previous build:
 *   - TRILINGUAL copy (ar/fr/en) — the old panel hardcoded Arabic
 *   - "Clear all" actually CLEARS (the old button called markAllAsRead)
 *   - All / Unread filter chips
 *   - per-row hover actions: mark-read + delete
 *   - Escape closes + body scroll lock while open
 *   - the trigger is the shared NotificationBell (same design everywhere)
 *
 * Data contract unchanged: useNotifications() (+ optional userId for the
 * realtime room).
 */

import { useState, useCallback, useMemo, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { motion, AnimatePresence } from 'framer-motion';
import { useLanguage } from '@/hooks/use-language';
import { isRTL } from '@/i18n';
import { useNotifications } from '@/hooks/use-notifications';
import { NotificationBell } from '@/components/shared/notification-bell';
import { localizeNotificationTitle, localizeNotificationBody } from '@/lib/notification-copy';
import type { Notification } from '@/hooks/use-notifications';
import {
  Bell,
  X,
  CheckCheck,
  Check,
  Trash2,
  Ticket,
  Users,
  Megaphone,
  BellRing,
  RefreshCw,
  Loader2,
  ChevronDown,
  AlertCircle,
  Inbox,
  CheckCircle2,
  AlertTriangle,
  Info,
  Sparkles,
} from 'lucide-react';

// ─── Trilingual copy ───────────────────────────────────────────────────────

type Lang = 'ar' | 'fr' | 'en';

const COPY = {
  title: { ar: 'الإشعارات', fr: 'Notifications', en: 'Notifications' },
  unreadSuffix: { ar: 'غير مقروء', fr: 'non lues', en: 'unread' },
  filterAll: { ar: 'الكل', fr: 'Toutes', en: 'All' },
  filterUnread: { ar: 'غير مقروءة', fr: 'Non lues', en: 'Unread' },
  refresh: { ar: 'تحديث', fr: 'Actualiser', en: 'Refresh' },
  close: { ar: 'إغلاق', fr: 'Fermer', en: 'Close' },
  markAllRead: { ar: 'قراءة الكل', fr: 'Tout marquer comme lu', en: 'Mark all read' },
  marking: { ar: 'جارٍ التحديث...', fr: 'Mise à jour...', en: 'Updating...' },
  clearAll: { ar: 'مسح الكل', fr: 'Tout effacer', en: 'Clear all' },
  clearing: { ar: 'جارٍ المسح...', fr: 'Suppression...', en: 'Clearing...' },
  emptyTitle: { ar: 'لا توجد إشعارات', fr: 'Aucune notification', en: 'No notifications' },
  emptyBody: {
    ar: 'ستظهر الإشعارات الجديدة هنا عند وصولها',
    fr: 'Les nouvelles notifications apparaîtront ici',
    en: 'New notifications will appear here',
  },
  emptyFiltered: {
    ar: 'كل الإشعارات مقروءة — أحسنت!',
    fr: 'Tout est lu — bien joué !',
    en: "You're all caught up!",
  },
  retry: { ar: 'إعادة المحاولة', fr: 'Réessayer', en: 'Retry' },
  loadMore: { ar: 'تحميل المزيد', fr: 'Charger plus', en: 'Load more' },
  loading: { ar: 'جارٍ التحميل...', fr: 'Chargement...', en: 'Loading...' },
  today: { ar: 'اليوم', fr: "Aujourd'hui", en: 'Today' },
  yesterday: { ar: 'أمس', fr: 'Hier', en: 'Yesterday' },
  earlier: { ar: 'أقدم', fr: 'Plus tôt', en: 'Earlier' },
  now: { ar: 'الآن', fr: "à l'instant", en: 'now' },
  minAgo: { ar: 'د', fr: 'min', en: 'm' },
  hourAgo: { ar: 'س', fr: 'h', en: 'h' },
  dayAgo: { ar: 'ي', fr: 'j', en: 'd' },
  footerHint: {
    ar: 'انقر على الإشعار لتحديده كمقروء',
    fr: 'Cliquez pour marquer comme lu',
    en: 'Click a notification to mark it read',
  },
  offline: { ar: 'غير متصل', fr: 'Hors ligne', en: 'Offline' },
  markRead: { ar: 'تحديد كمقروء', fr: 'Marquer comme lu', en: 'Mark read' },
  remove: { ar: 'حذف', fr: 'Supprimer', en: 'Delete' },
  bellLabel: { ar: 'الإشعارات', fr: 'Notifications', en: 'Notifications' },
} as const;

const t3 = (lang: string, key: keyof typeof COPY): string => {
  const l: Lang = lang === 'fr' ? 'fr' : lang === 'ar' ? 'ar' : 'en';
  return COPY[key][l];
};

// ─── Time formatting ──────────────────────────────────────────────────────

function formatTimeAgo(date: Date, lang: string): string {
  const diff = Math.floor((Date.now() - date.getTime()) / 1000);
  const l: Lang = lang === 'fr' ? 'fr' : lang === 'ar' ? 'ar' : 'en';
  if (diff < 60) return COPY.now[l];
  if (diff < 3600) return `${Math.floor(diff / 60)}${COPY.minAgo[l]}`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}${COPY.hourAgo[l]}`;
  return `${Math.floor(diff / 86400)}${COPY.dayAgo[l]}`;
}

// ─── Date Grouping ─────────────────────────────────────────────────────────

type DateGroup = 'today' | 'yesterday' | 'earlier';

function getDateGroup(date: Date): DateGroup {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const yesterday = new Date(today.getTime() - 86400000);
  const notifDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());

  if (notifDate.getTime() >= today.getTime()) return 'today';
  if (notifDate.getTime() >= yesterday.getTime()) return 'yesterday';
  return 'earlier';
}

function groupNotificationsByDate(
  notifs: Notification[],
  lang: string,
): { group: DateGroup; label: string; items: Notification[] }[] {
  const groups = new Map<DateGroup, Notification[]>();

  for (const n of notifs) {
    const g = getDateGroup(n.time);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g)!.push(n);
  }

  const labelMap: Record<DateGroup, string> = {
    today: t3(lang, 'today'),
    yesterday: t3(lang, 'yesterday'),
    earlier: t3(lang, 'earlier'),
  };

  const order: DateGroup[] = ['today', 'yesterday', 'earlier'];
  return order
    .filter(g => groups.has(g))
    .map(g => ({ group: g, label: labelMap[g], items: groups.get(g)! }));
}

// ─── Notification Icon Component ──────────────────────────────────────────

function NotificationIcon({ type }: { type: Notification['type'] }) {
  switch (type) {
    case 'turn':
      return (
        <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-emerald-400 to-teal-500 flex items-center justify-center shadow-md shadow-emerald-500/20 flex-shrink-0">
          <BellRing className="h-5 w-5 text-white" />
        </div>
      );
    case 'queue':
      return (
        <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-teal-400 to-cyan-500 flex items-center justify-center shadow-md shadow-teal-500/20 flex-shrink-0">
          <Ticket className="h-5 w-5 text-white" />
        </div>
      );
    case 'success':
      return (
        <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-emerald-400 to-emerald-600 flex items-center justify-center shadow-md shadow-emerald-500/20 flex-shrink-0">
          <CheckCircle2 className="h-5 w-5 text-white" />
        </div>
      );
    case 'warning':
      return (
        <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center shadow-md shadow-amber-500/20 flex-shrink-0">
          <AlertTriangle className="h-5 w-5 text-white" />
        </div>
      );
    case 'error':
      return (
        <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-rose-400 to-rose-600 flex items-center justify-center shadow-md shadow-rose-500/20 flex-shrink-0">
          <AlertCircle className="h-5 w-5 text-white" />
        </div>
      );
    case 'info':
      return (
        <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-cyan-400 to-cyan-600 flex items-center justify-center shadow-md shadow-cyan-500/20 flex-shrink-0">
          <Info className="h-5 w-5 text-white" />
        </div>
      );
    case 'system':
      return (
        <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-cyan-400 to-emerald-500 flex items-center justify-center shadow-md shadow-cyan-500/20 flex-shrink-0">
          <Megaphone className="h-5 w-5 text-white" />
        </div>
      );
    default:
      return (
        <div className="h-10 w-10 rounded-2xl bg-gradient-to-br from-gray-300 to-gray-400 flex items-center justify-center shadow-md flex-shrink-0">
          <Users className="h-5 w-5 text-white" />
        </div>
      );
  }
}

// ─── Status Dot ────────────────────────────────────────────────────────────

function StatusDot({ type, read }: { type: Notification['type']; read: boolean }) {
  if (read) return null;
  const colors: Record<string, string> = {
    turn: 'bg-emerald-500 shadow-emerald-400/50',
    queue: 'bg-teal-500 shadow-teal-400/50',
    system: 'bg-cyan-500 shadow-cyan-400/50',
    success: 'bg-emerald-500 shadow-emerald-400/50',
    warning: 'bg-amber-500 shadow-amber-400/50',
    error: 'bg-rose-500 shadow-rose-400/50',
    info: 'bg-cyan-500 shadow-cyan-400/50',
  };
  const color = colors[type] || colors.system;
  return (
    <div className="relative flex-shrink-0">
      <div className={`h-2 w-2 rounded-full ${color} shadow-sm`} />
      <div className={`absolute inset-0 h-2 w-2 rounded-full ${color} animate-ping opacity-40`} />
    </div>
  );
}

// ─── Empty State ───────────────────────────────────────────────────────────

function EmptyState({ filtered, lang }: { filtered: boolean; lang: string }) {
  return (
    <motion.div
      initial={{ opacity: 0, y: 20 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.4 }}
      className="flex flex-col items-center justify-center py-20 px-6 text-center"
    >
      {/* Illustrated bell with sparkle rings */}
      <div className="relative mb-6">
        <motion.div
          animate={{ y: [-6, 6, -6] }}
          transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}
          className="relative"
        >
          <div className="h-24 w-24 rounded-3xl bg-gradient-to-br from-emerald-100 to-teal-100 dark:from-emerald-900/30 dark:to-teal-900/30 flex items-center justify-center shadow-xl shadow-emerald-500/10">
            {filtered ? (
              <CheckCircle2 className="h-10 w-10 text-emerald-500 dark:text-emerald-400" />
            ) : (
              <Bell className="h-10 w-10 text-emerald-500 dark:text-emerald-400" />
            )}
          </div>
        </motion.div>

        {/* Floating sparkle rings */}
        <motion.div
          className="absolute -top-2 -end-2 h-6 w-6 rounded-full bg-teal-400/20 dark:bg-teal-400/10 flex items-center justify-center"
          animate={{ scale: [1, 1.3, 1], opacity: [0.4, 0.8, 0.4] }}
          transition={{ duration: 2.5, repeat: Infinity, ease: 'easeInOut' }}
        >
          <Sparkles className="h-3 w-3 text-teal-500 dark:text-teal-400" />
        </motion.div>
        <motion.div
          className="absolute -bottom-1 -start-3 h-5 w-5 rounded-full bg-emerald-400/20 dark:bg-emerald-400/10 flex items-center justify-center"
          animate={{ scale: [1, 1.4, 1], opacity: [0.3, 0.7, 0.3] }}
          transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut', delay: 0.8 }}
        >
          <CheckCheck className="h-2.5 w-2.5 text-emerald-500 dark:text-emerald-400" />
        </motion.div>
        <motion.div
          className="absolute top-1/2 -start-6 h-4 w-4 rounded-full bg-cyan-400/15 dark:bg-cyan-400/10"
          animate={{ scale: [1, 1.5, 1], opacity: [0.2, 0.5, 0.2] }}
          transition={{ duration: 4, repeat: Infinity, ease: 'easeInOut', delay: 1.5 }}
        />
      </div>

      <p className="text-base font-bold text-foreground mb-1.5">
        {filtered ? t3(lang, 'emptyFiltered') : t3(lang, 'emptyTitle')}
      </p>
      {!filtered && (
        <p className="text-sm text-muted-foreground max-w-[220px] leading-relaxed">
          {t3(lang, 'emptyBody')}
        </p>
      )}

      {/* Decorative dots */}
      <div className="flex items-center gap-1.5 mt-4">
        {[0, 1, 2].map(i => (
          <motion.div
            key={i}
            className="h-1.5 w-1.5 rounded-full bg-emerald-300 dark:bg-emerald-700"
            animate={{ opacity: [0.3, 1, 0.3] }}
            transition={{ duration: 1.5, repeat: Infinity, ease: 'easeInOut', delay: i * 0.3 }}
          />
        ))}
      </div>
    </motion.div>
  );
}

// ─── Loading Skeleton ──────────────────────────────────────────────────────

function NotificationSkeleton() {
  return (
    <div className="px-5 py-4">
      <div className="flex items-start gap-3">
        <Skeleton className="h-10 w-10 rounded-2xl flex-shrink-0" />
        <div className="flex-1 space-y-2">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-2 w-16" />
        </div>
      </div>
    </div>
  );
}

// ─── Date Group Header ─────────────────────────────────────────────────────

function DateGroupHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="sticky top-0 z-10 px-5 py-2 bg-background/95 backdrop-blur-sm border-b border-border/30">
      <div className="flex items-center gap-2">
        <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 uppercase tracking-wide">{label}</span>
        <span className="text-[9px] text-muted-foreground bg-emerald-50 dark:bg-emerald-900/20 px-1.5 py-0.5 rounded-full font-medium">{count}</span>
        <div className="flex-1 h-px bg-gradient-to-l from-transparent via-border/40 to-transparent" />
      </div>
    </div>
  );
}

// ─── Filter chips (All / Unread) ───────────────────────────────────────────

function FilterChip({
  active,
  label,
  count,
  onClick,
}: {
  active: boolean;
  label: string;
  count: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`relative inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-semibold transition-all duration-200 ${
        active
          ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow-sm shadow-emerald-500/30'
          : 'bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground'
      }`}
    >
      {label}
      <span className={`tabular-nums ${active ? 'opacity-85' : 'opacity-60'}`}>{count}</span>
    </button>
  );
}

// ─── Main Component ────────────────────────────────────────────────────────

interface NotificationCenterProps {
  /** Optional className for the trigger button container */
  className?: string;
  /** Optional user ID for real-time room joining */
  userId?: string;
}

export function NotificationCenter({ className, userId }: NotificationCenterProps) {
  const { lang } = useLanguage();
  const rtl = isRTL(lang);
  const [isOpen, setIsOpen] = useState(false);
  // 0.6.131 — All / Unread filter chips
  const [filter, setFilter] = useState<'all' | 'unread'>('all');

  // 0.6.77 — self-close when the view swaps underneath us (setView fires
  // blasti:view-changed). The panel renders a fixed full-viewport backdrop
  // that swallows wheel/touch; surviving a programmatic navigation left the
  // next view unable to scroll until refresh.
  useEffect(() => {
    const closePanel = () => setIsOpen(false);
    window.addEventListener('blasti:view-changed', closePanel);
    return () => window.removeEventListener('blasti:view-changed', closePanel);
  }, []);

  // 0.6.131 — Escape closes the panel
  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen]);

  // 0.6.131 — body scroll lock while the panel is open
  useEffect(() => {
    if (!isOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [isOpen]);

  const {
    notifications,
    unreadCount,
    loading,
    refreshing,
    error,
    hasMore,
    loadingMore,
    markingAllRead,
    clearingAll,
    markAsRead,
    markAllAsRead,
    refetch,
    loadMore,
    deleteNotification,
    clearAll,
  } = useNotifications(userId);

  // ─── Filtered + grouped notifications ───────────────────────────────────
  const visibleNotifications = useMemo(
    () => (filter === 'unread' ? notifications.filter(n => !n.read) : notifications),
    [notifications, filter],
  );
  const groupedNotifications = useMemo(
    () => groupNotificationsByDate(visibleNotifications, lang),
    [visibleNotifications, lang],
  );

  // ─── Handle notification click ──────────────────────────────────────────
  const handleNotificationClick = useCallback(async (id: string, read: boolean) => {
    if (!read) {
      await markAsRead(id);
    }
  }, [markAsRead]);

  // ─── Handle row delete ──────────────────────────────────────────────────
  const handleRowDelete = useCallback(async (id: string) => {
    await deleteNotification(id);
  }, [deleteNotification]);

  // 0.6.131 — the backdrop + slide-out panel render through a PORTAL on
  // document.body. The bell trigger sits inside AppHeader, which is wrapped
  // in framer-motion (a residual transform) + backdrop-blur — a transformed
  // ancestor turns `position: fixed` descendants into header-relative boxes
  // (browser-verified regression: the panel collapsed to a 56px strip).
  // Portaling escapes every ancestor containing-block on every platform.
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setPortalTarget(document.body);
  }, []);

  return (
    <>
      {/* Bell Icon Button — shared modern trigger */}
      <div className={className}>
        <NotificationBell
          unreadCount={unreadCount}
          onClick={() => setIsOpen(true)}
          label={t3(lang, 'bellLabel')}
        />
      </div>

      {/* Backdrop + slide-out panel — PORTALED to document.body (see note
          above: a transformed/blurred ancestor traps position:fixed). */}
      {portalTarget && createPortal(
        <>
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            className="fixed inset-0 z-[9998] bg-black/30 dark:bg-black/50 backdrop-blur-sm"
            onClick={() => setIsOpen(false)}
          />
        )}
      </AnimatePresence>

      {/* Slide-out Panel — spring physics, glass surfaces */}
      <AnimatePresence>
        {isOpen && (
          <motion.div
            role="dialog"
            aria-label={t3(lang, 'title')}
            initial={{ x: rtl ? '-100%' : '100%', opacity: 0 }}
            animate={{ x: 0, opacity: 1 }}
            exit={{ x: rtl ? '-100%' : '100%', opacity: 0 }}
            transition={{ type: 'spring', stiffness: 260, damping: 28, mass: 0.8 }}
            className="fixed top-0 end-0 bottom-0 z-[9999] w-full max-w-md bg-background shadow-2xl shadow-emerald-500/5 border-s border-border/50 flex flex-col"
          >
            {/* Header — brand tile + counts + controls */}
            <div className="relative overflow-hidden px-5 py-4 border-b border-border/50">
              {/* soft gradient wash */}
              <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-emerald-500/10 via-teal-500/5 to-transparent dark:from-emerald-500/10 dark:via-teal-500/5" aria-hidden="true" />
              <div className="relative flex items-center justify-between gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <motion.div
                    className="h-10 w-10 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-500 flex items-center justify-center shadow-md shadow-emerald-500/25"
                    whileHover={{ rotate: [0, -10, 10, 0] }}
                    transition={{ duration: 0.4 }}
                  >
                    <Bell className="h-5 w-5 text-white" />
                  </motion.div>
                  <div className="min-w-0">
                    <h2 className="text-base font-bold text-foreground leading-tight">{t3(lang, 'title')}</h2>
                    <p className="text-[11px] text-muted-foreground">
                      {unreadCount > 0
                        ? `${unreadCount} ${t3(lang, 'unreadSuffix')}`
                        : t3(lang, 'emptyFiltered')}
                    </p>
                  </div>
                  {unreadCount > 0 && (
                    <Badge className="bg-gradient-to-r from-emerald-500 to-teal-500 text-white text-[10px] px-2 py-0.5 border-0 shadow-sm shadow-emerald-500/20">
                      {unreadCount > 99 ? '99+' : unreadCount}
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-9 w-9 rounded-xl hover:bg-emerald-50 dark:hover:bg-emerald-900/20 transition-colors"
                    onClick={refetch}
                    disabled={refreshing}
                    aria-label={t3(lang, 'refresh')}
                  >
                    <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-9 w-9 rounded-xl hover:bg-muted transition-colors"
                    onClick={() => setIsOpen(false)}
                    aria-label={t3(lang, 'close')}
                  >
                    <X className="h-4 w-4" />
                  </Button>
                </div>
              </div>

              {/* Filter chips + bulk actions */}
              <div className="relative mt-3 flex items-center gap-2">
                <FilterChip
                  active={filter === 'all'}
                  label={t3(lang, 'filterAll')}
                  count={notifications.length}
                  onClick={() => setFilter('all')}
                />
                <FilterChip
                  active={filter === 'unread'}
                  label={t3(lang, 'filterUnread')}
                  count={unreadCount}
                  onClick={() => setFilter('unread')}
                />
                <div className="flex-1" />
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2.5 text-[11px] gap-1 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 rounded-lg disabled:opacity-40"
                  onClick={markAllAsRead}
                  disabled={unreadCount === 0 || markingAllRead}
                  title={t3(lang, 'markAllRead')}
                >
                  <motion.span
                    animate={markingAllRead ? { rotate: [0, 360] } : {}}
                    transition={{ duration: 0.6, repeat: markingAllRead ? Infinity : 0, ease: 'linear' }}
                    className="inline-flex"
                  >
                    <CheckCheck className="h-3.5 w-3.5" />
                  </motion.span>
                  <span className="hidden sm:inline">
                    {markingAllRead ? t3(lang, 'marking') : t3(lang, 'markAllRead')}
                  </span>
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2.5 text-[11px] gap-1 text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-900/20 rounded-lg disabled:opacity-40"
                  onClick={clearAll}
                  disabled={notifications.length === 0 || clearingAll}
                  title={t3(lang, 'clearAll')}
                >
                  {clearingAll ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                  <span className="hidden sm:inline">
                    {clearingAll ? t3(lang, 'clearing') : t3(lang, 'clearAll')}
                  </span>
                </Button>
              </div>
            </div>

            {/* Error State */}
            {error && (
              <motion.div
                initial={{ opacity: 0, y: -10 }}
                animate={{ opacity: 1, y: 0 }}
                className="mx-5 mt-3 flex items-center gap-2 px-3 py-2.5 rounded-xl bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800/30"
              >
                <AlertCircle className="h-4 w-4 text-red-500 flex-shrink-0" />
                <p className="text-xs text-red-700 dark:text-red-400 flex-1">{error}</p>
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-6 px-2 text-[10px] text-red-600 hover:bg-red-100 dark:hover:bg-red-900/30 rounded-md"
                  onClick={refetch}
                >
                  {t3(lang, 'retry')}
                </Button>
              </motion.div>
            )}

            {/* Notification List */}
            <div className="flex-1 overflow-hidden">
              {loading ? (
                <div className="divide-y divide-border/30">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <NotificationSkeleton key={i} />
                  ))}
                </div>
              ) : visibleNotifications.length === 0 ? (
                <EmptyState filtered={filter === 'unread' && notifications.length > 0} lang={lang} />
              ) : (
                <ScrollArea className="h-full">
                  {groupedNotifications.map((group, gIdx) => (
                    <div key={group.group}>
                      <DateGroupHeader label={group.label} count={group.items.length} />
                      <div className="divide-y divide-border/30">
                        {group.items.map((notif, idx) => {
                          const globalIdx = gIdx * 10 + idx;
                          return (
                            <motion.div
                              key={notif.id}
                              layout="position"
                              initial={{ opacity: 0, x: rtl ? -24 : 24 }}
                              animate={{ opacity: 1, x: 0 }}
                              exit={{ opacity: 0, height: 0 }}
                              transition={{
                                delay: Math.min(globalIdx * 0.03, 0.4),
                                type: 'spring',
                                stiffness: 240,
                                damping: 24,
                              }}
                              className={`group/row relative px-5 py-4 transition-colors duration-200 cursor-pointer ${
                                !notif.read
                                  ? 'bg-gradient-to-r from-emerald-50/50 via-teal-50/20 to-transparent dark:from-emerald-950/15 dark:via-teal-950/5 rtl:bg-gradient-to-l'
                                  : 'hover:bg-muted/40'
                              }`}
                              onClick={() => handleNotificationClick(notif.id, notif.read)}
                            >
                              {/* Unread indicator bar */}
                              <AnimatePresence>
                                {!notif.read && (
                                  <motion.div
                                    initial={{ scaleY: 0 }}
                                    animate={{ scaleY: 1 }}
                                    exit={{ scaleY: 0, opacity: 0 }}
                                    transition={{ duration: 0.3 }}
                                    className="absolute top-1.5 bottom-1.5 start-0 w-1 bg-gradient-to-b from-emerald-400 to-teal-500 rounded-e-full origin-center"
                                  />
                                )}
                              </AnimatePresence>
                              <div className="flex items-start gap-3">
                                <motion.div
                                  whileHover={{ scale: 1.08, rotate: -4 }}
                                  transition={{ type: 'spring', stiffness: 400, damping: 20 }}
                                >
                                  <NotificationIcon type={notif.type} />
                                </motion.div>
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2 mb-0.5">
                                    <p className={`text-sm truncate ${!notif.read ? 'font-bold text-foreground' : 'font-medium text-foreground/80'}`}>
                                      {localizeNotificationTitle(notif.title, lang)}
                                    </p>
                                    <StatusDot type={notif.type} read={notif.read} />
                                  </div>
                                  <p className="text-xs text-muted-foreground line-clamp-2 leading-relaxed">{localizeNotificationBody(notif.body, lang)}</p>
                                  <div className="flex items-center gap-2 mt-1.5">
                                    <p className="text-[10px] text-muted-foreground/70 tabular-nums">
                                      {formatTimeAgo(notif.time, lang)}
                                    </p>
                                    {/* 0.6.131 — row actions (appear on hover,
                                        always visible on touch via group-hover
                                        fallback: opacity transitions) */}
                                    <div className="flex items-center gap-0.5 opacity-0 group-hover/row:opacity-100 focus-within:opacity-100 max-md:opacity-70 transition-opacity">
                                      {!notif.read && (
                                        <button
                                          type="button"
                                          onClick={(e) => { e.stopPropagation(); handleNotificationClick(notif.id, notif.read); }}
                                          className="h-6 w-6 inline-flex items-center justify-center rounded-md text-emerald-600 hover:bg-emerald-100 dark:hover:bg-emerald-900/30 transition-colors"
                                          title={t3(lang, 'markRead')}
                                          aria-label={t3(lang, 'markRead')}
                                        >
                                          <Check className="h-3.5 w-3.5" />
                                        </button>
                                      )}
                                      <button
                                        type="button"
                                        onClick={(e) => { e.stopPropagation(); handleRowDelete(notif.id); }}
                                        className="h-6 w-6 inline-flex items-center justify-center rounded-md text-rose-500 hover:bg-rose-100 dark:hover:bg-rose-900/30 transition-colors"
                                        title={t3(lang, 'remove')}
                                        aria-label={t3(lang, 'remove')}
                                      >
                                        <Trash2 className="h-3.5 w-3.5" />
                                      </button>
                                    </div>
                                  </div>
                                </div>
                              </div>
                            </motion.div>
                          );
                        })}
                      </div>
                    </div>
                  ))}

                  {/* Load More Button */}
                  {hasMore && filter === 'all' && (
                    <div className="px-5 py-3 flex justify-center">
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-8 px-4 text-[11px] gap-1.5 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/20 rounded-lg"
                        onClick={loadMore}
                        disabled={loadingMore}
                      >
                        {loadingMore ? (
                          <>
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            {t3(lang, 'loading')}
                          </>
                        ) : (
                          <>
                            <ChevronDown className="h-3.5 w-3.5" />
                            {t3(lang, 'loadMore')}
                          </>
                        )}
                      </Button>
                    </div>
                  )}

                  {/* Bottom spacer */}
                  <div className="h-4" />
                </ScrollArea>
              )}
            </div>

            {/* Footer */}
            {visibleNotifications.length > 0 && !loading && (
              <div className="border-t border-border/50 px-5 py-3 bg-muted/30">
                <div className="flex items-center justify-between">
                  <p className="text-[10px] text-muted-foreground flex items-center gap-1.5">
                    <Inbox className="h-3 w-3" />
                    {t3(lang, 'footerHint')}
                  </p>
                  {error && (
                    <div className="flex items-center gap-1 text-[10px] text-amber-600 dark:text-amber-400">
                      <AlertCircle className="h-3 w-3" />
                      {t3(lang, 'offline')}
                    </div>
                  )}
                </div>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
        </>,
        portalTarget,
      )}
    </>
  );
}
