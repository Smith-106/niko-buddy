import { normalizePath } from "@/lib/path-utils"
import { withProjectLock } from "../novel-locks"
import { createDomainContainerSliceStore, readRawDomainSlice } from "../domain-store-containers"
import { toErrorMessage } from "@/lib/utils"
import {
  MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS,
  compactCharacterChapterSnapshots,
} from "./character-state-slice"

/**
 * P0 修炼/战力进度单次突破记录（挂于 CharacterState.cultivation 可选字段，零第二真源）。
 */
export interface CultivationMilestone {
  chapter: number
  realm: string
  stage?: string
  note?: string
}

/**
 * 角色修炼与战力体系进展（Additive optional — 非修仙/玄幻题材缺省为 undefined，零破坏）。
 */
export interface CharacterCultivationProgress {
  /** 体系名称（如 灵脉修仙 / 武道 / 魔导 / 序列途径） */
  system?: string
  /** 当前境界（如 筑基期 / 金丹期 / 序列七） */
  realm: string
  /** 小阶/层数（如 初期 / 三层 / 圆满） */
  stage?: string
  /** 当前瓶颈或突破条件 */
  bottleneck?: string
  /** 核心功法/灵根/特殊体质简注 */
  powerNote?: string
  /** 按章号递增的突破历程 */
  milestones?: CultivationMilestone[]
}

export type CharacterStateSource = "manual" | "mcp" | "snapshot"

export interface CharacterState {
  characterName: string
  currentLocation: string
  status: string
  equipment: string[]
  abilities: string[]
  relationships: Record<string, string>
  lastUpdatedChapter: number
  lastUpdatedAt: string
  /** 条目来源（Issue #51）：区分人工/MCP 维护与快照折叠，防止重建投影时清空人工/MCP 角色状态。 */
  source?: CharacterStateSource
  // A19 机械层零 LLM (NovelForge-v5 EmotionTracker 移植, ISS-20260715-emotion-ledger):
  // 当前情绪快照入 CharacterState, 历史 delta 累积入独立 EmotionLedgerStore
  // (.novel/emotion-ledger.json) — 职责分离避免双真源。可选字段保向后兼容
  // (旧 character-states.json 无 emotion 字段, load 时 undefined 不报错)。
  emotion?: EmotionState
  /**
   * P0 修炼与战力进度（Additive optional — 老 character-states.json 无此字段时为 undefined）。
   */
  cultivation?: CharacterCultivationProgress
  /**
   * ADR-31 Phase 2 已落地 (LE-2): 结构化死亡标记 (替代 status 自由文本正则匹配)。
   * 生产端 (chapter-ingest.ts applyCharacterStateChangesToStore) 在死亡事件发生时
   * 写入 isAlive=false + deathChapter=chapterNumber。Additive optional — 引擎
   * detectDeadCharacterState 先读此字段 (undefined 回退 deathChapter? → status 自由
   * 文本正则匹配 deadCharacterPatterns, 守 NFR-compat-001/ADR-31 引擎对缺字段回退不抛错)。
   * 旧 character-states.json 无此字段 load 时 undefined。
   */
  isAlive?: boolean
  /**
   * ADR-31 Phase 2 已落地 (LE-2): 结构化死亡章号。
   * 生产端 (chapter-ingest.ts applyCharacterStateChangesToStore) 在死亡事件发生时写入
   * deathChapter=chapterNumber。Additive optional — 引擎先读 deathChapter?
   * (undefined 回退 status 自由文本正则匹配)。
   */
  deathChapter?: number
  /**
   * ADR-31 Phase 4 已落地: 角色最后出现章号 (chapter-ingest.ts applyCharacterStateChangesToStore
   * 结构化写入, 不再依赖 fold 反推)。Additive optional — 引擎 detectAbsentCharacter 先读此字段
   * (undefined 回退 lastUpdatedChapter, 守 NFR-compat-001/ADR-31)。
   */
  lastSeenChapter?: number
  /**
   * Wave A additive: 按章号存储的完整一致角色状态快照（键为章号字符串），
   * 供 `asOfChapter` 严格时间切片回读，杜绝跨章字段混拼与未来态污染。
   */
  chapterSnapshots?: Record<string, import("./character-state-slice").CharacterStateChapterSnapshot>
  /** #201.12 additive：当 chapterSnapshots 超过滑动窗口并裁剪中段章节时置 true，供 asOfChapter 检测截断区间。 */
  snapshotWindowTruncated?: boolean
  /** #201.12 additive：显式主角标记（优先于数组下标 0 钉住，防 400 人 cap 驱逐）。 */
  isProtagonist?: boolean
  /** #201.12 additive：角色权重（越大越优先保留）。 */
  roleWeight?: number
  /** #201.12 additive：出场频次统计（用于无显式 isProtagonist 时的主角/核心配角识别）。 */
  appearanceCount?: number
}

