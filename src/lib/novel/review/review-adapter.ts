import { getFileModifiedTime } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { buildPromptCacheKey } from "@/lib/prompt-cache-key"
import type { LlmConfig, NovelConfig } from "@/types/app-config"
import { getWikiStorePort } from "../host-port"
import { getOutputLanguage, buildLanguageReminder } from "@/lib/output-language"
import { logger, toErrorMessage, validateSeverity } from "@/lib/utils"
import { buildContextPack, type ContextPack } from "../context/context-engine"
import { buildCharacterAuraContext } from "../character/character-aura"
import { resolveNovelModel } from "../tools/model-resolver"
import { slopScore, classifySlop, slopReportToText, detectCharacterActions, characterActionsToText } from "../de-ai/mechanical-slop-detector"
import { detectAntiAiDimensionSignals, hasCalibratedSlopBlockEvidence } from "../de-ai/mechanical-slop-dimensions"
import type { AntiAiPoolLike } from "../packs/anti-ai-mech-pack"
import type { SharedTextFeatures } from "../packs/shared-text-features"
import { getBuiltInAntiAiPool } from "../de-ai/anti-ai-shadow-telemetry"
import type { DimensionReviewResult, SixReviewDimensionKey } from "./dimension-review-adapter"
import {
  evaluatePostReviewWithCorePacks,
  evaluatePreflightWithCorePacks,
} from "./review-pack-bridge"
import { hasUsableLlm } from "@/lib/has-usable-llm"
// TASK-008 (GRL-011 Decision 4.3): deterministic-continuity-engine 是纯函数零 IO 零 LLM
// 引擎, 由审查层薄包装调用产 ContinuityFinding[], 映射 NovelReviewResult type
// 'consistency_mechanical' (TASK-006 已加入 CONSISTENCY_REVIEW_TYPES set, 经
// resolveDecisionGateKey 归 consistency gate P0)。守门控优先级 Consistency(P0):
// critical 映射 severity:'error' 经 collectBlockingIssues 阻断 approve。
import {
  applyOverrides,
  checkContinuity,
  buildReadonlyStoreFromInput,
  DEFAULT_CONTINUITY_CONFIG,
  summarizeContinuityFindings,
  toConsistencyReviewResult,
  type ContinuityInput,
  type ContinuityFinding,
  type ContinuityOverrideStore,
} from "./deterministic-continuity-engine"
// TASK-010 (GRL-011 Decision 7.2): continuity 观测层 metric sink — 薄包装层在引擎
// 执行后调 collectContinuityMetric 记录 count+ms+gate (CWE-532: 只记统计不记正文)。
// 同 flushMetrics atomic 模式持久化 .novel/continuity-metrics.jsonl。
import { collectContinuityMetric, flushContinuityMetrics, type ContinuityMetric } from "@/lib/llm-client"
// G3 override 写入端接线 (AC-006.5): loadContinuityOverrides try/catch 降级, 失败
// 返 undefined 走 rawFindings 原路径不阻断审查 (复用 projection-store catch 降级
// 模式, 守 fold_rebuildable)。dismissFinding writehook 经此读端消费闭环。
import { loadContinuityOverrides } from "./continuity-overrides-store"
// 薄包装 load 结构化 store (Decision 2.3 idempotent try/catch 降级)。loader 内部已
// catch 返空 store (character-state/foreshadowing-tracker) 或走 createAtomicJsonStore
// (subplot-board), 不再额外包 try/catch — 复用 loader 内建降级守 fold_rebuildable。
import { loadForeshadowingTracker } from "../planning/foreshadowing-tracker"
import { loadSubplotBoard } from "../planning/subplot-board"
import { runBookRulesMechanicalPreflight } from "../planning/book-rules"
import { loadCharacterStates } from "../character/character-state"
import { listSnapshots, loadSnapshot } from "../chapter/chapter-ingest"
import { mergeChapterPhysicalSlices } from "./physical-continuity-extractor"
import { runAuditTriadPreflight } from "./review-audit-triad"
import {
  clampReviewStageTimeoutMs,
  runReviewStage,
  toError,
  type NovelReviewCallbacks,
} from "./review-stage-runner"
// M10-2 桥接：prompt 纯组装块（门控键解析/维度常量/分段/canon 模态/prompt 组装）
// 已剥至 ./review-prompt-assembly（零 IO 零 LLM，无新依赖）；splitChapterForReview
// 供内部 reviewChapter 复用，re-export 保对外 import 面（符号名与签名不变）。
import { buildReviewPrompt, splitChapterForReview, resolveReviewGateKey } from "./review-prompt-assembly"
import { sliceChapterForReview } from "../chapter/chapter-window"
import { resolvePromptOverrideTemplate } from "../skills/prompt-overrides-store"
import {
  combinePacks,
  runRuleStack,
  type RuleDefinition,
  type RulePackDefinition,
  type StackRunResult,
} from "../governance/rule-stack"
import type { AuditDimensionId, GateKey } from "./audit-taxonomy"
export {
  CORR108_LEGACY_ANTI_AI_REVIEW_TYPES,
  CORR108_LEGACY_CONSISTENCY_REVIEW_TYPES,
  REVIEW_PAYLOAD_JSON_SCHEMA,
  REVIEW_PAYLOAD_TYPE_ENUM,
  buildCanonModalityContext,
  buildReviewPrompt,
  resolveAuditDimensionId,
  resolveReviewGateKey,
} from "./review-prompt-assembly"
export {
  appendAuditFindings,
  checkConsistency,
  runAuditTriadPreflight,
  type AuditTriadPreflightOptions,
} from "./review-audit-triad"
export {
  REVIEW_STAGE_TIMEOUT_DEFAULT_MS,
  ReviewParseError,
  clampReviewStageTimeoutMs,
  isReviewParseError,
  parseReviewPayloadWithGate,
  type NovelReviewCallbacks,
} from "./review-stage-runner"

