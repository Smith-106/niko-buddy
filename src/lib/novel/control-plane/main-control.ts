/**
 * 主控 Agent（阶段 1）：一句话目标 → 规划 → 只读工具收集上下文 → 起草到草稿区。
 *
 * 硬边界：
 * - 只注册只读工具 + `write_chapter`（draftMode=true）+ 两类「不落盘」的生成工具：
 *   `score_chapter`/`revise_chapter`（quality 注入）与 `run_chapter_workflow`（深章流水线注入）。
 *   正式正文与正式记忆一律不直写，落盘仍须走既有 accept 流程（Draft-first）——
 *   `run_chapter_workflow` 自身只把正文交回调用方，保存仍需写入工具 + 用户确认。
 * - 未注入依赖的工具不注册（quality / 深章流水线各自独立开关）。
 * - 不读时钟做逻辑判定，时间只用于轨迹展示；遥测走注入式 sink（未安装时 no-op）。
 */
import { buildAgentConfig } from "@/lib/agent/config"
import { ToolRegistry } from "@/lib/agent/registry"
import { resolveRequiredToolsOnce } from "@/lib/agent/required-tools-gate"
import { AgentRunner } from "@/lib/agent/runner"
import type {
  AgentActivityEvent,
  AgentConfig,
  AgentMessage,
  AgentRunCallbacks,
  AgentRunRecord,
  Tool,
  ToolCall,
  ToolParameter,
} from "@/lib/agent/types"
import type { McpConfig } from "@/lib/mcp/config"
import type { QualityToolDeps } from "@/lib/agent/tools/score-chapter"
import type { RunChapterWorkflowFallbackContext, RunDeepChapterGeneration } from "@/lib/agent/tools/run-chapter-workflow"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import type { LlmConfig, MainControlAutonomyMode, NovelConfig } from "@/types/app-config"
import {
  MAIN_CONTROL_MAX_ROUNDS_DEFAULT,
  clampMainControlMaxRounds,
  normalizeMainControlAutonomyMode,
} from "@/lib/novel-config-defaults"
import { getOutlineChatStorePort } from "../host-port"
import { MAIN_CONTROL_PREFIX_VERSION, buildPromptCacheKey, hashToolMask } from "@/lib/prompt-cache-key"
import type { BuildContextOptions } from "../context/context-engine-types"
import type { StageJournalRuntime } from "../pipeline/stage-output-journal"
import {
  acquireProjectRunLease,
  releaseProjectRunLease,
  verifyProjectRunLease,
  type LeaseToken,
} from "../lease-cas"
import { recordModuleHit } from "../telemetry/module-heat"
import {
  DEFAULT_MAX_POST_APPROVAL_CONTINUATIONS,
  createMainControlConfirmController,
  type MainControlConfirmOutcome,
} from "./main-control-confirm"
import {
  MAIN_CONTROL_SYSTEM_PROMPT,
  applyWorkflowFallbackToRegistry,
  buildMainControlContinuationHandler,
  buildMainControlFinalResult,
  buildMainControlProviderGapActivity,
  resolveMainControlCacheTtlOverride,
  resolveMainControlEnabledToolNames,
  resolveMainControlFallbackContext,
} from "./main-control-helpers"
import {
  classifyMainControlIntent,
  routeTask,
  type MainControlToolMaskProfile,
  type NovelTaskIntent,
} from "./task-router"

import { logger, toErrorMessage } from "@/lib/utils"
import { loadDeAiSkillConfig, type DeAiSkillConfig } from "../de-ai/de-ai-skill-library"
import { loadUserSkillConfig, resolveEnabledWritingSkills } from "../skills/user-skill-store"
import { resolveRuntimeSkillsForStage } from "../skills/runtime-skill-resolver"
import type { UserSkill } from "../skills/skill-library"
import {
  MAIN_CONTROL_MCP_TOOL_NAMES,
  MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
  createMainControlMcpTools,
  createMainControlMcpWriteTools,
  type MainControlMcpWriteToolDeps,
  type MainControlMcpWriteToolName,
} from "./main-control-mcp-tools"
import {
  MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES,
  assertTrustedWorkspaceProjectPath,
  createMainControlProjectTools,
  type MainControlProjectLifecycleToolName,
  type MainControlProjectToolDeps,
  type ProjectLifecycleActivationResult,
} from "./main-control-project-tools"
import {
  MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES,
  createMainControlAntigravitySubagentTools,
  type MainControlAntigravitySubagentToolDeps,
  type MainControlAntigravitySubagentToolName,
} from "./main-control-antigravity-tool"
import {
  MAIN_CONTROL_CLOSURE_TOOL_NAMES,
  createMainControlClosureTools,
  type IsolatedDraftReviewInput,
  type IsolatedDraftReviewVerdict,
  type MainControlClosureToolDeps,
  type MainControlClosureToolName,
} from "./main-control-closure-tools"
import {
  MAIN_CONTROL_REFERENCE_TOOL_NAMES,
  createMainControlReferenceTools,
  type MainControlReferenceToolDeps,
  type MainControlReferenceToolName,
} from "./main-control-reference-tools"
import { applyAutonomyModeToTool } from "./main-control-steward-policy"
import {
  MAIN_CONTROL_STEWARD_TOOL_NAMES,
  createMainControlStewardTools,
  type MainControlStewardToolName,
  type MainControlStewardToolsDeps,
} from "./main-control-steward-tools"

export {
  MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES,
  MAIN_CONTROL_CLOSURE_TOOL_NAMES,
  MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
  MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES,
  MAIN_CONTROL_REFERENCE_TOOL_NAMES,
  MAIN_CONTROL_STEWARD_TOOL_NAMES,
  MAIN_CONTROL_SYSTEM_PROMPT,
  assertTrustedWorkspaceProjectPath,
  createMainControlAntigravitySubagentTools,
  createMainControlClosureTools,
  createMainControlMcpWriteTools,
  createMainControlProjectTools,
  createMainControlReferenceTools,
  createMainControlStewardTools,
  type IsolatedDraftReviewInput,
  type IsolatedDraftReviewVerdict,
  type MainControlAntigravitySubagentToolDeps,
  type MainControlAntigravitySubagentToolName,
  type MainControlClosureToolDeps,
  type MainControlClosureToolName,
  type MainControlMcpWriteToolDeps,
  type MainControlMcpWriteToolName,
  type MainControlProjectLifecycleToolName,
  type MainControlProjectToolDeps,
  type MainControlReferenceToolDeps,
  type MainControlReferenceToolName,
  type MainControlStewardToolName,
  type MainControlStewardToolsDeps,
  type ProjectLifecycleActivationResult,
}

