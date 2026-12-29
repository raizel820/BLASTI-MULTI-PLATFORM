'use client';

/**
 * CustomerReservation — 0.6.128 dedicated reservation page (user field
 * request: "redesign customer path and workflow for reservation").
 *
 * Opened from the redesigned research cards' "Reserve now" button (agency AND
 * branch cards — services/reservations are agency-level, so a branch booking
 * rides the parent agency's queue and the page shows the branch context).
 *
 * Flow (exactly per the user spec):
 *   1. A list of available services appears (price + duration + live waiting
 *      count). The customer picks one (auto-selected when there is exactly
 *      one).
 *   2. "Reservation now" is enabled — clicking it joins the CURRENT queue
 *      normally (today, no preferred time).
 *   3. "More settings" opens date+time selection. The selected time PINS the
 *      reservation as close as possible to that time (fixedTimeEnabled —
 *      queue-scheduler holds the ticket until its time arrives; walk-ins that
 *      joined after the booking can pass it, but they can never push it off
 *      the selected slot because call-next orders by queueNumber and the
 *      pinned ticket keeps the earlier number).
 *   4. The customer confirms via the reservation button (label switches to
 *      "confirm reservation" once settings are set).
 *
 * Endpoints: GET /api/agencies/:id (services with price/duration/waiting),
 * GET /api/queue/status?agencyId (accurate ETA range), POST /api/reservations
 * (the same proven join route the home dialog uses — reservedDate +
 * preferredTime + fixedTimeEnabled fields carry the scheduling).
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { apiFetch } from '@/lib/api-fetch';
import { toLocalDateString } from '@/lib/date-utils';
import { logQueue } from '@/lib/remote-logger';
import { toast } from 'sonner';
import {
  ArrowLeft, Briefcase, Building2, CalendarDays, CheckCircle2, Clock,
  Loader2, MapPin, SlidersHorizontal, TicketCheck, Users, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Calendar } from '@/components/ui/calendar';
import type { TranslationKeys } from '@/i18n';
import { getCardQueueStatus, getCardEtaRange } from './home/types';

/** Minimal shape of the GET /api/agencies/:id payload this page consumes. */
interface ReservationAgencyDetail {
  id: string;
  name: string;
  nameAr?: string | null;
  nameFr?: string | null;
  category: string;
  address?: string | null;
  customCode?: string;
  isQueueOpen: boolean;
  isPaused?: boolean;
  logoUrl?: string | null;
  workingHoursStart?: string | null;
  workingHoursEnd?: string | null;
  workingDays?: string | null;
  averageServiceTime?: number;
  activeQueueCount?: number;
  estimatedWaitRange?: { minMinutes: number; maxMinutes: number } | null;
  subscriptionStatus?: string | null;
  services: Array<{
    id: string;
    name: string;
    nameAr?: string | null;
    nameFr?: string | null;
    prefix?: string | null;
    price?: number | null;
    durationMinutes?: number | null;
    waitingCount?: number;
  }>;
}

