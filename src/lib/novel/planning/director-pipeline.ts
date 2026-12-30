/**
 * R-anwa-2 (26 审计落地): DirectorPipeline — 开书级导演阶段门.
 *
 * 架构需求参考（独立洁净室设计实现，未复制上游源码）：reference/AI-Novel-Writing-Assistant server/src/services/novel/
 * director/（三层架构：TaskDispatcher+DirectorTaskQueue lease/renew/complete/
 * fail、DirectorWorker 消费循环、phases/ 阶段级质量策略、recovery/ 恢复游标）。
 * 26 号审计 ds value 9 / hy3 value 7 全票 worth_absorbing：niko 仅有 outline
 * 级编排，无开书级「阶段推进 + 出口质量门」。
 *
 * 定位：确定性阶段状态机——把 ANWA 的 lease/worker/恢复收缩为纯函数阶段
 * 门（PhaseGate）：阶段序列固定、每阶段出口条件确定性校验、失败可重试、
 * 完成态不可逆。不引入后台队列/进程模型（桌面单用户场景不需要）。
 */

export const DIRECTOR_PHASES = [
  "idea", // 创意立意：书名/题材/核心冲突齐备
  "world", // 世界骨架：world-blueprint complete
  "character", // 角色账本：主角+对手齐备
  "outline", // 大纲：plot-framework 选型 + 分卷
  "chapters", // 章节：首章就绪
] as const

export type DirectorPhase = (typeof DIRECTOR_PHASES)[number]

export type PhaseStatus = "pending" | "running" | "done" | "failed"

export interface DirectorPipelineState {
  version: string
  currentPhase: DirectorPhase
  statuses: Record<DirectorPhase, PhaseStatus>
  /** failed 时的重试计数（按阶段）。 */
  retryCount: Partial<Record<DirectorPhase, number>>
  /** 最近一次失败原因（成功推进后清空；供面板展示与恢复游标）。 */
  lastError?: string
  lastUpdated: string
}

export function createDirectorPipeline(): DirectorPipelineState {
  const statuses = Object.fromEntries(DIRECTOR_PHASES.map((p) => [p, "pending"])) as Record<
    DirectorPhase,
    PhaseStatus
  >
  statuses.idea = "running"
  return {
    version: "1.0",
    currentPhase: "idea",
    statuses,
    retryCount: {},
    lastUpdated: new Date().toISOString(),
  }
}

import {
  resolveEffectivePipelineRecipe,
  type AuthorStyle,
  type PipelineRecipeV1,
  type ResolvedPipelineRecipe,
} from "../control-plane/pipeline-recipe"

export interface DirectorGatePolicy {
  readonly authorStyle?: AuthorStyle
  readonly requireAntagonistOnInit?: boolean
  readonly requireVolumesOnInit?: boolean
}

export type DirectorGatePolicyInput =
  | DirectorGatePolicy
  | PipelineRecipeV1
  | ResolvedPipelineRecipe
  | null
  | undefined

/**
 * #169 Slot 3：解析开书阶段门策略（缺省为传统 plotter + 需反派 + 需分卷，零行为变化）。
 */
export function resolveDirectorGatePolicy(
  policyOrRecipe?: DirectorGatePolicyInput,
): Required<DirectorGatePolicy> {
  if (!policyOrRecipe) {
    return { authorStyle: "plotter", requireAntagonistOnInit: true, requireVolumesOnInit: true }
  }
  const maybeRecipe =
    "genreProfile" in policyOrRecipe || "genreProfileId" in policyOrRecipe
      ? resolveEffectivePipelineRecipe(policyOrRecipe as PipelineRecipeV1 | ResolvedPipelineRecipe)
      : undefined
  const src: DirectorGatePolicy = maybeRecipe ? maybeRecipe.stages : (policyOrRecipe as DirectorGatePolicy)
  const authorStyle: AuthorStyle = src.authorStyle ?? "plotter"
  const requireAntagonistOnInit = src.requireAntagonistOnInit ?? true
  const requireVolumesOnInit =
    src.requireVolumesOnInit !== undefined
      ? src.requireVolumesOnInit
      : authorStyle !== "discovery"
  return { authorStyle, requireAntagonistOnInit, requireVolumesOnInit }
}

export interface PhaseGateInput {
  idea: { title: string; genre: string; coreConflict: string }
  worldComplete: boolean
  protagonistNamed: boolean
  antagonistNamed: boolean
  frameworkChosen: boolean
  volumesPlanned: boolean
  firstChapterReady: boolean
  /** #169 Slot 3：可选开书门控策略（也可经第 3 参数传入）。 */
  gatePolicy?: DirectorGatePolicyInput
}

function checkIdeaPhaseGate(input: PhaseGateInput, isDiscovery: boolean): string | null {
  if (!input.idea.title.trim()) return "书名缺失"
  if (!input.idea.genre.trim()) return "题材缺失"
  if (!isDiscovery && !input.idea.coreConflict.trim()) return "核心冲突缺失"
  return null
}

