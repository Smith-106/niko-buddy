// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * context-budget-pruner.ts — Issue #156.2 写前上下文 L0/L1/L2 分层预算裁剪与信噪比账单器。
 *
 * 三层确定性预算策略（零 LLM、零写盘）：
 *   - L0（不可协商硬约束 / 当前章合同 / 零帧微态 / 生效保密锁与硬注入 / 用户 pin 块）：永不静默裁剪；超预算时显式标 `l0Overflow: true` 告警；
 *   - L1（当前场景 / 近期连续性 / POV 认知 / 活跃实体 / 伏笔）：按相关性与基础权重排序，仅在 L2 耗尽后裁剪；
 *   - L2（背景世界观 / 远期摘要 / 风格样例 / 软提示 / 已完结折叠区）：预算收紧时最先裁剪。
 */

import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { estimateTokens } from "@/lib/token-estimator"
import { logger, toErrorMessage } from "@/lib/utils"
import { isMissingFile } from "../chapter/chapter-ingest-utils"
import { foldDerivedStoreTextByRelevance } from "./context-derived-stores"
import { isContextPackFieldRendered, type LayeredRecallMode } from "./context-engine-prompt"
import type { ContextPack } from "./context-engine-types"

export type ContextBudgetTier = "L0" | "L1" | "L2"

export type ContextExclusionReason =
  | "muted"
  | "budget_exceeded"
  | "low_priority"
  | "duplicate"

export interface ContextBudgetConfigFile {
  budgetTokens?: number
  pinnedKeys?: string[]
  mutedKeys?: string[]
}

export interface ContextBudgetOverrideParams {
  budgetTokens?: number
  pinnedKeys?: string[]
  mutedKeys?: string[]
}

export interface ContextBudgetSliceSpec {
  key: string
  label: string
  tier: ContextBudgetTier
  content: string
  weight?: number
  relevanceScore?: number
  packField?: keyof ContextPack
}

export interface ContextBudgetIncludedSlice {
  key: string
  label: string
  tier: ContextBudgetTier
  effectiveTier: ContextBudgetTier
  tokens: number
  chars: number
  pinned: boolean
  score: number
}

export interface ContextBudgetExcludedSlice {
  key: string
  label: string
  tier: ContextBudgetTier
  tokens: number
  chars: number
  exclusionReason: ContextExclusionReason
  detail: string
}

export interface ContextBudgetPruneReport {
  totalBudgetTokens: number
  usedTokens: number
  remainingTokens: number
  l0Tokens: number
  l1Tokens: number
  l2Tokens: number
  l0Overflow: boolean
  l0OverflowTokens: number
  prunedCount: number
  mutedCount: number
  includedSlices: ContextBudgetIncludedSlice[]
  excludedSlices: ContextBudgetExcludedSlice[]
  pinnedKeys: string[]
  mutedKeys: string[]
  configSource: "default" | "file" | "request" | "merged"
  warnings: string[]
}

export interface PruneContextPackOptions {
  budgetTokens?: number
  /** 未提供请求/文件预算覆写时的项目默认预算（不触发 hasActiveOverrides）。 */
  defaultBudgetTokens?: number
  pinnedKeys?: readonly string[]
  mutedKeys?: readonly string[]
  fileConfig?: ContextBudgetConfigFile | null
  povCharacter?: string
  /** 分层召回模式（缺省 `"default"`，与 `contextPackToPrompt` 保持同步；非 `"full"` 时不把未渲染的 `recentChapterContents` 计入预算）。 */
  layeredRecall?: LayeredRecallMode
  extraSlices?: readonly ContextBudgetSliceSpec[]
}

export interface PruneContextPackResult {
  pack: ContextPack
  report: ContextBudgetPruneReport
  hasActiveOverrides: boolean
}

const DEFAULT_BUDGET_TOKENS = 16_000
const MIN_BUDGET_TOKENS = 100
const MAX_BUDGET_TOKENS = 500_000
const MAX_OVERRIDE_KEYS = 64
const BUDGET_CONFIG_FILENAME = "context-budget-config.json"

