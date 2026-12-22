import { memo, useCallback, useMemo, useRef, useState, type KeyboardEvent } from "react"
import { useTranslation } from "react-i18next"
import i18n from "@/i18n"
import { Plus, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useStudioTabs, type StudioTabProps } from "@/components/ui/studio-tabs"
import { deleteFile } from "@/commands/fs"
import { formatOperationError } from "@/lib/format-operation-error"
import { getConversationTabTitle, sortConversationsByUpdatedAt } from "@/lib/workspace-layout"
import { useChatStore, type DisplayMessage } from "@/stores/chat-store"
import { useWikiStore } from "@/stores/wiki-store"
import { DISMANTLING_DIRECTIVE_MAX_CHARS, buildEnabledDismantlingDirective, loadDismantlingLibrary } from "@/lib/novel/character"

function formatDate(timestamp: number): string {
  const d = new Date(timestamp)
  const now = new Date()
  const isToday = d.toDateString() === now.toDateString()
  if (isToday) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  }
  return d.toLocaleDateString([], { month: "short", day: "numeric" })
}

const CONTINUE_UNFINISHED_ZH_RE = /^继续未完成$/

export function findPreviousUserRequest(messages: DisplayMessage[], assistantMessageId: string): string | undefined {
  const assistantIndex = messages.findIndex((message) => message.id === assistantMessageId)
  const searchRange = assistantIndex >= 0 ? messages.slice(0, assistantIndex) : messages
  const userMessages = [...searchRange].reverse().filter((message) => message.role === "user")
  const continueLabel = i18n.t("chat.continueUnfinished")
  return userMessages.find((message) => {
    const trimmed = message.content.trim()
    return trimmed !== continueLabel && !CONTINUE_UNFINISHED_ZH_RE.test(trimmed)
  })?.content ?? userMessages[0]?.content
}

export async function loadEnabledDismantlingDirective(projectPath: string): Promise<string> {
  if (!projectPath.trim()) return ""
  try {
    const library = await loadDismantlingLibrary(projectPath)
    return buildEnabledDismantlingDirective(library, DISMANTLING_DIRECTIVE_MAX_CHARS)
  } catch {
    return ""
  }
}

interface ConversationTabMeta {
  id: string
  title: string
  updatedAt: number
}

const EMPTY_MESSAGE_COUNTS = new Map<string, number>()
const messageCountCache = new WeakMap<DisplayMessage[], Map<string, number>>()

function getMessageCountsByConversation(messages: DisplayMessage[]): Map<string, number> {
  if (messages.length === 0) return EMPTY_MESSAGE_COUNTS
  const cached = messageCountCache.get(messages)
  if (cached) return cached
  const counts = new Map<string, number>()
  for (const msg of messages) {
    counts.set(msg.conversationId, (counts.get(msg.conversationId) ?? 0) + 1)
  }
  messageCountCache.set(messages, counts)
  return counts
}

function areMessageCountMapsEqual(a: Map<string, number>, b: Map<string, number>): boolean {
  if (a === b) return true
  if (a.size !== b.size) return false
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false
  }
  return true
}

/**
 * 仅订阅标签渲染所需的 { id, title, updatedAt }，屏蔽 inputDraft 等高频草稿变更；
 * 同时复用未变化会话的对象引用，避免打字期间 ConversationTabs 与子标签重渲染。
 */
function useStableConversationTabMetas(): ConversationTabMeta[] {
  const prevRef = useRef<ConversationTabMeta[]>([])
  return useChatStore((s) => {
    const convs = s.conversations
    const prev = prevRef.current
    if (convs.length === prev.length) {
      let unchanged = true
      for (let i = 0; i < convs.length; i += 1) {
        const cur = convs[i]
        const old = prev[i]
        if (cur.id !== old.id || cur.title !== old.title || cur.updatedAt !== old.updatedAt) {
          unchanged = false
          break
        }
      }
      if (unchanged) return prev
    }
    const prevById = new Map<string, ConversationTabMeta>()
    for (const item of prev) prevById.set(item.id, item)
    const next: ConversationTabMeta[] = convs.map((c) => {
      const existing = prevById.get(c.id)
      if (existing && existing.title === c.title && existing.updatedAt === c.updatedAt) {
        return existing
      }
      return { id: c.id, title: c.title, updatedAt: c.updatedAt }
    })
    prevRef.current = next
    return next
  })
}

function useStableConversationMessageCounts(): Map<string, number> {
  const prevRef = useRef<Map<string, number>>(EMPTY_MESSAGE_COUNTS)
  return useChatStore((s) => {
    const next = getMessageCountsByConversation(s.messages)
    if (areMessageCountMapsEqual(prevRef.current, next)) {
      return prevRef.current
    }
    prevRef.current = next
    return next
  })
}

