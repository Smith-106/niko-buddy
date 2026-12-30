import { beforeEach, describe, expect, it, vi } from "vitest"
import type { StreamCallbacks } from "@/lib/llm-client"
import { logger } from "@/lib/utils"
import type { ContextPack } from "../context/context-engine"
import type { NovelConfig } from "@/stores/wiki-store"
import type { NovelSessionStatus, NovelSessionStatusMutator } from "../novel-session-status"
import { emptyDecisionGates } from "./deep-chapter-decision-gates"

/**
 * EPIC-002 / ADR-30 / TASK-011: scene-breakdown spec.
 *
 * Covers:
 * - runSceneBreakdown AbortSignal cascade (PAT-DC3): pre-aborted signal throws
 *   before streamChat is called.
 * - runSceneBreakdown partial-preserve (spec S-444k): transport-inactivity error
 *   with partial streamed content returns { scenes, partial: true, partialReason }
 *   via typed signal (return field), NOT a display callback.
 * - runSceneBreakdown catch sanitization (PAT-DC1): thrown error is generic
 *   ("scene breakdown failed" / "用户已取消生成"), no raw provider detail.
 * - persistSceneBreakdownDraft: uses buildNextStatus + persistCheckpointBase
 *   (ADR-31 factory, NOT manual `const next: Status = {...}` block); writes
 *   .novel/chapters/{n}/scenes.pending.json (Draft-first pending, ADR-08).
 * - acceptSceneBreakdown: promotes pending → formal .novel/chapters/{n}/scenes.json
 *   (Draft-first pending→ready→accept, ADR-08).
 * - deleteChapterScenes: cascade-delete co-located chapters/{n}/ scene artifacts.
 */

const llmConfig = {
  provider: "custom" as const,
  apiKey: "test-key",
  model: "test-scene-model",
  ollamaUrl: "",
  customEndpoint: "https://example.test/v1",
  maxContextSize: 120000,
  reasoning: { mode: "high" as const },
}

const contextPack: ContextPack = {
  task: "生成第3章",
  chapterGoal: "第3章目标：主角进入雨夜旧屋，发现第一条线索。",
  outline: "第3章：雨夜旧屋，发现线索，结尾留下危险钩子。",
  recentSummaries: ["第1章：主角收到匿名信。", "第2章：主角抵达旧城区。"],
  previousChapterEnding: "门缝里传来金属拖拽声。",
  characterStates: "主角谨慎，但急于确认真相。",
  soulDoc: "项目灵魂：悬疑、克制、现实压力。",
  characterAuras: "主角表达克制，不会突然热血喊口号。",
  cognitionStates: "主角不知道旧屋里有什么。",
  foreshadowingStates: "匿名信、旧屋线索未回收。",
  timeline: "雨夜，进入旧屋前后不超过一小时。",
  relatedSettings: "旧屋位于城东老巷尽头。",
  canonRules: "不能提前揭露幕后真凶身份。",
  writingStyle: "短句、悬疑、画面感。",
  searchResults: "相关记忆：匿名信来自第1章。",
  graphSearchResults: "匿名信 -> 旧屋 -> 金属拖拽声。",
  mustDo: "必须承接门缝金属拖拽声并推进线索。",
  mustAvoid: "不能让主角凭空知道屋内情况。",
  nextChapterAdvice: "下一章继续追查旧屋线索。",
  revisionDirectives: "上一轮反馈：避免重复解释。",
} satisfies ContextPack

const mocks = vi.hoisted(() => ({
  streamChatMock: vi.fn(),
  resolveNovelModel: vi.fn((...args: unknown[]) => args[0]),
  readFile: vi.fn(async (_path: string): Promise<string> => ""),
  writeFileAtomic: vi.fn(async (_path: string, _contents: string): Promise<void> => {}),
  createDirectory: vi.fn(async (_path: string): Promise<void> => {}),
  deleteFile: vi.fn(async (_path: string): Promise<void> => {}),
  // updateNovelSessionStatus mock — defaults to passing null (no session)
  // to the mutator unless overridden; realUpdateStatus captures the actual
  // locked implementation for concurrent RMW regression tests.
  updateStatus: vi.fn(
    async (_projectPath: string, mutator: NovelSessionStatusMutator): Promise<NovelSessionStatus | null> =>
      mutator(null),
  ),
  realUpdateStatus: null as null | ((projectPath: string, mutator: NovelSessionStatusMutator) => Promise<NovelSessionStatus | null>),
}))

