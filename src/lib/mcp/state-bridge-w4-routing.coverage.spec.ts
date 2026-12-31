// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type {
  AssertLeaseWritableInput,
  AssertLeaseWritableResult,
  ChapterDraft,
} from "@/lib/novel/control-plane"
import { SECRET_REF_CATEGORIES, SETTINGS_CATALOG } from "./settings-catalog"
import type { MechanicalGateAnyReport } from "./mechanical-gate"
import { dispatchStateRequest } from "./state-bridge-handlers"
import { handleMetaAndL9Op } from "./state-bridge-meta-handlers"
import {
  PROJECT_DRIFT_ERROR_PREFIX,
  areProjectPathsEqual,
  checkExpectedProjectDrift,
  isPotentialBridgeWriteLeaseOp,
  projectRoot,
  resolveBridgeWriteLeaseResources,
  type StateBridgeDeps,
  type StateOp,
  type StateRequestPayload,
} from "./state-bridge-types"

const mocked = vi.hoisted(() => ({
  // W4 industrial handlers
  handleAuditRemasterQueue: vi.fn(),
  handleSnapshotRenameTitlesPreview: vi.fn(),
  handleAuditPlatformAttribution: vi.fn(),
  handleAuditScaleInflation: vi.fn(),
  handleReviewRetconPlan: vi.fn(),
  handleWorkflowRemasterCampaign: vi.fn(),
  handleSnapshotRenameTitlesApply: vi.fn(),
  handlePlanningImportPlatformMetrics: vi.fn(),
  handleAuditResolveRetconTicket: vi.fn(),
  handleRulesManageGlobalAssets: vi.fn(),
  // W4 exposure handlers
  handleAuditReviewLedgerHeatmap: vi.fn(),
  handleRulesGetCanonicalTerms: vi.fn(),
  handleGateCheckSocialAddress: vi.fn(),
  handleGateCheckZhProofread: vi.fn(),
  handleReviewCastBalance: vi.fn(),
  handleCanonWorldReplayDiff: vi.fn(),
  handleOpsProductionCockpit: vi.fn(),
  handleOpsRefactorPlan: vi.fn(),
  handleRulesUpsertCanonicalTerms: vi.fn(),
  // Moat handlers
  runGateCheckSecrecyLocks: vi.fn(),
  runReviewMacroFatigueScan: vi.fn(),
  runAuditPacingCadence: vi.fn(),
  runForeshadowingUpcomingCalendar: vi.fn(),
  runReviewAuditCharacterVoices: vi.fn(),
  runPlanningSuggestCallbacks: vi.fn(),
  runRulesUpsertInvariants: vi.fn(),
  runPlanningUpsertPacingBlueprint: vi.fn(),
  // Batch primitives tools
  runBatchPrepareVolumePack: vi.fn(),
  runReviewCompareRevisions: vi.fn(),
  runChapterCommitBundle: vi.fn(),
  // Phase4 drift handlers
  handleAuditOutlineDrift: vi.fn(),
  handleGateCheckSpatiotemporal: vi.fn(),
  handlePlanningReanchorOutline: vi.fn(),
  handleWorldUpsertTopology: vi.fn(),
  // Phase4 ops handlers
  handleCanonDetectContradictions: vi.fn(),
  handleCanonAutoSupersedePreview: vi.fn(),
  handleOpsPipelineTelemetry: vi.fn(),
  handleOpsListLeases: vi.fn(),
  handleCanonAutoSupersedePlan: vi.fn(),
  handleOpsAcquireLease: vi.fn(),
  handleOpsRenewLease: vi.fn(),
  handleOpsReleaseLease: vi.fn(),
  // Phase4 craft handlers
  handleAuditSetupPayoffSufficiency: vi.fn(),
  handleAuditCommercialConversion: vi.fn(),
  handleReviewSceneInfoDelta: vi.fn(),
  handlePlanningLinkCausalChain: vi.fn(),
  // Phase4 editorial handlers
  handleEditorialListAnnotations: vi.fn(),
  handleEditorialBatchUnitStatus: vi.fn(),
  handleGateCheckComplianceAndOriginality: vi.fn(),
  handleEditorialCompilePatchPlan: vi.fn(),
  handleEditorialBatchUnitAction: vi.fn(),
  // Governance tools
  runProposalsList: vi.fn(),
  runAuditListChaseDebts: vi.fn(),
  runDraftArchive: vi.fn(),
  runEntityMergeAliases: vi.fn(),
  runProjectionRebuildCommunitySummary: vi.fn(),
  runProjectionRetryFailed: vi.fn(),
  runProposalsResolve: vi.fn(),
  runAuditResolveChaseDebt: vi.fn(),
  // Bundle / L9 / Draft / Snapshot / Formal commit / Bulk / Steward
  runWorkflowPrepareChapterBundle: vi.fn(),
  runReviewAuditBundle: vi.fn(),
  runReviewL9Diagnose: vi.fn(),
  runDraftRollbackIfRegressed: vi.fn(),
  writeChapterDraftDefault: vi.fn(),
  listStagedSnapshots: vi.fn(),
  runSnapshotStageCandidate: vi.fn(),
  runSnapshotPruneOrphans: vi.fn(),
  runDraftAccept: vi.fn(),
  runSnapshotCommit: vi.fn(),
  runEntityUpsert: vi.fn(),
  runBulkSeedPlanningGraph: vi.fn(),
  runChapterBatchImportVerified: vi.fn(),
  runStewardBridgeRequest: vi.fn(),
  // Domain modules
  listChapterDrafts: vi.fn(),
  loadSnapshot: vi.fn(),
  backfillLegacyFactsAndPromotions: vi.fn(),
  auditLedgerHygiene: vi.fn(),
  validateChapterSnapshotSanity: vi.fn(),
  writePromotionsStore: vi.fn(),
  repairLedgerHygiene: vi.fn(),
  createMainControlReferenceTools: vi.fn(),
}))

vi.mock("./w4-industrial-handlers", () => ({
  handleAuditRemasterQueue: mocked.handleAuditRemasterQueue,
  handleSnapshotRenameTitlesPreview: mocked.handleSnapshotRenameTitlesPreview,
  handleAuditPlatformAttribution: mocked.handleAuditPlatformAttribution,
  handleAuditScaleInflation: mocked.handleAuditScaleInflation,
  handleReviewRetconPlan: mocked.handleReviewRetconPlan,
  handleWorkflowRemasterCampaign: mocked.handleWorkflowRemasterCampaign,
  handleSnapshotRenameTitlesApply: mocked.handleSnapshotRenameTitlesApply,
  handlePlanningImportPlatformMetrics: mocked.handlePlanningImportPlatformMetrics,
  handleAuditResolveRetconTicket: mocked.handleAuditResolveRetconTicket,
  handleRulesManageGlobalAssets: mocked.handleRulesManageGlobalAssets,
}))

vi.mock("./w4-exposure-handlers", () => ({
  handleAuditReviewLedgerHeatmap: mocked.handleAuditReviewLedgerHeatmap,
  handleRulesGetCanonicalTerms: mocked.handleRulesGetCanonicalTerms,
  handleGateCheckSocialAddress: mocked.handleGateCheckSocialAddress,
  handleGateCheckZhProofread: mocked.handleGateCheckZhProofread,
  handleReviewCastBalance: mocked.handleReviewCastBalance,
  handleCanonWorldReplayDiff: mocked.handleCanonWorldReplayDiff,
  handleOpsProductionCockpit: mocked.handleOpsProductionCockpit,
  handleOpsRefactorPlan: mocked.handleOpsRefactorPlan,
  handleRulesUpsertCanonicalTerms: mocked.handleRulesUpsertCanonicalTerms,
}))

vi.mock("./moat-handlers", () => ({
  runGateCheckSecrecyLocks: mocked.runGateCheckSecrecyLocks,
  runReviewMacroFatigueScan: mocked.runReviewMacroFatigueScan,
  runAuditPacingCadence: mocked.runAuditPacingCadence,
  runForeshadowingUpcomingCalendar: mocked.runForeshadowingUpcomingCalendar,
  runReviewAuditCharacterVoices: mocked.runReviewAuditCharacterVoices,
  runPlanningSuggestCallbacks: mocked.runPlanningSuggestCallbacks,
  runRulesUpsertInvariants: mocked.runRulesUpsertInvariants,
  runPlanningUpsertPacingBlueprint: mocked.runPlanningUpsertPacingBlueprint,
}))

vi.mock("./batch-primitives-tools", () => ({
  runBatchPrepareVolumePack: mocked.runBatchPrepareVolumePack,
  runReviewCompareRevisions: mocked.runReviewCompareRevisions,
  runChapterCommitBundle: mocked.runChapterCommitBundle,
}))

vi.mock("./phase4-drift-handlers", () => ({
  handleAuditOutlineDrift: mocked.handleAuditOutlineDrift,
  handleGateCheckSpatiotemporal: mocked.handleGateCheckSpatiotemporal,
  handlePlanningReanchorOutline: mocked.handlePlanningReanchorOutline,
  handleWorldUpsertTopology: mocked.handleWorldUpsertTopology,
}))

