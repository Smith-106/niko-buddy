/**
 * context-engine-outline.ts — 大纲读取族 + emptyPack（纯搬迁，零逻辑变更）
 *
 * 从 context-engine.ts 抽出（P1 巨文件拆分，swarm ts-bloat-20261017 裁决）。
 */
import {
  findChapterFileByNumber,
} from "../chapter/chapter-utils"
import {
  joinNonEmpty,
} from "./context-task-brief-builders"
import {
  flattenOutlineMarkdownFiles,
  groupOutlineSources,
  selectOutlineSources,
  includesChapterMarker,
  isChapterFilePath,
  isFinalChapterContent,
  readFrontmatterChapterNumber,
} from "./context-engine-outline-helpers"
import {
  listDirectory,
  readFile,
} from "@/commands/fs"

import {
  parseFrontmatter,
} from "@/lib/frontmatter"
import {
  searchWiki,
} from "@/lib/search"
import {
  logger,
  toErrorMessage,
} from "@/lib/utils"

import { CHAPTER_OUTLINE_PROTECTED_CAP, currentBuildBudget, tieredSlice } from "./context-engine-gaps"
import type { ContextBuildSession } from "./context-data-source"
import type { ContextPack } from "./context-engine"

export function emptyPack(task: string): ContextPack {
  return {
    task,
    chapterGoal: "",
    outline: "",
    recentChapterContents: [],
    recentSummaries: [],
    previousChapterEnding: "",
    characterStates: "",
    soulDoc: "",
    characterAuras: "",
    cognitionStates: "",
    foreshadowingStates: "",
    timeline: "",
    relatedSettings: "",
    canonRules: "",
    writingStyle: "",
    voiceStyleGuide: undefined,
    searchResults: "",
    graphSearchResults: "",
    mustDo: "",
    mustAvoid: "",
    nextChapterAdvice: "",
    revisionDirectives: "",
    gaps: [],
    // EPIC-001/003: emptyPack 不注入（非小说模式 / legacy fallback）。
    styleExemplars: [],
    activeEntities: [],
  }
}

export async function readOutlineContent(pp: string): Promise<string> {
  try {
    const results = await searchWiki(pp, "outline type:outline")
    // Issue #79：排除 chapters/ 正文路径，防止 FTS 关键词命中某章正文后将整章正文误灌入 outline 区块。
    const nonChapterResults = results.filter((result) => !isChapterFilePath(result.path))
    const selected = selectOutlineSources(nonChapterResults)
    if (selected.length > 0) {
      const contents = await Promise.all(
        selected.map(async (result) => {
          try {
            const text = await readFile(result.path)
            return isFinalChapterContent(text) ? "" : text
          } catch {
            logger.warn("ContextEngine", "silent-degrade: 降级返回空值（吞错已标记）", { line: 1702 })
            return ""
          }
        }),
      )
      const joined = joinNonEmpty(contents, "\n\n---\n\n")
      if (joined.trim()) return joined
    }
  } catch {
    logger.warn("context-engine", "silent-degrade: 降级返回空值（吞错已标记）", { line: 1711 })
  }
  // Issue #79：当 FTS 仅命中章节正文或无命中时，直接回退读取 wiki/outlines 目录内的主大纲文件。
  try {
    const tree = await listDirectory(`${pp}/wiki/outlines`)
    const outlineFiles = selectOutlineSources(flattenOutlineMarkdownFiles(tree))
      .filter((file) => !isChapterFilePath(file.path))
      .slice(0, 8)
    if (outlineFiles.length > 0) {
      const contents = await Promise.all(
        outlineFiles.map(async (file) => {
          try {
            const text = await readFile(file.path)
            return isFinalChapterContent(text) ? "" : text
          } catch (err) {
            logger.warn("context-engine-outline", "readOutlineContent fallback readFile failed", {
              path: file.path,
              error: toErrorMessage(err),
            })
            return ""
          }
        }),
      )
      const joined = joinNonEmpty(contents, "\n\n---\n\n")
      if (joined.trim()) return joined
    }
  } catch (err) {
    logger.warn("context-engine-outline", "readOutlineContent wiki/outlines directory fallback unavailable", {
      projectPath: pp,
      error: toErrorMessage(err),
    })
  }
  logger.warn("ContextEngine", "silent-degrade: 降级返回空值（吞错已标记）", { line: 1709 })
  return ""
}

