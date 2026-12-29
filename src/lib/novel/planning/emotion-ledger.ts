/**
 * emotion-ledger.ts — A19 机械层零 LLM 情绪债务账本 (NovelForge-v5 EmotionTracker 移植试点)
 *
 * 对齐 A19 一致性门控"机械层零 LLM"原则: 情绪净值/债务用确定性算术计算,
 * LLM 只读取文本化结果 (emotionLedgerToContextText) 作为生成约束, 不参与情绪推断。
 * Circuit Breaker: netValue 超阈值时 force SUSPEND, 防 fix-loop 无限重写。
 *
 * 与 emotional-arcs.ts 互补不重叠:
 *   - emotional-arcs (R4/ANL-013): 情绪弧线 beat 序列 (emotion/intensity/trigger)
 *   - emotion-ledger (A19 试点): 情绪债务账本 (valence/arousal/dominance/netValue
 *     + history delta + Circuit Breaker) — 机械层零 LLM 确定性算术。
 *
 * 参考来源: NovelForge-v5 (2572873335/novel_generator) EmotionTracker。
 * 落点锚点: src/lib/novel/character/character-state.ts (角色认知锚点扩展, 同域辅助文件)。
 * 持久化层复用 createAtomicJsonStore (MAINT-002 同域模式, 与 emotional-arcs/
 * resource-ledger/subplot-board 共享 boilerplate, 不新开第三套 save/load)。
 */

import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"
import { createAtomicJsonStore } from "../projection-store"
import { loadCharacterStates } from "../character/character-state"
import type {
  EmotionHistoryEntry,
  EmotionLedgerEntry,
  EmotionLedgerStore,
  EmotionState,
} from "@/lib/novel/character/character-state"
import {
  loadEmotionalArcs,
  syncEmotionDebtToEmotionalArcs,
  type EmotionalArcStore,
} from "./emotional-arcs"
import {
  filterEmotionLedgerForBreaker,
  isAntagonistRoleText,
  loadEmotionBreakerRoleScope,
  parseCharacterEntityRoleMeta,
  type EmotionBreakerRoleScope,
  type EmotionCircuitBreakerOptions,
} from "./emotion-breaker-scope"

export {
  filterEmotionLedgerForBreaker,
  isAntagonistRoleText,
  loadEmotionBreakerRoleScope,
  parseCharacterEntityRoleMeta,
}
export type { EmotionBreakerRoleScope, EmotionCircuitBreakerOptions }

// Re-export the schema types so same-layer siblings (specs, future callers)
// can consume them from the emotion-ledger module without reaching into
// character-state.ts directly. A19 职责边界: schema 定义在 character-state.ts
// (角色认知锚点), emotion-ledger.ts 只消费 + re-export, 不重复定义。
export type {
  EmotionHistoryEntry,
  EmotionLedgerEntry,
  EmotionLedgerStore,
  EmotionState,
}

// 权重对齐 TASK-002: valence 主导 (0.4), arousal/dominance 各 0.3。
// netValue 含滑动窗口 + 衰减 history delta sum，并夹紧到 [-5, 5]，防止百章级无界漂移。
const WEIGHT_VALENCE = 0.4
const WEIGHT_AROUSAL = 0.3
const WEIGHT_DOMINANCE = 0.3

/** 情绪历史最大滑动窗口条数（百章级有界留存）。 */
export const EMOTION_HISTORY_WINDOW = 20
/** 最近 N 条历史保持精确权重 1.0（保短周期情绪计算向后兼容）。 */
export const EMOTION_EXACT_RECENT_WINDOW = 5
/** 超出精确近窗的历史条目每老 1 步的衰减因子：weight = 0.85^(age - 4)。 */
export const EMOTION_HISTORY_DECAY = 0.85
/** 跨章未更新陈旧宽限窗（章数）：超过该跨度后情绪债务按 EMOTION_HISTORY_DECAY 向 0 衰减（Issue #52）。 */
const EMOTION_STALE_GRACE_CHAPTERS = 5
/** 情绪净值下限（防止百章单调负累积永久锁死熔断器）。 */
export const EMOTION_NET_VALUE_MIN = -5
/** 情绪净值上限（防止百章单调正累积掩盖新近承压）。 */
export const EMOTION_NET_VALUE_MAX = 5

function clampUnit(value: number): number {
  // 情绪轴规范 -1.0 ~ 1.0, 越界 clamp (LLM/外部输入可能给脏值)。
  if (value < -1) return -1
  if (value > 1) return 1
  return value
}

function clampNetValue(value: number): number {
  if (!Number.isFinite(value)) return 0
  if (value < EMOTION_NET_VALUE_MIN) return EMOTION_NET_VALUE_MIN
  if (value > EMOTION_NET_VALUE_MAX) return EMOTION_NET_VALUE_MAX
  return value
}

