// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * Issue #72：自动增量维护 `wiki/index.md`（物理落盘 `QM/index.md`）。
 *
 * 扫描 `wiki/` 下实体、设定、参考资料、综合总结、章节与大纲页面，
 * 幂等刷新 8 大标准二级标题下的 `[[slug]]` 目录列表，同时完整保留作者在
 * 任意分组内手写的自定义说明文字及额外二级标题（不覆盖人工维护区）。
 */

import { fileExists, listDirectory, readFile, writeFileAtomic } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import { withProjectLock } from "../novel-locks"
import { flattenMdFilesBase, isDraftChapterFile } from "../chapter/chapter-utils"
import { listEntityFiles } from "./entity-subdir-resolver"

export interface SyncWikiIndexResult {
  updated: boolean
  indexPath: string
  counts: {
    characters: number
    settings: number
    sources: number
    summaries: number
    chapters: number
    outlines: number
  }
}

const STANDARD_HEADINGS = [
  "人物",
  "设定",
  "参考资料",
  "待解决问题",
  "对比分析",
  "综合总结",
  "章节",
  "大纲",
] as const

type StandardHeading = (typeof STANDARD_HEADINGS)[number]

const AUTO_START = "<!-- niko-index:auto:start -->"
const AUTO_END = "<!-- niko-index:auto:end -->"
const CHAPTER_NUM_RE = /(?:ch(?:apter)?[-_\s]?|第)(\d+)/i

function compareNaturalSlug(a: string, b: string): number {
  const ma = CHAPTER_NUM_RE.exec(a)
  const mb = CHAPTER_NUM_RE.exec(b)
  if (ma && mb) {
    const diff = Number.parseInt(ma[1]!, 10) - Number.parseInt(mb[1]!, 10)
    if (diff !== 0) return diff
  }
  return a.localeCompare(b, "zh-CN", { numeric: true })
}

function isExcludedDraftChapterName(name: string): boolean {
  const lower = name.toLowerCase()
  return isDraftChapterFile(name) || lower === "draft.md" || lower.endsWith("-draft.md")
}

async function listMdSlugsInDir(dirPath: string, excludeDrafts = false): Promise<string[]> {
  let tree: FileNode[]
  try {
    tree = await listDirectory(dirPath)
  } catch (err) {
    logger.info("WikiIndexSync", "optional content subdir unavailable", {
      dirPath,
      error: toErrorMessage(err),
    })
    return []
  }
  return Array.from(
    new Set(
      flattenMdFilesBase(tree)
        .filter((f) => !excludeDrafts || !isExcludedDraftChapterName(f.name))
        .map((f) => f.name.replace(/\.md$/i, "").trim())
        .filter(Boolean),
    ),
  ).sort(compareNaturalSlug)
}

async function listMdSlugsWithQmPriority(
  pp: string,
  subdir: string,
  excludeDrafts = false,
): Promise<string[]> {
  const qmSlugs = await listMdSlugsInDir(`${pp}/QM/${subdir}`, excludeDrafts)
  if (qmSlugs.length > 0) return qmSlugs
  return listMdSlugsInDir(`${pp}/wiki/${subdir}`, excludeDrafts)
}

async function resolveContentRootDir(pp: string): Promise<"QM" | "wiki"> {
  if (await safeWikiFileExists(`${pp}/QM/index.md`)) return "QM"
  try {
    const qmTree = await listDirectory(`${pp}/QM`, { maxDepth: 1 })
    if (qmTree.length > 0) return "QM"
  } catch (err) {
    logger.info("WikiIndexSync", "QM root probe fell back to wiki", {
      pp,
      error: toErrorMessage(err),
    })
  }
  if (await safeWikiFileExists(`${pp}/wiki/index.md`)) return "wiki"
  try {
    const wikiTree = await listDirectory(`${pp}/wiki`, { maxDepth: 1 })
    if (wikiTree.length > 0) return "wiki"
  } catch (err) {
    logger.info("WikiIndexSync", "wiki root probe unavailable, defaulting to QM", {
      pp,
      error: toErrorMessage(err),
    })
  }
  return "QM"
}

function classifyEntityFile(file: { name: string; path: string }): "character" | "setting" {
  const norm = normalizePath(file.path).toLowerCase()
  if (norm.includes("/entities/characters/")) return "character"
  if (
    norm.includes("/entities/locations/")
    || norm.includes("/entities/organizations/")
    || norm.includes("/entities/items/")
    || norm.includes("/entities/events/")
  ) {
    return "setting"
  }
  // 顶层散装旧实体归入设定，避免在无 tags 探测时误判
  return "setting"
}

function renderAutoBlock(slugs: readonly string[]): string {
  if (slugs.length === 0) return ""
  const lines = slugs.map((slug) => `- [[${slug}]]`)
  return `${AUTO_START}\n${lines.join("\n")}\n${AUTO_END}`
}

interface ParsedIndexDoc {
  preamble: string
  sections: Array<{ heading: string; body: string }>
}

function parseIndexMarkdown(raw: string): ParsedIndexDoc {
  const lines = raw.replace(/\r\n/g, "\n").split("\n")
  const preambleLines: string[] = []
  const sections: Array<{ heading: string; lines: string[] }> = []
  let current: { heading: string; lines: string[] } | null = null

  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line)
    if (m) {
      current = { heading: m[1]!, lines: [] }
      sections.push(current)
    } else if (current) {
      current.lines.push(line)
    } else {
      preambleLines.push(line)
    }
  }

  return {
    preamble: preambleLines.join("\n").trimEnd() || "# 索引",
    sections: sections.map((s) => ({
      heading: s.heading,
      body: s.lines.join("\n"),
    })),
  }
}

