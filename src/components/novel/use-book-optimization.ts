// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 整书质量门优化面板状态与动作 Hook。
 */

import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import { useWikiStore } from "@/stores/wiki-store"
import {
  acceptBookOptimizationDrafts,
  createBookOptimizationPresetPolicy,
  deriveRemainingOptimizationQueue,
  discardBookOptimizationBatch,
  listBookOptimizationDrafts,
  loadBookOptimizationState,
  normalizeBookOptimizationPolicy,
  rejectBookOptimizationDraft,
  runBookOptimization,
  runBookOptimizationPreflight,
  type BookOptimizationAcceptResult,
  type BookOptimizationDraftArtifact,
  type BookOptimizationPolicy,
  type BookOptimizationPreflightReport,
  type BookOptimizationProgress,
  type BookOptimizationState,
  type BookOptimizationSummary,
} from "@/lib/novel/book-optimization"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig, NovelConfig } from "@/types/app-config"

export type BookOptimizationConfirmKind =
  | "accept_ready"
  | "accept_with_manual"
  | "discard"
  | { kind: "accept_single"; chapterNumber: number; allowManualReview: boolean }
  | { kind: "reject_single"; chapterNumber: number }
  | null
export type BookOptimizationBusyAction = "preflight" | "run" | "accept" | "reject" | "discard" | null

export interface UseBookOptimizationResult {
  projectPath: string
  policy: BookOptimizationPolicy
  preflight: BookOptimizationPreflightReport | null
  state: BookOptimizationState | null
  drafts: BookOptimizationDraftArtifact[]
  progress: BookOptimizationProgress | null
  summary: BookOptimizationSummary | null
  lastAcceptResult: BookOptimizationAcceptResult | null
  busyAction: BookOptimizationBusyAction
  statusMessage: string
  errorMessage: string
  previewDraft: BookOptimizationDraftArtifact | null
  pendingConfirm: BookOptimizationConfirmKind
  hasResumableBatch: boolean
  remainingCount: number
  readyCount: number
  manualReviewCount: number
  applyPreset: (preset: "legacy_polish" | "serial_threshold_repair") => void
  updatePolicy: (patch: Partial<BookOptimizationPolicy>) => void
  handlePreflight: () => Promise<void>
  handleStartBatch: (forceFresh: boolean) => Promise<void>
  handleAbortBatch: () => void
  handleAcceptChapters: (chapterNumbers?: number[], allowManualReview?: boolean) => Promise<void>
  handleRejectChapter: (chapterNumber: number) => Promise<void>
  handleDiscardBatch: () => Promise<void>
  setPreviewDraft: (draft: BookOptimizationDraftArtifact | null) => void
  setPendingConfirm: (kind: BookOptimizationConfirmKind) => void
  refreshPersisted: () => Promise<void>
}

interface ActionDeps {
  projectPath: string
  projectPathRef: MutableRefObject<string>
  mountedRef: MutableRefObject<boolean>
  actionSeqRef: MutableRefObject<number>
  policy: BookOptimizationPolicy
  preflight: BookOptimizationPreflightReport | null
  llmConfig: LlmConfig
  novelConfig: NovelConfig
  busyActionRef: MutableRefObject<BookOptimizationBusyAction>
  abortRef: MutableRefObject<AbortController | null>
  acceptAbortRef: MutableRefObject<AbortController | null>
  setPreflight: Dispatch<SetStateAction<BookOptimizationPreflightReport | null>>
  setProgress: Dispatch<SetStateAction<BookOptimizationProgress | null>>
  setSummary: Dispatch<SetStateAction<BookOptimizationSummary | null>>
  setLastAcceptResult: Dispatch<SetStateAction<BookOptimizationAcceptResult | null>>
  setBusyAction: Dispatch<SetStateAction<BookOptimizationBusyAction>>
  setStatusMessage: Dispatch<SetStateAction<string>>
  setErrorMessage: Dispatch<SetStateAction<string>>
  setPreviewDraft: Dispatch<SetStateAction<BookOptimizationDraftArtifact | null>>
  setPendingConfirm: Dispatch<SetStateAction<BookOptimizationConfirmKind>>
  refreshPersisted: () => Promise<void>
}

function isStaleAction(deps: ActionDeps, startedPath: string, seq: number): boolean {
  return (
    !deps.mountedRef.current ||
    deps.projectPathRef.current !== startedPath ||
    deps.actionSeqRef.current !== seq
  )
}

