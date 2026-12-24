// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import type { Tool } from "@/lib/agent/types"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  assertStage2ProjectPath,
  formatMainControlMcpOutput,
  parseCharacterUpsertParams,
  resolveOutputCap,
  type CharacterUpsertResult,
  type MainControlMcpWriteToolDeps,
} from "./main-control-mcp-tools-shared"

export interface MainControlMcpWriteLoaders {
  loadPlanningWriteParsers: () => Promise<typeof import("@/lib/mcp/planning-write-parsers")>
  loadPlanningWriteTools: () => Promise<typeof import("@/lib/mcp/planning-write-tools")>
  loadDirectorAutoAdvance: () => Promise<typeof import("../planning/director-auto-advance")>
}

interface WriteToolBuildContext {
  projectPath: string
  maxOutputChars: number
  expectedProjectPath?: string
  deps?: Partial<MainControlMcpWriteToolDeps>
  loaders: MainControlMcpWriteLoaders
}

function warmupPlanningWriteTools(
  ctx: WriteToolBuildContext,
  toolName: string,
  hasInjectedRunner: boolean,
): void {
  if (hasInjectedRunner) return
  void ctx.loaders.loadPlanningWriteTools().catch((err) => {
    logger.warn("main-control-mcp-write-tools", "planning write tools warmup failed", {
      toolName,
      error: toErrorMessage(err),
    })
  })
}

async function executeStage2PlanningWrite<T extends { cleanParams: Record<string, unknown> }>(
  ctx: WriteToolBuildContext,
  toolName: string,
  parseWith: (parsers: typeof import("@/lib/mcp/planning-write-parsers")) => T,
  injectedRunner: ((root: string, cleanParams: Record<string, unknown>) => Promise<unknown>) | undefined,
  pickDefaultRunner: (
    tools: typeof import("@/lib/mcp/planning-write-tools"),
  ) => (root: string, cleanParams: Record<string, unknown>) => Promise<unknown>,
): Promise<string> {
  try {
    const root = assertStage2ProjectPath(ctx.projectPath, toolName, ctx.expectedProjectPath)
    const [parsers, toolsMod] = injectedRunner
      ? [await ctx.loaders.loadPlanningWriteParsers(), undefined]
      : await Promise.all([
          ctx.loaders.loadPlanningWriteParsers(),
          ctx.loaders.loadPlanningWriteTools(),
        ])
    const parsed = parseWith(parsers)
    const runner = injectedRunner ?? pickDefaultRunner(toolsMod!)
    const result = await runner(root, parsed.cleanParams)
    return formatMainControlMcpOutput(result, ctx.maxOutputChars)
  } catch (err) {
    return `错误：${toolName} 执行失败 - ${toErrorMessage(err)}`
  }
}

function buildDirectorUpsertWorldTool(ctx: WriteToolBuildContext): Tool {
  return {
    name: "director_upsert_world",
    description:
      "需确认规划写入（对应 MCP director.upsert_world）：按 merge 或 replace 模式创建/更新 .novel/world-blueprint.json 世界观蓝图。执行前强制预览确认，不修改正式章节或正式记忆。",
    category: "write",
    deferLoading: true,
    searchHints: ["世界观", "蓝图", "设定写入", "world", "blueprint", "director", "upsert"],
    permission: "confirm",
    parameters: {
      worldType: { type: "string", description: "世界观类型标识（如 修仙/都市悬疑/科幻）" },
      mode: {
        type: "string",
        description: "更新模式（merge 增量合并，默认；replace 整份替换）",
        enum: ["merge", "replace"],
      },
      layers: { type: "object", description: "世界观分层内容映射（层名 -> 条目字符串数组）" },
      crossRefs: { type: "array", description: "跨层术语关联（{ from, to, term } 数组）" },
      deriveFromEntities: { type: "boolean", description: "是否结合既有角色/设定实体补全衍生蓝图" },
      fillMissingRequired: { type: "boolean", description: "是否自动填充缺失必填世界层" },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(
        ctx.projectPath,
        "director_upsert_world",
        ctx.expectedProjectPath,
      )
      const { parseDirectorUpsertWorldParams } = await ctx.loaders.loadPlanningWriteParsers()
      const parsed = parseDirectorUpsertWorldParams(params, {
        toolName: "director_upsert_world",
        stripUnknownKeys: true,
      })
      const layerKeys = parsed.layers ? Object.keys(parsed.layers) : []
      const details: string[] = [
        `目标文件：${root}/.novel/world-blueprint.json`,
        `模式：${parsed.mode}`,
      ]
      if (parsed.worldType !== undefined) details.push(`世界类型：${parsed.worldType}`)
      if (layerKeys.length > 0) details.push(`更新层（${layerKeys.length}）：${layerKeys.join("、")}`)
      if (parsed.crossRefs !== undefined) details.push(`跨层引用：${parsed.crossRefs.length} 条`)
      if (parsed.deriveFromEntities) details.push("启用实体衍生")
      if (parsed.fillMissingRequired) details.push("自动补全必填层")
      warmupPlanningWriteTools(ctx, "director_upsert_world", Boolean(ctx.deps?.runDirectorUpsertWorld))
      return `即将更新世界观蓝图（尚未写入磁盘）：\n- ${details.join("\n- ")}\n\n确认后执行，仅更新蓝图配置，不直接修改正式章节或正式记忆。`
    },
    execute: async (params) =>
      executeStage2PlanningWrite(
        ctx,
        "director_upsert_world",
        (parsers) =>
          parsers.parseDirectorUpsertWorldParams(params, {
            toolName: "director_upsert_world",
            stripUnknownKeys: true,
          }),
        ctx.deps?.runDirectorUpsertWorld,
        (tools) => tools.runDirectorUpsertWorld,
      ),
  }
}

