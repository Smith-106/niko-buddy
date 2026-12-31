// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { useCallback, useEffect, useRef, useState, type RefObject } from "react"
import { clampChatHeight, clampChatWidth } from "@/lib/workspace-layout"
import { useWikiStore } from "@/stores/wiki-store"

export function useWorkspaceChatSizing(containerRef: RefObject<HTMLDivElement | null>) {
  const [chatHeight, setChatHeight] = useState(260)
  const [chatWidth, setChatWidth] = useState(360)
  const [containerBounds, setContainerBounds] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const saved = Number(localStorage.getItem("lk-chat-height") ?? "260")
    if (Number.isFinite(saved) && saved > 0) setChatHeight(clampChatHeight(saved))
    const savedWidth = Number(localStorage.getItem("lk-chat-right-width") ?? "360")
    if (Number.isFinite(savedWidth) && savedWidth > 0) setChatWidth(clampChatWidth(savedWidth))
  }, [])

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      setContainerBounds((curr) =>
        curr.width === Math.round(rect.width) && curr.height === Math.round(rect.height)
          ? curr
          : { width: Math.round(rect.width), height: Math.round(rect.height) },
      )
    }
    update()
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update)
      return () => window.removeEventListener("resize", update)
    }
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => observer.disconnect()
  }, [containerRef])

  useEffect(() => {
    localStorage.setItem("lk-chat-height", String(chatHeight))
  }, [chatHeight])

  useEffect(() => {
    localStorage.setItem("lk-chat-right-width", String(chatWidth))
  }, [chatWidth])

  const effectiveChatHeight = containerBounds.height > 0
    ? clampChatHeight(chatHeight, containerBounds.height)
    : chatHeight
  const effectiveChatMaxHeight = containerBounds.height > 0
    ? Math.min(520, Math.max(180, Math.floor(containerBounds.height - 240)))
    : 520

  const resolveBottomChatHeight = useCallback(({ clientY }: { clientY: number }) => {
    if (!containerRef.current) return null
    const rect = containerRef.current.getBoundingClientRect()
    return clampChatHeight(rect.bottom - clientY, rect.height > 0 ? rect.height : undefined)
  }, [containerRef])

  const resolveRightChatWidth = useCallback(({ clientX }: { clientX: number }) => {
    if (!containerRef.current) return null
    return clampChatWidth(containerRef.current.getBoundingClientRect().right - clientX)
  }, [containerRef])

  return {
    chatHeight,
    effectiveChatHeight,
    effectiveChatMaxHeight,
    containerWidth: containerBounds.width,
    setChatHeight,
    chatWidth,
    setChatWidth,
    resolveBottomChatHeight,
    resolveRightChatWidth,
  }
}

export function useWorkspaceFocusAiState(focusMode: boolean) {
  const [focusAiOpen, setFocusAiOpen] = useState(false)
  useEffect(() => {
    if (!focusMode) setFocusAiOpen(false)
  }, [focusMode])
  useEffect(() => {
    const onToggleAiChat = () => {
      if (!useWikiStore.getState().focusMode) return
      setFocusAiOpen((open) => {
        const next = !open
        if (next) {
          requestAnimationFrame(() => {
            document.querySelector<HTMLTextAreaElement>('[data-testid="chat-input-textarea"]')?.focus()
          })
        }
        return next
      })
    }
    window.addEventListener("niko-toggle-ai-chat", onToggleAiChat)
    return () => window.removeEventListener("niko-toggle-ai-chat", onToggleAiChat)
  }, [])
  return { focusAiOpen, setFocusAiOpen }
}

export function useWorkspaceFocusPeekState(projectPath: string, isTrashView: boolean) {
  const [focusPeekOpen, setFocusPeekOpen] = useState(false)
  const focusPeekTriggerRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (isTrashView) setFocusPeekOpen(false)
  }, [isTrashView, projectPath])
  useEffect(() => {
    if (isTrashView) return
    const handleShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "b") {
        event.preventDefault()
        setFocusPeekOpen((open) => !open)
      }
    }
    window.addEventListener("keydown", handleShortcut)
    return () => window.removeEventListener("keydown", handleShortcut)
  }, [isTrashView])
  const closeFocusPeek = useCallback(() => {
    setFocusPeekOpen(false)
    focusPeekTriggerRef.current?.focus()
  }, [])
  return { focusPeekOpen, setFocusPeekOpen, closeFocusPeek, focusPeekTriggerRef }
}
