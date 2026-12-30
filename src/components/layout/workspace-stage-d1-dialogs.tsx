// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * workspace-stage-d1-dialogs.tsx — D1 批次 6 个写作工作区懒加载弹窗/横幅集中挂载容器：
 *   - #129 CliffhangerSlicerDialog
 *   - #142 ChapterRefactorPreviewDialog
 *   - #173 PlatformCopyDialog
 *   - #175 CrashRecoveryBanner + 非阻塞 OS 锁/5s 热稿恢复日志生命周期
 *   - #189 DraftCherryPickDialog
 *   - #198 ProofreadPanel
 *
 * 严格约束：
 *   - 全部经 React.lazy 具名导出按需加载，初始态零渲染开销，零静态导入 canon/**；
 *   - #175 打开项目非阻塞扫描锁与崩溃日志，失败仅 logger.warn + 横幅提醒，绝不阻断打开；
 *   - 恢复热稿仅在用户显式点击确认后执行写盘并清理对应恢复日志。
 */

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { writeFile } from "@/commands/fs"
import { splitChapterHeading } from "@/lib/chapter-selection"
import {
  clearCrashRecovery,
  loadPendingCrashRecoveries,
  scanCloudConflictCopies,
  scheduleCrashRecoveryWrite,
  type CloudConflictCopy,
  type CrashRecoveryEntry,
  type WorkspaceLockNotice,
} from "@/lib/editor-crash-recovery"
import { getFileName, getRelativePath, isAbsolutePath, normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { ProofreadReplacePayload } from "@/components/editor/proofread-panel"

const CliffhangerSlicerDialog = lazy(() =>
  import("@/components/novel/cliffhanger-slicer-dialog").then((m) => ({ default: m.CliffhangerSlicerDialog })),
)
const ChapterRefactorPreviewDialog = lazy(() =>
  import("@/components/novel/chapter-refactor-preview-dialog").then((m) => ({ default: m.ChapterRefactorPreviewDialog })),
)
const PlatformCopyDialog = lazy(() =>
  import("@/components/editor/platform-copy-dialog").then((m) => ({ default: m.PlatformCopyDialog })),
)
const CrashRecoveryBanner = lazy(() =>
  import("@/components/editor/crash-recovery-banner").then((m) => ({ default: m.CrashRecoveryBanner })),
)
const DraftCherryPickDialog = lazy(() =>
  import("@/components/editor/draft-cherry-pick-dialog").then((m) => ({ default: m.DraftCherryPickDialog })),
)
const ProofreadPanel = lazy(() =>
  import("@/components/editor/proofread-panel").then((m) => ({ default: m.ProofreadPanel })),
)

export type WorkspaceStageD1DialogId =
  | "cliffhangerSlicer"
  | "chapterRefactor"
  | "platformCopy"
  | "cherryPick"
  | "proofread"

const D1_MENU_ITEMS: ReadonlyArray<{
  readonly id: WorkspaceStageD1DialogId
  readonly testId: string
  readonly labelKey: string
  readonly fallback: string
}> = [
  { id: "cliffhangerSlicer", testId: "workspace-d1-open-cliffhanger-slicer", labelKey: "workspace.d1Tools.cliffhangerSlicer", fallback: "期待感刀口断章" },
  { id: "chapterRefactor", testId: "workspace-d1-open-chapter-refactor", labelKey: "workspace.d1Tools.chapterRefactor", fallback: "章节重构影响预览" },
  { id: "platformCopy", testId: "workspace-d1-open-platform-copy", labelKey: "workspace.d1Tools.platformCopy", fallback: "一键复制平台直发" },
  { id: "cherryPick", testId: "workspace-d1-open-cherry-pick", labelKey: "workspace.d1Tools.cherryPick", fallback: "多稿段落拼装台" },
  { id: "proofread", testId: "workspace-d1-open-proofread", labelKey: "workspace.d1Tools.proofread", fallback: "离线中文校对与待补" },
]

export function WorkspaceStageD1MenuItems({
  activeDialog,
  onOpenDialog,
}: {
  readonly activeDialog: WorkspaceStageD1DialogId | null
  readonly onOpenDialog: (id: WorkspaceStageD1DialogId) => void
}) {
  const { t } = useTranslation()
  return (
    <>
      {D1_MENU_ITEMS.map((item) => (
        <button
          key={item.id}
          type="button"
          data-testid={item.testId}
          aria-pressed={activeDialog === item.id}
          className="rounded border px-2 py-1 text-xs transition-colors hover:bg-accent/50 aria-[pressed=true]:border-primary/50 aria-[pressed=true]:bg-accent aria-[pressed=true]:text-foreground"
          onClick={() => onOpenDialog(item.id)}
        >
          {t(item.labelKey, { defaultValue: item.fallback })}
        </button>
      ))}
    </>
  )
}

function resolveTargetAbsolutePath(projectPath: string, targetRelPath: string): string {
  if (isAbsolutePath(targetRelPath)) return normalizePath(targetRelPath)
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const rel = normalizePath(targetRelPath).replace(/^\/+/, "")
  return `${root}/${rel}`
}

function useWorkspaceCrashRecovery(projectPath: string, selectedFile: string | null, fileContent: string) {
  const finalChapterSave = useWikiStore((s) => s?.finalChapterSave ?? null)
  const [entries, setEntries] = useState<readonly CrashRecoveryEntry[]>([])
  const [conflicts, setConflicts] = useState<readonly CloudConflictCopy[]>([])
  const [workspaceLock, setWorkspaceLock] = useState<WorkspaceLockNotice | null>(null)
  const [busy, setBusy] = useState(false)
  const lastTrackedFileRef = useRef<string | null>(null)
  const lastTrackedContentRef = useRef<string>("")

  // 打开或切换项目时非阻塞扫描崩溃恢复日志、OS 锁状态与云盘冲突副本
  useEffect(() => {
    setEntries([])
    setConflicts([])
    setWorkspaceLock(null)
    if (!projectPath || !isTauri()) return
    let cancelled = false
    void Promise.all([
      loadPendingCrashRecoveries(projectPath).catch((err) => {
        logger.warn("workspace-d1-dialogs", "loadPendingCrashRecoveries failed (non-blocking)", { error: toErrorMessage(err) })
        return null
      }),
      scanCloudConflictCopies(projectPath).catch((err) => {
        logger.warn("workspace-d1-dialogs", "scanCloudConflictCopies failed (non-blocking)", { error: toErrorMessage(err) })
        return null
      }),
    ]).then(([recoveryReport, conflictReport]) => {
      if (cancelled) return
      if (recoveryReport) {
        setEntries(recoveryReport.entries)
        setWorkspaceLock(recoveryReport.workspaceLock)
      }
      if (conflictReport) {
        setConflicts(conflictReport.conflicts)
      }
    })
    return () => {
      cancelled = true
    }
  }, [projectPath])

  // 编辑期间 5s 防抖写入热稿恢复日志；切文件/切项目/卸载时取消未落盘定时器
  useEffect(() => {
    if (!projectPath || !selectedFile || !isTauri()) {
      lastTrackedFileRef.current = selectedFile
      lastTrackedContentRef.current = fileContent
      return
    }
    const scopeKey = `${projectPath}::${selectedFile}`
    if (lastTrackedFileRef.current !== scopeKey) {
      lastTrackedFileRef.current = scopeKey
      lastTrackedContentRef.current = fileContent
      return
    }
    if (fileContent === lastTrackedContentRef.current) return
    lastTrackedContentRef.current = fileContent
    const targetRelPath = getRelativePath(selectedFile, projectPath)
    if (!targetRelPath) return
    const handle = scheduleCrashRecoveryWrite({ projectPath, targetRelPath, content: fileContent })
    return () => {
      handle.cancel()
    }
  }, [projectPath, selectedFile, fileContent])

  // 正式章保存完成后清理对应恢复日志，避免误报
  useEffect(() => {
    if (!projectPath || !finalChapterSave || !isTauri()) return
    if (finalChapterSave.phase !== "saved" && finalChapterSave.phase !== "ingested") return
    if (normalizePath(finalChapterSave.projectPath) !== normalizePath(projectPath)) return
    const targetRelPath = getRelativePath(finalChapterSave.filePath, projectPath)
    if (!targetRelPath) return
    void clearCrashRecovery(projectPath, { targetRelPath }).catch((err) => {
      logger.warn("workspace-d1-dialogs", "clearCrashRecovery after save failed", { error: toErrorMessage(err) })
    })
  }, [finalChapterSave, projectPath])

  const handleConfirmRestore = useCallback(async (entry: CrashRecoveryEntry) => {
    if (!projectPath) return
    setBusy(true)
    try {
      const targetAbs = resolveTargetAbsolutePath(projectPath, entry.targetRelPath)
      await writeFile(targetAbs, entry.content)
      await clearCrashRecovery(projectPath, { entryId: entry.entryId, targetRelPath: entry.targetRelPath })
      setEntries((prev) => prev.filter((item) => item.entryId !== entry.entryId))
      const store = useWikiStore.getState?.()
      if (selectedFile && normalizePath(selectedFile) === normalizePath(targetAbs)) {
        store?.setFileContent?.(entry.content)
      }
      store?.bumpDataVersion?.()
    } catch (err) {
      logger.warn("workspace-d1-dialogs", "restore crash recovery entry failed", { error: toErrorMessage(err) })
    } finally {
      setBusy(false)
    }
  }, [projectPath, selectedFile])

  const handleDiscardEntry = useCallback(async (entry: CrashRecoveryEntry) => {
    if (!projectPath) return
    setBusy(true)
    try {
      await clearCrashRecovery(projectPath, { entryId: entry.entryId, targetRelPath: entry.targetRelPath })
      setEntries((prev) => prev.filter((item) => item.entryId !== entry.entryId))
    } catch (err) {
      logger.warn("workspace-d1-dialogs", "discard crash recovery entry failed", { error: toErrorMessage(err) })
    } finally {
      setBusy(false)
    }
  }, [projectPath])

  const hasBannerContent =
    entries.length > 0 || conflicts.length > 0 || Boolean(workspaceLock && !workspaceLock.acquired)

  return {
    entries,
    conflicts,
    workspaceLock,
    busy,
    hasBannerContent,
    setEntries,
    setConflicts,
    handleConfirmRestore,
    handleDiscardEntry,
  }
}

function useCherryPickDrafts(projectPath: string, open: boolean) {
  const [drafts, setDrafts] = useState<readonly ChapterDraft[]>([])
  useEffect(() => {
    if (!open || !projectPath) return
    let cancelled = false
    void import("@/lib/novel/chapter")
      .then(({ listChapterDrafts }) => listChapterDrafts(projectPath))
      .then((rows) => {
        if (!cancelled) setDrafts(rows)
      })
      .catch((err) => {
        logger.warn("workspace-d1-dialogs", "listChapterDrafts failed for cherry-pick", { error: toErrorMessage(err) })
        if (!cancelled) setDrafts([])
      })
    return () => {
      cancelled = true
    }
  }, [open, projectPath])
  return drafts
}

export interface WorkspaceStageD1DialogsProps {
  readonly projectPath: string
  readonly selectedFile: string | null
  readonly activeDialog: WorkspaceStageD1DialogId | null
  readonly onCloseDialog: () => void
  readonly onReloadDrafts: () => void
}

export function WorkspaceStageD1Dialogs({
  projectPath,
  selectedFile,
  activeDialog,
  onCloseDialog,
  onReloadDrafts,
}: WorkspaceStageD1DialogsProps) {
  const fileContent = useWikiStore((s) => s?.fileContent ?? "")
  const chapterTitle = useMemo(() => {
    const heading = splitChapterHeading(fileContent).heading.trim()
    return heading || (selectedFile ? getFileName(selectedFile).replace(/\.md$/i, "") : "")
  }, [fileContent, selectedFile])

  const recovery = useWorkspaceCrashRecovery(projectPath, selectedFile, fileContent)
  const cherryPickDrafts = useCherryPickDrafts(projectPath, activeDialog === "cherryPick")

  const loadProofreadCanonNames = useCallback(async (): Promise<readonly string[]> => {
    if (!projectPath) return []
    try {
      const mod = await import("@/lib/novel/character")
      const store = await mod.loadCharacterStates(projectPath)
      return store.characters.map((c) => c.characterName).filter(Boolean)
    } catch (err) {
      logger.warn("workspace-d1-dialogs", "loadCharacterStates failed for proofread canon names", { error: toErrorMessage(err) })
      return []
    }
  }, [projectPath])

  const handleProofreadJump = useCallback((start: number, end: number) => {
    if (!selectedFile) return
    useWikiStore.getState?.()?.setPendingEditorHighlight?.({
      path: selectedFile,
      text: fileContent.slice(start, end),
      nonce: Date.now(),
      charStart: start,
      charEnd: end,
    })
  }, [fileContent, selectedFile])

  const handleProofreadReplace = useCallback((payload: ProofreadReplacePayload) => {
    if (payload.start < 0 || payload.end > fileContent.length || payload.start > payload.end) return
    if (fileContent.slice(payload.start, payload.end) !== payload.originalText) return
    const next = `${fileContent.slice(0, payload.start)}${payload.replacement}${fileContent.slice(payload.end)}`
    useWikiStore.getState?.()?.setFileContent?.(next)
    if (selectedFile && isTauri()) {
      void writeFile(selectedFile, next).catch((err) => {
        logger.warn("workspace-d1-dialogs", "writeFile failed on proofread single replace", { error: toErrorMessage(err) })
      })
    }
  }, [fileContent, selectedFile])

  const handleDialogOpenChange = useCallback((open: boolean) => {
    if (!open) onCloseDialog()
  }, [onCloseDialog])

  if (!recovery.hasBannerContent && activeDialog === null) {
    return null
  }

  return (
    <>
      {recovery.hasBannerContent ? (
        <Suspense fallback={null}>
          <CrashRecoveryBanner
            projectPath={projectPath}
            entries={recovery.entries}
            conflicts={recovery.conflicts}
            workspaceLock={recovery.workspaceLock}
            busy={recovery.busy}
            onConfirmRestore={recovery.handleConfirmRestore}
            onDiscardEntry={recovery.handleDiscardEntry}
            onEntriesReloaded={recovery.setEntries}
            onConflictsReloaded={recovery.setConflicts}
          />
        </Suspense>
      ) : null}

      {activeDialog === "cliffhangerSlicer" ? (
        <Suspense fallback={null}>
          <CliffhangerSlicerDialog
            open
            onOpenChange={handleDialogOpenChange}
            initialText={fileContent}
            sourceLabel={chapterTitle || undefined}
            onSliced={() => onReloadDrafts()}
          />
        </Suspense>
      ) : null}

      {activeDialog === "chapterRefactor" ? (
        <Suspense fallback={null}>
          <ChapterRefactorPreviewDialog
            open
            onOpenChange={handleDialogOpenChange}
            projectPath={projectPath}
          />
        </Suspense>
      ) : null}

      {activeDialog === "platformCopy" ? (
        <Suspense fallback={null}>
          <PlatformCopyDialog
            open
            onOpenChange={handleDialogOpenChange}
            chapterMarkdown={fileContent}
            chapterTitle={chapterTitle || undefined}
          />
        </Suspense>
      ) : null}

      {activeDialog === "cherryPick" ? (
        <Suspense fallback={null}>
          <DraftCherryPickDialog
            open
            onOpenChange={handleDialogOpenChange}
            projectPath={projectPath}
            chapterName={chapterTitle || "未命名章节"}
            drafts={cherryPickDrafts}
            onDraftCreated={() => onReloadDrafts()}
          />
        </Suspense>
      ) : null}

      {activeDialog === "proofread" ? (
        <div
          className="fixed bottom-12 right-4 z-40 w-[min(28rem,calc(100vw-2rem))]"
          data-testid="workspace-d1-proofread-container"
        >
          <Suspense fallback={null}>
            <ProofreadPanel
              open
              text={fileContent}
              chapterTitle={chapterTitle || undefined}
              loadCanonNames={loadProofreadCanonNames}
              onJumpToRange={handleProofreadJump}
              onReplaceRange={handleProofreadReplace}
              onClose={onCloseDialog}
            />
          </Suspense>
        </div>
      ) : null}
    </>
  )
}
