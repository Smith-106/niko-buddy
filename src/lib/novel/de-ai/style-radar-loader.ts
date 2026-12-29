/**
 * style-radar-loader.ts — 风格雷达的**真实数据入口**（唯一读盘处）。
 *
 * 投影层（`style-radar-projection.ts`）保持纯函数；本文件负责把它需要的数据从项目里取出来：
 *   1. 当前章正文：`.novel/chapters/{n}/draft.md`（Draft-first 的正式正文落点）；
 *   2. 当前章号：`.novel/status.json` 的 `current_task.chapter_number`（运行时唯一真源）；
 *   3. 目标节奏：章纲里的定位子弹（`- 压力级：3` / `- 情绪强度：7`）；解析不到 → 投影侧落 N/A。
 *
 * 任一步读取失败都不编数据：缺正文 → 投影给空态；缺章号 → 只读不到正文；缺定位 → N/A。
 * 不读 `BookStyleProfile`（那要用户先选作品库），因此目标风格文本默认 N/A。
 *
 * @license MIT © Niko Buddy
 */

import { readFile } from "@/commands/fs"
import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"

import { readChapterOutlineContent } from "../context/context-engine-outline"
import { loadNovelSessionStatus, type NovelSessionStatus } from "../novel-session-status"
import { discoverProjectChapterFiles } from "../planning/chapter-dir-discovery"
import type { StyleRadarInput } from "./style-radar-projection"

/** 正式正文路径（Draft-first 落点）。 */
export function chapterDraftPath(projectPath: string, chapterNumber: number): string {
  return `${normalizePath(projectPath)}/.novel/chapters/${chapterNumber}/draft.md`
}

/**
 * 从**章纲**的定位子弹里取目标节奏（章纲模板是 `- 压力级：1-5` / `- 情绪强度：1-10`）。
 *
 * 不用卷纲分布表：那张表只出现在卷纲，章纲正文里没有；拿章纲去套卷纲表必然 N/A。
 * 解析失败一律 `null`（投影侧落 N/A），**不**默认 1。
 */
export function parseOutlinePositionBullets(outline: string): {
  pressureLevel: number | null
  emotionIntensity: number | null
} {
  const pick = (label: RegExp, min: number, max: number): number | null => {
    const match = outline.match(label)
    if (!match) return null
    // 模板占位（`- 压力级：1-5`）不是数据：负向前瞻排除「数字 + 区间符 + 数字」。
    // 旧实现会 capture 到 1，把未填写的章纲读成真有压力级 1。
    const value = Number.parseInt(match[1] ?? "", 10)
    if (!Number.isFinite(value) || value < min || value > max) return null
    return value
  }
  return {
    pressureLevel: pick(/(?:压力级|压力)[:：]\s*(\d{1,2})(?!\s*[-–—~]\s*\d)/, 1, 5),
    emotionIntensity: pick(/(?:情绪强度|情绪)[:：]\s*(\d{1,2})(?!\s*[-–—~]\s*\d)/, 1, 10),
  }
}

function resolveDraftFallbackPath(
  projectPath: string,
  chapterNumber: number,
  status: NovelSessionStatus,
): string | null {
  const draft = status.draft as
    | (NovelSessionStatus["draft"] & { chapter_number?: number })
    | undefined
  if (!draft || typeof draft.file_path !== "string") return null
  const rawPath = draft.file_path.trim()
  if (!rawPath) return null
  const draftStatus = String(draft.draft_status ?? "")
  if (draftStatus === "rejected" || draftStatus === "archived") return null
  if (
    typeof draft.chapter_number === "number" &&
    Number.isFinite(draft.chapter_number) &&
    draft.chapter_number !== chapterNumber
  ) {
    return null
  }
  const normalized = normalizePath(rawPath)
  if (/^(?:[A-Za-z]:\/|\/)/.test(normalized)) return normalized
  return `${normalizePath(projectPath).replace(/\/+$/, "")}/${normalized.replace(/^\/+/, "")}`
}

