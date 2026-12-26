import { parseFrontmatter } from "@/lib/frontmatter"
import { parseChineseInteger } from "../chapter/chapter-import"
import {
  OUTLINE_MODEL_SCHEMA_VERSION,
  flattenOutlineChapters,
  normalizeOutlineModel,
  normalizeOutlinePov,
  outlineChapterId,
  type OutlineModel,
  type OutlineModelChapter,
  type OutlineModelVolume,
} from "./outline-model"
import { normalizeLiteraryContractInput, type ChapterLiteraryContract } from "../de-ai/literary-contract"

/**
 * Markdown → 大纲模型解析器。
 *
 * 两级策略（结构优先、正则回退）：
 *   1. **结构化**：frontmatter 带 `outline_model` 整对象，或带 `volume`/`chapter`
 *      等字段 → 直接采信。
 *   2. **回退**：按 heading / 粗体 / 列表 / 裸文本四类前缀识别「第N卷 / 第N章」
 *      与固定小节（本章目标/场景/情绪/登场/伏笔/约束）。
 *
 * 回退解析必然有损（作者自由写法无法穷举），因此结果始终带 warnings，供导入流程
 * 提示人工确认；解析器本身不写盘、不猜测不存在的结构。
 *
 * confidence 契约（D2）：三档 high/medium/low + 数值 `confidenceScore`(0..1) +
 * `signals` 明细。硬不变量：**最高档 ⇒ warnings 为空且 filledSections > 0** ——
 * 只凭「看到了卷/章标题」就判 high 会让「标题全对、字段全丢」拿到假高置信。
 */

export type OutlineModelParseSource = "frontmatter" | "heading"

/** confidence 量化的原始信号（可复算、可单测，不是黑箱分数）。 */
export interface OutlineModelParseSignals {
  volumeHeadings: number
  chapterHeadings: number
  /**
   * 真实章数（`flattenOutlineChapters(model).length`）—— titleRate / fillRate 的分母。
   * R-07/R-21：分母必须是真实章数，不能用 heading 出现次数（结构化复用不自增 heading，
   * 重复章号会让 heading 数 ≠ 章数，两种情形都会把分数算错）。
   */
  chapterCount: number
  nonEmptyTitles: number
  filledSections: number
  warnings: number
}

export interface ParsedOutlineModel {
  model: OutlineModel
  confidence: "high" | "medium" | "low"
  confidenceScore: number
  signals: OutlineModelParseSignals
  warnings: string[]
  source: OutlineModelParseSource
}

export interface ParseOutlineModelOptions {
  /** 无 frontmatter 时间戳时的回填值；调用方通常传 utils.todayStamp()。 */
  updatedAt?: string
}

const VOLUME_HEADING_RE =
  /^#{1,6}\s*(?:第\s*([0-9零〇一二两三四五六七八九十百千万]+)\s*卷|卷\s*([0-9零〇一二两三四五六七八九十百千万]+)|Volume\s*(\d+))[:：\s]*(.*)$/i
const CHAPTER_HEADING_RE =
  /^#{1,6}\s*(?:第\s*([0-9零〇一二两三四五六七八九十百千万]+)\s*[章回]|Chapter\s*(\d+))[:：\s]*(.*)$/i
const SECTION_HEADING_RE = /^#{2,6}\s*(.+?)\s*$/
const LIST_PREFIX_RE = /^\s*(?:[-*+]|\d+\.)\s+/
const FORESHADOW_ID_RE = /[A-Z]{2,}-\d+/

// 不带 `#` 的同类形态（粗体 / 列表 / 裸文本）：孵化器真实产出会写成这样。
const VOLUME_TEXT_RE =
  /^(?:第\s*([0-9零〇一二两三四五六七八九十百千万]+)\s*卷|卷\s*([0-9零〇一二两三四五六七八九十百千万]+)|Volume\s*(\d+))[:：\s]*(.*)$/i
const CHAPTER_TEXT_RE =
  /^(?:第\s*([0-9零〇一二两三四五六七八九十百千万]+)\s*[章回]|Chapter\s*(\d+))[:：\s]*(.*)$/i
/** 粗体行内标签：`**本章目标**：内容`（孵化器 prompt 常见的紧凑写法）。 */
const INLINE_SECTION_RE = /^\*\*(.+?)\*\*\s*[:：]\s*(.*)$/

/**
 * 无编号章标题（R-10 / N-01）：序章/序幕/楔子/引子/终章/尾声/番外。
 * 这类章没有可解析的章号 → 只做合成编号，绝不夺走显式「第N章」的 N（BG-1）。
 *
 * N-01：旧写法把「楔子」写成「榉子」（U+6989 ≠ U+6954），最常用的序章别名整章静默
 * 丢失。此处同时接受单字「楔」（`楔子` 必须排在 `楔` 之前，否则 `$` 锚点会因余下「子」失败）。
 */
const SPECIAL_CHAPTER_RE =
  /^#{1,6}\s*(序章|序幕|楔子|楔|引子|终章|尾声|番外)(?:[:：\s]+(.*))?$/
const SPECIAL_CHAPTER_TEXT_RE = /^(序章|序幕|楔子|楔|引子|终章|尾声|番外)(?:[:：\s]+(.*))?$/

