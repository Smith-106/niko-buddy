// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * scene-info-delta.ts — 场景信息增量与对话潜台词密度分析仪（Issue #118，零 LLM 确定性引擎）。
 *
 * - 将章节正文切分为逻辑场景（显式分隔符 / 时空转场词 / 段落均衡块）。
 * - 对比前 N 章（默认 5 章）已知事实与本章已出现场景，计算每场 `infoDeltaRatio`（0..1），
 *   精准识别纯复述已知情报的注水场（`low_info_water_scene`）。
 * - 联动 `loadCognitionState` 检测角色间及读者-角色认知信息差，
 *   量化 `subtextDensity`（潜台词密度）与 `dramaticIronyTurns`（戏剧反讽博弈回合）。
 */

import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadChapterSummaries, type ChapterSummaryEntry } from "../chapter/chapter-summaries"
import { loadCognitionState, type CognitionState } from "../character"
import { discoverProjectChapterFiles } from "../planning/chapter-dir-discovery"

export const DEFAULT_PRIOR_WINDOW_CHAPTERS = 5
export const WATER_SCENE_INFO_DELTA_THRESHOLD = 0.35

export interface AnalyzeSceneInfoDeltaOptions {
  chapterNumber: number
  content?: string
  povCharacter?: string
  priorWindowChapters?: number
}

export interface DramaticIronyTurn {
  sceneIndex: number
  lineNumber: number
  kind: "reader_asymmetry" | "character_asymmetry" | "misbelief_tension"
  asymmetricParty: string
  secretFact: string
  excerpt: string
}

export interface SceneInfoDeltaItem {
  sceneIndex: number
  startLine: number
  endLine: number
  charCount: number
  paragraphCount: number
  headingOrOpening: string
  infoDeltaRatio: number
  knownOverlapRatio: number
  novelFactCount: number
  knownFactCount: number
  stateChangeCount: number
  isWaterScene: boolean
  flag?: "low_info_water_scene"
  dialogueRatio: number
  subtextDensity: number
  dramaticIronyTurnCount: number
  novelHighlights: string[]
}

export interface WaterSceneAlert {
  sceneIndex: number
  startLine: number
  endLine: number
  flag: "low_info_water_scene"
  infoDeltaRatio: number
  reason: string
  opening: string
}

export interface SceneInfoDeltaReport {
  chapterNumber: number
  povCharacter: string | null
  priorWindowChapters: number
  sceneCount: number
  effectiveProgressionRatio: number
  averageInfoDeltaRatio: number
  subtextDensity: number
  dramaticIronyTurnCount: number
  dramaticIronyTurns: DramaticIronyTurn[]
  waterScenes: WaterSceneAlert[]
  scenes: SceneInfoDeltaItem[]
  recommendations: string[]
  warnings: string[]
}

interface RawSceneSlice {
  sceneIndex: number
  startLine: number
  endLine: number
  paragraphs: Array<{ line: number; text: string }>
  text: string
}

interface AsymmetricSecret {
  kind: DramaticIronyTurn["kind"]
  asymmetricParty: string
  secretFact: string
  tokens: string[]
}

const SCENE_BREAK_LINE_RE = /^\s*(?:\*{3,}|-{3,}|={3,}|·{3,}|—{3,}|＊\s*＊\s*＊)\s*$/
const TRANSITION_OPENING_RE =
  /^(?:翌日|次日|次晨|数日后|三日后|半个时辰后|一炷香后|片刻后|是夜|入夜|当夜|黄昏时分|拂晓|与此同时|同一时刻|另一边|此时此刻|回到|转眼间|数息之后|不久后)/
const STATE_CHANGE_SIGNAL_RE =
  /(?:突破|晋升|死亡|身亡|重伤|背叛|揭露|揭穿|发现|夺取|失踪|启程|抵达|结盟|决裂|逃走|被捕|赠予|销毁|签下|立誓|真相|密谋|暗杀|反杀|交付|暴露)/g
const RECAP_SIGNAL_RE =
  /(?:之前|先前|早就说过|众所周知|如前所述|回想起|复述|转述|又说了一遍|刚才已经|早就知道|重复道|原原本本)/g
const SUBTEXT_BEAT_RE =
  /(?:指尖微顿|目光一沉|笑而不语|话锋一转|垂眸|轻抿|不动声色|淡淡道|意味深长|欲言又止|弦外之音|故作|试探|话里有话|眼神一闪|唇角微勾|神色不变|若有所指|皮笑肉不笑|心照不宣|压低声音)/g
