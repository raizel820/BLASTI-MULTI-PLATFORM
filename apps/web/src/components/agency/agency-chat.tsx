'use client'

/**
 * AgencyChat — 0.7.17 internal agency chat (staff ↔ staff messaging).
 *
 * Two-pane messenger consistent with the agency console style (emerald/teal
 * accents, shadcn/ui, RTL-safe logical spacing). Works in the browser,
 * Android WebView (Capacitor) and the Electron desktop shell unchanged —
 * REST + realtime route through the platform apiClient / socket singleton.
 * Subscription-gated: when the plan does not include agencyChat, a locked
 * state with an upgrade CTA renders instead.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLanguage } from '@/hooks/use-language'
import { motion, AnimatePresence } from 'framer-motion'
// 0.7.18 — play edition gate: the locked state must NOT steer to paid plans
// (no upgrade CTA — the Play AAB carries no payment wording at all).
import { IN_APP_PAYMENTS_ENABLED } from '@/lib/app-edition'
import {
  MessagesSquare,
  Send,
  Paperclip,
  Image as ImageIcon,
  Video as VideoIcon,
  Music as MusicIcon,
  File as FileIcon,
  Download,
  Lock,
  LockOpen,
  Users,
  Settings2,
  Trash2,
  Search,
  Plus,
  Check,
  CheckCheck,
  X,
  ArrowLeft,
  ArrowRight,
  Loader2,
  CloudUpload,
  ShieldCheck,
  Info,
} from 'lucide-react'
import { toast } from 'sonner'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Switch } from '@/components/ui/switch'
import { Textarea } from '@/components/ui/textarea'
import { UserAvatar } from '@/components/shared/user-avatar'
import { EmptyState } from '@/components/shared/empty-state'
import { useAgencyChat, fetchChatRoster, loadAttachmentObjectUrl, type ChatConversationDto, type ChatMessageDto, type ChatRosterUser } from '@/hooks/use-chat'
import { useAppStore } from '@/store/use-app-store'
import { cn } from '@/lib/utils'

// ─── Small helpers ──────────────────────────────────────────────────────────

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`
}

function formatTime(iso: string, lang: string): string {
  const d = new Date(iso)
  return d.toLocaleTimeString(lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-FR' : 'en-GB', { hour: '2-digit', minute: '2-digit' })
}

function formatDayLabel(iso: string, lang: string, t: (k: string, params?: Record<string, string>) => string): string {
  const d = new Date(iso)
  const today = new Date()
  const yesterday = new Date()
  yesterday.setDate(today.getDate() - 1)
  const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString()
  if (sameDay(d, today)) return t('chatToday')
  if (sameDay(d, yesterday)) return t('chatYesterday')
  return d.toLocaleDateString(lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-FR' : 'en-GB', { day: 'numeric', month: 'long' })
}

function kindIcon(kind: string) {
  if (kind === 'image') return ImageIcon
  if (kind === 'video') return VideoIcon
  if (kind === 'audio') return MusicIcon
  return FileIcon
}

// ─── Attachment renderer ─────────────────────────────────────────────────────

function AttachmentView({
  attachment,
  objectUrl,
  conversationId,
}: {
  attachment: { id: string; kind: string; fileName: string; mimeType: string; sizeBytes: number; encrypted: boolean }
  objectUrl?: string
  conversationId: string
}) {
  const { t } = useLanguage()
  const [failed, setFailed] = useState(false)

  const download = useCallback(async () => {
    try {
      const url = objectUrl ?? (await loadAttachmentObjectUrl({ ...attachment, encrypted: attachment.encrypted, width: null, height: null, durationMs: null, url: `/api/chat/attachments/${attachment.id}` }, conversationId))
      const a = document.createElement('a')
      a.href = url
      a.download = attachment.fileName
      document.body.appendChild(a)
      a.click()
      a.remove()
    } catch {
      toast.error(t('error'))
    }
  }, [attachment, conversationId, objectUrl])

  if (failed || objectUrl === 'failed') {
    return (
      <button onClick={download} className="flex items-center gap-2 rounded-xl border border-border/60 bg-muted/40 px-3 py-2 text-sm hover:bg-muted/60 transition-colors" type="button">
        {(() => { const Icon = kindIcon(attachment.kind); return <Icon className="h-4 w-4 text-emerald-600" /> })()}
        <span className="max-w-40 truncate font-medium">{attachment.fileName}</span>
        <Download className="h-3.5 w-3.5 opacity-60" />
      </button>
    )
  }

  if (attachment.kind === 'image' && objectUrl && !attachment.encrypted) {
    return (
      <button onClick={download} className="max-w-64 overflow-hidden rounded-xl border border-border/60" type="button">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={objectUrl} alt={attachment.fileName} className="max-h-64 w-auto object-cover" loading="lazy" />
      </button>
    )
  }

  if (attachment.kind === 'audio' && objectUrl) {
    return (
      <div className="w-56">
        <audio controls src={objectUrl} className="w-full" preload="metadata" />
      </div>
    )
  }

  if (attachment.kind === 'video' && objectUrl && !attachment.encrypted) {
    return (
      <div className="max-w-72 overflow-hidden rounded-xl border border-border/60">
        <video controls src={objectUrl} className="max-h-64 w-full" preload="metadata" />
      </div>
    )
  }

  return (
    <button onClick={download} className="flex items-center gap-2 rounded-xl border border-border/60 bg-muted/40 px-3 py-2 text-sm hover:bg-muted/60 transition-colors" type="button">
      {(() => { const Icon = kindIcon(attachment.kind); return <Icon className="h-4 w-4 text-emerald-600" /> })()}
      <span className="flex flex-col items-start">
        <span className="max-w-40 truncate font-medium">{attachment.fileName}</span>
        <span className="text-xs text-muted-foreground">{formatBytes(attachment.sizeBytes)}{attachment.encrypted ? ' · E2EE' : ''}</span>
      </span>
      <Download className="h-3.5 w-3.5 opacity-60" />
    </button>
  )
}

// ─── Message bubble ─────────────────────────────────────────────────────────

function MessageBubble({
  message,
  isMine,
  decryptedBody,
  attachmentUrls,
  conversationId,
  showSender,
  onDelete,
  lang,
  t,
}: {
  message: ChatMessageDto
  isMine: boolean
  decryptedBody?: string
  attachmentUrls: Record<string, string>
  conversationId: string
  showSender: boolean
  onDelete?: () => void
  lang: string
  t: (k: string, params?: Record<string, string>) => string
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  if (message.deleted) {
    return (
      <div className={cn('flex', isMine ? 'justify-end' : 'justify-start')}>
        <div className="rounded-2xl border border-dashed border-border/70 bg-muted/30 px-3 py-1.5 text-xs italic text-muted-foreground">
          {t('chatMessageDeleted')}
        </div>
      </div>
    )
  }

  const otherRead = message.receipts.some((r) => r.userId !== message.sender.id && r.readAt)
  const otherDelivered = message.receipts.some((r) => r.userId !== message.sender.id && r.deliveredAt)
  const bodyText = message.bodyEncrypted ? (decryptedBody ?? '') : message.body

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.15 }}
      className={cn('group flex flex-col', isMine ? 'items-end' : 'items-start')}
    >
      {showSender && !isMine && (
        <span className="mb-0.5 ms-1 text-xs font-medium text-emerald-700 dark:text-emerald-400">{message.sender.fullName}</span>
      )}
      <div className={cn(
        'relative max-w-[85%] rounded-2xl px-3 py-2 shadow-sm',
        isMine
          ? 'bg-gradient-to-br from-emerald-500 to-teal-500 text-white'
          : 'border border-border/60 bg-white text-foreground dark:bg-gray-900',
      )}>
        <div className="flex flex-col gap-1.5">
          {message.attachments.map((a) => (
            <AttachmentView key={a.id} attachment={a} objectUrl={attachmentUrls[a.id]} conversationId={conversationId} />
          ))}
          {bodyText && bodyText.length > 0 && (
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{bodyText}</p>
          )}
        </div>
        <div className={cn('mt-1 flex items-center gap-1', isMine ? 'justify-end' : 'justify-start')}>
          {message.bodyEncrypted && <Lock className="h-3 w-3 opacity-60" />}
          <span className={cn('text-[10px]', isMine ? 'text-white/80' : 'text-muted-foreground')}>
            {formatTime(message.createdAt, lang)}
            {message.editedAt ? ` · ${t('chatEdited')}` : ''}
          </span>
          {isMine && (
            otherRead
              ? <CheckCheck className="h-3.5 w-3.5 text-white" />
              : otherDelivered
                ? <CheckCheck className="h-3.5 w-3.5 text-white/50" />
                : <Check className="h-3.5 w-3.5 text-white/50" />
          )}
        </div>
        {isMine && onDelete && (
          <button
            type="button"
            onClick={() => setMenuOpen((v) => !v)}
            className="absolute -top-2 -start-2 hidden h-6 w-6 items-center justify-center rounded-full border border-border bg-background text-muted-foreground shadow-sm group-hover:flex hover:text-rose-600"
            aria-label={t('chatDeleteMessage')}
          >
            <Trash2 className="h-3 w-3" />
          </button>
        )}
        {isMine && onDelete && menuOpen && (
          <div className={cn('absolute top-4 z-10 flex gap-1 rounded-lg border border-border bg-background p-1 shadow-lg', isMine ? 'start-0' : 'end-0')}>
            <Button variant="ghost" size="sm" className="h-7 text-xs text-rose-600 hover:text-rose-700" onClick={() => { setMenuOpen(false); onDelete() }}>
              {t('chatDeleteMessage')}
            </Button>
          </div>
        )}
      </div>
    </motion.div>
  )
}

// ─── Main component ─────────────────────────────────────────────────────────

export function AgencyChat() {
  const {
    settings, lock, conversations, conversationTitleFor, partnerNameFor, onlineUserIds, loadingList,
    activeId, activeConversation, messages, loadingThread, hasMore, sending, attachmentUploading,
    typingUsers, decrypted, attachmentUrls, unreadCount, language, t,
    setActiveId, openConversation, loadOlder, sendMessage, uploadAttachment, deleteMessage,
    createConversation, deleteConversation, saveSettings, sendTyping,
  } = useAgencyChat()
  const user = useAppStore((s) => s.user)
  const setView = useAppStore((s) => s.setView)

  const [search, setSearch] = useState('')
  const [draft, setDraft] = useState('')
  const [pendingAttachments, setPendingAttachments] = useState<Array<{ id: string; file: File }>>([])
  const [newChatOpen, setNewChatOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [roster, setRoster] = useState<ChatRosterUser[]>([])
  const [rosterOnline, setRosterOnline] = useState<string[]>([])
  const [pickedMembers, setPickedMembers] = useState<string[]>([])
  const [groupTitle, setGroupTitle] = useState('')
  const [groupMode, setGroupMode] = useState(false)
  const [e2eeNew, setE2eeNew] = useState(false)
  const [creating, setCreating] = useState(false)
  const [cloudCopyOn, setCloudCopyOn] = useState(false)
  const [e2eeDefaultOn, setE2eeDefaultOn] = useState(false)
  const [threadMobileVisible, setThreadMobileVisible] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const typingLastRef = useRef(0)
  const fileImageRef = useRef<HTMLInputElement>(null)
  const fileVideoRef = useRef<HTMLInputElement>(null)
  const fileAudioRef = useRef<HTMLInputElement>(null)
  const fileAnyRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (settings) {
      setCloudCopyOn(settings.settings.cloudCopyEnabled)
      setE2eeDefaultOn(settings.settings.e2eeByDefault)
    }
  }, [settings])

  // Scroll to bottom on new messages.
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }, [messages.length, activeId])

  const openRoster = useCallback(async () => {
    setNewChatOpen(true)
    const data = await fetchChatRoster()
    if (data) {
      setRoster(data.staff)
      setRosterOnline(data.onlineUserIds)
    }
  }, [])

  const startE2eeNew = useCallback(() => {
    setE2eeNew(!!settings?.settings.e2eeByDefault)
  }, [settings])

  const createNew = useCallback(async () => {
    if (pickedMembers.length === 0) return
    setCreating(true)
    const id = await createConversation(groupMode ? 'group' : 'direct', pickedMembers, groupMode ? groupTitle : undefined, e2eeNew)
    setCreating(false)
    if (id) {
      setNewChatOpen(false)
      setPickedMembers([])
      setGroupTitle('')
      setGroupMode(false)
      setTimeout(() => void openConversation(id), 150)
    }
  }, [pickedMembers, groupMode, groupTitle, e2eeNew, createConversation, openConversation])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return conversations
    return conversations.filter((c) => conversationTitleFor(c).toLowerCase().includes(q) || c.members.some((m) => m.fullName.toLowerCase().includes(q)))
  }, [conversations, search, conversationTitleFor])

  // Group messages by day.
  const grouped = useMemo(() => {
    const groups: Array<{ day: string; items: ChatMessageDto[] }> = []
    for (const m of messages) {
      const day = new Date(m.createdAt).toDateString()
      const last = groups[groups.length - 1]
      if (last && last.day === day) last.items.push(m)
      else groups.push({ day, items: [m] })
    }
    return groups
  }, [messages])

  const handleDraftChange = useCallback((v: string) => {
    setDraft(v)
    const now = Date.now()
    if (now - typingLastRef.current > 2000) {
      typingLastRef.current = now
      sendTyping()
    }
  }, [sendTyping])

  const submitDraft = useCallback(async () => {
    const text = draft.trim()
    if (!text && pendingAttachments.length === 0) return
    const ids = pendingAttachments.map((p) => p.id)
    const ok = await sendMessage(text, ids)
    if (ok) {
      setDraft('')
      setPendingAttachments([])
    }
  }, [draft, pendingAttachments, sendMessage])

  const pickFile = useCallback(async (file: File | undefined, kind: 'image' | 'video' | 'audio' | 'file') => {
    if (!file) return
    const caps = settings?.limits
    const maxBytes = caps ? caps[kind === 'file' ? 'file' : kind] : 15 * 1024 * 1024
    if (file.size > maxBytes) {
      toast.error(`${t('chatFileTooLarge')}: ${formatBytes(maxBytes)}`)
      return
    }
    const up = await uploadAttachment(file, kind)
    if (up) {
      setPendingAttachments((prev) => [...prev.slice(0, (caps?.maxAttachmentsPerMessage ?? 6) - 1), { id: up.id, file }])
    }
  }, [settings, uploadAttachment, t])

  // ─── Locked (subscription gate) ───
  if (lock?.locked) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <div className="max-w-md rounded-2xl border border-border/60 bg-white p-8 text-center shadow-sm dark:bg-gray-900">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-500 text-white">
            <Lock className="h-6 w-6" />
          </div>
          <h2 className="mb-2 text-lg font-bold">{t('chatLockedTitle')}</h2>
          {/* 0.7.18 — the direct-edition default text instructs "upgrade your
              agency subscription" (steering); the Play AAB shows the neutral
              feature-availability copy and no upgrade CTA at all. Always prefer
              localized copy over raw English server 402 strings. */}
          <p className="mb-5 text-sm text-muted-foreground">
            {IN_APP_PAYMENTS_ENABLED ? t('chatLockedDesc') : t('chatLockedNeutral')}
          </p>
          {/* 0.7.18 — direct editions only: the upgrade CTA is a payment-flow
              entry point, so it never renders in the Google Play AAB. */}
          {IN_APP_PAYMENTS_ENABLED && (
            <Button onClick={() => setView('agency-subscription')} className="bg-gradient-to-r from-emerald-500 to-teal-500 text-white hover:from-emerald-600 hover:to-teal-600">
              {t('chatUpgradeCta')}
            </Button>
          )}
        </div>
      </div>
    )
  }

  // ─── Offline / not-available soft state ───
  if (lock && !lock.locked && lock.message === 'offline' && conversations.length === 0) {
    return (
      <div className="flex h-full items-center justify-center p-6">
        <EmptyState iconComponent={MessagesSquare} title={t('chatOfflineTitle')} description={t('chatOfflineDesc')} />
      </div>
    )
  }

  return (
    <div className="flex h-[calc(100dvh-8rem)] overflow-hidden rounded-2xl border border-border/60 bg-muted/20" dir={language === 'ar' ? 'rtl' : 'ltr'}>
      {/* ── Conversation list pane ── */}
      <div className={cn(
        'flex w-full flex-col border-e border-border/60 bg-white md:w-80 md:min-w-80 dark:bg-gray-950',
        threadMobileVisible && 'hidden md:flex',
      )}>
        <div className="flex items-center justify-between gap-2 border-b border-border/60 px-4 py-3">
          <div className="flex items-center gap-2">
            <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-teal-500 text-white">
              <MessagesSquare className="h-4.5 w-4.5" />
            </div>
            <div>
              <h2 className="text-sm font-bold leading-tight">{t('internalChat')}</h2>
              <p className="text-xs text-muted-foreground">
                {onlineUserIds.length > 0 ? t('chatOnlineCount').replace('{n}', String(onlineUserIds.length)) : t('chatSubtitle')}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-1">
            <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => setSettingsOpen(true)} aria-label={t('chatSettings')}>
              <Settings2 className="h-4 w-4" />
            </Button>
            <Button size="sm" className="h-8 gap-1 bg-gradient-to-r from-emerald-500 to-teal-500 px-2 text-white hover:from-emerald-600 hover:to-teal-600" onClick={() => { startE2eeNew(); void openRoster() }}>
              <Plus className="h-3.5 w-3.5" />
              {t('chatNewConversation')}
            </Button>
          </div>
        </div>

        <div className="border-b border-border/60 px-3 py-2">
          <div className="relative">
            <Search className="pointer-events-none absolute start-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('chatSearchPlaceholder')} className="h-9 ps-8 text-sm" />
          </div>
        </div>

        <ScrollArea className="flex-1">
          {loadingList ? (
            <div className="flex items-center justify-center py-10">
              <Loader2 className="h-5 w-5 animate-spin text-emerald-600" />
            </div>
          ) : filtered.length === 0 ? (
            <div className="p-4">
              <EmptyState iconComponent={MessagesSquare} title={t('chatEmptyTitle')} description={t('chatEmptyDesc')} />
            </div>
          ) : (
            filtered.map((conv) => {
              const unread = conv.lastMessageAt && (!conv.myLastReadAt || new Date(conv.myLastReadAt).getTime() < new Date(conv.lastMessageAt).getTime())
              const others = conv.members.filter((m) => m.id !== user?.id)
              const online = conv.type === 'direct'
                ? others.some((m) => onlineUserIds.includes(m.id) || m.online)
                : others.some((m) => onlineUserIds.includes(m.id) || m.online)
              return (
                <button
                  key={conv.id}
                  type="button"
                  onClick={() => { openConversation(conv.id); setThreadMobileVisible(true) }}
                  className={cn(
                    'flex w-full items-center gap-3 border-b border-border/40 px-4 py-3 text-start transition-colors hover:bg-muted/40',
                    activeId === conv.id && 'bg-emerald-50/70 dark:bg-emerald-950/30',
                  )}
                >
                  <div className="relative shrink-0">
                    {conv.type === 'group' ? (
                      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br from-emerald-500/80 to-teal-500/80 text-white">
                        <Users className="h-4.5 w-4.5" />
                      </div>
                    ) : (
                      <UserAvatar fullName={partnerNameFor(conv)} avatarUrl={conv.partner?.avatarUrl ?? null} className="h-10 w-10 rounded-full object-cover" size={40} />
                    )}
                    {online && <span className="absolute -bottom-0.5 -end-0.5 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-gray-950" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-sm font-semibold">{conversationTitleFor(conv)}</span>
                      {conv.e2eeEnabled && <Lock className="h-3 w-3 shrink-0 text-emerald-600" />}
                      {unread && <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-gradient-to-br from-emerald-500 to-teal-500 ring-2 ring-white dark:ring-gray-950" />}
                    </div>
                    <div className="flex items-center justify-between gap-1">
                      <span className="truncate text-xs text-muted-foreground">
                        {conv.type === 'group' ? t('chatGroupMembers').replace('{n}', String(conv.memberCount)) : (conv.partner?.role === 'AGENCY_OWNER' ? t('chatOwnerLabel') : t('chatStaffLabel'))}
                      </span>
                      {conv.lastMessageAt && (
                        <span className="shrink-0 text-[10px] text-muted-foreground">{formatTime(conv.lastMessageAt, language)}</span>
                      )}
                    </div>
                  </div>
                </button>
              )
            })
          )}
        </ScrollArea>
      </div>

      {/* ── Thread pane ── */}
      <div className={cn('flex min-w-0 flex-1 flex-col bg-muted/20', !threadMobileVisible && 'hidden md:flex')}>
        {!activeConversation ? (
          <div className="flex h-full items-center justify-center p-6">
            <div className="max-w-sm text-center">
              <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-3xl bg-gradient-to-br from-emerald-500 to-teal-500 text-white shadow-lg">
                <MessagesSquare className="h-7 w-7" />
              </div>
              <h3 className="mb-1 text-base font-bold">{t('chatWelcomeTitle')}</h3>
              <p className="text-sm text-muted-foreground">{t('chatWelcomeDesc')}</p>
            </div>
          </div>
        ) : (
          <>
            {/* header */}
            <div className="flex items-center gap-2 border-b border-border/60 bg-white px-3 py-2.5 dark:bg-gray-950">
              <Button variant="ghost" size="icon" className="h-8 w-8 md:hidden" onClick={() => setThreadMobileVisible(false)} aria-label={t('back')}>
                {language === 'ar' ? <ArrowRight className="h-4 w-4" /> : <ArrowLeft className="h-4 w-4" />}
              </Button>
              <div className="relative shrink-0">
                {activeConversation.type === 'group' ? (
                  <div className="flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-emerald-500/80 to-teal-500/80 text-white">
                    <Users className="h-4 w-4" />
                  </div>
                ) : (
                  <UserAvatar fullName={partnerNameFor(activeConversation)} avatarUrl={activeConversation.partner?.avatarUrl ?? null} className="h-9 w-9 rounded-full object-cover" size={36} />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-sm font-bold">{conversationTitleFor(activeConversation)}</span>
                  {activeConversation.e2eeEnabled ? (
                    <Badge className="gap-1 bg-emerald-100 px-1.5 py-0 text-[10px] text-emerald-800 hover:bg-emerald-100 dark:bg-emerald-950 dark:text-emerald-300">
                      <Lock className="h-2.5 w-2.5" /> E2EE
                    </Badge>
                  ) : null}
                </div>
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  {Object.keys(typingUsers).length > 0 ? (
                    <span className="animate-pulse text-emerald-600">{t('chatTyping').replace('{name}', Object.values(typingUsers)[0]?.name || '')}</span>
                  ) : activeConversation.type === 'group' ? (
                    <span>{t('chatGroupMembers').replace('{n}', String(activeConversation.memberCount))}</span>
                  ) : (
                    <span>{onlineUserIds.includes(activeConversation.partner?.id ?? '') ? t('chatOnlineNow') : t('chatOfflineNow')}</span>
                  )}
                </div>
              </div>
              {activeConversation.createdById === user?.id && (
                <Button
                  variant="ghost" size="icon" className="h-8 w-8 text-rose-500 hover:text-rose-600"
                  onClick={() => {
                    if (confirm(t('chatDeleteConfirm'))) void deleteConversation(activeConversation.id)
                  }}
                  aria-label={t('chatDeleteConversation')}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              )}
            </div>

            {/* E2EE notice */}
            {activeConversation.e2eeEnabled && (
              <div className="flex items-center gap-1.5 border-b border-border/60 bg-emerald-50/60 px-4 py-1.5 text-[11px] text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300">
                <ShieldCheck className="h-3 w-3" />
                {t('chatE2eeNotice')}
              </div>
            )}

            {/* messages */}
            <div ref={scrollRef} className="flex-1 overflow-y-auto px-3 py-3">
              {loadingThread ? (
                <div className="flex items-center justify-center py-10">
                  <Loader2 className="h-5 w-5 animate-spin text-emerald-600" />
                </div>
              ) : messages.length === 0 ? (
                <div className="flex h-full items-center justify-center">
                  <p className="text-sm text-muted-foreground">{t('chatNoMessages')}</p>
                </div>
              ) : (
                <>
                  {hasMore && (
                    <div className="mb-2 flex justify-center">
                      <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => void loadOlder()}>
                        {t('chatLoadOlder')}
                      </Button>
                    </div>
                  )}
                  {grouped.map((group) => (
                    <div key={group.day}>
                      <div className="my-2 flex items-center justify-center">
                        <span className="rounded-full bg-muted px-3 py-0.5 text-[10px] font-medium text-muted-foreground">
                          {formatDayLabel(group.items[0].createdAt, language, t as unknown as (k: string, params?: Record<string, string>) => string)}
                        </span>
                      </div>
                      <div className="flex flex-col gap-2">
                        {group.items.map((m, idx) => (
                          <MessageBubble
                            key={m.id}
                            message={m}
                            isMine={m.sender.id === user?.id}
                            decryptedBody={decrypted[m.id]}
                            attachmentUrls={attachmentUrls}
                            conversationId={activeConversation.id}
                            showSender={activeConversation.type === 'group' && (idx === 0 || group.items[idx - 1]?.sender.id !== m.sender.id)}
                            onDelete={m.sender.id === user?.id && !m.deleted ? () => void deleteMessage(m.id) : undefined}
                            lang={language}
                            t={t as unknown as (k: string, params?: Record<string, string>) => string}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>

            {/* pending attachments strip */}
            {pendingAttachments.length > 0 && (
              <div className="flex flex-wrap gap-2 border-t border-border/60 bg-white px-3 py-2 dark:bg-gray-950">
                {pendingAttachments.map((p) => (
                  <div key={p.id} className="flex items-center gap-1.5 rounded-lg border border-border/60 bg-muted/40 px-2 py-1 text-xs">
                    {(() => { const Icon = kindIcon(p.file.type.startsWith('image/') ? 'image' : p.file.type.startsWith('video/') ? 'video' : p.file.type.startsWith('audio/') ? 'audio' : 'file'); return <Icon className="h-3.5 w-3.5 text-emerald-600" /> })()}
                    <span className="max-w-32 truncate font-medium">{p.file.name}</span>
                    <span className="text-muted-foreground">{formatBytes(p.file.size)}</span>
                    <button type="button" onClick={() => setPendingAttachments((prev) => prev.filter((x) => x.id !== p.id))} className="text-muted-foreground hover:text-rose-600">
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* composer */}
            <div className="border-t border-border/60 bg-white px-3 py-2.5 dark:bg-gray-950">
              <div className="flex items-end gap-1.5">
                <div className="flex gap-0.5">
                  <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground" onClick={() => fileImageRef.current?.click()} aria-label={t('chatAttachImage')} disabled={attachmentUploading || pendingAttachments.length >= (settings?.limits.maxAttachmentsPerMessage ?? 6)}>
                    {attachmentUploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImageIcon className="h-4 w-4" />}
                  </Button>
                  <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground" onClick={() => fileVideoRef.current?.click()} aria-label={t('chatAttachVideo')} disabled={attachmentUploading || pendingAttachments.length >= (settings?.limits.maxAttachmentsPerMessage ?? 6)}>
                    <VideoIcon className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground" onClick={() => fileAudioRef.current?.click()} aria-label={t('chatAttachAudio')} disabled={attachmentUploading || pendingAttachments.length >= (settings?.limits.maxAttachmentsPerMessage ?? 6)}>
                    <MusicIcon className="h-4 w-4" />
                  </Button>
                  <Button variant="ghost" size="icon" className="h-9 w-9 text-muted-foreground" onClick={() => fileAnyRef.current?.click()} aria-label={t('chatAttachFile')} disabled={attachmentUploading || pendingAttachments.length >= (settings?.limits.maxAttachmentsPerMessage ?? 6)}>
                    <Paperclip className="h-4 w-4" />
                  </Button>
                </div>
                <Textarea
                  value={draft}
                  onChange={(e) => handleDraftChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault()
                      void submitDraft()
                    }
                  }}
                  placeholder={t('chatComposerPlaceholder')}
                  rows={1}
                  className="max-h-28 min-h-9 flex-1 resize-none py-2 text-sm"
                />
                <Button
                  size="icon"
                  className="h-9 w-9 shrink-0 bg-gradient-to-br from-emerald-500 to-teal-500 text-white hover:from-emerald-600 hover:to-teal-600"
                  onClick={() => void submitDraft()}
                  disabled={sending || (!draft.trim() && pendingAttachments.length === 0)}
                  aria-label={t('chatSend')}
                >
                  {sending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                </Button>
              </div>
              {activeConversation.e2eeEnabled && (
                <p className="mt-1 flex items-center gap-1 text-[10px] text-emerald-700 dark:text-emerald-400">
                  <LockOpen className="h-2.5 w-2.5" />
                  {t('chatE2eeComposerNote')}
                </p>
              )}
            </div>

            {/* hidden file inputs */}
            <input ref={fileImageRef} type="file" accept="image/jpeg,image/png,image/gif,image/webp,image/bmp" className="hidden" onChange={(e) => { void pickFile(e.target.files?.[0], 'image'); e.target.value = '' }} />
            <input ref={fileVideoRef} type="file" accept="video/mp4,video/webm,video/3gpp,video/x-matroska" className="hidden" onChange={(e) => { void pickFile(e.target.files?.[0], 'video'); e.target.value = '' }} />
            <input ref={fileAudioRef} type="file" accept="audio/mpeg,audio/ogg,audio/wav,audio/mp4,audio/aac" className="hidden" onChange={(e) => { void pickFile(e.target.files?.[0], 'audio'); e.target.value = '' }} />
            <input ref={fileAnyRef} type="file" accept=".pdf,.txt,.csv,.json,.docx,.xlsx,.pptx,.doc,.xls,.zip" className="hidden" onChange={(e) => { void pickFile(e.target.files?.[0], 'file'); e.target.value = '' }} />
          </>
        )}
      </div>

      {/* ── New conversation dialog ── */}
      <Dialog open={newChatOpen} onOpenChange={(open) => { setNewChatOpen(open); if (!open) { setPickedMembers([]); setGroupMode(false); setGroupTitle('') } }}>
        <DialogContent className="max-w-md" dir={language === 'ar' ? 'rtl' : 'ltr'}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <MessagesSquare className="h-4.5 w-4.5 text-emerald-600" />
              {t('chatNewConversation')}
            </DialogTitle>
            <DialogDescription>{t('chatNewConversationDesc')}</DialogDescription>
          </DialogHeader>

          <div className="flex items-center gap-4 py-1">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input type="radio" checked={!groupMode} onChange={() => setGroupMode(false)} className="accent-emerald-600" />
              {t('chatDirectConversation')}
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input type="radio" checked={groupMode} onChange={() => setGroupMode(true)} className="accent-emerald-600" />
              {t('chatGroupConversation')}
            </label>
          </div>

          {groupMode && (
            <Input value={groupTitle} onChange={(e) => setGroupTitle(e.target.value)} placeholder={t('chatGroupNamePlaceholder')} className="text-sm" />
          )}

          <div className="rounded-xl border border-border/60">
            <div className="border-b border-border/40 px-3 py-2 text-xs font-semibold text-muted-foreground">{t('chatPickMembers')}</div>
            <ScrollArea className="max-h-56">
              {roster.length === 0 ? (
                <div className="flex items-center justify-center py-6">
                  <Loader2 className="h-4 w-4 animate-spin text-emerald-600" />
                </div>
              ) : roster.length === 0 && roster.length === 0 ? (
                <p className="px-3 py-4 text-center text-xs text-muted-foreground">{t('chatNoStaff')}</p>
              ) : (
                roster.map((member) => {
                  const picked = pickedMembers.includes(member.id)
                  const online = rosterOnline.includes(member.id)
                  const single = !groupMode && pickedMembers.length > 0 && !picked
                  return (
                    <button
                      key={member.id}
                      type="button"
                      disabled={single}
                      onClick={() => {
                        setPickedMembers((prev) => {
                          if (groupMode) return picked ? prev.filter((id) => id !== member.id) : [...prev, member.id]
                          return [member.id]
                        })
                      }}
                      className={cn(
                        'flex w-full items-center gap-2.5 border-b border-border/30 px-3 py-2 text-start transition-colors last:border-0 hover:bg-muted/40 disabled:opacity-40',
                        picked && 'bg-emerald-50/70 dark:bg-emerald-950/30',
                      )}
                    >
                      <UserAvatar fullName={member.fullName} avatarUrl={member.avatarUrl ?? null} className="h-8 w-8 rounded-full object-cover" size={32} />
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-sm font-medium">{member.fullName}</div>
                        <div className="text-[11px] text-muted-foreground">
                          {member.role === 'AGENCY_OWNER' ? t('chatOwnerLabel') : t('chatStaffLabel')}
                        </div>
                      </div>
                      {online && <span className="h-2 w-2 rounded-full bg-emerald-500" />}
                      {picked && <Check className="h-4 w-4 text-emerald-600" />}
                    </button>
                  )
                })
              )}
            </ScrollArea>
          </div>

          <label className="flex items-center justify-between rounded-xl border border-border/60 px-3 py-2.5">
            <span className="flex items-center gap-2 text-sm font-medium">
              <Lock className="h-4 w-4 text-emerald-600" />
              {t('chatEnableE2ee')}
            </span>
            <Switch checked={e2eeNew} onCheckedChange={setE2eeNew} />
          </label>
          <p className="text-[11px] leading-relaxed text-muted-foreground">{t('chatE2eeExplainShort')}</p>

          <DialogFooter>
            <Button variant="outline" onClick={() => setNewChatOpen(false)}>{t('cancel')}</Button>
            <Button
              onClick={() => void createNew()}
              disabled={pickedMembers.length === 0 || creating || (groupMode && !groupTitle.trim())}
              className="bg-gradient-to-r from-emerald-500 to-teal-500 text-white hover:from-emerald-600 hover:to-teal-600"
            >
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              {t('chatCreate')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Chat settings dialog ── */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent className="max-w-md" dir={language === 'ar' ? 'rtl' : 'ltr'}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Settings2 className="h-4.5 w-4.5 text-emerald-600" />
              {t('chatSettings')}
            </DialogTitle>
            <DialogDescription>{t('chatSettingsDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {settings?.canManageSettings ? (
              <>
                <div className="rounded-xl border border-border/60 p-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <CloudUpload className="h-4 w-4 text-emerald-600" />
                      <div>
                        <p className="text-sm font-semibold">{t('chatCloudCopyTitle')}</p>
                        <p className="text-[11px] text-muted-foreground">{t('chatCloudCopyDesc')}</p>
                      </div>
                    </div>
                    <Switch
                      checked={cloudCopyOn}
                      onCheckedChange={async (v) => {
                        setCloudCopyOn(v)
                        const ok = await saveSettings({ cloudCopyEnabled: v })
                        if (!ok) setCloudCopyOn(!v)
                        else toast.success(v ? t('chatCloudCopyOn') : t('chatCloudCopyOff'))
                      }}
                    />
                  </div>
                  {cloudCopyOn && !activeConversation?.e2eeEnabled && (
                    <p className="mt-2 flex items-start gap-1 rounded-lg bg-amber-50 px-2 py-1.5 text-[11px] text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">
                      <Info className="mt-0.5 h-3 w-3 shrink-0" />
                      {t('chatCloudCopyWarn')}
                    </p>
                  )}
                </div>

                <div className="rounded-xl border border-border/60 p-3">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <Lock className="h-4 w-4 text-emerald-600" />
                      <div>
                        <p className="text-sm font-semibold">{t('chatE2eeDefaultTitle')}</p>
                        <p className="text-[11px] text-muted-foreground">{t('chatE2eeDefaultDesc')}</p>
                      </div>
                    </div>
                    <Switch
                      checked={e2eeDefaultOn}
                      onCheckedChange={async (v) => {
                        setE2eeDefaultOn(v)
                        const ok = await saveSettings({ e2eeByDefault: v })
                        if (!ok) setE2eeDefaultOn(!v)
                      }}
                    />
                  </div>
                </div>
              </>
            ) : (
              <p className="rounded-xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground">{t('chatSettingsReadonly')}</p>
            )}

            <div className="rounded-xl border border-border/60 p-3">
              <p className="mb-2 text-xs font-semibold text-muted-foreground">{t('chatLimitsTitle')}</p>
              <div className="grid grid-cols-2 gap-2 text-xs">
                <span>{t('chatLimitImages')}: <b>{formatBytes(settings?.limits.image ?? 0)}</b></span>
                <span>{t('chatLimitAudio')}: <b>{formatBytes(settings?.limits.audio ?? 0)}</b></span>
                <span>{t('chatLimitVideos')}: <b>{formatBytes(settings?.limits.video ?? 0)}</b></span>
                <span>{t('chatLimitFiles')}: <b>{formatBytes(settings?.limits.file ?? 0)}</b></span>
                <span>{t('chatLimitDaily')}: <b>{formatBytes(settings?.limits.dailyQuotaBytes ?? 0)}</b></span>
                <span>
                  {t('chatLimitRetention')}:{' '}
                  <b>{settings?.limits.retentionHours === null ? t('chatRetentionLocal') : `${settings?.limits.retentionHours ?? 72}h`}</b>
                </span>
              </div>
              <div className="mt-2">
                <div className="mb-1 flex justify-between text-[10px] text-muted-foreground">
                  <span>{t('chatQuotaUsedToday')}</span>
                  <span>{formatBytes(settings?.limits.usedTodayBytes ?? 0)} / {formatBytes(settings?.limits.dailyQuotaBytes ?? 0)}</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-500"
                    style={{ width: `${Math.min(100, ((settings?.limits.usedTodayBytes ?? 0) / Math.max(1, settings?.limits.dailyQuotaBytes ?? 1)) * 100)}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

export default AgencyChat
