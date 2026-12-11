// Copyright (c) 2024 Niko-hub contributors. MIT License.
import { useRef, useState, useEffect, useCallback } from "react"

/**
 * Manages auto-scroll behavior for chat message lists.
 * - Auto-scrolls to bottom when new messages arrive or streaming content updates.
 * - Stops auto-scroll if user manually scrolls up.
 * - Resumes auto-scroll when user scrolls back to bottom.
 * - Provides a scroll-to-bottom FAB visibility state and action.
 */
export function useChatAutoScroll(deps: {
  activeMessages: unknown[]
  streamingContent?: string
  isStreaming: boolean
  activeConversationId: string | null
}) {
  const scrollContainerRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const userScrolledUpRef = useRef(false)
  const lastScrollTopRef = useRef(0)
  const [showScrollToBottom, setShowScrollToBottom] = useState(false)

  // AUD-P03：供叶组件 ActiveStreamingMessage 在流式内容增长时原地滚底，不迫使父组件订阅文本。
  const scrollIfPinned = useCallback(() => {
    const container = scrollContainerRef.current
    if (!container || userScrolledUpRef.current) return
    container.scrollTop = container.scrollHeight
    lastScrollTopRef.current = container.scrollTop
  }, [])

  // Auto-scroll to bottom when messages change or streaming content updates,
  // but stop if user manually scrolled up.
  useEffect(() => {
    scrollIfPinned()
  }, [deps.activeMessages, deps.streamingContent, scrollIfPinned])

  // Detect user scroll: if user scrolls up, stop auto-scroll; if at bottom, resume.
  useEffect(() => {
    const container = scrollContainerRef.current
    if (!container) return
    lastScrollTopRef.current = container.scrollTop
    let rafId: number | null = null
    const flushScrollState = () => {
      rafId = null
      const threshold = 50
      const currentScrollTop = container.scrollTop
      const atBottom = container.scrollHeight - currentScrollTop - container.clientHeight < threshold
      if (currentScrollTop < lastScrollTopRef.current - 1) {
        userScrolledUpRef.current = true
      } else if (atBottom) {
        userScrolledUpRef.current = false
      }
      lastScrollTopRef.current = currentScrollTop
      const nextShow = userScrolledUpRef.current
      // 仅布尔值真正变化时才更新 state：相同值直接返回 prev，React 直接 bail out，无重渲染。
      setShowScrollToBottom((prev) => (prev === nextShow ? prev : nextShow))
    }
    const handleScroll = () => {
      if (rafId !== null) return
      rafId = requestAnimationFrame(flushScrollState)
    }
    container.addEventListener("scroll", handleScroll, { passive: true })
    return () => {
      container.removeEventListener("scroll", handleScroll)
      if (rafId !== null) {
        cancelAnimationFrame(rafId)
        rafId = null
      }
    }
  }, [deps.activeConversationId])

  // Reset scroll lock when streaming ends or conversation changes.
  useEffect(() => {
    if (!deps.isStreaming) {
      userScrolledUpRef.current = false
      setShowScrollToBottom(false)
    }
  }, [deps.isStreaming])

  useEffect(() => {
    userScrolledUpRef.current = false
    setShowScrollToBottom(false)
  }, [deps.activeConversationId])

  const scrollToBottom = useCallback(() => {
    const container = scrollContainerRef.current
    if (!container) return
    container.scrollTop = container.scrollHeight
    lastScrollTopRef.current = container.scrollTop
    userScrolledUpRef.current = false
    setShowScrollToBottom(false)
  }, [])

  return {
    scrollContainerRef,
    bottomRef,
    showScrollToBottom,
    scrollToBottom,
    scrollIfPinned,
  }
}
