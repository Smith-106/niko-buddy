// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * story-branch-panel.tsx — 本地 CoW A/B 多分支剧情沙盒与确定性 PK 对比面板（Issue #132.1）。
 *
 * - 独立 React.lazy 面板，仅经 `@/lib/novel/branches` 公开子入口访问沙盒引擎；
 * - 零静态导入 `src/lib/novel/canon/**`，零网络请求，零硬编码中文与微像素字号；
 * - 内置 Myers Diff 确认与 SHA-256 CAS 校验流程，必须用户显式二次确认才可执行合流。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  FileDiff,
  GitBranch,
  GitMerge,
  Plus,
  RefreshCw,
  Scale,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { parseChapterNumber } from "@/lib/chapter-meta"
import type { DiffChange } from "@/lib/myers-diff"
import {
  archiveStoryBranch,
  compareStoryBranches,
  createStoryBranch,
  listStoryBranches,
  previewBranchPromoteDiff,
  promoteStoryBranchWithCas,
  type BranchPromoteDiffPreview,
  type PromoteStoryBranchResult,
  type StoryBranchComparisonResult,
  type StoryBranchFsDeps,
  type StoryBranchPkMetrics,
  type StoryBranchRecord,
  type StoryBranchStatus,
} from "@/lib/novel/branches"
import { toErrorMessage } from "@/lib/utils"

export interface StoryBranchPanelProps {
  projectPath: string
  defaultSourceChapterPath?: string
  defaultChapterNumber?: number
  defaultBranchContent?: string
  /** 宿主写入门禁钩子：将 CAS 合流包裹在 PreviewPanelWriteGate 与写入协调器内。 */
  runWithWriteGate?: (
    targetChapterPath: string,
    execute: () => Promise<PromoteStoryBranchResult>,
  ) => Promise<PromoteStoryBranchResult>
  onPromoted?: (result: PromoteStoryBranchResult) => void
  onClose?: () => void
  deps?: Partial<StoryBranchFsDeps>
  className?: string
}

interface DiffLineItem {
  kind: "same" | "remove" | "add"
  text: string
}

function flattenDiffLines(changes: readonly DiffChange[]): DiffLineItem[] {
  const out: DiffLineItem[] = []
  for (const change of changes) {
    const kind: DiffLineItem["kind"] =
      change.type === "delete" ? "remove" : change.type === "insert" ? "add" : "same"
    for (const line of change.text.split("\n")) {
      out.push({ kind, text: line })
    }
  }
  return out
}

function statusBadgeClass(status: StoryBranchStatus): string {
  if (status === "promoted") return "bg-success/15 text-success-foreground"
  if (status === "archived") return "bg-muted text-muted-foreground"
  return "bg-primary/15 text-primary"
}

function pacingLightClass(light: StoryBranchPkMetrics["pacingStatus"]): string {
  if (light === "green") return "text-success-foreground"
  if (light === "yellow") return "text-warning-foreground"
  return "text-destructive"
}

function formatSignedNumber(value: number, decimals = 0): string {
  const formatted = decimals > 0 ? value.toFixed(decimals) : String(value)
  return value > 0 ? `+${formatted}` : formatted
}

