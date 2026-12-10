// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * 双向链接索引、补全触发检测、反向链接摘录与悬浮预览缓存（零新数据真源）。
 *
 * 复用既有 `buildRetrievalGraph`（已缓存全库 `outLinks`/`inLinks`）与 `fileTree`，
 * 为写作编辑器 `[[` 补全、阅读态悬浮卡片预览与文档/抽屉反链面板提供统一查询层。
 */

import { readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { buildRetrievalGraph } from "@/lib/graph-relevance"
import { getRelativePath, normalizePath } from "@/lib/path-utils"
import { registerProjectResetCallback } from "@/lib/project-reset-registry"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"

export type WikilinkCategory = "character" | "chapter" | "outline" | "world" | "entity" | "other"

export interface WikilinkCandidate {
  readonly slug: string
  readonly label: string
  readonly path: string
  readonly relativePath: string
  readonly category: WikilinkCategory
}

export interface ActiveWikilinkTrigger {
  readonly start: number
  readonly end: number
  readonly query: string
}

export interface WikilinkSpan {
  readonly target: string
  readonly alias: string
  readonly start: number
  readonly end: number
}

export interface BacklinkEntry {
  readonly id: string
  readonly title: string
  readonly type: string
  readonly path: string
  readonly snippet?: string
}

export interface PageBacklinksResult {
  readonly currentId: string | null
  readonly outLinks: readonly BacklinkEntry[]
  readonly inLinks: readonly BacklinkEntry[]
}

export interface PageHoverPreview {
  readonly title: string
  readonly type: string
  readonly tags: readonly string[]
  readonly summary: string
  readonly path: string
}

const SKIPPED_FILES = new Set(["index.md", "log.md"])
const MAX_SNIPPET_FETCH = 12
const MAX_PREVIEW_CACHE = 48
const previewCache = new Map<string, PageHoverPreview>()

function classifyWikiPath(relPath: string): WikilinkCategory {
  const lower = relPath.toLowerCase()
  if (lower.startsWith("chapters/") || /\/chapters\//.test(lower)) return "chapter"
  if (lower.startsWith("outlines/") || /\/outlines\//.test(lower)) return "outline"
  if (lower.startsWith("characters/") || /character[-_]/.test(lower)) return "character"
  if (lower.startsWith("world/") || /world[-_]|setting/.test(lower)) return "world"
  if (lower.startsWith("entities/") || lower.startsWith("concepts/")) return "entity"
  return "other"
}

function humanizeSlug(slug: string): string {
  return slug
    .replace(/^(?:character|entity|location|faction|item|concept|event|timeline|foreshadowing|secret|conflict|canon-rule)[-_]/i, "")
    .replace(/[-_]+/g, " ")
    .trim() || slug
}

/** 从 fileTree 提取 wiki/ 下全部可引用 Markdown 页面候选。 */
export function extractWikilinkCandidates(
  fileTree: readonly FileNode[],
  wikiRoot: string,
): WikilinkCandidate[] {
  const normalizedRoot = normalizePath(wikiRoot).replace(/\/+$/, "")
  const prefix = `${normalizedRoot}/`
  const out: WikilinkCandidate[] = []

  function walk(nodes: readonly FileNode[]): void {
    for (const node of nodes) {
      if (node.is_dir) {
        if (node.children) walk(node.children)
        continue
      }
      if (!node.name.endsWith(".md") || SKIPPED_FILES.has(node.name)) continue
      const normPath = normalizePath(node.path)
      if (!normPath.startsWith(prefix)) continue
      const relativePath = getRelativePath(normPath, normalizedRoot)
      const slug = node.name.replace(/\.md$/, "")
      out.push({
        slug,
        label: humanizeSlug(slug),
        path: normPath,
        relativePath,
        category: classifyWikiPath(relativePath),
      })
    }
  }

  walk(fileTree)
  out.sort((a, b) => a.label.localeCompare(b.label, "zh-Hans-CN"))
  return out
}

/** 按前缀优先、包含次之的轻量模糊过滤，返回 Top N 候选。 */
export function filterWikilinkCandidates(
  candidates: readonly WikilinkCandidate[],
  query: string,
  limit = 10,
): WikilinkCandidate[] {
  const q = query.trim().toLowerCase()
  if (!q) return candidates.slice(0, limit)
  const scored: Array<{ item: WikilinkCandidate; score: number }> = []
  for (const item of candidates) {
    const labelLower = item.label.toLowerCase()
    const slugLower = item.slug.toLowerCase()
    const relLower = item.relativePath.toLowerCase()
    let score = 0
    if (labelLower === q || slugLower === q) score = 100
    else if (labelLower.startsWith(q) || slugLower.startsWith(q)) score = 75
    else if (labelLower.includes(q) || slugLower.includes(q)) score = 50
    else if (relLower.includes(q)) score = 25
    if (score > 0) scored.push({ item, score })
  }
  scored.sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label, "zh-Hans-CN"))
  return scored.slice(0, limit).map((entry) => entry.item)
}

/** 检测光标紧邻前方是否存在未闭合的 `[[query` 触发片段（不跨换行与 `]]`）。 */
export function detectActiveWikilinkTrigger(
  text: string,
  cursorPos: number,
): ActiveWikilinkTrigger | null {
  if (cursorPos < 2 || cursorPos > text.length) return null
  const before = text.slice(0, cursorPos)
  const openIdx = before.lastIndexOf("[[")
  if (openIdx < 0) return null
  const between = before.slice(openIdx + 2)
  if (between.includes("]]") || between.includes("\n") || between.includes("[")) return null
  return {
    start: openIdx,
    end: cursorPos,
    query: between,
  }
}

/** 定位指定字符偏移是否落在 `[[target]]` 或 `[[target|alias]]` 内。 */
export function findWikilinkAtOffset(text: string, offset: number): WikilinkSpan | null {
  if (offset < 0 || offset > text.length || !text.includes("[[")) return null
  const re = /\[\[([^\]|\n]+)(?:\|([^\]\n]*))?\]\]/g
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const start = match.index
    const end = start + match[0].length
    if (offset >= start && offset <= end) {
      const target = match[1].trim()
      const alias = (match[2] ?? "").trim()
      if (!target) return null
      return { target, alias, start, end }
    }
  }
  return null
}