/**
 * 计算情绪净值 (机械层确定性算术, 零 LLM)。
 * netValue = clamp((valence*0.4 + arousal*0.3 + dominance*0.3) + 加权窗口 history delta sum, [-5, 5])。
 * 最近 EMOTION_EXACT_RECENT_WINDOW(5) 条权重恒为 1.0，更早条目按 0.85^(age - 4) 衰减，
 * 最多计入最近 EMOTION_HISTORY_WINDOW(20) 条。
 */
export function calculateEmotionNetValue(entry: EmotionLedgerEntry): number {
  const base =
    clampUnit(entry.valence) * WEIGHT_VALENCE +
    clampUnit(entry.arousal) * WEIGHT_AROUSAL +
    clampUnit(entry.dominance) * WEIGHT_DOMINANCE
  const window = entry.history.slice(-EMOTION_HISTORY_WINDOW)
  let historySum = 0
  for (let i = 0; i < window.length; i += 1) {
    const age = window.length - 1 - i
    const weight =
      age < EMOTION_EXACT_RECENT_WINDOW
        ? 1
        : Math.pow(EMOTION_HISTORY_DECAY, age - (EMOTION_EXACT_RECENT_WINDOW - 1))
    historySum += window[i].delta * weight
  }
  return clampNetValue(base + historySum)
}

/**
 * 应用情绪 delta 并按章幂等更新 history 记录 (纯函数, 不修改入参，#139.1)。
 * - 同章重复调用时幂等替换该章 history 条目（不再双写翻倍）；
 * - history 按 chapter 升序排列后再截取最近 20 条，保证衰减权重 `0.85^(age-4)` 与章序严格对齐。
 */
export function applyEmotionDelta(
  entry: EmotionLedgerEntry,
  delta: { valence?: number; arousal?: number; dominance?: number; reason: string },
  chapter: number,
): EmotionLedgerEntry {
  const existingSameChapter = entry.history.find((h) => h.chapter === chapter)
  const deltaMagnitude =
    (delta.valence ?? 0) + (delta.arousal ?? 0) + (delta.dominance ?? 0)
  const isIdenticalReplay =
    existingSameChapter !== undefined &&
    existingSameChapter.delta === deltaMagnitude &&
    existingSameChapter.reason === delta.reason

  const next: EmotionState = isIdenticalReplay
    ? {
        valence: clampUnit(entry.valence),
        arousal: clampUnit(entry.arousal),
        dominance: clampUnit(entry.dominance),
      }
    : {
        valence: clampUnit(entry.valence + (delta.valence ?? 0)),
        arousal: clampUnit(entry.arousal + (delta.arousal ?? 0)),
        dominance: clampUnit(entry.dominance + (delta.dominance ?? 0)),
      }

  const historyEntry: EmotionHistoryEntry = {
    chapter,
    delta: deltaMagnitude,
    reason: delta.reason,
  }
  const mergedHistory = [
    ...entry.history.filter((h) => h.chapter !== chapter),
    historyEntry,
  ]
    .sort((a, b) => a.chapter - b.chapter)
    .slice(-EMOTION_HISTORY_WINDOW)

  const latestChapter =
    mergedHistory.length > 0 ? mergedHistory[mergedHistory.length - 1]!.chapter : chapter

  const draft: EmotionLedgerEntry = {
    characterName: entry.characterName,
    valence: next.valence,
    arousal: next.arousal,
    dominance: next.dominance,
    netValue: 0, // 占位, 下面重算
    lastUpdatedChapter: latestChapter,
    history: mergedHistory,
  }
  draft.netValue = calculateEmotionNetValue(draft)
  return draft
}

/**
 * 取情绪债务最高的 N 个角色 (netValue 升序, 越负代表债务越重)。
 * 用于 context-engine 注入 — 让 LLM 知道哪些角色情绪已透支需在后续章节补偿。
 */
export function getTopEmotionalDebt(
  store: EmotionLedgerStore,
  limit: number,
): EmotionLedgerEntry[] {
  return [...store.entries]
    .sort((a, b) => a.netValue - b.netValue)
    .slice(0, limit)
}

/**
 * 将情绪账本条目文本化为 LLM 可读上下文 (LLM 只读不推断, A19 零 LLM 原则)。
 * 返回如: "角色A：情绪净值 -0.70，长期承压状态；效价 -0.50，唤醒 0.30，支配 -0.20"
 */
export function formatEmotionContext(entry: EmotionLedgerEntry): string {
  const debtLabel = entry.netValue < -0.3 ? "长期承压状态" : entry.netValue > 0.3 ? "情绪积极状态" : "情绪平稳"
  return (
    `${entry.characterName}：情绪净值 ${entry.netValue.toFixed(2)}，${debtLabel}；` +
    `效价 ${entry.valence.toFixed(2)}，唤醒 ${entry.arousal.toFixed(2)}，支配 ${entry.dominance.toFixed(2)}`
  )
}

