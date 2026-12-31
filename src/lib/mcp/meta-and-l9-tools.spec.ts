// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { MAX_MECHANICAL_GATE_TEXT_CHARS, type StateBridgeDeps } from "./state-bridge-types"

const mocked = vi.hoisted(() => ({
  workflowNextOverride: null as null | ((pp: string, p: Record<string, unknown>, deps: { loadStatus: (path: string) => Promise<unknown> }) => Promise<unknown>),
  prepareWriteContextOverride: null as null | ((pp: string, p: Record<string, unknown>, deps: Record<string, unknown>) => Promise<unknown>),
  listBindableNovelCharacters: vi.fn<() => Promise<string[]>>(async () => []),
  loadCharacterStates: vi.fn<() => Promise<{ characters: Array<{ characterName: string }> }>>(async () => ({ characters: [] })),
  loadForeshadowingOverride: null as null | ((pp: string) => Promise<unknown>),
  auditPacingOverride: null as null | ((pp: string, opts?: unknown) => Promise<unknown>),
  suggestCallbacksOverride: null as null | ((pp: string, opts?: unknown) => Promise<unknown>),
  auditStyleDriftOverride: null as null | ((pp: string, opts?: unknown) => Promise<unknown>),
  auditCharacterVoicesOverride: null as null | ((pp: string, opts?: unknown) => Promise<unknown>),
}))

vi.mock("./workflow-draft-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./workflow-draft-tools")>()
  return {
    ...actual,
    runWorkflowNext: async (pp: string, p: Record<string, unknown>, deps: { loadStatus: (path: string) => Promise<unknown> }) => {
      if (mocked.workflowNextOverride) return mocked.workflowNextOverride(pp, p, deps)
      return actual.runWorkflowNext(pp, p, deps as never)
    },
  }
})

vi.mock("./context-inspection-prepare", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context-inspection-prepare")>()
  return {
    ...actual,
    runPrepareWriteContext: async (pp: string, p: Record<string, unknown>, deps: Record<string, unknown>) => {
      if (mocked.prepareWriteContextOverride) return mocked.prepareWriteContextOverride(pp, p, deps)
      return actual.runPrepareWriteContext(pp, p, deps as never)
    },
  }
})

vi.mock("@/lib/novel/character", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/character")>()
  return {
    ...actual,
    listBindableNovelCharacters: mocked.listBindableNovelCharacters,
    loadCharacterStates: mocked.loadCharacterStates,
  }
})

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: async (pp: string) => {
      if (mocked.loadForeshadowingOverride) return mocked.loadForeshadowingOverride(pp) as never
      return actual.loadForeshadowingTracker(pp)
    },
  }
})

vi.mock("@/lib/novel/planning", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/planning")>()
  return {
    ...actual,
    auditProjectPacingCadence: async (pp: string, opts?: unknown) => {
      if (mocked.auditPacingOverride) return mocked.auditPacingOverride(pp, opts) as never
      return actual.auditProjectPacingCadence(pp, opts as never)
    },
    suggestProjectCastCallbacks: async (pp: string, opts?: unknown) => {
      if (mocked.suggestCallbacksOverride) return mocked.suggestCallbacksOverride(pp, opts) as never
      return actual.suggestProjectCastCallbacks(pp, opts as never)
    },
  }
})

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    auditProjectStyleDriftRadar: async (pp: string, opts?: unknown) => {
      if (mocked.auditStyleDriftOverride) return mocked.auditStyleDriftOverride(pp, opts) as never
      return actual.auditProjectStyleDriftRadar(pp, opts as never)
    },
  }
})

vi.mock("@/lib/novel/review", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/review")>()
  return {
    ...actual,
    auditProjectCharacterVoices: async (pp: string, opts?: unknown) => {
      if (mocked.auditCharacterVoicesOverride) return mocked.auditCharacterVoicesOverride(pp, opts) as never
      return actual.auditProjectCharacterVoices(pp, opts as never)
    },
  }
})

import { runReviewAuditBundle, runWorkflowPrepareChapterBundle } from "./bundle-tools"
import { runDraftRollbackIfRegressed, runReviewL9Diagnose } from "./l9-diagnose-tool"
import {
  listStagedSnapshots,
  removeStagedSnapshot,
  runSnapshotStageCandidate,
} from "./snapshot-staging-tool"
import { handleStateRequest } from "./state-bridge"

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft-v2",
    chapterName: "chapter-05.md",
    content: "他深吸一口气，推开了铁门。\n他深吸一口气，走向走廊。\n他深吸一口气，回头看了一眼。\n他深吸一口气，握紧了长剑。",
    status: "draft",
    createdAt: 2000,
    parentDraftId: "draft-v1",
    ...overrides,
  } as ChapterDraft
}

