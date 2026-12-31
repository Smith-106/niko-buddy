// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

/**
 * Rust ↔ TS 契约一致性测试（W4b 全部 19 个子动作 / 20 个 StateOp + 7 个租约写动作）。
 *
 * 读取与 Rust 单测共享的黄金夹具 `src-tauri/tests/fixtures/w4-wire-golden.json`，
 * 将未经改写的 Rust wire payload 喂入 TS handler（mock domain 依赖以校验映射后的真实域入参），
 * 并验证 7 个受租约保护写动作在携带 `leaseHolder` / `leaseEtag` 时经 `dispatchStateRequest` 正常放行不死锁。
 */

import fs from "node:fs"
import path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AssertLeaseWritableInput, AssertLeaseWritableResult } from "@/lib/novel/control-plane"
import type { StateBridgeDeps, StateOp } from "./state-bridge-types"

const domainSpies = vi.hoisted(() => ({
  // control-plane
  upsertRemasterCampaign: vi.fn(),
  advanceRemasterChapterStatus: vi.fn(),
  loadRemasterCampaignStore: vi.fn(),
  loadRemasterCampaign: vi.fn(),
  queryRemasterQueue: vi.fn(),
  loadReviewLedger: vi.fn(),
  buildReviewLedgerHeatmap: vi.fn(),
  // chapter
  previewChapterTitleSync: vi.fn(),
  applyChapterTitleSync: vi.fn(),
  auditBookChapterTitles: vi.fn(),
  auditChapterTitle: vi.fn(),
  loadProjectRefactorScanInput: vi.fn(),
  planChapterRefactor: vi.fn(),
  // planning
  loadCanonicalTerms: vi.fn(),
  saveCanonicalTerms: vi.fn(),
  computeProductionCockpitMetrics: vi.fn(),
  buildVolumeBurndownSeries: vi.fn(),
  // memory
  promoteProjectAssetToGlobal: vi.fn(),
  linkGlobalAssetToProject: vi.fn(),
  loadResourceLedger: vi.fn(),
  loadForeshadowingTracker: vi.fn(),
  // review
  loadSocialAddressRulesReadOnly: vi.fn(),
  evaluateSocialAddressGate: vi.fn(),
  runOfflineZhProofread: vi.fn(),
  loadProjectCastChapters: vi.fn(),
  analyzeCastScreentimeBalance: vi.fn(),
  detectColdBenchCharacters: vi.fn(),
  parsePlatformMetrics: vi.fn(),
  importPlatformMetrics: vi.fn(),
  loadPlatformMetrics: vi.fn(),
  analyzePlatformTelemetryAttribution: vi.fn(),
  auditMacroScaleInflation: vi.fn(),
  // governance
  loadRetconPlans: vi.fn(),
  createRetconPlan: vi.fn(),
  compileRetconPatchDispatchPlan: vi.fn(),
  resolveRetconTicket: vi.fn(),
  expandRetconTermsWithAliases: vi.fn(),
  // canon / character / director / world-replay
  loadEntityAliases: vi.fn(),
  loadBookRulesReadOnly: vi.fn(),
  loadCharacterStates: vi.fn(),
  loadOutlineModel: vi.fn(),
  deriveWorldChapterRange: vi.fn(),
  buildWorldSnapshotAsOf: vi.fn(),
  diffWorldSnapshots: vi.fn(),
  // tools
  listScopeFiles: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  isTauri: () => false,
  invoke: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(async () => "林渊踏入青云宗山门。"),
    listDirectory: vi.fn(async () => []),
    fileExists: vi.fn(async () => false),
    getFileModifiedTime: vi.fn(async () => Date.parse("2026-12-31T00:00:00.000Z")),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    upsertRemasterCampaign: domainSpies.upsertRemasterCampaign,
    advanceRemasterChapterStatus: domainSpies.advanceRemasterChapterStatus,
    loadRemasterCampaignStore: domainSpies.loadRemasterCampaignStore,
    loadRemasterCampaign: domainSpies.loadRemasterCampaign,
    queryRemasterQueue: domainSpies.queryRemasterQueue,
    loadReviewLedger: domainSpies.loadReviewLedger,
    buildReviewLedgerHeatmap: domainSpies.buildReviewLedgerHeatmap,
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    previewChapterTitleSync: domainSpies.previewChapterTitleSync,
    applyChapterTitleSync: domainSpies.applyChapterTitleSync,
    auditBookChapterTitles: domainSpies.auditBookChapterTitles,
    auditChapterTitle: domainSpies.auditChapterTitle,
    loadProjectRefactorScanInput: domainSpies.loadProjectRefactorScanInput,
    planChapterRefactor: domainSpies.planChapterRefactor,
  }
})

