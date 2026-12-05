'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { Wifi, WifiOff, RefreshCw, CloudOff, Monitor, X, Stethoscope, Server } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { useRealtime } from '@/hooks/use-realtime';
import { useOnlineStatus } from '@/hooks/use-online-status';
import { useOfflineSync } from '@/hooks/use-offline-sync';
import { useLanguage } from '@/hooks/use-language';
import { getApiBaseUrl } from '@/lib/api-client';
import { detectPlatform } from '@/lib/platform';

// ─── Types ──────────────────────────────────────────────────────────────────

/** Combined health status for cloud + LAN APIs. */
export interface ApiHealthStatus {
  cloudReachable: boolean | null;  // null = not yet checked
  lanReachable: boolean | null;    // null = not checked (non-Electron) or unknown
}

// ─── Module-level Health Check State ──────────────────────────────────────

let _healthStatus: ApiHealthStatus = {
  cloudReachable: null,
  lanReachable: null,
};
let _healthListeners: Array<(status: ApiHealthStatus) => void> = [];
let _cloudWentDownAt: number = 0;
let _consecutiveCloudFailures = 0;
let _consecutiveLanFailures = 0;

/**
 * Perform a combined health check: cloud API + LAN (Electron only).
 *
 * On **web**: only checks cloud (no LAN server available).
 *
 * On **Electron**:
 * - Always checks cloud first.
 * - When cloud is down, also checks LAN (localhost:3080/api/health).
 * - This lets the UI distinguish "cloud down, LAN working" (local mode)
 *   from "both down" (truly offline).
 *
 * Uses exponential backoff on cloud checks to avoid spamming ERR_CONNECTION_REFUSED.
 * LAN checks are lightweight (1.5s timeout) and only run when cloud is down.
 */
/**
 * Resolve the CLOUD API base URL for the health check.
 *
 * Round-7 fix: in Electron, getApiBaseUrl() intentionally returns the LOCAL
 * API (http://127.0.0.1:3080 — local-first). Probing it here mislabeled the
 * LOCAL API as "cloud" (cloudReachable=true even when the cloud was down, and
 * the local-mode banner could never appear). The renderer must probe the real
 * cloud URL — which the desktop main process knows (SyncService cloudBaseUrl,
 * exposed via the sync:status IPC bridge).
 */
async function resolveCloudBaseUrl(): Promise<string> {
  // 1) The sync-status IPC payload carries the engine's cloud URL.
  try {
    const w = window as any;
    if (w.electronAPI?.getSyncStatus) {
      const status = await w.electronAPI.getSyncStatus();
      const url = status?.cloudBaseUrl || status?.cloudUrl;
      if (typeof url === 'string' && url.length > 0) return url;
    }
  } catch { /* IPC bridge unavailable — fall through */ }
  // 2) Task 67: the main process injects the cloud origin at startup
  // (--blasti-cloud-url → preload). Available even when the sync engine
  // has not started yet (the old single source returned the DEV default in
  // exactly that window → the banner probed localhost:3003 and the app
  // showed "Running in local mode" while the cloud was perfectly fine).
  try {
    const injected = (window as any).electronAPI?.cloudBaseUrl;
    if (typeof injected === 'string' && injected.length > 0) return injected;
  } catch { /* fall through */ }
  // 3) Same resolution the api-client uses (NEXT_PUBLIC_CLOUD_URL, last
  // known cloud origin, native shells).
  try {
    const { getCloudApiBaseUrl } = await import('@/lib/api-client');
    const resolved = getCloudApiBaseUrl();
    if (typeof resolved === 'string' && resolved.length > 0) return resolved;
  } catch { /* fall through */ }
  // Dev default: the local cloud API used by `bun run dev:api`.
  return 'http://localhost:3003';
}

