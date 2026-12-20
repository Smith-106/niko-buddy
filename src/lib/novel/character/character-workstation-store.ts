/**
 * character-workstation-store.ts — 角色工作台项目级隔离持久化与正典实体写回真源
 *
 * 持久化：`<projectPath>/.novel/character-workstation.json`（经 `createAtomicJsonStore` + Check #15 单写手约束）。
 * 约束边界：
 * - 多 `projectPath` 严格隔离，严禁跨项目读写全局未隔离存储；
 * - `migrateLegacyWorkstationDrafts` 仅当当前项目 store 为空且旧全局 `localStorage["niko-buddy.workstationDrafts.v1"]`
 *   含有效草稿 JSON 时一次性迁入并清理旧全局键；
 * - Draft-first：日常输入只落 `.novel/character-workstation.json`，仅当用户显式触发
 *   `syncWorkstationDraftToCanonicalEntity` 时才通过 `upsertCharacterEntity` 写入 `wiki/entities/characters/<safe>.md` 并回写 `committedAt`。
 */

import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { upsertCharacterEntity } from "../planning/director-auto-advance"
import { createAtomicJsonStore } from "../projection-store"

export const CHARACTER_WORKSTATION_STORE_VERSION = 1 as const
export const LEGACY_WORKSTATION_DRAFTS_KEY = "niko-buddy.workstationDrafts.v1"

export interface CharacterWorkstationDraftEntry {
  readonly draft: string
  readonly updatedAt: string
  readonly committedAt?: string
}

export interface CharacterWorkstationStore {
  readonly version: 1
  readonly updatedAt: string
  readonly entries: Record<string, CharacterWorkstationDraftEntry>
}

export interface CharacterWorkstationWriteOptions {
  readonly now?: () => string
}

export interface WorkstationCanonicalTarget {
  readonly id: string
  readonly name: string
  readonly category?: string
  readonly description?: string
}

export interface ParsedWorkstationCharacterFields {
  readonly role: string
  readonly desire: string
  readonly flaw: string
}

export interface SyncWorkstationDraftResult {
  readonly entityPath: string
  readonly committedAt: string
  readonly fields: ParsedWorkstationCharacterFields
  readonly store: CharacterWorkstationStore
}

function defaultNowIso(): string {
  return new Date().toISOString()
}

export function createEmptyCharacterWorkstationStore(): CharacterWorkstationStore {
  return {
    version: CHARACTER_WORKSTATION_STORE_VERSION,
    updatedAt: "",
    entries: {},
  }
}

/** 规范化任意 JSON 载荷，过滤非法条目并保留 `committedAt` 时间戳。 */
export function normalizeCharacterWorkstationStore(raw: unknown): CharacterWorkstationStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createEmptyCharacterWorkstationStore()
  }
  const rec = raw as Record<string, unknown>
  const updatedAt = typeof rec.updatedAt === "string" ? rec.updatedAt.trim() : ""
  const rawEntries =
    rec.entries && typeof rec.entries === "object" && !Array.isArray(rec.entries)
      ? (rec.entries as Record<string, unknown>)
      : null
  const entries: Record<string, CharacterWorkstationDraftEntry> = {}
  if (rawEntries) {
    for (const [key, candidate] of Object.entries(rawEntries)) {
      const id = key.trim()
      if (!id || !candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        continue
      }
      const entryRec = candidate as Record<string, unknown>
      if (typeof entryRec.draft !== "string") continue
      const committedAt =
        typeof entryRec.committedAt === "string" && entryRec.committedAt.trim()
          ? entryRec.committedAt.trim()
          : undefined
      entries[id] = {
        draft: entryRec.draft,
        updatedAt: typeof entryRec.updatedAt === "string" ? entryRec.updatedAt : "",
        ...(committedAt ? { committedAt } : {}),
      }
    }
  }
  return {
    version: CHARACTER_WORKSTATION_STORE_VERSION,
    updatedAt,
    entries,
  }
}

/** 从 store 提取按角色 id 分桶的纯草稿映射供工作台组件受控渲染。 */
export function toCharacterWorkstationDraftMap(
  store: CharacterWorkstationStore,
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [id, entry] of Object.entries(store.entries)) {
    result[id] = entry.draft
  }
  return result
}

const characterWorkstationAtomicStore = createAtomicJsonStore<CharacterWorkstationStore>(
  "character-workstation.json",
  createEmptyCharacterWorkstationStore,
)

// 同项目写入串行化队列：防止快速切换角色或连续编辑导致 load-modify-save 相互覆盖。
const writeQueueByProject = new Map<string, Promise<unknown>>()

