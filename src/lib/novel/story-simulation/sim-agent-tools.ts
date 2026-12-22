import { ToolRegistry } from "@/lib/agent/registry"
import type { Tool } from "@/lib/agent/types"
import {
  decideRumorTruth,
  findMatchingRumor,
  getBlackboardVisibleEvents,
  recordBlackboardEvent,
  spreadRumor,
  type SimulationBlackboard,
  verifyRumor,
} from "@/lib/novel/story-simulation/multi-agent-orchestrator"
import type { NovelAgent, TimelineEvent } from "@/lib/novel/story-simulation/types"
import { formatTimelineEvent } from "@/lib/novel/story-simulation/agent-profile-builder"

function formatEventsText(events: TimelineEvent[]): string {
  if (events.length === 0) {
    return "（暂无可见事件）"
  }
  return events.map((e) => `- ${formatTimelineEvent(e)}`).join("\n")
}

function buildIntrospectText(agent: NovelAgent, blackboard?: SimulationBlackboard): string {
  const lines: string[] = []

  lines.push("【内心审视】")
  lines.push(`当前目标：${agent.currentGoal}`)
  lines.push(`情绪状态：${agent.emotionalState}`)

  if (agent.personality.length > 0) {
    lines.push(`性格关键词：${agent.personality.join("、")}`)
  }
  if (agent.speakingStyle) {
    lines.push(`说话风格：${agent.speakingStyle}`)
  }

  if (agent.memory.sentiments.size > 0) {
    lines.push("")
    lines.push("【对他人的情感】")
    for (const [otherId, value] of agent.memory.sentiments.entries()) {
      if (otherId === agent.characterId) continue
      const otherName = blackboard?.allAgents.get(otherId)?.name
      lines.push(
        otherName && otherName !== otherId
          ? `- 角色[${otherName}]（${otherId}）：好感度 ${value}`
          : `- 角色[${otherId}]：好感度 ${value}`,
      )
    }
  }

  if (agent.memory.recentDecisions.length > 0) {
    lines.push("")
    lines.push("【最近的决策】")
    for (const d of agent.memory.recentDecisions.slice(-5)) {
      lines.push(`- ${d}`)
    }
  }

  if (agent.knowledgeScope.length > 0) {
    lines.push("")
    lines.push("【知道的信息】")
    lines.push(agent.knowledgeScope.join("；"))
  }

  return lines.join("\n")
}

function resolveAgentByName(
  targetName: string,
  blackboard: SimulationBlackboard,
): NovelAgent | undefined {
  const direct = blackboard.allAgents.get(targetName)
  if (direct) return direct
  for (const agent of blackboard.allAgents.values()) {
    if (agent.name === targetName || agent.characterId === targetName) {
      return agent
    }
  }
  return undefined
}

let inquireEventCounter = 0
function nextInquireEventId(): string {
  inquireEventCounter++
  return `inquire_${Date.now()}_${inquireEventCounter}`
}

function clampRecallLimit(raw: unknown): number {
  const numeric = typeof raw === "number" && Number.isFinite(raw) ? Math.floor(raw) : 20
  return Math.min(50, Math.max(1, numeric))
}

function getCurrentSimulationRound(blackboard: SimulationBlackboard): number {
  return blackboard.roundPlans.length > 0
    ? blackboard.roundPlans[blackboard.roundPlans.length - 1].round
    : 0
}

function collectCurrentRoundPublicEvents(
  blackboard: SimulationBlackboard,
  excludeActorId: string,
): TimelineEvent[] {
  const currentRound = getCurrentSimulationRound(blackboard)
  // publicEvents 按轮次追加，倒序尾扫遇到更早轮次即短路，避免全量过滤。
  const currentRoundEvents: TimelineEvent[] = []
  for (let i = blackboard.publicEvents.length - 1; i >= 0; i -= 1) {
    const event = blackboard.publicEvents[i]
    if (event.round < currentRound) break
    if (event.round === currentRound && event.actorId !== excludeActorId) {
      currentRoundEvents.push(event)
    }
  }
  currentRoundEvents.reverse()
  return currentRoundEvents
}

function createInquireEvent(
  agent: NovelAgent,
  blackboard: SimulationBlackboard,
  targetId: string,
  targetDisplayName: string,
  question: string,
): TimelineEvent {
  return {
    id: nextInquireEventId(),
    round: getCurrentSimulationRound(blackboard),
    nodeIndex: 0,
    actorId: agent.characterId,
    actorName: agent.name,
    actionType: "speak",
    content: question,
    targetId,
    targetName: targetDisplayName,
    observableBy: [agent.characterId, targetId],
    impacts: [
      {
        characterId: targetId,
        type: "knowledge",
        detail: `${targetDisplayName}听到了${agent.name}的提问`,
      },
    ],
    timestamp: new Date().toISOString(),
  }
}

