import type { ChatMessage } from "@/lib/llm-client"
import type { LlmConfig } from "@/types/app-config"
import { cosineSimilarity, embed } from "@/lib/embedding-client"
import { buildAgentContext } from "@/lib/novel/story-simulation/agent-profile-builder"
import { ModelDoesNotSupportToolsError } from "@/lib/agent/runner"
import {
  createBlackboardDebugTrace,
  getBlackboardVisibleEvents,
  getBlackboardVisibleRumors,
  planMultiAgentRound,
  recordBlackboardEvent,
  recordRumorEvent,
  selectNodeAgentCandidates,
  type MultiAgentRoundPlan,
  type SimulationBlackboard,
} from "@/lib/novel/story-simulation/multi-agent-orchestrator"
import { directorEvaluate, shouldInjectEvent } from "./director-agent"
import {
  applyEventToMemory,
  createTimelineEvent,
  filterRecentDescsForAgent,
  formatActionDescription,
  timelineEventToSimulationEvent,
} from "./simulation-event-pipeline"
import { pickStagedEvent, type StagedEventPool } from "./event-pool-generator"
import type {
  ExtractionResult,
  ModeConfig,
  NovelAgent,
  RumorEvent,
  SimulationDebugTrace,
  SimulationEvent,
  SimulationInput,
  SimulationState,
  StoryFramework,
  StoryNode,
  TimelineEvent,
} from "@/lib/novel/story-simulation/types"
import { toErrorMessage } from "@/lib/utils"
import {
  agentDecideAndAct,
  agentDecideAndActWithReact,
  buildSystemPrompt,
  collectStream,
  parseAgentAction,
  resolveSimulationInitContext,
  type AgentDecisionOutcome,
} from "./simulation-agent-decision"

export { agentDecideAndActWithReact } from "./simulation-agent-decision"

// ── 对外接口 ──

/** 引擎上报：一次推演运行的遥测摘要（engine → status.json 上报载荷，view 侧接 appendStageMetric）。 */
export interface SimulationTelemetry {
  rounds: number
  eventCount: number
  timelineEventCount: number
  degraded: boolean
  aborted: boolean
  latencyMs: number
  timestamp: string
}

export interface SimulationCallbacks {
  onEvent: (event: SimulationEvent) => void
  onProgress: (progress: number, label: string) => void
  onComplete: (events: SimulationEvent[]) => void
  onError: (error: Error) => void
  /** 推演遥测上报回调：正常完成/降级/中止均触发一次，view 侧直写 stage_metrics */
  onTelemetry?: (telemetry: SimulationTelemetry) => void
  /** 新引擎时间线事件回调 */
  onTimelineEvent?: (event: TimelineEvent) => void
  /** 推演过程观察回调：用于 UI 展示 Agent 调度和 blackboard 状态 */
  onDebugTrace?: (trace: SimulationDebugTrace) => void
  /** 连续 Agent 决策失败达到阈值时回调一次（锁存，不重复触发） */
  onDegraded?: (info: { consecutiveFailures: number; lastError?: string }) => void
}

// ── 常量 ──

const REACT_CHAIN_LIMIT = 2
/** 连续 Agent 决策失败达到该次数后，将本次推演标记为 degraded（不中止） */
export const DEGRADED_CONSECUTIVE_FAILURE_THRESHOLD = 3

function timelineEventToResumeSimulationEvent(
  event: TimelineEvent,
  framework: StoryFramework,
): SimulationEvent {
  const node = framework.nodes.find((item) => item.index === event.nodeIndex)
  return {
    type: "info",
    node,
    timestamp: event.timestamp,
    message: `[已保存] 节点${event.nodeIndex + 1} 第${event.round + 1}轮 ${event.actorName}：${event.content}`,
    timelineEvent: event,
  }
}

// ── 内部辅助：随机事件与节点目标检查 ──

