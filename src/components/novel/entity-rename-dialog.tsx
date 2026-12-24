// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

"use client"

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { AlertTriangle, CheckCircle2, FileText, Loader2, Replace, Search } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import {
  applyEntityRenameBundle,
  buildEntityRenamePreview,
  type EntityRenamePreviewBundle,
  type FileRenamePreview,
  type RenameFileTarget,
  type RenameTargetFileKind,
} from "@/lib/novel/memory"
import {
  formatOperationError,
  resolveOperationErrorGuidance,
  type OperationErrorGuidance,
} from "@/lib/format-operation-error"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

export interface EntityRenameApplySummary {
  readonly oldName: string
  readonly newName: string
  readonly updatedFiles: readonly string[]
  readonly skippedCount: number
  readonly conflicts: readonly string[]
  readonly totalMatches: number
}

export interface EntityRenameDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  projectPath: string
  initialOldName: string
  onRenamed?: (result: EntityRenameApplySummary) => void
}

interface CandidatePath {
  readonly path: string
  readonly kind: RenameTargetFileKind
}

interface RenameErrorState {
  readonly message: string
  readonly guidance: OperationErrorGuidance | null
}

const MAX_SCAN_DEPTH = 4
const MAX_SCAN_FILES = 200
const MAX_FILE_CHARS = 500_000
const MAX_HUNKS_PER_FILE_PREVIEW = 8

const SKIP_DIR_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "target",
  "dist",
  ".qm-drafts",
  ".niko-buddy",
  "backups",
  "legacy-conflicts",
])

const SKIP_NOVEL_SUBDIRS = new Set([
  "telemetry",
  "metrics",
  "staging",
  "drafts",
  "snapshots",
  "eval",
  "cache",
])

const SKIP_FILE_BASENAMES = new Set([
  "status.json",
  "projection-status.json",
  "project.json",
  "package.json",
  "package-lock.json",
  "tsconfig.json",
])