/** 质量闭环工具（仅在调用方注入 scoreChapter/reviseChapter 时才注册）。 */
export const MAIN_CONTROL_QUALITY_TOOLS = ["score_chapter", "revise_chapter"] as const

/** 深章流水线工具（仅在调用方注入 runDeepChapterGeneration 时才注册）。 */
export const MAIN_CONTROL_DEEP_TOOLS = ["run_chapter_workflow"] as const

/**
 * 主控工具白名单（22 项基础工具，严格排除 write_memory / route_task / trim_context）。
 *
 * - 原 12 项只读/上下文/草稿写入工具（`write_chapter` 始终处于 `draftMode=true`）；
 * - `apply_skill`：加载项目去 AI 味/写作规范 Skill（省略参数可列出可用 Skill）；
 * - `write_outline_node`：受确认门与防覆盖守卫保护的大纲节点写入工具；
 * - 8 项只读零 LLM MCP 本地门面（`MAIN_CONTROL_MCP_TOOL_NAMES`）：机械门控、长篇健康审计、
 *   正典查询、伏笔列表、角色读取、工作流下一步路由、技能目录浏览（`skills_list`）与技能正文按需读取（`skills_get`）。
 * - `write_memory` 严格排除（正式记忆仅能经草稿采纳后写回）；`route_task` / `trim_context`
 *   保持排除。
 */
export const MAIN_CONTROL_TOOLS = [
  "read_chapter",
  "list_chapters",
  "search_chapters",
  "read_memory",
  "list_memories",
  "read_deduction",
  "list_deductions",
  "read_outline",
  "list_outlines",
  "read_outline_history",
  "load_context",
  "write_chapter",
  "apply_skill",
  "write_outline_node",
  ...MAIN_CONTROL_MCP_TOOL_NAMES,
] as const

/** 主控严格禁止的工具（即使调用方传进白名单也不放行）。 */
export const DISALLOWED_MAIN_CONTROL_TOOLS = [
  "write_memory",
  "route_task",
  "trim_context",
] as const

const DISALLOWED_MAIN_CONTROL_TOOL_SET = new Set<string>(DISALLOWED_MAIN_CONTROL_TOOLS)

const MAIN_CONTROL_READ_BASE_TOOLS = [
  "read_chapter",
  "list_chapters",
  "search_chapters",
  "read_memory",
  "list_memories",
  "read_deduction",
  "list_deductions",
  "read_outline",
  "list_outlines",
  "read_outline_history",
  "load_context",
  ...MAIN_CONTROL_MCP_TOOL_NAMES,
] as const

function buildSortedToolMask(names: readonly string[]): readonly string[] {
  const unique = new Set<string>()
  for (const name of names) {
    if (!DISALLOWED_MAIN_CONTROL_TOOL_SET.has(name)) {
      unique.add(name)
    }
  }
  return Object.freeze(
    Array.from(unique).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  )
}

/**
 * 3 个固定且按 ASCII 字典序排列的主控意图工具掩码档位。
 * 同一档位跨轮返回逐字节一致的工具名切片，避免动态工具集合抖动打穿 Provider Prompt Cache。
 */
export const MAIN_CONTROL_TOOL_MASKS: Readonly<Record<MainControlToolMaskProfile, readonly string[]>> =
  Object.freeze({
    read_plan: buildSortedToolMask([
      ...MAIN_CONTROL_READ_BASE_TOOLS,
      "apply_skill",
      "write_outline_node",
      "score_chapter",
    ]),
    write_edit: buildSortedToolMask([
      ...MAIN_CONTROL_READ_BASE_TOOLS,
      "apply_skill",
      "write_chapter",
      ...MAIN_CONTROL_QUALITY_TOOLS,
      ...MAIN_CONTROL_DEEP_TOOLS,
    ]),
    full: buildSortedToolMask([
      ...MAIN_CONTROL_TOOLS,
      ...MAIN_CONTROL_QUALITY_TOOLS,
      ...MAIN_CONTROL_DEEP_TOOLS,
    ]),
  })

export const MAIN_CONTROL_STAGE2_TOOL_MASKS: Readonly<Record<MainControlToolMaskProfile, readonly string[]>> =
  Object.freeze({
    read_plan: buildSortedToolMask([
      ...MAIN_CONTROL_TOOL_MASKS.read_plan,
      ...MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
    ]),
    write_edit: MAIN_CONTROL_TOOL_MASKS.write_edit,
    full: buildSortedToolMask([
      ...MAIN_CONTROL_TOOL_MASKS.full,
      ...MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
    ]),
  })

export const MAIN_CONTROL_PURE_READ_TOOL_MASK: readonly string[] = buildSortedToolMask([
  ...MAIN_CONTROL_READ_BASE_TOOLS,
  "apply_skill",
])

const PURE_READ_INTENTS = new Set<NovelTaskIntent>([
  "search_plot",
  "character_query",
  "foreshadowing_query",
  "timeline_query",
  "setting_query",
  "lint_chapter",
])

const PLANNING_WRITE_OR_CLOSURE_VERB_RE =
  /写|生成|创作|撰写|续写|改写|重写|润色|更新|修改|编辑|新建|创建|添加|新增|补充|补全|完善|规划|设计|设定为|写入|保存|删除|移除|建立|埋下|埋伏笔|记录|登记|结算|归档|导出|审稿|评审|批改|打分|采纳/i

/** 区分纯只读查询与阶段 2 规划写 / 闭环写任务，避免无条件向纯查询泄露重型写工具 schema。 */
export function isPureReadMainControlGoal(goal: string, intent: NovelTaskIntent): boolean {
  if (!PURE_READ_INTENTS.has(intent)) return false
  return !PLANNING_WRITE_OR_CLOSURE_VERB_RE.test(goal)
}

const resolvedMaskCache = new Map<string, readonly string[]>()

export { classifyMainControlIntent, type MainControlToolMaskProfile }

