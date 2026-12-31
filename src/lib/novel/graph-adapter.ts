import { readFile, writeFileAtomic, fileExists, createDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { mergeArrayFieldsIntoContent } from "@/lib/sources-merge"
import { logger, toErrorMessage, uniqueNonEmpty } from "@/lib/utils"
import { syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"
import { withProjectLock } from "./novel-locks"
import { resolveEntityPath } from "./canon/entity-subdir-resolver"
import { loadEntityAliases, mergeProjectAliasesIntoSnapshot } from "./canon/entity-alias-store"
import { syncWikiIndex } from "./canon/wiki-index-sync"
import { sanitizeEntitySlug } from "./kernel/entity-slug"
import { NOVEL_RELATION_LABELS, type NovelNodeType } from "./kernel/graph-labels"
import type { ChapterSnapshot } from "./chapter/chapter-ingest"
import type { NarrativeEvent } from "./kernel/event-causality"
import type { WikiUpdatePatch, WikiUpdateEntry } from "./chapter/chapter-ingest-output"
import { looksLikeStableNovelEntityLabel } from "./memory/memory-rebuild"
import { applyPrecisionGateToSnapshot } from "./canon/canon-precision-filter"

export interface NovelGraphNode {
  id: string
  label: string
  type: NovelNodeType
}

export interface NovelGraphEdge {
  source: string
  target: string
  relation: string
  confidence?: number
}

export { sanitizeEntitySlug } from "./kernel/entity-slug"
export { NOVEL_NODE_TYPE_LABELS, NOVEL_RELATION_LABELS, type NovelNodeType } from "./kernel/graph-labels"

function normalizeCharacterAliases(snapshot: ChapterSnapshot): Record<string, string[]> | undefined {
  if (!snapshot.characterAliases) return undefined

  const normalizedEntries = Object.entries(snapshot.characterAliases)
    .map(([canonical, aliases]) => {
      const cleanCanonical = canonical.trim()
      if (!cleanCanonical) return null
      return [cleanCanonical, uniqueNonEmpty(aliases).filter((alias) => alias !== cleanCanonical)] as const
    })
    .filter((entry): entry is readonly [string, string[]] => Boolean(entry))

  if (normalizedEntries.length === 0) return undefined
  return Object.fromEntries(normalizedEntries)
}

function characterCanonicalMap(snapshot: ChapterSnapshot): Map<string, string> {
  const aliasMap = new Map<string, string>()
  const aliases = normalizeCharacterAliases(snapshot)
  if (!aliases) return aliasMap

  for (const [canonical, names] of Object.entries(aliases)) {
    aliasMap.set(canonical, canonical)
    for (const alias of names) {
      aliasMap.set(alias, canonical)
    }
  }

  return aliasMap
}

export function getCanonicalCharacterName(snapshot: ChapterSnapshot, name: string): string {
  const trimmed = name.trim()
  if (!trimmed) return trimmed
  return characterCanonicalMap(snapshot).get(trimmed) ?? trimmed
}

export function getCharacterNamesForMatching(snapshot: ChapterSnapshot, canonicalName: string): string[] {
  const canonical = getCanonicalCharacterName(snapshot, canonicalName)
  const aliases = normalizeCharacterAliases(snapshot)?.[canonical] ?? []
  return uniqueNonEmpty([canonical, ...aliases])
}

export function canonicalizeGraphNodeId(snapshot: ChapterSnapshot, raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return trimmed

  const index = trimmed.indexOf(":")
  if (index >= 0) {
    const prefix = trimmed.slice(0, index)
    const label = trimmed.slice(index + 1)
    if (prefix.toLowerCase() === "character") {
      return `character:${getCanonicalCharacterName(snapshot, label)}`
    }
    return trimmed
  }

  const canonical = getCanonicalCharacterName(snapshot, trimmed)
  return canonical !== trimmed ? `character:${canonical}` : trimmed
}

export function canonicalizeSnapshotCharacters(snapshot: ChapterSnapshot): ChapterSnapshot {
  const aliases = normalizeCharacterAliases(snapshot)
  if (!aliases) return snapshot

  const canonicalCharacters = uniqueNonEmpty([
    ...snapshot.characters.map((name) => getCanonicalCharacterName(snapshot, name)),
    ...Object.keys(aliases),
  ])

  const characterDetails = snapshot.characterDetails
    ? Object.entries(snapshot.characterDetails).reduce<Record<string, NonNullable<ChapterSnapshot["characterDetails"]>[string]>>((result, [name, detail]) => {
        const canonical = getCanonicalCharacterName(snapshot, name)
        result[canonical] = { ...(result[canonical] ?? {}), ...detail }
        return result
      }, {})
    : undefined

  return {
    ...snapshot,
    characters: canonicalCharacters,
    characterAliases: aliases,
    characterDetails,
    graphNodes: uniqueNonEmpty(snapshot.graphNodes.map((node) => canonicalizeGraphNodeId(snapshot, node))),
  }
}

export function snapshotToGraphNodes(snapshot: ChapterSnapshot): NovelGraphNode[] {
  const canonicalSnapshot = canonicalizeSnapshotCharacters(snapshot)
  const nodes: NovelGraphNode[] = []

  canonicalSnapshot.characters.forEach(name => {
    nodes.push({ id: `character:${name}`, label: name, type: "character" })
  })
  canonicalSnapshot.locations.forEach(name => {
    nodes.push({ id: `location:${name}`, label: name, type: "location" })
  })
  canonicalSnapshot.organizations.forEach(name => {
    nodes.push({ id: `organization:${name}`, label: name, type: "organization" })
  })
  canonicalSnapshot.items.forEach(name => {
    nodes.push({ id: `item:${name}`, label: name, type: "item" })
  })
  canonicalSnapshot.events.forEach(name => {
    nodes.push({ id: `event:${name}`, label: name, type: "event" })
  })

  nodes.push({
    id: `chapter:${canonicalSnapshot.chapterNumber}`,
    label: `第${canonicalSnapshot.chapterNumber}章`,
    type: "chapter",
  })

  return nodes
}

function stripGraphEdgeDecoration(raw: string): string {
  return raw.trim().replace(/[（(][^()（）]*[)）]\s*$/u, "").trim()
}

function normalizeGraphEdgeNodeId(raw: string, nodeIdsByLabel: Map<string, string>): string {
  const candidates = Array.from(new Set([
    raw.trim(),
    stripGraphEdgeDecoration(raw),
  ].filter(Boolean)))

  for (const candidate of candidates) {
    if (nodeIdsByLabel.has(candidate)) return nodeIdsByLabel.get(candidate)!
    if (/^[a-z-]+:/i.test(candidate)) return candidate
  }

  return candidates[candidates.length - 1] ?? raw.trim()
}

function normalizeGraphEdgeRelation(raw: string): string {
  const relation = raw.trim()
  if (!relation) return "AFFECTS"

  const relationType = relation.toUpperCase()
  if (NOVEL_RELATION_LABELS[relationType]) return relationType

  for (const [type, label] of Object.entries(NOVEL_RELATION_LABELS)) {
    if (label === relation) return type
  }

  // SEC-004: no label/type matched — the extract LLM emitted an unknown
  // relation string. Returning it raw would persist arbitrary LLM text
  // (including markdown/wikilink/control chars like `[[`, `]]`, newlines,
  // backticks) into entity-page relation lines (`- [[${otherSlug}]] — ${label}`)
  // and re-inject it into later generation prompts (context-engine) — a
  // stored-injection / prompt-injection-persistence vector. Fall back to the
  // safe canonical default so only allow-listed relations are ever persisted.
  return "AFFECTS"
}

// ── MIG-003: event-causality 接 graph ─────────────────────────────
// NarrativeEvent（append-only 因果日志）→ graph 节点/边。事件对齐既有
// "event" NovelNodeType；causedBy 因果前驱 → CAUSES 边；entityId →
// INVOLVES 边挂到对应实体节点。让 event-causality 不再孤岛——因果链
// 在 graph 可查、graph-view 可见。
export function narrativeEventsToGraphNodes(events: NarrativeEvent[]): NovelGraphNode[] {
  return events.map((e) => ({
    id: `event:${e.eventId}`,
    label: e.summary?.trim() || `${e.type}:${e.entityId}`,
    type: "event",
  }))
}

export function narrativeEventsToGraphEdges(events: NarrativeEvent[]): NovelGraphEdge[] {
  const edges: NovelGraphEdge[] = []
  const byId = new Map(events.map((e) => [e.eventId, e]))
  for (const e of events) {
    // 因果前驱 → CAUSES 边（causedBy → 本事件）
    if (e.causedBy && byId.has(e.causedBy)) {
      edges.push({
        source: `event:${e.causedBy}`,
        target: `event:${e.eventId}`,
        relation: "CAUSES",
        confidence: 1,
      })
    }
    // 事件 → 涉及实体（entityId 已是实体 slug/名）
    if (e.entityId) {
      edges.push({
        source: `event:${e.eventId}`,
        target: `character:${e.entityId}`,
        relation: "INVOLVES",
        confidence: 1,
      })
    }
  }
  return edges
}

export function snapshotToGraphEdges(snapshot: ChapterSnapshot): NovelGraphEdge[] {
  const canonicalSnapshot = canonicalizeSnapshotCharacters(snapshot)
  const edges: NovelGraphEdge[] = []
  const chapterId = `chapter:${canonicalSnapshot.chapterNumber}`
  const nodeIdsByLabel = new Map<string, string>()
  for (const node of snapshotToGraphNodes(canonicalSnapshot)) {
    nodeIdsByLabel.set(node.id, node.id)
    nodeIdsByLabel.set(node.label, node.id)
    if (node.type === "character") {
      for (const alias of getCharacterNamesForMatching(canonicalSnapshot, node.label)) {
        nodeIdsByLabel.set(alias, node.id)
        nodeIdsByLabel.set(`character:${alias}`, node.id)
      }
    }
  }

  canonicalSnapshot.characters.forEach(name => {
    edges.push({ source: `character:${name}`, target: chapterId, relation: "APPEARS_IN" })
  })
  canonicalSnapshot.locations.forEach(name => {
    edges.push({ source: chapterId, target: `location:${name}`, relation: "HAPPENS_IN" })
  })
  canonicalSnapshot.organizations.forEach(name => {
    edges.push({ source: `organization:${name}`, target: chapterId, relation: "APPEARS_IN" })
  })
  canonicalSnapshot.items.forEach(name => {
    edges.push({ source: `item:${name}`, target: chapterId, relation: "APPEARS_IN" })
  })

  canonicalSnapshot.graphEdges.forEach(edge => {
    const parts = edge.split("->")
    if (parts.length === 3) {
      const source = normalizeGraphEdgeNodeId(parts[0], nodeIdsByLabel)
      const target = normalizeGraphEdgeNodeId(parts[2], nodeIdsByLabel)
      const relation = normalizeGraphEdgeRelation(parts[1])
      if (!source || !target) return
      edges.push({ source, target, relation })
    }
  })

  return edges
}

/**
 * A7 精度门源文：把快照声明的规范化实体集/正文字段拼成一个源文串，供机械层做
 * 「实体名源文现身」校验。judge 含 characters/locations/organizations/items/events
 *（裸名+带前缀），以及 newCanonFacts/timelineEvents 等正文字段，作为实体名是否
 * 出现在章节内容的代理。仅供 applyPrecisionGateToSnapshot 使用，无副作用。
 */
function buildPrecisionSourceText(snapshot: ChapterSnapshot): string {
  const parts: string[] = []
  const pushNamed = (names: string[] | undefined, prefix?: string) => {
    for (const name of names ?? []) {
      const trimmed = name.trim()
      if (!trimmed) continue
      parts.push(trimmed)
      if (prefix) parts.push(`${prefix}${trimmed}`)
    }
  }
  pushNamed(snapshot.characters, "character:")
  for (const alias of Object.values(snapshot.characterAliases ?? {})) pushNamed(alias)
  pushNamed(snapshot.locations, "location:")
  pushNamed(snapshot.organizations, "organization:")
  pushNamed(snapshot.items, "item:")
  pushNamed(snapshot.events, "event:")
  for (const field of [
    snapshot.summary,
    snapshot.chapterTitle,
    ...(snapshot.newCanonFacts ?? []),
    ...(snapshot.timelineEvents ?? []),
    ...(snapshot.conflicts ?? []),
    ...(snapshot.relationshipChanges ?? []),
  ]) {
    if (field && field.trim()) parts.push(field.trim())
  }
  // 章节节点（chapter:NN）作为图的结构性顶点，非幻觉目标——把其 id/序号 token 加入源文，
  // 避免影响力性 APPEARS_IN/HAPPENS_IN 结构边因裸名只含数字而被机械层误拒。
  if (snapshot.chapterId) parts.push(snapshot.chapterId)
  const absNo = Math.abs(snapshot.chapterNumber ?? 0)
  if (absNo > 0) parts.push(String(absNo), `chapter:${absNo}`, `第${absNo}章`)
  return parts.join("\n")
}

export function detectNodeType(label: string): NovelNodeType {
  if (/^(第\d+章|Chapter\s+\d+)/.test(label)) return "chapter"

  const rules: [RegExp, NovelNodeType][] = [
    [/^character:/i, "character"],
    [/^人物[：:]/i, "character"],
    [/^location:/i, "location"],
    [/^地点[：:]/i, "location"],
    [/^organization:/i, "organization"],
    [/^组织[：:]/i, "organization"],
    [/^item:/i, "item"],
    [/^物品[：:]/i, "item"],
    [/^event:/i, "event"],
    [/^事件[：:]/i, "event"],
    [/^outline:/i, "outline"],
    [/^大纲[：:]/i, "outline"],
    [/^foreshadowing:/i, "foreshadowing"],
    [/^伏笔[：:]/i, "foreshadowing"],
    [/^secret:/i, "secret"],
    [/^秘密[：:]/i, "secret"],
    [/^conflict:/i, "conflict"],
    [/^冲突[：:]/i, "conflict"],
    [/^timeline-point:/i, "timeline-point"],
    [/^时间点[：:]/i, "timeline-point"],
    [/^canon-rule:/i, "canon-rule"],
    [/^正史[：:]/i, "canon-rule"],
  ]

  for (const [pattern, type] of rules) {
    if (pattern.test(label)) return type
  }

  if (/人物|角色|主角|配角|反派/.test(label)) return "character"
  if (/地点|城市|王国|山脉|森林|河流|海洋/.test(label)) return "location"
  if (/组织|门派|宗门|家族|势力|帝国|王国|联盟/.test(label)) return "organization"
  if (/物品|武器|法宝|丹药|卷轴|神器/.test(label)) return "item"
  if (/事件|战争|战役|大会|试炼|婚礼|葬礼/.test(label)) return "event"
  if (/大纲/.test(label)) return "outline"
  if (/伏笔|悬念/.test(label)) return "foreshadowing"
  if (/秘密|真相|揭露/.test(label)) return "secret"
  if (/冲突|对抗|竞争/.test(label)) return "conflict"
  if (/时间线|年表|纪元/.test(label)) return "timeline-point"
  if (/规则|正史|设定/.test(label)) return "canon-rule"

  return "concept"
}

const NODE_TYPE_TO_TAG: Record<NovelNodeType, string> = {
  character: "character",
  location: "location",
  organization: "organization",
  item: "item",
  event: "event",
  chapter: "chapter",
  outline: "outline",
  foreshadowing: "foreshadowing",
  secret: "secret",
  conflict: "conflict",
  "timeline-point": "timeline-point",
  "canon-rule": "canon-rule",
  concept: "concept",
}

const STABLE_ENTITY_TYPES = new Set<NovelNodeType>([
  "character",
  "location",
  "organization",
  "item",
])

const STABLE_PATCH_ENTRY_TYPES = new Set<WikiUpdateEntry["entryType"]>([
  "character",
  "location",
  "organization",
  "item",
])

function isStableEntityType(type: NovelNodeType): type is "character" | "location" | "organization" | "item" {
  return STABLE_ENTITY_TYPES.has(type)
}

function isStablePatchEntryType(entryType: WikiUpdateEntry["entryType"]): entryType is "character" | "location" | "organization" | "item" {
  return STABLE_PATCH_ENTRY_TYPES.has(entryType)
}

function shouldPersistSnapshotNode(node: NovelGraphNode): boolean {
  return isStableEntityType(node.type) && looksLikeStableNovelEntityLabel(node.type, node.label)
}

function shouldPersistPatchEntry(
  entry: WikiUpdateEntry,
): entry is WikiUpdateEntry & { entryType: "character" | "location" | "organization" | "item" } {
  return isStablePatchEntryType(entry.entryType)
    && looksLikeStableNovelEntityLabel(entry.entryType, entry.title)
}

function nodeIdToSlug(nodeId: string): string {
  const idx = nodeId.indexOf(":")
  return idx >= 0 ? nodeId.slice(idx + 1) : nodeId
}

/**
 * Sanitize an LLM/user-supplied entity name into a path-safe slug before it is
 * interpolated into a file path (`${entitiesDir}/${slug}.md`).
 *
 * SEC-001/SEC-002 fix: entity names originate from `extractSnapshotWithLLM`
 * (characters/locations/organizations/items/events), which ingests arbitrary
 * user-authored chapter bodies — a prompt-injected chapter can make the extract
 * LLM emit a traversal name like `../../` or an absolute path, causing
 * writeFileAtomic/readFile/fileExists to escape `wiki/entities/`. Rust's
 * `resolve_project_storage_path` only aliases legacy dir names and does no
 * project-root containment, so the TS layer MUST sanitize here.
 *
 * Defense-in-depth (the Rust-side containment guard, SEC-005) is tracked
 * separately; this is the TS-side boundary.
 */
// sanitizeEntitySlug 已下沉至 `./entity-slug`（与 kernel/index.ts 共享无环实现），上方重导出保持兼容。
function snapshotSourceFileName(chapterNumber: number): string {
  if (chapterNumber < 0) {
    return `outline-${String(Math.abs(chapterNumber)).padStart(3, "0")}.snapshot.json`
  }
  return `${String(chapterNumber).padStart(3, "0")}.snapshot.json`
}

function projectionSnapshotMeta(snapshot: ChapterSnapshot): {
  snapshotId: string
  sourceType: "chapter" | "outline"
  sourceSequence: number
  sourceRevision: number
  isHistorical: boolean
} {
  const sourceType = snapshot.sourceType ?? (snapshot.chapterNumber < 0 ? "outline" : "chapter")
  const sourceSequence = snapshot.sourceSequence ?? Math.abs(snapshot.chapterNumber)
  const sourceRevision = snapshot.revision ?? 1
  return {
    snapshotId: snapshot.snapshotId ?? `${snapshot.chapterId}-r${sourceRevision}`,
    sourceType,
    sourceSequence,
    sourceRevision,
    isHistorical: snapshot.isHistorical ?? false,
  }
}

function buildEntityPage(
  title: string,
  tag: string,
  relatedSlugs: string[],
  sourceFile: string,
  date: string,
  relationLines: string[],
  snapshotMeta: ReturnType<typeof projectionSnapshotMeta>,
  aliases: string[] = [],
): string {
  return [
    "---",
    `type: entity`,
    `title: "${title}"`,
    `created: ${date}`,
    `updated: ${date}`,
    `tags: [${tag}]`,
    `aliases: [${aliases.map((alias) => `"${alias}"`).join(", ")}]`,
    `related: [${relatedSlugs.join(", ")}]`,
    `snapshot_id: "${snapshotMeta.snapshotId}"`,
    `source_type: "${snapshotMeta.sourceType}"`,
    `source_sequence: ${snapshotMeta.sourceSequence}`,
    `source_revision: ${snapshotMeta.sourceRevision}`,
    `is_historical: ${snapshotMeta.isHistorical ? "true" : "false"}`,
    `sources: ["${sourceFile}"]`,
    "---",
    "",
    `# ${title}`,
    "",
    ...relationLines,
  ].join("\n") + "\n"
}

function replaceOrInsertFrontmatterLine(content: string, key: string, value: string): string {
  const pattern = new RegExp(`^${key}:.*$`, "m")
  if (pattern.test(content)) {
    return content.replace(pattern, `${key}: ${value}`)
  }
  const closeIndex = content.indexOf("\n---\n")
  if (closeIndex < 0) return content
  return `${content.slice(0, closeIndex)}\n${key}: ${value}${content.slice(closeIndex)}`
}

function applyProjectionSnapshotMeta(
  content: string,
  snapshotMeta: ReturnType<typeof projectionSnapshotMeta>,
): string {
  // F-002 (ANL-010 L4 / C-002): supersession-aware projection meta. Previously
  // each ingest destructively OVERWROTE the entity page's snapshot_id /
  // source_* / is_historical frontmatter in place, losing the prior-version
  // provenance. Under the ProjectionStatusLedger category
  // `mutates_existing_non_rebuildable`, graph entity pages must NOT have fact
  // fields clobbered — a new snapshot SUPERSEDES the old one (the prior
  // snapshot_id is preserved as `superseded_by_snapshot` before the new id is
  // written), so the version history is recoverable for a delete+re-fold
  // rebuild via cleanupSupersededEntityFiles. is_historical flips to true on
  // the superseded version. This is additive (new frontmatter key) — existing
  // readers that only look at `snapshot_id` see the latest, unchanged.
  let updated = content
  const priorSnapshotIdMatch = /^snapshot_id:\s*"([^"]*)"/m.exec(updated)
  const priorSnapshotId = priorSnapshotIdMatch?.[1]
  if (priorSnapshotId && priorSnapshotId !== snapshotMeta.snapshotId) {
    // Record the superseded version's id before overwriting, so the chain
    // of versions is recoverable (supersession, not destructive overwrite).
    // NOTE (CORR-002 fix): is_historical is NOT set to true here — this page
    // IS the new/current version, so is_historical must reflect the new
    // snapshot (false). The supersession chain is preserved by
    // `superseded_by_snapshot` (which prior rebuild readers follow to find
    // the version that was active before this snapshot). A prior version of
    // this code set is_historical=true here then immediately overwrote it
    // below with the new snapshot's value — the true was dead and
    // contradicted the page's current-version status.
    updated = replaceOrInsertFrontmatterLine(updated, "superseded_by_snapshot", `"${snapshotMeta.snapshotId}"`)
  }
  updated = replaceOrInsertFrontmatterLine(updated, "snapshot_id", `"${snapshotMeta.snapshotId}"`)
  updated = replaceOrInsertFrontmatterLine(updated, "source_type", `"${snapshotMeta.sourceType}"`)
  updated = replaceOrInsertFrontmatterLine(updated, "source_sequence", String(snapshotMeta.sourceSequence))
  updated = replaceOrInsertFrontmatterLine(updated, "source_revision", String(snapshotMeta.sourceRevision))
  updated = replaceOrInsertFrontmatterLine(updated, "is_historical", snapshotMeta.isHistorical ? "true" : "false")
  return updated
}

