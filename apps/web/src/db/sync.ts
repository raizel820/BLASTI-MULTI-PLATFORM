/**
 * BLASTI WatermelonDB Sync Engine — LAN-First with Cloud Fallback
 *
 * This sync engine automatically detects BLASTI desktop servers on the LAN
 * and routes sync traffic to them when available. This enables true
 * offline-first operation: kiosks and tablets sync with the desktop's
 * local SQLite cache via the LAN, and the desktop's own cloud-sync loop
 * handles pushing changes to the remote server.
 *
 * Sync routing priority:
 *   1. If a BLASTI desktop is discovered on LAN → sync to desktop (port 3080)
 *   2. Otherwise → sync to cloud /api/sync/*
 *
 * The desktop speaks the exact same WatermelonDB sync protocol as the cloud,
 * so the client code is identical — only the base URL changes.
 *
 * Uses dynamic imports for all WatermelonDB code to avoid bundling
 * browser-only modules during SSR compilation.
 */

'use client';

import type { Database } from '@nozbe/watermelondb';
import { buildCloudUrl } from '@/lib/api-client';
import { isRevoked, setRevoked, clearRevoked } from '@/lib/authz-state';
import { diag } from '@/lib/diag-log';
import { onResume } from '@/lib/resume-refresh';
// 0.6.127 — release phone builds bake NEXT_PUBLIC_SERVER_DISCOVERY=0: no LAN
// sweep, no manual override. The sync engine previously never consulted the
// flag (only the request pipeline did) and kept probing.
import { SERVER_DISCOVERY_LOCKED } from '@/lib/native-cloud-resolver';
import { IN_APP_PAYMENTS_ENABLED } from '@/lib/app-edition';

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * HTTP error with status — lets the engine distinguish "route not found"
 * (the desktop local API predates the WatermelonDB sync endpoints) from
 * auth/agency errors and fall back to the cloud accordingly.
 */
class SyncHttpError extends Error {
  status: number;
  /** Machine-readable error code from the body (e.g. AUTHORIZATION_REVOKED). */
  code: string | null = null;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'SyncHttpError';
  }
}

/**
 * One model's slice of a pull response. Accepts BOTH wire shapes:
 *   - protocol-v2 (cloud): { changed: [...full rows...], deleted: [...ids] }
 *   - legacy (LAN/desktop): { created: [...], updated: [...], deleted: [...ids] }
 */
interface PullPageBucket {
  changed?: unknown[];
  created?: unknown[];
  updated?: unknown[];
  deleted?: unknown[];
}

export interface SyncStatus {
  lastSync: string | null;
  isSyncing: boolean;
  pendingChanges: number;
  lastError: string | null;
  syncTarget: 'lan' | 'cloud' | 'unknown';
  lanServerIp: string | null;
  lanServerPort: number | null;
}

export interface SyncEvent {
  type: 'sync-start' | 'sync-progress' | 'sync-complete' | 'sync-error' | 'target-changed';
  status?: SyncStatus;
  error?: string;
  syncTarget?: 'lan' | 'cloud';
}

type SyncEventListener = (event: SyncEvent) => void;

// ─── Constants ──────────────────────────────────────────────────────────────

const LAST_SYNC_KEY = 'blasti-wdb-last-sync';
// Sync-speed 0.6.48 — the incremental cursor-based pull is cheap (only rows
// newer than the last sequence), so the old 5-minute ceiling mostly added
// staleness for nothing. 2 minutes keeps every shell visibly fresher; the
// realtime push channel, the resume-refresh bus AND the engine's own
// resume reaction (0.6.49) cover the fast path.
const DEFAULT_SYNC_INTERVAL_MS = 2 * 60 * 1000; // 2 minutes
// 0.6.49 — steady-sync round:
//   • Backoff — a failing target (offline, dead LAN host, cloud blip) no
//     longer retries at the full cadence; the delay doubles per consecutive
//     failure up to this ceiling and resets on the first success.
const MAX_SYNC_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes
//   • Resume reaction — returning to the foreground triggers ONE immediate
//     incremental pull (throttled to this gap so tab flapping doesn't
//     machine-gun the server); the 2-min loop continues on top of it.
const RESUME_SYNC_MIN_GAP_MS = 20_000;
const LAN_PROBE_INTERVAL_MS = 30 * 1000; // Re-probe LAN every 30s
const LAN_PROBE_TIMEOUT_MS = 2000; // 2s timeout for LAN server probe
const LAN_SYNC_BASE_PATH = '/api/sync'; // Same path on desktop LAN server
const LAN_UNSUPPORTED_COOLDOWN_MS = 5 * 60 * 1000; // Retry LAN sync 5 min after a 404
// PRODUCTION-FIX cooldowns (2026-11 logs):
//   • LAN 401 AUTH_TOKEN_MISMATCH — the desktop local API keeps its session
//     in MEMORY ONLY, so every app update/API restart drops it; until the
//     adopt/restore flow heals the renderer token, the old code re-hit the
//     same 401 on every 2-min cycle forever ([SyncEngine] Sync failed:
//     Invalid session token). Cool the LAN target down for this window;
//     status probing continues and the session-adopt flow still heals.
//   • Cloud 400 "agencyId is required for SUPER_ADMIN pull" — a stale
//     persisted role can slip past the role skip-guard; after the first 400,
//     block cloud pulls for this window instead of 400ing every cycle.
//     Both clear on the next successful login (resumeAfterAuth).
const LAN_AUTH_MISMATCH_COOLDOWN_MS = 5 * 60 * 1000;
const CLOUD_AGENCY_SCOPE_COOLDOWN_MS = 60 * 1000;
// Task 41 — hard budget for the inline LAN discovery on the sync path.
// quickDiscover() includes a 254-IP subnet scan (1.5 s timeout per IP,
// batches of 10 → up to ~40 s) which stalled EVERY sync cycle on devices
// with no desktop app running — the direct cause of "syncing takes some
// time" after login. The race keeps the cheap strategies (cache, localhost,
// mDNS) inside the budget and lets a running scan finish in the background
// (it caches its result for the next probe/cycle).
const LAN_DISCOVERY_BUDGET_MS = 3500;
// Task 33-E: cloud protocol-v2 pull cursor + pagination. The cloud's
// POST /api/sync/pull expects { sinceSequence } and answers with
// pageLastSequence + hasMore; we persist the safe cursor and page through
// hasMore responses (bounded per cycle). Stored in localStorage — cleared on
// login/logout (store) so a new account/agency always re-pulls from 0.
const SYNC_CURSOR_KEY = 'blasti-sync-cursor';
const MAX_PULL_PAGES_PER_CYCLE = 5;

const isBrowser = typeof window !== 'undefined';

// ─── Sync Engine Class ──────────────────────────────────────────────────────

class SyncEngine {
  private listeners: Set<SyncEventListener> = new Set();
  private isSyncing: boolean = false;
  // 0.6.49 — holds a setTimeout handle now (self-scheduling cycle chain
  // replaces the fixed setInterval so failures can back off and successes
  // reset). `periodicRunning` distinguishes "stopped" from "timer pending" —
  // while a sync is IN FLIGHT the handle is null but the loop is alive.
  private syncIntervalId: ReturnType<typeof setTimeout> | null = null;
  private periodicRunning: boolean = false;
  private consecutiveFailures: number = 0;
  private lastResumeSyncAt: number = 0;
  private lastPaymentSyncAt: number = 0;
  private lastPullRowCount: number = 0;
  private resumeUnsubscribe: (() => void) | null = null;
  private paymentSettledHandler: ((e: Event) => void) | null = null;
  private lanProbeIntervalId: ReturnType<typeof setInterval> | null = null;
  private lastError: string | null = null;

  // LAN server state
  private lanServerUrl: string | null = null;  // e.g. 'http://192.168.1.50:3080'
  private lanServerIp: string | null = null;
  private lanServerPort: number | null = null;
  private lastLanProbeAt: number = 0;

