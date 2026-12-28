// @vitest-environment jsdom
/**
 * W4D4 coverage campaign — WritingWorkspace 全口径 100%。
 * 所有 store / 外部依赖均 vi.mock，参考 src/App.spec.tsx 的 vi.hoisted 可写 state 模式。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
  setupDomGlobals,
} from "@/test-helpers/component-test-utils"
import { WritingWorkspace } from "./writing-workspace"
import type { PreviewPanelAdoptionStart, PreviewPanelWriteGate } from "./preview-panel"
import { getChapterWriteCoordinator, resetChapterWriteCoordinator } from "./preview-panel-helpers"
import { clearMainControlTabHandoff, peekMainControlTabHandoff } from "@/components/novel/main-control-handoff"
import { useAntigravityAcpStore } from "@/stores/antigravity-acp-store"
import type { ForeshadowingStore } from "@/lib/novel/memory"
import zhLocale from "@/i18n/zh.json"

function lookupZhLocale(key: string): string | undefined {
  let cur: unknown = zhLocale
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" ? cur : undefined
}

const mocks = vi.hoisted(() => {
  const wikiState: {
    chatExpanded: boolean
    chatDockPosition: "bottom" | "right"
    project: { path: string } | null
    novelConfig: { preWriteGateMode: "warn"; enableUserMcpTools?: boolean }
    offlineMode: boolean
    focusMode: boolean
    setFocusMode: (v: boolean) => void
    setActiveView: (v: string) => void
    setActiveSettingsCategory: (c: string) => void
    setSelectedFile: (p: string | null) => void
    fileTree: Array<{ name: string; path: string; is_dir: boolean }>
    setFileTree: (tree: Array<{ name: string; path: string; is_dir: boolean }>) => void
    selectedFile: string | null
    fileContent: string
    dataVersion: number
    bumpDataVersion: () => void
    finalChapterSave: {
      filePath: string
      projectPath: string
      saving: boolean
      phase: "saving" | "saved" | "ingested" | null
    } | null
  } = {
    chatExpanded: false,
    chatDockPosition: "bottom",
    // 写作工具抽屉（PDF 导出 / 批量替换）读取这三项，mock 形状需与真实 store 一致
    project: null,
    novelConfig: { preWriteGateMode: "warn" },
    offlineMode: false,
    focusMode: false,
    setFocusMode: vi.fn((v: boolean) => {
      mocks.wikiState.focusMode = v
    }),
    setActiveView: vi.fn((_v: string) => {}),
    setActiveSettingsCategory: vi.fn((_c: string) => {}),
    setSelectedFile: vi.fn((_p: string | null) => {}),
    fileTree: [],
    setFileTree: vi.fn((tree: Array<{ name: string; path: string; is_dir: boolean }>) => {
      mocks.wikiState.fileTree = tree
    }),
    selectedFile: null,
    fileContent: "",
    dataVersion: 0,
    bumpDataVersion: vi.fn(() => {
      mocks.wikiState.dataVersion += 1
    }),
    finalChapterSave: null,
  }
  return {
    wikiState,
    t: vi.fn((key: string, opts?: Record<string, unknown> | string) => {
      if (key === "novel.chapter.savingAsFinal" || key === "novel.chapter.savedAsFinal") {
        return key
      }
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
    }),
  }
})

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (selector: (s: typeof mocks.wikiState) => unknown) => selector(mocks.wikiState),
        { getState: () => mocks.wikiState },
      ),
    
  }
})

// 编辑区采纳写入门桩：真实组件 begin/abort 的语义在 preview-panel.spec.tsx 里验，
// 这里只验写作台对它的调用时序（先静默 → 再采纳 → 最后下发令牌）与失败/阻塞口径。
const gateMock = vi.hoisted(() => ({
  begin: vi.fn(async (_path: string, _owner?: object): Promise<PreviewPanelAdoptionStart> => ({ status: "idle", lease: null })),
  abort: vi.fn(),
}))

const previewLifecycle = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }))

vi.mock("./preview-panel", async () => {
  const { useEffect } = await import("react")
  return {
    // 只模拟「挂载时把采纳写入门登记给写作台」这一个契约；begin/abort 由各用例的桩决定。
    // （真实组件用 effect 登记；mock 在渲染时直接赋值，注册时机对调用方不可见。）
    PreviewPanel: ({ adoptionRefreshToken, adoptionRefreshPath, writeGateRef }: {
      adoptionRefreshToken?: number
      adoptionRefreshPath?: string
      writeGateRef?: { current: PreviewPanelWriteGate | null }
    }) => {
      if (writeGateRef) writeGateRef.current = gateMock
      useEffect(() => {
        previewLifecycle.mounts += 1
        return () => {
          previewLifecycle.unmounts += 1
        }
      }, [])
      return (
        <div
          data-testid="preview-panel"
          data-adoption-refresh={String(adoptionRefreshToken ?? "none")}
          data-adoption-path={adoptionRefreshPath ?? "none"}
        >
          preview
        </div>
      )
    },
  }
})

vi.mock("@/components/novel/foreshadowing-panel", () => ({
  ForeshadowingPanel: () => <div data-testid="foreshadowing-panel">foreshadow</div>,
}))

vi.mock("./workspace-outline-dock", () => ({
  WorkspaceOutlineDock: () => <div data-testid="workspace-outline-dock">outline</div>,
}))

vi.mock("@/components/search/search-view", () => ({
  SearchView: ({ onClose, onOpenFile }: { onClose?: () => void; onOpenFile?: (p: { path: string }) => void }) => (
    <div data-testid="search-view">
      search
      <button type="button" data-testid="search-mock-close" onClick={() => onClose?.()}>close</button>
      <button type="button" data-testid="search-mock-open" onClick={() => onOpenFile?.({ path: "/mock/opened.md" })}>open</button>
    </div>
  ),
}))

// 采纳失败的向外传递面：真实 Dock 会把错误变成「没有写入正式章」的回执，
// mock 不渲染文案，用这个 spy 观察同一个错误被上抛了。
const dockMocks = vi.hoisted(() => ({
  confirmError: vi.fn(),
  inlineGenerateResult: vi.fn(),
  inlineGateResult: vi.fn(),
  approvePendingResult: vi.fn(),
  rejectPendingResult: vi.fn(),
}))

vi.mock("./chapter-draft-dock", () => ({
  ChapterDraftDock: ({
    onAdopted,
    onGenerateDraft,
    onOpenMemory,
    onOpenGateRerun,
    onOpenExtractSettings,
    onOpenSnapshotIngest,
    onRunInlineGenerate,
    onRunInlineGateReview,
    pendingApprovals = [],
    busyApprovalCallId = null,
    onApprovePendingWrite,
    onRejectPendingWrite,
    adoptAndIngest,
  }: {
    onAdopted?: (p: string) => void
    onGenerateDraft?: () => void
    onOpenMemory?: () => void
    onRunInlineGenerate?: (goal: string) => Promise<unknown>
    onRunInlineGateReview?: (draft: { id: string; chapterName: string; content: string; createdAt: string; status: "ready" }) => Promise<unknown>
    onOpenGateRerun?: () => void
    onOpenExtractSettings?: () => void
    onOpenSnapshotIngest?: () => void
    pendingApprovals?: Array<{ callId: string; name: string; params: Record<string, unknown>; status: string; preview?: string; at: number }>
    busyApprovalCallId?: string | null
    onApprovePendingWrite?: (step: { callId: string; name: string; params: Record<string, unknown>; status: string; preview?: string; at: number }) => Promise<unknown>
    onRejectPendingWrite?: (step: { callId: string; name: string; params: Record<string, unknown>; status: string; preview?: string; at: number }) => Promise<unknown>
    adoptAndIngest?: (input: {
      projectPath: string
      draftId: string
      chapterName?: string
      chapterNumber?: number
      formalChapterPath: string
      onAcceptSettled?: () => void
    }) => Promise<{ formalChapterPath: string; ingest: string }>
  }) => (
    <div
      data-testid="chapter-draft-dock"
      data-pending-count={String(pendingApprovals.length)}
      data-busy-approval={busyApprovalCallId ?? ""}
    >
      dock
      <button type="button" data-testid="draft-mock-adopt" onClick={() => onAdopted?.("/mock/adopted.md")}>adopt</button>
      <button
        type="button"
        data-testid="draft-mock-confirm"
        onClick={() => {
          // 只驱动「第二步确认」通道；第一步（点采纳）不触发任何写入准备工作。
          void adoptAndIngest?.({
            projectPath: "C:/novels/demo",
            draftId: "d1",
            chapterName: "第01章",
            formalChapterPath: "/mock/adopted.md",
          }).then((outcome) => onAdopted?.(outcome.formalChapterPath), (error: unknown) => dockMocks.confirmError(error))
        }}
      >
        confirm
      </button>
      <button type="button" data-testid="draft-mock-generate" onClick={() => onGenerateDraft?.()}>generate</button>
      <button type="button" data-testid="draft-mock-memory" onClick={() => onOpenMemory?.()}>memory</button>
      <button type="button" data-testid="draft-mock-gate-rerun" onClick={() => onOpenGateRerun?.()}>gate-rerun</button>
      <button
        type="button"
        data-testid="draft-mock-open-extract-settings"
        onClick={() => onOpenExtractSettings?.()}
      >
        open-extract-settings
      </button>
      <button
        type="button"
        data-testid="draft-mock-open-snapshot-ingest"
        onClick={() => onOpenSnapshotIngest?.()}
      >
        open-snapshot-ingest
      </button>
      <button
        type="button"
        data-testid="draft-mock-inline-generate"
        onClick={() => {
          void onRunInlineGenerate?.("原地写下一章").then((res) => dockMocks.inlineGenerateResult(res))
        }}
      >
        inline-generate
      </button>
      <button
        type="button"
        data-testid="draft-mock-inline-gate"
        onClick={() => {
          void onRunInlineGateReview?.({
            id: "d-inline-1",
            chapterName: "第02章 暗潮",
            content: "正文",
            createdAt: "2026-11-29T00:00:00Z",
            status: "ready",
          }).then((res) => dockMocks.inlineGateResult(res))
        }}
      >
        inline-gate
      </button>
      <button
        type="button"
        data-testid="draft-mock-approve-first"
        onClick={() => {
          const first = pendingApprovals[0]
          if (!first) return
          void onApprovePendingWrite?.(first).then((res) => dockMocks.approvePendingResult(res))
        }}
      >
        approve-first
      </button>
      <button
        type="button"
        data-testid="draft-mock-reject-first"
        onClick={() => {
          const first = pendingApprovals[0]
          if (!first) return
          void onRejectPendingWrite?.(first).then((res) => dockMocks.rejectPendingResult(res))
        }}
      >
        reject-first
      </button>
    </div>
  ),
}))

vi.mock("@/components/novel/campaign-dashboard-dialog", () => ({
  CampaignDashboardDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="campaign-dialog">campaign</div> : null,
}))

vi.mock("@/components/novel/antigravity-snapshot-ingest-dialog", () => ({
  AntigravitySnapshotIngestDialog: ({
    open,
    projectPath,
    defaultChapterPath,
    onOpenChange,
    onPrefillPrompt,
    onCommitted,
  }: {
    open: boolean
    projectPath: string
    defaultChapterPath?: string | null
    onOpenChange: (next: boolean) => void
    onPrefillPrompt?: (prompt: string) => void
    onCommitted?: () => void
  }) =>
    open ? (
      <div
        data-testid="workspace-snapshot-ingest-dialog"
        data-project-path={projectPath}
        data-default-chapter={defaultChapterPath ?? ""}
      >
        <button
          type="button"
          data-testid="workspace-snapshot-mock-commit"
          onClick={() => onCommitted?.()}
        >
          commit
        </button>
        <button
          type="button"
          data-testid="workspace-snapshot-mock-prefill"
          onClick={() => onPrefillPrompt?.("回填第1章快照")}
        >
          prefill
        </button>
        <button
          type="button"
          data-testid="workspace-snapshot-mock-close"
          onClick={() => onOpenChange(false)}
        >
          close
        </button>
      </div>
    ) : null,
}))

// The lazy ChatPanel is loaded via `await import("@/components/chat/chat-panel")`.
vi.mock("@/components/chat/chat-panel", () => ({
  ChatPanel: () => <div data-testid="chat-panel">chat</div>,
}))

const fsMocks = vi.hoisted(() => ({
  fileExists: vi.fn(async (_path: string) => true),
  getFileModifiedTime: vi.fn(async (_path: string) => 0),
  listDirectory: vi.fn(async (_path: string) => [] as Array<{ name: string; path: string; is_dir: boolean }>),
}))
vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: fsMocks.fileExists,
    getFileModifiedTime: fsMocks.getFileModifiedTime,
    listDirectory: fsMocks.listDirectory,
  }
})

const novelMocks = vi.hoisted(() => ({
  loadForeshadowingTracker: vi.fn(async (_path: string): Promise<ForeshadowingStore> => {
    throw new Error("not mocked")
  }),
  // 采纳链：只在「写入次序」用例里替换成可观察的桩，其余用例不触发采纳。
  acceptDraftAndIngest: vi.fn(),
  createMainControlAcceptSeam: vi.fn(),
  runMainControlAgent: vi.fn(),
  createMainControlQualityDeps: vi.fn(),
  resolveDeepChapterRunner: vi.fn(),
  rerunMainControlGates: vi.fn(),
}))
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    createMainControlAcceptSeam: novelMocks.createMainControlAcceptSeam,
    runMainControlAgent: novelMocks.runMainControlAgent,
    createMainControlQualityDeps: novelMocks.createMainControlQualityDeps,
    resolveDeepChapterRunner: novelMocks.resolveDeepChapterRunner,
    rerunMainControlGates: novelMocks.rerunMainControlGates,
  }
})
vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    loadForeshadowingTracker: novelMocks.loadForeshadowingTracker,
    analyzeForeshadowingDebt: vi.fn(actual.analyzeForeshadowingDebt),
  }
})
vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    acceptDraftAndIngest: novelMocks.acceptDraftAndIngest,
  }
})

afterEach(() => {
  cleanup()
  clearMainControlTabHandoff()
  localStorage.clear()
  document.body.style.cursor = ""
  document.body.style.userSelect = ""
  delete document.body.dataset.panelResizing
})

beforeEach(() => {
  setupDomGlobals()
  resetChapterWriteCoordinator()
  clearMainControlTabHandoff()
  previewLifecycle.mounts = 0
  previewLifecycle.unmounts = 0
  mocks.wikiState.chatExpanded = false
  mocks.wikiState.chatDockPosition = "bottom"
  mocks.wikiState.project = null
  mocks.wikiState.novelConfig = { preWriteGateMode: "warn" }
  mocks.wikiState.offlineMode = false
  mocks.wikiState.dataVersion = 0
  mocks.wikiState.focusMode = false
  mocks.wikiState.selectedFile = null
  mocks.wikiState.fileTree = []
  mocks.wikiState.fileContent = ""
  mocks.wikiState.finalChapterSave = null
  useAntigravityAcpStore.getState().reset()
  vi.clearAllMocks()
  novelMocks.loadForeshadowingTracker.mockRejectedValue(new Error("not mocked"))
  // 采纳链默认：只把目标路径透传给注入的 accept（不写盘、不调模型），时序由用例外层观察。
  novelMocks.acceptDraftAndIngest.mockImplementation(async (input: {
    formalChapterPath: string
    accept: (path: string) => Promise<void>
  }) => {
    await input.accept(input.formalChapterPath)
    return { formalChapterPath: input.formalChapterPath, ingest: "skipped-config" }
  })
  novelMocks.createMainControlAcceptSeam.mockImplementation(() => async () => {})
  novelMocks.createMainControlQualityDeps.mockReturnValue({ scoreChapter: vi.fn(), reviseChapter: vi.fn() })
  novelMocks.resolveDeepChapterRunner.mockResolvedValue(undefined)
  novelMocks.runMainControlAgent.mockResolvedValue({ ok: true, finalText: "", steps: [], drafts: [], roundsUsed: 0 })
  novelMocks.rerunMainControlGates.mockResolvedValue({ overall: "pass", adoptionGate: "passed" })
  gateMock.begin.mockResolvedValue({ status: "idle", lease: null })
  gateMock.abort.mockReset()
  fsMocks.fileExists.mockResolvedValue(true)
  fsMocks.getFileModifiedTime.mockResolvedValue(0)
  fsMocks.listDirectory.mockResolvedValue([])
  localStorage.clear()
})

/** Root div of the component = the containerRef element. */
function rootContainer(): HTMLElement {
  const el = document.body.querySelector("div.flex.h-full") as HTMLElement
  if (!el) throw new Error("container div not found")
  return el
}