/**
 * 小节标签黑名单：这些标签语义上**不是**大纲字段，必须整体丢弃。
 * 不加这层会因 matchKey 的 startsWith 后缀匹配把「目标读者」误吞进 prose.goal
 * （`目标读者`.startsWith(`目标`) === true），让读者定位污染本章目标。
 */
const LABEL_BLACKLIST = ["目标读者", "场景地点", "情绪基调", "人物表"]

const GOAL_KEYS = ["本章目标", "目标", "章节目标", "章节定位", "核心事件"]
const ARC_KEYS = ["弧线", "所属弧线", "arc", "章尾钩子"]
const POV_KEYS = ["视角", "POV", "pov", "叙事视角"]
const SCENE_KEYS = ["场景", "场景序列", "分场", "场景顺序"]
const EMOTION_KEYS = ["情绪", "情绪线", "情绪曲线", "情绪变化"]
const ENTITY_KEYS = ["登场", "登场角色", "实体", "出场角色", "人物状态"]
const FORESHADOW_KEYS = ["伏笔", "伏笔引用", "伏笔与追踪"]
const CONSTRAINT_KEYS = ["约束", "禁止", "限制", "约束与禁止"]
const CONFLICT_CONTRACT_KEYS = ["核心冲突", "冲突契约"]
const HOOK_CONTRACT_KEYS = ["钩子契约", "钩子目标"]
const THRILL_BEAT_KEYS = ["爽点节拍", "爽感节拍"]
const PAYOFF_CONTRACT_KEYS = ["兑现点", "爽点兑现"]
/** 卷级目标：OutlineModel 无独立字段（用户锁定「只加 pov」），只能写 volume.arc。 */
const VOLUME_GOAL_KEYS = ["本卷目标"]

const ALL_SECTION_KEYS = [
  GOAL_KEYS,
  ARC_KEYS,
  POV_KEYS,
  SCENE_KEYS,
  EMOTION_KEYS,
  ENTITY_KEYS,
  FORESHADOW_KEYS,
  CONSTRAINT_KEYS,
  CONFLICT_CONTRACT_KEYS,
  HOOK_CONTRACT_KEYS,
  THRILL_BEAT_KEYS,
  PAYOFF_CONTRACT_KEYS,
  VOLUME_GOAL_KEYS,
]

/** 剥离小节标签的排版噪声（有序前缀 / 括号序号 / 【】 / 粗体），顺序固定。 */
function normalizeLabel(value: string): string {
  let text = value.trim()
  text = text.replace(/^\d+[.、)]\s*/, "")
  text = text.replace(/^[（(][一二三四五六七八九十百千万0-9]+[）)]\s*/, "")
  const bracketed = /^【(.+)】$/.exec(text)
  if (bracketed) text = bracketed[1]
  const bolded = /^\*\*(.+)\*\*$/.exec(text)
  if (bolded) text = bolded[1]
  return text.replace(/[\s:：]/g, "")
}

function matchKey(label: string, keys: string[]): boolean {
  const normalized = normalizeLabel(label)
  // 黑名单先判：否则 startsWith 后缀匹配会让「目标读者」命中原目标。
  if (LABEL_BLACKLIST.some((blocked) => normalized === blocked || normalized.startsWith(blocked))) {
    return false
  }
  return keys.some((key) => normalized === normalizeLabel(key) || normalized.startsWith(normalizeLabel(key)))
}

function isSectionLabel(label: string): boolean {
  return ALL_SECTION_KEYS.some((keys) => matchKey(label, keys))
}

/**
 * 剥离行内排版标记，并告知「是否带前缀」（粗体 / 列表 / 有序序号）。
 * prefixed=true 说明作者明确把它当条目写，可以放宽裸文本护栏。
 */
function stripLineMarkup(line: string): { text: string; prefixed: boolean } {
  const trimmed = line.trim()
  const bolded = /^\*\*(.+)\*\*$/.exec(trimmed)
  if (bolded) return { text: bolded[1].trim(), prefixed: true }
  if (/^[-*+]\s+/.test(trimmed)) {
    return { text: trimmed.replace(/^[-*+]\s+/, "").trim(), prefixed: true }
  }
  if (/^\d+[.、)]\s+/.test(trimmed)) {
    return { text: trimmed.replace(/^\d+[.、)]\s+/, "").trim(), prefixed: true }
  }
  return { text: trimmed, prefixed: false }
}

/**
 * 章后裸摘要行判定（N-02）：④'' 只接「章标题后紧邻的第一个非空行」，且该行必须是散文。
 * 表格行 / 代码围栏 / 分隔线 / 单级 `#` 标题 / 引用块都不是散文 —— 台词、表格、引用、
 * 结构标记一旦被吸进 prose.goal，既污染字段又把 confidence 抬成假 high。
 */
