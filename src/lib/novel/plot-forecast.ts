/**
 * R-inkos-1 (23-inkos-coverage): PlotForecast — 剧情多线推演.
 *
 * 架构需求参考（独立洁净室设计实现，未复制上游源码）：reference/inkos packages/core/src/forecast（剧情多线分支推演，
 * 预演不同走向的一致性与伏笔影响）— 23 号覆盖审计三模型 3/3 absorb_now 共识
 * 第一名（2/3 票 P0）。
 *
 * niko-buddy 落地形态：确定性纯函数（不调 LLM、机械可验证），只读
 * SubplotBoardStore 与候选分支做写前预检，与 subplot-board /
 * foreshadowing-tracker 同层。inkos 的 forecast 面向 agent 决策；本模块面向
 * Draft-first 写作前的 Consistency(P0) 预检——risk 在草稿生成前暴露，
 * 不替代 accept 时硬门（门控优先级固定，Quality 不得覆盖 Consistency）。
 *
 * 纪律：不引入第二真源（A23 / ADR-26 / ANL-013 C4）——forecast 不落盘、
 * 不回写任何 store；fold-rebuild 语义不受影响。
 */

import type { Subplot, SubplotBoardStore } from "./subplot-board"

export const MIN_FUTURE_BRANCHES = 2
export const MAX_FUTURE_BRANCHES = 5

/** 候选分支：一条支线的一个拟议走向。 */
export interface ForecastBranch {
  id: string
  subplotId: string
  /** 拟议走向的一句话描述（预检对象，不落盘）。 */
  direction: string
  /** 预计该走向推进/回收到的章号。 */
  projectedChapter: number
  /** 可选先验概率（0-1）；传入 forecastFutureBranches 时自动归一化。 */
  probability?: number
  /** 可选正史源哈希收据（用于判定正史变更后分支是否过期）。 */
  sourceReceiptHash?: string
  /** 可选关联正史实体名，用于变更波及判定。 */
  canonEntities?: readonly string[]
}

/** 推演风险：确定性规则命中结果。 */
export interface ForecastRisk {
  code:
    | "dormant_revive" // 已回收（resolved）支线被推进
    | "abandoned_reference" // 已废弃支线被推进
    | "paused_advance" // 暂停支线被直接推进（需先恢复）
    | "target_overshoot" // 超出目标回收章（逾期风险）
    | "concurrent_collision" // 同章多线并发推进（伏笔/节奏冲突风险）
    | "canon_change_stale" // 上游正史变更导致该推演分支过期
  severity: "error" | "warn"
  message: string
}

/** 单分支推演结论。 */
export interface ForecastResult {
  branchId: string
  subplotId: string
  risks: ForecastRisk[]
  /** error 存在 → revise（需修订走向）；否则 advance（可进入草稿）。 */
  verdict: "advance" | "revise"
  /** 多线 Future Branching 概率权重（0-1，未走 future branching 时可省略）。 */
  probability?: number
  /** 冲突风险分（0-1）。 */
  conflictRiskScore?: number
  /** 正史变更过期标记：true 表示需重算该分支。 */
  staleByCanonChange?: boolean
  staleReason?: string
}

export interface CanonChangeContext {
  changedEntities?: readonly string[]
  changedChapters?: readonly number[]
  currentCanonReceiptHash?: string
}

export interface FutureBranchResult extends ForecastResult {
  direction: string
  projectedChapter: number
  probability: number
  conflictRiskScore: number
  staleByCanonChange: boolean
}

export interface FutureBranchingReport {
  branches: FutureBranchResult[]
  staleCount: number
  highRiskCount: number
  truncated: boolean
  summary: string
}

function findSubplot(
  store: SubplotBoardStore,
  subplotId: string,
): Subplot | undefined {
  return store.items.find((s) => s.id === subplotId)
}

/**
 * 对一组候选分支做多线推演预检。确定性：相同输入必产生相同输出；
 * 顺序遵循 branches 输入序，concurrent_collision 以 projectedChapter 分组
 * 按输入序注入首个命中分支之后（不重排输入）。
 */
