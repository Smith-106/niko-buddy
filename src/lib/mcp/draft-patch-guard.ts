// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * draft-patch-guard.ts — `draft.patch` 写盘前锚点保真与改动半径差分门（#167 F2）。
 *
 * 确定性纯函数，零 LLM、零磁盘写：
 * 1. 锚点保真校验：提取原稿显式锚点/章节标题及调用方声明锚点，检测未豁免删失（支持 `allowDropAnchors`）；
 * 2. ±2 段增量快检：围绕实际改动段落 ±2 段窗口执行禁用变体回归、连续重段与引号配对失衡快检；
 * 3. 改动半径门：当改动字符占比 `> 35%` 时触发 `BLAST_RADIUS_HIGH`；
 * 4. 严格熔断保护：`strict` 模式拒写时返回结构化拒绝对象且标记 `consumeFuse: false`，
 *    确保绝不递增/不扣减 `HARD_FUSE_LIMIT`。
 */

import { findUnexemptedForbiddenVariants, type CanonicalTermsStore } from "@/lib/novel/planning"

const DEFAULT_BLAST_RADIUS_THRESHOLD = 0.35
const NEIGHBORHOOD_RADIUS_PARAGRAPHS = 2
const DUPLICATE_PARAGRAPH_MIN_CHARS = 12

export type DraftPatchGuardMode = "warn" | "strict" | "off"

export type DraftPatchGuardViolationCode =
  | "ANCHOR_DROPPED"
  | "BLAST_RADIUS_HIGH"
  | "NEIGHBORHOOD_FORBIDDEN_TERM_INTRODUCED"
  | "NEIGHBORHOOD_DUPLICATE_PARAGRAPH"
  | "NEIGHBORHOOD_UNBALANCED_PUNCTUATION"

export interface DraftPatchGuardViolation {
  readonly code: DraftPatchGuardViolationCode
  readonly severity: "error" | "warning"
  readonly message: string
  readonly anchor?: string
  readonly paragraphIndex?: number
  readonly evidence?: string
}

export interface DraftPatchAnchorCheck {
  readonly detectedAnchors: readonly string[]
  readonly preservedAnchors: readonly string[]
  readonly droppedAnchors: readonly string[]
  readonly exemptedDroppedAnchors: readonly string[]
}

export interface DraftPatchBlastRadiusStats {
  readonly originalChars: number
  readonly patchedChars: number
  readonly changedChars: number
  readonly changeRatio: number
  readonly threshold: number
  readonly highBlastRadius: boolean
}

export interface DraftPatchNeighborhoodCheck {
  readonly windowStartParagraph: number
  readonly windowEndParagraph: number
  readonly checkedParagraphCount: number
  readonly issues: readonly DraftPatchGuardViolation[]
}

export interface DraftPatchGuardRejection {
  readonly code: "DRAFT_PATCH_GUARD_REJECTED"
  readonly mode: "strict"
  readonly fuseConsumed: false
  readonly reason: string
  readonly droppedAnchors: readonly string[]
  readonly blastRadius: DraftPatchBlastRadiusStats
  readonly violations: readonly DraftPatchGuardViolation[]
}

export interface DraftPatchGuardInput {
  readonly originalContent: string
  readonly patchedContent: string
  readonly mode?: DraftPatchGuardMode
  readonly allowDropAnchors?: readonly string[]
  readonly requiredAnchors?: readonly string[]
  readonly canonicalTerms?: CanonicalTermsStore | null
  readonly blastRadiusThreshold?: number
}

export interface DraftPatchGuardReport {
  readonly mode: DraftPatchGuardMode
  readonly allowed: boolean
  readonly blocked: boolean
  readonly consumeFuse: boolean
  readonly anchorCheck: DraftPatchAnchorCheck
  readonly blastRadius: DraftPatchBlastRadiusStats
  readonly neighborhoodCheck: DraftPatchNeighborhoodCheck
  readonly violations: readonly DraftPatchGuardViolation[]
  readonly rejection: DraftPatchGuardRejection | null
}