async function enqueueProjectWrite<T>(
  projectPath: string,
  task: () => Promise<T>,
): Promise<T> {
  const key = normalizePath(projectPath).trim()
  const prev = writeQueueByProject.get(key) ?? Promise.resolve()
  const next = prev.catch((err) => { logger.warn("character-workstation-store", "previous project write failed, continuing queue", { error: toErrorMessage(err) }); return undefined }).then(task)
  writeQueueByProject.set(key, next)
  try {
    return await next
  } finally {
    if (writeQueueByProject.get(key) === next) {
      writeQueueByProject.delete(key)
    }
  }
}

/**
 * fail-open 读取 `<projectPath>/.novel/character-workstation.json`。
 * 空项目路径、文件缺失、损坏 JSON 或读写异常一律降级为空存储。
 */
export async function loadCharacterWorkstationStore(
  projectPath: string,
): Promise<CharacterWorkstationStore> {
  const pp = normalizePath(projectPath).trim()
  if (!pp) {
    return createEmptyCharacterWorkstationStore()
  }
  try {
    const loaded = await characterWorkstationAtomicStore.load(pp)
    return normalizeCharacterWorkstationStore(loaded)
  } catch (err) {
    logger.warn(
      "character-workstation-store",
      `load character workstation store failed, fallback to empty: ${toErrorMessage(err)}`,
    )
    return createEmptyCharacterWorkstationStore()
  }
}

/** 原子保存单个角色的工位草稿至 `<projectPath>/.novel/character-workstation.json`。 */
export async function saveCharacterWorkstationDraft(
  projectPath: string,
  characterId: string,
  draft: string,
  options?: CharacterWorkstationWriteOptions,
): Promise<CharacterWorkstationStore> {
  const pp = normalizePath(projectPath).trim()
  if (!pp) {
    throw new Error("缺少项目路径，无法保存角色工位草稿")
  }
  const id = characterId.trim()
  if (!id) {
    throw new Error("缺少角色标识，无法保存角色工位草稿")
  }
  return enqueueProjectWrite(pp, async () => {
    // DEF-043: RMW 写路径严格读盘，禁止损坏/不可读时把所有其余角色工位草稿覆写清零。
    const current = normalizeCharacterWorkstationStore(
      await characterWorkstationAtomicStore.load(pp),
    )
    const existing = current.entries[id]
    const now = (options?.now ?? defaultNowIso)()
    const next: CharacterWorkstationStore = {
      version: CHARACTER_WORKSTATION_STORE_VERSION,
      updatedAt: now,
      entries: {
        ...current.entries,
        [id]: {
          draft,
          updatedAt: now,
          ...(existing?.committedAt ? { committedAt: existing.committedAt } : {}),
        },
      },
    }
    await characterWorkstationAtomicStore.save(pp, next)
    return next
  })
}

function defaultReadLegacyStorage(): string | null {
  try {
    return typeof localStorage !== "undefined"
      ? localStorage.getItem(LEGACY_WORKSTATION_DRAFTS_KEY)
      : null
  } catch (err) {
    logger.warn("character-workstation-store", "read legacy localStorage failed, fallback null", { error: toErrorMessage(err) })
    return null
  }
}

function defaultRemoveLegacyStorage(): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(LEGACY_WORKSTATION_DRAFTS_KEY)
    }
  } catch (err) {
    // 浏览器存储不可用或受限时记录告警并忽略移除异常
    logger.warn("character-workstation-store", "remove legacy localStorage failed", { error: toErrorMessage(err) })
  }
}

/**
 * 一次性迁移旧全局 `localStorage["niko-buddy.workstationDrafts.v1"]`：
 * 仅当当前项目 store 为空且旧全局键存在有效非空草稿 JSON 时迁入项目级存储并删除旧全局键，
 * 确保后续切换至其它项目时不会串库污染。
 */
export async function migrateLegacyWorkstationDrafts(
  projectPath: string,
  readStorage: () => string | null = defaultReadLegacyStorage,
  removeStorage: () => void = defaultRemoveLegacyStorage,
  options?: CharacterWorkstationWriteOptions,
): Promise<CharacterWorkstationStore> {
  const pp = normalizePath(projectPath).trim()
  if (!pp) {
    return createEmptyCharacterWorkstationStore()
  }
  return enqueueProjectWrite(pp, async () => {
    // DEF-043: 迁移前必须严格确认当前项目 store 状态，避免损坏时误判为空并覆写。
    const current = normalizeCharacterWorkstationStore(
      await characterWorkstationAtomicStore.load(pp),
    )
    if (Object.keys(current.entries).length > 0) {
      return current
    }
    let raw: string | null = null
    try {
      raw = readStorage()
    } catch (err) {
      logger.warn("character-workstation-store", "migrate readStorage failed, keeping current store", { error: toErrorMessage(err) })
      return current
    }
    if (!raw || !raw.trim()) {
      return current
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      logger.warn("character-workstation-store", "migrate legacy JSON.parse failed, keeping current store", { error: toErrorMessage(err) })
      return current
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return current
    }
    const now = (options?.now ?? defaultNowIso)()
    const entries: Record<string, CharacterWorkstationDraftEntry> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const id = key.trim()
      if (!id || typeof value !== "string") continue
      entries[id] = {
        draft: value,
        updatedAt: now,
      }
    }
    if (Object.keys(entries).length === 0) {
      return current
    }
    const next: CharacterWorkstationStore = {
      version: CHARACTER_WORKSTATION_STORE_VERSION,
      updatedAt: now,
      entries,
    }
    await characterWorkstationAtomicStore.save(pp, next)
    try {
      removeStorage()
    } catch (err) {
      // 删除旧键失败不回滚已成功落盘的项目级数据
      logger.warn("character-workstation-store", "migrate removeStorage failed after save", { error: toErrorMessage(err) })
    }
    return next
  })
}

