// @vitest-environment jsdom
// Copyright (c) 2026 Niko Buddy Contributors. MIT License.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"

const clientMocks = vi.hoisted(() => ({
  setAntigravityAcpConfigOption: vi.fn(),
}))

vi.mock("@/lib/antigravity-acp-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/antigravity-acp-client")>()
  return {
    ...actual,
    setAntigravityAcpConfigOption: clientMocks.setAntigravityAcpConfigOption,
  }
})

import { loadPersistedAcpSlotModelPrefs } from "@/stores/antigravity-acp-session-persistence"
import {
  persistSlotConfigChangePref,
  reapplyPersistedSlotModelPrefs,
} from "./antigravity-acp-slot-pref-helpers"

const SLOT_MODEL_PREFS_STORAGE_KEY = "niko-buddy:acp-slot-model-prefs:v1"

describe("antigravity-acp-slot-pref-helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    localStorage.clear()
    clientMocks.setAntigravityAcpConfigOption.mockResolvedValue({})
  })

  it("识别 model 与 effort 配置项并忽略无关配置", () => {
    const setSlotModelPref = vi.fn()
    persistSlotConfigChangePref({
      workspacePath: "C:/books/parse",
      slot: "writer",
      configId: "model",
      value: "gemini-2.5-pro",
      setSlotModelPref,
    })
    persistSlotConfigChangePref({
      workspacePath: "C:/books/parse",
      slot: "writer",
      configId: "thinking_effort",
      value: "XHigh",
      setSlotModelPref,
    })
    persistSlotConfigChangePref({
      workspacePath: "C:/books/parse",
      slot: "writer",
      configId: "effort",
      value: "ultra",
      setSlotModelPref,
    })
    persistSlotConfigChangePref({
      workspacePath: "C:/books/parse",
      slot: "writer",
      configId: "mode",
      value: "agent",
      setSlotModelPref,
    })
    expect(setSlotModelPref).toHaveBeenCalledTimes(2)
    expect(setSlotModelPref).toHaveBeenNthCalledWith(1, "writer", { model: "gemini-2.5-pro" })
    expect(setSlotModelPref).toHaveBeenNthCalledWith(2, "writer", { effort: "xhigh" })
  })

  it("持久化槽位偏好并同步更新内存回调", () => {
    const setSlotModelPref = vi.fn()
    persistSlotConfigChangePref({
      workspacePath: "C:/books/demo",
      slot: "reviewer",
      configId: "model",
      value: "gemini-helium-high",
      setSlotModelPref,
    })
    persistSlotConfigChangePref({
      workspacePath: "C:/books/demo",
      slot: "reviewer",
      configId: "reasoning_effort",
      value: "high",
      setSlotModelPref,
    })
    expect(setSlotModelPref).toHaveBeenCalledTimes(2)
    const prefs = loadPersistedAcpSlotModelPrefs("C:/books/demo")
    expect(prefs.reviewer).toMatchObject({
      slot: "reviewer",
      model: "gemini-helium-high",
      effort: "high",
    })
    expect(localStorage.getItem(SLOT_MODEL_PREFS_STORAGE_KEY)).not.toBeNull()
  })

  it("回放持久化偏好时自动应用可用项并静默跳过不支持项与失败项", async () => {
    const setConfigOptions = vi.fn()
    const res = await reapplyPersistedSlotModelPrefs({
      sessionId: "sid-rev",
      slot: "reviewer",
      slotArg: "reviewer",
      configOptions: [
        {
          id: "model",
          name: "Model",
          currentValue: "old-model",
          options: [
            { value: "old-model", name: "Old" },
            { value: "gemini-helium-high", name: "Helium High" },
          ],
        },
        {
          id: "effort",
          name: "Effort",
          currentValue: "low",
          options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }],
        },
      ],
      preferredModel: "gemini-helium-high",
      preferredEffort: "high",
      setConfigOptions,
    })
    expect(res).toEqual({ applied: ["model", "effort"], skipped: [] })
    expect(clientMocks.setAntigravityAcpConfigOption).toHaveBeenCalledTimes(2)

    clientMocks.setAntigravityAcpConfigOption.mockRejectedValueOnce(new Error("unsupported"))
    const partial = await reapplyPersistedSlotModelPrefs({
      sessionId: "sid-rev",
      slot: "reviewer",
      configOptions: [
        {
          id: "model",
          name: "Model",
          currentValue: "old",
          options: [{ value: "missing-no", name: "No" }],
        },
        {
          id: "effort",
          name: "Effort",
          currentValue: "low",
          options: [{ value: "high", name: "High" }],
        },
      ],
      preferredModel: "unavailable-model",
      preferredEffort: "high",
      setConfigOptions,
    })
    expect(partial.applied).toEqual([])
    expect(partial.skipped).toEqual(["model", "effort"])
  })

  it("覆盖空键/空值/空工作区跳过、自由输入选项、大小写匹配、同值跳过及 setConfigOptions 回调", async () => {
    const setSlotModelPref = vi.fn()
    persistSlotConfigChangePref({
      workspacePath: "   ",
      slot: "architect",
      configId: "model",
      value: "gemini-pro",
      setSlotModelPref,
    })
    persistSlotConfigChangePref({
      workspacePath: "C:/books/skip",
      slot: "architect",
      configId: "  ",
      value: "gemini-pro",
      setSlotModelPref,
    })
    persistSlotConfigChangePref({
      workspacePath: "C:/books/skip",
      slot: "architect",
      configId: "model",
      value: "   ",
      setSlotModelPref,
    })
    expect(setSlotModelPref).toHaveBeenCalledTimes(1)
    expect(loadPersistedAcpSlotModelPrefs("C:/books/skip")).toEqual({})

    const emptyPrefs = await reapplyPersistedSlotModelPrefs({
      sessionId: "sid-empty",
      slot: "writer",
      configOptions: [],
      preferredModel: null,
      preferredEffort: null,
      setConfigOptions: vi.fn(),
    })
    expect(emptyPrefs).toEqual({ applied: [], skipped: [] })

    const setConfigOptions = vi.fn()
    const options = [
      { id: "model", name: "Model", currentValue: "old", options: [] },
      {
        id: "effort",
        name: "Effort",
        currentValue: "low",
        options: [{ value: "high", name: "High" }],
      },
    ]
    const appliedFreeform = await reapplyPersistedSlotModelPrefs({
      sessionId: "sid-ff",
      slot: "writer",
      configOptions: options,
      preferredModel: "custom-model",
      preferredEffort: "HIGH" as never,
      setConfigOptions,
    })
    expect(appliedFreeform).toEqual({ applied: ["model", "effort"], skipped: [] })
    const updater = setConfigOptions.mock.calls[0]![0] as (prev: typeof options) => typeof options
    const updated = updater([
      { id: "model", name: "Model", currentValue: "old", options: [] },
      { id: "other", name: "Other", currentValue: "stay", options: [] },
    ])
    expect(updated[0]?.currentValue).toBe("custom-model")
    expect(updated[1]?.currentValue).toBe("stay")

    clientMocks.setAntigravityAcpConfigOption.mockClear()
    const unchanged = await reapplyPersistedSlotModelPrefs({
      sessionId: "sid-same",
      slot: "writer",
      configOptions: [{ id: "model", name: "Model", currentValue: "same", options: [{ value: "same", name: "Same" }] }],
      preferredModel: "same",
      preferredEffort: null,
      setConfigOptions: vi.fn(),
    })
    expect(unchanged).toEqual({ applied: [], skipped: [] })
    expect(clientMocks.setAntigravityAcpConfigOption).not.toHaveBeenCalled()
  })
})
