'use client';

/**
 * BLASTI App Update Manager — delivers pushed/checked updates inside BOTH
 * native shells (Public App Settings rebuild).
 *
 *   • OPTIONAL update → dismissable dialog: "Update now" starts the in-app
 *     download (desktop streams the NSIS installer with progress; Android
 *     uses the system DownloadManager) and "Update later" postpones — every
 *     manual-check button (sidebar / More sheet / settings) then reads
 *     "Update now" until the version ships or a newer one arrives.
 *   • MANDATORY update → FULL-SCREEN blocking gate: the app cannot be used
 *     until the update is downloaded AND installed. No close button, no
 *     backdrop escape.
 *
 * Also feeds pushed `update:available` IPC payloads (device-telemetry
 * check-ins) into the shared update store, re-checks when the app returns
 * to the foreground (a completed Android install lands this way), and runs
 * one update check per app opening.
 */

import { useEffect } from 'react';
import { useLanguage } from '@/hooks/use-language';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { useResumeRefresh } from '@/lib/resume-refresh';
// 0.7.21 — module-scope translation for runManualUpdateCheck: the helper lives
// OUTSIDE the component, so the hook's `t` was never in scope there and every
// failed / server-only / up-to-date manual check toast crashed with a
// ReferenceError instead of showing its message. The i18n module exports the
// same dictionary as a plain function t(key, lang) — used here.
import { t as translate } from '@/i18n';
// 0.6.171 — play edition (Google Play AAB): server push/delta updates are
// excluded by policy — the store channel owns updates there.
import { SERVER_APP_UPDATES_ENABLED } from '@/lib/app-edition';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Download, FolderOpen, Loader2, RefreshCw, ShieldAlert, Sparkles } from 'lucide-react';
import {
  manualUpdateCheck,
  useAppUpdateStore,
} from '@/store/use-app-update-store';

interface CapacitorAppPlugin {
  addListener?: (event: string, cb: (state: { isActive: boolean }) => void) => Promise<{ remove: () => void }> | { remove: () => void };
}

