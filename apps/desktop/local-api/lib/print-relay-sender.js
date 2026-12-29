// print-relay-sender.js — KIOSK/SOURCE-PC SIDE of the dedicated print service
// (0.6.118).
//
// User mandate: "the kiosk sends a printer request with the related ticket
// information to the master PC, which triggers the printing using the
// connected and selected printer (a dedicated service that SENDS the ticket
// information and another dedicated service that handles the information and
// prints the ticket)". This module IS the sender service: it packages the
// ticket payload and delivers it to the master/host PC over the LAN —
// device-to-device, no cloud — then reports the real print outcome.
//
// Predetermined transport (see lib/lan-ports.js — the canonical port map):
//   1. the master/host PC's DEDICATED print-relay listener on :3083 (POST
//      /print-job), then
//   2. the compat route on the main API :3080 (POST
//      /api/agency-devices/host/print-job).
// Two bounded rounds over both ports ride out a momentary Wi-Fi hiccup
// without ever blocking the kiosk UI for long.
//
// Also answers "WHERE is the master PC": resolveMasterPcAddress() reads the
// LAN-authority election (live MASTER peer beacon) with a live-beacon
// fallback — the kiosk never guesses addresses.

'use strict'

const { printRelayTargetPorts, printRelayRequestPath, BLASTI_LAN_PORTS } = require('./lan-ports')

// ─── Sent-job ledger (observability for the Logs Manager) ───────────────────

const sentLedger = []
const SENT_LEDGER_MAX = 50

function pushSentLedger(entry) {
  sentLedger.push(entry)
  if (sentLedger.length > SENT_LEDGER_MAX) sentLedger.shift()
}

/** Recent sender outcomes (newest last) for status surfaces. */
function getSentPrintJobs() {
  return sentLedger.slice(-20)
}

function attemptPost(url, body, headers, timeoutMs) {
  return new Promise((resolve) => {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), timeoutMs)
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: ctl.signal,
    })
      .then(async (res) => {
        clearTimeout(timer)
        const data = await res.json().catch(() => null)
        resolve({ status: res.status, ok: res.ok, data })
      })
      .catch(() => {
        clearTimeout(timer)
        resolve({ status: 0, ok: false, data: null })
      })
  })
}

/**
 * Deliver a print job to a master/host PC. Returns:
 *   { ok: true,  via, host, port, jobId, attempts }
 *   { ok: false, error, host, attempts }
 */
async function submitPrintJob(opts) {
  const hostIp = opts && opts.hostIp
  const token = (opts && opts.token) || ''
  // Per-ATTEMPT budget: a reachable-but-closed port answers instantly
  // (ECONNREFUSED); a dropped/non-routable host is bounded by this abort.
  // One round over both ports keeps the kiosk button responsive (~12s worst
  // case when the master is fully unreachable, sub-second when healthy).
  const timeoutMs = (opts && Number(opts.timeoutMs) > 0) ? Number(opts.timeoutMs) : 6000
  const rounds = (opts && Number(opts.rounds) > 0) ? Number(opts.rounds) : 1
  const log = opts && typeof opts.log === 'function' ? opts.log : null
  const jobId = (opts && opts.jobId) || `pr-${Date.now()}-${Math.floor(Math.random() * 1e6)}`

  // 0.8.00 SECURITY: strict RFC1918 IPv4 check (reject invalid octets + public IPs)
  const ipMatch = String(hostIp || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  const ipOctets = ipMatch ? [Number(ipMatch[1]), Number(ipMatch[2]), Number(ipMatch[3]), Number(ipMatch[4])] : null
  const isStrictPrivate = Boolean(
    ipOctets &&
    ipOctets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255) &&
    (ipOctets[0] === 10 ||
      ipOctets[0] === 127 ||
      (ipOctets[0] === 192 && ipOctets[1] === 168) ||
      (ipOctets[0] === 172 && ipOctets[1] >= 16 && ipOctets[1] <= 31))
  )
  if (!isStrictPrivate) {
    return { ok: false, error: 'invalid or non-LAN master/host address', host: hostIp || null, attempts: 0 }
  }

  const body = {
    printerName: (opts && opts.printerName) || undefined,
    cupsName: (opts && opts.cupsName) || undefined,
    ticket: (opts && opts.ticket) || undefined,
    escposBase64: (opts && opts.escposBase64) || undefined,
    jobId,
    source: (opts && opts.source) || 'kiosk',
  }
  const headers = token ? { Authorization: 'Bearer ' + token } : {}

  const configuredPort = opts && Number(opts.hostPort) > 0 && Number(opts.hostPort) <= 65535 ? Number(opts.hostPort) : 0
  const basePorts = printRelayTargetPorts()
  const ports = configuredPort > 0 && !basePorts.includes(configuredPort)
    ? [configuredPort, ...basePorts]
    : basePorts
  let attempts = 0
  let lastError = 'all print-relay ports unreachable'
  for (let round = 1; round <= rounds; round++) {
    for (const port of ports) {
      attempts += 1
      const url = `http://${hostIp}:${port}${printRelayRequestPath(port)}`
      const res = await attemptPost(url, body, headers, timeoutMs)
      if (res.ok && res.data && res.data.success) {
        pushSentLedger({ jobId, host: `${hostIp}:${port}`, ok: true, via: res.data.via, ticketNumber: (opts && opts.ticket && opts.ticket.ticketNumber) || undefined, finishedAt: new Date().toISOString() })
        try { log && log(`print job ${jobId} delivered to ${hostIp}:${port} via ${res.data.via || 'print-relay'}`) } catch { /* log only */ }
        return { ok: true, via: res.data.via || 'print-relay', host: `${hostIp}:${port}`, port, jobId, attempts }
      }
      // A 4xx the master UNDERSTOOD means the listener is alive: auth/token
      // problems will not improve by hammering other ports — surface it.
      if (res.status === 401 || res.status === 400) {
        const err = (res.data && res.data.error) || `master rejected the job (${res.status})`
        pushSentLedger({ jobId, host: `${hostIp}:${port}`, ok: false, error: err, finishedAt: new Date().toISOString() })
        return { ok: false, error: err, host: `${hostIp}:${port}`, attempts }
      }
      lastError = (res.data && res.data.error) || `${hostIp}:${port} unreachable (status ${res.status || 'net'})`
    }
    if (round < rounds) await new Promise((r) => setTimeout(r, 600))
  }
  pushSentLedger({ jobId, host: `${hostIp}:*`, ok: false, error: lastError, finishedAt: new Date().toISOString() })
  return { ok: false, error: lastError, host: `${hostIp}:*`, attempts }
}

