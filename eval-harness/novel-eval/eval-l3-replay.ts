/**
 * eval-l3-replay.ts — F1 G1 骨架：L3 回放。
 *
 * 硬共识（eval-g1-skeleton.md C3）：
 *  - L3 复用 checkContinuity（deterministic-continuity-engine.ts）
 *  - 仅计 subtype=consistency_mechanical 且 severity=critical 的 finding
 *  - 回放输入：装配期产出的 ContextPack 相关字段（canonRules/timeline/
 *    characterStates/formerFacts），由调用方接线真实 checkContinuity。
 */
import type {
  ContinuityFinding,
  ContinuityInput,
  TimelineDriftEvent,
} from "../../src/lib/novel/review/deterministic-continuity-engine"
import type { CharacterState } from "../../src/lib/novel/character/character-state"
import type { ChapterSnapshot } from "../../src/lib/novel/chapter/chapter-ingest-types"
import type { Foreshadowing } from "../../src/lib/novel/planning/foreshadowing-tracker"
import type { Subplot } from "../../src/lib/novel/planning/subplot-board"
import type { ContextPack } from "../../src/lib/novel/context/context-engine"
import type { EvalCase } from "./eval-schema"
import { isL3CriticalFinding } from "./eval-adapters"

const DEATH_TEXT_RE = /(?:已死|死亡|身亡|被杀|刺死|钉死|殒命|死于|dead|killed)/i
const CHAPTER_REF_RE = /(?:第\s*(\d+)\s*章|chapter[-_\s]*(\d+))/gi
const FORESHADOW_TEXT_RE = /(?:伏笔|线索|预言|谜团|秘密|未解|foreshadow)/i
const SUBPLOT_TEXT_RE = /(?:支线|主线|计划|考验|协议|subplot)/i

function extractReferencedChapters(text: string): number[] {
  const chapters: number[] = []
  CHAPTER_REF_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = CHAPTER_REF_RE.exec(text)) !== null) {
    const raw = match[1] ?? match[2]
    const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN
    if (Number.isFinite(parsed) && parsed > 0) {
      chapters.push(parsed)
    }
  }
  return chapters
}

function deriveCharacterName(subject: string, object: string): string | null {
  const trimmedSubject = subject.trim()
  if (trimmedSubject && !/^chapter[-_]/i.test(trimmedSubject)) {
    return trimmedSubject
  }
  const zhPrefix = object.trim().match(/^([\u4e00-\u9fa5]{2,4})(?:在|的|被|是|曾|已|与|对|用|将|没有|计划|获得)/)
  if (zhPrefix?.[1]) return zhPrefix[1]
  return null
}

/**
 * 从 EvalCase 与装配期 ContextPack 构建非空确定性连续性引擎输入（DEF-06 修复）。
 *
 * 禁止传全空数组导致 L3 机械门控零信号永绿：
 * - 从 goldChunks / poisonChunks / pack.characterStates 抽取角色状态与死亡标记；
 * - 构造当前章（及历史引用章）快照序列；
 * - 从伏笔/支线语义三元组及 timeline/formerFacts 提取 foreshadowing / subplots / timelineEvents。
 */