const DIRECT_EXPOSITION_RE =
  /(?:其实我是|我告诉你真相|你不知道的是|实不相瞒|我心里想的是|直白地说|明说了吧)/g
const DIALOGUE_SEGMENT_RE = /(?:“[^”\n]{1,300}”|「[^」\n]{1,300}」|『[^』\n]{1,300}』|"[^"\n]{1,300}")/g
const CJK_STOPWORDS = new Set<string>([
  "我们", "你们", "他们", "她们", "自己", "什么", "怎么", "为什么", "已经", "没有", "不是", "可以",
  "这个", "那个", "这些", "那些", "一个", "一些", "这样", "那样", "这里", "那里", "时候", "因为",
  "所以", "但是", "然而", "如果", "虽然", "而且", "或者", "只是", "就是", "还是", "突然", "立刻",
  "说道", "开口", "问道", "答道", "看着", "听到", "觉得", "知道", "告诉", "明白", "事情", "地方",
  "如今", "现在", "刚才", "之前", "之后", "起来", "下去", "出来", "进来", "过来", "过去", "微微",
])

function round3(value: number): number {
  return Math.round(value * 1000) / 1000
}

function extractFactTokens(text: string): string[] {
  const tokens = new Set<string>()
  const cjkChunks = text.match(/[\u4e00-\u9fff]{2,12}/g) ?? []
  for (const chunk of cjkChunks) {
    if (chunk.length <= 4) {
      if (!CJK_STOPWORDS.has(chunk)) tokens.add(chunk)
      continue
    }
    const stride = chunk.length > 8 ? 2 : 1
    for (let i = 0; i <= chunk.length - 2; i += stride) {
      const bi = chunk.slice(i, i + 2)
      if (!CJK_STOPWORDS.has(bi)) tokens.add(bi)
      if (i + 3 <= chunk.length) {
        const tri = chunk.slice(i, i + 3)
        if (!CJK_STOPWORDS.has(tri)) tokens.add(tri)
      }
    }
  }
  const latinWords = text.match(/[A-Za-z][A-Za-z0-9_-]{2,20}/g) ?? []
  for (const word of latinWords) {
    tokens.add(word.toLowerCase())
  }
  return [...tokens]
}

function splitBlockByParagraphBudget(
  paragraphs: Array<{ line: number; text: string }>,
): Array<Array<{ line: number; text: string }>> {
  if (paragraphs.length < 8) return [paragraphs]
  const chunkSize = Math.ceil(paragraphs.length / Math.min(4, Math.ceil(paragraphs.length / 4)))
  const out: Array<Array<{ line: number; text: string }>> = []
  for (let i = 0; i < paragraphs.length; i += chunkSize) {
    out.push(paragraphs.slice(i, i + chunkSize))
  }
  return out
}

/** 将章节正文切分为逻辑场景列表（纯函数，保留 1-based 行号）。 */
export function splitChapterIntoScenes(body: string): RawSceneSlice[] {
  const lines = body.split(/\r?\n/)
  const groups: Array<Array<{ line: number; text: string }>> = []
  let current: Array<{ line: number; text: string }> = []

  for (let idx = 0; idx < lines.length; idx += 1) {
    const trimmed = lines[idx].trim()
    if (!trimmed) continue
    if (SCENE_BREAK_LINE_RE.test(trimmed)) {
      if (current.length > 0) {
        groups.push(current)
        current = []
      }
      continue
    }
    if (current.length > 0 && TRANSITION_OPENING_RE.test(trimmed)) {
      groups.push(current)
      current = []
    }
    current.push({ line: idx + 1, text: trimmed })
  }
  if (current.length > 0) groups.push(current)

  const expanded =
    groups.length === 1 ? splitBlockByParagraphBudget(groups[0]) : groups

  return expanded.map((paras, idx) => ({
    sceneIndex: idx + 1,
    startLine: paras[0].line,
    endLine: paras[paras.length - 1].line,
    paragraphs: paras,
    text: paras.map((p) => p.text).join("\n"),
  }))
}

