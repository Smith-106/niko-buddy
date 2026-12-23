// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * chapter-ingest-mapreduce.ts — 超长章/设定集 Map-Reduce 分片摄取与确定性归并（W1-7）。
 *
 * 纪律：
 *   - 短章（<= 12,000 字符）走零额外调用快路径；
 *   - 超长章按 `\n\n → \n → 句界` 分片，Markdown 表格跨分片自动续写表头与分隔行；
 *   - 并发封顶 <= 4，显式拒绝 `finish_reason === "length"` / `"max_tokens"` 截断输出；
 *   - 确定性 Reduce 按规范化 slug 传递合并 characters/aliases/events/newCanonFacts/
 *     beliefFacts/hypothesisFacts/graphEdges，仍严格产出既有 SNAPSHOT_EXTRACTION_SCHEMA。
 */

import { normalizeChapterSnapshot } from "./chapter-snapshot-normalize"
import type { ChapterSnapshot, ModalityFact } from "./chapter-ingest-types"

export const MAP_REDUCE_CHAR_THRESHOLD = 12_000
export const MAP_REDUCE_CHUNK_TARGET_CHARS = 8_000
export const MAP_REDUCE_MAX_CONCURRENCY = 4

export interface ChapterMapChunk {
  readonly index: number
  readonly total: number
  readonly text: string
}

const TABLE_ROW_RE = /^\s*\|.*\|\s*$/
const TABLE_SEP_RE = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/
const SENTENCE_END_RE = /[。！？.?!；;]/
const TRUNCATED_FINISH_REASONS = new Set(["length", "max_tokens", "max_output_tokens"])

/** 判断模型终止原因是否属于输出长度截断。 */
export function isTruncatedFinishReason(reason: string | null | undefined): boolean {
  if (!reason) return false
  return TRUNCATED_FINISH_REASONS.has(reason.trim().toLowerCase())
}

function normalizeSlug(raw: string): string {
  return raw.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase()
}

function isMarkdownTableBlock(lines: readonly string[]): boolean {
  return lines.length >= 2 && TABLE_ROW_RE.test(lines[0]!) && TABLE_SEP_RE.test(lines[1]!)
}

function splitMarkdownTableLines(lines: readonly string[], maxChars: number): string[] {
  const header = `${lines[0]!}\n${lines[1]!}`
  const headerPrefix = `${header}\n`
  const out: string[] = []
  let current = header

  for (let i = 2; i < lines.length; i += 1) {
    const row = lines[i]!
    const candidate = `${current}\n${row}`
    if (candidate.length <= maxChars || current === header) {
      current = candidate
    } else {
      out.push(current)
      current = `${headerPrefix}${row}`
    }
  }
  out.push(current)
  return out
}

function splitLongLineBySentence(line: string, maxChars: number): string[] {
  const sentences: string[] = []
  let start = 0
  for (let i = 0; i < line.length; i += 1) {
    if (SENTENCE_END_RE.test(line[i]!)) {
      sentences.push(line.slice(start, i + 1))
      start = i + 1
    }
  }
  if (start < line.length) {
    sentences.push(line.slice(start))
  }

  const out: string[] = []
  let buf = ""
  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (buf) {
        out.push(buf)
        buf = ""
      }
      for (let off = 0; off < sentence.length; off += maxChars) {
        out.push(sentence.slice(off, off + maxChars))
      }
      continue
    }
    if (buf.length + sentence.length <= maxChars) {
      buf += sentence
    } else {
      if (buf) out.push(buf)
      buf = sentence
    }
  }
  if (buf) out.push(buf)
  return out
}

function splitOversizedParagraph(paragraph: string, maxChars: number): string[] {
  const lines = paragraph.split("\n")
  if (isMarkdownTableBlock(lines)) {
    return splitMarkdownTableLines(lines, maxChars)
  }

  const atomicUnits: string[] = []
  for (const line of lines) {
    if (line.length <= maxChars) {
      atomicUnits.push(line)
    } else {
      atomicUnits.push(...splitLongLineBySentence(line, maxChars))
    }
  }

  const packed: string[] = []
  let buf = ""
  for (const unit of atomicUnits) {
    if (!buf) {
      buf = unit
    } else if (buf.length + 1 + unit.length <= maxChars) {
      buf = `${buf}\n${unit}`
    } else {
      packed.push(buf)
      buf = unit
    }
  }
  if (buf) packed.push(buf)
  return packed
}

/**
 * 按 `\n\n → \n → 句界` 切分超长章节/设定集；Markdown 表格跨分片自动续写表头与分隔行。
 */
