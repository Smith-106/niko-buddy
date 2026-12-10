import type { Tool } from "../types"
import { listDirectory, readFile } from "@/commands/fs"
import { searchWikiFtsNative } from "@/lib/novel/kernel"
import { normalizePath } from "@/lib/path-utils"
import { isTauri } from "@/lib/platform"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import {
  isDefaultReadTextFile,
  resolveRunDirectoryCache,
  type ReadTextFile,
} from "./read-markdown-resource"

interface ChapterSearchMatch {
  chapterName: string
  path: string
  location: "正文" | "文件名"
  snippet: string
}

const MAX_RESULTS = 10
const SNIPPET_RADIUS = 80
const SEARCH_READ_BATCH_SIZE = 12

function deriveProjectPathFromChaptersDir(chaptersDir: string): string | null {
  const normalized = normalizePath(chaptersDir).replace(/\/+$/, "")
  const match = normalized.match(/^(.*)\/(?:wiki|QM)\/chapters$/i)
  return match?.[1] ?? null
}

function matchChapterContent(
  file: FileNode,
  content: string,
  keyword: string,
  keywordLower: string,
): ChapterSearchMatch | null {
  const chapterName = file.name.replace(/\.md$/i, "")
  const nameMatches = chapterName.toLowerCase().includes(keywordLower)
  const contentIndex = content.toLowerCase().indexOf(keywordLower)
  if (!nameMatches && contentIndex === -1) return null
  return {
    chapterName,
    path: file.path,
    location: contentIndex >= 0 ? "正文" : "文件名",
    snippet: contentIndex >= 0
      ? createContentSnippet(content, contentIndex, keyword.length)
      : createLeadingSnippet(content),
  }
}

async function scanChapterBatch(
  files: readonly FileNode[],
  keyword: string,
  keywordLower: string,
  readTextFile: ReadTextFile,
  matches: ChapterSearchMatch[],
  failedFiles: string[],
): Promise<void> {
  for (let start = 0; start < files.length && matches.length < MAX_RESULTS; start += SEARCH_READ_BATCH_SIZE) {
    const batch = files.slice(start, start + SEARCH_READ_BATCH_SIZE)
    const batchResults = await Promise.all(
      batch.map(async (file) => {
        try {
          return { ok: true as const, file, content: await readTextFile(file.path) }
        } catch (err) {
          logger.warn("search-chapters", "failed to read chapter during search", {
            path: file.path,
            error: toErrorMessage(err),
          })
          return { ok: false as const, file }
        }
      }),
    )

    for (const item of batchResults) {
      if (matches.length >= MAX_RESULTS) break
      if (!item.ok) {
        failedFiles.push(item.file.name)
        continue
      }
      const match = matchChapterContent(item.file, item.content, keyword, keywordLower)
      if (match) matches.push(match)
    }
  }
}

function normalizeSnippet(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function createContentSnippet(content: string, index: number, keywordLength: number): string {
  const start = Math.max(0, index - SNIPPET_RADIUS)
  const end = Math.min(content.length, index + keywordLength + SNIPPET_RADIUS)
  const prefix = start > 0 ? "..." : ""
  const suffix = end < content.length ? "..." : ""
  return `${prefix}${normalizeSnippet(content.slice(start, end))}${suffix}`
}

function createLeadingSnippet(content: string): string {
  const normalized = normalizeSnippet(content)
  if (!normalized) return "（章节内容为空）"
  return normalized.length > 160 ? `${normalized.slice(0, 160)}...` : normalized
}

export function createSearchChaptersTool(
  chaptersDir: string,
  readTextFile: ReadTextFile = readFile,
): Tool {
  return {
    name: "search_chapters",
    description: "按关键词在所有章节中搜索匹配内容。参数 keyword 为搜索关键词。",
    category: "read",
    parameters: {
      keyword: { type: "string", description: "搜索关键词", required: true },
    },
    execute: async (params) => {
      const keyword = typeof params.keyword === "string" ? params.keyword.trim() : ""
      if (!keyword) {
        return "错误：缺少搜索关键词，无法搜索章节。"
      }

      const listDir = resolveRunDirectoryCache(readTextFile)?.listDirectory ?? listDirectory
      let files: FileNode[]
      try {
        files = await listDir(chaptersDir, { maxDepth: 1 })
      } catch (err) {
        logger.warn("search-chapters", "failed to list chapters directory", {
          chaptersDir,
          error: toErrorMessage(err),
        })
        return "错误：无法搜索章节目录，请确认章节库存在。"
      }

      const keywordLower = keyword.toLowerCase()
      const chapterFiles = files
        .filter((file) => !file.is_dir && file.name.toLowerCase().endsWith(".md"))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }))

      const matches: ChapterSearchMatch[] = []
      const failedFiles: string[] = []

      let scannedViaFts = false
      if (isDefaultReadTextFile(readTextFile) && isTauri() && chapterFiles.length > SEARCH_READ_BATCH_SIZE) {
        const projectPath = deriveProjectPathFromChaptersDir(chaptersDir)
        if (projectPath) {
          const ftsHits = await searchWikiFtsNative(projectPath, keyword, MAX_RESULTS * 4)
          if (ftsHits && ftsHits.length > 0) {
            const hitPaths = new Set(ftsHits.map((hit) => normalizePath(hit.path).toLowerCase()))
            const candidateFiles: FileNode[] = []
            const remainingFiles: FileNode[] = []
            for (const file of chapterFiles) {
              const normPath = normalizePath(file.path).toLowerCase()
              const nameMatches = file.name.replace(/\.md$/i, "").toLowerCase().includes(keywordLower)
              if (hitPaths.has(normPath) || nameMatches) {
                candidateFiles.push(file)
              } else {
                remainingFiles.push(file)
              }
            }
            if (candidateFiles.length > 0) {
              scannedViaFts = true
              await scanChapterBatch(candidateFiles, keyword, keywordLower, readTextFile, matches, failedFiles)
              if (matches.length < MAX_RESULTS && remainingFiles.length > 0) {
                await scanChapterBatch(remainingFiles, keyword, keywordLower, readTextFile, matches, failedFiles)
                const orderByPath = new Map(chapterFiles.map((file, index) => [file.path, index]))
                matches.sort(
                  (a, b) => (orderByPath.get(a.path) ?? Number.MAX_SAFE_INTEGER) - (orderByPath.get(b.path) ?? Number.MAX_SAFE_INTEGER),
                )
              }
            }
          }
        }
      }

      if (!scannedViaFts) {
        await scanChapterBatch(chapterFiles, keyword, keywordLower, readTextFile, matches, failedFiles)
      }

      if (matches.length === 0) {
        const failedText = failedFiles.length > 0 ? `\n另有 ${failedFiles.length} 个章节读取失败，未纳入搜索。` : ""
        return `未找到匹配章节：${keyword}\n已搜索 ${chapterFiles.length - failedFiles.length} 个章节文件。${failedText}`
      }

      const lines = [`搜索章节内容中匹配「${keyword}」的结果：`]
      for (const [index, match] of matches.entries()) {
        lines.push(`${index + 1}. ${match.chapterName}`)
        lines.push(`路径：${match.path}`)
        lines.push(`命中位置：${match.location}`)
        lines.push(`命中片段：${match.snippet}`)
      }
      if (matches.length >= MAX_RESULTS) {
        lines.push(`仅显示前 ${MAX_RESULTS} 条匹配结果。`)
      }
      if (failedFiles.length > 0) {
        lines.push(`另有 ${failedFiles.length} 个章节读取失败，未纳入搜索。`)
      }
      return lines.join("\n")
    },
  }
}
