import { normalizePath } from "@/lib/path-utils"
import { detectLanguage } from "@/lib/detect-language"
import { sameScriptFamily } from "@/lib/language-metadata"

// Legacy export kept for backward compatibility with existing diagnostic
// tests. The live pipeline goes through parseFileBlocks() below, which
// handles classes of LLM output this regex silently drops (see H1/H3/H5
// in src/lib/ingest-parse.test.ts).
export const FILE_BLOCK_REGEX = /---FILE:\s*([^\n]+?)\s*---\n([\s\S]*?)---END FILE---/g

/** One FILE block extracted from an LLM's stage-2 output. */
export interface ParsedFileBlock {
  path: string
  content: string
}

/** What the parser produced, with any non-fatal issues surfaced. */
export interface ParseFileBlocksResult {
  blocks: ParsedFileBlock[]
  /** Human-readable notes for blocks we refused or couldn't close. Each
   *  one is also console.warn'd. UI can surface these so users see that
   *  something was skipped instead of silently getting fewer pages. */
  warnings: string[]
}

/** 单个落盘操作（纯数据，无副作用）。 */
export interface IngestWriteOperation {
  relativePath: string
  fullPath: string
  content: string
  /** true → log 追加语义（读现有后拼接），false → 全量覆盖写。 */
  isLogAppend: boolean
}

/** 写计划（纯数据）：操作序列 + 解析期非致命告警。 */
export interface IngestWritePlan {
  operations: IngestWriteOperation[]
  warnings: string[]
}

// Line-level openers / closers. Both are case-insensitive, tolerant of
// extra interior whitespace (`--- END FILE ---`), and anchored to the
// whole trimmed line so a stray `---END FILE---` inside prose or a list
// item (`- ---END FILE---`) won't register.
const OPENER_LINE = /^---\s*FILE:\s*(.+?)\s*---\s*$/i
const CLOSER_LINE = /^---\s*END\s+FILE\s*---\s*$/i

