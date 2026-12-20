// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * scene-beats.ts — 章节 6 要素场景细纲（Beat Sheet）纯函数与契约层（零 IO、零 LLM）。
 *
 * 借鉴 StoryForge 长篇「场景细纲」的 6 要素任务卡设计，直接挂载在既有
 * `.novel/outline-model.json` 的 `OutlineModelChapter.sceneBeats?` 可选字段上
 * （严守 ANL-013 C4：不新建第二份大纲真源；缺省 undefined 不改变既有 v2 digest）。
 */

import type { OutlineModel, OutlineModelChapter } from "../planning/outline-model"
import { outlineChapterId } from "../planning/outline-model"

export const SCENE_BEAT_FUNCTIONS = [
  "hook",
  "escalation",
  "turning",
  "payoff",
  "foreshadow",
  "transition",
  "cliffhanger",
] as const

export type SceneBeatFunction = (typeof SCENE_BEAT_FUNCTIONS)[number]

const VALID_BEAT_FUNCTIONS: ReadonlySet<string> = new Set(SCENE_BEAT_FUNCTIONS)

const BEAT_FUNCTION_CONTEXT_LABEL: Record<SceneBeatFunction, string> = {
  hook: "开场钩子",
  escalation: "压迫升级",
  turning: "关键转折",
  payoff: "爽点兑现",
  foreshadow: "伏笔埋设",
  transition: "承上启下",
  cliffhanger: "章尾留钩",
}

export interface OutlineSceneBeat {
  id: string
  title: string
  /** 1. 进入状态：人物入场位置、处境、情绪起点 */
  entryState: string
  /** 2. 本场目标：视角角色本场要争取的核心诉求 */
  goal: string
  /** 3. 关键选择：面对阻力时的主动博弈与抉择 */
  keyChoice: string
  /** 4. 行动后果：选择引发的代价、反转或局势变化 */
  consequence: string
  /** 5. 退出状态：本场结束后的新局势与新筹码 */
  exitState: string
  /** 6. 场景功能：在整章节奏中的结构角色 */
  sceneFunction: SceneBeatFunction
  /** 可选：本场聚焦视角角色 */
  pov?: string
  /** 可选：本场主要出场角色 */
  characters?: string[]
  /** 可选：本场建议字数预算 */
  targetWords?: number
}

export type BeatSheetDiagnosticCode =
  | "empty"
  | "missing_core_field"
  | "missing_cliffhanger"
  | "weak_transition"

export interface BeatSheetDiagnostic {
  code: BeatSheetDiagnosticCode
  beatIndex?: number
  beatId?: string
  missingFields?: ReadonlyArray<"entryState" | "goal" | "keyChoice" | "consequence" | "exitState">
}

export interface BeatSheetAssessment {
  beatCount: number
  filledRatio: number
  completeBeatCount: number
  totalTargetWords: number
  diagnostics: BeatSheetDiagnostic[]
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
}

export function createSceneBeatId(chapterNumber: number, index: number): string {
  const rand = Math.random().toString(36).slice(2, 6)
  return `beat-c${chapterNumber}-${index + 1}-${rand}`
}

export function createEmptySceneBeat(
  chapterNumber: number,
  index: number,
  sceneFunction: SceneBeatFunction = "escalation",
  title = "",
): OutlineSceneBeat {
  return {
    id: createSceneBeatId(chapterNumber, index),
    title,
    entryState: "",
    goal: "",
    keyChoice: "",
    consequence: "",
    exitState: "",
    sceneFunction,
    characters: [],
  }
}

export function normalizeSceneBeat(beat: OutlineSceneBeat): OutlineSceneBeat {
  const characters = Array.isArray(beat.characters)
    ? Array.from(new Set(beat.characters.map((c) => c.trim()).filter(Boolean)))
    : undefined
  const targetWords =
    typeof beat.targetWords === "number" && Number.isFinite(beat.targetWords) && beat.targetWords > 0
      ? Math.round(beat.targetWords)
      : undefined
  const pov = typeof beat.pov === "string" && beat.pov.trim() ? beat.pov.trim() : undefined

  return {
    id: beat.id.trim(),
    title: beat.title.trim(),
    entryState: beat.entryState.trim(),
    goal: beat.goal.trim(),
    keyChoice: beat.keyChoice.trim(),
    consequence: beat.consequence.trim(),
    exitState: beat.exitState.trim(),
    sceneFunction: VALID_BEAT_FUNCTIONS.has(beat.sceneFunction) ? beat.sceneFunction : "escalation",
    ...(pov ? { pov } : {}),
    ...(characters && characters.length > 0 ? { characters } : {}),
    ...(targetWords !== undefined ? { targetWords } : {}),
  }
}

/**
 * 校验单章 `sceneBeats` 数组形状（供 `validateOutlineModel` 复用，绝不抛异常）。
 */