describe("meta-and-l9 zero-LLM MCP tools", () => {
  beforeEach(() => {
    mocked.workflowNextOverride = null
    mocked.prepareWriteContextOverride = null
    mocked.loadForeshadowingOverride = null
    mocked.auditPacingOverride = null
    mocked.suggestCallbacksOverride = null
    mocked.auditStyleDriftOverride = null
    mocked.auditCharacterVoicesOverride = null
    mocked.listBindableNovelCharacters.mockReset()
    mocked.listBindableNovelCharacters.mockResolvedValue([])
    mocked.loadCharacterStates.mockReset()
    mocked.loadCharacterStates.mockResolvedValue({ characters: [] })
  })

  it("review.l9_diagnose detects structural signals and builds targeted Track L9 directive", async () => {
    const draft = makeDraft()
    const res = await runReviewL9Diagnose(
      "/novel",
      {
        draftId: draft.id,
        targetOverall: 9.2,
        round: 2,
        dimensionScores: {
          consistency: 9.2,
          continuity: 9.1,
          character: 8.6,
          thrill: 8.4,
          pacing: 8.7,
          pull: 8.2,
        },
      },
      {
        listDrafts: async () => [draft],
        listChapters: async () => [],
        readFileText: async () => "",
      },
    )
    expect(res.zeroLlm).toBe(true)
    const diag = res.structuralDiagnosis as { flags: string[]; instructions: string[] }
    expect(diag.flags.some((f) => f.startsWith("repeated_opening:"))).toBe(true)
    expect(String(res.directive)).toContain("Track L9")
    expect(String(res.directive)).toContain("追读力 pull")
  })

  it("draft.rollback_if_regressed enforces SHA-256 lock and restores baseline into .qm-drafts/ on regression", async () => {
    const baseline = makeDraft({
      id: "draft-v1",
      content: "基线版本：干净自然的正文。",
      parentDraftId: undefined,
      createdAt: 1000,
    })
    const candidate = makeDraft({
      id: "draft-v2",
      content: "退化版本：引入机械错误。",
      parentDraftId: "draft-v1",
    })
    const candSha = await computeCheckpointDigest(candidate.content)
    const writeChapterDraft = vi.fn(async (_pp: string, p: Record<string, unknown>) => ({
      draftId: "draft-v3-restored",
      chapterName: p.chapterName,
    }))

    // Wrong SHA fails closed
    await expect(
      runDraftRollbackIfRegressed(
        "/novel",
        { draftId: candidate.id, expectedSha256: "0".repeat(64) },
        {
          listDrafts: async () => [baseline, candidate],
          listChapters: async () => [],
          readFileText: async () => "",
          writeChapterDraft,
        },
      ),
    ).rejects.toThrow("DRAFT_SHA256_MISMATCH")

    // Mechanical regression triggers rollback to baseline in .qm-drafts/
    const runMechanicalGate = vi.fn(async (input: { text: string }) => {
      const isBaseline = input.text.includes("基线版本")
      return {
        verdict: isBaseline ? "pass" : "fail",
        summary: {
          p0ErrorCount: isBaseline ? 0 : 2,
          p0WarningCount: 0,
          p1ErrorCount: 0,
          p1WarningCount: 0,
        },
        metricsSummary: { slopPenalty: isBaseline ? 0.1 : 1.5, slopClassification: "low" },
        issues: [],
      } as never
    })
    const out = await runDraftRollbackIfRegressed(
      "/novel",
      { draftId: candidate.id, expectedSha256: candSha },
      {
        listDrafts: async () => [baseline, candidate],
        listChapters: async () => [],
        readFileText: async () => "",
        runMechanicalGate,
        writeChapterDraft,
      },
    )
    expect(out.rolledBack).toBe(true)
    expect(out.regressed).toBe(true)
    expect(writeChapterDraft).toHaveBeenCalledWith(
      "/novel",
      expect.objectContaining({
        chapterName: "chapter-05.md",
        content: baseline.content,
        parentDraftId: "draft-v1",
      }),
    )
  })

  it("snapshot.stage_candidate stages ChapterSnapshot JSON into .novel/staging/snapshots without mutating formal memory", async () => {
    const files = new Map<string, string>()
    const fsDeps = {
      createDirectory: vi.fn(async () => {}),
      writeFileAtomic: vi.fn(async (p: string, c: string) => {
        files.set(p, c)
      }),
      listDirectory: vi.fn(async () =>
        [...files.keys()].map((p) => ({
          name: p.split("/").pop() ?? "",
          path: p,
          is_dir: false,
        })),
      ),
      readFile: vi.fn(async (p: string) => files.get(p) ?? ""),
      deleteFile: vi.fn(async (p: string) => {
        files.delete(p)
      }),
    }

    const staged = await runSnapshotStageCandidate(
      "/novel",
      {
        chapterNumber: 7,
        sourceDraftId: "draft-7",
        snapshot: {
          summary: "林清在雨夜潜入档案室发现旧名单。",
          characters: [{ name: "林清", status: "受伤" }],
          events: ["潜入档案室"],
        },
      },
      fsDeps,
    )
    expect(staged.staged).toBe(true)
    expect(staged.formalMemoryMutated).toBe(false)
    expect(staged.path).toBe("/novel/.novel/staging/snapshots/ch-7.json")

    const listed = await listStagedSnapshots("/novel", fsDeps)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.chapterNumber).toBe(7)
    expect(listed[0]?.summaryPreview).toContain("潜入档案室")

    await removeStagedSnapshot("/novel", 7, fsDeps)
    expect(await listStagedSnapshots("/novel", fsDeps)).toHaveLength(0)
  })

  it("handleStateRequest dispatches single-roundtrip prepare and audit bundles cleanly", async () => {
    const draft = makeDraft()
    const deps: StateBridgeDeps = {
      readProjectPath: () => "/novel",
      loadStatus: async () => ({ current_chapter: 4 }),
      listChapters: async () => [],
      readFileText: async () => "",
      readSetting: () => null,
      writeSetting: async () => null,
      startPipeline: () => ({ ok: false, error: "off" }),
      startPipelineBatch: () => ({ ok: false, error: "off" }),
      startDirectorAdvance: () => ({ ok: false, error: "off" }),
      startOutlineGeneration: () => ({ ok: false, error: "off" }),
      upsertCharacter: async () => ({}),
      readPipeline: () => null,
      writeChapterDraft: async () => ({}),
      listDrafts: async () => [draft],
      readRulesSnapshot: async () => ({ bookRules: { rules: [] } }),
      workflowNext: async () => ({ targetChapter: 5, recommendedAction: "draft" }),
      prepareWriteContext: async (_pp, p) => ({ prepareId: "prep-1", targetChapter: p.targetChapter, limit: p.limit }),
      runMechanicalGate: async () => ({
        verdict: "pass",
        summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
        metricsSummary: { slopPenalty: 0.05, slopClassification: "low" },
        issues: [],
      }) as never,
      resolveFormalPath: () => ({}),
    }

    const prepResp = await handleStateRequest(
      { id: "r1", op: "workflow-prepare-chapter-bundle", params: {} },
      deps,
    )
    expect(prepResp.ok).toBe(true)
    const prepVal = prepResp.value as Record<string, unknown>
    expect(prepVal.targetChapter).toBe(5)
    expect(prepVal.singleRoundtrip).toBe(true)
    expect((prepVal.preparedContext as Record<string, unknown>).limit).toBe(50_000)

    const auditResp = await handleStateRequest(
      { id: "r2", op: "review-audit-bundle", params: { draftId: draft.id } },
      deps,
    )
    expect(auditResp.ok).toBe(true)
    const auditVal = auditResp.value as Record<string, unknown>
    expect(auditVal.singleRoundtrip).toBe(true)
    expect(typeof auditVal.bodySha256).toBe("string")
    expect((auditVal.l9Diagnosis as Record<string, unknown>).zeroLlm).toBe(true)

    const auditNoContentResp = await handleStateRequest(
      { id: "r3", op: "review-audit-bundle", params: { draftId: draft.id, includeContent: false } },
      deps,
    )
    expect(auditNoContentResp.ok).toBe(true)
    const auditNoContent = auditNoContentResp.value as Record<string, unknown>
    expect(auditNoContent.contentOmitted).toBe(true)
    expect(auditNoContent.content).toBeUndefined()
    expect(auditNoContent.contentChars).toBe(draft.content.length)
  })

  it("review.l9_diagnose auto-loads persisted 6-dim scores from status.json and rollback blocks cross-chapter mismatch + supports fuse-safe rollback writer", async () => {
    const baseline = makeDraft({
      id: "draft-v1",
      chapterName: "chapter-05.md",
      content: "基线版本：林清在屋檐下听雨，平静收尾。",
      parentDraftId: undefined,
      createdAt: 1000,
    })
    const candidate = makeDraft({
      id: "draft-v2",
      chapterName: "chapter-05.md",
      content: "退化版本：他深吸一口气，转身推开门。",
      parentDraftId: "draft-v1",
    })
    const otherChapter = makeDraft({
      id: "draft-other-ch",
      chapterName: "chapter-06.md",
      content: "第6章基线。",
      parentDraftId: undefined,
    })
    const loadStatus = vi.fn(async () => ({
      current_chapter: 5,
      external_draft_states: {
        "draft-v1": {
          dimension_results: {
            consistency: { score: 9.4 },
            continuity: { score: 9.2 },
            character: { score: 9.1 },
            thrill: { score: 9.0 },
            pacing: { score: 9.1 },
            pull: { score: 9.2 },
          },
        },
        "draft-v2": {
          dimension_results: {
            consistency: { score: 9.1 },
            continuity: { score: 8.9 },
            character: { score: 8.5 },
            thrill: { score: 8.0 },
            pacing: { score: 8.2 },
            pull: { score: 7.9 },
          },
        },
      },
    }))

    // 1. review.l9_diagnose auto-loads persisted dimensionScores when omitted
    const diag = await runReviewL9Diagnose(
      "/novel",
      { draftId: candidate.id, targetOverall: 9.2 },
      {
        listDrafts: async () => [baseline, candidate],
        listChapters: async () => [],
        readFileText: async () => "",
        loadStatus: loadStatus as never,
      },
    )
    expect(String(diag.directive)).toContain("追读力 pull")

    // 2. Cross-chapter baseline triggers ROLLBACK_CHAPTER_MISMATCH
    const candSha = await computeCheckpointDigest(candidate.content)
    await expect(
      runDraftRollbackIfRegressed(
        "/novel",
        { draftId: candidate.id, baselineDraftId: otherChapter.id, expectedSha256: candSha },
        {
          listDrafts: async () => [otherChapter, candidate],
          listChapters: async () => [],
          readFileText: async () => "",
        },
      ),
    ).rejects.toThrow("ROLLBACK_CHAPTER_MISMATCH")

    // 3. Score regression auto-loaded from status.json triggers rollback via writeRollbackDraft (fuse-safe path)
    const writeRollbackDraft = vi.fn(async (_pp: string, p: Record<string, unknown>) => ({
      draftId: "draft-restored-at-fuse",
      chapterName: p.chapterName,
    }))
    const rollbackRes = await runDraftRollbackIfRegressed(
      "/novel",
      { draftId: candidate.id, expectedSha256: candSha },
      {
        listDrafts: async () => [baseline, candidate],
        listChapters: async () => [],
        readFileText: async () => "",
        loadStatus: loadStatus as never,
        runMechanicalGate: async () =>
          ({
            verdict: "pass",
            summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
            metricsSummary: { slopPenalty: 0.1, slopClassification: "low" },
            issues: [],
          }) as never,
        writeRollbackDraft,
      },
    )
    expect(rollbackRes.rolledBack).toBe(true)
    expect(writeRollbackDraft).toHaveBeenCalledTimes(1)
  })
})

