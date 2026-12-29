/**
 * context-engine-sections.ts — ContextPack 段落加载/拼装辅助与裁剪回退辅助函数。
 */

import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { BuildReadCache } from "./context-engine-temporal"
import { buildRevisionDirectives, type NovelRevisionFeedback } from "../review/revision-feedback"
import { renderTemporalCanonBlock, type TemporalFact } from "../memory/temporal-memory"
import {
  DataSourceRegistry,
  type ContextGapReason,
  type ContextRawData,
} from "./context-data-source"
import { getAllDataSources } from "./context-data-sources"
import {
  loadWorldBlueprint,
  worldBlueprintConstitutionToPromptFragment,
  worldBlueprintToPromptFragment,
} from "../planning/world-blueprint"
import { formatTimelineFileForContext, type TimelineFile } from "../planning/timeline"
import { loadNarrativeState } from "../planning/narrative-state"
import * as foreshadowingTracker from "../planning/foreshadowing-tracker"
import type { ForeshadowingStore } from "../planning/foreshadowing-tracker"
import { bookRulesToPromptFragment, normalizeBookRules } from "../planning/book-rules"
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
  ChapterGoalSection,
  ContextPack,
  DerivedStoreSections,
  RawSnapshotView,
  SummaryBasics,
} from "./context-engine-types"
import {
  formatSimulationCardPromptSection,
  resolvePreChapterSimulationCard,
  type PreChapterSimulationCard,
} from "./pre-chapter-simulation-card"
import {
  extractChapterArchetypeFingerprints,
  formatArchetypeFingerprintPromptSection,
  type ChapterArchetypeFingerprintReport,
} from "./chapter-archetype-fingerprint"

