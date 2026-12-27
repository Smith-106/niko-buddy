// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 商业网文结构与留存拆解 — 提示词、JSON 解析与脱敏模板生成（Issue #56）。
 *
 * 硬边界：
 * - 脱敏模板（DesensitizedStructureTemplate）严禁保留原作人名、书名、地名与独有设定专名；
 * - 所有解析函数纯函数无 I/O，LLM 输出不规范时安全返回 null，由确定性基线兜底。
 */
import { logger, toErrorMessage } from "@/lib/utils"
import type {
  BookStructureProfile,
  DesensitizedStructureTemplate,
  PayoffType,
  StoryHookType,
} from "./types"

export const STORY_HOOK_LABELS: Readonly<Record<StoryHookType, string>> = Object.freeze({
  crisis_imminent: "危机逼近",
  info_gap_reveal: "信息差揭晓",
  faction_pressure: "新势力压境",
  emotional_break: "情感破防",
  profit_reversal: "利益翻盘",
  mystery_seed: "悬念埋钩",
  other: "常规过渡",
})

export const PAYOFF_TYPE_LABELS: Readonly<Record<PayoffType, string>> = Object.freeze({
  face_slap: "打脸反杀",
  upgrade: "突破升级",
  harvest: "收获奇遇",
  reversal: "局势反转",
  comedy: "反差笑点",
  angst: "虐心压抑",
  mystery_reveal: "揭秘破局",
  none: "铺垫过渡",
})

const VALID_HOOK_TYPES = new Set<string>(Object.keys(STORY_HOOK_LABELS))
const VALID_PAYOFF_TYPES = new Set<string>(Object.keys(PAYOFF_TYPE_LABELS))

export const STRUCTURE_SAMPLE_BUDGET = 42000

export function normalizeHookType(value: unknown): StoryHookType {
  return typeof value === "string" && VALID_HOOK_TYPES.has(value)
    ? (value as StoryHookType)
    : "other"
}

export function normalizePayoffType(value: unknown): PayoffType {
  return typeof value === "string" && VALID_PAYOFF_TYPES.has(value)
    ? (value as PayoffType)
    : "none"
}

export function buildStoryStructurePrompt(
  sampleBlocks: readonly string[],
  bookTitle: string,
  range: { start: number; end: number },
): string {
  const joined = sampleBlocks.join("\n\n———\n\n")
  const clipped = joined.length > STRUCTURE_SAMPLE_BUDGET
    ? `${joined.slice(0, STRUCTURE_SAMPLE_BUDGET)}\n\n…（样本超预算已裁剪）…`
    : joined
  return [
    `你是商业网文结构与留存拆解专家（熟悉番茄巅峰榜与起点头部连载节奏）。请分析《${bookTitle}》第 ${range.start}–${range.end} 章的结构节拍、黄金三章留存漏斗与世界观金手指机制。`,
    "",
    "只输出一个 JSON 对象，不要解释，不要 markdown 代码围栏。结构要求：",
    "{",
    '  "goldenThree": {',
    '    "protagonistDilemmaChapter": 1,',
    '    "goldfingerOrHookChapter": 1,',
    '    "firstPayoffChapter": 3,',
    '    "openingRetentionSummary": "用2-4句总结开篇留存漏斗与前3章读者钩子设计"',
    "  },",
    '  "worldviewGoldfinger": {',
    '    "highConceptPitch": "一句话高概念卖点（不照搬具体人名）",',
    '    "goldfingerCoreRule": "核心金手指或核心能力运作规则",',
    '    "costOrCooldown": "代价、冷却或限制边界",',
    '    "upgradeLoop": "资源获取→能力升级→新地图/新层级循环",',
    '    "volumeArcPattern": "卷级副本推进与卷末大高潮衔接方式"',
    "  },",
    '  "chapterAnnotations": [',
    "    {",
    '      "chapterNumber": 1,',
    '      "conflict": "本章主冲突（1句）",',
    '      "infoGap": "本章信息差或悬念设计（1句）",',
    '      "payoffType": "face_slap|upgrade|harvest|reversal|comedy|angst|mystery_reveal|none",',
    '      "tensionScore": 7,',
    '      "hookType": "crisis_imminent|info_gap_reveal|faction_pressure|emotional_break|profit_reversal|mystery_seed|other"',
    "    }",
    "  ]",
    "}",
    "",
    "硬性要求：",
    "- tensionScore 必须是 1-10 的数字，体现章节真实情绪起伏，禁止全章填同一个分数。",
    "- worldviewGoldfinger 用抽象机制语言描述，不要照抄原作角色名。",
    "- JSON 之外不要输出任何文字。",
    "",
    "章节原文样本：",
    clipped,
  ].join("\n")
}

