// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * outline-generation-sync.ts — 大纲原子写盘、planner 槽位解析、taskPrompts.outline 注入与 outline-model.json 非阻断同步。
 *
 * 从 `outline-generation.ts` 抽离，控制主文件远低于 1200 行棘轮红线。
 */

import { writeFileAtomic } from "@/commands/fs"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { resolveTaskExtraPrompt } from "../pipeline/task-customization"
import { resolveOptionalRoleModel } from "../tools/model-resolver"
import { parseOutlineMarkdownToModel } from "./outline-model-parse"
import { saveOutlineModel } from "./outline-model-store"

/** 统一大纲原子写盘入口（经 writeFileAtomic 防止半写损坏）。 */
export async function writeOutlineFileAtomic(path: string, content: string): Promise<void> {
  await writeFileAtomic(path, content)
}

/** 解析大纲生成/细化使用的 planner 角色模型槽位；未配置时原样回退当前 llmConfig。 */
export function resolveOutlinePlannerLlmConfig(
  llmConfig: LlmConfig,
  novelConfig?: NovelConfig,
): LlmConfig {
  const wikiState = getWikiStorePort().getState()
  const effectiveNovelConfig = novelConfig ?? wikiState.novelConfig
  if (!effectiveNovelConfig) return llmConfig
  return resolveOptionalRoleModel(llmConfig, effectiveNovelConfig, "planner", {
    providerConfigs: wikiState.providerConfigs ?? {},
    defaultLlmModel: wikiState.defaultLlmModel,
    aiChatModel: wikiState.aiChatModel,
  })
}

/** 注入 `novelConfig.taskPrompts.outline.extra`；为空时逐字节返回原 prompt。 */
export function appendOutlineTaskExtraPrompt(
  prompt: string,
  novelConfig?: NovelConfig,
): string {
  const effectiveNovelConfig = novelConfig ?? getWikiStorePort().getState().novelConfig
  const extra = resolveTaskExtraPrompt(effectiveNovelConfig, "outline")
  if (!extra) return prompt
  return `${prompt}\n\n## 任务自定义要求（outline）\n${extra}`
}

/**
 * 总大纲落盘后非阻断同步 `.novel/outline-model.json`（经唯一写入者 `saveOutlineModel`）。
 * 仅在成功解析出结构化卷/章节点时同步，失败只记告警绝不阻断大纲写盘。
 */
export async function syncOutlineModelAfterWrite(
  projectPath: string,
  outlineMarkdown: string,
): Promise<{ synced: boolean; path?: string }> {
  if (!projectPath.trim() || !outlineMarkdown.trim()) {
    return { synced: false }
  }
  try {
    const parsed = parseOutlineMarkdownToModel(outlineMarkdown, {
      updatedAt: new Date().toISOString(),
    })
    if (parsed.model.volumes.length === 0) {
      return { synced: false }
    }
    const saved = await saveOutlineModel(projectPath, parsed.model)
    return { synced: true, path: saved.path }
  } catch (err) {
    logger.warn("Outline Generation", "sync outline-model.json after write failed (non-fatal)", {
      projectPath,
      error: toErrorMessage(err),
    })
    return { synced: false }
  }
}
