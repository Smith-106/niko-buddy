// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { Dispatch, MutableRefObject, SetStateAction } from "react"
import type { TFunction } from "i18next"
import { deleteFile, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { getNextChapterNumber, invalidateChapterCache } from "@/lib/novel/chapter"
import type {
  BatchBudgetLedger,
  BatchExtractBudgetPlan,
  BatchExtractQueueState,
  SnapshotScanResult,
} from "@/lib/novel/snapshot-scanner"
import { getFileName, normalizePath } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import { makeChapterFileName, makeDefaultChapterTitle } from "@/lib/wiki-filename"
import { useWikiStore } from "@/stores/wiki-store"
import { syncMovedFts } from "./knowledge-tree-actions"
import {
  coordinateChapterRelocation,
  getChapterWriteCoordinator,
  getDirName,
  getUniquePagePath,
  parsePageInfo,
  updatePageTitleContent,
} from "./knowledge-tree-helpers"
import {
  discardBatchExtractionDrafts,
  getBatchExtractQueue,
  resetCorruptBatchExtractionDrafts,
  setAsideUncertainBatchDrafts,
} from "./sidebar-panel-import"

export type SnapshotScannerModule = typeof import("@/lib/novel/snapshot-scanner")

export interface BatchExtractScanScope {
  open: boolean
  projectPath: string
}

export interface BatchExtractPreviewData {
  plan: BatchExtractBudgetPlan
  ledger: BatchBudgetLedger
  chapters: number[]
}

export type BatchRunningAction = "extract" | "accept" | "discard" | null
export type BatchPendingConfirm = "discard" | "resetCorrupt" | "setAside" | null

export interface RelocateDuplicateChapterParams {
  projectPath: string
  filePath: string
  currentChapter: number
  scan: SnapshotScanResult | null
  busy: boolean
  scanning: boolean
  scanScopeRef: MutableRefObject<BatchExtractScanScope>
  setRelocatingPath: Dispatch<SetStateAction<string | null>>
  setStatusMessage: Dispatch<SetStateAction<string>>
  setScanGeneration: Dispatch<SetStateAction<number>>
  t: TFunction
}

/** 将同章号冲突副本顺延至下一个可用章号并触发重新扫库。 */
export async function relocateDuplicateChapter(params: RelocateDuplicateChapterParams): Promise<void> {
  const {
    projectPath, filePath, currentChapter, scan, busy, scanning,
    scanScopeRef, setRelocatingPath, setStatusMessage, setScanGeneration, t,
  } = params
  if (busy || scanning) return
  const scopeAtStart = scanScopeRef.current
  const normalizedFrom = normalizePath(filePath)
  setRelocatingPath(normalizedFrom)
  setStatusMessage("")
  try {
    const renameIntent = getChapterWriteCoordinatorSafe(normalizedFrom)
    let nextFromDisk = 1
    try {
      nextFromDisk = await getNextChapterNumber(projectPath)
    } catch (err) {
      console.warn("[BatchExtractScopeDialog] getNextChapterNumber fallback:", toErrorMessage(err))
    }
    const maxKnown = Math.max(0, currentChapter, ...(scan?.chapters ?? []), ...(scan?.excluded?.duplicateChapters ?? []))
    const nextChapterNumber = Math.max(nextFromDisk, maxKnown + 1)
    const rawContent = await readFile(normalizedFrom)
    const parsed = parsePageInfo(normalizedFrom, getFileName(normalizedFrom), rawContent)
    const nextTitle = makeDefaultChapterTitle(nextChapterNumber, parsed?.title ?? "")
    const targetFileName = makeChapterFileName(nextTitle, nextChapterNumber)
    const targetPath = normalizePath(
      await getUniquePagePath(getDirName(normalizedFrom), targetFileName, normalizedFrom),
    )

    const outcome = await coordinateChapterRelocation({
      kind: "tree-rename",
      fromPath: normalizedFrom,
      toPath: targetPath,
      intent: renameIntent,
      rebindTaint: { projectPath, chapterNumber: nextChapterNumber },
      run: async ({ markRelocated }) => {
        const latestContent = await readFile(normalizedFrom)
        const updatedContent = updatePageTitleContent(latestContent, nextTitle, nextChapterNumber)
        await writeFileAtomic(targetPath, updatedContent)
        if (targetPath !== normalizedFrom) {
          await deleteFile(normalizedFrom)
          markRelocated()
          const storeState = useWikiStore.getState()
          if (storeState.selectedFile && normalizePath(storeState.selectedFile) === normalizedFrom) {
            storeState.setSelectedFile?.(targetPath)
          }
        }
      },
    })

    if (scopeAtStart !== scanScopeRef.current) return
    if (outcome.status !== "committed") {
      toast.error(outcome.status === "relocated" ? "该章节已发生重命名或移动，请刷新后重试" : "该章节正在被保存或采纳，请稍后重试")
      return
    }

    syncMovedFts(projectPath, normalizedFrom, targetPath)
    invalidateChapterCache(projectPath)
    try {
      const tree = await listDirectory(normalizePath(projectPath))
      useWikiStore.getState().setFileTree?.(tree)
    } catch (treeErr) {
      console.warn("[BatchExtractScopeDialog] refresh tree warning:", toErrorMessage(treeErr))
    }
    useWikiStore.getState().bumpDataVersion?.()
    const msg = t("extract.batchDuplicateRelocated", {
      from: currentChapter,
      to: nextChapterNumber,
      defaultValue: `已将第 ${currentChapter} 章副本顺延为第 ${nextChapterNumber} 章，正在重新扫描…`,
    })
    setStatusMessage(msg)
    toast.success(msg)
    setScanGeneration((generation) => generation + 1)
  } catch (error) {
    if (scopeAtStart === scanScopeRef.current) {
      const msg = t("extract.batchDuplicateRelocateFailed", {
        message: toErrorMessage(error),
        defaultValue: `顺延章号失败：${toErrorMessage(error)}`,
      })
      setStatusMessage(msg)
      toast.error(msg)
    }
  } finally {
    if (scopeAtStart === scanScopeRef.current) setRelocatingPath(null)
  }
}

function getChapterWriteCoordinatorSafe(normalizedFrom: string) {
  return getChapterWriteCoordinator().captureIntent("tree-rename", normalizedFrom)
}

export interface RunBatchStartParams {
  projectPath: string
  preview: BatchExtractPreviewData | null
  busy: boolean
  readyCount: number
  uncertainCount: number
  budget: number
  scan: SnapshotScanResult | null
  scanScopeRef: MutableRefObject<BatchExtractScanScope>
  setPendingConfirm: Dispatch<SetStateAction<BatchPendingConfirm>>
  setStatusMessage: Dispatch<SetStateAction<string>>
  setRunning: Dispatch<SetStateAction<BatchRunningAction>>
  setQueue: Dispatch<SetStateAction<BatchExtractQueueState | null>>
  t: TFunction
}

/** 触发批量记忆提取任务（产出的结果先进入 pending/ready 草稿账本）。 */
export async function runBatchStartAction(params: RunBatchStartParams): Promise<void> {
  const {
    projectPath, preview, busy, readyCount, uncertainCount, budget, scan,
    scanScopeRef, setPendingConfirm, setStatusMessage, setRunning, setQueue, t,
  } = params
  if (!preview || busy || readyCount > 0 || uncertainCount > 0 || preview.plan.admitted.length === 0) return
  setPendingConfirm(null)
  setStatusMessage("")
  setRunning("extract")
  const scopeAtStart = scanScopeRef.current
  try {
    const { runBatchMemoryExtraction } = await import("./sidebar-panel-import")
    const result = await runBatchMemoryExtraction({
      projectPath,
      chapters: preview.chapters,
      budget,
      paths: scan?.paths,
    })
    if (scopeAtStart !== scanScopeRef.current) return
    setQueue(getBatchExtractQueue(projectPath))
    const message = result.cancelled
      ? t("extract.batchCancelled", { completed: result.completed, total: result.admitted.length })
      : t("extract.batchDone", { completed: result.completed, failed: result.failed })
    setStatusMessage(message)
    if (result.cancelled || result.failed > 0) toast.info(message)
    else toast.success(message)
  } catch (err) {
    if (scopeAtStart !== scanScopeRef.current) return
    const message = t("extract.batchFailed", { message: toErrorMessage(err) })
    setStatusMessage(message)
    toast.error(message)
    setQueue(getBatchExtractQueue(projectPath))
  } finally {
    if (scopeAtStart === scanScopeRef.current) setRunning(null)
  }
}

export interface RunBatchAcceptParams {
  projectPath: string
  busy: boolean
  scanning: boolean
  readyCount: number
  queue: BatchExtractQueueState | null
  scannerRef: MutableRefObject<SnapshotScannerModule | null>
  scanScopeRef: MutableRefObject<BatchExtractScanScope>
  scopeAtStart: BatchExtractScanScope
  setPendingConfirm: Dispatch<SetStateAction<BatchPendingConfirm>>
  setStatusMessage: Dispatch<SetStateAction<string>>
  setRunning: Dispatch<SetStateAction<BatchRunningAction>>
  setQueue: Dispatch<SetStateAction<BatchExtractQueueState | null>>
  setScan: Dispatch<SetStateAction<SnapshotScanResult | null>>
  setScanError: Dispatch<SetStateAction<string | null>>
  setScanning: Dispatch<SetStateAction<boolean>>
  t: TFunction
}

async function rescanAfterBatchAccept(params: RunBatchAcceptParams): Promise<void> {
  const { projectPath, scannerRef, scanScopeRef, scopeAtStart, setScan, setScanError, setScanning, setRunning } = params
  if (scopeAtStart !== scanScopeRef.current) return
  const scanner = scannerRef.current
  setScan(null)
  setScanError(null)
  if (scanner) {
    setScanning(true)
    try {
      const next = await scanner.scanFinalChapterBackfill(projectPath)
      if (scopeAtStart === scanScopeRef.current) setScan(next)
    } catch (error) {
      if (scopeAtStart === scanScopeRef.current) setScanError(toErrorMessage(error))
    }
  }
  if (scopeAtStart === scanScopeRef.current) {
    setScanning(false)
    setRunning(null)
  }
}

/** 将已 ready 的批量提取草稿回填正式记忆并在结束时重扫待补状态。 */
export async function runBatchAcceptAction(params: RunBatchAcceptParams): Promise<void> {
  const {
    projectPath, busy, scanning, readyCount, queue, scanScopeRef, scopeAtStart,
    setPendingConfirm, setStatusMessage, setRunning, setQueue, t,
  } = params
  if (busy || scanning || !queue || readyCount === 0) return
  setPendingConfirm(null)
  setStatusMessage("")
  setRunning("accept")
  try {
    const { acceptBatchExtractionDrafts } = await import("./sidebar-panel-import")
    const result = await acceptBatchExtractionDrafts({ projectPath, expectedQueue: queue })
    if (scopeAtStart !== scanScopeRef.current) return
    setQueue(getBatchExtractQueue(projectPath))
    const message = result.failed.length
      ? t("extract.batchAcceptIncomplete", { accepted: result.accepted.length, failed: result.failed.length })
      : t("extract.batchAccepted", { count: result.accepted.length })
    setStatusMessage(message)
    if (result.accepted.length > 0 && result.failed.length === 0) toast.success(message)
    else toast.info(message)
  } catch (err) {
    if (scopeAtStart !== scanScopeRef.current) return
    const message = t("extract.batchFailed", { message: toErrorMessage(err) })
    setStatusMessage(message)
    toast.error(message)
    setQueue(getBatchExtractQueue(projectPath))
  } finally {
    await rescanAfterBatchAccept(params)
  }
}

interface BatchQueueDraftActionParams {
  canRun: boolean
  task: () => Promise<boolean>
  doneKey: string
  projectPath: string
  scanScopeRef: MutableRefObject<BatchExtractScanScope>
  setPendingConfirm: Dispatch<SetStateAction<BatchPendingConfirm>>
  setRunning: Dispatch<SetStateAction<BatchRunningAction>>
  setQueue: Dispatch<SetStateAction<BatchExtractQueueState | null>>
  setStatusMessage: Dispatch<SetStateAction<string>>
  t: TFunction
}

async function runBatchQueueDraftAction(params: BatchQueueDraftActionParams): Promise<void> {
  const { canRun, task, doneKey, projectPath, scanScopeRef, setPendingConfirm, setRunning, setQueue, setStatusMessage, t } = params
  if (!canRun) return
  setPendingConfirm(null)
  const scopeAtStart = scanScopeRef.current
  setRunning("discard")
  try {
    const changed = await task()
    if (scopeAtStart !== scanScopeRef.current) return
    setQueue(getBatchExtractQueue(projectPath))
    setStatusMessage(t(changed ? doneKey : "extract.batchQueueChanged"))
  } catch (err) {
    if (scopeAtStart === scanScopeRef.current) {
      setStatusMessage(t("extract.batchFailed", { message: toErrorMessage(err) }))
    }
  } finally {
    if (scopeAtStart === scanScopeRef.current) setRunning(null)
  }
}

export interface UseBatchExtractActionsParams {
  projectPath: string
  onClose: () => void
  scan: SnapshotScanResult | null
  preview: BatchExtractPreviewData | null
  queue: BatchExtractQueueState | null
  budget: number
  busy: boolean
  scanning: boolean
  readyCount: number
  uncertainCount: number
  corruptFingerprint: string | null
  outcomes: NonNullable<BatchExtractQueueState["previousOutcomes"]>
  scannerRef: MutableRefObject<SnapshotScannerModule | null>
  scanScopeRef: MutableRefObject<BatchExtractScanScope>
  setScan: Dispatch<SetStateAction<SnapshotScanResult | null>>
  setScanError: Dispatch<SetStateAction<string | null>>
  setScanning: Dispatch<SetStateAction<boolean>>
  setRelocatingPath: Dispatch<SetStateAction<string | null>>
  setRunning: Dispatch<SetStateAction<BatchRunningAction>>
  setPendingConfirm: Dispatch<SetStateAction<BatchPendingConfirm>>
  setScanGeneration: Dispatch<SetStateAction<number>>
  setQueue: Dispatch<SetStateAction<BatchExtractQueueState | null>>
  setStatusMessage: Dispatch<SetStateAction<string>>
  t: TFunction
}

/** 聚合批量提取弹层的操作回调与竞态守卫。 */
export function useBatchExtractActions(params: UseBatchExtractActionsParams) {
  const {
    projectPath, onClose, scan, preview, queue, budget, busy, scanning, readyCount, uncertainCount,
    corruptFingerprint, outcomes, scannerRef, scanScopeRef, setScan, setScanError, setScanning,
    setRelocatingPath, setRunning, setPendingConfirm, setScanGeneration, setQueue, setStatusMessage, t,
  } = params

  const handleLocateDuplicate = (filePath: string) => {
    useWikiStore.getState().setSelectedFile?.(normalizePath(filePath))
    onClose()
  }

  const handleRelocateDuplicate = (filePath: string, currentChapter: number) =>
    relocateDuplicateChapter({
      projectPath, filePath, currentChapter, scan, busy, scanning,
      scanScopeRef, setRelocatingPath, setStatusMessage, setScanGeneration, t,
    })

  const handleStart = () =>
    runBatchStartAction({
      projectPath, preview, busy, readyCount, uncertainCount, budget, scan,
      scanScopeRef, setPendingConfirm, setStatusMessage, setRunning, setQueue, t,
    })

  const handleAccept = () =>
    runBatchAcceptAction({
      projectPath, busy, scanning, readyCount, queue, scannerRef, scanScopeRef,
      scopeAtStart: scanScopeRef.current, setPendingConfirm, setStatusMessage, setRunning,
      setQueue, setScan, setScanError, setScanning, t,
    })

  const handleDiscard = () =>
    runBatchQueueDraftAction({
      canRun: Boolean(!busy && !scanning && queue && readyCount > 0),
      task: () => discardBatchExtractionDrafts(projectPath, queue!),
      doneKey: "extract.batchDiscarded",
      projectPath, scanScopeRef, setPendingConfirm, setRunning, setQueue, setStatusMessage, t,
    })

  const handleResetCorruptArtifact = async () => {
    if (busy || scanning || !corruptFingerprint) return
    setPendingConfirm(null)
    const scopeAtStart = scanScopeRef.current
    setRunning("discard")
    try {
      const backup = await resetCorruptBatchExtractionDrafts(projectPath, corruptFingerprint)
      if (scopeAtStart !== scanScopeRef.current) return
      toast.success(t("extract.batchResetCorruptDone", { path: backup }))
      setScanGeneration((generation) => generation + 1)
    } catch (err) {
      if (scopeAtStart === scanScopeRef.current) setScanError(toErrorMessage(err))
    } finally {
      if (scopeAtStart === scanScopeRef.current) setRunning(null)
    }
  }

  const handleSetAside = () =>
    runBatchQueueDraftAction({
      canRun: Boolean(!busy && !scanning && queue && uncertainCount > 0),
      task: () => setAsideUncertainBatchDrafts(projectPath, queue!),
      doneKey: "extract.batchSetAsideDone",
      projectPath, scanScopeRef, setPendingConfirm, setRunning, setQueue, setStatusMessage, t,
    })

  const handleCopyReceipts = async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify(outcomes, null, 2))
      setStatusMessage(t("extract.batchReceiptsCopied"))
    } catch (err) {
      setStatusMessage(t("extract.batchFailed", { message: toErrorMessage(err) }))
    }
  }

  return {
    handleLocateDuplicate,
    handleRelocateDuplicate,
    handleStart,
    handleAccept,
    handleDiscard,
    handleResetCorruptArtifact,
    handleSetAside,
    handleCopyReceipts,
  }
}