vi.mock("@/lib/llm-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-client")>()
  return {
    ...actual,
      streamChat: mocks.streamChatMock,
      combineAbortSignals: (...signals: Array<AbortSignal | undefined>) => {
        // Mirror real implementation for test use.
        const active = signals.filter(Boolean) as AbortSignal[]
        if (active.length === 0) return undefined
        if (active.length === 1) return active[0]
        const controller = new AbortController()
        const abort = () => controller.abort()
        for (const s of active) {
          if (s.aborted) { controller.abort(); break }
          s.addEventListener("abort", abort, { once: true })
        }
        return controller.signal
      },
      extractJsonArraySpan: (text: string): string | null => {
        // Mirror real implementation for test use.
        const fenceMatch = text.trim().match(/```(?:json)?\s*([\s\S]*?)```/)
        const cleaned = fenceMatch ? fenceMatch[1].trim() : text.trim()
        const end = cleaned.lastIndexOf("]")
        if (end === -1) return null
        let depth = 0
        for (let i = end; i >= 0; i -= 1) {
          const ch = cleaned[i]
          if (ch === "]") depth += 1
          else if (ch === "[") {
            depth -= 1
            if (depth === 0) return cleaned.slice(i, end + 1)
          }
        }
        const greedy = cleaned.match(/\[[\s\S]*\]/)
        return greedy ? greedy[0] : null
      },
      DEFAULT_LLM_REQUEST_TIMEOUT_MS: 30 * 60 * 1000,
      // Mirror real transport error classifiers (ISS-20260712-MAINT-3: now
      // exported from @/lib/llm-client). Regex byte-for-byte with the host impl
      // so the partial-preserve path in scene-breakdown behaves like production.
      isRequestCancelledError: (error: Error): boolean =>
        /request cancelled|request canceled|aborted|aborterror/i.test(error.message),
      isTransportInactivityError: (error: Error): boolean =>
        /produced no meaningful stream output within \d+ seconds|produced no additional stream output within \d+ seconds|never produced assistant text or StructuredOutput before stalling|kept emitting progress heartbeats/i.test(error.message),
    
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: {
        getState: () => ({
          llmConfig,
          novelConfig: { reviewReasoningEffort: "high" },
        }),
      },
    
  }
})

vi.mock("@/lib/has-usable-llm", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/has-usable-llm")>()
  return {
    ...actual,
      hasUsableLlm: () => true,
    
  }
})

vi.mock("../tools/model-resolver", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../tools/model-resolver")>()
  return {
    ...actual,
    resolveNovelModel: (...args: unknown[]) => mocks.resolveNovelModel(...args),
  }
})

// fs mocks — scene-breakdown + novel-session-status import chain both reach
// writeFileAtomic/createDirectory/readFile/deleteFile (Tauri invoke).
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      readFile: mocks.readFile,
      writeFileAtomic: mocks.writeFileAtomic,
      writeFilesAtomic: vi.fn(async (files: Array<[string, string]>) => {
        for (const [p, c] of files) await mocks.writeFileAtomic(p, c)
      }),
      createDirectory: mocks.createDirectory,
      deleteFile: mocks.deleteFile,
    
  }
})

// ADR-31 + DISC-002 factory persistence: mock updateNovelSessionStatus so unit
// tests inspect mutator calls without hitting Tauri fs, while capturing the real
// locked implementation for concurrency tests. buildNextStatus stays real.
vi.mock("../novel-session-status", async () => {
  const actual = await vi.importActual<typeof import("../novel-session-status")>("../novel-session-status")
  mocks.realUpdateStatus = actual.updateNovelSessionStatus
  return {
    ...actual,
    updateNovelSessionStatus: (
      projectPath: string,
      mutator: NovelSessionStatusMutator,
    ) => mocks.updateStatus(projectPath, mutator),
  }
})

import {
  runSceneBreakdown,
  persistSceneBreakdownDraft,
  acceptSceneBreakdown,
  deleteChapterScenes,
  type Scene,
  type SceneBreakdownResult,
} from "./scene-breakdown"

const streamChatMock = mocks.streamChatMock

/** Construct a well-formed Scene[] JSON string the LLM would emit. */
function sceneArrayJson(scenes: Scene[]): string {
  return JSON.stringify(scenes)
}

function makeScene(id: string, title: string): Scene {
  return {
    sceneId: id,
    sceneTitle: title,
    location: "雨夜旧屋",
    characters: ["主角"],
    goal: "发现线索",
    tension: "门后未知威胁",
    beat: "推进-悬念",
  }
}

