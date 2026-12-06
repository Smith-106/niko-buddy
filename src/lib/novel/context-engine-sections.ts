/**
 * context-engine-sections.ts — ContextPack 段落加载/拼装辅助与裁剪回退辅助函数。
 */

import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger } from "@/lib/utils"
import { getWikiStorePort } from "./host-port"
import type { ChapterSnapshot } from "./chapter-ingest"
import { buildRevisionDirectives, type NovelRevisionFeedback } from "./revision-feedback"
import { renderTemporalCanonBlock, type TemporalFact } from "./temporal-memory"
import {
  DataSourceRegistry,
  type ContextGapReason,
  type ContextRawData,
} from "./context-data-source"
import { getAllDataSources } from "./context-data-sources"
import { loadWorldBlueprint, worldBlueprintToPromptFragment } from "./world-blueprint"
import { loadNarrativeState } from "./narrative-state"
import { loadMarketRadarStore, formatMarketRadarContext } from "./market-radar-store"
import type { loadPersistedCommunitySummaries as loadPersistedCommunitySummariesType } from "./community-summary"
import * as foreshadowingTracker from "./foreshadowing-tracker"
import type { ForeshadowingStore } from "./foreshadowing-tracker"
import { bookRulesToPromptFragment, normalizeBookRules } from "./book-rules"
import {
  compactContextSections,
  PROTECTED_COMPACT_FIELDS,
  type BudgetExceededSinks,
  type CompactBreakerState,
} from "./context-compact"
import { charsPerTokenOfPack, narrativeVisibilitySummary } from "./context-pack-format-helpers"
import { logDegradation } from "./context-engine-gaps"
import {
  buildChapterGoal,
  joinNonEmpty,
  mergeForeshadowingSignals,
} from "./context-task-brief-builders"
import type {
  BuildContextOptions,
  ChapterGoalSection,
  ContextPack,
  DerivedStoreSections,
  RawSnapshotView,
  SummaryBasics,
} from "./context-engine-types"

export function createLazyValidSnapshotsLoader(
  projectPath: string,
): () => Promise<readonly ChapterSnapshot[]> {
  let pending: Promise<readonly ChapterSnapshot[]> | null = null
  return () => {
    if (pending === null) {
      pending = import("./chapter-ingest-history").then(({ loadValidMemorySnapshots }) =>
        loadValidMemorySnapshots(projectPath),
      )
    }
    return pending
  }
}

export function createDataSourceRegistry(): DataSourceRegistry {
  const registry = new DataSourceRegistry()
  registry.registerAll(getAllDataSources())
  
  return registry
}

export function rawStrField(v: unknown): string {
  return typeof v === "string" ? v : ""
}

function rawStrArrField(v: unknown): string[] {
  return Array.isArray(v) ? (v as string[]) : []
}

/**
 * 职责 1 入口：快照收窄（原内联 snapshots 表达式逐字搬迁）。
 * 非对象/缺失 → 空对象（后继 rawStr/rawStrArr 降级 ""/[]，字节级一致）。
 */
export function normalizeRawSnapshots(rawData: ContextRawData): RawSnapshotView {
  return (typeof rawData.snapshots === "object" && rawData.snapshots !== null
    ? rawData.snapshots
    : {}) as RawSnapshotView
}

/**
 * 职责 1 主体：摘要/正文/delta/上章结尾（原内联合并快照与降级数据逐字搬迁）。
 */
export function resolveSummaryBasics(rawData: ContextRawData, snapshots: RawSnapshotView): SummaryBasics {
  // 合并快照数据和降级数据
  const snapshotRecentSummaries = rawStrArrField(snapshots.recentSummaries)
  const recentSummaries = snapshotRecentSummaries.length > 0
    ? snapshotRecentSummaries
    : rawStrArrField(rawData.fallbackRecentSummaries)
  const recentChapterContents = rawStrArrField(rawData.recentChapterContents)
  // P2-IMP-10 (M2): stateDelta additive 透传 — snapshotDataSource 经
  // chapterSummariesToContextText 渲染的键控子表文本。空 store / 无快照时
  // rawData.snapshots.recentStateDeltas 缺失 → undefined（renderIf 非空才渲染，
  // recentSummaries 现路径字节级不动）。
  const recentStateDeltas =
    typeof snapshots.recentStateDeltas === "string" &&
    snapshots.recentStateDeltas.length > 0
      ? snapshots.recentStateDeltas
      : undefined

  const previousChapterEnding = rawStrField(snapshots.previousChapterEnding)
    || rawStrField(rawData.fallbackPreviousEnding)
  return { recentSummaries, recentChapterContents, recentStateDeltas, previousChapterEnding }
}

