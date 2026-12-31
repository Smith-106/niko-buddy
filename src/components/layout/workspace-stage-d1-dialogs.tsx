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

import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from "react"
import { useTranslation } from "react-i18next"
import { getFileModifiedTime, writeFile } from "@/commands/fs"
import { parseChapterNumber } from "@/lib/chapter-meta"
import { rebuildChapterBody, splitChapterHeading } from "@/lib/chapter-selection"
import {
  clearCrashRecovery,
  loadPendingCrashRecoveries,
  scanCloudConflictCopies,
  scheduleCrashRecoveryWrite,
  type CloudConflictCopy,
  type CrashRecoveryEntry,
  type CrashRecoverySchedulerHandle,
  type WorkspaceLockNotice,
} from "@/lib/editor-crash-recovery"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileName, getRelativePath, isAbsolutePath, normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import type { ProofreadReplacePayload } from "@/components/editor/proofread-panel"
import type { PreviewPanelWriteGate } from "./use-preview-chapter-lifecycle"
import { useEditorUnsavedSignal } from "./use-unsaved-close-guard"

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
}> = [
  { id: "cliffhangerSlicer", testId: "workspace-d1-open-cliffhanger-slicer", labelKey: "workspace.d1Tools.cliffhangerSlicer" },
  { id: "chapterRefactor", testId: "workspace-d1-open-chapter-refactor", labelKey: "workspace.d1Tools.chapterRefactor" },
  { id: "platformCopy", testId: "workspace-d1-open-platform-copy", labelKey: "workspace.d1Tools.platformCopy" },
  { id: "cherryPick", testId: "workspace-d1-open-cherry-pick", labelKey: "workspace.d1Tools.cherryPick" },
  { id: "proofread", testId: "workspace-d1-open-proofread", labelKey: "workspace.d1Tools.proofread" },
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
          {t(item.labelKey)}
        </button>
      ))}
    </>
  )
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function resolveTargetAbsolutePath(projectPath: string, targetRelPath: string): string | null {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  const trimmed = targetRelPath.trim()
  if (!root || !trimmed || isAbsolutePath(trimmed) || hasControlChar(trimmed)) return null
  const unified = trimmed.replace(/\\/g, "/")
  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) return null
  const segments = unified.split("/")
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) return null
  return `${root}/${segments.join("/")}`
}

interface ChapterEditableParts {
  readonly rawBlock: string
  readonly afterFrontmatter: string
  readonly heading: string
  readonly body: string
  readonly chapterNumberFromFm: number | null
}

function splitChapterEditableParts(markdown: string): ChapterEditableParts {
  const parsed = parseFrontmatter(markdown)
  const hasRawBlock = parsed.rawBlock.length > 0
  const hasFrontmatter = Boolean(parsed.frontmatter && Object.keys(parsed.frontmatter).length > 0)
  const rawBlock = hasRawBlock ? parsed.rawBlock : ""
  const afterFrontmatter = hasRawBlock ? parsed.body : markdown
  const { heading, body } = splitChapterHeading(afterFrontmatter)
  const fmNumber = hasFrontmatter ? parseChapterNumber(parsed.frontmatter?.chapter_number) : null
  return { rawBlock, afterFrontmatter, heading, body, chapterNumberFromFm: fmNumber }
}

interface PendingRecoveryHandleEntry {
  readonly scopeKey: string
  readonly targetRelPath: string
  readonly handle: CrashRecoverySchedulerHandle
}