const RANDOM_EVENTS = [
  "一阵异样的风声掠过，似乎预示着某种变故即将到来。",
  "远处传来模糊的响动，所有角色都感到了一丝不安。",
  "天色骤变，云层翻涌，仿佛有什么大事正在酝酿。",
  "一个不起眼的线索被发现，可能改变所有人的判断。",
  "时间流逝比预想的更快，紧迫感在角色间蔓延。",
  "一个意外来客出现在众人视野中。",
  "一段被遗忘的记忆突然浮现，影响着某个角色的判断。",
  "环境的微妙变化让角色们重新审视当前局势。",
]

/** 生成随机或分阶段剧情事件（无池命中时回退预置文本）。 */
export function generateRandomEvent(
  dynamicPool?: string[] | StagedEventPool,
  usedIndices?: Set<number> | Set<string>,
  nodeIndex?: number,
  totalNodes?: number,
): { event: SimulationEvent | null; usedIndex?: number; usedEventId?: string } {
  let eventText: string
  let usedIndex: number | undefined
  let usedEventId: string | undefined

  if (dynamicPool) {
    const isStagedPool =
      typeof dynamicPool === "object" &&
      dynamicPool !== null &&
      "byStage" in dynamicPool &&
      "all" in dynamicPool

    if (isStagedPool && nodeIndex !== undefined && totalNodes !== undefined) {
      const stagedPool = dynamicPool as StagedEventPool
      const usedIds = (usedIndices as Set<string>) || new Set<string>()
      const picked = pickStagedEvent(stagedPool, usedIds, nodeIndex, totalNodes)

      if (picked) {
        eventText = picked.text
        usedEventId = picked.id
      } else {
        const idx = Math.floor(Math.random() * RANDOM_EVENTS.length)
        eventText = RANDOM_EVENTS[idx]
      }
    } else {
      const poolArray = isStagedPool
        ? (dynamicPool as StagedEventPool).all.map((e) => e.text)
        : (dynamicPool as string[])

      if (poolArray.length > 0) {
        const availableIndices: number[] = []
        const usedNumSet = usedIndices as Set<number> | undefined
        for (let i = 0; i < poolArray.length; i++) {
          if (!usedNumSet || !usedNumSet.has(i)) {
            availableIndices.push(i)
          }
        }

        if (availableIndices.length > 0) {
          const randomIdx = Math.floor(Math.random() * availableIndices.length)
          const poolIdx = availableIndices[randomIdx]
          eventText = poolArray[poolIdx]
          usedIndex = poolIdx
        } else {
          const idx = Math.floor(Math.random() * RANDOM_EVENTS.length)
          eventText = RANDOM_EVENTS[idx]
        }
      } else {
        const idx = Math.floor(Math.random() * RANDOM_EVENTS.length)
        eventText = RANDOM_EVENTS[idx]
      }
    }
  } else {
    const idx = Math.floor(Math.random() * RANDOM_EVENTS.length)
    eventText = RANDOM_EVENTS[idx]
  }

  return {
    event: {
      type: "info",
      timestamp: new Date().toISOString(),
      message: `【随机事件】${eventText}`,
    },
    usedIndex,
    usedEventId,
  }
}

/** 启发式判定剧情节点目标是否已达成。 */
export function isNodeGoalReached(
  _node: StoryNode,
  nodeTimelineEvents: TimelineEvent[],
  maxRounds: number,
  currentRound: number,
): boolean {
  // 达到最大轮次
  if (currentRound >= maxRounds - 1) {
    return true
  }
  // 启发式：产生了 pushPlot 类型的关键事件（剧情推动行为）
  const pushPlotCount = nodeTimelineEvents.filter(
    (e) => e.actionType === "pushPlot",
  ).length
  if (pushPlotCount >= 2) {
    return true
  }
  // 启发式：节点内事件数足够多（>=6个事件表示有足够互动）
  if (nodeTimelineEvents.length >= 6) {
    return true
  }
  return false
}

const EMBEDDING_SIMILARITY_THRESHOLD = 0.75

