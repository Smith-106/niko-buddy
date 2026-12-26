// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-fuse-helpers.ts — 项目/书规级动态硬熔断上限与修订轨迹评估辅助。
 */

import { loadBookRulesReadOnly } from "@/lib/novel/canon"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  DEFAULT_STAGNATION_WINDOW,
  HARD_FUSE_LIMIT,
  evaluateRevisionFuse,
  getExternalDraftFuseExtension,
  getExternalDraftReviewHistory,
  type NovelSessionStatus,
  type RevisionFuseEvaluation,
} from "@/lib/novel/control-plane"

export interface ResolveChapterFuseOptions {
  projectPath: string
  targetKey: string
  currentRound: number
  status: NovelSessionStatus | null
  loadBookRules?: (projectPath: string) => Promise<Awaited<ReturnType<typeof loadBookRulesReadOnly>>>
}

/**
 * 汇总 `.novel/book-rules.json` 的 `maxRevisionRounds`/`stagnationFuseWindow`
 * 与 `.novel/status.json` 的人工放行额度、审稿轨迹，返回完整熔断裁定。
 */
export async function resolveChapterFuseEvaluation(
  options: ResolveChapterFuseOptions,
): Promise<RevisionFuseEvaluation> {
  const loader = options.loadBookRules ?? ((pp: string) => loadBookRulesReadOnly(pp))
  let configuredBaseLimit = HARD_FUSE_LIMIT
  let stagnationWindow = DEFAULT_STAGNATION_WINDOW
  try {
    const loaded = await loader(options.projectPath)
    if (loaded.loaded) {
      if (loaded.rules.maxRevisionRounds !== undefined) {
        configuredBaseLimit = loaded.rules.maxRevisionRounds
      }
      if (loaded.rules.stagnationFuseWindow !== undefined) {
        stagnationWindow = loaded.rules.stagnationFuseWindow
      }
    }
  } catch (err) {
    logger.warn("mcp:draft-fuse", "loadBookRules fallback to default HARD_FUSE_LIMIT", {
      error: toErrorMessage(err),
    })
    configuredBaseLimit = HARD_FUSE_LIMIT
  }
  const extensionRounds = options.targetKey
    ? getExternalDraftFuseExtension(options.status, options.targetKey)
    : 0
  const history = options.targetKey
    ? getExternalDraftReviewHistory(options.status, options.targetKey)
    : []
  return evaluateRevisionFuse({
    currentRound: options.currentRound,
    configuredBaseLimit,
    extensionRounds,
    history,
    stagnationWindow,
  })
}
