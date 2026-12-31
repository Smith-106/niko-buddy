/**
 * ISS-20260712-ARCH-1 (Wave 1, 第 4 文件): 章节快照规范化叶子层。
 *
 * 从 chapter-ingest.ts 抽出——该集群是纯规范化叶子辅助群 (原始 LLM JSON →
 * 规范化 ChapterSnapshot 结构 + identity 字段推导), 零 LLM/FS 依赖, 零 spec
 * 正则锁定 (3 个 chapter-ingest spec 锁的是 extractSnapshotWithLLM/
 * rebuildFromCommittedSnapshot/parseCharacterStateChange 等, 不锁这 12 个
 * normalize* 叶子)。守 S-20260720-86pp (SRP 巨文件拆分按抽象层分文件) +
 * S-20260720-lndq (零 spec 锁故无需同步 spec 正则)。
 *
 * 类型 (ChapterSnapshot/ValidationWarning/CharacterDetail 等) 留 chapter-ingest.ts
 * (被 ingestChapter 等大量用), 本文件 import type——TS import type 编译时擦除,
 * 不构成运行时循环依赖。chapter-ingest re-export normalizeChapterSnapshot 等
 * 保持向后兼容 (ingestChapter/extractSnapshotWithLLM/ingestOutline 调用点 import
 * 路径不变)。
 */
import { parseChapterNumber } from "./chapter-meta"
import { buildNameAliasMap } from "../book-analysis/alias-resolver"
import type { NameAliasMap } from "../book-analysis/types"
import type {
  ChapterSnapshot,
  ModalityFact,
  SnapshotParticleUpdate,
  ValidationWarning,
  CharacterDetail,
  LocationDetail,
  OrganizationDetail,
  ItemDetail,
  EventDetail,
} from "./chapter-ingest"

export function normalizeSnapshotText(value: unknown): string {
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  return ""
}

export function normalizePositiveInteger(value: unknown): number | undefined {
  const parsed = parseChapterNumber(value)
  if (typeof parsed !== "number" || !Number.isFinite(parsed) || parsed <= 0) return undefined
  return parsed
}

function extractKnowledgeFactList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeSnapshotText(item).trim())
      .filter(Boolean)
  }
  const single = normalizeSnapshotText(value).trim()
  return single ? [single] : []
}

const FORGET_KNOWLEDGE_ACTIONS = new Set([
  "forgets",
  "forget",
  "doesnotknow",
  "does_not_know",
  "unknown",
])
const MISBELIEVE_KNOWLEDGE_ACTIONS = new Set(["misbelieves", "misbelieve", "misbelief"])

function formatSingleKnowledgeFact(subject: string, rec: Record<string, unknown>): string | null {
  const fact = normalizeSnapshotText(rec.fact ?? rec.info ?? rec.content).trim()
  if (!fact) return null
  const action = normalizeSnapshotText(rec.action ?? rec.type).trim().toLowerCase()
  if (FORGET_KNOWLEDGE_ACTIONS.has(action)) return `${subject}不知道${fact}`
  if (MISBELIEVE_KNOWLEDGE_ACTIONS.has(action)) return `${subject}误以为${fact}`
  return `${subject}知道${fact}`
}

function expandStructuredKnowledgeEntry(
  rec: Record<string, unknown>,
  push: (entry: string) => void,
): void {
  const subject = normalizeSnapshotText(
    rec.character ?? rec.name ?? rec.characterName ?? rec.subject,
  ).trim()
  if (subject) {
    const learns = [...extractKnowledgeFactList(rec.learns), ...extractKnowledgeFactList(rec.knows)]
    const forgets = [...extractKnowledgeFactList(rec.forgets), ...extractKnowledgeFactList(rec.doesNotKnow)]
    const misbelieves = extractKnowledgeFactList(rec.misbelieves)
    learns.forEach((fact) => push(`${subject}知道${fact}`))
    forgets.forEach((fact) => push(`${subject}不知道${fact}`))
    misbelieves.forEach((fact) => push(`${subject}误以为${fact}`))
    if (learns.length === 0 && forgets.length === 0 && misbelieves.length === 0) {
      const single = formatSingleKnowledgeFact(subject, rec)
      if (single) push(single)
    }
  }
  extractKnowledgeFactList(rec.readerKnows).forEach((fact) => push(`读者知道${fact}`))
}

