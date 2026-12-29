/**
 * @blasti/api — Zero-dependency SMTP client (STARTTLS / SMTPS)
 *
 * Implements transactional email delivery over an Algerian SMTP relay such as
 * HOSTARTS SMTP Relay (`relay.hostarts.dz:587`, STARTTLS) or a self-hosted
 * Postfix/Stalwart node, without adding external npm dependencies.
 *
 * Supports:
 *   - Implicit TLS on port 465
 *   - STARTTLS upgrade on port 587 (required for authenticated relays)
 *   - AUTH PLAIN and AUTH LOGIN
 *   - UTF-8 Base64 encoded Subject + multipart/alternative (text + html)
 */

import net from 'net'
import tls from 'tls'
import { randomUUID } from 'crypto'

export interface SmtpConfig {
  host: string
  port: number
  user?: string
  pass?: string
  from: string
  secure?: boolean
  timeoutMs?: number
}

export interface SmtpMessage {
  to: string | string[]
  subject: string
  text?: string
  html?: string
  replyTo?: string
}

export interface SmtpSendResult {
  success: boolean
  providerMessageId?: string
  error?: string
  responseRaw?: string
}

function encodeHeaderUtf8(value: string): string {
  if (/^[\x20-\x7E]*$/.test(value)) return value
  return `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`
}

function extractAddress(from: string): string {
  const m = from.match(/<([^>]+)>/)
  return (m ? m[1] : from).trim()
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim()
}

function dotStuff(body: string): string {
  return body.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..')
}

function chunkBase64(str: string): string {
  const b64 = Buffer.from(str, 'utf8').toString('base64')
  return b64.replace(/.{1,76}/g, '$&\r\n').trimEnd()
}

function buildMimeMessage(cfg: SmtpConfig, msg: SmtpMessage, messageId: string): string {
  const toList = Array.isArray(msg.to) ? msg.to : [msg.to]
  const headers: string[] = [
    `Date: ${new Date().toUTCString()}`,
    `From: ${sanitizeHeaderValue(cfg.from)}`,
    `To: ${toList.map(sanitizeHeaderValue).join(', ')}`,
    `Subject: ${encodeHeaderUtf8(sanitizeHeaderValue(msg.subject))}`,
    `Message-ID: <${messageId}>`,
    `MIME-Version: 1.0`,
  ]
  if (msg.replyTo) headers.push(`Reply-To: ${sanitizeHeaderValue(msg.replyTo)}`)

  if (msg.text && msg.html) {
    const boundary = `=_blasti_${randomUUID().replace(/-/g, '')}`
    headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`)
    return (
      headers.join('\r\n') +
      `\r\n\r\n--${boundary}\r\n` +
      `Content-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
      `${chunkBase64(msg.text)}\r\n\r\n--${boundary}\r\n` +
      `Content-Type: text/html; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n` +
      `${chunkBase64(msg.html)}\r\n\r\n--${boundary}--\r\n`
    )
  }

  if (msg.html) {
    headers.push(`Content-Type: text/html; charset=UTF-8`)
    headers.push(`Content-Transfer-Encoding: base64`)
    return `${headers.join('\r\n')}\r\n\r\n${chunkBase64(msg.html)}\r\n`
  }

  headers.push(`Content-Type: text/plain; charset=UTF-8`)
  headers.push(`Content-Transfer-Encoding: base64`)
  return `${headers.join('\r\n')}\r\n\r\n${chunkBase64(msg.text ?? '')}\r\n`
}

interface SmtpLineReader {
  readResponse: () => Promise<{ code: number; lines: string[]; raw: string }>
  write: (data: string) => void
  replaceSocket: (newSocket: net.Socket | tls.TLSSocket) => void
  close: () => void
}

function createLineReader(initialSocket: net.Socket | tls.TLSSocket, timeoutMs: number): SmtpLineReader {
  let socket = initialSocket
  let buffer = ''
  let pending: { resolve: (r: { code: number; lines: string[]; raw: string }) => void; reject: (e: Error) => void } | null = null
  let currentLines: string[] = []
  let closed = false

  const failPending = (err: Error) => {
    if (pending) {
      const p = pending
      pending = null
      p.reject(err)
    }
  }

  const onData = (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let idx: number
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '')
      buffer = buffer.slice(idx + 1)
      currentLines.push(line)
      // SMTP multi-line responses use "NNN-..." until final "NNN ..."
      if (/^\d{3}( |$)/.test(line)) {
        const code = Number.parseInt(line.slice(0, 3), 10)
        const lines = currentLines
        currentLines = []
        if (pending) {
          const p = pending
          pending = null
          p.resolve({ code, lines, raw: lines.join('\n') })
        }
      }
    }
  }

  const onError = (err: Error) => failPending(err)
  const onClose = () => {
    closed = true
    failPending(new Error('SMTP connection closed unexpectedly'))
  }

  const attach = (s: net.Socket | tls.TLSSocket) => {
    s.setTimeout(timeoutMs, () => failPending(new Error(`SMTP timeout after ${timeoutMs}ms`)))
    s.on('data', onData)
    s.on('error', onError)
    s.on('close', onClose)
  }

  const detach = (s: net.Socket | tls.TLSSocket) => {
    s.off('data', onData)
    s.off('error', onError)
    s.off('close', onClose)
  }

  attach(socket)

  return {
    readResponse() {
      if (closed) return Promise.reject(new Error('SMTP connection is closed'))
      return new Promise((resolve, reject) => {
        pending = { resolve, reject }
      })
    },
    write(data: string) {
      socket.write(data)
    },
    replaceSocket(newSocket: net.Socket | tls.TLSSocket) {
      detach(socket)
      socket = newSocket
      attach(socket)
    },
    close() {
      closed = true
      try { socket.end() } catch { /* ignore */ }
      try { socket.destroy() } catch { /* ignore */ }
    },
  }
}