/** 格式化插入正文的 wikilink 文本：若人类可读标题与 slug 不同则自动生成 `[[slug|label]]`。 */
export function formatInsertedWikilink(candidate: Pick<WikilinkCandidate, "slug" | "label">): string {
  const slug = candidate.slug.trim()
  const label = candidate.label.trim()
  if (label && label.toLowerCase() !== slug.toLowerCase()) {
    return `[[${slug}|${label}]]`
  }
  return `[[${slug}]]`
}

/** 从源文档正文中抽取引用目标周边的简短上下文摘录（约 90 字）。 */
export function extractContextSnippet(markdown: string, targetKeys: readonly string[]): string | undefined {
  const { body } = parseFrontmatter(markdown)
  const compact = body.replace(/\r\n/g, "\n")
  const keys = targetKeys.map((k) => k.trim()).filter(Boolean)
  if (keys.length === 0) return undefined

  let matchIndex = -1
  let matchLength = 0
  const lower = compact.toLowerCase()
  for (const key of keys) {
    const bracketed = `[[${key.toLowerCase()}`
    const idx = lower.indexOf(bracketed)
    if (idx >= 0) {
      matchIndex = idx
      matchLength = bracketed.length
      break
    }
  }
  if (matchIndex < 0) {
    for (const key of keys) {
      const idx = lower.indexOf(key.toLowerCase())
      if (idx >= 0) {
        matchIndex = idx
        matchLength = key.length
        break
      }
    }
  }
  if (matchIndex < 0) return undefined

  const start = Math.max(0, matchIndex - 36)
  const end = Math.min(compact.length, matchIndex + matchLength + 48)
  const slice = compact.slice(start, end).replace(/\s+/g, " ").trim()
  if (!slice) return undefined
  return `${start > 0 ? "…" : ""}${slice}${end < compact.length ? "…" : ""}`
}

