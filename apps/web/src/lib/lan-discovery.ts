/**
 * BLASTI LAN Discovery Client
 *
 * Automatically discovers BLASTI desktop servers on the local network.
 * Uses HTTP scanning since browsers can't receive UDP broadcasts.
 *
 * Discovery Strategy:
 * 1. Check if we're already on the same host (localhost)
 * 2. Probe the gateway of our DERIVED subnet (WebRTC local IP when the page
 *    hostname isn't a real IP — Capacitor/localhost shells; else the page IP)
 * 3. Scan the derived /24, then the common LAN ranges on the API port
 * 4. Fall back to the cloud server if nothing found
 *
 * Only `service: 'blasti-local'` responses count as a desktop. The historic
 * 'blasti-lan' service is IGNORED here — it polluted the LAN cache and made
 * it flap between cloud and LAN entries (Task 2-b).
 *
 * The discovered server info is cached and used for API + Socket.IO connections.
 */

import { getLocalIp } from './get-local-ip';
// 0.6.91 — device event stream (Logs Manager "Devices" tab).
import { logDevice } from './remote-logger';

// ─── Types ─────────────────────────────────────────────────────────────────

/**
 * 0.6.23 (R-21F-S2) — the elected master as advertised by a node's beacon
 * (`GET /api/discover` additive fields). Old desktops omit everything here.
 */
export interface DiscoveredMasterHint {
  instanceId?: string;
  name?: string;
  ip?: string;
  port?: number;
  term?: number;
}

export interface DiscoveredServer {
  service: string;
  version: string;
  name: string;
  displayName?: string;
  hostname: string;
  ip: string;
  port: number;
  apiPort: number;
  webPort: number;
  platform: string;
  uptime: number;
  networkInterface?: string;
  syncReady?: boolean;
  // ── 0.6.23 LAN authority (additive, optional — absent on old desktops) ──
  /** 'MASTER' | 'FOLLOWER' | 'CANDIDATE' — election role of this node. */
  role?: string;
  /** Current election term of this node. */
  term?: number;
  /** Node hardware/health score used by the election. */
  specScore?: number;
  /** Stable instance id of this node. */
  instanceId?: string;
  /** Agency scope this node serves (null = unrestricted). */
  agencyId?: string | null;
  /** Branch scope this node serves (null = unrestricted). */
  branchId?: string | null;
  /** The node's view of the current master (null while it IS the master). */
  master?: DiscoveredMasterHint | null;
  /** True when this desktop runs a LAN-authority-capable build. */
  lanAuthority?: boolean;
}

// ─── Constants ──────────────────────────────────────────────────────────────

const DISCOVERY_ENDPOINT = '/api/discover';
const DISCOVERY_TIMEOUT = 800; // 0.6.75: local HTTP beacons answer in ms — 800ms is generous
const CACHE_KEY = 'blasti_lan_server';
const CACHE_TTL = 5 * 60 * 1000; // 5 minutes cache
// 0.6.75 speed pass: bounded worker pool (48) instead of sequential waves of
// 10 — the batch loop waited for the slowest IP of each wave (up to one full
// timeout) before the next wave started, so a /24 took ~13s in the worst case.
const SCAN_CONCURRENCY = 48; // Probe 48 IPs at once (32–64 recommended band)
// 0.6.86 — full /24 coverage: the old cap of 128 silently skipped .129-.254,
// which is exactly where DHCP placed many desktops/kiosks — those peers were
// UNDISCOVERABLE ("cannot link computers for multi-window use", "kiosk cannot
// connect"). 254 hosts × 48-way pool × 800ms timeout bounds the sweep.
const SCAN_CAP = 254; // Max IPs scanned per subnet — full /24
const DEFAULT_API_PORT = parseInt(process.env.NEXT_PUBLIC_API_PORT || '3080', 10);

// M27: single-sweep mutex — 0.6.75 restores the actual flag (the check
// existed but the flag was never assigned, so the mutex never engaged).
let isScanning = false;
// FIELD-AUDIT 2026-11-26 — the mutex used to return null INSTANTLY when a
// sweep was already in flight. Callers (requestViaLan → discoverLanServerOnce,
// kiosk auto-connect) interpreted that null as "no desktop on this network"
// and the api-client failover then threw status-0 → markBothUnreachable() →
// every mutation was REFUSED for 30s ("Kiosk join failed: This operation
// cannot be queued") even though the branch desktop was up the whole time.
// The in-flight promise lets a second caller JOIN the running sweep and
// receive its winner instead of a false negative.
let scanInFlight: Promise<DiscoveredServer | null> | null = null;

