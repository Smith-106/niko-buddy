// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * draft-cherry-pick.ts — `.qm-drafts/` 多稿血缘树与段落级 Cherry-Pick 拼装引擎（#189.1）。
 *
 * 硬边界（Draft-first）：
 * - 基于既有 `ChapterDraft.parentDraftId` / `revisionRound` / `baseSnapshotId` 构建无环血缘森林；
 * - 支持跨多份草稿按任意顺序勾选段落拼装；
 * - 提交时**只能**调用 `writeDraft` 生成新的 `pending`（`status: "draft"`, `adoptionGate: "unassessed"`）修订草稿，
 *   绝不直写正式章节文件。
 */

import { parseFrontmatter } from "@/lib/frontmatter"
import type { ChapterDraft } from "../lifecycle-types"
import { writeDraft } from "./draft-manager"

export interface DraftLineageNode {
  readonly draft: ChapterDraft
  readonly parentId: string | null
  readonly depth: number
  readonly children: readonly DraftLineageNode[]
  readonly cycleBroken?: boolean
  readonly missingParentId?: string
}

export interface DraftLineageTreeResult {
  readonly roots: readonly DraftLineageNode[]
  readonly orderedIds: readonly string[]
  readonly brokenCycleIds: readonly string[]
  readonly orphanDraftIds: readonly string[]
}

export interface DraftParagraphSegment {
  readonly index: number
  readonly text: string
  readonly charCount: number
}

export interface CherryPickSelection {
  readonly draftId: string
  readonly paragraphIndex: number
}

export interface CherryPickAssemblyResult {
  readonly content: string
  readonly paragraphCount: number
  readonly totalChars: number
  readonly sourceDraftIds: readonly string[]
  readonly missingSelections: readonly CherryPickSelection[]
}

export interface CommitCherryPickDeps {
  readonly writeDraft?: typeof writeDraft
}

export interface CommitCherryPickInput {
  readonly projectPath: string
  readonly chapterName: string
  readonly drafts: readonly ChapterDraft[]
  readonly selections: readonly CherryPickSelection[]
  readonly primaryParentDraftId?: string
  readonly sourceConversationId?: string
}

export interface CommitCherryPickResult {
  readonly draft: ChapterDraft
  readonly assembly: CherryPickAssemblyResult
  readonly parentDraftId: string
  readonly revisionRound: number
  readonly baseSnapshotId?: string
}

function compareDraftOrder(a: ChapterDraft, b: ChapterDraft): number {
  const timeDiff = a.createdAt - b.createdAt
  if (timeDiff !== 0) return timeDiff
  const roundDiff = (a.revisionRound ?? 0) - (b.revisionRound ?? 0)
  if (roundDiff !== 0) return roundDiff
  return a.id.localeCompare(b.id)
}

function extractFrontmatterAndBody(content: string): { rawBlock: string; body: string } {
  const normalized = content.replace(/^\uFEFF/, "")
  const parsed = parseFrontmatter(normalized)
  if (parsed.rawBlock.length > 0) {
    return { rawBlock: parsed.rawBlock, body: parsed.body }
  }
  return { rawBlock: "", body: normalized }
}

