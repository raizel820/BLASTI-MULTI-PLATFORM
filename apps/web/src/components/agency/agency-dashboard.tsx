'use client';
import { fetchWithRetry } from '@/lib/fetch-with-retry';

import { useState, useEffect, useCallback, useMemo } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useIsMobile } from '@/hooks/use-mobile';
import { SimpleMobileDashboard } from './dashboard/SimpleMobileDashboard';
import { PhonePairingAgent } from './phone-pairing-agent';
import { useLanguage } from '@/hooks/use-language';
import { apiErrorText } from '@/lib/api-error-i18n';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { ErrorState } from '@/components/shared/error-state';
import { EmptyState } from '@/components/shared/empty-state';
import { diag, diagDump } from '@/lib/diag-log';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import {
  Users,
  Clock,
  CheckCircle2,
  Play,
  Pause,
  PhoneCall,
  UserCheck,
  UserX,
  XCircle,
  RefreshCw,
  Loader2,
  Radio,
  Layers,
  UserPlus,
  Volume2,
  CircleCheckBig,
  Ban,
  CheckSquare,
  Square,
  X,
  Download,
  AlertTriangle,
  BarChart3,
  QrCode,
  Zap,
  Lock,
  AlertCircle,
  Building2,
  Maximize,
  CalendarClock,
  ImagePlus,
} from 'lucide-react';
import { motion, useInView, AnimatePresence } from 'framer-motion';
import { toast } from 'sonner';
import { useRef } from 'react';
// Task 42-e + 46: NoShowAnalytics + PeakHoursAnalytics + WaitTimeChart +
// RatingDistribution + activity feed removed — all deep analytics live in the
// dedicated 'agency-analytics' sidebar section (components/agency/analytics/).
import QRCode from 'qrcode';
import { useRealtime } from '@/hooks/use-realtime';
import { CounterManagement } from '@/components/agency/dashboard/counter-management';
import { QueueTimeline } from '@/components/agency/dashboard/queue-timeline';
import { OfflineIndicator } from '@/components/agency/dashboard/offline-indicator';
import { ETABadge } from '@/components/agency/dashboard/eta-badge';
import { TicketConfirmation } from '@/components/agency/dashboard/ticket-confirmation';
import { CreateAgencyForm } from '@/components/agency/create-agency-form';
import { apiFetch } from '@/lib/api-fetch';
import { apiClient } from '@/lib/api-client';
import { isBothUnreachable } from '@/lib/api-client';
import { debounceTrailing } from '@/lib/debounce';
import { isQueueAccessible } from '@/hooks/use-subscription';
import { logQueue } from '@/lib/remote-logger';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
// Task 5-b — per-category terminology scope (owner side).
import { useCategoryTermScope } from '@/hooks/use-category-terms';
// 0.6.157 — AI Poster Service studio dialog (opened from the quick-actions row).
import { PosterStudioDialog } from './poster-studio';

interface QueueEntry {
  id: string;
  queueNumber: string;
  customerName: string;
  serviceName: string;
  serviceNameAr?: string;
  serviceNameFr?: string;
  joinedAt: string;
  status: string;
  position: number;
  isWalkIn?: boolean;
  walkInCustomerName?: string;
  preferredTime?: string;
  fixedTimeEnabled?: boolean;
  postponeCount?: number;
}

interface DashboardStats {
  todayReservations: number;
  currentlyWaiting: number;
  servedToday: number;
  avgWaitTime: number;
  currentQueueNumber: string;
  isPaused: boolean;
  noShowCount?: number;
  cancelledCount?: number;
  peakHour?: string;
  avgRating?: number;
  totalRatings?: number;
  noShowRate?: number;
  hourlyWaitTime?: number[];
  ratingDistribution?: number[];
  subscriptionStatus?: string;
  // 0.6.165 — plan-driven queue gate fields from GET /api/agency/stats.
  currentPlanName?: string | null;
  dormantOperations?: boolean;
  queueAccessible?: boolean;
  activeCounters?: number;
  walkInCount?: number;
  onlineReservationCount?: number;
  estimatedWaitRange?: { min: number; max: number; confidence: string };
}

interface ServiceStat {
  id: string;
  name: string;
  nameAr?: string;
  nameFr?: string;
  waitingCount: number;
  completedCount: number;
  _count?: { waiting: number; completed: number };
}

// ─── Animated Number Counter ───────────────────
function AnimatedCounter({ value, duration = 800 }: { value: number; duration?: number }) {
  const [display, setDisplay] = useState(0);
  const prevValue = useRef(0);

  useEffect(() => {
    const start = prevValue.current;
    const end = value;
    if (start === end) return;

    const startTime = performance.now();
    let rafId: number;

    const animate = (now: number) => {
      const elapsed = now - startTime;
      const progress = Math.min(elapsed / duration, 1);
      // Ease out cubic
      const eased = 1 - Math.pow(1 - progress, 3);
      setDisplay(Math.round(start + (end - start) * eased));
      if (progress < 1) {
        rafId = requestAnimationFrame(animate);
      } else {
        prevValue.current = end;
      }
    };

    rafId = requestAnimationFrame(animate);
    return () => cancelAnimationFrame(rafId);
  }, [value, duration]);

  return <>{display}</>;
}

// ─── Circular Progress ──────────────────────────
function CircularProgress({ value, size = 80, strokeWidth = 6 }: { value: number; size?: number; strokeWidth?: number }) {
  const radius = (size - strokeWidth) / 2;
  const circumference = radius * 2 * Math.PI;
  const offset = circumference - (value / 100) * circumference;
  const color = value > 80 ? '#10b981' : value > 50 ? '#f59e0b' : '#ef4444';

  return (
    <div className="relative" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="currentColor"
          strokeWidth={strokeWidth}
          className="text-gray-200 dark:text-gray-700"
        />
        <motion.circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          initial={{ strokeDashoffset: circumference }}
          animate={{ strokeDashoffset: offset }}
          transition={{ duration: 1, ease: 'easeOut' }}
        />
      </svg>
      <div className="absolute inset-0 flex items-center justify-center">
        <span className="text-lg font-bold text-foreground">{Math.round(value)}%</span>
      </div>
    </div>
  );
}

// ─── Section Header (unified section title) ────
function SectionHeader({ icon: Icon, title, count, action }: { icon: any; title: string; count?: number; action?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 mb-3">
      <div className="flex items-center gap-2">
        <div className="h-8 w-8 rounded-lg bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center flex-shrink-0">
          <Icon className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
        </div>
        <h2 className="text-base font-bold text-foreground">{title}</h2>
        {count !== undefined && (
          <Badge variant="secondary" className="text-xs">{count}</Badge>
        )}
      </div>
      {action}
    </div>
  );
}