function BranchCreateForm({
  busy,
  name,
  sourcePath,
  content,
  onNameChange,
  onSourcePathChange,
  onContentChange,
  onSubmit,
}: {
  busy: boolean
  name: string
  sourcePath: string
  content: string
  onNameChange: (value: string) => void
  onSourcePathChange: (value: string) => void
  onContentChange: (value: string) => void
  onSubmit: () => void
}) {
  const { t } = useTranslation()
  const canCreate = !busy && name.trim().length > 0 && sourcePath.trim().length > 0
  return (
    <section
      data-testid="story-branch-create-section"
      className="space-y-2 rounded-md border border-border/70 bg-muted/20 p-3"
    >
      <div className="flex items-center gap-1.5 text-xs font-medium text-foreground">
        <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        <span>
          {t("novel.storyBranch.createHeading", { defaultValue: "Create Isolated CoW Branch" })}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label className="space-y-1 text-[0.6875rem] text-muted-foreground">
          <span>{t("novel.storyBranch.branchNameLabel", { defaultValue: "Branch Name" })}</span>
          <input
            type="text"
            data-testid="story-branch-name-input"
            value={name}
            onChange={(e) => onNameChange(e.target.value)}
            placeholder={t("novel.storyBranch.branchNamePlaceholder", {
              defaultValue: "e.g. Route A - Aggressive Reveal",
            })}
            className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
          />
        </label>
        <label className="space-y-1 text-[0.6875rem] text-muted-foreground">
          <span>
            {t("novel.storyBranch.sourceChapterLabel", { defaultValue: "Source Formal Chapter" })}
          </span>
          <input
            type="text"
            data-testid="story-branch-source-path-input"
            value={sourcePath}
            onChange={(e) => onSourcePathChange(e.target.value)}
            placeholder={t("novel.storyBranch.sourceChapterPlaceholder", {
              defaultValue: "e.g. QM/chapter-001.md",
            })}
            className="w-full rounded border border-border bg-background px-2 py-1 text-xs text-foreground"
          />
        </label>
      </div>
      <label className="block space-y-1 text-[0.6875rem] text-muted-foreground">
        <span>
          {t("novel.storyBranch.branchContentLabel", {
            defaultValue: "Branch Draft Override (leave blank to clone formal chapter)",
          })}
        </span>
        <textarea
          rows={3}
          data-testid="story-branch-content-input"
          value={content}
          onChange={(e) => onContentChange(e.target.value)}
          placeholder={t("novel.storyBranch.branchContentPlaceholder", {
            defaultValue: "Optional alternative branch prose...",
          })}
          className="w-full rounded border border-border bg-background px-2 py-1.5 text-xs text-foreground"
        />
      </label>
      <div className="flex justify-end">
        <Button
          type="button"
          size="sm"
          disabled={!canCreate}
          data-testid="story-branch-create-btn"
          onClick={onSubmit}
          className="h-7 gap-1 px-2.5 text-xs"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
          {t("novel.storyBranch.createButton", { defaultValue: "Create Branch" })}
        </Button>
      </div>
    </section>
  )
}

function BranchPkColumn({
  label,
  metrics,
  isWinner,
  testId,
}: {
  label: string
  metrics: StoryBranchPkMetrics
  isWinner: boolean
  testId: string
}) {
  const { t } = useTranslation()
  return (
    <div
      data-testid={testId}
      className="space-y-1.5 rounded border border-border/70 bg-background p-2.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="truncate font-semibold text-foreground">
          {label}: {metrics.branchName}
        </span>
        {isWinner ? (
          <span className="rounded bg-primary/15 px-1.5 py-0.5 text-[0.625rem] font-medium text-primary">
            {t("novel.storyBranch.pkWinnerBadge", { defaultValue: "Recommended" })}
          </span>
        ) : null}
      </div>
      <div className="grid grid-cols-2 gap-1.5 text-[0.6875rem] text-muted-foreground">
        <div>
          {t("novel.storyBranch.metricComposite", { defaultValue: "Composite Score" })}:{" "}
          <span className="font-mono font-semibold text-foreground">
            {metrics.compositeScore.toFixed(2)}
          </span>
        </div>
        <div>
          {t("novel.storyBranch.metricPacing", { defaultValue: "Pacing Status" })}:{" "}
          <span className={`font-semibold uppercase ${pacingLightClass(metrics.pacingStatus)}`}>
            {metrics.pacingStatus}
          </span>
        </div>
        <div>
          {t("novel.storyBranch.metricThrillMean", { defaultValue: "Thrill Mean" })}:{" "}
          <span className="font-mono text-foreground">{metrics.thrillMean.toFixed(3)}</span>
        </div>
        <div>
          {t("novel.storyBranch.metricThrillPeak", { defaultValue: "Thrill Peak" })}:{" "}
          <span className="font-mono text-foreground">{metrics.thrillPeak.toFixed(3)}</span>
        </div>
        <div>
          {t("novel.storyBranch.metricFuses", { defaultValue: "Tripped Fuses" })}:{" "}
          <span className="font-mono text-foreground">{metrics.trippedFuseCount}</span>
        </div>
        <div>
          {t("novel.storyBranch.metricChars", { defaultValue: "Characters" })}:{" "}
          <span className="font-mono text-foreground">{metrics.charCount}</span>
        </div>
      </div>
    </div>
  )
}