/**
 * Issue #76：规范化 `knowledgeChanges`，同时支持：
 * 1) 新版结构化对象数组 `Array<{ character, learns?, forgets?, misbelieves?, knows?, doesNotKnow?, readerKnows?, action?, fact? }>`；
 * 2) 旧版自然语言字符串数组 `string[]`（如 `"周守业知道真相"` / `"读者知道幕后黑手"`）。
 *
 * 统一展开为下游 `mergeCognitionFromSnapshot` 与 `cognitionForName` 可直接消费的确定性句子数组。
 */
export function normalizeKnowledgeChanges(value: unknown): string[] {
  const rawItems = Array.isArray(value) ? value : value !== undefined && value !== null ? [value] : []
  const out: string[] = []
  const seen = new Set<string>()
  const push = (entry: string) => {
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }

  for (const item of rawItems) {
    if (typeof item === "string") {
      push(item)
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      expandStructuredKnowledgeEntry(item as Record<string, unknown>, push)
    } else {
      push(normalizeSnapshotText(item))
    }
  }
  return out
}

const CHARACTER_CHANGE_TEXT_KEYS = ["change", "state", "status", "summary", "description", "update"] as const

const FORESHADOW_ACTION_PREFIX: Record<string, string> = {
  plant: "新增伏笔",
  planted: "新增伏笔",
  add: "新增伏笔",
  added: "新增伏笔",
  create: "新增伏笔",
  new: "新增伏笔",
  新增: "新增伏笔",
  新增伏笔: "新增伏笔",
  埋设: "新增伏笔",
  埋下: "新增伏笔",
  advance: "推进伏笔",
  advanced: "推进伏笔",
  progress: "推进伏笔",
  update: "推进伏笔",
  updated: "推进伏笔",
  develop: "推进伏笔",
  hint: "推进伏笔",
  推进: "推进伏笔",
  推进伏笔: "推进伏笔",
  resolve: "回收伏笔",
  resolved: "回收伏笔",
  payoff: "回收伏笔",
  paid_off: "回收伏笔",
  close: "回收伏笔",
  closed: "回收伏笔",
  complete: "回收伏笔",
  completed: "回收伏笔",
  回收: "回收伏笔",
  回收伏笔: "回收伏笔",
  揭晓: "回收伏笔",
  abandon: "废弃伏笔",
  abandoned: "废弃伏笔",
  drop: "废弃伏笔",
  dropped: "废弃伏笔",
  cancel: "废弃伏笔",
  废弃: "废弃伏笔",
  废弃伏笔: "废弃伏笔",
}

const FORESHADOW_PREFIX_RE = /^(?:新增伏笔|推进伏笔|回收伏笔|废弃伏笔|新增|推进|回收|废弃)[:：]/u
const FORESHADOW_DETAIL_KEYS = ["detail", "description", "summary", "change", "content", "note"] as const

function extractTextOrList(value: unknown): string {
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeSnapshotText(item).trim())
      .filter(Boolean)
      .join("、")
  }
  return normalizeSnapshotText(value).trim()
}

function appendUniquePart(parts: string[], text: string): void {
  const trimmed = text.trim()
  if (trimmed && !parts.includes(trimmed)) parts.push(trimmed)
}

