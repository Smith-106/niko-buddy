import { createDirectory, fileExists, listDirectory, readFile, readFileAsBase64, writeFileAtomic } from "@/commands/fs"
import { parseFrontmatter } from "@/lib/frontmatter"
import { getFileName, getFileStem, normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { makeSafeFileSlug, yamlEscape } from "@/lib/wiki-filename"
import i18n from "@/i18n"
import { formatMemoryIngest, readBackMemoryIngest } from "./accept-draft-with-ingest"
import { splitNovelTextToChapters, type SplitNovelTextChapter } from "../book-analysis/analysis-engine"
import { activateCanonDualMigration } from "../canon/canon-backfill"
import { defaultCanonDualWriteDeps } from "../canon/canon-dual-write"
import type { IngestChapterOptions, IngestResult } from "./chapter-ingest"
import { parseChapterNumber } from "./chapter-meta"
import { isBareChapterLabel, resolveChapterTitle } from "./chapter-typography"
import { flattenMdFilesBase, invalidateChapterCache, parseChineseInteger } from "./chapter-utils"
import { runDocumentQualityGate, type DocumentQualityGateResult } from "../review/document-quality-gate"
import archiveLimits from "../archive-limits.json"
import type { FileNode } from "@/types/wiki"

export const CHAPTER_IMPORT_EXTENSIONS = ["txt", "md", "mdx", "doc", "docx", "html", "htm", "epub"] as const

const CHAPTER_IMPORT_EXTENSION_SET = new Set<string>(CHAPTER_IMPORT_EXTENSIONS)

export const ARCHIVE_LIMITS = archiveLimits
const EPUB_MAX_INPUT_BYTES = archiveLimits.maxArchiveInputBytes
const EPUB_MAX_ENTRIES = archiveLimits.maxArchiveEntryCount
const EPUB_MAX_TOTAL_BYTES = archiveLimits.maxArchiveUncompressedBytes
const EPUB_MAX_ENTRY_BYTES = archiveLimits.maxArchiveTextEntryBytes

export interface ChapterImportCandidate {
  path: string
  name: string
}

export interface ImportedChapter {
  sourcePath: string
  path: string
  title: string
  chapterNumber: number
}

export interface ChapterImportFilenameMatch {
  chapterNumber: number
  titleSuffix: string
}

export interface ImportedChapterMemoryProgress {
  completed: number
  total: number
  currentPath: string | null
}

export interface ImportedChapterMemoryResult {
  completed: number
  pending: number
  partial: number
  failed: number
  cancelled: boolean
  errors: string[]
}

export interface WholeTxtPreviewResult {
  chapters: SplitNovelTextChapter[]
  totalWords: number
  warnings: string[]
  qualityReport?: DocumentQualityGateResult
}

export interface WholeTxtChapterImportOptions {
  /** false = 草稿 (draft)；true = 已定稿 (final)。严禁在导入函数内自动调 ingestChapter！ */
  finalForMemoryExtraction?: boolean
  rawText?: string
  rawBytes?: Uint8Array
  /** 默认 "auto-offset"（顺延至 maxExisting + 1 起，绝不覆写/造同号冲突） */
  conflictStrategy?: "auto-offset" | "append-after-max" | "keep-detected"
  startChapterNumber?: number
  signal?: AbortSignal
  onProgress?: (completed: number, total: number) => void
}

export interface WholeTxtChapterImportResult {
  imported: ImportedChapter[]
  detectedCount: number
  skippedCount: number
  remappedCount: number
  warnings: string[]
  qualityReport?: DocumentQualityGateResult
}

type IngestChapterDependency = (
  projectPath: string,
  chapterPath: string,
  reviewModel?: string,
  signal?: AbortSignal,
  options?: IngestChapterOptions,
) => Promise<IngestResult>

export { parseChineseInteger }

export function extractImportedChapterNumber(text: string): number | null {
  const chapterMatch = matchChapterImportFilename(text)
  if (chapterMatch) return chapterMatch.chapterNumber

  const normalized = text.normalize("NFKC")

  const englishMatch = normalized.match(/chapter\s*[-_ ]*0*([0-9]+)/i)
  if (englishMatch?.[1]) return Number.parseInt(englishMatch[1], 10)

  const leadingNumberMatch = normalized.match(/^0*([0-9]{1,5})(?:\D|$)/)
  if (leadingNumberMatch?.[1]) return Number.parseInt(leadingNumberMatch[1], 10)

  return null
}

function parseChapterNumberToken(raw: string): number | null {
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10)
  return parseChineseInteger(raw)
}

function matchChapterImportFilename(text: string): ChapterImportFilenameMatch | null {
  const stem = getFileStem(getFileName(text) || text)
  const normalized = stem.normalize("NFKC")

  const chapterPatterns = [
    /(?:^|[-_—–\s/\\])第\s*([0-9]+|[零〇一二三四五六七八九十百千万亿萬億两]+)\s*[章节回]\s*[-_:：，、.。\s]*(.*)$/i,
    /(?:^|[-_—–\s/\\])chapter\s*[-_ ]*0*([0-9]+)\s*[-_:：，、.。\s]*(.*)$/i,
  ]

  for (const pattern of chapterPatterns) {
    const match = normalized.match(pattern)
    const rawNumber = match?.[1]
    if (!rawNumber) continue
    const chapterNumber = parseChapterNumberToken(rawNumber)
    if (!chapterNumber || chapterNumber <= 0) continue
    const titleSuffix = cleanImportedChapterTitleSuffix(match[2] || "")
    return {
      chapterNumber,
      titleSuffix,
    }
  }

  return null
}

