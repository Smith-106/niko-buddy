// SPDX-License-Identifier: MIT
// 深度写章单轮运行期配置冻结上下文：入口深拷贝并冻结 llmConfig / novelConfig，
// 避免运行期间受外部 UI/Store 变更漂移；绝不冻结 signal / watchdog / stageJournal / snapshotWriter / 回调。

import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { resolveOptionalRoleModel } from "../tools/model-resolver"
import type { ChapterLengthSpec } from "./deep-chapter-prompts"
import { resolveCurrentChapterLengthSpec, resolveWritingConfig } from "./deep-chapter-resolve"
import type { DeepChapterGenerationInput } from "./deep-chapter-types"

const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

export interface FrozenRoleConfigs {
  readonly writingConfig: Readonly<LlmConfig>
  readonly plannerConfig: Readonly<LlmConfig>
  readonly polishConfig: Readonly<LlmConfig>
}

export interface FrozenPipelineRunContext {
  readonly runTraceId: string
  readonly frozenLlmConfig: Readonly<LlmConfig>
  readonly frozenNovelConfig: Readonly<NovelConfig>
  readonly roles: Readonly<FrozenRoleConfigs>
  readonly lengthSpec: Readonly<ChapterLengthSpec>
  readonly promptCacheKey: string
  readonly stepDigest: string
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function cloneAndFreezeValue<T>(value: T, seen: WeakSet<object>): Readonly<T> {
  if (typeof value !== "object" || value === null) return value
  if (typeof value === "function") return value
  if (value instanceof Date || value instanceof RegExp || value instanceof Map || value instanceof Set) {
    return value
  }
  if (seen.has(value as object)) return value
  seen.add(value as object)

  if (Array.isArray(value)) {
    const clonedArr = value.map((item) => cloneAndFreezeValue(item, seen))
    return Object.freeze(clonedArr) as unknown as Readonly<T>
  }
  if (!isPlainObject(value)) return value

  const clonedObj: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    clonedObj[key] = cloneAndFreezeValue(value[key], seen)
  }
  return Object.freeze(clonedObj) as Readonly<T>
}

/** 深拷贝并递归冻结纯配置快照，避免原地修改入参或冻结外部运行态句柄。 */
function deepFreezeConfigClone<T>(value: T): Readonly<T> {
  return cloneAndFreezeValue(value, new WeakSet<object>())
}

/** 确定性 FNV-1a 步骤摘要，用于追踪单轮写章各阶段的配置与载荷身份。 */
function computePipelineStepDigest(
  stage: string,
  payload: string,
  chapterNumber?: number,
): string {
  const source = `${stage}|${chapterNumber ?? 0}|${payload}`
  let hash = FNV_OFFSET_BASIS
  for (let i = 0; i < source.length; i += 1) {
    hash ^= source.charCodeAt(i)
    hash = Math.imul(hash, FNV_PRIME)
  }
  return `step-${stage}-${(hash >>> 0).toString(16).padStart(8, "0")}`
}

function resolveWritingConfigSnapshot(llmConfig: Readonly<LlmConfig>): Readonly<LlmConfig> {
  return deepFreezeConfigClone({ ...resolveWritingConfig(llmConfig as LlmConfig) })
}

/** 创建深度写章入口冻结上下文；仅冻结配置克隆体，保持外部回调与运行态句柄可变。 */
export function createFrozenRunContext(
  input: Pick<DeepChapterGenerationInput, "projectPath" | "chapterNumber" | "llmConfig" | "novelConfig">,
  runTraceId: string,
): FrozenPipelineRunContext {
  const frozenLlmConfig = deepFreezeConfigClone(input.llmConfig)
  const frozenNovelConfig = deepFreezeConfigClone(input.novelConfig)
  const writingConfig = resolveWritingConfigSnapshot(frozenLlmConfig)
  const plannerConfig = deepFreezeConfigClone(
    resolveOptionalRoleModel(writingConfig as LlmConfig, frozenNovelConfig as NovelConfig, "planner"),
  )
  const polishConfig = deepFreezeConfigClone(
    resolveOptionalRoleModel(writingConfig as LlmConfig, frozenNovelConfig as NovelConfig, "polish"),
  )
  const lengthSpec = deepFreezeConfigClone(resolveCurrentChapterLengthSpec(frozenNovelConfig as NovelConfig))
  const promptCacheKey = `deep-chapter:${input.projectPath}:${input.chapterNumber ?? 0}`
  const stepDigest = computePipelineStepDigest(
    "init",
    `${frozenLlmConfig.model ?? ""}|${frozenNovelConfig.genre ?? ""}|${frozenNovelConfig.chapterTargetChars ?? ""}`,
    input.chapterNumber,
  )

  return Object.freeze({
    runTraceId,
    frozenLlmConfig,
    frozenNovelConfig,
    roles: Object.freeze({ writingConfig, plannerConfig, polishConfig }),
    lengthSpec,
    promptCacheKey,
    stepDigest,
  })
}
