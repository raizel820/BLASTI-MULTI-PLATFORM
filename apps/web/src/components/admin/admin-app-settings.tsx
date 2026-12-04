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

import { useLanguage } from '@/hooks/use-language';
import { AdminDeployStatus } from '@/components/admin/admin-deploy-status';
import { motion } from 'framer-motion';
import { Package, Shield } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { InstallersTab } from './public-app/installers-tab';
import { SigningTab } from './public-app/signing-tab';
import { VersionsTab } from './public-app/versions-tab';
import { PusherTab } from './public-app/pusher-tab';
import { DevicesTab } from './public-app/devices-tab';
import { CompatTab } from './public-app/compat-tab';
import { UpdateMessagesTab } from './public-app/update-messages-tab';
import { SectionHeading } from './public-app/section-heading';

export function AdminAppSettings() {
  const { t } = useLanguage();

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

      {/* ─── Tabs (0.6.147: 7 accreted tabs → 5 workflow-ordered tabs) ─── */}
      <Tabs defaultValue="installers" className="w-full">
        <TabsList className="w-full sm:w-auto sm:flex-wrap h-auto flex-wrap p-1">
          <TabsTrigger value="installers" className="text-xs sm:text-sm min-h-[36px] px-3">
            {t('publicAppTabInstallers')}
          </TabsTrigger>
          <TabsTrigger value="signing" className="text-xs sm:text-sm min-h-[36px] px-3">
            {t('publicAppTabSigningBuild')}
          </TabsTrigger>
          <TabsTrigger value="versions" className="text-xs sm:text-sm min-h-[36px] px-3">
            {t('publicAppTabVersions')}
          </TabsTrigger>
          <TabsTrigger value="release" className="text-xs sm:text-sm min-h-[36px] px-3">
            {t('publicAppTabRelease')}
          </TabsTrigger>
          <TabsTrigger value="insights" className="text-xs sm:text-sm min-h-[36px] px-3">
            {t('publicAppTabInsights')}
          </TabsTrigger>
        </TabsList>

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