export function forecastBranches(
  store: SubplotBoardStore,
  branches: ForecastBranch[],
): ForecastResult[] {
  // 并发组：同章被 ≥2 个分支推进 → 全组标记 concurrent_collision。
  const chapterCounts = new Map<number, number>()
  for (const b of branches) {
    chapterCounts.set(b.projectedChapter, (chapterCounts.get(b.projectedChapter) ?? 0) + 1)
  }

  const results: ForecastResult[] = []
  for (const branch of branches) {
    const risks: ForecastRisk[] = []
    const subplot = findSubplot(store, branch.subplotId)

    if (!subplot) {
      risks.push({
        code: "abandoned_reference",
        severity: "error",
        message: `分支 ${branch.id} 引用不存在的支线 ${branch.subplotId}（幽灵引用）`,
      })
    } else {
      if (subplot.abandoned) {
        risks.push({
          code: "abandoned_reference",
          severity: "error",
          message: `支线「${subplot.title}」已显式废弃，不可推进（连续性错误）`,
        })
      }
      if (subplot.status === "resolved") {
        risks.push({
          code: "dormant_revive",
          severity: "error",
          message: `支线「${subplot.title}」已在第 ${subplot.resolvedChapter ?? "?"} 章回收，推进即复活已闭合线`,
        })
      }
      if (subplot.status === "paused") {
        risks.push({
          code: "paused_advance",
          severity: "warn",
          message: `支线「${subplot.title}」处于暂停态，直接推进需先恢复（否则读者视角断线）`,
        })
      }
      if (
        typeof subplot.targetResolutionChapter === "number" &&
        branch.projectedChapter > subplot.targetResolutionChapter
      ) {
        risks.push({
          code: "target_overshoot",
          severity: "warn",
          message: `预计章 ${branch.projectedChapter} 超出目标回收章 ${subplot.targetResolutionChapter}（支线逾期）`,
        })
      }
    }

    if ((chapterCounts.get(branch.projectedChapter) ?? 0) >= 2) {
      risks.push({
        code: "concurrent_collision",
        severity: "warn",
        message: `第 ${branch.projectedChapter} 章有 ${chapterCounts.get(branch.projectedChapter)} 条线并发推进，核查伏笔与节奏冲突`,
      })
    }

    const hasError = risks.some((r) => r.severity === "error")
    results.push({
      branchId: branch.id,
      subplotId: branch.subplotId,
      risks,
      verdict: hasError ? "revise" : "advance",
    })
  }
  return results
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000
}

function computeConflictRiskScore(risks: readonly ForecastRisk[]): number {
  let score = 0
  for (const r of risks) {
    score += r.severity === "error" ? 0.45 : 0.2
  }
  return round3(Math.min(1, score))
}

function evaluateCanonStale(
  branch: ForecastBranch,
  subplot: Subplot | undefined,
  canonChange?: CanonChangeContext,
): { stale: boolean; reason?: string } {
  if (!canonChange) return { stale: false }
  if (
    canonChange.currentCanonReceiptHash &&
    branch.sourceReceiptHash &&
    canonChange.currentCanonReceiptHash !== branch.sourceReceiptHash
  ) {
    return { stale: true, reason: "上游正史收据哈希已变更，分支推演需重新校准" }
  }
  const changedEntities = new Set(
    (canonChange.changedEntities ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean),
  )
  if (changedEntities.size > 0) {
    const branchEntities = [
      ...(branch.canonEntities ?? []),
      ...(subplot?.relatedCharacters ?? []),
      ...(subplot?.title ? [subplot.title] : []),
    ]
    const hit = branchEntities.find((e) => changedEntities.has(e.trim().toLowerCase()))
    if (hit) {
      return { stale: true, reason: `正史实体「${hit}」已变更，分支假设可能过期` }
    }
  }
  if (
    canonChange.changedChapters &&
    subplot &&
    canonChange.changedChapters.some((ch) => ch >= subplot.startChapter && ch <= branch.projectedChapter)
  ) {
    return { stale: true, reason: "支线窗口内已有前章正史变更，需刷新推演" }
  }
  return { stale: false }
}

/**
 * MOD-16 Future Branching 多线推演（限定 2–5 条并发分支）：
 * - 输入不足 2 条时自动补充一条保守对比分支（保证双线以上对比）；
 * - 超过 5 条时按先验概率降序截断至 5 条（truncated=true）；
 * - 计算每分支归一化概率、冲突风险分与正史变更过期标记 `staleByCanonChange`。
 */
