// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook } from "@testing-library/react"
import type { SetStateAction } from "react"
import type { TFunction } from "i18next"
import zhLocale from "@/i18n/zh.json"
import { createChapterWriteCoordinator } from "./preview-panel-helpers"
import { usePreviewDeAi, type UsePreviewDeAiParams } from "./use-preview-de-ai"
import type { DeAiBatchProgress, DeAiBatchSummary, DeAiDetectResult, DeAiEditError, DeAiSpanApplyResult } from "@/lib/novel/de-ai"
import type { LlmConfig } from "@/types/app-config"
import type { WikiProject } from "@/types/wiki"

const mocks = vi.hoisted(() => ({
  llmConfig: {
    provider: "openai",
    apiKey: "sk-test",
    model: "gpt-4o",
    ollamaUrl: "",
    customEndpoint: "",
    maxContextSize: 32000,
    claudeCliFailoverEnabled: false,
  } as LlmConfig,
  deAiAdapterImportError: { value: null as Error | null },
  hasUsableLlm: vi.fn(() => true),
  resolveDefaultModel: vi.fn((cfg: LlmConfig) => cfg),
  streamChat: vi.fn(),
  streamChatWithFailover: vi.fn(),
  writeFileAtomic: vi.fn(async () => {}),
  listDirectory: vi.fn(async () => []),
  runProjectDeAiDetection: vi.fn<() => Promise<DeAiDetectResult>>(async () => ({
    hits: [],
    slopPenalty: 0,
    slopClass: "clean",
    markedText: "正文",
  })),
  extractDeAiChapterBody: vi.fn((s: string) => s),
  loadUnifiedDeAiSkillPrompt: vi.fn<() => Promise<string | null>>(async () => null),
  buildDeAiEditMessages: vi.fn(() => [{ role: "user" as const, content: "edit" }]),
  parseDeAiEditPlanChecked: vi.fn(() => ({
    ok: true as const,
    edits: [{ original: "旧句", replacement: "新句" }],
  })),
  applyDeAiSpanEdits: vi.fn((): DeAiSpanApplyResult => ({
    ok: true,
    markdown: "新正文",
    applied: [
      {
        edit: { id: "e-1", originalText: "旧句", replacementText: "新句" },
        backup: {
          itemId: "i-1",
          targetPath: "/proj/wiki/chapters/第1章.md",
          evidence: "旧句",
          originalText: "旧句",
          replacementText: "新句",
          updatedAt: "2026-12-01T00:00:00.000Z",
        },
      },
    ],
  })),
  buildDeAiRewriteMessages: vi.fn(() => [{ role: "user" as const, content: "rewrite" }]),
  loadDeAiBatchState: vi.fn(),
  runDeAiBatch: vi.fn(),
  acceptAllDeAiBatchDrafts: vi.fn(),
  acceptDeAiBatchDraft: vi.fn(),
  rejectDeAiBatchDraft: vi.fn(),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    getState: () => ({ llmConfig: mocks.llmConfig }),
  },
}))

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: mocks.hasUsableLlm,
}))

vi.mock("@/lib/llm-client", () => ({
  streamChat: mocks.streamChat,
  streamChatWithFailover: mocks.streamChatWithFailover,
}))

vi.mock("@/commands/fs", () => ({
  writeFileAtomic: mocks.writeFileAtomic,
  listDirectory: mocks.listDirectory,
}))

vi.mock("@/lib/novel/de-ai", () => {
  const mod: Record<string, unknown> = {
    DEFAULT_DE_AI_MODE: "rewrite",
    acceptAllDeAiBatchDrafts: mocks.acceptAllDeAiBatchDrafts,
    acceptDeAiBatchDraft: mocks.acceptDeAiBatchDraft,
    buildDeAiRewriteMessages: mocks.buildDeAiRewriteMessages,
    loadDeAiBatchState: mocks.loadDeAiBatchState,
    rejectDeAiBatchDraft: mocks.rejectDeAiBatchDraft,
    runDeAiBatch: mocks.runDeAiBatch,
    extractDeAiChapterBody: mocks.extractDeAiChapterBody,
    loadUnifiedDeAiSkillPrompt: mocks.loadUnifiedDeAiSkillPrompt,
    buildDeAiEditMessages: mocks.buildDeAiEditMessages,
    parseDeAiEditPlanChecked: mocks.parseDeAiEditPlanChecked,
    applyDeAiSpanEdits: mocks.applyDeAiSpanEdits,
  }
  Object.defineProperty(mod, "runProjectDeAiDetection", {
    enumerable: true,
    configurable: true,
    get() {
      if (mocks.deAiAdapterImportError.value) throw mocks.deAiAdapterImportError.value
      return mocks.runProjectDeAiDetection
    },
  })
  return mod
})