function mockRect(el: HTMLElement, rect: { bottom: number; right: number }): void {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    bottom: rect.bottom,
    right: rect.right,
    top: 0,
    left: 0,
    width: rect.right,
    height: rect.bottom,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  } as DOMRect)
}

describe("WritingWorkspace — 专注模式最小 AI", () => {
  it("专注模式收起工具按钮与章节侧柜，保留底部状态条", async () => {
    mocks.wikiState.project = { path: "/proj" }
    mocks.wikiState.focusMode = true
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    render(<WritingWorkspace />)
    expect(screen.getByTestId("preview-panel")).toBeInTheDocument()
    expect(screen.getByTestId("focus-ai-strip")).toBeInTheDocument()
    expect(screen.queryByTestId("workspace-tools-toggle-pdf")).not.toBeInTheDocument()
    expect(screen.queryByTestId("workspace-chapter-dock")).not.toBeInTheDocument()
    expect(screen.queryByTestId("chat-panel")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("focus-ai-toggle"))
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
  })

  it("Zen 开关常驻工具条，点击切换 focusMode", async () => {
    mocks.wikiState.project = { path: "/proj" }
    mocks.wikiState.focusMode = false
    const setFocusMode = mocks.wikiState.setFocusMode as unknown as ReturnType<typeof vi.fn>
    setFocusMode.mockClear()
    render(<WritingWorkspace />)
    const zen = screen.getByTestId("workspace-zen-toggle")
    expect(zen.getAttribute("aria-pressed")).toBe("false")
    fireEvent.click(zen)
    expect(setFocusMode).toHaveBeenCalledWith(true)
  })

  it("专注模式正文居中 max-w-4xl 阅读版心", () => {
    mocks.wikiState.project = { path: "/proj" }
    mocks.wikiState.focusMode = true
    render(<WritingWorkspace />)
    const centered = document.querySelector(".max-w-4xl")
    expect(centered).toBeTruthy()
    expect(screen.getByTestId("workspace-zen-toggle").getAttribute("aria-pressed")).toBe("true")
  })
})