function makeBaseBridgeDeps(overrides: Partial<StateBridgeDeps> = {}): StateBridgeDeps {
  return {
    readProjectPath: () => "/novel",
    loadStatus: async () => null,
    listChapters: async () => [
      { name: "chapter-01.md", path: "/novel/wiki/chapters/chapter-01.md" },
      { name: "chapter-02.md", path: "/novel/wiki/chapters/chapter-02.md" },
    ],
    readFileText: async (path: string) => {
      if (path.endsWith("chapter-01.md")) return "第一章正文：林清推开窗，听见雨打青石板的声音。"
      throw new Error("ENOENT")
    },
    readSetting: () => null,
    writeSetting: async () => null,
    startPipeline: () => ({ ok: false, error: "off" }),
    startPipelineBatch: () => ({ ok: false, error: "off" }),
    startDirectorAdvance: () => ({ ok: false, error: "off" }),
    startOutlineGeneration: () => ({ ok: false, error: "off" }),
    upsertCharacter: async () => ({}),
    readPipeline: () => null,
    writeChapterDraft: async () => ({}),
    resolveFormalPath: () => ({}),
    ...overrides,
  }
}

describe("bundle-tools full branch & fallback coverage", () => {
  beforeEach(() => {
    mocked.workflowNextOverride = null
    mocked.prepareWriteContextOverride = null
    mocked.loadForeshadowingOverride = null
    mocked.auditPacingOverride = null
    mocked.suggestCallbacksOverride = null
    mocked.auditStyleDriftOverride = null
    mocked.auditCharacterVoicesOverride = null
    mocked.listBindableNovelCharacters.mockReset()
    mocked.listBindableNovelCharacters.mockResolvedValue([])
    mocked.loadCharacterStates.mockReset()
    mocked.loadCharacterStates.mockResolvedValue({ characters: [] })
  })

  it("runWorkflowPrepareChapterBundle covers default fallback runners, target/limit clamping, task, includeDrafts=false, and >12 draft tie sorting", async () => {
    const loadStatus = vi.fn(async () => ({ current_chapter: 2 }))
    mocked.workflowNextOverride = async (pp, p, extraDeps) => {
      await extraDeps.loadStatus(pp)
      return p.targetChapter !== undefined ? { targetChapter: p.targetChapter } : {}
    }
    mocked.prepareWriteContextOverride = async (_pp, p, extraDeps) => ({
      targetChapter: p.targetChapter,
      limit: p.limit,
      task: p.task,
      hasReadDraft: typeof extraDeps.readDraft === "function",
    })

    // 14 drafts with ties on createdAt to cover tie-breaker & .slice(0, 12)
    const manyDrafts: ChapterDraft[] = Array.from({ length: 14 }, (_, idx) =>
      makeDraft({
        id: `draft-${String(idx).padStart(2, "0")}`,
        createdAt: idx < 4 ? 5000 : 1000 + idx,
      }),
    )
    const fallbackListDrafts = vi.fn(async () => manyDrafts)

    // Default fallback path: omits workflowNext / prepareWriteContext / readRulesSnapshot / listDrafts, adds readDraft + task + limit clamping
    const res1 = await runWorkflowPrepareChapterBundle(
      "/novel",
      { targetChapter: 3, limit: 200, task: "  写第3章冲突  " },
      makeBaseBridgeDeps({ loadStatus, readDraft: async () => manyDrafts[0]! }),
      fallbackListDrafts,
    )
    expect(loadStatus).toHaveBeenCalledWith("/novel")
    expect(res1.targetChapter).toBe(3)
    expect(res1.preparedContext).toEqual({
      targetChapter: 3,
      limit: 1_000,
      task: "写第3章冲突",
      hasReadDraft: true,
    })
    const draftsRes = res1.drafts as { total: number; items: Array<{ draftId: string }> }
    expect(draftsRes.total).toBe(14)
    expect(draftsRes.items).toHaveLength(12)
    expect(draftsRes.items[0]?.draftId).toBe("draft-03")
    expect(draftsRes.items[3]?.draftId).toBe("draft-00")

    // Fallback targetChapter -> 1 when workflowNext omits numeric targetChapter/nextChapter, clamp max limit, includeDrafts=false skips listDrafts
    fallbackListDrafts.mockClear()
    const res2 = await runWorkflowPrepareChapterBundle(
      "/novel",
      { limit: 999_999, task: "   ", includeDrafts: false },
      makeBaseBridgeDeps({ loadStatus }),
      fallbackListDrafts,
    )
    expect(res2.targetChapter).toBe(1)
    expect(res2.preparedContext).toEqual({
      targetChapter: 1,
      limit: 50_000,
      task: undefined,
      hasReadDraft: false,
    })
    expect((res2.drafts as { total: number }).total).toBe(0)
    expect(fallbackListDrafts).not.toHaveBeenCalled()
  })

  it("runWorkflowPrepareChapterBundle infers targetChapter from workflowNext.targetChapter when params.targetChapter is omitted (Issue #108)", async () => {
    const prepareWriteContext = vi.fn(async (_pp: string, p: Record<string, unknown>) => ({
      targetChapter: p.targetChapter,
      limit: p.limit,
    }))
    const res = await runWorkflowPrepareChapterBundle(
      "/novel",
      {},
      makeBaseBridgeDeps({
        workflowNext: async () => ({ targetChapter: 7, recommendedAction: "draft" }),
        prepareWriteContext,
        readRulesSnapshot: async () => ({ bookRules: { rules: [] } }),
      }),
      async () => [],
    )
    expect(res.targetChapter).toBe(7)
    expect((res.preparedContext as Record<string, unknown>).targetChapter).toBe(7)
    expect(prepareWriteContext).toHaveBeenCalledWith(
      "/novel",
      expect.objectContaining({ targetChapter: 7 }),
    )

    // Legacy nextChapter fallback remains supported when targetChapter is absent
    const legacyRes = await runWorkflowPrepareChapterBundle(
      "/novel",
      {},
      makeBaseBridgeDeps({
        workflowNext: async () => ({ nextChapter: 6, recommendedAction: "draft" }),
        prepareWriteContext,
        readRulesSnapshot: async () => ({ bookRules: { rules: [] } }),
      }),
      async () => [],
    )
    expect(legacyRes.targetChapter).toBe(6)
  })

  it("runReviewAuditBundle covers validation errors, draft via readDraft/listDrafts, chapter mode, and default gate/rules fallbacks", async () => {
    const draft = makeDraft({ id: "draft-audit-1", chapterName: "chapter-01.md" })
    const fallbackListDrafts = vi.fn(async () => [draft])
    const baseDeps = makeBaseBridgeDeps()

    // Neither draftId nor chapter / both provided
    await expect(runReviewAuditBundle("/novel", {}, baseDeps, fallbackListDrafts)).rejects.toThrow("必须且只能提供")
    await expect(
      runReviewAuditBundle("/novel", { draftId: draft.id, chapter: "1" }, baseDeps, fallbackListDrafts),
    ).rejects.toThrow("必须且只能提供")

    // Invalid draftId format
    await expect(
      runReviewAuditBundle("/novel", { draftId: "../evil" }, baseDeps, fallbackListDrafts),
    ).rejects.toThrow("非法 draftId")

    // Draft not found via fallback listDrafts & via deps.readDraft
    await expect(
      runReviewAuditBundle("/novel", { draftId: "draft-missing" }, baseDeps, fallbackListDrafts),
    ).rejects.toThrow("找不到草稿")
    await expect(
      runReviewAuditBundle(
        "/novel",
        { draftId: "draft-missing" },
        makeBaseBridgeDeps({ readDraft: async () => null }),
        fallbackListDrafts,
      ),
    ).rejects.toThrow("找不到草稿")

    // Chapter mode when project has no chapters
    await expect(
      runReviewAuditBundle(
        "/novel",
        { chapter: "1" },
        makeBaseBridgeDeps({ listChapters: async () => [] }),
        fallbackListDrafts,
      ),
    ).rejects.toThrow("项目下没有正式章节")

    // Chapter mode with default mechanicalGate + default rulesSnapshot + explicit L9 params
    const chAudit = await runReviewAuditBundle(
      "/novel",
      {
        chapter: "1",
        targetOverall: 9.3,
        dimensionScores: { consistency: 9.5, pull: 8.5 },
        characterNames: ["林清"],
      },
      baseDeps,
      fallbackListDrafts,
    )
    expect((chAudit.target as { kind: string; number: number }).kind).toBe("chapter")
    expect(chAudit.content).toContain("林清推开窗")
    expect(chAudit.singleRoundtrip).toBe(true)

    // Draft mode using deps.readDraft + default loadStatus callback inside l9Diagnosis
    const loadStatus = vi.fn(async () => null)
    const draftAudit = await runReviewAuditBundle(
      "/novel",
      { draftId: draft.id },
      makeBaseBridgeDeps({ readDraft: async () => draft, loadStatus }),
      fallbackListDrafts,
    )
    expect((draftAudit.target as { kind: string }).kind).toBe("draft")
    expect(loadStatus).toHaveBeenCalledWith("/novel")
  })
})

