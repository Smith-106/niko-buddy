import { useCallback, useMemo, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import { listDirectory, writeFileAtomic } from "@/commands/fs"
import { replaceWholeChapterBody } from "@/lib/chapter-selection"
import { formatOperationError } from "@/lib/format-operation-error"
import { parseFrontmatter } from "@/lib/frontmatter"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import { streamChat, streamChatWithFailover } from "@/lib/llm-client"
import { DEFAULT_DE_AI_MODE, DRAFT_FILENAME_SUFFIX, acceptAllDeAiBatchDrafts, acceptDeAiBatchDraft, buildDeAiRewriteMessages, loadDeAiBatchState, rejectDeAiBatchDraft, resolveDefaultModel, runDeAiBatch } from "@/lib/novel"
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
  parseDeAiEditPlanChecked: typeof import("@/lib/novel/de-ai-adapter").parseDeAiEditPlanChecked
  applyDeAiSpanEdits: typeof import("@/lib/novel/de-ai-adapter").applyDeAiSpanEdits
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

export function usePreviewDeAi(params: UsePreviewDeAiParams) {
  const {
    batchAbortRef,
    batchRunning,
    bumpDataVersion,
    deAiAbortRef,
    deAiBatchActionBusyRef,
    deAiCandidateContent,
    deAiEditError,
    deAiEditResult,
    deAiGenerationRef,
    deAiMode,
    deAiProcessing,
    deAiSourceContent,
    fileContent,
    handleSave,
    mountedRef,
    project,
    selectedFile,
    selectedFileRef,
    setBatchChapters,
    setBatchDialogOpen,
    setBatchProgress,
    setBatchRunning,
    setBatchSummary,
    setDeAiBatchActionBusy,
    setDeAiCandidateContent,
    setDeAiDetectResult,
    setDeAiEditError,
    setDeAiEditResult,
    setDeAiMode,
    setDeAiPreviewOpen,
    setDeAiProcessing,
    setDeAiSourceContent,
    setFileTree,
    setSaveStatus,
    t,
    writeCoordinator,
  } = params

  const cancelDeAiStream = useCallback(() => {
    deAiGenerationRef.current += 1
    deAiAbortRef.current?.abort()
    deAiAbortRef.current = null
    setDeAiProcessing(false)
  }, [deAiAbortRef, deAiGenerationRef, setDeAiProcessing])

  /** 清空上一模式产出的候选正文与校验结果（RV-001：apply 永不可能写回别的模式的内容） */
  const clearDeAiOutput = useCallback(() => {
    setDeAiCandidateContent("")
    setDeAiEditResult(null)
    setDeAiEditError(null)
    setDeAiDetectResult(null)
  }, [setDeAiCandidateContent, setDeAiDetectResult, setDeAiEditError, setDeAiEditResult])

  /** 脱敏并截断去 AI 味失败摘要，用于 saveStatus 状态栏回显 */
  const formatDeAiFailedStatus = useCallback((error: unknown) => {
    const detail = toErrorMessage(error)
      .replace(/https?:\/\/[^\s"']+/g, "[url]")
      .replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
      .replace(/\s+/g, " ")
      .trim()
    const base = t("preview.deAiFailed")
    return detail ? `${base}（${detail.slice(0, 120)}）` : base
  }, [t])

  const handleDeAiProcess = useCallback(async (targetMode: DeAiMode = DEFAULT_DE_AI_MODE) => {
    if (!fileContent.trim()) {
      setSaveStatus(t("preview.deAiEmpty"))
      return
    }
    const source = fileContent
    const sourceFile = selectedFileRef.current
    // 请求代际：切模式 / 关对话框 / 切章都 +1；过期流的 onDone/onError 一律丢弃。
    const generation = deAiGenerationRef.current + 1
    deAiGenerationRef.current = generation
    const isStale = () => deAiGenerationRef.current !== generation
    clearDeAiOutput()
    setSaveStatus("")
    const failDeAi = (error: unknown) => {
      if (!mountedRef.current || isStale() || selectedFileRef.current !== sourceFile) return
      deAiAbortRef.current = null
      console.error("去AI味处理失败:", toErrorMessage(error))
      setSaveStatus(formatDeAiFailedStatus(error))
      setDeAiProcessing(false)
    }

    if (targetMode === "detect") {
      setDeAiProcessing(false)
      let runProjectDeAiDetection: typeof import("@/lib/novel/de-ai-adapter").runProjectDeAiDetection
      let extractDeAiChapterBody: typeof import("@/lib/novel/de-ai-adapter").extractDeAiChapterBody
      try {
        ;({ runProjectDeAiDetection, extractDeAiChapterBody } = await import("@/lib/novel/de-ai-adapter"))
      } catch (err) {
        failDeAi(err)
        return
      }
      if (isStale() || selectedFileRef.current !== sourceFile) return
      // RV-006: 只看章节正文（frontmatter + 一级标题不计入检测）
      const body = extractDeAiChapterBody(source)
      let detectResult: import("@/lib/novel/de-ai-adapter").DeAiDetectResult
      try {
        detectResult = await runProjectDeAiDetection(project?.path ?? null, body)
      } catch (err) {
        failDeAi(err)
        return
      }
      if (isStale() || selectedFileRef.current !== sourceFile) return
      setDeAiMode("detect")
      setDeAiSourceContent(body)
      setDeAiCandidateContent(body)
      setDeAiDetectResult(detectResult)
      setDeAiPreviewOpen(true)
      return
    }

    setDeAiProcessing(true)
    const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
    if (!hasUsableLlm(llmConfig)) {
      setDeAiProcessing(false)
      setSaveStatus(t("preview.deAiNoModel"))
      return
    }
    let buildDeAiEditMessages: typeof import("@/lib/novel/de-ai-adapter").buildDeAiEditMessages
    let parseDeAiEditPlanChecked: typeof import("@/lib/novel/de-ai-adapter").parseDeAiEditPlanChecked
    let applyDeAiSpanEdits: typeof import("@/lib/novel/de-ai-adapter").applyDeAiSpanEdits
    let extractDeAiChapterBody: typeof import("@/lib/novel/de-ai-adapter").extractDeAiChapterBody
    let customDeAiSkill: string | null = null
    try {
      let loadUnifiedDeAiSkillPrompt: typeof import("@/lib/novel/de-ai-adapter").loadUnifiedDeAiSkillPrompt
      ;({ loadUnifiedDeAiSkillPrompt, buildDeAiEditMessages, parseDeAiEditPlanChecked, applyDeAiSpanEdits, extractDeAiChapterBody } = await import("@/lib/novel/de-ai-adapter"))
      if (isStale() || selectedFileRef.current !== sourceFile) return
      customDeAiSkill = await loadUnifiedDeAiSkillPrompt(project?.path ?? null, "去AI味润色", undefined)
    } catch (err) {
      failDeAi(err)
      return
    }
    if (isStale() || selectedFileRef.current !== sourceFile) return

    // RV-006: edit 模式只对章节正文发请求（frontmatter/H1 排除）；rewrite 模式保持全量内容不变。
    const chapterBody = extractDeAiChapterBody(source)
    const messages = targetMode === "edit"
      ? buildDeAiEditMessages(chapterBody, customDeAiSkill || undefined)
      : buildDeAiRewriteMessages(source, customDeAiSkill || undefined)

    const controller = new AbortController()
    deAiAbortRef.current = controller
    try {
      await runDeAiPreviewStream({
        llmConfig,
        messages,
        signal: controller.signal,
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
      })
    } catch (err) {
      failDeAi(err)
    }
  }, [clearDeAiOutput, deAiAbortRef, deAiGenerationRef, fileContent, formatDeAiFailedStatus, mountedRef, project, selectedFileRef, setDeAiCandidateContent, setDeAiDetectResult, setDeAiEditError, setDeAiEditResult, setDeAiMode, setDeAiPreviewOpen, setDeAiProcessing, setDeAiSourceContent, setSaveStatus, t])

  const handleDeAiModeChange = useCallback(async (newMode: DeAiMode) => {
    if (newMode === deAiMode) return
    if (newMode === "detect") {
      // RV-001: 切模式先作废在途流，并清空上一模式候选/校验结果
      cancelDeAiStream()
      clearDeAiOutput()
      const sourceFile = selectedFileRef.current
      const generation = deAiGenerationRef.current
      let runProjectDeAiDetection: typeof import("@/lib/novel/de-ai-adapter").runProjectDeAiDetection
      let extractDeAiChapterBody: typeof import("@/lib/novel/de-ai-adapter").extractDeAiChapterBody
      try {
        ;({ runProjectDeAiDetection, extractDeAiChapterBody } = await import("@/lib/novel/de-ai-adapter"))
      } catch (err) {
        if (!mountedRef.current || deAiGenerationRef.current !== generation || selectedFileRef.current !== sourceFile) return
        console.error("去AI味处理失败:", toErrorMessage(err))
        setSaveStatus(formatDeAiFailedStatus(err))
        setDeAiProcessing(false)
        return
      }
      if (!mountedRef.current || deAiGenerationRef.current !== generation || selectedFileRef.current !== sourceFile) return
      const body = extractDeAiChapterBody(deAiSourceContent || fileContent)
      let detectResult: import("@/lib/novel/de-ai-adapter").DeAiDetectResult
      try {
        detectResult = await runProjectDeAiDetection(project?.path ?? null, body)
      } catch (err) {
        if (!mountedRef.current || deAiGenerationRef.current !== generation || selectedFileRef.current !== sourceFile) return
        console.error("去AI味处理失败:", toErrorMessage(err))
        setSaveStatus(formatDeAiFailedStatus(err))
        setDeAiProcessing(false)
        return
      }
      if (!mountedRef.current || deAiGenerationRef.current !== generation || selectedFileRef.current !== sourceFile) return
      setDeAiMode("detect")
      setDeAiSourceContent(body)
      setDeAiCandidateContent(body)
      setDeAiDetectResult(detectResult)
      return
    }
    // rewrite/edit：由 handleDeAiProcess 统一代际自增 + 清空旧产出
    await handleDeAiProcess(newMode)
  }, [cancelDeAiStream, clearDeAiOutput, deAiGenerationRef, deAiMode, deAiSourceContent, fileContent, formatDeAiFailedStatus, handleDeAiProcess, mountedRef, project?.path, selectedFileRef, setDeAiCandidateContent, setDeAiDetectResult, setDeAiMode, setDeAiProcessing, setDeAiSourceContent, setSaveStatus])

  // Wave 4 (v2.5.0): 批量去AI味 — 一键全书 + 进度 + 结果回填（lib API 纯薄壳）
  const refreshBatchChapters = useCallback(async () => {
    if (!project) return
    const state = await loadDeAiBatchState(project.path)
    if (!state || !mountedRef.current) return
    setBatchChapters(
      Object.entries(state.perChapter).map(([key, chapter]) => ({
        chapterNumber: Number(key),
        status: chapter.status,
        lastError: chapter.lastError,
        selfCheckSummary: chapter.selfCheckSummary,
      })),
    )
  }, [mountedRef, project, setBatchChapters])

  const handleDeAiBatchStart = useCallback(async () => {
    if (!project || batchRunning || deAiBatchActionBusyRef.current) return
    const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
    if (!hasUsableLlm(llmConfig)) {
      setSaveStatus("未配置可用的 AI 模型，无法批量去AI味")
      return
    }
    const sourceFile = selectedFileRef.current
    const controller = new AbortController()
    batchAbortRef.current = controller
    setBatchRunning(true)
    setBatchProgress(null)
    setBatchSummary(null)
    setBatchDialogOpen(true)
    setSaveStatus("批量去AI味处理中...")
    try {
      const summary = await runDeAiBatch(project.path, {
        llmConfig,
        onProgress: (progress) => {
          if (mountedRef.current) setBatchProgress(progress)
        },
        signal: controller.signal,
      })
      if (!mountedRef.current) return
      setBatchSummary(summary)
      await refreshBatchChapters()
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(
          summary.phase === "paused"
            ? `批量去AI味已中止（完成 ${summary.processed} 章）`
            : `批量去AI味完成：${summary.processed} 章成功，${summary.failed.length} 章失败，${summary.skipped} 章跳过`,
        )
      }
    } catch (error) {
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(formatOperationError(t, error))
      }
    } finally {
      if (mountedRef.current) setBatchRunning(false)
      batchAbortRef.current = null
    }
  }, [batchAbortRef, batchRunning, deAiBatchActionBusyRef, mountedRef, project, refreshBatchChapters, selectedFileRef, setBatchDialogOpen, setBatchProgress, setBatchRunning, setBatchSummary, setSaveStatus, t])

  const handleDeAiBatchCancel = useCallback(() => {
    batchAbortRef.current?.abort()
  }, [batchAbortRef])

  const handleDeAiBatchAcceptAll = useCallback(async () => {
    if (!project || batchRunning || deAiBatchActionBusyRef.current) return
    const sourceFile = selectedFileRef.current
    deAiBatchActionBusyRef.current = true
    setDeAiBatchActionBusy(true)
    // R4 共识（deepseek+glm；glm+qwen）: 原无 try/catch 且调用方以 void 丢弃 ⇒ 未处理 rejection、
    // 失败时用户看不到任何反馈。
    try {
      const result = await acceptAllDeAiBatchDrafts(project.path)
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(`批量回填完成：${result.accepted} 章已写回，${result.skipped} 章跳过`)
      }
      await refreshBatchChapters()
      bumpDataVersion()
    } catch (err) {
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(formatOperationError(t, err))
      }
    } finally {
      deAiBatchActionBusyRef.current = false
      if (mountedRef.current) setDeAiBatchActionBusy(false)
    }
  }, [batchRunning, bumpDataVersion, deAiBatchActionBusyRef, mountedRef, project, refreshBatchChapters, selectedFileRef, setDeAiBatchActionBusy, setSaveStatus, t])

  const handleDeAiBatchAcceptChapter = useCallback(async (chapterNumber: number) => {
    if (!project || batchRunning || deAiBatchActionBusyRef.current) return
    const sourceFile = selectedFileRef.current
    deAiBatchActionBusyRef.current = true
    setDeAiBatchActionBusy(true)
    try {
      const ok = await acceptDeAiBatchDraft(project.path, chapterNumber)
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(ok ? `第 ${chapterNumber} 章已回填` : `第 ${chapterNumber} 章回填失败`)
      }
      await refreshBatchChapters()
      bumpDataVersion()
    } catch (err) {
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(formatOperationError(t, err))
      }
    } finally {
      deAiBatchActionBusyRef.current = false
      if (mountedRef.current) setDeAiBatchActionBusy(false)
    }
  }, [batchRunning, bumpDataVersion, deAiBatchActionBusyRef, mountedRef, project, refreshBatchChapters, selectedFileRef, setDeAiBatchActionBusy, setSaveStatus, t])

  const handleDeAiBatchRejectChapter = useCallback(async (chapterNumber: number) => {
    if (!project || batchRunning || deAiBatchActionBusyRef.current) return
    const sourceFile = selectedFileRef.current
    deAiBatchActionBusyRef.current = true
    setDeAiBatchActionBusy(true)
    try {
      const ok = await rejectDeAiBatchDraft(project.path, chapterNumber)
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(ok ? `第 ${chapterNumber} 章已拒绝` : `第 ${chapterNumber} 章拒绝失败`)
      }
      await refreshBatchChapters()
    } catch (err) {
      if (mountedRef.current && selectedFileRef.current === sourceFile) {
        setSaveStatus(formatOperationError(t, err))
      }
    } finally {
      deAiBatchActionBusyRef.current = false
      if (mountedRef.current) setDeAiBatchActionBusy(false)
    }
  }, [batchRunning, deAiBatchActionBusyRef, mountedRef, project, refreshBatchChapters, selectedFileRef, setDeAiBatchActionBusy, setSaveStatus, t])

  const handleDeAiBatchClose = useCallback(() => {
    if (batchRunning || deAiBatchActionBusyRef.current) return
    setBatchDialogOpen(false)
  }, [batchRunning, deAiBatchActionBusyRef, setBatchDialogOpen])

  /**
   * 写回前置条件（RV-001/RV-002）：
   * - 处理中（流未落定）/ 无候选正文 → 一律禁止
   * - detect 模式 → 永不写盘
   * - edit 模式：解析失败 / 锚点冲突 / 0 处应用 → 禁止
   */
  const deAiWriteBlocked = useMemo(() => {
    if (deAiMode === "detect") return true
    if (deAiProcessing) return true
    if (!deAiCandidateContent.trim()) return true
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
    if (deAiWriteBlocked) return
    if (!selectedFile || !project) return
    const normalizedPath = selectedFile.replace(/\\/g, "/")
    const dir = normalizedPath.substring(0, normalizedPath.lastIndexOf("/") + 1)
    const fileName = normalizedPath.split("/").pop() || "file" /* v8 ignore start */ /* v8 ignore stop */
    const baseName = fileName.replace(/\.md$/, "")
    const draftPath = normalizePath(`${dir}${baseName}${DRAFT_FILENAME_SUFFIX}`)
    const projectRoot = normalizePath(project.path)
    // 异目标草稿写：按它自己的草稿路径独立准入（不被正式章栅栏全局阻断，也不污染正式状态）。
    const intent = writeCoordinator.captureIntent("de-ai-draft", draftPath)
    const admission = writeCoordinator.admitMutation(intent, [draftPath], async () => {
      // 草稿带原章一级标题，但不带 frontmatter：同目录的草稿若带 chapter_number /
      // chapter_status，会被章节索引（findChapterFileByNumber）与导出（loadFinalChapters）
      // 当作同号正式章节。replaceWholeChapterBody 剥掉候选自带的 frontmatter/标题后套原章标题。
      // 草稿文件名里的章号也会被 extractChapterNumber 取到，故由 chapter-utils 的
      // isDraftChapterFile 统一排除（DRAFT_FILENAME_SUFFIX 与过滤口径同源）。
      const { body: bodyWithHeading } = parseFrontmatter(replaceWholeChapterBody(fileContent, deAiCandidateContent))
      await writeFileAtomic(draftPath, bodyWithHeading)
      // 提交后动作同属这一个许可。
      const tree = await listDirectory(projectRoot)
      setFileTree(tree)
      bumpDataVersion()
      setDeAiPreviewOpen(false)
    })
    if (admission.kind === "fenced") {
      setSaveStatus("去AI味草稿未另存：目标路径正在写入，请稍后重试")
      return
    }
    try {
      await admission.result
    } catch (err) {
      if (mountedRef.current && selectedFileRef.current !== null && normalizePath(selectedFileRef.current) === normalizePath(selectedFile)) {
        setSaveStatus(formatOperationError(t, err))
      }
      console.error("另存去AI味草稿失败:", toErrorMessage(err))
    }
  }, [bumpDataVersion, deAiCandidateContent, deAiWriteBlocked, fileContent, mountedRef, project, selectedFile, selectedFileRef, setDeAiPreviewOpen, setFileTree, setSaveStatus, t, writeCoordinator])

  const handleDeAiClose = useCallback(() => {
    // RV-004: 关闭对话框即取消/作废在途单章流，onDone 不得再打开对话框或覆写状态
    cancelDeAiStream()
    setDeAiPreviewOpen(false)
  }, [cancelDeAiStream, setDeAiPreviewOpen])

  return {
    deAiWriteBlocked,
    handleDeAiProcess,
    handleDeAiModeChange,
    handleDeAiBatchStart,
    handleDeAiBatchCancel,
    handleDeAiBatchAcceptAll,
    handleDeAiBatchAcceptChapter,
    handleDeAiBatchRejectChapter,
    handleDeAiBatchClose,
    handleDeAiApply,
    handleDeAiSaveDraft,
    handleDeAiClose,
  }
}