  // When the discovered LAN server answers 404 on /api/sync/pull (an older
  // desktop build whose local API has no WatermelonDB sync routes), stop
  // targeting it for sync for a while instead of failing every cycle with
  // "Sync failed: Not found". Status probing continues so we recover
  // automatically when the desktop app is updated/restarted.
  private lanSyncUnsupportedUntil: number = 0;

  // PRODUCTION FIX — after a LAN AUTH_TOKEN_MISMATCH (local API restarted,
  // memory-only session dropped), stop targeting the LAN server for this
  // window so the stale renderer token cannot 401-spam every 2-min cycle.
  private lanAuthMismatchUntil: number = 0;
  // PRODUCTION FIX — after the cloud 400s a pull with "agencyId is required
  // for SUPER_ADMIN pull", pause cloud pulls for this window (stale persisted
  // role slipped past the skip-guard). Cleared on the next login.
  private cloudAgencyScopeBlockedUntil: number = 0;

  // Task 33-E — explicit-rejection awareness. When the cloud rejects the
  // session (401/403), sync must NOT retry forever: in Electron we pause and
  // let the desktop revocation flow (Task 33-C) confirm; in the browser we
  // heal-or-revoke and stop until the next successful login. Cleared by
  // resumeAfterAuth() (wired to the store's setSessionToken).
  private revokedSession: boolean = false;
  private lastDatabase: Database | null = null;
  private lastIntervalMs: number = DEFAULT_SYNC_INTERVAL_MS;

  /** Persisted protocol-v2 pull cursor (cloud pageLastSequence). */
  private getSyncCursor(): number | null {
    if (!isBrowser) return null;
    try {
      const raw = localStorage.getItem(SYNC_CURSOR_KEY);
      if (!raw) return null;
      const n = parseInt(raw, 10);
      return Number.isFinite(n) && n >= 0 ? n : null;
    } catch {
      return null;
    }
  }

  private setSyncCursor(seq: number): void {
    if (!isBrowser) return;
    try {
      localStorage.setItem(SYNC_CURSOR_KEY, String(seq));
    } catch {
      // ignore
    }
  }

  /** Drop the pull cursor — call on login/logout so a new account re-pulls fully. */
  clearSyncCursor(): void {
    if (!isBrowser) return;
    try {
      localStorage.removeItem(SYNC_CURSOR_KEY);
    } catch {
      // ignore
    }
  }

  /**
   * Task 41 — the persisted session user's agencyId (zustand store mirror in
   * localStorage 'blasti-app'). The CLOUD refuses SUPER_ADMIN pulls/pushes
   * without an explicit agencyId ("agencyId is required for SUPER_ADMIN
   * pull", 400) — the cloud login resolves the admin's agency into
   * user.agencyId, so forward it. Non-admin users are resolved server-side
   * from their own session; sending it is harmless (validated access).
   */
  private getStoredUserAgencyId(): string | null {
    if (!isBrowser) return null;
    try {
      const storeData = localStorage.getItem('blasti-app');
      if (!storeData) return null;
      const parsed = JSON.parse(storeData);
      const agencyId = parsed?.state?.user?.agencyId;
      return typeof agencyId === 'string' && agencyId ? agencyId : null;
    } catch {
      return null;
    }
  }

  /**
   * Hotfix 0.6.12 — the persisted session user's role (same zustand mirror).
   * Used to detect sessions the cloud can NEVER serve a pull for, so the
   * engine can skip them gracefully instead of 400-ing every cycle.
   */
  private getStoredUserRole(): string | null {
    if (!isBrowser) return null;
    try {
      const storeData = localStorage.getItem('blasti-app');
      if (!storeData) return null;
      const parsed = JSON.parse(storeData);
      const role = parsed?.state?.user?.role;
      return typeof role === 'string' && role ? role : null;
    } catch {
      return null;
    }
  }

