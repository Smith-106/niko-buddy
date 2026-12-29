import { canonicalizeForHash, type FoldContext } from "../projection-store"
import { createDomainContainerSliceStore } from "../domain-store-containers"
import type { ChapterSnapshot, SnapshotParticleUpdate } from "../chapter/chapter-ingest-types"

/**
 * R4 (S4 / ANL-013): ParticleLedger projection — 金钱/伤势/功法（修为）时序
 * 账本，与 resource-ledger（物品归属）并列，合称 Grok 的 particle_ledger
 * （防无限背包）。三模型共识（2026-08-27，deepseek-v4-pro + GLM-5.2 +
 * hy3，参考 Grok "Different Knowledge Bases for Writing AI"）：Niko Buddy 现状
 * 只覆盖「物品」归属时序（ResourceEntry.transferHistory），金钱/伤势/功法
 * 无增减账本 — 金钱散落在 snapshot.items 文本、伤势在 CharacterState.status
 * 自由文本、功法在 abilities[] 无时序。本投影补齐三类粒子账本，作为
 * character-state SAME-LAYER sibling（NOT a Truth Files module — ANL-013
 * C4 forbids a second truth source; ADR-26 + A23 must hold）。
 *
 * 强不变量（防无限背包）：每条记录必有归属角色 + 章号；无归属/无章号记录
 * 在 fold 时被拒绝（见 appendParticleEntry 校验）。
 *
 * Fold-rebuildable (S3 F-002): re-derivable from the committed snapshot
 * sequence — characterStateChanges/items 行 fold deterministically.
 * Persistence uses writeFileAtomic (fs.rs:1190 temp+fsync+rename) —
 * crash-safe, same contract as character-state.ts.
 *
 * MAINT-002: save/load delegated to createAtomicJsonStore (shared boilerplate
 * with emotional-arcs / resource-ledger / subplot-board).
 */

export type ParticleKind = "money" | "injury" | "technique"

export interface ParticleEntry {
  /** money | injury | technique. */
  kind: ParticleKind
  /** Canonical character name (owner). */
  character: string
  /** Particle name: 货币名/伤势部位/功法名. */
  name: string
  /** Chapter at which the change occurred. */
  chapter: number
  /** delta: 结构性字段（money ±amount；injury +1 受/-1 愈；technique 等级变化）。text-heuristic 解析当前产出 delta=0，由 state 承载实际信息（增量提取超出当前解析口径）。 */
  delta: number
  /** Current state after this change (free text, e.g. 余额/伤势程度/修为阶). */
  state: string
  /** Free-text note (来源/去向/触发事件). */
  note: string
  /**
   * P2-IMP-09：同键内容修订留痕（TencentDB skill-versioning 模式，对齐快照 revision
   * 链语义——覆盖即记修订）。易变元数据：canonicalizeForHash 按 `*At` 约定剔除，
   * 不参与 live==replay 内容哈希 → 修订不影响 truth_fold_drift 判定。
   */
  revisedAt?: string
}

export interface ParticleLedgerStore {
  entries: ParticleEntry[]
  lastUpdated: string
}

export function createEmptyParticleLedgerStore(): ParticleLedgerStore {
  return { entries: [], lastUpdated: "" }
}

const store = createDomainContainerSliceStore<ParticleLedgerStore>(
  "particleLedger",
  createEmptyParticleLedgerStore,
  // arch-risk W2: 无界增长护栏——entries 截尾保最近 600 条
  { arrayFieldCaps: { entries: 600 } },
)

export async function saveParticleLedger(
  projectPath: string,
  storeData: ParticleLedgerStore,
): Promise<void> {
  await store.save(projectPath, storeData)
}

export async function loadParticleLedger(
  projectPath: string,
): Promise<ParticleLedgerStore> {
  return store.load(projectPath)
}

/**
 * P2-IMP-09：内容 canonical 签名（易变元数据剔除，与 truthStoreHash/truth_fold_drift
 * 哈希口径一致）。仅用于幂等判定（相等 → no-op），不持久化。
 */
function contentSignature(entry: ParticleEntry): string {
  return JSON.stringify(canonicalizeForHash(entry))
}

