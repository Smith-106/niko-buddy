import { readFile, } from "@/commands/fs"
import { listEntityFiles } from "./entity-subdir-resolver"
// G2（D1/BG-1）：条件路由源 A 改读 outline-model sidecar 的 chapter.entities 字段。
// 只走 loadOutlineModel（内部 readFile + typeof/JSON.parse 双守卫）；不得改用存在性探测
//（conditional-routing.spec.ts 未 mock 该 API，会走真实 Tauri invoke 在 node 抛错）。
import { loadOutlineModel } from "./outline-model-store"
import { flattenOutlineChapters } from "./outline-model"
import { } from "@/lib/search"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { getWikiStorePort } from "./host-port"
import { parseFrontmatter } from "@/lib/frontmatter"
import { sampleTruthFoldDrift, type ChapterSnapshot } from "./chapter-ingest"
import {
  readEmotionalArcsText,
  readSubplotBoardText,
  readResourceLedgerText,
  readEmotionLedgerText,
  readAuraEvolutionText,
  type ContextProjectionReadOptions,
} from "./context-derived-stores"
import {
  rerankActiveEntitiesByTemporalFacts,
  type TemporalFact,
} from "./temporal-memory"
import { auditTemporalFactsStatus, temporalEmptySoftGapRef } from "./temporal-facts-audit"
import { } from "./projection-status-ledger"
import { buildCharacterAuraContext } from "./character-aura"
import { buildReferenceContext, type ReferenceContextResult } from "@/lib/reference/search"
import { loadHardInjectForContextBuild } from "./context-retrieval"
import { resolveBuildReferencePackPath } from "./reference-pack-default"
import type { FileNode } from "@/types/wiki"
import {
  type ContextBuildSession,
  type ContextGapReason,
  type ContextLoadContext,
  type ContextRawData,
} from "./context-data-source"
import { computeContextBudget, } from "@/lib/context-budget"
import { buildContextUsage } from "@/lib/context-usage"
import { loadUserMemoryForProject } from "@/lib/user-memory/session"
import { loadStyleExemplars, pickTopKExemplars, type StyleExemplar } from "./style-exemplars-loader"
import { mountDualModeExemplarsToContext } from "./style-drift-guard"
import { reportRoutingROI } from "./context-telemetry"
import { collectKbMetricsLive } from "./kb-observability"
import {
  buildRelatedChapters,
  buildAppearancesFromSnapshots,
  findOverdueForeshadowing,
  relatedChaptersToContextText,
} from "./related-chapters"
import * as foreshadowingTracker from "./foreshadowing-tracker"
import type { ForeshadowingStore } from "./foreshadowing-tracker"
import { } from "./chapter-utils"
import { loadSanitizedReferenceBindings } from "./reference-binding"
import { auditContextPackFieldWithGap } from "./prompt-injection-auditor"
import { } from "./canon-graph-client"
import { } from "./craft/technique-compiler"
import type { } from "./craft/technique-compiler"
import type { BudgetExceededSinks, CompactBreakerState } from "./context-compact"
import type { loadPersistedCommunitySummaries as loadPersistedCommunitySummariesType } from "./community-summary"

import type {
  BuildContextOptions,
  ContextEntity,
  ContextPack,
  ProjectionTexts,
  RawSnapshotView,
  RelatedChaptersContextInput,
  RelatedChaptersContextResult,
  SourceTimingsMs,
  TrimResult,
} from "./context-engine-types"
export type {
  BuildContextOptions,
  ChapterGoalSection,
  ContextEntity,
  ContextPack,
  DerivedStoreSections,
  ProjectionTexts,
  RawSnapshotView,
  RelatedChaptersContextInput,
  RelatedChaptersContextResult,
  SourceTimingsMs,
  SummaryBasics,
  TrimResult,
} from "./context-engine-types"

import { truncateActiveEntitiesByBudget } from "./context-entity-budget"
export { truncateActiveEntitiesByBudget, type ContextEntity as ContextEntityBudget } from "./context-entity-budget"

import {
  charsPerTokenOfPack,
  extractSceneCharacters,
} from "./context-pack-format-helpers"
export {
  charsPerTokenOfPack,
  extractSceneCharacters,
  narrativeVisibilitySummary,
} from "./context-pack-format-helpers"

import {
  applyPass1FieldTruncation,
  applyPass2CompactFallback,
  applyTemporalFactsToCanonRules,
  createDataSourceRegistry,
  createLazyValidSnapshotsLoader,
  formatForeshadowingTrackerForChapter,
  loadBookRulesPromptFragment,
  normalizeRawSnapshots,
  rawStrField,
  resolveAuraMatchingText,
  resolveChapterGoalSection,
  resolveDerivedStoreSections,
  resolveForeshadowingSection,
  resolveSummaryBasics,
  resolveTimelineSection,
} from "./context-engine-sections"
export {
  applyTemporalFactsToCanonRules,
  normalizeRawSnapshots,
  resolveAuraMatchingText,
  resolveChapterGoalSection,
  resolveDerivedStoreSections,
  resolveForeshadowingSection,
  resolveSummaryBasics,
  resolveTimelineSection,
} from "./context-engine-sections"

/**
 * R2-W09 / 契约 3：构造携带显式 IC-02 `load_failed` gap 的降级空上下文包。
 * 供深章流水线（safeBuildChapterContextPack）与聊天面板（chat-panel-context-assembly）共用，
 * 避免构建失败后静默返回无 gap 裸空包。
 */
export function createEmptyContextPackWithGap(
  task: string,
  ref = "context_pack_build",
  reason: ContextGapReason = "datasource_error",
): ContextPack {
  const pack = emptyPack(task)
  pack.gaps = [
    {
      type: reason === "temporal_history_unavailable" ? "unavailable" : "load_failed",
      ref,
      reason,
      originalLength: 0,
      retainedLength: 0,
    },
  ]
  return pack
}

