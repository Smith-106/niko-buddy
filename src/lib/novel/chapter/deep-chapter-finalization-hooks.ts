// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * deep-chapter-finalization-hooks.ts — 阶段 3.7 `post_draft_light_check` Track B 挂点外抽辅助模块。
 *
 * 从 `deep-chapter-finalization.ts` 外抽以保持主文件低于 1200 行棘轮上限；
 * 所有挂点异常软隔离，仅记日志，永不阻断初稿与 StateDelta 轻检主链。
 */
import { logger, toErrorMessage } from "@/lib/utils"
import type { WorkflowConfig } from "../control-plane/workflow-config-store"
import { runNovelSkillHooks, type NovelSkillContext } from "../skills/novel-skill-hooks"
import { formatStageThinking } from "./chapter-utils"
import type { DeepChapterGenerationCallbacks } from "./deep-chapter-types"

export type PostDraftHookWorkflowConfig = WorkflowConfig | null

export interface PostDraftLightCheckHookParams {
  projectPath: string
  chapterNumber: number | undefined
  draftContent: string
  workflowConfig?: PostDraftHookWorkflowConfig
  callbacks?: DeepChapterGenerationCallbacks
}

/**
 * 触发 `post_draft_light_check` Track B 技能挂点（复用单章 `workflowConfig` 快照）。
 * 零注册钩子时由 `runNovelSkillHooks` 直接短路且跳过冗余读盘；有提示片段时透出思考播报。
 */
export async function runPostDraftLightCheckHook(
  params: PostDraftLightCheckHookParams,
): Promise<NovelSkillContext | null> {
  try {
    const hookCtx = await runNovelSkillHooks("post_draft_light_check", {
      projectPath: params.projectPath,
      chapterNumber: params.chapterNumber,
      ...(params.workflowConfig !== undefined ? { workflowConfig: params.workflowConfig } : {}),
    })
    const fragments = hookCtx.bag.promptFragments.filter((frag) => frag.trim().length > 0)
    if (fragments.length > 0) {
      params.callbacks?.onThinking?.(
        formatStageThinking("阶段3.7：初稿 Track B 技能轻检", fragments.join("\n")),
      )
    }
    return hookCtx
  } catch (error) {
    logger.warn("DeepChapter", "post_draft_light_check skill hooks soft-failed", {
      error: toErrorMessage(error),
    })
    return null
  }
}
