// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"
import type { ChapterDraft } from "@/lib/novel/control-plane"
import { runDraftRollbackIfRegressed, runReviewL9Diagnose } from "./l9-diagnose-tool"
import {
  listStagedSnapshots,
  removeStagedSnapshot,
  runSnapshotStageCandidate,
} from "./snapshot-staging-tool"
import { handleStateRequest } from "./state-bridge"
import type { StateBridgeDeps } from "./state-bridge-types"

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft-v2",
    chapterName: "chapter-05.md",
    content: "他深吸一口气，推开了铁门。\n他深吸一口气，走向走廊。\n他深吸一口气，回头看了一眼。\n他深吸一口气，握紧了长剑。",
    status: "pending",
    createdAt: 2000,
    parentDraftId: "draft-v1",
    ...overrides,
  } as ChapterDraft
}

describe("meta-and-l9 zero-LLM MCP tools", () => {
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
      workflowNext: async () => ({ nextChapter: 5, recommendedAction: "draft" }),
      prepareWriteContext: async (_pp, p) => ({ prepareId: "prep-1", targetChapter: p.targetChapter, limit: p.limit }),
      runMechanicalGate: async () => ({
        verdict: "pass",
        summary: { p0ErrorCount: 0, p0WarningCount: 0, p1ErrorCount: 0, p1WarningCount: 0 },
        metricsSummary: { slopPenalty: 0.05, slopClassification: "low" },
        issues: [],
      }) as never,
      resolveFormalPath: () => ({}),
      inspectContext: async () => ({}),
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
