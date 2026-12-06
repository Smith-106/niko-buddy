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
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { getOutlineChatStorePort } from "./host-port"
import { buildPromptCacheKey } from "@/lib/prompt-cache-key"
import type { BuildContextOptions } from "./context-engine-types"
import type { StageJournalRuntime } from "./stage-output-journal"
import {
  acquireProjectRunLease,
  releaseProjectRunLease,
  verifyProjectRunLease,
  type LeaseToken,
} from "./lease-cas"
import { recordModuleHit } from "./module-heat"
import {
  DEFAULT_MAX_POST_APPROVAL_CONTINUATIONS,
  createMainControlConfirmController,
  resolveUniqueContinuationCallId,
  type MainControlConfirmOutcome,
} from "./main-control-confirm"
import {
  classifyMainControlIntent,
  routeTask,
  type MainControlToolMaskProfile,
  type NovelTaskIntent,
} from "./task-router"

import { toErrorMessage } from "@/lib/utils"
import { loadDeAiSkillConfig, type DeAiSkillConfig } from "./de-ai-skill-library"
import { loadUserSkillConfig, resolveEnabledWritingSkills } from "./user-skill-store"
import { resolveRuntimeSkillsForStage } from "./runtime-skill-resolver"
import type { UserSkill } from "./skill-library"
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