function BranchPkCompareSection({ comparison }: { comparison: StoryBranchComparisonResult | null }) {
  const { t } = useTranslation()
  if (!comparison) {
    return (
      <div
        data-testid="story-branch-pk-empty"
        className="rounded-md border border-dashed border-border/70 px-3 py-2 text-[0.6875rem] text-muted-foreground"
      >
        {t("novel.storyBranch.pkHint", {
          defaultValue: "Select Branch A and Branch B to run deterministic pacing and thrill PK comparison.",
        })}
      </div>
    )
  }

  return (
    <section
      data-testid="story-branch-pk-section"
      className="space-y-2 rounded-md border border-border/70 bg-muted/15 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
          <Scale className="h-3.5 w-3.5" aria-hidden="true" />
          {t("novel.storyBranch.pkHeading", { defaultValue: "Deterministic A/B PK Comparison" })}
        </span>
        <span
          data-testid="story-branch-pk-summary"
          className="font-mono text-[0.6875rem] text-muted-foreground"
        >
          {t("novel.storyBranch.pkDeltaSummary", {
            scoreDelta: formatSignedNumber(comparison.deltas.compositeScoreDelta, 2),
            charDelta: formatSignedNumber(comparison.deltas.charCountDelta),
            defaultValue: "Score Delta {{scoreDelta}} | Char Delta {{charDelta}}",
          })}
        </span>
      </div>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <BranchPkColumn
          label="A"
          metrics={comparison.left}
          isWinner={comparison.winner === "left"}
          testId="story-branch-pk-left"
        />
        <BranchPkColumn
          label="B"
          metrics={comparison.right}
          isWinner={comparison.winner === "right"}
          testId="story-branch-pk-right"
        />
      </div>
    </section>
  )
}

function BranchDiffLinesView({ diffLines }: { diffLines: readonly DiffLineItem[] }) {
  const { t } = useTranslation()
  return (
    <pre
      data-testid="story-branch-diff-viewer"
      className="max-h-52 overflow-auto rounded border border-border bg-muted/20 p-2 font-mono text-[0.6875rem] leading-5"
    >
      {diffLines.length === 0 ? (
        <div className="text-muted-foreground">
          {t("novel.storyBranch.diffNoChanges", { defaultValue: "No differences detected." })}
        </div>
      ) : (
        diffLines.map((line, index) => (
          <div
            key={`${line.kind}-${index}`}
            className={
              line.kind === "remove"
                ? "bg-destructive/15 px-1 text-destructive"
                : line.kind === "add"
                  ? "bg-success/15 px-1 text-success-foreground"
                  : "px-1 text-muted-foreground"
            }
          >
            <span className="mr-2 select-none font-bold">
              {line.kind === "remove" ? "-" : line.kind === "add" ? "+" : " "}
            </span>
            <span>{line.text}</span>
          </div>
        ))
      )}
    </pre>
  )
}

function BranchPromoteDiffDialog({
  preview,
  busy,
  confirmed,
  onConfirmedChange,
  onConfirmPromote,
  onCancel,
}: {
  preview: BranchPromoteDiffPreview
  busy: boolean
  confirmed: boolean
  onConfirmedChange: (checked: boolean) => void
  onConfirmPromote: () => void
  onCancel: () => void
}) {
  const { t } = useTranslation()
  const diffLines = useMemo(() => flattenDiffLines(preview.changes), [preview.changes])

  return (
    <section
      role="region"
      aria-label={t("novel.storyBranch.promoteDialogTitle", {
        defaultValue: "Diff Preview and CAS Promote Confirmation",
      })}
      data-testid="story-branch-promote-dialog"
      className="space-y-2.5 rounded-md border border-primary/40 bg-background p-3 shadow-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-0.5">
          <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
            <FileDiff className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
            <span>
              {t("novel.storyBranch.promoteDialogTitle", {
                defaultValue: "Diff Preview and CAS Promote Confirmation",
              })}
            </span>
          </div>
          <div className="truncate font-mono text-[0.6875rem] text-muted-foreground">
            {preview.branchName} -&gt; {preview.targetChapterPath}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-6 w-6 p-0"
          data-testid="story-branch-promote-cancel-btn"
          aria-label={t("novel.storyBranch.cancel", { defaultValue: "Cancel" })}
          onClick={onCancel}
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </Button>
      </div>

      <div
        data-testid="story-branch-cas-status"
        className={`flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[0.6875rem] ${
          preview.casMatch
            ? "border-success/40 bg-success/10 text-success-foreground"
            : "border-destructive/40 bg-destructive/10 text-destructive"
        }`}
      >
        <span className="inline-flex items-center gap-1 font-medium">
          {preview.casMatch ? (
            <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
          ) : (
            <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
          )}
          {preview.casMatch
            ? t("novel.storyBranch.casMatchLabel", {
                defaultValue: "Base Snapshot SHA-256 CAS Verified",
              })
            : t("novel.storyBranch.casMismatchLabel", {
                defaultValue: "CAS Mismatch: Formal chapter changed since branch fork",
              })}
        </span>
        <span className="font-mono text-[0.625rem]">
          +{preview.addedLines} / -{preview.removedLines}
        </span>
      </div>

      <BranchDiffLinesView diffLines={diffLines} />

      <label className="flex items-start gap-2 text-xs text-foreground">
        <input
          type="checkbox"
          data-testid="story-branch-confirm-checkbox"
          checked={confirmed}
          disabled={busy || !preview.canPromote}
          onChange={(e) => onConfirmedChange(e.target.checked)}
          className="mt-0.5"
        />
        <span className="text-[0.6875rem]">
          {t("novel.storyBranch.confirmCheckboxLabel", {
            defaultValue:
              "I have reviewed the Diff above and explicitly confirm overwriting the formal chapter with CAS verification.",
          })}
        </span>
      </label>

      <div className="flex items-center justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={onCancel}
          className="h-7 px-2.5 text-xs"
        >
          {t("novel.storyBranch.cancel", { defaultValue: "Cancel" })}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || !confirmed || !preview.canPromote}
          data-testid="story-branch-confirm-promote-btn"
          onClick={onConfirmPromote}
          className="h-7 gap-1 px-2.5 text-xs"
        >
          <GitMerge className="h-3.5 w-3.5" aria-hidden="true" />
          {t("novel.storyBranch.confirmPromoteButton", {
            defaultValue: "Confirm CAS Promote",
          })}
        </Button>
      </div>
    </section>
  )
}

