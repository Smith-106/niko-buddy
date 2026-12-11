import type { ChatMessage } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import { logger, toErrorMessage } from "@/lib/utils"
import type { LlmConfig } from "@/types/app-config"
import { buildAgentContext } from "@/lib/novel/story-simulation/agent-profile-builder"
import { AgentRunner, ModelDoesNotSupportToolsError } from "@/lib/agent/runner"
import type { AgentConfig, AgentMessage, AgentRunCallbacks } from "@/lib/agent/types"
import { createSimAgentTools } from "@/lib/novel/story-simulation/sim-agent-tools"
import {
  createSimulationBlackboard,
  getBlackboardVisibleEvents,
  getBlackboardVisibleRumors,
  type SimulationBlackboard,
} from "@/lib/novel/story-simulation/multi-agent-orchestrator"
import {
  applyEventToMemory,
  cloneAgent,
  createTimelineEvent,
  filterRecentDescsForAgent,
  resolveTarget,
  timelineEventToSimulationEvent,
} from "./simulation-event-pipeline"
import type { ParsedAction } from "./simulation-event-pipeline"
import { stringArrayToStagedPool, type StagedEventPool } from "./event-pool-generator"
import type {
  ActionVisibility,
  AgentActionType,
  ExtractionResult,
  ModeConfig,
  NovelAgent,
  SimulationEvent,
  SimulationInput,
  SimulationState,
  StoryNode,
  TimelineEvent,
} from "@/lib/novel/story-simulation/types"
import { calcMaxRoundsPerNode, getModeConfig } from "@/lib/novel/story-simulation/types"

const MAX_ROUNDS_PER_NODE_FALLBACK = 3

/** 单节点仿真最大轮数硬上限（DISC-007 / CWE-770）。 */
export const MAX_SIMULATION_ROUNDS_PER_NODE = 20

function clampSimulationRounds(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(MAX_SIMULATION_ROUNDS_PER_NODE, Math.max(1, Math.round(value)))
}

export interface AgentDecisionOutcome {
  parsed: ParsedAction
  tlEvent: TimelineEvent
  simEvent: SimulationEvent
}

export interface ResolvedSimulationInitContext {
  modeConfig: ModeConfig
  totalNodes: number
  maxRounds: number
  resumeTimelineEvents: TimelineEvent[]
  stagedPool: StagedEventPool | undefined
  usedEventIds: Set<string> | undefined
  state: SimulationState
  blackboard: SimulationBlackboard
  startNodeIndex: number
  firstNodeStartRound: number
}

function cloneAgentsToMap(agents: NovelAgent[]): Map<string, NovelAgent> {
  const map = new Map<string, NovelAgent>()
  for (const a of agents) {
    map.set(a.characterId, cloneAgent(a))
  }
  return map
}

