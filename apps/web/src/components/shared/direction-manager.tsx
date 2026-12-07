'use client';

import { useEffect } from 'react';
import { useLanguage } from '@/hooks/use-language';
import { updateDocumentDirection } from '@/store/use-app-store';

/**
 * 0.6.167 — ARABIC-FIRST DIRECTION MANAGER (the missing "DirectionManager").
 *
 * layout.tsx used to reference a DirectionManager inside AuthProvider that
 * never existed — the SSR HTML shipped lang="ar" with NO dir, so the very
 * first paint rendered LTR (browser default) until some screens happened to
 * call updateDocumentDirection on mount. This component is the single owner
 * of the document direction pipeline:
 *
 *   · <html> now SHIPS dir="rtl" (Arabic is the app's first language, so the
 *     server-rendered byte stream is already RTL — no post-hydration flip for
 *     the default audience);
 *   · this component re-applies direction on EVERY effective-language change
 *     (logged-in user preference first, then the pre-login store), so fr/en
 *     users get a correct LTR flip the moment their dictionary resolves.
 *
 * Mounted once in RootLayout, above every screen. Renders nothing.
 */
export function DirectionManager() {
  const { lang } = useLanguage();

  useEffect(() => {
    updateDocumentDirection(lang);
  }, [lang]);

  return null;
}