export interface ParsedStoryStructureLlmPatch {
  goldenThree?: Partial<BookStructureProfile["goldenThree"]>
  worldviewGoldfinger?: Partial<BookStructureProfile["worldviewGoldfinger"]>
  chapterAnnotations?: Array<{
    chapterNumber: number
    conflict?: string
    infoGap?: string
    payoffType?: PayoffType
    tensionScore?: number
    hookType?: StoryHookType
  }>
}

function asNonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.round(value)
    : undefined
}

function asRecordObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function parseGoldenThreePatch(raw: unknown): ParsedStoryStructureLlmPatch["goldenThree"] {
  const g = asRecordObject(raw)
  if (!g) return undefined
  const patch: Partial<BookStructureProfile["goldenThree"]> = {}
  const offset = asPositiveInt(g.firstConflictCharOffset)
  const dilemma = asPositiveInt(g.protagonistDilemmaChapter)
  const gf = asPositiveInt(g.goldfingerOrHookChapter)
  const payoff = asPositiveInt(g.firstPayoffChapter)
  const summary = asNonEmptyStr(g.openingRetentionSummary)
  if (offset) patch.firstConflictCharOffset = offset
  if (dilemma) patch.protagonistDilemmaChapter = dilemma
  if (gf) patch.goldfingerOrHookChapter = gf
  if (payoff) patch.firstPayoffChapter = payoff
  if (summary) patch.openingRetentionSummary = summary
  return patch
}

function parseWorldviewPatch(raw: unknown): ParsedStoryStructureLlmPatch["worldviewGoldfinger"] {
  const w = asRecordObject(raw)
  if (!w) return undefined
  const patch: Partial<BookStructureProfile["worldviewGoldfinger"]> = {}
  const fields = ["highConceptPitch", "goldfingerCoreRule", "costOrCooldown", "upgradeLoop", "volumeArcPattern"] as const
  for (const field of fields) {
    const val = asNonEmptyStr(w[field])
    if (val) patch[field] = val
  }
  return patch
}

function parseChapterAnnotationsPatch(raw: unknown): ParsedStoryStructureLlmPatch["chapterAnnotations"] {
  if (!Array.isArray(raw)) return undefined
  const items: NonNullable<ParsedStoryStructureLlmPatch["chapterAnnotations"]> = []
  for (const rawItem of raw) {
    const rec = asRecordObject(rawItem)
    if (!rec) continue
    const chapterNumber = asPositiveInt(rec.chapterNumber)
    if (!chapterNumber) continue
    const score = typeof rec.tensionScore === "number" && Number.isFinite(rec.tensionScore)
      ? Math.max(1, Math.min(10, Math.round(rec.tensionScore * 10) / 10))
      : undefined
    items.push({
      chapterNumber,
      conflict: asNonEmptyStr(rec.conflict),
      infoGap: asNonEmptyStr(rec.infoGap),
      payoffType: rec.payoffType !== undefined ? normalizePayoffType(rec.payoffType) : undefined,
      tensionScore: score,
      hookType: rec.hookType !== undefined ? normalizeHookType(rec.hookType) : undefined,
    })
  }
  return items.length > 0 ? items : undefined
}

export function parseStoryStructureLlmResult(raw: string): ParsedStoryStructureLlmPatch | null {
  const fenceStripped = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1] ?? raw
  const objectText = fenceStripped.match(/\{[\s\S]*\}/)?.[0]
  if (!objectText) return null
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(objectText) as Record<string, unknown>
  } catch (err) {
    logger.warn("StoryStructurePrompts", "Failed to parse structure LLM JSON", { error: toErrorMessage(err) })
    return null
  }
  const out: ParsedStoryStructureLlmPatch = {}
  const goldenThree = parseGoldenThreePatch(parsed.goldenThree)
  const worldviewGoldfinger = parseWorldviewPatch(parsed.worldviewGoldfinger)
  const chapterAnnotations = parseChapterAnnotationsPatch(parsed.chapterAnnotations)
  if (goldenThree) out.goldenThree = goldenThree
  if (worldviewGoldfinger) out.worldviewGoldfinger = worldviewGoldfinger
  if (chapterAnnotations) out.chapterAnnotations = chapterAnnotations
  return out
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * 严格脱敏：清除文本中出现的原作书名、人名、地名或独有设定名词，替换为中性结构占位词。
 */
