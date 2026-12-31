'use client';
import { fetchWithRetry } from '@/lib/fetch-with-retry';

import { useState, useEffect, useCallback, useRef } from 'react';
import { motion, AnimatePresence, type Variants } from 'framer-motion';
import { useAppStore } from '@/store/use-app-store';
import { apiClient } from '@/lib/api-client';
import { useLanguage } from '@/hooks/use-language'
import { type TranslationKeys } from '@/i18n';;
import { useRealtime } from '@/hooks/use-realtime';
import { debounceTrailing } from '@/lib/debounce';
import { SlideToConfirm } from '@/components/shared/slide-to-confirm';
import {
  PhoneCall, Users, Clock, CheckCircle2, Pause, Play,
  UserX, UserPlus, Volume2, VolumeX, Wifi, WifiOff,
  RefreshCw, Loader2, Lock, LogIn, ImagePlus, ChevronDown, ChevronUp, XCircle
} from 'lucide-react';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api-fetch';
import { isApiUnreachable, isBothUnreachable } from '@/lib/api-client';
import { logQueue } from '@/lib/remote-logger';
import { isQueueAccessible } from '@/hooks/use-subscription';
import { CreateAgencyForm } from '@/components/agency/create-agency-form';
// 0.6.157 — AI Poster Service studio dialog (prominent Create Poster CTA).
import { PosterStudioDialog } from '@/components/agency/poster-studio';

// ─── Types ─────────────────────────────────────────────────────────────────

interface SimpleMobileDashboardProps {
  agencyId: string;
  onNavigateToSettings?: () => void;
}

interface QueueStats {
  currentlyWaiting: number;
  servedToday: number;
  avgWaitTime: number;
  currentQueueNumber: string;
  isPaused: boolean;
  noShowCount?: number;
  todayReservations?: number;
  // Task 31 bug 5: supplied by /api/agency/stats — drives the queue lock.
  subscriptionStatus?: string;
  // 0.6.165 — plan-driven queue gate fields (CURRENT plan allowance).
  dormantOperations?: boolean;
  queueAccessible?: boolean;
}

interface CurrentlyServing {
  id: string;
  displayNumber: string;
  customerName: string;
  serviceName: string;
  status: string;
}

// ─── Pulse Animation Keyframes ─────────────────────────────────────────────

const pulseGlow: Variants = {
  initial: { scale: 1, opacity: 1 },
  animate: {
    scale: [1, 1.05, 1],
    opacity: [1, 0.9, 1],
    transition: {
      duration: 2,
      repeat: Infinity,
      ease: 'easeInOut' as const,
    },
  },
};

const newTicketPulse: Variants = {
  initial: { scale: 1 },
  animate: {
    scale: [1, 1.15, 1.08, 1.15, 1],
    transition: { duration: 0.8, ease: 'easeOut' as const },
  },
};

// ─── Component ─────────────────────────────────────────────────────────────

