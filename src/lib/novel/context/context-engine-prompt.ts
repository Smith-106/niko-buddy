/**
 * context-engine-prompt.ts — ContextPack → prompt 文本渲染族（纯搬迁，零逻辑变更）
 *
 * 从 context-engine.ts 抽出（P1 巨文件拆分，swarm ts-bloat-20261017 裁决）。
 * 承载 LayeredRecallMode / ContextPackToPromptOptions / FieldConfig /
 * FIELD_CONFIGS / FORMER_FACTS_CAP / contextPackToPrompt。
 */
import i18n from "@/i18n"
import { charsForTextTokenBudget, estimateTokens } from "@/lib/token-estimator"
import { trimContextPack, type ContextPack, type ContextEntity } from "./context-engine"
import type { HardInjectItem } from "./search-adapter"
import type { TemporalFact } from "../memory/temporal-memory"
import type { StyleExemplar } from "../de-ai/style-exemplars-loader"
import { applySectionCharBudget } from "./context-pack-format-helpers"
import { PROTECTED_COMPACT_FIELDS } from "./context-compact"
import { PROTECTED_TRIM_FIELDS, SECTION_PRIORITY_BY_FIELD } from "./context-engine-gaps"

/** Layered recall mode (Tencent L0–L3 inspired; default = scenario+persona). */
export type LayeredRecallMode = "default" | "full" | "scenario_persona"

export interface ContextPackToPromptOptions {
  excludeOutline?: boolean
  /**
   * G6：canonRules 段只渲染 **temporal 增量**（base 已进稳定缓存段）。
   *
   * 置 true 时 canonRules 段输出 `full` 去掉 `base` 前缀后的后缀；若 base 不是
   * full 的前缀（上游 join 语义变化等异常），退化为完整 canonRules —— 宁可失去
   * 缓存收益，也不丢规则。与 `renderCanonRulesBaseForStablePrefix` 成对使用。
   */
  excludeCanonRulesBase?: boolean
  temporalFactsEnabled?: boolean
  /**
   * E-02 (C-10): 硬注入段渲染开关（`contextPackToPrompt` 级默认 false 保单测/直调零副作用；
   * 生产主链由 `DEFAULT_NOVEL_CONFIG.hardInjectEnabled = true` 显式透传开启，传 false 可即时回退）。
   */
  hardInjectEnabled?: boolean
  /**
   * default / scenario_persona: L2+L3 first; L1-heavy blocks only when temporalFactsEnabled or full.
   * full: include all present sections (still subject to tokenBudget).
   */
  layeredRecall?: LayeredRecallMode
  /** Soft per-section character budget (after join of array items). */
  sectionCharBudget?: number
  /** Phase 1: 按字段定制的字符上限（优先生效，未指定字段回退 sectionCharBudget）。 */
  sectionCharBudgets?: Partial<Record<keyof ContextPack, number>>
}

interface FieldConfig {
  titleKey: string
  /** R2-W06：i18n 缺键时兜底标题，绝不把裸 key 泄漏进 Prompt。 */
  fallbackTitle?: string
  fieldKey: keyof ContextPack
  /**
   * F-06: 条件渲染谓词 — 仅当返回 true 才把该段渲染进 prompt.
   * flag=false 时完全跳过该段, 保 prompt 字节级不变 (R1).
   */
  renderIf?: (
    pack: ContextPack,
    flags: { temporalFactsEnabled: boolean; layeredRecall: LayeredRecallMode; hardInjectEnabled: boolean },
  ) => boolean
  /**
   * 对象数组序列化 — 把 ContextEntity[] 格式化为 string[], 避免 [object Object].
   */
  serialize?: (
    content: unknown,
    pack: ContextPack,
    flags: { temporalFactsEnabled: boolean; layeredRecall: LayeredRecallMode; hardInjectEnabled: boolean },
  ) => string | string[]
  /** Soft layer tag for docs / budget policy (not a hard gate). */
  layer?: "L0" | "L1" | "L2" | "L3" | "aux"
}

function resolveFieldTitle(config: FieldConfig): string {
  if (config.fallbackTitle && !i18n.exists(config.titleKey)) {
    return config.fallbackTitle
  }
  return i18n.t(config.titleKey)
}

/**
 * C（方案 X 全做 M+）P0 护栏：former 事实独立分块渲染条数上限。
 * 压缩误导空间（失效事实不应喧宾夺主），与有效 temporal 块解耦。
 */
