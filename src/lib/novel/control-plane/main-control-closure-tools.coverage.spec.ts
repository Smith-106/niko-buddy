// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AgentMessage, Tool } from "@/lib/agent/types"
import type { LlmConfig } from "@/stores/wiki-store"
import type { WorkflowSettleArcResult } from "@/lib/mcp/workflow-settle-arc-tool"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import type { ChapterDraft } from "../lifecycle-types"
import {
  createMainControlClosureTools,
  parseIsolatedReviewLlmResponse,
  resolveSafeExportTarget,
  type IsolatedDraftReviewVerdict,
  type MainControlClosureToolDeps,
} from "./main-control-closure-tools"

const llmMocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: llmMocks.streamChat,
  }
})

const TEST_PROJECT = "D:/NovelProjects/ClosureBook"
const TEST_LLM: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "stub-reviewer-model",
  ollamaUrl: "http://127.0.0.1:11434",
  customEndpoint: "",
  maxContextSize: 32000,
}

function makeDraft(overrides: Partial<ChapterDraft> = {}): ChapterDraft {
  return {
    id: "draft_ch1",
    chapterName: "第1章 雾港初夜",
    content: "子夜钟声敲响时，林澈提灯踏入暗渠，石阶上还留着半枚带泥脚印。",
    createdAt: Date.parse("2026-12-01T00:00:00.000Z"),
    status: "draft",
    sourceConversationId: "main-control:write_chapter",
    ...overrides,
  }
}

function makeSettleResult(overrides: Partial<WorkflowSettleArcResult> = {}): WorkflowSettleArcResult {
  return {
    projectPath: TEST_PROJECT,
    settlementKey: "chapter:3",
    chapterNumber: 3,
    volumeNumber: 1,
    arcLabel: "入局",
    recordedAt: "2026-12-01T00:00:00.000Z",
    updatedFields: { arcReview: true, arcSummary: true },
    segmentSummariesUpdated: true,
    statusJsonUpdated: true,
    arcSettlementCompleted: null,
    bookCompletedState: false,
    workflowHint: "settled",
    meta: { llmCalls: 0, formalChaptersMutated: false },
    ...overrides,
  }
}

type ReviewToolResult = Awaited<ReturnType<NonNullable<MainControlClosureToolDeps["runDraftRecordReview"]>>>

function makeReviewResult(overrides: Partial<ReviewToolResult> = {}): ReviewToolResult {
  return {
    projectPath: TEST_PROJECT,
    draftId: "draft_ch1",
    draftStatus: "draft",
    gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
    mechanicalOverrodePass: false,
    mechanicalViolations: [],
    overallScore: 8.6,
    ready: true,
    autoArmEnabled: true,
    blockedBy: [],
    callerProfile: "reviewer",
    requiresHumanAccept: true,
    bodySha256: "0".repeat(64),
    statusPath: `${TEST_PROJECT}/.novel/status.json`,
    message: "ok",
    ...overrides,
  } as ReviewToolResult
}

beforeEach(() => {
  vi.clearAllMocks()
})

async function runPreview(tool: Tool, params: Record<string, unknown>): Promise<string> {
  if (!tool.generatePreview) {
    throw new Error(`Tool ${tool.name} missing generatePreview`)
  }
  return tool.generatePreview(params)
}

