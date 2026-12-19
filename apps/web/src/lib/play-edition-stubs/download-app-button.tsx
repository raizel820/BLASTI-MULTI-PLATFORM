'use client';

/**
 * PLAY-EDITION BUILD STUB — swapped in for
 * `@/components/platform/download-app-button` by next.config.ts when
 * NEXT_PUBLIC_BLASTI_EDITION === 'play' (Google Play AAB).
 *
 * 0.7.05 — the header/hero CTA lists self-hosted installers (website APK +
 * desktop builds) served from the BLASTI VPS and downloads them inside the
 * app. Play policy forbids a Play-distributed app from promoting/facilitating
 * out-of-Play app installs, so the button (and the /api/app-builds version
 * feed it renders from) is absent from the play bundle.
 */

import type { DownloadAppButtonProps } from '@/components/platform/download-app-button';

export function DownloadAppButton(_props: DownloadAppButtonProps): null {
  return null;
}