/**
 * F-002 (ANL-010 L4): supersede a fact on a graph entity page WITHOUT
 * destructive overwrite. Appends the new fact value alongside the old
 * (versioned), rather than replacing the old value in place. The old value
 * remains in the page body for auditability until a delete+re-fold rebuild
 * (cleanupSupersededEntityFiles) collects it. For the
 * `mutates_existing_non_rebuildable` ledger category, this is the
 * supersession path; the delete+re-fold path is invoked by
 * rebuildFromCommittedSnapshot in chapter-ingest.ts when rebuilding graph
 * projections from the committed snapshot sequence.
 */
export function supersedeFact(content: string, key: string, newValue: string): string {
  // Append the superseding value as a versioned line; do NOT remove the old.
  // Callers that want only the latest read the last match for `key`.
  const versionedLine = `${key}_v: "${newValue}"`
  const closeFm = content.indexOf("---", 4)
  if (closeFm < 0) return content
  const bodyStart = content.indexOf("\n", closeFm + 3) + 1
  if (bodyStart <= 0) return content
  return `${content.slice(0, bodyStart)}${versionedLine}\n${content.slice(bodyStart)}`
}

const WIKILINK_RE = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g

// PERF-03 (TASK-401): precompile WIKILINK_RE once at module load instead of
// rebuilding a new RegExp on every mergeExistingPage call. Both constants
// carry the /g flag, so exec() mutates lastIndex on the shared instance; each
// loop resets lastIndex = 0 first to preserve the exact semantics of a fresh
// per-call RegExp (behavior unchanged, compilation count = 1).
const WIKILINK_RE1 = new RegExp(WIKILINK_RE.source, "g")
const WIKILINK_RE2 = new RegExp(WIKILINK_RE.source, "g")