const CHARACTER_NAME_KEYS = ["character", "name", "characterName", "subject", "entity"] as const
const CHARACTER_LOCATION_KEYS = ["location", "currentLocation"] as const
const CHARACTER_VITAL_KEYS = ["vital", "vitalStatus", "health", "injury"] as const
const CHARACTER_ABILITY_KEYS = ["cultivation", "realm", "ability", "abilities"] as const
const CHARACTER_EQUIPMENT_KEYS = ["equipment", "items"] as const
const CHARACTER_DETAIL_KEYS = ["detail", "note"] as const
const FORESHADOW_TITLE_KEYS = ["title", "name", "clue", "foreshadowing", "subject", "id"] as const
const FORESHADOW_ACTION_KEYS = ["action", "status", "type"] as const

function firstTextField(rec: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const text = normalizeSnapshotText(rec[key]).trim()
    if (text) return text
  }
  return ""
}

function firstTextOrListField(rec: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const text = extractTextOrList(rec[key])
    if (text) return text
  }
  return ""
}

function formatCharacterTransition(rec: Record<string, unknown>): string {
  const field = firstTextField(rec, ["field", "aspect"])
  const from = firstTextField(rec, ["from", "before", "previous"])
  const to = firstTextField(rec, ["to", "after", "next"])
  if (!to) return ""
  const prefix = field ? `${field}：` : ""
  return from ? `${prefix}${from} -> ${to}` : `${prefix}${to}`
}

function formatStructuredCharacterStateChange(rec: Record<string, unknown>): string {
  const name = firstTextField(rec, CHARACTER_NAME_KEYS)
  const parts: string[] = []
  for (const key of CHARACTER_CHANGE_TEXT_KEYS) {
    appendUniquePart(parts, normalizeSnapshotText(rec[key]))
  }
  appendUniquePart(parts, formatCharacterTransition(rec))
  const location = firstTextField(rec, CHARACTER_LOCATION_KEYS)
  if (location) appendUniquePart(parts, `位置：${location}`)
  appendUniquePart(parts, firstTextField(rec, CHARACTER_VITAL_KEYS))
  appendUniquePart(parts, firstTextOrListField(rec, CHARACTER_ABILITY_KEYS))
  const equipment = firstTextOrListField(rec, CHARACTER_EQUIPMENT_KEYS)
  if (equipment) appendUniquePart(parts, `装备：${equipment}`)
  appendUniquePart(parts, firstTextField(rec, CHARACTER_DETAIL_KEYS))

  const body = parts.join("；")
  if (name && body) return `${name}：${body}`
  return name || body
}

/**
 * Issue #183.4：规范化 `characterStateChanges`，同时支持传统字符串数组与结构化对象数组，
 * 统一展开为下游 `parseCharacterStateChange` 与 `memory-rebuild` 可直接消费的 `"角色名：变更描述"` 条目。
 */
function normalizeCharacterStateChanges(value: unknown): string[] {
  const rawItems = Array.isArray(value) ? value : value !== undefined && value !== null ? [value] : []
  const out: string[] = []
  const seen = new Set<string>()
  const push = (entry: string) => {
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }

  for (const item of rawItems) {
    if (typeof item === "string") {
      push(item)
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      push(formatStructuredCharacterStateChange(item as Record<string, unknown>))
    } else {
      push(normalizeSnapshotText(item))
    }
  }
  return out
}

function formatStructuredForeshadowingChange(rec: Record<string, unknown>): string {
  const rawTitle = firstTextField(rec, FORESHADOW_TITLE_KEYS)
  const detailParts: string[] = []
  for (const key of FORESHADOW_DETAIL_KEYS) {
    appendUniquePart(detailParts, normalizeSnapshotText(rec[key]))
  }
  const detail = detailParts.join("；")
  if (!rawTitle && !detail) return ""

  if (rawTitle && FORESHADOW_PREFIX_RE.test(rawTitle)) {
    return detail && !rawTitle.includes(detail) ? `${rawTitle}-${detail}` : rawTitle
  }
  const rawAction = firstTextField(rec, FORESHADOW_ACTION_KEYS).toLowerCase()
  const prefix = FORESHADOW_ACTION_PREFIX[rawAction] ?? "新增伏笔"
  if (rawTitle && detail && detail !== rawTitle) {
    return `${prefix}：${rawTitle}-${detail}`
  }
  return `${prefix}：${rawTitle || detail}`
}

