// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * draft-patch-tool.ts — `draft.patch` 确定性草稿微创修订工具实现。
 *
 * 严格 Draft-first：仅对未采纳的 `status="draft"` 派生新草稿（允许对受门保护草稿派生，
 * 新草稿重置门控为 `unassessed`），强制 `expectedSha256` 乐观并发校验与 `HARD_FUSE_LIMIT` 硬熔断，
 * 永不直写正式章、永不绕过采纳门。
 */

import { externalDraftTargetKey, listChapterDrafts, readChapterDraftById, readDraftChapterNumber, writeDraft } from "@/lib/novel/chapter"
import { DRAFTS_DIR, HARD_FUSE_LIMIT, assertLeaseWritable, getExternalDraftRevisionCount, loadNovelSessionStatus, loadRemasterCampaign, syncExternalDraftToSessionStatus, withProjectLock, type ChapterDraft, type NovelSessionStatus, type RevisionTrajectoryKind } from "@/lib/novel/control-plane"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import { loadCanonicalTerms, type CanonicalTermsStore } from "@/lib/novel/planning"
import { isFileNotFoundError, logger, toErrorMessage } from "@/lib/utils"
import { resolveChapterFuseEvaluation } from "./draft-fuse-helpers"
import {
  assessDraftPatchConcurrency,
  type SameChapterConcurrencyWarning,
} from "./draft-concurrency-helpers"
import {
  evaluateDraftPatchGuard,
  type DraftPatchGuardMode,
  type DraftPatchGuardRejection,
  type DraftPatchGuardReport,
} from "./draft-patch-guard"
import {
  DRAFT_ID_PATTERN,
  SHA256_HEX_PATTERN,
  assertObjectParams,
  assertProjectPath,
} from "./workflow-draft-shared"

const DRAFT_PATCH_KEYS = new Set([
  "draftId",
  "expectedSha256",
  "edits",
  "note",
  "leaseHolder",
  "leaseEtag",
  "guardMode",
  "allowDropAnchors",
  "requiredAnchors",
  "campaignId",
])
const GUARD_MODE_VALUES = new Set<string>(["warn", "strict", "off"])
const FIND_EDIT_KEYS = new Set(["find", "replace", "occurrence"])
const LINE_EDIT_KEYS = new Set(["startLine", "endLine", "replacement"])
export const MAX_DRAFT_PATCH_EDITS = 25
export const MAX_DRAFT_PATCH_TOTAL_EDIT_CHARS = 100_000
export const MAX_DRAFT_PATCH_RESULT_CHARS = 200_000
export const MAX_DRAFT_PATCH_NOTE_CHARS = 1_000

export type DraftPatchEdit =
  | { find: string; replace: string; occurrence?: number }
  | { startLine: number; endLine: number; replacement: string }

export interface DraftPatchDeps {
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  writeDraft: typeof writeDraft
  loadStatus?: (projectPath: string) => Promise<NovelSessionStatus | null>
  syncExternalDraft?: typeof syncExternalDraftToSessionStatus
  assertLease?: typeof assertLeaseWritable
  loadCanonicalTerms?: (projectPath: string) => Promise<CanonicalTermsStore | null>
  loadCampaignQuota?: (projectPath: string, campaignId: string) => Promise<number | null | undefined>
}

export interface DraftPatchResult {
  rejected?: boolean
  rejection?: DraftPatchGuardRejection | null
  fuseConsumed?: boolean
  guardReport?: DraftPatchGuardReport
  draftId: string
  parentDraftId: string
  chapterName: string
  chapterNumber: number | null
  path: string
  revisionRound: number
  hardFuseLimit: number
  baseFuseLimit: number
  fuseExtensionRounds: number
  revisionTrajectory: RevisionTrajectoryKind
  remainingRounds: number
  bodySha256: string
  parentBodySha256: string
  chars: number
  deltaChars: number
  editsApplied: number
  note: string | null
  concurrencyWarning: SameChapterConcurrencyWarning | null
  workflowHint: string
}