export function SimpleMobileDashboard({ agencyId, onNavigateToSettings }: SimpleMobileDashboardProps) {
  const user = useAppStore((s) => s.user);
  const setView = useAppStore((s) => s.setView);
  const { t, lang } = useLanguage();
  const realtime = useRealtime();

  // ─── State (0 ms instant paint from ApiClient lastPaintCache) ─────────
  const initialStats = (apiClient.peekCache('/api/agency/stats')?.data as QueueStats | undefined) ?? null;
  const [stats, setStats] = useState<QueueStats | null>(initialStats);
  const [currentlyServing, setCurrentlyServing] = useState<CurrentlyServing | null>(null);
  const [loading, setLoading] = useState(!initialStats);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [isPulsing, setIsPulsing] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [refreshing, setRefreshing] = useState(false);
  const [pollErrorShown, setPollErrorShown] = useState(false);
  // 0.6.157 — AI Poster Service studio dialog.
  const [posterStudioOpen, setPosterStudioOpen] = useState(false);
  // 0.8.00 UX (Phase 4): waiting list preview + mobile quick walk-in modal
  interface MobileWaitingItem {
    id: string;
    displayNumber: string;
    customerName: string;
    serviceName: string;
  }
  const [waitingList, setWaitingList] = useState<MobileWaitingItem[]>([]);
  const [waitingExpanded, setWaitingExpanded] = useState(false);
  const [walkInOpen, setWalkInOpen] = useState(false);
  const [walkInName, setWalkInName] = useState('');
  const [walkInPhone, setWalkInPhone] = useState('');
  const [walkInLoading, setWalkInLoading] = useState(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const keepAwakeSupportedRef = useRef(false);
  const wakeLockRef = useRef<WakeLockSentinel | null>(null);

  // ─── r21-8 — controlled-counter awareness ────────────────────────
  // The caller may only call from a counter they CONTROL. The enriched
  // GET /api/agency/counters carries controlledByUserId + the bound services
  // (specialty); the controlled counter's id rides on every call-next.
  interface ControlledCounter {
    id: string;
    number: number;
    name: string;
    nameAr?: string | null;
    nameFr?: string | null;
    boundServices: Array<{ serviceId: string; name: string; nameAr?: string | null; nameFr?: string | null }>;
  }
  const [myControlledCounter, setMyControlledCounter] = useState<ControlledCounter | null>(null);
  // r23 — only the platform operator bypasses the claim gate; the agency
  // OWNER needs a claimed counter exactly like staff (server parity).
  const bypassesClaim = user?.role === 'SUPER_ADMIN';
  // 0.6.77 — inline claim: the first FREE counter id, recorded during the
  // same fetch so the dashboard's claim button can claim WITHOUT navigating
  // to the fullscreen console (bug report: claiming from the dashboard threw
  // the user into fullscreen mode immediately).
  const [claimableCounterId, setClaimableCounterId] = useState<string | null>(null);
  const [claimLoading, setClaimLoading] = useState(false);

  const fetchMyCounter = useCallback(async () => {
    if (!agencyId || !user?.id) return;
    try {
      const res = await apiFetch(`/api/agency/counters?agencyId=${encodeURIComponent(agencyId)}`, { cacheTtl: 0 });
      if (!res.ok) return;
      const data = await res.json();
      const rows = (data.counters ?? data.data ?? (Array.isArray(data) ? data : [])) as Array<Record<string, unknown>>;
      const mine = rows.find((r) => r.controlledByUserId === user.id);
      // 0.6.77 — first active counter nobody controls → the inline-claim target.
      const claimable = rows.find((r) => r.isActive !== false && !r.controlledByUserId);
      setClaimableCounterId(claimable ? String(claimable.id) : null);
      if (!mine) {
        setMyControlledCounter(null);
        return;
      }
      const boundServices = Array.isArray(mine.counterServices)
        ? (mine.counterServices as Array<Record<string, unknown>>).map((cs) => {
            const s = cs.service as { name?: string; nameAr?: string; nameFr?: string } | null | undefined;
            return { serviceId: String(cs.serviceId ?? ''), name: String(s?.name ?? ''), nameAr: s?.nameAr ?? null, nameFr: s?.nameFr ?? null };
          }).filter((s) => s.serviceId)
        : [];
      setMyControlledCounter({
        id: String(mine.id),
        number: Number(mine.number ?? 0),
        name: String(mine.name ?? ''),
        nameAr: (mine.nameAr as string | null) ?? null,
        nameFr: (mine.nameFr as string | null) ?? null,
        boundServices,
      });
    } catch { /* best-effort — the server still gates */ }
  }, [agencyId, user?.id]);

  // 0.6.77 — claim INLINE (no navigation). The button used to hard-navigate
  // to the fullscreen console; now the claim API call happens right here and
  // the dashboard refreshes into "my counter" state. If nothing is claimable
  // (all taken), fall back to the console where the takeover flow lives.
  const handleClaimInline = async () => {
    if (!agencyId) return;
    if (!claimableCounterId) {
      setView('agency-fullscreen');
      return;
    }
    setClaimLoading(true);
    try {
      const res = await apiFetch(`/api/agency/counters/${encodeURIComponent(claimableCounterId)}/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agencyId }),
      });
      if (res.ok) {
        toast.success(t('counterClaimed'));
        // fetchMyCounter alone is enough: claiming only changes WHO controls
        // a counter (queue stats are untouched), and fetchData is declared
        // further down — no ordering coupling needed.
        fetchMyCounter();
      } else {
        const d = await res.json().catch(() => ({}));
        toast.error(d.error === 'COUNTER_CONTROLLED' ? t('counterControlTitle') : (d.error || t('error')));
        fetchMyCounter();
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setClaimLoading(false);
    }
  };

  useEffect(() => {
    fetchMyCounter();
    const interval = setInterval(fetchMyCounter, 60_000);
    return () => clearInterval(interval);
  }, [fetchMyCounter]);

  // 0.6.104 — counter control heartbeat (Fault: control lost every ~3 min
  // while the app is open — this dashboard claimed counters but never renewed
  // the lease; the server's TTL sweep freed them). While a controlled counter
  // id is known, renew the server-side control lease every 60s AND instantly
  // on visibilitychange-to-visible (mobile browsers throttle background
  // timers). A 403 COUNTER_CONTROL_LOST means control was genuinely lost
  // (explicit release, owner transfer, or accepted handover): clear the local
  // controlled-counter state so the claim gate comes back. Non-403 failures
  // are ignored silently — the next beat retries.
  const controlledCounterId = myControlledCounter?.id ?? null;
  useEffect(() => {
    if (!controlledCounterId) return;
    let stopped = false;
    const beat = async () => {
      try {
        const res = await apiFetch(`/api/agency/counters/${encodeURIComponent(controlledCounterId)}/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agencyId }),
        });
        if (res.status === 403 && !stopped) {
          setMyControlledCounter(null);
          fetchMyCounter(); // refresh the claimable target after the loss
          toast.error(t('counterControlLost'));
        }
      } catch { /* transient — the next beat retries */ }
    };
    void beat(); // instant renewal on claim / restore — no 60s dead zone
    const id = setInterval(beat, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !stopped) void beat();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [controlledCounterId, agencyId, fetchMyCounter, t]);

  // ─── KeepAwake on mount ──────────────────────────────────────────────
  useEffect(() => {
    // Try to keep the screen awake using WakeLock API (web standard)
    // In Capacitor native builds, @capacitor-community/keep-awake is used
    // but we use a runtime check to avoid bundling issues in the web app
    const keepScreenAwake = async () => {
      try {
        // Try Capacitor KeepAwake (only available in native builds)
        const capacitorKeepAwake = (window as any).__CAPACITOR_KEEP_AWAKE__;
        if (capacitorKeepAwake) {
          keepAwakeSupportedRef.current = true;
          await capacitorKeepAwake.keepAwake();
          return;
        }
      } catch {
        // Not in Capacitor environment
      }

      // Fallback: use WakeLock API for web
      try {
        if ('wakeLock' in navigator) {
          const sentinel = await (navigator as any).wakeLock.request('screen');
          wakeLockRef.current = sentinel;
        }
      } catch {
        // WakeLock not supported or denied
      }
    };

    keepScreenAwake();

    // Re-acquire wake lock when page becomes visible again
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        keepScreenAwake();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);

      if (keepAwakeSupportedRef.current) {
        try {
          const capacitorKeepAwake = (window as any).__CAPACITOR_KEEP_AWAKE__;
          if (capacitorKeepAwake) {
            capacitorKeepAwake.allowSleep().catch(() => {});
          }
        } catch {
          // Silent fail
        }
      }
      if (wakeLockRef.current) {
        wakeLockRef.current.release().catch(() => {});
        wakeLockRef.current = null;
      }
    };
  }, []);

  // ─── Audio setup ─────────────────────────────────────────────────────
  useEffect(() => {
    // Create a subtle chime sound for queue events
    try {
      const audio = new Audio();
      // Use a data URI for a simple bell-like tone
      audio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
      audio.volume = 0.3;
      audioRef.current = audio;
    } catch {
      // Audio not supported
    }
  }, []);

  const playSound = useCallback(() => {
    if (!soundEnabled || !audioRef.current) return;
    try {
      audioRef.current.currentTime = 0;
      audioRef.current.play().catch(() => {});
    } catch {
      // Silent fail
    }
  }, [soundEnabled]);

  // ─── 0.6.38 — Bug B: a brand-new AGENCY_OWNER has user.agencyId = null ──
  // fetchData early-returns BEFORE its try/finally, so `loading` stayed true
  // forever and the screen froze on the spinner. Flip it off the moment there
  // is no agency to fetch — the no-agency branch renders the creator instead.
  useEffect(() => {
    if (!agencyId) setLoading(false);
  }, [agencyId]);

  // ─── Data Fetching ───────────────────────────────────────────────────
  const fetchData = useCallback(async (showRefreshing = false, isPoll = false) => {
    if (!agencyId) return;

    if (showRefreshing) setRefreshing(true);

    try {
      // 0.6.126 — cacheTtl 0: the serving dashboard must NEVER read the 30s
      // GET cache. 0.8.10 — combine CALLED & WAITING into a single GET.
      const [statsRes, queueRes] = await Promise.all([
        fetchWithRetry(`/api/agency/stats?agencyId=${encodeURIComponent(agencyId)}`, { cacheTtl: 0 }),
        fetchWithRetry(`/api/agency/queue?agencyId=${encodeURIComponent(agencyId)}&status=WAITING,CALLED`, { cacheTtl: 0 }),
      ]);

      if (statsRes.ok) {
        const data = await statsRes.json();
        setStats({
          currentlyWaiting: data.currentlyWaiting ?? 0,
          servedToday: data.servedToday ?? 0,
          avgWaitTime: data.avgWaitTime ?? 0,
          currentQueueNumber: data.currentQueueNumber ?? '—',
          isPaused: data.isPaused ?? false,
          noShowCount: data.noShowCount ?? 0,
          todayReservations: data.todayReservations ?? 0,
          subscriptionStatus: data.subscriptionStatus,
          dormantOperations: data.dormantOperations,
        });
      }

      if (queueRes.ok) {
        const data = await queueRes.json();
        const allEntries = Array.isArray(data.entries) ? data.entries : [];
        const calledEntries = allEntries.filter((e: any) => e.status === 'CALLED' || e.status === 'SERVING');
        const waitEntries = allEntries.filter((e: any) => e.status === 'WAITING');
        if (calledEntries.length > 0) {
          const serving = calledEntries[0];
          setCurrentlyServing({
            id: serving.id,
            displayNumber: serving.queueNumber || serving.displayNumber || '—',
            customerName: serving.customerName || serving.walkInCustomerName || '',
            serviceName: lang === 'ar' ? (serving.serviceNameAr || serving.serviceName) : (lang === 'fr' ? (serving.serviceNameFr || serving.serviceName) : serving.serviceName),
            status: serving.status,
          });
        } else {
          // No one currently called — check if stats has a current number
          setCurrentlyServing(null);
        }
        setWaitingList(
          waitEntries.slice(0, 12).map((item: any) => ({
            id: String(item.id),
            displayNumber: String(item.queueNumber || item.displayNumber || '—'),
            customerName: String(item.customerName || item.walkInCustomerName || ''),
            serviceName: lang === 'ar' ? (item.serviceNameAr || item.serviceName || '') : (lang === 'fr' ? (item.serviceNameFr || item.serviceName || '') : (item.serviceName || '')),
          }))
        );
      }

      setLastUpdated(new Date());
    } catch {
      // Only show error toast once per offline session (not on every 30s poll)
      if (!isPoll && !pollErrorShown) {
        toast.error(t('error') || 'Failed to load data');
        setPollErrorShown(true);
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [agencyId, lang, t]);

  // ─── Auto-refresh with offline backoff ──────────────────────────
  useEffect(() => {
    fetchData(false, false);
    let failures = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const NORMAL = 30_000;

    const getInterval = () => {
      if (failures >= 3) return 120_000;
      if (failures >= 1) return 60_000;
      return NORMAL;
    };

    const tick = async () => {
      if (stopped) return;
      if (isBothUnreachable()) {
        timer = setTimeout(tick, getInterval());
        return;
      }
      await fetchData(false, true);
      if (isApiUnreachable()) failures = Math.min(failures + 1, 10);
      else failures = 0;
      timer = setTimeout(tick, getInterval());
    };

    timer = setTimeout(tick, NORMAL);
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [fetchData]);

  // ─── Realtime subscriptions ─────────────────────────────────────────
  useEffect(() => {
    if (!agencyId) return;
    realtime.joinAgency(agencyId);
    return () => {
      realtime.leaveAgency(agencyId);
    };
  }, [agencyId, realtime.joinAgency, realtime.leaveAgency]);

  // 0.8.10 — 200 ms trailing debounce for realtime bursts + visibilitychange refresh
  const fetchDataRef = useRef(fetchData);
  useEffect(() => {
    fetchDataRef.current = fetchData;
  }, [fetchData]);
  const debouncedFetchRef = useRef<(() => void) & { cancel?: () => void } | null>(null);
  useEffect(() => {
    const fn = debounceTrailing(() => {
      void fetchDataRef.current(false, true);
    }, 200);
    debouncedFetchRef.current = fn;
    const onVisible = () => {
      if (document.visibilityState === 'visible') fn();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      fn.cancel?.();
      debouncedFetchRef.current = null;
    };
  }, []);

  useEffect(() => {
    const refresh = () => { debouncedFetchRef.current?.(); };
    const unsubCalled = realtime.onQueueCalled(() => {
      // New ticket called — pulse animation
      setIsPulsing(true);
      playSound();
      setTimeout(() => setIsPulsing(false), 1000);
      refresh();
    });

    const unsubCompleted = realtime.onQueueCompleted(refresh);
    const unsubNoShow = realtime.onQueueNoShow(refresh);
    const unsubJoined = realtime.onQueueJoined(refresh);
    const unsubWalkIn = realtime.onQueueWalkIn(refresh);
    const unsubUpdated = realtime.onQueueUpdated(refresh);
    const unsubPaused = realtime.onQueuePaused(refresh);
    const unsubResumed = realtime.onQueueResumed(refresh);
    const unsubCancelled = realtime.onQueueCancelled(refresh);
    const unsubResCreated = realtime.onReservationCreated(refresh);
    const unsubResUpdated = realtime.onReservationUpdated(refresh);
    const unsubResCancelled = realtime.onReservationCancelled(refresh);

    return () => {
      unsubCalled();
      unsubCompleted();
      unsubNoShow();
      unsubJoined();
      unsubWalkIn();
      unsubUpdated();
      unsubPaused();
      unsubResumed();
      unsubCancelled();
      unsubResCreated();
      unsubResUpdated();
      unsubResCancelled();
    };
  }, [realtime, playSound]);

  // 0.6.95 — instant subscription activation: refetch when a payment settles
  // so the subscription gate unlocks without waiting for the next poll.
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play') return;
    const onPaymentSettled = () => { fetchData(); };
    window.addEventListener('blasti:payment-settled', onPaymentSettled);
    return () => window.removeEventListener('blasti:payment-settled', onPaymentSettled);
  }, [fetchData]);

  // ─── Actions ─────────────────────────────────────────────────────────
  const callNext = useCallback(async () => {
    if (actionLoading) return;
    // Task 31 bug 5 + 0.6.165: PLAN-DRIVEN gate — ACTIVE|TRIAL, or the CURRENT
    // plan's dormantOperations allowance (surfaced by /stats).
    if (!isQueueAccessible(stats?.subscriptionStatus, stats?.dormantOperations)) {
      toast.error(t('subscriptionRequired'));
      return;
    }
    // r21-8 + r23 — a caller with NO controlled counter (owner included)
    // would only get a 403 COUNTER_CONTROL_REQUIRED / COUNTER_SETUP_REQUIRED;
    // route them to the console's claim flow instead.
    if (!bypassesClaim && !myControlledCounter) {
      toast.error(t('claimCounterFirstCta'));
      return;
    }
    setActionLoading('call');
    try {
      const res = await apiFetch('/api/agency/queue/call-next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // r21-8 — the controlled counter's id rides on the call so the
        // server-side control gate passes and the ticket binds to MY counter.
        body: JSON.stringify({ agencyId, ...(myControlledCounter ? { counterId: myControlledCounter.id } : {}) }),
      });

      if (res.ok) {
        const data = await res.json();
        // Queue event log — ticket claimed from the mobile surface (success;
        // ticket identity comes from the response's reservation mirror).
        try {
          const claimed = data?.reservation;
          logQueue('ticket_claimed', `Ticket ${claimed?.displayNumber || claimed?.queueNumber || 'next'} called`, {
            agencyId,
            counterId: myControlledCounter?.id || claimed?.counterId || undefined,
            counterName: myControlledCounter?.name || undefined,
            ticketId: claimed?.id,
            ticketNumber: claimed?.displayNumber || claimed?.queueNumber,
            serviceId: claimed?.serviceId || undefined,
            status: 'CALLED',
          });
        } catch { /* never block */ }
        toast.success(t('statusCalled') || 'Customer called!');
        setIsPulsing(true);
        playSound();
        setTimeout(() => setIsPulsing(false), 1000);
        fetchData();
      } else {
        const data = await res.json().catch(() => ({}));
        // Queue event log — call-next failed (endpoint error included).
        try { logQueue('ticket_claimed', `Call-next failed: ${data.error || 'rejected'}`, { agencyId, counterId: myControlledCounter?.id || undefined }, 'error'); } catch { /* never block */ }
        // r21-8 — control-model 403 gates (lost lease / gate rename).
        if (data.error === 'COUNTER_CONTROL_LOST') {
          setMyControlledCounter(null);
          toast.error(t('counterControlLost'));
        } else if (data.error === 'COUNTER_CONTROL_REQUIRED' || data.error === 'OCCUPY_COUNTER_FIRST') {
          toast.error(t('counterControlRequired'));
          fetchMyCounter();
        } else if (data.error === 'COUNTER_SETUP_REQUIRED') {
          toast.error(t('counterSetupRequiredTitle'));
        } else {
          toast.error(data.error || t('noQueue') || 'No customers waiting');
        }
      }
    } catch {
      // Queue event log — call-next network failure.
      try { logQueue('ticket_claimed', 'Call-next failed — network error', { agencyId, counterId: myControlledCounter?.id || undefined }, 'error'); } catch { /* never block */ }
      toast.error(t('error') || 'Failed to call next');
    } finally {
      setActionLoading(null);
    }
  }, [agencyId, actionLoading, stats, fetchData, playSound, t, bypassesClaim, myControlledCounter, fetchMyCounter]);

  const handleRecall = useCallback(async () => {
    if (!currentlyServing || actionLoading) return;
    setActionLoading('recall');
    try {
      const res = await apiFetch(`/api/agency/queue/${encodeURIComponent(currentlyServing.id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'recall' }),
      });
      if (res.ok) {
        try { logQueue('ticket_recalled', 'Ticket recalled from mobile', { agencyId, ticketId: currentlyServing.id, status: 'CALLED' }); } catch { /* never block */ }
        toast.success(lang === 'ar' ? 'تمت إعادة النداء' : lang === 'fr' ? 'Ticket rappelé' : 'Ticket recalled');
        playSound();
      } else {
        toast.error(t('error') || 'Failed to recall');
      }
    } catch {
      toast.error(t('error') || 'Failed to recall');
    } finally {
      setActionLoading(null);
    }
  }, [currentlyServing, actionLoading, agencyId, lang, playSound, t]);

  const markCompleted = useCallback(async () => {
    if (!currentlyServing || actionLoading) return;
    setActionLoading('complete');
    try {
      const res = await apiFetch(`/api/reservations/${currentlyServing.id}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'COMPLETED', agencyId }),
      });

      if (res.ok) {
        // Queue event log — ticket completed from the mobile surface.
        try { logQueue('ticket_completed', 'Ticket marked completed', { agencyId, ticketId: currentlyServing.id, ticketNumber: currentlyServing.displayNumber || undefined, status: 'COMPLETED' }); } catch { /* never block */ }
        toast.success(t('markCompleted') || 'Marked as completed');
        setCurrentlyServing(null);
        fetchData();
      } else {
        const data = await res.json();
        // Queue event log — mark-complete failed (endpoint error included).
        try { logQueue('ticket_completed', `Mark-complete failed: ${data?.error || 'rejected'}`, { agencyId, ticketId: currentlyServing.id }, 'error'); } catch { /* never block */ }
        toast.error(data.error || t('error') || 'Failed to update');
      }
    } catch {
      // Queue event log — mark-complete network failure.
      try { logQueue('ticket_completed', 'Mark-complete failed — network error', { agencyId, ticketId: currentlyServing?.id }, 'error'); } catch { /* never block */ }
      toast.error(t('error') || 'Failed to update status');
    } finally {
      setActionLoading(null);
    }
  }, [currentlyServing, actionLoading, agencyId, fetchData, t]);

  const markNoShow = useCallback(async () => {
    if (!currentlyServing || actionLoading) return;
    setActionLoading('noshow');
    try {
      const res = await apiFetch(`/api/reservations/${currentlyServing.id}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'NO_SHOW', agencyId }),
      });

      if (res.ok) {
        // Queue event log — ticket marked no-show from the mobile surface.
        try { logQueue('ticket_no_show', 'Ticket marked no-show', { agencyId, ticketId: currentlyServing.id, ticketNumber: currentlyServing.displayNumber || undefined, status: 'NO_SHOW' }); } catch { /* never block */ }
        toast.success(t('statusNoShow') || 'Marked as no-show');
        setCurrentlyServing(null);
        fetchData();
      } else {
        const data = await res.json();
        // Queue event log — mark no-show failed (endpoint error included).
        try { logQueue('ticket_no_show', `Mark no-show failed: ${data?.error || 'rejected'}`, { agencyId, ticketId: currentlyServing.id }, 'error'); } catch { /* never block */ }
        toast.error(data.error || t('error') || 'Failed to update');
      }
    } catch {
      // Queue event log — mark no-show network failure.
      try { logQueue('ticket_no_show', 'Mark no-show failed — network error', { agencyId, ticketId: currentlyServing?.id }, 'error'); } catch { /* never block */ }
      toast.error(t('error') || 'Failed to update status');
    } finally {
      setActionLoading(null);
    }
  }, [currentlyServing, actionLoading, agencyId, fetchData, t]);

  const togglePause = useCallback(async () => {
    if (actionLoading) return;
    setActionLoading('pause');
    try {
      const isCurrentlyPaused = stats?.isPaused ?? false;
      const endpoint = isCurrentlyPaused ? '/api/queue/resume' : '/api/queue/pause';
      const res = await apiFetch(endpoint, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agencyId }),
      });

      if (res.ok) {
        // Queue event log — pause state flipped (the legacy endpoint itself
        // selects pause vs resume).
        try { logQueue(isCurrentlyPaused ? 'queue_resumed' : 'queue_paused', isCurrentlyPaused ? 'Queue resumed' : 'Queue paused', { agencyId }); } catch { /* never block */ }
        toast.success(stats?.isPaused ? (t('queueResumed') || 'Queue resumed') : (t('queuePaused') || 'Queue paused'));
        fetchData();
      } else {
        const data = await res.json();
        // Queue event log — toggle failed (endpoint error included). The slug
        // reflects the ATTEMPTED action.
        try { logQueue(isCurrentlyPaused ? 'queue_resumed' : 'queue_paused', `Toggle pause failed: ${data?.error || 'rejected'}`, { agencyId }, 'error'); } catch { /* never block */ }
        toast.error(data.error || t('error') || 'Failed to update');
      }
    } catch {
      // Queue event log — toggle pause network failure.
      try { logQueue(stats?.isPaused ? 'queue_resumed' : 'queue_paused', 'Toggle pause failed — network error', { agencyId }, 'error'); } catch { /* never block */ }
      toast.error(t('error') || 'Failed to update queue');
    } finally {
      setActionLoading(null);
    }
  }, [actionLoading, agencyId, stats, fetchData, t]);

  // ─── Loading State ───────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="min-h-dvh bg-gradient-to-b from-gray-950 via-gray-900 to-gray-950 flex items-center justify-center">
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="h-12 w-12 text-emerald-500 animate-spin" />
          <p className="text-emerald-400/70 text-sm font-medium">
            {t('loading') || 'Loading...'}
          </p>
        </div>
      </div>
    );
  }

  // ─── 0.6.38 — Bug B: no agency yet → start agency creation ───────────
  // Parity with the desktop dashboard: a fresh owner must land in the
  // create-agency wizard, never in an infinite spinner or an empty shell.
  if (!agencyId) {
    return (
      // min-h-dvh (dynamic viewport) — on the mobile WebView the keyboard and
      // browser chrome shrink the VISIBLE area; 100vh kept the bottom of the
      // wizard (the Next button) outside the scrollable range. dvh + the
      // wizard's own sticky nav bar keep every control reachable.
      <div className="min-h-dvh bg-gradient-to-b from-gray-950 via-gray-900 to-gray-950 flex items-start justify-center safe-area-inset">
        <div className="w-full max-w-lg px-3 py-6 pb-10">
          <CreateAgencyForm
            onAgencyCreated={() => {
              // The store already carries the new agencyId — the parent
              // re-renders with it and the fetch effect re-fires; show the
              // loader until the first real fetch lands.
              setLoading(true);
              setTimeout(() => { void fetchData(); }, 600);
            }}
          />
        </div>
      </div>
    );
  }

  // ─── Computed Values ─────────────────────────────────────────────────
  const displayNumber = currentlyServing?.displayNumber
    || stats?.currentQueueNumber
    || '—';
  const waitingCount = stats?.currentlyWaiting ?? 0;
  const completedToday = stats?.servedToday ?? 0;
  const avgTime = stats?.avgWaitTime ?? 0;
  const isPaused = stats?.isPaused ?? false;
  // Task 31 bug 5 + 0.6.165: PLAN-DRIVEN gate — unknown (pre-fetch) stays
  // unlocked; a dormant agency passes when its CURRENT plan allows dormant ops.
  const queueUnlocked = isQueueAccessible(stats?.subscriptionStatus, stats?.dormantOperations);
  const isRTL = lang === 'ar';

  return (
    // 0.6.51 mobile audit — min-h-screen (100vh) on phone browsers equals the
    // LARGE viewport, so the bottom of this flex column (Pause/Resume + "Last
    // updated") landed behind the address bar / the shell's fixed bottom bar —
    // the exact "page missing bottom components, can't scroll down" report.
    // min-h-dvh tracks the real visible viewport (same fix the loading branch
    // and the create-agency branch above already document). The dead
    // `safe-area-inset` utility class (never defined in globals.css) is
    // dropped; safe areas are handled by PlatformFrame (top) and the shell's
    // main padding (bottom).
    //
    // 0.6.163 mobile fix — min-h-dvh alone is STILL wrong here: this component
    // renders INSIDE the app shell, i.e. BELOW the sticky AppHeader (h-14 =
    // 3.5rem, app-header.tsx) and ABOVE the shell's fixed MobileBottomActionBar
    // (h-14 = 3.5rem, adaptive-sidebar.tsx) with the shell's bottom padding
    // (page.tsx pb-[calc(3.5rem+env(safe-area-inset-bottom))]) reserving the
    // bar's space. A 100dvh column therefore overflowed the viewport by
    // ~112px: at scroll 0 the bottom bar COVERED the Pause/Resume + "Last
    // updated" controls (the "agency home is broken on mobile" report —
    // identical in the Capacitor app and mobile browsers). Subtract BOTH
    // chrome strips so the whole dashboard fits the visible area at scroll 0;
    // the shell's bottom padding then exactly fills the bar's band. Content
    // taller than the minimum still grows and scrolls normally.
    <div className="min-h-[calc(100dvh_-_3.5rem_-_3.5rem_-_env(safe-area-inset-bottom,0px))] bg-gradient-to-b from-background via-emerald-50/30 to-background dark:from-gray-950 dark:via-gray-900 dark:to-gray-950 flex flex-col">
      {/* ─── Top Bar ─────────────────────────────────────────────────── */}
      <div className="flex items-center justify-between px-4 pt-4 pb-2">
        {/* Connection Status */}
        <div className="flex items-center gap-2">
          {realtime.isConnected ? (
            <div className="flex items-center gap-1.5">
              <Wifi className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              <span className="text-[10px] text-emerald-700/80 dark:text-emerald-400/70 font-medium">
                {t('connected') || 'Live'}
              </span>
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <WifiOff className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              <span className="text-[10px] text-amber-700/80 dark:text-amber-400/70 font-medium">
                {t('disconnected') || 'Offline'}
              </span>
            </div>
          )}
        </div>

        {/* Agency Name */}
        <div className="flex-1 text-center">
          <h2 className="text-xs font-bold text-emerald-700 dark:text-emerald-400/80 truncate max-w-[180px] mx-auto">
            {user?.agencyName || user?.agencyNameAr || user?.agencyNameFr || ''}
          </h2>
        </div>

        {/* Sound + Refresh */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setSoundEnabled(!soundEnabled)}
            className="p-2 rounded-xl bg-muted/70 dark:bg-white/5 active:scale-90 transition-transform"
            aria-label={soundEnabled ? 'Mute' : 'Unmute'}
          >
            {soundEnabled ? (
              <Volume2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            ) : (
              <VolumeX className="h-4 w-4 text-gray-500 dark:text-gray-400" />
            )}
          </button>
          <button
            onClick={() => fetchData(true)}
            disabled={refreshing}
            className="p-2 rounded-xl bg-muted/70 dark:bg-white/5 active:scale-90 transition-transform"
            aria-label={t('refresh')}
          >
            <RefreshCw className={`h-4 w-4 text-emerald-600 dark:text-emerald-400 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* ─── Currently Serving — HERO SECTION ────────────────────────── */}
      {/* 0.6.163: dropped -mt-4 (pulled the hero under the dashboard's own top
          bar once the two chrome strips above were accounted for) and added
          overflow-hidden — the blur-3xl scale-150 glow bled past px-4 and
          caused a slight horizontal wiggle on narrow phones. */}
      <div className="flex-1 flex flex-col items-center justify-center px-4 overflow-hidden">
        <p className="text-emerald-700 dark:text-emerald-400 text-xs font-semibold uppercase tracking-widest mb-2">
          {t('currentlyServing') || 'Currently Serving'}
        </p>

        {/* MASSIVE Number */}
        <AnimatePresence mode="wait">
          <motion.div
            key={displayNumber}
            variants={newTicketPulse}
            initial="initial"
            animate={isPulsing ? 'animate' : 'initial'}
            className="relative"
          >
            <motion.div
              variants={pulseGlow}
              initial="initial"
              animate="animate"
              className="relative"
            >
              {/* Glow effect behind the number */}
              <div className="absolute inset-0 blur-3xl bg-emerald-500/20 rounded-full scale-150" />

              {/* 0.6.168 — length-aware hero sizing. The old fixed
                  min(40vw,180px) rendered a 4-glyph ticket ("A024") ~400px
                  wide on a 412px viewport — both edges clipped off-screen
                  (field screenshot). Scale by glyph count so ANY ticket
                  number fits inside the px-4 hero; max-w-full + the parent's
                  overflow-hidden (0.6.163) keep pathological values safe. */}
              <span
                className="relative font-black leading-none select-none max-w-full whitespace-nowrap"
                style={{
                  fontSize: (() => {
                    const n = (displayNumber || '—').replace(/\s+/g, '').length
                    const vw = n >= 5 ? 17 : n === 4 ? 23 : n === 3 ? 31 : 40
                    const px = n >= 5 ? 76 : n === 4 ? 100 : n === 3 ? 136 : 180
                    return `min(${vw}vw, ${px}px)`
                  })(),
                  background: 'linear-gradient(135deg, #10b981 0%, #14b8a6 30%, #06b6d4 70%, #10b981 100%)',
                  backgroundSize: '200% 200%',
                  WebkitBackgroundClip: 'text',
                  WebkitTextFillColor: 'transparent',
                  backgroundClip: 'text',
                  animation: 'gradient-shift 4s ease infinite',
                }}
              >
                {displayNumber}
              </span>
            </motion.div>
          </motion.div>
        </AnimatePresence>

        {/* Customer & Service info */}
        {currentlyServing && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className="mt-3 text-center"
          >
            {/* 0.6.168 — the backend stores the LITERAL string 'Anonymous'
                for nameless joins (kiosk/online — see device-kiosk.tsx notes).
                It used to render raw on every locale; treat it as absent so
                the localized walk-in label (دخول مباشر / Walk-in) shows. */}
            <p className="text-foreground text-sm font-semibold">
              {currentlyServing.customerName && currentlyServing.customerName !== 'Anonymous'
                ? currentlyServing.customerName
                : (t('walkIn') || 'Walk-in')}
            </p>
            {currentlyServing.serviceName && (
              <p className="text-emerald-700 dark:text-emerald-400 text-xs mt-0.5">
                {currentlyServing.serviceName}
              </p>
            )}
          </motion.div>
        )}

        {/* Paused overlay indicator */}
        {isPaused && (
          <motion.div
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            className="mt-4 px-4 py-1.5 bg-amber-500/20 rounded-full border border-amber-500/30"
          >
            <p className="text-amber-400 text-xs font-bold uppercase tracking-wider">
              {t('paused') || 'Paused'}
            </p>
          </motion.div>
        )}

        {/* No one serving */}
        {!currentlyServing && displayNumber === '—' && !isPaused && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="mt-4"
          >
            <p className="text-gray-500 dark:text-gray-400 text-sm">
              {t('noQueue') || 'No customers in queue'}
            </p>
          </motion.div>
        )}
      </div>

      {/* ─── Stats Row (Light/Dark aware + tabular-nums) ──────────────── */}
      <div className="px-4 pb-3">
        <div className="grid grid-cols-3 gap-2">
          {/* Waiting */}
          <div className="bg-card dark:bg-white/5 backdrop-blur-sm rounded-2xl p-3 text-center border border-border dark:border-white/5 shadow-sm dark:shadow-none">
            <Users className="h-5 w-5 text-amber-600 dark:text-amber-400 mx-auto mb-1" />
            <p className="text-2xl font-black tabular-nums text-foreground dark:text-white">{waitingCount}</p>
            <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wide">
              {t('waiting') || 'Waiting'}
            </p>
          </div>

          {/* Completed */}
          <div className="bg-card dark:bg-white/5 backdrop-blur-sm rounded-2xl p-3 text-center border border-border dark:border-white/5 shadow-sm dark:shadow-none">
            <CheckCircle2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400 mx-auto mb-1" />
            <p className="text-2xl font-black tabular-nums text-foreground dark:text-white">{completedToday}</p>
            <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wide">
              {t('servedToday') || 'Done'}
            </p>
          </div>

          {/* Avg Time */}
          <div className="bg-card dark:bg-white/5 backdrop-blur-sm rounded-2xl p-3 text-center border border-border dark:border-white/5 shadow-sm dark:shadow-none">
            <Clock className="h-5 w-5 text-teal-600 dark:text-teal-400 mx-auto mb-1" />
            <p className="text-2xl font-black tabular-nums text-foreground dark:text-white">{avgTime}</p>
            <p className="text-[10px] text-muted-foreground font-medium uppercase tracking-wide">
              {t('avgWaitTime') || 'Min'}
            </p>
          </div>
        </div>
      </div>

      {/* ─── Action Buttons ───────────────────────────────────────────── */}
      <div className="px-4 pb-4 space-y-3">
        {/* r21-8 — controlled-counter chip + specialty badges, or the CTA */}
        {myControlledCounter ? (
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 bg-emerald-500/10 border border-emerald-500/30 rounded-full px-2 py-0.5">
              {lang === 'ar' ? (myControlledCounter.nameAr || myControlledCounter.name) : lang === 'fr' ? (myControlledCounter.nameFr || myControlledCounter.name) : myControlledCounter.name}
              {' '}#{myControlledCounter.number}
            </span>
            {myControlledCounter.boundServices.map((s) => (
              <span
                key={s.serviceId}
                className="text-[11px] text-foreground bg-muted border border-border rounded-full px-2 py-0.5"
              >
                {lang === 'ar' ? (s.nameAr || s.name) : lang === 'fr' ? (s.nameFr || s.name) : s.name}
              </span>
            ))}
          </div>
        ) : !bypassesClaim ? (
          <button
            onClick={handleClaimInline}
            disabled={!claimableCounterId || claimLoading}
            className="w-full flex items-center justify-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs font-semibold text-amber-800 dark:text-amber-300 active:scale-[0.99] transition-transform disabled:opacity-60"
          >
            {claimLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <LogIn className="h-3.5 w-3.5" />
            )}
            {t('claimCounterFirstCta')}
          </button>
        ) : null}
        {/* Call Next — MASSIVE button (locked when subscription is not active) */}
        <motion.button
          onClick={callNext}
          disabled={!!actionLoading || isPaused || !queueUnlocked}
          whileTap={{ scale: 0.96 }}
          className={`
            w-full min-h-[80px] rounded-2xl font-bold text-xl
            flex items-center justify-center gap-3
            transition-all duration-150
            ${isPaused || !queueUnlocked
              ? 'bg-gray-700/50 text-gray-500 cursor-not-allowed'
              : 'bg-gradient-to-r from-emerald-600 via-teal-500 to-cyan-500 text-white shadow-lg shadow-emerald-500/25 active:shadow-emerald-500/40'
            }
          `}
        >
          {actionLoading === 'call' ? (
            <Loader2 className="h-7 w-7 animate-spin" />
          ) : !queueUnlocked ? (
            <>
              <Lock className="h-7 w-7" />
              <span>{t('callNext') || 'Call Next'}</span>
            </>
          ) : (
            <>
              <PhoneCall className="h-7 w-7" />
              <span>{t('callNext') || 'Call Next'}</span>
            </>
          )}
        </motion.button>

        {/* Currently serving actions */}
        {currentlyServing && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="space-y-3"
          >
            {/* Recall Customer */}
            <motion.button
              onClick={handleRecall}
              disabled={!!actionLoading}
              whileTap={{ scale: 0.96 }}
              className="w-full min-h-[48px] rounded-2xl font-semibold text-sm
                bg-sky-600/10 dark:bg-sky-600/20 text-sky-800 dark:text-sky-300
                border border-sky-500/30 flex items-center justify-center gap-2 transition-colors"
            >
              {actionLoading === 'recall' ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <>
                  <Volume2 className="h-4 w-4" />
                  <span>{lang === 'ar' ? 'إعادة النداء' : lang === 'fr' ? 'Rappeler' : 'Recall'}</span>
                </>
              )}
            </motion.button>

            {/* Mark Completed */}
            <motion.button
              onClick={markCompleted}
              disabled={!!actionLoading}
              whileTap={{ scale: 0.96 }}
              className="w-full min-h-[56px] rounded-2xl font-bold text-base
                bg-gradient-to-r from-emerald-700 to-emerald-600 text-white
                flex items-center justify-center gap-2
                shadow-md shadow-emerald-600/20"
            >
              {actionLoading === 'complete' ? (
                <Loader2 className="h-5 w-5 animate-spin" />
              ) : (
                <>
                  <CheckCircle2 className="h-5 w-5" />
                  <span>{t('markCompleted') || 'Mark Completed'}</span>
                </>
              )}
            </motion.button>

            {/* No-Show with SlideToConfirm */}
            <div className="rounded-2xl overflow-hidden bg-gradient-to-r from-red-900/60 to-red-800/40 p-3">
              <p className="text-red-300/70 text-[10px] font-semibold uppercase tracking-wider mb-2 text-center">
                {t('markNoShow') || 'No-Show'}
              </p>
              <SlideToConfirm
                onConfirm={markNoShow}
                label={t('slideNoShow')}
              />
            </div>
          </motion.div>
        )}

        {/* Create Poster — 0.6.157 AI Poster Service (always available; the
            server still enforces the per-plan AI quota, dormant accounts get a
            402 toast from the studio) */}
        <motion.button
          onClick={() => setPosterStudioOpen(true)}
          whileTap={{ scale: 0.96 }}
          className="
            w-full min-h-[48px] rounded-2xl font-semibold text-sm
            flex items-center justify-center gap-2
            bg-emerald-600/10 dark:bg-emerald-600/20
            text-emerald-800 dark:text-emerald-300 border border-emerald-500/30
            active:bg-emerald-600/20 dark:active:bg-emerald-600/30
            transition-all duration-150
          "
        >
          <ImagePlus className="h-4 w-4" />
          <span>{t('createPoster') || 'Create Poster'}</span>
        </motion.button>

        {/* Quick Walk-in + Pause/Resume row */}
        <div className="grid grid-cols-2 gap-2">
          <motion.button
            onClick={() => {
              if (!isQueueAccessible(stats?.subscriptionStatus, stats?.dormantOperations)) {
                toast.error(t('subscriptionRequired'));
                return;
              }
              setWalkInOpen(true);
            }}
            whileTap={{ scale: 0.96 }}
            className="w-full min-h-[48px] rounded-2xl font-semibold text-sm flex items-center justify-center gap-2 bg-emerald-600/15 dark:bg-emerald-600/20 text-emerald-700 dark:text-emerald-300 border border-emerald-500/30 transition-all duration-150"
          >
            <UserPlus className="h-4 w-4" />
            <span>{t('addWalkInCustomer') || '+ Walk-in'}</span>
          </motion.button>

          <motion.button
            onClick={togglePause}
            disabled={!!actionLoading}
            whileTap={{ scale: 0.96 }}
            className={`
              w-full min-h-[48px] rounded-2xl font-semibold text-sm
              flex items-center justify-center gap-2
              transition-colors duration-150
              ${isPaused
                ? 'bg-emerald-600/15 dark:bg-emerald-600/20 text-emerald-700 dark:text-emerald-400 border border-emerald-500/30'
                : 'bg-amber-500/15 dark:bg-amber-600/20 text-amber-700 dark:text-amber-400 border border-amber-500/30'
              }
            `}
          >
            {actionLoading === 'pause' ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : isPaused ? (
              <>
                <Play className="h-4 w-4" />
                <span>{t('resumeQueue') || 'Resume'}</span>
              </>
            ) : (
              <>
                <Pause className="h-4 w-4" />
                <span>{t('pauseQueue') || 'Pause'}</span>
              </>
            )}
          </motion.button>
        </div>

        {/* Collapsible Waiting List */}
        {waitingList.length > 0 && (
          <div className="rounded-2xl border border-border bg-card dark:bg-white/5 overflow-hidden">
            <button
              type="button"
              onClick={() => setWaitingExpanded((v) => !v)}
              className="w-full flex items-center justify-between px-3.5 py-2.5 text-xs font-semibold text-foreground"
            >
              <span className="flex items-center gap-2">
                <Users className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                {t('waitingList') || 'Waiting list'}
                <span className="tabular-nums rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 px-2 py-0.5 text-[10px]">
                  {waitingList.length}
                </span>
              </span>
              {waitingExpanded ? <ChevronUp className="h-4 w-4 text-muted-foreground" /> : <ChevronDown className="h-4 w-4 text-muted-foreground" />}
            </button>
            {waitingExpanded && (
              <div className="divide-y divide-border/60 max-h-60 overflow-y-auto">
                {waitingList.map((item) => (
                  <div key={item.id} className="flex items-center justify-between gap-2 px-3.5 py-2.5">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span className="font-ticket tabular-nums text-xs font-bold px-2 py-1 rounded-lg bg-emerald-50 dark:bg-emerald-900/30 text-emerald-700 dark:text-emerald-300 shrink-0">
                        {item.displayNumber}
                      </span>
                      <div className="min-w-0">
                        <p className="text-xs font-medium text-foreground truncate">
                          {item.customerName && item.customerName !== 'Anonymous' ? item.customerName : (t('walkIn') || 'Walk-in')}
                        </p>
                        {item.serviceName && (
                          <p className="text-[10px] text-muted-foreground truncate">{item.serviceName}</p>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      aria-label={t('cancelRes') || 'Cancel'}
                      className="h-8 w-8 rounded-lg flex items-center justify-center text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 shrink-0"
                      onClick={async () => {
                        try {
                          const r = await apiFetch(`/api/agency/queue/${encodeURIComponent(item.id)}`, {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ action: 'cancel' }),
                          });
                          if (r.ok) {
                            toast.success(t('success') || 'Cancelled');
                            void fetchData(true);
                          } else {
                            toast.error(t('error'));
                          }
                        } catch {
                          toast.error(t('error'));
                        }
                      }}
                    >
                      <XCircle className="h-4 w-4" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ─── Quick Walk-in Modal ─────────────────────────────────────── */}
      <Dialog open={walkInOpen} onOpenChange={setWalkInOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserPlus className="h-5 w-5 text-emerald-600" />
              {t('addWalkInCustomer') || 'Add Walk-in'}
            </DialogTitle>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <Input
              placeholder={t('customerName') || 'Customer name (optional)'}
              value={walkInName}
              onChange={(e) => setWalkInName(e.target.value)}
            />
            <Input
              type="tel"
              placeholder={t('phoneNumber') || 'Phone (optional)'}
              value={walkInPhone}
              onChange={(e) => setWalkInPhone(e.target.value)}
            />
          </div>
          <DialogFooter className="gap-2">
            <Button variant="outline" onClick={() => setWalkInOpen(false)}>{t('cancel')}</Button>
            <Button
              disabled={walkInLoading}
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              onClick={async () => {
                setWalkInLoading(true);
                try {
                  const res = await apiFetch('/api/agency/queue/walk-in', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      agencyId,
                      customerName: walkInName.trim() || undefined,
                      customerPhone: walkInPhone.trim() || undefined,
                    }),
                  });
                  if (res.ok) {
                    toast.success(t('success') || 'Added to queue');
                    setWalkInName('');
                    setWalkInPhone('');
                    setWalkInOpen(false);
                    void fetchData(true);
                  } else {
                    toast.error(t('error'));
                  }
                } catch {
                  toast.error(t('error'));
                } finally {
                  setWalkInLoading(false);
                }
              }}
            >
              {walkInLoading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : <UserPlus className="h-4 w-4 me-1" />}
              {t('add') || 'Add'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Last Updated ─────────────────────────────────────────────── */}
      <div className="pb-6 text-center">
        <p className="text-[10px] text-gray-600 dark:text-gray-400">
          {t('lastUpdated') || 'Last updated'}: {lastUpdated.toLocaleTimeString()}
        </p>
      </div>

      {/* 0.6.157 — Poster Studio dialog (AI Poster Service) */}
      <PosterStudioDialog open={posterStudioOpen} onOpenChange={setPosterStudioOpen} />

      {/* ─── Inline CSS for gradient animation ───────────────────────── */}
      <style jsx>{`
        @keyframes gradient-shift {
          0% { background-position: 0% 50%; }
          50% { background-position: 100% 50%; }
          100% { background-position: 0% 50%; }
        }
      `}</style>
    </div>
  );
}