// A19 机械层情绪维度: valence(效价 -1消极~1积极) / arousal(唤醒 -1平静~1激动) /
// dominance(支配 -1屈从~1掌控)。三轴均为 -1.0~1.0, 由确定性算术计算非 LLM 推断。
export interface EmotionState {
  valence: number
  arousal: number
  dominance: number
}

// EmotionLedgerEntry: 每角色一条, netValue 是当前情绪净值 (机械层计算),
// history 累积每章 delta 供 Circuit Breaker 判定情绪债务。
export interface EmotionHistoryEntry {
  chapter: number
  delta: number
  reason: string
}

export interface EmotionLedgerEntry {
  characterName: string
  netValue: number
  valence: number
  arousal: number
  dominance: number
  lastUpdatedChapter: number
  history: EmotionHistoryEntry[]
}

export interface EmotionLedgerStore {
  entries: EmotionLedgerEntry[]
  lastUpdated: string
}

export interface CharacterStateStore {
  characters: CharacterState[]
  lastUpdated: string
}

export function createEmptyCharacterStateStore(): CharacterStateStore {
  return { characters: [], lastUpdated: new Date().toISOString() }
}

function characterRecency(character: CharacterState): number {
  const seen = typeof character.lastSeenChapter === "number" && Number.isFinite(character.lastSeenChapter)
    ? character.lastSeenChapter
    : 0
  const updated = typeof character.lastUpdatedChapter === "number" && Number.isFinite(character.lastUpdatedChapter)
    ? character.lastUpdatedChapter
    : 0
  return Math.max(seen, updated)
}

function characterRichness(character: CharacterState): number {
  return (
    (character.equipment?.length ?? 0) +
    (character.abilities?.length ?? 0) +
    Object.keys(character.relationships ?? {}).length +
    (character.currentLocation?.trim() ? 1 : 0) +
    (character.status?.trim() ? 1 : 0) +
    (character.emotion ? 1 : 0) +
    (character.cultivation?.realm?.trim() ? 1 : 0)
  )
}

function isCharacterAlive(character: CharacterState): boolean {
  return character.isAlive === true || (character.isAlive !== false && character.deathChapter == null)
}

/** Issue #62：当角色明确标记 `isAlive === true` 时，自动清理残留幽灵 `deathChapter`。 */
export function sanitizeCharacterVitalConsistency(character: CharacterState): CharacterState {
  if (character.isAlive === true && character.deathChapter != null) {
    const { deathChapter: _removed, ...rest } = character
    return rest
  }
  return character
}

function characterAppearanceFrequency(character: CharacterState): number {
  const explicitCount =
    typeof character.appearanceCount === "number" && Number.isFinite(character.appearanceCount) && character.appearanceCount > 0
      ? character.appearanceCount
      : 0
  const snapshotCount = character.chapterSnapshots ? Object.keys(character.chapterSnapshots).length : 0
  return Math.max(explicitCount, snapshotCount)
}

function characterRoleWeight(character: CharacterState): number {
  return typeof character.roleWeight === "number" && Number.isFinite(character.roleWeight)
    ? character.roleWeight
    : 0
}

