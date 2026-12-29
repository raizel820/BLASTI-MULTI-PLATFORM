/**
 * Embedded LAN Discovery Scanner (CommonJS port)
 * ----------------------------------------------
 * 1:1 CommonJS port of apps/api/src/lib/discovery/scanner.ts for the Electron
 * main process (apps/desktop/local-api). No TypeScript compilation available
 * there, so all type annotations/interfaces/generics are erased and every
 * import is a require() of a Node core module. Behavior, names, defaults and
 * timeout values are identical to the TypeScript source.
 *
 * Real multi-protocol device discovery that runs inside the API process.
 *
 * Protocols implemented (no external service required):
 *   1. ARP table read      — `/proc/net/arp` on Linux, `arp -a` on macOS/Windows
 *   2. Ping sweep          — parallel `ping` per host (cross-platform flags)
 *   2b. TCP-connect sweep  — raw net.Socket probes for SMB/RDP/WSD/iOS-sync/
 *                           AirPlay/Chromecast/Roku ports (finds Windows PCs,
 *                           iPhones, Chromecasts that ignore everything else)
 *   3. mDNS / DNS-SD       — UDP multicast to 224.0.0.251:5353
 *   4. SSDP / UPnP         — UDP multicast M-SEARCH to 239.255.255.250:1900
 *   5. HTTP/HTTPS probe    — fetch on an expanded port set incl. 631/9100/8001/9197/8060;
 *                           raw TLS handshake + same-socket GET for 443/8443
 *   6. Fingerprinting      — categorise BLASTI / NETWORK / UPNP, type TV/PRINTER/APP/...
 *
 * All multicast/probe work is async, abortable, and concurrency-limited.
 * No raw sockets, no elevated privileges required.
 */

const os = require('node:os')
const fs = require('node:fs')
const dgram = require('node:dgram')
const net = require('node:net')
const tls = require('node:tls')
const dns = require('node:dns/promises')
const { spawn } = require('node:child_process')
const { Buffer } = require('node:buffer')

// ─── Types ──────────────────────────────────────────────────────────────────
// NOTE (CommonJS port): the TypeScript source declares the following
// type-only exports, which are erased at runtime here:
//   DiscoverySource, DeviceCategory, DeviceType, DiscoveredDeviceRaw,
//   ScanPhase, ScanProgress, ScanCallbacks, NetworkInterfaceInfo, ArpEntry,
//   MdnsRecord, SsdpRecord, ReverseDnsRecord, NbnsRecord, DhcpLeaseRecord,
//   HttpProbeResult, UpnpDevice, LocalPrinterRecord, CupsPrinterInfo,
//   CupsDeviceUri, UsbDeviceInfo, FingerprintResult, ProtocolAvailability.
// All runtime shapes are plain JS objects identical to the TS interfaces.

// ─── Constants ──────────────────────────────────────────────────────────────

/** Expanded port set — covers web apps + printers + TVs + media streamers.
 *  0.6.78 redesign: this list is now EVIDENCE-ONLY — the HTTP probe runs
 *  against (ip, port) pairs whose TCP connect already succeeded, plus the
 *  BLASTI API port on every responsive host. The old probe-everything sweep
 *  (254 IPs × 13 ports, fetch with a hard timeout on silent firewalls) was
 *  the single biggest reason a scan could run past 5 minutes.
 *  0.6.122 — the pipeline ports (local API, printer raw, CUPS) come from the
 *  preset registry (lib/lan-ports.js). */
const { BLASTI_LAN_PORTS, BLASTI_API_PORTS: BLASTI_API_REGISTRY_PORTS } = require('./lan-ports')
const SCAN_PORTS = [
  80,    // router admin / printer web UI
  443,   // HTTPS
  BLASTI_LAN_PORTS.CUPS_IPP,           // 631 — IPP (printers)
  BLASTI_LAN_PORTS.PRINTER_JETDIRECT,  // 9100 — raw print / HP JetDirect
  3000,  // BLASTI API / dev servers
  3003,  // BLASTI API
  BLASTI_LAN_PORTS.HTTP_API,           // 3080 — BLASTI local API (desktop / kiosk shell)
  5000,  // UPnP / synology / dev
  8001,  // Samsung TV
  8060,  // Roku
  8080,  // alt HTTP
  8443,  // alt HTTPS
  9197,  // Samsung TV (legacy)
  49152, // UPnP ephemeral
]

/** Ports that identify a BLASTI instance when they answer HTTP.
 *  0.6.122 — derived from the preset registry (lib/lan-ports.js) so the
 *  scanner's identity classification and the print/pairing services agree
 *  by construction (the set carries the scanner's own 3000/3003 companions). */
const BLASTI_API_PORTS = new Set([...BLASTI_API_REGISTRY_PORTS, 3000, 3003])

/** Hard budget for one full scan. When the wall clock passes this point the
 *  orchestrator skips whatever enrichment stages are left and emits
 *  'complete' with everything gathered so far. 0.6.78 redesign target:
 *  a healthy /24 finishes in 10-20s; the deadline only guards pathological
 *  networks (silent-dropping firewalls, satellite links, …). */
const SCAN_DEADLINE_MS = 25000
/** Budget for the concurrent first stage (ping + tcp sweep + mDNS + SSDP +
 *  WS-Discovery + beacon). Everything else keys off the overall deadline. */
const FAST_STAGE_MAX_MS = 12000
/** Cap on (ip, port) HTTP identification probes per scan. */
const HTTP_PROBE_CAP = 384

/** Ports in SCAN_PORTS that speak TLS — they get a raw TLS handshake probe
 *  instead of a plain-HTTP fetch, which can never succeed against them and
 *  used to burn the full HTTP timeout on every (ip, 443/8443) pair. */
const TLS_PORTS = new Set([443, 8443])
// Staged TLS budgets (independent windows, never summed): the TLS handshake
// and the HTTP response each get their own ceiling.
const TLS_HANDSHAKE_TIMEOUT_MS = 900
const HTTPS_RESP_TIMEOUT_MS = 700
/** Cap on the raw bytes collected by httpsProbe before parsing. */
const RAW_RESPONSE_CAP = 16384

// Speed pass (Task 5-a / 0.6.75): tighter windows, higher concurrency — same
// protocol coverage, far less dead time per scan.
const PING_CONCURRENCY = 128
// 0.6.74 speed pass: 400ms catches every LAN host on healthy Wi-Fi; the ping
// sweep is 2 batches of 254 ÷ 128 → ~0.8s total instead of ~1.4s.
const PING_TIMEOUT_MS = 400
// 0.6.75: HTTP probe concurrency 16→48 and timeout 1100→800ms — a /24 × 13
// port sweep drains ~5× faster; LAN servers answer headers in <100ms anyway.
const HTTP_CONCURRENCY = 48
const HTTP_TIMEOUT_MS = 800
// 0.6.108 — 3s missed standby TVs on lossy WiFi: multicast query packets are
// sent at the basic rate and get dropped, and eco-standby TVs wake their
// network stack only after the first hit (which is why Chrome — a 5s window
// with retransmits — discovered the TV while BLASTI did not). 5s + 3 query
// waves (0s / 1s / 2.5s) cover both loss and wake-up latency; both windows
// still run CONCURRENTLY with the ping/TCP/beacon sweeps inside the 25s
// scan deadline.
const MDNS_TIMEOUT_MS = 5000
const SSDP_TIMEOUT_MS = 5000

// TCP-connect sweep ('tcp-sweep' phase) — Windows PCs drop ICMP and run
// nothing on the HTTP scan ports; their hallmark services (SMB 445, RDP 3389,
// WSD 5357) and phone/cast ports (iOS sync 62078, AirPlay 7000, Chromecast
// 8008/8009) are probed here with raw net.Socket connect attempts.
// 0.6.78 redesign: this sweep is now the PRIMARY discovery probe (raw TCP
// connects are ~100× cheaper than fetch attempts against silent firewalls);
// it also feeds the evidence-based HTTP identification stage, so the union of
// SCAN_PORTS and these hallmark ports is swept here.
const TCP_SWEEP_CONCURRENCY = 192
// 0.6.75: 1200→700ms — a TCP connect is one SYN→SYN-ACK round trip on a LAN;
// only unreachable hosts ever hit the ceiling, and they cost the sweep 128
// sockets in parallel anyway.
const TCP_SWEEP_TIMEOUT_MS = 700
/** Hard cap on the whole tcp-sweep window (all subnets × all ports).
 *  0.6.108 — 9s silently truncated the sweep on WiFi networks where silent
 *  hosts burn the full 700ms timeout each: with IP-major ordering the TVs
 *  late in the DHCP range never got their cast ports probed. 15s keeps the
 *  sweep inside the 25s scan deadline (multicast phases run concurrently). */
const TCP_SWEEP_MAX_WINDOW_MS = 15000

/** TCP ports probed by the tcp-sweep phase and how a hit is classified.
 *  0.6.78: this set is the UNION of the old hallmark ports and SCAN_PORTS —
 *  one raw-connect sweep now produces all the evidence the HTTP stage needs
 *  (ports 80/443/631/3003/8001/8443/9197 were previously only reachable via
 *  the blind 254×13 fetch sweep that made scans take >5 minutes). */
const TCP_SWEEP_PORTS = [
  { port: 80, service: 'http' },        // router admin / printer web UI
  { port: 443, service: 'https' },      // HTTPS (TLS probe in stage C)
  { port: 631, service: 'ipp' },        // IPP (printers)
  { port: 445, service: 'smb' },        // Windows PC (file sharing)
  { port: 3003, service: 'blasti-api' },// BLASTI API
  { port: 3389, service: 'rdp' },       // Windows PC / Server (Remote Desktop)
  { port: 5357, service: 'wsd' },       // Windows device (WSD web services)
  { port: 7000, service: 'airplay' },   // Apple TV / AirPlay
  { port: 8001, service: 'samsung-tv' },// Samsung TV
  { port: 8008, service: 'googlecast' },// Chromecast / Android TV
  { port: 8009, service: 'googlecast' },// Chromecast / Android TV
  // 0.6.108 — local Algerian TV brands (IRIS / Stream System / Condor / Enie
  // / Thomson …) ship Android TV or Amlogic stacks with the remote/cast
  // services below; without these ports the sets answered nothing we probed.
  { port: 6466, service: 'androidtvremote' },   // Android TV remote v1 (Amlogic/Android TV)
  { port: 6467, service: 'androidtvremote' },   // Android TV remote v2
  { port: 10001, service: 'androidtv' },        // Android TV media/web service (TCL/Hisense/IRIS)
  { port: 5555, service: 'adb' },               // ADB — exposed on many Android TV sets
  { port: 8002, service: 'samsung-tv' },        // Samsung legacy cast
  { port: 52235, service: 'samsung-tv' },       // Samsung 2016+ (SmartView)
  { port: 55000, service: 'samsung-tv' },       // Samsung legacy
  { port: 1925, service: 'philips-tv' },        // Philips jointSPACE (Vestel-based local sets)
  { port: 62078, service: 'ios-sync' }, // iPhone / iPad (lockdownd sync port)
  { port: BLASTI_LAN_PORTS.PRINTER_JETDIRECT, service: 'jetdirect' }, // raw print / HP JetDirect
  // NOTE (0.6.122 audit): the BLASTI pipeline ports (:3080 API, :3083 print
  // relay, :3084 voice, :631 CUPS) are deliberately NOT probed subnet-wide
  // here — BLASTI nodes announce themselves on the UDP :3081 beacon and the
  // HTTP identification stage probes the API port on responsive hosts; a
  // full-subnet probe of the service ports would only burn sweep budget.
  { port: 8060, service: 'roku' },      // Roku TV (ECP)
  { port: 8080, service: 'http-alt' },  // generic alt HTTP
  { port: 8443, service: 'https-alt' }, // alt HTTPS (TLS probe in stage C)
  { port: 9197, service: 'samsung-tv' },// Samsung TV (legacy)
  { port: 3000, service: 'http-alt' },  // generic HTTP / dev servers
  { port: 5000, service: 'http-alt' },  // generic HTTP / UPnP
  { port: 49152, service: 'http-alt' }, // generic UPnP ephemeral
  { port: 3080, service: 'blasti-api' },// BLASTI desktop / kiosk local API
]

// WS-Discovery ('ws-discovery') — the protocol Windows PCs, network printers
// and NAS boxes actually ANSWER. One multicast UDP Probe on 239.255.255.250:3702
// returns typed XML (Device/Printer/…) from hosts that ignore ping, mDNS and
// SSDP. No privileges required.
const WSD_ADDR = '239.255.255.250'
const WSD_PORT = 3702
const WSD_TIMEOUT_MS = 2000
const WSD_PROBE_XML =
  '<?xml version="1.0" encoding="utf-8"?>' +
  '<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope" ' +
  'xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing" ' +
  'xmlns:wsd="http://schemas.xmlsoap.org/ws/2005/04/discovery">' +
  '<soap:Header>' +
  '<wsa:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</wsa:Action>' +
  '<wsa:MessageID>urn:uuid:blasti-probe-1</wsa:MessageID>' +
  '<wsa:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</wsa:To>' +
  '</soap:Header>' +
  '<soap:Body>' +
  '<wsd:Probe><wsd:Types/></wsd:Probe>' +
  '</soap:Body>' +
  '</soap:Envelope>'

// ─── BLASTI mDNS advertiser (0.6.78) ────────────────────────────────────────
// The desktop / kiosk shell answers mDNS PTR queries for
//   _blasti-kiosk._tcp.local  (app running in kiosk mode)
//   _blasti-desktop._tcp.local (app running as desktop / counter PC)
// with SRV + TXT records carrying {deviceType, deviceName, deviceId,
// appVersion, mode, apiPort, status}. The Device Manager picks these up as
// high-confidence BLASTI devices — no port probing required.
const MDNS_BLASTI_SERVICES = [
  { type: '_blasti-kiosk._tcp.local', mode: 'kiosk' },
  { type: '_blasti-desktop._tcp.local', mode: 'desktop' },
]

const MDNS_ADDR = '224.0.0.251'
const MDNS_PORT = 5353
const SSDP_ADDR = '239.255.255.250'
const SSDP_PORT = 1900

// Task 2-b — UDP discovery beacon. Desktop/kiosk shells broadcast a small
// JSON payload ({service:'blasti-local', name, lanIp, httpPort}) on this
// port every few seconds; the scanner listens for it and turns those
// announcements into high-confidence BLASTI devices without any probing.
const BEACON_UDP_PORT = 3081
// 0.6.92 — 2s missed the phone beacon too often (phone broadcasts every
// 1.5s; a 2s window catches ONE packet and any loss/desync silently drops
// the phone from the scan). 6s catches ~4 packets, still far inside the
// 25s scan deadline (the listener runs CONCURRENTLY with ping/TCP/mDNS).
const BEACON_LISTEN_MS = 6000

/** mDNS service types we actively query for.
 *
 * Includes TV-specific service types that smart TVs and streaming sticks
 * broadcast. Many Android TVs and Samsung/LG TVs respond to these even when
 * they ignore a generic `_services._dns-sd._udp.local` enumeration query. */
const MDNS_SERVICE_TYPES = [
  '_services._dns-sd._udp.local',     // enumerate all advertised services
  // ── BLASTI self-advertisement (answered by the embedded mDNS responder) ──
  '_blasti-kiosk._tcp.local',          // BLASTI app in kiosk mode
  '_blasti-desktop._tcp.local',        // BLASTI desktop / counter PC
  '_ipp._tcp.local',                   // printers (IPP)
  '_ipps._tcp.local',                  // printers (IPPS)
  '_printer._tcp.local',               // printers (LPD)
  '_pdl-datastream._tcp.local',        // printers (raw port 9100)
  '_http._tcp.local',                  // web services
  '_airplay._tcp.local',               // Apple TV / AirPlay (iOS devices when awake)
  '_googlecast._tcp.local',            // Chromecast / Android TV / Google TV
  '_android._tcp.local',               // Android (rarely advertised by OS — app-driven)
  '_androidtvremote._tcp.local',       // Android TV remote service
  '_androidtvremote2._tcp.local',      // Android TV 11+ remote service (IRIS/Stream/Condor sets)
  '_apple-mobdev2._tcp.local',         // iPhone/iPad (companion link)
  '_companion-link._tcp.local',        // Apple companion link (iOS handoff)
  '_smb._tcp.local',                   // file shares (Windows / macOS / Linux)
  '_nfs._tcp.local',                   // NFS shares (NAS)
  '_mqtt._tcp.local',                  // IoT
  '_raop._tcp.local',                  // AirPlay audio (Apple TV, AirPlay speakers)
  '_sleep-proxy._udp.local',           // Apple sleep proxy
  '_homekit._tcp.local',               // HomeKit (IoT)
  '_hap._tcp.local',                   // HomeKit Accessory Protocol
  '_sftp-ssh._tcp.local',              // SSH file transfer
  '_ssh._tcp.local',                   // SSH
  '_vnc._tcp.local',                   // VNC remote screen
  '_rdp._tcp.local',                   // RDP
  '_workstation._tcp.local',           // workstation
  // ── TV / casting specific (added to catch smart TVs in standby) ──
  '_dial._tcp.local',                  // DIAL (Chromecast, Samsung/LG TVs)
  '_googlezone._tcp.local',            // Google Cast group
  '_spotify-connect._tcp.local',       // Spotify Connect (speakers, TVs)
  '_dacp._tcp.local',                  // Apple remote (iTunes Remote)
  '_touch-able._tcp.local',            // Apple Remote (older iOS)
  '_mediarenderer._tcp.local',         // UPnP MediaRenderer (DLNA TVs)
  '_mediasource._tcp.local',           // UPnP MediaServer (DLNA, NAS)
  '_leap._tcp.local',                  // Samsung multi-screen
  '_samsung._tcp.local',               // Samsung TV
  '_lg_dial._tcp.local',               // LG TV DIAL
  '_xiaomi._tcp.local',                // Xiaomi IoT / Mi devices
  '_miio._tcp.local',                  // Xiaomi Miio protocol
  '_esphome._tcp.local',               // ESPHome IoT
  '_hass._tcp.local',                  // Home Assistant
  '_nut._tcp.local',                   // Network UPS (smart plugs, IoT)
  '_p1streamer._tcp.local',            // Philips TV streamer
]

// ─── Network helpers ────────────────────────────────────────────────────────

// Interface-name patterns for VIRTUAL adapters that must never be scanned:
// Docker/WSL/vEthernet/VPN taps produce unreachable or irrelevant subnets.
const VIRTUAL_IFACE_RE = /docker|veth|br-|vmnet|vEthernet|WSL|VirtualBox|Host-Only|Loopback|TAP|TUN|utun|llw|awdl/i

/** Parse an IPv4 netmask ('255.255.255.0') into a prefix length (24). */
function netmaskToPrefixLen(netmask) {
  const parts = String(netmask || '').split('.').map((n) => parseInt(n, 10))
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null
  let prefix = 0
  let sawZero = false
  for (const octet of parts) {
    for (let bit = 7; bit >= 0; bit--) {
      if (octet & (1 << bit)) {
        if (sawZero) return null // non-contiguous netmask
        prefix++
      } else {
        sawZero = true
      }
    }
  }
  return prefix
}

/** Per-octet mask for a prefix length (octet index 0..3). */
function octetMask(prefixLen, index) {
  const bits = Math.max(0, Math.min(8, prefixLen - index * 8))
  return bits === 0 ? 0 : (0xff << (8 - bits)) & 0xff
}

/**
 * Enumerate the /24 subnets worth scanning.
 * FIX (Task 2-b): the old version blindly took the first three octets of
 * every non-internal IPv4 — it ignored the netmask (mis-aligning the network
 * base on non-/24 masks), included virtual adapters (Docker/WSL/vEthernet/
 * VPN taps) and could return duplicates. The network base is now derived
 * from ip & netmask; obvious virtual adapters are filtered out UNLESS nothing
 * remains (then the unfiltered list is used). The scan stays /24-bounded by
 * contract (callers assume 254 addresses per subnet).
 */
function getLocalSubnets() {
  const interfaces = os.networkInterfaces()
  const physical = []
  const all = []
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue
    for (const addr of addrs) {
      if (!addr || addr.family !== 'IPv4' || addr.internal) continue
      const parts = addr.address.split('.').map((n) => parseInt(n, 10))
      if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) continue
      const prefixLen = netmaskToPrefixLen(addr.netmask)
      let base
      if (prefixLen !== null && prefixLen > 0 && prefixLen <= 32) {
        base = [0, 1, 2].map((i) => parts[i] & octetMask(prefixLen, i))
      } else {
        base = parts.slice(0, 3) // unusable netmask — legacy behavior
      }
      const subnet = base.join('.')
      all.push(subnet)
      if (!VIRTUAL_IFACE_RE.test(name)) physical.push(subnet)
    }
  }
  const dedupe = (list) => Array.from(new Set(list))
  const physicalSubnets = dedupe(physical)
  if (physicalSubnets.length > 0) return physicalSubnets
  const allSubnets = dedupe(all)
  return allSubnets.length > 0 ? allSubnets : ['192.168.1']
}

function getNetworkInterfacesDetailed() {
  const interfaces = os.networkInterfaces()
  const result = []
  for (const [name, addrs] of Object.entries(interfaces)) {
    if (!addrs) continue
    for (const addr of addrs) {
      if (addr.family === 'IPv4') {
        result.push({
          name,
          ip: addr.address,
          netmask: addr.netmask,
          mac: addr.mac,
          family: addr.family,
          internal: addr.internal,
        })
      }
    }
  }
  return result
}

// ─── MAC OUI vendor lookup ─────────────────────────────────────────────────

/**
 * Map of MAC-address prefixes (first 3 octets, lowercase, no separators) to
 * the vendor / device class. Used as a heuristic when no UPnP/mDNS metadata is
 * available to classify bare ARP/ping entries.
 *
 * Sources: IEEE OUI registry (https://standards-oui.ieee.org/) — trimmed to
 * the most common consumer-device vendors seen on home networks.
 */
