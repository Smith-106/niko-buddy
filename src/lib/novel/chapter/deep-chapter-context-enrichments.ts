// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * deep-chapter-context-enrichments.ts — Stage 1.5 真实章节蓝图提取与写前可选上下文装配辅助。
 *
 * 从 `deep-chapter-context-assembly.ts` 外抽，防止主文件触碰 1200 行体积棘轮。
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { joinPath, normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { evaluateProjectStyleSelfCalibration } from "../book-analysis/benchmark-matrix"
import { loadBookLibrary } from "../book-analysis/library-store"
import { buildStructureTemplatePromptBlock, loadStructureProfile } from "../book-analysis/story-structure-engine"
import { buildDesensitizedStructureTemplate } from "../book-analysis/story-structure-prompts"
import type { ContextPack } from "../context/context-engine"
import { loadStyleProfileSidecar, renderStyleProfileSidecar } from "../de-ai/style-profile-sidecar"
import { flattenOutlineChapters, type OutlineModelChapter } from "../planning/outline-model"
import { loadOutlineModel } from "../planning/outline-model-store"
import { getEnabledWritingStyle, type WritingStylePreset } from "../skills/writing-style-store"
import { isFinalChapter, isOutlinePage, parseChapterNumber } from "./chapter-meta"
import { extractChapterNumber, flattenMdFiles, isDraftChapterFile } from "./chapter-utils"
import type { DeepChapterGenerationInput } from "./deep-chapter-generation"

function formatOutlineChapterBlueprint(ch: OutlineModelChapter): string {
  const lines: string[] = [`第${ch.chapter}章 ${ch.title}`.trim()]
  if (ch.prose.goal) lines.push(`目标：${ch.prose.goal}`)
  if (ch.prose.scenes.length > 0) lines.push(`场景：${ch.prose.scenes.join(" → ")}`)
  if (ch.prose.emotion) lines.push(`情绪线：${ch.prose.emotion}`)
  if (ch.entities.length > 0) lines.push(`出场实体：${ch.entities.join("、")}`)
  if (ch.constraints.length > 0) lines.push(`约束：${ch.constraints.join("；")}`)
  return lines.join("\n")
}

function extractOutlineChapterSection(outline: string, chapterNumber?: number): string {
  if (!outline.trim() || chapterNumber == null) return ""
  const headingRe = new RegExp(`^#{1,4}\\s*(?:第\\s*0*${chapterNumber}\\s*章|Chapter\\s+0*${chapterNumber}\\b).*$`, "im")
  const match = headingRe.exec(outline)
  if (!match || match.index === undefined) return ""
  const tail = outline.slice(match.index)
  const nextHeadingIdx = tail.slice(match[0].length).search(/\r?\n#{1,4}\s+(?:第\s*\d+\s*章|Chapter\s+\d+\b)/i)
  const section = nextHeadingIdx >= 0 ? tail.slice(0, match[0].length + nextHeadingIdx) : tail
  return section.trim().slice(0, 3000)
}

/**
 * 提取 Stage 1.5 场景拆解使用的真实章节蓝图（#196.2）：
 * 优先级：显式 planBlueprint > outline-model.json 匹配章 > outline 中的结构化章节块 > 更详尽的 chapterGoal > userRequest 兜底。
 */
export async function resolveSceneBreakdownBlueprint(
  input: DeepChapterGenerationInput,
  contextPack: ContextPack,
): Promise<string> {
  const explicitPlan = input.planBlueprint?.trim()
  if (explicitPlan) return explicitPlan

  if (input.projectPath.trim() && input.chapterNumber != null) {
    try {
      const loaded = await loadOutlineModel(input.projectPath)
      const matched = loaded.model
        ? flattenOutlineChapters(loaded.model).find((ch) => ch.chapter === input.chapterNumber)
        : undefined
      if (matched && (matched.prose.goal || matched.prose.scenes.length > 0 || matched.title)) {
        return formatOutlineChapterBlueprint(matched)
      }
    } catch (err) {
      logger.warn("DeepChapterContext", "resolveSceneBreakdownBlueprint outline-model load failed (non-fatal)", {
        error: toErrorMessage(err),
      })
    }
  }

  const outlineSection = extractOutlineChapterSection(contextPack.outline ?? "", input.chapterNumber)
  if (outlineSection) return outlineSection

  const goal = contextPack.chapterGoal?.trim() ?? ""
  const req = input.userRequest.trim()
  if (goal && (!req || goal.length > req.length)) {
    return goal
  }
  return input.userRequest
}

const SELF_CALIBRATION_CHAPTER_WINDOW = 3
const EXTRA_DRAFT_PATH_RE = /(?:^|\/)drafts(?:\/|$)|(?:^|\/)draft\.md$|-draft\.md$/i

export interface BookAnalysisPromptEnrichmentDeps {
  readonly loadBookLibrary?: typeof loadBookLibrary
  readonly loadStructureProfile?: typeof loadStructureProfile
  readonly loadStyleProfileSidecar?: typeof loadStyleProfileSidecar
  readonly getEnabledWritingStyle?: typeof getEnabledWritingStyle
  readonly listDirectory?: typeof listDirectory
  readonly readFile?: typeof readFile
}

function isFormalCalibrationChapter(fm: Record<string, unknown> | null): boolean {
  if (!fm || isOutlinePage(fm)) return false
  if (fm.draft === true || fm.draft === "true" || fm.is_draft === true || fm.is_draft === "true") {
    return false
  }
  if (typeof fm.type === "string" && fm.type.trim() !== "" && fm.type !== "chapter") return false
  if (isFinalChapter(fm)) return true
  const rawStatus = fm.chapter_status ?? fm.status
  return rawStatus === "accepted" || (fm.chapter_status === undefined && rawStatus === "final")
}

async function readRecentFormalChaptersForCalibration(
  projectPath: string,
  currentChapterNumber: number | undefined,
  deps: Pick<BookAnalysisPromptEnrichmentDeps, "listDirectory" | "readFile">,
): Promise<string[]> {
  if (currentChapterNumber !== undefined && currentChapterNumber <= 1) return []
  const listDir = deps.listDirectory ?? listDirectory
  const readFn = deps.readFile ?? readFile
  const pp = normalizePath(projectPath).replace(/\/+$/, "")
  const byChapter = new Map<number, string>()

  for (const dir of [`${pp}/QM/chapters`, `${pp}/wiki/chapters`]) {
    let nodes: Awaited<ReturnType<typeof listDirectory>>
    try {
      nodes = await listDir(dir)
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        logger.warn("DeepChapterContext", `list ${dir} for style self-calibration failed (non-fatal)`, {
          error: toErrorMessage(err),
        })
      }
      continue
    }
    const files = flattenMdFiles(nodes).filter((f) => {
      const norm = normalizePath(f.path)
      return norm.startsWith(`${dir}/`) && !isDraftChapterFile(f.name) && !EXTRA_DRAFT_PATH_RE.test(norm)
    })
    for (const file of files) {
      try {
        const raw = await readFn(file.path)
        const parsed = parseFrontmatter(raw.replace(/^\uFEFF/, ""))
        const fm = parsed.frontmatter as Record<string, unknown> | null
        if (!isFormalCalibrationChapter(fm)) continue
        const chNum = parseChapterNumber(fm?.chapter_number) ?? extractChapterNumber(file.name.replace(/\.md$/i, ""))
        if (chNum === null || chNum <= 0) continue
        if (currentChapterNumber !== undefined && chNum >= currentChapterNumber) continue
        const body = parsed.body.trim()
        if (body && !byChapter.has(chNum)) byChapter.set(chNum, body)
      } catch (err) {
        logger.warn("DeepChapterContext", `read formal chapter ${file.name} for style self-calibration failed`, {
          error: toErrorMessage(err),
        })
      }
    }
  }

  return [...byChapter.entries()]
    .sort((a, b) => a[0] - b[0])
    .slice(-SELF_CALIBRATION_CHAPTER_WINDOW)
    .map(([, body]) => body)
}

async function loadOrderedBookLibraryEntries(
  projectPath: string,
  enabledStyle: WritingStylePreset | null,
  deps: Pick<BookAnalysisPromptEnrichmentDeps, "loadBookLibrary">,
): Promise<Awaited<ReturnType<typeof loadBookLibrary>>["entries"]> {
  const loadLib = deps.loadBookLibrary ?? loadBookLibrary
  try {
    const library = await loadLib(projectPath)
    if (!library.entries.length) return []
    const preferredBook = enabledStyle?.sourceBook?.trim().toLowerCase() ?? ""
    return [...library.entries].sort((a, b) => {
      const aMatch = preferredBook && a.title.trim().toLowerCase() === preferredBook ? 1 : 0
      const bMatch = preferredBook && b.title.trim().toLowerCase() === preferredBook ? 1 : 0
      if (aMatch !== bMatch) return bMatch - aMatch
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
  } catch (err) {
    logger.warn("DeepChapterContext", "loadBookLibrary failed in prompt enrichments (non-fatal)", {
      error: toErrorMessage(err),
    })
    return []
  }
}

async function resolveStructureTemplateBlock(
  projectPath: string,
  orderedEntries: Awaited<ReturnType<typeof loadBookLibrary>>["entries"],
  deps: Pick<BookAnalysisPromptEnrichmentDeps, "loadStructureProfile">,
): Promise<string> {
  if (orderedEntries.length === 0) return ""
  const loadProfile = deps.loadStructureProfile ?? loadStructureProfile
  try {
    for (const entry of orderedEntries) {
      const profile = await loadProfile(joinPath(projectPath, "book-analysis", entry.bookId))
      if (!profile) continue
      const template = profile.desensitizedTemplate ?? buildDesensitizedStructureTemplate(profile)
      return buildStructureTemplatePromptBlock(template)
    }
  } catch (err) {
    logger.warn("DeepChapterContext", "resolveStructureTemplateBlock failed (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
  return ""
}

async function resolveStyleSidecarBlock(
  projectPath: string,
  orderedEntries: Awaited<ReturnType<typeof loadBookLibrary>>["entries"],
  workflowConfig: DeepChapterGenerationInput["workflowConfig"],
  deps: Pick<BookAnalysisPromptEnrichmentDeps, "loadStyleProfileSidecar">,
): Promise<string> {
  if (orderedEntries.length === 0) return ""
  const loadSidecar = deps.loadStyleProfileSidecar ?? loadStyleProfileSidecar
  const pipelineRecipe = workflowConfig?.recipe ?? null
  try {
    for (const entry of orderedEntries) {
      const sidecar = await loadSidecar(joinPath(projectPath, "book-analysis", entry.bookId), {
        pipelineRecipe,
      })
      if (sidecar.styleProfile) {
        return renderStyleProfileSidecar(sidecar)
      }
    }
  } catch (err) {
    logger.warn("DeepChapterContext", "resolveStyleSidecarBlock failed (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
  return ""
}

async function resolveStyleSelfCalibrationBlock(
  projectPath: string,
  currentChapterNumber: number | undefined,
  enabledStyle: WritingStylePreset | null,
  deps: Pick<BookAnalysisPromptEnrichmentDeps, "listDirectory" | "readFile">,
): Promise<string> {
  if (!enabledStyle?.profile) return ""
  try {
    const recentTexts = await readRecentFormalChaptersForCalibration(projectPath, currentChapterNumber, deps)
    if (recentTexts.length === 0) return ""
    const report = evaluateProjectStyleSelfCalibration(recentTexts, enabledStyle.profile, { topK: 3 })
    return report.drifted ? report.nextChapterMicroConstraints.trim() : ""
  } catch (err) {
    logger.warn("DeepChapterContext", "resolveStyleSelfCalibrationBlock failed (non-fatal)", {
      error: toErrorMessage(err),
    })
    return ""
  }
}

/**
 * 写前拆书反哺与 24 维风格自校准装配（#196.4，只读非阻断）：
 * 1. 若项目拆书库含脱敏商业结构模板，调用 `buildStructureTemplatePromptBlock` 注入参考节拍块；
 * 2. 若项目启用了文风预设且已有已定稿前序章，调用 `evaluateProjectStyleSelfCalibration` 注入 Top-3 偏差微调块；
 * 3. 无拆书库 / 未启文风 / 无历史章时返回空串，零污染。
 */
export async function resolveBookAnalysisPromptEnrichments(
  input: Pick<DeepChapterGenerationInput, "projectPath" | "chapterNumber" | "workflowConfig">,
  deps: BookAnalysisPromptEnrichmentDeps = {},
): Promise<string> {
  const pp = input.projectPath?.trim() ?? ""
  if (!pp) return ""
  const loadStyle = deps.getEnabledWritingStyle ?? getEnabledWritingStyle
  let enabledStyle: WritingStylePreset | null = null
  try {
    enabledStyle = await loadStyle(pp)
  } catch (err) {
    logger.warn("DeepChapterContext", "getEnabledWritingStyle failed in prompt enrichments (non-fatal)", {
      error: toErrorMessage(err),
    })
  }
  const orderedEntries = await loadOrderedBookLibraryEntries(pp, enabledStyle, deps)
  const [structureBlock, sidecarBlock, calibrationBlock] = await Promise.all([
    resolveStructureTemplateBlock(pp, orderedEntries, deps),
    resolveStyleSidecarBlock(pp, orderedEntries, input.workflowConfig, deps),
    resolveStyleSelfCalibrationBlock(pp, input.chapterNumber, enabledStyle, deps),
  ])
  return [structureBlock, sidecarBlock, calibrationBlock].filter(Boolean).join("\n\n")
}
