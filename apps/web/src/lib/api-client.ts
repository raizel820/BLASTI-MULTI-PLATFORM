/**
 * BLASTI Cross-Platform API Client
 *
 * A unified HTTP client that works across Web, Electron, and Capacitor platforms.
 * Automatically resolves the correct base URL based on the runtime environment
 * and handles auth headers, retries, timeouts, and error normalization.
 *
 * Platform-specific behavior:
 * - **Web**: Uses relative URLs (same-origin) so cookies are sent automatically.
 * - **Electron**: Uses the EMBEDDED LOCAL API (http://127.0.0.1:3080) ALWAYS.
 *   Local-first (spec §7/§8): the local SQLite-backed API is the operational
 *   source of truth for the desktop UI — offline operation must be
 *   deterministic and cloud availability must not affect data requests.
 *   The cloud API is sync-only (pull/push driven by the desktop main process).
 * - **Capacitor**: Native shells point to the cloud backend
 *   (`NEXT_PUBLIC_API_URL`, falls back to `http://localhost:3003`).
 * - **SSR (server-side)**: Uses `INTERNAL_API_URL` (falls back to `http://localhost:3000`).
 *
 * Usage:
 * ```ts
 * import { apiClient } from '@/lib/api-client';
 *
 * // GET request
 * const res = await apiClient.get<User[]>('/api/users');
 * console.log(res.data);
 *
 * // POST request
 * const created = await apiClient.post<User>('/api/users', { name: 'Ahmed' });
 *
 * // With query params
 * const res = await apiClient.get('/api/agencies', { params: { city: 'Algiers' } });
 *
 * // With custom timeout / retries
 * const res = await apiClient.get('/api/slow', { timeout: 60_000, retries: 5 });
 * ```
 *
 * Related modules:
 * - `platform.ts` — Platform detection utilities
 * - `api-client-ssr.ts` — Pre-configured server-side singleton
 */

// Task 33-E — revocation-state guard (self-contained module, no cycles):
// never re-import / re-restore a session the auth authority has explicitly
// rejected (cloud 401/403, or the desktop local API's 423 AUTHORIZATION_REVOKED
// lock). See lib/authz-state.ts.
import { isRevoked, setRevoked, isRevocationStatus } from './authz-state';
// Task 67: rotation catch-up — session-adopt does NOT import api-client
// (dependency-light by design), so a static import cannot form a cycle.
import { maybeAdoptOnRotationHeader } from './session-adopt';

// Native (Capacitor) cloud-API runtime resolution — fixes "can't login on a
// physical phone": the build-time NEXT_PUBLIC_API_URL defaults to the Android
// EMULATOR alias 10.0.2.2:3003, which no physical device can reach. The
// resolver finds the PC's LAN address at runtime (probe/scan on :3003).
import { getNativeCloudUrl, startNativeCloudResolution } from './native-cloud-resolver';

// Diagnostics ring buffer (persistent) — every failure below records a
// machine-readable timeline event. See lib/diag-log.ts.
import { diag } from './diag-log';

// Secrecy-0.6.48 — signed platform attestation (native shells only). The
// HMAC secret lives in the app binary (Electron main / Android APK), never
// in this bundle; browsers simply return null and stay 'web'.
import { getBlastiAttestHeader } from './client-attestation';

// 0.6.23 (R-21F-S2) — LAN authority (offline master) failover client.
// Cycle-safe by construction: this module never executes these bindings at
// module scope, and lan-authority-client only touches remote-logger inside
// functions (remote-logger imports buildCloudUrl from this module).
import {
  getLanAuthorityLanToken,
  getLanAuthorityOverride,
  handleNotMasterBody,
  setCloudUnreachable,
} from './lan-authority-client';

// 0.6.86 — Kiosk LAN base override (leaf module — no import cycle):
// a kiosk/tablet that discovered (or branch-code-resolved) a desktop LAN
// server routes ALL device API calls to that desktop's local API instead of
// the baked cloud base. Without it the kiosk registered in the CLOUD store
// while the desktop Device Manager polled the LOCAL store — both sides
// waited forever with no error (the "kiosk pairing never works" root).
import { getKioskLanBase } from './kiosk-lan-base';

// 0.6.99 — device-surface flag (sessionStorage; leaf module — no cycle).
// A kiosk/TV surface running INSIDE the desktop webview is a TERMINAL of the
// branch store, not a manager: when it pinned a REMOTE (non-loopback) LAN
// desktop, device traffic must hit THAT store — the store that holds the
// agency data and the pairing commands. The manager window never sets the
// flag, so its local-first base is untouched.
import { isDeviceSurfaceActive } from '@/components/devices/kiosk/kiosk-types';

// ─── Types ────────────────────────────────────────────────────────────────────

/** Configuration for the ApiClient instance. */
export interface ApiClientConfig {
  /** Base URL prepended to every request path. */
  baseUrl: string;
  /** Default request timeout in milliseconds. */
  timeout: number;
  /** Maximum number of retry attempts for transient failures. */
  retries: number;
  /** Base delay in ms for exponential backoff between retries. */
  retryDelay: number;
}

/** Options that can be passed to individual HTTP method calls. */
export interface RequestOptions {
  /** Additional HTTP headers to include. */
  headers?: Record<string, string>;
  /** Override the default timeout for this request (ms). */
  timeout?: number;
  /** Override the default retry count for this request (ms). */
  retries?: number;
  /** URL search params to append. */
  params?: Record<string, string>;
  /** An AbortSignal to cancel the request. */
  signal?: AbortSignal;
  /**
   * cache-1: GET response-cache TTL override (ms).
   *  - undefined → DEFAULT_GET_CACHE_TTL (30s)
   *  - 0         → bypass the cache entirely (always network, never stored)
   *  - >0        → fresh window for THIS request
   */
  cacheTtl?: number;
}

/** Normalized API response wrapper. */
export interface ApiResponse<T> {
  /** The parsed response body. */
  data: T;
  /** The HTTP status code. */
  status: number;
  /** The response headers. */
  headers: Headers;
}

/**
 * cache-1: fresh window for cached GET responses. Within this window a
 * repeated GET is answered from the in-memory/persisted cache with ZERO
 * network; after it the cached value still answers instantly while a
 * background revalidation (If-None-Match) refreshes it.
 */
export const DEFAULT_GET_CACHE_TTL = 30_000;
void DEFAULT_GET_CACHE_TTL;

// ─── Error Class ──────────────────────────────────────────────────────────────

/**
 * Custom error thrown by the API client.
 *
 * Distinguishes between:
 * - **Network errors** (`status === 0`) — the request never reached the server
 * - **API errors** (`status >= 400`) — the server responded with an error
 */
export class ApiClientError extends Error {
  /** HTTP status code. `0` for network-level failures. */
  public readonly status: number;
  /** The parsed error body from the server, if available. */
  public readonly body: unknown;
  /** Whether this is a network-level error (no server response). */
  public readonly isNetworkError: boolean;

  constructor(message: string, status: number = 0, body?: unknown) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.body = body;
    this.isNetworkError = status === 0;
  }
}

// ─── Platform Detection Helpers ───────────────────────────────────────────────

/**
 * Detect if we are running on the server side (Node.js / SSR).
 */
function isServerSide(): boolean {
  return typeof window === 'undefined';
}

/**
 * Detect if we are running inside an Electron shell.
 * SSR-safe: returns false on the server.
 * Exported for UI staleness guards (agency-branches Task 40 round 4) that
 * probe the embedded local API's build identity.
 */
export function isElectronRuntime(): boolean {
  if (isServerSide()) return false;
  const ua = navigator.userAgent;
  return !!(window as unknown as Record<string, unknown>).electronAPI || ua.includes('Electron');
}

/**
 * Detect if we are running inside a Capacitor native shell.
 * SSR-safe: returns false on the server.
 */
function isCapacitorRuntime(): boolean {
  if (isServerSide()) return false;
  return !!(window as unknown as Record<string, unknown>).Capacitor;
}

/**
 * Detect if we are running as a native app (Electron or Capacitor).
 * SSR-safe: returns false on the server.
 */
function isNativeRuntime(): boolean {
  return isElectronRuntime() || isCapacitorRuntime();
}

// ─── Client Network Classification (Task 55-c) ────────────────────────────────

/** Minimal shape of the W3C Network Information API (not in TS DOM lib yet). */
interface NetworkInformationLike {
  type?: string;
  effectiveType?: string;
}

/**
 * Derive the `x-blasti-network` header value fed to the server-side
 * data-usage ledger (Task 55: DataUsageEvent.networkType WIFI|MOBILE|UNKNOWN).
 *
 * Exact derivation (evaluated ONCE in the browser, then module-cached):
 *   1. SSR / no navigator            → header OMITTED (a server cannot know
 *      the client's network; sending UNKNOWN would mislabel real traffic).
 *   2. navigator.connection.type:
 *        'wifi' | 'ethernet'         → 'WIFI'
 *        'cellular'                  → 'MOBILE'
 *   3. otherwise navigator.connection.effectiveType:
 *        'slow-2g' | '2g' | '3g'     → 'MOBILE'  (cellular-grade links)
 *   4. anything else ('4g', missing connection API, …) → 'UNKNOWN'
 *
 * The header is ALWAYS sent in the browser (even as UNKNOWN) so the ledger
 * can distinguish "web client reported nothing useful" from "desktop
 * client (no header at all) → UNKNOWN by absence".
 */
let cachedBlastiNetwork: 'WIFI' | 'MOBILE' | 'UNKNOWN' | null | undefined;

function deriveBlastiNetwork(): 'WIFI' | 'MOBILE' | 'UNKNOWN' | null {
  if (cachedBlastiNetwork !== undefined) return cachedBlastiNetwork;
  // SSR guard — never touch navigator on the server.
  if (typeof navigator === 'undefined') {
    cachedBlastiNetwork = null;
    return cachedBlastiNetwork;
  }
  const conn = (navigator as Navigator & { connection?: NetworkInformationLike }).connection;
  let result: 'WIFI' | 'MOBILE' | 'UNKNOWN' = 'UNKNOWN';
  const rawType = typeof conn?.type === 'string' ? conn.type.toLowerCase() : '';
  if (rawType === 'wifi' || rawType === 'ethernet') {
    result = 'WIFI';
  } else if (rawType === 'cellular') {
    result = 'MOBILE';
  } else {
    const effective = typeof conn?.effectiveType === 'string' ? conn.effectiveType.toLowerCase() : '';
    if (effective === 'slow-2g' || effective === '2g' || effective === '3g') {
      result = 'MOBILE';
    }
  }
  cachedBlastiNetwork = result;
  return cachedBlastiNetwork;
}

/** Header fragment for the request pipeline — {} on the server. */
function blastiNetworkHeaders(): Record<string, string> {
  const network = deriveBlastiNetwork();
  return network === null ? {} : { 'x-blasti-network': network };
}

// ─── Base URL Resolution ──────────────────────────────────────────────────────

/**
 * Neutral cloud API fallback for native shells built without
 * NEXT_PUBLIC_API_URL. On a self-hosted VPS set NEXT_PUBLIC_API_URL
 * (web build) / BLASTI_CLOUD_URL (desktop) to your server's origin.
 */
const DEFAULT_CLOUD_URL = 'http://localhost:3003';
/**
 * Fallback for CAPACITOR builds built without NEXT_PUBLIC_API_URL.
 * `localhost` inside the Android WebView is the DEVICE itself — nothing
 * listens there, so every request dies with an instant "Failed to fetch".
 * The Android emulator reaches the host machine through the reserved
 * alias 10.0.2.2, making it the only sane native-shell default.
 * (Physical devices: set NEXT_PUBLIC_API_URL to the PC's LAN IP —
 * see apps/web/.env.production — or use `adb reverse tcp:3003 tcp:3003`.)
 */
const DEFAULT_NATIVE_CLOUD_URL = 'http://10.0.2.2:3003';
const DEFAULT_INTERNAL_URL = 'http://localhost:3000';
/**
 * Electron local-first base URL (spec §7/§8).
 * The embedded local API on :3080 is the ONLY data endpoint for the desktop
 * UI. There is intentionally NO env override — pointing the renderer at the
 * cloud would break deterministic offline operation.
 */
const ELECTRON_LOCAL_API_BASE = 'http://127.0.0.1:3080';

/**
 * Resolve the API base URL for the current runtime environment.
 *
 * Priority:
 * 1. **SSR**: `INTERNAL_API_URL` env var → `http://localhost:3000`
 * 2. **Electron**: the embedded LOCAL API `http://127.0.0.1:3080` ALWAYS
 *    (local-first: cloud is sync-only and must never serve UI data requests)
 * 3. **Capacitor**: runtime-resolved cloud URL (native-cloud-resolver) →
 *    `NEXT_PUBLIC_API_URL` env var → `http://10.0.2.2:3003` (emulator alias)
 * 4. **Web (browser)**: `NEXT_PUBLIC_API_URL` → cloud API → fallback to localhost:3003
 *
 * NOTE: We removed the Next.js rewrite proxy (/api/* → localhost:3003) because
 * it crashes the dev server when the destination is unreachable (Next.js 16 bug).
 * All API routing is now handled client-side by this function + failover.
 */
export function getApiBaseUrl(): string {
  // Server-side: use internal URL
  if (isServerSide()) {
    return process.env.INTERNAL_API_URL || DEFAULT_INTERNAL_URL;
  }

  // ── 0.6.23 (R-21F-S2): LAN authority override ──────────────────────────────
  // While this client is joined to an offline LAN master (fresh master
  // contact OR cloud flagged unreachable), ALL API traffic — web, Capacitor
  // AND an Electron follower pointed at its own local server — must hit the
  // master instead (REST contract rule 4). Checked FIRST so no cloud/local
  // base can shadow it; when null (default), every branch below behaves
  // exactly as before.
  const lanOverride = getLanAuthorityOverride();
  if (lanOverride) {
    return lanOverride.baseUrl;
  }

  // ── 0.6.99: DEVICE-SURFACE override (inside Electron too) ────────────────
  // A kiosk/TV surface in the desktop webview pinned a REMOTE branch desktop
  // → device traffic (register / pairing poll / accept / join-queue) goes to
  // THAT store. Loopback pins (the same-PC kiosk) are ignored here so the
  // manager's local-first base stays intact.
  const kioskLanBaseEarly = getKioskLanBase();
  if (kioskLanBaseEarly && isDeviceSurfaceActive() && !isLoopbackBase(kioskLanBaseEarly)) {
    return kioskLanBaseEarly;
  }

  // ── Electron: LOCAL-FIRST — always the embedded local API (:3080) ─────────────────────────
  // WHY (spec §7/§8): the desktop must operate fully offline. The local
  // SQLite-backed API is the operational source of truth for the UI; the
  // cloud API (:3003) is reached ONLY by the sync engine running
  // in the desktop main process (pull/push). Pointing the renderer at the
  // cloud would make UI data requests non-deterministic (they would depend
  // on internet availability), so the base URL is hardcoded and there is
  // deliberately NO env override and NO cloud failover for Electron.
  // The old cloud-first base (BLASTI_CLOUD_URL || localhost:3003) with a
  // LAN failover chain is retired: with a local base, the LAN/cloud failover
  // machinery below becomes inert for Electron (requestViaLan also targets
  // 127.0.0.1:3080 — it can never redirect data requests to the cloud).
  if (isElectronRuntime()) {
    return ELECTRON_LOCAL_API_BASE;
  }

  // ── 0.6.86: KIOSK LAN base override ──────────────────────────────────────
  // Set by the kiosk when a desktop LAN server was discovered (HTTP sweep)
  // or resolved from a branch code (cloud lan-topology resolve + beacon
  // probe). Kept AFTER the Electron branch (inside the desktop webview the
  // device-surface override above already handled that case) and BEFORE the
  // Capacitor/web branches (those are the ones that bake the cloud base).
  const kioskLanBase = getKioskLanBase();
  if (kioskLanBase) {
    return kioskLanBase;
  }

  // Native shell (Capacitor): need absolute URL to the cloud API backend.
  // Runtime-resolved LAN address first (physical devices — the build-time
  // default 10.0.2.2 is the ANDROID EMULATOR alias and is unreachable from a
  // real phone), then the build-time env (emulators / fixed servers), then
  // the emulator alias. NEVER localhost, which inside the WebView is the
  // device itself.
  if (isCapacitorRuntime()) {
    return getNativeCloudUrl()
      || process.env.NEXT_PUBLIC_API_URL
      || DEFAULT_NATIVE_CLOUD_URL;
  }

  // Web browser: use explicit API URL if set (e.g. for staging environments)
  if (process.env.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL;
  }

  // Web browser served from the same machine that runs the cloud API
  // (the standard `bun run dev:web` + `bun run dev:api` dev setup on the
  // user's machine): talk to the cloud API DIRECTLY on port 3003.
  // The cloud API has permissive CORS (it echoes any Origin with
  // credentials enabled), so direct cross-origin calls work — and this is
  // REQUIRED because there is no gateway on a normal machine: the previous
  // behaviour (relative URL + XTransformPort=3003) only works behind the
  // sandbox gateway and made every /api/* call hit the Next.js dev server,
  // which has no API routes → 404 → "cannot login" in the browser.
  if (isLocalWebHost()) {
    return `http://${window.location.hostname === '0.0.0.0' ? 'localhost' : window.location.hostname}:3003`;
  }

  // Web browser served from a REMOTE origin that has NO direct route to the
  // cloud API (sandbox preview gateway / public VPS domain): keep the
  // relative URL — buildUrl() injects XTransformPort=3003 so the single-port
  // gateway can route API requests to the cloud API.
  return '';
}