  private emit(event: SyncEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (e) {
        console.error('[SyncEngine] Listener error:', e);
      }
    }
  }

  onEvent(listener: SyncEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getLastSyncTimestamp(): string | null {
    if (!isBrowser) return null;
    try {
      return localStorage.getItem(LAST_SYNC_KEY);
    } catch {
      return null;
    }
  }

  private setLastSyncTimestamp(ts: string): void {
    if (!isBrowser) return;
    try {
      localStorage.setItem(LAST_SYNC_KEY, ts);
    } catch {
      // ignore
    }
  }

  getStatus(): SyncStatus {
    return {
      lastSync: this.getLastSyncTimestamp(),
      isSyncing: this.isSyncing,
      pendingChanges: 0,
      lastError: this.lastError,
      syncTarget: this.lanServerUrl ? 'lan' : 'cloud',
      lanServerIp: this.lanServerIp,
      lanServerPort: this.lanServerPort,
    };
  }

  private getAuthToken(): string | null {
    if (!isBrowser) return null;
    try {
      const native = localStorage.getItem('blasti-session-token');
      if (native) return native;
      const nextAuth = localStorage.getItem('next-auth.session-token');
      if (nextAuth) return nextAuth;
      // Web: the cloud JWT lives in the persisted zustand store
      // ('blasti-app' → state.sessionToken). Without this fallback the web
      // sync engine never found a token and silently skipped every cycle.
      const storeData = localStorage.getItem('blasti-app');
      if (storeData) {
        try {
          const parsed = JSON.parse(storeData);
          return parsed?.state?.sessionToken || null;
        } catch {
          return null;
        }
      }
      return null;
    } catch {
      return null;
    }
  }

  // ─── LAN Server Discovery ──────────────────────────────────────────────────

  /**
   * Try to discover a BLASTI desktop server on the LAN.
   * Uses the lan-discovery module which listens for UDP beacons.
   * Falls back to probing common LAN IPs on port 3080.
   */
  private async probeLanServer(): Promise<string | null> {
    if (!isBrowser) return null;
    // 0.6.127 — PRODUCTION LOCK: locked builds (release phone APKs) talk ONLY
    // to the baked cloud URL. The engine used to ignore the flag, so every
    // customer phone swept the LAN (/24 × 4 fallback subnets ≈ up to 1,000
    // plain-HTTP probes at 48-way concurrency + a WebRTC IP-gathering pass)
    // EVERY 30 SECONDS for the whole session — the single biggest source of
    // navigation jank and battery drain on mobile.
    if (SERVER_DISCOVERY_LOCKED) return null;
    if (!navigator.onLine) {
      // When offline, we MUST use LAN sync if available
      // Don't skip the probe just because the internet is down
    }

    const now = Date.now();
    if (now - this.lastLanProbeAt < 5000) {
      // Throttle: don't probe more than once per 5 seconds
      return this.lanServerUrl;
    }
    this.lastLanProbeAt = now;

    // Strategy 0: In Electron, always try the local API on 127.0.0.1:3080 first.
    // This is the desktop app's own embedded API — no discovery needed.
    const isElectron = !!(window as any).electronAPI;
    if (isElectron) {
      const localApiUrl = 'http://127.0.0.1:3080';
      const isAlive = await this._probeSyncEndpoint(localApiUrl);
      if (isAlive) {
        this._setLanServer(localApiUrl, '127.0.0.1', 3080);
        return localApiUrl;
      }
    }

    // Strategy 0b: Never run a 9-subnet / 254-IP LAN sweep automatically from a
    // public HTTPS web browser (e.g. https://blastidz.online). Browsers block
    // mixed-content HTTP LAN probes and exhaust the HTTP connection pool for
    // 6-7s per sweep, degrading page navigation. Only native shells (Electron /
    // Capacitor) or loopback/private-LAN web origins should auto-discover LAN.
    const isCapacitor = !!(window as any).Capacitor;
    const host = typeof window !== 'undefined' ? window.location.hostname : '';
    const isLocalOrLanHost =
      host === 'localhost' ||
      host === '127.0.0.1' ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith('.local');
    if (!isElectron && !isCapacitor && !isLocalOrLanHost) {
      return null;
    }

    // Strategy 1: Check cached LAN server from discovery module
    try {
      const { getCachedServer, quickDiscover } = await import('@/lib/lan-discovery');
      let server = getCachedServer();
      if (!server) {
        // Task 41 — bounded discovery: never let the 254-IP subnet scan
        // stall the sync path (see LAN_DISCOVERY_BUDGET_MS). If the scan
        // hasn't answered within the budget, Strategy 2's cheap derived-URL
        // probes decide THIS cycle; the background scan still caches any
        // desktop it eventually finds for the next probe.
        server = await Promise.race([
          quickDiscover().catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), LAN_DISCOVERY_BUDGET_MS)),
        ]);
      }
      if (server && server.ip && (server.apiPort || server.port)) {
        const port = server.apiPort || server.port;
        // Skip servers on cloud/web ports (3000, 3003) — those are not LAN sync servers
        if (port === 3000 || port === 3003) {
          console.log('[SyncEngine] Skipping discovered server on cloud port:', port);
        } else {
          const url = `http://${server.ip}:${port}`;
          const isAlive = await this._probeSyncEndpoint(url);
          if (isAlive) {
            this._setLanServer(url, server.ip, port);
            return url;
          }
        }
      }
    } catch {
      // lan-discovery not available, fall through to manual probe
    }

    // Strategy 2: Probe known LAN IPs (from localStorage cache or current origin)
    const candidates = this._getLanCandidateUrls();
    for (const url of candidates) {
      const isAlive = await this._probeSyncEndpoint(url);
      if (isAlive) {
        try {
          const u = new URL(url);
          this._setLanServer(url, u.hostname, parseInt(u.port, 10));
          return url;
        } catch {
          // invalid URL
        }
      }
    }

    // No LAN server found
    if (this.lanServerUrl) {
      console.log('[SyncEngine] LAN server no longer available — switching to cloud');
      this._clearLanServer();
    }
    return null;
  }

  /**
   * Probe a LAN server's /api/sync/status endpoint to verify it's alive
   * and is a BLASTI sync server.
   */
  private async _probeSyncEndpoint(baseUrl: string): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), LAN_PROBE_TIMEOUT_MS);

      const response = await fetch(`${baseUrl}/api/sync/status`, {
        method: 'GET',
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!response.ok) return false;
      const data = await response.json();
      return data.service === 'blasti-lan-sync' || data.local?.ready === true;
    } catch {
      return false;
    }
  }

  /**
   * Get candidate LAN server URLs to probe.
   * Includes cached server from localStorage + the LAN API port derived
   * from the current page origin (if served from the desktop app).
   *
   * IMPORTANT: We do NOT add the page origin itself as a candidate because:
   * - In Electron dev, the origin is localhost:3000 (Next.js dev server)
   *   which does NOT serve /api/sync/status — the local API is on port 3080.
   * - Adding the origin causes 404 spam in the Next.js dev server logs.
   */
  private _getLanCandidateUrls(): string[] {
    const candidates: string[] = [];

    // For Electron: always try 127.0.0.1:3080 (the embedded local API)
    const isElectron = !!(window as any).electronAPI;
    if (isElectron) {
      candidates.push('http://127.0.0.1:3080');
    }

    // Cached server from previous discovery
    try {
      const cached = localStorage.getItem('blasti-lan-server-cache');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed.url) {
          // Skip cached URLs pointing to the Next.js dev server (port 3000/3003)
          // — those never serve /api/sync/status
          try {
            const u = new URL(parsed.url);
            const port = parseInt(u.port, 10);
            if (port === 3000 || port === 3003) {
              console.log('[SyncEngine] Skipping cached URL pointing to dev server:', parsed.url);
              localStorage.removeItem('blasti-lan-server-cache');
            } else if (!candidates.includes(parsed.url)) {
              candidates.push(parsed.url);
            }
          } catch {
            candidates.push(parsed.url);
          }
        }
      }
    } catch {}

    // Current page origin (if we're being served from the desktop app)
    if (typeof window !== 'undefined' && window.location) {
      const origin = window.location.origin;
      const isElectron = !!(window as any).electronAPI;
      const isLanIp = origin.includes('192.168.') || origin.includes('10.') ||
                      (origin.includes('172.') && parseInt(origin.split('.')[1] || '0') >= 16);
      if (isElectron || isLanIp) {
        // Derive the LAN API URL by replacing the web port with 3080.
        // Only add this derived URL, NOT the origin itself — the origin
        // is the Next.js web server which does not have sync endpoints.
        const lanUrl = origin.replace(':3000', ':3080').replace(':3003', ':3080');
        if (lanUrl !== origin && !candidates.includes(lanUrl)) {
          candidates.push(lanUrl);
        }
      }
    }

    return candidates;
  }

  private _setLanServer(url: string, ip: string, port: number): void {
    const wasLan = this.lanServerUrl !== null;
    this.lanServerUrl = url;
    this.lanServerIp = ip;
    this.lanServerPort = port;

    // Cache for future probes
    try {
      localStorage.setItem('blasti-lan-server-cache', JSON.stringify({ url, ip, port }));
    } catch {}

    if (!wasLan) {
      console.log(`[SyncEngine] LAN server found — syncing to ${url}`);
      this.emit({ type: 'target-changed', syncTarget: 'lan', status: this.getStatus() });
    }
  }

  private _clearLanServer(): void {
    this.lanServerUrl = null;
    this.lanServerIp = null;
    this.lanServerPort = null;
    try {
      localStorage.removeItem('blasti-lan-server-cache');
    } catch {}
    this.emit({ type: 'target-changed', syncTarget: 'cloud', status: this.getStatus() });
  }

  /**
   * Get the sync base URL for this sync cycle.
   * Returns the LAN server URL if available, otherwise the cloud URL (relative path).
   */
  private async getSyncBaseUrl(): Promise<{ baseUrl: string; target: 'lan' | 'cloud' }> {
    const lanUrl = await this.probeLanServer();
    if (
      lanUrl &&
      Date.now() >= this.lanSyncUnsupportedUntil &&
      Date.now() >= this.lanAuthMismatchUntil
    ) {
      return { baseUrl: lanUrl, target: 'lan' };
    }
    // Cloud target: resolved by the shared cloud-URL helper — absolute
    // http://localhost:3003 on a loopback host, relative + XTransformPort
    // behind a single-port gateway.
    return { baseUrl: '', target: 'cloud' };
  }

  /**
   * Build a full URL for a sync endpoint.
   * LAN target → absolute URL on the desktop server.
   * Cloud target → routed through the shared cloud-URL builder (direct
   * :3003 on loopback, gateway-hinted relative path otherwise).
   */
  private _buildUrl(baseUrl: string, path: string, target: 'lan' | 'cloud'): string {
    if (target === 'lan' && baseUrl) return `${baseUrl}${path}`;
    return buildCloudUrl(path);
  }

  // ─── Main Sync Cycle ────────────────────────────────────────────────────────

  /**
   * Perform a full sync cycle using WatermelonDB's synchronize().
   * Dynamically imports the synchronize function to avoid SSR bundling issues.
   */
  async sync(database: Database, isRetry: boolean = false): Promise<void> {
    if (this.isSyncing) return;
    if (!isBrowser) return;

    // Task 33-E — short-circuit while the session is rejected. The soft flag
    // is set by handleAuthRejected (cloud 401/403) or via authz-state
    // (electronAPI.onAuthRevoked → auth-provider → setRevoked). A successful
    // setSessionToken/login calls resumeAfterAuth() which clears both, so a
    // legitimate re-login re-enables sync.
    if (this.revokedSession || isRevoked()) {
      console.log('[SyncEngine] Session revoked — skipping sync until re-login');
      diag('sync-skip', { why: 'revoked' });
      return;
    }

    this.lastDatabase = database;

    // Task 41 — claim the cycle BEFORE the (up to LAN_DISCOVERY_BUDGET_MS)
    // LAN-discovery await in getSyncBaseUrl(). Two overlapping sync() calls
    // used to both pass the guard while discovery was pending and race into
    // synchronize(), which aborts the later one with the fatal
    // "Concurrent synchronization is not allowed" error.
    this.isSyncing = true;
    this.lastError = null;
    this.emit({ type: 'sync-start', status: this.getStatus() });

    // Check connectivity — but only skip if BOTH internet AND LAN are down
    const { baseUrl, target } = await this.getSyncBaseUrl();
    const syncStartedAt = Date.now();
    diag('sync-start', { target, baseUrl: target === 'lan' ? baseUrl : undefined });

    // Task 41 — set when the LAN target answered 404 on the sync endpoints:
    // after the finally releases the claim, ONE retry runs against the cloud.
    // Declared here (not inside try) so the post-finally retry can read it.
    let retryAgainstCloud = false;

    if (target === 'cloud' && !navigator.onLine) {
      console.log('[SyncEngine] Offline and no LAN server — skipping sync');
      diag('sync-skip', { why: 'offline-no-lan', target });
      // Early return outside the try/finally — release the claim manually.
      this.isSyncing = false;
      return;
    }

    try {
      const token = this.getAuthToken();
      if (!token) {
        console.log('[SyncEngine] No auth token — skipping sync');
        diag('sync-skip', { why: 'no-token', target });
        this.emit({ type: 'sync-complete', status: this.getStatus() });
        return;
      }

      // Hotfix 0.6.12 — sessions with NO agency scope can never be served a
      // cloud pull: the change feed is agency-scoped and the server 400s any
      // pull whose user resolves to no agency ("agencyId is required for
      // SUPER_ADMIN pull"). That hit TWO roles every cycle:
      //   - SUPER_ADMIN with no agencyId in the stored session (stale login
      //     predating the login-time agency resolution, or an admin whose
      //     account has no agency at all), and
      //   - CUSTOMER (never carries an agency — the pull always 400'd, which
      //     also meant pushChanges never ran for them anyway, since the WDB
      //     synchronize() throws on the failed pull before pushing).
      // Skipping gracefully keeps the boot gate healthy (sync-done instead of
      // sync-error) and stops the recurring 400 spam in the diagnostics dump.
      // AGENCY_OWNER/STAFF are NOT skipped: the server resolves their agency
      // from the DB, and a missing stored agencyId is normal for them.
      // SUPER_ADMINs WITH an agencyId (fresh login) still sync normally.
      if (target === 'cloud' && !this.getStoredUserAgencyId()) {
        const role = this.getStoredUserRole();
        if (role === 'SUPER_ADMIN' || role === 'CUSTOMER') {
          console.log(`[SyncEngine] ${role} session has no agency scope — agency-scoped sync not applicable, skipping`);
          diag('sync-skip', { why: 'no-agency-scope', target, role });
          this.emit({ type: 'sync-complete', status: this.getStatus() });
          return;
        }
      }
      // PRODUCTION FIX — cooldown after a cloud "agencyId is required" 400:
      // a stale persisted role (server sees SUPER_ADMIN, stored state does
      // not) used to 400 every cycle. During the cooldown, skip cloud sync
      // entirely; re-login clears the block via resumeAfterAuth.
      if (target === 'cloud' && Date.now() < this.cloudAgencyScopeBlockedUntil) {
        console.log('[SyncEngine] Cloud agency-scope cooldown active — skipping this cycle (re-login clears)');
        diag('sync-skip', { why: 'cloud-agency-cooldown', target });
        this.emit({ type: 'sync-complete', status: this.getStatus() });
        return;
      }

      const lastPulledAt = this.getLastSyncTimestamp();

      // Dynamic import of synchronize — avoids bundling WDB for SSR.
      // CRITICAL: WatermelonDB exports `synchronize` from the `/sync` subpath
      // ONLY — the main entry does NOT re-export it (verified on 0.28.0).
      // The old `import('@nozbe/watermelondb')` destructured `undefined` and
      // every sync cycle failed with "SyncEngine] Sync failed: synchronize
      // is not a function".
      const { synchronize } = await import('@nozbe/watermelondb/sync');

      console.log(`[SyncEngine] Syncing via ${target.toUpperCase()}${baseUrl ? ` (${baseUrl})` : ''}`);

      // WatermelonDB 0.28 synchronize takes a SINGLE SyncArgs object
      // ({ database, pullChanges, pushChanges, ... }) — the legacy
      // two-argument call shape would destructure `database` from the
      // Database instance and crash inside the sync impl.
      await synchronize({
        database,

        pullChanges: async ({ lastPulledAt: wdbLastPulledAt }) => {
          const since = wdbLastPulledAt || lastPulledAt;
          console.log('[SyncEngine] Pulling changes since:', since);

          // Task 33-E — protocol-v2 adaptation: the cloud pull expects
          // { sinceSequence } (it IGNORES lastPulledAt — that field only made
          // sense to the legacy LAN protocol) and answers with a page of
          // changes + pageLastSequence + hasMore. We page through hasMore
          // responses (bounded) and advance the persisted cursor only AFTER
          // the rows are applied (onDidPullChanges below), so a failed apply
          // never skips a page. MISMATCH NOTE (documented, not redesigned in
          // this pass): the retention/reconcile signal (cursor older than the
          // feed's oldestAvailableSequence) is not implemented — if the server
          // ever truncates the feed, a manual logout/login (which clears the
          // cursor) forces a full re-pull.
          let pageCursor = target === 'cloud' ? this.getSyncCursor() : null;
          let collected: Record<string, PullPageBucket> = {};
          let timestamp: number | null = null;
          let latestPageSequence: number | null = null;

          for (let page = 0; page < MAX_PULL_PAGES_PER_CYCLE; page++) {
            const body: Record<string, unknown> = {
              lastPulledAt: since ?? undefined, // legacy LAN servers; ignored by the cloud
            };
            if (target === 'cloud' && pageCursor != null) {
              body.sinceSequence = pageCursor;
            }
            // Task 41 — SUPER_ADMIN pulls REQUIRE an explicit agencyId (the
            // cloud refuses to guess — 400 "agencyId is required for
            // SUPER_ADMIN pull"). The cloud login already resolves the
            // admin's first agency into user.agencyId; forward it. Non-admin
            // users are resolved server-side; sending it is harmless.
            if (target === 'cloud') {
              const sessionAgencyId = this.getStoredUserAgencyId();
              if (sessionAgencyId) body.agencyId = sessionAgencyId;
            }

            const response = await fetch(this._buildUrl(baseUrl, '/api/sync/pull', target), {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              credentials: 'include',
              body: JSON.stringify(body),
            });

            if (!response.ok) {
              const errorData = await response.json().catch(() => ({}));
              throw syncHttpErrorFromResponse(response.status, errorData, `Pull failed with status ${response.status}`);
            }

            const data = await response.json().catch(() => null);
            if (!data || typeof data !== 'object') {
              throw new SyncHttpError(0, 'Pull returned an invalid JSON body');
            }

            collected = mergePullPage(collected, data.changes);
            // WDB requires a non-zero NUMBER timestamp; the cloud returns an
            // ISO string. Convert (also tolerate servers already sending ms).
            const ts = toEpochMs(data.timestamp);
            if (ts != null) timestamp = ts;

            if (target !== 'cloud') break; // legacy LAN protocol — single page

            const seq = typeof data.pageLastSequence === 'number' ? data.pageLastSequence : null;
            if (seq != null) latestPageSequence = seq;
            // Keep pulling only while the server reports more pages AND its
            // safe cursor advances (guards against legacy/non-advancing loops).
            if (data.hasMore !== true || seq == null || seq <= (pageCursor ?? 0)) break;
            pageCursor = seq;
          }

          // Local existence index lets the transformer split v2 `changed` rows
          // into WDB's created/updated buckets cleanly (no update-nonexistent
          // log spam). Any failure → null → safe all-`updated` upsert fallback.
          let localIdIndex: Map<string, Set<string>> | null = null;
          try {
            localIdIndex = await buildLocalIdIndex(database, collected);
          } catch {
            localIdIndex = null;
          }

          const changes = transformPullChanges(collected, { localIdIndex });

          // 0.6.49 — remember whether this cycle actually landed rows, so the
          // success path can soft-stale the REST caches ONLY when the local
          // copy advanced (an empty pull must not churn every mounted view).
          // ROOT FIX (production: 287× "[SyncEngine] Sync failed: Cannot read
          // properties of undefined (reading 'length')" on web/mobile/desktop):
          // transformPullChanges returns a TABLE-KEYED map
          // ({ agencies: {created,updated,deleted}, … }) — the old code read
          // .created/.updated/.deleted DIRECTLY off the map, which is always
          // undefined → .length threw on EVERY pull cycle (this single line
          // made cloud sync fail permanently on every platform). Sum over the
          // table buckets instead; each bucket is Array.isArray-guarded.
          this.lastPullRowCount = Object.values(changes).reduce(
            (total, bucket) =>
              total +
              (Array.isArray(bucket?.created) ? bucket.created.length : 0) +
              (Array.isArray(bucket?.updated) ? bucket.updated.length : 0) +
              (Array.isArray(bucket?.deleted) ? bucket.deleted.length : 0),
            0
          );

          console.log('[SyncEngine] Pull complete, timestamp:', timestamp);
          return {
            changes,
            timestamp: timestamp ?? Date.now(),
            // Extra field rides alongside the WDB result; consumed below.
            pageLastSequence: target === 'cloud' ? latestPageSequence : null,
          };
        },

        onDidPullChanges: async (result) => {
          // Rows are now APPLIED to the local DB — only now advance the pull
          // cursor so a crashed apply re-pulls the same page next cycle.
          const seq = (result as { pageLastSequence?: unknown })?.pageLastSequence;
          if (target === 'cloud' && typeof seq === 'number') {
            this.setSyncCursor(seq);
          }
        },

        pushChanges: async ({ changes, lastPulledAt }) => {
          console.log('[SyncEngine] Pushing changes to', target);

          // 0.7.00 FIX (audit S1 — silent data loss): the server caps every
          // push at 500 changes (slice(0,500)) and reports the remainder via
          // `hasMore`. The old code sent everything in ONE POST, ignored
          // `hasMore`, and WDB then marked ALL records synced — mutation
          // #501+ of a long offline window was silently dropped forever.
          // Chunk the payload client-side and keep pushing until every
          // record has been accepted by the server.
          const CHANGE_BATCH = 500;
          const tables = Object.keys(changes || {});
          type FlatChange = { table: string; kind: 'created' | 'updated' | 'deleted'; record: unknown };
          const queue: FlatChange[] = [];
          for (const table of tables) {
            const bucket = (changes as Record<string, { created?: unknown[]; updated?: unknown[]; deleted?: unknown[] }>)[table] || {};
            for (const kind of ['created', 'updated', 'deleted'] as const) {
              for (const record of bucket[kind] || []) queue.push({ table, kind, record });
            }
          }

          if (queue.length === 0) {
            console.log('[SyncEngine] Push complete (nothing to push)');
            return;
          }

          for (let offset = 0; offset < queue.length; offset += CHANGE_BATCH) {
            const slice = queue.slice(offset, offset + CHANGE_BATCH);
            const batchChanges: Record<string, { created?: unknown[]; updated?: unknown[]; deleted?: unknown[] }> = {};
            for (const item of slice) {
              const bucket = batchChanges[item.table] || (batchChanges[item.table] = {});
              const list = bucket[item.kind] || (bucket[item.kind] = []);
              list.push(item.record);
            }
            const response = await fetch(this._buildUrl(baseUrl, '/api/sync/push', target), {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              credentials: 'include',
              body: JSON.stringify({
                changes: batchChanges,
                lastPulledAt,
                // Task 41 — same SUPER_ADMIN contract as pull: the push also
                // 400s without an explicit agencyId for admin sessions.
                ...(target === 'cloud' && this.getStoredUserAgencyId()
                  ? { agencyId: this.getStoredUserAgencyId() }
                  : {}),
              }),
            });

            if (!response.ok) {
              const errorData = await response.json().catch(() => ({}));
              throw syncHttpErrorFromResponse(response.status, errorData, `Push failed with status ${response.status}`);
            }
          }

          console.log('[SyncEngine] Push complete —', queue.length, 'change(s) in', Math.ceil(queue.length / CHANGE_BATCH), 'batch(es)');
        },

        sendCreatedAsUpdated: false,
      });

      // Store epoch ms (WatermelonDB lastPulledAt semantics) — the previous
      // ISO string was never comparable with the WDB timestamp domain.
      const now = String(Date.now());
      this.setLastSyncTimestamp(now);

      // 0.6.49 — success resets the backoff ladder.
      this.consecutiveFailures = 0;

      // 0.6.49 — the local copy just advanced with server rows: mark every
      // cached GET entry stale (soft — data stays servable for instant
      // paints) so mounted views revalidate once in the background and
      // re-render with fresh bytes. This is the bridge that was MISSING
      // between the WDB sync plane and the REST plane pages actually read:
      // previously a 2-min pull changed nothing the UI could see until the
      // next manual navigation.
      if (this.lastPullRowCount > 0) {
        diag('sync-rest-stale', { target, rows: this.lastPullRowCount });
        void import('@/lib/api-client')
          .then(({ apiClient }) => apiClient.invalidateAll())
          .catch(() => {
            /* cache bridge is best-effort */
          });
      }

      this.emit({ type: 'sync-complete', status: this.getStatus() });
      console.log('[SyncEngine] Sync complete at', now, 'via', target);
      diag('sync-complete', { target, ms: Date.now() - syncStartedAt });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Sync failed';
      this.lastError = message;
      // 0.6.49 — backoff ladder: each consecutive failure doubles the next
      // cycle delay (2→4→8→15min ceiling); reset on the first success above.
      this.consecutiveFailures = Math.min(this.consecutiveFailures + 1, 6);
      console.warn('[SyncEngine] Sync failed:', message);
      diag('sync-error', {
        target,
        message,
        status: error instanceof SyncHttpError ? error.status : undefined,
        code: error instanceof SyncHttpError ? error.code : undefined,
        ms: Date.now() - syncStartedAt,
      });

      // Task 33-E — explicit rejection (cloud 401/403, or the desktop local
      // API answering with its AUTHORIZATION_REVOKED lock). Handled BEFORE the
      // LAN branches so a rejected session never loops every 5 min forever.
      // Network-level failures never land here (they don't throw SyncHttpError)
      // and the LAN-404 cooldown below is untouched.
      // NOTE (deliberate refinement of the blanket 401/403 rule): a plain 401
      // from the LAN target inside Electron is the documented TRANSIENT
      // post-reload race (local API sessionUser null before the IPC import
      // fires) — revocation from the local API is signaled distinctly
      // (423 / AUTHORIZATION_REVOKED), so only those plus cloud-target
      // rejections take the revocation path.
      if (
        error instanceof SyncHttpError &&
        (error.status === 401 || error.status === 403) &&
        (target === 'cloud' || error.code === 'AUTHORIZATION_REVOKED')
      ) {
        await this.handleAuthRejected(target, error);
      }
      // LAN server answered 404 on the sync endpoints — its local API build
      // predates the WatermelonDB sync routes. Cool it down and retry this
      // cycle against the cloud instead of failing every 5 minutes with
      // "Sync failed: Not found".
      else if (
        target === 'lan' &&
        error instanceof SyncHttpError &&
        error.status === 404
      ) {
        this.lanSyncUnsupportedUntil = Date.now() + LAN_UNSUPPORTED_COOLDOWN_MS;
        this._clearLanServer();
        console.warn('[SyncEngine] LAN server has no /api/sync/pull route — falling back to cloud for', LAN_UNSUPPORTED_COOLDOWN_MS / 1000, 's');
        if (!isRetry) {
          retryAgainstCloud = true;
        }
      } else if (target === 'lan') {
        // PRODUCTION FIX — LAN 401/403 AUTH_TOKEN_MISMATCH: the local API
        // restart (every app update) drops its memory-only session, and the
        // stale renderer token then 401'd every 2-min cycle forever. Do NOT
        // take the terminal revocation path (a mismatch is not a revocation);
        // cool the LAN target down instead — the session-adopt/restore flow
        // heals the token and status probing re-opens LAN afterwards.
        if (
          error instanceof SyncHttpError &&
          (error.status === 401 || error.status === 403) &&
          error.code === 'AUTH_TOKEN_MISMATCH'
        ) {
          this.lanAuthMismatchUntil = Date.now() + LAN_AUTH_MISMATCH_COOLDOWN_MS;
          this._clearLanServer();
          console.warn(`[SyncEngine] LAN session token mismatch (local API restarted?) — cooling LAN target down for ${LAN_AUTH_MISMATCH_COOLDOWN_MS / 1000}s; session-adopt heals the token`);
          diag('sync-skip', { why: 'lan-auth-mismatch-cooldown', target, status: error.status });
        } else {
          // Any other LAN failure — clear the cache so the next cycle re-probes
          console.log('[SyncEngine] LAN sync failed — will re-probe next cycle');
          this._clearLanServer();
        }
      } else if (
        target === 'cloud' &&
        error instanceof SyncHttpError &&
        error.status === 400 &&
        error.message.includes('agencyId is required')
      ) {
        // PRODUCTION FIX — first cloud "agencyId is required" 400 arms the
        // cooldown so a stale/agency-less session stops 400ing every cycle.
        this.cloudAgencyScopeBlockedUntil = Date.now() + CLOUD_AGENCY_SCOPE_COOLDOWN_MS;
        console.warn(`[SyncEngine] Cloud pull requires an agency scope — pausing cloud pulls for ${CLOUD_AGENCY_SCOPE_COOLDOWN_MS / 1000}s (re-login clears)`);
        diag('sync-skip', { why: 'cloud-agency-cooldown-armed', target });
      }

      this.emit({ type: 'sync-error', status: this.getStatus(), error: message });
    } finally {
      this.isSyncing = false;
    }

    // Task 41 — LAN-404 cloud retry AFTER the finally released the claim.
    // The previous `return this.sync(database, true)` ran the recursive call
    // while the outer finally still executed afterwards, releasing the
    // isSyncing claim MID-FLIGHT of the retry (re-opening the concurrent-
    // synchronize race this file just fixed).
    if (retryAgainstCloud) {
      return this.sync(database, true);
    }
  }

  /**
   * Task 33-E — clear the revoked/paused state and restart the periodic sync
   * intervals after a successful (re-)authentication. Called by the app
   * store's setSessionToken (fresh login). The persisted revoked flag is
   * cleared separately via clearRevoked() by the same caller/auth-provider.
   */
  resumeAfterAuth(): void {
    this.revokedSession = false;
    // PRODUCTION FIX — a fresh login restores agency context and the session
    // chain, so any armed cooldowns are obsolete.
    this.cloudAgencyScopeBlockedUntil = 0;
    this.lanAuthMismatchUntil = 0;
    if (!isBrowser || !this.lastDatabase) return;
    // Cycle chain still running (e.g. pause never happened) — nothing to do
    // (also avoids duplicating the online/offline listeners startPeriodicSync owns).
    if (this.periodicRunning) return;
    console.log('[SyncEngine] Session re-authenticated — resuming periodic sync');
    this.periodicRunning = true;
    this.armNextCycle(3000);
    this.armResumeReaction(this.lastDatabase);
    // 0.6.127 — no LAN probe loop on locked builds (see probeLanServer).
    if (!SERVER_DISCOVERY_LOCKED) {
      this.lanProbeIntervalId = setInterval(() => {
        this.probeLanServer().catch(() => {});
      }, LAN_PROBE_INTERVAL_MS);
    }
  }

  /**
   * Task 33-E — the cloud (or the desktop local API with AUTHORIZATION_REVOKED)
   * explicitly rejected this session. Terminal handling per runtime:
   *   - Electron: NEVER self-logout — the desktop revocation flow (Task 33-C)
   *     owns confirmation (refresh → restore, or lock + onAuthRevoked push).
   *     We only pause client sync (soft flag) until the next successful auth.
   *   - Browser + LAN: transient — keep today's re-probe behavior, no logout.
   *   - Browser + cloud: ONE cookie-heal attempt (fresh token without the
   *     poisoned Bearer); if the cookie is dead too → revoke, clear tokens,
   *     stop sync. The next auth-provider render/login flow takes over.
   */
  private async handleAuthRejected(target: 'lan' | 'cloud', error: SyncHttpError): Promise<void> {
    const isElectron = isBrowser && !!(window as any).electronAPI;

    if (isElectron) {
      this.stopPeriodicSync();
      console.log('[SyncEngine] Cloud rejected the session (401/403) — pausing client sync (desktop will confirm revocation)');
      this.revokedSession = true;
      this.lastError = 'Session rejected — sync paused pending revocation check';
      this.emit({ type: 'sync-error', status: this.getStatus(), error: this.lastError });
      return;
    }

    if (target === 'lan') {
      console.log('[SyncEngine] LAN server rejected the session (401/403) — will re-probe next cycle (no logout)');
      this._clearLanServer();
      this.emit({ type: 'sync-error', status: this.getStatus(), error: error.message });
      return;
    }

    // Browser + cloud — attempt ONE refresh via the cookie-heal mechanism
    // (POST /api/auth/refresh-session with the httpOnly cookie, no Bearer).
    try {
      const { healSessionFromCookie, applyHealedSession } = await import('@/lib/session-heal');
      const healed = await healSessionFromCookie();
      if (healed) {
        console.log('[SyncEngine] Cloud rejected the session but the cookie healed it — fresh token adopted, sync continues');
        await applyHealedSession(healed);
        clearRevoked();
        this.revokedSession = false;
        return; // intervals untouched — the next cycle syncs with fresh credentials
      }
    } catch {
      // heal is best-effort — fall through to rejection
    }

    this.stopPeriodicSync();
    console.warn('[SyncEngine] Cloud rejected the session (401/403) — stopping sync until re-login');
    setRevoked('sync-auth-rejected');
    this.revokedSession = true;
    // Minimal token clear (dynamic import — avoids a static cycle with the
    // store; the store's logout() would also navigate, while this minimal
    // clear lets the revoked-flag guards + auth-provider render the login).
    try {
      const { useAppStore } = await import('@/store/use-app-store');
      useAppStore.setState({ user: null, isAuthenticated: false, sessionToken: '' });
    } catch {
      // store unavailable — the persisted revoked flag still guards every path
    }
    try {
      localStorage.removeItem('blasti-session-token');
    } catch {
      // ignore
    }
    this.lastError = 'Authentication required — session rejected, please log in again';
    this.emit({ type: 'sync-error', status: this.getStatus(), error: this.lastError });
  }

  startPeriodicSync(database: Database, intervalMs: number = DEFAULT_SYNC_INTERVAL_MS): () => void {
    this.stopPeriodicSync();
    this.lastDatabase = database;
    this.lastIntervalMs = intervalMs;

    if (!isBrowser) return () => {};

    this.periodicRunning = true;

    // Initial sync after 3s (let the app settle + run LAN probe)
    this.armNextCycle(3000);

    // LAN probe loop — re-probe every 30s even if not syncing
    // This ensures we switch to LAN quickly when a desktop comes online
    // 0.6.127 — skipped entirely on locked builds (release phones).
    if (!SERVER_DISCOVERY_LOCKED) {
      this.lanProbeIntervalId = setInterval(() => {
        this.probeLanServer().catch(() => {});
      }, LAN_PROBE_INTERVAL_MS);
    }

    // 0.6.49 — resume reaction: foregrounding the app pulls the increment
    // IMMEDIATELY (the WDB copy catches up before the next 2-min tick),
    // then soft-stales the REST caches so mounted views revalidate.
    this.armResumeReaction(database);

    const goOnline = () => {
      console.log('[SyncEngine] Back online — triggering sync');
      setTimeout(() => this.sync(database), 2000);
    };

    const goOffline = () => {
      console.log('[SyncEngine] Went offline — probing LAN server');
      // When internet drops, urgently probe for LAN server
      this.probeLanServer().then(() => {
        if (this.lanServerUrl) {
          setTimeout(() => this.sync(database), 1000);
        }
      }).catch(() => {});
    };

    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);

    return () => {
      this.stopPeriodicSync();
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  }

  /**
   * 0.6.49 — foreground-resume → immediate incremental pull (throttled).
   * Shared by startPeriodicSync and resumeAfterAuth so the reaction survives
   * a revocation pause + re-auth cycle.
   */
  private armResumeReaction(database: Database): void {
    if (this.resumeUnsubscribe) return;
    this.resumeUnsubscribe = onResume(() => {
      const now = Date.now();
      if (now - this.lastResumeSyncAt < RESUME_SYNC_MIN_GAP_MS) return;
      this.lastResumeSyncAt = now;
      console.log('[SyncEngine] App resumed — triggering incremental sync');
      void this.sync(database);
    });
    // 0.6.95 — instant subscription activation: a settled payment must reach
    // WatermelonDB surfaces (customer home agency list, subscription chips)
    // IMMEDIATELY, not on the next 2-min cycle. The settle event fires from
    // the background watcher / result view / realtime socket push.
    if (process.env.NEXT_PUBLIC_BLASTI_EDITION !== 'play' && IN_APP_PAYMENTS_ENABLED && isBrowser && !this.paymentSettledHandler) {
      this.paymentSettledHandler = () => {
        const now = Date.now();
        if (now - this.lastPaymentSyncAt < 2_000) return;
        this.lastPaymentSyncAt = now;
        console.log('[SyncEngine] Payment settled — triggering immediate sync');
        void this.sync(database);
      };
      window.addEventListener('blasti:payment-settled', this.paymentSettledHandler);
    }
  }

  /**
   * 0.6.49 — steady cycle chain. Replaces the fixed setInterval: each cycle
   * schedules the NEXT one only after the current attempt settles, at
   * `effectiveIntervalMs` (full cadence after success, doubled per failure
   * up to MAX_SYNC_INTERVAL_MS). The engine stays steady when healthy and
   * backs off politely when the target is down instead of hammering it.
   */
  private armNextCycle(delayMs?: number): void {
    if (!isBrowser || !this.periodicRunning) return;
    if (this.syncIntervalId) clearTimeout(this.syncIntervalId);
    const delay = delayMs ?? this.effectiveIntervalMs;
    this.syncIntervalId = setTimeout(() => {
      this.syncIntervalId = null;
      if (!this.periodicRunning || !this.lastDatabase) return;
      void this.sync(this.lastDatabase).finally(() => {
        this.armNextCycle();
      });
    }, delay);
  }

  private get effectiveIntervalMs(): number {
    const multiplier = 2 ** Math.min(this.consecutiveFailures, 4);
    return Math.min(this.lastIntervalMs * multiplier, MAX_SYNC_INTERVAL_MS);
  }

  stopPeriodicSync(): void {
    this.periodicRunning = false;
    if (this.syncIntervalId) {
      clearTimeout(this.syncIntervalId);
      this.syncIntervalId = null;
    }
    if (this.lanProbeIntervalId) {
      clearInterval(this.lanProbeIntervalId);
      this.lanProbeIntervalId = null;
    }
    if (this.resumeUnsubscribe) {
      this.resumeUnsubscribe();
      this.resumeUnsubscribe = null;
    }
    if (process.env.NEXT_PUBLIC_BLASTI_EDITION !== 'play' && this.paymentSettledHandler) {
      window.removeEventListener('blasti:payment-settled', this.paymentSettledHandler);
      this.paymentSettledHandler = null;
    }
  }

  /**
   * Task 41 — run ONE sync cycle and resolve when it actually finishes.
   *
   * The boot gate (post-login splash) needs a deterministic "wait for the
   * first real sync" primitive: the periodic loop's initial sync fires 3 s
   * after DB init (often BEFORE the login token exists — it then no-ops) and
   * `resumeAfterAuth()` deliberately does nothing while intervals are already
   * running, so after a login the next real pull could be up to 5 minutes
   * away. That race is exactly why the dashboard used to mount mid-sync and
   * flash "Failed to load data" until the user refreshed.
   *
   * Semantics:
   *   - If a cycle is already running, wait for its terminal event first
   *     (otherwise the follow-up call would be swallowed by the isSyncing
   *     guard and resolve without any sync having run for this token).
   *   - Then run a fresh cycle and resolve on its sync-complete/sync-error.
   *   - sync() has early-return paths that resolve WITHOUT emitting
   *     (offline + no LAN, revoked session, SSR) — the trailing .then()
   *     still resolves so callers with their own timeout are never hung.
   */
  async runSyncAndWait(database: Database): Promise<void> {
    if (!isBrowser) return;

    if (this.isSyncing) {
      await new Promise<void>((resolve) => {
        const unsub = this.onEvent((e) => {
          if (e.type === 'sync-complete' || e.type === 'sync-error') {
            unsub();
            resolve();
          }
        });
      });
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const unsub = this.onEvent((e) => {
        if (e.type === 'sync-complete' || e.type === 'sync-error') {
          unsub();
          finish();
        }
      });
      // Never leave the caller hanging on the no-event early returns.
      void this.sync(database).finally(() => setTimeout(finish, 0));
    });
  }
}