const MAC_OUI_VENDORS = {
  // Apple — iPhones, iPads, Macs, Apple TV
  'f8:38:80': { vendor: 'Apple', type: 'PHONE' },
  '3c:15:c2': { vendor: 'Apple', type: 'PHONE' },
  'a4:5e:60': { vendor: 'Apple', type: 'PHONE' },
  'ac:3f:a4': { vendor: 'Apple', type: 'PHONE' },
  '78:7b:8a': { vendor: 'Apple', type: 'PHONE' },
  '70:14:a6': { vendor: 'Apple', type: 'PHONE' },
  'dc:a4:ca': { vendor: 'Apple', type: 'PHONE' },
  'dc:2b:2a': { vendor: 'Apple', type: 'PHONE' },
  'b0:be:83': { vendor: 'Apple', type: 'TV' },     // Apple TV
  '40:cb:a8': { vendor: 'Apple', type: 'TV' },     // Apple TV
  // Samsung — Galaxy phones, tablets, TVs
  '8c:77:5a': { vendor: 'Samsung', type: 'PHONE' },
  'b0:5a:da': { vendor: 'Samsung', type: 'PHONE' },
  '50:4f:4e': { vendor: 'Samsung', type: 'PHONE' },
  'd4:87:d8': { vendor: 'Samsung', type: 'TV' },   // Samsung TV
  '9c:ad:97': { vendor: 'Samsung', type: 'TV' },
  'f8:3f:51': { vendor: 'Samsung', type: 'TV' },
  // Huawei / Honor — phones
  'a4:c3:f0': { vendor: 'Huawei', type: 'PHONE' },
  '8c:79:67': { vendor: 'Huawei', type: 'PHONE' },
  'cc:79:cf': { vendor: 'Huawei', type: 'PHONE' },
  // Xiaomi / Poco / Redmi — phones, IoT (Poco is a Xiaomi sub-brand)
  '64:cc:2e': { vendor: 'Xiaomi', type: 'PHONE' },
  '7c:dd:a1': { vendor: 'Xiaomi', type: 'PHONE' },
  'a0:86:fb': { vendor: 'Xiaomi', type: 'PHONE' },
  '94:65:2d': { vendor: 'Xiaomi', type: 'PHONE' },
  '0c:1d:af': { vendor: 'Xiaomi', type: 'PHONE' },
  '0c:4b:54': { vendor: 'Xiaomi', type: 'PHONE' },
  '18:59:36': { vendor: 'Xiaomi', type: 'PHONE' },
  '34:ce:00': { vendor: 'Xiaomi', type: 'PHONE' },
  '38:a4:ed': { vendor: 'Xiaomi', type: 'PHONE' },
  '3c:bd:d8': { vendor: 'Xiaomi', type: 'PHONE' },
  '4c:49:e3': { vendor: 'Xiaomi', type: 'PHONE' },
  '50:83:8a': { vendor: 'Xiaomi', type: 'PHONE' },
  '58:44:98': { vendor: 'Xiaomi', type: 'PHONE' },
  '5c:e0:c5': { vendor: 'Xiaomi', type: 'PHONE' },
  '60:3a:7c': { vendor: 'Xiaomi', type: 'PHONE' },
  '64:16:66': { vendor: 'Xiaomi', type: 'PHONE' },
  '68:db:ca': { vendor: 'Xiaomi', type: 'PHONE' },
  '70:8a:0e': { vendor: 'Xiaomi', type: 'PHONE' },
  '74:da:38': { vendor: 'Xiaomi', type: 'PHONE' },
  '78:11:dc': { vendor: 'Xiaomi', type: 'PHONE' },
  '80:ad:16': { vendor: 'Xiaomi', type: 'PHONE' },
  '8c:53:c3': { vendor: 'Xiaomi', type: 'PHONE' },
  '9c:f6:dd': { vendor: 'Xiaomi', type: 'PHONE' },
  'a0:b4:a5': { vendor: 'Xiaomi', type: 'PHONE' },
  'ac:c1:ee': { vendor: 'Xiaomi', type: 'PHONE' },
  'b0:e2:35': { vendor: 'Xiaomi', type: 'PHONE' },
  'b8:37:65': { vendor: 'Xiaomi', type: 'PHONE' },
  'c4:0b:cb': { vendor: 'Xiaomi', type: 'PHONE' },
  'cc:32:e5': { vendor: 'Xiaomi', type: 'PHONE' },
  'd4:97:0b': { vendor: 'Xiaomi', type: 'PHONE' },
  'f8:a4:5f': { vendor: 'Xiaomi', type: 'PHONE' },
  'fc:64:ba': { vendor: 'Xiaomi', type: 'PHONE' },
  // OPPO / Realme / OnePlus
  '6a:8f:35': { vendor: 'OPPO', type: 'PHONE' },
  '3c:36:e4': { vendor: 'OPPO', type: 'PHONE' },
  '80:32:53': { vendor: 'OPPO', type: 'PHONE' },
  // Oracle VirtualBox — local VMs (was wrongly mapped to OPPO PHONE)
  '08:00:27': { vendor: 'VirtualBox VM', type: 'UNKNOWN' },
  'a0:4f:78': { vendor: 'OPPO', type: 'PHONE' },
  'c0:f8:54': { vendor: 'OPPO', type: 'PHONE' },
  // Google — Pixel, Chromecast, Nest
  'f4:f5:e8': { vendor: 'Google', type: 'PHONE' },
  '3c:28:6d': { vendor: 'Google', type: 'TV' },     // Chromecast
  '6c:ad:f8': { vendor: 'Google', type: 'TV' },     // Chromecast
  '18:b7:9e': { vendor: 'Google', type: 'IOT' },    // Nest
  // LG — TVs
  'a8:13:74': { vendor: 'LG', type: 'TV' },
  'cc:2d:8c': { vendor: 'LG', type: 'TV' },
  '78:5d:c8': { vendor: 'LG', type: 'TV' },
  // Sony — TVs, PlayStations
  '1c:9e:6e': { vendor: 'Sony', type: 'TV' },
  'a0:b3:cc': { vendor: 'Sony', type: 'TV' },
  // Epson — printers
  '00:1b:a9': { vendor: 'Epson', type: 'PRINTER' },
  'ac:18:26': { vendor: 'Epson', type: 'PRINTER' },
  // HP — printers
  'a0:48:1c': { vendor: 'HP', type: 'PRINTER' },
  'e4:75:a8': { vendor: 'HP', type: 'PRINTER' },
  '94:57:a5': { vendor: 'HP', type: 'PRINTER' },
  '54:bf:64': { vendor: 'HP', type: 'PRINTER' },
  // Canon — printers, cameras
  '00:1e:8f': { vendor: 'Canon', type: 'PRINTER' },
  '68:a0:3e': { vendor: 'Canon', type: 'PRINTER' },
  '00:00:48': { vendor: 'Canon', type: 'PRINTER' },
  '00:80:92': { vendor: 'Canon', type: 'PRINTER' },
  '00:a0:b8': { vendor: 'Canon', type: 'PRINTER' },
  '18:0e:1a': { vendor: 'Canon', type: 'PRINTER' },
  '28:0e:1a': { vendor: 'Canon', type: 'PRINTER' },
  '3c:3a:73': { vendor: 'Canon', type: 'PRINTER' },
  '54:04:9f': { vendor: 'Canon', type: 'PRINTER' },
  '5c:61:99': { vendor: 'Canon', type: 'PRINTER' },
  '9c:28:40': { vendor: 'Canon', type: 'PRINTER' },
  'ac:3c:0b': { vendor: 'Canon', type: 'PRINTER' },
  // Brother — printers
  '00:80:77': { vendor: 'Brother', type: 'PRINTER' },
  'c4:30:18': { vendor: 'Brother', type: 'PRINTER' },
  // Roku
  '2c:aa:8e': { vendor: 'Roku', type: 'TV' },
  'dc:3a:5e': { vendor: 'Roku', type: 'TV' },
  // TP-Link — routers, smart plugs
  '50:c7:bf': { vendor: 'TP-Link', type: 'ROUTER' },
  '5c:f9:dd': { vendor: 'TP-Link', type: 'ROUTER' },
  'ac:84:c6': { vendor: 'TP-Link', type: 'ROUTER' },
  // Netgear — routers
  '9c:3d:cf': { vendor: 'Netgear', type: 'ROUTER' },
  '44:94:fc': { vendor: 'Netgear', type: 'ROUTER' },
  // D-Link — routers
  '14:d6:4d': { vendor: 'D-Link', type: 'ROUTER' },
  'fc:75:16': { vendor: 'D-Link', type: 'ROUTER' },
  // Cisco / Linksys — routers
  '00:1a:6b': { vendor: 'Linksys', type: 'ROUTER' },
  'c0:3f:0e': { vendor: 'Linksys', type: 'ROUTER' },
  // Mikrotik — routers
  '00:0c:42': { vendor: 'Mikrotik', type: 'ROUTER' },
  'd4:ca:6d': { vendor: 'Mikrotik', type: 'ROUTER' },
  // Raspberry Pi — kiosks, IoT
  'b8:27:eb': { vendor: 'Raspberry Pi', type: 'KIOSK' },
  'dc:a6:32': { vendor: 'Raspberry Pi', type: 'KIOSK' },
  'e4:5f:01': { vendor: 'Raspberry Pi', type: 'KIOSK' },
  // Dell — desktops / kiosks
  '00:14:22': { vendor: 'Dell', type: 'KIOSK' },
  'f8:db:88': { vendor: 'Dell', type: 'KIOSK' },
  // Lenovo — laptops / kiosks
  '00:21:cc': { vendor: 'Lenovo', type: 'KIOSK' },
  '60:67:20': { vendor: 'Lenovo', type: 'KIOSK' },
  // Espressif / Tuya — ESP8266/ESP32 IoT
  '24:0a:c4': { vendor: 'Espressif', type: 'IOT' },
  '24:62:ab': { vendor: 'Espressif', type: 'IOT' },
  '5c:cf:7f': { vendor: 'Espressif', type: 'IOT' },
  // Tuya IoT
  'd8:f1:5b': { vendor: 'Tuya', type: 'IOT' },
  '10:d5:61': { vendor: 'Tuya', type: 'IOT' },
  // Shelly IoT
  'e8:db:84': { vendor: 'Shelly', type: 'IOT' },
  'c4:5b:be': { vendor: 'Shelly', type: 'IOT' },
  // ── TV vendors (expanded) ──────────────────────────────────────────────
  // Hisense — TVs
  '00:e0:a0': { vendor: 'Hisense', type: 'TV' },
  '08:bd:43': { vendor: 'Hisense', type: 'TV' },
  '20:0d:b0': { vendor: 'Hisense', type: 'TV' },
  'b0:cd:7e': { vendor: 'Hisense', type: 'TV' },
  // TCL — TVs (also Roku-built TCL TVs)
  '50:ac:9f': { vendor: 'TCL', type: 'TV' },
  '6c:49:7f': { vendor: 'TCL', type: 'TV' },
  '94:69:8a': { vendor: 'TCL', type: 'TV' },
  'b8:27:0b': { vendor: 'TCL', type: 'TV' },
  // Sharp — TVs
  '80:ea:96': { vendor: 'Sharp', type: 'TV' },
  'f0:27:2d': { vendor: 'Sharp', type: 'TV' },
  // Vizio — TVs
  '00:22:38': { vendor: 'Vizio', type: 'TV' },
  'd8:e4:80': { vendor: 'Vizio', type: 'TV' },
  '00:0d:4f': { vendor: 'Vizio', type: 'TV' },
  // Panasonic — TVs, Blu-ray players
  '00:0b:9b': { vendor: 'Panasonic', type: 'TV' },
  '40:b0:cd': { vendor: 'Panasonic', type: 'TV' },
  'a0:37:7c': { vendor: 'Panasonic', type: 'TV' },
  // Philips — TVs
  '00:1d:ba': { vendor: 'Philips', type: 'TV' },
  '18:8e:e5': { vendor: 'Philips', type: 'TV' },
  'a4:cf:99': { vendor: 'Philips', type: 'TV' },
  // Toshiba — TVs
  '00:14:a8': { vendor: 'Toshiba', type: 'TV' },
  'b0:c5:54': { vendor: 'Toshiba', type: 'TV' },
  // Xiaomi / Redmi TVs and Mi Box
  // (Most Xiaomi OUIs are already mapped to PHONE above — Xiaomi phones are
  // far more common than Xiaomi TVs on a home network. These are the few
  // Xiaomi OUIs that are TV-specific and not already in the phone section.)
  '04:cf:8c': { vendor: 'Xiaomi', type: 'TV' },
  // MediaTek — chipsets inside many Android TVs, Chromecast, smart TVs
  '00:09:f3': { vendor: 'MediaTek', type: 'TV' },
  'd8:5f:d0': { vendor: 'MediaTek', type: 'TV' },
  // Broadcom — chipsets inside Apple TV, many smart TVs, Chromecast
  '00:1d:a1': { vendor: 'Broadcom', type: 'TV' },
  '40:b8:9a': { vendor: 'Broadcom', type: 'TV' },
  'b0:70:2d': { vendor: 'Broadcom', type: 'TV' },
  // Amlogic — chipsets inside Android TV boxes
  '00:1e:06': { vendor: 'Amlogic', type: 'TV' },
  '22:03:21': { vendor: 'Amlogic', type: 'TV' },
  // ── Additional phone vendors (expanded) ───────────────────────────────
  // Vivo — phones
  '04:95:e6': { vendor: 'Vivo', type: 'PHONE' },
  '08:d2:3c': { vendor: 'Vivo', type: 'PHONE' },
  '18:91:e8': { vendor: 'Vivo', type: 'PHONE' },
  '8c:41:99': { vendor: 'Vivo', type: 'PHONE' },
  // OnePlus — phones (BBK Electronics, shared with Oppo/Vivo)
  'c0:ee:fb': { vendor: 'OnePlus', type: 'PHONE' },
  'a0:8d:cd': { vendor: 'OnePlus', type: 'PHONE' },
  // Realme — phones
  '24:73:f5': { vendor: 'Realme', type: 'PHONE' },
  '5c:2e:59': { vendor: 'Realme', type: 'PHONE' },
  '88:c1:58': { vendor: 'Realme', type: 'PHONE' },
  // Honor — phones (formerly Huawei sub-brand)
  '14:5f:94': { vendor: 'Honor', type: 'PHONE' },
  'a8:81:95': { vendor: 'Honor', type: 'PHONE' },
  // Motorola — phones
  '00:23:76': { vendor: 'Motorola', type: 'PHONE' },
  'a0:f4:50': { vendor: 'Motorola', type: 'PHONE' },
  'ec:9b:f4': { vendor: 'Motorola', type: 'PHONE' },
  // Nokia / HMD Global — phones
  '00:1f:de': { vendor: 'Nokia', type: 'PHONE' },
  '48:5a:b6': { vendor: 'Nokia', type: 'PHONE' },
  'a4:f1:32': { vendor: 'Nokia', type: 'PHONE' },
  // ZTE — phones, routers
  '00:19:c6': { vendor: 'ZTE', type: 'PHONE' },
  'c8:64:c7': { vendor: 'ZTE', type: 'PHONE' },
  'd8:97:ba': { vendor: 'ZTE', type: 'PHONE' },
  // Lenovo — tablets (Lenovo laptop OUI 00:21:cc already mapped to KIOSK)
  '5c:c6:30': { vendor: 'Lenovo', type: 'PHONE' },
  // Asus — phones, routers
  '00:0c:6e': { vendor: 'Asus', type: 'PHONE' },
  '08:60:6e': { vendor: 'Asus', type: 'PHONE' },
  'ac:9e:17': { vendor: 'Asus', type: 'PHONE' },
  // BlackBerry / TCL-made phones
  '00:1c:bb': { vendor: 'BlackBerry', type: 'PHONE' },
  // Wistron / Hon Hai (Foxconn) — iPhone/iPad assembler MACs
  '00:25:90': { vendor: 'Apple', type: 'PHONE' },
  '00:26:08': { vendor: 'Apple', type: 'PHONE' },
  // Intel — used in many laptops/Chromebooks (WiFi cards)
  '00:13:e8': { vendor: 'Intel', type: 'KIOSK' },
  'ac:72:89': { vendor: 'Intel', type: 'KIOSK' },
  'dc:71:96': { vendor: 'Intel', type: 'KIOSK' },
}

/** Look up a MAC address's OUI vendor. Returns the vendor + optional type hint. */
function lookupMacVendor(mac) {
  if (!mac) return {}
  const normalized = mac.toLowerCase().replace(/[^0-9a-f]/g, '')
  if (normalized.length < 6) return {}
  const oui = `${normalized.slice(0,2)}:${normalized.slice(2,4)}:${normalized.slice(4,6)}`
  return MAC_OUI_VENDORS[oui] || {}
}

/**
 * Detect a randomized / locally-administered MAC address.
 *
 * Since Android 10 and iOS 14, phones randomize their WiFi MAC per network
 * by default — the second character of the first octet has the "locally
 * administered" bit (0x02) set. Examples:
 *   x2:xx:xx:xx:xx:xx   (e.g.  22:a9:... — iPhone)
 *   x6:xx:xx:xx:xx:xx   (e.g.  6a:fb:... — Android)
 *   xA:xx:xx:xx:xx:xx   (e.g.  a4:... — wait, this overlaps real vendors!)
 *   xE:xx:xx:xx:xx:xx   (e.g.  e0:... — wait, this overlaps real vendors!)
 *
 * We ONLY treat it as randomized if the full OUI is NOT in our known-vendor
 * table — that way we never misclassify a real Apple 'a4:5e:60' as random.
 *
 * On a typical home WiFi network, randomized MACs almost always belong to
 * phones (Android/iOS) or tablets — so the fingerprint uses this signal to
 * classify the device as a PHONE when nothing else identified it.
 */
function isRandomizedMac(mac) {
  if (!mac) return false
  const normalized = mac.toLowerCase().replace(/[^0-9a-f]/g, '')
  if (normalized.length < 6) return false
  // Locally-administered bit = 0x02 in the first octet's low nibble.
  // The first character of the normalized MAC must be 0,2,4,6,8,a,c,e
  // AND the second character must be 2,6,a,e for the bit to be set.
  const firstByte = parseInt(normalized.slice(0, 2), 16)
  if ((firstByte & 0x02) !== 0x02) return false
  // Critical: confirm the OUI is NOT a known vendor. Real vendors' OUIs
  // occasionally have the locally-administered bit set by accident in our
  // table — trust the table over the bit.
  if (Object.keys(lookupMacVendor(mac)).length > 0) return false
  return true
}

// ─── USB Vendor ID lookup (for USB devices without metadata) ───────────────

const USB_VENDOR_IDS = {
  '03f0': 'HP',
  '04b8': 'Epson',
  '04a9': 'Canon',
  '04f9': 'Brother',
  '0519': 'Star Micronics',
  '0dd4': 'Custom',
  '154f': 'SNBC',
  '0c45': 'ZKTeco',
  '1a86': 'WCH (CH340 serial)',
  '04e8': 'Samsung',
  '05ac': 'Apple',
  '19d2': 'ZTE',
  '05c6': 'Qualcomm',
  '22b8': 'Motorola',
}

/** Classify USB device class for printer detection. */
const USB_PRINTER_DEVICE_CLASSES = new Set([0x07])
const USB_VENDOR_SUBCLASS_PRINTER = new Set([0x01, 0x02, 0x03, 0x04])

// ─── 1. ARP table ───────────────────────────────────────────────────────────

/**
 * Read the kernel ARP table.
 * Linux: `/proc/net/arp` (zero privileges, world-readable).
 * macOS / Windows: shell out to `arp -a`.
 */
async function readArpTable() {
  if (process.platform === 'linux') {
    return readArpProcFs().catch(() => readArpCommand())
  }
  return readArpCommand()
}

async function readArpProcFs() {
  let content
  try {
    content = fs.readFileSync('/proc/net/arp', 'utf8')
  } catch {
    return []
  }
  const lines = content.split('\n').slice(1) // skip header
  const entries = []
  for (const line of lines) {
    const parts = line.trim().split(/\s+/)
    if (parts.length < 6) continue
    const [ip, hw, flags, mac, mask, iface] = parts
    if (!ip || mac === '00:00:00:00:00:00' || mac === '<incomplete>') continue
    entries.push({ ip, mac, iface })
  }
  return entries
}

async function readArpCommand() {
  return new Promise((resolve) => {
    const cmd = process.platform === 'win32' ? 'arp' : 'arp'
    const args = process.platform === 'win32' ? ['-a'] : ['-a']
    const child = spawn(cmd, args, { timeout: 3000 })
    let out = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.on('error', () => resolve([]))
    child.on('close', () => resolve(parseArpOutput(out)))
  })
}

/** Normalise a MAC address to lowercase colon-separated form.
 *  Accepts `aa:bb:cc:dd:ee:ff` (Linux/macOS) and `aa-bb-cc-dd-ee-ff` (Windows).
 *  Returns null for anything that is not a real MAC: "incomplete" entries,
 *  all-zero placeholders, and the all-f broadcast address. Windows `arp -a`
 *  lists the broadcast entry (`192.168.1.255  ff-ff-ff-ff-ff-ff  static`)
 *  which must never become a "device". */
function normalizeArpMac(raw) {
  const hex = raw.toLowerCase().replace(/-/g, ':')
  if (!/^[0-9a-f]{2}(?::[0-9a-f]{2}){5}$/.test(hex)) return null
  if (hex === '00:00:00:00:00:00') return null
  if (hex === 'ff:ff:ff:ff:ff:ff') return null
  return hex
}

/**
 * Parse `arp -a` output from Linux, macOS AND Windows.
 *
 * Formats handled:
 *   Linux:   `? (192.168.1.5) at aa:bb:cc:dd:ee:ff [ether] on eth0`
 *   macOS:   `hostname (192.168.1.5) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]`
 *   Windows: `  192.168.1.5          aa-bb-cc-dd-ee-ff     dynamic`
 *            (dash-MAC, no parentheses/"at"; multicast entries with the
 *             01-xx leading vendor bit parse like any other MAC)
 *
 * Windows `arp -a` also emits interface headers (`Interface: 192.168.1.5 --- 0x2`)
 * and "incomplete" entries — non-MAC-shaped lines are skipped naturally, and
 * `incomplete`/`invalid` rows show `ff-ff-ff-ff-ff-ff` (or no MAC at all),
 * which normalizeArpMac() rejects.
 */
function parseArpOutput(out) {
  const entries = []
  for (const line of out.split('\n')) {
    // Linux/macOS: "(ip) at mac" — also accepts a dash-MAC if a platform
    // ever prints one inside the parentheses form.
    const m = line.match(/\((\d{1,3}(?:\.\d{1,3}){3})\)\s+at\s+([0-9a-fA-F:-]{11,17})/)
    if (m) {
      const mac = normalizeArpMac(m[2])
      if (mac) {
        const ifaceMatch = line.match(/\bon\s+(\S+)/)
        entries.push({ ip: m[1], mac, iface: ifaceMatch?.[1] || '' })
      }
      continue
    }
    // Windows: IP in the first column, dash-separated MAC in the second,
    // state keyword ("dynamic"/"static"/"invalid") in the third. Interface
    // headers ("Interface: x.x.x.x --- 0x...") never match because "---" is
    // not a MAC.
    const w = line.trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-fA-F]{2}(?:-[0-9a-fA-F]{2}){5})/)
    if (w) {
      const mac = normalizeArpMac(w[2])
      if (mac) entries.push({ ip: w[1], mac, iface: '' })
    }
  }
  return entries
}

// ─── 2. Ping sweep ──────────────────────────────────────────────────────────

/**
 * Probe every IP in `subnet.1..254` with a single ICMP echo.
 * Uses the system `ping` binary (no raw sockets, no privileges needed on most setups).
 * Returns the list of IPs that responded.
 */
async function pingSweep(
  subnet,
  opts = {},
) {
  const concurrency = opts.concurrency ?? PING_CONCURRENCY
  const timeoutMs = opts.timeoutMs ?? PING_TIMEOUT_MS
  const isAborted = opts.isAborted ?? (() => false)
  const onProgress = opts.onProgress ?? (() => {})

  const ips = []
  for (let i = 1; i <= 254; i++) ips.push(`${subnet}.${i}`)

  const alive = []
  const ttlByIp = new Map() // 0.6.86 — IP → TTL of the reply (OS fingerprint)
  const queue = [...ips]

  async function worker() {
    while (queue.length > 0) {
      if (isAborted()) return
      const ip = queue.shift()
      if (!ip) break
      const res = await pingHost(ip, timeoutMs)
      if (res.ok) {
        alive.push(ip)
        if (res.ttl != null) ttlByIp.set(ip, res.ttl)
      }
      onProgress()
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker())
  await Promise.all(workers)
  // 0.6.86 — array form kept for backwards compatibility; the TTL map rides
  // along as a second key on the array (non-enumerable for JSON/print safety).
  alive.ttlByIp = ttlByIp
  return alive
}

/**
 * Ping a single host. Returns `{ ok, ttl }` — ttl is the reply's TTL value
 * parsed from the ping output when available (0.6.86 OS fingerprint:
 * 65-128 → Windows host, ≤64 → Unix-like, >128 → network gear / Apple).
 */
function pingHost(ip, timeoutMs = PING_TIMEOUT_MS) {
  return new Promise((resolve) => {
    // Cross-platform ping flags
    let args
    if (process.platform === 'win32') {
      args = ['-n', '1', '-w', String(timeoutMs), ip]
    } else if (process.platform === 'darwin') {
      // macOS: -W is milliseconds
      args = ['-c', '1', '-W', String(timeoutMs), ip]
    } else {
      // Linux: -W is seconds. 0.7.11 — س3-10 (audit): the kill budget must
      // cover the ping's own window (see scanner.ts fix — hosts answering in
      // 0.9–1.0s were killed one step before their reply landed).
      args = ['-c', '1', '-W', String(Math.max(1, Math.ceil(timeoutMs / 1000))), ip]
    }
    const pingBudgetMs = Math.max(1500, Math.ceil(timeoutMs / 1000) * 1000 + 700)
    const child = spawn('ping', args, { timeout: pingBudgetMs })
    let settled = false
    let stdout = ''
    try { child.stdout?.on('data', (d) => { stdout += String(d) }) } catch { /* ignore */ }
    const done = (ok) => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* ignore */ }
      // 0.6.86 — parse the reply TTL: Windows prints "TTL=128", iputils and
      // macOS print "ttl=64". Parse case-insensitively from the first reply.
      let ttl = null
      try {
        const m = stdout.match(/\bTTL[=: ]+(\d{1,3})/i)
        if (m) ttl = parseInt(m[1], 10)
      } catch { /* ignore */ }
      resolve({ ok, ttl })
    }
    child.on('error', () => done(false))
    child.on('close', (code) => done(code === 0))
    // Hard timeout in case ping itself hangs
    setTimeout(() => done(false), pingBudgetMs + 300)
  })
}

// ─── 2b. TCP-connect sweep ──────────────────────────────────────────────
//
// Windows PCs drop ICMP (no ping reply) and run nothing on the HTTP scan
// ports, so they were invisible to every other phase. Their hallmark services
// — SMB 445, RDP 3389, WSD 5357 — are probed here with raw net.Socket connect
// attempts, along with phone/cast ports (iOS sync 62078, AirPlay 7000,
// Chromecast 8008/8009, Roku ECP 8060) and generic HTTP ports.

/**
 * Attempt a single TCP connection to `ip:port`.
 * Resolves true when the socket connects within `timeoutMs`, false on
 * timeout / error / refusal. The socket is always destroyed.
 */
function tcpProbePort(ip, port, timeoutMs = TCP_SWEEP_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let settled = false
    const sock = new net.Socket()
    const done = (ok) => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch { /* ignore */ }
      resolve(ok)
    }
    sock.setTimeout(timeoutMs)
    sock.once('connect', () => done(true))
    sock.once('timeout', () => done(false))
    sock.once('error', () => done(false))
    try { sock.connect(port, ip) } catch { done(false) }
  })
}

/**
 * Sweep every IP in each /24 subnet against the TCP_SWEEP_PORTS set.
 * Concurrency 128, per-socket timeout 1.2s, whole sweep hard-capped at
 * `maxWindowMs` (15s) so a full /24 × ~12 ports never stalls the scan.
 * Closed ports on a LAN usually fail fast (RST), so in practice the sweep
 * finishes far before the cap; the cap only bounds the worst case.
 */