function normalizeDraftPatchEdits(rawEdits: unknown): DraftPatchEdit[] {
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
    throw new Error("draft.patch 的 edits 必须是非空数组（1..25 条）")
  }
  if (rawEdits.length > MAX_DRAFT_PATCH_EDITS) {
    throw new Error(`draft.patch 的 edits 数量超过上限（${rawEdits.length} > ${MAX_DRAFT_PATCH_EDITS}）`)
  }

  let totalEditChars = 0
  const normalized: DraftPatchEdit[] = []

  for (let i = 0; i < rawEdits.length; i += 1) {
    const raw = rawEdits[i]
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`draft.patch 的 edits[${i}] 必须是对象`)
    }
    const obj = raw as Record<string, unknown>
    const keys = Object.keys(obj)
    const hasFindKeys = "find" in obj || "replace" in obj || "occurrence" in obj
    const hasLineKeys = "startLine" in obj || "endLine" in obj || "replacement" in obj

    if (hasFindKeys && hasLineKeys) {
      throw new Error(`draft.patch 的 edits[${i}] 不能混用 find/replace 与 startLine/endLine 字段`)
    }
    if (!hasFindKeys && !hasLineKeys) {
      throw new Error(`draft.patch 的 edits[${i}] 必须提供 find/replace 或 startLine/endLine/replacement`)
    }

    if (hasFindKeys) {
      for (const k of keys) {
        if (!FIND_EDIT_KEYS.has(k)) {
          throw new Error(`draft.patch 的 edits[${i}] 包含未知字段：${k}`)
        }
      }
      if (typeof obj.find !== "string" || obj.find.length === 0) {
        throw new Error(`draft.patch 的 edits[${i}].find 必须是非空字符串`)
      }
      if (typeof obj.replace !== "string") {
        throw new Error(`draft.patch 的 edits[${i}].replace 必须是字符串`)
      }
      let occurrence: number | undefined
      if (obj.occurrence !== undefined) {
        if (typeof obj.occurrence !== "number" || !Number.isInteger(obj.occurrence) || obj.occurrence < 1) {
          throw new Error(`draft.patch 的 edits[${i}].occurrence 必须是 >= 1 的整数`)
        }
        occurrence = obj.occurrence
      }
      totalEditChars += obj.find.length + obj.replace.length
      normalized.push({
        find: obj.find,
        replace: obj.replace,
        ...(occurrence !== undefined ? { occurrence } : {}),
      })
    } else {
      for (const k of keys) {
        if (!LINE_EDIT_KEYS.has(k)) {
          throw new Error(`draft.patch 的 edits[${i}] 包含未知字段：${k}`)
        }
      }
      if (typeof obj.startLine !== "number" || !Number.isInteger(obj.startLine) || obj.startLine < 1) {
        throw new Error(`draft.patch 的 edits[${i}].startLine 必须是 >= 1 的整数`)
      }
      if (typeof obj.endLine !== "number" || !Number.isInteger(obj.endLine) || obj.endLine < obj.startLine) {
        throw new Error(`draft.patch 的 edits[${i}].endLine 必须是 >= startLine 的整数`)
      }
      if (typeof obj.replacement !== "string") {
        throw new Error(`draft.patch 的 edits[${i}].replacement 必须是字符串`)
      }
      totalEditChars += obj.replacement.length
      normalized.push({
        startLine: obj.startLine,
        endLine: obj.endLine,
        replacement: obj.replacement,
      })
    }
  }

  if (totalEditChars > MAX_DRAFT_PATCH_TOTAL_EDIT_CHARS) {
    throw new Error(
      `draft.patch 的 edits 总字符数超过上限（${totalEditChars} > ${MAX_DRAFT_PATCH_TOTAL_EDIT_CHARS}）`,
    )
  }

  return normalized
}

interface LineSpan {
  start: number
  contentEnd: number
  eol: "\r\n" | "\n" | ""
}

function parseLineSpans(text: string): LineSpan[] {
  const spans: LineSpan[] = []
  let lineStart = 0
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === "\r" && text[i + 1] === "\n") {
      spans.push({ start: lineStart, contentEnd: i, eol: "\r\n" })
      i += 2
      lineStart = i
    } else if (ch === "\n") {
      spans.push({ start: lineStart, contentEnd: i, eol: "\n" })
      i += 1
      lineStart = i
    } else {
      i += 1
    }
  }
  spans.push({ start: lineStart, contentEnd: text.length, eol: "" })
  return spans
}

function detectDominantEol(text: string): "\r\n" | "\n" {
  let crlf = 0
  let lfOnly = 0
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === "\n") {
      if (i > 0 && text[i - 1] === "\r") crlf += 1
      else lfOnly += 1
    }
  }
  return crlf > 0 && crlf >= lfOnly ? "\r\n" : "\n"
}