function checkOutlinePhaseGate(input: PhaseGateInput, policy: Required<DirectorGatePolicy>): string | null {
  if (policy.authorStyle !== "discovery" && !input.frameworkChosen) return "情节框架未选型"
  if (policy.requireVolumesOnInit && !input.volumesPlanned) return "分卷未规划"
  return null
}

/** 每阶段出口条件的确定性校验（ANWA phases/ 阶段质量策略的收缩态）。 */
export function phaseGateOutput(
  phase: DirectorPhase,
  input: PhaseGateInput,
  policyOrRecipe?: DirectorGatePolicyInput,
): string | null {
  const policy = resolveDirectorGatePolicy(policyOrRecipe ?? input.gatePolicy)
  const isDiscovery = policy.authorStyle === "discovery"
  switch (phase) {
    case "idea":
      return checkIdeaPhaseGate(input, isDiscovery)
    case "world":
      return !isDiscovery && !input.worldComplete ? "世界骨架未完备（world-blueprint incomplete）" : null
    case "character":
      if (!input.protagonistNamed) return "主角未建立"
      return policy.requireAntagonistOnInit && !input.antagonistNamed ? "对手未建立" : null
    case "outline":
      return checkOutlinePhaseGate(input, policy)
    case "chapters":
      return input.firstChapterReady ? null : "首章未就绪"
  }
}

export interface PhaseAdvanceResult {
  state: DirectorPipelineState
  advanced: boolean
  /** 未过门原因（advanced=false 时非空）。 */
  blockedReason?: string
  /** 全管线完成。 */
  completed: boolean
}

/**
 * 推进当前阶段：过门 → done 并启动下一阶段（末阶段过门 → completed）；
 * 未过门 → failed + 重试计数 +1，currentPhase 不变。确定性：同输入同输出。
 */
export function advanceDirectorPhase(
  state: DirectorPipelineState,
  input: PhaseGateInput,
  policyOrRecipe?: DirectorGatePolicyInput,
): PhaseAdvanceResult {
  const phase = state.currentPhase
  const blockedReason = phaseGateOutput(phase, input, policyOrRecipe)
  const statuses = { ...state.statuses }
  const retryCount = { ...state.retryCount }

  if (blockedReason !== null) {
    statuses[phase] = "failed"
    retryCount[phase] = (retryCount[phase] ?? 0) + 1
    return {
      state: { ...state, statuses, retryCount, lastError: blockedReason, lastUpdated: new Date().toISOString() },
      advanced: false,
      blockedReason,
      completed: false,
    }
  }

  statuses[phase] = "done"
  const idx = DIRECTOR_PHASES.indexOf(phase)
  if (idx === DIRECTOR_PHASES.length - 1) {
    return {
      state: { ...state, statuses, retryCount, lastError: undefined, lastUpdated: new Date().toISOString() },
      advanced: true,
      completed: true,
    }
  }
  const next = DIRECTOR_PHASES[idx + 1]
  statuses[next] = "running"
  return {
    state: { ...state, currentPhase: next, statuses, retryCount, lastError: undefined, lastUpdated: new Date().toISOString() },
    advanced: true,
    completed: false,
  }
}

/** 重试失败阶段（failed → running），不动其他阶段。 */
export function retryDirectorPhase(state: DirectorPipelineState): DirectorPipelineState {
  const phase = state.currentPhase
  if (state.statuses[phase] !== "failed") return state
  return {
    ...state,
    statuses: { ...state.statuses, [phase]: "running" },
    lastUpdated: new Date().toISOString(),
  }
}

/** 渲染管线进度摘要（ANWA projections/ 进度展示的收缩态）。 */
export function directorPipelineSummary(state: DirectorPipelineState): string {
  const lines = DIRECTOR_PHASES.map((p) => {
    const mark = { pending: "○", running: "◐", done: "●", failed: "✗" }[state.statuses[p]]
    const retry = state.retryCount[p] ? `（重试 ${state.retryCount[p]}）` : ""
    return `${mark} ${p}${retry}`
  })
  return [`导演管线 @ ${state.currentPhase}`, ...lines].join("\n")
}

/**
 * 64 号实施接线（director volumeArc 消费）：渲染卷弧滚动状态摘要。
 * 确定性：卷号/段/完成数直接渲染，无 IO。
 */
export function directorVolumeArcSummary(
  arc: {
    volumeNumber: number
    segment: "起" | "承" | "转" | "合" | null
    completedInVolume: number
  },
  totalChaptersInVolume: number,
): string {
  const segLabel = arc.segment ?? "未开始"
  return `卷弧滚动：第${arc.volumeNumber}卷 [${segLabel}] ${arc.completedInVolume}/${totalChaptersInVolume} 章`
}
