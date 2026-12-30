// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * deep-chapter-context-enrichments.ts — Stage 1.5 真实章节蓝图提取与写前可选上下文装配辅助。
 *
 * 从 `deep-chapter-context-assembly.ts` 外抽，防止主文件触碰 1200 行体积棘轮。
 */

import { logger, toErrorMessage } from "@/lib/utils"
import type { ContextPack } from "../context/context-engine"
import { flattenOutlineChapters, type OutlineModelChapter } from "../planning/outline-model"
import { loadOutlineModel } from "../planning/outline-model-store"
import type { DeepChapterGenerationInput } from "./deep-chapter-generation"

function formatOutlineChapterBlueprint(ch: OutlineModelChapter): string {
  const lines: string[] = [`第${ch.chapter}章 ${ch.title}`.trim()]
  if (ch.prose.goal) lines.push(`目标：${ch.prose.goal}`)
  if (ch.prose.scenes.length > 0) lines.push(`场景：${ch.prose.scenes.join(" → ")}`)
  if (ch.prose.emotion) lines.push(`情绪线：${ch.prose.emotion}`)
  if (ch.entities.length > 0) lines.push(`出场实体：${ch.entities.join("、")}`)
  if (ch.constraints.length > 0) lines.push(`约束：${ch.constraints.join("；")}`)
  return lines.join("\n")
}

function extractOutlineChapterSection(outline: string, chapterNumber?: number): string {
  if (!outline.trim() || chapterNumber == null) return ""
  const headingRe = new RegExp(`^#{1,4}\\s*(?:第\\s*0*${chapterNumber}\\s*章|Chapter\\s+0*${chapterNumber}\\b).*$`, "im")
  const match = headingRe.exec(outline)
  if (!match || match.index === undefined) return ""
  const tail = outline.slice(match.index)
  const nextHeadingIdx = tail.slice(match[0].length).search(/\r?\n#{1,4}\s+(?:第\s*\d+\s*章|Chapter\s+\d+\b)/i)
  const section = nextHeadingIdx >= 0 ? tail.slice(0, match[0].length + nextHeadingIdx) : tail
  return section.trim().slice(0, 3000)
}

/**
 * 提取 Stage 1.5 场景拆解使用的真实章节蓝图（#196.2）：
 * 优先级：显式 planBlueprint > outline-model.json 匹配章 > outline 中的结构化章节块 > 更详尽的 chapterGoal > userRequest 兜底。
 */
export async function resolveSceneBreakdownBlueprint(
  input: DeepChapterGenerationInput,
  contextPack: ContextPack,
): Promise<string> {
  const explicitPlan = input.planBlueprint?.trim()
  if (explicitPlan) return explicitPlan

  if (input.projectPath.trim() && input.chapterNumber != null) {
    try {
      const loaded = await loadOutlineModel(input.projectPath)
      const matched = loaded.model
        ? flattenOutlineChapters(loaded.model).find((ch) => ch.chapter === input.chapterNumber)
        : undefined
      if (matched && (matched.prose.goal || matched.prose.scenes.length > 0 || matched.title)) {
        return formatOutlineChapterBlueprint(matched)
      }
    } catch (err) {
      logger.warn("DeepChapterContext", "resolveSceneBreakdownBlueprint outline-model load failed (non-fatal)", {
        error: toErrorMessage(err),
      })
    }
  }

  const outlineSection = extractOutlineChapterSection(contextPack.outline ?? "", input.chapterNumber)
  if (outlineSection) return outlineSection

  const goal = contextPack.chapterGoal?.trim() ?? ""
  const req = input.userRequest.trim()
  if (goal && (!req || goal.length > req.length)) {
    return goal
  }
  return input.userRequest
}
