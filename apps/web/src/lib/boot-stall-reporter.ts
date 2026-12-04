/**
 * boot-stall-reporter — stuck-loading forensics on the CLIENT side (0.6.148).
 * ─────────────────────────────────────────────────────────────────────────────
 * The recurring production incident: the webapp loads, then hangs forever on
 * the loading screen — and after a server rebuild it works again… for a
 * while. A stuck browser used to leave NO trace on the server:
 *   - the account log vault only uploads while AUTHENTICATED (a stuck visitor
 *     is not), and
 *   - the API's own runtime watchdog sees server-internal state but cannot
 *     see "this browser never finished booting".
 *
 * This module closes that gap. It arms ONE timer at ~12s of page life: if the
 * app has not raised `window.__BLASTI_BOOTED__` by then (the flag AuthProvider
 * sets the moment the boot settle finished — healthy boots raise it in ~1-3s),
 * it collects a bounded diagnostic bundle and POSTs it to the PUBLIC
 * /api/diagnostics/boot-stall endpoint with { keepalive: true } so the report
 * survives the inline boot watchdog's 15s reload (the reporter deliberately
 * fires BEFORE that reload).
 *
 * The bundle includes a live /api/health probe result — THE discriminator:
 *   stall + health OK      → client-side problem (chunk/hydration/render)
 *   stall + health FAILED  → server unreachable or degraded (matches the
 *                            runtime-watchdog verdict on the server)
 *
 * Storage-adjacency: the report state persists in sessionStorage under the
 * SAME key family the layout's inline boot watchdog uses, so after each
 * auto-reload the next report carries the attempt number — a stuck loop
 * shows up as reloads=1, reloads=2, … on the server timeline.
 *
 * Everything is best-effort: no throw may ever escape this module, and the
 * reporter NEVER blocks or slows a healthy boot (single 12s timer, armed
 * once, disarmed the moment the boot flag rises).
 */

const STALL_PROBE_TIMEOUT_MS = 4_500;
const ARM_DELAY_MS = 12_000; // before the inline watchdog's 15s reload
const RELOADS_KEY = 'blasti-boot-reloads';

export interface BootStallReport {
  reason: string;
  appVersion?: string;
  ua: string;
  language: string;
  href: string;
  pageMs: number;
  bootReloads: number;
  online: boolean;
  viewState: string;
  sessionState: string;
  apiHealth: {
    probed: boolean;
    ok?: boolean;
    status?: number | null;
    ms?: number | null;
    error?: string;
    verdict?: string;
  };
  /** 0.6.151 — the deploy-correlation signature: WHICH chunk died and its
   *  HTTP status (404 = the build that owned it was swapped out mid-session). */
  chunkFail?: {
    url: string;
    message: string;
    status: number | null;
    at: string;
  } | null;
  events: Array<{ t: string; ms: number; ev: string; d?: unknown }>;
}

function readReloadCount(): number {
  try {
    return parseInt(sessionStorage.getItem(RELOADS_KEY) || '0', 10) || 0;
  } catch {
    return 0;
  }
}

function readAppState(): { viewState: string; sessionState: string } {
  // Best-effort reads of the same surfaces the diag dump describes — capped,
  // never throws (localStorage may be unavailable in private mode).
  let viewState = 'unknown';
  let sessionState = 'unknown';
  try {
    const raw = localStorage.getItem('blasti-app');
    if (raw) {
      const parsed = JSON.parse(raw) as { state?: Record<string, unknown> };
      const state = parsed?.state ?? {};
      viewState = typeof state.currentView === 'string' ? String(state.currentView) : 'unknown';
      sessionState = state.isAuthenticated === true ? 'authenticated' : state.isAuthenticated === false ? 'guest' : 'unknown';
    }
  } catch { /* keep defaults */ }
  return { viewState, sessionState };
}

/** One bounded, cache-free health probe — the server-vs-client discriminator. */
async function probeApiHealth(): Promise<BootStallReport['apiHealth']> {
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return { probed: true, ok: false, error: 'navigator.onLine=false' };
    }
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), STALL_PROBE_TIMEOUT_MS) : null;
    const t0 = Date.now();
    try {
      const res = await fetch('/api/health', {
        method: 'GET',
        cache: 'no-store',
        signal: controller?.signal,
      });
      const ms = Date.now() - t0;
      let verdict: string | undefined;
      try {
        const body = (await res.json()) as { runtime?: { verdict?: string } };
        verdict = body?.runtime?.verdict;
      } catch { /* body unreadable — status still counts */ }
      return { probed: true, ok: res.status > 0, status: res.status, ms, verdict };
    } finally {
      if (timer) clearTimeout(timer);
    }
  } catch (err) {
    return {
      probed: true,
      ok: false,
      error: err instanceof Error ? err.message.slice(0, 120) : String(err).slice(0, 120),
    };
  }
}

