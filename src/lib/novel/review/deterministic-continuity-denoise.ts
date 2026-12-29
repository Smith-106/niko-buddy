/**
 * deterministic-continuity-denoise.ts — 三段式去噪合并链 + canonical_family 归一
 *（纯搬迁，零逻辑变更；来自 deterministic-continuity-engine.ts 的 P1 巨文件拆分）
 *
 * 53 号报告 P0-1: pagegod 三段去噪（merge → canonical family → suppress）。
 */
// ============================================================================
// 53 号报告 P0-1: pagegod 三段式去噪合并链 + canonical_family 归一
// ============================================================================

/**
 * CONTINUITY_CANONICAL_FAMILY (53 号报告 P0-1): ContinuityFindingType → 9 族
 * canonical family 映射。镜像 pagegod V38 CANONICAL_FAMILY (14 code→9 family)
 * 语义, 按 Niko Buddy 现有 14 类 finding 适配 (Apache-2.0 借模式)。所有映射机械
 * 赋值, 非 LLM。
 */
export const CONTINUITY_CANONICAL_FAMILY: Record<ContinuityFindingType, string> = {
  knowledge_boundary: "knowledge_route_or_leak",
  barrier_state: "barrier_or_layout",
  presence_path: "presence_path",
  container_state: "container_state",
  set_count_drift: "count_or_inventory",
  numeric_drift: "count_or_inventory",
  lost_item: "object_custody",
  timeline_drift: "temporal",
  dormant_thread: "thread_or_foreshadowing",
  overdue_thread: "thread_or_foreshadowing",
  unresolved_foreshadowing: "thread_or_foreshadowing",
  absent_character: "character_state",
  dead_character_state: "character_state",
  data_gap: "data_gap",
}

/** 去噪链配置: merge 章号间距阈值 (镜像 pagegod gap_limit 3/6/12 保守档) */
import type {
  ContinuityFinding,
  ContinuityFindingType,
  ContinuitySeverity,
} from "./deterministic-continuity-engine"

export interface DenoiseConfig {
  /** 普通 family merge 最大章号间距 (默认 6) */
  maxGap?: number
  /** set_count_drift family 最大章号间距 (默认 3, 镜像 pagegod count drift 3) */
  countDriftMaxGap?: number
  /** 是否启用去噪 (默认 true; 测试/兼容可关, 守 additive) */
  enabled?: boolean
}

export const DEFAULT_DENOISE_CONFIG: Required<DenoiseConfig> = {
  maxGap: 6,
  countDriftMaxGap: 3,
  enabled: true,
}

const MERGE_SEVERITY_RANK: Record<ContinuitySeverity, number> = {
  critical: 3,
  warning: 2,
  info: 1,
}

interface MergeChainAccumulator {
  firstOrder: number
  firstChapter: number
  lastChapter: number
  higher: ContinuityFinding
  messages: string[]
  messageSet: Set<string>
  evidences: string[]
  evidenceSet: Set<string>
  count: number
}

function finalizeMergeChain(chain: MergeChainAccumulator): ContinuityFinding {
  if (chain.count <= 1) return chain.higher
  const mergedEvidence = chain.evidences.length > 0 ? chain.evidences.join(", ") : undefined
  return {
    ...chain.higher,
    chapter: chain.firstChapter,
    message: `${chain.messages.join(" + ")} (合并 ${chain.count} 条)`,
    ...(mergedEvidence !== undefined ? { evidence: mergedEvidence } : {}),
    mergedCount: chain.count,
  } as ContinuityFinding & { mergedCount?: number }
}

/**
 * mergeContinuityFindings (53 号报告 P0-1): 合并前按 (canonicalFamily, type, ref, chapter) 排序，
 * 章号间距 ≤ 阈值成链合并。同链合并为一条：保留最高 severity、去重合并 message 与 evidence
 * （消除递归「(合并 N 条)」膨胀）、chapter 统一取链首锚点。data_gap 不参与 (独立分组守 IC-02)。
 */
