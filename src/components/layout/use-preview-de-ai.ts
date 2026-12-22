import { useCallback, useMemo, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { listDirectory, writeFileAtomic } from "@/commands/fs"
import { replaceWholeChapterBody } from "@/lib/chapter-selection"
import { formatOperationError } from "@/lib/format-operation-error"
import { parseFrontmatter } from "@/lib/frontmatter"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { streamChat, streamChatWithFailover } from "@/lib/llm-client"
import { DRAFT_FILENAME_SUFFIX } from "@/lib/novel/chapter"
import { DEFAULT_DE_AI_MODE, acceptAllDeAiBatchDrafts, acceptDeAiBatchDraft, buildDeAiRewriteMessages, loadDeAiBatchState, rejectDeAiBatchDraft, runDeAiBatch } from "@/lib/novel/de-ai"
import { resolveDefaultModel } from "@/lib/novel/tools"
import type { DeAiBatchProgress, DeAiBatchSummary, DeAiDetectResult, DeAiEditError, DeAiMode, DeAiSpanApplyResult } from "@/lib/novel/de-ai"
import { normalizePath } from "@/lib/path-utils"
import { toErrorMessage } from "@/lib/utils"
import type { getChapterWriteCoordinator } from "./preview-panel-helpers"

export interface UsePreviewDeAiParams {
  batchAbortRef: RefObject<AbortController | null>
  batchRunning: boolean
  bumpDataVersion: () => void
  deAiAbortRef: RefObject<AbortController | null>
  deAiBatchActionBusyRef: RefObject<boolean>
  deAiCandidateContent: string
  deAiEditError: DeAiEditError | null
  deAiEditResult: DeAiSpanApplyResult | null
  deAiGenerationRef: RefObject<number>
  deAiMode: DeAiMode
  deAiProcessing: boolean
  deAiSourceContent: string
  fileContent: string
  handleSave: (markdown: string, explicitSave?: boolean) => void
  mountedRef: RefObject<boolean>
  project: WikiState["project"]
  selectedFile: string | null
  selectedFileRef: RefObject<string | null>
  setBatchChapters: Dispatch<SetStateAction<Array<{ chapterNumber: number; status: string; lastError?: string; selfCheckSummary?: string }>>>
  setBatchDialogOpen: Dispatch<SetStateAction<boolean>>
  setBatchProgress: Dispatch<SetStateAction<DeAiBatchProgress | null>>
  setBatchRunning: Dispatch<SetStateAction<boolean>>
  setBatchSummary: Dispatch<SetStateAction<DeAiBatchSummary | null>>
  setDeAiBatchActionBusy: Dispatch<SetStateAction<boolean>>
  setDeAiCandidateContent: Dispatch<SetStateAction<string>>
  setDeAiDetectResult: Dispatch<SetStateAction<DeAiDetectResult | null>>
  setDeAiEditError: Dispatch<SetStateAction<DeAiEditError | null>>
  setDeAiEditResult: Dispatch<SetStateAction<DeAiSpanApplyResult | null>>
  setDeAiMode: Dispatch<SetStateAction<DeAiMode>>
  setDeAiPreviewOpen: Dispatch<SetStateAction<boolean>>
  setDeAiProcessing: Dispatch<SetStateAction<boolean>>
  setDeAiSourceContent: Dispatch<SetStateAction<string>>
  setFileTree: WikiState["setFileTree"]
  setSaveStatus: Dispatch<SetStateAction<string>>
  t: TFunction
  writeCoordinator: ReturnType<typeof getChapterWriteCoordinator>
}

async function runDeAiPreviewStream(opts: {
  llmConfig: Parameters<typeof streamChat>[0]
  messages: Parameters<typeof streamChat>[1]
  signal: AbortSignal
  targetMode: DeAiMode
  chapterBody: string
  source: string
  sourceFile: string | null
  selectedFileRef: RefObject<string | null>
  deAiAbortRef: RefObject<AbortController | null>
  isStale: () => boolean
  failDeAi: (error: unknown) => void
  parseDeAiEditPlanChecked: typeof import("@/lib/novel/de-ai").parseDeAiEditPlanChecked
  applyDeAiSpanEdits: typeof import("@/lib/novel/de-ai").applyDeAiSpanEdits
  setSaveStatus: Dispatch<SetStateAction<string>>
  setDeAiMode: Dispatch<SetStateAction<DeAiMode>>
  setDeAiSourceContent: Dispatch<SetStateAction<string>>
  setDeAiEditError: Dispatch<SetStateAction<DeAiEditError | null>>
  setDeAiEditResult: Dispatch<SetStateAction<DeAiSpanApplyResult | null>>
  setDeAiCandidateContent: Dispatch<SetStateAction<string>>
  setDeAiPreviewOpen: Dispatch<SetStateAction<boolean>>
  setDeAiProcessing: Dispatch<SetStateAction<boolean>>
}): Promise<void> {
  const {
    llmConfig,
    messages,
    signal,
    targetMode,
    chapterBody,
    source,
    sourceFile,
    selectedFileRef,
    deAiAbortRef,
    isStale,
    failDeAi,
    parseDeAiEditPlanChecked,
    applyDeAiSpanEdits,
    setSaveStatus,
    setDeAiMode,
    setDeAiSourceContent,
    setDeAiEditError,
    setDeAiEditResult,
    setDeAiCandidateContent,
    setDeAiPreviewOpen,
    setDeAiProcessing,
  } = opts
  let result = ""
  const invokeDeAiStream =
    llmConfig.claudeCliFailoverEnabled === true && typeof streamChatWithFailover === "function"
      ? streamChatWithFailover
      : streamChat
  await invokeDeAiStream(
    llmConfig,
    messages,
    {
      onToken: (token) => {
        result += token
      },
      onStatus: (msg) => {
        if (!isStale()) setSaveStatus(msg)
      },
      onDone: () => {
        // RV-001/RV-004: 被切模式/关对话框作废的流不得再改任何状态
        if (isStale()) return
        // R4 共识（deepseek+qwen high）: 缺文件切换守卫 ⇒ 切章后旧流仍会打开预览对话框。
        if (selectedFileRef.current !== sourceFile) {
          setDeAiProcessing(false)
          return
        }
        deAiAbortRef.current = null
        setDeAiMode(targetMode)
        setDeAiSourceContent(targetMode === "edit" ? chapterBody : source)
        if (targetMode === "edit") {
          const plan = parseDeAiEditPlanChecked(result)
          if (!plan.ok) {
            // RV-002: 不可解析 ⇒ 错误态 + 禁用写回（绝不把空/垃圾当成 0 处修改）
            setDeAiEditError(plan.reason)
            setDeAiEditResult(null)
            setDeAiCandidateContent("")
          } else {
            const editRes = applyDeAiSpanEdits(chapterBody, [...plan.edits])
            setDeAiEditResult(editRes)
            setDeAiCandidateContent(editRes.markdown)
          }
        } else {
          setDeAiEditResult(null)
          setDeAiCandidateContent(result)
        }
        setDeAiPreviewOpen(true)
        setDeAiProcessing(false)
      },
      onError: failDeAi,
    },
    signal,
  )
}

function formatDeAiFailedStatusText(t: TFunction, error: unknown): string {
  const detail = toErrorMessage(error)
    .replace(/https?:\/\/[^\s"']+/g, "[url]")
    .replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
  const base = t("preview.deAiFailed")
  return detail ? `${base}（${detail.slice(0, 120)}）` : base
}

async function runDeAiDetectFlow(opts: {
  source: string
  projectPath: string | null
  openPreview: boolean
  isCancelled: () => boolean
  onError: (err: unknown) => void
  setDeAiMode: Dispatch<SetStateAction<DeAiMode>>
  setDeAiSourceContent: Dispatch<SetStateAction<string>>
  setDeAiCandidateContent: Dispatch<SetStateAction<string>>
  setDeAiDetectResult: Dispatch<SetStateAction<DeAiDetectResult | null>>
  setDeAiPreviewOpen: Dispatch<SetStateAction<boolean>>
}): Promise<void> {
  let runProjectDeAiDetection: typeof import("@/lib/novel/de-ai").runProjectDeAiDetection
  let extractDeAiChapterBody: typeof import("@/lib/novel/de-ai").extractDeAiChapterBody
  try {
    ;({ runProjectDeAiDetection, extractDeAiChapterBody } = await import("@/lib/novel/de-ai"))
  } catch (err) {
    opts.onError(err)
    return
  }
  if (opts.isCancelled()) return
  const body = extractDeAiChapterBody(opts.source)
  let detectResult: DeAiDetectResult
  try {
    detectResult = await runProjectDeAiDetection(opts.projectPath, body)
  } catch (err) {
    opts.onError(err)
    return
  }
  if (opts.isCancelled()) return
  opts.setDeAiMode("detect")
  opts.setDeAiSourceContent(body)
  opts.setDeAiCandidateContent(body)
  opts.setDeAiDetectResult(detectResult)
  if (opts.openPreview) opts.setDeAiPreviewOpen(true)
}

async function runDeAiGuardedBatchMutation(opts: {
  project: WikiState["project"]
  batchRunning: boolean
  deAiBatchActionBusyRef: RefObject<boolean>
  selectedFileRef: RefObject<string | null>
  mountedRef: RefObject<boolean>
  setDeAiBatchActionBusy: Dispatch<SetStateAction<boolean>>
  setSaveStatus: Dispatch<SetStateAction<string>>
  refreshBatchChapters: () => Promise<void>
  bumpDataVersion?: () => void
  t: TFunction
  action: (projectPath: string) => Promise<string>
}): Promise<void> {
  if (!opts.project || opts.batchRunning || opts.deAiBatchActionBusyRef.current) return
  const sourceFile = opts.selectedFileRef.current
  opts.deAiBatchActionBusyRef.current = true
  opts.setDeAiBatchActionBusy(true)
  try {
    const statusText = await opts.action(opts.project.path)
    if (opts.mountedRef.current && opts.selectedFileRef.current === sourceFile) {
      opts.setSaveStatus(statusText)
    }
    await opts.refreshBatchChapters()
    opts.bumpDataVersion?.()
  } catch (err) {
    if (opts.mountedRef.current && opts.selectedFileRef.current === sourceFile) {
      opts.setSaveStatus(formatOperationError(opts.t, err))
    }
  } finally {
    opts.deAiBatchActionBusyRef.current = false
    if (opts.mountedRef.current) opts.setDeAiBatchActionBusy(false)
  }
}

async function executeDeAiSaveDraftFlow(opts: {
  selectedFile: string
  project: NonNullable<WikiState["project"]>
  fileContent: string
  deAiCandidateContent: string
  writeCoordinator: ReturnType<typeof getChapterWriteCoordinator>
  mountedRef: RefObject<boolean>
  selectedFileRef: RefObject<string | null>
  setFileTree: WikiState["setFileTree"]
  bumpDataVersion: () => void
  setDeAiPreviewOpen: Dispatch<SetStateAction<boolean>>
  setSaveStatus: Dispatch<SetStateAction<string>>
  t: TFunction
}): Promise<void> {
  const normalizedPath = opts.selectedFile.replace(/\\/g, "/")
  const dir = normalizedPath.substring(0, normalizedPath.lastIndexOf("/") + 1)
  const fileName = normalizedPath.split("/").pop() || "file"
  const baseName = fileName.replace(/\.md$/, "")
  const draftPath = normalizePath(`${dir}${baseName}${DRAFT_FILENAME_SUFFIX}`)
  const projectRoot = normalizePath(opts.project.path)
  const intent = opts.writeCoordinator.captureIntent("de-ai-draft", draftPath)
  const admission = opts.writeCoordinator.admitMutation(intent, [draftPath], async () => {
    const { body: bodyWithHeading } = parseFrontmatter(replaceWholeChapterBody(opts.fileContent, opts.deAiCandidateContent))
    await writeFileAtomic(draftPath, bodyWithHeading)
    const tree = await listDirectory(projectRoot)
    opts.setFileTree(tree)
    opts.bumpDataVersion()
    opts.setDeAiPreviewOpen(false)
  })
  if (admission.kind === "fenced") {
    opts.setSaveStatus(opts.t("components.layout.usePreviewDeAi.saveDraftFenced"))
    return
  }
  try {
    await admission.result
  } catch (err) {
    if (opts.mountedRef.current && opts.selectedFileRef.current !== null && normalizePath(opts.selectedFileRef.current) === normalizePath(opts.selectedFile)) {
      opts.setSaveStatus(formatOperationError(opts.t, err))
    }
    console.error(opts.t("components.layout.usePreviewDeAi.saveDraftFailedLog"), toErrorMessage(err))
  }
}

export function usePreviewDeAi(params: UsePreviewDeAiParams) {
  const {
    batchAbortRef, batchRunning, bumpDataVersion, deAiAbortRef, deAiBatchActionBusyRef,
    deAiCandidateContent, deAiEditError, deAiEditResult, deAiGenerationRef, deAiMode,
    deAiProcessing, deAiSourceContent, fileContent, handleSave, mountedRef, project,
    selectedFile, selectedFileRef, setBatchChapters, setBatchDialogOpen, setBatchProgress,
    setBatchRunning, setBatchSummary, setDeAiBatchActionBusy, setDeAiCandidateContent,
    setDeAiDetectResult, setDeAiEditError, setDeAiEditResult, setDeAiMode, setDeAiPreviewOpen,
    setDeAiProcessing, setDeAiSourceContent, setFileTree, setSaveStatus, t, writeCoordinator,
  } = params

  const cancelDeAiStream = useCallback(() => {
    deAiGenerationRef.current += 1
    deAiAbortRef.current?.abort()
    deAiAbortRef.current = null
    setDeAiProcessing(false)
  }, [deAiAbortRef, deAiGenerationRef, setDeAiProcessing])

  const clearDeAiOutput = useCallback(() => {
    setDeAiCandidateContent("")
    setDeAiEditResult(null)
    setDeAiEditError(null)
    setDeAiDetectResult(null)
  }, [setDeAiCandidateContent, setDeAiDetectResult, setDeAiEditError, setDeAiEditResult])

  const handleDeAiProcess = useCallback(async (targetMode: DeAiMode = DEFAULT_DE_AI_MODE) => {
    if (!fileContent.trim()) { setSaveStatus(t("preview.deAiEmpty")); return }
    const source = fileContent
    const sourceFile = selectedFileRef.current
    const generation = deAiGenerationRef.current + 1
    deAiGenerationRef.current = generation
    const isStale = () => deAiGenerationRef.current !== generation
    clearDeAiOutput()
    setSaveStatus("")
    const failDeAi = (error: unknown) => {
      if (!mountedRef.current || isStale() || selectedFileRef.current !== sourceFile) return
      deAiAbortRef.current = null
      console.error(t("components.layout.usePreviewDeAi.processFailedLog"), toErrorMessage(error))
      setSaveStatus(formatDeAiFailedStatusText(t, error))
      setDeAiProcessing(false)
    }

    if (targetMode === "detect") {
      setDeAiProcessing(false)
      await runDeAiDetectFlow({
        source, projectPath: project?.path ?? null, openPreview: true,
        isCancelled: () => isStale() || selectedFileRef.current !== sourceFile, onError: failDeAi,
        setDeAiMode, setDeAiSourceContent, setDeAiCandidateContent, setDeAiDetectResult, setDeAiPreviewOpen,
      })
      return
    }

    setDeAiProcessing(true)
    const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
    if (!hasUsableLlm(llmConfig)) { setDeAiProcessing(false); setSaveStatus(t("preview.deAiNoModel")); return }
    let buildDeAiEditMessages: typeof import("@/lib/novel/de-ai").buildDeAiEditMessages
    let parseDeAiEditPlanChecked: typeof import("@/lib/novel/de-ai").parseDeAiEditPlanChecked
    let applyDeAiSpanEdits: typeof import("@/lib/novel/de-ai").applyDeAiSpanEdits
    let extractDeAiChapterBody: typeof import("@/lib/novel/de-ai").extractDeAiChapterBody
    let customDeAiSkill: string | null = null
    try {
      let loadUnifiedDeAiSkillPrompt: typeof import("@/lib/novel/de-ai").loadUnifiedDeAiSkillPrompt
      ;({ loadUnifiedDeAiSkillPrompt, buildDeAiEditMessages, parseDeAiEditPlanChecked, applyDeAiSpanEdits, extractDeAiChapterBody } = await import("@/lib/novel/de-ai"))
      if (isStale() || selectedFileRef.current !== sourceFile) return
      customDeAiSkill = await loadUnifiedDeAiSkillPrompt(project?.path ?? null, t("components.layout.usePreviewDeAi.deAiPolishPrompt"), undefined)
    } catch (err) { failDeAi(err); return }
    if (isStale() || selectedFileRef.current !== sourceFile) return

    const chapterBody = extractDeAiChapterBody(source)
    const messages = targetMode === "edit"
      ? buildDeAiEditMessages(chapterBody, customDeAiSkill || undefined)
      : buildDeAiRewriteMessages(source, customDeAiSkill || undefined)
    const controller = new AbortController()
    deAiAbortRef.current = controller
    try {
      await runDeAiPreviewStream({
        llmConfig, messages, signal: controller.signal, targetMode, chapterBody, source, sourceFile,
        selectedFileRef, deAiAbortRef, isStale, failDeAi, parseDeAiEditPlanChecked, applyDeAiSpanEdits,
        setSaveStatus, setDeAiMode, setDeAiSourceContent, setDeAiEditError, setDeAiEditResult,
        setDeAiCandidateContent, setDeAiPreviewOpen, setDeAiProcessing,
      })
    } catch (err) { failDeAi(err) }
  }, [clearDeAiOutput, deAiAbortRef, deAiGenerationRef, fileContent, mountedRef, project, selectedFileRef, setDeAiCandidateContent, setDeAiDetectResult, setDeAiEditError, setDeAiEditResult, setDeAiMode, setDeAiPreviewOpen, setDeAiProcessing, setDeAiSourceContent, setSaveStatus, t])

  const handleDeAiModeChange = useCallback(async (newMode: DeAiMode) => {
    if (newMode === deAiMode) return
    if (newMode === "detect") {
      cancelDeAiStream()
      clearDeAiOutput()
      const sourceFile = selectedFileRef.current
      const generation = deAiGenerationRef.current
      const isCancelled = () => !mountedRef.current || deAiGenerationRef.current !== generation || selectedFileRef.current !== sourceFile
      await runDeAiDetectFlow({
        source: deAiSourceContent || fileContent, projectPath: project?.path ?? null, openPreview: false, isCancelled,
        onError: (err) => {
          if (isCancelled()) return
          console.error(t("components.layout.usePreviewDeAi.processFailedLog"), toErrorMessage(err))
          setSaveStatus(formatDeAiFailedStatusText(t, err))
          setDeAiProcessing(false)
        },
        setDeAiMode, setDeAiSourceContent, setDeAiCandidateContent, setDeAiDetectResult, setDeAiPreviewOpen,
      })
      return
    }
    await handleDeAiProcess(newMode)
  }, [cancelDeAiStream, clearDeAiOutput, deAiGenerationRef, deAiMode, deAiSourceContent, fileContent, handleDeAiProcess, mountedRef, project?.path, selectedFileRef, setDeAiCandidateContent, setDeAiDetectResult, setDeAiMode, setDeAiPreviewOpen, setDeAiProcessing, setDeAiSourceContent, setSaveStatus, t])

  const refreshBatchChapters = useCallback(async () => {
    if (!project) return
    const state = await loadDeAiBatchState(project.path)
    if (!state || !mountedRef.current) return
    setBatchChapters(Object.entries(state.perChapter).map(([key, chapter]) => ({
      chapterNumber: Number(key), status: chapter.status, lastError: chapter.lastError, selfCheckSummary: chapter.selfCheckSummary,
    })))
  }, [mountedRef, project, setBatchChapters])

  const handleDeAiBatchStart = useCallback(async () => {
    if (!project || batchRunning || deAiBatchActionBusyRef.current) return
    const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
    if (!hasUsableLlm(llmConfig)) { setSaveStatus(t("components.layout.usePreviewDeAi.batchNoModel")); return }
    const sourceFile = selectedFileRef.current
    const controller = new AbortController()
    batchAbortRef.current = controller
    setBatchRunning(true); setBatchProgress(null); setBatchSummary(null); setBatchDialogOpen(true); setSaveStatus(t("components.layout.usePreviewDeAi.batchRunning"))
    try {
      const summary = await runDeAiBatch(project.path, { llmConfig, onProgress: (p) => { if (mountedRef.current) setBatchProgress(p) }, signal: controller.signal })
      if (!mountedRef.current) return
      setBatchSummary(summary)
      await refreshBatchChapters()
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(summary.phase === "paused"
          ? t("components.layout.usePreviewDeAi.batchPaused", { processed: summary.processed })
          : t("components.layout.usePreviewDeAi.batchCompleted", { processed: summary.processed, failed: summary.failed.length, skipped: summary.skipped }))
      }
    } catch (error) {
      if (mountedRef.current && selectedFileRef.current === sourceFile) setSaveStatus(formatOperationError(t, error))
    } finally {
      if (mountedRef.current) setBatchRunning(false)
      batchAbortRef.current = null
    }
  }, [batchAbortRef, batchRunning, deAiBatchActionBusyRef, mountedRef, project, refreshBatchChapters, selectedFileRef, setBatchDialogOpen, setBatchProgress, setBatchRunning, setBatchSummary, setSaveStatus, t])

  const handleDeAiBatchCancel = useCallback(() => { batchAbortRef.current?.abort() }, [batchAbortRef])

  const handleDeAiBatchAcceptAll = useCallback(async () => {
    await runDeAiGuardedBatchMutation({
      project, batchRunning, deAiBatchActionBusyRef, selectedFileRef, mountedRef, setDeAiBatchActionBusy, setSaveStatus, refreshBatchChapters, bumpDataVersion, t,
      action: async (pp) => {
        const result = await acceptAllDeAiBatchDrafts(pp)
        return t("components.layout.usePreviewDeAi.batchAcceptAllDone", { accepted: result.accepted, skipped: result.skipped })
      },
    })
  }, [batchRunning, bumpDataVersion, deAiBatchActionBusyRef, mountedRef, project, refreshBatchChapters, selectedFileRef, setDeAiBatchActionBusy, setSaveStatus, t])

  const handleDeAiBatchAcceptChapter = useCallback(async (chapterNumber: number) => {
    await runDeAiGuardedBatchMutation({
      project, batchRunning, deAiBatchActionBusyRef, selectedFileRef, mountedRef, setDeAiBatchActionBusy, setSaveStatus, refreshBatchChapters, bumpDataVersion, t,
      action: async (pp) => t((await acceptDeAiBatchDraft(pp, chapterNumber)) ? "components.layout.usePreviewDeAi.batchChapterAccepted" : "components.layout.usePreviewDeAi.batchChapterAcceptFailed", { chapter: chapterNumber }),
    })
  }, [batchRunning, bumpDataVersion, deAiBatchActionBusyRef, mountedRef, project, refreshBatchChapters, selectedFileRef, setDeAiBatchActionBusy, setSaveStatus, t])

  const handleDeAiBatchRejectChapter = useCallback(async (chapterNumber: number) => {
    await runDeAiGuardedBatchMutation({
      project, batchRunning, deAiBatchActionBusyRef, selectedFileRef, mountedRef, setDeAiBatchActionBusy, setSaveStatus, refreshBatchChapters, t,
      action: async (pp) => t((await rejectDeAiBatchDraft(pp, chapterNumber)) ? "components.layout.usePreviewDeAi.batchChapterRejected" : "components.layout.usePreviewDeAi.batchChapterRejectFailed", { chapter: chapterNumber }),
    })
  }, [batchRunning, deAiBatchActionBusyRef, mountedRef, project, refreshBatchChapters, selectedFileRef, setDeAiBatchActionBusy, setSaveStatus, t])

  const handleDeAiBatchClose = useCallback(() => {
    if (batchRunning || deAiBatchActionBusyRef.current) return
    setBatchDialogOpen(false)
  }, [batchRunning, deAiBatchActionBusyRef, setBatchDialogOpen])

  const deAiWriteBlocked = useMemo(() => {
    if (deAiMode === "detect" || deAiProcessing || !deAiCandidateContent.trim()) return true
    if (deAiMode !== "edit") return false
    if (deAiEditError) return true
    return !deAiEditResult || !deAiEditResult.ok || deAiEditResult.applied.length === 0
  }, [deAiCandidateContent, deAiEditError, deAiEditResult, deAiMode, deAiProcessing])

  const handleDeAiApply = useCallback(() => {
    if (deAiWriteBlocked) return
    setDeAiPreviewOpen(false)
    handleSave(replaceWholeChapterBody(fileContent, deAiCandidateContent))
  }, [deAiCandidateContent, deAiWriteBlocked, fileContent, handleSave, setDeAiPreviewOpen])

  const handleDeAiSaveDraft = useCallback(async () => {
    if (deAiWriteBlocked || !selectedFile || !project) return
    await executeDeAiSaveDraftFlow({
      selectedFile, project, fileContent, deAiCandidateContent, writeCoordinator,
      mountedRef, selectedFileRef, setFileTree, bumpDataVersion, setDeAiPreviewOpen, setSaveStatus, t,
    })
  }, [bumpDataVersion, deAiCandidateContent, deAiWriteBlocked, fileContent, mountedRef, project, selectedFile, selectedFileRef, setDeAiPreviewOpen, setFileTree, setSaveStatus, t, writeCoordinator])

  const handleDeAiClose = useCallback(() => { cancelDeAiStream(); setDeAiPreviewOpen(false) }, [cancelDeAiStream, setDeAiPreviewOpen])

  return {
    deAiWriteBlocked, handleDeAiProcess, handleDeAiModeChange,
    handleDeAiBatchStart, handleDeAiBatchCancel, handleDeAiBatchAcceptAll,
    handleDeAiBatchAcceptChapter, handleDeAiBatchRejectChapter, handleDeAiBatchClose,
    handleDeAiApply, handleDeAiSaveDraft, handleDeAiClose,
  }
}