describe("main-control-closure-tools coverage", () => {
  it("parseIsolatedReviewLlmResponse 覆盖空响应、jsonrepair 修复与全部字段校验错误分支", () => {
    expect(() => parseIsolatedReviewLlmResponse("")).toThrow("返回空响应")
    expect(() => parseIsolatedReviewLlmResponse("   ")).toThrow("返回空响应")

    const repaired = parseIsolatedReviewLlmResponse(
      "说明如下：\n```json\n{gates:{consistency:'pass',anti_ai:'pass',quality:'warning',},overallScore:8.2,dimensionScores:{thrill:8,consistency:9,pacing:8,character:8,continuity:8,pull:8},summary:'  简短摘要  ',blockingIssues:['问题1','','   ',123],}\n```",
    )
    expect(repaired.gates.quality).toBe("warning")
    expect(repaired.overallScore).toBe(8.2)
    expect(repaired.blockingIssues).toEqual(["问题1"])
    expect(repaired.summary).toBe("简短摘要")

    const emptyDimsAndBlankSummary = parseIsolatedReviewLlmResponse(
      JSON.stringify({
        gates: { consistency: "pass", anti_ai: "pass" },
        dimensionScores: {},
        summary: "   ",
      }),
    )
    expect(emptyDimsAndBlankSummary.dimensionScores).toBeUndefined()
    expect(emptyDimsAndBlankSummary.summary).toBeUndefined()

    expect(() => parseIsolatedReviewLlmResponse("[]")).toThrow("必须是 JSON 对象")
    expect(() => parseIsolatedReviewLlmResponse("{}")).toThrow("缺少 gates 对象")
    expect(() => parseIsolatedReviewLlmResponse(JSON.stringify({ gates: [] }))).toThrow("缺少 gates 对象")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "bad", anti_ai: "pass" } })),
    ).toThrow("gates.consistency 非法")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "pass", anti_ai: "bad" } })),
    ).toThrow("gates.anti_ai 非法")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "pass", anti_ai: "pass", quality: "bad" } })),
    ).toThrow("gates.quality 非法")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "pass", anti_ai: "pass" }, overallScore: 11 })),
    ).toThrow("overallScore 必须是 0..10 的数字")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "pass", anti_ai: "pass" }, dimensionScores: [] })),
    ).toThrow("dimensionScores 必须是对象")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "pass", anti_ai: "pass" }, dimensionScores: { unknown: 8 } })),
    ).toThrow("包含非法维度键")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "pass", anti_ai: "pass" }, dimensionScores: { thrill: -1 } })),
    ).toThrow("维度分数非法")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "pass", anti_ai: "pass" }, summary: 99 })),
    ).toThrow("summary 必须是字符串")
    expect(() =>
      parseIsolatedReviewLlmResponse(JSON.stringify({ gates: { consistency: "pass", anti_ai: "pass" }, blockingIssues: "bad" })),
    ).toThrow("blockingIssues 必须是数组")
  })

  it("workflow_settle_arc 覆盖参数校验错误、preview 分支、bookCompletedState 遥测与异常返回", async () => {
    const runWorkflowSettleArc = vi
      .fn<NonNullable<MainControlClosureToolDeps["runWorkflowSettleArc"]>>()
      .mockResolvedValueOnce(makeSettleResult({ chapterNumber: undefined, bookCompletedState: true }))
      .mockRejectedValueOnce(new Error("settle disk error"))

    const [settleTool] = createMainControlClosureTools(TEST_PROJECT, { runWorkflowSettleArc })

    await expect(runPreview(settleTool, ["bad"] as unknown as Record<string, unknown>)).rejects.toThrow("参数必须为对象")
    await expect(runPreview(settleTool, { extra: 1 })).rejects.toThrow("不支持参数 extra")
    await expect(runPreview(settleTool, { chapterNumber: 0 })).rejects.toThrow("chapterNumber 必须是")
    await expect(runPreview(settleTool, { arcReview: "yes" })).rejects.toThrow("arcReview 必须是 boolean")
    await expect(runPreview(settleTool, { arcLabel: 123 })).rejects.toThrow("arcLabel 必须是字符串")
    await expect(runPreview(settleTool, { arcLabel: "a\0b" })).rejects.toThrow("长度不能超过")
    await expect(runPreview(settleTool, { arcLabel: "line1\nline2" })).rejects.toThrow("不能包含控制字符")
    await expect(runPreview(settleTool, { arcLabel: "   " })).rejects.toThrow("不能为空白字符串")
    await expect(runPreview(settleTool, { arcReview: false, arcReviewNotes: "笔记" })).rejects.toThrow("不可同时传入")
    await expect(runPreview(settleTool, { arcSummaryCompleted: false, arcSummary: "摘要" })).rejects.toThrow("不可同时传入")
    await expect(runPreview(settleTool, { volumeSummaryCompleted: false, volumeSummary: "卷摘要" })).rejects.toThrow("不可同时传入")
    await expect(runPreview(settleTool, { chapterNumber: 1 })).rejects.toThrow("至少需提供")

    const preview = await runPreview(settleTool, {
      chapterNumber: null,
      volumeNumber: 2,
      arcLabel: "终局弧",
      arcSummary: "本弧收尾",
      bookCompleted: true,
    })
    expect(preview).toContain("segment-summaries.json")
    expect(preview).toContain("第 2 卷")
    expect(preview).toContain("弧标签：终局弧")
    expect(preview).toContain("bookCompleted=true")

    const okOut = await settleTool.execute({ bookCompleted: true })
    expect(JSON.parse(okOut)).toMatchObject({ bookCompletedState: true })

    const errOut = await settleTool.execute({ arcReview: true })
    expect(errOut).toContain("错误：workflow_settle_arc 执行失败 - settle disk error")
  })

  it("draft_record_review 覆盖校验失败、listDrafts 查找、长文截断、隔离违例与各种门控 verdict 遥测", async () => {
    const longDraft = makeDraft({
      id: "draft_long",
      chapterName: "番外",
      content: "甲".repeat(18_200),
    })
    const expectedSha = (await computeCheckpointDigest(longDraft.content)).toLowerCase()

    const [, reviewNoLlmTool] = createMainControlClosureTools(TEST_PROJECT, {
      listDrafts: async () => [
        longDraft,
        makeDraft({ id: "draft_saved", status: "saved" }),
      ],
    })

    await expect(runPreview(reviewNoLlmTool, { draftId: "bad id!" })).rejects.toThrow("draftId 必须是")
    await expect(runPreview(reviewNoLlmTool, { draftId: "d1", expectedSha256: "short" })).rejects.toThrow("expectedSha256 必须是")
    const preview = await runPreview(reviewNoLlmTool, {
      draftId: "draft_long",
      expectedSha256: expectedSha.toUpperCase(),
      focusNotes: "核查动机",
    })
    expect(preview).toContain(`期望 SHA-256：${expectedSha}`)
    expect(preview).toContain("重点核查：核查动机")

    expect(await reviewNoLlmTool.execute({ draftId: "missing" })).toContain("找不到草稿：missing")
    expect(await reviewNoLlmTool.execute({ draftId: "draft_saved" })).toContain("DRAFT_NOT_REVIEWABLE")
    expect(
      await reviewNoLlmTool.execute({ draftId: "draft_long", expectedSha256: "a".repeat(64) }),
    ).toContain("DRAFT_SHA256_MISMATCH")
    expect(await reviewNoLlmTool.execute({ draftId: "draft_long" })).toContain("缺少可用独立评审模型配置")

    // 无 llmConfig.model 空白时也应拒绝
    const [, blankModelTool] = createMainControlClosureTools(TEST_PROJECT, {
      llmConfig: { ...TEST_LLM, model: "  " },
      readDraft: async () => longDraft,
    })
    expect(await blankModelTool.execute({ draftId: "draft_long" })).toContain("缺少可用独立评审模型配置")

    // 默认 streamChat 遇到 onError 且超长正文走截断分支
    const capturedMsgs: AgentMessage[][] = []
    llmMocks.streamChat.mockImplementationOnce(
      async (_cfg: LlmConfig, msgs: AgentMessage[], cb: { onError: (err: Error) => void }) => {
        capturedMsgs.push(msgs)
        cb.onError(new Error("isolated stream failed"))
      },
    )
    const [, streamErrTool] = createMainControlClosureTools(TEST_PROJECT, {
      llmConfig: TEST_LLM,
      readDraft: async () => longDraft,
    })
    expect(await streamErrTool.execute({ draftId: "draft_long" })).toContain("isolated stream failed")
    const capturedUserContent = capturedMsgs[0]?.[1]?.content
    const capturedUserText = Array.isArray(capturedUserContent)
      ? capturedUserContent.map((b) => (b.type === "text" ? b.text : "")).join("\n")
      : String(capturedUserContent ?? "")
    expect(capturedUserText).toContain("正文过长已截断至 18000 字符")

    // runIsolatedReview 未声明上下文隔离
    const [, unisolatedTool] = createMainControlClosureTools(TEST_PROJECT, {
      readDraft: async () => longDraft,
      runIsolatedReview: async () =>
        ({
          gates: { consistency: "pass", anti_ai: "pass" },
          isolatedContext: false,
          writerHistoryIncluded: false,
        }) as unknown as IsolatedDraftReviewVerdict,
    })
    expect(await unisolatedTool.execute({ draftId: "draft_long" })).toContain("未返回有效上下文隔离声明")

    // 覆盖 emitDraftReviewTelemetry 的各种 fallback overallVerdict（fail / pending / warning / pass）
    const verdicts: Array<Partial<ReviewToolResult> & { verdictGates?: { consistency: "pass" | "fail" | "not_evaluated"; anti_ai: "pass" | "fail" | "not_evaluated"; quality?: "pass" | "fail" | "warning" | "not_evaluated" } }> = [
      { overallVerdict: undefined, gates: { consistency: "fail", anti_ai: "pass" } as ReviewToolResult["gates"], blockingGate: "consistency" },
      { overallVerdict: undefined, gates: { consistency: "not_evaluated", anti_ai: "pass" } as ReviewToolResult["gates"] },
      { overallVerdict: undefined, gates: { consistency: "pass", anti_ai: "pass", quality: "warning" } as ReviewToolResult["gates"] },
      { overallVerdict: undefined, gates: { consistency: "pass", anti_ai: "pass", quality: "not_evaluated" } as ReviewToolResult["gates"] },
      { overallVerdict: undefined, gates: { consistency: "pass", anti_ai: "pass", quality: "pass" } as ReviewToolResult["gates"] },
    ]
    for (const v of verdicts) {
      const runDraftRecordReview = vi.fn(async () =>
        makeReviewResult({ ...v, overallScore: undefined }),
      )
      const [, tool] = createMainControlClosureTools(TEST_PROJECT, {
        readDraft: async () => makeDraft({ content: "短正文" }),
        runIsolatedReview: async () => ({
          gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
          isolatedContext: true,
          writerHistoryIncluded: false,
        }),
        runDraftRecordReview: runDraftRecordReview as MainControlClosureToolDeps["runDraftRecordReview"],
      })
      const out = await tool.execute({ draftId: "draft_ch1", autoArmEnabled: false })
      expect(JSON.parse(out)).toMatchObject({ isolatedContext: true })
    }
  }, 30_000)

  it("draft_record_review C-05c: canonPool 透传与 resolveCanonPool 成功/异常降级", async () => {
    const seenPools: Array<unknown> = []
    const fakePool = { text: "正典基线", hash: "h1", charCount: 4 }
    const [, resolvedPoolTool] = createMainControlClosureTools(TEST_PROJECT, {
      readDraft: async () => makeDraft({ content: "短正文" }),
      resolveCanonPool: async () => fakePool as never,
      runIsolatedReview: async (input) => {
        seenPools.push(input.canonPool)
        return { gates: { consistency: "pass", anti_ai: "pass" }, isolatedContext: true, writerHistoryIncluded: false }
      },
      runDraftRecordReview: vi.fn(async () => makeReviewResult({})) as MainControlClosureToolDeps["runDraftRecordReview"],
    })
    await resolvedPoolTool.execute({ draftId: "draft_ch1", autoArmEnabled: false })
    expect(seenPools[0]).toBe(fakePool)

    const [, failingPoolTool] = createMainControlClosureTools(TEST_PROJECT, {
      readDraft: async () => makeDraft({ content: "短正文" }),
      resolveCanonPool: async () => { throw new Error("pool unavailable") },
      runIsolatedReview: async (input) => {
        seenPools.push(input.canonPool)
        return { gates: { consistency: "pass", anti_ai: "pass" }, isolatedContext: true, writerHistoryIncluded: false }
      },
      runDraftRecordReview: vi.fn(async () => makeReviewResult({})) as MainControlClosureToolDeps["runDraftRecordReview"],
    })
    expect(JSON.parse(await failingPoolTool.execute({ draftId: "draft_ch1", autoArmEnabled: false }))).toMatchObject({ isolatedContext: true })
    expect(seenPools[1]).toBeUndefined()
  })

  it("resolveSafeExportTarget 覆盖全格式默认落点与全部路径安全边界", () => {
    expect(resolveSafeExportTarget(TEST_PROJECT, undefined, "txt")).toBe(`${TEST_PROJECT}/exports/manuscript.txt`)
    expect(resolveSafeExportTarget(TEST_PROJECT, null, "markdown")).toBe(`${TEST_PROJECT}/exports/manuscript-md`)
    expect(resolveSafeExportTarget(TEST_PROJECT, undefined, "pdf")).toBe(`${TEST_PROJECT}/exports/manuscript.pdf`)
    expect(resolveSafeExportTarget(TEST_PROJECT, undefined, "docx")).toBe(`${TEST_PROJECT}/exports/manuscript.docx`)
    expect(resolveSafeExportTarget(TEST_PROJECT, undefined, "epub")).toBe(`${TEST_PROJECT}/exports/manuscript.epub`)
    expect(resolveSafeExportTarget(TEST_PROJECT, undefined, "finalize")).toBe(`${TEST_PROJECT}/exports/finalize-bundle`)
    expect(resolveSafeExportTarget(TEST_PROJECT, "exports/custom.txt", "txt")).toBe(`${TEST_PROJECT}/exports/custom.txt`)

    expect(() => resolveSafeExportTarget(TEST_PROJECT, 123, "txt")).toThrow("exportPath 必须是字符串")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "bad\npath", "txt")).toThrow("非法控制字符")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "   ", "txt")).toThrow("不能为空白字符串")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "exports/%2e%2e/out.txt", "txt")).toThrow("非法编码路径字符")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "exports/../out.txt", "txt")).toThrow("相对跃迁")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, TEST_PROJECT, "txt")).toThrow("直接指向项目根目录")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "D:/OtherDir/out.txt", "txt")).toThrow("受信任项目根目录内")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "exports/. /out.txt", "txt")).toThrow("非法路径分段")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "wiki./chapters/out.txt", "txt")).toThrow("受保护目录")
  })

  it("export_book 覆盖参数校验、全 6 种格式执行、success=false 及异常吞并", async () => {
    const exportNovelTxt = vi.fn<NonNullable<MainControlClosureToolDeps["exportNovelTxt"]>>(async () => ({
      success: false,
      message: "空间不足",
    }) as unknown as Awaited<ReturnType<NonNullable<MainControlClosureToolDeps["exportNovelTxt"]>>>)
    const exportProject = vi.fn<NonNullable<MainControlClosureToolDeps["exportProject"]>>(async () => ({
      success: true,
      exportedCount: 2,
    }) as unknown as Awaited<ReturnType<NonNullable<MainControlClosureToolDeps["exportProject"]>>>)
    const exportNovelPdf = vi.fn<NonNullable<MainControlClosureToolDeps["exportNovelPdf"]>>(async () => ({
      success: false,
      message: "   ",
    }) as unknown as Awaited<ReturnType<NonNullable<MainControlClosureToolDeps["exportNovelPdf"]>>>)
    const exportNovelDocx = vi.fn<NonNullable<MainControlClosureToolDeps["exportNovelDocx"]>>(async () => ({
      success: true,
    }) as unknown as Awaited<ReturnType<NonNullable<MainControlClosureToolDeps["exportNovelDocx"]>>>)
    const exportNovelEpub = vi.fn<NonNullable<MainControlClosureToolDeps["exportNovelEpub"]>>(async () => ({
      success: true,
    }) as unknown as Awaited<ReturnType<NonNullable<MainControlClosureToolDeps["exportNovelEpub"]>>>)
    const finalizeManuscript = vi.fn<NonNullable<MainControlClosureToolDeps["finalizeManuscript"]>>(async () => ({
      exportedDir: `${TEST_PROJECT}/exports/finalize-bundle`,
      success: true,
    }) as unknown as Awaited<ReturnType<NonNullable<MainControlClosureToolDeps["finalizeManuscript"]>>>)

    const [, , exportTool] = createMainControlClosureTools(TEST_PROJECT, {
      exportNovelTxt,
      exportProject,
      exportNovelPdf,
      exportNovelDocx,
      exportNovelEpub,
      finalizeManuscript,
    })

    await expect(runPreview(exportTool, { format: "html" })).rejects.toThrow("format 必须是")
    await expect(runPreview(exportTool, { mode: "subset" })).rejects.toThrow("mode 必须是 all 或 range")
    await expect(runPreview(exportTool, { mode: "range", startChapter: 5, endChapter: 2 })).rejects.toThrow("不能大于 endChapter")

    const rangePreview = await runPreview(exportTool, {
      format: "pdf",
      mode: "range",
      includeDrafts: true,
    })
    expect(rangePreview).toContain("第 1 至 末 章")
    expect(rangePreview).toContain("含未终稿标注")

    const failMsg = await exportTool.execute({ format: "txt", mode: "range", startChapter: 1, endChapter: 3 })
    expect(failMsg).toBe("错误：export_book 执行失败 - 空间不足")

    const failDefaultMsg = await exportTool.execute({ format: "pdf", title: "书名", author: "作者" })
    expect(failDefaultMsg).toBe("错误：export_book 执行失败 - 导出器返回失败")

    const mdOut = await exportTool.execute({ format: "markdown" })
    expect(JSON.parse(mdOut)).toMatchObject({ format: "markdown" })

    const docxOut = await exportTool.execute({ format: "docx" })
    expect(JSON.parse(docxOut)).toMatchObject({ format: "docx" })

    const epubWithMeta = await exportTool.execute({ format: "epub", title: "书名" })
    expect(JSON.parse(epubWithMeta)).toMatchObject({ format: "epub" })
    await exportTool.execute({ format: "epub" })

    const finWithMeta = await exportTool.execute({ format: "finalize", title: "书名", author: "作者" })
    expect(JSON.parse(finWithMeta)).toMatchObject({ format: "finalize" })
    await exportTool.execute({ format: "finalize" })

    exportProject.mockRejectedValueOnce(new Error("export crashed"))
    const crashed = await exportTool.execute({ format: "markdown" })
    expect(crashed).toBe("错误：export_book 执行失败 - export crashed")
  })
})
