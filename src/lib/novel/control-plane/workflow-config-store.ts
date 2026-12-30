/**
 * workflow-config-store.ts — 项目级工作流配置持久化与运行时策略合成。
 *
 * 持久化：`<projectPath>/.novel/workflow-config.json`（经 `createAtomicJsonStore` 原子落盘，
 * Check #15 单写手登记）。
 *
 * 硬边界（BG-W4-03）：
 * - `consistencyHardGateLocked` 在默认构造、规范化解析、写盘与重置各层强制锁定 `true`；
 * - 任何阶段/档位覆盖仅作用于加厚阶段（`literaryPolishAfterGate`）、
 *   Track B 技能挂点与大纲模板附加规则，绝不允许关闭 P0 一致性硬门；
 * - `.novel/run-events.jsonl` 账本由独立 store 维护，本模块不读写该账本。
 */
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { isAiWorkflowMode } from "@/lib/agent/workflow-mode"
import type { NovelConfig } from "@/types/app-config"
import { assertInvariantsNotDisabled, pickInvariantOverrides } from "../config-invariants"
import {
  normalizePipelineRecipeVolumeOverrides,
  resolveEffectivePipelineRecipe,
  validateAndNormalizePipelineRecipe,
  type AuthorStyle,
  type PipelineRecipeV1,
  type PipelineRecipeVolumeOverride,
} from "./pipeline-recipe"
import type { NovelSkillHook, NovelSkillStage } from "../skills/novel-skill-hooks"
import { createAtomicJsonStore } from "../projection-store"
import { applyWorkflowModeDepth } from "../pipeline/workflow-mode-depth"

export const WORKFLOW_CONFIG_VERSION = 1 as const

/** 可在工作流配置中按阶段禁用的 Track B 技能挂点列表（码点序，与注册表保持同集合）。 */
export const WORKFLOW_SKILL_STAGES: readonly NovelSkillStage[] = [
  "post_accept_ingest",
  "post_draft_light_check",
  "post_gate_literary_polish",
  "pre_outline_soft_gate",
  "pre_six_dim_review",
  "pre_write_prompt",
] as const

/** 内置 Track B 技能钩子 ID 列表，供配置台可视化开关。 */
export const BUILTIN_WORKFLOW_HOOK_IDS: readonly string[] = [
  "builtin.gold-scale-readiness",
  "builtin.ced-soft-report",
  "builtin.avoid-ai-mechanical-slop",
  "builtin.de-ai-dual-pass",
  "builtin.statistical-ai-signature",
] as const

export type WorkflowHookTier = "p1-guard" | "soft"

/**
 * 内置 Track B 钩子分级（#206.2）：
 * - `p1-guard`：Anti-AI P1 守卫，严禁被 `disabledHookIds` 或 `disabledSkillStages` 静默关停；
 * - `soft`：纯诊断/软提示钩子，允许通过工作流配置按需开关。
 */
export const BUILTIN_WORKFLOW_HOOK_TIERS: Readonly<Record<string, WorkflowHookTier>> = Object.freeze({
  "builtin.gold-scale-readiness": "soft",
  "builtin.ced-soft-report": "soft",
  "builtin.avoid-ai-mechanical-slop": "p1-guard",
  "builtin.de-ai-dual-pass": "p1-guard",
  "builtin.statistical-ai-signature": "soft",
})

/** 判定钩子或钩子 ID 是否属于不可关闭的 P1 Anti-AI 守卫级。 */
export function isP1GuardWorkflowHook(
  hookOrId: string | Pick<NovelSkillHook, "id" | "tier">,
): boolean {
  if (typeof hookOrId === "string") {
    return BUILTIN_WORKFLOW_HOOK_TIERS[hookOrId] === "p1-guard"
  }
  return hookOrId.tier === "p1-guard" || BUILTIN_WORKFLOW_HOOK_TIERS[hookOrId.id] === "p1-guard"
}

const SKILL_STAGE_ALLOW: Record<NovelSkillStage, true> = {
  post_accept_ingest: true,
  post_draft_light_check: true,
  post_gate_literary_polish: true,
  pre_outline_soft_gate: true,
  pre_six_dim_review: true,
  pre_write_prompt: true,
}

const VALID_AUTHOR_STYLES: ReadonlySet<string> = new Set<AuthorStyle>([
  "plotter",
  "hybrid",
  "discovery",
])