function buildPriorKnownTokens(
  summaries: readonly ChapterSummaryEntry[],
  chapterNumber: number,
  priorWindow: number,
): Set<string> {
  const minChapter = Math.max(1, chapterNumber - priorWindow)
  const known = new Set<string>()
  for (const entry of summaries) {
    if (entry.chapter < minChapter || entry.chapter >= chapterNumber) continue
    const combined = [
      entry.happened,
      entry.endingHook,
      ...entry.keyReveals,
      ...entry.stateChanges.map((sc) => `${sc.entity} ${sc.change}`),
    ].join(" ")
    for (const token of extractFactTokens(combined)) {
      known.add(token)
    }
  }
  return known
}

function buildAsymmetricSecrets(
  cognition: CognitionState | null,
  povCharacter: string | null,
): AsymmetricSecret[] {
  if (!cognition) return []
  const secrets: AsymmetricSecret[] = []
  const seen = new Set<string>()

  const pushSecret = (
    kind: DramaticIronyTurn["kind"],
    asymmetricParty: string,
    secretFact: string,
  ): void => {
    const trimmed = secretFact.trim()
    const key = `${kind}:${asymmetricParty}:${trimmed}`
    if (!trimmed || seen.has(key)) return
    const tokens = extractFactTokens(trimmed)
    if (tokens.length === 0) return
    seen.add(key)
    secrets.push({ kind, asymmetricParty, secretFact: trimmed, tokens })
  }

  for (const readerFact of cognition.readerKnows) {
    const uninformedChars = cognition.characters.filter(
      (c) => !c.knows.some((k) => k.includes(readerFact) || readerFact.includes(k)),
    )
    const party =
      povCharacter && uninformedChars.some((c) => c.character === povCharacter)
        ? povCharacter
        : uninformedChars[0]?.character ?? povCharacter ?? "剧中角色"
    pushSecret("reader_asymmetry", party, readerFact)
  }

  const charList = cognition.characters
  for (const char of charList) {
    for (const blindSpot of char.doesNotKnow) {
      pushSecret("character_asymmetry", char.character, blindSpot)
    }
    for (const misbelief of char.misbelieves ?? []) {
      pushSecret("misbelief_tension", char.character, misbelief)
    }
  }

  return secrets
}

function matchSecretInLine(lineText: string, secret: AsymmetricSecret): boolean {
  let matchedTokens = 0
  for (const token of secret.tokens) {
    if (lineText.includes(token)) matchedTokens += 1
  }
  const threshold = secret.tokens.length <= 2 ? 1 : 2
  return matchedTokens >= threshold
}

function detectSceneDramaticIrony(
  scene: RawSceneSlice,
  secrets: readonly AsymmetricSecret[],
): DramaticIronyTurn[] {
  if (secrets.length === 0) return []
  const turns: DramaticIronyTurn[] = []
  const hitKeys = new Set<string>()

  for (const para of scene.paragraphs) {
    const hasDialogueOrThought =
      DIALOGUE_SEGMENT_RE.test(para.text) || SUBTEXT_BEAT_RE.test(para.text)
    DIALOGUE_SEGMENT_RE.lastIndex = 0
    SUBTEXT_BEAT_RE.lastIndex = 0

    for (const secret of secrets) {
      if (!matchSecretInLine(para.text, secret)) continue
      const partyMentioned =
        secret.kind === "reader_asymmetry"
        || para.text.includes(secret.asymmetricParty)
        || scene.text.includes(secret.asymmetricParty)
      if (!partyMentioned && !hasDialogueOrThought) continue
      const key = `${scene.sceneIndex}:${para.line}:${secret.secretFact}`
      if (hitKeys.has(key)) continue
      hitKeys.add(key)
      turns.push({
        sceneIndex: scene.sceneIndex,
        lineNumber: para.line,
        kind: secret.kind,
        asymmetricParty: secret.asymmetricParty,
        secretFact: secret.secretFact,
        excerpt: para.text.slice(0, 80),
      })
    }
  }
  return turns
}

function computeSceneSubtextMetrics(
  sceneText: string,
  ironyTurnCount: number,
): { dialogueRatio: number; subtextDensity: number } {
  const totalChars = sceneText.replace(/\s+/g, "").length
  if (totalChars === 0) return { dialogueRatio: 0, subtextDensity: 0 }

  const dialogues = sceneText.match(DIALOGUE_SEGMENT_RE) ?? []
  const dialogueChars = dialogues.reduce((sum, seg) => sum + seg.length, 0)
  const dialogueRatio = round3(Math.min(1, dialogueChars / totalChars))

  const subtextBeats = sceneText.match(SUBTEXT_BEAT_RE)?.length ?? 0
  const directExpoHits = sceneText.match(DIRECT_EXPOSITION_RE)?.length ?? 0

  let density = 25
  if (dialogueRatio >= 0.15 && dialogueRatio <= 0.65) density += 20
  else if (dialogueRatio > 0.65) density += 8
  density += Math.min(30, subtextBeats * 10)
  density += Math.min(25, ironyTurnCount * 12)
  density -= Math.min(35, directExpoHits * 15)

  return {
    dialogueRatio,
    subtextDensity: Math.max(0, Math.min(100, Math.round(density))),
  }
}

