/**
 * @license MIT © Niko Buddy
 *
 * Project file-system synchronisation — watches for external file
 * changes, processes raw-source ingest, and cascades wiki-page cleanup
 * on external deletions.
 */
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { readFile, listDirectory } from "@/commands/fs"
import {
  rescanProjectFiles,
  startProjectFileWatcher,
  stopProjectFileWatcher,
  type FileSyncPayload,
} from "@/commands/file-sync"
import { getFileSyncStorePort, getWikiStorePort } from "@/lib/novel/host-port"
import { getFileStem, normalizePath } from "@/lib/path-utils"
import { safeUnlisten } from "@/lib/safe-unlisten"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { resolveDefaultModel } from "@/lib/novel/kernel"
import type { WikiProject } from "@/types/wiki"
import type { SourceWatchConfig } from "@/stores/wiki-store"
import type { FileChangeTask } from "@/commands/file-sync"
import {
  cleanupDeletedWikiPages,
  deleteSourceFiles,
  enqueueSourceIngest,
  isIngestableSourcePath,
} from "@/lib/source-lifecycle"
import { isPathAllowedBySourceWatch, normalizeSourceWatchConfig } from "@/lib/source-watch-config"

let unlistenQueue: UnlistenFn | null = null
let unlistenChanged: UnlistenFn | null = null
let startSeq = 0
let refreshTimer: ReturnType<typeof setTimeout> | null = null
let pendingPaths = new Set<string>()
let pendingTasks = new Map<string, FileChangeTask>()
let pendingNeedsTreeRefresh = false
let activeWatchConfig = normalizeSourceWatchConfig()

async function teardownProjectFileSync(): Promise<void> {
  safeUnlisten(unlistenQueue); safeUnlisten(unlistenChanged)
  unlistenQueue = null; unlistenChanged = null
  if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null }
  pendingPaths.clear(); pendingTasks.clear(); pendingNeedsTreeRefresh = false
  getFileSyncStorePort().getState().clear()
  try { await stopProjectFileWatcher() } catch { /* stale watcher */ }
}

export async function startProjectFileSync(
  project: WikiProject,
  sourceWatchConfig?: SourceWatchConfig,
): Promise<void> {
  const seq = ++startSeq
  await teardownProjectFileSync()
  if (seq !== startSeq || project.id !== getWikiStorePort().getState().project?.id) return
  activeWatchConfig = normalizeSourceWatchConfig(sourceWatchConfig)
  getFileSyncStorePort().getState().setRunning(true)
  getFileSyncStorePort().getState().setLastError(null)

  let nextUnlistenQueue: UnlistenFn | null = null
  let nextUnlistenChanged: UnlistenFn | null = null
  const releaseLocalListeners = () => {
    if (nextUnlistenQueue) {
      if (unlistenQueue === nextUnlistenQueue) unlistenQueue = null
      safeUnlisten(nextUnlistenQueue)
      nextUnlistenQueue = null
    }
    if (nextUnlistenChanged) {
      if (unlistenChanged === nextUnlistenChanged) unlistenChanged = null
      safeUnlisten(nextUnlistenChanged)
      nextUnlistenChanged = null
    }
  }
  const isCurrentStart = () =>
    seq === startSeq && project.id === getWikiStorePort().getState().project?.id

  try {
    nextUnlistenQueue = await listen<FileSyncPayload>("file-sync://queue-updated", (event) => {
      if (event.payload?.projectId !== getWikiStorePort().getState().project?.id) return
      getFileSyncStorePort().getState().setTasks(Array.isArray(event.payload?.tasks) ? event.payload.tasks : [])
    })
    if (!isCurrentStart()) {
      releaseLocalListeners()
      return
    }

    nextUnlistenChanged = await listen<FileSyncPayload>("file-sync://changed", (event) => {
      const current = getWikiStorePort().getState().project
      if (!current || event.payload?.projectId !== current.id) return
      scheduleRefresh(Array.isArray(event.payload?.tasks) ? event.payload.tasks : [])
    })
    if (!isCurrentStart()) {
      releaseLocalListeners()
      return
    }

    unlistenQueue = nextUnlistenQueue
    unlistenChanged = nextUnlistenChanged

    const queue = await startProjectFileWatcher(project.id, normalizePath(project.path), activeWatchConfig)
    if (!isCurrentStart()) {
      releaseLocalListeners()
      const currentProject = getWikiStorePort().getState().project
      if (seq === startSeq || !currentProject) {
        await stopProjectFileWatcher().catch((stopErr) => {
          logger.warn("file-sync", "stop stale watcher after race failed", { error: toErrorMessage(stopErr) })
        })
      }
      return
    }
    getFileSyncStorePort().getState().setTasks(Array.isArray(queue?.tasks) ? queue.tasks : [])
  } catch (err) {
    releaseLocalListeners()
    if (seq === startSeq) getFileSyncStorePort().getState().setLastError(String(err))
    throw err
  } finally {
    if (seq === startSeq) getFileSyncStorePort().getState().setRunning(false)
  }
}

