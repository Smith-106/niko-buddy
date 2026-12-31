// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { ChapterDraft, NovelSessionStatus } from "@/lib/novel/control-plane"
import type { ProjectionStatusLedger } from "@/lib/novel/memory"
import type { LlmConfig, NovelConfig } from "@/types/app-config"

const mocks = vi.hoisted(() => ({
  fileExists: vi.fn(),
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  loadNovelConfig: vi.fn(),
  loadGlobalNovelConfig: vi.fn(),
  mergeEntityAliases: vi.fn(),
  appendStaleDraftArchiveAuditLog: vi.fn(),
  archiveStaleChapterDrafts: vi.fn(),
  discardChapterDraft: vi.fn(),
  externalDraftTargetKey: vi.fn(),
  getDraftGateStatus: vi.fn(),
  listChapterDrafts: vi.fn(),
  listPostAcceptProposals: vi.fn(),
  listSnapshots: vi.fn(),
  readChapterDraftById: vi.fn(),
  readDraftChapterNumber: vi.fn(),
  resolvePostAcceptProposals: vi.fn(),
  retryFailedProjections: vi.fn(),
  loadNovelSessionStatus: vi.fn(),
  reconcileArchivedDraftsInStatus: vi.fn(),
  updateNovelSessionStatus: vi.fn(),
  pruneOrphanStagedSnapshots: vi.fn(),
  generateCommunitySummaries: vi.fn(),
  loadProjectionStatusLedger: vi.fn(),
  mergeProjectionLedgerDelta: vi.fn(),
  listScopeFiles: vi.fn(),
  resolveNovelModel: vi.fn(),
  setCommunitySummaryError: vi.fn(),
  bumpDataVersion: vi.fn(),
  wikiState: null as Record<string, unknown> | null,
  warn: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: (...args: unknown[]) => mocks.fileExists(...args),
    readFile: (...args: unknown[]) => mocks.readFile(...args),
    writeFileAtomic: (...args: unknown[]) => mocks.writeFileAtomic(...args),
  }
})

vi.mock("@/lib/project-store", () => ({
  loadNovelConfig: (...args: unknown[]) => mocks.loadNovelConfig(...args),
  loadGlobalNovelConfig: (...args: unknown[]) => mocks.loadGlobalNovelConfig(...args),
}))

vi.mock("@/lib/novel/canon", () => ({
  mergeEntityAliases: (...args: unknown[]) => mocks.mergeEntityAliases(...args),
}))

vi.mock("@/lib/novel/chapter", () => ({
  appendStaleDraftArchiveAuditLog: (...args: unknown[]) =>
    mocks.appendStaleDraftArchiveAuditLog(...args),
  archiveStaleChapterDrafts: (...args: unknown[]) => mocks.archiveStaleChapterDrafts(...args),
  discardChapterDraft: (...args: unknown[]) => mocks.discardChapterDraft(...args),
  externalDraftTargetKey: (...args: unknown[]) => mocks.externalDraftTargetKey(...args),
  getDraftGateStatus: (...args: unknown[]) => mocks.getDraftGateStatus(...args),
  listChapterDrafts: (...args: unknown[]) => mocks.listChapterDrafts(...args),
  listPostAcceptProposals: (...args: unknown[]) => mocks.listPostAcceptProposals(...args),
  listSnapshots: (...args: unknown[]) => mocks.listSnapshots(...args),
  readChapterDraftById: (...args: unknown[]) => mocks.readChapterDraftById(...args),
  readDraftChapterNumber: (...args: unknown[]) => mocks.readDraftChapterNumber(...args),
  resolvePostAcceptProposals: (...args: unknown[]) => mocks.resolvePostAcceptProposals(...args),
  retryFailedProjections: (...args: unknown[]) => mocks.retryFailedProjections(...args),
}))

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    loadNovelSessionStatus: (...args: unknown[]) => mocks.loadNovelSessionStatus(...args),
    reconcileArchivedDraftsInStatus: (...args: unknown[]) =>
      mocks.reconcileArchivedDraftsInStatus(...args),
    updateNovelSessionStatus: (...args: unknown[]) => mocks.updateNovelSessionStatus(...args),
  }
})

vi.mock("@/lib/novel/host-port", () => ({
  getWikiStorePort: () => ({
    getState: () => mocks.wikiState,
  }),
}))

vi.mock("./snapshot-staging-tool", () => ({
  pruneOrphanStagedSnapshots: (...args: unknown[]) => mocks.pruneOrphanStagedSnapshots(...args),
}))

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    generateCommunitySummaries: (...args: unknown[]) => mocks.generateCommunitySummaries(...args),
    loadProjectionStatusLedger: (...args: unknown[]) => mocks.loadProjectionStatusLedger(...args),
    mergeProjectionLedgerDelta: (...args: unknown[]) => mocks.mergeProjectionLedgerDelta(...args),
  }
})