/** 结合预期结果嵌入相似度判定节点目标达成（失败时回退启发式）。 */
export async function isNodeGoalReachedWithEmbedding(
  node: StoryNode,
  nodeTimelineEvents: TimelineEvent[],
  maxRounds: number,
  currentRound: number,
  llmConfig: LlmConfig,
): Promise<boolean> {
  if (currentRound >= maxRounds - 1) {
    return true
  }

  const expectedOutcome = node.expectedOutcome?.trim()
  if (!expectedOutcome) {
    return isNodeGoalReached(node, nodeTimelineEvents, maxRounds, currentRound)
  }

  if (nodeTimelineEvents.length === 0) {
    return false
  }

  try {
    const eventsText = nodeTimelineEvents
      .map((e) => `${e.actorName}：${e.content}`)
      .join("\n")

    const expectedEmbedding = await embed(expectedOutcome, llmConfig)
    const eventsEmbedding = await embed(eventsText, llmConfig)

    const similarity = cosineSimilarity(expectedEmbedding, eventsEmbedding)
    return similarity >= EMBEDDING_SIMILARITY_THRESHOLD
  } catch (err) {
    console.warn("[simulation] embedding 判定失败，降级为启发式判定：", err)
    return isNodeGoalReached(node, nodeTimelineEvents, maxRounds, currentRound)
  }
}

// ── 内部辅助：从事件衍生传闻 ──

let rumorCounter = 0
function nextRumorId(): string {
  rumorCounter++
  return `rumor_${Date.now()}_${rumorCounter}`
}

function maybeDeriveRumor(
  event: TimelineEvent,
  blackboard: SimulationBlackboard,
  activeAgentIds: string[],
  random: () => number = Math.random,
): RumorEvent | null {
  const totalActive = activeAgentIds.length
  /* v8 ignore next -- 台账 simulation-engine.ts L523：两处调用点（L1120 决策成功后 / L1396 react 分支）都在某个 agent 成功产出事件之后，该 agent 必来自 state.activeAgents，且该 Map 只在节点开始时整体重建（L964）、回合内无删除路径，故 activeAgentIds 长度恒 ≥ 1 */
  if (totalActive === 0) return null

  if (event.observableBy.length >= totalActive) {
    return null
  }

  if (random() >= 0.2) {
    return null
  }

  const actorId = event.actorId
  const targetId = event.targetId
  const excludedIds = new Set<string>()
  if (actorId) excludedIds.add(actorId)
  if (targetId) excludedIds.add(targetId)
  for (const id of event.observableBy) {
    excludedIds.add(id)
  }

  const eligibleAgents = activeAgentIds.filter((id) => !excludedIds.has(id))
  if (eligibleAgents.length === 0) return null

  const minCount = Math.min(2, eligibleAgents.length)
  const maxCount = Math.min(4, eligibleAgents.length)
  const count = Math.floor(random() * (maxCount - minCount + 1)) + minCount

  const shuffled = [...eligibleAgents]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1))
    const tmp = shuffled[i]
    shuffled[i] = shuffled[j]
    shuffled[j] = tmp
  }
  const observableBy = shuffled.slice(0, count)

  const distortion = 0.3 + random() * 0.4

  const rumor: RumorEvent = {
    id: nextRumorId(),
    round: event.round,
    nodeIndex: event.nodeIndex,
    sourceId: actorId ?? null,
    content: `据说${event.content}`,
    distortion,
    observableBy,
    believedBy: [],
    verifiedBy: [],
    timestamp: new Date().toISOString(),
    generation: 0,
  }

  recordRumorEvent(blackboard, rumor)
  return rumor
}

interface SimulationFailureTracker {
  consecutiveFailures: number
  degraded: boolean
}

interface RoundAgentDecisionContext {
  currentAgent: NovelAgent
  node: StoryNode
  state: SimulationState
  llmConfig: LlmConfig
  extraction: ExtractionResult
  recentEventDescs: string[]
  injectionEvent: string | undefined
  blackboard: SimulationBlackboard
  modeHint: string | undefined
  events: SimulationEvent[]
  callbacks: SimulationCallbacks
  failureTracker: SimulationFailureTracker
  signal: AbortSignal | undefined
}