function normalizeEol(text: string, targetEol: "\r\n" | "\n"): string {
  return targetEol === "\r\n"
    ? text.replace(/\r?\n/g, "\r\n")
    : text.replace(/\r\n/g, "\n")
}

function findAllOccurrences(haystack: string, needle: string): number[] {
  const positions: number[] = []
  let pos = 0
  while (pos <= haystack.length) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) break
    positions.push(idx)
    pos = idx + 1
  }
  return positions
}

function resolveFindEditSpan(
  original: string,
  edit: { find: string; replace: string; occurrence?: number },
  index: number,
  dominantEol: "\r\n" | "\n",
): { index: number; start: number; end: number; replacement: string } {
  let effectiveFind = edit.find
  let positions = findAllOccurrences(original, effectiveFind)
  if (positions.length === 0) {
    const normalizedFind = normalizeEol(edit.find, dominantEol)
    if (normalizedFind !== edit.find) {
      effectiveFind = normalizedFind
      positions = findAllOccurrences(original, effectiveFind)
    }
  }
  if (positions.length === 0) {
    throw new Error(`draft.patch 拒绝：edits[${index}] 未在原草稿中找到匹配的 find 文本`)
  }
  const normalizedReplace = normalizeEol(edit.replace, dominantEol)
  if (edit.occurrence !== undefined) {
    if (edit.occurrence > positions.length) {
      throw new Error(
        `draft.patch 拒绝：edits[${index}] 的 occurrence=${edit.occurrence} 越界（共匹配 ${positions.length} 处）`,
      )
    }
    const start = positions[edit.occurrence - 1]!
    return { index, start, end: start + effectiveFind.length, replacement: normalizedReplace }
  }
  if (positions.length > 1) {
    throw new Error(
      `draft.patch 拒绝：edits[${index}] 匹配到 ${positions.length} 处文本，存在歧义；请指定 occurrence 或扩大 find 上下文`,
    )
  }
  const start = positions[0]!
  return { index, start, end: start + effectiveFind.length, replacement: normalizedReplace }
}

function applyDeterministicDraftPatch(original: string, edits: readonly DraftPatchEdit[]): string {
  const lineSpans = parseLineSpans(original)
  const dominantEol = detectDominantEol(original)
  const resolved: Array<{ index: number; start: number; end: number; replacement: string }> = []

  for (let i = 0; i < edits.length; i += 1) {
    const edit = edits[i]!
    if ("find" in edit) {
      resolved.push(resolveFindEditSpan(original, edit, i, dominantEol))
    } else {
      if (edit.startLine > lineSpans.length || edit.endLine > lineSpans.length) {
        throw new Error(
          `draft.patch 拒绝：edits[${i}] 行号范围 ${edit.startLine}..${edit.endLine} 越界（原草稿共 ${lineSpans.length} 行）`,
        )
      }
      const start = lineSpans[edit.startLine - 1]!.start
      const end = lineSpans[edit.endLine - 1]!.contentEnd
      resolved.push({
        index: i,
        start,
        end,
        replacement: normalizeEol(edit.replacement, dominantEol),
      })
    }
  }

  // 冲突检测：按起始偏移升序检查任意重叠区间（包含同起点重复区间）。
  const ascending = [...resolved].sort((a, b) => a.start - b.start || a.end - b.end)
  for (let i = 1; i < ascending.length; i += 1) {
    const prev = ascending[i - 1]!
    const curr = ascending[i]!
    if (curr.start < prev.end || (curr.start === prev.start && curr.end === prev.end)) {
      throw new Error(
        `DRAFT_PATCH_OVERLAPPING_EDITS: edits[${prev.index}] 与 edits[${curr.index}] 修改区间重叠，请合并或调整编辑`,
      )
    }
  }

  // 逆序应用：每个编辑偏移量都基于原始文本，逆序拼接保证零偏移漂移。
  const descending = [...ascending].reverse()
  let nextContent = original
  for (const span of descending) {
    nextContent = nextContent.slice(0, span.start) + span.replacement + nextContent.slice(span.end)
  }

  if (!nextContent.trim()) {
    throw new Error("draft.patch 拒绝：应用编辑后草稿正文不能为空")
  }
  if (nextContent.length > MAX_DRAFT_PATCH_RESULT_CHARS) {
    throw new Error(
      `draft.patch 拒绝：应用编辑后正文长度超过上限（${nextContent.length} > ${MAX_DRAFT_PATCH_RESULT_CHARS}）`,
    )
  }

  return nextContent
}