function BranchListRow({
  record,
  isLeft,
  isRight,
  busy,
  onSelectLeft,
  onSelectRight,
  onPreviewPromote,
  onArchive,
}: {
  record: StoryBranchRecord
  isLeft: boolean
  isRight: boolean
  busy: boolean
  onSelectLeft: () => void
  onSelectRight: () => void
  onPreviewPromote: () => void
  onArchive: () => void
}) {
  const { t } = useTranslation()
  const { meta } = record
  const isArchived = meta.status === "archived"
  const canPromoteStatus = meta.status === "active"
  return (
    <li
      data-testid={`story-branch-item-${meta.id}`}
      className="space-y-1.5 rounded border border-border/70 bg-background px-2.5 py-2 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate font-semibold text-foreground">{meta.name}</span>
            <span
              data-testid={`story-branch-status-${meta.id}`}
              className={`rounded px-1.5 py-0.5 text-[0.625rem] font-medium uppercase ${statusBadgeClass(meta.status)}`}
            >
              {meta.status}
            </span>
          </div>
          <div className="mt-0.5 truncate font-mono text-[0.625rem] text-muted-foreground">
            {meta.sourceChapterPath} | CAS:{meta.baseSnapshotHash.slice(0, 8)}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            variant={isLeft ? "default" : "outline"}
            size="sm"
            data-testid={`story-branch-select-left-${meta.id}`}
            onClick={onSelectLeft}
            className="h-6 px-2 text-[0.625rem]"
          >
            {t("novel.storyBranch.selectA", { defaultValue: "PK A" })}
          </Button>
          <Button
            type="button"
            variant={isRight ? "default" : "outline"}
            size="sm"
            data-testid={`story-branch-select-right-${meta.id}`}
            onClick={onSelectRight}
            className="h-6 px-2 text-[0.625rem]"
          >
            {t("novel.storyBranch.selectB", { defaultValue: "PK B" })}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy || !canPromoteStatus}
            data-testid={`story-branch-preview-promote-${meta.id}`}
            onClick={onPreviewPromote}
            className="h-6 gap-1 px-2 text-[0.625rem]"
          >
            <FileDiff className="h-3 w-3" aria-hidden="true" />
            {t("novel.storyBranch.previewPromote", { defaultValue: "Diff & Promote" })}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy || isArchived}
            data-testid={`story-branch-archive-${meta.id}`}
            onClick={onArchive}
            className="h-6 gap-1 px-2 text-[0.625rem] text-muted-foreground"
          >
            <Archive className="h-3 w-3" aria-hidden="true" />
            {t("novel.storyBranch.archiveButton", { defaultValue: "Archive" })}
          </Button>
        </div>
      </div>
    </li>
  )
}

