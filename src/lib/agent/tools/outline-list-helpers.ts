/**
 * list_outlines 列表与标注：文件夹优先，旧 frontmatter type 仅作兼容附加。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { DEFAULT_OUTLINE_FOLDERS } from "@/lib/novel/kernel"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import {
  isDefaultReadTextFile,
  resolveRunDirectoryCache,
  type ListDirectoryFn,
} from "./read-markdown-resource"

const STANDARD_OUTLINE_FOLDERS = new Set(DEFAULT_OUTLINE_FOLDERS.map((folder) => folder.name))

export interface OutlineListEntry {
  /** 相对 outlines 根目录的路径，含 .md */
  relativePath: string
  absolutePath: string
  /** 路径首段命中标准大纲文件夹时 */
  folder?: string
  type?: string
  outlineType?: string
}

function scalarFrontmatterString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim()) return value.trim()
  /* v8 ignore next -- 台账 outline-list-helpers.ts L25：scalarFrontmatterString 的唯一两个调用点传的是 parseFrontmatter 的 type / outline_type，YAML 解析已把标量统一成字符串，数值分支不可达 */
  if (typeof value === "number" && Number.isFinite(value)) return String(value)
  return undefined
}

export function extractOutlineTypeFields(content: string): {
  type?: string
  outlineType?: string
} {
  const { frontmatter } = parseFrontmatter(content)
  if (!frontmatter) return {}
  return {
    type: scalarFrontmatterString(frontmatter.type),
    outlineType: scalarFrontmatterString(frontmatter.outline_type),
  }
}

/** 从相对路径首段解析标准大纲文件夹名 */
export function extractOutlineFolder(relativePath: string): string | undefined {
  const first = relativePath.split("/").filter(Boolean)[0]
  if (!first || first.toLowerCase().endsWith(".md")) return undefined
  return STANDARD_OUTLINE_FOLDERS.has(first) ? first : undefined
}

interface CollectedOutlineFile {
  name: string
  path: string
  mtime_ms?: number
}

interface OutlineFrontmatterCacheEntry {
  mtimeMs: number
  type?: string
  outlineType?: string
}

const OUTLINE_READ_CONCURRENCY = 12
const MAX_FRONTMATTER_CACHE_ENTRIES = 512
/** 文件系统 mtime 粒度可能为 1s，2s 窗口内跳过缓存避免返回同秒覆写前的陈旧 frontmatter。 */
const RACY_MTIME_WINDOW_MS = 2000
const outlineFrontmatterCache = new Map<string, OutlineFrontmatterCacheEntry>()

/** 清空大纲 frontmatter 元数据缓存（测试或强制刷新用）。 */
export function clearOutlineFrontmatterCache(): void {
  outlineFrontmatterCache.clear()
}

/** 使单个大纲文件的 frontmatter 缓存失效（写盘成功后调用，避免同秒 mtime 命中旧元数据）。 */
export function invalidateOutlineFrontmatterCachePath(filePath: string): void {
  outlineFrontmatterCache.delete(normalizePath(filePath))
}

function readOutlineFrontmatterCache(
  filePath: string,
  mtimeMs: number,
): OutlineFrontmatterCacheEntry | undefined {
  if (Math.abs(Date.now() - mtimeMs) <= RACY_MTIME_WINDOW_MS) return undefined
  const key = normalizePath(filePath)
  const cached = outlineFrontmatterCache.get(key)
  if (!cached || cached.mtimeMs !== mtimeMs) return undefined
  outlineFrontmatterCache.delete(key)
  outlineFrontmatterCache.set(key, cached)
  return cached
}

function writeOutlineFrontmatterCache(
  filePath: string,
  entry: OutlineFrontmatterCacheEntry,
): void {
  const key = normalizePath(filePath)
  outlineFrontmatterCache.delete(key)
  if (outlineFrontmatterCache.size >= MAX_FRONTMATTER_CACHE_ENTRIES) {
    const oldestKey = outlineFrontmatterCache.keys().next().value
    if (oldestKey !== undefined) outlineFrontmatterCache.delete(oldestKey)
  }
  outlineFrontmatterCache.set(key, entry)
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current], current)
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()))
  return results
}

async function safeListOutlineDir(
  dirPath: string,
  maxDepth: number,
  listDir: ListDirectoryFn,
): Promise<FileNode[]> {
  try {
    return await listDir(dirPath, { maxDepth })
  } catch (err) {
    logger.warn("outline-list-helpers", "failed to list outline directory, fallback empty", {
      path: dirPath,
      error: toErrorMessage(err),
    })
    return []
  }
}

async function walkOutlineEntries(
  entries: FileNode[],
  depth: number,
  maxDepth: number,
  listDir: ListDirectoryFn,
): Promise<CollectedOutlineFile[]> {
  const files: CollectedOutlineFile[] = []
  const unexpandedDirs = entries.filter(
    (entry) => entry.is_dir && depth < maxDepth && entry.children === undefined,
  )
  const fetchedByPath = new Map<string, FileNode[]>()
  if (unexpandedDirs.length > 0) {
    const remainingDepth = Math.max(1, maxDepth - depth)
    const fetched = await Promise.all(
      unexpandedDirs.map(async (dir) => ({
        path: dir.path,
        children: await safeListOutlineDir(dir.path, remainingDepth, listDir),
      })),
    )
    for (const item of fetched) {
      fetchedByPath.set(item.path, item.children)
    }
  }

  for (const entry of entries) {
    if (!entry.is_dir) {
      if (entry.name.toLowerCase().endsWith(".md")) {
        files.push({
          name: entry.name,
          path: entry.path,
          ...(typeof entry.mtime_ms === "number" ? { mtime_ms: entry.mtime_ms } : {}),
        })
      }
      continue
    }
    if (depth >= maxDepth) continue
    const childNodes = Array.isArray(entry.children)
      ? entry.children
      : (fetchedByPath.get(entry.path) ?? [])
    files.push(...(await walkOutlineEntries(childNodes, depth + 1, maxDepth, listDir)))
  }
  return files
}