export function resolveMainControlToolMask(
  profile: MainControlToolMaskProfile,
  options?: {
    enableStage2WriteTools?: boolean
    enableProjectLifecycleTools?: boolean
    enableAntigravitySubagentTool?: boolean
    enableClosureTools?: boolean
    enableReferenceTools?: boolean
    enableStewardTools?: boolean
    pureRead?: boolean
  },
): readonly string[] {
  const isPureReadMask = profile === "read_plan" && options?.pureRead === true
  const masks = options?.enableStage2WriteTools
    ? MAIN_CONTROL_STAGE2_TOOL_MASKS
    : MAIN_CONTROL_TOOL_MASKS
  const base = isPureReadMask ? MAIN_CONTROL_PURE_READ_TOOL_MASK : (masks[profile] ?? masks.full)
  const allowClosureTools = !isPureReadMask && Boolean(options?.enableClosureTools)
  const allowLifecycle = Boolean(options?.enableProjectLifecycleTools)
  const allowAntigravity = Boolean(options?.enableAntigravitySubagentTool)
  const allowReference = Boolean(options?.enableReferenceTools)
  const allowSteward = Boolean(options?.enableStewardTools)

  if (!allowLifecycle && !allowAntigravity && !allowClosureTools && !allowReference && !allowSteward) {
    return base
  }
  const cacheKey = [
    isPureReadMask ? "pure_read" : `${options?.enableStage2WriteTools ? "s2" : "s1"}:${profile in masks ? profile : "full"}`,
    allowLifecycle ? "L" : "",
    allowAntigravity ? "A" : "",
    allowClosureTools ? "C" : "",
    allowReference ? "R" : "",
    allowSteward ? "S" : "",
  ].join("|")
  const cached = resolvedMaskCache.get(cacheKey)
  if (cached) return cached
  const built = buildSortedToolMask([
    ...base,
    ...(allowLifecycle ? MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES : []),
    ...(allowAntigravity ? MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES : []),
    ...(allowClosureTools ? MAIN_CONTROL_CLOSURE_TOOL_NAMES : []),
    ...(allowReference ? MAIN_CONTROL_REFERENCE_TOOL_NAMES : []),
    ...(allowSteward ? MAIN_CONTROL_STEWARD_TOOL_NAMES : []),
  ])
  resolvedMaskCache.set(cacheKey, built)
  return built
}

export interface MainControlStep {
  callId: string
  name: string
  params: Record<string, unknown>
  status: "running" | "done" | "error" | "approval_required" | "cancelled"
  result?: string
  preview?: string
  error?: string
  at: number
  /** 结束时间（分析耗时用；缺省表示未结束）。 */
  finishedAt?: number
}

export interface MainControlDraft {
  id: string
  chapterName: string
  words?: number
}

export interface MainControlResult {
  ok: boolean
  finalText: string
  steps: MainControlStep[]
  drafts: MainControlDraft[]
  roundsUsed: number
  /** 本次运行生效的调用轮次上限。 */
  maxRounds?: number
  /** 是否因触及调用轮次上限而提前结束（UI 可据此呈现一键续推按钮）。 */
  hitMaxRounds?: boolean
  /** 本次运行生效的意图（显式 gateIntent 优先，否则为 routeTask 推导值），供超轮续跑锁死 toolMask。 */
  resolvedIntent?: NovelTaskIntent
  error?: string
  /** 确认等待态的 confirm 类工具调用批准通道（底层复用 approveConfirmedToolCall）。 */
  approveToolCall?: (callId: string, signal?: AbortSignal) => Promise<MainControlConfirmOutcome>
  /** 拒绝/取消等待确认的步骤（状态保持 cancelled，绝不伪装为 done）。 */
  rejectToolCall?: (callId: string, reason?: string) => boolean
  /**
   * D5=A：阶段过程事件独立通道（不伪造 MainControlStep，不污染 steps/toolCalls 语义）。
   * 仅在本次运行确实收到 onActivityEvent 时出现；缺失时调用方应显示「无阶段事件」而非伪造。
   */
  activities?: AgentActivityEvent[]
}

export interface MainControlDeps {
  /** 测试注入：替代真实 AgentRunner。 */
  runner?: { run: AgentRunner["run"] }
  /** 测试注入：替代真实工具注册（默认动态加载内置工具工厂）。 */
  registry?: ToolRegistry
  /** 测试注入：阶段 2 opt-in MCP 写门面依赖覆写。 */
  mcpWriteDeps?: Partial<MainControlMcpWriteToolDeps>
  /** 测试注入：opt-in 项目生命周期工具依赖覆写。 */
  projectToolsDeps?: Partial<MainControlProjectToolDeps>
  /** 测试注入：opt-in Antigravity 受控子智能体工具依赖覆写。 */
  antigravitySubagentDeps?: Partial<MainControlAntigravitySubagentToolDeps>
  /** 测试注入：opt-in 闭环确认式写工具依赖覆写（G2）。 */
  closureToolsDeps?: Partial<MainControlClosureToolDeps>
  /** 测试注入：opt-in 只读参考知识库工具依赖覆写（Phase 2A / G4）。 */
  referenceToolsDeps?: Partial<MainControlReferenceToolDeps>
  /** 测试注入：opt-in 全应用 38+ 视图总管家工具依赖覆写。 */
  stewardToolsDeps?: MainControlStewardToolsDeps
  now?: () => number
}

