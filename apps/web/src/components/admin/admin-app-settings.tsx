'use client';

/**
 * AdminAppSettings — rebuilt from scratch (Task 4-a), reorganized 0.6.147.
 *
 * The old 2400-line monolith is gone. This file is a thin shell: header
 * banner + AdminDeployStatus + a tab body, one file per tab under
 * components/admin/public-app/.
 *
 * 0.6.147 REORGANIZATION — the screen accreted 7 tabs over many upgrade
 * rounds; related functions now live TOGETHER in 5 workflow-ordered tabs:
 *
 *   1. Installers      — live disk tracker (storage-files, activate-file,
 *                        upload, per-file + batch download, AAB→APK convert)
 *   2. App Signing     — release keystore upload + server-side build
 *                        ("Build on server" lives here since 0.6.134)
 *   3. Versions        — AppVersion records CRUD + delta health + cleaner
 *   4. Release & Push  — update pusher + admin-edited update messages
 *                        (the two halves of publishing a release — used to
 *                        be two separate tabs)
 *   5. Insights        — install telemetry (devices) + API compatibility
 *                        gates (read-only diagnostics — used to be two tabs)
 *
 * CONTRACT: lazily imported by app/page.tsx as
 *   import('@/components/admin/admin-app-settings'), 'AdminAppSettings'
 * and rendered with NO props — the NAMED export below must keep this name.
 */

import { useEffect, useState } from 'react';
import { useLanguage } from '@/hooks/use-language';
import { apiFetch } from '@/lib/api-fetch';
import { AdminDeployStatus } from '@/components/admin/admin-deploy-status';
import { motion } from 'framer-motion';
import { Package, Shield, Server, KeyRound, CheckCircle2 } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { InstallersTab } from './public-app/installers-tab';
import { SigningTab } from './public-app/signing-tab';
import { VersionsTab } from './public-app/versions-tab';
import { PusherTab } from './public-app/pusher-tab';
import { DevicesTab } from './public-app/devices-tab';
import { CompatTab } from './public-app/compat-tab';
import { UpdateMessagesTab } from './public-app/update-messages-tab';
import { SectionHeading } from './public-app/section-heading';
import { platformIcon, platformLabel } from './public-app/shared';

interface ActiveVerSummary {
  platform: string;
  version: string;
}