async function sendCommand(reader: SmtpLineReader, cmd: string, expectedCodes: number[]): Promise<{ code: number; lines: string[]; raw: string }> {
  reader.write(`${cmd}\r\n`)
  const res = await reader.readResponse()
  if (!expectedCodes.includes(res.code)) {
    throw new Error(`SMTP command "${cmd.split(' ')[0]}" failed (${res.code}): ${res.raw.slice(0, 300)}`)
  }
  return res
}

/**
 * Send one email over SMTP (STARTTLS on 587 / TLS on 465).
 */
export async function sendSmtpEmail(cfg: SmtpConfig, msg: SmtpMessage): Promise<SmtpSendResult> {
  const timeoutMs = cfg.timeoutMs ?? 15000
  const implicitTls = cfg.secure ?? cfg.port === 465
  const fromAddr = extractAddress(cfg.from)
  const recipients = (Array.isArray(msg.to) ? msg.to : [msg.to]).map(extractAddress).filter(Boolean)
  if (recipients.length === 0) {
    return { success: false, error: 'SMTP_NO_RECIPIENTS' }
  }

  const domain = fromAddr.split('@')[1] || 'blastidz.online'
  const messageId = `${randomUUID()}@${domain}`

  let reader: SmtpLineReader | null = null
  try {
    const rawSocket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      const s = implicitTls
        ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host, rejectUnauthorized: true })
        : net.connect({ host: cfg.host, port: cfg.port })
      const timer = setTimeout(() => {
        s.destroy()
        reject(new Error(`SMTP connect timeout after ${timeoutMs}ms`))
      }, timeoutMs)
      s.once(implicitTls ? 'secureConnect' : 'connect', () => {
        clearTimeout(timer)
        resolve(s)
      })
      s.once('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
    })

    reader = createLineReader(rawSocket, timeoutMs)

    const banner = await reader.readResponse()
    if (banner.code !== 220) {
      throw new Error(`SMTP bad banner (${banner.code}): ${banner.raw.slice(0, 200)}`)
    }

    let ehlo = await sendCommand(reader, `EHLO ${domain}`, [250])

    // Upgrade plain TCP connection to TLS on port 587 (or whenever advertised).
    if (!implicitTls && /STARTTLS/i.test(ehlo.raw)) {
      await sendCommand(reader, 'STARTTLS', [220])
      const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
        const s = tls.connect({ socket: rawSocket as net.Socket, servername: cfg.host, rejectUnauthorized: true })
        s.once('secureConnect', () => resolve(s))
        s.once('error', reject)
      })
      reader.replaceSocket(tlsSocket)
      ehlo = await sendCommand(reader, `EHLO ${domain}`, [250])
    } else if (!implicitTls && cfg.user && cfg.pass && process.env.NODE_ENV === 'production') {
      throw new Error('SMTP server did not advertise STARTTLS — refusing plaintext auth in production')
    }

    // Authenticate when credentials are provided.
    if (cfg.user && cfg.pass) {
      if (/AUTH[^\r\n]*PLAIN/i.test(ehlo.raw)) {
        const token = Buffer.from(`\0${cfg.user}\0${cfg.pass}`, 'utf8').toString('base64')
        await sendCommand(reader, `AUTH PLAIN ${token}`, [235])
      } else {
        await sendCommand(reader, 'AUTH LOGIN', [334])
        await sendCommand(reader, Buffer.from(cfg.user, 'utf8').toString('base64'), [334])
        await sendCommand(reader, Buffer.from(cfg.pass, 'utf8').toString('base64'), [235])
      }
    }

    await sendCommand(reader, `MAIL FROM:<${fromAddr}>`, [250])
    for (const rcpt of recipients) {
      await sendCommand(reader, `RCPT TO:<${rcpt}>`, [250, 251])
    }
    await sendCommand(reader, 'DATA', [354])
    const mime = dotStuff(buildMimeMessage(cfg, msg, messageId))
    reader.write(`${mime}\r\n.\r\n`)
    const done = await reader.readResponse()
    if (done.code !== 250) {
      throw new Error(`SMTP DATA rejected (${done.code}): ${done.raw.slice(0, 300)}`)
    }
    try { reader.write('QUIT\r\n') } catch { /* ignore */ }
    return { success: true, providerMessageId: messageId, responseRaw: done.raw.slice(0, 200) }
  } catch (err) {
    return { success: false, error: err instanceof Error ? err.message : 'SMTP_SEND_FAILED' }
  } finally {
    reader?.close()
  }
}