describe("WritingWorkspace", () => {
  it("聊天关闭时只渲染 PreviewPanel（无 dock 分支）", async () => {
    render(<WritingWorkspace />)
    expect(screen.getByTestId("preview-panel")).toBeInTheDocument()
    expect(screen.queryByTestId("chat-panel")).not.toBeInTheDocument()
    expect(document.querySelector('[class*="cursor-row-resize"]')).toBeNull()
    // 初始持久化 effect：写入默认值
    expect(localStorage.getItem("lk-chat-height")).toBe("260")
    expect(localStorage.getItem("lk-chat-right-width")).toBe("360")
    await act(async () => {})
  })

  it("bottom dock：渲染 resize 手柄与懒加载 ChatPanel（含 Suspense 回退）", async () => {
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    render(<WritingWorkspace />)
    // 懒加载解析后 ChatPanel 挂载（挂起回退仅过渡一帧，不做同步断言）
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    expect(screen.queryByText("加载中...")).not.toBeInTheDocument()
    const handle = document.querySelector('[class*="cursor-row-resize"]') as HTMLElement
    expect(handle).not.toBeNull()
    const chatBox = handle.nextElementSibling as HTMLElement
    expect(chatBox.style.height).toBe("260px")
  })

  it("right dock：渲染水平手柄与右侧聊天栏", async () => {
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "right"
    render(<WritingWorkspace />)
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    expect(document.querySelector('[class*="cursor-col-resize"]')).not.toBeNull()
    expect(document.querySelector('[class*="cursor-row-resize"]')).toBeNull()
  })

  it("从 localStorage 恢复高度/宽度（有效值）", async () => {
    localStorage.setItem("lk-chat-height", "400")
    localStorage.setItem("lk-chat-right-width", "500")
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "right"
    render(<WritingWorkspace />)
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    const chatBox = document.querySelector('[style*="width:"]') as HTMLElement
    expect(chatBox).not.toBeNull()
    expect(chatBox.style.width).toBe("500px")
    expect(localStorage.getItem("lk-chat-height")).toBe("400")
    expect(localStorage.getItem("lk-chat-right-width")).toBe("500")
  })

  it("localStorage 非法值（NaN）时保留默认值", async () => {
    localStorage.setItem("lk-chat-height", "abc")
    localStorage.setItem("lk-chat-right-width", "xyz")
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    render(<WritingWorkspace />)
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    const chatBox = document.querySelector('[style*="height:"]') as HTMLElement
    expect(chatBox.style.height).toBe("260px")
    expect(localStorage.getItem("lk-chat-height")).toBe("260")
  })

  it("localStorage 值为 0（saved > 0 为 false）时保留默认值", async () => {
    localStorage.setItem("lk-chat-height", "0")
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    render(<WritingWorkspace />)
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    const chatBox = document.querySelector('[style*="height:"]') as HTMLElement
    expect(chatBox.style.height).toBe("260px")
  })

  it("垂直 resize：mousemove 更新高度（clamp）并持久化，mouseup 清理", async () => {
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    render(<WritingWorkspace />)
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    const handle = document.querySelector('[class*="cursor-row-resize"]') as HTMLElement
    mockRect(rootContainer(), { bottom: 800, right: 800 })

    fireEvent.mouseDown(handle)
    expect(document.body.style.cursor).toBe("row-resize")
    expect(document.body.style.userSelect).toBe("none")
    expect(document.body.dataset.panelResizing).toBe("true")

    fireEvent.mouseMove(document.body, { clientY: 300 })
    const chatBox = handle.nextElementSibling as HTMLElement
    // nextHeight = 800 - 300 = 500（在 180–520 区间内）
    expect(chatBox.style.height).toBe("500px")
    expect(localStorage.getItem("lk-chat-height")).toBe("500")

    // 超过 clamp 上限
    fireEvent.mouseMove(document.body, { clientY: 100 })
    expect(chatBox.style.height).toBe("520px")

    // 低于 clamp 下限
    fireEvent.mouseMove(document.body, { clientY: 900 })
    expect(chatBox.style.height).toBe("180px")

    fireEvent.mouseUp(document.body)
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
    expect(document.body.dataset.panelResizing).toBeUndefined()
  })

  it("水平 resize：mousemove 更新宽度（clamp）并持久化，mouseup 清理", async () => {
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "right"
    render(<WritingWorkspace />)
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    const handle = document.querySelector('[class*="cursor-col-resize"]') as HTMLElement
    mockRect(rootContainer(), { bottom: 800, right: 1200 })

    fireEvent.mouseDown(handle)
    expect(document.body.style.cursor).toBe("col-resize")
    expect(document.body.dataset.panelResizing).toBe("true")

    fireEvent.mouseMove(document.body, { clientX: 700 })
    const chatBox = handle.nextElementSibling as HTMLElement
    // nextWidth = 1200 - 700 = 500
    expect(chatBox.style.width).toBe("500px")
    expect(localStorage.getItem("lk-chat-right-width")).toBe("500")

    fireEvent.mouseMove(document.body, { clientX: 500 })
    expect(chatBox.style.width).toBe("520px")

    fireEvent.mouseMove(document.body, { clientX: 1100 })
    expect(chatBox.style.width).toBe("280px")

    fireEvent.mouseUp(document.body)
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
    expect(document.body.dataset.panelResizing).toBeUndefined()
  })

  it("水平 resize 过程中组件卸载：containerRef 为 null → mousemove 早退不崩溃", async () => {
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "right"
    const { unmount } = render(<WritingWorkspace />)
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    const handle = document.querySelector('[class*="cursor-col-resize"]') as HTMLElement
    fireEvent.mouseDown(handle)
    unmount()
    expect(() => fireEvent.mouseMove(document.body, { clientX: 200 })).not.toThrow()
    expect(() => fireEvent.mouseUp(document.body)).not.toThrow()
  })

  it("resize 过程中组件卸载：containerRef 为 null → mousemove 早退不崩溃", async () => {
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    const { unmount } = render(<WritingWorkspace />)
    await waitFor(() => {
      expect(screen.getByTestId("chat-panel")).toBeInTheDocument()
    })
    const handle = document.querySelector('[class*="cursor-row-resize"]') as HTMLElement
    fireEvent.mouseDown(handle)
    unmount()
    // 组件卸载后 document 上的监听器仍在：containerRef.current 为 null → 早退
    expect(() => fireEvent.mouseMove(document.body, { clientY: 200 })).not.toThrow()
    expect(() => fireEvent.mouseUp(document.body)).not.toThrow()
  })
})

