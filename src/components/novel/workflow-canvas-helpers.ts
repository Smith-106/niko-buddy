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
import i18n from "@/i18n"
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
  Record<NovelSkillStage, { titleKey: string; subtitle: string; inputs: readonly string[]; outputs: readonly string[]; col: number; row: number }>
> = {
  pre_outline_soft_gate: {
    titleKey: "components.novelE.workflowCanvasHelpers.stagePreOutlineSoftGate",
    subtitle: "pre_outline_soft_gate",
    inputs: ["outlineSlice", "volumeExtraInstructions"],
    outputs: ["softGateNotes"],
    col: 1,
    row: 0,
  },
  pre_write_prompt: {
    titleKey: "components.novelE.workflowCanvasHelpers.stagePreWritePrompt",
    subtitle: "pre_write_prompt",
    inputs: ["contextPack", "chapterExtraInstructions", "customChapterSections"],
    outputs: ["promptFragments", "taskBrief"],
    col: 1,
    row: 1,
  },
  post_draft_light_check: {
    titleKey: "components.novelE.workflowCanvasHelpers.stagePostDraftLightCheck",
    subtitle: "post_draft_light_check",
    inputs: ["draftContent"],
    outputs: ["stateDeltaNotes", "lightCheckFindings"],
    col: 3,
    row: 0,
  },
  pre_six_dim_review: {
    titleKey: "components.novelE.workflowCanvasHelpers.stagePreSixDimReview",
    subtitle: "pre_six_dim_review",
    inputs: ["draftContent", "consistencyVerdict", "enabledHooks"],
    outputs: ["reviewContextFragments"],
    col: 4,
    row: 1,
  },
  post_gate_literary_polish: {
    titleKey: "components.novelE.workflowCanvasHelpers.stagePostGateLiteraryPolish",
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
      title: i18n.t("components.novelE.workflowCanvasHelpers.fixedContextPackTitle"),
      subtitle: i18n.t("components.novelE.workflowCanvasHelpers.fixedContextPackSubtitle"),
      group: "fixed",
      inputs: ["projectPath", "userRequest", "chapterNumber"],
      outputs: ["contextPack", "canonFacts", "outlineSlice"],
      locked: true,
      lockReason: i18n.t("components.novelE.workflowCanvasHelpers.fixedContextPackLockReason"),
      toggled: false,
      enabled: true,
      badgeText: `mode:${modeLabel}`,
      col: 0,
      row: 0.5,
    },
    {
      id: "draft-write",
      title: i18n.t("components.novelE.workflowCanvasHelpers.fixedDraftWriteTitle"),
      subtitle: `fixed · consensus=${draft.consensusEnabled}`,
      group: "fixed",
      inputs: ["taskBrief", "promptFragments", "workflowModeOverride"],
      outputs: ["draftContent"],
      locked: true,
      lockReason: i18n.t("components.novelE.workflowCanvasHelpers.fixedDraftWriteLockReason"),
      toggled: false,
      enabled: true,
      badgeText:
        draft.consensusEnabled === "enabled"
          ? i18n.t("components.novelE.workflowCanvasHelpers.badgeConsensusEnabled")
          : draft.consensusEnabled === "disabled"
            ? i18n.t("components.novelE.workflowCanvasHelpers.badgeConsensusDisabled")
            : i18n.t("components.novelE.workflowCanvasHelpers.badgeConsensusInherit"),
      col: 2,
      row: 0.5,
    },
    {
      id: "p0-consistency-gate",
      title: i18n.t("components.novelE.workflowCanvasHelpers.fixedP0Title"),
      subtitle: i18n.t("components.novelE.workflowCanvasHelpers.fixedP0Subtitle"),
      group: "fixed",
      inputs: ["draftContent", "canonFacts", "foreshadowings", "characterStates"],
      outputs: ["consistencyVerdict", "gateFindings"],
      locked: true,
      lockReason: i18n.t("components.novelE.workflowCanvasHelpers.fixedP0LockReason"),
      toggled: false,
      enabled: true,
      badgeText: i18n.t("components.novelE.workflowCanvasHelpers.fixedP0Badge"),
      col: 3,
      row: 1,
    },
    {
      id: "anti-ai-p1-gate",
      title: i18n.t("components.novelE.workflowCanvasHelpers.fixedP1Title"),
      subtitle: i18n.t("components.novelE.workflowCanvasHelpers.fixedP1Subtitle"),
      group: "fixed",
      inputs: ["draftContent", "consistencyVerdict", "reviewContextFragments"],
      outputs: ["antiAiVerdict", "dimensionResults"],
      locked: true,
      lockReason: i18n.t("components.novelE.workflowCanvasHelpers.fixedP1LockReason"),
      toggled: false,
      enabled: true,
      badgeText: i18n.t("components.novelE.workflowCanvasHelpers.fixedP1Badge"),
      col: 5,
      row: 0,
    },
    {
      id: "draft-first-pending",
      title: i18n.t("components.novelE.workflowCanvasHelpers.fixedDraftFirstTitle"),
      subtitle: i18n.t("components.novelE.workflowCanvasHelpers.fixedDraftFirstSubtitle"),
      group: "fixed",
      inputs: ["polishedContent", "consistencyVerdict", "antiAiVerdict"],
      outputs: ["pendingDraft", "runEvents"],
      locked: true,
      lockReason: i18n.t("components.novelE.workflowCanvasHelpers.fixedDraftFirstLockReason"),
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
      title: i18n.t(meta.titleKey),
      subtitle: meta.subtitle,
      group: "free",
      stageKey: stage,
      inputs: meta.inputs,
      outputs: meta.outputs,
      locked: false,
      toggled: true,
      enabled,
      badgeText: enabled
        ? i18n.t("components.novelE.workflowCanvasHelpers.badgeFreeEnabled")
        : i18n.t("components.novelE.workflowCanvasHelpers.badgeFreeDisabled"),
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

function buildDefaultInteractiveFilmSample(): InteractiveStoryGraph {
  return {
    version: 1,
    startId: "start",
    sourceChapter: 1,
    nodes: [
      {
        id: "start",
        kind: "knot",
        title: i18n.t("components.novelE.workflowCanvasHelpers.sampleStartTitle"),
        text: i18n.t("components.novelE.workflowCanvasHelpers.sampleStartText"),
        emotionTag: i18n.t("components.novelE.workflowCanvasHelpers.sampleStartEmotion"),
      },
      {
        id: "scene_archive",
        kind: "stitch",
        title: i18n.t("components.novelE.workflowCanvasHelpers.sampleArchiveTitle"),
        text: i18n.t("components.novelE.workflowCanvasHelpers.sampleArchiveText"),
        emotionTag: i18n.t("components.novelE.workflowCanvasHelpers.sampleArchiveEmotion"),
      },
      {
        id: "branch_choice",
        kind: "choice",
        title: i18n.t("components.novelE.workflowCanvasHelpers.sampleChoiceTitle"),
        text: i18n.t("components.novelE.workflowCanvasHelpers.sampleChoiceText"),
        emotionTag: i18n.t("components.novelE.workflowCanvasHelpers.sampleChoiceEmotion"),
      },
      {
        id: "ending_confront",
        kind: "end",
        title: i18n.t("components.novelE.workflowCanvasHelpers.sampleConfrontTitle"),
        text: i18n.t("components.novelE.workflowCanvasHelpers.sampleConfrontText"),
        emotionTag: i18n.t("components.novelE.workflowCanvasHelpers.sampleConfrontEmotion"),
      },
      {
        id: "ending_retreat",
        kind: "end",
        title: i18n.t("components.novelE.workflowCanvasHelpers.sampleRetreatTitle"),
        text: i18n.t("components.novelE.workflowCanvasHelpers.sampleRetreatText"),
        emotionTag: i18n.t("components.novelE.workflowCanvasHelpers.sampleRetreatEmotion"),
      },
    ],
    edges: [
      { from: "start", to: "scene_archive", choiceLabel: i18n.t("components.novelE.workflowCanvasHelpers.sampleEdgeArchive") },
      { from: "scene_archive", to: "branch_choice", choiceLabel: i18n.t("components.novelE.workflowCanvasHelpers.sampleEdgeChoice") },
      { from: "branch_choice", to: "ending_confront", choiceLabel: i18n.t("components.novelE.workflowCanvasHelpers.sampleEdgeConfront") },
      { from: "branch_choice", to: "ending_retreat", choiceLabel: i18n.t("components.novelE.workflowCanvasHelpers.sampleEdgeRetreat") },
    ],
  }
}

/** 内置可切换示例互动影游分支拓扑（start -> scene -> choice -> ending）。 */
export const DEFAULT_INTERACTIVE_FILM_SAMPLE: InteractiveStoryGraph = {
  version: 1,
  startId: "start",
  sourceChapter: 1,
  get nodes() {
    return buildDefaultInteractiveFilmSample().nodes
  },
  get edges() {
    return buildDefaultInteractiveFilmSample().edges
  },
}

/** 将 InteractiveStoryGraph 映射为 ReactFlow 影游分支画布拓扑并附带确定性校验与 .ink 预览。 */
export function buildInteractiveFilmFlowGraph(
  storyGraph?: InteractiveStoryGraph | null,
): InteractiveFilmFlowResult {
  const usingSample = !storyGraph
  const graph = storyGraph ?? buildDefaultInteractiveFilmSample()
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