/** 初始化仿真上下文、事件池与断点恢复状态。 */
export function resolveSimulationInitContext(input: SimulationInput): ResolvedSimulationInitContext {
  const { agents, framework, wordBudget, maxRoundsPerNode, dynamicEventPool, resume } = input
  const mode = input.mode || framework.simulationMode || "hybrid"
  const modeConfig: ModeConfig = getModeConfig(mode)
  const totalNodes = framework.nodes.length
  // 使用用户指定的轮数，若未指定则自动计算并乘以模式系数；统一钳制在 [1, MAX_SIMULATION_ROUNDS_PER_NODE]
  const rawCalculatedRounds = calcMaxRoundsPerNode(wordBudget)
  const calculatedRounds = clampSimulationRounds(rawCalculatedRounds, MAX_ROUNDS_PER_NODE_FALLBACK)
  const baseRounds =
    maxRoundsPerNode !== undefined
      ? clampSimulationRounds(maxRoundsPerNode, calculatedRounds)
      : calculatedRounds
  const maxRounds = clampSimulationRounds(baseRounds * modeConfig.roundsMultiplier, baseRounds)
  const resumeTimelineEvents = resume?.timelineEvents ?? []
  const resumeNodeIndexRaw = resume?.nextNodeIndex ?? 0
  const normalizedResumeNodeIndex =
    totalNodes > 0 && Number.isFinite(resumeNodeIndexRaw)
      ? Math.max(0, Math.min(totalNodes - 1, Math.trunc(resumeNodeIndexRaw)))
      : 0
  const resumeRoundRaw = resume?.nextRound ?? 0
  const normalizedResumeRound = Number.isFinite(resumeRoundRaw)
    ? Math.max(0, Math.trunc(resumeRoundRaw))
    : 0

  const isStagedPool =
    dynamicEventPool &&
    typeof dynamicEventPool === "object" &&
    !Array.isArray(dynamicEventPool) &&
    "byStage" in dynamicEventPool &&
    "all" in dynamicEventPool

  const stagedPool: StagedEventPool | undefined = isStagedPool
    ? (dynamicEventPool as StagedEventPool)
    : dynamicEventPool && Array.isArray(dynamicEventPool) && dynamicEventPool.length > 0
      ? stringArrayToStagedPool(dynamicEventPool)
      : undefined

  const stringPool: string[] | undefined = dynamicEventPool
    ? (Array.isArray(dynamicEventPool)
        ? dynamicEventPool
        : (dynamicEventPool as StagedEventPool).all.map((e) => e.text))
    : undefined

  const usedEventIds: Set<string> | undefined = stagedPool ? new Set() : undefined

  const state: SimulationState = {
    currentRound: 0,
    timelineEvents: [...resumeTimelineEvents],
    activeAgents: cloneAgentsToMap(agents),
    worldState: {},
    dynamicEventPool: stringPool && stringPool.length > 0 ? stringPool : undefined,
    usedEventIndices: stringPool && stringPool.length > 0 ? new Set() : undefined,
    directorEnabled: modeConfig.directorEnabled ?? false,
    nextNodeInjectionMap: new Map(),
  }
  const blackboard = createSimulationBlackboard({
    agents: Array.from(state.activeAgents.values()),
    timelineEvents: resumeTimelineEvents,
  })

  let startNodeIndex = resume ? normalizedResumeNodeIndex : 0
  let firstNodeStartRound = resume ? normalizedResumeRound : 0
  if (firstNodeStartRound >= maxRounds) {
    startNodeIndex += 1
    firstNodeStartRound = 0
  }

  return {
    modeConfig,
    totalNodes,
    maxRounds,
    resumeTimelineEvents,
    stagedPool,
    usedEventIds,
    state,
    blackboard,
    startNodeIndex,
    firstNodeStartRound,
  }
}

/** 将 streamChat 的流式回调收拢为一个完整字符串。 */
export async function collectStream(
  config: LlmConfig,
  messages: ChatMessage[],
  signal?: AbortSignal,
): Promise<string> {
  let result = ""
  let streamError: Error | null = null

  await streamChatManaged(
    config,
    messages,
    {
      onToken: (token) => {
        result += token
      },
      onDone: () => {},
      onError: (err) => {
        streamError = err
      },
    },
    signal,
    undefined,
    { source: "StorySimAgentDecision" },
  )

  if (streamError) throw streamError
  return result
}

