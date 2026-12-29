// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * world-topology.ts — 世界地理拓扑、通行耗时有向图与角色伤势状态表（Issue #116）。
 *
 * 单一写者原子存储：`.novel/world-topology.json`（经 `withProjectLock` + `writeFileAtomic`）。
 * 严格 fail-closed：非 ENOENT 读盘异常或损坏 JSON 显式抛错，绝不静默降级为空覆盖磁盘。
 */

import { createDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { withProjectLock } from "../novel-locks"

const WORLD_TOPOLOGY_SCHEMA_VERSION = 1 as const
export const WORLD_TOPOLOGY_FILE = ".novel/world-topology.json"

export type TravelMode =
  | "foot"
  | "horse"
  | "carriage"
  | "boat"
  | "flight"
  | "teleport"
  | (string & {})

export interface WorldCoordinates {
  x: number
  y: number
  z?: number
}

export interface WorldLocationNode {
  id: string
  name: string
  aliases?: string[]
  region?: string
  coordinates?: WorldCoordinates
  tags?: string[]
}

export interface WorldRouteEdge {
  from: string
  to: string
  travelHours: number
  mode?: TravelMode
  bidirectional?: boolean
  notes?: string
}

export interface InjuryDebuffRecord {
  id: string
  character: string
  condition: string
  startChapter: number
  minRecoveryHours: number
  minRecoveryChapters?: number
  movementMultiplier?: number
  combatPenalty?: number
  resolvedChapter?: number
}

export interface WorldTopologyStore {
  schemaVersion: 1
  locations: WorldLocationNode[]
  routes: WorldRouteEdge[]
  injuryDebuffs: InjuryDebuffRecord[]
  updatedAt: string
}

export interface WorldTopologyPatch {
  locations?: WorldLocationNode[]
  routes?: WorldRouteEdge[]
  injuryDebuffs?: InjuryDebuffRecord[]
}

export interface UpsertWorldTopologyOptions {
  merge?: boolean
  now?: string
}

export interface ShortestTravelOptions {
  movementMultiplier?: number
  allowedModes?: string[]
}

export interface ShortestTravelResult {
  reachable: boolean
  fromId: string | null
  toId: string | null
  hours: number | null
  path: string[]
  modesUsed: string[]
}

const NON_MISSING_IO_RE = /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b/i

export function worldTopologyFilePath(projectPath: string): string {
  const trimmed = projectPath.replace(/[\\/]+$/, "")
  return `${trimmed}/${WORLD_TOPOLOGY_FILE}`
}

export function worldTopologyLockKey(projectPath: string): string {
  const normalizedRoot = normalizePath(projectPath).replace(/\/+$/, "")
  return `world-topology:${normalizedRoot}`
}

export function createEmptyWorldTopologyStore(now = ""): WorldTopologyStore {
  return {
    schemaVersion: WORLD_TOPOLOGY_SCHEMA_VERSION,
    locations: [],
    routes: [],
    injuryDebuffs: [],
    updatedAt: now,
  }
}

function isMissingTopologyError(err: unknown): boolean {
  if (isFileNotFoundError(err)) return true
  if (err instanceof SyntaxError) return false
  const msg = toErrorMessage(err)
  if (NON_MISSING_IO_RE.test(msg)) return false
  return /ENOENT|os error [23]|not found|no such file|does not exist|不存在|找不到|cannot find/i.test(msg)
}

function normalizeKey(value: string): string {
  return value.trim().toLowerCase()
}

function dedupeTrimmedStrings(items: readonly string[] | undefined): string[] | undefined {
  if (!Array.isArray(items)) return undefined
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of items) {
    if (typeof item !== "string") continue
    const trimmed = item.trim()
    const key = trimmed.toLowerCase()
    if (!trimmed || seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out.length > 0 ? out : undefined
}

function sanitizeCoordinates(raw: unknown): WorldCoordinates | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const obj = raw as Record<string, unknown>
  if (typeof obj.x !== "number" || !Number.isFinite(obj.x)) return undefined
  if (typeof obj.y !== "number" || !Number.isFinite(obj.y)) return undefined
  const coords: WorldCoordinates = { x: obj.x, y: obj.y }
  if (typeof obj.z === "number" && Number.isFinite(obj.z)) {
    coords.z = obj.z
  }
  return coords
}

function sanitizeLocation(raw: unknown, index: number): WorldLocationNode {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`world-topology: locations[${index}] 必须是对象`)
  }
  const obj = raw as Record<string, unknown>
  const name = typeof obj.name === "string" ? obj.name.trim() : ""
  if (!name) {
    throw new Error(`world-topology: locations[${index}].name 不能为空`)
  }
  const rawId = typeof obj.id === "string" ? obj.id.trim() : ""
  const id = rawId || name
  const aliases = dedupeTrimmedStrings(obj.aliases as string[] | undefined)
  const region = typeof obj.region === "string" && obj.region.trim() ? obj.region.trim() : undefined
  const coordinates = sanitizeCoordinates(obj.coordinates)
  const tags = dedupeTrimmedStrings(obj.tags as string[] | undefined)
  return {
    id,
    name,
    ...(aliases ? { aliases } : {}),
    ...(region ? { region } : {}),
    ...(coordinates ? { coordinates } : {}),
    ...(tags ? { tags } : {}),
  }
}