const EXPLICIT_ANCHOR_PATTERNS: readonly RegExp[] = [
  /<!--\s*anchor\s*:\s*([^>\r\n]+?)\s*-->/gi,
  /\[\[anchor\s*:\s*([^\]\r\n]+?)\]\]/gi,
  /【锚点[：:]\s*([^】\r\n]+?)】/g,
]
const HEADING_ANCHOR_RE = /^(?:#{1,3}\s+(.+?)|第[一二三四五六七八九十百千万零两\d]+[章回节卷][^\r\n]*)$/gm

function splitNonEmptyParagraphs(text: string): string[] {
  return text
    .split(/\r?\n+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
}

function normalizeAnchorList(raw?: readonly string[]): string[] {
  if (!raw || raw.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of raw) {
    const trimmed = item.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

interface ExtractedAnchor {
  readonly label: string
  readonly kind: "explicit_marker" | "text"
}

function extractExplicitAnchorLabels(content: string): Set<string> {
  const labels = new Set<string>()
  for (const re of EXPLICIT_ANCHOR_PATTERNS) {
    re.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = re.exec(content)) !== null) {
      const trimmed = match[1]?.trim()
      if (trimmed) labels.add(trimmed)
    }
  }
  return labels
}

function extractTextAnchors(
  originalContent: string,
  patchedContent: string,
  requiredAnchors?: readonly string[],
  canonicalTerms?: CanonicalTermsStore | null,
): ExtractedAnchor[] {
  const indexByLabel = new Map<string, number>()
  const anchors: ExtractedAnchor[] = []
  const push = (value: string, kind: ExtractedAnchor["kind"]) => {
    const trimmed = value.trim()
    if (!trimmed) return
    const existingIdx = indexByLabel.get(trimmed)
    if (existingIdx !== undefined) {
      // 同一标签若同时出现在显式锚点标记中，必须按显式标记语法复核，防止被正文子串误放行
      if (kind === "explicit_marker" && anchors[existingIdx]!.kind !== "explicit_marker") {
        anchors[existingIdx] = { label: trimmed, kind: "explicit_marker" }
      }
      return
    }
    indexByLabel.set(trimmed, anchors.length)
    anchors.push({ label: trimmed, kind })
  }

  for (const explicit of normalizeAnchorList(requiredAnchors)) {
    if (originalContent.includes(explicit)) push(explicit, "text")
  }
  for (const label of extractExplicitAnchorLabels(originalContent)) {
    push(label, "explicit_marker")
  }
  HEADING_ANCHOR_RE.lastIndex = 0
  let headingMatch: RegExpExecArray | null
  while ((headingMatch = HEADING_ANCHOR_RE.exec(originalContent)) !== null) {
    push(headingMatch[0], "text")
  }
  if (canonicalTerms && Array.isArray(canonicalTerms.terms)) {
    for (const term of canonicalTerms.terms) {
      // 仅锁定高危原话（法令/契约 verbatimPhrase）或被替换为显式禁用变体的权威词，
      // 避免把普通出现过的权威词全部锁死为不可删锚点（放行正常代词化润色）。
      const verbatim = term.verbatimPhrase?.trim() ?? ""
      if (verbatim && originalContent.includes(verbatim)) {
        push(verbatim, "text")
      }
      const canon = term.canonical.trim()
      if (
        canon
        && originalContent.includes(canon)
        && !patchedContent.includes(canon)
        && findUnexemptedForbiddenVariants(patchedContent, term).length > 0
      ) {
        push(canon, "text")
      }
    }
  }
  return anchors
}

function evaluateAnchorPreservation(
  originalContent: string,
  patchedContent: string,
  requiredAnchors?: readonly string[],
  allowDropAnchors?: readonly string[],
  canonicalTerms?: CanonicalTermsStore | null,
): { anchorCheck: DraftPatchAnchorCheck; violations: DraftPatchGuardViolation[] } {
  const extracted = extractTextAnchors(originalContent, patchedContent, requiredAnchors, canonicalTerms)
  const detectedAnchors = extracted.map((item) => item.label)
  const patchedExplicitMarkers = extractExplicitAnchorLabels(patchedContent)
  const allowSet = new Set(normalizeAnchorList(allowDropAnchors))
  const preservedAnchors: string[] = []
  const droppedAnchors: string[] = []
  const exemptedDroppedAnchors: string[] = []
  const violations: DraftPatchGuardViolation[] = []

  for (const item of extracted) {
    const anchor = item.label
    const survived =
      item.kind === "explicit_marker"
        ? patchedExplicitMarkers.has(anchor)
        : patchedContent.includes(anchor)
    if (survived) {
      preservedAnchors.push(anchor)
    } else if (allowSet.has(anchor)) {
      exemptedDroppedAnchors.push(anchor)
    } else {
      droppedAnchors.push(anchor)
      violations.push({
        code: "ANCHOR_DROPPED",
        severity: "error",
        anchor,
        message: `锚点「${anchor}」在补丁后消失且未在 allowDropAnchors 中显式豁免`,
        evidence: anchor,
      })
    }
  }

  return {
    anchorCheck: {
      detectedAnchors,
      preservedAnchors,
      droppedAnchors,
      exemptedDroppedAnchors,
    },
    violations,
  }
}

function commonPrefixAndSuffixChars(a: string, b: string): number {
  const minLen = Math.min(a.length, b.length)
  let prefix = 0
  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) {
    prefix += 1
  }
  let suffix = 0
  const maxSuffix = minLen - prefix
  while (
    suffix < maxSuffix
    && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)
  ) {
    suffix += 1
  }
  return prefix + suffix
}

