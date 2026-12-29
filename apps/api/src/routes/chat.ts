import { Hono, type Context } from 'hono'
import { z } from 'zod'
import { createHash } from 'crypto'
import { db } from '@blasti/db'
import {
  requireAuth,
  requireAgencyAuthority,
  resolveUserAgencyId,
  authErrorResponse,
  AuthError,
  type SessionUser,
} from '../lib/auth'
import {
  enforceRateLimit,
  isRateLimitError,
  rateLimitErrorResponse,
  checkRateLimit,
} from '../lib/rate-limit'
import {
  CHAT_KIND_EXTENSIONS,
  CHAT_MIME_BY_EXT,
  CHAT_MAX_ATTACHMENTS_PER_MESSAGE,
  CHAT_MAX_BODY_CHARS,
  CHAT_MAX_ENCRYPTED_BODY_CHARS,
  chatDailyQuotaBytes,
  chatMaxBytes,
  isChatAttachmentKind,
  isInlineRenderable,
  isPlausibleDeviceId,
  isPlausibleE2eeEnvelope,
  isPlausiblePublicKey,
  isPlausibleWrappedKey,
  makeChatProfile,
  sanitizeChatFileName,
  sanitizeChatText,
  validateChatUpload,
  type ChatAttachmentKind,
  type ChatProfile,
} from '../lib/chat-security'
import {
  chatPresenceList,
  emitChatConversationUpdated,
  emitChatMessage,
  emitChatMessageUpdated,
  emitChatPresence,
  emitChatReceipt,
  forceLeaveConversation,
} from '../lib/chat-realtime'
import { checkPlanBenefit, requireQueueSubscription } from '../lib/plan-benefits'
import { makeFilename, saveUpload, resolveRelativeStoragePath, deleteByStoragePath } from '../lib/storage'
import fs from 'fs'

/**
 * routes/chat.ts — 0.7.17 INTERNAL AGENCY CHAT ENGINE (cloud).
 *
 * Agency-staff ↔ agency-staff messaging. House rules applied end-to-end:
 *   · requireAuth + agency resolution on EVERY route (customers blocked);
 *   · subscription gate: requireQueueSubscription + checkPlanBenefit('agencyChat');
 *   · per-request CONVERSATION MEMBERSHIP check (server-verified, never trusted
 *     from the client) before any read/write;
 *   · uploads go through lib/chat-security validation (magic-byte sniffing,
 *     kind whitelists, size caps, quotas) — profile 'cloud';
 *   · chat attachments are served ONLY to conversation members (this is the
 *     security difference vs the public /api/upload/file/* capability URLs);
 *   · E2EE envelopes pass through opaquely (structured-plausibility only);
 *   · realtime fan-out through lib/chat-realtime (conversation rooms +
 *     privacy-safe agency-room badges).
 */

const app = new Hono()

// ─── Zod schemas ────────────────────────────────────────────────────────────

const createConversationSchema = z.object({
  type: z.enum(['direct', 'group']),
  memberIds: z.array(z.string().min(1)).min(1).max(100),
  title: z.string().max(100).optional(),
  e2ee: z.boolean().optional(),
})

const addMembersSchema = z.object({
  userIds: z.array(z.string().min(1)).min(1).max(50),
})

const sendMessageSchema = z.object({
  kind: z.enum(['text', 'image', 'audio', 'video', 'file']).default('text'),
  body: z.string().max(CHAT_MAX_ENCRYPTED_BODY_CHARS).default(''),
  bodyEncrypted: z.boolean().optional().default(false),
  replyToId: z.string().optional().nullable(),
  attachmentIds: z.array(z.string().min(1)).max(CHAT_MAX_ATTACHMENTS_PER_MESSAGE).optional().default([]),
})

const editMessageSchema = z.object({
  body: z.string().max(CHAT_MAX_ENCRYPTED_BODY_CHARS),
  bodyEncrypted: z.boolean().optional().default(false),
})

const markReadSchema = z.object({
  messageId: z.string().optional().nullable(),
})

const deliverSchema = z.object({
  messageIds: z.array(z.string().min(1)).min(1).max(500),
})

const publishKeysSchema = z.object({
  keys: z
    .array(
      z.object({
        forUserId: z.string().min(1),
        forDeviceId: z.string().min(1),
        wrappedKey: z.string().min(1),
      }),
    )
    .min(1)
    .max(200),
})

const registerDeviceKeySchema = z.object({
  deviceId: z.string().min(1),
  publicKey: z.string().min(1),
})

const chatSettingsSchema = z.object({
  cloudCopyEnabled: z.boolean().optional(),
  e2eeByDefault: z.boolean().optional(),
})

// ─── Context helpers ────────────────────────────────────────────────────────

interface ChatContext {
  user: SessionUser
  agencyId: string
  profile: ChatProfile
}

/** Auth + agency resolution + CUSTOMER block + profile resolution. */
async function requireChatContext(c: Context): Promise<ChatContext> {
  const user = await requireAuth(c)
  if (user.role === 'CUSTOMER') {
    throw new AuthError('Chat is available to agency accounts only', 403)
  }
  const agencyId = await resolveUserAgencyId(user)
  if (!agencyId) {
    throw new AuthError('Chat is available to agency accounts only', 403)
  }
  return { user, agencyId, profile: makeChatProfile() }
}

/** Subscription + plan-feature gate for every chat surface. */
async function requireChatGate(agencyId: string): Promise<void> {
  const op = await requireQueueSubscription(agencyId)
  if (!op.ok) {
    throw new AuthError(op.message, op.status)
  }
  const benefit = await checkPlanBenefit(agencyId, 'agencyChat')
  if (!benefit.ok) {
    throw new AuthError(benefit.message, benefit.status)
  }
}

/** User-keyed rate limit (chat is per-account, IP limits are too coarse behind proxies). */
function rateLimitUser(userId: string, options: { windowMs: number; maxRequests: number; prefix: string }): void {
  checkRateLimit(userId, options)
}

