// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import type { ChapterStatus } from "@/lib/chapter-meta"
import { normalizePath } from "@/lib/path-utils"
import type { FileNode } from "@/types/wiki"

export type ChapterFilterStatus = "all" | "draft" | "revised" | "final"

export const CHAPTER_FILTER_STATUSES: readonly ChapterFilterStatus[] = [
  "all",
  "draft",
  "revised",
  "final",
]

export interface ChapterTreeFilterCriteria {
  keyword: string
  status: ChapterFilterStatus
}

export interface ChapterTreePageMeta {
  title: string
  status?: ChapterStatus
  wordCount?: number
  tags?: readonly string[]
}

/** 判断当前章节树筛选条件是否处于激活状态。 */
export function hasActiveChapterFilter(criteria: ChapterTreeFilterCriteria): boolean {
  return criteria.keyword.trim().length > 0 || criteria.status !== "all"
}

function lookupPageMeta(
  pageInfoByPath: ReadonlyMap<string, ChapterTreePageMeta>,
  rawPath: string,
): ChapterTreePageMeta | undefined {
  const normalized = normalizePath(rawPath)
  return pageInfoByPath.get(normalized) ?? pageInfoByPath.get(rawPath)
}

function isMarkdownNode(node: FileNode): boolean {
  return !node.is_dir && node.name.toLowerCase().endsWith(".md")
}

function matchesStatusFilter(
  page: ChapterTreePageMeta | undefined,
  status: ChapterFilterStatus,
): boolean {
  if (status === "all") return true
  const effectiveStatus: ChapterStatus = page?.status ?? "draft"
  return effectiveStatus === status
}

function matchesKeywordFilter(
  node: FileNode,
  page: ChapterTreePageMeta | undefined,
  normalizedKeyword: string,
): boolean {
  if (!normalizedKeyword) return true
  const stem = node.name.replace(/\.md$/i, "")
  if (node.name.toLowerCase().includes(normalizedKeyword)) return true
  if (stem.toLowerCase().includes(normalizedKeyword)) return true
  if (page?.title && page.title.toLowerCase().includes(normalizedKeyword)) return true
  if (page?.tags && page.tags.length > 0) {
    return page.tags.some((tag) => tag.toLowerCase().includes(normalizedKeyword))
  }
  return false
}

const FILTERED_TREE_NODES = new WeakSet<readonly FileNode[]>()
const AUTO_EXPANDED_FILTER_FOLDERS = new WeakSet<FileNode>()

/** 判断给定章节树节点数组是否为激活筛选结果（供树节点渲染层自动展开匹配到的已折叠分卷）。 */
export function isFilteredChapterTree(nodes: readonly FileNode[]): boolean {
  return FILTERED_TREE_NODES.has(nodes)
}

/** 判断给定分卷目录节点是否为筛选命中的祖先目录，需要自动展开以展示匹配章节。 */
export function isAutoExpandedFilteredFolder(node: FileNode): boolean {
  return AUTO_EXPANDED_FILTER_FOLDERS.has(node)
}

/**
 * 纯内存只读过滤章节树（零磁盘 IO，绝不原地变更输入 fileTree）。
 *
 * - 当筛选未激活（keyword 为空且 status === "all"）时，直接返回原节点数组引用，避免全树深拷贝破坏 `FolderRow` memo。
 * - 当筛选激活时，仅保留命中关键词与状态的章节及其祖先分卷文件夹，并标记匹配祖先目录以自动展开已折叠分卷。
 */
export function filterChapterTreeNodes(
  nodes: readonly FileNode[],
  pageInfoByPath: ReadonlyMap<string, ChapterTreePageMeta>,
  criteria: ChapterTreeFilterCriteria,
): FileNode[] {
  if (!Array.isArray(nodes) || nodes.length === 0) return []
  const normalizedKeyword = criteria.keyword.trim().toLowerCase()
  const active = normalizedKeyword.length > 0 || criteria.status !== "all"
  if (!active) {
    return nodes as FileNode[]
  }

  const visit = (list: readonly FileNode[]): FileNode[] => {
    const kept: FileNode[] = []
    for (const node of list) {
      if (node.is_dir) {
        const filteredChildren = Array.isArray(node.children) ? visit(node.children) : []
        if (filteredChildren.length > 0) {
          const matchedFolder: FileNode = { ...node, children: filteredChildren }
          AUTO_EXPANDED_FILTER_FOLDERS.add(matchedFolder)
          kept.push(matchedFolder)
        }
        continue
      }
      if (!isMarkdownNode(node)) continue
      const page = lookupPageMeta(pageInfoByPath, node.path)
      if (!matchesStatusFilter(page, criteria.status)) continue
      if (!matchesKeywordFilter(node, page, normalizedKeyword)) continue
      kept.push(node)
    }
    return kept
  }

  const result = visit(nodes)
  FILTERED_TREE_NODES.add(result)
  return result
}

function safeWordCount(page: ChapterTreePageMeta | undefined): number {
  const raw = page?.wordCount
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.floor(raw)
}

/**
 * 纯内存递归汇总每个分卷/目录节点的章节总字数（零磁盘 IO，绝不原地变更输入 fileTree）。
 * 返回以 `normalizePath(folder.path)` 为键的字数映射表；空目录对应值为 0。
 */
export function computeFolderWordTotals(
  nodes: readonly FileNode[],
  pageInfoByPath: ReadonlyMap<string, ChapterTreePageMeta>,
): Map<string, number> {
  const totals = new Map<string, number>()
  if (!Array.isArray(nodes) || nodes.length === 0) return totals

  const sumSubtree = (list: readonly FileNode[]): number => {
    let subtotal = 0
    for (const node of list) {
      if (node.is_dir) {
        const folderSum = Array.isArray(node.children) ? sumSubtree(node.children) : 0
        totals.set(normalizePath(node.path), folderSum)
        subtotal += folderSum
        continue
      }
      if (!isMarkdownNode(node)) continue
      subtotal += safeWordCount(lookupPageMeta(pageInfoByPath, node.path))
    }
    return subtotal
  }

  sumSubtree(nodes)
  return totals
}