function mergeExistingPage(existing: string, incoming: string, today: string): string {
  let merged = mergeArrayFieldsIntoContent(existing, incoming, ["tags", "related", "sources"])

  merged = merged.replace(/^updated:.*$/m, `updated: ${today}`)

  const incomingLinks = new Set<string>()
  let m: RegExpExecArray | null
  WIKILINK_RE1.lastIndex = 0
  while ((m = WIKILINK_RE1.exec(incoming)) !== null) {
    incomingLinks.add(m[1])
  }

  const existingLinks = new Set<string>()
  WIKILINK_RE2.lastIndex = 0
  while ((m = WIKILINK_RE2.exec(merged)) !== null) {
    existingLinks.add(m[1])
  }

  const missing = [...incomingLinks].filter(l => !existingLinks.has(l))
  if (missing.length > 0) {
    const closeFm = merged.indexOf("---", 4)
    if (closeFm >= 0) {
      const bodyStart = merged.indexOf("\n", closeFm + 3) + 1
      const body = merged.slice(bodyStart)
      const newLines = missing.map(l => `- [[${l}]]`)
      merged = merged.slice(0, bodyStart) + body.trimEnd() + "\n\n" + newLines.join("\n") + "\n"
    }
  }

  return merged
}

export interface GraphAdapterFailureContext {
  targetEntity?: string
  phase?: string
}