async function tcpSweep(
  subnets,
  opts = {},
) {
  const concurrency = Math.max(1, opts.concurrency ?? TCP_SWEEP_CONCURRENCY)
  const timeoutMs = opts.timeoutMs ?? TCP_SWEEP_TIMEOUT_MS
  const maxWindowMs = opts.maxWindowMs ?? TCP_SWEEP_MAX_WINDOW_MS
  const isAborted = opts.isAborted ?? (() => false)
  const onProgress = opts.onProgress ?? (() => {})
  const skipServicesFor = opts.skipServicesFor

  const jobs = []
  // 0.6.108 — PRIORITY-TIER PORT-MAJOR ordering. The old loop was IP-major:
  // every port of ip #1, then ip #2 … On WiFi networks full of silent hosts
  // (each burning the full 700ms timeout) the window cap cut the sweep deep
  // into the range — the TV at .107 never got its cast ports probed and
  // stayed invisible while Chrome (own mDNS stack) found it. The queue is
  // ordered PORT-major in two tiers: cast/TV/printer/Windows hallmarks for
  // EVERY IP first, then the generic HTTP tail — the window cap can now only
  // ever cut the low-value tail, never a TV.
  const PRIORITY_SERVICES = new Set([
    'googlecast', 'airplay', 'roku', 'samsung-tv', 'androidtvremote',
    'androidtv', 'adb', 'philips-tv',
    'jetdirect', 'ipp', 'wsd', 'ios-sync', 'smb', 'rdp', 'blasti-api',
  ])
  for (const subnet of subnets) {
    for (let i = 1; i <= 254; i++) {
      const ip = `${subnet}.${i}`
      const skipped = skipServicesFor?.get(ip)
      for (const target of TCP_SWEEP_PORTS) {
        if (skipped?.has(target.service)) continue
        jobs.push({
          ip, port: target.port, service: target.service,
          tier: PRIORITY_SERVICES.has(target.service) ? 0 : 1,
        })
      }
    }
  }
  // Stable sort (ES2019 Array.prototype.sort is stable) keeps IP order within
  // each tier so the progress UI stays deterministic.
  jobs.sort((a, b) => a.tier - b.tier)

  const deadline = Date.now() + maxWindowMs
  const hits = []
  const seen = new Set()
  const queue = jobs

  async function worker() {
    while (queue.length > 0) {
      if (isAborted() || Date.now() > deadline) return
      const job = queue.shift()
      if (!job) break
      const open = await tcpProbePort(job.ip, job.port, timeoutMs)
      if (open) {
        const key = `${job.ip}:${job.port}`
        if (!seen.has(key)) {
          seen.add(key)
          hits.push({ ip: job.ip, port: job.port, service: job.service })
        }
      }
      onProgress()
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return hits
}

// ─── 3. mDNS / DNS-SD ───────────────────────────────────────────────────────

/**
 * Send DNS-SD PTR queries via multicast to 224.0.0.251:5353 and collect
 * responses for `timeoutMs` milliseconds. Captures printers, Android, AirPlay,
 * Chromecast, and any other mDNS/Bonjour announcer.
 */
async function mdnsQuery(
  serviceTypes = MDNS_SERVICE_TYPES,
  opts = {},
) {
  const timeoutMs = opts.timeoutMs ?? MDNS_TIMEOUT_MS
  const isAborted = opts.isAborted ?? (() => false)
  const records = []
  const seen = new Set()
  // Correlation maps — mDNS answers for one instance (SRV + TXT + A) arrive
  // as separate records, often in separate packets and in any order. TXT is
  // keyed by the instance label; SRV maps instance → host label; A records
  // are enriched from both in a post-pass before resolve.
  const txtByInstance = new Map()
  const hostByInstance = new Map()

  // Extract the best human-readable device name from mDNS TXT keys
  // (Chromecast `md`/`fn`, printer `ty`, Android TV `am`, generic
  // `model`/`product`). Returns undefined when the TXT payload carries
  // no useful name.
  const extractTxtDeviceName = (txt) => {
    if (!txt) return undefined
    const candidates = [txt.fn, txt.md, txt.ty, txt.am, txt.model, txt.product]
    for (const raw of candidates) {
      if (!raw) continue
      const value = String(raw).trim()
      // Skip hashes, MAC-like strings, and absurdly long blobs
      if (!value || value.length < 2 || value.length > 64) continue
      if (/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(value)) continue
      if (/^[0-9a-f]{16,}$/i.test(value)) continue
      return value
    }
    return undefined
  }

  return new Promise((resolve) => {
    let sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    let closed = false
    const waveTimers = []
    const cleanup = () => {
      if (closed) return
      closed = true
      for (const t of waveTimers) { try { clearTimeout(t) } catch { /* ignore */ } }
      try { sock.close() } catch { /* ignore */ }
      // Post-pass: enrich A records with the TXT/SRV-derived instance names
      // (mirror of the cloud scanner's mdnsQuery post-pass).
      for (const rec of records) {
        if (rec.instanceName) continue
        const hostLabel = rec.name.split('.')[0]
        if (!hostLabel) continue
        let txt = txtByInstance.get(hostLabel)
        if (!txt) {
          for (const [instance, host] of hostByInstance) {
            if (host === hostLabel) { txt = txtByInstance.get(instance); break }
          }
        }
        const pretty = extractTxtDeviceName(txt)
        if (pretty) {
          rec.instanceName = pretty
          rec.txt = txt
        }
      }
      resolve(records)
    }

    const onMessage = (msg, rinfo) => {
      const parsed = parseMdnsResponse(msg)
      for (const rec of parsed) {
        rec.ip = rec.ip || rinfo.address
        // 0.6.108 — dedupe key includes the record KIND: PTR and TXT for the
        // same (ip, service) share `ip:0:service` and used to overwrite each
        // other (the TXT — carrying the TV model name — was silently dropped).
        const key = `${rec.ip}:${rec.port}:${rec.serviceType}:${rec.kind || ''}`
        if (!seen.has(key)) {
          seen.add(key)
          records.push(rec)
        }
        // Build the correlation maps while records stream in
        //  - TXT: instance label (first label of the record name) → TXT map
        //    (carries the human model name: Chromecast md/fn, printer ty …)
        //  - SRV: instance → host label (the A-record post-pass joins them)
        if (rec.kind === 'TXT' && rec.txt && rec.instanceName) {
          txtByInstance.set(rec.instanceName, rec.txt)
        } else if (rec.kind === 'SRV' && rec.instanceName && rec.hostLabel && rec.instanceName !== rec.hostLabel) {
          hostByInstance.set(rec.instanceName, rec.hostLabel)
        }
      }
    }

    const onBound = () => {
      // FIX (Task 2-b): without joining the 224.0.0.251 multicast group the
      // OS silently drops the RESPONSES — only QU (unicast-response) devices
      // were ever seen. Join on every relevant interface (best-effort — some
      // interfaces reject IGMP joins), then fall back to the default route.
      let joined = 0
      for (const iface of getNetworkInterfacesDetailed()) {
        if (iface.internal) continue
        try { sock.addMembership(MDNS_ADDR, iface.ip); joined++ } catch { /* ignore */ }
      }
      if (joined === 0) {
        try { sock.addMembership(MDNS_ADDR) } catch { /* ignore */ }
      }
      // 0.6.108 — send the query wave THREE times (0s / 1s / 2.5s). RFC 6762
      // §8.1 requires at least two transmissions; WiFi multicast loss plus
      // standby wake-up latency made the old single wave miss TVs entirely
      // (Chrome retransmits too — that is why it found the TV).
      const sendWave = () => {
        if (closed) return
        for (const st of serviceTypes) {
          const query = buildMdnsQuery(st)
          try {
            sock.send(query, 0, query.length, MDNS_PORT, MDNS_ADDR)
          } catch { /* ignore */ }
        }
      }
      sendWave()
      waveTimers.push(setTimeout(sendWave, 1000))
      waveTimers.push(setTimeout(sendWave, 2500))
    }

    // 0.6.108 — BIND 5353 (not an ephemeral port). Devices that reply to mDNS
    // queries with MULTICAST responses (QM behaviour — most smart TVs and
    // Chromecast built-ins) send to 224.0.0.251:5353; an ephemeral-port socket
    // can never receive them, which is the #1 reason Chrome discovered the TV
    // and BLASTI did not. 5353 > 1024 needs no privileges and reuseAddr lets
    // the app's own mDNS responder coexist. EADDRINUSE/EACCES fallback:
    // ephemeral port (QU/unicast responders still reachable).
    let bindRetried = false
    sock.on('message', onMessage)
    sock.on('error', (err) => {
      if (!bindRetried && err && /EADDRINUSE|EACCES/i.test(String(err.code || err))) {
        bindRetried = true
        try { sock.close() } catch { /* ignore */ }
        sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
        sock.on('message', onMessage)
        sock.on('error', () => cleanup())
        sock.bind(0, '0.0.0.0', onBound)
        return
      }
      cleanup()
    })
    sock.bind(MDNS_PORT, '0.0.0.0', onBound)

    setTimeout(cleanup, timeoutMs)
    if (isAborted()) cleanup()
  })
}

/** 0.6.108 — derive the SERVICE type (e.g. `_googlecast._tcp.local`) from a
 *  DNS record name. Instance records are `instance._service._proto.local` —
 *  stripping the first label yields the service. Names already starting with
 *  `_` ARE service types (PTR record names / direct service queries).
 *  Returns '' when the name is not a service-shaped name. */
function serviceFromRecordName(recordName) {
  const labels = String(recordName || '').split('.').filter(Boolean)
  if (labels.length === 0) return ''
  if (labels[0].startsWith('_')) return labels.join('.')
  if (labels.length >= 2 && labels[1].startsWith('_')) return labels.slice(1).join('.')
  return ''
}

/**
 * Minimal mDNS response parser. Extracts A, PTR, SRV, TXT records.
 * Returns at most one record per answer, with IP/port filled where available.
 *
 * 0.6.108 — every record now carries a `kind` (A/PTR/SRV/TXT) and, for
 * PTR/SRV/TXT, the real SERVICE type (e.g. `_googlecast._tcp.local`). The old
 * parser put the PTR target into `serviceType` and literal 'TXT'/'A' markers
 * into TXT/A records, so the merged device's `mdnsService` ended up as
 * 'TXT'/'A'/an-instance-name — the googlecast evidence was DESTROYED before
 * classification ever saw it (whitelist mdnsHit + TV typing both failed).
 */
function parseMdnsResponse(msg) {
  const records = []
  if (msg.length < 12) return records
  const qdCount = msg.readUInt16BE(4)
  const anCount = msg.readUInt16BE(6)
  let offset = 12

  // Skip questions
  for (let i = 0; i < qdCount; i++) {
    const res = skipName(msg, offset)
    offset = res + 4 // skip QTYPE (2) + QCLASS (2)
  }

  // Parse answers
  for (let i = 0; i < anCount && offset < msg.length; i++) {
    const nameEnd = skipName(msg, offset)
    if (nameEnd + 10 > msg.length) break
    const rtype = msg.readUInt16BE(nameEnd)
    const rdlength = msg.readUInt16BE(nameEnd + 8)
    const rdataStart = nameEnd + 10
    if (rdataStart + rdlength > msg.length) break

    const name = readName(msg, offset)
    const rdata = msg.subarray(rdataStart, rdataStart + rdlength)

    if (rtype === 1) {
      // A record: 4 bytes IPv4
      const ip = `${rdata[0]}.${rdata[1]}.${rdata[2]}.${rdata[3]}`
      records.push({ kind: 'A', ip, port: 0, name, serviceType: 'A' })
    } else if (rtype === 12) {
      // PTR record: `name` is the queried SERVICE type, rdata is the instance
      // target. 0.6.108: keep both — serviceType = service, name/instanceName
      // = target.
      const target = readName(msg, rdataStart)
      records.push({
        kind: 'PTR', ip: '', port: 0,
        name: target,
        serviceType: serviceFromRecordName(name) || target,
        instanceName: target,
      })
    } else if (rtype === 33) {
      // SRV record: priority(2) + weight(2) + port(2) + target name.
      // `name` = instance name, target = host name.
      if (rdata.length >= 6) {
        const port = rdata.readUInt16BE(4)
        const target = readName(msg, rdataStart + 6)
        records.push({
          kind: 'SRV', ip: '', port,
          name: target,
          serviceType: serviceFromRecordName(name) || name,
          instanceName: name.split('.')[0] || undefined,
          hostLabel: target.split('.')[0] || undefined,
        })
      }
    } else if (rtype === 16) {
      // TXT record (RFC 6763): sequence of len-byte-prefixed key=value strings.
      // Chromecast/TV model names (md/fn/ty/am) and printer ty/rp live here —
      // they were historically parsed as stubs and discarded.
      const txt = {}
      let p = rdataStart
      const end = rdataStart + rdlength
      while (p < end) {
        const segLen = msg[p]
        p += 1
        if (segLen === 0 || p + segLen > end) break
        const seg = msg.subarray(p, p + segLen).toString('utf8')
        p += segLen
        const eq = seg.indexOf('=')
        if (eq > 0) txt[seg.slice(0, eq)] = seg.slice(eq + 1)
        else if (eq === -1 && seg) txt[seg] = '' // boolean flag entry
      }
      records.push({
        kind: 'TXT', ip: '', port: 0,
        name,
        serviceType: serviceFromRecordName(name) || 'TXT',
        txt,
        instanceName: name.split('.')[0] || undefined,
      })
    }

    offset = rdataStart + rdlength
  }

  return records
}

/** Build a minimal mDNS PTR query packet for the given service type. */
function buildMdnsQuery(serviceType) {
  // Header: ID=0, flags=0, QDCOUNT=1, ANCOUNT=0, NSCOUNT=0, ARCOUNT=0
  const header = Buffer.alloc(12)
  // QNAME: encode serviceType as DNS labels
  const labels = serviceType.split('.').filter(Boolean)
  const qnameParts = []
  for (const label of labels) {
    const len = Buffer.from([label.length])
    const str = Buffer.from(label, 'utf8')
    qnameParts.push(Buffer.concat([len, str]))
  }
  qnameParts.push(Buffer.from([0])) // root label
  const qname = Buffer.concat(qnameParts)
  // QTYPE=12 (PTR), QCLASS=0x0001 (IN, standard QM — multicast response).
  // 0.6.108 — the old 0x8001 QU bit asked responders to UNICAST the answer
  // to our source port; with the query socket now bound to :5353 (shared
  // with the app's own mDNS responder) Windows can hand that unicast reply
  // to the WRONG socket and the TV is lost again. Standard QM queries make
  // every responder answer via multicast 224.0.0.251:5353, which is
  // delivered to ALL sockets joined to the group — exactly how Chrome's
  // discovery works (that's why Chrome found the TV and BLASTI did not).
  const qtail = Buffer.alloc(4)
  qtail.writeUInt16BE(12, 0)
  qtail.writeUInt16BE(0x0001, 2)
  return Buffer.concat([header, qname, qtail])
}

/** Skip a DNS name (handling compression pointers) and return the offset after it. */
function skipName(msg, offset) {
  let p = offset
  while (p < msg.length) {
    const len = msg[p]
    if (len === 0) { p++; break }
    if ((len & 0xc0) === 0xc0) { p += 2; break } // compression pointer
    p += 1 + len
  }
  return p
}

/** Read a DNS name into dotted string form, following compression pointers. */
function readName(msg, offset) {
  const labels = []
  let p = offset
  let jumps = 0
  while (p < msg.length && jumps < 16) {
    const len = msg[p]
    if (len === 0) break
    if ((len & 0xc0) === 0xc0) {
      const ptr = ((len & 0x3f) << 8) | msg[p + 1]
      p = ptr
      jumps++
      continue
    }
    p++
    if (p + len > msg.length) break
    labels.push(msg.subarray(p, p + len).toString('utf8'))
    p += len
  }
  return labels.join('.')
}

// ─── 4. SSDP / UPnP ─────────────────────────────────────────────────────────

/**
 * Send SSDP M-SEARCH multicast to 239.255.255.250:1900 and collect
 * LOCATION URLs for `timeoutMs`. Smart TVs, routers, and media renderers
 * typically respond.
 */
async function ssdpDiscover(
  opts = {},
) {
  const timeoutMs = opts.timeoutMs ?? SSDP_TIMEOUT_MS
  const isAborted = opts.isAborted ?? (() => false)
  const records = []
  const seen = new Set()

  // Multiple search targets broaden coverage. Smart TVs in eco-standby often
  // ignore a generic `ssdp:all` but respond to a specific device-type ST.
  // Adding MediaRenderer / MediaServer / Dial / Basic catches Samsung, LG,
  // Sony, Roku, Chromecast, and Android TV devices that would otherwise
  // stay invisible until you wake them with the remote.
  const searchTypes = [
    'ssdp:all',
    'upnp:rootdevice',
    'urn:schemas-upnp-org:device:MediaRenderer:1',   // Samsung / LG / Sony TVs
    'urn:schemas-upnp-org:device:MediaServer:1',     // DLNA NAS, TVs as source
    'urn:schemas-upnp-org:device:Basic:1',           // generic UPnP
    'urn:schemas-upnp-org:device:MediaRenderer:2',   // newer TVs
    'urn:dial-multiscreen-org:service:dial:1',       // Chromecast / DIAL
    'urn:schemas-upnp-org:device:InternetGatewayDevice:1',  // routers
    'urn:schemas-upnp-org:service:RenderingControl:1',
    'urn:schemas-upnp-org:service:AVTransport:1',
  ]
  const message = (st, mx) =>
    Buffer.from(
      [
        'M-SEARCH * HTTP/1.1',
        'HOST: 239.255.255.250:1900',
        `ST: ${st}`,
        'MAN: "ssdp:discover"',
        `MX: ${mx}`,
        '',
        '',
      ].join('\r\n'),
    )

  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    let closed = false
    const cleanup = () => {
      if (closed) return
      closed = true
      try { sock.close() } catch { /* ignore */ }
      resolve(records)
    }

    sock.on('error', () => cleanup())
    sock.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8')
      const rec = parseSsdpResponse(text, rinfo.address, rinfo.port)
      if (rec && !seen.has(rec.location)) {
        seen.add(rec.location)
        records.push(rec)
      }
    })

    sock.bind(0, '0.0.0.0', () => {
      try { sock.setBroadcast(true) } catch { /* ignore */ }
      try { sock.setMulticastTTL(2) } catch { /* ignore */ }
      const sendAll = (mx) => {
        for (const st of searchTypes) {
          const pkt = message(st, mx)
          try {
            sock.send(pkt, 0, pkt.length, SSDP_PORT, SSDP_ADDR)
          } catch { /* ignore */ }
        }
      }
      // Send the first wave immediately with MX=3 (devices randomise 0..3s).
      sendAll(3)
      // Send a second wave at 2s with MX=2. Many smart TVs in eco-standby
      // wake their network stack on the first multicast and only respond to
      // a re-send. Staggering the queries doubles the chance of catching
      // standby TVs without lengthening the total timeout.
      setTimeout(() => sendAll(2), 2000)
    })

    setTimeout(cleanup, timeoutMs)
    if (isAborted()) cleanup()
  })
}

function parseSsdpResponse(text, ip, port) {
  const lines = text.split('\r\n')
  const headers = {}
  for (const line of lines) {
    const idx = line.indexOf(':')
    if (idx > 0) {
      const key = line.slice(0, idx).trim().toUpperCase()
      const val = line.slice(idx + 1).trim()
      headers[key] = val
    }
  }
  const location = headers['LOCATION']
  if (!location) return null
  return {
    location,
    server: headers['SERVER'] || '',
    st: headers['ST'] || '',
    usn: headers['USN'] || '',
    ip,
    port,
  }
}

// ─── 4b. Reverse DNS lookup ─────────────────────────────────────────────────
//
// Many network devices register a PTR record in the local DNS resolver
// (router-provided DNS, or `.home`, `.lan`, `.local` zones). A reverse DNS
// lookup on the IP often returns a hostname like `raspberrypi.home`,
// `DESKTOP-ABC7.lan`, or `canon-printer.local` — giving us a real device
// name for hosts that did NOT respond to mDNS / SSDP / HTTP.
//
// This is especially valuable for:
//   - Ping-only devices (firewalled hosts that respond to ICMP but no app ports)
//   - Network printers that don't advertise via mDNS/SSDP but are registered
//     in the router's DNS
//   - IoT devices with minimal service exposure

/**
 * Resolve a single IP to a hostname via reverse DNS (PTR lookup).
 * Returns null if no PTR record exists or the lookup fails.
 * Time-limited to 800ms so a slow DNS server doesn't stall the scan.
 */
// ─── 3b. WS-Discovery (Windows PCs / network printers / NAS) ────────────────

/**
 * Extract a human-readable name + device class from a WS-Discovery
 * ProbeMatch XML blob. Windows sends `<wsd:Types>` like
 * "dn:Computer" / "pn:Printer" plus XAddrs with the transport URL.
 */
function parseWsDiscoveryXml(text) {
  const tag = (name) => {
    const m = text.match(new RegExp(`<(?:[\\w-]+:)?${name}[^>]*>([\\s\\S]*?)</(?:[\\w-]+:)?${name}>`, 'i'))
    return m ? m[1].trim() : ''
  }
  const types = tag('Types')
  const xaddrs = tag('XAddrs')
  const name = cleanReverseDnsHostname(tag('EndpointReference').split(/\s+/)[0] || '') || undefined
  let type = 'PC'
  if (/printer|pn:/i.test(types)) type = 'PRINTER'
  else if (/mediaserver|mediarenderer| Basic:/i.test(types)) type = 'TV'
  const xaddrMatch = xaddrs.match(/https?:\/\/([^:/]+)(?::(\d+))?/)
  const ip = xaddrMatch ? xaddrMatch[1] : undefined
  const port = xaddrMatch && xaddrMatch[2] ? parseInt(xaddrMatch[2], 10) : 80
  return { types, type, name, ip, port, xaddrs }
}

/**
 * One multicast WS-Discovery Probe on 239.255.255.250:3702. Resolves the
 * deduped match list after `timeoutMs` (devices answer within ~1s).
 * Windows PCs, WSD-capable printers and many NAS devices respond here even
 * when they ignore ICMP, mDNS and SSDP.
 */
function wsDiscover(opts = {}) {
  const timeoutMs = opts.timeoutMs ?? WSD_TIMEOUT_MS
  const isAborted = opts.isAborted ?? (() => false)
  return new Promise((resolve) => {
    const found = new Map()
    let settled = false
    let sock = null
    const finish = () => {
      if (settled) return
      settled = true
      clearInterval(abortPoll)
      clearTimeout(timer)
      try { sock && sock.close() } catch { /* already closed */ }
      resolve(Array.from(found.values()))
    }
    const abortPoll = setInterval(() => { if (isAborted()) finish() }, 150)
    const timer = setTimeout(finish, timeoutMs)
    try {
      sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      sock.on('error', () => finish())
      sock.on('message', (msg, rinfo) => {
        try {
          const text = msg.toString('utf8')
          if (!/ProbeMatch/i.test(text)) return
          const parsed = parseWsDiscoveryXml(text)
          if (!parsed.ip) {
            // No XAddrs — fall back to the responder's source address
            if (!rinfo || !rinfo.address) return
            parsed.ip = rinfo.address
            parsed.port = 80
          }
          const key = `${parsed.ip}`
          if (!found.has(key)) {
            found.set(key, { ip: parsed.ip, port: parsed.port, type: parsed.type, name: parsed.name, types: parsed.types, source: 'ws-discovery' })
          }
        } catch { /* malformed XML — ignore */ }
      })
      sock.bind(() => {
        try { sock.setBroadcast(true) } catch { /* ignore */ }
        const probe = Buffer.from(WSD_PROBE_XML)
        sock.send(probe, 0, probe.length, WSD_PORT, WSD_ADDR, () => {})
      })
    } catch {
      finish() // UDP unavailable — degrade silently
    }
  })
}

// ─── 3c. BLASTI mDNS advertiser (self-announcement) ─────────────────────────

// Runtime identity advertised by the embedded responder. `startBlastiMdnsAdvertiser`
// binds UDP :5353 (with reuseAddr so the OS resolver keeps working) and answers
// PTR queries for _blasti-kiosk/_blasti-desktop with the identity below.
let blastiMdnsIdentity = {
  deviceType: 'blasti_desktop',
  deviceName: 'BLASTI Desktop',
  deviceId: '',
  appVersion: '',
  mode: 'desktop',
  apiPort: 3080,
  status: 'online',
}
let blastiMdnsSocket = null

/** Update the advertised identity (e.g. when kiosk mode starts). */
function setBlastiMdnsIdentity(patch) {
  try {
    blastiMdnsIdentity = { ...blastiMdnsIdentity, ...(patch || {}) }
    return { ...blastiMdnsIdentity }
  } catch { return blastiMdnsIdentity }
}

function getBlastiMdnsIdentity() {
  return { ...blastiMdnsIdentity }
}

/** Encode one DNS label-sequence name (labels split on '.'). */
function mdnsEncodeName(name) {
  const out = []
  for (const label of String(name).split('.')) {
    if (!label) continue
    const buf = Buffer.alloc(1 + label.length)
    buf.writeUInt8(Math.min(63, label.length), 0)
    buf.write(label, 1, 'utf8')
    out.push(buf)
  }
  out.push(Buffer.from([0]))
  return Buffer.concat(out)
}

/** Build a TXT record RDATA from a flat string map. */
function mdnsEncodeTxt(map) {
  const parts = []
  for (const [k, v] of Object.entries(map || {})) {
    if (v === undefined || v === null || v === '') continue
    const entry = Buffer.from(`${k}=${v}`, 'utf8')
    if (entry.length > 255) continue
    const buf = Buffer.alloc(1 + entry.length)
    buf.writeUInt8(entry.length, 0)
    entry.copy(buf, 1)
    parts.push(buf)
  }
  if (parts.length === 0) return Buffer.from([0])
  return Buffer.concat(parts)
}

/**
 * Build the full mDNS unicast answer for one of the BLASTI service types:
 * PTR (service → instance), SRV (port + host), TXT (identity), A (ip).
 */
function buildBlastiMdnsAnswers(instanceName, serviceType, hostLabel, ip, port, txt) {
  const instanceFullName = `${instanceName}.${serviceType}`
  const hostFullName = `${hostLabel}.local`
  const answers = []
  // PTR
  answers.push({ name: serviceType, rtype: 12, rdata: mdnsEncodeName(instanceFullName) })
  // SRV (priority 0, weight 0, port, target)
  const srv = Buffer.concat([
    (() => { const b = Buffer.alloc(6); b.writeUInt16BE(0, 0); b.writeUInt16BE(0, 2); b.writeUInt16BE(port, 4); return b })(),
    mdnsEncodeName(hostFullName),
  ])
  answers.push({ name: instanceFullName, rtype: 33, rdata: srv })
  // TXT
  answers.push({ name: instanceFullName, rtype: 16, rdata: mdnsEncodeTxt(txt) })
  // A (only when we know the IP)
  if (ip) {
    const a = Buffer.alloc(4)
    const parts = ip.split('.').map((n) => parseInt(n, 10))
    if (parts.length === 4 && parts.every((n) => !Number.isNaN(n))) {
      a.set(parts, 0)
      answers.push({ name: hostFullName, rtype: 1, rdata: a })
    }
  }
  let out = Buffer.alloc(12)
  out.writeUInt16BE(0x8400, 2)
  out.writeUInt16BE(answers.length, 6)
  for (const a of answers) {
    out = Buffer.concat([out, mdnsEncodeName(a.name), (() => { const b = Buffer.alloc(10); b.writeUInt16BE(a.rtype, 0); b.writeUInt16BE(0x8001, 2); b.writeUInt32BE(120, 4); b.writeUInt16BE(a.rdata.length, 8); return b })(), a.rdata])
  }
  return out
}

/** Skip a (possibly compressed) DNS name in a query packet. */
function mdnsSkipName(msg, offset) {
  while (offset < msg.length) {
    const len = msg[offset]
    if (len === 0) return offset + 1
    if ((len & 0xc0) === 0xc0) return offset + 2
    offset += 1 + len
  }
  return offset
}

/** Read a DNS name (handles 0xc0 compression pointers). */
function mdnsReadNameAt(msg, offset) {
  const labels = []
  let jumped = false
  let nextOffset = offset
  let ptrCount = 0
  let cur = offset
  while (cur < msg.length && ptrCount < 8) {
    const len = msg[cur]
    if (len === 0) { if (!jumped) nextOffset = cur + 1; break }
    if ((len & 0xc0) === 0xc0) {
      if (!jumped) nextOffset = cur + 2
      cur = ((len & 0x3f) << 8) | msg[cur + 1]
      jumped = true
      ptrCount++
      continue
    }
    labels.push(msg.toString('utf8', cur + 1, cur + 1 + len))
    cur += 1 + len
    if (!jumped) nextOffset = cur
  }
  return { name: labels.join('.'), nextOffset }
}

/**
 * Start the embedded mDNS responder advertising this BLASTI instance as
 * _blasti-desktop._tcp (or _blasti-kiosk._tcp when mode='kiosk'). Best-effort:
 * every failure degrades silently (e.g. a firewall blocking :5353 must never
 * break the local API). Returns true when the socket is listening.
 */
function startBlastiMdnsAdvertiser(identity = {}) {
  if (identity && typeof identity === 'object') setBlastiMdnsIdentity(identity)
  if (blastiMdnsSocket) return true // already advertising
  try {
    const osMod = require('node:os')
    const hostLabel = (blastiMdnsIdentity.deviceId || osMod.hostname() || 'blasti')
      .toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 40) || 'blasti'
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    sock.on('error', () => {
      // Port busy (system mDNS responder owns it) or blocked — stop advertising
      try { sock.close() } catch { /* ignore */ }
      if (blastiMdnsSocket === sock) blastiMdnsSocket = null
    })
    sock.on('message', (msg, rinfo) => {
      try {
        if (msg.length < 12) return
        const qdcount = msg.readUInt16BE(4)
        let offset = 12
        for (let i = 0; i < qdcount && offset < msg.length; i++) {
          const { name } = mdnsReadNameAt(msg, offset)
          offset = mdnsSkipName(msg, offset) + 4 // skip QTYPE/QCLASS
          if (!name) continue
          const lower = name.toLowerCase()
          const svc = MDNS_BLASTI_SERVICES.find((s) => lower.endsWith(s.type))
          if (!svc) continue
          // Answer with the mode-specific service type + current identity.
          const lanIp = blastiMdnsIdentity.lanIp
            || (osMod.networkInterfaces()
              ? Object.values(osMod.networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address
              : undefined)
          const port = Number(blastiMdnsIdentity.apiPort) || 3080
          const instanceName = (blastiMdnsIdentity.deviceName || 'BLASTI').replace(/[.\s]+/g, '-').slice(0, 60)
          const response = buildBlastiMdnsAnswers(
            instanceName,
            svc.type,
            hostLabel,
            lanIp,
            port,
            { ...blastiMdnsIdentity },
          )
          sock.send(response, 0, response.length, rinfo.port, rinfo.address, () => {})
        }
      } catch { /* malformed query — ignore */ }
    })
    sock.bind(MDNS_PORT, () => {
      try { sock.setBroadcast(true) } catch { /* ignore */ }
      // 0.7.11 — س3-12 (audit): join the multicast group on every IPv4
      // interface — a bound-but-non-member socket never receives MULTICAST
      // queries, so the responder answered only unicast probes made during
      // its own scan (mDNS discovery of BLASTI instances was effectively
      // dead). Cloud parity with the scanner.ts fix.
      try {
        const ifaces = os.networkInterfaces()
        for (const list of Object.values(ifaces)) {
          for (const iface of list || []) {
            if (iface && iface.family === 'IPv4' && !iface.internal) {
              try { sock.addMembership(MDNS_ADDR, iface.address) } catch { /* iface may not support IGMP */ }
            }
          }
        }
        try { sock.addMembership(MDNS_ADDR) } catch { /* ignore */ }
      } catch { /* membership is best-effort — unicast probes still work */ }
    })
    blastiMdnsSocket = sock
    return true
  } catch {
    blastiMdnsSocket = null
    return false
  }
}

/** Stop the mDNS responder (app shutdown). */
function stopBlastiMdnsAdvertiser() {
  if (blastiMdnsSocket) {
    try { blastiMdnsSocket.close() } catch { /* already closed */ }
    blastiMdnsSocket = null
  }
}

/**
 * BLASTI identification probe (0.6.78): GET /api/discover on a candidate
 * host:port and detect the `service: 'blasti-local'` marker. Used by the
 * evidence-based HTTP stage and by POST /discovery/connect.
 */
async function blastiIdentifyProbe(ip, port, timeoutMs = 1500) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`http://${ip}:${port}/api/discover`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return null
    const body = await res.json()
    if (!body || (body.service !== 'blasti-local' && body.service !== 'blasti-lan')) return null
    return {
      blasti: true,
      name: body.displayName || body.hostname || `BLASTI @ ${ip}`,
      mode: body.mode === 'kiosk' ? 'kiosk' : (String(body.role || '').toLowerCase() === 'kiosk' ? 'kiosk' : 'desktop'),
      version: body.version || undefined,
      instanceId: body.instanceId || undefined,
      // 0.6.101 — the stable device fingerprint + the USB peripherals attached
      // to this host ride the identity response (see /api/discover). The
      // fingerprint lets pairing-by-identity match the REGISTERED row; the
      // peripherals cascade the printer cards so a scan launched from ANY
      // device discovers a printer plugged into a DIFFERENT branch PC.
      fingerprint: (typeof body.uid === 'string' && body.uid.trim())
        ? body.uid.trim().slice(0, 64)
        : (typeof body.fingerprint === 'string' && body.fingerprint.trim())
          ? body.fingerprint.trim().slice(0, 64)
          : (typeof body.instanceId === 'string' && body.instanceId.trim())
            ? body.instanceId.trim().slice(0, 64)
            : undefined,
      peripherals: Array.isArray(body.peripherals)
        ? body.peripherals.filter((p) => p && typeof p === 'object' && typeof p.name === 'string' && p.name.trim())
        : undefined,
      agencyId: body.agencyId || undefined,
      master: !!body.master,
      role: body.role || undefined,
      apiPort: port,
    }
  } catch {
    clearTimeout(timer)
    return null
  }
}

async function reverseDnsLookup(ip, timeoutMs = 800) {
  return new Promise((resolve) => {
    let settled = false
    const done = (val) => {
      if (settled) return
      settled = true
      resolve(val)
    }
    // Race the lookup against a hard timeout — dns.reverse can hang on
    // misconfigured resvers that drop PTR queries instead of NXDOMAINing.
    const timer = setTimeout(() => done(null), timeoutMs)
    dns.reverse(ip)
      .then((hostnames) => {
        clearTimeout(timer)
        if (Array.isArray(hostnames) && hostnames.length > 0) {
          // Pick the first non-empty hostname and clean it up
          const host = hostnames[0].trim()
          done(host || null)
        } else {
          done(null)
        }
      })
      .catch(() => {
        clearTimeout(timer)
        done(null)
      })
  })
}

/**
 * Batch reverse-DNS lookup for a list of IPs, with bounded concurrency.
 * Returns only the IPs that resolved to a hostname.
 */
