/**
 * platform-bundle.ts — 多平台商业连载分卷打包 Profile、章号体检、污符号清零、
 * publish-manifest.json（SHA-256）与存稿跑道预警（#131 MVP）。
 *
 * 硬边界：
 * - 纯函数、零外联、零写盘（`publish-manifest.json` 仅返回数据供导出目标目录写入，绝不写入 `.novel/`）；
 * - 严禁静态导入 `src/lib/novel/canon/**` 或 `batch-replace/plan-client.ts`，逻辑落入既有 `novel-export-kit` 分组。
 *
 * @license MIT © Niko Buddy
 */

import { sha256HexSync } from "@/lib/chunk-fingerprint"

/** 支持的多平台连载/出版 Profile 标识。 */
export type PlatformBundleProfileId = "print" | "fanqie" | "qidian" | "zongheng" | "weread"

/** 声明式平台发布 Profile。 */
export interface PlatformBundleProfile {
  readonly id: PlatformBundleProfileId
  /** i18n 键（由 TASK-040 统一合入 zh/en.json，组件提供回退文案）。 */
  readonly nameKey: string
  readonly fallbackName: string
  readonly eol: "\r\n" | "\n"
  readonly includeBom: boolean
  readonly firstLineIndent: boolean
  readonly stripHtmlComments: boolean
  readonly stripMarkdown: boolean
  readonly stripWikilinks: boolean
  readonly maxChaptersPerVolume: number
  readonly minRecommendedWords: number
  readonly maxRecommendedWords: number
  readonly defaultDailyReleaseChapters: number
  readonly defaultRunwayAlertDays: number
}

/** 声明式多平台连载发布 Profile 目录（含 print/fanqie/qidian 与新增 zongheng/weread）。 */
export const PLATFORM_BUNDLE_PROFILES: Readonly<
  Record<PlatformBundleProfileId, PlatformBundleProfile>
> = Object.freeze({
  print: {
    id: "print",
    nameKey: "exportCenter.platformBundle.profiles.print",
    fallbackName: "标准出版 / 打印",
    eol: "\n",
    includeBom: true,
    firstLineIndent: true,
    stripHtmlComments: true,
    stripMarkdown: true,
    stripWikilinks: true,
    maxChaptersPerVolume: 120,
    minRecommendedWords: 1500,
    maxRecommendedWords: 10000,
    defaultDailyReleaseChapters: 1,
    defaultRunwayAlertDays: 7,
  },
  fanqie: {
    id: "fanqie",
    nameKey: "exportCenter.platformBundle.profiles.fanqie",
    fallbackName: "番茄小说",
    eol: "\r\n",
    includeBom: false,
    firstLineIndent: false,
    stripHtmlComments: true,
    stripMarkdown: true,
    stripWikilinks: true,
    maxChaptersPerVolume: 100,
    minRecommendedWords: 2000,
    maxRecommendedWords: 5000,
    defaultDailyReleaseChapters: 2,
    defaultRunwayAlertDays: 7,
  },
  qidian: {
    id: "qidian",
    nameKey: "exportCenter.platformBundle.profiles.qidian",
    fallbackName: "起点中文网",
    eol: "\r\n",
    includeBom: false,
    firstLineIndent: false,
    stripHtmlComments: true,
    stripMarkdown: true,
    stripWikilinks: true,
    maxChaptersPerVolume: 100,
    minRecommendedWords: 2000,
    maxRecommendedWords: 6000,
    defaultDailyReleaseChapters: 2,
    defaultRunwayAlertDays: 7,
  },
  zongheng: {
    id: "zongheng",
    nameKey: "exportCenter.platformBundle.profiles.zongheng",
    fallbackName: "纵横中文网",
    eol: "\r\n",
    includeBom: false,
    firstLineIndent: true,
    stripHtmlComments: true,
    stripMarkdown: true,
    stripWikilinks: true,
    maxChaptersPerVolume: 80,
    minRecommendedWords: 2500,
    maxRecommendedWords: 6000,
    defaultDailyReleaseChapters: 2,
    defaultRunwayAlertDays: 10,
  },
  weread: {
    id: "weread",
    nameKey: "exportCenter.platformBundle.profiles.weread",
    fallbackName: "微信读书",
    eol: "\n",
    includeBom: false,
    firstLineIndent: false,
    stripHtmlComments: true,
    stripMarkdown: true,
    stripWikilinks: true,
    maxChaptersPerVolume: 60,
    minRecommendedWords: 1800,
    maxRecommendedWords: 8000,
    defaultDailyReleaseChapters: 1,
    defaultRunwayAlertDays: 7,
  },
})