function computeBlastRadiusStats(
  originalContent: string,
  patchedContent: string,
  threshold: number,
): DraftPatchBlastRadiusStats {
  const origParas = splitNonEmptyParagraphs(originalContent)
  const nextParas = splitNonEmptyParagraphs(patchedContent)
  const origTotal = origParas.reduce((sum, p) => sum + p.length, 0)
  const nextTotal = nextParas.reduce((sum, p) => sum + p.length, 0)
  const denom = Math.max(origTotal, nextTotal)
  if (denom === 0) {
    return {
      originalChars: 0,
      patchedChars: 0,
      changedChars: 0,
      changeRatio: 0,
      threshold,
      highBlastRadius: false,
    }
  }

  const nextCounts = new Map<string, number>()
  for (const p of nextParas) nextCounts.set(p, (nextCounts.get(p) ?? 0) + 1)

  const unmatchedOrig: string[] = []
  let unchangedChars = 0
  for (const p of origParas) {
    const remain = nextCounts.get(p) ?? 0
    if (remain > 0) {
      unchangedChars += p.length
      nextCounts.set(p, remain - 1)
    } else {
      unmatchedOrig.push(p)
    }
  }

  const unmatchedNext: string[] = []
  for (const p of nextParas) {
    const remain = nextCounts.get(p) ?? 0
    if (remain > 0) {
      unmatchedNext.push(p)
      nextCounts.set(p, remain - 1)
    }
  }

  const pairCount = Math.min(unmatchedOrig.length, unmatchedNext.length)
  for (let i = 0; i < pairCount; i += 1) {
    unchangedChars += commonPrefixAndSuffixChars(unmatchedOrig[i]!, unmatchedNext[i]!)
  }

  const changedChars = Math.max(0, denom - unchangedChars)
  const changeRatio = Math.min(1, Number((changedChars / denom).toFixed(4)))
  return {
    originalChars: origTotal,
    patchedChars: nextTotal,
    changedChars,
    changeRatio,
    threshold,
    highBlastRadius: changeRatio > threshold,
  }
}

