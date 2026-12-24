// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 主控总管家（Omnibus Steward）统一工具装配工厂。
 *
 * 将全应用 38+ 专项视图能力收敛为 7 个高内聚域总管工具：
 * 1. `ui_navigate`（应用视图导航 / 项目内文件定位）
 * 2. `planning_studio`（场景细纲 / 故事线 / 故事年表 / 状态与物品 / 伏笔看板）
 * 3. `world_studio`（世界与设定 / 资产库 / 正典图谱校正 / 资料源 / 题材与故事模式）
 * 4. `character_soul_studio`（灵魂光环 / 角色声音绑定 / 角色状态检视）
 * 5. `review_impact_studio`（改稿影响 / 跟进中心 / 记忆中心扫库 / 整书质量门草稿批处理 / 去 AI 味规则）
 * 6. `research_creative_studio`（拆文库 / 故事模拟 / 标题工坊 / 创作中枢 / 文风学习 / 技能库 / 市场雷达）
 * 7. `maintenance_ops_studio`（工作台 / 书架 / 状态总览 / ACP / 备份恢复 / 导出预检 / 脱敏诊断 / 数据管理 / 模型路由 / 运行模板 / MCP 管理 / 帮助）
 *
 * 保持与基础 22 项 `MAIN_CONTROL_TOOLS` 严格正交（通过 `enableStewardTools` 按需挂载，主控 UI 默认开启）。
 */

import type { Tool } from "@/lib/agent/types"
import type { LlmConfig, MainControlAutonomyMode, NovelConfig } from "@/types/app-config"
import {
  createCharacterSoulStudioTool,
  type CharacterSoulStudioDeps,
} from "./main-control-steward-character"
import {
  createResearchCreativeStudioTool,
  type ResearchCreativeStudioOptions,
} from "./main-control-steward-creative"
import {
  createMaintenanceOpsStudioTool,
  type MaintenanceOpsStudioOptions,
} from "./main-control-steward-ops"
import {
  createPlanningStudioTool,
  type PlanningStudioDeps,
} from "./main-control-steward-planning"
import { createUiNavigateTool, type UiNavigateToolDeps } from "./main-control-steward-registry"
import {
  createReviewImpactStudioTool,
  type ReviewImpactStudioOptions,
} from "./main-control-steward-review"
import { createWorldStudioTool, type WorldStudioDeps } from "./main-control-steward-world"

export const MAIN_CONTROL_STEWARD_TOOL_NAMES = [
  "ui_navigate",
  "planning_studio",
  "world_studio",
  "character_soul_studio",
  "review_impact_studio",
  "research_creative_studio",
  "maintenance_ops_studio",
] as const

export type MainControlStewardToolName = (typeof MAIN_CONTROL_STEWARD_TOOL_NAMES)[number]

export interface MainControlStewardToolsDeps {
  uiNavigate?: UiNavigateToolDeps
  planning?: PlanningStudioDeps
  world?: WorldStudioDeps
  character?: CharacterSoulStudioDeps
  review?: Omit<ReviewImpactStudioOptions, "autonomyMode" | "llmConfig" | "novelConfig">
  creative?: Omit<ResearchCreativeStudioOptions, "autonomyMode" | "llmConfig" | "novelConfig">
  ops?: Omit<
    MaintenanceOpsStudioOptions,
    "autonomyMode" | "llmConfig" | "novelConfig" | "enableProjectLifecycleTools" | "enableAntigravitySubagentTool"
  >
}

export interface CreateMainControlStewardToolsOptions {
  autonomyMode?: MainControlAutonomyMode
  llmConfig?: LlmConfig
  novelConfig?: NovelConfig
  enableProjectLifecycleTools?: boolean
  enableAntigravitySubagentTool?: boolean
  closureToolsDeps?: MaintenanceOpsStudioOptions["closureToolsDeps"]
  projectToolsDeps?: MaintenanceOpsStudioOptions["projectToolsDeps"]
  antigravitySubagentDeps?: MaintenanceOpsStudioOptions["antigravitySubagentDeps"]
  deps?: MainControlStewardToolsDeps
}

function markDeferredStewardTool(tool: Tool, searchHints: readonly string[]): Tool {
  return {
    ...tool,
    deferLoading: true,
    searchHints: [...new Set([...(tool.searchHints ?? []), ...searchHints])],
  }
}

export function createMainControlStewardTools(
  projectPath: string,
  options: CreateMainControlStewardToolsOptions = {},
): Tool[] {
  const autonomyMode: MainControlAutonomyMode = options.autonomyMode ?? "standard"
  const deps = options.deps
  return [
    createUiNavigateTool(projectPath, deps?.uiNavigate),
    createPlanningStudioTool(projectPath, autonomyMode, deps?.planning),
    markDeferredStewardTool(
      createWorldStudioTool(projectPath, autonomyMode, deps?.world),
      ["世界与设定", "资产库", "正典图谱", "资料源", "题材模式", "world", "studio", "assets", "canon"],
    ),
    markDeferredStewardTool(
      createCharacterSoulStudioTool(projectPath, autonomyMode, deps?.character),
      ["灵魂光环", "角色声音", "声音绑定", "角色状态", "character", "soul", "voice", "studio"],
    ),
    createReviewImpactStudioTool(projectPath, {
      autonomyMode,
      llmConfig: options.llmConfig,
      novelConfig: options.novelConfig,
      ...deps?.review,
    }),
    markDeferredStewardTool(
      createResearchCreativeStudioTool(projectPath, {
        autonomyMode,
        llmConfig: options.llmConfig,
        novelConfig: options.novelConfig,
        ...deps?.creative,
      }),
      ["拆文库", "故事模拟", "标题工坊", "文风学习", "市场雷达", "research", "creative", "studio"],
    ),
    markDeferredStewardTool(
      createMaintenanceOpsStudioTool(projectPath, {
        autonomyMode,
        llmConfig: options.llmConfig,
        novelConfig: options.novelConfig,
        closureToolsDeps: options.closureToolsDeps,
        projectToolsDeps: options.projectToolsDeps,
        antigravitySubagentDeps: options.antigravitySubagentDeps,
        ...deps?.ops,
        enableProjectLifecycleTools: options.enableProjectLifecycleTools,
        enableAntigravitySubagentTool: options.enableAntigravitySubagentTool,
      }),
      ["运维", "备份恢复", "导出预检", "模型路由", "MCP管理", "回收站", "maintenance", "ops", "backup", "studio"],
    ),
  ]
}
