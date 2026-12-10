/**
 * @license MIT © Niko Buddy
 *
 * Scheduled import — periodic file-system scan that copies new or
 * changed files from a watched directory into the project's source
 * tree and enqueues them for LLM ingestion.
 */
import {
  copyFile,
  fileExists,
  getFileMd5,
  getFileSize,
  listDirectory,
  preprocessFile,
  readFile,
  writeFileAtomic,
} from "@/commands/fs"
import type { FileNode, WikiProject } from "@/types/wiki"
import { isAbsolutePath, normalizePath } from "@/lib/path-utils"
import { getOptionalWikiState, getWikiStorePort } from "@/lib/novel/host-port"
import { resolveDefaultModel } from "@/lib/novel/kernel"
import type { ScheduledImportConfig } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"
// ISS-20260708-001（依赖倒置）：lib 热路径只依赖抽象/类型。
// 具体持久化实现经 ScanOptions.configPort 注入；缺省经动态 import 懒加载，
// 不再静态 import @/lib/project-store（Settings 持久化层）。
import type { ScheduledImportConfigPort } from "@/lib/settings-ports"
import { loadDefaultScheduledImportConfigPort } from "@/lib/settings-ports"
import {
  enqueueSourceIngest,
  isIngestableSourcePath,
} from "@/lib/source-lifecycle"

// ── Types ──────────────────────────────────────────────────────────

interface ImportDb {
  files: Record<string, string>
  lastScan: number | null
}

interface ImportDbStore {
  version: 1
  directories: Record<string, ImportDb>
}

type ScanOptions = { runId?: number; configPort?: ScheduledImportConfigPort }

/** scanAndImport 单次扫描结果统计（供 UI 反馈扫描条数）。
 *  F15：新增可选 `skippedCount`——被跳过的文件数（非可导入类型/超限/未变更），
 *  与 `scanned`（目录文件总数）并列，供 UI 文案区分“扫描/导入/跳过”。 */
export interface ScheduledScanSummary {
  scanned: number
  imported: number
  failed: number
  skipped: boolean
  skippedCount?: number
}

const EMPTY_DB: ImportDb = { files: {}, lastScan: null }

let scanTimer: ReturnType<typeof setInterval> | null = null
let scanning = false
let activeRunId = 0

const DB_PATH = ".niko-buddy/scheduled-import-db.json"
const LEGACY_DB_DIR = ".llm-wiki-imported"
const SI_DIR = "scheduled-import"
const MAX_BYTES = 100 * 1024 * 1024
const SENSITIVE_EXTS = new Set(["json", "yaml", "yml", "xml"])
const RESERVED_NAMES = new Set([
  "con", "prn", "aux", "nul",
  "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9",
  "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
])

// ── Helpers ────────────────────────────────────────────────────────

function emptyStore(): ImportDbStore { return { version: 1, directories: {} } }

function dbFilePath(pp: string): string { return `${normalizePath(pp)}/${DB_PATH}` }

function dbKey(importPath: string): string {
  const n = normalizePath(importPath)
  return /^[A-Za-z]:\//.test(n) || n.startsWith("//") ? n.toLowerCase() : n
}

function cloneDb(db: ImportDb): ImportDb { return { files: { ...db.files }, lastScan: db.lastScan } }

function isInside(path: string, parent: string): boolean {
  const np = normalizePath(path)
  const pp = normalizePath(parent).replace(/\/+$/, "")
  return np === pp || np.startsWith(`${pp}/`)
}

function subpath(pp: string, rel: string): string { return `${normalizePath(pp)}/${rel}` }

function stableSuffix(input: string): string {
  let hash = 2166136261
  for (let i = 0; i < input.length; i++) { hash ^= input.charCodeAt(i); hash = Math.imul(hash, 16777619) }
  return (hash >>> 0).toString(36).slice(0, 6)
}