const FORMER_FACTS_CAP = 8

const FIELD_CONFIGS: FieldConfig[] = [
  { titleKey: "novel.contextPack.currentChapterGoal", fieldKey: "chapterGoal", layer: "L2" },
  { titleKey: "novel.contextPack.mustDo.title", fieldKey: "mustDo", layer: "L2" },
  { titleKey: "novel.contextPack.mustAvoid.title", fieldKey: "mustAvoid", layer: "L2" },
  { titleKey: "novel.contextPack.nextChapterAdvice.title", fieldKey: "nextChapterAdvice", layer: "L2" },
  {
    titleKey: "novel.contextPack.archetypeFingerprints",
    fallbackTitle: "## 近章原型去重指纹",
    fieldKey: "archetypeFingerprints",
    layer: "L2",
    renderIf: (pack) => Boolean(pack.archetypeFingerprints?.trim()),
  },
  { titleKey: "novel.contextPack.soulDoc", fieldKey: "soulDoc", layer: "L3" },
  { titleKey: "novel.contextPack.recentRevisionDirectives", fieldKey: "revisionDirectives", layer: "L2" },
  { titleKey: "novel.contextPack.requiredOutline", fieldKey: "outline", layer: "L2" },
  {
    titleKey: "novel.contextPack.recentChapterContents",
    fieldKey: "recentChapterContents",
    layer: "L0",
    // L0-ish raw chapter bodies: only in full recall to avoid context blow-up
    renderIf: (_pack, flags) => flags.layeredRecall === "full",
  },
  { titleKey: "novel.contextPack.recentPlotSummaries", fieldKey: "recentSummaries", layer: "L2" },
  {
    // P2-IMP-10 (M2): stateDelta 键控子表段 — additive 独立分块，renderIf 非空才渲染
    // （空 store / 无快照时不渲染，recentSummaries 现路径字节级不动）。
    titleKey: "novel.contextPack.recentStateDeltas",
    fieldKey: "recentStateDeltas",
    layer: "L2",
    renderIf: (pack) => Boolean(pack.recentStateDeltas),
  },
  {
    titleKey: "novel.contextPack.segmentSummaries",
    fieldKey: "segmentSummaries",
    layer: "L2",
    renderIf: (pack) => Boolean(pack.segmentSummaries),
  },
  { titleKey: "novel.contextPack.previousChapterEnding", fieldKey: "previousChapterEnding", layer: "L2" },
  { titleKey: "novel.contextPack.characterStates", fieldKey: "characterStates", layer: "L3" },
  { titleKey: "novel.contextPack.characterAuras", fieldKey: "characterAuras", layer: "L3" },
  { titleKey: "novel.contextPack.cognitionStates", fieldKey: "cognitionStates", layer: "L3" },
  { titleKey: "novel.contextPack.foreshadowingStates", fieldKey: "foreshadowingStates", layer: "L2" },
  { titleKey: "novel.contextPack.timeline", fieldKey: "timeline", layer: "L2" },
  { titleKey: "novel.contextPack.relatedSettings", fieldKey: "relatedSettings", layer: "L3" },
  {
    titleKey: "novel.contextPack.canonRules",
    fieldKey: "canonRules",
    layer: "L1",
    // L1-heavy: default path keeps when present; full always; scenario_persona skips unless temporal on
    renderIf: (pack, flags) => {
      if (flags.layeredRecall === "full") return true
      if (flags.layeredRecall === "scenario_persona" && !flags.temporalFactsEnabled) return false
      return Boolean(pack.canonRules && (Array.isArray(pack.canonRules) ? pack.canonRules.length : pack.canonRules))
    },
  },
  { titleKey: "novel.contextPack.writingStyle", fieldKey: "writingStyle", layer: "L3" },
  {
    titleKey: "novel.contextPack.styleExemplars",
    fallbackTitle: "## 风格示范锚点（正向参考）",
    fieldKey: "styleExemplars",
    layer: "L3",
    renderIf: (pack) => (pack.styleExemplars?.length ?? 0) > 0,
    serialize: (content) => {
      const exemplars = content as StyleExemplar[]
      const markTypeLabels: Record<StyleExemplar["markType"], string> = {
        style: "文风",
        voice: "声线/对白",
        pacing: "节奏",
        thrill: "爽感兑现",
        pull: "追读钩子",
        consistency: "设定自洽",
      }
      return exemplars
        .filter((ex) => Boolean(ex && typeof ex.text === "string" && ex.text.trim()))
        .map((ex) => {
          const label = markTypeLabels[ex.markType] ?? ex.markType ?? "文风"
          const noteSuffix = ex.note?.trim() ? `（注：${ex.note.trim()}）` : ""
          return `- [${label}] ${ex.text.trim()}${noteSuffix}`
        })
    },
  },
  {
    titleKey: "novel.contextPack.voiceStyleGuide",
    fallbackTitle: "## 声音与风格指南",
    fieldKey: "voiceStyleGuide",
    layer: "L3",
    renderIf: (pack) => Boolean(pack.voiceStyleGuide?.trim()),
  },
  {
    // Phase 1: 接入 context-engine-technique-sources 生成的 techniqueBlocks（空值不渲染，零行为回归）
    titleKey: "novel.contextPack.techniqueBlocks",
    fallbackTitle: "## 写作技法规则",
    fieldKey: "techniqueBlocks",
    layer: "L2",
    renderIf: (pack) => typeof pack.techniqueBlocks === "string" && pack.techniqueBlocks.trim().length > 0,
  },
  { titleKey: "novel.contextPack.searchResults", fieldKey: "searchResults", layer: "aux" },
  { titleKey: "novel.contextPack.graphSearchResults", fieldKey: "graphSearchResults", layer: "aux" },
  { titleKey: "novel.contextPack.communitySummaries", fieldKey: "communitySummaries", layer: "L2" },
  {
    // MIG-002: 世界骨架段 — additive 独立分块；renderIf 非空才渲染
    // （空/无 blueprint → undefined → 不渲染，字节级不变）。
    titleKey: "novel.contextPack.worldBlueprint",
    fieldKey: "worldBlueprint",
    layer: "L2",
    renderIf: (pack) => Boolean(pack.worldBlueprint),
  },
  {
    // MIG-003: 叙事信息差可见性段 — additive 独立分块；renderIf 非空才渲染
    // （空 store/无可见声明 → undefined → 不渲染，字节级不变）。
    titleKey: "novel.contextPack.narrativeVisibility",
    fieldKey: "narrativeVisibility",
    layer: "L2",
    renderIf: (pack) => Boolean(pack.narrativeVisibility),
  },
  { titleKey: "novel.contextPack.relatedChapters", fieldKey: "relatedChapters", layer: "L2" },
  // Wave 2 (v2.5.0): @引用段渲染条目（additive，与 relatedChapters 同款）
  { titleKey: "novel.contextPack.references", fieldKey: "references", layer: "aux" },
  {
    // P1-IMP-13 (A1a): 素材引用绑定段 — additive 独立字段；renderIf 非空才渲染
    // （零绑定 / 加载失败 → undefined → 不渲染，字节级不变）。
    titleKey: "novel.contextPack.referenceBindings",
    fieldKey: "referenceBindings",
    layer: "aux",
    renderIf: (pack) => Boolean(pack.referenceBindings),
  },
  {
    // E-02 (C-9/D6): 硬注入段 — 独立 additive 分块（绝不并入 canonRules / searchResults）。
    // renderIf 双门控：hardInjectEnabled flag（可逆上线）+ 条目非空（空数据不渲染，字节级不变）。
    titleKey: "novel.contextPack.hardInject",
    fieldKey: "hardInject",
    layer: "L1",
    renderIf: (pack, flags) => flags.hardInjectEnabled === true && (pack.hardInject?.length ?? 0) > 0,
    serialize: (content) => {
      const items = content as HardInjectItem[]
      return items.map((item) => `- ${item.text}`)
    },
  },
  {
    titleKey: "novel.contextPack.activeEntities",
    fieldKey: "activeEntities",
    layer: "L1",
    renderIf: (pack, flags) =>
      (flags.temporalFactsEnabled === true || flags.layeredRecall === "full") &&
      (pack.activeEntities?.length ?? 0) > 0,
    serialize: (content) => {
      const entities = content as ContextEntity[]
      return entities.map((e) => "- " + e.name + (e.tags && e.tags.length ? " (tags: " + e.tags.join(", ") + ")" : ""))
    },
  },
  {
    // C：已失效（曾成立）事实独立分块 —— 禁并入 canonRules / 有效 temporal 块（P0 护栏）。
    titleKey: "novel.contextPack.formerFacts",
    fieldKey: "formerFacts",
    layer: "L2",
    // 仅当存在 former 事实才渲染；former 为空 → 不渲染（字节级不变，由数据空保证，无独立 flag 门控）。
    renderIf: (pack) => (pack.formerFacts?.length ?? 0) > 0,
    serialize: (content, pack) => {
      const former = content as TemporalFact[]
      // P0 护栏：条数上限 cap，压缩误导空间。
      const capped = former.slice(0, FORMER_FACTS_CAP)
      // 最佳努力配对：同 (subject,predicate) 的当前有效事实作为替代事实（曾以为X→现Y）。
      const currentByKey = new Map<string, TemporalFact>()
      for (const f of pack.temporalFacts ?? []) {
        currentByKey.set(`${f.subject}::${f.predicate}`, f)
      }
      return capped.map((f) => {
        const window = `[第${f.validFrom}章起→第${f.validUntil}章失效]`
        const formerPhrase = f.object ? `${f.subject}${f.predicate ? f.predicate + " " : ""}${f.object}` : f.subject
        const replacement = currentByKey.get(`${f.subject}::${f.predicate}`)
        const replPhrase = replacement?.object
          ? `${replacement.subject}${replacement.predicate ? replacement.predicate + " " : ""}${replacement.object}`
          : ""
        if (replacement && replPhrase) {
          return `- ${window} 曾以为「${formerPhrase}」→ 现「${replPhrase}」`
        }
        return `- ${window} 曾以为「${formerPhrase}」（当前已失效，禁止作为当前叙述事实）`
      })
    },
  },
]



