/**
 * chat-realtime.ts — 0.7.17 chat Socket.IO bridge (cloud API).
 *
 * Mirrors the setSyncNotifyIo pattern: index.ts hands the module the live
 * SocketIOServer at boot (`setChatIo`) and route modules call the emit
 * helpers directly — no loopback POST /emit hop needed for chat because the
 * chat routes run in the SAME process as the socket server.
 *
 * Rooms:
 *   conversation:<id>  — members only (join is DB-membership-checked in
 *                        index.ts). Carries message/receipt/typing traffic.
 *   agency:<id>        — privacy-safe ENVELOPES only (new-message badges,
 *                        conversation list updates, presence). NEVER carries
 *                        a message body — staff sockets that are not members
 *                        of the conversation must not see its content.
 *
 * Payload shape matches the platform contract:
 *   { type, agencyId, userId?, conversationId?, data, timestamp }
 */

import type { Server as SocketIOServer, Socket } from 'socket.io'

let io: SocketIOServer | null = null

export function setChatIo(server: SocketIOServer | null): void {
  io = server
}

export function chatIo(): SocketIOServer | null {
  return io
}

// ─── Presence (chat surface) ────────────────────────────────────────────────
// agencyId → userId → number of joined conversation sockets (ref-counted so
// multi-device staff stay "online" until the last socket leaves).

const chatPresence = new Map<string, Map<string, number>>()

export function chatPresenceAdd(agencyId: string, userId: string): boolean {
  let users = chatPresence.get(agencyId)
  if (!users) {
    users = new Map()
    chatPresence.set(agencyId, users)
  }
  const next = (users.get(userId) ?? 0) + 1
  users.set(userId, next)
  return next === 1 // true = the user just came online for chat
}

export function chatPresenceRemove(agencyId: string, userId: string): boolean {
  const users = chatPresence.get(agencyId)
  if (!users) return false
  const count = (users.get(userId) ?? 0) - 1
  if (count <= 0) {
    users.delete(userId)
  } else {
    users.set(userId, count)
  }
  if (users.size === 0) chatPresence.delete(agencyId)
  return count <= 0
}

/** userIds currently online for chat in the agency. */
export function chatPresenceList(agencyId: string): string[] {
  return [...(chatPresence.get(agencyId)?.keys() ?? [])]
}

export function emitChatPresence(agencyId: string, userId: string, online: boolean): void {
  if (!io) return
  io.to(`agency:${agencyId}`).emit('chat:presence', {
    type: 'chat:presence',
    agencyId,
    userId,
    data: { userId, online, onlineUserIds: chatPresenceList(agencyId) },
    timestamp: Date.now(),
  })
}

// ─── Event emitters ─────────────────────────────────────────────────────────

export interface ChatMessageEmitData {
  id: string
  conversationId: string
  senderId: string
  kind: string
  body: string
  bodyEncrypted: boolean
  replyToId?: string | null
  createdAt: string
  editedAt?: string | null
  attachments?: Array<{
    id: string
    kind: string
    fileName: string
    mimeType: string
    sizeBytes: number
    encrypted: boolean
    width?: number | null
    height?: number | null
    durationMs?: number | null
  }>
}

/** Full message → conversation room (members only). */
export function emitChatMessage(agencyId: string, message: ChatMessageEmitData): number {
  if (!io) return 0
  const payload = {
    type: 'chat:message' as const,
    agencyId,
    userId: message.senderId,
    conversationId: message.conversationId,
    data: message,
    timestamp: Date.now(),
  }
  io.to(`conversation:${message.conversationId}`).emit('chat:message', payload)
  // Privacy-safe badge envelope to the agency room — metadata only, NO body.
  const preview =
    message.bodyEncrypted
      ? { encrypted: true }
      : { kind: message.kind, hasAttachments: (message.attachments?.length ?? 0) > 0 }
  const badge = {
    type: 'chat:activity' as const,
    agencyId,
    userId: message.senderId,
    conversationId: message.conversationId,
    data: { conversationId: message.conversationId, senderId: message.senderId, createdAt: message.createdAt, ...preview },
    timestamp: Date.now(),
  }
  io.to(`agency:${agencyId}`).emit('chat:activity', badge)
  const room = io.sockets.adapter.rooms.get(`conversation:${message.conversationId}`)
  return room ? room.size : 0
}

export function emitChatMessageUpdated(
  agencyId: string,
  conversationId: string,
  message: { id: string; body: string; bodyEncrypted: boolean; editedAt: string | null; deletedAt?: string | null; kind: string },
): void {
  if (!io) return
  io.to(`conversation:${conversationId}`).emit('chat:message:updated', {
    type: 'chat:message:updated',
    agencyId,
    conversationId,
    data: message,
    timestamp: Date.now(),
  })
}

export function emitChatReceipt(
  agencyId: string,
  conversationId: string,
  data: { userId: string; messageIds: string[]; readAt: string | null; deliveredAt: string | null; lastReadAt: string | null },
): void {
  if (!io) return
  io.to(`conversation:${conversationId}`).emit('chat:receipt', {
    type: 'chat:receipt',
    agencyId,
    conversationId,
    userId: data.userId,
    data,
    timestamp: Date.now(),
  })
}

/** Conversation list changed (created / members changed / title / deleted). */
export function emitChatConversationUpdated(
  agencyId: string,
  conversation: {
    id: string
    type: string
    title: string | null
    e2eeEnabled: boolean
    memberIds: string[]
    deleted: boolean
  },
): void {
  if (!io) return
  io.to(`agency:${agencyId}`).emit('chat:conversation-updated', {
    type: 'chat:conversation-updated',
    agencyId,
    conversationId: conversation.id,
    data: conversation,
    timestamp: Date.now(),
  })
}

/**
 * SECURITY: when a member is removed from a conversation, every socket of
 * that user must LEAVE the conversation room immediately — a join-time
 * membership check alone would leave the removed user's sockets subscribed
 * to new traffic until disconnect. Force-leaves all matching sockets.
 */
export async function forceLeaveConversation(conversationId: string, userId: string): Promise<void> {
  if (!io) return
  try {
    const sockets = await io.in(`conversation:${conversationId}`).fetchSockets()
    for (const socket of sockets) {
      const auth = (socket as unknown as { _authUser?: { id?: string } | null })._authUser
      if (auth?.id === userId) {
        socket.leave(`conversation:${conversationId}`)
      }
    }
  } catch (err) {
    console.warn('[chat-realtime] forceLeaveConversation failed:', (err as Error).message)
  }
}