/**
 * R2-W09 / 契约 3：判定上下文包是否因构建期整包失败而降级为空包。
 * 单数据源局部失败不触发本判定；仅整包构建失败（context_pack_build / chat_context_pack）命中。
 */
export function hasContextPackLoadFailure(
  pack: ContextPack | null | undefined,
): boolean {
  return Boolean(
    pack?.gaps?.some(
      (g) =>
        g.type === "load_failed"
        && (g.ref === "context_pack_build" || g.ref === "chat_context_pack"),
    ),
  )
}

/**
 * R2-W06：per-build 隔离会话取代模块级全局可变态与 buildMutex 串行排队。
 * 并发两次 buildContextPack 各自持有独立 ContextBuildSession（gaps + budget），
 * 天然隔离、零串包。
 */
export async function buildContextPack(
  projectPath: string,
  task: string,
  chapterNumber?: number,
  options: BuildContextOptions = {},
): Promise<ContextPack> {
  return buildContextPackUnlocked(projectPath, task, chapterNumber, options)
}

async function buildContextPackUnlocked(
  projectPath: string,
  task: string,
  chapterNumber?: number,
  options: BuildContextOptions = {},
): Promise<ContextPack> {
  const pp = normalizePath(projectPath)
  const novelMode = options.novelMode ?? getWikiStorePort().getState().novelMode
  if (!novelMode) {
    return emptyPack(task)
  }

  const resolvedChapterNumber = chapterNumber ?? extractChapterNumberFromTask(task)
  const llmConfig = options.llmConfig ?? getWikiStorePort().getState().llmConfig
  const buildBudget = computeContextBudget(llmConfig.maxContextSize, resolvedChapterNumber)
  const session = createContextBuildSession(buildBudget)

  const novelConfig = options.novelConfig ?? getWikiStorePort().getState().novelConfig
  const resolvedReferencePackPath =
    options.referencePackPath !== undefined || novelConfig.dualKbRoutingEnabled
      ? await resolveBuildReferencePackPath(pp, options.referencePackPath)
      : undefined
  const contextOptions: BuildContextOptions =
    resolvedReferencePackPath !== undefined
      ? { ...options, novelConfig, referencePackPath: resolvedReferencePackPath }
      : { ...options, novelConfig }
  const context = buildLoadContext(pp, task, resolvedChapterNumber, contextOptions, session)

  const registry = createDataSourceRegistry()
  const timings: SourceTimingsMs = { wiki: 0, canon: 0, technique: 0 }
  const timedSource = async <T>(slot: keyof SourceTimingsMs, run: () => Promise<T>): Promise<T> => {
    const startedAt = performance.now()
    try {
      return await run()
    } finally {
      timings[slot] = performance.now() - startedAt
    }
  }
  const [rawData, canonSource, techniqueText] = await Promise.all([
    timedSource("wiki", () => registry.loadAll(context)),
    timedSource("canon", () => loadCanonSourceFacts(pp, context.chapterNumber ?? 0)),
    timedSource("technique", () => loadTechniqueBlocks(pp)),
  ])
  logger.info("ContextEngine", "context-pack 三源并行装配计时", { ...timings })

  const enrichment = await loadPackEnrichmentSources({
    pp,
    task,
    context,
    options,
    rawData,
    temporalFactsPreloaded: canonSource.current,
    session,
    novelConfig,
    resolvedReferencePackPath,
  })
  return finalizeBuiltContextPack({
    pp,
    context,
    options,
    session,
    novelConfig,
    canonSource,
    techniqueText,
    timings,
    ...enrichment,
  })
}