function chapterSortNumber(candidate: ChapterImportCandidate): number | null {
  return extractImportedChapterNumber(candidate.name) ?? extractImportedChapterNumber(candidate.path)
}

export function sortChapterImportCandidates(
  candidates: readonly ChapterImportCandidate[],
): ChapterImportCandidate[] {
  return [...candidates].sort((a, b) => {
    const aNumber = chapterSortNumber(a)
    const bNumber = chapterSortNumber(b)
    if (aNumber !== null && bNumber !== null && aNumber !== bNumber) return aNumber - bNumber
    if (aNumber !== null && bNumber === null) return -1
    if (aNumber === null && bNumber !== null) return 1
    return a.name.localeCompare(b.name, "zh-Hans-CN", { numeric: true })
  })
}

function stripFrontmatter(content: string): string {
  return content.replace(/^\uFEFF/, "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim()
}

function stripLeadingHeading(content: string): string {
  return content.replace(/^#\s+.+(?:\r?\n){1,2}/, "").trim()
}

function stripChapterPrefix(title: string): string {
  const matched = matchChapterImportFilename(title)
  if (matched) return matched.titleSuffix
  return cleanImportedChapterTitleSuffix(
    title
      .normalize("NFKC")
      .replace(/^第\s*(?:\d+|[零〇一二三四五六七八九十百千万亿萬億两]+)\s*[章节回]\s*[-_:：，、.。]?\s*/, ""),
  )
}

function cleanImportedChapterTitleSuffix(title: string): string {
  return title
    .replace(/\.(txt|mdx?|docx?|rtf|html?|epub)$/i, "")
    .replace(/^[-_—–\s:：，、.。]+/, "")
    .trim()
}

function titleFromCandidate(candidate: ChapterImportCandidate, chapterNumber: number, body?: string): string {
  const stem = getFileStem(candidate.name).trim()
  const suffix = matchChapterImportFilename(candidate.name)?.titleSuffix || stripChapterPrefix(stem)
  if (suffix) return `第${chapterNumber}章 ${suffix}`
  // 文件名只有「第N章」时，从正文标题里找回章节名（resolveChapterTitle 只升级不降级）
  const fromBody = body ? resolveChapterTitle(body, "") : ""
  if (fromBody && !isBareChapterLabel(fromBody)) return fromBody
  return `第${chapterNumber}章`
}

export function buildImportedChapterMarkdown({
  title,
  chapterNumber,
  body,
  finalForMemoryExtraction,
  fingerprint,
}: {
  title: string
  chapterNumber: number
  body: string
  finalForMemoryExtraction: boolean
  fingerprint?: string
}): string {
  const cleanedBody = stripLeadingHeading(stripFrontmatter(body))
  return [
    "---",
    "type: chapter",
    `title: "${yamlEscape(title)}"`,
    `chapter_number: ${chapterNumber}`,
    `chapter_status: ${finalForMemoryExtraction ? "final" : "draft"}`,
    ...(fingerprint ? [`import_source_fingerprint: ${fingerprint}`] : []),
    "---",
    "",
    `# ${title}`,
    "",
    cleanedBody,
    "",
  ].join("\n")
}

function isChapterImportablePath(path: string): boolean {
  const fileName = getFileName(path)
  if (!fileName || fileName.startsWith(".")) return false
  const dotIndex = fileName.lastIndexOf(".")
  const extension = dotIndex >= 0 ? fileName.slice(dotIndex + 1).toLowerCase() : ""
  return CHAPTER_IMPORT_EXTENSION_SET.has(extension)
}

function collectImportableChapterFiles(nodes: readonly FileNode[]): ChapterImportCandidate[] {
  const files: ChapterImportCandidate[] = []
  for (const node of nodes) {
    if (node.name.startsWith(".")) continue
    if (node.is_dir) {
      if (node.children) files.push(...collectImportableChapterFiles(node.children))
      continue
    }
    if (isChapterImportablePath(node.path)) {
      files.push({ path: node.path, name: node.name })
    }
  }
  return files
}

export async function collectChapterImportCandidatesFromFolder(selectedFolder: string): Promise<ChapterImportCandidate[]> {
  const tree = await listDirectory(normalizePath(selectedFolder))
  return sortChapterImportCandidates(collectImportableChapterFiles(tree))
}

async function findImportByFingerprint(chaptersDir: string, stem: string, fingerprint: string): Promise<string | null> {
  for (let index = 0; index <= 99; index += 1) {
    const candidate = index === 0 ? `${chaptersDir}/${stem}.md` : `${chaptersDir}/${stem}-${index}.md`
    let exists = false
    try {
      exists = await fileExists(candidate)
    } catch (err) {
      logger.warn("Chapter Import", "fileExists check failed in fingerprint scan", {
        candidate,
        error: toErrorMessage(err),
      })
      continue
    }
    if (!exists) {
      if (index === 0) continue
      return null
    }
    try {
      const existing = await readFile(candidate)
      if (extractImportFingerprint(existing) === fingerprint) return candidate
    } catch (err) {
      logger.warn("Chapter Import", "readFile failed in fingerprint scan", {
        candidate,
        error: toErrorMessage(err),
      })
      continue
    }
  }
  return null
}

async function getUniqueChapterImportPath(chaptersDir: string, chapterNumber: number, title: string): Promise<string> {
  const safeSuffix = makeSafeFileSlug(stripChapterPrefix(title), "")
  const baseName = safeSuffix
    ? `chapter-${String(chapterNumber).padStart(3, "0")}-${safeSuffix}.md`
    : `chapter-${String(chapterNumber).padStart(3, "0")}.md`
  const firstPath = `${chaptersDir}/${baseName}`
  if (!(await fileExists(firstPath))) return firstPath

  const stem = baseName.replace(/\.md$/i, "")
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${chaptersDir}/${stem}-${index}.md`
    if (!(await fileExists(candidate))) return candidate
  }
  return `${chaptersDir}/${stem}-${Date.now()}.md`
}

export async function importChapterFiles(
  projectPath: string,
  sourcePaths: readonly string[],
  options: { finalForMemoryExtraction: boolean; conflictStrategy?: WholeTxtChapterImportOptions["conflictStrategy"] },
): Promise<ImportedChapter[]> {
  const candidates = sourcePaths
    .map((path) => ({ path: normalizePath(path), name: getFileName(path) }))
    .filter((candidate) => isChapterImportablePath(candidate.path))
  return importChapterCandidates(projectPath, candidates, options)
}

export async function importChapterFolder(
  projectPath: string,
  selectedFolder: string,
  options: { finalForMemoryExtraction: boolean; conflictStrategy?: WholeTxtChapterImportOptions["conflictStrategy"] },
): Promise<ImportedChapter[]> {
  const candidates = await collectChapterImportCandidatesFromFolder(selectedFolder)
  return importChapterCandidates(projectPath, candidates, options)
}

/**
 * 导入即副本幂等（R2：同一源文件内容指纹已落盘则跳过复写）。
 * 以“源路径 + 内容长度 + 首尾切片”做轻量指纹，写入目标 frontmatter 的
 * `import_source_fingerprint`；重入时命中指纹→跳过写盘并复用既有路径。
 * 纯 mechanical 层：零 LLM，仅读/写文件。
 */
export function buildImportFingerprint(sourcePath: string, content: string): string {
  const head = content.slice(0, 512)
  const tail = content.slice(-512)
  let h = 2166136261
  const s = `${sourcePath}
${content.length}
${head}
${tail}`
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return `fnv1a-${(h >>> 0).toString(16).padStart(8, "0")}-${content.length}`
}

/** 从已落盘章节正文提取导入指纹（无则 null）。 */
export function extractImportFingerprint(markdown: string): string | null {
  const m = markdown.match(/^import_source_fingerprint:\s*(.+?)\s*$/m)
  return m ? m[1].trim() : null
}

function getPathExtension(path: string): string {
  const fileName = getFileName(path)
  if (!fileName || !fileName.includes(".")) return ""
  return fileName.split(".").pop()?.toLowerCase() ?? ""
}

const HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  copy: "©",
}

function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (full, entity: string) => {
    const lower = entity.toLowerCase()
    if (HTML_ENTITIES[lower] !== undefined) return HTML_ENTITIES[lower]
    if (lower.startsWith("#x")) {
      const cp = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (lower.startsWith("#")) {
      const cp = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return full
  })
}

const MAX_HTML_TAG_ATTRS = 512

/** 对单标签属性数量超限的畸形 HTML 标签做无回溯剥离防护，保留标签名语义避免属性污染正文或绕过 script/style 剥离。 */
function guardOversizedHtmlTags(rawHtml: string): string {
  return rawHtml.replace(/<[^<>]{1024,}>/g, (tag) => {
    const attrCount = (tag.match(/=/g) ?? []).length
    if (attrCount <= MAX_HTML_TAG_ATTRS) return tag
    const nameMatch = /^<\s*(\/?[a-zA-Z][a-zA-Z0-9:-]*)/.exec(tag)
    return nameMatch ? `<${nameMatch[1]}>` : ""
  })
}

/**
 * 确定性 HTML/XHTML 纯文本提取（剥离 script/style/注释/ruby 注音，保留块级换行并解码实体）。
 */
export function extractPlainTextFromHtml(rawHtml: string): string {
  if (!rawHtml) return ""
  const safeHtml = guardOversizedHtmlTags(rawHtml)
  const withoutBlocks = safeHtml
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, "")
    .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, "")
  const withLineBreaks = withoutBlocks
    .replace(/<(?:br|hr)\b[^>]*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|h[1-6]|li|tr|section|article|blockquote|header|footer|aside|main|nav)\s*>/gi, "\n")
    .replace(/<(?:p|div|h[1-6]|li|tr|section|article|blockquote)\b[^>]*>/gi, "\n")
  const noTags = withLineBreaks.replace(/<\/?[a-zA-Z!][a-zA-Z0-9:-]*(?:\s+[^<>]*)?\/?>/g, "")
  const decoded = decodeHtmlEntities(noTags).replace(/\uFB05/g, "st")
  return decoded
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function decodeZipTextBytes(slice: Uint8Array, isUtf8Flag: boolean): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(slice)
  } catch (utf8Err) {
    logger.warn("chapter-import", "strict utf-8 zip text decode failed; attempting fallback", {
      isUtf8Flag,
      error: toErrorMessage(utf8Err),
    })
    if (!isUtf8Flag) {
      try {
        return new TextDecoder("gb18030").decode(slice)
      } catch (gbErr) {
        logger.warn("chapter-import", "gb18030 zip text decode unavailable; falling back to lossy utf-8", {
          error: toErrorMessage(gbErr),
        })
      }
    }
    return new TextDecoder("utf-8").decode(slice)
  }
}

function decodeEpubEntryBytes(bytes: Uint8Array): string {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2))
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2))
  }
  const payload =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes
  return decodeZipTextBytes(payload, false)
}

interface ZipEntryMeta {
  name: string
  compression: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
}

function readZipCentralDirectory(bytes: Uint8Array): ZipEntryMeta[] {
  if (bytes.byteLength > EPUB_MAX_INPUT_BYTES) {
    throw new Error(`EPUB 源文件体积 ${bytes.byteLength} 超出安全上限 ${EPUB_MAX_INPUT_BYTES}`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let eocdOffset = -1
  const minOffset = Math.max(0, bytes.length - 65557)
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset < 0) throw new Error("EPUB 解析失败：无效的 ZIP 归档（缺少 EOCD）")
  const entryCount = view.getUint16(eocdOffset + 10, true)
  const cdOffset = view.getUint32(eocdOffset + 16, true)
  if (entryCount > EPUB_MAX_ENTRIES) {
    throw new Error(`EPUB 条目数 ${entryCount} 超出安全上限 ${EPUB_MAX_ENTRIES}`)
  }

  const entries: ZipEntryMeta[] = []
  let cursor = cdOffset
  let declaredTotal = 0
  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("EPUB 解析失败：Central Directory 条目损坏")
    }
    const generalPurposeFlags = view.getUint16(cursor + 8, true)
    const isUtf8Flag = (generalPurposeFlags & 0x0800) !== 0
    const compression = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLen = view.getUint16(cursor + 28, true)
    const extraLen = view.getUint16(cursor + 30, true)
    const commentLen = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)
    declaredTotal += uncompressedSize
    if (declaredTotal > EPUB_MAX_TOTAL_BYTES) {
      throw new Error(`EPUB 解压体积超出安全上限 ${EPUB_MAX_TOTAL_BYTES}`)
    }
    const name = decodeZipTextBytes(
      bytes.subarray(cursor + 46, cursor + 46 + nameLen),
      isUtf8Flag,
    )
    entries.push({ name, compression, compressedSize, uncompressedSize, localHeaderOffset })
    cursor += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

async function inflateZipEntryBytes(
  slice: Uint8Array,
  entryName: string,
  budget?: { totalBytes: number },
): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("当前运行时不支持 deflate-raw 解压")
  }
  const copy = new Uint8Array(slice.byteLength)
  copy.set(slice)
  const stream = new Blob([copy]).stream().pipeThrough(new DecompressionStream("deflate-raw"))
  const maxAllowed = budget
    ? Math.min(EPUB_MAX_ENTRY_BYTES, Math.max(0, EPUB_MAX_TOTAL_BYTES - budget.totalBytes))
    : Math.min(EPUB_MAX_ENTRY_BYTES, EPUB_MAX_TOTAL_BYTES)
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let totalRead = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      totalRead += value.byteLength
      if (totalRead > maxAllowed) {
        await reader.cancel().catch((cancelErr) => {
          logger.warn("chapter-import", "EPUB inflate reader.cancel failed", {
            entry: entryName,
            error: toErrorMessage(cancelErr),
          })
        })
        if (budget && totalRead <= EPUB_MAX_ENTRY_BYTES && budget.totalBytes + totalRead > EPUB_MAX_TOTAL_BYTES) {
          throw new Error(`EPUB 实际解压总体积超出安全上限 ${EPUB_MAX_TOTAL_BYTES}`)
        }
        throw new Error(`EPUB 条目 '${entryName}' 实际解压体积超限`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(totalRead)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

async function readZipEntryText(
  bytes: Uint8Array,
  entry: ZipEntryMeta,
  budget?: { totalBytes: number },
): Promise<string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const off = entry.localHeaderOffset
  if (off + 30 > bytes.length || view.getUint32(off, true) !== 0x04034b50) {
    throw new Error(`EPUB 条目 '${entry.name}' 本地头损坏`)
  }
  const nameLen = view.getUint16(off + 26, true)
  const extraLen = view.getUint16(off + 28, true)
  const dataStart = off + 30 + nameLen + extraLen
  const dataEnd = dataStart + entry.compressedSize
  if (dataStart < 0 || dataStart > bytes.length || dataEnd > bytes.length) {
    throw new Error(`EPUB 条目 '${entry.name}' 数据越界`)
  }
  const slice = bytes.subarray(dataStart, dataEnd)

  let decodedBytes: Uint8Array
  if (entry.compression === 0) {
    if (slice.byteLength > EPUB_MAX_ENTRY_BYTES) {
      throw new Error(`EPUB 条目 '${entry.name}' 实际解压体积超限`)
    }
    decodedBytes = slice
  } else if (entry.compression === 8) {
    decodedBytes = await inflateZipEntryBytes(slice, entry.name, budget)
  } else {
    throw new Error(`不支持的 EPUB 压缩方式 (${entry.compression})`)
  }

  if (budget) {
    budget.totalBytes += decodedBytes.byteLength
    if (budget.totalBytes > EPUB_MAX_TOTAL_BYTES) {
      throw new Error(`EPUB 实际解压总体积超出安全上限 ${EPUB_MAX_TOTAL_BYTES}`)
    }
  }
  return decodeEpubEntryBytes(decodedBytes)
}

function resolveOpfRelativePath(opfPath: string, href: string): string {
  const cleanHref = href.split("#")[0]?.trim() ?? ""
  const baseParts = opfPath.split("/")
  baseParts.pop()
  const rawParts = [...baseParts, ...cleanHref.split("/")]
  const resolved: string[] = []
  for (const part of rawParts) {
    if (!part || part === ".") continue
    if (part === "..") resolved.pop()
    else resolved.push(part)
  }
  return resolved.join("/")
}

function extractXmlAttr(tagBody: string, attrName: string): string | null {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i")
  const m = tagBody.match(re)
  return m ? (m[1] ?? m[2] ?? null) : null
}

function parseOpfSpinePaths(opfPath: string, opfXml: string): string[] {
  const manifest = new Map<string, string>()
  for (const m of opfXml.matchAll(/<item\b([^>]*?)>/gi)) {
    const id = extractXmlAttr(m[1] ?? "", "id")
    const href = extractXmlAttr(m[1] ?? "", "href")
    if (id && href) manifest.set(id, href)
  }
  const ordered: string[] = []
  for (const m of opfXml.matchAll(/<itemref\b([^>]*?)>/gi)) {
    const idref = extractXmlAttr(m[1] ?? "", "idref")
    const href = idref ? manifest.get(idref) : undefined
    if (href) ordered.push(resolveOpfRelativePath(opfPath, href))
  }
  return ordered
}

/**
 * 纯 TS 确定性 EPUB 正文提取（解析 ZIP → container.xml → OPF → spine 顺序 XHTML）。
 */
export async function extractEpubTextFromBytes(bytes: Uint8Array): Promise<string> {
  const entries = readZipCentralDirectory(bytes)
  const byName = new Map(entries.map((e) => [e.name, e]))
  const budget = { totalBytes: 0 }

  const containerEntry = byName.get("META-INF/container.xml")
  let contentPaths: string[] = []
  if (containerEntry) {
    const containerXml = await readZipEntryText(bytes, containerEntry, budget)
    const rootTag = containerXml.match(/<rootfile\b([^>]*?)>/i)?.[1] ?? ""
    const opfPath = extractXmlAttr(rootTag, "full-path")
    if (opfPath && byName.has(opfPath)) {
      const opfXml = await readZipEntryText(bytes, byName.get(opfPath)!, budget)
      contentPaths = parseOpfSpinePaths(opfPath, opfXml)
    }
  }
  if (contentPaths.length === 0) {
    contentPaths = entries
      .map((e) => e.name)
      .filter((name) => !name.startsWith("META-INF/") && /\.(?:xhtml|html?)$/i.test(name))
      .sort()
  }

  const pages: string[] = []
  for (const docPath of contentPaths) {
    const entry = byName.get(docPath)
    if (!entry) continue
    const xhtml = await readZipEntryText(bytes, entry, budget)
    const plain = extractPlainTextFromHtml(xhtml)
    if (plain) pages.push(plain)
  }
  return pages.join("\f")
}

function decodeBase64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i)
  }
  return out
}

async function readTextSourceWithEncodingFallback(
  sourcePath: string,
  options?: { rawText?: string; rawBytes?: Uint8Array },
): Promise<string> {
  if (options?.rawText !== undefined) return options.rawText
  if (options?.rawBytes !== undefined) return decodeEpubEntryBytes(options.rawBytes)
  try {
    const raw = await readFile(sourcePath)
    if (!raw.includes("\uFFFD")) return raw
    // 若含替换符 U+FFFD，尝试以原始字节走 utf-8 fatal -> gb18030 重解
    try {
      const b64 = await readFileAsBase64(sourcePath)
      return decodeEpubEntryBytes(decodeBase64ToBytes(b64.base64))
    } catch (fallbackErr) {
      logger.warn("chapter-import", "gb18030 base64 fallback failed after U+FFFD, keeping readFile result", {
        sourcePath,
        error: toErrorMessage(fallbackErr),
      })
      return raw
    }
  } catch (readErr) {
    // 非 UTF-8（如 GBK/GB18030）文件经 readFile 读取可能直接抛解码错，降级按字节解码
    try {
      const b64 = await readFileAsBase64(sourcePath)
      if (b64 && typeof b64.base64 === "string") {
        return decodeEpubEntryBytes(decodeBase64ToBytes(b64.base64))
      }
    } catch (fallbackErr) {
      logger.warn("chapter-import", "gb18030 base64 fallback failed after readFile error", {
        sourcePath,
        error: toErrorMessage(fallbackErr),
      })
    }
    throw readErr
  }
}

export async function readNormalizedImportSource(
  sourcePath: string,
  options?: { rawText?: string; rawBytes?: Uint8Array },
): Promise<{ rawText: string; gate: DocumentQualityGateResult }> {
  const ext = getPathExtension(sourcePath)
  let raw = ""
  if (ext === "epub") {
    if (options?.rawText !== undefined) {
      raw = options.rawText
    } else {
      const bytes = options?.rawBytes ?? decodeBase64ToBytes((await readFileAsBase64(sourcePath)).base64)
      raw = await extractEpubTextFromBytes(bytes)
    }
  } else {
    raw = await readTextSourceWithEncodingFallback(sourcePath, options)
  }
  const extracted = ext === "html" || ext === "htm" ? extractPlainTextFromHtml(raw) : raw
  const gate = runDocumentQualityGate(extracted, { sourcePath })
  return { rawText: raw, gate }
}

async function importChapterCandidates(
  projectPath: string,
  candidates: readonly ChapterImportCandidate[],
  options: { finalForMemoryExtraction: boolean; conflictStrategy?: WholeTxtChapterImportOptions["conflictStrategy"] },
): Promise<ImportedChapter[]> {
  const pp = normalizePath(projectPath)
  const chaptersDir = `${pp}/wiki/chapters`
  await createDirectory(chaptersDir).catch((err) => {
    logger.warn("Chapter Import", "create chapters directory skipped (continuing)", {
      chaptersDir,
      error: toErrorMessage(err),
    })
  })

  // #201.17：复用 collectExistingChapterNumbers 与冲突策略（默认 auto-offset），防止多文件导入制造重号正式章
  const conflictStrategy = options.conflictStrategy ?? "auto-offset"
  const { usedNumbers, maxExisting } = await collectExistingChapterNumbers(chaptersDir)
  const allocatedNumbers = new Set<number>(usedNumbers)
  let appendCursor = Math.max(maxExisting + 1, 1)
  const allocateNextFree = (): number => {
    while (allocatedNumbers.has(appendCursor)) appendCursor += 1
    const picked = appendCursor
    appendCursor += 1
    return picked
  }

  const imported: ImportedChapter[] = []
  const sorted = sortChapterImportCandidates(candidates)

  for (let index = 0; index < sorted.length; index += 1) {
    const candidate = sorted[index]
    const detectedNumber = chapterSortNumber(candidate)
    const preferredNumber = detectedNumber ?? index + 1
    try {
      const { rawText, gate } = await readNormalizedImportSource(candidate.path)
      const content = gate.cleanedText || rawText
      const preferredTitle = titleFromCandidate(candidate, preferredNumber, content)
      const fingerprint = buildImportFingerprint(candidate.path, rawText)
      const preferredStem = makeSafeFileSlug(stripChapterPrefix(preferredTitle), "")
        ? `chapter-${String(preferredNumber).padStart(3, "0")}-${makeSafeFileSlug(stripChapterPrefix(preferredTitle), "")}`
        : `chapter-${String(preferredNumber).padStart(3, "0")}`
      const hitPath = await findImportByFingerprint(chaptersDir, preferredStem, fingerprint)
      if (hitPath) {
        imported.push({ sourcePath: candidate.path, path: hitPath, title: preferredTitle, chapterNumber: preferredNumber })
        continue
      }

      let chapterNumber: number
      if (conflictStrategy === "append-after-max") {
        chapterNumber = allocateNextFree()
      } else if (conflictStrategy === "keep-detected") {
        chapterNumber = preferredNumber
      } else {
        chapterNumber = allocatedNumbers.has(preferredNumber) ? allocateNextFree() : preferredNumber
      }
      const title =
        chapterNumber === preferredNumber
          ? preferredTitle
          : titleFromCandidate(candidate, chapterNumber, content)
      const targetPath = await getUniqueChapterImportPath(chaptersDir, chapterNumber, title)
      await writeFileAtomic(targetPath, buildImportedChapterMarkdown({
        title,
        chapterNumber,
        body: content,
        finalForMemoryExtraction: options.finalForMemoryExtraction,
        fingerprint,
      }))
      allocatedNumbers.add(chapterNumber)
      if (chapterNumber >= appendCursor) {
        appendCursor = chapterNumber + 1
      }
      imported.push({ sourcePath: candidate.path, path: targetPath, title, chapterNumber })
    } catch (error) {
      logger.error("Chapter Import", "failed to import chapter file", { path: candidate.path, error: toErrorMessage(error) })
    }
  }

  return imported
}

async function collectExistingChapterNumbers(chaptersDir: string): Promise<{ usedNumbers: Set<number>; maxExisting: number }> {
  const usedNumbers = new Set<number>()
  let files: Array<{ name: string; path: string }> = []
  try {
    const tree = await listDirectory(chaptersDir)
    files = flattenMdFilesBase(tree)
  } catch (err) {
    logger.warn("Chapter Import", "list existing chapters dir skipped (non-fatal)", {
      chaptersDir,
      error: toErrorMessage(err),
    })
    return { usedNumbers, maxExisting: 0 }
  }

  await Promise.all(
    files.map(async (file) => {
      let num: number | null = null
      try {
        const raw = await readFile(file.path)
        const fm = parseFrontmatter(raw.replace(/^\uFEFF/, "")).frontmatter
        num = fm ? parseChapterNumber(fm.chapter_number) : null
      } catch (err) {
        logger.warn("Chapter Import", "read existing chapter for conflict check failed (non-fatal)", {
          path: file.path,
          error: toErrorMessage(err),
        })
      }
      if (num === null) {
        num = extractImportedChapterNumber(file.name)
      }
      if (num !== null && Number.isSafeInteger(num) && num >= 1) {
        usedNumbers.add(num)
      }
    }),
  )

  let maxExisting = 0
  for (const n of usedNumbers) {
    if (n > maxExisting) maxExisting = n
  }
  return { usedNumbers, maxExisting }
}

function collectQualityGateWarnings(gate: DocumentQualityGateResult): string[] {
  const warnings: string[] = []
  if (gate.headerFooterRemovedCount > 0) {
    warnings.push(`已自动清理 ${gate.headerFooterRemovedCount} 行跨页重复页眉/页脚`)
  }
  if (gate.watermarkRemovedCount > 0) {
    warnings.push(`已自动清理 ${gate.watermarkRemovedCount} 行版权/盗版水印横幅`)
  }
  return warnings
}

/**
 * 整本 TXT 拆章预览（P1-03：纯读零写，绝不触碰 book-analysis/library.json）。
 */
export async function previewWholeTxtChapters(
  sourcePath: string,
  options?: { rawText?: string; rawBytes?: Uint8Array },
): Promise<WholeTxtPreviewResult> {
  const { gate } = await readNormalizedImportSource(sourcePath, options)
  const chapters = splitNovelTextToChapters(gate.cleanedText)
  const totalWords = chapters.reduce((sum, chapter) => sum + chapter.wordCount, 0)
  const warnings = collectQualityGateWarnings(gate)

  if (chapters.length === 0) {
    if (gate.diagnosisMessage) warnings.push(gate.diagnosisMessage)
    warnings.push("未识别到章节标题，请确认文件包含行首「第X章」或「Chapter X」等章节标记")
    return { chapters, totalWords, warnings, qualityReport: gate }
  }

  const seenNumbers = new Map<number, number>()
  const duplicates = new Set<number>()
  let missingNumberCount = 0
  for (const ch of chapters) {
    if (ch.detectedChapterNumber === null) {
      missingNumberCount += 1
      continue
    }
    const count = (seenNumbers.get(ch.detectedChapterNumber) ?? 0) + 1
    seenNumbers.set(ch.detectedChapterNumber, count)
    if (count > 1) duplicates.add(ch.detectedChapterNumber)
  }

  if (duplicates.size > 0) {
    const sortedDups = [...duplicates].sort((a, b) => a - b)
    warnings.push(`检测到重复章号（第 ${sortedDups.join("、")} 章），导入时将按策略自动规避冲突`)
  }
  if (missingNumberCount > 0) {
    warnings.push(`有 ${missingNumberCount} 个章节未能解析出数字章号，导入时将按顺序自动编号`)
  }

  return { chapters, totalWords, warnings, qualityReport: gate }
}

/**
 * 整本 TXT/HTML/EPUB 拆章导入到 `wiki/chapters/`（P1-03 + MOD-14）。
 *
 * - 严守 Draft-first：默认写为 `chapter_status: draft`，**绝不自动调用 `ingestChapter`**。
 */
export async function importWholeTxtNovel(
  projectPath: string,
  sourcePath: string,
  options: WholeTxtChapterImportOptions = {},
): Promise<WholeTxtChapterImportResult> {
  const pp = normalizePath(projectPath)
  const normSource = normalizePath(sourcePath)
  const chaptersDir = `${pp}/wiki/chapters`
  const finalForMemoryExtraction = options.finalForMemoryExtraction ?? false
  const conflictStrategy = options.conflictStrategy ?? "auto-offset"
  const { gate } = await readNormalizedImportSource(sourcePath, {
    rawText: options.rawText,
    rawBytes: options.rawBytes,
  })
  const splitChapters = splitNovelTextToChapters(gate.cleanedText)
  const detectedCount = splitChapters.length
  const warnings = collectQualityGateWarnings(gate)

  if (detectedCount === 0) {
    if (gate.diagnosisMessage) warnings.push(gate.diagnosisMessage)
    warnings.push("未识别到可导入的章节标题")
    return { imported: [], detectedCount: 0, skippedCount: 0, remappedCount: 0, warnings, qualityReport: gate }
  }

  await createDirectory(chaptersDir).catch((err) => {
    logger.warn("Chapter Import", "create chapters directory failed (continuing)", {
      chaptersDir,
      error: toErrorMessage(err),
    })
  })

  const { usedNumbers, maxExisting } = await collectExistingChapterNumbers(chaptersDir)
  const allocatedNumbers = new Set<number>(usedNumbers)
  const explicitStart =
    typeof options.startChapterNumber === "number" &&
    Number.isInteger(options.startChapterNumber) &&
    options.startChapterNumber >= 1
      ? options.startChapterNumber
      : null

  let appendCursor = Math.max(maxExisting + 1, explicitStart ?? 1)
  const allocateNextFree = (): number => {
    while (allocatedNumbers.has(appendCursor)) appendCursor += 1
    const picked = appendCursor
    appendCursor += 1
    return picked
  }

  const imported: ImportedChapter[] = []
  let skippedCount = 0
  let remappedCount = 0
  let completed = 0

  for (let i = 0; i < splitChapters.length; i += 1) {
    if (options.signal?.aborted) {
      warnings.push("整本导入已取消")
      break
    }

    const ch = splitChapters[i]!
    const preferredNumber =
      explicitStart !== null
        ? explicitStart + i
        : (ch.detectedChapterNumber ?? i + 1)

    let targetNumber: number
    if (conflictStrategy === "append-after-max") {
      targetNumber = allocateNextFree()
      if (ch.detectedChapterNumber === null || targetNumber !== ch.detectedChapterNumber) {
        remappedCount += 1
      }
    } else if (conflictStrategy === "keep-detected") {
      if (allocatedNumbers.has(preferredNumber)) {
        skippedCount += 1
        completed += 1
        warnings.push(`跳过冲突章号第 ${preferredNumber} 章（${ch.title}）`)
        options.onProgress?.(completed, detectedCount)
        continue
      }
      targetNumber = preferredNumber
    } else {
      // 默认 "auto-offset"：无冲突沿用 preferredNumber；有冲突顺延至 maxExisting + 1 起空闲位
      if (allocatedNumbers.has(preferredNumber)) {
        targetNumber = allocateNextFree()
        remappedCount += 1
      } else {
        targetNumber = preferredNumber
      }
    }

    const titleSuffix = stripChapterPrefix(ch.title)
    const normalizedTitle = titleSuffix ? `第${targetNumber}章 ${titleSuffix}` : `第${targetNumber}章`
    const fingerprint = buildImportFingerprint(`${normSource}#order-${ch.order}`, ch.body)

    try {
      const targetPath = await getUniqueChapterImportPath(chaptersDir, targetNumber, normalizedTitle)
      await writeFileAtomic(
        targetPath,
        buildImportedChapterMarkdown({
          title: normalizedTitle,
          chapterNumber: targetNumber,
          body: ch.body,
          finalForMemoryExtraction,
          fingerprint,
        }),
      )
      allocatedNumbers.add(targetNumber)
      if (targetNumber >= appendCursor) {
        appendCursor = targetNumber + 1
      }
      imported.push({
        sourcePath: normSource,
        path: targetPath,
        title: normalizedTitle,
        chapterNumber: targetNumber,
      })
    } catch (error) {
      skippedCount += 1
      warnings.push(`第 ${targetNumber} 章（${ch.title}）写入失败：${toErrorMessage(error)}`)
      logger.error("Chapter Import", "failed to import split chapter", {
        sourcePath: normSource,
        chapterNumber: targetNumber,
        error: toErrorMessage(error),
      })
    }

    completed += 1
    options.onProgress?.(completed, detectedCount)
  }

  if (remappedCount > 0) {
    warnings.push(`已自动重排 ${remappedCount} 个章节编号，避免与既有章节冲突`)
  }

  if (imported.length > 0) {
    invalidateChapterCache(projectPath)
  }

  return {
    imported,
    detectedCount,
    skippedCount,
    remappedCount,
    warnings,
    qualityReport: gate,
  }
}

export async function runImportedChapterMemoryExtraction({
  projectPath,
  chapterPaths,
  signal,
  reviewModel,
  ingestChapter,
  onProgress,
}: {
  projectPath: string
  chapterPaths: readonly string[]
  signal?: AbortSignal
  reviewModel?: string
  ingestChapter: IngestChapterDependency
  onProgress?: (progress: ImportedChapterMemoryProgress) => void
}): Promise<ImportedChapterMemoryResult> {
  const errors: string[] = []
  let completed = 0
  let pending = 0
  let partial = 0
  let failed = 0

  for (const chapterPath of chapterPaths) {
    if (signal?.aborted) {
      return { completed, pending, partial, failed, cancelled: true, errors }
    }
    onProgress?.({ completed, total: chapterPaths.length, currentPath: chapterPath })
    try {
      const result = await ingestChapter(projectPath, chapterPath, reviewModel, signal, {
        canonDualWriteDeps: defaultCanonDualWriteDeps(),
      })
      if (signal?.aborted && result.failReason === "cancelled") break
      const memory = await readBackMemoryIngest(projectPath, chapterPath, result)
      if (memory.ingest === "ok") {
        completed += 1
      } else if (memory.ingest === "pending") {
        pending += 1
      } else if (memory.ingest === "partial") {
        partial += 1
      } else {
        failed += 1
        const reason = result.snapshot
          ? formatMemoryIngest(i18n.t.bind(i18n), memory)
          : result.failReason ?? "提取失败"
        errors.push(`${getFileName(chapterPath)}：${reason}`)
      }
    } catch (error) {
      failed += 1
      errors.push(`${getFileName(chapterPath)}：${toErrorMessage(error)}`)
    }
  }

  if (!signal?.aborted && (completed > 0 || partial > 0)) {
    try {
      await activateCanonDualMigration(projectPath)
    } catch (err) {
      logger.warn("chapter-import", "导入后自动激活 Canon 双写迁移失败（非阻断）", {
        projectPath,
        error: toErrorMessage(err),
      })
    }
  }

  return { completed, pending, partial, failed, cancelled: Boolean(signal?.aborted), errors }
}