interface PackSliceDescriptor {
  key: keyof ContextPack
  label: string
  tier: ContextBudgetTier
  weight: number
  foldDerived?: boolean
}

const PACK_SLICE_DESCRIPTORS: readonly PackSliceDescriptor[] = [
  // L0: 非协商硬约束、本章合同、零帧微态、生效硬注入
  { key: "chapterGoal", label: "当前章目标合同", tier: "L0", weight: 100 },
  { key: "mustDo", label: "本章必做硬要求", tier: "L0", weight: 98 },
  { key: "mustAvoid", label: "本章禁忌红线", tier: "L0", weight: 98 },
  { key: "canonRules", label: "正史硬规则与不变量", tier: "L0", weight: 96 },
  { key: "outline", label: "本章大纲与细纲", tier: "L0", weight: 95 },
  { key: "previousChapterEnding", label: "上章尾段零帧微态", tier: "L0", weight: 94 },
  { key: "hardInject", label: "POV 认知硬注入与保密锁", tier: "L0", weight: 92 },
  { key: "revisionDirectives", label: "修订指令", tier: "L0", weight: 88 },

  // L1: 当前场景、近期连续性、POV 认知、关键实体、活跃伏笔
  { key: "characterStates", label: "角色状态与派生账本", tier: "L1", weight: 86, foldDerived: true },
  { key: "cognitionStates", label: "POV 认知边界", tier: "L1", weight: 84, foldDerived: true },
  { key: "narrativeVisibility", label: "叙事信息可见性", tier: "L1", weight: 82 },
  { key: "foreshadowingStates", label: "活跃伏笔状态", tier: "L1", weight: 80, foldDerived: true },
  { key: "recentSummaries", label: "近期章节摘要", tier: "L1", weight: 78 },
  { key: "recentStateDeltas", label: "近期状态增量", tier: "L1", weight: 76 },
  { key: "activeEntities", label: "条件路由活跃实体", tier: "L1", weight: 74 },
  { key: "timeline", label: "近期时间线锚点", tier: "L1", weight: 72 },
  { key: "characterAuras", label: "登场角色声线卡", tier: "L1", weight: 70 },
  { key: "soulDoc", label: "书籍灵魂设定", tier: "L1", weight: 68 },
  { key: "nextChapterAdvice", label: "承接建议", tier: "L1", weight: 66 },
  { key: "archetypeFingerprints", label: "近章原型去重指纹", tier: "L1", weight: 64 },
  { key: "temporalFacts", label: "时序事实条目", tier: "L1", weight: 62 },

  // L2: 背景世界观、远期历史、风格样例、检索补充与软提示
  { key: "segmentSummaries", label: "跨卷/段压缩摘要", tier: "L2", weight: 52 },
  { key: "worldBlueprint", label: "世界观骨架", tier: "L2", weight: 50 },
  { key: "relatedSettings", label: "扩展设定资料", tier: "L2", weight: 48 },
  { key: "relatedChapters", label: "四维历史反查", tier: "L2", weight: 46 },
  { key: "communitySummaries", label: "社区宏观摘要", tier: "L2", weight: 44 },
  { key: "searchResults", label: "向量/关键词检索片段", tier: "L2", weight: 42 },
  { key: "graphSearchResults", label: "图谱检索片段", tier: "L2", weight: 40 },
  { key: "writingStyle", label: "写作风格基调", tier: "L2", weight: 38 },
  { key: "voiceStyleGuide", label: "人声标点规范", tier: "L2", weight: 36 },
  { key: "styleExemplars", label: "风格正向范例", tier: "L2", weight: 34 },
  { key: "techniqueBlocks", label: "技法提示块", tier: "L2", weight: 32 },
  { key: "references", label: "显式引用资料", tier: "L2", weight: 30 },
  { key: "referenceBindings", label: "素材绑定参考", tier: "L2", weight: 28 },
  { key: "kbReferences", label: "外部知识库参考", tier: "L2", weight: 26 },
  { key: "formerFacts", label: "历史已失效事实", tier: "L2", weight: 24 },
  { key: "dismantlingReference", label: "拆文结构参考", tier: "L2", weight: 22 },
  { key: "recentChapterContents", label: "近期章节原文全量", tier: "L2", weight: 20 },
]