/**
 * 追加一条粒子账目（强不变量：必有归属角色 + 章号，否则拒绝返回原 store）。
 * P2-IMP-09 起为同键 upsert 末条胜（TencentDB skill-versioning 模式）：
 * E-03 (run-execute-1, 三模型共识): 幂等键 (kind, character, name, chapter) —
 * 无同键 → 追加；同键且内容 canonical hash 相等 → 显式 no-op（防 re-ingest
 * 重复账目与 rebuild 漂移）；同键且内容不等 → 覆盖内容字段（末条胜）并记修订
 * （revisedAt），对齐 chapter-summaries 按章 upsert 反例。
 * fold 纯性: 无隐式时钟, 时间戳只经显式 ctx.now 写入。
 * 供 chapter-ingest 投影循环在 accept 后调用；模型不得直接覆写。
 */
export function appendParticleEntry(
  storeData: ParticleLedgerStore,
  entry: ParticleEntry,
  ctx?: FoldContext,
): ParticleLedgerStore {
  if (!entry.character || !entry.name || !entry.chapter || entry.chapter < 1) {
    return storeData
  }
  const idx = storeData.entries.findIndex(
    (e) =>
      e.kind === entry.kind &&
      e.character === entry.character &&
      e.name === entry.name &&
      e.chapter === entry.chapter,
  )
  if (idx === -1) {
    return {
      entries: [...storeData.entries, entry],
      lastUpdated: ctx?.now ?? storeData.lastUpdated,
    }
  }
  const existing = storeData.entries[idx]
  if (contentSignature(existing) === contentSignature(entry)) {
    return storeData
  }
  const replacement: ParticleEntry = ctx?.now ? { ...entry, revisedAt: ctx.now } : entry
  return {
    entries: storeData.entries.map((e, i) => (i === idx ? replacement : e)),
    lastUpdated: ctx?.now ?? storeData.lastUpdated,
  }
}

function resolveStructuredParticleKind(update: SnapshotParticleUpdate): ParticleKind {
  switch (update.kind) {
    case "money":
      return "money"
    case "injury":
    case "scar":
    case "fatigue":
      return "injury"
    case "technique":
    case "secret_mark":
    case "prop":
    case "artifact":
      return "technique"
    default: {
      const combined = `${update.partOrAspect} ${update.status} ${update.note ?? ""}`
      if (/金[币石子两]|银两|铜钱|灵石|文钱|铜板|碎银|银票/.test(combined) && !TECHNIQUE_CONTEXT.test(combined)) {
        return "money"
      }
      if (/功法|修为|境界|心法|内力|灵力|真气|副符|命符|符印|封印|禁制|契印|律尺|剑|刀|器/.test(combined)) {
        return "technique"
      }
      return "injury"
    }
  }
}

function foldStructuredParticleUpdate(
  update: SnapshotParticleUpdate,
  chapter: number,
  aliasMaps?: readonly import("../book-analysis/types").NameAliasMap[],
): ParticleEntry | null {
  const character = resolveParticleName(update.entity.trim(), aliasMaps)
  const name = update.partOrAspect.trim()
  const state = update.status.trim()
  if (!character || !name || !state) return null
  const kind = resolveStructuredParticleKind(update)
  const healed = /愈合|痊愈|解除|清除|消失|修复|已愈|恢复如初|healed|resolved/i.test(
    `${state} ${update.note ?? ""}`,
  )
  const delta =
    typeof update.delta === "number" && Number.isFinite(update.delta)
      ? update.delta
      : kind === "injury"
        ? healed
          ? -1
          : 1
        : 0
  const noteParts: string[] = []
  if (update.kind && update.kind !== kind) noteParts.push(`[${update.kind}]`)
  if (update.reversible === false) noteParts.push("[irreversible]")
  if (update.note?.trim()) noteParts.push(update.note.trim())
  return {
    kind,
    character,
    name: name.slice(0, 48),
    chapter,
    delta,
    state,
    note: noteParts.length > 0 ? noteParts.join(" ") : "snapshot-particle-update",
  }
}

/**
 * E-03 / Issue #80: 从 snapshot 确定性 fold 出粒子账目（纯函数，零 LLM）。
 * 优先消费结构化 `snapshot.particleUpdates`，再补充 `characterStateChanges` 启发式提取
 * （保留 Issue #62 非伤病复合词排除，并扩展显性疤痕/肢体折断/玄铜化/符印/冰裂等物理与秘印特征）。
 * 角色名经 aliasMaps 归一为 canonical。
 */