vi.mock("./phase4-ops-handlers", () => ({
  handleCanonDetectContradictions: mocked.handleCanonDetectContradictions,
  handleCanonAutoSupersedePreview: mocked.handleCanonAutoSupersedePreview,
  handleOpsPipelineTelemetry: mocked.handleOpsPipelineTelemetry,
  handleOpsListLeases: mocked.handleOpsListLeases,
  handleCanonAutoSupersedePlan: mocked.handleCanonAutoSupersedePlan,
  handleOpsAcquireLease: mocked.handleOpsAcquireLease,
  handleOpsRenewLease: mocked.handleOpsRenewLease,
  handleOpsReleaseLease: mocked.handleOpsReleaseLease,
}))

vi.mock("./phase4-craft-handlers", () => ({
  handleAuditSetupPayoffSufficiency: mocked.handleAuditSetupPayoffSufficiency,
  handleAuditCommercialConversion: mocked.handleAuditCommercialConversion,
  handleReviewSceneInfoDelta: mocked.handleReviewSceneInfoDelta,
  handlePlanningLinkCausalChain: mocked.handlePlanningLinkCausalChain,
}))

vi.mock("./phase4-editorial-handlers", () => ({
  handleEditorialListAnnotations: mocked.handleEditorialListAnnotations,
  handleEditorialBatchUnitStatus: mocked.handleEditorialBatchUnitStatus,
  handleGateCheckComplianceAndOriginality: mocked.handleGateCheckComplianceAndOriginality,
  handleEditorialCompilePatchPlan: mocked.handleEditorialCompilePatchPlan,
  handleEditorialBatchUnitAction: mocked.handleEditorialBatchUnitAction,
}))

vi.mock("./governance-tools", () => ({
  runProposalsList: mocked.runProposalsList,
  runAuditListChaseDebts: mocked.runAuditListChaseDebts,
  runDraftArchive: mocked.runDraftArchive,
  runEntityMergeAliases: mocked.runEntityMergeAliases,
  runProjectionRebuildCommunitySummary: mocked.runProjectionRebuildCommunitySummary,
  runProjectionRetryFailed: mocked.runProjectionRetryFailed,
  runProposalsResolve: mocked.runProposalsResolve,
  runAuditResolveChaseDebt: mocked.runAuditResolveChaseDebt,
}))

vi.mock("./bundle-tools", () => ({
  runWorkflowPrepareChapterBundle: mocked.runWorkflowPrepareChapterBundle,
  runReviewAuditBundle: mocked.runReviewAuditBundle,
}))

vi.mock("./l9-diagnose-tool", () => ({
  runReviewL9Diagnose: mocked.runReviewL9Diagnose,
  runDraftRollbackIfRegressed: mocked.runDraftRollbackIfRegressed,
}))

vi.mock("./draft-actions", () => ({
  writeChapterDraft: mocked.writeChapterDraftDefault,
}))

vi.mock("./snapshot-staging-tool", () => ({
  listStagedSnapshots: mocked.listStagedSnapshots,
  runSnapshotStageCandidate: mocked.runSnapshotStageCandidate,
  runSnapshotPruneOrphans: mocked.runSnapshotPruneOrphans,
}))

vi.mock("./formal-commit-tools", () => ({
  runDraftAccept: mocked.runDraftAccept,
  runSnapshotCommit: mocked.runSnapshotCommit,
  runEntityUpsert: mocked.runEntityUpsert,
}))

vi.mock("./bulk-import-tools", () => ({
  runBulkSeedPlanningGraph: mocked.runBulkSeedPlanningGraph,
  runChapterBatchImportVerified: mocked.runChapterBatchImportVerified,
}))

vi.mock("./steward-bridge", () => ({
  runStewardBridgeRequest: mocked.runStewardBridgeRequest,
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: mocked.listChapterDrafts,
    loadSnapshot: mocked.loadSnapshot,
    backfillLegacyFactsAndPromotions: mocked.backfillLegacyFactsAndPromotions,
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    auditLedgerHygiene: mocked.auditLedgerHygiene,
    validateChapterSnapshotSanity: mocked.validateChapterSnapshotSanity,
    writePromotionsStore: mocked.writePromotionsStore,
    repairLedgerHygiene: mocked.repairLedgerHygiene,
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    createMainControlReferenceTools: mocked.createMainControlReferenceTools,
  }
})

const PROJECT_PATH = "E:/Novel/BookW4"

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_ch01",
    chapterName: "chapter-001.md",
    content: "第一段正文\n第二段正文",
    createdAt: 1_700_000_000_000,
    status: "draft",
    ...overrides,
  }
}

const defaultFallbackDrafts = async (): Promise<ChapterDraft[]> => [makeDraft()]

function makeAllowLease(): (
  projectPath: string,
  input: AssertLeaseWritableInput,
) => Promise<AssertLeaseWritableResult> {
  return vi.fn(async (_pp: string, input: AssertLeaseWritableInput): Promise<AssertLeaseWritableResult> => ({
    ok: true,
    leaseEnforced: false,
    resource: input.resource,
  }))
}

function makeDeps(overrides: Partial<StateBridgeDeps> = {}): StateBridgeDeps {
  return {
    readProjectPath: () => PROJECT_PATH,
    loadStatus: async () => ({ phase: "drafting" }),
    listChapters: async () => [
      { name: "chapter-001.md", path: `${PROJECT_PATH}/wiki/chapters/chapter-001.md` },
    ],
    readFileText: async () => "# 规则文本",
    readSetting: () => "light",
    writeSetting: async (_key, value) => value,
    startPipeline: () => ({ ok: true, taskId: "p-1" }),
    startPipelineBatch: () => ({ ok: true, taskIds: ["p-1"] }),
    startDirectorAdvance: () => ({ ok: true, taskId: "d-1" }),
    startOutlineGeneration: () => ({ ok: true, taskId: "o-1" }),
    upsertCharacter: async () => ({ ok: true }),
    readPipeline: () => ({ taskId: "p-1", status: "running", projectPath: PROJECT_PATH }),
    writeChapterDraft: async () => ({ draftId: "draft_ch01", path: `${PROJECT_PATH}/.novel/drafts/draft_ch01.md` }),
    resolveFormalPath: (_pp, params) => ({ kind: params.kind, path: `${PROJECT_PATH}/formal.md` }),
    onDraftWritten: vi.fn(),
    assertLeaseWritable: makeAllowLease(),
    ...overrides,
  }
}

function makeReq(op: StateOp, overrides: Partial<StateRequestPayload> = {}): StateRequestPayload {
  return { id: `req-${op}`, op, ...overrides }
}

beforeEach(() => {
  for (const fn of Object.values(mocked)) {
    fn.mockReset()
  }
})

