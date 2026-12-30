// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { useTranslation } from "react-i18next"
import { BookOpenCheck, Settings2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import type { AcceptDraftIngestStatus } from "@/lib/novel/pipeline"
import { cn } from "@/lib/utils"

export interface ChapterDraftIngestGuidanceProps {
  /**
   * 采纳回填状态：仅 `"skipped-no-model"` 时渲染引导，其余所有状态一律返回 `null`。
   */
  readonly ingestStatus?: AcceptDraftIngestStatus | (string & {}) | null
  /** 跳转到「设置 → 小说」配置提取模型；未提供时不渲染对应按钮。 */
  readonly onOpenExtractSettings?: () => void
  /** 打开手动快照回填面板；未提供时不渲染对应按钮。 */
  readonly onOpenSnapshotIngest?: () => void
  readonly className?: string
}

/**
 * 章节草稿采纳后因「未配置提取模型（skipped-no-model）」跳过记忆回填时的内联恢复引导。
 */
export function ChapterDraftIngestGuidance({
  ingestStatus,
  onOpenExtractSettings,
  onOpenSnapshotIngest,
  className,
}: ChapterDraftIngestGuidanceProps) {
  const { t } = useTranslation()

  if (ingestStatus !== "skipped-no-model") {
    return null
  }

  const hasActions = Boolean(onOpenExtractSettings || onOpenSnapshotIngest)

  return (
    <div
      id="chapter-draft-ingest-guidance"
      data-testid="chapter-draft-ingest-guidance"
      role="region"
      aria-label={t("workspace.draftDock.ingestGuidanceRegionLabel")}
      className={cn(
        "mt-1.5 space-y-1.5 rounded border border-warning/40 bg-warning/10 p-2 text-xs text-warning-foreground",
        className,
      )}
    >
      <p data-testid="chapter-draft-ingest-guidance-message">
        {t("workspace.draftDock.ingestGuidanceNoModelTitle")}
      </p>
      {hasActions ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {onOpenExtractSettings ? (
            <Button
              id="chapter-draft-open-extract-settings"
              data-testid="chapter-draft-open-extract-settings"
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1 border-warning/40 bg-background/80 px-2 text-xs text-foreground hover:bg-background"
              onClick={onOpenExtractSettings}
            >
              <Settings2 className="h-3 w-3 shrink-0" aria-hidden="true" />
              {t("workspace.draftDock.ingestGuidanceOpenExtractSettings")}
            </Button>
          ) : null}
          {onOpenSnapshotIngest ? (
            <Button
              id="chapter-draft-open-snapshot-ingest"
              data-testid="chapter-draft-open-snapshot-ingest"
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1 border-warning/40 bg-background/80 px-2 text-xs text-foreground hover:bg-background"
              onClick={onOpenSnapshotIngest}
            >
              <BookOpenCheck className="h-3 w-3 shrink-0" aria-hidden="true" />
              {t("workspace.draftDock.ingestGuidanceOpenSnapshotIngest")}
            </Button>
          ) : null}
        </div>
      ) : (
        <p
          data-testid="chapter-draft-ingest-guidance-fallback"
          className="text-[0.6875rem] text-muted-foreground"
        >
          {t("workspace.draftDock.ingestGuidanceNoModelDegraded")}
        </p>
      )}
    </div>
  )
}
