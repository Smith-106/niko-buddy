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

  const params: ImportParams = {
    zipPath,
    strategy,
    projects,
  }

  let unlisten: UnlistenFn | undefined
  try {
    if (onProgress) {
      unlisten = await listen("backup-progress", (event) => {
        onProgress(event.payload as never)
      })
    }

    const rawResult = await invokeTyped("import_backup", { params })
    const validAppState =
      rawResult.appState === null ||
      (typeof rawResult.appState === "object" && !Array.isArray(rawResult.appState))
    const validLocalStorage =
      rawResult.localStorageData === null ||
      (typeof rawResult.localStorageData === "object" &&
        !Array.isArray(rawResult.localStorageData) &&
        Object.values(rawResult.localStorageData as Record<string, unknown>).every((v) => typeof v === "string"))
    const result: ImportResult =
      validAppState && validLocalStorage
        ? (rawResult as ImportResult)
        : {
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

    if (!result.success) {
      return result
    }

    if (result.localStorageData) {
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
      for (const [key, value] of Object.entries(result.localStorageData)) {
        if (PROTECT_KEYS.has(key)) continue
        localStorage.setItem(key, value)
      }
    }

    if (result.projects.length > 0) {
      for (const project of result.projects) {
        if (project.success) {
          const registry = await loadRegistry()
          const existing = registry[project.id]
          await upsertProjectInfo(project.id, project.path, existing?.name ?? project.name)
        }
      }
      // 如果导入的是当前打开的项目，自动刷新
      await refreshCurrentProjectIfNeeded(result.projects)
    }

    return result
  } finally {
    safeUnlisten(unlisten)
  }
}
