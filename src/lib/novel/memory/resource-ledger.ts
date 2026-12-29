import { createDomainContainerSliceStore } from "../domain-store-containers"
import {
  extractResourceFlowEvents,
  reconcileResourceFlowEvents,
  type ResourceBalanceDiscrepancy,
  type ResourceFlowEvent,
} from "../canon/numeric-fact-checker"

/**
 * R4 (S4 / ANL-013): ResourceLedger projection —物品归属转移时序账本.
 * ANL-013 G2 audit confirmed a real gap: graph-adapter.ts has an `item` node
 * type (物品作 graph 节点) + chapter-ingest `resources: string` 摘要 +
 * ItemDetail{holder, previousHolders}, but there is no时序账本 tracking
 * who-held-what / when-transferred / current-归属 across chapters. This
 * projection fills that gap as a character-state SAME-LAYER sibling (NOT a
 * Truth Files module — ANL-013 C4 forbids a second truth source; ADR-26 +
 * A23 must hold).
 *
 * Fold-rebuildable (S3 F-002): re-derivable from the committed snapshot
 * sequence — ItemDetail.holder folds into transferHistory deterministically.
 * Persistence uses writeFileAtomic (fs.rs:1190 temp+fsync+rename) —
 * crash-safe, same contract as character-state.ts.
 *
 * MAINT-002: save/load delegated to createAtomicJsonStore (shared boilerplate
 * with emotional-arcs / subplot-board). Function-name exports preserved as
 * thin wrappers — chapter-ingest.ts imports them by name.
 */

export interface ResourceTransfer {
  /** Chapter number at which the transfer occurred. */
  fromChapter: number
  /** Prior holder (canonical name); empty if first acquisition. */
  fromHolder: string
  /** New holder (canonical name). */
  toHolder: string
  /** MOD-02 additive: 数量增量 (+N 获取 / -N 消耗)。 */
  delta?: number
  /** MOD-02 additive: 计量单位（如 枚 / 发 / 两）。 */
  unit?: string
  /** MOD-02 additive: 账目条目类型（盘点硬锚点 / 获取 / 消耗 / 归属转移）。 */
  kind?: "stock" | "gain" | "loss" | "transfer"
  /** MOD-02 additive: 盘点句结余硬锚点。 */
  stockBalance?: number
  /** MOD-02 additive: 脱敏来源依据。 */
  evidence?: string
}

export interface ResourceChapterBalanceSnapshot {
  chapterNumber: number
  balance: number
  holder: string
  unit?: string
  notes?: string
}

export type ResourceEntrySource = "manual" | "mcp" | "snapshot"

/** 物品携带/生命周期状态（Issue #155.2，向后兼容允许自定义扩展值）。 */
export type ResourceItemState = "carried" | "stowed" | "loaned" | "consumed" | "destroyed" | (string & {})

export interface ResourceEntry {
  /** Item name (canonical, as surfaced in snapshot.items / ItemDetail). */
  item: string
  /** 条目来源（Issue #66）：区分人工/MCP 维护与快照折叠，防止重建投影时清空人工/MCP 资源台账。 */
  source?: ResourceEntrySource
  /** Wave A additive: 唯一归并主键（消除同物异名分裂重复行）。 */
  canonicalKey?: string
  /** Wave A additive: 归并过的别名集合。 */
  aliases?: string[]
  /** Wave A additive: 按章号存储的一致结余/持有人快照。 */
  chapterBalances?: Record<string, ResourceChapterBalanceSnapshot>
  /** Current holder (canonical character name); empty if unowned. */
  currentHolder: string
  /** Issue #155.2 additive: 规范化持有人实体 ID 或稳定称谓（与自由文本 currentHolder 解耦，向后兼容可选）。 */
  holderEntityId?: string
  /** Issue #155.2 additive: 存放/携带位置备注（如 "储物袋" / "镖局库房" / "随身携带"）。 */
  locationNote?: string
  /** Issue #155.2 additive: 物品携带/生命周期状态（carried / stowed / loaned / consumed / destroyed）。 */
  itemState?: ResourceItemState
  /** Chapter at which the item was first acquired/recorded. */
  acquiredChapter: number
  /** Prior holder at acquisition time (empty if first owner). */
  transferredFrom?: string
  /** Append-only transfer history (oldest first). */
  transferHistory: ResourceTransfer[]
  /** MOD-02 additive: 数量计量单位。 */
  unit?: string
  /** MOD-02 additive: 最新账面结余数量。 */
  currentBalance?: number
  /** MOD-02 additive: 最近对账章号。 */
  lastAuditedChapter?: number
}