// ── outline 纯辅助子模块（arch-risk W4 god-object 拆分）───────────────────
// flattenOutlineMarkdownFiles/readFrontmatterChapterNumber/numberToChineseChapter/
// chapterLabels/includesChapterMarker 已抽离到 context-engine-outline-helpers.ts；
// import 供本模块使用。

/**
 * PERF-011 (TASK-007): resolve the protected-tier cap for chapter-outline
 * truncation. When invoked inside a `buildContextPack` call, the
 * module-level `currentBuildBudget` carries `computeContextBudget`'s
 * adaptive `maxPageSize` (driven by chapterAdaptiveScale + maxContextSize)
 * — chapter 500 gets a tighter cap than chapter 5, reflecting the larger
 * wiki at that point. Outside a build (direct `readChapterOutlineContent`
 * calls in tests / non-build paths), `currentBuildBudget` is null and we
 * fall back to the legacy static `CHAPTER_OUTLINE_PROTECTED_CAP` so
 * backward compatibility holds for every existing caller.
 */
export function resolveChapterOutlineProtectedCap(session?: ContextBuildSession): number {
  const budget = session ? session.budget : currentBuildBudget
  if (budget) return budget.maxPageSize
  return CHAPTER_OUTLINE_PROTECTED_CAP
}

export function pickChapterOutlineByNumber(
  candidates: Array<{ path: string; content: string }>,
  chapterNumber: number,
  session?: ContextBuildSession,
): string {
  const cap = resolveChapterOutlineProtectedCap(session)
  for (const group of groupOutlineSources(candidates)) {
    const frontmatterMatch = group.find((candidate) => readFrontmatterChapterNumber(candidate.content) === chapterNumber)
    if (frontmatterMatch) return tieredSlice(frontmatterMatch.content, "protected", cap, `chapter-outline:${chapterNumber}:frontmatter`, session)

    const headingMatch = group.find((candidate) =>
      includesChapterMarker(candidate.content, chapterNumber) || includesChapterMarker(candidate.path, chapterNumber),
    )
    if (headingMatch) return tieredSlice(headingMatch.content, "protected", cap, `chapter-outline:${chapterNumber}:heading`, session)
  }

  return ""
}

export async function readChapterOutlineDirect(
  pp: string,
  chapterNumber: number,
  session?: ContextBuildSession,
): Promise<string> {
  try {
    const tree = await listDirectory(`${pp}/wiki/outlines`)
    // 来源选择先于 first80；备份文件不能挤掉正式大纲，也不能凭较早的 frontmatter 胜出。
    const files = selectOutlineSources(flattenOutlineMarkdownFiles(tree))
    const scoped = files.slice(0, 80)
    const BATCH = 10
    // 组内仍按增量批读找 frontmatter 首见；读完该组后才用 heading 回退。
    for (const group of groupOutlineSources(scoped)) {
      const candidates: Array<{ path: string; content: string }> = []
      for (let i = 0; i < group.length; i += BATCH) {
        const batch = group.slice(i, i + BATCH)
        // 每次现读，不做跨调用内容缓存，避免大纲编辑后仍取旧内容。
        const contents = await Promise.all(
          batch.map((file) => readFile(file.path).catch((err) => { logger.warn("context-engine-outline", "readFile outline failed, fallback empty", { path: file.path, error: toErrorMessage(err) }); return "" })),
        )
        for (let j = 0; j < batch.length; j += 1) {
          candidates.push({ path: batch[j].path, content: contents[j] })
        }
        const prefixHit = candidates.find(
          (candidate) => readFrontmatterChapterNumber(candidate.content) === chapterNumber,
        )
        if (prefixHit) {
          return pickChapterOutlineByNumber(
            candidates.filter((candidate) => candidate.content.trim()),
            chapterNumber,
            session,
          )
        }
      }
      const fromWiki = pickChapterOutlineByNumber(
        candidates.filter((candidate) => candidate.content.trim()),
        chapterNumber,
        session,
      )
      if (fromWiki.trim()) return fromWiki
    }
  } catch (err) {
    // 回退到项目根目录 FILLED 大纲（M1）
    logger.warn("context-engine-outline", "listDirectory wiki/outlines failed, falling back to root outlines", { projectPath: pp, error: toErrorMessage(err) })
  }
  const [rootFilled, chapterFilePath] = await Promise.all([
    readProjectRootFilledOutline(pp, chapterNumber, session),
    findChapterFileByNumber(pp, chapterNumber).catch((err) => {
      logger.warn("context-engine-outline", "probe skeleton chapter path failed", {
        projectPath: pp,
        chapterNumber,
        error: toErrorMessage(err),
      })
      return null
    }),
  ])
  if (rootFilled.trim()) return rootFilled

  // 探测骨架章节（大纲解构分发生成物：chapter_status: "planned" 或正文大纲梗概）
  if (chapterFilePath) {
    try {
      const content = await readFile(chapterFilePath)
      const { frontmatter, body } = parseFrontmatter(content)
      const status = frontmatter?.chapter_status
      // 只要不是已经定稿完成的正式章节（例如 planned 或草稿中含有概要/大纲提示）
      if (status === "planned" || status === "draft" || status === "outline") {
        const summary = typeof frontmatter?.summary === "string" ? frontmatter.summary.trim() : ""
        const cleanBody = body.trim()
        if (summary || cleanBody) {
          const outlineText = summary
            ? `# 第${chapterNumber}章大纲纲要\n\n${summary}\n\n${cleanBody}`
            : cleanBody
          return tieredSlice(
            outlineText,
            "protected",
            resolveChapterOutlineProtectedCap(session),
            `chapter-outline:${chapterNumber}:skeleton`,
            session,
          )
        }
      }
    } catch (err) {
      // 降级忽略
      logger.warn("context-engine-outline", "probe skeleton chapter outline failed", { projectPath: pp, chapterNumber, error: toErrorMessage(err) })
    }
  }

  return ""
}

