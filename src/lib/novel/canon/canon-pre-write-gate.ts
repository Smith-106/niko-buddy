/**
 * 53 号报告 P1-2: canon 写前一致性门控 (lore-weave GuardrailViolation
 * L1_axiom 硬锁模式, AGPL-3.0 只借模式; Niko Buddy 纯函数 TS 实现, 零 IO 零 LLM)。
 *
 * 语义 (对齐 lore-weave WriteCanonEntry → 409 canon_guardrail_l1_conflict):
 *  - 抽取即 canon 校验, Consistency 门控前置到写入前;
 *  - Niko Buddy 四态: PASS / DUPLICATE / WARN / BLOCK (镜像写后对账 twoPhaseReconcile
 *    的确定性判定, 但语义相反: 对账是写后检测, gate 是写前拦截);
 *  - 与 Rust 侧 classify_conflict (53 P0-2) 共享判定逻辑: 同端点同 predicate
 *    异值 + 有效区间重叠 = 硬冲突 (BLOCK/contradicted), digest 重复 = 幂等跳过。
 *
 * additive 保证: gate 默认 warn-only 模式 (BLOCK 降级为 WARN 记录)。模式已有真实配置
 * 读取点: NovelConfig.preWriteGateMode (设置体系 / `.niko-buddy/novel-config.json`, 读取于
 * canon-dual-write.resolvePreWriteGateMode); 显式 "block" 时 BLOCK 硬拦写入, 其余
 * (未设置 / 非法值 / 读取失败) 一律回退 warn — 零行为变更。
 */

/** 写前门控四态。 */
export type PreWriteGateState = "PASS" | "DUPLICATE" | "WARN" | "BLOCK"

/**
 * 写前门冲突结论码（结构化）。
 *
 * `reason` 保留为开发者诊断串；**用户可见文案由 UI 层按本码映射**，禁止把
 * `reason` 直接渲染（它混有英文机器码与中文说明）。
 */
export type PreWriteGateCode =
  | "block_endpoint_conflict"
  | "warn_temporal_advance"
  | "duplicate_digest_overlap"

/** W1-6：冲突解释型裁决类型（保留双事实并附解释 / 显式覆写 / 作用域拆分）。 */
export type CanonConflictResolutionKind = "explanation" | "supersede" | "scope_split"

/** W1-6：作者已确认的冲突解释型裁决结构（优雅支持伏笔、伪装、不可靠叙述）。 */
export interface CanonConflictResolution {
  readonly kind: CanonConflictResolutionKind
  readonly reason: string
  readonly keptFactIds: readonly string[]
  readonly confirmedByAuthor?: boolean
  readonly updatedAt?: string
}

/** 写前 gate 输入 (new_edges 为待写新边, existingEdges 为现存边快照)。 */
export interface PreWriteGateInput {
  newEdges: ReadonlyArray<{
    id: string
    sourceId: string
    targetId: string
    predicate: string
    digest?: string
    validAt?: number | null
    invalidAt?: number | null
    modality?: string | null
  }>
  existingEdges: ReadonlyArray<{
    id: string
    sourceId: string
    targetId: string
    predicate: string
    digest?: string
    validAt?: number | null
    invalidAt?: number | null
    modality?: string | null
  }>
  /** W1-6 additive：已登记的冲突解释型裁决（命中 `explanation` 且双方事实均在 `keptFactIds` 时放行并回传解释）。 */
  resolutions?: readonly CanonConflictResolution[]
}

/** 写前 gate 结果。 */
export interface PreWriteGateResult {
  state: PreWriteGateState
  /** 触发 gate 的边 (BLOCK/WARN/DUPLICATE 时非空)。 */
  conflicts: Array<{
    newEdgeId: string
    existingEdgeId?: string
    /** 结论码（UI 层按码出文案）。 */
    code: PreWriteGateCode
    /** 开发者诊断串（非用户可见文案）。 */
    reason: string
    /** W1-6 additive：若该冲突已被作者标记解释/裁决，附带对应裁决记录。 */
    resolution?: CanonConflictResolution
  }>
  /** 诊断备注。 */
  notes: string[]
  /** W1-6 additive：本次写前门控命中并旁路放行的已确认解释型裁决列表。 */
  resolvedExplanations?: CanonConflictResolution[]
}

/** 写前门模式: warn = 观察期只记录 (默认, BLOCK 降级 WARN); block = BLOCK 硬拦写入。 */
export type PreWriteGateMode = "warn" | "block"

/** gate 配置: 模式 + 有效区间重叠判定开关。 */
export interface PreWriteGateConfig {
  /** warn-only (默认): BLOCK 降级 WARN 记录不拦截; block: BLOCK 硬拦。 */
  mode?: PreWriteGateMode
}

/** 默认写前 gate 模式: warn-only (additive 观察期, 零行为变更)。 */
export const DEFAULT_PRE_WRITE_GATE_MODE = "warn" as const

