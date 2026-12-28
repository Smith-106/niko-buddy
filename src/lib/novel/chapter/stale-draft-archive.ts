// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

/**
 * stale-draft-archive.ts — Wave D 陈旧草稿安全分类与审计日志（严禁删除最新 ready 终稿）。
 *
 * 规则：
 * 1. 每章最新 1 份 `ready` 终稿（`!partial && (gate === "passed" || readyDraftIds.has(id))`）
 *    永久进入 `kept` 与 `protectedReadyIds`，绝不被归档或删除。
 * 2. 同章存在最新 `ready` 终稿时，其余全部早期未审/阻塞/被替代旧草稿一律归档；
 *    若存在更新于最新 `ready` 终稿的在写新稿，同时保护最新在写稿与最新 `ready` 终稿。
 * 3. 无 `ready` 终稿但该章已落盘正式章且启用 `archiveUnreviewedForFormalChapters` 时，
 *    归档该章全部早期未审旧草稿。
 * 4. 所有归档动作以 JSONL 形式追加至 `.qm-drafts/archive-audit.jsonl`（原位标记 `failed`，零物理删文件）。
 */

import { normalizePath } from "@/lib/path-utils"
import { logger, toErrorMessage } from "@/lib/utils"
import { DRAFTS_DIR, type ChapterDraft, type DraftGateStatus } from "../lifecycle-types"

export type StaleDraftArchiveReason =
  | "early_unreviewed_superseded_by_ready"
  | "superseded_by_newer_ready"
  | "early_unreviewed_superseded"
  | "superseded_by_newer_draft"
  | "early_unreviewed_obsolete_formal"
  | "manual_archive"

export interface ArchiveStaleDraftAuditRecord {
  timestamp: string
  draftId: string
  chapterName: string
  targetKey: string
  previousGateStatus: DraftGateStatus
  reason: StaleDraftArchiveReason
  supersededByDraftId?: string
  actor: string
}

export interface StaleDraftClassificationItem {
  draft: ChapterDraft
  targetKey: string
  previousGateStatus: DraftGateStatus
  reason: StaleDraftArchiveReason
  supersededByDraftId?: string
}

export interface StaleDraftClassificationResult {
  toArchive: StaleDraftClassificationItem[]
  kept: ChapterDraft[]
  protectedReadyIds: string[]
  skippedIds: string[]
}

export interface ClassifyStaleDraftsOptions {
  keepLatestPerChapter?: number
  targetKey?: string
  readyDraftIds?: ReadonlySet<string>
  formalChapterNumbers?: ReadonlySet<number>
  formalChapterUpdatedAtMs?: ReadonlyMap<number, number>
  archiveUnreviewedForFormalChapters?: boolean
}

export interface StaleDraftClassificationDeps {
  getTargetKey: (projectPath: string, chapterName: string) => string
  getGateStatus: (draft: ChapterDraft) => DraftGateStatus
  readChapterNumber: (chapterName: string) => number | undefined
}

function compareDraftsNewestFirst(a: ChapterDraft, b: ChapterDraft): number {
  return (
    b.createdAt - a.createdAt
    || (b.revisionRound ?? 0) - (a.revisionRound ?? 0)
    || b.id.localeCompare(a.id)
  )
}

function isReadyFinalDraft(
  draft: ChapterDraft,
  gateStatus: DraftGateStatus,
  readyDraftIds?: ReadonlySet<string>,
): boolean {
  if (draft.partial === true) return false
  return gateStatus === "passed" || Boolean(readyDraftIds?.has(draft.id))
}

function classifySingleChapterBucket(
  targetKey: string,
  bucket: readonly ChapterDraft[],
  keepCount: number,
  options: ClassifyStaleDraftsOptions,
  deps: StaleDraftClassificationDeps,
  latestSavedCreatedAt: number,
  out: StaleDraftClassificationResult,
): void {
  const sorted = [...bucket].sort(compareDraftsNewestFirst)
  const latest = sorted[0]!
  const latestReady = sorted.find((d) =>
    isReadyFinalDraft(d, deps.getGateStatus(d), options.readyDraftIds),
  )

  if (latestReady) {
    out.protectedReadyIds.push(latestReady.id)
    const keepSet = new Set<string>([latestReady.id])
    // 若存在比最新 ready 终稿更新的在写草稿，同时保护最新在写稿，避免误伤进行中的重写
    if (latest.id !== latestReady.id) {
      keepSet.add(latest.id)
    }
    for (const draft of sorted) {
      if (keepSet.has(draft.id)) {
        out.kept.push(draft)
        continue
      }
      const gate = deps.getGateStatus(draft)
      out.toArchive.push({
        draft,
        targetKey,
        previousGateStatus: gate,
        reason:
          gate === "passed"
            ? "superseded_by_newer_ready"
            : "early_unreviewed_superseded_by_ready",
        supersededByDraftId: latestReady.id,
      })
    }
    return
  }

  const chapterNumber = deps.readChapterNumber(latest.chapterName)
  const hasFormalChapter =
    options.archiveUnreviewedForFormalChapters === true
    && chapterNumber !== undefined
    && Boolean(options.formalChapterNumbers?.has(chapterNumber))

  if (hasFormalChapter) {
    const formalCutoffMs = Math.max(
      latestSavedCreatedAt,
      options.formalChapterUpdatedAtMs?.get(chapterNumber) ?? 0,
    )
    for (const draft of sorted) {
      const gate = deps.getGateStatus(draft)
      // 保护已通过门控的草稿，以及创建时间晚于已转正正式章的在写重写草稿（Issue #53）
      if (gate === "passed" || (formalCutoffMs > 0 && draft.createdAt > formalCutoffMs)) {
        out.kept.push(draft)
        continue
      }
      out.toArchive.push({
        draft,
        targetKey,
        previousGateStatus: gate,
        reason: "early_unreviewed_obsolete_formal",
      })
    }
    return
  }

  for (const kept of sorted.slice(0, keepCount)) {
    out.kept.push(kept)
  }
  for (const stale of sorted.slice(keepCount)) {
    const gate = deps.getGateStatus(stale)
    out.toArchive.push({
      draft: stale,
      targetKey,
      previousGateStatus: gate,
      reason:
        gate === "passed" ? "superseded_by_newer_draft" : "early_unreviewed_superseded",
      supersededByDraftId: latest.id,
    })
  }
}