vi.mock("@/lib/novel/planning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning")>()
  return {
    ...actual,
    loadCanonicalTerms: domainSpies.loadCanonicalTerms,
    saveCanonicalTerms: domainSpies.saveCanonicalTerms,
    computeProductionCockpitMetrics: domainSpies.computeProductionCockpitMetrics,
    buildVolumeBurndownSeries: domainSpies.buildVolumeBurndownSeries,
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    promoteProjectAssetToGlobal: domainSpies.promoteProjectAssetToGlobal,
    linkGlobalAssetToProject: domainSpies.linkGlobalAssetToProject,
    loadResourceLedger: domainSpies.loadResourceLedger,
    loadForeshadowingTracker: domainSpies.loadForeshadowingTracker,
  }
})

vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    loadSocialAddressRulesReadOnly: domainSpies.loadSocialAddressRulesReadOnly,
    evaluateSocialAddressGate: domainSpies.evaluateSocialAddressGate,
    runOfflineZhProofread: domainSpies.runOfflineZhProofread,
    loadProjectCastChapters: domainSpies.loadProjectCastChapters,
    analyzeCastScreentimeBalance: domainSpies.analyzeCastScreentimeBalance,
    detectColdBenchCharacters: domainSpies.detectColdBenchCharacters,
    parsePlatformMetrics: domainSpies.parsePlatformMetrics,
    importPlatformMetrics: domainSpies.importPlatformMetrics,
    loadPlatformMetrics: domainSpies.loadPlatformMetrics,
    analyzePlatformTelemetryAttribution: domainSpies.analyzePlatformTelemetryAttribution,
    auditMacroScaleInflation: domainSpies.auditMacroScaleInflation,
  }
})

vi.mock("@/lib/novel/governance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/governance")>()
  return {
    ...actual,
    loadRetconPlans: domainSpies.loadRetconPlans,
    createRetconPlan: domainSpies.createRetconPlan,
    compileRetconPatchDispatchPlan: domainSpies.compileRetconPatchDispatchPlan,
    resolveRetconTicket: domainSpies.resolveRetconTicket,
    expandRetconTermsWithAliases: domainSpies.expandRetconTermsWithAliases,
  }
})

vi.mock("@/lib/novel/canon", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/canon")>()
  return {
    ...actual,
    loadEntityAliases: domainSpies.loadEntityAliases,
    loadBookRulesReadOnly: domainSpies.loadBookRulesReadOnly,
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    loadCharacterStates: domainSpies.loadCharacterStates,
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    loadOutlineModel: domainSpies.loadOutlineModel,
  }
})

vi.mock("@/lib/novel/world-replay", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/world-replay")>()
  return {
    ...actual,
    deriveWorldChapterRange: domainSpies.deriveWorldChapterRange,
    buildWorldSnapshotAsOf: domainSpies.buildWorldSnapshotAsOf,
    diffWorldSnapshots: domainSpies.diffWorldSnapshots,
  }
})

vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    listScopeFiles: domainSpies.listScopeFiles,
  }
})

