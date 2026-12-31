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

type MetaOpHandler = (
  projectPath: string,
  params: Record<string, unknown>,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
) => Promise<unknown>

function buildL9DiagBaseDeps(deps: StateBridgeDeps, fallbackListDrafts: DraftLister) {
  const listDrafts = deps.listDrafts ?? fallbackListDrafts
  return {
    listDrafts,
    ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
    listChapters: deps.listChapters,
    readFileText: deps.readFileText,
    loadStatus: async (path: string) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
  }
}

const READ_META_HANDLERS: Record<string, MetaOpHandler> = {
  "workflow-prepare-chapter-bundle": async (projectPath, params, deps, fallbackListDrafts) => {
    const runner =
      deps.workflowPrepareChapterBundle
      ?? (async (pp, p) => (await import("./bundle-tools")).runWorkflowPrepareChapterBundle(pp, p, deps, fallbackListDrafts))
    return runner(projectPath, params)
  },
  "review-audit-bundle": async (projectPath, params, deps, fallbackListDrafts) => {
    const runner =
      deps.reviewAuditBundle
      ?? (async (pp, p) => (await import("./bundle-tools")).runReviewAuditBundle(pp, p, deps, fallbackListDrafts))
    return runner(projectPath, params)
  },
  "review-l9-diagnose": async (projectPath, params, deps, fallbackListDrafts) => {
    const runner =
      deps.reviewL9Diagnose
      ?? (async (pp, p) =>
        (await import("./l9-diagnose-tool")).runReviewL9Diagnose(
          pp,
          p,
          buildL9DiagBaseDeps(deps, fallbackListDrafts),
        ))
    return runner(projectPath, params)
  },
  "proposals-list": async (projectPath, params, deps) => {
    const runner =
      deps.proposalsList
      ?? (async (pp, p) => (await import("./governance-tools")).runProposalsList(pp, p))
    return runner(projectPath, params)
  },
  "audit-list-chase-debts": async (projectPath, params, deps) => {
    const runner =
      deps.auditListChaseDebts
      ?? (async (pp, p) =>
        (await import("./governance-tools")).runAuditListChaseDebts(pp, p, {
          loadStatus: async (path) => (await deps.loadStatus(path)) as NovelSessionStatus | null,
        }))
    return runner(projectPath, params)
  },
  gate_check_secrecy_locks: async (projectPath, params, deps, fallbackListDrafts) =>
    (await import("./moat-handlers")).runGateCheckSecrecyLocks(projectPath, params, deps, fallbackListDrafts),
  review_macro_fatigue_scan: async (projectPath, params) =>
    (await import("./moat-handlers")).runReviewMacroFatigueScan(projectPath, params),
  audit_pacing_cadence: async (projectPath, params) =>
    (await import("./moat-handlers")).runAuditPacingCadence(projectPath, params),
  batch_prepare_volume_pack: async (projectPath, params) =>
    (await import("./batch-primitives-tools")).runBatchPrepareVolumePack(projectPath, params),
  review_compare_revisions: async (projectPath, params) =>
    (await import("./batch-primitives-tools")).runReviewCompareRevisions(projectPath, params),
  foreshadowing_upcoming_calendar: async (projectPath, params, deps) =>
    (await import("./moat-handlers")).runForeshadowingUpcomingCalendar(projectPath, params, deps),
  review_audit_character_voices: async (projectPath, params, deps, fallbackListDrafts) =>
    (await import("./moat-handlers")).runReviewAuditCharacterVoices(
      projectPath,
      params,
      deps,
      fallbackListDrafts,
    ),
  planning_suggest_callbacks: async (projectPath, params, deps) =>
    (await import("./moat-handlers")).runPlanningSuggestCallbacks(projectPath, params, deps),
  "audit.outline_drift": async (projectPath, params) =>
    (await import("./phase4-drift-handlers")).handleAuditOutlineDrift(params, projectPath),
  "gate.check_spatiotemporal": async (projectPath, params) =>
    (await import("./phase4-drift-handlers")).handleGateCheckSpatiotemporal(params, projectPath),
  "canon.detect_contradictions": async (projectPath, params) =>
    (await import("./phase4-ops-handlers")).handleCanonDetectContradictions(params, projectPath),
  "canon.auto_supersede_preview": async (projectPath, params) =>
    (await import("./phase4-ops-handlers")).handleCanonAutoSupersedePreview(params, projectPath),
  "ops.pipeline_telemetry": async (projectPath, params) =>
    (await import("./phase4-ops-handlers")).handleOpsPipelineTelemetry(params, projectPath),
  "audit.setup_payoff_sufficiency": async (projectPath, params) =>
    (await import("./phase4-craft-handlers")).handleAuditSetupPayoffSufficiency(params, projectPath),
  "audit.commercial_conversion": async (projectPath, params) =>
    (await import("./phase4-craft-handlers")).handleAuditCommercialConversion(params, projectPath),
  "review.scene_info_delta": async (projectPath, params) =>
    (await import("./phase4-craft-handlers")).handleReviewSceneInfoDelta(params, projectPath),
  "editorial.list_annotations": async (projectPath, params) =>
    (await import("./phase4-editorial-handlers")).handleEditorialListAnnotations(params, projectPath),
  "editorial.batch_unit_status": async (projectPath, params) =>
    (await import("./phase4-editorial-handlers")).handleEditorialBatchUnitStatus(params, projectPath),
  "gate.check_compliance_and_originality": async (projectPath, params) =>
    (await import("./phase4-editorial-handlers")).handleGateCheckComplianceAndOriginality(params, projectPath),
  "audit-ledger-hygiene": async (projectPath, params, deps) => {
    const { auditLedgerHygiene } = await import("@/lib/novel/memory")
    const resourceStaleGapChapters =
      typeof params.resourceStaleGapChapters === "number" && Number.isInteger(params.resourceStaleGapChapters) && params.resourceStaleGapChapters >= 1
        ? params.resourceStaleGapChapters
        : undefined
    const foreshadowingStaleChapters =
      typeof params.foreshadowingStaleChapters === "number" && Number.isInteger(params.foreshadowingStaleChapters) && params.foreshadowingStaleChapters >= 1
        ? params.foreshadowingStaleChapters
        : undefined
    const checkLatestSnapshotsCount =
      typeof params.checkLatestSnapshotsCount === "number" && Number.isInteger(params.checkLatestSnapshotsCount) && params.checkLatestSnapshotsCount >= 0
        ? params.checkLatestSnapshotsCount
        : undefined
    return auditLedgerHygiene(projectPath, {
      ...(resourceStaleGapChapters !== undefined ? { resourceStaleGapChapters } : {}),
      ...(foreshadowingStaleChapters !== undefined ? { foreshadowingStaleChapters } : {}),
      ...(checkLatestSnapshotsCount !== undefined ? { checkLatestSnapshotsCount } : {}),
      deps: { listChapters: deps.listChapters },
    })
  },
  "snapshot-validate": async (projectPath, params) => {
    const { validateChapterSnapshotSanity } = await import("@/lib/novel/memory")
    const expectedChapterNumber =
      typeof params.chapterNumber === "number" && Number.isInteger(params.chapterNumber) && params.chapterNumber >= 1
        ? params.chapterNumber
        : undefined
    let snapshotInput: unknown = params.snapshot
    if (snapshotInput === undefined && expectedChapterNumber !== undefined) {
      if (params.source === "committed") {
        const { loadSnapshot } = await import("@/lib/novel/chapter")
        snapshotInput = await loadSnapshot(projectPath, expectedChapterNumber)
      } else {
        const { listStagedSnapshots } = await import("./snapshot-staging-tool")
        const staged = await listStagedSnapshots(projectPath)
        const found = staged.find((s) => s.chapterNumber === expectedChapterNumber)
        snapshotInput = found?.rawSnapshotJson
      }
      if (snapshotInput === undefined || snapshotInput === null) {
        throw new Error(`SNAPSHOT_NOT_FOUND: 未找到第 ${expectedChapterNumber} 章快照`)
      }
    }
    const strictHollowCheck = params.strictHollowCheck === true
    const strictUnregisteredEntities = params.strictUnregisteredEntities !== false
    const allowUnverifiedDeaths = params.allowUnverifiedDeaths === true
    const knownLivingCharacters = Array.isArray(params.knownLivingCharacters)
      ? params.knownLivingCharacters.filter((v): v is string => typeof v === "string")
      : undefined
    const registeredEntities = Array.isArray(params.registeredEntities)
      ? params.registeredEntities.filter((v): v is string => typeof v === "string")
      : undefined
    return validateChapterSnapshotSanity(snapshotInput, {
      ...(expectedChapterNumber !== undefined ? { expectedChapterNumber } : {}),
      strictHollowCheck,
      strictUnregisteredEntities,
      allowUnverifiedDeaths,
      ...(knownLivingCharacters ? { knownLivingCharacters } : {}),
      ...(registeredEntities ? { registeredEntities } : {}),
    })
  },
  "ops.list_leases": async (projectPath, params) =>
    (await import("./phase4-ops-handlers")).handleOpsListLeases(params, projectPath),
  "audit.remaster_queue": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleAuditRemasterQueue(params, projectPath),
  "snapshot.rename_titles_preview": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleSnapshotRenameTitlesPreview(params, projectPath),
  "audit.platform_attribution": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleAuditPlatformAttribution(params, projectPath),
  "audit.scale_inflation": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleAuditScaleInflation(params, projectPath),
  "review.retcon_plan": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleReviewRetconPlan(params, projectPath),
  "audit.review_ledger_heatmap": async (projectPath, params) =>
    (await import("./w4-exposure-handlers")).handleAuditReviewLedgerHeatmap(params, projectPath),
  "rules.get_canonical_terms": async (projectPath, params) =>
    (await import("./w4-exposure-handlers")).handleRulesGetCanonicalTerms(params, projectPath),
  "gate.check_social_address": async (projectPath, params, deps, fallbackListDrafts) =>
    (await import("./w4-exposure-handlers")).handleGateCheckSocialAddress(params, projectPath, {
      ...deps,
      listDrafts: deps.listDrafts ?? fallbackListDrafts,
    }),
  "gate.check_zh_proofread": async (projectPath, params, deps, fallbackListDrafts) =>
    (await import("./w4-exposure-handlers")).handleGateCheckZhProofread(params, projectPath, {
      ...deps,
      listDrafts: deps.listDrafts ?? fallbackListDrafts,
    }),
  "review.cast_balance": async (projectPath, params) =>
    (await import("./w4-exposure-handlers")).handleReviewCastBalance(params, projectPath),
  "canon.world_replay_diff": async (projectPath, params) =>
    (await import("./w4-exposure-handlers")).handleCanonWorldReplayDiff(params, projectPath),
  "ops.production_cockpit": async (projectPath, params) =>
    (await import("./w4-exposure-handlers")).handleOpsProductionCockpit(params, projectPath),
  "ops.refactor_plan": async (projectPath, params) =>
    (await import("./w4-exposure-handlers")).handleOpsRefactorPlan(params, projectPath),
}

