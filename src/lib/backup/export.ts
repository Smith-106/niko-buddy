import { invokeTyped } from "@/lib/tauri-ipc-contracts.generated"
import { listen, type UnlistenFn } from "@tauri-apps/api/event"
import { fileExists, listDirectory, pickSave } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { loadRegistry } from "@/lib/project-identity"
import { logger, toErrorMessage } from "@/lib/utils"
import { safeUnlisten } from "@/lib/safe-unlisten"
import type { FileNode } from "@/types/wiki"
import type {
  ExportParams,
  ExportResult,
  ProjectBackupInfo,
  ProjectBackupScopeInventory,
  BackupProgressCallback,
} from "./types"

/** #135.5: 导出与导入共享的 localStorage 合法键前缀白名单（含 niko_buddy_*）。 */
export const BACKUP_LOCAL_STORAGE_PREFIXES = ["niko-buddy", "niko_buddy_", "lk-"] as const

/** Keys to exclude from backup collection and protect from restore overwrite (device-bound sensitive material). */
export const BACKUP_PROTECTED_STORAGE_KEYS: ReadonlySet<string> = new Set([
  "niko_buddy_fallback_fingerprint",
  "niko_buddy_install_salt_v2",
])

export function isAllowedBackupStorageKey(key: string): boolean {
  if (!key || BACKUP_PROTECTED_STORAGE_KEYS.has(key)) return false
  return BACKUP_LOCAL_STORAGE_PREFIXES.some((prefix) => key.startsWith(prefix))
}

function collectLocalStorage(): Record<string, string> {
  const data: Record<string, string> = {}
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (!key || !isAllowedBackupStorageKey(key)) continue
    const value = localStorage.getItem(key)
    if (value !== null) {
      data[key] = value
    }
  }
  return data
}

async function collectProjects(): Promise<ProjectBackupInfo[]> {
  const registry = await loadRegistry({ strict: true })
  return Object.values(registry).map((entry) => ({
    id: entry.id,
    path: entry.path,
    name: entry.name,
  }))
}

export async function exportBackup(
  onProgress?: BackupProgressCallback,
): Promise<ExportResult> {
  const now = new Date()
  const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`
  const defaultName = `niko-buddy-backup-${dateStr}.zip`

  const savePath = await pickSave({
    defaultPath: defaultName,
    filters: [{ name: "ZIP 备份文件", extensions: ["zip"] }],
  })

  if (!savePath) {
    return {
      success: false,
      warnings: [],
      fileCount: 0,
      totalSize: 0,
      error: "用户取消了导出",
    }
  }

  const localStorageData = collectLocalStorage()
  const projects = await collectProjects()

  const params: ExportParams = {
    savePath,
    localStorageData,
    projects,
  }

  let unlisten: UnlistenFn | undefined
  try {
    if (onProgress) {
      unlisten = await listen("backup-progress", (event) => {
        onProgress(event.payload as never)
      })
    }

    const result = await invokeTyped("export_backup", { params })
    return result
  } finally {
    safeUnlisten(unlisten)
  }
}

/** Request cancellation of the in-progress export backup. */
export async function cancelBackup(): Promise<void> {
  await invokeTyped("cancel_backup")
}

const BACKUP_ROOT_DOCS = ["soul.md", "schema.md", "purpose.md"] as const

async function safeFileExists(path: string): Promise<boolean> {
  try {
    return await fileExists(path)
  } catch (err) {
    logger.warn("BackupExport", "探测备份文件存在性失败，按不存在处理", { path, error: toErrorMessage(err) })
    return false
  }
}

async function safeListDirectory(path: string): Promise<FileNode[]> {
  try {
    return (await listDirectory(path)) ?? []
  } catch (err) {
    logger.warn("BackupExport", "列举备份目录失败，降级为空目录", { path, error: toErrorMessage(err) })
    return []
  }
}

function collectLeafRelativePaths(
  nodes: readonly FileNode[],
  prefix = "",
  out: string[] = [],
): string[] {
  for (const node of nodes) {
    const seg = (node.name ?? "").replace(/^[/\\]+|[/\\]+$/g, "")
    const rel = prefix ? (seg ? `${prefix}/${seg}` : prefix) : seg
    if (node.is_dir) {
      if (Array.isArray(node.children) && node.children.length > 0) {
        collectLeafRelativePaths(node.children, rel, out)
      }
      continue
    }
    if (rel) {
      out.push(rel)
    } else if (node.path) {
      out.push(normalizePath(node.path))
    }
  }
  return out
}

async function countFilesInDir(dirPath: string): Promise<number> {
  if (!(await safeFileExists(dirPath))) return 0
  const nodes = await safeListDirectory(dirPath)
  return collectLeafRelativePaths(nodes).length
}

/**
 * 只读盘点项目 8 类可备份内容（正文/大纲/设定/快照/草稿箱 .qm-drafts/状态/事实库/书魂文档）。
 * 零新 Rust IPC；严格遵循 QM/ 优先于 wiki/ 的目录契约（对齐后端 canon/export_fs.rs），
 * 且基于 `FileNode.name` 递归拼接相对路径，兼容 Rust `list_directory` 将 `QM/` 虚拟化为 `wiki/` 的路径重写与 Windows 盘符大小写差异。
 */
export async function inventoryProjectBackupScope(
  projectPath: string,
): Promise<ProjectBackupScopeInventory> {
  const root = normalizePath(projectPath).replace(/\/+$/, "")
  if (!root) {
    return {
      chapters: 0,
      outlines: 0,
      settings: 0,
      snapshots: 0,
      qmDrafts: 0,
      status: 0,
      canonLancedb: 0,
      rootDocs: 0,
      knowledgeRoot: null,
    }
  }

  let knowledgeRoot: "QM" | "wiki" | null = null
  if (await safeFileExists(`${root}/QM`)) {
    knowledgeRoot = "QM"
  } else if (await safeFileExists(`${root}/wiki`)) {
    knowledgeRoot = "wiki"
  }

  let chapters = 0
  let outlines = 0
  let settings = 0
  if (knowledgeRoot) {
    const nodes = await safeListDirectory(`${root}/${knowledgeRoot}`)
    const relFiles = collectLeafRelativePaths(nodes)
    for (const rel of relFiles) {
      const lower = rel.toLowerCase()
      if (lower.startsWith("backups/") || lower.includes("/.t34c-") || lower.startsWith(".t34c-")) {
        continue
      }
      if (lower.startsWith("chapters/")) {
        chapters += 1
      } else if (lower.startsWith("outlines/")) {
        outlines += 1
      } else {
        settings += 1
      }
    }
  }

  const [snapshots, qmDrafts, hasStatus, canonLancedb, rootDocFlags] = await Promise.all([
    countFilesInDir(`${root}/.novel/snapshots`),
    countFilesInDir(`${root}/.qm-drafts`),
    safeFileExists(`${root}/.novel/status.json`),
    countFilesInDir(`${root}/.niko-buddy/lancedb`),
    Promise.all(BACKUP_ROOT_DOCS.map((doc) => safeFileExists(`${root}/${doc}`))),
  ])

  return {
    chapters,
    outlines,
    settings,
    snapshots,
    qmDrafts,
    status: hasStatus ? 1 : 0,
    canonLancedb,
    rootDocs: rootDocFlags.filter(Boolean).length,
    knowledgeRoot,
  }
}