const ROLE_LINE_RE = /^(?:定位|角色定位|身份|role)\s*[:：]\s*(.+)$/i
const DESIRE_LINE_RE = /^(?:欲望|核心欲望|目标|动机|desire)\s*[:：]\s*(.+)$/i
const FLAW_LINE_RE = /^(?:缺陷|性格缺陷|弱点|短板|flaw)\s*[:：]\s*(.+)$/i

/** 从工位草稿文本确定性解析 `role` / `desire` / `flaw`，缺省字段按安全语义兜底。 */
export function parseWorkstationDraftFields(
  item: WorkstationCanonicalTarget,
  draftText: string,
): ParsedWorkstationCharacterFields {
  const defaultRole = item.category?.trim() || "角色"
  let role = ""
  let desire = ""
  let flaw = ""
  const remainder: string[] = []

  for (const rawLine of draftText.replace(/\r/g, "").split("\n")) {
    const cleaned = rawLine.trim().replace(/^[-*•]\s*/, "").trim()
    if (!cleaned) continue
    const roleMatch = cleaned.match(ROLE_LINE_RE)
    if (roleMatch) {
      role = roleMatch[1].trim()
      continue
    }
    const desireMatch = cleaned.match(DESIRE_LINE_RE)
    if (desireMatch) {
      desire = desireMatch[1].trim()
      continue
    }
    const flawMatch = cleaned.match(FLAW_LINE_RE)
    if (flawMatch) {
      flaw = flawMatch[1].trim()
      continue
    }
    remainder.push(cleaned)
  }

  const fallbackDesire =
    remainder.join("；") || item.description?.trim() || draftText.trim()
  return {
    role: role || defaultRole,
    desire: desire || fallbackDesire,
    flaw: flaw || "待补充",
  }
}

/**
 * 显式将角色工位草稿写回正式角色设定（`wiki/entities/characters/<safe>.md`），
 * 写盘成功后在 `.novel/character-workstation.json` 记录当前条目草稿与 `committedAt`。
 */
export async function syncWorkstationDraftToCanonicalEntity(
  projectPath: string,
  item: WorkstationCanonicalTarget,
  draftText: string,
  options?: CharacterWorkstationWriteOptions,
): Promise<SyncWorkstationDraftResult> {
  const pp = normalizePath(projectPath).trim()
  if (!pp) {
    throw new Error("缺少项目路径，无法写入角色设定")
  }
  const id = item.id.trim()
  if (!id) {
    throw new Error("缺少角色标识，无法写入角色设定")
  }
  const name = item.name.trim()
  if (!name) {
    throw new Error("缺少角色名称，无法写入角色设定")
  }
  if (!draftText.trim()) {
    throw new Error("角色工位草稿不能为空，请先填写内容后再写入角色设定")
  }

  return enqueueProjectWrite(pp, async () => {
    const fields = parseWorkstationDraftFields(item, draftText)
    const entityPath = await upsertCharacterEntity(pp, {
      name,
      role: fields.role,
      desire: fields.desire,
      flaw: fields.flaw,
    })
    // DEF-043: 提交后写回工位状态前严格读盘，避免抹除其余角色草稿。
    const current = normalizeCharacterWorkstationStore(
      await characterWorkstationAtomicStore.load(pp),
    )
    const existing = current.entries[id]
    const now = (options?.now ?? defaultNowIso)()
    const nextStore: CharacterWorkstationStore = {
      version: CHARACTER_WORKSTATION_STORE_VERSION,
      updatedAt: now,
      entries: {
        ...current.entries,
        [id]: {
          draft: draftText,
          updatedAt: existing?.updatedAt || now,
          committedAt: now,
        },
      },
    }
    await characterWorkstationAtomicStore.save(pp, nextStore)
    return {
      entityPath,
      committedAt: now,
      fields,
      store: nextStore,
    }
  })
}
