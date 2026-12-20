/**
 * workflow-config-store.ts — 项目级工作流配置持久化与运行时策略合成。
 *
 * 持久化：`<projectPath>/.novel/workflow-config.json`（经 `createAtomicJsonStore` 原子落盘，
 * Check #15 单写手登记）。
 *
 * 硬边界（BG-W4-03）：
 * - `consistencyHardGateLocked` 在默认构造、规范化解析、写盘与重置各层强制锁定 `true`；
 * - 任何阶段/档位覆盖仅作用于加厚阶段（`consensusEnabled` / `literaryPolishAfterGate`）、
 *   Track B 技能挂点与大纲模板附加规则，绝不允许关闭 P0 一致性硬门；
 * - `.novel/run-events.jsonl` 账本由独立 store 维护，本模块不读写该账本。
 */
import type { AiWorkflowMode } from "@/lib/agent/workflow-mode"
import { isAiWorkflowMode } from "@/lib/agent/workflow-mode"
import type { NovelConfig } from "@/types/app-config"
import type { NovelSkillHook, NovelSkillStage } from "../skills/novel-skill-hooks"
import { createAtomicJsonStore } from "../projection-store"
import { applyWorkflowModeDepth } from "../pipeline/workflow-mode-depth"

export const WORKFLOW_CONFIG_VERSION = 1 as const

/** 可在工作流配置中按阶段禁用的 Track B 技能挂点列表（码点序，与注册表保持同集合）。 */
export const WORKFLOW_SKILL_STAGES: readonly NovelSkillStage[] = [
  "post_draft_light_check",
  "post_gate_literary_polish",
  "pre_outline_soft_gate",
  "pre_six_dim_review",
  "pre_write_prompt",
] as const

/** 内置 Track B 软技能钩子 ID 列表，供配置台可视化开关。 */
export const BUILTIN_WORKFLOW_HOOK_IDS: readonly string[] = [
  "builtin.gold-scale-readiness",
  "builtin.ced-soft-report",
  "builtin.avoid-ai-mechanical-slop",
  "builtin.de-ai-dual-pass",
  "builtin.statistical-ai-signature",
] as const

const SKILL_STAGE_ALLOW: Record<NovelSkillStage, true> = {
  post_draft_light_check: true,
  post_gate_literary_polish: true,
  pre_outline_soft_gate: true,
  pre_six_dim_review: true,
  pre_write_prompt: true,
}

export interface WorkflowStageSettings {
  readonly consensusEnabled?: boolean
  readonly literaryPolishAfterGate?: boolean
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
    ...(typeof rec.consensusEnabled === "boolean" ? { consensusEnabled: rec.consensusEnabled } : {}),
    ...(typeof rec.literaryPolishAfterGate === "boolean"
      ? { literaryPolishAfterGate: rec.literaryPolishAfterGate }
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
 * 非法 stage 会被过滤；任何 `consistencyHardGateLocked !== true` 的篡改均强制锁定回 `true`。
 */
export function normalizeWorkflowConfig(raw: unknown): WorkflowConfig {
  const rec = asRecord(raw)
  if (!rec) return createDefaultWorkflowConfig()
  const workflowModeOverride = isAiWorkflowMode(rec.workflowModeOverride)
    ? rec.workflowModeOverride
    : null
  const updatedAt = typeof rec.updatedAt === "string" ? rec.updatedAt.trim() : ""
  return {
    version: WORKFLOW_CONFIG_VERSION,
    updatedAt,
    workflowModeOverride,
    stageSettings: normalizeStageSettings(rec.stageSettings),
    disabledSkillStages: normalizeDisabledSkillStages(rec.disabledSkillStages),
    disabledHookIds: normalizeStringList(rec.disabledHookIds),
    templateOverrides: normalizeTemplateOverrides(rec.templateOverrides),
    consistencyHardGateLocked: true,
  }
}

const workflowConfigAtomicStore = createAtomicJsonStore<WorkflowConfig>(
  "workflow-config.json",
  createDefaultWorkflowConfig,
)

/**
 * fail-open 读取 `<projectPath>/.novel/workflow-config.json`。
 * 缺失、空项目路径、损坏 JSON 或读写异常时优雅降级为默认配置且强锁 P0 门控。
 */
export async function loadWorkflowConfig(projectPath: string): Promise<WorkflowConfig> {
  if (!projectPath.trim()) {
    return createDefaultWorkflowConfig()
  }
  try {
    const loaded = await workflowConfigAtomicStore.load(projectPath)
    return normalizeWorkflowConfig(loaded)
  } catch {
    return createDefaultWorkflowConfig()
  }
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
): NovelConfig {
  let effective = novelConfig
  if (workflowConfig) {
    const normalized = normalizeWorkflowConfig(workflowConfig)
    if (normalized.workflowModeOverride) {
      effective = applyWorkflowModeDepth(effective, normalized.workflowModeOverride)
    }
    const { consensusEnabled, literaryPolishAfterGate } = normalized.stageSettings
    if (typeof consensusEnabled === "boolean" || typeof literaryPolishAfterGate === "boolean") {
      effective = {
        ...effective,
        ...(typeof consensusEnabled === "boolean" ? { consensusEnabled } : {}),
        ...(typeof literaryPolishAfterGate === "boolean" ? { literaryPolishAfterGate } : {}),
      }
    }
  }
  if (explicitMode) {
    effective = applyWorkflowModeDepth(effective, explicitMode)
  }
  return effective
}

/** 根据项目工作流配置过滤某个阶段允许执行的 Track B 技能钩子。 */
export function filterWorkflowSkillHooks(
  stage: NovelSkillStage,
  hooks: readonly NovelSkillHook[],
  workflowConfig: WorkflowConfig | null | undefined,
): NovelSkillHook[] {
  if (!workflowConfig) return [...hooks]
  const normalized = normalizeWorkflowConfig(workflowConfig)
  if (normalized.disabledSkillStages.includes(stage)) {
    return []
  }
  if (normalized.disabledHookIds.length === 0) {
    return [...hooks]
  }
  const disabledSet = new Set(normalized.disabledHookIds)
  return hooks.filter((hook) => !disabledSet.has(hook.id))
}