export function foldParticleEntries(
  snapshot: ChapterSnapshot,
  aliasMaps?: readonly import("../book-analysis/types").NameAliasMap[],
): ParticleEntry[] {
  const entries: ParticleEntry[] = []
  for (const update of snapshot.particleUpdates ?? []) {
    const folded = foldStructuredParticleUpdate(update, snapshot.chapterNumber, aliasMaps)
    if (folded) entries.push(folded)
  }
  for (const line of snapshot.characterStateChanges ?? []) {
    const parsed = parseParticleLine(line, snapshot.chapterNumber, aliasMaps)
    if (parsed) entries.push(parsed)
  }
  return entries
}

// P2-IMP-04 + #163.4：technique 前置（境界/修为 优先于 money 的裸 金），同时收紧 层/阶 须具修炼/功法/品阶上下文，
// 避免「二层跌落骨折」「石阶滑倒」「赔偿高层三百两」被误劫持为 technique。
const TECHNIQUE_CONTEXT = /境界|修为|功法|金丹|元婴|筑基|化神|副符|命符|符印|封印|禁制/i
const NON_INJURY_COMPOUND_RE =
  /血指印|血契|血誓|血脉|血统|血缘|热血|心血|血本|血汗|断流|决断|判断|果断|打断|垄断|中断|断绝|断案|断定|裂纹|裂缝|破裂|分裂|创举|创立|创业|创作|创新|愈发|愈加|愈来愈|伤心|伤感|伤脑筋|哀伤|悲伤|感伤/gu
const TECHNIQUE_RANK_TIER_RE =
  /(?:练气|炼气|筑基|金丹|元婴|化神|凝气|聚气|引气|淬体|锻体|通脉|气海|先天|后天|功法|心法|内功|修为|境界|品|位|职|星|灵|魔|武|斗|秘术|神通|剑诀|刀法|阵法)[一二三四五六七八九十百千万两\d零〇第]{0,5}[层阶]/i
const PARTICLE_KIND_PATTERNS: Array<{ kind: ParticleKind; patterns: RegExp[] }> = [
  {
    kind: "technique",
    patterns: [
      /功法|修为|境界|内力|灵力|真气|金丹|元婴|筑基|副符|命符|符印|封印|禁制|契印/i,
      TECHNIQUE_RANK_TIER_RE,
    ],
  },
  { kind: "money", patterns: [/金[币石子两]|银两|铜钱|灵石|文钱|铜板/i] },
  {
    kind: "injury",
    patterns: [
      /(?:重伤|轻伤|受伤|受创|外伤|内伤|箭伤|刀伤|剑伤|枪伤|烧伤|冻伤|灼伤|烫伤|毒伤|暗伤|旧伤|伤势|伤痕|疤痕|刀疤|焦痕|烙痕|寒蜡疤|玄铜化|伤重|伤残|负伤|创伤|重创|骨折|断臂|断腿|断骨|断指|断腕|断肋|筋断|骨裂|冰裂|崩口|吐血|咳血|呕血|失血|流血|血崩|大出血|伤愈|痊愈|昏迷|瘫痪|残废|中毒|濒死)/i,
      /(?:左|右)?(?:臂|腕|手|指|腿|肋|肩|膝)[^，。；\n]{0,4}(?:折断|脱臼|震裂|碎裂|异化)/i,
    ],
  },
]

function parseParticleLine(
  line: string,
  chapter: number,
  aliasMaps?: readonly import("../book-analysis/types").NameAliasMap[],
): ParticleEntry | null {
  const colonIndexes = [line.indexOf("："), line.indexOf(":")].filter((i) => i >= 0)
  if (colonIndexes.length === 0) return null
  const name = line.slice(0, Math.min(...colonIndexes)).trim()
  if (!name) return null
  const rest = line.slice(Math.min(...colonIndexes) + 1).trim()
  if (!rest) return null
  // P2-IMP-04：分类测全行（含 name 侧语义词如 境界），technique-first + money 负向护栏
  // （境界上下文跳过 money，防 金丹 被 灵石/金币 误抢）。
  const injurySanitizedLine = line.replace(NON_INJURY_COMPOUND_RE, "")
  for (const { kind, patterns } of PARTICLE_KIND_PATTERNS) {
    if (kind === "money" && TECHNIQUE_CONTEXT.test(line)) continue
    const targetText = kind === "injury" ? injurySanitizedLine : line
    if (!patterns.some((p) => p.test(targetText))) continue
    const character = resolveParticleName(name, aliasMaps)
    if (!character) return null
    return {
      kind,
      character,
      name: rest.slice(0, 12),
      chapter,
      delta: 0,
      state: rest,
      note: "text-heuristic",
    }
  }
  return null
}