function buildAgentPromptLines(agent: NovelAgent, includeReactTools: boolean): string {
  const personalityLine =
    agent.personality.length > 0
      ? `你的性格关键词：${agent.personality.join("、")}`
      : ""
  const styleLine = agent.speakingStyle
    ? `你的说话风格：${agent.speakingStyle}`
    : ""
  const reactToolSection = includeReactTools
    ? [
        "【可用工具】",
        "你可以使用以下工具来帮助你做出决策：",
        "- recall：回忆历史上你亲眼所见的事件",
        "- observe：观察当前轮次其他角色的公开行为",
        "- inquire：向另一个角色提出问题（对方下一轮可见）",
        "- introspect：审视自己的内心状态（情绪、目标、性格等）",
        "",
        "【决策流程】",
        "1. 你可以先使用工具收集信息（回忆、观察、提问、内省）",
        "2. 收集足够信息后，输出你的最终行为决策",
        "",
      ]
    : []
  const outputFormatHeader = includeReactTools
    ? "【输出格式】当你决定好最终行为后，必须输出一个严格的JSON对象，不要输出任何其他文字，不要使用markdown代码块："
    : "【输出格式】你必须输出一个严格的JSON对象，不要输出任何其他文字，不要使用markdown代码块："

  return [
    `你正在扮演小说中的真实角色「${agent.name}」。你不是AI助手，你就是这个角色本人。`,
    "",
    "【核心原则 - 必须严格遵守】",
    "1. 你是小说中的真实角色，只能基于你知道的信息行动，绝不能使用你不知道的信息。",
    "2. 绝对禁止全知视角：你不知道其他角色的内心想法，不知道没有发生在你面前的事情，不知道剧情走向。",
    "3. 严格遵循你的性格特征、说话风格和行为逻辑，不要跳出角色。",
    "4. 你的每个行为都应该有合理的动机，符合角色设定。",
    "",
    personalityLine,
    styleLine,
    "",
    ...reactToolSection,
    "【行为类型说明】你只能选择以下一种行为类型：",
    "- evaluate：评价某人或某事，表达你的看法和判断",
    "- pushPlot：主动采取推动剧情发展的关键行动",
    "- observe：观察周围环境、人物或事态（不改变现状，只是获取信息）",
    "- react：对其他角色刚做出的行为做出即时反应",
    "- speak：与其他角色对话（说出台词）",
    "- ally：寻求结盟、合作、示好",
    "- confront：对抗、质疑、挑衅",
    "- conceal：隐瞒信息、假装不知道、掩饰真实想法",
    "- investigate：调查、探索、打听消息",
    "",
    outputFormatHeader,
    "{",
    '  "type": "行为类型(从上面列表选一个)",',
    '  "content": "行为的具体内容/说的话/内心想法",',
    '  "target": "目标角色名（可选，没有目标就不填）",',
    '  "visibility": "all(所有人可见) 或 target_only(仅目标可见) 或 self(仅自己可见/内心活动)",',
    '  "motivation": "你为什么做出这个行为的内心动机",',
    '  "plot_push": "这个行为如何推动剧情向节点目标发展"',
    "}",
    "",
    "【可见性规则】",
    "- 公开的言行(speak/ally/confront/pushPlot的公开部分)用 all",
    "- 私下对话(speak带target)用 target_only",
    "- 内心想法(evaluate/observe的心理活动/conceal)用 self",
    "",
    "只输出JSON对象，不要输出任何其他文字。",
  ]
    .filter((line) => line !== null && line !== undefined)
    .join("\n")
}

/** 构建常规 Agent 决策系统提示词。 */
export function buildSystemPrompt(agent: NovelAgent): string {
  return buildAgentPromptLines(agent, false)
}

function buildReactSystemPrompt(agent: NovelAgent): string {
  return buildAgentPromptLines(agent, true)
}

function buildUserMessage(
  context: string,
  node: StoryNode,
  agentName: string,
  injectionEvent?: string,
  modeHint?: string,
  withReactHint = false,
): string {
  const parts: string[] = [context]
  if (modeHint) {
    parts.push("")
    parts.push("【行为倾向】")
    parts.push(modeHint)
  }
  if (injectionEvent) {
    parts.push("")
    parts.push("【突发事件】")
    parts.push(injectionEvent)
  }
  parts.push("")
  parts.push(
    withReactHint
      ? `当前是节点「${node.title}」，节点目标是：${node.goal}。请根据以上信息，以「${agentName}」的视角决定你接下来要做的一个行为。你可以先使用工具收集信息，然后输出最终的JSON行为决策。`
      : `当前是节点「${node.title}」，节点目标是：${node.goal}。请根据以上信息，以「${agentName}」的视角决定你接下来要做的一个行为，并严格按JSON格式输出。`,
  )
  return parts.join("\n")
}

