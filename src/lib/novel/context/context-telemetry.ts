/**
 * 上下文遥测分层（ISS-20260713-005 / SLIM-20）。
 *
 * 职责边界：context-engine 只负责产出遥测样本数据并经由可注入的
 * `RoutingTelemetrySink` 投递；默认 sink 为无副作用空实现（不再写入已移除的
 * cognition-state.json 只写桶），调用方可注入探针 sink 接管观测。
 */
import { logger, toErrorMessage } from "@/lib/utils"
import { computeIrrelevantRatio } from "./context-retrieval"
import type { ContextEntity, ContextPack } from "./context-engine"

export interface RoutingROISample {
  /** A/B 分组：'enabled' = conditionalRoutingEnabled=true，'disabled' = false。 */
  variant: "enabled" | "disabled"
  /** contextPack 内容中与 activeEntities 无关的比例（0~1，启发式标记）。 */
  irrelevantRatio: number
  /** 当前章节号（用于跨章节统计）。 */
  chapterId: string
  /** 采集时间戳 ISO 串。 */
  timestamp: string
}

/** 遥测投递接口 —— engine 只依赖此签名，不感知具体落盘位置。 */
export type RoutingTelemetrySink = (
  projectPath: string,
  sample: RoutingROISample,
) => void | Promise<void>

export interface RoutingSampleInput {
  pack: ContextPack
  activeEntities: ContextEntity[]
  chapterNumber?: number
  conditionalRoutingEnabled: boolean
}

/**
 * 纯函数：由装配产物构建 ROI 样本（原内联组装逻辑逐字搬迁）。
 */
export function buildRoutingROISample(input: RoutingSampleInput): RoutingROISample {
  const variant: RoutingROISample["variant"] = input.conditionalRoutingEnabled
    ? "enabled"
    : "disabled"
  const irrelevantRatio = computeIrrelevantRatio(input.pack, input.activeEntities)
  return {
    variant,
    irrelevantRatio,
    chapterId: input.chapterNumber != null ? String(input.chapterNumber) : "unknown",
    timestamp: new Date().toISOString(),
  }
}

/**
 * 默认 sink：无副作用占位（SLIM-20 已移除只写不读的 cognition-state.json 遥测桶）。
 * 保留二元函数签名供调用方与 DI 探针兼容。
 */
export function defaultRoutingTelemetrySink(
  _projectPath: string,
  _sample: RoutingROISample,
): void {
  // no-op: write-only ROI bucket removed in SLIM-20
}

/**
 * 组装并投递一条 ROI 样本。sink 缺省 → 默认 sink（= 原 engine 内联行为）。
 */
export function reportRoutingROI(
  projectPath: string,
  input: RoutingSampleInput,
  sink?: RoutingTelemetrySink,
): void {
  const sample = buildRoutingROISample(input)
  const deliver = sink ?? defaultRoutingTelemetrySink
  try {
    const ret = deliver(projectPath, sample)
    if (ret instanceof Promise) {
      ret.catch((error) => {
        logger.warn("ContextEngine", "routing ROI sample append failed (non-fatal)", { error: toErrorMessage(error) })
      })
    }
  } catch (error) {
    logger.warn("ContextEngine", "routing ROI sample append failed (non-fatal)", { error: toErrorMessage(error) })
  }
}