function recordLatestSavedDraftTimestamp(
  projectPath: string,
  draft: ChapterDraft,
  deps: StaleDraftClassificationDeps,
  latestSavedCreatedAtByKey: Map<string, number>,
): void {
  if (draft.status !== "saved") return
  try {
    const savedKey = deps.getTargetKey(projectPath, draft.chapterName)
    const prev = latestSavedCreatedAtByKey.get(savedKey) ?? 0
    if (draft.createdAt > prev) {
      latestSavedCreatedAtByKey.set(savedKey, draft.createdAt)
    }
  } catch (err) {
    logger.warn("stale-draft-archive", "skip saved draft with invalid chapterName when computing formal cutoff", {
      draftId: draft.id,
      error: toErrorMessage(err),
    })
  }
}

/** 安全分类陈旧草稿（纯函数、零 I/O）。 */
export function classifyStaleChapterDrafts(
  projectPath: string,
  drafts: readonly ChapterDraft[],
  options: ClassifyStaleDraftsOptions | undefined,
  deps: StaleDraftClassificationDeps,
): StaleDraftClassificationResult {
  const safeOpts = options ?? {}
  const rawKeep = safeOpts.keepLatestPerChapter ?? 1
  const keepCount = Math.max(1, Math.min(5, Number.isFinite(rawKeep) ? Math.floor(rawKeep) : 1))
  const filterKey = safeOpts.targetKey?.trim() || undefined

  const groups = new Map<string, ChapterDraft[]>()
  const latestSavedCreatedAtByKey = new Map<string, number>()
  const out: StaleDraftClassificationResult = {
    toArchive: [],
    kept: [],
    protectedReadyIds: [],
    skippedIds: [],
  }

  for (const draft of drafts) {
    if (draft.status !== "draft") {
      out.skippedIds.push(draft.id)
      recordLatestSavedDraftTimestamp(projectPath, draft, deps, latestSavedCreatedAtByKey)
      continue
    }
    let key: string
    try {
      key = deps.getTargetKey(projectPath, draft.chapterName)
    } catch (err) {
      logger.warn("stale-draft-archive", "skip draft with invalid chapterName during stale classification", {
        draftId: draft.id,
        error: toErrorMessage(err),
      })
      out.skippedIds.push(draft.id)
      continue
    }
    if (filterKey && key !== filterKey) {
      out.skippedIds.push(draft.id)
      continue
    }
    const bucket = groups.get(key) ?? []
    bucket.push(draft)
    groups.set(key, bucket)
  }

  for (const [key, bucket] of groups.entries()) {
    classifySingleChapterBucket(
      key,
      bucket,
      keepCount,
      safeOpts,
      deps,
      latestSavedCreatedAtByKey.get(key) ?? 0,
      out,
    )
  }

  return out
}

const STALE_DRAFT_ARCHIVE_AUDIT_FILE = "archive-audit.jsonl"

function staleDraftArchiveAuditPath(projectPath: string): string {
  return `${normalizePath(projectPath).replace(/\/+$/, "")}/${DRAFTS_DIR}/${STALE_DRAFT_ARCHIVE_AUDIT_FILE}`
}

/** 原子追加陈旧草稿批量归档审计记录（写失败仅告警不回滚已归档状态）。 */
export async function appendStaleDraftArchiveAuditLog(
  projectPath: string,
  records: readonly ArchiveStaleDraftAuditRecord[],
  io: {
    fileExists: (path: string) => Promise<boolean>
    readFile: (path: string) => Promise<string>
    writeFileAtomic: (path: string, content: string) => Promise<void>
  },
): Promise<string | undefined> {
  if (records.length === 0) return undefined
  const logPath = staleDraftArchiveAuditPath(projectPath)
  try {
    const existing = (await io.fileExists(logPath)) ? await io.readFile(logPath) : ""
    const lines = records.map((r) => JSON.stringify(r)).join("\n")
    const next = existing.trim() ? `${existing.replace(/\s*$/, "")}\n${lines}\n` : `${lines}\n`
    await io.writeFileAtomic(logPath, next)
    return logPath
  } catch (err) {
    logger.warn("stale-draft-archive", "appendStaleDraftArchiveAuditLog failed (non-fatal)", {
      logPath,
      error: toErrorMessage(err),
    })
    return undefined
  }
}
