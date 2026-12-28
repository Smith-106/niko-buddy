import { createAtomicJsonStore } from "../projection-store"
import type { EmotionLedgerEntry } from "../character/character-state"

/** 唯一权威情绪存储文件名（Epic #100 Tier 2.4：统一情感弧线与情绪债务账本）。 */
export const CANONICAL_EMOTION_STORE_FILE = "emotional-arcs.json"

/**
 * R4 (S4 / ANL-013): EmotionalArcs projection — per-chapter character
 * emotional beats (emotion / intensity / trigger). ANL-013 G2 audit
 * confirmed a real gap: character-state.ts CharacterState carries
 * currentLocation/status/equipment/abilities/relationships but NO emotional
 * / mood / arc field. This projection fills that gap as a character-state
 * SAME-LAYER sibling (not a Truth Files module — ANL-013 C4 forbids a
 * second truth source; ADR-26 artifact/raw layering + A23 status.json
 * single-source must hold).
 *
 * Fold-rebuildable (S3 F-002): re-derivable from the committed snapshot
 * sequence — `arcChange`/`characterStateChanges` lines fold deterministically.
 * Persistence uses writeFileAtomic (fs.rs:1190 temp+fsync+rename) so a crash
 * mid-write never leaves a truncated emotional-arcs.json that would break
 * ingest on next load (same crash-safety contract as character-state.ts).
 *
 * MAINT-002: save/load delegated to createAtomicJsonStore (shared boilerplate
 * with resource-ledger / subplot-board). Function-name exports preserved as
 * thin wrappers — chapter-ingest.ts imports them by name.
 */

export type EmotionalArcBeatSource = "manual" | "mcp" | "snapshot"

export interface EmotionalArcBeat {
  /** Canonical character name (normalized via resolveCanonicalName upstream). */
  character: string
  /** Chapter number this beat was recorded at. */
  chapterNumber: number
  /** Emotion label (e.g. 喜/怒/哀/惧/惊/惑/决意). */
  emotion: string
  /** Intensity 0..1 (best-effort; 0 when unspecified). */
  intensity: number
  /** What triggered the emotion (free text). */
  trigger: string
  /** Free-form notes. */
  notes: string
  /** 条目来源（Issue #69）：区分人工/MCP 补录与快照折叠，防止重建投影时覆盖人工/MCP 情感弧线。 */
  source?: EmotionalArcBeatSource
}

export interface EmotionalArcStore {
  beats: EmotionalArcBeat[]
  lastUpdated: string
  /**
   * Epic #100 Tier 2.4：统一情绪债务账本条目（与 `beats` 共居权威文件 `.novel/emotional-arcs.json`）。
   * 缺省或为空时不写入，确保既有空 store 与 `truthStoreHash` 零漂移向后兼容。
   */
  debtLedger?: EmotionLedgerEntry[]
}

export function createEmptyEmotionalArcStore(now = ""): EmotionalArcStore {
  // P2-IMP-01：显式 now 入参（默认 ''），rebuild/drift 重放传 foldCtx.now 保证
  // KB-IDEMPOTENCY.md §4 稳定序列化（消除 new Date() 非确定性）。
  return { beats: [], lastUpdated: now }
}

// MAINT-002: shared atomic JSON store (createDirectory + writeFileAtomic /
// readFile + JSON.parse with emptyCtor fallback). Replaces duplicated
// save/load boilerplate.
const emotionalArcsStore = createAtomicJsonStore<EmotionalArcStore>(
  "emotional-arcs.json",
  createEmptyEmotionalArcStore,
  // arch-risk W2: 无界增长护栏——beats 截尾保最近 400 拍
  { arrayFieldCaps: { beats: 400 } },
)

export async function saveEmotionalArcs(
  projectPath: string,
  store: EmotionalArcStore,
): Promise<void> {
  await emotionalArcsStore.save(projectPath, store)
}

export async function loadEmotionalArcs(
  projectPath: string,
): Promise<EmotionalArcStore> {
  return emotionalArcsStore.load(projectPath)
}

/**
 * Epic #100 Tier 2.4：将情绪债务账本条目原子同步写入权威情绪存储 `.novel/emotional-arcs.json`，
 * 完整保留既有 `beats`，消除 `emotion-ledger.json` 与 `emotional-arcs.json` 双库脑裂。
 * 本函数驻留 `emotional-arcs.ts`，严格满足 `.novel/emotional-arcs.json` 单一写入者约束。
 */
export async function syncEmotionDebtToEmotionalArcs(
  projectPath: string,
  entries: readonly EmotionLedgerEntry[],
  lastUpdated?: string,
): Promise<void> {
  const existing = await loadEmotionalArcs(projectPath)
  const nextStore: EmotionalArcStore = {
    beats: Array.isArray(existing.beats) ? existing.beats : [],
    lastUpdated: lastUpdated ?? existing.lastUpdated ?? new Date().toISOString(),
    ...(entries.length > 0 ? { debtLedger: entries.slice(0, 500) } : {}),
  }
  await saveEmotionalArcs(projectPath, nextStore)
}

/**
 * Render the most recent emotional beat per character as protected-tier
 * context text. Only the latest beat per character is included (emotional
 * state is canon-current; history is retained in the store for rebuild but
 * not injected wholesale to avoid context bloat).
 */
export function emotionalArcsToContextText(store: EmotionalArcStore): string {
  if (store.beats.length === 0) return ""
  const latestByCharacter = new Map<string, EmotionalArcBeat>()
  for (const beat of store.beats) {
    const existing = latestByCharacter.get(beat.character)
    if (!existing || beat.chapterNumber >= existing.chapterNumber) {
      latestByCharacter.set(beat.character, beat)
    }
  }
  return [...latestByCharacter.values()]
    .map(
      (b) =>
        `- ${b.character}：${b.emotion}（强度${b.intensity.toFixed(2)}）${b.trigger ? `，触发：${b.trigger}` : ""}`,
    )
    .join("\n")
}