function buildCharacterUpsertTool(ctx: WriteToolBuildContext): Tool {
  return {
    name: "character_upsert",
    description:
      "需确认人物写入（对应 MCP character.upsert）：创建或更新 wiki/entities/characters/<姓名>.md 角色卡，与导演系统共用同一格式。执行前强制预览确认，不写正式章节正文。",
    category: "write",
    deferLoading: true,
    searchHints: ["人物卡", "角色写入", "角色设定", "character", "upsert", "profile"],
    permission: "confirm",
    parameters: {
      name: { type: "string", description: "角色名称（非空且不得包含路径穿越）", required: true },
      role: {
        type: "string",
        description: "角色定位（protagonist | antagonist | supporting）",
        required: true,
        enum: ["protagonist", "antagonist", "supporting"],
      },
      desire: { type: "string", description: "角色核心欲望/动机", required: true },
      flaw: { type: "string", description: "角色核心缺陷/弱点", required: true },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(ctx.projectPath, "character_upsert", ctx.expectedProjectPath)
      const parsed = parseCharacterUpsertParams(root, params)
      return [
        `即将创建/更新角色卡「${parsed.name}」（尚未写入磁盘）：`,
        `- 目标文件：${parsed.previewPath}`,
        `- 角色定位：${parsed.role}`,
        `- 核心欲望：${parsed.desire}`,
        `- 核心缺陷：${parsed.flaw}`,
        "",
        "确认后执行，仅写入角色档案，不直接修改正式章节或正式记忆。",
      ].join("\n")
    },
    execute: async (params) => {
      try {
        const root = assertStage2ProjectPath(ctx.projectPath, "character_upsert", ctx.expectedProjectPath)
        const parsed = parseCharacterUpsertParams(root, params)
        const upsertCharacter = ctx.deps?.upsertCharacterEntity
          ?? (await ctx.loaders.loadDirectorAutoAdvance()).upsertCharacterEntity
        const writtenPath = await upsertCharacter(root, {
          name: parsed.name,
          role: parsed.role,
          desire: parsed.desire,
          flaw: parsed.flaw,
        })
        const output: CharacterUpsertResult = {
          name: parsed.name,
          role: parsed.role,
          path: writtenPath,
          meta: {
            llmCalls: 0,
            draftFirst: true,
            formalChaptersMutated: false,
          },
        }
        return formatMainControlMcpOutput(output, ctx.maxOutputChars)
      } catch (err) {
        return `错误：character_upsert 执行失败 - ${toErrorMessage(err)}`
      }
    },
  }
}

