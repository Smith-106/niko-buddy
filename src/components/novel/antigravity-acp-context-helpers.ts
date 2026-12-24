// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Pure zero-LLM helpers for the Antigravity ACP Book Context Sidebar and
 * compact token usage telemetry formatting.
 *
 * Strictly pure & read-only — never invokes Tauri IPC or sends prompts automatically.
 */

import type {
  AcpAvailableCommand,
  AcpPromptImageAttachment,
  AcpUsageStats,
} from "@/lib/antigravity-acp-client"
import { parseChapterOrdinal } from "@/lib/novel/chapter"
import type { FileNode } from "@/types/wiki"

const ACP_DEFAULT_CONTEXT_WINDOW_TOKENS = 256_000

export interface ContextWindowFillInfo {
  usedTokens: number
  windowTokens: number
  ratio: number
  percent: number
  level: "normal" | "warn" | "critical"
  usedLabel: string
  windowLabel: string
}

export interface SidebarChapterEntry {
  path: string
  name: string
  chapterNumber: number | null
}

export interface WorkspaceFileEntry {
  path: string
  name: string
  relativePath: string
}

const IGNORED_MENTION_DIRS = new Set([".git", "node_modules", "target", "dist"])

/** Flatten all workspace files in memory for `@` file mention autocomplete (zero disk I/O). */
export function extractAllWorkspaceFilesFromTree(
  fileTree: readonly FileNode[],
  limit = 400,
): WorkspaceFileEntry[] {
  const out: WorkspaceFileEntry[] = []
  const seen = new Set<string>()
  const walk = (nodes: readonly FileNode[], prefix: string): void => {
    for (const node of nodes) {
      if (out.length >= limit) return
      if (node.is_dir) {
        if (IGNORED_MENTION_DIRS.has(node.name)) continue
        if (node.children && node.children.length > 0) {
          walk(node.children, prefix ? `${prefix}/${node.name}` : node.name)
        }
        continue
      }
      if (seen.has(node.path)) continue
      seen.add(node.path)
      out.push({
        path: node.path,
        name: node.name,
        relativePath: prefix ? `${prefix}/${node.name}` : node.name,
      })
    }
  }
  walk(fileTree, "")
  return out.sort((a, b) => a.relativePath.localeCompare(b.relativePath))
}

const CHAPTER_FILE_RE = /(?:^|\/)(?:wiki\/)?chapters\/([^/]+)\.md$/i

