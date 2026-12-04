'use client';

/**
 * chunk-recovery — the ONE bounded self-heal for dead chunk URLs (0.6.151).
 *
 * ROOT CAUSE IT CLOSES (log evidence 2026-12-01/02, "تعذّر تحميل التطبيق"):
 * every server deploy invalidates the previous build's content-hashed chunk
 * URLs. A tab/native shell holding the old HTML then hits ChunkLoadError.
 * The failure surfaces in TWO independent places and only ONE of them healed:
 *   1. unhandledrejection (lazy import outside a boundary) → ClientBootHardening
 *      reloaded once — HEALED.
 *   2. React lazy INSIDE a Suspense boundary → the nearest ErrorBoundary
 *      catches the error; NO window error event fires → the user got the
 *      "فشل تحميل البيانات / Try Again" card, and pressing Try Again retried
 *      an import whose chunk URL is 404 FOREVER → the stuck screen this file
 *      exists to kill.
 * Both paths now share this module: one cooldown-guarded full reload (a
 * reload fetches fresh no-cache HTML that references the NEW build's chunks),
 * plus a diagnostic capture (failing URL + HTTP status) that the boot-stall
 * reporter ships to the server so "stuck + which chunk + 404" is visible in
 * the logs vault without any user interaction.
 */

const CHUNK_RELOAD_KEY = 'blasti-chunk-reload-at';
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

/** Best-effort capture of the last chunk failure — read by boot-stall-reporter. */
export interface ChunkFailureInfo {
  url: string;
  message: string;
  /** HTTP status if we managed a follow-up probe; null = unknown/network. */
  status: number | null;
  at: string;
}

declare global {
  interface Window {
    __BLASTI_LAST_CHUNK_FAIL__?: ChunkFailureInfo;
  }
}

export function isChunkLoadErrorMessage(message: string): boolean {
  return /ChunkLoadError|Failed to load chunk|Loading chunk \d+ failed|Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|chunk load timed out/i.test(message);
}

/** Best-effort status probe for the failed URL (4.5s budget, never throws). */
async function probeChunkUrl(url: string): Promise<number | null> {
  try {
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 4_500) : null;
    try {
      const res = await fetch(url, { method: 'GET', cache: 'no-store', signal: controller?.signal });
      return res.status;
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

/**
 * Record the failure diagnostics and log them (remote-logger carries them to
 * the account vault even when the user never reports anything).
 */
function recordChunkFailure(rawMessage: string): void {
  try {
    if (typeof window === 'undefined') return;
    // The first /_next/... URL mentioned in the message IS the dead asset.
    const match = rawMessage.match(/(\/_next\/[A-Za-z0-9._%~/-]+\.(?:js|css))/);
    const url = match ? match[1] : '';
    const info: ChunkFailureInfo = { url, message: rawMessage.slice(0, 300), status: null, at: new Date().toISOString() };
    window.__BLASTI_LAST_CHUNK_FAIL__ = info;
    const status = url ? 'pending' : 'no-url';
    console.warn(`[chunk-recovery] failure recorded (probe=${status}): ${url || '(no URL parsed)'}`);
    // HTTP status probe — 404 = dead build (deploy invalidated it) and is THE
    // deploy-correlation signature; network errors probe as null.
    if (url) {
      void probeChunkUrl(url).then((status) => {
        const current = window.__BLASTI_LAST_CHUNK_FAIL__;
        if (current && current.url === url) {
          current.status = status;
          console.warn(`[chunk-recovery] failed chunk ${url} → HTTP ${status ?? 'network-error'}`);
        }
      });
    }
    // Vault trail (fire-and-forget; the logger must never break recovery).
    void import('@/lib/remote-logger')
      .then(({ logWarn }) => {
        logWarn('chunk-recovery', `chunk failed: ${url || rawMessage.slice(0, 120)}`, { chunkUrl: url, message: info.message });
      })
      .catch(() => { /* logger unavailable */ });
  } catch {
    // diagnostics must never break the recovery path
  }
}

/**
 * The single recovery action shared by ClientBootHardening (window events)
 * and the ErrorBoundary (React-caught ChunkLoadError). Cooldown-guarded so a
 * persistent failure shows the error UI instead of reload-looping.
 *
 * @param rawMessage the error message (already chunk-shaped by the caller)
 * @param loud when true, log the recovery decision loudly (boundary path)
 */
export function recoverFromChunkFailure(rawMessage: string, opts?: { loud?: boolean }): void {
  if (!rawMessage || !isChunkLoadErrorMessage(rawMessage)) return;
  recordChunkFailure(rawMessage);
  try {
    const last = parseInt(sessionStorage.getItem(CHUNK_RELOAD_KEY) || '0', 10);
    if (Number.isFinite(last) && Date.now() - last < CHUNK_RELOAD_COOLDOWN_MS) {
      console.warn('[chunk-recovery] chunk failed again inside cooldown — leaving recovery to the error UI');
      return;
    }
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(Date.now()));
  } catch {
    // Storage blocked — still allow the single recovery reload
  }
  if (opts?.loud) console.warn('[chunk-recovery] boundary caught a dead chunk — reloading once for fresh HTML:', rawMessage.slice(0, 160));
  else console.warn('[chunk-recovery] chunk failed to load — auto-reloading once:', rawMessage.slice(0, 160));
  window.location.reload();
}
