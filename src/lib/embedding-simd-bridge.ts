import {
  invokeTyped,
  type FastTextChunk,
  type TextChunkBatchEntry,
  type TextChunkBatchItem,
} from "@/lib/tauri-ipc-contracts.generated"
import { isTauri } from "@/lib/platform"
import { chunkMarkdown, stripFrontmatter, type Chunk, type ChunkingOptions } from "@/lib/text-chunker"
import { logger, toErrorMessage } from "@/lib/utils"

export interface SimdChunkBatchInput {
  id: string
  content: string
}

const DEFAULT_SIMD_TARGET_CHARS = 1000
const DEFAULT_SIMD_MAX_CHARS = 1500
const DEFAULT_SIMD_OVERLAP_CHARS = 200

function sanitizeInt(value: number | undefined, fallback: number, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback
  const floored = Math.floor(value)
  return floored >= min ? floored : fallback
}

function normalizeSimdOptions(options?: Partial<ChunkingOptions>): {
  targetChars: number
  maxChars: number
  overlapChars: number
} {
  const targetChars = sanitizeInt(options?.targetChars, DEFAULT_SIMD_TARGET_CHARS, 1)
  let maxChars = sanitizeInt(options?.maxChars, DEFAULT_SIMD_MAX_CHARS, 1)
  if (
    options?.maxChars === undefined &&
    options?.targetChars !== undefined &&
    Number.isFinite(options.targetChars) &&
    options.targetChars > 0 &&
    targetChars < DEFAULT_SIMD_TARGET_CHARS
  ) {
    maxChars = Math.max(targetChars, Math.round(targetChars * 1.5))
  }
  if (maxChars < targetChars) maxChars = targetChars
  let overlapChars = sanitizeInt(options?.overlapChars, DEFAULT_SIMD_OVERLAP_CHARS, 0)
  if (overlapChars >= targetChars) overlapChars = Math.floor(targetChars / 2)
  return { targetChars, maxChars, overlapChars }
}

interface HeadingAnchor {
  offset: number
  headingPath: string
}

