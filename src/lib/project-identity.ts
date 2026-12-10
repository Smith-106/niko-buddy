import { getStore } from "@/lib/web-store"
import { createDirectory, pathIsDirectory, readFile, writeFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"

const REGISTRY_KEY = "projectRegistry"

export interface ProjectIdentity {
  id: string
  createdAt: number
}

export interface ProjectRegistryEntry {
  id: string
  path: string
  name: string
  lastOpened: number
}

export type ProjectRegistry = Record<string, ProjectRegistryEntry>

/** 统一剥离末尾斜杠并转正斜杠，仅用于路径去重与相等性比对。 */
export function canonicalProjectPath(projectPath: string): string {
  const normalized = normalizePath(projectPath).trim()
  if (!normalized) return ""
  const stripped = normalized.replace(/\/+$/, "")
  return stripped || (normalized.startsWith("/") ? "/" : "")
}

function identityDirPath(projectPath: string): string {
  return `${canonicalProjectPath(projectPath)}/.niko-buddy`
}

function identityPath(projectPath: string): string {
  return `${identityDirPath(projectPath)}/project.json`
}

function isMissingIdentityError(err: unknown): boolean {
  const msg = toErrorMessage(err).toLowerCase()
  return (
    msg.includes("enoent") ||
    msg.includes("not found") ||
    msg.includes("no such file") ||
    msg.includes("cannot find") ||
    msg.includes("missing") ||
    msg.includes("系统找不到")
  )
}

export async function ensureProjectId(projectPath: string): Promise<string> {
  if (!isTauri()) {
    return `web-${normalizePath(projectPath).replace(/[^a-zA-Z0-9]/g, "_")}`
  }
  const path = identityPath(projectPath)
  let raw: string | null = null
  try {
    raw = await readFile(path)
  } catch (err) {
    if (!isMissingIdentityError(err)) {
      logger.error("project-identity", "failed to read identity file (non-ENOENT); refusing to mint new UUID", {
        path,
        error: toErrorMessage(err),
      })
      throw err
    }
    logger.warn("project-identity", "identity file missing, generating new project id", {
      path,
      error: toErrorMessage(err),
    })
  }
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw) as ProjectIdentity
      if (parsed?.id && typeof parsed.id === "string") {
        return parsed.id
      }
    } catch (err) {
      logger.warn("project-identity", "corrupt identity JSON, regenerating", {
        path,
        error: toErrorMessage(err),
      })
    }
  }
  const identity: ProjectIdentity = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
  }
  try {
    await Promise.resolve(createDirectory(identityDirPath(projectPath))).catch((err) => {
      logger.warn("project-identity", "failed to ensure identity directory", {
        error: toErrorMessage(err),
      })
      return undefined
    })
    await writeFile(path, JSON.stringify(identity, null, 2))
  } catch (err) {
    console.warn("[project-identity] failed to write identity file:", err)
  }
  return identity.id
}

export async function loadRegistry(options?: { strict?: boolean }): Promise<ProjectRegistry> {
  try {
    const store = await getStore()
    const registry = await store.get<ProjectRegistry>(REGISTRY_KEY)
    return registry ?? {}
  } catch (err) {
    if (options?.strict) {
      logger.error("project-identity", "failed to load project registry in strict mode", {
        error: toErrorMessage(err),
      })
      throw err
    }
    logger.warn("project-identity", "failed to load project registry, fallback empty", {
      error: toErrorMessage(err),
    })
    return {}
  }
}

async function saveRegistry(registry: ProjectRegistry): Promise<void> {
  const store = await getStore()
  await store.set(REGISTRY_KEY, registry)
}

export async function upsertProjectInfo(
  id: string,
  path: string,
  name: string,
): Promise<void> {
  const normalized = normalizePath(path)
  const canonical = canonicalProjectPath(path)
  const registry = await loadRegistry({ strict: true })
  for (const [existingId, entry] of Object.entries(registry)) {
    if (existingId !== id && canonicalProjectPath(entry.path) === canonical) {
      delete registry[existingId]
    }
  }
  registry[id] = {
    id,
    path: normalized,
    name,
    lastOpened: Date.now(),
  }
  await saveRegistry(registry)
}

export async function getProjectPathById(id: string): Promise<string | null> {
  const registry = await loadRegistry()
  return registry[id]?.path ?? null
}

export async function getProjectIdByPath(path: string): Promise<string | null> {
  const canonical = canonicalProjectPath(path)
  const registry = await loadRegistry()
  for (const entry of Object.values(registry)) {
    if (canonicalProjectPath(entry.path) === canonical) return entry.id
  }
  return null
}

/** 按项目 ID 或路径从注册表中移除条目（返回被移除的条目列表）。 */
export async function removeProjectFromRegistry(
  target: string | { id?: string; path?: string },
): Promise<ProjectRegistryEntry[]> {
  const registry = await loadRegistry({ strict: true })
  const targetId = typeof target === "string" ? target : target.id
  const rawPath = typeof target === "string" ? target : target.path
  const targetPath = rawPath ? canonicalProjectPath(rawPath) : ""

  const removed: ProjectRegistryEntry[] = []
  for (const [entryId, entry] of Object.entries(registry)) {
    const matchesId = Boolean(targetId && entryId === targetId)
    const matchesPath = Boolean(targetPath && canonicalProjectPath(entry.path) === targetPath)
    if (matchesId || matchesPath) {
      removed.push(entry)
      delete registry[entryId]
    }
  }
  if (removed.length > 0) {
    await saveRegistry(registry)
  }
  return removed
}

/** 清理磁盘目录已不存在的失效项目及同路径重复遗留条目（返回被移除的条目列表）。 */
export async function pruneStaleProjects(
  existsCheck?: (projectPath: string) => Promise<boolean>,
): Promise<ProjectRegistryEntry[]> {
  if (!existsCheck && !isTauri()) {
    return []
  }
  const checkExists = existsCheck ?? (async (projectPath: string) => {
    try {
      return await pathIsDirectory(projectPath)
    } catch (err) {
      logger.warn("project-identity", "failed to check project directory existence, assuming present", {
        projectPath,
        error: toErrorMessage(err),
      })
      return true
    }
  })

  const registry = await loadRegistry({ strict: true })
  const entries = Object.entries(registry)
  if (entries.length === 0) return []

  const removed: ProjectRegistryEntry[] = []
  for (const [entryId, entry] of entries) {
    let exists = true
    try {
      exists = await checkExists(entry.path)
    } catch (err) {
      logger.warn("project-identity", "existsCheck threw while pruning stale projects, assuming present", {
        projectPath: entry.path,
        error: toErrorMessage(err),
      })
      exists = true
    }
    if (!exists) {
      removed.push(entry)
      delete registry[entryId]
    }
  }

  const bestByPath = new Map<string, [string, ProjectRegistryEntry]>()
  for (const [entryId, entry] of Object.entries(registry)) {
    const canonical = canonicalProjectPath(entry.path)
    const prev = bestByPath.get(canonical)
    if (!prev) {
      bestByPath.set(canonical, [entryId, entry])
    } else if (entry.lastOpened > prev[1].lastOpened) {
      removed.push(prev[1])
      delete registry[prev[0]]
      bestByPath.set(canonical, [entryId, entry])
    } else {
      removed.push(entry)
      delete registry[entryId]
    }
  }

  if (removed.length > 0) {
    await saveRegistry(registry)
  }
  return removed
}