function locateChangedParagraphBounds(
  origParas: readonly string[],
  nextParas: readonly string[],
): { start: number; origEnd: number; nextEnd: number } | null {
  const minLen = Math.min(origParas.length, nextParas.length)
  let prefix = 0
  while (prefix < minLen && origParas[prefix] === nextParas[prefix]) {
    prefix += 1
  }
  if (prefix === origParas.length && prefix === nextParas.length) return null
  let suffix = 0
  while (
    suffix < minLen - prefix
    && origParas[origParas.length - 1 - suffix] === nextParas[nextParas.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const start = prefix
  const origEnd = Math.max(start - 1, origParas.length - 1 - suffix)
  const nextEnd = Math.max(start - 1, nextParas.length - 1 - suffix)
  return { start, origEnd, nextEnd }
}

function isQuotePairBalanced(text: string, openCh: string, closeCh: string): boolean {
  let openCount = 0
  let closeCount = 0
  for (const ch of text) {
    if (ch === openCh) openCount += 1
    else if (ch === closeCh) closeCount += 1
  }
  return openCount === closeCount
}

function hasAdjacentDuplicate(paras: readonly string[], candidate: string): boolean {
  for (let i = 1; i < paras.length; i += 1) {
    if (paras[i] === candidate && paras[i - 1] === candidate) return true
  }
  return false
}

function runNeighborhoodQuickCheck(
  originalContent: string,
  patchedContent: string,
  canonicalTerms?: CanonicalTermsStore | null,
): DraftPatchNeighborhoodCheck {
  const origParas = splitNonEmptyParagraphs(originalContent)
  const nextParas = splitNonEmptyParagraphs(patchedContent)
  const bounds = locateChangedParagraphBounds(origParas, nextParas)
  if (!bounds || nextParas.length === 0) {
    return {
      windowStartParagraph: 0,
      windowEndParagraph: 0,
      checkedParagraphCount: 0,
      issues: [],
    }
  }

  const winStart = Math.max(0, bounds.start - NEIGHBORHOOD_RADIUS_PARAGRAPHS)
  const winEnd = Math.min(
    nextParas.length - 1,
    Math.max(bounds.start - 1, bounds.nextEnd) + NEIGHBORHOOD_RADIUS_PARAGRAPHS,
  )
  const origWinStart = Math.max(0, bounds.start - NEIGHBORHOOD_RADIUS_PARAGRAPHS)
  const origWinEnd = Math.min(
    origParas.length - 1,
    Math.max(bounds.start - 1, bounds.origEnd) + NEIGHBORHOOD_RADIUS_PARAGRAPHS,
  )
  const origSlice = origWinEnd >= origWinStart ? origParas.slice(origWinStart, origWinEnd + 1) : []
  const nextSlice = winEnd >= winStart ? nextParas.slice(winStart, winEnd + 1) : []
  const origWindowText = origSlice.join("\n")
  const nextWindowText = nextSlice.join("\n")
  const issues: DraftPatchGuardViolation[] = []

  if (canonicalTerms && Array.isArray(canonicalTerms.terms)) {
    for (const term of canonicalTerms.terms) {
      const origHits = new Set(
        findUnexemptedForbiddenVariants(origWindowText, term).map((hit) => hit.variant),
      )
      for (const hit of findUnexemptedForbiddenVariants(nextWindowText, term)) {
        if (!origHits.has(hit.variant)) {
          issues.push({
            code: "NEIGHBORHOOD_FORBIDDEN_TERM_INTRODUCED",
            severity: "error",
            paragraphIndex: winStart + 1,
            message: `±2 段增量快检发现新引入权威词典禁用变体「${hit.variant}」（权威写法「${term.canonical}」）`,
            evidence: `${hit.variant} -> ${term.canonical}`,
          })
        }
      }
    }
  }

  for (let i = 1; i < nextSlice.length; i += 1) {
    const curr = nextSlice[i]!
    if (
      curr.length >= DUPLICATE_PARAGRAPH_MIN_CHARS
      && curr === nextSlice[i - 1]
      && !hasAdjacentDuplicate(origSlice, curr)
    ) {
      issues.push({
        code: "NEIGHBORHOOD_DUPLICATE_PARAGRAPH",
        severity: "warning",
        paragraphIndex: winStart + i + 1,
        message: `±2 段增量快检发现相邻段落重复（第 ${winStart + i + 1} 段）`,
        evidence: curr.slice(0, 40),
      })
    }
  }

  for (const [openCh, closeCh, label] of [
    ["“", "”", "中文双引号"],
    ["《", "》", "书名号"],
  ] as const) {
    if (isQuotePairBalanced(origWindowText, openCh, closeCh) && !isQuotePairBalanced(nextWindowText, openCh, closeCh)) {
      issues.push({
        code: "NEIGHBORHOOD_UNBALANCED_PUNCTUATION",
        severity: "warning",
        paragraphIndex: winStart + 1,
        message: `±2 段增量快检发现${label}配对失衡，疑似局部替换截断`,
        evidence: `${openCh}${closeCh}`,
      })
    }
  }

  return {
    windowStartParagraph: winStart + 1,
    windowEndParagraph: winEnd + 1,
    checkedParagraphCount: nextSlice.length,
    issues,
  }
}

/**
 * F2 `draft.patch` 写盘前确定性差分门。
 * - `off`：跳过校验直接放行；
 * - `warn`：执行锚点保真 + ±2 段增量快检 + >35% 改动半径检测，始终放行并附完整诊断；
 * - `strict`：存在阻断级违例时拒写并返回结构化拒绝，且标记 `consumeFuse: false`（不扣减 `HARD_FUSE_LIMIT`）。
 */
export function evaluateDraftPatchGuard(input: DraftPatchGuardInput): DraftPatchGuardReport {
  const mode: DraftPatchGuardMode = input.mode ?? "warn"
  const threshold =
    typeof input.blastRadiusThreshold === "number"
    && Number.isFinite(input.blastRadiusThreshold)
    && input.blastRadiusThreshold > 0
    && input.blastRadiusThreshold <= 1
      ? input.blastRadiusThreshold
      : DEFAULT_BLAST_RADIUS_THRESHOLD

  if (mode === "off") {
    return {
      mode,
      allowed: true,
      blocked: false,
      consumeFuse: true,
      anchorCheck: {
        detectedAnchors: [],
        preservedAnchors: [],
        droppedAnchors: [],
        exemptedDroppedAnchors: [],
      },
      blastRadius: {
        originalChars: input.originalContent.length,
        patchedChars: input.patchedContent.length,
        changedChars: 0,
        changeRatio: 0,
        threshold,
        highBlastRadius: false,
      },
      neighborhoodCheck: {
        windowStartParagraph: 0,
        windowEndParagraph: 0,
        checkedParagraphCount: 0,
        issues: [],
      },
      violations: [],
      rejection: null,
    }
  }

  const { anchorCheck, violations: anchorViolations } = evaluateAnchorPreservation(
    input.originalContent,
    input.patchedContent,
    input.requiredAnchors,
    input.allowDropAnchors,
    input.canonicalTerms,
  )
  const blastRadius = computeBlastRadiusStats(
    input.originalContent,
    input.patchedContent,
    threshold,
  )
  const neighborhoodCheck = runNeighborhoodQuickCheck(
    input.originalContent,
    input.patchedContent,
    input.canonicalTerms,
  )

  const violations: DraftPatchGuardViolation[] = [...anchorViolations]
  if (blastRadius.highBlastRadius) {
    const pct = (blastRadius.changeRatio * 100).toFixed(1)
    const limitPct = (blastRadius.threshold * 100).toFixed(0)
    violations.push({
      code: "BLAST_RADIUS_HIGH",
      severity: "error",
      message: `改动半径过高（${pct}% > ${limitPct}%），疑似超出微创补丁边界`,
      evidence: `changed=${blastRadius.changedChars}/${Math.max(blastRadius.originalChars, blastRadius.patchedChars)} (${pct}%)`,
    })
  }
  violations.push(...neighborhoodCheck.issues)

  const blockingViolations = violations.filter((v) => v.severity === "error")
  const blocked = mode === "strict" && blockingViolations.length > 0
  const rejection: DraftPatchGuardRejection | null = blocked
    ? {
        code: "DRAFT_PATCH_GUARD_REJECTED",
        mode: "strict",
        fuseConsumed: false,
        reason: blockingViolations.map((v) => `[${v.code}] ${v.message}`).join("；"),
        droppedAnchors: anchorCheck.droppedAnchors,
        blastRadius,
        violations,
      }
    : null

  return {
    mode,
    allowed: !blocked,
    blocked,
    consumeFuse: !blocked,
    anchorCheck,
    blastRadius,
    neighborhoodCheck,
    violations,
    rejection,
  }
}