vi.mock("@/lib/novel/tools", () => ({
  listScopeFiles: (...args: unknown[]) => mocks.listScopeFiles(...args),
  resolveNovelModel: (...args: unknown[]) => mocks.resolveNovelModel(...args),
}))

vi.mock("@/lib/utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/utils")>()
  return {
    ...actual,
    logger: {
      ...actual.logger,
      warn: (...args: unknown[]) => mocks.warn(...args),
    },
  }
})

import {
  runAuditListChaseDebts,
  runAuditResolveChaseDebt,
  runDraftArchive,
  runEntityMergeAliases,
  runProjectionRebuildCommunitySummary,
  runProjectionRetryFailed,
  runProposalsList,
  runProposalsResolve,
} from "./governance-tools"

const USABLE_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "sk-live",
  model: "gpt-4o-mini",
  ollamaUrl: "",
  customEndpoint: "https://api.example.com/v1",
  maxContextSize: 32000,
}

const UNUSABLE_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "",
  model: "",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 32000,
}

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "d-1",
    chapterName: "第01章 开局",
    content: "正文",
    createdAt: 1000,
    status: "draft",
    ...overrides,
  }
}

function makeLedger(
  chapters: ProjectionStatusLedger["chapters"] = {},
): ProjectionStatusLedger {
  return {
    schemaVersion: "2",
    projections: {},
    chapters,
    auditTrail: [],
  }
}

function makeSessionStatus(overrides: Partial<NovelSessionStatus> = {}): NovelSessionStatus {
  const now = "2026-12-28T00:00:00.000Z"
  return {
    schema_version: "1",
    session_id: "sess-1",
    source: "deep_chapter_generation",
    created_at: now,
    updated_at: now,
    status: "completed",
    active_step_index: 4,
    current_task: {
      task_id: "t-1",
      conversation_id: "c-1",
      user_request: "写第10章",
      chapter_number: 10,
      checkpoint_stage: "completed",
      status: "completed",
    },
    draft: {
      draft_id: "d-10",
      file_path: "/proj/.qm-drafts/d-10.md",
      draft_status: "accepted",
      checkpoint_stage: "after_review",
      updated_at: now,
    },
    decision_gates: {
      consistency: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      anti_ai: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      quality: { status: "passed", verdict: "pass", findings: [], repair_suggestions: [], retry_count: 0 },
      overall: "pass",
    },
    evidence_refs: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.wikiState = {
    project: { id: "proj-1" },
    llmConfig: USABLE_LLM,
    novelConfig: { summaryModel: "", extractModel: "" } as NovelConfig,
    providerConfigs: {},
    aiChatModel: "chat-m",
    defaultLlmModel: "default-m",
    setCommunitySummaryError: mocks.setCommunitySummaryError,
    bumpDataVersion: mocks.bumpDataVersion,
  }
  mocks.externalDraftTargetKey.mockImplementation((_pp: string, name: string) => `key:${name}`)
  mocks.getDraftGateStatus.mockImplementation((draft: ChapterDraft) => draft.adoptionGate?.status ?? "pending")
  mocks.readDraftChapterNumber.mockImplementation((text: string) => {
    const m = /第(\d+)章/.exec(text)
    return m ? Number(m[1]) : undefined
  })
  mocks.listChapterDrafts.mockResolvedValue([])
  mocks.readChapterDraftById.mockResolvedValue(null)
  mocks.listScopeFiles.mockResolvedValue([])
  mocks.discardChapterDraft.mockResolvedValue(undefined)
  mocks.archiveStaleChapterDrafts.mockResolvedValue({
    archivedIds: [],
    keptIds: [],
    protectedReadyIds: [],
    skippedIds: [],
    auditLogPath: undefined,
  })
  mocks.appendStaleDraftArchiveAuditLog.mockResolvedValue("/proj/.qm-drafts/archive-audit.jsonl")
  mocks.reconcileArchivedDraftsInStatus.mockResolvedValue(makeSessionStatus())
  mocks.pruneOrphanStagedSnapshots.mockResolvedValue({ pruned: 1, kept: 2 })
  mocks.loadNovelConfig.mockResolvedValue(null)
  mocks.loadGlobalNovelConfig.mockResolvedValue(null)
  mocks.listSnapshots.mockResolvedValue([])
  mocks.loadProjectionStatusLedger.mockResolvedValue(makeLedger())
  mocks.mergeProjectionLedgerDelta.mockResolvedValue(new Set())
  mocks.generateCommunitySummaries.mockResolvedValue(undefined)
  mocks.resolveNovelModel.mockReturnValue(USABLE_LLM)
})

