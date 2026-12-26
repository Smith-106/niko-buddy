// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-archetype-fingerprint.ts — Wave C 跨章开场/收尾/笑点原型去重指纹提取器。
 *
 * 严格零 LLM、零未来泄漏（仅读取 `chapterNumber < targetChapter` 的最近 3-5 章快照/摘要）：
 * 识别连续或近窗口高频复用原型并输出本章防复用提示。
 */

export type OpeningArchetype =
  | "dialogue_open"
  | "environment_weather"
  | "action_in_media_res"
  | "inner_monologue"
  | "time_transition"
  | "exposition_open"

export type EndingArchetype =
  | "cliffhanger_question"
  | "dialogue_stinger"
  | "action_cut"
  | "scenery_fade"
  | "summary_reflection"

export type ComedyArchetype =
  | "deadpan_banter"
  | "misunderstanding_reversal"
  | "self_deprecation"
  | "physical_slapstick"
  | "none"

export interface ChapterArchetypeFingerprint {
  chapterNumber: number
  openingArchetype: OpeningArchetype
  endingArchetype: EndingArchetype
  comedyArchetype: ComedyArchetype
  openingLead3: string
  endingLead3: string
}

export interface ChapterArchetypeFingerprintReport {
  windowChapters: number[]
  fingerprints: ChapterArchetypeFingerprint[]
  overusedOpeningArchetypes: OpeningArchetype[]
  overusedEndingArchetypes: EndingArchetype[]
  overusedComedyArchetypes: Exclude<ComedyArchetype, "none">[]
  avoidHints: string[]
}

const HANZI_RE = /[\u4e00-\u9fff]/g

const OPENING_LABELS: Readonly<Record<OpeningArchetype, string>> = {
  dialogue_open: "对话起手",
  environment_weather: "环境/天气起手",
  action_in_media_res: "动作切入",
  inner_monologue: "内心独白起手",
  time_transition: "时间转场起手",
  exposition_open: "说明性铺陈起手",
}

const ENDING_LABELS: Readonly<Record<EndingArchetype, string>> = {
  cliffhanger_question: "悬念问句收尾",
  dialogue_stinger: "对白留钩收尾",
  action_cut: "动作骤停收尾",
  scenery_fade: "景物淡出收尾",
  summary_reflection: "总结/感悟收尾",
}

const COMEDY_LABELS: Readonly<Record<Exclude<ComedyArchetype, "none">, string>> = {
  deadpan_banter: "冷面吐槽",
  misunderstanding_reversal: "误会反转笑点",
  self_deprecation: "自嘲调侃",
  physical_slapstick: "肢体糗事",
}

function firstThreeHanzi(text: string): string {
  const m = text.match(HANZI_RE)
  return m ? m.slice(0, 3).join("") : ""
}