/**
 * Issue #183.4：规范化 `foreshadowingChanges`，同时支持传统字符串数组与结构化对象数组，
 * 统一展开为下游 `parseForeshadowingChange` / `applySubplotChangesToStore` 可直接消费的规范条目。
 */
function normalizeForeshadowingChanges(value: unknown): string[] {
  const rawItems = Array.isArray(value) ? value : value !== undefined && value !== null ? [value] : []
  const out: string[] = []
  const seen = new Set<string>()
  const push = (entry: string) => {
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }

  for (const item of rawItems) {
    if (typeof item === "string") {
      push(item)
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      push(formatStructuredForeshadowingChange(item as Record<string, unknown>))
    } else {
      push(normalizeSnapshotText(item))
    }
  }
  return out
}

const TIMELINE_DATE_KEYS = ["date", "time", "when", "era", "calendarLabel"] as const
const TIMELINE_EVENT_KEYS = ["event", "summary", "description", "detail", "title", "name", "content"] as const

function formatStructuredTimelineEvent(rec: Record<string, unknown>): string {
  const datePart = firstTextField(rec, TIMELINE_DATE_KEYS)
  const eventPart = firstTextField(rec, TIMELINE_EVENT_KEYS)
  if (!datePart && !eventPart) return ""
  if (datePart && eventPart) {
    return eventPart.startsWith(datePart) ? eventPart : `${datePart}：${eventPart}`
  }
  return eventPart || datePart
}

/**
 * #162.3b：规范化 `timelineEvents`，同时兼容传统 `string[]` 与 Rust MCP Schema
 * 声明的结构化对象数组 `{ date?, event?, summary?, description? }[]`。
 */
function normalizeTimelineEvents(value: unknown): string[] {
  const rawItems = Array.isArray(value) ? value : value !== undefined && value !== null ? [value] : []
  const out: string[] = []
  const seen = new Set<string>()
  const push = (entry: string) => {
    const trimmed = entry.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    out.push(trimmed)
  }
  for (const item of rawItems) {
    if (typeof item === "string") {
      push(item)
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      push(formatStructuredTimelineEvent(item as Record<string, unknown>))
    } else {
      push(normalizeSnapshotText(item))
    }
  }
  return out
}

export function normalizeSnapshotList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>
          const named = normalizeSnapshotText(rec.name ?? rec.characterName).trim()
          if (named) return named
        }
        return normalizeSnapshotText(item).trim()
      })
      .filter(Boolean)
  }

  const single = normalizeSnapshotText(value).trim()
  return single ? [single] : []
}

export function normalizeSnapshotAliasRecord(value: unknown): Record<string, string[]> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined

  const aliases = Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .map(([name, rawAliases]) => [name.trim(), normalizeSnapshotList(rawAliases)] as const)
      .filter(([name, names]) => name.length > 0 && names.length > 0),
  )

  return Object.keys(aliases).length > 0 ? aliases : undefined
}

/**
 * F-003 (identity-resolution): build per-character NameAliasMap[] from the
 * snapshot's own characterAliases record. Each entry {canonical, aliases} is
 * fed to alias-resolver.matchesAnyAlias so cognition / character-state folds
 * collapse "菜月昴" / "菜月・昴" / "昴" onto one CharacterCognition entry
 * instead of accumulating three. Empty/absent alias records return undefined
 * so callers fall back to the NFKC path in resolveCanonicalName.
 */
export function buildAliasMapsFromSnapshot(snapshot: ChapterSnapshot): NameAliasMap[] | undefined {
  if (!snapshot.characterAliases) return undefined
  const maps: NameAliasMap[] = []
  for (const [canonical, aliases] of Object.entries(snapshot.characterAliases)) {
    if (!canonical.trim()) continue
    maps.push(buildNameAliasMap(canonical, aliases ?? []))
  }
  return maps.length > 0 ? maps : undefined
}