function streamTokens(stream: string, callbacks: StreamCallbacks): void {
  // Emit the whole content as one token (tests don't need chunked streaming).
  callbacks.onToken?.(stream)
  callbacks.onDone?.()
}

beforeEach(() => {
  streamChatMock.mockReset()
  mocks.resolveNovelModel.mockReset()
  mocks.resolveNovelModel.mockImplementation((config: unknown) => config)
  mocks.readFile.mockReset()
  mocks.writeFileAtomic.mockReset()
  mocks.createDirectory.mockReset()
  mocks.deleteFile.mockReset()
  mocks.updateStatus.mockReset()
  mocks.readFile.mockResolvedValue("")
  mocks.updateStatus.mockImplementation(async (_projectPath, mutator) => mutator(null))
  mocks.writeFileAtomic.mockResolvedValue(undefined)
  mocks.createDirectory.mockResolvedValue(undefined)
  mocks.deleteFile.mockResolvedValue(undefined)
})

describe("EPIC-002 / ADR-30 / TASK-011: runSceneBreakdown", () => {
  it("parses a well-formed scene array from the LLM stream", async () => {
    const scenes = [makeScene("scene-1", "旧屋门口"), makeScene("scene-2", "屋内搜索")]
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens(sceneArrayJson(scenes), callbacks)
    })

    const result = await runSceneBreakdown("章节蓝图：主角抵达旧屋。", contextPack)

    expect(result.scenes).toHaveLength(2)
    expect(result.scenes[0].sceneId).toBe("scene-1")
    expect(result.scenes[0].characters).toEqual(["主角"])
    expect(result.partial).toBeFalsy()
    expect(result.latencyMs).toBeGreaterThanOrEqual(0)
  })

  it("tolerates a ```json markdown fence wrapper", async () => {
    const scenes = [makeScene("scene-1", "旧屋门口")]
    const wrapped = "```json\n" + sceneArrayJson(scenes) + "\n```"
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens(wrapped, callbacks)
    })

    const result = await runSceneBreakdown("蓝图", contextPack)
    expect(result.scenes).toHaveLength(1)
    expect(result.scenes[0].sceneTitle).toBe("旧屋门口")
  })

  it("returns empty scenes for a non-JSON / empty LLM response (graceful degradation)", async () => {
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens("抱歉，我无法拆解。", callbacks)
    })

    const result = await runSceneBreakdown("蓝图", contextPack)
    expect(result.scenes).toEqual([])
    expect(result.partial).toBeFalsy()
  })

  it("PAT-DC3: a pre-aborted signal throws before calling streamChat", async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(
      runSceneBreakdown("蓝图", contextPack, controller.signal),
    ).rejects.toThrow(/用户已取消生成/)

    expect(streamChatMock).not.toHaveBeenCalled()
  })

  it("PAT-DC3: signal is cascaded to streamChat (4th positional arg)", async () => {
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens(sceneArrayJson([makeScene("scene-1", "t")]), callbacks)
    })
    const controller = new AbortController()

    await runSceneBreakdown("蓝图", contextPack, controller.signal)

    const callArgs = streamChatMock.mock.calls[0]
    // [config, messages, callbacks, signal, requestOverrides]
    const passedSignal = callArgs?.[3]
    expect(passedSignal).toBeTruthy()
    expect(typeof (passedSignal as AbortSignal)?.addEventListener).toBe("function")
  })

  it("PAT-DC1: a streamChat rejection is rethrown as a generic 'scene breakdown failed' (no provider detail)", async () => {
    streamChatMock.mockRejectedValue(new Error("HTTP 401 at https://api.provider.com/v1: invalid key sk-leaked-xxxx"))

    await expect(runSceneBreakdown("蓝图", contextPack)).rejects.toThrow(/scene breakdown failed/)

    // Ensure the raw provider URL / key never leaks through the thrown message.
    await expect(runSceneBreakdown("蓝图", contextPack)).rejects.toThrow()
    try {
      await runSceneBreakdown("蓝图", contextPack)
      throw new Error("should have thrown")
    } catch (error) {
      const message = (error as Error).message
      expect(message).not.toMatch(/sk-leaked|api\.provider\.com/)
      expect(message).toMatch(/scene breakdown failed/)
    }
  })

  it("S-444k: transport-inactivity error with partial streamed content returns partial typed signal", async () => {
    // Stream partial valid JSON arrays (1 scene) then throw transport-inactivity.
    const partialScenes = [makeScene("scene-1", "旧屋门口")]
    const partialJson = sceneArrayJson(partialScenes)
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken?.(partialJson)
      // onError captures the error (streamChat does not throw on onError path)
      callbacks.onError?.(new Error("produced no additional stream output within 60 seconds"))
      callbacks.onDone?.()
    })

    const result = await runSceneBreakdown("蓝图", contextPack)

    expect(result.scenes).toHaveLength(1)
    expect(result.partial).toBe(true)
    expect(result.partialReason).toMatch(/produced no additional stream output/)
  })

  it("S-444k: transport-inactivity with NO partial content throws (no false-partial)", async () => {
    // No tokens streamed; onError fires with transport-inactivity.
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      callbacks.onError?.(new Error("produced no meaningful stream output within 60 seconds"))
      callbacks.onDone?.()
    })

    await expect(runSceneBreakdown("蓝图", contextPack)).rejects.toThrow(/scene breakdown failed/)
  })

  it("PAT-DC1: a non-transport-inactivity stream error (auth) throws generic, not partial", async () => {
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken?.(sceneArrayJson([makeScene("scene-1", "t")]))
      callbacks.onError?.(new Error("HTTP 401 Unauthorized: invalid api key"))
      callbacks.onDone?.()
    })

    await expect(runSceneBreakdown("蓝图", contextPack)).rejects.toThrow(/scene breakdown failed/)
  })

  it("drops non-object elements (numbers are not scenes) from the array", async () => {
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens("[123]", callbacks)
    })
    const result = await runSceneBreakdown("蓝图", contextPack)
    expect(result.scenes).toEqual([])
  })

  it("returns [] when the extracted span is unparseable JSON", async () => {
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens("[1,]", callbacks)
    })
    const result = await runSceneBreakdown("蓝图", contextPack)
    expect(result.scenes).toEqual([])
  })

  it("drops non-object/empty elements and coerces missing or wrong-typed fields", async () => {
    const stream = JSON.stringify([
      { location: 3, goal: "目标X", sceneId: 0 },
      {},
      null,
      "string-element",
      { sceneTitle: "标题Y", goal: "目标Y", characters: ["甲", 42, null] },
    ])
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens(stream, callbacks)
    })
    const result = await runSceneBreakdown("蓝图", contextPack)
    expect(result.scenes).toHaveLength(2)
    expect(result.scenes[0]).toEqual({
      sceneId: "scene-1",
      sceneTitle: "",
      location: "",
      characters: [],
      goal: "目标X",
      tension: "",
      beat: "",
    })
    expect(result.scenes[1].sceneId).toBe("scene-5")
    expect(result.scenes[1].characters).toEqual(["甲"])
  })

  it("uses injected store config when provided", async () => {
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens(sceneArrayJson([makeScene("scene-1", "t")]), callbacks)
    })
    const result = await runSceneBreakdown("蓝图", contextPack, undefined, {
      llmConfig,
      novelConfig: { reviewReasoningEffort: undefined } as unknown as NovelConfig, // 部分 fixture：仅测 reviewReasoningEffort 读取路径
    })
    expect(result.scenes).toHaveLength(1)
    const opts = streamChatMock.mock.calls[0]?.[4] as { reasoning: { mode: string }; temperature?: number }
    expect(opts.reasoning.mode).toBe("high")
    expect(opts.temperature).toBe(0.5)
    expect(mocks.resolveNovelModel).toHaveBeenCalledWith(llmConfig, expect.any(Object), "planner")
  })

  it("WARN-05: forwards non-empty traceRunId from injected store to streamChat and omits blank values", async () => {
    streamChatMock.mockClear()
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens(sceneArrayJson([makeScene("scene-1", "t")]), callbacks)
    })

    await runSceneBreakdown("蓝图", contextPack, undefined, {
      llmConfig,
      novelConfig: { reviewReasoningEffort: undefined } as unknown as NovelConfig,
      traceRunId: "trace-scene-88",
    })
    const firstOpts = streamChatMock.mock.calls[0]?.[4] as { traceRunId?: string }
    expect(firstOpts.traceRunId).toBe("trace-scene-88")

    await runSceneBreakdown("蓝图", contextPack, undefined, {
      llmConfig,
      novelConfig: { reviewReasoningEffort: undefined } as unknown as NovelConfig,
      traceRunId: "   ",
    })
    const secondOpts = streamChatMock.mock.calls[1]?.[4] as { traceRunId?: string }
    expect("traceRunId" in secondOpts).toBe(false)
  })

  it("abort mid-stream drops later tokens and throws user-cancelled", async () => {
    const controller = new AbortController()
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      controller.abort()
      callbacks.onToken?.("ignored-after-abort")
      callbacks.onDone?.()
    })
    await expect(
      runSceneBreakdown("蓝图", contextPack, controller.signal),
    ).rejects.toThrow(/用户已取消生成/)
  })

  it("returns partial when streamChat THROWS transport-inactivity after partial tokens", async () => {
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      callbacks.onToken?.(sceneArrayJson([makeScene("scene-1", "旧屋门口")]))
      throw new Error("produced no additional stream output within 60 seconds")
    })
    const result = await runSceneBreakdown("蓝图", contextPack)
    expect(result.partial).toBe(true)
    expect(result.scenes).toHaveLength(1)
    expect(result.partialReason).toMatch(/produced no additional stream output/)
  })

  it("surfaces user-cancelled when streamChat rejects with request-cancelled", async () => {
    streamChatMock.mockImplementation(async () => {
      throw new Error("request cancelled")
    })
    await expect(runSceneBreakdown("蓝图", contextPack)).rejects.toThrow(/用户已取消生成/)
  })

  it("handles non-Error streamChat rejection with a generic failure", async () => {
    streamChatMock.mockImplementation(async () => {
      throw "plain string failure"
    })
    await expect(runSceneBreakdown("蓝图", contextPack)).rejects.toThrow(/scene breakdown failed/)
  })

  it("surfaces user-cancelled when onError reports request-cancelled", async () => {
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      callbacks.onError?.(new Error("request cancelled"))
      callbacks.onDone?.()
    })
    await expect(runSceneBreakdown("蓝图", contextPack)).rejects.toThrow(/用户已取消生成/)
  })
})