function createInquireTool(agent: NovelAgent, blackboard: SimulationBlackboard): Tool {
  return {
    name: "inquire",
    description: "向另一个角色提出问题，对方下一轮可以看到你的问题并可能回应。",
    category: "write",
    permission: "auto",
    parameters: {
      target: {
        type: "string",
        description: "目标角色的名字",
        required: true,
      },
      question: {
        type: "string",
        description: "你想问的问题内容",
        required: true,
      },
    },
    execute: async (params) => {
      const targetName = String(params.target ?? "")
      const question = String(params.question ?? "")
      if (!targetName || !question) {
        return "错误：必须指定 target 和 question 参数"
      }
      const target = resolveAgentByName(targetName, blackboard)
      const targetId = target?.characterId ?? targetName
      const targetDisplayName = target?.name ?? targetName

      const event = createInquireEvent(agent, blackboard, targetId, targetDisplayName, question)
      recordBlackboardEvent(blackboard, event)
      return `已向 ${targetDisplayName} 提出问题：${question}`
    },
  }
}

function createInvestigateTool(agent: NovelAgent, blackboard: SimulationBlackboard): Tool {
  return {
    name: "investigate",
    description: "调查验证你听到的某条传闻的真伪。传入传闻的内容描述。",
    category: "write",
    permission: "auto",
    parameters: {
      rumorDescription: {
        type: "string",
        description: "传闻的内容描述",
        required: true,
      },
    },
    execute: async (params) => {
      const rumorDescription = String(params.rumorDescription ?? "")
      if (!rumorDescription) {
        return "错误：必须指定 rumorDescription 参数"
      }
      const matchedRumor = findMatchingRumor(blackboard, agent.characterId, rumorDescription)
      if (!matchedRumor) {
        return "未找到匹配的传闻，请确认你描述的传闻内容是否准确。"
      }
      const result = decideRumorTruth(matchedRumor.distortion)
      return verifyRumor(blackboard, agent.characterId, matchedRumor.id, result)
    },
  }
}

function createSpreadRumorTool(agent: NovelAgent, blackboard: SimulationBlackboard): Tool {
  return {
    name: "spread_rumor",
    description: "把一条你知道的传闻告诉另一个角色。可以加上你自己的描述和评价。注意选择你信任的角色来传播。",
    category: "write",
    permission: "auto",
    parameters: {
      rumorId: {
        type: "string",
        description: "要传播的传闻 ID",
        required: true,
      },
      targetAgentId: {
        type: "string",
        description: "告诉谁（角色 ID）",
        required: true,
      },
      message: {
        type: "string",
        description: "你说的内容（对传闻的描述、补充或评价）",
        required: true,
      },
    },
    execute: async (params) => {
      const rumorId = String(params.rumorId ?? "")
      const targetAgentId = String(params.targetAgentId ?? "")
      const message = String(params.message ?? "")
      if (!rumorId || !targetAgentId) {
        return "错误：必须指定 rumorId 和 targetAgentId 参数"
      }
      const result = spreadRumor(blackboard, rumorId, agent.characterId, targetAgentId, message)
      if (!result.newRumor) {
        return "传播失败，找不到传闻或目标角色"
      }
      const newDistortion = Math.round(result.newRumor.distortion * 100) / 100
      if (result.targetBelieved) {
        return `传播成功！新传闻 ID：${result.newRumor.id}，目标角色相信了这条传闻。新失真度：${newDistortion}`
      } else {
        return `传播成功！新传闻 ID：${result.newRumor.id}，目标角色对这条传闻持怀疑态度，没有完全相信。新失真度：${newDistortion}`
      }
    },
  }
}

export function createSimAgentTools(
  agent: NovelAgent,
  blackboard: SimulationBlackboard,
): ToolRegistry {
  const registry = new ToolRegistry()

  const recallTool: Tool = {
    name: "recall",
    description: "回忆历史上你亲眼所见的事件，帮助理解当前局势。",
    category: "read",
    parameters: {
      limit: {
        type: "integer",
        description: "最多回忆多少条事件（默认20条）",
        required: false,
      },
    },
    execute: async (params) => {
      const limit = clampRecallLimit(params.limit)
      const events = getBlackboardVisibleEvents(blackboard, agent.characterId, limit)
      return formatEventsText(events)
    },
  }

  const observeTool: Tool = {
    name: "observe",
    description: "观察当前轮次其他角色的公开行为和言论。",
    category: "read",
    parameters: {},
    execute: async () => formatEventsText(collectCurrentRoundPublicEvents(blackboard, agent.characterId)),
  }

  const introspectTool: Tool = {
    name: "introspect",
    description: "审视自己的内心状态：情绪、目标、性格、说话风格、对他人的情感等。",
    category: "read",
    parameters: {},
    execute: async () => {
      return buildIntrospectText(agent, blackboard)
    },
  }

  registry.register(recallTool)
  registry.register(observeTool)
  registry.register(createInquireTool(agent, blackboard))
  registry.register(introspectTool)
  registry.register(createInvestigateTool(agent, blackboard))
  registry.register(createSpreadRumorTool(agent, blackboard))

  return registry
}