export interface NovelReviewResult {
  severity: "error" | "warning" | "info"
  type: string
  /**
   * 可选规范 37 维审计维度 ID（`AuditDimensionId`）：供机械/连续性检测器等上游透传
   * 精确维度归属（如 `consistency_mechanical` 携带 `timeline_consistency`），使下游
   * `resolveAuditDimensionId` 与门控升级逻辑无需依赖弱类型字符串猜测。additive 可选。
   */
  dimensionId?: AuditDimensionId
  message: string
  evidence: string
  relatedMemory: string
  suggestion: string
  /**
   * 连续性 finding 透传元数据 (G2 DD-2): 仅 consistency_mechanical type 的 result 携带
   * (由 deterministic-continuity-engine.toConsistencyReviewResult 填充)。LLM 审查结果
   * 无此字段 (undefined) — additive 可选, 零行为变更。供 review-view dismiss UI 消费
   * (subtype/ref/chapter, ref 作稳定跨检测 dismiss key)。
   * 类型用宽松 string subtype (非 ContinuityFindingSubtype literal) 避免 review-adapter
   * 依赖引擎模块 (守模块边界)。
   */
  continuityMeta?: {
    subtype: string
    ref: string
    chapter: number
    missingField?: string
  }
}

// M10-2：门控键解析与审查 stage runner / 审计三口诀已分别剥至独立模块，
// 并由文件顶部 re-export 维持对外 import 面。
export interface ReviewChapterOptions extends NovelReviewCallbacks {
  /**
   * Reports completion only for a successful semantic review covering the full body.
   */
  onSemanticReviewCompleted?: () => void
  /**
   * 复用调用方已构建好的上下文包，避免审稿内部重复 buildContextPack
   * （含一次重复的检索 / 向量 / 图谱计算）。深度章节生成会把阶段1建好的
   * contextPack 传进来。未提供时回退到内部自行构建。
   */
  contextPack?: ContextPack
  /**
   * 轻量审查模式：只审查角色一致性相关维度（人设、动机、记忆库、认知、秘密），
   * 用于返修后复审，降低 token 消耗。默认 false 走全量审查。
   */
  characterOnly?: boolean
  /**
   * 53 号报告 P0-3 接线① additive: 题材 (genre) 透传 buildReviewPrompt,
   * 按 selectAuditDimensions(genre) 裁剪 Quality 维度激活集 (Consistency+
   * Anti-AI 恒全, 守门控优先级)。缺省 undefined → 现状全量 37 维零行为变更。
   */
  genre?: string
  /**
   * ISS-20260709-023 (DC-7) 渐进式 DI: 可选 store 字段注入。传入时直接
   * 使用, 不再读 useWikiStore.getState()；缺省时回退到 store 保持向后兼容。
   * 逐步消除 lib 层对 useWikiStore 的直接耦合, 使函数可脱离 UI store 独立测试。
   */
  llmConfig?: LlmConfig
  novelConfig?: NovelConfig
  novelMode?: boolean
  /**
   * R2-W08：可选传入当前书目角色名列表供机械行为重复检测归因；
   * 缺省时自动从 `loadCharacterStates(projectPath)` 读取（失败降级 `[]`）。
   */
  characterNames?: readonly string[]
  /**
   * ISS-20260719-002 (option C1 真接线): 调用方已先行跑过
   * runContinuityMechanicalPreflight 拿到的结果 (用于 runFullReviewWithSixDim
   * 启动 6-dim 前先跑一次机械预检, 同一份结果同时注入 6-dim 的
   * priorReviewResults 激活 continuity 短路 + reviewChapter 此处跳过内部重跑,
   * 消除 PERF-NEW-06 并行架构下的重复 4-store load + snapshot fold)。未提供
   * 时回退到内部自行跑 (向后兼容, 不破坏现有调用方)。additive-only。
   */
  injectedContinuityResults?: NovelReviewResult[]
  /**
   * 调用方已先行跑过 runBookRulesMechanicalPreflight 拿到的 `.novel/book-rules.json`
   * P0 机械预检结果（避免 runFullReviewWithSixDim 并行预检重复读盘）。
   */
  injectedBookRulesResults?: NovelReviewResult[]
  /**
   * 调用方已先行跑过 runWorldConstraintMechanicalPreflight 拿到的世界约束
   * P0 机械预检结果（避免重复检查，且 P0 error 可在 reviewChapter 内短路 LLM 审查）。
   */
  readonly injectedWorldConstraintResults?: NovelReviewResult[]
  /**
   * G4：调用方已先行跑过 runFactCheckMechanicalPreflight 拿到的事实核查结果
   * （序数/境界回退或快照 blocking 级矛盾以 P0 error 前置短路语义审查）。
   */
  readonly injectedFactCheckResults?: NovelReviewResult[]
  /** 可选：进程内运行期 LLM 请求归因 ID，透传至 RequestOverrides.traceRunId。 */
  traceRunId?: string
  /** 可选：是否终局章（透传 rule-stack 终局升格：quality warning → error）。 */
  isFinale?: boolean
  /** 可选：接收 rule-stack 门控评估快照。 */
  onRuleStackResult?: (stackResult: StackRunResult) => void
  /** 可选：上游六维评审结果，接入 T24 quality-six-dim-pack 参与 post-eval 规则栈输出。 */
  sixDimResults?: Partial<Record<SixReviewDimensionKey, DimensionReviewResult>>
}