function extractJson(text: string): string | null {
  const trimmed = text.trim()

  // 直接解析
  try {
    JSON.parse(trimmed)
    return trimmed
  } catch (err) {
    logger.warn("simulation-agent-decision", "direct JSON parse failed, trying code block extraction", {
      error: toErrorMessage(err),
    })
  }

  // 从 markdown 代码块中提取
  const codeBlockMatch = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed)
  if (codeBlockMatch) {
    const candidate = codeBlockMatch[1].trim()
    try {
      JSON.parse(candidate)
      return candidate
    } catch (err) {
      logger.warn("simulation-agent-decision", "code block JSON parse failed, trying object scan", {
        error: toErrorMessage(err),
      })
    }
  }

  // 从文本中查找第一个 JSON 对象
  const objMatch = /\{[\s\S]*\}/.exec(trimmed)
  if (objMatch) {
    const candidate = objMatch[0]
    try {
      JSON.parse(candidate)
      return candidate
    } catch (err) {
      logger.warn("simulation-agent-decision", "extracted JSON object parse failed, fallback null", {
        error: toErrorMessage(err),
      })
    }
  }

  return null
}

const VALID_ACTION_TYPES: AgentActionType[] = [
  "evaluate",
  "pushPlot",
  "observe",
  "react",
  "speak",
  "ally",
  "confront",
  "conceal",
  "investigate",
]

function isValidActionType(t: string): t is AgentActionType {
  return (VALID_ACTION_TYPES as string[]).includes(t)
}

function isValidVisibility(v: string): v is ActionVisibility {
  return v === "all" || v === "target_only" || v === "self"
}

/** 解析 LLM 输出为结构化行为（失败时降级为 observe）。 */
export function parseAgentAction(raw: string): ParsedAction {
  const fallback: ParsedAction = {
    action: {
      type: "observe",
      content: raw.trim().slice(0, 200) || "沉默地观察周围",
      visibility: "self",
    },
    motivation: "",
    plotPush: "",
    visibility: "self",
  }

  const jsonText = extractJson(raw)
  if (!jsonText) {
    return fallback
  }

  try {
    const data = JSON.parse(jsonText) as Record<string, unknown>
    const typeRaw = String(data.type ?? "observe").toLowerCase()
    const type: AgentActionType = isValidActionType(typeRaw)
      ? typeRaw
      : "observe"
    const content = String(data.content ?? "").trim() || fallback.action.content
    const target =
      data.target !== undefined && data.target !== null && data.target !== ""
        ? String(data.target)
        : undefined
    const visRaw = String(data.visibility ?? "all").toLowerCase()
    const visibility: ActionVisibility = isValidVisibility(visRaw)
      ? visRaw
      : type === "speak" && target
        ? "target_only"
        : type === "evaluate" || type === "observe" || type === "conceal"
          ? "self"
          : "all"
    const motivation = String(data.motivation ?? "").trim()
    const plotPush = String(data.plot_push ?? "").trim()

    // 根据行为类型推断默认可见性（LLM未明确指定时）
    let finalVisibility = visibility
    if (!data.visibility) {
      if (type === "evaluate" || type === "observe" || type === "conceal") {
        finalVisibility = "self"
      } else if ((type === "speak" || type === "ally" || type === "confront") && target) {
        finalVisibility = "target_only"
      } else {
        finalVisibility = "all"
      }
    }

    return {
      action: {
        type,
        content,
        target,
        visibility: finalVisibility,
        motivation: motivation || undefined,
        plot_push: plotPush || undefined,
      },
      motivation,
      plotPush,
      visibility: finalVisibility,
    }
  } catch (err) {
    logger.warn("simulation-agent-decision", "agent decision JSON parse failed, returning fallback action", {
      error: toErrorMessage(err),
    })
    return fallback
  }
}

function buildFilteredAgentContext(
  agent: NovelAgent,
  node: StoryNode,
  state: SimulationState,
  extraction: ExtractionResult,
  recentEventDescs: string[],
  blackboard: SimulationBlackboard,
): string {
  // 1. 观察：筛选该 Agent 可见的时间线事件和传闻
  const visibleEvents = getBlackboardVisibleEvents(blackboard, agent.characterId, 10)
  const visibleRumors = getBlackboardVisibleRumors(blackboard, agent.characterId, 5)
  // 2. 构建上下文（基于认知边界）：recentEventDescs 是全局数组（resume 预载/随机事件/实时决策
  // 三类来源混排），必须按黑板可见性过滤，严禁把其他角色 visibility === "self" 或非本人的
  // "target_only" 事件原文泄进当前 Prompt。
  const visibleEventIds = new Set(visibleEvents.map((e) => e.id))
  const filteredRecentDescs = filterRecentDescsForAgent(recentEventDescs, state, visibleEventIds, agent.characterId)
  return buildAgentContext(
    agent,
    node,
    filteredRecentDescs.slice(-8),
    extraction.worldRules,
    visibleEvents,
    visibleRumors,
    new Map(Array.from(state.activeAgents.values()).map((a) => [a.characterId, a.name])),
  )
}

