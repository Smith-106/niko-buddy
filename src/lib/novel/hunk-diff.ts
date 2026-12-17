// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * Draft-first 逐块审阅（Inline Hunk Diff）纯逻辑引擎。
 *
 * 确定性不变量：
 * 1. 所有 change hunk 决策均为 "accept" 时，`applyHunkDecisions` 逐字符还原 `modified`；
 * 2. 所有 change hunk 决策均为 "reject" 时，`applyHunkDecisions` 逐字符还原 `original`；
 * 3. 本模块零 I/O、零副作用，不直接触碰任何正式章节文件。
 */

export type HunkDecision = "accept" | "reject"

export interface EqualDiffHunk {
  readonly id: string
  readonly kind: "equal"
  readonly lines: readonly string[]
  readonly originalStartLine: number
  readonly modifiedStartLine: number
}

export interface ChangeDiffHunk {
  readonly id: string
  readonly kind: "change"
  readonly originalLines: readonly string[]
  readonly modifiedLines: readonly string[]
  readonly originalStartLine: number
  readonly modifiedStartLine: number
}

export type DiffHunk = EqualDiffHunk | ChangeDiffHunk

export interface HunkDecisionSummary {
  readonly total: number
  readonly accepted: number
  readonly rejected: number
}

interface RawOp {
  readonly kind: "equal" | "delete" | "insert"
  readonly line: string
  readonly origLineNo: number
  readonly modLineNo: number
}

const MAX_LCS_CELLS = 250_000

function splitLinesPreservingEmpty(text: string): string[] {
  if (text.length === 0) return []
  return text.split("\n")
}

function diffMiddleSlice(
  origMid: readonly string[],
  modMid: readonly string[],
  origOffset: number,
  modOffset: number,
): RawOp[] {
  const n = origMid.length
  const m = modMid.length
  if (n === 0 && m === 0) return []
  if (n === 0) {
    return modMid.map((line, idx) => ({
      kind: "insert",
      line,
      origLineNo: origOffset + 1,
      modLineNo: modOffset + idx + 1,
    }))
  }
  if (m === 0) {
    return origMid.map((line, idx) => ({
      kind: "delete",
      line,
      origLineNo: origOffset + idx + 1,
      modLineNo: modOffset + 1,
    }))
  }

  // 极端超大变更退化为单块替换，避免 O(N*M) 内存峰值
  if (n * m > MAX_LCS_CELLS) {
    const ops: RawOp[] = []
    for (let i = 0; i < n; i++) {
      ops.push({ kind: "delete", line: origMid[i]!, origLineNo: origOffset + i + 1, modLineNo: modOffset + 1 })
    }
    for (let j = 0; j < m; j++) {
      ops.push({ kind: "insert", line: modMid[j]!, origLineNo: origOffset + n + 1, modLineNo: modOffset + j + 1 })
    }
    return ops
  }

  const cols = m + 1
  const dp = new Int32Array((n + 1) * cols)
  for (let i = n - 1; i >= 0; i--) {
    const row = i * cols
    const nextRow = (i + 1) * cols
    for (let j = m - 1; j >= 0; j--) {
      if (origMid[i] === modMid[j]) {
        dp[row + j] = dp[nextRow + j + 1]! + 1
      } else {
        const down = dp[nextRow + j]!
        const right = dp[row + j + 1]!
        dp[row + j] = down >= right ? down : right
      }
    }
  }

  const ops: RawOp[] = []
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (origMid[i] === modMid[j]) {
      ops.push({
        kind: "equal",
        line: origMid[i]!,
        origLineNo: origOffset + i + 1,
        modLineNo: modOffset + j + 1,
      })
      i++
      j++
    } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + j + 1]!) {
      ops.push({
        kind: "delete",
        line: origMid[i]!,
        origLineNo: origOffset + i + 1,
        modLineNo: modOffset + j + 1,
      })
      i++
    } else {
      ops.push({
        kind: "insert",
        line: modMid[j]!,
        origLineNo: origOffset + i + 1,
        modLineNo: modOffset + j + 1,
      })
      j++
    }
  }
  while (i < n) {
    ops.push({ kind: "delete", line: origMid[i]!, origLineNo: origOffset + i + 1, modLineNo: modOffset + j + 1 })
    i++
  }
  while (j < m) {
    ops.push({ kind: "insert", line: modMid[j]!, origLineNo: origOffset + i + 1, modLineNo: modOffset + j + 1 })
    j++
  }
  return ops
}