function buildForeshadowingUpsertTool(ctx: WriteToolBuildContext): Tool {
  return {
    name: "foreshadowing_upsert",
    description:
      "需确认伏笔写入（对应 MCP foreshadowing.upsert）：创建或更新 .novel/foreshadowing-tracker.json 中的伏笔条目及埋设/推进/回收章节。执行前强制预览确认。",
    category: "write",
    deferLoading: true,
    searchHints: ["伏笔写入", "埋设", "回收", "foreshadowing", "upsert", "tracker"],
    permission: "confirm",
    parameters: {
      id: { type: "string", description: "既有伏笔 ID（新建时可省略，自动生成确定性 ID）" },
      name: { type: "string", description: "伏笔名称（新建时必填）" },
      description: { type: "string", description: "伏笔内容描述" },
      status: {
        type: "string",
        description: "伏笔状态",
        enum: ["planted", "advanced", "resolved", "abandoned"],
      },
      plantedChapter: { type: "integer", description: "埋设章节号（>= 1）" },
      advancedChapters: { type: "array", description: "推进章节号列表" },
      resolvedChapter: { type: "integer", description: "回收章节号（>= 1）" },
      relatedCharacters: { type: "array", description: "关联角色列表" },
      relatedEvents: { type: "array", description: "关联事件列表" },
      notes: { type: "string", description: "补充备注" },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(
        ctx.projectPath,
        "foreshadowing_upsert",
        ctx.expectedProjectPath,
      )
      const { parseForeshadowingUpsertParams } = await ctx.loaders.loadPlanningWriteParsers()
      const parsed = parseForeshadowingUpsertParams(params, {
        toolName: "foreshadowing_upsert",
        stripUnknownKeys: true,
      })
      const lines = [
        `即将写入伏笔追踪表（尚未写入磁盘）：`,
        `- 目标文件：${root}/.novel/foreshadowing-tracker.json`,
      ]
      if (parsed.id !== undefined) lines.push(`- 伏笔 ID：${parsed.id}`)
      if (parsed.name !== undefined) lines.push(`- 伏笔名称：${parsed.name}`)
      if (parsed.status !== undefined) lines.push(`- 目标状态：${parsed.status}`)
      if (parsed.plantedChapter !== undefined) lines.push(`- 埋设章号：第 ${parsed.plantedChapter} 章`)
      if (parsed.resolvedChapter !== undefined) lines.push(`- 回收章号：第 ${parsed.resolvedChapter} 章`)
      lines.push("", "确认后执行，仅更新伏笔账本，不直接修改正式章节或正式记忆。")
      warmupPlanningWriteTools(ctx, "foreshadowing_upsert", Boolean(ctx.deps?.runForeshadowingUpsert))
      return lines.join("\n")
    },
    execute: async (params) =>
      executeStage2PlanningWrite(
        ctx,
        "foreshadowing_upsert",
        (parsers) =>
          parsers.parseForeshadowingUpsertParams(params, {
            toolName: "foreshadowing_upsert",
            stripUnknownKeys: true,
          }),
        ctx.deps?.runForeshadowingUpsert,
        (tools) => tools.runForeshadowingUpsert,
      ),
  }
}