function sanitizeKeyArray(raw: unknown, field: string, strict: boolean): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw)) {
    if (strict) {
      throw new Error(`context.prepare_write 的 ${field} 必须是字符串数组`)
    }
    return undefined
  }
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item !== "string" || item.trim() === "") {
      if (strict) {
        throw new Error(`context.prepare_write 的 ${field} 仅允许非空字符串元素`)
      }
      continue
    }
    const clean = item.trim()
    if (clean.length > 80) {
      if (strict) {
        throw new Error(`context.prepare_write 的 ${field} 元素长度不能超过 80 字符`)
      }
      continue
    }
    if (!seen.has(clean)) {
      seen.add(clean)
      out.push(clean)
    }
  }
  if (strict && out.length > MAX_OVERRIDE_KEYS) {
    throw new Error(`context.prepare_write 的 ${field} 最多允许 ${MAX_OVERRIDE_KEYS} 项`)
  }
  return out.slice(0, MAX_OVERRIDE_KEYS)
}

/**
 * 解析并校验 `context.prepare_write` 的预算裁剪可选覆盖参数，同时返回剥离这些参数后的剩余对象。
 */
export function parseContextBudgetOverrideParams(params: Record<string, unknown>): {
  overrides: ContextBudgetOverrideParams
  restParams: Record<string, unknown>
} {
  const restParams: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(params)) {
    if (key !== "budgetTokens" && key !== "pinnedKeys" && key !== "mutedKeys") {
      restParams[key] = value
    }
  }
  const overrides: ContextBudgetOverrideParams = {}
  if (params.budgetTokens !== undefined) {
    if (
      typeof params.budgetTokens !== "number"
      || !Number.isInteger(params.budgetTokens)
      || params.budgetTokens < MIN_BUDGET_TOKENS
      || params.budgetTokens > MAX_BUDGET_TOKENS
    ) {
      throw new Error(
        `context.prepare_write 的 budgetTokens 必须是 ${MIN_BUDGET_TOKENS}..${MAX_BUDGET_TOKENS} 的整数`,
      )
    }
    overrides.budgetTokens = params.budgetTokens
  }
  const pinnedKeys = sanitizeKeyArray(params.pinnedKeys, "pinnedKeys", true)
  if (pinnedKeys !== undefined) overrides.pinnedKeys = pinnedKeys
  const mutedKeys = sanitizeKeyArray(params.mutedKeys, "mutedKeys", true)
  if (mutedKeys !== undefined) overrides.mutedKeys = mutedKeys
  return { overrides, restParams }
}

const TAURI_RUNTIME_UNAVAILABLE_RE =
  /Cannot read properties of undefined \(reading 'invoke'\)|__TAURI_INTERNALS__|\bwindow is not defined\b/i

/**
 * 严格只读加载 `.novel/context-budget-config.json`（仅 ENOENT 或纯 Node 无 Tauri 运行时返回 null，损坏 JSON 或非 ENOENT I/O 错误 fail-closed 抛出）。
 */