/** 污符号类型分类。 */
export type PlatformArtifactKind =
  | "frontmatter"
  | "html_comment"
  | "wikilink"
  | "markdown"
  | "zero_width"

/** 单类污符号清零统计。 */
export interface PlatformArtifactCount {
  readonly kind: PlatformArtifactKind
  readonly count: number
}

/** 单章清零结果。 */
export interface SanitizedChapterResult {
  readonly cleaned: string
  readonly artifacts: readonly PlatformArtifactCount[]
  readonly totalRemoved: number
}

/** 待打包章节输入。 */
export interface PlatformBundleChapterInput {
  readonly chapterNumber: number | null
  readonly title: string
  readonly body: string
  readonly isFinal?: boolean
  readonly isPublished?: boolean
  readonly volumeTitle?: string
}

/** 章号连续性体检结果。 */
export interface ChapterNumberingAudit {
  readonly totalChapters: number
  readonly startsAt: number | null
  readonly endsAt: number | null
  readonly missingNumbers: readonly number[]
  readonly duplicateNumbers: readonly number[]
  readonly unnumberedTitles: readonly string[]
  readonly isContiguous: boolean
}

/** 污符号清零汇总。 */
export interface PlatformArtifactSummary {
  readonly frontmatter: number
  readonly htmlComment: number
  readonly wikilink: number
  readonly markdown: number
  readonly zeroWidth: number
  readonly totalRemoved: number
}

/** 分卷打包单卷产物（纯内存预览/导出载荷）。 */
export interface PlatformBundleVolume {
  readonly volumeIndex: number
  readonly title: string
  readonly fileName: string
  readonly startChapter: number | null
  readonly endChapter: number | null
  readonly chapterCount: number
  readonly wordCount: number
  readonly byteLength: number
  readonly sha256: string
  readonly content: string
}

/** 存稿跑道输入。 */
export interface BufferRunwayInput {
  readonly bufferedChapters: number
  readonly dailyReleaseChapters: number
  readonly warningThresholdDays?: number
  readonly criticalThresholdDays?: number
}

/** 存稿跑道告警级别。 */
export type BufferRunwayLevel = "healthy" | "warning" | "critical"

/** 存稿跑道预警结果。 */
export interface BufferRunwayStatus {
  readonly bufferedChapters: number
  readonly dailyReleaseChapters: number
  readonly runwayDays: number
  readonly wholeDays: number
  readonly warningThresholdDays: number
  readonly criticalThresholdDays: number
  readonly level: BufferRunwayLevel
  readonly shortfallChapters: number
}

/** publish-manifest.json 单卷摘要条目。 */
export interface PublishManifestVolumeEntry {
  readonly volumeIndex: number
  readonly title: string
  readonly fileName: string
  readonly startChapter: number | null
  readonly endChapter: number | null
  readonly chapterCount: number
  readonly wordCount: number
  readonly byteLength: number
  readonly sha256: string
}

/** publish-manifest.json 完整结构（输出至导出目录，绝不写入 `.novel/`）。 */
export interface PublishManifest {
  readonly schemaVersion: "1.0"
  readonly profileId: PlatformBundleProfileId
  readonly profileName: string
  readonly bookTitle: string
  readonly author: string
  readonly generatedAt: string
  readonly chapterCount: number
  readonly totalWords: number
  readonly numberingContiguous: boolean
  readonly missingChapters: readonly number[]
  readonly duplicateChapters: readonly number[]
  readonly artifactsCleanedCount: number
  readonly volumes: readonly PublishManifestVolumeEntry[]
  readonly bundleSha256: string
}

/** 构建 publish-manifest.json 的输入。 */
export interface PublishManifestInput {
  readonly profileId: PlatformBundleProfileId
  readonly bookTitle?: string
  readonly author?: string
  readonly generatedAt?: string
  readonly numberingAudit: ChapterNumberingAudit
  readonly artifactSummary: PlatformArtifactSummary
  readonly volumes: readonly PlatformBundleVolume[]
}

