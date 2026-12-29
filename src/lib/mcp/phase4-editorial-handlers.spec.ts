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
    readFile: (...args: unknown[]) => mockReadFile(...args),
  }
})

import {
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
})
