import { readFile, listDirectory } from "@/commands/fs"
import { streamChatManaged } from "@/lib/llm-stream"
import type { LlmConfig } from "@/stores/wiki-store"
import { logger, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import { getFileName, getRelativePath, normalizePath } from "@/lib/path-utils"
import { buildLanguageDirective } from "@/lib/output-language"
import { getActivityStorePort, getOptionalWikiState } from "@/lib/novel/host-port"
import { buildContextPack, contextPackToPrompt } from "@/lib/novel/context"
import i18n from "@/i18n"

export interface LintResult {
  type: "orphan" | "broken-link" | "no-outlinks" | "semantic"
  severity: "warning" | "info"
  page: string
  detail: string
  affectedPages?: string[]
}

export interface SemanticLintOptions {
  chapterContent?: string
  chapterNumber?: number
}

function flattenMdFiles(nodes: FileNode[]): FileNode[] {
  const files: FileNode[] = []
  for (const node of nodes) {
    if (node.is_dir && node.children) {
      files.push(...flattenMdFiles(node.children))
    } else if (!node.is_dir && node.name.endsWith(".md")) {
      files.push(node)
    }
  }
  return files
}

function extractWikilinks(content: string): string[] {
  const links: string[] = []
  const regex = /\[\[([^\]|]+?)(?:\|[^\]]+?)?\]\]/g
  let match: RegExpExecArray | null
  while ((match = regex.exec(content)) !== null) {
    links.push(match[1].trim())
  }
  return links
}

function relativeToSlug(relativePath: string): string {
  return relativePath.replace(/\.md$/, "")
}

function buildSlugMap(
  wikiFiles: FileNode[],
  wikiRoot: string,
): Map<string, string> {
  const map = new Map<string, string>()
  for (const f of wikiFiles) {
    const rel = getRelativePath(f.path, wikiRoot).replace(/\.md$/, "")
    map.set(rel.toLowerCase(), f.path)
    map.set(f.name.replace(/\.md$/, "").toLowerCase(), f.path)
  }
  return map
}

export async function runStructuralLint(projectPath: string): Promise<LintResult[]> {
  const wikiRoot = `${normalizePath(projectPath)}/wiki`
  let tree: FileNode[]
  try {
    tree = await listDirectory(wikiRoot)
  } catch (err) {
    logger.warn("lint", "failed to list wiki directory for structural lint", {
      wikiRoot,
      error: toErrorMessage(err),
    })
    return []
  }

  const wikiFiles = flattenMdFiles(tree)
  const contentFiles = wikiFiles.filter(
    (f) => f.name !== "index.md" && f.name !== "log.md"
  )

  const slugMap = buildSlugMap(contentFiles, wikiRoot)

  type PageData = { path: string; slug: string; content: string; outlinks: string[] }
  const pages: PageData[] = []

  // PAT-IM1: 独立项并行 IPC —— 并发 readFile（Promise.all 保序回填），再按原序串行解析/push，顺序与容错语义不变。
  const lintContents = await Promise.all(
    contentFiles.map((f) => readFile(f.path).then(
      (content) => ({ ok: true as const, content }),
      (err) => {
        logger.warn("lint", "failed to read wiki page during structural lint, skipping", {
          path: f.path,
          error: toErrorMessage(err),
        })
        return { ok: false as const, content: "" }
      },
    )),
  )
  for (let lintIndex = 0; lintIndex < contentFiles.length; lintIndex += 1) {
    const f = contentFiles[lintIndex]
    const read = lintContents[lintIndex]
    if (!read.ok) {
      continue
    }
    try {
      const content = read.content
      const slug = relativeToSlug(getRelativePath(f.path, wikiRoot))
      const outlinks = extractWikilinks(content)
      pages.push({ path: f.path, slug, content, outlinks })
    } catch {
      /* v8 ignore next -- 台账 lint.ts L104/L370：第二道防线。读盘失败已在同函数上方由 `!read.ok` 处理并 continue，进入 try 体后只剩 extractWikilinks / getRelativePath / slice 这类对字符串不会抛的操作 */
      logger.warn("lint", "lint: 读取wiki页面失败跳过（吞错已标记）")
    }
  }

  const inboundCounts = new Map<string, number>()
  for (const p of pages) {
    for (const link of p.outlinks) {
      const lookup = link.toLowerCase()
      const target = slugMap.has(lookup)
        ? relativeToSlug(getRelativePath(slugMap.get(lookup)!, wikiRoot)).toLowerCase()
        : lookup
      inboundCounts.set(target, (inboundCounts.get(target) ?? 0) + 1)
    }
  }

  const results: LintResult[] = []

  for (const p of pages) {
    const shortName = getRelativePath(p.path, wikiRoot)
    const inbound = inboundCounts.get(p.slug.toLowerCase()) ?? 0
    if (inbound === 0) {
      results.push({
        type: "orphan",
        severity: "info",
        page: shortName,
        detail: i18n.t("lint.details.orphan"),
      })
    }

    if (p.outlinks.length === 0) {
      results.push({
        type: "no-outlinks",
        severity: "info",
        page: shortName,
        detail: i18n.t("lint.details.noOutlinks"),
      })
    }

    for (const link of p.outlinks) {
      const lookup = link.toLowerCase()
      const basename = getFileName(link).replace(/\.md$/, "").toLowerCase()
      const exists = slugMap.has(lookup) || slugMap.has(basename)
      if (!exists) {
        results.push({
          type: "broken-link",
          severity: "warning",
          page: shortName,
          detail: i18n.t("lint.details.brokenLink", { link }),
        })
      }
    }
  }

  return results
}