export async function loadContextBudgetConfig(
  projectPath: string,
  readRawFile: typeof readFile = readFile,
): Promise<ContextBudgetConfigFile | null> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const filePath = `${pp}/.novel/${BUDGET_CONFIG_FILENAME}`
  let raw: string
  try {
    raw = await readRawFile(filePath)
  } catch (err) {
    if (await isMissingFile(filePath, err)) return null
    if (readRawFile === readFile && TAURI_RUNTIME_UNAVAILABLE_RE.test(toErrorMessage(err))) {
      return null
    }
    const msg = `无法读取 ${BUDGET_CONFIG_FILENAME}：${toErrorMessage(err)}`
    logger.warn("context-budget-pruner", msg, { filePath })
    throw new Error(msg)
  }
  if (raw === undefined || raw === null) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch (err) {
    const msg = `${BUDGET_CONFIG_FILENAME} JSON 损坏：${toErrorMessage(err)}`
    logger.warn("context-budget-pruner", msg, { filePath })
    throw new Error(msg)
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const msg = `${BUDGET_CONFIG_FILENAME} 根节点必须是 JSON 对象`
    logger.warn("context-budget-pruner", msg, { filePath })
    throw new Error(msg)
  }
  const rec = parsed as Record<string, unknown>
  const config: ContextBudgetConfigFile = {}
  if (
    typeof rec.budgetTokens === "number"
    && Number.isInteger(rec.budgetTokens)
    && rec.budgetTokens >= MIN_BUDGET_TOKENS
    && rec.budgetTokens <= MAX_BUDGET_TOKENS
  ) {
    config.budgetTokens = rec.budgetTokens
  }
  const pinnedKeys = sanitizeKeyArray(rec.pinnedKeys, "pinnedKeys", false)
  if (pinnedKeys && pinnedKeys.length > 0) config.pinnedKeys = pinnedKeys
  const mutedKeys = sanitizeKeyArray(rec.mutedKeys, "mutedKeys", false)
  if (mutedKeys && mutedKeys.length > 0) config.mutedKeys = mutedKeys
  return config
}

function serializePackFieldContent(value: unknown): string {
  if (value === undefined || value === null) return ""
  if (typeof value === "string") return value.trim()
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      if (typeof item === "string") {
        if (item.trim()) parts.push(item.trim())
      } else if (item && typeof item === "object") {
        parts.push(JSON.stringify(item))
      }
    }
    return parts.join("\n").trim()
  }
  return ""
}

function extractChapterRelevanceKeywords(pack: ContextPack, povCharacter?: string): string[] {
  const keywords = new Set<string>()
  if (povCharacter && povCharacter.trim().length >= 2) {
    keywords.add(povCharacter.trim())
  }
  for (const entity of pack.activeEntities ?? []) {
    if (entity.name && entity.name.trim().length >= 2) {
      keywords.add(entity.name.trim())
    }
  }
  return [...keywords]
}

function computeRelevanceBoost(content: string, keywords: readonly string[]): number {
  if (keywords.length === 0 || !content) return 0
  const lower = content.toLowerCase()
  let hits = 0
  for (const kw of keywords) {
    if (lower.includes(kw.toLowerCase())) hits += 1
  }
  return Math.min(20, hits * 5)
}

function extractPackSlices(
  pack: ContextPack,
  keywords: readonly string[],
  layeredRecall: LayeredRecallMode,
  extraSlices?: readonly ContextBudgetSliceSpec[],
): { slices: ContextBudgetSliceSpec[]; foldedFields: Set<keyof ContextPack> } {
  const slices: ContextBudgetSliceSpec[] = []
  const foldedFields = new Set<keyof ContextPack>()

  for (const desc of PACK_SLICE_DESCRIPTORS) {
    if (
      desc.key === "recentChapterContents"
      && !isContextPackFieldRendered(desc.key, pack, { layeredRecall })
    ) {
      continue
    }
    const rawContent = serializePackFieldContent(pack[desc.key])
    if (!rawContent) continue
    if (desc.foldDerived && typeof pack[desc.key] === "string") {
      const folded = foldDerivedStoreTextByRelevance(rawContent, {
        keywords,
        sectionLabel: desc.label,
      })
      if (folded.activeText) {
        slices.push({
          key: String(desc.key),
          label: desc.label,
          tier: desc.tier,
          content: folded.activeText,
          weight: desc.weight,
          relevanceScore: computeRelevanceBoost(folded.activeText, keywords),
          packField: desc.key,
        })
      }
      if (folded.foldedBackgroundText) {
        foldedFields.add(desc.key)
        slices.push({
          key: `${String(desc.key)}:folded_l2`,
          label: `${desc.label}（已结/非本场折叠摘要）`,
          tier: "L2",
          content: folded.foldedBackgroundText,
          weight: Math.max(10, desc.weight - 40),
          relevanceScore: 0,
          packField: desc.key,
        })
      }
      continue
    }
    slices.push({
      key: String(desc.key),
      label: desc.label,
      tier: desc.tier,
      content: rawContent,
      weight: desc.weight,
      relevanceScore: desc.tier === "L1" ? computeRelevanceBoost(rawContent, keywords) : 0,
      packField: desc.key,
    })
  }

  for (const extra of extraSlices ?? []) {
    if (!extra.content.trim()) continue
    slices.push(extra)
  }
  return { slices, foldedFields }
}

