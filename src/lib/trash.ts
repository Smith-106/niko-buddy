// SPDX-License-Identifier: GPL-3.0-only
/**
 * Soft-delete trash system: move files to `.trash/`, restore them,
 * and periodically purge expired items.
 */
import { createDirectory, deleteFile, fileExists, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { makeChapterFileStem, makeSafeFileSlug } from "@/lib/wiki-filename"
import { logger, pad, toErrorMessage } from "@/lib/utils"
import { syncWikiFtsAfterDelete, syncWikiFtsAfterWrite } from "@/lib/wiki-fts-sync"

export type TrashItemKind = "chapter" | "outline" | "page" | "file" | "history"

export interface TrashItem {
  id: string
  name: string
  originalPath: string
  trashPath: string
  deletedAt: number
  expiresAt: number
  kind: TrashItemKind
}

export interface RestoreTrashResult {
  item: TrashItem
  restoredPath: string
  renamed: boolean
}

const RETENTION_DAYS = 30
const DAY_MS = 86_400_000

const trashLocks = new Map<string, Promise<unknown>>()

function withTrashLock<T>(projectPath: string, fn: () => Promise<T>): Promise<T> {
  const key = normalizePath(projectPath).replace(/\/+$/, "").toLowerCase()
  const prev = trashLocks.get(key) ?? Promise.resolve()
  const run = prev.then(() => fn())
  const tracked = run.then(
    () => undefined,
    (err) => {
      logger.warn("trash", "queued trash mutation rejected", {
        projectPath: key,
        error: toErrorMessage(err),
      })
    },
  )
  const cleanup = tracked.then(() => {
    if (trashLocks.get(key) === cleanup) {
      trashLocks.delete(key)
    }
  })
  trashLocks.set(key, cleanup)
  return run
}

// ── Path helpers ───────────────────────────────────────────────────

function trashRoot(pp: string): string {
  return `${normalizePath(pp)}/.trash`
}
function trashFilesDir(pp: string): string {
  return `${trashRoot(pp)}/files`
}
function trashIndexFile(pp: string): string {
  return `${trashRoot(pp)}/items.json`
}

// ── String helpers ─────────────────────────────────────────────────

function basename(p: string): string {
  const n = normalizePath(p)
  return n.slice(n.lastIndexOf("/") + 1)
}
function dirname(p: string): string {
  const n = normalizePath(p)
  const i = n.lastIndexOf("/")
  return i >= 0 ? n.slice(0, i) : ""
}
function extOf(name: string): string {
  const i = name.lastIndexOf(".")
  return i > 0 ? name.slice(i) : ""
}
function stemOf(name: string): string {
  const ext = extOf(name)
  return ext ? name.slice(0, -ext.length) : name
}

function formatTimestamp(ts: number): string {
  const d = new Date(ts)
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
}

function generateId(now: number): string {
  return `${formatTimestamp(now)}-${Math.random().toString(36).slice(2, 8)}`
}

// ── Frontmatter extraction ─────────────────────────────────────────

function readFrontmatterField(content: string, field: string): string | null {
  const esc = field.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return content.match(new RegExp(`^${esc}:\\s*["']?(.+?)["']?\\s*$`, "m"))?.[1]?.trim() ?? null
}

function resolveTitle(content: string, fallback: string): string {
  return readFrontmatterField(content, "title") ?? content.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? stemOf(fallback)
}

function resolveChapterNum(content: string): number | null {
  const raw = readFrontmatterField(content, "chapter_number")
  if (!raw) return null
  const n = Number.parseInt(raw, 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

function buildConflictStem(item: TrashItem, content: string): string {
  const title = resolveTitle(content, item.name)
  if (item.kind === "chapter") return makeChapterFileStem(title, resolveChapterNum(content))
  if (item.kind === "outline") return makeSafeFileSlug(title, stemOf(item.name))
  return stemOf(item.name)
}

// ── Persistence ────────────────────────────────────────────────────

function parseItems(raw: string): TrashItem[] {
  const arr = JSON.parse(raw)
  if (!Array.isArray(arr)) return []
  return arr.filter((o): o is TrashItem =>
    o != null && typeof o === "object" &&
    typeof o.id === "string" &&
    typeof o.name === "string" &&
    typeof o.originalPath === "string" &&
    typeof o.trashPath === "string" &&
    typeof o.deletedAt === "number" &&
    typeof o.expiresAt === "number" &&
    typeof o.kind === "string",
  )
}

async function readItems(
  pp: string,
  options?: { backupCorrupt?: boolean; failOnReadError?: boolean; now?: number },
): Promise<TrashItem[]> {
  const indexPath = trashIndexFile(pp)
  let raw: string
  try {
    raw = await readFile(indexPath)
  } catch (err) {
    if (options?.failOnReadError) {
      let exists = true
      try {
        exists = await fileExists(indexPath)
      } catch (existsErr) {
        logger.warn("trash", "fileExists check on trash index failed; failing closed", {
          indexPath,
          error: toErrorMessage(existsErr),
        })
        exists = true
      }
      if (exists) {
        logger.error("trash", "readItems failed while trash index exists; aborting mutation", {
          indexPath,
          error: toErrorMessage(err),
        })
        throw err
      }
    }
    logger.warn("trash", "readItems index fallback empty", { error: toErrorMessage(err) })
    return []
  }
  try {
    return parseItems(raw)
  } catch (err) {
    logger.warn("trash", "readItems index JSON parse failed", { indexPath, error: toErrorMessage(err) })
    if (options?.backupCorrupt && raw.trim().length > 0) {
      const stamp = formatTimestamp(options.now ?? Date.now())
      const backupPath = `${trashRoot(pp)}/items.corrupt-${stamp}.json`
      try {
        await createDirectory(trashRoot(pp))
        await writeFileAtomic(backupPath, raw)
      } catch (backupErr) {
        logger.error("trash", "backup corrupt trash index failed; aborting overwrite", {
          backupPath,
          error: toErrorMessage(backupErr),
        })
        throw backupErr
      }
    }
    return []
  }
}

async function writeItems(pp: string, items: TrashItem[]): Promise<void> {
  await createDirectory(trashRoot(pp))
  await writeFileAtomic(trashIndexFile(pp), JSON.stringify(items, null, 2))
}

async function ensureDirs(pp: string): Promise<void> {
  await createDirectory(trashRoot(pp))
  await createDirectory(trashFilesDir(pp))
}

// ── Public API ─────────────────────────────────────────────────────

/** List trash items sorted newest-first. */
export async function listTrashItems(projectPath: string): Promise<TrashItem[]> {
  const items = await readItems(projectPath)
  return items.sort((a, b) => b.deletedAt - a.deletedAt)
}

/** Move a file into the trash, returning the created trash item. */
export async function moveFileToTrash(
  projectPath: string,
  filePath: string,
  kind: TrashItemKind,
  now = Date.now(),
): Promise<TrashItem> {
  return withTrashLock(projectPath, async () => {
    const pp = normalizePath(projectPath)
    const fullPath = normalizePath(filePath)
    const name = basename(fullPath)
    const id = generateId(now)
    const destPath = `${trashFilesDir(pp)}/${id}${extOf(name)}`

    let content: string
    try {
      content = await readFile(fullPath)
    } catch (err) {
      let stillExists = true
      try {
        stillExists = await fileExists(fullPath)
      } catch (existsErr) {
        logger.warn("trash", "fileExists check failed after readFile error; failing closed", {
          fullPath,
          error: toErrorMessage(existsErr),
        })
        stillExists = true
      }
      if (stillExists) {
        logger.error("trash", "read source before trashing failed while file exists; aborting", {
          fullPath,
          error: toErrorMessage(err),
        })
        throw err
      }
      logger.warn("trash", "read source before trashing failed and file is absent; recording empty tombstone", {
        fullPath,
        error: toErrorMessage(err),
      })
      content = ""
    }

    await ensureDirs(pp)
    await writeFileAtomic(destPath, content)

    const item: TrashItem = {
      id,
      name,
      originalPath: fullPath,
      trashPath: destPath,
      deletedAt: now,
      expiresAt: now + RETENTION_DAYS * DAY_MS,
      kind,
    }
    const items = await readItems(pp, { backupCorrupt: true, failOnReadError: true, now })
    await writeItems(pp, [item, ...items])

    let deletedOriginal = false
    try {
      await deleteFile(fullPath)
      deletedOriginal = true
    } catch (err) {
      logger.warn("trash", "deleteFile original after trashing failed (ghost entry)", {
        fullPath,
        error: toErrorMessage(err),
      })
    }
    if (deletedOriginal) {
      await syncWikiFtsAfterDelete(pp, [fullPath])
    }
    return item
  })
}

/** Resolve a conflict-free restore path, appending a counter if needed. */
async function resolveRestoreTarget(item: TrashItem, content: string): Promise<{ path: string; renamed: boolean }> {
  const original = normalizePath(item.originalPath)
  if (!(await fileExists(original))) return { path: original, renamed: false }

  const dir = dirname(original)
  const name = basename(original)
  const ext = extOf(name)
  const stem = buildConflictStem(item, content)
  const candidate = `${dir}/${stem}${ext}`
  if (!(await fileExists(candidate))) return { path: candidate, renamed: true }

  let idx = 2
  for (;;) {
    const next = `${dir}/${stem}-${idx}${ext}`
    if (!(await fileExists(next))) return { path: next, renamed: true }
    idx++
  }
}

/** Restore a trashed file to its original (or conflict-resolved) path. */
export async function restoreTrashItem(
  projectPath: string,
  itemId: string,
  now = Date.now(),
): Promise<RestoreTrashResult> {
  return withTrashLock(projectPath, async () => {
    const pp = normalizePath(projectPath)
    const items = await readItems(pp, { failOnReadError: true, now })
    const item = items.find((c) => c.id === itemId)
    if (!item) throw new Error("回收站项目不存在")

    const content = await readFile(item.trashPath)

    const target = await resolveRestoreTarget(item, content)
    const dir = dirname(target.path)
    if (dir) await createDirectory(dir)
    await writeFileAtomic(target.path, content)
    await deleteFile(item.trashPath)
    await writeItems(pp, items.filter((c) => c.id !== itemId))
    await syncWikiFtsAfterWrite(pp, [target.path])

    return { item, restoredPath: target.path, renamed: target.renamed }
  })
}

/** Delete trash items whose retention period has expired. */
export async function cleanupExpiredTrashItems(
  projectPath: string,
  now = Date.now(),
): Promise<{ deletedCount: number }> {
  return withTrashLock(projectPath, async () => {
    const pp = normalizePath(projectPath)
    const items = await readItems(pp, { failOnReadError: true, now })
    const surviving: TrashItem[] = []
    let deletedCount = 0

    for (const item of items) {
      if (item.expiresAt <= now) {
        try { await deleteFile(item.trashPath) } catch (err) { logger.warn("trash", "purge expired trashPath failed (already gone)", { trashPath: item.trashPath, error: toErrorMessage(err) }) }
        deletedCount++
      } else {
        surviving.push(item)
      }
    }
    if (deletedCount > 0) await writeItems(pp, surviving)
    return { deletedCount }
  })
}

/** Days remaining before a trash item auto-expires. */
export function getTrashDaysRemaining(item: TrashItem, now = Date.now()): number {
  return Math.max(0, Math.ceil((item.expiresAt - now) / DAY_MS))
}

/** Read the full text content of a trashed file. */
export async function readTrashItemContent(item: TrashItem): Promise<string> {
  return await readFile(item.trashPath)
}

/** Permanently delete a single trash item. */
export async function permanentlyDeleteTrashItem(
  projectPath: string,
  itemId: string,
): Promise<void> {
  return withTrashLock(projectPath, async () => {
    const pp = normalizePath(projectPath)
    const items = await readItems(pp, { failOnReadError: true })
    const item = items.find((c) => c.id === itemId)
    if (!item) throw new Error("回收站项目不存在")
    try { await deleteFile(item.trashPath) } catch (err) { logger.warn("trash", "delete trashPath failed on permanent delete", { trashPath: item.trashPath, error: toErrorMessage(err) }) }
    await writeItems(pp, items.filter((c) => c.id !== itemId))
  })
}

/** Permanently delete every trash item. Returns the count removed. */
export async function permanentlyDeleteAllTrashItems(
  projectPath: string,
): Promise<number> {
  return withTrashLock(projectPath, async () => {
    const pp = normalizePath(projectPath)
    const items = await readItems(pp, { failOnReadError: true })
    for (const item of items) {
      try { await deleteFile(item.trashPath) } catch (err) { logger.warn("trash", "delete trashPath failed on clear all", { trashPath: item.trashPath, error: toErrorMessage(err) }) }
    }
    await writeItems(pp, [])
    return items.length
  })
}