function BranchListSection({
  visibleBranches,
  leftId,
  rightId,
  busy,
  showArchived,
  onShowArchivedChange,
  onSelectLeft,
  onSelectRight,
  onPreviewPromote,
  onArchive,
}: {
  visibleBranches: readonly StoryBranchRecord[]
  leftId: string | null
  rightId: string | null
  busy: boolean
  showArchived: boolean
  onShowArchivedChange: (checked: boolean) => void
  onSelectLeft: (id: string) => void
  onSelectRight: (id: string) => void
  onPreviewPromote: (id: string) => void
  onArchive: (id: string) => void
}) {
  const { t } = useTranslation()
  return (
    <section className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <span className="font-medium text-foreground">
          {t("novel.storyBranch.listHeading", {
            count: visibleBranches.length,
            defaultValue: "Branches ({{count}})",
          })}
        </span>
        <label className="inline-flex items-center gap-1.5 text-[0.6875rem] text-muted-foreground">
          <input
            type="checkbox"
            data-testid="story-branch-show-archived-toggle"
            checked={showArchived}
            onChange={(e) => onShowArchivedChange(e.target.checked)}
          />
          {t("novel.storyBranch.showArchived", { defaultValue: "Show Archived" })}
        </label>
      </div>

      {visibleBranches.length === 0 ? (
        <div
          data-testid="story-branch-empty"
          className="rounded border border-dashed border-border/70 px-3 py-4 text-center text-xs text-muted-foreground"
        >
          {t("novel.storyBranch.emptyState", {
            defaultValue: "No branches yet. Create an isolated branch above to test alternate plots.",
          })}
        </div>
      ) : (
        <ul data-testid="story-branch-list" className="space-y-1.5">
          {visibleBranches.map((record) => (
            <BranchListRow
              key={record.meta.id}
              record={record}
              isLeft={leftId === record.meta.id}
              isRight={rightId === record.meta.id}
              busy={busy}
              onSelectLeft={() => onSelectLeft(record.meta.id)}
              onSelectRight={() => onSelectRight(record.meta.id)}
              onPreviewPromote={() => onPreviewPromote(record.meta.id)}
              onArchive={() => onArchive(record.meta.id)}
            />
          ))}
        </ul>
      )}
    </section>
  )
}

function BranchPanelHeader({
  loading,
  busy,
  onRefresh,
  onClose,
}: {
  loading: boolean
  busy: boolean
  onRefresh: () => void
  onClose?: () => void
}) {
  const { t } = useTranslation()
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="min-w-0">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold text-foreground">
          <GitBranch className="h-4 w-4 text-primary" aria-hidden="true" />
          {t("novel.storyBranch.title", { defaultValue: "A/B Story Branch Sandbox" })}
        </h2>
        <p className="mt-0.5 text-[0.6875rem] text-muted-foreground">
          {t("novel.storyBranch.subtitle", {
            defaultValue:
              "Isolated CoW branches under .novel/branches/ with deterministic PK and CAS-guarded merge.",
          })}
        </p>
      </div>
      <div className="flex items-center gap-1.5">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={loading || busy}
          data-testid="story-branch-refresh-btn"
          onClick={onRefresh}
          className="h-7 gap-1 px-2 text-xs"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t("novel.storyBranch.refresh", { defaultValue: "Refresh" })}
        </Button>
        {onClose ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="story-branch-close-btn"
            aria-label={t("novel.storyBranch.close", { defaultValue: "Close" })}
            onClick={onClose}
            className="h-7 w-7 p-0"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        ) : null}
      </div>
    </div>
  )
}

interface BranchActionSharedDeps {
  projectPath: string
  deps?: Partial<StoryBranchFsDeps>
  mountedRef: React.MutableRefObject<boolean>
  reloadBranches: () => Promise<void>
  setBusy: (busy: boolean) => void
  setErrorMessage: (msg: string | null) => void
  setNoticeMessage: (msg: string | null) => void
}

