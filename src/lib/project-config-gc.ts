import { getStore } from "@/lib/web-store"
import { normalizePath } from "@/lib/path-utils"
import {
  canonicalProjectPath,
  loadRegistry,
  pruneStaleProjects,
  type ProjectRegistryEntry,
} from "@/lib/project-identity"
import type { WikiProject } from "@/types/wiki"

export const RECENT_PROJECTS_KEY = "recentProjects"
export const LAST_PROJECT_KEY = "lastProject"
export const SCHEDULED_IMPORT_KEY_PREFIX = "scheduledImportConfig:"
export const PROJECT_OUTPUT_LANGUAGE_KEY = "projectOutputLanguages"
export const PROJECT_FILE_SYNC_KEY = "projectFileSyncEnabled"
export const SOURCE_WATCH_CONFIG_KEY = "sourceWatchConfig"
export const PROJECT_NOVEL_MODE_KEY = "projectNovelModes"
export const PROJECT_REVISION_FEEDBACK_WINDOW_CONFIG_KEY = "projectRevisionFeedbackWindowConfigs"
export const PROJECT_NOVEL_CONFIG_KEY = "projectNovelConfigs"
export const PROJECT_RERANK_CONFIG_KEY = "projectRerankConfigs"

export const PER_PROJECT_CONFIG_MAP_KEYS = [
  PROJECT_OUTPUT_LANGUAGE_KEY,
  PROJECT_FILE_SYNC_KEY,
  SOURCE_WATCH_CONFIG_KEY,
  PROJECT_NOVEL_MODE_KEY,
  PROJECT_REVISION_FEEDBACK_WINDOW_CONFIG_KEY,
  PROJECT_NOVEL_CONFIG_KEY,
  PROJECT_RERANK_CONFIG_KEY,
] as const

export interface PurgeProjectConfigTarget {
  projectId?: string
  projectIds?: readonly string[]
  projectPath?: string
  projectPaths?: readonly string[]
}

export interface PruneOrphanedProjectConfigsOptions {
  activeIds?: Iterable<string>
  activePaths?: Iterable<string>
  stalePaths?: Iterable<string>
  knownStoreKeys?: Iterable<string>
}

