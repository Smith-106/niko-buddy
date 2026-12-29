/**
 * ISS-20260712-ARCH-1 (Wave 1) SRP 拆分: 从 context-engine.ts 抽出派生 store
 * 文本读取群。5 个同形函数 (read*Text) 各 load 一个派生 store + toContextText
 * 渲染为 protected-tier context text, 失败降级空字符串 (向后兼容)。纯派生读取,
 * 零装配逻辑 — 装配仍归 context-engine.ts buildLoadContext / buildContextPackFromRawData。
 *
 * 抽出动机: context-engine.ts 1880 行承载 9 职责群 (装配/snapshot 加载/temporal
 * 缓存/章节大纲/派生 store 读取/实体选择/检索/字段构建/ContextGap), 派生 store
 * 读取是单一职责 (派生投影 → 文本) 宜独立文件。详见
 * .workflow/scratch/20260719-plan-arch1-context-engine-split/plan.md Wave 1。
 *
 * 守恒: 函数行为零变更 (纯物理移动 module-private → export, context-engine
 * 从本文件 import 调用)。load* + *ToContextText 依赖随移。PAT-G2: wiring.spec.ts
 * (a) Source-level 正则匹配目标同步改读本文件 (测实现位置非行为的反模式, 拆分
 * 时同步更新, 不引入新反模式)。
 */
import { loadEmotionalArcs, emotionalArcsToContextText, type EmotionalArcStore } from "../planning/emotional-arcs"
import { logger, toErrorMessage } from "@/lib/utils"
import { loadOutlineModel } from "../planning/outline-model-store"
import { flattenOutlineChapters } from "../planning/outline-model"
import { formatSceneBeatsForContext } from "../director/scene-beats"
import { loadSubplotBoard, subplotBoardToContextText } from "../planning/subplot-board"
import { loadResourceLedger, resourceLedgerToContextText, type ResourceEntry, type ResourceLedgerStore } from "../memory/resource-ledger"
import { sliceResourceLedgerAsOf } from "../memory/resource-ledger-slice"
import { loadEmotionLedger, emotionLedgerToContextText } from "../planning/emotion-ledger"
import { loadAuraEvolution, auraEvolutionToContextText } from "../character/aura-evolution"
import { loadCognitionState, cognitionToContextText, type CognitionState } from "../character/character-cognition"
import type { ChapterSnapshot } from "../chapter/chapter-ingest"
import type { ContextLoadContext } from "./context-data-source"

export interface ContextProjectionReadOptions {
  beforeChapter?: number
  recordGap?: ContextLoadContext["recordGap"]
  /** 可选：项目实际已提交章节号集合（存在跳号/序章时按真实已提交章集合校验历史缺口，#163.2）。 */
  committedChapterNumbers?: ReadonlySet<number>
  preloadedSnapshots?:
    | readonly ChapterSnapshot[]
    | Promise<readonly ChapterSnapshot[]>
    | (() => Promise<readonly ChapterSnapshot[]>)
}

function isBeforeChapter(chapter: number, beforeChapter: number): boolean {
  return Number.isInteger(chapter) && chapter > 0 && chapter < beforeChapter
}

function recordUnavailable(options: ContextProjectionReadOptions | undefined, ref: string): void {
  options?.recordGap?.(ref, "temporal_history_unavailable")
}

/**
 * Issue #97：为派生时点存储 gap 提供可执行的修复建议，供 `context.prepare_write` 诊断输出消费。
 */
export function getDerivedStoreGapRepairHint(ref: string, reason?: string): string | undefined {
  if (reason !== "temporal_history_unavailable") return undefined
  if (ref === "resourceLedger") {
    return "资源账本时点历史不完整（resourceLedger: temporal_history_unavailable）：请检查前置章节快照的 itemDetails.holder 与 .novel/resource-ledger.json 的 acquiredChapter / transferHistory，必要时补齐章节快照或运行重建投影（rebuild_projections）。"
  }
  if (ref === "auraEvolution") {
    return "角色画像漂移历史缺少目标章前的有效记录（auraEvolution: temporal_history_unavailable）：如项目已启用画像演进，请确认记录中的 chapter 为小于目标章的正整数。"
  }
  if (ref === "emotionLedger") {
    return "情绪账本缺少目标章前的完整时点条目（emotionLedger: temporal_history_unavailable）：请检查 .novel/emotion-ledger.json 的 lastUpdatedChapter 与 history 章号一致性。"
  }
  return undefined
}

function invalidBeforeChapter(options: ContextProjectionReadOptions | undefined, ref: string): boolean {
  const chapter = options?.beforeChapter
  if (chapter === undefined || (Number.isInteger(chapter) && chapter > 0)) return false
  recordUnavailable(options, ref)
  return true
}