function useBranchPromoteWorkflow(
  params: BranchActionSharedDeps & {
    defaultSourceChapterPath: string
    runWithWriteGate?: StoryBranchPanelProps["runWithWriteGate"]
    onPromoted?: (result: PromoteStoryBranchResult) => void
  },
) {
  const {
    projectPath,
    defaultSourceChapterPath,
    deps,
    runWithWriteGate,
    onPromoted,
    reloadBranches,
    mountedRef,
    setBusy,
    setErrorMessage,
    setNoticeMessage,
  } = params
  const { t } = useTranslation()
  const [promotePreview, setPromotePreview] = useState<BranchPromoteDiffPreview | null>(null)
  const [promoteConfirmed, setPromoteConfirmed] = useState(false)
  const previewSeqRef = useRef(0)
  const promoteSeqRef = useRef(0)

  const clearPreview = useCallback(() => {
    previewSeqRef.current += 1
    promoteSeqRef.current += 1
    setPromotePreview(null)
    setPromoteConfirmed(false)
  }, [])

  // 项目或默认源章节变化时立刻取消在途预览/合并并清空确认态，防止跨书/跨章误合流
  useEffect(() => {
    previewSeqRef.current += 1
    promoteSeqRef.current += 1
    setPromotePreview(null)
    setPromoteConfirmed(false)
    setErrorMessage(null)
    setNoticeMessage(null)
  }, [projectPath, defaultSourceChapterPath, setErrorMessage, setNoticeMessage])

  const openPromotePreview = useCallback(
    async (branchId: string) => {
      const seq = ++previewSeqRef.current
      setBusy(true)
      setErrorMessage(null)
      setNoticeMessage(null)
      setPromoteConfirmed(false)
      try {
        const preview = await previewBranchPromoteDiff({ projectPath, branchId, deps })
        if (!mountedRef.current || previewSeqRef.current !== seq) return
        setPromotePreview(preview)
      } catch (err) {
        console.warn("[StoryBranchPanel] Failed to preview promote diff:", toErrorMessage(err))
        if (!mountedRef.current || previewSeqRef.current !== seq) return
        setErrorMessage(toErrorMessage(err))
      } finally {
        if (mountedRef.current && previewSeqRef.current === seq) {
          setBusy(false)
        }
      }
    },
    [deps, mountedRef, projectPath, setBusy, setErrorMessage, setNoticeMessage],
  )

  const confirmPromote = useCallback(async () => {
    if (!promotePreview || !promoteConfirmed) return
    const seq = ++promoteSeqRef.current
    const targetPreview = promotePreview
    setBusy(true)
    setErrorMessage(null)
    setNoticeMessage(null)
    try {
      const executeCas = () =>
        promoteStoryBranchWithCas({
          projectPath,
          branchId: targetPreview.branchId,
          confirmed: true,
          expectedBaseSnapshotHash: targetPreview.baseSnapshotHash,
          deps,
        })
      const result = runWithWriteGate
        ? await runWithWriteGate(targetPreview.targetChapterPath, executeCas)
        : await executeCas()
      if (!mountedRef.current || promoteSeqRef.current !== seq) return
      if (!result.ok) {
        setErrorMessage(
          result.reason ??
            t("novel.storyBranch.promoteBlocked", {
              defaultValue: "Branch promotion blocked by safety check.",
            }),
        )
        return
      }
      setPromotePreview(null)
      setPromoteConfirmed(false)
      setNoticeMessage(
        t("novel.storyBranch.promotedNotice", {
          target: result.targetChapterPath ?? targetPreview.targetChapterPath,
          defaultValue: "Branch promoted to {{target}} after CAS verification.",
        }),
      )
      onPromoted?.(result)
      await reloadBranches()
    } catch (err) {
      console.warn("[StoryBranchPanel] Failed to promote branch:", toErrorMessage(err))
      if (!mountedRef.current || promoteSeqRef.current !== seq) return
      setErrorMessage(toErrorMessage(err))
    } finally {
      if (mountedRef.current && promoteSeqRef.current === seq) setBusy(false)
    }
  }, [deps, mountedRef, onPromoted, projectPath, promoteConfirmed, promotePreview, reloadBranches, runWithWriteGate, setBusy, setErrorMessage, setNoticeMessage, t])

  return { promotePreview, promoteConfirmed, setPromoteConfirmed, clearPreview, openPromotePreview, confirmPromote }
}

function resolveChapterNumberForSourcePath(
  sourcePath: string,
  defaultSourceChapterPath: string,
  defaultChapterNumber?: number,
): number | undefined {
  const normSource = sourcePath.trim().replace(/\\/g, "/")
  const normDefault = defaultSourceChapterPath.trim().replace(/\\/g, "/")
  if (normSource && normSource === normDefault) {
    return defaultChapterNumber
  }
  const fileName = normSource.slice(normSource.lastIndexOf("/") + 1)
  const parsed = parseChapterNumber(fileName)
  if (parsed !== null && Number.isInteger(parsed) && parsed > 0) {
    return parsed
  }
  return undefined
}