/** Assemble + upload ONE stall report. Fire-and-forget; never throws. */
export async function reportBootStall(reason: string): Promise<void> {
  try {
    if (typeof window === 'undefined') return;
    const w = window as unknown as {
      __BLASTI_BOOTED__?: boolean;
      __BLASTI_BOOT_STALL_REPORTED__?: string | null;
    };
    // Booted since the timer was armed — the stall resolved by itself.
    if (w.__BLASTI_BOOTED__ === true) return;
    // One report per reason per page life — reload storms produce one line each.
    if (w.__BLASTI_BOOT_STALL_REPORTED__ === reason) return;
    w.__BLASTI_BOOT_STALL_REPORTED__ = reason;

    const { diagEvents } = await import('@/lib/diag-log');
    const { APP_VERSION } = await import('@/lib/version');
    const state = readAppState();
    const apiHealth = await probeApiHealth();
    // 0.6.151 — attach the captured chunk failure (set by lib/chunk-recovery
    // when a dead chunk URL triggered the recovery reload). A 404 status here
    // IS the deploy-swap fingerprint; null = network-level failure.
    const chunkFail = ((): BootStallReport['chunkFail'] => {
      try {
        const raw = (window as Window & { __BLASTI_LAST_CHUNK_FAIL__?: BootStallReport['chunkFail'] }).__BLASTI_LAST_CHUNK_FAIL__;
        if (!raw || typeof raw !== 'object') return null;
        return {
          url: String(raw.url || '').slice(0, 300),
          message: String(raw.message || '').slice(0, 300),
          status: typeof raw.status === 'number' ? raw.status : null,
          at: String(raw.at || ''),
        };
      } catch { return null; }
    })();

    const report: BootStallReport = {
      reason,
      appVersion: typeof APP_VERSION === 'string' ? APP_VERSION : undefined,
      ua: navigator.userAgent,
      language: document.documentElement?.lang || navigator.language || '',
      href: window.location.href.slice(0, 300),
      pageMs: Math.round(typeof performance !== 'undefined' ? performance.now() : 0),
      bootReloads: readReloadCount(),
      online: navigator.onLine !== false,
      viewState: state.viewState,
      sessionState: state.sessionState,
      apiHealth,
      chunkFail,
      events: diagEvents().slice(-30),
    };

    // Local breadcrumb first — survives even if the upload fails.
    try {
      const { diag } = await import('@/lib/diag-log');
      diag('boot-stall-reported', { reason, healthOk: apiHealth.ok, status: apiHealth.status, reloads: report.bootReloads });
    } catch { /* diag unavailable */ }

    await fetch('/api/diagnostics/boot-stall', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
      keepalive: true,
      cache: 'no-store',
    }).catch(() => { /* unreachable server IS the stall — swallow */ });

    // Also queue through the account logger so an AUTHENTICATED stuck user
    // carries the same milestone inside their vault upload.
    try {
      const { logWarn } = await import('@/lib/remote-logger');
      logWarn('boot-stall', `boot stalled: ${reason}`, {
        healthOk: apiHealth.ok,
        healthStatus: apiHealth.status ?? null,
        healthVerdict: apiHealth.verdict ?? null,
        reloads: report.bootReloads,
        viewState: report.viewState,
        // 0.6.151 — deploy-correlation fields (chunkFail.status===404 means
        // the deploy swap invalidated the chunk this session booted from).
        chunkUrl: chunkFail?.url ?? null,
        chunkStatus: chunkFail?.status ?? null,
      });
    } catch { /* remote-logger unavailable */ }
  } catch {
    // reporter bug — never the app
  }
}

let armed = false;

/**
 * Arm the 12s boot-stall watchdog. Called ONCE from the root page module
 * (client-only). Healthy boots disarm it via the __BLASTI_BOOTED__ check.
 */
export function startBootStallReporter(): void {
  try {
    if (typeof window === 'undefined' || armed) return;
    armed = true;
    window.setTimeout(() => {
      void reportBootStall('boot-timeout');
    }, ARM_DELAY_MS);
  } catch {
    // never the app
  }
}
