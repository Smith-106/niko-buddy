/**
 * workflow-canvas-helpers.ts — ReactFlow 工作流 DAG 与互动影游分支画布纯映射辅助函数。
 *
 * 职责：
 *   1. 将 `WorkflowDraftForm` 与 `WORKFLOW_SKILL_STAGES` 映射为带阶段变量作用域
 *      （inputs/outputs）与 Fixed/Free 分组的 DAG `Node[] / Edge[]`；
 *   2. 显式标记 P0 一致性硬门为只读锁定（`locked: true`、`lockReason`、`toggled: false`）；
 *   3. 将 `InteractiveStoryGraph` 映射为互动影游分支画布拓扑，附带可切换内置示例及校验诊断。
 *
 * @license MIT © Niko Buddy
 */
import type { Edge, Node } from "@xyflow/react"
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { exportInteractiveInk, validateInteractiveGraph, type InkDiagnostic, type InkNodeKind, type InteractiveStoryGraph } from "@/lib/novel/export-kit"
import { BUILTIN_WORKFLOW_HOOK_IDS, WORKFLOW_SKILL_STAGES } from "@/lib/novel/pipeline"
import type { NovelSkillStage } from "@/lib/novel/skills"

export type StageToggleValue = "inherit" | "enabled" | "disabled"

export interface WorkflowDraftForm {
  workflowModeOverride: "" | AiWorkflowMode
  consensusEnabled: StageToggleValue
  literaryPolishAfterGate: StageToggleValue
  disabledSkillStages: NovelSkillStage[]
  disabledHookIds: string[]
  customDisabledHookIdsText: string
  chapterExtraInstructions: string
  volumeExtraInstructions: string
  customChapterSectionsText: string
  customVolumeSectionsText: string
  updatedAt: string
}

export type WorkflowStageGroup = "fixed" | "free"

export interface WorkflowDagNodeData extends Record<string, unknown> {
  readonly id: string
  readonly title: string
  readonly subtitle: string
  readonly group: WorkflowStageGroup
  readonly stageKey?: NovelSkillStage
  readonly inputs: readonly string[]
  readonly outputs: readonly string[]
  readonly locked: boolean
  readonly lockReason?: string
  /** 是否允许用户切换开关（P0 一致性硬门强制为 false，不可禁用）。 */
  readonly toggled: boolean
  readonly enabled: boolean
  readonly badgeText: string
  readonly activeHookCount?: number
  readonly disabledHookCount?: number
}

export type WorkflowDagFlowNode = Node<WorkflowDagNodeData, "workflowStage">

export interface WorkflowDagGraphResult {
  readonly nodes: WorkflowDagFlowNode[]
  readonly edges: Edge[]
}

export interface InteractiveFilmNodeData extends Record<string, unknown> {
  readonly id: string
  readonly kind: InkNodeKind
  readonly title: string
  readonly text: string
  readonly emotionTag?: string
  readonly isStart: boolean
  readonly hasDiagnostic: boolean
}

export type InteractiveFilmFlowNode = Node<InteractiveFilmNodeData, "interactiveFilm">

export interface InteractiveFilmFlowResult {
  readonly graph: InteractiveStoryGraph
  readonly nodes: InteractiveFilmFlowNode[]
  readonly edges: Edge[]
  readonly diagnostics: readonly InkDiagnostic[]
  readonly inkPreview: string
  readonly usingSample: boolean
}

const STAGE_META: Readonly<
  Record<NovelSkillStage, { title: string; subtitle: string; inputs: readonly string[]; outputs: readonly string[]; col: number; row: number }>
