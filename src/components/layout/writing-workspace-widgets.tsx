// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

// 写作区工具条子组件（UX 审计批次二·6/8）：从 writing-workspace.tsx 拆出，主文件只做编排。

import { useEffect, useRef, useState, type ReactNode } from "react"
import { useTranslation } from "react-i18next"
import { ChevronDown, Sparkles } from "lucide-react"
import { listChapterDrafts } from "@/lib/novel/chapter"

/**
 * 读取项目内待采纳（未写入正式章且未失败丢弃）的草稿数。读失败返回 null（fail-open，不显示徽标）。
 * reloadKey 变化时重读（采纳后 / dataVersion 变化）。
 */
export function usePendingDraftCount(
  projectPath: string,
  reloadKey: unknown,
  listDrafts: typeof listChapterDrafts = listChapterDrafts,
): number | null {
  const [count, setCount] = useState<number | null>(null)
  useEffect(() => {
    if (!projectPath) {
      setCount(null)
      return
    }
    let cancelled = false
    void listDrafts(projectPath).then(
      (rows) => {
        if (!cancelled) {
          setCount(rows.filter((draft) => draft.status !== "saved" && draft.status !== "failed").length)
        }
      },
      () => {
        if (!cancelled) setCount(null)
      },
    )
    return () => {
      cancelled = true
    }
  }, [listDrafts, projectPath, reloadKey])
  return count
}

export function GenerateDraftButton({
  onClick,
  hasSelectedFile = true,
}: {
  onClick: () => void
  hasSelectedFile?: boolean
}) {
  const { t } = useTranslation()
  return (
    <button
      type="button"
      data-testid="workspace-generate-draft"
      title={t("workspace.widgets.generateDraftTitle")}
      className={
        hasSelectedFile
          ? "inline-flex items-center gap-1.5 rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          : "inline-flex items-center gap-1.5 rounded-md border border-primary/40 bg-background px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      }
      onClick={onClick}
    >
      <Sparkles className="h-3 w-3" aria-hidden="true" />
      <span>
        {hasSelectedFile
          ? t("workspace.widgets.generateDraft")
          : t("workspace.widgets.generateNextDraft")}
      </span>
    </button>
  )
}

export function DraftsToggleButton({
  pressed,
  pendingCount,
  onClick,
}: {
  pressed: boolean
  pendingCount: number | null
  onClick: () => void
}) {
  const { t } = useTranslation()
  const hasPending = pendingCount !== null && pendingCount > 0
  return (
    <button
      type="button"
      data-testid="workspace-desk-drafts"
      aria-pressed={pressed}
      className={
        hasPending
          ? "inline-flex items-center gap-1 rounded border border-warning/50 bg-warning/10 px-2 py-1 text-xs text-warning-foreground transition-colors hover:bg-warning/20 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          : "rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      }
      onClick={onClick}
    >
      <span>{t("workspace.widgets.chapterDrafts")}</span>
      {hasPending ? (
        <span data-testid="workspace-pending-draft-badge" className="font-medium tabular-nums">
          {t("workspace.widgets.pendingDraftBadge", { count: pendingCount })}
        </span>
      ) : null}
    </button>
  )
}

export function WorkspaceMoreTools({ active, children }: { active: boolean; children: ReactNode }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [alignRight, setAlignRight] = useState(true)
  const summaryRef = useRef<HTMLElement>(null)
  return (
    <details
      className="relative"
      data-testid="workspace-more-tools"
      open={open}
      onToggle={(event) => {
        const nextOpen = (event.currentTarget as HTMLDetailsElement).open
        setOpen(nextOpen)
        if (nextOpen && summaryRef.current && typeof window !== "undefined") {
          const rect = summaryRef.current.getBoundingClientRect()
          setAlignRight(!(rect.right < 188 && rect.left + 176 <= window.innerWidth - 12))
        }
      }}
    >
      <summary
        ref={summaryRef}
        className={
          "inline-flex cursor-pointer list-none items-center gap-1 rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden"
          + (active ? " border-primary/50 bg-accent text-foreground" : "")
        }
      >
        {t("workspace.widgets.moreTools")}
        <ChevronDown className={`h-3 w-3 transition-transform duration-150 ${open ? "rotate-180" : ""}`} aria-hidden="true" />
      </summary>
      <div
        className={`absolute bottom-full z-30 mb-1 flex w-44 flex-col gap-1 rounded-md border bg-popover p-1 text-popover-foreground elevation-3 [&>button]:w-full [&>button]:justify-start [&>button]:text-left ${
          alignRight ? "right-0" : "left-0"
        }`}
      >
        {children}
      </div>
    </details>
  )
}