function buildRulesUpsertBookRulesTool(ctx: WriteToolBuildContext): Tool {
  return {
    name: "rules_upsert_book_rules",
    description:
      "需确认书规写入（对应 MCP rules.upsert_book_rules）：更新 .novel/book-rules.json 中的全书铁律、禁区、主角人设锁与题材/时代约束。执行前强制预览确认，不修改正式章节正文。",
    category: "write",
    deferLoading: true,
    searchHints: ["书规", "铁律", "禁区", "主角人设锁", "rules", "book", "upsert"],
    permission: "confirm",
    parameters: {
      mode: {
        type: "string",
        description: "更新模式（merge 增量合并，默认；replace 整份替换）",
        enum: ["merge", "replace"],
      },
      version: { type: "string", description: "规则版本号" },
      prohibitions: { type: "array", description: "全书红线/禁止事项列表" },
      allowedDeviations: { type: "array", description: "显式豁免事项列表" },
      protagonist: { type: "object", description: "主角人设锁（{ name, personalityLock?, behavioralConstraints? }）" },
      genreLock: { type: "object", description: "题材锁定（{ primary, forbidden? }）" },
      eraConstraints: { type: "object", description: "时代与地域约束（{ enabled, anachronismTerms?, period?, region? }）" },
      fanficMode: {
        type: "string",
        description: "同人约束模式（canon | au | ooc | cp）",
        enum: ["canon", "au", "ooc", "cp"],
      },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(
        ctx.projectPath,
        "rules_upsert_book_rules",
        ctx.expectedProjectPath,
      )
      const { parseRulesUpsertBookRulesParams } = await ctx.loaders.loadPlanningWriteParsers()
      const parsed = parseRulesUpsertBookRulesParams(params, {
        toolName: "rules_upsert_book_rules",
        stripUnknownKeys: true,
      })
      const lines = [
        `即将更新全书治理规则（尚未写入磁盘）：`,
        `- 目标文件：${root}/.novel/book-rules.json`,
        `- 模式：${parsed.mode}`,
      ]
      if (parsed.prohibitions !== undefined) lines.push(`- 禁止项：${parsed.prohibitions.length} 条`)
      if (parsed.allowedDeviations !== undefined) lines.push(`- 豁免项：${parsed.allowedDeviations.length} 条`)
      if (parsed.protagonistPatch !== undefined) lines.push(`- 主角约束：${parsed.protagonistPatch.name}`)
      if (parsed.genreLockPatch !== undefined) lines.push(`- 题材锁定：${parsed.genreLockPatch.primary}`)
      if (parsed.eraConstraintsPatch !== undefined) lines.push("- 包含时代/地域约束配置")
      if (parsed.fanficMode !== undefined) lines.push(`- 同人模式：${parsed.fanficMode}`)
      lines.push("", "确认后执行，仅更新治理规则，不直接修改正式章节或正式记忆。")
      warmupPlanningWriteTools(ctx, "rules_upsert_book_rules", Boolean(ctx.deps?.runRulesUpsertBookRules))
      return lines.join("\n")
    },
    execute: async (params) =>
      executeStage2PlanningWrite(
        ctx,
        "rules_upsert_book_rules",
        (parsers) =>
          parsers.parseRulesUpsertBookRulesParams(params, {
            toolName: "rules_upsert_book_rules",
            stripUnknownKeys: true,
          }),
        ctx.deps?.runRulesUpsertBookRules,
        (tools) => tools.runRulesUpsertBookRules,
      ),
  }
}

function buildDirectorCommitPhaseTool(ctx: WriteToolBuildContext): Tool {
  return {
    name: "director_commit_phase",
    description:
      "需确认导演阶段提交（对应 MCP director.commit_phase）：基于项目真实产物评估当前开书导演阶段门并推进 .novel/director-pipeline.json（不绕过阶段门，不修改正式章节或正式记忆）。执行前强制预览确认。",
    category: "write",
    permission: "confirm",
    deferLoading: true,
    searchHints: ["开书导演", "阶段门", "推进阶段", "director", "commit", "phase"],
    parameters: {
      idea: {
        type: "object",
        description: "可选创意立意补丁（{ title?, genre?, coreConflict? }），在门控评估前合并写入 ideaInput",
      },
      expectedPhase: {
        type: "string",
        description: "可选乐观阶段守卫（与当前 persisted.state.currentPhase 不一致时拒绝推进）",
        enum: ["idea", "world", "character", "outline", "chapters"],
      },
      retryIfFailed: {
        type: "boolean",
        description: "当目标阶段此前处于 failed 状态时是否先复位重试（默认 true）",
      },
      persistOnBlocked: {
        type: "boolean",
        description: "当阶段门阻断时是否仍将失败状态与重试计数持久化（默认 false）",
      },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(
        ctx.projectPath,
        "director_commit_phase",
        ctx.expectedProjectPath,
      )
      const { parseDirectorCommitPhaseParams } = await ctx.loaders.loadPlanningWriteParsers()
      const parsed = parseDirectorCommitPhaseParams(params, {
        toolName: "director_commit_phase",
        stripUnknownKeys: true,
      })
      const lines = [
        "即将核验并提交开书导演阶段门（尚未写入磁盘）：",
        `- 目标文件：${root}/.novel/director-pipeline.json`,
      ]
      if (parsed.expectedPhase !== undefined) {
        lines.push(`- 期望当前阶段：${parsed.expectedPhase}`)
      }
      if (parsed.ideaPatch !== undefined) {
        lines.push(`- 更新创意字段：${Object.keys(parsed.ideaPatch).join("、")}`)
      }
      lines.push(`- 失败自动重试：${parsed.retryIfFailed ? "是" : "否"}`)
      lines.push(`- 阻断时持久化：${parsed.persistOnBlocked ? "是" : "否"}`)
      lines.push("", "确认后执行，严格走真实阶段门校验，不直接修改正式章节或正式记忆。")
      warmupPlanningWriteTools(ctx, "director_commit_phase", Boolean(ctx.deps?.runDirectorCommitPhase))
      return lines.join("\n")
    },
    execute: async (params) =>
      executeStage2PlanningWrite(
        ctx,
        "director_commit_phase",
        (parsers) =>
          parsers.parseDirectorCommitPhaseParams(params, {
            toolName: "director_commit_phase",
            stripUnknownKeys: true,
          }),
        ctx.deps?.runDirectorCommitPhase,
        (tools) => tools.runDirectorCommitPhase,
      ),
  }
}