const NON_MISSING_STATUS_ERROR_RE =
  /\b(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS|INVALID_UTF8)\b|permission denied|access is denied|corrupt|invalid json|malformed json|json parse|failed to parse|unexpected token|unexpected end of json|syntaxerror/i

function isStrictMissingStatusError(err: unknown): boolean {
  if (err instanceof SyntaxError) return false
  const code =
    typeof err === "object" && err !== null && "code" in err
      ? String((err as { code?: unknown }).code ?? "")
      : ""
  if (code && /^(EACCES|EPERM|EBUSY|EMFILE|ENFILE|EIO|EISDIR|ENOSPC|EROFS)$/i.test(code)) {
    return false
  }
  if (NON_MISSING_STATUS_ERROR_RE.test(toErrorMessage(err))) return false
  return isFileNotFoundError(err)
}

async function loadStatusStrictForPatchFuse(
  projectPath: string,
  loader: (projectPath: string) => Promise<NovelSessionStatus | null>,
): Promise<NovelSessionStatus | null> {
  try {
    const status = await loader(projectPath)
    if (
      status !== null
      && typeof status === "object"
      && "corrupt" in (status as unknown as Record<string, unknown>)
      && Boolean((status as unknown as Record<string, unknown>).corrupt)
    ) {
      throw new Error(
        `HARD_FUSE_STATUS_UNREADABLE: draft.patch 检测到损坏的 .novel/status.json，拒绝归零修订计数绕过 HARD_FUSE_LIMIT (${HARD_FUSE_LIMIT})`,
      )
    }
    return status
  } catch (err) {
    if (isStrictMissingStatusError(err)) {
      return null
    }
    const detail = toErrorMessage(err)
    logger.error("mcp:draft.patch", "loadStatus failed before HARD_FUSE_LIMIT check (fail-closed)", {
      error: detail,
    })
    throw new Error(
      `HARD_FUSE_STATUS_UNREADABLE: draft.patch 读取 .novel/status.json 失败，拒绝归零修订计数绕过 HARD_FUSE_LIMIT (${HARD_FUSE_LIMIT}): ${detail}`,
    )
  }
}

async function loadPatchParentDraft(
  projectPath: string,
  draftId: string,
  deps: {
    listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
    readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  },
): Promise<{ parent: ChapterDraft; targetKey: string; preloadedDrafts?: ChapterDraft[] }> {
  let parent: ChapterDraft | null = null
  let preloadedDrafts: ChapterDraft[] | undefined
  if (deps.readDraft) {
    parent = await deps.readDraft(projectPath, draftId)
  } else {
    const listed = await deps.listDrafts(projectPath)
    preloadedDrafts = Array.isArray(listed) ? listed : []
    parent = preloadedDrafts.find((d) => d.id === draftId) ?? null
  }
  if (!parent) throw new Error(`找不到草稿：${draftId}`)
  if (parent.status !== "draft") {
    throw new Error(
      `draft.patch 拒绝：草稿 ${draftId} 当前状态为 ${parent.status}，仅允许对 status="draft" 的草稿执行局部修订`,
    )
  }
  const targetKey = externalDraftTargetKey(projectPath, parent.chapterName)
  return { parent, targetKey, ...(preloadedDrafts !== undefined ? { preloadedDrafts } : {}) }
}

async function loadDraftsForPatchConcurrency(
  projectPath: string,
  preloadedDrafts: ChapterDraft[] | undefined,
  listDrafts: (projectPath: string) => Promise<ChapterDraft[]>,
): Promise<ChapterDraft[]> {
  if (preloadedDrafts !== undefined) return preloadedDrafts
  try {
    const res = await listDrafts(projectPath)
    return Array.isArray(res) ? res : []
  } catch (err) {
    logger.warn("workflow-draft-tools", "draft.patch concurrency list fallback", {
      error: toErrorMessage(err),
    })
    return []
  }
}