const SUBPLOT_CHAPTER_ARABIC_RE = /第\s*(\d+)\s*[章回]|\b(?:chapter|ch\.?)\s*[-_:#]?\s*(\d+)\b/gi
const SUBPLOT_CHAPTER_CHINESE_RE = /第\s*([零〇一二两三四五六七八九十百千万]+)\s*[章回]/g

const CN_CHAPTER_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

const CN_CHAPTER_UNITS: Record<string, number> = {
  十: 10,
  百: 100,
  千: 1000,
}

/** 将中文数字章号安全解析为非负整数；无法解析或越长返回 null（上层按 fail-closed 拦截）。 */
function parseChineseChapterNumber(raw: string): number | null {
  const s = raw.trim()
  if (!s || s.length > 16) return null
  if (!/[十百千万]/.test(s)) {
    let total = 0
    for (const ch of s) {
      const digit = CN_CHAPTER_DIGITS[ch]
      if (digit === undefined) return null
      total = total * 10 + digit
    }
    return Number.isSafeInteger(total) ? total : null
  }
  let total = 0
  let section = 0
  let currentNum = 0
  let hasCurrentNum = false
  for (const ch of s) {
    if (ch in CN_CHAPTER_DIGITS) {
      const digit = CN_CHAPTER_DIGITS[ch]!
      if (digit === 0) {
        currentNum = 0
        hasCurrentNum = false
      } else {
        currentNum = hasCurrentNum ? currentNum * 10 + digit : digit
        hasCurrentNum = true
      }
    } else if (ch in CN_CHAPTER_UNITS) {
      const unit = CN_CHAPTER_UNITS[ch]!
      const factor = hasCurrentNum ? currentNum : 1
      section += factor * unit
      currentNum = 0
      hasCurrentNum = false
    } else if (ch === "万") {
      const sectionVal = section + (hasCurrentNum ? currentNum : 0)
      total += (sectionVal === 0 ? 1 : sectionVal) * 10_000
      section = 0
      currentNum = 0
      hasCurrentNum = false
    } else {
      return null
    }
  }
  const result = total + section + (hasCurrentNum ? currentNum : 0)
  return Number.isSafeInteger(result) ? result : null
}

function textHasFutureChapterReference(text: string | undefined, beforeChapter: number): boolean {
  if (typeof text !== "string" || text.length === 0) return false
  SUBPLOT_CHAPTER_ARABIC_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SUBPLOT_CHAPTER_ARABIC_RE.exec(text)) !== null) {
    const rawNum = match[1] ?? match[2]
    const chapter = Number(rawNum)
    if (!Number.isInteger(chapter) || chapter <= 0 || chapter >= beforeChapter) {
      return true
    }
  }
  SUBPLOT_CHAPTER_CHINESE_RE.lastIndex = 0
  while ((match = SUBPLOT_CHAPTER_CHINESE_RE.exec(text)) !== null) {
    const chapter = parseChineseChapterNumber(match[1] ?? "")
    if (chapter === null || !Number.isInteger(chapter) || chapter <= 0 || chapter >= beforeChapter) {
      return true
    }
  }
  return false
}

/** 检测支线标题、摘要或进度日志是否包含目标章及之后（或无效章号，含中文数字）的章号引用，防止未来进度外泄。 */
function hasFutureChapterReference(
  title: string | undefined,
  summary: string | undefined,
  progress: readonly string[] | undefined,
  beforeChapter: number,
): boolean {
  if (textHasFutureChapterReference(title, beforeChapter)) return true
  if (textHasFutureChapterReference(summary, beforeChapter)) return true
  if (!Array.isArray(progress)) return false
  for (const entry of progress) {
    if (textHasFutureChapterReference(entry, beforeChapter)) return true
  }
  return false
}

async function resolveValidMemorySnapshots(
  projectPath: string,
  preloadedSnapshots?: ContextProjectionReadOptions["preloadedSnapshots"],
): Promise<readonly ChapterSnapshot[]> {
  if (preloadedSnapshots !== undefined) {
    if (typeof preloadedSnapshots === "function") {
      return await preloadedSnapshots()
    }
    return await preloadedSnapshots
  }
  const { loadValidMemorySnapshots } = await import("../chapter/chapter-ingest-history")
  return await loadValidMemorySnapshots(projectPath)
}