import { dispatchStateRequest } from "./state-bridge-handlers"
import {
  handleAuditPlatformAttribution,
  handleAuditRemasterQueue,
  handleAuditResolveRetconTicket,
  handleAuditScaleInflation,
  handlePlanningImportPlatformMetrics,
  handleReviewRetconPlan,
  handleRulesManageGlobalAssets,
  handleSnapshotRenameTitlesApply,
  handleSnapshotRenameTitlesPreview,
  handleWorkflowRemasterCampaign,
} from "./w4-industrial-handlers"
import {
  handleAuditReviewLedgerHeatmap,
  handleCanonWorldReplayDiff,
  handleGateCheckSocialAddress,
  handleGateCheckZhProofread,
  handleOpsProductionCockpit,
  handleOpsRefactorPlan,
  handleReviewCastBalance,
  handleRulesGetCanonicalTerms,
  handleRulesUpsertCanonicalTerms,
} from "./w4-exposure-handlers"

interface GoldenCase {
  id: string
  topTool: string
  subAction: string
  expectedStateOp: StateOp
  payload: Record<string, unknown>
}

interface GoldenFixture {
  schemaVersion: number
  cases: GoldenCase[]
}

const GOLDEN_PATH = path.resolve(
  process.cwd(),
  "src-tauri/tests/fixtures/w4-wire-golden.json",
)
const GOLDEN: GoldenFixture = JSON.parse(fs.readFileSync(GOLDEN_PATH, "utf-8")) as GoldenFixture
const PROJECT = "C:/books/golden-parity"

function getCase(id: string): GoldenCase {
  const found = GOLDEN.cases.find((c) => c.id === id)
  if (!found) throw new Error(`Missing golden case: ${id}`)
  return found
}

