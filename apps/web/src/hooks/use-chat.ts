'use client'

/**
 * use-chat.ts — 0.7.17 data layer for the internal agency chat UI.
 *
 * One hook owns: conversation list, active thread messages, realtime
 * subscription (chat:* events), receipts, typing indicators, presence,
 * attachments upload and the E2EE encrypt/decrypt path. REST goes through
 * apiFetch (Cloud → LAN → offline failover, auth headers included), so the
 * same hook serves the browser, the Android WebView and the desktop shell.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import { apiFetch } from '@/lib/api-fetch'
import { useAppStore } from '@/store/use-app-store'
import { useLanguage } from '@/hooks/use-language'
import { useRealtime } from '@/hooks/use-realtime'
import {
  decryptChatFile,
  decryptChatText,
  encryptChatFile,
  encryptChatText,
  forgetConversationKey,
  getDeviceIdentity,
  getOrCreateConversationKeyBytes,
  hasLocalConversationKey,
  publishDeviceKey,
  unwrapConversationKey,
  wrapConversationKeyFor,
} from '@/lib/chat-e2ee'

// ─── DTOs ───────────────────────────────────────────────────────────────────

export interface ChatUser {
  id: string
  username: string
  fullName: string
  fullNameAr?: string | null
  fullNameFr?: string | null
  avatarUrl?: string | null
  role: string
  isAppOnline?: boolean
  memberRole?: string
  online?: boolean
  lastReadAt?: string | null
}

export interface ChatAttachmentDto {
  id: string
  kind: string
  fileName: string
  mimeType: string
  sizeBytes: number
  encrypted: boolean
  width: number | null
  height: number | null
  durationMs: number | null
  url: string
}

export interface ChatMessageDto {
  id: string
  conversationId: string
  sender: ChatUser
  kind: string
  body: string
  bodyEncrypted: boolean
  deleted?: boolean
  replyToId?: string | null
  createdAt: string
  editedAt?: string | null
  attachments: ChatAttachmentDto[]
  receipts: Array<{ userId: string; deliveredAt: string | null; readAt: string | null }>
}

export interface ChatConversationDto {
  id: string
  type: 'direct' | 'group' | string
  title: string
  e2eeEnabled: boolean
  createdById: string
  createdAt: string
  lastMessageAt: string | null
  myLastReadAt: string | null
  myRole: string
  members: ChatUser[]
  partner: ChatUser | null
  memberCount: number
}

export interface ChatSettingsDto {
  settings: { cloudCopyEnabled: boolean; e2eeByDefault: boolean }
  limits: {
    profile: string
    image: number
    audio: number
    video: number
    file: number
    maxAttachmentsPerMessage: number
    maxBodyChars: number
    dailyQuotaBytes: number
    usedTodayBytes: number
    retentionHours: number | null
  }
  canManageSettings: boolean
}

export interface ChatRosterUser extends ChatUser {}

interface ChatLock {
  locked: boolean
  code?: string
  message?: string
}

const conversationTitle = (conv: ChatConversationDto, lang: string): string => {
  if (conv.type === 'direct' && conv.partner) return conv.partner.fullName
  return conv.title || ''
}

const conversationPartnerName = (conv: ChatConversationDto, lang: string): string => {
  if (conv.type === 'direct' && conv.partner) {
    if (lang === 'ar' && conv.partner.fullNameAr) return conv.partner.fullNameAr
    if (lang === 'fr' && conv.partner.fullNameFr) return conv.partner.fullNameFr
    return conv.partner.fullName
  }
  return ''
}

// ─── Attachment blob cache (authenticated + E2EE-decrypted object URLs) ─────

const blobUrlCache = new Map<string, string>()

export async function loadAttachmentObjectUrl(
  attachment: ChatAttachmentDto,
  conversationId: string,
): Promise<string> {
  const cached = blobUrlCache.get(attachment.id)
  if (cached) return cached
  const res = await apiFetch(attachment.url, { cacheTtl: 0 })
  if (!res.ok) throw new Error(`attachment fetch failed (${res.status})`)
  const blob = await res.blob()
  let url: string
  if (attachment.encrypted) {
    const buf = await blob.arrayBuffer()
    const plain = await decryptChatFile(conversationId, buf)
    url = URL.createObjectURL(new Blob([plain], { type: attachment.mimeType }))
  } else {
    url = URL.createObjectURL(blob)
  }
  blobUrlCache.set(attachment.id, url)
  return url
}

// ─── The hook ───────────────────────────────────────────────────────────────

export function useAgencyChat() {
  const user = useAppStore((s) => s.user)
  const { lang: language, t } = useLanguage()
  const agencyId = user?.agencyId ?? null
  const userId = user?.id ?? null

  const [settings, setSettings] = useState<ChatSettingsDto | null>(null)
  const [lock, setLock] = useState<ChatLock | null>(null)
  const [conversations, setConversations] = useState<ChatConversationDto[]>([])
  const [onlineUserIds, setOnlineUserIds] = useState<string[]>([])
  const [loadingList, setLoadingList] = useState(true)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [messages, setMessages] = useState<ChatMessageDto[]>([])
  const [loadingThread, setLoadingThread] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [sending, setSending] = useState(false)
  const [typingUsers, setTypingUsers] = useState<Record<string, { name: string; at: number }>>({})
  const [decrypted, setDecrypted] = useState<Record<string, string>>({})
  const [attachmentUrls, setAttachmentUrls] = useState<Record<string, string>>({})
  const [attachmentUploading, setAttachmentUploading] = useState(false)

  const activeIdRef = useRef<string | null>(null)
  useEffect(() => { activeIdRef.current = activeId }, [activeId])
  const agencyRef = useRef(agencyId)
  useEffect(() => { agencyRef.current = agencyId }, [agencyId])

  // ── Realtime singleton (declared FIRST — callbacks below close over it) ──
  const realtime = useRealtime({ autoConnect: true, rooms: agencyId ? [`agency:${agencyId}`] : [] })

  // ── REST helpers ──
  const chatApi = useCallback(
    async (path: string, init?: { method?: string; headers?: Record<string, string>; body?: BodyInit | null; cacheTtl?: number; timeout?: number }) => {
      return apiFetch(path, { cacheTtl: 0, ...init })
    },
    [],
  )

  const fetchJson = useCallback(
    async <T,>(path: string, init?: { method?: string; headers?: Record<string, string>; body?: BodyInit | null }): Promise<(T & { success?: boolean }) | null> => {
      try {
        const res = await chatApi(path, init)
        const data = (await res.json()) as { success?: boolean; error?: string; code?: string } & T
        if (!res.ok) {
          if (res.status === 402 || res.status === 403) {
            setLock({ locked: true, code: (data as { code?: string }).code, message: (data as { error?: string }).error })
            return data as T & { success?: boolean }
          }
          throw new Error((data as { error?: string }).error || `${res.status}`)
        }
        return data as T & { success?: boolean }
      } catch (err) {
        // Network-layer failure (both layers down) — surface a soft state.
        const message = err instanceof Error ? err.message : 'network'
        if (!message.startsWith('Failed to fetch') && !message.includes('NetworkError')) {
          console.warn('[chat] api error:', message)
        } else {
          setLock((prev) => prev ?? { locked: false, message: 'offline' })
        }
        return null
      }
    },
    [chatApi],
  )

  const refreshSettings = useCallback(async () => {
    const data = await fetchJson<ChatSettingsDto>('/api/chat/settings')
    if (data?.success && data.settings) setSettings(data as ChatSettingsDto)
    return data
  }, [fetchJson])

  const refreshConversations = useCallback(async (): Promise<ChatConversationDto[]> => {
    const data = await fetchJson<{ conversations: ChatConversationDto[]; onlineUserIds?: string[] }>('/api/chat/conversations')
    if (data?.success && Array.isArray(data.conversations)) {
      setConversations(data.conversations)
      setOnlineUserIds(data.onlineUserIds ?? [])
      return data.conversations
    }
    return []
  }, [fetchJson])

  // Initial load
  useEffect(() => {
    if (!agencyId) return
    let alive = true
    setLoadingList(true)
    void (async () => {
      const s = await refreshSettings()
      if (!alive) return
      // Feature gated at the plan level → no further chatter (no E2EE key POST or conversations fetch).
      if (!s?.success) {
        setLoadingList(false)
        return
      }
      // E2EE bootstrap: publish my device key ONLY after plan/settings gate passes.
      void publishDeviceKey(async (path, init) => {
        const res = await chatApi(path, {
          method: init?.method,
          headers: init?.headers as Record<string, string> | undefined,
          body: init?.body as BodyInit | null | undefined,
        })
        return { ok: res.ok, status: res.status } as { ok: boolean; status: number }
      }).catch(() => null)
      await refreshConversations()
      if (alive) setLoadingList(false)
    })()
    return () => { alive = false }
  }, [agencyId, refreshSettings, refreshConversations, chatApi])

  // ── E2EE key material for a conversation ──
  const ensureConversationKey = useCallback(
    async (conversation: ChatConversationDto): Promise<boolean> => {
      if (!conversation.e2eeEnabled) return true
      if (hasLocalConversationKey(conversation.id)) return true
      // I am the creator → generate + publish wrapped keys for everyone.
      if (conversation.createdById === userId) {
        const bytes = await getOrCreateConversationKeyBytes(conversation.id)
        await importConversationKeyBytesLocal(conversation.id, bytes)
        return await publishWrappedKeys(conversation.id)
      }
      // Member → fetch my wrapped keys and unwrap.
      const data = await fetchJson<{ keys: Array<{ forDeviceId: string; wrappedKey: string }> }>(`/api/chat/conversations/${conversation.id}/keys`)
      if (!data?.success || !data.keys?.length) return false
      for (const row of data.keys) {
        try {
          const bytes = await unwrapConversationKey(conversation.id, row.wrappedKey)
          await importConversationKeyBytesLocal(conversation.id, bytes)
          return true
        } catch { /* try next blob (different wrapping device) */ }
      }
      return false
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [userId, fetchJson],
  )

  const publishWrappedKeys = useCallback(
    async (conversationId: string): Promise<boolean> => {
      // Collect every member device public key + the conversation members.
      const conv = conversations.find((c) => c.id === conversationId)
      if (!conv) return false
      const memberIds = conv.members.map((m) => m.id)
      const data = await fetchJson<{ keys: Array<{ userId: string; deviceId: string; publicKey: string }> }>(
        `/api/chat/keys/public?userIds=${memberIds.join(',')}`,
      )
      if (!data?.success) return false
      const wrapped: Array<{ forUserId: string; forDeviceId: string; wrappedKey: string }> = []
      for (const key of data.keys) {
        if (key.deviceId === (await getDeviceIdentity()).deviceId && key.userId === userId) continue // my own device keeps the raw key locally
        try {
          const blob = await wrapConversationKeyFor(conversationId, key.publicKey)
          wrapped.push({ forUserId: key.userId, forDeviceId: key.deviceId, wrappedKey: blob })
        } catch { /* skip unusable key */ }
      }
      if (wrapped.length === 0) return true
      const res = await fetchJson<{ stored: number }>(`/api/chat/conversations/${conversationId}/keys`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keys: wrapped }),
      })
      return !!res?.success
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversations, userId, fetchJson],
  )

  // Lazy decrypt of encrypted bodies in the active thread.
  useEffect(() => {
    if (!activeId) return
    const conv = conversations.find((c) => c.id === activeId)
    const pending = messages.filter((m) => m.bodyEncrypted && !m.deleted && decrypted[m.id] === undefined)
    if (pending.length === 0) return
    let alive = true
    void (async () => {
      for (const m of pending) {
        try {
          const text = await decryptChatText(activeId, m.body)
          if (!alive) return
          setDecrypted((prev) => ({ ...prev, [m.id]: text }))
        } catch {
          if (!alive) return
          setDecrypted((prev) => ({ ...prev, [m.id]: '' }))
        }
      }
      void conv
    })()
    return () => { alive = false }
  }, [messages, activeId, conversations, decrypted])

  // Resolve attachment object URLs for the active thread (images inline).
  useEffect(() => {
    const pending = messages
      .flatMap((m) => m.attachments)
      .filter((a) => !attachmentUrls[a.id])
    if (pending.length === 0) return
    let alive = true
    void (async () => {
      for (const a of pending) {
        try {
          const url = await loadAttachmentObjectUrl(a, activeIdRef.current ?? '')
          if (!alive) return
          setAttachmentUrls((prev) => ({ ...prev, [a.id]: url }))
        } catch {
          if (!alive) return
          setAttachmentUrls((prev) => ({ ...prev, [a.id]: 'failed' }))
        }
      }
    })()
    return () => { alive = false }
  }, [messages, attachmentUrls])

  // ── Thread loading ──
  const openConversation = useCallback(
    async (conversationId: string) => {
      setActiveId(conversationId)
      setLoadingThread(true)
      setMessages([])
      setDecrypted({})
      setTypingUsers({})
      const conv = conversations.find((c) => c.id === conversationId)
      if (conv) {
        const ok = await ensureConversationKey(conv)
        if (!ok && conv.e2eeEnabled) {
          toast.error(t('chatKeyMissing'))
        }
      }
      const data = await fetchJson<{ messages: ChatMessageDto[]; hasMore: boolean }>(`/api/chat/conversations/${conversationId}/messages?limit=50`)
      if (data?.success) {
        setMessages(data.messages)
        setHasMore(!!data.hasMore)
      }
      setLoadingThread(false)
      // Join the conversation room + mark read.
      realtime.emit('join:conversation', conversationId, (r: { ok?: boolean }) => {
        void r
      })
      void markRead(conversationId)
      void refreshConversations()
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversations, ensureConversationKey, fetchJson, refreshConversations],
  )

  const loadOlder = useCallback(async () => {
    if (!activeId || messages.length === 0 || !hasMore) return
    const oldest = messages[0]
    const data = await fetchJson<{ messages: ChatMessageDto[]; hasMore: boolean }>(
      `/api/chat/conversations/${activeId}/messages?limit=50&before=${oldest.id}`,
    )
    if (data?.success && data.messages.length > 0) {
      setMessages((prev) => [...data.messages, ...prev])
      setHasMore(!!data.hasMore)
    } else {
      setHasMore(false)
    }
  }, [activeId, messages, hasMore, fetchJson])

  const markRead = useCallback(
    async (conversationId: string) => {
      if (!conversationId) return
      await fetchJson(`/api/chat/conversations/${conversationId}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
    },
    [fetchJson],
  )

  // ── Send ──
  const sendMessage = useCallback(
    async (text: string, attachmentIds: string[] = [], replyToId?: string | null) => {
      const conversationId = activeIdRef.current
      if (!conversationId || !userId) return false
      const conv = conversations.find((c) => c.id === conversationId)
      const encrypted = !!conv?.e2eeEnabled
      const body = encrypted ? await encryptChatText(conversationId, text) : text
      const kind = attachmentIds.length > 0 ? 'file' : 'text'
      setSending(true)
      try {
        const data = await fetchJson<{ message: ChatMessageDto }>(`/api/chat/conversations/${conversationId}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            kind,
            body,
            bodyEncrypted: encrypted,
            replyToId: replyToId ?? null,
            attachmentIds,
          }),
        })
        if (data?.success && data.message) {
          setMessages((prev) => (prev.some((m) => m.id === data.message!.id) ? prev : [...prev, data.message!]))
          void refreshConversations()
          return true
        }
        toast.error(lock?.message || t('chatSendFailed'))
        return false
      } finally {
        setSending(false)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversations, userId, fetchJson, refreshConversations, lock, t],
  )

  const uploadAttachment = useCallback(
    async (file: File, kind: string, width?: number, height?: number, durationMs?: number): Promise<{ id: string } | null> => {
      const conversationId = activeIdRef.current
      if (!conversationId) return null
      setAttachmentUploading(true)
      try {
        const conv = conversations.find((c) => c.id === conversationId)
        const encrypted = !!conv?.e2eeEnabled
        let payload: Blob = file
        if (encrypted) {
          const buf = await file.arrayBuffer()
          const enc = await encryptChatFile(conversationId, buf)
          payload = new Blob([enc], { type: 'application/octet-stream' })
        }
        const form = new FormData()
        form.append('file', payload, file.name)
        form.append('conversationId', conversationId)
        form.append('kind', kind)
        form.append('encrypted', encrypted ? '1' : '0')
        if (width) form.append('width', String(width))
        if (height) form.append('height', String(height))
        if (durationMs) form.append('durationMs', String(durationMs))
        const res = await chatApi('/api/chat/uploads', { method: 'POST', body: form })
        const data = (await res.json()) as { success: boolean; attachment?: ChatAttachmentDto; error?: string; code?: string }
        if (!res.ok || !data.success || !data.attachment) {
          toast.error(data.error || t('chatUploadFailed'))
          return null
        }
        return { id: data.attachment.id }
      } catch {
        toast.error(t('chatUploadFailed'))
        return null
      } finally {
        setAttachmentUploading(false)
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversations, chatApi, t],
  )

  const deleteMessage = useCallback(
    async (messageId: string) => {
      const res = await fetchJson(`/api/chat/messages/${messageId}`, { method: 'DELETE' })
      if (res?.success) {
        setMessages((prev) => prev.map((m) => (m.id === messageId ? { ...m, deleted: true, body: '', attachments: [] } : m)))
      }
    },
    [fetchJson],
  )

  const editMessage = useCallback(
    async (messageId: string, newText: string) => {
      const conversationId = activeIdRef.current
      if (!conversationId) return
      const conv = conversations.find((c) => c.id === conversationId)
      const encrypted = !!conv?.e2eeEnabled
      const body = encrypted ? await encryptChatText(conversationId, newText) : newText
      const res = await fetchJson(`/api/chat/messages/${messageId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body, bodyEncrypted: encrypted }),
      })
      if (res?.success) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === messageId
              ? { ...m, body, bodyEncrypted: encrypted, editedAt: new Date().toISOString(), ...(encrypted ? {} : {}) }
              : m,
          ),
        )
        if (!encrypted) setDecrypted((prev) => ({ ...prev, [messageId]: newText }))
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [conversations, fetchJson],
  )

  const createConversation = useCallback(
    async (type: 'direct' | 'group', memberIds: string[], title?: string, e2ee?: boolean): Promise<string | null> => {
      const data = await fetchJson<{ conversationId: string; existing: boolean }>('/api/chat/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, memberIds, title, e2ee }),
      })
      if (data?.success) {
        await refreshConversations()
        return data.conversationId
      }
      if (lock?.message) toast.error(lock.message)
      return null
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetchJson, refreshConversations, lock],
  )

  const deleteConversation = useCallback(
    async (conversationId: string) => {
      const res = await fetchJson(`/api/chat/conversations/${conversationId}`, { method: 'DELETE' })
      if (res?.success) {
        forgetConversationKey(conversationId)
        if (activeIdRef.current === conversationId) setActiveId(null)
        await refreshConversations()
      }
    },
    [fetchJson, refreshConversations],
  )

  const saveSettings = useCallback(
    async (patch: { cloudCopyEnabled?: boolean; e2eeByDefault?: boolean }) => {
      const res = await fetchJson('/api/chat/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      })
      if (res?.success) await refreshSettings()
      return !!res?.success
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fetchJson, refreshSettings],
  )

  const sendTyping = useCallback(() => {
    const conversationId = activeIdRef.current
    if (!conversationId) return
    realtime.emit('chat:typing', { conversationId, name: user?.fullName || '' })
  }, [realtime, user?.fullName])

  // ── Realtime wiring ──
  const refreshConversationsRef = useRef(refreshConversations)
  useEffect(() => { refreshConversationsRef.current = refreshConversations }, [refreshConversations])
  const activeIdRealtimeRef = useRef<string | null>(null)
  useEffect(() => { activeIdRealtimeRef.current = activeId }, [activeId])

  // 0.7.19 — coalesce realtime bursts. A burst of N incoming messages used to
  // fire N list GETs (refreshConversations) + N read POSTs (markRead) — now a
  // trailing debounce turns each burst into ONE call.
  const convRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scheduleConversationRefresh = useCallback(() => {
    if (convRefreshTimerRef.current) return
    convRefreshTimerRef.current = setTimeout(() => {
      convRefreshTimerRef.current = null
      void refreshConversationsRef.current()
    }, 250)
  }, [])
  const markReadRef = useRef(markRead)
  useEffect(() => { markReadRef.current = markRead }, [markRead])
  const markReadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scheduleMarkRead = useCallback((conversationId: string) => {
    if (markReadTimerRef.current) return
    markReadTimerRef.current = setTimeout(() => {
      markReadTimerRef.current = null
      void markReadRef.current(conversationId)
    }, 400)
  }, [])
  useEffect(() => () => {
    if (convRefreshTimerRef.current) clearTimeout(convRefreshTimerRef.current)
    if (markReadTimerRef.current) clearTimeout(markReadTimerRef.current)
  }, [])

  useEffect(() => {
    if (!agencyId) return
    const offMessage = realtime.on('chat:message', (payload: unknown) => {
      const evt = payload as { conversationId?: string; data?: ChatMessageDto }
      const message = evt?.data
      if (!message?.id) return
      // Thread of an open conversation → append.
      if (message.conversationId === activeIdRealtimeRef.current) {
        setMessages((prev) => (prev.some((m) => m.id === message.id) ? prev : [...prev, message]))
        scheduleMarkRead(message.conversationId)
      }
      scheduleConversationRefresh()
    })
    const offMessageUpdated = realtime.on('chat:message:updated', (payload: unknown) => {
      const evt = payload as { conversationId?: string; data?: Partial<ChatMessageDto> & { id?: string; deletedAt?: string | null } }
      const upd = evt?.data
      if (!upd?.id || evt.conversationId !== activeIdRealtimeRef.current) return
      setMessages((prev) => prev.map((m) => (m.id === upd.id ? { ...m, ...upd } : m)))
    })
    const offReceipt = realtime.on('chat:receipt', (payload: unknown) => {
      const evt = payload as { conversationId?: string; data?: { userId: string; messageIds: string[]; readAt: string | null; deliveredAt: string | null; lastReadAt: string | null } }
      if (!evt?.data || evt.conversationId !== activeIdRealtimeRef.current) return
      const idSet = new Set(evt.data.messageIds)
      setMessages((prev) =>
        prev.map((m) => {
          if (!idSet.has(m.id)) return m
          const existing = m.receipts.find((r) => r.userId === evt.data!.userId)
          const receipt = existing
            ? {
                ...existing,
                deliveredAt: evt.data!.deliveredAt ?? existing.deliveredAt,
                readAt: evt.data!.readAt ?? existing.readAt,
              }
            : { userId: evt.data!.userId, deliveredAt: evt.data!.deliveredAt, readAt: evt.data!.readAt }
          return { ...m, receipts: [...m.receipts.filter((r) => r.userId !== evt.data!.userId), receipt] }
        }),
      )
    })
    const offTyping = realtime.on('chat:typing', (payload: unknown) => {
      const evt = payload as { conversationId?: string; data?: { userId: string; name?: string } }
      if (evt?.conversationId !== activeIdRealtimeRef.current || !evt.data) return
      if (evt.data.userId === userId) return
      setTypingUsers((prev) => ({ ...prev, [evt.data!.userId]: { name: evt.data!.name || '', at: Date.now() } }))
    })
    const offPresence = realtime.on('chat:presence', (payload: unknown) => {
      const evt = payload as { data?: { userId?: string; online?: boolean; onlineUserIds?: string[] } }
      if (evt?.data?.onlineUserIds) setOnlineUserIds(evt.data.onlineUserIds)
    })
    const offActivity = realtime.on('chat:activity', () => {
      // Badge-level signal (no body) — refresh the list counters.
      scheduleConversationRefresh()
    })
    const offConvUpdated = realtime.on('chat:conversation-updated', () => {
      scheduleConversationRefresh()
    })
    return () => {
      offMessage()
      offMessageUpdated()
      offReceipt()
      offTyping()
      offPresence()
      offActivity()
      offConvUpdated()
    }
  }, [agencyId, realtime, userId, scheduleConversationRefresh, scheduleMarkRead])

  // Re-join the active conversation room on reconnect.
  useEffect(() => {
    if (!realtime.isConnected || !activeIdRealtimeRef.current) return
    realtime.emit('join:conversation', activeIdRealtimeRef.current)
  }, [realtime.isConnected, activeId, realtime])

  // Typing expiry sweep.
  useEffect(() => {
    const timer = setInterval(() => {
      setTypingUsers((prev) => {
        const now = Date.now()
        const next: Record<string, { name: string; at: number }> = {}
        for (const [id, v] of Object.entries(prev)) if (now - v.at < 3500) next[id] = v
        return Object.keys(next).length === Object.keys(prev).length ? prev : next
      })
    }, 1500)
    return () => clearInterval(timer)
  }, [])

  // Leave the previous conversation room when switching.
  const prevActiveRef = useRef<string | null>(null)
  useEffect(() => {
    if (prevActiveRef.current && prevActiveRef.current !== activeId) {
      realtime.emit('leave:conversation', prevActiveRef.current)
    }
    prevActiveRef.current = activeId
  }, [activeId, realtime])

  const unreadCount = useMemo(() => {
    const now = Date.now()
    void now
    return conversations.reduce((sum, c) => {
      if (!c.lastMessageAt) return sum
      if (c.myLastReadAt && new Date(c.myLastReadAt).getTime() >= new Date(c.lastMessageAt).getTime()) return sum
      return sum + 1
    }, 0)
  }, [conversations])

  const activeConversation = useMemo(
    () => conversations.find((c) => c.id === activeId) ?? null,
    [conversations, activeId],
  )

  return {
    // state
    settings,
    lock,
    conversations,
    conversationTitleFor: (conv: ChatConversationDto) => conversationTitle(conv, language),
    partnerNameFor: (conv: ChatConversationDto) => conversationPartnerName(conv, language),
    onlineUserIds,
    loadingList,
    activeId,
    activeConversation,
    messages,
    loadingThread,
    hasMore,
    sending,
    attachmentUploading,
    typingUsers,
    decrypted,
    attachmentUrls,
    unreadCount,
    language,
    t,
    // actions
    setActiveId,
    openConversation,
    loadOlder,
    sendMessage,
    uploadAttachment,
    deleteMessage,
    editMessage,
    createConversation,
    deleteConversation,
    saveSettings,
    sendTyping,
    refreshConversations,
    refreshSettings,
    markRead,
  }
}

async function importConversationKeyBytesLocal(conversationId: string, bytes: Uint8Array): Promise<void> {
  const mod = await import('@/lib/chat-e2ee')
  await mod.importConversationKeyBytes(conversationId, bytes)
}

/** Staff directory for the "new conversation" picker. */
export async function fetchChatRoster(): Promise<{ staff: ChatRosterUser[]; onlineUserIds: string[] } | null> {
  try {
    const res = await apiFetch('/api/chat/presence', { cacheTtl: 0 })
    if (!res.ok) return null
    const data = (await res.json()) as { success: boolean; staff: ChatRosterUser[]; onlineUserIds: string[] }
    if (!data.success) return null
    return { staff: data.staff, onlineUserIds: data.onlineUserIds }
  } catch {
    return null
  }
}
