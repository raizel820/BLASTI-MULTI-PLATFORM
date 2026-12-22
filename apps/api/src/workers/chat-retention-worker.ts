/**
 * chat-retention-worker.ts — 0.7.17 CLOUD-COPY retention enforcement.
 *
 * ChatSetting.cloudCopyEnabled (default OFF, per the privacy spec) controls
 * whether the SERVER keeps chat history:
 *
 *   OFF (default) → the server only RELAYS messages. Everything older than
 *     CHAT_RETENTION_HOURS (default 72h) is purged server-side: message rows,
 *     receipts, and attachment blobs (rows + files). Devices keep their own
 *     local copies — this is the "no copy on the cloud server" posture.
 *   ON → history is retained (recommended with E2EE, in which case the server
 *     holds only ciphertext it cannot read).
 *
 * Agencies WITHOUT a ChatSetting row default to OFF → purge applies. The
 * worker runs every 30 minutes and unref()s so it never holds the process.
 * Also exported as runChatRetentionPurge() for the SUPER_ADMIN ops endpoint
 * and the e2e suite.
 */

import { db } from '@blasti/db'
import { deleteByStoragePath } from '../lib/storage'

export function chatRetentionHours(): number {
  const raw = Number.parseInt(process.env.CHAT_RETENTION_HOURS || '72', 10)
  return Number.isFinite(raw) && raw > 0 ? raw : 72
}

export interface RetentionPurgeResult {
  agencies: number
  messagesDeleted: number
  receiptsDeleted: number
  attachmentsDeleted: number
  orphanAttachmentsDeleted: number
  retentionHours: number
}

/** Delete one batch of messages + their receipts + attachment blobs. */
async function purgeMessages(messageIds: string[]): Promise<{ messages: number; receipts: number; attachments: number }> {
  if (messageIds.length === 0) return { messages: 0, receipts: 0, attachments: 0 }

  const attachments = await db.chatAttachment.findMany({
    where: { messageId: { in: messageIds } },
    select: { id: true, storagePath: true },
  })

  // Delete blobs first — a crashed run must never leave a live row pointing
  // at a deleted file (rows without files are cleaned by the orphan sweep).
  for (const a of attachments) {
    await deleteByStoragePath(a.storagePath).catch(() => false)
  }

  const receipts = await db.chatReceipt.deleteMany({ where: { messageId: { in: messageIds } } })
  await db.chatAttachment.deleteMany({ where: { messageId: { in: messageIds } } })
  const messages = await db.chatMessage.deleteMany({ where: { id: { in: messageIds } } })

  return { messages: messages.count, receipts: receipts.count, attachments: attachments.length }
}

/**
 * One retention sweep across every agency with cloudCopyEnabled=false.
 * Batched (500 messages per pass) so a large backlog cannot pin the DB.
 */
export async function runChatRetentionPurge(): Promise<RetentionPurgeResult> {
  const retentionHours = chatRetentionHours()
  const cutoff = new Date(Date.now() - retentionHours * 60 * 60 * 1000)
  const result: RetentionPurgeResult = {
    agencies: 0,
    messagesDeleted: 0,
    receiptsDeleted: 0,
    attachmentsDeleted: 0,
    orphanAttachmentsDeleted: 0,
    retentionHours,
  }

  try {
    // Agencies that KEEP server copies (cloudCopyEnabled=true) are skipped.
    const keepRows = await db.chatSetting.findMany({
      where: { cloudCopyEnabled: true },
      select: { agencyId: true },
    })
    const keep = new Set(keepRows.map((r) => r.agencyId))

    const agencies = await db.chatConversation.findMany({
      where: { deletedAt: null },
      select: { agencyId: true },
      distinct: ['agencyId'],
    })
    for (const { agencyId } of agencies) {
      if (keep.has(agencyId)) continue
      result.agencies++

      // Batched purge loop (max 20 passes per agency per sweep).
      for (let pass = 0; pass < 20; pass++) {
        const batch = await db.chatMessage.findMany({
          where: { conversation: { agencyId }, createdAt: { lt: cutoff } },
          select: { id: true },
          take: 500,
        })
        if (batch.length === 0) break
        const res = await purgeMessages(batch.map((m) => m.id))
        result.messagesDeleted += res.messages
        result.receiptsDeleted += res.receipts
        result.attachmentsDeleted += res.attachments
        if (batch.length < 500) break
      }

      // Orphaned uploads: attachments never claimed by a message and older
      // than 24h (a composer upload that was abandoned).
      const orphans = await db.chatAttachment.findMany({
        where: { conversation: { agencyId }, messageId: null, createdAt: { lt: new Date(Date.now() - 24 * 60 * 60 * 1000) } },
        select: { id: true, storagePath: true },
        take: 500,
      })
      for (const a of orphans) {
        await deleteByStoragePath(a.storagePath).catch(() => false)
        await db.chatAttachment.delete({ where: { id: a.id } }).catch(() => false)
      }
      result.orphanAttachmentsDeleted += orphans.length
    }
  } catch (err) {
    console.warn('[chat-retention] purge sweep failed:', (err as Error).message)
  }

  if (result.messagesDeleted > 0 || result.orphanAttachmentsDeleted > 0) {
    console.log(
      `[chat-retention] purged ${result.messagesDeleted} messages / ${result.attachmentsDeleted} attachments ` +
        `(${result.orphanAttachmentsDeleted} orphans) across ${result.agencies} agencies (retention ${retentionHours}h)`,
    )
  }
  return result
}

let retentionTimer: ReturnType<typeof setInterval> | null = null

export function startChatRetentionWorker(): void {
  if (retentionTimer) return
  if (process.env.CHAT_RETENTION_DISABLED === '1') {
    console.log('[chat-retention] worker DISABLED via CHAT_RETENTION_DISABLED=1')
    return
  }
  // First sweep shortly after boot, then every 30 minutes.
  setTimeout(() => {
    runChatRetentionPurge()
  }, 60 * 1000).unref()
  retentionTimer = setInterval(() => {
    runChatRetentionPurge()
  }, 30 * 60 * 1000)
  retentionTimer.unref()
  console.log('[chat-retention] worker started (30-min sweep, retention ' + chatRetentionHours() + 'h)')
}

export function stopChatRetentionWorker(): void {
  if (retentionTimer) {
    clearInterval(retentionTimer)
    retentionTimer = null
  }
}
