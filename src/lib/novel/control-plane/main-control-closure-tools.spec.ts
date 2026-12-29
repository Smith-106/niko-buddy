/**
 * main-control-closure-tools.spec.ts — G2 闭环三工具（workflow_settle_arc /
 * draft_record_review / export_book）单测与 MainControl 接线护栏。
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { ToolRegistry } from "@/lib/agent/registry"
import { runLifecycleFlushes } from "@/lib/lifecycle-flush"
import { resetApprovedToolCalls } from "@/lib/agent/tool-executor"
import type { AgentRunCallbacks, AgentRunRecord, AgentMessage } from "@/lib/agent/types"
import type { LlmConfig } from "@/stores/wiki-store"
import { computeCheckpointDigest } from "../pipeline/checkpoint-digest"
import {
  POST_APPROVAL_CONTINUATION_TOOLS,
} from "./main-control-confirm"
import {
  MAIN_CONTROL_CLOSURE_TOOL_NAMES,
  createMainControlClosureTools,
  parseIsolatedReviewLlmResponse,
  resolveSafeExportTarget,
} from "./main-control-closure-tools"
import {
  MAIN_CONTROL_MCP_WRITE_TOOL_NAMES,
  MAIN_CONTROL_TOOLS,
  resolveMainControlToolMask,
  runMainControlAgent,
} from "./main-control"
import type {
  BinaryReviewGateInput,
  QualityReviewGateInput,
} from "@/lib/mcp/draft-record-review-tool"
import type { WorkflowSettleArcResult } from "@/lib/mcp/workflow-settle-arc-tool"
import { createRunEventLedger } from "../pipeline/run-event-ledger"
import * as runEventLedgerStore from "../pipeline/run-event-ledger-store"
import type { ChapterDraft } from "../lifecycle-types"

const llmMocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
}))

const telemetryMocks = vi.hoisted(() => ({
  emitClosureToolTelemetry: vi.fn(async (_input?: Record<string, unknown>) => undefined),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: llmMocks.streamChat,
  }
})

vi.mock("../pipeline/pipeline-event-recorder", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../pipeline/pipeline-event-recorder")>()
  return {
    ...actual,
    emitClosureToolTelemetry: async (
      input: Parameters<typeof actual.emitClosureToolTelemetry>[0],
      deps?: Parameters<typeof actual.emitClosureToolTelemetry>[1],
    ) => {
      await telemetryMocks.emitClosureToolTelemetry(input as unknown as Record<string, unknown>)
      return actual.emitClosureToolTelemetry(input, deps)
    },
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

function makeSettleArcResult(
  overrides: Partial<WorkflowSettleArcResult> = {},
): WorkflowSettleArcResult {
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

beforeEach(() => {
  vi.clearAllMocks()
  resetApprovedToolCalls()
})

describe("G2 闭环三工具元信息与安全边界", () => {
  it("三工具均为 confirm + write + 只读 preview，且不进入 continuation / 22 基础工具 / 7 Stage2 工具", () => {
    expect(MAIN_CONTROL_CLOSURE_TOOL_NAMES).toEqual([
      "workflow_settle_arc",
      "draft_record_review",
      "export_book",
    ])
    expect(MAIN_CONTROL_TOOLS).toHaveLength(22)
    expect(MAIN_CONTROL_MCP_WRITE_TOOL_NAMES).toHaveLength(7)

    const tools = createMainControlClosureTools(TEST_PROJECT, { llmConfig: TEST_LLM })
    expect(tools.map((t) => t.name)).toEqual([...MAIN_CONTROL_CLOSURE_TOOL_NAMES])

    for (const tool of tools) {
      expect(tool.category).toBe("write")
      expect(tool.permission).toBe("confirm")
      expect(typeof tool.generatePreview).toBe("function")
      expect(POST_APPROVAL_CONTINUATION_TOOLS.has(tool.name)).toBe(false)
      expect(MAIN_CONTROL_TOOLS as readonly string[]).not.toContain(tool.name)
      expect(MAIN_CONTROL_MCP_WRITE_TOOL_NAMES as readonly string[]).not.toContain(tool.name)
    }

    expect((MAIN_CONTROL_CLOSURE_TOOL_NAMES as readonly string[])).not.toContain("draft.accept")
    expect((MAIN_CONTROL_CLOSURE_TOOL_NAMES as readonly string[])).not.toContain("draft_accept")
  })

  it("generatePreview 无副作用且返回人类可读预览", async () => {
    const runWorkflowSettleArc = vi.fn()
    const runDraftRecordReview = vi.fn()
    const exportNovelTxt = vi.fn()
    const tools = createMainControlClosureTools(TEST_PROJECT, {
      llmConfig: TEST_LLM,
      runWorkflowSettleArc,
      runDraftRecordReview,
      exportNovelTxt,
    })

    const settlePreview = await tools[0].generatePreview!({
      chapterNumber: 3,
      volumeNumber: 1,
      arcLabel: "入局",
      arcSummary: "第1-3章弧摘要",
    })
    expect(settlePreview).toContain(".novel/status.json")
    expect(settlePreview).toContain(".novel/segment-summaries.json")

    const reviewPreview = await tools[1].generatePreview!({
      draftId: "draft_ch1",
      focusNotes: "核查子夜禁钟规则",
    })
    expect(reviewPreview).toContain("零写手对话历史")
    expect(reviewPreview).toContain("绝不自动采纳")

    const exportPreview = await tools[2].generatePreview!({
      format: "txt",
      exportPath: "exports/ch1-3.txt",
      mode: "range",
      startChapter: 1,
      endChapter: 3,
    })
    expect(exportPreview).toContain("exports/ch1-3.txt")
    expect(exportPreview).toContain("第 1 至 3 章")

    expect(runWorkflowSettleArc).not.toHaveBeenCalled()
    expect(runDraftRecordReview).not.toHaveBeenCalled()
    expect(exportNovelTxt).not.toHaveBeenCalled()
  })
})

describe("workflow_settle_arc", () => {
  it("拒绝非法参数并严格校验 expectedProjectPath", async () => {
    const tools = createMainControlClosureTools(TEST_PROJECT, {
      expectedProjectPath: "D:/NovelProjects/OtherBook",
    })
    const settleTool = tools[0]
    const errOut = await settleTool.execute({ arcSummary: "摘要" })
    expect(errOut).toContain("错误：workflow_settle_arc 执行失败")

    const toolsSame = createMainControlClosureTools(TEST_PROJECT)
    expect(await toolsSame[0].execute({ chapterNumber: 3 })).toContain("至少需提供")
    expect(await toolsSame[0].execute({ unknownKey: 1, arcReview: true })).toContain("不支持参数 unknownKey")
    expect(
      await toolsSame[0].execute({ arcReview: false, arcReviewNotes: "矛盾笔记" }),
    ).toContain("arcReview=false 与 arcReviewNotes 不可同时传入")
  })

  it("白名单校验通过后委托 runWorkflowSettleArc", async () => {
    const runWorkflowSettleArc = vi.fn(async () => makeSettleArcResult())
    const settleTool = createMainControlClosureTools(TEST_PROJECT, {
      runWorkflowSettleArc,
    })[0]

    const out = await settleTool.execute({
      chapterNumber: 3,
      volumeNumber: 1,
      arcLabel: "入局",
      arcReview: true,
      arcSummary: "雾港查案阶段总结",
      endingAnswered: true,
      characterFatesClear: false,
      userExpectationMet: true,
    })
    expect(runWorkflowSettleArc).toHaveBeenCalledWith(TEST_PROJECT, {
      chapterNumber: 3,
      volumeNumber: 1,
      arcLabel: "入局",
      arcReview: true,
      arcSummary: "雾港查案阶段总结",
      endingAnswered: true,
      characterFatesClear: false,
      userExpectationMet: true,
    })
    expect(JSON.parse(out)).toMatchObject({ settlementKey: "chapter:3" })
  })
})

describe("draft_record_review（独立评审上下文 + 防自证）", () => {
  it("默认走双消息隔离 streamChat（零写手历史）+ callerProfile=reviewer，且永不自动 accept", async () => {
    const draft = makeDraft()
    const expectedSha = await computeCheckpointDigest(draft.content)
    const capturedMessages: AgentMessage[][] = []
    const capturedSignals: Array<AbortSignal | undefined> = []

    llmMocks.streamChat.mockImplementation(
      async (
        _cfg: LlmConfig,
        msgs: AgentMessage[],
        cb: { onToken: (t: string) => void; onDone: () => void },
        signal?: AbortSignal,
      ) => {
        capturedMessages.push(msgs)
        capturedSignals.push(signal)
        cb.onToken(
          JSON.stringify({
            gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
            overallScore: 8.6,
            dimensionScores: {
              thrill: 8.4,
              consistency: 9.0,
              pacing: 8.5,
              character: 8.6,
              continuity: 8.8,
              pull: 8.5,
            },
            summary: "节奏稳健，时间线自洽",
            blockingIssues: [],
          }),
        )
        cb.onDone()
      },
    )

    const runDraftRecordReview = vi.fn(async () => ({
      projectPath: TEST_PROJECT,
      draftId: draft.id,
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
      bodySha256: expectedSha,
      statusPath: `${TEST_PROJECT}/.novel/status.json`,
      message: "已记录独立审稿结果",
    }))

    const reviewTool = createMainControlClosureTools(TEST_PROJECT, {
      llmConfig: TEST_LLM,
      readDraft: async () => draft,
      runDraftRecordReview: runDraftRecordReview as never,
    })[1]

    const controller = new AbortController()
    const out = await reviewTool.execute(
      {
        draftId: draft.id,
        expectedSha256: expectedSha.toUpperCase(),
        focusNotes: "重点核对林澈视角",
      },
      controller.signal,
    )

    expect(llmMocks.streamChat).toHaveBeenCalledTimes(1)
    expect(capturedSignals[0]).toBe(controller.signal)
    expect(capturedMessages).toHaveLength(1)
    expect(capturedMessages[0]).toHaveLength(2)
    expect(capturedMessages[0][0].role).toBe("system")
    expect(capturedMessages[0][1].role).toBe("user")
    const userBlocks = capturedMessages[0][1].content as Array<{ type: string; text: string; cacheControl?: boolean; cacheTtl?: string }>
    expect(Array.isArray(userBlocks)).toBe(true)
    expect(userBlocks[0]!.cacheControl).toBe(true)
    // #204.10：不再硬编码 cacheTtl: "5m"，使稳定评审前缀自动继承频道 1h TTL
    expect(userBlocks[0]!.cacheTtl).toBeUndefined()
    expect(userBlocks[0]!.text).toContain(draft.content)
    expect(userBlocks[1]!.cacheControl).toBeUndefined()
    expect(userBlocks[1]!.text).toContain("重点核对林澈视角")

    expect(runDraftRecordReview).toHaveBeenCalledTimes(1)
    const callArgs = runDraftRecordReview.mock.calls[0] as unknown[]
    expect(callArgs[0]).toBe(TEST_PROJECT)
    expect(callArgs[1]).toMatchObject({
      draftId: draft.id,
      expectedSha256: expectedSha,
      reviewerRole: "isolated_reviewer",
      autoArmEnabled: true,
    })
    expect(callArgs[2]).toMatchObject({ callerProfile: "reviewer" })

    const parsedOut = JSON.parse(out) as {
      isolatedContext: boolean
      writerHistoryIncluded: boolean
      review: { draftStatus: string; requiresHumanAccept: boolean }
    }
    expect(parsedOut.isolatedContext).toBe(true)
    expect(parsedOut.writerHistoryIncluded).toBe(false)
    expect(parsedOut.review.draftStatus).toBe("draft")
    expect(parsedOut.review.requiresHumanAccept).toBe(true)
  })

  it("SHA-256 不匹配或非 draft 状态 fail-closed，不调用模型与写回", async () => {
    const draft = makeDraft()
    const runDraftRecordReview = vi.fn()
    const reviewTool = createMainControlClosureTools(TEST_PROJECT, {
      llmConfig: TEST_LLM,
      readDraft: async () => draft,
      runDraftRecordReview: runDraftRecordReview as never,
    })[1]

    const shaMismatch = await reviewTool.execute({
      draftId: draft.id,
      expectedSha256: "a".repeat(64),
    })
    expect(shaMismatch).toContain("DRAFT_SHA256_MISMATCH")
    expect(llmMocks.streamChat).not.toHaveBeenCalled()
    expect(runDraftRecordReview).not.toHaveBeenCalled()

    const nonDraftTool = createMainControlClosureTools(TEST_PROJECT, {
      llmConfig: TEST_LLM,
      readDraft: async () => makeDraft({ status: "saved" }),
      runDraftRecordReview: runDraftRecordReview as never,
    })[1]
    const notReviewable = await nonDraftTool.execute({ draftId: draft.id })
    expect(notReviewable).toContain("DRAFT_NOT_REVIEWABLE")
    expect(runDraftRecordReview).not.toHaveBeenCalled()
  })

  it("独立模型输出非法 JSON / 缺 gates / 越界分数时 fail-closed 拒绝写回", async () => {
    expect(() => parseIsolatedReviewLlmResponse("not json at all")).toThrow()
    expect(() => parseIsolatedReviewLlmResponse("{}")).toThrow("缺少 gates")
    expect(() =>
      parseIsolatedReviewLlmResponse(
        JSON.stringify({ gates: { consistency: "pass", anti_ai: "pass" }, overallScore: 15 }),
      ),
    ).toThrow("0..10")

    llmMocks.streamChat.mockImplementationOnce(
      async (_cfg: LlmConfig, _msgs: AgentMessage[], cb: { onToken: (t: string) => void; onDone: () => void }) => {
        cb.onToken("抱歉我不是 JSON")
        cb.onDone()
      },
    )
    const runDraftRecordReview = vi.fn()
    const reviewTool = createMainControlClosureTools(TEST_PROJECT, {
      llmConfig: TEST_LLM,
      readDraft: async () => makeDraft(),
      runDraftRecordReview: runDraftRecordReview as never,
    })[1]

    const out = await reviewTool.execute({ draftId: "draft_ch1" })
    expect(out).toContain("错误：draft_record_review 执行失败")
    expect(runDraftRecordReview).not.toHaveBeenCalled()
  })

  it("draft_record_review 按真实 verdict/actor 发射非权威 review-gate 遥测", async () => {
    llmMocks.streamChat.mockImplementationOnce(
      async (_cfg: LlmConfig, _msgs: AgentMessage[], cb: { onToken: (t: string) => void; onDone: () => void }) => {
        cb.onToken(
          JSON.stringify({
            gates: { consistency: "fail", anti_ai: "pass", quality: "warning" },
            overallScore: 6.2,
            blockingIssues: ["时间线冲突"],
          }),
        )
        cb.onDone()
      },
    )
    const runDraftRecordReview = vi.fn(async () => ({
      projectPath: TEST_PROJECT,
      draftId: "draft_ch1",
      chapterName: "第4章",
      chapterNumber: 4,
      overallVerdict: "fail",
      blockingGate: "consistency",
      gates: { consistency: "fail", anti_ai: "pass", quality: "warning" },
    }))
    const reviewTool = createMainControlClosureTools(TEST_PROJECT, {
      llmConfig: TEST_LLM,
      readDraft: async () => makeDraft(),
      runDraftRecordReview: runDraftRecordReview as never,
    })[1]

    await reviewTool.execute({ draftId: "draft_ch1" })
    expect(telemetryMocks.emitClosureToolTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "gate-run",
        actor: "judge",
        ok: false,
        chapterId: 4,
        evidenceRefs: ["intent:draft-record-review"],
        payload: expect.objectContaining({
          gate: "draft-record-review",
          status: "fail",
          overallVerdict: "fail",
          pass: false,
          blockingGate: "consistency",
        }),
      }),
    )
  })

  it("draft_record_review 视 manual_review 为阻断失败，并与 fallbackGates 对齐 pending/warning/pass", async () => {
    const cases: Array<{
      gates: { consistency: BinaryReviewGateInput; anti_ai: BinaryReviewGateInput; quality?: QualityReviewGateInput }
      overallVerdict?: string
      expectedOk: boolean
      expectedStatus: string
      expectedVerdict: string
      expectedPass?: boolean
    }> = [
      {
        gates: { consistency: "fail", anti_ai: "pass", quality: "pass" },
        overallVerdict: "manual_review",
        expectedOk: false,
        expectedStatus: "fail",
        expectedVerdict: "manual_review",
        expectedPass: false,
      },
      {
        gates: { consistency: "pass", anti_ai: "pass", quality: "pass" },
        expectedOk: true,
        expectedStatus: "pass",
        expectedVerdict: "pass",
        expectedPass: true,
      },
      {
        gates: { consistency: "not_evaluated", anti_ai: "pass", quality: "pass" },
        expectedOk: true,
        expectedStatus: "skipped",
        expectedVerdict: "pending",
      },
      {
        gates: { consistency: "pass", anti_ai: "pass", quality: "not_evaluated" },
        expectedOk: true,
        expectedStatus: "skipped",
        expectedVerdict: "pending",
      },
      {
        gates: { consistency: "pass", anti_ai: "pass", quality: "warning" },
        expectedOk: true,
        expectedStatus: "skipped",
        expectedVerdict: "warning",
      },
    ]

    for (const c of cases) {
      telemetryMocks.emitClosureToolTelemetry.mockClear()
      llmMocks.streamChat.mockImplementationOnce(
        async (_cfg: LlmConfig, _msgs: AgentMessage[], cb: { onToken: (t: string) => void; onDone: () => void }) => {
          cb.onToken(JSON.stringify({ gates: c.gates, overallScore: 7.5, blockingIssues: [] }))
          cb.onDone()
        },
      )
      const runDraftRecordReview = vi.fn(async () => ({
        projectPath: TEST_PROJECT,
        draftId: "draft_ch1",
        chapterName: "第5章",
        chapterNumber: 5,
        gates: c.gates,
        ...(c.overallVerdict ? { overallVerdict: c.overallVerdict } : {}),
      }))
      const reviewTool = createMainControlClosureTools(TEST_PROJECT, {
        llmConfig: TEST_LLM,
        readDraft: async () => makeDraft(),
        runDraftRecordReview: runDraftRecordReview as never,
      })[1]

      await reviewTool.execute({ draftId: "draft_ch1" })
      const telemetryCalls = telemetryMocks.emitClosureToolTelemetry.mock.calls
      const recorded = telemetryCalls[telemetryCalls.length - 1]?.[0] as
        | { ok?: boolean; actor?: string; payload?: Record<string, unknown> }
        | undefined
      expect(recorded?.actor).toBe("judge")
      expect(recorded?.ok).toBe(c.expectedOk)
      expect(recorded?.payload?.status).toBe(c.expectedStatus)
      expect(recorded?.payload?.overallVerdict).toBe(c.expectedVerdict)
      if (c.expectedPass !== undefined) {
        expect(recorded?.payload?.pass).toBe(c.expectedPass)
      } else {
        expect(recorded?.payload).not.toHaveProperty("pass")
      }
    }
  })
})

describe("export_book（路径沙箱 + 多格式委托）", () => {
  it("拒绝目录穿越、编码跃迁、项目根目录与受保护目录", () => {
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "../escape.txt", "txt")).toThrow("相对跃迁")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "./out.txt", "txt")).toThrow("相对跃迁")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "%2e%2e/out.txt", "txt")).toThrow("非法编码")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "exports/a\u0007.txt", "txt")).toThrow("控制字符")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, TEST_PROJECT, "txt")).toThrow("根目录本身")
    expect(() => resolveSafeExportTarget(TEST_PROJECT, "C:/Temp/outside.txt", "txt")).toThrow("受信任项目根目录内")

    for (const forbidden of [
      ".novel/status.json",
      ".git/config",
      ".git/hooks/post-checkout",
      "sub/.git/hooks/post-checkout",
      ".GIT/config",
      ".novel./out.txt",
      "QM /out.txt",
      "QM/outlines/bad.txt",
      "qm/outlines/bad.txt",
      "wiki/chapters/chapter-001.md",
      "Wiki/chapters/chapter-001.md",
      "drafts/d.txt",
      ".qm-drafts/x.txt",
      ".niko-buddy/cfg.txt",
      "canon/facts.txt",
      "backups/snap.txt",
    ]) {
      expect(() => resolveSafeExportTarget(TEST_PROJECT, forbidden, "txt")).toThrow("禁止向受保护目录")
    }

    expect(resolveSafeExportTarget(TEST_PROJECT, "exports/vol1.txt", "txt")).toBe(
      `${TEST_PROJECT}/exports/vol1.txt`,
    )
    expect(resolveSafeExportTarget(TEST_PROJECT, undefined, "epub")).toBe(
      `${TEST_PROJECT}/exports/manuscript.epub`,
    )
  })

  it("支持多格式委托并在结果附带 formalChaptersMutated: false", async () => {
    const exportNovelTxt = vi.fn(async () => ({ exportedPath: `${TEST_PROJECT}/exports/out.txt`, chaptersCount: 3 }))
    const exportProject = vi.fn(async () => ({ exportedFiles: [`${TEST_PROJECT}/exports/md/index.md`], chaptersCount: 3 }))
    const exportNovelPdf = vi.fn(async () => ({ exportedPath: `${TEST_PROJECT}/exports/out.pdf`, chaptersCount: 3 }))
    const exportNovelDocx = vi.fn(async () => ({ exportedPath: `${TEST_PROJECT}/exports/out.docx`, chaptersCount: 3 }))
    const exportNovelEpub = vi.fn(async () => ({ exportedPath: `${TEST_PROJECT}/exports/out.epub`, chaptersCount: 3 }))
    const finalizeManuscript = vi.fn(async () => ({ exportedDir: `${TEST_PROJECT}/exports/final`, chaptersCount: 3 }))

    const exportTool = createMainControlClosureTools(TEST_PROJECT, {
      exportNovelTxt: exportNovelTxt as never,
      exportProject: exportProject as never,
      exportNovelPdf: exportNovelPdf as never,
      exportNovelDocx: exportNovelDocx as never,
      exportNovelEpub: exportNovelEpub as never,
      finalizeManuscript: finalizeManuscript as never,
    })[2]

    const txtRes = JSON.parse(await exportTool.execute({ format: "txt", exportPath: "exports/out.txt" }))
    expect(txtRes.format).toBe("txt")
    expect(txtRes.meta.formalChaptersMutated).toBe(false)

    await exportTool.execute({ format: "markdown", exportPath: "exports/md" })
    await exportTool.execute({ format: "pdf", exportPath: "exports/out.pdf", title: "长夜行舟" })
    await exportTool.execute({ format: "docx", exportPath: "exports/out.docx" })
    await exportTool.execute({ format: "epub", exportPath: "exports/out.epub", author: "Niko" })
    const finRes = JSON.parse(await exportTool.execute({ format: "finalize", exportPath: "exports/final" }))
    expect(finRes.exportedPath).toBe(`${TEST_PROJECT}/exports/final`)

    expect(exportNovelTxt).toHaveBeenCalledTimes(1)
    expect(exportProject).toHaveBeenCalledTimes(1)
    expect(exportNovelPdf).toHaveBeenCalledTimes(1)
    expect(exportNovelDocx).toHaveBeenCalledTimes(1)
    expect(exportNovelEpub).toHaveBeenCalledTimes(1)
    expect(finalizeManuscript).toHaveBeenCalledTimes(1)
  })

  it("底层导出器返回 success: false 时返回错误前缀而非伪成功", async () => {
    const exportNovelTxt = vi.fn(async () => ({
      success: false,
      message: "没有可导出的章节",
      chaptersCount: 0,
    }))
    const exportTool = createMainControlClosureTools(TEST_PROJECT, {
      exportNovelTxt: exportNovelTxt as never,
    })[2]

    const errRes = await exportTool.execute({ format: "txt", exportPath: "exports/empty.txt" })
    expect(errRes).toContain("错误：export_book 执行失败 - 没有可导出的章节")
  })
})

describe("main-control.ts enableClosureTools opt-in 接线", () => {
  it("默认关闭闭环工具，显式 enableClosureTools: true 时进入掩码并注册确认式工具", async () => {
    const defaultMask = resolveMainControlToolMask("full")
    for (const name of MAIN_CONTROL_CLOSURE_TOOL_NAMES) {
      expect(defaultMask).not.toContain(name)
    }

    const optInMask = resolveMainControlToolMask("read_plan", { enableClosureTools: true })
    for (const name of MAIN_CONTROL_CLOSURE_TOOL_NAMES) {
      expect(optInMask).toContain(name)
    }

    const registryDefault = new ToolRegistry()
    await runMainControlAgent({
      projectPath: TEST_PROJECT,
      wikiPath: `${TEST_PROJECT}/wiki`,
      goal: "检查当前进度",
      llmConfig: TEST_LLM,
      deps: {
        registry: registryDefault,
        runner: {
          async run(_cfg, reg, _msgs, _cb): Promise<AgentRunRecord> {
            expect(reg.get("workflow_settle_arc")).toBeUndefined()
            expect(reg.get("draft_record_review")).toBeUndefined()
            expect(reg.get("export_book")).toBeUndefined()
            return { roundsUsed: 1, finalText: "ok", toolCalls: [] }
          },
        },
      },
    })

    const runWorkflowSettleArc = vi.fn(async () =>
      makeSettleArcResult({
        settlementKey: "chapter:10",
        chapterNumber: 10,
        updatedFields: { arcReview: true },
      }),
    )

    const registryOptIn = new ToolRegistry()
    const out = await runMainControlAgent({
      projectPath: TEST_PROJECT,
      wikiPath: `${TEST_PROJECT}/wiki`,
      goal: "卷末结算",
      llmConfig: TEST_LLM,
      enableClosureTools: true,
      deps: {
        registry: registryOptIn,
        closureToolsDeps: {
          expectedProjectPath: TEST_PROJECT,
          runWorkflowSettleArc,
        },
        runner: {
          async run(_cfg, reg, _msgs, cb: AgentRunCallbacks): Promise<AgentRunRecord> {
            const settle = reg.get("workflow_settle_arc")
            expect(settle?.permission).toBe("confirm")
            expect(reg.get("draft_record_review")?.permission).toBe("confirm")
            expect(reg.get("export_book")?.permission).toBe("confirm")

            const preview = await settle!.generatePreview!({ chapterNumber: 10, arcReview: true })
            cb.onToolCall({ id: "call_settle_1", name: "workflow_settle_arc", arguments: { chapterNumber: 10, arcReview: true } })
            cb.onToolEvent?.({
              type: "approval_required",
              callId: "call_settle_1",
              name: "workflow_settle_arc",
              params: { chapterNumber: 10, arcReview: true },
              preview,
              result: "尚未执行",
              timestamp: 100,
            })
            return {
              roundsUsed: 1,
              finalText: "等待确认结算",
              toolCalls: [
                {
                  id: "call_settle_1",
                  name: "workflow_settle_arc",
                  params: { chapterNumber: 10, arcReview: true },
                  result: "尚未执行",
                  preview,
                  status: "approval_required",
                  startedAt: 90,
                  finishedAt: 100,
                },
              ],
            }
          },
        },
      },
    })

    expect(runWorkflowSettleArc).not.toHaveBeenCalled()
    expect(out.steps[0]?.status).toBe("approval_required")
    const approve = await out.approveToolCall!("call_settle_1")
    expect(approve.ok).toBe(true)
    expect(approve.approved).toBe(true)
    expect(runWorkflowSettleArc).toHaveBeenCalledTimes(1)
  })

  it("REV-032: 闭环工具遥测通过 lifecycle-flush 注册，runLifecycleFlushes 会等待后台写盘完成", async () => {
    let resolveAppend!: () => void
    let appendFinished = false
    const appendSpy = vi
      .spyOn(runEventLedgerStore, "appendRunEventsToStore")
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          resolveAppend = resolve
        })
        appendFinished = true
        return createRunEventLedger()
      })

    try {
      const settleTool = createMainControlClosureTools(TEST_PROJECT, {
        runWorkflowSettleArc: vi.fn(async () => ({
          projectPath: TEST_PROJECT,
          chapterNumber: 12,
          arcSummaryWritten: true,
          volumeSummaryWritten: false,
          bookFinalized: false,
          updatedStatus: { currentArc: 2 },
        })) as never,
      })[0]

      await settleTool.execute({ chapterNumber: 12, arcReview: true })
      expect(appendSpy).toHaveBeenCalledTimes(1)
      expect(appendFinished).toBe(false)

      let flushed = false
      const flushPromise = runLifecycleFlushes().then((res) => {
        flushed = true
        return res
      })
      await Promise.resolve()
      expect(flushed).toBe(false)

      resolveAppend()
      const flushResult = await flushPromise
      expect(appendFinished).toBe(true)
      expect(flushResult.total).toBeGreaterThanOrEqual(1)
      expect(flushResult.failed).toBe(0)
    } finally {
      appendSpy.mockRestore()
    }
  })
})