function formatSize(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  const mb = bytes / (1024 * 1024);
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function AppUpdateManager() {
  const { t, lang } = useLanguage();
  const status = useAppUpdateStore((s) => s.status);
  const info = useAppUpdateStore((s) => s.info);
  const progress = useAppUpdateStore((s) => s.progress);
  const error = useAppUpdateStore((s) => s.error);
  const needsInstallPermission = useAppUpdateStore((s) => s.needsInstallPermission);
  const postponedVersion = useAppUpdateStore((s) => s.postponedVersion);
  const dialogRequested = useAppUpdateStore((s) => s.dialogRequested);
  const startDownload = useAppUpdateStore((s) => s.startDownload);
  const install = useAppUpdateStore((s) => s.install);
  const manualInstallAvailable = useAppUpdateStore((s) => s.manualInstallAvailable);
  const openInstallerManually = useAppUpdateStore((s) => s.openInstallerManually);
  const postpone = useAppUpdateStore((s) => s.postpone);
  const closeDialog = useAppUpdateStore((s) => s.closeDialog);
  const applyProgress = useAppUpdateStore((s) => s.applyProgress);
  const ingestPushPayload = useAppUpdateStore((s) => s.ingestPushPayload);
  const check = useAppUpdateStore((s) => s.check);
  const resetNeedsPermission = useAppUpdateStore((s) => s.resetNeedsPermission);

  // ── Wiring: IPC events + startup check + Capacitor resume listener ────────
  useEffect(() => {
    // 0.6.171 — play edition: no update IPC listeners, no startup check, no
    // resume re-check. The whole manager renders null below.
    if (!SERVER_APP_UPDATES_ENABLED) return () => {};
    const w = window as unknown as {
      electronAPI?: {
        onUpdateAvailable?: (cb: (raw: unknown) => void) => void;
        onUpdateProgress?: (cb: (raw: unknown) => void) => () => void;
        onUpdateInstallFailed?: (cb: (raw: { error: string }) => void) => void;
        sendNotification?: (title: string, body: string) => void;
      };
      Capacitor?: { Plugins?: Record<string, CapacitorAppPlugin | undefined> };
    };

    // Pushed updates from device-telemetry check-ins (desktop).
    const unsubProgress = w.electronAPI?.onUpdateProgress?.((raw) => applyProgress(raw as Parameters<typeof applyProgress>[0]));
    // 0.6.30 install fix — the NSIS launcher failed on every leg; the app did
    // NOT quit. Tell the user + arm the manual "open installer" fallback.
    if (w.electronAPI?.onUpdateInstallFailed) {
      w.electronAPI.onUpdateInstallFailed((raw) => {
        // 0.6.52 — mirror the failure into the console so the remote logger
        // carries it; the main process's update-diag.log holds the leg detail.
        console.warn(`[update:install-failed] every installer launcher leg failed | error=${raw?.error || 'unknown'}`);
        toast.error(t('updateInstallFailedManual'), { duration: 9000 });
      });
    }
    if (w.electronAPI?.onUpdateAvailable) {
      w.electronAPI.onUpdateAvailable((raw) => {
        void ingestPushPayload((raw ?? {}) as Parameters<typeof ingestPushPayload>[0]);
        try {
          w.electronAPI?.sendNotification?.(
            lang === 'ar' ? 'تحديث جديد متوفر' : lang === 'fr' ? 'Nouvelle mise à jour' : 'New update available',
            '',
          );
        } catch { /* best-effort */ }
      });
    }

    // Android: re-check when the app comes back to the foreground — this is
    // how a COMPLETED package install is detected (new version → no update).
    // The honesty gate runs FIRST: if the user just came back from the
    // package installer, compare the native version against the one recorded
    // at install() time and TELL the truth — "updated to X" on success, or
    // "the update did not install (signature mismatch) — uninstall and
    // reinstall once" when Android silently refused it (the old app must
    // never claim an update happened when the OS kept the old version).
    let unsubResume: (() => void) | undefined;
    const appPlugin = w.Capacitor?.Plugins?.App as CapacitorAppPlugin | undefined;
    if (appPlugin?.addListener) {
      try {
        const handle = appPlugin.addListener('appStateChange', (state) => {
          if (!state.isActive) return;
          void (async () => {
            const outcome = await useAppUpdateStore.getState().resolvePendingInstall();
            if (outcome === 'updated') {
              toast.success(
                lang === 'ar'
                  ? 'تم تحديث التطبيق بنجاح ✅'
                  : lang === 'fr'
                    ? 'Application mise à jour avec succès ✅'
                    : 'App updated successfully ✅',
              );
            } else if (outcome === 'not-installed') {
              toast.error(
                lang === 'ar'
                  ? 'لم يتم تثبيت التحديث — تحقق من مساحة التخزين، أو ثبّت النسخة الجديدة مرة واحدة من صفحة التحميل (بعد إزالة التطبيق إن لزم). التحديثات التالية ستُثبّت تلقائيًا.'
                  : lang === 'fr'
                    ? "La mise à jour n'a pas été installée — vérifiez l'espace de stockage, ou installez la nouvelle version une fois depuis la page de téléchargement (désinstallez d'abord si nécessaire). Les mises à jour suivantes seront automatiques."
                    : 'The update was not installed — check free storage, or install the new version once from the download page (uninstall first if needed). Future updates will then install automatically.',
                { duration: 12000 },
              );
            }
            void check('resume');
          })();
        });
        if (handle && typeof (handle as { remove?: () => void }).remove === 'function') {
          unsubResume = () => (handle as { remove: () => void }).remove();
        }
      } catch { /* older bridge shapes */ }
    }

    // One check per app opening — delay so boot/login work is not competing.
    const timer = setTimeout(() => {
      void check('startup');
    }, 6000);

    return () => {
      unsubProgress?.();
      unsubResume?.();
      clearTimeout(timer);
    };
  }, [lang]);

  // ── 0.6.49 — PERIODIC auto-check (every 4h) + foreground resume check ────
  // Update discovery used to be purely event-driven (one startup check,
  // one boot-gate check, Capacitor resume) — an app that stayed open for
  // DAYS (kiosk TV, always-on desktop, a phone that never gets closed)
  // never learned about a new release until restart. The store's own
  // 60s auto-check throttle guards spam, and the web shell no-ops inside
  // check() (browsers have no in-app updater).
  useEffect(() => {
    // 0.6.171 — play edition: no periodic server update checks.
    if (!SERVER_APP_UPDATES_ENABLED) return () => {};
    const PERIODIC_UPDATE_CHECK_MS = 4 * 60 * 60 * 1000;
    const id = setInterval(() => {
      void check('periodic');
    }, PERIODIC_UPDATE_CHECK_MS);
    return () => clearInterval(id);
  }, [check]);

  // Foreground resume (desktop restore, browser tab return) — the bus fires
  // only after a REAL absence (≥3s hidden), so this is not a focus spinner.
  useResumeRefresh(() => {
    if (!SERVER_APP_UPDATES_ENABLED) return;
    void check('resume');
  });

  // 0.6.171 — play edition: the manager renders NOTHING (no dialog, no
  // mandatory gate) — updates arrive exclusively via Google Play.
  if (!SERVER_APP_UPDATES_ENABLED) return null;

  if (!info) return null;

  const mandatory = info.isMandatory === true;
  const busy = status === 'checking' || status === 'downloading' || status === 'installing';

  function pickMessage(): string {
    if (info?.pushMessage) {
      const ar = info.pushMessageAr, fr = info.pushMessageFr;
      if (lang === 'ar' && ar) return ar;
      if (lang === 'fr' && fr) return fr;
      return info.pushMessage;
    }
    if (!info) return '';
    // 0.6.137 — DELTA TEMPLATE: when the update arrives as a differential
    // patch and the admin configured a DELTA update message (Public Apps
    // Settings → Update Messages), it is shown instead of the installer's
    // release notes. Absent template / older server → releaseNotes as before.
    if (info.delta && info.updateMessages?.delta) {
      const dm = info.updateMessages.delta;
      if (lang === 'ar' && dm.ar) return dm.ar;
      if (lang === 'fr' && dm.fr) return dm.fr;
      if (dm.en) return dm.en;
    }
    if (lang === 'ar' && info.releaseNotesAr) return info.releaseNotesAr;
    if (lang === 'fr' && info.releaseNotesFr) return info.releaseNotesFr;
    return info.releaseNotes || '';
  }

  const message = pickMessage();
  // DELTA (0.6.30): when a differential chain is offered, the honest download
  // size is the PATCH total (often 10-30× smaller than the installer).
  const size = formatSize(info.delta && info.delta.totalSize > 0 ? info.delta.totalSize : info.fileSize);
  // COMPATIBILITY MAP (0.6.31): features that will NOT work until this update
  // lands — rendered under the dialog so the user knows WHY the update matters.
  const blockedFeatures = (info.compat?.blockedFeatures ?? []).filter((g) => g.severity !== 'server');

  // ─── MANDATORY UPDATE — full-screen blocking gate ─────────────────────────
  if (mandatory) {
    return (
      <div
        className="fixed inset-0 z-[200] bg-background flex flex-col items-center justify-center px-6 text-center"
        role="alertdialog"
        aria-modal="true"
        aria-label={t('updateNoticeMandatoryTitle')}
      >
        <div className="h-16 w-16 rounded-2xl bg-destructive/10 flex items-center justify-center mb-5">
          <ShieldAlert className="h-8 w-8 text-destructive" />
        </div>
        <h1 className="text-xl font-bold text-foreground">{t('updateNoticeMandatoryTitle')}</h1>
        <p className="mt-2 text-sm text-muted-foreground max-w-sm">
          {t('updateMandatoryMessage')}
        </p>
        {/* 0.6.143 RTL audit: the version line is a LOCALIZED sentence — the
            old dir="ltr" inverted the Arabic word order (الإصدار →…→). */}
        <p className="mt-1 text-sm font-medium text-foreground">
          {t('updateNoticeVersionLine')
            .replace('{from}', info.currentVersion ?? '')
            .replace('{to}', info.version ?? '')}
        </p>
        {message ? (
          <p className="mt-3 text-sm text-muted-foreground whitespace-pre-line max-h-32 max-w-sm overflow-y-auto">{message}</p>
        ) : null}

        {status === 'downloading' && (
          <div className="mt-6 w-full max-w-xs">
            <div className="h-2 rounded-full bg-muted overflow-hidden" aria-hidden="true">
              <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${progress?.percent ?? 0}%` }} />
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              {t('updateDownloading')} {progress?.percent ? `${progress.percent}%` : ''}
            </p>
          </div>
        )}

        {needsInstallPermission && (
          <p className="mt-4 text-xs text-amber-600 dark:text-amber-400 max-w-xs">{t('updateAllowInstallPermission')}</p>
        )}

        <div className="mt-6 flex flex-col items-center gap-2 w-full max-w-xs">
          {(status === 'available' || status === 'error') && (
            <Button className="w-full h-11 gap-2" onClick={() => void startDownload()}>
              {status === 'error' ? <RefreshCw className="h-4 w-4" /> : <Download className="h-4 w-4" />}
              {status === 'error' ? t('updateRetry') : t('updateNoticeInstall')}
            </Button>
          )}
          {status === 'downloaded' && (
            <Button className="w-full h-11 gap-2" onClick={() => void install()}>
              <Download className="h-4 w-4" />
              {t('updateInstallNow')}
            </Button>
          )}
          {status === 'installing' && (
            <p className="text-sm text-muted-foreground flex items-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" /> {t('updateInstalling')}
            </p>
          )}
        </div>
      </div>
    );
  }

  // ─── OPTIONAL UPDATE — dialog ──────────────────────────────────────────────
  const dialogOpen = (status === 'available' || status === 'downloading' || status === 'downloaded')
    && (dialogRequested || (postponedVersion !== info.version));

  return (
    <Dialog
      open={dialogOpen}
      onOpenChange={(next) => {
        if (!next) {
          // Only "Update later" closes it once an update is known — keep the
          // version marked postponed so the manual button becomes Update now.
          if (!busy && status === 'available') postpone();
          closeDialog();
        }
      }}
    >
      <DialogContent className="sm:max-w-md" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Sparkles className="h-5 w-5 text-emerald-500" />
            {t('updateNoticeTitle')}
          </DialogTitle>
          <DialogDescription>
            {t('updateNoticeVersionLine')
              .replace('{from}', info.currentVersion ?? '')
              .replace('{to}', info.version ?? '')}
          </DialogDescription>
        </DialogHeader>
        {message ? (
          <p className="text-sm text-muted-foreground whitespace-pre-line max-h-40 overflow-y-auto">{message}</p>
        ) : (
          <p className="text-sm text-muted-foreground">{t('updateOptionalMessage')}</p>
        )}
        {size ? <p className="text-xs text-muted-foreground">{t('updateFileSize').replace('{size}', size)}</p> : null}
        {blockedFeatures.length > 0 && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 max-h-36 overflow-y-auto" role="note">
            <p className="text-xs font-semibold text-amber-700 dark:text-amber-300 mb-1">{t('compatBlockedTitle')}</p>
            <ul className="text-xs text-amber-700/90 dark:text-amber-300/90 space-y-1">
              {blockedFeatures.map((g) => (
                <li key={g.feature}>
                  <span className="font-medium">{(lang === 'ar' && g.descriptionAr) || (lang === 'fr' && g.descriptionFr) || g.description || g.feature}</span>
                  <span className="opacity-70" dir="ltr"> (≥ {g.minAppVersion})</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        {status === 'downloading' && (
          <div>
            <div className="h-2 rounded-full bg-muted overflow-hidden" aria-hidden="true">
              <div className="h-full rounded-full bg-emerald-500 transition-all" style={{ width: `${progress?.percent ?? 0}%` }} />
            </div>
            <p className="mt-2 text-xs text-muted-foreground">
              {t('updateDownloading')} {progress?.percent ? `${progress.percent}%` : ''}
            </p>
          </div>
        )}
        {status === 'downloaded' && (
          <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400">{t('updateDownloaded')}</p>
        )}
        {status === 'error' && (
          <p className="text-sm text-destructive">{t('updateFailedDownload')}</p>
        )}
        {needsInstallPermission && (
          <p className="text-xs text-amber-600 dark:text-amber-400">{t('updateAllowInstallPermission')}</p>
        )}
        {manualInstallAvailable && (
          <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-700 dark:text-amber-300 space-y-2">
            <p>{t('updateInstallFailedManual')}</p>
            <Button variant="outline" size="sm" onClick={() => void openInstallerManually()} className="gap-2 w-full">
              <FolderOpen className="h-4 w-4" />
              {t('updateOpenInstaller')}
            </Button>
          </div>
        )}

        <DialogFooter className="flex-col gap-2 sm:flex-row">
          {(status === 'available' || status === 'checking') && (
            <Button variant="ghost" onClick={() => { postpone(); closeDialog(); }}>
              {t('updateNoticeLater')}
            </Button>
          )}
          {status === 'available' && (
            <Button onClick={() => void startDownload()} className="gap-2">
              <Download className="h-4 w-4" />
              {t('updateNoticeInstall')}
            </Button>
          )}
          {status === 'error' && (
            <Button variant="outline" onClick={() => void startDownload()} className="gap-2">
              <RefreshCw className="h-4 w-4" />
              {t('updateRetry')}
            </Button>
          )}
          {status === 'downloaded' && (
            <Button onClick={() => void install()} className="gap-2">
              <Download className="h-4 w-4" />
              {t('updateInstallNow')}
            </Button>
          )}
          {status === 'installing' && (
            <Button disabled className="gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('updateInstalling')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Shared manual-check handler for the sidebar button, the mobile More sheet
 * and the settings cards — runs the check and toasts the outcome. When the
 * user previously postponed THIS version the button reads "Update now" and
 * simply re-opens the dialog instead of re-checking.
 */
export async function runManualUpdateCheck(lang: 'ar' | 'en' | 'fr'): Promise<void> {
  const store = useAppUpdateStore.getState();
  const postponed = !!store.postponedVersion && store.postponedVersion === store.info?.version && store.status === 'available';
  if (postponed) {
    store.requestDialog();
    return;
  }
  const result = await manualUpdateCheck();
  if (result === 'available') {
    useAppUpdateStore.getState().requestDialog();
  } else if (result === 'failed') {
    toast.error(translate('updateCheckFailedToast', lang));
  } else if (result === 'server-only') {
    // COMPATIBILITY MAP (0.6.31): the newest release only changed the server.
    toast.info(translate('updateServerOnlyToast', lang), { duration: 7000 });
  } else {
    toast.success(translate('updateUpToDate', lang));
  }
}