function toRelativeDisplayPath(fullPath: string, normalizedRoot: string): string {
  const norm = normalizePath(fullPath)
  const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`
  return norm.startsWith(prefix) ? norm.slice(prefix.length) : norm
}

function isExcludedRelPath(relPath: string): boolean {
  const segments = relPath.toLowerCase().split("/").filter(Boolean)
  if (segments.length === 0) return true
  if (segments.some((seg) => SKIP_DIR_SEGMENTS.has(seg))) return true
  if (segments[0] === ".novel" && segments.length > 1 && SKIP_NOVEL_SUBDIRS.has(segments[1]!)) {
    return true
  }
  const base = segments[segments.length - 1]!
  return SKIP_FILE_BASENAMES.has(base)
}

function classifyRenameTarget(relPath: string): RenameTargetFileKind | null {
  if (isExcludedRelPath(relPath)) return null
  const lower = relPath.toLowerCase()
  if (lower.endsWith(".json")) return "structured_json"
  if (!lower.endsWith(".md")) return null
  const base = lower.split("/").pop() ?? ""
  if (
    lower.includes("/chapters/")
    || lower.startsWith("chapters/")
    || /^(?:ch[-_]?\d+|第\d+章)/i.test(base)
  ) {
    return "chapter"
  }
  return "entity"
}

function collectCandidatePaths(
  nodes: readonly FileNode[],
  normalizedRoot: string,
): { candidates: CandidatePath[]; truncated: boolean } {
  const candidates: CandidatePath[] = []
  let truncated = false
  const stack: FileNode[] = [...nodes].reverse()

  while (stack.length > 0) {
    const node = stack.pop()!
    const normPath = normalizePath(node.path)
    const relPath = toRelativeDisplayPath(normPath, normalizedRoot)
    if (isExcludedRelPath(relPath)) continue

    if (node.is_dir) {
      const children = node.children ?? []
      for (let i = children.length - 1; i >= 0; i -= 1) {
        stack.push(children[i]!)
      }
      continue
    }

    const kind = classifyRenameTarget(relPath)
    if (!kind) continue
    if (candidates.length >= MAX_SCAN_FILES) {
      truncated = true
      break
    }
    candidates.push({ path: normPath, kind })
  }

  return { candidates, truncated }
}

async function readRenameTargets(
  candidates: readonly CandidatePath[],
): Promise<{ targets: RenameFileTarget[]; skippedCount: number }> {
  const targets: RenameFileTarget[] = []
  let skippedCount = 0

  for (const candidate of candidates) {
    try {
      const content = await readFile(candidate.path)
      if (content.length > MAX_FILE_CHARS) {
        skippedCount += 1
        continue
      }
      targets.push({ path: candidate.path, content, kind: candidate.kind })
    } catch (err) {
      skippedCount += 1
      logger.warn("EntityRenameDialog", "skip unreadable file during rename preview scan", {
        path: candidate.path,
        error: toErrorMessage(err),
      })
    }
  }

  return { targets, skippedCount }
}

async function writeSingleRenameTarget(
  path: string,
  afterContent: string,
  expectedContent: string | null | undefined,
  normalizedRoot: string,
): Promise<{ status: "updated" | "conflict" | "read_failed"; displayPath: string }> {
  const displayPath = toRelativeDisplayPath(path, normalizedRoot)
  let currentContent: string
  try {
    currentContent = await readFile(path)
  } catch (err) {
    logger.warn("EntityRenameDialog", "skip file that could not be verified before rename write", {
      path,
      error: toErrorMessage(err),
    })
    return { status: "read_failed", displayPath }
  }

  if (expectedContent !== undefined && expectedContent !== null && currentContent !== expectedContent) {
    logger.warn("EntityRenameDialog", "skip externally modified file during cascade rename", {
      path,
    })
    return { status: "conflict", displayPath }
  }

  try {
    await writeFileAtomic(path, afterContent)
    return { status: "updated", displayPath }
  } catch (err) {
    logger.warn("EntityRenameDialog", "atomic write failed during cascade rename", {
      path,
      error: toErrorMessage(err),
    })
    return { status: "conflict", displayPath }
  }
}

async function applyPreviewWithAtomicWrites(
  preview: EntityRenamePreviewBundle,
  normalizedRoot: string,
  scanSkippedCount: number,
): Promise<EntityRenameApplySummary> {
  const updatedFiles: string[] = []
  const conflicts: string[] = []
  let writeSkippedCount = 0

  await applyEntityRenameBundle(preview, {
    confirmedByAuthor: true,
    writeFilesAtomicFn: async (files, expectedContents) => {
      for (let i = 0; i < files.length; i += 1) {
        const [filePath, afterContent] = files[i]!
        const outcome = await writeSingleRenameTarget(
          filePath,
          afterContent,
          expectedContents?.[i],
          normalizedRoot,
        )
        if (outcome.status === "updated") {
          updatedFiles.push(filePath)
        } else if (outcome.status === "read_failed") {
          writeSkippedCount += 1
          conflicts.push(outcome.displayPath)
        } else {
          conflicts.push(outcome.displayPath)
        }
      }
    },
  })

  const updatedSet = new Set(updatedFiles)
  const totalMatches = preview.fileChanges.reduce(
    (acc, change) => (updatedSet.has(change.path) ? acc + change.hunks.length : acc),
    0,
  )

  return {
    oldName: preview.oldName,
    newName: preview.newName,
    updatedFiles,
    skippedCount: scanSkippedCount + writeSkippedCount,
    conflicts,
    totalMatches: updatedFiles.length === preview.fileChanges.length ? preview.totalMatches : totalMatches,
  }
}

function RenameErrorBanner({ errorState }: { errorState: RenameErrorState }) {
  return (
    <div
      role="alert"
      data-testid="entity-rename-error"
      className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <div className="min-w-0 space-y-1">
          {errorState.guidance ? (
            <div className="font-semibold" data-testid="entity-rename-error-title">
              {errorState.guidance.title}
            </div>
          ) : null}
          <p className="break-words">{errorState.message}</p>
        </div>
      </div>
    </div>
  )
}

function RenameApplyResultBanner({ summary }: { summary: EntityRenameApplySummary }) {
  const { t } = useTranslation()
  const hasConflicts = summary.conflicts.length > 0
  return (
    <div
      role="status"
      data-testid="entity-rename-result"
      className={`rounded-lg border px-3 py-2.5 text-xs ${
        hasConflicts
          ? "border-warning/40 bg-warning/10 text-warning-foreground"
          : "border-success/40 bg-success/10 text-success-foreground"
      }`}
    >
      <div className="flex items-center gap-1.5 font-medium">
        {hasConflicts ? (
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        )}
        <span>
          {t("novel.entityRename.applySummary", {
            defaultValue: "已更新 {{updated}} 个文件（跳过 {{skipped}} 个，冲突 {{conflicts}} 个）",
            updated: summary.updatedFiles.length,
            skipped: summary.skippedCount,
            conflicts: summary.conflicts.length,
          })}
        </span>
      </div>
      {hasConflicts ? (
        <ul data-testid="entity-rename-conflicts" className="mt-1.5 list-disc space-y-0.5 pl-4 text-[11px]">
          {summary.conflicts.map((conflictPath) => (
            <li key={conflictPath} className="break-all">
              {t("novel.entityRename.conflictItem", {
                defaultValue: "{{path}}（文件已变动或不可写，已安全跳过）",
                path: conflictPath,
              })}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  )
}

function RenamePreviewFileCard({
  change,
  normalizedRoot,
}: {
  change: FileRenamePreview
  normalizedRoot: string
}) {
  const { t } = useTranslation()
  const relPath = toRelativeDisplayPath(change.path, normalizedRoot)
  const visibleHunks = change.hunks.slice(0, MAX_HUNKS_PER_FILE_PREVIEW)
  const hiddenCount = change.hunks.length - visibleHunks.length

  return (
    <details
      open
      data-testid="entity-rename-file-card"
      className="rounded-lg border border-border/70 bg-background/70 px-3 py-2"
    >
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 text-xs">
        <span className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <FileText className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate" title={relPath}>{relPath}</span>
        </span>
        <span className="shrink-0 rounded-full bg-secondary px-2 py-0.5 text-[11px] tabular-nums text-muted-foreground">
          {t("novel.entityRename.fileHunkCount", {
            defaultValue: "{{count}} 处变更",
            count: change.hunks.length,
          })}
        </span>
      </summary>
      <ul className="mt-2 space-y-1.5 border-t border-border/50 pt-2 text-[11px]">
        {visibleHunks.map((hunk, idx) => (
          <li
            key={`${relPath}-${hunk.line}-${hunk.field ?? idx}-${idx}`}
            className="rounded bg-muted/35 px-2 py-1.5 font-mono leading-relaxed"
          >
            <div className="mb-0.5 text-[10px] text-muted-foreground">
              {hunk.field
                ? t("novel.entityRename.hunkFieldLabel", {
                    defaultValue: "字段 {{field}}",
                    field: hunk.field,
                  })
                : t("novel.entityRename.hunkLineLabel", {
                    defaultValue: "第 {{line}} 行",
                    line: hunk.line,
                  })}
            </div>
            <div className="break-words text-destructive/90 line-through">{hunk.before}</div>
            <div className="break-words text-success-foreground">{hunk.after}</div>
          </li>
        ))}
        {hiddenCount > 0 ? (
          <li className="text-muted-foreground">
            {t("novel.entityRename.moreHunks", {
              defaultValue: "其余 {{count}} 处变更已折叠",
              count: hiddenCount,
            })}
          </li>
        ) : null}
      </ul>
    </details>
  )
}

function RenamePreviewSection({
  preview,
  normalizedRoot,
  scanSkippedCount,
  scanTruncated,
}: {
  preview: EntityRenamePreviewBundle
  normalizedRoot: string
  scanSkippedCount: number
  scanTruncated: boolean
}) {
  const { t } = useTranslation()
  return (
    <div data-testid="entity-rename-preview" className="space-y-2.5">
      <div className="flex flex-wrap items-center gap-2 rounded-lg bg-muted/35 px-3 py-2 text-xs">
        <span className="font-medium text-foreground" data-testid="entity-rename-summary-counts">
          {t("novel.entityRename.previewSummary", {
            defaultValue: "影响 {{files}} 个文件，共 {{matches}} 处命中",
            files: preview.fileChanges.length,
            matches: preview.totalMatches,
          })}
        </span>
        {scanSkippedCount > 0 ? (
          <span className="text-muted-foreground" data-testid="entity-rename-skipped-count">
            {t("novel.entityRename.scanSkipped", {
              defaultValue: "（已跳过 {{count}} 个不可读或超大文件）",
              count: scanSkippedCount,
            })}
          </span>
        ) : null}
        {scanTruncated ? (
          <span className="text-warning-foreground">
            {t("novel.entityRename.scanTruncated", {
              defaultValue: "已按上限扫描前 {{limit}} 个文件",
              limit: MAX_SCAN_FILES,
            })}
          </span>
        ) : null}
      </div>

      {preview.fileChanges.length === 0 ? (
        <p data-testid="entity-rename-no-matches" className="rounded-lg border border-dashed px-3 py-3 text-center text-xs text-muted-foreground">
          {t("novel.entityRename.noMatches", {
            defaultValue: "未在项目文档或设定文件中找到匹配的「{{name}}」。",
            name: preview.oldName,
          })}
        </p>
      ) : (
        <div className="max-h-64 space-y-2 overflow-y-auto pr-1 subtle-scroll">
          {preview.fileChanges.map((change) => (
            <RenamePreviewFileCard
              key={change.path}
              change={change}
              normalizedRoot={normalizedRoot}
            />
          ))}
        </div>
      )}
    </div>
  )
}

async function executeRenamePreviewScan(
  normalizedRoot: string,
  oldName: string,
  newName: string,
): Promise<{
  bundle: EntityRenamePreviewBundle
  skippedCount: number
  truncated: boolean
}> {
  const tree = await listDirectory(normalizedRoot, { maxDepth: MAX_SCAN_DEPTH })
  const { candidates, truncated } = collectCandidatePaths(tree, normalizedRoot)
  const { targets, skippedCount } = await readRenameTargets(candidates)
  const bundle = buildEntityRenamePreview({ oldName, newName, files: targets })
  return { bundle, skippedCount, truncated }
}

function EntityRenameFormControls({
  oldName,
  newName,
  normalizedRoot,
  scanning,
  canPreview,
  onOldNameChange,
  onNewNameChange,
  onPreview,
}: {
  oldName: string
  newName: string
  normalizedRoot: string
  scanning: boolean
  canPreview: boolean
  onOldNameChange: (value: string) => void
  onNewNameChange: (value: string) => void
  onPreview: () => void
}) {
  const { t } = useTranslation()
  return (
    <>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="entity-rename-old-name">
            {t("novel.entityRename.oldNameLabel", { defaultValue: "原名称" })}
          </Label>
          <Input
            id="entity-rename-old-name"
            data-testid="entity-rename-old-input"
            value={oldName}
            onChange={(e) => onOldNameChange(e.target.value)}
            placeholder={t("novel.entityRename.oldNamePlaceholder", { defaultValue: "输入要替换的角色或设定名" })}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="entity-rename-new-name">
            {t("novel.entityRename.newNameLabel", { defaultValue: "新名称" })}
          </Label>
          <Input
            id="entity-rename-new-name"
            data-testid="entity-rename-new-input"
            value={newName}
            onChange={(e) => onNewNameChange(e.target.value)}
            placeholder={t("novel.entityRename.newNamePlaceholder", { defaultValue: "输入更名后的新名称" })}
          />
        </div>
      </div>

      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-[11px] text-muted-foreground">
          {normalizedRoot
            ? t("novel.entityRename.scopeHint", { defaultValue: "扫描范围：章节正文、角色/世界设定与结构化 JSON" })
            : t("novel.entityRename.noProjectError", { defaultValue: "请先打开一个本地小说项目后再执行全局更名。" })}
        </span>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          disabled={!canPreview}
          data-testid="entity-rename-preview-btn"
          onClick={onPreview}
        >
          {scanning ? (
            <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <Search className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
          )}
          {scanning
            ? t("novel.entityRename.scanning", { defaultValue: "正在扫描影响范围..." })
            : t("novel.entityRename.previewAction", { defaultValue: "预览影响范围" })}
        </Button>
      </div>
    </>
  )
}

function EntityRenameDialogHeader() {
  const { t } = useTranslation()
  return (
    <DialogHeader className="shrink-0">
      <DialogTitle className="flex items-center gap-2">
        <Replace className="h-4 w-4 text-primary" aria-hidden="true" />
        {t("novel.entityRename.title", { defaultValue: "实体安全全局更名" })}
      </DialogTitle>
      <DialogDescription>
        {t("novel.entityRename.description", {
          defaultValue: "先扫描全书章节与设定并预览逐行变更，确认后再原子写回；若文件在预览后被修改会自动跳过以防覆盖。",
        })}
      </DialogDescription>
    </DialogHeader>
  )
}

function EntityRenameDialogFooter({
  canApply,
  applying,
  onClose,
  onApply,
}: {
  canApply: boolean
  applying: boolean
  onClose: () => void
  onApply: () => void
}) {
  const { t } = useTranslation()
  return (
    <DialogFooter className="shrink-0 border-t pt-3">
      <Button
        type="button"
        variant="outline"
        data-testid="entity-rename-close-btn"
        onClick={onClose}
      >
        {t("common.close")}
      </Button>
      <Button
        type="button"
        disabled={!canApply}
        data-testid="entity-rename-apply-btn"
        onClick={onApply}
      >
        {applying ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
        {applying
          ? t("novel.entityRename.applying", { defaultValue: "正在原子写回..." })
          : t("novel.entityRename.applyAction", { defaultValue: "确认全局更名" })}
      </Button>
    </DialogFooter>
  )
}

export function EntityRenameDialog({
  open,
  onOpenChange,
  projectPath,
  initialOldName,
  onRenamed,
}: EntityRenameDialogProps) {
  const { t } = useTranslation()
  const [oldName, setOldName] = useState(initialOldName)
  const [newName, setNewName] = useState("")
  const [scanning, setScanning] = useState(false)
  const [applying, setApplying] = useState(false)
  const [preview, setPreview] = useState<EntityRenamePreviewBundle | null>(null)
  const [scanSkippedCount, setScanSkippedCount] = useState(0)
  const [scanTruncated, setScanTruncated] = useState(false)
  const [applySummary, setApplySummary] = useState<EntityRenameApplySummary | null>(null)
  const [errorState, setErrorState] = useState<RenameErrorState | null>(null)

  const normalizedRoot = normalizePath(projectPath.trim())

  useEffect(() => {
    if (!open) return
    setOldName(initialOldName)
    setNewName("")
    setPreview(null)
    setScanSkippedCount(0)
    setScanTruncated(false)
    setApplySummary(null)
    setErrorState(null)
  }, [open, initialOldName])

  const trimmedOld = oldName.trim()
  const trimmedNew = newName.trim()
  const canPreview = Boolean(
    normalizedRoot && trimmedOld && trimmedNew && trimmedOld !== trimmedNew && !scanning && !applying,
  )
  const canApply = Boolean(preview && preview.fileChanges.length > 0 && !scanning && !applying)

  async function handlePreview() {
    if (!normalizedRoot) {
      setErrorState({
        message: t("novel.entityRename.noProjectError", { defaultValue: "请先打开一个本地小说项目后再执行全局更名。" }),
        guidance: null,
      })
      return
    }
    if (!trimmedOld || !trimmedNew || trimmedOld === trimmedNew) {
      setErrorState({
        message: t("novel.entityRename.sameNameError", { defaultValue: "请输入非空且与原名称不同的新名称。" }),
        guidance: null,
      })
      return
    }
    setScanning(true)
    setErrorState(null)
    setApplySummary(null)
    try {
      const scan = await executeRenamePreviewScan(normalizedRoot, trimmedOld, trimmedNew)
      setPreview(scan.bundle)
      setScanSkippedCount(scan.skippedCount)
      setScanTruncated(scan.truncated)
    } catch (err) {
      logger.warn("EntityRenameDialog", "preview scan failed", { error: toErrorMessage(err) })
      setPreview(null)
      setErrorState({
        message: formatOperationError(t, err, t("novel.entityRename.previewFailedPrefix", { defaultValue: "扫描预览失败" })),
        guidance: resolveOperationErrorGuidance(t, err),
      })
    } finally {
      setScanning(false)
    }
  }

  async function handleApply() {
    if (!preview || preview.fileChanges.length === 0) return
    setApplying(true)
    setErrorState(null)
    try {
      const summary = await applyPreviewWithAtomicWrites(preview, normalizedRoot, scanSkippedCount)
      setApplySummary(summary)
      setPreview(null)
      onRenamed?.(summary)
    } catch (err) {
      logger.warn("EntityRenameDialog", "apply rename failed", { error: toErrorMessage(err) })
      setErrorState({
        message: formatOperationError(t, err, t("novel.entityRename.applyFailedPrefix", { defaultValue: "全局更名失败" })),
        guidance: resolveOperationErrorGuidance(t, err),
      })
    } finally {
      setApplying(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-testid="entity-rename-dialog"
        className="flex max-h-[min(86dvh,720px)] flex-col overflow-hidden sm:max-w-2xl"
      >
        <EntityRenameDialogHeader />
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto py-2 pr-1 subtle-scroll">
          <EntityRenameFormControls
            oldName={oldName}
            newName={newName}
            normalizedRoot={normalizedRoot}
            scanning={scanning}
            canPreview={canPreview}
            onOldNameChange={(value) => { setOldName(value); setPreview(null) }}
            onNewNameChange={(value) => { setNewName(value); setPreview(null) }}
            onPreview={() => { void handlePreview() }}
          />
          {errorState ? <RenameErrorBanner errorState={errorState} /> : null}
          {applySummary ? <RenameApplyResultBanner summary={applySummary} /> : null}
          {preview ? (
            <RenamePreviewSection
              preview={preview}
              normalizedRoot={normalizedRoot}
              scanSkippedCount={scanSkippedCount}
              scanTruncated={scanTruncated}
            />
          ) : null}
        </div>
        <EntityRenameDialogFooter
          canApply={canApply}
          applying={applying}
          onClose={() => onOpenChange(false)}
          onApply={() => { void handleApply() }}
        />
      </DialogContent>
    </Dialog>
  )
}