interface PreparedEntityPageWrite {
  filePath: string
  newContent: string
  nodeId: string
}

function buildEntityGraphIndices(
  nodes: readonly NovelGraphNode[],
  edges: readonly NovelGraphEdge[],
): {
  nodeEntries: Array<{ node: NovelGraphNode; slug: string }>
  slugMap: Map<string, string>
  relatedMap: Map<string, Set<string>>
  edgesByNode: Map<string, NovelGraphEdge[]>
} {
  const nodeEntries = nodes.map((node) => ({
    node,
    // SEC-001: sanitize LLM-supplied node.label before it becomes a path
    // segment in `${entitiesDir}/${slug}.md` (see sanitizeEntitySlug).
    slug: sanitizeEntitySlug(node.label),
  }))
  const slugMap = new Map<string, string>(nodeEntries.map(({ node, slug }) => [node.id, slug]))
  const relatedMap = new Map<string, Set<string>>()
  const edgesByNode = new Map<string, NovelGraphEdge[]>()
  for (const edge of edges) {
    const sourceSlug = slugMap.get(edge.source)
    const targetSlug = slugMap.get(edge.target)
    if (!sourceSlug || !targetSlug) {
      continue
    }
    if (!relatedMap.has(edge.source)) relatedMap.set(edge.source, new Set())
    if (!relatedMap.has(edge.target)) relatedMap.set(edge.target, new Set())
    relatedMap.get(edge.source)!.add(targetSlug)
    relatedMap.get(edge.target)!.add(sourceSlug)
    if (!edgesByNode.has(edge.source)) edgesByNode.set(edge.source, [])
    if (!edgesByNode.has(edge.target)) edgesByNode.set(edge.target, [])
    edgesByNode.get(edge.source)!.push(edge)
    edgesByNode.get(edge.target)!.push(edge)
  }
  return { nodeEntries, slugMap, relatedMap, edgesByNode }
}