export interface WorkflowStageSettings {
  readonly literaryPolishAfterGate?: boolean
  readonly sceneBreakdownEnabled?: boolean
  readonly outlineThrillSoftGateEnabled?: boolean
  readonly deepPreviousChaptersAnalysis?: boolean
  readonly authorStyle?: AuthorStyle
  readonly requireAntagonistOnInit?: boolean
  readonly requireVolumesOnInit?: boolean
}

export interface WorkflowTemplateOverrides {
  readonly chapterExtraInstructions?: string
  readonly volumeExtraInstructions?: string
  readonly customChapterSections?: readonly string[]
  readonly customVolumeSections?: readonly string[]
}

export interface WorkflowConfig {
  readonly version: typeof WORKFLOW_CONFIG_VERSION
  readonly updatedAt: string
  readonly workflowModeOverride: AiWorkflowMode | null
  readonly stageSettings: WorkflowStageSettings
  readonly disabledSkillStages: readonly NovelSkillStage[]
  readonly disabledHookIds: readonly string[]
  readonly templateOverrides: WorkflowTemplateOverrides
  /** #169 声明式题材配方（可选，缺省保持零行为变化）。 */
  readonly recipe?: PipelineRecipeV1
  /** #169 按卷覆盖配方局部槽位（可选）。 */
  readonly volumeOverrides?: Readonly<Record<string, PipelineRecipeVolumeOverride>>
  /** BG-W4-03：P0 一致性硬门控强制锁定不可关闭。 */
  readonly consistencyHardGateLocked: true
}

export interface WorkflowConfigInput {
  readonly version?: unknown
  readonly updatedAt?: unknown
  readonly workflowModeOverride?: unknown
  readonly stageSettings?: unknown
  readonly disabledSkillStages?: unknown
  readonly disabledHookIds?: unknown
  readonly templateOverrides?: unknown
  readonly recipe?: unknown
  readonly volumeOverrides?: unknown
  /** 即使调用方或磁盘 JSON 传入 false，规范化与写盘仍强锁为 true。 */
  readonly consistencyHardGateLocked?: unknown
}

export interface WorkflowConfigWriteOptions {
  readonly now?: () => string
}