// ─── Main Dashboard Component ───────────────────
export function AgencyDashboard() {
  const user = useAppStore((s) => s.user);
  const setView = useAppStore((s) => s.setView);
  const isViewActive = useAppStore((s) => s.currentView === 'agency-dashboard');
  const { t, lang } = useLanguage();

  // Task 5-b — per-category terminology scope for the OWNER side. The agency
  // profile fetch (fetchAgencyCode below) already runs on mount for the QR
  // code; it now also captures `category` so every t() call on the dashboard
  // (customersServed, waiting labels, …) resolves the category's overrides
  // (e.g. "Customer" → "Patient" for CLINIC). Silent-degrade on failure.
  const [agencyCategory, setAgencyCategory] = useState<string | null>(null);
  useCategoryTermScope(agencyCategory);

  const isMobile = useIsMobile();
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [waitingList, setWaitingList] = useState<QueueEntry[]>([]);
  const [serviceStats, setServiceStats] = useState<ServiceStat[]>([]);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState(false);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchLoading, setBatchLoading] = useState(false);
  const [exportLoading, setExportLoading] = useState(false);
  // 0.8.00 UX (P0 #3): track the caller's currently controlled counter so
  // Hero/Quick Action call-next passes counterId instead of failing.
  const [myControlledCounterId, setMyControlledCounterId] = useState<string | null>(null);
  const [qrCodeDataUrl, setQrCodeDataUrl] = useState<string>('');
  const [agencyCode, setAgencyCode] = useState<string>('');
  const [showQrModal, setShowQrModal] = useState(false);
  const [lastUpdated, setLastUpdated] = useState<Date>(new Date());
  const [walkInOpen, setWalkInOpen] = useState(false);
  // 0.6.157 — AI Poster Service studio dialog (quick-actions row).
  const [posterStudioOpen, setPosterStudioOpen] = useState(false);
  const [walkInName, setWalkInName] = useState('');
  const [walkInServiceId, setWalkInServiceId] = useState('');
  const [walkInLoading, setWalkInLoading] = useState(false);
  // 0.6.149 — manual walk-in CUSTOM SLOT: optional future date/time. When the
  // switch is off (default) the ticket is issued NOW exactly as before; when
  // on, the ticket joins the queue as a scheduled reservation (existing
  // FUTURE_DATE / FIXED_TIME_LATER machinery keeps it non-callable until the
  // slot arrives — no new backend scheduling state was needed).
  const [walkInScheduleEnabled, setWalkInScheduleEnabled] = useState(false);
  const [walkInDate, setWalkInDate] = useState('');
  const [walkInTime, setWalkInTime] = useState('');
  const [ticketConfirmation, setTicketConfirmation] = useState<{ visible: boolean; ticketNumber: string; customerName: string; serviceName: string }>({ visible: false, ticketNumber: '', customerName: '', serviceName: '' });
  const [wasOffline, setWasOffline] = useState(false);
  const fetchInProgressRef = useRef(false);
  // 0.8.10 — remember when a realtime/manual refresh arrived mid-fetch so it
  // runs immediately after the in-flight request completes instead of waiting
  // up to 10s for the next poll.
  const pendingRefetchRef = useRef(false);
  // 0.6.49 — reference guard for the cache-paint block in fetchData (see
  // there): identical cached payloads never re-setState across the 10s
  // poll ticks / realtime refetches.
  const paintedCacheRef = useRef<{ stats?: unknown; queue?: unknown; services?: unknown }>({});
  const autoRetryCountRef = useRef(0); // Task 41 — bounded silent auto-retry
  const pollIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollErrorShownRef = useRef(false); // Prevent toast spam during polling
  const currentPollMsRef = useRef(10000);
  const sectionRef = useRef<HTMLDivElement>(null);
  const isInView = useInView(sectionRef, { once: true });
  const agencyId = user?.agencyId || '';
  const realtime = useRealtime();

  // Task 31 bug 5 + 0.6.165: PLAN-DRIVEN queue gate — ACTIVE|TRIAL, or the
  // CURRENT plan's dormantOperations allowance (surfaced by /stats). The
  // admin re-dialing the plan re-locks / re-unlocks on the next poll.
  const queueLocked = !isQueueAccessible(stats?.subscriptionStatus, stats?.dormantOperations);
  const guardSubscription = () => {
    if (queueLocked) {
      toast.error(t('subscriptionRequired'));
      return true;
    }
    return false;
  };

  // Fetch agency profile for QR code
  const fetchAgencyCode = useCallback(async () => {
    if (!agencyId) return;
    try {
      const res = await apiFetch(`/api/agency/profile?agencyId=${encodeURIComponent(agencyId)}`);
      if (res.ok) {
        const data = await res.json();
        setAgencyCode(data.code || '');
        // Task 5-b — same payload carries the agency category → terminology scope.
        if (typeof data.category === 'string' && data.category) setAgencyCategory(data.category);
      }
    } catch { /* silent */ }
  }, [agencyId]);

  // Generate QR code client-side
  useEffect(() => {
    if (!agencyCode) return;
    const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://blastidz.online';
    const qrData = `${baseUrl}/?code=${agencyCode}`;
    QRCode.toDataURL(qrData, {
      width: 256,
      margin: 2,
      color: { dark: '#047857', light: '#ffffff' },
      errorCorrectionLevel: 'M',
    })
      .then((url) => setQrCodeDataUrl(url))
      .catch(() => { /* silent */ });
  }, [agencyCode]);

  // 0.6.127 — NOTE: `fetchDataNow` (the direct fetch) is declared below; the
  // debounced `fetchData` alias is created right after it (all realtime
  // handlers, the poll loop and the recovery paths call the debounced one).
  const fetchDataNow = useCallback(async (allowAutoRetry = true) => {
    if (!agencyId) {
      // No agency assigned — show setup prompt instead of error
      setLoading(false);
      return;
    }
    // Skip if a fetch is already in progress to prevent overlapping requests,
    // but mark pendingRefetchRef so realtime events arriving mid-fetch run right after.
    if (fetchInProgressRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    pendingRefetchRef.current = false;
    fetchInProgressRef.current = true;
    setFetchError(false);
    const fetchStartedAt = Date.now();
    let willAutoRetry = false;

    // 0.6.49 — instant paint from the ApiClient GET-cache: a returning
    // navigation repaints the last known dashboard IMMEDIATELY and lets the
    // network below revalidate silently — no skeleton flash when the data
    // is already on the device (desktop local SQLite via cache-1, or the
    // persisted snapshot from the last session). Reference-guarded so the
    // 10s poll and realtime refetches never re-setState identical payloads.
    let paintedSections = 0;
    const cachedStats = apiClient.peekCache(`/api/agency/stats?agencyId=${encodeURIComponent(agencyId)}`);
    const cachedQueue = apiClient.peekCache(`/api/agency/queue?agencyId=${encodeURIComponent(agencyId)}&status=WAITING,CALLED`);
    const cachedServices = apiClient.peekCache(`/api/agency/services?agencyId=${encodeURIComponent(agencyId)}`);
    if (cachedStats && paintedCacheRef.current.stats !== cachedStats.data) {
      paintedCacheRef.current.stats = cachedStats.data;
      setStats(cachedStats.data as DashboardStats);
      paintedSections++;
    }
    if (cachedQueue) {
      const entries = (cachedQueue.data as { entries?: QueueEntry[] } | null)?.entries;
      if (Array.isArray(entries) && paintedCacheRef.current.queue !== cachedQueue.data) {
        paintedCacheRef.current.queue = cachedQueue.data;
        setWaitingList(entries);
        paintedSections++;
      }
    }
    if (cachedServices) {
      const services = (cachedServices.data as { services?: ServiceStat[] } | null)?.services;
      if (Array.isArray(services) && paintedCacheRef.current.services !== cachedServices.data) {
        paintedCacheRef.current.services = cachedServices.data;
        setServiceStats(
          services.map((s) => ({
            ...s,
            waitingCount: s._count?.waiting ?? 0,
            completedCount: s._count?.completed ?? 0,
          }))
        );
        paintedSections++;
      }
    }
    // Anything painted → content mode; unpainted sections render their own
    // empty states for the (usually sub-second) revalidation instead of a
    // full-page skeleton. Nothing cached → previous skeleton behavior.
    if (paintedSections > 0) setLoading(false);
    try {

      // Use allSettled so a single section failure (e.g. analytics timeout)
      // never kills the entire dashboard — each section is independent.
      const results = await Promise.allSettled([
        fetchWithRetry(`/api/agency/stats?agencyId=${encodeURIComponent(agencyId)}`, { maxRetries: 0, cacheTtl: 0 }),
        fetchWithRetry(`/api/agency/queue?agencyId=${encodeURIComponent(agencyId)}&status=WAITING,CALLED`, { maxRetries: 0, cacheTtl: 0 }),
        fetchWithRetry(`/api/agency/services?agencyId=${encodeURIComponent(agencyId)}`, { maxRetries: 0, cacheTtl: 0 }),
      ]);

      // Extract responses; rejected promises yield null
      const statsRes = results[0].status === 'fulfilled' ? results[0].value : null;
      const listRes = results[1].status === 'fulfilled' ? results[1].value : null;
      const servicesRes = results[2].status === 'fulfilled' ? results[2].value : null;

      // Only fatal if EVERY section failed
      const anySuccess = [statsRes, listRes, servicesRes].some(r => r?.ok);
      if (!anySuccess) {
        // Task 41 — bounded SILENT auto-retry. Brief transient windows (token
        // rotation catch-up after import-session, local DB warming at boot →
        // 503, cloud blip during login) used to surface the full
        // "data loading failed" ErrorState on first paint. Keep the loading
        // state and retry quietly up to twice before showing the error UI.
        const attempt = autoRetryCountRef.current;
        const statuses = results.map((r, i) =>
          r.status === 'rejected' ? `${['stats','queue','services'][i]}:ERR` : `${['stats','queue','services'][i]}:${r.value?.status}`
        ).join(' ');
        // Enhanced diagnostics — per-section status AND response body snippet
        // so the "data loading failed" popup can be root-caused from the
        // persistent diagnostic timeline alone (status 401 → token rotation,
        // 503 → local DB still warming, 0 → local API down, etc.).
        const sectionDetail = await Promise.all(results.map(async (r, i) => {
          const name = ['stats', 'queue', 'services'][i];
          if (r.status === 'rejected') {
            const reason = r.reason instanceof Error ? r.reason.message : String(r.reason);
            return `${name}:REJECTED:${reason.slice(0, 150)}`;
          }
          const res = r.value;
          if (!res) return `${name}:NO_RESPONSE`;
          if (res.ok) return `${name}:OK`;
          let body = '';
          try { body = (await res.text()).slice(0, 200); } catch { /* ignore */ }
          return `${name}:${res.status}:${body}`;
        }));
        diag('dashboard-fail', {
          attempt,
          sections: sectionDetail,
          ms: Date.now() - fetchStartedAt,
          autoRetry: allowAutoRetry,
        });
        if (allowAutoRetry && attempt < 2) {
          autoRetryCountRef.current = attempt + 1;
          willAutoRetry = true;
          console.warn(`[Dashboard] all section fetches failed (${statuses}) — auto-retry ${attempt + 1}/2 in 1.5s`);
          setTimeout(() => {
            fetchInProgressRef.current = false;
            fetchData(true);
          }, 1500);
          return;
        }
        console.warn(`[Dashboard] all section fetches failed after auto-retries (${statuses}) — showing error state`);
        setFetchError(true);
        // Full timeline dump — copyable from the console (or
        // window.__blastiDiag.dump()) and persisted across reloads.
        diagDump('dashboard-error');
        if (!pollErrorShownRef.current) {
          toast.error(t('error'));
          pollErrorShownRef.current = true;
        }
        return;
      }

      // Process each section independently — partial failures are fine
      if (statsRes?.ok) {
        const data = await statsRes.json();
        setStats(data);
      }
      if (listRes?.ok) {
        const data = await listRes.json();
        setWaitingList(data.entries ?? []);
      }
      if (servicesRes?.ok) {
        const data = await servicesRes.json();
        if (data.services) {
          setServiceStats(
            data.services.map((s: ServiceStat) => ({
              ...s,
              waitingCount: s._count?.waiting ?? 0,
              completedCount: s._count?.completed ?? 0,
            }))
          );
        }
      }
      setLastUpdated(new Date());
      autoRetryCountRef.current = 0; // Task 41 — success resets the auto-retry budget
      pollErrorShownRef.current = false; // Reset on success so next poll failure can toast once
    } catch {
      // This catch is a safety net for truly unexpected errors (e.g. dynamic import failure).
      // With allSettled, normal fetch failures are handled above.
      setFetchError(true);
      if (!pollErrorShownRef.current) {
        toast.error(t('error'));
        pollErrorShownRef.current = true;
      }
    } finally {
      fetchInProgressRef.current = false;
      // Task 41 — while a silent auto-retry is pending, keep the loading
      // skeletons up instead of flashing an empty dashboard or the error UI.
      if (!willAutoRetry) setLoading(false);
      // 0.8.10 — replay any realtime/manual refresh that arrived mid-fetch.
      if (!willAutoRetry && pendingRefetchRef.current) {
        pendingRefetchRef.current = false;
        debouncedFetchRef.current?.(true);
      }
    }
  }, [agencyId]);

  // 0.6.127 — DEBOUNCED realtime/poll refetch. The 14 realtime event
  // handlers used to call the fetch DIRECTLY: one staff call-next emits
  // 2-3 queue events → 6-9 full network round-trips per action on every
  // open surface, and a bulk operation × N screens tripped the venue-wide
  // shared-IP rate limit exactly at peak. Trailing 300ms collapses each
  // burst into ONE fetch while staying instantly responsive (the poll loop,
  // payment-settled and rate-limit handlers all go through the same path).
  // Indirection via refs (updated in effects — react-hooks/refs forbids
  // touching refs during render) keeps `fetchData` fully stable so consumer
  // effects don't re-arm on every fetch identity change.
  const fetchDataNowRef = useRef(fetchDataNow);
  useEffect(() => {
    fetchDataNowRef.current = fetchDataNow;
  }, [fetchDataNow]);
  const debouncedFetchRef = useRef<((allowAutoRetry?: boolean) => void) | null>(null);
  useEffect(() => {
    debouncedFetchRef.current = debounceTrailing((allowAutoRetry?: boolean) => {
      void fetchDataNowRef.current(allowAutoRetry ?? true);
    }, 300);
    return () => {
      debouncedFetchRef.current?.cancel();
      debouncedFetchRef.current = null;
    };
  }, []);
  const fetchData = useCallback((allowAutoRetry = true) => {
    debouncedFetchRef.current?.(allowAutoRetry);
  }, []);

  // 0.8.00 UX (P0 #3): resolve my currently controlled counter id
  const fetchMyControlledCounter = useCallback(async () => {
    if (!agencyId || !user?.id) return;
    try {
      const res = await apiFetch(`/api/agency/counters?agencyId=${encodeURIComponent(agencyId)}`, { cacheTtl: 0 });
      if (!res.ok) return;
      const data = await res.json();
      const rows = (data?.counters ?? data?.data ?? (Array.isArray(data) ? data : [])) as Array<Record<string, unknown>>;
      const mine = rows.find((r) => r.controlledByUserId === user.id);
      if (mine) {
        setMyControlledCounterId(String(mine.id));
        return;
      }
      // UX for non-technical receptionists: when an agency has only ONE active
      // counter and nobody is currently controlling it, auto-claim it so the
      // operator can click "Call Next" immediately without seeing "Counter 0".
      const activeRows = rows.filter((r) => r.isActive !== false);
      if (activeRows.length === 1 && !activeRows[0].controlledByUserId && activeRows[0].id) {
        const soleId = String(activeRows[0].id);
        try {
          const claimRes = await apiFetch(`/api/agency/counters/${encodeURIComponent(soleId)}/claim`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ agencyId }),
          });
          if (claimRes.ok) {
            setMyControlledCounterId(soleId);
            return;
          }
        } catch { /* fallback to manual claim */ }
      }
      setMyControlledCounterId(null);
    } catch { /* silent — server still validates */ }
  }, [agencyId, user?.id]);

  useEffect(() => {
    void fetchMyControlledCounter();
  }, [fetchMyControlledCounter]);

  // Counter control lease heartbeat (60s + visibilitychange): prevents desktop
  // receptionists from silently losing their counter claim after ~3 minutes.
  useEffect(() => {
    if (!myControlledCounterId || !agencyId) return;
    let stopped = false;
    const beat = async () => {
      try {
        const res = await apiFetch(`/api/agency/counters/${encodeURIComponent(myControlledCounterId)}/heartbeat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ agencyId }),
        });
        if (res.status === 403 && !stopped) {
          setMyControlledCounterId(null);
          void fetchMyControlledCounter();
          toast.error(t('counterControlLost'));
        }
      } catch { /* transient — next beat retries */ }
    };
    void beat();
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
  }, [myControlledCounterId, agencyId, fetchMyControlledCounter, t]);

  const handleCallNext = async () => {
    if (guardSubscription()) return;
    setActionLoading('call');
    try {
      const payload: Record<string, string> = { agencyId };
      if (myControlledCounterId) payload.counterId = myControlledCounterId;
      const res = await apiFetch('/api/agency/queue/call-next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        // Queue event log — ticket claimed (success; ticket identity comes
        // from the response's reservation mirror). This surface sends no
        // counterId, so the server-assigned one (if any) is used.
        try {
          const data = await res.json().catch(() => null);
          const claimed = data?.reservation;
          logQueue('ticket_claimed', `Ticket ${claimed?.displayNumber || claimed?.queueNumber || 'next'} called`, {
            agencyId,
            counterId: claimed?.counterId || undefined,
            ticketId: claimed?.id,
            ticketNumber: claimed?.displayNumber || claimed?.queueNumber,
            serviceId: claimed?.serviceId || undefined,
            status: 'CALLED',
          });
        } catch { /* never block */ }
        toast.success(t('statusCalled'));
        fetchData();
      } else {
        const data = await res.json();
        // Task 37-e: staff must operate from an occupied counter — surface the
        // authority errors as friendly messages instead of raw codes.
        let errorMsg: string = apiErrorText(data.details || data.error, lang, [t('noQueue'), t('noQueue'), t('noQueue')]);
        if (data.error === 'OCCUPY_COUNTER_FIRST') errorMsg = t('occupyFirst');
        else if (data.error === 'COUNTER_CONTROL_REQUIRED') errorMsg = t('counterControlRequired');
        else if (data.error === 'COUNTER_SETUP_REQUIRED') errorMsg = t('counterSetupRequiredTitle');
        else if (typeof data.error === 'string' && data.error.startsWith('PERMISSION_DENIED')) errorMsg = t('counterPermissionDenied');
        // Queue event log — call-next failed (endpoint error included).
        try { logQueue('ticket_claimed', `Call-next failed: ${errorMsg}`, { agencyId }, 'error'); } catch { /* never block */ }
        toast.error(errorMsg);
      }
    } catch {
      // Queue event log — call-next network failure.
      try { logQueue('ticket_claimed', 'Call-next failed — network error', { agencyId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    } finally {
      setActionLoading(null);
    }
  };

  // 0.8.00 UX (Phase 4): fast desktop reception keyboard shortcuts.
  // Ignored while typing inside inputs/textareas/selects or when a modal is open.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (useAppStore.getState().currentView !== 'agency-dashboard') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      if (document.querySelector('[role="dialog"]')) return;
      if (actionLoading) return;
      if (e.code === 'Space') {
        e.preventDefault();
        void handleCallNext();
      } else if (e.key === 'Enter') {
        const calledEntry = waitingList.find((item) => item.status === 'CALLED');
        if (calledEntry) {
          e.preventDefault();
          void handleAction(calledEntry.id, 'complete');
        }
      } else if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        void handleTogglePause();
      } else if (e.key === 'r' || e.key === 'R') {
        const calledEntry = waitingList.find((item) => item.status === 'CALLED');
        if (calledEntry) {
          e.preventDefault();
          void handleAction(calledEntry.id, 'recall');
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  const handleTogglePause = async () => {
    setActionLoading('pause');
    try {
      const res = await apiFetch('/api/agency/queue/toggle-pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agencyId }),
      });
      if (res.ok) {
        // Queue event log — pause state flipped. The response carries the
        // authoritative new isPaused; fall back to the pre-toggle mirror.
        try {
          const data = await res.json().catch(() => null);
          const nowPaused = data?.isPaused ?? !stats?.isPaused;
          logQueue(nowPaused ? 'queue_paused' : 'queue_resumed', nowPaused ? 'Queue paused' : 'Queue resumed', { agencyId });
        } catch { /* never block */ }
        toast.success(stats?.isPaused ? t('queueResumed') : t('queuePaused'));
        fetchData();
      } else {
        // Queue event log — toggle failed (endpoint error included). The slug
        // reflects the ATTEMPTED action (stats.isPaused is the pre-toggle state).
        try {
          const data = await res.json().catch(() => null);
          logQueue(stats?.isPaused ? 'queue_resumed' : 'queue_paused', `Toggle pause failed: ${data?.error || 'rejected'}`, { agencyId }, 'error');
        } catch { /* never block */ }
      }
    } catch {
      // Queue event log — toggle pause network failure.
      try { logQueue(stats?.isPaused ? 'queue_resumed' : 'queue_paused', 'Toggle pause failed — network error', { agencyId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    } finally {
      setActionLoading(null);
    }
  };

  const handleAction = async (entryId: string, action: 'complete' | 'no_show' | 'cancel' | 'recall' | 'postpone') => {
    setActionLoading(`${entryId}-${action}`);
    // Queue event slugs mirror the PATCH action.
    const slug =
      action === 'complete' ? 'ticket_completed'
        : action === 'no_show' ? 'ticket_no_show'
        : action === 'recall' ? 'ticket_recalled'
        : action === 'postpone' ? 'ticket_postponed'
        : 'ticket_cancelled';
    const actionStatus =
      action === 'complete' ? 'COMPLETED'
        : action === 'no_show' ? 'NO_SHOW'
        : action === 'recall' ? 'CALLED'
        : action === 'postpone' ? 'WAITING'
        : 'CANCELLED';
    const actionLabel =
      action === 'complete' ? 'Mark-complete'
        : action === 'no_show' ? 'Mark no-show'
        : action === 'recall' ? 'Recall'
        : action === 'postpone' ? 'Postpone'
        : 'Cancel';
    try {
      const res = await apiFetch(`/api/agency/queue/${entryId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (res.ok) {
        // Queue event log — ticket status changed by staff.
        try { logQueue(slug, `${actionLabel} succeeded`, { agencyId, ticketId: entryId, status: actionStatus }); } catch { /* never block */ }
        toast.success(t('success'));
        fetchData();
      } else {
        const data = await res.json();
        // Queue event log — action failed (endpoint error included).
        try { logQueue(slug, `${actionLabel} failed: ${data?.error || 'rejected'}`, { agencyId, ticketId: entryId }, 'error'); } catch { /* never block */ }
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      // Queue event log — action network failure.
      try { logQueue(slug, `${actionLabel} failed — network error`, { agencyId, ticketId: entryId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    } finally {
      setActionLoading(null);
    }
  };

  const toggleBatchSelection = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const handleBatchComplete = async () => {
    if (selectedIds.size === 0) return;
    setBatchLoading(true);
    try {
      const promises = Array.from(selectedIds).map(id =>
        apiFetch(`/api/agency/queue/${id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'complete' }),
        })
      );
      const results = await Promise.allSettled(promises);
      let failedCount = 0;
      for (const r of results) {
        if (r.status === 'rejected') {
          failedCount++;
        } else if (r.status === 'fulfilled' && !r.value.ok) {
          failedCount++;
        }
      }
      // Queue event log — ONE batch event (never per ticket) with counts.
      try {
        logQueue('batch_completed', `Batch complete: ${results.length - failedCount}/${results.length} tickets completed`, {
          agencyId,
          total: results.length,
          successCount: results.length - failedCount,
          failCount: failedCount,
        }, failedCount > 0 ? 'warn' : 'info');
      } catch { /* never block */ }
      if (failedCount === 0) {
        toast.success(t('success'));
      } else if (failedCount < results.length) {
        toast.warning(t('batchPartialFail') || `${failedCount}/${results.length} actions failed, rest succeeded`);
      } else {
        toast.error(t('error'));
      }
      setSelectedIds(new Set());
      setBatchMode(false);
      fetchData();
    } catch {
      toast.error(t('error'));
    } finally {
      setBatchLoading(false);
    }
  };

  const exitBatchMode = () => {
    setBatchMode(false);
    setSelectedIds(new Set());
  };

  // Adaptive polling: starts at 10s, backs off to 30s on 429 rate limits.
  // Pauses automatically when Keep-Alive view is hidden in the background.
  useEffect(() => {
    if (!isViewActive) {
      if (pollIntervalRef.current) {
        clearInterval(pollIntervalRef.current);
        pollIntervalRef.current = null;
      }
      return;
    }
    fetchData();
    fetchAgencyCode();

    const scheduleNextPoll = () => {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      pollIntervalRef.current = setInterval(() => {
        // Skip polling when the API is unreachable to avoid a storm of failed requests
        if (isBothUnreachable()) return;
        // 0.7.00 (audit R3): the stats/queue GETs are deliberately
        // cache-exempt — every hidden-tab tick was 2 real network round-trips.
        // Pause while hidden; the visibility watcher below refetches on resume.
        if (typeof document !== 'undefined' && document.hidden) return;
        fetchData();
      }, currentPollMsRef.current);
    };
    scheduleNextPoll();

    // 0.7.00 (audit R3): refresh once when the tab becomes visible again so
    // the paused-while-hidden polls never leave stale data on return.
    const onVisibility = () => {
      if (!document.hidden && !isBothUnreachable()) fetchData();
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      if (pollIntervalRef.current) clearInterval(pollIntervalRef.current);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [isViewActive, fetchData, fetchAgencyCode, agencyId]);

  // Watch for 429 responses and back off polling
  useEffect(() => {
    const handler = (_e: Event) => {
      // If we see 429 errors, increase polling interval
      const newInterval = Math.min(currentPollMsRef.current + 10000, 60000);
      if (newInterval !== currentPollMsRef.current) {
        currentPollMsRef.current = newInterval;
        if (pollIntervalRef.current) {
          clearInterval(pollIntervalRef.current);
          pollIntervalRef.current = setInterval(() => {
            if (isBothUnreachable()) return;
            fetchData();
          }, newInterval);
        }
      }
    };
    window.addEventListener('blasti:rate-limited', handler);
    return () => window.removeEventListener('blasti:rate-limited', handler);
  }, [fetchData]);

  // 0.6.95 — instant subscription activation: when a payment settles (the
  // background watcher, the result view, or the realtime socket push), refetch
  // immediately so queueLock / subscriptionStatus flip to ACTIVE without
  // waiting for the next poll cycle.
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play') return;
    const onPaymentSettled = () => { fetchData(); };
    window.addEventListener('blasti:payment-settled', onPaymentSettled);
    return () => window.removeEventListener('blasti:payment-settled', onPaymentSettled);
  }, [fetchData]);

  // ─── Track offline/online transitions for auto-refresh ──────────────
  useEffect(() => {
    if (!realtime.isConnected) {
      setWasOffline(true);
    } else if (wasOffline && realtime.isConnected) {
      // Reconnected after being offline — auto-refresh data
      setWasOffline(false);
      fetchData();
      toast.success(t('reconnected' as any) || 'Connection restored — data refreshed');
    }
  }, [realtime.isConnected, wasOffline, fetchData, t]);

  // ─── Proactive recovery: refresh when offline cooldown expires ───────
  // When both-unreachable flag is active, the polling skips. After the
  // 30s cooldown expires, we proactively trigger a fetch instead of
  // waiting for the next polling tick (up to 10s delay).
  useEffect(() => {
    if (!isBothUnreachable()) return;
    // The flag expires in ~30s. Schedule a refresh 31s from now
    // (small buffer to ensure the flag has actually expired).
    const timer = setTimeout(() => {
      fetchData();
    }, 31_000);
    return () => clearTimeout(timer);
  }, [isBothUnreachable(), fetchData]);

  // ─── Realtime: Join agency room for instant updates ──────────────────
  useEffect(() => {
    if (!agencyId) return;
    realtime.joinAgency(agencyId);
    return () => {
      realtime.leaveAgency(agencyId);
    };

  }, [agencyId]);

  // ─── Realtime: Instant updates on queue events ──────────────────────
  useEffect(() => {
    const unsubscribers: (() => void)[] = [];

    const handleQueueEvent = () => {
      fetchData();
    };

    unsubscribers.push(realtime.onQueueCalled(handleQueueEvent));
    unsubscribers.push(realtime.onQueueCompleted(handleQueueEvent));
    unsubscribers.push(realtime.onQueueNoShow(handleQueueEvent));
    unsubscribers.push(realtime.onQueueCancelled(handleQueueEvent));
    unsubscribers.push(realtime.onQueueJoined(handleQueueEvent));
    unsubscribers.push(realtime.onQueueWalkIn(handleQueueEvent));
    unsubscribers.push(realtime.onQueuePaused(handleQueueEvent));
    unsubscribers.push(realtime.onQueueResumed(handleQueueEvent));
    unsubscribers.push(realtime.onQueuePositionChanged(handleQueueEvent));
    // Task 24: previously-unsubscribed events — customer cancel (queue:updated),
    // reclaim / qr-claim / import-walk-in (reservation:*), settings changes.
    // Without these the dashboard only found out on the next poll.
    unsubscribers.push(realtime.onQueueUpdated(handleQueueEvent));
    unsubscribers.push(realtime.onReservationCreated(handleQueueEvent));
    unsubscribers.push(realtime.onReservationUpdated(handleQueueEvent));
    unsubscribers.push(realtime.onReservationCancelled(handleQueueEvent));
    unsubscribers.push(realtime.onQueueSettingsUpdated(handleQueueEvent));
    // Task 75 (desktop local-first): the local API fires sync:data-applied
    // after a pull commits rows for ANY model — refetch so non-queue data
    // (services, branches, counters, agency settings) updates live too,
    // matching the webapp's cloud-direct behavior. No-op on web/cloud.
    unsubscribers.push(realtime.onSyncDataApplied(handleQueueEvent));
    // 0.8.00 UX (P0 #3): keep myControlledCounterId synced in real time
    const handleCounterSync = () => { void fetchMyControlledCounter(); };
    unsubscribers.push(realtime.onCounterClaimed(handleCounterSync));
    unsubscribers.push(realtime.onCounterReleased(handleCounterSync));
    unsubscribers.push(realtime.onCounterLost(handleCounterSync));

    return () => {
      unsubscribers.forEach(unsub => unsub());
    };
  }, [realtime, fetchData, fetchMyControlledCounter]);

  const handleExportCsv = async () => {
    if (!agencyId) return;
    setExportLoading(true);
    try {
      const res = await apiFetch(`/api/agency/export-csv?agencyId=${encodeURIComponent(agencyId)}`);
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `blasti-reservations-${new Date().toISOString().split('T')[0]}.csv`;
        a.click();
        URL.revokeObjectURL(url);
        toast.success(t('exportSuccess'));
      } else {
        toast.error(t('exportFailed'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setExportLoading(false);
    }
  };

  const handleAddWalkIn = async () => {
    if (guardSubscription()) return;
    if (!walkInName.trim() || !agencyId) return;
    // 0.6.149 — client-side guard for the custom slot: a scheduled walk-in
    // must carry a valid, non-past local date when the switch is on.
    let slotDate = '';
    let slotTime = '';
    if (walkInScheduleEnabled) {
      slotDate = walkInDate;
      slotTime = walkInTime;
      if (!slotDate) {
        toast.error(t('walkInSlotInvalidDate'));
        return;
      }
      // Local YYYY-MM-DD of "today" — the same calendar the backend pins to
      // Africa/Algiers; comparing strings keeps the check timezone-safe.
      const now = new Date();
      const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      if (slotDate < todayLocal) {
        toast.error(t('walkInSlotInvalidDate'));
        return;
      }
    }
    setWalkInLoading(true);
    try {
      const body: Record<string, string> = {
        agencyId,
        customerName: walkInName.trim(),
      };
      if (walkInServiceId) body.serviceId = walkInServiceId;
      if (walkInScheduleEnabled && slotDate) body.reservedDate = slotDate;
      if (walkInScheduleEnabled && slotTime) body.preferredTime = slotTime;
      const res = await apiFetch('/api/agency/queue/walk-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const data = await res.json();
        // Queue event log — walk-in ticket created (success).
        try {
          const r = data?.reservation;
          logQueue('ticket_created_walkin', `Walk-in ticket created (${r?.queueNumber || r?.displayNumber || 'ticket'})`, {
            agencyId,
            ...(walkInServiceId ? { serviceId: walkInServiceId } : {}),
            ticketId: r?.id,
            ticketNumber: r?.queueNumber || r?.displayNumber,
            source: 'walkin',
          });
        } catch { /* never block */ }
        toast.success(t('walkInCustomerAdded'));
        setWalkInOpen(false);
        setWalkInName('');
        setWalkInServiceId('');
        setWalkInScheduleEnabled(false);
        setWalkInDate('');
        setWalkInTime('');
        // Show ticket confirmation animation.
        // Backend returns { success, reservation: {..., queueNumber|displayNumber}, importToken }.
        if (data.reservation) {
          const selectedService = serviceStats.find(s => s.id === walkInServiceId);
          setTicketConfirmation({
            visible: true,
            ticketNumber: data.reservation.queueNumber || data.reservation.displayNumber || '',
            customerName: walkInName.trim(),
            serviceName: selectedService ? getServiceDisplayName(selectedService) : '',
          });
        }
        fetchData();
      } else {
        const data = await res.json();
        // Queue event log — walk-in creation failed (endpoint error included).
        try { logQueue('ticket_created_walkin', `Walk-in creation failed: ${data?.error || 'rejected'}`, { agencyId, ...(walkInServiceId ? { serviceId: walkInServiceId } : {}), source: 'walkin' }, 'error'); } catch { /* never block */ }
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      // Queue event log — walk-in creation network failure.
      try { logQueue('ticket_created_walkin', 'Walk-in creation failed — network error', { agencyId, ...(walkInServiceId ? { serviceId: walkInServiceId } : {}), source: 'walkin' }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    } finally {
      setWalkInLoading(false);
    }
  };

  const getServiceName = (entry: QueueEntry) => {
    if (lang === 'ar' && entry.serviceNameAr) return entry.serviceNameAr;
    if (lang === 'fr' && entry.serviceNameFr) return entry.serviceNameFr;
    return entry.serviceName;
  };

  const getServiceDisplayName = (s: ServiceStat) => {
    if (lang === 'ar' && s.nameAr) return s.nameAr;
    if (lang === 'fr' && s.nameFr) return s.nameFr;
    return s.name;
  };

  const formatTime = (dateStr: string) => {
    try {
      return new Date(dateStr).toLocaleTimeString(lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US', {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  };

  // Calculate completion rate
  const served = stats?.servedToday ?? 0;
  const noShows = stats?.noShowCount ?? 0;
  const cancelled = stats?.cancelledCount ?? 0;

  // Queue progress calculation
  const totalToday = stats?.todayReservations ?? 0;
  const queueProgress = totalToday > 0 ? Math.min(((served + noShows + cancelled) / totalToday) * 100, 100) : 0;

  // Last updated formatted time
  const lastUpdatedStr = useMemo(() => {
    try {
      return lastUpdated.toLocaleTimeString(lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      return '';
    }
  }, [lastUpdated, lang]);

  // ─── Mobile: Show SimpleMobileDashboard (barber/mechanic mode) ────────
  if (isMobile) {
    return (
      <>
        {/* 0.6.102 — phones take THIS branch, so the pairing agent MUST ride
            it too: the phone is the primary pairing target ("PHONE WITH
            BLASTI APP" filter) and announces its discovery signal here. */}
        <PhonePairingAgent />
        <SimpleMobileDashboard agencyId={agencyId} />
      </>
    );
  }

  if (loading) {
    return (
      <div className="p-4 lg:p-5 space-y-3">
        <div className="flex items-center justify-between">
          <Skeleton className="h-7 w-36 rounded-lg" />
          <div className="flex gap-2">
            <Skeleton className="h-8 w-20 rounded-lg" />
            <Skeleton className="h-8 w-8 rounded-lg" />
          </div>
        </div>
        <Skeleton className="h-24 rounded-2xl skeleton-shimmer" />
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {[...Array(4)].map((_, i) => (
            <Skeleton key={i} className="h-28 rounded-xl skeleton-shimmer" />
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <Skeleton className="h-36 rounded-2xl skeleton-shimmer" />
          <Skeleton className="h-36 rounded-2xl skeleton-shimmer" />
        </div>
        <Skeleton className="h-44 rounded-2xl skeleton-shimmer" />
      </div>
    );
  }

  // Show error state with retry if all fetches failed
  if (fetchError && !stats) {
    return (
      <div className="p-4 lg:p-5">
        <ErrorState onRetry={() => { setLoading(true); setFetchError(false); fetchData(); }} />
      </div>
    );
  }

  // Show agency creation form if user has no agency assigned
  if (!agencyId && !loading) {
    return (
      <div className="p-4 lg:p-5">
        <div className="min-h-[60vh] flex items-center justify-center">
          <CreateAgencyForm
            onAgencyCreated={() => {
              // The Zustand store is already updated by CreateAgencyForm.
              // After a short delay for re-render, fetch the dashboard data.
              setLoading(true);
              setFetchError(false);
              setTimeout(() => fetchData(), 500);
            }}
          />
        </div>
      </div>
    );
  }

  // Generate sparkline data from actual stats

  // Queue status level for the Now Serving card
  const avgWait = stats?.avgWaitTime ?? 0;
  const waitLevel = avgWait <= 10 ? 'low' : avgWait <= 25 ? 'medium' : 'high';
  const waitLevelConfig = {
    low: { label: t('lowWait'), dotColor: 'bg-emerald-300' },
    medium: { label: t('mediumWait'), dotColor: 'bg-amber-300' },
    high: { label: t('highWait'), dotColor: 'bg-rose-300' },
  };

  return (
    // 0.6.51 mobile audit — the floating batch action bar (fixed bottom-20,
    // see below) overlays the last section on <lg screens; the page needs its
    // own bottom clearance. Desktop keeps the original spacing.
    <div className="p-4 lg:p-6 pb-28 lg:pb-6 space-y-6 max-w-7xl mx-auto relative" ref={sectionRef}>

      {/* Offline Mode Banner */}
      <OfflineIndicator
        isConnected={realtime.isConnected}
        onReconnect={fetchData}
        t={t as any}
      />

      {/* 0.6.102 — DISCOVERY AUDIT: the phone-side half of the pairing
          protocol. When this agency account is opened on a PHONE (Capacitor),
          this agent announces the device on the branch LAN (mode 'phone'),
          receives pairing requests from the Device Manager, and the phone
          operator must ACCEPT or REJECT them. On acceptance the phone is
          registered for auto-connection onward (heartbeat + realtime device
          room) with the purpose: manage the shared queue under the master
          device. No-op on desktop browsers (they ARE the manager). */}
      <PhonePairingAgent />

      {/* Subscription Inactive Banner — only when the queue is actually
          locked (0.6.165): a FREE agency operating under the plan's
          dormantOperations allowance sees an upsell hint, not a lock. */}
      {queueLocked && stats?.subscriptionStatus && (
        <motion.div
          initial={{ opacity: 0, y: -10 }}
          animate={{ opacity: 1, y: 0 }}
          className="rounded-2xl bg-gradient-to-r from-amber-500 via-red-500 to-amber-500 p-[2px]"
        >
          <div className="rounded-[14px] bg-gradient-to-r from-amber-50 to-red-50 dark:from-amber-950/50 dark:to-red-950/50 p-4 flex items-center gap-3">
            <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-amber-500 to-red-500 flex items-center justify-center flex-shrink-0">
              <AlertCircle className="h-5 w-5 text-white" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="font-semibold text-amber-800 dark:text-amber-200 text-sm">{t('subscriptionInactive')}</p>
              <p className="text-xs text-amber-700/70 dark:text-amber-300/70 mt-0.5">{t('subscriptionRequired')}</p>
            </div>
            <Button
              onClick={() => setView('agency-subscription')}
              className="bg-gradient-to-r from-amber-500 to-red-500 hover:from-amber-600 hover:to-red-600 text-white rounded-xl h-9 px-4 text-sm font-semibold flex-shrink-0"
            >
              {t('activatePlan')}
            </Button>
          </div>
        </motion.div>
      )}

      {/* ═══ HEADER ═══ */}
      <header className="space-y-1">
        <motion.p
          initial={{ opacity: 0, y: -5 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.02 }}
          className="text-sm text-muted-foreground"
        >
          {t('welcomeBack')}, <span className="font-semibold text-foreground">{user?.fullName?.split(' ')[0] || ''}</span> 👋
        </motion.p>
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="text-xl lg:text-2xl font-bold text-foreground flex items-center gap-2">
              {t('agencyDashboard')}
              <motion.span
                animate={{ opacity: [1, 0.3, 1] }}
                transition={{ duration: 2, repeat: Infinity , ease: 'easeInOut' }}
                className={`flex items-center gap-1.5 text-xs ${realtime.isConnected ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}
              >
                <span className={`h-2 w-2 rounded-full inline-block live-pulse ${realtime.isConnected ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                {realtime.isConnected ? t('live') : (t('polling') || 'Polling')}
              </motion.span>
            </h1>
          </div>
          <div className="flex items-center gap-1.5 flex-shrink-0">
            <Button
              variant="outline"
              size="sm"
              onClick={handleExportCsv}
              disabled={exportLoading}
              className="h-8 px-2.5 rounded-lg gap-1 text-xs"
            >
              {exportLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
              <span className="hidden sm:inline">{t('exportCsv') || 'Export'}</span>
            </Button>
            <Button
              variant="ghost"
              size="icon"
              onClick={() => fetchData()}
              className="h-8 w-8"
            >
              <RefreshCw className="h-4 w-4" />
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                // Queue event log — desktop entry point into the full-screen
                // display (the display surface itself is AgencyFullscreen).
                try { logQueue('fullscreen_enter', 'agency console entered full-screen display', { agencyId }); } catch { /* never block */ }
                try {
                  const el = document.documentElement;
                  if (el.requestFullscreen) el.requestFullscreen();
                  else if ((el as any).webkitRequestFullscreen) (el as any).webkitRequestFullscreen();
                  else if ((el as any).msRequestFullscreen) (el as any).msRequestFullscreen();
                } catch { /* fullscreen may fail */ }
                setView('agency-fullscreen');
              }}
              className="h-8 px-2.5 rounded-lg gap-1.5 text-xs border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/30"
            >
              <Maximize className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t('fullscreenMode') || 'Fullscreen'}</span>
            </Button>
          </div>
        </div>
      </header>

      {/* ═══ SECTION 1: NOW SERVING (Hero) ═══ */}
      <section>
        <SectionHeader icon={Radio} title={t('nowServing') as string} />
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.04, type: 'spring', stiffness: 180, damping: 20 }}
        >
          <div className="relative overflow-hidden rounded-2xl bg-gradient-to-br from-emerald-600 via-teal-600 to-cyan-700 p-5 sm:p-7 shadow-xl shadow-emerald-600/20">
            {/* Decorative circles */}
            <div className="absolute top-0 end-0 h-32 w-32 rounded-full bg-white/5 -translate-y-10 translate-x-10" />
            <div className="absolute bottom-0 start-0 h-20 w-20 rounded-full bg-white/5 translate-y-8 -translate-x-8" />
            <div className="absolute top-1/2 end-1/4 h-40 w-40 rounded-full bg-white/[0.03] -translate-y-1/2" />
            {/* Dot pattern overlay */}
            <div className="absolute inset-0 opacity-[0.04]" style={{ backgroundImage: 'radial-gradient(circle, white 1px, transparent 1px)', backgroundSize: '20px 20px' }} />

            <div className="relative flex flex-col sm:flex-row items-center gap-5">
              {/* Left: Serving number with pulse ring */}
              <div className="flex flex-col items-center gap-2 flex-shrink-0">
                <p className="text-emerald-200 text-xs font-semibold tracking-wide uppercase flex items-center gap-1.5">
                  <span className="bg-gradient-to-r from-emerald-200 to-cyan-200 bg-clip-text text-transparent font-bold">
                    {t('nowServingHero') as string}
                  </span>
                  <motion.span
                    animate={{ opacity: [0.3, 1, 0.3] }}
                    transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full inline-block ${waitLevelConfig[waitLevel].dotColor}`} />
                  </motion.span>
                </p>

                {/* Pulsing ring around the number */}
                <div className="relative">
                  {!stats?.isPaused && (
                    <motion.div
                      className="absolute inset-0 rounded-full"
                      animate={{
                        boxShadow: [
                          '0 0 0 0 rgba(110, 231, 183, 0.5)',
                          '0 0 0 20px rgba(110, 231, 183, 0)',
                          '0 0 0 0 rgba(110, 231, 183, 0)',
                        ],
                      }}
                      transition={{ duration: 2, repeat: Infinity, ease: 'easeOut' }}
                    />
                  )}
                  <motion.div
                    key={waitingList.find(e => e.status === 'CALLED')?.queueNumber || stats?.currentQueueNumber}
                    initial={{ scale: 0.7, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ type: 'spring', stiffness: 220, damping: 18 }}
                    className="h-28 w-28 sm:h-32 sm:w-32 lg:h-36 lg:w-36 rounded-full bg-white/10 backdrop-blur-sm border-2 border-white/20 flex items-center justify-center ticket-glow"
                  >
                    <span className="text-5xl sm:text-6xl lg:text-7xl font-black text-white tracking-tight leading-none">
                      {waitingList.find(e => e.status === 'CALLED')?.queueNumber || stats?.currentQueueNumber || '—'}
                    </span>
                  </motion.div>
                </div>

                {/* Counter name */}
                <div className="flex items-center gap-1.5 mt-1">
                  <Badge className={`text-[9px] px-2 py-0.5 h-5 ${
                    stats?.isPaused
                      ? 'bg-amber-400/30 text-amber-100 border-amber-400/30'
                      : 'bg-emerald-400/30 text-emerald-100 border-emerald-400/30'
                  }`}>
                    {stats?.isPaused ? t('queuePausedLabel') : t('queueActive')}
                  </Badge>
                  <span className="text-[11px] text-emerald-200/80 font-medium">
                    {t('counterLabel') as string} {stats?.activeCounters ?? 1}
                  </span>
                </div>
              </div>

              {/* Center: Progress & details */}
              <div className="flex-1 min-w-0 text-center sm:text-start">
                <div className="mb-3">
                  <div className="flex items-center justify-center sm:justify-start gap-2 mb-1.5">
                    <span className="text-emerald-100 text-xs">{t('queueProgress')}</span>
                    <span className="text-white font-bold text-xs">{Math.round(queueProgress)}%</span>
                  </div>
                  <div className="h-3 w-full max-w-md rounded-full bg-white/15 overflow-hidden">
                    <motion.div
                      initial={{ width: 0 }}
                      animate={{ width: `${queueProgress}%` }}
                      transition={{ duration: 0.8, ease: 'easeOut' }}
                      className="h-full rounded-full bg-gradient-to-r from-emerald-300 via-teal-300 to-cyan-300"
                    />
                  </div>
                  <div className="flex items-center justify-center sm:justify-between text-[11px] text-emerald-200/70 mt-1.5 max-w-md">
                    <span>{served} {t('servedLabel')}</span>
                    <span>{stats?.currentlyWaiting ?? 0} {t('waitingLabel')}</span>
                  </div>
                </div>

                {/* Refresh status */}
                <div className="flex items-center justify-center sm:justify-start gap-2 mt-3 text-xs text-emerald-100/80">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-300" />
                  <span>{t('autoRefreshActive')}</span>
                  <span className="text-emerald-200/70">· {t('lastRefreshed')}: {lastUpdatedStr}</span>
                </div>
              </div>

              {/* Right: Action buttons */}
              <div className="flex sm:flex-col gap-2 flex-shrink-0">
                <Tooltip>
                  <TooltipTrigger asChild>
                    <motion.div whileHover={{ scale: 1.05 }} whileTap={{ scale: 0.95 }} className={queueLocked ? 'cursor-not-allowed' : undefined}>
                      <Button
                        onClick={() => { if (!guardSubscription()) handleCallNext(); }}
                        disabled={actionLoading === 'call' || stats?.isPaused || queueLocked}
                        className="h-11 px-5 rounded-xl bg-gradient-to-r from-emerald-400 to-teal-400 hover:from-emerald-300 hover:to-teal-300 text-emerald-900 font-bold shadow-lg shadow-emerald-400/30 gap-2 disabled:opacity-50 transition-all duration-200 text-sm"
                      >
                        {actionLoading === 'call' ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : queueLocked ? (
                          <Lock className="h-4 w-4" />
                        ) : (
                          <PhoneCall className="h-4 w-4" />
                        )}
                        {t('callNextAction') as string}
                      </Button>
                    </motion.div>
                  </TooltipTrigger>
                  {queueLocked && (
                    <TooltipContent>{t('subscriptionLockedTooltip')}</TooltipContent>
                  )}
                </Tooltip>
                <motion.div whileHover={{ scale: 1.05 }} whileTap={{ scale: 0.95 }}>
                  <Button
                    onClick={() => {
                      const calledEntry = waitingList.find(e => e.status === 'CALLED');
                      if (calledEntry) handleAction(calledEntry.id, 'complete');
                    }}
                    disabled={!!actionLoading || !waitingList.some(e => e.status === 'CALLED')}
                    className="h-11 px-5 rounded-xl bg-white/15 backdrop-blur-sm hover:bg-white/25 text-white font-bold border border-white/20 shadow-lg gap-2 disabled:opacity-40 transition-all duration-200 text-sm"
                  >
                    <CheckCircle2 className="h-4 w-4" />
                    {t('completeAction') as string}
                  </Button>
                </motion.div>
              </div>
            </div>
          </div>
        </motion.div>
      </section>

      {/* ═══ SECTION 2: QUICK ACTIONS ═══ */}
      <section>
        <SectionHeader icon={Zap} title={t('quickActions') || 'Quick Actions'} />
        <motion.div
          initial={{ opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.05 }}
        >
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            {/* Call Next */}
            <Tooltip>
              <TooltipTrigger asChild>
                <motion.div whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }} className={queueLocked ? 'cursor-not-allowed' : undefined}>
                  <Button
                    onClick={() => { if (!guardSubscription()) handleCallNext(); }}
                    disabled={actionLoading === 'call' || stats?.isPaused || queueLocked}
                    className="w-full h-14 rounded-2xl bg-gradient-to-br from-emerald-500 to-emerald-700 hover:from-emerald-600 hover:to-emerald-800 text-white font-semibold shadow-lg shadow-emerald-500/20 gap-2 disabled:opacity-50 transition-all duration-200"
                  >
                    {actionLoading === 'call' ? (
                      <Loader2 className="h-5 w-5 animate-spin" />
                    ) : queueLocked ? (
                      <Lock className="h-5 w-5" />
                    ) : (
                      <PhoneCall className="h-5 w-5" />
                    )}
                    <span className="text-sm">{t('callNext')}</span>
                  </Button>
                </motion.div>
              </TooltipTrigger>
              {queueLocked && (
                <TooltipContent>{t('subscriptionLockedTooltip')}</TooltipContent>
              )}
            </Tooltip>

            {/* Toggle Queue (Pause/Resume) */}
            <motion.div whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }}>
              <Button
                onClick={handleTogglePause}
                disabled={actionLoading === 'pause'}
                variant="outline"
                className={`w-full h-14 rounded-2xl font-semibold gap-2 border-2 transition-all duration-200 ${
                  stats?.isPaused
                    ? 'border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/30'
                    : 'border-amber-300 bg-amber-50 text-amber-700 dark:border-amber-700 dark:bg-amber-900/20 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-900/30'
                }`}
              >
                {actionLoading === 'pause' ? (
                  <Loader2 className="h-5 w-5 animate-spin" />
                ) : stats?.isPaused ? (
                  <Play className="h-5 w-5" />
                ) : (
                  <Pause className="h-5 w-5" />
                )}
                <span className="text-sm">{stats?.isPaused ? t('resumeQueue') : t('pauseQueue')}</span>
              </Button>
            </motion.div>

            {/* Add Walk-in Customer */}
            <Tooltip>
              <TooltipTrigger asChild>
                <motion.div whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }} className={queueLocked ? 'cursor-not-allowed' : undefined}>
                  <Button
                    onClick={() => { if (!guardSubscription()) setWalkInOpen(true); }}
                    disabled={queueLocked}
                    variant="outline"
                    className="w-full h-14 rounded-2xl font-semibold gap-2 border-2 border-rose-300 bg-rose-50 text-rose-700 dark:border-rose-700 dark:bg-rose-900/20 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-900/30 transition-all duration-200 disabled:opacity-50"
                  >
                    {queueLocked ? <Lock className="h-5 w-5" /> : <UserPlus className="h-5 w-5" />}
                    <span className="text-sm">{t('addWalkInCustomer')}</span>
                  </Button>
                </motion.div>
              </TooltipTrigger>
              {queueLocked && (
                <TooltipContent>{t('subscriptionLockedTooltip')}</TooltipContent>
              )}
            </Tooltip>

            {/* View QR Code */}
            <motion.div whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }}>
              <Button
                onClick={() => setShowQrModal(true)}
                variant="outline"
                className="w-full h-14 rounded-2xl font-semibold gap-2 border-2 border-teal-300 bg-teal-50 text-teal-700 dark:border-teal-700 dark:bg-teal-900/20 dark:text-teal-400 hover:bg-teal-100 dark:hover:bg-teal-900/30 transition-all duration-200"
              >
                <QrCode className="h-5 w-5" />
                <span className="text-sm">{t('viewQrCode')}</span>
              </Button>
            </motion.div>

            {/* 0.6.157 — Create Poster (AI Poster Service studio) */}
            <Tooltip>
              <TooltipTrigger asChild>
                <motion.div whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }}>
                  <Button
                    onClick={() => setPosterStudioOpen(true)}
                    variant="outline"
                    className="w-full h-14 rounded-2xl font-semibold gap-2 border-2 border-emerald-300 bg-emerald-50 text-emerald-700 dark:border-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-900/30 transition-all duration-200"
                  >
                    <ImagePlus className="h-5 w-5" />
                    <span className="text-sm">{t('createPoster')}</span>
                  </Button>
                </motion.div>
              </TooltipTrigger>
              <TooltipContent>{t('createPosterTooltip')}</TooltipContent>
            </Tooltip>
          </div>
        </motion.div>
      </section>

      {/* ═══ SECTION 3: QUEUE OVERVIEW (Stats) ═══ */}
      <section>
        <SectionHeader icon={BarChart3} title={t('queueOverview') || 'Queue Overview'} />
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {/* Total Today */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.05 }}
          >
            <div className="relative overflow-hidden rounded-2xl p-[1px] bg-gradient-to-br from-emerald-400 to-emerald-600">
              <div className="rounded-[14px] bg-white dark:bg-gray-900 p-3 sm:p-4 relative overflow-hidden h-full">
                {/* Dot pattern */}
                <div className="absolute inset-0 opacity-[0.03] dark:opacity-[0.06]" style={{ backgroundImage: 'radial-gradient(circle, currentColor 1px, transparent 1px)', backgroundSize: '16px 16px' }} />
                <div className="relative flex items-start justify-between">
                  <div>
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-emerald-500 to-emerald-600 flex items-center justify-center">
                        <Users className="h-3.5 w-3.5 text-white" />
                      </div>
                      <span className="text-[10px] text-muted-foreground font-medium">{t('totalToday')}</span>
                    </div>
                    <p className="text-2xl sm:text-3xl font-black leading-none bg-gradient-to-r from-emerald-500 to-teal-500 bg-clip-text text-transparent">
                      <AnimatedCounter value={stats?.todayReservations ?? 0} />
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </motion.div>

          {/* Waiting */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.1 }}
          >
            <div className="relative overflow-hidden rounded-2xl p-[1px] bg-gradient-to-br from-teal-400 to-teal-600">
              <div className="rounded-[14px] bg-white dark:bg-gray-900 p-3 sm:p-4 relative overflow-hidden h-full">
                <div className="absolute inset-0 opacity-[0.03] dark:opacity-[0.06]" style={{ backgroundImage: 'radial-gradient(circle, currentColor 1px, transparent 1px)', backgroundSize: '16px 16px' }} />
                <div className="relative flex items-start justify-between">
                  <div>
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-teal-500 to-teal-600 flex items-center justify-center">
                        <Clock className="h-3.5 w-3.5 text-white" />
                      </div>
                      <span className="text-[10px] text-muted-foreground font-medium">{t('queueLengthShort')}</span>
                    </div>
                    <p className="text-2xl sm:text-3xl font-black leading-none bg-gradient-to-r from-teal-500 to-cyan-500 bg-clip-text text-transparent">
                      <AnimatedCounter value={stats?.currentlyWaiting ?? 0} />
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </motion.div>

          {/* Served */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.15 }}
          >
            <div className="relative overflow-hidden rounded-2xl p-[1px] bg-gradient-to-br from-cyan-400 to-cyan-600">
              <div className="rounded-[14px] bg-white dark:bg-gray-900 p-3 sm:p-4 relative overflow-hidden h-full">
                <div className="absolute inset-0 opacity-[0.03] dark:opacity-[0.06]" style={{ backgroundImage: 'radial-gradient(circle, currentColor 1px, transparent 1px)', backgroundSize: '16px 16px' }} />
                <div className="relative flex items-start justify-between">
                  <div>
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-cyan-500 to-cyan-600 flex items-center justify-center">
                        <CheckCircle2 className="h-3.5 w-3.5 text-white" />
                      </div>
                      <span className="text-[10px] text-muted-foreground font-medium">{t('customersServed')}</span>
                    </div>
                    <p className="text-2xl sm:text-3xl font-black leading-none bg-gradient-to-r from-cyan-500 to-teal-500 bg-clip-text text-transparent">
                      <AnimatedCounter value={stats?.servedToday ?? 0} />
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </motion.div>

          {/* No-Show Rate */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.2 }}
          >
            <div className="relative overflow-hidden rounded-2xl p-[1px] bg-gradient-to-br from-amber-400 to-amber-600">
              <div className="rounded-[14px] bg-white dark:bg-gray-900 p-3 sm:p-4 relative overflow-hidden h-full">
                <div className="absolute inset-0 opacity-[0.03] dark:opacity-[0.06]" style={{ backgroundImage: 'radial-gradient(circle, currentColor 1px, transparent 1px)', backgroundSize: '16px 16px' }} />
                <div className="relative flex items-start justify-between">
                  <div>
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-amber-500 to-amber-600 flex items-center justify-center">
                        <AlertTriangle className="h-3.5 w-3.5 text-white" />
                      </div>
                      <span className="text-[10px] text-muted-foreground font-medium">{t('noShowShort')}</span>
                    </div>
                    <p className="text-2xl sm:text-3xl font-black leading-none bg-gradient-to-r from-amber-500 to-amber-600 bg-clip-text text-transparent">
                      <AnimatedCounter value={stats?.noShowRate ?? 0} />
                      <span className="text-sm font-semibold ms-0.5 bg-gradient-to-r from-amber-500 to-amber-600 bg-clip-text text-transparent">%</span>
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </motion.div>

          {/* Walk-in Count */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.25 }}
          >
            <div className="relative overflow-hidden rounded-2xl p-[1px] bg-gradient-to-br from-emerald-400 to-teal-500">
              <div className="rounded-[14px] bg-white dark:bg-gray-900 p-3 sm:p-4 relative overflow-hidden h-full">
                <div className="absolute inset-0 opacity-[0.03] dark:opacity-[0.06]" style={{ backgroundImage: 'radial-gradient(circle, currentColor 1px, transparent 1px)', backgroundSize: '16px 16px' }} />
                <div className="relative flex items-start justify-between">
                  <div>
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-emerald-400 to-teal-500 flex items-center justify-center">
                        <UserPlus className="h-3.5 w-3.5 text-white" />
                      </div>
                      <span className="text-[10px] text-muted-foreground font-medium">{t('walkInCount' as any) || 'Walk-ins'}</span>
                    </div>
                    <p className="text-2xl sm:text-3xl font-black leading-none bg-gradient-to-r from-emerald-500 to-teal-500 bg-clip-text text-transparent">
                      <AnimatedCounter value={stats?.walkInCount ?? 0} />
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </motion.div>

          {/* Active Counters */}
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.3 }}
          >
            <div className="relative overflow-hidden rounded-2xl p-[1px] bg-gradient-to-br from-teal-400 to-emerald-500">
              <div className="rounded-[14px] bg-white dark:bg-gray-900 p-3 sm:p-4 relative overflow-hidden h-full">
                <div className="absolute inset-0 opacity-[0.03] dark:opacity-[0.06]" style={{ backgroundImage: 'radial-gradient(circle, currentColor 1px, transparent 1px)', backgroundSize: '16px 16px' }} />
                {/* Pulse animation for active counters */}
                {!stats?.isPaused && (stats?.activeCounters ?? 0) > 0 && (
                  <motion.div
                    className="absolute top-2 end-2 h-2.5 w-2.5 rounded-full bg-emerald-500/60"
                    animate={{ scale: [1, 1.5, 1], opacity: [0.6, 1, 0.6] }}
                    transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
                  />
                )}
                <div className="relative flex items-start justify-between">
                  <div>
                    <div className="flex items-center gap-1.5 mb-1.5">
                      <div className="h-7 w-7 rounded-lg bg-gradient-to-br from-teal-400 to-emerald-500 flex items-center justify-center">
                        <Layers className="h-3.5 w-3.5 text-white" />
                      </div>
                      <span className="text-[10px] text-muted-foreground font-medium">{t('activeCounters' as any) || 'Active Counters'}</span>
                    </div>
                    <p className="text-2xl sm:text-3xl font-black leading-none bg-gradient-to-r from-teal-500 to-emerald-500 bg-clip-text text-transparent">
                      <AnimatedCounter value={stats?.activeCounters ?? 1} />
                    </p>
                    {stats?.estimatedWaitRange && (
                      <p className="text-[10px] text-muted-foreground mt-1">
                        ETA: {(stats.estimatedWaitRange as any).min ?? (stats.estimatedWaitRange as any).minMinutes}–{(stats.estimatedWaitRange as any).max ?? (stats.estimatedWaitRange as any).maxMinutes} min
                      </p>
                    )}
                  </div>
                  {/* Mini pulse rings when active */}
                  {!stats?.isPaused && (stats?.activeCounters ?? 0) > 0 && (
                    <div className="flex items-center gap-0.5 mt-1">
                      {[0, 1, 2].map(i => (
                        <motion.div
                          key={i}
                          className="h-1.5 w-1.5 rounded-full bg-emerald-400/60"
                          animate={{ scale: [1, 1.4, 1], opacity: [0.3, 0.8, 0.3] }}
                          transition={{ duration: 1.5, repeat: Infinity, ease: 'easeInOut', delay: i * 0.3 }}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          </motion.div>
        </div>
      </section>

      {/* ═══ SECTION 4 & 5: 2-COLUMN DESKTOP COCKPIT (Waiting List + Counters) ═══ */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4 items-start">
      <section className="xl:col-span-7 min-w-0">
        <SectionHeader
          icon={Users}
          title={t('waitingList')}
          count={waitingList.length}
          action={
            <Button
              variant={batchMode ? 'default' : 'outline'}
              size="sm"
              className={batchMode
                ? 'h-8 px-3 rounded-lg gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs'
                : 'h-8 px-3 rounded-lg gap-1.5 text-xs'
              }
              onClick={() => batchMode ? exitBatchMode() : setBatchMode(true)}
            >
              {batchMode ? <CheckSquare className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
              {batchMode ? t('exitBatchMode') : t('batchMode')}
            </Button>
          }
        />
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
          <CardContent className="pt-6 space-y-3">
            {batchMode && selectedIds.size > 0 && (
              <p className="text-xs text-muted-foreground">
                {t('selectTickets')} · {selectedIds.size} {t('selected')}
              </p>
            )}
            {waitingList.length === 0 ? (
              <EmptyState
                iconComponent={Users}
                title={t('noQueue')}
                description={t('noQueueHint')}
              />
            ) : (
              <div className="space-y-2 max-h-[60dvh] md:max-h-80 overflow-y-auto custom-scrollbar">
                {waitingList.map((entry, idx) => (
                  <motion.div
                    key={entry.id}
                    initial={{ opacity: 0, x: -10 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: idx * 0.03 }}
                    className={idx % 2 === 0
                      ? "flex items-center justify-between p-3 rounded-xl bg-gray-50/80 dark:bg-gray-900/50 hover:bg-emerald-50 dark:hover:bg-emerald-900/10 hover:shadow-md hover:shadow-emerald-500/5 transition-all duration-200 group"
                      : "flex items-center justify-between p-3 rounded-xl bg-white dark:bg-gray-900/30 hover:bg-emerald-50 dark:hover:bg-emerald-900/10 hover:shadow-md hover:shadow-emerald-500/5 transition-all duration-200 group"
                    }
                  >
                    <div className="flex items-center gap-3">
                      <div className={`min-h-10 min-w-10 px-2.5 py-1 rounded-xl flex items-center justify-center transition-colors duration-200 ${
                        entry.status === 'CALLED'
                          ? 'bg-emerald-500 text-white'
                          : 'bg-emerald-100 dark:bg-emerald-900/30'
                      }`}>
                        <span className={`text-xs sm:text-sm font-bold whitespace-nowrap ${entry.status === 'CALLED' ? 'text-white' : 'text-emerald-700 dark:text-emerald-400'}`}>
                          {entry.queueNumber}
                        </span>
                      </div>
                      <div className="hidden sm:block min-w-0">
                        <p className="text-sm font-medium text-foreground truncate">{entry.customerName}</p>
                        <p className="text-xs text-muted-foreground">{getServiceName(entry)}</p>
                      </div>
                      <div className="sm:hidden min-w-0">
                        <p className="text-xs font-medium text-foreground truncate max-w-[80px]">{entry.customerName}</p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2">
                      <span className="text-xs text-muted-foreground hidden md:block">
                        {formatTime(entry.joinedAt)}
                      </span>
                      {entry.status === 'CALLED' && (
                        <Badge className="bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400 text-[10px]">
                          {t('statusCalled')}
                        </Badge>
                      )}
                      <div className={`flex items-center gap-1 transition-opacity ${batchMode ? 'opacity-100' : 'opacity-60 group-hover:opacity-100'}`}>
                        {batchMode && entry.status === 'WAITING' && (
                          <Checkbox
                            checked={selectedIds.has(entry.id)}
                            onCheckedChange={() => toggleBatchSelection(entry.id)}
                            className="h-8 w-8 rounded-lg border-emerald-300 dark:border-emerald-700 data-[state=checked]:bg-emerald-600 data-[state=checked]:border-emerald-600"
                            aria-label={t('selectTickets')}
                          />
                        )}
                        {(entry.status === 'CALLED' || entry.status === 'SERVING') && (
                          <>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-9 px-2.5 text-sky-700 dark:text-sky-400 border-sky-200 dark:border-sky-800 hover:bg-sky-50 dark:hover:bg-sky-900/20"
                              onClick={() => handleAction(entry.id, 'recall')}
                              title={lang === 'ar' ? 'إعادة النداء (R)' : lang === 'fr' ? 'Rappeler (R)' : 'Recall (R)'}
                              aria-label={lang === 'ar' ? 'إعادة النداء' : lang === 'fr' ? 'Rappeler' : 'Recall'}
                              disabled={!!actionLoading}
                            >
                              <Volume2 className="h-4 w-4" />
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-9 px-2.5 text-emerald-700 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800 hover:bg-emerald-50 dark:hover:bg-emerald-900/20"
                              onClick={() => handleAction(entry.id, 'complete')}
                              title={`${t('markCompleted')} (Enter)`}
                              aria-label={t('markCompleted')}
                              disabled={!!actionLoading}
                            >
                              <UserCheck className="h-4 w-4" />
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-9 px-2.5 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800 hover:bg-amber-50 dark:hover:bg-amber-900/20"
                              onClick={() => handleAction(entry.id, 'postpone')}
                              title={lang === 'ar' ? 'تأجيل الدور' : lang === 'fr' ? 'Reporter le ticket' : 'Postpone ticket'}
                              aria-label={lang === 'ar' ? 'تأجيل الدور' : lang === 'fr' ? 'Reporter le ticket' : 'Postpone ticket'}
                              disabled={!!actionLoading}
                            >
                              <Clock className="h-4 w-4" />
                            </Button>
                            <AlertDialog>
                              <AlertDialogTrigger asChild>
                                <Button
                                  size="sm"
                                  variant="outline"
                                  className="h-9 w-9 p-0 text-amber-700 dark:text-amber-400 border-amber-200 dark:border-amber-800 hover:bg-amber-50 dark:hover:bg-amber-900/20"
                                  title={t('markNoShow')}
                                  aria-label={t('markNoShow')}
                                  disabled={!!actionLoading}
                                >
                                  <UserX className="h-4 w-4" />
                                </Button>
                              </AlertDialogTrigger>
                              <AlertDialogContent className="sm:max-w-md">
                                <AlertDialogHeader>
                                  <AlertDialogTitle>{t('markNoShow')}</AlertDialogTitle>
                                  <AlertDialogDescription>
                                    {lang === 'ar'
                                      ? `هل أنت متأكد من تسجيل التذكرة ${entry.queueNumber} كغائب؟`
                                      : lang === 'fr'
                                      ? `Marquer le ticket ${entry.queueNumber} comme absent ?`
                                      : `Mark ticket ${entry.queueNumber} as no-show?`}
                                  </AlertDialogDescription>
                                </AlertDialogHeader>
                                <AlertDialogFooter>
                                  <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
                                  <AlertDialogAction
                                    className="bg-amber-600 hover:bg-amber-700 text-white"
                                    onClick={() => handleAction(entry.id, 'no_show')}
                                  >
                                    {t('markNoShow')}
                                  </AlertDialogAction>
                                </AlertDialogFooter>
                              </AlertDialogContent>
                            </AlertDialog>
                          </>
                        )}
                        <AlertDialog>
                          <AlertDialogTrigger asChild>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-9 w-9 p-0 text-red-600 border-red-200 dark:border-red-800 hover:bg-red-50 dark:hover:bg-red-900/20"
                              title={t('cancelRes')}
                              aria-label={t('markCancelled')}
                              disabled={!!actionLoading}
                            >
                              <XCircle className="h-4 w-4" />
                            </Button>
                          </AlertDialogTrigger>
                          <AlertDialogContent className="sm:max-w-md">
                            <AlertDialogHeader>
                              <AlertDialogTitle>{t('cancelRes')}</AlertDialogTitle>
                              <AlertDialogDescription>
                                {lang === 'ar'
                                  ? `هل أنت متأكد من إلغاء التذكرة ${entry.queueNumber}؟`
                                  : lang === 'fr'
                                  ? `Annuler définitivement le ticket ${entry.queueNumber} ?`
                                  : `Are you sure you want to cancel ticket ${entry.queueNumber}?`}
                              </AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                              <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
                              <AlertDialogAction
                                className="bg-red-600 hover:bg-red-700 text-white"
                                onClick={() => handleAction(entry.id, 'cancel')}
                              >
                                {t('cancelRes')}
                              </AlertDialogAction>
                            </AlertDialogFooter>
                          </AlertDialogContent>
                        </AlertDialog>
                      </div>
                    </div>
                  </motion.div>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </section>

      {/* ═══ SECTION 5: COUNTERS & TIMELINE ═══ */}
      <section className="xl:col-span-5 min-w-0">
        <SectionHeader icon={Layers} title={t('countersTimeline') || 'Counters & Timeline'} />
        <div className="grid grid-cols-1 lg:grid-cols-2 xl:grid-cols-1 gap-3">
          {/* Counter Management — Task 37-e: real counters + agencyId */}
          <CounterManagement
            waitingList={waitingList.filter(e => e.status === 'WAITING')}
            calledEntry={waitingList.filter(e => e.status === 'CALLED')}
            servedToday={served}
            avgWaitTime={avgWait}
            actionLoading={actionLoading}
            onCallNext={handleCallNext}
            agencyId={agencyId}
            subscriptionActive={!queueLocked}
            lang={lang}
            t={t as any}
          />

          {/* Queue Timeline */}
          <QueueTimeline
            hourlyWaitTime={stats?.hourlyWaitTime}
            avgWaitTime={avgWait}
            todayReservations={totalToday}
            servedToday={served}
            peakHour={stats?.peakHour}
            lang={lang}
            t={t as any}
          />
        </div>
      </section>
      </div>

      {/* ═══ MODALS ═══ */}
      {/* Walk-in Customer Dialog */}
      <Dialog open={walkInOpen} onOpenChange={setWalkInOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserPlus className="h-5 w-5 text-rose-600" />
              {t('addWalkInCustomer')}
            </DialogTitle>
            <DialogDescription>
              {lang === 'ar' ? 'إضافة زائر إلى الطابور بدون حساب' : lang === 'fr' ? 'Ajouter un client à la file sans compte' : 'Add a walk-in customer to the queue without an account'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-1.5">
              <Label className="text-xs font-medium text-muted-foreground">{t('walkInCustomerName')}</Label>
              <Input
                value={walkInName}
                onChange={(e) => setWalkInName(e.target.value)}
                placeholder={lang === 'ar' ? 'أدخل اسم الزائر' : lang === 'fr' ? 'Nom du client' : 'Enter customer name'}
                className="h-10 text-sm"
                autoFocus
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs font-medium text-muted-foreground">
                {lang === 'ar' ? 'الخدمة (اختياري)' : lang === 'fr' ? 'Service (optionnel)' : 'Service (optional)'}
              </Label>
              <select
                value={walkInServiceId}
                onChange={(e) => setWalkInServiceId(e.target.value)}
                className="h-10 w-full px-3 rounded-lg border border-border bg-background text-sm focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none transition-colors"
              >
                <option value="">{lang === 'ar' ? 'تلقائي' : lang === 'fr' ? 'Automatique' : 'Auto'}</option>
                {serviceStats.map((s) => (
                  <option key={s.id} value={s.id}>
                    {getServiceDisplayName(s)}
                  </option>
                ))}
              </select>
            </div>

            {/* 0.6.149 — custom reservation slot: schedule the walk-in for a
                later date & time instead of an immediate ticket. */}
            <div className="rounded-xl border border-border/70 bg-muted/30 p-3 space-y-3">
              <label className="flex items-start gap-3 cursor-pointer select-none">
                <Switch
                  checked={walkInScheduleEnabled}
                  onCheckedChange={(v) => setWalkInScheduleEnabled(v)}
                  className="data-[state=checked]:bg-emerald-600 mt-0.5"
                />
                <span className="flex-1 min-w-0">
                  <span className="flex items-center gap-1.5 text-sm font-medium">
                    <CalendarClock className="h-4 w-4 text-emerald-600" />
                    {t('walkInScheduleSwitch')}
                  </span>
                  <span className="block text-xs text-muted-foreground mt-0.5">
                    {t('walkInScheduleSwitchHint')}
                  </span>
                </span>
              </label>
              {walkInScheduleEnabled && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  transition={{ duration: 0.18 }}
                  className="grid grid-cols-2 gap-3 overflow-hidden"
                >
                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium text-muted-foreground">{t('walkInReservationDate')}</Label>
                    <Input
                      type="date"
                      value={walkInDate}
                      min={new Date().toISOString().slice(0, 10)}
                      onChange={(e) => setWalkInDate(e.target.value)}
                      className="h-10 text-sm"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label className="text-xs font-medium text-muted-foreground">{t('walkInReservationTime')}</Label>
                    <Input
                      type="time"
                      value={walkInTime}
                      onChange={(e) => setWalkInTime(e.target.value)}
                      className="h-10 text-sm"
                    />
                  </div>
                  <p className="col-span-2 text-[11px] leading-snug text-emerald-700 dark:text-emerald-400 flex items-start gap-1.5">
                    <CalendarClock className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                    {t('walkInSlotNote')}
                  </p>
                </motion.div>
              )}
            </div>
          </div>
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => setWalkInOpen(false)} disabled={walkInLoading} className="rounded-xl">
              {lang === 'ar' ? 'إلغاء' : lang === 'fr' ? 'Annuler' : 'Cancel'}
            </Button>
            <Button
              onClick={handleAddWalkIn}
              disabled={walkInLoading || !walkInName.trim() || queueLocked}
              className="bg-rose-600 hover:bg-rose-700 text-white font-semibold rounded-xl gap-1.5"
            >
              {walkInLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : queueLocked ? <Lock className="h-4 w-4" /> : <UserPlus className="h-4 w-4" />}
              {t('addWalkInCustomer')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* QR Code Modal (Dialog version only) */}
      <Dialog open={showQrModal} onOpenChange={setShowQrModal}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <QrCode className="h-5 w-5 text-emerald-600" />
              {t('agencyQrCode') || 'Agency QR Code'}
            </DialogTitle>
            <DialogDescription>
              {t('qrCodeDesc') || 'Share this QR code for customers to scan and join your queue'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-4">
            {qrCodeDataUrl ? (
              <div className="p-3 rounded-2xl bg-white dark:bg-gray-900 shadow-inner border border-gray-100 dark:border-gray-700">
                <img src={qrCodeDataUrl} alt="QR Code" className="h-48 w-48 rounded-xl" />
              </div>
            ) : (
              <div className="h-48 w-48 rounded-2xl bg-gray-100 dark:bg-gray-800 flex items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
              </div>
            )}
            {agencyCode && (
              <Badge variant="secondary" className="text-sm font-mono px-4 py-1.5">
                {agencyCode}
              </Badge>
            )}
            <p className="text-xs text-muted-foreground text-center">
              {t('qrCodeScanHint')}
            </p>
          </div>
        </DialogContent>
      </Dialog>

      {/* 0.6.157 — Poster Studio dialog (AI Poster Service) */}
      <PosterStudioDialog open={posterStudioOpen} onOpenChange={setPosterStudioOpen} />

      {/* Ticket Confirmation (was imported but never rendered) */}
      <TicketConfirmation
        ticketNumber={ticketConfirmation.ticketNumber}
        customerName={ticketConfirmation.customerName}
        serviceName={ticketConfirmation.serviceName}
        isVisible={ticketConfirmation.visible}
        onClose={() => setTicketConfirmation(prev => ({ ...prev, visible: false }))}
        lang={lang}
        t={t as any}
      />

      {/* Floating Batch Action Bar */}
      <AnimatePresence>
        {batchMode && selectedIds.size > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 50 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 50 }}
            transition={{ type: 'spring', stiffness: 300, damping: 25 }}
            className="fixed bottom-20 inset-x-4 z-50 lg:inset-x-auto lg:bottom-6 lg:start-auto lg:end-6 lg:w-80"
          >
            <div className="flex items-center gap-3 px-4 py-3 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 text-white shadow-2xl shadow-emerald-500/30">
              <div className="flex-1 min-w-0">
                <p className="text-sm font-bold truncate">
                  {t('completeSelected')} ({selectedIds.size})
                </p>
                <p className="text-[10px] text-emerald-200">
                  {t('selectTickets')}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  className="bg-white dark:bg-gray-900 text-emerald-700 hover:bg-emerald-50 font-bold rounded-xl h-9 px-4 text-xs gap-1.5"
                  onClick={handleBatchComplete}
                  disabled={batchLoading}
                >
                  {batchLoading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UserCheck className="h-3.5 w-3.5" />}
                  {t('markCompleted')}
                </Button>
                <Button
                  size="icon"
                  variant="ghost"
                  className="h-9 w-9 text-white/80 hover:text-white hover:bg-white/20 rounded-xl"
                  onClick={exitBatchMode}
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