/** 写作工具接线（F-008 PDF 导出 / F-007 事务式批量替换）：两个面板此前无壳层入口。 */
describe("WritingWorkspace — 写作工具抽屉接线", () => {
  it("未打开项目时不渲染工具条（不伪造环境）", () => {
    render(<WritingWorkspace />)
    expect(screen.queryByTestId("workspace-tools-bar")).toBeNull()
    expect(screen.queryByTestId("pdf-export-section")).toBeNull()
    expect(screen.queryByTestId("batch-replace-section")).toBeNull()
  })

  it("打开项目后可展开 PDF 导出（标题/段落取当前章节）与批量替换（targets 相对化）", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "# 第一章 起点\n\n第一段。\n\n第二段。"
    render(<WritingWorkspace />)

    const pdfToggle = screen.getByTestId("workspace-tools-toggle-pdf")
    const batchToggle = screen.getByTestId("workspace-tools-toggle-batch")
    // 展开前不渲染任何面板（不误触发 IPC）
    expect(screen.queryByTestId("pdf-export-section")).toBeNull()
    expect(screen.queryByTestId("batch-replace-section")).toBeNull()

    fireEvent.click(pdfToggle)
    expect(await screen.findByTestId("pdf-export-dialog")).toBeInTheDocument()
    await waitFor(() => {
      // 段落 = 去掉标题后的非空段落数（2），标题 = 章节标题
      expect(screen.getByTestId("pdfexport-paragraphs").textContent).toContain("2")
    })
    const title = screen.getByTestId("workspace-tools-target").textContent ?? ""
    expect(title).toContain("第一章 起点")
    expect(title).toContain("第01章.md")

    fireEvent.click(batchToggle)
    expect(screen.queryByTestId("pdf-export-section")).toBeNull()
    expect(screen.getByTestId("batch-replace-section")).toBeInTheDocument()
    expect(await screen.findByTestId("batchreplace-find")).toBeInTheDocument()
    // 面板已挂载但尚未预览/提交：不产生任何写入（submit 前置预览按钮存在且未点）
    expect(screen.getByTestId("batchreplace-preview")).toBeInTheDocument()
    expect(title).toContain("8字")
    expect(title).toContain("草稿")
    expect(screen.getByTestId("batch-replace-section").className).toContain("max-h-[40dvh]")
  })

  it("选中文件时显示本地快照 mtime（时间机器指示）", async () => {
    fsMocks.getFileModifiedTime.mockResolvedValueOnce(1720000000000)
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "# 第一章 起点\n\n第一段。"
    render(<WritingWorkspace />)
    await waitFor(() => expect(fsMocks.getFileModifiedTime).toHaveBeenCalledWith("C:/novels/demo/正文/第01章.md"))
    expect(screen.getByTestId("workspace-tools-target").textContent).toContain("本地快照")
  })

  it("伏笔逾期注入：critical 徽标出现，点击打开伏笔抽屉", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [
        { id: "o1", name: "玉佩", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
        { id: "o2", name: "密信", description: "", status: "planted", plantedChapter: 8, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    // 水位 8：第 1 章 planted 逾期 7 章 → critical
    const alert = await screen.findByTestId("workspace-foreshadow-alert")
    expect(alert.textContent).toContain("伏笔逾期 1")
    expect(alert.textContent).toContain("严重1")
    fireEvent.click(alert)
    expect(await screen.findByTestId("foreshadowing-panel")).toBeInTheDocument()
  })

  it("伏笔无逾期 → 不显示徽标（零打扰）", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [
        { id: "o2", name: "密信", description: "", status: "planted", plantedChapter: 8, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    await waitFor(() => expect(novelMocks.loadForeshadowingTracker).toHaveBeenCalled())
    expect(screen.queryByTestId("workspace-foreshadow-alert")).not.toBeInTheDocument()
  })

  it("Q14-A Dock 呼吸灯：critical 逾期时 dock 头出现脉冲点，无逾期时整条不渲染", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [
        { id: "o1", name: "玉佩", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
        { id: "o2", name: "密信", description: "", status: "planted", plantedChapter: 8, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    const dot = await screen.findByTestId("workspace-dock-continuity-dot")
    expect(dot.getAttribute("data-severity")).toBe("critical")
    expect(dot.textContent).toContain("严重1")
    // 脉冲点：critical 用 destructive + animate-pulse
    const pulse = dot.querySelector("span[aria-hidden='true']")
    expect(pulse?.className).toContain("animate-pulse")
    expect(pulse?.className).toContain("bg-destructive")
  })

  it("Q14-A 无逾期 → dock 呼吸灯不渲染（零打扰）", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [
        { id: "o2", name: "密信", description: "", status: "planted", plantedChapter: 8, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    await screen.findByTestId("chapter-draft-dock")
    expect(screen.queryByTestId("workspace-dock-continuity-dot")).not.toBeInTheDocument()
  })

  it("当前章正在保存时，章节行显示保存态", () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "# 第一章 起点\n\n第一段。"
    mocks.wikiState.finalChapterSave = {
      filePath: "C:/novels/demo/正文/第01章.md",
      projectPath: "C:/novels/demo",
      saving: true,
      phase: "saving",
    }
    render(<WritingWorkspace />)
    expect(screen.getByTestId("workspace-tools-target").textContent).toContain("novel.chapter.savingAsFinal")
  })

  it("大纲、搜索、本章伏笔和书稿导出停在正文旁，不另开页面", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "right"
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-outline"))
    expect(await screen.findByTestId("workspace-outline-dock")).toBeTruthy()
    expect(screen.getByTestId("workspace-chapter-dock")).toBeTruthy()
    expect(screen.getByTestId("preview-panel")).toBeTruthy()
    fireEvent.click(screen.getByTestId("workspace-desk-search"))
    expect(await screen.findByTestId("search-view")).toBeTruthy()
    expect(screen.queryByTestId("workspace-outline-dock")).toBeNull()
    fireEvent.click(screen.getByTestId("workspace-desk-foreshadow"))
    expect(await screen.findByTestId("foreshadowing-panel")).toBeTruthy()
    expect(screen.getByTestId("workspace-desk-drafts")).toBeTruthy()
    const exportBtn = screen.getByTestId("workspace-tools-toggle-manuscript")
    expect(exportBtn).not.toHaveAttribute("aria-pressed")
    fireEvent.click(exportBtn)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("backupExport")
    expect(screen.queryByTestId("manuscript-export-section")).toBeNull()
    expect(screen.getByTestId("chat-panel")).toBeTruthy()
  })

})

describe("WritingWorkspace — W3 剩余分支补齐", () => {
  it("伏笔 effect 取消竞态：卸载后 resolve 不写状态", async () => {
    let resolveTracker!: (v: never) => void
    novelMocks.loadForeshadowingTracker.mockImplementation(
      () => new Promise((r) => { resolveTracker = r as never }),
    )
    mocks.wikiState.project = { path: "C:/novels/demo" }
    const { unmount } = render(<WritingWorkspace />)
    unmount()
    await act(async () => {
      resolveTracker({ lastUpdated: "x", items: [] } as unknown as never)
    })
    await act(async () => {})
    // cancelled 守卫的可观察效果：晚 resolve 后不得再进入债务分析（也就不会再 setState）。
    const { analyzeForeshadowingDebt } = await import("@/lib/novel/memory")
    expect(vi.mocked(analyzeForeshadowingDebt)).not.toHaveBeenCalled()
  })

  it("mtime 读取失败 fail-open：不显示快照且不崩溃", async () => {
    fsMocks.getFileModifiedTime.mockRejectedValueOnce(new Error("mtime-boom"))
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "# 第一章\n\n正文。"
    render(<WritingWorkspace />)
    await waitFor(() => expect(fsMocks.getFileModifiedTime).toHaveBeenCalled())
    await act(async () => {})
    expect(screen.getByTestId("workspace-tools-target").textContent).not.toContain("本地快照")
  })

  it("生成本章草稿：预填主控目标并跳 AI 助手", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "# 第一章 起点\n\n正文。"
    const setActiveView = mocks.wikiState.setActiveView as unknown as ReturnType<typeof vi.fn>
    setActiveView.mockClear()
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-generate-draft"))
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")
  })

  it("长程战役调度按钮打开战役对话框", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    expect(screen.queryByTestId("campaign-dialog")).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-tools-toggle-campaign"))
    expect(await screen.findByTestId("campaign-dialog")).toBeInTheDocument()
  })

  it("搜索抽屉 onClose 关闭抽屉", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-search"))
    expect(await screen.findByTestId("search-view")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("search-mock-close"))
    await waitFor(() => expect(screen.queryByTestId("workspace-chapter-dock")).not.toBeInTheDocument())
  })

  it("搜索抽屉 onOpenFile 切 wiki 并选中文件", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    const setActiveView = mocks.wikiState.setActiveView as unknown as ReturnType<typeof vi.fn>
    const setSelectedFile = mocks.wikiState.setSelectedFile as unknown as ReturnType<typeof vi.fn>
    setActiveView.mockClear()
    setSelectedFile.mockClear()
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-search"))
    expect(await screen.findByTestId("search-view")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("search-mock-open"))
    expect(setSelectedFile).toHaveBeenCalledWith("/mock/opened.md")
    expect(setActiveView).toHaveBeenCalledWith("wiki")
  })

  it("草稿抽屉 onAdopted：刷新并切 wiki", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    const setActiveView = mocks.wikiState.setActiveView as unknown as ReturnType<typeof vi.fn>
    const setSelectedFile = mocks.wikiState.setSelectedFile as unknown as ReturnType<typeof vi.fn>
    setActiveView.mockClear()
    setSelectedFile.mockClear()
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("draft-mock-adopt"))
    expect(setSelectedFile).toHaveBeenCalledWith("/mock/adopted.md")
    expect(setActiveView).toHaveBeenCalledWith("wiki")
  })

  it("草稿抽屉确认采纳：刷新令牌递增并交给当前 PreviewPanel（bottom chat 布局）", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.chatExpanded = false
    mocks.wikiState.chatDockPosition = "bottom"
    render(<WritingWorkspace />)
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("0")
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("draft-mock-confirm"))
    // G2-NATIVE-F1：同路径采纳落盘后令牌必须 +1 且指认正式章（否则编辑区不会重读盘）。
    await waitFor(() => {
      expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("1")
    })
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-path")).toBe("/mock/adopted.md")
    expect(novelMocks.acceptDraftAndIngest).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/novels/demo",
        draftId: "d1",
        chapterName: "第01章",
        chapterNumber: 1,
        formalChapterPath: "/mock/adopted.md",
      }),
    )
    // 回填之后才到来的 onAdopted 不得再 +1：那时用户可能已经继续写作，再刷新会冲掉新内容。
    await act(async () => { fireEvent.click(screen.getByTestId("draft-mock-adopt")) })
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("1")
  })

  it("草稿抽屉确认采纳：右侧聊天布局下的 PreviewPanel 收到同一个采纳刷新令牌", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "right"
    render(<WritingWorkspace />)
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("0")
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("draft-mock-confirm"))
    await waitFor(() => {
      expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("1")
    })
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-path")).toBe("/mock/adopted.md")
    mocks.wikiState.chatExpanded = false
    mocks.wikiState.chatDockPosition = "bottom"
  })

  it("确认采纳顺序：先静默同文件编辑区写盘，再落盘，最后才下发刷新令牌", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    const order: string[] = []
    let releaseBegin!: () => void
    gateMock.begin.mockImplementation(async (path: string): Promise<PreviewPanelAdoptionStart> => {
      order.push(`begin:${path}`)
      // 真实 begin 会等该目标已准入的全部在途写盘落定；这里用可控 Promise 锁住同一个先后关系。
      await new Promise<void>((resolve) => { releaseBegin = resolve })
      return {
        status: "ready",
        lease: null,
        snapshot: { path, buffer: "采纳前未落盘的正文", titleDraft: "", titleEditing: false },
      }
    })
    novelMocks.createMainControlAcceptSeam.mockImplementation(() => async (path: string) => {
      order.push(`accept:${path}`)
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    fireEvent.click(await screen.findByTestId("draft-mock-confirm"))
    await waitFor(() => expect(order).toEqual(["begin:/mock/adopted.md"]))
    // 静默门未落定之前，正式采纳写入一次都不许发生，令牌也不许先发。
    expect(order).toEqual(["begin:/mock/adopted.md"])
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("0")

    await act(async () => { releaseBegin() })
    await waitFor(() => expect(order).toEqual(["begin:/mock/adopted.md", "accept:/mock/adopted.md"]))
    await waitFor(() => {
      expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("1")
    })
    expect(gateMock.abort).not.toHaveBeenCalled()
  })

  it("确认采纳失败：恢复入口被调用（abort）且不下发刷新令牌", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    const start: PreviewPanelAdoptionStart = {
      status: "ready",
      lease: null,
      snapshot: { path: "/mock/adopted.md", buffer: "采纳前未落盘的正文", titleDraft: "", titleEditing: false },
    }
    gateMock.begin.mockResolvedValue(start)
    novelMocks.createMainControlAcceptSeam.mockImplementation(() => async () => {
      throw new Error("写入后读回不一致，没有记成已采纳")
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    fireEvent.click(await screen.findByTestId("draft-mock-confirm"))
    await waitFor(() => expect(gateMock.abort).toHaveBeenCalledWith(start))
    expect(gateMock.abort).toHaveBeenCalledTimes(1)
    // accept 确实被调用过（throw 不证明零前序 I/O，也不能把调用数写成 0）。
    expect(novelMocks.createMainControlAcceptSeam).toHaveBeenCalledTimes(1)
    // 采纳失败必须如实上抛（Dock 据此呈现「没有写入正式章」）。
    await waitFor(() => expect(dockMocks.confirmError).toHaveBeenCalledTimes(1))
    // 采纳没落盘：编辑区不得被令牌重载（否则会把未落盘正文冲掉）。
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("0")
  })

  it("同目标已有采纳 lease 在途（blocked）：如实拒绝，不做任何正式写入", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    gateMock.begin.mockResolvedValue({ status: "blocked", reason: "busy" })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    fireEvent.click(await screen.findByTestId("draft-mock-confirm"))
    // 没有任何写入：不调 accept seam、不下发刷新令牌、失败如实上抛。
    await waitFor(() => expect(dockMocks.confirmError).toHaveBeenCalledTimes(1))
    expect(novelMocks.createMainControlAcceptSeam).not.toHaveBeenCalled()
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("0")
  })

  it.each(["cancelled", "relocated"] as const)("R6-PC blocked %s preserves its reason and never calls the confirmed accept seam", async (reason) => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    gateMock.begin.mockResolvedValue({ status: "blocked", reason })
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    fireEvent.click(await screen.findByTestId("draft-mock-confirm"))
    await waitFor(() => expect(dockMocks.confirmError).toHaveBeenCalledTimes(1))
    expect(novelMocks.createMainControlAcceptSeam).not.toHaveBeenCalled()
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("0")
    expect(String(dockMocks.confirmError.mock.calls[0][0])).toContain("重新确认")
    expect(String(dockMocks.confirmError.mock.calls[0][0])).not.toContain("还有一次")
  })

  it("R6-PC legacy idle gate still fences actual accept I/O across layouts and releases after its real result", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    let completeAccept!: () => void
    const accepting = new Promise<void>((resolve) => { completeAccept = resolve })
    const accept = vi.fn(async () => { await accepting })
    novelMocks.createMainControlAcceptSeam.mockReturnValue(accept)
    const view = render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    fireEvent.click(await screen.findByTestId("draft-mock-confirm"))
    await waitFor(() => expect(accept).toHaveBeenCalledTimes(1))
    const coordinator = getChapterWriteCoordinator()
    const lease = coordinator.leaseOf("/mock/adopted.md")
    expect(lease).not.toBeNull()
    expect(lease?.owner).toBe(gateMock.begin.mock.calls[0][1])
    const forbidden = vi.fn(async () => undefined)
    expect(coordinator.admitMutation(coordinator.captureIntent("format", "/mock/adopted.md"), ["/mock/adopted.md"], forbidden).kind).toBe("fenced")
    expect(forbidden).not.toHaveBeenCalled()
    const unrelated = vi.fn(async () => undefined)
    const other = coordinator.admitMutation(coordinator.captureIntent("format", "/mock/other.md"), ["/mock/other.md"], unrelated)
    if (other.kind !== "admitted") throw new Error("unrelated writer was blocked")
    await other.result
    expect(unrelated).toHaveBeenCalledTimes(1)
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "right"
    view.rerender(<WritingWorkspace />)
    expect(coordinator.leaseOf("/mock/adopted.md")).toBe(lease)
    expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("0")
    await act(async () => completeAccept())
    await waitFor(() => expect(screen.getByTestId("preview-panel").getAttribute("data-adoption-refresh")).toBe("1"))
    expect(coordinator.leaseOf("/mock/adopted.md")).toBeNull()
    expect(dockMocks.confirmError).not.toHaveBeenCalled()
    const fresh = coordinator.admitMutation(coordinator.captureIntent("format", "/mock/adopted.md"), ["/mock/adopted.md"], forbidden)
    if (fresh.kind !== "admitted") throw new Error("settled acceptance leaked its lease")
    await fresh.result
    expect(forbidden).toHaveBeenCalledTimes(1)
    view.unmount()
  })

  it("草稿抽屉 onGenerateDraft 走 AI 助手，onOpenMemory 走 reviewCenter", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "# 第一章\n\n正文。"
    const setActiveView = mocks.wikiState.setActiveView as unknown as ReturnType<typeof vi.fn>
    setActiveView.mockClear()
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("draft-mock-generate"))
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")
    fireEvent.click(screen.getByTestId("draft-mock-memory"))
    expect(setActiveView).toHaveBeenCalledWith("reviewCenter")
  })
})