export function createLazyValidSnapshotsLoader(
  projectPath: string,
  readCache?: BuildReadCache,
): () => Promise<readonly ChapterSnapshot[]> {
  let pending: Promise<readonly ChapterSnapshot[]> | null = null
  return () => {
    if (pending === null) {
      pending = import("../chapter/chapter-ingest-history").then(({ loadValidMemorySnapshots }) =>
        loadValidMemorySnapshots(projectPath, undefined, readCache ? { readCache } : undefined),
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

/** 职责 3a：时间线（合并快照、降级时间线与 `.novel/timeline.json` 历法/年表真源，按行去重）。 */
export function resolveTimelineSection(
  rawData: ContextRawData,
  snapshots: RawSnapshotView,
  timelineStoreText = "",
): string {
  const base = joinNonEmpty([
    rawStrField(snapshots.timeline),
    rawStrField(rawData.fallbackTimeline),
  ], "\n\n")
  const extra = timelineStoreText.trim()
  if (!extra) return base
  if (!base) return extra
  const existingLines = new Set(base.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))
  const uniqueExtra = extra
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      return trimmed.length > 0 && !existingLines.has(trimmed)
    })
    .join("\n")
  return uniqueExtra ? joinNonEmpty([uniqueExtra, base], "\n\n") : base
}

type ContextGapRecorder = (field: string, reason: ContextGapReason) => void

/** 只读加载 `.novel/timeline.json` 并格式化为上下文片段（缺失/空串静默返回 ""）。 */
export async function loadTimelinePromptFragment(
  projectPath: string,
  readCache?: BuildReadCache,
  chapterNumber?: number,
  recordGap?: ContextGapRecorder,
): Promise<string> {
  const path = `${normalizePath(projectPath)}/.novel/timeline.json`
  try {
    const raw = readCache ? await readCache.readFile(path) : await readFile(path)
    if (!raw || !raw.trim()) return ""
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as Partial<TimelineFile>
    if (parsed?.version !== 1 || !Array.isArray(parsed.entries)) {
      recordGap?.("timeline", "datasource_error")
      return ""
    }
    return formatTimelineFileForContext(parsed as TimelineFile, chapterNumber)
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("ContextEngineSections", "loadTimelinePromptFragment failed, skipping", {
        path,
        error: toErrorMessage(err),
      })
      recordGap?.("timeline", "datasource_error")
    }
    return ""
  }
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

export async function loadBookRulesPromptFragment(
  projectPath: string,
  readCache?: BuildReadCache,
  recordGap?: ContextGapRecorder,
  chapterNumber?: number,
): Promise<string> {
  const rulesPath = `${normalizePath(projectPath)}/.novel/book-rules.json`
  try {
    const raw = readCache ? await readCache.readFile(rulesPath) : await readFile(rulesPath)
    if (!raw || !raw.trim()) return ""
    const rules = normalizeBookRules(JSON.parse(raw.replace(/^\uFEFF/, "")))
    if (!rules) {
      recordGap?.("bookRules", "datasource_error")
      return ""
    }
    return bookRulesToPromptFragment(rules, chapterNumber)
  } catch (err) {
    if (!isFileNotFoundError(err)) {
      logger.warn("ContextEngineSections", "loadBookRulesPromptFragment failed, skipping", {
        path: rulesPath,
        error: toErrorMessage(err),
      })
      recordGap?.("bookRules", "datasource_error")
    }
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

function dedupeTextBlocks(blocks: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of blocks) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    if (seen.has(trimmed)) continue
    // 若新块已完整包含在已有块中则跳过，避免大纲/章纲/推演绑定重复注入
    if (out.some((existing) => existing.includes(trimmed))) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/**
 * 职责 4：章节目标/合并大纲/修订指令（去重 chapterGoal/outline 重复段）。
 */
export function resolveChapterGoalSection(
  rawData: ContextRawData,
  chapterNumber: number | undefined,
): ChapterGoalSection {
  const outlineRaw = rawStrField(rawData.outline)
  const volumeRaw = rawStrField(rawData.volumeContext)
  const simBindingRaw = rawStrField(rawData.storySimulationBinding)
  const chapterOutlineRaw = rawStrField(rawData.chapterOutline)

  // 构建章节目标
  const chapterGoal = buildChapterGoal(
    outlineRaw,
    joinNonEmpty(dedupeTextBlocks([simBindingRaw, chapterOutlineRaw]), "\n\n"),
    chapterNumber,
  )

  // 合并大纲信息（跨块去重，避免 chapterOutline/simBinding 已被 outline 包含时重复注入）
  const mergedOutline = joinNonEmpty(
    dedupeTextBlocks([outlineRaw, volumeRaw, simBindingRaw, chapterOutlineRaw]),
    "\n\n",
  )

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
  const [worldSections, narrativeVisibility] = await Promise.all([
    loadWorldBlueprint(projectPath).then((bp) => {
      if (!bp) return { worldBlueprint: undefined, worldConstitution: undefined }
      const worldBlueprint = worldBlueprintToPromptFragment(bp) || undefined
      const worldConstitution = worldBlueprintConstitutionToPromptFragment(bp) || undefined
      return { worldBlueprint, worldConstitution }
    }).catch((error) => {
      logDegradation("world blueprint load failed, skipping", error, { sourceFailed: true })
      recordGap?.("worldBlueprint", "datasource_error")
      return { worldBlueprint: undefined, worldConstitution: undefined }
    }),
    loadNarrativeState(projectPath).then(
      (store) => narrativeVisibilitySummary(store) || undefined,
    ).catch((error) => {
      logDegradation("narrative visibility load failed, skipping", error, { sourceFailed: true })
      recordGap?.("narrativeVisibility", "datasource_error")
      return undefined
    }),
  ])
  return {
    worldBlueprint: worldSections.worldBlueprint,
    worldConstitution: worldSections.worldConstitution,
    narrativeVisibility,
  }
}

const TRIM_DROP_ORDER_FIELDS: ReadonlyArray<[keyof ContextPack, string]> = [
  ["graphSearchResults", "图谱检索"],
  ["searchResults", "检索结果"],
  ["references", "引用检索"],
  ["referenceBindings", "素材引用绑定"],
  ["relatedChapters", "关联章节"],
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
      // 按实际超额量裁剪（底线 2,000 字），NaN/负预算按 0 预算回退至 2,000 字底线 (#127.6)
      const effectiveBudget = Number.isFinite(budget) ? Math.max(0, budget) : 0
      const overage = Math.max(0, total - effectiveBudget)
      const floorLen = Math.min(value.length, 2_000)
      const maxRemovable = Math.max(0, value.length - floorLen)
      const cut = Math.min(maxRemovable, overage)
      if (cut > 0) {
        anyResult[key as string] = value.slice(0, value.length - cut)
        total -= cut
      }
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
): { total: number; restorePack?: string } {
  let total = initialTotal
  let restorePack: string | undefined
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
      task: pack.task ?? result.task ?? "",
      outline: excludeOutline ? undefined : (pack.outline ?? result.outline),
      characterStates: pack.characterStates ?? result.characterStates,
      chapterGoal: pack.chapterGoal ?? result.chapterGoal,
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
    const trimmedRestore = compactResult.restorePack.trim()
    if (trimmedRestore) {
      restorePack = trimmedRestore
    }
  }
  return { total, ...(restorePack ? { restorePack } : {}) }
}

/** Wave C 上下文增强（战前 X 光推演卡 + 近 3-5 章原型去重指纹；由原 context-engine-wave-c 折叠并入）。 */
export interface WaveCContextEnrichment {
  simulationCard: PreChapterSimulationCard | null
  simulationCardText: string
  archetypeFingerprints: ChapterArchetypeFingerprintReport | null
  archetypeFingerprintsText: string
}

async function loadArchetypeFingerprintsFromSnapshots(
  targetChapter: number | undefined,
  getSnapshots: (() => Promise<readonly ChapterSnapshot[]>) | undefined,
): Promise<ChapterArchetypeFingerprintReport | null> {
  if (!getSnapshots || targetChapter === undefined || !Number.isFinite(targetChapter) || targetChapter <= 1) {
    return null
  }
  try {
    const snapshots = await getSnapshots()
    if (!snapshots || snapshots.length === 0) return null
    const chapters = snapshots
      .filter((s) => Number.isFinite(s.chapterNumber) && s.chapterNumber < targetChapter)
      .map((s) => ({
        chapterNumber: s.chapterNumber,
        text: [s.summary, s.endingHook].filter(Boolean).join("\n"),
      }))
    return extractChapterArchetypeFingerprints(chapters, targetChapter, 5)
  } catch (err) {
    logger.warn("ContextEngineSections", "loadArchetypeFingerprints failed, degrading to null", {
      targetChapter,
      error: toErrorMessage(err),
    })
    return null
  }
}

/** 并行加载战前 X 光推演卡与近 3-5 章原型去重指纹。 */
export async function loadWaveCContextEnrichment(
  projectPath: string,
  targetChapter: number | undefined,
  getSnapshots?: () => Promise<readonly ChapterSnapshot[]>,
): Promise<WaveCContextEnrichment> {
  const [simulationCard, archetypeFingerprints] = await Promise.all([
    resolvePreChapterSimulationCard(projectPath, targetChapter),
    loadArchetypeFingerprintsFromSnapshots(targetChapter, getSnapshots),
  ])
  return {
    simulationCard,
    simulationCardText: formatSimulationCardPromptSection(simulationCard),
    archetypeFingerprints,
    archetypeFingerprintsText: formatArchetypeFingerprintPromptSection(archetypeFingerprints),
  }
}

/** 将 Wave C 增强结果按非空原则挂载到 ContextPack（空数据零写入、字节级不变）。 */
export function applyWaveCEnrichmentToPack(
  pack: ContextPack,
  waveC: WaveCContextEnrichment | undefined,
): void {
  if (!waveC) return
  if (waveC.simulationCard && waveC.simulationCardText) {
    pack.simulationCardData = waveC.simulationCard
    pack.simulationCard = waveC.simulationCardText
  }
  if (waveC.archetypeFingerprints && waveC.archetypeFingerprintsText) {
    pack.archetypeFingerprintsData = waveC.archetypeFingerprints
    pack.archetypeFingerprints = waveC.archetypeFingerprintsText
  }
}