export function mergeContinuityFindings(
  findings: readonly ContinuityFinding[],
  config: DenoiseConfig = DEFAULT_DENOISE_CONFIG,
): ContinuityFinding[] {
  if (!config.enabled) return [...findings]

  const passthrough: Array<{ order: number; finding: ContinuityFinding }> = []
  const mergeable: Array<{ order: number; finding: ContinuityFinding }> = []

  findings.forEach((finding, order) => {
    if (finding.subtype === "data_gap" || !finding.canonicalFamily) {
      passthrough.push({ order, finding })
    } else {
      mergeable.push({ order, finding })
    }
  })

  // 按 (canonicalFamily, type, ref, chapter, order) 稳定排序，消除多检测器输入乱序依赖
  mergeable.sort((a, b) => {
    const fa = a.finding
    const fb = b.finding
    const famCmp = (fa.canonicalFamily ?? "").localeCompare(fb.canonicalFamily ?? "")
    if (famCmp !== 0) return famCmp
    const typeCmp = fa.type.localeCompare(fb.type)
    if (typeCmp !== 0) return typeCmp
    const refCmp = fa.ref.localeCompare(fb.ref)
    if (refCmp !== 0) return refCmp
    if (fa.chapter !== fb.chapter) return fa.chapter - fb.chapter
    return a.order - b.order
  })

  const chains: MergeChainAccumulator[] = []
  for (const { order, finding } of mergeable) {
    const current = chains[chains.length - 1]
    const maxGap =
      finding.canonicalFamily === "count_or_inventory"
        ? (config.countDriftMaxGap ?? DEFAULT_DENOISE_CONFIG.countDriftMaxGap)
        : (config.maxGap ?? DEFAULT_DENOISE_CONFIG.maxGap)

    if (
      current &&
      current.higher.type === finding.type &&
      current.higher.canonicalFamily === finding.canonicalFamily &&
      current.higher.ref === finding.ref &&
      finding.chapter - current.lastChapter <= maxGap &&
      finding.chapter - current.lastChapter >= 0
    ) {
      if (MERGE_SEVERITY_RANK[finding.severity] > MERGE_SEVERITY_RANK[current.higher.severity]) {
        current.higher = finding
      }
      current.lastChapter = finding.chapter
      current.firstOrder = Math.min(current.firstOrder, order)
      current.count += 1
      if (finding.message && !current.messageSet.has(finding.message)) {
        current.messageSet.add(finding.message)
        current.messages.push(finding.message)
      }
      if (finding.evidence && !current.evidenceSet.has(finding.evidence)) {
        current.evidenceSet.add(finding.evidence)
        current.evidences.push(finding.evidence)
      }
      continue
    }

    const messageSet = new Set<string>()
    const messages: string[] = []
    if (finding.message) {
      messageSet.add(finding.message)
      messages.push(finding.message)
    }
    const evidenceSet = new Set<string>()
    const evidences: string[] = []
    if (finding.evidence) {
      evidenceSet.add(finding.evidence)
      evidences.push(finding.evidence)
    }
    chains.push({
      firstOrder: order,
      firstChapter: finding.chapter,
      lastChapter: finding.chapter,
      higher: finding,
      messages,
      messageSet,
      evidences,
      evidenceSet,
      count: 1,
    })
  }

  const combined: Array<{ order: number; finding: ContinuityFinding }> = [
    ...passthrough,
    ...chains.map((chain) => ({ order: chain.firstOrder, finding: finalizeMergeChain(chain) })),
  ]
  combined.sort((a, b) => a.order - b.order)
  return combined.map((item) => item.finding)
}

/**
 * suppressContinuityFindings (53 号报告 P0-1): 4 条抑制规则, 镜像 pagegod
 * suppress 语义中与 Niko Buddy 14 类 finding 可对应的子集 (Apache-2.0 借模式):
 * ① 同段冗余: 同 ref+family+chapter 多条 → 保留 severity 最高者;
 * ② barrier_entry_then_lock: barrier_state critical 抑制同 ref 相邻章
 *    presence_path 同因;③ knowledge_shadowed_custody: knowledge_boundary
 *    critical 抑制同 ref 同章 lost_item warning;
 * ④ 同 ref 同 family 连续章重复 → 保留首条 (后续由 merge 链已处理, 此处兜底
 *    同章重复)。data_gap 不参与抑制 (独立分组守 IC-02)。
 */
const SUPPRESS_SEVERITY_RANK: Record<ContinuitySeverity, number> = {
  critical: 3,
  warning: 2,
  info: 1,
}