describe("runDraftArchive", () => {
  it("throws when neither explicit draft ids nor archiveStale nor cleanupOrphanStagedSnapshots is specified", async () => {
    await expect(runDraftArchive("/proj", {})).rejects.toThrow(/draft\.archive 需要提供/)
    await expect(runDraftArchive("/proj", { draftId: "   ", draftIds: ["", 42] })).rejects.toThrow(
      /draft\.archive 需要提供/,
    )
  })

  it("handles explicit ids: not_found, already_saved, protected ready/manual/gate, partial override, force override, and targetKey fallback", async () => {
    const drafts = new Map<string, ChapterDraft>([
      ["saved-1", makeDraft({ id: "saved-1", status: "saved" })],
      ["ready-1", makeDraft({ id: "ready-1", adoptionGate: { status: "passed" } })],
      ["manual-1", makeDraft({ id: "manual-1", sourceConversationId: "manual" })],
      ["gate-passed", makeDraft({ id: "gate-passed", chapterName: "第02章" })],
      ["partial-passed", makeDraft({ id: "partial-passed", partial: true, adoptionGate: { status: "passed" } })],
      ["blocked-1", makeDraft({ id: "blocked-1", chapterName: "broken-name", adoptionGate: { status: "blocked" } })],
    ])
    mocks.readChapterDraftById.mockImplementation(async (_pp: string, id: string) => drafts.get(id) ?? null)
    mocks.getDraftGateStatus.mockImplementation((draft: ChapterDraft) =>
      draft.id === "gate-passed" ? "passed" : (draft.adoptionGate?.status ?? "pending"),
    )
    mocks.externalDraftTargetKey.mockImplementation((_pp: string, name: string) => {
      if (name === "broken-name") throw new Error("bad chapter name")
      return `target:${name}`
    })
    mocks.listChapterDrafts.mockResolvedValue([
      drafts.get("saved-1")!,
      drafts.get("ready-1")!,
      makeDraft({ id: "pending-x", status: "pending" as ChapterDraft["status"] }),
    ])

    const res = await runDraftArchive("/proj", {
      draftId: " missing-1 ",
      draftIds: ["saved-1", "ready-1", "manual-1", "gate-passed", "partial-passed", "blocked-1", "blocked-1"],
    })

    expect(res.ok).toBe(true)
    expect(res.archivedIds).toEqual(["partial-passed", "blocked-1"])
    expect(res.skipped).toEqual([
      { draftId: "missing-1", reason: "not_found" },
      { draftId: "saved-1", reason: "already_saved" },
      { draftId: "ready-1", reason: "protected_ready_draft (pass force=true to override)" },
      { draftId: "manual-1", reason: "protected_ready_draft (pass force=true to override)" },
      { draftId: "gate-passed", reason: "protected_ready_draft (pass force=true to override)" },
    ])
    expect(res.auditLogPath).toBe("/proj/.qm-drafts/archive-audit.jsonl")
    expect(res.statusJsonReconciled).toBe(true)
    expect(res.remainingActiveDraftCount).toBe(1)
    expect(res.totalDraftCount).toBe(3)
    expect(res.physicalFilesDeleted).toBe(0)
    expect(mocks.warn).toHaveBeenCalledWith(
      "mcp:draft.archive",
      "externalDraftTargetKey fallback",
      expect.objectContaining({ chapterName: "broken-name" }),
    )
    // Verify force=true archives protected ready draft
    const resForce = await runDraftArchive("/proj", { draftId: "ready-1", force: true })
    expect(resForce.archivedIds).toEqual(["ready-1"])
  })

  it("handles archiveStale with chapter number extraction, keepLatestPerChapter clamping, dedup, orphan cleanup, and degraded reconcile", async () => {
    mocks.listScopeFiles.mockResolvedValueOnce([
      { name: "第03章 风起.md", path: "/proj/QM/chapters/ch3.md" },
      { name: "prologue.md", path: "/proj/QM/chapters/第05章.md" },
      { name: "notes.md", path: "/proj/QM/chapters/notes.md" },
    ])
    mocks.readChapterDraftById.mockResolvedValueOnce(makeDraft({ id: "d-dup", adoptionGate: { status: "blocked" } }))
    mocks.archiveStaleChapterDrafts.mockResolvedValueOnce({
      archivedIds: ["d-dup", "d-stale-2"],
      keptIds: ["d-keep"],
      protectedReadyIds: ["d-ready"],
      skippedIds: ["d-skip"],
      auditLogPath: "/proj/.qm-drafts/stale-audit.jsonl",
    })

    const res = await runDraftArchive("/proj", {
      draftId: "d-dup",
      archiveStale: true,
      keepLatestPerChapter: 99,
      archiveObsoleteForFormalChapters: false,
      cleanupOrphanStagedSnapshots: true,
    })

    expect(mocks.archiveStaleChapterDrafts).toHaveBeenCalledWith("/proj", {
      keepLatestPerChapter: 5,
      formalChapterNumbers: new Set([3, 5]),
      archiveUnreviewedForFormalChapters: false,
      actor: "mcp:draft.archive",
    })
    expect(res.archivedIds).toEqual(["d-dup", "d-stale-2"])
    expect(res.staleReport).toEqual({
      archivedCount: 2,
      keptCount: 1,
      protectedReadyIds: ["d-ready"],
      skippedCount: 1,
    })
    expect(res.orphanStagedCleanup).toEqual({ pruned: 1, kept: 2 })
    // Explicit archive already set auditLogPath so stale.auditLogPath does not overwrite it
    expect(res.auditLogPath).toBe("/proj/.qm-drafts/archive-audit.jsonl")

    // Second call: only archiveStale + listChapters throws + listDrafts throws + reconcile throws + keepLatestPerChapter < 1
    mocks.listScopeFiles.mockRejectedValueOnce(new Error("chapters dir missing"))
    mocks.archiveStaleChapterDrafts.mockResolvedValueOnce({
      archivedIds: ["d-only-stale"],
      keptIds: [],
      protectedReadyIds: [],
      skippedIds: [],
      auditLogPath: "/proj/.qm-drafts/stale-only.jsonl",
    })
    mocks.listChapterDrafts.mockRejectedValueOnce(new Error("disk transient error"))
    mocks.reconcileArchivedDraftsInStatus.mockRejectedValueOnce(new Error("lock timeout"))

    const degraded = await runDraftArchive("/proj", {
      archiveStale: true,
      keepLatestPerChapter: 0,
    })

    expect(mocks.archiveStaleChapterDrafts).toHaveBeenLastCalledWith("/proj", {
      keepLatestPerChapter: 1,
      formalChapterNumbers: new Set(),
      archiveUnreviewedForFormalChapters: true,
      actor: "mcp:draft.archive",
    })
    expect(mocks.reconcileArchivedDraftsInStatus).toHaveBeenLastCalledWith({
      projectPath: "/proj",
      archivedDraftIds: ["d-only-stale"],
      activeDraftIds: undefined,
    })
    expect(degraded.listDraftsDegraded).toBe(true)
    expect(degraded.statusJsonReconciled).toBe(false)
    expect(degraded.remainingActiveDraftCount).toBeNull()
    expect(degraded.totalDraftCount).toBeNull()
    expect(degraded.auditLogPath).toBe("/proj/.qm-drafts/stale-only.jsonl")

    // Third call: cleanupOrphanStagedSnapshots only -> auditLogPath is null
    mocks.listChapterDrafts.mockResolvedValueOnce([])
    mocks.reconcileArchivedDraftsInStatus.mockResolvedValueOnce(null)
    const cleanupOnly = await runDraftArchive("/proj", { cleanupOrphanStagedSnapshots: true })
    expect(cleanupOnly.auditLogPath).toBeNull()
    expect(cleanupOnly.statusJsonReconciled).toBe(false)
  })
})