/**
 * 百章级角色留存策略（确定性纯函数，#201.12）：
 * - 优先依据显式 `isProtagonist`、角色权重 `roleWeight`、出场频次（`appearanceCount` / `chapterSnapshots`）
 *   以及 `source === "manual" | "mcp"` 钉住主角与核心角色，不再盲目假设数组下标 0 为主角；
 * - 若整批角色均无任何显式主角/权重/频次信号（旧版纯数组），向后兼容钉住索引 0；
 * - 其余名额按近期活跃度、信息丰富度与存活状态排序留存，最终恢复原相对顺序，不修改入参。
 */
export function retainCharacterStates(
  characters: readonly CharacterState[],
  cap: number,
): CharacterState[] {
  if (cap <= 0 || characters.length === 0) return []
  if (characters.length <= cap) return [...characters]

  const hasExplicitImportanceSignals = characters.some(
    (c) =>
      c.isProtagonist === true
      || characterRoleWeight(c) > 0
      || characterAppearanceFrequency(c) > 1,
  )

  if (!hasExplicitImportanceSignals) {
    if (cap === 1) return [characters[0]!]
    const ranked = characters.slice(1).map((character, offset) => ({
      index: offset + 1,
      recency: characterRecency(character),
      richness: characterRichness(character),
      alive: isCharacterAlive(character) ? 1 : 0,
    }))
    ranked.sort((a, b) => {
      if (b.recency !== a.recency) return b.recency - a.recency
      if (b.richness !== a.richness) return b.richness - a.richness
      if (b.alive !== a.alive) return b.alive - a.alive
      return b.index - a.index
    })
    const keptIndices = new Set<number>([0])
    const remainingSlots = cap - 1
    for (let i = 0; i < remainingSlots && i < ranked.length; i += 1) {
      keptIndices.add(ranked[i]!.index)
    }
    return characters.filter((_, index) => keptIndices.has(index))
  }

  const ranked = characters.map((character, index) => ({
    index,
    protagonist: character.isProtagonist === true ? 1 : 0,
    weight: characterRoleWeight(character),
    frequency: characterAppearanceFrequency(character),
    manualSource: character.source === "manual" || character.source === "mcp" ? 1 : 0,
    recency: characterRecency(character),
    richness: characterRichness(character),
    alive: isCharacterAlive(character) ? 1 : 0,
  }))
  ranked.sort((a, b) => {
    if (b.protagonist !== a.protagonist) return b.protagonist - a.protagonist
    if (b.weight !== a.weight) return b.weight - a.weight
    if (b.frequency !== a.frequency) return b.frequency - a.frequency
    if (b.manualSource !== a.manualSource) return b.manualSource - a.manualSource
    if (b.recency !== a.recency) return b.recency - a.recency
    if (b.richness !== a.richness) return b.richness - a.richness
    if (b.alive !== a.alive) return b.alive - a.alive
    return a.index - b.index
  })

  const keptIndices = new Set<number>()
  for (let i = 0; i < cap && i < ranked.length; i += 1) {
    keptIndices.add(ranked[i]!.index)
  }
  return characters.filter((_, index) => keptIndices.has(index))
}

// E-03 + Phase 3 Wave 3C: 统一经 createDomainContainerSliceStore 落盘至
// `.novel/characters-store.json` 的 `characterStates` 分片（旧 `.novel/character-states.json`
// 只读回退）。load 语义保留 ISS-20260712-010: missing/empty → empty store;
// non-empty corrupt JSON → throw。
const store = createDomainContainerSliceStore<CharacterStateStore>(
  "characterStates",
  createEmptyCharacterStateStore,
  {
    onCorrupt: "throw",
    compact: true,
    isMissingError: (err) => {
      const message = toErrorMessage(err)
      return /not found|ENOENT|does not exist|os error 2|系统找不到/i.test(message)
    },
    arrayFieldCaps: { characters: { cap: 400, retain: retainCharacterStates } },
  },
)

