// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as jestDomMatchers from "@testing-library/jest-dom/matchers"
import { cleanup } from "@testing-library/react"
import { act, fireEvent, render, screen, setupDomGlobals, waitFor } from "@/test-helpers/component-test-utils"

expect.extend(jestDomMatchers)

interface ConvMsg {
  id: string
  role: "user" | "assistant"
  content: string
  sources?: string[]
}

interface Conv {
  id: string
  title: string
  createdAt: number
  messages: ConvMsg[]
}

const mocks = vi.hoisted(() => {
  const wikiState = {
    project: { id: "p1", name: "Book", path: "E:/Novel" } as { id: string; name: string; path: string } | null,
    llmConfig: { provider: "openai", apiKey: "k", model: "m" },
    novelConfig: { contextTokenBudget: 0 },
    searchApiConfig: { provider: "none" as const, apiKey: "" },
  }
  const outlineState = {
    conversations: [] as Conv[],
    activeConversationId: null as string | null,
    streamingContent: "",
    isStreaming: false,
    loaded: true,
  }
  return {
    wikiState,
    outlineState,
    createConversation: vi.fn(() => "conv-new"),
    setActiveConversation: vi.fn(),
    addMessage: vi.fn((convId: string, msg: ConvMsg) => {
      const conv = outlineState.conversations.find((c) => c.id === convId)
      if (conv) conv.messages = [...conv.messages, msg]
    }),
    replaceLastAssistant: vi.fn(),
    removeLastMessage: vi.fn(),
    deleteConversation: vi.fn(),
    setStreamingContent: vi.fn((c: string) => {
      outlineState.streamingContent = c
    }),
    setIsStreaming: vi.fn((v: boolean) => {
      outlineState.isStreaming = v
    }),
    loadFromDisk: vi.fn(async () => {}),
    flushStreamingContent: vi.fn(),
    listDirectory: vi.fn(async (_dir: string) => [] as Array<{ name: string; path: string; is_dir: boolean }>),
    readFile: vi.fn(async () => ""),
    writeFileAtomic: vi.fn(async () => {}),
    createDirectory: vi.fn(async () => {}),
    fileExists: vi.fn(async () => false),
    refreshProjectState: vi.fn(async () => {}),
    streamChatManaged: vi.fn(),
    runDeepOutlineGeneration: vi.fn(),
    finalizeStructuredMarkdownMessage: vi.fn(async (c: string) => c),
    repairMarkdownFormatWithAi: vi.fn(async ({ content }: { content: string }) => content),
    resolveNovelModel: vi.fn(() => ({ provider: "openai", apiKey: "k", model: "m" })),
    hasUsableLlm: vi.fn(() => true),
    shouldUseWebResearch: vi.fn(() => false),
    collectWebResearch: vi.fn(async () => ({ items: [], sources: [] })),
    buildWebResearchContext: vi.fn(() => ({ markdown: "", sources: [] })),
    detectEditIntent: vi.fn(() => false),
    buildAgentSystemSuffix: vi.fn(() => ""),
    parseAgentResponse: vi.fn((text: string) => ({
      textContent: text,
      edits: [] as Array<Record<string, unknown>>,
      hasEdits: false,
    })),
    readScopeFileContents: vi.fn(async () => [] as Array<{ name: string; content: string }>),
    applyFileEdits: vi.fn(async () => [{ path: "a.md", ok: true }]),
    undoFileEdit: vi.fn(async () => true),
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: unknown) => unknown) => selector(mocks.wikiState),
      { getState: () => mocks.wikiState },
    ),
  }
})

