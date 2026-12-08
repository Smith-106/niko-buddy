/**
 * deep-chapter-continuity — 连贯性预检/临界检测子模块（arch-risk W4 god-object 拆分）。
 *
 * 从 deep-chapter-generation.ts 抽出的独立 async 函数：runContinuityPreCheck/
 * checkContinuityCritical + 纯函数 buildPlotForecastHint。主文件只做编排——
 * 连贯性检测逻辑独立可测，不再埋在编排体里。
 */

import { loadContinuityOverrides } from "./continuity-overrides-store"
import { loadForeshadowingTracker } from "./foreshadowing-tracker"
import { loadSubplotBoard } from "./subplot-board"
import { loadCharacterStates } from "./character-state"
import {
  checkContinuity,
  buildReadonlyStoreFromInput,
  DEFAULT_CONTINUITY_CONFIG,
  summarizeContinuityFindings,
  formatContinuityFindingsForPrompt,
  type ContinuityInput,
  type ContinuityFinding,
  type ContinuityOverrideStore,
} from "./deterministic-continuity-engine"
import { forecastFutureBranches, type CanonChangeContext } from "./plot-forecast"
import { collectContinuityMetric } from "@/lib/llm-client"
import { runAuditTriadPreflight, type NovelReviewResult } from "./review-adapter"
import { listSnapshots, loadSnapshot } from "./chapter-ingest-snapshot-io"
import type { ChapterSnapshot } from "./chapter-ingest"
import { mergeChapterPhysicalSlices } from "./physical-continuity-extractor"
import { logger, toErrorMessage } from "@/lib/utils"

export interface ContinuityPhysicalCheckOptions {
  snapshots?: ChapterSnapshot[]
  currentText?: string
  priorTexts?: Array<{ chapter: number; text: string }>
  canonChange?: CanonChangeContext
}

/**
 * 安全装载已有正向章号快照（过滤 listSnapshots 负章号大纲快照，失败/空项目优雅降级返回 []）。
 */
export async function loadChapterPhysicalSnapshots(
  projectPath: string,
  maxChapter?: number,
): Promise<ChapterSnapshot[]> {
  if (!projectPath.trim()) return []
  try {
    const numbers = await listSnapshots(projectPath).catch((err) => { logger.warn("continuity-engine", "listSnapshots degraded", { error: toErrorMessage(err) }); return [] as number[] })
    const validNums = numbers.filter(
      (n) => Number.isSafeInteger(n) && n > 0 && (maxChapter === undefined || maxChapter <= 0 || n <= maxChapter),
    )
    if (validNums.length === 0) return []
    const loaded = await Promise.all(
      validNums.map((n) => loadSnapshot(projectPath, n).catch((err) => { logger.warn("continuity-engine", "loadSnapshot degraded", { chapter: n, error: toErrorMessage(err) }); return null })),
    )
    return loaded.filter(
      (s): s is ChapterSnapshot => s !== null && Number.isSafeInteger(s.chapterNumber) && s.chapterNumber > 0,
    )
  } catch (err) {
    logger.warn("continuity-engine", "loadChapterPhysicalSnapshots degraded", { error: toErrorMessage(err) })
    return []
  }
}

function buildPhysicalContinuityInput(
  base: Omit<ContinuityInput, "snapshots">,
  snapshots: ChapterSnapshot[],
  currentChapter: number,
  options?: ContinuityPhysicalCheckOptions,
): ContinuityInput {
  if (snapshots.length === 0 && !options?.currentText?.trim()) {
    return { ...base, snapshots: [] }
  }
  const merged = mergeChapterPhysicalSlices(snapshots, options?.currentText, currentChapter, {
    priorTexts: options?.priorTexts,
  })
  return {
    ...base,
    snapshots,
    ...(merged.timelineEvents.length > 0 ? { timelineEvents: merged.timelineEvents } : {}),
    ...(merged.barrierEvents.length > 0 ? { barrierEvents: merged.barrierEvents } : {}),
    ...(merged.presenceEvents.length > 0 ? { presenceEvents: merged.presenceEvents } : {}),
    ...(merged.containerEvents.length > 0 ? { containerEvents: merged.containerEvents } : {}),
    ...(merged.setCountSnapshots.length > 0 ? { setCountSnapshots: merged.setCountSnapshots } : {}),
    ...(merged.characterClaims.length > 0 ? { characterClaims: merged.characterClaims } : {}),
  }
}

