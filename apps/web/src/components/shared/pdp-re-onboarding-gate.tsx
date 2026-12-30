'use client';

/**
 * PdpReOnboardingGate — 0.7.00 re-onboarding, REBUILT in 0.7.13.
 *
 * When the platform Personal Data Protection Mode has been DISABLED (a
 * disable epoch exists and the mode is off), every account must:
 *   1. consent to the NORMAL-mode terms (server-recorded proof via
 *      POST /api/pdp-mode/consent), then
 *   2. complete the profile fields the mode had suppressed — computed
 *      SERVER-SIDE by GET /api/pdp-mode/re-onboarding per account type and
 *      the platform verification settings (real full name for accounts the
 *      mode created without one; email and/or phone), with the newly added
 *      contacts CONFIRMED per the settings (OTP when verification.mode
 *      mandates the channel).
 *
 * The missing-info step is now a FULL INLINE FORM + OTP confirmation inside
 * this dialog (it used to only point at the profile editor, which left the
 * gate nagging forever without ever completing the data).
 *
 * 0.7.13 — the SUPER_ADMIN account (the app owner) is EXEMPT: the gate never
 * renders for it (client short-circuit) and every server endpoint of the
 * flow reports exempt/refuses for it. No consent notices, no data prompts.
 *
 * Server-side state: User.pdpConsentAt vs platform.pdp.disableEpoch.
 * Dismissible with "Later" for the current session (a reload re-asks).
 */
import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useAppStore } from '@/store/use-app-store';
import { adoptLocalLanguagePreference, useLanguage } from '@/hooks/use-language';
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
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ShieldCheck, UserCog, Loader2, Mail, Phone, CheckCircle2 } from 'lucide-react';

type Phase = 'idle' | 'consent' | 'complete-info' | 'verify' | 'done';

interface GateInfo {
  pending: boolean;
  anonymous: boolean;
  missingFields: string[];
  requireVerify: { email: boolean; phone: boolean };
}

interface StagedChannel {
  maskedTarget: string;
  devCode?: string;
  devBypass?: boolean;
}