function useCrashRecoveryAutosaveEffect(
  projectPath: string,
  selectedFile: string | null,
  fileContent: string,
  fileContentPath: string | null,
  dataVersion: number,
  finalChapterSave: { projectPath: string; filePath: string; phase: string | null } | null,
) {
  const lastTrackedScopeRef = useRef<string | null>(null)
  const lastTrackedContentRef = useRef<string>("")
  const activeRecoveryHandleRef = useRef<PendingRecoveryHandleEntry | null>(null)
  const baseMtimeByScopeRef = useRef<Map<string, number>>(new Map())
  const prevDataVersionRef = useRef<number>(dataVersion)
  const latestContentRef = useRef<string>(fileContent)
  const latestContentPathRef = useRef<string | null>(fileContentPath)
  latestContentRef.current = fileContent
  latestContentPathRef.current = fileContentPath

  const cancelActiveHandleForTarget = useCallback((targetRelPath?: string) => {
    const active = activeRecoveryHandleRef.current
    if (!active) return
    if (targetRelPath && active.targetRelPath !== targetRelPath) return
    active.handle.cancel()
    activeRecoveryHandleRef.current = null
  }, [])

  // 打开/切文件或保存完成后刷新磁盘基线 mtime，供崩溃恢复快照准确透传 baseMtimeMs
  useEffect(() => {
    if (!projectPath || !selectedFile || !isTauri()) return
    const scopeKey = `${normalizePath(projectPath)}::${normalizePath(selectedFile)}`
    let cancelled = false
    if (typeof getFileModifiedTime !== "function") return
    void Promise.resolve()
      .then(() => getFileModifiedTime(selectedFile))
      .then((mtime) => {
        if (cancelled) return
        if (typeof mtime === "number" && Number.isFinite(mtime) && mtime > 0) {
          baseMtimeByScopeRef.current.set(scopeKey, Math.floor(mtime))
        }
      })
      .catch((err) => {
        // 新建未落盘文件或非桌面测试桩可能无法读取 mtime，记录告警后继续
        logger.warn("workspace-d1-dialogs", "getFileModifiedTime failed for crash recovery baseline", {
          error: toErrorMessage(err),
        })
      })
    return () => {
      cancelled = true
    }
  }, [projectPath, selectedFile, dataVersion])

  // 切文件或切项目前：若旧文件存在未落盘脏缓冲，必须 flush 落盘而非 cancel 丢弃最后 4s 热稿
  useEffect(() => {
    return () => {
      const pending = activeRecoveryHandleRef.current
      if (!pending) return
      activeRecoveryHandleRef.current = null
      void pending.handle.flush()
    }
  }, [projectPath, selectedFile])

  // 编辑期间 5s 防抖 + maxWaitMs 保底写入热稿恢复日志；严格校验 fileContentPath === selectedFile 防止切章串稿
  useEffect(() => {
    if (!projectPath || !selectedFile || !isTauri()) {
      lastTrackedScopeRef.current = null
      lastTrackedContentRef.current = ""
      return
    }
    if (!fileContentPath || normalizePath(fileContentPath) !== normalizePath(selectedFile)) {
      return
    }
    const scopeKey = `${normalizePath(projectPath)}::${normalizePath(selectedFile)}`
    if (lastTrackedScopeRef.current !== scopeKey) {
      lastTrackedScopeRef.current = scopeKey
      lastTrackedContentRef.current = fileContent
      return
    }
    if (fileContent === lastTrackedContentRef.current) return
    lastTrackedContentRef.current = fileContent
    const targetRelPath = getRelativePath(selectedFile, projectPath)
    if (!targetRelPath) return
    const baseMtimeMs = baseMtimeByScopeRef.current.get(scopeKey) ?? null
    const handle = scheduleCrashRecoveryWrite({
      projectPath,
      targetRelPath,
      content: fileContent,
      baseMtimeMs,
    })
    activeRecoveryHandleRef.current = { scopeKey, targetRelPath, handle }
  }, [projectPath, selectedFile, fileContent, fileContentPath])

  // 普通 Cmd+S / 自动保存 / 终稿保存均会递增 dataVersion：统一取消 5s 定时器并清理对应恢复日志，避免重启误弹旧稿
  useEffect(() => {
    if (dataVersion === prevDataVersionRef.current) return
    prevDataVersionRef.current = dataVersion
    if (!projectPath || !selectedFile || !isTauri()) return
    const targetRelPath = getRelativePath(selectedFile, projectPath)
    cancelActiveHandleForTarget(targetRelPath || undefined)
    if (
      latestContentPathRef.current
      && normalizePath(latestContentPathRef.current) === normalizePath(selectedFile)
    ) {
      lastTrackedScopeRef.current = `${normalizePath(projectPath)}::${normalizePath(selectedFile)}`
      lastTrackedContentRef.current = latestContentRef.current
    }
    if (!targetRelPath) return
    void clearCrashRecovery(projectPath, { targetRelPath }).catch((err) => {
      logger.warn("workspace-d1-dialogs", "clearCrashRecovery after save failed", { error: toErrorMessage(err) })
    })
  }, [cancelActiveHandleForTarget, dataVersion, projectPath, selectedFile])

  // 正式章保存完成后兜底取消定时器并清理对应恢复日志
  useEffect(() => {
    if (!projectPath || !finalChapterSave || !isTauri()) return
    if (finalChapterSave.phase !== "saved" && finalChapterSave.phase !== "ingested") return
    if (normalizePath(finalChapterSave.projectPath) !== normalizePath(projectPath)) return
    const targetRelPath = getRelativePath(finalChapterSave.filePath, projectPath)
    if (!targetRelPath) return
    cancelActiveHandleForTarget(targetRelPath)
    void clearCrashRecovery(projectPath, { targetRelPath }).catch((err) => {
      logger.warn("workspace-d1-dialogs", "clearCrashRecovery after save failed", { error: toErrorMessage(err) })
    })
  }, [cancelActiveHandleForTarget, finalChapterSave, projectPath])

  return { cancelActiveHandleForTarget }
}

