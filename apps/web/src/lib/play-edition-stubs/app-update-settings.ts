/**
 * PLAY-EDITION BUILD STUB — swapped in for `@/lib/app-update-settings` by
 * next.config.ts when NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.7.05 — these settings drive the server-delivered update channel
 * (auto-download / Wi-Fi-only / auto-install), which does not exist on the
 * Play edition. The stub keeps the exact same exported API so the (also
 * stubbed) settings card and update store still type-check, but persistence
 * never touches storage — there is no update channel to configure.
 */

export interface AppUpdateSettings {
  autoDownload: boolean;
  autoDownloadWifiOnly: boolean;
  autoInstall: boolean;
}

export const POSTPONED_VERSION_KEY = 'blasti-app-update-postponed-v1';

export function defaultAppUpdateSettings(): AppUpdateSettings {
  return { autoDownload: false, autoDownloadWifiOnly: true, autoInstall: false };
}

export function loadAppUpdateSettings(): AppUpdateSettings {
  return defaultAppUpdateSettings();
}

export function saveAppUpdateSettings(_patch: Partial<AppUpdateSettings>): AppUpdateSettings {
  return defaultAppUpdateSettings();
}

export function loadPostponedVersion(): string | null {
  return null;
}

export function savePostponedVersion(_version: string | null): void {
  /* play edition: no update channel to postpone */
}