/** 职责 3a：时间线（原内联 joinNonEmpty 逐字搬迁）。 */
export function resolveTimelineSection(rawData: ContextRawData, snapshots: RawSnapshotView): string {
  return joinNonEmpty([
    rawStrField(snapshots.timeline),
    rawStrField(rawData.fallbackTimeline)
  ], "\n\n")
}

export function formatForeshadowingTrackerForChapter(
  store: ForeshadowingStore | null | undefined,
  chapterNumber?: number,
): string {
  if (!store || !Array.isArray(store.items) || store.items.length === 0) return ""
  const filteredStore: ForeshadowingStore =
    typeof chapterNumber === "number" && Number.isFinite(chapterNumber) && chapterNumber > 0
      ? {
          ...store,
          items: store.items.filter(
            (item) => Number.isFinite(item.plantedChapter) && item.plantedChapter < chapterNumber,
          ),
        }
      : store
  return typeof foreshadowingTracker.foreshadowingToContextText === "function"
    ? foreshadowingTracker.foreshadowingToContextText(filteredStore)
    : ""
}

export async function loadBookRulesPromptFragment(projectPath: string): Promise<string> {
  try {
    const raw = await readFile(`${normalizePath(projectPath)}/.novel/book-rules.json`)
    if (!raw || !raw.trim()) return ""
    const rules = normalizeBookRules(JSON.parse(raw))
    return rules ? bookRulesToPromptFragment(rules) : ""
  } catch {
    return ""
  }
}

/** 职责 3b：伏笔状态（持久化 foreshadowing-tracker + 快照信号/搜索合并）。 */
export function resolveForeshadowingSection(
  rawData: ContextRawData,
  snapshots: RawSnapshotView,
  trackerText = "",
): string {
  const snapshotForeshadowingSignals = rawStrArrField(snapshots.foreshadowingSignals)
  const mergedSignals = mergeForeshadowingSignals(
    snapshotForeshadowingSignals.length > 0
      ? snapshotForeshadowingSignals
      : [rawStrField(rawData.fallbackForeshadowingStates)].filter(Boolean),
    rawStrField(rawData.searchResults),
  )
  return joinNonEmpty([trackerText, mergedSignals], "\n\n")
}

/**
 * 职责 4：章节目标/合并大纲/修订指令（原内联三段逐字搬迁）。
 */
export function resolveChapterGoalSection(
  rawData: ContextRawData,
  chapterNumber: number | undefined,
): ChapterGoalSection {
  // 构建章节目标
  const chapterGoal = buildChapterGoal(
    rawStrField(rawData.outline),
    joinNonEmpty([rawStrField(rawData.storySimulationBinding), rawStrField(rawData.chapterOutline)], "\n\n"),
    chapterNumber
  )

  // 合并大纲信息
  const mergedOutline = joinNonEmpty([
    rawStrField(rawData.outline),
    rawStrField(rawData.volumeContext),
    rawStrField(rawData.storySimulationBinding),
    rawStrField(rawData.chapterOutline)
  ], "\n\n")

  // 构建修订指令
  const revisionDirectives = buildRevisionDirectives(rawData.revisionFeedback as NovelRevisionFeedback)
  return { chapterGoal, mergedOutline, revisionDirectives }
}

/**
 * 职责 5a：角色氛围匹配文本（原 characterAuraPromise matchingText 逐字搬迁）。
 */
export function resolveAuraMatchingText(
  rawData: ContextRawData,
  snapshots: RawSnapshotView,
  chapterGoal: string,
): string {
  return joinNonEmpty([
    chapterGoal,
    rawStrField(rawData.chapterOutline),
    rawStrField(rawData.fallbackCharacterStates),
    rawStrField(snapshots.characterStates),
    rawStrField(rawData.cognitionText),
  ], "\n\n")
}

/**
 * 职责 5b：社区摘要加载（原 communityPromise IIFE 逐字搬迁）。
 * ISS-20260709-048: community-summary 为显式懒加载依赖 —— 运行时仍走
 * dynamic import（首屏不进主 chunk），类型经顶部 type-only import 声明
 * （CommunitySummaryLoader），打包器/类型系统均可见依赖边。
 * ISS-20260709-033: 配置改为参数注入（缺省回退 store），与 buildLoadContext
 * 的 DC-7 渐进式 DI 同一口径，lib 层不再直接读 UI store。
 */