const WRITE_META_HANDLERS: Record<string, MetaOpHandler> = {
  "draft-rollback-if-regressed": async (projectPath, params, deps, fallbackListDrafts) => {
    const runner =
      deps.draftRollbackIfRegressed
      ?? (async (pp, p) => {
        const { writeChapterDraft: defaultWriteDraft } = await import("./draft-actions")
        return (await import("./l9-diagnose-tool")).runDraftRollbackIfRegressed(pp, p, {
          ...buildL9DiagBaseDeps(deps, fallbackListDrafts),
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
    return runner(projectPath, params)
  },
  "snapshot-stage-candidate": async (projectPath, params, deps) => {
    const runner =
      deps.snapshotStageCandidate
      ?? (async (pp, p) => (await import("./snapshot-staging-tool")).runSnapshotStageCandidate(pp, p))
    return runner(projectPath, params)
  },
  "snapshot-prune-orphans": async (projectPath, params, deps) => {
    const runner =
      deps.snapshotPruneOrphans
      ?? (async (pp, p) => (await import("./snapshot-staging-tool")).runSnapshotPruneOrphans(pp, p))
    return runner(projectPath, params)
  },
  "snapshot-backfill-legacy-facts": async (projectPath, params) => {
    const [{ backfillLegacyFactsAndPromotions }, { writePromotionsStore }] = await Promise.all([
      import("@/lib/novel/chapter"),
      import("@/lib/novel/memory"),
    ])
    const dryRun = params.dryRun === true
    const defaultIndexMode =
      params.defaultIndexMode === "vector" ||
      params.defaultIndexMode === "fts_only" ||
      params.defaultIndexMode === "skipped"
        ? params.defaultIndexMode
        : undefined
    const indexModeReason =
      typeof params.indexModeReason === "string" && params.indexModeReason.trim().length > 0
        ? params.indexModeReason.trim()
        : undefined
    const result = await backfillLegacyFactsAndPromotions(projectPath, {
      dryRun,
      ...(defaultIndexMode ? { defaultIndexMode } : {}),
      ...(indexModeReason ? { indexModeReason } : {}),
      ...(!dryRun ? { writePromotionsStore } : {}),
    })
    return {
      dryRun: result.dryRun,
      factsUpdated: result.factsUpdated,
      factsWouldUpdate: result.factsWouldUpdate,
      subjectsCleaned: result.subjectsCleaned,
      predicatesEnriched: result.predicatesEnriched,
      supersededCount: result.supersededCount,
      promotionsBackfilledCount: result.promotionsBackfilledCount,
      promotionsPersisted: result.promotionsPersisted,
      promotionsPendingWrite: result.promotionsPendingWrite,
    }
  },
  "draft-accept": async (projectPath, params, deps, fallbackListDrafts) => {
    const listDrafts = deps.listDrafts ?? fallbackListDrafts
    const runner =
      deps.draftAccept
      ?? (async (pp, p) =>
        (await import("./formal-commit-tools")).runDraftAccept(pp, p, {
          listDrafts,
          ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
          listChapters: deps.listChapters,
        }))
    return runner(projectPath, params)
  },
  "draft-archive": async (projectPath, params, deps, fallbackListDrafts) => {
    const listDrafts = deps.listDrafts ?? fallbackListDrafts
    const runner =
      deps.draftArchive
      ?? (async (pp, p) =>
        (await import("./governance-tools")).runDraftArchive(pp, p, {
          listDrafts,
          ...(deps.readDraft ? { readDraft: deps.readDraft } : {}),
          listChapters: deps.listChapters,
        }))
    return runner(projectPath, params)
  },
  "snapshot-commit": async (projectPath, params, deps) => {
    const runner =
      deps.snapshotCommit
      ?? (async (pp, p) =>
        (await import("./formal-commit-tools")).runSnapshotCommit(pp, p, {
          listChapters: deps.listChapters,
        }))
    return runner(projectPath, params)
  },
  "entity-upsert": async (projectPath, params, deps) => {
    const runner =
      deps.entityUpsert
      ?? (async (pp, p) => (await import("./formal-commit-tools")).runEntityUpsert(pp, p))
    return runner(projectPath, params)
  },
  "entity-merge-aliases": async (projectPath, params, deps) => {
    const runner =
      deps.entityMergeAliases
      ?? (async (pp, p) => (await import("./governance-tools")).runEntityMergeAliases(pp, p))
    return runner(projectPath, params)
  },
  "projection-rebuild-community-summary": async (projectPath, params, deps) => {
    const runner =
      deps.projectionRebuildCommunitySummary
      ?? (async (pp, p) =>
        (await import("./governance-tools")).runProjectionRebuildCommunitySummary(pp, p))
    return runner(projectPath, params)
  },
  "projection-retry-failed": async (projectPath, params, deps) => {
    const runner =
      deps.projectionRetryFailed
      ?? (async (pp, p) => (await import("./governance-tools")).runProjectionRetryFailed(pp, p))
    return runner(projectPath, params)
  },
  "proposals-resolve": async (projectPath, params, deps) => {
    const runner =
      deps.proposalsResolve
      ?? (async (pp, p) => (await import("./governance-tools")).runProposalsResolve(pp, p))
    return runner(projectPath, params)
  },
  "audit-resolve-chase-debt": async (projectPath, params, deps) => {
    const runner =
      deps.auditResolveChaseDebt
      ?? (async (pp, p) => (await import("./governance-tools")).runAuditResolveChaseDebt(pp, p))
    return runner(projectPath, params)
  },
  "bulk-seed-planning-graph": async (projectPath, params, deps) => {
    const runner =
      deps.bulkSeedPlanningGraph
      ?? (async (pp, p) => (await import("./bulk-import-tools")).runBulkSeedPlanningGraph(pp, p))
    return runner(projectPath, params)
  },
  "chapter-batch-import-verified": async (projectPath, params, deps) => {
    const runner =
      deps.chapterBatchImportVerified
      ?? (async (pp, p) => (await import("./bulk-import-tools")).runChapterBatchImportVerified(pp, p))
    return runner(projectPath, params)
  },
  rules_upsert_invariants: async (projectPath, params) =>
    (await import("./moat-handlers")).runRulesUpsertInvariants(projectPath, params),
  planning_upsert_pacing_blueprint: async (projectPath, params) =>
    (await import("./moat-handlers")).runPlanningUpsertPacingBlueprint(projectPath, params),
  chapter_commit_bundle: async (projectPath, params) =>
    (await import("./batch-primitives-tools")).runChapterCommitBundle(projectPath, params),
  "planning.reanchor_outline": async (projectPath, params) =>
    (await import("./phase4-drift-handlers")).handlePlanningReanchorOutline(params, projectPath),
  "world.upsert_topology": async (projectPath, params) =>
    (await import("./phase4-drift-handlers")).handleWorldUpsertTopology(params, projectPath),
  "canon.auto_supersede_plan": async (projectPath, params) =>
    (await import("./phase4-ops-handlers")).handleCanonAutoSupersedePlan(params, projectPath),
  "ops.acquire_lease": async (projectPath, params) =>
    (await import("./phase4-ops-handlers")).handleOpsAcquireLease(params, projectPath),
  "ops.renew_lease": async (projectPath, params) =>
    (await import("./phase4-ops-handlers")).handleOpsRenewLease(params, projectPath),
  "ops.release_lease": async (projectPath, params) =>
    (await import("./phase4-ops-handlers")).handleOpsReleaseLease(params, projectPath),
  "planning.link_causal_chain": async (projectPath, params) =>
    (await import("./phase4-craft-handlers")).handlePlanningLinkCausalChain(params, projectPath),
  "editorial.compile_patch_plan": async (projectPath, params) =>
    (await import("./phase4-editorial-handlers")).handleEditorialCompilePatchPlan(params, projectPath),
  "editorial.batch_unit_action": async (projectPath, params) =>
    (await import("./phase4-editorial-handlers")).handleEditorialBatchUnitAction(params, projectPath),
  "snapshot-repair-ledger-hygiene": async (projectPath, params, deps) => {
    const { repairLedgerHygiene } = await import("@/lib/novel/memory")
    return repairLedgerHygiene(projectPath, {
      dryRun: params.dryRun !== false,
      pruneOrphanTaints: params.pruneOrphanTaints === true,
      deps: { listChapters: deps.listChapters },
    })
  },
  "workflow.remaster_campaign": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleWorkflowRemasterCampaign(params, projectPath),
  "snapshot.rename_titles_apply": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleSnapshotRenameTitlesApply(params, projectPath),
  "planning.import_platform_metrics": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handlePlanningImportPlatformMetrics(params, projectPath),
  "review.retcon_plan_create": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleReviewRetconPlan(params, projectPath, {
      allowCreate: true,
    }),
  "audit.resolve_retcon_ticket": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleAuditResolveRetconTicket(params, projectPath),
  "rules.manage_global_assets": async (projectPath, params) =>
    (await import("./w4-industrial-handlers")).handleRulesManageGlobalAssets(params, projectPath),
  "rules.upsert_canonical_terms": async (projectPath, params) =>
    (await import("./w4-exposure-handlers")).handleRulesUpsertCanonicalTerms(params, projectPath),
}

export async function handleMetaAndL9Op(
  payload: StateRequestPayload,
  deps: StateBridgeDeps,
  fallbackListDrafts: DraftLister,
): Promise<StateResponse> {
  const projectPath = requireProjectPath(deps)
  const params = payload.params ?? {}
  const readHandler = READ_META_HANDLERS[payload.op]
  if (readHandler) {
    return { ok: true, value: await readHandler(projectPath, params, deps, fallbackListDrafts) }
  }
  const writeHandler = WRITE_META_HANDLERS[payload.op]
  if (writeHandler) {
    const value = await writeHandler(projectPath, params, deps, fallbackListDrafts)
    // #207.4：写操作返回逻辑失败且已洁净回滚时，不误触发 UI 写盘刷新；仍保留结构化 value 给调用方/遥测/审计判定。
    const isCleanRolledBackFailure =
      typeof value === "object"
      && value !== null
      && !Array.isArray(value)
      && (value as Record<string, unknown>).ok === false
      && (value as Record<string, unknown>).rolledBack !== false
    if (!isCleanRolledBackFailure) {
      deps.onDraftWritten?.()
    }
    return { ok: true, value }
  }
  return { ok: false, error: `不支持的 op: ${String(payload.op)}` }
}
