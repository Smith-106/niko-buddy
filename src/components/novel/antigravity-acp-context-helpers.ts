// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

/**
 * Pure zero-LLM helpers for the Antigravity ACP Book Context Sidebar and
 * compact token usage telemetry formatting.
 *
 * Strictly pure & read-only — never invokes Tauri IPC or sends prompts automatically.
 */

import type { AcpUsageStats } from "@/lib/antigravity-acp-client"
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
 * Compute context window fill percentage strictly from the latest turn's input token count
 * (falling back to latest totalTokens; never using multi-turn cumulative billing totals).
 */
export function computeContextWindowFill(
  lastUsage: AcpUsageStats | null | undefined,
  _cumulativeUsage?: AcpUsageStats | null,
  windowTokens = ACP_DEFAULT_CONTEXT_WINDOW_TOKENS,
): ContextWindowFillInfo | null {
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