async function verifyPatchFuseAndChecksum(
  projectPath: string,
  parent: ChapterDraft,
  targetKey: string,
  expectedSha256: string,
  loadStatus: (projectPath: string) => Promise<NovelSessionStatus | null>,
  campaignId?: string,
  loadCampaignQuota?: (projectPath: string, campaignId: string) => Promise<number | null | undefined>,
) {
  const existingStatus = await loadStatusStrictForPatchFuse(projectPath, loadStatus)
  const persistedRound = getExternalDraftRevisionCount(existingStatus, targetKey)
  const prevRound = Math.max(parent.revisionRound ?? 0, persistedRound)
  const fuseEval = await resolveChapterFuseEvaluation({
    projectPath,
    targetKey,
    currentRound: prevRound,
    status: existingStatus,
    ...(campaignId
      ? {
          campaignId,
          loadCampaignQuota:
            loadCampaignQuota
            ?? (async (pp, cid) => (await loadRemasterCampaign(pp, cid))?.quotaPerChapter ?? null),
        }
      : {}),
  })
  if (fuseEval.tripped) {
    throw new Error(
      `HARD_FUSE_LIMIT_EXCEEDED: 草稿 ${parent.id}（${targetKey}）${fuseEval.reason}（${prevRound}/${fuseEval.effectiveLimit}），必须暂停自动修订并交由人工仲裁`,
    )
  }
  const parentBodySha256 = await computeCheckpointDigest(parent.content)
  if (parentBodySha256 !== expectedSha256) {
    throw new Error(
      `DRAFT_SHA256_MISMATCH: 草稿 ${parent.id} 正文校验和不匹配（期望 ${expectedSha256}，实际 ${parentBodySha256}），请重新调用 draft.read`,
    )
  }
  return { prevRound, parentBodySha256, fuseEval }
}

function parsePatchStringArrayField(
  raw: unknown,
  field: string,
  toolName: string,
): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
    throw new Error(`${toolName} 的 ${field} 必须是字符串数组`)
  }
  return raw.map((item) => item.trim()).filter((item) => item.length > 0)
}

function parsePatchGuardArgs(
  params: Record<string, unknown>,
  toolName: string,
): { guardMode: DraftPatchGuardMode; allowDropAnchors?: string[]; requiredAnchors?: string[] } {
  let guardMode: DraftPatchGuardMode = "warn"
  if (params.guardMode !== undefined) {
    if (typeof params.guardMode !== "string" || !GUARD_MODE_VALUES.has(params.guardMode)) {
      throw new Error(`${toolName} 的 guardMode 必须是 "warn" | "strict" | "off"`)
    }
    guardMode = params.guardMode as DraftPatchGuardMode
  }
  const allowDropAnchors = parsePatchStringArrayField(params.allowDropAnchors, "allowDropAnchors", toolName)
  const requiredAnchors = parsePatchStringArrayField(params.requiredAnchors, "requiredAnchors", toolName)
  return {
    guardMode,
    ...(allowDropAnchors ? { allowDropAnchors } : {}),
    ...(requiredAnchors ? { requiredAnchors } : {}),
  }
}

async function loadOptionalCanonicalTermsForPatchGuard(
  projectPath: string,
  loader?: (projectPath: string) => Promise<CanonicalTermsStore | null>,
): Promise<CanonicalTermsStore | null> {
  if (!loader) return null
  try {
    return await loader(projectPath)
  } catch (err) {
    logger.warn("workflow-draft-tools", "draft.patch canonical terms guard fallback", {
      error: toErrorMessage(err),
    })
    return null
  }
}

function buildStrictGuardRejectedResult(params: {
  pp: string
  parent: ChapterDraft
  parentBodySha256: string
  prevRound: number
  fuseEval: Awaited<ReturnType<typeof resolveChapterFuseEvaluation>>
  note: string | null
  concurrencyWarning: SameChapterConcurrencyWarning | null
  guardReport: DraftPatchGuardReport
}): DraftPatchResult {
  const { pp, parent, parentBodySha256, prevRound, fuseEval, note, concurrencyWarning, guardReport } = params
  const remainingRounds = Math.max(0, fuseEval.effectiveLimit - prevRound)
  const reason = guardReport.rejection?.reason ?? "命中 F2 差分门阻断规则"
  return {
    rejected: true,
    rejection: guardReport.rejection,
    fuseConsumed: false,
    guardReport,
    draftId: parent.id,
    parentDraftId: parent.id,
    chapterName: parent.chapterName,
    chapterNumber: readDraftChapterNumber(parent.chapterName) ?? null,
    path: `${pp}/${DRAFTS_DIR}/${parent.id}.md`,
    revisionRound: prevRound,
    hardFuseLimit: fuseEval.effectiveLimit,
    baseFuseLimit: fuseEval.baseLimit,
    fuseExtensionRounds: fuseEval.extensionRounds,
    revisionTrajectory: fuseEval.trajectory,
    remainingRounds,
    bodySha256: parentBodySha256,
    parentBodySha256,
    chars: parent.content.length,
    deltaChars: 0,
    editsApplied: 0,
    note,
    concurrencyWarning,
    workflowHint: `draft.patch 已被差分门 (strict) 拒绝且未落盘，不扣减 HARD_FUSE_LIMIT（当前仍为第 ${prevRound}/${fuseEval.effectiveLimit} 轮）：${reason}。请缩小改动半径、保留锚点或显式传入 allowDropAnchors 后重试。`,
  }
}

