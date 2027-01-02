'use client';

import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { apiErrorText } from '@/lib/api-error-i18n';
import { useRealtime } from '@/hooks/use-realtime';
import { isRTL, type TranslationKeys } from '@/i18n';
import { getProxiedUrl } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  PhoneCall,
  UserPlus,
  QrCode,
  Pause,
  Play,
  Shrink,
  Radio,
  Users,
  Clock,
  CheckCircle2,
  UserX,
  Loader2,
  Printer,
  Phone,
  Ticket,
  User,
  XCircle,
  Eye,
  Timer,
  History,
  Lock,
  DoorOpen,
  Hourglass,
  Shield,
  Monitor,
  LogIn,
  Plus,
  Volume2,
  AlertTriangle,
  CalendarClock,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api-fetch';
import { unwrapListPayload } from '@/lib/list-payload';
import { isApiUnreachable, isBothUnreachable } from '@/lib/api-client';
// 0.6.110 — shared QR claim deep-link base (identical ladder the kiosk uses:
// /api/discover LAN IP → non-loopback origin → cloud; fixes the desktop
// window's 127.0.0.1:3080 dead-QR class on ALL walk-in surfaces).
import { buildClaimUrl } from '@/lib/claim-base';
import { logQueue } from '@/lib/remote-logger';
import { isQueueAccessible } from '@/hooks/use-subscription';
import { useAgencyAuthority } from '@/hooks/use-agency-authority';

// ─── Types ────────────────────────────────────────────────────────────────

interface QueueEntry {
  id: string;
  queueNumber: string;
  // The backend returns null for anonymous walk-ins (no registered user) —
  // never assume this is non-null; use getDisplayName() for rendering.
  customerName: string | null;
  customerPhone?: string | null;
  customerAvatar?: string | null;
  serviceName: string;
  serviceNameAr?: string;
  serviceNameFr?: string;
  joinedAt: string;
  calledAt?: string | null;
  status: string;
  position: number;
  isWalkIn?: boolean;
  walkInCustomerName?: string;
  importToken?: string | null;
  service?: { name?: string; nameAr?: string; nameFr?: string };
  counterId?: string | null;
  counterName?: string | null;
}

interface DashboardStats {
  currentlyWaiting: number;
  servedToday: number;
  avgWaitTime: number;
  isPaused: boolean;
  currentQueueNumber: string;
  // Task 31 bug 5: supplied by /api/agency/stats — drives the queue lock.
  subscriptionStatus?: string;
  // 0.6.165 — plan-driven queue gate fields (CURRENT plan allowance).
  dormantOperations?: boolean;
  queueAccessible?: boolean;
}

interface ServiceOption {
  id: string;
  name: string;
  nameAr?: string;
  nameFr?: string;
}

interface WalkInResult {
  id: string;
  queueNumber: string;
  displayNumber: string;
  customerName: string;
  serviceName: string;
  agencyName: string;
  joinedAt: string;
  importToken: string;
}

// ─── Helpers ──────────────────────────────────────────────────────────────

function getServiceName(entry: QueueEntry, lang: string) {
  if (lang === 'ar' && entry.serviceNameAr) return entry.serviceNameAr;
  if (lang === 'fr' && entry.serviceNameFr) return entry.serviceNameFr;
  return entry.serviceName;
}

// Server can return customerName: null (anonymous walk-in without a registered
// user — local API: `user?.fullName || reservation.walkInCustomerName || null`).
// Every display surface must fall back before touching the value.
function getDisplayName(entry: QueueEntry) {
  return entry.customerName || entry.walkInCustomerName || 'Walk-in';
}

function formatTime(dateStr: string, lang: string) {
  try {
    return new Date(dateStr).toLocaleTimeString(
      lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US',
      { hour: '2-digit', minute: '2-digit' }
    );
  } catch {
    return '';
  }
}

function formatDate(dateStr: string, lang: string) {
  try {
    return new Date(dateStr).toLocaleDateString(
      lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US',
      { year: 'numeric', month: 'short', day: 'numeric' }
    );
  } catch {
    return '';
  }
}

function getInitials(name: string | null | undefined) {
  if (!name || typeof name !== 'string') return '?';
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  return words.map(w => w[0]).join('').substring(0, 2).toUpperCase();
}

// ─── QR Generation Helper ─────────────────────────────────────────────────

async function generateQRDataURL(data: string, options: { width?: number; darkColor?: string; lightColor?: string } = {}) {
  try {
    const mod = await import('qrcode');
    const QRCode = mod.default || mod;
    if (!QRCode || typeof QRCode.toDataURL !== 'function') {
      console.error('[QR] qrcode module loaded but toDataURL is not a function:', typeof QRCode);
      return null;
    }
    const url = await QRCode.toDataURL(data, {
      width: options.width || 200,
      margin: 1,
      color: { dark: options.darkColor || '#111827', light: options.lightColor || '#ffffff' },
      errorCorrectionLevel: 'M',
    });
    return url;
  } catch (err) {
    console.error('[QR] Failed to generate QR code:', err);
    return null;
  }
}

// ─── Fullscreen API helper (cross-browser) ───────────────────────────────

function requestBrowserFullscreen() {
  try {
    const el = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void>;
      msRequestFullscreen?: () => Promise<void>;
    };
    if (el.requestFullscreen) return el.requestFullscreen();
    if (el.webkitRequestFullscreen) return el.webkitRequestFullscreen();
    if (el.msRequestFullscreen) return el.msRequestFullscreen();
  } catch (e) {
    console.error('[Fullscreen] requestBrowserFullscreen error:', e);
  }
}

function exitBrowserFullscreen() {
  try {
    const doc = document as Document & {
      webkitExitFullscreen?: () => Promise<void>;
      msExitFullscreen?: () => Promise<void>;
    };
    if (doc.exitFullscreen) {
      doc.exitFullscreen().catch(() => { /* ignore — document may not be active */ });
      return;
    }
    if (doc.webkitExitFullscreen) {
      doc.webkitExitFullscreen().catch(() => {});
      return;
    }
    if (doc.msExitFullscreen) {
      doc.msExitFullscreen().catch(() => {});
      return;
    }
  } catch {}
}

// ─── Customer Detail Card Sub-component ───────────────────────────────────

function CustomerDetails({ entry, lang, accent = 'emerald' }: {
  entry: QueueEntry;
  lang: string;
  accent?: 'emerald' | 'gray';
}) {
  const accentText = accent === 'emerald' ? 'text-emerald-200' : 'text-gray-300';
  const accentSub = accent === 'emerald' ? 'text-emerald-200/60' : 'text-gray-500';
  const accentBadge = accent === 'emerald'
    ? 'bg-emerald-400/20 text-emerald-100 border-emerald-400/30'
    : 'bg-gray-600/30 text-gray-300 border-gray-600/30';

  return (
    <div className="flex flex-col gap-1 text-start w-full min-w-0">
      <h2 className={`text-sm sm:text-base font-bold truncate ${accentText}`}>
        {getDisplayName(entry)}
      </h2>
      <div className="flex items-center gap-1.5">
        <Badge className={`${accentBadge} border text-[10px] px-1.5 py-0`}>
          {getServiceName(entry, lang)}
        </Badge>
        {entry.isWalkIn && (
          <Badge className="bg-amber-400/20 text-amber-100 border-amber-400/30 text-[9px] px-1 py-0">
            Walk-in
          </Badge>
        )}
      </div>
      <div className="flex items-center gap-1">
        <Clock className={`h-3 w-3 flex-shrink-0 ${accentSub}`} />
        <span className={`text-[11px] ${accentSub}`}>
          {formatTime(entry.joinedAt, lang)} · {formatDate(entry.joinedAt, lang)}
        </span>
      </div>
      {entry.customerPhone && (
        <div className="flex items-center gap-1">
          <Phone className={`h-3 w-3 flex-shrink-0 ${accentSub}`} />
          <span className={`text-[11px] ${accentSub}`} dir="ltr">{entry.customerPhone}</span>
        </div>
      )}
    </div>
  );
}

// ─── Avatar Component ──────────────────────────────────────────────────────

function CustomerAvatar({ entry, size = 'md' }: { entry: QueueEntry; size?: 'sm' | 'md' | 'lg' }) {
  const sizeClasses = { sm: 'h-8 w-8 text-xs', md: 'h-11 w-11 text-sm', lg: 'h-16 w-16 text-lg' };
  if (entry.customerAvatar) {
    return (
      <img
        src={getProxiedUrl(entry.customerAvatar)}
        alt={getDisplayName(entry)}
        className={`${sizeClasses[size]} rounded-full object-cover border-2 border-white/20 flex-shrink-0`}
      />
    );
  }
  return (
    <div className={`${sizeClasses[size]} rounded-full bg-white/10 border-2 border-white/20 flex items-center justify-center font-bold flex-shrink-0`}>
      {getInitials(getDisplayName(entry))}
    </div>
  );
}

// ─── QR Show Button (replaces inline QR badge) ──────────────────────────────

function QRShowButton({ onClick, label }: { onClick: () => void; label?: string }) {
  return (
    <Button
      onClick={onClick}
      variant="outline"
      size="sm"
      className="h-7 px-2 gap-1 rounded-lg border border-amber-400/40 bg-amber-500/10 text-amber-200 hover:bg-amber-500/20 hover:text-amber-100 text-[10px] flex-shrink-0"
    >
      <QrCode className="h-3 w-3" />
      <span>{label || 'QR'}</span>
    </Button>
  );
}

// ─── Component ────────────────────────────────────────────────────────────