describe("l9-diagnose-tool full branch coverage", () => {
  beforeEach(() => {
    mocked.listBindableNovelCharacters.mockReset()
    mocked.listBindableNovelCharacters.mockResolvedValue([])
    mocked.loadCharacterStates.mockReset()
    mocked.loadCharacterStates.mockResolvedValue({ characters: [] })
  })

  it("covers resolveProjectCastNames, extractPersistedScoresFromStatus variants, resolveTargetProse branches, and clamping", async () => {
    const baseDeps = {
      listDrafts: async () => [makeDraft({ id: "d-ok", content: "林清推门走进雨夜，听见瓦片轻响。" })],
      listChapters: async () => [{ name: "chapter-01.md", path: "/novel/wiki/chapters/chapter-01.md" }],
      readFileText: async () => "林清举起油灯，照亮石阶上的脚印。",
    }

    // 1. Validation errors in resolveTargetProse
    await expect(runReviewL9Diagnose("/novel", { draftId: "bad/id" }, baseDeps)).rejects.toThrow("非法 draftId")
    await expect(
      runReviewL9Diagnose("/novel", { text: "字".repeat(MAX_MECHANICAL_GATE_TEXT_CHARS + 1) }, baseDeps),
    ).rejects.toThrow("文本长度超过上限")
    await expect(runReviewL9Diagnose("/novel", { draftId: "missing-draft" }, baseDeps)).rejects.toThrow("找不到草稿")
    await expect(
      runReviewL9Diagnose("/novel", { chapter: "1" }, { ...baseDeps, listChapters: async () => [] }),
    ).rejects.toThrow("项目下没有正式章节")
    await expect(runReviewL9Diagnose("/novel", {}, baseDeps)).rejects.toThrow("必须提供 draftId / chapter / text 之一")

    // 2. Explicit text + caller characterNames + array persisted scores ignored when caller scores provided + clamping
    const callerRes = await runReviewL9Diagnose(
      "/novel",
      {
        text: "林清站在石阶上望向长街尽头，冷雨顺着帽檐滑落。",
        characterNames: ["林清", "  ", 42],
        targetOverall: 4.0,
        round: 99,
        dimensionScores: {
          consistency: 12,
          continuity: 8,
          character: 5,
          thrill: -2,
          pacing: Number.NaN,
        },
      },
      baseDeps,
    )
    expect(callerRes.targetOverall).toBe(6.0)
    expect(callerRes.round).toBe(5)
    expect(callerRes.characterNamesSource).toBe("caller")
    expect(callerRes.dimensionScoresSource).toBe("caller")
    expect((callerRes.target as { kind: string }).kind).toBe("text")

    // 3. Explicit text WITH draftId + loadCharacterNames returning valid names + status.draft array dimension_results
    const arrayScoreRes = await runReviewL9Diagnose(
      "/novel",
      {
        text: "林清回身拔剑，雨水在刃口炸开细雾。",
        draftId: "d-arr",
        characterNames: ["   "],
      },
      {
        ...baseDeps,
        loadCharacterNames: async () => ["林清", "一", " 林清 ", "沈微"],
        loadStatus: async () =>
          ({
            draft: { draft_id: "d-arr" },
            dimension_results: [
              null,
              { dimensionKey: "unknown", score: 9 },
              { dimensionKey: "consistency", score: Number.NaN },
              { dimensionKey: "pull", score: 8.1 },
            ],
          }) as never,
      },
    )
    expect((arrayScoreRes.target as { kind: string }).kind).toBe("draft")
    expect(arrayScoreRes.characterNamesSource).toBe("auto_project_cast")
    expect(arrayScoreRes.characterNamesCount).toBe(2)
    expect(arrayScoreRes.dimensionScoresSource).toBe("persisted_review")

    // 4. loadCharacterNames returning only short names -> "none"; empty persisted scores -> "none"; chapter target
    const chRes = await runReviewL9Diagnose(
      "/novel",
      { chapter: "1", targetOverall: 15, round: -2, dimensionScores: [] },
      {
        ...baseDeps,
        loadCharacterNames: async () => ["甲"],
      },
    )
    expect(chRes.targetOverall).toBe(10.0)
    expect(chRes.round).toBe(1)
    expect(chRes.characterNamesSource).toBe("none")
    expect((chRes.target as { kind: string }).kind).toBe("chapter")

    // 5. loadCharacterNames throws -> outer catch fallback to "none"; loadStatus throws -> safeLoadStatusForL9 fallback
    const catchRes = await runReviewL9Diagnose(
      "/novel",
      { draftId: "d-ok" },
      {
        ...baseDeps,
        readDraft: async (_pp, id) => (id === "d-ok" ? makeDraft({ id: "d-ok", content: "短句。" }) : null),
        loadCharacterNames: async () => {
          throw new Error("cast loader failed")
        },
        loadStatus: async () => {
          throw new Error("status broken")
        },
      },
    )
    expect(catchRes.characterNamesSource).toBe("none")
    expect(catchRes.dimensionScoresSource).toBe("none")

    // 6. Default auto-cast success & failure branches (listBindableNovelCharacters + loadCharacterStates)
    mocked.listBindableNovelCharacters.mockResolvedValueOnce(["陆明", "甲"])
    mocked.loadCharacterStates.mockResolvedValueOnce({ characters: [{ characterName: "谢安" }, { characterName: "陆明" }] })
    const autoOk = await runReviewL9Diagnose("/novel", { text: "陆明与谢安对坐饮茶。" }, baseDeps)
    expect(autoOk.characterNamesSource).toBe("auto_project_cast")
    expect(autoOk.characterNamesCount).toBe(2)

    mocked.listBindableNovelCharacters.mockRejectedValueOnce(new Error("bindable err"))
    mocked.loadCharacterStates.mockRejectedValueOnce(new Error("states err"))
    const autoFail = await runReviewL9Diagnose(
      "/novel",
      { draftId: "d-empty-scores" },
      {
        ...baseDeps,
        listDrafts: async () => [makeDraft({ id: "d-empty-scores", content: "正文。" })],
        loadStatus: async () =>
          ({
            external_draft_states: {
              "d-empty-scores": { dimension_results: { consistency: { score: "not-a-num" } } },
            },
          }) as never,
      },
    )
    expect(autoFail.characterNamesSource).toBe("none")
    expect(autoFail.dimensionScoresSource).toBe("none")
  })

  it("covers runDraftRollbackIfRegressed validation errors, verdict/P1 regression, metrics.slop, no-regression, force=true, default gate, and missing writer", async () => {
    const baseline = makeDraft({
      id: "draft-base",
      chapterName: "chapter-05.md",
      content: "林清推开木门，走入微凉的庭院，抬眼看见檐角挂着半轮残月。",
      parentDraftId: undefined,
    })
    const candidate = makeDraft({
      id: "draft-cand",
      chapterName: "chapter-05.md",
      content: "林清轻轻推开木门，缓步走入微凉的庭院，抬眼看见檐角挂着半轮残月。",
      parentDraftId: "draft-base",
    })
    const orphan = makeDraft({
      id: "draft-orphan",
      chapterName: "chapter-05.md",
      content: "无父草稿。",
      parentDraftId: undefined,
    })
    const candSha = await computeCheckpointDigest(candidate.content)
    const orphanSha = await computeCheckpointDigest(orphan.content)

    const baseDeps = {
      listDrafts: async () => [baseline, candidate, orphan],
      listChapters: async () => [],
      readFileText: async () => {
        throw new Error("ENOENT")
      },
    }

    // 1. Validation failures
    await expect(
      runDraftRollbackIfRegressed("/novel", { draftId: "bad/id", expectedSha256: candSha }, baseDeps),
    ).rejects.toThrow("非法 draftId")
    await expect(
      runDraftRollbackIfRegressed("/novel", { draftId: "draft-none", expectedSha256: candSha }, baseDeps),
    ).rejects.toThrow("找不到草稿")
    await expect(
      runDraftRollbackIfRegressed("/novel", { draftId: orphan.id, expectedSha256: orphanSha }, baseDeps),
    ).rejects.toThrow("缺少 parentDraftId")
    await expect(
      runDraftRollbackIfRegressed(
        "/novel",
        { draftId: candidate.id, baselineDraftId: "draft-missing-base", expectedSha256: candSha },
        baseDeps,
      ),
    ).rejects.toThrow("找不到基线草稿")

    // 2a. No regression & force=false using default mechanical gate runner (identical clean text -> no delta)
    const cleanCand = makeDraft({
      id: "draft-cand-clean",
      chapterName: "chapter-05.md",
      content: baseline.content,
      parentDraftId: "draft-base",
    })
    const cleanCandSha = await computeCheckpointDigest(cleanCand.content)
    const noRollbackDefaultGate = await runDraftRollbackIfRegressed(
      "/novel",
      {
        draftId: cleanCand.id,
        expectedSha256: cleanCandSha,
      },
      {
        ...baseDeps,
        listDrafts: async () => [baseline, cleanCand],
      },
    )
    expect(noRollbackDefaultGate.rolledBack).toBe(false)
    expect(noRollbackDefaultGate.regressed).toBe(false)

    // 2b. Improving 6-dim scores with clean passing mechanical gate -> evaluateL9CandidateAcceptance accepts (no rollback)
    const noRollbackImproved = await runDraftRollbackIfRegressed(
      "/novel",
      {
        draftId: cleanCand.id,
        expectedSha256: cleanCandSha,
        beforeScores: { consistency: 9.0, continuity: 9.0, character: 8.5, thrill: 8.5, pacing: 8.5, pull: 8.5 },
        afterScores: { consistency: 9.2, continuity: 9.2, character: 9.1, thrill: 9.0, pacing: 9.0, pull: 9.1 },
      },
      {
        ...baseDeps,
        listDrafts: async () => [baseline, cleanCand],
        runMechanicalGate: async () =>
          ({
            verdict: "pass",
            summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
            metricsSummary: { slopPenalty: 0.1, slopClassification: "low" },
          }) as never,
      },
    )
    expect(noRollbackImproved.rolledBack).toBe(false)
    expect(noRollbackImproved.regressed).toBe(false)

    // 3. No regression & force=true -> forced rollback using writeChapterDraft; missing both writers throws
    await expect(
      runDraftRollbackIfRegressed(
        "/novel",
        { draftId: candidate.id, expectedSha256: candSha, force: true },
        {
          ...baseDeps,
          runMechanicalGate: async () =>
            ({
              verdict: "warning",
              summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
              metrics: { slop: { penalty: 0.2 } },
            }) as never,
        },
      ),
    ).rejects.toThrow("缺少草稿写入依赖")

    const forced = await runDraftRollbackIfRegressed(
      "/novel",
      {
        draftId: candidate.id,
        expectedSha256: candSha,
        force: true,
        beforeScores: { consistency: 9.0, continuity: 9.0, character: 8.5, thrill: 8.5, pacing: 8.5, pull: 8.5 },
        afterScores: { consistency: 9.2, continuity: 9.2, character: 9.1, thrill: 9.0, pacing: 9.0, pull: 9.1 },
      },
      {
        ...baseDeps,
        runMechanicalGate: async () =>
          ({
            verdict: "warning",
            summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
            // Neither metricsSummary nor metrics -> extractSlopPenalty returns 0 (L153)
          }) as never,
        writeChapterDraft: async () => ({ draftId: "draft-forced" }),
      },
    )
    expect(forced.rolledBack).toBe(true)
    expect(forced.forced).toBe(true)
    expect(forced.reasons).toEqual(["调用方显式指定 force=true 回滚至基线草稿"])

    // 4. P1 error increase + warning->fail + metrics.slop penalty path
    let gateCall = 0
    const p1Regressed = await runDraftRollbackIfRegressed(
      "/novel",
      {
        draftId: candidate.id,
        expectedSha256: candSha,
        beforeScores: { consistency: 9.2, continuity: 9.1, character: 9.0, thrill: 9.0, pacing: 9.0, pull: 9.0 },
        afterScores: { consistency: 9.2, continuity: 9.1, character: 9.0, thrill: 9.0, pacing: 9.0, pull: 9.0 },
      },
      {
        ...baseDeps,
        runMechanicalGate: async () => {
          gateCall += 1
          const isBefore = gateCall === 1
          return {
            verdict: isBefore ? "warning" : "fail",
            summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: isBefore ? 0 : 2, p1WarningCount: 0 },
            metrics: { slop: { penalty: isBefore ? 0.1 : 1.2 } },
          } as never
        },
        writeRollbackDraft: async () => ({ draftId: "draft-p1-restored" }),
      },
    )
    expect(p1Regressed.rolledBack).toBe(true)
    expect((p1Regressed.reasons as string[]).some((r) => r.includes("P1 Anti-AI 错误增加"))).toBe(true)
  })
})