describe("state-bridge-types — path normalization, drift detection & W4 write-lease resolution", () => {
  it("normalizes Windows drive, verbatim, UNC, root, and POSIX paths accurately", () => {
    expect(areProjectPathsEqual("C:\\Novel\\Book\\", "c:/novel/book")).toBe(true)
    expect(areProjectPathsEqual("\\\\?\\E:\\Novel\\Book\\", "e:/novel/book///")).toBe(true)
    expect(areProjectPathsEqual("\\\\?\\UNC\\Server\\Share\\Book\\", "//server/share/book")).toBe(true)
    expect(areProjectPathsEqual("C:\\", "c:/")).toBe(true)
    expect(areProjectPathsEqual("/", "/")).toBe(true)
    expect(areProjectPathsEqual("/Users/Niko/Book/", "/Users/Niko/Book")).toBe(true)
    expect(areProjectPathsEqual("/Users/Niko/Book", "/users/niko/book")).toBe(false)
    expect(areProjectPathsEqual("", "E:/Novel")).toBe(false)
    expect(areProjectPathsEqual("E:/Novel", "   ")).toBe(false)

    expect(projectRoot("E:\\Novel\\Book\\\\")).toBe("E:/Novel/Book")
    expect(projectRoot("/proj/book///")).toBe("/proj/book")
  })

  it("evaluates checkExpectedProjectDrift across exempt, empty, matching, and drifted states", () => {
    expect(checkExpectedProjectDrift(PROJECT_PATH, undefined)).toBeNull()
    expect(checkExpectedProjectDrift(PROJECT_PATH, "   ")).toBeNull()
    expect(checkExpectedProjectDrift(PROJECT_PATH, "e:\\novel\\bookw4\\")).toBeNull()
    expect(checkExpectedProjectDrift(null, PROJECT_PATH)).toBe(PROJECT_DRIFT_ERROR_PREFIX)
    expect(checkExpectedProjectDrift("", PROJECT_PATH)).toBe(PROJECT_DRIFT_ERROR_PREFIX)
    expect(checkExpectedProjectDrift("E:/Novel/Other", PROJECT_PATH)).toBe(
      `${PROJECT_DRIFT_ERROR_PREFIX}E:/Novel/Other`,
    )
  })

  it("classifies all 20 W4 ops and conditional lease ops in isPotentialBridgeWriteLeaseOp & resolveBridgeWriteLeaseResources", () => {
    const w4ReadOps: readonly StateOp[] = [
      "audit.remaster_queue",
      "snapshot.rename_titles_preview",
      "audit.platform_attribution",
      "audit.scale_inflation",
      "review.retcon_plan",
      "audit.review_ledger_heatmap",
      "rules.get_canonical_terms",
      "gate.check_social_address",
      "gate.check_zh_proofread",
      "review.cast_balance",
      "canon.world_replay_diff",
      "ops.production_cockpit",
      "ops.refactor_plan",
    ]
    for (const op of w4ReadOps) {
      expect(isPotentialBridgeWriteLeaseOp(op)).toBe(false)
      expect(resolveBridgeWriteLeaseResources(op)).toEqual([])
    }

    // W4 planning write ops
    const w4PlanningWriteOps: readonly StateOp[] = [
      "rules.upsert_canonical_terms",
      "rules.manage_global_assets",
      "review.retcon_plan_create",
      "audit.resolve_retcon_ticket",
      "planning.import_platform_metrics",
    ]
    for (const op of w4PlanningWriteOps) {
      expect(isPotentialBridgeWriteLeaseOp(op)).toBe(true)
      expect(resolveBridgeWriteLeaseResources(op)).toEqual(["planning"])
    }

    // W4 canon write op
    expect(isPotentialBridgeWriteLeaseOp("snapshot.rename_titles_apply")).toBe(true)
    expect(resolveBridgeWriteLeaseResources("snapshot.rename_titles_apply")).toEqual(["canon"])

    // W4 conditional write op: workflow.remaster_campaign
    expect(isPotentialBridgeWriteLeaseOp("workflow.remaster_campaign")).toBe(true)
    expect(resolveBridgeWriteLeaseResources("workflow.remaster_campaign", { operation: "list" })).toEqual([])
    expect(resolveBridgeWriteLeaseResources("workflow.remaster_campaign", { operation: "get" })).toEqual([])
    expect(resolveBridgeWriteLeaseResources("workflow.remaster_campaign", { operation: "upsert" })).toEqual(["planning"])
    expect(resolveBridgeWriteLeaseResources("workflow.remaster_campaign", { operation: "advance" })).toEqual(["planning"])
    expect(resolveBridgeWriteLeaseResources("workflow.remaster_campaign")).toEqual(["planning"])

    // Phase4 & ledger conditional lease ops
    expect(isPotentialBridgeWriteLeaseOp("planning.reanchor_outline")).toBe(true)
    expect(resolveBridgeWriteLeaseResources("planning.reanchor_outline")).toEqual([])
    expect(resolveBridgeWriteLeaseResources("planning.reanchor_outline", { dryRun: true })).toEqual([])
    expect(resolveBridgeWriteLeaseResources("planning.reanchor_outline", { dryRun: false })).toEqual(["planning"])

    expect(isPotentialBridgeWriteLeaseOp("canon.auto_supersede_plan")).toBe(true)
    expect(resolveBridgeWriteLeaseResources("canon.auto_supersede_plan")).toEqual([])
    expect(resolveBridgeWriteLeaseResources("canon.auto_supersede_plan", { dryRun: false })).toEqual(["canon"])

    const defaultCanonDryRunSkipOps: readonly StateOp[] = [
      "snapshot-backfill-legacy-facts",
      "snapshot-prune-orphans",
      "projection-retry-failed",
      "chapter-batch-import-verified",
    ]
    for (const op of defaultCanonDryRunSkipOps) {
      expect(isPotentialBridgeWriteLeaseOp(op)).toBe(true)
      expect(resolveBridgeWriteLeaseResources(op, { dryRun: true })).toEqual([])
      expect(resolveBridgeWriteLeaseResources(op, { dryRun: false })).toEqual(["canon"])
      expect(resolveBridgeWriteLeaseResources(op)).toEqual(["canon"])
    }

    expect(isPotentialBridgeWriteLeaseOp("snapshot-repair-ledger-hygiene")).toBe(true)
    expect(resolveBridgeWriteLeaseResources("snapshot-repair-ledger-hygiene")).toEqual([])
    expect(resolveBridgeWriteLeaseResources("snapshot-repair-ledger-hygiene", { dryRun: true })).toEqual([])
    expect(resolveBridgeWriteLeaseResources("snapshot-repair-ledger-hygiene", { dryRun: false })).toEqual([
      "planning",
      "canon",
    ])

    // Unconditional planning/canon ops outside W4
    expect(isPotentialBridgeWriteLeaseOp("character-upsert")).toBe(true)
    expect(resolveBridgeWriteLeaseResources("character-upsert")).toEqual(["planning"])
    expect(isPotentialBridgeWriteLeaseOp("snapshot-commit")).toBe(true)
    expect(resolveBridgeWriteLeaseResources("snapshot-commit")).toEqual(["canon"])
    expect(isPotentialBridgeWriteLeaseOp("project")).toBe(false)
    expect(resolveBridgeWriteLeaseResources("project")).toEqual([])
  })
})