export function AdminAppSettings() {
  const { t, lang } = useLanguage();
  const [activeVersions, setActiveVersions] = useState<ActiveVerSummary[]>([]);
  const [signingNode, setSigningNode] = useState<'oracle' | 'local' | null>(null);
  const [signingReady, setSigningReady] = useState<boolean>(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [actRes, signRes] = await Promise.all([
        apiFetch('/api/app-versions/public/active').catch(() => null),
        apiFetch('/api/app-signing').catch(() => null),
      ]);
      if (cancelled) return;
      if (actRes?.ok) {
        const d = await actRes.json().catch(() => null);
        if (d?.success && Array.isArray(d.versions)) {
          setActiveVersions(
            d.versions
              .filter((v: { platform?: string; version?: string }) => v?.platform && v?.version)
              .map((v: { platform: string; version: string }) => ({ platform: v.platform, version: v.version })),
          );
        }
      }
      if (signRes?.ok) {
        const s = await signRes.json().catch(() => null);
        if (s?.success) {
          setSigningNode(s.executionNode === 'oracle' ? 'oracle' : 'local');
          setSigningReady(Boolean(s.configured && s.keytoolAvailable));
        }
      }
    })();
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="p-4 lg:p-6 space-y-5">
      {/* ─── Header banner ─── */}
      <motion.div
        initial={{ opacity: 0, y: -10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="relative rounded-2xl overflow-hidden"
      >
        <div
          className="p-5 md:p-6 text-white"
          style={{
            background: 'linear-gradient(135deg, #d97706 0%, #ea580c 40%, #f59e0b 70%, #d97706 100%)',
            backgroundSize: '200% 200%',
            animation: 'gradient-flow-bar 6s ease-in-out infinite',
          }}
        >
          <div className="absolute inset-0 overflow-hidden">
            <div className="absolute -top-10 -end-10 w-40 h-40 rounded-full bg-white/10" />
            <div className="absolute -bottom-8 -start-8 w-32 h-32 rounded-full bg-white/5" />
          </div>
          <div className="relative flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h1 className="text-xl md:text-2xl font-bold text-white flex items-center gap-3">
                <span className="h-10 w-10 rounded-xl bg-white/20 backdrop-blur-sm flex items-center justify-center shrink-0">
                  <Package className="h-5 w-5 text-white" />
                </span>
                {t('publicAppsSettings')}
              </h1>
              <p className="text-xs md:text-sm text-amber-100 mt-1 ms-[52px]">
                {t('publicAppHeaderDesc')}
              </p>
            </div>
            <span className="shrink-0">
              <span className="inline-flex items-center gap-1 rounded-full bg-white/20 border border-white/30 backdrop-blur-sm text-xs px-3 py-1 max-sm:hidden">
                <Shield className="h-3 w-3 me-1" />
                {t('superAdmin')}
              </span>
            </span>
          </div>
        </div>
      </motion.div>

      {/* ─── Auto-deploy & watcher status ─── */}
      <AdminDeployStatus />

      {/* ─── Live Node Split & Published Versions Strip ─── */}
      <div className="grid grid-cols-1 lg:grid-cols-[1fr_auto] gap-3 rounded-xl border bg-card p-3.5 items-center">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-[11px] font-semibold text-muted-foreground shrink-0">
            {lang === 'ar' ? 'الإصدارات النشطة:' : lang === 'fr' ? 'Versions actives :' : 'Live versions:'}
          </span>
          {activeVersions.length === 0 ? (
            <span className="text-[11px] text-muted-foreground">—</span>
          ) : (
            activeVersions.map((av) => {
              const Icon = platformIcon(av.platform);
              return (
                <Badge key={av.platform} variant="secondary" className="gap-1 text-[11px] font-normal py-0.5">
                  <Icon className="h-3 w-3 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>{platformLabel(av.platform, lang)}</span>
                  <span className="font-mono font-semibold" dir="ltr">v{av.version}</span>
                </Badge>
              );
            })
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px] shrink-0">
          <Badge variant="outline" className="gap-1 py-0.5">
            <Server className="h-3 w-3 text-sky-600 dark:text-sky-400" />
            <span>{lang === 'ar' ? 'المثبتات: العقدة الوطنية' : lang === 'fr' ? 'Installateurs : nœud local' : 'Installers: Local Node'}</span>
          </Badge>
          {signingNode && (
            <Badge
              variant="outline"
              className={`gap-1 py-0.5 ${signingReady ? 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300' : 'border-amber-500/40 text-amber-700 dark:text-amber-300'}`}
            >
              {signingReady ? <CheckCircle2 className="h-3 w-3" /> : <KeyRound className="h-3 w-3" />}
              <span>
                {signingNode === 'oracle'
                  ? (lang === 'ar' ? 'التوقيع والـ JDK: أوراكل' : lang === 'fr' ? 'Signature & JDK : Oracle' : 'Signing & JDK: Oracle')
                  : (lang === 'ar' ? 'التوقيع والـ JDK: محلي' : lang === 'fr' ? 'Signature & JDK : local' : 'Signing & JDK: Local')}
              </span>
            </Badge>
          )}
        </div>
      </div>

      {/* ─── Tabs (0.6.147: 7 accreted tabs → 5 workflow-ordered tabs) ─── */}
      <Tabs defaultValue="installers" className="w-full">
        <div className="overflow-x-auto pb-1 -mx-1 px-1 custom-scrollbar">
          <TabsList className="inline-flex h-auto min-w-max gap-1 p-1">
            <TabsTrigger value="installers" className="text-xs sm:text-sm min-h-[36px] px-3 whitespace-nowrap">
              {t('publicAppTabInstallers')}
            </TabsTrigger>
            <TabsTrigger value="signing" className="text-xs sm:text-sm min-h-[36px] px-3 whitespace-nowrap">
              {t('publicAppTabSigningBuild')}
            </TabsTrigger>
            <TabsTrigger value="versions" className="text-xs sm:text-sm min-h-[36px] px-3 whitespace-nowrap">
              {t('publicAppTabVersions')}
            </TabsTrigger>
            <TabsTrigger value="release" className="text-xs sm:text-sm min-h-[36px] px-3 whitespace-nowrap">
              {t('publicAppTabRelease')}
            </TabsTrigger>
            <TabsTrigger value="insights" className="text-xs sm:text-sm min-h-[36px] px-3 whitespace-nowrap">
              {t('publicAppTabInsights')}
            </TabsTrigger>
          </TabsList>
        </div>

        <TabsContent value="installers" className="mt-3">
          <InstallersTab />
        </TabsContent>
        <TabsContent value="signing" className="mt-3">
          <SigningTab />
        </TabsContent>
        <TabsContent value="versions" className="mt-3">
          <VersionsTab />
        </TabsContent>
        {/* 0.6.147 — the two publishing halves merged into ONE workflow tab:
            push a release first, then edit what the update dialogs say. */}
        <TabsContent value="release" className="mt-3 space-y-5">
          <PusherTab />
          <SectionHeading title={t('publicAppTabUpdateMessages')} />
          <UpdateMessagesTab />
        </TabsContent>
        {/* 0.6.147 — read-only diagnostics merged: who runs what + API gates. */}
        <TabsContent value="insights" className="mt-3 space-y-5">
          <DevicesTab />
          <SectionHeading title={t('publicAppTabCompat')} />
          <CompatTab />
        </TabsContent>
      </Tabs>
    </div>
  );
}