/** 加载当前文件的反向链接（入链，含上下文摘录）与出站链接（复用图谱缓存）。 */
export async function loadBacklinksForPage(
  projectPath: string,
  filePath: string,
  dataVersion: number,
): Promise<PageBacklinksResult> {
  if (!projectPath || !filePath) {
    return { currentId: null, outLinks: [], inLinks: [] }
  }
  const graph = await buildRetrievalGraph(projectPath, dataVersion)
  const targetNorm = normalizePath(filePath)
  const fileStem = targetNorm.split("/").pop()?.replace(/\.md$/i, "") ?? ""

  let current = graph.nodes.get(fileStem) ?? null
  if (!current || normalizePath(current.path) !== targetNorm) {
    current = null
    for (const node of graph.nodes.values()) {
      if (normalizePath(node.path) === targetNorm) {
        current = node
        break
      }
    }
    if (!current && fileStem) {
      current = graph.nodes.get(fileStem) ?? null
    }
  }

  if (!current) {
    return { currentId: null, outLinks: [], inLinks: [] }
  }

  const outLinks: BacklinkEntry[] = []
  for (const outId of current.outLinks) {
    const node = graph.nodes.get(outId)
    if (!node) continue
    outLinks.push({ id: node.id, title: node.title || node.id, type: node.type, path: node.path })
  }

  const inNodes = Array.from(current.inLinks)
    .map((id) => graph.nodes.get(id))
    .filter((node): node is NonNullable<typeof node> => Boolean(node))

  const targetKeys = [current.id, current.title, fileStem].filter(Boolean)
  const inLinks = await Promise.all(
    inNodes.map(async (node, index): Promise<BacklinkEntry> => {
      let snippet: string | undefined
      if (index < MAX_SNIPPET_FETCH) {
        try {
          const raw = await readFile(node.path)
          snippet = extractContextSnippet(raw, targetKeys)
        } catch (err) {
          logger.warn("wikilink-index", "failed to read backlink snippet", {
            path: node.path,
            error: toErrorMessage(err),
          })
        }
      }
      return {
        id: node.id,
        title: node.title || node.id,
        type: node.type,
        path: node.path,
        snippet,
      }
    }),
  )

  return { currentId: current.id, outLinks, inLinks }
}

/** 读取并缓存页面悬浮预览摘要（标题、类型、标签、前 180 字正文）。 */
export async function loadPageHoverPreview(
  filePath: string,
  dataVersion: number,
): Promise<PageHoverPreview | null> {
  const norm = normalizePath(filePath)
  const cacheKey = `${norm}::${dataVersion}`
  const cached = previewCache.get(cacheKey)
  if (cached) return cached

  try {
    const raw = await readFile(filePath)
    const { frontmatter, body } = parseFrontmatter(raw)
    const fmTitle = typeof frontmatter?.title === "string" ? frontmatter.title.trim() : ""
    const headingMatch = body.match(/^#\s+(.+)$/m)
    const fallbackTitle = norm.split("/").pop()?.replace(/\.md$/i, "") ?? norm
    const title = fmTitle || headingMatch?.[1]?.trim() || fallbackTitle
    const type = typeof frontmatter?.type === "string" ? frontmatter.type.trim() : ""
    const tags = Array.isArray(frontmatter?.tags)
      ? frontmatter.tags.map((item) => String(item).trim()).filter(Boolean).slice(0, 4)
      : []

    const plainBody = body
      .replace(/^#+\s+.*$/gm, "")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/\[\[([^\]|]+)(?:\|([^\]]*))?\]\]/g, (_m, slug: string, alias?: string) => (alias?.trim() || slug.trim()))
      .replace(/[*_`>#-]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
    const summary = plainBody.length > 180 ? `${plainBody.slice(0, 178)}…` : plainBody

    const preview: PageHoverPreview = { title, type, tags, summary, path: norm }
    if (previewCache.size >= MAX_PREVIEW_CACHE) {
      const oldestKey = previewCache.keys().next().value
      if (oldestKey) previewCache.delete(oldestKey)
    }
    previewCache.set(cacheKey, preview)
    return preview
  } catch (err) {
    logger.warn("wikilink-index", "failed to load hover preview", {
      filePath,
      error: toErrorMessage(err),
    })
    return null
  }
}

export function clearWikilinkPreviewCache(): void {
  previewCache.clear()
}

registerProjectResetCallback("wikilink-preview-cache", clearWikilinkPreviewCache)