export function CustomerReservation() {
  const { t, lang } = useLanguage();
  const user = useAppStore((s) => s.user);
  const reservationAgencyId = useAppStore((s) => s.reservationAgencyId);
  const reservationBranchName = useAppStore((s) => s.reservationBranchName);
  const setView = useAppStore((s) => s.setView);

  const [agency, setAgency] = useState<ReservationAgencyDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selectedServiceId, setSelectedServiceId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [selectedDate, setSelectedDate] = useState<Date | undefined>(undefined);
  const [preferredTime, setPreferredTime] = useState('');
  const [joining, setJoining] = useState(false);

  const localeTag = lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US';

  // ── Load the agency detail (+ accurate queue ETA in parallel) ───────────
  useEffect(() => {
    if (!reservationAgencyId) {
      setLoadError(true);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setLoadError(false);
    (async () => {
      try {
        const res = await apiFetch(`/api/agencies/${encodeURIComponent(reservationAgencyId)}`);
        const data = await res.json().catch(() => null);
        const detail = (data?.agency ?? data) as ReservationAgencyDetail | null;
        if (cancelled) return;
        if (!res.ok || !detail) {
          setLoadError(true);
          return;
        }
        setAgency(detail);
        // Auto-select when exactly one service is offered (the API also
        // auto-resolves this case server-side, but the UI should show it).
        const services = Array.isArray(detail.services) ? detail.services : [];
        if (services.length === 1) setSelectedServiceId(services[0].id);
        // Parallel: accurate ghost-filtered ETA range (silent — the card's
        // own estimate is the fallback).
        try {
          const qRes = await apiFetch(`/api/queue/status?agencyId=${encodeURIComponent(reservationAgencyId)}`);
          const qData = await qRes.json().catch(() => null);
          if (!cancelled && qRes.ok && qData?.estimatedWaitRange) {
            setAgency((prev) => prev
              ? { ...prev, estimatedWaitRange: qData.estimatedWaitRange, activeQueueCount: qData.totalWaiting ?? prev.activeQueueCount }
              : prev);
          }
        } catch { /* silent — estimate fallback is fine */ }
      } catch {
        if (!cancelled) setLoadError(true);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [reservationAgencyId]);

  const queueStatus = agency ? getCardQueueStatus({
    isQueueOpen: agency.isQueueOpen,
    isPaused: agency.isPaused ?? false,
    workingHoursStart: agency.workingHoursStart,
    workingHoursEnd: agency.workingHoursEnd,
    workingDays: agency.workingDays,
  }) : 'closed';
  const eta = agency
    ? getCardEtaRange({
      waitingCount: agency.activeQueueCount ?? 0,
      avgServiceTime: agency.averageServiceTime,
      estimatedWaitRange: agency.estimatedWaitRange ?? null,
    })
    : { min: 0, max: 0 };

  const services = useMemo(() => agency?.services ?? [], [agency]);
  const selectedService = services.find((s) => s.id === selectedServiceId) ?? null;
  const isActiveSub = (agency?.subscriptionStatus ?? 'ACTIVE') === 'ACTIVE';
  const needsServiceChoice = services.length > 1 && !selectedServiceId;
  const reserveEnabled = Boolean(agency) && isActiveSub && queueStatus === 'open' && !needsServiceChoice && !joining;

  // Scheduled settings are "set" once a preferred time or a non-today date
  // is chosen — the confirm button then books a PINNED reservation.
  const hasScheduleSettings = Boolean(preferredTime) || Boolean(selectedDate);
  // Today-only + past time → behaves like a normal join (the pinned slot
  // already passed); warn instead of silently surprising the customer.
  const isToday = (d: Date) => {
    const now = new Date();
    return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  };
  const timeInPastToday = useMemo(() => {
    if (!preferredTime || (selectedDate && !isToday(selectedDate))) return false;
    const [h, m] = preferredTime.split(':').map(Number);
    const now = new Date();
    return h * 60 + m <= now.getHours() * 60 + now.getMinutes();
  }, [preferredTime, selectedDate]);

  const performJoin = useCallback(async () => {
    if (!user?.id) {
      toast.error(t('loginRequired') as string);
      setView('login');
      return;
    }
    if (!agency) return;
    if (needsServiceChoice) {
      toast.error(t('selectServiceRequired'));
      return;
    }
    setJoining(true);
    try {
      const body: Record<string, string | boolean | number> = { userId: user.id, agencyId: agency.id };
      if (selectedServiceId) body.serviceId = selectedServiceId;
      if (selectedDate && !isToday(selectedDate)) {
        body.reservedDate = toLocalDateString(selectedDate);
      }
      if (preferredTime) {
        body.preferredTime = preferredTime;
        body.fixedTimeEnabled = true;
      }

      const res = await apiFetch('/api/reservations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.reservation) {
        try {
          const r = data.reservation;
          logQueue('ticket_created_online', `Online ticket created (${r.displayNumber || r.queueNumber || 'ticket'})`, {
            agencyId: agency.id,
            serviceId: selectedServiceId || undefined,
            ticketId: r.id,
            ticketNumber: r.displayNumber || r.queueNumber,
            source: 'online',
          });
        } catch { /* never block */ }
        toast.success(t('joinSuccess'));
        useAppStore.getState().setReservationTarget(null);
        setView('customer-queue');
      } else {
        try {
          logQueue('ticket_created_online', `Online join failed: ${data?.error || 'rejected'}`, {
            agencyId: agency.id,
            serviceId: selectedServiceId || undefined,
            source: 'online',
          }, 'error');
        } catch { /* never block */ }
        toast.error(String(data?.error || t('error')));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setJoining(false);
    }
  }, [user?.id, agency, needsServiceChoice, selectedServiceId, selectedDate, preferredTime, t, setView]);

  const clearSettings = () => {
    setSelectedDate(undefined);
    setPreferredTime('');
  };

  const agencyName = agency
    ? (lang === 'ar' && agency.nameAr ? agency.nameAr : lang === 'fr' && agency.nameFr ? agency.nameFr : agency.name)
    : '';

  // ── Empty / loading / error states ──────────────────────────────────────
  if (loading) {
    return (
      <div className="px-4 py-3 pb-24 flex items-center justify-center min-h-[60vh]">
        <Loader2 className="h-7 w-7 animate-spin text-emerald-600" aria-hidden="true" />
      </div>
    );
  }

  if (loadError || !agency) {
    return (
      <div className="px-4 py-3 pb-40">
        <div className="max-w-2xl mx-auto">
          <div className="flex items-center gap-2 mb-4">
            <button
              onClick={() => setView('customer-home')}
              className="h-9 w-9 rounded-xl flex items-center justify-center text-muted-foreground hover:bg-muted transition-colors flex-shrink-0"
              aria-label={t('back')}
            >
              <ArrowLeft className="h-[18px] w-[18px] rtl:rotate-180" />
            </button>
            <h1 className="text-lg font-bold text-foreground leading-tight">{t('reservationTitle')}</h1>
          </div>
          <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 p-6 text-center">
            <Building2 className="h-8 w-8 text-muted-foreground mx-auto mb-3" aria-hidden="true" />
            <p className="text-sm text-muted-foreground mb-4">{t('error')}</p>
            <Button variant="outline" onClick={() => setView('customer-home')} className="rounded-xl">
              {t('back')}
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 py-3 pb-40">
      <div className="max-w-2xl mx-auto space-y-4">
        {/* ── Header ── */}
        <div className="flex items-center gap-2">
          <button
            onClick={() => setView('customer-home')}
            className="h-9 w-9 rounded-xl flex items-center justify-center text-muted-foreground hover:bg-muted transition-colors flex-shrink-0"
            aria-label={t('back')}
          >
            <ArrowLeft className="h-[18px] w-[18px] rtl:rotate-180" />
          </button>
          <div className="h-9 w-9 rounded-xl bg-emerald-600 flex items-center justify-center shrink-0">
            <TicketCheck className="h-4 w-4 text-white" />
          </div>
          <div className="min-w-0">
            <h1 className="text-lg font-bold text-foreground leading-tight">{t('reservationTitle')}</h1>
            {reservationBranchName && (
              <p className="text-xs text-muted-foreground truncate">{reservationBranchName}</p>
            )}
          </div>
        </div>

        {/* ── Agency summary card ── */}
        <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 p-4">
          <div className="flex items-start gap-3">
            {agency.logoUrl ? (
              <img
                src={agency.logoUrl}
                alt={agencyName}
                className="h-12 w-12 rounded-xl object-cover border border-border flex-shrink-0"
              />
            ) : (
              <span className="h-12 w-12 rounded-xl bg-emerald-100 dark:bg-emerald-900/40 flex items-center justify-center flex-shrink-0">
                <Building2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
              </span>
            )}
            <div className="flex-1 min-w-0">
              <h2 className="text-[15px] font-bold text-foreground truncate leading-tight">{agencyName}</h2>
              <div className="flex items-center gap-2 mt-1 flex-wrap">
                <span className="flex items-center gap-1">
                  <span className={`h-2 w-2 rounded-full ${
                    queueStatus === 'open' ? 'bg-emerald-500' : queueStatus === 'paused' ? 'bg-yellow-500' : 'bg-red-500'
                  }`} />
                  <span className={`text-[11px] font-semibold ${
                    queueStatus === 'open'
                      ? 'text-emerald-600 dark:text-emerald-400'
                      : queueStatus === 'paused'
                        ? 'text-yellow-600 dark:text-yellow-400'
                        : 'text-red-600 dark:text-red-400'
                  }`}>
                    {agency.isPaused
                      ? t('paused')
                      : queueStatus === 'open'
                        ? t('openNow')
                        : queueStatus === 'closed' && agency.isQueueOpen
                          ? t('closedToday')
                          : t('closed')}
                  </span>
                </span>
                {queueStatus === 'open' && agency.workingHoursStart && agency.workingHoursEnd && (
                  <span className="text-[10px] text-muted-foreground flex items-center gap-0.5">
                    <Clock className="h-2.5 w-2.5" />
                    {agency.workingHoursStart}–{agency.workingHoursEnd}
                  </span>
                )}
              </div>
            </div>
          </div>
          {agency.address && (
            <p className="mt-2.5 text-xs text-muted-foreground flex items-start gap-1.5">
              <MapPin className="h-3.5 w-3.5 flex-shrink-0 mt-0.5" />
              <span className="line-clamp-2">{agency.address}</span>
            </p>
          )}
          <div className="mt-2.5 flex items-center gap-2 flex-wrap">
            {queueStatus === 'open' && (
              <span className="flex items-center gap-1 text-[10px] font-medium text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-900/20 rounded-full px-2 py-1">
                <Users className="h-3 w-3" />
                {(agency.activeQueueCount ?? 0)} {t('waiting')}
              </span>
            )}
            {queueStatus === 'open' && (
              <span className="flex items-center gap-1 text-[10px] text-teal-700 dark:text-teal-400 bg-teal-50 dark:bg-teal-900/20 rounded-full px-2 py-1">
                <Clock className="h-3 w-3" />
                {eta.min < eta.max
                  ? t('estWaitRange').replace('{min}', String(eta.min)).replace('{max}', String(eta.max))
                  : `~${eta.min} ${t('min')}`}
              </span>
            )}
            {agency.customCode && (
              <span className="text-[10px] text-muted-foreground bg-muted/60 rounded-full px-2 py-1 font-mono" dir="ltr">
                {agency.customCode}
              </span>
            )}
          </div>
          {reservationBranchName && (
            <p className="mt-2.5 text-[11px] text-violet-700 dark:text-violet-300 bg-violet-50 dark:bg-violet-900/20 rounded-xl px-3 py-2 border border-violet-200/60 dark:border-violet-800/40">
              {t('branchQueueNote').replace('{agency}', agencyName)}
            </p>
          )}
          {queueStatus !== 'open' && (
            <p className="mt-2.5 text-[11px] text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded-xl px-3 py-2">
              {t('closed')} — {agency.isPaused ? t('paused') : t('closed')}
            </p>
          )}
        </div>

        {/* ── Service list ── */}
        <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 p-4">
          <div className="flex items-center gap-2 mb-1">
            <Briefcase className="h-4 w-4 text-emerald-600" />
            <p className="text-sm font-medium text-foreground">{t('chooseServiceTitle')}</p>
          </div>
          <p className="text-xs text-muted-foreground mb-3">{t('chooseServiceDesc')}</p>
          {services.length === 0 ? (
            <p className="text-sm text-muted-foreground py-3 text-center">{t('selectService')}</p>
          ) : (
            <div className="space-y-1.5 max-h-72 overflow-y-auto custom-scrollbar" role="radiogroup" aria-label={t('chooseServiceTitle')}>
              {services.map((svc) => {
                const selected = selectedServiceId === svc.id;
                const svcName = lang === 'ar' && svc.nameAr ? svc.nameAr : lang === 'fr' && svc.nameFr ? svc.nameFr : svc.name;
                return (
                  <button
                    key={svc.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setSelectedServiceId(svc.id)}
                    className={`w-full flex items-center gap-2.5 p-3 rounded-xl border-2 text-start transition-colors ${
                      selected
                        ? 'border-emerald-500 bg-emerald-50/60 dark:bg-emerald-900/20'
                        : 'border-border hover:border-emerald-300 dark:hover:border-emerald-700'
                    }`}
                  >
                    {svc.prefix && (
                      <span className="h-8 w-8 rounded-lg bg-teal-50 dark:bg-teal-900/30 text-teal-700 dark:text-teal-300 text-xs font-black flex items-center justify-center flex-shrink-0" dir="ltr">
                        {svc.prefix}
                      </span>
                    )}
                    <span className="flex-1 min-w-0">
                      <span className="text-sm font-medium block truncate">{svcName}</span>
                      <span className="flex items-center gap-2 mt-0.5 flex-wrap">
                        {typeof svc.price === 'number' && svc.price > 0 && (
                          <span className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                            {svc.price.toLocaleString(localeTag)} {t('dzd')}
                          </span>
                        )}
                        {typeof svc.durationMinutes === 'number' && svc.durationMinutes > 0 && (
                          <span className="text-[10px] text-muted-foreground flex items-center gap-0.5">
                            <Clock className="h-2.5 w-2.5" />
                            ~{svc.durationMinutes} {t('min')}
                          </span>
                        )}
                        {typeof svc.waitingCount === 'number' && svc.waitingCount > 0 && (
                          <span className="text-[10px] text-emerald-600 dark:text-emerald-400 flex items-center gap-0.5">
                            <Users className="h-2.5 w-2.5" />
                            {svc.waitingCount} {t('waiting')}
                          </span>
                        )}
                      </span>
                    </span>
                    {selected && <CheckCircle2 className="h-4 w-4 text-emerald-600 flex-shrink-0" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* ── More settings (collapsible date + time panel) ── */}
        {settingsOpen && (
          <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 p-4">
            <div className="flex items-center justify-between mb-3">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="h-4 w-4 text-emerald-600" />
                <p className="text-sm font-medium text-foreground">{t('moreSettings')}</p>
              </div>
              {(selectedDate || preferredTime) && (
                <button
                  onClick={clearSettings}
                  className="text-xs text-muted-foreground hover:text-foreground transition-colors flex items-center gap-1"
                >
                  <X className="h-3.5 w-3.5" />
                  {t('clearSearch')}
                </button>
              )}
            </div>
            <p className="text-sm text-muted-foreground mb-3">{t('selectDate')}</p>
            <div className="flex justify-center">
              <Calendar
                mode="single"
                selected={selectedDate}
                onSelect={setSelectedDate}
                disabled={(date) => date < new Date(new Date().setHours(0, 0, 0, 0))}
                className="rounded-xl border w-full max-w-[300px] sm:max-w-none"
              />
            </div>
            {/* Quick date buttons */}
            <div className="flex gap-2 mt-3 justify-center">
              <Button variant="outline" size="sm" className="rounded-lg h-9" onClick={() => setSelectedDate(undefined)}>
                {t('today')}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="rounded-lg h-9"
                onClick={() => {
                  const tomorrow = new Date();
                  tomorrow.setDate(tomorrow.getDate() + 1);
                  setSelectedDate(tomorrow);
                }}
              >
                {t('tomorrow')}
              </Button>
            </div>
            {selectedDate && (
              <p className="mt-3 text-center text-sm text-emerald-600 dark:text-emerald-400 font-medium">
                {t('reservedFor')} {selectedDate.toLocaleDateString(localeTag, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}
              </p>
            )}

            {/* Preferred time */}
            <div className="mt-4 pt-4 border-t border-border">
              <p className="text-sm font-medium text-foreground">{t('preferredTime')}</p>
              <p className="text-xs text-muted-foreground mb-2.5">{t('preferredTimeDesc')}</p>
              <div className="flex items-center gap-3">
                <input
                  type="time"
                  value={preferredTime}
                  onChange={(e) => setPreferredTime(e.target.value)}
                  className="h-10 px-3 rounded-xl border border-border bg-background text-sm focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-500 outline-none transition-colors"
                  dir="ltr"
                  aria-label={t('preferredTime')}
                />
                {preferredTime && (
                  <button
                    onClick={() => setPreferredTime('')}
                    className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                    aria-label={t('clearSearch')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Time-pinning semantics note (user requirement: the selected
                time always places the reservation as close as possible to it;
                new reservations may pass it but never push it off the slot). */}
            {hasScheduleSettings && (
              <p className="mt-3 text-[11px] text-teal-700 dark:text-teal-300 bg-teal-50 dark:bg-teal-900/20 rounded-xl px-3 py-2 border border-teal-200/60 dark:border-teal-800/40">
                <CalendarDays className="h-3 w-3 inline me-1 -mt-0.5" aria-hidden="true" />
                {t('reservationPinNote')}
              </p>
            )}
            {timeInPastToday && (
              <p className="mt-2 text-[11px] text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-900/20 rounded-xl px-3 py-2">
                {t('timeInPastNote')}
              </p>
            )}
          </div>
        )}
      </div>

      {/* ── Sticky action bar: reservation-now / confirm + more settings ── */}
      <div className="fixed bottom-[calc(4rem+env(safe-area-inset-bottom,0px))] md:bottom-0 inset-x-0 z-30 border-t border-border bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/85 px-4 py-3">
        <div className="max-w-2xl mx-auto space-y-2">
          {hasScheduleSettings && (
            <p className="text-[11px] text-muted-foreground text-center truncate">
              <CheckCircle2 className="h-3 w-3 inline me-1 -mt-0.5 text-emerald-600" aria-hidden="true" />
              {selectedService ? (lang === 'ar' && selectedService.nameAr ? selectedService.nameAr : lang === 'fr' && selectedService.nameFr ? selectedService.nameFr : selectedService.name) : ''}
              {selectedDate ? ` · ${selectedDate.toLocaleDateString(localeTag, { month: 'short', day: 'numeric' })}` : ''}
              {preferredTime ? ` · ${preferredTime}` : ''}
            </p>
          )}
          <div className="flex items-center gap-2">
            <Button
              onClick={performJoin}
              disabled={!reserveEnabled || timeInPastToday}
              className="flex-1 h-11 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white font-bold"
            >
              {joining ? <Loader2 className="h-4 w-4 animate-spin me-2" aria-hidden="true" /> : <ZapJoinIcon />}
              {!isActiveSub
                ? t('inactiveAgency')
                : queueStatus !== 'open'
                  ? t('closed')
                  : hasScheduleSettings && !timeInPastToday
                    ? t('reserveScheduled')
                    : t('reserveNow')}
            </Button>
            <Button
              onClick={() => setSettingsOpen((v) => !v)}
              variant="outline"
              className="h-11 rounded-xl flex-shrink-0"
              aria-expanded={settingsOpen}
            >
              <SlidersHorizontal className="h-4 w-4 me-1.5" aria-hidden="true" />
              {t('moreSettings')}
            </Button>
          </div>
          {!hasScheduleSettings && (
            <p className="text-[10px] text-muted-foreground text-center">{t('noTimeNote')}</p>
          )}
        </div>
      </div>
    </div>
  );
}

/** Small inline Zap icon (kept local to avoid an extra import row). */
function ZapJoinIcon() {
  return (
    <svg className="h-4 w-4 me-2" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
    </svg>
  );
}