/** Resolve the conversation + enforce agency scope + membership. */
async function requireMembership(agencyId: string, conversationId: string, userId: string) {
  if (!conversationId || typeof conversationId !== 'string') {
    throw new AuthError('Conversation id required', 400)
  }
  const conversation = await db.chatConversation.findFirst({
    where: { id: conversationId, deletedAt: null },
  })
  if (!conversation || conversation.agencyId !== agencyId) {
    throw new AuthError('Conversation not found', 404)
  }
  const member = await db.chatMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  })
  if (!member) {
    throw new AuthError('You are not a member of this conversation', 403)
  }
  return { conversation, member }
}

/** Is the user allowed to administer the conversation (creator / agency manager)? */
async function isConversationAdmin(userId: string, agencyId: string, conversation: { createdById: string; id: string }): Promise<boolean> {
  if (conversation.createdById === userId) return true
  const owned = await db.agency.findFirst({ where: { id: agencyId, ownerId: userId }, select: { id: true } })
  if (owned) return true
  const staff = await db.agencyStaff.findFirst({
    where: { userId, agencyId, isActive: true, canManageStaff: true },
    select: { id: true },
  })
  return !!staff
}

// ─── DTOs ───────────────────────────────────────────────────────────────────

const USER_SELECT = {
  id: true,
  username: true,
  fullName: true,
  fullNameAr: true,
  fullNameFr: true,
  avatarUrl: true,
  role: true,
  isAppOnline: true,
} as const

type UserRow = { id: string; username: string; fullName: string; fullNameAr: string | null; fullNameFr: string | null; avatarUrl: string | null; role: string; isAppOnline: boolean }

function userDto(u: UserRow) {
  return {
    id: u.id,
    username: u.username,
    fullName: u.fullName,
    fullNameAr: u.fullNameAr,
    fullNameFr: u.fullNameFr,
    avatarUrl: u.avatarUrl,
    role: u.role,
    isAppOnline: u.isAppOnline,
  }
}

function attachmentDto(a: {
  id: string
  kind: string
  fileName: string
  mimeType: string
  sizeBytes: number
  encrypted: boolean
  width: number | null
  height: number | null
  durationMs: number | null
}) {
  return {
    id: a.id,
    kind: a.kind,
    fileName: a.fileName,
    mimeType: a.mimeType,
    sizeBytes: a.sizeBytes,
    encrypted: a.encrypted,
    width: a.width,
    height: a.height,
    durationMs: a.durationMs,
    url: `/api/chat/attachments/${a.id}`,
  }
}

// ─── Settings + feature availability ────────────────────────────────────────

app.get('/settings', async (c) => {
  try {
    const { user, agencyId, profile } = await requireChatContext(c)
    await requireChatGate(agencyId)
    let settings = await db.chatSetting.findUnique({ where: { agencyId } })
    if (!settings) {
      settings = { agencyId, cloudCopyEnabled: false, e2eeByDefault: false, updatedAt: new Date() }
    }
    const agencyStaffRows = await db.agencyStaff.findMany({ where: { agencyId }, select: { userId: true } })
    const startOfDay = new Date()
    startOfDay.setHours(0, 0, 0, 0)
    const usage = await db.chatAttachment.aggregate({
      where: { uploaderId: { in: agencyStaffRows.map((s) => s.userId) }, createdAt: { gte: startOfDay } },
      _sum: { sizeBytes: true },
    })
    const isOwner = await db.agency.findFirst({ where: { id: agencyId, ownerId: user.id }, select: { id: true } })
    const myStaff = await db.agencyStaff.findFirst({
      where: { userId: user.id, agencyId, isActive: true },
      select: { canManageStaff: true },
    })
    return c.json({
      success: true,
      settings: { cloudCopyEnabled: settings.cloudCopyEnabled, e2eeByDefault: settings.e2eeByDefault },
      limits: {
        profile,
        image: chatMaxBytes('image', profile),
        audio: chatMaxBytes('audio', profile),
        video: chatMaxBytes('video', profile),
        file: chatMaxBytes('file', profile),
        maxAttachmentsPerMessage: CHAT_MAX_ATTACHMENTS_PER_MESSAGE,
        maxBodyChars: CHAT_MAX_BODY_CHARS,
        dailyQuotaBytes: chatDailyQuotaBytes(profile),
        usedTodayBytes: usage._sum.sizeBytes ?? 0,
        retentionHours: Number(process.env.CHAT_RETENTION_HOURS || 72),
      },
      canManageSettings: !!isOwner || !!(myStaff?.canManageStaff),
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) return c.json(rateLimitErrorResponse(error).data, 429 as never)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error, code: (error as { code?: string }).code }, err.status as never)
  }
})

