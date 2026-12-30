/**
 * openkb-linter.ts — MOD-17 零向量确定性 5 维设定百科 Linter
 *
 * 5 大检查维度（纯确定性，零向量 / 零 LLM）：
 *  1. broken_wikilink        — 断链的 [[wikilink]] 目标
 *  2. orphan_entry           — 零入链且零出链的孤立设定条目
 *  3. missing_frontmatter    — 缺失必需 frontmatter 字段（type / title / updated）
 *  4. alias_collision        — 跨条目名称/别名碰撞
 *  5. contradictory_metadata — 矛盾或陈旧的状态/时间线元数据
 */

import { listDirectory, readFile } from "@/commands/fs"
import { parseFrontmatter, type FrontmatterValue } from "@/lib/frontmatter"
import { getFileName, normalizePath } from "@/lib/path-utils"
import { isFileNotFoundError, logger, todayStamp, toErrorMessage } from "@/lib/utils"
import type { FileNode } from "@/types/wiki"
import type { CanonConflictResolution } from "./canon-pre-write-gate"

export interface OpenKbWikiPageInput {
  path: string
  content: string
}

export interface OpenKbUnreadablePage {
  path: string
  error: string
}

export type OpenKbLintDimension =
  | "broken_wikilink"
  | "orphan_entry"
  | "missing_frontmatter"
  | "alias_collision"
  | "contradictory_metadata"
  | "read_error"

export type OpenKbLintSeverity = "error" | "warn"

export interface OpenKbLintIssue {
  dimension: OpenKbLintDimension
  severity: OpenKbLintSeverity
  path: string
  /** 精确文件路径（与 path 对齐，供 Doctor 明细展示，#196.13）。 */
  file?: string
  /** 精确 1-based 行号（断链等可定位问题携带，#196.13）。 */
  line?: number
  message: string
  target?: string
  relatedPaths?: string[]
  /** W1-6 additive：命中已确认冲突解释型裁决时透传，供审阅与上下文旁路消费。 */
  resolution?: CanonConflictResolution
}

export interface OpenKbLintOptions {
  requiredFrontmatterFields?: readonly string[]
  exemptOrphanFileNames?: readonly string[]
  /** 仅作入链引用统计的外部页面（如章节正文），本身不纳入设定校验 */
  inboundSourcePages?: readonly OpenKbWikiPageInput[]
  /** 读取失败的 wiki 文件清单：计入 read_error 并保留目标占位，避免误报 broken_wikilink */
  unreadablePages?: readonly OpenKbUnreadablePage[]
  today?: string
  /** 状态为 draft/wip/pending 时超过该天数判为陈旧（默认 180） */
  staleDays?: number
  /** W1-6 additive：已确认冲突解释型裁决列表，对命中的 contradictory_metadata 附挂解释并降级为 warn。 */
  conflictResolutions?: readonly CanonConflictResolution[]
}

export interface OpenKbLintReport {
  scannedPages: number
  issueCount: number
  errorCount: number
  warnCount: number
  byDimension: Record<OpenKbLintDimension, number>
  issues: OpenKbLintIssue[]
  unreadablePaths?: string[]
}

interface ExtractedWikilinkRef {
  target: string
  line: number
}

interface ParsedWikiEntryCore {
  path: string
  fileName: string
  slug: string
  typeVal: string
  frontmatter: Record<string, FrontmatterValue> | null
  title: string
  aliases: string[]
  related: string[]
  wikilinks: string[]
  wikilinkRefs: ExtractedWikilinkRef[]
}

interface ParsedWikiEntry {
  path: string
  slug: string
  isIndex: boolean
  frontmatter: Record<string, FrontmatterValue> | null
  title: string
  aliases: string[]
  related: string[]
  wikilinks: string[]
  wikilinkRefs: ExtractedWikilinkRef[]
}

interface CachedOpenKbFileEntry {
  mtimeMs: number
  relPath: string
  core: ParsedWikiEntryCore
}