describe("EPIC-002 / ADR-31: persistSceneBreakdownDraft (Draft-first pending + factory)", () => {
  it("writes .novel/chapters/{n}/scenes.pending.json (Draft-first pending, ADR-08)", async () => {
    const result: SceneBreakdownResult = {
      scenes: [makeScene("scene-1", "旧屋门口")],
      partial: false,
      tokenCost: 1234,
      latencyMs: 5678,
    }

    await persistSceneBreakdownDraft("/P", "3", result)

    const writeCall = mocks.writeFileAtomic.mock.calls.find((c) =>
      String(c[0]).endsWith(".novel/chapters/3/scenes.pending.json"),
    )
    expect(writeCall).toBeTruthy()
    const payload = JSON.parse(writeCall![1] as string)
    expect(payload.scenes).toHaveLength(1)
    expect(payload.partial).toBe(false)
    expect(payload.token_cost).toBe(1234)
    expect(payload.latency_ms).toBe(5678)
  })

  it("ADR-31 + DISC-002: uses updateNovelSessionStatus + buildNextStatus + mergeEvidenceRefs (deduped)", async () => {
    const existingStatus: NovelSessionStatus = {
      session_id: "sess-1",
      schema_version: "1",
      source: "deep_chapter_generation",
      created_at: "2026-07-10T00:00:00.000Z",
      updated_at: "2026-07-10T00:00:00.000Z",
      status: "running",
      active_step_index: 0,
      current_task: { task_id: "t1", conversation_id: "conv-1", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "conv-1", file_path: "/P/.novel/drafts/conv-1.json", draft_status: "pending", updated_at: "2026-07-10T00:00:00.000Z" },
      decision_gates: emptyDecisionGates(),
      evidence_refs: ["/P/.novel/existing.json", "/P/.novel/chapters/3/scenes.pending.json"],
    }
    let capturedNext: NovelSessionStatus | null = null
    mocks.updateStatus.mockImplementationOnce(async (_pp, mutator) => {
      capturedNext = await mutator(existingStatus)
      return capturedNext
    })

    const result: SceneBreakdownResult = { scenes: [makeScene("scene-1", "t")] }
    await persistSceneBreakdownDraft("/P", "3", result)

    expect(mocks.updateStatus).toHaveBeenCalledTimes(1)
    expect(mocks.updateStatus).toHaveBeenCalledWith("/P", expect.any(Function))
    expect(capturedNext).not.toBeNull()
    expect(capturedNext!.session_id).toBe("sess-1")
    expect(capturedNext!.status).toBe("running")
    expect(capturedNext!.evidence_refs).toEqual([
      "/P/.novel/existing.json",
      "/P/.novel/chapters/3/scenes.pending.json",
    ])
  })

  it("HARD-1: when no session exists, mutator returns null and does NOT create a stub status.json", async () => {
    let mutatorResult: NovelSessionStatus | null | undefined = undefined
    mocks.updateStatus.mockImplementationOnce(async (_pp, mutator) => {
      mutatorResult = await mutator(null)
      return mutatorResult
    })
    const result: SceneBreakdownResult = { scenes: [makeScene("scene-1", "t")] }

    await persistSceneBreakdownDraft("/P", "3", result)

    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      expect.stringMatching(/scenes\.pending\.json$/),
      expect.any(String),
    )
    expect(mocks.updateStatus).toHaveBeenCalledTimes(1)
    expect(mutatorResult).toBeNull()
  })

  it("DISC-002: concurrent persistSceneBreakdownDraft / acceptSceneBreakdown / status updates preserve all fields under session lock", async () => {
    const fsStore = new Map<string, string>()
    const initialStatus: NovelSessionStatus = {
      session_id: "sess-concurrent",
      schema_version: "1",
      source: "deep_chapter_generation",
      created_at: "2026-07-10T00:00:00.000Z",
      updated_at: "2026-07-10T00:00:00.000Z",
      status: "running",
      active_step_index: 2,
      current_task: { task_id: "t1", conversation_id: "conv-1", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "conv-1", file_path: "/P-race/.novel/drafts/conv-1.json", draft_status: "pending", updated_at: "2026-07-10T00:00:00.000Z" },
      decision_gates: emptyDecisionGates(),
      evidence_refs: ["/P-race/.novel/initial.json"],
    }
    fsStore.set("/P-race/.novel/status.json", JSON.stringify(initialStatus))
    fsStore.set(
      "/P-race/.novel/chapters/2/scenes.pending.json",
      JSON.stringify({ chapter_id: "2", scenes: [makeScene("scene-2", "旧屋地下室")] }),
    )

    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
    mocks.readFile.mockImplementation(async (path: string) => {
      await delay(5)
      const val = fsStore.get(path)
      if (val === undefined) throw new Error(`ENOENT: ${path}`)
      return val
    })
    mocks.writeFileAtomic.mockImplementation(async (path: string, contents: string) => {
      await delay(5)
      fsStore.set(path, contents)
    })
    mocks.updateStatus.mockImplementation((pp, mutator) => mocks.realUpdateStatus!(pp, mutator))

    const concurrentExternalUpdate = mocks.realUpdateStatus!("/P-race", async (existing) => {
      if (!existing) return null
      await delay(10)
      return {
        ...existing,
        updated_at: new Date().toISOString(),
        evidence_refs: [...existing.evidence_refs, "/P-race/.novel/concurrent-peer.json"],
        active_step_index: 9,
      }
    })

    await Promise.all([
      persistSceneBreakdownDraft("/P-race", "3", { scenes: [makeScene("scene-3", "旧屋阁楼")] }),
      concurrentExternalUpdate,
      acceptSceneBreakdown("/P-race", "2"),
    ])

    const finalRaw = fsStore.get("/P-race/.novel/status.json")
    expect(finalRaw).toBeTruthy()
    const finalStatus = JSON.parse(finalRaw!) as NovelSessionStatus
    expect(finalStatus.active_step_index).toBe(9)
    expect(finalStatus.evidence_refs).toEqual(
      expect.arrayContaining([
        "/P-race/.novel/initial.json",
        "/P-race/.novel/chapters/3/scenes.pending.json",
        "/P-race/.novel/concurrent-peer.json",
        "/P-race/.novel/chapters/2/scenes.json",
      ]),
    )
  })
})