// ─── Pull Changes Transformer ───────────────────────────────────────────────

/**
 * Build a SyncHttpError from an error body, capturing a machine-readable
 * code (SCREAMING_SNAKE, e.g. AUTHORIZATION_REVOKED) when present.
 */
function syncHttpErrorFromResponse(status: number, errorData: unknown, fallbackMessage: string): SyncHttpError {
  const err = (errorData && typeof errorData === 'object' ? (errorData as Record<string, unknown>) : {});
  const raw = typeof err.error === 'string' ? err.error : '';
  const httpError = new SyncHttpError(status, raw || fallbackMessage);
  // FIELD-AUDIT 2026-11-26 — the desktop local API sends the machine code in
  // a DEDICATED body field ({ error: 'Invalid session token',
  // code: 'AUTH_TOKEN_MISMATCH' }), not inside the message. The old
  // message-only extraction always yielded null for those responses, so the
  // LAN AUTH_TOKEN_MISMATCH cooldown (5 min) never armed and the engine
  // retried the same dead-token pull at the 15-min backoff ceiling for hours
  // ("[SyncEngine] Sync failed: Invalid session token", 285 occurrences).
  // Prefer the body's code field; fall back to the message-shape heuristic.
  const bodyCode = typeof err.code === 'string' && /^[A-Z][A-Z0-9_]{5,}$/.test(err.code) ? err.code : null;
  httpError.code = bodyCode ?? (/^[A-Z][A-Z0-9_]{5,}$/.test(raw) ? raw : null);
  return httpError;
}