function useWorkspaceCrashRecovery(
  projectPath: string,
  selectedFile: string | null,
  fileContent: string,
  fileContentPath: string | null,
  dataVersion: number,
) {
  const finalChapterSave = useWikiStore((s) => s?.finalChapterSave ?? null)
  const [entries, setEntries] = useState<readonly CrashRecoveryEntry[]>([])
  const [conflicts, setConflicts] = useState<readonly CloudConflictCopy[]>([])
  const [workspaceLock, setWorkspaceLock] = useState<WorkspaceLockNotice | null>(null)
  const [busy, setBusy] = useState(false)
  const mountedRef = useRef(true)
  const projectEpochRef = useRef(0)

  const { cancelActiveHandleForTarget } = useCrashRecoveryAutosaveEffect(
    projectPath,
    selectedFile,
    fileContent,
    fileContentPath,
    dataVersion,
    finalChapterSave,
  )

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      projectEpochRef.current += 1
    }
  }, [])

  // 打开或切换项目时递增 projectEpoch 并非阻塞扫描崩溃恢复日志、OS 锁状态与云盘冲突副本
  useEffect(() => {
    projectEpochRef.current += 1
    setEntries([])
    setConflicts([])
    setWorkspaceLock(null)
    setBusy(false)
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
      if (cancelled || !mountedRef.current) return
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

  const handleConfirmRestore = useCallback(async (entry: CrashRecoveryEntry) => {
    if (!projectPath) return
    const epoch = projectEpochRef.current
    const targetAbs = resolveTargetAbsolutePath(projectPath, entry.targetRelPath)
    if (!targetAbs) {
      logger.warn("workspace-d1-dialogs", "rejected unsafe crash recovery target path", {
        targetRelPath: entry.targetRelPath,
      })
      return
    }
    setBusy(true)
    try {
      cancelActiveHandleForTarget(entry.targetRelPath)
      await writeFile(targetAbs, entry.content)
      if (!mountedRef.current || projectEpochRef.current !== epoch) return
      await clearCrashRecovery(projectPath, { entryId: entry.entryId, targetRelPath: entry.targetRelPath })
      if (!mountedRef.current || projectEpochRef.current !== epoch) return
      setEntries((prev) => prev.filter((item) => item.entryId !== entry.entryId))
      const store = useWikiStore.getState?.()
      if (selectedFile && normalizePath(selectedFile) === normalizePath(targetAbs)) {
        store?.setFileContent?.(entry.content, targetAbs)
      }
      store?.bumpDataVersion?.()
    } catch (err) {
      logger.warn("workspace-d1-dialogs", "restore crash recovery entry failed", { error: toErrorMessage(err) })
    } finally {
      if (mountedRef.current && projectEpochRef.current === epoch) {
        setBusy(false)
      }
    }
  }, [cancelActiveHandleForTarget, projectPath, selectedFile])

  const handleDiscardEntry = useCallback(async (entry: CrashRecoveryEntry) => {
    if (!projectPath) return
    const epoch = projectEpochRef.current
    setBusy(true)
    try {
      cancelActiveHandleForTarget(entry.targetRelPath)
      await clearCrashRecovery(projectPath, { entryId: entry.entryId, targetRelPath: entry.targetRelPath })
      if (!mountedRef.current || projectEpochRef.current !== epoch) return
      setEntries((prev) => prev.filter((item) => item.entryId !== entry.entryId))
    } catch (err) {
      logger.warn("workspace-d1-dialogs", "discard crash recovery entry failed", { error: toErrorMessage(err) })
    } finally {
      if (mountedRef.current && projectEpochRef.current === epoch) {
        setBusy(false)
      }
    }
  }, [cancelActiveHandleForTarget, projectPath])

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

interface CurrentChapterDraftFilterContext {
  readonly selectedNorm: string
  readonly selectedRel: string
  readonly selectedStemNorm: string
  readonly titleNorm: string
  readonly currentNumber: number | null
  readonly extractChapterNumber: (text: string) => number | null
}

function normalizeChapterNameKey(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toLowerCase()
}

function matchesCurrentChapterDraft(
  draft: ChapterDraft,
  ctx: CurrentChapterDraftFilterContext,
): boolean {
  if (String(draft.status).toLowerCase() === "discarded") return false

  if (draft.targetPath && ctx.selectedNorm) {
    const draftTargetNorm = normalizePath(draft.targetPath)
    if (
      draftTargetNorm === ctx.selectedNorm
      || (ctx.selectedRel && draftTargetNorm.replace(/^\/+/, "") === ctx.selectedRel)
    ) {
      return true
    }
    return false
  }

  if (ctx.currentNumber !== null) {
    const draftNum =
      ctx.extractChapterNumber(draft.chapterName)
      ?? (draft.targetPath ? ctx.extractChapterNumber(getFileName(draft.targetPath)) : null)
    if (draftNum !== null) return draftNum === ctx.currentNumber
  }

  const draftNameNorm = normalizeChapterNameKey(draft.chapterName)
  if (ctx.titleNorm && draftNameNorm === ctx.titleNorm) return true
  if (ctx.selectedStemNorm && draftNameNorm === ctx.selectedStemNorm) return true
  return false
}

function filterCherryPickDrafts(
  rows: readonly ChapterDraft[],
  params: {
    projectPath: string
    selectedFile: string | null
    chapterTitle: string
    chapterNumberFromFm: number | null
    extractChapterNumber: (text: string) => number | null
  },
): ChapterDraft[] {
  const { projectPath, selectedFile, chapterTitle, chapterNumberFromFm, extractChapterNumber } = params
  const selectedNorm = selectedFile ? normalizePath(selectedFile) : ""
  const selectedRel = selectedFile ? getRelativePath(selectedFile, projectPath) : ""
  const selectedStem = selectedFile ? getFileName(selectedFile).replace(/\.md$/i, "").trim() : ""
  const titleNorm = normalizeChapterNameKey(chapterTitle)
  const selectedStemNorm = normalizeChapterNameKey(selectedStem)
  const currentNumber =
    chapterNumberFromFm
    ?? extractChapterNumber(chapterTitle)
    ?? (selectedStem ? extractChapterNumber(selectedStem) : null)

  if (!selectedNorm && !titleNorm && currentNumber === null) return []

  const ctx: CurrentChapterDraftFilterContext = {
    selectedNorm,
    selectedRel,
    selectedStemNorm,
    titleNorm,
    currentNumber,
    extractChapterNumber,
  }
  return rows.filter((draft) => matchesCurrentChapterDraft(draft, ctx))
}

function useCherryPickDrafts(
  projectPath: string,
  selectedFile: string | null,
  chapterTitle: string,
  chapterNumberFromFm: number | null,
  open: boolean,
) {
  const [drafts, setDrafts] = useState<readonly ChapterDraft[]>([])
  useEffect(() => {
    if (!open || !projectPath) {
      setDrafts([])
      return
    }
    let cancelled = false
    void import("@/lib/novel/chapter")
      .then(async (mod) => {
        if (cancelled) return []
        const rows = await mod.listChapterDrafts(projectPath)
        if (cancelled) return []
        const extractNum =
          typeof mod.extractChapterNumber === "function"
            ? mod.extractChapterNumber
            : (value: string) => parseChapterNumber(value)
        return filterCherryPickDrafts(rows, {
          projectPath,
          selectedFile,
          chapterTitle,
          chapterNumberFromFm,
          extractChapterNumber: extractNum,
        })
      })
      .then((filtered) => {
        if (!cancelled) setDrafts(filtered)
      })
      .catch((err) => {
        logger.warn("workspace-d1-dialogs", "listChapterDrafts failed for cherry-pick", { error: toErrorMessage(err) })
        if (!cancelled) setDrafts([])
      })
    return () => {
      cancelled = true
    }
  }, [open, projectPath, selectedFile, chapterTitle, chapterNumberFromFm])
  return drafts
}

export interface WorkspaceStageD1DialogsProps {
  readonly projectPath: string
  readonly selectedFile: string | null
  readonly previewWriteGateRef?: MutableRefObject<PreviewPanelWriteGate | null>
  readonly activeDialog: WorkspaceStageD1DialogId | null
  readonly onCloseDialog: () => void
  readonly onReloadDrafts: () => void
}

function useProofreadDialogHandlers(params: {
  projectPath: string
  selectedFile: string | null
  fileContent: string
  previewWriteGateRef?: MutableRefObject<PreviewPanelWriteGate | null>
  markDirty: () => void
}) {
  const { projectPath, selectedFile, fileContent, previewWriteGateRef, markDirty } = params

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
    const latestFull = useWikiStore.getState?.()?.fileContent ?? fileContent
    const { body } = splitChapterEditableParts(latestFull)
    useWikiStore.getState?.()?.setPendingEditorHighlight?.({
      path: selectedFile,
      text: body.slice(start, end),
      nonce: Date.now(),
      charStart: start,
      charEnd: end,
    })
  }, [fileContent, selectedFile])

  const handleProofreadReplace = useCallback((payload: ProofreadReplacePayload) => {
    if (!selectedFile) return
    const latestFull = useWikiStore.getState?.()?.fileContent ?? fileContent
    const parts = splitChapterEditableParts(latestFull)
    if (payload.start < 0 || payload.end > parts.body.length || payload.start > payload.end) return
    if (parts.body.slice(payload.start, payload.end) !== payload.originalText) return
    const nextBody = `${parts.body.slice(0, payload.start)}${payload.replacement}${parts.body.slice(payload.end)}`
    const nextFull = parts.rawBlock + rebuildChapterBody(parts.heading, nextBody)
    const controlledApply = previewWriteGateRef?.current?.applyEditorContent
    if (controlledApply) {
      if (controlledApply(selectedFile, nextFull)) {
        markDirty()
      }
      return
    }
    useWikiStore.getState?.()?.setFileContent?.(nextFull, selectedFile)
    markDirty()
  }, [fileContent, markDirty, previewWriteGateRef, selectedFile])

  return { loadProofreadCanonNames, handleProofreadJump, handleProofreadReplace }
}