function readTrimmedString(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  return typeof val === "string" && val.trim() ? val.trim() : undefined
}

function readOptionalInt(obj: Record<string, unknown>, key: string, min: number): number | undefined {
  const val = obj[key]
  return typeof val === "number" && Number.isInteger(val) && val >= min ? val : undefined
}

function readOptionalFinite(obj: Record<string, unknown>, key: string, min: number, strictMin = false): number | undefined {
  const val = obj[key]
  if (typeof val !== "number" || !Number.isFinite(val)) return undefined
  return strictMin ? (val > min ? val : undefined) : val >= min ? val : undefined
}

function requirePlainObject(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`world-topology: ${label} 必须是对象`)
  }
  return raw as Record<string, unknown>
}

function sanitizeRoute(raw: unknown, index: number): WorldRouteEdge {
  const obj = requirePlainObject(raw, `routes[${index}]`)
  const from = readTrimmedString(obj, "from")
  const to = readTrimmedString(obj, "to")
  if (!from || !to) {
    throw new Error(`world-topology: routes[${index}] 必须提供非空 from 与 to`)
  }
  const travelHours = readOptionalFinite(obj, "travelHours", 0)
  if (travelHours === undefined) {
    throw new Error(`world-topology: routes[${index}].travelHours 必须为非负有限数值`)
  }
  const mode = readTrimmedString(obj, "mode")
  const notes = readTrimmedString(obj, "notes")
  return {
    from,
    to,
    travelHours,
    ...(mode ? { mode } : {}),
    ...(typeof obj.bidirectional === "boolean" ? { bidirectional: obj.bidirectional } : {}),
    ...(notes ? { notes } : {}),
  }
}

function sanitizeInjuryDebuff(raw: unknown, index: number): InjuryDebuffRecord {
  const obj = requirePlainObject(raw, `injuryDebuffs[${index}]`)
  const character = readTrimmedString(obj, "character")
  const condition = readTrimmedString(obj, "condition")
  if (!character || !condition) {
    throw new Error(`world-topology: injuryDebuffs[${index}] 必须提供非空 character 与 condition`)
  }
  const startChapter = readOptionalInt(obj, "startChapter", 1)
  if (startChapter === undefined) {
    throw new Error(`world-topology: injuryDebuffs[${index}].startChapter 必须为正整数`)
  }
  const minRecoveryHours = readOptionalFinite(obj, "minRecoveryHours", 0)
  if (minRecoveryHours === undefined) {
    throw new Error(`world-topology: injuryDebuffs[${index}].minRecoveryHours 必须为非负有限数值`)
  }
  const id = readTrimmedString(obj, "id") ?? `${character}:${condition}:${startChapter}`
  const minRecoveryChapters = readOptionalInt(obj, "minRecoveryChapters", 0)
  const movementMultiplier = readOptionalFinite(obj, "movementMultiplier", 0, true)
  const combatPenalty = readOptionalFinite(obj, "combatPenalty", 0)
  const resolvedChapter = readOptionalInt(obj, "resolvedChapter", 1)
  return {
    id,
    character,
    condition,
    startChapter,
    minRecoveryHours,
    ...(minRecoveryChapters !== undefined ? { minRecoveryChapters } : {}),
    ...(movementMultiplier !== undefined ? { movementMultiplier } : {}),
    ...(combatPenalty !== undefined ? { combatPenalty } : {}),
    ...(resolvedChapter !== undefined ? { resolvedChapter } : {}),
  }
}

