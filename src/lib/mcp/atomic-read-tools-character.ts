// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * atomic-read-tools-character.ts — `character.read` 只读 MCP 工具实现。
 */

import { readFile } from "@/commands/fs"
import { listEntityFiles } from "@/lib/novel/canon"
import {
  excludeDeadFromCast,
  getCharacterAuraBindings,
  listBindableNovelCharacters,
  listCharacterAuras,
  loadCharacterStates,
  type CharacterAura,
  type CharacterAuraBinding,
  type CharacterState,
  type CharacterStateStore,
  type EmotionState,
} from "@/lib/novel/character"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import {
  ATOMIC_READ_MAX_OFFSET,
  CHARACTER_READ_MAX_QUERY_CHARS,
  assertObjectParams,
  assertProjectPath,
  CONTROL_CHAR_RE,
  DEFAULT_PAGE_LIMIT,
  MAX_ENTITY_MARKDOWN_CHARS,
  MAX_PAGE_LIMIT,
  READ_ONLY_META,
  readOptionalBoolean,
  readOptionalIntInRange,
  readOptionalNonEmptyString,
} from "./atomic-read-tools-shared"

const CHARACTER_READ_KEYS = new Set([
  "name",
  "query",
  "aliveOnly",
  "includeAura",
  "includeState",
  "includeRelationships",
  "offset",
  "limit",
])

export interface CharacterReadDeps {
  loadCharacterStates: (projectPath: string) => Promise<CharacterStateStore>
  listBindableNovelCharacters: (projectPath: string) => Promise<string[]>
  getCharacterAuraBindings: (projectPath: string) => Promise<CharacterAuraBinding[]>
  listCharacterAuras: (projectPath: string) => Promise<CharacterAura[]>
  listEntityFiles: (projectPath: string) => Promise<Array<{ name: string; path: string }>>
  readFileText: (path: string) => Promise<string>
}

export interface CharacterReadStateProjection {
  currentLocation: string
  status: string
  equipment: string[]
  abilities: string[]
  lastUpdatedChapter: number
  lastUpdatedAt: string
  lastSeenChapter?: number
  emotion?: EmotionState
  relationships?: Record<string, string>
}

export interface CharacterReadAuraProjection {
  binding: CharacterAuraBinding
  aura: {
    id: string
    name: string
    builtIn: boolean
    category: string | null
    sourceNote: string
    styleDescription: string
    behaviorRules: string
    boundaries: string
    expressionDna?: string
    mentalModel?: string
    decisionHeuristics?: string
    valueAntiPatterns?: string
    honestyBoundaries?: string
  } | null
}

export interface CharacterReadRecord {
  name: string
  alive: boolean
  deathChapter: number | null
  bindable: boolean
  entityPath: string | null
  aliases: string[]
  state?: CharacterReadStateProjection | null
  relationships?: Record<string, string>
  aura?: CharacterReadAuraProjection | null
  entityMarkdown?: string | null
}

export interface CharacterReadResult {
  projectPath: string
  total: number
  filteredTotal: number
  offset: number
  limit: number
  hasMore: boolean
  lastUpdated: string
  warnings: string[]
  characters: CharacterReadRecord[]
  meta: typeof READ_ONLY_META
}

interface CharacterReadIndexes {
  allDisplayNames: string[]
  stateByLower: Map<string, CharacterState>
  bindableLowerSet: Set<string>
  bindingByLower: Map<string, CharacterAuraBinding>
  entityPathByLower: Map<string, string>
  aurasById: Map<string, CharacterAura>
}

function validateSafeCharacterName(raw: unknown, toolName: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error(`${toolName} 的 name 必须是非空字符串`)
  }
  const trimmed = raw.trim()
  if (trimmed.length > 128) {
    throw new Error(`${toolName} 的 name 超过 128 字符上限`)
  }
  if (
    trimmed.includes("/")
    || trimmed.includes("\\")
    || trimmed.includes("..")
    || trimmed.includes("\0")
    || CONTROL_CHAR_RE.test(trimmed)
  ) {
    throw new Error(`${toolName} 的 name 非法（禁止路径分隔符、.. 或控制字符）：${trimmed}`)
  }
  return trimmed
}