/**
 * G6：把 `canonRules` 拆成「稳定段（base）」与「动态段（temporal 增量）」。
 *
 * **单一真源**：稳定段与动态段必须从同一个函数取值，否则两侧归一化不一致时
 * 会出现「base 既在稳定段又在动态段」的重复渲染。
 *
 * 归一化：上游 `joinNonEmpty` 对每个 part 做 `.trim()`，所以 base 实际以
 * `base.trim()` 的形式出现在 `canonRules` 头部；两侧都用 trim 后的 base。
 *
 * 退化：base 为空、或 `full` 不以 base 开头（上游语义变化、CRLF、行尾空格等
 * 导致 startsWith 不成立）时，**清空稳定段**并让完整 canonRules 走动态段。
 * 宁可零缓存收益，也绝不重复渲染规则（重复会把「降费」变成「增费」）。
 */
export function splitCanonRules(pack: ContextPack): { stable: string; delta: string } {
  const base = (pack.canonRulesBase ?? "").replace(/\r\n/g, "\n").trim()
  const full = (pack.canonRules ?? "").replace(/\r\n/g, "\n")
  if (!base) return { stable: "", delta: full }
  if (full === base) return { stable: base, delta: "" }
  if (full.startsWith(`${base}\n`)) {
    return { stable: base, delta: full.slice(base.length).replace(/^\n+/, "") }
  }
  return { stable: "", delta: full }
}

