import { useCallback, type Dispatch, type RefObject, type SetStateAction } from "react"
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
import { DE_AI_SELECTION_TIMEOUT_MS, selectionTimeoutMessage } from "./preview-panel-helpers"

const CUSTOM_REWRITE_SYSTEM_PROMPT = [
  "你是长篇小说写作编辑助手。请严格遵循作者给出的自由改写指令改写选中的小说正文片段。",
  "除非指令明确要求调整，否则请保留既有剧情事实、人物设定与时间线一致性。",
  "输出仅返回改写后的正文片段，不要添加任何解释、前缀或 Markdown 围栏。",
].join("\n")

function buildCustomInstructionMessages(text: string, instruction: string): ChatMessage[] {
  return [
    { role: "system", content: CUSTOM_REWRITE_SYSTEM_PROMPT },
    {
      role: "user",
      content: `改写指令：${instruction}\n\n请仅返回改写后的正文片段，不要解释。\n\n待改写正文：\n\n${text}`,
    },
  ]
}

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
  handleSave: (markdown: string, explicitSave?: boolean) => void
  mountedRef: RefObject<boolean>
  project: WikiState["project"]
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

export function usePreviewSelectionTransform(params: UsePreviewSelectionTransformParams) {
  const {
    fileContent,
    handleSave,
    mountedRef,
    project,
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
    const actionLabel = customInstruction
      ? t("editor.inlineAi.actionLabel", { defaultValue: "AI改写" })
      : t(action === "polish" ? "components.layout.usePreviewSelectionTransform.actionPolish" : "components.layout.usePreviewSelectionTransform.actionDeAi")

    selectionActionInFlightRef.current = true
    setSelectionActionPending(true)
    setSaveStatus(t("components.layout.usePreviewSelectionTransform.invokingModel", { action: actionLabel }))

    let customDeAiSkill: string | null = null
    try {
      customDeAiSkill = await loadOptionalSelectionSkill(action, customInstruction, project?.path ?? null, t)
    } catch (err) {
      if (mountedRef.current && selectedFileRef.current === actionFile) setSaveStatus(formatOperationError(t, err))
      selectionActionInFlightRef.current = false
      if (mountedRef.current) setSelectionActionPending(false)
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
            result += token
            if (!selectionActionFirstTokenRef.current) {
              selectionActionFirstTokenRef.current = true
              setSaveStatus(t("components.layout.usePreviewSelectionTransform.generating", { action: actionLabel }))
            }
          },
          onDone: () => {
            clearTimeout(deadline)
            if (!mountedRef.current || selectedFileRef.current !== actionFile) return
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
            if (!mountedRef.current || selectedFileRef.current !== actionFile) return
            reportSelectionTransformFailure(error, actionLabel, setSaveStatus, t)
          },
        }, controller.signal, undefined, { source: "PreviewSelectionTransform" })
    } catch (err) {
      clearTimeout(deadline)
      if (!mountedRef.current || selectedFileRef.current !== actionFile) return
      reportSelectionTransformFailure(err, actionLabel, setSaveStatus, t)
    } finally {
      clearTimeout(deadline)
      selectionActionAbortRef.current = null
      selectionActionInFlightRef.current = false
      if (mountedRef.current) setSelectionActionPending(false)
    }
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
    setSelectionTransformOpen(false)
    setSelectionTransformAction(null)
    setSelectionTransformInstruction?.(null)
    setSelectionTransformSelection(null)
    setSelectionTransformSourceContent("")
    setSelectionTransformCandidateContent("")
    setSelectionTransformConflict?.(null)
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
    setSelectionTransformOpen(false)
    setSelectionTransformAction(null)
    setSelectionTransformInstruction?.(null)
    setSelectionTransformSelection(null)
    setSelectionTransformSourceContent("")
    setSelectionTransformCandidateContent("")
    setSelectionTransformConflict?.(null)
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