function defaultNowIso(): string {
  return new Date().toISOString()
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function isWorkflowSkillStage(value: unknown): value is NovelSkillStage {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(SKILL_STAGE_ALLOW, value)
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

function normalizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function normalizeStageSettings(raw: unknown): WorkflowStageSettings {
  const rec = asRecord(raw)
  if (!rec) return {}
  return {
    ...(typeof rec.literaryPolishAfterGate === "boolean"
      ? { literaryPolishAfterGate: rec.literaryPolishAfterGate }
      : {}),
    ...(typeof rec.sceneBreakdownEnabled === "boolean"
      ? { sceneBreakdownEnabled: rec.sceneBreakdownEnabled }
      : {}),
    ...(typeof rec.outlineThrillSoftGateEnabled === "boolean"
      ? { outlineThrillSoftGateEnabled: rec.outlineThrillSoftGateEnabled }
      : {}),
    ...(typeof rec.deepPreviousChaptersAnalysis === "boolean"
      ? { deepPreviousChaptersAnalysis: rec.deepPreviousChaptersAnalysis }
      : {}),
    ...(typeof rec.authorStyle === "string" && VALID_AUTHOR_STYLES.has(rec.authorStyle)
      ? { authorStyle: rec.authorStyle as AuthorStyle }
      : {}),
    ...(typeof rec.requireAntagonistOnInit === "boolean"
      ? { requireAntagonistOnInit: rec.requireAntagonistOnInit }
      : {}),
    ...(typeof rec.requireVolumesOnInit === "boolean"
      ? { requireVolumesOnInit: rec.requireVolumesOnInit }
      : {}),
  }
}

function normalizeDisabledSkillStages(raw: unknown): NovelSkillStage[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<NovelSkillStage>()
  const out: NovelSkillStage[] = []
  for (const item of raw) {
    if (!isWorkflowSkillStage(item) || seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

function normalizeTemplateOverrides(raw: unknown): WorkflowTemplateOverrides {
  const rec = asRecord(raw)
  if (!rec) return {}
  const chapterExtraInstructions = normalizeOptionalText(rec.chapterExtraInstructions)
  const volumeExtraInstructions = normalizeOptionalText(rec.volumeExtraInstructions)
  const customChapterSections = normalizeStringList(rec.customChapterSections)
  const customVolumeSections = normalizeStringList(rec.customVolumeSections)
  return {
    ...(chapterExtraInstructions ? { chapterExtraInstructions } : {}),
    ...(volumeExtraInstructions ? { volumeExtraInstructions } : {}),
    ...(customChapterSections.length > 0 ? { customChapterSections } : {}),
    ...(customVolumeSections.length > 0 ? { customVolumeSections } : {}),
  }
}

function normalizeDisabledHookIds(raw: unknown): string[] {
  return normalizeStringList(raw).filter((id) => !isP1GuardWorkflowHook(id))
}

function assertWorkflowConfigInvariants(rec: Record<string, unknown>): void {
  assertInvariantsNotDisabled(pickInvariantOverrides(rec))
  const stageSettingsRec = asRecord(rec.stageSettings)
  if (stageSettingsRec) {
    assertInvariantsNotDisabled(pickInvariantOverrides(stageSettingsRec))
  }
}

/** 构造默认项目工作流配置（P0 一致性硬门强制锁定 true）。 */
export function createDefaultWorkflowConfig(): WorkflowConfig {
  return {
    version: WORKFLOW_CONFIG_VERSION,
    updatedAt: "",
    workflowModeOverride: null,
    stageSettings: {},
    disabledSkillStages: [],
    disabledHookIds: [],
    templateOverrides: {},
    consistencyHardGateLocked: true,
  }
}

/**
 * 规范化任意外部输入或磁盘 JSON 为合法 `WorkflowConfig`。
 * 任何显式覆写 `SAFETY_INVARIANTS` 的配置均 fail-loud 抛错；
 * 非法 stage 与 `p1-guard` 钩子 ID 会被过滤；`consistencyHardGateLocked` 恒锁为 `true`。
 */
export function normalizeWorkflowConfig(raw: unknown): WorkflowConfig {
  const rec = asRecord(raw)
  if (!rec) return createDefaultWorkflowConfig()
  assertWorkflowConfigInvariants(rec)
  const workflowModeOverride = isAiWorkflowMode(rec.workflowModeOverride)
    ? rec.workflowModeOverride
    : null
  const updatedAt = typeof rec.updatedAt === "string" ? rec.updatedAt.trim() : ""
  const recipe =
    rec.recipe !== undefined && rec.recipe !== null
      ? validateAndNormalizePipelineRecipe(rec.recipe)
      : undefined
  const volumeOverrides =
    rec.volumeOverrides !== undefined && rec.volumeOverrides !== null
      ? normalizePipelineRecipeVolumeOverrides(rec.volumeOverrides)
      : undefined
  return {
    version: WORKFLOW_CONFIG_VERSION,
    updatedAt,
    workflowModeOverride,
    stageSettings: normalizeStageSettings(rec.stageSettings),
    disabledSkillStages: normalizeDisabledSkillStages(rec.disabledSkillStages),
    disabledHookIds: normalizeDisabledHookIds(rec.disabledHookIds),
    templateOverrides: normalizeTemplateOverrides(rec.templateOverrides),
    ...(recipe ? { recipe } : {}),
    ...(volumeOverrides ? { volumeOverrides } : {}),
    consistencyHardGateLocked: true,
  }
}

const workflowConfigAtomicStore = createAtomicJsonStore<WorkflowConfig>(
  "workflow-config.json",
  createDefaultWorkflowConfig,
)

/**
 * 读取 `<projectPath>/.novel/workflow-config.json`。
 * 缺失、空项目路径、损坏 JSON 或读写异常时 fail-open 降级为默认配置；
 * 若配置显式企图覆写 `SAFETY_INVARIANTS` 则 fail-loud 抛错。
 */
export async function loadWorkflowConfig(projectPath: string): Promise<WorkflowConfig> {
  if (!projectPath.trim()) {
    return createDefaultWorkflowConfig()
  }
  let loaded: unknown
  try {
    loaded = await workflowConfigAtomicStore.load(projectPath)
  } catch {
    return createDefaultWorkflowConfig()
  }
  return normalizeWorkflowConfig(loaded)
}

/** 规范化并强制锁定 P0 一致性门控后原子落盘 `.novel/workflow-config.json`。 */
export async function saveWorkflowConfig(
  projectPath: string,
  input: WorkflowConfigInput,
  options?: WorkflowConfigWriteOptions,
): Promise<WorkflowConfig> {
  if (!projectPath.trim()) {
    throw new Error("缺少项目路径，无法保存工作流配置")
  }
  const normalized = normalizeWorkflowConfig(input)
  const stamped: WorkflowConfig = {
    ...normalized,
    updatedAt: (options?.now ?? defaultNowIso)(),
    consistencyHardGateLocked: true,
  }
  await workflowConfigAtomicStore.save(projectPath, stamped)
  return stamped
}

/** 重置 `.novel/workflow-config.json` 为默认配置（保留强制锁定的 P0 门控）。 */
export async function resetWorkflowConfig(
  projectPath: string,
  options?: WorkflowConfigWriteOptions,
): Promise<WorkflowConfig> {
  return saveWorkflowConfig(projectPath, createDefaultWorkflowConfig(), options)
}

/**
 * 合成最终 `NovelConfig`：
 * 1. 先应用项目级 `workflowConfig.workflowModeOverride` 与 `stageSettings`（仅限加厚阶段开关）；
 * 2. 再尊重运行时显式传参 `explicitMode`（`"fast"` / `"strict"` 覆盖阶段，`undefined` / `"standard"` 继承）；
 * 3. 若未生效任何覆写则原引用直通，确保零行为变更；P0 Consistency 门控在任何组合下均不可关闭。
 */
export function resolveEffectiveWorkflowNovelConfig(
  novelConfig: NovelConfig,
  workflowConfig: WorkflowConfig | null | undefined,
  explicitMode?: AiWorkflowMode,
  volumeId?: string | number,
): NovelConfig {
  let effective = novelConfig
  if (workflowConfig) {
    const normalized = normalizeWorkflowConfig(workflowConfig)
    const effectiveRecipe = resolveEffectivePipelineRecipe(normalized, volumeId)
    if (effectiveRecipe) {
      const { stages } = effectiveRecipe
      const recipePatch: Partial<NovelConfig> = {
        ...(typeof stages.literaryPolishAfterGate === "boolean"
          ? { literaryPolishAfterGate: stages.literaryPolishAfterGate }
          : {}),
        ...(typeof stages.sceneBreakdownEnabled === "boolean"
          ? { sceneBreakdownEnabled: stages.sceneBreakdownEnabled }
          : {}),
        ...(typeof stages.outlineThrillSoftGateEnabled === "boolean"
          ? { outlineThrillSoftGateEnabled: stages.outlineThrillSoftGateEnabled }
          : {}),
        ...(typeof stages.deepPreviousChaptersAnalysis === "boolean"
          ? { deepPreviousChaptersAnalysis: stages.deepPreviousChaptersAnalysis }
          : {}),
      }
      if (Object.keys(recipePatch).length > 0) {
        effective = { ...effective, ...recipePatch }
      }
    }
    if (normalized.workflowModeOverride) {
      effective = applyWorkflowModeDepth(effective, normalized.workflowModeOverride)
    }
    const stagePatch: Partial<NovelConfig> = {
      ...(typeof normalized.stageSettings.literaryPolishAfterGate === "boolean"
        ? { literaryPolishAfterGate: normalized.stageSettings.literaryPolishAfterGate }
        : {}),
      ...(typeof normalized.stageSettings.sceneBreakdownEnabled === "boolean"
        ? { sceneBreakdownEnabled: normalized.stageSettings.sceneBreakdownEnabled }
        : {}),
      ...(typeof normalized.stageSettings.outlineThrillSoftGateEnabled === "boolean"
        ? { outlineThrillSoftGateEnabled: normalized.stageSettings.outlineThrillSoftGateEnabled }
        : {}),
      ...(typeof normalized.stageSettings.deepPreviousChaptersAnalysis === "boolean"
        ? { deepPreviousChaptersAnalysis: normalized.stageSettings.deepPreviousChaptersAnalysis }
        : {}),
    }
    if (Object.keys(stagePatch).length > 0) {
      effective = {
        ...effective,
        ...stagePatch,
      }
    }
  }
  if (explicitMode) {
    effective = applyWorkflowModeDepth(effective, explicitMode)
  }
  return effective
}

/** 根据项目工作流配置过滤某个阶段允许执行的 Track B 技能钩子（`p1-guard` 永不可关闭）。 */
export function filterWorkflowSkillHooks(
  stage: NovelSkillStage,
  hooks: readonly NovelSkillHook[],
  workflowConfig: WorkflowConfig | null | undefined,
): NovelSkillHook[] {
  if (!workflowConfig) return [...hooks]
  const normalized = normalizeWorkflowConfig(workflowConfig)
  const stageDisabled = normalized.disabledSkillStages.includes(stage)
  const disabledSet = new Set(normalized.disabledHookIds)
  return hooks.filter((hook) => {
    if (isP1GuardWorkflowHook(hook)) {
      return true
    }
    if (stageDisabled) {
      return false
    }
    return !disabledSet.has(hook.id)
  })
}