function seedDomainDefaults(): void {
  domainSpies.upsertRemasterCampaign.mockResolvedValue({ campaignId: "camp-vol1", targetChapters: [1, 2, 3] })
  domainSpies.advanceRemasterChapterStatus.mockResolvedValue({ campaignId: "camp-vol1", statusByChapter: { 2: "verified" } })
  domainSpies.loadRemasterCampaignStore.mockResolvedValue({ schemaVersion: 1, campaigns: {} })
  domainSpies.loadRemasterCampaign.mockResolvedValue({ campaignId: "camp-vol1", targetChapters: [1, 2, 3] })
  domainSpies.queryRemasterQueue.mockResolvedValue({
    campaigns: [],
    items: [
      { campaignId: "camp-vol1", chapterNumber: 1, status: "pending", quotaPerChapter: 12, score: null, baselineSha256: null, lockedFactCount: 0 },
      { campaignId: "camp-vol1", chapterNumber: 2, status: "pending", quotaPerChapter: 12, score: null, baselineSha256: null, lockedFactCount: 0 },
      { campaignId: "camp-vol1", chapterNumber: 3, status: "verified", quotaPerChapter: 12, score: null, baselineSha256: null, lockedFactCount: 0 },
    ],
    counts: { pending: 2, in_progress: 0, verified: 1, completed: 0, blocked: 0 },
    totalTargetChapters: 3,
    remainingCount: 3,
  })
  domainSpies.loadReviewLedger.mockResolvedValue({ schemaVersion: 1, updatedAt: "2026-12-31T00:00:00.000Z", entries: [] })
  domainSpies.buildReviewLedgerHeatmap.mockReturnValue({
    totalMatchedEntries: 0,
    chapterCount: 0,
    improvedChapters: 0,
    averageDeltaScore: null,
    lowestChapters: [],
    heatmap: [],
  })
  domainSpies.previewChapterTitleSync.mockResolvedValue({
    ok: true,
    confirmToken: "tok-confirm-001",
    titleChanges: [{ chapterNumber: 1, chapterPath: `${PROJECT}/QM/chapters/ch01.md` }],
  })
  domainSpies.applyChapterTitleSync.mockResolvedValue({ ok: true, appliedCount: 2 })
  domainSpies.auditBookChapterTitles.mockReturnValue({ totalChapters: 2, averageScore: 88, prioritizedQueue: [] })
  domainSpies.auditChapterTitle.mockReturnValue({
    chapterNumber: 1,
    rawTitle: "第1章 破局",
    normalizedTitle: "破局",
    charCount: 2,
    score: 80,
    issues: [],
    matchedHooks: { conflict: [], action: [], suspense: [], rhetorical: [] },
    totalHookHits: 0,
  })
  domainSpies.loadProjectRefactorScanInput.mockResolvedValue({ input: { chapters: [], files: [] }, skippedFiles: [], truncated: false })
  domainSpies.planChapterRefactor.mockReturnValue({ readonlyPreviewOnly: true, remapTable: { entries: [] }, crossReferences: [] })
  domainSpies.loadCanonicalTerms.mockResolvedValue({ version: 1, terms: [] })
  domainSpies.saveCanonicalTerms.mockResolvedValue(undefined)
  domainSpies.computeProductionCockpitMetrics.mockReturnValue({ publishedChapters: 0, bufferedChapters: 0, runwayDays: 0 })
  domainSpies.buildVolumeBurndownSeries.mockReturnValue([])
  domainSpies.promoteProjectAssetToGlobal.mockResolvedValue({
    assetId: "author-deai-v1",
    category: "anti_ai_lexicon",
    assetPath: ".niko-buddy/user-assets/author-assets/anti_ai_lexicon/author-deai-v1.json",
    absolutePath: "C:/global/author-deai-v1.json",
    contentHash: "a".repeat(64),
    linked: true,
  })
  domainSpies.linkGlobalAssetToProject.mockResolvedValue({ ref: { assetPath: ".niko-buddy/user-assets/author-assets/anti_ai_lexicon/author-deai-v1.json" }, totalRefs: 1 })
  domainSpies.loadResourceLedger.mockResolvedValue({ lastUpdated: "2026-12-31", entries: [] })
  domainSpies.loadForeshadowingTracker.mockResolvedValue({ lastUpdated: "2026-12-31", items: [] })
  domainSpies.loadSocialAddressRulesReadOnly.mockResolvedValue({
    store: { version: 1, defaultContext: "public", rules: [] },
    loadError: null,
  })
  domainSpies.evaluateSocialAddressGate.mockReturnValue({ verdict: "pass", blockingFindings: [], warnings: [] })
  domainSpies.runOfflineZhProofread.mockReturnValue({ hasBlockingPlaceholders: true, findings: [], countsByCategory: {} })
  domainSpies.loadProjectCastChapters.mockResolvedValue({
    chapters: [
      { chapterNumber: 1, text: "林砚出场" },
      { chapterNumber: 6, text: "林砚再出场" },
      { chapterNumber: 10, text: "第10章不应计入" },
    ],
    discoveredProtagonists: ["林砚"],
  })
  domainSpies.analyzeCastScreentimeBalance.mockReturnValue({ windowChapters: 5, analyzedChapterCount: 2, alerts: [] })
  domainSpies.detectColdBenchCharacters.mockReturnValue({ alerts: [] })
  domainSpies.parsePlatformMetrics.mockReturnValue({ format: "csv", metrics: [{ chapterNumber: 1, completionRate: 0.9, dropDelta: 0 }] })
  domainSpies.importPlatformMetrics.mockResolvedValue({ importedCount: 2, totalCount: 2 })
  domainSpies.loadPlatformMetrics.mockResolvedValue({
    schemaVersion: 1,
    platform: "tomato",
    updatedAt: "2026-12-31T00:00:00.000Z",
    metrics: [
      { chapterNumber: 1, completionRate: 0.9, dropDelta: 0 },
      { chapterNumber: 2, completionRate: 0.8, dropDelta: 0.1 },
    ],
  })
  domainSpies.analyzePlatformTelemetryAttribution.mockReturnValue({
    platform: "tomato",
    totalChapters: 2,
    averageCompletionRate: 0.85,
    averageReaderRetention: null,
    worstDropChapter: 2,
    worstDropDelta: 0.1,
    retentionCliffs: Array.from({ length: 12 }, (_, idx) => ({ chapterNumber: idx + 2, dropDelta: 0.1 })),
    remasterSuggestions: Array.from({ length: 12 }, (_, idx) => ({ chapterNumber: idx + 2, reason: "drop" })),
    openingPackaging: { evaluatedChapters: [1, 2], status: "watch", findings: [] },
  })
  domainSpies.auditMacroScaleInflation.mockReturnValue({
    currentChapter: 50,
    overallRiskLevel: "low",
    alerts: [],
    currencyInflation: { alertWindowCount: 0, peakMultiplier: 1 },
    realmLeapAudit: { zeroCostLeapCount: 0 },
    dormantAssets: [],
  })
  domainSpies.loadRetconPlans.mockResolvedValue({
    schemaVersion: 1,
    updatedAt: "2026-12-31T00:00:00.000Z",
    plans: [
      {
        planId: "retcon-sect-01",
        title: "修改宗门旧名",
        targetEntity: "青云宗",
        expandedTerms: ["青云宗", "青云派"],
        oldFact: "青云宗为东域第一大派",
        newFact: "玄天宗为东域第一大派",
        tickets: [{ ticketId: "tk-001", chapterNumber: 1, filePath: `${PROJECT}/QM/chapters/ch01.md`, status: "pending" }],
      },
    ],
  })
  domainSpies.createRetconPlan.mockResolvedValue({ planId: "retcon-sect-01", tickets: [] })
  domainSpies.compileRetconPatchDispatchPlan.mockResolvedValue({ planId: "retcon-sect-01", chunks: [], manualGuidance: [], staleTickets: [], readyTicketCount: 0 })
  domainSpies.resolveRetconTicket.mockResolvedValue({ ticket: { ticketId: "tk-001", status: "dismissed" }, readyForCanonSupersede: false })
  domainSpies.expandRetconTermsWithAliases.mockReturnValue(["青云宗", "青云派"])
  domainSpies.loadEntityAliases.mockResolvedValue({ version: 1, aliases: { 青云宗: ["青云派"] }, lastUpdated: "2026-12-31" })
  domainSpies.loadBookRulesReadOnly.mockResolvedValue({ loaded: false, rules: {} })
  domainSpies.loadCharacterStates.mockResolvedValue({ lastUpdated: "2026-12-31", characters: [] })
  domainSpies.loadOutlineModel.mockResolvedValue({ model: null, migratedFrom: null })
  domainSpies.deriveWorldChapterRange.mockReturnValue({ minChapter: 1, headChapter: 10 })
  domainSpies.buildWorldSnapshotAsOf.mockReturnValue({ asOfChapter: 1, isReadOnlyReplay: true, metrics: { totalResources: 0 } })
  domainSpies.diffWorldSnapshots.mockReturnValue({ summary: { totalChanges: 0 } })
  domainSpies.listScopeFiles.mockResolvedValue([])
}