function normalizeFingerprint(content: string): string {
  return content.replace(/\s+/g, " ").trim()
}

function clearPrunedPackField(target: ContextPack, key: keyof ContextPack): void {
  const current = target[key]
  if (typeof current === "string") {
    ;(target as unknown as Record<string, unknown>)[key] = ""
  } else if (Array.isArray(current)) {
    ;(target as unknown as Record<string, unknown>)[key] = []
  } else {
    delete (target as unknown as Record<string, unknown>)[key]
  }
}

interface PreparedSlice {
  spec: ContextBudgetSliceSpec
  effectiveTier: ContextBudgetTier
  pinned: boolean
  tokens: number
  chars: number
  score: number
  order: number
}

function resolvePinMuteSets(options: PruneContextPackOptions): {
  pinnedKeys: string[]
  mutedKeys: string[]
  pinnedSet: Set<string>
  mutedSet: Set<string>
  configSource: ContextBudgetPruneReport["configSource"]
  warnings: string[]
} {
  const filePinned = options.fileConfig?.pinnedKeys ?? []
  const fileMuted = options.fileConfig?.mutedKeys ?? []
  const reqPinned = options.pinnedKeys ?? []
  const reqMuted = options.mutedKeys ?? []
  const hasFile = Boolean(
    options.fileConfig
    && (options.fileConfig.budgetTokens !== undefined || filePinned.length > 0 || fileMuted.length > 0),
  )
  const hasReq =
    options.budgetTokens !== undefined || reqPinned.length > 0 || reqMuted.length > 0
  const configSource: ContextBudgetPruneReport["configSource"] =
    hasFile && hasReq ? "merged" : hasReq ? "request" : hasFile ? "file" : "default"

  const reqPinnedSet = new Set(reqPinned)
  const reqMutedSet = new Set(reqMuted)
  const pinnedSet = new Set<string>([...filePinned.filter((k) => !reqMutedSet.has(k)), ...reqPinned])
  const mutedSet = new Set<string>([...fileMuted.filter((k) => !reqPinnedSet.has(k)), ...reqMuted])
  const warnings: string[] = []
  for (const key of pinnedSet) {
    if (mutedSet.has(key)) {
      mutedSet.delete(key)
      warnings.push(`键「${key}」同时出现在 pinnedKeys 与 mutedKeys 中，已按 pin 优先保留`)
    }
  }
  return {
    pinnedKeys: [...pinnedSet],
    mutedKeys: [...mutedSet],
    pinnedSet,
    mutedSet,
    configSource,
    warnings,
  }
}

