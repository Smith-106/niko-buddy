import { afterEach, describe, expect, it, vi } from "vitest"
import {
  getActivityStorePort,
  getBookAnalysisStorePort,
  getChatStorePort,
  getFileSyncStorePort,
  getImportProgressStorePort,
  getNovelHostPorts,
  getOptionalWikiState,
  getOutlineChatStorePort,
  getOutlineGenerationStorePort,
  getReviewStorePort,
  getWikiStorePort,
  isNovelHostPortsRegistered,
  registerNovelHostPorts,
  resetNovelHostPortsForTest,
  type NovelHostPorts,
} from "./host-port"

function makeFakePorts(): NovelHostPorts {
  return {
    wikiStore: {
      getState: vi.fn() as unknown as NovelHostPorts["wikiStore"]["getState"],
      setState: vi.fn(),
    },
    bookAnalysisStore: {
      getState: () => ({ tasks: [], reset: () => {} }),
      subscribe: () => () => {},
    },
    outlineChatStore: {
      getState: () => ({
        loaded: true,
        loadFromDisk: async () => {},
        conversations: [],
      }),
    },
    outlineGenerationStore: {
      getState: () => ({
        tasks: [],
        createTask: () => "t1",
        updateTask: () => {},
      }),
    },
    importProgressStore: {
      getState: () => ({
        startTask: () => "imp-1",
        finishTask: () => {},
      }),
    },
    chatStore: {
      getState: () => ({
        conversations: [],
        activeConversationId: null,
        messages: [],
        streamingContents: {},
        mode: "chat",
        ingestSource: null,
        maxHistoryMessages: 50,
        setMode: () => {},
        setIngestSource: () => {},
        clearMessages: () => {},
        clearStreaming: () => {},
        addMessage: () => {},
        startStreaming: () => {},
        appendStreamToken: () => {},
        finalizeStream: () => {},
        setMessages: () => {},
        setConversations: () => {},
      }),
      setState: () => {},
      subscribe: () => () => {},
    },
    reviewStore: {
      getState: () => ({
        items: [],
        novelReviewEntries: [],
        addItem: () => {},
        addItems: () => {},
        setItems: () => {},
        resolveItem: () => {},
        dismissItem: () => {},
        clearResolved: () => {},
        addNovelReviewEntry: () => {},
        dismissNovelReviewEntry: () => {},
        clearNovelReviewEntries: () => {},
      }),
      setState: () => {},
      subscribe: () => () => {},
    },
    activityStore: {
      getState: () => ({
        items: [],
        addItem: () => "act-1",
        updateItem: () => {},
        appendDetail: () => {},
        clearDone: () => {},
      }),
      setState: () => {},
    },
    fileSyncStore: {
      getState: () => ({
        tasks: [],
        running: false,
        lastError: null,
        setRunning: () => {},
        setLastError: () => {},
        setTasks: () => {},
        clear: () => {},
      }),
    },
  }
}

describe("host-port", () => {
  afterEach(() => {
    resetNovelHostPortsForTest()
  })

  it("throws contextual errors before registration or when a port is omitted", () => {
    resetNovelHostPortsForTest()
    expect(isNovelHostPortsRegistered()).toBe(false)
    expect(getOptionalWikiState()).toBeUndefined()
    expect(() => getNovelHostPorts()).toThrow(/NovelHostPorts has not been registered/)
    expect(() => getWikiStorePort()).toThrow(/NovelHostPorts has not been registered/)

    registerNovelHostPorts({ wikiStore: makeFakePorts().wikiStore })
    expect(isNovelHostPortsRegistered()).toBe(true)
    expect(getWikiStorePort()).toBeDefined()
    expect(getOptionalWikiState()).toBeUndefined()
    expect(() => getBookAnalysisStorePort()).toThrow(/NovelHostPorts\.bookAnalysisStore is not registered/)
    expect(() => getOutlineChatStorePort()).toThrow(/NovelHostPorts\.outlineChatStore is not registered/)
    expect(() => getOutlineGenerationStorePort()).toThrow(/NovelHostPorts\.outlineGenerationStore is not registered/)
    expect(() => getImportProgressStorePort()).toThrow(/NovelHostPorts\.importProgressStore is not registered/)
    expect(() => getChatStorePort()).toThrow(/NovelHostPorts\.chatStore is not registered/)
    expect(() => getReviewStorePort()).toThrow(/NovelHostPorts\.reviewStore is not registered/)
    expect(() => getActivityStorePort()).toThrow(/NovelHostPorts\.activityStore is not registered/)
    expect(() => getFileSyncStorePort()).toThrow(/NovelHostPorts\.fileSyncStore is not registered/)
  })

  it("registers, overwrites, returns all typed store ports, and resets cleanly", () => {
    const first = makeFakePorts()
    const second = makeFakePorts()

    registerNovelHostPorts(first)
    expect(getNovelHostPorts()).toEqual(first)
    expect(getWikiStorePort()).toBe(first.wikiStore)
    expect(getBookAnalysisStorePort()).toBe(first.bookAnalysisStore)
    expect(getOutlineChatStorePort()).toBe(first.outlineChatStore)
    expect(getOutlineGenerationStorePort()).toBe(first.outlineGenerationStore)
    expect(getImportProgressStorePort()).toBe(first.importProgressStore)
    expect(getChatStorePort()).toBe(first.chatStore)
    expect(getReviewStorePort()).toBe(first.reviewStore)
    expect(getActivityStorePort()).toBe(first.activityStore)
    expect(getFileSyncStorePort()).toBe(first.fileSyncStore)

    registerNovelHostPorts(second)
    expect(getWikiStorePort()).toBe(second.wikiStore)

    resetNovelHostPortsForTest()
    expect(isNovelHostPortsRegistered()).toBe(false)
  })
})
