'use client';

/**
 * PLAY-EDITION BUILD STUB — swapped in for
 * `@/components/shared/app-update-manager` by next.config.ts when
 * NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.7.05 — AppUpdateManager is the client half of the server-delivered update
 * system (periodic /api/app-builds checks, `update:available` push ingestion,
 * download progress rendering, install prompts). Google Play forbids apps
 * from carrying their own update channel, so the component ships as nothing:
 * the manager renders null and the manual check entry is a no-op. Updates for
 * this edition arrive exclusively through the Google Play store.
 */

export function AppUpdateManager(): null {
  return null;
}

export async function runManualUpdateCheck(_lang?: 'ar' | 'en' | 'fr'): Promise<void> {
  /* play edition: no update channel — updates come from Google Play only */
}