/** 仅初始化既有注册表并读取当前快照；不调用 load/save/rebuild/self-heal hook。 */
async function foldBeforeChapter(
  projectPath: string,
  projection: "emotional_arc" | "resource_ledger" | "cognition",
  beforeChapter: number,
  preloadedSnapshots?: ContextProjectionReadOptions["preloadedSnapshots"],
): Promise<{ snapshots: ChapterSnapshot[]; loadedSnapshots: readonly ChapterSnapshot[]; view: unknown }> {
  // 动态初始化避免 history → context-engine 的反向 import 在模块求值时成环。
  await import("../chapter/chapter-ingest")
  const { PROJECTION_REGISTRY } = await import("../projection-status-ledger")
  const loaded = await resolveValidMemorySnapshots(projectPath, preloadedSnapshots)
  const snapshots = loaded
    .filter((snapshot) => isBeforeChapter(snapshot.chapterNumber, beforeChapter)
      && (projection !== "cognition" || (snapshot.sourceType !== "outline" && snapshot.isHistorical !== true)))
  const fold = PROJECTION_REGISTRY[projection]?.foldFromSnapshot
  return { snapshots, loadedSnapshots: loaded, view: fold?.(snapshots, { now: "" }) }
}

/**
 * #163.2：按真实已提交章号集合判断章前快照缺口，替代原先死板的 `snapshots.length < beforeChapter - 1`
 * （消除存在序章或任意跳号时从第 3 章到第 450 章永久误报 `temporal_history_unavailable`）。
 */
function hasPriorSnapshotCoverageGap(
  snapshots: readonly ChapterSnapshot[],
  loadedSnapshots: readonly ChapterSnapshot[],
  beforeChapter: number,
  committedChapterNumbers?: ReadonlySet<number>,
): boolean {
  if (beforeChapter <= 1) return false
  const coveredChapters = new Set(snapshots.map((s) => s.chapterNumber))
  if (committedChapterNumbers !== undefined) {
    for (const ch of committedChapterNumbers) {
      if (isBeforeChapter(ch, beforeChapter) && !coveredChapters.has(ch)) {
        return true
      }
    }
    return false
  }
  if (coveredChapters.size === 0) return true
  for (const snap of loadedSnapshots) {
    if (isBeforeChapter(snap.chapterNumber, beforeChapter) && !coveredChapters.has(snap.chapterNumber)) {
      return true
    }
  }
  return !coveredChapters.has(beforeChapter - 1)
}

function isManualOrMcpSource(source: unknown): boolean {
  return source === "manual" || source === "mcp"
}

function isCognitionState(value: unknown): value is CognitionState {
  return value !== null && typeof value === "object"
    && "characters" in value && Array.isArray(value.characters)
    && value.characters.every((character: unknown) => character !== null && typeof character === "object"
      && "character" in character && typeof character.character === "string"
      && "knows" in character && Array.isArray(character.knows)
      && character.knows.every((fact: unknown) => typeof fact === "string")
      && "doesNotKnow" in character && Array.isArray(character.doesNotKnow)
      && character.doesNotKnow.every((fact: unknown) => typeof fact === "string"))
    && "readerKnows" in value && Array.isArray(value.readerKnows)
    && value.readerKnows.every((fact: unknown) => typeof fact === "string")
    && "lastUpdatedChapter" in value && typeof value.lastUpdatedChapter === "number"
    && Number.isInteger(value.lastUpdatedChapter) && value.lastUpdatedChapter >= 0
}

function hasCognitionFacts(state: CognitionState): boolean {
  return state.readerKnows.length > 0
    || state.characters.some((character) => character.knows.length > 0 || character.doesNotKnow.length > 0)
}

function isEmotionalArcStore(value: unknown): value is EmotionalArcStore {
  return value !== null && typeof value === "object"
    && "lastUpdated" in value && typeof value.lastUpdated === "string"
    && "beats" in value && Array.isArray(value.beats)
    && value.beats.every((beat: unknown) => beat !== null && typeof beat === "object"
      && "character" in beat && typeof beat.character === "string"
      && "chapterNumber" in beat && typeof beat.chapterNumber === "number"
      && "emotion" in beat && typeof beat.emotion === "string"
      && "intensity" in beat && typeof beat.intensity === "number"
      && "trigger" in beat && typeof beat.trigger === "string"
      && "notes" in beat && typeof beat.notes === "string")
}

function isResourceLedgerStore(value: unknown): value is ResourceLedgerStore {
  return value !== null && typeof value === "object"
    && "lastUpdated" in value && typeof value.lastUpdated === "string"
    && "entries" in value && Array.isArray(value.entries)
    && value.entries.every((entry: unknown) => entry !== null && typeof entry === "object"
      && "item" in entry && typeof entry.item === "string"
      && "currentHolder" in entry && typeof entry.currentHolder === "string"
      && "acquiredChapter" in entry && typeof entry.acquiredChapter === "number"
      && "transferHistory" in entry && Array.isArray(entry.transferHistory)
      && entry.transferHistory.every((transfer: unknown) => transfer !== null && typeof transfer === "object"
        && "fromChapter" in transfer && typeof transfer.fromChapter === "number"
        && "fromHolder" in transfer && typeof transfer.fromHolder === "string"
        && "toHolder" in transfer && typeof transfer.toHolder === "string"))
}

