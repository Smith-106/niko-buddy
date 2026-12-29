import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { pickOpen } from "@/commands/fs"
import { loadRegistry, upsertProjectInfo } from "@/lib/project-identity"
import { refreshProjectState } from "@/lib/project-refresh"
import { getOptionalWikiState } from "@/lib/novel/host-port"
import { normalizePath } from "@/lib/path-utils"
import { safeUnlisten } from "@/lib/safe-unlisten"
import type {
  ImportParams,
  ImportResult,
  ImportStrategy,
  ProjectRestoreInfo,
  BackupProgressCallback,
} from "./types"

/**
 * 如果导入的项目包含当前打开的项目，则刷新当前项目的文件树和数据版本，
 * 让知识树等组件自动重新加载，无需用户手动重启或重新打开项目。
 */
async function refreshCurrentProjectIfNeeded(restoredProjects: Array<{ path: string; success: boolean }>): Promise<void> {
  const currentProject = getOptionalWikiState()?.project
  if (!currentProject) return

  const currentPath = normalizePath(currentProject.path)
  const needsRefresh = restoredProjects.some(
    (p) => p.success && normalizePath(p.path) === currentPath,
  )

  if (needsRefresh) {
    await refreshProjectState(currentPath)
  }
}

function sanitizeRestoreProjectOverrides(
  projects?: ProjectRestoreInfo[],
): ProjectRestoreInfo[] | undefined {
  if (!Array.isArray(projects) || projects.length === 0) return undefined
  const normalized: ProjectRestoreInfo[] = []
  for (const item of projects) {
    const id = typeof item?.id === "string" ? item.id.trim() : ""
    const targetPath = typeof item?.targetPath === "string" ? normalizePath(item.targetPath.trim()) : ""
    if (!id || !targetPath) continue
    normalized.push({ id, targetPath })
  }
  return normalized.length > 0 ? normalized : undefined
}

function remapRestoredAppStatePaths(
  appState: Record<string, unknown> | null,
  restoredProjects: ReadonlyArray<{ id: string; path: string; name: string; success: boolean }>,
): Record<string, unknown> | null {
  if (!appState || restoredProjects.length === 0) return appState
  const restoredById = new Map<string, { path: string; name: string }>()
  for (const p of restoredProjects) {
    if (p.success && p.id && p.path) {
      restoredById.set(p.id, { path: normalizePath(p.path), name: p.name })
    }
  }
  if (restoredById.size === 0) return appState

  const rawRegistry = appState.projectRegistry
  if (!rawRegistry || typeof rawRegistry !== "object" || Array.isArray(rawRegistry)) {
    return appState
  }
  const nextRegistry: Record<string, unknown> = { ...(rawRegistry as Record<string, unknown>) }
  let mutated = false
  for (const [id, info] of restoredById) {
    const prev = nextRegistry[id]
    if (prev && typeof prev === "object" && !Array.isArray(prev)) {
      nextRegistry[id] = { ...(prev as Record<string, unknown>), path: info.path }
      mutated = true
    } else {
      nextRegistry[id] = { id, path: info.path, name: info.name }
      mutated = true
    }
  }
  return mutated ? { ...appState, projectRegistry: nextRegistry } : appState
}

function normalizeRawImportResult(rawResult: ImportResult): ImportResult {
  const validAppState =
    rawResult.appState === null ||
    (typeof rawResult.appState === "object" && !Array.isArray(rawResult.appState))
  const validLocalStorage =
    rawResult.localStorageData === null ||
    (typeof rawResult.localStorageData === "object" &&
      !Array.isArray(rawResult.localStorageData) &&
      Object.values(rawResult.localStorageData as Record<string, unknown>).every((v) => typeof v === "string"))
  if (validAppState && validLocalStorage) {
    return rawResult
  }
  return {
    ...rawResult,
    appState:
      rawResult.appState && typeof rawResult.appState === "object" && !Array.isArray(rawResult.appState)
        ? (rawResult.appState as Record<string, unknown>)
        : null,
    localStorageData:
      rawResult.localStorageData &&
      typeof rawResult.localStorageData === "object" &&
      !Array.isArray(rawResult.localStorageData)
        ? Object.fromEntries(
            Object.entries(rawResult.localStorageData as Record<string, unknown>).filter(
              (entry): entry is [string, string] => typeof entry[1] === "string",
            ),
          )
        : null,
  }
}

