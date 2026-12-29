// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"

const mockListAnnotations = vi.fn()
const mockCompilePatchPlan = vi.fn()
const mockAnalyzeTts = vi.fn()
const mockCheckCompliance = vi.fn()
const mockReadDraftById = vi.fn()
const mockListDrafts = vi.fn()
const mockFindChapter = vi.fn()
const mockReadFile = vi.fn()
const mockBatchStore = new Map<string, string>()

vi.mock("@/lib/novel/review", () => ({
  listEditorialAnnotations: (...args: unknown[]) => mockListAnnotations(...args),
  compileEditorialPatchPlan: (...args: unknown[]) => mockCompilePatchPlan(...args),
  analyzeTtsReadability: (...args: unknown[]) => mockAnalyzeTts(...args),
}))

vi.mock("@/lib/novel/de-ai", () => ({
  checkComplianceAndOriginality: (...args: unknown[]) => mockCheckCompliance(...args),
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    readChapterDraftById: (...args: unknown[]) => mockReadDraftById(...args),
    listChapterDrafts: (...args: unknown[]) => mockListDrafts(...args),
    readDraftChapterNumber: (name: string) => {
      const m = name.match(/(\d+)/)
      return m ? Number(m[1]) : undefined
    },
    findChapterFileByNumber: (...args: unknown[]) => mockFindChapter(...args),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    createDirectory: vi.fn(async () => undefined),
    writeFileAtomic: vi.fn(async (filePath: string, content: string) => {
      mockBatchStore.set(filePath, content)
    }),
    readFile: (filePath: string, ...rest: unknown[]) => {
      if (filePath.endsWith(".novel/batch-units.json")) {
        const val = mockBatchStore.get(filePath)
        if (val === undefined) {
          const err = new Error(`ENOENT: ${filePath}`) as Error & { code: string }
          err.code = "ENOENT"
          return Promise.reject(err)
        }
        return Promise.resolve(val)
      }
      return mockReadFile(filePath, ...rest)
    },
  }
})

import {
  handleEditorialBatchUnitAction,
  handleEditorialBatchUnitStatus,
  handleEditorialCompilePatchPlan,
  handleEditorialListAnnotations,
  handleGateCheckComplianceAndOriginality,
} from "./phase4-editorial-handlers"
import { runDraftPatch } from "./draft-patch-tool"
import { computeCheckpointDigest } from "@/lib/novel/pipeline"

const PROJECT = "/tmp/phase4-editorial-project"

