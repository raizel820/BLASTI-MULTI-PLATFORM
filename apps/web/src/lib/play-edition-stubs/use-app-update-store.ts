'use client';

/**
 * PLAY-EDITION BUILD STUB — swapped in for `@/store/use-app-update-store` by
 * next.config.ts when NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.7.05 — the server-delivered update pipeline is the code Google Play
 * forbids self-updating apps from carrying: update checks against
 * /api/app-builds/*, pushed `update:available` payloads, DownloadManager APK
 * downloads, delta-patch application. On the play edition all of that must be
 * ABSENT from the bundle — not merely disabled (0.6.171's runtime flag kept
 * shipping the code, this stub removes it from the module graph entirely).
 *
 * The stub keeps the exact public API of the real store (same state shape,
 * same methods, a real zustand store) so non-update consumers keep compiling:
 *   • boot-gate.tsx calls useAppUpdateStore.getState().check('sync')
 *   • adaptive-sidebar / customer-navigation read `checking`, `status`,
 *     `info`, `postponedVersion` (all permanently idle here)
 * Every method is an inert no-op that can never fetch, poll or install.
 */

import { create } from 'zustand';
import type {
  AppUpdateState,
  PushPayload,
  UpdateProgressEvent,
  // 0.7.21 — named import so manualUpdateCheck's return type resolves locally
  // (the `export type { … } from` re-export does NOT put the name in scope).
  ManualCheckResult,
} from '@/store/use-app-update-store';

export type {
  AppUpdateStatus,
  AppUpdateInfo,
  DeltaHop,
  DeltaManifest,
  AppUpdateProgress,
  CompatFeatureGate,
  CompatEvaluation,
  AppUpdateState,
  UpdateProgressEvent,
  PushPayload,
  ManualCheckResult,
} from '@/store/use-app-update-store';

/** Permanently-idle state — the Play edition has no update channel at all. */
function idleState(): AppUpdateState {
  return {
    status: 'idle',
    info: null,
    progress: null,
    error: null,
    needsInstallPermission: false,
    postponedVersion: null,
    lastCheckAt: 0,
    checking: false,
    lastCheckFailed: false,
    dialogRequested: false,
    deltaApplied: false,
    manualInstallAvailable: false,

    async check(): Promise<boolean> {
      // play edition: the update channel does not exist — report "nothing".
      return false;
    },
    async startDownload(): Promise<void> { /* no update channel on play */ },
    async install(): Promise<void> { /* no update channel on play */ },
    async openInstallerManually(): Promise<void> { /* no installer on play */ },
    async resolvePendingInstall(): Promise<'updated' | 'not-installed' | null> {
      return null;
    },
    postpone(): void { /* nothing to postpone */ },
    requestDialog(): void { /* nothing to show */ },
    closeDialog(): void { /* nothing to close */ },
    applyProgress(_payload: UpdateProgressEvent): void { /* no downloads ever run */ },
    async ingestPushPayload(_payload: PushPayload): Promise<void> { /* no update pushes on play */ },
    clearError(): void { /* no errors can occur */ },
    resetNeedsPermission(): void { /* no install permission exists on play */ },
  };
}

export const useAppUpdateStore = create<AppUpdateState>(() => idleState());

// NOTE: `ManualCheckResult` is re-exported from the real store above (same
// union) — a second local declaration here was a TS2484 duplicate-export
// error and is gone since 0.7.21.

/**
 * Same entry the real store exposes for manual "Check for updates" buttons —
 * on the play edition there is nothing to check, so this always reports
 * up-to-date without touching the network.
 */
export async function manualUpdateCheck(): Promise<ManualCheckResult> {
  return 'up-to-date';
}
