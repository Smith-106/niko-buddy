// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * MainControl 草稿微创读写与差异比对工具（对齐 MCP writer-sub 的 draft.list / draft.read / draft.diff / draft.patch）。
 *
 * 硬边界：
 * - 严格 Draft-first：绝不暴露 draft.accept，绝不直写正式章节；
 * - `patch_draft` 强制 `expectedSha256` 乐观并发校验与 `HARD_FUSE_LIMIT=5` 熔断，派生新草稿并重置门控为 `unassessed`；
 * - 底层 `@/lib/mcp/*` 全部按需动态导入，零静态循环依赖。
 */

import type { DraftPatchDeps, DraftPatchResult } from "@/lib/mcp/draft-patch-tool"
import type { DraftDiffResult } from "@/lib/mcp/phase3-read-tools-diff"
import { listChapterDrafts, readChapterDraftById } from "../chapter/draft-manager"
import type { ChapterDraft } from "../lifecycle-types"
import { formatMainControlMcpOutput } from "./main-control-mcp-tools-shared"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"

const DEFAULT_DRAFT_LIST_LIMIT = 30
const MAX_DRAFT_LIST_LIMIT = 100
const DEFAULT_DRAFT_READ_LINES = 200
const MAX_DRAFT_READ_LINES = 500
export const DRAFT_STATUS_FILTER_VALUES = [
  "all",
  "draft",
  "confirming",
  "saving",
  "saved",
  "failed",
] as const
const DRAFT_STATUS_FILTERS = new Set<string>(DRAFT_STATUS_FILTER_VALUES)

export interface SurgicalDraftDeps {
  listDrafts?: (projectPath: string) => Promise<ChapterDraft[]>
  readDraft?: (projectPath: string, draftId: string) => Promise<ChapterDraft | null>
  runDraftDiff?: (projectPath: string, params?: Record<string, unknown>) => Promise<DraftDiffResult>
  runDraftPatch?: (
    projectPath: string,
    params?: Record<string, unknown>,
    depsOverrides?: Partial<DraftPatchDeps>,
  ) => Promise<DraftPatchResult>
}

function asNonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function asClampedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

/** 只读列出待审/历史草稿元数据（零 LLM、零写盘）。 */
export async function handleSurgicalListDrafts(
  projectPath: string,
  params: Record<string, unknown>,
  deps: SurgicalDraftDeps = {},
): Promise<string> {
  const rawStatus = asNonEmptyStr(params.status) ?? "draft"
  if (!DRAFT_STATUS_FILTERS.has(rawStatus)) {
    return `错误：list_drafts 的 status 仅支持 ${DRAFT_STATUS_FILTER_VALUES.join(" / ")}，收到「${rawStatus}」。`
  }
  const offset = asClampedInt(params.offset, 0, 0, 10_000)
  const limit = asClampedInt(params.limit, DEFAULT_DRAFT_LIST_LIMIT, 1, MAX_DRAFT_LIST_LIMIT)
  const listFn = deps.listDrafts ?? listChapterDrafts
  const all = await listFn(projectPath)
  const filtered = rawStatus === "all" ? all : all.filter((d) => d.status === rawStatus)
  const page = filtered.slice(offset, offset + limit)
  return formatMainControlMcpOutput({
    ok: true,
    action: "list_drafts",
    statusFilter: rawStatus,
    total: filtered.length,
    offset,
    limit,
    hasMore: offset + page.length < filtered.length,
    drafts: page.map((d) => ({
      draftId: d.id,
      chapterName: d.chapterName,
      status: d.status,
      chars: d.content.length,
      revisionRound: d.revisionRound ?? 0,
      parentDraftId: d.parentDraftId ?? null,
      adoptionGateStatus: d.adoptionGate?.status ?? "unassessed",
      createdAt: d.createdAt,
    })),
  })
}