/**
 * G6：canonRules 去掉项目级 base 前缀后的 **temporal 增量**（内容级等价）。
 *
 * 退化时返回完整 canonRules。调用方若要**同时**渲染稳定段，必须用
 * [`splitCanonRules`]（它在退化时同时清空稳定段），否则会重复渲染 base。
 */
export function canonRulesDelta(full: string, base: string): string {
  return splitCanonRules({ canonRules: full, canonRulesBase: base } as ContextPack).delta
}

/**
 * G6：把 `canonRulesBase` 渲染成**稳定缓存段**用的文本（标题 + 基线内容）。
 *
 * 与 `contextPackToPrompt` 的 canonRules 段同源渲染，保证两段拼起来恰好等于
 * 原 canonRules，不重复、不丢失。空串不进稳定段（避免无意义的前缀抖动）。
 */
export function renderCanonRulesBaseForStablePrefix(pack: ContextPack): string {
  const config = FIELD_CONFIGS.find((c) => c.fieldKey === "canonRules")!
  // 单一真源：与动态段同源切分，退化时稳定段为空（绝不重复渲染）。
  const { stable } = splitCanonRules(pack)
  if (!stable) return ""
  return [resolveFieldTitle(config), stable].join("\n")
}

interface RenderedFieldSection {
  fieldKey: keyof ContextPack
  title: string
  content: string | string[]
}

function estimatePromptTokens(text: string): number {
  return estimateTokens(text)
}

function charsForTokenBudget(text: string, tokenBudget: number): number {
  return charsForTextTokenBudget(text, tokenBudget)
}