async function persistPreparedEntityPage(
  item: PreparedEntityPageWrite,
  entitiesDir: string,
  today: string,
  snapshotMeta: ReturnType<typeof projectionSnapshotMeta>,
  historicalReplay: boolean,
): Promise<void> {
  // Phase4 锁族：实体页 merge 锁——community rebuild 与 ingest 并行时
  // 同页 RMW（fileExists→readFile→merge→write）会互踩丢更，per-page 互斥
  // 保证同一页的读-合并-写不可分割（TS 锁在外 → Rust 命令在内，无回环）。
  await withProjectLock(`page:${item.filePath}`, async () => {
    let contentToWrite: string
    if (await fileExists(item.filePath)) {
      const existing = await readFile(item.filePath)
      const merged = mergeExistingPage(existing, item.newContent, today)
      const existingSeqMatch = /^source_sequence:\s*(\d+)/m.exec(existing)
      const existingSeq = existingSeqMatch ? Number(existingSeqMatch[1]) : -1
      contentToWrite =
        historicalReplay && existingSeq > snapshotMeta.sourceSequence
          ? merged
          : applyProjectionSnapshotMeta(merged, snapshotMeta)
    } else {
      // 物理分层：新页可能落入 entities/<subdir>/，先确保子目录存在。
      const dir = item.filePath.slice(0, item.filePath.lastIndexOf("/"))
      if (dir !== entitiesDir) await createDirectory(dir)
      contentToWrite = item.newContent
    }
    await writeFileAtomic(item.filePath, contentToWrite)
  })
}