function extractDraftText(filePath: string, raw: string): string {
  if (!filePath.toLowerCase().endsWith(".json")) return raw
  try {
    const parsed = JSON.parse(raw) as { content?: unknown } | null
    if (parsed && typeof parsed.content === "string") return parsed.content
  } catch (err) {
    logger.warn("StyleRadarLoader", "parse draft json failed, falling back to raw text", {
      filePath,
      error: toErrorMessage(err),
    })
  }
  return raw
}

async function resolveChapterTextForRadar(
  projectPath: string,
  chapterNumber: number,
  status: NovelSessionStatus,
): Promise<string> {
  // 1. 优先通过 chapter-dir-discovery 按 QM/chapters → wiki/chapters → chapters 定位正式章节（#146.1）
  const discovered = await discoverProjectChapterFiles(projectPath, "StyleRadarLoader").catch(
    (err) => {
      logger.warn("StyleRadarLoader", "discoverProjectChapterFiles failed", {
        chapterNumber,
        error: toErrorMessage(err),
      })
      return []
    },
  )
  const formalMatch = discovered.find((file) => file.byName === chapterNumber)
  if (formalMatch) {
    try {
      const formalText = await readFile(formalMatch.path)
      if (formalText) return formalText
    } catch (err) {
      logger.warn("StyleRadarLoader", "readFile formal chapter failed, trying fallback", {
        chapterNumber,
        path: formalMatch.path,
        error: toErrorMessage(err),
      })
    }
  }

  // 2. 回退 .novel/chapters/{n}/draft.md
  const draftPath = chapterDraftPath(projectPath, chapterNumber)
  try {
    const draftText = await readFile(draftPath)
    if (draftText) return draftText
  } catch (err) {
    logger.warn("StyleRadarLoader", "readFile chapter draft failed", {
      chapterNumber,
      error: toErrorMessage(err),
    })
  }

  // 3. 回退 status.json 中未归档的 draft.file_path
  const statusDraftPath = resolveDraftFallbackPath(projectPath, chapterNumber, status)
  if (statusDraftPath && statusDraftPath !== draftPath) {
    try {
      const raw = await readFile(statusDraftPath)
      const content = extractDraftText(statusDraftPath, raw)
      if (content) return content
    } catch (err) {
      logger.warn("StyleRadarLoader", "readFile status draft.file_path failed", {
        chapterNumber,
        path: statusDraftPath,
        error: toErrorMessage(err),
      })
    }
  }

  return ""
}

/**
 * 从项目读出风格雷达输入。
 *
 * 返回 `null` 表示「项目没有可用章号」——此时面板显示空态，而不是画一张空雷达。
 */
export async function loadStyleRadarInput(projectPath: string): Promise<StyleRadarInput | null> {
  if (!projectPath) return null

  const status = await loadNovelSessionStatus(projectPath).catch((err) => {
    logger.warn("StyleRadarLoader", "loadNovelSessionStatus failed", { error: toErrorMessage(err) })
    return null
  })
  // 章号真源：status.json 的 current_task.chapter_number（deep-chapter 断点同源）。
  const rawNumber = status?.current_task?.chapter_number
  const chapterNumber =
    typeof rawNumber === "number" && Number.isFinite(rawNumber) && rawNumber > 0 ? rawNumber : null
  if (chapterNumber === null || !status) return null

  const text = await resolveChapterTextForRadar(projectPath, chapterNumber, status)

  const outline = await readChapterOutlineContent(normalizePath(projectPath), chapterNumber).catch((err) => {
    logger.warn("StyleRadarLoader", "readChapterOutlineContent failed", {
      chapterNumber,
      error: toErrorMessage(err),
    })
    return ""
  })
  const position = parseOutlinePositionBullets(outline)

  return {
    text,
    target: {
      chapterLabel: `第 ${chapterNumber} 章`,
      pressureLevel: position.pressureLevel,
      emotionIntensity: position.emotionIntensity,
    },
  }
}
