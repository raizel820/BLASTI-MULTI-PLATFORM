'use client';

/**
 * BLASTI global-error — the ROOT of last resort (App Router contract).
 *
 * WHY: Next.js's built-in global-error page ("This page couldn't load") was
 * what phone users saw — a dead end with a Reload button and zero context.
 * The mobile "this page could not load" report was literally this screen: a
 * root-level render/effect throw OUTSIDE the layout's ErrorBoundary (which
 * only wraps {children}, not the boot providers) replaces the whole document
 * with Next's default page.
 *
 * This file REPLACES that page with the BLASTI recovery screen:
 *   • the REAL error message + digest (no more blind "could not load"),
 *   • the real installed app version (native versionName — tells us WHICH
 *     build produced the report),
 *   • Reload (App Router requires an explicit reset()/reload here),
 *   • Copy report (error + version + diag-log timeline → clipboard / Share),
 *   • Reset app data — the poisoned-state escape hatch (localStorage,
 *     sessionStorage, Cache Storage, the offline IndexedDB and the native
 *     WebView cache/cookies/SW dir) that makes the shell behave like a fresh
 *     install WITHOUT uninstalling.
 *
 * Contract notes:
 *  - global-error MUST render its own <html> and <body> (it replaces them).
 *  - It renders OUTSIDE every provider: NO store hooks, NO useLanguage — the
 *    copy is self-contained Arabic/English (the app's primary audience is
 *    Arabic; English fallback keeps it universal).
 *  - EVERY storage access is guarded: this screen must render even when the
 *    very thing that crashed is the storage layer.
 *  - The reset deliberately does NOT use the native plugin first — keep the
 *    web-level wipe (works everywhere); the native WebView wipe follows when
 *    the bridge is present (best-effort, never blocking).
 */

import { useEffect, useState } from 'react';
import { getAppVersion } from '@/lib/app-version';
import { diagDump } from '@/lib/diag-log';
import { getNativeDiagnostics, clearNativeWebviewData } from '@/lib/native-diagnostics';
import { buildCloudUrl } from '@/lib/api-client';
// 0.6.151 — root crashes from deploy-invalidated chunk URLs (ChunkLoadError
// at the layout level lands HERE, outside every provider) self-heal with the
// same bounded reload: reset() alone just remounts into the same dead chunk.
import { isChunkLoadErrorMessage, recoverFromChunkFailure } from '@/lib/chunk-recovery';

interface GlobalErrorProps {
  error: Error & { digest?: string };
  reset: () => void;
}

// ─── 3-language recovery copy (NO hooks — no providers exist here) ────────
// This screen renders OUTSIDE every provider, so useLanguage() is unusable:
// the UI language is read directly from the persisted preference
// ('blasti-lang', guarded try/catch — storage may be the crashed layer).
type UiLang = 'ar' | 'fr' | 'en';

function readUiLang(): UiLang {
  try {
    const stored = localStorage.getItem('blasti-lang');
    if (stored === 'ar' || stored === 'fr' || stored === 'en') return stored;
  } catch { /* storage may be the very thing that crashed */ }
  return 'ar';
}

const L: Record<UiLang, {
  reportTitle: string; errorLabel: string; versionLabel: string; unknown: string; eventsLabel: string;
  heading: string; subtitle: string; retry: string; copyIdle: string; copyDone: string;
  resetIdle: string; resetting: string;
}> = {
  ar: {
    reportTitle: '— BLASTI تقرير خطأ —',
    errorLabel: 'الخطأ',
    versionLabel: 'الإصدار',
    unknown: 'غير معروف',
    eventsLabel: '— آخر الأحداث —',
    heading: 'تعذر تحميل هذه الصفحة',
    subtitle: 'تعذر تحميل هذه الصفحة — ظهرت شاشة الاسترداد بدلاً من التطبيق بعد خطأ غير متوقع.',
    retry: 'إعادة المحاولة',
    copyIdle: 'نسخ تقرير الخطأ',
    copyDone: 'تم نسخ التقرير ✓',
    resetIdle: 'مسح بيانات التطبيق وإعادة التشغيل',
    resetting: 'جارٍ المسح…',
  },
  fr: {
    reportTitle: '— BLASTI rapport d\u2019erreur —',
    errorLabel: 'Erreur',
    versionLabel: 'Version',
    unknown: 'inconnue',
    eventsLabel: '— Derniers événements —',
    heading: 'Impossible de charger cette page',
    subtitle: 'Impossible de charger cette page — un écran de récupération a remplacé l\u2019application après une erreur inattendue.',
    retry: 'Réessayer',
    copyIdle: 'Copier le rapport d\u2019erreur',
    copyDone: 'Rapport copié ✓',
    resetIdle: 'Effacer les données de l\u2019application et redémarrer',
    resetting: 'Effacement en cours…',
  },
  en: {
    reportTitle: '— BLASTI error report —',
    errorLabel: 'Error',
    versionLabel: 'Version',
    unknown: 'Unknown',
    eventsLabel: '— Recent events —',
    heading: 'This page couldn’t load',
    subtitle: 'This page couldn’t load — a recovery screen replaced the app after an unexpected error.',
    retry: 'Retry',
    copyIdle: 'Copy error report',
    copyDone: 'Report copied ✓',
    resetIdle: 'Reset app data and restart',
    resetting: 'Wiping…',
  },
};

