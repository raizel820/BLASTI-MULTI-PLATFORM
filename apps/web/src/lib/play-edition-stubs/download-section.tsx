'use client';

/**
 * PLAY-EDITION BUILD STUB — swapped in for
 * `@/components/platform/download-section` by next.config.ts when
 * NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.7.05 — the landing "Download BLASTI" section lists and downloads the
 * self-hosted installers (website APK + desktop builds) from the BLASTI VPS.
 * A Play-distributed app must not promote or facilitate installing apps from
 * outside Google Play — and the section's version feed (/api/app-builds) is
 * part of the same self-update infrastructure that is excluded from the play
 * bundle. The section ships as nothing in this edition.
 */

export function DownloadSection(): null {
  return null;
}