function makeSuppressionDupKey(f: ContinuityFinding): string {
  return JSON.stringify([f.type, f.canonicalFamily, f.ref, f.chapter, f.message])
}

function addRefChapterIndex(map: Map<string, Set<number>>, ref: string, chapter: number): void {
  let chapters = map.get(ref)
  if (!chapters) {
    chapters = new Set<number>()
    map.set(ref, chapters)
  }
  chapters.add(chapter)
}

export function suppressContinuityFindings(
  findings: readonly ContinuityFinding[],
): ContinuityFinding[] {
  // Pass 1: 同键冗余归并（保留最高 severity）+ 全量建立 critical 抑制索引（消除顺序依赖）
  const deduped: ContinuityFinding[] = []
  const dupIndexByKey = new Map<string, number>()
  const barrierCriticalByRef = new Map<string, Set<number>>()
  const knowledgeCriticalByRef = new Map<string, Set<number>>()

  const indexCriticalSuppression = (entry: ContinuityFinding): void => {
    if (entry.severity !== "critical") return
    if (entry.type === "barrier_state") {
      addRefChapterIndex(barrierCriticalByRef, entry.ref, entry.chapter)
    } else if (entry.type === "knowledge_boundary") {
      addRefChapterIndex(knowledgeCriticalByRef, entry.ref, entry.chapter)
    }
  }

  for (const finding of findings) {
    if (finding.subtype === "data_gap" || !finding.canonicalFamily) {
      deduped.push(finding)
      indexCriticalSuppression(finding)
      continue
    }
    const key = makeSuppressionDupKey(finding)
    const dupIndex = dupIndexByKey.get(key)
    if (dupIndex !== undefined) {
      if (SUPPRESS_SEVERITY_RANK[finding.severity] > SUPPRESS_SEVERITY_RANK[deduped[dupIndex]!.severity]) {
        deduped[dupIndex] = finding
        indexCriticalSuppression(finding)
      }
      continue
    }
    dupIndexByKey.set(key, deduped.length)
    deduped.push(finding)
    indexCriticalSuppression(finding)
  }

  // Pass 2: 基于完整 critical 索引过滤被遮蔽的 presence_path / lost_item
  const result: ContinuityFinding[] = []
  for (const finding of deduped) {
    if (finding.subtype === "data_gap" || !finding.canonicalFamily) {
      result.push(finding)
      continue
    }
    if (finding.type === "presence_path") {
      const barrierChapters = barrierCriticalByRef.get(finding.ref)
      if (
        barrierChapters &&
        (barrierChapters.has(finding.chapter) ||
          barrierChapters.has(finding.chapter - 1) ||
          barrierChapters.has(finding.chapter + 1))
      ) {
        continue
      }
    }
    if (finding.type === "lost_item") {
      const knowledgeChapters = knowledgeCriticalByRef.get(finding.ref)
      if (knowledgeChapters?.has(finding.chapter)) {
        continue
      }
    }
    result.push(finding)
  }
  return result
}

/**
 * fillCanonicalFamily (53 号报告 P0-1): 为缺失 canonicalFamily 的 finding 机械
 * 赋值 (幂等, 已存在则保留)。纯函数零 LLM, additive (undefined → 赋值)。
 */
export function fillCanonicalFamily(
  findings: readonly ContinuityFinding[],
): ContinuityFinding[] {
  return findings.map((f) =>
    f.canonicalFamily ? f : { ...f, canonicalFamily: CONTINUITY_CANONICAL_FAMILY[f.type] },
  )
}

/**
 * denoiseContinuityFindings (53 号报告 P0-1, 权威入口): 三段式去噪链
 * detect(已由 detectors 完成) → merge → suppress, 镜像 pagegod run()
 * detect→merge→suppress→enrich 顺序。纯函数零 IO 零 LLM (守 ADR-29), 不
 * 修改入参 (返回新数组)。
 */
export function denoiseContinuityFindings(
  findings: readonly ContinuityFinding[],
  config: DenoiseConfig = DEFAULT_DENOISE_CONFIG,
): ContinuityFinding[] {
  if (!config.enabled) return [...findings]
  const merged = mergeContinuityFindings(fillCanonicalFamily(findings), config)
  return suppressContinuityFindings(merged)
}
