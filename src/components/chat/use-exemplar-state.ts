// Copyright (c) 2024 Niko-hub contributors. MIT License.
import { useState, useCallback } from "react"
import {
  markStyleExemplarViaRust,
  loadStyleExemplarsViaRust,
  deleteStyleExemplarViaRust,
  type StyleExemplarMarkType,
  type StyleExemplarRecord,
} from "@/commands/exemplar"
import { appendExemplarABSample, exemplarABStats, loadCognitionState } from "@/lib/novel/character"
import { normalizePath, getFileName } from "@/lib/path-utils"
import { toast } from "@/lib/toast"
import { toErrorMessage } from "@/lib/utils"
import i18n from "@/i18n"

/**
 * Manages the Style Exemplar marking UI state and operations.
 *
 * Style exemplars are user-selected text passages marked as positive
 * writing-style anchors (C-001 Draft-first exception — user markings,
 * not AI-generated). They are persisted via Rust commands to
 * .novel/style-exemplars.json and injected through the context pack.
 *
 * Also manages A/B scoring (1-5 stars) for exemplar-enabled vs disabled
 * writing quality comparison, persisted to cognition-state.json.
 *
 * Extracted from chat-panel.tsx to isolate exemplar concern from the
 * main chat component.
 */
export function useExemplarState(params: {
  project: { path: string } | null
  selectedFile: string | null
  /** 异常文案格式化（ panel 传入 (err) => formatOperationError(t, err)；缺省回退 toErrorMessage ） */
  formatError?: (err: unknown) => string
}) {
  const { project, selectedFile, formatError } = params

  const [exemplarDialog, setExemplarDialog] = useState<{
    open: boolean
    text: string
    chapterId: string
  }>({ open: false, text: "", chapterId: "" })
  const [exemplarMarkType, setExemplarMarkType] = useState<StyleExemplarMarkType>("style")
  const [exemplarNote, setExemplarNote] = useState("")
  const [exemplarCount, setExemplarCount] = useState<number>(0)
  const [exemplarFeedback, setExemplarFeedback] = useState<string>("")
  // ③-6 审计修复：范例列表 + 删除确认状态（与 chat-panel 内联实现 parity）。
  const [exemplarList, setExemplarList] = useState<StyleExemplarRecord[]>([])
  const [exemplarDeleteConfirmId, setExemplarDeleteConfirmId] = useState<string | null>(null)

  // Open exemplar dialog from current text selection (window.getSelection).
  const openExemplarDialogFromSelection = useCallback(async () => {
    if (!project) return
    const selection = window.getSelection?.()
    const text = selection?.toString().trim() ?? ""
    if (!text) {
      const message = i18n.t("chat.exemplar.selectFirst", { defaultValue: "请先在消息中选中一段文本" })
      setExemplarFeedback(message)
      toast.info(message)
      return
    }
    const pp = normalizePath(project.path)
    const chapterId = selectedFile ? getFileName(selectedFile) : "chat-selection"
    setExemplarDialog({ open: true, text, chapterId })
    setExemplarMarkType("style")
    setExemplarNote("")
    setExemplarFeedback("")
    try {
      const list = await loadStyleExemplarsViaRust(pp)
      setExemplarCount(list.length)
      setExemplarList(list)
    } catch {
      // non-fatal — 计数失败不阻断标记
    }
  }, [project, selectedFile])

  // Submit exemplar mark → Rust command writes .novel/style-exemplars.json
  const submitExemplarMark = useCallback(async () => {
    if (!project) return
    const pp = normalizePath(project.path)
    try {
      await markStyleExemplarViaRust(pp, {
        chapterId: exemplarDialog.chapterId,
        text: exemplarDialog.text,
        markType: exemplarMarkType,
        note: exemplarNote.trim() || undefined,
      })
      const list = await loadStyleExemplarsViaRust(pp)
      setExemplarCount(list.length)
      setExemplarList(list)
      setExemplarFeedback(i18n.t("chat.exemplar.savedFeedback", { defaultValue: "已收藏为文风范例，后续写作将参考这段风格" }))
      setExemplarDialog({ open: false, text: "", chapterId: "" })
    } catch (e) {
      setExemplarFeedback(
        i18n.t("chat.exemplar.saveFailed", {
          message: toErrorMessage(e),
          defaultValue: `收藏失败：${toErrorMessage(e)}`,
        }),
      )
    }
  }, [project, exemplarDialog, exemplarMarkType, exemplarNote])

  // ③-6 审计修复：删除一条已标记的 style exemplar（二次确认）。
  const deleteExemplar = useCallback(async (exemplarId: string) => {
    if (!project) return
    const pp = normalizePath(project.path)
    try {
      await deleteStyleExemplarViaRust(pp, exemplarId)
      const list = await loadStyleExemplarsViaRust(pp)
      setExemplarList(list)
      setExemplarCount(list.length)
      setExemplarFeedback(
        i18n.t("chat.exemplar.deletedFeedback", {
          id: exemplarId.slice(0, 8),
          defaultValue: `已移除这条文风范例（${exemplarId.slice(0, 8)}）`,
        }),
      )
      setExemplarDeleteConfirmId(null)
    } catch (e) {
      setExemplarFeedback(
        i18n.t("chat.exemplar.deleteFailed", {
          message: toErrorMessage(e),
          defaultValue: `删除失败：${toErrorMessage(e)}`,
        }),
      )
    }
  }, [project])

  // Submit A/B style quality score (1-5 stars) to cognition-state.json
  const submitExemplarABScore = useCallback(async (score: number, variant: "enabled" | "disabled") => {
    if (!project) return
    const feedback = await recordExemplarABScoreAndFormat(
      normalizePath(project.path),
      score,
      variant,
      selectedFile,
      formatError,
    )
    setExemplarFeedback(feedback)
  }, [project, selectedFile, formatError])

  return {
    exemplarDialog,
    setExemplarDialog,
    exemplarMarkType,
    setExemplarMarkType,
    exemplarNote,
    setExemplarNote,
    exemplarCount,
    exemplarFeedback,
    exemplarList,
    setExemplarList,
    exemplarDeleteConfirmId,
    setExemplarDeleteConfirmId,
    openExemplarDialogFromSelection,
    submitExemplarMark,
    deleteExemplar,
    submitExemplarABScore,
  }
}