const DISMISS_KEY = 'blasti_pdp_reonboard_dismissed_epoch';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function PdpReOnboardingGate() {
  // Disabled: National Node operates locally without anonymous PDP mode.
  return null;
  const { t } = useLanguage();
  const user = useAppStore((s) => s.user);
  const isAuthenticated = useAppStore((s) => s.isAuthenticated);
  const setUser = useAppStore((s) => s.setUser);
  const [phase, setPhase] = useState<Phase>('idle');
  const [busy, setBusy] = useState(false);
  const [gate, setGate] = useState<GateInfo | null>(null);
  // complete-info form values
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  // verify phase — staged channels awaiting their OTP
  const [staged, setStaged] = useState<{ email?: StagedChannel; phone?: StagedChannel }>({});
  const [emailCode, setEmailCode] = useState('');
  const [phoneCode, setPhoneCode] = useState('');

  const isSuperAdmin = user?.role === 'SUPER_ADMIN';

  const loadGate = useCallback(async (afterConsent = false): Promise<void> => {
    if (!isAuthenticated || !user || user.role === 'SUPER_ADMIN') {
      setPhase('idle');
      return;
    }
    try {
      const res = await apiFetch('/api/pdp-mode/re-onboarding');
      const data = await res.json();
      if (!data?.success || data.exempt || !data.engaged) {
        setPhase('idle');
        return;
      }
      // Dismissed for this epoch? (session-scoped so a reload re-asks)
      if (!afterConsent && data.disableEpoch &&
          sessionStorage.getItem(DISMISS_KEY) === String(data.disableEpoch)) {
        setPhase('idle');
        return;
      }
      const info: GateInfo = {
        pending: !!data.pending,
        anonymous: !!data.anonymous,
        missingFields: (data.missingFields ?? []) as string[],
        requireVerify: data.requireVerify ?? { email: true, phone: true },
      };
      setGate(info);
      if (afterConsent) {
        // Consent just landed → straight to the missing-info form (or done).
        setPhase(info.missingFields.length > 0 ? 'complete-info' : 'done');
        return;
      }
      if (info.pending) setPhase('consent');
      else setPhase(info.missingFields.length > 0 ? 'complete-info' : 'idle');
    } catch {
      setPhase('idle');
    }
  }, [isAuthenticated, user]);

  useEffect(() => { void loadGate(); }, [loadGate]);

  // Pre-fill the name field: accounts created under the mode carry the
  // owner-chosen USERNAME as fullName — a real name is what's missing.
  useEffect(() => {
    if (phase === 'complete-info' && gate?.anonymous && !fullName) {
      setFullName(user?.username ?? '');
    }
  }, [phase, gate?.anonymous, fullName, user?.username]);

  const acceptConsent = async () => {
    setBusy(true);
    try {
      const res = await apiFetch('/api/pdp-mode/consent', { method: 'POST' });
      const data = await res.json();
      if (data?.success) {
        await loadGate(true);
      } else {
        toast.error(data?.error || 'Operation failed');
      }
    } catch {
      toast.error('Network error');
    } finally {
      setBusy(false);
    }
  };

  const submitInfo = async () => {
    if (!gate) return;
    // Client-side guard rails (the server re-validates everything).
    const wantName = gate.missingFields.includes('fullName');
    const wantEmail = gate.missingFields.includes('email');
    const wantPhone = gate.missingFields.includes('phoneNumber');
    if (wantName && fullName.trim().length < 2) {
      toast.error(t('fieldRequired' as never));
      return;
    }
    if (wantEmail && !EMAIL_RE.test(email.trim())) {
      toast.error(t('invalidEmail' as never));
      return;
    }
    if (wantPhone && phone.trim().length < 9) {
      toast.error(t('fieldRequired' as never));
      return;
    }
    setBusy(true);
    try {
      const body: Record<string, string> = {};
      if (wantName) body.fullName = fullName.trim();
      if (wantEmail) body.email = email.trim();
      if (wantPhone) body.phoneNumber = phone.trim();
      const res = await apiFetch('/api/pdp-mode/complete-profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        timeout: 30000,
      });
      const data = await res.json();
      if (!data?.success) {
        toast.error(data?.error || 'Operation failed');
        if (data?.retryAfterSeconds) toast.info(`${data.retryAfterSeconds}s`);
        return;
      }
      // A channel whose OTP could not be delivered (provider down, cooldown)
      // is reported but never blocks the channels that DID stage — the user
      // can re-submit later for the failed one.
      if (data.issueErrors) {
        for (const ch of Object.keys(data.issueErrors)) {
          const e = data.issueErrors[ch];
          toast.error(`${ch === 'email' ? t('pdpOnboardEmailLabel') : t('pdpOnboardPhoneLabel')}: ${e?.error || 'OTP failed'}`);
        }
      }
      if (data.requiresVerification) {
        const next: { email?: StagedChannel; phone?: StagedChannel } = {};
        if (data.staged?.email) {
          next.email = {
            maskedTarget: data.targets?.email ?? '',
            devBypass: !!data.issued?.email?.devBypass,
            devCode: data.issued?.email?.devCode,
          };
        }
        if (data.staged?.phone) {
          next.phone = {
            maskedTarget: data.targets?.phone ?? '',
            devBypass: !!data.issued?.phone?.devBypass,
            devCode: data.issued?.phone?.devCode,
          };
        }
        setStaged(next);
        setPhase('verify');
        return;
      }
      // No OTP mandated → the response carries the fresh user row.
      if (data.user) setUser(adoptLocalLanguagePreference(data.user));
      setPhase('done');
    } catch {
      toast.error('Network error');
    } finally {
      setBusy(false);
    }
  };

  const confirmChannel = async (channel: 'email' | 'phone') => {
    const code = channel === 'email' ? emailCode.trim() : phoneCode.trim();
    if (!code) return;
    setBusy(true);
    try {
      const res = await apiFetch('/api/pdp-mode/complete-profile/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel, code }),
        timeout: 30000,
      });
      const data = await res.json();
      if (!data?.success) {
        toast.error(data?.error || 'Invalid code');
        return;
      }
      // Clear the confirmed channel; when nothing is staged anymore the flow
      // is done — the response's fresh user row refreshes the app state.
      setStaged((prev) => {
        const next = { ...prev };
        delete next[channel];
        return next;
      });
      if (channel === 'email') setEmailCode('');
      else setPhoneCode('');
      if (data.user) setUser(adoptLocalLanguagePreference(data.user));
      if (data.done) setPhase('done');
    } catch {
      toast.error('Network error');
    } finally {
      setBusy(false);
    }
  };

  const resendCodes = async () => {
    // Re-posting the SAME completion re-issues the OTPs for the staged
    // channels (issueVerification invalidates the previous codes; its own
    // cooldown/rate limits guard abuse).
    await submitInfo();
    setPhase('verify');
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

  // The app-owner account is exempt — never render anything for it.
  if (isSuperAdmin) return null;
  if (phase === 'idle' || phase === 'done') return null;

  const nameInput = gate?.missingFields.includes('fullName');
  const emailInput = gate?.missingFields.includes('email');
  const phoneInput = gate?.missingFields.includes('phoneNumber');

  return (
    <Dialog open onOpenChange={(open) => { if (!open && phase !== 'verify') dismiss(); }}>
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
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : t('pdpReOnboardAccept')}
              </Button>
            </DialogFooter>
          </>
        ) : phase === 'complete-info' ? (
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
            <div className="space-y-3 py-1">
              {nameInput && (
                <div className="space-y-1.5">
                  <Label htmlFor="pdp-onboard-name" className="text-xs font-semibold">{t('pdpOnboardFullNameLabel')}</Label>
                  <Input
                    id="pdp-onboard-name"
                    value={fullName}
                    onChange={(e) => setFullName(e.target.value)}
                    placeholder={t('pdpOnboardFullNamePlaceholder')}
                    maxLength={100}
                  />
                  <p className="text-[11px] text-muted-foreground">{t('pdpOnboardFullNameHint')}</p>
                </div>
              )}
              {emailInput && (
                <div className="space-y-1.5">
                  <Label htmlFor="pdp-onboard-email" className="text-xs font-semibold">
                    <Mail className="me-1 inline h-3.5 w-3.5" />{t('pdpOnboardEmailLabel')}
                  </Label>
                  <Input
                    id="pdp-onboard-email"
                    type="email"
                    dir="ltr"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="name@example.com"
                    maxLength={200}
                  />
                </div>
              )}
              {phoneInput && (
                <div className="space-y-1.5">
                  <Label htmlFor="pdp-onboard-phone" className="text-xs font-semibold">
                    <Phone className="me-1 inline h-3.5 w-3.5" />{t('pdpOnboardPhoneLabel')}
                  </Label>
                  <Input
                    id="pdp-onboard-phone"
                    type="tel"
                    dir="ltr"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                    placeholder="0555123456"
                    maxLength={20}
                  />
                </div>
              )}
            </div>
            <DialogFooter className="gap-2">
              <Button variant="outline" size="sm" onClick={dismiss}>{t('pdpReOnboardLater')}</Button>
              <Button size="sm" onClick={submitInfo} disabled={busy}>
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : t('pdpOnboardSubmit')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <Mail className="h-5 w-5 text-emerald-600" />
                {t('pdpOnboardVerifyTitle')}
              </DialogTitle>
              <DialogDescription className="text-xs leading-6 pt-1">
                {t('pdpOnboardVerifyBody')}
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3 py-1">
              {staged.email && (
                <div className="space-y-1.5">
                  <Label htmlFor="pdp-onboard-email-code" className="text-xs font-semibold">
                    {t('pdpOnboardCodeFor', { target: staged.email.maskedTarget })}
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      id="pdp-onboard-email-code"
                      inputMode="numeric"
                      dir="ltr"
                      value={emailCode}
                      onChange={(e) => setEmailCode(e.target.value)}
                      placeholder="••••••"
                      maxLength={12}
                      className="flex-1"
                    />
                    <Button size="sm" variant="outline" onClick={() => confirmChannel('email')} disabled={busy || !emailCode.trim()}>
                      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                    </Button>
                  </div>
                  {staged.email.devBypass && staged.email.devCode && (
                    <p dir="ltr" className="text-[11px] text-muted-foreground">dev code: {staged.email.devCode}</p>
                  )}
                </div>
              )}
              {staged.phone && (
                <div className="space-y-1.5">
                  <Label htmlFor="pdp-onboard-phone-code" className="text-xs font-semibold">
                    {t('pdpOnboardCodeFor', { target: staged.phone.maskedTarget })}
                  </Label>
                  <div className="flex gap-2">
                    <Input
                      id="pdp-onboard-phone-code"
                      inputMode="numeric"
                      dir="ltr"
                      value={phoneCode}
                      onChange={(e) => setPhoneCode(e.target.value)}
                      placeholder="••••••"
                      maxLength={12}
                      className="flex-1"
                    />
                    <Button size="sm" variant="outline" onClick={() => confirmChannel('phone')} disabled={busy || !phoneCode.trim()}>
                      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                    </Button>
                  </div>
                  {staged.phone.devBypass && staged.phone.devCode && (
                    <p dir="ltr" className="text-[11px] text-muted-foreground">dev code: {staged.phone.devCode}</p>
                  )}
                </div>
              )}
            </div>
            <DialogFooter className="gap-2">
              <Button variant="ghost" size="sm" onClick={resendCodes} disabled={busy}>{t('pdpOnboardResend')}</Button>
              <Button variant="outline" size="sm" onClick={dismiss} disabled={busy}>{t('pdpReOnboardLater')}</Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