describe("EPIC-002 / ADR-08: acceptSceneBreakdown (pending → ready → accept formal)", () => {
  it("promotes pending scenes to .novel/chapters/{n}/scenes.json (formal layer)", async () => {
    const pendingPayload = {
      chapter_id: "3",
      scenes: [makeScene("scene-1", "旧屋门口")],
      token_cost: 100,
      latency_ms: 200,
    }
    mocks.readFile.mockResolvedValue(JSON.stringify(pendingPayload))

    await acceptSceneBreakdown("/P", "3")

    const formalWrite = mocks.writeFileAtomic.mock.calls.find((c) =>
      String(c[0]).endsWith(".novel/chapters/3/scenes.json"),
    )
    expect(formalWrite).toBeTruthy()
    const formal = JSON.parse(formalWrite![1] as string)
    expect(formal.scenes).toHaveLength(1)
    expect(formal.accepted_at).toBeTruthy()
    expect(formal.token_cost).toBe(100)
  })

  it("Draft-first: throws when pending draft does not exist (cannot promote)", async () => {
    mocks.readFile.mockRejectedValue(new Error("ENOENT"))

    await expect(acceptSceneBreakdown("/P", "3")).rejects.toThrow(/场景拆解草稿不存在/)
  })

  it("Draft-first: throws on corrupt pending JSON (cannot promote)", async () => {
    mocks.readFile.mockResolvedValue("{not valid json")

    await expect(acceptSceneBreakdown("/P", "3")).rejects.toThrow(/JSON 解析失败/)
  })

  it("ADR-31 + DISC-002: threads formal accept through updateNovelSessionStatus + buildNextStatus when a session exists", async () => {
    mocks.readFile.mockResolvedValue(
      JSON.stringify({ chapter_id: "3", scenes: [makeScene("scene-1", "t")] }),
    )
    const existingStatus: NovelSessionStatus = {
      session_id: "sess-1",
      schema_version: "1",
      source: "deep_chapter_generation",
      created_at: "2026-07-10T00:00:00.000Z",
      updated_at: "2026-07-10T00:00:00.000Z",
      status: "running",
      active_step_index: 0,
      current_task: { task_id: "t1", conversation_id: "conv-1", user_request: "r", checkpoint_stage: "started", status: "running" },
      draft: { draft_id: "conv-1", file_path: "/P/.novel/drafts/conv-1.json", draft_status: "pending", updated_at: "2026-07-10T00:00:00.000Z" },
      decision_gates: emptyDecisionGates(),
      evidence_refs: ["/P/.novel/chapters/3/scenes.pending.json"],
    }
    let capturedNext: NovelSessionStatus | null = null
    mocks.updateStatus.mockImplementationOnce(async (_pp, mutator) => {
      capturedNext = await mutator(existingStatus)
      return capturedNext
    })

    await acceptSceneBreakdown("/P", "3")

    expect(mocks.updateStatus).toHaveBeenCalledTimes(1)
    expect(mocks.updateStatus).toHaveBeenCalledWith("/P", expect.any(Function))
    expect(capturedNext).not.toBeNull()
    expect(capturedNext!.session_id).toBe("sess-1")
    expect(capturedNext!.evidence_refs).toEqual([
      "/P/.novel/chapters/3/scenes.pending.json",
      "/P/.novel/chapters/3/scenes.json",
    ])
  })

  it("tolerates pending payload without a scenes array (formal scenes [])", async () => {
    mocks.readFile.mockResolvedValue(JSON.stringify({ chapter_id: "3" }))

    await acceptSceneBreakdown("/P", "3")

    const formalWrite = mocks.writeFileAtomic.mock.calls.find((c) =>
      String(c[0]).endsWith(".novel/chapters/3/scenes.json"),
    )
    expect(formalWrite).toBeTruthy()
    expect(JSON.parse(formalWrite![1] as string).scenes).toEqual([])
  })
})