const DEFAULT_REQUIRED_FIELDS = ["type", "title", "updated"] as const
const DEFAULT_EXEMPT_INDEX_NAMES = new Set(["index.md", "readme.md"])
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const OPENKB_READ_CONCURRENCY = 16
const MAX_OPENKB_FILE_CACHE_ENTRIES = 2000

const openKbFileCache = new Map<string, CachedOpenKbFileEntry>()

/** 清空 OpenKB Linter 单文件 `(path, mtimeMs)` 解析缓存。 */
export function clearOpenKbLinterCache(): void {
  openKbFileCache.clear()
}

function getCachedOpenKbFile(absKey: string, mtimeMs: number, relPath: string): ParsedWikiEntryCore | null {
  const cached = openKbFileCache.get(absKey)
  if (!cached || cached.mtimeMs !== mtimeMs || cached.relPath !== relPath) return null
  // LRU 刷新
  openKbFileCache.delete(absKey)
  openKbFileCache.set(absKey, cached)
  return cached.core
}

function setCachedOpenKbFile(absKey: string, mtimeMs: number, relPath: string, core: ParsedWikiEntryCore): void {
  openKbFileCache.delete(absKey)
  openKbFileCache.set(absKey, { mtimeMs, relPath, core })
  if (openKbFileCache.size > MAX_OPENKB_FILE_CACHE_ENTRIES) {
    const oldestKey = openKbFileCache.keys().next().value
    if (oldestKey !== undefined) openKbFileCache.delete(oldestKey)
  }
}

function normalizeLookupKey(raw: string): string {
  return raw
    .trim()
    .replace(/\.md$/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase()
}

function normalizeCollisionKey(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[\s·・\-_—–.,，。:：()\[\]【】「」『』]/g, "")
}

function scalarField(fm: Record<string, FrontmatterValue> | null, key: string): string {
  if (!fm) return ""
  const val = fm[key]
  if (typeof val === "string") return val.trim()
  if (Array.isArray(val) && val.length > 0) return String(val[0] ?? "").trim()
  return ""
}

function listField(fm: Record<string, FrontmatterValue> | null, key: string): string[] {
  if (!fm) return []
  const val = fm[key]
  if (Array.isArray(val)) return val.map((x) => String(x).trim()).filter(Boolean)
  if (typeof val === "string") {
    const trimmed = val.trim()
    if (!trimmed) return []
    return trimmed
      .split(/[,，、]/)
      .map((s) => s.trim())
      .filter(Boolean)
  }
  return []
}

function countNewlinesBefore(text: string, endIndex: number): number {
  let count = 0
  for (let i = 0; i < endIndex && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1
  }
  return count
}