describe("WritingWorkspace — W4 剩余分支收敛（77-branch 冲刺）", () => {
  it("伏笔 effect 取消竞态：项目切换后旧请求的拒绝不再清掉新数据（L114 else）", async () => {
    let rejectFirst!: (e: Error) => void
    novelMocks.loadForeshadowingTracker
      .mockImplementationOnce(
        () =>
          new Promise<never>((_resolve, reject) => {
            rejectFirst = reject as (e: Error) => void
          }),
      )
      .mockImplementationOnce(async () => ({
        lastUpdated: "2026-01-01T00:00:00.000Z",
        items: [
          { id: "o1", name: "玉佩", description: "", status: "planted", plantedChapter: 1, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
          { id: "o2", name: "密信", description: "", status: "planted", plantedChapter: 8, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
        ],
      }))
    mocks.wikiState.project = { path: "/proj/A" }
    const { rerender } = render(<WritingWorkspace />)
    await waitFor(() => {
      expect(novelMocks.loadForeshadowingTracker).toHaveBeenCalledTimes(1)
    })
    mocks.wikiState.project = { path: "/proj/B" }
    rerender(<WritingWorkspace />)
    const alert = await screen.findByTestId("workspace-foreshadow-alert")
    expect(alert.textContent).toContain("严重1")
    rejectFirst(new Error("旧项目请求迟到"))
    await act(async () => {})
    expect(screen.getByTestId("workspace-foreshadow-alert").textContent).toContain("严重1")
  })

  it("mtime effect 取消竞态：文件切换后旧请求的结果/失败不再覆盖新快照（L131/L134 else）", async () => {
    const pending: Array<{ resolve: (ms: number) => void; reject: (e: Error) => void }> = []
    fsMocks.getFileModifiedTime.mockImplementation(
      () =>
        new Promise<number>((resolve, reject) => {
          pending.push({ resolve, reject })
        }),
    )
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "# 第一章\n\n正文。"
    const { rerender } = render(<WritingWorkspace />)
    await waitFor(() => {
      expect(fsMocks.getFileModifiedTime).toHaveBeenCalledTimes(1)
    })
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第02章.md"
    rerender(<WritingWorkspace />)
    await waitFor(() => {
      expect(fsMocks.getFileModifiedTime).toHaveBeenCalledTimes(2)
    })
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第03章.md"
    rerender(<WritingWorkspace />)
    await waitFor(() => {
      expect(fsMocks.getFileModifiedTime).toHaveBeenCalledTimes(3)
    })
    const latest = new Date(1720000000000).toLocaleString()
    const stale = new Date(1111111111111).toLocaleString()
    pending[2].resolve(1720000000000)
    await waitFor(() => {
      expect(screen.getByTestId("workspace-tools-target").textContent).toContain("本地快照")
    })
    expect(screen.getByTestId("workspace-tools-target").textContent).toContain(latest)
    // 已取消的旧请求：resolve 被忽略（L131 else）、reject 被忽略（L134 else）
    pending[0].resolve(1111111111111)
    pending[1].reject(new Error("旧文件 mtime 迟到"))
    await act(async () => {})
    const text = screen.getByTestId("workspace-tools-target").textContent ?? ""
    expect(text).toContain(latest)
    expect(text).not.toContain(stale)
  })

  it("无选中文件时生成本章草稿：空目标仍跳 AI 助手（L145 selectedFile falsy）", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    const setActiveView = mocks.wikiState.setActiveView as unknown as ReturnType<typeof vi.fn>
    setActiveView.mockClear()
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-generate-draft"))
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")
  })

  it("终稿已落盘态：仅终稿章节显示已落盘标签，非终稿章不误显，且 dataVersion 变化会刷新 mtime", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "---\nchapter_status: final\n---\n# 第一章 起点\n\n第一段。"
    mocks.wikiState.finalChapterSave = {
      filePath: "C:/novels/demo/正文/第01章.md",
      projectPath: "C:/novels/demo",
      saving: false,
      phase: "saved",
    }
    const { rerender } = render(<WritingWorkspace />)
    expect(screen.getByTestId("workspace-tools-target").textContent).toContain(
      "novel.chapter.savedAsFinal",
    )

    // 非终稿章（draft）即使存在陈旧 finalChapterSave 也不误显终稿已保存回执
    mocks.wikiState.fileContent = "---\nchapter_status: draft\n---\n# 第一章 起点\n\n草稿正文。"
    rerender(<WritingWorkspace />)
    expect(screen.getByTestId("workspace-tools-target").textContent).not.toContain(
      "novel.chapter.savedAsFinal",
    )

    // dataVersion 递增触发重新拉取 mtime
    const callsBefore = fsMocks.getFileModifiedTime.mock.calls.length
    mocks.wikiState.dataVersion = mocks.wikiState.dataVersion + 1
    rerender(<WritingWorkspace />)
    await waitFor(() => {
      expect(fsMocks.getFileModifiedTime.mock.calls.length).toBeGreaterThan(callsBefore)
    })
  })

  it("桌面抽屉开关可二次点击关闭（L250/257/266/275 toggle-off）", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    await waitFor(() => {
      expect(screen.queryByTestId("workspace-chapter-dock")).not.toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("workspace-desk-outline"))
    expect(await screen.findByTestId("workspace-outline-dock")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-desk-outline"))
    await waitFor(() => {
      expect(screen.queryByTestId("workspace-chapter-dock")).not.toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("workspace-desk-search"))
    expect(await screen.findByTestId("search-view")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-desk-search"))
    await waitFor(() => {
      expect(screen.queryByTestId("workspace-chapter-dock")).not.toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("workspace-desk-foreshadow"))
    expect(await screen.findByTestId("foreshadowing-panel")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-desk-foreshadow"))
    await waitFor(() => {
      expect(screen.queryByTestId("workspace-chapter-dock")).not.toBeInTheDocument()
    })
  })

  it("工具面板开关：PDF 二次点击关闭；导出书稿直跳备份与导出视图", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-tools-toggle-pdf"))
    expect(screen.getByTestId("pdf-export-section")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("workspace-tools-toggle-pdf"))
    expect(screen.queryByTestId("pdf-export-section")).not.toBeInTheDocument()
    const exportBtn = screen.getByTestId("workspace-tools-toggle-manuscript")
    expect(exportBtn).not.toHaveAttribute("aria-pressed")
    fireEvent.click(exportBtn)
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("backupExport")
    expect(screen.queryByTestId("manuscript-export-section")).not.toBeInTheDocument()
  })

  it("空正文文件：目标行无字数/落盘/快照后缀（L319 双 ternary falsy）", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = ""
    render(<WritingWorkspace />)
    await waitFor(() => {
      expect(fsMocks.getFileModifiedTime).toHaveBeenCalled()
    })
    await act(async () => {})
    const text = screen.getByTestId("workspace-tools-target").textContent ?? ""
    expect(text).toContain("第01章 · 第01章.md")
    expect(text).not.toContain("本地快照")
  })

  it("仅提示级逾期：dock 呼吸灯琥珀常亮无脉冲（L368/L373 warning）", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [
        { id: "w1", name: "旧伤", description: "", status: "advanced", plantedChapter: 1, advancedChapters: [1], relatedCharacters: [], relatedEvents: [], notes: "" },
        { id: "n1", name: "新线", description: "", status: "planted", plantedChapter: 11, advancedChapters: [], relatedCharacters: [], relatedEvents: [], notes: "" },
      ],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    const alert = await screen.findByTestId("workspace-foreshadow-alert")
    expect(alert.textContent).toContain("伏笔逾期 1")
    expect(alert.textContent).toContain("严重0")
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    const dot = await screen.findByTestId("workspace-dock-continuity-dot")
    expect(dot.getAttribute("data-severity")).toBe("warning")
    const pulse = dot.querySelector("span[aria-hidden='true']")
    expect(pulse?.className).toContain("bg-warning")
    expect(pulse?.className).not.toContain("animate-pulse")
  })

  it("专注模式选中文件：底部状态条带章节名（L420 cons）", () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.focusMode = true
    mocks.wikiState.selectedFile = "C:/novels/demo/正文/第01章.md"
    mocks.wikiState.fileContent = "# 第一章 起点\n\n正文。"
    render(<WritingWorkspace />)
    expect(screen.getByTestId("focus-ai-strip").textContent).toContain("第一章 起点")
  })

  it("未选中文件时仍可展开 PDF 导出：段落为空（L339 undefined）", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-tools-toggle-pdf"))
    expect(screen.getByTestId("pdf-export-section")).toBeInTheDocument()
    expect((await screen.findByTestId("pdfexport-paragraphs")).textContent).toContain("0")
  })
})