/** Coerce a pull timestamp (epoch ms number, epoch-ms string, or ISO string) to epoch ms. */
export function toEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    if (/^\d+$/.test(value)) {
      const n = Number(value);
      return n > 0 ? n : null;
    }
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * Merge one pull page into the accumulator. Accepts v2 {changed, deleted} and
 * legacy {created, updated, deleted} buckets; never throws on malformed pages.
 */
export function mergePullPage(
  acc: Record<string, PullPageBucket>,
  page: unknown,
): Record<string, PullPageBucket> {
  if (!page || typeof page !== 'object') return acc;
  for (const [modelName, modelChanges] of Object.entries(page as Record<string, unknown>)) {
    if (!modelChanges || typeof modelChanges !== 'object') continue;
    const mc = modelChanges as PullPageBucket;
    const bucket = acc[modelName] || (acc[modelName] = {});
    if (Array.isArray(mc.changed)) {
      bucket.changed = [...(bucket.changed || []), ...mc.changed];
    }
    if (Array.isArray(mc.created)) {
      bucket.created = [...(bucket.created || []), ...mc.created];
    }
    if (Array.isArray(mc.updated)) {
      bucket.updated = [...(bucket.updated || []), ...mc.updated];
    }
    if (Array.isArray(mc.deleted)) {
      bucket.deleted = [...(bucket.deleted || []), ...mc.deleted];
    }
  }
  return acc;
}