// 审计三口诀与 stage runner 主体分别位于 ./review-audit-triad 和 ./review-stage-runner

export interface ContinuityPreflightPrefetchedSources {
  foreshadowing?:
    | Awaited<ReturnType<typeof loadForeshadowingTracker>>
    | Promise<Awaited<ReturnType<typeof loadForeshadowingTracker>>>
  subplotBoard?:
    | Awaited<ReturnType<typeof loadSubplotBoard>>
    | Promise<Awaited<ReturnType<typeof loadSubplotBoard>>>
  characterStates?:
    | Awaited<ReturnType<typeof loadCharacterStates>>
    | Promise<Awaited<ReturnType<typeof loadCharacterStates>>>
  /** #163.3：可选会话级快照缓存，复用已读盘快照避免重复 IPC。 */
  snapshotCache?: Map<number, Awaited<ReturnType<typeof loadSnapshot>>>
}

const SNAPSHOT_PREFLIGHT_LOAD_CONCURRENCY = 10
const SNAPSHOT_READ_CACHE_TTL_MS = 60_000
const MAX_SNAPSHOT_READ_CACHE_ENTRIES = 1024

interface SnapshotReadCacheEntry {
  snapshot: Awaited<ReturnType<typeof loadSnapshot>>
  mtimeMs: number
  cachedAt: number
}

const snapshotReadCache = new Map<string, SnapshotReadCacheEntry>()

registerProjectResetCallback("novel:review-snapshot-read-cache", () => {
  snapshotReadCache.clear()
})

function buildSnapshotJsonPath(projectPath: string, chapterNumber: number): string {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const prefix = chapterNumber < 0
    ? `outline-${String(Math.abs(chapterNumber)).padStart(3, "0")}`
    : String(chapterNumber).padStart(3, "0")
  return `${pp}/.novel/snapshots/${prefix}.snapshot.json`
}

async function probeSnapshotMtimeMs(jsonPath: string): Promise<number | null> {
  try {
    const mtime = await getFileModifiedTime(jsonPath)
    return typeof mtime === "number" && Number.isFinite(mtime) && mtime > 0 ? mtime : null
  } catch (err) {
    logger.warn("continuity-engine", "probeSnapshotMtimeMs skipped cache", {
      path: jsonPath,
      error: toErrorMessage(err),
    })
    return null
  }
}

async function loadSnapshotWithReadCache(
  projectPath: string,
  chapterNumber: number,
  sessionCache?: Map<number, Awaited<ReturnType<typeof loadSnapshot>>>,
): Promise<Awaited<ReturnType<typeof loadSnapshot>>> {
  if (sessionCache?.has(chapterNumber)) return sessionCache.get(chapterNumber) ?? null
  const jsonPath = buildSnapshotJsonPath(projectPath, chapterNumber)
  const mtimeMs = await probeSnapshotMtimeMs(jsonPath)
  const now = Date.now()
  if (mtimeMs !== null) {
    const cached = snapshotReadCache.get(jsonPath)
    if (cached && cached.mtimeMs === mtimeMs && now - cached.cachedAt < SNAPSHOT_READ_CACHE_TTL_MS) {
      snapshotReadCache.delete(jsonPath)
      snapshotReadCache.set(jsonPath, cached)
      sessionCache?.set(chapterNumber, cached.snapshot)
      return cached.snapshot
    }
  }
  const loaded = await loadSnapshot(projectPath, chapterNumber)
  if (mtimeMs !== null) {
    if (snapshotReadCache.size >= MAX_SNAPSHOT_READ_CACHE_ENTRIES) {
      const oldestKey = snapshotReadCache.keys().next().value
      if (oldestKey !== undefined) snapshotReadCache.delete(oldestKey)
    }
    snapshotReadCache.set(jsonPath, { snapshot: loaded, mtimeMs, cachedAt: now })
  }
  sessionCache?.set(chapterNumber, loaded)
  return loaded
}

async function mapSnapshotsWithBoundedConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workers = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex
        nextIndex += 1
        results[idx] = await worker(items[idx]!)
      }
    }),
  )
  return results
}