function parsePatchLeaseArgs(
  params: Record<string, unknown>,
  toolName: string,
): { leaseHolder?: string; leaseEtag?: string } {
  const out: { leaseHolder?: string; leaseEtag?: string } = {}
  for (const field of ["leaseHolder", "leaseEtag"] as const) {
    if (params[field] === undefined) continue
    if (typeof params[field] !== "string" || params[field].trim() === "") {
      throw new Error(`${toolName} 的 ${field} 必须是非空字符串`)
    }
    out[field] = params[field].trim()
  }
  return out
}

function parsePatchCampaignId(params: Record<string, unknown>, toolName: string): string | undefined {
  const raw = params.campaignId
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== "string") {
    throw new Error(`${toolName} 的 campaignId 必须是 1..128 位单行非空字符串`)
  }
  const trimmed = raw.trim()
  if (trimmed.length < 1 || trimmed.length > 128 || /[\r\n]/.test(trimmed)) {
    throw new Error(`${toolName} 的 campaignId 必须是 1..128 位单行非空字符串`)
  }
  return trimmed
}

async function assertPatchChapterLease(
  projectPath: string,
  chapterName: string,
  leaseArgs: { leaseHolder?: string; leaseEtag?: string },
  checkLease?: typeof assertLeaseWritable,
): Promise<void> {
  if (!checkLease) return
  const chapterNum = readDraftChapterNumber(chapterName)
  if (chapterNum === undefined) return
  const res = await checkLease(projectPath, {
    resource: `chapter:${chapterNum}`,
    ...(leaseArgs.leaseHolder ? { holder: leaseArgs.leaseHolder } : {}),
    ...(leaseArgs.leaseEtag ? { etag: leaseArgs.leaseEtag } : {}),
  })
  if (!res.ok) {
    throw new Error(
      `LEASE_CONFLICT: 章节资源 ${res.resource} 已被 ${res.activeLease.holder} 持有（expiresAt=${res.activeLease.expiresAt}），请先获取或释放租约`,
    )
  }
}

function buildPatchSuccessResult(params: {
  created: ChapterDraft
  parent: ChapterDraft
  draftPath: string
  nextRound: number
  fuseEval: Awaited<ReturnType<typeof resolveChapterFuseEvaluation>>
  bodySha256: string
  parentBodySha256: string
  nextContent: string
  editsApplied: number
  note: string | null
  concurrencyWarning: SameChapterConcurrencyWarning | null
  guardReport: DraftPatchGuardReport
}): DraftPatchResult {
  const {
    created,
    parent,
    draftPath,
    nextRound,
    fuseEval,
    bodySha256,
    parentBodySha256,
    nextContent,
    editsApplied,
    note,
    concurrencyWarning,
    guardReport,
  } = params
  const remainingRounds = Math.max(0, fuseEval.effectiveLimit - nextRound)
  const concurrencySuffix = concurrencyWarning ? `（并发预警：${concurrencyWarning.message}）` : ""
  const guardWarnSuffix = guardReport.violations.length > 0
    ? `（差分门诊断：${guardReport.violations.map((v) => v.code).join(", ")}）`
    : ""
  return {
    rejected: false,
    rejection: null,
    fuseConsumed: true,
    guardReport,
    draftId: created.id,
    parentDraftId: parent.id,
    chapterName: created.chapterName,
    chapterNumber: readDraftChapterNumber(created.chapterName) ?? null,
    path: draftPath,
    revisionRound: nextRound,
    hardFuseLimit: fuseEval.effectiveLimit,
    baseFuseLimit: fuseEval.baseLimit,
    fuseExtensionRounds: fuseEval.extensionRounds,
    revisionTrajectory: fuseEval.trajectory,
    remainingRounds,
    bodySha256,
    parentBodySha256,
    chars: nextContent.length,
    deltaChars: nextContent.length - parent.content.length,
    editsApplied,
    note,
    concurrencyWarning,
    workflowHint: `修订稿 ${created.id}（第 ${nextRound}/${fuseEval.effectiveLimit} 轮，派生自 ${parent.id}）已写入待审区。下一步请调用 gate.check(action: "mechanical", draftId="${created.id}", detailLevel="compact") 复检，再调用 draft.record_review 记录门控结论。${concurrencySuffix}${guardWarnSuffix}`,
  }
}