export async function loadCommunitySummaryText(
  projectPath: string,
  options: Pick<BuildContextOptions, "novelConfig"> = {},
): Promise<string> {
  try {
    const novelConfig = options.novelConfig ?? getWikiStorePort().getState().novelConfig
    // Default true in wiki-store; only skip when explicitly disabled.
    if (novelConfig?.communitySummaryEnabled === false) return ""
    const { loadPersistedCommunitySummaries } = await import("./community-summary")
    const loader: typeof loadPersistedCommunitySummariesType = loadPersistedCommunitySummaries
    const loaded = await loader(projectPath, {
      maxRecords: 6,
      maxChars: 2000,
    })
    return loaded.text
  } catch {
    logger.warn("ContextEngine", "silent-degrade: 降级返回空值（吞错已标记）", { line: 1179 })
    return ""
  }
}

/**
 * 职责 5c：时序 canon 合并（原 temporalBlock 内联合并逐字搬迁）。
 * facts 为 null → 回退 raw canon（向后兼容）。
 */
export function applyTemporalFactsToCanonRules(
  baseRules: string,
  temporalFacts: TemporalFact[] | null,
  targetChapter: number,
): string {
  if (temporalFacts) {
    const temporalBlock = renderTemporalCanonBlock(targetChapter, temporalFacts)
    if (temporalBlock) {
      return joinNonEmpty([baseRules, temporalBlock], "\n\n")
    }
  }
  return baseRules
}

/**
 * 职责 7：派生 stores（世界骨架/叙事可见性，原 return 内联 await 逐字搬迁）。
 */
export async function resolveDerivedStoreSections(
  projectPath: string,
  recordGap?: (ref: string, reason?: ContextGapReason) => void,
): Promise<DerivedStoreSections> {
  // MIG-002: 世界骨架接入 context pack — loadWorldBlueprint 非空且有完备层时
  // 渲染为 prompt 片段注入；null/空骨架 → undefined → 不渲染（字节级不变）。
  const worldBlueprint = await loadWorldBlueprint(projectPath).then(
    (bp) => (bp ? worldBlueprintToPromptFragment(bp) || undefined : undefined),
  ).catch((error) => {
    logDegradation("world blueprint load failed, skipping", error, { sourceFailed: true })
    recordGap?.("worldBlueprint", "datasource_error")
    return undefined
  })
  // MIG-003: 叙事信息差可见性——loadNarrativeState 非空且有效声明时
  // 渲染视角可见性摘要；空 store → undefined → 不渲染。
  const narrativeVisibility = await loadNarrativeState(projectPath).then(
    (store) => narrativeVisibilitySummary(store) || undefined,
  ).catch((error) => {
    logDegradation("narrative visibility load failed, skipping", error, { sourceFailed: true })
    recordGap?.("narrativeVisibility", "datasource_error")
    return undefined
  })
  // TASK-W4-01: 市场热点雷达接入 context pack — 仅在 useInContext=true 且有信号时
  // 按热度与预算渲染；关闭开关或无信号 → undefined → 不渲染（字节级不变）。
  const marketRadar = await loadMarketRadarStore(projectPath).then(
    (store) => formatMarketRadarContext(store) || undefined,
  ).catch((error) => {
    logDegradation("market radar load failed, skipping", error, { sourceFailed: true })
    recordGap?.("marketRadar", "datasource_error")
    return undefined
  })
  return { worldBlueprint, narrativeVisibility, marketRadar }
}

export const TRIM_DROP_ORDER_FIELDS: ReadonlyArray<[keyof ContextPack, string]> = [
  ["graphSearchResults", "图谱检索"],
  ["searchResults", "检索结果"],
  ["references", "引用检索"],
  ["referenceBindings", "素材引用绑定"],
  ["relatedChapters", "关联章节"],
  ["marketRadar", "市场雷达"],
  ["communitySummaries", "社区摘要"],
  ["segmentSummaries", "段摘要"],
  ["kbReferences", "知识库引用"],
  ["recentChapterContents", "章节正文"],
  ["recentSummaries", "摘要"],
  ["characterAuras", "角色气质"],
  ["cognitionStates", "认知状态"],
  ["relatedSettings", "相关设定"],
  ["techniqueBlocks", "技法块"],
  ["previousChapterEnding", "上一章结尾"],
  ["timeline", "时间线"],
  ["characterStates", "人物状态"],
  ["foreshadowingStates", "伏笔状态"],
  ["soulDoc", "灵魂文档"],
  ["writingStyle", "写作风格"],
  ["voiceStyleGuide", "语音风格"],
  ["revisionDirectives", "修订指令"],
  ["nextChapterAdvice", "下章建议"],
  ["mustDo", "必须做"],
  ["chapterGoal", "章节目标"],
  ["recentStateDeltas", "状态变更"],
  ["narrativeVisibility", "叙事可见性"],
  ["worldBlueprint", "世界骨架"],
]

