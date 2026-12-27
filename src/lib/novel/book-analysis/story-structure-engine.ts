// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * 商业网文结构与留存拆解引擎（Issue #56）。
 *
 * 落盘产物：
 * - `<bookPath>/structure-profile.json`
 * - `<bookPath>/structure.md`
 *
 * 设计原则：
 * 1. 零 LLM 即可产出完整的黄金三章留存、单章微节奏（张力/对白比/爽点/章末钩子）与脱敏结构模板；
 * 2. 提供 `llmConfig` 时可选做一次语义增强（合并冲突/信息差/金手指代价与卷级模式），失败自动降级；
 * 3. 与人物提取/文风提取完全解耦，不破坏既有链路。
 */
import type { LlmConfig } from "@/types/app-config"
import { readFile, writeFileAtomic } from "@/commands/fs"
import { joinPath } from "@/lib/path-utils"
import { combineAbortSignals, DEFAULT_LLM_REQUEST_TIMEOUT_MS, type ChatMessage } from "@/lib/llm-client"
import { streamChatManaged } from "@/lib/llm-stream"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadChapterList, loadMetadata } from "./analysis-engine"
import {
  PAYOFF_TYPE_LABELS,
  STORY_HOOK_LABELS,
  buildDesensitizedStructureTemplate,
  buildStoryStructurePrompt,
  parseStoryStructureLlmResult,
} from "./story-structure-prompts"
import type {
  BookStructureProfile,
  ChapterMicroRhythm,
  DesensitizedStructureTemplate,
  GoldenThreeAnalysis,
  PayoffType,
  StoryHookType,
  WorldviewGoldfingerMechanism,
} from "./types"

const DIALOGUE_RE = /(?:“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』)/g
const CONFLICT_CUE_RE = /(?:退婚|追杀|危机|逼迫|嘲讽|羞辱|围攻|背叛|陷害|欠债|断粮|杀意|冷笑|滚出|休书|死罪|扣押|搜查|告发|打压|夺权|血案|尸|毒)/
const GOLDFINGER_CUE_RE = /(?:系统|面板|属性|金手指|外挂|签到|模拟器|空间|戒|玉佩|古镜|残魂|重生|穿越|词条|功德|灵泉|推演|觉醒|秘境|异能)/
const PAYOFF_PATTERNS: ReadonlyArray<{ type: PayoffType; re: RegExp }> = [
  { type: "face_slap", re: /(?:打脸|跪下|脸色惨白|哑口无言|后悔|震惊|不可能|目瞪口呆|倒吸一口凉气|哗然|颜面扫地)/ },
  { type: "upgrade", re: /(?:突破|晋升|筑基|炼气|进阶|升级|觉醒|圆满|大成|境界提升|解锁)/ },
  { type: "harvest", re: /(?:收获|暴涨|入账|宝物|灵石|秘籍|丹药|机缘|发财|翻倍|到手)/ },
  { type: "reversal", re: /(?:反转|反杀|局势逆转|绝境翻盘|反客为主|竟是|原来如此|早有准备)/ },
  { type: "mystery_reveal", re: /(?:真相|幕后|密谋|线索|破案|揭穿|暴露|身份曝光)/ },
  { type: "comedy", re: /(?:哄堂大笑|忍俊不禁|吐槽|哭笑不得|尬住|憋笑|社死)/ },
  { type: "angst", re: /(?:绝望|痛哭|死别|重伤垂死|家破人亡|悲恸|寒心)/ },
]
const HOOK_PATTERNS: ReadonlyArray<{ type: StoryHookType; re: RegExp }> = [
  { type: "crisis_imminent", re: /(?:杀机|围住|破门|脚步声逼近|刀光|血迹|危机|大事不好|不好了|出事了|追兵|警报)/ },
  { type: "info_gap_reveal", re: /(?:竟然是|原来|真相|密信|名单|赫然写着|抬头一看|认出了|身份)/ },
  { type: "faction_pressure", re: /(?:宗主|长老|世家|皇室|大人物|来人了|圣旨|通缉|强敌|大佬|掌门)/ },
  { type: "profit_reversal", re: /(?:赌约|翻倍|拍板|成交|灵石|大奖|全归|悬赏|登顶|第一)/ },
  { type: "emotional_break", re: /(?:眼眶一红|决裂|背叛|告别|誓言|永不|泪水|死死盯住)/ },
  { type: "mystery_seed", re: /(?:是谁|究竟|为何|秘密|影子|暗处|诡异|奇怪|消失|怎么会|[？?])/ },
]