describe("EPIC-002 / ADR-30: deleteChapterScenes (cascade-delete co-located)", () => {
  it("deletes both pending and formal scene artifacts under chapters/{n}/", async () => {
    await deleteChapterScenes("/P", "3")

    const deletedPaths = mocks.deleteFile.mock.calls.map((c) => String(c[0]))
    expect(deletedPaths.some((p) => /\.novel\/chapters\/3\/scenes\.pending\.json$/.test(p))).toBe(true)
    expect(deletedPaths.some((p) => /\.novel\/chapters\/3\/scenes\.json$/.test(p))).toBe(true)
  })

  it("is idempotent — ENOENT missing files are ignored without warning", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    try {
      mocks.deleteFile.mockRejectedValue(new Error("ENOENT: no such file or directory"))
      await expect(deleteChapterScenes("/P", "3")).resolves.toBeUndefined()
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("DISC-013: logs via logger.warn and rethrows non-ENOENT IO errors while still attempting sibling delete", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const eacces = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" })
    try {
      mocks.deleteFile
        .mockRejectedValueOnce(eacces)
        .mockResolvedValueOnce(undefined)

      await expect(deleteChapterScenes("/P", "3")).rejects.toThrow("EACCES: permission denied")
      expect(mocks.deleteFile).toHaveBeenCalledTimes(2)
      expect(warnSpy).toHaveBeenCalledWith(
        "Scene Breakdown",
        "deleteChapterScenes failed",
        expect.objectContaining({
          path: "/P/.novel/chapters/3/scenes.pending.json",
          error: "EACCES: permission denied",
        }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("DISC-013: rethrows formal-file EACCES when pending file is ENOENT", async () => {
    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {})
    const enoent = Object.assign(new Error("not found"), { code: "ENOENT" })
    const eacces = Object.assign(new Error("EACCES: formal locked"), { code: "EACCES" })
    try {
      mocks.deleteFile
        .mockRejectedValueOnce(enoent)
        .mockRejectedValueOnce(eacces)

      await expect(deleteChapterScenes("/P", "3")).rejects.toThrow("EACCES: formal locked")
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(warnSpy).toHaveBeenCalledWith(
        "Scene Breakdown",
        "deleteChapterScenes failed",
        expect.objectContaining({
          path: "/P/.novel/chapters/3/scenes.json",
          error: "EACCES: formal locked",
        }),
      )
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe("MOD-09 决策点因果链字段解析与向后兼容", () => {
  it("解析 causalDecisionPoint 与 decisionTriggers，并可提取因果链摘要", async () => {
    const { runSceneBreakdown, extractSceneCausalChain } = await import("./scene-breakdown")
    const stream = JSON.stringify([
      {
        sceneId: "scene-1",
        sceneTitle: "密道抉择",
        location: "旧屋地下室",
        characters: ["林渊"],
        goal: "决定是否交出钥匙",
        tension: "追兵已至门外",
        beat: "转折",
        causalDecisionPoint: "林渊伪装妥协以换取对方口供",
        decisionTriggers: ["发现对方袖口有宗门徽记", "退路已被封死"],
      },
    ])
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens(stream, callbacks)
    })

    const result = await runSceneBreakdown("蓝图", contextPack)
    expect(result.scenes[0]?.causalDecisionPoint).toBe("林渊伪装妥协以换取对方口供")
    expect(result.scenes[0]?.decisionTriggers).toEqual(["发现对方袖口有宗门徽记", "退路已被封死"])
    const chain = extractSceneCausalChain(result.scenes)
    expect(chain).toHaveLength(1)
    expect(chain[0]?.sceneId).toBe("scene-1")
  })

  it("#196.2 formatSceneBreakdownForPrompt 渲染因果决策点与触发前因", async () => {
    const { formatSceneBreakdownForPrompt } = await import("./scene-breakdown")
    const formatted = formatSceneBreakdownForPrompt({
      scenes: [
        {
          sceneId: "scene-1",
          sceneTitle: "密道抉择",
          location: "旧屋地下室",
          characters: ["林渊"],
          goal: "决定是否交出钥匙",
          tension: "追兵已至门外",
          beat: "转折",
          causalDecisionPoint: "林渊伪装妥协以换取口供",
          decisionTriggers: ["发现袖口宗门徽记", "退路被封死"],
        },
      ],
    })
    expect(formatted).toContain("- 因果决策点：林渊伪装妥协以换取口供")
    expect(formatted).toContain("- 触发前因：发现袖口宗门徽记；退路被封死")
  })

  it("#196.2 runSceneBreakdown 透传 promptCacheKey 与 cachePrefix 缓存断点", async () => {
    streamChatMock.mockClear()
    streamChatMock.mockImplementation(async (_c: unknown, _m: unknown, callbacks: StreamCallbacks) => {
      streamTokens(sceneArrayJson([makeScene("scene-1", "旧屋门口")]), callbacks)
    })

    await runSceneBreakdown("蓝图正文", contextPack, undefined, {
      llmConfig,
      novelConfig: { reviewReasoningEffort: "high" } as unknown as NovelConfig,
      promptCacheKey: "novel:proj-1:scene_breakdown",
      cachePrefix: "稳定大纲前缀BLOCK",
    })

    const passedMessages = streamChatMock.mock.calls[0]?.[1] as Array<{
      role: string
      content: string | Array<{ type: string; text: string; cacheControl?: boolean }>
    }>
    const passedOpts = streamChatMock.mock.calls[0]?.[4] as { promptCacheKey?: string }
    expect(passedOpts.promptCacheKey).toBe("novel:proj-1:scene_breakdown")
    const userMsg = passedMessages.find((m) => m.role === "user")
    expect(Array.isArray(userMsg?.content)).toBe(true)
    const blocks = userMsg?.content as Array<{ type: string; text: string; cacheControl?: boolean }>
    expect(blocks[0]).toEqual({ type: "text", text: "稳定大纲前缀BLOCK", cacheControl: true })
  })
})