// Connection-stability round: single-flight + minimum-interval throttle for
// the health probe. Several mounted hooks/components each call
// checkApiHealth (banner, dot, reachability) and during reconnect storms
// they all fire together — piling renderer fetches onto the same probe
// endpoint and starving real requests (the fetch-pool contention Task 69
// documented). Rules: at most ONE probe in flight process-wide, and a probe
// that completed <10s ago serves its verdict to everyone else. Probes still
// mutate the module health state + notify listeners exactly as before.
let _inFlightHealthCheck: Promise<ApiHealthStatus> | null = null;
let _lastHealthCheckAt = 0;
const MIN_HEALTH_CHECK_INTERVAL_MS = 10_000;

async function checkApiHealth(): Promise<ApiHealthStatus> {
  if (_inFlightHealthCheck) return _inFlightHealthCheck;
  if (Date.now() - _lastHealthCheckAt < MIN_HEALTH_CHECK_INTERVAL_MS) {
    return { ..._healthStatus };
  }
  _inFlightHealthCheck = runHealthCheck().finally(() => {
    _lastHealthCheckAt = Date.now();
    _inFlightHealthCheck = null;
  });
  return _inFlightHealthCheck;
}

async function runHealthCheck(): Promise<ApiHealthStatus> {
  const platform = detectPlatform();
  const { isElectron } = platform;

  // ── 0. Task 69: in Electron, the sync ENGINE is the authority on cloud
  // reachability. The engine lives in the main process (no CORS, no renderer
  // fetch-pool contention) and talks to the cloud continuously — realtime
  // socket + 30s pulls with 5s timeouts. The old renderer-only HTTP probe
  // flipped to "cloud down" after two 1.5s aborts (post-failure timeout
  // hysteresis: the very first failure shortened every retry budget to
  // 1.5s, which a full DNS+TCP+HTTP round trip rarely fits) and then never
  // reliably recovered — the banner showed "Running in local mode — cloud
  // sync paused" for hours while the engine was demonstrably online,
  // pulling, and applying changes (user log 2026-10-04).
  if (isElectron) {
    try {
      const w = window as unknown as { electronAPI?: { getSyncStatus?: () => Promise<Record<string, unknown> | null> } };
      if (w.electronAPI?.getSyncStatus) {
        const status = await w.electronAPI.getSyncStatus();
        // Task 75: `cloudProbeOk` is the engine's OWN /api/health verdict,
        // probed from the MAIN process (Node fetch — CORS does not apply)
        // and refreshed every 30s by the engine even when pulls are gated
        // (fresh install, workspace not READY yet). This closes the last
        // gap in the packaged app: its page origin is http://127.0.0.1:3080,
        // so a renderer-side probe of the VPS is CROSS-ORIGIN and fails
        // forever when the server's CORS_ORIGIN allowlist does not include
        // that origin — the banner then showed "local mode" while login
        // (same-origin → local API → cloud proxy) worked perfectly.
        const probeFresh = (iso: unknown): boolean => {
          try {
            if (typeof iso !== 'string' || !iso) return false;
            return Date.now() - new Date(iso).getTime() < 5 * 60_000;
          } catch { return false; }
        };
        const engineCloudProbeOk = status?.cloudProbeOk === true && probeFresh(status?.cloudProbeAt);
        const engineOnline = !!status && (
          status.socketConnected === true ||
          (!!status.lastPullAt && !status.lastError) ||
          engineCloudProbeOk
        );
        if (engineOnline) {
          _healthStatus.cloudReachable = true;
          _healthStatus.lanReachable = null;
          _consecutiveCloudFailures = 0;
          _healthListeners.forEach((fn) => fn({ ..._healthStatus }));
          console.log(`[HealthCheck] CLOUD OK (engine verdict: ${engineCloudProbeOk ? 'main-process probe' : 'socket/pull active'}) — skipping renderer probe`);
          return { ..._healthStatus };
        }
      }
    } catch { /* IPC bridge unavailable — fall through to the HTTP probe */ }
  }

  // ── 1. Check Cloud API ───────────────────────────────────────────────
  // 0.6.151 — healthUrl lives in the OUTER scope: the catch block now logs
  // it (the error detail needs the URL) and a try-scoped let would throw
  // "healthUrl is not defined" exactly when the probe fails.
  let healthUrl = '(unresolved)';
  try {
    const controller = new AbortController();
    // Task 69: a FIXED 5s budget on every attempt. The old scheme shortened
    // retries to 1.5s after the first failure, which made recovery from a
    // single hiccup impossible (two aborts = "cloud down" hysteresis) even
    // though the same probe succeeded with 5s when the poller was fresh.
    const timeout = 5_000;
    const timer = setTimeout(() => controller.abort(), timeout);
    // Probe the REAL cloud API — never the local API. On web the base is ''
    // (relative) so XTransformPort=3003 routes through the gateway to the
    // cloud API on port 3003. /api/health is the canonical alias.
    const isElectronOrigin = typeof window !== 'undefined' &&
      (!!((window as unknown as Record<string, unknown>).electronAPI) || navigator.userAgent.includes('Electron'));
    if (isElectronOrigin) {
      healthUrl = `${await resolveCloudBaseUrl()}/api/health`;
    } else {
      const baseUrl = getApiBaseUrl();
      healthUrl = `${baseUrl}/api/health`;
      if (!baseUrl && typeof window !== 'undefined' && !isElectron && !(window as any).Capacitor) {
        healthUrl += '?XTransformPort=3003';
      }
    }
    const res = await fetch(healthUrl, { signal: controller.signal });
    clearTimeout(timer);
    _healthStatus.cloudReachable = res.ok || (res.status >= 200 && res.status < 500);
    if (_healthStatus.cloudReachable) {
      _consecutiveCloudFailures = 0; // Reset on success
      // Cloud is back — LAN status is no longer relevant
      _healthStatus.lanReachable = null;
      console.log(`[HealthCheck] CLOUD OK (${res.status}) — ${healthUrl}`);
    } else {
      console.log(`[HealthCheck] CLOUD respond ${res.status} (not OK) — ${healthUrl}`);
    }
  } catch (err) {
    _consecutiveCloudFailures++;
    // Flap resistance: a single timeout/network hiccup must NOT flip the UI
    // to "offline" — the API is demonstrably serving other requests around
    // it (pool congestion while several pollers fire at once is the usual
    // cause). Only report the cloud as down after 2 consecutive checks.
    if (_consecutiveCloudFailures >= 2) {
      _healthStatus.cloudReachable = false;
    }
    // 0.6.151 — the old line logged ONLY a counter ("CLOUD FAIL (N
    // consecutive)"), which made the exported vault useless for the
    // stuck-loading investigation: nobody could tell timeout vs DNS vs
    // refused-connection from the log. Log the real error too.
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? 'unknown');
    console.log(`[HealthCheck] CLOUD FAIL (${_consecutiveCloudFailures} consecutive) — ${healthUrl} — ${detail}`);
  }

  // ── 2. In Electron, check LAN when cloud is down ────────────────────
  // This is the key fix: instead of only knowing "cloud is down", we now
  // know whether the LAN server (port 3080) is also available.
  if (isElectron && !_healthStatus.cloudReachable) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1_500);
      const res = await fetch('http://127.0.0.1:3080/api/health', {
        signal: controller.signal,
      });
      clearTimeout(timer);
      _healthStatus.lanReachable = res.ok;
      if (_healthStatus.lanReachable) {
        _consecutiveLanFailures = 0;
        console.log(`[HealthCheck] LAN OK (3080)`);
      } else {
        console.log(`[HealthCheck] LAN respond ${res.status} (not OK)`);
      }
    } catch {
      _healthStatus.lanReachable = false;
      _consecutiveLanFailures++;
      console.log(`[HealthCheck] LAN FAIL (${_consecutiveLanFailures} consecutive)`);
    }
  }

  // Notify all listeners with updated status
  _healthListeners.forEach((fn) => fn({ ..._healthStatus }));
  console.log(`[HealthCheck] result: cloud=${_healthStatus.cloudReachable}, lan=${_healthStatus.lanReachable}, nextCheckIn=${getCheckInterval()}ms`);
  return { ..._healthStatus };
}