export function forecastFutureBranches(
  store: SubplotBoardStore,
  branches: ForecastBranch[],
  options?: { canonChange?: CanonChangeContext; autoPadToMin?: boolean },
): FutureBranchingReport {
  if (branches.length === 0) {
    return {
      branches: [],
      staleCount: 0,
      highRiskCount: 0,
      truncated: false,
      summary: "无候选推演分支。",
    }
  }

  const working: ForecastBranch[] = [...branches]
  if (options?.autoPadToMin !== false && working.length === 1) {
    const first = working[0]!
    working.push({
      id: `${first.id}-conservative`,
      subplotId: first.subplotId,
      direction: `保守推进/暂缓收束：${first.direction}`,
      projectedChapter: first.projectedChapter + 1,
      probability: typeof first.probability === "number" ? Math.max(0.05, 1 - first.probability) : 0.35,
      ...(first.sourceReceiptHash ? { sourceReceiptHash: first.sourceReceiptHash } : {}),
      ...(first.canonEntities ? { canonEntities: [...first.canonEntities] } : {}),
    })
  }

  const truncated = working.length > MAX_FUTURE_BRANCHES
  const capped = truncated
    ? [...working]
        .sort((a, b) => (b.probability ?? 0.5) - (a.probability ?? 0.5))
        .slice(0, MAX_FUTURE_BRANCHES)
    : working.slice(0, MAX_FUTURE_BRANCHES)

  const baseResults = forecastBranches(store, capped)
  const rawWeights = capped.map((b, idx) => {
    const base = typeof b.probability === "number" && b.probability > 0 ? b.probability : 1 / capped.length
    const penalty = baseResults[idx]?.verdict === "revise" ? 0.5 : 1
    return base * penalty
  })
  const weightSum = rawWeights.reduce((acc, w) => acc + w, 0) || 1

  const enriched: FutureBranchResult[] = capped.map((branch, idx) => {
    const base = baseResults[idx]!
    const subplot = findSubplot(store, branch.subplotId)
    const staleCheck = evaluateCanonStale(branch, subplot, options?.canonChange)
    const risks = staleCheck.stale
      ? [
          ...base.risks,
          {
            code: "canon_change_stale" as const,
            severity: "warn" as const,
            message: staleCheck.reason ?? "正史变更导致分支过期",
          },
        ]
      : base.risks
    const conflictRiskScore = computeConflictRiskScore(risks)
    return {
      branchId: base.branchId,
      subplotId: base.subplotId,
      direction: branch.direction,
      projectedChapter: branch.projectedChapter,
      probability: round3((rawWeights[idx] ?? 0) / weightSum),
      conflictRiskScore,
      staleByCanonChange: staleCheck.stale,
      ...(staleCheck.reason ? { staleReason: staleCheck.reason } : {}),
      risks,
      verdict: base.verdict,
    }
  })

  const staleCount = enriched.filter((b) => b.staleByCanonChange).length
  const highRiskCount = enriched.filter((b) => b.conflictRiskScore >= 0.45).length
  return {
    branches: enriched,
    staleCount,
    highRiskCount,
    truncated,
    summary: `Future Branching 推演 ${enriched.length} 条分支（高风险 ${highRiskCount} 条，正史过期 ${staleCount} 条）。`,
  }
}

/**
 * 汇总渲染：把推演结果转成可注入写作上下文的文本（空结果返回 ""，
 * 与 subplotBoardToContextText 的静默约定一致）。
 */
export function forecastResultsToContextText(results: ForecastResult[]): string {
  if (results.length === 0) return ""
  return results
    .map((r) => {
      const metaParts: string[] = []
      if (typeof r.probability === "number") metaParts.push(`概率 ${Math.round(r.probability * 100)}%`)
      if (typeof r.conflictRiskScore === "number") metaParts.push(`风险分 ${r.conflictRiskScore.toFixed(2)}`)
      if (r.staleByCanonChange) metaParts.push("正史变更已过期")
      const metaPrefix = metaParts.length > 0 ? `[${metaParts.join(" · ")}] ` : ""
      if (r.risks.length === 0) {
        return `- [可推进] ${metaPrefix}${r.branchId}（支线 ${r.subplotId}）：无预检风险`
      }
      const label = r.verdict === "revise" ? "需修订" : "可推进"
      const riskText = r.risks.map((rk) => `${rk.severity === "error" ? "错误" : "警告"}:${rk.message}`).join("；")
      return `- [${label}] ${metaPrefix}${r.branchId}（支线 ${r.subplotId}）：${riskText}`
    })
    .join("\n")
}