/**
 * 0.6.99 — loopback check for a pinned kiosk LAN base. A loopback pin means
 * "this machine's own local API" — the device-surface override ignores it so
 * the same-PC kiosk keeps the local-first base.
 */
function isLoopbackBase(base: string): boolean {
  try {
    const host = new URL(base).hostname;
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/**
 * True for private-network hosts (LAN IPs, mDNS .local names, bare Windows
 * machine hostnames) — e.g. a PHONE browser that opened the webapp via
 * http://<pc-ip>:3000. The cloud API on :3003 is directly reachable from
 * such origins on the same network (the cloud API's CORS echoes any Origin),
 * which is what makes the app fully usable from a mobile browser.
 */
function isPrivateLanHost(h: string): boolean {
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h.endsWith('.local')) return true;
  // Bare single-label hostname (e.g. http://DESKTOP-ABC:3000) — if the page
  // resolved it, the API host resolves identically on the same network.
  if (!h.includes('.') && h !== 'localhost') return true;
  return false;
}

/**
 * True when the page is served from a host that can reach the cloud API on
 * :3003 DIRECTLY without a gateway — i.e. the browser runs on the same
 * machine as the dev servers (loopback), or on the same network as them
 * (phone / tablet / second PC on the Wi-Fi opening http://<pc-ip>:3000).
 */
function isLocalWebHost(): boolean {
  if (isServerSide()) return false;
  // Sandbox gateway override (0.6.130): when the web app runs behind a
  // single-port gateway (Caddy) that forwards /api/*?XTransformPort=3003 to
  // the cloud API, direct cross-origin sockets to :3003 are unnecessary —
  // and in some sandbox network setups the long-lived keep-alive connections
  // they use go stale (server answers, response never reaches the browser).
  // NEXT_PUBLIC_FORCE_GATEWAY=1 forces relative-URL gateway routing for every
  // runtime surface regardless of hostname. Normal machines never set it.
  if (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_FORCE_GATEWAY === '1') {
    return false;
  }
  const h = window.location.hostname;
  if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '0.0.0.0') return true;
  return isPrivateLanHost(h);
}

/**
 * Resolve the CLOUD API base URL (port 3003) — as opposed to getApiBaseUrl()
 * which returns the local-first :3080 base inside Electron.
 *
 * Used by raw-fetch consumers that bypass apiClient (WatermelonDB sync
 * engine, socket.io) and need the same environment-aware resolution:
 * - NEXT_PUBLIC_API_URL wins when set
 * - Electron/Capacitor: explicit cloud URL env or the default :3003
 * - Browser on a loopback host: direct http://localhost:3003 (CORS is open)
 * - Browser on a remote origin: '' (relative + XTransformPort via gateway)
 */
export function getCloudApiBaseUrl(): string {
  if (isServerSide()) {
    return process.env.INTERNAL_API_URL || DEFAULT_INTERNAL_URL;
  }

  // Desktop is local-first: the UI data endpoint stays :3080 (getApiBaseUrl),
  // but the CLOUD this machine talks to for login/sync/realtime must be the
  // SAME server the main process resolved — BLASTI_CLOUD_URL from the
  // desktop .env / project root .env / OS environment (Task 65). The main
  // process hands it over via additionalArguments → preload → electronAPI.
  if (isElectronRuntime()) {
    const shellUrl = (window as unknown as { electronAPI?: { cloudBaseUrl?: string } })
      .electronAPI?.cloudBaseUrl?.trim();
    if (shellUrl) return shellUrl.replace(/\/+$/, '');
    return process.env.NEXT_PUBLIC_CLOUD_URL || DEFAULT_CLOUD_URL;
  }

  // Capacitor: runtime-resolved LAN address wins (physical devices), then the
  // build-time env, then the emulator alias fallback.
  if (isCapacitorRuntime()) {
    return getNativeCloudUrl()
      || process.env.NEXT_PUBLIC_API_URL
      || process.env.NEXT_PUBLIC_CLOUD_URL
      || DEFAULT_NATIVE_CLOUD_URL;
  }

  if (process.env.NEXT_PUBLIC_API_URL) {
    return process.env.NEXT_PUBLIC_API_URL;
  }

  if (isLocalWebHost()) {
    return `http://${window.location.hostname === '0.0.0.0' ? 'localhost' : window.location.hostname}:3003`;
  }

  return '';
}

/**
 * Build a URL for a cloud API path, appending the gateway routing hint
 * (XTransformPort=3003) when the page is served from a remote origin where
 * only the gateway port is reachable. Loopback pages get an absolute URL to
 * the cloud API directly.
 */
export function buildCloudUrl(path: string, params?: Record<string, string>): string {
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const base = getCloudApiBaseUrl();
  const queryParams: Record<string, string> = { ...(params || {}) };
  if (!base && !isServerSide() && !isNativeRuntime()) {
    queryParams.XTransformPort = '3003';
  }
  let url = `${base}${normalizedPath}`;
  if (Object.keys(queryParams).length > 0) {
    const searchParams = new URLSearchParams(queryParams);
    url += `${url.includes('?') ? '&' : '?'}${searchParams.toString()}`;
  }
  return url;
}

// ─── Auth Token Helpers ───────────────────────────────────────────────────────

/**
 * The key used to store the JWT session token in localStorage
 * for native (non-web) clients.
 */
const NATIVE_SESSION_TOKEN_KEY = 'blasti-session-token';

/**
 * Retrieve the stored session token for native clients.
 * Returns null on web (cookies are used instead) or if no token is stored.
 */
function getNativeSessionToken(): string | null {
  if (isServerSide() || !isNativeRuntime()) return null;
  try {
    return localStorage.getItem(NATIVE_SESSION_TOKEN_KEY);
  } catch {
    return null;
  }
}

/**
 * Store the session token for native clients.
 * This should be called after a successful login when running in Electron or Capacitor.
 */
export function setNativeSessionToken(token: string): void {
  if (isServerSide() || !isNativeRuntime()) return;
  try {
    localStorage.setItem(NATIVE_SESSION_TOKEN_KEY, token);
  } catch {
    // localStorage may be unavailable (e.g. in private browsing)
    console.warn('[ApiClient] Could not persist session token to localStorage');
  }
}

/**
 * Remove the stored session token (used during logout).
 */
export function clearNativeSessionToken(): void {
  if (isServerSide()) return;
  try {
    localStorage.removeItem(NATIVE_SESSION_TOKEN_KEY);
  } catch {
    // ignore
  }
}

// ─── Client Platform Declaration (Security-0.6.13) ────────────────────────────

/**
 * The declared client platform, sent as `x-blasti-client` on EVERY API
 * request (including the login POST). The server bakes it into the session
 * JWT at mint time (assertPlatformLoginAllowed) and denies admin-API access
 * to sessions minted for 'mobile'/'desktop' (requireAdmin platform gate).
 *
 * Mapping uses the NATIVE-SHELL probes (window.electronAPI / window.Capacitor)
 * — deliberately NOT the screen-size "mobile" category: a phone BROWSER is
 * still 'web' so the admin console keeps working in a phone browser; only
 * the native app shells are 'mobile' (Capacitor) / 'desktop' (Electron).
 */
let cachedClientPlatform: 'web' | 'mobile' | 'desktop' | undefined;

function blastiClientPlatform(): 'web' | 'mobile' | 'desktop' {
  if (cachedClientPlatform !== undefined) return cachedClientPlatform;
  if (isServerSide()) {
    cachedClientPlatform = 'web';
    return cachedClientPlatform;
  }
  if (isElectronRuntime()) cachedClientPlatform = 'desktop';
  else if (isCapacitorRuntime()) cachedClientPlatform = 'mobile';
  else cachedClientPlatform = 'web';
  return cachedClientPlatform;
}

/** Header fragment for the request pipeline — {} on the server. */
function blastiClientHeaders(): Record<string, string> {
  if (isServerSide()) return {};
  return { 'x-blasti-client': blastiClientPlatform() };
}

// ─── 0.6.123 — Bounded LAN re-discovery for the LAN failover path ─────────
// When a native client has NO pinned LAN desktop and the cloud just failed,
// the failover used to throw instantly ("No LAN server available") and every
// mutation in that window was lost (field fault 2026-11-25: kiosk receipt
// never printed). This helper runs ONE quickDiscover sweep (cached pin →
// localhost → gateways → bounded subnet sweep), throttled to at most one
// sweep per 30s so a burst of failing routes cannot scan-storm the LAN.
// The kiosk/TV device token (device-scope cloud /api/lan-topology read) is
// attached when present so the topology shortcut still works for devices
// without a staff session.
let _lanReDiscoverAt = 0;