export interface ResourceLedgerStore {
  entries: ResourceEntry[]
  lastUpdated: string
}

export function createEmptyResourceLedgerStore(): ResourceLedgerStore {
  return { entries: [], lastUpdated: new Date().toISOString() }
}

function normalizeResourceLookupKey(raw: string): string {
  return raw.trim().replace(/\s+/g, "").toLowerCase()
}

function resourceEntryRecency(entry: ResourceEntry): number {
  let latest = Number.isFinite(entry.lastAuditedChapter) ? entry.lastAuditedChapter! : entry.acquiredChapter
  for (const tr of entry.transferHistory) {
    if (Number.isFinite(tr.fromChapter) && tr.fromChapter > latest) {
      latest = tr.fromChapter
    }
  }
  return Number.isFinite(latest) ? latest : 0
}

function isResourceEntryActive(entry: ResourceEntry): boolean {
  if (entry.itemState === "consumed" || entry.itemState === "destroyed") return false
  if (entry.currentBalance !== undefined && entry.currentBalance <= 0 && !entry.currentHolder.trim()) return false
  return Boolean(entry.currentHolder.trim() || entry.holderEntityId?.trim() || (entry.currentBalance ?? 0) > 0)
}

/**
 * #201.13：长篇资源台账 600 上限领域留存策略（确定性纯函数）。
 * 优先保留：1) manual/mcp 人工或 MCP 维护条目；2) 活跃未消耗/未损毁的持有中物品（防早期核心神器被截丢）；
 * 3) 近期转移/对账与丰富流转历史条目；最终恢复原相对顺序，不修改入参。
 */
export function retainResourceLedgerEntries(
  entries: readonly ResourceEntry[],
  cap: number,
): ResourceEntry[] {
  if (cap <= 0 || entries.length === 0) return []
  if (entries.length <= cap) return [...entries]

  const ranked = entries.map((entry, index) => ({
    index,
    manual: entry.source === "manual" || entry.source === "mcp" ? 1 : 0,
    active: isResourceEntryActive(entry) ? 1 : 0,
    transfers: entry.transferHistory.length,
    recency: resourceEntryRecency(entry),
  }))
  ranked.sort((a, b) => {
    if (b.manual !== a.manual) return b.manual - a.manual
    if (b.active !== a.active) return b.active - a.active
    if (b.recency !== a.recency) return b.recency - a.recency
    if (b.transfers !== a.transfers) return b.transfers - a.transfers
    return b.index - a.index
  })

  const keptIndices = new Set<number>()
  for (let i = 0; i < cap && i < ranked.length; i += 1) {
    keptIndices.add(ranked[i]!.index)
  }
  return entries.filter((_, index) => keptIndices.has(index))
}

// MAINT-002 + Phase 3 Wave 3C: 落盘至 `.novel/ledgers-store.json` 的 `resourceLedger` 分片
// （旧 `.novel/resource-ledger.json` 只读回退）。
const resourceLedgerStore = createDomainContainerSliceStore<ResourceLedgerStore>(
  "resourceLedger",
  createEmptyResourceLedgerStore,
  { arrayFieldCaps: { entries: { cap: 600, retain: retainResourceLedgerEntries } } }
)