async function reverseDnsBatch(
  ips,
  opts = {},
) {
  const concurrency = Math.min(opts.concurrency ?? 32, 64)
  const isAborted = opts.isAborted ?? (() => false)
  const results = []
  const queue = [...ips]

  async function worker() {
    while (queue.length > 0) {
      if (isAborted()) return
      const ip = queue.shift()
      if (!ip) break
      const hostname = await reverseDnsLookup(ip)
      if (hostname) results.push({ ip, hostname })
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker())
  await Promise.all(workers)
  return results
}

/**
 * Clean a reverse-DNS hostname into a human-friendly device name.
 *   "raspberrypi.home"      → "raspberrypi"
 *   "DESKTOP-ABC7.lan"      → "DESKTOP-ABC7"
 *   "canon-printer.local"   → "canon-printer"
 *   "192.168.1.5"           → null  (reverse resolved to itself — useless)
 */
function cleanReverseDnsHostname(hostname) {
  if (!hostname) return undefined
  let cleaned = hostname.trim().toLowerCase()
  if (!cleaned) return undefined
  // Strip common local-domain suffixes
  cleaned = cleaned.replace(/\.(?:local|home|lan|localdomain|internal|fritz\.box|box)\.?$/, '')
  // If the hostname is just the IP itself, it's useless (some resolvers do this)
  if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(cleaned)) return undefined
  // Strip a trailing dot
  cleaned = cleaned.replace(/\.$/, '')
  // Capitalize first letter of each word for readability (preserves hyphens)
  cleaned = cleaned.split('.').map((part) =>
    part.charAt(0).toUpperCase() + part.slice(1)
  ).join('.')
  return cleaned || undefined
}

// ─── 4c. NetBIOS Name Service (NBNS) query ─────────────────────────────────
//
// NetBIOS over TCP/IP (NBT) runs on UDP port 137. Windows hosts, Samba
// servers, many network printers, and some NAS boxes respond to a NetBIOS
// Name Service query with their machine name. This is a valuable name
// source for devices that:
//   - Don't advertise via mDNS / SSDP (older Windows machines, some printers)
//   - Are firewalled against ICMP/mDNS but still expose file sharing
//   - Live on networks where the router doesn't register PTR records
//
// The query is a single UDP packet; responses include the workstation
// name + workgroup. No privileges required (UDP, ephemeral source port).

/**
 * Build a NetBIOS Name Service query packet.
 * Asks for the wildcard name "*" (NetBIOS wildcard) which returns all
 * registered names for the target host.
 */
function buildNbnsQuery() {
  // NetBIOS header (12 bytes):
  //   Transaction ID: 0x0001
  //   Flags: 0x0010 (standard query, recursion desired)
  //   Questions: 1, AnswerRRs: 0, AuthorityRRs: 0, AdditionalRRs: 0
  const header = Buffer.from([
    0x00, 0x01,  // transaction ID
    0x00, 0x10,  // flags: standard query, recursion desired
    0x00, 0x01,  // questions: 1
    0x00, 0x00,  // answer RRs
    0x00, 0x00,  // authority RRs
    0x00, 0x00,  // additional RRs
  ])
  // Encoded NetBIOS name: "*" padded to 16 chars, then encoded as level-1
  // half-ASCII. The wildcard name "*" returns all names registered by the host.
  // Padding char is space (0x20).
  const rawName = ('*' + ' '.repeat(15)).slice(0, 16)
  const encoded = []
  for (let i = 0; i < rawName.length; i++) {
    const c = rawName.charCodeAt(i)
    encoded.push(0x41 + ((c >> 4) & 0x0f))
    encoded.push(0x41 + (c & 0x0f))
  }
  // Length-prefixed label: 0x20 (32 bytes) + encoded name
  const nameLabel = Buffer.from([0x20, ...encoded])
  // Null terminator for the name
  const nullTerm = Buffer.from([0x00])
  // Question type: 0x0021 (NB_STAT — NetBIOS Node Status)
  // Question class: 0x0001 (IN)
  const qTail = Buffer.from([0x00, 0x21, 0x00, 0x01])
  return Buffer.concat([header, nameLabel, nullTerm, qTail])
}

/**
 * Parse a NetBIOS Node Status response.
 * Extracts the workstation name (type 0x00) and workgroup (type 0x00 with
 * group flag). Returns { name, workgroup } or null.
 */
function parseNbnsResponse(msg) {
  if (msg.length < 12) return null
  // Skip the 12-byte header
  let offset = 12
  // Skip the question section (name + 4 bytes type/class)
  offset = skipName(msg, offset) + 4
  // Now we're at the answer section. The answer record's NAME is usually a
  // compression pointer (2 bytes) back to the question name.
  if (offset + 12 > msg.length) return null
  // Skip answer name (compression pointer = 2 bytes)
  const nameLen = (msg[offset] & 0xc0) === 0xc0 ? 2 : skipName(msg, offset) - offset
  offset += nameLen
  // Skip TYPE (2) + CLASS (2) + TTL (4) = 8 bytes, then RDLENGTH (2)
  if (offset + 10 > msg.length) return null
  const rdlength = msg.readUInt16BE(offset + 8)
  offset += 10
  if (offset + rdlength > msg.length) return null
  // The RDATA starts with a 1-byte "number of names" field, followed by
  // 18-byte name entries: 15-byte name + 1-byte type + 2-byte flags.
  const numNames = msg[offset]
  offset += 1
  let workstationName
  let workgroup
  for (let i = 0; i < numNames && offset + 18 <= msg.length; i++) {
    const nameRaw = msg.subarray(offset, offset + 15).toString('ascii').trim()
    const type = msg[offset + 15]
    const flags = msg.readUInt16BE(offset + 16)
    const isGroup = (flags & 0x8000) !== 0
    // Type 0x00 = Workstation / Redirector (unique) or Workgroup (group)
    if (type === 0x00) {
      if (isGroup) {
        if (!workgroup) workgroup = nameRaw
      } else {
        if (!workstationName) workstationName = nameRaw
      }
    }
    // Type 0x20 = File Server Service — also a good machine-name source
    if (type === 0x20 && !workstationName) {
      workstationName = nameRaw
    }
    offset += 18
  }
  if (!workstationName) return null
  return { name: workstationName, workgroup }
}

/**
 * Query a single host's NetBIOS name (UDP port 137).
 * Returns null if the host doesn't respond or isn't a NetBIOS host.
 */
async function nbnsQueryHost(
  ip,
  opts = {},
) {
  const timeoutMs = opts.timeoutMs ?? 800
  const isAborted = opts.isAborted ?? (() => false)
  if (isAborted()) return null

  return new Promise((resolve) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    let closed = false
    const cleanup = (result) => {
      if (closed) return
      closed = true
      try { sock.close() } catch { /* ignore */ }
      resolve(result)
    }
    sock.on('error', () => cleanup(null))
    sock.on('message', (msg) => {
      const parsed = parseNbnsResponse(msg)
      if (parsed) {
        cleanup({ ip, name: parsed.name, workgroup: parsed.workgroup })
      } else {
        cleanup(null)
      }
    })
    sock.bind(0, '0.0.0.0', () => {
      const query = buildNbnsQuery()
      try {
        sock.send(query, 0, query.length, 137, ip)
      } catch {
        cleanup(null)
      }
    })
    setTimeout(() => cleanup(null), timeoutMs)
  })
}

/**
 * Batch NetBIOS name query for a list of IPs, with bounded concurrency.
 * Returns only the IPs that responded with a name.
 */
async function nbnsBatch(
  ips,
  opts = {},
) {
  const concurrency = Math.min(opts.concurrency ?? 32, 64)
  const isAborted = opts.isAborted ?? (() => false)
  const results = []
  const queue = [...ips]

  async function worker() {
    while (queue.length > 0) {
      if (isAborted()) return
      const ip = queue.shift()
      if (!ip) break
      const rec = await nbnsQueryHost(ip, { isAborted })
      if (rec) results.push(rec)
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker())
  await Promise.all(workers)
  return results
}

// ─── 4d. DHCP lease file parsing ────────────────────────────────────────────
//
// THE most reliable name source for Android phones. When a phone joins a WiFi
// network, it sends its product name (e.g. "Poco X6 Pro", "SM-S901B", "iPhone")
// as DHCP option 12 (hostname) to the router. The router writes this into its
// lease file along with the assigned IP and the phone's MAC.
//
// Android phones do NOT advertise any standard mDNS service (the "_android._tcp"
// myth is just that — a myth). They don't run NetBIOS. They don't respond to
// reverse-DNS unless the router's DNS is configured to serve lease names. So
// the DHCP lease file is often the ONLY place a phone's real name is recorded.
//
// Common lease-file locations:
//   /tmp/dnsmasq.leases              — OpenWrt, dd-wrt, most consumer routers
//   /var/lib/misc/dnsmasq.leases     — Debian/Ubuntu dnsmasq
//   /var/db/dnsmasq.leases           — macOS / FreeBSD dnsmasq
//   /var/lib/dhcp/dhcpd.leases       — ISC dhcpd
//   /var/state/dhcp/dhcpd.leases     — older ISC dhcpd
//   /var/lib/NetworkManager/dnsmasq.leases — NetworkManager-managed dnsmasq
//
// dnsmasq format:  <expiry> <mac> <ip> <hostname> <client-id>
// dhcpd format:    lease <ip> { hardware ethernet <mac>; client-hostname "<hostname>"; ... }
//
// On the BLASTI server's host (Linux), we can read these files directly. On
// networks where the BLASTI server IS the router (OpenWrt), this is perfect.
// On networks where the BLASTI server is just another host, this will find
// nothing — but then the reverse-DNS / NetBIOS fallbacks still apply.

/** Common DHCP lease-file locations across Linux/macOS/router distros. */
const DHCP_LEASE_FILES = [
  '/tmp/dnsmasq.leases',
  '/var/lib/misc/dnsmasq.leases',
  '/var/db/dnsmasq.leases',
  '/var/lib/NetworkManager/dnsmasq.leases',
  '/var/lib/dhcp/dhcpd.leases',
  '/var/state/dhcp/dhcpd.leases',
  '/tmp/dhcp.leases',           // OpenWrt alternative
  '/var/dhcpd/dhcpd.leases',    // pfSense / OPNsense
  '/data/dhcp.leases',          // some embedded routers
]

/**
 * Parse a dnsmasq lease file line.
 * Format:  <expiry> <mac> <ip> <hostname> <client-id>
 * The hostname may be "*" if the client didn't send one.
 * Returns null for unparseable lines or "*" hostnames.
 */
function parseDnsmasqLeaseLine(line) {
  const parts = line.trim().split(/\s+/)
  if (parts.length < 4) return null
  const [, mac, ip, hostname] = parts
  if (!ip || !hostname || hostname === '*') return null
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ip)) return null
  return { ip, mac: mac !== '*' ? mac : undefined, hostname, source: 'dnsmasq' }
}

/**
 * Parse an ISC dhcpd lease file.
 * Extracts `lease <ip> { ... hardware ethernet <mac>; ... client-hostname "<name>"; ... }`
 * blocks. Returns one record per lease that has both an IP and a hostname.
 */
function parseDhcpdLeases(content) {
  const records = []
  const leaseRe = /lease\s+(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\s*\{([^}]*)\}/g
  let m
  while ((m = leaseRe.exec(content)) !== null) {
    const ip = m[1]
    const body = m[2]
    const macMatch = body.match(/hardware\s+ethernet\s+([0-9a-fA-F:]{17})/)
    const nameMatch = body.match(/client-hostname\s+"([^"]+)"/)
    if (nameMatch && nameMatch[1] && nameMatch[1] !== '*') {
      records.push({
        ip,
        mac: macMatch ? macMatch[1].toLowerCase() : undefined,
        hostname: nameMatch[1],
        source: 'dhcpd',
      })
    }
  }
  return records
}

/**
 * Read all available DHCP lease files and return parsed records.
 * Silently skips files that don't exist or aren't readable.
 * Deduplicates by IP (first file wins).
 */
async function readDhcpLeases(
  opts = {},
) {
  const isAborted = opts.isAborted ?? (() => false)
  const records = []
  const seenIps = new Set()

  for (const file of DHCP_LEASE_FILES) {
    if (isAborted()) break
    let content
    try {
      content = fs.readFileSync(file, 'utf8')
    } catch {
      continue // file doesn't exist or isn't readable — skip silently
    }
    if (file.includes('dhcpd')) {
      const parsed = parseDhcpdLeases(content)
      for (const rec of parsed) {
        if (!seenIps.has(rec.ip)) {
          seenIps.add(rec.ip)
          rec.source = `${rec.source}:${file}`
          records.push(rec)
        }
      }
    } else {
      // dnsmasq-style: one lease per line
      for (const line of content.split('\n')) {
        if (isAborted()) break
        const rec = parseDnsmasqLeaseLine(line)
        if (rec && !seenIps.has(rec.ip)) {
          seenIps.add(rec.ip)
          rec.source = `${rec.source}:${file}`
          records.push(rec)
        }
      }
    }
    // Stop early once we've found a file — most hosts only run one DHCP server.
    if (records.length > 0) break
  }

  return records
}

/**
 * Clean a DHCP hostname into a human-friendly device name.
 *   "Poco X6 Pro"      → "Poco X6 Pro"        (already clean)
 *   "SM-S901B"         → "Samsung SM-S901B"   (Samsung model code → vendor prefix)
 *   "iPhone"           → "iPhone"
 *   "android-abc123"   → "Android Device"    (generic Android hostname)
 *   "DESKTOP-ABC7"     → "DESKTOP-ABC7"      (Windows machine name, keep as-is)
 */
function cleanDhcpHostname(hostname) {
  if (!hostname) return undefined
  let cleaned = hostname.trim()
  if (!cleaned || cleaned === '*') return undefined
  // dnsmasq sometimes wraps hostnames in quotes
  cleaned = cleaned.replace(/^"+|"+$/g, '')
  // Generic "android-xxxxx" hostname → just say "Android Device"
  if (/^android-[a-f0-9]{4,}$/i.test(cleaned)) return 'Android Device'
  // Samsung model codes: SM-Gxxxx, SM-Sxxxx, SM-Exxxx, SM-Jxxxx, SM-Nxxxx, SM-Txxxx
  if (/^SM-[A-Z]\d{2,4}[A-Z]?$/i.test(cleaned)) return `Samsung ${cleaned}`
  // iPhone/iPad hostnames: "iPhone", "iPhone de X", "iPad"
  // Preserve the standard Apple capitalization (lowercase 'i', capital 'P')
  if (/^iphone$/i.test(cleaned)) return 'iPhone'
  if (/^ipad$/i.test(cleaned)) return 'iPad'
  return cleaned
}

// ─── 5. HTTP probe ──────────────────────────────────────────────────────────

/** Probe `http://ip:port/` and extract <title> + Server header. */
async function httpProbe(
  ip,
  port,
  opts = {},
) {
  const timeoutMs = opts.timeoutMs ?? HTTP_TIMEOUT_MS
  const isAborted = opts.isAborted ?? (() => false)
  if (isAborted()) return null

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(`http://${ip}:${port}/`, {
      signal: controller.signal,
      redirect: 'manual',
    })
    clearTimeout(timer)
    let title = ''
    let body = ''
    try {
      body = await res.text()
      const m = body.match(/<title[^>]*>(.*?)<\/title>/i)
      if (m) title = m[1].trim().slice(0, 200)
    } catch { /* ignore */ }
    return {
      title,
      server: res.headers.get('server') || '',
      status: res.status,
      body: body.slice(0, 4096),
    }
  } catch {
    clearTimeout(timer)
    return null
  }
}

// ─── 5a. TLS / HTTPS probe (0.6.75 speed pass) ────────────────────────

/**
 * Raw TLS handshake check. Establishes a TLS session and destroys it — no
 * HTTP request is sent. `rejectUnauthorized: false` is appropriate HERE ONLY:
 * discovery probes LAN devices that overwhelmingly present self-signed
 * certificates. Connections that carry credentials always validate certs.
 */
function tlsProbePort(
  ip,
  port,
  opts = {},
) {
  const timeoutMs = opts.timeoutMs ?? TLS_HANDSHAKE_TIMEOUT_MS
  const isAborted = opts.isAborted ?? (() => false)
  return new Promise((resolve) => {
    if (isAborted()) return resolve(false)
    let settled = false
    const socket = tls.connect({ host: ip, port, rejectUnauthorized: false })
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.destroy() } catch { /* already closed */ }
      resolve(result)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('secureConnect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.once('timeout', () => finish(false))
    socket.setTimeout(timeoutMs)
  })
}

/** Parse a raw HTTP response captured by httpsProbe into an HttpProbeResult. */
function parseRawHttpResponse(raw) {
  if (!raw) return null
  const headerEnd = raw.indexOf('\r\n\r\n')
  if (headerEnd < 0) return null
  const head = raw.slice(0, headerEnd)
  const body = raw.slice(headerEnd + 4)
  const statusLine = head.split('\r\n')[0] || ''
  const status = Number.parseInt(statusLine.split(' ')[1] || '0', 10) || 0
  let server = ''
  const serverMatch = head.match(/^server:\s*(.*)$/im)
  if (serverMatch) server = serverMatch[1].trim()
  let title = ''
  const titleMatch = body.match(/<title[^>]*>(.*?)<\/title>/i)
  if (titleMatch) title = titleMatch[1].trim().slice(0, 200)
  return { title, server, status, body: body.slice(0, 4096) }
}

/**
 * HTTPS probe: TLS handshake first (fast rejection of dead hosts), then a
 * minimal HTTP/1.1 GET written over the SAME socket to grab the status line,
 * Server header and <title> — one round trip, capped at RAW_RESPONSE_CAP
 * bytes. Staged timeouts: the TLS handshake and the response window are
 * independent, so a slow handshake never eats into the response budget.
 */
function httpsProbe(
  ip,
  port,
  opts = {},
) {
  const isAborted = opts.isAborted ?? (() => false)
  return new Promise((resolve) => {
    if (isAborted()) return resolve(null)
    let settled = false
    let buffer = ''
    let tlsTimer
    let respTimer
    const socket = tls.connect({ host: ip, port, rejectUnauthorized: false })
    const finish = (result) => {
      if (settled) return
      settled = true
      if (tlsTimer) clearTimeout(tlsTimer)
      if (respTimer) clearTimeout(respTimer)
      try { socket.destroy() } catch { /* already closed */ }
      resolve(result)
    }
    // Stage 1 — TLS handshake window (independent of the response window).
    tlsTimer = setTimeout(() => finish(null), TLS_HANDSHAKE_TIMEOUT_MS)
    socket.once('secureConnect', () => {
      if (settled) return
      if (tlsTimer) clearTimeout(tlsTimer)
      // Stage 2 — response window: minimal GET on the same socket.
      respTimer = setTimeout(() => finish(parseRawHttpResponse(buffer)), HTTPS_RESP_TIMEOUT_MS)
      try {
        socket.write(`GET / HTTP/1.1\r\nHost: ${ip}\r\nConnection: close\r\n\r\n`)
      } catch { finish(null); return }
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      if (buffer.length >= RAW_RESPONSE_CAP) finish(parseRawHttpResponse(buffer))
    })
    socket.once('error', () => finish(parseRawHttpResponse(buffer)))
    socket.once('close', () => finish(parseRawHttpResponse(buffer)))
    socket.once('timeout', () => finish(parseRawHttpResponse(buffer)))
    socket.setTimeout(HTTPS_RESP_TIMEOUT_MS)
  })
}

// ─── UPnP device description fetch ──────────────────────────────────────────

/** Fetch and parse the UPnP device description XML at `locationUrl` safely (LAN-only, no redirect, 64KB cap). */
async function fetchUpnpDescription(locationUrl, expectedIp) {
  let u
  try {
    u = new URL(locationUrl)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' || u.username || u.password) return null
  if (expectedIp && u.hostname !== expectedIp) return null
  const m = u.hostname.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (!m) return null
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null
  const [a, b] = octets
  const isPrivate = a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31)
  if (!isPrivate) return null

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2000)
  try {
    const res = await fetch(u.href, { signal: controller.signal, redirect: 'manual' })
    clearTimeout(timer)
    if (!res.ok) return null
    const xml = (await res.text()).slice(0, 65_536)
    return {
      friendlyName: extractXmlTag(xml, 'friendlyName'),
      manufacturer: extractXmlTag(xml, 'manufacturer'),
      modelName: extractXmlTag(xml, 'modelName'),
      deviceType: extractXmlTag(xml, 'deviceType'),
      modelDescription: extractXmlTag(xml, 'modelDescription'),
    }
  } catch {
    clearTimeout(timer)
    return null
  }
}

function extractXmlTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}[^>]*>(.*?)</${tag}>`, 'is'))
  return m ? m[1].trim().slice(0, 200) : undefined
}

// ─── 5b. Local USB / CUPS printers ──────────────────────────────────────────

/**
 * Enumerate local printers connected to this host that are NOT visible on the
 * network layer (USB, parallel-port, or only configured in CUPS). These are
 * invisible to ARP/ping/mDNS/SSDP/HTTP and require OS-specific probing.
 *
 * Strategy (each layer adds richer metadata; all are best-effort and silent):
 *   1. `lpstat -p -d -l`   — CUPS queue inventory (state + name + reason)
 *   2. `lpinfo -v`         — CUPS device URIs (ipp://, usb://, socket://...)
 *   3. `lsusb -v`          — USB device descriptors (vendor/product names)
 *   4. `/etc/cups/printers.conf` — fallback if lpstat unavailable
 *
 * Returns an empty array on platforms that have no CUPS / USB stack (Windows
 * without USBView, etc.).
 */
async function discoverLocalPrinters(
  opts = {},
) {
  const isAborted = opts.isAborted ?? (() => false)
  if (isAborted()) return []

  // Run all probes in parallel — each is fail-safe.
  const [cupsPrinters, cupsDeviceUris, usbDevices] = await Promise.all([
    queryCupsPrinters(isAborted),
    queryCupsDeviceUris(isAborted),
    queryUsbDevices(isAborted),
  ])

  // Merge: primary key = CUPS queue name → USB bus:device
  const byId = new Map()

  for (const cp of cupsPrinters) {
    byId.set(cp.id, cp)
  }

  // Enrich with CUPS device URIs (e.g. "usb://EPSON/L3250?serial=...")
  for (const uri of cupsDeviceUris) {
    if (uri.scheme === 'usb') {
      // Look for matching queue by name in URI; if not found, add as standalone
      const matchName = uri.uri.match(/printers\/([^/?]+)/)
      const name = matchName?.[1] || uri.deviceName
      const id = `local-cups:${name}`
      const existing = byId.get(id)
      if (existing) {
        existing.cupsUri = uri.uri
        if (!existing.manufacturer && uri.deviceName.includes('/')) {
          existing.manufacturer = uri.deviceName.split('/')[0]
          existing.model = uri.deviceName.split('/').slice(1).join('/')
        }
      } else {
        byId.set(id, {
          id,
          name: uri.deviceName.replace(/\?.*$/, ''),
          source: 'local',
          cupsUri: uri.uri,
          manufacturer: uri.deviceName.includes('/')
            ? uri.deviceName.split('/')[0]
            : undefined,
          model: uri.deviceName.includes('/')
            ? uri.deviceName.split('/').slice(1).join('/').replace(/\?.*$/, '')
            : uri.deviceName,
          connection: 'USB',
        })
      }
    }
  }

  // Merge in USB devices that look like printers (interface class 0x07)
  for (const usb of usbDevices) {
    if (!usb.isPrinter) {
      // Still consider devices from known printer vendors
      const vendorName = USB_VENDOR_IDS[usb.vendorId.toLowerCase()]
      if (!vendorName || !['HP', 'Epson', 'Canon', 'Brother', 'Star Micronics', 'Custom', 'SNBC'].includes(vendorName)) {
        continue
      }
    }
    const id = `local-usb:${usb.busDevice}`
    const existing = byId.get(id)
    if (existing) {
      existing.usbVendorId = usb.vendorId
      existing.usbProductId = usb.productId
      existing.usbBusDevice = usb.busDevice
      if (!existing.manufacturer) existing.manufacturer = usb.manufacturer || USB_VENDOR_IDS[usb.vendorId.toLowerCase()]
      if (!existing.model) existing.model = usb.productName
      if (!existing.connection) existing.connection = 'USB'
    } else {
      byId.set(id, {
        id,
        name: usb.productName || usb.manufacturer || `USB Printer ${usb.busDevice}`,
        source: 'usb',
        usbVendorId: usb.vendorId,
        usbProductId: usb.productId,
        usbBusDevice: usb.busDevice,
        manufacturer: usb.manufacturer || USB_VENDOR_IDS[usb.vendorId.toLowerCase()],
        model: usb.productName,
        connection: 'USB',
      })
    }
  }

  return Array.from(byId.values()).filter((p) => {
    // ── Hard filter: NEVER surface virtual / software print queues ──
    // "Adobe PDF", "Microsoft Print to PDF", "Fax", "OneNote", "CutePDF",
    // etc. are host-side spooler queues with no physical printer behind
    // them. They must never appear as discovered devices, regardless of
    // how they were detected (CUPS queue name, USB descriptor, etc.).
    if (isVirtualPrinterName(p.name) || isVirtualPrinterName(p.cupsName) || isVirtualPrinterName(p.model)) {
      return false
    }
    // Filter: keep anything that has a clear printer signal
    if (p.connection === 'USB' || p.cupsUri?.startsWith('usb://') || p.cupsUri?.startsWith('ipp://') || p.cupsName) {
      return true
    }
    // Otherwise must be from a known printer vendor
    const vendor = (p.manufacturer || '').toLowerCase()
    return ['hp', 'epson', 'canon', 'brother', 'star', 'custom', 'snbc', 'star micronics'].some((v) => vendor.includes(v))
  })
}

// ─── CUPS query: lpstat -p -d -l ────────────────────────────────────────────

async function queryCupsPrinters(isAborted) {
  if (isAborted()) return []
  // Try `lpstat -p` (works on Linux + macOS with CUPS)
  if (process.platform === 'win32') {
    // Windows: query WMI for printer objects via PowerShell
    return queryWindowsPrinters(isAborted)
  }
  return new Promise((resolve) => {
    const child = spawn('lpstat', ['-p', '-l'], { timeout: 4000 })
    let out = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.on('error', () => resolve([]))
    child.on('close', () => resolve(parseLpstat(out)))
  })
}

function parseLpstat(out) {
  const printers = []
  // Format: "printer <name> is idle.  enabled since <date>"
  //         "printer <name> now printing <job>.  enabled since <date>"
  //         "printer <name> disabled since <date> -"
  for (const line of out.split('\n')) {
    const m = line.match(/^printer\s+(\S+)\s+(is idle|now printing|disabled|is not ready)/i)
    if (m) {
      const name = m[1]
      // SKIP virtual / software print queues — "Adobe PDF", "Microsoft Print
      // to PDF", "Fax", etc. are NOT real hardware printers. They are host-side
      // spooler queues that show up in `lpstat -p` but have no physical device
      // behind them. Surfacing them as discovered printers is misleading (the
      // user sees "Adobe PDF" and thinks the scanner found their Canon).
      if (isVirtualPrinterName(name)) continue
      const stateRaw = m[2].toLowerCase()
      const state = stateRaw.includes('idle') ? 'idle'
        : stateRaw.includes('printing') ? 'printing'
        : 'stopped'
      printers.push({
        id: `local-cups:${name}`,
        name,
        source: 'local',
        cupsName: name,
        cupsState: state,
        connection: 'CUPS_LOCAL',
      })
    }
  }
  return printers
}

// ─── CUPS query: lpinfo -v ──────────────────────────────────────────────────

async function queryCupsDeviceUris(isAborted) {
  if (isAborted() || process.platform === 'win32') return []
  return new Promise((resolve) => {
    const child = spawn('lpinfo', ['-v'], { timeout: 4000 })
    let out = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.on('error', () => resolve([]))
    child.on('close', () => {
      const uris = []
      for (const line of out.split('\n')) {
        // Format: "network ipp://localhost/printers/EPSON_L3250"
        //         "direct usb://EPSON/L3250?serial=..."
        const m = line.match(/^(?:network|direct|file)\s+(\w+):\/\/(\S+)/)
        if (m) {
          const scheme = m[1]
          const rest = m[2]
          uris.push({
            scheme,
            uri: `${scheme}://${rest}`,
            deviceName: decodeURIComponent(rest).split('?')[0],
          })
        }
      }
      resolve(uris)
    })
  })
}

// ─── USB enumeration: lsusb ─────────────────────────────────────────────────

async function queryUsbDevices(isAborted) {
  if (isAborted()) return []
  // 0.6.101 — WINDOWS USB ENUMERATION: the old `return []` made every USB
  // printer without an OS print queue invisible on Windows (the only signal
  // left was `Get-Printer` spooler queues, which raw ESC/POS units skip).
  // `Get-PnpDevice` walks the PnP tree directly — a USB printer attached to
  // the PC shows up even with no driver/queue, so the beacon / /api/discover
  // report carries it and ANY branch device can discover it.
  if (process.platform === 'win32') return queryWindowsUsbPrinters(isAborted)
  // On Linux: `lsusb` (or `lsusb -v` for verbose)
  // On macOS: `system_profiler SPUSBDataType` (XML)
  if (process.platform === 'darwin') {
    return queryMacUsbDevices(isAborted)
  }
  return new Promise((resolve) => {
    // First try lsusb (no verbose — fast, lists all devices)
    const child = spawn('lsusb', [], { timeout: 4000 })
    let out = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.on('error', () => resolve([]))
    child.on('close', () => resolve(parseLsusb(out)))
  })
}