beforeEach(() => {
  for (const spy of Object.values(domainSpies)) spy.mockReset()
  seedDomainDefaults()
  process.env.NIKO_BUDDY_GLOBAL_ASSETS_DIR = "C:/Users/author-global-test"
})

describe("W4b Rust↔TS wire contract parity (shared w4-wire-golden.json)", () => {
  it("covers every one of the 20 W4b StateOps in the golden fixture", () => {
    const ops = new Set(GOLDEN.cases.map((c) => c.expectedStateOp))
    const expected20: StateOp[] = [
      "workflow.remaster_campaign",
      "audit.remaster_queue",
      "audit.review_ledger_heatmap",
      "snapshot.rename_titles_preview",
      "snapshot.rename_titles_apply",
      "rules.get_canonical_terms",
      "rules.upsert_canonical_terms",
      "rules.manage_global_assets",
      "gate.check_social_address",
      "gate.check_zh_proofread",
      "review.cast_balance",
      "review.retcon_plan",
      "review.retcon_plan_create",
      "audit.resolve_retcon_ticket",
      "canon.world_replay_diff",
      "ops.production_cockpit",
      "ops.refactor_plan",
      "planning.import_platform_metrics",
      "audit.platform_attribution",
      "audit.scale_inflation",
    ]
    for (const op of expected20) {
      expect(ops.has(op), `golden fixture missing op ${op}`).toBe(true)
    }
  })

  it("maps every golden wire payload to exact domain input fields with zero validation error", async () => {
    // 1. workflow.remaster_campaign (upsert + advance)
    await handleWorkflowRemasterCampaign(getCase("remaster_campaign_upsert").payload, PROJECT)
    expect(domainSpies.upsertRemasterCampaign).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        campaignId: "camp-vol1",
        name: "第一卷精修战役",
        quotaPerChapter: 12,
        baselineSha256ByChapter: { 1: "a".repeat(64) },
        statusByChapter: { 1: "in_progress" },
      }),
    )
    await handleWorkflowRemasterCampaign(getCase("remaster_campaign_advance").payload, PROJECT)
    expect(domainSpies.advanceRemasterChapterStatus).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        campaignId: "camp-vol1",
        chapterNumber: 2,
        status: "verified",
        baselineSha256: "b".repeat(64),
      }),
    )

    // 2. audit.remaster_queue (consumes status & offset)
    const queueRes = await handleAuditRemasterQueue(getCase("remaster_queue").payload, PROJECT)
    expect(queueRes.ok).toBe(true)
    expect(queueRes.totalMatched).toBe(2)
    expect(queueRes.offset).toBe(1)
    expect((queueRes.items as Array<{ chapterNumber: number }>).map((i) => i.chapterNumber)).toEqual([2])

    // 3. audit.review_ledger_heatmap (caliber -> reviewCaliber, topLowCount -> topN, chapterRange {from,to} -> {start,end})
    await handleAuditReviewLedgerHeatmap(getCase("review_ledger_heatmap").payload, PROJECT)
    expect(domainSpies.buildReviewLedgerHeatmap).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        reviewCaliber: "cold_blind_hetero",
        campaignId: "camp-vol1",
        topN: 5,
        chapterRange: { start: 1, end: 20 },
      }),
    )

    // 4. snapshot.rename_titles_preview (renames -> titleMap)
    await handleSnapshotRenameTitlesPreview(getCase("rename_titles_preview").payload, PROJECT)
    expect(domainSpies.previewChapterTitleSync).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        titleMap: {
          1: "第1章 开局反杀宗主当场跪下",
          2: "第2章 暗流涌动夜探藏经阁",
        },
        updateH1: true,
      }),
    )

    // 5. snapshot.rename_titles_apply
    await handleSnapshotRenameTitlesApply(getCase("rename_titles_apply").payload, PROJECT)
    expect(domainSpies.applyChapterTitleSync).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({ confirmToken: "tok-confirm-001" }),
    )

    // 6-7. rules.get_canonical_terms & rules.upsert_canonical_terms
    const getTermsRes = await handleRulesGetCanonicalTerms(getCase("get_canonical_terms").payload, PROJECT)
    expect(getTermsRes.ok).toBe(true)
    const upsertTermsRes = await handleRulesUpsertCanonicalTerms(getCase("upsert_canonical_terms").payload, PROJECT)
    expect(upsertTermsRes.ok).toBe(true)
    expect(domainSpies.saveCanonicalTerms).toHaveBeenCalled()

    // 8. rules.manage_global_assets (promote: title->name, category+payload->asset; link: assetPath)
    await handleRulesManageGlobalAssets(getCase("manage_global_assets_promote").payload, PROJECT)
    expect(domainSpies.promoteProjectAssetToGlobal).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: PROJECT,
        assetId: "author-deai-v1",
        name: "作者通用去AI词库",
        asset: {
          category: "anti_ai_lexicon",
          data: {
            slopWords: ["蓦然", "骤然"],
            avoidPatterns: ["不禁.*"],
            preferredSubstitutions: { 蓦然: "忽然" },
          },
        },
      }),
    )
    await handleRulesManageGlobalAssets(getCase("manage_global_assets_link").payload, PROJECT)
    expect(domainSpies.linkGlobalAssetToProject).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: PROJECT,
        assetPath: ".niko-buddy/user-assets/author-assets/anti_ai_lexicon/author-deai-v1.json",
      }),
    )

    // 9. gate.check_social_address (context: "any" -> sceneContext omitted / no filter)
    await handleGateCheckSocialAddress(getCase("gate_check_social_address").payload, PROJECT)
    const socialArg = domainSpies.evaluateSocialAddressGate.mock.calls[0]?.[0] as Record<string, unknown>
    expect("sceneContext" in socialArg).toBe(false)

    // 10. gate.check_zh_proofread (enableRules: string[] -> Record<cat, boolean>)
    await handleGateCheckZhProofread(getCase("gate_check_zh_proofread").payload, PROJECT)
    expect(domainSpies.runOfflineZhProofread).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        eraPack: "gufeng",
        enableRules: {
          punctuation: false,
          de_di_de: false,
          repeated_char: false,
          era_forbidden: true,
          homophone_canon: false,
          placeholder: true,
        },
      }),
    )

    // 11. review.cast_balance (windowSize -> windowChapters, coldBenchThreshold -> thresholdChapters, currentChapter filters chapters)
    await handleReviewCastBalance(getCase("review_cast_balance").payload, PROJECT)
    expect(domainSpies.analyzeCastScreentimeBalance).toHaveBeenCalledWith(
      [
        { chapterNumber: 1, text: "林砚出场" },
        { chapterNumber: 6, text: "林砚再出场" },
      ],
      expect.objectContaining({ windowChapters: 5 }),
    )
    expect(domainSpies.detectColdBenchCharacters).toHaveBeenCalledWith(
      [
        { chapterNumber: 1, text: "林砚出场" },
        { chapterNumber: 6, text: "林砚再出场" },
      ],
      expect.objectContaining({ thresholdChapters: 4 }),
    )

    // 12. review.retcon_plan (list, create, compile_patch_plan)
    const retconList = await handleReviewRetconPlan(getCase("review_retcon_plan_list").payload, PROJECT)
    expect(retconList.ok).toBe(true)
    expect(domainSpies.expandRetconTermsWithAliases).toHaveBeenCalledWith("青云宗", expect.anything(), ["青云派"])

    await handleReviewRetconPlan(getCase("review_retcon_plan_create").payload, PROJECT, { allowCreate: true })
    expect(domainSpies.createRetconPlan).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        planId: "retcon-sect-01",
        title: "修改宗门旧名",
        targetEntity: "青云宗",
        oldFact: "青云宗为东域第一大派",
        newFact: "玄天宗为东域第一大派",
        extraTerms: ["青云派"],
        replacementMap: { 青云宗: "玄天宗", 青云派: "玄天宗" },
        canonSupersedeMeta: { oldEdgeIds: ["edge-001"], capChapter: 10, causedBy: "retcon-sect-01" },
      }),
    )
    await handleReviewRetconPlan(getCase("review_retcon_plan_compile").payload, PROJECT)
    expect(domainSpies.compileRetconPatchDispatchPlan).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      { maxEditsPerChunk: 10 },
    )

    // 13. audit.resolve_retcon_ticket (notes -> resolutionNote, verifiedSha256 -> updatedSha256, dismissed)
    await handleAuditResolveRetconTicket(getCase("audit_resolve_retcon_ticket").payload, PROJECT)
    expect(domainSpies.resolveRetconTicket).toHaveBeenCalledWith(
      PROJECT,
      expect.objectContaining({
        planId: "retcon-sect-01",
        ticketId: "tk-001",
        status: "dismissed",
        resolutionNote: "该处为回忆提及，无需改写",
        updatedSha256: "c".repeat(64),
      }),
    )

    // 14-16. canon.world_replay_diff, ops.production_cockpit, ops.refactor_plan
    const replayRes = await handleCanonWorldReplayDiff(getCase("canon_world_replay_diff").payload, PROJECT)
    expect(replayRes.ok).toBe(true)
    const cockpitRes = await handleOpsProductionCockpit(getCase("ops_production_cockpit").payload, PROJECT)
    expect(cockpitRes.ok).toBe(true)
    expect(domainSpies.computeProductionCockpitMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ windowDays: 14, dailyTargetWords: 4000, staleDraftDays: 5 }),
    )
    const refactorRes = await handleOpsRefactorPlan(getCase("ops_refactor_plan").payload, PROJECT)
    expect(refactorRes.ok).toBe(true)

    // 17. planning.import_platform_metrics (content -> rawText, source: fanqie -> platform: tomato)
    await handlePlanningImportPlatformMetrics(getCase("planning_import_platform_metrics").payload, PROJECT)
    expect(domainSpies.importPlatformMetrics).toHaveBeenCalledWith(
      PROJECT,
      expect.stringContaining("chapter,completion_rate"),
      expect.objectContaining({ format: "csv", platform: "tomato", mode: "replace" }),
    )

    // 18. audit.platform_attribution (cliffDropThreshold 5 -> singleDropThreshold 0.05, source, topCount=10)
    const attrRes = await handleAuditPlatformAttribution(getCase("audit_platform_attribution").payload, PROJECT)
    expect(domainSpies.analyzePlatformTelemetryAttribution).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ singleDropThreshold: 0.05, consecutiveDropChapters: 3 }),
    )
    expect(attrRes.sourceMatched).toBe(true)
    expect(attrRes.totalRetentionCliffs).toBe(12)
    expect((attrRes.retentionCliffs as unknown[]).length).toBe(10)

    // 19. audit.scale_inflation (windowChapters -> windowSize, alertMultiplier -> inflationAlertMultiplier)
    await handleAuditScaleInflation(getCase("audit_scale_inflation").payload, PROJECT)
    expect(domainSpies.auditMacroScaleInflation).toHaveBeenCalledWith(
      expect.objectContaining({ currentChapter: 50 }),
      expect.objectContaining({
        windowSize: 30,
        inflationAlertMultiplier: 3.5,
        dormantThresholdChapters: 20,
      }),
    )
  })

  it("A-03: all 7 lease-protected W4b write ops accept leaseHolder/leaseEtag through dispatchStateRequest without deadlock", async () => {
    const seenLeases: Array<{ op: string; resource: string; holder?: string; etag?: string }> = []
    const strictLeaseChecker = async (
      _pp: string,
      input: AssertLeaseWritableInput,
    ): Promise<AssertLeaseWritableResult> => {
      if (!input.holder || !input.etag) {
        throw new Error(`LEASE_REQUIRED: missing leaseHolder/leaseEtag for ${input.resource}`)
      }
      seenLeases.push({
        op: input.resource,
        resource: input.resource,
        holder: input.holder,
        etag: input.etag,
      })
      return { ok: true, leaseEnforced: true, resource: input.resource }
    }

    const deps: StateBridgeDeps = {
      readProjectPath: () => PROJECT,
      loadStatus: async () => ({ phase: "drafting" }),
      listChapters: async () => [],
      readFileText: async () => "",
      readSetting: () => "light",
      writeSetting: async (_k, v) => v,
      startPipeline: () => ({ ok: true, taskId: "p-1" }),
      startPipelineBatch: () => ({ ok: true, taskIds: [] }),
      startDirectorAdvance: () => ({ ok: true, taskId: "d-1" }),
      startOutlineGeneration: () => ({ ok: true, taskId: "o-1" }),
      upsertCharacter: async () => ({ ok: true }),
      readPipeline: () => ({ taskId: "p-1", status: "running", projectPath: PROJECT }),
      writeChapterDraft: async () => ({ draftId: "d1", path: `${PROJECT}/.qm-drafts/d1.md` }),
      resolveFormalPath: (_pp, params) => ({ kind: params.kind, path: `${PROJECT}/formal.md` }),
      onDraftWritten: vi.fn(),
      assertLeaseWritable: strictLeaseChecker,
    }

    const leaseWriteCaseIds = [
      "remaster_campaign_upsert",
      "rename_titles_apply",
      "upsert_canonical_terms",
      "manage_global_assets_promote",
      "review_retcon_plan_create",
      "audit_resolve_retcon_ticket",
      "planning_import_platform_metrics",
    ]

    for (const id of leaseWriteCaseIds) {
      const c = getCase(id)
      const res = await dispatchStateRequest(
        { id: `req-${id}`, op: c.expectedStateOp, params: c.payload },
        deps,
        async () => [],
      )
      expect(res, `lease write ${id} must succeed`).toBeDefined()
    }
    expect(seenLeases).toHaveLength(7)
    for (const entry of seenLeases) {
      expect(entry.holder).toBe("agent-writer-1")
      expect(entry.etag).toMatch(/^etag-(plan|canon)-\d{3}$/)
    }
  })
})