async function collectContinuityPreflightInput(
  projectPath: string,
  chapterNumber: number,
  chapterText?: string,
  prefetchedSources?: ContinuityPreflightPrefetchedSources,
): Promise<{
  foreshadowingStore: Awaited<ReturnType<typeof loadForeshadowingTracker>>
  characterStateStore: Awaited<ReturnType<typeof loadCharacterStates>>
  continuityInput: ContinuityInput
  overrideStore: ContinuityOverrideStore | undefined
}> {
  // 并发 load 4 路 store 与 overrideStore（支持外部预取复用以消除双读，idempotent 降级返空 store）
  const [foreshadowingStore, subplotBoard, characterStateStore, snapshotNumbers, overrideStore] =
    await Promise.all([
      prefetchedSources?.foreshadowing !== undefined
        ? Promise.resolve(prefetchedSources.foreshadowing)
        : Promise.resolve().then(() => loadForeshadowingTracker(projectPath)),
      prefetchedSources?.subplotBoard !== undefined
        ? Promise.resolve(prefetchedSources.subplotBoard)
        : Promise.resolve().then(() => loadSubplotBoard(projectPath)),
      prefetchedSources?.characterStates !== undefined
        ? Promise.resolve(prefetchedSources.characterStates)
        : Promise.resolve().then(() => loadCharacterStates(projectPath)),
      Promise.resolve().then(() => listSnapshots(projectPath)),
      Promise.resolve()
        .then(() => loadContinuityOverrides(projectPath))
        .then((store) => (!store || store.overrides.length === 0 ? undefined : store))
        .catch((err) => {
          logger.warn(
            "continuity-engine",
            `override store load degraded: ${toErrorMessage(err)}`,
          )
          return undefined
        }),
    ])
  const validSnapshotNumbers = [...new Set(
    snapshotNumbers.filter((n) => Number.isSafeInteger(n) && n > 0 && n <= chapterNumber),
  )].sort((a, b) => a - b)
  const snapshotCache = prefetchedSources?.snapshotCache
  const loadedSnapshots = await mapSnapshotsWithBoundedConcurrency(
    validSnapshotNumbers,
    SNAPSHOT_PREFLIGHT_LOAD_CONCURRENCY,
    (n) => loadSnapshotWithReadCache(projectPath, n, snapshotCache),
  )
  const snapshots = loadedSnapshots.filter(
    (s): s is NonNullable<typeof s> =>
      s !== null && Number.isSafeInteger(s.chapterNumber) && s.chapterNumber > 0,
  )

  const baseInput: ContinuityInput = {
    foreshadowing: foreshadowingStore.items,
    subplots: subplotBoard.items,
    characters: characterStateStore.characters,
    snapshots,
    currentChapter: chapterNumber,
  }
  const mergedSlices =
    snapshots.length > 0 || chapterText?.trim()
      ? mergeChapterPhysicalSlices(snapshots, chapterText, chapterNumber)
      : null
  const continuityInput: ContinuityInput = mergedSlices
    ? {
        ...baseInput,
        ...(chapterText?.trim() ? { chapterText } : {}),
        ...(mergedSlices.timelineEvents.length > 0 ? { timelineEvents: mergedSlices.timelineEvents } : {}),
        ...(mergedSlices.barrierEvents.length > 0 ? { barrierEvents: mergedSlices.barrierEvents } : {}),
        ...(mergedSlices.presenceEvents.length > 0 ? { presenceEvents: mergedSlices.presenceEvents } : {}),
        ...(mergedSlices.containerEvents.length > 0 ? { containerEvents: mergedSlices.containerEvents } : {}),
        ...(mergedSlices.setCountSnapshots.length > 0 ? { setCountSnapshots: mergedSlices.setCountSnapshots } : {}),
        ...(mergedSlices.characterClaims.length > 0 ? { characterClaims: mergedSlices.characterClaims } : {}),
      }
    : {
        ...baseInput,
        ...(chapterText?.trim() ? { chapterText } : {}),
      }
  return { foreshadowingStore, characterStateStore, continuityInput, overrideStore }
}

async function recordContinuityPreflightObservability(
  findings: readonly ContinuityFinding[],
  rawFindings: readonly ContinuityFinding[],
  startMs: number,
  readOnly?: boolean,
): Promise<void> {
  const summary = summarizeContinuityFindings(findings)
  const rawSummary = summarizeContinuityFindings(rawFindings)
  const overridesHit = Math.max(0, rawSummary.critical + rawSummary.warning - (summary.critical + summary.warning))
  logger.warn(
    "continuity-engine",
    `found ${summary.total} findings (critical:${summary.critical}, warning:${summary.warning}, info:${summary.info}, data_gap:${summary.data_gap})`,
  )
  // Wave A KPI: CED soft density (never product hard gate; log-only here).
  try {
    const { computeCedReport } = await import("./ced-report")
    const ced = computeCedReport({
      findings,
      // preflight has no chapter body; density uses floor denom inside report
      wordCountEstimate: 8000,
    })
    logger.warn("ced-soft", ced.summaryLine)
  } catch {
    // non-fatal
  }
  if (!readOnly) {
    const metric: ContinuityMetric = {
      execution_ms: Date.now() - startMs,
      critical_count: summary.critical,
      high_count: 0,
      warning_count: summary.warning,
      data_gap_count: summary.data_gap,
      overrides_hit: overridesHit,
      short_circuit_hits: 0,
      engine_error_count: 0,
      gate: "consistency",
      timestamp: new Date().toISOString(),
    }
    collectContinuityMetric(metric)
  }
}

/**
 * TASK-008 (GRL-011): deterministic-continuity-engine 审查层薄包装。
 *
 * 薄包装 load 结构化 store (loadForeshadowingTracker/loadSubplotBoard/
 * loadCharacterStates + snapshots via listSnapshots/loadSnapshot), 组装
 * ContinuityInput, 经 buildReadonlyStoreFromInput 转 ReadonlyStore 调
 * checkContinuity (纯函数零 IO 零 LLM), 映射产出的
 * ContinuityFinding[] 为 NovelReviewResult[]。loader 内部 catch 降级返空 store
 * (fold_rebuildable), 故不再额外包 try/catch。snapshots 需独立 load (引擎用于
 * subplot lastSeenChapter fold 反推)。
 *
 * severity 映射 (对齐 grill-report.md line 127 Constraint):
 *   critical (dead_character_state/overdue_thread) → severity:'error' (阻断 approve)
 *   high (dormant_thread/absent_character/unresolved_foreshadowing) → severity:'warning' (提醒不阻断)
 *   warning → severity:'warning'
 *   info (data_gap) → severity:'info' (非阻断仅可见标注)
 *
 * chapterNumber 缺失 (undefined) 时无法算章号 gap, 返空数组跳过引擎 (不阻断审查)。
 * 引擎异常 catch 产单一 consistency_mechanical severity:'error' engine_error finding
 * 按 P0 Fail-Closed 阻断审查，禁止 LLM 覆盖连续性引擎崩溃。logger 双参 scope='continuity-engine'。
 */
