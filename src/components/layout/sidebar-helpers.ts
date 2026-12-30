import { fileExists, listDirectory, readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

/**
 * 次级侧栏模式：wiki=章节树，sources=大纲树；
 * 其余视图没有专属面板时一律回到章节树，避免沿用上一次的大纲面板。
 */
export function resolveSidebarMode(
  activeView: string,
  _selectedFile?: string | null,
): "knowledge" | "files" | null {
  if (activeView === "sources") return "files"
  return "knowledge"
}

export interface PendingPageInfo {
  path: string
  title: string
  type: "chapter" | "outline"
  tags: string[]
  origin?: string
}

export type ImportMemoryDecision = "extract" | "import-only" | "cancel"
export type ChapterImportDecision = "draft" | "final-only" | "final-and-batch-extract" | "cancel"

export type ImportMemoryDecisionRequest =
  | {
      kind: "outline"
      count: number
    }
  | {
      kind: "chapter"
      count: number
      sourceSummary?: string
    }

const TITLE_READ_CONCURRENCY = 8
const CHAPTER_TITLE_CACHE_LIMIT = 800

const chapterTitleCache = new Map<string, { mtimeMs: number; title: string }>()

/** #204.4：清空章节标题 mtimeMs 缓存（切书或测试重置调用）。 */
function clearExistingChapterTitlesCache(): void {
  chapterTitleCache.clear()
}

registerProjectResetCallback("sidebar-helpers", () => {
  clearExistingChapterTitlesCache()
})

function flattenChapterNodesWithMtime(
  nodes: readonly FileNode[],
): Array<{ name: string; path: string; mtimeMs?: number }> {
  const out: Array<{ name: string; path: string; mtimeMs?: number }> = []
  const stack: FileNode[] = [...nodes].reverse()
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node.is_dir && Array.isArray(node.children)) {
      for (let i = node.children.length - 1; i >= 0; i -= 1) {
        stack.push(node.children[i]!)
      }
      continue
    }
    if (!node.is_dir && node.name.toLowerCase().endsWith(".md")) {
      out.push({
        name: node.name,
        path: node.path,
        ...(typeof node.mtime_ms === "number" && Number.isFinite(node.mtime_ms) && node.mtime_ms > 0
          ? { mtimeMs: node.mtime_ms }
          : {}),
      })
    }
  }
  return out
}

function setCachedChapterTitle(key: string, mtimeMs: number, title: string): void {
  if (chapterTitleCache.has(key)) chapterTitleCache.delete(key)
  chapterTitleCache.set(key, { mtimeMs, title })
  while (chapterTitleCache.size > CHAPTER_TITLE_CACHE_LIMIT) {
    const oldest = chapterTitleCache.keys().next().value
    if (oldest === undefined) break
    chapterTitleCache.delete(oldest)
  }
}

export async function getExistingChapterTitles(projectPath: string): Promise<Set<string>> {
  const titles = new Set<string>()
  try {
    const tree = await listDirectory(`${projectPath}/wiki/chapters`)
    const files = flattenChapterNodesWithMtime(tree)
    const resolvedTitles = new Array<string>(files.length)
    const missingIndices: number[] = []

    for (let i = 0; i < files.length; i += 1) {
      const file = files[i]!
      const cacheKey = normalizePath(file.path)
      if (file.mtimeMs !== undefined) {
        const hit = chapterTitleCache.get(cacheKey)
        if (hit && hit.mtimeMs === file.mtimeMs) {
          resolvedTitles[i] = hit.title
          continue
        }
      }
      missingIndices.push(i)
    }

    // #204.4：未命中 mtimeMs 缓存的章节采用受控并发（8）读盘，消除 450 章无界 Promise.all 风暴
    let cursor = 0
    const workers = Math.min(TITLE_READ_CONCURRENCY, missingIndices.length)
    await Promise.all(
      Array.from({ length: workers }, async () => {
        while (cursor < missingIndices.length) {
          const fileIdx = missingIndices[cursor]!
          cursor += 1
          const file = files[fileIdx]!
          const fallbackTitle = file.name.replace(/\.md$/, "").replace(/-/g, " ").trim()
          try {
            const content = await readFile(file.path)
            const titleMatch = content.match(/^title:\s*["']?(.+?)["']?\s*$/m)
            const resolved = titleMatch?.[1] ? titleMatch[1].trim() : fallbackTitle
            resolvedTitles[fileIdx] = resolved
            if (file.mtimeMs !== undefined) {
              setCachedChapterTitle(normalizePath(file.path), file.mtimeMs, resolved)
            }
          } catch (err) {
            logger.warn("sidebar-helpers", "failed to read chapter file for title lookup, falling back to filename", {
              path: file.path,
              error: toErrorMessage(err),
            })
            resolvedTitles[fileIdx] = fallbackTitle
          }
        }
      }),
    )

    for (const title of resolvedTitles) {
      if (title !== undefined) titles.add(title)
    }
  } catch (err) {
    // Ignore missing chapter directories.
    logger.warn("sidebar-helpers", "failed to list chapters directory for existing titles", {
      error: toErrorMessage(err),
    })
  }
  return titles
}

export async function getUniqueWikiPagePath(dir: string, fileName: string): Promise<string> {
  const firstPath = `${dir}/${fileName}`
  if (!(await fileExists(firstPath))) return firstPath

  const extensionIndex = fileName.lastIndexOf(".")
  const stem = extensionIndex > 0 ? fileName.slice(0, extensionIndex) : fileName
  const extension = extensionIndex > 0 ? fileName.slice(extensionIndex) : ""
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${dir}/${stem}-${index}${extension}`
    if (!(await fileExists(candidate))) return candidate
  }

  return `${dir}/${stem}-${Date.now()}${extension}`
}