describe("runProjectionRebuildCommunitySummary", () => {
  it("rebuilds with default store configs, model override, collects failed ledger chapters, and clears store UI error", async () => {
    mocks.listSnapshots.mockResolvedValueOnce([3, 12, 7])
    mocks.loadProjectionStatusLedger.mockResolvedValueOnce(
      makeLedger({
        "2": {
          community_summary: {
            projection: "community_summary",
            category: "mutates_existing_non_rebuildable",
            status: "failed",
            last_error: "summary failed",
            updated_at: "2026-12-27T00:00:00Z",
          },
        },
        "4": {
          community_summary: {
            projection: "community_summary",
            category: "mutates_existing_non_rebuildable",
            status: "committed",
            last_error: "",
            updated_at: "2026-12-27T00:00:00Z",
          },
        },
        invalid: {
          community_summary: {
            projection: "community_summary",
            category: "mutates_existing_non_rebuildable",
            status: "failed",
            last_error: "bad key",
            updated_at: "2026-12-27T00:00:00Z",
          },
        },
      }),
    )

    const res = await runProjectionRebuildCommunitySummary("/proj", { model: "  gpt-override  " })

    expect(res).toMatchObject({
      ok: true,
      rebuilt: true,
      targetChapter: 12,
      clearedChapters: [2, 12],
      selectedSlot: "override",
      resolvedModel: "gpt-4o-mini",
    })
    expect(mocks.mergeProjectionLedgerDelta).toHaveBeenCalledTimes(1)
    expect(mocks.setCommunitySummaryError).toHaveBeenCalledWith(null)
  })

  it("fills summary slot when base summaryModel is empty, and handles null wiki store state gracefully", async () => {
    mocks.wikiState = null
    mocks.loadNovelConfig.mockRejectedValueOnce(new Error("cfg read fail"))
    mocks.loadGlobalNovelConfig.mockRejectedValueOnce(new Error("global fail"))
    mocks.listSnapshots.mockRejectedValueOnce(new Error("snap fail"))
    mocks.loadProjectionStatusLedger.mockRejectedValueOnce(new Error("ledger fail"))
    mocks.resolveNovelModel.mockReturnValueOnce({ ...USABLE_LLM, model: "resolved-summary" })

    const clearUiError = vi.fn()
    const res = await runProjectionRebuildCommunitySummary(
      "/proj",
      { chapterNumber: 8 },
      { clearUiError },
    )

    expect(res).toMatchObject({
      ok: true,
      rebuilt: true,
      targetChapter: 8,
      clearedChapters: [8],
      selectedSlot: "summary",
      resolvedModel: "resolved-summary",
    })
    expect(clearUiError).toHaveBeenCalledTimes(1)
    expect(mocks.generateCommunitySummaries).toHaveBeenCalledWith(
      "/proj",
      expect.objectContaining({ model: "resolved-summary" }),
      expect.objectContaining({ summaryModel: "resolved-summary", taskModels: { summary: "resolved-summary" } }),
      undefined,
      expect.any(Function),
    )
  })

  it("falls back from unusable summary slot to extract slot (project/global/resolved model) and returns NO_USABLE_SUMMARY_MODEL when both fail", async () => {
    // 1. summary unusable -> extract usable with global extract model
    mocks.loadNovelConfig.mockResolvedValueOnce({ summaryModel: "", extractModel: "" } as NovelConfig)
    mocks.loadGlobalNovelConfig.mockResolvedValueOnce({ taskModels: { extract: "global-extract" } } as NovelConfig)
    mocks.resolveNovelModel
      .mockReturnValueOnce(UNUSABLE_LLM)
      .mockReturnValueOnce({ ...USABLE_LLM, model: "extract-llm-model" })

    const resExtract = await runProjectionRebuildCommunitySummary("/proj", {})
    expect(resExtract).toMatchObject({
      ok: true,
      rebuilt: true,
      targetChapter: 1,
      selectedSlot: "extract",
      resolvedModel: "extract-llm-model",
    })
    expect(mocks.generateCommunitySummaries).toHaveBeenLastCalledWith(
      "/proj",
      expect.objectContaining({ model: "extract-llm-model" }),
      expect.objectContaining({ summaryModel: "global-extract" }),
      undefined,
      expect.any(Function),
    )

    // 2. summary unusable -> extract usable without configured extractModel -> falls back to extractLlm.model
    mocks.loadNovelConfig.mockResolvedValueOnce({} as NovelConfig)
    mocks.loadGlobalNovelConfig.mockResolvedValueOnce(null)
    mocks.resolveNovelModel
      .mockReturnValueOnce(UNUSABLE_LLM)
      .mockReturnValueOnce({ ...USABLE_LLM, model: "fallback-extract-only" })

    const resExtractModel = await runProjectionRebuildCommunitySummary("/proj", {})
    expect(resExtractModel).toMatchObject({ ok: true, selectedSlot: "extract" })
    expect(mocks.generateCommunitySummaries).toHaveBeenLastCalledWith(
      "/proj",
      expect.objectContaining({ model: "fallback-extract-only" }),
      expect.objectContaining({ summaryModel: "fallback-extract-only" }),
      undefined,
      expect.any(Function),
    )

    // 3. neither summary nor extract usable
    mocks.resolveNovelModel
      .mockReturnValueOnce({ ...UNUSABLE_LLM, model: "bad-sum" })
      .mockReturnValueOnce({ ...UNUSABLE_LLM, model: "" })

    const resNone = await runProjectionRebuildCommunitySummary("/proj", {})
    expect(resNone).toMatchObject({
      ok: false,
      rebuilt: false,
      errorCode: "NO_USABLE_SUMMARY_MODEL",
      resolvedSummaryModel: "bad-sum",
      resolvedExtractModel: null,
    })
  })

  it("handles onError callback failureCause and direct throw from generateCommunitySummaries, recording failed delta and UI error", async () => {
    mocks.generateCommunitySummaries.mockImplementationOnce(
      async (_pp: string, _llm: LlmConfig, _nc: NovelConfig, _ec: unknown, onError?: (c: unknown) => void) => {
        onError?.(new Error("first callback cause"))
        onError?.(new Error("second ignored cause"))
      },
    )
    mocks.mergeProjectionLedgerDelta.mockRejectedValueOnce(new Error("ledger disk full"))
    const setUiError = vi.fn()

    const res = await runProjectionRebuildCommunitySummary(
      "/proj",
      { chapterNumber: 6 },
      { setUiError },
    )

    expect(res).toMatchObject({
      ok: false,
      rebuilt: false,
      targetChapter: 6,
      error: "first callback cause",
    })
    expect(setUiError).toHaveBeenCalledWith("first callback cause")
    expect(mocks.warn).toHaveBeenCalledWith(
      "mcp:projection.rebuild_community_summary",
      "community summary rebuild failed",
      expect.objectContaining({ error: "first callback cause" }),
    )
  })
})