async function loadPackEnrichmentSources(params: {
  pp: string
  task: string
  context: ContextLoadContext
  options: BuildContextOptions
  rawData: Record<string, unknown>
  temporalFactsPreloaded: TemporalFact[] | null
  session: ContextBuildSession
  novelConfig: NonNullable<BuildContextOptions["novelConfig"]>
  resolvedReferencePackPath: string | undefined
}): Promise<{
  pack: ContextPack
  activeEntities: ContextEntity[]
  relatedChaptersText: string
  referencesResult: ReferenceContextResult | null
  hardInjectResult: Awaited<ReturnType<typeof loadHardInjectForContextBuild>> | null
}> {
  const { pp, task, context, options, rawData, temporalFactsPreloaded, session, novelConfig, resolvedReferencePackPath } = params
  const foreshadowingLoadPromise = foreshadowingTracker.loadForeshadowingTracker(pp)
  void foreshadowingLoadPromise.catch((err) => { logger.warn("ContextEngine", "foreshadowing tracker preload failed", { error: toErrorMessage(err) }); return undefined })
  const foreshadowingStorePromise: Promise<ForeshadowingStore | null> = foreshadowingLoadPromise.catch((error) => {
    logDegradation("foreshadowing tracker load failed, skipping structured injection", error, { sourceFailed: true })
    session.recordGap("foreshadowingStates", "datasource_error")
    return null
  })
  const relatedChaptersPromise =
    novelConfig.relatedChaptersEnabled
      ? (async (): Promise<string> => {
          try {
            const foreshadowing = await foreshadowingLoadPromise
            const snapshots = await loadAllSnapshots(pp).catch((err) => { logger.warn("ContextEngine", "loadAllSnapshots failed in related-chapters build", { error: toErrorMessage(err) }); return [] as ChapterSnapshot[] })
            return buildRelatedChaptersContext({
              currentChapter: context.chapterNumber ?? 0,
              chapterOutline: typeof rawData.chapterOutline === "string" ? rawData.chapterOutline : "",
              foreshadowing,
              snapshots,
            }).text
          } catch (error) {
            logDegradation("related-chapters context build failed, skipping injection", error, { sourceFailed: true })
            return ""
          }
        })()
      : Promise.resolve("")
  const referencesPromise =
    novelConfig.referenceEnabled
      ? (async (): Promise<ReferenceContextResult | null> => {
          try {
            return await buildReferenceContext(pp, task, {
              chapterNumber: context.chapterNumber,
              ...(options.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
              ...(options.embeddingConfig !== undefined ? { embeddingConfig: options.embeddingConfig } : {}),
              ...(options.rerankConfig !== undefined ? { rerankConfig: options.rerankConfig } : {}),
              ...(options.llmConfig !== undefined ? { llmConfig: options.llmConfig } : {}),
            })
          } catch (error) {
            logDegradation("reference context build failed, skipping injection", error, { sourceFailed: true })
            session.recordGap("references", "datasource_error")
            return null
          }
        })()
      : Promise.resolve(null)
  const hardInjectPromise = novelConfig.hardInjectEnabled
    ? loadHardInjectForContextBuild({
        pp,
        task,
        chapterNumber: context.chapterNumber,
        novelConfig,
        options,
        hardInjectCapChars: session.budget?.hardInjectionBudget.capChars,
        resolvedReferencePackPath,
        resolveReferencePackPath: resolveBuildReferencePackPath,
      })
    : Promise.resolve(null)
  const [pack, exemplars, activeEntities, relatedChaptersText, referencesResult, hardInjectResult] = await Promise.all([
    buildContextPackFromRawData(rawData as ContextRawData, context, temporalFactsPreloaded, foreshadowingStorePromise),
    novelConfig.exemplarEnabled
      ? loadStyleExemplars(pp).then((all) => pickTopKExemplars(all)).catch((error) => {
          logger.warn("ContextEngine", "style exemplars load failed", { error: toErrorMessage(error) })
          logDegradation("style exemplars load failed, skipping injection", error, { sourceFailed: true })
          return [] as StyleExemplar[]
        })
      : Promise.resolve([] as StyleExemplar[]),
    novelConfig.conditionalRoutingEnabled
      ? selectActiveEntities(pp, {
          chapterNumber: context.chapterNumber,
          outline: joinNonEmpty([typeof rawData.outline === "string" ? rawData.outline : "", typeof rawData.chapterOutline === "string" ? rawData.chapterOutline : ""], "\n\n"),
          sceneCharacters: extractSceneCharacters(rawData),
        }).catch((error) => {
          logger.warn("ContextEngine", "conditional entity routing failed", { error: toErrorMessage(error) })
          logDegradation("conditional entity routing failed, skipping injection", error, { sourceFailed: true })
          return [] as ContextEntity[]
        })
      : Promise.resolve([] as ContextEntity[]),
    relatedChaptersPromise,
    referencesPromise,
    hardInjectPromise,
  ])
  mountDualModeExemplarsToContext(pack, exemplars)
  return { pack, activeEntities, relatedChaptersText, referencesResult, hardInjectResult }
}

async function finalizeBuiltContextPack(params: {
  pp: string
  context: ContextLoadContext
  options: BuildContextOptions
  session: ContextBuildSession
  novelConfig: NonNullable<BuildContextOptions["novelConfig"]>
  canonSource: Awaited<ReturnType<typeof loadCanonSourceFacts>>
  techniqueText: string
  timings: SourceTimingsMs
  pack: ContextPack
  activeEntities: ContextEntity[]
  relatedChaptersText: string
  referencesResult: ReferenceContextResult | null
  hardInjectResult: Awaited<ReturnType<typeof loadHardInjectForContextBuild>> | null
}): Promise<ContextPack> {
  const { pp, context, options, session, novelConfig, canonSource, techniqueText, timings, pack, activeEntities, relatedChaptersText, referencesResult, hardInjectResult } = params
  pack.gaps = session.collectGaps()
  pack.relatedChapters = relatedChaptersText
  const rawReferencesText = referencesResult?.text ?? ""
  if (referencesResult && referencesResult.truncated) {
    pack.gaps.push({ type: "truncated", ref: "references", reason: "budget_exceeded", originalLength: rawReferencesText.length + 1, retainedLength: rawReferencesText.length })
  }
  pack.references = auditContextPackFieldWithGap("references", rawReferencesText, pack.gaps)
  if (referencesResult && referencesResult.cause === "load_failed") {
    pack.gaps.push({
      type: "load_failed",
      ref: "references",
      reason: "datasource_error",
      originalLength: 0,
      retainedLength: 0,
    })
  }
  if (hardInjectResult) {
    pack.hardInject = hardInjectResult.hardInject.length > 0 ? hardInjectResult.hardInject : undefined
    pack.hardInjectUsage = hardInjectResult.usage
    if (hardInjectResult.gaps.length > 0) {
      pack.kbRoutingGaps = hardInjectResult.gaps
      for (const gap of hardInjectResult.gaps) {
        const isBudget = gap.message.includes("budget_exceeded") || gap.collection === "hardInject"
        pack.gaps.push({
          type: isBudget ? "truncated" : "load_failed",
          ref: gap.collection,
          reason: isBudget ? "budget_exceeded" : "datasource_error",
          originalLength: 0,
          retainedLength: 0,
        })
      }
    }
    if (hardInjectResult.kbReferences && hardInjectResult.kbReferences.length > 0) {
      pack.kbReferences = hardInjectResult.kbReferences
    }
  }
  let referenceBindingsText = ""
  try {
    referenceBindingsText = await loadSanitizedReferenceBindings(pp, context.chapterNumber ?? 0)
  } catch (error) {
    logDegradation("reference bindings load failed, skipping injection", error, { sourceFailed: true })
    pack.gaps.push({ type: "load_failed", ref: "referenceBindings", reason: "datasource_error", originalLength: 0, retainedLength: 0 })
    referenceBindingsText = ""
  }
  pack.referenceBindings = auditContextPackFieldWithGap("referenceBindings", referenceBindingsText, pack.gaps) || undefined
  pack.formerFacts = canonSource.former.length > 0 ? canonSource.former : undefined
  pack.techniqueBlocks = techniqueText || undefined
  pack.sourceTimingsMs = timings
  const reranked = novelConfig.temporalFactsEnabled
    ? rerankActiveEntitiesByTemporalFacts(activeEntities, pack.temporalFacts ?? null, context.chapterNumber ?? 0)
    : activeEntities
  const wired = truncateActiveEntitiesByBudget(reranked, session.budget?.activeEntitiesBudget, context.chapterNumber ?? 0)
  pack.activeEntities = wired.entities
  if (wired.gap) pack.gaps.push(wired.gap)
  const chNum = context.chapterNumber ?? 0
  const temporalAudit = auditTemporalFactsStatus({
    enabled: novelConfig.temporalFactsEnabled === true,
    chapterNumber: chNum,
    facts: pack.temporalFacts ?? null,
  })
  if (temporalAudit.level === "empty_soft") {
    logger.warn("ContextEngine", temporalAudit.message, {
      chapterNumber: chNum,
      factCount: temporalAudit.factCount,
    })
  }
  if (temporalAudit.shouldRecordGap) {
    pack.gaps.push({
      type: "load_failed",
      ref: temporalEmptySoftGapRef(chNum),
      reason: "datasource_error",
      originalLength: 0,
      retainedLength: 0,
    })
  }
  reportRoutingROI(pp, {
    pack,
    activeEntities,
    chapterNumber: context.chapterNumber,
    conditionalRoutingEnabled: novelConfig.conditionalRoutingEnabled,
  }, options.telemetrySink)
  /* v8 ignore next -- 台账 context-engine.ts L491：loadUserMemoryForProject（user-memory/session.ts L39-51）内部 loadUserMemory（store.ts L15-35）自带 try/catch，读失败/解析失败一律返回 createDefaultStore，从不 reject */
  const userMemoryStore = await loadUserMemoryForProject(pp).catch((err) => { logger.warn("ContextEngine", "loadUserMemoryForProject failed", { error: toErrorMessage(err) }); return null })
  if (session.budget) {
    pack.contextUsage = buildContextUsage(session.budget, userMemoryStore)
  }
  let driftSample: { driftCount: number; driftedFiles: string[] } | null = null
  try {
    driftSample = await sampleTruthFoldDrift(pp)
  } catch (err) {
    logger.warn("ContextEngine", "sampleTruthFoldDrift failed", { error: toErrorMessage(err) })
    driftSample = null
  }
  pack.kbMetrics = await collectKbMetricsLive({
    projectPath: pp,
    sources: { truthFoldDrift: driftSample ? driftSample.driftCount : null, hardInjectionBudgetUsage: pack.hardInjectUsage ? pack.hardInjectUsage.ratio : null, gapReportRate: pack.gaps?.length ?? null },
  })
  return pack
}

/** 构建加载上下文配置 */
function buildLoadContext(
  projectPath: string,
  task: string,
  chapterNumber?: number,
  options: BuildContextOptions = {},
  session?: ContextBuildSession,
): ContextLoadContext {
  // ISS-20260709-023 (DC-7) 渐进式 DI: 注入优先, 缺省回退 store（向后兼容）
  const novelConfig = options.novelConfig ?? getWikiStorePort().getState().novelConfig
  const revisionFeedbackWindowConfig = options.revisionFeedbackWindowConfig ?? getWikiStorePort().getState().revisionFeedbackWindowConfig
  const llmConfig = options.llmConfig ?? getWikiStorePort().getState().llmConfig

  return {
    projectPath,
    task,
    chapterNumber: chapterNumber ?? extractChapterNumberFromTask(task),
    maxContextSize: llmConfig.maxContextSize,
    novelConfig,
    llmConfig,
    embeddingConfig: options.embeddingConfig,
    rerankConfig: options.rerankConfig,
    ...(options.offlineMode !== undefined ? { offlineMode: options.offlineMode } : {}),
    ...(options.referencePackPath !== undefined ? { referencePackPath: options.referencePackPath } : {}),
    buildSession: session,
    config: {
      recentSummaryWindow: novelConfig.recentSummaryWindow > 0 ? novelConfig.recentSummaryWindow : 8,
      searchTopK: novelConfig.searchTopK > 0 ? novelConfig.searchTopK : 5,
      snapshotLookback: 3,
      revisionFeedbackWindowConfig,
    },
    recordGap: session ? session.recordGap : recordDatasourceLoadFailure,
    getSharedValidSnapshots: createLazyValidSnapshotsLoader(projectPath),
  }
}

/**
 * 职责 2 前半：五投影 store 文本并行预取
 * （原 PERF-NEW-04 Promise.all 逐字搬迁；各 store 独立）。
 */
export async function loadProjectionTexts(projectPath: string, options?: ContextProjectionReadOptions): Promise<ProjectionTexts> {
  // PERF-NEW-04: pre-fetch the four projection-store texts in parallel
  // before joinNonEmpty (was 3 serial readFile IPC round-trips inside the
  // array literal). The stores are independent.
  const sharedOptions: ContextProjectionReadOptions | undefined =
    options?.beforeChapter !== undefined
    && Number.isInteger(options.beforeChapter)
    && options.beforeChapter > 0
    && options.preloadedSnapshots === undefined
      ? { ...options, preloadedSnapshots: createLazyValidSnapshotsLoader(projectPath) }
      : options
  const [emotionalText, subplotText, resourceText, emotionLedgerText, auraEvolutionText] = await Promise.all([
    readEmotionalArcsText(projectPath, sharedOptions),
    readSubplotBoardText(projectPath, sharedOptions),
    readResourceLedgerText(projectPath, sharedOptions),
    readEmotionLedgerText(projectPath, sharedOptions),
    readAuraEvolutionText(projectPath, sharedOptions),
  ])
  return { emotionalText, subplotText, resourceText, emotionLedgerText, auraEvolutionText }
}

/**
 * 职责 2 后半：人物状态拼装（原 characterStates joinNonEmpty 逐字搬迁）。
 */
export function resolveCharacterStates(
  rawData: ContextRawData,
  snapshots: RawSnapshotView,
  projections: ProjectionTexts,
): string {
  return joinNonEmpty([
    rawStrField(snapshots.characterStates),
    rawStrField(rawData.fallbackCharacterStates),
    // R4 (S4 / ANL-013): emotional-arcs projection injected as protected-tier
    // canon — character emotion is part of character state. Loaded directly
    // from the .novel/emotional-arcs.json store (same pattern as
    // readCognitionStates). Empty when no arcs recorded (backward compatible).
    projections.emotionalText,
    // A19 emotion-ledger pilot (NovelForge-v5 移植): 情绪债务账本注入为
    // protected-tier canon — 机械层零 LLM 算术产出的 netValue/history 文本化
    // 结果，LLM 只读不推断。与 emotional-arcs 互补（弧线 beat vs 债务净值），
    // 不重叠。空 store 渲染 ''（向后兼容 — 未接入时不注入）。
    projections.emotionLedgerText,
    // A19 借鉴点 #3: P14 画像漂移历史注入 (机械字段 diff 文本化, LLM 只读)。
    // 与 emotional-arcs/emotion-ledger 互补不重叠。空 store 渲染 '' (写入端未接入
    // 时不注入, backward compatible)。
    projections.auraEvolutionText,
    // MAINT-002 (TASK-008): subplot-board + resource-ledger projections
    // injected as protected-tier canon alongside emotional-arcs — active
    // subplots and current item holders are load-bearing for the current
    // chapter (renderer docstrings: subplot-board.ts:70, resource-ledger.ts:78
    // say 'protected-tier context'). Empty stores render '' (backward
    // compatible — no injection when unwired).
    projections.subplotText,
    projections.resourceText,
  ], "\n\n")
}

async function buildContextPackFromRawData(
  rawData: ContextRawData,
  context: ContextLoadContext,
  temporalFactsPreloaded: TemporalFact[] | null,
  foreshadowingStorePromise?: Promise<ForeshadowingStore | null>,
): Promise<ContextPack> {
  // ISS-20260709-035: rawData 已是类型化契约 —— 动态载荷经 normalize 入口
  // 收窄（行为与 any 时代字节级一致：缺失/非 string → ""/[]）。下沉 helper
  // 内 rawStrField/rawStrArrField 与原内联三 helper 语义同一。
  const snapshots = normalizeRawSnapshots(rawData)

  // 职责 1：摘要/正文/delta/上章结尾
  const { recentSummaries, recentChapterContents, recentStateDeltas, previousChapterEnding } =
    resolveSummaryBasics(rawData, snapshots)

  // 职责 2：投影预取 + 伏笔库预取并行 + 人物状态拼装
  const [projections, foreshadowingStore] = await Promise.all([
    loadProjectionTexts(context.projectPath, {
      beforeChapter: context.chapterNumber,
      recordGap: context.recordGap,
      preloadedSnapshots: context.getSharedValidSnapshots,
    }),
    foreshadowingStorePromise ?? Promise.resolve(null),
  ])
  const characterStates = resolveCharacterStates(rawData, snapshots, projections)
  
  // 职责 3：时间线 + 伏笔（持久化 foreshadowing-tracker 过滤未来埋设章并入 protected foreshadowingStates）
  const timeline = resolveTimelineSection(rawData, snapshots)
  const trackerForeshadowingText = formatForeshadowingTrackerForChapter(
    foreshadowingStore,
    context.chapterNumber,
  )
  const foreshadowingStates = resolveForeshadowingSection(rawData, snapshots, trackerForeshadowingText)

  // 职责 4：章节目标 + 合并大纲 + 修订指令
  const { chapterGoal, mergedOutline, revisionDirectives } =
    resolveChapterGoalSection(rawData, context.chapterNumber)

  // 构建角色氛围上下文（依赖其他数据）
  const characterAuraPromise = buildCharacterAuraContext(context.projectPath, context.task, {
    matchingText: resolveAuraMatchingText(rawData, snapshots, chapterGoal),
  }).catch((error) => {
    logDegradation("character aura context build failed, degrading to empty", error, { sourceFailed: true })
    context.recordGap?.("characterAuras", "datasource_error")
    return ""
  })

  // 职责 5：时序 canon 基线（含只读 .novel/book-rules.json 治理约束）+ 社区摘要并发（temporal 预载直传消费）。
  const targetChapter = context.chapterNumber ?? 0
  const rawCanonRules = rawStrField(rawData.canonRules)
  const temporalFactsPromise = Promise.resolve(temporalFactsPreloaded)
  const communityPromise = loadCommunitySummaryText(context.projectPath, {
    novelConfig: context.novelConfig,
  })
  const bookRulesPromise = loadBookRulesPromptFragment(context.projectPath)

  const [characterAuras, temporalFacts, communitySummaries, bookRulesFragment] = await Promise.all([
    characterAuraPromise,
    temporalFactsPromise,
    communityPromise,
    bookRulesPromise,
  ])
  const baseCanonRules = bookRulesFragment
    ? joinNonEmpty([rawCanonRules, bookRulesFragment], "\n\n")
    : rawCanonRules
  const canonRules = applyTemporalFactsToCanonRules(baseCanonRules, temporalFacts, targetChapter)

  // 职责 7：派生 stores（世界骨架/叙事可见性）
  const derivedStores = await resolveDerivedStoreSections(context.projectPath, context.recordGap)

  // 职责 6：最终装配
  return {
    task: context.task,
    chapterGoal,
    outline: mergedOutline,
    recentChapterContents,
    recentSummaries,
    previousChapterEnding,
    characterStates,
    soulDoc: rawStrField(rawData.soulDoc),
    characterAuras,
    cognitionStates: rawStrField(rawData.cognitionText),
    foreshadowingStates,
    timeline,
    relatedSettings: rawStrField(rawData.relatedSettings),
    canonRules,
    // G6：项目级不变基线，供稳定缓存段使用（见 ContextPack.canonRulesBase 注释）。
    canonRulesBase: baseCanonRules,
    writingStyle: rawStrField(rawData.writingStyle),
    voiceStyleGuide: rawStrField(rawData.voiceStyleGuide) || undefined,
    searchResults: rawStrField(rawData.searchResults),
    graphSearchResults: rawStrField(rawData.graphSearchResults),
    communitySummaries: communitySummaries || undefined,
    segmentSummaries: rawStrField(rawData.segmentSummaries) || undefined,
    worldBlueprint: derivedStores.worldBlueprint,
    narrativeVisibility: derivedStores.narrativeVisibility,
    marketRadar: derivedStores.marketRadar,
    mustDo: buildMustDo(chapterGoal, previousChapterEnding, foreshadowingStates),
    mustAvoid: buildMustAvoid(canonRules, timeline, characterStates),
    nextChapterAdvice: buildNextChapterAdvice({
      chapterGoal,
      recentSummaries,
      previousChapterEnding,
      foreshadowingStates,
      timeline,
      searchResults: rawStrField(rawData.searchResults),
    }),
    revisionDirectives,
    gaps: [],
    temporalFacts,
    recentStateDeltas,
  }
}

import {
  buildMustAvoid,
  buildMustDo,
  buildNextChapterAdvice,
  extractChapterNumberFromTask,
  joinNonEmpty,
} from "./context-task-brief-builders"
export {
  buildChapterGoal,
  buildMustAvoid,
  buildMustDo,
  buildNextChapterAdvice,
  extractChapterGoal,
  extractChapterNumberFromTask,
  joinNonEmpty,
  mergeForeshadowingSignals,
  selectLookbackChapterNumbers,
  type NextChapterAdviceInput,
} from "./context-task-brief-builders"

/**
 * 实体名归一（sidecar 字段寻址专用）：NFKC + trim。
 * 全角/半角与首尾空白会造成假不匹配；不改 ContextEntity.entityId 形状，也不参与 rank 计算。
 */
function normalizeEntityName(value: string): string {
  return value.normalize("NFKC").trim()
}

const ENTITY_READ_CONCURRENCY = 16

export async function selectActiveEntities(
  pp: string,
  hints: { chapterNumber?: number; outline: string; sceneCharacters: string },
): Promise<ContextEntity[]> {
  let files: FileNode[]
  try {
    // listEntityFiles 聚合 entities/ 子目录+顶层散装（物理分层双态兼容），
    // 返回 {name:slug, path}；包回 FileNode 形状供下游读取。
    files = (await listEntityFiles(pp)).map((f) => ({ name: `${f.name}.md`, path: f.path, is_dir: false }))
  } catch (err) {
    // entities 目录不存在（项目未摄取过任何章节）— 优雅降级返回空。
    logger.warn("ContextEngine", "selectActiveEntities listEntityFiles failed", { error: toErrorMessage(err) })
    return []
  }

  const mdFiles = files.filter((f) => !f.is_dir && f.name.toLowerCase().endsWith(".md"))
  if (mdFiles.length === 0) return []

  // K-6：按 ENTITY_READ_CONCURRENCY=16 分批并行读取 entity page 内容（保序、防无界并发打满 IPC）。
  const contents: Array<{ path: string; content: string } | null> = []
  for (let i = 0; i < mdFiles.length; i += ENTITY_READ_CONCURRENCY) {
    const batch = mdFiles.slice(i, i + ENTITY_READ_CONCURRENCY)
    const batchResults = await Promise.all(
      batch.map(async (f) => {
        try {
          return { path: f.path, content: await readFile(f.path) }
        } catch (err) {
          logger.warn("ContextEngine", "selectActiveEntities readFile failed, skipping entity page", {
            path: f.path,
            error: toErrorMessage(err),
          })
          return null
        }
      }),
    )
    contents.push(...batchResults)
  }

  const chapterN = hints.chapterNumber
  // 双源匹配文本：chapter outline mentions + scene characters。
  const outlineText = hints.outline ?? ""
  const sceneCharactersText = hints.sceneCharacters ?? ""
  // 源 A 升级（D1/BG-1）：从 outline 文本 substring 猜测 → sidecar 的 chapter.entities 字段寻址。
  // 章定位用 flattenOutlineChapters 后按 `chapter`（= 全局章号）单值匹配：恰 1 命中才采信，
  // 0 或 ≥2 命中一律回退旧文本路径（hints 里没有 volume，findOutlineChapter 需卷号，用不了）。
  // sidecar 不可读/损坏/章号缺省 → chapterEntities 保持 null，行为与改前逐字节等价。
  let chapterEntities: string[] | null = null
  if (typeof chapterN === "number" && Number.isFinite(chapterN)) {
    try {
      const loaded = await loadOutlineModel(pp)
      const model = loaded.model
      if (model) {
        const hits = flattenOutlineChapters(model).filter((chapter) => chapter.chapter === chapterN)
        if (hits.length === 1) {
          // R-13 防御层：entities 非 string[]（如 "张三"）不得交给 `.some` 抛 TypeError；
          // 非数组置 null 走文本回退，元素级非 string 一律过滤。
          const rawEntities: unknown = hits[0].entities
          chapterEntities = Array.isArray(rawEntities)
            ? rawEntities.filter((name): name is string => typeof name === "string")
            : null
          // R-05 记账：空数组与 null 同路回退（孵化器真实形态章 entities 恒为 []）。
          if (chapterEntities && chapterEntities.length === 0) {
            logger.warn("ContextEngine", "outline-model 该章未列 entities，回退 outline 文本匹配", {
              chapterNumber: chapterN,
            })
          }
        } else if (hits.length > 1) {
          // 卷内章号重启导致多卷都有同一章号：无法判定归属，退回文本匹配并记账。
          logger.warn("ContextEngine", "outline-model 章号歧义，回退文本匹配", {
            chapterNumber: chapterN,
            hits: hits.length,
          })
        }
      }
    } catch (err) {
      // sidecar 读取/解析异常不得抛到 buildContextPack（也不能新增 status.json 写路径）。
      logger.warn("ContextEngine", "selectActiveEntities loadOutlineModel failed", { error: toErrorMessage(err) })
      chapterEntities = null
    }
  }
  const matchSource = (entityName: string): boolean => {
    /* v8 ignore next */
    if (!entityName || entityName.length < 1) return false
    // 源 A：有 sidecar 章节实体时走字段寻址（精确匹配），否则回退 outline 文本 mentions。
    // R-05：空数组必须与 null 同路回退（`[]` 对 `if` 是 truthy，旧写法会把回退整段跳过）。
    if (chapterEntities && chapterEntities.length > 0) {
      const target = normalizeEntityName(entityName)
      if (chapterEntities.some((name) => normalizeEntityName(name) === target)) return true
    } else if (outlineText.includes(entityName)) {
      return true
    }
    // 源 B（scene characters）：entity name 出现在 characterStates 文本中。
    if (sceneCharactersText.includes(entityName)) return true
    return false
  }

  const matched: ContextEntity[] = []
  for (const entry of contents) {
    if (!entry) continue
    const fm = parseFrontmatter(entry.content).frontmatter
    const name = typeof fm?.title === "string" ? fm.title : ""
    const type = typeof fm?.type === "string" ? fm.type : "entity"
    const rawTags = fm?.tags
    const tags: string[] = Array.isArray(rawTags)
      ? rawTags.filter((t): t is string => typeof t === "string")
      : typeof rawTags === "string"
        ? rawTags.split(",").map((t) => t.trim()).filter(Boolean)
        : []
    if (!name) continue
    if (!matchSource(name)) continue
    matched.push({ entityId: entry.path, name, type, tags })
  }

  // 零 entity 优雅降级：双源匹配为空时回退全量（加性原则，不减少上下文）+ warning。
  if (matched.length === 0) {
    // P1-IMP-13: 分级记录（RECOVERABLE — 路由采源零命中，回退全量）
    logDegradation("conditional routing matched zero entities, falling back to all entities (additive — no context reduced)", undefined, { sourceFailed: true })
    return contents.filter(Boolean).map((entry) => {
      const fm = parseFrontmatter(entry!.content).frontmatter
      const name = typeof fm?.title === "string" ? fm.title : ""
      const type = typeof fm?.type === "string" ? fm.type : "entity"
      const rawTags = fm?.tags
      const tags: string[] = Array.isArray(rawTags)
        ? rawTags.filter((t): t is string => typeof t === "string")
        : typeof rawTags === "string"
          ? rawTags.split(",").map((t) => t.trim()).filter(Boolean)
          : []
      return { entityId: entry!.path, name, type, tags }
    }).filter((e) => e.name.length > 0)
  }

  // token 预算内 entity 优先级：主线 > 配角 > 背景层级（relevance tags）。
  // 同时用 location:chapter-N tag 提升当前章节关联的 entity。
  const relevanceRank = (e: ContextEntity): number => {
    let rank = 1 // 默认配角层级
    const tagStr = (e.tags ?? []).join(" ")
    if (tagStr.includes("relevance:high")) rank = 0 // 主线
    else if (tagStr.includes("relevance:low")) rank = 2 // 背景
    // location:chapter-N 匹配当前章节 → 提升至主线层级。
    if (chapterN && tagStr.includes(`location:chapter-${chapterN}`)) rank = 0
    return rank
  }
  matched.sort((a, b) => relevanceRank(a) - relevanceRank(b))

  return matched
}
// F8（Round-8 评估）：检索簇已拆至 ./context-retrieval（巨石拆分第 3 步）。
// 本模块是检索簇的唯一定义点；以下 re-export 保持既有 import 面
//（外部 spec 消费不动）。ISS-20260709-031 后 context-data-sources 已直连
// 定义源模块（./context-retrieval / ./context-engine-outline /
// ./context-task-brief-builders），不再经由本模块中转——单向依赖，消环。
// 端夏校准：检索模块内的向量门控截断记账经 __setGapRecorderForTests 注入
// 的 gapSink 进入 engine 的 build 作用域缓冲（IC-02）。同名 wrapper 只在
// build 期（contextGapsActive）转发 recorder；直接调用（单测/脚本）走无记账
// 原函数——与改前 contextGapsActive=false 默认一致，行为零变化。
import {
  searchRelevantContentUnified as searchRelevantContentUnifiedImpl,
  runVectorSearchForContext as runVectorSearchForContextImpl,
  __setGapRecorderForTests,
  type ContextRetrievalOptions,
} from "./context-retrieval"
// ── 分层裁剪/来源装载/时序 memo/大纲读取子模块（P1 巨文件拆分）──────────────
// SECTION_PRIORITY 与 gap 契约抽离到 context-engine-gaps.ts；
// canon 事实/技法块/快照装载抽离到 context-engine-technique-sources.ts；
// 时序事实 memo 抽离到 context-engine-temporal.ts；大纲读取族抽离到
// context-engine-outline.ts。对外导出面不变（下方 import + 逐项 re-export）。
import {
  contextGaps,
  createContextBuildSession,
  getContextGapsActive,
  logDegradation,
  recordDatasourceLoadFailure,
} from "./context-engine-gaps"
export type { ContextBuildSession, ContextGap, SourceTier } from "./context-engine-gaps"
export { collectContextGaps, createContextBuildSession, resetContextGaps } from "./context-engine-gaps"
export type { ContextRetrievalOptions } from "./context-retrieval"
import {
  loadCanonSourceFacts,
  loadTechniqueBlocks,
} from "./context-engine-technique-sources"
export { orderTechniqueBlocksByPreference } from "./context-engine-technique-sources"
import {
  __resetTemporalFactsCacheForTests,
} from "./context-engine-temporal"
import { loadAllSnapshots } from "./context-engine-temporal"
export type { LayeredRecallMode, ContextPackToPromptOptions } from "./context-engine-prompt"
export { contextPackToPrompt, canonRulesDelta, splitCanonRules, renderCanonRulesBaseForStablePrefix } from "./context-engine-prompt"
export {
  loadTemporalFactsCached,
  clearTemporalFactsCache,
  __resetTemporalFactsCacheForTests,
} from "./context-engine-temporal"
import {
  emptyPack,
} from "./context-engine-outline"
export {
  readOutlineContent,
  pickChapterOutlineByNumber,
  readChapterOutlineContent,
} from "./context-engine-outline"

export {
  computeIrrelevantRatio,
  searchGraphRelevantContent,
} from "./context-retrieval"
/**
 * ISS-20260709-038 去孪生：非 Unified 实现已删（见 context-retrieval 别名；生产零调用）。
 * 本 wrapper 保留作包容转发——gap 注入语义与 Unified wrapper 一字不差，直转 Unified。
 * @deprecated 直接使用 `searchRelevantContentUnified`。
 */
export async function searchRelevantContent(
  pp: string,
  task: string,
  chapterNumber: number | undefined,
  limit: number,
  options: ContextRetrievalOptions = {},
): Promise<string> {
  return searchRelevantContentUnified(pp, task, chapterNumber, limit, options)
}
export async function searchRelevantContentUnified(
  pp: string,
  task: string,
  chapterNumber: number | undefined,
  limit: number,
  options: ContextRetrievalOptions = {},
): Promise<string> {
  if (options.buildSession || !getContextGapsActive()) {
    return searchRelevantContentUnifiedImpl(pp, task, chapterNumber, limit, options)
  }
  __setGapRecorderForTests(contextGaps, true)
  try {
    return await searchRelevantContentUnifiedImpl(pp, task, chapterNumber, limit, options)
  } finally {
    __setGapRecorderForTests(null, false)
  }
}
export async function runVectorSearchForContext(
  pp: string,
  query: string,
  limit: number,
  options: ContextRetrievalOptions = {},
): Promise<{ title: string; snippet: string; path: string }[]> {
  if (options.buildSession || !getContextGapsActive()) {
    return runVectorSearchForContextImpl(pp, query, limit, options)
  }
  __setGapRecorderForTests(contextGaps, true)
  try {
    return await runVectorSearchForContextImpl(pp, query, limit, options)
  } finally {
    __setGapRecorderForTests(null, false)
  }
}

// ============================================================================
// S2a (roadmap R06): 四维反查融合进 context-engine
//
// buildRelatedChaptersContext: 组合 related-chapters 四维反查 + 伏笔逾期
// finding, 生成可注入 ContextPack 的文本 (与 searchRelevantContentUnified 互补:
// 后者做内容检索, 本函数做跨章结构反查)。
// ============================================================================

/**
 * 构建四维反查上下文 (伏笔/出场/状态/关系 + 逾期 finding)。
 * appearances 未提供时可用 snapshots 构造; 两者皆无则跳过对应维度。
 */
export function buildRelatedChaptersContext(
  input: RelatedChaptersContextInput,
): RelatedChaptersContextResult {
  const related = buildRelatedChapters(
    {
      currentChapter: input.currentChapter,
      chapterOutline: input.chapterOutline,
      foreshadowing: input.foreshadowing,
      appearances: input.appearances ?? (input.snapshots ? buildAppearancesFromSnapshots(input.snapshots) : []),
      stateChanges: input.stateChanges ?? [],
      relationships: input.relationships ?? [],
    },
    input.options,
  )
  const overdueFindings = findOverdueForeshadowing(
    input.foreshadowing,
    input.currentChapter,
    input.options,
  )
  const relatedText = relatedChaptersToContextText(related)
  const findingText = overdueFindings.length > 0
    ? `伏笔逾期提醒:\n${overdueFindings.map((f) => `- ${f.finding}`).join("\n")}`
    : ""
  const text = [relatedText, findingText].filter(Boolean).join("\n\n")
  return { related, overdueFindings, text }
}

/**
 * RV-009 量纲换算（与 contextPackToPrompt 同源 CJK 加权口径）：
 * 纯 ASCII 4 字符/token，纯中文 1.5 字符/token，按实际 CJK 占比混合换算。
 * 返回 pack 内容对应的平均 chars/token，供 token 量级预算换算为字符。
 */

export function trimContextPack(
  pack: ContextPack,
  budgetChars: number,
  options?: {
    excludeOutline?: string | boolean
    budgetUnit?: "chars" | "tokens"
    breaker?: CompactBreakerState
    canonRulesReserveChars?: number
    budgetExceededSinks?: BudgetExceededSinks
  },
): TrimResult {
  const excludeOutline = Boolean(options?.excludeOutline)
  const budget =
    options?.budgetUnit === "tokens" ? Math.floor(budgetChars * charsPerTokenOfPack(pack)) : budgetChars
  const dump = JSON.stringify(pack)
  const prompt = [pack.task, ...(excludeOutline ? [] : [pack.outline]), pack.soulDoc].filter(Boolean).join("\n\n")
  if (dump.length <= budget) {
    return {
      pack,
      removed: [],
      remainingChars: dump.length,
      prompt,
      originalChars: dump.length,
      finalChars: dump.length,
      trimmedChars: 0,
      trimmedFields: [],
    }
  }
  const removed: Array<{ kind: string; label: string; chars: number }> = []
  const result: ContextPack = { ...pack }
  const pass1 = applyPass1FieldTruncation(result, dump.length, budget, removed)
  let total = pass1.total
  if (total > budget && budget > 0) {
    total = applyPass2CompactFallback(pack, result, pass1.pass1Targets, budget, total, excludeOutline, options)
  }
  const finalDump = JSON.stringify(result)
  return {
    pack: result,
    removed,
    remainingChars: Math.max(0, total),
    prompt: [result.task, ...(excludeOutline ? [] : [result.outline]), result.soulDoc].filter(Boolean).join("\n\n"),
    originalChars: dump.length,
    finalChars: finalDump.length,
    trimmedChars: Math.max(0, dump.length - finalDump.length),
    trimmedFields: removed.map((r) => r.label),
  }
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
  } catch (err) {
    logger.warn("ContextEngine", "loadCommunitySummaryText failed, degrading to empty", {
      projectPath,
      error: toErrorMessage(err),
    })
    return ""
  }
}