/**
 * M1: projects that keep outlines as `Chapter-N-Outline-FILLED.md` at project root
 * (e.g. 8人 without wiki/) still feed buildContextPack. Prefer wiki/outlines when present.
 */
export async function readProjectRootFilledOutline(
  pp: string,
  chapterNumber: number,
  session?: ContextBuildSession,
): Promise<string> {
  const names = [
    `Chapter-${chapterNumber}-Outline-FILLED.md`,
    `Chapter-${chapterNumber}-Outline.md`,
    `chapter-${chapterNumber}-outline-filled.md`,
    `chapter-${chapterNumber}-outline.md`,
  ]
  const results = await Promise.all(
    names.map(async (name) => {
      try {
        return await readFile(`${pp}/${name}`)
      } catch (err) {
        // 尝试下一个候选文件名
        logger.warn("context-engine-outline", "root outline candidate read failed", { path: `${pp}/${name}`, error: toErrorMessage(err) })
        return ""
      }
    }),
  )
  for (const content of results) {
    if (content.trim()) {
      return tieredSlice(
        content,
        "protected",
        resolveChapterOutlineProtectedCap(session),
        `chapter-outline:${chapterNumber}:project-root-filled`,
        session,
      )
    }
  }
  return ""
}

export async function readChapterOutlineContent(
  pp: string,
  chapterNumber?: number,
  session?: ContextBuildSession,
): Promise<string> {
  if (!chapterNumber) return ""
  const direct = await readChapterOutlineDirect(pp, chapterNumber, session)
  if (direct.trim()) return direct
  const queries = [
    `第${chapterNumber}章细纲 outline`,
    `chapter ${chapterNumber} outline`,
    `chapter_number:${chapterNumber} outline_type:chapter-outline`,
  ]
  // PERF (odyssey-review): probe all queries concurrently, then pick the
  // first within the preferred source group (original query/result order).
  // Previously each query awaited searchWiki serially (up to 3×2 round-trips).
  const allResults = await Promise.all(
    queries.map((query) => searchWiki(pp, query).catch((err) => { logger.warn("context-engine-outline", "searchWiki outline query failed, fallback empty", { query, error: toErrorMessage(err) }); return [] })),
  )
  const selectedResults = selectOutlineSources(
    allResults.flat().filter((result) => !isChapterFilePath(result.path)),
  )
  for (const result of selectedResults) {
    try {
      const content = await readFile(result.path)
      if (isFinalChapterContent(content)) continue
      return tieredSlice(
        content,
        "protected",
        resolveChapterOutlineProtectedCap(session),
        `chapter-outline:${chapterNumber}:search`,
        session,
      )
    } catch {
      logger.warn("context-engine", "silent-degrade: 降级返回空值（吞错已标记）", { line: 1829 })
    }
    logger.warn("ContextEngine", "silent-degrade: 降级返回空值（吞错已标记）", { line: 1876 })
  }

  return ""
}