/**
 * Calculate the next health check interval with exponential backoff.
 *
 * - Web or cloud up: fixed 20s
 * - Electron, cloud down + LAN up: 40s → 60s → 90s → 120s (app is functional, no rush)
 * - Electron, cloud down + LAN down: 20s → 40s → 60s → 90s → 120s (more urgent)
 */
function getCheckInterval(): number {
  const { isElectron } = typeof window !== 'undefined' ? detectPlatform() : { isElectron: false };
  if (!isElectron || _consecutiveCloudFailures === 0) {
    return 20_000;
  }
  // When LAN is up, start with a higher base interval (app is functional)
  const baseInterval = _healthStatus.lanReachable ? 40_000 : 20_000;
  // Exponential backoff: base * 2^(failures-1), capped at 120s
  const backoff = Math.min(baseInterval * Math.pow(2, Math.max(0, _consecutiveCloudFailures - 1)), 120_000);
  return backoff;
}

/**
 * Hook to get combined API health status (cloud + LAN in Electron).
 * Starts a periodic check and returns the current status.
 * Uses exponential backoff in Electron when cloud is down.
 */
export function useCloudReachability(): boolean {
  const [reachable, setReachable] = useState<boolean | null>(null);

  useEffect(() => {
    // Initial check
    checkApiHealth().then((s) => setReachable(s.cloudReachable));

    // Listen for updates from other callers
    const listener = (s: ApiHealthStatus) => setReachable(s.cloudReachable);
    _healthListeners.push(listener);

    // Periodic check with dynamic interval (backoff when cloud is down in Electron)
    let timeoutId: ReturnType<typeof setTimeout>;
    const scheduleNext = () => {
      timeoutId = setTimeout(() => {
        checkApiHealth().then((s) => {
          setReachable(s.cloudReachable);
          scheduleNext();
        });
      }, getCheckInterval());
    };
    scheduleNext();

    return () => {
      _healthListeners = _healthListeners.filter((fn) => fn !== listener);
      clearTimeout(timeoutId);
    };
  }, []);

  return reachable ?? true; // Default to true to avoid flash of offline on first load
}