describe("runProposalsList & runProposalsResolve", () => {
  it("normalizes status, optional chapterNumber, and limit bounds in runProposalsList", async () => {
    mocks.listPostAcceptProposals.mockResolvedValue({ items: [], total: 0 })

    const r1 = await runProposalsList("/proj", { status: "pending_review", chapterNumber: 4, limit: 300 })
    expect(r1).toEqual({ ok: true, items: [], total: 0 })
    expect(mocks.listPostAcceptProposals).toHaveBeenLastCalledWith("/proj", {
      status: "pending_review",
      chapterNumber: 4,
      limit: 200,
    })

    await runProposalsList("/proj", { status: "reviewed", chapterNumber: 0, limit: -1 })
    expect(mocks.listPostAcceptProposals).toHaveBeenLastCalledWith("/proj", {
      status: "reviewed",
      limit: 1,
    })

    await runProposalsList("/proj", { status: "unknown" })
    expect(mocks.listPostAcceptProposals).toHaveBeenLastCalledWith("/proj", {
      status: "all",
      limit: 50,
    })
  })

  it("validates action and target flags in runProposalsResolve and forwards valid payloads", async () => {
    await expect(runProposalsResolve("/proj", { action: "invalid" })).rejects.toThrow(
      /accept、reject 或 prune/,
    )
    await expect(runProposalsResolve("/proj", { action: "accept" })).rejects.toThrow(
      /acceptAllPending/,
    )
    await expect(runProposalsResolve("/proj", { action: "reject", ids: ["", 123] })).rejects.toThrow(
      /rejectAllPending/,
    )

    mocks.resolvePostAcceptProposals.mockResolvedValue({ resolvedCount: 2 })

    const rAccept = await runProposalsResolve("/proj", {
      action: "accept",
      ids: ["p1", "  ", 99, "p2"],
    })
    expect(rAccept).toEqual({ ok: true, resolvedCount: 2 })
    expect(mocks.resolvePostAcceptProposals).toHaveBeenLastCalledWith("/proj", {
      action: "accept",
      ids: ["p1", "p2"],
    })

    await runProposalsResolve("/proj", {
      action: "reject",
      rejectAllPending: true,
      rejectionReason: "  redundant  ",
    })
    expect(mocks.resolvePostAcceptProposals).toHaveBeenLastCalledWith("/proj", {
      action: "reject",
      rejectAllPending: true,
      rejectionReason: "redundant",
    })

    await runProposalsResolve("/proj", {
      action: "accept",
      acceptAllPending: true,
    })
    expect(mocks.resolvePostAcceptProposals).toHaveBeenLastCalledWith("/proj", {
      action: "accept",
      acceptAllPending: true,
    })

    await runProposalsResolve("/proj", {
      action: "prune",
      keepLatestReviewed: 5,
    })
    expect(mocks.resolvePostAcceptProposals).toHaveBeenLastCalledWith("/proj", {
      action: "prune",
      keepLatestReviewed: 5,
    })
  })
})

