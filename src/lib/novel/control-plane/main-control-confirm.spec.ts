import { beforeEach, describe, expect, it, vi } from "vitest"
import { ToolRegistry } from "@/lib/agent/registry"
import { resetApprovedToolCalls } from "@/lib/agent/tool-executor"
import type { Tool } from "@/lib/agent/types"
import type { MainControlStep } from "./main-control"
import {
  DEFAULT_MAX_POST_APPROVAL_CONTINUATIONS,
  POST_APPROVAL_CONTINUATION_TOOLS,
  createMainControlConfirmController,
} from "./main-control-confirm"

function makeConfirmTool(name: string, resultText = "已执行"): Tool {
  return {
    name,
    description: `mock confirm tool ${name}`,
    category: "action",
    permission: "confirm",
    parameters: {},
    generatePreview: async () => `预览 ${name}`,
    execute: vi.fn(async () => resultText),
  }
}

function makePendingStep(callId: string, name: string): MainControlStep {
  return {
    callId,
    name,
    params: { task: `task-${callId}` },
    status: "approval_required",
    preview: `预览 ${name}`,
    at: 100,
  }
}

describe("main-control-confirm (opt-in 有界批准后续推)", () => {
  beforeEach(() => {
    resetApprovedToolCalls()
  })

  it("导出白名单常量与默认上限 2，且默认关闭 continueAfterApproval 时不触发续推", async () => {
    expect(POST_APPROVAL_CONTINUATION_TOOLS.has("delegate_antigravity_subagent")).toBe(true)
    expect(POST_APPROVAL_CONTINUATION_TOOLS.has("write_chapter")).toBe(false)
    expect(DEFAULT_MAX_POST_APPROVAL_CONTINUATIONS).toBe(2)

    const registry = new ToolRegistry()
    registry.register(makeConfirmTool("delegate_antigravity_subagent", '{"ok":true,"response":"分析完成"}'))
    const onContinueAfterApproval = vi.fn()
    const steps = [makePendingStep("call_opt_off", "delegate_antigravity_subagent")]

    const controller = createMainControlConfirmController({
      registry,
      steps,
      drafts: [],
      now: () => 200,
      extractDrafts: () => [],
      onContinueAfterApproval,
    })

    const outcome = await controller.approveToolCall("call_opt_off")
    expect(outcome.ok).toBe(true)
    expect(outcome.approved).toBe(true)
    expect(outcome.step?.status).toBe("done")
    expect(outcome.continuationFinalText).toBeUndefined()
    expect(onContinueAfterApproval).not.toHaveBeenCalled()
  })

  it("开启 continueAfterApproval 后对 delegate_antigravity_subagent 触发有界续推并严格限制在 maxPostApprovalContinuations 上限内", async () => {
    const registry = new ToolRegistry()
    registry.register(makeConfirmTool("delegate_antigravity_subagent", '{"ok":true,"response":"子智能体结果"}'))
    const steps = [
      makePendingStep("call_sub_1", "delegate_antigravity_subagent"),
      makePendingStep("call_sub_2", "delegate_antigravity_subagent"),
      makePendingStep("call_sub_3", "delegate_antigravity_subagent"),
    ]

    const onContinueAfterApproval = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        finalText: "第一轮汇总正文",
        roundsUsed: 1,
        steps: [
          {
            callId: "call_followup_read",
            name: "read_chapter",
            params: { name: "第1章" },
            status: "done",
            result: "章节摘要",
            at: 300,
            finishedAt: 310,
          },
        ],
        activities: [
          {
            id: "act-1",
            stageId: "continuation",
            kind: "analysis",
            title: "续推汇总",
            content: "已合并子智能体意见",
            timestamp: 305,
          },
        ],
      })
      .mockResolvedValueOnce({
        ok: true,
        finalText: "第二轮汇总正文",
        roundsUsed: 2,
      })

    const controller = createMainControlConfirmController({
      registry,
      steps,
      drafts: [],
      now: () => 250,
      extractDrafts: () => [],
      continueAfterApproval: true,
      onContinueAfterApproval,
    })

    const first = await controller.approveToolCall("call_sub_1")
    expect(first.ok).toBe(true)
    expect(first.continuationFinalText).toBe("第一轮汇总正文")
    expect(first.continuationRoundsUsed).toBe(1)
    expect(first.continuationSteps).toHaveLength(1)
    expect(first.continuationActivities).toHaveLength(1)
    expect(steps.some((s) => s.callId === "call_followup_read")).toBe(true)

    const second = await controller.approveToolCall("call_sub_2")
    expect(second.ok).toBe(true)
    expect(second.continuationFinalText).toBe("第二轮汇总正文")
    expect(second.continuationRoundsUsed).toBe(2)

    // 第 3 次达到默认上限 2，不得再调用 onContinueAfterApproval
    const third = await controller.approveToolCall("call_sub_3")
    expect(third.ok).toBe(true)
    expect(third.approved).toBe(true)
    expect(third.continuationFinalText).toBeUndefined()
    expect(onContinueAfterApproval).toHaveBeenCalledTimes(2)
  })

  it("非白名单写工具不触发续推，且续推产生的 confirm 步骤保持 approval_required 并可后续人工批准", async () => {
    const registry = new ToolRegistry()
    const writeTool = makeConfirmTool("write_chapter", "草稿ID: draft_next_1")
    registry.register(makeConfirmTool("delegate_antigravity_subagent", '{"ok":true}'))
    registry.register(writeTool)

    const steps = [
      makePendingStep("call_write_direct", "write_chapter"),
      makePendingStep("call_sub_chain", "delegate_antigravity_subagent"),
    ]
    const onContinueAfterApproval = vi.fn().mockResolvedValueOnce({
      ok: false,
      finalText: "已生成草稿待确认",
      roundsUsed: 1,
      steps: [makePendingStep("call_write_from_cont", "write_chapter")],
    })

    const controller = createMainControlConfirmController({
      registry,
      steps,
      drafts: [],
      now: () => 400,
      extractDrafts: (texts) =>
        texts.some((t) => t.includes("draft_next_1"))
          ? [{ id: "draft_next_1", chapterName: "第2章" }]
          : [],
      continueAfterApproval: true,
      maxPostApprovalContinuations: 2,
      onContinueAfterApproval,
    })

    // 1. 直接批准 write_chapter 不在白名单内：不得触发续推
    const directWrite = await controller.approveToolCall("call_write_direct")
    expect(directWrite.ok).toBe(true)
    expect(directWrite.drafts.map((d) => d.id)).toEqual(["draft_next_1"])
    expect(onContinueAfterApproval).not.toHaveBeenCalled()

    // 2. 批准 delegate_antigravity_subagent 触发续推，若续推中出现 write_chapter 则保持待确认而不自动执行
    const subOutcome = await controller.approveToolCall("call_sub_chain")
    expect(onContinueAfterApproval).toHaveBeenCalledTimes(1)
    expect(subOutcome.continuationSteps?.[0]?.status).toBe("approval_required")
    expect(writeTool.execute).toHaveBeenCalledTimes(1)

    // 3. 人工再批准续推留下的 write_chapter，仍正常执行且不再续推
    const followupWrite = await controller.approveToolCall("call_write_from_cont")
    expect(followupWrite.ok).toBe(true)
    expect(followupWrite.step?.status).toBe("done")
    expect(writeTool.execute).toHaveBeenCalledTimes(2)
    expect(onContinueAfterApproval).toHaveBeenCalledTimes(1)
  })

  it("预中止 AbortSignal 阻断执行与续推，续推抛错时保留工具 done 状态并透出 continuationError", async () => {
    const registry = new ToolRegistry()
    const subTool = makeConfirmTool("delegate_antigravity_subagent", '{"ok":true}')
    registry.register(subTool)

    const abortedController = new AbortController()
    abortedController.abort()

    const steps = [
      makePendingStep("call_abort", "delegate_antigravity_subagent"),
      makePendingStep("call_cont_err", "delegate_antigravity_subagent"),
    ]
    const onContinueAfterApproval = vi.fn().mockRejectedValueOnce(new Error("续推模型超时"))

    const controller = createMainControlConfirmController({
      registry,
      steps,
      drafts: [],
      now: () => 500,
      extractDrafts: () => [],
      continueAfterApproval: true,
      onContinueAfterApproval,
    })

    const abortedOutcome = await controller.approveToolCall("call_abort", abortedController.signal)
    expect(abortedOutcome.ok).toBe(false)
    expect(abortedOutcome.approved).toBe(false)
    expect(abortedOutcome.step?.status).toBe("cancelled")
    expect(subTool.execute).not.toHaveBeenCalled()
    expect(onContinueAfterApproval).not.toHaveBeenCalled()

    const errOutcome = await controller.approveToolCall("call_cont_err")
    expect(errOutcome.ok).toBe(true)
    expect(errOutcome.approved).toBe(true)
    expect(errOutcome.step?.status).toBe("done")
    expect(errOutcome.continuationError).toContain("续推模型超时")
  })

  it("CORR-002/004：续推复用已存在或已批准 call_0 时隔离为 #cont-1 且回传批准期 onActivityEvent", async () => {
    const registry = new ToolRegistry()
    const subTool: Tool = {
      name: "delegate_antigravity_subagent",
      description: "subagent with activity event",
      category: "action",
      permission: "confirm",
      parameters: {},
      generatePreview: async () => "预览 subagent",
      execute: vi.fn(async (_args, _sig, ctx) => {
        ctx?.onActivityEvent?.({
          id: "act_approval_1",
          stageId: "approval",
          kind: "tool_call",
          title: "子智能体启动",
          content: "正在委派审校",
          timestamp: 601,
        })
        return '{"ok":true}'
      }),
    }
    const writeTool = makeConfirmTool("write_chapter", "草稿ID: draft_reused_id")
    registry.register(subTool)
    registry.register(writeTool)

    const steps = [makePendingStep("call_0", "delegate_antigravity_subagent")]
    const onContinueAfterApproval = vi.fn().mockResolvedValueOnce({
      ok: false,
      finalText: "需要确认写入草稿",
      roundsUsed: 1,
      steps: [makePendingStep("call_0", "write_chapter")],
    })

    const controller = createMainControlConfirmController({
      registry,
      steps,
      drafts: [],
      now: () => 600,
      extractDrafts: () => [],
      continueAfterApproval: true,
      onContinueAfterApproval,
    })

    const firstOutcome = await controller.approveToolCall("call_0")
    expect(firstOutcome.ok).toBe(true)
    expect(firstOutcome.activities?.map((a) => a.title)).toEqual(["子智能体启动"])
    expect(steps[0]?.callId).toBe("call_0")
    expect(steps[0]?.name).toBe("delegate_antigravity_subagent")
    expect(firstOutcome.continuationSteps?.[0]?.callId).toBe("call_0#cont-1")
    expect(steps[1]?.callId).toBe("call_0#cont-1")

    const secondOutcome = await controller.approveToolCall("call_0#cont-1")
    expect(secondOutcome.ok).toBe(true)
    expect(secondOutcome.step?.status).toBe("done")
    expect(writeTool.execute).toHaveBeenCalledTimes(1)
  })
})