/**
 * Pre-fetch which of the incoming v2 `changed` row ids already exist locally,
 * per WDB table. Unknown tables (the web schema mirrors only a subset of the
 * cloud's 19 synced models — e.g. User/Transaction) resolve to no collection
 * and are omitted; WDB itself skips those tables with a forward-compat log.
 * On any failure the table is omitted → the transformer falls back to the
 * safe all-`updated` upsert.
 */
async function buildLocalIdIndex(
  database: Database,
  serverChanges: Record<string, PullPageBucket> | null | undefined,
): Promise<Map<string, Set<string>>> {
  const index = new Map<string, Set<string>>();
  if (!serverChanges || typeof serverChanges !== 'object') return index;

  for (const [modelName, modelChanges] of Object.entries(serverChanges)) {
    const rows = Array.isArray(modelChanges?.changed) ? modelChanges!.changed : [];
    if (!rows.length) continue;
    const ids = rows
      .filter(isSyncRow)
      .map((row) => row.id as string);
    if (!ids.length) continue;

    const tableName = modelNameToTableName(modelName);
    try {
      const collection = (database as unknown as { get: (t: string) => unknown }).get(tableName);
      if (!collection) continue;
      const existingIds = await (collection as { query: () => { fetchIds: () => Promise<string[]> } }).query().fetchIds();
      index.set(tableName, new Set(existingIds));
    } catch {
      // Index unavailable for this table — transformer falls back to all-updated
    }
  }

  return index;
}