/**
 * 0.6.101 — Windows PnP enumeration (USB printers).
 * Uses `Get-PnpDevice -PresentOnly` filtered to USB instance ids, then keeps
 * entries whose FriendlyName / instance path looks printer-ish (known vendor
 * ids, USBPRINT, or printer keywords). Output shape matches parseLsusb.
 */
function queryWindowsUsbPrinters(isAborted) {
  return new Promise((resolve) => {
    if (isAborted()) return resolve([])
    const ps = [
      '$ErrorActionPreference=\'SilentlyContinue\'',
      'Get-PnpDevice -PresentOnly |',
      'Where-Object { $_.InstanceId -like \'USB\\*\' } |',
      'Select-Object -First 200 -Property FriendlyName,InstanceId |',
      'ConvertTo-Json -Compress -Depth 2',
    ].join('; ')
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 8000 })
    let out = ''
    let done = false
    const finish = (val) => { if (!done) { done = true; resolve(val) } }
    child.stdout.on('data', (d) => { out += d.toString() })
    child.on('error', () => finish([]))
    child.on('close', () => {
      if (isAborted()) return finish([])
      const devices = []
      try {
        let entries = []
        const parsed = JSON.parse(out)
        entries = Array.isArray(parsed) ? parsed : (parsed && parsed.FriendlyName ? [parsed] : [])
        const knownPrinterVendors = ['03f0', '04b8', '04a9', '04f9', '0519', '0dd4', '154f']
        for (const e of entries) {
          if (!e || typeof e !== 'object') continue
          const name = typeof e.FriendlyName === 'string' ? e.FriendlyName.trim() : ''
          const instanceId = typeof e.InstanceId === 'string' ? e.InstanceId : ''
          if (!name && !instanceId) continue
          const vidMatch = instanceId.match(/VID_([0-9A-Fa-f]{4})/)
          const pidMatch = instanceId.match(/PID_([0-9A-Fa-f]{4})/)
          const vendorId = vidMatch ? vidMatch[1].toLowerCase() : undefined
          const productId = pidMatch ? pidMatch[1].toLowerCase() : undefined
          const isPrinter = (vendorId && knownPrinterVendors.includes(vendorId)) ||
            /USBPRINT|printer|print|laserjet|deskjet|inkjet|thermal|pos-?80|esc-?pos|receipt/i.test(name + ' ' + instanceId)
          if (!isPrinter) continue
          devices.push({
            busDevice: instanceId.slice(0, 80),
            vendorId: vendorId || undefined,
            productId: productId || undefined,
            manufacturer: undefined,
            productName: name || instanceId,
            isPrinter: true,
          })
        }
      } catch { /* malformed JSON / PS unavailable — no devices */ }
      finish(devices)
    })
  })
}

function parseLsusb(out) {
  const devices = []
  // Format: "Bus 001 Device 003: ID 04b8:0202 Seiko Epson Corp. L3250 Series"
  for (const line of out.split('\n')) {
    const m = line.match(/Bus\s+(\d+)\s+Device\s+(\d+):\s+ID\s+([0-9a-fA-F]{4}):([0-9a-fA-F]{4})\s*(.*)/)
    if (m) {
      const bus = m[1].padStart(3, '0')
      const dev = m[2].padStart(3, '0')
      const vendorId = m[3].toLowerCase()
      const productId = m[4].toLowerCase()
      const desc = m[5].trim()
      // Split manufacturer from product name on first space
      let manufacturer
      let productName
      if (desc) {
        const spaceIdx = desc.indexOf(' ')
        if (spaceIdx > 0 && spaceIdx < desc.length - 1) {
          // Heuristic: common manufacturer tokens include "Corp.", "Inc.", "Ltd."
          if (/Corp\.?|Inc\.?|Ltd\.?|Co\.|LLC/i.test(desc.slice(0, spaceIdx + 10))) {
            const endCorp = desc.indexOf(' ', spaceIdx + 1)
            if (endCorp > 0) {
              manufacturer = desc.slice(0, endCorp)
              productName = desc.slice(endCorp + 1)
            } else {
              manufacturer = desc
            }
          } else {
            manufacturer = desc.slice(0, spaceIdx)
            productName = desc.slice(spaceIdx + 1)
          }
        } else {
          productName = desc
        }
      }
      // Heuristic: known printer vendors OR "printer" in description
      const knownPrinterVendors = ['03f0', '04b8', '04a9', '04f9', '0519', '0dd4', '154f']
      const isPrinter = knownPrinterVendors.includes(vendorId) ||
        /printer|laserjet|jetdirect|inkjet/i.test(desc)
      devices.push({
        busDevice: `${bus}:${dev}`,
        vendorId,
        productId,
        manufacturer,
        productName,
        isPrinter,
      })
    }
  }
  return devices
}

async function queryMacUsbDevices(isAborted) {
  if (isAborted()) return []
  return new Promise((resolve) => {
    const child = spawn('system_profiler', ['SPUSBDataType', '-xml'], { timeout: 5000 })
    let out = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.on('error', () => resolve([]))
    child.on('close', () => resolve(parseMacUsbXml(out)))
  })
}

function parseMacUsbXml(xml) {
  const devices = []
  // Minimal plist XML extraction — avoid pulling in a plist parser dependency
  const items = xml.split('<dict>')
  for (const item of items) {
    const vid = item.match(/<key>vendor_id<\/key>\s*<integer>(\d+)<\/integer>/)?.[1]
    const pid = item.match(/<key>product_id<\/key>\s*<integer>(\d+)<\/integer>/)?.[1]
    const name = item.match(/<key>_name<\/key>\s*<string>([^<]+)<\/string>/)?.[1]
    const mfg = item.match(/<key>manufacturer<\/key>\s*<string>([^<]+)<\/string>/)?.[1]
    if (vid && pid) {
      const vendorId = parseInt(vid, 10).toString(16).padStart(4, '0').toLowerCase()
      const productId = parseInt(pid, 10).toString(16).padStart(4, '0').toLowerCase()
      const knownPrinterVendors = ['03f0', '04b8', '04a9', '04f9', '0519', '0dd4', '154f']
      const isPrinter = knownPrinterVendors.includes(vendorId) ||
        /printer|laserjet|jetdirect|inkjet/i.test(name || '')
      devices.push({
        busDevice: `mac:${vendorId}:${productId}`,
        vendorId,
        productId,
        manufacturer: mfg,
        productName: name,
        isPrinter,
      })
    }
  }
  return devices
}

/**
 * Convert a Windows `PrinterStatus` value (which arrives as a NUMBER via
 * `Get-Printer | ConvertTo-Json`, NOT as text) into a human-readable state
 * string that matches the CUPS vocabulary the rest of the scanner uses.
 *
 * Two enum mappings exist in Windows — we handle both defensively:
 *
 *   MSFT_Printer (Get-Printer, modern):
 *     0 = Unknown, 1 = Other, 2 = Idle, 3 = Printing,
 *     4 = WarmingUp, 5 = StoppedPrinting, 6 = Offline
 *
 *   Win32_Printer (WMI, legacy — off-by-one):
 *     1 = Other, 2 = Unknown, 3 = Idle, 4 = Printing,
 *     5 = WarmingUp, 6 = StoppedPrinting, 7 = Offline
 *
 * Before this fix, the scanner stored the raw number (e.g. "0") as
 * `cupsState`, which the frontend rendered as a red "CUPS: 0" error badge.
 * Now the user sees "CUPS: idle" / "CUPS: printing" / "CUPS: offline" etc.
 */
function mapWindowsPrinterStatus(raw, workOffline) {
  // WorkOffline=true → printer is explicitly taken offline by the user
  if (workOffline === true) return 'offline'

  // Already a readable string (some PowerShell versions return text) → normalise
  if (typeof raw === 'string') {
    const lower = raw.toLowerCase().trim()
    if (/^(idle|normal|ready)$/.test(lower)) return 'idle'
    if (/^(printing|busy)$/.test(lower)) return 'printing'
    if (/^(stopped|stoppedprinting|error|paused|pause)$/.test(lower)) return 'stopped'
    if (/^(offline|workoffline)$/.test(lower)) return 'offline'
    if (/^(warm|warmingup|warming)/.test(lower)) return 'warming_up'
    if (/^(unknown|other)?$/.test(lower)) return 'unknown'
  }

  // Numeric enum (the common case from ConvertTo-Json) → map to text
  const n = typeof raw === 'number' ? raw : parseInt(String(raw ?? ''), 10)
  if (!Number.isNaN(n)) {
    // MSFT_Printer mapping
    switch (n) {
      case 0: return 'unknown'        // MSFT_Printer Unknown
      case 1: return 'other'          // MSFT_Printer Other (or Win32 Other)
      case 2: return 'idle'           // MSFT_Printer Idle (or Win32 Unknown → treat as idle)
      case 3: return 'printing'       // MSFT_Printer Printing (or Win32 Idle)
      case 4: return 'warming_up'     // MSFT_Printer WarmingUp (or Win32 Printing)
      case 5: return 'stopped'        // MSFT_Printer StoppedPrinting (or Win32 WarmingUp)
      case 6: return 'offline'        // MSFT_Printer Offline (or Win32 StoppedPrinting)
      case 7: return 'offline'        // Win32_Printer Offline
      default: return 'unknown'
    }
  }
  return 'unknown'
}

async function queryWindowsPrinters(_isAborted) {
  // PowerShell: Get-Printer with all the properties we need to build a rich
  // LocalPrinterRecord. `WorkOffline` lets us detect a printer the user has
  // manually taken offline (state shows as "offline" instead of "unknown").
  return new Promise((resolve) => {
    const ps = `Get-Printer | Select-Object Name, PortName, PrinterStatus, Type, WorkOffline, Shared, ShareName, DriverName | ConvertTo-Json`
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 5000 })
    let out = ''
    child.stdout.on('data', (d) => { out += d.toString() })
    child.on('error', () => resolve([]))
    child.on('close', () => {
      try {
        const data = JSON.parse(out)
        const arr = Array.isArray(data) ? data : (data ? [data] : [])
        const printers = arr.map((p) => ({
          id: `local-win:${p.Name}`,
          name: p.Name,
          source: 'local',
          cupsName: p.Name,
          cupsUri: p.PortName,
          // Convert the numeric PrinterStatus enum to readable text so the
          // frontend shows "CUPS: idle" instead of a red "CUPS: 0" error.
          cupsState: mapWindowsPrinterStatus(p.PrinterStatus, p.WorkOffline),
          // USB001 / USB002 / LPT1 → USB; everything else → CUPS_LOCAL
          connection: (p.Type === 'Local' || /^USB\d/i.test(String(p.PortName || '')))
            ? 'USB'
            : 'CUPS_LOCAL',
        }))
        resolve(printers)
      } catch {
        resolve([])
      }
    })
  })
}

// ─── Name-quality scoring + virtual-printer detection ───────────────────────
//
// These helpers solve two related problems:
//   1. A device discovered first by the HTTP probe may pick up a misleading
//      <title> (e.g. "Adobe PDF" served by the host's CUPS web admin on :631).
//      When mDNS / SSDP later identifies the real device (e.g. "Canon TS3400"),
//      we need to know that "Canon TS3400" is a *better* name than "Adobe PDF"
//      so we replace it.
//   2. Bare ARP entries start with placeholder names like "Device @ 192.168.1.5".
//      Any real advertised name should beat that placeholder.
//
// `nameQuality()` scores a name string on a 0-100 scale so the upsert merge
// logic can always keep the richest, most authoritative name.

/** Host-side virtual / software printer queue names. These are NOT real
 *  network printers — they're print queues configured on a desktop CUPS /
 *  Windows spooler. Their HTTP/mDNS titles must never be used as the device
 *  name when a real hardware signal (MAC OUI vendor, UPnP manufacturer) is
 *  available. */
const VIRTUAL_PRINTER_NAMES = new Set([
  'adobe pdf', 'adobe pdf converter', 'adobe pdf printer',
  'microsoft print to pdf', 'microsoft xps document writer', 'microsoft print to pdf converter',
  'onenote', 'onenote (desktop)', 'onenote 2016', 'onenote printer',
  'fax', 'windows fax and scan', 'microsoft fax',
  'cutepdf writer', 'cutepdf',
  'dopdf', 'dopdf7', 'dopdf8', 'dopdf9', 'dopdf10', 'dopdf11',
  'pdf24', 'pdf24 printer', 'pdf24 creator',
  'nova pdf', 'novapdf', 'novapdf printer',
  'freepdf', 'free pdf', 'free pdf creator',
  'pdfcreator', 'pdfcreator printer',
  'bullzip pdf printer', 'bullzip pdf',
  'primopdf', 'primo pdf',
  'snagit printer', 'snaggit printer',
  'quicktime pdf',
  'nitro pdf creator',
  'wondershare pdf element',
  'pdf995', 'pdf995 printer',
])

// 0.6.123 — KEYWORD patterns for the virtual queues the exact-match set misses.
// Field fault 2026-11-25 ("discovery shows three results for printers: Send To
// OneNote 16, OneNote for Windows 10, Canon G2010 series"): Windows names its
// OneNote spooler queues "Send To OneNote 16" and "OneNote for Windows 10" —
// neither equals any set entry, so both leaked into the discovered-printer
// list and the manager could mistake a software queue for the real Canon.
// A queue whose name CONTAINS one of these tokens is a host-side artifact:
//   • onenote   — every OneNote variant ("Send To OneNote 16", …)
//   • print to pdf / \bpdf\b — PDF writers (Adobe/CutePDF/PDF24/nitro…)
//   • xps       — Microsoft XPS Document Writer variants
//   • document writer — same family
//   • \bfax\b   — fax queues (never a receipt target; safe on word boundary)
const VIRTUAL_PRINTER_PATTERNS = [
  /\bonenote\b/i,
  /print\s+to\s+pdf/i,
  /\bpdf\b/i,
  /\bxps\b/i,
  /document\s+writer/i,
  /\bfax\b/i,
]

/** Vendor tokens used by `nameQuality()` to recognise self-advertised names
 *  that include a real vendor + model (e.g. "Canon TS3400 series"). */
const VENDOR_TOKENS = [
  'canon', 'epson', 'hp', 'hewlett', 'brother', 'samsung', 'lg',
  'xiaomi', 'apple', 'google', 'sony', 'tp-link', 'tp link', 'tplink',
  'netgear', 'd-link', 'dlink', 'linksys', 'mikrotik', 'raspberry',
  'oppo', 'huawei', 'honor', 'roku', 'poco', 'redmi', 'realme',
  'pixma', 'laserjet', 'officejet', 'deskjet', 'workforce', 'jetdirect',
  'chromecast', 'echo', 'alexa', 'nest', 'hue', 'tuya', 'shelly',
  'bravia', 'galaxy', 'iphone', 'ipad', 'macbook', 'imac',
]

/** MAC OUI prefixes for known printer vendors — used to confirm that a
 *  device is a real hardware printer (not a host running CUPS). */
const PRINTER_MAC_OUI_PREFIXES = [
  '00:1b:a9', 'ac:18:26',     // Epson
  'a0:48:1c', 'e4:75:a8', '94:57:a5', '54:bf:64',  // HP
  '00:1e:8f', '68:a0:3e', '00:00:48', '00:80:92', '00:a0:b8',
  '18:0e:1a', '28:0e:1a', '3c:3a:73', '54:04:9f', '5c:61:99',
  '9c:28:40', 'ac:3c:0b',     // Canon (expanded)
  '00:80:77', 'c4:30:18',     // Brother
  '00:40:db',                 // Lexmark
  '00:1e:68',                 // Konica Minolta
  '00:00:74',                 // Ricoh
  '00:1c:c2',                 // Sharp
  '00:00:aa',                 // Xerox
]

/** Returns true if the MAC belongs to a known printer vendor. */
function isPrinterMacVendor(mac) {
  if (!mac) return false
  const normalized = mac.toLowerCase().replace(/[^0-9a-f]/g, '')
  if (normalized.length < 6) return false
  const oui = `${normalized.slice(0,2)}:${normalized.slice(2,4)}:${normalized.slice(4,6)}`
  return PRINTER_MAC_OUI_PREFIXES.includes(oui)
}

/** Returns true if `name` is a known virtual / software printer queue name.
 * 0.6.123 — exact set match FIRST, then the keyword patterns (a queue whose
 * name CONTAINS "onenote" / "pdf" / "xps" / "fax" … is a host-side artifact:
 * "Send To OneNote 16" and "OneNote for Windows 10" never matched the old
 * exact-only set and leaked into the discovered-printer list). */
function isVirtualPrinterName(name) {
  if (!name) return false
  const lower = name.toLowerCase().trim()
  if (VIRTUAL_PRINTER_NAMES.has(lower)) return true
  for (const re of VIRTUAL_PRINTER_PATTERNS) {
    if (re.test(lower)) return true
  }
  // Also catch "Adobe PDF (Copy 1)" style variants
  const base = lower.replace(/\s+\(.*\)$/, '').replace(/\s+copy\s*\d+$/, '')
  return VIRTUAL_PRINTER_NAMES.has(base)
}

/**
 * Score how "rich" / trustworthy a device name is on a 0-100 scale.
 * Higher = better. Used by upsertDevice() to decide whether a newly
 * fingerprinted name should replace the existing one.
 *
 *   100  vendor + model (e.g. "Canon TS3400 series")
 *   90   model-like name with digits (e.g. "Poco X6 Pro", "L3250 Series")
 *   85   multi-word self-advertised name (e.g. "Living Room TV")
 *   70   single-word recognisable name (e.g. "Roku", "Chromecast")
 *   60   vendor + type label (e.g. "Xiaomi Phone", "Apple TV")
 *   50   generic HTTP title / server header (non-virtual-printer)
 *   40   short / unclear string
 *   25   generic type-label placeholder without IP
 *   20   placeholder with IP (e.g. "Device @ 192.168.1.5")
 *   10   very generic single word ("unknown", "device")
 *    0   empty / virtual-printer name (NEVER use as device name)
 */
function nameQuality(name) {
  if (!name) return 0
  const trimmed = name.trim()
  if (!trimmed) return 0
  const lower = trimmed.toLowerCase()

  // Virtual / software printer queue names — host-side artifacts (Adobe PDF,
  // Microsoft Print to PDF, etc.). These must NEVER win over any real name,
  // including IP-based placeholders. Score 0 so they're always replaced.
  if (isVirtualPrinterName(trimmed)) return 0

  // Generic placeholder with IP address — lowest meaningful tier
  if (/^(device|phone|tv|printer|router|iot|kiosk|computer|cast device|smart tv|upnp device|http|blasti|usb printer|network device)\s+@\s+\d+\.\d+\.\d+\.\d+/.test(lower)) {
    return 20
  }
  // Generic type-label placeholders without IP (e.g. "Printer @ 192.168...")
  if (/^(printer|phone|tv|router|iot|kiosk|computer|cast device|smart tv)\s+@\s+/.test(lower)) {
    return 25
  }

  // Very generic single-word names
  if (['unknown', 'device', 'printer', 'tv', 'phone', 'router', 'kiosk'].includes(lower)) {
    return 10
  }

  // Self-advertised names with vendor + model (e.g. "Canon TS3400 series")
  const hasVendor = VENDOR_TOKENS.some((v) => {
    const pattern = v.replace(/[- ]/g, '[-\\s]?')
    return new RegExp(`\\b${pattern}\\b`, 'i').test(trimmed)
  })
  // "has digits" — model numbers almost always contain digits (TS3400, X6,
  // L3250, 9100). Using /\d/ instead of a stricter model regex so we catch
  // short model codes like "X6" that single-letter + single-digit tokens
  // produce.
  const hasDigits = /\d/.test(trimmed)
  if (hasVendor && hasDigits) return 100

  // Pure model/product name (no vendor but has digits) — likely a real device model
  if (hasDigits && trimmed.length >= 4) return 90

  // Multi-word self-advertised name (e.g. "Living Room TV", "Xiaomi Phone")
  if (trimmed.split(/\s+/).length >= 2 && trimmed.length >= 4) return 85

  // Single-word but recognisable — could be a real device
  if (trimmed.length >= 4) return 70

  // Short / unclear
  return 40
}

/**
 * Clean an mDNS instance / SRV target name by stripping DNS service-type
 * suffixes and trailing ".local". Examples:
 *   "Poco X6 Pro._android._tcp.local"  → "Poco X6 Pro"
 *   "Canon TS3400._ipp._tcp.local"     → "Canon TS3400"
 *   "Pocos-MacBook.local"              → "Pocos-MacBook"
 */
function cleanMdnsName(name) {
  if (!name) return undefined
  let cleaned = name.trim()
  if (!cleaned) return undefined
  // Strip "._<service>._tcp.local" / "._<service>._udp.local" suffix
  cleaned = cleaned.replace(/\._[a-z0-9-]+\._(?:tcp|udp)\.local\.?$/i, '')
  // Strip trailing ".local"
  cleaned = cleaned.replace(/\.local\.?$/i, '')
  // Strip "_services._dns-sd._udp" enumeration artifacts
  cleaned = cleaned.replace(/^_services\._dns-sd\._(?:tcp|udp)$/i, '')
  cleaned = cleaned.trim()
  return cleaned || undefined
}

// ─── 6. Fingerprinting ──────────────────────────────────────────────────────

/**
 * Categorise a discovered device based on all signals collected about it.
 *
 * Naming philosophy:
 *   - Self-advertised names (UPnP friendlyName, mDNS instance name, USB product
 *     name) are the most authoritative — the device names itself.
 *   - Manufacturer + model from UPnP description XML is the next best thing.
 *   - MAC OUI vendor lookup gives a vendor + type hint for bare ARP entries.
 *   - HTTP <title> is the LEAST reliable — a CUPS server on :631 may serve the
 *     host's default print queue name (e.g. "Adobe PDF"), which has nothing to
 *     do with the device's real identity. We refuse to use HTTP titles that
 *     match known virtual-printer names.
 *   - Generic placeholders ("Device @ 192.168.1.5") are only used as a last
 *     resort and are always overwritten by any richer name.
 *
 * Heuristics (checked in priority order):
 *   1. USB / CUPS local printer probe           → LOCAL / PRINTER
 *   2. "blasti" in any title/server             → BLASTI / APP
 *   3. UPnP printer device type / keywords      → UPNP / PRINTER
 *   4. UPnP MediaRenderer / DMP / TV keywords   → UPNP / TV
 *   5. UPnP InternetGatewayDevice               → UPNP / ROUTER
 *   6. mDNS _ipp/_ipps/_printer/_pdl OR port 9100 (STRONG printer signals)
 *      → NETWORK / PRINTER  (port 631 alone is NOT enough — every CUPS host
 *      exposes a queue there)
 *   7. HTTP port 8001/9197/8060 + TV keywords   → NETWORK / TV
 *   8. mDNS _airplay / _googlecast / _raop      → NETWORK / TV
 *   9. mDNS _androidtvremote / "android tv"     → NETWORK / TV
 *  10. mDNS _android / _apple-mobdev2 / _companion-link → NETWORK / PHONE
 *  11. HTTP title / mDNS router keywords        → NETWORK / ROUTER
 *  12. mDNS _homekit / _hap / _mqtt / Tuya/etc  → NETWORK / IOT
 *  13. mDNS _smb / _ssh / _vnc / _rdp           → NETWORK / KIOSK  (desktop-like)
 *  14. MAC OUI vendor lookup                    → vendor + type hint
 *  15. HTTP title (non-virtual-printer)         → NETWORK / UNKNOWN
 *  16. otherwise                                → NETWORK / UNKNOWN
 *
 * `usbSource` is set when this fingerprint is for a USB / CUPS local printer
 * (not on the network) — the category becomes LOCAL with type PRINTER.
 */
// ─── 0.6.108 — TV BRAND VOCABULARY (Algerian market first) ──────────────
// USER REQUIREMENT: "TV discovery protocols must support the local Algerian
// brands like IRIS (اريس), Stream System (ستريم) and others." Most local
// sets are Android TV (Chromecast built-in) or DLNA-only Linux stacks — the
// protocol fixes (mDNS :5353 bind, query waves, TCP port tiers) are what
// actually REACH them; this table makes the RESULT read "IRIS TV" /
// "Stream System TV" instead of "Smart TV @ ip" and fills manufacturer.
const TV_BRANDS = [
  // Algerian / Maghreb market brands (0.8.00 expanded)
  'iris', 'stream system', 'stream tv', 'condor', 'brandt', 'geant', 'géant',
  'raylan', 'starsat', 'star sat', 'eniem', 'enie', 'cobra', 'ace',
  'thomson', 'nasco', 'histar', 'cemax', 'saturn', 'newstar',
  // Arabic localized names broadcast by Algerian Smart TVs
  'كوندور', 'ايريس', 'إيريس', 'براندت', 'جيون', 'ستارسات', 'انيام', 'إنيام',
  'ستريم', 'رايلان', 'كوبرا', 'ايس',
  // Global & OEM brands commonly sold locally
  'skyworth', 'haier', 'hisense', 'vidaa', 'tcl', 'vestel', 'telefunken',
  'samsung', 'lg', 'sony', 'bravia', 'philips', 'roku', 'panasonic', 'sharp',
  'vizio', 'firetv', 'schneider', 'polaroid', 'saba', 'logik', 'vitron', 'toshiba',
]
// Generic platform keywords — LOWER priority than real brands: a TV named
// "Condor Android TV" must read "Condor", not "Android TV".
const TV_PLATFORM_KEYWORDS = ['android tv', 'google tv', 'chromecast', 'xiaomi tv', 'mi tv', 'webos', 'tizen']

/** Display-casing exceptions (brands that read best in fixed casing). */
const TV_BRAND_DISPLAY = {
  iris: 'IRIS', tcl: 'TCL', saba: 'SABA', enie: 'Enie', eniem: 'ENIEM',
  geant: 'Géant', 'géant': 'Géant', starsat: 'StarSat', 'star sat': 'StarSat',
  brandt: 'Brandt', raylan: 'Raylan', cobra: 'Cobra', ace: 'ACE',
  vidaa: 'VIDAA', lg: 'LG', webos: 'webOS', tizen: 'Tizen', firetv: 'Fire TV',
  'android tv': 'Android TV', 'google tv': 'Google TV',
  'xiaomi tv': 'Xiaomi TV', 'mi tv': 'Mi TV', chromecast: 'Chromecast',
}

/** Match the LONGEST keyword of `list` in `text` (word boundaries for
 *  single words, substring for multi-word) — or null. */
function matchTvKeyword(list, s) {
  let best = null
  for (const kw of list) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = kw.includes(' ') ? new RegExp(escaped) : new RegExp(`\\b${escaped}\\b`)
    if (re.test(s) && (!best || kw.length > best.length)) best = kw
  }
  return best
}

/** Detect the TV brand from any combination of name signals. Real brands
 *  (Algerian market first) always beat generic platform keywords. */
function detectTvBrand(text) {
  const s = String(text || '').toLowerCase()
  if (!s) return undefined
  const kw = matchTvKeyword(TV_BRANDS, s) || matchTvKeyword(TV_PLATFORM_KEYWORDS, s)
  if (!kw) return undefined
  if (TV_BRAND_DISPLAY[kw]) return TV_BRAND_DISPLAY[kw]
  return kw
    .split(' ')
    .map((w) => (w.length <= 3 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1)))
    .join(' ')
}

/**
 * Signal-based device classification. Returns {category, type, name}.
 * `fingerprintDevice` wraps this with a confidence score (0-100).
 */