function tryBeginBusyAction(
  d: ActionDeps,
  action: Exclude<BookOptimizationBusyAction, null>,
): { startedPath: string; seq: number } | null {
  if (!d.projectPath || !d.mountedRef.current || d.busyActionRef.current !== null) return null
  const startedPath = d.projectPath
  const seq = ++d.actionSeqRef.current
  d.busyActionRef.current = action
  d.setBusyAction(action)
  return { startedPath, seq }
}

function finishBusyAction(deps: ActionDeps, startedPath: string, seq: number): void {
  if (isStaleAction(deps, startedPath, seq)) return
  deps.busyActionRef.current = null
  deps.setBusyAction(null)
}

function formatAcceptErrors(
  errors: ReadonlyArray<{ chapterNumber: number; reason: string; error: string }>,
  separator: string,
): string {
  return errors
    .map((item) => {
      const detail = item.error.trim() || item.reason
      return `#${item.chapterNumber} (${item.reason}): ${detail}`
    })
    .join(separator)
}

async function safeRefreshAfterActionError(
  depsRef: MutableRefObject<ActionDeps>,
  startedPath: string,
  seq: number,
  action: "accept" | "reject" | "discard",
): Promise<void> {
  if (isStaleAction(depsRef.current, startedPath, seq)) return
  try {
    await depsRef.current.refreshPersisted()
  } catch (refreshErr) {
    logger.warn("use-book-optimization", `refreshPersisted failed after ${action} error`, {
      projectPath: startedPath,
      error: toErrorMessage(refreshErr),
    })
  }
}

async function loadPersistedBookOptimization(
  targetPath: string,
  isStale: () => boolean,
): Promise<{ state: BookOptimizationState | null; drafts: BookOptimizationDraftArtifact[] } | null> {
  const loadedState = await loadBookOptimizationState(targetPath).catch((err) => {
    logger.warn("use-book-optimization", "loadBookOptimizationState failed", {
      projectPath: targetPath,
      error: toErrorMessage(err),
    })
    return null
  })
  if (isStale()) return null
  if (!loadedState || loadedState.phase === "idle" || !loadedState.batchId) {
    return { state: loadedState, drafts: [] }
  }
  const rawDrafts = await listBookOptimizationDrafts(targetPath, loadedState.batchId).catch((err) => {
    logger.warn("use-book-optimization", "listBookOptimizationDrafts failed", {
      projectPath: targetPath,
      batchId: loadedState.batchId,
      error: toErrorMessage(err),
    })
    return []
  })
  if (isStale()) return null
  return {
    state: loadedState,
    drafts: rawDrafts.filter((draft) => draft.batchId === loadedState.batchId),
  }
}

function deriveOptimizationCounts(state: BookOptimizationState | null) {
  const remainingCount = state ? deriveRemainingOptimizationQueue(state).length : 0
  const hasResumableBatch = Boolean(state && state.phase !== "idle" && remainingCount > 0)
  const perChapterValues = state ? Object.values(state.perChapter) : []
  const readyCount = perChapterValues.filter((ch) => ch.status === "ready").length
  const manualReviewCount = perChapterValues.filter((ch) => ch.status === "manual_review").length
  return { remainingCount, hasResumableBatch, readyCount, manualReviewCount }
}

function mergeBookOptimizationPolicyPatch(
  prev: BookOptimizationPolicy,
  patch: Partial<BookOptimizationPolicy>,
): BookOptimizationPolicy {
  return normalizeBookOptimizationPolicy({
    ...prev,
    ...patch,
    p0: patch.p0 ? { ...prev.p0, ...patch.p0 } : prev.p0,
    p1: patch.p1 ? { ...prev.p1, ...patch.p1 } : prev.p1,
    p2: patch.p2 ? { ...prev.p2, ...patch.p2 } : prev.p2,
  })
}

function invalidateInFlightOptimizationWork(refs: {
  actionSeqRef: MutableRefObject<number>
  refreshSeqRef: MutableRefObject<number>
  busyActionRef: MutableRefObject<BookOptimizationBusyAction>
  abortRef: MutableRefObject<AbortController | null>
  acceptAbortRef: MutableRefObject<AbortController | null>
}): void {
  refs.actionSeqRef.current += 1
  refs.refreshSeqRef.current += 1
  refs.busyActionRef.current = null
  refs.abortRef.current?.abort()
  refs.abortRef.current = null
  refs.acceptAbortRef.current?.abort()
  refs.acceptAbortRef.current = null
}