// ─── Cache Management ───────────────────────────────────────────────────────

export function getCachedServer(): DiscoveredServer | null {
  if (typeof window === 'undefined') return null;
  try {
    const cached = localStorage.getItem(CACHE_KEY);
    if (!cached) return null;
    const { server, timestamp } = JSON.parse(cached);
    if (Date.now() - timestamp > CACHE_TTL) {
      localStorage.removeItem(CACHE_KEY);
      return null;
    }
    return server;
  } catch {
    return null;
  }
}

function cacheServer(server: DiscoveredServer): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify({ server, timestamp: Date.now() }));
  } catch {
    // ignore
  }
}

export function clearCache(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {
    // ignore
  }
}

// ─── Single IP Scanner ──────────────────────────────────────────────────────

/**
 * 0.6.23 — rank a discovered node for sweep preference: an elected MASTER
 * always beats a FOLLOWER, which beats an unknown/CANDIDATE node.
 */
function lanAuthorityRank(server: DiscoveredServer): number {
  if (server.role === 'MASTER') return 0;
  if (server.role === 'FOLLOWER') return 1;
  return 2;
}

async function scanIP(ip: string, port: number): Promise<DiscoveredServer | null> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DISCOVERY_TIMEOUT);

  try {
    const url = `http://${ip}:${port}${DISCOVERY_ENDPOINT}`;
    const response = await fetch(url, {
      method: 'GET',
      signal: controller.signal,
      headers: { 'Accept': 'application/json' },
      mode: 'cors',
    });

    clearTimeout(timeoutId);

    if (!response.ok) return null;

    const data = await response.json();
    // Task 2-b: ONLY 'blasti-local' is a desktop. 'blasti-lan' (cloud LAN
    // helper) responses used to be cached here and made the cache flap
    // between the cloud origin and the real LAN server.
    if (data.service === 'blasti-local') {
      const beacon = data as DiscoveredServer;
      // 0.6.23 (R-21F-S2): pass the LAN-authority election fields through
      // when the desktop serves them (additive — absent fields stay unset and
      // everything behaves exactly as before on old desktops).
      // 0.6.115 — field logs showed "pinned the branch desktop at
      // undefined:3080": some desktop builds answered /api/discover WITHOUT
      // the `ip` field. Backfill it from the address actually probed so the
      // pinned server, the kiosk LAN base and every log line carry a real IP.
      return {
        ...beacon,
        ip: typeof data.ip === 'string' && data.ip ? data.ip : ip,
        hostname: typeof data.hostname === 'string' && data.hostname ? data.hostname : beacon.hostname || ip,
        role: typeof data.role === 'string' ? data.role : undefined,
        term: typeof data.term === 'number' ? data.term : undefined,
        specScore: typeof data.specScore === 'number' ? data.specScore : undefined,
        instanceId: typeof data.instanceId === 'string' ? data.instanceId : undefined,
        agencyId: typeof data.agencyId === 'string' ? data.agencyId : null,
        branchId: typeof data.branchId === 'string' ? data.branchId : null,
        master: data.master && typeof data.master === 'object' ? (data.master as DiscoveredMasterHint) : null,
        lanAuthority: data.lanAuthority === true,
      };
    }
    return null;
  } catch {
    clearTimeout(timeoutId);
    return null;
  }
}

// ─── Gateway Probe (replaces the fake mDNS lookups) ─────────────────────────

/**
 * Probe the gateway (assumed .1) of each candidate subnet for the desktop
 * beacon. The previous implementation "checked" blasti.local /
 * blasti._tcp.local — names nothing in the system announces — so it burned
 * a DNS timeout on every discovery pass. The gateway .1 is where the BLASTI
 * desktop (often also the router/NAT) is most likely to live.
 * 0.6.75: all gateways probed in PARALLEL (was: one sequential await each).
 */