/** 无快照时仅使用带获得章号、连续且与尾部持有者一致的既有转手链。 */
function resourceEntryBeforeChapter(entry: ResourceEntry, beforeChapter: number): ResourceEntry | null {
  const history = entry.transferHistory
  if (history.length === 0) return null
  for (let index = 0; index < history.length; index += 1) {
    const transfer = history[index]
    if (!Number.isInteger(transfer.fromChapter) || transfer.fromChapter < entry.acquiredChapter) return null
    if (index > 0) {
      const previous = history[index - 1]
      if (transfer.fromChapter < previous.fromChapter || transfer.fromHolder !== previous.toHolder) return null
    }
  }
  if (history[history.length - 1].toHolder !== entry.currentHolder) return null
  const retained = history.filter((transfer) => isBeforeChapter(transfer.fromChapter, beforeChapter))
  // 首次获得也在未来时，空 fromHolder 不构成章前无主的证据。
  if (retained.length === 0 && !history[0].fromHolder) return null
  return {
    ...entry,
    currentHolder: retained.length > 0 ? retained[retained.length - 1].toHolder : history[0].fromHolder,
    transferHistory: retained,
  }
}

/** 按章前快照纯重放认知；最新聚合与无时点 seed 不作为历史回填。 */
export async function readCognitionStatesText(pp: string, options?: ContextProjectionReadOptions): Promise<string> {
  if (invalidBeforeChapter(options, "cognitionText")) return ""
  try {
    const state = await loadCognitionState(pp)
    const beforeChapter = options?.beforeChapter
    if (beforeChapter === undefined) return state ? cognitionToContextText(state) : ""
    // live 的更新章可以晚于目标章；仅校验核心形状，不把正常晚章聚合判坏。
    if (state !== null && !isCognitionState(state)) throw new Error("Invalid cognition live state")
    const { snapshots, loadedSnapshots, view } = await foldBeforeChapter(pp, "cognition", beforeChapter, options?.preloadedSnapshots)
    if (view === undefined) {
      recordUnavailable(options, "cognitionText")
      return ""
    }
    if (!isCognitionState(view) || view.lastUpdatedChapter >= beforeChapter) throw new Error("Invalid cognition fold result")
    if (
      hasPriorSnapshotCoverageGap(snapshots, loadedSnapshots, beforeChapter, options?.committedChapterNumbers)
      || (!hasCognitionFacts(view) && state !== null && hasCognitionFacts(state))
    ) {
      recordUnavailable(options, "cognitionText")
    }
    return cognitionToContextText(view)
  } catch {
    options?.recordGap?.("cognitionText", "datasource_error")
  }
  return ""
}

/**
 * R4 (S4 / ANL-013): load the emotional-arcs projection store and render its
 * protected-tier context text. Returns "" when the store is empty or absent
 * (backward compatible — no arcs recorded = no injection). Failures are
 * swallowed (non-fatal) to match the readCognitionStates contract; the
 * projection's own commit/fail status is tracked by the
 * ProjectionStatusLedger, not here.
 */
function mergeEmotionalArcBeatsWithManualOverlay(
  replayedBeats: readonly EmotionalArcStore["beats"][number][],
  manualOverlayBeats: readonly EmotionalArcStore["beats"][number][],
): EmotionalArcStore["beats"] {
  const merged = [...replayedBeats]
  const existingKeys = new Set(merged.map((b) => `${b.character}\0${b.chapterNumber}\0${b.emotion}`))
  for (const beat of manualOverlayBeats) {
    const key = `${beat.character}\0${beat.chapterNumber}\0${beat.emotion}`
    if (!existingKeys.has(key)) {
      existingKeys.add(key)
      merged.push(beat)
    }
  }
  merged.sort((a, b) => a.chapterNumber - b.chapterNumber)
  return merged
}