export async function runContinuityPreCheck(
  projectPath: string,
  currentChapter: number | undefined,
  options?: ContinuityPhysicalCheckOptions,
  canonChange?: CanonChangeContext,
): Promise<string> {
  const startMs = Date.now()
  try {
    const chapterNum = currentChapter ?? 0
    const [foreshadowingStore, subplotStore, characterStore, loadedSnapshots] = await Promise.all([
      loadForeshadowingTracker(projectPath).catch((err) => { logger.warn("continuity-engine", "loadForeshadowingTracker degraded", { error: toErrorMessage(err) }); return { items: [], lastUpdated: "" } }),
      loadSubplotBoard(projectPath).catch((err) => { logger.warn("continuity-engine", "loadSubplotBoard degraded", { error: toErrorMessage(err) }); return { items: [], lastUpdated: "" } }),
      loadCharacterStates(projectPath).catch((err) => { logger.warn("continuity-engine", "loadCharacterStates degraded", { error: toErrorMessage(err) }); return { characters: [], lastUpdated: "" } }),
      options?.snapshots !== undefined
        ? Promise.resolve(options.snapshots)
        : loadChapterPhysicalSnapshots(projectPath, chapterNum > 0 ? chapterNum : undefined),
    ])
    const continuityInput = buildPhysicalContinuityInput(
      {
        foreshadowing: foreshadowingStore.items,
        subplots: subplotStore.items,
        characters: characterStore.characters,
        currentChapter: chapterNum,
      },
      loadedSnapshots,
      chapterNum,
      options,
    )
    // G3 override 写入端接线 (AC-006.5): loadContinuityOverrides try/catch 降级, 失败
    // 返 undefined 走 rawFindings 不阻断 (守 fold_rebuildable)。生成层不双跑
    // (不关心 overrides_hit metric, Decision 5)。overrideStore 仅传非空。
    let overrideStore: ContinuityOverrideStore | undefined
    try {
      const loaded = await loadContinuityOverrides(projectPath)
      overrideStore = loaded.overrides.length > 0 ? loaded : undefined
    } catch (err) {
      logger.warn(
        "continuity-engine",
        `override store load degraded: ${toErrorMessage(err)}`,
      )
      overrideStore = undefined
    }
    const findings: ContinuityFinding[] = checkContinuity(
      buildReadonlyStoreFromInput(continuityInput),
      DEFAULT_CONTINUITY_CONFIG,
      overrideStore,
    )
    const summary = summarizeContinuityFindings(findings)
    // ADR-30: 3 级 severity (critical/warning/info) — blueprint 对齐 (非 4 级无 high)。
    // 生成层预检注入 critical+warning 提醒级 (非阻断守 Draft-first)。
    // warning 级 = dormant_thread/absent_character/unresolved_foreshadowing (3 级方案)。
    // data_gap (info) 不注入 (仅可见标注)。
    // TASK-010 (Decision 7.2): continuity 观测层 metric — 生成层预检 gate=consistency,
    // 只记 count+ms (CWE-532)。short_circuit_hits=0 (预检非阻断不短路 LLM)。
    // high_count=0 (3 级方案无 high, dormant/absent/unresolved 归 warning)。
    // overrides_hit=0 (生成层不双跑, 不关心 override metric, Decision 5)。
    collectContinuityMetric({
      execution_ms: Date.now() - startMs,
      critical_count: summary.critical,
      high_count: 0,
      warning_count: summary.warning,
      data_gap_count: summary.data_gap,
      overrides_hit: 0,
      short_circuit_hits: 0,
      engine_error_count: 0,
      gate: "consistency",
      timestamp: new Date().toISOString(),
    })
    // 64 号实施接线（plot-forecast 消费）：写章前对未回收支线做并发/逾期
    // 预检（确定性零 LLM）。error 级风险追加到注入文本（仅提示，非阻断，
    // 守 Draft-first）；无风险不产生输出。
    const resolvedCanonChange = options?.canonChange ?? canonChange
    const forecastText = buildPlotForecastHint(
      subplotStore,
      chapterNum,
      resolvedCanonChange ? { canonChange: resolvedCanonChange } : undefined,
    )
    const base = formatContinuityFindingsForPrompt(findings, { includeChapter: false })
    return forecastText ? [base, forecastText].filter(Boolean).join("\n\n") : base
  } catch (err) {
    logger.warn("continuity-engine", "precheck degraded: " + (err as Error).message)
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
    return ""
  }
}
export async function checkContinuityCritical(
  projectPath: string,
  currentChapter: number | undefined,
  chapterText?: string,
  options?: Omit<ContinuityPhysicalCheckOptions, "currentText">,
): Promise<{ tripped: boolean; reason: string }> {
  const startMs = Date.now()
  try {
    const chapterNum = currentChapter ?? 0
    const [foreshadowingStore, subplotStore, characterStore, loadedSnapshots] = await Promise.all([
      loadForeshadowingTracker(projectPath).catch((err) => { logger.warn("continuity-engine", "loadForeshadowingTracker degraded in critical check", { error: toErrorMessage(err) }); return { items: [], lastUpdated: "" } }),
      loadSubplotBoard(projectPath).catch((err) => { logger.warn("continuity-engine", "loadSubplotBoard degraded in critical check", { error: toErrorMessage(err) }); return { items: [], lastUpdated: "" } }),
      loadCharacterStates(projectPath).catch((err) => { logger.warn("continuity-engine", "loadCharacterStates degraded in critical check", { error: toErrorMessage(err) }); return { characters: [], lastUpdated: "" } }),
      options?.snapshots !== undefined
        ? Promise.resolve(options.snapshots)
        : loadChapterPhysicalSnapshots(projectPath, chapterNum > 0 ? chapterNum : undefined),
    ])
    const continuityInput = buildPhysicalContinuityInput(
      {
        foreshadowing: foreshadowingStore.items,
        subplots: subplotStore.items,
        characters: characterStore.characters,
        currentChapter: chapterNum,
      },
      loadedSnapshots,
      chapterNum,
      { ...options, currentText: chapterText },
    )
    // G3 override 写入端接线 (AC-006.5): loadContinuityOverrides try/catch 降级, 失败
    // 返 undefined 走 rawFindings 不阻断 (守 fold_rebuildable)。生成层不双跑
    // (不关心 overrides_hit metric, Decision 5)。overrideStore 仅传非空。
    let overrideStore: ContinuityOverrideStore | undefined
    try {
      const loaded = await loadContinuityOverrides(projectPath)
      overrideStore = loaded.overrides.length > 0 ? loaded : undefined
    } catch (err) {
      logger.warn(
        "continuity-engine",
        `override store load degraded: ${toErrorMessage(err)}`,
      )
      overrideStore = undefined
    }
    const findings: ContinuityFinding[] = checkContinuity(
      buildReadonlyStoreFromInput(continuityInput),
      DEFAULT_CONTINUITY_CONFIG,
      overrideStore,
    )
    const summary = summarizeContinuityFindings(findings)
    const critical = findings.filter(
      (f) => f.severity === "critical" && f.subtype === "consistency_mechanical",
    )
    // E-04 (C-8 生成侧为辅): 审计三口诀 critical 并入 — 复用审查侧预检 (含 JSONL
    // 落盘幂等), 正文在场实体提取 + 证据分级; critical → error 并入 tripped 判定,
    // manualHandoff 语义不变 (机械 critical 不进 fix-loop LLM 重写)。
    let auditCritical: NovelReviewResult[] = []
    try {
      auditCritical = await runAuditTriadPreflight(projectPath, chapterNum, { chapterText })
        .then((rs) => rs.filter((r) => r.severity === "error"))
    } catch (err) {
      logger.warn("continuity-engine", "runAuditTriadPreflight degraded", { error: toErrorMessage(err) })
      auditCritical = []
    }
    // TASK-010 (Decision 7.2): critical 分流 metric — short_circuit_hits=tripped 数
    // (机械 critical 短路 LLM fix-loop, 走 manualHandoff 非 LLM 重写)。
    // high_count=0 (3 级方案无 high, ADR-30 blueprint 对齐)。
    // overrides_hit=0 (生成层不双跑, 不关心 override metric, Decision 5)。
    collectContinuityMetric({
      execution_ms: Date.now() - startMs,
      critical_count: summary.critical,
      high_count: 0,
      warning_count: summary.warning,
      data_gap_count: summary.data_gap,
      overrides_hit: 0,
      short_circuit_hits: critical.length,
      engine_error_count: 0,
      gate: "consistency",
      timestamp: new Date().toISOString(),
    })
    if (critical.length === 0 && auditCritical.length === 0) {
      return { tripped: false, reason: "" }
    }
    const list = [
      ...critical.map((f) => `${f.ref}(${f.type})`),
      ...auditCritical.map((r) => `${r.continuityMeta?.ref ?? r.message}(${r.type})`),
    ].join(", ")
    return {
      tripped: true,
      reason: `连续性机械 critical: ${list} (死亡角色活跃态/伏笔逾期未回收/信息边界泄露, 走人工处理避免 fix-loop LLM 重写加深不一致)`,
    }
  } catch (err) {
    logger.warn("continuity-engine", "critical check degraded: " + (err as Error).message)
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
    return { tripped: false, reason: "" }
  }
}
export function buildPlotForecastHint(
  subplotStore: { items: { id: string; title: string; status: string; abandoned?: boolean; targetResolutionChapter?: number }[] },
  currentChapter: number,
  options?: { canonChange?: CanonChangeContext },
): string {
  if (!subplotStore.items || subplotStore.items.length === 0) return ""
  const branches = subplotStore.items
    .filter((s) => s.status !== "resolved" && s.status !== "done" && !s.abandoned)
    .map((s) => ({
      id: s.id,
      subplotId: s.id,
      direction: `推进支线「${s.title}」`,
      projectedChapter:
        typeof s.targetResolutionChapter === "number"
          ? Math.max(currentChapter, s.targetResolutionChapter)
          : currentChapter + 2,
    }))
  if (branches.length === 0) return ""
  const primaryIds = new Set(branches.map((b) => b.id))
  const report = forecastFutureBranches(
    { items: subplotStore.items as never, lastUpdated: "" },
    branches,
    options?.canonChange ? { canonChange: options.canonChange } : undefined,
  )
  const hints = new Set<string>()
  for (const branch of report.branches) {
    const isPrimary = primaryIds.has(branch.branchId)
    for (const risk of branch.risks) {
      if (risk.severity === "error" || (isPrimary && risk.code === "target_overshoot")) {
        hints.add(`- [支线预检] ${risk.message}`)
      }
    }
    if (isPrimary && branch.staleByCanonChange && branch.staleReason) {
      hints.add(`- [支线过期] ${branch.staleReason}`)
    }
  }
  return hints.size > 0 ? `## 支线推进预检\n${[...hints].join("\n")}` : ""
}