/**
 * Normalize the server pull payload into the shape WatermelonDB's
 * synchronize() consumes: { [tableName]: { created, updated, deleted } }.
 *
 * Task 33-E — DUAL SHAPE (the v2 mismatch crashed every non-empty pull page
 * with "Cannot read properties of undefined (reading 'map')"):
 *   - v2 { changed: [...full rows...], deleted: [...ids] } (cloud)
 *   - legacy { created, updated, deleted } (LAN/desktop)
 *
 * v2 mapping: WDB treats created vs updated identically EXCEPT for records
 * that are locally soft-deleted (created recreates them; updated defers to
 * the local deletion and pushes it later). When a local existence index is
 * available, rows are split by existence (existing → updated, new → created);
 * without it every row goes into `updated`, which WDB applies as a true
 * upsert (missing rows are created). Zero data loss either way.
 */
export function transformPullChanges(
  serverChanges: Record<string, PullPageBucket> | null | undefined,
  opts: { localIdIndex?: Map<string, Set<string>> | null } = {},
): Record<string, { created: any[]; updated: any[]; deleted: string[] }> {
  const result: Record<string, { created: any[]; updated: any[]; deleted: string[] }> = {};

  // Crash guard: empty/undefined serverChanges → empty change set (no throw).
  if (!serverChanges || typeof serverChanges !== 'object') return result;

  // 0.6.19 fix — the cloud change feed includes server-side tables the local
  // WatermelonDB schema deliberately does not model (users, agencycategorys,
  // smssettingss …). Those names used to reach synchronize() verbatim, which
  // logged "You are trying to sync a collection named X, but it does not
  // exist. Will skip it" on EVERY pull page and buried real warnings. Drop
  // them HERE (single compact diag line instead of per-collection noise).
  const LOCAL_TABLES = new Set([
    'agencies',
    'services',
    'branches',
    'counters',
    'reservations',
    'notifications',
    'queue_settings',
  ]);
  const dropped: string[] = [];

  for (const [modelName, modelChanges] of Object.entries(serverChanges)) {
    const mc = (modelChanges && typeof modelChanges === 'object' ? modelChanges : {}) as PullPageBucket;
    const tableName = modelNameToTableName(modelName);
    if (!LOCAL_TABLES.has(tableName)) {
      dropped.push(tableName);
      continue;
    }
    // Crash guard: every array access defaults to [] (never trust the wire).
    const deleted = (Array.isArray(mc.deleted) ? mc.deleted : []).filter(
      (id): id is string => typeof id === 'string',
    );

    if (Array.isArray(mc.changed)) {
      // protocol-v2: rows carry the FULL record (no op flag).
      const changed = mc.changed.filter(isSyncRow);
      const index = opts.localIdIndex?.get(tableName);
      const created: any[] = [];
      const updated: any[] = [];
      for (const row of changed) {
        if (index ? index.has(row.id as string) : true) {
          updated.push(transformRecord(row));
        } else {
          created.push(transformRecord(row));
        }
      }
      result[tableName] = { created, updated, deleted };
    } else {
      // Legacy LAN shape — created/updated kept as-is (existing behavior).
      result[tableName] = {
        created: (Array.isArray(mc.created) ? mc.created : []).filter(isSyncRow).map(transformRecord),
        updated: (Array.isArray(mc.updated) ? mc.updated : []).filter(isSyncRow).map(transformRecord),
        deleted,
      };
    }
  }

  if (dropped.length > 0) {
    diag('sync-pull-dropped-tables', { tables: dropped.join(',') });
  }
  return result;
}

