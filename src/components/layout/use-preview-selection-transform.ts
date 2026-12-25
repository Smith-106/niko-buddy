import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from "react"
import type { TFunction } from "i18next"
import { useWikiStore, type WikiState } from "@/stores/wiki-store"
import {
  buildPolishSelectionMessages,
  rebuildChapterBody,
  replaceChapterBodySelection,
  splitChapterHeading,
  type ChapterBodySelection,
  type ChapterSelectionAction,
} from "@/lib/chapter-selection"
import { formatOperationError } from "@/lib/format-operation-error"
import { parseFrontmatter } from "@/lib/frontmatter"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import type { ChatMessage } from "@/lib/llm-providers"
import { streamChatManaged } from "@/lib/llm-stream"
import { buildDeAiRewriteMessages } from "@/lib/novel/de-ai"
import { resolveDefaultModel } from "@/lib/novel/tools"
import { toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"
import type { SelectionTransformOptions } from "@/components/editor/editor-inline-ai-bar"
import { buildCustomInstructionMessages } from "@/lib/selection-transform-prompt"
import { DE_AI_SELECTION_TIMEOUT_MS, selectionTimeoutMessage } from "./preview-panel-helpers"

function sanitizeTransformError(error: unknown): { raw: string; safe: string } {
  const raw = toErrorMessage(error)
  const safe = raw
    .replace(/https?:\/\/[^\s"']+/g, "[url]")
    .replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
  return { raw, safe }
}

function buildSelectionTransformMessages(
  action: ChapterSelectionAction,
  text: string,
  customDeAiSkill: string | null,
  customInstruction: string | null,
): ChatMessage[] {
  if (customInstruction) {
    return buildCustomInstructionMessages(text, customInstruction)
  }
  return action === "polish"
    ? buildPolishSelectionMessages(text)
    : buildDeAiRewriteMessages(text, customDeAiSkill || undefined)
}

function relocateAndReplaceSelection(
  currentBody: string,
  selection: ChapterBodySelection,
  candidate: string,
): { ok: true; body: string } | { ok: false; reason: "changed" | "empty" } {
  const direct = replaceChapterBodySelection(currentBody, selection, candidate)
  if (direct.ok) return direct
  const needle = selection.text
  if (!needle.trim()) return direct
  const firstIndex = currentBody.indexOf(needle)
  if (firstIndex >= 0 && currentBody.indexOf(needle, firstIndex + 1) === -1) {
    return {
      ok: true,
      body: `${currentBody.slice(0, firstIndex)}${candidate}${currentBody.slice(firstIndex + needle.length)}`,
    }
  }
  return direct
}

async function copyTransformText(text: string, t: TFunction): Promise<void> {
  if (!text) return
  try {
    await navigator.clipboard.writeText(text)
    toast.success(t("chat.copied"))
  } catch {
    toast.error(t("chat.copyFailed"))
  }
}

async function loadOptionalSelectionSkill(
  action: ChapterSelectionAction,
  customInstruction: string | null,
  projectPath: string | null,
  t: TFunction,
): Promise<string | null> {
  if (customInstruction) return null
  const { loadUnifiedDeAiSkillPrompt } = await import("@/lib/novel/de-ai")
  return loadUnifiedDeAiSkillPrompt(
    projectPath,
    t(action === "de-ai"
      ? "components.layout.usePreviewSelectionTransform.skillPromptDeAi"
      : "components.layout.usePreviewSelectionTransform.skillPromptPolish"),
    undefined,
  )
}

function reportSelectionTransformFailure(
  error: unknown,
  actionLabel: string,
  setSaveStatus: Dispatch<SetStateAction<string>>,
  t: TFunction,
): void {
  const { raw, safe } = sanitizeTransformError(error)
  console.error(t("components.layout.usePreviewSelectionTransform.failedLog", { action: actionLabel }), raw)
  setSaveStatus(t("components.layout.usePreviewSelectionTransform.failedStatus", { action: actionLabel, detail: safe }))
}

export interface UsePreviewSelectionTransformParams {
  fileContent: string
  handleSave: (markdown: string, explicitSave?: boolean, options?: { immediate?: boolean }) => void
  mountedRef: RefObject<boolean>
  project: WikiState["project"]
  selectedFile?: string | null
  selectedFileRef: RefObject<string | null>
  selectionActionAbortRef: RefObject<AbortController | null>
  selectionActionFirstTokenRef: RefObject<boolean>
  selectionActionInFlightRef: RefObject<boolean>
  selectionActionTimedOutRef: RefObject<boolean>
  selectionTransformCandidateContent: string
  selectionTransformSelection: ChapterBodySelection | null
  setSaveStatus: Dispatch<SetStateAction<string>>
  setSelectionActionPending: Dispatch<SetStateAction<boolean>>
  setSelectionTransformAction: Dispatch<SetStateAction<ChapterSelectionAction | null>>
  setSelectionTransformInstruction?: Dispatch<SetStateAction<string | null>>
  setSelectionTransformCandidateContent: Dispatch<SetStateAction<string>>
  setSelectionTransformConflict?: Dispatch<SetStateAction<string | null>>
  setSelectionTransformOpen: Dispatch<SetStateAction<boolean>>
  setSelectionTransformSelection: Dispatch<SetStateAction<ChapterBodySelection | null>>
  setSelectionTransformSourceContent: Dispatch<SetStateAction<string>>
  t: TFunction
}

function resetSelectionTransformDialog(params: Pick<
  UsePreviewSelectionTransformParams,
  | "setSelectionTransformOpen"
  | "setSelectionTransformAction"
  | "setSelectionTransformInstruction"
  | "setSelectionTransformSelection"
  | "setSelectionTransformSourceContent"
  | "setSelectionTransformCandidateContent"
  | "setSelectionTransformConflict"
>): void {
  params.setSelectionTransformOpen(false)
  params.setSelectionTransformAction(null)
  params.setSelectionTransformInstruction?.(null)
  params.setSelectionTransformSelection(null)
  params.setSelectionTransformSourceContent("")
  params.setSelectionTransformCandidateContent("")
  params.setSelectionTransformConflict?.(null)
}

function useSelectionTransformFileReset(params: {
  selectedFile?: string | null
  selectionGenerationRef: RefObject<number>
  selectionActionAbortRef: RefObject<AbortController | null>
  selectionActionInFlightRef: RefObject<boolean>
  setSelectionActionPending: Dispatch<SetStateAction<boolean>>
}): void {
  const {
    selectedFile,
    selectionGenerationRef,
    selectionActionAbortRef,
    selectionActionInFlightRef,
    setSelectionActionPending,
  } = params
  const prevFileRef = useRef(selectedFile)

  // 切章时中止在途选区改写并解除按钮锁定
  useEffect(() => {
    if (prevFileRef.current === selectedFile) return
    prevFileRef.current = selectedFile
    selectionGenerationRef.current += 1
    selectionActionAbortRef.current?.abort()
    selectionActionAbortRef.current = null
    selectionActionInFlightRef.current = false
    setSelectionActionPending(false)
  }, [
    selectedFile,
    selectionActionAbortRef,
    selectionActionInFlightRef,
    selectionGenerationRef,
    setSelectionActionPending,
  ])

  // 卸载时中止在途流，不再触发已卸载组件的 state 更新
  useEffect(() => {
    const abortRef = selectionActionAbortRef
    const inFlightRef = selectionActionInFlightRef
    const genRef = selectionGenerationRef
    return () => {
      genRef.current += 1
      abortRef.current?.abort()
      abortRef.current = null
      inFlightRef.current = false
    }
  }, [selectionActionAbortRef, selectionActionInFlightRef, selectionGenerationRef])
}

async function runSelectionTransformStream(params: {
  action: ChapterSelectionAction
  selection: ChapterBodySelection
  customInstruction: string | null
  actionLabel: string
  llmConfig: ReturnType<typeof resolveDefaultModel>
  projectPath: string | null
  gen: number
  isCurrent: () => boolean
  selectionGenerationRef: RefObject<number>
  mountedRef: RefObject<boolean>
  selectionActionAbortRef: RefObject<AbortController | null>
  selectionActionFirstTokenRef: RefObject<boolean>
  selectionActionInFlightRef: RefObject<boolean>
  selectionActionTimedOutRef: RefObject<boolean>
  setSaveStatus: Dispatch<SetStateAction<string>>
  setSelectionActionPending: Dispatch<SetStateAction<boolean>>
  setSelectionTransformAction: Dispatch<SetStateAction<ChapterSelectionAction | null>>
  setSelectionTransformInstruction?: Dispatch<SetStateAction<string | null>>
  setSelectionTransformCandidateContent: Dispatch<SetStateAction<string>>
  setSelectionTransformConflict?: Dispatch<SetStateAction<string | null>>
  setSelectionTransformOpen: Dispatch<SetStateAction<boolean>>
  setSelectionTransformSelection: Dispatch<SetStateAction<ChapterBodySelection | null>>
  setSelectionTransformSourceContent: Dispatch<SetStateAction<string>>
  t: TFunction
}): Promise<void> {
  const {
    action, selection, customInstruction, actionLabel, llmConfig, projectPath, gen, isCurrent,
    selectionGenerationRef, mountedRef, selectionActionAbortRef, selectionActionFirstTokenRef,
    selectionActionInFlightRef, selectionActionTimedOutRef, setSaveStatus, setSelectionActionPending,
    setSelectionTransformAction, setSelectionTransformInstruction, setSelectionTransformCandidateContent,
    setSelectionTransformConflict, setSelectionTransformOpen, setSelectionTransformSelection,
    setSelectionTransformSourceContent, t,
  } = params

  const finishIfCurrentGen = () => {
    if (selectionGenerationRef.current === gen) {
      selectionActionAbortRef.current = null
      selectionActionInFlightRef.current = false
      if (mountedRef.current) setSelectionActionPending(false)
    }
  }

  let customDeAiSkill: string | null = null
  try {
    customDeAiSkill = await loadOptionalSelectionSkill(action, customInstruction, projectPath, t)
  } catch (err) {
    if (isCurrent()) setSaveStatus(formatOperationError(t, err))
    finishIfCurrentGen()
    return
  }

  if (!isCurrent()) {
    finishIfCurrentGen()
    return
  }

  const controller = new AbortController()
  selectionActionAbortRef.current = controller
  selectionActionTimedOutRef.current = false
  selectionActionFirstTokenRef.current = false
  const deadline = setTimeout(() => {
    selectionActionTimedOutRef.current = true
    controller.abort()
  }, DE_AI_SELECTION_TIMEOUT_MS)

  let result = ""
  try {
    await streamChatManaged(
      llmConfig,
      buildSelectionTransformMessages(action, selection.text, customDeAiSkill, customInstruction),
      {
        onToken: (token) => {
          if (!isCurrent()) return
          result += token
          if (!selectionActionFirstTokenRef.current) {
            selectionActionFirstTokenRef.current = true
            setSaveStatus(t("components.layout.usePreviewSelectionTransform.generating", { action: actionLabel }))
          }
        },
        onDone: () => {
          clearTimeout(deadline)
          if (!isCurrent()) return
          if (controller.signal.aborted) {
            setSaveStatus(
              selectionActionTimedOutRef.current
                ? selectionTimeoutMessage(actionLabel, selectionActionFirstTokenRef.current)
                : t("components.layout.usePreviewSelectionTransform.cancelled", { action: actionLabel }),
            )
            return
          }
          setSelectionTransformAction(action)
          setSelectionTransformInstruction?.(customInstruction)
          setSelectionTransformSelection(selection)
          setSelectionTransformSourceContent(selection.text)
          setSelectionTransformCandidateContent(result)
          setSelectionTransformConflict?.(null)
          setSelectionTransformOpen(true)
          setSaveStatus("")
        },
        onError: (error) => {
          clearTimeout(deadline)
          if (!isCurrent()) return
          reportSelectionTransformFailure(error, actionLabel, setSaveStatus, t)
        },
      }, controller.signal, undefined, { source: "PreviewSelectionTransform" })
  } catch (err) {
    clearTimeout(deadline)
    if (!isCurrent()) return
    reportSelectionTransformFailure(err, actionLabel, setSaveStatus, t)
  } finally {
    clearTimeout(deadline)
    finishIfCurrentGen()
  }
}

export function usePreviewSelectionTransform(params: UsePreviewSelectionTransformParams) {
  const {
    fileContent,
    handleSave,
    mountedRef,
    project,
    selectedFile,
    selectedFileRef,
    selectionActionAbortRef,
    selectionActionFirstTokenRef,
    selectionActionInFlightRef,
    selectionActionTimedOutRef,
    selectionTransformCandidateContent,
    selectionTransformSelection,
    setSaveStatus, setSelectionActionPending, setSelectionTransformAction,
    setSelectionTransformInstruction, setSelectionTransformCandidateContent,
    setSelectionTransformConflict, setSelectionTransformOpen, setSelectionTransformSelection,
    setSelectionTransformSourceContent, t,
  } = params
  const selectionGenerationRef = useRef(0)

  useSelectionTransformFileReset({
    selectedFile,
    selectionGenerationRef,
    selectionActionAbortRef,
    selectionActionInFlightRef,
    setSelectionActionPending,
  })

  const handleSelectionActionCancel = useCallback(() => {
    selectionActionAbortRef.current?.abort()
  }, [selectionActionAbortRef])

  const handleSelectionAction = useCallback(async (
    action: ChapterSelectionAction,
    selection: ChapterBodySelection,
    options?: SelectionTransformOptions,
  ) => {
    if (!selection.text.trim()) return
    // 防重入：处理中直接忽略二次触发（浮动工具栏按钮 disabled 为 UX 强化）
    if (selectionActionInFlightRef.current) return
    const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
    if (!hasUsableLlm(llmConfig)) {
      setSaveStatus(t("components.layout.usePreviewSelectionTransform.noModel"))
      return
    }

    const customInstruction = options?.customInstruction?.trim() || null
    const actionFile = selectedFileRef.current
    const gen = ++selectionGenerationRef.current
    const isCurrent = () =>
      mountedRef.current
      && selectedFileRef.current === actionFile
      && selectionGenerationRef.current === gen
    const actionLabel = customInstruction
      ? t("editor.inlineAi.actionLabel")
      : t(action === "polish" ? "components.layout.usePreviewSelectionTransform.actionPolish" : "components.layout.usePreviewSelectionTransform.actionDeAi")

    selectionActionInFlightRef.current = true
    setSelectionActionPending(true)
    setSaveStatus(t("components.layout.usePreviewSelectionTransform.invokingModel", { action: actionLabel }))

    await runSelectionTransformStream({
      action,
      selection,
      customInstruction,
      actionLabel,
      llmConfig,
      projectPath: project?.path ?? null,
      gen,
      isCurrent,
      selectionGenerationRef,
      mountedRef,
      selectionActionAbortRef,
      selectionActionFirstTokenRef,
      selectionActionInFlightRef,
      selectionActionTimedOutRef,
      setSaveStatus,
      setSelectionActionPending,
      setSelectionTransformAction,
      setSelectionTransformInstruction,
      setSelectionTransformCandidateContent,
      setSelectionTransformConflict,
      setSelectionTransformOpen,
      setSelectionTransformSelection,
      setSelectionTransformSourceContent,
      t,
    })
  }, [
    mountedRef, project, selectedFileRef, selectionActionAbortRef, selectionActionFirstTokenRef,
    selectionActionInFlightRef, selectionActionTimedOutRef, setSaveStatus, setSelectionActionPending,
    setSelectionTransformAction, setSelectionTransformInstruction, setSelectionTransformCandidateContent,
    setSelectionTransformConflict, setSelectionTransformOpen, setSelectionTransformSelection,
    setSelectionTransformSourceContent, t,
  ])

  const handleApplySelectionTransform = useCallback(() => {
    if (!selectionTransformSelection || !selectionTransformCandidateContent) return
    const { rawBlock, body } = parseFrontmatter(fileContent)
    const { heading, body: currentBody } = splitChapterHeading(body)
    const replaced = relocateAndReplaceSelection(currentBody, selectionTransformSelection, selectionTransformCandidateContent)
    if (!replaced.ok) {
      setSelectionTransformConflict?.(t("components.layout.usePreviewSelectionTransform.conflictKeepCandidate"))
      setSaveStatus(t("components.layout.usePreviewSelectionTransform.conflictRetry"))
      return
    }
    handleSave(rawBlock + rebuildChapterBody(heading, replaced.body))
    resetSelectionTransformDialog({
      setSelectionTransformOpen,
      setSelectionTransformAction,
      setSelectionTransformInstruction,
      setSelectionTransformSelection,
      setSelectionTransformSourceContent,
      setSelectionTransformCandidateContent,
      setSelectionTransformConflict,
    })
    setSaveStatus("")
  }, [
    fileContent, handleSave, selectionTransformCandidateContent, selectionTransformSelection,
    setSaveStatus, setSelectionTransformAction, setSelectionTransformInstruction,
    setSelectionTransformCandidateContent, setSelectionTransformConflict,
    setSelectionTransformOpen, setSelectionTransformSelection, setSelectionTransformSourceContent, t,
  ])

  const handleCopySelectionTransform = useCallback(
    () => copyTransformText(selectionTransformCandidateContent, t),
    [selectionTransformCandidateContent, t],
  )

  const handleCloseSelectionTransform = useCallback(() => {
    resetSelectionTransformDialog({
      setSelectionTransformOpen,
      setSelectionTransformAction,
      setSelectionTransformInstruction,
      setSelectionTransformSelection,
      setSelectionTransformSourceContent,
      setSelectionTransformCandidateContent,
      setSelectionTransformConflict,
    })
  }, [
    setSelectionTransformAction, setSelectionTransformInstruction, setSelectionTransformCandidateContent,
    setSelectionTransformConflict, setSelectionTransformOpen, setSelectionTransformSelection,
    setSelectionTransformSourceContent,
  ])

  return {
    handleSelectionActionCancel, handleSelectionAction, handleApplySelectionTransform,
    handleCopySelectionTransform, handleCloseSelectionTransform,
  }
}