export async function saveCharacterStates(
  projectPath: string,
  storeData: CharacterStateStore,
): Promise<void> {
  const sanitized: CharacterStateStore = {
    ...storeData,
    characters: storeData.characters.map((c) =>
      compactCharacterChapterSnapshots(sanitizeCharacterVitalConsistency(c)),
    ),
  }
  await store.save(projectPath, sanitized)
}

export async function loadCharacterStates(
  projectPath: string,
): Promise<CharacterStateStore> {
  return store.load(projectPath)
}

export interface CompactCharacterStateSnapshotsOptions {
  maxSnapshotsPerCharacter?: number
  dryRun?: boolean
}

export interface CompactCharacterStateSnapshotsResult {
  compacted: boolean
  charactersChecked: number
  charactersCompacted: number
  snapshotsRemoved: number
  bytesBefore: number
  bytesAfter: number
}

/**
 * Issue #98：追溯压缩 `.novel/character-states.json`（单写者：本模块）。
 * 对所有角色强制收口 `chapterSnapshots` 至 `<= 12`（或指定上限）并重存为紧凑 JSON。
 */
export async function compactCharacterStateSnapshots(
  projectPath: string,
  opts?: CompactCharacterStateSnapshotsOptions,
): Promise<CompactCharacterStateSnapshotsResult> {
  const pp = normalizePath(projectPath)
  return withProjectLock(`character-states:${pp}`, async () => {
    const rawSlice = await readRawDomainSlice(projectPath, "characterStates")
    if (rawSlice.source === "missing" || !rawSlice.payload) {
      return {
        compacted: false,
        charactersChecked: 0,
        charactersCompacted: 0,
        snapshotsRemoved: 0,
        bytesBefore: 0,
        bytesAfter: 0,
      }
    }
    const raw = rawSlice.rawText
    const bytesBefore = new TextEncoder().encode(raw).length
    const loaded = await store.load(projectPath)
    const cap = Math.max(
      1,
      Math.floor(opts?.maxSnapshotsPerCharacter ?? MAX_RETAINED_CHARACTER_CHAPTER_SNAPSHOTS),
    )
    let charactersCompacted = 0
    let snapshotsRemoved = 0
    const nextCharacters = loaded.characters.map((character) => {
      const beforeCount = Object.keys(character.chapterSnapshots ?? {}).length
      const next = compactCharacterChapterSnapshots(sanitizeCharacterVitalConsistency(character), cap)
      const afterCount = Object.keys(next.chapterSnapshots ?? {}).length
      if (afterCount < beforeCount) {
        charactersCompacted += 1
        snapshotsRemoved += beforeCount - afterCount
      }
      return next
    })
    const nextStore: CharacterStateStore = { ...loaded, characters: nextCharacters }
    const nextSerialized = JSON.stringify(nextStore)
    const bytesAfter = new TextEncoder().encode(nextSerialized).length
    const needsWrite = rawSlice.source === "legacy" || snapshotsRemoved > 0 || raw.trim() !== nextSerialized
    if (needsWrite && !opts?.dryRun) {
      await store.save(projectPath, nextStore)
    }
    return {
      compacted: needsWrite,
      charactersChecked: loaded.characters.length,
      charactersCompacted,
      snapshotsRemoved,
      bytesBefore,
      bytesAfter: needsWrite ? bytesAfter : bytesBefore,
    }
  })
}

export function characterStatesToContextText(store: CharacterStateStore): string {
  if (store.characters.length === 0) return ""
  return store.characters
    .map((c) => {
      const system = c.cultivation?.system?.trim()
      const realm = c.cultivation?.realm?.trim()
      const stage = c.cultivation?.stage?.trim()
      const bottleneck = c.cultivation?.bottleneck?.trim()
      const powerNote = c.cultivation?.powerNote?.trim()
      const extras = [
        bottleneck ? `瓶颈：${bottleneck}` : "",
        powerNote ? `功法：${powerNote}` : "",
      ].filter(Boolean)
      const coreLabel = [system, realm].filter(Boolean).join("·")
      const stagePart = realm && stage ? `（${stage}）` : ""
      const extraPart = extras.length > 0 ? `［${extras.join("；")}］` : ""
      const cultivationSuffix =
        coreLabel || extraPart
          ? `，境界：${coreLabel || "未定"}${stagePart}${extraPart}`
          : ""
      return `- ${c.characterName}：位于${c.currentLocation}，状态：${c.status}${cultivationSuffix}，装备：${c.equipment.join("、") || "无"}，能力：${c.abilities.join("、") || "无"}`
    })
    .join("\n")
}

