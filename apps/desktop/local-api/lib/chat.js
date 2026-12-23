/**
 * BLASTI Desktop — LOCAL CHAT ENGINE (0.7.17)
 * ═══════════════════════════════════════════════════════════════════════════
 * Same REST contract as apps/api/src/routes/chat.ts, running against the
 * LOCAL SQLite mirror. This is what makes "local-network-only" chat work:
 * the Master PC stores conversations/messages/attachments on the agency's
 * own machine, and LAN devices (phones/second PCs) reach it through the
 * desktop's LAN-bound :3080 API.
 *
 * Differences vs the cloud engine (deliberate):
 *   · profile 'lan' — heavier size caps (the traffic never leaves the LAN);
 *   · cloud-copy retention does NOT apply (the agency's own disk is the
 *     archive) — the /settings route reports retentionHours: null;
 *   · subscription gate reads the MIRRORED plan row (fail-open when the
 *     catalog is missing — mirrors the cloud plan-benefits fail-open rule).
 *
 * Security parity with the cloud engine: auth + agency resolution + per-
 * request conversation-membership check + magic-byte sniffing + kind
 * whitelists + size caps + quotas + member-only attachment serving + E2EE
 * opaque passthrough.
 */

const path = require('path')
const fs = require('fs')
const crypto = require('crypto')

// ─── Security primitives (port of apps/api/src/lib/chat-security.ts) ────────

const CHAT_MIME_BY_EXT = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', bmp: 'image/bmp',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg',
  wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', '3gp': 'video/3gpp', mkv: 'video/x-matroska',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', zip: 'application/zip',
}

const CHAT_KIND_EXTENSIONS = {
  image: new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp']),
  audio: new Set(['mp3', 'ogg', 'oga', 'opus', 'wav', 'm4a', 'aac']),
  video: new Set(['mp4', 'm4v', 'webm', '3gp', 'mkv']),
  file: new Set(['pdf', 'txt', 'csv', 'json', 'docx', 'xlsx', 'pptx', 'doc', 'xls', 'zip']),
}

const CHAT_KINDS = ['image', 'audio', 'video', 'file']