export async function saveResourceLedger(
  projectPath: string,
  store: ResourceLedgerStore,
): Promise<void> {
  await resourceLedgerStore.save(projectPath, store)
}

export async function loadResourceLedger(
  projectPath: string,
): Promise<ResourceLedgerStore> {
  return resourceLedgerStore.load(projectPath)
}

/**
 * Render the current holder of each tracked item as protected-tier context.
 * Full transfer history is retained in the store for rebuild/audit but only
 * the current-归属 line is injected (avoids context bloat; the latest
 * transfer is the canon-current state).
 */
export function resourceLedgerToContextText(store: ResourceLedgerStore): string {
  if (store.entries.length === 0) return ""
  return store.entries
    .map((e) => {
      const holder = e.currentHolder || e.holderEntityId || ""
      if (!holder) return `- ${e.item}：无主`
      const last = e.transferHistory[e.transferHistory.length - 1]
      const since = last ? `（第${last.fromChapter}章转手）` : `（第${e.acquiredChapter}章获得）`
      const balanceSuffix = e.currentBalance !== undefined ? `，结余 ${e.currentBalance}${e.unit ?? ""}` : ""
      const stateSuffix = e.itemState ? `，状态 ${e.itemState}` : ""
      const locationSuffix = e.locationNote ? `，位置 ${e.locationNote}` : ""
      return `- ${e.item}：持有者 ${holder}${since}${balanceSuffix}${stateSuffix}${locationSuffix}`
    })
    .join("\n")
}

export interface ChapterResourceDraftInput {
  chapter: number
  text: string
}

export interface ResourceLedgerReconcileInput {
  store?: ResourceLedgerStore
  chapters?: readonly ChapterResourceDraftInput[]
  knownSubjects?: readonly string[]
}

export interface ResourceLedgerReconcileResult {
  ok: boolean
  discrepancies: ResourceBalanceDiscrepancy[]
  updatedStore: ResourceLedgerStore
  checkedPairs: number
  balancedPairs: number
}

function isLedgerStoreInput(value: unknown): value is ResourceLedgerStore {
  return Boolean(value && typeof value === "object" && "entries" in value && Array.isArray((value as ResourceLedgerStore).entries))
}

function storeToFlowEvents(store: ResourceLedgerStore): ResourceFlowEvent[] {
  const events: ResourceFlowEvent[] = []
  let offset = 0
  for (const entry of store.entries) {
    for (const tr of entry.transferHistory) {
      if (tr.kind !== "stock" && tr.kind !== "gain" && tr.kind !== "loss") continue
      const amount = tr.kind === "stock"
        ? (tr.stockBalance ?? Math.abs(tr.delta ?? 0))
        : Math.abs(tr.delta ?? 0)
      const delta = tr.kind === "loss" ? -amount : tr.kind === "gain" ? amount : 0
      const subject = tr.toHolder || tr.fromHolder || entry.currentHolder || "未知"
      events.push({
        chapter: tr.fromChapter,
        offset: offset++,
        subject,
        resource: entry.item,
        unit: tr.unit ?? entry.unit ?? "",
        kind: tr.kind,
        amount,
        delta,
        rawValue: String(amount),
        evidence: tr.evidence ?? `ch${tr.fromChapter}:${entry.item}`,
      })
    }
  }
  return events
}