export async function stopProjectFileSync(): Promise<void> {
  startSeq++
  await teardownProjectFileSync()
}

export async function rescanProjectFileSync(
  project: WikiProject,
  sourceWatchConfig?: SourceWatchConfig,
): Promise<void> {
  const config = normalizeSourceWatchConfig(sourceWatchConfig ?? getWikiStorePort().getState().sourceWatchConfig)
  activeWatchConfig = config

  const result = await rescanProjectFiles(project.id, normalizePath(project.path), config)
  if (getWikiStorePort().getState().project?.id !== project.id) return
  getFileSyncStorePort().getState().setTasks(Array.isArray(result?.queue?.tasks) ? result.queue.tasks : [])

  if (getWikiStorePort().getState().project?.id !== project.id) return
  const changedTasks = Array.isArray(result?.changedTasks) ? result.changedTasks : []
  if (changedTasks.length > 0) {
    const paths = [...new Set(changedTasks.map((t) => t.path))]
    const needsTreeRefresh = changedTasks.some((t) => t.kind !== "modified")
    await processBatch(project, paths, changedTasks, needsTreeRefresh)
  } else {
    await refreshTree(project, [], true)
  }
}

function scheduleRefresh(tasks: FileChangeTask[]): void {
  if (tasks.length === 0) {
    pendingNeedsTreeRefresh = true
  }
  for (const task of tasks) {
    pendingPaths.add(task.path)
    pendingTasks.set(task.path, task)
    if (task.kind !== "modified") {
      pendingNeedsTreeRefresh = true
    }
  }
  if (refreshTimer) return
  refreshTimer = setTimeout(() => {
    refreshTimer = null
    const project = getWikiStorePort().getState().project
    if (!project) {
      pendingPaths.clear()
      pendingTasks.clear()
      pendingNeedsTreeRefresh = false
      return
    }
    const paths = [...pendingPaths]
    const tasks = [...pendingTasks.values()]
    const needsTreeRefresh = pendingNeedsTreeRefresh || tasks.length === 0
    pendingPaths.clear()
    pendingTasks.clear()
    pendingNeedsTreeRefresh = false
    void processBatch(project, paths, tasks, needsTreeRefresh).catch((err) => {
      logger.warn("file-sync", "scheduled processBatch failed", { error: toErrorMessage(err) })
    })
  }, 250)
}

async function processBatch(
  project: WikiProject,
  paths: string[],
  tasks: FileChangeTask[],
  needsTreeRefresh: boolean,
): Promise<void> {
  await cleanupDeleted(project, tasks)
  await enqueueRawChanges(project, tasks)
  await refreshTree(project, paths, needsTreeRefresh)
}

async function refreshTree(
  project: WikiProject,
  relativePaths: string[],
  needsTreeRefresh = true,
): Promise<void> {
  const pp = normalizePath(project.path)
  if (getWikiStorePort().getState().project?.id !== project.id) return
  if (needsTreeRefresh) {
    try {
      const tree = await listDirectory(pp)
      if (getWikiStorePort().getState().project?.id !== project.id) return
      getWikiStorePort().getState().setFileTree(tree)
    } catch (err) { console.warn("[file-sync] failed to refresh file tree:", err) }
  }

  const store = getWikiStorePort().getState()
  if (store.project?.id !== project.id) return
  store.bumpDataVersion()

  const selected = store.selectedFile ? normalizePath(store.selectedFile) : null
  if (!selected) return

  const rel = selected.startsWith(`${pp}/`) ? selected.slice(pp.length + 1) : selected
  if (!matchesRelativePath(rel, relativePaths)) return

  try {
    const content = await readFile(selected)
    const latest = getWikiStorePort().getState()
    if (latest.project?.id !== project.id) return
    const current = latest.fileContent
    if (current && current !== content) {
      console.warn("[file-sync] 检测到编辑器有未保存内容，跳过文件刷新:", selected)
      return
    }
    latest.setFileContent(content)
  } catch (err) {
    logger.warn("file-sync", "failed to reload selected file", {
      path: selected,
      error: toErrorMessage(err),
    })
    if (!isFileNotFoundError(err)) {
      return
    }
    const latest = getWikiStorePort().getState()
    if (latest.project?.id !== project.id) return
    if (latest.fileContent) {
      logger.warn("file-sync", "selected file missing on disk, preserving unsaved editor content", {
        path: selected,
      })
      return
    }
    latest.setSelectedFile(null)
    latest.setFileContent("")
  }
}