export function WorkspaceStageD1Dialogs({
  projectPath,
  selectedFile,
  previewWriteGateRef,
  activeDialog,
  onCloseDialog,
  onReloadDrafts,
}: WorkspaceStageD1DialogsProps) {
  const { t } = useTranslation()
  const fileContent = useWikiStore((s) => s?.fileContent ?? "")
  const fileContentPath = useWikiStore((s) => s?.fileContentPath ?? null)
  const dataVersion = useWikiStore((s) => s?.dataVersion ?? 0)
  const { markDirty } = useEditorUnsavedSignal(dataVersion)
  const chapterParts = useMemo(() => splitChapterEditableParts(fileContent), [fileContent])
  const chapterTitle = useMemo(() => {
    const heading = chapterParts.heading.trim()
    return heading || (selectedFile ? getFileName(selectedFile).replace(/\.md$/i, "") : "")
  }, [chapterParts.heading, selectedFile])

  const recovery = useWorkspaceCrashRecovery(
    projectPath,
    selectedFile,
    fileContent,
    fileContentPath,
    dataVersion,
  )
  const cherryPickDrafts = useCherryPickDrafts(
    projectPath,
    selectedFile,
    chapterTitle,
    chapterParts.chapterNumberFromFm,
    activeDialog === "cherryPick",
  )
  const { loadProofreadCanonNames, handleProofreadJump, handleProofreadReplace } = useProofreadDialogHandlers({
    projectPath,
    selectedFile,
    fileContent,
    previewWriteGateRef,
    markDirty,
  })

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
            initialText={chapterParts.afterFrontmatter}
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
            chapterName={chapterTitle || t("workspace.untitled")}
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
              text={chapterParts.body}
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