/**
 * 0.6.55 — STRICT crash upload. The recovery screen previously reported
 * NOWHERE: the report lived only in the user's clipboard. This best-effort
 * POST pushes the crash + the persisted remote-logger buffer straight to the
 * cloud vault with the 'crash' trigger — anonymously when no account is open
 * (the vault files it under anon-<deviceId>). Fire-and-forget with a 6 s
 * timeout; it must never delay or break the recovery screen.
 */
function uploadCrashReport(error: Error & { digest?: string }, version: string | null): void {
  try {
    let deviceId = '';
    let entries: unknown[] = [];
    try { deviceId = localStorage.getItem('blasti_device_id') || localStorage.getItem('blasti-log-device-id') || ''; } catch { /* ignore */ }
    try {
      const buf = JSON.parse(localStorage.getItem('blasti-remote-log-buffer') || '[]');
      if (Array.isArray(buf)) entries = buf.slice(-120);
    } catch { /* ignore */ }
    entries.push({
      ts: new Date().toISOString(),
      level: 'error',
      tag: 'global-error',
      message: `root crash: ${error?.message || 'unknown'}${error?.digest ? ` [digest ${error.digest}]` : ''}`,
      data: { stack: String(error?.stack || '').slice(0, 2000), appVersion: version || 'unknown', href: window.location.hash || window.location.pathname },
      trigger: 'crash',
    });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    void fetch(buildCloudUrl('/api/logs'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }, // anonymous on purpose — the vault accepts tokenless crash uploads
      body: JSON.stringify({
        manual: false,
        reason: 'crash',
        trigger: 'crash',
        platform: (window as unknown as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.() ? 'mobile' : 'web',
        ...(deviceId ? { deviceId } : {}),
        entries: entries.slice(-150),
      }),
      signal: ctrl.signal,
      keepalive: true,
    }).catch(() => { /* best-effort */ }).finally(() => clearTimeout(timer));
  } catch { /* the recovery screen must never crash on its own telemetry */ }
}

function safeStorageClear(): void {
  try { localStorage.clear(); } catch { /* ignore */ }
  try { sessionStorage.clear(); } catch { /* ignore */ }
  try {
    if (typeof caches !== 'undefined' && caches.keys) {
      void caches.keys().then((keys) => {
        keys.forEach((k) => { void caches.delete(k).catch(() => { /* ignore */ }); });
      }).catch(() => { /* ignore */ });
    }
  } catch { /* ignore */ }
  try {
    // PRODUCTION FIX: the bare deleteDatabase had NO handlers and the live
    // Loki/WatermelonDB connection kept it blocked forever ("Deleting database
    // failed because it's blocked by another connection"). The shared helper
    // closes the singleton first and handles onblocked/onerror.
    void import('@/lib/idb-reset').then(({ deleteAppIndexedDb }) => deleteAppIndexedDb())
      .then((outcome) => {
        if (outcome !== 'deleted' && outcome !== 'unsupported') {
          console.warn('[global-error] IndexedDB delete outcome:', outcome, '(another tab may hold the database — the reload below releases it)');
        }
      })
      .catch(() => { /* ignore */ });
  } catch { /* ignore */ }
}

function buildReport(error: Error & { digest?: string }, version: string | null, ua: string): string {
  const l = L[readUiLang()];
  const lines: string[] = [];
  lines.push(l.reportTitle);
  lines.push(`${l.errorLabel}: ${error?.message || l.unknown}`);
  if (error?.digest) lines.push(`digest: ${error.digest}`);
  lines.push(`${l.versionLabel}: ${version || l.unknown}`);
  if (ua) lines.push(`UA: ${ua}`);
  lines.push(l.eventsLabel);
  lines.push(diagDump('global-error'));
  return lines.join('\n');
}