function useBookOptimizationRunActions(
  depsRef: MutableRefObject<ActionDeps>,
  tRef: MutableRefObject<ReturnType<typeof useTranslation>["t"]>,
) {
  const handlePreflight = useCallback(async () => {
    const d = depsRef.current
    const ctx = tryBeginBusyAction(d, "preflight")
    if (!ctx) return
    const { startedPath, seq } = ctx
    d.setErrorMessage("")
    d.setStatusMessage(tRef.current("reviewCenter.bookOptimization.preflightRunning"))
    try {
      const report = await runBookOptimizationPreflight(startedPath, d.policy)
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setPreflight(report)
      depsRef.current.setStatusMessage(
        tRef.current("reviewCenter.bookOptimization.preflightDone", {
          total: report.totalChapters,
          flagged: report.flaggedChapters,
          missing: report.missingSnapshotChapters.length,
        }),
      )
    } catch (err) {
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setErrorMessage(toErrorMessage(err))
      depsRef.current.setStatusMessage("")
    } finally {
      finishBusyAction(depsRef.current, startedPath, seq)
    }
  }, [depsRef, tRef])

  const handleStartBatch = useCallback(async (forceFresh: boolean) => {
    const d = depsRef.current
    const ctx = tryBeginBusyAction(d, "run")
    if (!ctx) return
    const { startedPath, seq } = ctx
    const controller = new AbortController()
    d.abortRef.current = controller
    d.setErrorMessage("")
    d.setPendingConfirm(null)
    d.setStatusMessage(tRef.current("reviewCenter.bookOptimization.batchRunning"))
    try {
      const result = await runBookOptimization(startedPath, {
        policy: d.policy,
        llmConfig: d.llmConfig,
        novelConfig: d.novelConfig,
        preflight: d.preflight ?? undefined,
        forceFresh,
        signal: controller.signal,
        onProgress: (next) => {
          if (!isStaleAction(depsRef.current, startedPath, seq)) depsRef.current.setProgress(next)
        },
      })
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setSummary(result)
      await depsRef.current.refreshPersisted()
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setStatusMessage(
        tRef.current("reviewCenter.bookOptimization.batchDone", {
          passed: result.passed,
          ready: result.ready,
          manual: result.manualReview,
          failed: result.failed.length,
        }),
      )
    } catch (err) {
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setErrorMessage(toErrorMessage(err))
      depsRef.current.setStatusMessage("")
    } finally {
      if (depsRef.current.abortRef.current === controller) depsRef.current.abortRef.current = null
      finishBusyAction(depsRef.current, startedPath, seq)
    }
  }, [depsRef, tRef])

  const handleAbortBatch = useCallback(() => {
    depsRef.current.abortRef.current?.abort()
    depsRef.current.setStatusMessage(tRef.current("reviewCenter.bookOptimization.abortRequested"))
  }, [depsRef, tRef])

  return { handlePreflight, handleStartBatch, handleAbortBatch }
}