export function createEmptyEmotionLedgerStore(): EmotionLedgerStore {
  return { entries: [], lastUpdated: new Date().toISOString() }
}

/**
 * 百章级情绪账本留存策略（确定性纯函数）：
 * - 恒定钉住索引 0（首位核心角色）；
 * - 索引 1..n-1 按近期更新章号、情绪载荷绝对值（保留高情绪债务角色供熔断器判定）
 *   与历史轨迹长度排序留存，最终恢复原相对顺序，不修改入参。
 */
export function retainEmotionLedgerEntries(
  entries: readonly EmotionLedgerEntry[],
  cap: number,
): EmotionLedgerEntry[] {
  if (cap <= 0 || entries.length === 0) return []
  if (entries.length <= cap) return [...entries]
  if (cap === 1) return [entries[0]]

  const ranked = entries.slice(1).map((entry, offset) => ({
    index: offset + 1,
    chapter: Number.isFinite(entry.lastUpdatedChapter) ? entry.lastUpdatedChapter : 0,
    magnitude: Number.isFinite(entry.netValue) ? Math.abs(entry.netValue) : 0,
    historyLen: entry.history?.length ?? 0,
  }))
  ranked.sort((a, b) => {
    if (b.chapter !== a.chapter) return b.chapter - a.chapter
    if (b.magnitude !== a.magnitude) return b.magnitude - a.magnitude
    if (b.historyLen !== a.historyLen) return b.historyLen - a.historyLen
    return b.index - a.index
  })

  const keptIndices = new Set<number>([0])
  const remainingSlots = cap - 1
  for (let i = 0; i < remainingSlots && i < ranked.length; i += 1) {
    keptIndices.add(ranked[i].index)
  }
  return entries.filter((_, index) => keptIndices.has(index))
}

// MAINT-002 同域模式: 复用 createAtomicJsonStore (与 emotional-arcs/resource-ledger/
// subplot-board 共享 save/load boilerplate, F-002 atomic 写, fold_rebuildable)。
const emotionLedgerStore = createAtomicJsonStore<EmotionLedgerStore>(
  "emotion-ledger.json",
  createEmptyEmotionLedgerStore,
  // arch-risk W2: 无界增长护栏——按领域留存保留 500 条核心/高债务/近期角色
  { arrayFieldCaps: { entries: { cap: 500, retain: retainEmotionLedgerEntries } } },
)

function resolveBeatEmotionAxes(emotion: string): { valence: number; arousal: number; dominance: number } {
  const direct = EMOTION_TAG_AXES[emotion]
  if (direct) return direct
  for (const [tag, axes] of Object.entries(EMOTION_TAG_AXES)) {
    if (emotion.includes(tag)) return axes
  }
  return { valence: 0, arousal: 0, dominance: 0 }
}

/**
 * Epic #100 Tier 2.4：从权威情绪存储 `EmotionalArcStore` 确定性派生 `EmotionLedgerStore`（纯函数，零 LLM）。
 * 优先复用 `store.debtLedger`；若仅存在 `beats`（例如仅经章节快照摄取），
 * 按角色沿章序经 `EMOTION_TAG_AXES` 与 `applyEmotionDelta` 推导情绪债务条目，消除双库脑裂。
 */
export function deriveEmotionLedgerFromEmotionalArcs(
  arcs: EmotionalArcStore,
): EmotionLedgerStore {
  if (Array.isArray(arcs.debtLedger) && arcs.debtLedger.length > 0) {
    return {
      entries: retainEmotionLedgerEntries(arcs.debtLedger, 500),
      lastUpdated: arcs.lastUpdated,
    }
  }
  if (!Array.isArray(arcs.beats) || arcs.beats.length === 0) {
    return { entries: [], lastUpdated: arcs.lastUpdated }
  }
  const sortedBeats = [...arcs.beats].sort((a, b) => a.chapterNumber - b.chapterNumber)
  const byCharacter = new Map<string, EmotionLedgerEntry>()
  for (const beat of sortedBeats) {
    const name = beat.character?.trim()
    if (!name) continue
    const baseAxes = resolveBeatEmotionAxes(beat.emotion ?? "")
    const scale = Number.isFinite(beat.intensity) && beat.intensity > 0 ? Math.min(1, beat.intensity) : 1
    const current = byCharacter.get(name) ?? createEmptyEmotionLedgerEntry(name)
    const updated = applyEmotionDelta(
      current,
      {
        valence: baseAxes.valence * scale,
        arousal: baseAxes.arousal * scale,
        dominance: baseAxes.dominance * scale,
        reason: beat.trigger || beat.emotion || "emotional-arc",
      },
      beat.chapterNumber,
    )
    byCharacter.set(name, updated)
  }
  return {
    entries: retainEmotionLedgerEntries([...byCharacter.values()], 500),
    lastUpdated: arcs.lastUpdated,
  }
}