async function collectOutlineMarkdownFiles(
  rootDir: string,
  depth = 0,
  maxDepth = 4,
  listDir: ListDirectoryFn = listDirectory,
): Promise<CollectedOutlineFile[]> {
  const entries = await safeListOutlineDir(rootDir, maxDepth + 1, listDir)
  return walkOutlineEntries(entries, depth, maxDepth, listDir)
}

function toRelativePath(outlinesDir: string, absolutePath: string): string {
  const root = normalizePath(outlinesDir).replace(/\/$/, "")
  const full = normalizePath(absolutePath)
  if (full === root) return ""
  if (full.startsWith(`${root}/`)) return full.slice(root.length + 1)
  return full.split("/").pop() ?? full
}

export function formatOutlineListLine(entry: OutlineListEntry, index: number): string {
  const parts = [`${index + 1}. ${entry.relativePath}`]
  if (entry.folder) parts.push(`folder=${entry.folder}`)
  if (entry.type) parts.push(`type=${entry.type}`)
  if (entry.outlineType) parts.push(`outline_type=${entry.outlineType}`)
  return parts.join("  ")
}

const FRONTMATTER_READ_CHARS = 8192

export async function listOutlineEntries(
  outlinesDir: string,
  readTextFile: (path: string) => Promise<string> = readFile,
): Promise<OutlineListEntry[]> {
  const listDir = resolveRunDirectoryCache(readTextFile)?.listDirectory ?? listDirectory
  const useFrontmatterCache = isDefaultReadTextFile(readTextFile)
  const files = await collectOutlineMarkdownFiles(outlinesDir, 0, 4, listDir)
  // 有界并发读取 + mtime 校验的 LRU frontmatter 缓存，避免一次性打满 IPC 与重复解析。
  const entries = await mapWithConcurrency(files, OUTLINE_READ_CONCURRENCY, async (file) => {
    const relativePath = toRelativePath(outlinesDir, file.path) || file.name
    const folder = extractOutlineFolder(relativePath)
    let type: string | undefined
    let outlineType: string | undefined
    const validMtime =
      typeof file.mtime_ms === "number" && Number.isFinite(file.mtime_ms) && file.mtime_ms > 0
        ? file.mtime_ms
        : undefined
    const cached =
      useFrontmatterCache && validMtime !== undefined
        ? readOutlineFrontmatterCache(file.path, validMtime)
        : undefined
    if (cached) {
      type = cached.type
      outlineType = cached.outlineType
    } else {
      try {
        const content = await readTextFile(file.path)
        // 只需 frontmatter；大卷纲全文可达数百 KB，避免 list 时整文件读入。
        const fields = extractOutlineTypeFields(content.slice(0, FRONTMATTER_READ_CHARS))
        type = fields.type
        outlineType = fields.outlineType
        if (useFrontmatterCache && validMtime !== undefined) {
          writeOutlineFrontmatterCache(file.path, {
            mtimeMs: validMtime,
            type,
            outlineType,
          })
        }
      } catch (err) {
        // 单个文件读失败仍列入清单
        logger.warn("outline-list-helpers", "failed to read outline frontmatter, keeping entry", {
          path: file.path,
          error: toErrorMessage(err),
        })
      }
    }
    return {
      relativePath,
      absolutePath: file.path,
      folder,
      type,
      outlineType,
    }
  })

  entries.sort((a, b) =>
    a.relativePath.localeCompare(b.relativePath, "zh-Hans-CN", { numeric: true }),
  )
  return entries
}

export function buildOutlineListToolResult(
  entries: OutlineListEntry[],
  targetChapterNumber?: number,
): string {
  if (entries.length === 0) {
    return "可用大纲列表:\n（空）"
  }

  const lines = [
    "可用大纲列表:",
    ...entries.map((entry, index) => formatOutlineListLine(entry, index)),
    "",
    "说明：优先按文件夹（folder）分流；无标准文件夹时再参考旧 frontmatter 的 type / outline_type。",
    "- 大纲：索引/总纲入口，用来发现规则与卷纲入口；通常不是本章剧情细纲。",
    "- 设定：全书硬约束/机制，写正文前关注并读取相关项；不要用章号匹配。",
    "- 章纲：本章主候选，按目标章号定位后读正文。",
    "- 卷纲：卷级候选，确认章号落在该卷后再读。",
    "- 人物小传 / 伏笔 / 组织：辅助资料，不当本章剧情大纲。",
    "- 旧兼容：overview≈大纲，concept≈设定，outline≈卷纲/章纲（视 outline_type）。",
    "不要只凭文件名选择；不要跳过 大纲/设定（或旧 overview/concept）只读一份卷纲。",
  ]

  if (typeof targetChapterNumber === "number" && targetChapterNumber > 0) {
    lines.push(
      `本次目标章号：第 ${targetChapterNumber} 章。请优先在章纲中定位，并结合设定/大纲约束，为该章找到对应大纲。`,
    )
  }

  return lines.join("\n")
}