function projectCharacterAura(
  binding: CharacterAuraBinding | undefined,
  aurasById: ReadonlyMap<string, CharacterAura>,
): CharacterReadAuraProjection | null {
  if (!binding) return null
  const aura = aurasById.get(binding.auraId)
  return {
    binding,
    aura: aura
      ? {
          id: aura.id,
          name: aura.name,
          builtIn: aura.builtIn,
          category: aura.category ?? null,
          sourceNote: aura.sourceNote,
          styleDescription: aura.styleDescription,
          behaviorRules: aura.behaviorRules,
          boundaries: aura.boundaries,
          ...(aura.expressionDna ? { expressionDna: aura.expressionDna } : {}),
          ...(aura.mentalModel ? { mentalModel: aura.mentalModel } : {}),
          ...(aura.decisionHeuristics ? { decisionHeuristics: aura.decisionHeuristics } : {}),
          ...(aura.valueAntiPatterns ? { valueAntiPatterns: aura.valueAntiPatterns } : {}),
          ...(aura.honestyBoundaries ? { honestyBoundaries: aura.honestyBoundaries } : {}),
        }
      : null,
  }
}

async function loadCharacterReadInputs(
  projectPath: string,
  deps: CharacterReadDeps,
  includeAura: boolean,
  warnings: string[],
) {
  return Promise.all([
    deps.loadCharacterStates(projectPath).catch(() => {
      // 脱敏告警：绝不泄露损坏 JSON 原文或内部堆栈
      warnings.push("character-states.json 不可读或已损坏，已降级为空状态表。")
      return { characters: [] as CharacterState[], lastUpdated: "" }
    }),
    deps.listBindableNovelCharacters(projectPath).catch(() => {
      warnings.push("可绑定角色列表扫描降级为空。")
      return [] as string[]
    }),
    deps.getCharacterAuraBindings(projectPath).catch(() => {
      warnings.push("角色灵魂绑定读取降级为空。")
      return [] as CharacterAuraBinding[]
    }),
    includeAura
      ? deps.listCharacterAuras(projectPath).catch(() => {
          warnings.push("角色灵魂库读取降级为空。")
          return [] as CharacterAura[]
        })
      : Promise.resolve([] as CharacterAura[]),
    deps.listEntityFiles(projectPath).catch((err) => {
      logger.warn("mcp:character.read", "listEntityFiles fallback to empty", {
        error: toErrorMessage(err),
      })
      return [] as Array<{ name: string; path: string }>
    }),
  ])
}

function collectCharacterReadIndexes(
  stateStore: CharacterStateStore,
  bindableNames: string[],
  bindings: CharacterAuraBinding[],
  auras: CharacterAura[],
  entityFiles: Array<{ name: string; path: string }>,
): CharacterReadIndexes {
  const stateByLower = new Map<string, CharacterState>()
  const canonicalDisplayByLower = new Map<string, string>()

  const registerName = (rawName: string): string => {
    const trimmed = rawName.trim()
    const key = trimmed.toLowerCase()
    if (!canonicalDisplayByLower.has(key)) {
      canonicalDisplayByLower.set(key, trimmed)
    }
    return canonicalDisplayByLower.get(key)!
  }

  for (const state of stateStore.characters ?? []) {
    if (!state?.characterName?.trim()) continue
    const display = registerName(state.characterName)
    stateByLower.set(display.toLowerCase(), state)
  }

  const bindableLowerSet = new Set<string>()
  for (const bName of bindableNames) {
    if (!bName?.trim()) continue
    const display = registerName(bName)
    bindableLowerSet.add(display.toLowerCase())
  }

  const bindingByLower = new Map<string, CharacterAuraBinding>()
  for (const binding of bindings) {
    if (!binding?.characterName?.trim()) continue
    const display = registerName(binding.characterName)
    bindingByLower.set(display.toLowerCase(), binding)
  }

  const entityPathByLower = new Map<string, string>()
  for (const file of entityFiles) {
    const normPath = normalizePath(file.path)
    const inCharactersDir = /\/entities\/characters\//i.test(normPath)
    const lower = file.name.trim().toLowerCase()
    if (!lower) continue
    if (inCharactersDir) {
      registerName(file.name)
      entityPathByLower.set(lower, normPath)
    } else if (canonicalDisplayByLower.has(lower) && !entityPathByLower.has(lower)) {
      entityPathByLower.set(lower, normPath)
    }
  }

  const aurasById = new Map<string, CharacterAura>()
  for (const aura of auras) {
    aurasById.set(aura.id, aura)
  }

  return {
    allDisplayNames: [...canonicalDisplayByLower.values()],
    stateByLower,
    bindableLowerSet,
    bindingByLower,
    entityPathByLower,
    aurasById,
  }
}