function buildTemporalEmotionalArcView(
  store: EmotionalArcStore,
  view: unknown,
  snapshots: readonly ChapterSnapshot[],
  loadedSnapshots: readonly ChapterSnapshot[],
  beforeChapter: number,
  committedChapterNumbers?: ReadonlySet<number>,
): { temporalStore: EmotionalArcStore; unavailable: boolean } {
  const priorLiveBeats = store.beats.filter((beat) => isBeforeChapter(beat.chapterNumber, beforeChapter))
  const manualOverlayBeats = priorLiveBeats.filter((beat) => isManualOrMcpSource(beat.source))
  const nonManualPriorLiveBeats = priorLiveBeats.filter((beat) => !isManualOrMcpSource(beat.source))

  const hasReplayOrManual = isEmotionalArcStore(view) && (view.beats.length > 0 || manualOverlayBeats.length > 0)
  // #163.2：将章前 manual/mcp 人工情绪节拍合入快照时点重放视图，防止静默丢失。
  const temporalStore: EmotionalArcStore = hasReplayOrManual
    ? { ...view, beats: mergeEmotionalArcBeatsWithManualOverlay(view.beats, manualOverlayBeats) }
    : { ...store, beats: priorLiveBeats }

  const names = new Set(temporalStore.beats.map((beat) => beat.character))
  const hasCoverageGap = hasPriorSnapshotCoverageGap(snapshots, loadedSnapshots, beforeChapter, committedChapterNumbers)
  const replayMissedNonManualLive =
    isEmotionalArcStore(view) && view.beats.length === 0 && nonManualPriorLiveBeats.length > 0
  const hasUncoveredLiveBeat = store.beats.some(
    (beat) =>
      !Number.isInteger(beat.chapterNumber)
      || beat.chapterNumber <= 0
      || (!isManualOrMcpSource(beat.source) && isBeforeChapter(beat.chapterNumber, beforeChapter) && !names.has(beat.character))
      || (beat.chapterNumber >= beforeChapter && !names.has(beat.character)),
  )
  const unavailable =
    view === undefined
    || (hasCoverageGap && manualOverlayBeats.length === 0)
    || temporalStore.beats.length === 0
    || replayMissedNonManualLive
    || hasUncoveredLiveBeat
  return { temporalStore, unavailable }
}

export async function readEmotionalArcsText(pp: string, options?: ContextProjectionReadOptions): Promise<string> {
  if (invalidBeforeChapter(options, "emotionalArcs")) return ""
  try {
    const store = await loadEmotionalArcs(pp)
    const beforeChapter = options?.beforeChapter
    if (beforeChapter !== undefined) {
      const { snapshots, loadedSnapshots, view } = await foldBeforeChapter(pp, "emotional_arc", beforeChapter, options?.preloadedSnapshots)
      if (view !== undefined && !isEmotionalArcStore(view)) throw new Error("Invalid emotional_arc fold result")
      const { temporalStore, unavailable } = buildTemporalEmotionalArcView(
        store,
        view,
        snapshots,
        loadedSnapshots,
        beforeChapter,
        options?.committedChapterNumbers,
      )
      if (unavailable) recordUnavailable(options, "emotionalArcs")
      return emotionalArcsToContextText(temporalStore)
    }
    return emotionalArcsToContextText(store)
  } catch {
    if (options?.beforeChapter !== undefined) options.recordGap?.("emotionalArcs", "datasource_error")
    logger.warn("context-derived-stores", "silent-degrade: 降级返回空值（吞错已标记）", { line: 35 })
  }
  return ""
}

/**
 * MAINT-002 (TASK-008): read subplot-board store and render as protected-tier
 * context text. Returns "" when the store is empty/absent (backward
 * compatible). Failures swallowed (non-fatal) — same contract as
 * readEmotionalArcsText.
 */
export async function readSubplotBoardText(pp: string, options?: ContextProjectionReadOptions): Promise<string> {
  if (invalidBeforeChapter(options, "subplotBoard")) return ""
  try {
    const store = await loadSubplotBoard(pp)
    const beforeChapter = options?.beforeChapter
    if (beforeChapter !== undefined) {
      if (!Array.isArray(store?.items)) throw new Error("Invalid subplot board store")
      // fail-closed：仅放行章前已开启、未解决/未废弃、明确具备 lastSeenChapter < beforeChapter
      // 且标题/摘要/进度均不含目标章及之后（含中文数字）章号引用的支线；
      // 缺失 lastSeenChapter 或存在任何被过滤条目时诚实记录 temporal_history_unavailable 缺口。
      const filtered = store.items.filter((s) =>
        s !== null
        && typeof s === "object"
        && s.status !== "resolved"
        && !s.abandoned
        && isBeforeChapter(s.startChapter, beforeChapter)
        && s.resolvedChapter === undefined
        && s.lastSeenChapter !== undefined
        && isBeforeChapter(s.lastSeenChapter, beforeChapter)
        && !hasFutureChapterReference(s.title, s.summary, s.progress, beforeChapter),
      )
      if (filtered.length === 0 || filtered.length < store.items.length) {
        recordUnavailable(options, "subplotBoard")
      }
      return filtered.length > 0 ? subplotBoardToContextText({ ...store, items: filtered }) : ""
    }
    return subplotBoardToContextText(store)
  } catch {
    if (options?.beforeChapter !== undefined) options.recordGap?.("subplotBoard", "datasource_error")
    logger.warn("context-derived-stores", "silent-degrade: 降级返回空值（吞错已标记）", { line: 49 })
  }
  return ""
}

