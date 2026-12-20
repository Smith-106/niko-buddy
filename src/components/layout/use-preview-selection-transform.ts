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
import { streamChatManaged } from "@/lib/llm-stream"
import { buildDeAiRewriteMessages } from "@/lib/novel/de-ai"
import { resolveDefaultModel } from "@/lib/novel/tools"
import { toErrorMessage } from "@/lib/utils"
import { toast } from "@/lib/toast"
import { DE_AI_SELECTION_TIMEOUT_MS, selectionTimeoutMessage } from "./preview-panel-helpers"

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
    toast.success(t("chat.copied", { defaultValue: "已复制" }))
  } catch {
    toast.error(t("chat.copyFailed", { defaultValue: "复制失败" }))
  }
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
    setSelectionTransformCandidateContent, setSelectionTransformConflict,
    setSelectionTransformOpen, setSelectionTransformSelection,
    setSelectionTransformSourceContent, t,
  } = params

  const handleSelectionActionCancel = useCallback(() => {
    selectionActionAbortRef.current?.abort()
  }, [selectionActionAbortRef])

  const handleSelectionAction = useCallback(async (action: ChapterSelectionAction, selection: ChapterBodySelection) => {
    if (!selection.text.trim()) return
    // 防重入：处理中直接忽略二次触发（浮动工具栏按钮 disabled 为 UX 强化）
    if (selectionActionInFlightRef.current) return
    const llmConfig = resolveDefaultModel(useWikiStore.getState().llmConfig)
    if (!hasUsableLlm(llmConfig)) {
      setSaveStatus("未配置可用的 AI 模型，无法处理选中文本")
      return
    }

    const actionFile = selectedFileRef.current
    const actionLabel = action === "polish" ? "AI润色" : "去AI味"

    selectionActionInFlightRef.current = true
    setSelectionActionPending(true)
    setSaveStatus(`正在调用模型，${actionLabel}中…`)

    let customDeAiSkill: string | null = null
    try {
      const { loadUnifiedDeAiSkillPrompt } = await import("@/lib/novel/de-ai")
      customDeAiSkill = await loadUnifiedDeAiSkillPrompt(
        project?.path ?? null,
        action === "de-ai" ? "去AI味" : "润色",
        undefined
      )
    } catch (err) {
      // R4 共识（deepseek+glm high）: 原 await 在 try 外 ⇒ selectionActionPending 卡死 +
      // 未处理 rejection。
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
        action === "polish"
          ? buildPolishSelectionMessages(selection.text)
          : buildDeAiRewriteMessages(selection.text, customDeAiSkill || undefined),
        {
          onToken: (token) => {
            result += token
            if (!selectionActionFirstTokenRef.current) {
              selectionActionFirstTokenRef.current = true
              setSaveStatus(`正在生成${actionLabel}结果…`)
            }
          },
          onDone: () => {
            clearTimeout(deadline)
            if (!mountedRef.current || selectedFileRef.current !== actionFile) return
            if (controller.signal.aborted) {
              setSaveStatus(
                selectionActionTimedOutRef.current
                  ? selectionTimeoutMessage(actionLabel, selectionActionFirstTokenRef.current)
                  : `${actionLabel}已取消`,
              )
              return
            }
            setSelectionTransformAction(action)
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
            // F-16 (CWE-532 / PAT-DC1-MSG-UI): err.message from the LLM transport may
            // carry provider endpoint URL / auth header — strip before surfacing in
            // the saveStatus UI. Raw message logged to console only.
            // (Twin of ingest.ts activity sites; PAT-G2 console-sanitized but UI-twin
            // missed — both onError and catch paths now strip.)
            const raw = toErrorMessage(error)
            console.error(`${actionLabel}失败:`, raw)
            const safe = raw.replace(/https?:\/\/[^\s"']+/g, "[url]").replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
            setSaveStatus(`${actionLabel}失败：${safe}`)
          },
        }, controller.signal, undefined, { source: "PreviewSelectionTransform" })
    } catch (err) {
      // F-16 (CWE-532 / PAT-DC1-MSG-UI): catch-path twin of onError above.
      clearTimeout(deadline)
      const message = toErrorMessage(err)
      const safe = message.replace(/https?:\/\/[^\s"']+/g, "[url]").replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
      if (!mountedRef.current || selectedFileRef.current !== actionFile) return
      console.error(`${actionLabel}失败:`, message)
      setSaveStatus(`${actionLabel}失败：${safe}`)
    } finally {
      clearTimeout(deadline)
      selectionActionAbortRef.current = null
      selectionActionInFlightRef.current = false
      if (mountedRef.current) setSelectionActionPending(false)
    }
  }, [
    mountedRef, project, selectedFileRef, selectionActionAbortRef, selectionActionFirstTokenRef,
    selectionActionInFlightRef, selectionActionTimedOutRef, setSaveStatus, setSelectionActionPending,
    setSelectionTransformAction, setSelectionTransformCandidateContent, setSelectionTransformConflict,
    setSelectionTransformOpen, setSelectionTransformSelection, setSelectionTransformSourceContent, t,
  ])

  const handleApplySelectionTransform = useCallback(() => {
    if (!selectionTransformSelection || !selectionTransformCandidateContent) return
    const { rawBlock, body } = parseFrontmatter(fileContent)
    const { heading, body: currentBody } = splitChapterHeading(body)
    const replaced = relocateAndReplaceSelection(currentBody, selectionTransformSelection, selectionTransformCandidateContent)
    if (!replaced.ok) {
      setSelectionTransformConflict?.("正文内容已变化，未能自动定位原片段；已保留下方改写结果，可直接编辑或一键复制后粘贴。")
      setSaveStatus("正文内容已变化，请重新选中文本后再试")
      return
    }
    handleSave(rawBlock + rebuildChapterBody(heading, replaced.body))
    setSelectionTransformOpen(false)
    setSelectionTransformAction(null)
    setSelectionTransformSelection(null)
    setSelectionTransformSourceContent("")
    setSelectionTransformCandidateContent("")
    setSelectionTransformConflict?.(null)
    setSaveStatus("")
  }, [
    fileContent, handleSave, selectionTransformCandidateContent, selectionTransformSelection,
    setSaveStatus, setSelectionTransformAction, setSelectionTransformCandidateContent,
    setSelectionTransformConflict, setSelectionTransformOpen, setSelectionTransformSelection,
    setSelectionTransformSourceContent,
  ])

  const handleCopySelectionTransform = useCallback(
    () => copyTransformText(selectionTransformCandidateContent, t),
    [selectionTransformCandidateContent, t],
  )

  const handleCloseSelectionTransform = useCallback(() => {
    setSelectionTransformOpen(false)
    setSelectionTransformAction(null)
    setSelectionTransformSelection(null)
    setSelectionTransformSourceContent("")
    setSelectionTransformCandidateContent("")
    setSelectionTransformConflict?.(null)
  }, [
    setSelectionTransformAction, setSelectionTransformCandidateContent, setSelectionTransformConflict,
    setSelectionTransformOpen, setSelectionTransformSelection, setSelectionTransformSourceContent,
  ])

  return {
    handleSelectionActionCancel, handleSelectionAction, handleApplySelectionTransform,
    handleCopySelectionTransform, handleCloseSelectionTransform,
  }
}
