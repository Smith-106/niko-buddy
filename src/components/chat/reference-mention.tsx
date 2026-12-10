// MIT License - Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useMemo, useRef, useState, forwardRef, useImperativeHandle } from "react"
import { createPortal } from "react-dom"
import { useTranslation } from "react-i18next"
import { X } from "lucide-react"
import { useWikiStore } from "@/stores/wiki-store"
import { parseReferences, loadAllReferenceCandidates } from "@/lib/reference"
import type { ReferenceCandidate, ResolvedReference } from "@/lib/reference"
import { normalizePath } from "@/lib/path-utils"
import { isImeComposing } from "@/lib/keyboard-utils"

/** 彩色标签配色：角色蓝 / 章节绿 / 设定紫 */
const KIND_STYLES: Record<string, string> = {
  character: "border-info/40 bg-info/10 text-info",
  chapter: "border-success/40 bg-success/10 text-success-foreground",
  setting: "border-kind-purple/40 bg-kind-purple/10 text-kind-purple dark:text-kind-purple",
}

const KIND_LABEL_KEYS: Record<string, string> = {
  character: "chat.reference.kind.character",
  chapter: "chat.reference.kind.chapter",
  setting: "chat.reference.kind.setting",
}

export interface ReferenceMentionHandle {
  /** 返回 true 表示键盘事件已被引用交互消费（调用方应停止处理） */
  handleKeyDown(e: React.KeyboardEvent): boolean
}

/**
 * Wave 2 @引用系统 — 输入框内 @ 引用交互（候选下拉 + 彩色标签条）。
 *
 * 纯前端交互层：候选装载走 resolve（防抖 300ms），不触发 LLM；
 * 选中后 @token 保留在文本中（build-time 由 buildReferenceContext 重新解析注入）。
 */