async function checkGatewayServers(subnets: string[]): Promise<DiscoveredServer | null> {
  const results = await Promise.all(
    subnets.map((subnet) => scanIP(`${subnet}.1`, DEFAULT_API_PORT))
  );
  return (
    results
      .filter((r): r is DiscoveredServer => r !== null)
      .sort((a, b) => lanAuthorityRank(a) - lanAuthorityRank(b))[0] ?? null
  );
}

// ─── Localhost Check ────────────────────────────────────────────────────────

async function checkLocalhost(): Promise<DiscoveredServer | null> {
  // If we're already served from localhost, check if the LAN server is running
  if (typeof window !== 'undefined' && window.location.hostname === 'localhost') {
    return await scanIP('127.0.0.1', DEFAULT_API_PORT);
  }
  return null;
}

// ─── LAN Scanner ────────────────────────────────────────────────────────────

async function scanSubnet(
  subnet: string,
  port: number,
  onProgress?: (scanned: number, total: number) => void
): Promise<DiscoveredServer | null> {
  // L13: Skip .255 broadcast address — scan .1 through .{SCAN_CAP}
  // Task 2-b: a full 254-host sweep × 13 subnets is minutes of waiting on
  // unresponsive hosts; SCAN_CAP bounds each subnet scan.
  const ips = Array.from({ length: Math.min(254, SCAN_CAP) }, (_, i) => `${subnet}.${i + 1}`);
  const total = ips.length;
  // 0.6.75 — bounded worker pool instead of sequential batches of 10. The old
  // loop waited for the SLOWEST IP of each batch (up to one full timeout)
  // before starting the next batch; a shared-index worker pool keeps every
  // slot busy and stops the whole subnet the moment an elected MASTER answers.
  let index = 0;
  let scanned = 0;
  let best: DiscoveredServer | null = null;
  let bestRank = 3; // 0 = MASTER (best possible) … 2 = unknown — 3 = none yet

  const workers = Array.from(
    { length: Math.min(SCAN_CONCURRENCY, ips.length) },
    async () => {
      while (index < ips.length) {
        if (bestRank === 0) return; // early exit — nothing beats a MASTER
        const ip = ips[index++];
        const result = await scanIP(ip, port);
        scanned++;
        onProgress?.(scanned, total);
        if (result) {
          const rank = lanAuthorityRank(result);
          if (rank < bestRank) {
            bestRank = rank;
            best = result;
          }
        }
      }
    }
  );

  await Promise.all(workers);
  return best;
}

// ─── Local Subnet Derivation (Task 2-b) ─────────────────────────────────

/**
 * Derive the most likely LAN subnet(s) for THIS device.
 * Order: (1) the /24 of the page hostname when it IS a real IP (served from
 * a LAN host), (2) the /24 of the WebRTC local IP — the only reliable source
 * inside Capacitor/localhost shells, where window.location.hostname is
 * 'localhost' and the old hostname-derived subnet never existed.
 * 0.6.115 — (3) the /24 of the DEVICE'S OWN reported LAN IP. Field logs
 * (2026-11-23) showed a kiosk on 192.168.100.2 sweeping ONLY the three
 * hardcoded fallbacks (192.168.0/192.168.1/10.0.0) because modern Android
 * WebViews mDNS-obfuscate WebRTC — the 192.168.100 desktop was NEVER probed
 * ("LAN discovery finished with NO desktop box found", 2,607 occurrences).
 * The native plugin already reports the device's real LAN IP to the WebView;
 * sweeping its /24 is the deterministic fix.
 */