/** 分卷打包计划输入。 */
export interface PlatformBundlePlanInput {
  readonly chapters: readonly PlatformBundleChapterInput[]
  readonly profileId: PlatformBundleProfileId
  readonly bookTitle?: string
  readonly author?: string
  readonly chaptersPerVolume?: number
  readonly includeDrafts?: boolean
  /** 已发布章数（用于从已写总章数中扣减，避免把全书已写章数误当未发存稿跑道）。 */
  readonly publishedChapterCount?: number
  /** 显式指定未发存稿章数（优先级高于 publishedChapterCount 与章节级 isPublished）。 */
  readonly bufferedChapterCount?: number
  readonly dailyReleaseChapters?: number
  readonly warningThresholdDays?: number
  readonly criticalThresholdDays?: number
  readonly generatedAt?: string
}

/** 完整的多平台分卷打包计划。 */
export interface PlatformBundlePlan {
  readonly profile: PlatformBundleProfile
  readonly chapterCount: number
  readonly skippedDraftCount: number
  readonly totalWords: number
  readonly numberingAudit: ChapterNumberingAudit
  readonly artifactSummary: PlatformArtifactSummary
  readonly volumes: readonly PlatformBundleVolume[]
  readonly bufferRunway: BufferRunwayStatus
  readonly manifest: PublishManifest
}