export function normalizeEntityFlags(value: unknown): Record<string, boolean> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .filter(([key]) => key.trim().length > 0)
      .map(([key, flag]) => [key, Boolean(flag)]),
  )
}

export function normalizeValidationWarnings(value: unknown): ValidationWarning[] | undefined {
  if (!Array.isArray(value)) return undefined
  const warnings = value.flatMap((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return []
    const rawType = (item as { type?: unknown }).type
    const message = normalizeSnapshotText((item as { message?: unknown }).message).trim()
    if (!message) return []
    if (
      rawType === "entity_new"
      || rawType === "canon_conflict"
      || rawType === "truth_authority_conflict"
      || rawType === "validation_failed"
    ) {
      return [{ type: rawType as ValidationWarning["type"], message }]
    }
    return []
  })
  return warnings.length > 0 ? warnings : undefined
}

export function normalizeSnapshotDetailRecord<T extends object>(value: unknown): Record<string, T> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  return value as Record<string, T>
}

/** T3 写端：模态事实三元组清洗（subject/predicate/object 非空字符串才保留）。 */
export function normalizeModalityFacts(value: unknown): ModalityFact[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const out: ModalityFact[] = []
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const raw = item as Record<string, unknown>
    const subject = normalizeSnapshotText(raw.subject)
    const predicate = normalizeSnapshotText(raw.predicate)
    const object = normalizeSnapshotText(raw.object)
    if (!subject || !object) continue
    out.push({ subject, predicate: predicate || "认为", object })
  }
  return out.length > 0 ? out : undefined
}

const VALID_PARTICLE_UPDATE_KINDS = new Set([
  "money",
  "injury",
  "technique",
  "scar",
  "prop",
  "fatigue",
  "secret_mark",
  "artifact",
])

function parseParticleUpdateKind(
  rawKind: unknown,
): SnapshotParticleUpdate["kind"] | undefined {
  if (typeof rawKind !== "string") return undefined
  const normalized = rawKind.trim().toLowerCase()
  return VALID_PARTICLE_UPDATE_KINDS.has(normalized)
    ? (normalized as SnapshotParticleUpdate["kind"])
    : undefined
}

function buildOptionalParticleFields(
  raw: Record<string, unknown>,
): Partial<Pick<SnapshotParticleUpdate, "kind" | "reversible" | "delta" | "note">> {
  const kind = parseParticleUpdateKind(raw.kind)
  const delta = typeof raw.delta === "number" && Number.isFinite(raw.delta) ? raw.delta : undefined
  const reversible = typeof raw.reversible === "boolean" ? raw.reversible : undefined
  const note = normalizeSnapshotText(raw.note) || undefined
  return {
    ...(kind ? { kind } : {}),
    ...(reversible !== undefined ? { reversible } : {}),
    ...(delta !== undefined ? { delta } : {}),
    ...(note ? { note } : {}),
  }
}

function normalizeSingleParticleUpdate(item: unknown): SnapshotParticleUpdate | null {
  if (!item || typeof item !== "object" || Array.isArray(item)) return null
  const raw = item as Record<string, unknown>
  const entity = normalizeSnapshotText(raw.entity ?? raw.character)
  const partOrAspect = normalizeSnapshotText(raw.partOrAspect ?? raw.part ?? raw.name)
  const status = normalizeSnapshotText(raw.status ?? raw.state)
  if (!entity || (!partOrAspect && !status)) return null
  return {
    entity,
    partOrAspect: partOrAspect || status.slice(0, 20),
    status: status || partOrAspect,
    ...buildOptionalParticleFields(raw),
  }
}

/** Issue #80：清洗快照中的显式 `particleUpdates`（兼容 `entity`/`character`、`partOrAspect`/`name`、`status`/`state` 字段别名）。 */
function normalizeParticleUpdates(value: unknown): SnapshotParticleUpdate[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined
  const out: SnapshotParticleUpdate[] = []
  for (const item of value) {
    const normalized = normalizeSingleParticleUpdate(item)
    if (normalized) out.push(normalized)
  }
  return out.length > 0 ? out : undefined
}