function useStoryBranchMutations(
  params: BranchActionSharedDeps & {
    defaultSourceChapterPath: string
    defaultChapterNumber?: number
    projectEpochRef: React.MutableRefObject<number>
    promotePreviewBranchId: string | undefined
    clearPreview: () => void
  },
) {
  const {
    projectPath,
    defaultSourceChapterPath,
    defaultChapterNumber,
    deps,
    mountedRef,
    projectEpochRef,
    promotePreviewBranchId,
    clearPreview,
    reloadBranches,
    setBusy,
    setErrorMessage,
    setNoticeMessage,
  } = params
  const { t } = useTranslation()

  const createBranch = useCallback(
    async (name: string, sourcePath: string, content: string): Promise<boolean> => {
      const epoch = projectEpochRef.current
      setBusy(true)
      setErrorMessage(null)
      setNoticeMessage(null)
      try {
        const chapterNumber = resolveChapterNumberForSourcePath(
          sourcePath,
          defaultSourceChapterPath,
          defaultChapterNumber,
        )
        const created = await createStoryBranch({
          projectPath,
          name,
          sourceChapterPath: sourcePath,
          ...(chapterNumber !== undefined ? { chapterNumber } : {}),
          ...(content.length > 0 ? { branchContent: content } : {}),
          deps,
        })
        if (!mountedRef.current || projectEpochRef.current !== epoch) return false
        setNoticeMessage(
          t("novel.storyBranch.createdNotice", {
            name: created.meta.name,
            defaultValue: "Created isolated branch {{name}}.",
          }),
        )
        await reloadBranches()
        return true
      } catch (err) {
        console.warn("[StoryBranchPanel] Failed to create branch:", toErrorMessage(err))
        if (!mountedRef.current || projectEpochRef.current !== epoch) return false
        setErrorMessage(toErrorMessage(err))
        return false
      } finally {
        if (mountedRef.current && projectEpochRef.current === epoch) setBusy(false)
      }
    },
    [defaultChapterNumber, defaultSourceChapterPath, deps, mountedRef, projectEpochRef, projectPath, reloadBranches, setBusy, setErrorMessage, setNoticeMessage, t],
  )

  const archiveBranch = useCallback(
    async (branchId: string) => {
      const epoch = projectEpochRef.current
      setBusy(true)
      setErrorMessage(null)
      setNoticeMessage(null)
      try {
        const archived = await archiveStoryBranch({ projectPath, branchId, deps })
        if (!mountedRef.current || projectEpochRef.current !== epoch) return
        if (promotePreviewBranchId === branchId) clearPreview()
        setNoticeMessage(
          t("novel.storyBranch.archivedNotice", {
            name: archived.meta.name,
            defaultValue: "Archived branch {{name}} (files preserved).",
          }),
        )
        await reloadBranches()
      } catch (err) {
        console.warn("[StoryBranchPanel] Failed to archive branch:", toErrorMessage(err))
        if (!mountedRef.current || projectEpochRef.current !== epoch) return
        setErrorMessage(toErrorMessage(err))
      } finally {
        if (mountedRef.current && projectEpochRef.current === epoch) setBusy(false)
      }
    },
    [clearPreview, deps, mountedRef, projectEpochRef, projectPath, promotePreviewBranchId, reloadBranches, setBusy, setErrorMessage, setNoticeMessage, t],
  )

  return { createBranch, archiveBranch }
}

