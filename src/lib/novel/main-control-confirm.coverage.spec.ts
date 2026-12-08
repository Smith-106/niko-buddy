import { beforeEach, describe, expect, it, vi } from "vitest"
import { ToolRegistry } from "@/lib/agent/registry"
import { resetApprovedToolCalls } from "@/lib/agent/tool-executor"
import type { Tool } from "@/lib/agent/types"
import type { MainControlDraft, MainControlStep } from "./main-control"
import {
  createMainControlConfirmController,
  resolveUniqueContinuationCallId,
} from "./main-control-confirm"

function makeConfirmTool(name: string, impl?: () => Promise<string>): Tool {
  return {
    name,
    description: `confirm tool ${name}`,
    category: "action",
    permission: "confirm",
    parameters: {},
    generatePreview: async () => `preview:${name}`,
    execute: impl ? vi.fn(impl) : vi.fn(async () => `ok:${name}`),
  }
}

function makeStep(
  callId: string,
  name: string,
  status: MainControlStep["status"] = "approval_required",
  extra: Partial<MainControlStep> = {},
): MainControlStep {
  return {
    callId,
    name,
    params: { task: callId },
    status,
    at: 100,
    ...extra,
  }
}

describe("main-control-confirm (Wave 25 branch coverage)", () => {
  beforeEach(() => {
    resetApprovedToolCalls()
  })

  it("allocates collision-free continuation callIds including invalid rounds and nested suffixes", () => {
    const existing = new Set(["c1", "c1#cont-1", "c1#cont-1-2"])
    expect(resolveUniqueContinuationCallId("fresh", 1, existing)).toBe("fresh")
    expect(resolveUniqueContinuationCallId("c1", 0, existing)).toBe("c1#cont-1-3")
    expect(resolveUniqueContinuationCallId("c1", 2, existing)).toBe("c1#cont-2")
  })

  it("handles missing step, non-pending status, pre-aborted signal, double execution, tool error and mid-run abort", async () => {
    const registry = new ToolRegistry()
    const abortDuringExec = new AbortController()
    registry.register(makeConfirmTool("write_chapter"))
    registry.register(
      makeConfirmTool("failing_tool", async () => {
        throw new Error("disk full")
      }),
    )
    registry.register(
      makeConfirmTool("aborting_tool", async () => {
        abortDuringExec.abort()
        throw new Error("aborted mid-flight")
      }),
    )

    const emitted: MainControlStep[] = []
    const steps: MainControlStep[] = [
      makeStep("s_done", "write_chapter", "done"),
      makeStep("s_preabort", "write_chapter", "approval_required"),
      makeStep("s_once", "write_chapter", "approval_required"),
      makeStep("s_fail", "failing_tool", "approval_required"),
      makeStep("s_midabort", "aborting_tool", "approval_required"),
    ]
    const drafts: MainControlDraft[] = []

    const controller = createMainControlConfirmController({
      registry,
      steps,
      drafts,
      now: () => 500,
      onStep: (s) => emitted.push(s),
      extractDrafts: () => [{ id: "d-1", chapterName: "第一章", words: 120 }],
    })

    // Missing callId
    const missingRes = await controller.approveToolCall("not-exist")
    expect(missingRes.ok).toBe(false)
    expect(missingRes.error).toContain("未找到待确认步骤")

    // Already done
    const notPendingRes = await controller.approveToolCall("s_done")
    expect(notPendingRes.ok).toBe(false)
    expect(notPendingRes.error).toContain("无法重复确认")

    // Pre-aborted signal
    const preAborted = new AbortController()
    preAborted.abort()
    const preAbortRes = await controller.approveToolCall("s_preabort", preAborted.signal)
    expect(preAbortRes.ok).toBe(false)
    expect(preAbortRes.step?.status).toBe("cancelled")

    // First valid approval populates drafts (deduplicating on second extract)
    controller.registerPendingCall({
      id: "s_once",
      name: "write_chapter",
      arguments: { chapter: 1 },
    })
    const firstApprove = await controller.approveToolCall("s_once")
    expect(firstApprove.ok).toBe(true)
    expect(firstApprove.drafts).toHaveLength(1)

    // Syncing a new approval_required step with the SAME already-approved callId hits !executed branch
    steps.push(makeStep("s_once", "write_chapter", "approval_required"))
    // Move first done entry out so find() finds the newly appended approval_required step
    steps.shift()
    const idxFirstDone = steps.findIndex((s) => s.callId === "s_once")
    steps.splice(idxFirstDone, 1)
    controller.syncStepsAndDrafts(steps, drafts)
    const dupRes = await controller.approveToolCall("s_once")
    expect(dupRes.ok).toBe(false)
    expect(dupRes.error).toContain("已确认")

    // Failing tool sets step error
    const failRes = await controller.approveToolCall("s_fail")
    expect(failRes.ok).toBe(false)
    expect(failRes.step?.status).toBe("error")
    expect(failRes.error).toContain("disk full")

    // Mid-execute signal abort marks cancelled
    const midAbortRes = await controller.approveToolCall("s_midabort", abortDuringExec.signal)
    expect(midAbortRes.ok).toBe(false)
    expect(midAbortRes.step?.status).toBe("cancelled")
    expect(emitted.length).toBeGreaterThan(0)
  })

  it("handles continuation errors, non-Error throws, new approval_required continuation steps, reject and cancelPendingSteps", async () => {
    const registry = new ToolRegistry()
    registry.register(
      makeConfirmTool("delegate_antigravity_subagent", async () => '{"ok":true}'),
    )
    registry.register(makeConfirmTool("write_outline_node", async () => "outline updated"))

    const steps: MainControlStep[] = [
      makeStep("sub_ok", "delegate_antigravity_subagent", "approval_required"),
      makeStep("sub_throw", "delegate_antigravity_subagent", "approval_required"),
      makeStep("sub_throw_str", "delegate_antigravity_subagent", "approval_required"),
      makeStep("step_running", "write_outline_node", "running", { error: "已有错误" }),
      makeStep("step_done", "write_outline_node", "done"),
    ]
    const drafts: MainControlDraft[] = [{ id: "d-existing", chapterName: "第一章" }]

    const onContinue = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        finalText: "  续推汇总完成  ",
        roundsUsed: 2,
        error: "轻微警告",
        activities: [
          {
            id: "a1",
            stageId: "cont",
            kind: "analysis",
            title: "续推",
            content: "完成",
            timestamp: 200,
          },
        ],
        drafts: [
          { id: "d-existing", chapterName: "第一章" },
          { id: "d-cont", chapterName: "第二章" },
        ],
        steps: [
          makeStep("sub_ok", "read_chapter", "done", { result: "read ok" }),
          makeStep("cont_pending", "write_outline_node", "approval_required"),
        ],
      })
      .mockRejectedValueOnce(new Error("continuation boom"))
      .mockRejectedValueOnce("string continuation crash")

    const controller = createMainControlConfirmController({
      registry,
      steps,
      drafts,
      now: () => 999,
      extractDrafts: () => [],
      continueAfterApproval: true,
      maxPostApprovalContinuations: 5,
      onContinueAfterApproval: onContinue,
    })

    const contOk = await controller.approveToolCall("sub_ok")
    expect(contOk.ok).toBe(true)
    expect(contOk.continuationFinalText).toBe("续推汇总完成")
    expect(contOk.continuationRoundsUsed).toBe(2)
    expect(contOk.continuationError).toBe("轻微警告")
    expect(contOk.drafts.map((d) => d.id)).toEqual(["d-existing", "d-cont"])
    expect(contOk.continuationSteps?.some((s) => s.callId === "sub_ok#cont-1")).toBe(true)

    // The newly queued approval_required continuation step can now be rejected or approved
    expect(controller.rejectToolCall("missing-id")).toBe(false)
    expect(controller.rejectToolCall("step_done")).toBe(false)
    expect(controller.rejectToolCall("cont_pending", "人工驳回续推写操作")).toBe(true)
    expect(controller.rejectToolCall("cont_pending")).toBe(false)

    // Non-blocking continuation Error throw & non-Error throw
    const contErrObj = await controller.approveToolCall("sub_throw")
    expect(contErrObj.ok).toBe(true)
    expect(contErrObj.continuationError).toBe("continuation boom")

    const contErrStr = await controller.approveToolCall("sub_throw_str")
    expect(contErrStr.ok).toBe(true)
    expect(contErrStr.continuationError).toBe("string continuation crash")

    // cancelPendingSteps cancels running/approval_required while keeping done untouched and preserving existing error
    const finalSteps = controller.cancelPendingSteps("会话中止")
    expect(finalSteps.find((s) => s.callId === "step_running")?.status).toBe("cancelled")
    expect(finalSteps.find((s) => s.callId === "step_running")?.error).toBe("已有错误")
    expect(finalSteps.find((s) => s.callId === "step_done")?.status).toBe("done")
  })
})