/** 只读按行分页读取草稿正文并返回 `bodySha256`（供 `patch_draft` 并发校验）。 */
export async function handleSurgicalReadDraft(
  projectPath: string,
  params: Record<string, unknown>,
  deps: SurgicalDraftDeps = {},
): Promise<string> {
  const draftId = asNonEmptyStr(params.draftId)
  if (!draftId) {
    return "错误：read_draft 必须提供 draftId。"
  }
  const readFn = deps.readDraft ?? readChapterDraftById
  const draft = await readFn(projectPath, draftId)
  if (!draft) {
    return `错误：未找到草稿 ${draftId}。`
  }
  const lines = draft.content.split(/\r?\n/)
  const offset = asClampedInt(params.offset, 1, 1, Math.max(1, lines.length))
  const limit = asClampedInt(params.limit, DEFAULT_DRAFT_READ_LINES, 1, MAX_DRAFT_READ_LINES)
  const slice = lines.slice(offset - 1, offset - 1 + limit)
  const bodySha256 = await computeCheckpointDigest(draft.content)
  return formatMainControlMcpOutput({
    ok: true,
    action: "read_draft",
    draftId: draft.id,
    chapterName: draft.chapterName,
    status: draft.status,
    revisionRound: draft.revisionRound ?? 0,
    parentDraftId: draft.parentDraftId ?? null,
    adoptionGate: draft.adoptionGate ?? { status: "unassessed" },
    bodySha256,
    totalChars: draft.content.length,
    totalLines: lines.length,
    offset,
    returnedLines: slice.length,
    hasMore: offset - 1 + slice.length < lines.length,
    content: slice.join("\n"),
  })
}

/** 只读行级草稿差异比对（复用 MCP `draft.diff`）。 */
export async function handleSurgicalDiffDraft(
  projectPath: string,
  params: Record<string, unknown>,
  deps: SurgicalDraftDeps = {},
): Promise<string> {
  const draftId = asNonEmptyStr(params.draftId)
  if (!draftId) {
    return "错误：diff_draft 必须提供 draftId。"
  }
  const diffFn = deps.runDraftDiff ?? (await import("@/lib/mcp/phase3-read-tools-diff")).runDraftDiff
  const cleanParams: Record<string, unknown> = { draftId }
  const againstDraftId = asNonEmptyStr(params.againstDraftId)
  if (againstDraftId) cleanParams.againstDraftId = againstDraftId
  if (typeof params.contextLines === "number") cleanParams.contextLines = params.contextLines
  if (typeof params.maxChars === "number") cleanParams.maxChars = params.maxChars
  const diff = await diffFn(projectPath, cleanParams)
  return formatMainControlMcpOutput({
    ok: true,
    action: "diff_draft",
    ...diff,
  })
}

/** 确定性草稿微创修订（复用 MCP `draft.patch`，派生新草稿并强制 `expectedSha256` 与 `HARD_FUSE_LIMIT=5`）。 */
export async function handleSurgicalPatchDraft(
  projectPath: string,
  params: Record<string, unknown>,
  deps: SurgicalDraftDeps = {},
): Promise<string> {
  const draftId = asNonEmptyStr(params.draftId)
  const expectedSha256 = asNonEmptyStr(params.expectedSha256)
  if (!draftId) {
    return "错误：patch_draft 必须提供 draftId。"
  }
  if (!expectedSha256) {
    return "错误：patch_draft 必须提供 expectedSha256（请先调用 read_draft 获取 bodySha256）。"
  }
  if (!Array.isArray(params.edits) || params.edits.length === 0) {
    return "错误：patch_draft 必须提供非空 edits 数组（find/replace 或 startLine/endLine/replacement）。"
  }
  const patchFn = deps.runDraftPatch ?? (await import("@/lib/mcp/draft-patch-tool")).runDraftPatch
  const cleanParams: Record<string, unknown> = {
    draftId,
    expectedSha256,
    edits: params.edits,
  }
  if (typeof params.note === "string") {
    cleanParams.note = params.note
  }
  const result = await patchFn(projectPath, cleanParams)
  return formatMainControlMcpOutput({
    ok: true,
    action: "patch_draft",
    draftOnly: true,
    manualAdoptRequired: true,
    ...result,
  })
}