function stripAutoBlock(body: string): string {
  const startIdx = body.indexOf(AUTO_START)
  if (startIdx < 0) return body.trim()
  const endIdx = body.indexOf(AUTO_END, startIdx + AUTO_START.length)
  if (endIdx < 0) return body.slice(0, startIdx).trim()
  const before = body.slice(0, startIdx).trimEnd()
  const after = body.slice(endIdx + AUTO_END.length).trimStart()
  return [before, after].filter(Boolean).join("\n\n").trim()
}

function mergeSectionBody(existingBody: string, slugs: readonly string[] | null): string {
  if (slugs === null) {
    return existingBody.trim()
  }
  const manualBody = stripAutoBlock(existingBody)
  const autoBlock = renderAutoBlock(slugs)
  return [autoBlock, manualBody].filter(Boolean).join("\n\n")
}

async function safeWikiFileExists(path: string): Promise<boolean> {
  try {
    return await fileExists(path)
  } catch (err) {
    logger.info("WikiIndexSync", "wiki file existence probe failed", {
      path,
      error: toErrorMessage(err),
    })
    return false
  }
}

async function safeReadWikiIndex(indexPath: string): Promise<string> {
  try {
    return await readFile(indexPath)
  } catch (err) {
    logger.warn("WikiIndexSync", "existing wiki/index.md read failed, rebuilding", {
      indexPath,
      error: toErrorMessage(err),
    })
    return ""
  }
}

/**
 * 扫描项目 `QM/`（缺失时回退 `wiki/`）目录并幂等更新 `QM/index.md`（或兼容回退 `wiki/index.md`）。
 */
export async function syncWikiIndex(projectPath: string): Promise<SyncWikiIndexResult> {
  const pp = normalizePath(projectPath).replace(/\/+$/, "")

  return withProjectLock(`wiki-index:${pp}`, async () => {
    const contentRoot = await resolveContentRootDir(pp)
    const indexPath = `${pp}/${contentRoot}/index.md`
    const [entityFiles, conceptSlugs, sourceSlugs, memorySlugs, chapterSlugs, outlineSlugs] =
      await Promise.all([
        listEntityFiles(pp),
        listMdSlugsWithQmPriority(pp, "concepts"),
        listMdSlugsWithQmPriority(pp, "sources"),
        listMdSlugsWithQmPriority(pp, "memory"),
        listMdSlugsWithQmPriority(pp, "chapters", true),
        listMdSlugsWithQmPriority(pp, "outlines"),
      ])

    const characterSet = new Set<string>()
    const settingSet = new Set<string>(conceptSlugs)
    for (const file of entityFiles) {
      if (!file.name.trim()) continue
      if (classifyEntityFile(file) === "character") {
        characterSet.add(file.name.trim())
      } else {
        settingSet.add(file.name.trim())
      }
    }

    const characters = Array.from(characterSet).sort(compareNaturalSlug)
    const settings = Array.from(settingSet).sort(compareNaturalSlug)
    const summaries = Array.from(new Set(memorySlugs)).sort(compareNaturalSlug)
    const hasOverview =
      (await safeWikiFileExists(`${pp}/QM/overview.md`)) ||
      (await safeWikiFileExists(`${pp}/wiki/overview.md`))
    if (hasOverview && !summaries.includes("overview")) {
      summaries.unshift("overview")
    }

    const managedByHeading: Record<StandardHeading, readonly string[] | null> = {
      人物: characters,
      设定: settings,
      参考资料: sourceSlugs,
      待解决问题: null,
      对比分析: null,
      综合总结: summaries,
      章节: chapterSlugs,
      大纲: outlineSlugs,
    }

    const existingExists = await safeWikiFileExists(indexPath)
    const totalItems =
      characters.length +
      settings.length +
      sourceSlugs.length +
      summaries.length +
      chapterSlugs.length +
      outlineSlugs.length
    if (!existingExists && totalItems === 0) {
      return {
        updated: false,
        indexPath,
        counts: {
          characters: 0,
          settings: 0,
          sources: 0,
          summaries: 0,
          chapters: 0,
          outlines: 0,
        },
      }
    }

    let existingRaw = ""
    if (existingExists) {
      existingRaw = await safeReadWikiIndex(indexPath)
    }
    const parsed = parseIndexMarkdown(existingRaw)
    const existingByHeading = new Map<string, string>()
    const extraSections: Array<{ heading: string; body: string }> = []
    const standardSet = new Set<string>(STANDARD_HEADINGS)
    for (const sec of parsed.sections) {
      if (standardSet.has(sec.heading)) {
        existingByHeading.set(sec.heading, sec.body)
      } else {
        extraSections.push(sec)
      }
    }

    const outParts: string[] = [parsed.preamble]
    for (const heading of STANDARD_HEADINGS) {
      const mergedBody = mergeSectionBody(
        existingByHeading.get(heading) ?? "",
        managedByHeading[heading],
      )
      outParts.push(mergedBody ? `## ${heading}\n\n${mergedBody}` : `## ${heading}`)
    }
    for (const extra of extraSections) {
      const trimmed = extra.body.trim()
      outParts.push(trimmed ? `## ${extra.heading}\n\n${trimmed}` : `## ${extra.heading}`)
    }

    const nextContent = `${outParts.join("\n\n")}\n`
    const normalizedOld = existingRaw.replace(/\r\n/g, "\n")
    const updated = normalizedOld !== nextContent
    if (updated) {
      await writeFileAtomic(indexPath, nextContent)
    }

    return {
      updated,
      indexPath,
      counts: {
        characters: characters.length,
        settings: settings.length,
        sources: sourceSlugs.length,
        summaries: summaries.length,
        chapters: chapterSlugs.length,
        outlines: outlineSlugs.length,
      },
    }
  })
}