vi.mock("@/lib/novel/chapter", () => ({
  DRAFT_FILENAME_SUFFIX: ".de-ai-draft.md",
}))
vi.mock("@/lib/novel/tools", () => ({
  resolveDefaultModel: mocks.resolveDefaultModel,
}))

function lookupZhLocale(key: string): string | undefined {
  let cur: unknown = zhLocale
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" ? cur : undefined
}

const fakeT = ((key: string, opts?: Record<string, unknown> | string) => {
  if (key.startsWith("components.")) {
    const raw =
      lookupZhLocale(key) ??
      (typeof opts === "string"
        ? opts
        : typeof opts?.defaultValue === "string"
          ? opts.defaultValue
          : key)
    if (opts && typeof opts === "object") {
      return raw.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        opts[name] !== undefined ? String(opts[name]) : `{{${name}}}`,
      )
    }
    return raw
  }
  return typeof opts === "string" ? opts : key
}) as unknown as TFunction

function makeParams(overrides: Partial<UsePreviewDeAiParams> = {}): UsePreviewDeAiParams {
  const project: WikiProject = { id: "p1", name: "测试书", path: "/proj" }
  return {
    batchAbortRef: { current: null },
    batchRunning: false,
    bumpDataVersion: vi.fn(),
    deAiAbortRef: { current: null },
    deAiBatchActionBusyRef: { current: false },
    deAiCandidateContent: "候选正文",
    deAiEditError: null,
    deAiEditResult: null,
    deAiGenerationRef: { current: 0 },
    deAiMode: "rewrite",
    deAiProcessing: false,
    deAiSourceContent: "原正文",
    fileContent: "# 第一章\n原正文内容",
    handleSave: vi.fn(),
    mountedRef: { current: true },
    project,
    selectedFile: "/proj/wiki/chapters/第1章.md",
    selectedFileRef: { current: "/proj/wiki/chapters/第1章.md" },
    setBatchChapters: vi.fn(),
    setBatchDialogOpen: vi.fn(),
    setBatchProgress: vi.fn(),
    setBatchRunning: vi.fn(),
    setBatchSummary: vi.fn(),
    setDeAiBatchActionBusy: vi.fn(),
    setDeAiCandidateContent: vi.fn(),
    setDeAiDetectResult: vi.fn(),
    setDeAiEditError: vi.fn(),
    setDeAiEditResult: vi.fn(),
    setDeAiMode: vi.fn(),
    setDeAiPreviewOpen: vi.fn(),
    setDeAiProcessing: vi.fn(),
    setDeAiSourceContent: vi.fn(),
    setFileTree: vi.fn(),
    setSaveStatus: vi.fn(),
    t: fakeT,
    writeCoordinator: createChapterWriteCoordinator(),
    ...overrides,
  }
}