describe("snapshot-staging-tool full branch & error coverage", () => {
  it("validates chapterNumber, snapshot object/signals, handles blank paths, malformed files, truncation, sorting, and delete errors", async () => {
    const files = new Map<string, string>()
    const fsDeps = {
      createDirectory: vi.fn(async () => {}),
      writeFileAtomic: vi.fn(async (p: string, c: string) => {
        files.set(p, c)
      }),
      listDirectory: vi.fn(async () => [] as Array<{ name: string; path: string; is_dir?: boolean }>),
      readFile: vi.fn(async (p: string) => files.get(p) ?? ""),
      deleteFile: vi.fn(async () => {}),
    }

    // Invalid chapterNumber values
    for (const bad of [0, -1, 1.5, 100_001, "7", null]) {
      await expect(
        runSnapshotStageCandidate("/novel", { chapterNumber: bad, snapshot: { summary: "ok" } }, fsDeps),
      ).rejects.toThrow("chapterNumber")
    }

    // Invalid snapshot shapes
    for (const badSnap of [null, "str", [], {}]) {
      await expect(
        runSnapshotStageCandidate("/novel", { chapterNumber: 1, snapshot: badSnap }, fsDeps),
      ).rejects.toThrow("snapshot.stage_candidate")
    }

    // Issue #215-3: snapshot without valid summary is blocked pre-staging with zero disk writes
    const writesBefore = fsDeps.writeFileAtomic.mock.calls.length
    await expect(
      runSnapshotStageCandidate(
        "/novel/",
        { chapterNumber: 2, sourceDraftId: "   ", snapshot: { worldFacts: ["灵气潮汐"] } },
        fsDeps,
      ),
    ).rejects.toThrow("SNAPSHOT_SANITY_BLOCKED")
    expect(fsDeps.writeFileAtomic.mock.calls.length).toBe(writesBefore)

    // Valid alternative signals + summary + blank sourceDraftId omitted
    const staged = await runSnapshotStageCandidate(
      "/novel/",
      { chapterNumber: 2, sourceDraftId: "   ", snapshot: { summary: "灵气潮汐初现。", worldFacts: ["灵气潮汐"] } },
      fsDeps,
    )
    expect(staged.path).toBe("/novel/.novel/staging/snapshots/ch-2.json")

    // Empty projectPath returns [] without listing
    expect(await listStagedSnapshots("   ", fsDeps)).toEqual([])

    // listDirectory error returns []
    fsDeps.listDirectory.mockRejectedValueOnce(new Error("dir missing"))
    expect(await listStagedSnapshots("/novel", fsDeps)).toEqual([])

    // Mixed directory entries: dir, non-matching name, malformed JSON, invalid envelope, long summary > 80 chars, missing fields, descending sort
    const longSummary = "甲".repeat(90)
    files.set("/novel/.novel/staging/snapshots/ch-1.json", "not-json{")
    files.set("/novel/.novel/staging/snapshots/ch-3.json", JSON.stringify({ chapterNumber: 3, snapshot: null }))
    files.set(
      "/novel/.novel/staging/snapshots/ch-4.json",
      JSON.stringify({ snapshot: { summary: longSummary } }),
    )
    files.set(
      "/novel/.novel/staging/snapshots/ch-12.json",
      JSON.stringify({
        schemaVersion: 1,
        chapterNumber: 12,
        stagedAt: "2026-12-20T00:00:00Z",
        sha256: "deadbeef",
        sourceDraftId: "draft-12",
        snapshot: { events: ["决战"] },
      }),
    )
    fsDeps.listDirectory.mockResolvedValueOnce([
      { name: "subdir", path: "/novel/.novel/staging/snapshots/subdir", is_dir: true },
      { name: "notes.txt", path: "/novel/.novel/staging/snapshots/notes.txt", is_dir: false },
      { name: "ch-1.json", path: "/novel/.novel/staging/snapshots/ch-1.json", is_dir: false },
      { name: "ch-3.json", path: "/novel/.novel/staging/snapshots/ch-3.json", is_dir: false },
      { name: "ch-4.json", path: "/novel/.novel/staging/snapshots/ch-4.json", is_dir: false },
      { name: "ch-12.json", path: "/novel/.novel/staging/snapshots/ch-12.json", is_dir: false },
    ])

    const listed = await listStagedSnapshots("/novel", fsDeps)
    expect(listed.map((x) => x.chapterNumber)).toEqual([12, 4])
    expect(listed[0]?.sourceDraftId).toBe("draft-12")
    expect(listed[0]?.summaryPreview).toBe("")
    expect(listed[1]?.stagedAt).toBe("")
    expect(listed[1]?.sha256).toBe("")
    expect(listed[1]?.summaryPreview).toBe(`${"甲".repeat(80)}…`)

    // removeStagedSnapshot swallows deleteFile error gracefully
    fsDeps.deleteFile.mockRejectedValueOnce(new Error("already gone"))
    await expect(removeStagedSnapshot("/novel", 99, fsDeps)).resolves.toBeUndefined()
  })
})