describe("runProjectionRetryFailed & runEntityMergeAliases", () => {
  it("delegates retryFailedProjections and wires rebuildCommunitySummary for success, error, and errorCode paths", async () => {
    mocks.retryFailedProjections.mockImplementationOnce(
      async (_pp: string, opts: { rebuildCommunitySummary: (ch: number) => Promise<Record<string, unknown>> }) => {
        const okRes = await opts.rebuildCommunitySummary(5)
        mocks.generateCommunitySummaries.mockRejectedValueOnce(new Error("boom"))
        const errRes = await opts.rebuildCommunitySummary(6)
        mocks.resolveNovelModel.mockReturnValueOnce(UNUSABLE_LLM).mockReturnValueOnce(UNUSABLE_LLM)
        const noModelRes = await opts.rebuildCommunitySummary(7)
        return { ok: true, okRes, errRes, noModelRes }
      },
    )

    const out = await runProjectionRetryFailed("/proj", {
      chapterNumber: 5,
      projection: "  community_summary ",
      dryRun: true,
    })

    expect(mocks.retryFailedProjections).toHaveBeenCalledWith(
      "/proj",
      expect.objectContaining({
        chapterNumber: 5,
        projection: "community_summary",
        dryRun: true,
      }),
      undefined,
    )
    expect(out).toMatchObject({
      ok: true,
      okRes: { ok: true, rebuilt: true },
      errRes: { ok: false, rebuilt: false, error: "boom" },
      noModelRes: {
        ok: false,
        rebuilt: false,
        errorCode: "NO_USABLE_SUMMARY_MODEL",
        message: expect.any(String),
      },
    })
  })

  it("normalizes inputs for runEntityMergeAliases and bumps wiki store data version", async () => {
    mocks.mergeEntityAliases.mockResolvedValue({ ok: true, merged: 2 })

    const r1 = await runEntityMergeAliases("/proj", {
      canonicalName: "  周守业 ",
      aliasNames: [" 周兄 ", "", 42, "守业"],
      entityType: " character ",
      archiveAliasPages: false,
    })
    expect(r1).toEqual({ ok: true, merged: 2 })
    expect(mocks.mergeEntityAliases).toHaveBeenLastCalledWith("/proj", {
      canonicalName: "周守业",
      aliasNames: ["周兄", "守业"],
      entityType: "character",
      archiveAliasPages: false,
    })
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)

    await runEntityMergeAliases("/proj", {})
    expect(mocks.mergeEntityAliases).toHaveBeenLastCalledWith("/proj", {
      canonicalName: "",
      aliasNames: [],
      archiveAliasPages: true,
    })
  })
})