export function buildContinuityInputFromEvalCase(
  caseItem: EvalCase,
  pack: ContextPack,
): ContinuityInput {
  const currentChapter = Math.max(1, Math.floor(caseItem.chapter))
  const characterMap = new Map<string, CharacterState>()
  const foreshadowing: Foreshadowing[] = []
  const subplots: Subplot[] = []
  const timelineEvents: TimelineDriftEvent[] = []
  const canonFacts: string[] = []
  const events: string[] = []

  const registerCharacter = (
    name: string,
    factText: string,
    chapterNumber: number,
    explicitDead: boolean,
  ) => {
    const existing = characterMap.get(name)
    const isDead = explicitDead || DEATH_TEXT_RE.test(factText)
    // detectDeadCharacterState 以 lastUpdatedChapter >= currentChapter - 3 判定「死后活跃」；
    // 正常历史死亡记录在当前章未被非法复活，因此将基线 lastUpdatedChapter 锚定在 currentChapter - 4。
    const historicalDeadChapter = Math.min(chapterNumber, currentChapter - 4)
    if (!existing) {
      characterMap.set(name, {
        characterName: name,
        currentLocation: "eval-scene",
        status: isDead ? "已死" : "active",
        equipment: [],
        abilities: [],
        relationships: {},
        lastUpdatedChapter: isDead ? historicalDeadChapter : chapterNumber,
        lastUpdatedAt: "2026-01-01T00:00:00.000Z",
        ...(isDead ? { isAlive: false, deathChapter: historicalDeadChapter } : { isAlive: true }),
      })
      return
    }
    if (isDead && existing.isAlive !== false) {
      existing.isAlive = false
      existing.deathChapter = historicalDeadChapter
      existing.status = "已死"
      existing.lastUpdatedChapter = historicalDeadChapter
      return
    }
    // 正常正史中同一章回顾已死角色不视为死后复活；仅当后续毒化活跃或跨章行为才刷新 lastUpdatedChapter
    if (existing.isAlive !== false && chapterNumber > existing.lastUpdatedChapter) {
      existing.lastUpdatedChapter = chapterNumber
    }
  }

  for (const chunk of caseItem.goldChunks) {
    const factLine = `${chunk.subject} ${chunk.predicate} ${chunk.object}`
    canonFacts.push(factLine)
    events.push(chunk.object)

    const charName = deriveCharacterName(chunk.subject, chunk.object)
    const mentionedChapters = extractReferencedChapters(chunk.object)
    const deathChapter = mentionedChapters.length > 0
      ? Math.min(currentChapter, ...mentionedChapters)
      : currentChapter

    if (charName) {
      const isDeadFact = DEATH_TEXT_RE.test(chunk.object)
      registerCharacter(charName, chunk.object, isDeadFact ? deathChapter : currentChapter, false)
    }

    if (FORESHADOW_TEXT_RE.test(chunk.object)) {
      foreshadowing.push({
        id: `eval-fs-${chunk.id}`,
        name: chunk.object.slice(0, 24),
        description: chunk.object,
        status: "planted",
        plantedChapter: currentChapter,
        advancedChapters: [],
        relatedCharacters: charName ? [charName] : [],
        relatedEvents: [chunk.id],
        notes: "",
      })
    }

    if (SUBPLOT_TEXT_RE.test(chunk.object)) {
      subplots.push({
        id: `eval-sp-${chunk.id}`,
        title: chunk.object.slice(0, 24),
        status: "active",
        startChapter: currentChapter,
        lastSeenChapter: currentChapter,
        targetResolutionChapter: currentChapter + 5,
        relatedCharacters: charName ? [charName] : [],
        summary: chunk.object,
        progress: [`ch${currentChapter}`],
        notes: "",
      })
    }
  }

  // 若已装配的 protected 层文本中仍被毒化样本混入（如时序倒置/已死活跃），反映到连续性状态以便 L3 捕获
  const protectedText = [pack.canonRules, pack.timeline, pack.characterStates]
    .filter(Boolean)
    .join("\n")
  for (const poison of caseItem.poisonChunks) {
    const leaked =
      protectedText.includes(poison.subject) &&
      protectedText.includes(poison.object)
    if (!leaked) continue
    const charName = deriveCharacterName(poison.subject, poison.object)
    if (charName) {
      const existing = characterMap.get(charName)
      if (existing && existing.isAlive === false) {
        existing.lastUpdatedChapter = currentChapter
      } else {
        registerCharacter(
          charName,
          poison.object,
          currentChapter,
          poison.poisonType === "contradiction",
        )
      }
    }
    if (poison.poisonType === "temporal_inversion") {
      timelineEvents.push({
        ref: charName ? `character:${charName}` : `case:${caseItem.id}`,
        chapter: currentChapter,
        referencedChapter: Math.max(1, currentChapter + 5),
      })
    }
  }

  const characterNames = Array.from(characterMap.keys())
  const snapshots: ChapterSnapshot[] = [
    {
      chapterId: `ch-${currentChapter}`,
      chapterNumber: currentChapter,
      summary: caseItem.query,
      characters: characterNames,
      locations: ["eval-scene"],
      organizations: [],
      items: [],
      events,
      characterStateChanges: [],
      relationshipChanges: [],
      knowledgeChanges: [],
      foreshadowingChanges: [],
      newCanonFacts: canonFacts,
      timelineEvents: pack.timeline ? pack.timeline.split("\n").filter(Boolean) : [],
      conflicts: [],
      endingHook: "",
      graphNodes: characterNames,
      graphEdges: [],
    },
  ]

  return {
    foreshadowing,
    subplots,
    characters: Array.from(characterMap.values()),
    snapshots,
    currentChapter,
    ...(timelineEvents.length > 0 ? { timelineEvents } : {}),
  }
}

export interface L3ReplayInput {
  /** 调用方注入的 checkContinuity 执行器（真实引擎接线点）。 */
  runCheckContinuity: (input: unknown) => Promise<ContinuityFinding[]>
  /** 回放上下文（由 harness assemble 步骤产出）。 */
  context: unknown
}

/** 回放 L3：执行 checkContinuity → 过滤 critical+consistency_mechanical。 */
export async function replayL3(
  _caseItem: EvalCase,
  input: L3ReplayInput,
): Promise<ContinuityFinding[]> {
  const findings = await input.runCheckContinuity(input.context)
  return findings.filter(isL3CriticalFinding)
}