describe("W4 20 ops — dispatchStateRequest routing, meta-handler delegation & lease enforcement", () => {
  it("routes all 13 W4 read ops without triggering onDraftWritten or write-lease checks", async () => {
    const simpleReadCases: ReadonlyArray<{
      op: StateOp
      mockFn: ReturnType<typeof vi.fn>
      params: Record<string, unknown>
      expected: Record<string, unknown>
    }> = [
      { op: "audit.remaster_queue", mockFn: mocked.handleAuditRemasterQueue, params: { status: "pending" }, expected: { queue: [1] } },
      { op: "snapshot.rename_titles_preview", mockFn: mocked.handleSnapshotRenameTitlesPreview, params: { mode: "dry" }, expected: { diffs: 2 } },
      { op: "audit.platform_attribution", mockFn: mocked.handleAuditPlatformAttribution, params: { platform: "qidian" }, expected: { retention: 0.72 } },
      { op: "audit.scale_inflation", mockFn: mocked.handleAuditScaleInflation, params: { window: 50 }, expected: { inflationScore: 0.1 } },
      { op: "review.retcon_plan", mockFn: mocked.handleReviewRetconPlan, params: { ticketId: "rt-1" }, expected: { plan: "read" } },
      { op: "audit.review_ledger_heatmap", mockFn: mocked.handleAuditReviewLedgerHeatmap, params: { caliber: "l9" }, expected: { cells: 12 } },
      { op: "rules.get_canonical_terms", mockFn: mocked.handleRulesGetCanonicalTerms, params: { category: "title" }, expected: { terms: [] } },
      { op: "review.cast_balance", mockFn: mocked.handleReviewCastBalance, params: { volume: 1 }, expected: { gini: 0.3 } },
      { op: "canon.world_replay_diff", mockFn: mocked.handleCanonWorldReplayDiff, params: { fromChapter: 1, toChapter: 10 }, expected: { deltas: 3 } },
      { op: "ops.production_cockpit", mockFn: mocked.handleOpsProductionCockpit, params: { range: "7d" }, expected: { chaptersPerDay: 2 } },
      { op: "ops.refactor_plan", mockFn: mocked.handleOpsRefactorPlan, params: { chapterNumber: 5 }, expected: { steps: 4 } },
    ]

    const leaseSpy = makeAllowLease()
    const onDraftWritten = vi.fn()
    const deps = makeDeps({ assertLeaseWritable: leaseSpy, onDraftWritten })

    for (const c of simpleReadCases) {
      c.mockFn.mockResolvedValueOnce(c.expected)
      const res = await dispatchStateRequest(makeReq(c.op, { params: c.params }), deps, defaultFallbackDrafts)
      expect(res).toEqual({ ok: true, value: c.expected })
      expect(c.mockFn).toHaveBeenCalledWith(c.params, PROJECT_PATH)
    }

    // gate.check_social_address & gate.check_zh_proofread: fallbackListDrafts vs deps.listDrafts
    mocked.handleGateCheckSocialAddress.mockResolvedValueOnce({ violations: 0 })
    const socialFallbackRes = await dispatchStateRequest(
      makeReq("gate.check_social_address", { params: { draftId: "draft_ch01" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(socialFallbackRes).toEqual({ ok: true, value: { violations: 0 } })
    expect(mocked.handleGateCheckSocialAddress).toHaveBeenCalledWith(
      { draftId: "draft_ch01" },
      PROJECT_PATH,
      expect.objectContaining({ listDrafts: defaultFallbackDrafts }),
    )

    mocked.handleGateCheckZhProofread.mockResolvedValueOnce({ issues: [] })
    const zhFallbackRes = await dispatchStateRequest(
      makeReq("gate.check_zh_proofread", { params: { draftId: "draft_ch01" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(zhFallbackRes).toEqual({ ok: true, value: { issues: [] } })
    expect(mocked.handleGateCheckZhProofread).toHaveBeenCalledWith(
      { draftId: "draft_ch01" },
      PROJECT_PATH,
      expect.objectContaining({ listDrafts: defaultFallbackDrafts }),
    )

    const customListDrafts = vi.fn(async () => [makeDraft({ id: "draft_custom" })])
    const depsWithList = makeDeps({ listDrafts: customListDrafts, assertLeaseWritable: leaseSpy, onDraftWritten })
    mocked.handleGateCheckSocialAddress.mockResolvedValueOnce({ violations: 1 })
    mocked.handleGateCheckZhProofread.mockResolvedValueOnce({ issues: ["typo"] })
    await dispatchStateRequest(makeReq("gate.check_social_address"), depsWithList, defaultFallbackDrafts)
    await dispatchStateRequest(makeReq("gate.check_zh_proofread"), depsWithList, defaultFallbackDrafts)
    expect(mocked.handleGateCheckSocialAddress).toHaveBeenLastCalledWith(
      {},
      PROJECT_PATH,
      expect.objectContaining({ listDrafts: customListDrafts }),
    )
    expect(mocked.handleGateCheckZhProofread).toHaveBeenLastCalledWith(
      {},
      PROJECT_PATH,
      expect.objectContaining({ listDrafts: customListDrafts }),
    )

    expect(onDraftWritten).not.toHaveBeenCalled()
    expect(leaseSpy).not.toHaveBeenCalled()
  })

  it("routes all 7 W4 write ops, enforces planning/canon leases, and skips lease for remaster list/get", async () => {
    const leaseSpy = vi.fn(
      async (_pp: string, input: AssertLeaseWritableInput): Promise<AssertLeaseWritableResult> => ({
        ok: true,
        leaseEnforced: false,
        resource: input.resource,
      }),
    )
    const onDraftWritten = vi.fn()
    const deps = makeDeps({ assertLeaseWritable: leaseSpy, onDraftWritten })

    // 1. workflow.remaster_campaign: list/get bypasses lease; upsert/advance checks planning lease
    mocked.handleWorkflowRemasterCampaign
      .mockResolvedValueOnce({ campaigns: [] })
      .mockResolvedValueOnce({ campaign: { id: "c1" } })
      .mockResolvedValueOnce({ id: "c1", status: "active" })
      .mockResolvedValueOnce({ id: "c1", chapter: 2 })

    expect(
      await dispatchStateRequest(
        makeReq("workflow.remaster_campaign", { params: { operation: "list" } }),
        deps,
        defaultFallbackDrafts,
      ),
    ).toEqual({ ok: true, value: { campaigns: [] } })
    expect(
      await dispatchStateRequest(
        makeReq("workflow.remaster_campaign", { params: { operation: "get", campaignId: "c1" } }),
        deps,
        defaultFallbackDrafts,
      ),
    ).toEqual({ ok: true, value: { campaign: { id: "c1" } } })
    expect(leaseSpy).not.toHaveBeenCalled()

    expect(
      await dispatchStateRequest(
        makeReq("workflow.remaster_campaign", { params: { operation: "upsert", name: "重制1", leaseHolder: "agent-a" } }),
        deps,
        defaultFallbackDrafts,
      ),
    ).toEqual({ ok: true, value: { id: "c1", status: "active" } })
    expect(
      await dispatchStateRequest(
        makeReq("workflow.remaster_campaign", { params: { operation: "advance", campaignId: "c1" } }),
        deps,
        defaultFallbackDrafts,
      ),
    ).toEqual({ ok: true, value: { id: "c1", chapter: 2 } })
    expect(leaseSpy).toHaveBeenCalledTimes(2)
    expect(leaseSpy).toHaveBeenNthCalledWith(1, PROJECT_PATH, { resource: "planning", holder: "agent-a" })
    expect(leaseSpy).toHaveBeenNthCalledWith(2, PROJECT_PATH, { resource: "planning" })

    // 2. snapshot.rename_titles_apply -> canon lease
    mocked.handleSnapshotRenameTitlesApply.mockResolvedValueOnce({ renamed: 3 })
    const renameRes = await dispatchStateRequest(
      makeReq("snapshot.rename_titles_apply", { params: { confirmed: true, leaseHolder: "agent-b", leaseEtag: "e-1" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(renameRes).toEqual({ ok: true, value: { renamed: 3 } })
    expect(mocked.handleSnapshotRenameTitlesApply).toHaveBeenCalledWith(
      { confirmed: true, leaseHolder: "agent-b", leaseEtag: "e-1" },
      PROJECT_PATH,
    )
    expect(leaseSpy).toHaveBeenLastCalledWith(PROJECT_PATH, {
      resource: "canon",
      holder: "agent-b",
      etag: "e-1",
    })

    // 3. Remaining 5 W4 write ops -> planning lease
    mocked.handlePlanningImportPlatformMetrics.mockResolvedValueOnce({ imported: 10 })
    mocked.handleReviewRetconPlan.mockResolvedValueOnce({ created: true, ticketId: "rt-2" })
    mocked.handleAuditResolveRetconTicket.mockResolvedValueOnce({ resolved: true })
    mocked.handleRulesManageGlobalAssets.mockResolvedValueOnce({ assets: 4 })
    mocked.handleRulesUpsertCanonicalTerms.mockResolvedValueOnce({ upserted: 6 })

    const rMetrics = await dispatchStateRequest(
      makeReq("planning.import_platform_metrics", { params: { rows: [] } }),
      deps,
      defaultFallbackDrafts,
    )
    const rRetconCreate = await dispatchStateRequest(
      makeReq("review.retcon_plan_create", { params: { reason: "fix" } }),
      deps,
      defaultFallbackDrafts,
    )
    const rRetconResolve = await dispatchStateRequest(
      makeReq("audit.resolve_retcon_ticket", { params: { ticketId: "rt-2" } }),
      deps,
      defaultFallbackDrafts,
    )
    const rGlobalAssets = await dispatchStateRequest(
      makeReq("rules.manage_global_assets", { params: { action: "upsert" } }),
      deps,
      defaultFallbackDrafts,
    )
    const rCanonicalTerms = await dispatchStateRequest(
      makeReq("rules.upsert_canonical_terms", { params: { terms: [] } }),
      deps,
      defaultFallbackDrafts,
    )

    expect(rMetrics).toEqual({ ok: true, value: { imported: 10 } })
    expect(rRetconCreate).toEqual({ ok: true, value: { created: true, ticketId: "rt-2" } })
    expect(rRetconResolve).toEqual({ ok: true, value: { resolved: true } })
    expect(rGlobalAssets).toEqual({ ok: true, value: { assets: 4 } })
    expect(rCanonicalTerms).toEqual({ ok: true, value: { upserted: 6 } })

    expect(mocked.handleReviewRetconPlan).toHaveBeenCalledWith(
      { reason: "fix" },
      PROJECT_PATH,
      { allowCreate: true },
    )
    expect(onDraftWritten).toHaveBeenCalledTimes(10)
    expect(leaseSpy).toHaveBeenCalledTimes(8)
  })

  it("blocks W4 write ops with LEASE_CONFLICT before invoking underlying handler", async () => {
    const conflictDeps = makeDeps({
      assertLeaseWritable: async (_pp, input) => ({
        ok: false,
        code: "LEASE_CONFLICT",
        resource: input.resource,
        activeLease: {
          resource: input.resource,
          holder: "rival-agent",
          etag: "etag-99",
          acquiredAt: 1_700_000_000_000,
          renewedAt: 1_700_000_000_000,
          expiresAt: 1_700_000_060_000,
          revision: 1,
        },
      }),
    })

    await expect(
      dispatchStateRequest(
        makeReq("snapshot.rename_titles_apply", { params: { confirmed: true } }),
        conflictDeps,
        defaultFallbackDrafts,
      ),
    ).rejects.toThrow(/LEASE_CONFLICT.*canon.*rival-agent/)
    expect(mocked.handleSnapshotRenameTitlesApply).not.toHaveBeenCalled()

    await expect(
      dispatchStateRequest(
        makeReq("workflow.remaster_campaign", { params: { operation: "advance" } }),
        conflictDeps,
        defaultFallbackDrafts,
      ),
    ).rejects.toThrow(/LEASE_CONFLICT.*planning.*rival-agent/)
    expect(mocked.handleWorkflowRemasterCampaign).not.toHaveBeenCalled()
  })
})

describe("state-bridge-meta-handlers — phase4, moat, batch-primitives, governance & ledger/snapshot branches", () => {
  it("routes all moat and batch-primitives read/write ops through dispatchStateRequest", async () => {
    const onDraftWritten = vi.fn()
    const deps = makeDeps({ onDraftWritten })

    mocked.runGateCheckSecrecyLocks.mockResolvedValueOnce({ locks: 0 })
    mocked.runReviewMacroFatigueScan.mockResolvedValueOnce({ fatigue: "low" })
    mocked.runAuditPacingCadence.mockResolvedValueOnce({ cadence: "steady" })
    mocked.runBatchPrepareVolumePack.mockResolvedValueOnce({ volume: 1 })
    mocked.runReviewCompareRevisions.mockResolvedValueOnce({ changed: true })
    mocked.runForeshadowingUpcomingCalendar.mockResolvedValueOnce({ upcoming: [] })
    mocked.runReviewAuditCharacterVoices.mockResolvedValueOnce({ voices: 3 })
    mocked.runPlanningSuggestCallbacks.mockResolvedValueOnce({ suggestions: [] })
    mocked.runRulesUpsertInvariants.mockResolvedValueOnce({ invariants: 2 })
    mocked.runPlanningUpsertPacingBlueprint.mockResolvedValueOnce({ blueprint: true })
    mocked.runChapterCommitBundle.mockResolvedValueOnce({ committed: true })

    const readOps: StateOp[] = [
      "gate_check_secrecy_locks",
      "review_macro_fatigue_scan",
      "audit_pacing_cadence",
      "batch_prepare_volume_pack",
      "review_compare_revisions",
      "foreshadowing_upcoming_calendar",
      "review_audit_character_voices",
      "planning_suggest_callbacks",
    ]
    for (const op of readOps) {
      const res = await dispatchStateRequest(makeReq(op, { params: { scope: "vol1" } }), deps, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }
    expect(onDraftWritten).not.toHaveBeenCalled()
    expect(mocked.runGateCheckSecrecyLocks).toHaveBeenCalledWith(PROJECT_PATH, { scope: "vol1" }, deps, defaultFallbackDrafts)
    expect(mocked.runReviewAuditCharacterVoices).toHaveBeenCalledWith(PROJECT_PATH, { scope: "vol1" }, deps, defaultFallbackDrafts)
    expect(mocked.runForeshadowingUpcomingCalendar).toHaveBeenCalledWith(PROJECT_PATH, { scope: "vol1" }, deps)
    expect(mocked.runPlanningSuggestCallbacks).toHaveBeenCalledWith(PROJECT_PATH, { scope: "vol1" }, deps)

    const writeOps: StateOp[] = [
      "rules_upsert_invariants",
      "planning_upsert_pacing_blueprint",
      "chapter_commit_bundle",
    ]
    for (const op of writeOps) {
      const res = await dispatchStateRequest(makeReq(op, { params: { v: 1 } }), deps, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }
    expect(onDraftWritten).toHaveBeenCalledTimes(3)
  })

  it("routes all 21 phase4 drift/ops/craft/editorial read and write ops through dispatchStateRequest", async () => {
    const onDraftWritten = vi.fn()
    const deps = makeDeps({ onDraftWritten })

    const phase4ReadCases: ReadonlyArray<[StateOp, ReturnType<typeof vi.fn>]> = [
      ["audit.outline_drift", mocked.handleAuditOutlineDrift],
      ["gate.check_spatiotemporal", mocked.handleGateCheckSpatiotemporal],
      ["canon.detect_contradictions", mocked.handleCanonDetectContradictions],
      ["canon.auto_supersede_preview", mocked.handleCanonAutoSupersedePreview],
      ["ops.pipeline_telemetry", mocked.handleOpsPipelineTelemetry],
      ["ops.list_leases", mocked.handleOpsListLeases],
      ["audit.setup_payoff_sufficiency", mocked.handleAuditSetupPayoffSufficiency],
      ["audit.commercial_conversion", mocked.handleAuditCommercialConversion],
      ["review.scene_info_delta", mocked.handleReviewSceneInfoDelta],
      ["editorial.list_annotations", mocked.handleEditorialListAnnotations],
      ["editorial.batch_unit_status", mocked.handleEditorialBatchUnitStatus],
      ["gate.check_compliance_and_originality", mocked.handleGateCheckComplianceAndOriginality],
    ]
    for (const [op, fn] of phase4ReadCases) {
      fn.mockResolvedValueOnce({ op })
      const res = await dispatchStateRequest(makeReq(op, { params: { chapter: 3 } }), deps, defaultFallbackDrafts)
      expect(res).toEqual({ ok: true, value: { op } })
      expect(fn).toHaveBeenCalledWith({ chapter: 3 }, PROJECT_PATH)
    }
    expect(onDraftWritten).not.toHaveBeenCalled()

    const phase4WriteCases: ReadonlyArray<[StateOp, ReturnType<typeof vi.fn>]> = [
      ["planning.reanchor_outline", mocked.handlePlanningReanchorOutline],
      ["world.upsert_topology", mocked.handleWorldUpsertTopology],
      ["canon.auto_supersede_plan", mocked.handleCanonAutoSupersedePlan],
      ["ops.acquire_lease", mocked.handleOpsAcquireLease],
      ["ops.renew_lease", mocked.handleOpsRenewLease],
      ["ops.release_lease", mocked.handleOpsReleaseLease],
      ["planning.link_causal_chain", mocked.handlePlanningLinkCausalChain],
      ["editorial.compile_patch_plan", mocked.handleEditorialCompilePatchPlan],
      ["editorial.batch_unit_action", mocked.handleEditorialBatchUnitAction],
    ]
    for (const [op, fn] of phase4WriteCases) {
      fn.mockResolvedValueOnce({ op, mutated: true })
      const res = await dispatchStateRequest(makeReq(op, { params: { dryRun: false } }), deps, defaultFallbackDrafts)
      expect(res).toEqual({ ok: true, value: { op, mutated: true } })
      expect(fn).toHaveBeenCalledWith({ dryRun: false }, PROJECT_PATH)
    }
    expect(onDraftWritten).toHaveBeenCalledTimes(phase4WriteCases.length)
  })

  it("routes all governance, bundle, L9, snapshot, formal-commit and bulk meta ops for both injected deps and default fallbacks", async () => {
    const onDraftWritten = vi.fn()
    const injectedDeps = makeDeps({
      onDraftWritten,
      workflowPrepareChapterBundle: vi.fn(async () => ({ src: "injected-bundle" })),
      reviewAuditBundle: vi.fn(async () => ({ src: "injected-audit" })),
      reviewL9Diagnose: vi.fn(async () => ({ src: "injected-l9" })),
      proposalsList: vi.fn(async () => ({ src: "injected-proposals" })),
      auditListChaseDebts: vi.fn(async () => ({ src: "injected-debts" })),
      draftRollbackIfRegressed: vi.fn(async () => ({ src: "injected-rollback" })),
      snapshotStageCandidate: vi.fn(async () => ({ src: "injected-stage" })),
      snapshotPruneOrphans: vi.fn(async () => ({ src: "injected-prune" })),
      draftAccept: vi.fn(async () => ({ src: "injected-accept" })),
      draftArchive: vi.fn(async () => ({ src: "injected-archive" })),
      snapshotCommit: vi.fn(async () => ({ src: "injected-commit" })),
      entityUpsert: vi.fn(async () => ({ src: "injected-entity" })),
      entityMergeAliases: vi.fn(async () => ({ src: "injected-merge" })),
      projectionRebuildCommunitySummary: vi.fn(async () => ({ src: "injected-rebuild" })),
      projectionRetryFailed: vi.fn(async () => ({ src: "injected-retry" })),
      proposalsResolve: vi.fn(async () => ({ src: "injected-resolve" })),
      auditResolveChaseDebt: vi.fn(async () => ({ src: "injected-resolve-debt" })),
      bulkSeedPlanningGraph: vi.fn(async () => ({ src: "injected-seed" })),
      chapterBatchImportVerified: vi.fn(async () => ({ src: "injected-batch" })),
    })

    const injectedReadOps: StateOp[] = [
      "workflow-prepare-chapter-bundle",
      "review-audit-bundle",
      "review-l9-diagnose",
      "proposals-list",
      "audit-list-chase-debts",
    ]
    const injectedWriteOps: StateOp[] = [
      "draft-rollback-if-regressed",
      "snapshot-stage-candidate",
      "snapshot-prune-orphans",
      "draft-accept",
      "draft-archive",
      "snapshot-commit",
      "entity-upsert",
      "entity-merge-aliases",
      "projection-rebuild-community-summary",
      "projection-retry-failed",
      "proposals-resolve",
      "audit-resolve-chase-debt",
      "bulk-seed-planning-graph",
      "chapter-batch-import-verified",
    ]

    for (const op of [...injectedReadOps, ...injectedWriteOps]) {
      const res = await dispatchStateRequest(makeReq(op, { params: {} }), injectedDeps, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }
    expect(onDraftWritten).toHaveBeenCalledTimes(injectedWriteOps.length)

    // Default dynamic-import fallbacks (with readDraft & runMechanicalGate + callback invocation)
    const customListDrafts = vi.fn(async () => [makeDraft()])
    const customReadDraft = vi.fn(async () => makeDraft())
    const fallbackDeps = makeDeps({
      listDrafts: customListDrafts,
      readDraft: customReadDraft,
      runMechanicalGate: vi.fn(async () => ({}) as unknown as MechanicalGateAnyReport),
    })

    mocked.runWorkflowPrepareChapterBundle.mockResolvedValueOnce({ bundle: true })
    mocked.runReviewAuditBundle.mockResolvedValueOnce({ audit: true })
    mocked.runReviewL9Diagnose.mockImplementationOnce(
      async (_pp: string, _p: Record<string, unknown>, base: { loadStatus: (p: string) => Promise<unknown> }) => ({
        status: await base.loadStatus(PROJECT_PATH),
      }),
    )
    mocked.runProposalsList.mockResolvedValueOnce({ items: [] })
    mocked.runAuditListChaseDebts.mockImplementationOnce(
      async (_pp: string, _p: Record<string, unknown>, extra: { loadStatus: (p: string) => Promise<unknown> }) => ({
        status: await extra.loadStatus(PROJECT_PATH),
      }),
    )
    mocked.writeChapterDraftDefault.mockResolvedValueOnce({ draftId: "rb-1" })
    mocked.runDraftRollbackIfRegressed.mockImplementationOnce(
      async (
        pp: string,
        _p: Record<string, unknown>,
        extra: { writeRollbackDraft: (t: string, rp: { chapterName: string; content: string; parentDraftId: string }) => Promise<unknown> },
      ) => extra.writeRollbackDraft(pp, { chapterName: "chapter-001.md", content: "回滚稿", parentDraftId: "d0" }),
    )
    mocked.runSnapshotStageCandidate.mockResolvedValueOnce({ staged: true })
    mocked.runSnapshotPruneOrphans.mockResolvedValueOnce({ pruned: 1 })
    mocked.runDraftAccept.mockResolvedValueOnce({ accepted: 1 })
    mocked.runDraftArchive.mockResolvedValueOnce({ archived: 1 })
    mocked.runSnapshotCommit.mockResolvedValueOnce({ committed: 1 })
    mocked.runEntityUpsert.mockResolvedValueOnce({ upserted: 1 })
    mocked.runEntityMergeAliases.mockResolvedValueOnce({ merged: 1 })
    mocked.runProjectionRebuildCommunitySummary.mockResolvedValueOnce({ rebuilt: true })
    mocked.runProjectionRetryFailed.mockResolvedValueOnce({ retried: 1 })
    mocked.runProposalsResolve.mockResolvedValueOnce({ resolved: 1 })
    mocked.runAuditResolveChaseDebt.mockResolvedValueOnce({ resolvedDebt: true })
    mocked.runBulkSeedPlanningGraph.mockResolvedValueOnce({ seeded: 1 })
    mocked.runChapterBatchImportVerified.mockResolvedValueOnce({ imported: 1 })

    for (const op of [...injectedReadOps, ...injectedWriteOps]) {
      const res = await dispatchStateRequest(makeReq(op, { params: {} }), fallbackDeps, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }
    expect(mocked.writeChapterDraftDefault).toHaveBeenCalledWith(
      PROJECT_PATH,
      { chapterName: "chapter-001.md", content: "回滚稿" },
      undefined,
      { allowRollbackAtFuse: true, parentDraftId: "d0" },
    )
    expect(mocked.runDraftArchive).toHaveBeenCalledWith(
      PROJECT_PATH,
      {},
      expect.objectContaining({ listDrafts: customListDrafts, readDraft: customReadDraft }),
    )

    // Also test draft-archive & buildL9DiagBaseDeps without deps.listDrafts / deps.readDraft
    const minimalDeps = makeDeps()
    mocked.runDraftArchive.mockResolvedValueOnce({ archived: 0 })
    mocked.runReviewL9Diagnose.mockResolvedValueOnce({ diag: true })
    mocked.runDraftRollbackIfRegressed.mockResolvedValueOnce({ rolledBack: false })
    mocked.runDraftAccept.mockResolvedValueOnce({ accepted: 0 })
    await dispatchStateRequest(makeReq("draft-archive"), minimalDeps, defaultFallbackDrafts)
    await dispatchStateRequest(makeReq("review-l9-diagnose"), minimalDeps, defaultFallbackDrafts)
    await dispatchStateRequest(makeReq("draft-rollback-if-regressed"), minimalDeps, defaultFallbackDrafts)
    await dispatchStateRequest(makeReq("draft-accept"), minimalDeps, defaultFallbackDrafts)
    const archiveMinimalThird = mocked.runDraftArchive.mock.calls[mocked.runDraftArchive.mock.calls.length - 1]?.[2] as Record<string, unknown>
    expect(archiveMinimalThird.listDrafts).toBe(defaultFallbackDrafts)
    expect("readDraft" in archiveMinimalThird).toBe(false)
  })

  it("covers audit-ledger-hygiene, snapshot-validate, snapshot-backfill-legacy-facts, and snapshot-repair-ledger-hygiene parameter branches", async () => {
    const leaseSpy = vi.fn(
      async (_pp: string, input: AssertLeaseWritableInput): Promise<AssertLeaseWritableResult> => ({
        ok: true,
        leaseEnforced: false,
        resource: input.resource,
      }),
    )
    const deps = makeDeps({ assertLeaseWritable: leaseSpy })

    // 1. audit-ledger-hygiene valid & invalid params
    mocked.auditLedgerHygiene.mockResolvedValue({ ok: true, issues: [] })
    await dispatchStateRequest(
      makeReq("audit-ledger-hygiene", {
        params: { resourceStaleGapChapters: 5, foreshadowingStaleChapters: 8, checkLatestSnapshotsCount: 0 },
      }),
      deps,
      defaultFallbackDrafts,
    )
    expect(mocked.auditLedgerHygiene).toHaveBeenLastCalledWith(PROJECT_PATH, {
      resourceStaleGapChapters: 5,
      foreshadowingStaleChapters: 8,
      checkLatestSnapshotsCount: 0,
      deps: { listChapters: deps.listChapters },
    })

    await dispatchStateRequest(
      makeReq("audit-ledger-hygiene", {
        params: { resourceStaleGapChapters: 0, foreshadowingStaleChapters: 1.5, checkLatestSnapshotsCount: -1 },
      }),
      deps,
      defaultFallbackDrafts,
    )
    expect(mocked.auditLedgerHygiene).toHaveBeenLastCalledWith(PROJECT_PATH, {
      deps: { listChapters: deps.listChapters },
    })

    // 2. snapshot-validate: direct snapshot + all flags + array filters
    mocked.validateChapterSnapshotSanity.mockReturnValue({ ok: true, blockingIssues: [] })
    const directVal = await dispatchStateRequest(
      makeReq("snapshot-validate", {
        params: {
          chapterNumber: 3,
          snapshot: { chapterNumber: 3, summary: "ok" },
          strictHollowCheck: true,
          strictUnregisteredEntities: false,
          allowUnverifiedDeaths: true,
          knownLivingCharacters: ["林澈", 42],
          registeredEntities: ["青云宗", null],
        },
      }),
      deps,
      defaultFallbackDrafts,
    )
    expect(directVal.ok).toBe(true)
    expect(mocked.validateChapterSnapshotSanity).toHaveBeenLastCalledWith(
      { chapterNumber: 3, summary: "ok" },
      {
        expectedChapterNumber: 3,
        strictHollowCheck: true,
        strictUnregisteredEntities: false,
        allowUnverifiedDeaths: true,
        knownLivingCharacters: ["林澈"],
        registeredEntities: ["青云宗"],
      },
    )

    // snapshot-validate: committed source found & missing
    mocked.loadSnapshot.mockResolvedValueOnce({ chapterNumber: 4, summary: "committed" })
    const committedOk = await dispatchStateRequest(
      makeReq("snapshot-validate", { params: { chapterNumber: 4, source: "committed" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(committedOk.ok).toBe(true)
    expect(mocked.loadSnapshot).toHaveBeenCalledWith(PROJECT_PATH, 4)

    mocked.loadSnapshot.mockResolvedValueOnce(null)
    await expect(
      dispatchStateRequest(
        makeReq("snapshot-validate", { params: { chapterNumber: 9, source: "committed" } }),
        deps,
        defaultFallbackDrafts,
      ),
    ).rejects.toThrow("SNAPSHOT_NOT_FOUND: 未找到第 9 章快照")

    // snapshot-validate: staged source found & missing
    mocked.listStagedSnapshots.mockResolvedValueOnce([
      { chapterNumber: 5, rawSnapshotJson: { chapterNumber: 5, summary: "staged" } },
    ])
    const stagedOk = await dispatchStateRequest(
      makeReq("snapshot-validate", { params: { chapterNumber: 5 } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(stagedOk.ok).toBe(true)
    expect(mocked.validateChapterSnapshotSanity).toHaveBeenLastCalledWith(
      { chapterNumber: 5, summary: "staged" },
      expect.objectContaining({ expectedChapterNumber: 5, strictHollowCheck: false, strictUnregisteredEntities: true, allowUnverifiedDeaths: false }),
    )

    mocked.listStagedSnapshots.mockResolvedValueOnce([])
    await expect(
      dispatchStateRequest(
        makeReq("snapshot-validate", { params: { chapterNumber: 6 } }),
        deps,
        defaultFallbackDrafts,
      ),
    ).rejects.toThrow("SNAPSHOT_NOT_FOUND: 未找到第 6 章快照")

    // snapshot-validate: invalid chapterNumber omitted
    const noChapterVal = await dispatchStateRequest(
      makeReq("snapshot-validate", { params: { chapterNumber: 0, snapshot: { summary: "x" } } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(noChapterVal.ok).toBe(true)
    const lastValidateOpts = mocked.validateChapterSnapshotSanity.mock.calls[mocked.validateChapterSnapshotSanity.mock.calls.length - 1]?.[1] as Record<string, unknown>
    expect("expectedChapterNumber" in lastValidateOpts).toBe(false)

    // 3. snapshot-backfill-legacy-facts: dryRun=true + vector + trimmed reason vs dryRun=false + skipped/fts_only/invalid
    const backfillResult = {
      dryRun: true,
      factsUpdated: false,
      factsWouldUpdate: true,
      subjectsCleaned: 1,
      predicatesEnriched: 2,
      supersededCount: 0,
      promotionsBackfilledCount: 1,
      promotionsPersisted: false,
      promotionsPendingWrite: true,
    }
    mocked.backfillLegacyFactsAndPromotions.mockResolvedValue(backfillResult)

    const bfDry = await dispatchStateRequest(
      makeReq("snapshot-backfill-legacy-facts", {
        params: { dryRun: true, defaultIndexMode: "vector", indexModeReason: "  migrate v2  " },
      }),
      deps,
      defaultFallbackDrafts,
    )
    expect(bfDry).toEqual({ ok: true, value: backfillResult })
    expect(mocked.backfillLegacyFactsAndPromotions).toHaveBeenLastCalledWith(PROJECT_PATH, {
      dryRun: true,
      defaultIndexMode: "vector",
      indexModeReason: "migrate v2",
    })

    await dispatchStateRequest(
      makeReq("snapshot-backfill-legacy-facts", {
        params: { dryRun: false, defaultIndexMode: "skipped", indexModeReason: "   " },
      }),
      deps,
      defaultFallbackDrafts,
    )
    expect(mocked.backfillLegacyFactsAndPromotions).toHaveBeenLastCalledWith(PROJECT_PATH, {
      dryRun: false,
      defaultIndexMode: "skipped",
      writePromotionsStore: mocked.writePromotionsStore,
    })

    await dispatchStateRequest(
      makeReq("snapshot-backfill-legacy-facts", {
        params: { defaultIndexMode: "invalid_mode" },
      }),
      deps,
      defaultFallbackDrafts,
    )
    expect(mocked.backfillLegacyFactsAndPromotions).toHaveBeenLastCalledWith(PROJECT_PATH, {
      dryRun: false,
      writePromotionsStore: mocked.writePromotionsStore,
    })

    // 4. snapshot-repair-ledger-hygiene: dryRun=true (no lease) vs dryRun=false (both planning + canon lease)
    mocked.repairLedgerHygiene.mockResolvedValue({ ok: true, dryRun: true })
    leaseSpy.mockClear()
    await dispatchStateRequest(makeReq("snapshot-repair-ledger-hygiene", { params: {} }), deps, defaultFallbackDrafts)
    expect(leaseSpy).not.toHaveBeenCalled()
    expect(mocked.repairLedgerHygiene).toHaveBeenLastCalledWith(PROJECT_PATH, {
      dryRun: true,
      pruneOrphanTaints: false,
      deps: { listChapters: deps.listChapters },
    })

    mocked.repairLedgerHygiene.mockResolvedValue({ ok: true, dryRun: false })
    await dispatchStateRequest(
      makeReq("snapshot-repair-ledger-hygiene", { params: { dryRun: false, pruneOrphanTaints: true } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(leaseSpy).toHaveBeenCalledTimes(2)
    expect(leaseSpy).toHaveBeenNthCalledWith(1, PROJECT_PATH, { resource: "planning" })
    expect(leaseSpy).toHaveBeenNthCalledWith(2, PROJECT_PATH, { resource: "canon" })
    expect(mocked.repairLedgerHygiene).toHaveBeenLastCalledWith(PROJECT_PATH, {
      dryRun: false,
      pruneOrphanTaints: true,
      deps: { listChapters: deps.listChapters },
    })
  })

  it("handles handleMetaAndL9Op unsupported op and clean-rollback onDraftWritten suppression", async () => {
    const onDraftWritten = vi.fn()
    const deps = makeDeps({ onDraftWritten })

    const unknown = await handleMetaAndL9Op(
      { id: "req-unk", op: "nonexistent-meta-op" as StateOp },
      deps,
      defaultFallbackDrafts,
    )
    expect(unknown).toEqual({ ok: false, error: "不支持的 op: nonexistent-meta-op" })

    // Clean rollback with rolledBack=true or omitted -> no onDraftWritten
    mocked.handleRulesUpsertCanonicalTerms
      .mockResolvedValueOnce({ ok: false, rolledBack: true, error: "rolled" })
      .mockResolvedValueOnce({ ok: false, error: "implicit clean rollback" })
      .mockResolvedValueOnce({ ok: false, rolledBack: false, error: "dirty" })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(["array-val"])

    await handleMetaAndL9Op(makeReq("rules.upsert_canonical_terms"), deps, defaultFallbackDrafts)
    await handleMetaAndL9Op(makeReq("rules.upsert_canonical_terms"), deps, defaultFallbackDrafts)
    expect(onDraftWritten).not.toHaveBeenCalled()

    await handleMetaAndL9Op(makeReq("rules.upsert_canonical_terms"), deps, defaultFallbackDrafts)
    await handleMetaAndL9Op(makeReq("rules.upsert_canonical_terms"), deps, defaultFallbackDrafts)
    await handleMetaAndL9Op(makeReq("rules.upsert_canonical_terms"), deps, defaultFallbackDrafts)
    expect(onDraftWritten).toHaveBeenCalledTimes(3)
  })
})

describe("state-bridge-handlers — knowledge/web dispatch, draft-list, settings, pipeline, steward & reference-pack branches", () => {
  it("dispatches all 5 knowledge-* and web-* ops through STATE_OP_DISPATCH_TABLE", async () => {
    const deps = makeDeps({
      knowledgeSearch: vi.fn(async (_pp, p) => ({ kind: "kb-search", p })),
      knowledgeList: vi.fn(async (_pp, p) => ({ kind: "kb-list", p })),
      knowledgeRead: vi.fn(async (_pp, p) => ({ kind: "kb-read", p })),
      webSearch: vi.fn(async (p) => ({ kind: "web-search", p })),
      webReadPage: vi.fn(async (p) => ({ kind: "web-read", p })),
    })

    const kbWebOps: readonly StateOp[] = [
      "knowledge-search",
      "knowledge-list",
      "knowledge-read",
      "web-search",
      "web-read-page",
    ]
    for (const op of kbWebOps) {
      const res = await dispatchStateRequest(makeReq(op, { params: { query: "test" } }), deps, defaultFallbackDrafts)
      expect(res.ok).toBe(true)
    }
    expect(deps.knowledgeSearch).toHaveBeenCalledWith(PROJECT_PATH, { query: "test" })
    expect(deps.knowledgeList).toHaveBeenCalledWith(PROJECT_PATH, { query: "test" })
    expect(deps.knowledgeRead).toHaveBeenCalledWith(PROJECT_PATH, { query: "test" })
    expect(deps.webSearch).toHaveBeenCalledWith({ query: "test" })
    expect(deps.webReadPage).toHaveBeenCalledWith({ query: "test" })
  })

  it("covers draft-list parameter validation, fast-list path, and fallback filtering/pagination", async () => {
    const deps = makeDeps()

    const badParams: Record<string, unknown>[] = [
      { status: 123 },
      { status: "unknown" },
      { chapterNumber: "1" },
      { chapterNumber: 0 },
      { chapterNumber: 1.5 },
      { limit: 0 },
      { limit: 201 },
      { limit: 2.5 },
      { offset: -1 },
      { offset: 0.5 },
      { includeBody: "true" },
    ]
    for (const params of badParams) {
      const res = await dispatchStateRequest(makeReq("draft-list", { params }), deps, defaultFallbackDrafts)
      expect(res.ok).toBe(false)
    }

    // Fast path: deps.listDrafts === fallbackListDrafts
    mocked.listChapterDrafts.mockImplementationOnce(
      async (
        _pp: string,
        _unused: unknown,
        opts: { onMeta?: (m: { total: number; hasMore: boolean }) => void },
      ) => {
        opts.onMeta?.({ total: 3, hasMore: true })
        return [makeDraft({ id: "fast_1", content: "快路径正文" })]
      },
    )
    const fastDeps = makeDeps({ listDrafts: defaultFallbackDrafts })
    const fastRes = await dispatchStateRequest(
      makeReq("draft-list", { params: { status: "draft", chapterNumber: 1, limit: 1, offset: 0, includeBody: true } }),
      fastDeps,
      defaultFallbackDrafts,
    )
    expect(fastRes.ok).toBe(true)
    const fastVal = fastRes.value as { total: number; hasMore: boolean; drafts: Array<{ draftId: string; content?: string }> }
    expect(fastVal.total).toBe(3)
    expect(fastVal.hasMore).toBe(true)
    expect(fastVal.drafts[0]?.content).toBe("快路径正文")

    // Fallback path: filters by status + chapterNumber, sorts, paginates with offset & limit
    const multiDrafts = async (): Promise<ChapterDraft[]> => [
      makeDraft({ id: "d1", chapterName: "chapter-001.md", status: "draft", createdAt: 100 }),
      makeDraft({ id: "d2", chapterName: "chapter-002.md", status: "draft", createdAt: 200 }),
      makeDraft({ id: "d3", chapterName: "chapter-002.md", status: "saved", createdAt: 300 }),
      makeDraft({ id: "d4", chapterName: "chapter-002.md", status: "draft", createdAt: 400 }),
    ]
    const filteredRes = await dispatchStateRequest(
      makeReq("draft-list", { params: { status: "draft", chapterNumber: 2, offset: 1, limit: 1, includeBody: true } }),
      deps,
      multiDrafts,
    )
    expect(filteredRes.ok).toBe(true)
    const filteredVal = filteredRes.value as {
      total: number
      offset: number
      limit: number
      hasMore: boolean
      drafts: Array<{ draftId: string; content?: string }>
    }
    expect(filteredVal.total).toBe(2)
    expect(filteredVal.offset).toBe(1)
    expect(filteredVal.limit).toBe(1)
    expect(filteredVal.hasMore).toBe(false)
    expect(filteredVal.drafts.map((d) => d.draftId)).toEqual(["d2"])

    // offset > 0 without limit exercises hasPagination without limit field
    const offsetOnlyRes = await dispatchStateRequest(
      makeReq("draft-list", { params: { status: "draft", chapterNumber: 2, offset: 1 } }),
      deps,
      multiDrafts,
    )
    expect(offsetOnlyRes.ok).toBe(true)
    const offsetOnlyVal = offsetOnlyRes.value as { offset: number; limit?: number; hasMore: boolean; drafts: Array<{ draftId: string }> }
    expect(offsetOnlyVal.offset).toBe(1)
    expect("limit" in offsetOnlyVal).toBe(false)
    expect(offsetOnlyVal.hasMore).toBe(false)
    expect(offsetOnlyVal.drafts.map((d) => d.draftId)).toEqual(["d2"])
  })

  it("covers settings schema/list/get/set (including C-009 secret_ref), project-activate path guards, pipeline failures & cross-project status", async () => {
    const deps = makeDeps({
      readSetting: (key) => (key === "theme" ? "light" : null),
      writeSetting: async (_key, value) => value,
    })

    const schemaRes = await dispatchStateRequest(makeReq("schema"), deps, defaultFallbackDrafts)
    expect(schemaRes).toEqual({ ok: true, value: SETTINGS_CATALOG })

    const listRes = await dispatchStateRequest(makeReq("list"), deps, defaultFallbackDrafts)
    expect(listRes.ok).toBe(true)
    expect(Array.isArray(listRes.value)).toBe(true)

    expect((await dispatchStateRequest(makeReq("get"), deps, defaultFallbackDrafts)).ok).toBe(false)
    expect((await dispatchStateRequest(makeReq("get", { key: "unregistered.key" }), deps, defaultFallbackDrafts)).ok).toBe(false)

    // C-009 secret_ref key rejection
    const secretCategory = SECRET_REF_CATEGORIES[0]
    expect(secretCategory).toBeDefined()
    const secretSetRes = await dispatchStateRequest(
      makeReq("set", { key: secretCategory!.key, value: "sk-123" }),
      deps,
      defaultFallbackDrafts,
    )
    expect(secretSetRes.ok).toBe(false)
    expect(secretSetRes.error).toContain("C-009")

    const validSetRes = await dispatchStateRequest(
      makeReq("set", { key: "theme", value: "dark" }),
      deps,
      defaultFallbackDrafts,
    )
    expect(validSetRes).toEqual({
      ok: true,
      value: { key: "theme", storage: "appState", before: "light", after: "dark" },
    })

    // project-activate: payload.path direct + illegal path rejection (\0, \r\n, ..)
    const activateSpy = vi.fn(async (arg: { path: string; name?: string; mode: string }) => arg)
    const actDeps = makeDeps({ activateProject: activateSpy })
    const directPathAct = await dispatchStateRequest(
      makeReq("project-activate", { path: "E:/Novel/Direct" }),
      actDeps,
      defaultFallbackDrafts,
    )
    expect(directPathAct).toEqual({ ok: true, value: { path: "E:/Novel/Direct", mode: "open" } })

    for (const badPath of ["E:/Novel/\0bad", "E:/Novel/\nline", "E:/Novel/../escape"]) {
      const badRes = await dispatchStateRequest(
        makeReq("project-activate", { params: { path: badPath } }),
        actDeps,
        defaultFallbackDrafts,
      )
      expect(badRes.ok).toBe(false)
      expect(badRes.error).toContain("非法路径")
    }

    // pipeline/director start failures
    const failStartDeps = makeDeps({
      startPipeline: () => ({ ok: false, error: "busy-pipeline" }),
      startPipelineBatch: () => ({ ok: false, error: "busy-batch" }),
      startDirectorAdvance: () => ({ ok: false, error: "busy-director" }),
      startOutlineGeneration: () => ({ ok: false, error: "busy-outline" }),
      readPipeline: () => null,
    })
    expect(await dispatchStateRequest(makeReq("pipeline-start"), failStartDeps, defaultFallbackDrafts)).toEqual({
      ok: false,
      error: "busy-pipeline",
    })
    expect(await dispatchStateRequest(makeReq("pipeline-start-batch"), failStartDeps, defaultFallbackDrafts)).toEqual({
      ok: false,
      error: "busy-batch",
    })
    expect(await dispatchStateRequest(makeReq("director-advance"), failStartDeps, defaultFallbackDrafts)).toEqual({
      ok: false,
      error: "busy-director",
    })
    expect(await dispatchStateRequest(makeReq("outline-generate"), failStartDeps, defaultFallbackDrafts)).toEqual({
      ok: false,
      error: "busy-outline",
    })

    // pipeline-status unknown task & cross-project checks
    expect(
      (await dispatchStateRequest(makeReq("pipeline-status", { params: { taskId: "missing" } }), failStartDeps, defaultFallbackDrafts)).ok,
    ).toBe(false)

    const crossProjectDeps = makeDeps({
      readProjectPath: () => "E:/Novel/Active",
      readPipeline: () => ({ taskId: "t-other", projectPath: "E:/Novel/Other" }),
    })
    const crossRes = await dispatchStateRequest(
      makeReq("pipeline-status", { params: { taskId: "t-other" } }),
      crossProjectDeps,
      defaultFallbackDrafts,
    )
    expect(crossRes.ok).toBe(false)
    expect(crossRes.error).toContain("跨项目")

    const expectedMismatchRes = await dispatchStateRequest(
      makeReq("pipeline-status", {
        params: { taskId: "p-1" },
        expectedProjectPath: "E:/Novel/Different",
      }),
      deps,
      defaultFallbackDrafts,
    )
    expect(expectedMismatchRes.ok).toBe(false)
    expect(expectedMismatchRes.error).toContain("跨项目")

    const emptyActiveStatusRes = await dispatchStateRequest(
      makeReq("pipeline-status", { params: { taskId: "p-1" } }),
      makeDeps({ readProjectPath: () => "" }),
      defaultFallbackDrafts,
    )
    expect(emptyActiveStatusRes.ok).toBe(false)
    expect(emptyActiveStatusRes.error).toContain("跨项目")

    const matchingStatusRes = await dispatchStateRequest(
      makeReq("pipeline-status", {
        params: { taskId: "p-1" },
        expectedProjectPath: "e:\\novel\\bookw4\\",
      }),
      deps,
      defaultFallbackDrafts,
    )
    expect(matchingStatusRes.ok).toBe(true)

    // director-check rejects unknown param keys
    const badDirectorCheck = await dispatchStateRequest(
      makeReq("director-check", { params: { unexpected: true } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(badDirectorCheck.ok).toBe(false)
    expect(badDirectorCheck.error).toContain("unexpected")

    // draft-read rejects invalid DRAFT_ID_PATTERN & supports params.offset/limit
    const badDraftId = await dispatchStateRequest(
      makeReq("draft-read", { params: { draftId: "../bad id" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(badDraftId.ok).toBe(false)
    expect(badDraftId.error).toContain("非法 draftId")

    const draftReadParamsPaging = await dispatchStateRequest(
      makeReq("draft-read", { params: { draftId: "draft_ch01", offset: 1, limit: 1 } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(draftReadParamsPaging.ok).toBe(true)
    expect((draftReadParamsPaging.value as { content: string; offset: number; limit: number }).content).toBe("第二段正文")
  })

  it("covers default rules-get, formal-path memory, steward dynamic import fallback, and reference-pack branches", async () => {
    const onDraftWritten = vi.fn()
    const deps = makeDeps({ onDraftWritten })

    // rules-get default readOnly collector (compact=false and compact=true)
    const rulesDefault = await dispatchStateRequest(
      makeReq("rules-get", { params: { sections: ["writingStyle"], compact: true } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(rulesDefault.ok).toBe(true)

    const formalMemory = await dispatchStateRequest(
      makeReq("formal-path", { params: { kind: "memory", name: "facts" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(formalMemory).toEqual({ ok: true, value: { kind: "memory", path: `${PROJECT_PATH}/formal.md` } })

    // steward default dynamic import (read vs write)
    mocked.runStewardBridgeRequest
      .mockResolvedValueOnce({ domain: "planning", mode: "read" })
      .mockResolvedValueOnce({ domain: "planning", mode: "write" })
    const stewardRead = await dispatchStateRequest(
      makeReq("steward-planning-read", { params: { action: "inspect" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(stewardRead).toEqual({ ok: true, value: { domain: "planning", mode: "read" } })
    expect(onDraftWritten).not.toHaveBeenCalled()

    const stewardWrite = await dispatchStateRequest(
      makeReq("steward-planning-write", { params: { action: "update" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(stewardWrite).toEqual({ ok: true, value: { domain: "planning", mode: "write" } })
    expect(onDraftWritten).toHaveBeenCalledTimes(1)

    // reference-pack: tool not found, error string, valid JSON, non-JSON fallback
    mocked.createMainControlReferenceTools.mockReturnValueOnce([])
    const refMissing = await dispatchStateRequest(
      makeReq("reference-pack-inspect", { params: {} }),
      deps,
      defaultFallbackDrafts,
    )
    expect(refMissing.ok).toBe(false)
    expect(refMissing.error).toContain("未就绪")

    mocked.createMainControlReferenceTools.mockReturnValueOnce([
      { name: "search_reference_pack", execute: async () => "错误：缺少查询词" },
    ])
    const refErr = await dispatchStateRequest(
      makeReq("reference-pack-search", { params: {} }),
      deps,
      defaultFallbackDrafts,
    )
    expect(refErr).toEqual({ ok: false, error: "错误：缺少查询词" })

    mocked.createMainControlReferenceTools.mockReturnValueOnce([
      { name: "inspect_reference_pack", execute: async () => JSON.stringify({ packs: 2 }) },
    ])
    const refJson = await dispatchStateRequest(
      makeReq("reference-pack-inspect", { params: {} }),
      deps,
      defaultFallbackDrafts,
    )
    expect(refJson).toEqual({ ok: true, value: { packs: 2 } })

    mocked.createMainControlReferenceTools.mockReturnValueOnce([
      { name: "search_reference_pack", execute: async () => "非 JSON 纯文本结果" },
    ])
    const refText = await dispatchStateRequest(
      makeReq("reference-pack-search", { params: { query: "剑气" } }),
      deps,
      defaultFallbackDrafts,
    )
    expect(refText).toEqual({ ok: true, value: { text: "非 JSON 纯文本结果" } })
  })
})