> = {
  pre_outline_soft_gate: {
    title: "大纲前软门控",
    subtitle: "pre_outline_soft_gate",
    inputs: ["outlineSlice", "volumeExtraInstructions"],
    outputs: ["softGateNotes"],
    col: 1,
    row: 0,
  },
  pre_write_prompt: {
    title: "正文前提示注入",
    subtitle: "pre_write_prompt",
    inputs: ["contextPack", "chapterExtraInstructions", "customChapterSections"],
    outputs: ["promptFragments", "taskBrief"],
    col: 1,
    row: 1,
  },
  post_draft_light_check: {
    title: "成稿后轻量检查",
    subtitle: "post_draft_light_check",
    inputs: ["draftContent"],
    outputs: ["stateDeltaNotes", "lightCheckFindings"],
    col: 3,
    row: 0,
  },
  pre_six_dim_review: {
    title: "六维审查前",
    subtitle: "pre_six_dim_review",
    inputs: ["draftContent", "consistencyVerdict", "enabledHooks"],
    outputs: ["reviewContextFragments"],
    col: 4,
    row: 1,
  },
  post_gate_literary_polish: {
    title: "门控后文学润色",
    subtitle: "post_gate_literary_polish",
    inputs: ["draftContent", "dimensionResults", "literaryPolishAfterGate"],
    outputs: ["polishedContent"],
    col: 5,
    row: 1,
  },
}

function splitNonEmpty(raw: string): string[] {
  return raw.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)
}

type StageNodeSpec = WorkflowDagNodeData & { col: number; row: number }

function buildFixedWorkflowStageSpecs(draft: WorkflowDraftForm): StageNodeSpec[] {
  const modeLabel = draft.workflowModeOverride || "inherit"
  return [
    {
      id: "context-pack",
      title: "上下文构建 (ContextPack)",
      subtitle: "fixed · 确定性图谱与档案聚合",
      group: "fixed",
      inputs: ["projectPath", "userRequest", "chapterNumber"],
      outputs: ["contextPack", "canonFacts", "outlineSlice"],
      locked: true,
      lockReason: "核心上下文构建为必经前置节点",
      toggled: false,
      enabled: true,
      badgeText: `mode:${modeLabel}`,
      col: 0,
      row: 0.5,
    },
    {
      id: "draft-write",
      title: "章节初稿生成",
      subtitle: `fixed · consensus=${draft.consensusEnabled}`,
      group: "fixed",
      inputs: ["taskBrief", "promptFragments", "workflowModeOverride"],
      outputs: ["draftContent"],
      locked: true,
      lockReason: "主生成节点不可移除，仅可切换加厚阶段",
      toggled: false,
      enabled: true,
      badgeText: draft.consensusEnabled === "enabled" ? "共识开启" : draft.consensusEnabled === "disabled" ? "单模型" : "继承共识",
      col: 2,
      row: 0.5,
    },
    {
      id: "p0-consistency-gate",
      title: "P0 一致性硬门",
      subtitle: "Track A · 不可关闭硬门控",
      group: "fixed",
      inputs: ["draftContent", "canonFacts", "foreshadowings", "characterStates"],
      outputs: ["consistencyVerdict", "gateFindings"],
      locked: true,
      lockReason: "P0 一致性硬门强制锁定开启，任何配置或档位均不可禁用或跳过",
      toggled: false,
      enabled: true,
      badgeText: "P0 锁定启用",
      col: 3,
      row: 1,
    },
    {
      id: "anti-ai-p1-gate",
      title: "P1 反 AI 与六维审查",
      subtitle: "Track A > P1 > P2 优先级链",
      group: "fixed",
      inputs: ["draftContent", "consistencyVerdict", "reviewContextFragments"],
      outputs: ["antiAiVerdict", "dimensionResults"],
      locked: true,
      lockReason: "门控优先级 P0 > P1 > P2 不可颠倒或跳过",
      toggled: false,
      enabled: true,
      badgeText: "P1/P2 硬链",
      col: 5,
      row: 0,
    },
    {
      id: "draft-first-pending",
      title: "Draft-first 待采纳草稿",
      subtitle: "fixed · 采纳前不回填正式正文",
      group: "fixed",
      inputs: ["polishedContent", "consistencyVerdict", "antiAiVerdict"],
      outputs: ["pendingDraft", "runEvents"],
      locked: true,
      lockReason: "Draft-first 安全边界强制启用",
      toggled: false,
      enabled: true,
      badgeText: "Draft-first",
      col: 6,
      row: 0.5,
    },
  ]
}

