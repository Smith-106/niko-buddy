// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { OutlineModel } from "./outline-model"
import type { OutlineIoContractValidationResult } from "./outline-io-contract"

const { validateIoMock } = vi.hoisted(() => ({
  validateIoMock: vi.fn<() => OutlineIoContractValidationResult | null>(() => null),
}))

vi.mock("./outline-io-contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./outline-io-contract")>()
  return {
    ...actual,
    validateOutlineIoContractTree: (model: OutlineModel) => {
      const override = validateIoMock()
      return override ?? actual.validateOutlineIoContractTree(model)
    },
  }
})

import {
  buildBoundedSubAgentMergePayload,
  resumeOutlineMultiAgentWorkflow,
  runOutlineMultiAgentWorkflow,
  validateOrchestratedOutlineIoContract,
  type OutlineSubAgentPlan,
  type OutlineSubAgentResult,
} from "./outline-multi-agent-orchestrator"

function makeResult(agentId: string, overrides: Partial<OutlineSubAgentResult> = {}): OutlineSubAgentResult {
  return {
    agentId,
    agentName: `Agent-${agentId}`,
    stage: "outline",
    summary: `摘要-${agentId}`,
    confidence: 0.9,
    usedSkills: [],
    constraints: [],
    risks: [],
    questions: [],
    writebackItems: [],
    contentMarkdown: `内容-${agentId}`,
    ...overrides,
  }
}

beforeEach(() => {
  validateIoMock.mockReset()
  validateIoMock.mockReturnValue(null)
})

describe("outline-multi-agent-orchestrator w30 coverage branches", () => {
  it("validateOrchestratedOutlineIoContract 在无 model 与无 mergedText 时返回 undefined", () => {
    expect(validateOrchestratedOutlineIoContract({})).toBeUndefined()
  })

  it("buildBoundedSubAgentMergePayload 覆盖 writebackItems 缺 name/type/targetFolder 的回退格式", () => {
    const payload = buildBoundedSubAgentMergePayload([
      makeResult("wb", {
        writebackItems: [
          { name: "", type: "world", targetFolder: "", content: "世界观正文" } as unknown as OutlineSubAgentResult["writebackItems"][number],
          { name: "", type: "", targetFolder: "", content: "无名写回正文" } as unknown as OutlineSubAgentResult["writebackItems"][number],
        ],
      }),
    ])
    expect(payload).toContain("### world")
    expect(payload).toContain("类型：world")
    expect(payload).toContain("### 未命名写回")
    expect(payload).not.toContain("目标：")
  })

  it("runOutlineMultiAgentWorkflow 覆盖依赖标题回退 id（成功与失败依赖）及非严格 ioContractValidation 返回", async () => {
    const depOk: OutlineSubAgentPlan = {
      id: "dep-ok-id",
      name: "",
      dimension: "",
      kind: "outline",
      skillNames: [],
      taskPrompt: "p1",
      dependencies: [],
      writeToolsEnabled: false,
    }
    const depFail: OutlineSubAgentPlan = {
      id: "dep-fail-id",
      name: "",
      dimension: "",
      kind: "setting",
      skillNames: [],
      taskPrompt: "p2",
      dependencies: [],
      writeToolsEnabled: false,
    }
    const downstream: OutlineSubAgentPlan = {
      id: "down-id",
      name: "下游",
      kind: "character",
      skillNames: [],
      taskPrompt: "主任务",
      dependencies: ["dep-ok-id", "dep-fail-id"],
      writeToolsEnabled: false,
    }

    const okValidation: OutlineIoContractValidationResult = {
      ok: true,
      summary: "通过",
      issues: [],
    } as unknown as OutlineIoContractValidationResult
    validateIoMock.mockReturnValueOnce(okValidation)

    const seenPrompts: Record<string, string> = {}
    const res = await runOutlineMultiAgentWorkflow({
      plan: [depOk, depFail, downstream],
      outlineModel: {} as unknown as OutlineModel,
      runSubAgent: async (task) => {
        seenPrompts[task.id] = task.taskPrompt
        if (task.id === "dep-fail-id") throw new Error("上游失败")
        return JSON.stringify(makeResult(task.id))
      },
      runSingleAgentFallback: async () => "fallback",
      mergeResults: async () => "merged-outline",
    })

    expect(res.mode).toBe("multi-agent")
    expect(res.ioContractValidation).toEqual(okValidation)
    expect(seenPrompts["down-id"]).toContain("### dep-ok-id")
    expect(seenPrompts["down-id"]).toContain("- dep-fail-id：上游失败")
  })

  it("resumeOutlineMultiAgentWorkflow 覆盖 ioContractValidation 严格阻断与非严格透传", async () => {
    const plan: OutlineSubAgentPlan[] = [
      {
        id: "a1",
        name: "A1",
        kind: "outline",
        skillNames: [],
        taskPrompt: "t1",
        dependencies: [],
        writeToolsEnabled: false,
      },
      {
        id: "a2",
        name: "A2",
        kind: "setting",
        skillNames: [],
        taskPrompt: "t2",
        dependencies: [],
        writeToolsEnabled: false,
      },
    ]

    const failedValidation: OutlineIoContractValidationResult = {
      ok: false,
      summary: "缺少出口合同",
      issues: [{ message: "卷1出口缺失" }],
    } as unknown as OutlineIoContractValidationResult

    // 1) strictIoContractGate = true -> single-agent-fallback
    validateIoMock.mockReturnValueOnce(failedValidation)
    const blocked = await resumeOutlineMultiAgentWorkflow({
      plan,
      completedResults: [makeResult("a1")],
      failedAgentIds: ["a2"],
      outlineModel: {} as unknown as OutlineModel,
      strictIoContractGate: true,
      runSubAgent: async (task) => JSON.stringify(makeResult(task.id)),
      mergeResults: async () => "merged",
    })
    expect(blocked.mode).toBe("single-agent-fallback")
    expect(blocked.fallbackReason).toContain("缺少出口合同")
    expect(blocked.failureDetails).toContain("卷1出口缺失")
    expect(blocked.ioContractValidation).toEqual(failedValidation)

    // 2) strictIoContractGate = false -> multi-agent 并透传 ioContractValidation
    validateIoMock.mockReturnValueOnce(failedValidation)
    const passed = await resumeOutlineMultiAgentWorkflow({
      plan,
      completedResults: [makeResult("a1")],
      failedAgentIds: ["a2"],
      outlineModel: {} as unknown as OutlineModel,
      strictIoContractGate: false,
      runSubAgent: async (task) => JSON.stringify(makeResult(task.id)),
      mergeResults: async () => "merged-ok",
    })
    expect(passed.mode).toBe("multi-agent")
    expect(passed.finalText).toBe("merged-ok")
    expect(passed.ioContractValidation).toEqual(failedValidation)
  })
})