function classifyDeviceSignals(input) {
  // ── USB / CUPS local printer — never on the network ──
  if (input.usbSource) {
    const vendor = input.usbManufacturer || input.upnpManufacturer
    const model = input.usbProductName || input.upnpModelName
    const cups = input.cupsName
    let name
    if (vendor && model) name = `${vendor} ${model}`
    else if (model) name = model
    else if (cups && !isVirtualPrinterName(cups)) name = cups
    else if (vendor) name = `${vendor} Printer`
    else name = 'USB Printer'
    return { category: 'LOCAL', type: 'PRINTER', name }
  }

  // Build lowercased signal strings for keyword matching
  const signals = [
    input.httpTitle, input.httpServer,
    input.ssdpSt, input.ssdpServer,
    input.upnpManufacturer, input.upnpModelName,
    input.upnpFriendlyName, input.upnpDeviceType,
    input.mdnsService,
    input.reverseDnsName, input.netbiosName,
    input.dhcpHostname,
  ].filter(Boolean).map((s) => s.toLowerCase())
  const joined = signals.join(' ')

  // MAC vendor OUI lookup — strong hint for bare ARP entries
  const macInfo = lookupMacVendor(input.mac)

  // The "self-advertised name" — this is the device's own name for itself.
  // It may come from a UPnP friendlyName or an mDNS service instance name.
  // mDNS names often arrive with a service-type suffix (e.g.
  // "Poco X6 Pro._android._tcp.local") so we clean them first.
  const rawFriendlyName = input.upnpFriendlyName?.trim() || undefined
  const friendlyName = rawFriendlyName ? cleanMdnsName(rawFriendlyName) || rawFriendlyName : undefined

  // A safe version of friendlyName that skips virtual-printer names like
  // "Adobe PDF" (those are host CUPS queue names, not real device names).
  const safeFriendlyName = friendlyName && !isVirtualPrinterName(friendlyName) ? friendlyName : undefined

  // ── Secondary name sources (used when no mDNS/UPnP friendlyName) ──
  // Three name sources can rescue a phone/TV that didn't advertise via mDNS
  // or SSDP:
  //   1. DHCP-lease hostname (STRONGEST for phones — Android sends its
  //      product name as DHCP option 12)
  //   2. Reverse-DNS hostname (PTR record — the router's DNS resolver
  //      usually has a hostname for every DHCP lease)
  //   3. NetBIOS workstation name (Windows hosts, Samba servers, printers)
  //
  // DHCP hostname is the most reliable phone-name source on home networks
  // where the BLASTI server is also the router. Reverse-DNS is next. NetBIOS
  // is last (phones don't run NetBIOS).
  const cleanedDhcp = cleanDhcpHostname(input.dhcpHostname || null)
  const safeDhcpName = cleanedDhcp && !isVirtualPrinterName(cleanedDhcp) ? cleanedDhcp : undefined
  const cleanedReverseDns = cleanReverseDnsHostname(input.reverseDnsName || null)
  const safeReverseDnsName = cleanedReverseDns && !isVirtualPrinterName(cleanedReverseDns) ? cleanedReverseDns : undefined
  const cleanedNetbios = input.netbiosName?.trim()
  const safeNetbiosName = cleanedNetbios && !isVirtualPrinterName(cleanedNetbios) ? cleanedNetbios : undefined

  // Best available secondary name — used as a fallback before the
  // "Device @ IP" / "Printer @ IP" / "TV @ IP" placeholders.
  // Priority: DHCP hostname (phones) > reverse-DNS (router DNS) > NetBIOS.
  const bestSecondaryName = safeDhcpName || safeReverseDnsName || safeNetbiosName
  // 0.6.108 — brand hint from every name signal (Algerian brands first).
  const tvBrand = detectTvBrand([
    safeFriendlyName, bestSecondaryName,
    input.upnpModelName, input.upnpManufacturer,
    input.httpTitle, input.model,
  ].filter(Boolean).join(' ')) || undefined

  // Detect a randomized / locally-administered MAC. Since Android 10 and
  // iOS 14, phones randomize their WiFi MAC per network. This means the OUI
  // vendor table can't identify them — but the very presence of a randomized
  // MAC on a home WiFi network is a strong signal that the device is a phone
  // or tablet. We use this in the bare-ARP fallback below.
  const hasRandomizedMac = isRandomizedMac(input.mac)

  // ── Strong printer signals ──
  // Port 631 (IPP / CUPS web admin) alone is NOT a strong printer signal —
  // every desktop running CUPS exposes a queue on :631. We require:
  //   - mDNS _ipp / _ipps / _printer / _pdl-datastream service type, OR
  //   - Port 9100 (raw JetDirect — only real printers use this), OR
  //   - A known printer-vendor MAC OUI, OR
  //   - UPnP device-type or SSDP ST containing "printer"
  const mdnsServiceLower = (input.mdnsService || '').toLowerCase()
  const hasPrinterServiceMdns = ['_ipp', '_ipps', '_printer', '_pdl-datastream'].some(
    (s) => mdnsServiceLower.includes(s),
  )
  const hasPrinterPort = input.port === BLASTI_LAN_PORTS.PRINTER_JETDIRECT
  const hasPrinterMac = isPrinterMacVendor(input.mac)
  const hasPrinterUpnpSignal = !!(input.ssdpSt || input.upnpDeviceType) && /printer|jetdirect|laserjet|pixma|workforce|deskjet|officejet/.test(joined)
  const hasStrongPrinterSignal = hasPrinterServiceMdns || hasPrinterPort || hasPrinterMac || hasPrinterUpnpSignal

  // ── 1. BLASTI app detection ──
  // 0.6.78: the mDNS TXT record / /api/discover marker can distinguish the
  // app running in KIOSK mode from the desktop / counter-PC shell.
  // 0.6.92: the mobile app's UDP pairing beacon arrives with mode 'phone' —
  // classified as a PHONE device so the manager's card reads "BLASTI app".
  const isBlasti = joined.includes('blasti') || !!input.blastiMode
  if (isBlasti) {
    const kioskMode = input.blastiMode === 'kiosk' || /kiosk/i.test(joined)
    const phoneMode = input.blastiMode === 'phone'
    const name = safeFriendlyName || input.httpTitle || bestSecondaryName || `BLASTI @ ${input.ip}`
    return { category: 'BLASTI', type: kioskMode ? 'KIOSK' : phoneMode ? 'PHONE' : 'APP', name }
  }

  // ── 2. UPnP category (any SSDP response counts) ──
  if (input.ssdpSt || input.upnpDeviceType) {
    // Printer in UPnP
    if (hasPrinterUpnpSignal || /printer|jetdirect|laserjet|pixma|workforce|deskjet|officejet/.test(joined)) {
      const manufacturer = input.upnpManufacturer || macInfo.vendor
      const model = input.upnpModelName
      const name = safeFriendlyName
        || (manufacturer && model ? `${manufacturer} ${model}` : null)
        || model
        || (manufacturer ? `${manufacturer} Printer` : null)
        || bestSecondaryName
        || `Printer @ ${input.ip}`
      return { category: 'UPNP', type: 'PRINTER', name }
    }
    // TV detection within UPnP (0.8.00: includes all Algerian & global TV brands)
    const tvHints = ['tv', 'television', 'samsung', 'lg ', 'roku', 'chromecast', 'cast', 'dlna', 'media', 'renderer', 'bravia', 'sharp', 'android tv', 'google tv', 'vidaa', 'webos', 'tizen', 'hisense', 'tcl', 'philips', 'condor', 'iris', 'brandt', 'geant', 'géant', 'raylan', 'starsat', 'eniem', 'cobra', 'stream system']
    if (tvHints.some((h) => joined.includes(h))) {
      const detectedBrand = detectTvBrand(joined)
      const name = safeFriendlyName
        || input.upnpModelName
        || bestSecondaryName
        || (detectedBrand ? `${detectedBrand} TV` : (macInfo.vendor ? `${macInfo.vendor} TV` : `Smart TV @ ${input.ip}`))
      return { category: 'UPNP', type: 'TV', name, ...(detectedBrand ? { manufacturer: detectedBrand } : {}) }
    }
    // Router/gateway in UPnP
    const routerHints = ['router', 'modem', 'gateway', 'wanrouter', 'wlan', 'internetgatewaydevice']
    if (routerHints.some((h) => joined.includes(h))) {
      const name = safeFriendlyName
        || input.upnpModelName
        || bestSecondaryName
        || (macInfo.vendor ? `${macInfo.vendor} Router` : `Router @ ${input.ip}`)
      return { category: 'UPNP', type: 'ROUTER', name }
    }
    // Generic UPnP device — keep the self-advertised name if we have one
    if (safeFriendlyName) {
      return { category: 'UPNP', type: 'UNKNOWN', name: safeFriendlyName }
    }
    return { category: 'UPNP', type: 'UNKNOWN', name: bestSecondaryName || `UPnP device @ ${input.ip}` }
  }

  // ── 3. Network printer detection (requires STRONG signal) ──
  // Port 631 alone is NOT enough — every CUPS server exposes a queue there.
  // A "CUPS-only host" is a desktop computer that shares its print queue via
  // mDNS _ipp but has NO real printer hardware signals (no printer-vendor MAC,
  // no JetDirect port 9100, no UPnP printer device type). Such hosts must
  // ALWAYS be classified as KIOSK/Computer — never as PRINTER — regardless of
  // what name the queue advertises ("Adobe PDF", "DESKTOP-ABC", etc.).
  const isCupsOnlyHost = hasPrinterServiceMdns && !hasPrinterMac && !hasPrinterPort && !hasPrinterUpnpSignal
  if (hasStrongPrinterSignal && !isCupsOnlyHost) {
    const manufacturer = input.upnpManufacturer || macInfo.vendor
    const model = input.upnpModelName
    let name
    if (safeFriendlyName) {
      name = safeFriendlyName
    } else if (manufacturer && model) {
      name = `${manufacturer} ${model}`
    } else if (model) {
      name = model
    } else if (manufacturer) {
      name = `${manufacturer} Printer`
    } else if (bestSecondaryName) {
      name = bestSecondaryName
    } else {
      name = `Printer @ ${input.ip}`
    }
    return { category: 'NETWORK', type: 'PRINTER', name }
  }

  // ── 4. TV detection without UPnP (vendor HTTP ports or mDNS cast services) ──
  // TCP-sweep hint names (Roku/Chromecast/AirPlay confirmed by port connect)
  // take precedence over the generic "Smart TV @ IP" placeholder.
  const tcpServices = (input.tcpServices || []).map((s) => String(s).toLowerCase())
  const tcpHintName = tcpServices.includes('roku')
    ? 'Roku TV'
    : tcpServices.includes('googlecast')
      ? 'Chromecast/Android TV'
      : tcpServices.includes('airplay')
        ? (macInfo.vendor ? `${macInfo.vendor} AirPlay` : 'Apple TV/AirPlay')
        : undefined
  if (input.port === 8001 || input.port === 9197 || input.port === 8060) {
    const name = safeFriendlyName || input.httpTitle || bestSecondaryName || tcpHintName
      || (tvBrand ? `${tvBrand} TV` : undefined)
      || (macInfo.vendor ? `${macInfo.vendor} TV` : `Smart TV @ ${input.ip}`)
    return { category: 'NETWORK', type: 'TV', name, manufacturer: tvBrand }
  }
  // mDNS cast / media-renderer services → TV or streaming stick
  // 0.6.108 — `_androidtvremote(2)` joined the list (Android TV 11+ sets);
  // brand naming + manufacturer from TV_BRANDS (Algerian market first).
  if (
    joined.includes('airplay') ||
    joined.includes('googlecast') ||
    joined.includes('raop') ||
    joined.includes('_dial._tcp') ||
    joined.includes('_mediarenderer') ||
    joined.includes('_samsung._tcp') ||
    joined.includes('_lg_dial') ||
    joined.includes('_leap._tcp') ||
    joined.includes('_spotify-connect') ||
    joined.includes('_androidtvremote')
  ) {
    const name = safeFriendlyName || bestSecondaryName
      || (tvBrand ? `${tvBrand} TV` : undefined)
      || (macInfo.vendor ? `${macInfo.vendor} TV` : `Smart TV @ ${input.ip}`)
    return { category: 'NETWORK', type: 'TV', name, manufacturer: tvBrand }
  }
  // mDNS _androidtvremote → Android TV (kept for the Android TV naming)
  if (joined.includes('_androidtvremote') || joined.includes('android tv')) {
    const name = safeFriendlyName || bestSecondaryName || (tvBrand ? `${tvBrand} TV` : `Android TV @ ${input.ip}`)
    return { category: 'NETWORK', type: 'TV', name, manufacturer: tvBrand }
  }

  // ── 5. Phone detection — mDNS service types that phones advertise ──
  // Phones advertise their actual product name via mDNS (e.g. "Poco X6 Pro").
  // Prefer that over a generic "Vendor phone @ ip" placeholder.
  if (
    joined.includes('_android._tcp') ||
    joined.includes('_apple-mobdev2') ||
    joined.includes('_companion-link') ||
    joined.includes('_dacp') ||
    joined.includes('_touch-able') ||
    (joined.includes('_airplay') && joined.includes('iphone'))
  ) {
    if (safeFriendlyName) {
      return { category: 'NETWORK', type: 'PHONE', name: safeFriendlyName }
    }
    // Fall back to MAC vendor + "Phone" (no IP — cleaner)
    const vendor = macInfo.vendor
      || (joined.includes('apple') ? 'Apple'
        : joined.includes('samsung') ? 'Samsung'
          : (joined.includes('xiaomi') || joined.includes('poco') || joined.includes('redmi')) ? 'Xiaomi'
            : (joined.includes('huawei') || joined.includes('honor')) ? 'Huawei'
              : (joined.includes('oppo') || joined.includes('realme')) ? 'OPPO'
                : joined.includes('google') ? 'Google'
                  : undefined)
    const name = vendor ? `${vendor} Phone` : (bestSecondaryName || `Phone @ ${input.ip}`)
    return { category: 'NETWORK', type: 'PHONE', name }
  }

  // ── 6. Router / modem / gateway detection ──
  // Gateway heuristic: an IP ending in .1 on a /24 subnet is almost always
  // the network gateway/router, even if its HTTP title doesn't contain a
  // router keyword. This catches routers with generic web UIs (e.g. a page
  // titled just "Home" or with an empty <title>).
  const isGatewayIp = /\.1$/.test(input.ip)
  const routerHints = [
    'router', 'modem', 'gateway', 'wlan', 'ap ', 'access point',
    'thomson', 'technicolor', 'arris', 'tp-link', 'tp link', 'tplink',
    'netgear', 'd-link', 'dlink', 'linksys', 'asus router', 'mikrotik',
    'huawei router', 'fiber', 'fibre', 'ont',
  ]
  if (isGatewayIp || routerHints.some((h) => joined.includes(h))) {
    const httpTitleSafe = input.httpTitle && !isVirtualPrinterName(input.httpTitle) ? input.httpTitle : undefined
    const name = safeFriendlyName || httpTitleSafe || bestSecondaryName || (macInfo.vendor ? `${macInfo.vendor} Router` : `Router @ ${input.ip}`)
    return { category: 'NETWORK', type: 'ROUTER', name }
  }

  // ── 6b. TCP-connect sweep signals ('tcp-sweep' phase) ──
  // Raw TCP port hits classify hosts that drop ICMP and expose nothing on the
  // HTTP scan ports — Windows PCs above all. Ordered so the most specific
  // service wins: phone sync > cast targets > printer > Windows PC cluster.
  // Runs AFTER router detection so a gateway that happens to run SMB is still
  // a Router, not a "Windows PC".
  // (tcpServices is extracted in section 4 above.)
  if (tcpServices.length > 0) {
    if (tcpServices.includes('ios-sync')) {
      const name = safeFriendlyName || bestSecondaryName || 'iPhone/iPad'
      return { category: 'NETWORK', type: 'PHONE', name }
    }
    if (tcpServices.includes('airplay')) {
      const name = safeFriendlyName || bestSecondaryName || (macInfo.vendor ? `${macInfo.vendor} AirPlay` : 'Apple TV/AirPlay')
      return { category: 'NETWORK', type: 'TV', name }
    }
    if (tcpServices.includes('googlecast')) {
      const name = safeFriendlyName || bestSecondaryName || 'Chromecast/Android TV'
      return { category: 'NETWORK', type: 'TV', name }
    }
    if (tcpServices.includes('roku')) {
      const name = safeFriendlyName || bestSecondaryName || 'Roku TV'
      return { category: 'NETWORK', type: 'TV', name }
    }
    // 0.6.108 — Android TV / Samsung / Philips TCP hallmarks. IRIS, Stream
    // System and Condor sets ship Android TV / Amlogic stacks whose remote
    // and ADB ports are frequently the ONLY open evidence they expose.
    if (tcpServices.includes('androidtvremote') || tcpServices.includes('androidtv') || tcpServices.includes('adb')) {
      const name = safeFriendlyName || bestSecondaryName || (tvBrand ? `${tvBrand} TV` : 'Android TV')
      return { category: 'NETWORK', type: 'TV', name, manufacturer: tvBrand }
    }
    if (tcpServices.includes('samsung-tv')) {
      const name = safeFriendlyName || bestSecondaryName || (tvBrand ? `${tvBrand} TV` : 'Samsung TV')
      return { category: 'NETWORK', type: 'TV', name, manufacturer: tvBrand || 'Samsung' }
    }
    if (tcpServices.includes('philips-tv')) {
      const name = safeFriendlyName || bestSecondaryName || (tvBrand ? `${tvBrand} TV` : 'Philips TV')
      return { category: 'NETWORK', type: 'TV', name, manufacturer: tvBrand || 'Philips' }
    }
    if (tcpServices.includes('jetdirect')) {
      const name = safeFriendlyName || bestSecondaryName || (macInfo.vendor ? `${macInfo.vendor} Printer` : 'Network Printer')
      return { category: 'NETWORK', type: 'PRINTER', name }
    }
    if (tcpServices.includes('smb') || tcpServices.includes('rdp') || tcpServices.includes('wsd')) {
      // Windows hallmarks: SMB 445 / RDP 3389 / WSD 5357 → a Windows PC.
      // 0.6.78: typed as 'PC' (the Device Manager shows a Laptop chip) —
      // the old 'KIOSK' label confused real kiosks with ordinary computers.
      const name = safeFriendlyName || bestSecondaryName
        || (tcpServices.includes('rdp') ? 'Windows PC/Server'
          : tcpServices.includes('smb') ? 'Windows PC'
            : 'Windows Device')
      return { category: 'NETWORK', type: 'PC', name }
    }
    // 'http-alt' hits alone carry no classification — fall through so generic
    // HTTP / vendor logic still applies (the device was still registered).
  }

  // ── 7. IoT detection — HomeKit, HAP, MQTT, etc. ──
  if (
    joined.includes('_homekit') ||
    joined.includes('_hap._tcp') ||
    joined.includes('_mqtt') ||
    joined.includes('_sleep-proxy') ||
    joined.includes('tuya') ||
    joined.includes('shelly') ||
    joined.includes('espressif') ||
    joined.includes('xiaomi smart') ||
    joined.includes('sonoff')
  ) {
    const httpTitleSafe = input.httpTitle && !isVirtualPrinterName(input.httpTitle) ? input.httpTitle : undefined
    const name = safeFriendlyName || httpTitleSafe || bestSecondaryName || (macInfo.vendor ? `${macInfo.vendor} IoT` : `IoT device @ ${input.ip}`)
    return { category: 'NETWORK', type: 'IOT', name }
  }

  // ── 8. PC / desktop detection — SMB, SSH, VNC, RDP, workstation, WSD ──
  // Also catch a CUPS-only host (mDNS _ipp but no printer-vendor MAC and no
  // real printer model) — that's a desktop sharing a print queue, not a
  // dedicated network printer. Label it as a Computer/PC.
  // (isCupsOnlyHost is defined above in the printer-detection section.)
  if (
    joined.includes('_smb._tcp') ||
    joined.includes('_ssh._tcp') ||
    joined.includes('_vnc._tcp') ||
    joined.includes('_rdp._tcp') ||
    joined.includes('_workstation._tcp') ||
    joined.includes('_sftp-ssh._tcp') ||
    input.wsdType === 'PC' ||
    isCupsOnlyHost
  ) {
    const httpTitleSafe = input.httpTitle && !isVirtualPrinterName(input.httpTitle) ? input.httpTitle : undefined
    // For CUPS-only hosts, prefer the hostname/MAC-vendor name — NEVER use
    // the virtual-printer queue name ("Adobe PDF") as the device name.
    const name = safeFriendlyName || bestSecondaryName || httpTitleSafe || (macInfo.vendor ? `${macInfo.vendor} Computer` : `Computer @ ${input.ip}`)
    return { category: 'NETWORK', type: 'PC', name }
  }

  // ── 8b. Hostname keyword heuristics (0.6.86) ──
  // Phones and PCs NAME themselves in DHCP option 12 / rDNS / NetBIOS even
  // when no mDNS/UPnP advertisement exists — the #1 reason bare office hosts
  // showed up as "IP only" in the Device Manager. DHCP hostname (Android
  // sends its product name) > reverse-DNS > NetBIOS (Windows).
  // Runs BEFORE the vendor-table fallbacks: a real hostname hint beats a
  // generic OUI guess, but after the port/service evidence above.
  {
    const hostHint = (bestSecondaryName || '').toLowerCase()
    if (hostHint) {
      const phoneRe = /\b(iphone|ipad|ipod|android|galaxy|pixel|redmi|poco|xiaomi|huawei|honor|oppo|vivo|realme|oneplus|nokia|motog|infinix|tecno|smartphone|mobile)\b/
      const pcRe = /\b(macbook|imac|mac-mini|macmini|desktop|laptop|notebook|thinkpad|ideapad|elitebook|probook|satellite|pc)\b/
      const printerRe = /\b(printer|laserjet|pixma|inkjet|deskjet|officejet|epson|brother|ricoh|kyocera|xerox)\b/
      if (printerRe.test(hostHint)) {
        return { category: 'NETWORK', type: 'PRINTER', name: bestSecondaryName }
      }
      if (phoneRe.test(hostHint)) {
        return { category: 'NETWORK', type: 'PHONE', name: bestSecondaryName }
      }
      if (pcRe.test(hostHint)) {
        return { category: 'NETWORK', type: 'PC', name: bestSecondaryName }
      }
    }
  }

  // ── 9. MAC OUI vendor hint — strong signal for bare ARP entries ──
  // If we have a reverse-DNS or NetBIOS hostname, prefer it over the
  // generic "Vendor Type" label — the hostname is the device's actual name.
  if (bestSecondaryName && macInfo.vendor && macInfo.type) {
    const typeLabel = macInfo.type.charAt(0) + macInfo.type.slice(1).toLowerCase()
    return {
      category: 'NETWORK',
      type: macInfo.type,
      name: bestSecondaryName,
      // macInfo.vendor/type still inform the type field; name = hostname
    }
  }
  if (macInfo.vendor && macInfo.type) {
    // Use "Vendor Type" (e.g. "Xiaomi Phone", "Canon Printer") — no IP
    const typeLabel = macInfo.type.charAt(0) + macInfo.type.slice(1).toLowerCase()
    return {
      category: 'NETWORK',
      type: macInfo.type,
      name: `${macInfo.vendor} ${typeLabel}`,
    }
  }
  if (bestSecondaryName) {
    // We have a hostname but no MAC vendor — still better than "Device @ IP"
    return {
      category: 'NETWORK',
      type: 'UNKNOWN',
      name: bestSecondaryName,
    }
  }
  if (macInfo.vendor) {
    // At least surface the vendor name even if type is unknown
    return {
      category: 'NETWORK',
      type: 'UNKNOWN',
      name: `${macInfo.vendor} Device`,
    }
  }

  // ── 10. Generic HTTP service (with a title that is NOT a virtual printer) ──
  const httpTitleSafe = input.httpTitle && !isVirtualPrinterName(input.httpTitle) ? input.httpTitle : undefined
  if (httpTitleSafe || input.httpServer) {
    // If the MAC is randomized, this is almost certainly a phone whose
    // embedded web server happens to serve a generic title (or a captive
    // portal). Classify it as a PHONE, not UNKNOWN.
    if (hasRandomizedMac) {
      return {
        category: 'NETWORK',
        type: 'PHONE',
        name: httpTitleSafe || 'Mobile Device',
      }
    }
    return {
      category: 'NETWORK',
      type: 'UNKNOWN',
      name: httpTitleSafe || input.httpServer || `HTTP @ ${input.ip}:${input.port}`,
    }
  }

  // ── 11. Bare ARP/ping entry ──
  // Last resort: no name, no vendor, no HTTP title.
  //
  // If the MAC is randomized (locally-administered bit set AND not in our
  // vendor table), the device is almost certainly a phone or tablet —
  // Android 10+ and iOS 14+ randomize WiFi MACs by default, and these are
  // by far the most common randomized-MAC devices on a home network. We
  // classify it as a PHONE rather than leaving it as "Device @ IP".
  if (hasRandomizedMac) {
    return {
      category: 'NETWORK',
      type: 'PHONE',
      name: bestSecondaryName || `Mobile Device @ ${input.ip}`,
    }
  }

  // 0.6.86 — ICMP TTL OS fingerprint (the classic passive technique):
  //   65-128 → Windows host (default TTL 128; Linux/BSD/Android/iOS ship 64)
  //   129-255 → network gear / Apple (TTL 255) — too ambiguous to type
  //   ≤64 with no other evidence stays UNKNOWN (could be phone/IoT/Linux PC)
  // Only applied when NO other signal exists — any richer evidence above
  // already classified the device.
  const pingTtl = Number(input.pingTtl)
  if (Number.isFinite(pingTtl) && pingTtl >= 65 && pingTtl <= 128) {
    return {
      category: 'NETWORK',
      type: 'PC',
      name: bestSecondaryName || `Computer @ ${input.ip}`,
    }
  }

  // If we have ANY secondary name (DHCP / rDNS / NetBIOS), surface it even
  // though we can't classify the device type — the name is still real.
  if (bestSecondaryName) {
    return {
      category: 'NETWORK',
      type: 'UNKNOWN',
      name: bestSecondaryName,
    }
  }

  // True last resort: an anonymous ICMP-responding host with no name, no
  // vendor, no HTTP. This is now rare with DHCP/rDNS/NBNS all running.
  return {
    category: 'NETWORK',
    type: 'UNKNOWN',
    name: `Device @ ${input.ip}`,
  }
}

/**
 * Confidence score (0-100) for a classification. The Device Manager shows
 * this as an identification-strength badge so users can tell a device that
 * announced itself (mDNS/UPnP/BLASTI) from one the scanner had to guess.
 */
function computeDeviceConfidence(input, cls) {
  const tcpServices = (input.tcpServices || []).map((s) => String(s).toLowerCase())
  let confidence = 20
  let identitySource = 'arp'
  if (input.usbSource) {
    confidence = 98; identitySource = 'usb'
  } else if (cls.category === 'BLASTI') {
    confidence = input.blastiMode ? 97 : 92; identitySource = 'blasti'
  } else if (cls.category === 'UPNP') {
    confidence = 85; identitySource = 'ssdp'
  } else if (input.mdnsService) {
    confidence = 88; identitySource = 'mdns'
  } else if (tcpServices.includes('jetdirect') || input.port === BLASTI_LAN_PORTS.PRINTER_JETDIRECT) {
    confidence = 90; identitySource = 'tcp'
  } else if (
    tcpServices.includes('samsung-tv') || tcpServices.includes('roku')
    || tcpServices.includes('googlecast') || tcpServices.includes('airplay')
    || input.port === 8001 || input.port === 8060 || input.port === 9197
  ) {
    // TV-identifying ports (Samsung 8001/9197, Roku ECP 8060) or cast services
    confidence = 82; identitySource = 'tcp'
  } else if (input.wsdType) {
    confidence = 82; identitySource = 'ws-discovery'
  } else if (tcpServices.length > 0) {
    confidence = 75; identitySource = 'tcp'
  } else if (cls.type === 'ROUTER') {
    confidence = 70; identitySource = 'http'
  } else if (input.httpTitle || input.httpServer) {
    confidence = 65; identitySource = 'http'
  } else if (cls.type !== 'UNKNOWN') {
    // Vendor OUI / secondary-name-only classifications
    confidence = 55; identitySource = 'oui'
  }
  // A real self-advertised or resolved name raises certainty
  if (input.friendlyName || input.reverseDnsName || input.netbiosName || input.dhcpHostname) {
    confidence = Math.min(99, confidence + 5)
  }
  // Unknown stays low no matter what
  if (cls.type === 'UNKNOWN') confidence = Math.min(confidence, 45)
  return { confidence, identitySource }
}

/**
 * Classify a device AND score how confident the classification is.
 * Returns {category, type, name, confidence, identitySource}.
 */
function fingerprintDevice(input) {
  const cls = classifyDeviceSignals(input)
  const { confidence, identitySource } = computeDeviceConfidence(input, cls)
  return { ...cls, confidence, identitySource }
}

// ─── 0.6.108 — mDNS SERVICE UNION ──────────────────────────────────────────

/**
 * mDNS services accumulate across merges (PTR/SRV/TXT/A records from the same
 * device arrive in separate packets). 'A'/'TXT'/'SRV' are raw record-kind
 * markers, not services — they never shadow a real `_service._proto.local`
 * name. Returns undefined when neither side carries a real service.
 */
function mergeMdnsServices(a, b) {
  const parts = new Set()
  for (const v of [a, b]) {
    const s = String(v || '').trim()
    if (!s) continue
    for (const part of s.split(',')) {
      const t = part.trim()
      if (t && t !== 'A' && t !== 'TXT' && t !== 'SRV') parts.add(t)
    }
  }
  return parts.size > 0 ? Array.from(parts).join(', ') : undefined
}