/** WDB requires raw rows to be objects with an id (validateRemoteRaw). */
function isSyncRow(row: unknown): row is Record<string, unknown> {
  return !!row && typeof row === 'object' && typeof (row as Record<string, unknown>).id === 'string';
}

function modelNameToTableName(modelName: string): string {
  const map: Record<string, string> = {
    Agency: 'agencies',
    Service: 'services',
    Branch: 'branches',
    Counter: 'counters',
    Reservation: 'reservations',
    Notification: 'notifications',
    QueueSettings: 'queue_settings',
    // Also handle snake_case (LAN server already returns snake_case)
    agencies: 'agencies',
    services: 'services',
    branches: 'branches',
    counters: 'counters',
    reservations: 'reservations',
    notifications: 'notifications',
    queue_settings: 'queue_settings',
  };
  return map[modelName] || modelName.toLowerCase() + 's';
}

function transformRecord(record: any): any {
  const transformed: any = {};

  for (const [key, value] of Object.entries(record)) {
    // Keep snake_case keys as-is (LAN server returns snake_case, cloud returns camelCase→converted)
    let outKey = key;

    // If the key is camelCase, convert to snake_case
    if (/[a-z][A-Z]/.test(key)) {
      outKey = key.replace(/([A-Z])/g, '_$1').toLowerCase();
    }

    if (typeof value === 'string' && isISODate(value)) {
      transformed[outKey] = new Date(value).getTime();
    } else if (typeof value === 'boolean') {
      transformed[outKey] = value ? 1 : 0;
    } else {
      transformed[outKey] = value;
    }
  }

  return transformed;
}

function isISODate(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(value);
}

// ─── Singleton ──────────────────────────────────────────────────────────────

export const syncEngine = new SyncEngine();