function dedupeResourceStore(store: ResourceLedgerStore): ResourceLedgerStore {
  if (!Array.isArray(store?.entries)) return store
  return sliceResourceLedgerAsOf(store, undefined, { dedupeCanonical: true }).store
}

function buildFallbackResourceSlice(
  store: ResourceLedgerStore,
  beforeChapter: number,
): { temporalStore: ResourceLedgerStore; unavailable: boolean } {
  // 不能仅过滤 history 后沿用 currentHolder；先认证链再恢复章前持有者。
  const entries: ResourceEntry[] = []
  for (const entry of store.entries) {
    if (!isBeforeChapter(entry.acquiredChapter, beforeChapter)) continue
    const temporalEntry = resourceEntryBeforeChapter(entry, beforeChapter)
    if (temporalEntry) entries.push(temporalEntry)
  }
  const temporalStore = entries.length > 0
    ? sliceResourceLedgerAsOf({ ...store, entries }, Math.max(0, beforeChapter - 1), {
      dedupeCanonical: true,
    }).store
    : { ...store, entries }
  return { temporalStore, unavailable: true }
}

/**
 * MAINT-002 (TASK-008): read resource-ledger store and render as
 * protected-tier context text. Returns "" when the store is empty/absent
 * (backward compatible). Failures swallowed (non-fatal) — same contract as
 * readEmotionalArcsText.
 */
function collectManualResourceEntriesBeforeChapter(
  store: ResourceLedgerStore,
  beforeChapter: number,
): ResourceEntry[] {
  return store.entries
    .filter((entry) => isManualOrMcpSource(entry.source) && isBeforeChapter(entry.acquiredChapter, beforeChapter))
    .map((entry) => {
      if (entry.transferHistory.length === 0) return entry
      return resourceEntryBeforeChapter(entry, beforeChapter) ?? {
        ...entry,
        transferHistory: entry.transferHistory.filter((t) => isBeforeChapter(t.fromChapter, beforeChapter)),
      }
    })
}

function collectLatestSnapshotItemHolders(snapshots: readonly ChapterSnapshot[]): Map<string, string> {
  const latestHolders = new Map<string, string>()
  for (const snapshot of snapshots) {
    for (const [item, detail] of Object.entries(snapshot.itemDetails ?? {})) {
      if (typeof detail?.holder === "string") latestHolders.set(item, detail.holder.trim())
    }
  }
  return latestHolders
}

function buildTemporalResourceLedgerView(
  store: ResourceLedgerStore,
  view: unknown,
  snapshots: readonly ChapterSnapshot[],
  loadedSnapshots: readonly ChapterSnapshot[],
  beforeChapter: number,
  committedChapterNumbers?: ReadonlySet<number>,
): { temporalStore: ResourceLedgerStore; unavailable: boolean } {
  const manualOverlayEntries = collectManualResourceEntriesBeforeChapter(store, beforeChapter)
  const hasCoverageGap = hasPriorSnapshotCoverageGap(snapshots, loadedSnapshots, beforeChapter, committedChapterNumbers)
  let unavailable =
    view === undefined
    || (hasCoverageGap && manualOverlayEntries.length === 0)
    || store.entries.some((entry) => !Number.isInteger(entry.acquiredChapter) || entry.acquiredChapter <= 0)

  if (!isResourceLedgerStore(view) || (view.entries.length === 0 && manualOverlayEntries.length === 0)) {
    const fallback = buildFallbackResourceSlice(store, beforeChapter)
    return { temporalStore: fallback.temporalStore, unavailable: unavailable || fallback.unavailable }
  }

  const latestHolders = collectLatestSnapshotItemHolders(snapshots)
  const replayedEntries = view.entries.filter((entry) => {
    // 既有 fold 不处理空 holder 清除；不能继续把旧持有者或猜出的无主态注入。
    if (!entry.currentHolder || latestHolders.get(entry.item) === "") {
      unavailable = true
      return false
    }
    return true
  })
  // #163.2：将章前 manual/mcp 人工台账条目标注合入时点重放视图（人工条目优先于同物品快照推断）。
  const manualItemSet = new Set(manualOverlayEntries.map((entry) => entry.item))
  const combinedEntries = [
    ...replayedEntries.filter((entry) => !manualItemSet.has(entry.item)),
    ...manualOverlayEntries,
  ]
  const items = new Set(combinedEntries.map((entry) => entry.item))
  if (store.entries.some((entry) => isBeforeChapter(entry.acquiredChapter, beforeChapter) && !items.has(entry.item))) {
    unavailable = true
  }
  const temporalStore = sliceResourceLedgerAsOf({ ...view, entries: combinedEntries }, Math.max(0, beforeChapter - 1), {
    dedupeCanonical: true,
  }).store
  return { temporalStore, unavailable: unavailable || temporalStore.entries.length === 0 }
}