function classifyOpening(head: string): OpeningArchetype {
  const trimmed = head.trim()
  if (/^[“「『"]/.test(trimmed)) return "dialogue_open"
  if (/^(?:次日|翌晨|翌日|三天后|半个时辰后|入夜|黎明|清早|转眼|当夜)/.test(trimmed)) return "time_transition"
  if (/(?:雨|雪|风|雾|霜|夜色|月光|晨光|阳光|乌云|檐角|青石)/.test(trimmed.slice(0, 40))) return "environment_weather"
  if (/(?:他想|她想|心想|暗想|记得|原来|或许|终究)/.test(trimmed.slice(0, 35))) return "inner_monologue"
  if (/(?:猛地|拔出|踹开|扣住|翻身|掠过|摔|抓起|推开|按住|冲出)/.test(trimmed.slice(0, 40))) return "action_in_media_res"
  return "exposition_open"
}

function classifyEnding(tail: string): EndingArchetype {
  const trimmed = tail.trim()
  if (/[？?]\s*[”」』"]?\s*$/.test(trimmed)) return "cliffhanger_question"
  if (/[”」』"]\s*$/.test(trimmed)) return "dialogue_stinger"
  if (/(?:门闩|刀光|身影|转身|骤停|消失|黑屏|落锁|合上|敲响|拔刀)/.test(trimmed.slice(-50))) return "action_cut"
  if (/(?:明白|才开始|注定|宿命|这一切|心中|暗暗)/.test(trimmed.slice(-50))) return "summary_reflection"
  return "scenery_fade"
}

function classifyComedy(text: string): ComedyArchetype {
  if (/(?:冷笑|面无表情|一本正经|翻了个白眼|吐槽|嘴角抽了抽)/.test(text)) return "deadpan_banter"
  if (/(?:误会|弄错|以为是|没想到居然|尴尬|乌龙)/.test(text)) return "misunderstanding_reversal"
  if (/(?:自嘲|苦笑|认命|倒霉|我真是|脸皮厚)/.test(text)) return "self_deprecation"
  if (/(?:绊倒|摔了个|撞到|泼了一身|踩空|呛得)/.test(text)) return "physical_slapstick"
  return "none"
}

function findOverused<T extends string>(values: readonly T[], exclude?: T): T[] {
  const counts = new Map<T, number>()
  for (const v of values) {
    if (exclude !== undefined && v === exclude) continue
    counts.set(v, (counts.get(v) ?? 0) + 1)
  }
  const out: T[] = []
  for (const [k, c] of counts) {
    if (c >= 2) out.push(k)
  }
  return out
}

/**
 * 提取目标章之前最近 `windowSize`（默认 5，钳制在 3-5）章的开场/收尾/笑点原型指纹。
 * 严格过滤 `chapterNumber < targetChapter`，绝不读取当前章或未来章。
 */
export function extractChapterArchetypeFingerprints(
  chapters: ReadonlyArray<{ chapterNumber: number; text: string }>,
  targetChapter: number,
  windowSize = 5,
): ChapterArchetypeFingerprintReport | null {
  if (!Number.isFinite(targetChapter) || targetChapter <= 1) return null
  const clampedWindow = Math.max(3, Math.min(5, Math.floor(windowSize)))
  const eligible = chapters
    .filter((ch) => Number.isFinite(ch.chapterNumber) && ch.chapterNumber < targetChapter && ch.text.trim().length > 0)
    .sort((a, b) => a.chapterNumber - b.chapterNumber)
    .slice(-clampedWindow)

  if (eligible.length === 0) return null

  const fingerprints: ChapterArchetypeFingerprint[] = eligible.map((ch) => {
    const trimmed = ch.text.trim()
    const head = trimmed.slice(0, 120)
    const tail = trimmed.slice(-120)
    return {
      chapterNumber: ch.chapterNumber,
      openingArchetype: classifyOpening(head),
      endingArchetype: classifyEnding(tail),
      comedyArchetype: classifyComedy(trimmed),
      openingLead3: firstThreeHanzi(head),
      endingLead3: firstThreeHanzi(tail),
    }
  })

  const overusedOpeningArchetypes = findOverused(fingerprints.map((f) => f.openingArchetype))
  const overusedEndingArchetypes = findOverused(fingerprints.map((f) => f.endingArchetype))
  const overusedComedyArchetypes = findOverused(
    fingerprints.map((f) => f.comedyArchetype),
    "none",
  ) as Exclude<ComedyArchetype, "none">[]

  const avoidHints: string[] = []
  const count = fingerprints.length
  for (const op of overusedOpeningArchetypes) {
    avoidHints.push(`近 ${count} 章多次采用「${OPENING_LABELS[op]}」，本章请切换其他开场原型`)
  }
  for (const ed of overusedEndingArchetypes) {
    avoidHints.push(`近 ${count} 章多次采用「${ENDING_LABELS[ed]}」，本章请更换收尾钩子类型`)
  }
  for (const cm of overusedComedyArchetypes) {
    avoidHints.push(`近 ${count} 章多次出现「${COMEDY_LABELS[cm]}」，本章请避免复用同类笑点`)
  }

  return {
    windowChapters: fingerprints.map((f) => f.chapterNumber),
    fingerprints,
    overusedOpeningArchetypes,
    overusedEndingArchetypes,
    overusedComedyArchetypes,
    avoidHints,
  }
}

/** 格式化近章原型去重指纹提示段；null 时返回空串。 */
export function formatArchetypeFingerprintPromptSection(
  report: ChapterArchetypeFingerprintReport | null,
): string {
  if (!report || report.fingerprints.length === 0) return ""
  const lines: string[] = report.fingerprints.map(
    (f) =>
      `- 第 ${f.chapterNumber} 章：开场=${OPENING_LABELS[f.openingArchetype]}${f.openingLead3 ? `(${f.openingLead3})` : ""}｜收尾=${ENDING_LABELS[f.endingArchetype]}｜笑点=${f.comedyArchetype === "none" ? "无" : COMEDY_LABELS[f.comedyArchetype]}`,
  )
  if (report.avoidHints.length > 0) {
    lines.push(`防复用提醒：${report.avoidHints.join("；")}`)
  }
  return lines.join("\n")
}