/** 将草稿正文拆分为可独立勾选的段落列表（自动剥离 YAML Frontmatter；空行分段过少时回退按单换行分段）。 */
export function splitDraftIntoParagraphs(content: string): DraftParagraphSegment[] {
  const { body } = extractFrontmatterAndBody(content)
  const trimmed = body.trim()
  if (!trimmed) return []
  const blankLineParts = trimmed
    .split(/\r?\n[ \t]*\r?\n+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  const singleLineParts = trimmed
    .split(/\r?\n+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
  const useSingleNewline =
    singleLineParts.length > blankLineParts.length
    && (
      blankLineParts.length <= 1
      || (blankLineParts.length <= 2 && singleLineParts.length >= blankLineParts.length + 2)
      || (
        singleLineParts.length >= blankLineParts.length * 2
        && blankLineParts.some(
          (part) => part.split(/\r?\n+/).filter((line) => line.trim().length > 0).length >= 3,
        )
      )
    )
  const chosenParts = useSingleNewline ? singleLineParts : blankLineParts
  return chosenParts.map((clean, index) => ({
    index,
    text: clean,
    charCount: clean.replace(/\s+/g, "").length,
  }))
}

function resolveCycleBreakNodes(
  byId: ReadonlyMap<string, ChapterDraft>,
  sortedDrafts: readonly ChapterDraft[],
): {
  parentById: Map<string, string | null>
  brokenCycleIds: Set<string>
  orphanDraftIds: Set<string>
  missingParentById: Map<string, string>
} {
  const parentById = new Map<string, string | null>()
  const brokenCycleIds = new Set<string>()
  const orphanDraftIds = new Set<string>()
  const missingParentById = new Map<string, string>()

  for (const draft of sortedDrafts) {
    const rawParent = draft.parentDraftId?.trim() || null
    if (!rawParent) {
      parentById.set(draft.id, null)
    } else if (rawParent === draft.id) {
      parentById.set(draft.id, null)
      brokenCycleIds.add(draft.id)
    } else if (!byId.has(rawParent)) {
      parentById.set(draft.id, null)
      orphanDraftIds.add(draft.id)
      missingParentById.set(draft.id, rawParent)
    } else {
      parentById.set(draft.id, rawParent)
    }
  }

  // 检测并断开所有多节点闭环（始终选择环中时间最早/ID 最小的节点断边为根，保证确定性）。
  const state = new Map<string, "visiting" | "done">()
  for (const draft of sortedDrafts) {
    if (state.get(draft.id) === "done") continue
    const chain: string[] = []
    const indexInChain = new Map<string, number>()
    let cursor: string | null = draft.id
    while (cursor !== null && state.get(cursor) !== "done") {
      const seenAt = indexInChain.get(cursor)
      if (seenAt !== undefined) {
        const cycleIds = chain.slice(seenAt)
        const breakTarget = cycleIds
          .map((id) => byId.get(id)!)
          .sort(compareDraftOrder)[0]!.id
        parentById.set(breakTarget, null)
        brokenCycleIds.add(breakTarget)
        break
      }
      indexInChain.set(cursor, chain.length)
      chain.push(cursor)
      state.set(cursor, "visiting")
      cursor = parentById.get(cursor) ?? null
    }
    for (const id of chain) state.set(id, "done")
  }

  return { parentById, brokenCycleIds, orphanDraftIds, missingParentById }
}

function buildSubtreeNode(params: {
  id: string
  depth: number
  byId: ReadonlyMap<string, ChapterDraft>
  parentById: ReadonlyMap<string, string | null>
  childrenById: ReadonlyMap<string, string[]>
  brokenCycleIds: ReadonlySet<string>
  missingParentById: ReadonlyMap<string, string>
  orderedIds: string[]
}): DraftLineageNode {
  const { id, depth, byId, parentById, childrenById, brokenCycleIds, missingParentById, orderedIds } = params
  orderedIds.push(id)
  const childIds = childrenById.get(id) ?? []
  const children = childIds.map((childId) =>
    buildSubtreeNode({
      id: childId,
      depth: depth + 1,
      byId,
      parentById,
      childrenById,
      brokenCycleIds,
      missingParentById,
      orderedIds,
    }),
  )
  const missingParentId = missingParentById.get(id)
  return {
    draft: byId.get(id)!,
    parentId: parentById.get(id) ?? null,
    depth,
    children,
    ...(brokenCycleIds.has(id) ? { cycleBroken: true } : {}),
    ...(missingParentId ? { missingParentId } : {}),
  }
}

/** 基于 `parentDraftId` 构建确定性草稿血缘树（带自环/多节点环检测与缺失父节点保护）。 */
export function buildDraftLineageTree(drafts: readonly ChapterDraft[]): DraftLineageTreeResult {
  if (drafts.length === 0) {
    return { roots: [], orderedIds: [], brokenCycleIds: [], orphanDraftIds: [] }
  }
  const byId = new Map<string, ChapterDraft>()
  for (const draft of drafts) {
    if (!byId.has(draft.id)) byId.set(draft.id, draft)
  }
  const sortedDrafts = [...byId.values()].sort(compareDraftOrder)
  const { parentById, brokenCycleIds, orphanDraftIds, missingParentById } = resolveCycleBreakNodes(byId, sortedDrafts)

  const childrenById = new Map<string, string[]>()
  const rootIds: string[] = []
  for (const draft of sortedDrafts) {
    const parentId = parentById.get(draft.id) ?? null
    if (parentId === null) {
      rootIds.push(draft.id)
    } else {
      const list = childrenById.get(parentId) ?? []
      list.push(draft.id)
      childrenById.set(parentId, list)
    }
  }

  const orderedIds: string[] = []
  const roots = rootIds.map((rootId) =>
    buildSubtreeNode({
      id: rootId,
      depth: 0,
      byId,
      parentById,
      childrenById,
      brokenCycleIds,
      missingParentById,
      orderedIds,
    }),
  )

  return {
    roots,
    orderedIds,
    brokenCycleIds: [...brokenCycleIds],
    orphanDraftIds: [...orphanDraftIds],
  }
}

/** 按调用方给定的段落勾选序列从多份草稿中拼装正文（纯函数，保留选段顺序与主源 YAML Frontmatter）。 */
export function assembleCherryPickedDraft(
  drafts: readonly ChapterDraft[],
  selections: readonly CherryPickSelection[],
  primaryParentDraftId?: string,
): CherryPickAssemblyResult {
  const byId = new Map<string, ChapterDraft>()
  const segmentsByDraftId = new Map<string, DraftParagraphSegment[]>()
  for (const draft of drafts) {
    if (!byId.has(draft.id)) {
      byId.set(draft.id, draft)
      segmentsByDraftId.set(draft.id, splitDraftIntoParagraphs(draft.content))
    }
  }

  const pickedTexts: string[] = []
  const sourceDraftIds: string[] = []
  const seenSources = new Set<string>()
  const missingSelections: CherryPickSelection[] = []
  let totalChars = 0

  for (const sel of selections) {
    const segments = segmentsByDraftId.get(sel.draftId)
    const seg = segments && sel.paragraphIndex >= 0 ? segments[sel.paragraphIndex] : undefined
    if (!seg) {
      missingSelections.push(sel)
      continue
    }
    pickedTexts.push(seg.text)
    totalChars += seg.charCount
    if (!seenSources.has(sel.draftId)) {
      seenSources.add(sel.draftId)
      sourceDraftIds.push(sel.draftId)
    }
  }

  const bodyContent = pickedTexts.join("\n\n")
  const primaryDraft =
    (primaryParentDraftId ? byId.get(primaryParentDraftId) : undefined)
    ?? (sourceDraftIds[0] ? byId.get(sourceDraftIds[0]) : undefined)
  const primaryRawBlock =
    pickedTexts.length > 0 && primaryDraft
      ? extractFrontmatterAndBody(primaryDraft.content).rawBlock
      : ""

  return {
    content: primaryRawBlock ? `${primaryRawBlock}${bodyContent}` : bodyContent,
    paragraphCount: pickedTexts.length,
    totalChars,
    sourceDraftIds,
    missingSelections,
  }
}

/**
 * 将段落级 Cherry-Pick 拼装结果提交为新的待审草稿（Draft-first）：
 * - 强制经 `writeDraft` 落盘，状态为 `status: "draft"` 且 `adoptionGate: "unassessed"`；
 * - 绝不直写正式章节，绝不绕过采纳门控。
 */
export async function commitCherryPickAsPendingDraft(
  input: CommitCherryPickInput,
  deps?: CommitCherryPickDeps,
): Promise<CommitCherryPickResult> {
  const projectPath = input.projectPath.trim()
  const chapterName = input.chapterName.trim()
  if (!projectPath) throw new Error("commitCherryPickAsPendingDraft 需要有效的 projectPath")
  if (!chapterName) throw new Error("commitCherryPickAsPendingDraft 需要有效的 chapterName")
  if (input.selections.length === 0) throw new Error("请至少勾选一个段落后再生成待审草稿")

  const assembly = assembleCherryPickedDraft(input.drafts, input.selections, input.primaryParentDraftId)
  if (!assembly.content.trim()) {
    throw new Error("所选段落无法拼装出有效正文，请重新勾选")
  }

  const byId = new Map(input.drafts.map((d) => [d.id, d]))
  const primaryParent =
    (input.primaryParentDraftId ? byId.get(input.primaryParentDraftId) : undefined)
    ?? byId.get(assembly.sourceDraftIds[0]!)
  if (!primaryParent) {
    throw new Error("无法确定拼装草稿的父血缘节点")
  }

  let maxRound = primaryParent.revisionRound ?? 0
  for (const sourceId of assembly.sourceDraftIds) {
    const src = byId.get(sourceId)
    if (src && (src.revisionRound ?? 0) > maxRound) {
      maxRound = src.revisionRound ?? 0
    }
  }
  const revisionRound = maxRound + 1
  const baseSnapshotId = primaryParent.baseSnapshotId
  const writeDraftFn = deps?.writeDraft ?? writeDraft

  const created = await writeDraftFn(projectPath, chapterName, assembly.content, {
    sourceConversationId: input.sourceConversationId ?? "user:draft-cherry-pick",
    adoptionGate: "unassessed",
    parentDraftId: primaryParent.id,
    revisionRound,
    ...(baseSnapshotId ? { baseSnapshotId } : {}),
  })

  return {
    draft: created,
    assembly,
    parentDraftId: primaryParent.id,
    revisionRound,
    ...(baseSnapshotId ? { baseSnapshotId } : {}),
  }
}