function useBookOptimizationReviewActions(
  depsRef: MutableRefObject<ActionDeps>,
  tRef: MutableRefObject<ReturnType<typeof useTranslation>["t"]>,
) {
  const handleAcceptChapters = useCallback(async (chapterNumbers?: number[], allowManualReview = false) => {
    const d = depsRef.current
    const ctx = tryBeginBusyAction(d, "accept")
    if (!ctx) return
    const { startedPath, seq } = ctx
    const controller = new AbortController()
    d.acceptAbortRef.current?.abort()
    d.acceptAbortRef.current = controller
    d.setErrorMessage("")
    d.setPendingConfirm(null)
    d.setStatusMessage(tRef.current("reviewCenter.bookOptimization.acceptWorking"))
    try {
      const result = await acceptBookOptimizationDrafts(startedPath, {
        chapterNumbers,
        allowManualReview,
        ingestAfterAccept: d.policy.ingestAfterAccept,
        signal: controller.signal,
      })
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setLastAcceptResult(result)
      await depsRef.current.refreshPersisted()
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setPreviewDraft(null)
      depsRef.current.setStatusMessage(
        tRef.current("reviewCenter.bookOptimization.acceptDone", {
          accepted: result.accepted,
          conflicts: result.conflicts.length,
          ingested: result.ingestResults.filter((r) => r.status === "ok").length,
        }),
      )
      const acceptErrors = result.errors ?? []
      if (acceptErrors.length > 0) {
        const rawSeparator = tRef.current("reviewCenter.bookOptimization.listSeparator")
        const separator =
          rawSeparator && rawSeparator !== "reviewCenter.bookOptimization.listSeparator" ? rawSeparator : "; "
        depsRef.current.setErrorMessage(formatAcceptErrors(acceptErrors, separator))
      }
    } catch (err) {
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setErrorMessage(toErrorMessage(err))
      depsRef.current.setStatusMessage("")
      await safeRefreshAfterActionError(depsRef, startedPath, seq, "accept")
    } finally {
      if (depsRef.current.acceptAbortRef.current === controller) {
        depsRef.current.acceptAbortRef.current = null
      }
      finishBusyAction(depsRef.current, startedPath, seq)
    }
  }, [depsRef, tRef])

  const handleRejectChapter = useCallback(async (chapterNumber: number) => {
    const d = depsRef.current
    const ctx = tryBeginBusyAction(d, "reject")
    if (!ctx) return
    const { startedPath, seq } = ctx
    d.setErrorMessage("")
    d.setPendingConfirm(null)
    try {
      await rejectBookOptimizationDraft(startedPath, chapterNumber)
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      await depsRef.current.refreshPersisted()
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setPreviewDraft((prev) => (prev?.chapterNumber === chapterNumber ? null : prev))
      depsRef.current.setStatusMessage(tRef.current("reviewCenter.bookOptimization.rejectDone", { chapter: chapterNumber }))
    } catch (err) {
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setErrorMessage(toErrorMessage(err))
      depsRef.current.setStatusMessage("")
      await safeRefreshAfterActionError(depsRef, startedPath, seq, "reject")
    } finally {
      finishBusyAction(depsRef.current, startedPath, seq)
    }
  }, [depsRef, tRef])

  const handleDiscardBatch = useCallback(async () => {
    const d = depsRef.current
    const ctx = tryBeginBusyAction(d, "discard")
    if (!ctx) return
    const { startedPath, seq } = ctx
    d.setErrorMessage("")
    d.setPendingConfirm(null)
    try {
      await discardBookOptimizationBatch(startedPath)
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setSummary(null)
      depsRef.current.setProgress(null)
      depsRef.current.setLastAcceptResult(null)
      depsRef.current.setPreviewDraft(null)
      await depsRef.current.refreshPersisted()
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setStatusMessage(tRef.current("reviewCenter.bookOptimization.discardDone"))
    } catch (err) {
      if (isStaleAction(depsRef.current, startedPath, seq)) return
      depsRef.current.setErrorMessage(toErrorMessage(err))
      await safeRefreshAfterActionError(depsRef, startedPath, seq, "discard")
    } finally {
      finishBusyAction(depsRef.current, startedPath, seq)
    }
  }, [depsRef, tRef])

  return { handleAcceptChapters, handleRejectChapter, handleDiscardBatch }
}

function useBookOptimizationActions(deps: ActionDeps) {
  const { t } = useTranslation()
  const depsRef = useRef(deps)
  depsRef.current = deps
  const tRef = useRef(t)
  tRef.current = t

  return {
    ...useBookOptimizationRunActions(depsRef, tRef),
    ...useBookOptimizationReviewActions(depsRef, tRef),
  }
}