describe("WritingWorkspace — U-5 门控直达与 U-7 单树防卸载/拖拽清理", () => {
  it("U-5：草稿抽屉 onOpenGateRerun 写入 live 页签交接并切 AI 助手", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    const setActiveView = mocks.wikiState.setActiveView as unknown as ReturnType<typeof vi.fn>
    setActiveView.mockClear()
    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("draft-mock-gate-rerun"))
    expect(peekMainControlTabHandoff("C:/novels/demo")).toBe("live")
    expect(setActiveView).toHaveBeenCalledWith("antigravityAcp")
  })

  it("S3-PR2：右 Dock 原地生成与原地门控复核不切离写作台，透传 AbortSignal 且按 drafts 长度区分成败", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    novelMocks.runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "",
      steps: [],
      drafts: [{ id: "d-new", chapterName: "第02章 暗潮" }],
      roundsUsed: 1,
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    const setActiveView = mocks.wikiState.setActiveView as unknown as ReturnType<typeof vi.fn>
    setActiveView.mockClear()

    render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId("draft-mock-inline-generate"))
    })
    await waitFor(() => expect(dockMocks.inlineGenerateResult).toHaveBeenCalledTimes(1))
    expect(dockMocks.inlineGenerateResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ ok: true }),
    )
    expect(novelMocks.createMainControlQualityDeps).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/novels/demo",
        signal: expect.any(AbortSignal),
      }),
    )
    expect(novelMocks.runMainControlAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/novels/demo",
        wikiPath: "C:/novels/demo/wiki",
        goal: "原地写下一章",
        signal: expect.any(AbortSignal),
      }),
    )

    // 仅回复文字但未写入草稿时，不应误判为生成成功
    novelMocks.runMainControlAgent.mockResolvedValueOnce({
      ok: true,
      finalText: "请先补充本场戏的冲突目标。",
      steps: [],
      drafts: [],
      roundsUsed: 1,
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("draft-mock-inline-generate"))
    })
    await waitFor(() => expect(dockMocks.inlineGenerateResult).toHaveBeenCalledTimes(2))
    expect(dockMocks.inlineGenerateResult).toHaveBeenLastCalledWith({
      ok: false,
      message: "请先补充本场戏的冲突目标。",
    })
    expect(setActiveView).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByTestId("draft-mock-inline-gate"))
    })
    await waitFor(() => expect(dockMocks.inlineGateResult).toHaveBeenCalledTimes(1))
    expect(dockMocks.inlineGateResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ passed: true, status: "passed" }),
    )
    expect(novelMocks.rerunMainControlGates).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/novels/demo",
        draftId: "d-inline-1",
        goal: "第02章 暗潮",
        signal: expect.any(AbortSignal),
      }),
    )

    // 门控失败分支也能收口返回 manual_review
    novelMocks.rerunMainControlGates.mockRejectedValueOnce(new Error("gate runner down"))
    await act(async () => {
      fireEvent.click(screen.getByTestId("draft-mock-inline-gate"))
    })
    await waitFor(() => expect(dockMocks.inlineGateResult).toHaveBeenCalledTimes(2))
    expect(dockMocks.inlineGateResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ passed: false, status: "manual_review" }),
    )
    expect(setActiveView).not.toHaveBeenCalled()
  })

  it("U-7：切换 chatDockPosition（bottom ↔ right）与 focusMode 时 PreviewPanel 零卸载重挂（mount 恒为 1）", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    mocks.wikiState.focusMode = false
    const { rerender } = render(<WritingWorkspace />)
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toBeInTheDocument())
    expect(previewLifecycle.mounts).toBe(1)
    expect(previewLifecycle.unmounts).toBe(0)

    mocks.wikiState.chatDockPosition = "right"
    rerender(<WritingWorkspace />)
    expect(document.querySelector('[class*="cursor-col-resize"]')).not.toBeNull()
    expect(previewLifecycle.mounts).toBe(1)
    expect(previewLifecycle.unmounts).toBe(0)

    mocks.wikiState.focusMode = true
    rerender(<WritingWorkspace />)
    expect(document.querySelector(".max-w-4xl")).not.toBeNull()
    expect(previewLifecycle.mounts).toBe(1)
    expect(previewLifecycle.unmounts).toBe(0)

    mocks.wikiState.focusMode = false
    mocks.wikiState.chatDockPosition = "bottom"
    rerender(<WritingWorkspace />)
    expect(document.querySelector('[class*="cursor-row-resize"]')).not.toBeNull()
    expect(previewLifecycle.mounts).toBe(1)
    expect(previewLifecycle.unmounts).toBe(0)
  })

  it("U-7：垂直/水平 resize 拖拽过程中卸载组件，立即清理 body 样式、dataset.panelResizing 与 document 监听", async () => {
    const removeSpy = vi.spyOn(document, "removeEventListener")
    mocks.wikiState.chatExpanded = true
    mocks.wikiState.chatDockPosition = "bottom"
    const v1 = render(<WritingWorkspace />)
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toBeInTheDocument())
    const rowHandle = document.querySelector('[class*="cursor-row-resize"]') as HTMLElement
    fireEvent.mouseDown(rowHandle)
    expect(document.body.dataset.panelResizing).toBe("true")
    expect(document.body.style.cursor).toBe("row-resize")
    expect(document.body.style.userSelect).toBe("none")
    v1.unmount()
    expect(document.body.dataset.panelResizing).toBeUndefined()
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
    expect(removeSpy).toHaveBeenCalledWith("mousemove", expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith("mouseup", expect.any(Function))

    removeSpy.mockClear()
    mocks.wikiState.chatDockPosition = "right"
    const v2 = render(<WritingWorkspace />)
    await waitFor(() => expect(screen.getByTestId("chat-panel")).toBeInTheDocument())
    const colHandle = document.querySelector('[class*="cursor-col-resize"]') as HTMLElement
    fireEvent.mouseDown(colHandle)
    expect(document.body.dataset.panelResizing).toBe("true")
    expect(document.body.style.cursor).toBe("col-resize")
    v2.unmount()
    expect(document.body.dataset.panelResizing).toBeUndefined()
    expect(document.body.style.cursor).toBe("")
    expect(document.body.style.userSelect).toBe("")
    expect(removeSpy).toHaveBeenCalledWith("mousemove", expect.any(Function))
    expect(removeSpy).toHaveBeenCalledWith("mouseup", expect.any(Function))
    removeSpy.mockRestore()
  })

  it("W3-05：原地生成透传 Stage 2 写工具与 offlineMode，待确认写入经 Dock 确认/拒绝且切换项目清空旧审批", async () => {
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.offlineMode = true

    const approveToolCall = vi.fn(async (callId: string) => ({
      ok: true,
      approved: true,
      step: {
        callId,
        name: "director_commit_phase",
        params: { phase: "stage2" },
        status: "done",
        at: 10,
      },
      drafts: [],
    }))
    const rejectToolCall = vi.fn((_callId: string, _reason?: string) => true)

    novelMocks.runMainControlAgent.mockResolvedValueOnce({
      ok: false,
      finalText: "",
      steps: [
        {
          callId: "w3-call-1",
          name: "director_commit_phase",
          params: { phase: "stage2" },
          status: "approval_required",
          preview: "- 目标文件：.novel/director-pipeline.json",
          at: 10,
        },
        {
          callId: "w3-call-2",
          name: "compass_update",
          params: { theme: "代价" },
          status: "approval_required",
          preview: "- 目标文件：.novel/story-compass.json",
          at: 20,
        },
      ],
      drafts: [],
      roundsUsed: 1,
      approveToolCall,
      rejectToolCall,
    })

    const { rerender } = render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()

    await act(async () => {
      fireEvent.click(screen.getByTestId("draft-mock-inline-generate"))
    })
    await waitFor(() => expect(dockMocks.inlineGenerateResult).toHaveBeenCalledTimes(1))

    expect(novelMocks.runMainControlAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "C:/novels/demo",
        novelConfig: mocks.wikiState.novelConfig,
        buildContextOptions: { offlineMode: true },
        enableStage2WriteTools: true,
      }),
    )
    // 阻断静默写入：仅生成待确认项时不得自动触发 approveToolCall，且反馈 ok=false 提示用户确认
    expect(approveToolCall).not.toHaveBeenCalled()
    expect(dockMocks.inlineGenerateResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ ok: false }),
    )
    expect(screen.getByTestId("chapter-draft-dock")).toHaveAttribute("data-pending-count", "2")

    // 显式确认第一项（w3-call-1）
    await act(async () => {
      fireEvent.click(screen.getByTestId("draft-mock-approve-first"))
    })
    await waitFor(() => expect(dockMocks.approvePendingResult).toHaveBeenCalledTimes(1))
    expect(approveToolCall).toHaveBeenCalledWith("w3-call-1", expect.any(AbortSignal))
    expect(dockMocks.approvePendingResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ ok: true }),
    )
    expect(screen.getByTestId("chapter-draft-dock")).toHaveAttribute("data-pending-count", "1")

    // 显式拒绝第二项（w3-call-2）
    await act(async () => {
      fireEvent.click(screen.getByTestId("draft-mock-reject-first"))
    })
    await waitFor(() => expect(dockMocks.rejectPendingResult).toHaveBeenCalledTimes(1))
    expect(rejectToolCall).toHaveBeenCalledWith("w3-call-2", expect.any(String))
    expect(dockMocks.rejectPendingResult).toHaveBeenLastCalledWith(
      expect.objectContaining({ ok: true }),
    )
    expect(screen.getByTestId("chapter-draft-dock")).toHaveAttribute("data-pending-count", "0")

    // 新一轮产生待确认项后切换项目，必须清空挂起审批队列
    novelMocks.runMainControlAgent.mockResolvedValueOnce({
      ok: false,
      finalText: "",
      steps: [
        {
          callId: "w3-call-3",
          name: "subplot_upsert",
          params: { id: "sub-2" },
          status: "approval_required",
          at: 30,
        },
      ],
      drafts: [],
      roundsUsed: 1,
      approveToolCall,
      rejectToolCall,
    })
    await act(async () => {
      fireEvent.click(screen.getByTestId("draft-mock-inline-generate"))
    })
    await waitFor(() =>
      expect(screen.getByTestId("chapter-draft-dock")).toHaveAttribute("data-pending-count", "1"),
    )

    mocks.wikiState.project = { path: "C:/novels/next-book" }
    rerender(<WritingWorkspace />)
    await waitFor(() =>
      expect(screen.getByTestId("chapter-draft-dock")).toHaveAttribute("data-pending-count", "0"),
    )
  })

  it("TASK-W3-09：WritingWorkspace 透传 onOpenExtractSettings 与 onOpenSnapshotIngest 到草稿 Dock 并联动弹窗与路由", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    mocks.wikiState.selectedFile = "C:/novels/demo/wiki/chapters/ch01.md"

    const { rerender } = render(<WritingWorkspace />)
    fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
    expect(await screen.findByTestId("chapter-draft-dock")).toBeInTheDocument()

    // 点击「去配置提取模型」：切到设置视图并锁定到 novel 分类
    fireEvent.click(screen.getByTestId("draft-mock-open-extract-settings"))
    expect(mocks.wikiState.setActiveSettingsCategory).toHaveBeenCalledWith("novel")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("settings")

    // 点击「手动快照回填」：打开 AntigravitySnapshotIngestDialog 并传入当前项目与章节上下文
    expect(screen.queryByTestId("workspace-snapshot-ingest-dialog")).toBeNull()
    fireEvent.click(screen.getByTestId("draft-mock-open-snapshot-ingest"))
    const dialog = await screen.findByTestId("workspace-snapshot-ingest-dialog")
    expect(dialog).toHaveAttribute("data-project-path", "C:/novels/demo")
    expect(dialog).toHaveAttribute("data-default-chapter", "C:/novels/demo/wiki/chapters/ch01.md")

    fireEvent.click(screen.getByTestId("workspace-snapshot-mock-commit"))
    expect(mocks.wikiState.bumpDataVersion).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByTestId("workspace-snapshot-mock-prefill"))
    expect(useAntigravityAcpStore.getState().composerText).toBe("回填第1章快照")
    expect(mocks.wikiState.setActiveView).toHaveBeenCalledWith("antigravityAcp")

    // 切换项目后自动关闭弹窗，不把旧书弹窗残留带入新书
    mocks.wikiState.project = { path: "C:/novels/next-book" }
    rerender(<WritingWorkspace />)
    await waitFor(() =>
      expect(screen.queryByTestId("workspace-snapshot-ingest-dialog")).toBeNull(),
    )
  })

  it("TASK-W3-09 回归：WritingWorkspace 卸载或切换项目后晚到的 listDirectory 不污染新项目 fileTree", async () => {
    ;(globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {}
    try {
      let resolveListA!: (tree: Array<{ name: string; path: string; is_dir: boolean }>) => void
      let resolveListB!: (tree: Array<{ name: string; path: string; is_dir: boolean }>) => void
      const listPromiseA = new Promise<Array<{ name: string; path: string; is_dir: boolean }>>((resolve) => {
        resolveListA = resolve
      })
      const listPromiseB = new Promise<Array<{ name: string; path: string; is_dir: boolean }>>((resolve) => {
        resolveListB = resolve
      })
      fsMocks.listDirectory.mockImplementation(async (dir: string) => {
        if (dir === "C:/novels/demo") return listPromiseA
        if (dir === "C:/novels/next-book") return listPromiseB
        return []
      })

      // 1) 卸载后切项目（例如先跳设置再切书），旧书 listDirectory 晚到不得覆盖新书 fileTree
      mocks.wikiState.project = { path: "C:/novels/demo" }
      const { unmount } = render(<WritingWorkspace />)
      fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
      fireEvent.click(await screen.findByTestId("draft-mock-adopt"))
      await waitFor(() => expect(fsMocks.listDirectory).toHaveBeenCalledWith("C:/novels/demo"))

      unmount()
      mocks.wikiState.project = { path: "C:/novels/next-book" }
      await act(async () => {
        resolveListA([{ name: "old.md", path: "C:/novels/demo/old.md", is_dir: false }])
      })
      expect(mocks.wikiState.setFileTree).not.toHaveBeenCalled()
      expect(mocks.wikiState.fileTree).toEqual([])

      // 2) 未卸载但切换项目时，旧书 listDirectory 晚到同样不得写回 fileTree
      const view2 = render(<WritingWorkspace />)
      fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
      fireEvent.click(await screen.findByTestId("draft-mock-adopt"))
      await waitFor(() => expect(fsMocks.listDirectory).toHaveBeenCalledWith("C:/novels/next-book"))

      mocks.wikiState.project = { path: "C:/novels/third-book" }
      view2.rerender(<WritingWorkspace />)
      await act(async () => {
        resolveListB([{ name: "stale-next.md", path: "C:/novels/next-book/stale-next.md", is_dir: false }])
      })
      expect(mocks.wikiState.setFileTree).not.toHaveBeenCalled()
      expect(mocks.wikiState.fileTree).toEqual([])
      view2.unmount()
    } finally {
      delete (globalThis as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
    }
  })

  it("W12: 右 Dock 原地生成透传 enableUserMcpTools（未开启为 false，开启时为 true）", async () => {
    mocks.wikiState.project = { path: "C:/novels/demo" }
    novelMocks.loadForeshadowingTracker.mockResolvedValue({
      lastUpdated: "2026-01-01T00:00:00.000Z",
      items: [],
    })

    try {
      const view = render(<WritingWorkspace />)
      fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
      await screen.findByTestId("chapter-draft-dock")

      await act(async () => {
        fireEvent.click(screen.getByTestId("draft-mock-inline-generate"))
      })
      await waitFor(() => expect(novelMocks.runMainControlAgent).toHaveBeenCalledTimes(1))
      expect(novelMocks.runMainControlAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({ enableUserMcpTools: false }),
      )

      view.unmount()

      mocks.wikiState.novelConfig = { preWriteGateMode: "warn", enableUserMcpTools: true }
      const viewEnabled = render(<WritingWorkspace />)
      fireEvent.click(screen.getByTestId("workspace-desk-drafts"))
      await screen.findByTestId("chapter-draft-dock")

      await act(async () => {
        fireEvent.click(screen.getByTestId("draft-mock-inline-generate"))
      })
      await waitFor(() => expect(novelMocks.runMainControlAgent).toHaveBeenCalledTimes(2))
      expect(novelMocks.runMainControlAgent).toHaveBeenLastCalledWith(
        expect.objectContaining({ enableUserMcpTools: true }),
      )
      viewEnabled.unmount()
    } finally {
      mocks.wikiState.novelConfig = { preWriteGateMode: "warn" }
    }
  })
})