function partitionAndDedupeSlices(
  rawSlices: readonly ContextBudgetSliceSpec[],
  pinnedSet: ReadonlySet<string>,
  mutedSet: ReadonlySet<string>,
  excluded: ContextBudgetExcludedSlice[],
): { l0: PreparedSlice[]; l1: PreparedSlice[]; l2: PreparedSlice[]; mutedCount: number } {
  const l0: PreparedSlice[] = []
  const l1: PreparedSlice[] = []
  const l2: PreparedSlice[] = []
  let mutedCount = 0
  const seenFingerprints = new Set<string>()

  const prepared: PreparedSlice[] = rawSlices.map((spec, order) => {
    const pinned = pinnedSet.has(spec.key)
    const effectiveTier: ContextBudgetTier = pinned ? "L0" : spec.tier
    const tokens = Math.max(1, estimateTokens(spec.content))
    const score = (spec.weight ?? 50) + (spec.relevanceScore ?? 0)
    return { spec, effectiveTier, pinned, tokens, chars: spec.content.length, score, order }
  })

  // 先按层优先级处理，确保高优层先占用内容指纹，低优重复项标记为 duplicate
  const tierRank: Record<ContextBudgetTier, number> = { L0: 0, L1: 1, L2: 2 }
  prepared.sort(
    (a, b) =>
      tierRank[a.effectiveTier] - tierRank[b.effectiveTier]
      || b.score - a.score
      || a.order - b.order,
  )

  for (const item of prepared) {
    if (mutedSet.has(item.spec.key)) {
      mutedCount += 1
      excluded.push({
        key: item.spec.key,
        label: item.spec.label,
        tier: item.spec.tier,
        tokens: item.tokens,
        chars: item.chars,
        exclusionReason: "muted",
        detail: `已通过 mutedKeys 显式静音「${item.spec.key}」`,
      })
      continue
    }
    const fp = normalizeFingerprint(item.spec.content)
    if (item.effectiveTier !== "L0" && seenFingerprints.has(fp)) {
      excluded.push({
        key: item.spec.key,
        label: item.spec.label,
        tier: item.spec.tier,
        tokens: item.tokens,
        chars: item.chars,
        exclusionReason: "duplicate",
        detail: `内容与更高优先级上下文片段重复，已去重剔除`,
      })
      continue
    }
    seenFingerprints.add(fp)
    if (item.effectiveTier === "L0") l0.push(item)
    else if (item.effectiveTier === "L1") l1.push(item)
    else l2.push(item)
  }
  return { l0, l1, l2, mutedCount }
}

function admitL1AndL2Slices(
  l1: readonly PreparedSlice[],
  l2: readonly PreparedSlice[],
  initialRemaining: number,
  l0Overflow: boolean,
  included: ContextBudgetIncludedSlice[],
  excluded: ContextBudgetExcludedSlice[],
): { l1Tokens: number; l2Tokens: number } {
  let remaining = initialRemaining
  let l1Tokens = 0
  let l2Tokens = 0
  let l1DroppedAny = l0Overflow

  for (const item of l1) {
    if (!l0Overflow && item.tokens <= remaining) {
      remaining -= item.tokens
      l1Tokens += item.tokens
      included.push({
        key: item.spec.key, label: item.spec.label, tier: item.spec.tier, effectiveTier: "L1",
        tokens: item.tokens, chars: item.chars, pinned: false, score: item.score,
      })
    } else {
      l1DroppedAny = true
      excluded.push({
        key: item.spec.key, label: item.spec.label, tier: item.spec.tier,
        tokens: item.tokens, chars: item.chars, exclusionReason: "budget_exceeded",
        detail: l0Overflow
          ? "L0 必载区已超出总预算，L1 片段让位"
          : `剩余预算 ${remaining} tokens 不足容纳本片段（需 ${item.tokens} tokens）`,
      })
    }
  }

  for (const item of l2) {
    if (!l1DroppedAny && item.tokens <= remaining) {
      remaining -= item.tokens
      l2Tokens += item.tokens
      included.push({
        key: item.spec.key, label: item.spec.label, tier: item.spec.tier, effectiveTier: "L2",
        tokens: item.tokens, chars: item.chars, pinned: false, score: item.score,
      })
    } else {
      const reason: ContextExclusionReason = l1DroppedAny ? "low_priority" : "budget_exceeded"
      excluded.push({
        key: item.spec.key, label: item.spec.label, tier: item.spec.tier,
        tokens: item.tokens, chars: item.chars, exclusionReason: reason,
        detail: l1DroppedAny
          ? "高优先 L0/L1 已触发预算收紧，L2 背景区优先裁剪让位"
          : `剩余预算 ${remaining} tokens 不足容纳本 L2 片段（需 ${item.tokens} tokens）`,
      })
    }
  }

  return { l1Tokens, l2Tokens }
}

function resolvePositiveBudget(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined
}