vi.mock("@/stores/outline-chat-store", () => {
  const storeObj = {
    getState: () => ({
      ...mocks.outlineState,
      createConversation: mocks.createConversation,
      setActiveConversation: mocks.setActiveConversation,
      addMessage: mocks.addMessage,
      replaceLastAssistant: mocks.replaceLastAssistant,
      removeLastMessage: mocks.removeLastMessage,
      deleteConversation: mocks.deleteConversation,
      setStreamingContent: mocks.setStreamingContent,
      setIsStreaming: mocks.setIsStreaming,
      loadFromDisk: mocks.loadFromDisk,
    }),
    setState: (updater: ((s: typeof mocks.outlineState) => Partial<typeof mocks.outlineState>) | Partial<typeof mocks.outlineState>) => {
      const patch = typeof updater === "function" ? updater(mocks.outlineState) : updater
      Object.assign(mocks.outlineState, patch)
    },
  }
  return {
    flushStreamingContent: mocks.flushStreamingContent,
    useOutlineChatStore: Object.assign(
      (selector: (s: ReturnType<typeof storeObj.getState>) => unknown) => selector(storeObj.getState()),
      storeObj,
    ),
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    listDirectory: mocks.listDirectory,
    readFile: mocks.readFile,
    writeFileAtomic: mocks.writeFileAtomic,
    createDirectory: mocks.createDirectory,
    fileExists: mocks.fileExists,
  }
})

vi.mock("@/lib/project-refresh", () => ({
  refreshProjectState: mocks.refreshProjectState,
}))

vi.mock("@/lib/llm-stream", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-stream")>()
  return {
    ...actual,
    streamChatManaged: mocks.streamChatManaged,
  }
})

vi.mock("@/lib/novel/de-ai", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/de-ai")>()
  return {
    ...actual,
    finalizeStructuredMarkdownMessage: mocks.finalizeStructuredMarkdownMessage,
    repairMarkdownFormatWithAi: mocks.repairMarkdownFormatWithAi,
  }
})
vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    runDeepOutlineGeneration: mocks.runDeepOutlineGeneration,
  }
})
vi.mock("@/lib/novel/tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/tools")>()
  return {
    ...actual,
    resolveNovelModel: mocks.resolveNovelModel,
  }
})

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: mocks.hasUsableLlm,
}))

vi.mock("@/lib/web-research", () => ({
  shouldUseWebResearch: mocks.shouldUseWebResearch,
  collectWebResearch: mocks.collectWebResearch,
  buildWebResearchContext: mocks.buildWebResearchContext,
}))

vi.mock("@/lib/novel/agent", () => ({
  detectEditIntent: mocks.detectEditIntent,
  buildAgentSystemSuffix: mocks.buildAgentSystemSuffix,
  parseAgentResponse: mocks.parseAgentResponse,
  readScopeFileContents: mocks.readScopeFileContents,
  applyFileEdits: mocks.applyFileEdits,
  undoFileEdit: mocks.undoFileEdit,
}))

vi.mock("@/components/chat/file-edit-preview", () => ({
  FileEditPreview: ({
    edits,
    onApply,
    onUndo,
    results,
  }: {
    edits: Array<Record<string, unknown>>
    onApply: (e: Array<Record<string, unknown>>) => Promise<unknown[]>
    onUndo: (r: Record<string, unknown>) => Promise<boolean>
    results: Array<Record<string, unknown>>
  }) => (
    <div data-testid="mock-file-edit-preview">
      <button type="button" data-testid="mock-apply-edits" onClick={() => void onApply(edits)}>
        apply
      </button>
      <button
        type="button"
        data-testid="mock-undo-edit"
        onClick={() => void onUndo(results[0] ?? { path: "a.md", ok: true })}
      >
        undo
      </button>
    </div>
  ),
}))

vi.mock("@/components/novel/unpack-outline-dialog", () => ({
  UnpackOutlineDialog: ({
    open,
    onOpenChange,
  }: {
    open: boolean
    onOpenChange: (next: boolean) => void
  }) => (
    <div data-testid="mock-unpack-dialog" data-open={String(open)}>
      <button type="button" data-testid="mock-unpack-open-true" onClick={() => onOpenChange(true)}>
        keep-open
      </button>
      <button type="button" data-testid="mock-unpack-open-false" onClick={() => onOpenChange(false)}>
        close
      </button>
    </div>
  ),
}))

vi.mock("@/components/chat/chat-input", () => ({
  ChatInput: ({
    onSend,
    onStop,
    value,
    onChange,
  }: {
    onSend: (text: string) => void
    onStop: () => void
    value: string
    onChange: (v: string) => void
  }) => (
    <div>
      <input
        data-testid="mock-chat-input"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
      <button type="button" data-testid="mock-chat-send" onClick={() => onSend(value || "请写大纲")}>
        send
      </button>
      <button type="button" data-testid="mock-chat-stop" onClick={onStop}>
        stop
      </button>
    </div>
  ),
}))