export function AgencyFullscreen() {
  const user = useAppStore((s) => s.user);
  const setView = useAppStore((s) => s.setView);
  const { t, lang } = useLanguage();
  const dir = isRTL(lang) ? 'rtl' : 'ltr';
  const agencyId = user?.agencyId || '';
  const agencyName = user?.agencyName || user?.agencyNameAr || user?.agencyNameFr || 'BLASTI';

  const realtime = useRealtime();

  // State (0.8.10: removed disconnected unused queue/setQueue pair)
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [currentServing, setCurrentServing] = useState<QueueEntry | null>(null);
  const [nextInQueue, setNextInQueue] = useState<QueueEntry | null>(null);
  const [isPaused, setIsPaused] = useState(false);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [services, setServices] = useState<ServiceOption[]>([]);
  const [queueEntries, setQueueEntries] = useState<QueueEntry[]>([]);

  // Task 31 bug 5 + 0.6.165: PLAN-DRIVEN queue gate — ACTIVE|TRIAL, or the
  // CURRENT plan's dormantOperations allowance (surfaced by /stats).
  const queueLocked = !isQueueAccessible(stats?.subscriptionStatus, stats?.dormantOperations);
  const guardSubscription = () => {
    if (queueLocked) {
      toast.error(t('subscriptionRequired'));
      return true;
    }
    return false;
  };

  // Live service duration counter
  const [serviceDurationSeconds, setServiceDurationSeconds] = useState(0);
  const durationTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Counter / Reception selection — for per-reception serving.
  // Task 37-e: the STAFF MEMBER now OCCUPIES the counter they pick (real
  // server-side occupation, mirrored by Counter.staffId / occupiedAt) —
  // call-next requires the target counter to be occupied by the caller.
  // r21-8 — occupation graduated into the CONTROL model: selecting a free
  // counter CLAIMS it (POST /claim), a 60s heartbeat keeps the lease alive,
  // and a counter held by someone else answers 409 COUNTER_CONTROLLED with
  // the holder's name (request-control / forced-assign flow).
  interface CounterOption {
    id: string;
    number: number;
    name: string;
    nameAr?: string | null;
    nameFr?: string | null;
    branchName: string;
    staffId?: string | null;
    occupiedBy?: string | null;
    occupiedAt?: string | null;
    // r21-8 — control fields merged from the enriched GET /api/agency/counters
    controlledByUserId?: string | null;
    controlledByName?: string | null;
    controlHeartbeatAt?: string | null;
    counterServices?: Array<{ serviceId: string; name: string; nameAr?: string | null; nameFr?: string | null }>;
  }
  const [counters, setCounters] = useState<CounterOption[]>([]);
  const [selectedCounterId, setSelectedCounterId] = useState<string>('');
  const [occupationLoading, setOccupationLoading] = useState<string | null>(null);
  // 0.6.77 — mid-session CONTROL LOSS banner mode. When a claimed lease dies
  // (heartbeat expiry, forced takeover, another tab's release), the console
  // used to swap ENTIRELY to the full-screen claim-gate panel — which read as
  // a "ghost dialog appearing with no reason". Now the loss demotes to a
  // compact amber banner above the (still visible) serving surface; the full
  // gate stays only for the deliberate entry path. Cleared by ANY successful
  // claim/adopt and by a user-initiated release.
  const [controlLostMode, setControlLostMode] = useState(false);

  // ─── r21-8 — counter CONTROL claim flow state ──────────────────
  const myUserId = user?.id || '';
  // 409 COUNTER_CONTROLLED dialog: someone else holds the picked counter.
  const [controlDialog, setControlDialog] = useState<{
    counterId: string;
    counterName: string;
    holderName: string;
  } | null>(null);
  // Pending request-control — a 60s window driven by the server's expiresAt;
  // counter:request-approved auto-adopts control, reject/expired closes it.
  const [controlRequest, setControlRequest] = useState<{
    requestId: string;
    counterId: string;
    counterName: string;
    expiresAt: number;
  } | null>(null);
  const [requestControlLoading, setRequestControlLoading] = useState(false);
  const [countdownSeconds, setCountdownSeconds] = useState(0);
  // 0.8.00 UX (Phase 4): holder-side incoming takeover request notification.
  const [incomingControlRequest, setIncomingControlRequest] = useState<{
    requestId: string;
    counterId: string;
    counterName: string;
    requesterName: string;
    message?: string;
  } | null>(null);
  const [incomingDecisionLoading, setIncomingDecisionLoading] = useState(false);
  // Refs mirror the async state for the realtime event handlers so the socket
  // subscriptions never need to re-run when these flip.
  const selectedCounterIdRef = useRef('');
  const controlRequestRef = useRef(controlRequest);
  useEffect(() => { selectedCounterIdRef.current = selectedCounterId; }, [selectedCounterId]);
  useEffect(() => { controlRequestRef.current = controlRequest; }, [controlRequest]);

  // Agency authority — gives the fullscreen the caller's staffId (for "is
  // this counter mine?") and the owner bypass.
  const { authority } = useAgencyAuthority();
  const myStaffId = authority?.staffId ?? null;
  const isOwnerCaller = authority?.isOwner === true;
  // r21-8 — Owner / SUPER_ADMIN bypass: they additionally see the
  // forced-takeover action in the 409 dialog (POST /assign { userId: me }).
  const canForceTakeover = isOwnerCaller || user?.role === 'SUPER_ADMIN' || user?.role === 'AGENCY_OWNER';

  // Fetch counters for this agency (all branches)
  const fetchCounters = useCallback(async () => {
    if (!agencyId) return;
    try {
      // 0.6.126 — cacheTtl 0: the counter picker must reflect claims/leases instantly.
      const res = await apiFetch(`/api/agency/branches?agencyId=${encodeURIComponent(agencyId)}`, { cacheTtl: 0 });
      if (!res.ok) return;
      const data = await res.json();
      // Task 45 root cause: apiClient's parseResponse auto-unwrap collapses
      // the local dual envelope { success, branches, data } to the RAW ARRAY —
      // `data.success`/`data.branches` on an array was always undefined, which
      // silently emptied the fullscreen counter picker on desktop.
      const branchRows = unwrapListPayload<{ id: string; name: string }>(data, ['branches']);
      const allCounters: CounterOption[] = [];
      for (const branch of branchRows) {
        const cRes = await apiFetch(`/api/agency/branches/${branch.id}/counters`, { cacheTtl: 0 });
        if (!cRes.ok) continue;
        const cData = await cRes.json();
        const list: Array<Record<string, unknown>> = unwrapListPayload(cData, ['counters', 'data']);
        for (const c of list) {
          if (c.isActive === false) continue;
          const staff = c.staff as { user?: { fullName?: string; username?: string } } | null | undefined;
          allCounters.push({
            id: String(c.id),
            number: Number(c.number ?? 0),
            name: String(c.name ?? ''),
            nameAr: (c.nameAr as string | null) ?? null,
            nameFr: (c.nameFr as string | null) ?? null,
            branchName: branch.name,
            staffId: (c.staffId as string | null) ?? null,
            occupiedBy: staff?.user?.fullName ?? null,
            occupiedAt: (c.occupiedAt as string | null) ?? null,
            // 0.6.77 — copy the CONTROL id in the BASE mapping: `include`
            // responses carry the scalar even from older local builds, so the
            // claim-restore below no longer depends on the (async, sometimes
            // later-failing) control merge to know which counter is mine.
            controlledByUserId: (c.controlledByUserId as string | null | undefined) ?? null,
          });
        }
      }
      setCounters(allCounters);
      // Task 37-e: the previous localStorage-only restore is now backed by the
      // server's occupation state. A saved counter is only restored when it is
      // REALLY controlled by this caller (controlledByUserId === me) or
      // really occupied by this caller's staff row / the caller is an owner
      // (owners don't hold counters via staffId — keep the old convenience).
      const saved = localStorage.getItem(`blasti_counter_${agencyId}`);
      const savedCounter = saved ? allCounters.find(c => c.id === saved) : undefined;
      if (saved && savedCounter && (savedCounter.controlledByUserId === myUserId || isOwnerCaller || (!!myStaffId && savedCounter.staffId === myStaffId))) {
        setSelectedCounterId(saved);
      } else if (myStaffId || myUserId) {
        // Already controlling/occupying one of the agency's counters? Re-attach.
        const mine = allCounters.find(c =>
          (c.controlledByUserId && c.controlledByUserId === myUserId) ||
          (!!c.staffId && c.staffId === myStaffId));
        if (mine) setSelectedCounterId(mine.id);
        else setSelectedCounterId('');
      } else if (allCounters.length === 1) {
        setSelectedCounterId(allCounters[0].id);
      }

      // ─── r21-8 — merge the CONTROL view ────────────────────────────────
      // GET /api/agency/counters is enriched (cloud r21-7 + local r21-8) with
      // counterServices{serviceId,service{name,nameAr}} + controlledByUserId
      // + controlHeartbeatAt + controlledBy names. The per-branch loop above
      // stays the BASE (it carries the staff/currentReservation relations);
      // this merge only layers the control fields on top — a failed or
      // legacy (un-enriched) response is a silent no-op.
      try {
        const ctlRes = await apiFetch(`/api/agency/counters?agencyId=${encodeURIComponent(agencyId)}`);
        if (ctlRes.ok) {
          const ctlData = await ctlRes.json();
          const rows = unwrapListPayload<Record<string, unknown>>(ctlData, ['counters', 'data']);
          let merged = false;
          for (const row of rows) {
            const target = allCounters.find((c) => c.id === String(row.id));
            if (!target) continue;
            merged = true;
            const controlledByObj = row.controlledBy as
              | { user?: { fullName?: string; username?: string }; fullName?: string; name?: string }
              | null | undefined;
            target.controlledByUserId = (row.controlledByUserId as string | null | undefined) ?? null;
            target.controlledByName =
              (row.controlledByName as string | null | undefined)
              ?? controlledByObj?.user?.fullName
              ?? controlledByObj?.fullName
              ?? controlledByObj?.name
              ?? null;
            target.controlHeartbeatAt = (row.controlHeartbeatAt as string | null | undefined) ?? null;
            if (Array.isArray(row.counterServices)) {
              target.counterServices = (row.counterServices as Array<Record<string, unknown>>)
                .map((cs) => {
                  const s = cs.service as { name?: string; nameAr?: string; nameFr?: string } | null | undefined;
                  return {
                    serviceId: String(cs.serviceId ?? ''),
                    name: String(s?.name ?? ''),
                    nameAr: s?.nameAr ?? null,
                    nameFr: s?.nameFr ?? null,
                  };
                })
                .filter((s) => s.serviceId);
            }
          }
          if (merged) setCounters([...allCounters]);
        }
      } catch { /* control enrichment is best-effort */ }
    } catch { /* ignore */ }
  }, [agencyId, myStaffId, isOwnerCaller, myUserId]);

  // Calculate live duration from currentServing's calledAt
  useEffect(() => {
    if (currentServing?.calledAt) {
      const calledTime = new Date(currentServing.calledAt).getTime();
      const updateDuration = () => {
        setServiceDurationSeconds(Math.floor((Date.now() - calledTime) / 1000));
      };
      updateDuration();
      durationTimerRef.current = setInterval(updateDuration, 1000);
      return () => {
        if (durationTimerRef.current) clearInterval(durationTimerRef.current);
      };
    } else {
      setServiceDurationSeconds(0);
      if (durationTimerRef.current) clearInterval(durationTimerRef.current);
    }
  }, [currentServing?.calledAt]);

  // Format seconds into Xm Ys
  const liveDurationDisplay = useMemo(() => {
    const mins = Math.floor(serviceDurationSeconds / 60);
    const secs = serviceDurationSeconds % 60;
    return `${mins}m ${secs.toString().padStart(2, '0')}s`;
  }, [serviceDurationSeconds]);

  // ─── r21-8 helpers ───────────────────────────────────────────────────

  /** Localized counter display name (name per language, falling back to #number). */
  const counterLabel = (c: { name: string; nameAr?: string | null; nameFr?: string | null; number?: number } | undefined) =>
    c ? ((lang === 'ar' ? (c.nameAr || c.name) : lang === 'fr' ? (c.nameFr || c.name) : c.name) || `#${c.number ?? 0}`) : '';

  /** Clear the LOCAL control state (no server call) — used on loss/adopt paths. */
  const releaseLocalControl = useCallback(() => {
    selectedCounterIdRef.current = '';
    setSelectedCounterId('');
    if (agencyId) {
      try { localStorage.removeItem(`blasti_counter_${agencyId}`); } catch { /* ignore */ }
    }
    setControlRequest(null);
    setControlDialog(null);
  }, [agencyId]);

  // Control heartbeat — while a counter is selected, renew the server-side
  // control lease every 60s. A 403 COUNTER_CONTROL_LOST means the lease died
  // (expired heartbeat, forced takeover, released elsewhere): drop the local
  // control state and return the console to the claim screen. The interval is
  // cleared on unmount / release / loss via the effect teardown.
  // r24: an OPEN app IS active — the beat fires immediately on claim/restore
  // and on every return to the foreground (browsers throttle hidden-tab
  // timers), so an idle-but-running account can never drift past the lease TTL.
  // r25: server-side TTL auto-free is gone; heartbeats are liveness tracking
  // only — this renewal exists so a genuinely crashed holder can eventually be
  // auto-claimed, never to free an open app.
  useEffect(() => {
    if (!selectedCounterId) return;
    let stopped = false;
    const beat = async () => {
      try {
        const res = await apiFetch(`/api/agency/counters/${encodeURIComponent(selectedCounterId)}/heartbeat`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
        });
        if (res.status === 403 && !stopped) {
          // Queue event log — control lease LOST (the routine 60s renewal is
          // deliberately NOT logged; only this rejection path is).
          try { logQueue('counter_released', 'counter control lost (heartbeat rejected)', { agencyId, counterId: selectedCounterId }, 'warn'); } catch { /* never block */ }
          releaseLocalControl();
          // 0.6.77 — loss demotes to a banner, not a full-screen gate takeover.
          setControlLostMode(true);
          toast.error(t('counterControlLost'));
          fetchCounters();
        }
      } catch { /* transient — the next beat retries */ }
    };
    void beat(); // instant renewal on claim / tab restore — no 60s dead zone
    const id = setInterval(beat, 60_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !stopped) void beat();
    };
    document.addEventListener('visibilitychange', onVisible);
    // 0.6.104 — also beat on window focus: some desktop platforms (and certain
    // WebViews) do not fire visibilitychange reliably when the window regains
    // focus, so focus is a second liveness trigger.
    const onFocus = () => {
      if (!stopped) void beat();
    };
    window.addEventListener('focus', onFocus);
    return () => {
      stopped = true;
      clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [selectedCounterId, releaseLocalControl, fetchCounters, t]);

  // request-control countdown card — driven by the server's expiresAt. When
  // the window lapses, clear the card (the server's sweeper emits
  // counter:request-expired independently; both paths are idempotent).
  useEffect(() => {
    if (!controlRequest) { setCountdownSeconds(0); return; }
    const tick = () => {
      const left = Math.max(0, Math.ceil((controlRequest.expiresAt - Date.now()) / 1000));
      setCountdownSeconds(left);
      if (left <= 0) {
        setControlRequest(null);
        toast.info(t('counterControlExpired'));
      }
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [controlRequest, t]);

  // Fullscreen permission state
  const fullscreenReady = true;

  // Walk-in dialog
  const [walkInOpen, setWalkInOpen] = useState(false);
  const [walkInName, setWalkInName] = useState('');
  const [walkInPhone, setWalkInPhone] = useState('');
  const [walkInServiceId, setWalkInServiceId] = useState('');
  const [walkInLoading, setWalkInLoading] = useState(false);
  const [walkInResult, setWalkInResult] = useState<WalkInResult | null>(null);
  // 0.6.149 — custom reservation slot (optional future date & time): off =
  // immediate ticket (historic behavior); on = scheduled walk-in that the
  // existing FUTURE_DATE / FIXED_TIME_LATER callable machinery holds back
  // until the slot arrives.
  const [walkInScheduleEnabled, setWalkInScheduleEnabled] = useState(false);
  const [walkInDate, setWalkInDate] = useState('');
  const [walkInTime, setWalkInTime] = useState('');

  // QR dialog (agency code)
  const [qrOpen, setQrOpen] = useState(false);
  const [qrCodeDataUrl, setQrCodeDataUrl] = useState('');
  const [agencyCode, setAgencyCode] = useState('');

  // Walk-in QR detail dialog (big QR + print)
  const [walkInQrOpen, setWalkInQrOpen] = useState(false);
  const [walkInQrUrl, setWalkInQrUrl] = useState<string | null>(null);
  const [walkInQrEntry, setWalkInQrEntry] = useState<QueueEntry | WalkInResult | null>(null);

  // Ticket print dialog
  const [ticketOpen, setTicketOpen] = useState(false);
  const [ticketQrUrl, setTicketQrUrl] = useState('');
  const [ticketData, setTicketData] = useState<WalkInResult | null>(null);
  const ticketPrintRef = useRef<HTMLDivElement>(null);

  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  // Queue event log guards — fullscreen enter/exit must log ONCE per actual
  // transition (the manual exit button AND the fullscreenchange listener can
  // both fire for the same exit).
  const fsEnterLoggedRef = useRef(false);
  const fsExitLoggedRef = useRef(false);
  /** Queue event log — full-screen exit, emitted at most once per transition. */
  const logFullscreenExit = useCallback(() => {
    if (fsExitLoggedRef.current) return;
    fsExitLoggedRef.current = true;
    try { logQueue('fullscreen_exit', 'queue display exited full-screen', agencyId ? { agencyId } : undefined); } catch { /* never block */ }
  }, [agencyId]);

  // ─── Fetch Data ────────────────────────────────────────────────────────

  const fetchQueue = useCallback(async () => {
    if (!agencyId) return;
    try {
      // 0.6.126 — cacheTtl 0: the queue display must NEVER read the 30s GET
      // cache. Realtime handlers + the 5s poll both land here; a cached hit
      // meant the fullscreen only moved on the ~30s TTL cadence (field fault:
      // "queue list in full screen mode not updating in Realtime").
      const res = await apiFetch(`/api/agency/queue?agencyId=${encodeURIComponent(agencyId)}&status=WAITING,CALLED`, { cacheTtl: 0 });
      if (res.ok) {
        const data = await res.json();
        const rawEntries: QueueEntry[] = data.entries ?? data.reservations ?? [];
        // Normalize at the data boundary: customerName is null for anonymous
        // walk-ins, which crashed getInitials ('Cannot read split of null').
        const entries: QueueEntry[] = rawEntries.map((e) => ({
          ...e,
          customerName: e.customerName || e.walkInCustomerName || 'Walk-in',
        }));
        setQueueEntries(entries);
        const called = entries.find((e) => e.status === 'CALLED') || null;
        const waiting = entries.filter((e) => e.status === 'WAITING');
        setCurrentServing(called);
        setNextInQueue(waiting.length > 0 ? waiting[0] : null);
      }
    } catch (err) {
      console.error('[Fullscreen] fetchQueue error:', err);
    }
  }, [agencyId]);

  const fetchStats = useCallback(async () => {
    if (!agencyId) return;
    try {
      // 0.6.126 — cacheTtl 0 (see fetchQueue): live serving stats bypass the cache.
      const res = await apiFetch(`/api/agency/stats?agencyId=${encodeURIComponent(agencyId)}`, { cacheTtl: 0 });
      if (res.ok) {
        const data = await res.json();
        setStats(data);
        setIsPaused(data.isPaused ?? false);
      }
    } catch (err) {
      console.error('[Fullscreen] fetchStats error:', err);
    }
  }, [agencyId]);

  const fetchServices = useCallback(async () => {
    if (!agencyId) return;
    try {
      const res = await apiFetch(`/api/agency/services?agencyId=${encodeURIComponent(agencyId)}`, { cacheTtl: 0 });
      if (res.ok) {
        const data = await res.json();
        setServices(data.services ?? []);
      }
    } catch (err) {
      console.error('[Fullscreen] fetchServices error:', err);
    }
  }, [agencyId]);

  const fetchAll = useCallback(async () => {
    await Promise.all([fetchQueue(), fetchStats()]);
  }, [fetchQueue, fetchStats]);

  const fetchAllWithLoading = useCallback(async () => {
    setLoading(true);
    await Promise.all([fetchQueue(), fetchStats(), fetchServices(), fetchCounters()]);
    setLoading(false);
  }, [fetchQueue, fetchStats, fetchServices, fetchCounters]);

  // ─── Show QR Dialog for walk-in entry ──────────────────────────────────

  // 0.6.108 — PHONE-REACHABLE claim base. The old code hardcoded
  // NEXT_PUBLIC_APP_URL / blastidz.online for every ticket QR, so OFFLINE
  // customers on the branch WiFi could never open the claim link (no
  // internet → no blastidz.online). Resolution order (cached in a ref):
  //   1. The local API's own /api/discover beacon (same-origin call — in the
  //      desktop window the UI is served by the embedded local API) reports
  //      its LAN IP → http://<lanIp>:<port> is reachable by any phone on the
  //      same WiFi, offline included.
  //   2. A non-loopback current origin (the UI is already served on the LAN
  //      or on the cloud domain) → use it as-is.
  //   3. Loopback origin (desktop window without LAN beacon) or beacon
  //      failure (cloud-hosted fullscreen → /api/discover 404s) → fall back
  //      to the cloud URL for the online case.
  // 0.6.110 — claim-base resolution moved to the shared lib/claim-base.ts
  // (same ladder: /api/discover LAN IP → non-loopback origin → cloud URL).
  const openWalkInQrDialog = async (entry: QueueEntry | WalkInResult) => {
    if (!entry.importToken) {
      toast.error(t('walkInNoQrToken' as TranslationKeys));
      return;
    }
    setWalkInQrEntry(entry);
    setWalkInQrOpen(true);
    setWalkInQrUrl(null); // loading state

    const url = await buildClaimUrl(entry.importToken);
    const qr = await generateQRDataURL(url, { width: 300 });
    setWalkInQrUrl(qr);
  };

  // ─── Reprint ticket from a waiting list entry ───────────────────────────

  const handleReprintFromQueue = async (entry: QueueEntry) => {
    const result: WalkInResult = {
      id: entry.id,
      queueNumber: entry.queueNumber,
      displayNumber: entry.queueNumber,
      customerName: getDisplayName(entry),
      serviceName: getServiceName(entry, lang),
      agencyName,
      joinedAt: entry.joinedAt,
      importToken: entry.importToken || '',
    };

    setTicketData(result);

    if (entry.importToken) {
      const url = await buildClaimUrl(entry.importToken);
      const qr = await generateQRDataURL(url, { width: 200 });
      setTicketQrUrl(qr || '');
    } else {
      setTicketQrUrl('');
    }

    setTicketOpen(true);
  };

  // ─── Effects ───────────────────────────────────────────────────────────

  // Queue event log — full-screen display entered (once per mount; the ref
  // guard keeps a later agencyId hydration from double-logging).
  useEffect(() => {
    if (fsEnterLoggedRef.current || !agencyId) return;
    fsEnterLoggedRef.current = true;
    try { logQueue('fullscreen_enter', 'queue display entered full-screen', { agencyId }); } catch { /* never block */ }
  }, [agencyId]);

  // FIX #17: Offline-aware polling with backoff (was fixed 5s interval)
  useEffect(() => {
    fetchAllWithLoading();
    let failures = 0;
    const NORMAL = 5_000;
    let stopped = false;

    const getInterval = () => {
      if (failures >= 5) return 300_000;
      if (failures >= 3) return 120_000;
      if (failures >= 1) return 30_000; // Fullscreen needs faster recovery
      return NORMAL;
    };

    const tick = async () => {
      if (stopped) return;
      if (isBothUnreachable()) {
        pollingRef.current = setTimeout(tick, getInterval()) as any;
        return;
      }
      await fetchAll();
      if (isApiUnreachable()) {
        failures = Math.min(failures + 1, 10);
      } else {
        failures = 0;
      }
      pollingRef.current = setTimeout(tick, getInterval()) as any;
    };

    pollingRef.current = setTimeout(tick, NORMAL) as any;
    return () => { stopped = true; if (pollingRef.current) clearTimeout(pollingRef.current as any); };
  }, [fetchAll, fetchAllWithLoading]);

  // Handle browser exiting fullscreen (user presses Escape)
  useEffect(() => {
    const handleFullscreenChange = () => {
      if (!document.fullscreenElement && !walkInOpen && !qrOpen && !ticketOpen && !walkInQrOpen) {
        // Queue event log — full-screen exited (guarded: the manual exit
        // button may have already logged this same transition).
        logFullscreenExit();
        setView('agency-dashboard');
      }
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', handleFullscreenChange);
  }, [setView, walkInOpen, qrOpen, ticketOpen, walkInQrOpen, logFullscreenExit]);

  // Realtime subscription
  useEffect(() => {
    if (!agencyId) return;
    realtime.joinAgency(agencyId);
    const unsubs = [
      realtime.onQueueCalled(() => fetchAll()),
      realtime.onQueueCompleted(() => fetchAll()),
      realtime.onQueueNoShow(() => fetchAll()),
      realtime.onQueueCancelled(() => fetchAll()),
      realtime.onQueueJoined(() => fetchAll()),
      realtime.onQueueWalkIn(() => fetchAll()),
      realtime.onQueuePaused(() => fetchStats()),
      realtime.onQueueResumed(() => fetchStats()),
      realtime.onQueueUpdated(() => fetchAll()),
      realtime.onReservationCreated(() => fetchAll()),
      realtime.onReservationUpdated(() => fetchAll()),
      // ─── r21-8 — counter-control events ──────────────────────────────
      realtime.onCounterClaimed(() => fetchCounters()),
      realtime.onCounterReleased(() => fetchCounters()),
      // 0.8.00 UX (Phase 4): holder-side incoming request-control notification
      realtime.onCounterRequestCreated((event) => {
        const d = ((event as { data?: Record<string, unknown> })?.data
          ?? (event as unknown as Record<string, unknown>)) as Record<string, unknown>;
        if (!d.requestId || !d.counterId) return;
        const isMyCounter = d.counterId === selectedCounterIdRef.current;
        if (!isMyCounter) return;
        const actor = (d.actor as { fullName?: string; username?: string } | undefined);
        const requesterName = actor?.fullName || actor?.username || (lang === 'ar' ? 'موظف آخر' : lang === 'fr' ? 'Un collègue' : 'Another staff member');
        setIncomingControlRequest({
          requestId: String(d.requestId),
          counterId: String(d.counterId),
          counterName: String(d.counterName || ''),
          requesterName,
          message: typeof d.message === 'string' ? d.message : undefined,
        });
      }),
      realtime.onCounterRequestApproved((event) => {
        const d = ((event as { data?: Record<string, unknown> })?.data
          ?? (event as unknown as Record<string, unknown>)) as Record<string, unknown>;
        const req = controlRequestRef.current;
        if (d.userId === myUserId || (req && d.requestId === req.requestId)) {
          const cid = String(d.counterId || req?.counterId || '');
          if (cid) {
            selectedCounterIdRef.current = cid;
            setSelectedCounterId(cid);
            localStorage.setItem(`blasti_counter_${agencyId}`, cid);
            setControlRequest(null);
            setControlDialog(null);
            // 0.6.77 — control is back: leave banner mode.
            setControlLostMode(false);
            toast.success(t('counterControlGranted'));
          }
        }
        fetchCounters();
      }),
      realtime.onCounterRequestRejected((event) => {
        const d = ((event as { data?: Record<string, unknown> })?.data
          ?? (event as unknown as Record<string, unknown>)) as Record<string, unknown>;
        const req = controlRequestRef.current;
        if (d.userId === myUserId || (req && d.requestId === req.requestId)) {
          setControlRequest(null);
          toast.error(t('counterControlRejected'));
        }
      }),
      realtime.onCounterRequestExpired((event) => {
        const d = ((event as { data?: Record<string, unknown> })?.data
          ?? (event as unknown as Record<string, unknown>)) as Record<string, unknown>;
        const req = controlRequestRef.current;
        if (d.userId === myUserId || (req && d.requestId === req.requestId)) {
          setControlRequest(null);
          if (d.reason === 'HOLDER_ACTIVE') toast.info(t('counterControlHolderActive'));
          else toast.info(t('counterControlExpired'));
        }
        // 0.8.10 fix: also clear holder-side incoming request card when expired
        if (d.requestId) {
          setIncomingControlRequest((prev) => (prev && prev.requestId === String(d.requestId) ? null : prev));
        }
      }),
      realtime.onCounterLost((event) => {
        const d = ((event as { data?: Record<string, unknown> })?.data
          ?? (event as unknown as Record<string, unknown>)) as Record<string, unknown>;
        // My controlled counter lost its lease (heartbeat expiry / takeover):
        // 0.6.77 — drop the local control state but keep the serving surface;
        // a compact banner replaces the old full-screen gate takeover (the
        // "ghost dialog with no reason" report).
        if (d.counterId && d.counterId === selectedCounterIdRef.current) {
          releaseLocalControl();
          setControlLostMode(true);
          toast.error(t('counterControlLost'));
        }
        fetchCounters();
      }),
    ];
    return () => {
      unsubs.forEach((unsub) => unsub?.());
      realtime.leaveAgency(agencyId);
    };
  }, [agencyId, realtime, fetchAll, fetchStats, fetchCounters, myUserId, releaseLocalControl, t, lang]);

  // 0.8.10 UX: Desktop fullscreen/simplified reception keyboard shortcuts
  // Space = Call Next, Enter = Complete current, P = Pause/Resume, W = Walk-in
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      if (document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      if (actionLoading) return;
      if (e.code === 'Space') {
        if (!isPaused && !queueLocked && waitingList.length > 0) {
          e.preventDefault();
          void handleCallNext();
        }
      } else if (e.key === 'Enter' && currentServing) {
        e.preventDefault();
        void handleComplete(currentServing.id);
      } else if (e.key === 'p' || e.key === 'P') {
        e.preventDefault();
        void handleTogglePause();
      } else if ((e.key === 'w' || e.key === 'W') && !queueLocked) {
        e.preventDefault();
        setWalkInOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  // Fetch agency code for QR
  useEffect(() => {
    if (!agencyId) return;
    const fetchCode = async () => {
      try {
        const res = await apiFetch(`/api/agency/profile?agencyId=${encodeURIComponent(agencyId)}`);
        if (res.ok) { const data = await res.json(); setAgencyCode(data.code || ''); }
      } catch {}
    };
    fetchCode();
  }, [agencyId]);

  // Generate agency QR code
  useEffect(() => {
    if (!agencyCode) return;
    const genAgencyQR = async () => {
      const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://blastidz.online';
      const url = await generateQRDataURL(`${baseUrl}/?code=${agencyCode}`, {
        width: 256,
        darkColor: '#10b981',
        lightColor: '#111827',
      });
      if (url) setQrCodeDataUrl(url);
    };
    genAgencyQR();
  }, [agencyCode]);

  // ─── Actions ─────────────────────────────────────────────────────────

  const handleCallNext = async () => {
    if (!agencyId) return;
    if (guardSubscription()) return;
    setActionLoading('call');
    try {
      const body: Record<string, string> = { agencyId };
      // Task 37-c contract: staff MUST call from a counter they personally
      // occupy — the counterId is sent whenever one is selected, and a staff
      // caller with no occupied counter gets the friendly occupyFirst toast.
      if (selectedCounterId) body.counterId = selectedCounterId;
      const res = await apiFetch('/api/agency/queue/call-next', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        if (selectedCounterId) localStorage.setItem(`blasti_counter_${agencyId}`, selectedCounterId);
        // Queue event log — ticket claimed (success; ticket identity comes
        // from the response's reservation mirror).
        try {
          const data = await res.json().catch(() => null);
          const claimed = data?.reservation;
          logQueue('ticket_claimed', `Ticket ${claimed?.displayNumber || claimed?.queueNumber || 'next'} called`, {
            agencyId,
            counterId: selectedCounterId || claimed?.counterId || undefined,
            ticketId: claimed?.id,
            ticketNumber: claimed?.displayNumber || claimed?.queueNumber,
            serviceId: claimed?.serviceId || undefined,
            status: 'CALLED',
          });
        } catch { /* never block */ }
        toast.success(t('statusCalled')); fetchAll();
      }
      else {
        const data = await res.json();
        let errorMsg: string = apiErrorText(data.details || data.error, lang, [t('noQueue'), t('noQueue'), t('noQueue')]);
        // r21-8 — the control model's gates (403 codes) + the legacy one.
        if (data.error === 'OCCUPY_COUNTER_FIRST') errorMsg = t('occupyFirst');
        else if (data.error === 'COUNTER_CONTROL_REQUIRED') errorMsg = t('counterControlRequired');
        else if (data.error === 'COUNTER_CONTROL_LOST') errorMsg = t('counterControlLost');
        else if (typeof data.error === 'string' && data.error.startsWith('PERMISSION_DENIED')) errorMsg = t('counterPermissionDenied');
        // Queue event log — call-next failed (endpoint error included).
        try { logQueue('ticket_claimed', `Call-next failed: ${errorMsg}`, { agencyId, counterId: selectedCounterId || undefined }, 'error'); } catch { /* never block */ }
        toast.error(errorMsg);
      }
    } catch {
      // Queue event log — call-next network failure.
      try { logQueue('ticket_claimed', 'Call-next failed — network error', { agencyId, counterId: selectedCounterId || undefined }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    }
    finally { setActionLoading(null); }
  };

  // ─── r21-8: counter CONTROL (claim / heartbeat / release) ───────────────
  // Picking a counter in the selector CLAIMS it (POST /claim). A counter held
  // by someone else answers 409 COUNTER_CONTROLLED with the holder's name →
  // the caller gets the request-control / forced-takeover dialog instead of a
  // bare toast. Release frees the counter again.

  const handleCounterSelect = async (counterId: string) => {
    if (!agencyId || counterId === selectedCounterId) return;
    setOccupationLoading(counterId);
    try {
      const res = await apiFetch(`/api/agency/counters/${encodeURIComponent(counterId)}/claim`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
      });
      if (res.ok) {
        // Queue event log — counter claimed (success).
        try { logQueue('counter_claimed', 'Counter claimed', { agencyId, counterId, counterName: counterLabel(counters.find((c) => c.id === counterId)) || undefined }); } catch { /* never block */ }
        setSelectedCounterId(counterId);
        selectedCounterIdRef.current = counterId;
        localStorage.setItem(`blasti_counter_${agencyId}`, counterId);
        // 0.6.77 — a successful claim always ends banner mode.
        setControlLostMode(false);
        toast.success(t('counterClaimed'));
        fetchCounters();
      } else {
        const data = await res.json().catch(() => ({}));
        // Queue event log — counter claim failed (endpoint error included).
        try { logQueue('counter_claimed', `Counter claim failed: ${data.error || 'rejected'}`, { agencyId, counterId }, 'error'); } catch { /* never block */ }
        if (data.error === 'COUNTER_CONTROLLED' || data.error === 'COUNTER_OCCUPIED') {
          const opt = counters.find((c) => c.id === counterId);
          setControlDialog({
            counterId,
            counterName: counterLabel(opt),
            holderName: String(
              data.holderName
              || data.details?.holderName
              || opt?.controlledByName
              || opt?.occupiedBy
              || ''
            ),
          });
          fetchCounters(); // refresh the holder states behind the dialog
        } else if (typeof data.error === 'string' && data.error.startsWith('PERMISSION_DENIED')) {
          toast.error(t('counterPermissionDenied'));
        } else {
          toast.error(apiErrorText(data.details || data.error, lang, [t('error'), t('error'), t('error')]));
        }
      }
    } catch {
      // Queue event log — counter claim network failure.
      try { logQueue('counter_claimed', 'Counter claim failed — network error', { agencyId, counterId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    } finally {
      setOccupationLoading(null);
    }
  };

  /** Ask the current holder for control — 60s countdown window. */
  const handleRequestControl = async () => {
    if (!controlDialog) return;
    const { counterId, counterName } = controlDialog;
    setRequestControlLoading(true);
    try {
      const res = await apiFetch(`/api/agency/counters/${encodeURIComponent(counterId)}/request-control`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
      });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        // Queue event log — control request sent (or direct grant when the
        // counter was already free).
        try { logQueue('counter_control_requested', data.claimed ? 'Counter control granted (counter was free)' : 'Counter control request sent', { agencyId, counterId, counterName, ...(data.requestId ? { requestId: String(data.requestId) } : {}), granted: !!data.claimed }); } catch { /* never block */ }
        if (data.claimed) {
          // The counter freed while we were asking — control granted directly.
          setControlDialog(null);
          setSelectedCounterId(counterId);
          selectedCounterIdRef.current = counterId;
          localStorage.setItem(`blasti_counter_${agencyId}`, counterId);
          setControlLostMode(false);
          toast.success(t('counterClaimed'));
          fetchCounters();
        } else if (data.requestId) {
          setControlRequest({
            requestId: String(data.requestId),
            counterId,
            counterName,
            expiresAt: data.expiresAt ? new Date(data.expiresAt).getTime() : Date.now() + 60_000,
          });
          setControlDialog(null);
          toast.success(t('requestControlSent'));
        } else {
          toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
        }
      } else {
        const data = await res.json().catch(() => ({}));
        // Queue event log — control request failed (endpoint error included).
        try { logQueue('counter_control_requested', `Control request failed: ${data.error || 'rejected'}`, { agencyId, counterId, counterName }, 'error'); } catch { /* never block */ }
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      // Queue event log — control request network failure.
      try { logQueue('counter_control_requested', 'Control request failed — network error', { agencyId, counterId, counterName }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    } finally {
      setRequestControlLoading(false);
    }
  };

  /** Owner/SUPER_ADMIN forced takeover — control moves to me immediately. */
  const handleForceTakeover = async () => {
    if (!controlDialog || !myUserId) return;
    const { counterId } = controlDialog;
    setRequestControlLoading(true);
    try {
      const res = await apiFetch(`/api/agency/counters/${encodeURIComponent(counterId)}/assign`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: myUserId }),
      });
      if (res.ok) {
        // Queue event log — control force-assigned (owner/super-admin path).
        try { logQueue('counter_assigned', 'Counter control force-assigned', { agencyId, counterId, counterName: controlDialog.counterName, assignedTo: myUserId || undefined }); } catch { /* never block */ }
        setControlDialog(null);
        setSelectedCounterId(counterId);
        selectedCounterIdRef.current = counterId;
        localStorage.setItem(`blasti_counter_${agencyId}`, counterId);
        setControlLostMode(false);
        toast.success(t('counterClaimed'));
        fetchCounters();
      } else {
        const data = await res.json().catch(() => ({}));
        // Queue event log — force takeover failed (endpoint error included).
        try { logQueue('counter_assigned', `Force takeover failed: ${data.error || 'rejected'}`, { agencyId, counterId, counterName: controlDialog.counterName }, 'error'); } catch { /* never block */ }
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      // Queue event log — force takeover network failure.
      try { logQueue('counter_assigned', 'Force takeover failed — network error', { agencyId, counterId, counterName: controlDialog.counterName }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    } finally {
      setRequestControlLoading(false);
    }
  };

  const handleReleaseCounter = async () => {
    if (!agencyId || !selectedCounterId) return;
    setOccupationLoading(selectedCounterId);
    try {
      const res = await apiFetch(`/api/agency/counters/${encodeURIComponent(selectedCounterId)}/release`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
      });
      if (res.ok) {
        // Queue event log — counter released (deliberate).
        try { logQueue('counter_released', 'Counter released', { agencyId, counterId: selectedCounterId }); } catch { /* never block */ }
        releaseLocalControl();
        // 0.6.77 — deliberate release: the user asked for it, so the normal
        // claim gate (not the loss banner) comes back.
        setControlLostMode(false);
        toast.success(t('counterReleased'));
        fetchCounters();
      } else {
        const data = await res.json().catch(() => ({}));
        // Queue event log — release failed (endpoint error included).
        try { logQueue('counter_released', `Counter release failed: ${data.error || 'rejected'}`, { agencyId, counterId: selectedCounterId }, 'error'); } catch { /* never block */ }
        if (res.status === 403 && data.error === 'COUNTER_CONTROL_LOST') {
          // The lease already died server-side — mirror it locally.
          releaseLocalControl();
          toast.error(t('counterControlLost'));
          fetchCounters();
        } else if (data.error === 'COUNTER_CONTROLLED' || data.error === 'COUNTER_OCCUPIED') {
          toast.error(t('counterOccupied'));
          fetchCounters();
        } else if (typeof data.error === 'string' && (data.error.startsWith('PERMISSION_DENIED') || data.error === 'NOT_COUNTER_OCCUPIER')) {
          toast.error(t('counterPermissionDenied'));
        } else {
          toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
        }
      }
    } catch {
      // Queue event log — release network failure.
      try { logQueue('counter_released', 'Counter release failed — network error', { agencyId, counterId: selectedCounterId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    } finally {
      setOccupationLoading(null);
    }
  };

  const handleRecall = async (reservationId: string) => {
    setActionLoading(`${reservationId}-recall`);
    try {
      const res = await apiFetch(`/api/agency/queue/${encodeURIComponent(reservationId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'recall' }),
      });
      if (res.ok) {
        try { logQueue('ticket_recalled', 'Ticket recalled', { agencyId, ticketId: reservationId, status: 'CALLED' }); } catch { /* never block */ }
        toast.success(lang === 'ar' ? 'تمت إعادة النداء' : lang === 'fr' ? 'Ticket rappelé' : 'Ticket recalled');
        fetchAll();
      } else {
        toast.error(t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setActionLoading(null);
    }
  };

  const handleComplete = async (reservationId: string) => {
    setActionLoading(`${reservationId}-complete`);
    try {
      const res = await apiFetch(`/api/agency/queue/${encodeURIComponent(reservationId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'complete' }),
      });
      if (res.ok) {
        // Queue event log — ticket completed.
        try { logQueue('ticket_completed', 'Ticket marked completed', { agencyId, ticketId: reservationId, status: 'COMPLETED' }); } catch { /* never block */ }
        toast.success(t('statusCompleted') || 'Completed'); fetchAll();
      }
      else {
        try {
          const d = await res.json().catch(() => null);
          logQueue('ticket_completed', `Mark-complete failed: ${d?.error || d?.details || 'rejected'}`, { agencyId, ticketId: reservationId }, 'error');
        } catch { /* never block */ }
        toast.error(t('error'));
      }
    } catch {
      // Queue event log — mark-complete network failure.
      try { logQueue('ticket_completed', 'Mark-complete failed — network error', { agencyId, ticketId: reservationId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    }
    finally { setActionLoading(null); }
  };

  const handleNoShow = async (reservationId: string) => {
    setActionLoading(`${reservationId}-noshow`);
    try {
      const res = await apiFetch(`/api/agency/queue/${encodeURIComponent(reservationId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'no_show' }),
      });
      if (res.ok) {
        // Queue event log — ticket marked no-show.
        try { logQueue('ticket_no_show', 'Ticket marked no-show', { agencyId, ticketId: reservationId, status: 'NO_SHOW' }); } catch { /* never block */ }
        toast.success(t('statusNoShow') || 'Marked as no-show'); fetchAll();
      }
      else {
        try {
          const d = await res.json().catch(() => null);
          logQueue('ticket_no_show', `Mark no-show failed: ${d?.error || d?.details || 'rejected'}`, { agencyId, ticketId: reservationId }, 'error');
        } catch { /* never block */ }
        toast.error(t('error'));
      }
    } catch {
      // Queue event log — mark no-show network failure.
      try { logQueue('ticket_no_show', 'Mark no-show failed — network error', { agencyId, ticketId: reservationId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    }
    finally { setActionLoading(null); }
  };

  const handleCancel = async (reservationId: string) => {
    setActionLoading(`${reservationId}-cancel`);
    try {
      const res = await apiFetch(`/api/agency/queue/${encodeURIComponent(reservationId)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' }),
      });
      if (res.ok) {
        // Queue event log — ticket cancelled by staff.
        try { logQueue('ticket_cancelled', 'Ticket cancelled by staff', { agencyId, ticketId: reservationId, status: 'CANCELLED' }); } catch { /* never block */ }
        toast.success(t('statusCancelled') || 'Cancelled'); fetchAll();
      }
      else {
        try {
          const d = await res.json().catch(() => null);
          logQueue('ticket_cancelled', `Cancel failed: ${d?.error || d?.details || 'rejected'}`, { agencyId, ticketId: reservationId }, 'error');
        } catch { /* never block */ }
        toast.error(t('error'));
      }
    } catch {
      // Queue event log — cancel network failure.
      try { logQueue('ticket_cancelled', 'Cancel failed — network error', { agencyId, ticketId: reservationId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    }
    finally { setActionLoading(null); }
  };

  const handleTogglePause = async () => {
    if (!agencyId) return;
    setActionLoading('pause');
    try {
      const res = await apiFetch('/api/agency/queue/toggle-pause', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agencyId }),
      });
      if (res.ok) {
        // Queue event log — pause state flipped. The response carries the
        // authoritative new isPaused; fall back to the pre-toggle mirror.
        try {
          const data = await res.json().catch(() => null);
          const nowPaused = data?.isPaused ?? !isPaused;
          logQueue(nowPaused ? 'queue_paused' : 'queue_resumed', nowPaused ? 'Queue paused' : 'Queue resumed', { agencyId });
        } catch { /* never block */ }
        fetchStats();
      }
      else {
        // Queue event log — toggle failed. The slug reflects the ATTEMPTED
        // action (isPaused is the pre-toggle state).
        try {
          const data = await res.json().catch(() => null);
          logQueue(isPaused ? 'queue_resumed' : 'queue_paused', `Toggle pause failed: ${data?.error || 'rejected'}`, { agencyId }, 'error');
        } catch { /* never block */ }
        toast.error(t('error'));
      }
    } catch {
      // Queue event log — toggle pause network failure.
      try { logQueue(isPaused ? 'queue_resumed' : 'queue_paused', 'Toggle pause failed — network error', { agencyId }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    }
    finally { setActionLoading(null); }
  };

  const handleWalkInSubmit = async () => {
    if (!agencyId || !walkInName.trim() || !walkInServiceId) return;
    if (guardSubscription()) return;
    // 0.6.149 — custom slot guard: scheduled walk-ins need a non-past date.
    let slotDate = '';
    let slotTime = '';
    if (walkInScheduleEnabled) {
      slotDate = walkInDate;
      slotTime = walkInTime;
      if (!slotDate) {
        toast.error(t('walkInSlotInvalidDate') as string || 'A reservation date is required');
        return;
      }
      const now = new Date();
      const todayLocal = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      if (slotDate < todayLocal) {
        toast.error(t('walkInSlotInvalidDate') as string || 'A past date cannot be selected');
        return;
      }
    }
    setWalkInLoading(true);
    try {
      const res = await apiFetch('/api/agency/queue/walk-in', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agencyId,
          customerName: walkInName.trim(),
          serviceId: walkInServiceId,
          ...(walkInPhone.trim() ? { customerPhone: walkInPhone.trim() } : {}),
          ...(slotDate ? { reservedDate: slotDate } : {}),
          ...(slotTime ? { preferredTime: slotTime } : {}),
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const r = data.reservation;
        // Queue event log — walk-in ticket created (ONE event covers the
        // walk-in call and its walk-in-token fallback below).
        try { logQueue('ticket_created_walkin', `Walk-in ticket created (${r?.queueNumber || r?.displayNumber || 'ticket'})`, { agencyId, serviceId: walkInServiceId, serviceName: r?.service?.name || undefined, ticketId: r?.id, ticketNumber: r?.queueNumber || r?.displayNumber, source: 'walkin' }); } catch { /* never block */ }
        const result: WalkInResult = {
          id: r.id, queueNumber: r.queueNumber, displayNumber: r.displayNumber,
          customerName: walkInName.trim(),
          serviceName: r.service?.name || getServiceName(r, lang),
          agencyName: agencyName, joinedAt: r.joinedAt,
          importToken: r.importToken || data.importToken || '',
        };

        // Fallback: Generate import token if not returned from walk-in creation
        if (!result.importToken) {
          try {
            const tokenRes = await apiFetch('/api/agency/queue/walk-in-token', {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ reservationId: r.id }),
            });
            if (tokenRes.ok) {
              const tokenData = await tokenRes.json();
              result.importToken = tokenData.token || '';
            }
          } catch {}
        }

        setWalkInResult(result);
        toast.success(t('walkInAdded'));
        fetchAll();
      } else {
        const data = await res.json();
        // Queue event log — walk-in creation failed (endpoint error included).
        try { logQueue('ticket_created_walkin', `Walk-in creation failed: ${data?.error || 'rejected'}`, { agencyId, serviceId: walkInServiceId, source: 'walkin' }, 'error'); } catch { /* never block */ }
        toast.error(apiErrorText(data.error, lang, [t('error'), t('error'), t('error')]));
      }
    } catch {
      // Queue event log — walk-in creation network failure.
      try { logQueue('ticket_created_walkin', 'Walk-in creation failed — network error', { agencyId, serviceId: walkInServiceId, source: 'walkin' }, 'error'); } catch { /* never block */ }
      toast.error(t('error'));
    }
    finally { setWalkInLoading(false); }
  };

  const handlePrintTicket = async (result: WalkInResult) => {
    setTicketData(result);

    // Generate QR for the ticket — 0.6.108 phone-reachable claim base
    // (offline customers open the desktop's LAN address, not the cloud).
    if (result.importToken) {
      const url = await buildClaimUrl(result.importToken);
      const qr = await generateQRDataURL(url, { width: 200 });
      setTicketQrUrl(qr || '');
    } else {
      setTicketQrUrl('');
    }
    setTicketOpen(true);
  };

  /**
   * SECURITY (0.6.126 audit T1-10): the live ticket DOM is serialized via
   * innerHTML and re-parsed by document.write into a same-origin popup that
   * ALSO carries an inline <script> — any future attribute-context
   * interpolation of user data (walk-in name/phone are staff-typed) in that
   * DOM becomes a same-origin XSS. The serialized markup is now sanitized
   * through a DOMParser pass BEFORE it is written: script/style/link/meta/
   * iframe/object/embed nodes and every on* attribute are stripped, so the
   * print output keeps its layout but cannot carry executable content. The
   * auto-print hook stays a separate, attacker-un writable literal.
   */
  const executePrint = () => {
    if (ticketPrintRef.current) {
      const printContent = ticketPrintRef.current.innerHTML;
      const escapeHtml = (s: string) =>
        s
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      const fallbackText = () =>
        `<pre style="white-space:pre-wrap;font:inherit">${escapeHtml(ticketPrintRef.current?.textContent || '')}</pre>`;
      // Sanitize the serialized ticket markup (DOMParser round-trip).
      let sanitized = '';
      try {
        const parsed = new DOMParser().parseFromString(`<div id="__t">${printContent}</div>`, 'text/html');
        const root = parsed.getElementById('__t');
        if (root) {
          root.querySelectorAll('script, style, link, meta, iframe, object, embed, svg, base, form').forEach((el) => el.remove());
          root.querySelectorAll('*').forEach((el) => {
            for (const attr of Array.from(el.attributes)) {
              const name = attr.name.toLowerCase();
              const isUrlAttr =
                name === 'href' ||
                name === 'src' ||
                name === 'xlink:href' ||
                name === 'srcset' ||
                name === 'formaction' ||
                name === 'action';
              const normalized = attr.value.replace(/[\u0000-\u0020]+/g, '').toLowerCase();
              const isDangerousUri = isUrlAttr && (
                /^(javascript|vbscript):/.test(normalized) ||
                (name === 'srcset'
                  ? /(?:^|,)(javascript|vbscript):|(?:^|,)data:text\/html/.test(normalized)
                  : name === 'src'
                    ? /^data:/.test(normalized) && !/^data:image\/(png|jpe?g|webp|gif|svg\+xml)[;,]/.test(normalized)
                    : /^data:/.test(normalized))
              );
              if (name.startsWith('on') || name === 'srcdoc' || isDangerousUri) {
                el.removeAttribute(attr.name);
              }
            }
          });
          sanitized = root.innerHTML;
        } else {
          sanitized = fallbackText();
        }
      } catch {
        sanitized = fallbackText();
      }
      const safeDir = dir === 'rtl' ? 'rtl' : 'ltr';
      const win = window.open('', '_blank', 'width=400,height=600');
      if (win) {
        win.document.write(`
          <html><head><title>Ticket</title>
          <style>
            * { margin: 0; padding: 0; box-sizing: border-box; }
            body { font-family: 'Courier New', monospace; width: 80mm; padding: 4mm; }
            .center { text-align: center; }
            .bold { font-weight: bold; }
            .large { font-size: 28px; font-weight: bold; }
            .medium { font-size: 14px; }
            .small { font-size: 11px; }
            hr { border: none; border-top: 1px dashed #333; margin: 6px 0; }
            .qr { text-align: center; margin: 8px 0; }
            .qr img { width: 180px; height: 180px; }
          </style></head><body dir="${safeDir}">
          ${sanitized}
          <script>window.onload=function(){window.print();window.close();}</script>
          </body></html>
        `);
        win.document.close();
      } else {
        toast.error(lang === 'ar' ? 'المتصفح منع نافذة الطباعة — اسمح بالنوافذ المنبثقة' : lang === 'fr' ? 'Fenêtre d\'impression bloquée — autorisez les pop-ups' : 'Print popup blocked — please allow popups');
      }
    }
  };

  const handleExitFullscreen = () => {
    // Queue event log — guarded: the fullscreenchange listener fires for the
    // SAME exit and must not log a second event.
    logFullscreenExit();
    exitBrowserFullscreen();
    setView('agency-dashboard');
  };

  const closeWalkInDialog = () => {
    setWalkInOpen(false);
    setWalkInName('');
    setWalkInPhone('');
    setWalkInServiceId('');
    setWalkInResult(null);
    setWalkInScheduleEnabled(false);
    setWalkInDate('');
    setWalkInTime('');
  };

  // Waiting list (excluding the called entry)
  const waitingList = queueEntries.filter((e) => e.status === 'WAITING');

  // ─── Loading State ────────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="h-dvh w-full bg-gray-950 text-white flex items-center justify-center overflow-hidden" dir={dir}>
        <div className="flex flex-col items-center gap-4">
          <Loader2 className="h-10 w-10 animate-spin text-emerald-500" />
          <p className="text-gray-400 text-sm">{t('loading') || 'Loading queue...'}</p>
        </div>
      </div>
    );
  }

  // ─── Render ────────────────────────────────────────────────────────────

  return (
    // 0.6.51 mobile audit — phones reach this kiosk console via the mobile
    // dashboard's "Claim counter" CTA: h-screen (100vh large-viewport) +
    // overflow-hidden clipped the waiting-list card bottom (and its action
    // rows) behind the address bar with no page scroll. h-dvh tracks the real
    // viewport; the inner lists keep their own overflow-y-auto. w-screen
    // (100vw) also clipped the right edge under a visible scrollbar → w-full.
    <div ref={containerRef} className="h-dvh w-full bg-gray-950 text-white flex flex-col overflow-hidden" dir={dir}>
      {/* ─── Top Bar (compact) ─────────────────────────────────────────── */}
      <header className="flex-shrink-0 flex items-center justify-between px-4 sm:px-6 py-2 bg-gray-900/80 border-b border-gray-800 backdrop-blur-sm">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <div className="h-7 w-7 rounded-lg bg-emerald-600 flex items-center justify-center">
              <Radio className="h-3.5 w-3.5 text-white" />
            </div>
            <div>
              <h1 className="text-sm font-bold text-white leading-tight">{agencyName}</h1>
              <p className="text-[10px] text-gray-500 dark:text-gray-400 leading-tight">{t('queueManagement') || 'Queue Management'}</p>
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {/* Counter / Reception Selector — r21-8: picking a counter CLAIMS
              control of it (heartbeat-backed lease); held counters show their
              holder, and a Release action frees the counter again. */}
          {counters.length > 0 && (
            <div className="flex items-center gap-1">
              <Select
                value={selectedCounterId || undefined}
                onValueChange={handleCounterSelect}
                disabled={!!occupationLoading}
              >
                <SelectTrigger className="h-9 px-3 bg-gray-800 border-gray-700 text-xs text-gray-200 rounded-lg gap-1.5 min-w-[150px] max-w-[260px]">
                  <SelectValue placeholder={t('selectCounter') || 'Select Counter'} />
                </SelectTrigger>
                <SelectContent className="bg-gray-900 border-gray-700">
                  {counters.map((c) => {
                    const mine = c.controlledByUserId === myUserId || (!!myStaffId && c.staffId === myStaffId);
                    const holderName = c.controlledByName || c.occupiedBy || '';
                    return (
                      <SelectItem key={c.id} value={c.id} className="text-xs text-gray-300">
                        <div
                          className="flex items-center gap-2"
                          title={(c.controlledByUserId || c.staffId) ? `${t('counterOccupiedBy', { name: holderName })}${c.controlHeartbeatAt ? ` · ${formatTime(c.controlHeartbeatAt, lang)}` : c.occupiedAt ? ` · ${formatTime(c.occupiedAt, lang)}` : ''}` : t('counterFree')}
                        >
                          <span className="font-bold text-emerald-400">#{c.number}</span>
                          <span>{lang === 'ar' ? (c.nameAr || c.name) : lang === 'fr' ? (c.nameFr || c.name) : c.name}</span>
                          <span className={`text-[10px] ${mine ? 'text-emerald-400' : (c.controlledByUserId || c.staffId) ? 'text-amber-400' : 'text-gray-500'}`}>
                            {(c.controlledByUserId || c.staffId)
                              ? (mine
                                ? t('counterMine')
                                : holderName
                                  ? t('counterOccupiedBy', { name: holderName })
                                  : t('counterOccupied'))
                              : t('counterFree')}
                          </span>
                        </div>
                      </SelectItem>
                    );
                  })}
                </SelectContent>
              </Select>
              {selectedCounterId && (isOwnerCaller || counters.some((c) => c.id === selectedCounterId && (c.controlledByUserId === myUserId || (!!myStaffId && c.staffId === myStaffId)))) && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={handleReleaseCounter}
                  disabled={!!occupationLoading}
                  className="h-9 px-3 gap-1.5 text-gray-300 hover:text-white hover:bg-gray-800 rounded-lg text-xs"
                >
                  {occupationLoading === selectedCounterId ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <DoorOpen className="h-3.5 w-3.5" />
                  )}
                  <span>{t('releaseCounter')}</span>
                </Button>
              )}
            </div>
          )}
          <div className="flex items-center gap-1.5">
            <motion.div
              animate={{ opacity: [0.3, 1, 0.3] }}
              transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
              className={`h-2 w-2 rounded-full ${realtime.isConnected ? 'bg-emerald-400' : 'bg-amber-400'}`}
            />
            <span className="text-[10px] text-gray-400 hidden sm:inline">
              {realtime.isConnected ? (t('live') || 'Live') : (t('polling') || 'Polling')}
            </span>
          </div>
          <Badge className="bg-gray-800 text-gray-300 border-gray-700 text-[10px] px-1.5">
            {waitingList.length} {t('waitingLabel') || 'waiting'}
          </Badge>
          <Button variant="ghost" size="sm" onClick={() => setView('agency-fullscreen-history')}
            className="h-7 px-2 gap-1 text-gray-400 hover:text-white hover:bg-gray-800 rounded-lg text-[11px]">
            <History className="h-3 w-3" />
            <span className="hidden sm:inline">{t('history') || 'History'}</span>
          </Button>
          <Button variant="ghost" size="sm" onClick={handleExitFullscreen}
            className="h-7 px-2 gap-1 text-gray-400 hover:text-white hover:bg-gray-800 rounded-lg text-[11px]">
            <Shrink className="h-3 w-3" />
            <span className="hidden sm:inline">{t('exitFullscreen') || 'Exit'}</span>
          </Button>
        </div>
      </header>

      {/* ─── Main Content Area ──────────────────────────────────────────── */}
      <main className="flex-1 min-h-0 p-3 sm:p-4 lg:p-6 flex flex-col gap-3 sm:gap-4">
        {/* ─── 0.6.77 — mid-session control loss: a compact banner, NOT the
            full-screen claim gate. The serving surface stays visible (calls
            simply answer COUNTER_CONTROL_REQUIRED until a counter is
            re-claimed), so a lost lease never reads as a ghost dialog. ── */}
        {controlLostMode && counters.length > 0 && !selectedCounterId && (
          <div className="flex-shrink-0 flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <AlertTriangle className="h-5 w-5 text-amber-400 flex-shrink-0" />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-amber-200">{t('counterControlLost')}</p>
                <p className="text-xs text-amber-300/80 truncate">{t('counterClaimGateDesc')}</p>
              </div>
            </div>
            <Button
              size="sm"
              onClick={() => setControlLostMode(false)}
              className="flex-shrink-0 h-9 px-3 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold gap-1.5"
            >
              <LogIn className="h-3.5 w-3.5" />
              {t('claimThisCounter')}
            </Button>
          </div>
        )}
        {/* ─── r23 — counter CLAIM GATE: nobody manages the queue without a
            claimed counter — the agency owner included (parity with the
            server's COUNTER_SETUP_REQUIRED / COUNTER_CONTROL_REQUIRED gates).
            Replaces the old 28px header dropdown with a full readable panel:
            big counter cards, visible holder names, real claim buttons.
            0.6.77 — the gate is SKIPPED in banner mode (controlLostMode): the
            loss keeps the serving surface up. ── */}
        {counters.length > 0 && !selectedCounterId && !controlLostMode ? (
          <div className="flex-1 min-h-0 flex items-center justify-center overflow-y-auto custom-scrollbar py-4">
            <div className="w-full max-w-xl bg-gray-900 border border-gray-800 rounded-3xl p-5 sm:p-7 shadow-2xl">
              <div className="flex items-center gap-3.5">
                <div className="h-12 w-12 rounded-2xl bg-emerald-600 flex items-center justify-center flex-shrink-0 shadow-lg shadow-emerald-900/40">
                  <Monitor className="h-6 w-6 text-white" />
                </div>
                <div className="min-w-0">
                  <h2 className="text-lg sm:text-xl font-bold text-white leading-tight">{t('counterClaimGateTitle')}</h2>
                  <p className="text-xs sm:text-sm text-gray-400 mt-1 leading-relaxed">{t('counterClaimGateDesc')}</p>
                </div>
              </div>
              <div className="mt-5 space-y-2.5 max-h-[52vh] overflow-y-auto custom-scrollbar pe-0.5">
                {counters.map((c) => {
                  const mine = c.controlledByUserId === myUserId || (!!myStaffId && c.staffId === myStaffId);
                  const held = !!(c.controlledByUserId || c.staffId);
                  const holderName = c.controlledByName || c.occupiedBy || '';
                  const takenByOther = held && !mine;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      disabled={!!occupationLoading}
                      onClick={() => handleCounterSelect(c.id)}
                      className={`w-full flex items-center gap-3.5 p-4 rounded-2xl border-2 text-start transition-all duration-200 disabled:opacity-60 ${
                        takenByOther
                          ? 'border-gray-800 bg-gray-900/60 cursor-pointer'
                          : 'border-gray-700 bg-gray-800/60 hover:border-emerald-500 hover:bg-emerald-900/20'
                      }`}
                    >
                      <div className="h-12 w-12 rounded-xl bg-gradient-to-br from-emerald-500 to-emerald-700 flex items-center justify-center flex-shrink-0 shadow-md">
                        <span className="text-lg font-black text-white">#{c.number}</span>
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="text-sm sm:text-base font-bold text-white truncate">
                          {lang === 'ar' ? (c.nameAr || c.name) : lang === 'fr' ? (c.nameFr || c.name) : c.name}
                        </p>
                        <p className={`text-xs mt-0.5 font-medium ${mine ? 'text-emerald-400' : takenByOther ? 'text-amber-400' : 'text-gray-500'}`}>
                          {mine
                            ? t('counterMine')
                            : takenByOther
                              ? (holderName ? t('counterOccupiedBy', { name: holderName }) : t('counterOccupied'))
                              : t('counterFree')}
                        </p>
                        {!!c.counterServices?.length && (
                          <div className="flex flex-wrap gap-1 mt-1.5">
                            {c.counterServices.filter((s) => s.serviceId).slice(0, 4).map((s) => (
                              <span key={s.serviceId} className="px-1.5 py-0.5 rounded-md bg-gray-800 text-gray-300 border border-gray-700 text-[10px] font-medium">
                                {lang === 'ar' ? (s.nameAr || s.name) : lang === 'fr' ? (s.nameFr || s.name) : s.name}
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                      <div className="flex-shrink-0">
                        {occupationLoading === c.id ? (
                          <Loader2 className="h-5 w-5 animate-spin text-emerald-400" />
                        ) : takenByOther ? (
                          <div className="h-9 px-3 rounded-xl border border-amber-500/50 bg-amber-500/10 flex items-center gap-1.5 text-amber-300 text-xs font-bold whitespace-nowrap">
                            <Lock className="h-3.5 w-3.5" />
                            {t('requestControl')}
                          </div>
                        ) : (
                          <div className="h-9 px-3.5 rounded-xl bg-emerald-600 flex items-center gap-1.5 text-white text-xs font-bold shadow-lg shadow-emerald-900/40 whitespace-nowrap">
                            <LogIn className="h-3.5 w-3.5" />
                            {t('claimThisCounter')}
                          </div>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
              <p className="mt-4 text-[11px] sm:text-xs text-gray-500 text-center leading-relaxed">{t('counterClaimGateHint')}</p>
            </div>
          </div>
        ) : (
          <>
        {/* ─── r23 — no counters AT ALL: honest setup banner (the server
            answers COUNTER_SETUP_REQUIRED for every queue action) ── */}
        {counters.length === 0 && (
          <div className="flex-shrink-0 flex items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <AlertTriangle className="h-5 w-5 text-amber-400 flex-shrink-0" />
              <div className="min-w-0">
                <p className="text-sm font-semibold text-amber-200">{t('counterSetupRequiredTitle')}</p>
                <p className="text-xs text-amber-300/80 truncate">{t('counterSetupRequiredDesc')}</p>
              </div>
            </div>
            <Button
              size="sm"
              onClick={() => setView('agency-branches')}
              className="h-9 px-3 rounded-lg bg-amber-500 hover:bg-amber-400 text-gray-950 text-xs font-bold gap-1 flex-shrink-0"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('counterGoCreate')}
            </Button>
          </div>
        )}
        {/* ─── Top Row: Now Serving + Next In Queue ──────────────────────── */}
        <div className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-2 gap-3 sm:gap-4">

          {/* ────── NOW SERVING CARD ────── */}
          <Card className="bg-gray-900 border-gray-800 overflow-hidden flex flex-col">
            <div className="bg-gradient-to-br from-emerald-600 via-teal-600 to-emerald-700 flex-1 flex flex-col p-4 sm:p-5 relative overflow-hidden">
              {/* Decorative */}
              <div className="absolute top-0 end-0 h-24 w-24 rounded-full bg-white/5 -translate-y-8 translate-x-8" />
              <div className="absolute bottom-0 start-0 h-16 w-16 rounded-full bg-white/5 translate-y-6 -translate-x-6" />

              <div className="relative flex-1 min-h-0 flex flex-col">
                {/* Label */}
                <div className="flex items-center gap-2 mb-2 flex-shrink-0">
                  <Radio className="h-3.5 w-3.5 text-emerald-200" />
                  <p className="text-emerald-100 text-[11px] sm:text-xs font-semibold uppercase tracking-wide">
                    {t('nowServing') || 'Now Serving'}
                  </p>
                  {isPaused && (
                    <Badge className="bg-amber-400/30 text-amber-100 border-amber-400/30 text-[9px]">
                      {t('queuePausedLabel') || 'Paused'}
                    </Badge>
                  )}
                </div>

                {currentServing ? (
                  <div className="flex-1 min-h-0 flex items-center gap-3 sm:gap-5">
                    {/* LEFT: Queue Number Circle */}
                    <div className="relative flex-shrink-0">
                      {!isPaused && (
                        <motion.div
                          className="absolute -inset-2 rounded-full"
                          animate={{
                            boxShadow: [
                              '0 0 0 0 rgba(110, 231, 183, 0.5)',
                              '0 0 0 16px rgba(110, 231, 183, 0)',
                              '0 0 0 0 rgba(110, 231, 183, 0)',
                            ],
                          }}
                          transition={{ duration: 2, repeat: Infinity, ease: 'easeOut' }}
                        />
                      )}
                      <motion.div
                        key={currentServing.queueNumber}
                        initial={{ scale: 0.7, opacity: 0 }}
                        animate={{ scale: 1, opacity: 1 }}
                        transition={{ type: 'spring', stiffness: 220, damping: 18 }}
                        className="h-24 w-24 sm:h-32 sm:w-32 lg:h-40 lg:w-40 rounded-full bg-white/10 backdrop-blur-sm border-2 border-white/20 flex items-center justify-center"
                      >
                        <span className="text-3xl sm:text-4xl lg:text-5xl font-black text-white tracking-tight whitespace-nowrap">
                          {currentServing.queueNumber}
                        </span>
                      </motion.div>
                    </div>

                    {/* RIGHT: Customer Details */}
                    <div className="flex-1 min-h-0 flex flex-col items-center lg:items-start justify-center gap-2">
                      <div className="flex items-center gap-2 sm:gap-3 w-full">
                        <CustomerAvatar entry={currentServing} size="md" />
                        <CustomerDetails entry={currentServing} lang={lang} accent="emerald" />
                        {currentServing.isWalkIn && currentServing.importToken && (
                          <QRShowButton onClick={() => openWalkInQrDialog(currentServing)} />
                        )}
                      </div>

                      {/* Live Service Duration Counter */}
                      <motion.div
                        className="flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 backdrop-blur-sm border border-white/20"
                        animate={{ opacity: [0.7, 1, 0.7] }}
                        transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
                      >
                        <Timer className="h-3.5 w-3.5 text-emerald-200" />
                        <span className="text-emerald-100 text-xs font-bold tabular-nums">{liveDurationDisplay}</span>
                        <span className="text-emerald-200/60 text-[10px]">{t('serviceDuration') || 'Service Time'}</span>
                      </motion.div>

                      {/* Action buttons (0.8.10: flex-wrap for tablet/compact widths) */}
                      <div className="flex flex-wrap items-center gap-2 mt-1 w-full justify-center lg:justify-start">
                        <Button onClick={() => handleComplete(currentServing.id)} disabled={!!actionLoading}
                          className="h-8 px-3 rounded-xl bg-emerald-400 hover:bg-emerald-300 text-emerald-900 font-bold text-[11px] sm:text-xs gap-1 shadow-lg shadow-emerald-500/30">
                          {actionLoading === `${currentServing.id}-complete` ? <Loader2 className="h-3 w-3 animate-spin" /> : <CheckCircle2 className="h-3 w-3" />}
                          {t('completeService') || 'Complete'}
                        </Button>
                        <Button onClick={() => handleNoShow(currentServing.id)} disabled={!!actionLoading} variant="outline"
                          className="h-8 px-3 rounded-xl border-2 border-amber-400/50 bg-amber-500/10 text-amber-100 hover:bg-amber-500/20 text-[11px] sm:text-xs gap-1">
                          {actionLoading === `${currentServing.id}-noshow` ? <Loader2 className="h-3 w-3 animate-spin" /> : <UserX className="h-3 w-3" />}
                          {t('markNoShow') || 'No Show'}
                        </Button>
                        <Button onClick={() => handleCancel(currentServing.id)} disabled={!!actionLoading} variant="outline"
                          className="h-8 px-3 rounded-xl border-2 border-rose-400/50 bg-rose-500/10 text-rose-100 hover:bg-rose-500/20 text-[11px] sm:text-xs gap-1">
                          {actionLoading === `${currentServing.id}-cancel` ? <Loader2 className="h-3 w-3 animate-spin" /> : <XCircle className="h-3 w-3" />}
                          {t('cancelReservation') || 'Cancel'}
                        </Button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex-1 flex items-center justify-center gap-3">
                    <div className="h-24 w-24 sm:h-32 sm:w-32 lg:h-40 lg:w-40 rounded-full bg-white/5 border-2 border-dashed border-white/20 flex items-center justify-center flex-shrink-0">
                      <span className="text-3xl sm:text-4xl font-black text-white/30">—</span>
                    </div>
                    <p className="text-white/60 text-xs sm:text-sm">{t('noCustomerBeingServed') || 'No customer being served'}</p>
                  </div>
                )}
              </div>
            </div>
          </Card>

          {/* ────── NEXT IN QUEUE CARD ────── */}
          <Card className="bg-gray-900 border-gray-800 overflow-hidden flex flex-col">
            <div className="bg-gradient-to-br from-gray-800 to-gray-900 flex-1 flex flex-col p-4 sm:p-5 relative overflow-hidden">
              <div className="absolute top-0 start-0 h-20 w-20 rounded-full bg-emerald-500/5 -translate-y-6 -translate-x-6" />

              <div className="relative flex-1 min-h-0 flex flex-col">
                {/* Label */}
                <div className="flex items-center gap-2 mb-2 flex-shrink-0">
                  <Users className="h-3.5 w-3.5 text-emerald-400" />
                  <p className="text-emerald-400 text-[11px] sm:text-xs font-semibold uppercase tracking-wide">
                    {t('nextInQueue') || 'Next In Queue'}
                  </p>
                </div>

                {nextInQueue ? (
                  <div className="flex-1 min-h-0 flex items-center gap-3 sm:gap-5">
                    {/* LEFT: Queue Number Circle */}
                    <motion.div
                      key={nextInQueue.queueNumber}
                      initial={{ scale: 0.7, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      transition={{ type: 'spring', stiffness: 220, damping: 18 }}
                      className="h-20 w-20 sm:h-28 sm:w-28 lg:h-36 lg:w-36 rounded-full bg-gray-800 border-2 border-emerald-500/30 flex items-center justify-center flex-shrink-0"
                    >
                      <span className="text-2xl sm:text-3xl lg:text-4xl font-black text-emerald-400 whitespace-nowrap">
                        {nextInQueue.queueNumber}
                      </span>
                    </motion.div>

                    {/* RIGHT: Customer Details */}
                    <div className="flex-1 min-h-0 flex flex-col items-center lg:items-start justify-center gap-2">
                      <div className="flex items-center gap-2 sm:gap-3 w-full">
                        <CustomerAvatar entry={nextInQueue} size="md" />
                        <CustomerDetails entry={nextInQueue} lang={lang} accent="gray" />
                        {nextInQueue.isWalkIn && nextInQueue.importToken && (
                          <QRShowButton onClick={() => openWalkInQrDialog(nextInQueue)} />
                        )}
                      </div>
                      <div className="flex items-center gap-2 w-full justify-center lg:justify-start">
                        <Badge className="bg-gray-700 text-gray-300 border-gray-600 text-[10px] px-1.5 py-0">
                          #{nextInQueue.position} {t('position')}
                        </Badge>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex-1 flex items-center justify-center gap-3">
                    <div className="h-20 w-20 sm:h-28 sm:w-28 lg:h-36 lg:w-36 rounded-full bg-gray-800 border-2 border-dashed border-gray-700 flex items-center justify-center flex-shrink-0">
                      <span className="text-2xl sm:text-3xl font-black text-gray-700 dark:text-gray-300">—</span>
                    </div>
                    <p className="text-gray-600 dark:text-gray-400 text-xs sm:text-sm">
                      {waitingList.length === 0 ? (t('noQueue') || 'No queue') : (t('noNext') || 'No next ticket')}
                    </p>
                  </div>
                )}
              </div>
            </div>
          </Card>
        </div>

        {/* ─── Action Buttons Row ────────────────────────────────────────── */}
        <div className="flex-shrink-0 grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3">
          <div>
            <Button onClick={handleCallNext} disabled={!!actionLoading || isPaused || queueLocked || waitingList.length === 0}
              className="w-full h-12 sm:h-14 rounded-xl bg-gradient-to-br from-emerald-500 to-emerald-700 hover:from-emerald-600 hover:to-emerald-800 text-white font-bold shadow-lg shadow-emerald-500/20 flex items-center justify-center gap-2 disabled:opacity-50">
              {actionLoading === 'call' ? <Loader2 className="h-5 w-5 animate-spin" /> : queueLocked ? <Lock className="h-5 w-5" /> : <PhoneCall className="h-5 w-5" />}
              <span className="text-xs sm:text-sm">{t('callNext') || 'Call Next'}</span>
            </Button>
          </div>
          <motion.div whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }}>
            <Button onClick={() => { if (!guardSubscription()) setWalkInOpen(true); }} disabled={queueLocked}
              className="w-full h-12 sm:h-14 rounded-xl bg-gradient-to-br from-rose-500 to-rose-700 hover:from-rose-600 hover:to-rose-800 text-white font-bold shadow-lg shadow-rose-500/20 flex items-center justify-center gap-2 disabled:opacity-50">
              {queueLocked ? <Lock className="h-5 w-5" /> : <UserPlus className="h-5 w-5" />}
              <span className="text-xs sm:text-sm">{t('addWalkInCustomer') || 'Add Manual'}</span>
            </Button>
          </motion.div>
          <motion.div whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }}>
            <Button onClick={() => setQrOpen(true)}
              className="w-full h-12 sm:h-14 rounded-xl bg-gradient-to-br from-teal-500 to-teal-700 hover:from-teal-600 hover:to-teal-800 text-white font-bold shadow-lg shadow-teal-500/20 flex items-center justify-center gap-2">
              <QrCode className="h-5 w-5" />
              <span className="text-xs sm:text-sm">{t('viewQrCode') || 'QR Code'}</span>
            </Button>
          </motion.div>
          <motion.div whileHover={{ scale: 1.03 }} whileTap={{ scale: 0.97 }}>
            <Button onClick={handleTogglePause} disabled={actionLoading === 'pause'}
              className={`w-full h-12 sm:h-14 rounded-xl font-bold shadow-lg flex items-center justify-center gap-2 ${
                isPaused
                  ? 'bg-gradient-to-br from-emerald-500 to-emerald-700 hover:from-emerald-600 hover:to-emerald-800 text-white shadow-emerald-500/20'
                  : 'bg-gradient-to-br from-amber-500 to-amber-700 hover:from-amber-600 hover:to-amber-800 text-white shadow-amber-500/20'
              }`}>
              {actionLoading === 'pause' ? <Loader2 className="h-5 w-5 animate-spin" /> : isPaused ? <Play className="h-5 w-5" /> : <Pause className="h-5 w-5" />}
              <span className="text-xs sm:text-sm">{isPaused ? (t('resumeQueue') || 'Resume') : (t('pauseQueue') || 'Pause Queue')}</span>
            </Button>
          </motion.div>
        </div>

        {/* ─── r21-8 — bound services of the controlled counter ──────────── */}
        {selectedCounterId && (() => {
          const selectedCounter = counters.find((c) => c.id === selectedCounterId);
          if (!selectedCounter) return null;
          const bound = (selectedCounter.counterServices ?? []).filter((s) => s.serviceId);
          return (
            <div className="flex-shrink-0 flex flex-wrap items-center gap-1.5 px-1">
              <span className="text-[10px] text-gray-500">{t('counterServices')}</span>
              {bound.length > 0 ? (
                <>
                  {bound.map((s) => (
                    <Badge key={s.serviceId} className="bg-gray-800 text-gray-300 border-gray-700 text-[9px] px-1.5">
                      {lang === 'ar' ? (s.nameAr || s.name) : lang === 'fr' ? (s.nameFr || s.name) : s.name}
                    </Badge>
                  ))}
                  <span className="text-[10px] text-amber-400/80">{t('counterBoundHint')}</span>
                </>
              ) : (
                <span className="text-[10px] text-gray-500">{t('counterUnboundHint')}</span>
              )}
            </div>
          );
        })()}

        {/* ─── Waiting List ──────────────────────────────────────────────── */}
        <div className="flex-1 min-h-0 flex flex-col">
          <Card className="bg-gray-900 border-gray-800 flex-1 min-h-0 flex flex-col overflow-hidden">
            <div className="flex-shrink-0 flex items-center justify-between px-3 sm:px-4 py-2 border-b border-gray-800">
              <div className="flex items-center gap-2">
                <Users className="h-3.5 w-3.5 text-emerald-400" />
                <h3 className="text-xs font-bold text-white">{t('waitingList') || 'Waiting List'}</h3>
                <Badge className="bg-gray-800 text-gray-300 border-gray-700 text-[10px] px-1.5">{waitingList.length}</Badge>
              </div>
              {isPaused && (
                <Badge className="bg-amber-500/20 text-amber-400 border-amber-500/30 text-[9px] flex items-center gap-1 px-1.5">
                  <Pause className="h-2.5 w-2.5" />{t('queuePausedLabel') || 'Paused'}
                </Badge>
              )}
            </div>
            {waitingList.length > 0 ? (
              <div className="flex-1 min-h-0 overflow-y-auto custom-scrollbar">
                <table className="w-full text-sm">
                  <thead className="bg-gray-800/80 sticky top-0">
                    <tr>
                      <th className="text-start px-3 py-1.5 text-[10px] font-semibold text-gray-400 uppercase tracking-wider">#</th>
                      <th className="text-start px-3 py-1.5 text-[10px] font-semibold text-gray-400 uppercase tracking-wider">{t('name') || 'Name'}</th>
                      <th className="text-start px-3 py-1.5 text-[10px] font-semibold text-gray-400 uppercase tracking-wider hidden sm:table-cell">{t('service') || 'Service'}</th>
                      <th className="text-start px-3 py-1.5 text-[10px] font-semibold text-gray-400 uppercase tracking-wider">{t('time') || 'Time'}</th>
                      <th className="text-center px-2 py-1.5 text-[10px] font-semibold text-gray-400 uppercase tracking-wider">{t('actions') || 'Actions'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-800/50">
                    <AnimatePresence>
                      {waitingList.map((entry, index) => (
                        <motion.tr key={entry.id} initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }}
                          exit={{ opacity: 0, x: 10 }} transition={{ delay: index * 0.03 }}
                          className="hover:bg-gray-800/50 transition-colors">
                          <td className="px-3 py-2">
                            <span className="font-mono font-bold text-emerald-400 text-xs">{entry.queueNumber}</span>
                          </td>
                          <td className="px-3 py-2">
                            <div className="flex items-center gap-1.5">
                              <CustomerAvatar entry={entry} size="sm" />
                              <span className="text-white text-xs">{entry.customerName}</span>
                              {entry.isWalkIn && <Badge className="bg-amber-500/20 text-amber-400 border-amber-500/30 text-[8px] px-1 py-0">W</Badge>}
                            </div>
                          </td>
                          <td className="px-3 py-2 hidden sm:table-cell">
                            <span className="text-gray-400 text-[11px]">{getServiceName(entry, lang)}</span>
                          </td>
                          <td className="px-3 py-2">
                            <span className="text-gray-500 dark:text-gray-400 text-[11px]">{formatTime(entry.joinedAt, lang)}</span>
                          </td>
                          <td className="px-2 py-2 text-center">
                            <div className="flex items-center justify-center gap-1">
                              {(entry.status === 'CALLED' || entry.status === 'SERVING') && (
                                <>
                                  <Button onClick={() => handleRecall(entry.id)} disabled={!!actionLoading} variant="ghost" size="icon"
                                    aria-label={lang === 'ar' ? 'إعادة النداء' : lang === 'fr' ? 'Rappeler' : 'Recall'}
                                    title={lang === 'ar' ? 'إعادة النداء' : lang === 'fr' ? 'Rappeler' : 'Recall'}
                                    className="h-8 w-8 text-sky-400 hover:text-sky-300 hover:bg-sky-500/10">
                                    {actionLoading === `${entry.id}-recall` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Volume2 className="h-3.5 w-3.5" />}
                                  </Button>
                                  <Button onClick={() => handleComplete(entry.id)} disabled={!!actionLoading} variant="ghost" size="icon"
                                    aria-label={t('completeService') || 'Complete'} title={t('completeService') || 'Complete'}
                                    className="h-8 w-8 text-emerald-400 hover:text-emerald-300 hover:bg-emerald-500/10">
                                    {actionLoading === `${entry.id}-complete` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                                  </Button>
                                  <AlertDialog>
                                    <AlertDialogTrigger asChild>
                                      <Button disabled={!!actionLoading} variant="ghost" size="icon"
                                        aria-label={t('markNoShow') || 'No Show'} title={t('markNoShow') || 'No Show'}
                                        className="h-8 w-8 text-amber-400 hover:text-amber-300 hover:bg-amber-500/10">
                                        {actionLoading === `${entry.id}-noshow` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <UserX className="h-3.5 w-3.5" />}
                                      </Button>
                                    </AlertDialogTrigger>
                                    <AlertDialogContent className="sm:max-w-md">
                                      <AlertDialogHeader>
                                        <AlertDialogTitle>{t('markNoShow') || 'No Show'}</AlertDialogTitle>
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
                                        <AlertDialogAction className="bg-amber-600 hover:bg-amber-700 text-white" onClick={() => handleNoShow(entry.id)}>
                                          {t('markNoShow') || 'No Show'}
                                        </AlertDialogAction>
                                      </AlertDialogFooter>
                                    </AlertDialogContent>
                                  </AlertDialog>
                                </>
                              )}
                              <AlertDialog>
                                <AlertDialogTrigger asChild>
                                  <Button disabled={!!actionLoading} variant="ghost" size="icon"
                                    aria-label={t('cancelReservation') || 'Cancel'} title={t('cancelReservation') || 'Cancel'}
                                    className="h-8 w-8 text-rose-400 hover:text-rose-300 hover:bg-rose-500/10">
                                    {actionLoading === `${entry.id}-cancel` ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <XCircle className="h-3.5 w-3.5" />}
                                  </Button>
                                </AlertDialogTrigger>
                                <AlertDialogContent className="sm:max-w-md">
                                  <AlertDialogHeader>
                                    <AlertDialogTitle>{t('cancelReservation') || 'Cancel'}</AlertDialogTitle>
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
                                    <AlertDialogAction className="bg-red-600 hover:bg-red-700 text-white" onClick={() => handleCancel(entry.id)}>
                                      {t('cancelReservation') || 'Cancel'}
                                    </AlertDialogAction>
                                  </AlertDialogFooter>
                                </AlertDialogContent>
                              </AlertDialog>
                              {entry.isWalkIn && entry.importToken && (
                                <Button onClick={() => openWalkInQrDialog(entry)} variant="ghost" size="icon"
                                  aria-label={t('showQR') || 'Show QR'}
                                  className="h-8 w-8 text-amber-300 hover:text-amber-200 hover:bg-amber-500/10" title={t('showQR')}>
                                  <Eye className="h-3.5 w-3.5" />
                                </Button>
                              )}
                              {entry.isWalkIn && (
                                <Button onClick={() => handleReprintFromQueue(entry)} variant="ghost" size="icon"
                                  aria-label={t('reprintTicket') || 'Reprint Ticket'}
                                  className="h-8 w-8 text-teal-400 hover:text-teal-300 hover:bg-teal-500/10" title={t('reprintTicket') || 'Reprint Ticket'}>
                                  <Printer className="h-3.5 w-3.5" />
                                </Button>
                              )}
                            </div>
                          </td>
                        </motion.tr>
                      ))}
                    </AnimatePresence>
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="flex-1 flex items-center justify-center">
                <div className="flex flex-col items-center gap-2 text-center">
                  <Users className="h-8 w-8 text-gray-700 dark:text-gray-300" />
                  <p className="text-gray-600 dark:text-gray-400 text-xs">{t('noQueue') || 'No customers in queue'}</p>
                </div>
              </div>
            )}
          </Card>
        </div>
          </>
        )}
      </main>

      {/* ─── Walk-in Dialog ─────────────────────────────────────────────── */}
      <Dialog open={walkInOpen} onOpenChange={(v) => { if (!v) closeWalkInDialog(); else setWalkInOpen(true); }}>
        <DialogContent className="bg-gray-900 border-gray-800 text-white sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UserPlus className="h-5 w-5 text-emerald-400" />
              {t('addWalkInCustomer') || 'Add Walk-in Customer'}
            </DialogTitle>
            <DialogDescription className="text-gray-400">
              {t('walkInDescription') || 'Add a customer who walked in without a reservation.'}
            </DialogDescription>
          </DialogHeader>

          {!walkInResult ? (
            <>
              <div className="space-y-4 py-2">
                <div className="space-y-2">
                  <Label className="text-gray-300 text-sm">{t('customerName') || 'Customer Name'}</Label>
                  <Input value={walkInName} onChange={(e) => setWalkInName(e.target.value)}
                    placeholder={t('enterCustomerName') || 'Enter customer name'}
                    className="bg-gray-800 border-gray-700 text-white placeholder:text-gray-600" autoFocus />
                </div>
                <div className="space-y-2">
                  <Label className="text-gray-300 text-sm">{t('phoneNumber') || 'Phone Number'}</Label>
                  <Input value={walkInPhone} onChange={(e) => setWalkInPhone(e.target.value)}
                    placeholder="0X XX XX XX XX" type="tel"
                    className="bg-gray-800 border-gray-700 text-white placeholder:text-gray-600" dir="ltr" />
                </div>
                <div className="space-y-2">
                  <Label className="text-gray-300 text-sm">{t('service') || 'Service'}</Label>
                  <select value={walkInServiceId} onChange={(e) => setWalkInServiceId(e.target.value)}
                    className="w-full h-10 rounded-lg bg-gray-800 border border-gray-700 text-white text-sm px-3 focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500">
                    <option value="">{t('selectService') || 'Select service'}</option>
                    {services.map((s) => (
                      <option key={s.id} value={s.id}>
                        {lang === 'ar' && s.nameAr ? s.nameAr : lang === 'fr' && s.nameFr ? s.nameFr : s.name}
                      </option>
                    ))}
                  </select>
                </div>

                {/* 0.6.149 — custom reservation slot (dark console theme) */}
                <div className="rounded-xl border border-gray-700 bg-gray-800/60 p-3 space-y-3">
                  <label className="flex items-start gap-3 cursor-pointer select-none">
                    <Switch
                      checked={walkInScheduleEnabled}
                      onCheckedChange={(v) => setWalkInScheduleEnabled(v)}
                      className="data-[state=checked]:bg-emerald-500 mt-0.5"
                    />
                    <span className="flex-1 min-w-0">
                      <span className="flex items-center gap-1.5 text-sm font-medium text-gray-200">
                        <CalendarClock className="h-4 w-4 text-emerald-400" />
                        {t('walkInScheduleSwitch') || 'Schedule for a later date & time'}
                      </span>
                      <span className="block text-xs text-gray-400 mt-0.5">
                        {t('walkInScheduleSwitchHint') || 'Leave off to issue an immediate ticket now'}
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
                        <Label className="text-xs font-medium text-gray-400">{t('walkInReservationDate') || 'Reservation date'}</Label>
                        <Input
                          type="date"
                          value={walkInDate}
                          min={(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; })()}
                          onChange={(e) => setWalkInDate(e.target.value)}
                          className="bg-gray-800 border-gray-700 text-white"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <Label className="text-xs font-medium text-gray-400">{t('walkInReservationTime') || 'Reservation time'}</Label>
                        <Input
                          type="time"
                          value={walkInTime}
                          onChange={(e) => setWalkInTime(e.target.value)}
                          className="bg-gray-800 border-gray-700 text-white"
                        />
                      </div>
                      <p className="col-span-2 text-[11px] leading-snug text-emerald-400 flex items-start gap-1.5">
                        <CalendarClock className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                        {t('walkInSlotNote') || 'Scheduled ticket — the customer will be called at their slot'}
                      </p>
                    </motion.div>
                  )}
                </div>
              </div>
              <DialogFooter>
                <Button variant="ghost" onClick={closeWalkInDialog} className="text-gray-400 hover:text-white">
                  {t('cancel') || 'Cancel'}
                </Button>
                <Button onClick={handleWalkInSubmit} disabled={walkInLoading || !walkInName.trim() || !walkInServiceId || queueLocked}
                  className="bg-emerald-600 hover:bg-emerald-700 text-white font-semibold">
                  {walkInLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : queueLocked ? <Lock className="h-4 w-4" /> : <UserPlus className="h-4 w-4" />}
                  {t('add')}
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <div className="py-4 space-y-4">
                {/* Success animation */}
                <motion.div initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 300, damping: 20 }}
                  className="flex flex-col items-center gap-3">
                  <div className="h-16 w-16 rounded-full bg-emerald-500/20 border-2 border-emerald-500 flex items-center justify-center">
                    <CheckCircle2 className="h-8 w-8 text-emerald-400" />
                  </div>
                  <div className="text-center">
                    <p className="text-white font-bold text-sm">{t('walkInAdded')}</p>
                    <p className="text-emerald-400 text-2xl font-black mt-1">{walkInResult.displayNumber}</p>
                    <p className="text-gray-400 text-xs mt-0.5">{walkInResult.customerName}</p>
                  </div>
                </motion.div>

                <div className="flex gap-2">
                  <Button onClick={() => handlePrintTicket(walkInResult)}
                    className="flex-1 h-11 rounded-xl bg-gray-800 hover:bg-gray-700 text-white font-semibold gap-2 border border-gray-700">
                    <Printer className="h-4 w-4" />
                    {t('printTicket') || 'Print Ticket'}
                  </Button>
                  {walkInResult.importToken && (
                    <Button onClick={() => {
                      closeWalkInDialog();
                      openWalkInQrDialog(walkInResult);
                    }}
                      className="flex-1 h-11 rounded-xl bg-gray-800 hover:bg-gray-700 text-white font-semibold gap-2 border border-gray-700">
                      <QrCode className="h-4 w-4" />
                      {t('showQR') || 'Show QR'}
                    </Button>
                  )}
                </div>
              </div>
              <DialogFooter>
                <Button variant="ghost" onClick={closeWalkInDialog} className="text-gray-400 hover:text-white">
                  {t('close') || 'Close'}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      {/* ─── Walk-in QR Detail Dialog (Big QR + Print) ──────────────────── */}
      <Dialog open={walkInQrOpen} onOpenChange={setWalkInQrOpen}>
        <DialogContent className="bg-gray-900 border-gray-800 text-white sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <QrCode className="h-5 w-5 text-emerald-400" />
              {t('walkInQR') || 'Walk-in QR Code'}
            </DialogTitle>
            <DialogDescription className="text-gray-400">
              {t('walkInQRDescription') || 'Customer can scan this QR to link it to their account and track their queue.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-4">
            {walkInQrEntry && (
              <div className="text-center">
                <p className="text-white font-bold text-sm">{walkInQrEntry.customerName}</p>
                <p className="text-emerald-400 text-2xl font-black">{walkInQrEntry.queueNumber}</p>
              </div>
            )}
            {walkInQrUrl ? (
              <div className="rounded-2xl bg-white p-4 shadow-lg">
                <img src={walkInQrUrl} alt="QR Code" className="w-56 h-56 sm:w-64 sm:h-64" />
              </div>
            ) : (
              <div className="w-56 h-56 rounded-2xl bg-gray-800 flex items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-emerald-500" />
              </div>
            )}
            <div className="flex gap-2 w-full">
              <Button onClick={() => {
                if (walkInQrEntry) {
                  setWalkInQrOpen(false);
                  handleReprintFromQueue(walkInQrEntry as QueueEntry);
                }
              }}
                className="flex-1 h-10 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold gap-2">
                <Printer className="h-4 w-4" />
                {t('reprintTicket') || 'Reprint Ticket'}
              </Button>
              <Button onClick={() => setWalkInQrOpen(false)} variant="outline"
                className="flex-1 h-10 rounded-xl border-gray-700 text-gray-300 hover:bg-gray-800">
                {t('close') || 'Close'}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ─── Ticket Print Dialog ────────────────────────────────────────── */}
      <Dialog open={ticketOpen} onOpenChange={setTicketOpen}>
        <DialogContent className="bg-gray-900 border-gray-800 text-white sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Ticket className="h-5 w-5 text-emerald-400" />
              {t('printTicket') || 'Print Ticket'}
            </DialogTitle>
            <DialogDescription className="text-gray-400">
              {t('ticketDescription') || 'Print this ticket for the customer to scan and track their queue.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-4">
            {/* Print area (hidden on screen, used for window.print()) */}
            <div ref={ticketPrintRef} className="hidden">
              {ticketData && (
                <div className="ticket-print-content">
                  <div className="center bold large">{ticketData.agencyName}</div>
                  <hr />
                  <div className="center medium" style={{ marginTop: '4px' }}>
                    <span className="bold" style={{ fontSize: '32px' }}>{ticketData.displayNumber}</span>
                  </div>
                  <hr />
                  <div className="small" style={{ marginTop: '4px' }}>
                    <div className="bold">{ticketData.customerName}</div>
                    <div>{ticketData.serviceName}</div>
                    <div>{new Date(ticketData.joinedAt).toLocaleString()}</div>
                  </div>
                  <hr />
                  {ticketQrUrl && (
                    <div className="qr">
                      <img src={ticketQrUrl} alt="QR" />
                    </div>
                  )}
                  <div className="center small" style={{ marginTop: '4px' }}>
                    Scan QR to track your queue
                  </div>
                  <hr />
                </div>
              )}
            </div>

            {/* Visual preview */}
            {ticketData && (
              <div className="bg-white dark:bg-gray-900 rounded-2xl p-5 text-gray-900 dark:text-gray-100 w-full max-w-[280px] text-center space-y-3">
                <p className="font-bold text-sm">{ticketData.agencyName}</p>
                <hr className="border-dashed border-gray-300 dark:border-gray-600" />
                <p className="text-3xl font-black text-gray-900 dark:text-gray-100">{ticketData.displayNumber}</p>
                <hr className="border-dashed border-gray-300 dark:border-gray-600" />
                <div className="text-sm space-y-0.5">
                  <p className="font-bold">{ticketData.customerName}</p>
                  <p className="text-gray-600 dark:text-gray-400">{ticketData.serviceName}</p>
                  <p className="text-gray-500 dark:text-gray-400 text-xs">{new Date(ticketData.joinedAt).toLocaleString()}</p>
                </div>
                <hr className="border-dashed border-gray-300 dark:border-gray-600" />
                {ticketQrUrl ? (
                  <img src={ticketQrUrl} alt="QR" className="w-36 h-36 mx-auto" />
                ) : (
                  <div className="w-36 h-36 mx-auto bg-gray-200 rounded-lg flex items-center justify-center">
                    <span className="text-gray-400 text-xs">{lang === 'ar' ? 'لا يوجد رمز QR' : lang === 'fr' ? 'Pas de QR' : 'No QR'}</span>
                  </div>
                )}
                <p className="text-[10px] text-gray-500 dark:text-gray-400">{t('scanToTrackQueue') || 'Scan QR to track your queue'}</p>
              </div>
            )}

            <Button onClick={executePrint}
              className="w-full h-10 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-semibold gap-2">
              <Printer className="h-4 w-4" />
              {t('print')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {/* ─── QR Code Dialog (Agency) ───────────────────────────────────── */}
      <Dialog open={qrOpen} onOpenChange={setQrOpen}>
        <DialogContent className="bg-gray-900 border-gray-800 text-white sm:max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <QrCode className="h-5 w-5 text-emerald-400" />
              {t('viewQrCode') || 'Agency QR Code'}
            </DialogTitle>
            <DialogDescription className="text-gray-400">
              {t('scanToJoin') || 'Customers can scan this QR code to join the queue.'}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col items-center gap-4 py-4">
            {qrCodeDataUrl ? (
              <div className="rounded-2xl bg-white p-4"><img src={qrCodeDataUrl} alt="QR Code" className="w-48 h-48" /></div>
            ) : (
              <div className="w-48 h-48 rounded-2xl bg-gray-800 flex items-center justify-center">
                <Loader2 className="h-8 w-8 animate-spin text-emerald-500" />
              </div>
            )}
            <div className="text-center">
              <p className="text-white font-bold">{agencyName}</p>
              {agencyCode && <p className="text-gray-400 text-sm mt-1">{t('agencyCode') || 'Code'}: <span className="font-mono text-emerald-400">{agencyCode}</span></p>}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {/* ─── r21-8 — COUNTER_CONTROLLED dialog (request control / takeover) ── */}
      <AlertDialog open={!!controlDialog} onOpenChange={(v) => { if (!v) setControlDialog(null); }}>
        <AlertDialogContent className="bg-gray-900 border-gray-800 text-white sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-white">
              <Lock className="h-5 w-5 text-amber-400" />
              {t('counterControlTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-gray-400">
              {t('counterControlDesc', {
                counter: controlDialog?.counterName || '',
                holder: controlDialog?.holderName || '—',
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col-reverse gap-2 sm:flex-col-reverse sm:justify-start">
            <AlertDialogCancel
              className="bg-transparent text-gray-300 border border-gray-700 hover:bg-gray-800 hover:text-white mt-0 sm:mt-0"
              onClick={() => setControlDialog(null)}
            >
              {t('cancel')}
            </AlertDialogCancel>
            {canForceTakeover && (
              <Button
                onClick={handleForceTakeover}
                disabled={requestControlLoading}
                variant="outline"
                className="border-amber-500/50 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20 hover:text-amber-200"
              >
                {requestControlLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Shield className="h-4 w-4" />}
                {t('forceTakeover')}
              </Button>
            )}
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); handleRequestControl(); }}
              disabled={requestControlLoading}
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
            >
              {requestControlLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Hourglass className="h-4 w-4" />}
              {t('requestControl')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ─── r21-8 — request-control countdown card (60s window) ──────────── */}
      <AnimatePresence>
        {controlRequest && (
          <motion.div
            initial={{ opacity: 0, y: -14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -14 }}
            className="fixed top-12 left-1/2 -translate-x-1/2 z-[80] flex items-center gap-3 rounded-xl border border-emerald-500/40 bg-gray-900/95 px-4 py-2.5 shadow-2xl backdrop-blur-sm"
            dir={dir}
          >
            <Loader2 className="h-4 w-4 animate-spin text-emerald-400 flex-shrink-0" />
            <div className="text-xs min-w-0">
              <p className="text-white font-semibold truncate">{controlRequest.counterName}</p>
              <p className="text-gray-400 tabular-nums">
                {t('requestControlCountdown', { seconds: String(countdownSeconds) })}
              </p>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="h-7 px-2 text-gray-400 hover:text-white flex-shrink-0"
              onClick={() => setControlRequest(null)}
            >
              {t('cancel')}
            </Button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ─── 0.8.00 UX (Phase 4) — incoming counter takeover request (holder) ─── */}
      <AnimatePresence>
        {incomingControlRequest && (
          <motion.div
            initial={{ opacity: 0, y: -14 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -14 }}
            className="fixed top-14 left-1/2 -translate-x-1/2 z-[85] w-[min(92vw,420px)] rounded-2xl border border-amber-500/50 bg-gray-900/95 p-4 shadow-2xl backdrop-blur-sm"
            dir={dir}
            role="alertdialog"
            aria-label={incomingControlRequest.counterName}
          >
            <div className="flex items-start gap-3">
              <div className="h-9 w-9 rounded-xl bg-amber-500/20 flex items-center justify-center shrink-0">
                <Shield className="h-5 w-5 text-amber-400" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-white truncate">
                  {lang === 'ar'
                    ? `طلب استلام ${incomingControlRequest.counterName}`
                    : lang === 'fr'
                      ? `Demande de prise du guichet ${incomingControlRequest.counterName}`
                      : `Counter request: ${incomingControlRequest.counterName}`}
                </p>
                <p className="text-xs text-gray-300 mt-0.5">
                  {incomingControlRequest.requesterName}
                  {incomingControlRequest.message ? ` — ${incomingControlRequest.message}` : ''}
                </p>
                <div className="flex items-center gap-2 mt-3">
                  <Button
                    size="sm"
                    disabled={incomingDecisionLoading}
                    className="h-9 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white"
                    onClick={async () => {
                      setIncomingDecisionLoading(true);
                      try {
                        const res = await apiFetch(
                          `/api/agency/counters/requests/${encodeURIComponent(incomingControlRequest.requestId)}/approve`,
                          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agencyId }) },
                        );
                        if (res.ok) {
                          setIncomingControlRequest(null);
                          releaseLocalControl();
                          fetchCounters();
                          toast.success(t('counterControlGranted'));
                        } else {
                          toast.error(t('error'));
                        }
                      } catch {
                        toast.error(t('error'));
                      } finally {
                        setIncomingDecisionLoading(false);
                      }
                    }}
                  >
                    {lang === 'ar' ? 'موافقة' : lang === 'fr' ? 'Accepter' : 'Approve'}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={incomingDecisionLoading}
                    className="h-9 rounded-xl border-gray-600 text-gray-200 hover:bg-gray-800"
                    onClick={async () => {
                      setIncomingDecisionLoading(true);
                      try {
                        const res = await apiFetch(
                          `/api/agency/counters/requests/${encodeURIComponent(incomingControlRequest.requestId)}/reject`,
                          { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agencyId }) },
                        );
                        if (res.ok) {
                          setIncomingControlRequest(null);
                          toast.info(t('counterControlRejected'));
                        } else {
                          toast.error(t('error'));
                        }
                      } catch {
                        toast.error(t('error'));
                      } finally {
                        setIncomingDecisionLoading(false);
                      }
                    }}
                  >
                    {lang === 'ar' ? 'رفض' : lang === 'fr' ? 'Refuser' : 'Deny'}
                  </Button>
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
