// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { LlmConfig } from "@/types/app-config"
import type { StreamCallbacks } from "@/lib/llm-client"

const streamChatManagedMock = vi.fn()

vi.mock("@/lib/llm-stream", () => ({
  streamChatManaged: (...args: unknown[]) => streamChatManagedMock(...args),
}))

import { extractSnapshotWithLLM } from "./chapter-ingest-extraction"
import { MAP_REDUCE_CHAR_THRESHOLD } from "./chapter-ingest-mapreduce"

const baseLlmConfig: LlmConfig = {
  provider: "openai",
  apiKey: "test-key",
  model: "gpt-4o",
  ollamaUrl: "",
  customEndpoint: "",
  maxContextSize: 128_000,
}

function makeChunkJson(idx: number): string {
  return JSON.stringify({
    chapterId: "chapter-12",
    chapterNumber: 12,
    summary: `分片${idx}剧情摘要`,
    characters: idx === 0 ? ["阿渊"] : ["林渊", "苏晴"],
    characterAliases: idx === 0 ? {} : { 林渊: ["阿渊"] },
    locations: ["古殿"],
    organizations: ["青云宗"],
    items: ["青铜钥匙"],
    events: [`事件${idx}`],
    characterStateChanges: [],
    relationshipChanges: [],
    knowledgeChanges: [],
    foreshadowingChanges: [],
    newCanonFacts: [`事实${idx}`],
    beliefFacts: [],
    hypothesisFacts: [],
    timelineEvents: [],
    conflicts: [],
    endingHook: idx === 0 ? "前段钩子" : "终段悬念",
    graphNodes: ["林渊", "古殿"],
    graphEdges: ["林渊->位于->古殿"],
  })
}

describe("extractSnapshotWithLLM Map-Reduce 集成 (W1-7)", () => {
  beforeEach(() => {
    streamChatManagedMock.mockReset()
  })

  it("短章（<= 12,000 字符）走零额外调用快路径", async () => {
    streamChatManagedMock.mockImplementationOnce(async (_cfg, _msgs, cb: StreamCallbacks) => {
      cb.onToken(makeChunkJson(0))
      cb.onFinishReason?.("stop")
      cb.onDone()
    })

    const snap = await extractSnapshotWithLLM(12, "短章正文内容。", baseLlmConfig)
    expect(streamChatManagedMock).toHaveBeenCalledTimes(1)
    expect(snap?.chapterNumber).toBe(12)
    expect(snap?.events).toEqual(["事件0"])
  })

  it("3 万字超长章触发多片 Map-Reduce 并确定性归并别名与事实", async () => {
    let callIdx = 0
    streamChatManagedMock.mockImplementation(async (_cfg, _msgs, cb: StreamCallbacks) => {
      const idx = callIdx
      callIdx += 1
      cb.onToken(makeChunkJson(idx))
      cb.onFinishReason?.("stop")
      cb.onDone()
    })

    const longBody = Array.from({ length: 65 }, (_, i) => `第${i + 1}段：${"林渊沿着青石阶梯走入古殿深处。".repeat(35)}`).join("\n\n")
    expect(longBody.length).toBeGreaterThan(MAP_REDUCE_CHAR_THRESHOLD * 2)

    const snap = await extractSnapshotWithLLM(12, longBody, baseLlmConfig)
    expect(streamChatManagedMock.mock.calls.length).toBeGreaterThanOrEqual(4)
    expect(snap).not.toBeNull()
    expect(snap!.characters).toContain("林渊")
    expect(snap!.characters).not.toContain("阿渊")
    expect(snap!.characterAliases?.["林渊"]).toContain("阿渊")
    expect(snap!.events.length).toBeGreaterThanOrEqual(4)
    expect(snap!.endingHook).toBe("终段悬念")
  })

  it("分片返回 finish_reason=length 截断时显式拒绝并抛 EXTRACTION_TRUNCATED", async () => {
    streamChatManagedMock.mockImplementation(async (_cfg, _msgs, cb: StreamCallbacks) => {
      cb.onToken('{"chapterId":"chapter-12","summary":"半截')
      cb.onFinishReason?.("length")
      cb.onDone()
    })

    const longBody = Array.from({ length: 40 }, (_, i) => `第${i + 1}段：${"长正文内容。".repeat(70)}`).join("\n\n")
    await expect(extractSnapshotWithLLM(12, longBody, baseLlmConfig)).rejects.toThrow("EXTRACTION_TRUNCATED")
  })

  it("短章截断同样抛 EXTRACTION_TRUNCATED，超长章全部分片无有效快照时返回 null", async () => {
    streamChatManagedMock.mockImplementationOnce(async (_cfg, _msgs, cb: StreamCallbacks) => {
      cb.onToken("{broken")
      cb.onFinishReason?.("max_tokens")
      cb.onDone()
    })
    await expect(extractSnapshotWithLLM(12, "短章正文", baseLlmConfig)).rejects.toThrow("EXTRACTION_TRUNCATED")

    streamChatManagedMock.mockReset()
    streamChatManagedMock.mockImplementation(async (_cfg, _msgs, cb: StreamCallbacks) => {
      cb.onToken("非 JSON 响应文本")
      cb.onFinishReason?.("stop")
      cb.onDone()
    })
    const longBody = Array.from({ length: 40 }, (_, i) => `第${i + 1}段：${"长正文内容。".repeat(70)}`).join("\n\n")
    const res = await extractSnapshotWithLLM(12, longBody, baseLlmConfig)
    expect(res).toBeNull()
  })
})