async function enqueueRawChanges(project: WikiProject, tasks: FileChangeTask[]): Promise<void> {
  const config = normalizeSourceWatchConfig(activeWatchConfig)
  if (!config.enabled || !config.autoIngest) return

  const candidates = tasks
    .filter((t) => t.projectId === project.id)
    .filter((t) => t.kind === "created" || t.kind === "modified")
    .map((t) => t.path)
    .filter(isIngestableRaw)

  const paths = candidates.filter((rel) => isPathAllowedBySourceWatch(rel, config))
  if (paths.length === 0) return

  try {
    await enqueueSourceIngest(project, paths, resolveDefaultModel(getWikiStorePort().getState().llmConfig))
  } catch (err) { console.error("[file-sync] failed to enqueue raw source ingest:", err instanceof Error ? `${err.name}: ${err.message}` : toErrorMessage(err)) }
}

function isIngestableRaw(relativePath: string): boolean {
  const path = normalizePath(relativePath)
  if (!path.startsWith("raw/sources/")) return false
  return isIngestableSourcePath(path)
}

async function cleanupDeleted(project: WikiProject, tasks: FileChangeTask[]): Promise<void> {
  const deleted = tasks
    .filter((t) => t.projectId === project.id && t.kind === "deleted")
    .map((t) => normalizePath(t.path))
  if (deleted.length === 0) return

  const rawSources = deleted.filter(isRawSourceForCascade)
  const wikiPages = deleted.filter(isWikiPageForCascade)

  let deletedSlugs = new Set<string>()
  if (rawSources.length > 0) {
    try {
      const result = await deleteSourceFiles(project.path, rawSources, {
        fileAlreadyDeleted: true,
        logReason: rawSources.length === 1 ? "external delete" : "external batch delete",
      })
      deletedSlugs = new Set(result.deletedWikiPaths.map((p) => getFileStem(p)))
    } catch (err) { console.error("[file-sync] failed to clean deleted raw sources:", err instanceof Error ? `${err.name}: ${err.message}` : toErrorMessage(err)) }
  }

  const wikiToClean = wikiPages.filter((p) => !deletedSlugs.has(getFileStem(p)))
  if (wikiToClean.length > 0) {
    try { await cleanupDeletedWikiPages(project.path, wikiToClean) }
    catch (err) { console.error("[file-sync] failed to clean deleted wiki pages:", err instanceof Error ? `${err.name}: ${err.message}` : toErrorMessage(err)) }
  }
}

function isRawSourceForCascade(relativePath: string): boolean {
  const path = normalizePath(relativePath)
  if (!path.startsWith("raw/sources/")) return false
  if (path.includes("/.cache/")) return false
  /* v8 ignore next */
  const name = path.split("/").pop() ?? ""
  return Boolean(name && !name.startsWith("."))
}

/**
 * 将物理内容根前缀 `QM/`（大小写不敏感）与虚拟前缀 `wiki/` 统一映射为规范虚拟路径，
 * 使现代 `QM/` 项目与历史 `wiki/` 项目在文件变更匹配与删除级联清理中保持一致。
 */
function toVirtualWikiPath(relativePath: string): string {
  const normalized = normalizePath(relativePath).replace(/^\/+/, "")
  if (/^qm\//i.test(normalized)) {
    return `wiki/${normalized.slice(3)}`
  }
  if (/^wiki\//i.test(normalized)) {
    return `wiki/${normalized.slice(5)}`
  }
  return normalized
}

function matchesRelativePath(selectedRel: string, changedPaths: readonly string[]): boolean {
  const targetNorm = normalizePath(selectedRel)
  const targetVirtualLower = toVirtualWikiPath(targetNorm).toLowerCase()
  return changedPaths.some((p) => {
    const pNorm = normalizePath(p)
    if (pNorm === targetNorm) return true
    return toVirtualWikiPath(pNorm).toLowerCase() === targetVirtualLower
  })
}

function isWikiPageForCascade(relativePath: string): boolean {
  const virtualPath = toVirtualWikiPath(relativePath)
  const lc = virtualPath.toLowerCase()
  if (!lc.startsWith("wiki/") || !lc.endsWith(".md")) return false
  const name = lc.split("/").pop()
  if (name === "index.md" || name === "log.md" || name === "overview.md") return false
  return !lc.startsWith("wiki/media/")
}