async function deriveCandidateSubnets(candidateIps: string[] = []): Promise<string[]> {
  const subnets: string[] = [];
  const push = (ip: string) => {
    const parts = ip.split('.');
    if (parts.length === 4 && parts.every((p) => /^\d{1,3}$/.test(p))) {
      const subnet = parts.slice(0, 3).join('.');
      if (!subnets.includes(subnet)) subnets.push(subnet);
    }
  };
  const currentHost = typeof window !== 'undefined' ? window.location.hostname : '';
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(currentHost || '')) {
    push(currentHost);
  }
  // 0.6.115 — the device's self-reported LAN IP(s) (native plugin / heartbeat
  // probe) come FIRST: they are the ground truth on shells where WebRTC lies.
  for (const cand of candidateIps) {
    if (cand && cand !== '127.0.0.1' && cand !== 'localhost') push(cand);
  }
  try {
    const rtcIp = await getLocalIp();
    if (rtcIp) push(rtcIp);
  } catch { /* WebRTC blocked — fall through to the hardcoded list */ }
  // 0.6.92 — common-subnet fallbacks. Modern WebViews mDNS-obfuscate WebRTC
  // ICE candidates (getLocalIp → null), and the page host is 'localhost' in
  // every shell — derivation then returned NOTHING and the sweep guessed
  // '192.168.1' only. On a 192.168.0.x / 10.x.x.x office network the desktop
  // box was never probed at all. The fallbacks sweep CONCURRENTLY with the
  // derived subnets (same wall time — ~one sweep), and scanSubnet
  // early-exits on the first MASTER hit, so the common subnets cost nothing
  // when a derived subnet answers first.
  // 0.8.00 FIX: include common Algerian ISP / mobile hotspot / office subnets
  const COMMON_FALLBACK_SUBNETS = ['192.168.0', '192.168.1', '192.168.100', '192.168.8', '192.168.2', '192.168.43', '10.0.0', '172.16.0'];
  for (const subnet of COMMON_FALLBACK_SUBNETS) {
    if (!subnets.includes(subnet)) subnets.push(subnet);
  }
  return subnets;
}

// ─── Main Discovery Function ────────────────────────────────────────────────

/**
 * 0.6.95 — topology-assisted probe. The deterministic shortcut the subnet
 * sweep never had: the desktop box REPORTS its LAN IP to the cloud every 30s
 * (lan-status-reporter → POST /api/lan-topology/report). When a signed-in
 * caller (phone manager, follower desktop, browser) asks the cloud for the
 * agency's LAN nodes, we get the exact host:port to probe — no sweep, no
 * subnet guessing, no mDNS obfuscation impact. Best-effort on every failure
 * (no session, offline, old local API without the route → empty list).
 */
async function probeTopologyServers(opts?: { deviceToken?: string | null }): Promise<DiscoveredServer | null> {
  try {
    // FIELD-AUDIT 2026-11-26 — this probe used apiFetch, whose failover
    // machinery (10s cloud timeouts + LAN failover + markBothUnreachable)
    // ran INSIDE the discovery pass: on a device with no internet the probe
    // itself marked "both unreachable for 30s" (log 03:56:31) and refused
    // every subsequent mutation. A best-effort hint probe must be a bare
    // fetch against the CLOUD base with a short timeout — no flags, no
    // retries, no recursion.
    const { buildCloudUrl } = await import('./api-client');
    const url = buildCloudUrl('/api/lan-topology');
    // 0.6.103 — kiosks/TVs authenticate with their DEVICE token (no staff
    // session): the header flips the cloud route into device-scope so the
    // kiosk gets the desktop's reported LAN IP instead of a 401 → sweep.
    // Signed-in callers (phone manager / follower PC) ride the persisted
    // session token as Bearer — the bare fetch has no cookie jar guarantees
    // in the native shells, and apiFetch must NOT be used here (it would
    // re-enter the failover machinery this probe exists to avoid).
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (opts?.deviceToken) headers['X-Device-Token'] = opts.deviceToken;
    try {
      const storeRaw = localStorage.getItem('blasti-app');
      const sessionToken = storeRaw
        ? (() => { try { return JSON.parse(storeRaw)?.state?.sessionToken as string | undefined; } catch { return undefined; } })()
        : undefined;
      if (!opts?.deviceToken && sessionToken) headers['Authorization'] = `Bearer ${sessionToken}`;
    } catch { /* no session — the probe stays best-effort */ }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2500);
    let data: { nodes?: Array<{ ipAddress?: string | null; lanPort?: number | null; online?: boolean; role?: string | null; name?: string | null }> } | null = null;
    try {
      const res = await fetch(url, { headers, signal: ctl.signal, mode: 'cors', credentials: 'include' });
      if (!res.ok) return null;
      data = await res.json().catch(() => null);
    } finally {
      clearTimeout(timer);
    }
    const nodes: Array<{ ipAddress?: string | null; lanPort?: number | null; online?: boolean; role?: string | null; name?: string | null }> =
      data?.nodes && Array.isArray(data.nodes) ? data.nodes : [];
    const candidates = nodes
      .filter((n) => n.online && typeof n.ipAddress === 'string' && n.ipAddress)
      .map((n) => ({ ip: n.ipAddress as string, port: Number(n.lanPort) || DEFAULT_API_PORT, role: n.role || undefined, name: n.name || undefined }));
    if (candidates.length === 0) return null;
    const probes = await Promise.all(
      candidates.slice(0, 6).map(async ({ ip, port }) => {
        try {
          const alive = await scanIP(ip, port);
          return alive ? { alive, preferred: (alive.role || '').toUpperCase() === 'MASTER' } : null;
        } catch { return null; }
      }),
    );
    const hits = probes.filter((p): p is { alive: DiscoveredServer; preferred: boolean } => p !== null);
    // MASTER first — same ranking idea as the sweep's lanAuthorityRank.
    hits.sort((a, b) => Number(b.preferred) - Number(a.preferred));
    return hits[0]?.alive ?? null;
  } catch { /* no session / offline / unreachable — the sweep still runs */ return null; }
}