// ─── 0.6.99 — SIGNAL-BACKED DEVICE WHITELIST ─────────────────────────────────

/**
 * USER REQUIREMENT (0.6.99): "device manager discovery should discover ONLY
 * devices with the BLASTI app running on them (by responding to the app
 * signal) or TVs, printers and kiosk mode on the BLASTI app (responding to
 * the signal)".
 *
 * 1:1 CommonJS port of isSignalBackedDevice() in
 * apps/api/src/lib/discovery/scanner.ts. The scanner still fingerprints every
 * host (evidence feeds TVs and printers), but the manager listing keeps ONLY
 * devices that ANSWERED a discovery signal — BLASTI apps (UDP beacon, mDNS
 * `_blasti-*`, /api/discover probe, registry), TVs (cast mDNS/SSDP/TCP/HTTP)
 * and printers (IPP/JetDirect/WSD/SSDP/USB/HTTP). PCs, routers, IoT gadgets,
 * generic phones and UNKNOWN are NEVER listed.
 */
function isSignalBackedDevice(d) {
  if (!d) return false
  const type = String(d.type || '').toUpperCase()
  const cat = String(d.category || '').toUpperCase()
  const src = String(d.source || '')
  const caps = (Array.isArray(d.capabilities) ? d.capabilities : []).map((c) => String(c).toUpperCase())
  const tcp = (Array.isArray(d.tcpServices) ? d.tcpServices : []).map((s) => String(s).toLowerCase())
  const mdns = String(d.mdnsService || '').toLowerCase()
  const ssdpSt = String(d.ssdpSt || '').toLowerCase()

  // ── 1. The BLASTI app answered a BLASTI signal ──
  const blastiSignal =
    cat === 'BLASTI' ||
    src === 'udp-beacon' || src === 'live-beacon' || src === 'database' ||
    caps.includes('UDP_BEACON') ||
    (typeof d.blastiMode === 'string' && d.blastiMode.length > 0) ||
    /blasti/i.test(mdns) ||
    /blasti/i.test(String(d.httpServer || ''))
  if (blastiSignal) return true

  // ── 2. TVs / displays must have ANSWERED a TV discovery signal ──
  if (type === 'TV' || type === 'DISPLAY') {
    // 0.6.108 — `_philips` + `androidtvremote` patterns join the mdns set;
    // `androidtv` / `adb` / `philips-tv` join the TCP hallmarks (the open
    // evidence IRIS / Stream System / Condor sets actually expose).
    const mdnsHit = !!mdns && /googlecast|airplay|roku|_rimedia|_samsung|_tcl|_viera|_bravia|_webos|_androidtv|_firetv|_firestick|_dial|_philips|_tv\./.test(mdns)
    const ssdpHit = !!ssdpSt && /(media|avtransport|dial|screen|tv|display)/.test(ssdpSt)
    const tcpHit = tcp.some((s) => /googlecast|airplay|roku|samsung-tv|androidtv|philips-tv|adb/.test(s))
    // An HTTP response is also a signal (the TV answered our probe) — but an
    // OUI-only guess with zero responses never reaches the manager.
    const httpHit = !!(d.httpTitle || d.httpServer || d.httpUrl || d.ssdpLocation)
    const wsdHit = !!d.wsdType && /display|tv|media/i.test(String(d.wsdType))
    return Boolean(mdnsHit || ssdpHit || tcpHit || httpHit || wsdHit)
  }

  // ── 3. Printers must have ANSWERED a printer discovery signal ──
  if (type === 'PRINTER') {
    // 0.6.100 — CASCADE PERIPHERALS: a printer reported by a BLASTI host
    // (the host itself answered the BLASTI signal) inherits that trust —
    // this is how a USB printer plugged into ANOTHER branch PC becomes
    // discoverable from a scan launched on any other device.
    if (src === 'peripheral-report') return true
    const mdnsHit = !!mdns && /ipp|ipps|_printer|_pdl|_uscan|jetdirect|_printing/.test(mdns)
    const ssdpHit = !!ssdpSt && /print/.test(ssdpSt)
    const wsdHit = !!d.wsdType && /print/i.test(String(d.wsdType))
    const tcpHit = tcp.some((s) => /jetdirect|ipp|printer|pdl/.test(s))
    const usbHit =
      src === 'usb' || src === 'local' ||
      !!(d.cupsName || d.cupsUri || d.usbVendorId || d.usbProductId)
    const httpHit = /print|laserjet|deskjet|inkjet|thermal|epson|canon|brother|xerox|ricoh|lexmark|zebra|star\s*(tsp|sp)/i
      .test(String(d.httpTitle || '') + ' ' + String(d.manufacturer || ''))
    return Boolean(mdnsHit || ssdpHit || wsdHit || tcpHit || usbHit || httpHit)
  }

  // ── 4. Everything else is noise ──
  return false
}

// ─── Orchestrator ───────────────────────────────────────────────────────────

/**
 * Run a full multi-protocol scan across all `subnets`.
 * Calls `cb.onProgress` for each phase transition and IP scanned,
 * and `cb.onDevice` for each unique device discovered.
 */
async function runDiscoveryScan(
  subnets,
  cb,
) {
  const devicesByIp = new Map()
  const protocolsUsed = []
  const totalIPs = subnets.length * 254
  // Task 2-b — the host's own IPs are never valid discovery results: the ARP
  // cache / ping sweep / multicast loops all report them. Collected once and
  // filtered at every insertion point (ARP, ping, UDP beacon listener).
  const selfIps = new Set(
    getNetworkInterfacesDetailed().filter((i) => i.family === 'IPv4').map((i) => i.ip),
  )

  const emitProgress = (phase, scannedIPs, currentSubnet = '') => {
    cb.onProgress({
      phase,
      scannedIPs,
      totalIPs,
      currentSubnet,
      protocolsUsed: [...protocolsUsed],
      devicesFound: devicesByIp.size,
    })
  }

  const upsertDevice = (ip, patch) => {
    const existing = devicesByIp.get(ip)
    if (existing) {
      // Merge: keep richer fields
      const merged = {
        ...existing,
        ...patch,
        capabilities: Array.from(new Set([...(existing.capabilities || []), ...(patch.capabilities || [])])),
        lastSeen: Date.now(),
        // Don't overwrite a known port with 0
        port: patch.port || existing.port,
        // Don't downgrade source priority (ssdp > mdns > http_probe > ping > arp)
        source: sourcePriority(patch.source) > sourcePriority(existing.source)
          ? patch.source
          : existing.source,
        // Preserve the raw self-advertised name across merges — the first
        // non-empty friendlyName wins (mDNS/UPnP names are richer than HTTP).
        friendlyName: patch.friendlyName || existing.friendlyName,
        // Preserve secondary name sources across merges too — reverse-DNS,
        // NetBIOS, and DHCP hostnames are set during the 'names' phase and
        // must survive subsequent HTTP-probe merges (which don't carry them).
        reverseDnsName: patch.reverseDnsName || existing.reverseDnsName,
        netbiosName: patch.netbiosName || existing.netbiosName,
        dhcpHostname: patch.dhcpHostname || existing.dhcpHostname,
        // Preserve BLASTI identity + confidence across merges (never downgrade)
        blastiMode: patch.blastiMode || existing.blastiMode,
        appVersion: patch.appVersion || existing.appVersion,
        blastiInfo: patch.blastiInfo || existing.blastiInfo,
        // 0.6.96 — shared device identity (beacon) survives merges
        fingerprint: patch.fingerprint || existing.fingerprint,
        platform: patch.platform || existing.platform,
        deviceTypeShared: patch.deviceTypeShared || existing.deviceTypeShared,
        identitySource: (patch.identitySource && (patch.identitySourcePriority ?? 0) >= (existing.identitySourcePriority ?? 0))
          ? patch.identitySource
          : existing.identitySource,
        confidence: Math.max(existing.confidence || 0, patch.confidence || 0),
        // Union the TCP-sweep services — later merges (HTTP probe, names)
        // don't carry them and must never erase a confirmed service.
        tcpServices: Array.from(new Set([...(existing.tcpServices || []), ...(patch.tcpServices || [])])),
        // 0.6.108 — UNION mDNS services (never overwrite): the old single-slot
        // field let a later TXT/A record ('TXT'/'A') erase `_googlecast…` —
        // the TV then lost its only mdns evidence before classification.
        mdnsService: mergeMdnsServices(existing.mdnsService, patch.mdnsService),
      }
      // Re-fingerprint with merged signals. Use the preserved raw friendlyName
      // (NOT merged.name, which may be a placeholder or HTTP title) so the
      // fingerprint logic sees the real self-advertised device name.
      const fp = fingerprintDevice({
        ip: merged.ip, port: merged.port,
        httpTitle: merged.httpTitle, httpServer: merged.httpServer,
        ssdpSt: merged.ssdpSt, ssdpServer: merged.ssdpServer,
        upnpManufacturer: merged.manufacturer, upnpModelName: merged.model,
        upnpFriendlyName: merged.friendlyName, upnpDeviceType: undefined,
        mdnsService: merged.mdnsService, mac: merged.mac,
        reverseDnsName: merged.reverseDnsName, netbiosName: merged.netbiosName,
        dhcpHostname: merged.dhcpHostname,
        tcpServices: merged.tcpServices,
        blastiMode: merged.blastiMode,
        wsdType: merged.wsdType,
        pingTtl: merged.pingTtl,
      })
      merged.category = fp.category
      merged.type = fp.type
      merged.confidence = Math.max(existing.confidence || 0, fp.confidence || 0)
      merged.identitySource = fp.identitySource
      merged.identitySourcePriority = merged.confidence
      // Keep the higher-quality name — real self-advertised device names beat
      // placeholders and virtual-printer titles. Virtual-printer names score 0,
      // so they're always replaced by any real name (even a placeholder).
      // Use >= so a fingerprint refresh can fix capitalisation / cleanup.
      merged.name = nameQuality(fp.name) >= nameQuality(existing.name) ? fp.name : existing.name
      // 0.6.108 — brand detection (IRIS / Stream / Condor …) fills an empty
      // manufacturer from the fingerprint pass without overwriting real data.
      merged.manufacturer = merged.manufacturer || fp.manufacturer || undefined
      devicesByIp.set(ip, merged)
      cb.onDevice(merged)
    } else {
      const now = Date.now()
      const device = {
        id: `disco:${ip}`,
        source: patch.source || 'arp',
        category: patch.category || 'NETWORK',
        type: patch.type || 'UNKNOWN',
        name: patch.name || `Device @ ${ip}`,
        ip,
        port: patch.port || 0,
        mac: patch.mac,
        manufacturer: patch.manufacturer,
        model: patch.model,
        status: 'ONLINE',
        lastSeen: now,
        firstSeen: now,
        connectionType: 'LAN',
        capabilities: patch.capabilities || [],
        httpUrl: patch.httpUrl,
        httpTitle: patch.httpTitle,
        httpServer: patch.httpServer,
        httpStatus: patch.httpStatus,
        ssdpLocation: patch.ssdpLocation,
        ssdpServer: patch.ssdpServer,
        ssdpSt: patch.ssdpSt,
        mdnsService: patch.mdnsService,
        friendlyName: patch.friendlyName,
        reverseDnsName: patch.reverseDnsName,
        netbiosName: patch.netbiosName,
        dhcpHostname: patch.dhcpHostname,
        tcpServices: patch.tcpServices,
        // 0.6.78 — identification strength + BLASTI identity fields
        confidence: patch.confidence,
        identitySource: patch.identitySource,
        identitySourcePriority: patch.confidence,
        blastiMode: patch.blastiMode,
        appVersion: patch.appVersion,
        blastiInfo: patch.blastiInfo,
        // 0.6.96 — app-shared identity fields (self-announced beacons)
        fingerprint: patch.fingerprint,
        platform: patch.platform,
        deviceTypeShared: patch.deviceTypeShared,
        wsdType: patch.wsdType,
        // 0.6.86 — ICMP reply TTL (OS fingerprint source for classification)
        pingTtl: patch.pingTtl,
      }
      // Re-fingerprint using the raw friendlyName, not the display name.
      const fp = fingerprintDevice({
        ip, port: device.port,
        httpTitle: device.httpTitle, httpServer: device.httpServer,
        ssdpSt: device.ssdpSt, ssdpServer: device.ssdpServer,
        upnpManufacturer: device.manufacturer, upnpModelName: device.model,
        upnpFriendlyName: device.friendlyName, upnpDeviceType: undefined,
        mdnsService: device.mdnsService, mac: device.mac,
        reverseDnsName: device.reverseDnsName, netbiosName: device.netbiosName,
        dhcpHostname: device.dhcpHostname,
        tcpServices: device.tcpServices,
        blastiMode: device.blastiMode,
        wsdType: device.wsdType,
        pingTtl: device.pingTtl,
      })
      device.category = fp.category
      device.type = fp.type
      device.confidence = fp.confidence
      device.identitySource = fp.identitySource
      device.identitySourcePriority = fp.confidence
      // Use the fingerprint's name if it's higher quality than the patch name.
      if (nameQuality(fp.name) > nameQuality(device.name)) device.name = fp.name
      // 0.6.108 — same brand fill as the merge path (manufacturer never downgraded).
      device.manufacturer = device.manufacturer || fp.manufacturer || undefined
      devicesByIp.set(ip, device)
      cb.onDevice(device)
    }
  }

  // ── 0.6.78 pipeline redesign ───────────────────────────────────────────────
  // STAGE A (fast, ≤12s): EVERYTHING runs at once — UDP beacon listener, ping
  // sweep, raw TCP sweep, mDNS, SSDP and WS-Discovery. Raw TCP connects are
  // the primary probe (one SYN/SYN-ACK, ~100× cheaper than a fetch against a
  // silent firewall), multicast protocols answer in parallel, and the ping
  // sweep fills in ICMP-only hosts. No stage waits on the previous one.
  // STAGE B (~1-3s): name enrichment (rDNS + NBNS), DHCP leases, USB printers.
  // STAGE C (evidence-based): HTTP identification ONLY on (ip, port) pairs a
  // TCP connect already proved open, plus a BLASTI /api/discover probe on
  // every open BLASTI API port. No more 254×13 blind fetch sweeps — that was
  // the >5-minute bottleneck.
  const scanDeadline = Date.now() + SCAN_DEADLINE_MS
  const deadlineReached = () => Date.now() > scanDeadline

  // ── ARP (instant — local table read, feeds the skip-maps below) ──
  emitProgress('beacon', 0)
  emitProgress('arp', 0)
  if (!protocolsUsed.includes('ARP')) protocolsUsed.push('ARP')
  try {
    const arp = await readArpTable()
    for (const entry of arp) {
      if (cb.isAborted()) break
      // Only keep entries on our scanned subnets
      if (!subnets.some((s) => entry.ip.startsWith(s + '.'))) continue
      // Task 2-b: never report the host's own IPs (stale self-ARP entries)
      if (selfIps.has(entry.ip)) continue
      upsertDevice(entry.ip, {
        source: 'arp',
        mac: entry.mac,
        capabilities: ['ARP'],
      })
    }
  } catch { /* ignore */ }
  emitProgress('arp', totalIPs)

  // STAGE A — launch everything concurrently
  let tcpHits = []
  if (!cb.isAborted()) {
    emitProgress('ping', 0)
    emitProgress('mdns', totalIPs)
    emitProgress('ssdp', totalIPs)
    emitProgress('ws-discovery', totalIPs)
    emitProgress('tcp-sweep', 0)

    // "Already has this service" skip map: don't re-probe ports whose service
    // another phase already classified — e.g. don't probe 9100 on a device the
    // ARP OUI lookup already typed as a printer.
    const skipServicesFor = new Map()
    for (const [ip, d] of devicesByIp) {
      const skip = new Set(d.tcpServices || [])
      if (d.type === 'PRINTER') skip.add('jetdirect')
      if (d.type === 'PHONE') skip.add('ios-sync')
      if (d.type === 'TV') { skip.add('airplay'); skip.add('googlecast'); skip.add('roku') }
      if (d.type === 'KIOSK') { skip.add('smb'); skip.add('rdp'); skip.add('wsd') }
      if (skip.size > 0) skipServicesFor.set(ip, skip)
    }

    const pingTask = (async () => {
      if (!protocolsUsed.includes('Ping')) protocolsUsed.push('Ping')
      let scannedLocal = 0
      for (const subnet of subnets) {
        if (cb.isAborted() || deadlineReached()) break
        const pingResult = await pingSweep(subnet, {
          isAborted: cb.isAborted,
          onProgress: () => {
            scannedLocal++
            if (scannedLocal % 16 === 0) emitProgress('ping', scannedLocal, subnet)
          },
        })
        // 0.6.86 — ride-along TTL map from the sweep (OS fingerprint source)
        const ttlByIp = pingResult.ttlByIp || new Map()
        for (const ip of pingResult) {
          // Task 2-b: skip the host's own IPs from the ping results
          if (selfIps.has(ip)) continue
          upsertDevice(ip, { source: 'ping', capabilities: ['ICMP'], pingTtl: ttlByIp.get(ip) })
        }
      }
      emitProgress('ping', totalIPs)
      return []
    })()

    const beaconTask = (async () => {
      if (!protocolsUsed.includes('UDP beacon')) protocolsUsed.push('UDP beacon')
      try {
        return await listenForUdpBeacons({ selfIps, isAborted: cb.isAborted })
      } catch { return [] }
    })()

    const mdnsTask = (async () => {
      if (!protocolsUsed.includes('mDNS')) protocolsUsed.push('mDNS')
      try {
        return await mdnsQuery(MDNS_SERVICE_TYPES, {
          timeoutMs: MDNS_TIMEOUT_MS,
          isAborted: cb.isAborted,
        })
      } catch { return [] }
    })()

    const ssdpTask = (async () => {
      if (!protocolsUsed.includes('SSDP')) protocolsUsed.push('SSDP')
      try {
        const ssdpRecords = await ssdpDiscover({
          timeoutMs: SSDP_TIMEOUT_MS,
          isAborted: cb.isAborted,
        })
        // Fetch UPnP descriptions in parallel (limited concurrency)
        return await Promise.all(
          ssdpRecords.slice(0, 32).map(async (r) => {
            const desc = await fetchUpnpDescription(r.location, r.ip)
            return { ssdp: r, desc }
          }),
        )
      } catch { return [] }
    })()

    const wsdTask = (async () => {
      if (!protocolsUsed.includes('WS-Discovery')) protocolsUsed.push('WS-Discovery')
      try {
        return await wsDiscover({ timeoutMs: WSD_TIMEOUT_MS, isAborted: cb.isAborted })
      } catch { return [] }
    })()

    const tcpSweepTask = (async () => {
      if (cb.isAborted()) return []
      if (!protocolsUsed.includes('TCP')) protocolsUsed.push('TCP')
      try {
        return await tcpSweep(subnets, {
          isAborted: cb.isAborted,
          skipServicesFor,
        })
      } catch { return [] }
    })()

    const [beacons, mdnsRecords, ssdpDescResults, wsdMatches, tcpSweepHits] = await Promise.all([
      beaconTask, mdnsTask, ssdpTask, wsdTask, tcpSweepTask,
    ])
    try { await pingTask } catch { /* ping upserts its own results */ }
    tcpHits = tcpSweepHits

    // ── Harvest STAGE A results ──

    // Beacon announcements — self-identified BLASTI shells AND (0.6.92)
    // phones announcing readiness for pairing. The payload may carry mode
    // ('kiosk'/'desktop'/'phone'), appVersion and LAN-authority extras.
    for (const b of beacons) {
      if (cb.isAborted()) break
      if (!subnets.some((s) => b.ip.startsWith(s + '.'))) continue
      const isPhone = b.service === 'blasti-phone' || b.mode === 'phone'
      upsertDevice(b.ip, {
        source: 'udp-beacon',
        port: b.port || 0,
        // The phone runs no http server — only shells carry the marker.
        // 0.7.16 (audit F-10): omit the key for phones — writing undefined
        // over an existing marker demoted a kiosk-mode tablet (phone beacon +
        // local API on one host) to a bare phone card.
        ...(isPhone ? {} : { httpServer: 'blasti-local' }),
        friendlyName: b.name,
        name: isPhone && b.status ? `${b.name} — ${b.status}` : b.name,
        // 0.6.96 — the app SHARED its identity: type/name/platform/ip travel
        // in the beacon and the receiver trusts them (identitySource
        // 'self-announced' — no more guessing phones from MAC randomization).
        // 0.6.99 — fingerprint falls back to the lan-authority instanceId so
        // pairing-by-identity can match the row the device registered with.
        fingerprint: b.uid || b.instanceId || undefined,
        platform: b.platform || undefined,
        deviceTypeShared: b.deviceType || undefined,
        identitySource: 'self-announced',
        confidence: 96,
        blastiMode: b.mode === 'kiosk'
          ? 'kiosk'
          : b.mode === 'desktop'
            ? 'desktop'
            : isPhone
              ? 'phone'
              : undefined,
        appVersion: b.appVersion,
        blastiInfo: b.instanceId
          ? { instanceId: b.instanceId, fingerprint: b.uid || undefined, master: !!b.master, role: b.role }
          : isPhone && b.uid
            ? { fingerprint: b.uid, role: `pairing:${b.status || 'ready'}` }
            : undefined,
        capabilities: isPhone ? ['UDP_BEACON', 'BLASTI_PHONE'] : ['UDP_BEACON'],
      })
    }

    // ── 0.6.100 — CASCADE PERIPHERAL CARDS ──────────────────────────────────
    // A BLASTI host that announced itself ALSO announces the USB peripherals
    // (printers) attached to it. Each peripheral becomes its own PRINTER card
    // (source 'peripheral-report') carrying hostIp/hostName — the manager can
    // register it from ANY device (not just the host, not just the master),
    // and every branch device can print to it through the host's print
    // service. The whitelist accepts peripheral-report printers (they inherit
    // the host's BLASTI-signal trust).
    for (const b of beacons) {
      if (cb.isAborted()) break
      if (!Array.isArray(b.peripherals) || b.peripherals.length === 0) continue
      if (!subnets.some((s) => b.ip.startsWith(s + '.'))) continue
      b.peripherals.slice(0, 12).forEach((p, idx) => {
        if (!p || typeof p !== 'object') return
        const pname = typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 100) : ''
        if (!pname) return
        upsertDevice(`${b.ip}-pp-${idx}`, {
          source: 'peripheral-report',
          category: 'LOCAL',
          type: 'PRINTER',
          connectionType: 'USB',
          ip: b.ip, // the HOST's LAN ip — print jobs route through it
          port: 0,
          name: pname,
          manufacturer: typeof p.manufacturer === 'string' ? p.manufacturer : undefined,
          model: typeof p.model === 'string' ? p.model : undefined,
          cupsName: typeof p.cupsName === 'string' ? p.cupsName : undefined,
          cupsUri: typeof p.cupsUri === 'string' ? p.cupsUri : undefined,
          usbVendorId: typeof p.usbVendorId === 'string' ? p.usbVendorId : undefined,
          usbProductId: typeof p.usbProductId === 'string' ? p.usbProductId : undefined,
          hostIp: b.ip,
          hostName: b.name,
          hostFingerprint: b.uid || b.instanceId || undefined,
          hostPort: b.port || 3080,
          friendlyName: pname,
          status: 'ONLINE',
          confidence: 92,
          identitySource: 'host-reported',
          capabilities: ['USB_HOST', 'PERIPHERAL_REPORT', 'SHARED_PRINT'],
        })
      })
    }

    // WS-Discovery matches — Windows PCs / WSD printers / NAS that ignore
    // ping, mDNS and SSDP but always answer the WSD multicast Probe.
    for (const m of wsdMatches) {
      if (cb.isAborted()) break
      if (!subnets.some((s) => m.ip.startsWith(s + '.'))) continue
      if (selfIps.has(m.ip)) continue
      upsertDevice(m.ip, {
        source: 'ws-discovery',
        port: m.port || 0,
        wsdType: m.type,
        friendlyName: m.name,
        name: m.name,
        capabilities: ['WS-Discovery', ...(m.types ? [`WSD:${String(m.types).split(/\s+/)[0]}`] : [])],
      })
    }

    // Process mDNS records
    for (const rec of mdnsRecords) {
      if (cb.isAborted()) break
      if (!rec.ip) continue
      // Filter to our subnets
      if (!subnets.some((s) => rec.ip.startsWith(s + '.'))) continue
      // 0.6.101 — NEVER list OUR OWN machine from the mDNS harvest: the app's
      // `_blasti-*` responder answers our own queries from our own IP, which
      // used to upsert a self-card ("device with an IP + waiting for pairing"
      // duplicate of our own registry row / beacon card).
      if (selfIps.has(rec.ip)) continue
      // Store the raw mDNS instance name in friendlyName (preserved across
      // merges for re-fingerprinting). Only set it as the display `name` if
      // it's NOT a virtual-printer queue name ("Adobe PDF", etc.) — those are
      // host-side CUPS artifacts, not real device names.
      // instanceName: friendly/model name correlated from TXT records —
      // preferred over the raw hostname (mirror of the cloud scanner).
      const cleanName = cleanMdnsName(rec.instanceName || rec.name) || rec.name
      const safeName = cleanName && !isVirtualPrinterName(cleanName) ? cleanName : undefined
      const txtModel = (rec.txt && (rec.txt.md || rec.txt.model || rec.txt.am)) || undefined
      // BLASTI self-advertisement: TXT carries mode ('kiosk'/'desktop'),
      // appVersion and deviceType. Source of truth for BLASTI KIOSK vs APP.
      const txtDeviceType = String((rec.txt && (rec.txt.devicetype || rec.txt.deviceType)) || '')
      const txtBlastiMode = rec.txt && (rec.txt.mode === 'kiosk' || rec.txt.mode === 'desktop')
        ? rec.txt.mode
        : (txtDeviceType.includes('kiosk') ? 'kiosk'
          : txtDeviceType.startsWith('blasti') ? 'desktop'
            : undefined)
      upsertDevice(rec.ip, {
        source: 'mdns',
        port: rec.port || 0,
        mdnsService: rec.serviceType,
        friendlyName: cleanName,
        name: safeName,
        model: txtModel && !isVirtualPrinterName(txtModel) ? txtModel : undefined,
        blastiMode: txtBlastiMode,
        appVersion: rec.txt && (rec.txt.appversion || rec.txt.ver) || undefined,
        // 0.6.99 — the mDNS TXT `uid` is the app's stable fingerprint (same id
        // the beacon carries and discover-register uses) → pairing-by-identity
        // matches the REGISTERED row regardless of which transport found it.
        fingerprint: (rec.txt && typeof rec.txt.uid === 'string' && rec.txt.uid.trim())
          ? rec.txt.uid.trim().slice(0, 64)
          : undefined,
        capabilities: [`mDNS:${rec.serviceType}`],
      })
    }

    // Process SSDP records
    for (const { ssdp, desc } of ssdpDescResults) {
      if (cb.isAborted()) break
      // Parse IP:port from LOCATION URL
      const m = ssdp.location.match(/^https?:\/\/([^:/]+)(?::(\d+))?/)
      if (!m) continue
      const ip = m[1]
      const port = m[2] ? parseInt(m[2], 10) : 80
      if (!subnets.some((s) => ip.startsWith(s + '.'))) continue
      upsertDevice(ip, {
        source: 'ssdp',
        port,
        ssdpLocation: ssdp.location,
        ssdpServer: ssdp.server,
        ssdpSt: ssdp.st,
        manufacturer: desc?.manufacturer,
        model: desc?.modelName,
        friendlyName: desc?.friendlyName,
        // Only use the UPnP friendlyName as display name if it's not a
        // virtual-printer queue name.
        name: desc?.friendlyName && !isVirtualPrinterName(desc.friendlyName) ? desc.friendlyName : undefined,
        capabilities: ['SSDP/UPnP', ...(desc?.deviceType ? [`UPnP:${desc.deviceType.split(':').slice(-1)[0]}`] : [])],
      })
    }

    // Process TCP-sweep hits — every hit IP becomes a discovered device (even
    // with no name yet) and therefore flows into the rDNS/NBNS enrichment
    // phase below. "Already has this service" devices are not re-emitted.
    for (const hit of tcpHits) {
      if (cb.isAborted()) break
      if (!subnets.some((s) => hit.ip.startsWith(s + '.'))) continue
      if (selfIps.has(hit.ip)) continue
      const existingTcp = devicesByIp.get(hit.ip)
      if (existingTcp?.tcpServices?.includes(hit.service)) continue
      upsertDevice(hit.ip, {
        source: 'tcp-sweep',
        port: hit.port,
        tcpServices: [hit.service],
        capabilities: [`TCP:${hit.service}`, `PORT:${hit.port}`],
      })
    }
  }
  // Declared-order completion emissions (in order, for progress UI)
  emitProgress('mdns', totalIPs)
  emitProgress('ssdp', totalIPs)
  emitProgress('tcp-sweep', totalIPs)

  // ── Phase 2b: Re-read ARP table (capture MACs for ping-only devices) ──
  // The initial ARP read (Phase 1) only sees devices the OS already had in
  // its neighbour cache. Devices that responded to our ping sweep just now
  // will have a fresh ARP entry — re-reading the table here lets us backfill
  // the MAC (and therefore the OUI vendor) for ping-only devices that mDNS /
  // SSDP / HTTP won't be able to name later. Without this step, a firewalled
  // phone or IoT gadget that only answers ICMP ends up as "Device @ IP"
  // because the fingerprint has no MAC-vendor hint to fall back on.
  if (!cb.isAborted()) {
    try {
      const arpRefresh = await readArpTable()
      for (const entry of arpRefresh) {
        if (cb.isAborted()) break
        if (!subnets.some((s) => entry.ip.startsWith(s + '.'))) continue
        const existing = devicesByIp.get(entry.ip)
        // Only backfill if we already know this IP (from ping) but have no MAC
        if (existing && !existing.mac && entry.mac) {
          upsertDevice(entry.ip, {
            mac: entry.mac,
            capabilities: ['ARP'],
          })
        }
      }
    } catch { /* ignore — best-effort */ }
  }

  // ── Phase 4b: Reverse DNS + NetBIOS name resolution (STAGE B) ──
  // For devices that responded to ping/ARP but NOT to mDNS/SSDP, we have no
  // self-advertised name. Two more name sources can rescue these "Device @ IP"
  // entries before the HTTP probe runs:
  //
  //   1. Reverse DNS (PTR record) — the router's DNS resolver often has a
  //      hostname for every DHCP lease (e.g. "canon-printer", "DESKTOP-ABC").
  //   2. NetBIOS Name Service (UDP 137) — Windows hosts, Samba servers, and
  //      many network printers respond with their machine name.
  //
  // Both run in parallel with bounded concurrency. They're UDP/DNS queries
  // (no privileges) and time out quickly (800ms each). The results are stored
  // in `reverseDnsName` / `netbiosName` on the device and used by the
  // fingerprint logic as a fallback before "Device @ IP".
  //
  // This phase runs AFTER mDNS/SSDP (so self-advertised names win) but BEFORE
  // the HTTP probe (so devices that only respond to ping can still get a real
  // name instead of an IP placeholder).
  if (!cb.isAborted() && !deadlineReached() && devicesByIp.size > 0) {
    emitProgress('names', 0)
    if (!protocolsUsed.includes('rDNS/NBNS')) protocolsUsed.push('rDNS/NBNS')
    try {
      // Enrichment set = every device WITHOUT a self-advertised name, UNION
      // the tcp-sweep hit IPs (Task 5-a). TCP-only devices (Windows PCs that
      // drop ICMP and speak nothing on HTTP) usually have no name yet — they
      // MUST flow through NBNS + rDNS so "Device @ IP" becomes "DESKTOP-ABC".
      // (tcp-sweep runs before this phase, so its hits are already in
      // devicesByIp; the explicit union guarantees they're never filtered out.)
      const tcpHitIps = new Set(tcpHits.map((h) => h.ip))
      const ipsToResolve = Array.from(new Set([
        ...Array.from(devicesByIp.entries())
          .filter(([, d]) => !d.friendlyName)
          .map(([ip]) => ip)
          .filter((ip) => !ip.startsWith('local:')), // skip USB/local printers
        ...tcpHitIps,
      ]))

      // Run reverse DNS and NetBIOS in parallel — they're independent.
      const [rdnsResults, nbnsResults] = await Promise.all([
        reverseDnsBatch(ipsToResolve, { concurrency: 32, isAborted: cb.isAborted }),
        nbnsBatch(ipsToResolve, { concurrency: 32, isAborted: cb.isAborted }),
      ])

      // Apply reverse-DNS names
      for (const rec of rdnsResults) {
        if (cb.isAborted()) break
        const cleaned = cleanReverseDnsHostname(rec.hostname)
        if (!cleaned || isVirtualPrinterName(cleaned)) continue
        upsertDevice(rec.ip, {
          reverseDnsName: cleaned,
          capabilities: ['rDNS'],
        })
      }

      // Apply NetBIOS names
      for (const rec of nbnsResults) {
        if (cb.isAborted()) break
        const name = rec.name?.trim()
        if (!name || isVirtualPrinterName(name)) continue
        upsertDevice(rec.ip, {
          netbiosName: name,
          capabilities: ['NBNS', ...(rec.workgroup ? [`Workgroup:${rec.workgroup}`] : [])],
        })
      }
    } catch { /* ignore */ }
  }
  emitProgress('names', totalIPs)

  // ── Phase 4c: DHCP lease file lookup ──
  // THE most reliable name source for Android phones. Android does NOT
  // advertise via mDNS (the "_android._tcp" service type is a myth — vanilla
  // Android OS never broadcasts it), does NOT run NetBIOS, and only responds
  // to reverse-DNS if the router's DNS is configured to serve lease names.
  // But every phone DOES register its product name (e.g. "Poco X6 Pro",
  // "SM-S901B", "iPhone") as DHCP option 12 (hostname) when getting its lease.
  //
  // The router writes this into a lease file (dnsmasq.leases / dhcpd.leases).
  // If the BLASTI server's host can read that file, we get the phone's real
  // name with zero network traffic — just a file read.
  //
  // This phase runs AFTER mDNS/SSDP/rDNS/NBNS (so self-advertised names win)
  // but BEFORE the HTTP probe (so phones that only respond to ping can still
  // get their real name from the DHCP lease).
  if (!cb.isAborted() && !deadlineReached() && devicesByIp.size > 0) {
    emitProgress('names', totalIPs)
    if (!protocolsUsed.includes('DHCP')) protocolsUsed.push('DHCP')
    try {
      const leases = await readDhcpLeases({ isAborted: cb.isAborted })
      for (const lease of leases) {
        if (cb.isAborted()) break
        // Skip leases that aren't on our scanned subnets
        if (!subnets.some((s) => lease.ip.startsWith(s + '.'))) continue
        // Skip if the lease has no hostname
        if (!lease.hostname) continue
        // Skip leases whose hostname we already have as a friendlyName
        // (mDNS/SSDP already gave us a richer name).
        const existing = devicesByIp.get(lease.ip)
        if (existing?.friendlyName) continue
        // If the lease has a MAC and the existing device doesn't, backfill it.
        // The DHCP lease MAC is the device's REAL hardware MAC (not a
        // randomized one) — useful for vendor lookup.
        const patch = {
          dhcpHostname: lease.hostname,
          capabilities: ['DHCP'],
        }
        if (lease.mac && (!existing || !existing.mac)) {
          patch.mac = lease.mac
        }
        upsertDevice(lease.ip, patch)
      }
    } catch { /* ignore */ }
  }

  // ── Phase 5: Local USB / CUPS printers ──
  // Runs BEFORE the HTTP probe so that local printer metadata is enriched
  // first. USB printers are NOT on the network layer — they cannot be
  // discovered by ARP/ping/mDNS/SSDP/HTTP. We probe the host's CUPS daemon
  // (`lpstat`, `lpinfo`) and USB enumeration (`lsusb`) to find printers
  // connected directly to this machine (USB cable, parallel port, or local
  // CUPS queue).
  if (!cb.isAborted() && !deadlineReached()) {
    emitProgress('local', totalIPs)
    if (!protocolsUsed.includes('USB/CUPS')) protocolsUsed.push('USB/CUPS')
    try {
      const localPrinters = await discoverLocalPrinters({ isAborted: cb.isAborted })
      for (const lp of localPrinters) {
        if (cb.isAborted()) break
        // USB/local printers don't have a network IP — use the cups/usb id as the map key
        const key = `local:${lp.id}`
        const now = Date.now()
        const device = {
          id: lp.id,
          source: lp.source,
          category: 'LOCAL',
          type: 'PRINTER',
          name: lp.name,
          ip: '127.0.0.1',  // local-only, not on the network
          port: 0,
          mac: undefined,
          manufacturer: lp.manufacturer,
          model: lp.model,
          status: 'ONLINE',
          lastSeen: now,
          firstSeen: now,
          connectionType: 'USB',
          capabilities: [
            `USB:${lp.connection}`,
            ...(lp.cupsName ? [`CUPS:${lp.cupsName}`] : []),
            ...(lp.cupsState ? [`STATE:${lp.cupsState}`] : []),
            ...(lp.usbVendorId ? [`VID:${lp.usbVendorId}`] : []),
            ...(lp.usbProductId ? [`PID:${lp.usbProductId}`] : []),
          ],
          cupsName: lp.cupsName,
          cupsUri: lp.cupsUri,
          cupsState: lp.cupsState,
          usbVendorId: lp.usbVendorId,
          usbProductId: lp.usbProductId,
          usbBusDevice: lp.usbBusDevice,
          macVendor: undefined,
        }
        // Don't upsert into the IP-keyed map (no real IP); emit directly.
        // Replace any existing LOCAL entry with the same id.
        const existingIdx = Array.from(devicesByIp.values()).findIndex((d) => d.id === lp.id)
        if (existingIdx >= 0) {
          // Find its IP key and replace
          for (const [k, v] of devicesByIp.entries()) {
            if (v.id === lp.id) { devicesByIp.set(k, device); break }
          }
        } else {
          devicesByIp.set(key, device)
        }
        cb.onDevice(device)
      }
    } catch { /* ignore */ }
  }
  emitProgress('local', totalIPs)

  // ── STAGE C: Evidence-based HTTP identification (0.6.78) ──
  // The old stage fetched http://ip:port for EVERY (254 IPs × 13 ports) pair —
  // 3302 fetches, each burning its full 800ms timeout on silently-dropping
  // firewalls. On one subnet alone that was ~55s; multi-subnet networks blew
  // past five minutes. Now we only fetch where a TCP connect ALREADY succeeded
  // (raw SYN/SYN-ACK evidence from STAGE A), plus a precise /api/discover
  // probe on every open BLASTI API port. Typical /24: 20-80 fetches, ~1-2s.
  if (!cb.isAborted() && !deadlineReached()) {
    emitProgress('http', 0)
    if (!protocolsUsed.includes('HTTP')) protocolsUsed.push('HTTP')

    // Build the evidence map: ip → Map(port → {tls, blasti})
    const evidence = new Map()
    const addEvidence = (ip, port, opts = {}) => {
      const p = Number(port)
      if (!ip || !p || p < 1 || p > 65535) return
      if (selfIps.has(ip) || ip.startsWith('local:')) return
      if (!evidence.has(ip)) evidence.set(ip, new Map())
      const ports = evidence.get(ip)
      const prev = ports.get(p) || { tls: false, blasti: false }
      ports.set(p, {
        tls: prev.tls || opts.tls || TLS_PORTS.has(p),
        blasti: prev.blasti || opts.blasti || BLASTI_API_PORTS.has(p),
      })
    }
    // 1. TCP-sweep hits — the connect already succeeded, an HTTP fetch can win.
    for (const hit of tcpHits) addEvidence(hit.ip, hit.port, { blasti: BLASTI_API_PORTS.has(hit.port) })
    // 2. Ports advertised by mDNS / SSDP / beacon for that host.
    for (const [ip, d] of devicesByIp) {
      if (d.port) addEvidence(ip, d.port)
      if (d.ssdpLocation) {
        const m = d.ssdpLocation.match(/:(\d+)/)
        if (m) addEvidence(ip, parseInt(m[1], 10))
      }
      if (d.httpUrl) {
        const m = d.httpUrl.match(/:(\d+)/)
        if (m) addEvidence(ip, parseInt(m[1], 10))
      }
    }
    // 3. BLASTI API ports on every responsive host — the local API answers
    //    /api/discover instantly and is the ONLY reliable BLASTI marker.
    for (const ip of devicesByIp.keys()) {
      for (const p of BLASTI_API_PORTS) addEvidence(ip, p, { blasti: true })
    }

    const probeQueue = []
    for (const [ip, ports] of evidence) {
      for (const [port, meta] of ports) probeQueue.push({ ip, port, tls: meta.tls, blasti: meta.blasti })
    }
    // Hard cap — a pathological network can still produce thousands of open
    // pairs; identification beyond this size has no user value.
    const capped = probeQueue.slice(0, HTTP_PROBE_CAP)

    let httpScanned = 0
    const totalHttp = Math.max(1, capped.length)
    const workers = Array.from(
      { length: Math.max(1, Math.min(HTTP_CONCURRENCY, capped.length)) },
      async () => {
        while (capped.length > 0) {
          if (cb.isAborted() || deadlineReached()) return
          const job = capped.shift()
          if (!job) break
          try {
            // BLASTI ports first — the /api/discover marker is far more
            // precise than any HTML <title> and sets mode/appVersion.
            if (job.blasti) {
              const blasti = await blastiIdentifyProbe(job.ip, job.port, 1200)
              if (blasti) {
                upsertDevice(job.ip, {
                  source: 'udp-beacon',
                  port: job.port,
                  httpServer: 'blasti-local',
                  friendlyName: blasti.name,
                  name: blasti.name,
                  appVersion: blasti.version,
                  blastiMode: blasti.mode,
                  // 0.6.101 — pairing-by-identity needs the SAME stable
                  // fingerprint the beacon carries; the HTTP probe response
                  // carries it now (uid/fingerprint/instanceId).
                  fingerprint: blasti.fingerprint,
                  blastiInfo: {
                    instanceId: blasti.instanceId,
                    fingerprint: blasti.fingerprint,
                    master: blasti.master,
                    role: blasti.role,
                    agencyId: blasti.agencyId,
                  },
                  capabilities: ['BLASTI_API'],
                })
                // 0.6.101 — CASCADE the peripherals the host reported over the
                // identity probe (1:1 with the UDP-beacon cascade below): a
                // USB printer attached to this host becomes its own PRINTER
                // card, discoverable and registrable from ANY branch device.
                if (Array.isArray(blasti.peripherals) && blasti.peripherals.length > 0) {
                  blasti.peripherals.slice(0, 12).forEach((p, idx) => {
                    if (!p || typeof p !== 'object') return
                    const pname = typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 100) : ''
                    if (!pname) return
                    upsertDevice(`${job.ip}-pp-${idx}`, {
                      source: 'peripheral-report',
                      category: 'LOCAL',
                      type: 'PRINTER',
                      connectionType: 'USB',
                      ip: job.ip,
                      port: 0,
                      name: pname,
                      manufacturer: typeof p.manufacturer === 'string' ? p.manufacturer : undefined,
                      model: typeof p.model === 'string' ? p.model : undefined,
                      cupsName: typeof p.cupsName === 'string' ? p.cupsName : undefined,
                      cupsUri: typeof p.cupsUri === 'string' ? p.cupsUri : undefined,
                      usbVendorId: typeof p.usbVendorId === 'string' ? p.usbVendorId : undefined,
                      usbProductId: typeof p.usbProductId === 'string' ? p.usbProductId : undefined,
                      hostIp: job.ip,
                      hostName: blasti.name,
                      hostFingerprint: blasti.fingerprint,
                      hostPort: job.port,
                      friendlyName: pname,
                      status: 'ONLINE',
                      confidence: 92,
                      identitySource: 'host-reported',
                      capabilities: ['USB_HOST', 'PERIPHERAL_REPORT', 'SHARED_PRINT'],
                    })
                  })
                }
                httpScanned++
                if (httpScanned % 24 === 0) {
                  emitProgress('http', Math.floor((httpScanned / totalHttp) * totalIPs))
                }
                continue
              }
            }
            const result = job.tls
              ? await httpsProbe(job.ip, job.port, { isAborted: cb.isAborted })
              : await httpProbe(job.ip, job.port, { isAborted: cb.isAborted })
            if (result) {
              upsertDevice(job.ip, {
                source: 'http_probe',
                port: job.port,
                httpUrl: `${job.tls ? 'https' : 'http'}://${job.ip}:${job.port}`,
                httpTitle: result.title,
                httpServer: result.server,
                httpStatus: result.status,
                capabilities: [`${job.tls ? 'HTTPS' : 'HTTP'}:${job.port}`],
              })
            }
          } catch { /* single probe failure is fine */ }
          httpScanned++
          if (httpScanned % 24 === 0) {
            emitProgress('http', Math.floor((httpScanned / totalHttp) * totalIPs))
          }
        }
      },
    )
    await Promise.all(workers)
  }
  emitProgress('http', totalIPs)

  // ── Phase 7: Fingerprinting (final pass) ──
  if (!cb.isAborted()) {
    emitProgress('fingerprinting', totalIPs)
    // Already fingerprinted during upsert; this phase is just visual.
  }

  // Final emit
  emitProgress('complete', totalIPs)
  return Array.from(devicesByIp.values())
}