/**
 * Hook to get the full combined health status (cloud + LAN).
 * Use this when you need to differentiate "cloud down, LAN working" from "both down".
 */
export function useApiHealthStatus(): ApiHealthStatus {
  const [status, setStatus] = useState<ApiHealthStatus>({ cloudReachable: null, lanReachable: null });

  useEffect(() => {
    // Initial check
    checkApiHealth().then(setStatus);

    // Listen for updates
    const listener = (s: ApiHealthStatus) => setStatus(s);
    _healthListeners.push(listener);

    // Periodic check
    let timeoutId: ReturnType<typeof setTimeout>;
    const scheduleNext = () => {
      timeoutId = setTimeout(() => {
        checkApiHealth().then((s) => {
          setStatus(s);
          scheduleNext();
        });
      }, getCheckInterval());
    };
    scheduleNext();

    return () => {
      _healthListeners = _healthListeners.filter((fn) => fn !== listener);
      clearTimeout(timeoutId);
    };
  }, []);

  return status;
}

/**
 * Event-based callback for when cloud goes down (used by page.tsx to show diagnosis).
 * Module-level so it can be accessed from any component.
 */
type CloudStatusCallback = (isDown: boolean) => void;
const _cloudDownCallbacks: CloudStatusCallback[] = [];

export function onCloudStatusChange(cb: CloudStatusCallback): () => void {
  _cloudDownCallbacks.push(cb);
  return () => {
    const idx = _cloudDownCallbacks.indexOf(cb);
    if (idx >= 0) _cloudDownCallbacks.splice(idx, 1);
  };
}

// ─── Derived Status Helpers ───────────────────────────────────────────────

/**
 * Determine the effective connection mode from the health status.
 * - 'online': Cloud is reachable — everything works normally
 * - 'local-mode': Cloud down but LAN is up (Electron) — app works locally
 * - 'offline': Both cloud and LAN down — WatermelonDB fallback only
 */
export type ConnectionMode = 'online' | 'local-mode' | 'offline';