export const ConversationTabs = memo(function ConversationTabs({ onAbortStream }: { onAbortStream: (convId: string) => void }) {
  const { t } = useTranslation()
  const novelMode = useWikiStore((s) => s.novelMode)
  const conversations = useStableConversationTabMetas()
  const activeConversationId = useChatStore((s) => s.activeConversationId)
  const messageCounts = useStableConversationMessageCounts()
  // AUD-P03：仅订阅流式会话 ID 集合的稳定键值，避免单会话吐字时整栏标签随 token 重渲染。
  const streamingIdsKey = useChatStore((s) => Object.keys(s.streamingContents).sort().join("\0"))
  const streamingIdSet = useMemo(
    () => new Set(streamingIdsKey ? streamingIdsKey.split("\0") : []),
    [streamingIdsKey],
  )
  const createConversation = useChatStore((s) => s.createConversation)
  const deleteConversation = useChatStore((s) => s.deleteConversation)
  const setActiveConversation = useChatStore((s) => s.setActiveConversation)

  const [hoveredId, setHoveredId] = useState<string | null>(null)
  // R4 共识（deepseek+qwen）: 会话文件的物理删除失败会被完全吞掉（`.catch(() => {})`），
  // 而内存态已移除 ⇒ 用户以为已删除，重载后旧会话又出现且无任何解释。改为如实反馈。
  const [deleteFileError, setDeleteFileError] = useState<string | null>(null)
  // MI-009 (odyssey-ui): delete is destructive — two-step confirm so a stray
  // click (or a touch tap meant to switch tabs) can't silently wipe a
  // conversation. Single shared state keyed by conv id keeps the map flat.
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  const sorted = useMemo(() => sortConversationsByUpdatedAt(conversations), [conversations])
  const sortedIds = useMemo(() => sorted.map((c) => c.id), [sorted])

  const handleDeleteConversation = useCallback((convId: string) => {
    onAbortStream(convId)
    deleteConversation(convId)
    const proj = useWikiStore.getState().project
    if (proj) {
      deleteFile(`${proj.path}/.niko-buddy/chats/${convId}.json`).catch((err) => {
        // 内存态已移除，但磁盘文件仍在：必须如实告知，否则重载后会话“复活”无法解释。
        setDeleteFileError(formatOperationError(t, err))
      })
    }
    setConfirmDeleteId(null)
  }, [deleteConversation, onAbortStream, t])

  const handleSelect = useCallback((convId: string) => {
    setActiveConversation(convId)
  }, [setActiveConversation])

  // ConversationTabs 仅渲染会话标签条，不含独立 tabpanel 容器；panelMounted: false 防止产生悬空 aria-controls。
  const conversationTabs = useStudioTabs<string>({
    ids: sortedIds,
    activeId: activeConversationId,
    onSelect: handleSelect,
    panelMounted: false,
  })

  const handleMouseEnter = useCallback((convId: string) => {
    setHoveredId(convId)
  }, [])

  const handleMouseLeave = useCallback(() => {
    setHoveredId(null)
  }, [])

  const handleArmDelete = useCallback((convId: string) => {
    setConfirmDeleteId(convId)
  }, [])

  const handleBlurDelete = useCallback((convId: string) => {
    setConfirmDeleteId((cur) => (cur === convId ? null : cur))
  }, [])

  const handleCreate = useCallback(() => {
    createConversation()
  }, [createConversation])

  return (
    <div className="@container shrink-0 border-b bg-muted/20 px-2 py-2">
      <div className="flex items-center gap-2 overflow-x-auto pb-1">
        <Button
          variant="outline"
          size="sm"
          className="shrink-0 gap-2 rounded-full"
          onClick={handleCreate}
          aria-label={t(novelMode ? "novel.chat.newChat" : "chat.newChat")}
        >
          <Plus className="h-3.5 w-3.5 shrink-0" />
          {t(novelMode ? "novel.chat.newChat" : "chat.newChat")}
        </Button>

        {sorted.length === 0 ? (
          <span className="shrink-0 text-xs text-muted-foreground">
            {t(novelMode ? "novel.chat.noConversationsYet" : "chat.noConversationsYet")}
          </span>
        ) : (
          <div {...conversationTabs.getTabListProps()} className="flex items-center gap-2">
            {sorted.map((conv) => (
              <ConversationTabItem
                key={conv.id}
                conv={conv}
                tabProps={conversationTabs.getTabProps(conv.id)}
                isActive={conv.id === activeConversationId}
                isThisStreaming={streamingIdSet.has(conv.id)}
                msgCount={messageCounts.get(conv.id) ?? 0}
                isHovered={hoveredId === conv.id}
                armed={confirmDeleteId === conv.id}
                confirmLabel={t("chat.confirmShort")}
                onMouseEnter={handleMouseEnter}
                onMouseLeave={handleMouseLeave}
                onDeleteClick={handleDeleteConversation}
                onArmDelete={handleArmDelete}
                onBlurDelete={handleBlurDelete}
              />
            ))}
          </div>
        )}
      </div>
      {deleteFileError ? (
        <p role="alert" className="mt-1 text-xs text-destructive">
          {deleteFileError}
        </p>
      ) : null}
    </div>
  )
})