function analyzeSingleScene(
  scene: RawSceneSlice,
  knownTokens: Set<string>,
  secrets: readonly AsymmetricSecret[],
): { item: SceneInfoDeltaItem; turns: DramaticIronyTurn[]; waterAlert?: WaterSceneAlert } {
  const sceneTokens = extractFactTokens(scene.text)
  const novelTokens: string[] = []
  const knownHits: string[] = []
  for (const token of sceneTokens) {
    if (knownTokens.has(token)) knownHits.push(token)
    else novelTokens.push(token)
  }

  const totalTokens = sceneTokens.length
  const rawNovelRatio = totalTokens > 0 ? novelTokens.length / totalTokens : 0
  const knownOverlapRatio = totalTokens > 0 ? knownHits.length / totalTokens : 0
  const stateChangeCount = scene.text.match(STATE_CHANGE_SIGNAL_RE)?.length ?? 0
  const recapCount = scene.text.match(RECAP_SIGNAL_RE)?.length ?? 0

  const stateBoost = Math.min(0.22, stateChangeCount * 0.08)
  const recapPenalty = Math.min(0.3, recapCount * 0.12)
  const infoDeltaRatio = round3(
    Math.max(0, Math.min(1, rawNovelRatio + stateBoost - recapPenalty)),
  )

  const charCount = scene.text.replace(/\s+/g, "").length
  const isWaterScene =
    charCount >= 30
    && (infoDeltaRatio < WATER_SCENE_INFO_DELTA_THRESHOLD
      || (knownOverlapRatio >= 0.72 && stateChangeCount === 0))

  const turns = detectSceneDramaticIrony(scene, secrets)
  const { dialogueRatio, subtextDensity } = computeSceneSubtextMetrics(scene.text, turns.length)
  const opening = scene.paragraphs[0]?.text.slice(0, 48) ?? ""

  for (const token of novelTokens) {
    knownTokens.add(token)
  }

  const item: SceneInfoDeltaItem = {
    sceneIndex: scene.sceneIndex,
    startLine: scene.startLine,
    endLine: scene.endLine,
    charCount,
    paragraphCount: scene.paragraphs.length,
    headingOrOpening: opening,
    infoDeltaRatio,
    knownOverlapRatio: round3(knownOverlapRatio),
    novelFactCount: novelTokens.length,
    knownFactCount: knownHits.length,
    stateChangeCount,
    isWaterScene,
    ...(isWaterScene ? { flag: "low_info_water_scene" as const } : {}),
    dialogueRatio,
    subtextDensity,
    dramaticIronyTurnCount: turns.length,
    novelHighlights: novelTokens.slice(0, 6),
  }

  const waterAlert: WaterSceneAlert | undefined = isWaterScene
    ? {
        sceneIndex: scene.sceneIndex,
        startLine: scene.startLine,
        endLine: scene.endLine,
        flag: "low_info_water_scene",
        infoDeltaRatio,
        reason: `场景 #${scene.sceneIndex}（L${scene.startLine}–L${scene.endLine}）信息增量仅 ${Math.round(infoDeltaRatio * 100)}%，与前文已知情报重合度 ${Math.round(knownOverlapRatio * 100)}% 且缺乏状态推进。`,
        opening,
      }
    : undefined

  return { item, turns, waterAlert }
}

async function resolveChapterContent(
  projectPath: string,
  chapterNumber: number,
  explicitContent: string | undefined,
): Promise<string> {
  if (typeof explicitContent === "string" && explicitContent.trim().length > 0) {
    return parseFrontmatter(explicitContent).body
  }
  const files = await discoverProjectChapterFiles(projectPath, "SceneInfoDelta")
  const target = files.find((f) => f.byName === chapterNumber)
  if (!target) {
    throw new Error(`scene-info-delta: 未找到第 ${chapterNumber} 章正文文件，且未传入 content`)
  }
  const raw = await readFile(target.path)
  return parseFrontmatter(raw).body
}