export async function writeSnapshotToWiki(
  projectPath: string,
  snapshot: ChapterSnapshot,
  onFailure?: (error: unknown, context?: GraphAdapterFailureContext) => void,
  options?: { historicalReplay?: boolean },
): Promise<string[]> {
  const pp = normalizePath(projectPath)
  const historicalReplay = options?.historicalReplay === true
  let enrichedSnapshot = snapshot
  try {
    const projectAliases = await loadEntityAliases(pp)
    enrichedSnapshot = mergeProjectAliasesIntoSnapshot(snapshot, projectAliases)
  } catch (err) {
    logger.warn("Graph Adapter", "loadEntityAliases skipped (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
  const canonicalSnapshot = canonicalizeSnapshotCharacters(enrichedSnapshot)
  const baseSnapshotMeta = projectionSnapshotMeta(canonicalSnapshot)
  const snapshotMeta = historicalReplay
    ? { ...baseSnapshotMeta, isHistorical: true }
    : baseSnapshotMeta
  const nodes = snapshotToGraphNodes(canonicalSnapshot).filter(shouldPersistSnapshotNode)
  const allEdges = snapshotToGraphEdges(canonicalSnapshot)

  // A7 精度门（degraded 机械层，不引 LLM 核验）：写实体页前先对边逐个机械预筛，
  // 拒绝的幻觉边（实体名不在快照声明的规范化实体集/不含源文，或自环/空字段/超长）
  // 不进 relatedMap/edgesByNode 即不复现於实体页。cover ingest 主路径 + 三处派生写路径。
  const precisionSourceText = buildPrecisionSourceText(canonicalSnapshot)
  const { kept: keptEdges } = await applyPrecisionGateToSnapshot(allEdges, precisionSourceText)
  const rejectedEdges = allEdges.filter((e) => !keptEdges.includes(e))
  if (rejectedEdges.length > 0) {
    logger.warn("Graph Adapter", `A7 precision gate rejected ${rejectedEdges.length} edge(s) from entity pages`, {
      chapter: canonicalSnapshot.chapterNumber,
      rejected: rejectedEdges.map((e) => `${e.source}->${e.relation}->${e.target}`),
    })
  }
  const edges = keptEdges
  const entitiesDir = `${pp}/wiki/entities`
  const today = new Date().toISOString().split("T")[0]
  const sourceFile = snapshotSourceFileName(canonicalSnapshot.chapterNumber)

  // ISS-20260724-004 (ROOT-D / PERF-03): precompute edges-by-node + parallel existence/read,
  // then write serially so projection order stays deterministic.
  const { nodeEntries, slugMap, relatedMap, edgesByNode } = buildEntityGraphIndices(nodes, edges)
  await createDirectory(entitiesDir)

  const prepared = await Promise.all(
    nodeEntries.map(async ({ node, slug }): Promise<PreparedEntityPageWrite | null> => {
      try {
        const tag = NODE_TYPE_TO_TAG[node.type]
        // 物理分层：按 tag 路由到 entities/<subdir>/（无子目录映射的类型回退扁平）。
        const filePath = await resolveEntityPath(pp, slug, { forWrite: true, subtype: tag })
        const aliases = node.type === "character"
          ? getCharacterNamesForMatching(canonicalSnapshot, node.label).filter((name) => name !== node.label)
          : []
        const relatedSlugs = relatedMap.has(node.id)
          ? Array.from(relatedMap.get(node.id)!)
          : []

        const relationLines = (edgesByNode.get(node.id) ?? []).map((e) => {
          const otherSlug = e.source === node.id
            ? (slugMap.get(e.target) ?? sanitizeEntitySlug(nodeIdToSlug(e.target)))
            : (slugMap.get(e.source) ?? sanitizeEntitySlug(nodeIdToSlug(e.source)))
          const label = NOVEL_RELATION_LABELS[e.relation]
          return `- [[${otherSlug}]] — ${label}`
        })

        const newContent = buildEntityPage(
          node.label, tag, relatedSlugs, sourceFile, today, relationLines, snapshotMeta, aliases,
        )

        // Phase4 锁族：read+merge+write 整体在写循环的 per-page 锁内完成
        // （见下方 withProjectLock）——这里只做与磁盘无关的纯构建。
        return { filePath, newContent, nodeId: node.id }
      } catch (err) {
        logger.warn("Graph Adapter", `Failed to prepare entity page for node ${node.id}`, { error: toErrorMessage(err) })
        onFailure?.(err, { targetEntity: node.id, phase: "prepare_entity_page" })
        return null
      }
    }),
  )

  const writtenPaths: string[] = []
  for (const item of prepared) {
    if (!item) continue
    try {
      await persistPreparedEntityPage(item, entitiesDir, today, snapshotMeta, historicalReplay)
      writtenPaths.push(item.filePath)
    } catch (err) {
      logger.warn("Graph Adapter", `Failed to write entity page for node ${item.nodeId}`, { error: toErrorMessage(err) })
      onFailure?.(err, { targetEntity: item.filePath, phase: "write_entity_page" })
    }
  }

  await syncWikiFtsAfterWrite(pp, writtenPaths)
  if (writtenPaths.length > 0) {
    try {
      await syncWikiIndex(pp)
    } catch (err) {
      logger.warn("Graph Adapter", "syncWikiIndex failed (non-fatal)", {
        error: toErrorMessage(err),
      })
    }
  }
  return writtenPaths
}

function entryTypeToTag(entryType: NovelNodeType): string {
  return NODE_TYPE_TO_TAG[entryType]
}

function formatFieldValue(value: unknown): string {
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (typeof item === "object" && item !== null) {
        return JSON.stringify(item)
      }
      return String(item)
    }).join(", ")
  }
  if (typeof value === "object" && value !== null) {
    return JSON.stringify(value)
  }
  return String(value)
}