interface ConversationTabItemProps {
  conv: ConversationTabMeta
  tabProps: StudioTabProps
  isActive: boolean
  isThisStreaming: boolean
  msgCount: number
  isHovered: boolean
  armed: boolean
  confirmLabel: string
  onMouseEnter: (convId: string) => void
  onMouseLeave: () => void
  onDeleteClick: (convId: string) => void
  onArmDelete: (convId: string) => void
  onBlurDelete: (convId: string) => void
}

const ConversationTabItem = memo(function ConversationTabItem({
  conv,
  tabProps,
  isActive,
  isThisStreaming,
  msgCount,
  isHovered,
  armed,
  confirmLabel,
  onMouseEnter,
  onMouseLeave,
  onDeleteClick,
  onArmDelete,
  onBlurDelete,
}: ConversationTabItemProps) {
  const { t } = useTranslation()
  const visible = isHovered || isActive || armed
  return (
    <div
      id={tabProps.id}
      role={tabProps.role}
      tabIndex={tabProps.tabIndex}
      aria-selected={tabProps["aria-selected"]}
      aria-controls={tabProps["aria-controls"]}
      ref={(el) => tabProps.ref(el as unknown as HTMLButtonElement | null)}
      // IS-006/A11Y-008 (odyssey-ui): outer was a <button> with a
      // nested <span onClick> delete — nested interactive elements
      // are invalid HTML and the delete was keyboard-unreachable.
      // Switched to a div[role=tab] so the delete can be a real
      // focusable <button>. Enter/Space activates the tab (W3C ARIA
      // Pattern for tabs); ArrowLeft/ArrowRight/Home/End delegated to useStudioTabs.
      className={`group flex shrink-0 items-center gap-2 rounded-full border px-3 py-1.5 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring ${
        isActive
          ? "border-primary/40 bg-background text-foreground elevation-1"
          : "border-border bg-background/70 text-muted-foreground hover:bg-accent hover:text-foreground"
      }`}
      onClick={tabProps.onClick}
      onFocus={tabProps.onFocus}
      onKeyDown={(e: KeyboardEvent<HTMLDivElement>) => {
        if (e.target !== e.currentTarget) return
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault()
          tabProps.onClick()
          return
        }
        tabProps.onKeyDown(e as unknown as KeyboardEvent<HTMLButtonElement>)
      }}
      onMouseEnter={() => onMouseEnter(conv.id)}
      onMouseLeave={onMouseLeave}
      title={conv.title}
    >
      {isThisStreaming && <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-primary" />}
      <span className="max-w-[140px] truncate font-medium">
        {getConversationTabTitle(conv.title, 10)}
      </span>
      <span className="hidden text-xs tabular-nums text-muted-foreground @md:inline">{msgCount}</span>
      <span className="hidden text-xs tabular-nums text-muted-foreground @md:inline">{formatDate(conv.updatedAt)}</span>
      <button
        type="button"
        aria-label={armed ? t("components.chat.widgets.confirmDeleteConversationAria") : t("components.chat.widgets.deleteConversation")}
        title={armed ? t("components.chat.widgets.clickAgainToDelete") : t("components.chat.widgets.deleteConversation")}
        className={`shrink-0 rounded p-0.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${visible ? "opacity-100" : "pointer-events-none opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"} ${
          armed
            ? "bg-destructive/10 px-1.5 text-destructive"
            : "text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
        }`}
        onClick={(e) => {
          e.stopPropagation()
          if (armed) onDeleteClick(conv.id)
          else onArmDelete(conv.id)
        }}
        onBlur={() => onBlurDelete(conv.id)}
      >
        {armed ? (
          <span className="text-xs font-medium">{confirmLabel}</span>
        ) : (
          <Trash2 className="h-3 w-3 shrink-0" />
        )}
      </button>
    </div>
  )
})