describe("phase4-editorial-handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockBatchStore.clear()
  })

  it("handleEditorialListAnnotations 透传筛选参数并拒绝非法枚举", async () => {
    mockListAnnotations.mockResolvedValue([{ id: "ann-1", chapterNumber: 5, status: "open", severity: "p0" }])

    const res = await handleEditorialListAnnotations(
      { chapterNumber: 5, status: "open", severity: "p0" },
      PROJECT,
    )
    expect(res.ok).toBe(true)
    expect(res.total).toBe(1)
    expect(mockListAnnotations).toHaveBeenCalledWith(PROJECT, {
      chapterNumber: 5,
      status: "open",
      severity: "p0",
    })

    await expect(handleEditorialListAnnotations({ status: "bad" }, PROJECT)).rejects.toThrow(/无效 status/)
    await expect(handleEditorialListAnnotations({ severity: "p9" }, PROJECT)).rejects.toThrow(/无效 severity/)
  })

  it("handleEditorialCompilePatchPlan 读取草稿、计算 SHA-256 并编译 draft.patch 施工单", async () => {
    mockReadDraftById.mockResolvedValue({
      id: "draft-ch05-r1",
      chapterName: "第5章 暗夜",
      content: "裴玄度转身离去。",
      status: "draft",
      createdAt: 1000,
    })
    mockCompilePatchPlan.mockResolvedValue({
      chapterNumber: 5,
      expectedSha256: "0".repeat(64),
      edits: [{ find: "裴玄度转身离去。", replace: "裴玄度按剑逼视。" }],
      editOrigins: [{ annotationId: "ann-1", lineStart: 1, lineEnd: 1, severity: "p0" }],
      manualGuidance: [],
      unmatchedAnnotations: [],
      readyForDraftPatch: true,
    })
    mockAnalyzeTts.mockReturnValue({
      score: 100,
      passed: true,
      totalChars: 8,
      estimatedReadSeconds: 2,
      issueCounts: { tongue_twister: 0, stutter_repeat: 0, long_breath_clause: 0, homophone_confusion: 0 },
      issues: [],
    })

    const res = await handleEditorialCompilePatchPlan(
      { draftId: "draft-ch05-r1", includeTtsCheck: true },
      PROJECT,
    )
    expect(res.ok).toBe(true)
    expect(res.draftId).toBe("draft-ch05-r1")
    expect(res.readyForDraftPatch).toBe(true)
    expect(res.ttsReadability).toBeDefined()

    const compileArgs = mockCompilePatchPlan.mock.calls[0]?.[1] as { draftSha256: string; chapterNumber: number }
    expect(compileArgs.chapterNumber).toBe(5)
    expect(compileArgs.draftSha256).toMatch(/^[0-9a-f]{64}$/)
  })

  it("handleGateCheckComplianceAndOriginality 支持正文/正式章扫描并校验 platform", async () => {
    mockListDrafts.mockResolvedValue([])
    mockFindChapter.mockResolvedValue(`${PROJECT}/QM/chapters/ch005.md`)
    mockReadFile.mockResolvedValue("山雨欲来风满楼。")
    mockCheckCompliance.mockReturnValue({
      passed: true,
      hardRedlineCount: 0,
      contextualWarningCount: 0,
      originalityScore: 100,
      complianceHits: [],
      clicheHits: [],
      elapsedMs: 0.4,
      platform: "tomato",
      strictMode: true,
    })

    const res = await handleGateCheckComplianceAndOriginality(
      { chapterNumber: 5, platform: "tomato", genre: "修仙", strictMode: true },
      PROJECT,
    )
    expect(res.ok).toBe(true)
    expect(res.passed).toBe(true)
    expect(mockCheckCompliance).toHaveBeenCalledWith("山雨欲来风满楼。", {
      genre: "修仙",
      platform: "tomato",
      strictMode: true,
    })

    await expect(
      handleGateCheckComplianceAndOriginality({ text: "测试", platform: "invalid" }, PROJECT),
    ).rejects.toThrow(/无效 platform/)
  })

  it("editorial.compile_patch_plan 产出的 edits 与 expectedSha256 可零转换直通 runDraftPatch 严格协议", async () => {
    const originalBody = "第5章 暗夜\n\n裴玄度转身离去。\n长夜未央。"
    const expectedSha256 = await computeCheckpointDigest(originalBody)
    mockReadDraftById.mockResolvedValue({
      id: "draft-ch05-r1",
      chapterName: "第5章 暗夜",
      content: originalBody,
      status: "draft",
      createdAt: 1000,
    })
    mockCompilePatchPlan.mockResolvedValue({
      chapterNumber: 5,
      expectedSha256,
      edits: [{ find: "裴玄度转身离去。", replace: "裴玄度按剑逼视。" }],
      editOrigins: [{ annotationId: "ann-1", lineStart: 3, lineEnd: 3, severity: "p0" }],
      manualGuidance: [],
      unmatchedAnnotations: [],
      readyForDraftPatch: true,
    })

    const plan = await handleEditorialCompilePatchPlan(
      { draftId: "draft-ch05-r1" },
      PROJECT,
    )
    expect(plan.readyForDraftPatch).toBe(true)

    let writtenContent = ""
    const patchRes = await runDraftPatch(
      PROJECT,
      {
        draftId: plan.draftId,
        expectedSha256: plan.expectedSha256,
        edits: plan.edits,
      },
      {
        readDraft: async () => ({
          id: "draft-ch05-r1",
          chapterName: "第5章 暗夜",
          content: originalBody,
          status: "draft",
          createdAt: 1000,
          wordCount: originalBody.length,
        }),
        listDrafts: async () => [
          {
            id: "draft-ch05-r1",
            chapterName: "第5章 暗夜",
            content: originalBody,
            status: "draft",
            createdAt: 1000,
            wordCount: originalBody.length,
          },
        ],
        writeDraft: async (_pp, _chapterName, content) => {
          writtenContent = content
          return {
            id: "draft-ch05-r2",
            chapterName: "第5章 暗夜",
            content,
            status: "draft",
            createdAt: 2000,
            wordCount: content.length,
          }
        },
        loadStatus: async () => null,
        syncExternalDraft: async () => null,
      },
    )
    expect(patchRes.draftId).toBe("draft-ch05-r2")
    expect(patchRes.editsApplied).toBe(1)
    expect(writtenContent).toContain("裴玄度按剑逼视。")
    expect(writtenContent).not.toContain("裴玄度转身离去。")
  })

  it("handleEditorialBatchUnitAction 与 handleEditorialBatchUnitStatus 完成 3 章单元端到端编排与盲审干跑校验", async () => {
    const body1 = "第10章 启程正文"
    const body2 = "第11章 破局正文"
    const sha1 = (await computeCheckpointDigest(body1)).toLowerCase()
    const sha2 = (await computeCheckpointDigest(body2)).toLowerCase()
    let ch10Status: "draft" | "saved" = "draft"
    let ch11Status: "draft" | "saved" = "draft"
    mockReadDraftById.mockImplementation(async (_pp: string, draftId: string) => {
      if (draftId === "draft-ch10-r1") {
        return { id: "draft-ch10-r1", chapterName: "第10章 启程", content: body1, status: ch10Status, createdAt: 1000 }
      }
      if (draftId === "draft-ch11-r1") {
        return { id: "draft-ch11-r1", chapterName: "第11章 破局", content: body2, status: ch11Status, createdAt: 1100 }
      }
      return null
    })

    const created = await handleEditorialBatchUnitAction(
      {
        operation: "create",
        unitId: "unit-ch010-011",
        startChapter: 10,
        unitSize: 2,
        writerId: "writer-alpha",
      },
      PROJECT,
    )
    expect(created.ok).toBe(true)

    // 伪造 bodySha256 必须被 DRAFT_SHA256_MISMATCH 拦截
    await expect(
      handleEditorialBatchUnitAction(
        {
          operation: "attach_draft",
          unitId: "unit-ch010-011",
          chapterNumber: 11,
          draftId: "draft-ch11-r1",
          bodySha256: "2".repeat(64),
        },
        PROJECT,
      ),
    ).rejects.toThrow(/DRAFT_SHA256_MISMATCH/)

    // 自动从 readChapterDraftById 推断 chapterNumber 与 bodySha256
    const attached1 = await handleEditorialBatchUnitAction(
      {
        operation: "attach_draft",
        unitId: "unit-ch010-011",
        draftId: "draft-ch10-r1",
        mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      },
      PROJECT,
    )
    expect(attached1.ok).toBe(true)

    await handleEditorialBatchUnitAction(
      {
        operation: "attach_draft",
        unitId: "unit-ch010-011",
        chapterNumber: 11,
        draftId: "draft-ch11-r1",
        bodySha256: sha2,
        mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      },
      PROJECT,
    )

    const submitted = await handleEditorialBatchUnitAction(
      { operation: "submit_blind_review", unitId: "unit-ch010-011" },
      PROJECT,
    )
    expect(submitted.submitted).toBe(true)

    const scorecard = {
      reviewerId: "reviewer-cold",
      reviewerRole: "blind_reviewer",
      writerId: "writer-alpha",
      blindIsolated: true,
      chapters: [
        {
          chapterNumber: 10,
          draftId: "draft-ch10-r1",
          bodySha256: sha1,
          dimensions: { pacing: 9.5, voice: 9.4, tension: 9.6 },
        },
        {
          chapterNumber: 11,
          draftId: "draft-ch11-r1",
          bodySha256: sha2,
          dimensions: { pacing: 9.5, voice: 9.5, tension: 9.5 },
        },
      ],
      p0Issues: [],
      p1Issues: [],
      soulQuestions: { passed: 3, total: 3 },
      verdict: "pass",
    }

    // 只读干跑校验盲审评分卡
    const dryRun = await handleEditorialBatchUnitStatus(
      { unitId: "unit-ch010-011", scorecard },
      PROJECT,
    )
    expect(dryRun.found).toBe(true)
    expect((dryRun.scorecardValidation as { passed: boolean }).passed).toBe(true)

    const recorded = await handleEditorialBatchUnitAction(
      { operation: "record_scorecard", unitId: "unit-ch010-011", scorecard },
      PROJECT,
    )
    expect(recorded.passed).toBe(true)

    const gated = await handleEditorialBatchUnitAction(
      { operation: "evaluate_gate", unitId: "unit-ch010-011" },
      PROJECT,
    )
    expect(gated.passed).toBe(true)
    expect(gated.readyToCommit).toBe(true)

    // 草稿未正式采纳前，finalize(commit) 必须拦截并回滚回 gated（禁止无真实采纳伪提交）
    const blockedCommit = await handleEditorialBatchUnitAction(
      {
        operation: "finalize",
        unitId: "unit-ch010-011",
        outcome: "commit",
        humanAcceptAuthorized: true,
        rollbackToGatedOnError: true,
      },
      PROJECT,
    )
    expect(blockedCommit.finalized).toBe(false)
    expect(blockedCommit.code).toBe("COMMIT_EXECUTION_FAILED")
    expect(String(blockedCommit.error)).toMatch(/BATCH_COMMIT_REQUIRES_ACCEPTED_DRAFTS/)

    // 经人工确认/Full 权限正式采纳两章草稿（status="saved"）后，finalize(commit) 校验通过并闭合台账
    ch10Status = "saved"
    ch11Status = "saved"
    const committed = await handleEditorialBatchUnitAction(
      {
        operation: "finalize",
        unitId: "unit-ch010-011",
        outcome: "commit",
        humanAcceptAuthorized: true,
      },
      PROJECT,
    )
    expect(committed.finalized).toBe(true)
    expect(committed.code).toBe("COMMITTED")

    const listed = await handleEditorialBatchUnitStatus({ status: "committed" }, PROJECT)
    expect(listed.total).toBe(1)

    await expect(
      handleEditorialBatchUnitStatus({ status: "bogus" }, PROJECT),
    ).rejects.toThrow(/无效 status/)
    await expect(
      handleEditorialBatchUnitAction({ operation: "bogus" }, PROJECT),
    ).rejects.toThrow(/operation 必须是/)
  })

  it("#191.5 防御客户端伪造 humanAcceptAuthorized 与同会话/非 Reviewer 角色自审", async () => {
    const body1 = "第20章 伏笔正文"
    const sha1 = (await computeCheckpointDigest(body1)).toLowerCase()
    mockReadDraftById.mockImplementation(async (_pp: string, draftId: string) => {
      if (draftId === "draft-ch20-r1") {
        return { id: "draft-ch20-r1", chapterName: "第20章 伏笔", content: body1, status: "saved", createdAt: 1000 }
      }
      return null
    })

    // 1) create 存在服务端 _trustedSessionId 时自动绑定，并拒绝伪造不同的 writerSessionId
    await expect(
      handleEditorialBatchUnitAction(
        {
          operation: "create",
          unitId: "unit-auth-01",
          startChapter: 20,
          unitSize: 1,
          writerId: "writer-alpha",
          writerSessionId: "sess-spoofed",
          _trustedSessionId: "sess-writer-real",
        },
        PROJECT,
      ),
    ).rejects.toThrow(/WRITER_SESSION_MISMATCH/)

    const created = await handleEditorialBatchUnitAction(
      {
        operation: "create",
        unitId: "unit-auth-01",
        startChapter: 20,
        unitSize: 1,
        writerId: "writer-alpha",
        _trustedSessionId: "sess-writer-real",
        _trustedCallerScope: "project",
        _trustedCallerProfile: "writer-sub",
      },
      PROJECT,
    )
    expect((created.unit as { writerSessionId?: string }).writerSessionId).toBe("sess-writer-real")

    await handleEditorialBatchUnitAction(
      {
        operation: "attach_draft",
        unitId: "unit-auth-01",
        chapterNumber: 20,
        draftId: "draft-ch20-r1",
        bodySha256: sha1,
        mechanicalGate: { passed: true, p0Count: 0, p1Count: 0 },
      },
      PROJECT,
    )
    await handleEditorialBatchUnitAction(
      { operation: "submit_blind_review", unitId: "unit-auth-01" },
      PROJECT,
    )

    const baseCard = {
      reviewerId: "reviewer-cold",
      reviewerRole: "blind_reviewer",
      writerId: "writer-alpha",
      blindIsolated: true,
      chapters: [{ chapterNumber: 20, draftId: "draft-ch20-r1", bodySha256: sha1, dimensions: { pacing: 9.5, voice: 9.5, tension: 9.6 } }],
      p0Issues: [],
      p1Issues: [],
      soulQuestions: { passed: 3, total: 3 },
      verdict: "pass",
    }

    // 2) record_scorecard 拦截 writer-sub / read scope，并拦截同会话或伪造 reviewerSessionId
    await expect(
      handleEditorialBatchUnitAction(
        { operation: "record_scorecard", unitId: "unit-auth-01", scorecard: baseCard, _trustedCallerProfile: "writer-sub", _trustedCallerScope: "project" },
        PROJECT,
      ),
    ).rejects.toThrow(/REVIEWER_PROFILE_REQUIRED/)

    await expect(
      handleEditorialBatchUnitAction(
        { operation: "record_scorecard", unitId: "unit-auth-01", scorecard: baseCard, _trustedCallerProfile: "reviewer", _trustedCallerScope: "read" },
        PROJECT,
      ),
    ).rejects.toThrow(/PROJECT_SCOPE_REQUIRED/)

    // 同会话（即使 full-legacy）自审被 SAME_SESSION_SELF_REVIEW + BLIND_ISOLATION_VIOLATED 拦下并退回 drafting
    const sameSess = await handleEditorialBatchUnitAction(
      { operation: "record_scorecard", unitId: "unit-auth-01", scorecard: baseCard, _trustedCallerProfile: "full-legacy", _trustedCallerScope: "project", _trustedSessionId: "sess-writer-real" },
      PROJECT,
    )
    expect(sameSess.passed).toBe(false)
    expect((sameSess.validation as { failureCodes: string[] }).failureCodes).toEqual(
      expect.arrayContaining(["SAME_SESSION_SELF_REVIEW", "BLIND_ISOLATION_VIOLATED"]),
    )

    // 重新提交盲审，以独立 Reviewer 会话通过
    await handleEditorialBatchUnitAction({ operation: "submit_blind_review", unitId: "unit-auth-01" }, PROJECT)
    const revPass = await handleEditorialBatchUnitAction(
      { operation: "record_scorecard", unitId: "unit-auth-01", scorecard: baseCard, _trustedCallerProfile: "reviewer", _trustedCallerScope: "project", _trustedSessionId: "sess-reviewer-isolated" },
      PROJECT,
    )
    expect(revPass.passed).toBe(true)

    const gated = await handleEditorialBatchUnitAction({ operation: "evaluate_gate", unitId: "unit-auth-01" }, PROJECT)
    expect(gated.passed).toBe(true)

    // 3) 即使磁盘草稿已 saved，Project 权限客户端伪造 humanAcceptAuthorized: true 仍必须被 fail-closed 拦截
    const spoofedProject = await handleEditorialBatchUnitAction(
      {
        operation: "finalize",
        unitId: "unit-auth-01",
        outcome: "commit",
        humanAcceptAuthorized: true,
        _trustedCallerScope: "project",
        _trustedCallerProfile: "writer-sub",
      },
      PROJECT,
    )
    expect(spoofedProject.finalized).toBe(false)
    expect(spoofedProject.code).toBe("HUMAN_ACCEPT_REQUIRED")

    // Full scope 显式 humanAcceptAuthorized: false 仍遵守拦截
    const fullExplicitFalse = await handleEditorialBatchUnitAction(
      {
        operation: "finalize",
        unitId: "unit-auth-01",
        outcome: "commit",
        humanAcceptAuthorized: false,
        _trustedCallerScope: "full",
      },
      PROJECT,
    )
    expect(fullExplicitFalse.finalized).toBe(false)
    expect(fullExplicitFalse.code).toBe("HUMAN_ACCEPT_REQUIRED")

    // Full scope + 磁盘草稿 saved -> 成功闭合
    const fullCommitted = await handleEditorialBatchUnitAction(
      {
        operation: "finalize",
        unitId: "unit-auth-01",
        outcome: "commit",
        humanAcceptAuthorized: true,
        _trustedCallerScope: "full",
      },
      PROJECT,
    )
    expect(fullCommitted.finalized).toBe(true)
    expect(fullCommitted.code).toBe("COMMITTED")
  })
})