const CULTIVATION_GENRE_RE =
  /(?:修仙|仙侠|玄幻|奇幻|高武|武侠|修真|灵气复苏|洪荒|异能|御兽|魔法|序列|超凡|xianxia|xuanhuan|wuxia|cultivat|fantasy|litrpg|progression)/iu

/**
 * 按题材标签或已有角色修炼数据，判断是否默认展开「修炼进度」轨道（用户仍可在界面随时手动开关）。
 */
export function isCultivationGenre(
  genre?: string,
  characters?: readonly CharacterState[],
  genreLockPrimary?: string,
): boolean {
  if (characters?.some((c) => Boolean(c.cultivation?.realm?.trim() || (c.cultivation?.milestones?.length ?? 0) > 0))) {
    return true
  }
  const combined = `${genre ?? ""} ${genreLockPrimary ?? ""}`.trim()
  return combined.length > 0 && CULTIVATION_GENRE_RE.test(combined)
}

/**
 * 不可变地为角色追加一次境界突破里程碑，并同步最新境界与更新时间。
 */
export function recordCultivationBreakthrough(
  character: CharacterState,
  milestone: CultivationMilestone,
  updatedAt: string,
): CharacterState {
  const prev = character.cultivation
  const cleanRealm = milestone.realm.trim()
  const cleanStage = milestone.stage?.trim()
  const cleanNote = milestone.note?.trim()
  const nextEntry: CultivationMilestone = {
    chapter: Math.max(1, Math.floor(milestone.chapter)),
    realm: cleanRealm,
    ...(cleanStage ? { stage: cleanStage } : {}),
    ...(cleanNote ? { note: cleanNote } : {}),
  }
  const prevMilestones = prev?.milestones ?? []
  const merged = [...prevMilestones, nextEntry].sort((a, b) => a.chapter - b.chapter)
  const latest = merged[merged.length - 1] ?? nextEntry
  const { stage: prevStage, ...prevRest } = prev ?? {}
  const latestIsPreviousLatest =
    prevMilestones.length > 0 && latest === prevMilestones[prevMilestones.length - 1]
  const resolvedStage = latest.stage ?? (latestIsPreviousLatest ? prevStage : undefined)
  return {
    ...character,
    cultivation: {
      ...prevRest,
      realm: latest.realm,
      ...(resolvedStage ? { stage: resolvedStage } : {}),
      milestones: merged,
    },
    lastUpdatedChapter: Math.max(character.lastUpdatedChapter, nextEntry.chapter),
    lastUpdatedAt: updatedAt,
  }
}

// S-goal-storymoss-absorb/S2 (2026-10-17, StoryMoss beat_card cast 排除对位):
// 生死 cast 排除纯函数。Additive 新增, 零行为变更, 不被现有调用方引用。
// 口径: isAlive===false 或 deathChapter!=null 即已死, 从出场名单排除;
// 返回 {alive, excluded} 供续写 cast 注入消费。只报不改, 不参与门限。
export interface DeadCastSplitResult {
  alive: string[]
  excluded: string[]
}

export function excludeDeadFromCast(cast: readonly string[], store: CharacterStateStore): DeadCastSplitResult {
  const dead = new Set<string>()
  for (const c of store.characters) {
    if (c.isAlive === false || (c.isAlive !== true && c.deathChapter != null)) dead.add(c.characterName)
  }
  const alive: string[] = []
  const excluded: string[] = []
  for (const name of cast) {
    if (dead.has(name)) excluded.push(name)
    else alive.push(name)
  }
  return { alive, excluded }
}