function commitParsedDecision(
  rawText: string,
  agent: NovelAgent,
  node: StoryNode,
  state: SimulationState,
): AgentDecisionOutcome {
  const parsed = parseAgentAction(rawText)
  const target = resolveTarget(parsed.action.target, state.activeAgents)
  const tlEvent = createTimelineEvent(
    agent,
    parsed,
    target,
    state.currentRound,
    node.index,
    state.activeAgents,
  )
  for (const id of tlEvent.observableBy) {
    const observer = state.activeAgents.get(id)
    if (observer) {
      applyEventToMemory(observer, tlEvent)
    }
  }
  state.timelineEvents.push(tlEvent)
  const simEvent = timelineEventToSimulationEvent(
    tlEvent,
    agent,
    parsed,
    node,
    state.currentRound,
  )
  return { parsed, tlEvent, simEvent }
}

/** 单个 Agent 经普通单轮推理完成行为决策并写入状态。 */
export async function agentDecideAndAct(
  agent: NovelAgent,
  node: StoryNode,
  state: SimulationState,
  llmConfig: LlmConfig,
  extraction: ExtractionResult,
  recentEventDescs: string[],
  injectionEvent: string | undefined,
  blackboard: SimulationBlackboard,
  signal?: AbortSignal,
  modeHint?: string,
): Promise<AgentDecisionOutcome | null> {
  const context = buildFilteredAgentContext(agent, node, state, extraction, recentEventDescs, blackboard)
  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(agent) },
    {
      role: "user",
      content: buildUserMessage(context, node, agent.name, injectionEvent, modeHint, false),
    },
  ]

  const rawResponse = await collectStream(llmConfig, messages, signal)
  if (signal?.aborted) return null

  return commitParsedDecision(rawResponse, agent, node, state)
}

/** 单个 Agent 使用 AgentRunner 进行 ReAct 工具调用循环并产出行为决策。 */
export async function agentDecideAndActWithReact(
  agent: NovelAgent,
  node: StoryNode,
  state: SimulationState,
  llmConfig: LlmConfig,
  extraction: ExtractionResult,
  recentEventDescs: string[],
  injectionEvent: string | undefined,
  blackboard: SimulationBlackboard,
  signal?: AbortSignal,
  modeHint?: string,
): Promise<AgentDecisionOutcome | null> {
  const context = buildFilteredAgentContext(agent, node, state, extraction, recentEventDescs, blackboard)
  const userMessageText = buildUserMessage(context, node, agent.name, injectionEvent, modeHint, true)

  const registry = createSimAgentTools(agent, blackboard)
  const tools = registry.list()
  const systemPrompt = buildReactSystemPrompt(agent)

  const config: AgentConfig = {
    maxRounds: 3,
    tools,
    systemPrompt,
    llmConfig,
  }

  const messages: AgentMessage[] = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userMessageText },
  ]

  let finalText = ""
  const callbacks: AgentRunCallbacks = {
    onText: (chunk) => {
      finalText += chunk
    },
    onToolCall: () => {},
    onToolResult: () => {},
    onToolError: () => {},
    onDone: () => {},
    onError: (err) => {
      if (err instanceof ModelDoesNotSupportToolsError) {
        throw err
      }
    },
  }

  const runner = new AgentRunner()
  try {
    const record = await runner.run(config, registry, messages, callbacks, signal)
    if (signal?.aborted) return null
    if (record.finalText) {
      finalText = record.finalText
    }
  } catch (err) {
    if (err instanceof ModelDoesNotSupportToolsError) {
      throw err
    }
    if (!finalText) {
      throw err
    }
  }

  if (!finalText.trim()) {
    return null
  }

  return commitParsedDecision(finalText, agent, node, state)
}