/** Loopback check for a discovered server (0.6.99 device-surface logic). */
function isLoopbackServer(s: DiscoveredServer | null): boolean {
  if (!s) return false;
  const ip = String(s.ip || '');
  return ip === '127.0.0.1' || ip === 'localhost' || ip === '::1';
}

/**
 * 0.6.99 — DEVICE-SURFACE discovery (kiosk/TV terminal on a PC running the
 * BLASTI desktop app). A device surface is a TERMINAL of the branch store:
 * when another BLASTI desktop answers on the LAN, prefer THAT store (it holds
 * the agency data + the pairing commands) over this machine's own local API
 * (whose db is empty when nobody signed in). Only when NO remote desktop
 * answers does the sweep fall back to this machine's own server (the
 * same-PC kiosk window — its store IS the branch store).
 *
 * `selfIps` are this machine's own LAN IPs (WebRTC-detected) — candidates on
 * them are ignored so a kiosk PC never pins itself as "remote".
 */
export async function quickDiscover(opts?: { preferRemote?: boolean; selfIps?: string[]; deviceToken?: string | null }): Promise<DiscoveredServer | null> {
  const preferRemote = opts?.preferRemote === true;
  const selfIps = new Set((opts?.selfIps || []).filter(Boolean));
  // M27: single-sweep mutex — FIELD-AUDIT 2026-11-26: instead of the instant
  // null (which callers read as "no desktop exists" → failover poison), a
  // caller now JOINS the sweep that is already running and shares its answer.
  if (isScanning) {
    try { return await scanInFlight; } catch { return null; }
  }
  if (typeof window === 'undefined') return null;
  isScanning = true;
  // FIELD-AUDIT 2026-11-26 — publish the sweep so concurrent callers join it
  // (see the mutex comment above). The published promise resolves with the
  // same value this call returns.
  let settleScan!: (v: DiscoveredServer | null) => void;
  const publish = new Promise<DiscoveredServer | null>((resolve) => { settleScan = resolve; });
  scanInFlight = publish;
  // 0.6.91 — device event stream: LAN discovery is now visible in the Logs
  // Manager "Devices" tab (previously this sweep was COMPLETELY silent — the
  // user could not tell whether the phone ever looked for the desktop box).
  const scanStartedAt = Date.now();
  try { logDevice('scan_started', 'LAN discovery started (cached → localhost → gateways → subnet sweep)'); } catch { /* never block */ }
  try {
    const result = await (async (): Promise<DiscoveredServer | null> => {
    // 0.6.115 — the device's own LAN IP(s) now seed the subnet derivation
    // (previously only the WebRTC/hostname paths did — a kiosk on
    // 192.168.100.x never swept its own subnet and never found the desktop).
    const derived = await deriveCandidateSubnets([...selfIps]);

    // 0.6.75 — stage 1 runs in PARALLEL: cached-server liveness, localhost
    // probe and all derived-subnet gateway probes used to run back-to-back,
    // each paying up to one full timeout before the next stage started.
    // 0.6.99 — in device-surface mode (preferRemote) loopback/self candidates
    // are DEMOTED: a kiosk PC must pair against the branch desktop, not
    // against its own empty local store.
    const cached = getCachedServer();
    const cacheTask = (async (): Promise<DiscoveredServer | null> => {
      if (!cached) return null;
      if (preferRemote && (isLoopbackServer(cached) || selfIps.has(cached.ip))) return null;
      // 0.7.16 (audit F-13): a cached entry is dropped ONLY when the
      // /api/discover identity probe says it is NOT a BLASTI local API.
      // The old port-number heuristic (3000/3003 = "cloud, not LAN") killed
      // legitimate self-hosted desktops that serve on 3000/3003 — the port
      // registry classifies them as valid BLASTI API ports.
      const cachePort = cached.apiPort || cached.port;
      if (cachePort === 3000 || cachePort === 3003) {
        // Verify identity before evicting: a desktop on :3000/:3003 must
        // survive; a cloud base must not answer /api/discover anyway.
        try {
          const ctl = new AbortController();
          const timer = setTimeout(() => ctl.abort(), 1500);
          const probe = await fetch(`http://${cached.ip}:${cachePort}/api/discover`, { signal: ctl.signal });
          clearTimeout(timer);
          const probeData = await probe.json().catch(() => null);
          const marker = probeData && (
            probeData.service === 'blasti-local' ||
            (probeData.data && probeData.data.service === 'blasti-local') ||
            probeData.instanceId || probeData.uid || probeData.name
          );
          if (!marker) {
            clearCache();
            return null;
          }
        } catch {
          // No identity answer → the old rule stands (likely a cloud port).
          clearCache();
          return null;
        }
      }
      // H14: Use apiPort for cache liveness check
      const alive = await scanIP(cached.ip, cachePort);
      if (alive) return alive;
      clearCache();
      return null;
    })();
    const localhostTask = checkLocalhost();
    const gatewayTask = checkGatewayServers(derived);
    // 0.6.95 — the topology probe joins the SAME parallel stage 1: when the
    // desktop reported its LAN IP to the cloud, this finds it in one probe
    // instead of waiting for the full sweep. 0.6.103 — the probe carries the
    // device token when the caller is a kiosk/TV (device-scope cloud read).
    const topologyTask = probeTopologyServers({ deviceToken: opts?.deviceToken || null });

    const [cachedAlive, localhost, gateway, topologyHit] = await Promise.all([
      cacheTask,
      localhostTask,
      gatewayTask,
      topologyTask,
    ]);

    // ── 0.6.99 — device-surface (preferRemote) precedence ──────────────────
    if (preferRemote) {
      const demote = (s: DiscoveredServer | null): DiscoveredServer | null =>
        s && !isLoopbackServer(s) && !selfIps.has(s.ip) ? s : null;
      // Remote candidates only — the cached box, the cloud-topology box, then
      // the gateway probe (a gateway that answers IS another BLASTI desktop).
      const remoteWinner = demote(cachedAlive) || demote(topologyHit) || gateway || null;
      if (remoteWinner) {
        cacheServer(remoteWinner);
        try { logDevice('scan_completed', `Device discovery pinned the branch desktop at ${remoteWinner.ip}:${remoteWinner.apiPort || remoteWinner.port}`, { deviceName: remoteWinner.name || undefined, deviceType: remoteWinner.role || undefined, status: 'ONLINE' }); } catch { /* never block */ }
        return remoteWinner;
      }
      // No remote desktop answered yet — run the full sweep before giving up.
      const remoteCandidates = derived;
      const remoteFound = (
        await Promise.all(remoteCandidates.map((subnet) => scanSubnet(subnet, DEFAULT_API_PORT)))
      )
        .filter((s): s is DiscoveredServer => s !== null)
        .filter((s) => !isLoopbackServer(s) && !selfIps.has(s.ip))
        .sort((a, b) => lanAuthorityRank(a) - lanAuthorityRank(b));
      const sweepWinner = remoteFound[0] ?? null;
      if (sweepWinner) {
        cacheServer(sweepWinner);
        try { logDevice('scan_completed', `Device discovery pinned the branch desktop at ${sweepWinner.ip}:${sweepWinner.apiPort || sweepWinner.port}`, { deviceName: sweepWinner.name || undefined, deviceType: sweepWinner.role || undefined, status: 'ONLINE' }); } catch { /* never block */ }
        return sweepWinner;
      }
      // Nothing remote on this network → the same-PC device surface falls back
      // to its own local server (whose store IS the branch store when the
      // operator signed in on this machine).
      const selfHit = (cachedAlive && (isLoopbackServer(cachedAlive) || selfIps.has(cachedAlive.ip)) ? cachedAlive : null)
        || (localhost && (isLoopbackServer(localhost) || selfIps.has(localhost.ip)) ? localhost : null);
      if (selfHit) {
        cacheServer(selfHit);
        try { logDevice('scan_completed', `No branch desktop found — device surface uses the local store at ${selfHit.ip}:${selfHit.apiPort || selfHit.port}`, { status: 'ONLINE' }); } catch { /* never block */ }
        return selfHit;
      }
      try { logDevice('scan_failed', `Device discovery finished with NO desktop found (${remoteCandidates.length} subnet(s) swept)`, undefined, 'warn'); } catch { /* never block */ }
      return null;
    }

    // Strict precedence preserved from the sequential version:
    // a live cached server > localhost > topology-reported desktop > derived-subnet gateway.
    if (cachedAlive) {
      try { logDevice('scan_completed', `LAN discovery found the cached desktop box at ${cachedAlive.ip}:${cachedAlive.apiPort || cachedAlive.port}`, { deviceName: cachedAlive.name || undefined, deviceType: cachedAlive.role || undefined, status: 'ONLINE' }); } catch { /* never block */ }
      return cachedAlive;
    }
    if (localhost) {
      cacheServer(localhost); // M26: Cache localhost result
      try { logDevice('scan_completed', `LAN discovery found the local desktop at ${localhost.ip}:${localhost.apiPort || localhost.port}`, { deviceName: localhost.name || undefined, deviceType: localhost.role || undefined, status: 'ONLINE' }); } catch { /* never block */ }
      return localhost;
    }
    if (topologyHit) {
      cacheServer(topologyHit); // M26: cache the topology-reported box too
      try { logDevice('scan_completed', `LAN discovery found the topology-reported desktop at ${topologyHit.ip}:${topologyHit.apiPort || topologyHit.port}`, { deviceName: topologyHit.name || undefined, deviceType: topologyHit.role || undefined, status: 'ONLINE' }); } catch { /* never block */ }
      return topologyHit;
    }
    if (gateway) {
      cacheServer(gateway); // M26: Cache gateway result
      try { logDevice('scan_completed', `LAN discovery found the gateway desktop at ${gateway.ip}:${gateway.apiPort || gateway.port}`, { deviceName: gateway.name || undefined, deviceType: gateway.role || undefined, status: 'ONLINE' }); } catch { /* never block */ }
      return gateway;
    }

    // 0.6.75 — all candidate subnets scan CONCURRENTLY; the sequential loop
    // paid a full sweep per subnet before even trying the next one.
    // 0.6.92 — deriveCandidateSubnets ALWAYS includes the common fallbacks
    // (192.168.0 / 192.168.1 / 10.0.0), so no second-pass append is needed.
    const candidates = derived;
    const found = (
      await Promise.all(candidates.map((subnet) => scanSubnet(subnet, DEFAULT_API_PORT)))
    )
      .filter((s): s is DiscoveredServer => s !== null)
      .sort((a, b) => lanAuthorityRank(a) - lanAuthorityRank(b));

    const winner = found[0] ?? null;
    if (winner) cacheServer(winner);
    try {
      logDevice(
        winner ? 'scan_completed' : 'scan_failed',
        winner
          ? `LAN discovery found the desktop box at ${winner.ip}:${winner.apiPort || winner.port} after ${Math.round((Date.now() - scanStartedAt) / 1000)}s`
          : `LAN discovery finished with NO desktop box found after ${Math.round((Date.now() - scanStartedAt) / 1000)}s (${candidates.length} subnet(s) swept)`,
        winner
          ? { deviceName: winner.name || undefined, deviceType: winner.role || undefined, status: 'ONLINE' }
          : { subnets: candidates.length },
        winner ? 'info' : 'warn',
      );
    } catch { /* never block */ }
    return winner;
    })();
    // FIELD-AUDIT 2026-11-26 — publish the answer to concurrent callers that
    // joined this sweep through the mutex.
    settleScan(result);
    return result;
  } catch (err) {
    // 0.6.91 — device event stream: discovery crashed (was invisible before).
    try {
      logDevice('scan_failed', `LAN discovery failed: ${err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200)}`, undefined, 'error');
    } catch { /* never block */ }
    settleScan(null);
    throw err;
  } finally {
    isScanning = false;
    scanInFlight = null;
  }
}