export function buildDiffHunks(original: string, modified: string): DiffHunk[] {
  const origLines = splitLinesPreservingEmpty(original)
  const modLines = splitLinesPreservingEmpty(modified)

  let prefix = 0
  const maxPrefix = Math.min(origLines.length, modLines.length)
  while (prefix < maxPrefix && origLines[prefix] === modLines[prefix]) {
    prefix++
  }

  let suffix = 0
  const maxSuffix = Math.min(origLines.length - prefix, modLines.length - prefix)
  while (
    suffix < maxSuffix
    && origLines[origLines.length - 1 - suffix] === modLines[modLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const ops: RawOp[] = []
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "equal", line: origLines[i]!, origLineNo: i + 1, modLineNo: i + 1 })
  }

  const midOps = diffMiddleSlice(
    origLines.slice(prefix, origLines.length - suffix),
    modLines.slice(prefix, modLines.length - suffix),
    prefix,
    prefix,
  )
  ops.push(...midOps)

  const origSuffixStart = origLines.length - suffix
  const modSuffixStart = modLines.length - suffix
  for (let k = 0; k < suffix; k++) {
    ops.push({
      kind: "equal",
      line: origLines[origSuffixStart + k]!,
      origLineNo: origSuffixStart + k + 1,
      modLineNo: modSuffixStart + k + 1,
    })
  }

  const hunks: DiffHunk[] = []
  let equalCounter = 0
  let changeCounter = 0
  let idx = 0

  while (idx < ops.length) {
    const first = ops[idx]!
    if (first.kind === "equal") {
      const lines: string[] = []
      const originalStartLine = first.origLineNo
      const modifiedStartLine = first.modLineNo
      while (idx < ops.length && ops[idx]!.kind === "equal") {
        lines.push(ops[idx]!.line)
        idx++
      }
      equalCounter++
      hunks.push({
        id: `equal-${equalCounter}`,
        kind: "equal",
        lines,
        originalStartLine,
        modifiedStartLine,
      })
    } else {
      const originalLines: string[] = []
      const modifiedLines: string[] = []
      const originalStartLine = first.origLineNo
      const modifiedStartLine = first.modLineNo
      while (idx < ops.length && ops[idx]!.kind !== "equal") {
        const op = ops[idx]!
        if (op.kind === "delete") {
          originalLines.push(op.line)
        } else {
          modifiedLines.push(op.line)
        }
        idx++
      }
      changeCounter++
      hunks.push({
        id: `hunk-${changeCounter}`,
        kind: "change",
        originalLines,
        modifiedLines,
        originalStartLine,
        modifiedStartLine,
      })
    }
  }

  return hunks
}

export function applyHunkDecisions(
  hunks: readonly DiffHunk[],
  decisions: Readonly<Record<string, HunkDecision>>,
  defaultDecision: HunkDecision = "accept",
): string {
  const output: string[] = []
  for (const hunk of hunks) {
    if (hunk.kind === "equal") {
      output.push(...hunk.lines)
    } else {
      const decision = decisions[hunk.id] ?? defaultDecision
      if (decision === "accept") {
        output.push(...hunk.modifiedLines)
      } else {
        output.push(...hunk.originalLines)
      }
    }
  }
  return output.join("\n")
}

export function summarizeHunkDecisions(
  hunks: readonly DiffHunk[],
  decisions: Readonly<Record<string, HunkDecision>>,
  defaultDecision: HunkDecision = "accept",
): HunkDecisionSummary {
  let total = 0
  let accepted = 0
  let rejected = 0
  for (const hunk of hunks) {
    if (hunk.kind !== "change") continue
    total++
    const decision = decisions[hunk.id] ?? defaultDecision
    if (decision === "accept") {
      accepted++
    } else {
      rejected++
    }
  }
  return { total, accepted, rejected }
}