function buildChapterInfoSection(entry: WikiUpdateEntry): string {
  const lines: string[] = ["## 章节信息", ""]
  const detailLines: string[] = []
  const fieldLabelMap: Record<string, string> = {
    name: "名称",
    appearanceChapters: "出场章节",
    currentState: "当前状态",
    relationshipSummary: "关系变化",
    aliases: "别名",
    cognition: "角色认知",
    latestChangeSource: "最新来源",
    relatedChapters: "相关章节",
    keyEvents: "关键事件",
    stateChanges: "状态变化",
    chapterNumber: "章节编号",
    title: "标题",
    summary: "摘要",
    keyPlots: "关键情节",
    endingHook: "结尾钩子",
    endingState: "结尾状态",
    volume: "分卷",
    chapterGoal: "章节目标",
    outlineNodeIds: "大纲节点",
    canonStatus: "正史状态",
    sourceQuotes: "来源引用",
    createdAt: "创建时间",
    updatedAt: "更新时间",
    participants: "参与者",
    locations: "出场地点",
    organizations: "出场组织",
    result: "结果",
    impacts: "影响",
    status: "状态",
    evidence: "证据",
    content: "内容",
    relation: "关系",
    rule: "规则",
    sourceChapter: "来源章节",
    constraintStrength: "约束强度",
    timePoint: "时间点",
    identity: "身份",
    faction: "阵营",
    goals: "目标",
    arcChange: "弧光变化",
    region: "区域",
    type: "类型",
    controller: "控制者",
    hiddenInfo: "隐藏信息",
    leader: "领导者",
    members: "成员",
    resources: "资源",
    holder: "当前持有者",
    previousHolders: "前持有者",
    abilities: "能力",
    limitations: "限制",
    origin: "来源",
    cause: "起因",
    process: "过程",
    relatedForeshadowing: "关联伏笔",
    relatedConflicts: "关联冲突",
    followUpItems: "后续事项",
  }

  const detailKeys = new Set([
    "identity", "faction", "goals", "arcChange",
    "region", "type", "controller", "hiddenInfo",
    "leader", "members", "resources",
    "holder", "previousHolders", "abilities", "limitations", "origin",
    "cause", "process", "relatedForeshadowing", "relatedConflicts", "followUpItems",
  ])

  for (const [key, value] of Object.entries(entry.fields)) {
    if (value === undefined || value === null) continue
    if (value === "") continue
    if (Array.isArray(value) && value.length === 0) continue
    const displayValue = formatFieldValue(value)
    if (displayValue === "") continue
    const label = fieldLabelMap[key] ?? key
    const isSubstantiveDetail = displayValue.length >= 80 || displayValue.includes("\n")
    if (detailKeys.has(key) && isSubstantiveDetail) {
      detailLines.push(`## ${label}`, "", displayValue, "")
    } else {
      lines.push(`- **${label}**: ${displayValue}`)
    }
  }

  if (detailLines.length > 0) {
    lines.push(...detailLines)
  }
  return lines.join("\n")
}