function sourcePriority(s) {
  switch (s) {
    case 'ssdp': return 5
    case 'mdns': return 4
    case 'ws-discovery': return 4
    case 'http_probe': return 3
    case 'tcp-sweep': return 3 // TCP port connect — same tier as http_probe
    case 'ping': return 2
    case 'arp': return 1
    case 'local': return 6  // CUPS queues are authoritative for local printers
    case 'usb': return 7    // USB probe is most authoritative
    case 'udp-beacon': return 6 // self-announcing BLASTI shells — high confidence
    case 'peripheral-report': return 5 // reported by the host's BLASTI signal
    default: return 0
  }
}

// ─── 0.6.100 — cached local peripherals (beacon + /api/discover + report) ────
// The USB printers attached to THIS machine, enumerated at most every
// PERIPHERAL_CACHE_MS (the beacon broadcasts every 3s — re-running lpstat
// that often would hammer the OS). Returns plain printer summaries.
const PERIPHERAL_CACHE_MS = 120_000
let peripheralCache = { at: 0, items: [] }
let peripheralInFlight = null

async function getLocalPeripheralsCached(force = false) {
  const now = Date.now()
  if (!force && now - peripheralCache.at < PERIPHERAL_CACHE_MS) return peripheralCache.items
  if (peripheralInFlight) return peripheralInFlight
  peripheralInFlight = (async () => {
    try {
      const rows = await discoverLocalPrinters({})
      const items = rows.slice(0, 12).map((p) => ({
        kind: 'printer',
        name: String(p.name || p.model || 'Printer').slice(0, 100),
        manufacturer: typeof p.manufacturer === 'string' ? p.manufacturer.slice(0, 60) : undefined,
        model: typeof p.model === 'string' ? p.model.slice(0, 80) : undefined,
        cupsName: typeof p.id === 'string' && p.id.startsWith('local-cups:') ? p.id.slice('local-cups:'.length).slice(0, 120) : undefined,
        cupsUri: typeof p.cupsUri === 'string' ? p.cupsUri.slice(0, 200) : undefined,
        usbVendorId: typeof p.usbVendorId === 'string' ? p.usbVendorId.slice(0, 20) : undefined,
        usbProductId: typeof p.usbProductId === 'string' ? p.usbProductId.slice(0, 20) : undefined,
        connection: 'USB',
        state: 'idle',
      }))
      peripheralCache = { at: now, items }
      return items
    } catch {
      peripheralCache = { at: now, items: [] }
      return []
    } finally {
      peripheralInFlight = null
    }
  })()
  return peripheralInFlight
}

/**
 * Listen for BLASTI UDP discovery beacons (Task 2-b).
 * Companion of the announcer in apps/desktop/main.js: shells broadcast
 * {service:'blasti-local', name, hostname, lanIp, httpPort} every ~3s on
 * UDP 3081. Resolves the deduped beacon list after `timeoutMs` or as soon
 * as `isAborted()` fires. Self-broadcasts (own IPs) are ignored.
 */
function listenForUdpBeacons({ timeoutMs = BEACON_LISTEN_MS, selfIps, isAborted } = {}) {
  return new Promise((resolve) => {
    const found = new Map()
    let settled = false
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    const finish = () => {
      if (settled) return
      settled = true
      clearInterval(abortPoll)
      clearTimeout(timer)
      try { sock.close() } catch { /* already closed */ }
      resolve(Array.from(found.values()))
    }
    const abortPoll = setInterval(() => {
      if (isAborted && isAborted()) finish()
    }, 200)
    const timer = setTimeout(finish, timeoutMs)
    sock.on('error', () => finish())
    sock.on('message', (msg, rinfo) => {
      try {
        const payload = JSON.parse(msg.toString('utf8'))
        // 0.6.92 — TWO announcer families now share this channel:
        //   'blasti-local' — desktop/kiosk shells (main.js startLanBeacon),
        //   'blasti-phone' — the mobile app's native pairing beacon
        //     (BlastiNativeStatus.startPairingBeacon — the phone announcing
        //     "I am here and ready for pairing"; user request 0.6.92).
        if (!payload || !rinfo || !rinfo.address) return
        const svc = typeof payload.service === 'string' ? payload.service : ''
        if (svc !== 'blasti-local' && svc !== 'blasti-phone') return
        if (selfIps && selfIps.has(rinfo.address)) return // our own broadcast
        const name = typeof payload.name === 'string' && payload.name.trim()
          ? payload.name.trim().slice(0, 100)
          : (typeof payload.hostname === 'string' && payload.hostname
            ? payload.hostname.slice(0, 100)
            : `BLASTI @ ${rinfo.address}`)
        found.set(rinfo.address, {
          ip: rinfo.address,
          // The phone runs NO http server — port stays 0 (never probed).
          port: svc === 'blasti-phone'
            ? 0
            : Number(payload.httpPort) || Number(payload.port) || 3080,
          name,
          // 0.6.78 — pass through the BLASTI identity fields so the scan can
          // mark kiosk vs desktop mode, version and LAN-authority role.
          mode: typeof payload.mode === 'string' ? payload.mode : undefined,
          appVersion: typeof payload.appVersion === 'string' ? payload.appVersion : undefined,
          instanceId: typeof payload.instanceId === 'string' ? payload.instanceId : undefined,
          master: !!payload.master,
          role: typeof payload.role === 'string' ? payload.role : undefined,
          service: svc,
          uid: typeof payload.uid === 'string' ? payload.uid.slice(0, 64) : undefined,
          status: typeof payload.status === 'string' ? payload.status.slice(0, 40) : undefined,
          // 0.6.100 — CASCADE DISCOVERY: the announcing app shares the USB
          // peripherals (printers) attached to it, so a scan launched from ANY
          // branch device finds the branch's shared printer.
          peripherals: Array.isArray(payload.peripherals)
            ? payload.peripherals.slice(0, 12)
            : undefined,
        })
      } catch { /* non-JSON packet — ignore */ }
    })
    try {
      sock.bind(BEACON_UDP_PORT, () => {
        try { sock.setBroadcast(true) } catch { /* ignore */ }
      })
    } catch {
      finish() // port already taken (another scanner) — degrade silently
    }
  })
}

// ─── Protocol availability (for /discovery/protocols) ───────────────────────

function getProtocolAvailability() {
  const isLinux = process.platform === 'linux'
  const isMac = process.platform === 'darwin'
  const isWin = process.platform === 'win32'
  return [
    {
      name: 'ARP',
      status: 'available',
      description: isLinux
        ? 'Reads /proc/net/arp for live host inventory'
        : 'Uses `arp -a` for live host inventory',
    },
    {
      name: 'Ping',
      status: 'available',
      description: `ICMP echo sweep with ${PING_CONCURRENCY} concurrent workers (${PING_TIMEOUT_MS}ms timeout)`,
    },
    {
      name: 'TCP',
      status: 'available',
      description: `TCP-connect sweep (${TCP_SWEEP_CONCURRENCY} concurrent sockets, ${TCP_SWEEP_TIMEOUT_MS}ms timeout) on ports ${TCP_SWEEP_PORTS.map((t) => t.port).join(', ')} — finds Windows PCs (SMB 445 / RDP 3389 / WSD 5357), iPhones (62078), AirPlay (7000), Chromecast (8008/8009), Roku (8060) that drop ICMP`,
    },
    {
      name: 'mDNS',
      status: 'available',
      description: `DNS-SD multicast on ${MDNS_ADDR}:${MDNS_PORT} (${MDNS_SERVICE_TYPES.length} service types incl. phones, TVs, printers)`,
    },
    {
      name: 'SSDP',
      status: 'available',
      description: `UPnP M-SEARCH on ${SSDP_ADDR}:${SSDP_PORT} with device description fetch`,
    },
    {
      name: 'WS-Discovery',
      status: 'available',
      description: `WS-Discovery Probe on ${WSD_ADDR}:${WSD_PORT} — Windows PCs, network printers and NAS answer here even when they ignore ping, mDNS and SSDP`,
    },
    {
      name: 'BLASTI-mDNS',
      status: 'available',
      description: 'This instance answers mDNS queries for _blasti-kiosk._tcp / _blasti-desktop._tcp with its identity (deviceType, mode, appVersion) — other BLASTI devices find it with zero probing',
    },
    {
      name: 'rDNS/NBNS',
      status: 'available',
      description: 'Reverse-DNS (PTR) + NetBIOS Name Service (UDP 137) — resolves hostnames for ping-only devices that did not respond to mDNS/SSDP',
    },
    {
      name: 'DHCP',
      status: 'available',
      description: 'Reads dnsmasq.leases / dhcpd.leases — THE most reliable name source for Android phones (which do NOT advertise via mDNS)',
    },
    {
      name: 'HTTP',
      status: 'available',
      description: `Probes ports: ${SCAN_PORTS.join(', ')} — plain-HTTP GET with <title> extraction (${HTTP_CONCURRENCY} workers, ${HTTP_TIMEOUT_MS}ms) and raw TLS handshake + same-socket GET for HTTPS ports 443/8443 (self-signed tolerant, staged 900ms handshake / 700ms response). Runs LAST so mDNS/SSDP/rDNS/DHCP names are not overwritten by HTTP titles`,
    },
    {
      name: 'USB/CUPS',
      status: 'available',
      description: isLinux
        ? 'lpstat + lpinfo + lsusb — finds USB printers invisible to the network layer'
        : isMac
          ? 'lpstat + system_profiler SPUSBDataType — finds USB printers invisible to the network layer'
          : isWin
            ? 'PowerShell Get-Printer — finds local USB printers invisible to the network layer'
            : 'Local printer discovery via CUPS / USB enumeration',
    },
    {
      name: 'OUI-Lookup',
      status: 'available',
      description: 'MAC-address vendor fingerprinting (Apple, Samsung, Xiaomi, HP, Canon, Hisense, TCL, LG, …) for bare ARP entries. Also detects randomized MACs (Android 10+ / iOS 14+) and classifies them as phones.',
    },
    {
      name: 'UDP-BDP',
      status: 'unavailable',
      description: 'BLASTI UDP broadcast protocol — desktop app only (port 3081)',
    },
  ]
}

// ─── CommonJS exports ───────────────────────────────────────────────────────
// Mirrors every runtime export of apps/api/src/lib/discovery/scanner.ts
// plus `sourcePriority` (module-private in the TS source but
// required as a public export by the desktop local-api contract).

module.exports = {
  // Constants
  SCAN_PORTS,
  TCP_SWEEP_PORTS,
  BLASTI_API_PORTS,
  SCAN_DEADLINE_MS,
  // Network helpers
  getLocalSubnets,
  getNetworkInterfacesDetailed,
  // MAC OUI vendor lookup
  lookupMacVendor,
  isRandomizedMac,
  isPrinterMacVendor,
  // Probes
  readArpTable,
  parseArpOutput,
  pingSweep,
  pingHost,
  tcpProbePort,
  tcpSweep,
  mdnsQuery,
  ssdpDiscover,
  wsDiscover,
  parseWsDiscoveryXml,
  reverseDnsLookup,
  reverseDnsBatch,
  nbnsQueryHost,
  nbnsBatch,
  readDhcpLeases,
  httpProbe,
  httpsProbe,
  // 0.6.100 — cached local USB peripherals (beacon/identity/report source)
  getLocalPeripheralsCached,
  fetchUpnpDescription,
  discoverLocalPrinters,
  // BLASTI identification + self-advertisement
  blastiIdentifyProbe,
  startBlastiMdnsAdvertiser,
  stopBlastiMdnsAdvertiser,
  setBlastiMdnsIdentity,
  getBlastiMdnsIdentity,
  // Name cleaning / scoring
  cleanReverseDnsHostname,
  cleanDhcpHostname,
  cleanMdnsName,
  isVirtualPrinterName,
  nameQuality,
  // Fingerprinting + orchestration
  fingerprintDevice,
  isSignalBackedDevice,
  runDiscoveryScan,
  sourcePriority,
  getProtocolAvailability,
}
