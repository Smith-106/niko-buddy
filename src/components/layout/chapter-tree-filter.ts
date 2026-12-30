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

function cloneTreeNodes(nodes: readonly FileNode[]): FileNode[] {
  return nodes.map((node) => {
    if (!node.is_dir) return { ...node }
    return {
      ...node,
      children: Array.isArray(node.children) ? cloneTreeNodes(node.children) : [],
    }
  })
}

/**
 * 纯内存只读过滤章节树（零磁盘 IO，绝不原地变更输入 fileTree）。
 *
 * - 当筛选未激活（keyword 为空且 status === "all"）时，返回浅拷贝后的完整树结构（保留空分卷目录）。
 * - 当筛选激活时，仅保留命中关键词与状态的章节及其祖先分卷文件夹，并自动裁剪无命中子节点的空目录。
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
    return cloneTreeNodes(nodes)
  }

  const visit = (list: readonly FileNode[]): FileNode[] => {
    const kept: FileNode[] = []
    for (const node of list) {
      if (node.is_dir) {
        const filteredChildren = Array.isArray(node.children) ? visit(node.children) : []
        if (filteredChildren.length > 0) {
          kept.push({ ...node, children: filteredChildren })
        }
        continue
      }
      if (!isMarkdownNode(node)) continue
      const page = lookupPageMeta(pageInfoByPath, node.path)
      if (!matchesStatusFilter(page, criteria.status)) continue
      if (!matchesKeywordFilter(node, page, normalizedKeyword)) continue
      kept.push({ ...node })
    }
    return kept
  }

  return visit(nodes)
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