function resolveParticleName(
  name: string,
  aliasMaps?: readonly import("../book-analysis/types").NameAliasMap[],
): string {
  if (!aliasMaps || aliasMaps.length === 0) return name
  for (const map of aliasMaps) {
    if (map.aliases.includes(name) || map.canonical === name) return map.canonical
  }
  return name
}

/**
 * 查询某角色某类粒子的当前状态（取该角色该类最后一条）。
 */
export function currentParticleState(
  storeData: ParticleLedgerStore,
  character: string,
  kind: ParticleKind,
): ParticleEntry | null {
  const hits = storeData.entries.filter((e) => e.character === character && e.kind === kind)
  return hits.length ? hits[hits.length - 1] : null
}

/**
 * 查询某角色某类粒子的完整时序（防「伤势已愈却再现/金钱收支不平」审计源）。
 */
export function particleHistory(
  storeData: ParticleLedgerStore,
  character: string,
  kind: ParticleKind,
): ParticleEntry[] {
  return storeData.entries.filter((e) => e.character === character && e.kind === kind)
}

export const DEFAULT_PARTICLE_CONTEXT_MAX_ENTRIES = 60
export const DEFAULT_PARTICLE_CONTEXT_MAX_CHARS = 4_000

export interface ParticleLedgerContextOptions {
  maxEntries?: number
  maxChars?: number
}

const PARTICLE_KIND_LABEL: Record<ParticleKind, string> = {
  money: "金钱",
  injury: "伤势",
  technique: "功法",
}

function formatParticleContextLine(e: ParticleEntry): string {
  // P2-IMP-04：delta===0（heuristic 解析默认）不输出增量列，避免伪零 +0 噪声。
  return e.delta === 0
    ? `第${e.chapter}章 ${e.character} ${e.name} → ${e.state}（${e.note}）`
    : `第${e.chapter}章 ${e.character} ${e.name} ${e.delta > 0 ? "+" : ""}${e.delta} → ${e.state}（${e.note}）`
}

function selectRecentParticlesWithinBudget(
  retained: readonly ParticleEntry[],
  charBudget: number,
): { selected: ParticleEntry[]; dropped: number } {
  const chosen: ParticleEntry[] = []
  const seenKinds = new Set<ParticleKind>()
  let usedChars = 0
  for (let i = retained.length - 1; i >= 0; i -= 1) {
    const entry = retained[i]!
    const line = formatParticleContextLine(entry)
    const headerExtra = seenKinds.has(entry.kind)
      ? 0
      : `【${PARTICLE_KIND_LABEL[entry.kind]}账本】`.length + (seenKinds.size > 0 ? 1 : 0)
    const cost = headerExtra + 1 + line.length
    if (chosen.length > 0 && usedChars + cost > charBudget) {
      return { selected: chosen.reverse(), dropped: i + 1 }
    }
    seenKinds.add(entry.kind)
    chosen.push(entry)
    usedChars += cost
  }
  return { selected: chosen.reverse(), dropped: 0 }
}

export function particleLedgerToContextText(
  storeData: ParticleLedgerStore,
  options?: ParticleLedgerContextOptions,
): string {
  if (storeData.entries.length === 0) return ""
  const maxEntries = Math.max(1, Math.floor(options?.maxEntries ?? DEFAULT_PARTICLE_CONTEXT_MAX_ENTRIES))
  const maxChars = Math.max(120, Math.floor(options?.maxChars ?? DEFAULT_PARTICLE_CONTEXT_MAX_CHARS))
  const retained =
    storeData.entries.length > maxEntries
      ? storeData.entries.slice(storeData.entries.length - maxEntries)
      : storeData.entries
  const reserveNoticeChars = 48
  const { selected, dropped } = selectRecentParticlesWithinBudget(
    retained,
    Math.max(80, maxChars - reserveNoticeChars),
  )
  const omittedCount = Math.max(0, storeData.entries.length - retained.length) + dropped

  const byKind: Record<ParticleKind, ParticleEntry[]> = { money: [], injury: [], technique: [] }
  for (const e of selected) byKind[e.kind].push(e)
  const lines: string[] = []
  for (const kind of ["money", "injury", "technique"] as ParticleKind[]) {
    const list = byKind[kind]
    if (!list.length) continue
    lines.push(`【${PARTICLE_KIND_LABEL[kind]}账本】`)
    for (const e of list) lines.push(formatParticleContextLine(e))
  }
  if (omittedCount > 0) {
    lines.push(`…（已按上限截断，省略较早 ${omittedCount} 条账目）`)
  }
  return lines.join("\n")
}