export async function readResourceLedgerText(pp: string, options?: ContextProjectionReadOptions): Promise<string> {
  if (invalidBeforeChapter(options, "resourceLedger")) return ""
  try {
    const store = await loadResourceLedger(pp)
    const beforeChapter = options?.beforeChapter
    if (beforeChapter !== undefined) {
      const { snapshots, loadedSnapshots, view } = await foldBeforeChapter(pp, "resource_ledger", beforeChapter, options?.preloadedSnapshots)
      if (view !== undefined && !isResourceLedgerStore(view)) throw new Error("Invalid resource_ledger fold result")
      const { temporalStore, unavailable } = buildTemporalResourceLedgerView(
        store,
        view,
        snapshots,
        loadedSnapshots,
        beforeChapter,
        options?.committedChapterNumbers,
      )
      if (unavailable) recordUnavailable(options, "resourceLedger")
      return resourceLedgerToContextText(temporalStore)
    }
    return resourceLedgerToContextText(dedupeResourceStore(store))
  } catch {
    if (options?.beforeChapter !== undefined) options.recordGap?.("resourceLedger", "datasource_error")
    logger.warn("context-derived-stores", "silent-degrade: 降级返回空值（吞错已标记）", { line: 63 })
  }
  return ""
}

/**
 * A19 emotion-ledger pilot: read emotion-ledger store and render as
 * protected-tier context text (top-N emotional-debt characters). Returns ""
 * when the store is empty/absent (backward compatible). Failures swallowed
 * (non-fatal) — same contract as readEmotionalArcsText. 机械层零 LLM: netValue
 * 与 history delta 由确定性算术产出，LLM 只读文本化结果作生成约束不参与推断。
 */
export async function readEmotionLedgerText(pp: string, options?: ContextProjectionReadOptions): Promise<string> {
  if (invalidBeforeChapter(options, "emotionLedger")) return ""
  try {
    const store = await loadEmotionLedger(pp)
    const beforeChapter = options?.beforeChapter
    if (beforeChapter !== undefined) {
      // 标量 delta 丢失轴分量与 clamp 前值，只能使用时点可信的完整 entry。
      const entries = store.entries.filter((entry) =>
        isBeforeChapter(entry.lastUpdatedChapter, beforeChapter)
        && entry.history.every((event) => isBeforeChapter(event.chapter, beforeChapter) && event.chapter <= entry.lastUpdatedChapter),
      )
      if (entries.length === 0 || entries.length < store.entries.length) recordUnavailable(options, "emotionLedger")
      return emotionLedgerToContextText({ ...store, entries })
    }
    return emotionLedgerToContextText(store)
  } catch {
    if (options?.beforeChapter !== undefined) options.recordGap?.("emotionLedger", "datasource_error")
    logger.warn("context-derived-stores", "silent-degrade: 降级返回空值（吞错已标记）", { line: 78 })
  }
  return ""
}

/**
 * A19 借鉴点 #3 (PLN-20260716-p14-aura-evolution): P14 画像漂移历史注入为
 * protected-tier canon — 机械层零 LLM 字段 diff 产出的画像变化记录文本化结果，
 * LLM 只读不推断 (语义风格漂移交 LLM 审查, 非本层)。与 emotional-arcs/emotion-ledger
 * 互补 (弧线 beat / 情绪债务 / 画像字段变化 三者不重叠)。空 store 渲染 '' (向后兼容 —
 * 写入端未接入时不注入, 与 emotion-ledger pilot 同款先读端后写入端)。
 * currentChapter 未知时传 0 (time-decay 退化为全保留权重 1, 仍输出历史)。
 */
