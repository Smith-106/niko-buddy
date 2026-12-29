// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * chapter-dir-discovery.ts — 跨目录章节发现与数值排序共享原语（Issue #111）。
 *
 * 统一按优先级探测 `QM/chapters` → `wiki/chapters` → `chapters`，
 * 排除草稿文件（含 `-draft.md` / `_draft.md` / `.draft.md` / `draft.md` / `-去AI味稿.md` / `.tmp`），
 * 并按章节号数值升序排序后再执行滑动窗口切片，防止目录枚举顺序打乱近章窗口。
 */

import { listDirectory } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import {
  extractChapterNumber,
  flattenMdFiles,
  isDraftChapterFile,
} from "../chapter/chapter-utils"

export const CHAPTER_DISCOVERY_DIRS = ["QM/chapters", "wiki/chapters", "chapters"] as const

export interface DiscoveredChapterFile {
  name: string
  path: string
  dirPriority: number
  byName: number | null
}

/** 判定文件名是否为草稿/临时文件（兼容 `-draft.md` / `draft.md` 与 `isDraftChapterFile`）。 */
export function isDraftLikeChapterFile(name: string): boolean {
  if (isDraftChapterFile(name)) return true
  return /(?:^|[-_.])draft\.md$/i.test(name.trim())
}

/** 判定读盘错误是否为文件/目录缺失（ENOENT）。 */
export function isMissingPathError(err: unknown): boolean {
  if (isFileNotFoundError(err)) return true
  return /ENOENT|not found|no such file|does not exist|os error 2|系统找不到/i.test(
    toErrorMessage(err),
  )
}

/**
 * 按优先级 `QM/chapters` → `wiki/chapters` → `chapters` 探测项目章节 Markdown 文件。
 * 排除全部草稿文件，按规范化路径去重；非 ENOENT 目录读取异常记录 warn 日志后继续降级探测。
 */
export async function discoverProjectChapterFiles(
  projectPath: string,
  logScope: string,
): Promise<DiscoveredChapterFile[]> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const collected: DiscoveredChapterFile[] = []
  const seenPaths = new Set<string>()

  for (let dirPriority = 0; dirPriority < CHAPTER_DISCOVERY_DIRS.length; dirPriority += 1) {
    const dir = `${pp}/${CHAPTER_DISCOVERY_DIRS[dirPriority]}`
    try {
      const entries = await listDirectory(dir)
      if (!Array.isArray(entries)) continue
      for (const file of flattenMdFiles(entries)) {
        if (isDraftLikeChapterFile(file.name)) continue
        const key = normalizePath(file.path)
        if (seenPaths.has(key)) continue
        seenPaths.add(key)
        collected.push({
          name: file.name,
          path: file.path,
          dirPriority,
          byName: extractChapterNumber(file.name.replace(/\.md$/i, "")),
        })
      }
    } catch (err) {
      if (!isMissingPathError(err)) {
        logger.warn(logScope, "读取章节目录失败，已跳过该目录", {
          dir,
          error: toErrorMessage(err),
        })
      }
    }
  }
  return collected
}

/**
 * 按目录优先级去重带章号文件，再按章号数值升序排序后截取末尾 `windowChapters` 个；
 * 无章号文件附在末尾交由调用方按 frontmatter 解析。
 */
export function selectSortedWindowChapterFiles(
  files: readonly DiscoveredChapterFile[],
  maxChapter: number | undefined,
  windowChapters: number,
): DiscoveredChapterFile[] {
  const byNumber = new Map<number, DiscoveredChapterFile>()
  const unnumbered: DiscoveredChapterFile[] = []

  for (const item of files) {
    if (item.byName === null) {
      unnumbered.push(item)
      continue
    }
    if (maxChapter !== undefined && item.byName > maxChapter) continue
    if (!byNumber.has(item.byName)) {
      byNumber.set(item.byName, item)
    }
  }

  const sortedNumbered = [...byNumber.values()]
    .sort((a, b) => (a.byName ?? 0) - (b.byName ?? 0))
    .slice(-windowChapters)

  return sortedNumbered.length > 0 ? [...sortedNumbered, ...unnumbered] : unnumbered
}
