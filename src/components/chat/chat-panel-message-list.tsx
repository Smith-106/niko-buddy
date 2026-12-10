import { useEffect, useMemo, type ReactNode, type RefObject } from "react"
import type { TFunction } from "i18next"
import { useVirtualizer } from "@tanstack/react-virtual"
import { ArrowDown, BookOpen } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useChatStore, type DisplayMessage } from "@/stores/chat-store"
import { StreamingMessage } from "./chat-message"
import { ChatPanelEmptyState } from "./chat-panel-empty-state"
import type { ChapterSaveState } from "./chat-panel-draft-actions"

/** AUD-P03：隔离流式文本订阅到叶组件，避免每 32ms token 刷新牵连虚拟列表与父组件重渲染 */
function ActiveStreamingMessage({
  conversationId,
  fallbackContent,
  onContentUpdate,
}: {
  conversationId: string
  fallbackContent?: string
  onContentUpdate?: () => void
}) {
  const storeContent = useChatStore((s) => s.streamingContents[conversationId] ?? "")
  const content = storeContent || fallbackContent || ""
  useEffect(() => {
    onContentUpdate?.()
  }, [content, onContentUpdate])
  return <StreamingMessage content={content} />
}

export interface ChatPanelMessageListProps {
  activeConversationId: string | null
  activeMessages: DisplayMessage[]
  isStreaming: boolean
  streamingContent?: string
  onStreamingContentUpdate?: () => void
  novelMode: boolean
  chapterSaveState: ChapterSaveState | null
  scrollContainerRef: RefObject<HTMLDivElement | null>
  bottomRef: RefObject<HTMLDivElement | null>
  showScrollToBottom: boolean
  showWriteButton: boolean
  writeWikiError: string | null
  writeWikiOk: boolean
  replaySlot?: ReactNode
  t: TFunction
  onSuggest: (text: string) => void
  onScrollToBottom: () => void
  onWriteToWiki: () => void
  renderMessageItem: (
    msg: DisplayMessage,
    isLastAssistant: boolean,
    messageSaveState: ChapterSaveState | null,
  ) => ReactNode
}

/** 虚拟滚动消息列表、回底按钮、上下文回放插槽与 Ingest 写入 Wiki 动作区 */
export function ChatPanelMessageList(props: ChatPanelMessageListProps) {
  const {
    activeConversationId,
    activeMessages,
    isStreaming,
    streamingContent,
    onStreamingContentUpdate,
    novelMode,
    chapterSaveState,
    scrollContainerRef,
    bottomRef,
    showScrollToBottom,
    showWriteButton,
    writeWikiError,
    writeWikiOk,
    replaySlot,
    t,
    onSuggest,
    onScrollToBottom,
    onWriteToWiki,
    renderMessageItem,
  } = props

  // AUD-P03：在列表外单次 O(N) 算出最后一条 assistant 消息 ID，消除虚拟项循环内 slice+some 的 O(N²)
  const lastAssistantMessageId = useMemo(() => {
    for (let i = activeMessages.length - 1; i >= 0; i--) {
      if (activeMessages[i]?.role === "assistant") {
        return activeMessages[i]!.id
      }
    }
    return null
  }, [activeMessages])

  const virtualizer = useVirtualizer({
    getScrollElement: () => scrollContainerRef.current,
    count: activeMessages.length,
    estimateSize: () => 200,
    overscan: 4,
    getItemKey: (index) => activeMessages[index]?.id ?? `msg-${index}`,
  })

  if (!activeConversationId) {
    return <ChatPanelEmptyState onSuggest={onSuggest} />
  }

  return (
    <>
            <div className="relative min-h-0 flex-1 overflow-hidden">
              <div
                ref={scrollContainerRef}
                className="@container h-full overflow-y-auto px-3 py-2"
              >
                <div key={activeConversationId} className="flex flex-col">
                  <div
                    style={{
                      height: `${virtualizer.getTotalSize()}px`,
                      position: "relative",
                    }}
                  >
                    {virtualizer.getVirtualItems().map((virtualItem) => {
                      const msg = activeMessages[virtualItem.index]
                      if (!msg) return null
                      const isLastAssistant = msg.role === "assistant" && msg.id === lastAssistantMessageId
                      const messageSaveState =
                        chapterSaveState &&
                        chapterSaveState.conversationId === msg.conversationId &&
                        chapterSaveState.messageId === msg.id
                          ? chapterSaveState
                          : null
                      return (
                        <div
                          key={virtualItem.key}
                          data-index={virtualItem.index}
                          ref={virtualizer.measureElement}
                          style={{
                            position: "absolute",
                            top: 0,
                            left: 0,
                            width: "100%",
                            transform: `translateY(${virtualItem.start}px)`,
                            paddingBottom: "0.75rem",
                          }}
                        >
                          {renderMessageItem(msg, isLastAssistant, messageSaveState)}
                        </div>
                      )
                    })}
                  </div>
                  {isStreaming && (
                    <ActiveStreamingMessage
                      conversationId={activeConversationId}
                      fallbackContent={streamingContent}
                      onContentUpdate={onStreamingContentUpdate}
                    />
                  )}
                  <div ref={bottomRef} />
                </div>
              </div>
              {showScrollToBottom && (
                <button
                  type="button"
                  onClick={onScrollToBottom}
                  aria-label={t("chat.scrollToLatest")}
                  className="animate-in fade-in-0 zoom-in-95 absolute bottom-3 right-4 flex h-9 w-9 items-center justify-center rounded-full border border-border bg-background text-foreground elevation-2 transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <ArrowDown className="h-4 w-4 shrink-0" />
                </button>
              )}
            </div>

            {replaySlot}

            {showWriteButton && (
              <div className="border-t px-3 py-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={onWriteToWiki}
                  className="w-full gap-2"
                >
                  <BookOpen className="h-4 w-4 shrink-0" />
                  {t(novelMode ? "novel.chat.writeToWiki" : "chat.writeToWiki")}
                </Button>
                {writeWikiError ? (
                  <p role="alert" data-testid="write-wiki-error" className="mt-1 text-xs text-destructive">
                    {writeWikiError}
                  </p>
                ) : writeWikiOk ? (
                  <p role="status" data-testid="write-wiki-ok" className="mt-1 text-xs text-muted-foreground">
                    {t("chat.writeToWikiDone")}
                  </p>
                ) : null}
              </div>
            )}
    </>
  )
}