async function executeLockedDraftPatch(params: {
  projectPath: string
  pp: string
  parent: ChapterDraft
  targetKey: string
  preloadedDrafts: ChapterDraft[] | undefined
  expectedSha256: string
  edits: readonly DraftPatchEdit[]
  note: string | null
  campaignId?: string
  loadCampaignQuota?: (projectPath: string, campaignId: string) => Promise<number | null | undefined>
  leaseArgs: { leaseHolder?: string; leaseEtag?: string }
  guardArgs: { guardMode: DraftPatchGuardMode; allowDropAnchors?: string[]; requiredAnchors?: string[] }
  checkLease?: typeof assertLeaseWritable
  canonicalTermsLoader?: (projectPath: string) => Promise<CanonicalTermsStore | null>
  deps: {
    listDrafts: (projectPath: string) => Promise<ChapterDraft[]>
    writeDraft: typeof writeDraft
    loadStatus: (projectPath: string) => Promise<NovelSessionStatus | null>
    syncExternalDraft: typeof syncExternalDraftToSessionStatus
  }
}): Promise<DraftPatchResult> {
  const { projectPath, pp, parent, targetKey, preloadedDrafts, expectedSha256, edits, note, campaignId, loadCampaignQuota, leaseArgs, guardArgs, checkLease, canonicalTermsLoader, deps } = params
  await assertPatchChapterLease(projectPath, parent.chapterName, leaseArgs, checkLease)
  const { prevRound, parentBodySha256, fuseEval } = await verifyPatchFuseAndChecksum(
    projectPath,
    parent,
    targetKey,
    expectedSha256,
    deps.loadStatus,
    campaignId,
    loadCampaignQuota,
  )
  const allDraftsForConcurrency = await loadDraftsForPatchConcurrency(projectPath, preloadedDrafts, deps.listDrafts)
  const concurrencyWarning = await assessDraftPatchConcurrency({
    projectPath,
    targetKey,
    parent,
    drafts: allDraftsForConcurrency,
  })

  const nextContent = applyDeterministicDraftPatch(parent.content, edits)
  const canonicalTerms = guardArgs.guardMode !== "off"
    ? await loadOptionalCanonicalTermsForPatchGuard(projectPath, canonicalTermsLoader)
    : null
  const guardReport = evaluateDraftPatchGuard({
    originalContent: parent.content,
    patchedContent: nextContent,
    mode: guardArgs.guardMode,
    ...(guardArgs.allowDropAnchors ? { allowDropAnchors: guardArgs.allowDropAnchors } : {}),
    ...(guardArgs.requiredAnchors ? { requiredAnchors: guardArgs.requiredAnchors } : {}),
    ...(canonicalTerms ? { canonicalTerms } : {}),
  })
  if (guardReport.blocked) {
    return buildStrictGuardRejectedResult({ pp, parent, parentBodySha256, prevRound, fuseEval, note, concurrencyWarning, guardReport })
  }

  const nextRound = prevRound + 1
  const nextSourceConversationId =
    typeof parent.sourceConversationId === "string" && parent.sourceConversationId.startsWith("acp:")
      ? parent.sourceConversationId
      : "mcp:draft.patch"
  const created = await deps.writeDraft(projectPath, parent.chapterName, nextContent, {
    sourceConversationId: nextSourceConversationId,
    parentDraftId: parent.id,
    revisionRound: nextRound,
  })
  const draftPath = `${pp}/${DRAFTS_DIR}/${created.id}.md`
  try {
    await deps.syncExternalDraft({
      projectPath,
      draftId: created.id,
      draftPath,
      chapterName: created.chapterName,
      chapterNumber: readDraftChapterNumber(created.chapterName),
      targetKey,
      revisionRound: nextRound,
      sourceConversationId: nextSourceConversationId,
    })
  } catch (syncError) {
    const detail = toErrorMessage(syncError)
    logger.error("workflow-draft-tools", `draft.patch status.json sync failed (fail-closed, draft ${created.id}): ${detail}`)
    throw new Error(
      `HARD_FUSE_STATUS_SYNC_FAILED: 修订稿 ${created.id} 已写入但同步修订计数至 .novel/status.json 失败，拒绝返回成功 draftId 以防绕过 HARD_FUSE_LIMIT (${HARD_FUSE_LIMIT}): ${detail}`,
    )
  }
  const bodySha256 = await computeCheckpointDigest(nextContent)
  return buildPatchSuccessResult({
    created,
    parent,
    draftPath,
    nextRound,
    fuseEval,
    bodySha256,
    parentBodySha256,
    nextContent,
    editsApplied: edits.length,
    note,
    concurrencyWarning,
    guardReport,
  })
}