/** 仅 assertive 或缺省模态参与正史矛盾判定；belief/hypothesis 等认知模态豁免。 */
function isAssertiveModality(modality?: string | null): boolean {
  return modality == null || modality === "" || modality === "assertive"
}

/** 有效区间重叠（半开区间 [validAt, invalidAt)，未封顶视为 +∞；空区间恒 false）。 */
export function preWriteIntervalsOverlap(
  a: { validAt?: number | null; invalidAt?: number | null },
  b: { validAt?: number | null; invalidAt?: number | null },
): boolean {
  const aStart = a.validAt ?? Number.NEGATIVE_INFINITY
  const aEnd = a.invalidAt ?? Number.POSITIVE_INFINITY
  const bStart = b.validAt ?? Number.NEGATIVE_INFINITY
  const bEnd = b.invalidAt ?? Number.POSITIVE_INFINITY
  // 空区间（start >= end 或含 NaN）不与任何区间重叠。
  if (!(aStart < aEnd) || !(bStart < bEnd)) return false
  return aStart < bEnd && bStart < aEnd
}

function findConfirmedExplanationResolution(
  resolutions: readonly CanonConflictResolution[] | undefined,
  newEdgeId: string,
  existingEdgeId?: string,
): CanonConflictResolution | undefined {
  if (!resolutions || resolutions.length === 0) return undefined
  return resolutions.find((r) => {
    if (r.kind !== "explanation" || r.confirmedByAuthor !== true || !r.reason.trim()) return false
    const kept = new Set(r.keptFactIds)
    return kept.has(newEdgeId) && (existingEdgeId === undefined || kept.has(existingEdgeId))
  })
}

/**
 * W1-6：当上下文装配命中 `keptFactIds` 中的任意正史事实时，生成旁路注入段，
 * 向模型显式说明作者已确认的伏笔/伪装/不可靠叙述解释（不改写正史，严守 Draft-first）。
 */
export function buildConflictExplanationContextBlock(
  activeFactIds: Iterable<string>,
  resolutions: readonly CanonConflictResolution[],
): string {
  const activeSet = new Set(activeFactIds)
  if (activeSet.size === 0 || resolutions.length === 0) return ""
  const lines: string[] = []
  const seen = new Set<string>()
  for (const res of resolutions) {
    if (res.kind !== "explanation" || res.confirmedByAuthor !== true) continue
    const reason = res.reason.trim()
    if (!reason) continue
    const matchedIds = res.keptFactIds.filter((id) => activeSet.has(id))
    if (matchedIds.length === 0) continue
    const dedupKey = `${matchedIds.join(",")}|${reason}`
    if (seen.has(dedupKey)) continue
    seen.add(dedupKey)
    lines.push(`- [关联事实: ${matchedIds.join(", ")}] ${reason}`)
  }
  if (lines.length === 0) return ""
  return `# 已确认设定解释（非矛盾，供写作衔接参考）\n${lines.join("\n")}`
}

function aggregatePreWriteGateState(
  conflicts: readonly PreWriteGateResult["conflicts"][number][],
  mode: PreWriteGateMode,
): PreWriteGateState {
  // W1-6 修复：严格按结构化 `c.code` 聚合状态，不再脆弱依赖 `c.reason.startsWith(...)`
  const hasBlock = conflicts.some((c) => c.code === "block_endpoint_conflict")
  const hasWarn = conflicts.some((c) => c.code === "warn_temporal_advance")
  const hasDup = conflicts.some((c) => c.code === "duplicate_digest_overlap")
  if (hasBlock) return mode === "block" ? "BLOCK" : "WARN"
  if (hasDup) return "DUPLICATE"
  if (hasWarn) return "WARN"
  return "PASS"
}

/**
 * checkCanonPreWrite (53 号报告 P1-2 权威入口, 纯函数):
 *  - digest 非空且与现存边重合 + 区间重叠 → DUPLICATE (幂等跳过，对所有模态生效);
 *  - 非 assertive 模态（belief/hypothesis 等）跳过矛盾判定（不判 BLOCK/WARN）;
 *  - 同 sourceId+predicate 异 target + 区间重叠 → BLOCK (硬冲突, 镜像
 *    lore-weave L1 axiom 硬锁; warn mode 下降级 WARN);
 *  - 同端点同 predicate 异值但区间不重叠 → WARN (软冲突, 时态递进合法);
 *  - 其余 → PASS。
 * 语义歧义一律 PASS (宁漏勿误, 绝不误拦合法剧情反转 —— 剧情反转通常伴随
 * 新 predicate 或新端点, 不触发同键异值重叠)。
 */
