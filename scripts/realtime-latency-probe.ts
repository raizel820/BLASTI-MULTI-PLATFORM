/**
 * realtime-latency-probe.ts — performance round 0.7.19 measurement harness.
 *
 * Measures the end-to-end latency of the real-time paths that the audit
 * flagged, BEFORE and AFTER the in-process emit fast path + cache work:
 *
 *   1. chat:message push RTT   — HTTP POST message → Socket.IO delivery on
 *                                 a second live client (P50/P95 over N sends).
 *   2. chat:receipt push RTT   — POST /read → receipt event on the sender.
 *   3. GET /api/chat/conversations — the list every chat event refreshes.
 *   4. POST /emit (loopback)   — the pure HTTP hop the emit helpers paid per
 *                                 event before the in-process fast path.
 *   5. GET /api/agency-devices/public/queue-status — the 5 s TV poll.
 *
 * Uses the week-simulation session cache (/tmp/chat-sim-tokens.json) — run
 * scripts/chat-e2e-week-simulation.ts once before this probe.
 *
 * Output: console table + /tmp/realtime-latency-<label>.json
 */
import { readFileSync, writeFileSync } from 'fs'
import { io, type Socket } from 'socket.io-client'

const API = 'http://127.0.0.1:3003'
const LABEL = process.argv[2] || 'run'
const N = Number(process.env.PROBE_N || 20)

interface SimToken { token: string; user: { id: string; username: string } }
const cache: Record<string, SimToken> = JSON.parse(readFileSync('/tmp/chat-sim-tokens.json', 'utf8'))
const owner = cache.owner
const agent = cache['chat-sim-agent-1']
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || 'blast1-internal-secret-dev'

async function apiJson<T = Record<string, unknown>>(path: string, token?: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
  })
  const body = (await res.json().catch(() => ({}))) as T
  return { status: res.status, body }
}

function pct(samples: number[]): { p50: number; p95: number; mean: number; max: number } {
  const s = [...samples].sort((a, b) => a - b)
  const at = (q: number) => s[Math.min(s.length - 1, Math.floor(q * s.length))]
  return { p50: at(0.5), p95: at(0.95), mean: s.reduce((x, y) => x + y, 0) / s.length, max: s[s.length - 1] }
}

async function waitSocketConnect(socket: Socket): Promise<void> {
  if (socket.connected) return
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('socket connect timeout')), 10_000)
    socket.once('connect', () => { clearTimeout(t); resolve() })
    // Only re-kick when the engine is fully down — calling connect() mid-
    // handshake restarts it and races the auth upgrade.
    if (socket.disconnected) socket.connect()
  })
  // Settle: let the server-side async handshake auth (_authReady) finish
  // before the first join — a join emitted in the same tick as connect can
  // time out waiting on the auth race.
  await new Promise((r) => setTimeout(r, 350))
}