/** 从 WorkflowDraftForm 与 WORKFLOW_SKILL_STAGES 生成 ReactFlow DAG 拓扑与变量作用域元数据。 */
export function buildWorkflowDagGraph(draft: WorkflowDraftForm): WorkflowDagGraphResult {
  const disabledStageSet = new Set<NovelSkillStage>(draft.disabledSkillStages)
  const totalDisabledHooks = draft.disabledHookIds.length + splitNonEmpty(draft.customDisabledHookIdsText).length
  const activeBuiltinHooks = BUILTIN_WORKFLOW_HOOK_IDS.filter((id) => !draft.disabledHookIds.includes(id)).length

  const fixedSpecs = buildFixedWorkflowStageSpecs(draft)

  const freeSpecs: StageNodeSpec[] = WORKFLOW_SKILL_STAGES.map((stage) => {
    const meta = STAGE_META[stage]
    const stageDisabled = disabledStageSet.has(stage)
    const polishOff = stage === "post_gate_literary_polish" && draft.literaryPolishAfterGate === "disabled"
    const enabled = !stageDisabled && !polishOff
    const isSixDim = stage === "pre_six_dim_review"
    return {
      id: stage,
      title: meta.title,
      subtitle: meta.subtitle,
      group: "free",
      stageKey: stage,
      inputs: meta.inputs,
      outputs: meta.outputs,
      locked: false,
      toggled: true,
      enabled,
      badgeText: enabled ? "Free · 启用" : "Free · 已禁用",
      ...(isSixDim ? { activeHookCount: activeBuiltinHooks, disabledHookCount: totalDisabledHooks } : {}),
      col: meta.col,
      row: meta.row,
    }
  })

  const allSpecs = [...fixedSpecs, ...freeSpecs]
  const enabledById = new Map(allSpecs.map((s) => [s.id, s.enabled]))

  const nodes: WorkflowDagFlowNode[] = allSpecs.map((spec) => ({
    id: spec.id,
    type: "workflowStage",
    position: { x: spec.col * 310, y: spec.row * 210 },
    data: {
      id: spec.id,
      title: spec.title,
      subtitle: spec.subtitle,
      group: spec.group,
      ...(spec.stageKey ? { stageKey: spec.stageKey } : {}),
      inputs: spec.inputs,
      outputs: spec.outputs,
      locked: spec.locked,
      ...(spec.lockReason ? { lockReason: spec.lockReason } : {}),
      toggled: spec.toggled,
      enabled: spec.enabled,
      badgeText: spec.badgeText,
      ...(spec.activeHookCount !== undefined ? { activeHookCount: spec.activeHookCount } : {}),
      ...(spec.disabledHookCount !== undefined ? { disabledHookCount: spec.disabledHookCount } : {}),
    },
  }))

  const linkDefs: Array<[string, string, string]> = [
    ["context-pack", "pre_outline_soft_gate", "outlineSlice"],
    ["context-pack", "pre_write_prompt", "contextPack"],
    ["pre_outline_soft_gate", "draft-write", "softGateNotes"],
    ["pre_write_prompt", "draft-write", "taskBrief"],
    ["draft-write", "post_draft_light_check", "draftContent"],
    ["draft-write", "p0-consistency-gate", "draftContent"],
    ["post_draft_light_check", "p0-consistency-gate", "stateDeltaNotes"],
    ["p0-consistency-gate", "pre_six_dim_review", "consistencyVerdict"],
    ["pre_six_dim_review", "anti-ai-p1-gate", "reviewContextFragments"],
    ["p0-consistency-gate", "anti-ai-p1-gate", "P0 Pass"],
    ["anti-ai-p1-gate", "post_gate_literary_polish", "dimensionResults"],
    ["anti-ai-p1-gate", "draft-first-pending", "antiAiVerdict"],
    ["post_gate_literary_polish", "draft-first-pending", "polishedContent"],
  ]

  const edges: Edge[] = linkDefs.map(([source, target, label]) => {
    const active = Boolean(enabledById.get(source) && enabledById.get(target))
    return {
      id: `${source}->${target}`,
      source,
      target,
      label,
      type: "smoothstep",
      animated: active,
    }
  })

  return { nodes, edges }
}