app.patch('/settings', async (c) => {
  try {
    const { user, agencyId, profile } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const body = await c.req.json().catch(() => ({}))
    const parsed = chatSettingsSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: 'Invalid settings payload' }, 400)
    }
    const isOwner = await db.agency.findFirst({ where: { id: agencyId, ownerId: user.id }, select: { id: true } })
    const myStaff = await db.agencyStaff.findFirst({
      where: { userId: user.id, agencyId, isActive: true, canManageStaff: true },
      select: { id: true },
    })
    if (!isOwner && !myStaff) {
      throw new AuthError('Only the agency owner or a manager can change chat settings', 403)
    }
    await requireAgencyAuthority(c, agencyId, ['canManageStaff'])
    const settings = await db.chatSetting.upsert({
      where: { agencyId },
      create: {
        agencyId,
        cloudCopyEnabled: !!parsed.data.cloudCopyEnabled,
        e2eeByDefault: !!parsed.data.e2eeByDefault,
      },
      update: {
        ...(parsed.data.cloudCopyEnabled !== undefined ? { cloudCopyEnabled: parsed.data.cloudCopyEnabled } : {}),
        ...(parsed.data.e2eeByDefault !== undefined ? { e2eeByDefault: parsed.data.e2eeByDefault } : {}),
      },
    })
    return c.json({
      success: true,
      settings: { cloudCopyEnabled: settings.cloudCopyEnabled, e2eeByDefault: settings.e2eeByDefault },
      limits: { profile, dailyQuotaBytes: chatDailyQuotaBytes(profile) },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

// ─── Conversations ──────────────────────────────────────────────────────────

app.get('/conversations', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const memberships = await db.chatMember.findMany({
      where: { userId: user.id, conversation: { agencyId, deletedAt: null } },
      include: {
        conversation: {
          include: {
            members: { include: { user: { select: USER_SELECT } } },
          },
        },
      },
      orderBy: { conversation: { lastMessageAt: 'desc' } },
      take: 200,
    })

    const onlineUserIds = new Set(chatPresenceList(agencyId))
    const conversations = memberships.map((m) => {
      const conv = m.conversation
      const others = conv.members.filter((cm) => cm.userId !== user.id)
      const partner = conv.type === 'direct' ? others[0]?.user ?? null : null
      const title = conv.type === 'direct' ? partner?.fullName ?? 'Conversation' : conv.title ?? 'Group'
      return {
        id: conv.id,
        type: conv.type,
        title,
        e2eeEnabled: conv.e2eeEnabled,
        createdById: conv.createdById,
        createdAt: conv.createdAt,
        lastMessageAt: conv.lastMessageAt,
        myLastReadAt: m.lastReadAt,
        myRole: m.role,
        members: conv.members.map((cm) => ({
          ...userDto(cm.user),
          memberRole: cm.role,
          online: onlineUserIds.has(cm.userId),
          lastReadAt: cm.lastReadAt,
        })),
        partner: partner ? userDto(partner) : null,
        memberCount: conv.members.length,
      }
    })
    return c.json({ success: true, conversations, onlineUserIds: [...onlineUserIds] })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.post('/conversations', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    rateLimitUser(user.id, { windowMs: 60 * 60 * 1000, maxRequests: 20, prefix: 'chat-conv-create' })
    const body = await c.req.json().catch(() => ({}))
    const parsed = createConversationSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: 'Invalid conversation payload' }, 400)
    }
    const { type, memberIds, title, e2ee } = parsed.data

    if (type === 'direct' && memberIds.length !== 1) {
      return c.json({ success: false, error: 'A direct conversation takes exactly one other member' }, 400)
    }
    if (type === 'group' && memberIds.length < 1) {
      return c.json({ success: false, error: 'A group conversation needs at least one other member' }, 400)
    }
    if (type === 'group' && (!title || !title.trim())) {
      return c.json({ success: false, error: 'A group conversation needs a title' }, 400)
    }

    // Every recipient must be an ACTIVE staff member or the agency owner.
    const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { ownerId: true, name: true } })
    if (!agency) throw new AuthError('Agency not found', 404)
    const staffRows = await db.agencyStaff.findMany({
      where: { agencyId, userId: { in: memberIds }, isActive: true },
      select: { userId: true },
    })
    const staffIds = new Set(staffRows.map((r) => r.userId))
    if (memberIds.includes(agency.ownerId)) staffIds.add(agency.ownerId)
    const validMemberIds = [...new Set(memberIds)].filter((id) => staffIds.has(id))
    if (validMemberIds.length !== new Set(memberIds).size) {
      const invalid = memberIds.filter((id) => !staffIds.has(id) && id !== user.id)
      if (invalid.length > 0) {
        return c.json({ success: false, error: 'Some members are not active staff of this agency' }, 400)
      }
    }
    const targetIds = validMemberIds.filter((id) => id !== user.id)
    if (type === 'direct' && targetIds.length !== 1) {
      return c.json({ success: false, error: 'A direct conversation takes exactly one other member' }, 400)
    }

    // Direct conversations are idempotent — return the existing one.
    if (type === 'direct') {
      const myConvs = await db.chatMember.findMany({
        where: { userId: user.id, conversation: { agencyId, type: 'direct', deletedAt: null } },
        select: { conversationId: true },
      })
      if (myConvs.length > 0) {
        const existing = await db.chatConversation.findFirst({
          where: {
            id: { in: myConvs.map((r) => r.conversationId) },
            members: { some: { userId: targetIds[0] } },
          },
          include: { members: { include: { user: { select: USER_SELECT } } } },
        })
        if (existing) {
          return c.json({ success: true, conversationId: existing.id, existing: true })
        }
      }
    }

    const conversation = await db.chatConversation.create({
      data: {
        agencyId,
        type,
        title: type === 'group' ? title!.trim() : null,
        createdById: user.id,
        e2eeEnabled: !!e2ee,
        members: {
          create: [
            { userId: user.id, role: 'owner' },
            ...targetIds.map((id) => ({ userId: id, role: 'member' })),
          ],
        },
      },
      include: { members: { include: { user: { select: USER_SELECT } } } },
    })

    emitChatConversationUpdated(agencyId, {
      id: conversation.id,
      type: conversation.type,
      title: conversation.title,
      e2eeEnabled: conversation.e2eeEnabled,
      memberIds: conversation.members.map((m) => m.userId),
      deleted: false,
    })

    return c.json({ success: true, conversationId: conversation.id, existing: false }, 201)
  } catch (error: unknown) {
    if (isRateLimitError(error)) return c.json(rateLimitErrorResponse(error).data, 429 as never)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.get('/conversations/:id', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation, member } = await requireMembership(agencyId, c.req.param('id'), user.id)
    const members = await db.chatMember.findMany({
      where: { conversationId: conversation.id },
      include: { user: { select: USER_SELECT } },
    })
    const onlineUserIds = new Set(chatPresenceList(agencyId))
    return c.json({
      success: true,
      conversation: {
        id: conversation.id,
        type: conversation.type,
        title: conversation.title,
        e2eeEnabled: conversation.e2eeEnabled,
        createdById: conversation.createdById,
        createdAt: conversation.createdAt,
        lastMessageAt: conversation.lastMessageAt,
        myLastReadAt: member.lastReadAt,
        myRole: member.role,
        members: members.map((m) => ({
          ...userDto(m.user),
          memberRole: m.role,
          online: onlineUserIds.has(m.userId),
          lastReadAt: m.lastReadAt,
        })),
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.post('/conversations/:id/members', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)
    const body = await c.req.json().catch(() => ({}))
    const parsed = addMembersSchema.safeParse(body)
    if (!parsed.success) return c.json({ success: false, error: 'Invalid member payload' }, 400)

    const admin = await isConversationAdmin(user.id, agencyId, conversation)
    if (!admin) throw new AuthError('Only the conversation creator or an agency manager can add members', 403)

    const currentCount = await db.chatMember.count({ where: { conversationId: conversation.id } })
    if (currentCount + parsed.data.userIds.length > 100) {
      return c.json({ success: false, error: 'Conversation member limit is 100' }, 400)
    }

    const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { ownerId: true } })
    if (!agency) throw new AuthError('Agency not found', 404)
    const staffRows = await db.agencyStaff.findMany({
      where: { agencyId, userId: { in: parsed.data.userIds }, isActive: true },
      select: { userId: true },
    })
    const staffIds = new Set(staffRows.map((r) => r.userId))
    if (parsed.data.userIds.includes(agency.ownerId)) staffIds.add(agency.ownerId)

    const added: string[] = []
    for (const userId of new Set(parsed.data.userIds)) {
      if (!staffIds.has(userId)) continue
      const existing = await db.chatMember.findUnique({
        where: { conversationId_userId: { conversationId: conversation.id, userId } },
      })
      if (existing) continue
      await db.chatMember.create({ data: { conversationId: conversation.id, userId, role: 'member' } })
      added.push(userId)
    }

    emitChatConversationUpdated(agencyId, {
      id: conversation.id,
      type: conversation.type,
      title: conversation.title,
      e2eeEnabled: conversation.e2eeEnabled,
      memberIds: (await db.chatMember.findMany({ where: { conversationId: conversation.id }, select: { userId: true } })).map((m) => m.userId),
      deleted: false,
    })
    return c.json({ success: true, added })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.delete('/conversations/:id/members/:userId', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)
    const targetUserId = c.req.param('userId')

    if (targetUserId !== user.id) {
      const admin = await isConversationAdmin(user.id, agencyId, conversation)
      if (!admin) throw new AuthError('Only the conversation creator or an agency manager can remove members', 403)
    } else if (conversation.type === 'direct') {
      return c.json({ success: false, error: 'A direct conversation cannot be left — delete it instead' }, 400)
    }

    const removed = await db.chatMember.deleteMany({
      where: { conversationId: conversation.id, userId: targetUserId },
    })
    if (removed.count === 0) return c.json({ success: false, error: 'Not a member' }, 404)

    // SECURITY: kick the removed user's sockets out of the conversation room.
    await forceLeaveConversation(conversation.id, targetUserId)

    const remaining = await db.chatMember.count({ where: { conversationId: conversation.id } })
    if (remaining <= 1 && conversation.type === 'group') {
      // Only the creator (or nobody) remains → retire the conversation.
      await db.chatConversation.update({ where: { id: conversation.id }, data: { deletedAt: new Date() } })
      emitChatConversationUpdated(agencyId, {
        id: conversation.id,
        type: conversation.type,
        title: conversation.title,
        e2eeEnabled: conversation.e2eeEnabled,
        memberIds: [],
        deleted: true,
      })
    } else {
      emitChatConversationUpdated(agencyId, {
        id: conversation.id,
        type: conversation.type,
        title: conversation.title,
        e2eeEnabled: conversation.e2eeEnabled,
        memberIds: (await db.chatMember.findMany({ where: { conversationId: conversation.id }, select: { userId: true } })).map((m) => m.userId),
        deleted: false,
      })
    }
    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.delete('/conversations/:id', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)
    const admin = await isConversationAdmin(user.id, agencyId, conversation)
    if (!admin) throw new AuthError('Only the conversation creator or an agency manager can delete it', 403)

    await db.chatConversation.update({ where: { id: conversation.id }, data: { deletedAt: new Date() } })
    const memberIds = (await db.chatMember.findMany({ where: { conversationId: conversation.id }, select: { userId: true } })).map((m) => m.userId)
    for (const userId of memberIds) {
      await forceLeaveConversation(conversation.id, userId)
    }
    emitChatConversationUpdated(agencyId, {
      id: conversation.id,
      type: conversation.type,
      title: conversation.title,
      e2eeEnabled: conversation.e2eeEnabled,
      memberIds,
      deleted: true,
    })
    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

// ─── Messages ───────────────────────────────────────────────────────────────

app.get('/conversations/:id/messages', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)

    const limit = Math.min(Math.max(Number.parseInt(c.req.query('limit') || '50', 10) || 50, 1), 100)
    const before = c.req.query('before') || ''
    const beforeFilter: { createdAt?: { lt: Date }; id?: { not: string } } = {}
    if (before) {
      const cursor = await db.chatMessage.findFirst({ where: { id: before, conversationId: conversation.id }, select: { createdAt: true, id: true } })
      if (!cursor) return c.json({ success: false, error: 'Unknown cursor message' }, 400)
      beforeFilter.createdAt = { lt: cursor.createdAt }
    }

    const rows = await db.chatMessage.findMany({
      where: { conversationId: conversation.id, ...beforeFilter },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: {
        sender: { select: USER_SELECT },
        attachments: true,
        receipts: { select: { userId: true, deliveredAt: true, readAt: true } },
      },
    })

    const messages = rows
      .slice()
      .reverse()
      .map((m) => ({
        id: m.id,
        conversationId: m.conversationId,
        sender: userDto(m.sender),
        kind: m.deletedAt ? 'system' : m.kind,
        body: m.deletedAt ? '' : m.body,
        bodyEncrypted: m.deletedAt ? false : m.bodyEncrypted,
        deleted: !!m.deletedAt,
        replyToId: m.replyToId,
        createdAt: m.createdAt,
        editedAt: m.editedAt,
        attachments: m.deletedAt ? [] : m.attachments.map(attachmentDto),
        receipts: m.receipts,
      }))
    return c.json({ success: true, messages, hasMore: rows.length === limit })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.post('/conversations/:id/messages', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    rateLimitUser(user.id, { windowMs: 60 * 1000, maxRequests: 90, prefix: 'chat-send' })
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)

    const body = await c.req.json().catch(() => ({}))
    const parsed = sendMessageSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: parsed.error.issues[0]?.message || 'Invalid message payload' }, 400)
    }
    const { kind, bodyEncrypted, replyToId, attachmentIds } = parsed.data
    let text = parsed.data.body

    // ── Body validation (E2EE envelope vs plaintext) ──
    if (bodyEncrypted) {
      if (!isPlausibleE2eeEnvelope(text)) {
        return c.json({ success: false, error: 'Invalid encrypted payload envelope' }, 400)
      }
    } else {
      text = sanitizeChatText(text, CHAT_MAX_BODY_CHARS)
    }

    if (kind === 'text' && !text.trim() && attachmentIds.length === 0) {
      return c.json({ success: false, error: 'Message body required' }, 400)
    }

    // ── Reply target must live in the SAME conversation ──
    if (replyToId) {
      const reply = await db.chatMessage.findFirst({
        where: { id: replyToId, conversationId: conversation.id },
        select: { id: true },
      })
      if (!reply) return c.json({ success: false, error: 'Reply target not found in this conversation' }, 400)
    }

    // ── Attachments: must be MY unclaimed uploads in THIS conversation ──
    if (attachmentIds.length > 0) {
      const owned = await db.chatAttachment.count({
        where: {
          id: { in: attachmentIds },
          conversationId: conversation.id,
          uploaderId: user.id,
          messageId: null,
        },
      })
      if (owned !== attachmentIds.length) {
        return c.json({ success: false, error: 'One or more attachments are invalid or already attached' }, 400)
      }
    }

    const now = new Date()
    const messageKind = attachmentIds.length > 0 ? (await db.chatAttachment.findFirst({ where: { id: attachmentIds[0] }, select: { kind: true } }))?.kind ?? 'file' : kind
    const message = await db.chatMessage.create({
      data: {
        conversationId: conversation.id,
        senderId: user.id,
        kind: messageKind,
        body: text,
        bodyEncrypted,
        replyToId: replyToId ?? null,
        attachments: attachmentIds.length > 0
          ? { connect: attachmentIds.map((id) => ({ id })) }
          : undefined,
      },
      include: {
        sender: { select: USER_SELECT },
        attachments: true,
        receipts: { select: { userId: true, deliveredAt: true, readAt: true } },
      },
    })

    // Receipt rows for every OTHER member (delivered/read filled by acks).
    const otherMembers = await db.chatMember.findMany({
      where: { conversationId: conversation.id, userId: { not: user.id } },
      select: { userId: true },
    })
    if (otherMembers.length > 0) {
      await db.chatReceipt.createMany({
        data: otherMembers.map((m) => ({ messageId: message.id, userId: m.userId })),
        skipDuplicates: true,
      })
    }

    await db.chatConversation.update({
      where: { id: conversation.id },
      data: { lastMessageAt: now },
    })

    const dto = {
      id: message.id,
      conversationId: message.conversationId,
      senderId: message.senderId,
      kind: message.kind,
      body: message.body,
      bodyEncrypted: message.bodyEncrypted,
      replyToId: message.replyToId,
      createdAt: message.createdAt.toISOString(),
      editedAt: null,
      attachments: message.attachments.map(attachmentDto),
    }
    const fullDto = { ...dto, sender: userDto(message.sender), receipts: [] }
    emitChatMessage(agencyId, fullDto)
    return c.json({ success: true, message: fullDto }, 201)
  } catch (error: unknown) {
    if (isRateLimitError(error)) return c.json(rateLimitErrorResponse(error).data, 429 as never)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.patch('/messages/:id', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const message = await db.chatMessage.findUnique({
      where: { id: c.req.param('id') },
      include: { conversation: true },
    })
    if (!message || message.conversation.agencyId !== agencyId || message.conversation.deletedAt) {
      throw new AuthError('Message not found', 404)
    }
    const member = await db.chatMember.findUnique({
      where: { conversationId_userId: { conversationId: message.conversationId, userId: user.id } },
    })
    if (!member) throw new AuthError('You are not a member of this conversation', 403)
    if (message.senderId !== user.id) throw new AuthError('Only the sender can edit a message', 403)
    if (message.deletedAt) throw new AuthError('Message was deleted', 400)

    const body = await c.req.json().catch(() => ({}))
    const parsed = editMessageSchema.safeParse(body)
    if (!parsed.success) return c.json({ success: false, error: 'Invalid edit payload' }, 400)

    let text = parsed.data.body
    if (parsed.data.bodyEncrypted) {
      if (!isPlausibleE2eeEnvelope(text)) return c.json({ success: false, error: 'Invalid encrypted payload envelope' }, 400)
    } else {
      text = sanitizeChatText(text, CHAT_MAX_BODY_CHARS)
      if (!text.trim()) return c.json({ success: false, error: 'Message body required' }, 400)
    }

    const updated = await db.chatMessage.update({
      where: { id: message.id },
      data: { body: text, bodyEncrypted: parsed.data.bodyEncrypted, editedAt: new Date() },
    })
    emitChatMessageUpdated(agencyId, message.conversationId, {
      id: updated.id,
      body: updated.body,
      bodyEncrypted: updated.bodyEncrypted,
      editedAt: updated.editedAt?.toISOString() ?? null,
      kind: updated.kind,
    })
    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.delete('/messages/:id', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const message = await db.chatMessage.findUnique({
      where: { id: c.req.param('id') },
      include: { conversation: true },
    })
    if (!message || message.conversation.agencyId !== agencyId || message.conversation.deletedAt) {
      throw new AuthError('Message not found', 404)
    }
    const member = await db.chatMember.findUnique({
      where: { conversationId_userId: { conversationId: message.conversationId, userId: user.id } },
    })
    if (!member) throw new AuthError('You are not a member of this conversation', 403)
    if (message.senderId !== user.id) {
      const admin = await isConversationAdmin(user.id, agencyId, message.conversation)
      if (!admin) throw new AuthError('Only the sender or a conversation admin can delete a message', 403)
    }

    const updated = await db.chatMessage.update({
      where: { id: message.id },
      data: { deletedAt: new Date() },
    })
    emitChatMessageUpdated(agencyId, message.conversationId, {
      id: updated.id,
      body: '',
      bodyEncrypted: false,
      editedAt: null,
      deletedAt: updated.deletedAt?.toISOString() ?? null,
      kind: 'system',
    })
    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

// ─── Delivery + read receipts ───────────────────────────────────────────────

app.post('/conversations/:id/deliver', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)
    const body = await c.req.json().catch(() => ({}))
    const parsed = deliverSchema.safeParse(body)
    if (!parsed.success) return c.json({ success: false, error: 'Invalid deliver payload' }, 400)

    const now = new Date()
    const res = await db.chatReceipt.updateMany({
      where: { messageId: { in: parsed.data.messageIds }, userId: user.id, deliveredAt: null },
      data: { deliveredAt: now },
    })
    if (res.count > 0) {
      emitChatReceipt(agencyId, conversation.id, {
        userId: user.id,
        messageIds: parsed.data.messageIds,
        deliveredAt: now.toISOString(),
        readAt: null,
        lastReadAt: null,
      })
    }
    return c.json({ success: true, updated: res.count })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.post('/conversations/:id/read', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)
    const body = await c.req.json().catch(() => ({}))
    const parsed = markReadSchema.safeParse(body)
    if (!parsed.success) return c.json({ success: false, error: 'Invalid read payload' }, 400)

    const now = new Date()
    // 0.7.19 — single-SQL read path: the receipt rows are filtered through the
    // message RELATION directly instead of materialising every message id in
    // the conversation first (the old findMany was unbounded — a 5k-message
    // thread paid a 5k-row read + a 5k-element IN() update on every open).
    let cursorCreatedAt: Date | undefined
    if (parsed.data.messageId) {
      const cursor = await db.chatMessage.findFirst({
        where: { id: parsed.data.messageId, conversationId: conversation.id },
        select: { createdAt: true },
      })
      if (!cursor) return c.json({ success: false, error: 'Unknown message' }, 400)
      cursorCreatedAt = cursor.createdAt
    }
    const receiptWhere = {
      userId: user.id,
      readAt: null,
      message: {
        conversationId: conversation.id,
        deletedAt: null,
        ...(cursorCreatedAt ? { createdAt: { lte: cursorCreatedAt } } : {}),
      },
    }
    const res = await db.chatReceipt.updateMany({
      where: receiptWhere,
      data: { readAt: now, ...(process.env.CHAT_SKIP_DELIVER_ON_READ ? {} : { deliveredAt: now }) },
    })
    await db.chatMember.updateMany({
      where: { conversationId: conversation.id, userId: user.id },
      data: { lastReadAt: now },
    })
    // Broadcast ids are CAPPED to the newest unread window — the payload rides
    // the socket to every member, so it must stay small. Receipts beyond the
    // cap are already persisted server-side and surface on the next history
    // load / list refresh (myLastReadAt).
    const readMessageIds = (
      await db.chatMessage.findMany({
        where: receiptWhere.message,
        select: { id: true },
        orderBy: { createdAt: 'desc' },
        take: 300,
      })
    ).map((m) => m.id).reverse()
    if (res.count > 0 || readMessageIds.length > 0) {
      emitChatReceipt(agencyId, conversation.id, {
        userId: user.id,
        messageIds: readMessageIds,
        deliveredAt: now.toISOString(),
        readAt: now.toISOString(),
        lastReadAt: now.toISOString(),
      })
    }
    return c.json({ success: true, readCount: res.count })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

// ─── Uploads ────────────────────────────────────────────────────────────────

app.post('/uploads', async (c) => {
  try {
    const { user, agencyId, profile } = await requireChatContext(c)
    await requireChatGate(agencyId)
    rateLimitUser(user.id, { windowMs: 60 * 60 * 1000, maxRequests: 30, prefix: 'chat-upload' })
    enforceRateLimit(c, { windowMs: 60 * 1000, maxRequests: 20, prefix: 'chat-upload-ip' })

    const formData = await c.req.formData()
    const file = formData.get('file') as File | null
    const conversationId = String(formData.get('conversationId') ?? '')
    const declaredKind = String(formData.get('kind') ?? 'file')
    const encrypted = String(formData.get('encrypted') ?? '0') === '1'
    const declaredWidth = Number.parseInt(String(formData.get('width') ?? ''), 10)
    const declaredHeight = Number.parseInt(String(formData.get('height') ?? ''), 10)
    const declaredDuration = Number.parseInt(String(formData.get('durationMs') ?? ''), 10)

    if (!file || typeof file === 'string') {
      return c.json({ success: false, error: 'No file provided' }, 400)
    }
    if (!isChatAttachmentKind(declaredKind)) {
      return c.json({ success: false, error: 'Unknown attachment kind' }, 400)
    }
    // The upload must target a conversation I am a member of.
    await requireMembership(agencyId, conversationId, user.id)

    const buffer = Buffer.from(await file.arrayBuffer())
    if (buffer.length > chatMaxBytes(declaredKind as ChatAttachmentKind, profile)) {
      const mb = Math.round(chatMaxBytes(declaredKind as ChatAttachmentKind, profile) / 1024 / 1024)
      return c.json({ success: false, error: `File too large — ${declaredKind} limit is ${mb}MB`, code: 'TOO_LARGE' }, 400)
    }

    // ── Daily per-agency quota ──
    const startOfDay = new Date()
    startOfDay.setHours(0, 0, 0, 0)
    const agencyStaffRows = await db.agencyStaff.findMany({ where: { agencyId }, select: { userId: true } })
    const used = await db.chatAttachment.aggregate({
      where: { uploaderId: { in: agencyStaffRows.map((s) => s.userId) }, createdAt: { gte: startOfDay } },
      _sum: { sizeBytes: true },
    })
    const usedBytes = used._sum.sizeBytes ?? 0
    if (usedBytes + buffer.length > chatDailyQuotaBytes(profile)) {
      return c.json(
        { success: false, error: 'Agency daily upload quota exceeded — try again tomorrow or use the local network', code: 'QUOTA_EXCEEDED' },
        413,
      )
    }

    // ── Validation ──
    // Encrypted (E2EE) payloads are opaque ciphertext — magic-byte sniffing is
    // impossible by design, so only the size cap + declared kind + extension
    // whitelist + name sanitization apply. Such blobs are ALWAYS served as
    // application/octet-stream + Content-Disposition: attachment (never
    // rendered inline by any browser), and only for conversation members.
    const fileName = file.name || 'attachment'
    let mime: string
    let kind: ChatAttachmentKind = declaredKind as ChatAttachmentKind
    let ext: string
    if (encrypted) {
      const extMatch = fileName.toLowerCase().match(/\.([a-z0-9]{1,10})$/)
      const candidate = extMatch?.[1] ?? ''
      if (!candidate || !CHAT_MIME_BY_EXT[candidate]) {
        return c.json({ success: false, error: `Extension ".${candidate || '?'}" is not allowed` }, 400)
      }
      // Extension must still belong to the declared kind's whitelist.
      const kindExts = CHAT_KIND_EXTENSIONS[kind]
      if (!kindExts.has(candidate)) {
        return c.json({ success: false, error: `Extension ".${candidate}" not allowed for ${kind} attachments` }, 400)
      }
      ext = candidate
      mime = 'application/octet-stream'
      if (buffer.length > chatMaxBytes(kind, profile)) {
        return c.json({ success: false, error: 'File too large' }, 400)
      }
    } else {
      const check = validateChatUpload(buffer, fileName, declaredKind, profile)
      if (!check.ok) {
        return c.json({ success: false, error: check.error, code: check.code }, 400)
      }
      kind = check.kind
      mime = check.mime
      ext = check.ext
    }

    const safeName = sanitizeChatFileName(fileName, ext)
    const filename = makeFilename(ext)
    const saved = await saveUpload('chat', buffer, filename)
    const checksum = createHash('sha256').update(buffer).digest('hex')

    const attachment = await db.chatAttachment.create({
      data: {
        conversationId,
        uploaderId: user.id,
        kind,
        fileName: safeName,
        mimeType: encrypted ? 'application/octet-stream' : mime,
        sizeBytes: buffer.length,
        checksum,
        storagePath: saved.storagePath,
        encrypted,
        width: Number.isFinite(declaredWidth) && declaredWidth > 0 ? declaredWidth : null,
        height: Number.isFinite(declaredHeight) && declaredHeight > 0 ? declaredHeight : null,
        durationMs: Number.isFinite(declaredDuration) && declaredDuration > 0 ? declaredDuration : null,
      },
    })

    return c.json({ success: true, attachment: attachmentDto(attachment) }, 201)
  } catch (error: unknown) {
    if (isRateLimitError(error)) return c.json(rateLimitErrorResponse(error).data, 429 as never)
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.get('/attachments/:id', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    const attachment = await db.chatAttachment.findUnique({
      where: { id: c.req.param('id') },
      include: { message: { include: { conversation: { select: { agencyId: true, deletedAt: true } } } } },
    })
    if (!attachment) throw new AuthError('Attachment not found', 404)
    const conversationId = attachment.message?.conversationId ?? attachment.conversationId
    const conv = await db.chatConversation.findFirst({
      where: { id: conversationId, deletedAt: null },
      select: { id: true, agencyId: true },
    })
    if (!conv || conv.agencyId !== agencyId) {
      throw new AuthError('Attachment not found', 404)
    }
    // Conversation membership is THE access control for chat blobs. A
    // not-yet-attached upload (composer preview) is visible to its uploader
    // only; once claimed by a message, every member can fetch it.
    const member = await db.chatMember.findUnique({
      where: { conversationId_userId: { conversationId, userId: user.id } },
    })
    if (!member) throw new AuthError('You are not a member of this conversation', 403)
    if (!attachment.messageId && attachment.uploaderId !== user.id) {
      throw new AuthError('Attachment not found', 404)
    }

    const filePath = resolveRelativeStoragePath(attachment.storagePath)
    if (!filePath) throw new AuthError('Invalid attachment path', 400)
    let data: Buffer
    try {
      data = await fs.promises.readFile(filePath)
    } catch {
      throw new AuthError('Attachment file missing', 404)
    }

    // Integrity check (content-addressed blob — a mismatch means corruption).
    const checksum = createHash('sha256').update(data).digest('hex')

    const etag = `"${attachment.checksum}"`
    if (c.req.header('If-None-Match') === etag) {
      return new Response(null, { status: 304, headers: { ETag: etag } })
    }

    const inline = !attachment.encrypted && isInlineRenderable(attachment.kind as ChatAttachmentKind, attachment.mimeType)
    const mime = attachment.encrypted ? 'application/octet-stream' : attachment.mimeType
    // RFC 5987 filename* — sanitized again for header safety.
    const headerName = attachment.fileName.replace(/[^\w.\- ()\u0080-\uffff]/g, '_').slice(0, 120)
    return new Response(new Uint8Array(data), {
      status: 200,
      headers: {
        'Content-Type': mime,
        'Content-Length': String(data.length),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=31536000, immutable',
        ETag: etag,
        'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${headerName.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(headerName)}`,
        'X-Chat-Checksum': checksum === attachment.checksum ? 'ok' : 'mismatch',
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.delete('/attachments/:id', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const attachment = await db.chatAttachment.findUnique({ where: { id: c.req.param('id') } })
    if (!attachment || attachment.messageId) {
      return c.json({ success: false, error: 'Attachment not found or already sent' }, 404)
    }
    const { conversation } = await requireMembership(agencyId, attachment.conversationId, user.id)
    if (attachment.uploaderId !== user.id) {
      const admin = await isConversationAdmin(user.id, agencyId, conversation)
      if (!admin) throw new AuthError('Only the uploader can remove a pending attachment', 403)
    }
    await deleteByStoragePath(attachment.storagePath).catch(() => false)
    await db.chatAttachment.delete({ where: { id: attachment.id } })
    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

// ─── Presence + roster ──────────────────────────────────────────────────────

app.get('/presence', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { ownerId: true } })
    if (!agency) throw new AuthError('Agency not found', 404)
    const staffRows = await db.agencyStaff.findMany({
      where: { agencyId, isActive: true },
      select: { user: { select: USER_SELECT } },
    })
    const ownerRow = await db.user.findUnique({ where: { id: agency.ownerId }, select: USER_SELECT })
    const roster = new Map<string, UserRow>()
    for (const s of staffRows) roster.set(s.user.id, s.user)
    if (ownerRow) roster.set(ownerRow.id, ownerRow)
    roster.delete(user.id) // self rides separately
    const onlineUserIds = chatPresenceList(agencyId)
    return c.json({
      success: true,
      staff: [...roster.values()].map((u) => userDto(u)),
      onlineUserIds,
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

// ─── E2EE key exchange ──────────────────────────────────────────────────────

app.post('/keys', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const body = await c.req.json().catch(() => ({}))
    const parsed = registerDeviceKeySchema.safeParse(body)
    if (!parsed.success || !isPlausibleDeviceId(parsed.data.deviceId) || !isPlausiblePublicKey(parsed.data.publicKey)) {
      return c.json({ success: false, error: 'Invalid device key payload' }, 400)
    }
    await db.chatDeviceKey.upsert({
      where: { userId_deviceId: { userId: user.id, deviceId: parsed.data.deviceId } },
      create: { userId: user.id, deviceId: parsed.data.deviceId, publicKey: parsed.data.publicKey },
      update: { publicKey: parsed.data.publicKey },
    })
    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.get('/keys', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const deviceKeys = await db.chatDeviceKey.findMany({ where: { userId: user.id } })
    const conversationKeys = await db.chatConversationKey.findMany({ where: { forUserId: user.id } })
    return c.json({
      success: true,
      deviceKeys: deviceKeys.map((k) => ({ deviceId: k.deviceId, publicKey: k.publicKey })),
      conversationKeys: conversationKeys.map((k) => ({
        conversationId: k.conversationId,
        forDeviceId: k.forDeviceId,
        wrappedKey: k.wrappedKey,
      })),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.get('/keys/public', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const raw = c.req.query('userIds') ?? ''
    const userIds = [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 100)
    if (userIds.length === 0) return c.json({ success: true, keys: [] })
    // Recipients must be agency members (owner or active staff) — no key
    // material may leave the agency.
    const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { ownerId: true } })
    if (!agency) throw new AuthError('Agency not found', 404)
    const staffRows = await db.agencyStaff.findMany({
      where: { agencyId, userId: { in: userIds }, isActive: true },
      select: { userId: true },
    })
    const allowed = new Set<string>(staffRows.map((r) => r.userId))
    if (userIds.includes(agency.ownerId)) allowed.add(agency.ownerId)
    const keys = await db.chatDeviceKey.findMany({
      where: { userId: { in: [...allowed] } },
    })
    return c.json({
      success: true,
      keys: keys.map((k) => ({ userId: k.userId, deviceId: k.deviceId, publicKey: k.publicKey })),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.post('/conversations/:id/keys', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)
    if (!conversation.e2eeEnabled) {
      return c.json({ success: false, error: 'This conversation is not end-to-end encrypted' }, 400)
    }
    const body = await c.req.json().catch(() => ({}))
    const parsed = publishKeysSchema.safeParse(body)
    if (!parsed.success) return c.json({ success: false, error: 'Invalid key payload' }, 400)

    // SECURITY: every recipient must be a CURRENT member — the wrapped-key
    // channel must never become a key-export path to non-members.
    const memberIds = new Set(
      (await db.chatMember.findMany({ where: { conversationId: conversation.id }, select: { userId: true } })).map((m) => m.userId),
    )
    const rows = parsed.data.keys.filter((k) => memberIds.has(k.forUserId) && isPlausibleWrappedKey(k.wrappedKey))
    if (rows.length === 0) return c.json({ success: false, error: 'No valid wrapped keys' }, 400)

    // Upsert (NOT createMany+skipDuplicates): a device that re-publishes its
    // keypair must get its stale wrapped blob REPLACED, otherwise rotation
    // leaves the device permanently unable to unwrap the conversation key.
    let stored = 0
    for (const k of rows) {
      await db.chatConversationKey.upsert({
        where: {
          conversationId_forUserId_forDeviceId: {
            conversationId: conversation.id,
            forUserId: k.forUserId,
            forDeviceId: k.forDeviceId,
          },
        },
        create: {
          conversationId: conversation.id,
          forUserId: k.forUserId,
          forDeviceId: k.forDeviceId,
          wrappedKey: k.wrappedKey,
        },
        update: { wrappedKey: k.wrappedKey },
      })
      stored++
    }
    return c.json({ success: true, stored })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

app.get('/conversations/:id/keys', async (c) => {
  try {
    const { user, agencyId } = await requireChatContext(c)
    await requireChatGate(agencyId)
    const { conversation } = await requireMembership(agencyId, c.req.param('id'), user.id)
    const keys = await db.chatConversationKey.findMany({
      where: { conversationId: conversation.id, forUserId: user.id },
    })
    return c.json({
      success: true,
      keys: keys.map((k) => ({ forDeviceId: k.forDeviceId, wrappedKey: k.wrappedKey })),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

// ─── Ops: SUPER_ADMIN retention purge (also used by the e2e suite) ─────────

app.post('/admin/purge', async (c) => {
  try {
    const user = await requireAuth(c)
    if (user.role !== 'SUPER_ADMIN') throw new AuthError('SUPER_ADMIN only', 403)
    const { runChatRetentionPurge } = await import('../workers/chat-retention-worker')
    const result = await runChatRetentionPurge()
    return c.json({ success: true, ...result })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as never)
  }
})

export const chatRoutes = app