export default function GlobalError({ error, reset }: GlobalErrorProps) {
  const [version, setVersion] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [ua, setUa] = useState('');

  useEffect(() => {
    try { setUa(navigator.userAgent || ''); } catch { /* ignore */ }
    let alive = true;
    getAppVersion().then((v) => {
      if (alive) setVersion(v);
      // 0.6.55 — upload as soon as we know the version (one shot per mount).
      uploadCrashReport(error, v);
    }).catch(() => { /* keep null */ });
    // 0.6.151 — dead-chunk self-heal: one cooldown-guarded reload fetches
    // fresh HTML that references the NEW build's chunks; reset() cannot.
    try {
      const message = error?.message || '';
      if (isChunkLoadErrorMessage(message)) recoverFromChunkFailure(message, { loud: true });
    } catch { /* recovery must never throw here */ }
    return () => { alive = false; };
  }, []);

  const copyReport = async (): Promise<void> => {
    const report = buildReport(error, version, ua);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(report);
        setCopied(true);
        setTimeout(() => setCopied(false), 2500);
        return;
      }
      throw new Error('no clipboard');
    } catch {
      // Native Share sheet fallback (Capacitor), silently ignored elsewhere.
      try {
        const share = (window as unknown as {
          Capacitor?: { Plugins?: Record<string, { share?: (o: { title: string; text: string }) => Promise<unknown> }> };
        }).Capacitor?.Plugins?.Share;
        if (share?.share) {
          await share.share({ title: 'BLASTI', text: report });
          setCopied(true);
          setTimeout(() => setCopied(false), 2500);
        }
      } catch { /* give up silently — the error text is on screen anyway */ }
    }
  };

  const resetAppData = async (): Promise<void> => {
    setResetting(true);
    try {
      safeStorageClear();
      // Best-effort native wipe (WebView cache/cookies/SW dir) — never blocks.
      await getNativeDiagnostics().then(() => clearNativeWebviewData()).catch(() => undefined);
    } catch { /* ignore — reload anyway */ }
    window.location.reload();
  };

  const message = error?.message || 'Unknown error';
  const digest = error?.digest || '';
  // Language picked per render from the persisted preference (no hooks here).
  const uiLang = readUiLang();
  const l = L[uiLang];

  return (
    <html lang={uiLang} dir={uiLang === 'ar' ? 'rtl' : 'ltr'}>
      <body style={{ margin: 0, fontFamily: 'system-ui, -apple-system, sans-serif', background: '#f0fdf4' }}>
        <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }}>
          <div style={{ width: '100%', maxWidth: 420, background: '#ffffff', borderRadius: 24, padding: 28, boxShadow: '0 10px 40px rgba(0,0,0,0.08)', textAlign: 'center' }}>
            <div style={{ width: 64, height: 64, margin: '0 auto 16px', borderRadius: 20, background: '#fef2f2', display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 30 }} aria-hidden>
              ⚠️
            </div>
            <h1 style={{ fontSize: 20, fontWeight: 800, color: '#064e3b', margin: '0 0 6px' }}>
              {l.heading}
            </h1>
            <p style={{ fontSize: 13, color: '#6b7280', margin: '0 0 4px' }}>
              {l.subtitle}
            </p>
            {version ? (
              <p style={{ fontSize: 12, color: '#9ca3af', margin: '0 0 12px', fontFamily: 'monospace' }} dir="ltr">
                v{version}
              </p>
            ) : null}

            <pre
              style={{
                maxHeight: 120, overflowY: 'auto', textAlign: 'left', direction: 'ltr',
                background: '#0f172a', color: '#6ee7b7', borderRadius: 12, padding: 12,
                fontSize: 11, lineHeight: 1.5, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
                margin: '0 0 16px',
              }}
            >
              {message}
              {digest ? `\n[digest ${digest}]` : ''}
            </pre>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <button
                type="button"
                onClick={() => reset()}
                style={{ minHeight: 48, borderRadius: 14, border: 'none', background: 'linear-gradient(to left, #059669, #0d9488)', color: '#fff', fontWeight: 700, fontSize: 15, cursor: 'pointer' }}
              >
                {l.retry}
              </button>
              <button
                type="button"
                onClick={() => { void copyReport(); }}
                style={{ minHeight: 44, borderRadius: 14, border: '1px solid #d1fae5', background: '#ffffff', color: '#047857', fontWeight: 600, fontSize: 14, cursor: 'pointer' }}
              >
                {copied ? l.copyDone : l.copyIdle}
              </button>
              <button
                type="button"
                onClick={() => { void resetAppData(); }}
                disabled={resetting}
                style={{ minHeight: 44, borderRadius: 14, border: 'none', background: '#ffffff', color: '#b91c1c', fontWeight: 600, fontSize: 13, cursor: resetting ? 'wait' : 'pointer', opacity: resetting ? 0.6 : 1 }}
              >
                {resetting ? l.resetting : l.resetIdle}
              </button>
            </div>
          </div>
        </div>
      </body>
    </html>
  );
}