export async function saveEmotionLedger(
  projectPath: string,
  store: EmotionLedgerStore,
): Promise<void> {
  // 先写权威存储 emotional-arcs.json，避免写入失败时旧权威 debtLedger 静默覆盖新账本
  const retained = retainEmotionLedgerEntries(store.entries, 500)
  await syncEmotionDebtToEmotionalArcs(projectPath, retained, store.lastUpdated)
  try {
    await emotionLedgerStore.save(projectPath, store)
  } catch (err) {
    logger.warn("emotion-ledger", "sync legacy emotion-ledger.json mirror failed (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
}

export async function loadEmotionLedger(
  projectPath: string,
): Promise<EmotionLedgerStore> {
  let canonicalArcs: EmotionalArcStore | null = null
  try {
    canonicalArcs = await loadEmotionalArcs(projectPath)
  } catch (err) {
    logger.warn("emotion-ledger", "canonical emotional-arcs.json unreadable, falling back to legacy emotion-ledger.json", {
      error: toErrorMessage(err),
    })
  }
  if (canonicalArcs && Array.isArray(canonicalArcs.debtLedger) && canonicalArcs.debtLedger.length > 0) {
    return {
      entries: retainEmotionLedgerEntries(canonicalArcs.debtLedger, 500),
      lastUpdated: canonicalArcs.lastUpdated,
    }
  }
  const legacy = await emotionLedgerStore.load(projectPath)
  if (legacy.entries.length > 0) {
    return legacy
  }
  if (canonicalArcs && Array.isArray(canonicalArcs.beats) && canonicalArcs.beats.length > 0) {
    return deriveEmotionLedgerFromEmotionalArcs(canonicalArcs)
  }
  return legacy
}

/**
 * #201.10：从情绪账本中剔除指定章节的历史记录（纯函数）。
 * 若某角色过滤后不再包含任何章节记录则移除该条目；否则重算 lastUpdatedChapter 与 netValue。
 */
export function removeChapterFromEmotionLedgerStore(
  store: EmotionLedgerStore,
  chapterNumber: number,
): { store: EmotionLedgerStore; changed: boolean } {
  let changed = false
  const nextEntries: EmotionLedgerEntry[] = []
  for (const entry of store.entries) {
    const history = Array.isArray(entry.history) ? entry.history : []
    if (history.length > 0) {
      const kept = history.filter((h) => h.chapter !== chapterNumber)
      if (kept.length !== history.length) {
        changed = true
        if (kept.length === 0) continue
        const updated: EmotionLedgerEntry = {
          ...entry,
          history: kept,
          lastUpdatedChapter: kept[kept.length - 1]!.chapter,
        }
        updated.netValue = calculateEmotionNetValue(updated)
        nextEntries.push(updated)
        continue
      }
      nextEntries.push(entry)
    } else if (entry.lastUpdatedChapter === chapterNumber) {
      changed = true
    } else {
      nextEntries.push(entry)
    }
  }
  if (!changed) return { store, changed: false }
  return {
    store: {
      entries: nextEntries,
      lastUpdated: new Date().toISOString(),
    },
    changed: true,
  }
}

/**
 * #201.10：在独立项目情绪锁内删除指定章节的情绪账本条目（同时同步至 emotional-arcs.json#debtLedger 与旧镜像）。
 */
export async function removeChapterEmotionEntries(
  projectPath: string,
  chapterNumber: number,
): Promise<boolean> {
  const pp = normalizePath(projectPath)
  return withProjectLock(`emotion-ledger:${pp}`, async () => {
    const current = await loadEmotionLedger(pp)
    const { store: nextStore, changed } = removeChapterFromEmotionLedgerStore(current, chapterNumber)
    if (!changed) return false
    await saveEmotionLedger(pp, nextStore)
    return true
  })
}

/**
 * 计算按当前章跨度陈旧衰减后的有效情绪净值（纯函数，Issue #52）。
 * 若 `currentChapter` 未提供或与 `entry.lastUpdatedChapter` 跨度不超过 `EMOTION_STALE_GRACE_CHAPTERS`，
 * 原样返回 `entry.netValue`；否则按 `EMOTION_HISTORY_DECAY^(gap - grace)` 向 0 平滑衰减，
 * 避免早期（如第 1 章）未再更新的负面账本在第 30 章仍永久触发 P0 熔断。
 */
export function computeChapterDecayedNetValue(
  entry: EmotionLedgerEntry,
  currentChapter?: number,
): number {
  if (
    typeof currentChapter !== "number"
    || !Number.isFinite(currentChapter)
    || currentChapter <= 0
    || !Number.isFinite(entry.lastUpdatedChapter)
    || entry.lastUpdatedChapter <= 0
  ) {
    return entry.netValue
  }
  const staleGap = Math.floor(currentChapter) - Math.floor(entry.lastUpdatedChapter)
  if (staleGap <= EMOTION_STALE_GRACE_CHAPTERS) return entry.netValue
  return clampNetValue(
    entry.netValue * Math.pow(EMOTION_HISTORY_DECAY, staleGap - EMOTION_STALE_GRACE_CHAPTERS),
  )
}

/** 对整份情绪账本应用跨章陈旧衰减（纯函数，不修改原 store）。 */
function applyChapterStalenessDecay(
  store: EmotionLedgerStore,
  currentChapter?: number,
): EmotionLedgerStore {
  if (typeof currentChapter !== "number" || !Number.isFinite(currentChapter) || currentChapter <= 0) {
    return store
  }
  return {
    ...store,
    entries: store.entries.map((entry) => {
      const effectiveNet = computeChapterDecayedNetValue(entry, currentChapter)
      return effectiveNet === entry.netValue ? entry : { ...entry, netValue: effectiveNet }
    }),
  }
}

/**
 * Q4 Decision Gate Circuit Breaker (ADR-17 fix-loop max_retry=3 配套):
 * 任一角色 netValue 低于 threshold (情绪债务超阈值) → tripped=true,
 * 生成层应 force SUSPEND 避免 fix-loop 在角色情绪已崩时继续无限重写。
 * 机械层判定, 零 LLM；传入 `currentChapter` 时对长期未更新的早期陈旧条目应用跨章衰减。
 */
export function checkEmotionCircuitBreaker(
  store: EmotionLedgerStore,
  threshold: number,
  currentChapter?: number,
  options?: EmotionCircuitBreakerOptions,
): { tripped: boolean; reason: string } {
  const scopedStore = filterEmotionLedgerForBreaker(store, options)
  const effectiveStore = applyChapterStalenessDecay(scopedStore, currentChapter)
  const worst = getTopEmotionalDebt(effectiveStore, 1)[0]
  if (worst && worst.netValue < threshold) {
    return {
      tripped: true,
      reason: `情绪债务熔断: ${worst.characterName} 净值 ${worst.netValue.toFixed(2)} 低于阈值 ${threshold} (长期承压, 应 SUSPEND 生成避免 fix-loop 无限重写)`,
    }
  }
  return { tripped: false, reason: "" }
}

/**
 * F-003 BreakerStatusBadge 三态: 返回 tripped(红)/armed(黄)/open(绿) 状态。
 * 复用 checkEmotionCircuitBreaker 判定逻辑, 增加预警区间 (threshold ~ threshold + 0.3)
 * 的 armed 中间态, 供 UI 审查面板展示熔断器可见性。
 * - tripped: netValue < threshold (已熔断, 红)
 * - armed: netValue < threshold + 0.3 (接近阈值, 黄)
 * - open: netValue >= threshold + 0.3 (安全, 绿)
 */
export function getCircuitBreakerStatus(
  store: EmotionLedgerStore,
  threshold: number,
  currentChapter?: number,
  options?: EmotionCircuitBreakerOptions,
): { status: "tripped" | "armed" | "open"; reason: string } {
  const scopedStore = filterEmotionLedgerForBreaker(store, options)
  const effectiveStore = applyChapterStalenessDecay(scopedStore, currentChapter)
  const worst = getTopEmotionalDebt(effectiveStore, 1)[0]
  if (!worst) {
    return { status: "open", reason: "无情绪债务数据" }
  }
  if (worst.netValue < threshold) {
    return {
      status: "tripped",
      reason: `熔断器已触发: ${worst.characterName} 净值 ${worst.netValue.toFixed(2)} 低于阈值 ${threshold} (应 SUSPEND 生成)`,
    }
  }
  if (worst.netValue < threshold + 0.3) {
    return {
      status: "armed",
      reason: `熔断器预警: ${worst.characterName} 净值 ${worst.netValue.toFixed(2)} 接近阈值 ${threshold} (建议关注)`,
    }
  }
  return { status: "open", reason: "熔断器正常: 情绪债务在安全范围内" }
}

/**
 * Render top-N emotional-debt entries as protected-tier context text (与
 * emotionalArcsToContextText 同款模式, 供 context-engine 并入 characterStates 注入)。
 * 只注入 netValue 最低 (债务最重) 的 N 个角色, 避免上下文膨胀。空 store 返回 ""。
 */
export function emotionLedgerToContextText(store: EmotionLedgerStore): string {
  if (store.entries.length === 0) return ""
  const top = getTopEmotionalDebt(store, 5)
  return top.map((e) => `- ${formatEmotionContext(e)}`).join("\n")
}

// ============================================================================
// A19 写入端 (B 方案双层机械层, TASK-001) — 零 LLM: 正则词典 + 共现匹配
//
// 死电路修复: 前序 pilot (读端+熔断) 让 emotion-ledger store 有读无写, store 永远空
// → 读端恒返回 '' → Circuit Breaker 永不触发。本节接入写入端, 在 formal-writeback
// (Draft-first accept 回填点) 扫正文提取情绪基调 + 共现匹配出场角色, 写入 store。
//
// 双层 (DD-1/DD-2):
//   - 全书基调层: extractChapterEmotionTone 正则扫正文关键词词典产出单一三轴 delta
//   - per-character 分配层: resolveSceneCharacterNames 读 character-states.json 角色全集
//     + 正文共现匹配判定本章出场角色, 基调 delta 均分给每个出场角色 (applyEmotionDelta)
//
// 词典来源: NovelForge-v5/core/emotion_tracker.py (PAYOFF/PRESSURE/NEUTRAL, 只读参考)。
// 去掉大纲专有标记 (情绪净值(+)/(+) 等, Niko Buddy 大纲无此 schema), 保留叙事关键词。
// ============================================================================

/**
 * 情绪关键词词典 (NovelForge-v5 移植, 只读参考不改上游)。
 * 三类: payoff (叙事正向/释放) / pressure (压抑/负向) / neutral (过渡/平稳)。
 * #194.8c：移除大纲元词（爽点/高潮/大高潮），替换为正文叙事胜利与释怀词，避免元词污染正文情绪分。
 */
const EMOTION_KEYWORD_LEXICON = {
  payoff: [
    { kw: "大获全胜", w: 3 }, { kw: "扬眉吐气", w: 3 }, { kw: "畅快", w: 2.5 },
    { kw: "振奋", w: 2 }, { kw: "如释重负", w: 2 }, { kw: "释然", w: 1.5 },
    { kw: "打脸", w: 3 }, { kw: "逆袭", w: 3 }, { kw: "突破", w: 2.5 }, { kw: "复仇", w: 2.5 },
    { kw: "反转", w: 2 }, { kw: "秒杀", w: 2.5 }, { kw: "碾压", w: 2 }, { kw: "爆发", w: 2 },
    { kw: "顿悟", w: 2 }, { kw: "觉醒", w: 2 }, { kw: "揭露", w: 2 },
    { kw: "胜利", w: 1.5 }, { kw: "收获", w: 1.5 }, { kw: "成长", w: 1.5 }, { kw: "认可", w: 1.5 },
    { kw: "惊喜", w: 1 }, { kw: "奇遇", w: 1.5 }, { kw: "宝物", w: 1 }, { kw: "传承", w: 1.5 },
    { kw: "有趣", w: 0.5 }, { kw: "搞笑", w: 0.5 }, { kw: "甜蜜", w: 0.5 }, { kw: "温暖", w: 0.5 },
  ],
  pressure: [
    { kw: "压抑", w: 8 }, { kw: "低谷", w: 6 },
    { kw: "死亡", w: 3 }, { kw: "失败", w: 2.5 }, { kw: "失去", w: 2.5 }, { kw: "背叛", w: 3 },
    { kw: "危机", w: 2 }, { kw: "困境", w: 2 }, { kw: "强敌", w: 2 }, { kw: "压迫", w: 2 },
    { kw: "焦虑", w: 1.5 }, { kw: "担忧", w: 1.5 }, { kw: "恐惧", w: 1.5 }, { kw: "悲伤", w: 2 },
    { kw: "痛苦", w: 2 }, { kw: "绝望", w: 2.5 }, { kw: "无奈", w: 1.5 }, { kw: "纠结", w: 1 },
  ],
  neutral: [
    { kw: "过渡", w: 3 }, { kw: "铺垫", w: 2 }, { kw: "日常", w: 1 },
  ],
} as const

/** 词典三轴 delta 归一化基数: 单类最大可能权重和 (用于映射到 -1~1)。 */
const TONE_NORMALIZE_BASE = 10

/**
 * 统计正文中三类关键词的命中权重和。纯机械零 LLM, 简单 indexOf 累加
 * (中文无词界, indexOf 足够; 同一关键词多次出现只计一次权重, 避免长文堆叠失真)。
 */
function countLexiconHits(content: string, list: readonly { kw: string; w: number }[]): number {
  let total = 0
  for (const { kw, w } of list) {
    if (content.includes(kw)) total += w
  }
  return total
}

/**
 * B 方案全书基调层: 正则扫正文关键词词典产出三轴情绪 delta (机械层零 LLM)。
 *
 * 三轴映射 (对齐 EmotionState 语义 valence 效价/arousal 唤醒/dominance 支配):
 *   - valence = (payoffW - pressureW) / base  (正向-负向, 爽点拉正压抑拉负)
 *   - arousal = (payoffW + pressureW) / base  (情绪激烈度, 爽点+压抑都激增唤醒)
 *   - dominance = (payoffW - pressureW) / base (掌控感, 爽点增掌控压抑减)
 * 三轴 clamp 到 [-1,1] (复用 clampUnit)。neutral 不影响三轴 (过渡/铺垫是节奏非情绪)。
 * 空正文或零命中 (无 payoff/pressure 关键词, 仅 neutral 或全空) 返回 {0,0,0, 无情绪标记}。
 *
 * reason 记录三类命中数, 供 applyEmotionDelta history 追溯 (e.g. "payoff:12/pressure:3/neutral:0")。
 */
export function extractChapterEmotionTone(chapterContent: string): {
  valence: number
  arousal: number
  dominance: number
  reason: string
} {
  if (!chapterContent || chapterContent.trim().length === 0) {
    return { valence: 0, arousal: 0, dominance: 0, reason: "无情绪标记" }
  }
  const payoffW = countLexiconHits(chapterContent, EMOTION_KEYWORD_LEXICON.payoff)
  const pressureW = countLexiconHits(chapterContent, EMOTION_KEYWORD_LEXICON.pressure)
  const neutralW = countLexiconHits(chapterContent, EMOTION_KEYWORD_LEXICON.neutral)
  if (payoffW === 0 && pressureW === 0) {
    // 无爽点/压抑关键词 (纯 neutral 或无任何情绪词) → 不产生 delta (backward compat,
    // 中性章节不污染情绪账本)。
    return { valence: 0, arousal: 0, dominance: 0, reason: `无情绪标记(neutral:${neutralW})` }
  }
  const valence = clampUnit((payoffW - pressureW) / TONE_NORMALIZE_BASE)
  const arousal = clampUnit((payoffW + pressureW) / TONE_NORMALIZE_BASE)
  const dominance = clampUnit((payoffW - pressureW) / TONE_NORMALIZE_BASE)
  return {
    valence,
    arousal,
    dominance,
    reason: `payoff:${payoffW}/pressure:${pressureW}/neutral:${neutralW}`,
  }
}

/**
 * B 方案 per-character 分配层: 读 character-states.json 角色全集 + 在正文共现匹配,
 * 判定本章出场角色名集合 (机械层零 LLM)。
 *
 * 共现匹配: 遍历 allCharacterNames, 精确 indexOf 包含判定 (中文无词界)。
 * 长名优先 (避免 '白' 抢先匹配 '白月' 的子串场景) — 调用方传入前应按名长度降序,
 * 但本函数只做判定不排序, 子串命中由精确名决定 (见测试子串用例)。
 *
 * 空全集或正文无任何已知角色 → 返回 [] (本章无出场角色, 不写账本, backward compat)。
 */
export function resolveSceneCharacterNames(
  chapterContent: string,
  allCharacterNames: string[],
): string[] {
  if (!chapterContent || allCharacterNames.length === 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const name of allCharacterNames) {
    if (name && name.length > 0 && chapterContent.includes(name) && !seen.has(name)) {
      seen.add(name)
      result.push(name)
    }
  }
  return result
}

/**
 * 初始化空 EmotionLedgerEntry (三轴 0, netValue 0, history 空)。用于角色首次出现于
 * 情绪账本时 upsert。
 */
function createEmptyEmotionLedgerEntry(characterName: string): EmotionLedgerEntry {
  return {
    characterName,
    valence: 0,
    arousal: 0,
    dominance: 0,
    netValue: 0,
    lastUpdatedChapter: 0,
    history: [],
  }
}

/** 提取仅包含指定角色的局部句子片段，用于按角色作用域独立计算情绪 delta。 */
function extractCharacterLocalEmotionText(chapterContent: string, characterName: string): string {
  return chapterContent
    .split(/[。！？!?\r\n]+/)
    .filter((segment) => segment.includes(characterName))
    .join("。")
}

/**
 * B 方案写入编排 (TASK-002 / #194.8c): 识别本章出场角色后，按各角色实际出现的局部句子
 * 分别提取情绪 delta（仅同场共现角色共享该句情绪，避免把他人的悲剧/爽点误记到旁观配角身上）。
 */
export async function updateEmotionLedgerFromChapter(
  projectPath: string,
  chapterNumber: number,
  chapterContent: string,
): Promise<void> {
  const chapterTone = extractChapterEmotionTone(chapterContent)
  // 全章无情绪词（中性章节）→ 提前短路，不读角色状态也不写账本。
  if (chapterTone.valence === 0 && chapterTone.arousal === 0 && chapterTone.dominance === 0) return

  const charStore = await loadCharacterStates(projectPath)
  const allNames = charStore.characters.map((c) => c.characterName)
  const sceneNames = resolveSceneCharacterNames(chapterContent, allNames)
  if (sceneNames.length === 0) return

  const scopedUpdates: Array<{
    name: string
    tone: ReturnType<typeof extractChapterEmotionTone>
  }> = []
  for (const name of sceneNames) {
    const localText = extractCharacterLocalEmotionText(chapterContent, name)
    const localTone = extractChapterEmotionTone(localText)
    if (localTone.valence === 0 && localTone.arousal === 0 && localTone.dominance === 0) continue
    scopedUpdates.push({ name, tone: localTone })
  }
  if (scopedUpdates.length === 0) return

  await withProjectLock(`emotion-ledger:${normalizePath(projectPath)}`, async () => {
    const ledger = await loadEmotionLedger(projectPath)
    for (const { name, tone } of scopedUpdates) {
      const existing = ledger.entries.find((e) => e.characterName === name)
      const entry = existing ?? createEmptyEmotionLedgerEntry(name)
      const updated = applyEmotionDelta(
        entry,
        {
          valence: tone.valence,
          arousal: tone.arousal,
          dominance: tone.dominance,
          reason: tone.reason,
        },
        chapterNumber,
      )
      if (existing) {
        const idx = ledger.entries.indexOf(existing)
        ledger.entries[idx] = updated
      } else {
        ledger.entries.push(updated)
      }
    }
    ledger.lastUpdated = new Date().toISOString()
    await saveEmotionLedger(projectPath, ledger)
  })
}

// ============================================================================
// 64 号实施（63 号共识 §6 P0-1 情感评估器）：互动影游路径情感评估
// ============================================================================

/**
 * 影游路径情感样本（节点情感标签 → 三轴映射，表驱动零 LLM）。
 */
export interface PlayableEmotionSample {
  nodeId: string
  /** 喜/怒/哀/惧/惊/惑/决意…未知标签 → 三轴 0。 */
  tag: string
  /** 可选三轴覆盖（显式给值时优先于表驱动）。 */
  valence?: number
  arousal?: number
  dominance?: number
}

export interface PlayableEmotionBeat {
  nodeId: string
  netValue: number
}

export interface PlayableEmotionReport {
  path: string[]
  netValue: number
  /** 复用账本 Circuit Breaker 语义：netValue 低于 -2 视为 suspend。 */
  circuit: "ok" | "suspend"
  beats: PlayableEmotionBeat[]
}

/** 标签 → 三轴映射表（确定性；未知 → 0,0,0）。 */
const EMOTION_TAG_AXES: Record<string, { valence: number; arousal: number; dominance: number }> = {
  喜: { valence: 0.8, arousal: 0.4, dominance: 0.3 },
  怒: { valence: -0.6, arousal: 0.8, dominance: 0.6 },
  哀: { valence: -0.8, arousal: 0.1, dominance: -0.5 },
  惧: { valence: -0.7, arousal: 0.7, dominance: -0.6 },
  惊: { valence: 0.2, arousal: 0.9, dominance: -0.2 },
  惑: { valence: -0.1, arousal: 0.3, dominance: -0.4 },
  决意: { valence: 0.5, arousal: 0.6, dominance: 0.8 },
}

/** 影游情绪评估：逐节点 applyEmotionDelta 累积；base 缺省为中性账本。 */
export function evaluatePlayableEmotionPath(
  samples: PlayableEmotionSample[],
  base?: EmotionLedgerEntry,
): PlayableEmotionReport {
  let entry: EmotionLedgerEntry =
    base ?? {
      characterName: "player",
      netValue: 0,
      valence: 0,
      arousal: 0,
      dominance: 0,
      lastUpdatedChapter: 0,
      history: [],
    }
  const beats: PlayableEmotionBeat[] = []
  const path: string[] = []
  for (let i = 0; i < samples.length; i++) {
    const sample = samples[i]
    const axes = EMOTION_TAG_AXES[sample.tag] ?? { valence: 0, arousal: 0, dominance: 0 }
    entry = applyEmotionDelta(
      entry,
      {
        valence: sample.valence ?? axes.valence,
        arousal: sample.arousal ?? axes.arousal,
        dominance: sample.dominance ?? axes.dominance,
        reason: `影游节点 ${sample.nodeId}`,
      },
      i + 1,
    )
    path.push(sample.nodeId)
    beats.push({ nodeId: sample.nodeId, netValue: entry.netValue })
  }
  const circuit: PlayableEmotionReport["circuit"] = entry.netValue < -2 ? "suspend" : "ok"
  return { path, netValue: entry.netValue, circuit, beats }
}