function buildPrunedPack(
  pack: ContextPack,
  slices: readonly ContextBudgetSliceSpec[],
  foldedFields: ReadonlySet<keyof ContextPack>,
  excluded: readonly ContextBudgetExcludedSlice[],
): ContextPack {
  const excludedKeySet = new Set(excluded.map((e) => e.key))
  const slicesByField = new Map<keyof ContextPack, ContextBudgetSliceSpec[]>()
  for (const slice of slices) {
    if (!slice.packField) continue
    const list = slicesByField.get(slice.packField) ?? []
    list.push(slice)
    slicesByField.set(slice.packField, list)
  }
  const prunedPack: ContextPack = { ...pack }
  for (const [packField, fieldSlices] of slicesByField) {
    const kept = fieldSlices.filter((s) => !excludedKeySet.has(s.key))
    if (kept.length === 0) {
      clearPrunedPackField(prunedPack, packField)
    } else if (foldedFields.has(packField) && kept.length < fieldSlices.length) {
      ;(prunedPack as unknown as Record<string, unknown>)[packField] = kept
        .map((s) => s.content)
        .join("\n")
    }
  }
  return prunedPack
}

/**
 * 对 `ContextPack` 执行 L0/L1/L2 分层预算裁剪并生成结构化 Token 分账单。
 *
 * - L0 必载区绝不静默丢弃（仅当 L0 独自超出总预算时设置 `l0Overflow: true` 并告警）；
 * - L1 按相关性与权重优先录取，仅当 L1 某项超出剩余预算后进入耗尽态；
 * - L2 在 L1 耗尽后全部按 `low_priority` 让位，未耗尽时按权重录取直到触顶。
 */
export function pruneContextPackByBudget(
  pack: ContextPack,
  options: PruneContextPackOptions = {},
): PruneContextPackResult {
  const resolvedBudget =
    resolvePositiveBudget(options.budgetTokens)
    ?? resolvePositiveBudget(options.fileConfig?.budgetTokens)
    ?? resolvePositiveBudget(options.defaultBudgetTokens)
    ?? DEFAULT_BUDGET_TOKENS
  const totalBudgetTokens = Math.max(MIN_BUDGET_TOKENS, Math.floor(resolvedBudget))
  const { pinnedKeys, mutedKeys, pinnedSet, mutedSet, configSource, warnings } =
    resolvePinMuteSets(options)
  const keywords = extractChapterRelevanceKeywords(pack, options.povCharacter)
  const layeredRecall: LayeredRecallMode = options.layeredRecall ?? "default"
  const { slices, foldedFields } = extractPackSlices(pack, keywords, layeredRecall, options.extraSlices)

  const included: ContextBudgetIncludedSlice[] = []
  const excluded: ContextBudgetExcludedSlice[] = []
  const { l0, l1, l2, mutedCount } = partitionAndDedupeSlices(slices, pinnedSet, mutedSet, excluded)

  let l0Tokens = 0
  for (const item of l0) {
    l0Tokens += item.tokens
    included.push({
      key: item.spec.key, label: item.spec.label, tier: item.spec.tier, effectiveTier: "L0",
      tokens: item.tokens, chars: item.chars, pinned: item.pinned, score: item.score,
    })
  }

  const l0Overflow = l0Tokens > totalBudgetTokens
  const l0OverflowTokens = l0Overflow ? l0Tokens - totalBudgetTokens : 0
  if (l0Overflow) {
    warnings.push(
      `L0 必载硬约束已占用 ${l0Tokens} tokens，超过总预算 ${totalBudgetTokens} tokens（溢出 ${l0OverflowTokens} tokens）；L0 保持完整，L1/L2 已全部让位`,
    )
  }

  const { l1Tokens, l2Tokens } = admitL1AndL2Slices(
    l1, l2, Math.max(0, totalBudgetTokens - l0Tokens), l0Overflow, included, excluded,
  )
  const prunedPack = buildPrunedPack(pack, slices, foldedFields, excluded)
  const usedTokens = l0Tokens + l1Tokens + l2Tokens
  const report: ContextBudgetPruneReport = {
    totalBudgetTokens, usedTokens, remainingTokens: Math.max(0, totalBudgetTokens - usedTokens),
    l0Tokens, l1Tokens, l2Tokens, l0Overflow, l0OverflowTokens,
    prunedCount: excluded.length - mutedCount, mutedCount,
    includedSlices: included, excludedSlices: excluded,
    pinnedKeys, mutedKeys, configSource, warnings,
  }
  return { pack: prunedPack, report, hasActiveOverrides: configSource !== "default" }
}