function foldFlowEventsIntoStore(
  baseStore: ResourceLedgerStore,
  events: readonly ResourceFlowEvent[],
): ResourceLedgerStore {
  const entries: ResourceEntry[] = baseStore.entries.map((e) => ({
    ...e,
    transferHistory: [...e.transferHistory],
    ...(e.aliases ? { aliases: [...e.aliases] } : {}),
  }))
  // #201.13：统一按 canonicalKey / item / aliases 归并（与 applyResourceLedgerToStore 主键策略一致），
  // 防止同一物品易主或跨章对账时按 holder|item 拆裂为多条孤立条目。
  const byKey = new Map<string, ResourceEntry>()
  const indexEntry = (entry: ResourceEntry): void => {
    const primaryKey = normalizeResourceLookupKey(entry.canonicalKey || entry.item)
    if (primaryKey) byKey.set(primaryKey, entry)
    const itemKey = normalizeResourceLookupKey(entry.item)
    if (itemKey) byKey.set(itemKey, entry)
    if (Array.isArray(entry.aliases)) {
      for (const alias of entry.aliases) {
        const aliasKey = normalizeResourceLookupKey(alias)
        if (aliasKey) byKey.set(aliasKey, entry)
      }
    }
  }
  for (const entry of entries) {
    indexEntry(entry)
  }

  for (const ev of events) {
    const itemName = ev.resource !== ev.unit ? ev.resource : `${ev.unit}库存`
    const lookupKey = normalizeResourceLookupKey(itemName)
    let entry = byKey.get(lookupKey)
    if (!entry) {
      entry = {
        item: itemName,
        canonicalKey: itemName,
        currentHolder: ev.subject,
        acquiredChapter: ev.chapter,
        transferHistory: [],
        unit: ev.unit,
        currentBalance: 0,
        lastAuditedChapter: ev.chapter,
      }
      entries.push(entry)
      indexEntry(entry)
    } else if (ev.kind !== "loss" && ev.subject && entry.currentHolder !== ev.subject) {
      entry.transferredFrom = entry.currentHolder || entry.transferredFrom
      entry.currentHolder = ev.subject
    }
    const transfer: ResourceTransfer = {
      fromChapter: ev.chapter,
      fromHolder: ev.kind === "loss" ? ev.subject : "",
      toHolder: ev.kind === "loss" ? "" : ev.subject,
      delta: ev.delta,
      unit: ev.unit,
      kind: ev.kind,
      ...(ev.kind === "stock" ? { stockBalance: ev.amount } : {}),
      evidence: ev.evidence,
    }
    entry.transferHistory.push(transfer)
    entry.unit = ev.unit
    entry.lastAuditedChapter = ev.chapter
    entry.currentBalance = ev.kind === "stock" ? ev.amount : (entry.currentBalance ?? 0) + ev.delta
  }

  return { entries, lastUpdated: new Date().toISOString() }
}

/**
 * 跨章盘点句 + 动作增减算术硬账对账：校验 `前章结余 + 本章净增减 === 本章盘点库存`。
 */
export function reconcileResourceLedgerAcrossChapters(
  input: ResourceLedgerStore | readonly ChapterResourceDraftInput[] | ResourceLedgerReconcileInput,
  knownSubjects: readonly string[] = [],
): ResourceLedgerReconcileResult {
  const normalized: ResourceLedgerReconcileInput = Array.isArray(input)
    ? { chapters: input as readonly ChapterResourceDraftInput[], knownSubjects }
    : isLedgerStoreInput(input)
      ? { store: input, knownSubjects }
      : (input as ResourceLedgerReconcileInput)

  const baseStore = normalized.store ?? createEmptyResourceLedgerStore()
  const subjects = [...(normalized.knownSubjects ?? knownSubjects)]
  const chapterEvents: ResourceFlowEvent[] = []
  for (const ch of normalized.chapters ?? []) {
    chapterEvents.push(...extractResourceFlowEvents(ch.text, ch.chapter, subjects))
  }
  const storeEvents = storeToFlowEvents(baseStore)
  const combinedEvents = [...storeEvents, ...chapterEvents]
  const report = reconcileResourceFlowEvents(combinedEvents)
  const updatedStore = chapterEvents.length > 0
    ? foldFlowEventsIntoStore(baseStore, chapterEvents)
    : baseStore

  return {
    ok: report.discrepancies.length === 0,
    discrepancies: report.discrepancies,
    updatedStore,
    checkedPairs: report.checkedPairs,
    balancedPairs: report.balancedPairs,
  }
}