export async function readAuraEvolutionText(pp: string, options?: ContextProjectionReadOptions): Promise<string> {
  if (invalidBeforeChapter(options, "auraEvolution")) return ""
  try {
    const store = await loadAuraEvolution(pp)
    const rawNames = Object.keys(store.entries)
    // Issue #97：`.novel/aura-evolution.json` 尚未初始化（文件缺失或无任何角色漂移记录）属于可选空库，
    // 直接静默返回空串，避免在每次 context_prepare_write 时误报 auraEvolution 历史缺失。
    if (rawNames.length === 0) return ""
    const beforeChapter = options?.beforeChapter
    const temporalStore = beforeChapter === undefined ? store : {
      ...store,
      entries: Object.fromEntries(Object.entries(store.entries)
        .map(([name, history]) => [name, history.filter((entry) => isBeforeChapter(entry.chapter, beforeChapter))] as const)),
    }
    const names = Object.keys(temporalStore.entries)
    if (beforeChapter !== undefined && names.some((name) =>
      temporalStore.entries[name].length === 0
      || store.entries[name].some((entry) => !Number.isInteger(entry.chapter) || entry.chapter <= 0),
    )) recordUnavailable(options, "auraEvolution")
    return names
      .map((n) => auraEvolutionToContextText(temporalStore, n, beforeChapter ?? 0))
      .filter((t) => t.length > 0)
      .join("\n")
  } catch {
    if (options?.beforeChapter !== undefined) options.recordGap?.("auraEvolution", "datasource_error")
    logger.warn("context-derived-stores", "silent-degrade: 降级返回空值（吞错已标记）", { line: 99 })
  }
  return ""
}

/**
 * 读取指定章节在 `.novel/outline-model.json` 中编排的 6 要素场景细纲，
 * 无细纲或加载异常时降级返回空字符串（零副作用）。
 */
export async function readChapterSceneBeatsText(
  projectPath: string,
  chapterNumber: number,
): Promise<string> {
  try {
    const loaded = await loadOutlineModel(projectPath)
    if (!loaded?.model) return ""
    const target = flattenOutlineChapters(loaded.model).find((ch) => ch.chapter === chapterNumber)
    if (!target?.sceneBeats || target.sceneBeats.length === 0) return ""
    return formatSceneBeatsForContext(chapterNumber, target.title, target.sceneBeats)
  } catch (err) {
    logger.warn("context-derived-stores", "loadOutlineModel fallback empty in readChapterSceneBeatsText", {
      chapterNumber,
      error: toErrorMessage(err),
    })
    return ""
  }
}

export interface DerivedStoreRelevanceFoldResult {
  activeText: string
  foldedBackgroundText: string
  activeLineCount: number
  foldedLineCount: number
}

const RETIRED_DERIVED_LINE_RE =
  /(?:已完结|已回收|已废弃|已退场|已故|已阵亡|已销毁|无主|\[resolved\]|\[abandoned\])/i

function isDerivedLineRelevant(line: string, keywords: readonly string[]): boolean {
  if (RETIRED_DERIVED_LINE_RE.test(line)) return false
  if (keywords.length === 0) return true
  const lower = line.toLowerCase()
  return keywords.some((kw) => lower.includes(kw))
}

/**
 * Issue #156.2：将派生存储文本按当前章关联实体/关键词切分为 L1 活跃行与 L2 折叠背景摘要。
 * - 已完结/已回收/已退场/无主条目以及与当前章登场实体无关的条目自动归入 L2 折叠区；
 * - 无关键词时仅将显式已完结/已退场行沉降到 L2，其余保持 L1，保证向后兼容。
 */
export function foldDerivedStoreTextByRelevance(
  text: string,
  options?: {
    keywords?: readonly string[]
    sectionLabel?: string
    maxFoldedPreviewItems?: number
  },
): DerivedStoreRelevanceFoldResult {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
  if (lines.length === 0) {
    return { activeText: "", foldedBackgroundText: "", activeLineCount: 0, foldedLineCount: 0 }
  }
  const keywords = (options?.keywords ?? [])
    .map((k) => k.trim().toLowerCase())
    .filter((k) => k.length >= 2)
  const activeLines: string[] = []
  const backgroundLines: string[] = []
  for (const line of lines) {
    if (isDerivedLineRelevant(line, keywords)) {
      activeLines.push(line)
    } else {
      backgroundLines.push(line)
    }
  }
  if (backgroundLines.length === 0) {
    return {
      activeText: activeLines.join("\n"),
      foldedBackgroundText: "",
      activeLineCount: activeLines.length,
      foldedLineCount: 0,
    }
  }
  const previewLimit = Math.max(1, options?.maxFoldedPreviewItems ?? 4)
  const preview = backgroundLines
    .slice(0, previewLimit)
    .map((line) => line.replace(/^[-*•]\s*/, "").slice(0, 36))
    .join("；")
  const label = options?.sectionLabel ?? "派生账本"
  const suffix = backgroundLines.length > previewLimit ? " 等" : ""
  const foldedBackgroundText = `[L2 折叠摘要·${label}] ${backgroundLines.length} 条非本场/已结条目已折叠：${preview}${suffix}`
  return {
    activeText: activeLines.join("\n"),
    foldedBackgroundText,
    activeLineCount: activeLines.length,
    foldedLineCount: backgroundLines.length,
  }
}