const FRONTMATTER_RE = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g
const UNCLOSED_HTML_COMMENT_RE = /<!--[^\n]*$/gm
const WIKILINK_RE = /(!?)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g
const ZERO_WIDTH_RE = /[\u200B-\u200D\u2060\uFEFF]/g
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g
const FENCE_LINE_RE = /^[ \t]*```[^\n]*$/gm
const HR_LINE_RE = /^[ \t]*(?:[-*_][ \t]*){3,}$/gm
const BLOCKQUOTE_RE = /^[ \t]*(?:>[ \t]?)+/gm
const ATX_HEADING_RE = /^[ \t]{0,3}#{1,6}[ \t]+/gm
const LIST_BULLET_RE = /^[ \t]*[-*+][ \t]+/gm
const MD_IMAGE_RE = /!\[([^\]]*)\]\([^)]*\)/g
const MD_LINK_RE = /\[([^\]]+)\]\([^)]*\)/g
const MD_INLINE_CODE_RE = /`([^`]+)`/g
const MD_BOLD_ITALIC_RE = /\*\*\*([\s\S]+?)\*\*\*/g
const MD_BOLD_STAR_RE = /\*\*([\s\S]+?)\*\*/g
const MD_BOLD_ITALIC_UNDER_RE = /___([\s\S]+?)___/g
const MD_BOLD_UNDER_RE = /__([\s\S]+?)__/g
const MD_STRIKE_RE = /~~([\s\S]+?)~~/g
const MD_ITALIC_STAR_RE = /\*([^*\n]+)\*/g

function countMatches(text: string, regex: RegExp): number {
  const clone = new RegExp(regex.source, regex.flags)
  let count = 0
  while (clone.exec(text) !== null) {
    count += 1
    if (!clone.global) break
  }
  return count
}

function countVisibleChars(text: string): number {
  return text.replace(/[\s\u3000]+/g, "").length
}

function padChapterNumber(num: number | null): string {
  if (num === null || !Number.isFinite(num) || num < 0) return "000"
  return String(Math.floor(num)).padStart(3, "0")
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/**
 * 纯函数：按平台 Profile 对单章正文执行污符号清零与段落格式化。
 * 清除 Frontmatter、HTML 注释（含 /foreshadow、/beat、/sensory）、Wikilink、
 * Markdown 语法、零宽与控制字符，按目标平台规则统一换行与段首缩进。
 */
export function sanitizePlatformChapterBody(
  body: string,
  profileId: PlatformBundleProfileId,
  overrides?: { readonly firstLineIndent?: boolean; readonly eol?: "\r\n" | "\n" },
): SanitizedChapterResult {
  const profile = PLATFORM_BUNDLE_PROFILES[profileId]
  const firstLineIndent = overrides?.firstLineIndent ?? profile.firstLineIndent
  const eol = overrides?.eol ?? profile.eol

  let text = body.replace(/\r\n?/g, "\n")
  let frontmatterCount = 0
  let htmlCommentCount = 0
  let wikilinkCount = 0
  let markdownCount = 0
  let zeroWidthCount = 0

  if (FRONTMATTER_RE.test(text)) {
    frontmatterCount = 1
    text = text.replace(FRONTMATTER_RE, "")
  }

  if (profile.stripHtmlComments) {
    const closedComments = countMatches(text, HTML_COMMENT_RE)
    if (closedComments > 0) text = text.replace(HTML_COMMENT_RE, "")
    const unclosedComments = countMatches(text, UNCLOSED_HTML_COMMENT_RE)
    if (unclosedComments > 0) text = text.replace(UNCLOSED_HTML_COMMENT_RE, "")
    htmlCommentCount = closedComments + unclosedComments
  }

  if (profile.stripWikilinks) {
    wikilinkCount = countMatches(text, WIKILINK_RE)
    if (wikilinkCount > 0) {
      text = text.replace(
        WIKILINK_RE,
        (_m, embedPrefix: string, target: string, alias?: string) => {
          // 嵌入图/嵌入笔记 `![[img.png]]` 直接清零，绝不残留 `!` 或文件名
          if (embedPrefix === "!") return ""
          if (alias && alias.trim().length > 0) return alias.trim()
          const base = target.split("#")[0]?.trim()
          return base && base.length > 0 ? base : target.trim()
        },
      )
    }
  }

  const zwMatches = countMatches(text, ZERO_WIDTH_RE) + countMatches(text, CONTROL_CHAR_RE)
  if (zwMatches > 0) {
    zeroWidthCount = zwMatches
    text = text.replace(ZERO_WIDTH_RE, "").replace(CONTROL_CHAR_RE, "")
  }

  if (profile.stripMarkdown) {
    const mdPatterns: ReadonlyArray<{ re: RegExp; repl: string }> = [
      { re: FENCE_LINE_RE, repl: "" },
      { re: HR_LINE_RE, repl: "" },
      { re: BLOCKQUOTE_RE, repl: "" },
      { re: ATX_HEADING_RE, repl: "" },
      { re: LIST_BULLET_RE, repl: "" },
      { re: MD_IMAGE_RE, repl: "$1" },
      { re: MD_LINK_RE, repl: "$1" },
      { re: MD_INLINE_CODE_RE, repl: "$1" },
      { re: MD_BOLD_ITALIC_RE, repl: "$1" },
      { re: MD_BOLD_STAR_RE, repl: "$1" },
      { re: MD_BOLD_ITALIC_UNDER_RE, repl: "$1" },
      { re: MD_BOLD_UNDER_RE, repl: "$1" },
      { re: MD_STRIKE_RE, repl: "$1" },
      { re: MD_ITALIC_STAR_RE, repl: "$1" },
    ]
    for (const step of mdPatterns) {
      const hits = countMatches(text, step.re)
      if (hits > 0) {
        markdownCount += hits
        text = text.replace(step.re, step.repl)
      }
    }
  }

  const paragraphs = text
    .split(/\n+/)
    .map((line) => line.replace(/^[ \t\u3000]+/, "").trimEnd())
    .filter((line) => line.length > 0)
    .map((line) => (firstLineIndent ? `\u3000\u3000${line}` : line))

  const artifacts: PlatformArtifactCount[] = []
  if (frontmatterCount > 0) artifacts.push({ kind: "frontmatter", count: frontmatterCount })
  if (htmlCommentCount > 0) artifacts.push({ kind: "html_comment", count: htmlCommentCount })
  if (wikilinkCount > 0) artifacts.push({ kind: "wikilink", count: wikilinkCount })
  if (markdownCount > 0) artifacts.push({ kind: "markdown", count: markdownCount })
  if (zeroWidthCount > 0) artifacts.push({ kind: "zero_width", count: zeroWidthCount })

  const totalRemoved =
    frontmatterCount + htmlCommentCount + wikilinkCount + markdownCount + zeroWidthCount

  return {
    cleaned: paragraphs.join(`${eol}${eol}`),
    artifacts,
    totalRemoved,
  }
}

/**
 * 纯函数：计算存稿跑道可维持更新天数与预警级别。
 */
function computeBufferRunwayDays(input: BufferRunwayInput): BufferRunwayStatus {
  const bufferedChapters = Number.isFinite(input.bufferedChapters)
    ? Math.max(0, Math.floor(input.bufferedChapters))
    : 0
  const dailyReleaseChapters =
    Number.isFinite(input.dailyReleaseChapters) && input.dailyReleaseChapters > 0
      ? Math.max(1, Math.floor(input.dailyReleaseChapters))
      : 1
  const criticalThresholdDays =
    Number.isFinite(input.criticalThresholdDays) && (input.criticalThresholdDays ?? 0) >= 1
      ? Math.floor(input.criticalThresholdDays as number)
      : 3
  const warningThresholdDays = Math.max(
    criticalThresholdDays,
    Number.isFinite(input.warningThresholdDays) && (input.warningThresholdDays ?? 0) >= 1
      ? Math.floor(input.warningThresholdDays as number)
      : 7,
  )

  const runwayDays = Math.floor((bufferedChapters / dailyReleaseChapters) * 10) / 10
  const wholeDays = Math.floor(bufferedChapters / dailyReleaseChapters)
  const level: BufferRunwayLevel =
    bufferedChapters === 0 || runwayDays < criticalThresholdDays
      ? "critical"
      : runwayDays < warningThresholdDays
        ? "warning"
        : "healthy"
  const shortfallChapters = Math.max(
    0,
    Math.ceil(warningThresholdDays * dailyReleaseChapters) - bufferedChapters,
  )

  return {
    bufferedChapters,
    dailyReleaseChapters,
    runwayDays,
    wholeDays,
    warningThresholdDays,
    criticalThresholdDays,
    level,
    shortfallChapters,
  }
}

/**
 * 纯函数：生成确定性 `publish-manifest.json` 数据结构（含各卷 SHA-256 与整包 SHA-256）。
 */
export function buildPublishManifest(input: PublishManifestInput): PublishManifest {
  const profile = PLATFORM_BUNDLE_PROFILES[input.profileId]
  const volumeEntries: PublishManifestVolumeEntry[] = input.volumes.map((vol) => ({
    volumeIndex: vol.volumeIndex,
    title: vol.title,
    fileName: vol.fileName,
    startChapter: vol.startChapter,
    endChapter: vol.endChapter,
    chapterCount: vol.chapterCount,
    wordCount: vol.wordCount,
    byteLength: vol.byteLength,
    sha256: vol.sha256,
  }))

  const digestSeed = volumeEntries
    .map((v) => `${v.volumeIndex}:${v.fileName}:${v.sha256}`)
    .join("\n")
  const bundleSha256 = sha256HexSync(`${profile.id}\n${digestSeed}`)

  return {
    schemaVersion: "1.0",
    profileId: profile.id,
    profileName: profile.fallbackName,
    bookTitle: input.bookTitle?.trim() || "未命名书稿",
    author: input.author?.trim() || "",
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    chapterCount: input.numberingAudit.totalChapters,
    totalWords: volumeEntries.reduce((sum, v) => sum + v.wordCount, 0),
    numberingContiguous: input.numberingAudit.isContiguous,
    missingChapters: [...input.numberingAudit.missingNumbers],
    duplicateChapters: [...input.numberingAudit.duplicateNumbers],
    artifactsCleanedCount: input.artifactSummary.totalRemoved,
    volumes: volumeEntries,
    bundleSha256,
  }
}

function auditChapterNumbering(
  chapters: readonly PlatformBundleChapterInput[],
): ChapterNumberingAudit {
  const seen = new Map<number, number>()
  const unnumberedTitles: string[] = []
  for (const ch of chapters) {
    if (
      typeof ch.chapterNumber === "number" &&
      Number.isFinite(ch.chapterNumber) &&
      ch.chapterNumber >= 1
    ) {
      const n = Math.floor(ch.chapterNumber)
      seen.set(n, (seen.get(n) ?? 0) + 1)
    } else {
      unnumberedTitles.push(ch.title)
    }
  }

  const uniqueNums = [...seen.keys()].sort((a, b) => a - b)
  const duplicateNumbers = uniqueNums.filter((n) => (seen.get(n) ?? 0) > 1)
  const startsAt = uniqueNums.length > 0 ? uniqueNums[0] : null
  const endsAt = uniqueNums.length > 0 ? uniqueNums[uniqueNums.length - 1] : null
  const missingNumbers: number[] = []
  if (startsAt !== null && endsAt !== null) {
    for (let n = startsAt; n <= endsAt; n += 1) {
      if (!seen.has(n)) missingNumbers.push(n)
    }
  }

  return {
    totalChapters: chapters.length,
    startsAt,
    endsAt,
    missingNumbers,
    duplicateNumbers,
    unnumberedTitles,
    isContiguous:
      missingNumbers.length === 0 &&
      duplicateNumbers.length === 0 &&
      unnumberedTitles.length === 0,
  }
}

function groupChaptersIntoVolumes<T extends { chapterNumber: number | null; volumeTitle?: string }>(
  chapters: readonly T[],
  maxPerVolume: number,
): Array<{ title: string; items: T[] }> {
  if (chapters.length === 0) return []
  const chunkSize = Math.max(1, Math.floor(maxPerVolume))
  const hasExplicitVolumes = chapters.some((ch) => Boolean(ch.volumeTitle?.trim()))
  if (hasExplicitVolumes) {
    const rawGroups: Array<{ title: string; items: T[] }> = []
    for (const ch of chapters) {
      const volTitle = ch.volumeTitle?.trim() || "未分卷"
      const last = rawGroups[rawGroups.length - 1]
      if (last && last.title === volTitle) {
        last.items.push(ch)
      } else {
        rawGroups.push({ title: volTitle, items: [ch] })
      }
    }
    const boundedGroups: Array<{ title: string; items: T[] }> = []
    for (const group of rawGroups) {
      if (group.items.length <= chunkSize) {
        boundedGroups.push(group)
      } else {
        const partCount = Math.ceil(group.items.length / chunkSize)
        for (let i = 0; i < group.items.length; i += chunkSize) {
          const partIndex = Math.floor(i / chunkSize) + 1
          boundedGroups.push({
            title: `${group.title} (${partIndex}/${partCount})`,
            items: group.items.slice(i, i + chunkSize),
          })
        }
      }
    }
    return boundedGroups
  }

  const groups: Array<{ title: string; items: T[] }> = []
  for (let i = 0; i < chapters.length; i += chunkSize) {
    const volIndex = Math.floor(i / chunkSize) + 1
    groups.push({
      title: `第 ${volIndex} 卷`,
      items: chapters.slice(i, i + chunkSize),
    })
  }
  return groups
}

/**
 * 纯函数：生成完整的多平台分卷打包计划（章号体检 + 污符号清零 + 分卷 SHA-256 + 存稿跑道 + publish-manifest）。
 */
export function buildPlatformBundlePlan(input: PlatformBundlePlanInput): PlatformBundlePlan {
  const profile = PLATFORM_BUNDLE_PROFILES[input.profileId]
  const includeDrafts = input.includeDrafts ?? false

  const skippedDraftCount = includeDrafts
    ? 0
    : input.chapters.filter((ch) => ch.isFinal === false).length
  const eligible = input.chapters
    .filter((ch) => includeDrafts || ch.isFinal !== false)
    .map((ch, idx) => ({
      ...ch,
      originalIndex: idx,
      sortNum:
        typeof ch.chapterNumber === "number" && Number.isFinite(ch.chapterNumber)
          ? Math.floor(ch.chapterNumber)
          : Number.POSITIVE_INFINITY,
    }))
    .sort((a, b) => (a.sortNum !== b.sortNum ? a.sortNum - b.sortNum : a.originalIndex - b.originalIndex))

  const numberingAudit = auditChapterNumbering(eligible)

  let frontmatter = 0
  let htmlComment = 0
  let wikilink = 0
  let markdown = 0
  let zeroWidth = 0

  const sanitizedChapters = eligible.map((ch) => {
    const sanitized = sanitizePlatformChapterBody(ch.body, profile.id)
    for (const hit of sanitized.artifacts) {
      if (hit.kind === "frontmatter") frontmatter += hit.count
      else if (hit.kind === "html_comment") htmlComment += hit.count
      else if (hit.kind === "wikilink") wikilink += hit.count
      else if (hit.kind === "markdown") markdown += hit.count
      else if (hit.kind === "zero_width") zeroWidth += hit.count
    }
    const displayTitle =
      ch.isFinal === false && !ch.title.startsWith("【草稿】") ? `【草稿】${ch.title}` : ch.title
    const block =
      sanitized.cleaned.length > 0
        ? `${displayTitle}${profile.eol}${profile.eol}${sanitized.cleaned}`
        : displayTitle
    return {
      chapterNumber: ch.chapterNumber,
      volumeTitle: ch.volumeTitle,
      wordCount: countVisibleChars(sanitized.cleaned),
      block,
    }
  })

  const artifactSummary: PlatformArtifactSummary = {
    frontmatter,
    htmlComment,
    wikilink,
    markdown,
    zeroWidth,
    totalRemoved: frontmatter + htmlComment + wikilink + markdown + zeroWidth,
  }

  const maxPerVol =
    typeof input.chaptersPerVolume === "number" &&
    Number.isFinite(input.chaptersPerVolume) &&
    input.chaptersPerVolume >= 1
      ? Math.floor(input.chaptersPerVolume)
      : profile.maxChaptersPerVolume
  const grouped = groupChaptersIntoVolumes(sanitizedChapters, maxPerVol)

  const volumes: PlatformBundleVolume[] = grouped.map((group, idx) => {
    const volumeIndex = idx + 1
    const nums = group.items
      .map((item) => item.chapterNumber)
      .filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 1)
    const startChapter = nums.length > 0 ? Math.min(...nums) : null
    const endChapter = nums.length > 0 ? Math.max(...nums) : null
    const joined = group.items.map((item) => item.block).join(`${profile.eol}${profile.eol}${profile.eol}`)
    const content = `${profile.includeBom ? "\uFEFF" : ""}${joined}${profile.eol}`
    const volTag = String(volumeIndex).padStart(2, "0")
    const fileName =
      startChapter !== null && endChapter !== null
        ? `${profile.id}-vol${volTag}-ch${padChapterNumber(startChapter)}-ch${padChapterNumber(endChapter)}.txt`
        : `${profile.id}-vol${volTag}.txt`
    return {
      volumeIndex,
      title: group.title,
      fileName,
      startChapter,
      endChapter,
      chapterCount: group.items.length,
      wordCount: group.items.reduce((sum, item) => sum + item.wordCount, 0),
      byteLength: utf8ByteLength(content),
      sha256: sha256HexSync(content),
      content,
    }
  })

  let bufferedChapters: number
  if (typeof input.bufferedChapterCount === "number" && Number.isFinite(input.bufferedChapterCount)) {
    bufferedChapters = Math.max(0, Math.floor(input.bufferedChapterCount))
  } else if (typeof input.publishedChapterCount === "number" && Number.isFinite(input.publishedChapterCount)) {
    bufferedChapters = Math.max(0, eligible.length - Math.max(0, Math.floor(input.publishedChapterCount)))
  } else if (eligible.some((ch) => ch.isPublished !== undefined)) {
    bufferedChapters = eligible.filter((ch) => ch.isPublished !== true).length
  } else {
    bufferedChapters = eligible.length
  }

  const bufferRunway = computeBufferRunwayDays({
    bufferedChapters,
    dailyReleaseChapters: input.dailyReleaseChapters ?? profile.defaultDailyReleaseChapters,
    warningThresholdDays: input.warningThresholdDays ?? profile.defaultRunwayAlertDays,
    criticalThresholdDays: input.criticalThresholdDays,
  })

  const manifest = buildPublishManifest({
    profileId: profile.id,
    bookTitle: input.bookTitle,
    author: input.author,
    generatedAt: input.generatedAt,
    numberingAudit,
    artifactSummary,
    volumes,
  })

  return {
    profile,
    chapterCount: eligible.length,
    skippedDraftCount,
    totalWords: manifest.totalWords,
    numberingAudit,
    artifactSummary,
    volumes,
    bufferRunway,
    manifest,
  }
}
