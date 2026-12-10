// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Two-stage CJK prose diff engine:
 * Stage 1: paragraph-level Myers alignment via @/lib/novel/tools.
 * Stage 2: intra-paragraph token/character Myers diff for paired modifications.
 */

import { computeMyersDiff } from "@/lib/novel/tools"

export interface InlineDiffSegment {
  type: "equal" | "insert" | "delete"
  text: string
}

export interface ProseDiffRow {
  id: string
  type: "equal" | "insert" | "delete" | "modify"
  originalLine: number | null
  modifiedLine: number | null
  displayLine: number
  originalText: string
  modifiedText: string
  inlineSegments?: InlineDiffSegment[]
  hunkIndex?: number
}

export type ProseDiffBlock =
  | { kind: "row"; row: ProseDiffRow }
  | { kind: "collapsed"; id: string; rows: ProseDiffRow[] }

export interface ProseDiffStatsData {
  addedChars: number
  deletedChars: number
  changedParagraphs: number
  totalHunks: number
  hasChanges: boolean
}

export interface ProseDiffResult {
  rows: ProseDiffRow[]
  blocks: ProseDiffBlock[]
  hunkRowIds: string[]
  stats: ProseDiffStatsData
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n")
}

function tokenizeInline(text: string): string[] {
  if (!text) return []
  const tokens: string[] = []
  const re = /[A-Za-z0-9_]+|\s+|./gu
  let match: RegExpExecArray | null = re.exec(text)
  while (match !== null) {
    tokens.push(match[0])
    match = re.exec(text)
  }
  return tokens
}

function computeInlineDiff(before: string, after: string): InlineDiffSegment[] {
  if (before === after) return [{ type: "equal", text: before }]
  const oldTokens = tokenizeInline(before)
  const newTokens = tokenizeInline(after)
  // Guard pathological huge single-paragraph diff by falling back to coarse whole-paragraph swap
  if (oldTokens.length + newTokens.length > 1600) {
    return [
      { type: "delete", text: before },
      { type: "insert", text: after },
    ]
  }
  const tokenChanges = computeMyersDiff(oldTokens.join("\n"), newTokens.join("\n"))
  const segments: InlineDiffSegment[] = []
  for (const ch of tokenChanges) {
    const joined = ch.text.split("\n").join("")
    if (!joined) continue
    const last = segments[segments.length - 1]
    if (last && last.type === ch.type) {
      last.text += joined
    } else {
      segments.push({ type: ch.type, text: joined })
    }
  }
  return segments
}

function expandLineChanges(original: string, modified: string): Array<{ type: "equal" | "insert" | "delete"; text: string }> {
  const chunks = computeMyersDiff(normalizeLineEndings(original), normalizeLineEndings(modified))
  const expanded: Array<{ type: "equal" | "insert" | "delete"; text: string }> = []
  for (const chunk of chunks) {
    for (const line of chunk.text.split("\n")) {
      expanded.push({ type: chunk.type, text: line })
    }
  }
  return expanded
}

export function computeProseDiff(original: string, modified: string, contextRadius = 2): ProseDiffResult {
  const rawItems = expandLineChanges(original, modified)
  const rows: ProseDiffRow[] = []
  let origLine = 0
  let modLine = 0
  let idx = 0

  while (idx < rawItems.length) {
    const item = rawItems[idx]
    if (item.type === "equal") {
      origLine += 1
      modLine += 1
      rows.push({
        id: `row-${rows.length}`,
        type: "equal",
        originalLine: origLine,
        modifiedLine: modLine,
        displayLine: modLine,
        originalText: item.text,
        modifiedText: item.text,
      })
      idx += 1
      continue
    }

    const deletes: string[] = []
    const inserts: string[] = []
    while (idx < rawItems.length && rawItems[idx].type !== "equal") {
      if (rawItems[idx].type === "delete") deletes.push(rawItems[idx].text)
      else inserts.push(rawItems[idx].text)
      idx += 1
    }

    const pairCount = Math.min(deletes.length, inserts.length)
    for (let p = 0; p < pairCount; p += 1) {
      origLine += 1
      modLine += 1
      rows.push({
        id: `row-${rows.length}`,
        type: "modify",
        originalLine: origLine,
        modifiedLine: modLine,
        displayLine: origLine,
        originalText: deletes[p],
        modifiedText: inserts[p],
        inlineSegments: computeInlineDiff(deletes[p], inserts[p]),
      })
    }
    for (let d = pairCount; d < deletes.length; d += 1) {
      origLine += 1
      rows.push({
        id: `row-${rows.length}`,
        type: "delete",
        originalLine: origLine,
        modifiedLine: null,
        displayLine: origLine,
        originalText: deletes[d],
        modifiedText: "",
      })
    }
    for (let a = pairCount; a < inserts.length; a += 1) {
      modLine += 1
      rows.push({
        id: `row-${rows.length}`,
        type: "insert",
        originalLine: null,
        modifiedLine: modLine,
        displayLine: modLine,
        originalText: "",
        modifiedText: inserts[a],
      })
    }
  }

  return finalizeProseDiff(rows, contextRadius)
}

function finalizeProseDiff(rows: ProseDiffRow[], contextRadius: number): ProseDiffResult {
  const hunkRowIds: string[] = []
  let addedChars = 0
  let deletedChars = 0
  let changedParagraphs = 0
  let inHunk = false

  for (const row of rows) {
    if (row.type === "equal") {
      inHunk = false
      continue
    }
    changedParagraphs += 1
    if (!inHunk) {
      row.hunkIndex = hunkRowIds.length
      hunkRowIds.push(row.id)
      inHunk = true
    } else {
      row.hunkIndex = hunkRowIds.length - 1
    }
    if (row.type === "insert") {
      addedChars += row.modifiedText.replace(/\s/g, "").length
    } else if (row.type === "delete") {
      deletedChars += row.originalText.replace(/\s/g, "").length
    } else if (row.inlineSegments) {
      for (const seg of row.inlineSegments) {
        const len = seg.text.replace(/\s/g, "").length
        if (seg.type === "insert") addedChars += len
        else if (seg.type === "delete") deletedChars += len
      }
    }
  }

  const blocks = buildCollapsedBlocks(rows, contextRadius)
  return {
    rows,
    blocks,
    hunkRowIds,
    stats: {
      addedChars,
      deletedChars,
      changedParagraphs,
      totalHunks: hunkRowIds.length,
      hasChanges: changedParagraphs > 0,
    },
  }
}

function buildCollapsedBlocks(rows: ProseDiffRow[], contextRadius: number): ProseDiffBlock[] {
  const nearChange = new Array<boolean>(rows.length).fill(false)
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].type !== "equal") {
      const start = Math.max(0, i - contextRadius)
      const end = Math.min(rows.length - 1, i + contextRadius)
      for (let k = start; k <= end; k += 1) nearChange[k] = true
    }
  }

  const blocks: ProseDiffBlock[] = []
  let i = 0
  while (i < rows.length) {
    if (nearChange[i] || rows[i].type !== "equal") {
      blocks.push({ kind: "row", row: rows[i] })
      i += 1
      continue
    }
    const start = i
    while (i < rows.length && !nearChange[i] && rows[i].type === "equal") i += 1
    const slice = rows.slice(start, i)
    if (slice.length <= 2) {
      for (const r of slice) blocks.push({ kind: "row", row: r })
    } else {
      blocks.push({ kind: "collapsed", id: `collapsed-${start}-${i}`, rows: slice })
    }
  }
  return blocks
}
