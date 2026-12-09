import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/stores/wiki-store"
import { SalvageGateError, type StreamCallbacks } from "@/lib/llm-client"

const mocks = vi.hoisted(() => ({
  streamChat: vi.fn(),
  outputLanguage: "zh-CN",
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
    streamChat: (...args: unknown[]) => mocks.streamChat(...args),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: {
      getState: () => ({ outputLanguage: mocks.outputLanguage }),
    },
  }
})

import { extractSnapshotWithLLM, parseSnapshotJsonWithRepair } from "./chapter-ingest-extraction"

const testLlmConfig: LlmConfig = {
  provider: "openai",
  apiKey: "sk-test",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 65536,
  reasoning: { mode: "auto" },
}

describe("chapter-ingest-extraction — extractSnapshotWithLLM", () => {
  beforeEach(() => {
    mocks.streamChat.mockReset()
    mocks.outputLanguage = "zh-CN"
  })

  it("向 streamChat 传递 utilityRole: 'extract' 与 jsonSchema，并规范化有效 JSON 快照", async () => {
    mocks.streamChat.mockImplementation(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken(JSON.stringify({
        chapterId: "chapter-3",
        chapterNumber: 3,
        summary: "雨夜潜入旧仓",
        characters: ["林晚"],
        locations: ["旧仓"],
      }))
      callbacks.onDone()
    })

    const snap = await extractSnapshotWithLLM(3, "林晚推开旧仓铁门。", testLlmConfig)

    expect(snap).not.toBeNull()
    expect(snap?.chapterId).toBe("chapter-3")
    expect(snap?.chapterNumber).toBe(3)
    expect(snap?.summary).toBe("雨夜潜入旧仓")
    expect(snap?.characters).toEqual(["林晚"])
    const overrides = mocks.streamChat.mock.calls[0]?.[4] as { utilityRole?: string; jsonSchema?: Record<string, unknown> }
    expect(overrides?.utilityRole).toBe("extract")
    expect(overrides?.jsonSchema?.type).toBe("object")
  })

  it("严格 JSON 一致性门控对截断与需修补尾逗号产物 fail-closed 返回 null", async () => {
    // 1. 未闭合截断 JSON → 无平衡对象 → 返回 null
    mocks.streamChat.mockImplementationOnce(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken('{"chapterId":"chapter-3","chapterNumber":3,"summary":"截断')
      callbacks.onDone()
    })
    await expect(extractSnapshotWithLLM(3, "正文", testLlmConfig)).resolves.toBeNull()

    // 2. 带尾逗号触发 salvageTruncatedJson(salvaged=true) → consistency 严格拒绝并返回 null
    mocks.streamChat.mockImplementationOnce(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken('{"chapterId":"chapter-3","chapterNumber":3,"summary":"ok","characters":["林晚",],}')
      callbacks.onDone()
    })
    await expect(extractSnapshotWithLLM(3, "正文", testLlmConfig)).resolves.toBeNull()
  })

  it("保留对单引号脏 JSON 的 jsonrepair 容错修复契约", async () => {
    mocks.streamChat.mockImplementationOnce(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken("{'chapterId':'chapter-3','chapterNumber':3,'summary':'单引号修复','characters':['林晚',],}")
      callbacks.onDone()
    })

    const snap = await extractSnapshotWithLLM(3, "正文", testLlmConfig)
    expect(snap).not.toBeNull()
    expect(snap?.summary).toBe("单引号修复")
    expect(snap?.characters).toEqual(["林晚"])
  })

  it("对内层结构括号不配平的受损 JSON 严格抛出 SalvageGateError 并 fail-closed 返回 null", async () => {
    const unbalancedDoubleQuoted = '{"chapterId":"chapter-3","summary":"ok","characters":["林晚"}'
    const unbalancedSingleQuoted = "{'chapterId':'chapter-3','summary':'ok','characters':['林晚'}"

    expect(() => parseSnapshotJsonWithRepair(unbalancedDoubleQuoted)).toThrow(SalvageGateError)
    expect(() => parseSnapshotJsonWithRepair(unbalancedSingleQuoted)).toThrow(SalvageGateError)

    mocks.streamChat.mockImplementationOnce(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken(unbalancedDoubleQuoted)
      callbacks.onDone()
    })
    await expect(extractSnapshotWithLLM(3, "正文", testLlmConfig)).resolves.toBeNull()
  })

  it("流传输错误原样上抛而不降级为 null", async () => {
    mocks.streamChat.mockImplementationOnce(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onError(new Error("upstream socket closed"))
    })

    await expect(extractSnapshotWithLLM(3, "正文", testLlmConfig)).rejects.toThrow("upstream socket closed")
  })

  it("AUD-M06-core: 单引号脏候选经 jsonrepair 仍不满足快照契约时触发 SyntaxError 分支并 fail-closed 返回 null", async () => {
    mocks.streamChat.mockImplementationOnce(async (_cfg: unknown, _msgs: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken("{'summary': 123, 'unrelated': 'only'}")
      callbacks.onDone()
    })

    await expect(extractSnapshotWithLLM(3, "正文", testLlmConfig)).resolves.toBeNull()
  })
})