export function splitLongChapterForMapReduce(
  chapterBody: string,
  targetChunkChars = MAP_REDUCE_CHUNK_TARGET_CHARS,
): ChapterMapChunk[] {
  const safeTarget = Math.max(200, Math.floor(targetChunkChars))
  const trimmed = chapterBody.trim()
  if (!trimmed) return []
  if (trimmed.length <= safeTarget) {
    return [{ index: 0, total: 1, text: trimmed }]
  }

  const rawParagraphs = trimmed.split(/\n{2,}/)
  const units: string[] = []
  for (const para of rawParagraphs) {
    if (para.length <= safeTarget) {
      units.push(para)
    } else {
      units.push(...splitOversizedParagraph(para, safeTarget))
    }
  }

  const chunks: string[] = []
  let current = ""
  for (const unit of units) {
    if (!current) {
      current = unit
    } else if (current.length + 2 + unit.length <= safeTarget) {
      current = `${current}\n\n${unit}`
    } else {
      chunks.push(current)
      current = unit
    }
  }
  if (current) chunks.push(current)

  return chunks.map((text, index) => ({
    index,
    total: chunks.length,
    text,
  }))
}

/** 有界并发执行器（硬封顶 <= MAP_REDUCE_MAX_CONCURRENCY），按输入顺序返回结果。 */
export async function runBoundedConcurrency<T, R>(
  items: readonly T[],
  maxConcurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(MAP_REDUCE_MAX_CONCURRENCY, Math.floor(maxConcurrency), items.length))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  const runners = Array.from({ length: limit }, async () => {
    while (nextIndex < items.length) {
      const current = nextIndex
      nextIndex += 1
      results[current] = await worker(items[current]!, current)
    }
  })
  await Promise.all(runners)
  return results
}

function mergeStringListBySlug(lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const list of lists) {
    if (!list) continue
    for (const item of list) {
      const clean = item.trim()
      if (!clean) continue
      const slug = normalizeSlug(clean)
      if (seen.has(slug)) continue
      seen.add(slug)
      out.push(clean)
    }
  }
  return out
}