describe("usePreviewDeAi branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.deAiAdapterImportError.value = null
    mocks.hasUsableLlm.mockReturnValue(true)
    mocks.llmConfig = {
      provider: "openai",
      apiKey: "sk-test",
      model: "gpt-4o",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 32000,
      claudeCliFailoverEnabled: false,
    }
  })

  it("handles detect mode, empty content, import errors, failover stream, stale guards and error redaction", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const params = makeParams({ fileContent: "   " })
    const { result, rerender } = renderHook((p: UsePreviewDeAiParams) => usePreviewDeAi(p), { initialProps: params })

    // Empty fileContent
    await act(async () => {
      await result.current.handleDeAiProcess("detect")
    })
    expect(params.setSaveStatus).toHaveBeenCalledWith("preview.deAiEmpty")

    // Detect mode success (with project null)
    const detectParams = makeParams({ project: null })
    rerender(detectParams)
    await act(async () => {
      await result.current.handleDeAiProcess("detect")
    })
    expect(detectParams.setDeAiPreviewOpen).toHaveBeenCalledWith(true)

    // Detect mode adapter import failure + detection rejection (URL & secret redaction)
    mocks.deAiAdapterImportError.value = new Error("Bearer secret123 at https://api.example.com/v1")
    await act(async () => {
      await result.current.handleDeAiProcess("detect")
    })
    expect(detectParams.setSaveStatus).toHaveBeenLastCalledWith(
      expect.stringContaining("[redacted] at [url]"),
    )

    mocks.deAiAdapterImportError.value = null
    mocks.runProjectDeAiDetection.mockRejectedValueOnce("")
    await act(async () => {
      await result.current.handleDeAiProcess("detect")
    })
    expect(detectParams.setSaveStatus).toHaveBeenLastCalledWith("preview.deAiFailed")

    // Detect mode becomes stale after runProjectDeAiDetection
    const staleGenParams = makeParams()
    rerender(staleGenParams)
    mocks.runProjectDeAiDetection.mockImplementationOnce(async () => {
      staleGenParams.deAiGenerationRef.current += 1
      return { hits: [], slopPenalty: 0, slopClass: "clean", markedText: "" }
    })
    await act(async () => {
      await result.current.handleDeAiProcess("detect")
    })
    expect(staleGenParams.setDeAiPreviewOpen).not.toHaveBeenCalled()

    // Rewrite mode when !hasUsableLlm
    mocks.hasUsableLlm.mockReturnValueOnce(false)
    await act(async () => {
      await result.current.handleDeAiProcess("rewrite")
    })
    expect(staleGenParams.setSaveStatus).toHaveBeenLastCalledWith("preview.deAiNoModel")

    // Rewrite mode failover stream with onStatus (fresh & stale) & selectedFile mismatch onDone
    mocks.llmConfig = {
      provider: "openai",
      apiKey: "sk-test",
      model: "gpt-4o",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 32000,
      claudeCliFailoverEnabled: true,
    }
    mocks.streamChatWithFailover.mockImplementationOnce(async (_cfg, _msgs, cbs: {
      onToken: (tok: string) => void
      onStatus: (s: string) => void
      onDone: () => void
    }) => {
      cbs.onStatus("重试中")
      cbs.onToken("结果")
      staleGenParams.selectedFileRef.current = "/proj/wiki/chapters/第2章.md"
      cbs.onDone()
    })
    staleGenParams.selectedFileRef.current = "/proj/wiki/chapters/第1章.md"
    await act(async () => {
      await result.current.handleDeAiProcess("rewrite")
    })
    expect(staleGenParams.setSaveStatus).toHaveBeenCalledWith("重试中")
    expect(staleGenParams.setDeAiProcessing).toHaveBeenLastCalledWith(false)

    // stream throws + unmounted/stale onError ignored
    mocks.streamChatWithFailover.mockImplementationOnce(async (_cfg, _msgs, cbs: {
      onStatus: (s: string) => void
      onError: (e: unknown) => void
    }) => {
      staleGenParams.mountedRef.current = false
      cbs.onStatus("ignored")
      cbs.onError(new Error("ignored err"))
      staleGenParams.mountedRef.current = true
      throw new Error("stream fail")
    })
    staleGenParams.selectedFileRef.current = "/proj/wiki/chapters/第1章.md"
    await act(async () => {
      await result.current.handleDeAiProcess("rewrite")
    })
    expect(staleGenParams.setSaveStatus).toHaveBeenLastCalledWith(expect.stringContaining("stream fail"))

    // Load skill error + stale right after skill load
    mocks.loadUnifiedDeAiSkillPrompt.mockRejectedValueOnce(new Error("skill load fail"))
    await act(async () => {
      await result.current.handleDeAiProcess("rewrite")
    })
    expect(staleGenParams.setSaveStatus).toHaveBeenLastCalledWith(expect.stringContaining("skill load fail"))

    mocks.loadUnifiedDeAiSkillPrompt.mockImplementationOnce(async () => {
      staleGenParams.deAiGenerationRef.current += 1
      return "custom"
    })
    await act(async () => {
      await result.current.handleDeAiProcess("edit")
    })

    // Mode change: same mode noop, detect branch errors + fallbacks + stale, and edit switch
    mocks.runProjectDeAiDetection.mockClear()
    const modeParams = makeParams({ deAiMode: "rewrite", deAiSourceContent: "", project: null })
    rerender(modeParams)
    await act(async () => {
      await result.current.handleDeAiModeChange("rewrite")
    })
    expect(mocks.runProjectDeAiDetection).not.toHaveBeenCalled()

    mocks.deAiAdapterImportError.value = new Error("import detect mode boom")
    await act(async () => {
      await result.current.handleDeAiModeChange("detect")
    })
    expect(modeParams.setSaveStatus).toHaveBeenLastCalledWith(expect.stringContaining("import detect mode boom"))

    mocks.deAiAdapterImportError.value = null
    mocks.runProjectDeAiDetection.mockRejectedValueOnce(new Error("run detect mode boom"))
    await act(async () => {
      await result.current.handleDeAiModeChange("detect")
    })
    expect(modeParams.setSaveStatus).toHaveBeenLastCalledWith(expect.stringContaining("run detect mode boom"))

    // Stale during handleDeAiModeChange("detect")
    mocks.runProjectDeAiDetection.mockImplementationOnce(async () => {
      modeParams.mountedRef.current = false
      return { hits: [], slopPenalty: 0, slopClass: "clean", markedText: "" }
    })
    await act(async () => {
      await result.current.handleDeAiModeChange("detect")
    })
    modeParams.mountedRef.current = true

    errSpy.mockRestore()
  })

  it("handles batch start, progress, pause/done/error, cancel, acceptAll/accept/reject chapters and close guards", async () => {
    const setBatchDialogOpen = vi.fn<(value: SetStateAction<boolean>) => void>()
    const params = makeParams({ setBatchDialogOpen })
    const { result, rerender } = renderHook((p: UsePreviewDeAiParams) => usePreviewDeAi(p), { initialProps: params })

    // No project or unusable LLM
    const noProj = makeParams({ project: null })
    rerender(noProj)
    await act(async () => {
      await result.current.handleDeAiBatchStart()
      await result.current.handleDeAiBatchAcceptAll()
      await result.current.handleDeAiBatchAcceptChapter(1)
      await result.current.handleDeAiBatchRejectChapter(1)
    })
    expect(mocks.runDeAiBatch).not.toHaveBeenCalled()

    rerender(params)
    mocks.hasUsableLlm.mockReturnValueOnce(false)
    await act(async () => {
      await result.current.handleDeAiBatchStart()
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith("未配置可用的 AI 模型，无法批量去AI味")

    // Batch start paused summary + progress callback (mounted & unmounted) + state reload null
    mocks.loadDeAiBatchState.mockResolvedValueOnce(null)
    mocks.runDeAiBatch.mockImplementationOnce(async (_path: string, opts: {
      onProgress?: (p: DeAiBatchProgress) => void
    }) => {
      opts.onProgress?.({
        phase: "running",
        done: 1,
        total: 2,
        processed: 1,
        failed: 0,
        skipped: 0,
        current: { chapterNumber: 1, status: "running" },
        updatedAt: "2026-12-01T00:00:00.000Z",
      })
      const summary: DeAiBatchSummary = {
        schemaVersion: "de-ai-batch/1.0",
        batchId: "b-1",
        phase: "paused",
        total: 2,
        processed: 1,
        failed: [],
        skipped: 0,
        durationMs: 100,
        startedAt: "2026-12-01T00:00:00.000Z",
        finishedAt: "2026-12-01T00:00:01.000Z",
      }
      return summary
    })
    await act(async () => {
      await result.current.handleDeAiBatchStart()
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith("批量去AI味已中止（完成 1 章）")

    // Batch start error + cancel
    mocks.runDeAiBatch.mockRejectedValueOnce(new Error("batch fail"))
    await act(async () => {
      await result.current.handleDeAiBatchStart()
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith(expect.stringContaining("batch fail"))

    const ctrl = new AbortController()
    const abortSpy = vi.spyOn(ctrl, "abort")
    params.batchAbortRef.current = ctrl
    act(() => {
      result.current.handleDeAiBatchCancel()
    })
    expect(abortSpy).toHaveBeenCalled()

    // Unmounted mid-batch-start
    mocks.runDeAiBatch.mockImplementationOnce(async () => {
      params.mountedRef.current = false
      return {
        schemaVersion: "de-ai-batch/1.0",
        batchId: "b-2",
        phase: "completed",
        total: 1,
        processed: 1,
        failed: [],
        skipped: 0,
        durationMs: 10,
        startedAt: "t",
        finishedAt: "t",
      }
    })
    await act(async () => {
      await result.current.handleDeAiBatchStart()
    })
    params.mountedRef.current = true

    // AcceptAll failure
    mocks.acceptAllDeAiBatchDrafts.mockRejectedValueOnce(new Error("accept all fail"))
    await act(async () => {
      await result.current.handleDeAiBatchAcceptAll()
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith(expect.stringContaining("accept all fail"))

    // AcceptChapter false + error
    mocks.acceptDeAiBatchDraft.mockResolvedValueOnce(false)
    await act(async () => {
      await result.current.handleDeAiBatchAcceptChapter(3)
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith("第 3 章回填失败")

    mocks.acceptDeAiBatchDraft.mockRejectedValueOnce(new Error("acc ch fail"))
    await act(async () => {
      await result.current.handleDeAiBatchAcceptChapter(3)
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith(expect.stringContaining("acc ch fail"))

    // RejectChapter true, false & error
    mocks.loadDeAiBatchState.mockResolvedValue({
      perChapter: {
        "2": { status: "rejected", lastError: "e", selfCheckSummary: "s" },
      },
    })
    mocks.rejectDeAiBatchDraft.mockResolvedValueOnce(true)
    await act(async () => {
      await result.current.handleDeAiBatchRejectChapter(2)
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith("第 2 章已拒绝")

    mocks.rejectDeAiBatchDraft.mockResolvedValueOnce(false)
    await act(async () => {
      await result.current.handleDeAiBatchRejectChapter(2)
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith("第 2 章拒绝失败")

    mocks.rejectDeAiBatchDraft.mockRejectedValueOnce(new Error("rej fail"))
    await act(async () => {
      await result.current.handleDeAiBatchRejectChapter(2)
    })
    expect(params.setSaveStatus).toHaveBeenLastCalledWith(expect.stringContaining("rej fail"))

    // Close batch dialog: open vs blocked when batchRunning
    act(() => {
      result.current.handleDeAiBatchClose()
    })
    expect(params.setBatchDialogOpen).toHaveBeenCalledWith(false)

    rerender(makeParams({ batchRunning: true, setBatchDialogOpen }))
    setBatchDialogOpen.mockClear()
    act(() => {
      result.current.handleDeAiBatchClose()
    })
    expect(setBatchDialogOpen).not.toHaveBeenCalled()
  })

  it("handles deAiWriteBlocked variants, apply, saveDraft (fenced/success/error/no-target), and close", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    // Blocked when editError set or editResult invalid
    const editBlockedErr: DeAiEditError = "unparseable"
    const pEditErr = makeParams({ deAiMode: "edit", deAiEditError: editBlockedErr })
    const { result, rerender } = renderHook((p: UsePreviewDeAiParams) => usePreviewDeAi(p), { initialProps: pEditErr })
    expect(result.current.deAiWriteBlocked).toBe(true)

    rerender(makeParams({
      deAiMode: "edit",
      deAiEditError: null,
      deAiEditResult: {
        ok: true,
        markdown: "ok",
        applied: [
          {
            edit: { id: "e-1", originalText: "a", replacementText: "b" },
            backup: {
              itemId: "i-1",
              targetPath: "/proj/wiki/chapters/第1章.md",
              evidence: "a",
              originalText: "a",
              replacementText: "b",
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          },
        ],
      },
    }))
    expect(result.current.deAiWriteBlocked).toBe(false)

    // Blocked when deAiProcessing = true
    const pProcessing = makeParams({ deAiProcessing: true })
    rerender(pProcessing)
    act(() => {
      result.current.handleDeAiApply()
    })
    expect(pProcessing.handleSave).not.toHaveBeenCalled()
    await act(async () => {
      await result.current.handleDeAiSaveDraft()
    })
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    // Save draft: selectedFile null guard
    const pNoFile = makeParams({ selectedFile: null })
    rerender(pNoFile)
    await act(async () => {
      await result.current.handleDeAiSaveDraft()
    })
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    // Save draft: fenced admission
    const coordinator = createChapterWriteCoordinator()
    vi.spyOn(coordinator, "admitMutation").mockReturnValueOnce({
      kind: "fenced",
      refusals: [],
    })
    const pSave = makeParams({ writeCoordinator: coordinator })
    rerender(pSave)
    await act(async () => {
      await result.current.handleDeAiSaveDraft()
    })
    expect(pSave.setSaveStatus).toHaveBeenCalledWith("去AI味草稿未另存：目标路径正在写入，请稍后重试")

    // Save draft: success & error
    const pSaveOk = makeParams({ selectedFile: "/", writeCoordinator: createChapterWriteCoordinator() })
    rerender(pSaveOk)
    await act(async () => {
      await result.current.handleDeAiSaveDraft()
    })
    expect(mocks.writeFileAtomic).toHaveBeenCalled()
    expect(pSaveOk.setDeAiPreviewOpen).toHaveBeenCalledWith(false)

    mocks.writeFileAtomic.mockRejectedValueOnce(new Error("disk full"))
    const pSaveFail = makeParams({ writeCoordinator: createChapterWriteCoordinator() })
    rerender(pSaveFail)
    await act(async () => {
      await result.current.handleDeAiSaveDraft()
    })
    expect(pSaveFail.setSaveStatus).toHaveBeenCalledWith(expect.stringContaining("disk full"))

    // handleDeAiClose cancels stream
    const activeAbort = new AbortController()
    const abortSpy = vi.spyOn(activeAbort, "abort")
    pSaveFail.deAiAbortRef.current = activeAbort
    act(() => {
      result.current.handleDeAiClose()
    })
    expect(abortSpy).toHaveBeenCalled()
    expect(pSaveFail.setDeAiPreviewOpen).toHaveBeenCalledWith(false)

    errSpy.mockRestore()
  })
})

describe("usePreviewDeAi stale and unmount complementary branch coverage", () => {
  it("ignores stale stream status and pre-await import stale guards in handleDeAiProcess and handleDeAiModeChange", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const params = makeParams()
    const { result, rerender } = renderHook((p: UsePreviewDeAiParams) => usePreviewDeAi(p), {
      initialProps: params,
    })

    // L114: onStatus when isStale() === true
    mocks.streamChat.mockImplementationOnce(async (_cfg, _msgs, cbs: {
      onStatus: (s: string) => void
      onDone: () => void
    }) => {
      params.deAiGenerationRef.current += 1
      cbs.onStatus("stale-status")
      cbs.onDone()
    })
    await act(async () => {
      await result.current.handleDeAiProcess("rewrite")
    })
    expect(params.setSaveStatus).not.toHaveBeenCalledWith("stale-status")

    // L249: handleDeAiProcess("detect") becomes stale right after dynamic import
    mocks.extractDeAiChapterBody.mockClear()
    const pDetectStale = makeParams()
    rerender(pDetectStale)
    await act(async () => {
      const pending = result.current.handleDeAiProcess("detect")
      pDetectStale.deAiGenerationRef.current += 1
      await pending
    })
    expect(mocks.extractDeAiChapterBody).not.toHaveBeenCalled()

    // L283: handleDeAiProcess("rewrite") becomes stale right after dynamic import
    mocks.loadUnifiedDeAiSkillPrompt.mockClear()
    const pRewriteStale = makeParams()
    rerender(pRewriteStale)
    await act(async () => {
      const pending = result.current.handleDeAiProcess("rewrite")
      pRewriteStale.deAiGenerationRef.current += 1
      await pending
    })
    expect(mocks.loadUnifiedDeAiSkillPrompt).not.toHaveBeenCalled()

    // L341: handleDeAiModeChange("detect") import fails while unmounted
    const pModeErrStale = makeParams({ deAiMode: "rewrite" })
    rerender(pModeErrStale)
    mocks.deAiAdapterImportError.value = new Error("late-import-err")
    await act(async () => {
      const pending = result.current.handleDeAiModeChange("detect")
      pModeErrStale.mountedRef.current = false
      await pending
    })
    expect(pModeErrStale.setSaveStatus).not.toHaveBeenCalled()
    mocks.deAiAdapterImportError.value = null

    // L347: handleDeAiModeChange("detect") becomes stale right after import succeeds
    mocks.extractDeAiChapterBody.mockClear()
    const pModeImportStale = makeParams({ deAiMode: "rewrite" })
    rerender(pModeImportStale)
    await act(async () => {
      const pending = result.current.handleDeAiModeChange("detect")
      pModeImportStale.deAiGenerationRef.current += 1
      await pending
    })
    expect(mocks.extractDeAiChapterBody).not.toHaveBeenCalled()

    // L353: handleDeAiModeChange("detect") runProjectDeAiDetection rejects after file switch
    const pModeRunErrStale = makeParams({ deAiMode: "rewrite" })
    rerender(pModeRunErrStale)
    mocks.runProjectDeAiDetection.mockImplementationOnce(async () => {
      pModeRunErrStale.selectedFileRef.current = "/proj/wiki/chapters/other.md"
      throw new Error("late-detect-err")
    })
    await act(async () => {
      await result.current.handleDeAiModeChange("detect")
    })
    expect(pModeRunErrStale.setSaveStatus).not.toHaveBeenCalled()

    errSpy.mockRestore()
  })

  it("skips status and busy updates when file changed or unmounted across batch actions and draft save", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const params = makeParams()
    const { result, rerender } = renderHook((p: UsePreviewDeAiParams) => usePreviewDeAi(p), {
      initialProps: params,
    })

    // L404 (onProgress when unmounted) + L411 (completed after file changed)
    mocks.loadDeAiBatchState.mockResolvedValue(null)
    mocks.runDeAiBatch.mockImplementationOnce(async (_path: string, opts: {
      onProgress?: (p: DeAiBatchProgress) => void
    }) => {
      params.mountedRef.current = false
      opts.onProgress?.({
        phase: "running",
        done: 1,
        total: 1,
        processed: 1,
        failed: 0,
        skipped: 0,
        current: { chapterNumber: 1, status: "running" },
        updatedAt: "2026-12-08T00:00:00.000Z",
      })
      params.mountedRef.current = true
      params.selectedFileRef.current = "/proj/wiki/chapters/switched.md"
      return {
        schemaVersion: "de-ai-batch/1.0",
        batchId: "b-sw",
        phase: "completed",
        total: 1,
        processed: 1,
        failed: [],
        skipped: 0,
        durationMs: 5,
        startedAt: "t",
        finishedAt: "t",
      }
    })
    await act(async () => {
      await result.current.handleDeAiBatchStart()
    })
    expect(params.setBatchProgress).toHaveBeenCalledTimes(1)
    expect(params.setBatchProgress).toHaveBeenCalledWith(null)
    expect(params.setSaveStatus).toHaveBeenLastCalledWith("批量去AI味处理中...")

    // L419: batch start throws while unmounted
    const pStartErr = makeParams()
    rerender(pStartErr)
    mocks.runDeAiBatch.mockImplementationOnce(async () => {
      pStartErr.mountedRef.current = false
      throw new Error("unmounted batch fail")
    })
    await act(async () => {
      await result.current.handleDeAiBatchStart()
    })
    expect(pStartErr.setSaveStatus).toHaveBeenLastCalledWith("批量去AI味处理中...")

    // L441: acceptAll succeeds after file switch
    const pAccAll = makeParams()
    rerender(pAccAll)
    mocks.acceptAllDeAiBatchDrafts.mockImplementationOnce(async () => {
      pAccAll.selectedFileRef.current = "/proj/wiki/chapters/other.md"
      return { accepted: 1, skipped: 0 }
    })
    await act(async () => {
      await result.current.handleDeAiBatchAcceptAll()
    })
    expect(pAccAll.setSaveStatus).not.toHaveBeenCalled()

    // L447 + L452: acceptAll rejects while unmounted
    const pAccAllErr = makeParams()
    rerender(pAccAllErr)
    mocks.acceptAllDeAiBatchDrafts.mockImplementationOnce(async () => {
      pAccAllErr.mountedRef.current = false
      throw new Error("accept all unmounted")
    })
    await act(async () => {
      await result.current.handleDeAiBatchAcceptAll()
    })
    expect(pAccAllErr.setSaveStatus).not.toHaveBeenCalled()
    expect(pAccAllErr.setDeAiBatchActionBusy).toHaveBeenCalledTimes(1)

    // L463: acceptChapter succeeds after file switch
    const pAccCh = makeParams()
    rerender(pAccCh)
    mocks.acceptDeAiBatchDraft.mockImplementationOnce(async () => {
      pAccCh.selectedFileRef.current = "/proj/wiki/chapters/other.md"
      return true
    })
    await act(async () => {
      await result.current.handleDeAiBatchAcceptChapter(1)
    })
    expect(pAccCh.setSaveStatus).not.toHaveBeenCalled()

    // L469 + L474: acceptChapter rejects while unmounted
    const pAccChErr = makeParams()
    rerender(pAccChErr)
    mocks.acceptDeAiBatchDraft.mockImplementationOnce(async () => {
      pAccChErr.mountedRef.current = false
      throw new Error("accept ch unmounted")
    })
    await act(async () => {
      await result.current.handleDeAiBatchAcceptChapter(1)
    })
    expect(pAccChErr.setSaveStatus).not.toHaveBeenCalled()
    expect(pAccChErr.setDeAiBatchActionBusy).toHaveBeenCalledTimes(1)

    // L485: rejectChapter succeeds after file switch
    const pRejCh = makeParams()
    rerender(pRejCh)
    mocks.rejectDeAiBatchDraft.mockImplementationOnce(async () => {
      pRejCh.selectedFileRef.current = "/proj/wiki/chapters/other.md"
      return true
    })
    await act(async () => {
      await result.current.handleDeAiBatchRejectChapter(1)
    })
    expect(pRejCh.setSaveStatus).not.toHaveBeenCalled()

    // L490 + L495: rejectChapter rejects while unmounted
    const pRejChErr = makeParams()
    rerender(pRejChErr)
    mocks.rejectDeAiBatchDraft.mockImplementationOnce(async () => {
      pRejChErr.mountedRef.current = false
      throw new Error("reject ch unmounted")
    })
    await act(async () => {
      await result.current.handleDeAiBatchRejectChapter(1)
    })
    expect(pRejChErr.setSaveStatus).not.toHaveBeenCalled()
    expect(pRejChErr.setDeAiBatchActionBusy).toHaveBeenCalledTimes(1)

    // L557: handleDeAiSaveDraft error after file switched away
    const pDraftErr = makeParams({ writeCoordinator: createChapterWriteCoordinator() })
    rerender(pDraftErr)
    mocks.writeFileAtomic.mockImplementationOnce(async () => {
      pDraftErr.selectedFileRef.current = "/proj/wiki/chapters/other.md"
      throw new Error("draft disk err")
    })
    await act(async () => {
      await result.current.handleDeAiSaveDraft()
    })
    expect(pDraftErr.setSaveStatus).not.toHaveBeenCalled()

    errSpy.mockRestore()
  })
})