async function runContinuityMechanicalPreflightDetailed(
  projectPath: string,
  chapterNumber?: number,
  options?: {
    chapterText?: string
    readOnly?: boolean
    includeNonBlockingAudit?: boolean
    prefetchedSources?: ContinuityPreflightPrefetchedSources
  },
): Promise<{ reviewResults: NovelReviewResult[]; rawFindings: ContinuityFinding[] }> {
  if (chapterNumber === undefined || chapterNumber < 1) {
    return { reviewResults: [], rawFindings: [] }
  }
  const startMs = Date.now()
  try {
    const { foreshadowingStore, characterStateStore, continuityInput, overrideStore } =
      await collectContinuityPreflightInput(
        projectPath,
        chapterNumber,
        options?.chapterText,
        options?.prefetchedSources,
      )
    // #163.3：单跑 checkContinuity 并原地应用 applyOverrides，消除 450 章重复全量双跑开销。
    const store = buildReadonlyStoreFromInput(continuityInput)
    const rawFindings = checkContinuity(store, DEFAULT_CONTINUITY_CONFIG)
    const findings =
      overrideStore && overrideStore.overrides.length > 0
        ? applyOverrides(rawFindings, overrideStore.overrides)
        : rawFindings
    await recordContinuityPreflightObservability(findings, rawFindings, startMs, options?.readOnly)
    const auditResults = await runAuditTriadPreflight(projectPath, chapterNumber, {
      chapterText: options?.chapterText,
      sources: { foreshadowing: foreshadowingStore, characterStates: characterStateStore },
      readOnly: options?.readOnly,
      includeNonBlocking: options?.includeNonBlockingAudit,
    })
    return {
      reviewResults: [...toConsistencyReviewResult(findings), ...auditResults],
      rawFindings: findings,
    }
  } catch (err) {
    // P0 Fail-Closed: 连续性引擎崩溃时直接产出 error 级阻断，禁止由 LLM 静默覆盖。
    logger.error("continuity-engine", `engine degraded: ${toErrorMessage(err)}`)
    if (!options?.readOnly) {
      collectContinuityMetric({
        execution_ms: Date.now() - startMs,
        critical_count: 0,
        high_count: 0,
        warning_count: 0,
        data_gap_count: 0,
        overrides_hit: 0,
        short_circuit_hits: 0,
        engine_error_count: 1,
        gate: "consistency",
        timestamp: new Date().toISOString(),
      })
    }
    return {
      rawFindings: [],
      reviewResults: [{
        severity: "error",
        type: "consistency_mechanical",
        message: "连续性引擎执行异常（已按 P0 Fail-Closed 阻断，请修复 store 完整性后重试）",
        evidence: "engine_error",
        relatedMemory: "",
        suggestion: "检查 .novel 角色状态/伏笔/支线 store 文件完整性后重新审查。",
      }],
    }
  }
}

export async function runContinuityMechanicalPreflight(
  projectPath: string,
  chapterNumber?: number,
  options?: {
    chapterText?: string
    /** 只读模式：跳过 continuity metric 与 audit findings 的磁盘写入。 */
    readOnly?: boolean
    /** 透传至 runAuditTriadPreflight.includeNonBlocking，返回非阻断过程库发现。 */
    includeNonBlockingAudit?: boolean
    /** 可选预取结构化 store，避免上游已读盘的 tracker/board/character-states 二次读盘。 */
    prefetchedSources?: ContinuityPreflightPrefetchedSources
  },
): Promise<NovelReviewResult[]> {
  const { reviewResults } = await runContinuityMechanicalPreflightDetailed(projectPath, chapterNumber, options)
  return reviewResults
}

export interface RuleStackReviewEvaluation {
  stackResult: StackRunResult
  orderedFindings: NovelReviewResult[]
  diagnosticFindings?: NovelReviewResult[]
  escalatedCount: number
}

/**
 * 将审稿 findings 经 T23 `combinePacks` + `runRuleStack` 进行门控优先级归位、
 * P0>P1>P2 硬短路与终局章升格（quality warning → error）。
 */
export function evaluateReviewFindingsThroughRuleStack(
  findings: readonly NovelReviewResult[],
  options?: { readonly isFinale?: boolean; readonly gateOverrides?: ReadonlyArray<GateKey | undefined> },
): RuleStackReviewEvaluation {
  const byId = new Map<string, NovelReviewResult>()
  const buckets: Record<GateKey, RuleDefinition[]> = {
    consistency: [],
    anti_ai: [],
    quality: [],
  }
  findings.forEach((finding, index) => {
    const gate = options?.gateOverrides?.[index] ?? resolveReviewGateKey(finding.type)
    const ruleId = `review-${gate}-${String(index).padStart(4, "0")}`
    byId.set(ruleId, finding)
    buckets[gate].push({
      id: ruleId,
      gate,
      run: () => [
        {
          severity: finding.severity,
          message: finding.message || finding.type || "review finding",
        },
      ],
    })
  })
  const packs: RulePackDefinition[] = [
    { id: "review-consistency", rules: buckets.consistency },
    { id: "review-anti-ai", rules: buckets.anti_ai },
    { id: "review-quality", rules: buckets.quality },
  ]
  const stackResult = runRuleStack(combinePacks(packs), { isFinale: Boolean(options?.isFinale) })
  const orderedFindings: NovelReviewResult[] = []
  for (const outcome of stackResult.outcomes) {
    if (!outcome.evaluated) continue
    for (const rf of outcome.findings) {
      const origin = byId.get(rf.ruleId)
      if (!origin) continue
      orderedFindings.push(rf.escalated ? { ...origin, severity: "error" } : origin)
    }
  }
  return { stackResult, orderedFindings, escalatedCount: stackResult.escalatedCount }
}