export {
  MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES,
  MAIN_CONTROL_CLOSURE_TOOL_NAMES,
  MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
  MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES,
  MAIN_CONTROL_REFERENCE_TOOL_NAMES,
  assertTrustedWorkspaceProjectPath,
  createMainControlAntigravitySubagentTools,
  createMainControlClosureTools,
  createMainControlMcpWriteTools,
  createMainControlProjectTools,
  createMainControlReferenceTools,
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

export { classifyMainControlIntent, type MainControlToolMaskProfile }

export function resolveMainControlToolMask(
  profile: MainControlToolMaskProfile,
  options?: {
    enableStage2WriteTools?: boolean
    enableProjectLifecycleTools?: boolean
    enableAntigravitySubagentTool?: boolean
    enableClosureTools?: boolean
    enableReferenceTools?: boolean
  },
): readonly string[] {
  const masks = options?.enableStage2WriteTools
    ? MAIN_CONTROL_STAGE2_TOOL_MASKS
    : MAIN_CONTROL_TOOL_MASKS
  const base = masks[profile] ?? masks.full
  if (
    !options?.enableProjectLifecycleTools &&
    !options?.enableAntigravitySubagentTool &&
    !options?.enableClosureTools &&
    !options?.enableReferenceTools
  ) {
    return base
  }
  return buildSortedToolMask([
    ...base,
    ...(options?.enableProjectLifecycleTools ? MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES : []),
    ...(options?.enableAntigravitySubagentTool
      ? MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES
      : []),
    ...(options?.enableClosureTools ? MAIN_CONTROL_CLOSURE_TOOL_NAMES : []),
    ...(options?.enableReferenceTools ? MAIN_CONTROL_REFERENCE_TOOL_NAMES : []),
  ])
}

export const MAIN_CONTROL_SYSTEM_PROMPT = `你是 Niko Buddy 的主控 Agent（阶段 1：只读 + 草稿）。

工作方式：
1. 先用只读工具把上下文取全（章节列表 → 相关章节正文 → 记忆/大纲/上下文包），不要凭想象写作。
2. 可按需调用只读诊断与门控工具校验一致性与长篇状态：workflow_next（推演下一步）、canon_query（查正典事实）、character_read（查角色状态/灵魂）、foreshadowing_list（查伏笔与债务）、audit_longform_health（审计长篇健康）、gate_check_mechanical（对草稿正文做零 LLM 机械门控预检）。
3. 可先调用 skills_list 按阶段/关键词检索可用写作与去 AI 味技能目录，再用 skills_get 按需读取指定技能正文，或调用 apply_skill 加载规范模板；规划或补全大纲节点时可调用 write_outline_node（须经确认且不静默覆盖既有章纲）。
4. 用两三句话给出执行计划，再动手。
5. 需要产出正文时，只能调用 write_chapter——它写入草稿区，等用户确认后才进正式库。绝不可声称已写入正式章节或正式记忆（严禁直写正式记忆）。
6. 拿不到的信息如实说明缺失，不要编造设定、人物或既定事实。
7. 若已显式启用闭环写工具，可通过 draft_record_review（独立评审上下文审稿记录）、workflow_settle_arc（弧/卷末结算）与 export_book（沙箱目录导出书稿）推进闭环，三者均须经人工确认执行，绝不自动采纳草稿。
8. 收尾时用一段话汇报：做了哪些工具调用、产出草稿在哪、还有哪些需要用户确认。`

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
 *
 * 存储路径由 store 自己从「当前打开的项目」解析（与应用内其它调用方同源），因此这里不另收
 * projectPath 参数，避免造一个「传了也没用」的形参。面板未打开过时 store 还没 hydrate
 * （`loaded === false`），这里补一次读盘：语义与面板挂载时的 `loadFromDisk` 完全一致
 * （无项目 / 文件缺失 / JSON 损坏一律留空，不伪造会话）。
 */
export async function loadOutlineConversations(): Promise<
  { id: string; title: string; messages: { role: string; content: string }[] }[]
> {
  if (!getOutlineChatStorePort().getState().loaded) {
    await getOutlineChatStorePort().getState().loadFromDisk()
  }
  return getOutlineChatStorePort().getState().conversations.map((conv) => ({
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
      return {
        steps: finalizedSteps,
        activities: [...activities],
        finalText: text,
        error: errorMessage,
        roundsUsed: record?.roundsUsed ?? 0,
      }
    },
  }
}

function assembleOptInMainControlTools(options: RunMainControlOptions) {
  const optInNames = [
    ...(options.enableStage2WriteTools ? MAIN_CONTROL_MCP_WRITE_TOOL_NAMES : []),
    ...(options.enableProjectLifecycleTools ? MAIN_CONTROL_PROJECT_LIFECYCLE_TOOL_NAMES : []),
    ...(options.enableAntigravitySubagentTool ? MAIN_CONTROL_ANTIGRAVITY_SUBAGENT_TOOL_NAMES : []),
    ...(options.enableClosureTools ? MAIN_CONTROL_CLOSURE_TOOL_NAMES : []),
    ...(options.enableReferenceTools ? MAIN_CONTROL_REFERENCE_TOOL_NAMES : []),
  ]
  const optInMcpTools = [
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
  ]
  return { optInNames, optInMcpTools }
}

async function loadOptInUserMcpTools(
  options: RunMainControlOptions,
  reservedNames: Set<string>,
): Promise<{ names: string[]; tools: Tool[]; dispose: () => Promise<void> }> {
  const noop = async () => {}
  if (!options.enableUserMcpTools) {
    return { names: [], tools: [], dispose: noop }
  }
  const [{ buildMcpAgentTools, loadEffectiveMcpConfig }, rawConfig] = await Promise.all([
    import("@/lib/mcp/agent-consumer"),
    options.userMcpConfig !== undefined
      ? Promise.resolve(options.userMcpConfig)
      : import("@/lib/project-store").then((m) => m.loadMcpConfig().catch(() => null)),
  ])
  const effectiveConfig = await loadEffectiveMcpConfig(rawConfig, options.projectPath)
  const runtime = buildMcpAgentTools(effectiveConfig, { projectPath: options.projectPath })
  const discoveredTools =
    runtime.tools.length > 0
      ? runtime.tools
      : typeof runtime.discoverRemoteTools === "function"
        ? await runtime.discoverRemoteTools()
        : runtime.tools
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

function applyWorkflowFallbackToRegistry(
  registry: ToolRegistry,
  config: AgentConfig,
  resolveFallbackContext: () => RunChapterWorkflowFallbackContext,
): void {
  const fallbackTool = registry.get("run_chapter_workflow")
  const buildFallbackParams = fallbackTool?.buildRequiredToolFallbackParams as
    | ((input: { taskGoal: string }, context?: RunChapterWorkflowFallbackContext) => Record<string, unknown>)
    | undefined
  if (!fallbackTool || !buildFallbackParams) return
  const withFallbackContext = {
    ...fallbackTool,
    buildRequiredToolFallbackParams: (input: { taskGoal: string }) =>
      buildFallbackParams(input, resolveFallbackContext()),
  }
  registry.register(withFallbackContext)
  config.tools = config.tools.map((tool) =>
    tool.name === "run_chapter_workflow" ? withFallbackContext : tool,
  )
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
      loadOutlineConversations(),
      options.getSkillConfig
        ? Promise.resolve<DeAiSkillConfig | null>(null)
        : loadDeAiSkillConfig(options.projectPath).catch(() => null),
      options.getUserSkills
        ? Promise.resolve<UserSkill[] | null>(null)
        : loadUserSkillConfig(options.projectPath)
            .then(resolveEnabledWritingSkills)
            .catch(() => [] as UserSkill[]),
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
            .catch(() => undefined)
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
  let userMcpDispose: (() => Promise<void>) | undefined
  try {
  const taskRoute = routeTask(goal)
  const { outlineConversations, getSkillConfig, getUserSkills, getSelectedSkillsPrompt } =
    await preloadMainControlRuntimeInputs(options, taskRoute, goal)
  const { optInNames, optInMcpTools } = assembleOptInMainControlTools(options)
  const reservedBaseNames = new Set<string>([
    ...MAIN_CONTROL_TOOLS,
    ...(options.quality ? MAIN_CONTROL_QUALITY_TOOLS : []),
    ...(options.runDeepChapterGeneration ? MAIN_CONTROL_DEEP_TOOLS : []),
    ...optInNames,
  ])
  const userMcpRuntime = await loadOptInUserMcpTools(options, reservedBaseNames)
  userMcpDispose = userMcpRuntime.dispose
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
    onContinueAfterApproval: async (input) => {
      if (!runConfig) {
        return { ok: false, error: "主控续推上下文未就绪" }
      }
      const continuationConfig: AgentConfig = {
        ...runConfig,
        requiredToolsOnce: undefined,
        forceRequiredToolsImmediately: undefined,
      }
      const priorToolSummaries = input.steps
        .filter((s) => s.callId !== input.executedStep.callId && (s.status === "done" || s.status === "error"))
        .slice(-8)
        .map((s) => `- ${s.name} (${s.status}): ${(s.result ?? s.error ?? "").slice(0, 600)}`)
        .join("\n")
      const continuationMessages: AgentMessage[] = [
        ...runMessages,
        {
          role: "user",
          content: [
            `用户已批准执行工具 \`${input.call.name}\`（callId: ${input.call.id}），以下是执行结果：`,
            "",
            input.executedStep.result ?? "(无输出)",
            ...(priorToolSummaries ? ["", "此前已完成工具调用上下文：", priorToolSummaries] : []),
            "",
            "请基于上述批准执行结果向用户合成清晰的最终分析/答复；如需写入草稿或发起进一步确认操作，仍必须经 confirm 工具发起并遵守 Draft-first，严禁假设自动批准或直写正式章节/正式记忆。",
          ].join("\n"),
        },
      ]
      const priorStepIds = new Set(input.steps.map((s) => s.callId))
      const contIdMap = new Map<string, string>()
      const mapContId = (rawId: string): string => {
        const mapped = contIdMap.get(rawId)
        if (mapped) return mapped
        const unique = resolveUniqueContinuationCallId(
          rawId,
          input.continuationIndex,
          priorStepIds,
        )
        priorStepIds.add(unique)
        contIdMap.set(rawId, unique)
        return unique
      }
      const contCollector = createMainControlRunCollector({
        now,
        onStep: options.onStep,
        onApprovalRequired: (pendingCall) => confirmController.registerPendingCall(pendingCall),
      })
      const wrappedCallbacks: AgentRunCallbacks = {
        ...contCollector.callbacks,
        onToolCall: (call) => {
          const mappedId = mapContId(call.id)
          contCollector.callbacks.onToolCall(
            mappedId === call.id ? call : { ...call, id: mappedId },
          )
        },
        onToolResult: (toolCallId, result) => {
          contCollector.callbacks.onToolResult(mapContId(toolCallId), result)
        },
        onToolError: (toolCallId, errMsg) => {
          contCollector.callbacks.onToolError(mapContId(toolCallId), errMsg)
        },
        onToolEvent: (event) => {
          const mappedId = mapContId(event.callId)
          const mappedParentId = event.parentCallId ? mapContId(event.parentCallId) : undefined
          contCollector.callbacks.onToolEvent?.({
            ...event,
            callId: mappedId,
            ...(mappedParentId ? { parentCallId: mappedParentId } : {}),
          })
        },
      }
      const effectiveSignal = input.signal ?? options.signal
      let contRecord: AgentRunRecord | undefined
      try {
        contRecord = await runner.run(
          continuationConfig,
          registry,
          continuationMessages,
          wrappedCallbacks,
          effectiveSignal,
        )
      } catch (err) {
        contCollector.markError(err)
      }
      const mappedContRecord = contRecord
        ? {
            ...contRecord,
            toolCalls: contRecord.toolCalls.map((tc) => {
              const mappedId = mapContId(tc.id)
              const mappedParentId = tc.parentCallId ? mapContId(tc.parentCallId) : undefined
              return {
                ...tc,
                id: mappedId,
                ...(mappedParentId ? { parentCallId: mappedParentId } : {}),
              }
            }),
          }
        : undefined
      const contFinalized = contCollector.finalize(mappedContRecord, effectiveSignal)
      const contDrafts = parseDraftReceipts(
        contFinalized.steps.filter((s) => s.status === "done").map((s) => s.result ?? ""),
      )
      const hasContPending = contFinalized.steps.some(
        (s) => s.status === "approval_required" || s.status === "running",
      )
      return {
        ok: !contFinalized.error && !effectiveSignal?.aborted && !hasContPending,
        finalText: contFinalized.finalText,
        steps: contFinalized.steps,
        drafts: contDrafts,
        roundsUsed: contFinalized.roundsUsed,
        activities: contFinalized.activities,
        ...(contFinalized.error ? { error: contFinalized.error } : {}),
      }
    },
  })

  initialCollector = createMainControlRunCollector({
    now,
    onStep: options.onStep,
    onApprovalRequired: (call) => confirmController.registerPendingCall(call),
  })
  const callbacks = initialCollector.callbacks
  const deepTools = options.runDeepChapterGeneration ? [...MAIN_CONTROL_DEEP_TOOLS] : []
  const qualityTools = options.quality ? [...MAIN_CONTROL_QUALITY_TOOLS] : []
  const allowed = new Set<string>(
    [
      ...MAIN_CONTROL_TOOLS,
      ...qualityTools,
      ...deepTools,
      ...optInNames,
      ...userMcpRuntime.names,
    ].filter((name) => !DISALLOWED_MAIN_CONTROL_TOOL_SET.has(name)),
  )
  // 可选收窄（不扩大）：调用方点名要用的工具子集，未注册的依赖工具自动剔除，
  // 因此 Draft-first 边界不会被这个参数放宽。目标写入体较小时能显著降低上下文压力。
  const derivedMask = !options.enabledToolNames && options.intentToolMask
    ? resolveMainControlToolMask(
        classifyMainControlIntent(options.goal, { explicitIntent: options.gateIntent }),
        {
          enableStage2WriteTools: options.enableStage2WriteTools,
          enableProjectLifecycleTools: options.enableProjectLifecycleTools,
          enableAntigravitySubagentTool: options.enableAntigravitySubagentTool,
          enableClosureTools: options.enableClosureTools,
          enableReferenceTools: options.enableReferenceTools,
        },
      )
    : undefined
  const requested = (options.enabledToolNames ?? derivedMask)?.filter((name) => allowed.has(name))
  const enabledToolNames = options.enabledToolNames
    ? (requested && requested.length > 0 ? requested : [...allowed])
    : (requested && requested.length > 0 ? [...requested, ...userMcpRuntime.names] : [...allowed])
  /**
   * RV-02：必调兜底的**结构化**来源。
   *
   * - 章号：`getFallbackParams().chapterNumber` 优先，缺省回落到装配层已算出的
   *   `taskRoute.chapterNumber`（路由结构化值，不是文本推断）。
   * - 计划：`getFallbackParams().planBlueprint` 优先，缺省回落到 `getPlanBlueprint`。
   * 两个字段都只在有值时才带，避免用 `undefined`/`0` 假填（下游 `chapterNumber ?? 0` 会跑错章）。
   */
  const resolveFallbackContext = (): RunChapterWorkflowFallbackContext => {
    const explicit = options.getFallbackParams?.()
    const chapterNumber = explicit?.chapterNumber ?? taskRoute.chapterNumber
    const planBlueprint = explicit?.planBlueprint ?? options.getPlanBlueprint?.()
    return {
      ...(typeof chapterNumber === "number" && Number.isFinite(chapterNumber) && chapterNumber > 0
        ? { chapterNumber }
        : {}),
      ...(typeof planBlueprint === "string" && planBlueprint ? { planBlueprint } : {}),
    }
  }
  // NF-01：武装确定性门控。runner 侧四道接线（nudge / 拒绝终稿 / 兜底重试 / 诊断记录）
  // 早已就绪，缺的一直是这里的输入——`config.requiredToolsOnce` 此前全仓无赋值点。
  //
  // 必须走 `resolveRequiredToolsOnce()` 而不是硬编码 ["run_chapter_workflow"]：
  // 该函数负责 intent（只认 OUTLINE_FIND_CHAPTER_INTENTS 四类章节写作意图）/ mode
  // （fast 不要求）/ enabledToolNames（工具没注册就不要求）/ novelMode / 计划阶段
  // 的折算，硬编码会把「审稿」「读第 3 章」这类非写作目标也一并拦住。
  //
  // RV-01：intent **只认结构化输入**——`options.gateIntent ?? taskRoute.intent`。
  // 旧实现在装配层用正则（草稿生成动词 + 章节引用 + 否定前缀）猜自由文本，实测 13/30 反例误命中
  // （「不需要生成本章草稿」「为什么要生成本章草稿？」等），一旦误武装，兜底会真的跑完整条
  // 深章流水线并把正文当答案交付。本层不再做任何形式的文本意图推断（正则/关键词表/启发式均无）。
  // TASK-002：章节页交接模板「为「第N章 X」生成本章草稿」自 TASK-001 起由路由本体识别
  // （`write_chapter.patterns` 里锚定模板形状的那条正则），不再需要调用方替路由补意图；
  // `gateIntent` 仍然保留——路由判不出、而调用方确知意图时用它显式给，不改变「不做文本推断」。
  //
  // 入参来源：
  // - intent：`options.gateIntent ?? taskRoute.intent`（结构化；不改写 taskRoute 本身）。
  // - mode：调用方传入的 aiWorkflowMode（main-control-view 传 resolveAiWorkflowMode）。
  // - enabledToolNames：上面算出的白名单；未注入 runDeepChapterGeneration 时它不含
  //   run_chapter_workflow，折算结果为 undefined，门控自然不武装。
  // - novelMode（RV-08）：单一真源。显式选项优先，缺省回落到「是否注入深章流水线」——
  //   工具是否注册与门控是否武装从此同一个信号，不再另读全局 wiki store（两份状态可不一致）。
  // - planExecuteActive（RV-07）：透传调用方给的阶段状态。主控当前无计划确认阶段（缺省 false）；
  //   接线计划链时必须同时接线此字段，否则计划收集阶段会被错误武装。
  const forwardedNovelMode =
    options.novelMode ?? (options.runDeepChapterGeneration ? true : undefined)
  const requiredToolsOnce = resolveRequiredToolsOnce({
    novelMode: options.novelMode ?? Boolean(options.runDeepChapterGeneration),
    intent: options.gateIntent ?? taskRoute.intent,
    mode: options.aiWorkflowMode ?? null,
    planExecuteActive: options.planExecuteActive ?? false,
    enabledToolNames,
  })
  // 走既有 agent 配置装配：清空并注册内置工具（尊重 function-calling 开关与 provider 差异），
  // 主控阶段只用 enabledToolNames 白名单里的只读工具 + 草稿写入（+ 不落盘的生成/评分工具）。
  const config = buildAgentConfig(
    options.modelId ?? options.llmConfig.model,
    MAIN_CONTROL_SYSTEM_PROMPT,
    registry,
    {
      wikiPath: options.wikiPath,
      projectPath: options.projectPath,
      draftMode: true,
      sourceConversationId: "main-control:write_chapter",
      qualityIteration: options.quality,
      runDeepChapterGeneration: options.runDeepChapterGeneration,
      aiWorkflowMode: options.aiWorkflowMode,
      chapterWritingLlmConfig: options.chapterWritingLlmConfig ?? options.llmConfig,
      enabledToolNames,
      // G3：深章工具与主控共用同一个 activities 收集器（callbacks 早于本处定义）。
      onActivityEvent: callbacks.onActivityEvent,
      stageJournal: options.stageJournal,
      // RV-03：接通会话层兜底计划。此前全仓零生产赋值 → run-chapter-workflow 的
      // `options.getPlanBlueprint?.()` 恒 undefined，兜底是死代码。长度来源校验在工具侧
      // `normalizePlanBlueprint`（>20000 字符截断 + 显式标记），三条来源一次覆盖。
      getPlanBlueprint: options.getPlanBlueprint,
      // RVF-03：计划**落盘键**走装配层的结构化章号（`resolveFallbackContext` 已把
      // 显式选项 > 路由结构化值兜好），而不是只信模型 tool_call 里的 chapterNumber。
      // 否则写键（模型参数，可省略）与读键（UI 当前章）会分叉成两个文件，
      // 表现为「写了永远读不回」且用户无法诊断。
      getFallbackParams: resolveFallbackContext,
      llmConfig: options.llmConfig,
      ...(forwardedNovelMode !== undefined ? { novelMode: forwardedNovelMode } : {}),
      ...(options.novelConfig ? { novelConfig: options.novelConfig } : {}),
      ...(options.buildContextOptions ? { buildContextOptions: options.buildContextOptions } : {}),
      mcpTools: [
        ...createMainControlMcpTools(options.projectPath),
        ...optInMcpTools,
        ...userMcpRuntime.tools,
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
  config.maxRounds = options.maxRounds ?? 8
  config.taskGoal = goal
  config.requiredToolsOnce = requiredToolsOnce
  config.requestOverrides = {
    ...config.requestOverrides,
    promptCacheKey: buildPromptCacheKey({
      projectPath: options.projectPath,
      scope: "main_control",
    }),
  }

  // RV-02：把结构化兜底上下文（章号 + 已确认计划）接到已注册的 run_chapter_workflow 上。
  //
  // 为什么在注册后接线、而不是经 buildAgentConfig 透传：`ToolFactoryOptions`
  // （src/lib/agent/tools/index.ts）没有这个通道，本任务不允许改该文件；而必调兜底执行走
  // `registry.get(toolName)`（required-tool-fallback.ts），所以替换注册表里的工具实例即可让
  // `buildRequiredToolFallbackParams` 的第二参真正带上值。`config.tools` 同步替换，
  // 保证注册表与模型可见的工具表是同一个对象（参数 schema 由展开保留）。
  applyWorkflowFallbackToRegistry(registry, config, resolveFallbackContext)

  const selectedSkillsPrompt = getSelectedSkillsPrompt()?.trim()
  const messages: AgentMessage[] = [
    { role: "system", content: MAIN_CONTROL_SYSTEM_PROMPT },
    {
      role: "user",
      content: selectedSkillsPrompt ? `${selectedSkillsPrompt}\n\n${goal}` : goal,
    },
  ]

  runConfig = config
  runMessages = messages

  let record: AgentRunRecord | undefined
  try {
    record = await runner.run(config, registry, messages, callbacks, options.signal)
  } catch (err) {
    initialCollector.markError(err)
  }

  const finalized = initialCollector.finalize(record, options.signal)
  const steps2 = finalized.steps
  const runError = finalized.error
  const drafts = parseDraftReceipts(
    steps2.filter((s) => s.status === "done").map((s) => s.result ?? ""),
  )
  confirmController.syncStepsAndDrafts(steps2, drafts)

  const hasPendingControlSteps = steps2.some(
    (step) => step.status === "approval_required" || step.status === "running",
  )
  const final = finalized.finalText
  const ok =
    !runError
    && !options.signal?.aborted
    && !hasPendingControlSteps
    && (final.length > 0 || drafts.length > 0)

  recordModuleHit({
    path: "src/lib/novel/main-control.ts",
    at: now(),
    ok,
    detail: `主控 Agent：${steps2.length} 次工具调用 · ${drafts.length} 份草稿`,
  })

  return {
    ok,
    finalText: final,
    steps: steps2,
    drafts,
    roundsUsed: finalized.roundsUsed,
    error: runError,
    approveToolCall: confirmController.approveToolCall,
    rejectToolCall: confirmController.rejectToolCall,
    ...(finalized.activities.length > 0 ? { activities: finalized.activities } : {}),
  }
  } finally {
    if (userMcpDispose) await userMcpDispose().catch(() => undefined)
    if (ownedLease) releaseProjectRunLease(ownedLease)
  }
}