function mergeModalityFacts(lists: readonly (readonly ModalityFact[] | undefined)[]): ModalityFact[] {
  const seen = new Set<string>()
  const out: ModalityFact[] = []
  for (const list of lists) {
    if (!list) continue
    for (const fact of list) {
      const subject = fact.subject.trim()
      const predicate = fact.predicate.trim()
      const object = fact.object.trim()
      if (!subject || !predicate || !object) continue
      const key = `${normalizeSlug(subject)}|${normalizeSlug(predicate)}|${normalizeSlug(object)}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ subject, predicate, object })
    }
  }
  return out
}

function absorbExistingCharacterIntoRoot(
  root: string,
  existingRoot: string,
  slugToCanonical: Map<string, string>,
  canonicalDisplay: Map<string, string>,
  canonicalAliases: Map<string, Map<string, string>>,
  aliasMap: Map<string, string>,
): void {
  slugToCanonical.set(existingRoot, root)
  const oldDisplay = canonicalDisplay.get(existingRoot)!
  aliasMap.set(existingRoot, oldDisplay)
  const oldAliases = canonicalAliases.get(existingRoot)!
  for (const [k, v] of oldAliases) {
    if (k !== root) aliasMap.set(k, v)
  }
  canonicalDisplay.delete(existingRoot)
  canonicalAliases.delete(existingRoot)
}

function mergeCharactersAndAliases(chunks: readonly ChapterSnapshot[]): {
  characters: string[]
  characterAliases: Record<string, string[]>
} {
  const slugToCanonical = new Map<string, string>()
  const canonicalDisplay = new Map<string, string>()
  const canonicalAliases = new Map<string, Map<string, string>>()

  const resolveCanonical = (slug: string): string => {
    let cur = slug
    const visited = new Set<string>()
    while (slugToCanonical.has(cur) && slugToCanonical.get(cur) !== cur && !visited.has(cur)) {
      visited.add(cur)
      cur = slugToCanonical.get(cur)!
    }
    return cur
  }

  const ensureCanonical = (name: string): string => {
    const slug = normalizeSlug(name)
    const root = resolveCanonical(slug)
    if (!canonicalDisplay.has(root)) {
      canonicalDisplay.set(root, name.trim())
      canonicalAliases.set(root, new Map())
    }
    return root
  }

  for (const chunk of chunks) {
    for (const charName of chunk.characters) {
      if (charName.trim()) ensureCanonical(charName)
    }
    if (!chunk.characterAliases) continue
    for (const [canonName, aliases] of Object.entries(chunk.characterAliases)) {
      if (!canonName.trim()) continue
      const root = ensureCanonical(canonName)
      const aliasMap = canonicalAliases.get(root)!
      for (const alias of aliases) {
        const cleanAlias = alias.trim()
        if (!cleanAlias) continue
        const aliasSlug = normalizeSlug(cleanAlias)
        if (aliasSlug === root) continue
        const existingRoot = resolveCanonical(aliasSlug)
        if (existingRoot !== root && canonicalDisplay.has(existingRoot)) {
          absorbExistingCharacterIntoRoot(
            root,
            existingRoot,
            slugToCanonical,
            canonicalDisplay,
            canonicalAliases,
            aliasMap,
          )
        } else {
          slugToCanonical.set(aliasSlug, root)
          aliasMap.set(aliasSlug, cleanAlias)
        }
      }
    }
  }

  const characters: string[] = []
  const characterAliases: Record<string, string[]> = {}
  for (const [root, display] of canonicalDisplay.entries()) {
    characters.push(display)
    const aliasList = [...canonicalAliases.get(root)!.values()]
    if (aliasList.length > 0) {
      characterAliases[display] = aliasList
    }
  }
  return { characters, characterAliases }
}

function mergeSingleDetailObject<T extends object>(base: T, incoming: T): T {
  const merged = Object.assign({}, base) as Record<string, unknown>
  for (const [field, val] of Object.entries(incoming)) {
    if (typeof val === "string" && val.trim() && (typeof merged[field] !== "string" || !merged[field].trim())) {
      merged[field] = val.trim()
    }
  }
  return merged as T
}

function mergeDetailRecords<T extends object>(
  records: readonly (Record<string, T> | undefined)[],
): Record<string, T> | undefined {
  const bySlug = new Map<string, { name: string; value: T }>()
  for (const rec of records) {
    if (!rec) continue
    for (const [name, detail] of Object.entries(rec)) {
      const cleanName = name.trim()
      if (!cleanName) continue
      const slug = normalizeSlug(cleanName)
      const existing = bySlug.get(slug)
      if (!existing) {
        bySlug.set(slug, { name: cleanName, value: { ...detail } })
      } else {
        existing.value = mergeSingleDetailObject(existing.value, detail)
      }
    }
  }
  if (bySlug.size === 0) return undefined
  const out: Record<string, T> = {}
  for (const entry of bySlug.values()) {
    out[entry.name] = entry.value
  }
  return out
}

/**
 * 确定性 Reduce：将多个分片抽取结果按规范化 slug 传递去重合并为单一 `ChapterSnapshot`。
 */
export function mergeChunkSnapshotsDeterministic(
  chapterNumber: number,
  chunks: readonly ChapterSnapshot[],
): ChapterSnapshot {
  const { characters, characterAliases } = mergeCharactersAndAliases(chunks)
  const summaryParts = mergeStringListBySlug([chunks.map((c) => c.summary)])
  const summary = summaryParts.join("；").slice(0, 200)
  const endingHooks = chunks.map((c) => c.endingHook.trim()).filter((h) => h.length > 0)
  const endingHook = endingHooks[endingHooks.length - 1] ?? ""

  const beliefFacts = mergeModalityFacts(chunks.map((c) => c.beliefFacts))
  const hypothesisFacts = mergeModalityFacts(chunks.map((c) => c.hypothesisFacts))

  const characterDetails = mergeDetailRecords(chunks.map((c) => c.characterDetails))
  const locationDetails = mergeDetailRecords(chunks.map((c) => c.locationDetails))
  const organizationDetails = mergeDetailRecords(chunks.map((c) => c.organizationDetails))
  const itemDetails = mergeDetailRecords(chunks.map((c) => c.itemDetails))
  const eventDetails = mergeDetailRecords(chunks.map((c) => c.eventDetails))

  const baseSnapshot: ChapterSnapshot = {
    chapterId: `chapter-${chapterNumber}`,
    chapterNumber,
    summary,
    characters,
    characterAliases,
    locations: mergeStringListBySlug(chunks.map((c) => c.locations)),
    organizations: mergeStringListBySlug(chunks.map((c) => c.organizations)),
    items: mergeStringListBySlug(chunks.map((c) => c.items)),
    events: mergeStringListBySlug(chunks.map((c) => c.events)),
    characterStateChanges: mergeStringListBySlug(chunks.map((c) => c.characterStateChanges)),
    relationshipChanges: mergeStringListBySlug(chunks.map((c) => c.relationshipChanges)),
    knowledgeChanges: mergeStringListBySlug(chunks.map((c) => c.knowledgeChanges)),
    foreshadowingChanges: mergeStringListBySlug(chunks.map((c) => c.foreshadowingChanges)),
    newCanonFacts: mergeStringListBySlug(chunks.map((c) => c.newCanonFacts)),
    ...(beliefFacts.length > 0 ? { beliefFacts } : {}),
    ...(hypothesisFacts.length > 0 ? { hypothesisFacts } : {}),
    timelineEvents: mergeStringListBySlug(chunks.map((c) => c.timelineEvents)),
    conflicts: mergeStringListBySlug(chunks.map((c) => c.conflicts)),
    endingHook,
    graphNodes: mergeStringListBySlug(chunks.map((c) => c.graphNodes)),
    graphEdges: mergeStringListBySlug(chunks.map((c) => c.graphEdges)),
    entityIsNew: {},
    validationWarnings: [],
    ...(characterDetails ? { characterDetails } : {}),
    ...(locationDetails ? { locationDetails } : {}),
    ...(organizationDetails ? { organizationDetails } : {}),
    ...(itemDetails ? { itemDetails } : {}),
    ...(eventDetails ? { eventDetails } : {}),
  }
  return normalizeChapterSnapshot(baseSnapshot, { chapterId: `chapter-${chapterNumber}`, chapterNumber })!
}