function buildNewEntityPage(title: string, tag: string, date: string, sectionMd: string, aliases: string[] = []): string {
  return [
    "---",
    "type: entity",
    `title: "${title}"`,
    `created: ${date}`,
    `updated: ${date}`,
    `tags: [${tag}]`,
    `aliases: [${aliases.map((alias) => `"${alias}"`).join(", ")}]`,
    "related: []",
    "sources: []",
    "---",
    "",
    `# ${title}`,
    "",
    sectionMd,
  ].join("\n") + "\n"
}

function appendChapterInfo(existing: string, sectionMd: string, today: string): string {
  let updated = existing.replace(/^updated:.*$/m, `updated: ${today}`)
  updated = updated.trimEnd() + "\n\n" + sectionMd + "\n"
  return updated
}

export async function writePatchFieldsToWiki(
  projectPath: string,
  patch: WikiUpdatePatch,
  onFailure?: (error: unknown, context?: GraphAdapterFailureContext) => void,
): Promise<string[]> {
  const pp = normalizePath(projectPath)
  const entitiesDir = `${pp}/wiki/entities`
  const today = new Date().toISOString().split("T")[0]

  await createDirectory(entitiesDir)

  // ISS-20260724-004 (ROOT-D / PERF-04): parallel prepare (exists+read), serial write for order.
  const candidates = patch.entries.filter(shouldPersistPatchEntry)
  const prepared = await Promise.all(
    candidates.map(async (entry) => {
      try {
        const slug = sanitizeEntitySlug(nodeIdToSlug(entry.entryId))
        const tag = entryTypeToTag(entry.entryType)
        // 物理分层：按 tag 路由到 entities/<subdir>/（无子目录映射的类型回退扁平）。
        const filePath = await resolveEntityPath(pp, slug, { forWrite: true, subtype: tag })
        const sectionMd = buildChapterInfoSection(entry)
        const aliases = Array.isArray(entry.fields.aliases)
          ? entry.fields.aliases.map((alias) => String(alias).trim()).filter(Boolean)
          : []

        // Phase4 锁族：与 writeSnapshotToWiki 同构——read+merge+write 整体在
        // 写循环的 per-page 锁内完成（见下方 withProjectLock），这里只做纯构建。
        return { filePath, title: entry.title, tag, sectionMd, aliases, entryId: entry.entryId }
      } catch (err) {
        logger.warn("Graph Adapter", `Failed to prepare patch fields for entry ${entry.entryId}`, { error: toErrorMessage(err) })
        onFailure?.(err, { targetEntity: entry.entryId, phase: "prepare_patch_fields" })
        return null
      }
    }),
  )

  const writtenPaths: string[] = []
  for (const item of prepared) {
    if (!item) continue
    try {
      // Phase4 锁族：per-page merge 锁，同一页的读-合并写不可分割。
      await withProjectLock(`page:${item.filePath}`, async () => {
        let contentToWrite: string
        if (await fileExists(item.filePath)) {
          const existing = await readFile(item.filePath)
          contentToWrite = appendChapterInfo(existing, item.sectionMd, today)
        } else {
          // 物理分层：新页可能落入 entities/<subdir>/，先确保子目录存在。
          const dir = item.filePath.slice(0, item.filePath.lastIndexOf("/"))
          if (dir !== entitiesDir) await createDirectory(dir)
          contentToWrite = buildNewEntityPage(item.title, item.tag, today, item.sectionMd, item.aliases)
        }
        await writeFileAtomic(item.filePath, contentToWrite)
      })
      writtenPaths.push(item.filePath)
    } catch (err) {
      logger.warn("Graph Adapter", `Failed to write patch fields for entry ${item.entryId}`, { error: toErrorMessage(err) })
      onFailure?.(err, { targetEntity: item.filePath, phase: "write_patch_fields" })
    }
  }

  await syncWikiFtsAfterWrite(pp, writtenPaths)
  return writtenPaths
}
