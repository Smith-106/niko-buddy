import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  deleteStyleExemplarViaRust,
  loadStyleExemplarsViaRust,
  markStyleExemplarViaRust,
  type MarkStyleExemplarInput,
} from "./exemplar"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  transformCallback: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  transformCallback: mocks.transformCallback,
}))

const MARK: MarkStyleExemplarInput = {
  chapterId: "ch-1",
  text: "示例文本",
  markType: "style",
  note: "note",
}

const RECORDS = [
  {
    exemplarId: "e1",
    chapterId: "ch-1",
    text: "示例文本",
    markType: "style",
    note: "note",
    createdAt: "2026-07-21T00:00:00.000Z",
  },
]

describe("exemplar command wrappers", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.invoke.mockResolvedValue(undefined)
  })

  it("markStyleExemplarViaRust 透传 projectPath 与 mark 负载", async () => {
    await expect(markStyleExemplarViaRust("/p", MARK)).resolves.toBeUndefined()
    expect(mocks.invoke).toHaveBeenCalledWith("mark_style_exemplar", { projectPath: "/p", mark: MARK })
  })

  it("loadStyleExemplarsViaRust 返回 exemplar 记录数组", async () => {
    mocks.invoke.mockResolvedValue(RECORDS)
    await expect(loadStyleExemplarsViaRust("/p")).resolves.toEqual(RECORDS)
    expect(mocks.invoke).toHaveBeenCalledWith("load_style_exemplars", { projectPath: "/p" })
  })

  it("loadStyleExemplarsViaRust 缺失文件时优雅降级为 []", async () => {
    mocks.invoke.mockResolvedValue([])
    await expect(loadStyleExemplarsViaRust("/p")).resolves.toEqual([])
  })

  it("loadStyleExemplarsViaRust 对未知 markType 降级为 style 且省略空 note", async () => {
    mocks.invoke.mockResolvedValue([
      {
        exemplarId: "e2",
        chapterId: "ch-2",
        text: "无备注样本",
        markType: "unknown-kind",
        note: null,
        createdAt: "2026-07-21T00:00:00.000Z",
      },
    ])
    await expect(loadStyleExemplarsViaRust("/p")).resolves.toEqual([
      {
        exemplarId: "e2",
        chapterId: "ch-2",
        text: "无备注样本",
        markType: "style",
        createdAt: "2026-07-21T00:00:00.000Z",
      },
    ])
  })

  it("invoke 拒绝时异常原样传播", async () => {
    const err = new Error("invoke failed")
    mocks.invoke.mockRejectedValue(err)
    await expect(markStyleExemplarViaRust("/p", MARK)).rejects.toBe(err)
    await expect(loadStyleExemplarsViaRust("/p")).rejects.toBe(err)
  })
})

describe("deleteStyleExemplarViaRust", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.invoke.mockResolvedValue(undefined)
  })

  it("按 projectPath + exemplarId 透传给 Rust delete_style_exemplar", async () => {
    await expect(deleteStyleExemplarViaRust("/p", "ex-7")).resolves.toBeUndefined()
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).toHaveBeenCalledWith("delete_style_exemplar", {
      projectPath: "/p",
      exemplarId: "ex-7",
    })
  })

  it("Rust 侧失败原样传播（不吞错）", async () => {
    const err = new Error("exemplar not found")
    mocks.invoke.mockRejectedValue(err)
    await expect(deleteStyleExemplarViaRust("/p", "missing")).rejects.toBe(err)
  })
})

describe("6-MarkType alignment", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.invoke.mockResolvedValue(undefined)
  })

  it("支持 thrill / pull / consistency 三类扩展标定透传", async () => {
    const extraTypes = ["thrill", "pull", "consistency"] as const
    for (const markType of extraTypes) {
      const payload: MarkStyleExemplarInput = {
        chapterId: "ch-9",
        text: `样本-${markType}`,
        markType,
      }
      await expect(markStyleExemplarViaRust("/p", payload)).resolves.toBeUndefined()
      expect(mocks.invoke).toHaveBeenCalledWith("mark_style_exemplar", {
        projectPath: "/p",
        mark: payload,
      })
    }
  })
})