export interface AnalyzeBookStructureOptions {
  startChapter?: number
  endChapter?: number
  llmConfig?: LlmConfig
  sensitiveTerms?: readonly string[]
  onProgress?: (message: string) => void
  signal?: AbortSignal
}

function stripFrontmatter(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim()
}

function emptyHookCounts(): Record<StoryHookType, number> {
  return {
    crisis_imminent: 0,
    info_gap_reveal: 0,
    faction_pressure: 0,
    emotional_break: 0,
    profit_reversal: 0,
    mystery_seed: 0,
    other: 0,
  }
}

function emptyPayoffCounts(): Record<PayoffType, number> {
  return {
    face_slap: 0,
    upgrade: 0,
    harvest: 0,
    reversal: 0,
    comedy: 0,
    angst: 0,
    mystery_reveal: 0,
    none: 0,
  }
}

function extractEndingExcerpt(body: string): string {
  const sentences = body
    .split(/(?<=[。！？…])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  const tail = sentences.slice(-2).join("")
  const fallback = body.slice(-140).trim()
  const chosen = tail || fallback
  return chosen.length > 160 ? `${chosen.slice(0, 160)}…` : chosen
}

function detectHookType(endingText: string): StoryHookType {
  for (const item of HOOK_PATTERNS) {
    if (item.re.test(endingText)) return item.type
  }
  return "other"
}

function detectPayoffType(body: string): PayoffType {
  for (const item of PAYOFF_PATTERNS) {
    if (item.re.test(body)) return item.type
  }
  return "none"
}

function estimateTensionScore(body: string, payoffType: PayoffType, hookType: StoryHookType): number {
  const charCount = Math.max(body.replace(/\s+/g, "").length, 1)
  const exclamations = (body.match(/[！!]/g) ?? []).length
  const questions = (body.match(/[？?]/g) ?? []).length
  const conflictHits = (body.match(new RegExp(CONFLICT_CUE_RE.source, "g")) ?? []).length
  const punctPerK = ((exclamations + questions) / charCount) * 1000
  let score = 4.2
  score += Math.min(2.6, conflictHits * 0.45)
  score += Math.min(1.6, punctPerK * 0.14)
  if (payoffType !== "none") score += 1.0
  if (hookType !== "other") score += 0.6
  return Math.max(1, Math.min(10, Math.round(score * 10) / 10))
}

/** 零 LLM 确定性单章微节奏提取。 */
export function analyzeChapterMicroRhythmDeterministic(
  chapterNumber: number,
  title: string,
  rawBody: string,
  chapterId?: string,
): ChapterMicroRhythm {
  const body = stripFrontmatter(rawBody)
  const charCount = body.replace(/\s+/g, "").length
  const dialogueChars = (body.match(DIALOGUE_RE) ?? []).reduce((sum, m) => sum + m.length, 0)
  const dialogueRatio = charCount > 0 ? Math.round((dialogueChars / Math.max(body.length, 1)) * 1000) / 1000 : 0
  const hookExcerpt = extractEndingExcerpt(body)
  const hookType = detectHookType(hookExcerpt)
  const payoffType = detectPayoffType(body)
  const tensionScore = estimateTensionScore(body, payoffType, hookType)

  const conflictMatch = body.match(CONFLICT_CUE_RE)
  const conflict = conflictMatch
    ? `围绕「${conflictMatch[0]}」触发局部对抗与利益冲突`
    : "日常铺垫与人物互动推进"
  const infoGap = hookType === "info_gap_reveal" || hookType === "mystery_seed"
    ? "章内存在信息差或未解伏笔牵引阅读"
    : "信息明牌推进，靠情绪与对抗节奏维持拉扯"

  return {
    chapterNumber,
    ...(chapterId ? { chapterId } : {}),
    title,
    charCount,
    dialogueRatio,
    conflict,
    infoGap,
    payoffType,
    tensionScore,
    hookType,
    hookExcerpt,
  }
}

/** 零 LLM 确定性黄金三章留存漏斗统计。 */
export function analyzeGoldenThreeDeterministic(
  chapters: ReadonlyArray<{ chapterNumber: number; body: string; beat: ChapterMicroRhythm }>,
): GoldenThreeAnalysis {
  const first = chapters[0]
  let firstConflictCharOffset = 0
  if (first) {
    const match = CONFLICT_CUE_RE.exec(first.body)
    firstConflictCharOffset = match?.index !== undefined ? match.index : Math.min(600, first.beat.charCount)
  }

  const dilemmaItem = chapters.find((ch) => CONFLICT_CUE_RE.test(ch.body))
  const goldfingerItem = chapters.find((ch) => GOLDFINGER_CUE_RE.test(ch.body))
  const firstPayoffItem = chapters.find((ch) => ch.beat.payoffType !== "none")

  const openingHooks = chapters.slice(0, 3).map((ch) => ({
    chapterNumber: ch.chapterNumber,
    hookType: ch.beat.hookType,
    hookExcerpt: ch.beat.hookExcerpt,
  }))

  const dilemmaCh = dilemmaItem?.chapterNumber ?? (first?.chapterNumber ?? 1)
  const gfCh = goldfingerItem?.chapterNumber ?? Math.min(3, chapters[chapters.length - 1]?.chapterNumber ?? 1)
  const payoffCh = firstPayoffItem?.chapterNumber ?? Math.min(3, chapters[chapters.length - 1]?.chapterNumber ?? 1)

  const openingRetentionSummary =
    `首冲突约在第 1 章第 ${firstConflictCharOffset} 字触发；核心困境落于第 ${dilemmaCh} 章，` +
    `核心反差/机缘落于第 ${gfCh} 章，首轮爽点/破局落于第 ${payoffCh} 章。`

  return {
    firstConflictCharOffset,
    protagonistDilemmaChapter: dilemmaCh,
    goldfingerOrHookChapter: gfCh,
    firstPayoffChapter: payoffCh,
    openingRetentionSummary,
    openingHooks,
  }
}

function buildDefaultWorldviewGoldfinger(chapters: ReadonlyArray<{ body: string }>): WorldviewGoldfingerMechanism {
  const joined = chapters.slice(0, 10).map((c) => c.body).join("\n")
  const hasGoldfinger = GOLDFINGER_CUE_RE.test(joined)
  return {
    highConceptPitch: hasGoldfinger
      ? "依托核心机缘/反差机制在高压环境中逆袭破局"
      : "依托主角信息差、智谋或身份反差推进长线博弈",
    goldfingerCoreRule: hasGoldfinger
      ? "开篇确立外挂/奇遇触发条件，用以解决现实生存或阶层跃迁痛点"
      : "无显性系统外挂，以人物特殊技能或局势洞察作为破局筹码",
    costOrCooldown: "需结合正文章节补充具体代价、冷却或反噬约束",
    upgradeLoop: "接受危机/任务 → 撬动信息差或筹码 → 收获资源与地位 → 触发更高层级对手",
    volumeArcPattern: "3–5 章小高潮循环叠加，每 20–30 章完成一次大事件兑现并自然切入新阶段",
  }
}

async function tryEnhanceStructureWithLlm(
  llmConfig: LlmConfig,
  chapters: ReadonlyArray<{ chapterNumber: number; title: string; body: string }>,
  bookTitle: string,
  range: { start: number; end: number },
  signal?: AbortSignal,
): Promise<ReturnType<typeof parseStoryStructureLlmResult>> {
  const perChapterLimit = Math.max(800, Math.min(2400, Math.floor(36000 / Math.max(chapters.length, 1))))
  const sampleBlocks = chapters.map(
    (ch) => `【第 ${ch.chapterNumber} 章 ${ch.title}】\n${ch.body.slice(0, perChapterLimit)}`,
  )
  const messages: ChatMessage[] = [
    { role: "system", content: "你是商业网文结构与节奏拆解专家。只输出合法 JSON 对象，不要代码围栏或解释。" },
    { role: "user", content: buildStoryStructurePrompt(sampleBlocks, bookTitle, range) },
  ]
  let raw = ""
  let streamErr: Error | null = null
  try {
    await streamChatManaged(
      llmConfig,
      messages,
      {
        onToken: (token) => { raw += token },
        onDone: () => {},
        onError: (err) => { streamErr = err },
      },
      combineAbortSignals(signal, AbortSignal.timeout(DEFAULT_LLM_REQUEST_TIMEOUT_MS)),
      { utilityRole: "extract" },
      { source: "StoryStructureEngine" },
    )
    if (streamErr) throw streamErr
    return parseStoryStructureLlmResult(raw)
  } catch (err) {
    logger.warn("StoryStructureEngine", "LLM structure enhancement failed, falling back to deterministic profile", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function aggregateCounts(beats: readonly ChapterMicroRhythm[]): {
  hookCounts: Record<StoryHookType, number>
  payoffCounts: Record<PayoffType, number>
} {
  const hookCounts = emptyHookCounts()
  const payoffCounts = emptyPayoffCounts()
  for (const beat of beats) {
    hookCounts[beat.hookType] = (hookCounts[beat.hookType] ?? 0) + 1
    payoffCounts[beat.payoffType] = (payoffCounts[beat.payoffType] ?? 0) + 1
  }
  return { hookCounts, payoffCounts }
}

async function loadChaptersInRange(
  bookPath: string,
  selected: ReadonlyArray<{ chapterId: string; order: number; title: string }>,
): Promise<Array<{ chapterNumber: number; title: string; body: string; beat: ChapterMicroRhythm }>> {
  const rawContents = await Promise.all(
    selected.map((ch) =>
      readFile(joinPath(bookPath, "chapters", `${ch.chapterId}.md`)).catch((err) => {
        logger.warn("StoryStructureEngine", "Failed to read chapter for structure analysis", {
          chapterId: ch.chapterId,
          error: toErrorMessage(err),
        })
        return null
      }),
    ),
  )
  const loaded: Array<{ chapterNumber: number; title: string; body: string; beat: ChapterMicroRhythm }> = []
  for (const [idx, ch] of selected.entries()) {
    const raw = rawContents[idx]
    if (raw === null) continue
    const body = stripFrontmatter(raw)
    if (!body) continue
    loaded.push({
      chapterNumber: ch.order,
      title: ch.title,
      body,
      beat: analyzeChapterMicroRhythmDeterministic(ch.order, ch.title, body, ch.chapterId),
    })
  }
  return loaded
}

function applyStructureLlmPatch(
  patch: NonNullable<ReturnType<typeof parseStoryStructureLlmResult>>,
  goldenThree: GoldenThreeAnalysis,
  worldviewGoldfinger: WorldviewGoldfingerMechanism,
  beats: ChapterMicroRhythm[],
): { goldenThree: GoldenThreeAnalysis; worldviewGoldfinger: WorldviewGoldfingerMechanism } {
  const nextGolden = patch.goldenThree ? { ...goldenThree, ...patch.goldenThree } : goldenThree
  const nextWorld = patch.worldviewGoldfinger ? { ...worldviewGoldfinger, ...patch.worldviewGoldfinger } : worldviewGoldfinger
  const annotations = patch.chapterAnnotations
  if (annotations) {
    const byCh = new Map(annotations.map((a) => [a.chapterNumber, a]))
    for (const beat of beats) {
      const ann = byCh.get(beat.chapterNumber)
      if (!ann) continue
      if (ann.conflict) beat.conflict = ann.conflict
      if (ann.infoGap) beat.infoGap = ann.infoGap
      if (ann.payoffType) beat.payoffType = ann.payoffType
      if (ann.tensionScore !== undefined) beat.tensionScore = ann.tensionScore
      if (ann.hookType) beat.hookType = ann.hookType
    }
  }
  return { goldenThree: nextGolden, worldviewGoldfinger: nextWorld }
}

/**
 * 拆解一本已切章作品的商业网文结构、黄金三章、单章微节奏与脱敏模板。
 */
export async function analyzeBookStructure(
  bookPath: string,
  options: AnalyzeBookStructureOptions = {},
): Promise<BookStructureProfile> {
  const { startChapter, endChapter, llmConfig, sensitiveTerms = [], onProgress, signal } = options
  if (signal?.aborted) throw new Error("用户取消结构拆解")

  onProgress?.("读取已切分章节清单…")
  const allChapters = await loadChapterList(bookPath)
  if (allChapters.length === 0) {
    throw new Error("没有可用于结构拆解的章节，请先完成拆书章节拆分")
  }
  const metadata = await loadMetadata(bookPath)
  const bookTitle = metadata?.title || "未命名作品"

  const rangeStart = Math.max(1, startChapter ?? 1)
  const rangeEnd = Math.min(allChapters.length, endChapter ?? Math.min(allChapters.length, 60))
  const selected = allChapters.filter((ch) => ch.order >= rangeStart && ch.order <= rangeEnd)
  if (selected.length === 0) {
    throw new Error(`指定章节区间 ${rangeStart}-${rangeEnd} 无可用章节`)
  }

  onProgress?.(`分析第 ${rangeStart}–${rangeEnd} 章微节奏与钩子…`)
  const loadedChapters = await loadChaptersInRange(bookPath, selected)
  if (signal?.aborted) throw new Error("用户取消结构拆解")
  if (loadedChapters.length === 0) {
    throw new Error("选定区间章节正文均为空，无法执行结构拆解")
  }

  let goldenThree = analyzeGoldenThreeDeterministic(loadedChapters)
  let worldviewGoldfinger = buildDefaultWorldviewGoldfinger(loadedChapters)
  const beats = loadedChapters.map((item) => ({ ...item.beat }))
  let llmEnhanced = false

  if (llmConfig?.apiKey?.trim()) {
    onProgress?.("调用 LLM 进行高概念与单章冲突语义精拆…")
    const patch = await tryEnhanceStructureWithLlm(
      llmConfig,
      loadedChapters,
      bookTitle,
      { start: loadedChapters[0]!.chapterNumber, end: loadedChapters[loadedChapters.length - 1]!.chapterNumber },
      signal,
    )
    if (patch) {
      llmEnhanced = true
      const merged = applyStructureLlmPatch(patch, goldenThree, worldviewGoldfinger, beats)
      goldenThree = merged.goldenThree
      worldviewGoldfinger = merged.worldviewGoldfinger
    }
  }

  const { hookCounts, payoffCounts } = aggregateCounts(beats)
  const desensitizedTemplate = buildDesensitizedStructureTemplate(
    { goldenThree, chapterBeats: beats, hookCounts, payoffCounts, worldviewGoldfinger },
    [bookTitle, ...sensitiveTerms],
  )

  const profile: BookStructureProfile = {
    schemaVersion: 1,
    generatedAt: Date.now(),
    analyzedChapterRange: {
      start: loadedChapters[0]!.chapterNumber,
      end: loadedChapters[loadedChapters.length - 1]!.chapterNumber,
    },
    goldenThree,
    chapterBeats: beats,
    hookCounts,
    payoffCounts,
    worldviewGoldfinger,
    desensitizedTemplate,
    llmEnhanced,
  }

  onProgress?.("落盘结构画像与脱敏模板…")
  await writeFileAtomic(joinPath(bookPath, "structure-profile.json"), JSON.stringify(profile, null, 2))
  await writeFileAtomic(joinPath(bookPath, "structure.md"), structureProfileToMarkdown(profile, bookTitle))
  return profile
}

/** 读取已落盘的商业网文结构拆解画像；不存在或损坏时返回 null。 */
export async function loadStructureProfile(bookPath: string): Promise<BookStructureProfile | null> {
  try {
    const raw = await readFile(joinPath(bookPath, "structure-profile.json"))
    const parsed = JSON.parse(raw) as BookStructureProfile
    if (!parsed || parsed.schemaVersion !== 1 || !Array.isArray(parsed.chapterBeats)) return null
    return parsed
  } catch (err) {
    logger.warn("StoryStructureEngine", "structure-profile.json unavailable", {
      bookPath,
      error: toErrorMessage(err),
    })
    return null
  }
}

/** 将结构画像渲染为可读 Markdown 文档（`<bookPath>/structure.md`）。 */
export function structureProfileToMarkdown(profile: BookStructureProfile, bookTitle: string): string {
  const { goldenThree, worldviewGoldfinger, desensitizedTemplate } = profile
  const lines: string[] = [
    `# 《${bookTitle}》商业网文结构与节奏拆解`,
    "",
    `> 分析区间：第 ${profile.analyzedChapterRange.start}–${profile.analyzedChapterRange.end} 章（共 ${profile.chapterBeats.length} 章 · ${profile.llmEnhanced ? "确定性 + LLM 精拆" : "零 LLM 确定性拆解"}）`,
    "",
    "## 黄金三章与开篇留存漏斗",
    "",
    `- **首冲突出现位置**：第 1 章约 ${goldenThree.firstConflictCharOffset} 字`,
    `- **主角困境确立**：第 ${goldenThree.protagonistDilemmaChapter} 章`,
    `- **金手指/核心反差登场**：第 ${goldenThree.goldfingerOrHookChapter} 章`,
    `- **首轮爽点/破局落点**：第 ${goldenThree.firstPayoffChapter} 章`,
    `- **留存总结**：${goldenThree.openingRetentionSummary}`,
    "",
    "## 世界观高概念与金手指机制",
    "",
    `- **高概念卖点**：${worldviewGoldfinger.highConceptPitch}`,
    `- **核心规则**：${worldviewGoldfinger.goldfingerCoreRule}`,
    `- **代价/冷却制约**：${worldviewGoldfinger.costOrCooldown}`,
    `- **成长循环**：${worldviewGoldfinger.upgradeLoop}`,
    `- **卷级副本模式**：${worldviewGoldfinger.volumeArcPattern}`,
    "",
    "## 单章微节奏与情绪张力表",
    "",
    "| 章号 | 字数 | 对白比 | 张力(1-10) | 爽点类型 | 钩子类型 | 主冲突 |",
    "| --- | ---: | ---: | ---: | --- | --- | --- |",
  ]
  for (const beat of profile.chapterBeats) {
    lines.push(
      `| 第${beat.chapterNumber}章 | ${beat.charCount} | ${Math.round(beat.dialogueRatio * 100)}% | ${beat.tensionScore} | ${PAYOFF_TYPE_LABELS[beat.payoffType]} | ${STORY_HOOK_LABELS[beat.hookType]} | ${beat.conflict} |`,
    )
  }
  lines.push(
    "",
    "## 脱敏通用结构模板（可注入开书策划/卷纲推演）",
    "",
    `> ${desensitizedTemplate.antiPlagiarismNotice}`,
    "",
    ...desensitizedTemplate.openingBeatPattern.map((item) => `- ${item}`),
    ...desensitizedTemplate.chapterMicroBeatCycle.map((item) => `- ${item}`),
    `- **卷级推进范式**：${desensitizedTemplate.volumeArcTemplate}`,
    `- **钩子配比建议**：${desensitizedTemplate.hookDistributionGuide}`,
  )
  return lines.join("\n")
}

/** 将脱敏结构模板渲染为可直接注入开书/卷纲上下文的提示词块。 */
export function buildStructureTemplatePromptBlock(template: DesensitizedStructureTemplate): string {
  return [
    "【参考商业结构节拍模板（已脱敏，严禁借用任何原作设定）】",
    template.antiPlagiarismNotice,
    ...template.openingBeatPattern.map((line) => `- ${line}`),
    ...template.chapterMicroBeatCycle.map((line) => `- ${line}`),
    `- 卷级弧线：${template.volumeArcTemplate}`,
    `- 钩子策略：${template.hookDistributionGuide}`,
  ].join("\n")
}