describe("Issue #112 (#104-3) + Issue #114 item 1: bundle-tools unified sidecar wiring", () => {
  it("runWorkflowPrepareChapterBundle aggregates upcomingCalendar, pacingCadence, and callbackSuggestions best-effort", async () => {
    mocked.loadForeshadowingOverride = async () => ({
      items: [
        {
          id: "fs-due",
          name: "账册缺页",
          description: "卷末回收",
          status: "planted",
          plantedChapter: 1,
          advancedChapters: [],
          relatedCharacters: ["苏砚秋"],
          relatedEvents: [],
          notes: "",
          horizon: "arc",
          targetPayoffRange: [18, 22],
        },
      ],
      lastUpdated: "2026-12-29T00:00:00Z",
    })
    mocked.auditPacingOverride = async (_pp, opts) => ({
      chapterNumber: (opts as { chapterNumber?: number })?.chapterNumber ?? 15,
      status: "yellow",
      activeVolume: { volumeNumber: 1, title: "第一卷", startChapter: 1, plannedEndChapter: 30 },
      trippedFuses: [],
      metrics: { totalWordCount: 45000 },
      nextVolumeExplorationTrigger: { triggered: false, recommendation: "" },
    })
    mocked.suggestCallbacksOverride = async () => ({
      currentChapter: 15,
      minAbsenceChapters: 10,
      maxSuggestions: 5,
      targetPeakLabel: null,
      peakTransitionUpcoming: false,
      chaptersToNextVolume: null,
      nextVolumeNumber: null,
      nextVolumeTitle: null,
      nextVolumeStartChapter: null,
      suggestions: [{ characterName: "白老", lastSeenChapter: 2, absentChapters: 13, score: 42 }],
      locationCallbacks: [],
      degradedSources: [],
    })

    const deps = {
      readProjectPath: () => "/novel",
      loadStatus: async () => ({ current_chapter: 14 }),
      listChapters: async () => [],
      readFileText: async () => "",
      readRulesSnapshot: async () => ({ bookRules: { rules: [] } }),
      workflowNext: async () => ({ targetChapter: 15, recommendedAction: "draft" }),
      prepareWriteContext: async () => ({ prepareId: "p-15", targetChapter: 15 }),
    } as unknown as StateBridgeDeps

    const res = await runWorkflowPrepareChapterBundle("/novel", { targetChapter: 15 }, deps, async () => [])
    expect((res.upcomingCalendar as { activeTotal: number; dueSoonCount: number }).activeTotal).toBe(1)
    expect((res.upcomingCalendar as { dueSoonCount: number }).dueSoonCount).toBe(1)
    expect((res.pacingCadence as { status: string }).status).toBe("yellow")
    expect((res.callbackSuggestions as { suggestions: Array<{ characterName: string }> }).suggestions[0]?.characterName).toBe("白老")
  })

  it("runReviewAuditBundle strips YAML frontmatter, wires project baseline24D + recentChapterTexts (hasBaseline=true), passes includeRetention=false, and includes characterVoiceAudit", async () => {
    const { evaluateStyleDriftRadar24 } = await import("@/lib/novel/de-ai")
    const baseText =
      "“门外是谁？”林渊压低声音，左手按在剑柄上。\n冷风从门缝钻进屋里，油灯火苗晃了两下，雨点打在青石阶上发出清脆的噼啪声。\n“是我。”苏砚秋推门而入，袖口还沾着雨水。"
    const baseline24 = evaluateStyleDriftRadar24({ chapterNumber: 1, text: baseText }).currentChapter.metrics24D
    let capturedDriftOpts: Record<string, unknown> | undefined

    mocked.auditStyleDriftOverride = async (_pp, opts) => {
      capturedDriftOpts = opts as Record<string, unknown>
      return {
        schemaVersion: 1,
        projectPath: "/novel",
        scannedChapterCount: 2,
        totalDiscoveredChapterCount: 450,
        latestChapterNumber: 5,
        baselinePresetId: "preset-1",
        baselinePresetName: "基准文风",
        hasBaseline24D: true,
        resolvedBaseline24D: baseline24,
        recentChapterSamples: [
          { chapterNumber: 3, text: baseText },
          { chapterNumber: 4, text: baseText },
        ],
        retentionSkipped: true,
        schemaHealth: { healthy: true, exists: true, corruptionDetected: false, corruptedSampleCount: 0, parseError: null, issues: [] },
        driftRadar: null,
        goldenPeriodRetention: { schemaVersion: 1, score: 0, status: "watch", findings: [], goldenThree: {}, freeThirty: {} },
        unreadableFiles: [],
        warnings: [],
        summary: "Schema=healthy | chapters=2/450 | drift=N/A | retention=skipped",
      }
    }
    mocked.auditCharacterVoicesOverride = async () => ({
      chapterNumber: 5,
      passed: true,
      summary: "声纹通过",
      totalDialogues: 2,
      attributedDialogues: 2,
      unattributedCount: 0,
      characterStats: [],
      forbiddenViolations: [],
      voiceHomogenization: { windowChapters: 10, analyzedChapterCount: 1, eligibleCharacterCount: 2, similarityThreshold: 0.78, similarityMatrix: [], homogenizedPairs: [] },
      warnings: [],
    })

    const draftWithFrontmatter = makeDraft({
      id: "draft-fm-5",
      chapterName: "第5章 雨夜来客",
      content: `---\ntitle: "雨夜来客"\nchapter_number: 5\nsummary: "frontmatter metadata should be stripped"\n---\n\n# 第5章 雨夜来客\n\n${baseText}`,
    })
    const deps = {
      readProjectPath: () => "/novel",
      loadStatus: async () => ({ current_chapter: 4 }),
      listChapters: async () => [],
      listDrafts: async () => [draftWithFrontmatter],
      readFileText: async () => "",
      readRulesSnapshot: async () => ({ bookRules: { rules: [] } }),
      runMechanicalGate: async () => ({
        verdict: "mechanical_pass_pending_semantic",
        summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
        metricsSummary: { slopPenalty: 0.1, slopClassification: "low" },
        issues: [],
      }) as never,
    } as unknown as StateBridgeDeps

    const res = await runReviewAuditBundle("/novel", { draftId: draftWithFrontmatter.id }, deps, async () => [draftWithFrontmatter])
    expect(capturedDriftOpts?.includeRetention).toBe(false)
    const draftDrift = res.draftStyleDrift as { hasBaseline: boolean; rolling5Chapter: { chapterNumbers: number[] }; currentChapter: { wordCount: number } }
    expect(draftDrift.hasBaseline).toBe(true)
    expect(draftDrift.rolling5Chapter.chapterNumbers).toEqual([3, 4, 5])
    // YAML frontmatter 已剥离，正文计数不含 frontmatter 英文元数据
    expect(draftDrift.currentChapter.wordCount).toBeLessThan(draftWithFrontmatter.content.replace(/\s+/g, "").length - 40)
    expect((res.characterVoiceAudit as { totalDialogues: number }).totalDialogues).toBe(2)
  })

  it("Issue #193.5a/5b & #217-3: prepare_chapter_bundle requests antiAi + compact:true (avoiding double rule injection) and surfaces chapterNumberFallback & degradedSidecars", async () => {
    const readRulesSnapshot = vi.fn(async (_pp: string, sections?: readonly string[], opts?: { compact?: boolean }) => ({
      requestedSections: sections,
      compactFlag: opts?.compact,
      bookRules: { rules: [{ id: "r1", rule: "不破设定" }] },
      antiAi: { blacklist: ["深吸一口气"] },
      writingStyle: {
        soulDoc: "# SOUL\n冷峻克制的江湖白描。",
        enabledWritingSkills: [
          { id: "sk_action", name: "动作白描", content: "先写受力点，再写余势，禁止抽象情绪总结。" },
        ],
      },
    }))
    mocked.loadForeshadowingOverride = async () => {
      throw new Error("foreshadowing read timeout")
    }
    mocked.auditPacingOverride = async () => {
      throw new Error("pacing store corrupt")
    }
    mocked.suggestCallbacksOverride = async () => {
      throw new Error("callbacks unavailable")
    }

    const res = await runWorkflowPrepareChapterBundle(
      "/novel",
      {},
      makeBaseBridgeDeps({
        workflowNext: async () => ({ recommendedAction: "draft" }),
        prepareWriteContext: async (_pp, p) => ({ prepareId: "prep-fb", targetChapter: p.targetChapter }),
        readRulesSnapshot,
      }),
      async () => [],
    )

    expect(readRulesSnapshot).toHaveBeenCalledWith(
      "/novel",
      ["bookRules", "writingStyle", "antiAi"],
      { compact: true },
    )
    const rules = res.rules as {
      antiAi?: { blacklist?: string[] }
      writingStyle?: { soulDoc?: string; enabledWritingSkills?: Array<{ content?: string }> }
    }
    expect(rules.antiAi?.blacklist).toEqual(["深吸一口气"])
    expect(rules.writingStyle?.soulDoc).toContain("冷峻克制")
    expect(rules.writingStyle?.enabledWritingSkills?.[0]?.content).toContain("先写受力点")

    expect(res.targetChapter).toBe(1)
    expect(res.chapterNumberFallback).toBe(true)
    expect(res.degradedSidecars).toEqual(
      expect.arrayContaining(["upcomingCalendar", "pacingCadence", "callbackSuggestions"]),
    )
    const warnings = res.warnings as string[]
    expect(warnings.some((w) => w.includes("回退至第 1 章"))).toBe(true)
    expect(warnings.some((w) => w.includes("upcomingCalendar"))).toBe(true)
    expect(warnings.some((w) => w.includes("pacingCadence"))).toBe(true)
    expect(warnings.some((w) => w.includes("callbackSuggestions"))).toBe(true)
  })

  it("Issue #193.5b: review_audit_bundle surfaces degradedSidecars and chapterNumberFallback instead of silently swallowing errors", async () => {
    mocked.auditStyleDriftOverride = async () => {
      throw new Error("style radar io error")
    }
    mocked.auditCharacterVoicesOverride = async () => {
      throw new Error("voice audit failed")
    }
    const noNumDraft = makeDraft({ id: "draft-nonum", chapterName: "无编号序章.md" })
    const res = await runReviewAuditBundle(
      "/novel",
      { draftId: noNumDraft.id },
      makeBaseBridgeDeps({
        listDrafts: async () => [noNumDraft],
        readRulesSnapshot: async () => ({ antiAi: {}, bookRules: {} }),
        runMechanicalGate: async () => ({
          verdict: "mechanical_pass_pending_semantic",
          summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
          metricsSummary: { slopPenalty: 0.1, slopClassification: "low" },
          issues: [],
        }) as never,
      }),
      async () => [noNumDraft],
    )

    expect(res.chapterNumberFallback).toBe(true)
    expect(res.degradedSidecars).toEqual(
      expect.arrayContaining(["styleDriftRadar", "characterVoiceAudit"]),
    )
    const warnings = res.warnings as string[]
    expect(warnings.some((w) => w.includes("chapterNumberFallback=true"))).toBe(true)
    expect(warnings.some((w) => w.includes("styleDriftRadar"))).toBe(true)
    expect(warnings.some((w) => w.includes("characterVoiceAudit"))).toBe(true)
  })

  it("Issue #219-1 & #219-2: state-bridge 路由 ops.job_status 且 prepare_chapter_bundle 自动挂载 volumeHandoffAnchor L1 锚点", async () => {
    const handoffPayload = {
      schemaVersion: 1,
      volume: 1,
      volumeTitle: "第一卷 起势",
      chapterRange: { start: 1, end: 20 },
      generatedAt: "2026-12-31T00:00:00.000Z",
      accountBalances: [{ accountKey: "gold:protagonist", closingBalance: 500, source: "double_entry_ledger" }],
      ledgerReconciliation: {
        ok: true,
        errorCount: 0,
        warningCount: 0,
        checkedChapters: 20,
        discrepancies: [],
        characterAppearances: {},
      },
      characterSnapshots: [],
      openForeshadowings: [],
      openThreads: [],
      activeSecrecyLocks: [],
      introducedEntities: [],
      warnings: [],
    }
    const sha = await computeCheckpointDigest(
      (await import("@/lib/novel/pipeline")).stableCheckpointStringify(handoffPayload),
    )
    const handoffJson = JSON.stringify({ ...handoffPayload, sha256: sha })

    const bundleRes = await runWorkflowPrepareChapterBundle(
      "/novel",
      { targetChapter: 21 },
      makeBaseBridgeDeps({
        workflowNext: async () => ({ targetChapter: 21, volumeNumber: 2, recommendedAction: "draft" }),
        prepareWriteContext: async (_pp, p) => ({ prepareId: "prep-v2", targetChapter: p.targetChapter }),
        readRulesSnapshot: async () => ({ bookRules: { rules: [] } }),
        listDirectory: async (dir) =>
          dir.endsWith(".novel/handoffs")
            ? [{ name: "vol-01-handoff.json", path: "/novel/.novel/handoffs/vol-01-handoff.json", is_dir: false }]
            : [],
        readFileText: async (path) => (path.endsWith("vol-01-handoff.json") ? handoffJson : ""),
      }),
      async () => [],
    )
    const anchor = bundleRes.volumeHandoffAnchor as {
      volume: number
      checksumValid: boolean
      promptBlock: string
    }
    expect(anchor.volume).toBe(1)
    expect(anchor.checksumValid).toBe(true)
    expect(anchor.promptBlock).toContain("L1 跨卷硬交接锚点")

    // 验证 state-bridge ops.job_status 路由
    const jobsJson = JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2026-12-31T00:00:00.000Z",
      jobs: [
        {
          jobId: "accept-job-route-1",
          projectPath: "/novel",
          status: "completed",
          createdAt: "2026-12-31T00:00:00.000Z",
          updatedAt: "2026-12-31T00:01:00.000Z",
          acceptedCount: 2,
          failedCount: 0,
          totalRequested: 2,
          acceptedChapters: [1, 2],
          results: [],
          snapshotCommittedCount: 2,
          options: { commitStagedSnapshot: true, archiveStale: false, createBackup: false },
          pendingSnapshots: [],
          steps: [],
        },
      ],
    })
    const routeRes = await handleStateRequest(
      { id: "req-job-1", op: "ops.job_status" as never, params: { jobId: "accept-job-route-1" } },
      makeBaseBridgeDeps({
        readFileText: async (p) => (p.endsWith(".novel/draft-accept-jobs.json") ? jobsJson : ""),
      }),
    )
    expect(routeRes.ok).toBe(true)
    expect((routeRes.value as { job: { jobId: string; status: string } }).job).toMatchObject({
      jobId: "accept-job-route-1",
      status: "completed",
    })
  })
})