vi.mock("@/components/chat/chat-dock-controls", () => ({
  ChatDockControls: () => null,
}))

import { OutlineChatPanel } from "./outline-chat-panel"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe("OutlineChatPanel ratchet w2", () => {
  beforeEach(() => {
    setupDomGlobals({ scrollTo: true })
    vi.clearAllMocks()
    mocks.wikiState.project = { id: "p1", name: "Book", path: "E:/Novel" }
    mocks.outlineState.conversations = [
      {
        id: "c1",
        title: "大纲会话",
        createdAt: 1,
        messages: [
          { id: "m1", role: "user", content: "生成主线" },
          { id: "m2", role: "assistant", content: "修改结果" },
        ],
      },
    ]
    mocks.outlineState.activeConversationId = "c1"
    mocks.outlineState.streamingContent = ""
    mocks.outlineState.isStreaming = false
    mocks.outlineState.loaded = true
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.detectEditIntent.mockReturnValue(false)
    mocks.shouldUseWebResearch.mockReturnValue(false)
    mocks.parseAgentResponse.mockImplementation((text: string) => ({
      textContent: text,
      edits: [],
      hasEdits: false,
    }))
    mocks.finalizeStructuredMarkdownMessage.mockImplementation(async (c: string) => c)
  })

  afterEach(() => {
    cleanup()
  })

  it("covers handleUndoEdit (ok=true and ok=false) and UnpackOutlineDialog onOpenChange(true)", async () => {
    mocks.parseAgentResponse.mockReturnValue({
      textContent: "编辑建议",
      edits: [{ path: "wiki/outlines/a.md", action: "edit" }],
      hasEdits: true,
    })

    render(<OutlineChatPanel onClose={vi.fn()} />)

    // Apply edits first
    fireEvent.click(screen.getByTestId("mock-apply-edits"))
    await waitFor(() => {
      expect(mocks.applyFileEdits).toHaveBeenCalledTimes(1)
      expect(mocks.refreshProjectState).toHaveBeenCalledTimes(1)
    })

    // Undo returning true -> calls refreshProjectState (L199#0)
    mocks.undoFileEdit.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("mock-undo-edit"))
    await waitFor(() => {
      expect(mocks.undoFileEdit).toHaveBeenCalledTimes(1)
      expect(mocks.refreshProjectState).toHaveBeenCalledTimes(2)
    })

    // Undo returning false -> skips refreshProjectState (L199#1)
    mocks.undoFileEdit.mockResolvedValueOnce(false)
    fireEvent.click(screen.getByTestId("mock-undo-edit"))
    await waitFor(() => {
      expect(mocks.undoFileEdit).toHaveBeenCalledTimes(2)
    })
    expect(mocks.refreshProjectState).toHaveBeenCalledTimes(2)

    // Trigger UnpackOutlineDialog onOpenChange(true) (L1057#1)
    fireEvent.click(screen.getByText("解构铺排章节"))
    expect(screen.getByTestId("mock-unpack-dialog")).toHaveAttribute("data-open", "true")
    fireEvent.click(screen.getByTestId("mock-unpack-open-true"))
    expect(screen.getByTestId("mock-unpack-dialog")).toHaveAttribute("data-open", "true")
    fireEvent.click(screen.getByTestId("mock-unpack-open-false"))
    expect(screen.getByTestId("mock-unpack-dialog")).toHaveAttribute("data-open", "false")
  })

  it("covers AbortError before assistantAdded (L359, L379#1, L590#1) and cancellation across send flow stages", async () => {
    // 1. AbortError thrown during assembleOutlineContextWithWeb before assistantAdded
    mocks.shouldUseWebResearch.mockReturnValueOnce(true)
    const abortErr = Object.assign(new Error("user aborted"), { name: "AbortError" })
    mocks.collectWebResearch.mockRejectedValueOnce(abortErr)

    render(<OutlineChatPanel onClose={vi.fn()} />)
    fireEvent.click(screen.getByTestId("mock-chat-send"))
    await waitFor(() => {
      expect(mocks.collectWebResearch).toHaveBeenCalledTimes(1)
    })
    // removeLastMessage was NOT called because assistantAdded was false (L590#1 + L379#1)
    expect(mocks.removeLastMessage).not.toHaveBeenCalled()

    // 2. Stop during assembleOutlineContextWithWeb -> hits L510#1 (assistantAdded=false) & L533
    const ctxDef = deferred<Array<{ name: string; path: string; is_dir: boolean }>>()
    mocks.listDirectory.mockReturnValueOnce(ctxDef.promise)
    fireEvent.click(screen.getByTestId("mock-chat-send"))
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByTestId("mock-chat-stop"))
    await act(async () => {
      ctxDef.resolve([])
      await Promise.resolve()
      await Promise.resolve()
    })

    // 3. Stop during resolveOutlineEditIntentPayload -> hits L536
    const scopeDef = deferred<Array<{ name: string; content: string }>>()
    mocks.detectEditIntent.mockReturnValueOnce(true)
    mocks.readScopeFileContents.mockReturnValueOnce(scopeDef.promise)
    fireEvent.click(screen.getByTestId("mock-chat-send"))
    await waitFor(() => {
      expect(mocks.readScopeFileContents).toHaveBeenCalledTimes(1)
    })
    fireEvent.click(screen.getByTestId("mock-chat-stop"))
    await act(async () => {
      scopeDef.resolve([])
      await Promise.resolve()
      await Promise.resolve()
    })

    // 4. Edit-intent stream receives late token after stop -> hits L540 and L570
    const editStreamDef = deferred<void>()
    let savedOnToken: ((token: string) => void) | undefined
    mocks.detectEditIntent.mockReturnValueOnce(true)
    mocks.readScopeFileContents.mockResolvedValueOnce([])
    mocks.streamChatManaged.mockImplementationOnce(
      async (_cfg: unknown, _msgs: unknown, cbs: { onToken?: (t: string) => void }) => {
        savedOnToken = cbs.onToken
        await editStreamDef.promise
      },
    )
    fireEvent.click(screen.getByTestId("mock-chat-send"))
    await waitFor(() => {
      expect(mocks.streamChatManaged).toHaveBeenCalledTimes(1)
    })
    fireEvent.click(screen.getByTestId("mock-chat-stop"))
    savedOnToken?.("late token")
    await act(async () => {
      editStreamDef.resolve()
      await Promise.resolve()
      await Promise.resolve()
    })

    // 5. Stop during finalizeStructuredMarkdownMessage -> hits L578
    const finalizeDef = deferred<string>()
    mocks.detectEditIntent.mockReturnValueOnce(false)
    mocks.runDeepOutlineGeneration.mockResolvedValueOnce({ finalContent: "ok" })
    mocks.finalizeStructuredMarkdownMessage.mockReturnValueOnce(finalizeDef.promise)
    fireEvent.click(screen.getByTestId("mock-chat-send"))
    await waitFor(() => {
      expect(mocks.finalizeStructuredMarkdownMessage).toHaveBeenCalledTimes(1)
    })
    fireEvent.click(screen.getByTestId("mock-chat-stop"))
    await act(async () => {
      finalizeDef.resolve("finalized")
      await Promise.resolve()
      await Promise.resolve()
    })
  })

  it("covers regenerate flow cancellation, late deep callback, finalized catch, and error before assistantAdded", async () => {
    render(<OutlineChatPanel onClose={vi.fn()} />)

    // 1. Stop during regenerate loadOutlineContext -> hits L621 & L660#1
    const ctxDef = deferred<Array<{ name: string; path: string; is_dir: boolean }>>()
    mocks.listDirectory.mockReturnValueOnce(ctxDef.promise)
    fireEvent.click(screen.getByText("重新生成"))
    await act(async () => {
      await Promise.resolve()
    })
    fireEvent.click(screen.getByTestId("mock-chat-stop"))
    await act(async () => {
      ctxDef.resolve([])
      await Promise.resolve()
      await Promise.resolve()
    })

    // 2. Regenerate: stop while runDeepOutlineGeneration is running, fire late callback (L627), then resolve (L645)
    mocks.outlineState.conversations[0].messages = [
      { id: "m1", role: "user", content: "生成主线" },
      { id: "m2", role: "assistant", content: "旧回复" },
    ]
    const deepDef1 = deferred<unknown>()
    let savedFinalCb: ((c: string) => void) | undefined
    mocks.runDeepOutlineGeneration.mockImplementationOnce(
      async (_input: unknown, cbs?: { onFinalContent?: (c: string) => void }) => {
        savedFinalCb = cbs?.onFinalContent
        await deepDef1.promise
      },
    )
    fireEvent.click(screen.getByText("重新生成"))
    await waitFor(() => {
      expect(mocks.runDeepOutlineGeneration).toHaveBeenCalledTimes(1)
    })
    fireEvent.click(screen.getByTestId("mock-chat-stop"))
    savedFinalCb?.("late-chunk")
    await act(async () => {
      deepDef1.resolve({ finalContent: "done" })
      await Promise.resolve()
      await Promise.resolve()
    })

    // 3. Regenerate: stop while runDeepOutlineGeneration is running, then reject -> hits L650 (if (stream.finalized) return)
    mocks.outlineState.conversations[0].messages = [
      { id: "m1", role: "user", content: "生成主线" },
      { id: "m2", role: "assistant", content: "旧回复" },
    ]
    const deepDef2 = deferred<unknown>()
    mocks.runDeepOutlineGeneration.mockImplementationOnce(async () => {
      await deepDef2.promise
    })
    fireEvent.click(screen.getByText("重新生成"))
    await waitFor(() => {
      expect(mocks.runDeepOutlineGeneration).toHaveBeenCalledTimes(2)
    })
    fireEvent.click(screen.getByTestId("mock-chat-stop"))
    await act(async () => {
      deepDef2.reject(new Error("aborted late"))
      await Promise.resolve()
      await Promise.resolve()
    })

    // 4. Regenerate: format catch in loadOutlineContext (L60, L91) + throw before assistantAdded (L657#1)
    mocks.outlineState.conversations[0].messages = [
      { id: "m1", role: "user", content: "生成主线" },
      { id: "m2", role: "assistant", content: "旧回复" },
    ]
    mocks.listDirectory.mockImplementation(async (dir: string) => {
      if (dir.endsWith("/outlines")) return [{ name: "o1.md", path: `${dir}/o1.md`, is_dir: false }]
      if (dir.endsWith("/chapters")) return [{ name: "ch1.md", path: `${dir}/ch1.md`, is_dir: false }]
      return []
    })
    mocks.readFile.mockResolvedValue(null as unknown as string)
    mocks.addMessage.mockImplementationOnce(() => {
      throw new Error("addMessage boom before assistantAdded")
    })
    fireEvent.click(screen.getByText("重新生成"))
    await waitFor(() => {
      expect(mocks.replaceLastAssistant).toHaveBeenCalled()
    })
  })

  it("covers auto-scroll skip when userScrolledUpRef is true (L416)", async () => {
    let rafCallback: FrameRequestCallback | null = null
    const rafSpy = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCallback = cb
      return 1
    })
    const { container, rerender } = render(<OutlineChatPanel onClose={vi.fn()} />)
    const scrollEl = container.querySelector(".overflow-y-auto") as HTMLDivElement
    expect(scrollEl).toBeTruthy()
    Object.defineProperty(scrollEl, "scrollHeight", { value: 1000, configurable: true })
    Object.defineProperty(scrollEl, "clientHeight", { value: 200, configurable: true })
    scrollEl.scrollTop = 800
    fireEvent.scroll(scrollEl)
    if (rafCallback) (rafCallback as FrameRequestCallback)(0)

    // Scroll UP -> sets userScrolledUpRef.current = true
    scrollEl.scrollTop = 100
    fireEvent.scroll(scrollEl)
    if (rafCallback) (rafCallback as FrameRequestCallback)(16)

    // Add new message -> useEffect runs with userScrolledUpRef.current === true (hits L416)
    mocks.outlineState.conversations = [
      {
        ...mocks.outlineState.conversations[0],
        messages: [
          ...mocks.outlineState.conversations[0].messages,
          { id: "m3", role: "user", content: "追加问题" },
        ],
      },
    ]
    rerender(<OutlineChatPanel onClose={vi.fn()} />)
    expect(scrollEl.scrollTop).toBe(100)
    rafSpy.mockRestore()
  })
})