async function runMechanicalReviewPreflightBundle(
  projectPath: string,
  chapterContent: string,
  chapterNumber: number | undefined,
  options: ReviewChapterOptions,
): Promise<{
  p0Results: NovelReviewResult[]
  slopBlocking: NovelReviewResult[]
  behaviorReview: NovelReviewResult[]
  extraAntiAiFindings: NovelReviewResult[]
  sharedFeatures: SharedTextFeatures
  preEval: RuleStackReviewEvaluation
}> {
  let behaviorCharacterNames: readonly string[]
  let loadedCharStore: Awaited<ReturnType<typeof loadCharacterStates>> | undefined
  if (options.characterNames !== undefined) {
    behaviorCharacterNames = options.characterNames
  } else {
    try {
      loadedCharStore = await loadCharacterStates(projectPath)
      behaviorCharacterNames = (loadedCharStore.characters ?? [])
        .map((c) => c.characterName)
        .filter((name) => name.trim().length > 0)
    } catch (err) {
      logger.warn("Novel Review", `loadCharacterStates for behavior detection degraded: ${toErrorMessage(err)}`)
      behaviorCharacterNames = []
    }
  }

  const [continuityOutcome, bookRulesResults] = await Promise.all([
    options.injectedContinuityResults !== undefined
      ? Promise.resolve({ reviewResults: options.injectedContinuityResults, rawFindings: [] as ContinuityFinding[] })
      : runContinuityMechanicalPreflightDetailed(projectPath, chapterNumber, {
          chapterText: chapterContent,
          ...(loadedCharStore ? { prefetchedSources: { characterStates: loadedCharStore } } : {}),
        }).finally(() => (typeof flushContinuityMetrics === "function" ? flushContinuityMetrics() : undefined)),
    options.injectedBookRulesResults !== undefined
      ? Promise.resolve(options.injectedBookRulesResults)
      : runBookRulesMechanicalPreflight(projectPath, {
          chapterText: chapterContent,
          characterNames: behaviorCharacterNames,
        }).then((res) => res.reviewResults),
  ])
  const p0Results: NovelReviewResult[] = [
    ...continuityOutcome.reviewResults,
    ...bookRulesResults,
    ...(options.injectedWorldConstraintResults ?? []),
    ...(options.injectedFactCheckResults ?? []),
  ]

  const rawAntiAiMode = options.novelConfig?.antiAiMode ?? "block"
  const antiAiMode: "block" | "warn" | "off" =
    rawAntiAiMode === "off" ? "off" : rawAntiAiMode === "warn" ? "warn" : "block"
  const antiAiSeverity: "error" | "warning" = antiAiMode === "block" ? "error" : "warning"
  const slopReport = slopScore(chapterContent)
  const slopHardBlocked =
    antiAiMode !== "off" &&
    classifySlop(slopReport) === "block" &&
    hasCalibratedSlopBlockEvidence(
      slopReport,
      detectAntiAiDimensionSignals(chapterContent, { characterNames: behaviorCharacterNames }).length,
    )
  const slopBlocking: NovelReviewResult[] = slopHardBlocked
    ? [{
        severity: antiAiSeverity,
        type: "anti_ai",
        dimensionId: "slop_mechanical",
        message: `机械 slop ${antiAiMode === "block" ? "阻断" : "告警"}: ${slopReportToText(slopReport)}`,
        evidence: `penalty ${slopReport.slopPenalty.toFixed(1)}/10 (机械正则检测, 零 LLM)`,
        relatedMemory: "",
        suggestion: "降低 AI 味: 删总结腔/解释腔, 打破机械句式, 具体化情绪替代概述",
      }]
    : []

  const antiAiPool = antiAiMode !== "off"
    ? ((await getBuiltInAntiAiPool()) as AntiAiPoolLike | null)
    : null

  const actionHits = detectCharacterActions(chapterContent, behaviorCharacterNames)
  const actionText = characterActionsToText(actionHits)
  const behaviorReview: NovelReviewResult[] = actionText
    ? [{
        severity: "warning" as const,
        type: "character_behavior",
        dimensionId: "behavioral_repetition",
        message: `角色行为模式: ${actionHits.filter(h => h.totalCount >= 3).map(h => `"${h.action}"×${h.totalCount}`).join(", ")}`,
        evidence: actionText,
        relatedMemory: "",
        suggestion: "减少重复动作标签, 用差异化微动作替代, 避免角色标签化",
      }]
    : []

  // T24 真接线：预检阶段单次 precomputeTextFeatures，通过 composeCoreRulePacks 跑通
  // continuity-pack + anti-ai-mech-pack 并经 runRuleStack 完成 P0>P1 短路裁剪。
  const bridge = evaluatePreflightWithCorePacks({
    chapterContent,
    p0Results,
    slopBlocking,
    behaviorReview,
    rawContinuityFindings: continuityOutcome.rawFindings,
    antiAiMode,
    antiAiPool,
    characterNames: behaviorCharacterNames,
    isFinale: options.isFinale,
  })
  return {
    p0Results,
    slopBlocking,
    behaviorReview,
    extraAntiAiFindings: bridge.extraAntiAiFindings,
    sharedFeatures: bridge.sharedFeatures,
    preEval: bridge.evaluation,
  }
}