function toCharacterReadRecord(
  displayName: string,
  indexes: CharacterReadIndexes,
  deadLowerSet: ReadonlySet<string>,
  options: { includeState: boolean; includeRelationships: boolean; includeAura: boolean },
): CharacterReadRecord {
  const lower = displayName.toLowerCase()
  const state = indexes.stateByLower.get(lower)
  const binding = indexes.bindingByLower.get(lower)
  const aliases = Array.isArray(binding?.aliases)
    ? binding.aliases.filter((a) => typeof a === "string" && a.trim().length > 0)
    : []

  const record: CharacterReadRecord = {
    name: displayName,
    alive: !deadLowerSet.has(lower),
    deathChapter: typeof state?.deathChapter === "number" ? state.deathChapter : null,
    bindable: indexes.bindableLowerSet.has(lower),
    entityPath: indexes.entityPathByLower.get(lower) ?? null,
    aliases,
  }

  if (options.includeState) {
    record.state = state
      ? {
          currentLocation: state.currentLocation,
          status: state.status,
          equipment: Array.isArray(state.equipment) ? [...state.equipment] : [],
          abilities: Array.isArray(state.abilities) ? [...state.abilities] : [],
          lastUpdatedChapter: state.lastUpdatedChapter,
          lastUpdatedAt: state.lastUpdatedAt,
          ...(typeof state.lastSeenChapter === "number" ? { lastSeenChapter: state.lastSeenChapter } : {}),
          ...(state.emotion ? { emotion: { ...state.emotion } } : {}),
          ...(options.includeRelationships ? { relationships: { ...(state.relationships ?? {}) } } : {}),
        }
      : null
  }

  if (options.includeRelationships) {
    record.relationships = { ...(state?.relationships ?? {}) }
  }

  if (options.includeAura) {
    record.aura = projectCharacterAura(binding, indexes.aurasById)
  }

  return record
}

function filterAndSortCharacterRecords(
  records: CharacterReadRecord[],
  stateByLower: ReadonlyMap<string, CharacterState>,
  name: string | undefined,
  query: string | undefined,
  aliveOnly: boolean,
): CharacterReadRecord[] {
  let filtered = records
  if (name !== undefined) {
    const nameLower = name.toLowerCase()
    const exact = records.filter((r) => r.name === name)
    filtered = exact.length > 0
      ? exact
      : records.filter(
          (r) =>
            r.name.toLowerCase() === nameLower
            || r.aliases.some((alias) => alias.toLowerCase() === nameLower),
        )
  }

  if (query !== undefined) {
    const needle = query.toLowerCase()
    filtered = filtered.filter((r) => {
      if (r.name.toLowerCase().includes(needle)) return true
      if (r.aliases.some((alias) => alias.toLowerCase().includes(needle))) return true
      const state = stateByLower.get(r.name.toLowerCase())
      if (state) {
        if ((state.currentLocation ?? "").toLowerCase().includes(needle)) return true
        if ((state.status ?? "").toLowerCase().includes(needle)) return true
        if ((state.abilities ?? []).some((a) => a.toLowerCase().includes(needle))) return true
        if ((state.equipment ?? []).some((e) => e.toLowerCase().includes(needle))) return true
      }
      return Boolean(r.aura?.aura?.name.toLowerCase().includes(needle))
    })
  }

  if (aliveOnly) {
    filtered = filtered.filter((r) => r.alive)
  }

  return [...filtered].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
}