export function checkCanonPreWrite(
  input: PreWriteGateInput,
  config: PreWriteGateConfig = {},
): PreWriteGateResult {
  const conflicts: PreWriteGateResult["conflicts"] = []
  const notes: string[] = []
  const mode = config.mode ?? "warn"
  // R3-M05: 保留同批次已检查的新边，使同章内多条事实可两两互检（发现单章内部自相矛盾）
  const batchSeenEdges: Array<PreWriteGateInput["newEdges"][number]> = []

  for (const ne of input.newEdges) {
    // DUPLICATE: digest 幂等键（所有模态均保留幂等去重；先查现有边再查同批次前序边）
    if (ne.digest) {
      const dupExisting = input.existingEdges.find(
        (e) => e.digest === ne.digest && preWriteIntervalsOverlap(e, ne),
      )
      const dupBatch = dupExisting
        ? undefined
        : batchSeenEdges.find(
            (e) => e.id !== ne.id && e.digest === ne.digest && preWriteIntervalsOverlap(e, ne),
          )
      const dup = dupExisting ?? dupBatch
      if (dup) {
        conflicts.push({
          newEdgeId: ne.id,
          existingEdgeId: dup.id,
          code: "duplicate_digest_overlap",
          reason: "DUPLICATE：digest 相同且有效区间重叠（幂等重复写入）",
        })
        continue
      }
    }
    // 非断言态豁免：仅双方均为 assertive/缺省时判定 BLOCK/WARN 矛盾
    if (!isAssertiveModality(ne.modality)) {
      batchSeenEdges.push(ne)
      continue
    }
    // BLOCK: 同 source+predicate 异 target + 区间重叠（过滤 e.id !== ne.id 避免自比误报；
    // 先查现存边，再查同批次已接收新边以拦截单章内部自相矛盾）
    const contradictExisting = input.existingEdges.find(
      (e) =>
        e.id !== ne.id &&
        isAssertiveModality(e.modality) &&
        e.sourceId === ne.sourceId &&
        e.predicate === ne.predicate &&
        e.targetId !== ne.targetId &&
        preWriteIntervalsOverlap(e, ne),
    )
    if (contradictExisting) {
      conflicts.push({
        newEdgeId: ne.id,
        existingEdgeId: contradictExisting.id,
        code: "block_endpoint_conflict",
        reason: "BLOCK：同端点同 predicate 异值且有效区间重叠（L1 硬冲突，需 supersede 而非平写）",
      })
      batchSeenEdges.push(ne)
      continue
    }
    const contradictBatch = batchSeenEdges.find(
      (e) =>
        e.id !== ne.id &&
        isAssertiveModality(e.modality) &&
        e.sourceId === ne.sourceId &&
        e.predicate === ne.predicate &&
        e.targetId !== ne.targetId &&
        preWriteIntervalsOverlap(e, ne),
    )
    if (contradictBatch) {
      conflicts.push({
        newEdgeId: ne.id,
        existingEdgeId: contradictBatch.id,
        code: "block_endpoint_conflict",
        reason: "BLOCK：同批次内同端点同 predicate 异值且有效区间重叠（L1 硬冲突，单章内部自相矛盾）",
      })
      batchSeenEdges.push(ne)
      continue
    }
    // WARN: 同 source+predicate 异 target 但区间不重叠 (时态递进合法；同样过滤自比并覆盖批内互检)
    const softExisting = input.existingEdges.find(
      (e) =>
        e.id !== ne.id &&
        isAssertiveModality(e.modality) &&
        e.sourceId === ne.sourceId &&
        e.predicate === ne.predicate &&
        e.targetId !== ne.targetId &&
        !preWriteIntervalsOverlap(e, ne),
    )
    const softBatch = softExisting
      ? undefined
      : batchSeenEdges.find(
          (e) =>
            e.id !== ne.id &&
            isAssertiveModality(e.modality) &&
            e.sourceId === ne.sourceId &&
            e.predicate === ne.predicate &&
            e.targetId !== ne.targetId &&
            !preWriteIntervalsOverlap(e, ne),
        )
    const soft = softExisting ?? softBatch
    if (soft) {
      conflicts.push({
        newEdgeId: ne.id,
        existingEdgeId: soft.id,
        code: "warn_temporal_advance",
        reason: "WARN：同端点同 predicate 异值但区间不重叠（时态递进，建议确认）",
      })
    }
    batchSeenEdges.push(ne)
  }
  const resolvedExplanations: CanonConflictResolution[] = []
  const remainingConflicts: PreWriteGateResult["conflicts"] = []
  for (const c of conflicts) {
    if (c.code === "block_endpoint_conflict") {
      const explained = findConfirmedExplanationResolution(input.resolutions, c.newEdgeId, c.existingEdgeId)
      if (explained) {
        if (!resolvedExplanations.includes(explained)) resolvedExplanations.push(explained)
        notes.push(`已按作者解释型裁决放行冲突 ${c.newEdgeId}：${explained.reason}`)
        continue
      }
    }
    remainingConflicts.push(c)
  }
  if (remainingConflicts.length > 0) {
    notes.push(`写前 gate 命中 ${remainingConflicts.length} 处（mode=${mode}）`)
  }
  const state = aggregatePreWriteGateState(remainingConflicts, mode)
  return {
    state,
    conflicts: remainingConflicts,
    notes,
    ...(resolvedExplanations.length > 0 ? { resolvedExplanations } : {}),
  }
}