function getEffectiveMode(
  browserOnline: boolean,
  cloudReachable: boolean | null,
  lanReachable: boolean | null,
  isConnected: boolean,
): ConnectionMode {
  if (!browserOnline) return 'offline';
  if (cloudReachable === true) return 'online';
  // MOBILE AGENCY-PAGE FIX (logs-1 round): the realtime socket is a LIVE
  // connection to the API — when it is connected, the API is reachable by
  // definition. Two aborted HTTP probes during a load spike (heavy compile,
  // phone radio wake-up) must no longer label the page "You're offline"
  // while the dashboard itself was happily streaming data (the contradictory
  // offline banner + "متصل" dot the mobile report showed).
  if (isConnected) return 'online';
  if (cloudReachable === false) {
    // Cloud is down — check if we're in Electron with LAN
    if (lanReachable === true) return 'local-mode';
    if (lanReachable === false) return 'offline';
    // LAN not yet checked — assume local-mode in Electron, offline on web
    if (typeof window !== 'undefined' && navigator.userAgent.includes('Electron')) {
      return 'local-mode';
    }
    return 'offline';
  }
  // cloudReachable === null (not yet checked) — default to online
  return 'online';
}

// ─── Connection Status Banner ─────────────────────────────────────────────

/**
 * Connection status indicator that shows when the realtime connection is lost
 * or when the cloud API is unreachable.
 *
 * Displays a subtle banner at the top when offline.
 * Shows "Reconnecting..." when trying to reconnect.
 * Auto-dismisses when connection is restored.
 * When connection returns, triggers offline queue sync automatically.
 * Includes a "Diagnose" button to open the offline diagnosis panel.
 *
 * In Electron, differentiates between:
 * - **Local mode** (amber): Cloud down, but LAN server is working — app is fully functional
 * - **Offline** (red): Both cloud and LAN down — WatermelonDB fallback only
 */