export function validateOutlineSceneBeats(raw: unknown, where: string): string[] {
  const issues: string[] = []
  if (!Array.isArray(raw)) {
    return [`${where} 的 sceneBeats 必须是数组`]
  }
  const seenIds = new Set<string>()
  raw.forEach((item, idx) => {
    const loc = `${where}.sceneBeats[${idx}]`
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      issues.push(`${loc} 必须是对象`)
      return
    }
    const rec = item as Record<string, unknown>
    if (typeof rec.id !== "string" || !rec.id.trim()) {
      issues.push(`${loc}.id 必须是非空字符串`)
    } else if (seenIds.has(rec.id)) {
      issues.push(`${loc}.id 重复：${rec.id}`)
    } else {
      seenIds.add(rec.id)
    }
    if (typeof rec.title !== "string") issues.push(`${loc}.title 必须是字符串`)
    if (typeof rec.entryState !== "string") issues.push(`${loc}.entryState 必须是字符串`)
    if (typeof rec.goal !== "string") issues.push(`${loc}.goal 必须是字符串`)
    if (typeof rec.keyChoice !== "string") issues.push(`${loc}.keyChoice 必须是字符串`)
    if (typeof rec.consequence !== "string") issues.push(`${loc}.consequence 必须是字符串`)
    if (typeof rec.exitState !== "string") issues.push(`${loc}.exitState 必须是字符串`)
    if (typeof rec.sceneFunction !== "string" || !VALID_BEAT_FUNCTIONS.has(rec.sceneFunction)) {
      issues.push(`${loc}.sceneFunction 非法：${String(rec.sceneFunction)}`)
    }
    if (rec.pov !== undefined && typeof rec.pov !== "string") {
      issues.push(`${loc}.pov 必须是字符串`)
    }
    if (rec.characters !== undefined && !isStringArray(rec.characters)) {
      issues.push(`${loc}.characters 必须是 string[]`)
    }
    if (
      rec.targetWords !== undefined &&
      (typeof rec.targetWords !== "number" || !Number.isFinite(rec.targetWords) || rec.targetWords <= 0)
    ) {
      issues.push(`${loc}.targetWords 必须是正数`)
    }
  })
  return issues
}

/**
 * 将结构化 6 要素场景细纲投影为简明单行摘要，同步回填 `prose.scenes` 兼容既有消费者。
 */
export function syncProseScenesFromBeats(beats: readonly OutlineSceneBeat[]): string[] {
  return beats.map((beat, idx) => {
    const label = BEAT_FUNCTION_CONTEXT_LABEL[beat.sceneFunction] ?? beat.sceneFunction
    const head = beat.title.trim() || `场景${idx + 1}`
    const core = [beat.goal.trim(), beat.keyChoice.trim(), beat.consequence.trim()]
      .filter(Boolean)
      .join(" → ")
    return core ? `[${label}] ${head}：${core}` : `[${label}] ${head}`
  })
}

/**
 * 将单章 6 要素场景细纲渲染为写前上下文注入块（供 context-data-sources 消费）。
 */
export function formatSceneBeatsForContext(
  chapterNumber: number,
  chapterTitle: string,
  beats: readonly OutlineSceneBeat[],
): string {
  if (beats.length === 0) return ""
  const headerTitle = chapterTitle.trim() ? `（${chapterTitle.trim()}）` : ""
  const lines: string[] = [`【第${chapterNumber}章 场景细纲（6要素节拍）】${headerTitle}`]
  beats.forEach((rawBeat, idx) => {
    const beat = normalizeSceneBeat(rawBeat)
    const fnLabel = BEAT_FUNCTION_CONTEXT_LABEL[beat.sceneFunction] ?? beat.sceneFunction
    const metaParts: string[] = [fnLabel]
    if (beat.pov) metaParts.push(`视角:${beat.pov}`)
    if (beat.characters && beat.characters.length > 0) metaParts.push(`出场:${beat.characters.join("、")}`)
    if (beat.targetWords) metaParts.push(`约${beat.targetWords}字`)
    lines.push(`场景 ${idx + 1}${beat.title ? `「${beat.title}」` : ""}（${metaParts.join(" | ")}）`)
    if (beat.entryState) lines.push(`  - 进入状态：${beat.entryState}`)
    if (beat.goal) lines.push(`  - 本场目标：${beat.goal}`)
    if (beat.keyChoice) lines.push(`  - 关键选择：${beat.keyChoice}`)
    if (beat.consequence) lines.push(`  - 行动后果：${beat.consequence}`)
    if (beat.exitState) lines.push(`  - 退出状态：${beat.exitState}`)
  })
  return lines.join("\n")
}

/**
 * 纯函数确定性体检：统计 6 要素完整度、未填核心槽位、缺少章尾留钩与场间衔接断层。
 */