// Fence delimiters per CommonMark (triple+ backticks or tildes). Leading
// indentation ≤ 3 spaces is still a fence; 4+ spaces is an indented code
// block and doesn't use fence markers.
const FENCE_LINE = /^\s{0,3}(```+|~~~+)/

function isWindowsSafePathSegment(segment: string): boolean {
  if (segment.length === 0) return false
  if (/[<>:"|?*]/.test(segment)) return false
  if (/[ .]$/.test(segment)) return false
  const stem = segment.split(".")[0]?.toUpperCase()
  if (!stem) return false
  if (
    stem === "CON" ||
    stem === "PRN" ||
    stem === "AUX" ||
    stem === "NUL" ||
    /^COM[1-9]$/.test(stem) ||
    /^LPT[1-9]$/.test(stem)
  ) {
    return false
  }
  return true
}

/**
 * Reject FILE block paths that try to escape the project's `wiki/`
 * directory. Allowed: any path under `wiki/` (e.g. `wiki/concepts/foo.md`).
 * Exported for tests.
 */
export function isSafeIngestPath(p: string): boolean {
  if (typeof p !== "string" || p.trim().length === 0) return false
  if (/[\x00-\x1f]/.test(p)) return false
  if (p.startsWith("/") || p.startsWith("\\")) return false
  if (/^[a-zA-Z]:/.test(p)) return false
  const normalized = p.replace(/\\/g, "/")
  const segments = normalized.split("/")
  if (segments.some((seg) => seg === "..")) return false
  if (segments.some((seg) => !isWindowsSafePathSegment(seg))) return false
  if (!normalized.startsWith("wiki/")) return false
  return true
}

/**
 * Parse an LLM stage-2 generation into FILE blocks.
 * Handles CRLF endings, marker whitespace/case variants, fenced-code
 * `---END FILE---`, truncated streams, empty paths, and path-traversal guards.
 */
export function parseFileBlocks(text: string): ParseFileBlocksResult {
  const normalized = text.replace(/\r\n/g, "\n")
  const lines = normalized.split("\n")

  const blocks: ParsedFileBlock[] = []
  const warnings: string[] = []

  let i = 0
  while (i < lines.length) {
    const openerMatch = OPENER_LINE.exec(lines[i])
    if (!openerMatch) {
      i++
      continue
    }
    const path = openerMatch[1].trim()
    i++ // consume opener

    const contentLines: string[] = []
    let fenceMarker: string | null = null
    let fenceLen = 0
    let closed = false

    while (i < lines.length) {
      const line = lines[i]
      const fenceMatch = FENCE_LINE.exec(line)
      if (fenceMatch) {
        const run = fenceMatch[1]
        const char = run[0]
        const len = run.length
        if (fenceMarker === null) {
          fenceMarker = char
          fenceLen = len
        } else if (char === fenceMarker && len >= fenceLen) {
          fenceMarker = null
          fenceLen = 0
        }
        contentLines.push(line)
        i++
        continue
      }

      if (fenceMarker === null && CLOSER_LINE.test(line)) {
        closed = true
        i++
        break
      }

      contentLines.push(line)
      i++
    }

    if (!closed) {
      const pathLabel = path || "(unnamed)"
      const msg = `FILE 代码块 "${pathLabel}" 在流结束前未闭合 — 可能是模型截断（达到 max_tokens、超时或连接断开），已丢弃。`
      console.warn(`[ingest] ${msg}`)
      warnings.push(msg)
      continue
    }

    if (!path) {
      const msg = `FILE 代码块路径为空，已跳过（LLM 在 ---FILE: 后省略了路径）。`
      console.warn(`[ingest] ${msg}`)
      warnings.push(msg)
      continue
    }

    if (!isSafeIngestPath(path)) {
      const msg = `FILE 代码块路径 "${path}" 不安全，已拒绝（必须在 wiki/ 下，禁止 ..、绝对路径及不安全的文件名）。`
      console.warn(`[ingest] ${msg}`)
      warnings.push(msg)
      continue
    }

    blocks.push({ path, content: contentLines.join("\n") })
  }

  return { blocks, warnings }
}

/**
 * Per-file language guard. Strips frontmatter + code/math blocks, runs
 * detectLanguage on the remainder, and returns whether the content is in
 * a language family compatible with the target.
 */
export function contentMatchesTargetLanguage(content: string, target: string): boolean {
  let body = content
  if (content.startsWith("---\n")) {
    const fmEnd = content.indexOf("\n---\n", 4)
    if (fmEnd > 0) body = content.slice(fmEnd + 5)
  }
  const sample = body
    .slice(0, 2000)
    .replace(/```[\s\S]*?```/g, "")
    .replace(/\$\$[\s\S]*?\$\$/g, "")
    .replace(/\$[^$\n]*\$/g, "")
    .slice(0, 1500)
  if (sample.trim().length < 20) return true

  const detected = detectLanguage(sample)
  const cjk = new Set(["Chinese", "Traditional Chinese", "Japanese", "Korean"])
  const distinctNonLatin = new Set(["Arabic", "Persian", "Hindi", "Thai", "Hebrew"])
  const targetIsCjk = cjk.has(target)
  const detectedIsCjk = cjk.has(detected)
  if (targetIsCjk) return detectedIsCjk
  if (distinctNonLatin.has(target)) return detected === target
  if (distinctNonLatin.has(detected)) return sameScriptFamily(target, detected)
  return !detectedIsCjk
}

/**
 * CWE-22: flatten a wiki-relative path into a single filename segment for page-history.
 * Never returns a string containing `/`, `\\`, `:` or NUL; empty/dot-only inputs map to `unnamed`.
 */
export function sanitizeBackupRelativePath(relativePath: string): string {
  const withoutNul = relativePath.replace(/\0/g, "")
  const flattened = withoutNul.replace(/[/\\:]/g, "_").replace(/[\x00-\x1F\x7F]/g, "")
  const trimmed = flattened.trim()
  if (trimmed === "" || trimmed === "." || trimmed === "..") return "unnamed"
  return trimmed
}

export function isLogAppendPath(relativePath: string): boolean {
  return relativePath === "wiki/log.md" || relativePath.endsWith("/log.md")
}

/**
 * 纯函数：由 LLM 累积输出构建写操作计划。
 * 语义与原 executeIngestWrites 内联循环一致：同一 accumulated 经同一
 * parseFileBlocks 解析，路径拼接规则与 log 判定不变。
 */
export function buildIngestWritePlan(projectPath: string, accumulated: string): IngestWritePlan {
  const pp = normalizePath(projectPath)
  const { blocks, warnings } = parseFileBlocks(accumulated)
  return {
    operations: blocks.map(({ path: relativePath, content }) => ({
      relativePath,
      fullPath: `${pp}/${relativePath}`,
      content,
      isLogAppend: isLogAppendPath(relativePath),
    })),
    warnings,
  }
}

/**
 * 纯函数：由落盘结果构建系统提示文案（原内联两分支文案逐字保留）。
 * 返回字符串由调用方决定写入何处（默认 wrapper 写入 chat store system 消息）。
 */
export function buildIngestWriteSummary(writtenPaths: string[]): string {
  if (writtenPaths.length > 0) {
    const fileList = writtenPaths.map((p) => `- ${p}`).join("\n")
    return `已写入知识库文件：\n${fileList}`
  }
  return "未写入任何文件。LLM 响应中未包含有效的文件块。"
}