export function ConnectionStatus() {
  const { isConnected, connectionStatus } = useRealtime();
  const { t } = useLanguage();
  const isBrowserOnline = useOnlineStatus();
  const { cloudReachable, lanReachable } = useApiHealthStatus();
  const [showRestored, setShowRestored] = useState(false);
  const [dismissBanner, setDismissBanner] = useState(false);
  const { pendingCount, syncNow } = useOfflineSync();

  // Detect cloud going down for the first time → notify listeners
  const wasCloudUpRef = useRef(true);
  useEffect(() => {
    if (cloudReachable === true) {
      wasCloudUpRef.current = true;
      _cloudWentDownAt = 0;
    } else if (cloudReachable === false && wasCloudUpRef.current) {
      // Cloud just went down
      wasCloudUpRef.current = false;
      _cloudWentDownAt = Date.now();
      _cloudDownCallbacks.forEach((cb) => cb(true));
    }
  }, [cloudReachable]);

  // Track when connection is restored after being offline
  const prevOfflineRef = useRef(false);
  useEffect(() => {
    const mode = getEffectiveMode(isBrowserOnline, cloudReachable, lanReachable, isConnected);
    const wasOffline = prevOfflineRef.current;

    if (mode === 'offline') {
      prevOfflineRef.current = true;
    } else if (wasOffline) {
      // Connection was restored after being offline
      prevOfflineRef.current = false;

      // Reset dismiss state when coming back online
      setDismissBanner(false);

      // Trigger offline queue sync when coming back online
      if (pendingCount > 0) {
        syncNow().catch(() => {});
      }

      // Notify listeners cloud is back
      _cloudDownCallbacks.forEach((cb) => cb(false));

      // Show "Connection restored" banner
      const showTimer = setTimeout(() => {
        setShowRestored(true);
      }, 0);
      const hideTimer = setTimeout(() => {
        setShowRestored(false);
      }, 3000);
      return () => {
        clearTimeout(showTimer);
        clearTimeout(hideTimer);
      };
    }
  }, [isBrowserOnline, cloudReachable, lanReachable, isConnected, pendingCount, syncNow]);

  // Derive UI state from health status
  const mode = getEffectiveMode(isBrowserOnline, cloudReachable, lanReachable, isConnected);
  const isReconnecting = isBrowserOnline && !isConnected && connectionStatus === 'connecting';

  // Show banner when: offline, local-mode, reconnecting, or just restored
  // But allow dismissal for non-critical states (local-mode, reconnecting)
  const showBanner = !dismissBanner && (mode === 'offline' || mode === 'local-mode' || isReconnecting || showRestored);

  return (
    <AnimatePresence>
      {showBanner && (
        <motion.div
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: 'auto', opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.3, ease: 'easeInOut' }}
          className="overflow-hidden"
        >
          <div
            className={`flex items-center justify-between gap-2 px-4 py-2 text-xs font-medium ${
              showRestored
                ? 'bg-emerald-500 text-white'
                : mode === 'offline'
                ? 'bg-rose-500 text-white'
                : mode === 'local-mode'
                ? 'bg-amber-500 text-white'
                : 'bg-amber-500 text-white'
            }`}
          >
            <div className="flex items-center gap-2">
              {showRestored ? (
                <>
                  <Wifi className="h-3.5 w-3.5" />
                  <span>{t('connectionRestored')}</span>
                  {pendingCount > 0 && (
                    <span className="opacity-80">{t('syncPendingItems', { n: String(pendingCount) })}</span>
                  )}
                </>
              ) : mode === 'offline' ? (
                <>
                  <WifiOff className="h-3.5 w-3.5" />
                  <span>{t('offlineBanner')}</span>
                  {pendingCount > 0 && (
                    <span className="opacity-80">{t('syncPendingItems', { n: String(pendingCount) })}</span>
                  )}
                </>
              ) : mode === 'local-mode' ? (
                <>
                  <Monitor className="h-3.5 w-3.5" />
                  <span>{t('localModeBanner')}</span>
                  <Server className="h-3 w-3 opacity-70" />
                </>
              ) : isReconnecting ? (
                <>
                  <motion.div
                    animate={{ rotate: 360 }}
                    transition={{ duration: 1, repeat: Infinity, ease: 'linear' }}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                  </motion.div>
                  <span>{t('reconnecting')}</span>
                </>
              ) : null}
            </div>
            {/* Diagnose button for local-mode/offline/reconnecting banners */}
            {(mode === 'local-mode' || mode === 'offline' || isReconnecting) && isBrowserOnline && (
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => {
                    // Dispatch custom event to open diagnosis panel
                    window.dispatchEvent(new CustomEvent('blasti:show-diagnosis'));
                  }}
                  className="h-6 px-2 rounded-full flex items-center gap-1 bg-white/20 hover:bg-white/30 transition-colors text-[11px] font-medium"
                >
                  <Stethoscope className="h-3 w-3" />
                  {t('diagnose')}
                </button>
                <button
                  onClick={() => setDismissBanner(true)}
                  className="h-5 w-5 rounded-full flex items-center justify-center hover:bg-white/20 transition-colors"
                  aria-label={t('dismiss')}
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            )}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/**
 * A small dot indicator showing the realtime connection status.
 * Green when connected, gray/amber when not.
 * Designed to be placed subtly in headers.
 */
export function ConnectionDot() {
  const { isConnected, connectionStatus } = useRealtime();
  const { cloudReachable, lanReachable } = useApiHealthStatus();
  const isBrowserOnline = useOnlineStatus();

  const mode = getEffectiveMode(isBrowserOnline, cloudReachable, lanReachable, isConnected);

  return (
    <span
      className={`inline-block h-2 w-2 rounded-full transition-colors duration-300 ${
        mode === 'offline'
          ? 'bg-rose-500'
          : mode === 'local-mode'
          ? 'bg-amber-500'
          : isConnected
          ? 'bg-emerald-500'
          : connectionStatus === 'connecting'
          ? 'bg-amber-500 animate-pulse'
          : 'bg-gray-400'
      }`}
      title={
        mode === 'offline'
          ? 'Offline'
          : mode === 'local-mode'
          ? 'Local mode (cloud unavailable)'
          : isConnected
          ? 'Connected'
          : connectionStatus === 'connecting'
          ? 'Reconnecting...'
          : 'Disconnected'
      }
    />
  );
}