async function decideSingleAgentInRound(ctx: RoundAgentDecisionContext): Promise<{
  outcome: AgentDecisionOutcome | null
  aborted: boolean
}> {
  const {
    currentAgent, node, state, llmConfig, extraction, recentEventDescs,
    injectionEvent, blackboard, modeHint, events, callbacks, failureTracker, signal,
  } = ctx
  let result: AgentDecisionOutcome | null = null
  try {
    try {
      result = await agentDecideAndActWithReact(
        currentAgent, node, state, llmConfig, extraction, recentEventDescs,
        injectionEvent, blackboard, signal, modeHint,
      )
    } catch (reactErr) {
      if (reactErr instanceof ModelDoesNotSupportToolsError) {
        console.warn(`[simulation] Agent ${currentAgent.name} ReAct 路径不支持工具调用，降级为普通路径`)
        result = await agentDecideAndAct(
          currentAgent, node, state, llmConfig, extraction, recentEventDescs,
          injectionEvent, blackboard, signal, modeHint,
        )
      } else {
        throw reactErr
      }
    }
  } catch (agentErr) {
    if (signal?.aborted || (agentErr instanceof Error && agentErr.name === "AbortError")) {
      return { outcome: null, aborted: true }
    }
    failureTracker.consecutiveFailures += 1
    if (!failureTracker.degraded && failureTracker.consecutiveFailures >= DEGRADED_CONSECUTIVE_FAILURE_THRESHOLD) {
      failureTracker.degraded = true
      callbacks.onDegraded?.({
        consecutiveFailures: failureTracker.consecutiveFailures,
        lastError: toErrorMessage(agentErr),
      })
      const degradedEvent: SimulationEvent = {
        type: "info",
        timestamp: new Date().toISOString(),
        message: `推演降级：连续 ${DEGRADED_CONSECUTIVE_FAILURE_THRESHOLD} 次 Agent 决策失败（可能为离线或 API 错误），后续结果可能仅含系统事件`,
      }
      events.push(degradedEvent)
      callbacks.onEvent(degradedEvent)
    }
    console.warn(`[simulation] Agent ${currentAgent.name} 决策失败，跳过本轮：`, agentErr)
    const warnEvent: SimulationEvent = {
      type: "info",
      timestamp: new Date().toISOString(),
      message: `${currentAgent.name} 本轮无行动（API错误），继续推演`,
    }
    events.push(warnEvent)
    callbacks.onEvent(warnEvent)
    return { outcome: null, aborted: false }
  }

  if (!result) {
    return { outcome: null, aborted: Boolean(signal?.aborted) }
  }
  return { outcome: result, aborted: false }
}

async function recordAgentDecisionAndReaction(params: {
  outcome: AgentDecisionOutcome
  currentAgent: NovelAgent
  node: StoryNode
  round: number
  nodeAgentList: NovelAgent[]
  roundPlan: MultiAgentRoundPlan
  state: SimulationState
  llmConfig: LlmConfig
  extraction: ExtractionResult
  recentEventDescs: string[]
  events: SimulationEvent[]
  callbacks: SimulationCallbacks
  nodeTimelineEvents: TimelineEvent[]
  blackboard: SimulationBlackboard
  failureTracker: SimulationFailureTracker
  signal: AbortSignal | undefined
}): Promise<boolean> {
  const {
    outcome, currentAgent, node, round, nodeAgentList, roundPlan, state, llmConfig,
    extraction, recentEventDescs, events, callbacks, nodeTimelineEvents, blackboard, failureTracker, signal,
  } = params
  // 决策成功：清零连续失败计数（恢复路径）
  failureTracker.consecutiveFailures = 0

  const { parsed, tlEvent, simEvent } = outcome
  events.push(simEvent)
  recordBlackboardEvent(blackboard, tlEvent)
  maybeDeriveRumor(tlEvent, blackboard, Array.from(state.activeAgents.keys()))
  callbacks.onEvent(simEvent)
  callbacks.onTimelineEvent?.(tlEvent)
  callbacks.onDebugTrace?.(
    createBlackboardDebugTrace(blackboard, {
      type: "event-recorded",
      node,
      round,
      candidateAgents: nodeAgentList,
      plan: roundPlan,
      latestEvent: tlEvent,
    }),
  )
  recentEventDescs.push(formatActionDescription(parsed.action, currentAgent.name))
  nodeTimelineEvents.push(tlEvent)

  // d. 如果行为有目标且目标是可见的，触发目标的 react（反应链，限制深度）
  if (tlEvent.targetId && parsed.action.type !== "react" && parsed.visibility !== "self") {
    const targetAgent = state.activeAgents.get(tlEvent.targetId)
    if (targetAgent && REACT_CHAIN_LIMIT > 0) {
      await triggerReaction(
        targetAgent, currentAgent, tlEvent, node, state, llmConfig, extraction,
        recentEventDescs, events, callbacks, nodeTimelineEvents, blackboard, signal,
      )
      if (signal?.aborted) {
        return true
      }
    }
  }
  return false
}