function renderSectionsPrompt(
  headerLines: readonly string[],
  fieldSections: readonly RenderedFieldSection[],
  droppedLabels: readonly string[],
): string {
  const lines: string[] = [...headerLines]
  for (const { title, content } of fieldSections) {
    lines.push(title)
    if (Array.isArray(content)) {
      for (const item of content) lines.push(item)
    } else {
      lines.push(content)
    }
    lines.push("")
  }
  if (droppedLabels.length > 0) {
    lines.push(`[...上下文已按优先级裁剪低优分段: ${droppedLabels.join("、")}...]`)
  }
  return lines.join("\n")
}

function buildRenderedSections(
  targetPack: ContextPack,
  layeredRecall: LayeredRecallMode,
  options: ContextPackToPromptOptions | undefined,
  recordGaps: boolean,
): RenderedFieldSection[] {
  const fieldSections: RenderedFieldSection[] = []
  for (const config of FIELD_CONFIGS) {
    // 如果设置了 excludeOutline，跳过大纲字段
    if (options?.excludeOutline && config.fieldKey === "outline") {
      continue
    }

    // F-06: 条件渲染守卫 — renderIf 返回 false (如 temporalFactsEnabled=false) 时完全跳过该段, 保 prompt 字节级不变
    const flags = {
      temporalFactsEnabled: options?.temporalFactsEnabled === true,
      layeredRecall,
      hardInjectEnabled: options?.hardInjectEnabled === true,
    }
    if (config.renderIf && !config.renderIf(targetPack, flags)) continue

    let raw = targetPack[config.fieldKey] as string | string[]
    // G6：动态段只放 temporal 增量。退化（base 不是前缀）时 splitCanonRules
    // 返回完整 canonRules 且稳定段为空，不会出现两段都含 base 的重复渲染。
    let titleSuffix = ""
    if (options?.excludeCanonRulesBase && config.fieldKey === "canonRules") {
      const split = splitCanonRules(targetPack)
      raw = split.delta
      // 稳定段已占用了同名标题；增量段加后缀区分，避免 prompt 里出现两个
      // 完全相同的「## 禁止违背」，同时保留该段的可识别性。
      // 注意口径变化（MINOR-2）：sectionCharBudget 现在只作用在 delta 上，
      // 所以该段上限 = base（零截断走稳定段） + sectionCharBudget。
      if (split.stable) titleSuffix = i18n.t("novel.contextPack.canonRulesTemporalSuffix")
    }
    const serialized = config.serialize ? config.serialize(raw, targetPack, flags) : raw
    const effectiveCap = options?.sectionCharBudgets?.[config.fieldKey] ?? options?.sectionCharBudget
    const content = applySectionCharBudget(serialized, effectiveCap)
    if (recordGaps && Array.isArray(targetPack.gaps) && effectiveCap && effectiveCap > 0) {
      const beforeLen = Array.isArray(serialized) ? serialized.join("\n").length : (serialized?.length ?? 0)
      const afterLen = Array.isArray(content) ? content.join("\n").length : (content?.length ?? 0)
      if (beforeLen > 0 && afterLen < beforeLen) {
        const ref = `section:${String(config.fieldKey)}`
        if (!targetPack.gaps.some((g) => g.ref === ref && g.type === "truncated")) {
          targetPack.gaps.push({
            type: "truncated",
            ref,
            reason: "budget_exceeded",
            originalLength: beforeLen,
            retainedLength: afterLen,
          })
        }
      }
    }
    const hasContent = Array.isArray(content) ? content.length > 0 : Boolean(content)
    if (!hasContent) continue
    fieldSections.push({ fieldKey: config.fieldKey, title: resolveFieldTitle(config) + titleSuffix, content })
  }

  // R2-W06：按语言无关 fieldKey 排序（免疫英文 locale 与 G6 titleSuffix）
  fieldSections.sort((a, b) => {
    const priorityA = SECTION_PRIORITY_BY_FIELD[a.fieldKey] ?? 999
    const priorityB = SECTION_PRIORITY_BY_FIELD[b.fieldKey] ?? 999
    return priorityA - priorityB
  })
  return fieldSections
}