/**
 * Resolve the MASTER PC for this workspace from the LAN-authority election.
 * Priority: THIS machine when it IS the elected master (loopback — never
 * relay a job away from the master) → the elected live MASTER peer → a live
 * MASTER-role beacon → any live desktop beacon. 0.7.16 (audit P1-4): phone
 * beacons (deviceType 'phone') are no longer print targets, and the master
 * no longer relays its kiosk's jobs to a random peer.
 */
function resolveMasterPcAddress(expectedAgencyId) {
  try {
    const authority = require('./lan-authority')
    const snap = typeof authority.statusSnapshot === 'function' ? authority.statusSnapshot() : null
    if (snap && snap.role === 'MASTER' && snap.lanIp) {
      return {
        ip: '127.0.0.1',
        port: Number(snap.lanPort) > 0 ? snap.lanPort : BLASTI_LAN_PORTS.HTTP_API,
        name: snap.name || null,
        via: 'self-master',
      }
    }
    const master = typeof authority.activeMasterPeer === 'function' ? authority.activeMasterPeer() : null
    if (master && master.ip) {
      return { ip: master.ip, port: Number(master.port) > 0 ? master.port : BLASTI_LAN_PORTS.HTTP_API, name: master.name || null, via: 'elected-master' }
    }
    const beacons = typeof authority.getLiveBlastiBeacons === 'function' ? authority.getLiveBlastiBeacons() : []
    const isPrintableDesktop = (b) => {
      const t = String((b && b.deviceType) || '').toLowerCase()
      if (!t || t === 'kiosk' || t === 'phone') return false
      if (expectedAgencyId && b.agencyId && b.agencyId !== expectedAgencyId) return false
      return true
    }
    for (const b of beacons) {
      const ip = b.ip || b.lanIp
      if (ip && isPrintableDesktop(b) && String(b.role || '').toUpperCase() === 'MASTER') {
        return { ip, port: Number(b.httpPort) > 0 ? b.httpPort : BLASTI_LAN_PORTS.HTTP_API, name: b.name || null, via: 'live-beacon' }
      }
    }
    for (const b of beacons) {
      const ip = b.ip || b.lanIp
      if (ip && isPrintableDesktop(b)) {
        return { ip, port: Number(b.httpPort) > 0 ? b.httpPort : BLASTI_LAN_PORTS.HTTP_API, name: b.name || null, via: 'live-beacon' }
      }
    }
  } catch { /* authority not booted — caller falls back to its own knowledge */ }
  return null
}

module.exports = {
  submitPrintJob,
  resolveMasterPcAddress,
  getSentPrintJobs,
}