export interface Pass1TrimTarget {
  key: string
  isArray: boolean
  entry: { kind: string; label: string; chars: number }
}

export function applyPass1FieldTruncation(
  result: ContextPack,
  initialTotal: number,
  budget: number,
  removed: Array<{ kind: string; label: string; chars: number }>,
): { total: number; pass1Targets: Pass1TrimTarget[] } {
  let total = initialTotal
  const compressibleFields = TRIM_DROP_ORDER_FIELDS.filter(([key]) => !PROTECTED_COMPACT_FIELDS.has(key as string))
  const pass1Targets: Pass1TrimTarget[] = []
  const anyResult = result as unknown as Record<string, unknown>
  for (const [key, label] of compressibleFields) {
    if (total <= budget) break
    const value = result[key]
    if (Array.isArray(value) && value.length > 0) {
      const beforeLen = JSON.stringify(value).length
      const nextArr = [key === "recentChapterContents" || key === "recentSummaries" ? value[value.length - 1] : value[0]]
      const afterLen = JSON.stringify(nextArr).length
      const removedChars = Math.max(0, beforeLen - afterLen)
      total -= removedChars
      const entry = { kind: "array-truncate", label, chars: removedChars }
      removed.push(entry)
      pass1Targets.push({ key: key as string, isArray: true, entry })
      anyResult[key as string] = nextArr
    } else if (typeof value === "string" && value.length > 0) {
      const cut = Math.max(0, value.length - 2_000)
      anyResult[key as string] = value.slice(0, 2_000)
      total -= cut
      const entry = { kind: "string-truncate", label, chars: cut }
      removed.push(entry)
      pass1Targets.push({ key: key as string, isArray: false, entry })
    }
  }
  return { total, pass1Targets }
}

export interface Pass2CompactOptions {
  breaker?: CompactBreakerState
  canonRulesReserveChars?: number
  budgetExceededSinks?: BudgetExceededSinks
}

export function applyPass2CompactFallback(
  pack: ContextPack,
  result: ContextPack,
  pass1Targets: Pass1TrimTarget[],
  budget: number,
  initialTotal: number,
  excludeOutline: boolean,
  options?: Pass2CompactOptions,
): number {
  let total = initialTotal
  const compactInput: Record<string, string | undefined> = {}
  if (typeof result.task === "string" && result.task.length > 0) {
    compactInput.task = result.task
  }
  if (typeof result.canonRules === "string" && result.canonRules.length > 0) {
    compactInput.canonRules = result.canonRules
  }
  const hasChapterSummaries =
    Array.isArray(pack.recentSummaries) && pack.recentSummaries.some((s) => s.trim().length > 0)
  const compactTargets: Array<{
    key: string
    beforeVal: string
    asArray: boolean
    entry: { kind: string; label: string; chars: number }
  }> = []
  for (const { key, isArray, entry } of pass1Targets) {
    const value = (result as unknown as Record<string, unknown>)[key]
    if (!isArray) {
      const text = value as string
      compactInput[key] = text
      compactTargets.push({ key, beforeVal: text, asArray: false, entry })
    } else if (key === "recentChapterContents" && hasChapterSummaries) {
      const joined = (value as string[]).join("\n")
      if (joined.length > 0) {
        compactInput.recentChapterContents = joined
        compactTargets.push({ key, beforeVal: joined, asArray: true, entry })
      }
    }
  }
  const tokenBudget = Math.max(1, Math.floor(budget / charsPerTokenOfPack(result)))
  const compactResult = compactContextSections(compactInput, {
    tokenBudget,
    chapterSummaries: hasChapterSummaries ? pack.recentSummaries : undefined,
    restore: {
      task: result.task ?? "",
      outline: excludeOutline ? undefined : result.outline,
      characterStates: result.characterStates,
      chapterGoal: result.chapterGoal,
    },
    breaker: options?.breaker,
    canonRulesReserveChars: options?.canonRulesReserveChars,
    budgetExceededSinks: options?.budgetExceededSinks,
  })
  if (!compactResult.skipped && compactResult.level !== "none") {
    const anyResult = result as unknown as Record<string, unknown>
    for (const { key, beforeVal, asArray, entry } of compactTargets) {
      const nextVal = compactResult.sections[key]
      if (nextVal === beforeVal) continue
      const afterLen = nextVal === undefined ? 0 : nextVal.length
      const delta = Math.max(0, beforeVal.length - afterLen)
      if (nextVal === undefined) {
        anyResult[key] = asArray ? [] : ""
      } else {
        anyResult[key] = asArray ? [nextVal] : nextVal
      }
      total -= delta
      entry.chars += delta
    }
  }
  return total
}