function restoreLocalStorageBackup(localStorageData: Record<string, string>): void {
  const prefixes = ["niko-buddy", "niko_buddy_", "lk-"]
  /** Protect local device-bound fingerprint & install salt so already-encrypted apiKeys on this machine remain decryptable after a restore. */
  const PROTECT_KEYS = new Set(["niko_buddy_fallback_fingerprint", "niko_buddy_install_salt_v2"])
  const keysToRemove: string[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key && prefixes.some((p) => key.startsWith(p)) && !PROTECT_KEYS.has(key)) {
      keysToRemove.push(key)
    }
  }
  for (const key of keysToRemove) {
    localStorage.removeItem(key)
  }
  for (const [key, value] of Object.entries(localStorageData)) {
    if (PROTECT_KEYS.has(key)) continue
    localStorage.setItem(key, value)
  }
}

function finalizeRemappedImportResult(
  result: ImportResult,
  sanitizedProjects?: ProjectRestoreInfo[],
): ImportResult {
  const overridePathById = new Map<string, string>(
    (sanitizedProjects ?? []).map((p) => [p.id, p.targetPath]),
  )
  const normalizedProjects = result.projects.map((p) => {
    const remappedPath = p.success
      ? normalizePath(p.path || overridePathById.get(p.id) || "")
      : p.path
    return remappedPath !== p.path ? { ...p, path: remappedPath } : p
  })
  const finalAppState = remapRestoredAppStatePaths(result.appState, normalizedProjects)
  return finalAppState !== result.appState || normalizedProjects.some((p, i) => p !== result.projects[i])
    ? { ...result, appState: finalAppState, projects: normalizedProjects }
    : result
}

export async function importBackup(
  strategy: ImportStrategy,
  projects?: ProjectRestoreInfo[],
  onProgress?: BackupProgressCallback,
): Promise<ImportResult> {
  const zipPath = await pickOpen({
    filters: [{ name: "ZIP 备份文件", extensions: ["zip"] }],
    multiple: false,
  })

  if (!zipPath || typeof zipPath !== "string") {
    return {
      success: false,
      appState: null,
      localStorageData: null,
      projects: [],
      warnings: [],
      error: "用户取消了导入",
    }
  }

  // #201.7：Full 与 Selective 策略均透传用户指定的项目目标路径映射，支持跨设备路径重映射恢复
  const sanitizedProjects = sanitizeRestoreProjectOverrides(projects)
  const params: ImportParams = {
    zipPath,
    strategy,
    ...(sanitizedProjects ? { projects: sanitizedProjects } : {}),
  }

  let unlisten: UnlistenFn | undefined
  try {
    if (onProgress) {
      unlisten = await listen("backup-progress", (event) => {
        onProgress(event.payload as never)
      })
    }

    const rawResult = await invokeTyped("import_backup", { params })
    const result = normalizeRawImportResult(rawResult as ImportResult)

    if (!result.success) {
      return result
    }

    if (result.localStorageData) {
      restoreLocalStorageBackup(result.localStorageData)
    }

    const finalResult = finalizeRemappedImportResult(result, sanitizedProjects)

    if (finalResult.projects.length > 0) {
      const registry = await loadRegistry()
      for (const project of finalResult.projects) {
        if (project.success) {
          const existing = registry[project.id]
          await upsertProjectInfo(project.id, normalizePath(project.path), existing?.name ?? project.name)
        }
      }
      // 如果导入的是当前打开的项目，自动刷新
      await refreshCurrentProjectIfNeeded(finalResult.projects)
    }

    return finalResult
  } finally {
    safeUnlisten(unlisten)
  }
}