describe("runAuditListChaseDebts & runAuditResolveChaseDebt", () => {
  it("lists, classifies effective statuses, filters, slices events/debts, and handles fallback errors", async () => {
    const events = Array.from({ length: 25 }, (_, i) => ({
      debt_id: "d-active-overdue",
      event_type: "interest_accrued" as const,
      amount: 1,
      chapter: i + 1,
    }))
    const status = makeSessionStatus({
      current_task: {
        task_id: "t-12",
        conversation_id: "c-12",
        user_request: "写第12章",
        chapter_number: 12,
        checkpoint_stage: "completed",
        status: "completed",
      },
      chase_debt: {
        debts: [
          {
            id: "d-active",
            debt_type: "hook_strength",
            ref: "未来到期",
            source_chapter: 10,
            due_chapter: 15,
            original_amount: 10,
            current_amount: 10,
            interest_rate: 1,
            status: "active",
          },
          {
            id: "d-active-overdue",
            debt_type: "hook_strength",
            ref: "已超期活跃债",
            source_chapter: 5,
            due_chapter: 9,
            original_amount: 10,
            current_amount: 13,
            interest_rate: 1,
            status: "active",
          },
          {
            id: "d-overdue-future",
            debt_type: "hook_strength",
            ref: "标记逾期但未超过due",
            source_chapter: 11,
            due_chapter: 14,
            original_amount: 5,
            current_amount: 5,
            interest_rate: 1,
            status: "overdue",
          },
          {
            id: "d-paid",
            debt_type: "hook_strength",
            ref: "已结清",
            source_chapter: 2,
            due_chapter: 4,
            original_amount: 5,
            current_amount: 0,
            interest_rate: 1,
            status: "paid",
          },
          {
            id: "d-written-off",
            debt_type: "hook_strength",
            ref: "已核销",
            source_chapter: 3,
            due_chapter: 5,
            original_amount: 5,
            current_amount: 0,
            interest_rate: 1,
            status: "written_off",
          },
        ],
        debt_events: events,
        updated_at: "2026-12-28T12:00:00Z",
      },
    })
    mocks.loadNovelSessionStatus.mockResolvedValueOnce(status)
    mocks.listSnapshots.mockResolvedValueOnce([8, 11])

    const allRes = await runAuditListChaseDebts("/proj", {})
    expect(allRes).toMatchObject({
      ok: true,
      currentChapter: 12,
      total: 5,
      filteredCount: 5,
      counts: { active: 1, overdue: 2, paid: 1, written_off: 1 },
      updatedAt: "2026-12-28T12:00:00Z",
    })
    expect(allRes.recentEvents).toHaveLength(20)
    const debts = allRes.debts as Array<{ id: string; effectiveStatus: string; overdueChapters: number }>
    expect(debts.find((d) => d.id === "d-active-overdue")).toMatchObject({
      effectiveStatus: "overdue",
      overdueChapters: 3,
    })
    expect(debts.find((d) => d.id === "d-overdue-future")).toMatchObject({
      effectiveStatus: "overdue",
      overdueChapters: 0,
    })

    // Filtered + limit + explicit currentChapter (at ch 20, d-active with due 15 also becomes overdue -> 3 total)
    mocks.loadNovelSessionStatus.mockResolvedValueOnce(status)
    mocks.listSnapshots.mockResolvedValueOnce([])
    const filtered = await runAuditListChaseDebts("/proj", {
      status: "overdue",
      limit: 1,
      currentChapter: 20,
    })
    expect(filtered.filteredCount).toBe(3)
    expect(filtered.debts).toHaveLength(1)

    // Fallback when loaders fail -> empty ledger & currentChapter 0
    mocks.loadNovelSessionStatus.mockRejectedValueOnce(new Error("read failed"))
    mocks.listSnapshots.mockRejectedValueOnce(new Error("snap failed"))
    const fallback = await runAuditListChaseDebts("/proj", { status: "bogus" })
    expect(fallback).toEqual({
      ok: true,
      currentChapter: 0,
      total: 0,
      filteredCount: 0,
      counts: { active: 0, overdue: 0, paid: 0, written_off: 0 },
      debts: [],
      recentEvents: [],
      updatedAt: null,
    })
  })

  it("validates params, detects missing ledger/debt, handles idempotent alreadyResolved, and resolves active debt", async () => {
    await expect(runAuditResolveChaseDebt("/proj", {})).rejects.toThrow(/缺少非空 `debtId`/)
    await expect(
      runAuditResolveChaseDebt("/proj", { debtId: "d1", resolution: "invalid", reason: "r" }),
    ).rejects.toThrow(/`resolution` 必须为/)
    await expect(
      runAuditResolveChaseDebt("/proj", { debtId: "d1", resolution: "paid", reason: "   " }),
    ).rejects.toThrow(/缺少核销理由/)

    // Missing chase_debt ledger -> CHASE_DEBT_NOT_FOUND
    mocks.updateNovelSessionStatus.mockImplementationOnce(
      async (_pp: string, updater: (s: NovelSessionStatus | null) => NovelSessionStatus | null) =>
        updater(makeSessionStatus({ chase_debt: undefined })),
    )
    await expect(
      runAuditResolveChaseDebt("/proj", { debtId: "d1", resolution: "paid", reason: "done" }),
    ).rejects.toThrow(/CHASE_DEBT_NOT_FOUND/)

    // Missing specific debt id -> CHASE_DEBT_NOT_FOUND
    mocks.updateNovelSessionStatus.mockImplementationOnce(
      async (_pp: string, updater: (s: NovelSessionStatus | null) => NovelSessionStatus | null) =>
        updater(
          makeSessionStatus({
            chase_debt: { debts: [], debt_events: [], updated_at: "2026-12-28T00:00:00Z" },
          }),
        ),
    )
    await expect(
      runAuditResolveChaseDebt("/proj", { debtId: "d-missing", resolution: "written_off", reason: "na" }),
    ).rejects.toThrow(/未找到欠账 d-missing/)

    // Already resolved (idempotent): updater returns null, bumpDataVersion is NOT called
    const alreadyPaidStatus = makeSessionStatus({
      chase_debt: {
        debts: [
          {
            id: "d-done",
            debt_type: "hook_strength",
            ref: "已付",
            source_chapter: 1,
            due_chapter: 3,
            original_amount: 10,
            current_amount: 0,
            interest_rate: 1,
            status: "paid",
          },
        ],
        debt_events: [],
        updated_at: "2026-12-28T00:00:00Z",
      },
    })
    mocks.listSnapshots.mockRejectedValueOnce(new Error("snap error"))
    mocks.updateNovelSessionStatus.mockImplementationOnce(
      async (_pp: string, updater: (s: NovelSessionStatus | null) => NovelSessionStatus | null) => {
        const res = updater(alreadyPaidStatus)
        expect(res).toBeNull()
        return res
      },
    )
    const idem = await runAuditResolveChaseDebt("/proj", {
      debtId: "d-done",
      resolution: "paid",
      reason: "repeat",
    })
    expect(idem).toMatchObject({
      ok: true,
      resolved: true,
      alreadyResolved: true,
      debtId: "d-done",
      chapter: 10,
      remainingActiveCount: 0,
      remainingOverdueCount: 0,
    })
    expect(mocks.bumpDataVersion).not.toHaveBeenCalled()

    // Active debt resolved -> calls updateChaseDebtStatus, computes remaining counts, bumps data version
    const activeStatus = makeSessionStatus({
      chase_debt: {
        debts: [
          {
            id: "d-target",
            debt_type: "hook_strength",
            ref: "待结清",
            source_chapter: 5,
            due_chapter: 8,
            original_amount: 10,
            current_amount: 12,
            interest_rate: 1,
            status: "overdue",
          },
          {
            id: "d-other-active",
            debt_type: "hook_strength",
            ref: "另一笔活跃",
            source_chapter: 9,
            due_chapter: 20,
            original_amount: 5,
            current_amount: 5,
            interest_rate: 1,
            status: "active",
          },
          {
            id: "d-other-overdue",
            debt_type: "hook_strength",
            ref: "另一笔逾期",
            source_chapter: 4,
            due_chapter: 7,
            original_amount: 5,
            current_amount: 8,
            interest_rate: 1,
            status: "active",
          },
        ],
        debt_events: [],
        updated_at: "2026-12-28T00:00:00Z",
      },
    })
    mocks.listSnapshots.mockResolvedValueOnce([11, 15])
    mocks.updateNovelSessionStatus.mockImplementationOnce(
      async (_pp: string, updater: (s: NovelSessionStatus | null) => NovelSessionStatus | null) =>
        updater(activeStatus),
    )

    const resolved = await runAuditResolveChaseDebt("/proj", {
      debtId: "d-target",
      resolution: "written_off",
      reason: "主线改道自然消解",
      chapter: 16,
    })
    expect(resolved).toMatchObject({
      ok: true,
      resolved: true,
      alreadyResolved: false,
      debtId: "d-target",
      resolution: "written_off",
      reason: "主线改道自然消解",
      chapter: 16,
      remainingActiveCount: 2,
      remainingOverdueCount: 1,
    })
    expect((resolved.debt as { status: string; current_amount: number })?.status).toBe("written_off")
    expect(mocks.bumpDataVersion).toHaveBeenCalledTimes(1)
  })
})