/** Extract sorted formal chapter files from the project file tree without disk I/O. */
export function extractChapterFilesFromTree(fileTree: readonly FileNode[]): SidebarChapterEntry[] {
  const out: SidebarChapterEntry[] = []
  const walk = (nodes: readonly FileNode[]): void => {
    for (const node of nodes) {
      if (node.is_dir) {
        if (node.children && node.children.length > 0) walk(node.children)
        continue
      }
      const normalized = node.path.replace(/\\/g, "/")
      const match = normalized.match(CHAPTER_FILE_RE)
      if (!match) continue
      const stem = match[1] ?? node.name
      const parsedOrdinal = parseChapterOrdinal(stem)
      const fallbackMatch =
        parsedOrdinal === null ? stem.match(/^(?:ch|chapter)[_-]?0*(\d+)\b/i) : null
      const chapterNumber =
        parsedOrdinal !== null
          ? parsedOrdinal
          : fallbackMatch?.[1]
            ? Number.parseInt(fallbackMatch[1], 10)
            : null
      out.push({
        path: node.path,
        name: node.name,
        chapterNumber,
      })
    }
  }
  walk(fileTree)
  return out.sort((a, b) => {
    if (a.chapterNumber !== null && b.chapterNumber !== null && a.chapterNumber !== b.chapterNumber) {
      return a.chapterNumber - b.chapterNumber
    }
    if (a.chapterNumber !== null && b.chapterNumber === null) return -1
    if (a.chapterNumber === null && b.chapterNumber !== null) return 1
    return a.path.localeCompare(b.path)
  })
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`
  return String(n)
}

/** Format ACP turn or cumulative token telemetry compactly for header/message pills. */
export function formatUsageSummary(usage: AcpUsageStats | null | undefined): string | null {
  if (!usage || usage.totalTokens <= 0) return null
  const parts = [`${formatCompactCount(usage.totalTokens)} tok`]
  if (usage.inputTokens > 0 || usage.outputTokens > 0) {
    parts.push(`↑${formatCompactCount(usage.inputTokens)} ↓${formatCompactCount(usage.outputTokens)}`)
  }
  if (usage.cachedTokens && usage.cachedTokens > 0) {
    parts.push(`cache ${formatCompactCount(usage.cachedTokens)}`)
  }
  return parts.join(" · ")
}

/**
 * Compute context window fill percentage from live ACP `usage_update` telemetry
 * when present, falling back to the latest turn's input/total token count
 * (never using multi-turn cumulative billing totals).
 */
export function computeContextWindowFill(
  lastUsage: AcpUsageStats | null | undefined,
  _cumulativeUsage?: AcpUsageStats | null,
  windowTokens = ACP_DEFAULT_CONTEXT_WINDOW_TOKENS,
  liveWindow?: { used: number | null; size: number | null } | null,
): ContextWindowFillInfo | null {
  const hasLiveWindow =
    liveWindow != null &&
    typeof liveWindow.size === "number" &&
    Number.isFinite(liveWindow.size) &&
    liveWindow.size > 0 &&
    typeof liveWindow.used === "number" &&
    Number.isFinite(liveWindow.used) &&
    liveWindow.used >= 0
  if (hasLiveWindow) {
    const used = liveWindow.used as number
    const size = liveWindow.size as number
    const ratio = used / size
    const percent = Math.min(100, Math.round(ratio * 100))
    const level: ContextWindowFillInfo["level"] =
      ratio >= 0.85 ? "critical" : ratio >= 0.75 ? "warn" : "normal"
    return {
      usedTokens: used,
      windowTokens: size,
      ratio,
      percent,
      level,
      usedLabel: formatCompactCount(used),
      windowLabel: formatCompactCount(size),
    }
  }
  if (!Number.isFinite(windowTokens) || windowTokens <= 0) return null
  const candidate =
    (lastUsage?.inputTokens && lastUsage.inputTokens > 0 ? lastUsage.inputTokens : 0) ||
    (lastUsage?.totalTokens && lastUsage.totalTokens > 0 ? lastUsage.totalTokens : 0)
  if (candidate <= 0) return null
  const ratio = candidate / windowTokens
  const percent = Math.min(100, Math.round(ratio * 100))
  const level: ContextWindowFillInfo["level"] =
    ratio >= 0.85 ? "critical" : ratio >= 0.75 ? "warn" : "normal"
  return {
    usedTokens: candidate,
    windowTokens,
    ratio,
    percent,
    level,
    usedLabel: formatCompactCount(candidate),
    windowLabel: formatCompactCount(windowTokens),
  }
}

/** Validate a user-entered ACP sessionId before invoking `session/load`. */
export function sanitizeManualSessionId(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed.length < 3 || trimmed.length > 256) return null
  if (/[\r\n\0\s]/.test(trimmed)) return null
  if (/\bbearer\b/i.test(trimmed)) return null
  return trimmed
}

export interface ActiveComposerTrigger {
  kind: "slash" | "mention"
  query: string
  start: number
  end: number
}

/**
 * Detect whether the textarea caret sits inside an active `/command` or `@file`
 * token at the start of the text or immediately following whitespace.
 */
export function detectActiveComposerTrigger(
  text: string,
  cursorPos: number,
): ActiveComposerTrigger | null {
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length))
  const before = text.slice(0, safeCursor)
  let tokenStart = safeCursor
  while (tokenStart > 0 && !/\s/.test(before[tokenStart - 1]!)) {
    tokenStart -= 1
  }
  const token = before.slice(tokenStart, safeCursor)
  if (!token) return null
  const prefix = token[0]
  if (prefix !== "/" && prefix !== "@") return null
  const query = token.slice(1)
  if (query.includes("/") && prefix === "/") return null
  return {
    kind: prefix === "/" ? "slash" : "mention",
    query,
    start: tokenStart,
    end: safeCursor,
  }
}

/** Replace the matched trigger range in composer text with a chosen completion. */
export function replaceComposerTriggerSlice(
  text: string,
  trigger: ActiveComposerTrigger,
  replacement: string,
): string {
  const before = text.slice(0, trigger.start)
  const after = text.slice(trigger.end)
  const needsSpace =
    replacement.length > 0 &&
    !/\s$/.test(replacement) &&
    after.length > 0 &&
    !/^\s/.test(after)
  return `${before}${replacement}${needsSpace ? " " : ""}${after}`
}

export function filterSlashCommands(
  commands: readonly AcpAvailableCommand[],
  query: string,
  limit = 12,
): AcpAvailableCommand[] {
  const needle = query.trim().toLowerCase()
  const seen = new Set<string>()
  const deduped: AcpAvailableCommand[] = []
  for (const cmd of commands) {
    const clean = cmd.name.trim().replace(/^\/+/, "")
    if (!clean) continue
    const lower = clean.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    deduped.push({ name: clean, description: cmd.description ?? null })
  }
  if (!needle) return deduped.slice(0, limit)
  const prefixMatches: AcpAvailableCommand[] = []
  const substringMatches: AcpAvailableCommand[] = []
  for (const cmd of deduped) {
    const nameLower = cmd.name.toLowerCase()
    const descLower = (cmd.description ?? "").toLowerCase()
    if (nameLower.startsWith(needle)) {
      prefixMatches.push(cmd)
    } else if (nameLower.includes(needle) || descLower.includes(needle)) {
      substringMatches.push(cmd)
    }
  }
  return [...prefixMatches, ...substringMatches].slice(0, limit)
}

export function filterWorkspaceFiles(
  files: readonly WorkspaceFileEntry[],
  query: string,
  limit = 12,
): WorkspaceFileEntry[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return files.slice(0, limit)
  const exactName: WorkspaceFileEntry[] = []
  const pathMatch: WorkspaceFileEntry[] = []
  for (const entry of files) {
    const nameLower = entry.name.toLowerCase()
    const relLower = entry.relativePath.toLowerCase()
    if (nameLower.startsWith(needle)) {
      exactName.push(entry)
    } else if (nameLower.includes(needle) || relLower.includes(needle)) {
      pathMatch.push(entry)
    }
  }
  return [...exactName, ...pathMatch].slice(0, limit)
}

const MAX_COMPOSER_IMAGE_RAW_BYTES = 4 * 1024 * 1024
const SUPPORTED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

/** Validate and encode a browser `File` into an `AcpPromptImageAttachment`. */
export async function readImageFileAsAttachment(
  file: File,
): Promise<AcpPromptImageAttachment> {
  const mimeType = (file.type || "").trim().toLowerCase()
  if (!SUPPORTED_IMAGE_MIMES.has(mimeType)) {
    throw new Error(`Unsupported image MIME type: ${mimeType || "unknown"}`)
  }
  if (file.size <= 0) {
    throw new Error("Image file is empty")
  }
  if (file.size > MAX_COMPOSER_IMAGE_RAW_BYTES) {
    throw new Error("Image exceeds 4 MiB size limit")
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === "string") resolve(reader.result)
      else reject(new Error("Failed to read image as data URL"))
    }
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read image file"))
    reader.readAsDataURL(file)
  })
  const commaIdx = dataUrl.indexOf(",")
  const dataBase64 = commaIdx >= 0 ? dataUrl.slice(commaIdx + 1).trim() : ""
  if (!dataBase64) {
    throw new Error("Encoded image base64 data is empty")
  }
  return {
    mimeType,
    dataBase64,
    name: file.name?.trim() || "pasted-image",
  }
}