async function main(): Promise<void> {
  const results: Record<string, { p50: number; p95: number; mean: number; max: number; unit: string }> = {}

  // ── setup: direct conversation owner ↔ agent-1, both sockets live ──
  const created = await apiJson<{ conversationId: string }>('/api/chat/conversations', owner.token, {
    method: 'POST',
    body: JSON.stringify({ type: 'direct', memberIds: [agent.user.id] }),
  })
  if (created.status !== 200 || !created.body.conversationId) throw new Error(`conversation setup failed: ${created.status}`)
  const convId = created.body.conversationId

  const ownerSock: Socket = io(API, { auth: { token: owner.token }, transports: ['websocket'], reconnection: false })
  const agentSock: Socket = io(API, { auth: { token: agent.token }, transports: ['websocket'], reconnection: false })
  await waitSocketConnect(ownerSock)
  await waitSocketConnect(agentSock)
  // join:conversation takes a BARE conversation id + ack — verify both joins.
  const joinAck = (sock: Socket, who: string) => new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`join:conversation timeout (${who})`)), 8000)
    sock.emit('join:conversation', convId, (r: { ok: boolean; error?: string }) => {
      clearTimeout(t)
      if (r?.ok) resolve(); else reject(new Error(`join failed (${who}): ${r?.error ?? JSON.stringify(r)}`))
    })
  })
  await joinAck(ownerSock, 'owner')
  await joinAck(agentSock, 'agent')

  // ── 1. chat:message push RTT ──
  {
    const samples: number[] = []
    for (let i = 0; i < N; i++) {
      // Listener MUST be attached before the POST — the server emits before
      // the HTTP response returns.
      const delivery = new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => { agentSock.off('chat:message', onMsg); reject(new Error('chat:message delivery timeout')) }, 8000)
        const onMsg = (payload: unknown) => {
          const evt = payload as { conversationId?: string; data?: { id?: string } }
          if (evt?.data?.id) { clearTimeout(t); agentSock.off('chat:message', onMsg); resolve() }
        }
        agentSock.on('chat:message', onMsg)
      })
      const t0 = performance.now()
      const sent = await apiJson<{ message?: { id: string } }>(`/api/chat/conversations/${convId}/messages`, owner.token, {
        method: 'POST',
        body: JSON.stringify({ body: `probe ${LABEL} #${i}` }),
      })
      if (![200, 201].includes(sent.status) || !sent.body.message?.id) throw new Error(`send failed: ${sent.status}`)
      await delivery
      samples.push(performance.now() - t0)
    }
    results.chatMessagePushRtt = { ...pct(samples), unit: 'ms' }
  }

  // ── 2. chat:receipt push RTT (agent marks read → owner socket) ──
  {
    const samples: number[] = []
    for (let i = 0; i < Math.min(N, 10); i++) {
      const sent = await apiJson<{ message?: { id: string } }>(`/api/chat/conversations/${convId}/messages`, owner.token, {
        method: 'POST', body: JSON.stringify({ body: `probe-receipt ${LABEL} #${i}` }),
      })
      if (![200, 201].includes(sent.status)) throw new Error(`receipt setup send failed: ${sent.status}`)
      const receipt = new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => { ownerSock.off('chat:receipt', onRcpt); reject(new Error('chat:receipt delivery timeout')) }, 8000)
        const onRcpt = (payload: unknown) => {
          const evt = payload as { conversationId?: string; data?: { userId?: string } }
          if (evt?.conversationId === convId && evt.data?.userId === agent.user.id) { clearTimeout(t); ownerSock.off('chat:receipt', onRcpt); resolve() }
        }
        ownerSock.on('chat:receipt', onRcpt)
      })
      const t0 = performance.now()
      const rd = await apiJson(`/api/chat/conversations/${convId}/read`, agent.token, { method: 'POST', body: JSON.stringify({}) })
      if (rd.status !== 200) throw new Error(`read failed: ${rd.status}`)
      await receipt
      samples.push(performance.now() - t0)
    }
    results.chatReceiptPushRtt = { ...pct(samples), unit: 'ms' }
  }

  // ── 3. GET conversations ──
  {
    const samples: number[] = []
    for (let i = 0; i < N; i++) {
      const t0 = performance.now()
      const r = await apiJson('/api/chat/conversations', agent.token)
      if (r.status !== 200) throw new Error('conversations failed')
      samples.push(performance.now() - t0)
    }
    results.getConversations = { ...pct(samples), unit: 'ms' }
  }

  // ── 4. POST /emit loopback hop (the per-event overhead being removed) ──
  {
    const samples: number[] = []
    for (let i = 0; i < N; i++) {
      const t0 = performance.now()
      const res = await fetch(`${API}/emit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-internal-secret': INTERNAL_SECRET },
        body: JSON.stringify({ type: 'agency:updated', agencyId: 'probe-no-room', data: { probe: i } }),
      })
      if (!res.ok) throw new Error(`/emit failed: ${res.status}`)
      samples.push(performance.now() - t0)
    }
    results.loopbackEmitHttp = { ...pct(samples), unit: 'ms' }
  }

  // ── 5. public TV queue-status poll ──
  {
    const agencyOfOwner = await apiJson<{ user?: { agencyId?: string } }>('/api/auth/me', owner.token)
    const agencyId = agencyOfOwner.body?.user?.agencyId
      ?? (await apiJson<{ agencies?: Array<{ id: string }> }>('/api/agencies', owner.token)).body?.agencies?.[0]?.id
    if (agencyId) {
      const samples: number[] = []
      for (let i = 0; i < N; i++) {
        const t0 = performance.now()
        const res = await fetch(`${API}/api/agency-devices/public/queue-status?agencyId=${agencyId}`)
        if (!res.ok) throw new Error(`queue-status failed: ${res.status}`)
        await res.json()
        samples.push(performance.now() - t0)
      }
      results.tvQueueStatusPoll = { ...pct(samples), unit: 'ms' }
    }
  }

  ownerSock.disconnect(); agentSock.disconnect()

  console.log(`\n═══ realtime latency probe — ${LABEL} (N=${N}) ═══`)
  for (const [name, r] of Object.entries(results)) {
    console.log(`  ${name.padEnd(24)} p50=${r.p50.toFixed(1).padStart(7)}ms  p95=${r.p95.toFixed(1).padStart(7)}ms  mean=${r.mean.toFixed(1).padStart(7)}ms  max=${r.max.toFixed(1).padStart(7)}ms`)
  }
  writeFileSync(`/tmp/realtime-latency-${LABEL}.json`, JSON.stringify({ label: LABEL, at: new Date().toISOString(), results }, null, 2))
}

main()
  .then(() => process.exit(0))
  .catch((err) => { console.error('PROBE CRASHED:', err instanceof Error ? err.message : err); process.exit(1) })
