'use client';
/**
 * AdminPdpDashboardCard (0.7.02) — compact Personal Data Protection status
 * card surfaced DIRECTLY on the admin dashboard. The toggle itself lives in
 * Admin → Legal & Agreements → Privacy tab; this card makes it findable from
 * the very first screen (the user-reported discoverability issue) with a
 * one-click jump to the management surface.
 */
import { useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ShieldCheck, ShieldOff, ChevronRight } from 'lucide-react';

export function AdminPdpDashboardCard() {
  const setView = useAppStore((s) => s.setView);
  const { t } = useLanguage();
  const [enabled, setEnabled] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch('/api/pdp-mode/admin');
        if (!cancelled && res.ok) {
          const data = await res.json();
          if (data?.success) setEnabled(Boolean(data.enabled));
        }
      } catch { /* card stays neutral on failure */ }
    })();
    return () => { cancelled = true; };
  }, []);

  const active = enabled === true;

  return (
    <Card
      className={`border transition-colors ${active ? 'border-teal-300 bg-teal-50/60 dark:border-teal-700 dark:bg-teal-950/30' : 'border-border'}`}
      aria-label={t('pdpModeTitle')}
    >
      <CardContent className="p-4 flex flex-col sm:flex-row items-start sm:items-center gap-3">
        <div
          className={`h-10 w-10 shrink-0 rounded-xl flex items-center justify-center ${
            active ? 'bg-teal-600 text-white' : 'bg-muted text-muted-foreground'
          }`}
        >
          {active ? <ShieldCheck className="h-5 w-5" /> : <ShieldOff className="h-5 w-5" />}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold leading-tight">{t('pdpModeTitle')}</p>
            {enabled !== null && (
              <Badge
                variant="outline"
                className={`text-[10px] font-medium ${
                  active
                    ? 'border-teal-300 text-teal-700 dark:border-teal-700 dark:text-teal-400'
                    : 'text-muted-foreground'
                }`}
              >
                {active ? t('pdpModeActiveBadge') : t('pdpModeInactive')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground mt-1 leading-5">{t('pdpDashboardCardDesc')}</p>
        </div>
        <Button
          size="sm"
          variant={active ? 'default' : 'outline'}
          className="h-9 shrink-0 gap-1.5"
          onClick={() => setView('admin-legal')}
        >
          {t('pdpDashboardManage')}
          <ChevronRight className="h-4 w-4" />
        </Button>
      </CardContent>
    </Card>
  );
}