function maybeTriggerRoundRandomEvent(params: {
  modeConfig: ModeConfig
  stagedPool: StagedEventPool | undefined
  usedEventIds: Set<string> | undefined
  state: SimulationState
  node: StoryNode
  totalNodes: number
  round: number
  nodeAgentList: NovelAgent[]
  roundPlan: MultiAgentRoundPlan
  blackboard: SimulationBlackboard
  events: SimulationEvent[]
  callbacks: SimulationCallbacks
  nodeTimelineEvents: TimelineEvent[]
  recentEventDescs: string[]
}): void {
  const {
    modeConfig, stagedPool, usedEventIds, state, node, totalNodes, round,
    nodeAgentList, roundPlan, blackboard, events, callbacks, nodeTimelineEvents, recentEventDescs,
  } = params
  if (!(modeConfig.randomEventChance > 0 && Math.random() < modeConfig.randomEventChance)) {
    return
  }
  const { event: randomEvent, usedIndex, usedEventId } = generateRandomEvent(
    stagedPool ?? state.dynamicEventPool,
    usedEventIds ?? state.usedEventIndices,
    node.index,
    totalNodes,
  )
  if (!randomEvent) return

  if (usedEventId !== undefined && usedEventIds) {
    usedEventIds.add(usedEventId)
  }
  if (usedIndex !== undefined && state.usedEventIndices) {
    /* v8 ignore next -- 台账 simulation-engine.ts L1184-1185：分阶段池只产 usedEventId，usedIndex 恒 undefined */
    state.usedEventIndices.add(usedIndex)
  }
  events.push(randomEvent)
  callbacks.onEvent(randomEvent)
  const tlEvent: TimelineEvent = {
    id: `tl-rand-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    actorId: "system",
    actorName: "系统事件",
    actionType: "pushPlot",
    content: randomEvent.message || "",
    observableBy: Array.from(state.activeAgents.keys()),
    round,
    nodeIndex: node.index,
    timestamp: new Date().toISOString(),
    impacts: [],
    targetId: undefined,
    targetName: undefined,
  }
  state.timelineEvents.push(tlEvent)
  recordBlackboardEvent(blackboard, tlEvent)
  nodeTimelineEvents.push(tlEvent)
  callbacks.onTimelineEvent?.(tlEvent)
  callbacks.onDebugTrace?.(
    createBlackboardDebugTrace(blackboard, {
      type: "event-recorded",
      node,
      round,
      candidateAgents: nodeAgentList,
      plan: roundPlan,
      latestEvent: tlEvent,
    }),
  )
  recentEventDescs.push(`[系统事件] ${randomEvent.message}`)
}

async function runNodeRoundsPhase(params: {
  roundStart: number
  maxRounds: number
  node: StoryNode
  totalNodes: number
  nodeAgentList: NovelAgent[]
  nodeInjectionEvent: string | undefined
  state: SimulationState
  blackboard: SimulationBlackboard
  modeConfig: ModeConfig
  llmConfig: LlmConfig
  extraction: ExtractionResult
  stagedPool: StagedEventPool | undefined
  usedEventIds: Set<string> | undefined
  recentEventDescs: string[]
  nodeTimelineEvents: TimelineEvent[]
  events: SimulationEvent[]
  callbacks: SimulationCallbacks
  failureTracker: SimulationFailureTracker
  signal: AbortSignal | undefined
}): Promise<boolean> {
  const {
    roundStart, maxRounds, node, totalNodes, nodeAgentList, nodeInjectionEvent, state, blackboard,
    modeConfig, llmConfig, extraction, stagedPool, usedEventIds, recentEventDescs,
    nodeTimelineEvents, events, callbacks, failureTracker, signal,
  } = params
  let aborted = false
  for (let round = roundStart; round < maxRounds; round++) {
    if (signal?.aborted) {
      return true
    }
    state.currentRound = round

    const roundPlan = planMultiAgentRound({
      node,
      state,
      candidateAgents: nodeAgentList,
      modeConfig,
      round,
    })
    blackboard.roundPlans.push(roundPlan)
    callbacks.onDebugTrace?.(
      createBlackboardDebugTrace(blackboard, {
        type: "round-plan",
        node,
        round,
        candidateAgents: nodeAgentList,
        plan: roundPlan,
      }),
    )
    const roundAgentList = roundPlan.turns
      .map((turn) => state.activeAgents.get(turn.agentId))
      .filter((agent): agent is NovelAgent => !!agent)

    // a. 每个活跃 Agent 观察并决策
    for (const agent of roundAgentList) {
      if (signal?.aborted) {
        aborted = true
        break
      }
      const currentAgent = state.activeAgents.get(agent.characterId)
      /* v8 ignore next -- 台账 simulation-engine.ts L1035：roundAgentList 由 state.activeAgents.get(turn.agentId) 过滤 !!agent 得到，回合循环内无任何删除/重建 activeAgents 的路径（仅节点开始时 L964 整体重建），故再次 get 必命中 */
      if (!currentAgent) continue

      const decision = await decideSingleAgentInRound({
        currentAgent,
        node,
        state,
        llmConfig,
        extraction,
        recentEventDescs,
        injectionEvent: round === 0 ? nodeInjectionEvent : undefined,
        blackboard,
        modeHint: modeConfig.behaviorHint,
        events,
        callbacks,
        failureTracker,
        signal,
      })
      if (decision.aborted) {
        aborted = true
        break
      }
      if (!decision.outcome) continue

      const reactionAborted = await recordAgentDecisionAndReaction({
        outcome: decision.outcome,
        currentAgent,
        node,
        round,
        nodeAgentList,
        roundPlan,
        state,
        llmConfig,
        extraction,
        recentEventDescs,
        events,
        callbacks,
        nodeTimelineEvents,
        blackboard,
        failureTracker,
        signal,
      })
      if (reactionAborted) {
        aborted = true
        break
      }
    }

    if (aborted) break

    // e. 随机事件（根据模式概率触发）
    maybeTriggerRoundRandomEvent({
      modeConfig, stagedPool, usedEventIds, state, node, totalNodes, round,
      nodeAgentList, roundPlan, blackboard, events, callbacks, nodeTimelineEvents, recentEventDescs,
    })

    if (signal?.aborted) {
      return true
    }

    // f. 检查节点目标是否达成
    const goalReached = await isNodeGoalReachedWithEmbedding(
      node, nodeTimelineEvents, maxRounds, round, llmConfig,
    )
    if (goalReached) break
  }
  return aborted
}

function handleSimulationFatalError(
  err: unknown,
  events: SimulationEvent[],
  callbacks: SimulationCallbacks,
  emitTelemetry: (abortedFlag: boolean) => void,
  signal?: AbortSignal,
): SimulationEvent[] {
  const error = err instanceof Error ? err : new Error(String(err))
  // 如果是 abort 导致的错误，正常返回已收集事件
  if (signal?.aborted || error.name === "AbortError") {
    emitTelemetry(true)
    return events
  }
  // 其他致命错误才回调 onError 并抛出
  // ISS-20260709-050: 脱敏 — 控制台只记名与 message（完整 error 仍经 onError 透传调用方处理，不落盘）。
  console.error("[simulation] 仿真引擎致命错误：", error instanceof Error ? `${error.name}: ${error.message}` : toErrorMessage(error))
  callbacks.onError(error)
  // 如果已经收集了一些事件，仍然返回它们而非抛出，让上层能部分使用结果
  if (events.length > 0) {
    const errorEvent: SimulationEvent = {
      type: "info",
      timestamp: new Date().toISOString(),
      message: `推演过程中遇到错误：${error.message}，已返回已推演内容`,
    }
    events.push(errorEvent)
    callbacks.onEvent(errorEvent)
    emitTelemetry(false)
    callbacks.onComplete(events)
    return events
  }
  throw error
}

// ── 主入口：运行仿真（多智能体，基于认知边界） ──

/** 运行多智能体认知边界故事推演主流程。 */
export async function runSimulation(
  input: SimulationInput,
  extraction: ExtractionResult,
  callbacks: SimulationCallbacks,
  signal?: AbortSignal,
): Promise<SimulationEvent[]> {
  const events: SimulationEvent[] = []
  const simStart = Date.now()
  const { framework, llmConfig, injectionEvent, resume } = input
  const initCtx = resolveSimulationInitContext(input)
  const {
    modeConfig, totalNodes, maxRounds, resumeTimelineEvents,
    stagedPool, usedEventIds, state, blackboard, startNodeIndex, firstNodeStartRound,
  } = initCtx
  let aborted = false
  const failureTracker: SimulationFailureTracker = { consecutiveFailures: 0, degraded: false }

  /** 组装并上报本次推演遥测（成功/降级/中止统一出口）。 */
  const emitTelemetry = (abortedFlag: boolean): void => {
    callbacks.onTelemetry?.({
      rounds: state.currentRound,
      eventCount: events.length,
      timelineEventCount: state.timelineEvents.length,
      degraded: failureTracker.degraded,
      aborted: abortedFlag,
      latencyMs: Date.now() - simStart,
      timestamp: new Date().toISOString(),
    })
  }

  try {
    for (const event of resumeTimelineEvents) {
      callbacks.onTimelineEvent?.(event)
      events.push(timelineEventToResumeSimulationEvent(event, framework))
    }

    for (let ni = startNodeIndex; ni < totalNodes; ni++) {
      if (signal?.aborted) {
        aborted = true
        break
      }

      const node = framework.nodes[ni]
      const isResumingInsideNode = !!resume && ni === startNodeIndex && firstNodeStartRound > 0
      const nodeAgentList = selectNodeAgentCandidates(blackboard, node)

      const activeMap = new Map<string, NovelAgent>()
      for (const a of nodeAgentList) {
        activeMap.set(a.characterId, a)
      }
      state.activeAgents = activeMap
      blackboard.activeAgents = activeMap

      if (!isResumingInsideNode) {
        const startEvent: SimulationEvent = { type: "node-start", node, timestamp: new Date().toISOString() }
        events.push(startEvent)
        callbacks.onEvent(startEvent)
      }
      callbacks.onProgress(Math.round((ni / totalNodes) * 100), `开始节点 ${ni + 1}/${totalNodes}：${node.title}`)

      const directorInjection = state.nextNodeInjectionMap.get(node.index)
      const nodeInjectionEvent = directorInjection || (ni === 0 ? injectionEvent : undefined)
      const previousNodeEvents = resumeTimelineEvents.filter((event) => event.nodeIndex === node.index)
      const recentEventDescs = previousNodeEvents.map((event) => `[已保存] ${event.actorName}：${event.content}`)
      const nodeTimelineEvents: TimelineEvent[] = [...previousNodeEvents]

      const roundStart = ni === startNodeIndex ? firstNodeStartRound : 0
      aborted = await runNodeRoundsPhase({
        roundStart, maxRounds, node, totalNodes, nodeAgentList, nodeInjectionEvent, state, blackboard,
        modeConfig, llmConfig, extraction, stagedPool, usedEventIds, recentEventDescs,
        nodeTimelineEvents, events, callbacks, failureTracker, signal,
      })
      if (aborted) break

      // 导演 Agent 评估（仅在启用时）
      if (state.directorEnabled && ni < totalNodes - 1) {
        try {
          const directorEval = await directorEvaluate({
            node, nodeTimelineEvents, worldRules: extraction.worldRules, llmConfig, signal,
          })
          if (shouldInjectEvent(directorEval) && directorEval.injectEvent) {
            state.nextNodeInjectionMap.set(ni + 1, directorEval.injectEvent)
          }
        } catch (directorErr) {
          console.warn("[simulation] 导演 Agent 评估失败，继续推演：", directorErr)
        }
      }

      const completeEvent: SimulationEvent = { type: "node-complete", node, timestamp: new Date().toISOString() }
      events.push(completeEvent)
      callbacks.onEvent(completeEvent)
      callbacks.onProgress(Math.round(((ni + 1) / totalNodes) * 100), `完成节点 ${ni + 1}/${totalNodes}：${node.title}`)
    }

    emitTelemetry(Boolean(aborted || signal?.aborted))
    if (!aborted && !signal?.aborted) {
      callbacks.onComplete(events)
    }
    return events
  } catch (err) {
    return handleSimulationFatalError(err, events, callbacks, emitTelemetry, signal)
  }
}

// ── 内部辅助：触发目标 Agent 对事件的反应（react 行为） ──

async function triggerReaction(
  targetAgent: NovelAgent,
  actor: NovelAgent,
  triggerEvent: TimelineEvent,
  node: StoryNode,
  state: SimulationState,
  llmConfig: LlmConfig,
  extraction: ExtractionResult,
  recentEventDescs: string[],
  events: SimulationEvent[],
  callbacks: SimulationCallbacks,
  nodeTimelineEvents: TimelineEvent[],
  blackboard: SimulationBlackboard,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) return

  // 构建反应专用上下文：强调对刚才事件的反应
  const visibleEvents = getBlackboardVisibleEvents(
    blackboard,
    targetAgent.characterId,
    10,
  )
  const visibleRumors = getBlackboardVisibleRumors(
    blackboard,
    targetAgent.characterId,
    5,
  )

  const reactionNote = `\n\n【刚才发生的事情】\n${actor.name}刚刚对你做出了行为：[${triggerEvent.actionType}] ${triggerEvent.content}\n请你立即对此做出反应（react类型行为）。`

  const targetVisibleIds = new Set(visibleEvents.map((e) => e.id))
  const filteredForTarget = filterRecentDescsForAgent(recentEventDescs, state, targetVisibleIds, targetAgent.characterId)
  const baseContext = buildAgentContext(
    targetAgent,
    node,
    filteredForTarget.slice(-8),
    extraction.worldRules,
    visibleEvents,
    visibleRumors,
    new Map(Array.from(state.activeAgents.values()).map((a) => [a.characterId, a.name])),
  )

  const context = baseContext + reactionNote

  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(targetAgent) },
    {
      role: "user",
      content:
        context +
        `\n\n请以「${targetAgent.name}」的视角，对${actor.name}刚才的行为立即做出反应，输出JSON。`,
    },
  ]

  try {
    const rawResponse = await collectStream(llmConfig, messages, signal)
    if (signal?.aborted) return

    const parsed = parseAgentAction(rawResponse)
    // 强制行为类型为 react
    parsed.action.type = "react"
    parsed.action.target = actor.name

    const tlEvent = createTimelineEvent(
      targetAgent,
      parsed,
      actor,
      state.currentRound,
      node.index,
      state.activeAgents,
    )

    // 应用记忆
    for (const id of tlEvent.observableBy) {
      const observer = state.activeAgents.get(id)
      if (observer) {
        applyEventToMemory(observer, tlEvent)
      }
    }

    state.timelineEvents.push(tlEvent)
    recordBlackboardEvent(blackboard, tlEvent)
    maybeDeriveRumor(tlEvent, blackboard, Array.from(state.activeAgents.keys()))
    nodeTimelineEvents.push(tlEvent)
    callbacks.onDebugTrace?.(
      createBlackboardDebugTrace(blackboard, {
        type: "event-recorded",
        node,
        round: state.currentRound,
        latestEvent: tlEvent,
      }),
    )

    const simEvent = timelineEventToSimulationEvent(
      tlEvent,
      targetAgent,
      parsed,
      node,
      state.currentRound,
    )

    events.push(simEvent)
    callbacks.onEvent(simEvent)
    callbacks.onTimelineEvent?.(tlEvent)

    recentEventDescs.push(
      formatActionDescription(parsed.action, targetAgent.name),
    )
  } catch {
    // 反应失败不中断主流程
  }
}