function extractWikilinkRefsFromMarkdown(body: string, bodyStartLine: number): ExtractedWikilinkRef[] {
  // 保留换行符以维持精确 1-based 行号，同时屏蔽代码块与行内代码中的伪 wikilink。
  const masked = body
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/`[^`\n]+`/g, (inline) => inline.replace(/[^\n]/g, " "))
  const refs: ExtractedWikilinkRef[] = []
  for (const m of masked.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const inner = (m[1] ?? "").split("|")[0]?.split("#")[0]?.trim() ?? ""
    if (!inner) continue
    const offset = m.index ?? 0
    refs.push({
      target: inner,
      line: bodyStartLine + countNewlinesBefore(masked, offset),
    })
  }
  return refs
}

function computeBodyStartLine(content: string, body: string): number {
  const prefixLen = Math.max(0, content.length - body.length)
  return 1 + countNewlinesBefore(content, prefixLen)
}

function parseEntryCore(rawPath: string, content: string): ParsedWikiEntryCore {
  const normPath = normalizePath(rawPath)
  const fileName = getFileName(normPath).toLowerCase()
  const slug = fileName.replace(/\.md$/i, "")
  const { frontmatter, body } = parseFrontmatter(content)
  const typeVal = scalarField(frontmatter, "type").toLowerCase()
  const bodyStartLine = computeBodyStartLine(content, body)
  const wikilinkRefs = extractWikilinkRefsFromMarkdown(body, bodyStartLine)
  return {
    path: normPath,
    fileName,
    slug,
    typeVal,
    frontmatter,
    title: scalarField(frontmatter, "title"),
    aliases: listField(frontmatter, "aliases"),
    related: listField(frontmatter, "related"),
    wikilinks: wikilinkRefs.map((ref) => ref.target),
    wikilinkRefs,
  }
}

function materializeEntry(
  core: ParsedWikiEntryCore,
  exemptNames: ReadonlySet<string>,
): ParsedWikiEntry {
  return {
    path: core.path,
    slug: core.slug,
    isIndex: exemptNames.has(core.fileName) || core.typeVal === "index",
    frontmatter: core.frontmatter,
    title: core.title,
    aliases: core.aliases,
    related: core.related,
    wikilinks: core.wikilinks,
    wikilinkRefs: core.wikilinkRefs,
  }
}

function parseEntry(page: OpenKbWikiPageInput, exemptNames: ReadonlySet<string>): ParsedWikiEntry {
  return materializeEntry(parseEntryCore(page.path, page.content), exemptNames)
}

function buildTargetResolutionMap(
  entries: readonly ParsedWikiEntry[],
  unreadablePaths: readonly string[] = [],
): Map<string, Set<string>> {
  const targetMap = new Map<string, Set<string>>()
  const register = (rawKey: string, path: string) => {
    const k = normalizeLookupKey(rawKey)
    if (!k) return
    const set = targetMap.get(k) ?? new Set<string>()
    set.add(path)
    targetMap.set(k, set)
  }

  for (const entry of entries) {
    register(entry.slug, entry.path)
    register(entry.path, entry.path)
    const relNoWiki = entry.path.replace(/^wiki\//i, "")
    register(relNoWiki, entry.path)
    if (entry.title) register(entry.title, entry.path)
    for (const alias of entry.aliases) register(alias, entry.path)
  }
  // 将无法读取的设定页路径/slug 注册为已存在目标，避免指向这些文件的 wikilink 被误报为断链。
  for (const rawPath of unreadablePaths) {
    const normPath = normalizePath(rawPath)
    const slug = getFileName(normPath).toLowerCase().replace(/\.md$/i, "")
    register(slug, normPath)
    register(normPath, normPath)
    register(normPath.replace(/^wiki\//i, ""), normPath)
  }
  return targetMap
}

function parseFiniteNumber(raw: string): number | null {
  if (!raw || !/^-?\d+(?:\.\d+)?$/.test(raw)) return null
  const num = Number(raw)
  return Number.isFinite(num) ? num : null
}

function parseIsoDayMs(raw: string): number | null {
  const m = raw.match(ISO_DATE_RE)
  if (!m) return null
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null
  return dt.getTime()
}

function checkMetadataContradictions(
  entry: ParsedWikiEntry,
  todayStr: string,
  staleDays: number,
  issues: OpenKbLintIssue[],
): void {
  const fm = entry.frontmatter
  if (!fm) return

  const validFrom = parseFiniteNumber(scalarField(fm, "valid_from") || scalarField(fm, "validFrom"))
  const validUntil = parseFiniteNumber(scalarField(fm, "valid_until") || scalarField(fm, "validUntil"))
  if (validFrom !== null && validUntil !== null && validFrom > validUntil) {
    issues.push({
      dimension: "contradictory_metadata",
      severity: "error",
      path: entry.path,
      target: "valid_from/valid_until",
      message: `时间窗倒置：valid_from (${validFrom}) 大于 valid_until (${validUntil})`,
    })
  }

  const startCh = parseFiniteNumber(
    scalarField(fm, "first_appearance") || scalarField(fm, "birth_chapter") || scalarField(fm, "introduced_chapter"),
  )
  const endCh = parseFiniteNumber(
    scalarField(fm, "last_appearance") || scalarField(fm, "death_chapter") || scalarField(fm, "retired_chapter"),
  )
  if (startCh !== null && endCh !== null && startCh > endCh) {
    issues.push({
      dimension: "contradictory_metadata",
      severity: "error",
      path: entry.path,
      target: "timeline",
      message: `时间线矛盾：起始章节 (${startCh}) 晚于结束/退场章节 (${endCh})`,
    })
  }

  const status = scalarField(fm, "status").toLowerCase()
  const isAliveRaw = scalarField(fm, "is_alive").toLowerCase()
  const hasDeathMeta = Boolean(scalarField(fm, "death_chapter") || scalarField(fm, "died_at") || scalarField(fm, "cause_of_death"))

  if ((status === "alive" || status === "active" || status === "存活") && (hasDeathMeta || isAliveRaw === "false")) {
    issues.push({
      dimension: "contradictory_metadata",
      severity: "error",
      path: entry.path,
      target: "status",
      message: `状态矛盾：status="${status}" 与死亡/非存活元数据冲突`,
    })
  }
  if ((status === "dead" || status === "deceased" || status === "已死亡") && isAliveRaw === "true") {
    issues.push({
      dimension: "contradictory_metadata",
      severity: "error",
      path: entry.path,
      target: "status",
      message: `状态矛盾：status="${status}" 与 is_alive=true 冲突`,
    })
  }
  if (status === "superseded" && !scalarField(fm, "superseded_by")) {
    issues.push({
      dimension: "contradictory_metadata",
      severity: "warn",
      path: entry.path,
      target: "superseded_by",
      message: `状态为 superseded 但缺少 superseded_by 指向新条目`,
    })
  }

  const updatedRaw = scalarField(fm, "updated")
  const createdRaw = scalarField(fm, "created")
  const todayMs = parseIsoDayMs(todayStr)
  const updatedMs = updatedRaw ? parseIsoDayMs(updatedRaw) : null
  const createdMs = createdRaw ? parseIsoDayMs(createdRaw) : null

  if (updatedRaw && updatedMs === null) {
    issues.push({
      dimension: "contradictory_metadata",
      severity: "warn",
      path: entry.path,
      target: "updated",
      message: `updated 日期格式无效（期望 YYYY-MM-DD）：${updatedRaw}`,
    })
  }
  if (createdMs !== null && updatedMs !== null && createdMs > updatedMs) {
    issues.push({
      dimension: "contradictory_metadata",
      severity: "warn",
      path: entry.path,
      target: "created/updated",
      message: `时间线矛盾：created (${createdRaw}) 晚于 updated (${updatedRaw})`,
    })
  }
  if (todayMs !== null && updatedMs !== null) {
    if (updatedMs > todayMs) {
      issues.push({
        dimension: "contradictory_metadata",
        severity: "warn",
        path: entry.path,
        target: "updated",
        message: `updated (${updatedRaw}) 晚于当前日期 (${todayStr})`,
      })
    } else if (
      (status === "draft" || status === "wip" || status === "pending" || status === "todo") &&
      (todayMs - updatedMs) / 86_400_000 > staleDays
    ) {
      issues.push({
        dimension: "contradictory_metadata",
        severity: "warn",
        path: entry.path,
        target: "updated",
        message: `陈旧草稿条目：status="${status}" 已超过 ${staleDays} 天未更新 (${updatedRaw})`,
      })
    }
  }
}

function collectLinkGraphAndCheckBroken(
  entries: readonly ParsedWikiEntry[],
  targetMap: ReadonlyMap<string, Set<string>>,
  inboundEntries: readonly ParsedWikiEntry[],
  issues: OpenKbLintIssue[],
): { outboundCount: Map<string, number>; inboundCount: Map<string, number> } {
  const outboundCount = new Map<string, number>()
  const inboundCount = new Map<string, number>()

  for (const entry of entries) {
    for (const linkRef of entry.wikilinkRefs) {
      const rawTarget = linkRef.target
      const resolved = targetMap.get(normalizeLookupKey(rawTarget))
      if (!resolved || resolved.size === 0) {
        issues.push({
          dimension: "broken_wikilink",
          severity: "error",
          path: entry.path,
          file: entry.path,
          line: linkRef.line,
          target: rawTarget,
          message: `断链目标 [[${rawTarget}]] 未匹配到任何设定条目`,
        })
        continue
      }
      for (const dest of resolved) {
        if (dest === entry.path) continue
        outboundCount.set(entry.path, (outboundCount.get(entry.path) ?? 0) + 1)
        inboundCount.set(dest, (inboundCount.get(dest) ?? 0) + 1)
      }
    }
    for (const rel of entry.related) {
      const resolved = targetMap.get(normalizeLookupKey(rel))
      if (!resolved) continue
      for (const dest of resolved) {
        if (dest === entry.path) continue
        outboundCount.set(entry.path, (outboundCount.get(entry.path) ?? 0) + 1)
        inboundCount.set(dest, (inboundCount.get(dest) ?? 0) + 1)
      }
    }
  }

  for (const extEntry of inboundEntries) {
    for (const rawTarget of extEntry.wikilinks) {
      const resolved = targetMap.get(normalizeLookupKey(rawTarget))
      if (!resolved) continue
      for (const dest of resolved) {
        inboundCount.set(dest, (inboundCount.get(dest) ?? 0) + 1)
      }
    }
    for (const rawTarget of extEntry.related) {
      const resolved = targetMap.get(normalizeLookupKey(rawTarget))
      if (!resolved) continue
      for (const dest of resolved) {
        inboundCount.set(dest, (inboundCount.get(dest) ?? 0) + 1)
      }
    }
  }

  return { outboundCount, inboundCount }
}

function checkEntryFrontmatterAndCollisions(
  entry: ParsedWikiEntry,
  requiredFields: readonly string[],
  nameOwners: Map<string, { display: string; paths: Set<string> }>,
  issues: OpenKbLintIssue[],
): void {
  if (!(entry.isIndex && entry.frontmatter === null)) {
    if (entry.frontmatter === null) {
      issues.push({
        dimension: "missing_frontmatter",
        severity: "error",
        path: entry.path,
        target: requiredFields.join(","),
        message: `缺少 YAML frontmatter（必需字段：${requiredFields.join(", ")}）`,
      })
    } else {
      for (const field of requiredFields) {
        if (!scalarField(entry.frontmatter, field)) {
          issues.push({
            dimension: "missing_frontmatter",
            severity: field === "updated" ? "warn" : "error",
            path: entry.path,
            target: field,
            message: `frontmatter 缺少必需字段 "${field}"`,
          })
        }
      }
    }
  }

  for (const name of [entry.title, ...entry.aliases].filter(Boolean)) {
    const key = normalizeCollisionKey(name)
    if (!key) continue
    const existing = nameOwners.get(key)
    if (existing) existing.paths.add(entry.path)
    else nameOwners.set(key, { display: name, paths: new Set([entry.path]) })
  }
}

function applyConflictResolutions(
  issues: OpenKbLintIssue[],
  resolutions: readonly CanonConflictResolution[] | undefined,
): void {
  if (!resolutions || resolutions.length === 0) return
  for (const issue of issues) {
    if (issue.dimension !== "contradictory_metadata") continue
    const matched = resolutions.find(
      (r) =>
        r.confirmedByAuthor === true &&
        r.reason.trim().length > 0 &&
        (r.keptFactIds.includes(issue.path) || (issue.target ? r.keptFactIds.includes(issue.target) : false)),
    )
    if (matched) {
      issue.resolution = matched
      if (matched.kind === "explanation" && issue.severity === "error") {
        issue.severity = "warn"
      }
    }
  }
}

function lintParsedEntries(
  entries: readonly ParsedWikiEntry[],
  inboundEntries: readonly ParsedWikiEntry[],
  options: OpenKbLintOptions,
): OpenKbLintReport {
  const requiredFields = options.requiredFrontmatterFields ?? DEFAULT_REQUIRED_FIELDS
  const todayStr = options.today ?? todayStamp()
  const staleDays = options.staleDays ?? 180

  const unreadablePages = options.unreadablePages ?? []
  const unreadablePaths = Array.from(
    new Set(unreadablePages.map((item) => normalizePath(item.path))),
  ).sort()

  const targetMap = buildTargetResolutionMap(entries, unreadablePaths)
  const issues: OpenKbLintIssue[] = []
  for (const unreadable of unreadablePages) {
    const normPath = normalizePath(unreadable.path)
    issues.push({
      dimension: "read_error",
      severity: "error",
      path: normPath,
      message: `无法读取设定文件：${unreadable.error}`,
    })
  }
  const { outboundCount, inboundCount } = collectLinkGraphAndCheckBroken(
    entries,
    targetMap,
    inboundEntries,
    issues,
  )

  const nameOwners = new Map<string, { display: string; paths: Set<string> }>()
  for (const entry of entries) {
    if (!entry.isIndex && (inboundCount.get(entry.path) ?? 0) === 0 && (outboundCount.get(entry.path) ?? 0) === 0) {
      issues.push({
        dimension: "orphan_entry",
        severity: "warn",
        path: entry.path,
        target: entry.slug,
        message: `孤立设定条目：无任何入链或出链引用`,
      })
    }
    checkEntryFrontmatterAndCollisions(entry, requiredFields, nameOwners, issues)
    checkMetadataContradictions(entry, todayStr, staleDays, issues)
  }

  for (const { display, paths } of nameOwners.values()) {
    if (paths.size >= 2) {
      const sortedPaths = [...paths].sort()
      issues.push({
        dimension: "alias_collision",
        severity: "error",
        path: sortedPaths[0]!,
        target: display,
        relatedPaths: sortedPaths,
        message: `名称/别名 "${display}" 在 ${sortedPaths.length} 个设定条目间发生碰撞：${sortedPaths.join(", ")}`,
      })
    }
  }

  applyConflictResolutions(issues, options.conflictResolutions)

  const byDimension: Record<OpenKbLintDimension, number> = {
    broken_wikilink: 0,
    orphan_entry: 0,
    missing_frontmatter: 0,
    alias_collision: 0,
    contradictory_metadata: 0,
    read_error: 0,
  }
  let errorCount = 0
  let warnCount = 0
  for (const issue of issues) {
    byDimension[issue.dimension] += 1
    if (issue.severity === "error") errorCount += 1
    else warnCount += 1
  }

  return {
    scannedPages: entries.length,
    issueCount: issues.length,
    errorCount,
    warnCount,
    byDimension,
    issues,
    unreadablePaths,
  }
}

/**
 * 零向量 5 维设定百科 Linter（纯函数）。
 */
export function lintOpenKbWiki(
  pages: readonly OpenKbWikiPageInput[],
  options: OpenKbLintOptions = {},
): OpenKbLintReport {
  const exemptNames = new Set(
    (options.exemptOrphanFileNames ?? [...DEFAULT_EXEMPT_INDEX_NAMES]).map((n) => n.toLowerCase()),
  )
  const entries = pages.map((p) => parseEntry(p, exemptNames))
  const inboundEntries = (options.inboundSourcePages ?? []).map((p) => parseEntry(p, exemptNames))
  return lintParsedEntries(entries, inboundEntries, options)
}

function flattenWikiMarkdownFiles(nodes: readonly FileNode[], out: FileNode[] = []): FileNode[] {
  for (const node of nodes) {
    if (node.name.startsWith(".")) continue
    if (node.is_dir) {
      if (node.children) flattenWikiMarkdownFiles(node.children, out)
    } else if (/\.md$/i.test(node.name)) {
      out.push(node)
    }
  }
  return out
}

function toProjectRelative(projectPath: string, absOrRelPath: string): string {
  const normRoot = normalizePath(projectPath).replace(/\/+$/, "")
  const normFile = normalizePath(absOrRelPath)
  if (normFile.startsWith(`${normRoot}/`)) return normFile.slice(normRoot.length + 1)
  return normFile
}

type ReadWikiNodeResult =
  | { kind: "parsed"; core: ParsedWikiEntryCore }
  | { kind: "unreadable"; page: OpenKbUnreadablePage }
  | { kind: "skip" }

/**
 * 扫描项目 `wiki/` 目录并执行只读 5 维 OpenKB 百科 Linter。
 * 使用受控并发池（concurrency=16）与基于 `(absPath, mtime_ms)` 的单文件解析缓存，
 * 避免大规模百科目录触发无界 IPC 风暴与重复正则扫描。
 */
export async function lintProjectOpenKbWiki(
  projectPath: string,
  options: OpenKbLintOptions = {},
): Promise<OpenKbLintReport> {
  const pp = normalizePath(projectPath)
  let tree: FileNode[] = []
  try {
    tree = await listDirectory(`${pp}/wiki`)
  } catch (err) {
    if (isFileNotFoundError(err)) {
      return lintOpenKbWiki([], options)
    }
    logger.error("OpenKbLinter", "list wiki directory failed", {
      wikiDir: `${pp}/wiki`,
      error: toErrorMessage(err),
    })
    throw err
  }

  const mdNodes = flattenWikiMarkdownFiles(tree)
  if (mdNodes.length === 0) return lintOpenKbWiki([], options)

  const readResults = new Array<ReadWikiNodeResult>(mdNodes.length)
  let cursor = 0
  const workers = Math.min(OPENKB_READ_CONCURRENCY, mdNodes.length)
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (cursor < mdNodes.length) {
        const idx = cursor
        cursor += 1
        const node = mdNodes[idx]!
        const relPath = toProjectRelative(pp, node.path)
        const absKey = normalizePath(node.path)
        const mtimeMs =
          typeof node.mtime_ms === "number" && Number.isFinite(node.mtime_ms) && node.mtime_ms > 0
            ? node.mtime_ms
            : null
        if (mtimeMs !== null) {
          const cached = getCachedOpenKbFile(absKey, mtimeMs, relPath)
          if (cached) {
            readResults[idx] = { kind: "parsed", core: cached }
            continue
          }
        }
        try {
          const content = await readFile(node.path)
          if (typeof content !== "string") {
            readResults[idx] = { kind: "skip" }
            continue
          }
          const core = parseEntryCore(relPath, content)
          if (mtimeMs !== null) {
            setCachedOpenKbFile(absKey, mtimeMs, relPath, core)
          }
          readResults[idx] = { kind: "parsed", core }
        } catch (err) {
          openKbFileCache.delete(absKey)
          const errorMessage = toErrorMessage(err)
          logger.warn("OpenKbLinter", "read wiki file failed during lint", {
            path: relPath,
            error: errorMessage,
          })
          readResults[idx] = { kind: "unreadable", page: { path: relPath, error: errorMessage } }
        }
      }
    }),
  )

  const exemptNames = new Set(
    (options.exemptOrphanFileNames ?? [...DEFAULT_EXEMPT_INDEX_NAMES]).map((n) => n.toLowerCase()),
  )
  const unreadablePages: OpenKbUnreadablePage[] = [...(options.unreadablePages ?? [])]
  const settingEntries: ParsedWikiEntry[] = []
  const inboundEntries: ParsedWikiEntry[] = (options.inboundSourcePages ?? []).map((p) =>
    parseEntry(p, exemptNames),
  )

  for (const item of readResults) {
    if (!item || item.kind === "skip") continue
    if (item.kind === "unreadable") {
      unreadablePages.push(item.page)
      continue
    }
    const entry = materializeEntry(item.core, exemptNames)
    const rel = entry.path.toLowerCase()
    if (
      rel.startsWith("wiki/chapters/") ||
      rel.startsWith("chapters/") ||
      rel.startsWith("wiki/sources/") ||
      rel.startsWith("sources/")
    ) {
      inboundEntries.push(entry)
    } else {
      settingEntries.push(entry)
    }
  }

  return lintParsedEntries(settingEntries, inboundEntries, {
    ...options,
    unreadablePages,
  })
}