function normalizeTopologyStore(raw: unknown): WorldTopologyStore {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Corrupt ${WORLD_TOPOLOGY_FILE}: root must be a JSON object`)
  }
  const obj = raw as Record<string, unknown>
  if (obj.schemaVersion !== undefined && obj.schemaVersion !== WORLD_TOPOLOGY_SCHEMA_VERSION) {
    throw new Error(`Corrupt ${WORLD_TOPOLOGY_FILE}: unsupported schemaVersion ${String(obj.schemaVersion)}`)
  }
  if (obj.locations !== undefined && !Array.isArray(obj.locations)) {
    throw new Error(`Corrupt ${WORLD_TOPOLOGY_FILE}: locations must be an array`)
  }
  if (obj.routes !== undefined && !Array.isArray(obj.routes)) {
    throw new Error(`Corrupt ${WORLD_TOPOLOGY_FILE}: routes must be an array`)
  }
  if (obj.injuryDebuffs !== undefined && !Array.isArray(obj.injuryDebuffs)) {
    throw new Error(`Corrupt ${WORLD_TOPOLOGY_FILE}: injuryDebuffs must be an array`)
  }
  return {
    schemaVersion: WORLD_TOPOLOGY_SCHEMA_VERSION,
    locations: Array.isArray(obj.locations) ? obj.locations.map(sanitizeLocation) : [],
    routes: Array.isArray(obj.routes) ? obj.routes.map(sanitizeRoute) : [],
    injuryDebuffs: Array.isArray(obj.injuryDebuffs) ? obj.injuryDebuffs.map(sanitizeInjuryDebuff) : [],
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : "",
  }
}

export function parseWorldTopologyRaw(raw: string): WorldTopologyStore {
  if (!raw || !raw.trim()) {
    logger.warn("world-topology", "Empty world-topology.json (fail-closed)")
    throw new Error(`Corrupt ${WORLD_TOPOLOGY_FILE}: file is empty`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown
  } catch (err) {
    const detail = toErrorMessage(err)
    logger.warn("world-topology", "Corrupt world-topology.json (fail-closed)", {
      error: detail,
    })
    throw new Error(`Corrupt ${WORLD_TOPOLOGY_FILE}: ${detail}`)
  }
  return normalizeTopologyStore(parsed)
}

async function readWorldTopologyUnlocked(projectPath: string): Promise<WorldTopologyStore> {
  const filePath = worldTopologyFilePath(projectPath)
  let raw: string
  try {
    raw = await readFile(filePath)
  } catch (err) {
    if (isMissingTopologyError(err)) {
      return createEmptyWorldTopologyStore()
    }
    const detail = toErrorMessage(err)
    logger.warn("world-topology", "Failed to read world-topology.json (fail-closed)", {
      projectPath,
      error: detail,
    })
    throw new Error(`Failed to read ${WORLD_TOPOLOGY_FILE}: ${detail}`)
  }
  return parseWorldTopologyRaw(raw)
}

async function writeWorldTopologyUnlocked(
  projectPath: string,
  store: WorldTopologyStore,
): Promise<void> {
  const trimmed = projectPath.replace(/[\\/]+$/, "")
  await createDirectory(`${trimmed}/.novel`)
  await writeFileAtomic(worldTopologyFilePath(projectPath), JSON.stringify(store, null, 2))
}

export async function loadWorldTopology(projectPath: string): Promise<WorldTopologyStore> {
  return readWorldTopologyUnlocked(projectPath)
}

export async function saveWorldTopology(
  projectPath: string,
  store: WorldTopologyStore,
): Promise<void> {
  const normalized = normalizeTopologyStore(store)
  await withProjectLock(worldTopologyLockKey(projectPath), async () => {
    await writeWorldTopologyUnlocked(projectPath, normalized)
  })
}

function mergeLocations(
  existing: readonly WorldLocationNode[],
  incoming: readonly WorldLocationNode[],
): WorldLocationNode[] {
  const byId = new Map<string, WorldLocationNode>()
  for (const loc of existing) {
    byId.set(normalizeKey(loc.id), { ...loc })
  }
  for (const item of incoming) {
    const key = normalizeKey(item.id)
    const prev = byId.get(key)
    if (!prev) {
      byId.set(key, item)
      continue
    }
    const mergedAliases = dedupeTrimmedStrings([...(prev.aliases ?? []), ...(item.aliases ?? [])])
    const mergedTags = dedupeTrimmedStrings([...(prev.tags ?? []), ...(item.tags ?? [])])
    byId.set(key, {
      ...prev,
      ...item,
      ...(mergedAliases ? { aliases: mergedAliases } : {}),
      ...(mergedTags ? { tags: mergedTags } : {}),
    })
  }
  return [...byId.values()]
}

function routeCompositeKey(route: WorldRouteEdge): string {
  const modeKey = normalizeKey(route.mode ?? "foot")
  return `${normalizeKey(route.from)}::${normalizeKey(route.to)}::${modeKey}`
}

function mergeRoutes(
  existing: readonly WorldRouteEdge[],
  incoming: readonly WorldRouteEdge[],
): WorldRouteEdge[] {
  const byKey = new Map<string, WorldRouteEdge>()
  for (const r of existing) {
    byKey.set(routeCompositeKey(r), { ...r })
  }
  for (const r of incoming) {
    byKey.set(routeCompositeKey(r), { ...r })
  }
  return [...byKey.values()]
}

function mergeInjuryDebuffs(
  existing: readonly InjuryDebuffRecord[],
  incoming: readonly InjuryDebuffRecord[],
): InjuryDebuffRecord[] {
  const byId = new Map<string, InjuryDebuffRecord>()
  for (const d of existing) {
    byId.set(normalizeKey(d.id), { ...d })
  }
  for (const d of incoming) {
    const key = normalizeKey(d.id)
    const prev = byId.get(key)
    byId.set(key, prev ? { ...prev, ...d } : { ...d })
  }
  return [...byId.values()]
}

export async function upsertWorldTopology(
  projectPath: string,
  patch: WorldTopologyPatch,
  options: UpsertWorldTopologyOptions = {},
): Promise<WorldTopologyStore> {
  const merge = options.merge !== false
  const now = options.now ?? new Date().toISOString()
  const sanitizedLocations = patch.locations ? patch.locations.map(sanitizeLocation) : undefined
  const sanitizedRoutes = patch.routes ? patch.routes.map(sanitizeRoute) : undefined
  const sanitizedDebuffs = patch.injuryDebuffs
    ? patch.injuryDebuffs.map(sanitizeInjuryDebuff)
    : undefined

  return withProjectLock(worldTopologyLockKey(projectPath), async () => {
    const current = merge
      ? await readWorldTopologyUnlocked(projectPath)
      : createEmptyWorldTopologyStore(now)

    const next: WorldTopologyStore = {
      schemaVersion: WORLD_TOPOLOGY_SCHEMA_VERSION,
      locations: sanitizedLocations
        ? merge
          ? mergeLocations(current.locations, sanitizedLocations)
          : sanitizedLocations
        : current.locations,
      routes: sanitizedRoutes
        ? merge
          ? mergeRoutes(current.routes, sanitizedRoutes)
          : sanitizedRoutes
        : current.routes,
      injuryDebuffs: sanitizedDebuffs
        ? merge
          ? mergeInjuryDebuffs(current.injuryDebuffs, sanitizedDebuffs)
          : sanitizedDebuffs
        : current.injuryDebuffs,
      updatedAt: now,
    }
    await writeWorldTopologyUnlocked(projectPath, next)
    return next
  })
}

function buildLocationLookup(topology: WorldTopologyStore): Map<string, string> {
  const lookup = new Map<string, string>()
  for (const loc of topology.locations) {
    lookup.set(normalizeKey(loc.id), loc.id)
    lookup.set(normalizeKey(loc.name), loc.id)
    for (const alias of loc.aliases ?? []) {
      const aliasKey = normalizeKey(alias)
      if (aliasKey && !lookup.has(aliasKey)) {
        lookup.set(aliasKey, loc.id)
      }
    }
  }
  return lookup
}

export function resolveLocationId(
  topology: WorldTopologyStore,
  nameOrAlias: string,
): string | null {
  const key = normalizeKey(nameOrAlias)
  if (!key) return null
  const lookup = buildLocationLookup(topology)
  return lookup.get(key) ?? null
}

interface AdjacencyEdge {
  to: string
  hours: number
  mode: string
}

function buildAdjacencyGraph(
  topology: WorldTopologyStore,
  lookup: Map<string, string>,
  allowedModes: Set<string> | null,
): Map<string, AdjacencyEdge[]> {
  const adj = new Map<string, AdjacencyEdge[]>()
  const pushEdge = (from: string, to: string, hours: number, mode: string) => {
    const list = adj.get(from) ?? []
    list.push({ to, hours, mode })
    adj.set(from, list)
  }

  for (const route of topology.routes) {
    const mode = route.mode ?? "foot"
    if (allowedModes && !allowedModes.has(normalizeKey(mode))) continue
    const fromId = lookup.get(normalizeKey(route.from)) ?? route.from.trim()
    const toId = lookup.get(normalizeKey(route.to)) ?? route.to.trim()
    pushEdge(fromId, toId, route.travelHours, mode)
    if (route.bidirectional === true) {
      pushEdge(toId, fromId, route.travelHours, mode)
    }
  }
  return adj
}

function reconstructPath(
  prev: Map<string, { node: string; mode: string }>,
  startId: string,
  endId: string,
): { path: string[]; modesUsed: string[] } {
  const path: string[] = [endId]
  const modesUsed: string[] = []
  let cursor = endId
  while (cursor !== startId) {
    const step = prev.get(cursor)
    if (!step) break
    modesUsed.push(step.mode)
    path.push(step.node)
    cursor = step.node
  }
  path.reverse()
  modesUsed.reverse()
  return { path, modesUsed }
}

function pickClosestFrontierNode(
  frontier: ReadonlySet<string>,
  dist: ReadonlyMap<string, number>,
): { node: string | null; bestDist: number } {
  let current: string | null = null
  let bestDist = Number.POSITIVE_INFINITY
  for (const node of frontier) {
    const d = dist.get(node) ?? Number.POSITIVE_INFINITY
    if (d < bestDist) {
      bestDist = d
      current = node
    }
  }
  return { node: current, bestDist }
}

function runDijkstra(
  adj: ReadonlyMap<string, AdjacencyEdge[]>,
  fromId: string,
  toId: string,
  multiplier: number,
): { dist: Map<string, number>; prev: Map<string, { node: string; mode: string }> } {
  const dist = new Map<string, number>([[fromId, 0]])
  const prev = new Map<string, { node: string; mode: string }>()
  const visited = new Set<string>()
  const frontier = new Set<string>([fromId])

  while (frontier.size > 0) {
    const { node: current, bestDist } = pickClosestFrontierNode(frontier, dist)
    if (current === null) break
    frontier.delete(current)
    if (current === toId) break
    visited.add(current)

    for (const edge of adj.get(current) ?? []) {
      if (visited.has(edge.to)) continue
      const candidate = bestDist + edge.hours * multiplier
      if (candidate < (dist.get(edge.to) ?? Number.POSITIVE_INFINITY)) {
        dist.set(edge.to, candidate)
        prev.set(edge.to, { node: current, mode: edge.mode })
        frontier.add(edge.to)
      }
    }
  }
  return { dist, prev }
}

/**
 * 基于 Dijkstra 计算两点之间的最短通行耗时与路径（大小写无关解析别名）。
 */
export function findShortestTravelPath(
  topology: WorldTopologyStore,
  fromName: string,
  toName: string,
  options: ShortestTravelOptions = {},
): ShortestTravelResult {
  const multiplier =
    typeof options.movementMultiplier === "number" &&
    Number.isFinite(options.movementMultiplier) &&
    options.movementMultiplier > 0
      ? options.movementMultiplier
      : 1

  const allowedModes =
    Array.isArray(options.allowedModes) && options.allowedModes.length > 0
      ? new Set(options.allowedModes.map(normalizeKey).filter(Boolean))
      : null

  const lookup = buildLocationLookup(topology)
  const fromId = lookup.get(normalizeKey(fromName)) ?? (fromName.trim() || null)
  const toId = lookup.get(normalizeKey(toName)) ?? (toName.trim() || null)
  if (!fromId || !toId) {
    return { reachable: false, fromId, toId, hours: null, path: [], modesUsed: [] }
  }
  if (normalizeKey(fromId) === normalizeKey(toId)) {
    return { reachable: true, fromId, toId, hours: 0, path: [fromId], modesUsed: [] }
  }

  const adj = buildAdjacencyGraph(topology, lookup, allowedModes)
  const { dist, prev } = runDijkstra(adj, fromId, toId, multiplier)
  const finalDist = dist.get(toId)
  if (finalDist === undefined) {
    return { reachable: false, fromId, toId, hours: null, path: [], modesUsed: [] }
  }
  const roundedHours = Math.round(finalDist * 1000) / 1000
  const { path, modesUsed } = reconstructPath(prev, fromId, toId)
  return { reachable: true, fromId, toId, hours: roundedHours, path, modesUsed }
}

/**
 * 返回两点间最短通行小时数；不可达返回 `null`。
 */
export function shortestTravelHours(
  topology: WorldTopologyStore,
  fromName: string,
  toName: string,
  options: ShortestTravelOptions = {},
): number | null {
  return findShortestTravelPath(topology, fromName, toName, options).hours
}