async function hydrateMatchedEntityMarkdown(
  paged: CharacterReadRecord[],
  deps: CharacterReadDeps,
  warnings: string[],
): Promise<void> {
  // 单角色精确查询时并发读回其实体页 Markdown（只读、上限截断，并保持 warnings 确定性顺序）
  const hydrated = await Promise.all(
    paged.map(async (item) => {
      if (!item.entityPath) {
        return { item, markdown: null as string | null, warning: null as string | null }
      }
      try {
        const md = await deps.readFileText(item.entityPath)
        return {
          item,
          markdown: md.length > MAX_ENTITY_MARKDOWN_CHARS ? md.slice(0, MAX_ENTITY_MARKDOWN_CHARS) : md,
          warning: null as string | null,
        }
      } catch (err) {
        logger.warn("mcp:character.read", "hydrateMatchedEntityMarkdown read failed", {
          name: item.name,
          error: toErrorMessage(err),
        })
        return {
          item,
          markdown: null as string | null,
          warning: `角色实体文件读取失败：${item.name}`,
        }
      }
    }),
  )
  for (const entry of hydrated) {
    entry.item.entityMarkdown = entry.markdown
    if (entry.warning) warnings.push(entry.warning)
  }
}

export async function runCharacterRead(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<CharacterReadDeps>,
): Promise<CharacterReadResult> {
  const toolName = "character.read"
  assertProjectPath(projectPath, toolName)
  assertObjectParams(params, CHARACTER_READ_KEYS, toolName)

  const name = validateSafeCharacterName(params.name, toolName)
  const query = readOptionalNonEmptyString(params, "query", toolName, CHARACTER_READ_MAX_QUERY_CHARS)
  const aliveOnly = readOptionalBoolean(params, "aliveOnly", toolName) ?? false
  const includeAura = readOptionalBoolean(params, "includeAura", toolName) ?? (name !== undefined)
  const includeState = readOptionalBoolean(params, "includeState", toolName) ?? true
  const includeRelationships = readOptionalBoolean(params, "includeRelationships", toolName) ?? true
  const offset = readOptionalIntInRange(params, "offset", 0, ATOMIC_READ_MAX_OFFSET, toolName) ?? 0
  const limit = readOptionalIntInRange(params, "limit", 1, MAX_PAGE_LIMIT, toolName) ?? DEFAULT_PAGE_LIMIT

  const deps: CharacterReadDeps = {
    loadCharacterStates,
    listBindableNovelCharacters,
    getCharacterAuraBindings,
    listCharacterAuras,
    listEntityFiles,
    readFileText: readFile,
    ...depsOverrides,
  }

  const warnings: string[] = []
  const [stateStore, bindableNames, bindings, auras, entityFiles] =
    await loadCharacterReadInputs(projectPath, deps, includeAura, warnings)

  const indexes = collectCharacterReadIndexes(
    stateStore,
    bindableNames,
    bindings,
    auras,
    entityFiles,
  )
  const { excluded: deadNames } = excludeDeadFromCast(indexes.allDisplayNames, stateStore)
  const deadLowerSet = new Set(deadNames.map((n) => n.toLowerCase()))

  const records = indexes.allDisplayNames.map((displayName) =>
    toCharacterReadRecord(displayName, indexes, deadLowerSet, {
      includeState,
      includeRelationships,
      includeAura,
    }),
  )

  const filtered = filterAndSortCharacterRecords(records, indexes.stateByLower, name, query, aliveOnly)
  const paged = filtered.slice(offset, offset + limit)
  const hasMore = offset + paged.length < filtered.length

  if (name !== undefined) {
    await hydrateMatchedEntityMarkdown(paged, deps, warnings)
  }

  return {
    projectPath,
    total: records.length,
    filteredTotal: filtered.length,
    offset,
    limit,
    hasMore,
    lastUpdated: stateStore.lastUpdated ?? "",
    warnings,
    characters: paged,
    meta: READ_ONLY_META,
  }
}