async function recordExemplarABScoreAndFormat(
  projectPath: string,
  score: number,
  variant: "enabled" | "disabled",
  selectedFile: string | null | undefined,
  formatError?: (err: unknown) => string,
): Promise<string> {
  try {
    await appendExemplarABSample(projectPath, {
      variant,
      score,
      chapterId: selectedFile ? getFileName(selectedFile) : "chat",
      timestamp: new Date().toISOString(),
    })
    const state = await loadCognitionState(projectPath)
    const stats = exemplarABStats(state)
    const emptyLabel = i18n.t("chat.exemplar.noScoreYet", { defaultValue: "暂无" })
    const enabledStr = stats.enabledAvg !== null ? stats.enabledAvg.toFixed(2) : emptyLabel
    const disabledStr = stats.disabledAvg !== null ? stats.disabledAvg.toFixed(2) : emptyLabel
    const modeLabel = variant === "enabled"
      ? i18n.t("chat.exemplar.feedbackEnabled", { defaultValue: "开启参考时" })
      : i18n.t("chat.exemplar.feedbackDisabled", { defaultValue: "关闭参考时" })
    return i18n.t("chat.exemplar.scoreRecorded", {
      score,
      mode: modeLabel,
      enabledAvg: enabledStr,
      disabledAvg: disabledStr,
      defaultValue: `已记录反馈 ${score}★（${modeLabel}）— 开启参考均分 ${enabledStr}，关闭参考均分 ${disabledStr}`,
    })
  } catch (err) {
    // R4 共识（deepseek+qwen）: 评分提交失败原本无 catch ⇒ 浮空 rejection + 界面无反馈。
    return formatError ? formatError(err) : toErrorMessage(err)
  }
}