/**
 * 确定性分析单章各场景的信息增量（Info-Delta）、注水场标记、潜台词密度与戏剧反讽回合。
 */
export async function analyzeSceneInfoDelta(
  projectPath: string,
  options: AnalyzeSceneInfoDeltaOptions,
): Promise<SceneInfoDeltaReport> {
  if (!Number.isInteger(options.chapterNumber) || options.chapterNumber < 1) {
    throw new Error("scene-info-delta: chapterNumber 必须是正整数")
  }
  const priorWindowChapters =
    typeof options.priorWindowChapters === "number"
    && Number.isInteger(options.priorWindowChapters)
    && options.priorWindowChapters >= 1
      ? Math.min(30, options.priorWindowChapters)
      : DEFAULT_PRIOR_WINDOW_CHAPTERS
  const povCharacter =
    typeof options.povCharacter === "string" && options.povCharacter.trim().length > 0
      ? options.povCharacter.trim()
      : null

  const warnings: string[] = []
  const [body, summariesStore, cognition] = await Promise.all([
    resolveChapterContent(projectPath, options.chapterNumber, options.content),
    loadChapterSummaries(projectPath).catch((err) => {
      const msg = toErrorMessage(err)
      logger.warn("SceneInfoDelta", "加载章节摘要失败，降级为空基线", { error: msg })
      warnings.push(`加载前文摘要失败（已降级）：${msg}`)
      return { entries: [], lastUpdated: "" }
    }),
    loadCognitionState(projectPath).catch((err) => {
      const msg = toErrorMessage(err)
      logger.warn("SceneInfoDelta", "加载角色认知状态失败，降级跳过潜台词信息差", { error: msg })
      warnings.push(`加载角色认知状态失败（已降级）：${msg}`)
      return null
    }),
  ])

  const rawScenes = splitChapterIntoScenes(body)
  const knownTokens = buildPriorKnownTokens(
    summariesStore.entries,
    options.chapterNumber,
    priorWindowChapters,
  )
  const secrets = buildAsymmetricSecrets(cognition, povCharacter)

  const scenes: SceneInfoDeltaItem[] = []
  const dramaticIronyTurns: DramaticIronyTurn[] = []
  const waterScenes: WaterSceneAlert[] = []

  for (const rawScene of rawScenes) {
    const analyzed = analyzeSingleScene(rawScene, knownTokens, secrets)
    scenes.push(analyzed.item)
    dramaticIronyTurns.push(...analyzed.turns)
    if (analyzed.waterAlert) waterScenes.push(analyzed.waterAlert)
  }

  const sceneCount = scenes.length
  const effectiveCount = scenes.filter((s) => !s.isWaterScene).length
  const effectiveProgressionRatio = sceneCount > 0 ? round3(effectiveCount / sceneCount) : 1
  const averageInfoDeltaRatio =
    sceneCount > 0
      ? round3(scenes.reduce((sum, s) => sum + s.infoDeltaRatio, 0) / sceneCount)
      : 0
  const subtextDensity =
    sceneCount > 0
      ? Math.round(scenes.reduce((sum, s) => sum + s.subtextDensity, 0) / sceneCount)
      : 0

  const recommendations: string[] = []
  if (waterScenes.length > 0) {
    recommendations.push(
      `检测到 ${waterScenes.length} 处低信息增量注水场（场景 ${waterScenes.map((w) => `#${w.sceneIndex}`).join("、")}），建议压缩纯复述桥段或注入不可逆状态变更。`,
    )
  }
  if (effectiveProgressionRatio < 0.7) {
    recommendations.push(
      `本章有效推进场占比仅 ${Math.round(effectiveProgressionRatio * 100)}%（建议 >= 70%），建议合并冗余过渡场。`,
    )
  }
  if (subtextDensity < 45) {
    recommendations.push("对话潜台词密度偏低，建议减少直白摊牌，增加试探、微表情动作拍与信息差博弈。")
  }

  return {
    chapterNumber: options.chapterNumber,
    povCharacter,
    priorWindowChapters,
    sceneCount,
    effectiveProgressionRatio,
    averageInfoDeltaRatio,
    subtextDensity,
    dramaticIronyTurnCount: dramaticIronyTurns.length,
    dramaticIronyTurns,
    waterScenes,
    scenes,
    recommendations,
    warnings,
  }
}