async function resolveReviewContextWithDraftAuras(
  projectPath: string,
  chapterContent: string,
  chapterNumber: number | undefined,
  options: ReviewChapterOptions,
): Promise<ContextPack> {
  // 复用调用方已构建的 contextPack；没有才自行构建（R2-W09：补全 DI 透传）。
  const baseContextPack = options.contextPack ?? await buildContextPack(
    projectPath,
    `审稿第${chapterNumber || "?"}章`,
    chapterNumber,
    {
      novelConfig: options.novelConfig,
      llmConfig: options.llmConfig,
      novelMode: options.novelMode ?? true,
    },
  )
  // 审查前用初稿正文重新匹配角色光环，补齐初稿中新出现的角色。
  let contextPack = baseContextPack
  try {
    const draftCharacterAuras = await buildCharacterAuraContext(projectPath, baseContextPack.task, {
      matchingText: [
        baseContextPack.chapterGoal,
        baseContextPack.outline,
        baseContextPack.characterStates,
        baseContextPack.cognitionStates,
        chapterContent,
      ].filter(Boolean).join("\n\n"),
    })
    if (draftCharacterAuras && draftCharacterAuras !== baseContextPack.characterAuras) {
      contextPack = { ...baseContextPack, characterAuras: draftCharacterAuras }
    }
  } catch (err) {
    // F-16 (CWE-532): message-only to avoid leaking provider request details.
    logger.error("Novel Review", "重新匹配角色光环失败，沿用阶段1的光环", { error: toErrorMessage(err) })
  }
  return contextPack
}

async function reviewChapterChunks(params: {
  projectPath: string
  chapterContent: string
  chapterNumber?: number
  contextPack: ContextPack
  llmConfig: ReturnType<typeof resolveNovelModel>
  systemPrompt: string
  options: ReviewChapterOptions
  signal?: AbortSignal
  reviewReasoningEffort: "low" | "medium" | "high"
  reviewStageTimeoutMs: number
}): Promise<{ chunks: string[]; chunkResults: Array<{ findings: NovelReviewResult[]; fullChunk: boolean }> }> {
  const { projectPath, chapterContent, chapterNumber, contextPack, llmConfig, systemPrompt, options, signal, reviewReasoningEffort, reviewStageTimeoutMs } = params
  const chunks = splitChapterForReview(chapterContent)
  const stageThinking = new Map<string, string>()
  const chunkResults = await Promise.all(chunks.map(async (chunk, i) => {
    if (signal?.aborted) throw new Error("已停止生成")
    const chunkContent = chunks.length > 1 ? `【第${i + 1}段/共${chunks.length}段】\n${chunk}` : chunk
    const fullChunk = sliceChapterForReview(chunkContent) === chunkContent
    const userPrompt = buildReviewPrompt(
      contextPack,
      chunkContent,
      options.characterOnly,
      options.genre,
      options.novelConfig?.hardInjectEnabled ?? options.novelConfig?.retrieval?.hardInjectEnabled,
    )
    const stageTitle = chunks.length > 1
      ? (options.characterOnly ? `角色一致性审查（第${i + 1}/${chunks.length}段）` : `深度审查（第${i + 1}/${chunks.length}段）`)
      : (options.characterOnly ? "角色一致性审查" : "深度审查")

    const parsed = await runReviewStage(
      llmConfig,
      systemPrompt,
      [
        userPrompt,
        "",
        "请在同一次回复中依次完成阶段1-7和上方全部审查维度：",
        "- 先逐阶段、逐维度列出已核对依据与结论（每个维度给出 pass 或 issue）。",
        "- 再做阶段7二次复核：删除没有正文证据或没有上下文 / 记忆 / 大纲依据的主观评价，补上遗漏的阻断问题。",
        "",
        "最终审查 JSON：",
        "在完成上述全部分析之后，最后只输出最终 JSON 对象（{\"issues\": [...]}），不要输出解释、标题或 markdown。",
      ].join("\n"),
      stageTitle,
      options,
      stageThinking,
      signal,
      reviewReasoningEffort,
      0,
      i,
      reviewStageTimeoutMs,
      buildPromptCacheKey({ projectPath, scope: "review_chapter", chapterNumber }),
      options.traceRunId,
    )

    return {
      findings: (parsed as Record<string, unknown>[]).map((item) => ({
        severity: validateSeverity(item.severity),
        type: String(item.type || "unknown"),
        message: String(item.message || ""),
        evidence: String(item.evidence || ""),
        relatedMemory: String(item.relatedMemory || ""),
        suggestion: String(item.suggestion || ""),
      })),
      fullChunk: fullChunk && (parsed as Record<string, unknown>[]).every(item => (item.severity === "error" || item.severity === "warning" || item.severity === "info") && typeof item.type === "string" && item.type.trim().length > 0),
    }
  }))
  return { chunks, chunkResults }
}