export function contextPackToPrompt(
  pack: ContextPack,
  tokenBudget?: number,
  options?: ContextPackToPromptOptions,
): string {
  const headerLines: string[] = [
    i18n.t("novel.contextPack.title"),
    "",
    i18n.t("novel.contextPack.currentTask"),
    pack.task,
    "",
  ]

  const layeredRecall: LayeredRecallMode = options?.layeredRecall ?? "default"
  const fieldSections = buildRenderedSections(pack, layeredRecall, options, true)

  const fullPrompt = renderSectionsPrompt(headerLines, fieldSections, [])

  if (tokenBudget && tokenBudget > 0 && fullPrompt.length > tokenBudget) {
    // COR (odyssey-review): CJK chars tokenize ~1 token/1.5char, not 1/4.
    if (estimatePromptTokens(fullPrompt) <= tokenBudget) return fullPrompt

    // STD-W4-13：先接入 trimContextPack 执行预算感知四级压缩（微压缩→dropOrder→摘要占位→收口），
    // 并还原 PROTECTED_TRIM_FIELDS 守卫 P0/P1 保护段（outline/canonRules/soulDoc/chapterGoal/mustDo/mustAvoid/characterStates/hardInject）。
    // 扣除 headerLines、PROTECTED_TRIM_FIELDS（除 trimContextPack 已计入的 task/canonRules）及非保护段标题所占 token，
    // 让 trimContextPack 与最终完整 prompt 的渲染预算处于同一真实剩余空间内。
    const protectedSections = fieldSections.filter((s) => PROTECTED_TRIM_FIELDS.has(s.fieldKey))
    const protectedOnlyPrompt = renderSectionsPrompt(headerLines, protectedSections, [])
    const nonProtectedTitles = fieldSections
      .filter((s) => !PROTECTED_TRIM_FIELDS.has(s.fieldKey))
      .map((s) => s.title)
      .join("\n")
    const renderedFieldKeys = new Set(fieldSections.map((s) => s.fieldKey))
    const packForTrim: ContextPack = { ...pack }
    if (!renderedFieldKeys.has("recentChapterContents")) {
      packForTrim.recentChapterContents = []
    }
    if (options?.excludeCanonRulesBase) {
      packForTrim.canonRules = splitCanonRules(pack).delta
    }
    const alreadyCountedInTrim = estimatePromptTokens(
      [packForTrim.task, packForTrim.canonRules].filter(Boolean).join("\n"),
    )
    const renderedOverheadTokens = Math.max(
      0,
      estimatePromptTokens(protectedOnlyPrompt) +
        estimatePromptTokens(nonProtectedTitles) -
        alreadyCountedInTrim,
    )
    const trimTokenBudget = Math.max(1, tokenBudget - renderedOverheadTokens)
    const trimResult = trimContextPack(packForTrim, trimTokenBudget, {
      excludeOutline: options?.excludeOutline,
      budgetUnit: "tokens",
    })
    const effectivePack: ContextPack = { ...trimResult.pack }
    const packRecord = pack as unknown as Record<string, unknown>
    const effectiveRecord = effectivePack as unknown as Record<string, unknown>
    for (const protectedKey of PROTECTED_TRIM_FIELDS) {
      if (protectedKey in packRecord) {
        effectiveRecord[protectedKey] = packRecord[protectedKey]
      }
    }

    const trimmedFieldSections = buildRenderedSections(effectivePack, layeredRecall, options, false)
    const droppedLabels: string[] = []
    let keptSections: RenderedFieldSection[]
    if (trimmedFieldSections.length > 0 || fieldSections.length === 0) {
      const keptKeys = new Set(trimmedFieldSections.map((s) => s.fieldKey))
      for (const s of fieldSections) {
        if (!keptKeys.has(s.fieldKey)) {
          droppedLabels.push(s.title.replace(/^##\s*/, ""))
        }
      }
      keptSections = trimmedFieldSections.map((s) => ({ ...s }))
    } else {
      // 全非保护段被 L4 清空时保留原始分段，交由下方逐段淘汰与 CJK 加权尾截断保底
      keptSections = fieldSections.map((s) => ({ ...s }))
    }

    let currentPrompt = renderSectionsPrompt(headerLines, keptSections, droppedLabels)

    // 当且仅当剩余分段数 > 1 时整段剔除最低优非保护段；仅剩最后 1 段时留给下方 CJK 加权尾截断，避免整包清空
    while (keptSections.length > 1 && estimatePromptTokens(currentPrompt) > tokenBudget) {
      let dropIdx = -1
      let maxPriority = -Infinity
      for (let i = 0; i < keptSections.length; i += 1) {
        const s = keptSections[i]!
        if (PROTECTED_TRIM_FIELDS.has(s.fieldKey)) continue
        const p = SECTION_PRIORITY_BY_FIELD[s.fieldKey] ?? 999
        if (p > maxPriority) {
          maxPriority = p
          dropIdx = i
        }
      }
      if (dropIdx < 0) break
      const [removed] = keptSections.splice(dropIdx, 1)
      droppedLabels.push(removed.title.replace(/^##\s*/, ""))
      currentPrompt = renderSectionsPrompt(headerLines, keptSections, droppedLabels)
    }

    // 极端保底：全部非保护段已剔除（或仅剩最后 1 段）仍超预算时，对最长分段做 CJK 加权尾段截断（保 P0 前缀不断）
    currentPrompt = truncateLongestSectionsWithinBudget(
      currentPrompt,
      headerLines,
      keptSections,
      droppedLabels,
      tokenBudget,
    )

    // P0 恢复包接线：Pass 2 四级压缩实际生效时，在严格不超 tokenBudget 且不挤占已保留段落的前提下追加恢复包，防止压缩后失忆。
    if (trimResult.restorePack) {
      currentPrompt = appendRestorePackWithinBudget(currentPrompt, trimResult.restorePack, tokenBudget)
    }

    return currentPrompt
  }

  return fullPrompt
}

function truncateLongestSectionsWithinBudget(
  initialPrompt: string,
  headerLines: readonly string[],
  keptSections: RenderedFieldSection[],
  droppedLabels: readonly string[],
  tokenBudget: number,
): string {
  let currentPrompt = initialPrompt
  const tailNotice = "\n[...该分段尾部已按Token预算截断...]"
  const trimmedProtected = new Set<keyof ContextPack>()
  const originalBodies = new Map<keyof ContextPack, string>()
  for (const s of keptSections) {
    originalBodies.set(s.fieldKey, Array.isArray(s.content) ? s.content.join("\n") : s.content)
  }
  while (estimatePromptTokens(currentPrompt) > tokenBudget) {
    // 极端预算保底时严格维持 P0 > P1 优先级：先收缩非 P0 保护段（如 characterStates/foreshadowingStates），
    // 最后才动 P0 规则段（PROTECTED_COMPACT_FIELDS：canonRules/outline/mustAvoid/hardInject 等），防止 P1 反压抹除 P0 前缀。
    let longestIdx = -1
    let longestIsP0 = true
    let longestLen = 0
    for (let i = 0; i < keptSections.length; i += 1) {
      const s = keptSections[i]!
      if (trimmedProtected.has(s.fieldKey)) continue
      const body = Array.isArray(s.content) ? s.content.join("\n") : s.content
      const isP0 = PROTECTED_COMPACT_FIELDS.has(s.fieldKey as string)
      if (
        longestIdx < 0 ||
        (!isP0 && longestIsP0) ||
        (isP0 === longestIsP0 && body.length > longestLen)
      ) {
        longestIsP0 = isP0
        longestLen = body.length
        longestIdx = i
      }
    }
    if (longestIdx < 0) {
      // 极端预算仍超限时绝不盲切整串破坏 P0 分段结构：
      // 1) 先清零所有残留非 P0 分段；2) 对每个 P0 分段按比例保底保留标题与前缀，并附结构化预算告警标记。
      const p0Only = keptSections.filter((s) => PROTECTED_COMPACT_FIELDS.has(s.fieldKey as string))
      const candidates = p0Only.length > 0 ? p0Only : keptSections
      if (candidates.length > 0) {
        const p0Notice = "\n[...P0预算受限截断，请增大上下文预算...]"
        const compactSections = candidates.map((s) => {
          const body = originalBodies.get(s.fieldKey) ?? (Array.isArray(s.content) ? s.content.join("\n") : s.content)
          return { ...s, content: body.slice(0, Math.min(body.length, 48)) + p0Notice }
        })
        let compactPrompt = renderSectionsPrompt(headerLines, compactSections, droppedLabels)
        if (estimatePromptTokens(compactPrompt) <= tokenBudget) {
          return compactPrompt
        }
        const buildMinPrompt = (keepLen: number) =>
          renderSectionsPrompt(
            headerLines,
            candidates.map((s) => {
              const body = originalBodies.get(s.fieldKey) ?? (Array.isArray(s.content) ? s.content.join("\n") : s.content)
              return { ...s, content: keepLen > 0 ? `${body.slice(0, Math.min(body.length, keepLen))}\n[...P0预算受限...]` : "[P0预算受限]" }
            }),
            [],
          )
        let lo = 0
        let hi = Math.max(
          8,
          Math.floor(charsForTokenBudget(compactPrompt, Math.max(16, tokenBudget)) / Math.max(1, compactSections.length)) - 12,
        )
        let bestPrompt = buildMinPrompt(0)
        if (estimatePromptTokens(bestPrompt) <= tokenBudget) {
          while (lo <= hi) {
            const mid = Math.floor((lo + hi) / 2)
            const trial = buildMinPrompt(mid)
            if (estimatePromptTokens(trial) <= tokenBudget) {
              bestPrompt = trial
              lo = mid + 1
            } else {
              hi = mid - 1
            }
          }
          return bestPrompt
        }
        const safeSlice = bestPrompt.slice(0, Math.max(0, charsForTokenBudget(bestPrompt, tokenBudget) - 14))
        return `${safeSlice}\n[P0预算受限]`
      }
      return currentPrompt.slice(0, charsForTokenBudget(currentPrompt, tokenBudget))
    }
    const target = keptSections[longestIdx]!
    const body = Array.isArray(target.content) ? target.content.join("\n") : target.content
    const targetChars = charsForTokenBudget(currentPrompt, tokenBudget)
    const excess = Math.max(1, currentPrompt.length - targetChars)
    // 从估算上限起步；若截断提示引入更高 CJK 密度导致 token 仍超预算，则二分收缩 keepLen 保住完整截断提示与最长 P0 前缀
    const initialKeep = Math.max(0, body.length - excess - tailNotice.length)
    const renderWithKeep = (len: number) => {
      target.content = len > 0 ? body.slice(0, len) + tailNotice : tailNotice.trim()
      return renderSectionsPrompt(headerLines, keptSections, droppedLabels)
    }
    currentPrompt = renderWithKeep(initialKeep)
    if (initialKeep > 0 && estimatePromptTokens(currentPrompt) > tokenBudget) {
      let lo = 0
      let hi = initialKeep
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (estimatePromptTokens(renderWithKeep(mid)) <= tokenBudget) {
          lo = mid
        } else {
          hi = mid - 1
        }
      }
      currentPrompt = renderWithKeep(lo)
    }
    trimmedProtected.add(target.fieldKey)
  }
  return currentPrompt
}

function appendRestorePackWithinBudget(
  currentPrompt: string,
  restorePack: string,
  tokenBudget: number,
): string {
  const trimmedRestore = restorePack.trim()
  if (!trimmedRestore) return currentPrompt
  const prefix = currentPrompt.endsWith("\n") ? "## 压缩恢复包\n" : "\n## 压缩恢复包\n"
  const fullCandidate = `${currentPrompt}${prefix}${trimmedRestore}`
  if (estimatePromptTokens(fullCandidate) <= tokenBudget) {
    return fullCandidate
  }
  const baseWithPrefix = `${currentPrompt}${prefix}`
  const remainingTokens = tokenBudget - estimatePromptTokens(baseWithPrefix) - 1
  if (remainingTokens < 12) {
    return currentPrompt
  }
  const estimatedChars = Math.min(trimmedRestore.length, charsForTokenBudget(trimmedRestore, remainingTokens))
  let lo = 0
  let hi = Math.max(0, estimatedChars)
  const renderCandidate = (len: number) => `${baseWithPrefix}${trimmedRestore.slice(0, len).trimEnd()}…`
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimatePromptTokens(renderCandidate(mid)) <= tokenBudget) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  if (lo <= 0) return currentPrompt
  return renderCandidate(lo)
}

/**
 * 判断 `ContextPack` 某字段在给定 `layeredRecall` / flag 下是否会被 `contextPackToPrompt` 实际渲染。
 * 单一真相源：直接委托 `FIELD_CONFIGS` 的 `renderIf`，避免预算裁剪器与渲染器口径漂移。
 */
export function isContextPackFieldRendered(
  fieldKey: keyof ContextPack,
  pack: ContextPack,
  flags?: {
    layeredRecall?: LayeredRecallMode
    temporalFactsEnabled?: boolean
    hardInjectEnabled?: boolean
  },
): boolean {
  const config = FIELD_CONFIGS.find((c) => c.fieldKey === fieldKey)
  if (!config || !config.renderIf) return true
  return config.renderIf(pack, {
    layeredRecall: flags?.layeredRecall ?? "default",
    temporalFactsEnabled: flags?.temporalFactsEnabled === true,
    hardInjectEnabled: flags?.hardInjectEnabled === true,
  })
}