function sanitiseSegment(seg: string): string {
  let v = seg.replace(/[<>:"|?*\x00-\x1F]/g, "_").replace(/[. ]+$/g, "").trim()
  if (!v) v = "_"
  /* v8 ignore next */
  const stem = v.split(".")[0]?.toLowerCase() ?? v.toLowerCase()
  if (RESERVED_NAMES.has(stem)) v = `_${v}`
  return v
}

function appendSuffix(name: string, suffix: string): string {
  const dot = name.lastIndexOf(".")
  return dot > 0 ? `${name.slice(0, dot)}-${suffix}${name.slice(dot)}` : `${name}-${suffix}`
}

function safeRelPath(path: string): string {
  const norm = normalizePath(path)
  const parts = norm.split("/").filter((p) => p && p !== "." && p !== "..")
  const safe = parts.map(sanitiseSegment)
  if (safe.length === 0) return "_"
  const joined = safe.join("/")
  if (joined !== parts.join("/")) {
    const last = safe[safe.length - 1]
    safe[safe.length - 1] = appendSuffix(last, stableSuffix(norm))
  }
  return safe.join("/")
}

export function isScheduledImportInternalPath(path: string): boolean {
  const parts = normalizePath(path).split("/")
  return parts.includes(LEGACY_DB_DIR) || parts.includes(".niko-buddy") || parts.includes(".llm-wiki")
}

export function shouldSkipScheduledImportFile(projectPath: string, filePath: string): boolean {
  const path = normalizePath(filePath)
  const pp = normalizePath(projectPath)
  if (isScheduledImportInternalPath(path)) return true
  if (isInside(path, subpath(pp, "wiki"))) return true
  if (isInside(path, subpath(pp, "raw/sources/.cache"))) return true
  /* v8 ignore next */
  const name = path.split("/").pop() ?? ""
  return name.startsWith(".")
}

function isSensitiveConfig(path: string): boolean {
  /* v8 ignore next */
  const name = normalizePath(path).split("/").pop() ?? ""
  const ext = name.includes(".") ? name.split(".").pop()?.toLowerCase() : ""
  return Boolean(ext && SENSITIVE_EXTS.has(ext))
}

export function resolveImportPath(projectPath: string, configPath: string): string {
  const path = normalizePath(configPath || "raw/sources")
  return isAbsolutePath(path) ? path : `${normalizePath(projectPath)}/${path}`
}

export function scheduledImportDestinationForFile(
  projectPath: string,
  importPath: string,
  file: Pick<FileNode, "path" | "name">,
): string {
  const pp = normalizePath(projectPath)
  const src = normalizePath(file.path)
  const sourcesRoot = subpath(pp, "raw/sources")
  if (isInside(src, sourcesRoot)) return src

  const root = normalizePath(importPath).replace(/\/+$/, "")
  const rel = src === root || !src.startsWith(`${root}/`) ? file.name : src.slice(root.length + 1)
  return `${sourcesRoot}/${SI_DIR}/${safeRelPath(rel)}`
}

function collectFiles(nodes: FileNode[]): FileNode[] {
  const out: FileNode[] = []
  for (const n of nodes) {
    if (!n.is_dir) out.push(n)
    else if (n.children) out.push(...collectFiles(n.children))
  }
  return out
}

// ── DB persistence ─────────────────────────────────────────────────

async function loadDbStore(pp: string): Promise<ImportDbStore> {
  try {
    if (!(await fileExists(dbFilePath(pp)))) return emptyStore()
    const parsed = JSON.parse(await readFile(dbFilePath(pp))) as Partial<ImportDbStore>
    if (!parsed.directories || typeof parsed.directories !== "object") return emptyStore()
    return { version: 1, directories: parsed.directories as Record<string, ImportDb> }
  } catch (err) { logger.warn("scheduled-import", "loadDbStore failed fallback empty", { error: toErrorMessage(err) }); return emptyStore() }
}

async function loadDb(pp: string, importPath: string): Promise<ImportDb> {
  const store = await loadDbStore(pp)
  return cloneDb(store.directories[dbKey(importPath)] ?? EMPTY_DB)
}

async function saveDb(pp: string, importPath: string, db: ImportDb): Promise<void> {
  const store: ImportDbStore = { version: 1, directories: { [dbKey(importPath)]: cloneDb(db) } }
  await writeFileAtomic(dbFilePath(pp), JSON.stringify(store, null, 2))
}

function isCurrentProject(projectId: string): boolean {
  return getOptionalWikiState()?.project?.id === projectId
}

function isCurrentRun(projectId: string, runId?: number): boolean {
  return isCurrentProject(projectId) && (runId === undefined || runId === activeRunId)
}

// ── Public API ─────────────────────────────────────────────────────

export async function scanAndImport(
  project: WikiProject,
  importPath: string,
  options: ScanOptions = {},
): Promise<ScheduledScanSummary> {
  if (!importPath || scanning) return { scanned: 0, imported: 0, failed: 0, skipped: true }
  scanning = true
  const summary: ScheduledScanSummary = { scanned: 0, imported: 0, failed: 0, skipped: false, skippedCount: 0 }
  const pp = normalizePath(project.path)
  const importRoot = resolveImportPath(pp, importPath)

  try {
    if (!isCurrentRun(project.id, options.runId)) return summary

    const tree = await listDirectory(importRoot)
    const db = await loadDb(pp, importRoot)
    const nextDb: ImportDb = { files: {}, lastScan: Date.now() }
    const llmConfig = resolveDefaultModel(getWikiStorePort().getState().llmConfig)
    const changed: Array<{ key: string; md5: string; destPath: string }> = []

    for (const file of collectFiles(tree)) {
      try {
        const srcPath = normalizePath(file.path)
        if (shouldSkipScheduledImportFile(pp, srcPath) || isSensitiveConfig(srcPath) || !isIngestableSourcePath(srcPath)) { summary.skippedCount = (summary.skippedCount ?? 0) + 1; continue }
        if (!isCurrentRun(project.id, options.runId)) return summary

        const size = await getFileSize(srcPath)
        if (size > MAX_BYTES) { console.warn(`[scheduled-import] skipping ${srcPath}: ${(size / 1024 / 1024).toFixed(1)} MB exceeds 100 MB limit`); summary.skippedCount = (summary.skippedCount ?? 0) + 1; continue }

        const key = srcPath
        const md5 = await getFileMd5(srcPath)
        if (db.files[key] === md5) { nextDb.files[key] = md5; summary.skippedCount = (summary.skippedCount ?? 0) + 1; continue }

        const destPath = scheduledImportDestinationForFile(pp, importRoot, file)
        if (normalizePath(destPath) !== srcPath) await copyFile(srcPath, destPath)
        changed.push({ key, md5, destPath })
      } catch (err) { console.warn(`[scheduled-import] skipped ${file.path}:`, err); summary.failed += 1 }
    }
    summary.scanned = collectFiles(tree).length

    if (!isCurrentRun(project.id, options.runId)) return summary

    if (changed.length > 0) {
      const destPaths = changed.map((c) => c.destPath)
      // DEBUG#8 / defensive D1：preprocessFile 失败被空 catch 吞掉，失败文件仍被计入 imported。
      // 预处理是 best-effort（文件仍会被 ingest），但失败必须可观测，不能静默。
      await Promise.all(
        destPaths.map((p) =>
          preprocessFile(p).catch((err) => {
            console.warn(
              `[scheduled-import] preprocess failed for ${p}:`,
              toErrorMessage(err),
            )
          }),
        ),
      )
      if (isCurrentRun(project.id, options.runId)) {
        const ids = await enqueueSourceIngest(project, destPaths, llmConfig)
        if (ids.length > 0) {
          for (const c of changed) nextDb.files[c.key] = c.md5
          summary.imported = changed.length
          const projectTree = await listDirectory(pp)
          getWikiStorePort().getState().setFileTree(projectTree)
          getWikiStorePort().getState().bumpDataVersion()
        } else {
          console.warn("[scheduled-import] LLM is not configured; changed files were not marked imported")
        }
      }
    }

    await saveDb(pp, importRoot, nextDb)
    const configPort = options.configPort ?? await loadDefaultScheduledImportConfigPort()
    const currentConfig = await configPort.loadScheduledImportConfig(pp)
    if (currentConfig) {
      await configPort.saveScheduledImportConfig(pp, { ...currentConfig, lastScan: nextDb.lastScan })
    }
    if (isCurrentProject(project.id) && currentConfig) {
      getWikiStorePort().getState().setScheduledImportConfig({ ...currentConfig, lastScan: nextDb.lastScan })
    }
  } catch (err) {
    console.error("Scheduled import scan failed:", err)
    summary.failed += 1
  } finally {
    scanning = false
  }
  return summary
}

export function startScheduledImport(project: WikiProject, config: ScheduledImportConfig): void {
  stopScheduledImport()
  if (!config.enabled || !config.path || config.interval <= 0) return

  const runId = ++activeRunId
  const ms = Math.max(1, Math.min(1440, config.interval)) * 60_000
  void scanAndImport(project, config.path, { runId })
  scanTimer = setInterval(() => { void scanAndImport(project, config.path, { runId }) }, ms)
}

export function stopScheduledImport(): void {
  activeRunId += 1
  if (scanTimer) { clearInterval(scanTimer); scanTimer = null }
}