const SNAPSHOT_TIMELINE_MODE_ALIASES: Readonly<Record<string, NonNullable<ChapterSnapshot["timelineMode"]>>> = {
  mainline: "mainline",
  main: "mainline",
  主线: "mainline",
  flashback: "flashback",
  memory: "flashback",
  回忆: "flashback",
  闪回: "flashback",
  倒叙: "flashback",
  interlude: "interlude",
  插叙: "interlude",
  过场: "interlude",
  间章: "interlude",
  sidestory: "sidestory",
  side_story: "sidestory",
  "side-story": "sidestory",
  spinoff: "sidestory",
  番外: "sidestory",
  外传: "sidestory",
  支线: "sidestory",
}

/** 规范化章节/快照的 `timelineMode` 字段（零跨层静态依赖 `planning/story-timeline-axis`）。 */
function normalizeSnapshotTimelineMode(
  raw: unknown,
): NonNullable<ChapterSnapshot["timelineMode"]> | undefined {
  if (typeof raw !== "string") return undefined
  const key = raw.trim().toLowerCase()
  return key ? SNAPSHOT_TIMELINE_MODE_ALIASES[key] : undefined
}

/** 从 frontmatter 提取显式声明的 `timelineMode`（兼容 camelCase / snake_case / 别名）。 */
export function extractTimelineModeFromFrontmatter(
  fm: Record<string, unknown> | null | undefined,
): NonNullable<ChapterSnapshot["timelineMode"]> | undefined {
  if (!fm || typeof fm !== "object") return undefined
  const raw = fm.timelineMode ?? fm.timeline_mode ?? fm.timeline ?? fm.storyTimelineMode
  return normalizeSnapshotTimelineMode(raw)
}

/** 判定该 `timelineMode` 是否阻断主线头态写口（`flashback` / `sidestory`）。 */
export function isMainlineHeadProtectedTimelineMode(
  mode: ChapterSnapshot["timelineMode"] | undefined,
): boolean {
  return mode === "flashback" || mode === "sidestory"
}