/** 内置可切换示例互动影游分支拓扑（start -> scene -> choice -> ending）。 */
export const DEFAULT_INTERACTIVE_FILM_SAMPLE: InteractiveStoryGraph = {
  version: 1,
  startId: "start",
  sourceChapter: 1,
  nodes: [
    {
      id: "start",
      kind: "knot",
      title: "雨夜序幕",
      text: "暴雨倾盆，旧档案室的灯突然熄灭，门锁传来轻响。",
      emotionTag: "惊",
    },
    {
      id: "scene_archive",
      kind: "stitch",
      title: "残页线索",
      text: "你在湿透的桌角发现半张焚毁的名单，上面写着熟人的代号。",
      emotionTag: "惑",
    },
    {
      id: "branch_choice",
      kind: "choice",
      title: "抉择时刻",
      text: "门外脚步声停在门前，你决定如何行动？",
      emotionTag: "决意",
    },
    {
      id: "ending_confront",
      kind: "end",
      title: "正面交锋结局",
      text: "你推开门举起残页质问来人，揭开尘封十年的真相。",
      emotionTag: "怒",
    },
    {
      id: "ending_retreat",
      kind: "end",
      title: "潜伏撤离结局",
      text: "你收起残页翻窗隐入夜色，保留证据等待下次反击。",
      emotionTag: "惧",
    },
  ],
  edges: [
    { from: "start", to: "scene_archive", choiceLabel: "查看桌角" },
    { from: "scene_archive", to: "branch_choice", choiceLabel: "听门外动静" },
    { from: "branch_choice", to: "ending_confront", choiceLabel: "推门亮出残页" },
    { from: "branch_choice", to: "ending_retreat", choiceLabel: "翻窗潜入夜色" },
  ],
}

/** 将 InteractiveStoryGraph 映射为 ReactFlow 影游分支画布拓扑并附带确定性校验与 .ink 预览。 */
export function buildInteractiveFilmFlowGraph(
  storyGraph?: InteractiveStoryGraph | null,
): InteractiveFilmFlowResult {
  const usingSample = !storyGraph
  const graph = storyGraph ?? DEFAULT_INTERACTIVE_FILM_SAMPLE
  const diagnostics = validateInteractiveGraph(graph)
  const inkPreview = exportInteractiveInk(graph)
  const diagNodeIds = new Set(diagnostics.map((d) => d.nodeId).filter((id): id is string => Boolean(id)))

  const adj = new Map<string, string[]>()
  for (const e of graph.edges) {
    const list = adj.get(e.from) ?? []
    list.push(e.to)
    adj.set(e.from, list)
  }

  const levelById = new Map<string, number>()
  const queue: Array<{ id: string; level: number }> = []
  if (graph.nodes.some((n) => n.id === graph.startId)) {
    levelById.set(graph.startId, 0)
    queue.push({ id: graph.startId, level: 0 })
  }
  while (queue.length > 0) {
    const cur = queue.shift()!
    for (const nextId of adj.get(cur.id) ?? []) {
      if (!levelById.has(nextId)) {
        levelById.set(nextId, cur.level + 1)
        queue.push({ id: nextId, level: cur.level + 1 })
      }
    }
  }
  const maxLevel = Math.max(0, ...levelById.values())
  const rowCounts = new Map<number, number>()

  const nodes: InteractiveFilmFlowNode[] = graph.nodes.map((n) => {
    const level = levelById.get(n.id) ?? maxLevel + 1
    const row = rowCounts.get(level) ?? 0
    rowCounts.set(level, row + 1)
    return {
      id: n.id,
      type: "interactiveFilm",
      position: { x: level * 340, y: row * 190 },
      data: {
        id: n.id,
        kind: n.kind,
        title: n.title || n.id,
        text: n.text,
        ...(n.emotionTag ? { emotionTag: n.emotionTag } : {}),
        isStart: n.id === graph.startId,
        hasDiagnostic: diagNodeIds.has(n.id),
      },
    }
  })

  const edges: Edge[] = graph.edges.map((e, i) => ({
    id: `film:${e.from}->${e.to}:${i}`,
    source: e.from,
    target: e.to,
    label: e.choiceLabel || e.condition || undefined,
    type: "smoothstep",
    animated: true,
  }))

  return { graph, nodes, edges, diagnostics, inkPreview, usingSample }
}
