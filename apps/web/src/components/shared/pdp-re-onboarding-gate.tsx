'use client';

/**
 * PdpReOnboardingGate — 0.7.00 (Law 18-07/25-11 re-onboarding).
 *
 * When the platform Personal Data Protection Mode has been DISABLED (a
 * disable epoch exists), every user must:
 *   1. consent to the NORMAL-mode terms (server-recorded proof via
 *      POST /api/pdp-mode/consent), then
 *   2. complete the profile fields the mode had suppressed (customers created
 *      under the mode carry no name/email/phone; agency accounts carry no
 *      owner personal data).
 *
 * Server-side state: User.pdpConsentAt vs platform.pdp.disableEpoch. The
 * gate renders inside the authed shell and nags (dismissible with "Later"
 * for the current session) until the consent lands; the missing-info step
 * points to the per-role profile editor where the data is completed.
 */
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { ShieldCheck, UserCog } from 'lucide-react';

type Phase = 'idle' | 'consent' | 'complete-info' | 'done';

const DISMISS_KEY = 'blasti_pdp_reonboard_dismissed_epoch';

export function PdpReOnboardingGate() {
  const { t } = useLanguage();
  const user = useAppStore((s) => s.user);
  const isAuthenticated = useAppStore((s) => s.isAuthenticated);
  const setView = useAppStore((s) => s.setView);
  const [phase, setPhase] = useState<Phase>('idle');
  const [busy, setBusy] = useState(false);

  const loadGate = useCallback(async () => {
    if (!isAuthenticated || !user) {
      setPhase('idle');
      return;
    }
    try {
      const res = await apiFetch('/api/pdp-mode');
      const data = await res.json();
      if (!data?.success || !data.disableEpoch) {
        setPhase('idle');
        return;
      }
      // Dismissed for this epoch? (session-scoped so a reload re-asks)
      if (sessionStorage.getItem(DISMISS_KEY) === String(data.disableEpoch)) {
        setPhase('idle');
        return;
      }
      setPhase('consent');
    } catch {
      setPhase('idle');
    }
  }, [isAuthenticated, user]);

  useEffect(() => { void loadGate(); }, [loadGate]);

  const acceptConsent = async () => {
    setBusy(true);
    try {
      const res = await apiFetch('/api/pdp-mode/consent', { method: 'POST' });
      const data = await res.json();
      if (data?.success) {
        // Missing personal info? (accounts created under the mode carry the
        // neutral placeholder / no email) → offer the profile editor next.
        const needsInfo = user?.role === 'CUSTOMER'
          ? (!user.email || user.fullName === 'Customer')
          : (user?.role === 'AGENCY_OWNER' && !user.email);
        setPhase(needsInfo ? 'complete-info' : 'done');
      } else {
        toast.error(data?.error || 'Operation failed');
      }
    } catch {
      toast.error('Network error');
    } finally {
      setBusy(false);
    }
  };

  const dismiss = () => {
    void (async () => {
      try {
        const res = await apiFetch('/api/pdp-mode');
        const data = await res.json();
        if (data?.disableEpoch) sessionStorage.setItem(DISMISS_KEY, String(data.disableEpoch));
      } catch { /* ignore */ }
    })();
    setPhase('idle');
  };

  if (phase === 'idle' || phase === 'done') return null;

  const openProfile = () => {
    dismiss();
    // 0.7.02 — fix: the customer profile view is 'customer-profile' in the
    // view registry ('profile-customer' never existed and failed type-check).
    if (user?.role === 'CUSTOMER') setView('customer-profile');
    else setView('agency-settings');
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) dismiss(); }}>
      <DialogContent className="max-w-md">
        {phase === 'consent' ? (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <ShieldCheck className="h-5 w-5 text-emerald-600" />
                {t('pdpReOnboardTitle')}
              </DialogTitle>
              <DialogDescription className="text-xs leading-6 pt-1">
                {t('pdpReOnboardBody')}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="gap-2">
              <Button variant="outline" size="sm" onClick={dismiss}>{t('pdpReOnboardLater')}</Button>
              <Button size="sm" onClick={acceptConsent} disabled={busy}>
                {t('pdpReOnboardAccept')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <UserCog className="h-5 w-5 text-emerald-600" />
                {t('pdpReOnboardCompleteTitle')}
              </DialogTitle>
              <DialogDescription className="text-xs leading-6 pt-1">
                {t('pdpReOnboardCompleteBody')}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter className="gap-2">
              <Button variant="outline" size="sm" onClick={dismiss}>{t('pdpReOnboardLater')}</Button>
              <Button size="sm" onClick={openProfile}>{t('pdpReOnboardGoProfile')}</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