export const ReferenceMention = forwardRef<ReferenceMentionHandle, {
  value: string
  /** 选中候选后写入精确替换当前 @query 的完整输入值（与删除 token 解耦，防止清光 Prompt）。 */
  onSelectMention?: (nextValue: string) => void
  onRemoveToken: (full: string) => void
}>(function ReferenceMention({ value, onSelectMention, onRemoveToken }, ref) {
  const { t } = useTranslation()
  const project = useWikiStore((s) => s.project)
  const [candidates, setCandidates] = useState<ReferenceCandidate[]>([])
  const [activeIndex, setActiveIndex] = useState(0)
  const [open, setOpen] = useState(false)
  const [, setExpanded] = useState<Record<string, boolean>>({})
  const [dropdownStyle, setDropdownStyle] = useState<React.CSSProperties | null>(null)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const anchorRef = useRef<HTMLDivElement | null>(null)
  const suppressedValueRef = useRef<string | null>(null)

  const projectPath = project?.path ? normalizePath(project.path) : ""

  // 当前 @ 触发点：最后一个 @ 且其后无终止符
  const trigger = useMemo(() => {
    const lastAt = value.lastIndexOf("@")
    if (lastAt < 0) return null
    const after = value.slice(lastAt + 1)
    if (/[\s，。！？、；：]/.test(after)) return null
    return { index: lastAt, query: after }
  }, [value])

  // 防抖装载候选（300ms）；刚刚选中补全的值不重复回弹
  useEffect(() => {
    if (suppressedValueRef.current !== null && suppressedValueRef.current === value) {
      setOpen(false)
      return
    }
    suppressedValueRef.current = null
    if (!trigger || !projectPath) {
      setOpen(false)
      return
    }
    if (debounceRef.current) clearTimeout(debounceRef.current)
    debounceRef.current = setTimeout(() => {
      void (async () => {
        const all = await loadAllReferenceCandidates(projectPath).catch(() => [])
        const scored = all
          .map((c) => ({ ...c, score: scoreForQuery(c, trigger.query) }))
          .filter((c) => c.score > 0)
          .sort((a, b) => b.score - a.score)
        setCandidates(scored.slice(0, 5))
        setActiveIndex(0)
        setOpen(scored.length > 0)
      })()
    }, 300)
    return () => {
      /* v8 ignore next -- early-return 分支不注册 cleanup，ref 恒非空 */
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [trigger, projectPath, value])

  // 计算 Portal 浮层位置，脱离 ChatPanel 的 overflow-hidden 裁切
  useEffect(() => {
    if (!open || candidates.length === 0) {
      setDropdownStyle(null)
      return
    }
    const updatePosition = () => {
      const rect = anchorRef.current?.getBoundingClientRect()
      if (!rect || (rect.width === 0 && rect.height === 0)) {
        setDropdownStyle(null)
        return
      }
      const width = Math.max(220, Math.min(rect.width - 24, window.innerWidth - 16))
      const left = Math.max(8, Math.min(rect.left + 12, window.innerWidth - width - 8))
      const placeAbove = rect.top >= 180
      setDropdownStyle(
        placeAbove
          ? {
              position: "fixed",
              left,
              bottom: Math.max(8, window.innerHeight - rect.top + 4),
              width,
              zIndex: 70,
            }
          : {
              position: "fixed",
              left,
              top: Math.max(8, rect.bottom + 4),
              width,
              zIndex: 70,
            },
      )
    }
    updatePosition()
    window.addEventListener("resize", updatePosition)
    window.addEventListener("scroll", updatePosition, true)
    return () => {
      window.removeEventListener("resize", updatePosition)
      window.removeEventListener("scroll", updatePosition, true)
    }
  }, [open, candidates.length])

  // 已解析引用（chip 条数据源）
  const resolved = useMemo(() => {
    const tokens = parseReferences(value)
    if (tokens.length === 0) return []
    return tokens.map((token) => {
      const kind = token.kind ?? "character"
      return {
        token,
        kind,
        name: token.raw,
        id: `${kind}:${token.raw}`,
      } as ResolvedReference
    })
  }, [value])

  const selectCandidate = useCallback((candidate: ReferenceCandidate) => {
    // 把 @query 替换为 @候选名（保留在文本中，build-time 重新解析）
    /* v8 ignore next -- 下拉仅在 trigger 存在时打开，守卫不可达 */
    if (!trigger) return
    const before = value.slice(0, trigger.index)
    const after = value.slice(trigger.index + 1 + trigger.query.length)
    const next = `${before}@${candidate.name}${after}`
    suppressedValueRef.current = next
    if (onSelectMention) {
      onSelectMention(next)
    } else {
      onRemoveToken(next)
    }
    setOpen(false)
  }, [onRemoveToken, onSelectMention, trigger, value])

  const handleKeyDown = useCallback((e: React.KeyboardEvent): boolean => {
    if (!open || candidates.length === 0) return false
    if (isImeComposing(e)) return false
    if (e.key === "ArrowDown") {
      e.preventDefault()
      setActiveIndex((i) => (i + 1) % candidates.length)
      return true
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      setActiveIndex((i) => (i - 1 + candidates.length) % candidates.length)
      return true
    } else if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      selectCandidate(candidates[activeIndex]!)
      return true
    } else if (e.key === "Escape") {
      setOpen(false)
      return true
    }
    return false
  }, [activeIndex, candidates, open, selectCandidate])

  useImperativeHandle(ref, () => ({ handleKeyDown }), [handleKeyDown])

  if (resolved.length === 0 && !open) return null

  const dropdownList = open && candidates.length > 0 ? (
    <ul
      role="listbox"
      aria-label={t("chat.reference.candidatesLabel", { defaultValue: "引用候选列表" })}
      data-testid="reference-mention-listbox"
      style={dropdownStyle ?? undefined}
      className="max-h-48 overflow-y-auto rounded-md border bg-background shadow-md elevation-2"
    >
      {candidates.map((c, i) => (
        <li key={c.id} role="presentation">
          <button
            type="button"
            role="option"
            aria-selected={i === activeIndex}
            className={`flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm hover:bg-accent ${i === activeIndex ? "bg-accent" : ""}`}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setActiveIndex(i)}
            onClick={() => selectCandidate(c)}
          >
            <span className={`rounded px-1 text-xs ${KIND_STYLES[c.kind]}`}>
              {t(KIND_LABEL_KEYS[c.kind] ?? "chat.reference.kind.fallback")}
            </span>
            <span>{c.name}</span>
            <span className="ml-auto text-xs text-muted-foreground">{c.score}</span>
          </button>
        </li>
      ))}
    </ul>
  ) : null

  return (
    <div ref={anchorRef} className="px-3 pb-2">
      {resolved.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1.5">
          {resolved.map((ref) => {
            /* v8 ignore next -- kind 恒为三值之一 */
            const chipStyle = KIND_STYLES[ref.kind] ?? KIND_STYLES.character
            /* v8 ignore next -- kind 恒为三值之一 */
            const chipLabel = t(KIND_LABEL_KEYS[ref.kind] ?? "chat.reference.kind.fallback")
            return (
              <span
                key={ref.id}
                className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs ${chipStyle}`}
              >
                <button
                  type="button"
                  className="cursor-pointer"
                  onClick={() => setExpanded((s) => ({ ...s, [ref.id]: !s[ref.id] }))}
                  title={t("chat.reference.expand")}
                >
                  {chipLabel} · {ref.name}
                </button>
                <button
                  type="button"
                  className="cursor-pointer opacity-60 hover:opacity-100"
                  onClick={() => onRemoveToken(ref.token.full)}
                  title={t("chat.reference.remove")}
                  aria-label={t("chat.reference.remove")}
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            )
          })}
        </div>
      )}
      {dropdownList && typeof document !== "undefined" ? createPortal(dropdownList, document.body) : dropdownList}
    </div>
  )
})

function scoreForQuery(candidate: ReferenceCandidate, query: string): number {
  const q = query.trim()
  // 空 @ 直接展示项目常用角色/章节/设定候选，降低输入发现成本
  if (!q) return 10
  if (candidate.name === q) return 100
  if (candidate.aliases?.includes(q)) return 90
  if (candidate.name.startsWith(q)) return 70
  if (candidate.aliases?.some((alias) => alias.startsWith(q)) || candidate.name.includes(q)) return 50
  return 0
}