export function assessBeatSheetCompleteness(beats: readonly OutlineSceneBeat[]): BeatSheetAssessment {
  if (beats.length === 0) {
    return {
      beatCount: 0,
      filledRatio: 0,
      completeBeatCount: 0,
      totalTargetWords: 0,
      diagnostics: [{ code: "empty" }],
    }
  }

  const coreKeys = ["entryState", "goal", "keyChoice", "consequence", "exitState"] as const
  let filledCells = 0
  const totalCells = beats.length * coreKeys.length
  let completeBeatCount = 0
  let totalTargetWords = 0
  const diagnostics: BeatSheetDiagnostic[] = []

  beats.forEach((beat, idx) => {
    const missing: Array<(typeof coreKeys)[number]> = []
    for (const key of coreKeys) {
      if (beat[key].trim().length > 0) filledCells += 1
      else missing.push(key)
    }
    if (missing.length === 0) completeBeatCount += 1
    else diagnostics.push({ code: "missing_core_field", beatIndex: idx, beatId: beat.id, missingFields: missing })
    if (typeof beat.targetWords === "number" && beat.targetWords > 0) {
      totalTargetWords += beat.targetWords
    }
    if (idx > 0) {
      const prevExit = beats[idx - 1]?.exitState.trim() ?? ""
      const currEntry = beat.entryState.trim()
      if (!prevExit && !currEntry) {
        diagnostics.push({ code: "weak_transition", beatIndex: idx, beatId: beat.id })
      }
    }
  })

  const lastBeat = beats[beats.length - 1]
  if (lastBeat && lastBeat.sceneFunction !== "cliffhanger" && lastBeat.sceneFunction !== "payoff") {
    diagnostics.push({ code: "missing_cliffhanger", beatIndex: beats.length - 1, beatId: lastBeat.id })
  }

  return {
    beatCount: beats.length,
    filledRatio: totalCells > 0 ? Math.round((filledCells / totalCells) * 100) / 100 : 0,
    completeBeatCount,
    totalTargetWords,
    diagnostics,
  }
}

export interface UpsertChapterSceneBeatsInput {
  volume: number
  chapter: number
  title: string
  beats: readonly OutlineSceneBeat[]
  updatedAt: string
  pov?: string
  goal?: string
}

/**
 * 不可变地向 `OutlineModel` 写入/更新某章的 6 要素场景细纲，并同步 `prose.scenes`。
 */
export function upsertChapterSceneBeats(
  model: OutlineModel,
  input: UpsertChapterSceneBeatsInput,
): OutlineModel {
  const normalizedBeats = input.beats.map(normalizeSceneBeat)
  const syncedScenes = syncProseScenesFromBeats(normalizedBeats)
  const safeTitle = input.title.trim() || `第${input.chapter}章`
  const volumeNumber = Math.max(1, Math.floor(input.volume))
  const chapterNumber = Math.max(1, Math.floor(input.chapter))

  const existingVolume = model.volumes.find((v) => v.number === volumeNumber)
  if (!existingVolume) {
    const newChapter: OutlineModelChapter = {
      id: outlineChapterId(volumeNumber, chapterNumber),
      volume: volumeNumber,
      chapter: chapterNumber,
      title: safeTitle,
      pov: input.pov?.trim() ?? "",
      arc: "",
      entities: [],
      foreshadow: { plant: [], payoff: [] },
      constraints: [],
      prose: {
        goal: input.goal?.trim() ?? "",
        scenes: syncedScenes,
        emotion: "",
      },
      ...(normalizedBeats.length > 0 ? { sceneBeats: normalizedBeats } : {}),
      updatedAt: input.updatedAt,
    }
    const nextVolumes = [
      ...model.volumes,
      { number: volumeNumber, title: `第${volumeNumber}卷`, arc: "", chapters: [newChapter] },
    ].sort((a, b) => a.number - b.number)
    return { ...model, volumes: nextVolumes, updatedAt: input.updatedAt }
  }

  const nextVolumes = model.volumes.map((vol) => {
    if (vol.number !== volumeNumber) return vol
    const hasChapter = vol.chapters.some((ch) => ch.chapter === chapterNumber)
    const nextChapters = hasChapter
      ? vol.chapters.map((ch) => {
          if (ch.chapter !== chapterNumber) return ch
          const updated: OutlineModelChapter = {
            ...ch,
            title: safeTitle,
            ...(input.pov !== undefined ? { pov: input.pov.trim() } : {}),
            prose: {
              ...ch.prose,
              ...(input.goal !== undefined ? { goal: input.goal.trim() } : {}),
              scenes: syncedScenes.length > 0 ? syncedScenes : ch.prose.scenes,
            },
            updatedAt: input.updatedAt,
          }
          if (normalizedBeats.length > 0) updated.sceneBeats = normalizedBeats
          else delete updated.sceneBeats
          return updated
        })
      : [
          ...vol.chapters,
          {
            id: outlineChapterId(volumeNumber, chapterNumber),
            volume: volumeNumber,
            chapter: chapterNumber,
            title: safeTitle,
            pov: input.pov?.trim() ?? "",
            arc: "",
            entities: [],
            foreshadow: { plant: [], payoff: [] },
            constraints: [],
            prose: {
              goal: input.goal?.trim() ?? "",
              scenes: syncedScenes,
              emotion: "",
            },
            ...(normalizedBeats.length > 0 ? { sceneBeats: normalizedBeats } : {}),
            updatedAt: input.updatedAt,
          },
        ].sort((a, b) => a.chapter - b.chapter)
    return { ...vol, chapters: nextChapters }
  })

  return { ...model, volumes: nextVolumes, updatedAt: input.updatedAt }
}