function collectHeadingAnchors(body: string): HeadingAnchor[] {
  const anchors: HeadingAnchor[] = []
  const lines = body.split("\n")
  const headings: Record<number, string> = {}
  let inFence = false
  let fenceMarker = ""
  let cursor = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const lineLen = line.length + (i < lines.length - 1 ? 1 : 0)
    const fenceMatch = line.match(/^(`{3,}|~{3,})/)
    if (fenceMatch) {
      if (!inFence) {
        inFence = true
        fenceMarker = fenceMatch[1][0].repeat(fenceMatch[1].length)
      } else if (line.startsWith(fenceMarker) && line.trim() === fenceMarker) {
        inFence = false
      }
      cursor += lineLen
      continue
    }
    const hMatch = !inFence ? line.match(/^(#{1,6})\s+(.+?)\s*$/) : null
    if (hMatch) {
      const level = hMatch[1].length
      headings[level] = hMatch[2].trim()
      for (let lvl = level + 1; lvl <= 6; lvl += 1) delete headings[lvl]
      const parts: string[] = []
      for (let lvl = 1; lvl <= 6; lvl += 1) {
        if (headings[lvl]) parts.push(`${"#".repeat(lvl)} ${headings[lvl]}`)
      }
      anchors.push({ offset: cursor, headingPath: parts.join(" > ") })
    }
    cursor += lineLen
  }
  return anchors
}

function resolveHeadingPathAt(anchors: readonly HeadingAnchor[], offset: number): string {
  let matched = ""
  for (const anchor of anchors) {
    if (anchor.offset <= offset) matched = anchor.headingPath
    else break
  }
  return matched
}

function isValidFastTextChunk(raw: unknown): raw is FastTextChunk {
  if (!raw || typeof raw !== "object") return false
  const item = raw as Record<string, unknown>
  return (
    typeof item.index === "number" &&
    typeof item.text === "string" &&
    typeof item.byteStart === "number" &&
    typeof item.byteEnd === "number" &&
    typeof item.charCount === "number"
  )
}

function mapSimdChunksToMarkdownChunks(
  body: string,
  bodyOffset: number,
  rawChunks: readonly FastTextChunk[],
  maxChars: number,
): Chunk[] {
  const anchors = collectHeadingAnchors(body)
  const out: Chunk[] = []
  let searchFrom = 0

  for (let i = 0; i < rawChunks.length; i += 1) {
    const raw = rawChunks[i]
    if (!raw.text.trim()) continue
    const located = body.indexOf(raw.text, searchFrom)
    const relStart = located >= 0 ? located : Math.min(searchFrom, body.length)
    const relEnd = Math.min(body.length, relStart + raw.text.length)
    searchFrom = relStart
    out.push({
      index: out.length,
      text: raw.text,
      headingPath: resolveHeadingPathAt(anchors, relStart),
      charStart: bodyOffset + relStart,
      charEnd: bodyOffset + relEnd,
      oversized: raw.charCount > maxChars,
    })
  }
  return out
}

function chunkItemsWithJsFallback(
  items: readonly SimdChunkBatchInput[],
  options?: Partial<ChunkingOptions>,
): Map<string, Chunk[]> {
  const result = new Map<string, Chunk[]>()
  for (const item of items) {
    result.set(item.id, chunkMarkdown(item.content, options))
  }
  return result
}

/**
 * #177.1: 桌面端批量调用 Rust `chunk_texts_simd_batch`（SWAR/SIMD UTF-8 CJK 分块），
 * 非 Tauri 宿主、单测环境或 IPC 异常时自动无损回退 JS `chunkMarkdown`。
 */
export async function chunkTextsViaSimdOrJs(
  items: readonly SimdChunkBatchInput[],
  options?: Partial<ChunkingOptions>,
): Promise<Map<string, Chunk[]>> {
  if (items.length === 0) return new Map()
  if (!isTauri()) {
    return chunkItemsWithJsFallback(items, options)
  }

  const normalized = normalizeSimdOptions(options)
  const strippedById = new Map<string, { body: string; bodyOffset: number; rawContent: string }>()
  const payloadItems: TextChunkBatchItem[] = []
  const out = new Map<string, Chunk[]>()

  for (const item of items) {
    const { body, bodyOffset } = stripFrontmatter(item.content)
    if (body.trim().length === 0) {
      out.set(item.id, [])
      continue
    }
    strippedById.set(item.id, { body, bodyOffset, rawContent: item.content })
    payloadItems.push({ id: item.id, text: body })
  }

  if (payloadItems.length === 0) return out

  try {
    const response: TextChunkBatchEntry[] = await invokeTyped("chunk_texts_simd_batch", {
      items: payloadItems,
      options: {
        targetChars: normalized.targetChars,
        maxChars: normalized.maxChars,
        overlapChars: normalized.overlapChars,
      },
    })
    if (!Array.isArray(response)) {
      throw new Error("chunk_texts_simd_batch returned non-array response")
    }
    const entriesById = new Map<string, FastTextChunk[]>()
    for (const entry of response) {
      if (!entry || typeof entry.id !== "string" || !Array.isArray(entry.chunks)) continue
      if (!entry.chunks.every(isValidFastTextChunk)) continue
      entriesById.set(entry.id, entry.chunks)
    }

    for (const [id, meta] of strippedById.entries()) {
      const simdChunks = entriesById.get(id)
      if (!simdChunks) {
        out.set(id, chunkMarkdown(meta.rawContent, options))
      } else {
        out.set(id, mapSimdChunksToMarkdownChunks(meta.body, meta.bodyOffset, simdChunks, normalized.maxChars))
      }
    }
    return out
  } catch (err) {
    logger.warn("Embedding", "chunk_texts_simd_batch failed, falling back to JS chunkMarkdown", {
      itemCount: payloadItems.length,
      error: toErrorMessage(err),
    })
    return chunkItemsWithJsFallback(items, options)
  }
}

/** 单篇分块便捷封装：桌面端经 Rust SIMD IPC，非桌面/异常回退 JS `chunkMarkdown`。 */
export async function chunkPageViaSimdOrJs(
  id: string,
  content: string,
  options?: Partial<ChunkingOptions>,
): Promise<Chunk[]> {
  const map = await chunkTextsViaSimdOrJs([{ id, content }], options)
  return map.get(id) ?? []
}
