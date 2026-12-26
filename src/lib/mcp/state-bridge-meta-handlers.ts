// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

/**
 * `state-bridge` 元工具、L9 诊断、草稿单调回滚、快照暂存与 Full 正式提交处理器（从 `state-bridge-handlers.ts` 拆分）。
 */

import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"

import { requireProjectPath } from "./state-bridge-ops"
import type { StateBridgeDeps, StateRequestPayload, StateResponse } from "./state-bridge-types"

export type DraftLister = (projectPath: string) => Promise<ChapterDraft[]>

export async function handleMetaAndL9Op(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  const listDrafts = deps.listDrafts ?? fallbackListDrafts
  switch (payload.op) {
    case "workflow-prepare-chapter-bundle": {
      const runner =
        deps.workflowPrepareChapterBundle
        ?? (async (pp, p) => (await import("./bundle-tools")).runWorkflowPrepareChapterBundle(pp, p, deps, fallbackListDrafts))
      return { ok: true, value: await runner(projectPath, params) }
    }
    case "review-audit-bundle": {
      const runner =
        deps.reviewAuditBundle
        ?? (async (pp, p) => (await import("./bundle-tools")).runReviewAuditBundle(pp, p, deps, fallbackListDrafts))
      return { ok: true, value: await runner(projectPath, params) }
    }
    case "review-l9-diagnose": {
      const runner =
        deps.reviewL9Diagnose
        ?? (async (pp, p) =>
          (await import("./l9-diagnose-tool")).runReviewL9Diagnose(pp, p, {
            listDrafts,
            ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
            listChapters: deps.listChapters,
            readFileText: deps.readFileText,
            loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
          }))
      return { ok: true, value: await runner(projectPath, params) }
    }
    case "draft-rollback-if-regressed": {
      const runner =
        deps.draftRollbackIfRegressed
        ?? (async (pp, p) => {
          const { writeChapterDraft: defaultWriteDraft } = await import("./draft-actions")
          return (await import("./l9-diagnose-tool")).runDraftRollbackIfRegressed(pp, p, {
            listDrafts,
            ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
            listChapters: deps.listChapters,
            readFileText: deps.readFileText,
            loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
            ...(deps.runMechanicalGate ? { runMechanicalGate: deps.runMechanicalGate } : {}),
            writeChapterDraft: deps.writeChapterDraft,
            writeRollbackDraft: (targetProject, rollbackParams) =>
              defaultWriteDraft(
                targetProject,
                { chapterName: rollbackParams.chapterName, content: rollbackParams.content },
                undefined,
                { allowRollbackAtFuse: true, parentDraftId: rollbackParams.parentDraftId },
              ),
          })
        })
      const value = await runner(projectPath, params)
      deps.onDraftWritten?.()
      return { ok: true, value }
    }
    case "snapshot-stage-candidate": {
      const runner =
        deps.snapshotStageCandidate
        ?? (async (pp, p) => (await import("./snapshot-staging-tool")).runSnapshotStageCandidate(pp, p))
      const value = await runner(projectPath, params)
      deps.onDraftWritten?.()
      return { ok: true, value }
    }
    case "draft-accept": {
      const runner =
        deps.draftAccept
        ?? (async (pp, p) =>
          (await import("./formal-commit-tools")).runDraftAccept(pp, p, {
            listDrafts,
            ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
            listChapters: deps.listChapters,
          }))
      const value = await runner(projectPath, params)
      deps.onDraftWritten?.()
      return { ok: true, value }
    }
    case "snapshot-commit": {
      const runner =
        deps.snapshotCommit
        ?? (async (pp, p) =>
          (await import("./formal-commit-tools")).runSnapshotCommit(pp, p, {
            listChapters: deps.listChapters,
          }))
      const value = await runner(projectPath, params)
      deps.onDraftWritten?.()
      return { ok: true, value }
    }
    case "entity-upsert": {
      const runner =
        deps.entityUpsert
        ?? (async (pp, p) => (await import("./formal-commit-tools")).runEntityUpsert(pp, p))
      const value = await runner(projectPath, params)
      deps.onDraftWritten?.()
      return { ok: true, value }
    }
    default:
      return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
  }
}
