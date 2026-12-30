// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { useMemo, useState } from "react"
import { useTranslation } from "react-i18next"
import { Loader2 } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { ProseDiffViewer } from "@/components/ui/prose-diff-viewer"
import { DraftHunkDiffPanel } from "@/components/novel/draft-hunk-diff-panel"
import { WikiReader } from "@/components/editor/wiki-reader"
import { diffLines } from "@/lib/novel/review"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { LineDiffEntry } from "@/lib/novel/review"

export interface DraftPreviewDiffDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: "preview" | "diff"
  draft: ChapterDraft | null
  /** 目标正式章路径（diff 模式下展示）。 */
  targetPath?: string | null
  /** 目标正式章当前磁盘全文（null/undefined 表示目标文件尚不存在）。 */
  existingContent?: string | null
  /** 正在读取目标正式章时为 true。 */
  loading?: boolean
  /** 读取目标正式章失败时的错误说明。 */
  error?: string | null
  /** 可选：将逐块（Hunk Diff）审阅合并后的正文安全落为新草稿（不直接写正式章）。 */
  onSaveMergedDraft?: (draft: ChapterDraft, mergedContent: string) => void | Promise<void>
}

function DraftDiffBody({
  draft,
  existingContent,
  diffCount,
  diffViewMode,
  onChangeViewMode,
  onSaveMergedDraft,
}: {
  draft: ChapterDraft
  existingContent: string
  diffCount: number
  diffViewMode: "full" | "hunk"
  onChangeViewMode: (next: "full" | "hunk") => void
  onSaveMergedDraft?: (draft: ChapterDraft, mergedContent: string) => void | Promise<void>
}) {
  const { t } = useTranslation()
  return (
    <div className="flex min-h-0 flex-1 flex-col space-y-2" data-testid="draft-diff-body">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-muted-foreground" data-testid="draft-diff-count">
          {t("mainControl.draftDiffChangedLines", { count: diffCount })}
        </p>
        <div
          className="inline-flex rounded-md border border-border bg-background p-0.5 text-[0.6875rem]"
          role="tablist"
          aria-label={t("mainControl.draftDiffViewToggleAria")}
        >
          <button
            type="button"
            role="tab"
            aria-selected={diffViewMode === "full"}
            data-testid="draft-diff-tab-full"
            onClick={() => onChangeViewMode("full")}
            className={`rounded px-2 py-0.5 transition-colors ${diffViewMode === "full" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
          >
            {t("mainControl.draftDiffViewFull")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={diffViewMode === "hunk"}
            data-testid="draft-diff-tab-hunk"
            onClick={() => onChangeViewMode("hunk")}
            className={`rounded px-2 py-0.5 transition-colors ${diffViewMode === "hunk" ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:text-foreground"}`}
          >
            {t("mainControl.draftDiffViewHunk")}
          </button>
        </div>
      </div>
      {diffViewMode === "hunk" ? (
        <DraftHunkDiffPanel
          key={`${draft.id}:${existingContent.length}:${draft.content.length}`}
          original={existingContent}
          modified={draft.content}
          onSaveMergedDraft={onSaveMergedDraft ? (merged) => onSaveMergedDraft(draft, merged) : undefined}
        />
      ) : (
        <ProseDiffViewer
          original={existingContent}
          modified={draft.content}
          defaultLayout="unified"
          itemTestIdPrefix="draft-diff-line"
          className="min-h-0 flex-1"
        />
      )}
    </div>
  )
}

/**
 * 草稿正文预览与覆盖对比弹窗（P0-04 / R2-U02）。
 *
 * 仅从 `@/lib/novel` barrel 导入 `diffLines`（遵守 ESLint boundaries），
 * 支持「预览正文」、覆盖前「全文对比」与 Draft-first「逐块审阅 (Hunk Diff)」。
 */
export function DraftPreviewDiffDialog({
  open,
  onOpenChange,
  mode,
  draft,
  targetPath = null,
  existingContent = null,
  loading = false,
  error = null,
  onSaveMergedDraft,
}: DraftPreviewDiffDialogProps) {
  const { t } = useTranslation()
  const [diffViewMode, setDiffViewMode] = useState<"full" | "hunk">("full")

  const wordCount = useMemo(
    () => (draft ? draft.content.replace(/\s/g, "").length : 0),
    [draft],
  )

  const diffEntries = useMemo<LineDiffEntry[]>(() => {
    if (mode !== "diff" || !draft || existingContent === null || existingContent === undefined) {
      return []
    }
    return diffLines(existingContent, draft.content)
  }, [mode, draft, existingContent])

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="flex max-h-[85vh] sm:max-w-4xl flex-col"
        data-testid="draft-preview-diff-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === "preview"
              ? t("mainControl.draftPreviewTitle")
              : t("mainControl.draftDiffTitle")}
            {draft ? ` · ${draft.chapterName}` : ""}
          </DialogTitle>
          <DialogDescription>
            {draft ? t("mainControl.draftWords", { count: wordCount }) : ""}
            {mode === "diff" && targetPath ? ` · ${targetPath}` : ""}
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 overflow-y-auto rounded-md border bg-muted/20 p-3 text-xs">
          {!draft ? null : mode === "preview" ? (
            <div data-testid="draft-preview-body">
              <WikiReader body={draft.content} />
            </div>
          ) : loading ? (
            <div
              className="flex items-center justify-center gap-2 py-8 text-muted-foreground"
              data-testid="draft-diff-loading"
            >
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span>{t("common.loading")}</span>
            </div>
          ) : error ? (
            <div
              role="alert"
              data-testid="draft-diff-error"
              className="rounded border border-destructive/40 bg-destructive/10 p-2 text-destructive"
            >
              {error}
            </div>
          ) : existingContent === null || existingContent === undefined ? (
            <div className="space-y-2" data-testid="draft-diff-new-file">
              <p className="rounded border border-primary/30 bg-primary/5 px-2 py-1 text-primary">
                {t("mainControl.draftDiffNewFileHint")}
              </p>
              <WikiReader body={draft.content} />
            </div>
          ) : diffEntries.length === 0 ? (
            <p
              className="py-6 text-center text-muted-foreground"
              data-testid="draft-diff-no-changes"
            >
              {t("mainControl.draftDiffNoChanges")}
            </p>
          ) : (
            <DraftDiffBody
              draft={draft}
              existingContent={existingContent}
              diffCount={diffEntries.length}
              diffViewMode={diffViewMode}
              onChangeViewMode={setDiffViewMode}
              onSaveMergedDraft={onSaveMergedDraft}
            />
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t("common.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