export function useBookOptimization(): UseBookOptimizationResult {
  const { t } = useTranslation()
  const projectPath = useWikiStore((s) => s.project?.path ?? "")
  const llmConfig = useWikiStore((s) => s.llmConfig)
  const novelConfig = useWikiStore((s) => s.novelConfig)
  const pendingPreset = useWikiStore((s) => s.pendingBookOptimizationPreset)
  const consumePendingPreset = useWikiStore((s) => s.consumePendingBookOptimizationPreset)

  const [policy, setPolicy] = useState<BookOptimizationPolicy>(() =>
    createBookOptimizationPresetPolicy("serial_threshold_repair"),
  )
  const [preflight, setPreflight] = useState<BookOptimizationPreflightReport | null>(null)
  const [state, setState] = useState<BookOptimizationState | null>(null)
  const [drafts, setDrafts] = useState<BookOptimizationDraftArtifact[]>([])
  const [progress, setProgress] = useState<BookOptimizationProgress | null>(null)
  const [summary, setSummary] = useState<BookOptimizationSummary | null>(null)
  const [lastAcceptResult, setLastAcceptResult] = useState<BookOptimizationAcceptResult | null>(null)
  const [busyAction, setBusyAction] = useState<BookOptimizationBusyAction>(null)
  const [statusMessage, setStatusMessage] = useState("")
  const [errorMessage, setErrorMessage] = useState("")
  const [previewDraft, setPreviewDraft] = useState<BookOptimizationDraftArtifact | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<BookOptimizationConfirmKind>(null)

  const mountedRef = useRef(true)
  const busyActionRef = useRef<BookOptimizationBusyAction>(null)
  const abortRef = useRef<AbortController | null>(null)
  const acceptAbortRef = useRef<AbortController | null>(null)
  const refreshSeqRef = useRef(0)
  const actionSeqRef = useRef(0)
  const projectPathRef = useRef(projectPath)
  projectPathRef.current = projectPath
  const pendingPresetRef = useRef(pendingPreset)
  pendingPresetRef.current = pendingPreset
  const suppressPolicyRestoreRef = useRef(Boolean(pendingPreset))
  const prevProjectPathRef = useRef(projectPath)
  if (pendingPreset) {
    suppressPolicyRestoreRef.current = true
  }

  const refreshPersisted = useCallback(async () => {
    const seq = ++refreshSeqRef.current
    const targetPath = projectPath
    const isStale = () =>
      !mountedRef.current || seq !== refreshSeqRef.current || projectPathRef.current !== targetPath
    if (!targetPath) {
      if (!isStale()) {
        setState(null)
        setDrafts([])
      }
      return
    }
    const loaded = await loadPersistedBookOptimization(targetPath, isStale)
    if (!loaded || isStale()) return
    setState(loaded.state)
    setDrafts(loaded.drafts)
    if (loaded.state?.policy && !suppressPolicyRestoreRef.current) {
      setPolicy(normalizeBookOptimizationPolicy(loaded.state.policy))
    }
  }, [projectPath])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      invalidateInFlightOptimizationWork({ actionSeqRef, refreshSeqRef, busyActionRef, abortRef, acceptAbortRef })
    }
  }, [])

  useEffect(() => {
    if (prevProjectPathRef.current !== projectPath) {
      prevProjectPathRef.current = projectPath
      invalidateInFlightOptimizationWork({ actionSeqRef, refreshSeqRef, busyActionRef, abortRef, acceptAbortRef })
      suppressPolicyRestoreRef.current = Boolean(pendingPresetRef.current)
      if (!pendingPresetRef.current) {
        setPolicy(createBookOptimizationPresetPolicy("serial_threshold_repair"))
      }
      setBusyAction(null)
      setPreflight(null)
      setProgress(null)
      setSummary(null)
      setLastAcceptResult(null)
      setStatusMessage("")
      setErrorMessage("")
      setPreviewDraft(null)
      setPendingConfirm(null)
    }
    void refreshPersisted()
  }, [projectPath, refreshPersisted])

  const tRef = useRef(t)
  tRef.current = t

  useEffect(() => {
    if (!pendingPreset) return
    suppressPolicyRestoreRef.current = true
    setPolicy(createBookOptimizationPresetPolicy(pendingPreset))
    setPreflight(null)
    setStatusMessage(
      pendingPreset === "legacy_polish"
        ? tRef.current("reviewCenter.bookOptimization.presetAppliedLegacy")
        : tRef.current("reviewCenter.bookOptimization.presetAppliedSerial"),
    )
    consumePendingPreset()
  }, [pendingPreset, consumePendingPreset])

  const applyPreset = useCallback((preset: "legacy_polish" | "serial_threshold_repair") => {
    suppressPolicyRestoreRef.current = true
    setPolicy(createBookOptimizationPresetPolicy(preset))
    setErrorMessage("")
  }, [])

  const updatePolicy = useCallback((patch: Partial<BookOptimizationPolicy>) => {
    suppressPolicyRestoreRef.current = true
    setPolicy((prev) => mergeBookOptimizationPolicyPatch(prev, patch))
  }, [])

  const actions = useBookOptimizationActions({
    projectPath, projectPathRef, mountedRef, actionSeqRef, policy, preflight, llmConfig, novelConfig,
    busyActionRef, abortRef, acceptAbortRef,
    setPreflight, setProgress, setSummary, setLastAcceptResult, setBusyAction,
    setStatusMessage, setErrorMessage, setPreviewDraft, setPendingConfirm, refreshPersisted,
  })

  const { remainingCount, hasResumableBatch, readyCount, manualReviewCount } = deriveOptimizationCounts(state)

  return {
    projectPath, policy, preflight, state, drafts, progress, summary, lastAcceptResult,
    busyAction, statusMessage, errorMessage, previewDraft, pendingConfirm,
    hasResumableBatch, remainingCount, readyCount, manualReviewCount,
    applyPreset, updatePolicy, setPreviewDraft, setPendingConfirm, refreshPersisted,
    ...actions,
  }
}