export function normalizeChapterSnapshot(
  value: unknown,
  fallback: Partial<Pick<ChapterSnapshot, "chapterId" | "chapterNumber">> = {},
): ChapterSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null

  const raw = value as Record<string, unknown>
  const chapterNumber = parseChapterNumber(raw.chapterNumber) ?? fallback.chapterNumber ?? 0
  const normalizedChapterId = normalizeSnapshotText(raw.chapterId).trim()
  const chapterId = normalizedChapterId || fallback.chapterId || `chapter-${chapterNumber}`
  const timelineMode = normalizeSnapshotTimelineMode(raw.timelineMode)

  return {
    chapterId,
    chapterNumber,
    chapterTitle: normalizeSnapshotText(raw.chapterTitle) || undefined,
    summary: normalizeSnapshotText(raw.summary),
    characters: normalizeSnapshotList(raw.characters),
    characterAliases: normalizeSnapshotAliasRecord(raw.characterAliases),
    locations: normalizeSnapshotList(raw.locations),
    organizations: normalizeSnapshotList(raw.organizations),
    items: normalizeSnapshotList(raw.items),
    events: normalizeSnapshotList(raw.events),
    characterStateChanges: normalizeCharacterStateChanges(raw.characterStateChanges),
    relationshipChanges: normalizeSnapshotList(raw.relationshipChanges),
    knowledgeChanges: normalizeKnowledgeChanges(raw.knowledgeChanges),
    foreshadowingChanges: normalizeForeshadowingChanges(raw.foreshadowingChanges),
    newCanonFacts: normalizeSnapshotList(raw.newCanonFacts),
    beliefFacts: normalizeModalityFacts(raw.beliefFacts),
    hypothesisFacts: normalizeModalityFacts(raw.hypothesisFacts),
    timelineEvents: normalizeTimelineEvents(raw.timelineEvents),
    conflicts: normalizeSnapshotList(raw.conflicts),
    endingHook: normalizeSnapshotText(raw.endingHook),
    graphNodes: normalizeSnapshotList(raw.graphNodes),
    graphEdges: normalizeSnapshotList(raw.graphEdges),
    sourceType: raw.sourceType === "chapter" || raw.sourceType === "outline" ? raw.sourceType : undefined,
    sourceSequence: normalizePositiveInteger(raw.sourceSequence),
    revision: normalizePositiveInteger(raw.revision),
    snapshotId: normalizeSnapshotText(raw.snapshotId) || undefined,
    supersedes: normalizeSnapshotText(raw.supersedes) || undefined,
    isHistorical: typeof raw.isHistorical === "boolean" ? raw.isHistorical : undefined,
    entityIsNew: normalizeEntityFlags(raw.entityIsNew),
    validationWarnings: normalizeValidationWarnings(raw.validationWarnings),
    memorySyncedAt: normalizeSnapshotText(raw.memorySyncedAt) || undefined,
    characterDetails: normalizeSnapshotDetailRecord<CharacterDetail>(raw.characterDetails),
    locationDetails: normalizeSnapshotDetailRecord<LocationDetail>(raw.locationDetails),
    organizationDetails: normalizeSnapshotDetailRecord<OrganizationDetail>(raw.organizationDetails),
    itemDetails: normalizeSnapshotDetailRecord<ItemDetail>(raw.itemDetails),
    eventDetails: normalizeSnapshotDetailRecord<EventDetail>(raw.eventDetails),
    // P2-IMP-12 (M3a): POV 人工声明穿透 normalize（编辑面板声明 → 保存/加载
    // 不丢失；空/非字符串 → undefined，旧快照向后兼容）。与 chapter-ingest
    // ChapterSnapshot.povCharacter 同步维护。
    povCharacter: normalizeSnapshotText(raw.povCharacter) || undefined,
    ...(Array.isArray(raw.presentCharacters) && normalizeSnapshotList(raw.presentCharacters).length > 0
      ? { presentCharacters: normalizeSnapshotList(raw.presentCharacters) }
      : {}),
    ...(normalizeParticleUpdates(raw.particleUpdates)
      ? { particleUpdates: normalizeParticleUpdates(raw.particleUpdates) }
      : {}),
    ...(timelineMode ? { timelineMode } : {}),
  }
}

export function inferSnapshotSourceType(snapshot: Pick<ChapterSnapshot, "chapterNumber">): "chapter" | "outline" {
  return snapshot.chapterNumber < 0 ? "outline" : "chapter"
}

export function inferSnapshotSourceSequence(snapshot: Pick<ChapterSnapshot, "chapterNumber">): number {
  return Math.abs(snapshot.chapterNumber)
}

export function buildSnapshotRevisionId(snapshot: Pick<ChapterSnapshot, "chapterId">, revision: number): string {
  return `${snapshot.chapterId}-r${revision}`
}

export function ensureSnapshotIdentity(
  snapshot: ChapterSnapshot,
  overrides: Partial<Pick<ChapterSnapshot, "sourceType" | "sourceSequence" | "revision" | "snapshotId" | "supersedes" | "isHistorical">> = {},
): ChapterSnapshot {
  const sourceType = overrides.sourceType ?? snapshot.sourceType ?? inferSnapshotSourceType(snapshot)
  const sourceSequence = overrides.sourceSequence ?? snapshot.sourceSequence ?? inferSnapshotSourceSequence(snapshot)
  const revision = overrides.revision ?? snapshot.revision ?? 1
  const snapshotId = overrides.snapshotId ?? snapshot.snapshotId ?? buildSnapshotRevisionId(snapshot, revision)

  return {
    ...snapshot,
    sourceType,
    sourceSequence,
    revision,
    snapshotId,
    supersedes: overrides.supersedes ?? snapshot.supersedes,
    isHistorical: overrides.isHistorical ?? snapshot.isHistorical ?? false,
  }
}