export interface ProjectConfigGcResult {
  removedMapEntries: number
  removedScheduledImportKeys: string[]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/** 构造某一项目路径可能对应的全部 `scheduledImportConfig:*` 变体键（兼容反斜杠与尾斜杠差异）。 */
export function scheduledImportKeysForPath(projectPath: string): string[] {
  const keys = new Set<string>()
  const trimmed = projectPath.trim()
  if (!trimmed) return []
  const normalized = normalizePath(trimmed)
  const canonical = canonicalProjectPath(trimmed)
  keys.add(`${SCHEDULED_IMPORT_KEY_PREFIX}${trimmed}`)
  keys.add(`${SCHEDULED_IMPORT_KEY_PREFIX}${normalized}`)
  if (canonical) {
    keys.add(`${SCHEDULED_IMPORT_KEY_PREFIX}${canonical}`)
    keys.add(`${SCHEDULED_IMPORT_KEY_PREFIX}${canonical}/`)
  }
  return [...keys]
}

async function deleteExistingKeys(
  store: Awaited<ReturnType<typeof getStore>>,
  keys: Iterable<string>,
): Promise<string[]> {
  const deleted: string[] = []
  for (const key of new Set(keys)) {
    const current = await store.get(key)
    if (current !== null && current !== undefined) {
      await store.delete(key)
      deleted.push(key)
    }
  }
  return deleted
}

/**
 * 清除指定项目的 app-state 持久化条目（`scheduledImportConfig:*` 与全部 per-project map）。
 * 绝不删除保留键 `"default"`。
 */
export async function purgeProjectConfig(
  target: PurgeProjectConfigTarget,
): Promise<ProjectConfigGcResult> {
  const store = await getStore()
  const ids = new Set<string>()
  if (target.projectId && target.projectId !== "default") {
    ids.add(target.projectId)
  }
  for (const id of target.projectIds ?? []) {
    if (id && id !== "default") ids.add(id)
  }

  const paths: string[] = []
  if (target.projectPath) paths.push(target.projectPath)
  for (const p of target.projectPaths ?? []) {
    if (p) paths.push(p)
  }

  // 若调用方仅传了 projectPath（未显式传 projectId），顺便从注册表反查匹配 ID 一并清理
  if (paths.length > 0 && ids.size === 0) {
    const registry = await loadRegistry()
    const pathSet = new Set(paths.map((p) => canonicalProjectPath(p)).filter(Boolean))
    for (const entry of Object.values(registry)) {
      if (pathSet.has(canonicalProjectPath(entry.path)) && entry.id !== "default") {
        ids.add(entry.id)
      }
    }
  }

  const scheduledCandidates = paths.flatMap((p) => scheduledImportKeysForPath(p))
  const removedScheduledImportKeys = await deleteExistingKeys(store, scheduledCandidates)

  let removedMapEntries = 0
  if (ids.size > 0) {
    for (const mapKey of PER_PROJECT_CONFIG_MAP_KEYS) {
      const rawMap = await store.get<unknown>(mapKey)
      if (!isPlainRecord(rawMap)) continue
      let changed = false
      const nextMap: Record<string, unknown> = { ...rawMap }
      for (const id of ids) {
        if (Object.prototype.hasOwnProperty.call(nextMap, id)) {
          delete nextMap[id]
          removedMapEntries += 1
          changed = true
        }
      }
      if (changed) {
        await store.set(mapKey, nextMap)
      }
    }
  }

  return { removedMapEntries, removedScheduledImportKeys }
}

/**
 * 裁剪孤立的项目配置条目：
 * - 删除 per-project maps 中不再属于任何活跃项目（注册表 / recentProjects / lastProject）的键；
 *   保留共享默认键 `"default"`；
 * - 删除 `stalePaths` 或 `knownStoreKeys` / `store.keys()` 中孤立的 `scheduledImportConfig:*` 键。
 */
export async function pruneOrphanedProjectConfigs(
  options?: PruneOrphanedProjectConfigsOptions,
): Promise<ProjectConfigGcResult> {
  const store = await getStore()
  const [registry, recents, lastProject] = await Promise.all([
    loadRegistry(),
    store.get<WikiProject[]>(RECENT_PROJECTS_KEY),
    store.get<WikiProject>(LAST_PROJECT_KEY),
  ])

  const activeIds = new Set<string>()
  if (options?.activeIds) {
    for (const id of options.activeIds) {
      if (id) activeIds.add(id)
    }
  } else {
    for (const entry of Object.values(registry)) {
      if (entry.id) activeIds.add(entry.id)
    }
    for (const p of recents ?? []) {
      if (p.id) activeIds.add(p.id)
    }
    if (lastProject?.id) activeIds.add(lastProject.id)
  }

  const activeCanonicalPaths = new Set<string>()
  if (options?.activePaths) {
    for (const p of options.activePaths) {
      const c = canonicalProjectPath(p)
      if (c) activeCanonicalPaths.add(c)
    }
  } else {
    for (const entry of Object.values(registry)) {
      const c = canonicalProjectPath(entry.path)
      if (c) activeCanonicalPaths.add(c)
    }
    for (const p of recents ?? []) {
      const c = canonicalProjectPath(p.path)
      if (c) activeCanonicalPaths.add(c)
    }
    if (lastProject?.path) {
      const c = canonicalProjectPath(lastProject.path)
      if (c) activeCanonicalPaths.add(c)
    }
  }

  let removedMapEntries = 0
  for (const mapKey of PER_PROJECT_CONFIG_MAP_KEYS) {
    const rawMap = await store.get<unknown>(mapKey)
    if (!isPlainRecord(rawMap)) continue
    let changed = false
    const nextMap: Record<string, unknown> = { ...rawMap }
    for (const id of Object.keys(nextMap)) {
      if (id === "default") continue
      if (!activeIds.has(id)) {
        delete nextMap[id]
        removedMapEntries += 1
        changed = true
      }
    }
    if (changed) {
      await store.set(mapKey, nextMap)
    }
  }

  const candidateScheduledKeys = new Set<string>()
  for (const stalePath of options?.stalePaths ?? []) {
    const canonical = canonicalProjectPath(stalePath)
    if (!canonical || activeCanonicalPaths.has(canonical)) continue
    for (const k of scheduledImportKeysForPath(stalePath)) {
      candidateScheduledKeys.add(k)
    }
  }

  const storeWithKeys = store as typeof store & { keys?: () => Promise<string[]> }
  const enumeratedKeys = options?.knownStoreKeys
    ? [...options.knownStoreKeys]
    : typeof storeWithKeys.keys === "function"
      ? await storeWithKeys.keys()
      : []

  for (const key of enumeratedKeys) {
    if (!key.startsWith(SCHEDULED_IMPORT_KEY_PREFIX)) continue
    const rawPath = key.slice(SCHEDULED_IMPORT_KEY_PREFIX.length)
    const canonical = canonicalProjectPath(rawPath)
    if (!canonical || !activeCanonicalPaths.has(canonical)) {
      candidateScheduledKeys.add(key)
    }
  }

  const removedScheduledImportKeys = await deleteExistingKeys(store, candidateScheduledKeys)

  return { removedMapEntries, removedScheduledImportKeys }
}

/** 联合执行过期注册表清理与孤立项目配置 GC。 */
export async function cleanupStaleProjectsAndConfigs(
  existsCheck?: (projectPath: string) => Promise<boolean>,
): Promise<{ removedProjects: ProjectRegistryEntry[]; gc: ProjectConfigGcResult }> {
  const removedProjects = await pruneStaleProjects(existsCheck)
  const gc = await pruneOrphanedProjectConfigs({
    stalePaths: removedProjects.map((entry) => entry.path),
  })
  return { removedProjects, gc }
}
