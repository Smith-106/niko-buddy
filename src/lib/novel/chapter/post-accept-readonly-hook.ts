// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * post-accept-readonly-hook.ts — #169 Slot 4 只读 `post_accept_ingest` 挂点执行器。
 *
 * 硬边界（严格只读）：
 * 1. 仅在正式章事务落盘与入库结算之后软执行；
 * 2. 任何钩子异常或配置读取异常一律降级为告警诊断（warnings），绝不抛错、绝不阻断正式入库；
 * 3. 本模块不导入任何文件系统写入 API，不写正式正文、真源投影或 `.novel/status.json`；
 * 4. 向钩子透传只读元数据摘要（promptFragments/notes 收集袋），隔离写副作用。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import type { WorkflowConfig } from "../control-plane/workflow-config-store"
import { resolveEffectivePipelineRecipe } from "../control-plane/pipeline-recipe"
import { runNovelSkillHooks, type NovelSkillHook } from "../skills/novel-skill-hooks"

export type { NovelSkillHook }

export interface PostAcceptReadOnlyHookInput {
  readonly projectPath: string
  readonly formalChapterPath: string
  readonly chapterNumber?: number
  readonly ingestStatus: string
  readonly workflowConfig?: WorkflowConfig | null
  readonly extraHooks?: readonly NovelSkillHook[]
}

export interface PostAcceptReadOnlyHookResult {
  readonly stage: "post_accept_ingest"
  readonly readOnly: true
  readonly executed: boolean
  readonly skippedReason?: string
  readonly notes: readonly string[]
  readonly promptFragments: readonly string[]
  readonly warnings: readonly string[]
}

export function shouldAttachPostAcceptHookResult(
  result: PostAcceptReadOnlyHookResult,
  input: Pick<PostAcceptReadOnlyHookInput, "workflowConfig" | "extraHooks">,
): boolean {
  return (
    result.notes.length > 0
    || result.promptFragments.length > 0
    || result.warnings.length > 0
    || Boolean(result.skippedReason)
    || Boolean(input.extraHooks?.length)
    || input.workflowConfig !== undefined
  )
}

/**
 * 在正式章落盘与入库后执行只读 `post_accept_ingest` Track B 诊断挂点。
 * 异常一律捕获并降级写入 `warnings`，永不抛出、永不阻断正式入库，也永不写入正文/真源/status.json。
 */
export async function runPostAcceptReadOnlyHooks(
  input: PostAcceptReadOnlyHookInput,
): Promise<PostAcceptReadOnlyHookResult> {
  const warnings: string[] = []
  try {
    const resolvedRecipe = resolveEffectivePipelineRecipe(input.workflowConfig)
    if (resolvedRecipe && resolvedRecipe.postAccept.enabled === false) {
      return {
        stage: "post_accept_ingest",
        readOnly: true,
        executed: false,
        skippedReason: "disabled_by_recipe",
        notes: [],
        promptFragments: [],
        warnings: [],
      }
    }

    const allowedIds = resolvedRecipe?.postAccept.readOnlyHookIds
    const filteredExtraHooks =
      allowedIds && allowedIds.length > 0 && input.extraHooks
        ? input.extraHooks.filter((h) => allowedIds.includes(h.id))
        : input.extraHooks

    const ctx = await runNovelSkillHooks("post_accept_ingest", {
      projectPath: input.projectPath,
      chapterNumber: input.chapterNumber,
      ...(input.workflowConfig !== undefined ? { workflowConfig: input.workflowConfig } : {}),
      ...(filteredExtraHooks ? { extraHooks: filteredExtraHooks } : {}),
    })

    for (const note of ctx.bag.notes) {
      if (note.includes("failed soft:")) {
        warnings.push(note)
        logger.warn("PostAcceptReadOnlyHook", note, {
          formalChapterPath: input.formalChapterPath,
          ingestStatus: input.ingestStatus,
        })
      }
    }

    return {
      stage: "post_accept_ingest",
      readOnly: true,
      executed: true,
      notes: Object.freeze([...ctx.bag.notes]),
      promptFragments: Object.freeze([...ctx.bag.promptFragments]),
      warnings: Object.freeze(warnings),
    }
  } catch (err) {
    const warning = `post_accept_ingest read-only hook degraded: ${toErrorMessage(err)}`
    warnings.push(warning)
    logger.warn("PostAcceptReadOnlyHook", warning, {
      formalChapterPath: input.formalChapterPath,
      ingestStatus: input.ingestStatus,
    })
    return {
      stage: "post_accept_ingest",
      readOnly: true,
      executed: false,
      skippedReason: "degraded_error",
      notes: [],
      promptFragments: [],
      warnings: Object.freeze(warnings),
    }
  }
}
