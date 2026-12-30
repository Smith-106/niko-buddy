// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-stage6-polish-button.tsx — 草稿抽屉按需触发 Stage 6 原位局部精修按钮（#196.2）。
 *
 * 严守 Draft-first 边界：仅将精修结果写回 `.qm-drafts/` 修订草稿，绝不直写正式章节文件，
 * 且仅在 UI/API 层暴露，严禁注册顶层 MCP 工具。
 */

import { useState } from "react"
import { useTranslation } from "react-i18next"
import { hasUsableLlm } from "@/lib/has-usable-llm"
import {
  readDraftChapterNumber,
  runManualDraftStage6Polish,
  type ManualDraftStage6PolishParams,
  type ManualDraftStage6PolishResult,
} from "@/lib/novel/chapter"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { logger, toErrorMessage } from "@/lib/utils"
import { useWikiStore } from "@/stores/wiki-store"

export interface DraftStage6PolishButtonProps {
  readonly projectPath: string
  readonly draft: ChapterDraft
  readonly onDone: (tone: "success" | "warning" | "error", message: string, shouldReload: boolean) => void
  readonly runPolish?: (params: ManualDraftStage6PolishParams) => Promise<ManualDraftStage6PolishResult>
}

export function DraftStage6PolishButton({
  projectPath,
  draft,
  onDone,
  runPolish,
}: DraftStage6PolishButtonProps) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)

  if (draft.status === "saved") return null

  async function handlePolish(): Promise<void> {
    if (busy || !projectPath.trim()) return
    const { llmConfig, novelConfig } = useWikiStore.getState()
    if (!runPolish && !hasUsableLlm(llmConfig)) {
      onDone("warning", t("workspace.draftDock.stage6PolishNoModel"), false)
      return
    }
    setBusy(true)
    try {
      const executor = runPolish ?? runManualDraftStage6Polish
      const res = await executor({
        projectPath,
        draftId: draft.id,
        chapterName: draft.chapterName,
        currentContent: draft.content,
        chapterNumber: readDraftChapterNumber(draft.chapterName),
        llmConfig,
        novelConfig,
      })
      if (res.polishResult.rolledBack) {
        onDone(
          "warning",
          t("workspace.draftDock.stage6PolishRolledBack", {
            reason: res.polishResult.rolledBackReason ?? "",
          }),
          false,
        )
      } else if (res.draftUpdated) {
        onDone(
          "success",
          t("workspace.draftDock.stage6PolishDone", {
            count: res.polishResult.appliedEditsCount,
          }),
          true,
        )
      } else {
        onDone("warning", t("workspace.draftDock.stage6PolishUnchanged"), false)
      }
    } catch (err) {
      const message = toErrorMessage(err)
      logger.warn("DraftStage6PolishButton", "Stage 6 manual polish failed", {
        draftId: draft.id,
        error: message,
      })
      onDone("error", t("workspace.draftDock.stage6PolishFailed", { message }), false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      disabled={busy}
      data-testid={`chapter-draft-stage6-polish-${draft.id}`}
      className="rounded border border-primary/50 px-2 py-1 text-xs text-primary hover:bg-primary/10 disabled:opacity-40"
      onClick={() => void handlePolish()}
    >
      {busy ? t("workspace.draftDock.stage6PolishBusy") : t("workspace.draftDock.stage6PolishBtn")}
    </button>
  )
}