function envMb(name, fallback) {
  const raw = process.env[name]
  if (!raw) return fallback
  const n = parseFloat(raw)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

const MB = 1024 * 1024
const CHAT_SIZE_CAPS = {
  cloud: { image: 15 * MB, audio: 25 * MB, video: 100 * MB, file: 25 * MB },
  lan: { image: 30 * MB, audio: 50 * MB, video: 300 * MB, file: 200 * MB },
}

function chatMaxBytes(kind, profile) {
  return CHAT_SIZE_CAPS[profile][kind]
}

function chatDailyQuotaBytes(profile) {
  return profile === 'cloud' ? 500 * MB : 5 * 1024 * MB
}

const CHAT_MAX_ATTACHMENTS_PER_MESSAGE = 6
const CHAT_MAX_BODY_CHARS = 8000
const CHAT_MAX_ENCRYPTED_BODY_CHARS = 16384
const E2EE_ENVELOPE_RE = /^v1\.[A-Za-z0-9+/]{16,24}={0,2}\.[A-Za-z0-9+/]+=*$/

function isPlausibleE2eeEnvelope(body) {
  return typeof body === 'string' && body.length > 0 && body.length <= CHAT_MAX_ENCRYPTED_BODY_CHARS && E2EE_ENVELOPE_RE.test(body)
}

function isPlausibleWrappedKey(wrapped) {
  return (
    typeof wrapped === 'string' &&
    wrapped.length >= 64 &&
    wrapped.length <= 1200 &&
    /^v1\.[A-Za-z0-9+/]{100,600}={0,2}\.[A-Za-z0-9+/]{16,24}={0,2}\.[A-Za-z0-9+/]+=*$/.test(wrapped)
  )
}

function isPlausiblePublicKey(pub) {
  return typeof pub === 'string' && pub.length >= 100 && pub.length <= 512 && /^[A-Za-z0-9+/]+=*$/.test(pub)
}

function isPlausibleDeviceId(id) {
  return typeof id === 'string' && id.length >= 6 && id.length <= 128 && /^[A-Za-z0-9_.:-]+$/.test(id)
}

function sanitizeChatText(text, maxLen) {
  return String(text == null ? '' : text)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .slice(0, maxLen)
}

function sanitizeChatFileName(name, validatedExt) {
  const base = String(name == null ? '' : name)
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .trim()
    .slice(0, 120 - validatedExt.length - 1)
  if (!base) return 'attachment.' + validatedExt
  const withoutExt = base.replace(/\.[^.]{0,10}$/, '')
  return (withoutExt || 'attachment') + '.' + validatedExt
}

function makeFilename(ext) {
  return `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`
}

/** Magic-byte family sniff (port of sniffChatMime — see chat-security.ts). */
function sniffChatMime(buf) {
  if (!buf || buf.length < 12) return null
  const ascii = (start, s) => buf.subarray(start, start + s.length).toString('latin1') === s
  if (ascii(0, 'MZ')) return 'executable/pe'
  if (buf[0] === 0x7f && ascii(1, 'ELF')) return 'executable/elf'
  if ((buf[0] === 0xfe && buf[1] === 0xed && buf[2] === 0xfa && (buf[3] === 0xce || buf[3] === 0xcf)) ||
      (buf[3] === 0xfe && buf[2] === 0xed && buf[1] === 0xfa && (buf[0] === 0xce || buf[0] === 0xcf)) ||
      (buf[0] === 0xca && buf[1] === 0xfe && buf[2] === 0xba && buf[3] === 0xbe)) return 'executable/mach-o'
  if (buf[0] === 0x23 && buf[1] === 0x21) return 'executable/shebang'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf[0] === 0x89 && ascii(1, 'PNG')) return 'image/png'
  if (ascii(0, 'GIF87a') || ascii(0, 'GIF89a')) return 'image/gif'
  if (ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp'
  if (ascii(0, 'BM') && buf.length > 32) return 'image/bmp'
  if (ascii(0, 'ID3')) return 'audio/mpeg'
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'audio/mpeg'
  if (ascii(0, 'OggS')) return 'audio/ogg'
  if (ascii(0, 'RIFF') && ascii(8, 'WAVE')) return 'audio/wav'
  if (ascii(4, 'ftyp')) {
    const brand = buf.subarray(8, 12).toString('latin1')
    if (brand.startsWith('3g')) return 'video/3gpp'
    if (brand.startsWith('M4A')) return 'audio/mp4'
    if (brand.startsWith('M4V')) return 'video/mp4'
    return 'video/mp4'
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'video/x-matroska'
  if (ascii(0, '%PDF')) return 'application/pdf'
  if (ascii(0, 'PK\u0003\u0004') || ascii(0, 'PK\u0005\u0006') || ascii(0, 'PK\u0007\u0008')) {
    const head = buf.subarray(0, Math.min(64, buf.length)).toString('latin1')
    if (head.includes('word/')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    if (head.includes('xl/')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    if (head.includes('ppt/')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    return 'application/zip'
  }
  let bad = 0
  for (let i = 0; i < Math.min(512, buf.length); i++) {
    const ch = buf[i]
    if (ch === 0) return null
    if (ch < 0x09 || (ch > 0x0d && ch < 0x20)) bad++
  }
  if (bad === 0) return 'text/plain'
  return null
}

function validateChatUpload(buffer, declaredName, declaredKind, profile) {
  if (!buffer || buffer.length === 0) return { ok: false, error: 'Empty file' }
  if (!CHAT_KINDS.includes(declaredKind)) return { ok: false, error: 'Unknown attachment kind' }
  if (buffer.length > chatMaxBytes(declaredKind, profile)) {
    return { ok: false, error: `File too large — ${declaredKind} limit is ${Math.round(chatMaxBytes(declaredKind, profile) / MB)}MB` }
  }
  const m = String(declaredName || '').toLowerCase().match(/\.([a-z0-9]{1,10})$/)
  const ext = m ? m[1] : ''
  if (!ext || !CHAT_KIND_EXTENSIONS[declaredKind].has(ext)) {
    return { ok: false, error: `Extension ".${ext || '?'}" not allowed for ${declaredKind} attachments` }
  }
  const sniffed = sniffChatMime(buffer)
  if (!sniffed) return { ok: false, error: 'Unrecognized or unsupported file format' }
  if (sniffed.startsWith('executable/')) return { ok: false, error: 'Executable files are not allowed' }
  const containerLatitude = sniffed === 'video/mp4' || sniffed === 'video/3gpp' || sniffed === 'video/x-matroska' || sniffed === 'audio/mp4'
  // Images require an EXACT codec match (jpeg bytes renamed .png = polyglot).
  const canonical = CHAT_MIME_BY_EXT[ext]
  const familyOk =
    (declaredKind === 'image' && sniffed === canonical) ||
    (declaredKind === 'audio' && (sniffed.startsWith('audio/') || containerLatitude)) ||
    (declaredKind === 'video' && (sniffed.startsWith('video/') || containerLatitude)) ||
    (declaredKind === 'file' &&
      (sniffed === 'application/pdf' || sniffed.startsWith('text/') || sniffed === 'application/json' ||
        sniffed === 'application/zip' || sniffed.startsWith('application/vnd.openxmlformats') || sniffed === 'application/msword'))
  if (!familyOk) return { ok: false, error: `Content does not match the declared type — looks like ${sniffed}` }
  return { ok: true, kind: declaredKind, mime: CHAT_MIME_BY_EXT[ext] || sniffed, ext }
}

function isInlineRenderable(kind, mime) {
  if (kind === 'image') return /^image\//.test(mime) && mime !== 'image/svg+xml'
  if (kind === 'audio' || kind === 'video') return true
  return mime === 'application/pdf'
}

// ─── Module ────────────────────────────────────────────────────────────────

module.exports = function registerChatRoutes(app, ctx) {
  const { authMiddleware, getDb, diagLog, broadcast, getSessionUser, fileStore, emitLocalEvent } = ctx
  const profile = process.env.CHAT_PROFILE === 'cloud' ? 'cloud' : 'lan'

  // Presence lives in local-realtime (socket layer owns joins/leaves);
  // fall back to a module map when the realtime module is unavailable.
  let localRealtime = null
  try { localRealtime = require('../local-realtime') } catch { /* standalone */ }
  const fallbackPresence = new Map()

  const log = (msg) => { try { diagLog('[CHAT] ' + msg) } catch { /* noop */ } }

  function presenceAdd(agencyId, userId) {
    if (localRealtime) return localRealtime.chatPresenceAdd(agencyId, userId)
    let users = fallbackPresence.get(agencyId)
    if (!users) { users = new Map(); fallbackPresence.set(agencyId, users) }
    const next = (users.get(userId) || 0) + 1
    users.set(userId, next)
    return next === 1
  }

  function presenceRemove(agencyId, userId) {
    if (localRealtime) return localRealtime.chatPresenceRemove(agencyId, userId)
    const users = fallbackPresence.get(agencyId)
    if (!users) return false
    const next = (users.get(userId) || 0) - 1
    if (next <= 0) users.delete(userId)
    else users.set(userId, next)
    return next <= 0
  }

  function presenceList(agencyId) {
    if (localRealtime) return localRealtime.chatPresenceList(agencyId)
    const users = fallbackPresence.get(agencyId)
    return users ? [...users.keys()] : []
  }

  function emitChatPresence(agencyId, userId, online) {
    broadcast('chat:presence', { agencyId, userId, data: { userId, online, onlineUserIds: presenceList(agencyId) } })
  }

  async function requireChatContext(c) {
    const user = c.get('user')
    if (!user) throw { statusCode: 401, message: 'Authentication required' }
    if (user.role === 'CUSTOMER') throw { statusCode: 403, message: 'Chat is available to agency accounts only' }
    const agencyId = user.agencyId || (requireAgencyIdSafe(c))
    if (!agencyId) throw { statusCode: 403, message: 'Chat is available to agency accounts only' }
    return { user, agencyId }
  }

  function requireAgencyIdSafe(c) {
    try {
      const fn = ctx.requireAgencyId
      return fn ? fn(c) : null
    } catch { return null }
  }

  /** Mirrored-catalog subscription gate (fail-open when the plan row is missing). */
  async function requireChatGate(db, agencyId) {
    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: { subscriptionStatus: true, subscriptionExpiresAt: true, subscriptionPlanId: true, ownerId: true },
    })
    if (!agency) throw { statusCode: 404, message: 'Agency not found' }
    let plan = null
    if (agency.subscriptionPlanId) {
      plan = await db.subscriptionPlan.findUnique({ where: { id: agency.subscriptionPlanId } }).catch(() => null)
    }
    if (!plan) plan = await db.subscriptionPlan.findFirst({ where: { name: 'FREE' } }).catch(() => null)
    const operational = (agency.subscriptionStatus === 'ACTIVE' || agency.subscriptionStatus === 'TRIAL') &&
      (!agency.subscriptionExpiresAt || agency.subscriptionExpiresAt.getTime() > Date.now())
    if (!operational && !(plan && plan.dormantOperations === true)) {
      throw { statusCode: 403, message: 'An active subscription is required to use chat' }
    }
    if (plan && plan.agencyChat === false) {
      throw { statusCode: 402, message: 'Internal chat is not included in this plan. Upgrade your subscription to enable staff messaging.' }
    }
  }

  async function requireMembership(db, agencyId, conversationId, userId) {
    const conversation = await db.chatConversation.findFirst({ where: { id: conversationId, deletedAt: null } })
    if (!conversation || conversation.agencyId !== agencyId) throw { statusCode: 404, message: 'Conversation not found' }
    const member = await db.chatMember.findUnique({ where: { conversationId_userId: { conversationId, userId } } })
    if (!member) throw { statusCode: 403, message: 'You are not a member of this conversation' }
    return { conversation, member }
  }

  async function isConversationAdmin(db, userId, agencyId, conversation) {
    if (conversation.createdById === userId) return true
    const owned = await db.agency.findFirst({ where: { id: agencyId, ownerId: userId }, select: { id: true } })
    if (owned) return true
    const staff = await db.agencyStaff.findFirst({
      where: { userId, agencyId, isActive: true, canManageStaff: true }, select: { id: true },
    })
    return !!staff
  }

  const USER_SELECT = { id: true, username: true, fullName: true, fullNameAr: true, fullNameFr: true, avatarUrl: true, role: true, isAppOnline: true }

  function userDto(u) {
    return { id: u.id, username: u.username, fullName: u.fullName, fullNameAr: u.fullNameAr, fullNameFr: u.fullNameFr, avatarUrl: u.avatarUrl, role: u.role, isAppOnline: u.isAppOnline }
  }

  function attachmentDto(a) {
    return {
      id: a.id, kind: a.kind, fileName: a.fileName, mimeType: a.mimeType, sizeBytes: a.sizeBytes,
      encrypted: a.encrypted, width: a.width, height: a.height, durationMs: a.durationMs,
      url: '/api/chat/attachments/' + a.id,
    }
  }

  function handleError(c, err) {
    const statusCode = err && err.statusCode ? err.statusCode : 500
    const message = err && err.message ? err.message : 'Internal error'
    if (statusCode === 500) log('error: ' + (err && err.message))
    return c.json({ success: false, error: message }, statusCode)
  }

  // ─── Settings ─────────────────────────────────────────────────────────────

  app.get('/api/chat/settings', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      let settings = await db.chatSetting.findUnique({ where: { agencyId } })
      if (!settings) settings = { cloudCopyEnabled: true, e2eeByDefault: false } // local disk = the agency's archive
      const isOwner = await db.agency.findFirst({ where: { id: agencyId, ownerId: user.id }, select: { id: true } })
      const myStaff = await db.agencyStaff.findFirst({ where: { userId: user.id, agencyId, isActive: true }, select: { canManageStaff: true } })
      const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0)
      const staffRows = await db.agencyStaff.findMany({ where: { agencyId }, select: { userId: true } })
      const usage = await db.chatAttachment.aggregate({
        where: { uploaderId: { in: staffRows.map((s) => s.userId) }, createdAt: { gte: startOfDay } },
        _sum: { sizeBytes: true },
      })
      return c.json({
        success: true,
        settings: { cloudCopyEnabled: !!settings.cloudCopyEnabled, e2eeByDefault: !!settings.e2eeByDefault },
        limits: {
          profile,
          image: chatMaxBytes('image', profile), audio: chatMaxBytes('audio', profile),
          video: chatMaxBytes('video', profile), file: chatMaxBytes('file', profile),
          maxAttachmentsPerMessage: CHAT_MAX_ATTACHMENTS_PER_MESSAGE,
          maxBodyChars: CHAT_MAX_BODY_CHARS,
          dailyQuotaBytes: chatDailyQuotaBytes(profile),
          usedTodayBytes: (usage._sum && usage._sum.sizeBytes) || 0,
          retentionHours: null, // local server keeps everything on the agency's own disk
        },
        canManageSettings: !!isOwner || !!(myStaff && myStaff.canManageStaff),
      })
    } catch (err) { return handleError(c, err) }
  })

  app.patch('/api/chat/settings', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const admin = await isConversationAdmin(db, user.id, agencyId, { createdById: user.id })
      const owned = await db.agency.findFirst({ where: { id: agencyId, ownerId: user.id }, select: { id: true } })
      const myStaff = await db.agencyStaff.findFirst({ where: { userId: user.id, agencyId, isActive: true, canManageStaff: true }, select: { id: true } })
      if (!owned && !myStaff) throw { statusCode: 403, message: 'Only the agency owner or a manager can change chat settings' }
      const body = await c.req.json().catch(() => ({}))
      await db.chatSetting.upsert({
        where: { agencyId },
        create: { agencyId, cloudCopyEnabled: body.cloudCopyEnabled !== false, e2eeByDefault: !!body.e2eeByDefault },
        update: {
          ...(body.cloudCopyEnabled !== undefined ? { cloudCopyEnabled: !!body.cloudCopyEnabled } : {}),
          ...(body.e2eeByDefault !== undefined ? { e2eeByDefault: !!body.e2eeByDefault } : {}),
        },
      })
      return c.json({ success: true })
    } catch (err) { return handleError(c, err) }
  })

  // ─── Conversations ────────────────────────────────────────────────────────

  app.get('/api/chat/conversations', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const memberships = await db.chatMember.findMany({
        where: { userId: user.id, conversation: { agencyId, deletedAt: null } },
        include: { conversation: { include: { members: { include: { user: { select: USER_SELECT } } } } } },
        take: 200,
      })
      const online = new Set(presenceList(agencyId))
      const rows = memberships.map((m) => {
        const conv = m.conversation
        const others = conv.members.filter((cm) => cm.userId !== user.id)
        const partner = conv.type === 'direct' ? (others[0] ? others[0].user : null) : null
        const title = conv.type === 'direct' ? (partner ? partner.fullName : 'Conversation') : (conv.title || 'Group')
        return {
          id: conv.id, type: conv.type, title, e2eeEnabled: conv.e2eeEnabled,
          createdById: conv.createdById, createdAt: conv.createdAt, lastMessageAt: conv.lastMessageAt,
          myLastReadAt: m.lastReadAt, myRole: m.role,
          members: conv.members.map((cm) => ({ ...userDto(cm.user), memberRole: cm.role, online: online.has(cm.userId), lastReadAt: cm.lastReadAt })),
          partner: partner ? userDto(partner) : null,
          memberCount: conv.members.length,
        }
      })
      rows.sort((a, b) => (b.lastMessageAt ? b.lastMessageAt.getTime() : 0) - (a.lastMessageAt ? a.lastMessageAt.getTime() : 0))
      return c.json({ success: true, conversations: rows, onlineUserIds: [...online] })
    } catch (err) { return handleError(c, err) }
  })

  app.post('/api/chat/conversations', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const body = await c.req.json().catch(() => ({}))
      const { type, memberIds, title, e2ee } = body
      if (!['direct', 'group'].includes(type)) return c.json({ success: false, error: 'Invalid conversation type' }, 400)
      if (!Array.isArray(memberIds) || memberIds.length === 0 || memberIds.length > 100) {
        return c.json({ success: false, error: 'Invalid member list' }, 400)
      }
      if (type === 'direct' && memberIds.length !== 1) return c.json({ success: false, error: 'A direct conversation takes exactly one other member' }, 400)
      if (type === 'group' && (!title || !String(title).trim())) return c.json({ success: false, error: 'A group conversation needs a title' }, 400)

      const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { ownerId: true } })
      if (!agency) throw { statusCode: 404, message: 'Agency not found' }
      const staffRows = await db.agencyStaff.findMany({ where: { agencyId, userId: { in: memberIds }, isActive: true }, select: { userId: true } })
      const staffIds = new Set(staffRows.map((r) => r.userId))
      if (memberIds.includes(agency.ownerId)) staffIds.add(agency.ownerId)
      const targetIds = [...new Set(memberIds)].filter((id) => staffIds.has(id) && id !== user.id)
      if (type === 'direct' && targetIds.length !== 1) return c.json({ success: false, error: 'Some members are not active staff of this agency' }, 400)

      if (type === 'direct') {
        const myConvs = await db.chatMember.findMany({
          where: { userId: user.id, conversation: { agencyId, type: 'direct', deletedAt: null } },
          select: { conversationId: true },
        })
        if (myConvs.length > 0) {
          const existing = await db.chatConversation.findFirst({
            where: { id: { in: myConvs.map((r) => r.conversationId) }, members: { some: { userId: targetIds[0] } } },
          })
          if (existing) return c.json({ success: true, conversationId: existing.id, existing: true })
        }
      }

      const conversation = await db.chatConversation.create({
        data: {
          agencyId, type, title: type === 'group' ? String(title).trim().slice(0, 100) : null,
          createdById: user.id, e2eeEnabled: !!e2ee,
          members: { create: [{ userId: user.id, role: 'owner' }, ...targetIds.map((id) => ({ userId: id, role: 'member' }))] },
        },
        include: { members: { include: { user: { select: USER_SELECT } } } },
      })
      broadcast('chat:conversation-updated', {
        agencyId, conversationId: conversation.id,
        data: { id: conversation.id, type: conversation.type, title: conversation.title, e2eeEnabled: conversation.e2eeEnabled, memberIds: conversation.members.map((m) => m.userId), deleted: false },
      })
      return c.json({ success: true, conversationId: conversation.id, existing: false }, 201)
    } catch (err) { return handleError(c, err) }
  })

  app.get('/api/chat/conversations/:id/messages', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const { conversation } = await requireMembership(db, agencyId, c.req.param('id'), user.id)
      const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '50', 10) || 50, 1), 100)
      const before = c.req.query('before') || ''
      const where = { conversationId: conversation.id }
      if (before) {
        const cursor = await db.chatMessage.findFirst({ where: { id: before, conversationId: conversation.id }, select: { createdAt: true } })
        if (!cursor) return c.json({ success: false, error: 'Unknown cursor message' }, 400)
        where.createdAt = { lt: cursor.createdAt }
      }
      const rows = await db.chatMessage.findMany({
        where, orderBy: { createdAt: 'desc' }, take: limit,
        include: { sender: { select: USER_SELECT }, attachments: true, receipts: { select: { userId: true, deliveredAt: true, readAt: true } } },
      })
      const messages = rows.slice().reverse().map((m) => ({
        id: m.id, conversationId: m.conversationId, sender: userDto(m.sender),
        kind: m.deletedAt ? 'system' : m.kind, body: m.deletedAt ? '' : m.body,
        bodyEncrypted: m.deletedAt ? false : m.bodyEncrypted, deleted: !!m.deletedAt,
        replyToId: m.replyToId, createdAt: m.createdAt, editedAt: m.editedAt,
        attachments: m.deletedAt ? [] : m.attachments.map(attachmentDto), receipts: m.receipts,
      }))
      return c.json({ success: true, messages, hasMore: rows.length === limit })
    } catch (err) { return handleError(c, err) }
  })

  app.post('/api/chat/conversations/:id/messages', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const { conversation } = await requireMembership(db, agencyId, c.req.param('id'), user.id)
      const body = await c.req.json().catch(() => ({}))
      const kind = body.kind || 'text'
      const bodyEncrypted = !!body.bodyEncrypted
      const attachmentIds = Array.isArray(body.attachmentIds) ? body.attachmentIds.slice(0, CHAT_MAX_ATTACHMENTS_PER_MESSAGE) : []
      let text = body.body || ''
      if (bodyEncrypted) {
        if (!isPlausibleE2eeEnvelope(text)) return c.json({ success: false, error: 'Invalid encrypted payload envelope' }, 400)
      } else {
        text = sanitizeChatText(text, CHAT_MAX_BODY_CHARS)
      }
      if (kind === 'text' && !text.trim() && attachmentIds.length === 0) {
        return c.json({ success: false, error: 'Message body required' }, 400)
      }
      if (body.replyToId) {
        const reply = await db.chatMessage.findFirst({ where: { id: body.replyToId, conversationId: conversation.id }, select: { id: true } })
        if (!reply) return c.json({ success: false, error: 'Reply target not found in this conversation' }, 400)
      }
      if (attachmentIds.length > 0) {
        const owned = await db.chatAttachment.count({ where: { id: { in: attachmentIds }, conversationId: conversation.id, uploaderId: user.id, messageId: null } })
        if (owned !== attachmentIds.length) return c.json({ success: false, error: 'One or more attachments are invalid or already attached' }, 400)
      }
      const now = new Date()
      let messageKind = kind
      if (attachmentIds.length > 0) {
        const first = await db.chatAttachment.findFirst({ where: { id: attachmentIds[0] }, select: { kind: true } })
        messageKind = first ? first.kind : 'file'
      }
      const message = await db.chatMessage.create({
        data: {
          conversationId: conversation.id, senderId: user.id, kind: messageKind,
          body: text, bodyEncrypted, replyToId: body.replyToId || null,
          attachments: attachmentIds.length > 0 ? { connect: attachmentIds.map((id) => ({ id })) } : undefined,
        },
        include: { sender: { select: USER_SELECT }, attachments: true, receipts: true },
      })
      const otherMembers = await db.chatMember.findMany({ where: { conversationId: conversation.id, userId: { not: user.id } }, select: { userId: true } })
      if (otherMembers.length > 0) {
        await db.chatReceipt.createMany({ data: otherMembers.map((m) => ({ messageId: message.id, userId: m.userId })) }).catch(() => {})
      }
      await db.chatConversation.update({ where: { id: conversation.id }, data: { lastMessageAt: now } })
      const dto = {
        id: message.id, conversationId: message.conversationId, senderId: message.senderId,
        kind: message.kind, body: message.body, bodyEncrypted: message.bodyEncrypted,
        replyToId: message.replyToId, createdAt: message.createdAt.toISOString(), editedAt: null,
        attachments: message.attachments.map(attachmentDto),
      }
      broadcast('chat:message', { agencyId, conversationId: conversation.id, userId: user.id, data: dto })
      emitLocalEvent('chat:message', { agencyId, conversationId: conversation.id })
      return c.json({ success: true, message: { ...dto, sender: userDto(message.sender), receipts: [] } }, 201)
    } catch (err) { return handleError(c, err) }
  })

  app.post('/api/chat/conversations/:id/read', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const { conversation } = await requireMembership(db, agencyId, c.req.param('id'), user.id)
      const now = new Date()
      // 0.7.19 — single-SQL read path (mirror of the cloud fix): receipts are
      // filtered through the message relation instead of materialising every
      // message id; the broadcast payload is capped to the newest unread 300.
      const res = await db.chatReceipt.updateMany({
        where: { userId: user.id, readAt: null, message: { conversationId: conversation.id, deletedAt: null } },
        data: { readAt: now, deliveredAt: now },
      })
      await db.chatMember.updateMany({ where: { conversationId: conversation.id, userId: user.id }, data: { lastReadAt: now } })
      const ids = (await db.chatMessage.findMany({
        where: { conversationId: conversation.id, deletedAt: null },
        select: { id: true },
        orderBy: { createdAt: 'desc' },
        take: 300,
      })).map((m) => m.id).reverse()
      if (res.count > 0 || ids.length > 0) {
        broadcast('chat:receipt', {
          agencyId, conversationId: conversation.id, userId: user.id,
          data: { userId: user.id, messageIds: ids, deliveredAt: now.toISOString(), readAt: now.toISOString(), lastReadAt: now.toISOString() },
        })
      }
      return c.json({ success: true, readCount: res.count })
    } catch (err) { return handleError(c, err) }
  })

  app.post('/api/chat/conversations/:id/deliver', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const { conversation } = await requireMembership(db, agencyId, c.req.param('id'), user.id)
      const body = await c.req.json().catch(() => ({}))
      const ids = Array.isArray(body.messageIds) ? body.messageIds.slice(0, 500) : []
      if (ids.length === 0) return c.json({ success: false, error: 'Invalid deliver payload' }, 400)
      const now = new Date()
      const res = await db.chatReceipt.updateMany({ where: { messageId: { in: ids }, userId: user.id, deliveredAt: null }, data: { deliveredAt: now } })
      if (res.count > 0) {
        broadcast('chat:receipt', {
          agencyId, conversationId: conversation.id, userId: user.id,
          data: { userId: user.id, messageIds: ids, deliveredAt: now.toISOString(), readAt: null, lastReadAt: null },
        })
      }
      return c.json({ success: true, updated: res.count })
    } catch (err) { return handleError(c, err) }
  })

  // ─── Uploads (LAN caps, same validation as the cloud) ─────────────────────

  app.post('/api/chat/uploads', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const formData = await c.req.formData()
      const file = formData.get('file')
      const conversationId = String(formData.get('conversationId') || '')
      const declaredKind = String(formData.get('kind') || 'file')
      const encrypted = String(formData.get('encrypted') || '0') === '1'
      if (!file || typeof file === 'string') return c.json({ success: false, error: 'No file provided' }, 400)
      await requireMembership(db, agencyId, conversationId, user.id)
      const buffer = Buffer.from(await file.arrayBuffer())
      if (buffer.length > chatMaxBytes(CHAT_KINDS.includes(declaredKind) ? declaredKind : 'file', profile)) {
        return c.json({ success: false, error: 'File too large' }, 400)
      }
      const startOfDay = new Date(); startOfDay.setHours(0, 0, 0, 0)
      const staffRows = await db.agencyStaff.findMany({ where: { agencyId }, select: { userId: true } })
      const used = await db.chatAttachment.aggregate({
        where: { uploaderId: { in: staffRows.map((s) => s.userId) }, createdAt: { gte: startOfDay } }, _sum: { sizeBytes: true },
      })
      const usedBytes = (used._sum && used._sum.sizeBytes) || 0
      if (usedBytes + buffer.length > chatDailyQuotaBytes(profile)) {
        return c.json({ success: false, error: 'Agency daily upload quota exceeded', code: 'QUOTA_EXCEEDED' }, 413)
      }
      const fileName = file.name || 'attachment'
      let mime, kind = declaredKind, ext
      if (encrypted) {
        const m = fileName.toLowerCase().match(/\.([a-z0-9]{1,10})$/)
        ext = m ? m[1] : ''
        if (!ext || !CHAT_MIME_BY_EXT[ext] || !CHAT_KIND_EXTENSIONS[kind] || !CHAT_KIND_EXTENSIONS[kind].has(ext)) {
          return c.json({ success: false, error: 'Extension not allowed' }, 400)
        }
        mime = 'application/octet-stream'
      } else {
        const check = validateChatUpload(buffer, fileName, declaredKind, profile)
        if (!check.ok) return c.json({ success: false, error: check.error }, 400)
        kind = check.kind; mime = check.mime; ext = check.ext
      }
      const safeName = sanitizeChatFileName(fileName, ext)
      const filename = makeFilename(ext)
      const saved = await fileStore.saveUpload('chat', buffer, filename)
      const attachment = await db.chatAttachment.create({
        data: {
          conversationId, uploaderId: user.id, kind, fileName: safeName,
          mimeType: encrypted ? 'application/octet-stream' : mime, sizeBytes: buffer.length,
          checksum: crypto.createHash('sha256').update(buffer).digest('hex'),
          storagePath: saved.storagePath, encrypted,
        },
      })
      return c.json({ success: true, attachment: attachmentDto(attachment) }, 201)
    } catch (err) { return handleError(c, err) }
  })

  // ─── Attachment serving (members only) ────────────────────────────────────

  app.get('/api/chat/attachments/:id', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      const attachment = await db.chatAttachment.findUnique({ where: { id: c.req.param('id') } })
      if (!attachment) return c.json({ success: false, error: 'Attachment not found' }, 404)
      const conv = await db.chatConversation.findFirst({ where: { id: attachment.conversationId, deletedAt: null }, select: { id: true, agencyId: true } })
      if (!conv || conv.agencyId !== agencyId) return c.json({ success: false, error: 'Attachment not found' }, 404)
      const member = await db.chatMember.findUnique({ where: { conversationId_userId: { conversationId: attachment.conversationId, userId: user.id } } })
      if (!member) return c.json({ success: false, error: 'You are not a member of this conversation' }, 403)
      // Unclaimed composer uploads are visible to their uploader only.
      if (!attachment.messageId && attachment.uploaderId !== user.id) {
        return c.json({ success: false, error: 'Attachment not found' }, 404)
      }
      const filePath = fileStore.resolveRelativeStoragePath(attachment.storagePath)
      if (!filePath) return c.json({ success: false, error: 'Invalid attachment path' }, 400)
      let data
      try { data = await fs.promises.readFile(filePath) } catch { return c.json({ success: false, error: 'Attachment file missing' }, 404) }
      const inline = !attachment.encrypted && isInlineRenderable(attachment.kind, attachment.mimeType)
      const mime = attachment.encrypted ? 'application/octet-stream' : attachment.mimeType
      const headerName = attachment.fileName.replace(/[^\w.\- ()\u0080-\uffff]/g, '_').slice(0, 120)
      return new Response(new Uint8Array(data), {
        status: 200,
        headers: {
          'Content-Type': mime,
          'Content-Length': String(data.length),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=31536000, immutable',
          ETag: '"' + attachment.checksum + '"',
          'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="' + headerName.replace(/[^\x20-\x7e]/g, '_') + '"',
        },
      })
    } catch (err) { return handleError(c, err) }
  })

  // ─── Presence + keys ──────────────────────────────────────────────────────

  app.get('/api/chat/presence', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { ownerId: true } })
      if (!agency) throw { statusCode: 404, message: 'Agency not found' }
      const staffRows = await db.agencyStaff.findMany({ where: { agencyId, isActive: true }, select: { user: { select: USER_SELECT } } })
      const ownerRow = await db.user.findUnique({ where: { id: agency.ownerId }, select: USER_SELECT })
      const roster = new Map()
      for (const s of staffRows) roster.set(s.user.id, s.user)
      if (ownerRow) roster.set(ownerRow.id, ownerRow)
      roster.delete(user.id)
      return c.json({ success: true, staff: [...roster.values()].map(userDto), onlineUserIds: presenceList(agencyId) })
    } catch (err) { return handleError(c, err) }
  })

  app.post('/api/chat/keys', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const body = await c.req.json().catch(() => ({}))
      if (!isPlausibleDeviceId(body.deviceId) || !isPlausiblePublicKey(body.publicKey)) {
        return c.json({ success: false, error: 'Invalid device key payload' }, 400)
      }
      await db.chatDeviceKey.upsert({
        where: { userId_deviceId: { userId: user.id, deviceId: body.deviceId } },
        create: { userId: user.id, deviceId: body.deviceId, publicKey: body.publicKey },
        update: { publicKey: body.publicKey },
      })
      return c.json({ success: true })
    } catch (err) { return handleError(c, err) }
  })

  app.get('/api/chat/keys', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const deviceKeys = await db.chatDeviceKey.findMany({ where: { userId: user.id } })
      const conversationKeys = await db.chatConversationKey.findMany({ where: { forUserId: user.id } })
      return c.json({
        success: true,
        deviceKeys: deviceKeys.map((k) => ({ deviceId: k.deviceId, publicKey: k.publicKey })),
        conversationKeys: conversationKeys.map((k) => ({ conversationId: k.conversationId, forDeviceId: k.forDeviceId, wrappedKey: k.wrappedKey })),
      })
    } catch (err) { return handleError(c, err) }
  })

  app.get('/api/chat/keys/public', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const raw = c.req.query('userIds') || ''
      const userIds = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 100)
      const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { ownerId: true } })
      if (!agency) throw { statusCode: 404, message: 'Agency not found' }
      const staffRows = await db.agencyStaff.findMany({ where: { agencyId, userId: { in: userIds }, isActive: true }, select: { userId: true } })
      const allowed = new Set(staffRows.map((r) => r.userId))
      if (userIds.includes(agency.ownerId)) allowed.add(agency.ownerId)
      const keys = await db.chatDeviceKey.findMany({ where: { userId: { in: [...allowed] } } })
      return c.json({ success: true, keys: keys.map((k) => ({ userId: k.userId, deviceId: k.deviceId, publicKey: k.publicKey })) })
    } catch (err) { return handleError(c, err) }
  })

  app.post('/api/chat/conversations/:id/keys', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const { conversation } = await requireMembership(db, agencyId, c.req.param('id'), user.id)
      if (!conversation.e2eeEnabled) return c.json({ success: false, error: 'This conversation is not end-to-end encrypted' }, 400)
      const body = await c.req.json().catch(() => ({}))
      const rows = Array.isArray(body.keys) ? body.keys.slice(0, 200) : []
      const memberIds = new Set((await db.chatMember.findMany({ where: { conversationId: conversation.id }, select: { userId: true } })).map((m) => m.userId))
      const valid = rows.filter((k) => k && memberIds.has(k.forUserId) && isPlausibleWrappedKey(k.wrappedKey))
      if (valid.length === 0) return c.json({ success: false, error: 'No valid wrapped keys' }, 400)
      for (const k of valid) {
        const fd = String(k.forDeviceId).slice(0, 128)
        await db.chatConversationKey.upsert({
          where: { conversationId_forUserId_forDeviceId: { conversationId: conversation.id, forUserId: k.forUserId, forDeviceId: fd } },
          create: { conversationId: conversation.id, forUserId: k.forUserId, forDeviceId: fd, wrappedKey: k.wrappedKey },
          update: { wrappedKey: k.wrappedKey },
        }).catch(() => {})
      }
      return c.json({ success: true, stored: valid.length })
    } catch (err) { return handleError(c, err) }
  })

  app.get('/api/chat/conversations/:id/keys', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const { conversation } = await requireMembership(db, agencyId, c.req.param('id'), user.id)
      const keys = await db.chatConversationKey.findMany({ where: { conversationId: conversation.id, forUserId: user.id } })
      return c.json({ success: true, keys: keys.map((k) => ({ forDeviceId: k.forDeviceId, wrappedKey: k.wrappedKey })) })
    } catch (err) { return handleError(c, err) }
  })

  // ─── Conversation member/delete (compact local subset) ────────────────────

  app.delete('/api/chat/conversations/:id', authMiddleware, async (c) => {
    try {
      const db = getDb()
      if (!db) return c.json({ success: false, error: 'Local database not ready' }, 503)
      const { user, agencyId } = await requireChatContext(c)
      await requireChatGate(db, agencyId)
      const { conversation } = await requireMembership(db, agencyId, c.req.param('id'), user.id)
      const admin = await isConversationAdmin(db, user.id, agencyId, conversation)
      if (!admin) throw { statusCode: 403, message: 'Only the conversation creator or an agency manager can delete it' }
      await db.chatConversation.update({ where: { id: conversation.id }, data: { deletedAt: new Date() } })
      broadcast('chat:conversation-updated', {
        agencyId, conversationId: conversation.id,
        data: { id: conversation.id, type: conversation.type, title: conversation.title, e2eeEnabled: conversation.e2eeEnabled, memberIds: [], deleted: true },
      })
      return c.json({ success: true })
    } catch (err) { return handleError(c, err) }
  })

  log('chat routes registered (profile=' + profile + ', caps video=' + Math.round(chatMaxBytes('video', profile) / MB) + 'MB)')
}