export interface RunMainControlOptions {
  projectPath: string
  wikiPath: string
  goal: string
  llmConfig: LlmConfig
  /** 会话模型标识；缺省取 llmConfig.model。 */
  modelId?: string
  /** 可选：本次运行只用其中列出的工具（交集于允许集合；未注入依赖的工具自动剔除）。 */
  enabledToolNames?: readonly string[]
  /** 为 true 且未显式传 enabledToolNames 时，按 goal 与 gateIntent 派生固定意图工具掩码。 */
  intentToolMask?: boolean
  /** 注入后额外注册 score_chapter / revise_chapter，让 Agent 自己迭代到目标分。 */
  quality?: QualityToolDeps
  /** 注入后额外注册 run_chapter_workflow（深章流水线；正文仍不落盘）。 */
  runDeepChapterGeneration?: RunDeepChapterGeneration
  /** 深章流水线所需工作流模式；与 runDeepChapterGeneration 同时提供才会注册工具。 */
  aiWorkflowMode?: AiWorkflowMode
  /** 章节正文专用模型（缺省回退 llmConfig）。 */
  chapterWritingLlmConfig?: LlmConfig
  maxRounds?: number
  signal?: AbortSignal
  onStep?: (step: MainControlStep) => void
  /**
   * 阶段工件缓存运行时（G3）。缺省 undefined 时深章阶段不写工件缓存，
   * 行为与未接入前一致（R-07：可选注入，chat 路径零变更）。
   */
  stageJournal?: StageJournalRuntime
  /**
   * 门控武装用的结构化意图（RV-01）。**由调用方按来源显式给出**，装配层不做任何
   * 文本推断（旧的正则/否定词表/疑问句启发式已删除）。
   *
   * 缺省回落到 `taskRoute.intent`（`routeTask` 的结构化路由结果）。因此「写第 3 章」这类
   * 路由本身能判出的写作意图会武装；章节页交接模板「为「第N章 X」生成本章草稿」自 TASK-001
   * 起也由路由本体识别（锚定模板形状的正则），同样无需本字段。
   *
   * 本字段保留的意义：调用方**已经知道**写作意图、而路由本体判不出时（例如自由文本形态的
   * 交接/编排指令），可以显式给出，仍然不做任何文本猜测——不给就不武装。
   */
  gateIntent?: NovelTaskIntent
  /**
   * 已确认的章节计划来源（RV-03）。透传给 `run_chapter_workflow`，
   * 用于模型漏传 `planBlueprint` 时的会话层兜底。超长（>20000 字符）由工具侧
   * `normalizePlanBlueprint` 截断并加显式标记，装配层不改写文本。
   */
  getPlanBlueprint?: () => string | undefined
  /**
   * 必调工具兜底参数的结构化来源（RV-02）：章节号 + 已确认计划。
   * 缺省时章号回落到装配层已算出的 `taskRoute.chapterNumber`（结构化值，非文本推断），
   * 计划回落到 `getPlanBlueprint`。
   */
  getFallbackParams?: () => RunChapterWorkflowFallbackContext
  /**
   * 是否处于计划确认/收集阶段（RV-07）。该阶段禁止调用章节工作流，门控不武装。
   * 缺省 false：主控当前无计划确认阶段。**接线计划链时必须同时接线此字段**，
   * 否则计划收集阶段会被错误武装。
   */
  planExecuteActive?: boolean
  /**
   * 小说模式真源（RV-08）。门控与「是否注册深章工具」必须同源。
   * 缺省回落到 `Boolean(runDeepChapterGeneration)`——即「注入了深章流水线就是小说模式」，
   * 不再另读全局 store（两份状态可不一致）。
   */
  novelMode?: boolean
  /** 可选：覆写项目去 AI 味技能库配置读取；缺省自动预加载项目配置。 */
  getSkillConfig?: () => DeAiSkillConfig | null
  /** 可选：覆写项目已启用写作 Skill 列表读取；缺省自动预加载项目已启用 Skill。 */
  getUserSkills?: () => UserSkill[] | null
  /** NEW-3：透传给虚拟工具 load_context 的小说配置。 */
  novelConfig?: NovelConfig
  /** NEW-3：透传给虚拟工具 load_context 的上下文构建选项。 */
  buildContextOptions?: BuildContextOptions
  /** W2-3：显式开启阶段 2 确认式 MCP 写工具（默认 false，保持 22 基础工具不变）。 */
  enableStage2WriteTools?: boolean
  /** W3-4：显式开启确认式项目生命周期工具（project_create / project_open / project_switch），默认 false。 */
  enableProjectLifecycleTools?: boolean
  /** 显式开启确认式受控未修改 agy 子智能体委派工具（delegate_antigravity_subagent），默认 false。 */
  enableAntigravitySubagentTool?: boolean
  /** 显式开启闭环确认式写工具（workflow_settle_arc / draft_record_review / export_book），默认 false。 */
  enableClosureTools?: boolean
  /** 显式开启只读本地参考包 + 按需 WeKnora 检索工具（默认 false，保持 22 基础工具不变）。 */
  enableReferenceTools?: boolean
  /** 显式开启覆盖全部 38+ 专项视图的 7 个域总管家工具（默认 false，保持 22 基础工具向后兼容；主控 UI 默认开启）。 */
  enableStewardTools?: boolean
  /** 主控自主托管模式（缺省从 novelConfig.mainControlAutonomyMode 读取，默认 "standard"）。 */
  stewardAutonomyMode?: MainControlAutonomyMode
  /** 显式开启用户配置的 MCP 工具注入（默认 false，保持 22 基础工具不变）。 */
  enableUserMcpTools?: boolean
  /** 可选：显式传入用户 MCP 配置（省略时按 projectPath 合并全局与项目覆盖配置）。 */
  userMcpConfig?: McpConfig | null
  /**
   * 批准白名单分析工具（如 `delegate_antigravity_subagent`）后，是否回流 `AgentRunner`
   * 续推合成终稿（默认 false；严守 Draft-first 且不自动批准后续 confirm 工具）。
   */
  continueAfterApproval?: boolean
  /** 批准后自动续推最大次数（默认 2）。 */
  maxPostApprovalContinuations?: number
  /** W2-3：运行时激活写作技能提示词回调；缺省且传入 novelConfig 时自动从技能解析器解析。 */
  getSelectedSkillsPrompt?: () => string | undefined
  /** 可选：调用方持有的执行租约令牌；未提供时自动按 projectPath 申请并于 finally 释放。 */
  leaseToken?: LeaseToken
  /** 可选：租约持有者标识（并发防冲突用）。 */
  leaseHolder?: string
  /** 可选：自动申请执行租约的 TTL（ms）。 */
  leaseTtlMs?: number
  deps?: MainControlDeps
}

