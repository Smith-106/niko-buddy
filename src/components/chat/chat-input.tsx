import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { Send, Square, Octagon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { isImeComposing } from "@/lib/keyboard-utils"
import { useChatStore } from "@/stores/chat-store"
import { ReferenceMention, type ReferenceMentionHandle } from "./reference-mention"
import {
  clampResizableInputHeight,
  DEFAULT_RESIZABLE_INPUT_HEIGHT,
  resolveResizableInputMaxHeight,
} from "./chat-input-resize"

interface ChatInputProps {
  onSend: (text: string) => void
  onStop: () => void
  /** ①-7 审计修复：强制终止（SIGKILL）回调。提供时显示「强制终止」按钮。 */
  onForceStop?: () => void
  isStreaming: boolean
  placeholder?: string
  leadingControls?: ReactNode
  footerControls?: ReactNode
  inlineSendButton?: boolean
  value?: string
  onChange?: (value: string) => void
  /** Wave 2 (v2.5.0): 启用 @ 引用交互（候选下拉 + 彩色标签条）。默认关闭。 */
  mentionEnabled?: boolean
}

function resolveResizePanelHeight(root: HTMLDivElement | null): number {
  let current = root?.parentElement ?? null
  let panelHeight = 0
  while (current) {
    const height = current.getBoundingClientRect().height
    if (Number.isFinite(height)) panelHeight = Math.max(panelHeight, height)
    current = current.parentElement
  }
  return panelHeight
}

function getInitialMaxHeight(): number {
  const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 0
  return resolveResizableInputMaxHeight({ panelHeight: 0, viewportHeight })
}

/**
 * 缓存拖拽上限高度，彻底消除 render 期同步调用 getBoundingClientRect() 触发的强制回流。
 * 仅在挂载/容器尺寸变化/窗口 resize 或拖拽/键盘/自动增高交互时按需重新测量。
 */
function useCachedResizeBounds(rootRef: React.RefObject<HTMLDivElement | null>) {
  const [cachedMaxHeight, setCachedMaxHeight] = useState<number>(getInitialMaxHeight)
  const cachedMaxHeightRef = useRef(cachedMaxHeight)

  const measureResizeBounds = useCallback(() => {
    const panelHeight = resolveResizePanelHeight(rootRef.current)
    const viewportHeight = typeof window !== "undefined" ? window.innerHeight : 0
    const maxHeight = resolveResizableInputMaxHeight({ panelHeight, viewportHeight })
    if (maxHeight !== cachedMaxHeightRef.current) {
      cachedMaxHeightRef.current = maxHeight
      setCachedMaxHeight(maxHeight)
    }
    return {
      minHeight: DEFAULT_RESIZABLE_INPUT_HEIGHT,
      maxHeight,
    }
  }, [rootRef])

  useLayoutEffect(() => {
    measureResizeBounds()
    const parent = rootRef.current?.parentElement
    let observer: ResizeObserver | null = null
    if (parent && typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(() => {
        measureResizeBounds()
      })
      observer.observe(parent)
    }
    window.addEventListener("resize", measureResizeBounds)
    return () => {
      observer?.disconnect()
      window.removeEventListener("resize", measureResizeBounds)
    }
  }, [measureResizeBounds, rootRef])

  return { cachedMaxHeight, measureResizeBounds }
}

const ChatInputActionButtons = memo(function ChatInputActionButtons({
  isStreaming,
  canSend,
  onSend,
  onStop,
  onForceStop,
  t,
}: {
  isStreaming: boolean
  canSend: boolean
  onSend: () => void
  onStop: () => void
  onForceStop?: () => void
  t: (key: string) => string
}) {
  if (isStreaming) {
    return (
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="secondary"
          size="icon"
          onClick={onStop}
          className="shrink-0"
          title={t("chat.stopGraceful")}
          aria-label={t("chat.stopGracefulShort")}
        >
          <Square className="h-4 w-4 shrink-0" />
        </Button>
        {onForceStop ? (
          <Button
            variant="destructive"
            size="icon"
            onClick={onForceStop}
            className="shrink-0"
            title={t("chat.killForce")}
            aria-label={t("chat.killForceShort")}
          >
            <Octagon className="h-4 w-4 shrink-0" />
          </Button>
        ) : null}
      </div>
    )
  }
  return (
    <Button
      size="icon"
      onClick={onSend}
      disabled={!canSend}
      className="shrink-0"
      title={t("chat.sendMessage")}
      aria-label={t("chat.sendMessage")}
    >
      <Send className="h-4 w-4 shrink-0" />
    </Button>
  )
})

export function ChatInput({ onSend, onStop, onForceStop, isStreaming, placeholder, leadingControls, footerControls, inlineSendButton = true, value: controlledValue, onChange, mentionEnabled = false }: ChatInputProps) {
  const { t } = useTranslation()
  const activeConversationId = useChatStore((state) => state.activeConversationId)
  const setConversationInputDraft = useChatStore((state) => state.setConversationInputDraft)
  const storeValue = useChatStore((state) =>
    activeConversationId
      ? state.conversations.find((c) => c.id === activeConversationId)?.inputDraft ?? ""
      : "",
  )
  const isControlled = controlledValue !== undefined
  const [fallbackDraft, setFallbackDraft] = useState("")
  const value = isControlled ? controlledValue : activeConversationId ? storeValue : fallbackDraft
  const valueRef = useRef(value)
  valueRef.current = value
  const mentionRef = useRef<ReferenceMentionHandle>(null)

  const [inputHeight, setInputHeight] = useState(DEFAULT_RESIZABLE_INPUT_HEIGHT)
  const rootRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const { cachedMaxHeight, measureResizeBounds } = useCachedResizeBounds(rootRef)

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.()
    }
  }, [])

  useEffect(() => {
    if (!isStreaming) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"]')) return
      event.preventDefault()
      onStop()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [isStreaming, onStop])

  const setValue = useCallback(
    (draft: string) => {
      if (isControlled) {
        onChange?.(draft)
      } else if (activeConversationId) {
        setConversationInputDraft(activeConversationId, draft)
      } else {
        setFallbackDraft(draft)
      }
    },
    [isControlled, onChange, activeConversationId, setConversationInputDraft]
  )

  // A11Y-006 (odyssey-ui): keyboard-operable resize. role="separator" alone is
  // not keyboard-reachable without tabIndex; WCAG 2.1.1 (Level A) requires every
  // operable element be usable from the keyboard. Arrow keys nudge by a step,
  // PageUp/PageDown jump by a larger increment, Home/End snap to the bounds —
  // matching the WAI-ARIA separator pattern for resizable regions.
  const handleResizeKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const bounds = measureResizeBounds()
      const { minHeight, maxHeight } = bounds
      const step = Math.max(16, Math.round((maxHeight - minHeight) / 20))
      const bigStep = step * 5
      let next = inputHeight
      switch (e.key) {
        case "ArrowUp":
          next = inputHeight + step
          break
        case "ArrowDown":
          next = inputHeight - step
          break
        case "PageUp":
          next = inputHeight + bigStep
          break
        case "PageDown":
          next = inputHeight - bigStep
          break
        case "Home":
          next = maxHeight
          break
        case "End":
          next = minHeight
          break
        default:
          return
      }
      e.preventDefault()
      setInputHeight(clampResizableInputHeight(next, bounds))
    },
    [measureResizeBounds, inputHeight],
  )

  const handleInput = useCallback((e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setValue(e.target.value)
    const ta = e.target
    if (ta.scrollHeight > inputHeight) {
      setInputHeight(clampResizableInputHeight(ta.scrollHeight, measureResizeBounds()))
    }
  }, [measureResizeBounds, inputHeight, setValue])

  const handleResizePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    dragCleanupRef.current?.()

    const resizeHandle = event.currentTarget
    const pointerId = event.pointerId
    const startY = event.clientY
    const startHeight = inputHeight
    const dragBounds = measureResizeBounds()
    const previousCursor = document.body.style.cursor
    document.body.style.cursor = "ns-resize"
    try {
      resizeHandle.setPointerCapture(pointerId)
    } catch {
      // Older WebViews can miss pointer capture support; window listeners still provide a fallback.
    }

    const handlePointerMove = (pointerEvent: PointerEvent) => {
      const nextHeight = startHeight + (startY - pointerEvent.clientY)
      setInputHeight(clampResizableInputHeight(nextHeight, dragBounds))
    }
    const handlePointerUp = () => {
      try {
        resizeHandle.releasePointerCapture(pointerId)
      } catch {
        // Ignore release errors when the pointer was already cancelled by the WebView.
      }
      document.body.style.cursor = previousCursor
      window.removeEventListener("pointermove", handlePointerMove)
      window.removeEventListener("pointerup", handlePointerUp)
      window.removeEventListener("pointercancel", handlePointerUp)
      window.removeEventListener("blur", handlePointerUp)
      if (dragCleanupRef.current === handlePointerUp) {
        dragCleanupRef.current = null
      }
    }

    dragCleanupRef.current = handlePointerUp
    window.addEventListener("pointermove", handlePointerMove)
    window.addEventListener("pointerup", handlePointerUp)
    window.addEventListener("pointercancel", handlePointerUp)
    window.addEventListener("blur", handlePointerUp)
  }, [measureResizeBounds, inputHeight])

  const handleSelectMention = useCallback((nextValue: string) => {
    setValue(nextValue)
    textareaRef.current?.focus()
  }, [setValue])

  const handleRemoveMentionToken = useCallback((full: string) => {
    setValue(valueRef.current.replace(full, ""))
  }, [setValue])

  const handleSend = useCallback(() => {
    const trimmed = value.trim()
    if (!trimmed || isStreaming) return
    onSend(trimmed)
    setValue("")
  }, [value, isStreaming, onSend, setValue])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Wave 2: @ 引用交互优先消费键盘事件（候选导航/确认/关闭）
      if (mentionEnabled && mentionRef.current?.handleKeyDown(e)) return
      // Don't submit on the Enter that commits an IME candidate —
      // the user is mid-composition (Chinese / Japanese / Korean
      // input method picking an English word or phrase) and would
      // see the message fire before they finished typing.
      if (isImeComposing(e)) return
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault()
        handleSend()
      }
    },
    [handleSend, mentionEnabled],
  )

  return (
    <div ref={rootRef} className="border-t">
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={t("chat.resizeHandle")}
        aria-valuenow={Math.round(inputHeight)}
        aria-valuemin={DEFAULT_RESIZABLE_INPUT_HEIGHT}
        aria-valuemax={cachedMaxHeight}
        tabIndex={0}
        title={t("chat.resizeHandleHint")}
        // IS-011/MI-005 (odyssey-ui): the grip bar was a static bg-border line
        // with no hover/active affordance — looked decorative, not grabbable.
        // Group hover/active + focus-visible raise the contrast so the affordance
        // reads at the exact moment the user is about to grab or keyboard-focus it.
        className="group flex h-2 cursor-ns-resize items-center justify-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onPointerDown={handleResizePointerDown}
        onKeyDown={handleResizeKeyDown}
      >
        <span className="h-0.5 w-10 rounded-full bg-border transition-colors group-hover:bg-foreground/30 group-active:bg-foreground/40 group-focus-visible:bg-foreground/30" />
      </div>
      {leadingControls ? <div className="px-3 pb-2">{leadingControls}</div> : null}
      <div className="flex items-end gap-2 px-3 pb-3">
        <textarea
          ref={textareaRef}
          data-testid="chat-input-textarea"
          value={value}
          dir="auto"
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          placeholder={placeholder ?? t("chat.defaultInputPlaceholder")}
          disabled={isStreaming}
          rows={1}
          className="flex-1 resize-none rounded-md border bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
          style={{ height: inputHeight, maxHeight: inputHeight, overflowY: "auto" }}
        />
        {inlineSendButton ? (
          <ChatInputActionButtons
            isStreaming={isStreaming}
            canSend={Boolean(value.trim())}
            onSend={handleSend}
            onStop={onStop}
            onForceStop={onForceStop}
            t={t}
          />
        ) : null}
      </div>
      {footerControls ? <div className="px-3 pb-2">{footerControls}</div> : null}
      {mentionEnabled ? (
        <ReferenceMention
          ref={mentionRef}
          value={value}
          onSelectMention={handleSelectMention}
          onRemoveToken={handleRemoveMentionToken}
        />
      ) : null}
    </div>
  )
}