export async function reviewChapter(
  projectPath: string,
  chapterContent: string,
  chapterNumber?: number,
  options: ReviewChapterOptions = {},
  signal?: AbortSignal,
): Promise<NovelReviewResult[]> {
  if (signal?.aborted) throw new Error("已停止生成")
  const novelMode = options.novelMode ?? getWikiStorePort().getState().novelMode
  if (!novelMode) return []

  // W1-03 门控优先级守恒（Consistency P0 > Anti-AI P1 > Quality P2）：经 rule-stack 短路与归位。
  const { p0Results, slopBlocking, behaviorReview, extraAntiAiFindings, sharedFeatures, preEval } =
    await runMechanicalReviewPreflightBundle(
      projectPath,
      chapterContent,
      chapterNumber,
      options,
    )
  if (preEval.stackResult.shortCircuited) {
    options.onRuleStackResult?.(preEval.stackResult)
    return preEval.orderedFindings
  }

  // ISS-20260709-023 (DC-7) 渐进式 DI: 注入优先, 缺省回退 store（向后兼容）
  const llmConfig = resolveNovelModel(
    options.llmConfig ?? getWikiStorePort().getState().llmConfig,
    options.novelConfig ?? getWikiStorePort().getState().novelConfig,
    "canon_audit",
  )
  if (!hasUsableLlm(llmConfig)) {
    options.onRuleStackResult?.(preEval.stackResult)
    return preEval.orderedFindings
  }

  const contextPack = await resolveReviewContextWithDraftAuras(projectPath, chapterContent, chapterNumber, options)
  if (signal?.aborted) throw new Error("已停止生成")
  const outputLang = getOutputLanguage()
  const langReminder = buildLanguageReminder(outputLang)
  const reviewReasoningEffort = options.novelConfig?.reviewReasoningEffort ?? getWikiStorePort().getState().novelConfig.reviewReasoningEffort ?? "high"
  const reviewStageTimeoutMs = clampReviewStageTimeoutMs(
    options.novelConfig?.reviewStageTimeoutMs ?? getWikiStorePort().getState().novelConfig.reviewStageTimeoutMs,
  )
  const systemPrompt = await resolvePromptOverrideTemplate(
    projectPath,
    "reviewChapterSystem",
    { langReminder },
    () => `你是一个专业的小说审稿编辑。你的任务是检查章节内容是否存在连贯性问题。
请在一次回复里先完成分阶段审查分析，再在最后只输出最终审查 JSON 对象（{"issues": [...]}），JSON 之外不要有多余内容。
${langReminder}`,
  )

  try {
    const { chunks, chunkResults } = await reviewChapterChunks({
      projectPath,
      chapterContent,
      chapterNumber,
      contextPack,
      llmConfig,
      systemPrompt,
      options,
      signal,
      reviewReasoningEffort,
      reviewStageTimeoutMs,
    })

    if (chapterContent.trim() && chunks.join("") === chapterContent && chunkResults.every((chunk) => chunk.fullChunk)) options.onSemanticReviewCompleted?.()
    const llmFindings = chunkResults.flatMap((chunk) => chunk.findings)
    const combinedFindings = [...p0Results, ...slopBlocking, ...behaviorReview, ...extraAntiAiFindings, ...llmFindings]
    const combinedGates: Array<GateKey | undefined> = [
      ...p0Results.map(() => "consistency" as const),
      ...slopBlocking.map(() => "anti_ai" as const),
      ...behaviorReview.map(() => "anti_ai" as const),
      ...extraAntiAiFindings.map(() => "anti_ai" as const),
      ...llmFindings.map(() => undefined),
    ]
    const postEval = evaluatePostReviewWithCorePacks({
      chapterContent,
      sharedFeatures,
      combinedFindings,
      gateOverrides: combinedGates,
      llmFindings,
      sixDimResults: options.sixDimResults,
      ...(options.genre ? { genre: options.genre } : {}),
      isFinale: options.isFinale,
    })
    options.onRuleStackResult?.(postEval.stackResult)
    return postEval.orderedFindings
  } catch (err) {
    logger.error("Novel Review", "Failed", { error: toErrorMessage(err) })
    throw toError(err)
  }
}

// review-stage-runner 逻辑已迁出至 ./review-stage-runner，顶部 re-export 保持对外面。

// S-goal-storymoss-absorb/S1 (2026-10-17, StoryMoss editor_agreement 对位):
// 判官一致率 — 审查意见引用幸存判定纯函数。Additive 新增, 零行为变更, 不被现有调用方引用。
// 口径 (与 Moss char-bigram 包含率>=0.8 对齐, 简化为归一化包含判定):
// 引用经 normalizeForAgreement (去空白+小写) 后长度>=6 字才可判; 引用被改后文本
// (同样归一化) 包含即幸存 (survived), 否则视为被删/被改写 (=采纳)。只报不改, 不参与门限。
export const REVIEW_AGREEMENT_MIN_QUOTE_LEN = 6

export function normalizeForAgreement(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase()
}

export interface ReviewAgreementInput {
  /** 审查意见引用的原文片段 (对应 NovelReviewResult.evidence) */
  quote: string
}

export interface ReviewAgreementResult {
  total: number
  survived: number
  rate: number
  /** 每条引用是否幸存 (与输入同序; 过短引用记 false 且不计入 total) */
  details: boolean[]
}

export function computeReviewAgreement(
  findings: readonly ReviewAgreementInput[],
  revisedText: string,
): ReviewAgreementResult {
  const normalizedRevised = normalizeForAgreement(revisedText)
  const details: boolean[] = []
  let total = 0
  let survived = 0
  for (const f of findings) {
    const q = normalizeForAgreement(f.quote)
    if (q.length < REVIEW_AGREEMENT_MIN_QUOTE_LEN) {
      details.push(false)
      continue
    }
    total += 1
    const ok = normalizedRevised.includes(q)
    details.push(ok)
    if (ok) survived += 1
  }
  return { total, survived, rate: total === 0 ? 0 : survived / total, details }
}