export function sanitizeTextRemovingSourceTerms(
  text: string,
  sensitiveTerms: readonly string[] = [],
): string {
  let result = text.trim()
  if (!result) return ""
  const sorted = Array.from(
    new Set(sensitiveTerms.map((term) => term.trim()).filter((term) => term.length >= 2)),
  ).sort((a, b) => b.length - a.length)
  for (const term of sorted) {
    result = result.replace(new RegExp(escapeRegExp(term), "g"), "[特定角色/设定]")
  }
  result = result.replace(/《[^》]{1,40}》/g, "《目标作品》")
  return result
}

/**
 * 将结构画像抽象为不含任何原作人名、地名与独有设定的「通用商业结构节拍模板」。
 */
export function buildDesensitizedStructureTemplate(
  profile: Pick<
    BookStructureProfile,
    "goldenThree" | "chapterBeats" | "hookCounts" | "payoffCounts" | "worldviewGoldfinger"
  >,
  sensitiveTerms: readonly string[] = [],
): DesensitizedStructureTemplate {
  const { goldenThree, chapterBeats, hookCounts, payoffCounts, worldviewGoldfinger } = profile
  const topHooks = (Object.entries(hookCounts) as Array<[StoryHookType, number]>)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([key, count]) => `${STORY_HOOK_LABELS[key]}(${count}章)`)

  const topPayoffs = (Object.entries(payoffCounts) as Array<[PayoffType, number]>)
    .filter(([key, count]) => key !== "none" && count > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([key, count]) => `${PAYOFF_TYPE_LABELS[key]}(${count}章)`)

  const avgTension = chapterBeats.length > 0
    ? (chapterBeats.reduce((sum, b) => sum + b.tensionScore, 0) / chapterBeats.length).toFixed(1)
    : "6.0"
  const highTensionRatio = chapterBeats.length > 0
    ? Math.round((chapterBeats.filter((b) => b.tensionScore >= 7).length / chapterBeats.length) * 100)
    : 0

  const openingBeatPattern = [
    `首冲突落地：第 1 章约 ${goldenThree.firstConflictCharOffset} 字内抛出现实危机或利益压迫`,
    `主角困境确立：第 ${goldenThree.protagonistDilemmaChapter} 章明确当前阶层/处境与破局刚需`,
    `核心反差/机缘入场：第 ${goldenThree.goldfingerOrHookChapter} 章展示核心破局手段及其规则限制`,
    `首轮小高潮回收：第 ${goldenThree.firstPayoffChapter} 章完成第一次立威/翻盘并顺势抛出更大悬念`,
  ]

  const chapterMicroBeatCycle = [
    `压抑/受阻（确立本章目标与阻力） → 信息差/筹码博弈 → 爽点/反转兑现（常见形态：${topPayoffs.join(" / ") || "打脸反杀 / 局势反转"}） → 章末强钩子`,
    `情绪张力目标：全区均张力 ${avgTension}/10，高张力章（≥7）占比约 ${highTensionRatio}%，切忌连续 3 章平铺过渡`,
  ]

  const volumeArcRaw = worldviewGoldfinger.volumeArcPattern
    || "小副本试错→利益升级→强敌压境→卷末大高潮兑现→顺势切换新地图/新层级"
  const volumeArcTemplate = sanitizeTextRemovingSourceTerms(volumeArcRaw, sensitiveTerms)

  const hookDistributionGuide = topHooks.length > 0
    ? `高频章末留存钩子配比：${topHooks.join("、")}；每章结尾 1-2 句优先停在危机逼近、信息差揭晓或利益翻盘前夜。`
    : "每章结尾 1-2 句必须保留未解问题、危机逼近或利益反转钩子，避免平淡收尾。"

  return {
    schemaVersion: 1,
    generatedAt: Date.now(),
    openingBeatPattern,
    chapterMicroBeatCycle,
    volumeArcTemplate,
    hookDistributionGuide,
    antiPlagiarismNotice:
      "防抄袭红线：本模板仅抽象节奏节拍、留存漏斗与钩子配比，严禁照搬原作具体人名、地名、独有设定名词与桥段细节。",
  }
}