export async function runDraftPatch(
  projectPath: string,
  params: Record<string, unknown> = {},
  depsOverrides?: Partial<DraftPatchDeps>,
): Promise<DraftPatchResult> {
  const toolName = "draft.patch"
  const pp = assertProjectPath(projectPath, toolName)
  assertObjectParams(params, DRAFT_PATCH_KEYS, toolName)

  const rawDraftId = params.draftId
  if (typeof rawDraftId !== "string" || !DRAFT_ID_PATTERN.test(rawDraftId.trim())) {
    throw new Error(`${toolName} 需要合法的 draftId（1-128 位字母、数字、下划线或连字符）`)
  }
  const draftId = rawDraftId.trim()

  const rawSha = params.expectedSha256
  if (typeof rawSha !== "string" || !SHA256_HEX_PATTERN.test(rawSha.trim())) {
    throw new Error(`${toolName} 需要合法的 64 位十六进制 expectedSha256（来自 draft.read bodySha256）`)
  }
  const expectedSha256 = rawSha.trim()

  const edits = normalizeDraftPatchEdits(params.edits)
  const leaseArgs = parsePatchLeaseArgs(params, toolName)
  const campaignId = parsePatchCampaignId(params, toolName)
  const guardArgs = parsePatchGuardArgs(params, toolName)
  const checkLease = depsOverrides?.assertLease ?? (depsOverrides ? undefined : assertLeaseWritable)
  const canonicalTermsLoader =
    depsOverrides?.loadCanonicalTerms ?? (depsOverrides ? undefined : loadCanonicalTerms)
  const loadCampaignQuota = depsOverrides?.loadCampaignQuota

  let note: string | null = null
  if (params.note !== undefined) {
    if (typeof params.note !== "string") {
      throw new Error(`${toolName} 的 note 必须是字符串`)
    }
    if (params.note.length > MAX_DRAFT_PATCH_NOTE_CHARS) {
      throw new Error(`${toolName} 的 note 超过 ${MAX_DRAFT_PATCH_NOTE_CHARS} 字符上限`)
    }
    note = params.note.trim() || null
  }

  const resolvedReadDraft =
    depsOverrides?.readDraft
    ?? (depsOverrides?.listDrafts === undefined ? readChapterDraftById : undefined)
  const deps: Omit<Required<DraftPatchDeps>, "readDraft" | "assertLease" | "loadCanonicalTerms" | "loadCampaignQuota"> & {
    readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  } = {
    listDrafts: depsOverrides?.listDrafts ?? listChapterDrafts,
    ...(resolvedReadDraft ? { readDraft: resolvedReadDraft } : {}),
    writeDraft: depsOverrides?.writeDraft ?? writeDraft,
    loadStatus: depsOverrides?.loadStatus ?? loadNovelSessionStatus,
    syncExternalDraft: depsOverrides?.syncExternalDraft ?? syncExternalDraftToSessionStatus,
  }

  // 与 draft-manager（acceptChapterDraft / discardChapterDraft / recordDraftAdoptionGate）共用同一草稿锁键，
  // 并在内层获取章节目标锁 draft-target（严格顺序 draft -> draft-target -> session-status，无死锁），
  // 确保多 Subagent 并发调用 chapter.write 与 draft.patch 时修订轮次计数与硬熔断严格串行。
  return withProjectLock(`draft:${pp}/${DRAFTS_DIR}/${draftId}.md`, async () => {
    const { parent, targetKey, preloadedDrafts } = await loadPatchParentDraft(projectPath, draftId, deps)

    return withProjectLock(`draft-target:${pp}:${targetKey}`, async () =>
      executeLockedDraftPatch({
        projectPath,
        pp,
        parent,
        targetKey,
        preloadedDrafts,
        expectedSha256,
        edits,
        note,
        ...(campaignId ? { campaignId } : {}),
        ...(loadCampaignQuota ? { loadCampaignQuota } : {}),
        leaseArgs,
        guardArgs,
        checkLease,
        canonicalTermsLoader,
        deps,
      }),
    )
  })
}