function buildCompassUpdateTool(ctx: WriteToolBuildContext): Tool {
  return {
    name: "compass_update",
    description:
      "需确认指南针写入（对应 MCP compass.update）：更新 .novel/story-compass.json 中的终局方向、活跃长线（新增/收束）、预计规模区间与收官卷宣告。执行前强制预览确认，不修改正式章节正文。",
    category: "write",
    permission: "confirm",
    deferLoading: true,
    searchHints: ["故事指南针", "长线", "终局方向", "收官卷", "compass", "update", "threads"],
    parameters: {
      endingDirection: { type: "string", description: "主题性终局方向描述" },
      newThreads: { type: "array", description: "新增活跃长线列表（去重追加进 openThreads）" },
      resolvedThreads: { type: "array", description: "已收束或显式豁免的长线列表（从 openThreads 移除）" },
      estimatedScale: { type: "string", description: "预计规模区间表达（如 预计 4-6 卷）" },
      declareFinalVolume: {
        type: "integer",
        description: "宣告收官卷卷号（1..=1000，置 finalVolumeDeclared=true）",
      },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(ctx.projectPath, "compass_update", ctx.expectedProjectPath)
      const { parseCompassUpdateParams } = await ctx.loaders.loadPlanningWriteParsers()
      const parsed = parseCompassUpdateParams(params, {
        toolName: "compass_update",
        stripUnknownKeys: true,
      })
      const lines = [
        "即将更新长篇故事指南针（尚未写入磁盘）：",
        `- 目标文件：${root}/.novel/story-compass.json`,
      ]
      if (parsed.endingDirection !== undefined) {
        lines.push(`- 终局方向：${parsed.endingDirection || "(清空)"}`)
      }
      if (parsed.newThreads !== undefined) {
        lines.push(`- 新增长线（${parsed.newThreads.length}）：${parsed.newThreads.join("、")}`)
      }
      if (parsed.resolvedThreads !== undefined) {
        lines.push(`- 收束长线（${parsed.resolvedThreads.length}）：${parsed.resolvedThreads.join("、")}`)
      }
      if (parsed.estimatedScale !== undefined) {
        lines.push(`- 规模区间：${parsed.estimatedScale || "(清空)"}`)
      }
      if (parsed.declareFinalVolume !== undefined) {
        lines.push(`- 宣告收官卷：第 ${parsed.declareFinalVolume} 卷`)
      }
      lines.push("", "确认后执行，仅更新滚动规划指南针，不直接修改正式章节或正式记忆。")
      warmupPlanningWriteTools(ctx, "compass_update", Boolean(ctx.deps?.runCompassUpdate))
      return lines.join("\n")
    },
    execute: async (params) =>
      executeStage2PlanningWrite(
        ctx,
        "compass_update",
        (parsers) =>
          parsers.parseCompassUpdateParams(params, {
            toolName: "compass_update",
            stripUnknownKeys: true,
          }),
        ctx.deps?.runCompassUpdate,
        (tools) => tools.runCompassUpdate,
      ),
  }
}