/** 从 write_chapter 的回执里解析草稿（草稿 ID / 章节名 / 字数）。 */
export function parseDraftReceipts(texts: readonly string[]): MainControlDraft[] {
  const drafts: MainControlDraft[] = []
  for (const text of texts) {
    const id = text.match(/草稿ID[:：]\s*(\S+)/)?.[1]
    if (!id) continue
    const chapterName = text.match(/草稿[「"]([^」"]+)[」"]/)?.[1] ?? ""
    const words = Number(text.match(/字数[:：]\s*(\d+)/)?.[1] ?? Number.NaN)
    drafts.push({ id, chapterName, words: Number.isFinite(words) ? words : undefined })
  }
  return drafts
}

/**
 * F08：`read_outline_history` 的真实数据源——大纲对话 store
 * （`outline-chat-panel` 同一份状态，落盘在 `<project>/.niko-buddy/outline-chats.json`）。
 * 面板未打开过时补一次 `loadFromDisk`；传入 `expectedProjectPath` 时若已加载另一项目则返回空（C-07 防串书）。
 */
export async function loadOutlineConversations(
  expectedProjectPath?: string,
): Promise<{ id: string; title: string; messages: { role: string; content: string }[] }[]> {
  const norm = (p?: string | null) => (p ?? "").trim().replace(/\\/g, "/").replace(/\/+$/, "")
  const storePort = getOutlineChatStorePort()
  if (!storePort.getState().loaded) await storePort.getState().loadFromDisk()
  const state = storePort.getState()
  const expected = norm(expectedProjectPath)
  const loaded = norm(state.loadedProjectPath)
  if (expected && loaded && loaded !== expected) return []
  return state.conversations.map((conv) => ({
    id: conv.id,
    title: conv.title,
    messages: conv.messages.map((message) => ({ role: message.role, content: message.content })),
  }))
}

/** 项目 wiki 根：优先 `<project>/wiki`，否则退回项目根（单目录布局）。 */
export function resolveWikiPath(
  projectPath: string,
  exists: (path: string) => Promise<boolean>,
): Promise<string> {
  const root = projectPath.replace(/[\/]+$/, "")
  const candidate = `${root}/wiki`
  return exists(candidate).then((ok) => (ok ? candidate : root))
}

function mapRunnerToolCallStatus(
  status: AgentRunRecord["toolCalls"][number]["status"],
): MainControlStep["status"] {
  if (
    status === "error" ||
    status === "approval_required" ||
    status === "cancelled" ||
    status === "running"
  ) {
    return status
  }
  return "done"
}

function finalizeMainControlSteps(
  record: AgentRunRecord | undefined,
  fallbackSteps: readonly MainControlStep[],
  running: ReadonlyMap<string, MainControlStep>,
  now: () => number,
  signal?: AbortSignal,
): MainControlStep[] {
  if (record?.toolCalls?.length) {
    return record.toolCalls.map((call) => {
      const prev = running.get(call.id)
      const baseStatus = mapRunnerToolCallStatus(call.status)
      const status: MainControlStep["status"] =
        signal?.aborted && (baseStatus === "running" || baseStatus === "approval_required")
          ? "cancelled"
          : baseStatus
      const preview = call.preview ?? prev?.preview
      return {
        callId: call.id,
        name: call.name,
        params: call.params ?? {},
        status,
        result: call.result,
        ...(prev?.error ? { error: prev.error } : {}),
        ...(preview !== undefined ? { preview } : {}),
        at: prev?.at ?? call.startedAt ?? now(),
        finishedAt: prev?.finishedAt ?? call.finishedAt,
      }
    })
  }
  return fallbackSteps.map((step) => ({
    ...step,
    status:
      signal?.aborted && (step.status === "running" || step.status === "approval_required")
        ? "cancelled"
        : step.status,
  }))
}

function createMainControlRunCollector(options: {
  now: () => number
  onStep?: (step: MainControlStep) => void
  onApprovalRequired?: (call: ToolCall) => void
}) {
  const steps: MainControlStep[] = []
  const running = new Map<string, MainControlStep>()
  const activities: AgentActivityEvent[] = []
  let finalText = ""
  let runError: string | undefined
  let fatal: Error | undefined

  const emit = (step: MainControlStep) => {
    options.onStep?.({ ...step })
  }

  const callbacks: AgentRunCallbacks = {
    onText: (chunk) => {
      finalText += chunk
    },
    onToolCall: (call) => {
      const step: MainControlStep = {
        callId: call.id,
        name: call.name,
        params: call.arguments ?? {},
        status: "running",
        at: options.now(),
      }
      running.set(call.id, step)
      steps.push(step)
      emit(step)
    },
    onToolResult: (callId, result) => {
      const step = running.get(callId)
      if (!step) return
      step.status = "done"
      step.result = result
      step.finishedAt = options.now()
      emit(step)
    },
    onToolError: (callId, error) => {
      const step = running.get(callId)
      if (!step) return
      step.status = "error"
      step.error = error
      step.finishedAt = options.now()
      emit(step)
    },
    onToolEvent: (event) => {
      if (event.type === "approval_required") {
        const existing = running.get(event.callId)
        const step: MainControlStep = existing ?? {
          callId: event.callId,
          name: event.name,
          params: event.params ?? {},
          status: "approval_required",
          at: event.timestamp ?? options.now(),
        }
        step.status = "approval_required"
        step.preview = event.preview ?? event.result
        step.result = event.result
        step.finishedAt = event.timestamp ?? options.now()
        if (!existing) {
          running.set(event.callId, step)
          steps.push(step)
        }
        options.onApprovalRequired?.({
          id: event.callId,
          name: event.name,
          arguments: event.params ?? {},
        })
        emit(step)
        return
      }
      if (event.type === "cancelled") {
        const existing = running.get(event.callId)
        const step: MainControlStep = existing ?? {
          callId: event.callId,
          name: event.name,
          params: event.params ?? {},
          status: "cancelled",
          at: event.timestamp ?? options.now(),
        }
        step.status = "cancelled"
        if (event.result) step.error = event.result
        step.finishedAt = event.timestamp ?? options.now()
        if (!existing) {
          running.set(event.callId, step)
          steps.push(step)
        }
        emit(step)
      }
    },
    // D5=A：阶段事件只收集，不转成 step（toolCalls 语义与热力图统计不得被污染）。
    onActivityEvent: (event) => {
      activities.push(event)
    },
    onDone: () => {},
    onError: (error) => {
      runError = error.message
      fatal = error
    },
  }

  return {
    steps,
    activities,
    callbacks,
    markError(err: unknown) {
      if (!fatal) runError = toErrorMessage(err)
    },
    finalize(record: AgentRunRecord | undefined, signal?: AbortSignal) {
      const finalizedSteps = finalizeMainControlSteps(record, steps, running, options.now, signal)
      const errorMessage = signal?.aborted && !runError ? "操作已取消" : runError
      const text = (record?.finalText || finalText).trim()
      const hitMaxRounds = Boolean(
        record?.hitMaxRounds || (errorMessage && /已达到最大调用轮次/.test(errorMessage)),
      )
      return {
        steps: finalizedSteps,
        activities: [...activities],
        finalText: text,
        error: errorMessage,
        roundsUsed: record?.roundsUsed ?? 0,
        ...(hitMaxRounds ? { hitMaxRounds: true } : {}),
      }
    },
  }
}

function resolveMainControlAutonomyMode(options: RunMainControlOptions): MainControlAutonomyMode {
  return normalizeMainControlAutonomyMode(
    options.stewardAutonomyMode ?? options.novelConfig?.mainControlAutonomyMode,
  )
}

function resolveMainControlEffectiveMaxRounds(options: RunMainControlOptions): number {
  if (typeof options.maxRounds === "number" && Number.isFinite(options.maxRounds) && options.maxRounds >= 1) {
    return Math.floor(options.maxRounds)
  }
  if (options.novelConfig?.mainControlMaxRounds !== undefined) {
    return clampMainControlMaxRounds(options.novelConfig.mainControlMaxRounds)
  }
  return MAIN_CONTROL_MAX_ROUNDS_DEFAULT
}

function assembleOptInMainControlTools(options: RunMainControlOptions) {
  const autonomyMode = resolveMainControlAutonomyMode(options)
  const optInNames = [
    ...(options.enableStage2WriteTools ? MAIN_CONTROL_MCP_WRITE_TOOL_NAMES : []),
    ...(options.enableProjectLifecycleTools ? MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES : []),
    ...(options.enableAntigravitySubagentTool ? MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES : []),
    ...(options.enableClosureTools ? MAIN_CONTROL_CLOSURE_TOOL_NAMES : []),
    ...(options.enableReferenceTools ? MAIN_CONTROL_REFERENCE_TOOL_NAMES : []),
    ...(options.enableStewardTools ? MAIN_CONTROL_STEWARD_TOOL_NAMES : []),
  ]
  const rawOptInMcpTools: Tool[] = [
    ...(options.enableStage2WriteTools
      ? createMainControlMcpWriteTools(options.projectPath, options.deps?.mcpWriteDeps)
      : []),
    ...(options.enableProjectLifecycleTools
      ? createMainControlProjectTools(options.deps?.projectToolsDeps)
      : []),
    ...(options.enableAntigravitySubagentTool
      ? createMainControlAntigravitySubagentTools(
          options.projectPath,
          options.deps?.antigravitySubagentDeps,
        )
      : []),
    ...(options.enableClosureTools
      ? createMainControlClosureTools(options.projectPath, {
          llmConfig: options.llmConfig,
          ...options.deps?.closureToolsDeps,
        })
      : []),
    ...(options.enableReferenceTools
      ? createMainControlReferenceTools(options.projectPath, options.deps?.referenceToolsDeps)
      : []),
    ...(options.enableStewardTools
      ? createMainControlStewardTools(options.projectPath, {
          autonomyMode,
          llmConfig: options.llmConfig,
          novelConfig: options.novelConfig,
          enableProjectLifecycleTools: options.enableProjectLifecycleTools, enableAntigravitySubagentTool: options.enableAntigravitySubagentTool,
          closureToolsDeps: options.deps?.closureToolsDeps, projectToolsDeps: options.deps?.projectToolsDeps, antigravitySubagentDeps: options.deps?.antigravitySubagentDeps,
          deps: options.deps?.stewardToolsDeps,
        })
      : []),
  ]
  const optInMcpTools = rawOptInMcpTools.map((tool) => applyAutonomyModeToTool(tool, autonomyMode))
  return { optInNames, optInMcpTools, autonomyMode }
}

async function loadOptInUserMcpTools(
  options: RunMainControlOptions,
  reservedNames: Set<string>,
): Promise<{ names: string[]; tools: Tool[]; dispose: () => Promise<void> }> {
  const noop = async () => {}
  if (!options.enableUserMcpTools) {
    return { names: [], tools: [], dispose: noop }
  }
  const [{ buildMcpAgentTools, loadEffectiveMcpConfig, resolveDiscoveredMcpTools }, rawConfig] = await Promise.all([
    import("@/lib/mcp/agent-consumer"),
    options.userMcpConfig !== undefined
      ? Promise.resolve(options.userMcpConfig)
      : import("@/lib/project-store").then((m) =>
          m.loadMcpConfig().catch((err) => {
            logger.warn("MainControl", "loadMcpConfig fallback to null", { error: toErrorMessage(err) })
            return null
          }),
        ),
  ])
  const effectiveConfig = await loadEffectiveMcpConfig(rawConfig, options.projectPath)
  const runtime = buildMcpAgentTools(effectiveConfig, { projectPath: options.projectPath })
  let discoveredTools: Awaited<ReturnType<typeof resolveDiscoveredMcpTools>>
  try {
    discoveredTools = await resolveDiscoveredMcpTools(runtime)
  } catch (err) {
    await runtime.dispose().catch((disposeErr) => {
      logger.warn("MainControl", "userMcp runtime.dispose failed after discovery error", { error: toErrorMessage(disposeErr) })
    })
    throw err
  }
  const names: string[] = []
  const tools: Tool[] = []
  for (const tool of discoveredTools) {
    if (DISALLOWED_MAIN_CONTROL_TOOL_SET.has(tool.name) || reservedNames.has(tool.name)) continue
    reservedNames.add(tool.name)
    names.push(tool.name)
    tools.push({
      name: tool.name,
      description: tool.description,
      category: tool.category ?? "read",
      ...(tool.permission ? { permission: tool.permission } : {}),
      parameters: (tool.parameters ?? {}) as Record<string, ToolParameter>,
      execute: async (params: Record<string, unknown>, signal?: AbortSignal) => {
        const raw = tool.execute ? await tool.execute(params, signal) : ""
        return typeof raw === "string" ? raw : JSON.stringify(raw ?? "")
      },
    })
  }
  return { names, tools, dispose: runtime.dispose }
}

async function preloadMainControlRuntimeInputs(
  options: RunMainControlOptions,
  taskRoute: ReturnType<typeof routeTask>,
  goal: string,
): Promise<{
  outlineConversations: Awaited<ReturnType<typeof loadOutlineConversations>>
  getSkillConfig: () => DeAiSkillConfig | null
  getUserSkills: () => UserSkill[] | null
  getSelectedSkillsPrompt: () => string | undefined
}> {
  const [outlineConversations, preloadedSkillConfig, preloadedUserSkills, preloadedSelectedSkillsPrompt] =
    await Promise.all([
      loadOutlineConversations(options.projectPath),
      options.getSkillConfig
        ? Promise.resolve<DeAiSkillConfig | null>(null)
        : loadDeAiSkillConfig(options.projectPath).catch((err) => {
            logger.warn("MainControl", "loadDeAiSkillConfig fallback to null", { error: toErrorMessage(err) })
            return null
          }),
      options.getUserSkills
        ? Promise.resolve<UserSkill[] | null>(null)
        : loadUserSkillConfig(options.projectPath)
            .then(resolveEnabledWritingSkills)
            .catch((err) => {
              logger.warn("MainControl", "loadUserSkillConfig fallback to empty", { error: toErrorMessage(err) })
              return [] as UserSkill[]
            }),
      !options.getSelectedSkillsPrompt && options.novelConfig
        ? resolveRuntimeSkillsForStage({
            projectPath: options.projectPath,
            stage: "chat",
            novelConfig: options.novelConfig,
            taskIntent: options.gateIntent ?? taskRoute.intent,
            requestText: goal,
            windowTokens: options.llmConfig.maxContextSize,
          })
            .then((resolved) => resolved.renderedText.trim() || undefined)
            .catch((err) => {
              logger.warn("MainControl", "resolveRuntimeSkillsForStage fallback to undefined", {
                error: toErrorMessage(err),
              })
              return undefined
            })
        : Promise.resolve<string | undefined>(undefined),
    ])
  return {
    outlineConversations,
    getSkillConfig: options.getSkillConfig ?? (() => preloadedSkillConfig),
    getUserSkills: options.getUserSkills ?? (() => preloadedUserSkills),
    getSelectedSkillsPrompt: options.getSelectedSkillsPrompt ?? (() => preloadedSelectedSkillsPrompt),
  }
}

function acquireOrVerifyMainControlLease(options: RunMainControlOptions, nowMs: number): LeaseToken | null {
  if (options.leaseToken) {
    verifyProjectRunLease(options.leaseToken, nowMs)
    return null
  }
  const normalizedProject = options.projectPath.replace(/\\/g, "/").replace(/\/+$/, "") || options.projectPath
  return acquireProjectRunLease({
    scope: `main-control:${normalizedProject}`,
    holder: options.leaseHolder,
    now: nowMs,
    ttlMs: options.leaseTtlMs,
  })
}

function prepareMainControlAgentSetup(params: {
  options: RunMainControlOptions
  goal: string
  taskRoute: ReturnType<typeof routeTask>
  registry: ToolRegistry
  enabledToolNames: string[]
  callbacks: AgentRunCallbacks
  optInMcpTools: Tool[]
  userMcpTools: Tool[]
  preloaded: Awaited<ReturnType<typeof preloadMainControlRuntimeInputs>>
}): { config: AgentConfig; messages: AgentMessage[] } {
  const { options, goal, taskRoute, registry, enabledToolNames, callbacks, optInMcpTools, userMcpTools, preloaded } = params
  const { outlineConversations, getSkillConfig, getUserSkills, getSelectedSkillsPrompt } = preloaded
  const resolveFallbackContext = () => resolveMainControlFallbackContext(options, taskRoute)
  // NF-01：武装确定性门控；RV-01：intent 只认结构化输入；RV-08：novelMode 同源于注入深章流水线。
  const forwardedNovelMode =
    options.novelMode ?? (options.runDeepChapterGeneration ? true : undefined)
  const requiredToolsOnce = resolveRequiredToolsOnce({
    novelMode: options.novelMode ?? Boolean(options.runDeepChapterGeneration),
    intent: options.gateIntent ?? taskRoute.intent,
    mode: options.aiWorkflowMode ?? null,
    planExecuteActive: options.planExecuteActive ?? false,
    enabledToolNames,
  })
  const config = buildAgentConfig(
    options.modelId ?? options.llmConfig.model,
    MAIN_CONTROL_SYSTEM_PROMPT,
    registry,
    {
      wikiPath: options.wikiPath,
      projectPath: options.projectPath,
      draftMode: true,
      chapterWorkflowReturnMode: "receipt_only",
      sourceConversationId: "main-control:write_chapter",
      qualityIteration: options.quality,
      runDeepChapterGeneration: options.runDeepChapterGeneration,
      aiWorkflowMode: options.aiWorkflowMode,
      chapterWritingLlmConfig: options.chapterWritingLlmConfig ?? options.llmConfig,
      enabledToolNames,
      onActivityEvent: callbacks.onActivityEvent,
      stageJournal: options.stageJournal,
      getPlanBlueprint: options.getPlanBlueprint,
      getFallbackParams: resolveFallbackContext,
      llmConfig: options.llmConfig,
      ...(forwardedNovelMode !== undefined ? { novelMode: forwardedNovelMode } : {}),
      ...(options.novelConfig ? { novelConfig: options.novelConfig } : {}),
      ...(options.buildContextOptions ? { buildContextOptions: options.buildContextOptions } : {}),
      mcpTools: [
        ...createMainControlMcpTools(options.projectPath, { injectFreshnessMeta: true }),
        ...optInMcpTools,
        ...userMcpTools,
      ],
      getSkillConfig,
      getUserSkills,
      getSelectedSkillsPrompt,
      /* v8 ignore start -- 台账 main-control.ts：白名单不含 read_chat_history，该桩无工具实例调用 */
      getChatConversations: () => [],
      /* v8 ignore stop */
      getOutlineConversations: () => outlineConversations,
      virtualToolContext: { userMessage: goal, projectPath: options.projectPath, taskRoute },
    },
  )
  config.maxRounds = resolveMainControlEffectiveMaxRounds(options)
  config.taskGoal = goal
  config.requiredToolsOnce = requiredToolsOnce
  const autonomyMode = resolveMainControlAutonomyMode(options)
  if (autonomyMode === "high_autonomy") {
    config.tools = config.tools.map((tool) => {
      const wrapped = applyAutonomyModeToTool(tool, autonomyMode)
      if (wrapped !== tool) registry.register(wrapped)
      return wrapped
    })
  }
  config.tools = [...config.tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  config.breakpointScope = "main_control"
  config.requestOverrides = {
    ...config.requestOverrides, ...resolveMainControlCacheTtlOverride(options.llmConfig, config.tools),
    promptCacheKey: buildPromptCacheKey({
      projectPath: options.projectPath,
      scope: "main_control",
      subKey: `v${MAIN_CONTROL_PREFIX_VERSION}:${hashToolMask(config.tools.map((t) => t.name))}:${autonomyMode}`,
    }),
  }

  // RV-02：把结构化兜底上下文（章号 + 已确认计划）接到已注册的 run_chapter_workflow 上。
  applyWorkflowFallbackToRegistry(registry, config, resolveFallbackContext)

  const selectedSkillsPrompt = getSelectedSkillsPrompt()?.trim()
  const messages: AgentMessage[] = [
    { role: "system", content: [{ type: "text", text: MAIN_CONTROL_SYSTEM_PROMPT, cacheControl: true }] },
    { role: "user", content: selectedSkillsPrompt ? `${selectedSkillsPrompt}\n\n${goal}` : goal },
  ]
  return { config, messages }
}

function createMainControlResourceGuard(
  initialLease: LeaseToken | null,
  signal: AbortSignal | undefined,
) {
  let ownedLease = initialLease
  let userMcpDispose: (() => Promise<void>) | undefined
  let handedOffToConfirm = false
  let resourcesReleased = false
  let abortListener: (() => void) | undefined

  const cleanup = async (): Promise<void> => {
    if (resourcesReleased) return
    resourcesReleased = true
    if (abortListener && signal) {
      signal.removeEventListener("abort", abortListener)
      abortListener = undefined
    }
    const lease = ownedLease
    ownedLease = null
    if (lease) releaseProjectRunLease(lease)
    const dispose = userMcpDispose
    userMcpDispose = undefined
    if (dispose) {
      await dispose().catch((err) => {
        logger.warn("MainControl", "userMcpDispose failed during cleanup", { error: toErrorMessage(err) })
      })
    }
  }

  return {
    setUserMcpDispose(dispose: () => Promise<void>) {
      userMcpDispose = dispose
    },
    handoffToConfirm(onAbort: () => void) {
      handedOffToConfirm = true
      if (signal) {
        abortListener = onAbort
        signal.addEventListener("abort", abortListener, { once: true })
      }
    },
    cleanup,
    async cleanupUnlessHandedOff(): Promise<void> {
      if (!handedOffToConfirm) await cleanup()
    },
  }
}

export async function runMainControlAgent(options: RunMainControlOptions): Promise<MainControlResult> {
  const goal = options.goal.trim()
  if (!goal) {
    return { ok: false, finalText: "", steps: [], drafts: [], roundsUsed: 0, error: "目标为空" }
  }
  const now = options.deps?.now ?? Date.now
  let ownedLease: LeaseToken | null = null
  try {
    ownedLease = acquireOrVerifyMainControlLease(options, now())
  } catch (err) {
    return { ok: false, finalText: "", steps: [], drafts: [], roundsUsed: 0, error: toErrorMessage(err) }
  }
  const resourceGuard = createMainControlResourceGuard(ownedLease, options.signal)
  try {
    const taskRoute = routeTask(goal)
    const preloaded = await preloadMainControlRuntimeInputs(options, taskRoute, goal)
    const { optInNames, optInMcpTools } = assembleOptInMainControlTools(options)
    const reservedBaseNames = new Set<string>([
      ...MAIN_CONTROL_TOOLS,
      ...(options.quality ? MAIN_CONTROL_QUALITY_TOOLS : []),
      ...(options.runDeepChapterGeneration ? MAIN_CONTROL_DEEP_TOOLS : []),
      ...optInNames,
    ])
    const userMcpRuntime = await loadOptInUserMcpTools(options, reservedBaseNames)
    resourceGuard.setUserMcpDispose(userMcpRuntime.dispose)
    const registry = options.deps?.registry ?? new ToolRegistry()
    const runner = options.deps?.runner ?? new AgentRunner()
    let runConfig: AgentConfig | undefined
    let runMessages: AgentMessage[] = []
    let initialCollector!: ReturnType<typeof createMainControlRunCollector>

    const confirmController = createMainControlConfirmController({
      registry,
      steps: [],
      drafts: [],
      now,
      onStep: options.onStep,
      onActivityEvent: (event) => {
        initialCollector.activities.push(event)
      },
      extractDrafts: parseDraftReceipts,
      continueAfterApproval: options.continueAfterApproval ?? false,
      maxPostApprovalContinuations:
        options.maxPostApprovalContinuations ?? DEFAULT_MAX_POST_APPROVAL_CONTINUATIONS,
      onContinueAfterApproval: buildMainControlContinuationHandler({
        registry,
        runner,
        now,
        options,
        parseDraftReceipts,
        onApprovalRequired: (pendingCall) => confirmController.registerPendingCall(pendingCall),
        getExecutionContext: () => ({ runConfig, runMessages }),
        updateRunMessages: (nextMessages) => {
          runMessages = nextMessages
        },
        createRunCollector: createMainControlRunCollector,
      }),
      onSettled: resourceGuard.cleanup,
    })

    initialCollector = createMainControlRunCollector({
      now,
      onStep: options.onStep,
      onApprovalRequired: (call) => confirmController.registerPendingCall(call),
    })
    const gapActivity = buildMainControlProviderGapActivity(options.llmConfig, now)
    if (gapActivity) initialCollector.activities.push(gapActivity)
    const pureReadGoal = isPureReadMainControlGoal(goal, options.gateIntent ?? taskRoute.intent)
    const enabledToolNames = resolveMainControlEnabledToolNames(
      options,
      MAIN_CONTROL_TOOLS,
      options.quality ? MAIN_CONTROL_QUALITY_TOOLS : [],
      options.runDeepChapterGeneration ? MAIN_CONTROL_DEEP_TOOLS : [],
      optInNames,
      userMcpRuntime.names,
      DISALLOWED_MAIN_CONTROL_TOOL_SET,
      (profile, flags) =>
        resolveMainControlToolMask(profile, {
          ...flags,
          pureRead: pureReadGoal,
        }),
    )
    const { config, messages } = prepareMainControlAgentSetup({
      options,
      goal,
      taskRoute,
      registry,
      enabledToolNames,
      callbacks: initialCollector.callbacks,
      optInMcpTools,
      userMcpTools: userMcpRuntime.tools,
      preloaded,
    })
    runConfig = config
    runMessages = messages

    let record: AgentRunRecord | undefined
    try {
      record = await runner.run(config, registry, messages, initialCollector.callbacks, options.signal)
    } catch (err) {
      initialCollector.markError(err)
    }
    if (record?.finalWorkingMessages && record.finalWorkingMessages.length > 0) {
      runMessages = record.finalWorkingMessages
    }

    const finalized = initialCollector.finalize(record, options.signal)
    const drafts = parseDraftReceipts(
      finalized.steps.filter((s) => s.status === "done").map((s) => s.result ?? ""),
    )
    confirmController.syncStepsAndDrafts(finalized.steps, drafts)
    const result = buildMainControlFinalResult({
      finalized,
      drafts,
      maxRounds: config.maxRounds,
      resolvedIntent: options.gateIntent ?? taskRoute.intent,
      signal: options.signal,
      confirmController,
    })

    const hasPendingApproval =
      !options.signal?.aborted &&
      finalized.steps.some((step) => step.status === "approval_required")
    if (hasPendingApproval) {
      resourceGuard.handoffToConfirm(() => confirmController.cancelPendingSteps("操作已取消"))
    }

    recordModuleHit({
      path: "src/lib/novel/control-plane/main-control.ts",
      at: now(),
      ok: result.ok,
      detail: `主控 Agent：${finalized.steps.length} 次工具调用 · ${drafts.length} 份草稿`,
    })
    return result
  } finally {
    await resourceGuard.cleanupUnlessHandedOff()
  }
}