async function discoverLanServerOnce(): Promise<{ ip: string; port: number } | null> {
  try {
    const { quickDiscover, getCachedServer } = await import('./lan-discovery');
    // 1) a cached (fresh) sweep answer pins instantly — no network storm.
    const cached = getCachedServer();
    if (cached?.ip) {
      return { ip: cached.ip, port: cached.apiPort || cached.port || 3080 };
    }
    // 2) sweep throttle — at most one full sweep per 30s module-wide.
    if (Date.now() - _lanReDiscoverAt < 30_000) return null;
    _lanReDiscoverAt = Date.now();
    let deviceToken: string | null = null;
    try { deviceToken = localStorage.getItem('blasti_kiosk_device_token') || localStorage.getItem('blasti_tv_device_token') || null; } catch { /* ignore */ }
    const found = await quickDiscover({ preferRemote: true, deviceToken });
    if (found?.ip) {
      return { ip: found.ip, port: found.apiPort || found.port || 3080 };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Build auth-related headers for the request.
 *
 * - Web: no explicit header needed; cookies are sent automatically with `credentials: 'include'`.
 * - Electron: uses the local API session token from `localStorage` (set after login).
 * - Capacitor: reads the session token from localStorage and adds `Authorization: Bearer <token>`.
 *
 * Every request also carries the `x-blasti-client` platform declaration
 * (Security-0.6.13) — see blastiClientPlatform().
 */
function buildAuthHeaders(): Record<string, string> {
  return { ...blastiClientHeaders(), ...buildAuthHeadersInner() };
}

function buildAuthHeadersInner(): Record<string, string> {
  // ── 0.6.23 (R-21F-S2): LAN authority device token FIRST ─────────────────
  // While the base override points at an offline master, authenticated calls
  // carry the per-device lanToken minted by POST /api/lan/join (REST contract
  // rule 3 — the master's requireAuth accepts device tokens). Cloud
  // cookie/Bearer flows below resume unchanged when the override clears.
  const lanToken = getLanAuthorityLanToken();
  if (lanToken) {
    return { Authorization: `Bearer ${lanToken}` };
  }

  if (isServerSide()) {
    // On the server, the session cookie is available in the request context.
    // Server-side calls go through internal URLs and should rely on the
    // cookie forwarding provided by the calling API route / server component.
    return {};
  }

  // ── Electron: Use Bearer token from Zustand store ───────────────────
  // In Electron, the cloud API is on a different port (3003) than the
  // renderer (3000), so cookies don't work reliably for cross-origin requests.
  // Instead, we send the JWT as a Bearer token. The token is stored in the
  // Zustand store (persisted to localStorage under 'blasti-app').
  if (isElectronRuntime()) {
    try {
      // Try local API token first (for port 3080 requests)
      const localToken = localStorage.getItem('blasti-local-api-token');
      if (localToken) {
        return { Authorization: `Bearer ${localToken}` };
      }
      // Fall back to cloud session token from Zustand store
      const storeData = localStorage.getItem('blasti-app');
      if (storeData) {
        try {
          const parsed = JSON.parse(storeData);
          const cloudToken = parsed?.state?.sessionToken || parsed?.sessionToken;
          if (cloudToken) {
            return { Authorization: `Bearer ${cloudToken}` };
          }
        } catch {
          // Invalid JSON — ignore
        }
      }
    } catch {
      // localStorage unavailable
    }
    return {};
  }

  // ── Capacitor: Use native session token (cloud JWT) ─────────────────────
  if (isCapacitorRuntime()) {
    const token = getNativeSessionToken();
    if (token) {
      return { Authorization: `Bearer ${token}` };
    }
  }

  // ── Web browser: Bearer token from the persisted store (cookie fallback) ──
  // The web app talks to the cloud API DIRECTLY (http://localhost:3003) — a
  // cross-origin request. The cloud API echoes the request Origin with
  // credentials enabled, so cookies flow, but the JWT Bearer header is the
  // primary credential: it works even when third-party cookie policies block
  // cross-origin cookies. (This branch previously returned {} and relied on
  // cookies only — combined with credentials:'omit' on cross-origin it made
  // every browser request after login unauthenticated.)
  try {
    const storeData = localStorage.getItem('blasti-app');
    if (storeData) {
      try {
        const parsed = JSON.parse(storeData);
        const cloudToken = parsed?.state?.sessionToken || parsed?.sessionToken;
        if (cloudToken) {
          return { Authorization: `Bearer ${cloudToken}` };
        }
      } catch {
        // Invalid JSON — ignore
      }
    }
  } catch {
    // localStorage unavailable
  }

  return {};
}

// ─── URL Builder ──────────────────────────────────────────────────────────────

/**
 * Build the full request URL from a base URL, path, and optional query params.
 */
function buildUrl(baseUrl: string, path: string, params?: Record<string, string>): string {
  // Ensure path starts with /
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;

  let url = `${baseUrl}${normalizedPath}`;

  // Build query params — merge caller's params with platform-specific routing
  const queryParams: Record<string, string> = { ...(params || {}) };

  // For web browser (not Electron/Capacitor/SSR): when using a relative base URL
  // (empty string), inject XTransformPort=3003 so the gateway routes API requests
  // to the cloud API on port 3003. The sandbox gateway only exposes port 3000
  // externally, so direct fetch to localhost:3003 from the browser would fail.
  if (!baseUrl && !isServerSide() && !isNativeRuntime()) {
    queryParams.XTransformPort = '3003';
  }

  if (Object.keys(queryParams).length > 0) {
    const searchParams = new URLSearchParams(queryParams);
    // The path may already embed a query string (e.g. "/api/x?a=b") —
    // append with "&" in that case so XTransformPort isn't swallowed
    // into the value of an existing param.
    url += `${url.includes('?') ? '&' : '?'}${searchParams.toString()}`;
  }

  return url;
}

// ─── Sleep Utility ────────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 0.6.23 — JSON.parse that never throws (for probing error bodies of
 * non-OK responses in the request pipeline below).
 */
function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// ─── API Unreachable Tracking ────────────────────────────────────────────────
//
// When the cloud API (port 3003) fails with a network error or 5xx,
// we mark it as temporarily unreachable for 30 seconds. During that window,
// requests on native platforms (Electron/Capacitor) try the LAN server
// (port 3080) FIRST, bypassing the slow cloud-retry cycle. This makes the
// desktop app feel instant when the API server is shut down.

let _apiUnreachableUntil = 0;
let _bothUnreachableUntil = 0;

// ─── HMR-Persistent Unreachable Flags ──────────────────────────────────
// Fast Refresh (HMR) resets all module-level variables, causing _apiUnreachableUntil
// to go back to 0. This makes the fast LAN bypass not trigger on the first batch
// of post-HMR requests, producing a burst of ERR_CONNECTION_REFUSED errors.
// We persist the flag in sessionStorage so it survives HMR cycles.
// sessionStorage is used (not localStorage) because the flag is only relevant
// for the current browser session — on a fresh page load, we want to start clean.

const UNREACHABLE_SESSION_KEY = 'blasti-api-unreachable-until';
const BOTH_UNREACHABLE_SESSION_KEY = 'blasti-both-unreachable-until';

/** Restore unreachable flags from sessionStorage (survives HMR). */
function restoreUnreachableFlags(): void {
  try {
    if (typeof window === 'undefined') return;
    const apiUntil = sessionStorage.getItem(UNREACHABLE_SESSION_KEY);
    if (apiUntil) {
      const val = parseInt(apiUntil, 10);
      // Only restore if the timestamp is still in the future
      if (!isNaN(val) && val > Date.now()) {
        _apiUnreachableUntil = val;
      } else {
        sessionStorage.removeItem(UNREACHABLE_SESSION_KEY);
      }
    }
    const bothUntil = sessionStorage.getItem(BOTH_UNREACHABLE_SESSION_KEY);
    if (bothUntil) {
      const val = parseInt(bothUntil, 10);
      if (!isNaN(val) && val > Date.now()) {
        _bothUnreachableUntil = val;
      } else {
        sessionStorage.removeItem(BOTH_UNREACHABLE_SESSION_KEY);
      }
    }
  } catch {
    // sessionStorage not available (e.g. private browsing in some contexts)
  }
}

/** Persist unreachable flags to sessionStorage (called on every flag update). */
function persistUnreachableFlags(): void {
  try {
    if (typeof window === 'undefined') return;
    if (_apiUnreachableUntil > Date.now()) {
      sessionStorage.setItem(UNREACHABLE_SESSION_KEY, String(_apiUnreachableUntil));
    } else {
      sessionStorage.removeItem(UNREACHABLE_SESSION_KEY);
    }
    if (_bothUnreachableUntil > Date.now()) {
      sessionStorage.setItem(BOTH_UNREACHABLE_SESSION_KEY, String(_bothUnreachableUntil));
    } else {
      sessionStorage.removeItem(BOTH_UNREACHABLE_SESSION_KEY);
    }
  } catch { /* ignore */ }
}

// Restore flags immediately on module load (handles HMR re-initialization)
restoreUnreachableFlags();
// Native shells: resolve the cloud API address at RUNTIME (probe/scan the LAN
// for the :3003 /api/discover beacon). Fire-and-forget — early requests use
// the build-time env default and later ones pick up the resolved URL.
if (isCapacitorRuntime()) {
  startNativeCloudResolution();
}
// Module init banner — shows platform, URLs, and flag state on every load (including HMR)
{
  const platform = isElectronRuntime() ? 'Electron' : isCapacitorRuntime() ? 'Capacitor' : isServerSide() ? 'SSR' : 'Web';
  const baseUrl = getApiBaseUrl();
  const apiRem = Math.max(0, _apiUnreachableUntil - Date.now());
  const bothRem = Math.max(0, _bothUnreachableUntil - Date.now());
  const restored = _apiUnreachableUntil > 0 || _bothUnreachableUntil > 0;
  const flags = restored
    ? ` apiUnreach=${_apiUnreachableUntil > 0 ? `YES (~${apiRem}ms)` : 'no'} | bothUnreach=${_bothUnreachableUntil > 0 ? `YES (~${bothRem}ms)` : 'no'}`
    : '';
  console.log(`%c[ApiClient:INIT] platform=${platform} baseUrl=${baseUrl || '(relative)'}${flags}${restored ? ' (restored from sessionStorage)' : ''}`,
    restored ? 'color: #f59e0b' : 'color: #22c55e');
}

/**
 * True when the CLOUD API is unreachable (fast LAN bypass).
 * Set as soon as cloud fails, cleared when cloud responds successfully.
 * Used at line ~496 to skip cloud and try LAN first (optimization).
 * The flag is HMR-persistent via sessionStorage.
 */
export function isApiUnreachable(): boolean {
  return Date.now() < _apiUnreachableUntil;
}

/**
 * True when BOTH cloud AND LAN have failed.
 * Only set after the full cloud→LAN chain has been tried and both returned errors.
 * Used by isEffectivelyOffline() to decide whether to use WatermelonDB.
 *
 * CRITICAL: This is SEPARATE from _apiUnreachableUntil (which is set when only
 * cloud fails, to enable the fast LAN bypass optimization). Without this
 * separation, isEffectivelyOffline() would return true when only cloud is
 * down but LAN is working — causing all requests (including mutations) to
 * be incorrectly routed to WatermelonDB instead of the live LAN server.
 *
 * Exported for use by polling consumers to back off when truly offline.
 * The flag is HMR-persistent via sessionStorage.
 */
export function isBothUnreachable(): boolean {
  return Date.now() < _bothUnreachableUntil;
}

function markBothUnreachable(): void {
  _bothUnreachableUntil = Date.now() + 30_000; // 30s cooldown
  persistUnreachableFlags();
  console.log(`[ApiClient:FLAGS] markBothUnreachable → both unreachable for 30s`);
}

/**
 * Clear ALL unreachable flags. Called when cloud responds successfully,
 * proving that internet is back.
 */
function markApiReachable(): void {
  _apiUnreachableUntil = 0;
  _bothUnreachableUntil = 0;
  setCloudUnreachable(false); // 0.6.23 — relax the LAN authority override gate
  persistUnreachableFlags();
  console.log(`[ApiClient:FLAGS] markApiReachable → all flags cleared`);
}

function markApiUnreachable(): void {
  _apiUnreachableUntil = Date.now() + 30_000; // 30s cooldown
  setCloudUnreachable(true); // 0.6.23 — cloud network failures widen the LAN authority gate
  persistUnreachableFlags();
  console.log(`[ApiClient:FLAGS] markApiUnreachable → cloud unreachable for 30s`);
}

// ─── Online-Only Path Detection ──────────────────────────────────────────
//
// Certain API paths MUST always try the cloud API directly — they have no
// local implementation or require cloud-side processing (auth, admin, sync).
// Without this, a single transient cloud failure would block these endpoints
// for 30 seconds.
//
// The `includeAuth` parameter controls whether /api/auth/* is treated as
// online-only. In Electron, the local API (port 3080) has its own auth
// endpoints, so auth is NOT online-only for LAN failover. But for the
// WatermelonDB offline cache (monkey-patched request), auth IS online-only
// because we don't want to serve cached auth data.

/**
 * Check if a path must always reach the cloud API (never use offline fallback).
 *
 * @param path - The API path (e.g., '/api/admin/users', '/api/auth/login')
 * @param includeAuth - If true, /api/auth/* is also treated as online-only.
 *   Use false for LAN failover (Electron local API handles auth),
 *   true for WatermelonDB offline cache (never serve cached auth data).
 */
function isOnlineOnlyPath(path: string, includeAuth: boolean = true): boolean {
  if (!path.startsWith('/api/')) return false;
  if (path.startsWith('/api/admin/')) return true;
  if (path.startsWith('/api/user/onboarding/')) return true;
  if (path.startsWith('/api/pdp-mode/')) return true;
  if (path.includes('/register')) return true;
  if (path.includes('/password')) return true;
  if (path.includes('/sync/')) return true;
  if (path.includes('/offline-sync')) return true;
  // Only exclude global/settings paths that have no local implementation.
  // /api/agency/settings IS available on the local API (port 3080).
  if (path.match(/^\/api\/(user\/)?settings(\/|$)/)) return true;
  // NOTE: /no-show-analytics and /peak-hours are NOT excluded because the local API
  // (port 3080) has real SQLite-backed implementations for these endpoints.
  if (includeAuth && path.startsWith('/api/auth/')) return true;
  return false;
}

/**
 * Account creation / confirmation / recovery endpoints that must NEVER be
 * short-circuited by the "cloud known-down" fail-fast (0.6.66): register,
 * verify, the OTP resend and the password-recovery pair are cloud-only,
 * user-initiated operations, and in Electron they are live cloud proxies on
 * the local API. See the fail-fast call site.
 */
const AUTH_CONFIRM_PATH_RE = /^\/api\/auth\/(register|verify|resend-verification|forgot-password|reset-password)$/;

function isAuthConfirmPath(path: string): boolean {
  return AUTH_CONFIRM_PATH_RE.test(path);
}

// ─── Electron LAN Pre-Discovery ─────────────────────────────────────────────
// LOCAL-FIRST NOTE: in Electron the base URL is now ALWAYS 127.0.0.1:3080,
// so this pre-discovery can no longer influence where requests go (it never
// overrode the base URL — it only populates the use-lan-mode global used by
// LAN-mode UI features). Kept for that UI state; failover-wise it is inert.

let _electronLanPreDiscovered = false;

async function preDiscoverElectronLan(): Promise<void> {
  if (_electronLanPreDiscovered || !isElectronRuntime()) return;
  _electronLanPreDiscovered = true;

  try {
    // Quick health check: can we reach localhost:3080?
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    const res = await fetch('http://127.0.0.1:3080/api/discover', {
      signal: controller.signal,
    });
    clearTimeout(timeout);

    if (res.ok) {
      const { setGlobalLanServer } = await import('@/hooks/use-lan-mode');
      setGlobalLanServer({ ip: '127.0.0.1', port: 3080 });
      console.log('[ApiClient] Pre-discovered Electron LAN server at localhost:3080');
    }
  } catch {
    // LAN server not ready yet — will be discovered on next failover attempt
  }
}

// ─── ApiClient Class ─────────────────────────────────────────────────────────

/**
 * Cross-platform API client for the BLASTI application.
 *
 * Features:
 * - Automatic base URL resolution based on runtime platform
 * - Auth header injection (cookies for web, Bearer token for native)
 * - Configurable timeout with AbortController
 * - Exponential backoff retry on network errors and 5xx responses
 * - Query params support
 * - SSR-safe
 */
// Performance Round — per-request console logging is compiled out in
// production builds (string formatting + console I/O per call on phones is
// measurable at 30s polling cadence). Dev builds and any runtime with
// localStorage['blasti-debug-http']='1' keep the full logs.
const DEBUG_HTTP_LOGS: boolean =
  process.env.NODE_ENV !== 'production' ||
  (typeof localStorage !== 'undefined' &&
    (() => { try { return localStorage.getItem('blasti-debug-http') === '1'; } catch { return false; } })());

export class ApiClient {
  private config: ApiClientConfig;

  constructor(config?: Partial<ApiClientConfig>) {
    this.config = {
      baseUrl: config?.baseUrl ?? getApiBaseUrl(),
      timeout: config?.timeout ?? 30_000,
      retries: config?.retries ?? 3,
      retryDelay: config?.retryDelay ?? 1_000,
    };
  }

  // ── Configuration ──────────────────────────────────────────────────────────

  /** Get the current base URL. */
  getBaseUrl(): string {
    return this.config.baseUrl;
  }

  /** Update the base URL at runtime (e.g. after detecting a platform change). */
  setBaseUrl(url: string): void {
    this.config.baseUrl = url;
  }

  // ── HTTP Methods ───────────────────────────────────────────────────────────

  /** Perform a GET request. */
  async get<T>(path: string, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('GET', path, undefined, options);
  }

  /** Perform a POST request. */
  async post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('POST', path, body, options);
  }

  /** Perform a PUT request. */
  async put<T>(path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('PUT', path, body, options);
  }

  /** Perform a PATCH request. */
  async patch<T>(path: string, body?: unknown, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('PATCH', path, body, options);
  }

  /** Perform a DELETE request. */
  async delete<T>(path: string, options?: RequestOptions): Promise<ApiResponse<T>> {
    return this.request<T>('DELETE', path, undefined, options);
  }

  // ── cache-1: completed-GET response cache (SWR + realtime invalidation) ──
  //
  // WHY: the SPA view-switcher unmounts every view on navigation, so each
  // remount re-ran its fetch effects — a full network round-trip per endpoint
  // per page visit "even if I was there a minute ago". The inflight map above
  // only coalesces CONCURRENT requests; this layer caches COMPLETED responses:
  //
  //   • fresh (age < TTL)  → returned instantly, zero network
  //   • stale (age ≥ TTL)  → returned instantly AND revalidated in the
  //                          background with If-None-Match — a 304 costs
  //                          ~200 bytes, a 200 swaps the data and notifies
  //                          subscribers (mounted pages update in place)
  //   • mutations          → soft-invalidate the matching path family
  //                          (stale + background revalidate, not a hard delete)
  //   • realtime events    → same soft invalidation from use-realtime
  //   • persisted          → debounced localStorage snapshot (capped) so a
  //                          cold app start paints from the last session
  //
  // Security: the persisted snapshot is wiped on logout (shared devices must
  // never leak the previous account's data). Keys include the auth-token
  // suffix, so two sessions never read each other's entries.

  private static getCache = new Map<string, { data: unknown; etag: string | null; ts: number; path: string; params?: Record<string, string | number | boolean | undefined> }>();
  private static revalidateTrailingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // 0.8.10 — Separate instant-paint snapshot for uncacheable live paths
  // (/api/agency/queue, /api/agency/stats, /api/agency-devices, /queue-status).
  // Normal GETs STILL always hit the network for realtime accuracy, while
  // peekCache() can paint the previous response in 0 ms on revisit (zero flash).
  private static lastPaintCache = new Map<string, { data: unknown; ts: number; path: string }>();
  private static readonly LAST_PAINT_MAX_ENTRIES = 60;
  private static readonly PASSIVE_TELEMETRY_HEADERS = new Set([
    'x-blasti-fingerprint',
    'x-blasti-android-id',
    'accept',
  ]);
  private static getCacheRevalidating = new Set<string>();
  private static getCacheLastRevalidate = new Map<string, number>();
  private static getCachePersistTimer: ReturnType<typeof setTimeout> | null = null;
  private static cacheListeners = new Set<(affectedKeys: string[]) => void>();
  private static readonly GET_CACHE_LS_KEY = 'blasti-get-cache-v1';
  // 0.6.49 — instant-navigation round: the snapshot is the cold-boot paint
  // layer for EVERY view (dashboard, employees, admin lists, history…), and
  // 80 entries / 256KB evicted the long tail (analytics, announcements,
  // admin pages) before they ever survived a restart. 160 / 512KB keeps a
  // full working session warm across app relaunches — still trivial for
  // localStorage (5MB budget) and wiped on logout.
  private static readonly GET_CACHE_MAX_ENTRIES = 160;
  private static readonly GET_CACHE_MAX_BYTES = 512 * 1024;
  private static readonly REVALIDATE_THROTTLE_MS = 400;
  /** Fresh window (ms) — class-local twin of the exported DEFAULT_GET_CACHE_TTL. */
  private static readonly DEFAULT_TTL = 30_000;

  /** Paths that must NEVER be served from cache (auth/session/sync semantics). */
  private static isUncacheablePath(path: string): boolean {
    const p = path.split('?')[0];
    // FIELD-AUDIT 2026-11-26 — freshness-critical realtime reads must NEVER
    // be answered from the 30s GET cache:
    //   • GET /api/agency/queue — the fullscreen/TV display polled every 5s
    //     but every poll inside the 30s TTL returned the CACHED body, so a
    //     called/waiting customer appeared up to ~35s late ("customer takes
    //     time to appear in full screen mode") even with realtime events
    //     firing (the refetch also read the cache).
    //   • GET /api/agency-devices (+ /unpaired, /discovery/*) — the Device
    //     Manager refreshed on socket events, but each refresh read the
    //     cached pre-ONLINE list; combined with the 30s heartbeat this is
    //     the "connected devices take up to 60s to show up" field fault.
    //   • /queue-status — the kiosk/TV live queue read (same staleness).
    //   • GET /api/agency/stats — the fullscreen serving/waiting counters.
    if (
      p.startsWith('/api/agency/queue') ||
      p.includes('/queue-status') ||
      p.startsWith('/api/agency-devices') ||
      p.startsWith('/api/agency/stats')
    ) {
      return true;
    }
    return (
      p.startsWith('/api/auth') ||
      p.startsWith('/api/sync') ||
      p.startsWith('/api/health') ||
      p.startsWith('/api/discover') ||
      p.startsWith('/api/upload') ||
      p.startsWith('/socket.io')
    );
  }

  private static loadPersistedGetCache(): void {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem(ApiClient.GET_CACHE_LS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Record<string, { data: unknown; etag: string | null; ts: number; path: string }>;
      let n = 0;
      for (const [k, v] of Object.entries(parsed)) {
        if (n >= ApiClient.GET_CACHE_MAX_ENTRIES) break;
        if (v && typeof v.ts === 'number' && v.path) {
          ApiClient.getCache.set(k, v);
          n++;
        }
      }
    } catch {
      // corrupt snapshot — drop it
      try {
        localStorage.removeItem(ApiClient.GET_CACHE_LS_KEY);
      } catch {
        // ignore
      }
    }
  }

  private static persistGetCache(): void {
    if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
    if (ApiClient.getCachePersistTimer) clearTimeout(ApiClient.getCachePersistTimer);
    ApiClient.getCachePersistTimer = setTimeout(() => {
      ApiClient.getCachePersistTimer = null;
      try {
        // LRU cap: keep the newest entries only.
        const entries = [...ApiClient.getCache.entries()].sort((a, b) => b[1].ts - a[1].ts);
        const kept = entries.slice(0, ApiClient.GET_CACHE_MAX_ENTRIES);
        if (kept.length < entries.length) {
          for (const [k] of entries.slice(ApiClient.GET_CACHE_MAX_ENTRIES)) ApiClient.getCache.delete(k);
        }
        const out: Record<string, unknown> = {};
        let bytes = 0;
        for (const [k, v] of kept) {
          const json = JSON.stringify(v);
          bytes += json.length;
          if (bytes > ApiClient.GET_CACHE_MAX_BYTES) break;
          out[k] = v;
        }
        localStorage.setItem(ApiClient.GET_CACHE_LS_KEY, JSON.stringify(out));
      } catch {
        // quota / private mode — cache stays memory-only
      }
    }, 3000);
  }

  /** Wipe everything (logout / account switch). Memory + persisted. */
  static wipeGetCache(): void {
    ApiClient.getCache.clear();
    ApiClient.lastPaintCache.clear();
    ApiClient.getCacheRevalidating.clear();
    ApiClient.getCacheLastRevalidate.clear();
    if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(ApiClient.GET_CACHE_LS_KEY);
      } catch {
        // ignore
      }
    }
  }

  /** Subscribe to cache updates (SWR swaps + invalidations). Returns unsub. */
  static subscribeCache(fn: (affectedKeys: string[]) => void): () => void {
    ApiClient.cacheListeners.add(fn);
    return () => ApiClient.cacheListeners.delete(fn);
  }

  /**
   * 0.6.49 — synchronous cache read for instant-paint rendering.
   * Returns the newest entry whose stored path matches `path` (exact match
   * including query string; when the caller passes a bare path, any query
   * variant of the same endpoint is accepted — newest wins). null on miss.
   * O(entries) ≤ 160 — trivial; called once per view mount/subscription tick.
   */
  static peekCache(path: string): { data: unknown; ts: number } | null {
    const exact = path.includes('?');
    const bare = path.split('?')[0];
    let best: { data: unknown; ts: number } | null = null;
    for (const entry of ApiClient.getCache.values()) {
      const match = exact ? entry.path === path : entry.path === path || entry.path.split('?')[0] === bare;
      if (match && (!best || entry.ts > best.ts)) best = { data: entry.data, ts: entry.ts };
    }
    if (!best) {
      for (const entry of ApiClient.lastPaintCache.values()) {
        const match = exact ? entry.path === path : entry.path === path || entry.path.split('?')[0] === bare;
        if (match && (!best || entry.ts > best.ts)) best = { data: entry.data, ts: entry.ts };
      }
    }
    return best;
  }

  private static notifyCacheListeners(keys: string[]): void {
    if (keys.length === 0) return;
    for (const fn of [...ApiClient.cacheListeners]) {
      try {
        fn(keys);
      } catch {
        // a broken listener must never break the request pipeline
      }
    }
  }

  private static cacheKey(method: string, path: string, paramsKey: string, authKey: string): string {
    return `${method} ${path}?${paramsKey}#${authKey.slice(-24)}`;
  }

  /**
   * Soft-invalidate every cached GET whose path starts with one of the
   * prefixes: the entry stays (instant stale paint) but is marked stale and
   * revalidated in the background. Pass `{ hard: true }` to delete outright.
   */
  static invalidatePrefixes(prefixes: string[], opts?: { hard?: boolean }): string[] {
    const affected: string[] = [];
    for (const [key, entry] of ApiClient.getCache.entries()) {
      if (prefixes.some((p) => entry.path === p || entry.path.startsWith(p))) {
        affected.push(key);
        if (opts?.hard) {
          ApiClient.getCache.delete(key);
        } else {
          entry.ts = 0; // stale → next read paints instantly + revalidates
        }
      }
    }
    // Also notify listeners for uncacheable live paths stored in lastPaintCache
    // (/api/agency/queue, /api/agency/stats, /api/agency-devices, /queue-status).
    for (const [key, entry] of ApiClient.lastPaintCache.entries()) {
      if (prefixes.some((p) => entry.path === p || entry.path.startsWith(p))) {
        if (!affected.includes(key)) affected.push(key);
      }
    }
    if (affected.length > 0) {
      if (opts?.hard) ApiClient.persistGetCache();
      ApiClient.notifyCacheListeners(affected);
      if (!opts?.hard) {
        // Kick background revalidation for the stale entries (throttled).
        for (const key of affected) {
          const entry = ApiClient.getCache.get(key);
          if (entry) void ApiClient.revalidateEntry(key, entry.path);
        }
      }
    }
    return affected;
  }

  /** Soft-invalidate EVERYTHING (e.g. a full desktop sync landed). */
  static invalidateAll(): void {
    ApiClient.invalidatePrefixes(['/'], { hard: false });
  }

  /** Derive the invalidation family from a mutation path + fire it. */
  private static invalidateForMutation(path: string): void {
    const clean = path.split('?')[0];
    const segments = clean.split('/').filter(Boolean); // ['api', 'agency', 'services']
    const family = segments.length >= 2 ? `/${segments[0]}/${segments[1]}` : clean;
    const prefixes = [family, '/api/stats', '/api/analytics'];
    // 0.6.18 SLOW-CACHE FIX (field: "updating cached info is too slow and
    // needs refreshing the page"): mutations used to SOFT-invalidate (ts=0) —
    // the next read painted the PRE-MUTATION payload instantly and only
    // revalidated in the background, and since ApiClient.subscribeCache has
    // zero call sites the revalidated bytes never re-rendered anybody. After
    // a SUCCESSFUL mutation the server state HAS changed, so while online the
    // entries are HARD-deleted: the very next read goes to the network and
    // lands the fresh payload in the caller's setState (fetchProfile after
    // save, settings reload, next mount, ...). Offline we keep soft
    // invalidation so mounted views never lose their data.
    const online = typeof navigator === 'undefined' ? true : navigator.onLine !== false;
    ApiClient.invalidatePrefixes(prefixes, { hard: online });
  }

  /**
   * Background revalidation of one cache entry (single-flight + throttled).
   * Raw fetch (NOT requestUncached) — 304 is an expected success here, and
   * retry semantics would misread it as a server error.
   */
  private static async revalidateEntry(key: string, path: string): Promise<void> {
    const now = Date.now();
    const last = ApiClient.getCacheLastRevalidate.get(key) ?? 0;
    const wait = ApiClient.REVALIDATE_THROTTLE_MS - (now - last);
    if (wait > 0) {
      // Never silently drop a realtime revalidation: arm one trailing timer.
      if (!ApiClient.revalidateTrailingTimers.has(key)) {
        const t = setTimeout(() => {
          ApiClient.revalidateTrailingTimers.delete(key);
          void ApiClient.revalidateEntry(key, path);
        }, wait + 20);
        ApiClient.revalidateTrailingTimers.set(key, t);
      }
      return;
    }
    if (ApiClient.getCacheRevalidating.has(key)) return;
    ApiClient.getCacheRevalidating.add(key);
    ApiClient.getCacheLastRevalidate.set(key, now);
    try {
      const entry = ApiClient.getCache.get(key);
      if (!entry) return;
      // Respect online-only cloud routing on Electron (previously sent cloud
      // paths to 127.0.0.1:3080 where they silently 404'd).
      const onlineOnlyOnElectron = isElectronRuntime() && isOnlineOnlyPath(path, false);
      const requestBaseUrl = onlineOnlyOnElectron
        ? getCloudBaseUrl()
        : (getLanAuthorityOverride()?.baseUrl
          ?? (isCapacitorRuntime() && getNativeCloudUrl()
            ? getNativeCloudUrl() as string
            : apiClientRef.config.baseUrl));
      const url = buildUrl(requestBaseUrl, path, entry.params);
      const attest = await getBlastiAttestHeader().catch(() => null);
      const headers: Record<string, string> = {
        ...buildAuthHeaders(),
        ...(attest ? { 'x-blasti-attest': attest } : {}),
        ...blastiNetworkHeaders(),
      };
      if (entry.etag) headers['If-None-Match'] = entry.etag;
      const isCrossOrigin = url.startsWith('http://') || url.startsWith('https://');
      const credentialsMode: RequestCredentials = isServerSide()
        ? 'same-origin'
        : isNativeRuntime() && isCrossOrigin
          ? 'omit'
          : 'include';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      let res: Response;
      try {
        res = await fetch(url, { method: 'GET', headers, credentials: credentialsMode, signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (res.status === 304) {
        entry.ts = Date.now(); // unchanged — refresh the fresh window
        ApiClient.notifyCacheListeners([key]);
        return;
      }
      if (res.ok) {
        const parsed = await apiClientRef.parseResponse<unknown>(res);
        const etag = res.headers.get('ETag');
        ApiClient.getCache.set(key, { data: parsed.data, etag, ts: Date.now(), path, params: entry.params });
        ApiClient.persistGetCache();
        ApiClient.notifyCacheListeners([key]);
      }
      // non-ok / network error → keep serving the stale entry
    } catch {
      // offline / aborted — stale entry stays for instant paint
    } finally {
      ApiClient.getCacheRevalidating.delete(key);
    }
  }

  /** Warm the cache at boot/login (fire-and-forget prefetch of core paths). */
  static warmCache(paths: string[]): void {
    for (const p of paths) {
      void this.get(p).catch(() => undefined);
    }
  }

  // ── 0.6.49 — instance delegates for the static cache API ─────────────────
  //
  // CRITICAL FIX: several call sites reach this API through the SINGLETON
  // (`apiClient.warmCache(…)`, `apiClient.invalidateAll()`, …). Static
  // members are not reachable through an instance — with
  // `next.config.ignoreBuildErrors: true` those calls compiled silently and
  // then THREW "not a function" at runtime, which means boot cache warm-up
  // and the realtime/sync soft-invalidation bridge were DEAD in production
  // (direct view refetches masked the gap). These instance delegates make
  // both call styles work; new code may use either.
  peekCache = (path: string): { data: unknown; ts: number } | null => ApiClient.peekCache(path);
  subscribeCache = (fn: (affectedKeys: string[]) => void): (() => void) => ApiClient.subscribeCache(fn);
  invalidateAll = (): void => ApiClient.invalidateAll();
  invalidatePrefixes = (prefixes: string[], opts?: { hard?: boolean }): string[] =>
    ApiClient.invalidatePrefixes(prefixes, opts);
  warmCache = (paths: string[]): void => ApiClient.warmCache(paths);
  wipeGetCache = (): void => ApiClient.wipeGetCache();

  private static loadPersistedOnce = false;

  // ── Core Request Logic ─────────────────────────────────────────────────────

  // ── Performance Round: in-flight GET dedup ───────────────────────────────
  // Boot sequences and render effects commonly fire 2-5 IDENTICAL GETs before
  // the first one resolves (component mounts + providers + retry effects).
  // Coalescing them halves the request burst on slow mobile links: the first
  // caller runs the real request, the rest await the same promise.
  // Scope is deliberately narrow — dedup ONLY when:
  //   • method is GET,  • no caller signal,  • no custom headers
  //     (custom headers = caller-specific semantics),
  //   • same URL AND same auth token (different token → different data).
  private static inflightGets = new Map<string, Promise<ApiResponse<unknown>>>();

  /**
   * Execute an HTTP request with retry, timeout, and error handling.
   *
   * Performance Round — identical in-flight GETs are coalesced into ONE real
   * request (boot effects + provider mounts fire the same endpoint 2-5×
   * before the first response lands). The first caller performs the request;
   * later identical callers await the same promise. Opt-out guarantees:
   * callers with a custom signal, custom headers, or non-GET methods always
   * execute for themselves. The auth token is part of the dedupe key so two
   * different sessions never share a response.
   *
   * cache-1 — on top of dedup, completed GETs are CACHED (fresh window 30s):
   * fresh entries answer instantly with zero network; stale entries answer
   * instantly AND revalidate in the background (If-None-Match → 304 or swap).
   * Successful mutations soft-invalidate their path family so every mounted
   * view sees fresh data on its next read without a hard reload.
   */
  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<ApiResponse<T>> {
    const m = (method || 'GET').toUpperCase();
    // 0.8.10 — CRITICAL PERF FIX: apiFetch() attaches passive fraud-signal
    // headers (`x-blasti-fingerprint`, `x-blasti-android-id`) to EVERY call.
    // Previously `Object.keys(headers).length > 0` treated them as custom
    // headers and DISABLED ApiClient's entire GET cache + in-flight dedup
    // across all 226+ apiFetch() callers! Ignore passive telemetry headers.
    let hasCustomHeaders = false;
    if (options?.headers) {
      const keys = options.headers instanceof Headers
        ? [...options.headers.keys()]
        : Object.keys(options.headers);
      hasCustomHeaders = keys.some((k) => !ApiClient.PASSIVE_TELEMETRY_HEADERS.has(k.toLowerCase()));
    }
    const isGetWithoutCustomHeaders = m === 'GET' && !hasCustomHeaders;
    // Only coalesce in-flight GETs when caller did NOT pass its own AbortSignal,
    // so aborting one caller can never cancel another caller's shared promise.
    // GET CACHE read/write still works even when `options?.signal` IS passed!
    const canCoalesce = isGetWithoutCustomHeaders && !options?.signal;
    if (!isGetWithoutCustomHeaders) {
      const p = this.requestUncached<T>(method, path, body, options);
      // Mutations invalidate their cache family (GETs never reach here).
      if (m !== 'GET') {
        return p.then((res) => {
          if (res.status >= 200 && res.status < 300) {
            ApiClient.invalidateForMutation(path);
          }
          return res;
        });
      }
      return p;
    }

    // One-time hydration of the persisted snapshot (cold app start).
    if (!ApiClient.loadPersistedOnce) {
      ApiClient.loadPersistedOnce = true;
      ApiClient.loadPersistedGetCache();
    }

    let authKey = '';
    try {
      const authHeaders = buildAuthHeaders();
      authKey = authHeaders['Authorization'] ?? authHeaders['authorization'] ?? '';
    } catch {
      authKey = '';
    }
    const paramsKey = options?.params ? JSON.stringify(options.params) : '';
    const key = ApiClient.cacheKey(m, path, paramsKey, authKey);

    // ── cache-1 read path ──
    const ttl = options?.cacheTtl !== undefined ? options.cacheTtl : ApiClient.DEFAULT_TTL;
    const cacheable = ttl > 0 && !ApiClient.isUncacheablePath(path);
    if (cacheable) {
      const entry = ApiClient.getCache.get(key);
      if (entry) {
        const age = Date.now() - entry.ts;
        if (age < ttl) {
          return { data: entry.data as T, status: 200, headers: new Headers({ 'x-blasti-cache': 'hit' }) };
        }
        // Stale-while-revalidate: instant stale paint + background refresh.
        void ApiClient.revalidateEntry(key, path);
        return { data: entry.data as T, status: 200, headers: new Headers({ 'x-blasti-cache': 'stale' }) };
      }
    }

    if (canCoalesce) {
      const existing = ApiClient.inflightGets.get(key);
      if (existing) {
        return existing as Promise<ApiResponse<T>>;
      }
    }
    const p = this.requestUncached<T>(method, path, body, options)
      .then((res) => {
        // cache-1 write path — completed 200 GETs land in the cache.
        if (res.status === 200) {
          if (cacheable) {
            ApiClient.getCache.set(key, {
              data: res.data,
              etag: res.headers.get('ETag'),
              ts: Date.now(),
              path,
              params: options?.params,
            });
            // In-memory trim (persist re-caps too).
            if (ApiClient.getCache.size > ApiClient.GET_CACHE_MAX_ENTRIES + 40) {
              const oldest = [...ApiClient.getCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
              if (oldest) ApiClient.getCache.delete(oldest[0]);
            }
            ApiClient.persistGetCache();
          } else {
            // 0.8.10 — keep instant-paint snapshot ONLY (never served instead
            // of network on uncacheable live paths).
            ApiClient.lastPaintCache.set(key, { data: res.data, ts: Date.now(), path });
            if (ApiClient.lastPaintCache.size > ApiClient.LAST_PAINT_MAX_ENTRIES) {
              const oldestKey = ApiClient.lastPaintCache.keys().next().value;
              if (oldestKey) ApiClient.lastPaintCache.delete(oldestKey);
            }
          }
        }
        return res;
      })
      .finally(() => {
        if (canCoalesce) ApiClient.inflightGets.delete(key);
      });
    if (canCoalesce) ApiClient.inflightGets.set(key, p as Promise<ApiResponse<unknown>>);
    return p;
  }

  /**
   * Execute an HTTP request with retry, timeout, and error handling.
   * (Performance Round: wrapped by `request()` above which coalesces
   * identical in-flight GETs before delegating to this implementation.)
   */
  private async requestUncached<T>(
    method: string,
    path: string,
    body?: unknown,
    options?: RequestOptions,
  ): Promise<ApiResponse<T>> {
    // In Electron, don't retry cloud — fail fast and let LAN failover kick in immediately.
    // The desktop app's LAN server (localhost:3080) has the same data, so there's no need
    // to wait through 7 seconds of cloud retries when the API server is down.
    // Task 84 perf: GET reads fail FAST (10s timeout, 1 retry) — the previous
    // default (30s × 3 retries) meant a dead/slow API black-screened every
    // navigation for 90+s ("loads after 30s or never"). Mutations keep the
    // long timeout so uploads on slow links are never cut short.
    //
    // 0.6.67 — ONBOARDING WRITES (auth confirm paths + agency create/update)
    // are the exception: each one is a rare, user-initiated, cloud-proxied
    // operation the local API cannot serve offline. The field pattern
    // "always fails on the first try, passes on the second" was the USER
    // being the retry loop — a cold first cloud connection (DNS/TLS warm-up)
    // burned the budget once, then everything was warm. These paths now
    // auto-retry twice with backoff and carry a 35s timeout so the local
    // API's own 2×15s proxy retry fits inside one renderer attempt.
    const isAuthConfirm = isAuthConfirmPath(path);
    const isAgencyWrite = method.toUpperCase() !== 'GET' && /^\/api\/agencies(\/|$)/.test(path);
    const isOnboardingWrite = isAuthConfirm || isAgencyWrite;
    // Never auto-retry non-idempotent write mutations (prevents duplicate
    // checkout sessions, duplicate reviews, double queue updates, or 2× logout).
    const isNonIdempotentMutation =
      method.toUpperCase() !== 'GET' &&
      /^\/api\/(payment|reservations|agency\/queue|reviews|auth\/logout)(\/|$)/.test(path);
    const maxRetries = options?.retries
      ?? (isNonIdempotentMutation
        ? 0
        : (isOnboardingWrite
          ? 2
          : (isElectronRuntime() ? 0 : (method === 'GET' ? 1 : this.config.retries))));
    // In Electron, use a shorter-than-default timeout so cloud failures are
    // detected quickly and LAN failover kicks in. Connection-stability round:
    // 12s (was 5s) — the renderer request is proxied through the local API
    // whose own upstream budget is ~10s; a 5s renderer timeout aborted
    // requests that were still being served, producing spurious "cloud
    // unreachable" flaps right when the API was merely slow.
    const timeoutMs = options?.timeout
      ?? (isOnboardingWrite
        ? 35_000
        : (isElectronRuntime() ? 12_000 : (method === 'GET' ? 10_000 : this.config.timeout)));
    // Re-resolve the base URL PER REQUEST (not per construction): the Capacitor
    // runtime resolver finishes asynchronously after module load, and the
    // singleton's frozen config.baseUrl would otherwise keep pointing at the
    // unreachable build-time default (10.0.2.2) forever on physical phones.
    // 0.6.23: the LAN authority override (joined offline master) wins first —
    // it must repoint ALL traffic, including this per-request path.
    // 0.6.107 — DEVICE-TO-DEVICE MANDATE: kiosk/printer operations
    // (/api/agency-devices/* — pairing, heartbeat, device-status, join-queue,
    // services fetch, receipt printing) are LOCAL operations. When a desktop
    // is pinned (blasti_kiosk_lan_base), they go to THAT desktop's local API
    // over Wi-Fi/LAN and NEVER to the cloud — they must work with the
    // internet completely down. Only genuinely remote flows (no LAN desktop
    // reachable) fall through to the cloud URL.
    const isDeviceOpPath = /^\/api\/agency-devices(\/|$)/.test(path)
    const kioskLanBase = isDeviceOpPath ? getKioskLanBase() : null
    let requestBaseUrl = getLanAuthorityOverride()?.baseUrl
      ?? (kioskLanBase
        ? kioskLanBase
        : (isCapacitorRuntime() && getNativeCloudUrl()
          ? getNativeCloudUrl() as string
          : this.config.baseUrl));
    // FIELD-AUDIT 2026-11-26 — CLOUD-EXCLUSIVE ROUTING: paths that exist ONLY
    // on the cloud API (no local implementation at all) used to be requested
    // against the LOCAL-FIRST base inside Electron and 404'd locally on every
    // poll cycle — the Device Manager's topology tree fired
    // "GET /api/lan-topology → 404 Not Found" 51×/hour against
    // http://127.0.0.1:3080 while the real route lives on the CLOUD API only.
    // (Deliberately surgical: /api/admin/* has SOME local implementations
    // (announcements, payment-settings), so only the proven-404 family is
    // redirected. The LAN-authority override base always wins untouched.)
    const CLOUD_EXCLUSIVE_PATH_RE = /^\/api\/lan-topology(\/|$)/;
    const isCloudOnlyPath = CLOUD_EXCLUSIVE_PATH_RE.test(path) && !getLanAuthorityOverride();
    if (isCloudOnlyPath && requestBaseUrl === ELECTRON_LOCAL_API_BASE) {
      requestBaseUrl = getCloudApiBaseUrl() || requestBaseUrl;
    }
    // FIELD-AUDIT 2026-11-26 — DEVICE-OP LAN-FIRST (native, no pinned base):
    // on a Wi-Fi-only branch network the kiosk/phone has NO internet, yet its
    // device ops (heartbeat, device-status, join-queue) still paid the full
    // cloud-retry cycle (12s DNS hang + 3 backoff retries ≈ 8-20s) before the
    // LAN failover ran — the "20s delay before creating the reservation" and
    // the per-mutation "cloud marked UNREACHABLE" flapping in the field log.
    // When a desktop was recently discovered (fresh sweep cache), device ops
    // go THERE first (3s budget) and fall through to the cloud loop only when
    // the LAN attempt fails — the 0.6.107 device-to-device mandate, applied
    // to the not-yet-pinned case. The Electron base already IS the local API,
    // so this only changes Capacitor/webview shells.
    const _deviceOpLanCached = isDeviceOpPath
      && !kioskLanBase
      && !getLanAuthorityOverride()
      && isNativeRuntime()
      && !isElectronRuntime();
    if (_deviceOpLanCached) {
      try {
        const { getCachedServer } = await import('./lan-discovery');
        const cachedBox = getCachedServer();
        if (cachedBox?.ip) {
          const lanUrl = `http://${cachedBox.ip}:${cachedBox.apiPort || cachedBox.port || 3080}${path}`;
          const lanCtl = new AbortController();
          const lanTimer = setTimeout(() => lanCtl.abort(), 3000);
          try {
            const lanRes = await fetch(lanUrl, {
              method,
              headers: { ...buildAuthHeaders(), ...(body !== undefined && !(typeof FormData !== 'undefined' && body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...options?.headers },
              body: body !== undefined ? JSON.stringify(body) : undefined,
              signal: lanCtl.signal,
            });
            clearTimeout(lanTimer);
            if (lanRes.ok || (lanRes.status >= 400 && lanRes.status < 500)) {
              // LAN answered (2xx business answer or a 4xx the caller must
              // see) — server IS up; do not fall through to the cloud.
              if (DEBUG_HTTP_LOGS) console.log(`[ApiClient:DEVLAN] ${method} ${path} → LAN-first OK (${lanRes.status}) ${lanUrl}`);
              return await this.parseResponse<T>(lanRes);
            }
            // 5xx from the LAN box — fall through to the cloud loop.
          } catch {
            clearTimeout(lanTimer);
            // LAN dead — fall through to the normal cloud loop (no flag
            // poisoning: the cache may simply be stale; cloud may still win).
          }
        }
      } catch { /* cache unavailable — straight to the normal loop */ }
    }
    const url = buildUrl(requestBaseUrl, path, options?.params);

    // ── Electron: pre-discover local API (inert under local-first) ──────────────────
    // Fire-and-forget: only populates use-lan-mode UI state; the request below
    // already targets http://127.0.0.1:3080 (getApiBaseUrl), which this never overrides.
    if (isElectronRuntime()) {
      preDiscoverElectronLan(); // async, non-blocking
    }

    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    // Secrecy-0.6.48 — attach the signed attestation (cached 45s; null on
    // browsers). Concurrent callers share one bridge round-trip.
    const attest = await getBlastiAttestHeader().catch(() => null);
    const headers: Record<string, string> = {
      ...buildAuthHeaders(),
      ...(attest ? { 'x-blasti-attest': attest } : {}),
      // Don't set Content-Type for FormData — browser sets it with correct boundary
      ...(body !== undefined && !isFormData ? { 'Content-Type': 'application/json' } : {}),
      // Task 55-c: client network classification for the server-side data-usage
      // ledger ({} during SSR — derivation documented in blastiNetworkHeaders).
      ...blastiNetworkHeaders(),
      ...options?.headers,
    };

    // ── UNIFIED QUEUE: idempotency keys on every mutating request ───────────
    // A network-level retransmission must never execute an operation twice
    // (e.g. call-next claiming TWO tickets from one double-click over a flaky
    // link). The central API's idempotencyGuard replays the STORED response
    // for a repeated X-Idempotency-Key, so the same logical operation always
    // yields the same result. Callers may pass their own key via headers.
    const upperMethod = method.toUpperCase();
    if (upperMethod === 'POST' || upperMethod === 'PUT' || upperMethod === 'PATCH' || upperMethod === 'DELETE') {
      let callerKey: string | undefined;
      const callerHeaders = options?.headers;
      if (callerHeaders) {
        if (typeof Headers !== 'undefined' && callerHeaders instanceof Headers) {
          callerKey = callerHeaders.get('X-Idempotency-Key') ?? callerHeaders.get('x-idempotency-key') ?? undefined;
        } else {
          const rec = callerHeaders as Record<string, string>;
          callerKey = rec['X-Idempotency-Key'] ?? rec['x-idempotency-key'];
        }
      }
      if (!callerKey && typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        headers['X-Idempotency-Key'] = crypto.randomUUID();
      }
    }

    // ── Fast LAN bypass: if the cloud API was recently marked unreachable
    // (5xx or network error in the last 30s) and we're on a native platform,
    // try the LAN server (port 3080) FIRST. This avoids waiting through the
    // full cloud-retry cycle on every button click when the API is down.
    // Use includeAuth=false: Electron local API (port 3080) has its own auth endpoints.
    //
    // 0.6.66 — in Electron requestViaLan targets the SAME local endpoint
    // (127.0.0.1:3080), so for the auth confirmation proxies (register/verify/
    // resend — each waits up to 15s on their cloud fetch) the bypass would
    // just double an already slow doomed request. Do it once, normally.
    const _sameEndpointLanRetry = isElectronRuntime() && isAuthConfirmPath(path);
    const _fastBypassEligible = isApiUnreachable() && isNativeRuntime() && !isOnlineOnlyPath(path, false) && !_sameEndpointLanRetry;
    if (_fastBypassEligible) {
      console.log(`[ApiClient:FAST_LAN] ${method} ${path} → skipping cloud (isApiUnreachable=true, ~${Math.max(0, _apiUnreachableUntil - Date.now())}ms remaining)`);
      try {
        const result = await this.requestViaLan<T>(method, path, body, options);
        console.log(`[ApiClient:FAST_LAN] ${method} ${path} → LAN OK (${result.status})`);
        return result;
      } catch (lanErr) {
        const lanStatus = lanErr instanceof ApiClientError ? lanErr.status : 0;
        // If LAN returned a 4xx, the server IS up — the route just doesn't
        // exist or the request is invalid. Retrying cloud won't help.
        // Throw the LAN error immediately so the caller can handle it.
        if (lanErr instanceof ApiClientError && lanErr.status >= 400 && lanErr.status < 500) {
          console.log(`[ApiClient:FAST_LAN] ${method} ${path} → LAN 4xx (${lanStatus}), throwing (server is up)`);
          throw lanErr;
        }
        // Network error or 5xx from LAN — fall through to normal cloud retry
        console.log(`[ApiClient:FAST_LAN] ${method} ${path} → LAN failed (status=${lanStatus}), falling through to cloud`);
      }
    } else if (isNativeRuntime()) {
      // Log WHY fast bypass was skipped (for debugging)
      const reasons: string[] = [];
      if (!isApiUnreachable()) reasons.push('apiReachable');
      if (!isNativeRuntime()) reasons.push('notNative');
      if (isOnlineOnlyPath(path, false)) reasons.push('onlineOnlyPath');
      // Only log occasionally to avoid spam — first request and when flags change
      if (!isApiUnreachable() && isOnlineOnlyPath(path, false)) {
        console.log(`[ApiClient:CLOUD] ${method} ${path} → cloud (onlineOnlyPath, skipping LAN)`);
      }
    }

    let lastError: ApiClientError | null = null;

    // Performance Round — per-request logs are dev-only. In production
    // WebViews they cost string formatting + console I/O on EVERY call for
    // zero benefit (flip on via localStorage 'blasti-debug-http'='1').
    if (DEBUG_HTTP_LOGS) {
      console.log(`[ApiClient:CLOUD] ${method} ${path} → ${url} (retries=${maxRetries}, timeout=${timeoutMs}ms, isApiUnreachable=${isApiUnreachable()})`);
    }
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // Create a new AbortController for each attempt
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      const attemptStart = performance.now();

      // If the caller provided a signal, also listen to it
      const onCallerAbort = () => controller.abort();
      options?.signal?.addEventListener('abort', onCallerAbort);

      try {
        // Determine credentials mode:
        // - Web browser: ALWAYS 'include'. The browser now talks to the cloud
        //   API on a different origin (http://localhost:3003), and the cloud
        //   CORS middleware ECHOES the request Origin with credentials
        //   enabled (apps/api/src/index.ts), so the session cookie flows on
        //   cross-origin requests. The previous logic ('omit' whenever the
        //   URL was absolute) stripped cookies from every browser request —
        //   the user logged in once and then stayed unauthenticated.
        // - Electron/Capacitor (native): 'omit' on cross-origin — auth is
        //   via the Bearer token header, and 'include' against a wildcard
        //   ACAO server would hard-fail CORS.
        // - Same-origin requests (relative URL / empty base): 'include' for
        //   cookie auth.
        const isCrossOrigin = url.startsWith('http://') || url.startsWith('https://');
        const credentialsMode: RequestCredentials = isServerSide()
          ? 'same-origin'
          : isNativeRuntime() && isCrossOrigin
            ? 'omit'
            : 'include';

        const response = await fetch(url, {
          method,
          headers,
          body: body !== undefined ? (isFormData ? body as BodyInit : JSON.stringify(body)) : undefined,
          credentials: credentialsMode,
          signal: controller.signal,
        });

        // Successful response
        if (response.ok) {
          markApiReachable(); // Cloud is back — clear the unreachable flag
          const elapsed = (performance.now() - attemptStart).toFixed(0);
          if (DEBUG_HTTP_LOGS) {
            console.log(`[ApiClient:CLOUD] ${method} ${path} → OK ${response.status} (${elapsed}ms, attempt ${attempt}/${maxRetries})`);
          }
          return await this.parseResponse<T>(response);
        }

        // Client errors (4xx) — do NOT retry, throw immediately
        if (response.status >= 400 && response.status < 500) {
          const errorBody = await this.safeParseBody(response);
          // 0.6.23 (R-21F-S2): a follower node answers 409 with
          // { code:'NOT_MASTER', master:{ip,port,...} } — activate the base
          // override immediately so the NEXT request hits the real master
          // (REST contract rule 4).
          handleNotMasterBody(errorBody);
          const elapsed = (performance.now() - attemptStart).toFixed(0);
          const logTag = (url.startsWith('http://127.0.0.1:3080') || url.startsWith('http://localhost:3080')) ? 'ApiClient:LOCAL' : 'ApiClient:CLOUD';
          console.log(`[${logTag}] ${method} ${path} → 4xx (${response.status}, ${elapsed}ms), no retry`);
          diag('req-4xx', { method, path, status: response.status, ms: elapsed, body: errorBody });
          throw new ApiClientError(
            this.buildErrorMessage(response.status, errorBody),
            response.status,
            errorBody,
          );
        }

        // 503 from our middleware — cloud API is down, skip retries and
        // go straight to LAN failover. This avoids wasting time retrying
        // a known-down server.
        //
        // 0.6.67 — onboarding writes (auth confirm + agency create/update)
        // are the exception: the LAN failover target IS the same local
        // proxy, so breaking here just turned one transient 503 into an
        // instant user-visible failure. Fall through to the generic 5xx
        // retry block instead (the proxy itself retries its cloud hop too).
        if (response.status === 503 && !isOnboardingWrite) {
          const errorBody = await this.safeParseBody(response);
          const elapsed = (performance.now() - attemptStart).toFixed(0);
          lastError = new ApiClientError(
            this.buildErrorMessage(response.status, errorBody),
            response.status,
            errorBody,
          );
          markApiUnreachable(); // Mark as unreachable for the 30s cache
          console.log(`[ApiClient:CLOUD] ${method} ${path} → 503 (${elapsed}ms), skipping retries → LAN failover`);
          diag('req-503', { method, path, ms: elapsed, body: errorBody });
          break; // Skip remaining retries — go straight to LAN failover
        }

        // Server errors (5xx) or other non-ok responses — retry if attempts remain
        if (attempt < maxRetries) {
          // Respect Retry-After header for 429
          let delay = this.config.retryDelay * Math.pow(2, attempt);
          if (response.status === 429) {
            const retryAfter = response.headers.get('Retry-After');
            if (retryAfter) {
              const retryAfterMs = parseInt(retryAfter, 10) * 1000;
              if (!isNaN(retryAfterMs)) {
                delay = Math.min(retryAfterMs, 10_000);
              }
            }
          }

          const errBody = await this.safeParseBody(response);
          lastError = new ApiClientError(
            this.buildErrorMessage(response.status, errBody),
            response.status,
            errBody,
          );

          await sleep(delay);
          continue;
        }

        // Final attempt failed — set lastError and break so LAN failover can run
        const finalBody = await this.safeParseBody(response);
        lastError = new ApiClientError(
          this.buildErrorMessage(response.status, finalBody),
          response.status,
          finalBody,
        );
        break;
      } catch (error) {
        // If it's already our error, and it's a 4xx, re-throw immediately
        if (error instanceof ApiClientError && error.status >= 400 && error.status < 500) {
          throw error;
        }

        // Network error or abort
        if (error instanceof DOMException && error.name === 'AbortError') {
          const elapsed = (performance.now() - attemptStart).toFixed(0);
          // Distinguish timeout from caller-initiated abort
          if (options?.signal?.aborted) {
            console.log(`[ApiClient:CLOUD] ${method} ${path} → cancelled by caller (${elapsed}ms)`);
            throw new ApiClientError('Request was cancelled', 0, null);
          }
          console.log(`[ApiClient:CLOUD] ${method} ${path} → timed out after ${timeoutMs}ms (${elapsed}ms actual, attempt ${attempt}/${maxRetries})`);
          diag('req-timeout', { method, path, timeoutMs, attempt, ms: elapsed });
          // CRITICAL FIX: Use `break` instead of `throw` so LAN failover at line 818 runs.
          // Previously, `throw` here exited the retry loop entirely, skipping the
          // LAN failover code. On native platforms, a cloud timeout should fall
          // through to the local API (port 3080), not immediately fail.
          if (attempt < maxRetries) {
            lastError = new ApiClientError(`Request timed out after ${timeoutMs}ms`, 0, null);
            const delay = this.config.retryDelay * Math.pow(2, attempt);
            await sleep(delay);
            continue;
          }
          lastError = new ApiClientError(`Request timed out after ${timeoutMs}ms`, 0, null);
          break;
        }
        const errMsg = error instanceof Error ? error.message : 'Unknown';
        const elapsed = (performance.now() - attemptStart).toFixed(0);
        console.log(`[ApiClient:CLOUD] ${method} ${path} → network error: ${errMsg} (${elapsed}ms, attempt ${attempt}/${maxRetries})`);
        diag('req-network-error', { method, path, message: errMsg, attempt });

        // Network error — retry if attempts remain
        if (attempt < maxRetries) {
          lastError = new ApiClientError(
            error instanceof Error ? error.message : 'Network error',
            0,
            null,
          );
          const delay = this.config.retryDelay * Math.pow(2, attempt);
          await sleep(delay);
          continue;
        }

        // Final attempt — set lastError and break so LAN failover can run
        lastError = new ApiClientError(
          error instanceof Error ? error.message : 'Network error',
          0,
          null,
        );
        break;
      } finally {
        clearTimeout(timeoutId);
        options?.signal?.removeEventListener('abort', onCallerAbort);
      }
    }

    // LAN failover: on native platforms, if all cloud retries failed with a network error
    // OR a server error (5xx — which happens when the Next.js proxy can't reach the backend),
    // try the LAN desktop server (port 3080) before giving up.
    // Use includeAuth=false: auth routes are allowed to fall through to LAN in Electron.
    // 0.6.66 — EXCEPT the auth confirmation paths in Electron: requestViaLan
    // retries the SAME local endpoint there, i.e. another 15s cloud-proxy wait
    // after the identical request just returned a definitive answer.
    const _lanEligible = lastError && isNativeRuntime() && !isOnlineOnlyPath(path, false) && !_sameEndpointLanRetry && (lastError.status === 0 || (lastError.status >= 500 && lastError.status < 600));
    if (_lanEligible) {
      markApiUnreachable(); // Mark cloud as unreachable so future requests try LAN first
      console.log(`[ApiClient:LAN] ${method} ${path} → cloud failed (status=${lastError.status}), trying LAN failover`);
      try {
        const result = await this.requestViaLan<T>(method, path, body, options);
        console.log(`[ApiClient:LAN] ${method} ${path} → LAN OK (${result.status})`);
        return result;
      } catch (lanErr) {
        // CRITICAL: Only mark as fully offline (both unreachable) when the LAN
        // error is a network error (status 0) or server error (5xx).
        // A 4xx from LAN means the server IS up but the route doesn't exist
        // or the data is missing. We must NOT treat this as "offline" —
        // other routes that LAN DOES support should continue working.
        // (See Issue #16 in the offline analysis: "A 404 from local API is
        // not a network failure.")
        //
        // FIELD-AUDIT 2026-11-26 — "No LAN server available" is a DISCOVERY
        // MISS, not a proven LAN outage: the branch desktop may be up while
        // this client simply has no pinned/discovered address yet. The old
        // code threw status-0 → markBothUnreachable() → for the next 30s
        // EVERY mutation was routed to the offline queue and join-queue was
        // REFUSED ("This operation cannot be queued") — the exact kiosk
        // field fault at 03:56:40–03:57:05 (log 2026-11-26). A missing pin
        // now fails the request WITHOUT poisoning the routing flags.
        if (lanErr instanceof ApiClientError && lanErr.status === 0 && /no lan server/i.test(lanErr.message || '')) {
          console.log(`[ApiClient:LAN] ${method} ${path} → no LAN server known (discovery miss, NOT marked offline)`);
          throw lanErr;
        }
        if (lanErr instanceof ApiClientError && (lanErr.status === 0 || lanErr.status >= 500)) {
          markBothUnreachable();
          console.log(`[ApiClient:LAN] ${method} ${path} → LAN also failed (status=${lanErr.status}), marking BOTH unreachable for 30s`);
          // LAN returned a network/server error — throw the cloud error
        } else if (lanErr instanceof ApiClientError && lanErr.status >= 400 && lanErr.status < 500) {
          // LAN returned 4xx (e.g., 404 route not implemented, 403 permission).
          // The LAN server is UP. Throw the LAN error (not cloud error)
          // so the caller gets accurate info. Do NOT mark as offline.
          console.log(`[ApiClient:LAN] ${method} ${path} → LAN 4xx (${lanErr.status}), server is UP (not marking offline)`);
          throw lanErr;
        }
        // Other error types — fall through and throw cloud error
      }
    }

    if (!_lanEligible && lastError) {
      console.log(`[ApiClient:FAIL] ${method} ${path} → no LAN failover (native=${isNativeRuntime()}, onlineOnly=${isOnlineOnlyPath(path, false)}, status=${lastError.status})`);
    }
    // Should not reach here, but just in case
    throw lastError ?? new ApiClientError('Request failed after all retries', 0, null);
  }

  // ── LAN Server Fallback ──────────────────────────────────────────────────────

  /**
   * Retry a failed request against the LAN desktop server (port 3080).
   * Only called when cloud is unreachable and we're on a native platform.
   *
   * LOCAL-FIRST NOTE (Electron): since getApiBaseUrl() returns
   * http://127.0.0.1:3080 for Electron, this path can NEVER redirect data
   * requests to the cloud — it retries the SAME local endpoint (useful for
   * its session auto-restore on 401/503). For Capacitor it still uses
   * getGlobalLanServer() from discovery results as before.
   * If neither is available, throws immediately.
   *
   * Session auto-restore: If the local API returns 401, it may be because the
   * renderer rehydrated (Fast Refresh / reload) but the IPC setLocalApiSession
   * hasn't fired yet. We re-import the session from localStorage and retry once.
   */
  private async requestViaLan<T>(
    method: string,
    path: string,
    body?: any,
    options?: RequestOptions,
  ): Promise<ApiResponse<T>> {
    let lanUrl: string | null = null;

    // In Electron this equals the primary base URL under local-first —
    // it retries the SAME local endpoint and can never hit the cloud.
    if (isElectronRuntime()) {
      lanUrl = `http://127.0.0.1:3080${path}`;

      // Also eagerly register the LAN server so subsequent calls don't re-discover
      try {
        const { setGlobalLanServer } = await import('@/hooks/use-lan-mode');
        const current = await import('@/hooks/use-lan-mode').then(m => m.getGlobalLanServer());
        if (!current) {
          setGlobalLanServer({ ip: '127.0.0.1', port: 3080 });
        }
      } catch {
        // Non-critical — continue with the request
      }
    } else {
      // Capacitor / other native: use discovered server
      const { getGlobalLanServer } = await import('@/hooks/use-lan-mode');
      let server = getGlobalLanServer();
      if (!server) {
        // 0.6.123 — ONE bounded discovery attempt instead of an instant
        // throw. Field fault 2026-11-25: a print ran while the cloud flapped
        // and the boot-time sweep had found nothing ("no LAN server
        // discovered, throwing") — the receipt was lost even though the
        // branch desktop was on the same WiFi. The boot sweep may simply have
        // run BEFORE this device associated to the AP, or WebRTC was blocked
        // then; re-deriving the subnets now (device self-reported IP first,
        // 0.6.115) and sweeping once (throttled to at most one sweep / 30s)
        // gives every route's LAN failover a real chance.
        server = await discoverLanServerOnce();
      }
      if (!server) {
        console.log(`[ApiClient:LAN] ${method} ${path} → no LAN server discovered, throwing`);
        throw new ApiClientError('No LAN server available', 0, null);
      }
      lanUrl = `http://${server.ip}:${server.port}${path}`;
    }

    console.log(`[ApiClient:LAN] ${method} ${path} → ${lanUrl}`);

    const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
    const headers: Record<string, string> = {
      // Don't set Content-Type for FormData — browser sets it with correct boundary
      ...(!isFormData ? { 'Content-Type': 'application/json' } : {}),
      ...buildAuthHeaders(),
      ...options?.headers,
    };

    // Use a short timeout for LAN requests (3s) — the server is local
    const lanController = new AbortController();
    const lanTimeout = setTimeout(() => lanController.abort(), 3000);
    const lanStart = performance.now();

    // Combine with caller's signal if provided
    if (options?.signal?.aborted) {
      clearTimeout(lanTimeout);
      throw new ApiClientError('Request was cancelled', 0, null);
    }
    const onCallerAbort = () => lanController.abort();
    options?.signal?.addEventListener('abort', onCallerAbort);

    try {
      const response = await fetch(lanUrl, {
        method,
        headers,
        body: body !== undefined ? (isFormData ? body as BodyInit : JSON.stringify(body)) : undefined,
        credentials: 'omit', // LAN server uses Bearer token auth, not cookies
        signal: lanController.signal,
      });

      clearTimeout(lanTimeout);
      options?.signal?.removeEventListener('abort', onCallerAbort);

      // ── Task 33-E: revocation lock detection (BEFORE any restore/retry) ──
      // The desktop local API (Task 33-C) answers its lock as 423 or
      // 401/403 + code AUTHORIZATION_REVOKED. Clone first — the original body
      // is still consumed by the error path below.
      if ((response.status === 423 || response.status === 401 || response.status === 403) && isElectronRuntime()) {
        const lockProbe = response.clone();
        const lockBody = await lockProbe.json().catch(() => ({} as Record<string, unknown>));
        const lockCode = typeof lockBody?.code === 'string'
          ? lockBody.code
          : typeof lockBody?.error === 'string'
            ? lockBody.error
            : null;
        if (isRevocationStatus(response.status, lockCode)) {
          console.warn(`[ApiClient:LAN] ${method} ${path} → local API revocation lock (${response.status} ${lockCode ?? ''}) — no restore/retry`);
          setRevoked(lockCode && lockCode !== 'Authentication required' ? lockCode : 'local-api-lock');
        }
      }

      // ── Session auto-restore on 401 / 503 ────────────────────────
      // After a Fast Refresh or page reload, the local API's sessionUser is
      // null → authMiddleware returns 401. Or db is null → returns 503.
      // In either case, re-importing the session via IPC may also trigger
      // the local API to re-initialize. We re-import from localStorage and retry.
      // (Task 33-E: skipped entirely while the session is revoked — a locked-out
      // session must never be re-imported.)
      if ((response.status === 401 || response.status === 503) && isElectronRuntime() && !isRevoked()) {
        const elapsed = (performance.now() - lanStart).toFixed(0);
        console.log(`[ApiClient:LAN] ${method} ${path} → ${response.status} (${elapsed}ms), attempting session restore...`);
        // For 503, only retry once to avoid infinite loops if db is permanently broken
        const restored = await this.tryRestoreLocalSession();
        if (restored) {
          console.log(`[ApiClient:LAN] ${method} ${path} → session restored, retrying...`);
          // Retry with fresh headers (token is the same, but the session is now valid)
          const retryController = new AbortController();
          const retryTimeout = setTimeout(() => retryController.abort(), 3000);
          const onRetryAbort = () => retryController.abort();
          options?.signal?.addEventListener('abort', onRetryAbort);

          try {
            const retryResponse = await fetch(lanUrl, {
              method,
              headers,
              body: body !== undefined ? (isFormData ? body as BodyInit : JSON.stringify(body)) : undefined,
              credentials: 'omit',
              signal: retryController.signal,
            });

            clearTimeout(retryTimeout);
            options?.signal?.removeEventListener('abort', onRetryAbort);

            if (retryResponse.ok) {
              const retryElapsed = (performance.now() - lanStart).toFixed(0);
              console.log(`[ApiClient:LAN] ${method} ${path} → retry after restore OK ${retryResponse.status} (${retryElapsed}ms total)`);
              return await this.parseResponse<T>(retryResponse);
            }
            // Task 33-E — if the retry itself hits the revocation lock, mark it
            // and stop (the error below propagates; no further restores).
            if (retryResponse.status === 423 || retryResponse.status === 401) {
              const retryLock = retryResponse.clone();
              const retryLockBody = await retryLock.json().catch(() => ({} as Record<string, unknown>));
              const retryLockCode = typeof retryLockBody?.code === 'string'
                ? retryLockBody.code
                : typeof retryLockBody?.error === 'string'
                  ? retryLockBody.error
                  : null;
              if (isRevocationStatus(retryResponse.status, retryLockCode)) {
                console.warn(`[ApiClient:LAN] ${method} ${path} → retry hit revocation lock (${retryResponse.status} ${retryLockCode ?? ''})`);
                setRevoked(retryLockCode && retryLockCode !== 'Authentication required' ? retryLockCode : 'local-api-lock');
              }
            }
            // Still not OK — fall through to error below
            const retryElapsed = (performance.now() - lanStart).toFixed(0);
            const errorText = await retryResponse.text().catch(() => '');
            console.log(`[ApiClient:LAN] ${method} ${path} → retry after restore still ${retryResponse.status} (${retryElapsed}ms total)`);
            throw new ApiClientError(
              `LAN request failed after session restore: ${retryResponse.status}`,
              retryResponse.status,
              errorText,
            );
          } catch (error) {
            clearTimeout(retryTimeout);
            options?.signal?.removeEventListener('abort', onRetryAbort);
            if (error instanceof ApiClientError) throw error;
            throw new ApiClientError(
              error instanceof Error ? error.message : 'LAN retry failed',
              0,
              null,
            );
          }
        } else {
          console.log(`[ApiClient:LAN] ${method} ${path} → session restore FAILED (no token/user in localStorage)`);
        }
      }

      if (!response.ok) {
        const elapsed = (performance.now() - lanStart).toFixed(0);
        const errorText = await response.text().catch(() => '');
        // 0.6.23 (R-21F-S2): NOT_MASTER 409 from a LAN node — repoint the
        // base override to the hinted master before the error propagates.
        handleNotMasterBody(safeJsonParse(errorText));
        // Structured logging for LAN errors (Issue #17 from offline analysis)
        if (response.status === 404) {
          console.warn(`[LAN 404 ROUTE_NOT_IMPLEMENTED] ${method} ${path} (${elapsed}ms) — local API does not implement this route. If this is needed offline, add it to local-api/index.js.`);
        } else if (response.status >= 500) {
          try {
            const errJson = JSON.parse(errorText);
            const detail = errJson?.detail || errJson?.error || errorText;
            console.warn(`[LAN ${response.status} SERVER_ERROR] ${method} ${path} (${elapsed}ms):`, detail);
          } catch {
            console.warn(`[LAN ${response.status} SERVER_ERROR] ${method} ${path} (${elapsed}ms):`, errorText);
          }
        } else {
          console.warn(`[LAN ${response.status}] ${method} ${path} (${elapsed}ms):`, errorText);
        }
        diag('lan-fail', { method, path, status: response.status, ms: elapsed, body: errorText ? String(errorText).slice(0, 300) : '' });
        throw new ApiClientError(
          `LAN request failed: ${response.status}`,
          response.status,
          errorText,
        );
      }

      return await this.parseResponse<T>(response);
    } catch (error) {
      const elapsed = (performance.now() - lanStart).toFixed(0);
      clearTimeout(lanTimeout);
      options?.signal?.removeEventListener('abort', onCallerAbort);
      if (error instanceof ApiClientError) {
        console.log(`[ApiClient:LAN] ${method} ${path} → error (${error.status}, ${elapsed}ms): ${error.message}`);
        throw error;
      }
      console.log(`[ApiClient:LAN] ${method} ${path} → network error (${elapsed}ms): ${error instanceof Error ? error.message : 'unknown'}`);
      diag('lan-network-error', { method, path, message: error instanceof Error ? error.message : 'unknown', ms: elapsed });
      throw new ApiClientError(
        error instanceof Error ? error.message : 'LAN request failed',
        0,
        null,
      );
    }
  }

  /**
   * Attempt to restore the local API session from localStorage.
   * Called when the local API returns 401, indicating sessionUser is null
   * (e.g. after a Fast Refresh where IPC hasn't fired yet).
   *
   * @returns true if session was successfully restored, false otherwise
   */
  private async tryRestoreLocalSession(): Promise<boolean> {
    const ok = await this.tryRestoreLocalSessionImpl();
    diag('session-restore', { ok });
    return ok;
  }

  private async tryRestoreLocalSessionImpl(): Promise<boolean> {
    try {
      // Task 33-E — never re-import a session the auth authority has revoked.
      if (isRevoked()) {
        console.log(`[ApiClient:SESSION_RESTORE] skipped — session is REVOKED`);
        return false;
      }

      // ── Task 41: token catch-up FIRST ────────────────────────────────────
      // The local API may hold a NEWER token than the renderer (main-process
      // import-session adopted a cloud-refreshed token). Ask it to hand us
      // the current token for our session chain before re-importing the
      // stale one over it (the old behavior created a token tug-of-war and
      // the intermittent "data loading failed" dashboard error).
      try {
        const { adoptLocalSession } = await import('@/lib/session-adopt');
        const adopt = await adoptLocalSession();
        if (adopt.adopted) {
          console.log(`[ApiClient:SESSION_RESTORE] adopted the local session's current token (catch-up) — no IPC re-import needed`);
          return true;
        }
      } catch { /* fall through to the legacy IPC restore */ }

      const w = window as any;
      if (!w.electronAPI?.setLocalApiSession) {
        console.log(`[ApiClient:SESSION_RESTORE] electronAPI.setLocalApiSession not available`);
        return false;
      }

      const token = localStorage.getItem('blasti-local-api-token');
      if (!token) {
        console.log(`[ApiClient:SESSION_RESTORE] no blasti-local-api-token in localStorage`);
        return false;
      }

      // Read user from Zustand persisted state
      let user = null;
      const storeData = localStorage.getItem('blasti-app');
      if (storeData) {
        try {
          const parsed = JSON.parse(storeData);
          user = parsed?.state?.user || null;
        } catch { /* invalid JSON */ }
      }

      if (!user || !user.id) {
        console.log(`[ApiClient:SESSION_RESTORE] no valid user in Zustand store (user=${user ? 'exists, no id' : 'null'})`);
        return false;
      }

      console.log(`[ApiClient:SESSION_RESTORE] importing session for user=${user.id}...`);
      // Import session into local API via IPC (synchronous from renderer's perspective)
      await w.electronAPI.setLocalApiSession({ token, user });
      console.log(`[ApiClient:SESSION_RESTORE] success for user=${user.id}`);
      return true;
    } catch (err) {
      console.log(`[ApiClient:SESSION_RESTORE] failed:`, err);
      return false;
    }
  }

  // ── Response Parsing ───────────────────────────────────────────────────────

  /**
   * Parse the response body. Tries JSON first, falls back to text.
   * Phase 4: Fixed 204 Empty Response Bug — don't try to JSON-parse empty bodies.
   * Phase 6a: Fix Capacitor Empty Body Crash — safely handle empty responses
   * by fetching text first, applying fallback {} if empty, and only parsing JSON if text exists.
   */
  private async parseResponse<T>(response: Response): Promise<ApiResponse<T>> {
    // Task 67: the local API flags grace-window accepts with
    // X-Blasti-Session-Rotated — catch up to the rotated token immediately
    // instead of presenting the stale predecessor for the whole grace window.
    maybeAdoptOnRotationHeader(response);
    const contentType = response.headers.get('content-type') ?? '';

    // Phase 6a: Fix Capacitor Empty Body Crash — safely handle empty responses
    // Fetch text first, fallback to empty object, only parse JSON if text exists
    const contentLength = response.headers.get('content-length');
    if (response.status === 204 || contentLength === '0') {
      return {
        data: null as unknown as T,
        status: response.status,
        headers: response.headers,
      };
    }

    let data: T;

    if (contentType.includes('application/json')) {
      // Fetch text first to handle empty bodies that Capacitor WebView may return
      const text = await response.text();
      if (!text || text.trim() === '') {
        // Empty body — return null instead of crashing on JSON.parse('')
        data = null as unknown as T;
      } else {
        try {
          const raw = JSON.parse(text);
          if (raw && typeof raw === 'object' && 'data' in raw && Object.keys(raw).length <= 3) {
            data = raw.data as T;
          } else {
            data = raw as T;
          }
        } catch {
          // Malformed JSON — return null instead of crashing
          data = null as unknown as T;
        }
      }
    } else {
      // For non-JSON responses (e.g. CSV export), return the text
      data = (await response.text()) as unknown as T;
    }

    return {
      data,
      status: response.status,
      headers: response.headers,
    };
  }

  /**
   * Safely parse a response body for error reporting.
   * Returns null if parsing fails.
   */
  private async safeParseBody(response: Response): Promise<unknown> {
    try {
      const text = await response.text();
      if (!text) return null;
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /**
   * Build a human-readable error message from the HTTP status and parsed body.
   */
  private buildErrorMessage(status: number, body: unknown): string {
    // Try to extract an error message from the body
    if (body && typeof body === 'object') {
      const obj = body as Record<string, unknown>;
      if (typeof obj.error === 'string') return obj.error;
      if (typeof obj.message === 'string') return obj.message;
      if (typeof obj.msg === 'string') return obj.msg;
    }

    // Fallback to status text
    const statusMessages: Record<number, string> = {
      400: 'Bad Request',
      401: 'Authentication required',
      403: 'Access denied',
      404: 'Not found',
      409: 'Conflict',
      422: 'Validation error',
      429: 'Too many requests',
      500: 'Internal server error',
      502: 'Bad gateway',
      503: 'Service unavailable',
      504: 'Gateway timeout',
    };

    return statusMessages[status] ?? `HTTP error ${status}`;
  }
}

// ─── Offline-Aware Request Wrappers ──────────────────────────────────────

/**
 * Check if the client should be treated as offline.
 *
 * On web: uses `navigator.onLine` + both-unreachable flag.
 *
 * On native (Electron/Capacitor): ONLY considers offline after the cloud→LAN
 * failover chain has been tried and BOTH failed (`isBothUnreachable()`).
 * This is critical because `navigator.onLine` reports the OS network state,
 * not whether our LAN server (port 3080) is reachable — and the LAN server
 * needs zero internet. If we short-circuit here, the monkey-patched request()
 * throws "offline, no cached data" BEFORE the cloud→LAN failover runs.
 *
 * IMPORTANT: We use `isBothUnreachable()` (not `isApiUnreachable()`) here.
 * `isApiUnreachable()` is set when only the CLOUD fails (for the fast LAN
 * bypass optimization). If we used it here, ALL requests would be routed
 * to WatermelonDB for 30s after any cloud failure — even when LAN is
 * working perfectly. `isBothUnreachable()` is only set when BOTH cloud
 * AND LAN have failed, which is the correct condition for true offline.
 */
function isEffectivelyOffline(): boolean {
  if (isServerSide()) return false;

  // CRITICAL: On native platforms, only treat as offline when BOTH
  // cloud and LAN have been tried and failed. Use `isBothUnreachable()`
  // (NOT `isApiUnreachable()` which is set when only cloud fails).
  // See the JSDoc above for the full explanation of why this matters.
  if (isNativeRuntime()) {
    const result = isBothUnreachable();
    // Only log on transitions (not every poll) — log when it changes
    return result;
  }

  // Web: use navigator.onLine as a fast signal (no LAN server available)
  if (!navigator.onLine) return true;
  if (isBothUnreachable()) return true;
  return false;
}

/** Legacy alias — kept for backward compat */
const isOffline = isEffectivelyOffline;

// ─── Enhanced ApiClient with Offline Support (WatermelonDB-backed) ──────────────
//
// Replaces the legacy IndexedDB-based offline-queue.ts and offline-cache.ts.
// WatermelonDB now provides both the offline write path (local records that
// sync via /api/sync/push) and the offline read path (reactive queries
// against the local SQLite/LokiJS database).

// ─── API Path → Local Table Mapping ──────────────────────────────────────
// Maps web app API paths to local SQLite table names for Electron local DB fallback.
function mapApiPathToTable(path: string): string | null {
  if (path.includes('/reservations')) return 'reservations';
  if (path.includes('/agencies')) return 'agencies';
  if (path.includes('/services')) return 'services';
  if (path.includes('/branches')) return 'branches';
  if (path.includes('/counters')) return 'counters';
  if (path.includes('/notifications')) return 'notifications';
  if (path.includes('/queue_settings') || path.includes('/queue-settings')) return 'queue_settings';
  if (path.includes('/reviews')) return 'reviews';
  return null;
}

// We extend the existing class to avoid breaking the API
const _originalRequest = ApiClient.prototype.request;

ApiClient.prototype.request = async function<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: RequestOptions,
): Promise<ApiResponse<T>> {
  const isGet = method === 'GET';
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
  const isApiCall = path.startsWith('/api/');

  // ── Paths that MUST always reach the server (never use offline fallback) ───────
  // Auth endpoints, account management, and anything that can't be queued offline.
  // Without this, a single transient network blip marks the API as "unreachable"
  // for 30 seconds, blocking login even when the cloud API is running.
  // Uses includeAuth=true: WatermelonDB cache must never serve cached auth data.
  const _offlineExcluded = isOnlineOnlyPath(path, true);
  const _isOffline = isOffline();
  const _isBothDown = isBothUnreachable();
  const _isApiDown = isApiUnreachable();

  // Decision matrix — one log line per request showing the full routing decision
  // Only log when the path is non-trivial (offline, excluded, mutation, or online-only)
  // to avoid spamming on every polling GET that goes through the normal LAN path.
  if (_isOffline || _offlineExcluded || isMutation || (isApiUnreachable() && isOnlineOnlyPath(path, false))) {
    const decisionParts: string[] = [];
    decisionParts.push(`offline=${_isOffline}`);
    decisionParts.push(`bothDown=${_isBothDown}`);
    decisionParts.push(`apiDown=${_isApiDown}`);
    if (_offlineExcluded) decisionParts.push('excluded=true');
    if (!isApiCall) decisionParts.push('nonApi');
    if (isGet) decisionParts.push('GET');
    if (isMutation) decisionParts.push(`MUT(${method})`);
    console.log(`[ApiClient:ROUTE] ${method} ${path} → ${decisionParts.join(' ')}`);
  }

  // ── Offline GET: Query WatermelonDB for cached records ───────────────────────
  if (isGet && isApiCall && _isOffline && !_offlineExcluded) {
    console.log(`[ApiClient:OFFLINE_GET] ${method} ${path} → WatermelonDB (bothUnreachable=${_isBothDown})`);
    try {
      const { getOfflineReservations, getOfflineAgencies, getOfflineServices } =
        await import('./offline-layer');

      let result: { data: any[] | null; found: boolean } = { data: null, found: false };

      if (path.includes('/reservations')) {
        const agencyId = options?.params?.agencyId as string | undefined;
        result = await getOfflineReservations({ agencyId });
      } else if (path.includes('/agencies')) {
        result = await getOfflineAgencies();
      } else if (path.includes('/services')) {
        const agencyId = options?.params?.agencyId as string | undefined;
        result = await getOfflineServices(agencyId);
      }

      if (result.found && result.data) {
        console.log(`[ApiClient:OFFLINE_GET] ${method} ${path} → WatermelonDB HIT (${result.data.length} rows)`);
        return {
          data: result.data as unknown as T,
          status: 200,
          headers: new Headers(),
        };
      }
    } catch {
      // WDB not available
      console.log(`[ApiClient:OFFLINE_GET] ${method} ${path} → WatermelonDB unavailable/error`);
    }
    // No local data — return offline error
    console.log(`[ApiClient:OFFLINE_GET] ${method} ${path} → no cached data, throwing`);
    throw new ApiClientError('You are offline and no cached data is available', 0, null);
  }

  // ── Offline Mutation: Store in WatermelonDB ─────────────────────
  // 0.6.171 — ONLY reservation mutations are queueable (the WDB offline layer
  // implements reservation create + status transitions and nothing else), so
  // ONLY they may be intercepted here. Everything else MUST fall through to
  // the live request path even when the offline latch is armed:
  // isEffectivelyOffline() can be true while the server this request actually
  // targets is perfectly healthy. In LAN/WiFi-only desktops every cloud-proxy
  // route (auth/settings/sync) fails the whole cloud→LAN chain (both hops hit
  // the same local API) and arms isBothUnreachable() for 30s, repeatedly — the
  // latch is effectively permanent with no internet. Pre-refusing here made
  // the Devices Manager pairing request (and every other LAN-local mutation:
  // counter create, queue launch, device ops) fail WITHOUT a single byte on
  // the wire with "This operation cannot be queued — the API server recently
  // returned an error" even though the local API was up the whole time.
  // Attempting the request is always honest: the failover chain below either
  // succeeds (latch was stale) or throws an accurate network error.
  const isQueueableOfflineMutation =
    isMutation && isApiCall && !_offlineExcluded && path.includes('/reservations');
  if (isMutation && isApiCall && !_offlineExcluded && _isOffline && !isQueueableOfflineMutation) {
    console.log(`[ApiClient:OFFLINE_MUT] ${method} ${path} → NOT queueable (non-reservation) — attempting live request despite offline latch (bothDown=${_isBothDown})`);
  }
  if (isQueueableOfflineMutation && _isOffline) {
    console.log(`[ApiClient:OFFLINE_MUT] ${method} ${path} → WatermelonDB queue (bothUnreachable=${_isBothDown})`);
    try {
      const { createOfflineReservation, updateOfflineReservationStatus } =
        await import('./offline-layer');

      // Reservation creation
      if (path.includes('/reservations') && method === 'POST' && body) {
        const payload = body as any;
        const result = await createOfflineReservation({
          agencyId: payload.agencyId,
          serviceId: payload.serviceId,
          userId: payload.userId,
          customerName: payload.customerName || payload.walkInCustomerName,
          customerPhone: payload.customerPhone,
          notes: payload.notes,
          fixedTimeEnabled: payload.fixedTimeEnabled,
          preferredTime: payload.preferredTime,
        });

        if (result.success) {
          console.log(`[ApiClient] Stored offline reservation in WatermelonDB: ${path}`);
          return {
            data: { success: true, offline: true, id: result.recordId, message: result.message } as unknown as T,
            status: 202,
            headers: new Headers(),
          };
        }
      }

      // Reservation status update
      if (path.match(/\/reservations\/[^/]+\/?(call|complete|cancel|postpone)?/) && (method === 'PATCH' || method === 'PUT')) {
        const parts = path.split('/').filter(Boolean);
        const reservationId = parts[1];
        const action = parts[2];
        const payload = (body as any) || {};

        const statusMap: Record<string, string> = {
          call: 'CALLED',
          complete: 'COMPLETED',
          cancel: 'CANCELLED',
          postpone: 'POSTPONED',
        };
        const newStatus = statusMap[action] || payload.status || 'WAITING';

        const result = await updateOfflineReservationStatus(reservationId, newStatus, {
          counterId: payload.counterId,
          calledAt: action === 'call' ? new Date() : undefined,
          completedAt: action === 'complete' ? new Date() : undefined,
          cancelledAt: action === 'cancel' ? new Date() : undefined,
        });

        if (result.success) {
          console.log(`[ApiClient] Updated offline reservation in WatermelonDB: ${path}`);
          return {
            data: { success: true, offline: true, message: result.message } as unknown as T,
            status: 202,
            headers: new Headers(),
          };
        }
      }
    } catch (err) {
      console.warn('[ApiClient] WatermelonDB offline mutation failed:', err);
    }

    // WDB could not queue this reservation (no body / unknown shape) — fall
    // through to the live request path below. If the server is genuinely
    // unreachable, the failover chain throws an accurate error and the error
    // path retries the WDB queue (wdbMutEligible). No pre-refusal here:
    // 0.6.171 removed the "This operation cannot be queued" throw because it
    // blocked LAN/WiFi-only mutations (device pairing, counter create, queue
    // launch) that the latch wrongly believed were offline.
  }

  // ── Online-only path + cloud known-down → fail fast ─────────────────────
  // When the cloud API is unreachable and the path has no offline/LAN
  // implementation, don't waste 2+ seconds on a guaranteed cloud failure.
  // The caller should handle this gracefully (e.g., hide analytics charts).
  //
  // 0.6.66 — ACCOUNT CREATION / CONFIRMATION IS ALWAYS ATTEMPTED. The 30s
  // `isApiUnreachable` flag is set by ANY 5xx/network failure of the
  // configured base — in Electron that base is the LOCAL API (:3080), whose
  // /api/auth/register + /api/auth/verify routes are live CLOUD PROXIES.
  // Fail-fast-ing those paths here blocked new signups for 30s after one
  // transient error and surfaced the raw "Cloud API unreachable and this
  // endpoint has no offline fallback" message at the confirmation step
  // ("stuck at confirmation") — even though the very next attempt would have
  // succeeded. These endpoints are rare, user-initiated, and short, so the
  // worst case (one doomed request) is acceptable; a blocked signup is not.
  const isAuthConfirm = isAuthConfirmPath(path);
  if (isNativeRuntime() && isApiUnreachable() && isOnlineOnlyPath(path, false) && !isAuthConfirm) {
    const rem = Math.max(0, _apiUnreachableUntil - Date.now());
    console.log(`[ApiClient:SKIP] ${method} ${path} → cloud down & online-only, failing fast (~${rem}ms until retry)`);
    throw new ApiClientError('Cloud API unreachable and this endpoint has no offline fallback', 0, null);
  }

  // ── Online: Normal request flow ─────────────────────────────────────
  try {
    const result = await _originalRequest.call(this, method, path, body, options);
    return result;
  } catch (error) {
    const errStatus = error instanceof ApiClientError ? error.status : -1;
    const errNet = error instanceof ApiClientError ? error.isNetworkError : false;
    const errMsg = error instanceof ApiClientError ? error.message : String(error);
    console.log(`[ApiClient:ERROR] ${method} ${path} → failed (status=${errStatus}, netErr=${errNet}, bothUnreachable=${isBothUnreachable()}, offlineExcluded=${_offlineExcluded}, msg="${errMsg}")`);
    // ── Network error on mutation: Try WatermelonDB queue ──────────────────────────────
    // Trigger on network errors (status 0), server errors (5xx), OR when BOTH
    // cloud and LAN are unreachable. Use isBothUnreachable() (not isApiUnreachable)
    // because isApiUnreachable is set when only cloud fails — LAN may still work.
    const wdbMutEligible = isMutation && isApiCall && !_offlineExcluded && error instanceof ApiClientError && (error.isNetworkError || error.status >= 500 || isBothUnreachable());
    if (wdbMutEligible) {
      console.log(`[ApiClient:WDB_MUT] ${method} ${path} → trying offline queue (status=${errStatus}, netErr=${errNet}, bothDown=${isBothUnreachable()})`);
      try {
        const { createOfflineReservation, updateOfflineReservationStatus } =
          await import('./offline-layer');

        // Reservation creation
        if (path.includes('/reservations') && method === 'POST' && body) {
          const payload = body as any;
          const result = await createOfflineReservation({
            agencyId: payload.agencyId,
            serviceId: payload.serviceId,
            userId: payload.userId,
            customerName: payload.customerName || payload.walkInCustomerName,
            customerPhone: payload.customerPhone,
            notes: payload.notes,
            fixedTimeEnabled: payload.fixedTimeEnabled,
            preferredTime: payload.preferredTime,
          });

          if (result.success) {
            console.log(`[ApiClient:WDB_MUT] ${method} ${path} → queued in WatermelonDB`);
            return {
              data: { success: true, offline: true, id: result.recordId, message: 'Queued for sync when online' } as unknown as T,
              status: 202,
              headers: new Headers(),
            };
          }
        }

        // Reservation status update (call, complete, cancel, postpone)
        // Matches: /reservations/:id, /reservations/:id/call, /reservations/:id/complete, etc.
        const statusMatch = path.match(/\/reservations\/([^/]+)\/?(?:(call|complete|cancel|postpone))?$/);
        if (statusMatch && (method === 'PATCH' || method === 'PUT')) {
          const reservationId = statusMatch[1];
          const action = statusMatch[2];
          const payload = (body as any) || {};

          const statusMap: Record<string, string> = {
            call: 'CALLED',
            complete: 'COMPLETED',
            cancel: 'CANCELLED',
            postpone: 'POSTPONED',
          };
          const newStatus = statusMap[action || ''] || payload.status || 'WAITING';

          const result = await updateOfflineReservationStatus(reservationId, newStatus, {
            counterId: payload.counterId,
            calledAt: action === 'call' ? new Date() : undefined,
            completedAt: action === 'complete' ? new Date() : undefined,
            cancelledAt: action === 'cancel' ? new Date() : undefined,
          });

          if (result.success) {
            console.log(`[ApiClient:WDB_MUT] ${method} ${path} → status queued in WatermelonDB (${statusMap[action || ''] || payload.status || 'WAITING'})`);
            return {
              data: { success: true, offline: true, message: result.message } as unknown as T,
              status: 202,
              headers: new Headers(),
            };
          }
        }
      } catch {
        // WDB not available
      }
    }

    // ── Network error on GET: Try WatermelonDB cache ──────────────────────────────
    const wdbGetEligible = isGet && isApiCall && !_offlineExcluded && error instanceof ApiClientError && (error.isNetworkError || error.status >= 500 || isBothUnreachable());
    if (wdbGetEligible) {
      console.log(`[ApiClient:WDB_GET] ${method} ${path} → trying WatermelonDB cache (status=${errStatus}, netErr=${errNet}, bothDown=${isBothUnreachable()})`);
      try {
        const { getOfflineReservations, getOfflineAgencies, getOfflineServices, getOfflineBranches, getOfflineNotifications } =
          await import('./offline-layer');

        let result: { data: any[] | null; found: boolean } = { data: null, found: false };

        if (path.includes('/reservations')) {
          const agencyId = options?.params?.agencyId as string | undefined;
          result = await getOfflineReservations({ agencyId });
        } else if (path.includes('/agencies')) {
          result = await getOfflineAgencies();
        } else if (path.includes('/services')) {
          const agencyId = options?.params?.agencyId as string | undefined;
          result = await getOfflineServices(agencyId);
        } else if (path.includes('/branches')) {
          const agencyId = options?.params?.agencyId as string | undefined;
          if (agencyId) {
            const data = await getOfflineBranches(agencyId);
            if (data) result = { data, found: true };
          }
        } else if (path.includes('/notifications')) {
          result = await getOfflineNotifications();
        }

        if (result.found && result.data) {
          console.log(`[ApiClient:WDB_GET] ${method} ${path} → WatermelonDB HIT (${result.data.length} rows)`);
          return {
            data: result.data as unknown as T,
            status: 200,
            headers: new Headers(),
          };
        }
      } catch {
        // WDB not available
      }

      // ── Electron local API proxy fallback ──────────────────────────────
      // When WatermelonDB cache misses (e.g. aggregate routes like
      // /api/agency/stats that WDB can't serve), try fetching directly
      // from the local API (port 3080) via IPC or fetch. This catches the
      // case where the cloud failed AND the LAN failover was skipped
      // (e.g. AbortError that was already fixed, or both-unreachable flag).
      console.log(`[ApiClient:WDB_GET] ${method} ${path} → WatermelonDB miss, trying local API proxy`);
      if (isElectronRuntime()) {
        try {
          const lanProxyUrl = `http://127.0.0.1:3080${path}`;
          const headers = { ...buildAuthHeaders(), 'Content-Type': 'application/json' };
          const proxyController = new AbortController();
          const proxyTimeout = setTimeout(() => proxyController.abort(), 3000);
          try {
            const proxyRes = await fetch(lanProxyUrl, {
              method,
              headers,
              credentials: 'omit',
              signal: proxyController.signal,
            });
            clearTimeout(proxyTimeout);
            if (proxyRes.ok) {
              const proxyData = await proxyRes.json().catch(() => null);
              console.log(`[ApiClient:LAN_PROXY] ${method} ${path} → OK (${proxyRes.status})`);
              return {
                data: proxyData as unknown as T,
                status: proxyRes.status,
                headers: proxyRes.headers,
              };
            }
            console.log(`[ApiClient:LAN_PROXY] ${method} ${path} → ${proxyRes.status}`);
            // 401/423 from proxy — Task 33-E: detect the revocation lock first;
            // only attempt a session restore when NOT revoked.
            if ((proxyRes.status === 401 || proxyRes.status === 423) && !isRevoked()) {
              const lockBody = await proxyRes.clone().json().catch(() => ({} as Record<string, unknown>));
              const lockCode = typeof lockBody?.code === 'string'
                ? lockBody.code
                : typeof lockBody?.error === 'string'
                  ? lockBody.error
                  : null;
              if (isRevocationStatus(proxyRes.status, lockCode)) {
                console.warn(`[ApiClient:LAN_PROXY] ${method} ${path} → revocation lock (${proxyRes.status} ${lockCode ?? ''}) — no restore`);
                setRevoked(lockCode && lockCode !== 'Authentication required' ? lockCode : 'local-api-lock');
              } else {
                const restored = await (this as any).tryRestoreLocalSession();
                if (restored) {
                  const retryRes = await fetch(lanProxyUrl, { method, headers, credentials: 'omit', signal: AbortSignal.timeout(3000) });
                  if (retryRes.ok) {
                    const retryData = await retryRes.json().catch(() => null);
                    console.log(`[ApiClient:LAN_PROXY] ${method} ${path} → OK after session restore`);
                    return { data: retryData as unknown as T, status: retryRes.status, headers: retryRes.headers };
                  }
                }
              }
            }
          } catch (proxyErr) {
            clearTimeout(proxyTimeout);
            console.log(`[ApiClient:LAN_PROXY] ${method} ${path} → failed: ${proxyErr instanceof Error ? proxyErr.message : 'unknown'}`);
          }
        } catch (err) {
          console.warn('[ApiClient] LAN proxy fallback error:', err);
        }

        // ── Electron local DB direct query fallback via IPC ──────────────────
        // For simple table routes that don't need aggregation
        try {
          const wAPI = (window as unknown as Record<string, unknown>).electronAPI as any;
          if (wAPI?.queryLocalDb) {
            const pathToTable = mapApiPathToTable(path);
            if (pathToTable) {
              const agencyId = options?.params?.agencyId;
              const dbResult = await wAPI.queryLocalDb({
                table: pathToTable,
                options: agencyId ? { agencyId } : {},
              });
              if (dbResult?.success && dbResult?.data?.length > 0) {
                console.log(`[ApiClient] Electron local DB fallback: ${path} → ${pathToTable} (${dbResult.data.length} rows)`);
                return {
                  data: dbResult.data as unknown as T,
                  status: 200,
                  headers: new Headers(),
                };
              }
            }
          }
        } catch (err) {
          console.warn('[ApiClient] Electron local DB fallback failed:', err);
        }
      }
    }

    // Re-throw original error — with a comprehensive summary of WHY no fallback worked
    const skipReasons: string[] = [];
    if (!isGet && !isMutation) skipReasons.push('non-GET/MUT');
    if (!isApiCall) skipReasons.push('nonApi');
    if (_offlineExcluded) skipReasons.push('excluded');
    if (!(error instanceof ApiClientError)) skipReasons.push('non-ApiClientError');
    if (error instanceof ApiClientError && !error.isNetworkError && error.status < 500) skipReasons.push(`4xx(${errStatus})`);
    if (isGet) {
      if (!wdbGetEligible) skipReasons.push('wdbGet_ineligible');
    } else if (isMutation) {
      if (!wdbMutEligible) skipReasons.push('wdbMut_ineligible');
    }
    console.log(`[ApiClient:THROW] ${method} ${path} → all fallbacks exhausted [${skipReasons.join(', ')}] status=${errStatus} msg="${errMsg}"`);
    throw error;
  }
};


// ─── Singleton Export ─────────────────────────────────────────────────────────────────

/**
 * Default API client singleton.
 *
 * - On the web: uses relative URLs (same-origin requests)
 * - On Electron: uses the embedded local API http://127.0.0.1:3080 (local-first)
 * - On Capacitor: uses `NEXT_PUBLIC_API_URL` or `http://localhost:3003`
 * - On the server: uses `INTERNAL_API_URL` or `http://localhost:3000`
 *
 * Import this in client components:
 * ```ts
 * import { apiClient } from '@/lib/api-client';
 * ```
 */
export const apiClient = new ApiClient();

/**
 * cache-1: runtime handle for the singleton, reachable from STATIC methods
 * (revalidateEntry needs parseResponse + config). Assigned at module init;
 * static cache paths only run after module evaluation completes.
 */
const apiClientRef: ApiClient = apiClient;