function buildSubplotUpsertTool(ctx: WriteToolBuildContext): Tool {
  return {
    name: "subplot_upsert",
    description:
      "需确认支线写入（对应 MCP subplot.upsert）：创建或更新 .novel/subplot-board.json 中的支线剧情进度板条目（支持按 id/title 匹配及追加 progressEntry）。执行前强制预览确认，不修改正式章节正文。",
    category: "write",
    permission: "confirm",
    deferLoading: true,
    searchHints: ["支线", "剧情进度板", "subplot", "upsert", "board"],
    parameters: {
      id: { type: "string", description: "既有支线 ASCII ID（新建时可省略，自动生成确定性 ID）" },
      title: { type: "string", description: "支线标题（新建时必填）" },
      status: {
        type: "string",
        description: "支线状态（proposed | active | paused | resolved）",
        enum: ["proposed", "active", "paused", "resolved"],
      },
      startChapter: { type: "integer", description: "起始章节号（>= 1）" },
      resolvedChapter: { type: "integer", description: "收束章节号（>= 1）" },
      lastSeenChapter: { type: "integer", description: "最近出场章节号（>= 1）" },
      targetResolutionChapter: { type: "integer", description: "目标收束章节号（>= 1）" },
      abandoned: { type: "boolean", description: "是否标记废弃" },
      relatedCharacters: { type: "array", description: "关联角色列表" },
      summary: { type: "string", description: "支线概述" },
      progressEntry: { type: "string", description: "追加单条进度记录（自动去重）" },
      progress: { type: "array", description: "完整进度日志数组（覆盖替换既有 progress）" },
      notes: { type: "string", description: "补充备注" },
    },
    generatePreview: async (params) => {
      const root = assertStage2ProjectPath(ctx.projectPath, "subplot_upsert", ctx.expectedProjectPath)
      const { parseSubplotUpsertParams } = await ctx.loaders.loadPlanningWriteParsers()
      const parsed = parseSubplotUpsertParams(params, {
        toolName: "subplot_upsert",
        stripUnknownKeys: true,
      })
      const lines = [
        "即将写入支线进度板（尚未写入磁盘）：",
        `- 目标文件：${root}/.novel/subplot-board.json`,
      ]
      if (parsed.id !== undefined) lines.push(`- 支线 ID：${parsed.id}`)
      if (parsed.title !== undefined) lines.push(`- 支线标题：${parsed.title}`)
      if (parsed.status !== undefined) lines.push(`- 目标状态：${parsed.status}`)
      if (parsed.startChapter !== undefined) lines.push(`- 起始章号：第 ${parsed.startChapter} 章`)
      if (parsed.lastSeenChapter !== undefined) lines.push(`- 最近出场：第 ${parsed.lastSeenChapter} 章`)
      if (parsed.targetResolutionChapter !== undefined) {
        lines.push(`- 目标收束：第 ${parsed.targetResolutionChapter} 章`)
      }
      if (parsed.resolvedChapter !== undefined) lines.push(`- 实际收束：第 ${parsed.resolvedChapter} 章`)
      if (parsed.abandoned !== undefined) lines.push(`- 标记废弃：${parsed.abandoned ? "是" : "否"}`)
      if (parsed.progressEntry !== undefined) lines.push(`- 追加进度：${parsed.progressEntry}`)
      lines.push("", "确认后执行，仅更新支线进度板，不直接修改正式章节或正式记忆。")
      warmupPlanningWriteTools(ctx, "subplot_upsert", Boolean(ctx.deps?.runSubplotUpsert))
      return lines.join("\n")
    },
    execute: async (params) =>
      executeStage2PlanningWrite(
        ctx,
        "subplot_upsert",
        (parsers) =>
          parsers.parseSubplotUpsertParams(params, {
            toolName: "subplot_upsert",
            stripUnknownKeys: true,
          }),
        ctx.deps?.runSubplotUpsert,
        (tools) => tools.runSubplotUpsert,
      ),
  }
}

export function buildMainControlMcpWriteTools(
  projectPath: string,
  deps: Partial<MainControlMcpWriteToolDeps> | undefined,
  loaders: MainControlMcpWriteLoaders,
): Tool[] {
  const ctx: WriteToolBuildContext = {
    projectPath,
    maxOutputChars: resolveOutputCap(deps?.maxOutputChars),
    expectedProjectPath: deps?.expectedProjectPath,
    deps,
    loaders,
  }
  return [
    buildDirectorUpsertWorldTool(ctx),
    buildCharacterUpsertTool(ctx),
    buildForeshadowingUpsertTool(ctx),
    buildRulesUpsertBookRulesTool(ctx),
    buildDirectorCommitPhaseTool(ctx),
    buildCompassUpdateTool(ctx),
    buildSubplotUpsertTool(ctx),
  ]
}