// Hardened LINT block opener: anchored to line start (multiline ^) so a
// marker inside a heading (`# ---LINT: ...`), inline prose, or a list item
// no longer registers. Header separators are horizontal-only (`[ \t]*`,
// never bare `\s*`) so type/severity/title cannot smuggle a newline — a
// header split across two lines is malformed and ignored. Header fields
// keep their original single-line classes (`[^\n...]`, no `s` flag). Body
// keeps the original lazy match up to the nearest END marker. Fenced code
// (```/~~~) is stripped before matching (stripFencedCodeSegments) so
// markers quoted inside code fences are never parsed.
const LINT_BLOCK_REGEX =
  /^---LINT:[ \t]*([^\n|]+?)[ \t]*\|[ \t]*([^\n|]+?)[ \t]*\|[ \t]*([^\n-]+?)[ \t]*---\n([\s\S]*?)---END LINT---/gm

// Fence delimiters per CommonMark (triple+ backticks or tildes). Leading
// indentation ≤ 3 spaces is still a fence; 4+ spaces does not open one.
// Mirrors ingest.ts FENCE_LINE so both block parsers share fence semantics.
const LINT_FENCE_LINE = /^\s{0,3}(```+|~~~+)/

/**
 * Blank out closed fenced-code regions before LINT block-marker parsing
 * (same contract as ingest.ts stripFencedCodeSegments). Exported for tests.
 */
function stripFencedCodeSegments(text: string): string {
  const lines = text.split("\n")
  const out = [...lines]
  let openIdx: number | null = null
  let fenceChar = ""
  let fenceLen = 0
  for (let i = 0; i < lines.length; i++) {
    const fenceMatch = LINT_FENCE_LINE.exec(lines[i])
    if (!fenceMatch) continue
    const run = fenceMatch[1]
    const char = run[0]
    const len = run.length
    if (openIdx === null) {
      openIdx = i
      fenceChar = char
      fenceLen = len
    } else if (char === fenceChar && len >= fenceLen) {
      for (let j = openIdx; j <= i; j++) out[j] = ""
      openIdx = null
      fenceChar = ""
      fenceLen = 0
    }
  }
  return out.join("\n")
}

/**
 * Pure LINT block parser extracted from runSemanticLint (behavior
 * unchanged): parse raw LLM output into semantic lint results.
 * Exported for tests; runSemanticLint delegates to it.
 */
export function parseLintBlocks(raw: string): LintResult[] {
  const results: LintResult[] = []
  const matches = stripFencedCodeSegments(raw).matchAll(LINT_BLOCK_REGEX)

  for (const match of matches) {
    const rawType = match[1].trim().toLowerCase()
    const severity = match[2].trim().toLowerCase()
    const title = match[3].trim()
    const body = match[4].trim()
    void rawType

    const pagesMatch = body.match(/^PAGES:\s*(.+)$/m)
    const affectedPages = pagesMatch
      ? pagesMatch[1].split(",").map((p) => p.trim())
      : undefined

    const detail = body.replace(/^PAGES:.*$/m, "").trim()

    results.push({
      type: "semantic",
      severity: (severity === "warning" ? "warning" : "info") as LintResult["severity"],
      page: title,
      detail: `[${rawType}] ${detail}`,
      affectedPages,
    })
  }

  return results
}

function buildSemanticWikiPrompt(summaries: string[]): string {
  const summarySample = summaries.join("\n").slice(0, 2000)

  return [
    "You are a wiki quality analyst. Review the following wiki page summaries and identify issues.",
    "",
    buildLanguageDirective(summarySample),
    "",
    "For each issue, output exactly this format:",
    "",
    "---LINT: type | severity | Short title---",
    "Description of the issue.",
    "PAGES: page1.md, page2.md",
    "---END LINT---",
    "",
    "Types:",
    "- contradiction: two or more pages make conflicting claims",
    "- stale: information that appears outdated or superseded",
    "- missing-page: an important concept is heavily referenced but has no dedicated page",
    "- suggestion: a question or source worth adding to the wiki",
    "",
    "Severities:",
    "- warning: should be addressed",
    "- info: nice to have",
    "",
    "Only report genuine issues. Do not invent problems. Output ONLY the ---LINT--- blocks, no other text.",
    "",
    "## Wiki Pages",
    "",
    summaries.join("\n\n"),
  ].join("\n")
}

async function buildSemanticNovelPrompt(
  projectPath: string,
  chapterContent: string,
  chapterNumber?: number,
  /** P2-IMP-07: hardInject 渲染门穿参（缺省 undefined → flag 默认 false，零行为变化）。 */
  hardInjectEnabled?: boolean,
): Promise<string> {
  const contextPack = await buildContextPack(
    projectPath,
    `检查第${chapterNumber || "?"}章`,
    chapterNumber,
  )

  return [
    "你是一个小说连贯性检查编辑。请根据小说上下文包检查本章是否存在连贯性和执行偏差问题。",
    "",
    contextPackToPrompt(contextPack, undefined, { hardInjectEnabled }),
    "",
    "请重点检查：",
    "1. 本章必须完成：是否已完成，若未完成请指出缺失推进。",
    "2. 本章避免违背：是否存在违背设定、时间线、人设、认知状态的问题。",
    "3. 下一章推进建议：是否被完全忽略、反向推进，或缺少必要承接。",
    "4. 若正文出现与上下文包冲突的信息，也要报告。",
    "",
    buildLanguageDirective(chapterContent),
    "",
    "输出格式必须严格为：",
    "---LINT: type | severity | Short title---",
    "Description of the issue.",
    "PAGES: 当前章节",
    "---END LINT---",
    "",
    "Types:",
    "- contradiction: 与大纲、设定、人物状态、认知状态冲突",
    "- stale: 沿用了已过期或已被后文修正的信息",
    "- suggestion: 建议补足承接、回收伏笔、强化章节目标推进",
    "",
    "Severities:",
    "- warning: 应当修正",
    "- info: 建议优化",
    "",
    "章节正文：",
    chapterContent.slice(0, 8000),
  ].join("\n")
}

export async function runSemanticLint(
  projectPath: string,
  llmConfig: LlmConfig,
  options: SemanticLintOptions = {},
): Promise<LintResult[]> {
  const pp = normalizePath(projectPath)
  const activity = getActivityStorePort().getState()
  const activityId = activity.addItem({
    type: "lint",
    title: "语义连贯性检查",
    status: "running",
    detail: "正在读取资料页...",
    filesWritten: [],
  })

  const wikiRoot = `${pp}/wiki`
  let tree: FileNode[]
  try {
    tree = await listDirectory(wikiRoot)
  } catch (err) {
    logger.warn("lint", "failed to list wiki directory for semantic lint", {
      wikiRoot,
      error: toErrorMessage(err),
    })
    activity.updateItem(activityId, { status: "error", detail: "读取资料目录失败。" })
    return []
  }

  const wikiFiles = flattenMdFiles(tree).filter(
    (f) => f.name !== "log.md"
  )

  const summaries: string[] = []
  // PAT-IM1: 独立项并行 IPC —— 并发 readFile（Promise.all 保序回填），再按原序串行组装 summaries，空跳过语义不变。
  const summaryContents = await Promise.all(
    wikiFiles.map((f) => readFile(f.path).then(
      (content) => ({ ok: true as const, content }),
      (err) => {
        logger.warn("lint", "failed to read wiki page during semantic lint, skipping", {
          path: f.path,
          error: toErrorMessage(err),
        })
        return { ok: false as const, content: "" }
      },
    )),
  )
  for (let summaryIndex = 0; summaryIndex < wikiFiles.length; summaryIndex += 1) {
    const f = wikiFiles[summaryIndex]
    const read = summaryContents[summaryIndex]
    if (!read.ok) {
      continue
    }
    try {
      const content = read.content
      const preview = content.slice(0, 500) + (content.length > 500 ? "..." : "")
      const shortPath = getRelativePath(f.path, wikiRoot)
      summaries.push(`### ${shortPath}\n${preview}`)
    } catch {
      /* v8 ignore next -- 台账 lint.ts L104/L370：第二道防线。读盘失败已在同函数上方由 `!read.ok` 处理并 continue，进入 try 体后只剩 extractWikilinks / getRelativePath / slice 这类对字符串不会抛的操作 */
      logger.warn("lint", "lint: 读取wiki页面失败跳过（吞错已标记）")
    }
  }

  if (summaries.length === 0) {
    activity.updateItem(activityId, { status: "done", detail: "没有可检查的资料页。" })
    return []
  }

  activity.updateItem(activityId, { detail: "正在进行语义分析..." })

  const wikiState = getOptionalWikiState()
  const novelMode = wikiState?.novelMode ?? false
  // P2-IMP-07: hardInject 渲染门穿参（flag 默认 false → 缺省即关，零行为变化）。
  const hardInjectEnabled =
    wikiState?.novelConfig.hardInjectEnabled ?? wikiState?.novelConfig.retrieval?.hardInjectEnabled
  const prompt = novelMode && options.chapterContent?.trim()
    ? await buildSemanticNovelPrompt(pp, options.chapterContent, options.chapterNumber, hardInjectEnabled)
    : buildSemanticWikiPrompt(summaries)

  let raw = ""
  let hadError = false

  await streamChatManaged(
    llmConfig,
    [{ role: "user", content: prompt }],
    {
      onToken: (token) => { raw += token },
      onDone: () => {},
      onError: (err) => {
        hadError = true
        // F-16 (CWE-532 / PAT-DC1-MSG-UI): err.message from the LLM transport may
        // carry provider endpoint URL / auth header — strip before surfacing in
        // the user-visible Activity panel. ISS-20260709-050: 控制台同样只记 safe。
        // (Twin of ingest.ts:553/613 analysis/generation activity sites.)
        const raw = toErrorMessage(err)
        const safe = raw.replace(/https?:\/\/[^\s"']+/g, "[url]").replace(/(Bearer|Authorization|api[-_]?key)\s*[:=]?\s*[^\s"']+/gi, "[redacted]")
        console.error("[Novel Lint] LLM stream error:", safe)
        activity.updateItem(activityId, {
          status: "error",
          detail: `LLM error: ${safe}`,
        })
      },
    },
    undefined,
    undefined,
    { source: "WikiLint" },
  )

  if (hadError) return []

  const results = parseLintBlocks(raw)

  activity.updateItem(activityId, {
    status: "done",
    detail: `发现 ${results.length} 个语义问题。`,
  })

  return results
}