function isBareSummaryLine(text: string): boolean {
  if (/^\|/.test(text)) return false
  if (/^(?:`{3,}|~{3,})/.test(text)) return false
  if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(text)) return false
  if (/^#(?!#)/.test(text)) return false
  if (/^>/.test(text)) return false
  // 行内粗体台词（`**苏七**：你真的要走？`）：整行不是粗体，stripLineMarkup 判不出
  // prefixed，必须在这里拦 —— 否则台词会被写成章节目标。
  if (/^\*\*.+\*\*\s*[:：]/.test(text)) return false
  return true
}

function numberFromLabel(raw: string | undefined): number | null {
  if (!raw) return null
  if (/^\d+$/.test(raw)) {
    const parsed = Number(raw)
    return Number.isFinite(parsed) ? parsed : null
  }
  return parseChineseInteger(raw)
}

function splitInlineList(raw: string): string[] {
  return raw
    .split(/[、,，;；]/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function collectListItems(lines: string[]): string[] {
  const items: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    if (LIST_PREFIX_RE.test(trimmed)) {
      const item = trimmed.replace(LIST_PREFIX_RE, "").trim()
      if (item) items.push(item)
      continue
    }
    items.push(...splitInlineList(trimmed))
  }
  return items
}

function readStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === "string" ? item.trim() : "")).filter(Boolean)
  }
  if (typeof value === "string") return splitInlineList(value)
  return []
}

function readNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string") return numberFromLabel(value.trim())
  return null
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

function createChapter(
  volume: number,
  chapter: number,
  title: string,
  updatedAt: string,
): OutlineModelChapter {
  return {
    id: outlineChapterId(volume, chapter),
    volume,
    chapter,
    title,
    pov: "",
    arc: "",
    entities: [],
    foreshadow: { plant: [], payoff: [] },
    constraints: [],
    prose: { goal: "", scenes: [], emotion: "" },
    updatedAt,
  }
}

function readStructuredLiteraryContract(
  source: Record<string, unknown>,
): ChapterLiteraryContract | undefined {
  const nestedRaw = source.literaryContract ?? source.literary_contract
  let nestedObj: unknown = nestedRaw
  if (typeof nestedRaw === "string") {
    const trimmed = nestedRaw.trim()
    if (trimmed.startsWith("{")) {
      try {
        nestedObj = JSON.parse(trimmed)
      } catch {
        nestedObj = undefined
      }
    }
  }
  const fromNested = normalizeLiteraryContractInput(nestedObj)
  if (fromNested) return fromNested
  return normalizeLiteraryContractInput({
    conflict: source.conflict,
    hook: source.hook,
    thrillBeat: source.thrillBeat ?? source.thrill_beat,
    payoff: source.payoff,
  })
}

function readStructuredChapter(
  fm: Record<string, unknown>,
  fallbackTitle: string,
  updatedAt: string,
): OutlineModelChapter | null {
  const volume = readNumber(fm.volume)
  const chapter = readNumber(fm.chapter)
  if (volume === null || chapter === null) return null
  const built = createChapter(volume, chapter, readString(fm.title) || fallbackTitle, updatedAt)
  built.arc = readString(fm.arc)
  built.pov = normalizeOutlinePov(readString(fm.pov))
  built.entities = readStringArray(fm.entities)
  built.constraints = readStringArray(fm.constraints)
  built.foreshadow = {
    plant: readStringArray(fm.foreshadow_plant ?? fm.foreshadowPlant),
    payoff: readStringArray(fm.foreshadow_payoff ?? fm.foreshadowPayoff),
  }
  const literaryContract = readStructuredLiteraryContract(fm)
  if (literaryContract) built.literaryContract = literaryContract
  return built
}

function sectionText(body: string[]): string {
  return body.map((line) => line.trim()).filter(Boolean).join("\n")
}

/**
 * 同一章可能同时有「弧线」与「章尾钩子」两节，直接覆盖会丢内容 → 追加。
 * 同理卷级「本卷目标」只能写 volume.arc（OutlineModel 无独立字段）。
 */
function appendText(existing: string, next: string): string {
  const current = existing.trim()
  if (!current) return next
  if (!next) return current
  return `${current}\n${next}`
}

/**
 * 列表类字段合并去重（R-08）：别名同时命中时不得互相覆盖，也不得重复堆同一项。
 * 保序：先既有项、后新项，首个出现的顺序即最终顺序。
 */
function mergeList(existing: string[], next: string[]): string[] {
  const merged: string[] = []
  for (const item of [...existing, ...next]) {
    const trimmed = item.trim()
    if (merged.includes(trimmed)) continue
    merged.push(trimmed)
  }
  return merged
}

function applySection(chapter: OutlineModelChapter, label: string, body: string[]): void {
  if (matchKey(label, ARC_KEYS)) {
    chapter.arc = appendText(chapter.arc, sectionText(body))
    return
  }
  if (matchKey(label, POV_KEYS)) {
    // R-08：别名（视角 / POV / 叙事视角）同时命中时不得互相覆盖。
    chapter.pov = appendText(chapter.pov, sectionText(body))
    return
  }
  if (matchKey(label, GOAL_KEYS)) {
    chapter.prose.goal = appendText(chapter.prose.goal, sectionText(body))
    return
  }
  if (matchKey(label, SCENE_KEYS)) {
    chapter.prose.scenes = mergeList(chapter.prose.scenes, collectListItems(body))
    return
  }
  if (matchKey(label, EMOTION_KEYS)) {
    chapter.prose.emotion = appendText(chapter.prose.emotion, sectionText(body))
    return
  }
  if (matchKey(label, ENTITY_KEYS)) {
    chapter.entities = mergeList(chapter.entities, collectListItems(body))
    return
  }
  if (matchKey(label, CONSTRAINT_KEYS)) {
    chapter.constraints = mergeList(chapter.constraints, collectListItems(body))
    return
  }
  if (matchKey(label, CONFLICT_CONTRACT_KEYS)) {
    const next = sectionText(body)
    if (next) {
      chapter.literaryContract = {
        ...(chapter.literaryContract ?? { conflict: "", hook: "" }),
        conflict: appendText(chapter.literaryContract?.conflict ?? "", next),
      }
    }
    return
  }
  if (matchKey(label, HOOK_CONTRACT_KEYS)) {
    const next = sectionText(body)
    if (next) {
      chapter.literaryContract = {
        ...(chapter.literaryContract ?? { conflict: "", hook: "" }),
        hook: appendText(chapter.literaryContract?.hook ?? "", next),
      }
    }
    return
  }
  if (matchKey(label, THRILL_BEAT_KEYS)) {
    const next = sectionText(body)
    if (next) {
      chapter.literaryContract = {
        ...(chapter.literaryContract ?? { conflict: "", hook: "" }),
        thrillBeat: appendText(chapter.literaryContract?.thrillBeat ?? "", next),
      }
    }
    return
  }
  if (matchKey(label, PAYOFF_CONTRACT_KEYS)) {
    const next = sectionText(body)
    if (next) {
      chapter.literaryContract = {
        ...(chapter.literaryContract ?? { conflict: "", hook: "" }),
        payoff: appendText(chapter.literaryContract?.payoff ?? "", next),
      }
    }
    return
  }
  if (matchKey(label, FORESHADOW_KEYS)) {
    for (const line of body) {
      const trimmed = line.trim()
      if (!trimmed) continue
      const ids = trimmed.match(new RegExp(FORESHADOW_ID_RE.source, "g")) ?? []
      const target = /埋|plant/i.test(trimmed)
        ? chapter.foreshadow.plant
        : /收|回收|payoff/i.test(trimmed)
          ? chapter.foreshadow.payoff
          : null
      if (target && ids.length > 0) {
        for (const id of ids) {
          if (!target.includes(id)) target.push(id)
        }
      }
    }
  }
}

/**
 * 字段填充计数：八类结构字段（含 pov）里非空的项数（foreshadow 任一方向即算填充）。
 * R-20：pov 是一等结构字段，不计数会让「只填了 POV」的章拿到假低置信。
 */
function countFilledSections(chapter: OutlineModelChapter): number {
  let filled = 0
  if (chapter.arc.trim()) filled += 1
  if (chapter.pov.trim()) filled += 1
  if (chapter.prose.goal.trim()) filled += 1
  if (chapter.prose.scenes.length > 0) filled += 1
  if (chapter.prose.emotion.trim()) filled += 1
  if (chapter.entities.length > 0) filled += 1
  if (chapter.foreshadow.plant.length > 0 || chapter.foreshadow.payoff.length > 0) filled += 1
  if (chapter.constraints.length > 0) filled += 1
  return filled
}

function buildSignals(
  model: OutlineModel,
  input: { volumeHeadings: number; chapterHeadings: number; warnings: number },
): OutlineModelParseSignals {
  const chapters = flattenOutlineChapters(model)
  return {
    volumeHeadings: input.volumeHeadings,
    chapterHeadings: input.chapterHeadings,
    chapterCount: chapters.length,
    nonEmptyTitles: chapters.filter((chapter) => chapter.title.trim().length > 0).length,
    filledSections: chapters.reduce((sum, chapter) => sum + countFilledSections(chapter), 0),
    warnings: input.warnings,
  }
}

function clamp01(value: number): number {
  if (value < 0) return 0
  if (value > 1) return 1
  return value
}

/**
 * 量化打分（权重固定、可复算）：基线 0.2 + 有章标题 0.25 + 有卷标题 0.2 +
 * 标题非空率 0.2 + 字段填充率 0.25 - 每条 warning 0.05。
 *
 * R-07/R-21：titleRate/fillRate 的分母用**真实章数** chapterCount（不是 heading 出现次数），
 * 两个比率显式 clamp01 —— 旧写法用「heading 数 × 7」做分母，且分母下限取 1，
 * 零 heading 时分母饱和，两个字段就能拿满分（假 high）。
 */
function scoreConfidence(signals: OutlineModelParseSignals): number {
  const chapterCount = Math.max(signals.chapterCount, 1)
  const titleRate = clamp01(signals.nonEmptyTitles / chapterCount)
  const fillRate = clamp01(signals.filledSections / (chapterCount * 8))
  const raw =
    0.2 +
    0.25 * (signals.chapterCount > 0 ? 1 : 0) +
    0.2 * (signals.volumeHeadings > 0 ? 1 : 0) +
    0.2 * titleRate +
    0.25 * fillRate -
    0.05 * signals.warnings
  return Math.round(clamp01(raw) * 1000) / 1000
}

/**
 * 量化分 → 三档。硬不变量：最高档必须同时满足 warnings 为空且字段填充数 > 0，
 * 否则「标题全对、字段全丢」会拿到假高置信。
 */
function gradeConfidence(
  signals: OutlineModelParseSignals,
  warnings: string[],
): { confidence: ParsedOutlineModel["confidence"]; confidenceScore: ParsedOutlineModel["confidenceScore"] } {
  const confidenceScore = scoreConfidence(signals)
  const filledSections = signals.filledSections
  if (confidenceScore >= 0.8 && warnings.length === 0 && filledSections > 0) {
    return { confidence: "high", confidenceScore }
  }
  if (confidenceScore >= 0.5) return { confidence: "medium", confidenceScore }
  return { confidence: "low", confidenceScore }
}

/** 解析 Markdown 大纲为模型。 */
interface OutlineMarkdownParseState {
  updatedAt: string
  volumes: OutlineModelVolume[]
  warnings: string[]
  structured: OutlineModelChapter | null
  currentVolume: OutlineModelVolume | null
  currentChapter: OutlineModelChapter | null
  currentSection: { label: string; body: string[] } | null
  pendingTitle: { volume: OutlineModelVolume | null }
  volumeHeadings: number
  chapterHeadings: number
  syntheticChapters: Set<OutlineModelChapter>
  summarySlot: { open: boolean }
  volumeFallbackWarned: boolean
}

function parseInlineFrontmatterOutlineModel(
  inlineModel: Record<string, unknown>,
  updatedAt: string,
): ParsedOutlineModel {
  const model = readModelObject(inlineModel, updatedAt)
  const inlineWarnings =
    model.volumes.length > 0 ? [] : ["frontmatter.outline_model 未包含任何卷"]
  const signals = buildSignals(model, {
    volumeHeadings: model.volumes.length,
    chapterHeadings: flattenOutlineChapters(model).length,
    warnings: inlineWarnings.length,
  })
  // 该分支无 heading 信号：字段全空只能是 low（分数固定 1 或 0.3）。
  const confident = signals.filledSections > 0 && inlineWarnings.length === 0
  return {
    model,
    confidence: confident ? "high" : "low",
    confidenceScore: confident ? 1 : 0.3,
    signals,
    warnings: inlineWarnings,
    source: "frontmatter",
  }
}

function flushOutlineSection(state: OutlineMarkdownParseState): void {
  if (state.currentSection) {
    if (state.currentChapter) {
      applySection(state.currentChapter, state.currentSection.label, state.currentSection.body)
    } else if (state.currentVolume && matchKey(state.currentSection.label, ARC_KEYS)) {
      state.currentVolume.arc = appendText(
        state.currentVolume.arc,
        sectionText(state.currentSection.body),
      )
    } else if (state.currentVolume && matchKey(state.currentSection.label, VOLUME_GOAL_KEYS)) {
      // 卷级目标在 OutlineModel 里无独立字段（用户锁定「只加 pov」）→ 只能进 volume.arc。
      state.currentVolume.arc = appendText(
        state.currentVolume.arc,
        sectionText(state.currentSection.body),
      )
    }
  }
  state.currentSection = null
}

function ensureOutlineVolume(
  state: OutlineMarkdownParseState,
  number: number,
  title: string,
): OutlineModelVolume {
  const existing = state.volumes.find((volume) => volume.number === number)
  if (existing) return existing
  const created: OutlineModelVolume = { number, title, arc: "", chapters: [] }
  state.volumes.push(created)
  return created
}

function clampOutlineNumber(
  warnings: string[],
  raw: number | null,
  fallback: number,
  kind: string,
): number {
  if (raw === null) return fallback
  if (raw <= 0 || raw > 999) {
    warnings.push(`${kind}非法：${raw}，已回落为 ${fallback}`)
    return fallback
  }
  return raw
}

function warnOutlineVolumeFallback(state: OutlineMarkdownParseState): void {
  if (state.volumeFallbackWarned) return
  state.volumeFallbackWarned = true
  state.warnings.push("未识别到卷标题，全部章节归入第 1 卷")
}

function openOutlineVolume(
  state: OutlineMarkdownParseState,
  numberRaw: number | null,
  rawTitle: string,
): void {
  flushOutlineSection(state)
  state.pendingTitle.volume = null
  const number = clampOutlineNumber(state.warnings, numberRaw, state.volumes.length + 1, "卷号")
  const title = rawTitle.trim()
  state.currentVolume = ensureOutlineVolume(state, number, title || `第${number}卷`)
  if (!title) state.pendingTitle.volume = state.currentVolume
  state.currentChapter = null
  state.volumeHeadings += 1
}

function openOutlineChapter(
  state: OutlineMarkdownParseState,
  numberRaw: number | null,
  rawTitle: string,
  options: { special?: string } = {},
): void {
  flushOutlineSection(state)
  state.pendingTitle.volume = null
  const title = rawTitle.trim()
  if (!state.currentVolume) {
    state.currentVolume = ensureOutlineVolume(state, 1, "第1卷")
    warnOutlineVolumeFallback(state)
  }
  const volume = state.currentVolume
  const maxChapter = volume.chapters.reduce((max, item) => Math.max(max, item.chapter), 0)
  const explicit =
    numberRaw !== null && Number.isInteger(numberRaw) && numberRaw > 0 && numberRaw <= 999

  if (!explicit) {
    const number = maxChapter + 1
    state.warnings.push(
      options.special
        ? `未识别到章号：${options.special}，已按顺序编号为 ${number}`
        : `章号非法：${String(numberRaw)}，已按顺序编号为 ${number}`,
    )
    const created = createChapter(volume.number, number, title, state.updatedAt)
    state.syntheticChapters.add(created)
    volume.chapters.push(created)
    state.currentChapter = created
    state.chapterHeadings += 1
    return
  }

  const sameNumber = volume.chapters.find((item) => item.chapter === numberRaw)
  if (sameNumber && sameNumber === state.structured) {
    state.currentChapter = sameNumber
    if (title && !sameNumber.title.trim()) sameNumber.title = title
    return
  }

  if (sameNumber && state.syntheticChapters.has(sameNumber)) {
    const renumber = volume.chapters.reduce((max, item) => Math.max(max, item.chapter), 0) + 1
    sameNumber.chapter = renumber
    sameNumber.id = outlineChapterId(volume.number, renumber)
    state.warnings.push(`章号冲突：合成章已重编号为 ${sameNumber.id}（${numberRaw} 归显式章）`)
  }

  const duplicated = volume.chapters.find((item) => item.chapter === numberRaw)
  if (duplicated) {
    const renumber = volume.chapters.reduce((max, item) => Math.max(max, item.chapter), 0) + 1
    state.warnings.push(`章号重复：第${numberRaw}章 重复出现，后一章重编号为 ${renumber}`)
    const created = createChapter(volume.number, renumber, title, state.updatedAt)
    volume.chapters.push(created)
    state.currentChapter = created
    state.chapterHeadings += 1
    return
  }

  const created = createChapter(volume.number, numberRaw, title, state.updatedAt)
  volume.chapters.push(created)
  state.currentChapter = created
  state.chapterHeadings += 1
}

function isOutlineVolumeTitleContinuation(line: string): boolean {
  if (line.length > 30) return false
  if (line.endsWith("。") || line.endsWith("；")) return false
  if (SECTION_HEADING_RE.test(line)) return false
  // R-12：不得把粗体台词 / 引用块 / 表格 / 列表条目 / 行内标签写进 volumes[].title。
  if (/^\*\*.+\*\*\s*[:：]/.test(line)) return false
  if (/^[>|]/.test(line)) return false
  if (/^[-*+]\s+/.test(line) || /^\d+[.、)]\s+/.test(line)) return false
  /* v8 ignore next -- 台账 outline-model-parse.ts：被同函数上方 /^\*\*.+\*\*\s*[:：]/ 遮蔽 —— 该式无 $ 锚点，匹配范围严格包含 INLINE_SECTION_RE(/^\*\*(.+?)\*\*\s*[:：]\s*(.*)$/) 的同一前缀，能走到本行的行必已在上方 return false */
  if (INLINE_SECTION_RE.test(line)) return false
  const stripped = stripLineMarkup(line)
  if (VOLUME_TEXT_RE.test(stripped.text) || CHAPTER_TEXT_RE.test(stripped.text)) return false
  if (isSectionLabel(stripped.text)) return false
  if (/[：:]/.test(stripped.text)) return false
  return true
}

function tryConsumeOutlineTextHeading(
  state: OutlineMarkdownParseState,
  trimmed: string,
  strippedText: string,
  prefixed: boolean,
  summarySlotWasOpen: boolean,
): boolean {
  const textCandidate =
    prefixed || (trimmed.length <= 50 && !trimmed.endsWith("。") && !trimmed.endsWith("；"))
  if (!textCandidate) return false

  const volumeText = VOLUME_TEXT_RE.exec(strippedText)
  if (volumeText) {
    openOutlineVolume(
      state,
      numberFromLabel(volumeText[1] ?? volumeText[2] ?? volumeText[3]),
      volumeText[4] ?? "",
    )
    return true
  }
  const chapterText = CHAPTER_TEXT_RE.exec(strippedText)
  if (chapterText) {
    openOutlineChapter(state, numberFromLabel(chapterText[1] ?? chapterText[2]), chapterText[3] ?? "")
    state.summarySlot.open = true
    return true
  }
  const specialChapterText = SPECIAL_CHAPTER_TEXT_RE.exec(strippedText)
  if (specialChapterText && (state.currentChapter === null || summarySlotWasOpen)) {
    openOutlineChapter(state, null, specialChapterText[2] ?? specialChapterText[1], {
      special: specialChapterText[1],
    })
    state.summarySlot.open = true
    return true
  }
  return false
}

function processOutlineMarkdownLine(state: OutlineMarkdownParseState, line: string): void {
  const trimmed = line.trim()
  if (!trimmed) {
    if (state.currentSection) state.currentSection.body.push("")
    return
  }
  // 槽只对「紧邻章标题的第一个非空行」开放：先取快照再用掉（N-02）。
  const summarySlotWasOpen = state.summarySlot.open
  state.summarySlot.open = false

  // ① heading 优先（`# 第N卷` / `# 第N章`）
  const volumeMatched = VOLUME_HEADING_RE.exec(trimmed)
  if (volumeMatched) {
    openOutlineVolume(
      state,
      numberFromLabel(volumeMatched[1] ?? volumeMatched[2] ?? volumeMatched[3]),
      volumeMatched[4] ?? "",
    )
    return
  }
  const chapterMatched = CHAPTER_HEADING_RE.exec(trimmed)
  if (chapterMatched) {
    openOutlineChapter(state, numberFromLabel(chapterMatched[1] ?? chapterMatched[2]), chapterMatched[3] ?? "")
    state.summarySlot.open = true
    return
  }
  const specialChapterMatched = SPECIAL_CHAPTER_RE.exec(trimmed)
  if (specialChapterMatched) {
    openOutlineChapter(state, null, specialChapterMatched[2] ?? specialChapterMatched[1], {
      special: specialChapterMatched[1],
    })
    state.summarySlot.open = true
    return
  }

  // 卷标题续行：只在卷标题为空时生效，取首个合格行，不合格就放弃（不向后漂）。
  if (state.pendingTitle.volume) {
    const target = state.pendingTitle.volume
    state.pendingTitle.volume = null
    if (isOutlineVolumeTitleContinuation(trimmed)) {
      target.title = stripLineMarkup(trimmed).text || trimmed
      return
    }
  }

  // ② / ③ 非 heading 形态
  const strippedLine = stripLineMarkup(trimmed)
  if (tryConsumeOutlineTextHeading(state, trimmed, strippedLine.text, strippedLine.prefixed, summarySlotWasOpen)) {
    return
  }

  // ④ 小节（`### 本章目标` 等）
  const sectionMatched = SECTION_HEADING_RE.exec(trimmed)
  if (sectionMatched && (state.currentChapter || state.currentVolume)) {
    flushOutlineSection(state)
    state.currentSection = { label: sectionMatched[1], body: [] }
    return
  }

  // ④' 粗体行内标签（`**本章目标**：内容`）
  const inlineSection = INLINE_SECTION_RE.exec(trimmed)
  if (inlineSection && state.currentChapter && isSectionLabel(inlineSection[1])) {
    flushOutlineSection(state)
    applySection(state.currentChapter, inlineSection[1], [inlineSection[2]])
    return
  }

  // ④'' 章标题后的无键摘要
  if (
    summarySlotWasOpen &&
    state.currentChapter &&
    !state.currentSection &&
    !strippedLine.prefixed &&
    strippedLine.text &&
    isBareSummaryLine(trimmed)
  ) {
    state.currentChapter.prose.goal = appendText(state.currentChapter.prose.goal, strippedLine.text)
    return
  }

  if (state.currentSection) state.currentSection.body.push(line)
}

export function parseOutlineMarkdownToModel(
  content: string,
  options: ParseOutlineModelOptions = {},
): ParsedOutlineModel {
  const { frontmatter, body } = parseFrontmatter(content)
  const fm = (frontmatter ?? {}) as Record<string, unknown>
  const updatedAt = readString(fm.outline_updated_at) || options.updatedAt || ""

  const inlineModel = fm.outline_model
  if (inlineModel && typeof inlineModel === "object" && !Array.isArray(inlineModel)) {
    return parseInlineFrontmatterOutlineModel(inlineModel as Record<string, unknown>, updatedAt)
  }

  const lines = body.split(/\r?\n/)
  const titleFromBody = lines.find((line) => /^#\s+\S/.test(line.trim()))?.replace(/^#\s+/, "").trim()
  const structured = readStructuredChapter(fm, titleFromBody ?? "", updatedAt)

  const state: OutlineMarkdownParseState = {
    updatedAt,
    volumes: [],
    warnings: [],
    structured,
    currentVolume: null,
    currentChapter: null,
    currentSection: null,
    pendingTitle: { volume: null },
    volumeHeadings: 0,
    chapterHeadings: 0,
    syntheticChapters: new Set<OutlineModelChapter>(),
    summarySlot: { open: false },
    volumeFallbackWarned: false,
  }

  // 单章文件（frontmatter 带 volume/chapter）：先挂载，让正文小节能附着到它。
  if (structured) {
    const volumeTitle = readString(fm.volume_title) || `第${structured.volume}卷`
    state.currentVolume = ensureOutlineVolume(state, structured.volume, volumeTitle)
    state.currentVolume.chapters.push(structured)
    state.currentChapter = structured
    state.summarySlot.open = true
  }

  for (const line of lines) {
    processOutlineMarkdownLine(state, line)
  }
  flushOutlineSection(state)

  if (state.chapterHeadings === 0 && !structured) {
    state.warnings.push("未识别到任何章标题，模型为空")
  }

  if (!structured && state.volumeHeadings === 0 && state.chapterHeadings > 0) {
    warnOutlineVolumeFallback(state)
  }

  const model = normalizeOutlineModel({
    schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
    volumes: state.volumes.sort((a, b) => a.number - b.number),
    updatedAt,
  })

  const signals = buildSignals(model, {
    volumeHeadings: state.volumeHeadings,
    chapterHeadings: state.chapterHeadings,
    warnings: state.warnings.length,
  })
  const { confidence, confidenceScore } = gradeConfidence(signals, state.warnings)

  return { model, confidence, confidenceScore, signals, warnings: state.warnings, source: "heading" }
}

function readModelObject(raw: Record<string, unknown>, updatedAt: string): OutlineModel {
  const rawVolumes = Array.isArray(raw.volumes) ? raw.volumes : []
  const volumes: OutlineModelVolume[] = rawVolumes.map((item) => {
    const volume = (item ?? {}) as Record<string, unknown>
    const number = readNumber(volume.number) ?? 1
    const rawChapters = Array.isArray(volume.chapters) ? volume.chapters : []
    const chapters: OutlineModelChapter[] = rawChapters.map((chapterItem) => {
      const chapter = (chapterItem ?? {}) as Record<string, unknown>
      const chapterNumber = readNumber(chapter.chapter) ?? 1
      const built = createChapter(number, chapterNumber, readString(chapter.title), updatedAt)
      built.arc = readString(chapter.arc)
      built.pov = normalizeOutlinePov(readString(chapter.pov))
      built.entities = readStringArray(chapter.entities)
      built.constraints = readStringArray(chapter.constraints)
      const foreshadow = (chapter.foreshadow ?? {}) as Record<string, unknown>
      built.foreshadow = {
        plant: readStringArray(foreshadow.plant),
        payoff: readStringArray(foreshadow.payoff),
      }
      const prose = (chapter.prose ?? {}) as Record<string, unknown>
      built.prose = {
        goal: readString(prose.goal),
        scenes: readStringArray(prose.scenes),
        emotion: readString(prose.emotion),
      }
      const literaryContract = readStructuredLiteraryContract(chapter)
      if (literaryContract) built.literaryContract = literaryContract
      built.updatedAt = readString(chapter.updatedAt) || updatedAt
      return built
    })
    const productionKit =
      volume.productionKit && typeof volume.productionKit === "object" && !Array.isArray(volume.productionKit)
        ? (volume.productionKit as OutlineModelVolume["productionKit"])
        : undefined
    return {
      number,
      title: readString(volume.title) || `第${number}卷`,
      arc: readString(volume.arc),
      ...(productionKit ? { productionKit } : {}),
      chapters,
    }
  })
  return {
    schemaVersion: OUTLINE_MODEL_SCHEMA_VERSION,
    volumes: volumes.sort((a, b) => a.number - b.number),
    updatedAt: readString(raw.updatedAt) || updatedAt,
  }
}

export interface OutlineParseDiagnostics {
  modelLoaded: boolean
  chapterCount: number
  missingGoalChapters: number[]
  missingForeshadowChapters: number[]
  missingConstraintChapters: number[]
  missingGoalCount: number
  missingForeshadowCount: number
  missingConstraintCount: number
  warnings: string[]
}

/**
 * 汇总大纲模型中缺失 goal / 伏笔 / 约束元数据的章节诊断信息。
 */
export function buildOutlineParseDiagnostics(
  model: OutlineModel | null,
  options?: { sampleLimit?: number },
): OutlineParseDiagnostics {
  const sampleLimit = Math.max(1, Math.min(options?.sampleLimit ?? 50, 200))
  if (!model) {
    return {
      modelLoaded: false,
      chapterCount: 0,
      missingGoalChapters: [],
      missingForeshadowChapters: [],
      missingConstraintChapters: [],
      missingGoalCount: 0,
      missingForeshadowCount: 0,
      missingConstraintCount: 0,
      warnings: ["未加载结构化大纲模型（outline-model.json），跳过章节元数据完整性诊断"],
    }
  }
  const chapters = flattenOutlineChapters(model)
  const missingGoal: number[] = []
  const missingForeshadow: number[] = []
  const missingConstraint: number[] = []
  for (const ch of chapters) {
    if (!ch.prose?.goal?.trim()) missingGoal.push(ch.chapter)
    const hasForeshadow =
      (Array.isArray(ch.foreshadow?.plant) && ch.foreshadow.plant.length > 0)
      || (Array.isArray(ch.foreshadow?.payoff) && ch.foreshadow.payoff.length > 0)
    if (!hasForeshadow) missingForeshadow.push(ch.chapter)
    if (!Array.isArray(ch.constraints) || ch.constraints.length === 0) {
      missingConstraint.push(ch.chapter)
    }
  }
  const warnings: string[] = []
  if (missingGoal.length > 0) {
    warnings.push(`${missingGoal.length} 章缺少本章目标（prose.goal）`)
  }
  if (missingForeshadow.length > 0) {
    warnings.push(`${missingForeshadow.length} 章缺少伏笔埋设/回收元数据（foreshadow）`)
  }
  if (missingConstraint.length > 0) {
    warnings.push(`${missingConstraint.length} 章缺少硬约束元数据（constraints）`)
  }
  return {
    modelLoaded: true,
    chapterCount: chapters.length,
    missingGoalChapters: missingGoal.slice(0, sampleLimit),
    missingForeshadowChapters: missingForeshadow.slice(0, sampleLimit),
    missingConstraintChapters: missingConstraint.slice(0, sampleLimit),
    missingGoalCount: missingGoal.length,
    missingForeshadowCount: missingForeshadow.length,
    missingConstraintCount: missingConstraint.length,
    warnings,
  }
}