function useStoryBranchPanelActions({
  projectPath,
  defaultSourceChapterPath,
  defaultChapterNumber,
  deps,
  runWithWriteGate,
  onPromoted,
}: Pick<
  StoryBranchPanelProps,
  "projectPath" | "defaultChapterNumber" | "deps" | "runWithWriteGate" | "onPromoted"
> & {
  defaultSourceChapterPath: string
}) {
  const mountedRef = useRef(true)
  const reloadSeqRef = useRef(0)
  const projectEpochRef = useRef(0)
  const [branches, setBranches] = useState<StoryBranchRecord[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null)
  const [pkPair, setPkPair] = useState<{ left: string | null; right: string | null }>({
    left: null,
    right: null,
  })

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    projectEpochRef.current += 1
    setBusy(false)
  }, [projectPath])

  const setLeftId = useCallback((id: string | null) => {
    setPkPair((prev) => ({ ...prev, left: id }))
  }, [])
  const setRightId = useCallback((id: string | null) => {
    setPkPair((prev) => ({ ...prev, right: id }))
  }, [])

  const reloadBranches = useCallback(async () => {
    const seq = ++reloadSeqRef.current
    const trimmed = projectPath.trim()
    if (!trimmed) {
      setBranches([])
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const items = await listStoryBranches(trimmed, { includeArchived: true, deps })
      if (!mountedRef.current || reloadSeqRef.current !== seq) return
      setBranches(items)
      setPkPair((prev) => {
        const hasLeft = prev.left !== null && items.some((i) => i.meta.id === prev.left)
        const nextLeft = hasLeft ? prev.left : items[0]?.meta.id ?? null
        const hasRight =
          prev.right !== null &&
          prev.right !== nextLeft &&
          items.some((i) => i.meta.id === prev.right)
        const nextRight = hasRight
          ? prev.right
          : items.find((i) => i.meta.id !== nextLeft)?.meta.id ?? null
        return { left: nextLeft, right: nextRight }
      })
    } catch (err) {
      console.warn("[StoryBranchPanel] Failed to list story branches:", toErrorMessage(err))
      if (!mountedRef.current || reloadSeqRef.current !== seq) return
      setErrorMessage(toErrorMessage(err))
    } finally {
      if (mountedRef.current && reloadSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [deps, projectPath])

  useEffect(() => {
    void reloadBranches()
  }, [reloadBranches])

  const promote = useBranchPromoteWorkflow({
    projectPath,
    defaultSourceChapterPath,
    deps,
    runWithWriteGate,
    onPromoted,
    reloadBranches,
    mountedRef,
    setBusy,
    setErrorMessage,
    setNoticeMessage,
  })

  const { createBranch, archiveBranch } = useStoryBranchMutations({
    projectPath,
    defaultSourceChapterPath,
    defaultChapterNumber,
    deps,
    mountedRef,
    projectEpochRef,
    promotePreviewBranchId: promote.promotePreview?.branchId,
    clearPreview: promote.clearPreview,
    reloadBranches,
    setBusy,
    setErrorMessage,
    setNoticeMessage,
  })

  return {
    branches,
    loading,
    busy,
    errorMessage,
    noticeMessage,
    leftId: pkPair.left,
    rightId: pkPair.right,
    ...promote,
    setLeftId,
    setRightId,
    reloadBranches,
    createBranch,
    archiveBranch,
  }
}

export function StoryBranchPanel({
  projectPath,
  defaultSourceChapterPath = "",
  defaultChapterNumber,
  defaultBranchContent = "",
  runWithWriteGate,
  onPromoted,
  onClose,
  deps,
  className,
}: StoryBranchPanelProps) {
  const [showArchived, setShowArchived] = useState(false)
  const [newName, setNewName] = useState("")
  const [sourcePath, setSourcePath] = useState(defaultSourceChapterPath)
  const [newContent, setNewContent] = useState(defaultBranchContent)

  useEffect(() => {
    setSourcePath(defaultSourceChapterPath)
    setNewName("")
    setNewContent(defaultBranchContent)
  }, [projectPath, defaultSourceChapterPath, defaultBranchContent])

  const state = useStoryBranchPanelActions({
    projectPath,
    defaultSourceChapterPath,
    defaultChapterNumber,
    deps,
    runWithWriteGate,
    onPromoted,
  })

  const visibleBranches = useMemo(
    () => (showArchived ? state.branches : state.branches.filter((b) => b.meta.status !== "archived")),
    [showArchived, state.branches],
  )

  const comparison = useMemo(() => {
    if (!state.leftId || !state.rightId || state.leftId === state.rightId) return null
    const left = state.branches.find((b) => b.meta.id === state.leftId)
    const right = state.branches.find((b) => b.meta.id === state.rightId)
    if (!left || !right) return null
    return compareStoryBranches(left, right)
  }, [state.branches, state.leftId, state.rightId])

  const handleCreateSubmit = useCallback(async () => {
    const ok = await state.createBranch(newName, sourcePath, newContent)
    if (ok) {
      setNewName("")
      setNewContent("")
    }
  }, [newContent, newName, sourcePath, state])

  return (
    <div
      data-testid="story-branch-panel"
      className={`space-y-3 rounded-lg border border-border bg-card p-3.5 text-foreground ${className ?? ""}`}
    >
      <BranchPanelHeader
        loading={state.loading}
        busy={state.busy}
        onRefresh={() => void state.reloadBranches()}
        onClose={onClose}
      />

      {state.errorMessage ? (
        <div
          role="alert"
          data-testid="story-branch-error"
          className="rounded border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive"
        >
          {state.errorMessage}
        </div>
      ) : null}

      {state.noticeMessage ? (
        <div
          role="status"
          data-testid="story-branch-notice"
          className="rounded border border-success/40 bg-success/10 px-2.5 py-1.5 text-xs text-success-foreground"
        >
          {state.noticeMessage}
        </div>
      ) : null}

      <BranchCreateForm
        busy={state.busy}
        name={newName}
        sourcePath={sourcePath}
        content={newContent}
        onNameChange={setNewName}
        onSourcePathChange={setSourcePath}
        onContentChange={setNewContent}
        onSubmit={() => void handleCreateSubmit()}
      />

      {state.promotePreview ? (
        <BranchPromoteDiffDialog
          preview={state.promotePreview}
          busy={state.busy}
          confirmed={state.promoteConfirmed}
          onConfirmedChange={state.setPromoteConfirmed}
          onConfirmPromote={() => void state.confirmPromote()}
          onCancel={state.clearPreview}
        />
      ) : null}

      <BranchPkCompareSection comparison={comparison} />

      <BranchListSection
        visibleBranches={visibleBranches}
        leftId={state.leftId}
        rightId={state.rightId}
        busy={state.busy}
        showArchived={showArchived}
        onShowArchivedChange={setShowArchived}
        onSelectLeft={state.setLeftId}
        onSelectRight={state.setRightId}
        onPreviewPromote={(id) => void state.openPromotePreview(id)}
        onArchive={(id) => void state.archiveBranch(id)}
      />
    </div>
  )
}
