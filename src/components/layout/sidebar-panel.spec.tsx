// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest"
import type { ReactNode } from "react"
import { cleanup } from "@testing-library/react"
import {
  act,
  fireEvent,
  render,
  screen,
  setupDomGlobals,
  userEvent,
  waitFor,
  within,
} from "@/test-helpers/component-test-utils"
import { SidebarPanel } from "./sidebar-panel"
import type { FileNode } from "@/types/wiki"
import type { ChapterImportCandidate, ImportedChapter, ImportedChapterMemoryProgress, ImportedChapterMemoryResult } from "@/lib/novel/chapter"
import type { OutlineImportCandidate } from "@/lib/novel/director"
import type { MemoryCenterData } from "@/lib/novel/memory"
import zhLocale from "@/i18n/zh.json"

function lookupZhLocale(key: string): string | undefined {
  let o: unknown = zhLocale
  for (const p of key.split(".")) {
    if (o == null || typeof o !== "object") return undefined
    o = (o as Record<string, unknown>)[p]
  }
  return typeof o === "string" ? o : undefined
}

interface ProjectLike {
  id: string
  name: string
  path: string
}

interface WikiStateLike {
  project: ProjectLike | null
  activeView: string
  novelMode: boolean
  selectedFile: string | null
  selectedMemoryCenterEntry: string | null
  chapterCreateNonce: number
  setSelectedMemoryCenterEntry: ReturnType<typeof vi.fn>
  setSelectedFile: ReturnType<typeof vi.fn>
  setFileTree: ReturnType<typeof vi.fn>
  dataVersion: number
  searchHistory: string[]
  setActiveView: ReturnType<typeof vi.fn>
  setSearchTrigger: ReturnType<typeof vi.fn>
  bumpDataVersion: ReturnType<typeof vi.fn>
}

const DEFAULT_PROJECT: ProjectLike = { id: "p1", name: "MyBook", path: "/p/mybook" }


const mocks = vi.hoisted(() => {
  const state: WikiStateLike = {
    project: null,
    activeView: "wiki",
    novelMode: true,
    selectedFile: null,
    selectedMemoryCenterEntry: null,
    chapterCreateNonce: 0,
    setSelectedMemoryCenterEntry: vi.fn(),
    setSelectedFile: vi.fn(),
    setFileTree: vi.fn(),
    dataVersion: 0,
    searchHistory: [],
    setActiveView: vi.fn(),
    setSearchTrigger: vi.fn(),
    bumpDataVersion: vi.fn(),
  }
  const getStateSnapshot: { bumpDataVersion: ReturnType<typeof vi.fn> } = {
    bumpDataVersion: vi.fn(),
  }
  const importProgressActions = {
    startTask: vi.fn(),
    updateTask: vi.fn(),
    finishTask: vi.fn(),
    markCancelling: vi.fn(),
    cancelTask: vi.fn(),
  }
  return {
    state,
    getStateSnapshot,
    importProgressActions,
    t: vi.fn((key: string, opts?: Record<string, unknown>) => {
      const found = lookupZhLocale(key)
      const template = found ?? (opts && typeof opts.defaultValue === "string" ? opts.defaultValue : key)
      return template.replace(/\{\{(\w+)\}\}/g, (_, k) =>
        opts && k in opts ? String(opts[k]) : `{{${k}}}`,
      )
    }),
    // fs
    createDirectory: vi.fn<(path: string) => Promise<void>>(async () => {}),
    fileExists: vi.fn<(path: string) => Promise<boolean>>(async () => false),
    listDirectory: vi.fn<(path: string) => Promise<FileNode[]>>(async () => []),
    preprocessFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
    readFile: vi.fn<(path: string) => Promise<string>>(async () => ""),
    writeFileAtomic: vi.fn<(path: string, contents: string) => Promise<void>>(async () => {}),
    // libs
    countChapterBodyWords: vi.fn<(markdown: string) => number>(() => 0),
    buildChapterTotalWordCountLabel: vi.fn<(n: number) => string>((n: number) => `total:${n}`),
    getFileName: vi.fn<(p: string) => string>((p: string) => p.split("/").pop() ?? p),
    getFileStem: vi.fn<(p: string) => string>((p: string) => (p.split("/").pop() ?? p).replace(/\.\w+$/, "")),
    normalizePath: vi.fn<(p: string) => string>((p: string) => p),
    flattenMdFiles: vi.fn<
      (nodes: Array<{ name: string; path: string; is_dir: boolean; children?: unknown[] }>) => Array<{ name: string; path: string }>
    >((nodes) => nodes.map(({ name, path }) => ({ name, path }))),
    getNextChapterNumber: vi.fn<(projectPath: string) => Promise<number>>(async () => 1),
    invalidateChapterCache: vi.fn<(projectPath?: string) => void>(() => {}),
    makeChapterFileName: vi.fn<(title: string, n?: number | null) => string>((title: string, n?: number | null) => `chapter-${n ?? "?"}-${title}.md`),
    sortChapterImportCandidates: vi.fn<(candidates: readonly ChapterImportCandidate[]) => ChapterImportCandidate[]>((c) => [...c]),
    makeDefaultChapterTitle: vi.fn<(n: number) => string>((n: number) => `第${n}章`),
    makeSafeFileSlug: vi.fn<(title: string) => string>((title: string) => title),
    collectChapterImportCandidatesFromFolder: vi.fn<(selectedFolder: string) => Promise<ChapterImportCandidate[]>>(async () => []),
    collectOutlineImportCandidatesFromFolder: vi.fn<(selectedFolder: string) => Promise<OutlineImportCandidate[]>>(async () => []),
    importChapterFiles: vi.fn<
      (projectPath: string, sourcePaths: readonly string[], options: { finalForMemoryExtraction: boolean }) => Promise<ImportedChapter[]>
    >(async () => []),
    importWholeTxtNovel: vi.fn<
      (projectPath: string, sourcePath: string, options?: { finalForMemoryExtraction?: boolean; conflictStrategy?: string }) => Promise<{
        imported: ImportedChapter[]
        detectedCount: number
        skippedCount: number
        remappedCount: number
        warnings: string[]
      }>
    >(async () => ({ imported: [], detectedCount: 0, skippedCount: 0, remappedCount: 0, warnings: [] })),
    previewWholeTxtChapters: vi.fn<
      (sourcePath: string) => Promise<{
        chapters: Array<{ order: number; detectedChapterNumber: number | null; title: string; body: string; wordCount: number; preview: string }>
        totalWords: number
        warnings: string[]
      }>
    >(async () => ({ chapters: [], totalWords: 0, warnings: [] })),
    importOutlineCandidates: vi.fn<(projectPath: string, candidates: readonly OutlineImportCandidate[]) => Promise<string[]>>(async () => []),
    importOutlineFiles: vi.fn<(projectPath: string, sourcePaths: string[]) => Promise<string[]>>(async () => []),
    runImportedChapterMemoryExtraction: vi.fn<
      (args: {
        projectPath: string
        chapterPaths: readonly string[]
        signal?: AbortSignal
        reviewModel?: string
        ingestChapter: (projectPath: string, chapterPath: string, reviewModel?: string) => Promise<{ snapshot: unknown | null; failReason?: string }>
        onProgress?: (progress: ImportedChapterMemoryProgress) => void
      }) => Promise<ImportedChapterMemoryResult>
    >(async () => ({ cancelled: false, completed: 0, pending: 0, partial: 0, failed: 0, errors: [] })),
    runOutlineIngestTask: vi.fn<(taskId: string) => Promise<void>>(async () => {}),
    createOutlineIngestTask: vi.fn<(projectPath: string, outlinePath: string) => string>((_p: string, path: string) => `outline-task:${path}`),
    ingestChapter: vi.fn<
      (projectPath: string, chapterPath: string, reviewModel?: string) => Promise<{ snapshot: unknown | null; failReason?: string }>
    >(async () => ({ snapshot: null })),
    loadMemoryCenterData: vi.fn<(projectPath: string) => Promise<MemoryCenterData | null>>(async () => null),
    openExternalUrl: vi.fn<(url: string) => Promise<void>>(async () => {}),
    dialogOpen: vi.fn<(options?: unknown) => Promise<unknown>>(async () => null),
    CHAPTER_IMPORT_EXTENSIONS: ["txt", "md", "mdx", "doc", "docx"],
    OUTLINE_IMPORT_EXTENSIONS: ["md", "mdx"],
    toastError: vi.fn(),
    toastInfo: vi.fn(),
    toastSuccess: vi.fn(),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: { error: mocks.toastError, info: mocks.toastInfo, success: mocks.toastSuccess },
}))

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({ t: mocks.t }),
}))

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
      useWikiStore: Object.assign(
        (selector: (s: WikiStateLike) => unknown) => selector(mocks.state),
        { getState: () => mocks.getStateSnapshot },
      ),
    
  }
})

vi.mock("@/stores/import-progress-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/import-progress-store")>()
  return {
    ...actual,
      useImportProgressStore: Object.assign(
        (selector: (s: unknown) => unknown) => selector({}),
        { getState: () => mocks.importProgressActions },
      ),
    
  }
})

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
      createDirectory: mocks.createDirectory,
      fileExists: mocks.fileExists,
      listDirectory: mocks.listDirectory,
      pickOpen: mocks.dialogOpen,
      preprocessFile: mocks.preprocessFile,
      readFile: mocks.readFile,
      writeFileAtomic: mocks.writeFileAtomic,
    
  }
})

vi.mock("@/lib/chapter-word-count", () => ({
  countChapterBodyWords: mocks.countChapterBodyWords,
}))

vi.mock("@/lib/chapter-display", () => ({
  buildChapterTotalWordCountLabel: mocks.buildChapterTotalWordCountLabel,
}))

vi.mock("@/lib/path-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/path-utils")>()
  return {
    ...actual,
      getFileName: mocks.getFileName,
      getFileStem: mocks.getFileStem,
      normalizePath: mocks.normalizePath,
    
  }
})

vi.mock("@/lib/novel/chapter-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter-utils")>()
  return {
    ...actual,
      flattenMdFiles: mocks.flattenMdFiles,
      getNextChapterNumber: mocks.getNextChapterNumber,
      invalidateChapterCache: mocks.invalidateChapterCache,
    
  }
})

vi.mock("@/lib/novel/outline-import", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/outline-import")>()
  return {
    ...actual,
      OUTLINE_IMPORT_EXTENSIONS: mocks.OUTLINE_IMPORT_EXTENSIONS,
      collectOutlineImportCandidatesFromFolder: mocks.collectOutlineImportCandidatesFromFolder,
      importOutlineCandidates: mocks.importOutlineCandidates,
      importOutlineFiles: mocks.importOutlineFiles,
    
  }
})

vi.mock("@/lib/novel/chapter-import", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter-import")>()
  return {
    ...actual,
      CHAPTER_IMPORT_EXTENSIONS: mocks.CHAPTER_IMPORT_EXTENSIONS,
      collectChapterImportCandidatesFromFolder: mocks.collectChapterImportCandidatesFromFolder,
      importChapterFiles: mocks.importChapterFiles,
      importWholeTxtNovel: mocks.importWholeTxtNovel,
      previewWholeTxtChapters: mocks.previewWholeTxtChapters,
      runImportedChapterMemoryExtraction: mocks.runImportedChapterMemoryExtraction,
      sortChapterImportCandidates: mocks.sortChapterImportCandidates,
    
  }
})

vi.mock("@/lib/wiki-filename", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/wiki-filename")>()
  return {
    ...actual,
      makeChapterFileName: mocks.makeChapterFileName,
      makeDefaultChapterTitle: mocks.makeDefaultChapterTitle,
      makeSafeFileSlug: mocks.makeSafeFileSlug,
    
  }
})

vi.mock("@/lib/open-external-url", () => ({
  openExternalUrl: mocks.openExternalUrl,
}))

vi.mock("@/lib/novel/memory-center", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory-center")>()
  return {
    ...actual,
      loadMemoryCenterData: mocks.loadMemoryCenterData,
    
  }
})

vi.mock("@/lib/novel/chapter-ingest", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter-ingest")>()
  return {
    ...actual,
      ingestChapter: mocks.ingestChapter,
    
  }
})

vi.mock("@/lib/novel/outline-generation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/outline-generation")>()
  return {
    ...actual,
      createOutlineIngestTask: mocks.createOutlineIngestTask,
      runOutlineIngestTask: mocks.runOutlineIngestTask,
    
  }
})

vi.mock("@/components/ui/button", () => ({
  Button: ({
    children,
    onClick,
    disabled,
    title,
    type = "button",
    className,
    "aria-label": ariaLabel,
    "aria-haspopup": ariaHaspopup,
    "aria-expanded": ariaExpanded,
    "data-testid": testId,
  }: {
    children?: ReactNode
    onClick?: () => void
    disabled?: boolean
    title?: string
    type?: "button" | "submit" | "reset"
    className?: string
    "aria-label"?: string
    "aria-haspopup"?: "menu" | "listbox" | "tree" | "grid" | "dialog" | boolean
    "aria-expanded"?: boolean
    "data-testid"?: string
  }) => (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      title={title}
      className={className}
      aria-label={ariaLabel}
      aria-haspopup={ariaHaspopup}
      aria-expanded={ariaExpanded}
      data-testid={testId}
    >
      {children}
    </button>
  ),
}))

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open: boolean
    onOpenChange: (open: boolean) => void
    children?: ReactNode
  }) =>
    open ? (
      <div data-testid="dialog-root">
        {children}
        <button type="button" data-testid="dialog-close" onClick={() => onOpenChange(false)}>
          close
        </button>
        <button type="button" data-testid="dialog-reopen" onClick={() => onOpenChange(true)}>
          reopen
        </button>
      </div>
    ) : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div data-testid="dialog-content">{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}))

vi.mock("@/components/layout/knowledge-tree", () => ({
  KnowledgeTree: ({
    filterType,
    refreshKey,
    pendingPages,
    onRemovePendingPage,
    onRequestCreate,
    batchExtractTrigger,
  }: {
    filterType: "chapter" | "outline"
    refreshKey?: number
    pendingPages?: Array<{ path: string; type: string }>
    onRemovePendingPage?: (pagePath: string) => void
    onRequestCreate?: (request: { kind: string; parentDir?: string }) => void
    batchExtractTrigger?: { key: number; seedChapter: number | null } | null
  }) => (
    <div data-testid="knowledge-tree">
      <span data-testid="kt-filter">{filterType}</span>
      <span data-testid="kt-refresh">{String(refreshKey ?? 0)}</span>
      <span data-testid="kt-pending">{JSON.stringify((pendingPages ?? []).map((p) => p.path))}</span>
      <span data-testid="kt-batch-trigger">{batchExtractTrigger ? JSON.stringify(batchExtractTrigger) : "none"}</span>
      <button type="button" data-testid="kt-create" onClick={() => onRequestCreate?.({ kind: filterType })}>
        create
      </button>
      <button
        type="button"
        data-testid="kt-create-parent"
        onClick={() => onRequestCreate?.({ kind: filterType, parentDir: `/p/mybook/wiki/chapters/v1` })}
      >
        create-parent
      </button>
      <button
        type="button"
        data-testid="kt-create-secondary"
        onClick={() => onRequestCreate?.({ kind: filterType === "chapter" ? "volume" : "folder" })}
      >
        create-secondary
      </button>
      <button
        type="button"
        data-testid="kt-remove"
        onClick={() => onRemovePendingPage?.((pendingPages ?? [])[0]?.path ?? "")}
      >
        remove
      </button>
    </div>
  ),
  RawSourcesSection: () => <div data-testid="raw-sources" />,
}))

vi.mock("./trash-panel", () => ({ TrashPanel: () => <div data-testid="trash-panel">trash</div> }))
vi.mock("./graph-sidebar-panel", () => ({ GraphSidebarPanel: () => <div data-testid="graph-panel">graph</div> }))
vi.mock("./soul-sidebar-panel", () => ({ SoulSidebarPanel: () => <div data-testid="soul-panel">soul</div> }))
vi.mock("./review-center-sidebar-panel", () => ({
  ReviewCenterSidebarPanel: () => <div data-testid="review-panel">review</div>,
}))
vi.mock("./book-analysis-sidebar-panel", () => ({
  BookAnalysisSidebarPanel: () => <div data-testid="book-panel">book</div>,
}))
vi.mock("./director-sidebar-panel", () => ({
  DirectorSidebarPanel: () => <div data-testid="director-panel">director</div>,
}))
vi.mock("@/components/skill-library/unified-skill-library-sidebar-panel", () => ({
  UnifiedSkillLibrarySidebarPanel: () => <div data-testid="skill-library-panel">skills</div>,
}))

function renderSidebar(initial?: Partial<WikiStateLike>): {
  container: HTMLElement
  setState: (updates: Partial<WikiStateLike>) => void
  unmount: () => void
} {
  Object.assign(mocks.state, initial)
  const utils = render(<SidebarPanel />)
  return {
    container: utils.container,
    unmount: utils.unmount,
    setState(updates) {
      Object.assign(mocks.state, updates)
      utils.rerender(<SidebarPanel />)
    },
  }
}

async function flushAsync(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0))
  })
}

function flush(): void {
  act(() => {})
}

const CH1 = "/p/mybook/wiki/chapters/ch1.md"

describe("SidebarPanel 视图路由", () => {
  beforeEach(() => {
    cleanup()
    setupDomGlobals()
    vi.clearAllMocks()
    Object.assign(mocks.state, {
      project: DEFAULT_PROJECT,
      activeView: "wiki",
      novelMode: true,
      selectedFile: null,
      selectedMemoryCenterEntry: null,
      dataVersion: 0,
      searchHistory: [],
    })
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.loadMemoryCenterData.mockResolvedValue(null)
    mocks.flattenMdFiles.mockImplementation(
      (nodes) => nodes.filter((n) => !n.is_dir && n.name.endsWith(".md")).map((n) => ({ name: n.name, path: n.path })),
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("graph/soul/reviewCenter/bookAnalysis/trash 视图渲染对应面板", () => {
    for (const [view, testId] of [
      ["graph", "graph-panel"],
      ["soul", "soul-panel"],
      ["reviewCenter", "review-panel"],
      ["bookAnalysis", "book-panel"],
      ["trash", "trash-panel"],
    ] as const) {
      const { unmount } = renderSidebar({ activeView: view })
      expect(screen.getByTestId(testId)).toBeInTheDocument()
      unmount()
    }
  })

  it("director / skillLibrary / writingSkillLibrary / skillFavorites 视图渲染对应面板", () => {
    for (const [view, testId] of [
      ["director", "director-panel"],
      ["skillLibrary", "skill-library-panel"],
      ["writingSkillLibrary", "skill-library-panel"],
      ["skillFavorites", "skill-library-panel"],
    ] as const) {
      const { unmount } = renderSidebar({ activeView: view })
      expect(screen.getByTestId(testId)).toBeInTheDocument()
      unmount()
    }
  })

  it("search 视图：无历史时显示空态", () => {
    renderSidebar({ activeView: "search", searchHistory: [] })
    expect(screen.getByText("暂无历史搜索")).toBeInTheDocument()
    expect(screen.getByText("剧情搜索")).toBeInTheDocument()
  })

  it("search 视图：点击历史项触发搜索", () => {
    renderSidebar({ activeView: "search", searchHistory: ["关键词一", "关键词二"] })
    const buttons = screen.getAllByRole("button")
    expect(buttons).toHaveLength(2)
    fireEvent.click(screen.getByText("关键词一"))
    expect(mocks.state.setActiveView).toHaveBeenCalledWith("search")
    expect(mocks.state.setSearchTrigger).toHaveBeenCalledWith(expect.objectContaining({ query: "关键词一" }))
    const trigger = mocks.state.setSearchTrigger.mock.calls[0]?.[0] as { ts: number }
    expect(typeof trigger.ts).toBe("number")
  })

  it("lint+novelMode 且无项目时渲染记忆中心标题与禁用条目", async () => {
    renderSidebar({ activeView: "lint", novelMode: true, project: null })
    await flushAsync()
    expect(screen.getByText("记忆中心")).toBeInTheDocument()
    expect(mocks.loadMemoryCenterData).not.toHaveBeenCalled()
    const buttons = screen.getAllByRole("button")
    expect(buttons.some((b) => b.textContent === "最近章节快照0")).toBe(true)
  })

  it("lint+novelMode：加载中显示 spinner，成功后渲染条目计数", async () => {
    let resolveData!: (value: MemoryCenterData | null) => void
    mocks.loadMemoryCenterData.mockReturnValue(
      new Promise((resolve) => {
        resolveData = resolve
      }),
    )
    const { setState } = renderSidebar({ activeView: "lint", novelMode: true, project: DEFAULT_PROJECT })
    expect(screen.getByText("正在加载记忆中心...")).toBeInTheDocument()

    act(() => {
      resolveData({
        stats: { snapshotCount: 2, syncedSnapshotCount: 0, characterCount: 0, activeForeshadowingCount: 0, memoryFileCount: 0 },
        snapshots: [{ chapterNumber: 1, summary: "", endingHook: "", memorySynced: false, snapshotPath: "", characterStateChanges: [], knowledgeChanges: [], foreshadowingChanges: [], timelineEvents: [], hasMoreCharacterStateChanges: false, hasMoreKnowledgeChanges: false, hasMoreForeshadowingChanges: false, hasMoreTimelineEvents: false }],
        files: [
          {
            key: "character-states",
            title: "character-states",
            path: "/x",
            sections: [{ title: "s", groups: [{ title: "g1", items: [] }, { title: "g2", items: [] }], items: ["a", "b", "c"] }],
          },
          {
            key: "character-cognition",
            title: "character-cognition",
            path: "/x",
            sections: [{ title: "s", groups: [], items: ["a"] }],
          },
        ],
        dismantlingProjects: [],
      })
    })
    await flushAsync()

    expect(screen.getByText("人物状态")).toBeInTheDocument()
    expect(screen.getByText("角色认知")).toBeInTheDocument()
    expect(screen.getByText("伏笔推进")).toBeInTheDocument()
    expect(screen.getByText("时间线")).toBeInTheDocument()
    expect(screen.getByText("设定事实")).toBeInTheDocument()
    expect(screen.getByText("冲突与矛盾")).toBeInTheDocument()
    expect(screen.getByText("最近章节快照")).toBeInTheDocument()
    // 条目计数：snapshots=2 / character-states=5 / cognition=1 / 缺失文件=0
    const snapshotBtn = screen.getByRole("button", { name: /最近章节快照/ })
    expect(snapshotBtn.textContent).toContain("2")
    const statesBtn = screen.getByRole("button", { name: /人物状态/ })
    expect(statesBtn.textContent).toContain("5")
    const cognitionBtn = screen.getByRole("button", { name: /角色认知/ })
    expect(cognitionBtn.textContent).toContain("1")
    const timelineBtn = screen.getByRole("button", { name: /时间线/ })
    expect(timelineBtn).toBeDisabled()
    expect(timelineBtn.textContent).toContain("0")

    fireEvent.click(statesBtn)
    expect(mocks.state.setSelectedMemoryCenterEntry).toHaveBeenCalledWith("character-states")

    // 刷新按钮再次加载
    fireEvent.click(screen.getByTitle("刷新"))
    await waitFor(() => expect(mocks.loadMemoryCenterData).toHaveBeenCalledTimes(2))
    await flushAsync()

    // 离开 lint 视图后清理数据
    setState({ activeView: "wiki" })
    await flushAsync()
    expect(screen.queryByText("正在加载记忆中心...")).not.toBeInTheDocument()
  })

  it("lint+novelMode：加载失败显示错误与刷新按钮", async () => {
    mocks.loadMemoryCenterData.mockRejectedValue(new Error("memory boom"))
    const { setState } = renderSidebar({ activeView: "lint", novelMode: true, project: DEFAULT_PROJECT })
    await waitFor(() => expect(screen.getByText("memory boom")).toBeInTheDocument())

    mocks.loadMemoryCenterData.mockResolvedValue({ stats: { snapshotCount: 0, syncedSnapshotCount: 0, characterCount: 0, activeForeshadowingCount: 0, memoryFileCount: 0 }, snapshots: [], files: [], dismantlingProjects: [] })
    fireEvent.click(screen.getByTitle("刷新"))
    await waitFor(() => expect(mocks.loadMemoryCenterData).toHaveBeenCalledTimes(2))
    await flushAsync()
    expect(screen.queryByText("memory boom")).not.toBeInTheDocument()

    setState({ activeView: "lint", novelMode: true, project: null })
    fireEvent.click(screen.getByTitle("刷新"))
    await flushAsync()
    expect(mocks.loadMemoryCenterData).toHaveBeenCalledTimes(2)
  })

  it("lint+novelMode：入口为 dismantling-library 时自动清空选择", async () => {
    const { setState } = renderSidebar({
      activeView: "lint",
      novelMode: true,
      project: DEFAULT_PROJECT,
      selectedMemoryCenterEntry: "dismantling-library",
    })
    await flushAsync()
    expect(mocks.state.setSelectedMemoryCenterEntry).toHaveBeenCalledWith(null)

    // 非 lint 视图不触发清空
    mocks.state.setSelectedMemoryCenterEntry.mockClear()
    setState({ activeView: "wiki" })
    await flushAsync()
    expect(mocks.state.setSelectedMemoryCenterEntry).not.toHaveBeenCalled()
  })

  it("非 lint 视图不加载记忆数据", async () => {
    const { setState } = renderSidebar({ activeView: "wiki", project: DEFAULT_PROJECT })
    await flushAsync()
    expect(mocks.loadMemoryCenterData).not.toHaveBeenCalled()
    setState({ activeView: "lint", novelMode: false, project: DEFAULT_PROJECT })
    await flushAsync()
    expect(mocks.loadMemoryCenterData).not.toHaveBeenCalled()
  })

  it("记忆加载：卸载后 resolve/reject 均跳过状态更新", async () => {
    let resolveData!: (value: MemoryCenterData | null) => void
    mocks.loadMemoryCenterData.mockReturnValue(
      new Promise((resolve) => {
        resolveData = resolve
      }),
    )
    const first = renderSidebar({ activeView: "lint", novelMode: true, project: DEFAULT_PROJECT })
    first.unmount()
    act(() => {
      resolveData({ stats: { snapshotCount: 1, syncedSnapshotCount: 0, characterCount: 0, activeForeshadowingCount: 0, memoryFileCount: 0 }, snapshots: [], files: [], dismantlingProjects: [] })
    })
    await flushAsync()

    let rejectData!: (reason: unknown) => void
    mocks.loadMemoryCenterData.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectData = reject
      }),
    )
    const second = renderSidebar({ activeView: "lint", novelMode: true, project: DEFAULT_PROJECT })
    second.unmount()
    act(() => {
      rejectData(new Error("late boom"))
    })
    await flushAsync()
  })

  it("记忆加载：非 Error 拒绝时显示 String(err)", async () => {
    mocks.loadMemoryCenterData.mockRejectedValue("boom-str")
    renderSidebar({ activeView: "lint", novelMode: true, project: DEFAULT_PROJECT })
    await waitFor(() => expect(screen.getByText("boom-str")).toBeInTheDocument())
  })

  it("记忆中心：刷新失败显示错误，非 Error 拒绝同样显示", async () => {
    const firstRender = renderSidebar({ activeView: "lint", novelMode: true, project: DEFAULT_PROJECT })
    await flushAsync()
    expect(mocks.loadMemoryCenterData).toHaveBeenCalledTimes(1)

    mocks.loadMemoryCenterData.mockRejectedValue(new Error("refresh boom"))
    fireEvent.click(screen.getByTitle("刷新"))
    await waitFor(() => expect(screen.getByText("refresh boom")).toBeInTheDocument())
    expect(mocks.loadMemoryCenterData).toHaveBeenCalledTimes(2)

    mocks.loadMemoryCenterData.mockRejectedValue("refresh-boom-str")
    fireEvent.click(screen.getByTitle("刷新"))
    await waitFor(() => expect(screen.getByText("refresh-boom-str")).toBeInTheDocument())
    expect(mocks.loadMemoryCenterData).toHaveBeenCalledTimes(3)
    firstRender.unmount()
  })

  it("记忆中心：dataVersion 变化自动重新加载（R2-U11）", async () => {
    const view = renderSidebar({
      activeView: "lint",
      novelMode: true,
      project: DEFAULT_PROJECT,
      dataVersion: 0,
    })
    await flushAsync()
    expect(mocks.loadMemoryCenterData).toHaveBeenCalledTimes(1)

    view.setState({ dataVersion: 1 })
    await waitFor(() => expect(mocks.loadMemoryCenterData).toHaveBeenCalledTimes(2))
    view.unmount()
  })

  it("记忆中心：选中条目时渲染 secondary 变体按钮", async () => {
    renderSidebar({
      activeView: "lint",
      novelMode: true,
      project: DEFAULT_PROJECT,
      selectedMemoryCenterEntry: "character-states",
    })
    await flushAsync()
    const statesBtn = screen.getByRole("button", { name: /人物状态/ })
    expect(statesBtn).toBeInTheDocument()
  })

  it("记忆决策对话框：reopen 回调不关闭", async () => {
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    mocks.state.project = DEFAULT_PROJECT
    const { setState } = renderSidebar()
    setState({ activeView: "wiki" })
    await flushAsync()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("dialog-reopen"))
    expect(screen.getByText("选择章节导入方式")).toBeInTheDocument()
  })
})

describe("SidebarPanel 知识模式（章节）", () => {
  beforeEach(() => {
    cleanup()
    setupDomGlobals()
    vi.clearAllMocks()
    Object.assign(mocks.state, {
      project: DEFAULT_PROJECT,
      activeView: "wiki",
      novelMode: true,
      selectedFile: null,
      selectedMemoryCenterEntry: null,
      dataVersion: 0,
      searchHistory: [],
    })
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.fileExists.mockResolvedValue(false)
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.dialogOpen.mockResolvedValue(null)
    mocks.importChapterFiles.mockResolvedValue([])
    mocks.importWholeTxtNovel.mockResolvedValue({ imported: [], detectedCount: 0, skippedCount: 0, remappedCount: 0, warnings: [] })
    mocks.previewWholeTxtChapters.mockResolvedValue({ chapters: [], totalWords: 0, warnings: [] })
    mocks.runImportedChapterMemoryExtraction.mockResolvedValue({ cancelled: false, completed: 0, pending: 0, partial: 0, failed: 0, errors: [] })
    mocks.getNextChapterNumber.mockResolvedValue(1)
    mocks.importProgressActions.startTask.mockReturnValue("task-1")
    mocks.flattenMdFiles.mockImplementation(
      (nodes) => nodes.filter((n) => !n.is_dir && n.name.endsWith(".md")).map((n) => ({ name: n.name, path: n.path })),
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("知识模式默认渲染：标题/帮助/字数/使用指南/RawSources", async () => {
    mocks.listDirectory.mockImplementation(async (path: string) => {
      if (path === "/p/mybook/wiki/chapters") {
        return [{ name: "c1.md", path: CH1, is_dir: false }]
      }
      return []
    })
    mocks.readFile.mockResolvedValue("# 第一章\n\n正文")
    mocks.countChapterBodyWords.mockReturnValue(1234)
    renderSidebar()
    await waitFor(() => expect(screen.getByText("total:1234")).toBeInTheDocument())
    expect(screen.getAllByText("章节").length).toBeGreaterThanOrEqual(1)
    expect(screen.getByTestId("sidebar-quick-bridges")).toBeInTheDocument()
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("chapter")
    expect(screen.getByTestId("raw-sources")).toBeInTheDocument()

    fireEvent.click(screen.getByText("使用说明"))
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(expect.stringContaining("feishu.cn"))
  })

  it("字数统计：读取失败或非章节模式时置空", async () => {
    mocks.listDirectory.mockRejectedValue(new Error("no chapters"))
    const { setState } = renderSidebar()
    await flushAsync()
    expect(screen.queryByText(/^total:/)).not.toBeInTheDocument()

    mocks.listDirectory.mockResolvedValue([])
    setState({ activeView: "sources" })
    await flushAsync()
    expect(screen.queryByText(/^total:/)).not.toBeInTheDocument()
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("outline")
  })

  it("字数统计：卸载后完成回调不更新状态", async () => {
    let resolveList!: (value: FileNode[]) => void
    mocks.listDirectory.mockReturnValue(
      new Promise((resolve) => {
        resolveList = resolve
      }),
    )
    const { unmount } = renderSidebar()
    unmount()
    act(() => {
      resolveList([{ name: "c1.md", path: CH1, is_dir: false }])
    })
    await flushAsync()
    expect(mocks.countChapterBodyWords).toHaveBeenCalled()
  })

  it("章节工具栏批量提取按钮、导入菜单 role=menu/menuitem 与整本 TXT 入口", () => {
    renderSidebar()
    const batchBtn = screen.getByTestId("sidebar-batch-extract-button")
    expect(screen.getByTestId("kt-batch-trigger")).toHaveTextContent("none")
    fireEvent.click(batchBtn)
    expect(screen.getByTestId("kt-batch-trigger")).toHaveTextContent('{"key":1,"seedChapter":null}')

    const menuButton = screen.getByRole("button", { name: "导入" })
    expect(menuButton).toHaveAttribute("aria-haspopup", "menu")
    expect(menuButton).toHaveAttribute("aria-expanded", "false")
    fireEvent.click(menuButton)
    expect(menuButton).toHaveAttribute("aria-expanded", "true")
    const menu = screen.getByRole("menu")
    const items = within(menu).getAllByRole("menuitem")
    expect(items).toHaveLength(3)
    expect(screen.getByText("导入文件")).toBeInTheDocument()
    expect(screen.getByText("导入文件夹")).toBeInTheDocument()
    expect(screen.getByText("整本 TXT 拆章导入")).toBeInTheDocument()

    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()

    fireEvent.click(menuButton)
    expect(screen.getByText("导入文件")).toBeInTheDocument()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()

    fireEvent.click(menuButton)
    fireEvent.mouseDown(screen.getByText("导入文件"))
    expect(screen.getByText("导入文件")).toBeInTheDocument()

    fireEvent.click(menuButton)
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()
  })

  it("章节导入文件：三选一「标记已定稿并批量提取」打开批量提取向导且绝不裸调 ingestChapter", async () => {
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md", "/tmp/ch2.md"])
    mocks.importChapterFiles.mockResolvedValue([{ sourcePath: CH1, path: CH1, title: "第一章", chapterNumber: 1 }])
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    const dialog = within(screen.getByTestId("dialog-content"))
    expect(dialog.getByText(/本次将导入/)).toBeInTheDocument()
    expect(mocks.t).toHaveBeenCalledWith(
      "sidebar.chapterImportDecisionDesc",
      expect.objectContaining({ count: 2 }),
    )

    fireEvent.click(dialog.getByText("标记已定稿并批量提取"))
    await waitFor(() =>
      expect(mocks.importChapterFiles).toHaveBeenCalledWith("/p/mybook", ["/tmp/ch1.md", "/tmp/ch2.md"], {
        finalForMemoryExtraction: true,
      }),
    )
    await waitFor(() =>
      expect(screen.getByTestId("kt-batch-trigger")).toHaveTextContent('{"key":1,"seedChapter":1}'),
    )
    expect(mocks.runImportedChapterMemoryExtraction).not.toHaveBeenCalled()
    expect(mocks.ingestChapter).not.toHaveBeenCalled()
    expect(mocks.importProgressActions.startTask).not.toHaveBeenCalled()
    expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("/p/mybook")
    expect(mocks.state.setFileTree).toHaveBeenCalled()
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith(CH1)
    expect(mocks.getStateSnapshot.bumpDataVersion).toHaveBeenCalled()
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()
  })

  it("章节导入文件：三选一「作为草稿导入」写草稿且不打开批量提取", async () => {
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    mocks.importChapterFiles.mockResolvedValue([{ sourcePath: CH1, path: CH1, title: "第一章", chapterNumber: 1 }])
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    fireEvent.click(screen.getByText("作为草稿导入"))
    await waitFor(() =>
      expect(mocks.importChapterFiles).toHaveBeenCalledWith("/p/mybook", ["/tmp/ch1.md"], {
        finalForMemoryExtraction: false,
      }),
    )
    await flushAsync()
    expect(screen.getByTestId("kt-batch-trigger")).toHaveTextContent("none")
    expect(mocks.runImportedChapterMemoryExtraction).not.toHaveBeenCalled()
    expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("/p/mybook")
  })

  it("章节导入文件：三选一「标记已定稿（暂不提取）」写 final 且不触发提取", async () => {
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    mocks.importChapterFiles.mockResolvedValue([{ sourcePath: CH1, path: CH1, title: "第一章", chapterNumber: 1 }])
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    fireEvent.click(screen.getByText("标记已定稿（暂不提取）"))
    await waitFor(() =>
      expect(mocks.importChapterFiles).toHaveBeenCalledWith("/p/mybook", ["/tmp/ch1.md"], {
        finalForMemoryExtraction: true,
      }),
    )
    await flushAsync()
    expect(screen.getByTestId("kt-batch-trigger")).toHaveTextContent("none")
    expect(mocks.runImportedChapterMemoryExtraction).not.toHaveBeenCalled()
    expect(mocks.ingestChapter).not.toHaveBeenCalled()
  })

  it("整本 TXT 拆章导入：预览识章数 → 调 importWholeTxtNovel → 打开批量提取向导", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/book.txt")
    mocks.previewWholeTxtChapters.mockResolvedValue({
      chapters: [
        { order: 1, detectedChapterNumber: 1, title: "第一章 开端", body: "正文1", wordCount: 500, preview: "正文1" },
        { order: 2, detectedChapterNumber: 2, title: "第二章 进展", body: "正文2", wordCount: 600, preview: "正文2" },
      ],
      totalWords: 1100,
      warnings: [],
    })
    mocks.importWholeTxtNovel.mockResolvedValue({
      imported: [
        { sourcePath: "/tmp/book.txt", path: CH1, title: "第一章 开端", chapterNumber: 1 },
        { sourcePath: "/tmp/book.txt", path: "/p/mybook/wiki/chapters/ch2.md", title: "第二章 进展", chapterNumber: 2 },
      ],
      detectedCount: 2,
      skippedCount: 0,
      remappedCount: 0,
      warnings: [],
    })
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("整本 TXT 拆章导入"))
    await waitFor(() => expect(mocks.previewWholeTxtChapters).toHaveBeenCalledWith("/tmp/book.txt"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    expect(within(screen.getByTestId("dialog-content")).getByText(/识别出/)).toBeInTheDocument()
    expect(mocks.t).toHaveBeenCalledWith(
      "sidebar.wholeTxtDetectedSummary",
      expect.objectContaining({ fileName: "book.txt", count: 2, words: 1100 }),
    )

    fireEvent.click(screen.getByText("标记已定稿并批量提取"))
    await waitFor(() =>
      expect(mocks.importWholeTxtNovel).toHaveBeenCalledWith("/p/mybook", "/tmp/book.txt", {
        finalForMemoryExtraction: true,
        conflictStrategy: "auto-offset",
      }),
    )
    await waitFor(() =>
      expect(screen.getByTestId("kt-batch-trigger")).toHaveTextContent('{"key":1,"seedChapter":1}'),
    )
    expect(mocks.runImportedChapterMemoryExtraction).not.toHaveBeenCalled()
    expect(mocks.ingestChapter).not.toHaveBeenCalled()
  })

  it("整本 TXT 拆章导入：0 章识别时 toast 提示并关闭菜单", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/empty.txt")
    mocks.previewWholeTxtChapters.mockResolvedValue({ chapters: [], totalWords: 0, warnings: [] })
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("整本 TXT 拆章导入"))
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith("没有找到可导入的章节文档。"))
    expect(mocks.importWholeTxtNovel).not.toHaveBeenCalled()
  })

  it("章节导入文件：取消导入不执行导入", async () => {
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    fireEvent.click(screen.getByText("取消导入"))
    await flushAsync()
    expect(mocks.importChapterFiles).not.toHaveBeenCalled()
    expect(screen.getByText("导入文件")).toBeInTheDocument()
  })

  it("章节导入文件：关闭对话框等价于取消", async () => {
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    fireEvent.click(screen.getByTestId("dialog-close"))
    await flushAsync()
    expect(mocks.importChapterFiles).not.toHaveBeenCalled()
  })

  it("章节导入文件：空结果时 alert", async () => {
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    mocks.importChapterFiles.mockResolvedValue([])
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    fireEvent.click(screen.getByText("标记已定稿并批量提取"))
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith("没有找到可导入的章节文档。"))
    await flushAsync()
    expect(screen.getByTestId("kt-batch-trigger")).toHaveTextContent("none")
  })

  it("章节导入文件：失败时 alert 导入失败", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    mocks.importChapterFiles.mockRejectedValue(new Error("chapter boom"))
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    fireEvent.click(screen.getByText("标记已定稿并批量提取"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("导入失败：chapter boom"))
    await flushAsync()
    expect(console.error).toHaveBeenCalled()
  })

  it("章节导入文件夹：三选一「标记已定稿并批量提取」打开批量提取向导", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/folder")
    mocks.collectChapterImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/folder/a.md", name: "a.md" }])
    mocks.importChapterFiles.mockResolvedValue([{ sourcePath: CH1, path: CH1, title: "第一章", chapterNumber: 1 }])
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件夹"))
    await waitFor(() =>
      expect(mocks.collectChapterImportCandidatesFromFolder).toHaveBeenCalledWith("/tmp/folder"),
    )
    await waitFor(() => expect(screen.getByText("选择章节导入方式")).toBeInTheDocument())
    fireEvent.click(screen.getByText("标记已定稿并批量提取"))
    await waitFor(() =>
      expect(mocks.importChapterFiles).toHaveBeenCalledWith("/p/mybook", ["/tmp/folder/a.md"], {
        finalForMemoryExtraction: true,
      }),
    )
    await waitFor(() =>
      expect(screen.getByTestId("kt-batch-trigger")).toHaveTextContent('{"key":1,"seedChapter":1}'),
    )
    expect(mocks.runImportedChapterMemoryExtraction).not.toHaveBeenCalled()
    expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("/p/mybook")
  })

  it("章节导入文件夹：无候选时 alert 并关闭菜单", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/folder")
    mocks.collectChapterImportCandidatesFromFolder.mockResolvedValue([])
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件夹"))
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith("没有找到可导入的章节文档。"))
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()
  })

  it("章节导入文件夹：对话框返回数组时守卫返回", async () => {
    mocks.dialogOpen.mockResolvedValue([])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件夹"))
    await flushAsync()
    expect(mocks.collectChapterImportCandidatesFromFolder).not.toHaveBeenCalled()
  })

  it("导入中再次触发被 chapterImporting 守卫拦截", async () => {
    let resolveImport!: (value: ImportedChapter[]) => void
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    mocks.importChapterFiles.mockReturnValue(
      new Promise((resolve) => {
        resolveImport = resolve
      }),
    )
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => screen.getByText("选择章节导入方式"))
    fireEvent.click(screen.getByText("标记已定稿（暂不提取）"))
    await waitFor(() => expect(screen.getByText("导入中...")).toBeInTheDocument())

    fireEvent.click(screen.getByRole("button", { name: "导入中..." }))
    await flushAsync()
    expect(mocks.dialogOpen).toHaveBeenCalledTimes(1)

    act(() => {
      resolveImport([{ sourcePath: CH1, path: CH1, title: "第一章", chapterNumber: 1 }])
    })
    await flushAsync()
  })

  it("章节导入文件：对话框返回单个字符串时归一为数组", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/single.md")
    mocks.importChapterFiles.mockResolvedValue([{ sourcePath: CH1, path: CH1, title: "第一章", chapterNumber: 1 }])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => screen.getByText("选择章节导入方式"))
    fireEvent.click(screen.getByText("标记已定稿（暂不提取）"))
    await waitFor(() =>
      expect(mocks.importChapterFiles).toHaveBeenCalledWith("/p/mybook", ["/tmp/single.md"], {
        finalForMemoryExtraction: true,
      }),
    )
    await flushAsync()
  })

  it("章节导入文件：对话框返回空数组时守卫返回", async () => {
    mocks.dialogOpen.mockResolvedValue([])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await flushAsync()
    expect(screen.queryByText("选择章节导入方式")).not.toBeInTheDocument()
    expect(mocks.importChapterFiles).not.toHaveBeenCalled()
  })

  it("章节导入文件：非 Error 拒绝时 alert 字符串", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue(["/tmp/ch1.md"])
    mocks.importChapterFiles.mockRejectedValue("chapter-boom-str")
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => screen.getByText("选择章节导入方式"))
    fireEvent.click(screen.getByText("标记已定稿并批量提取"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("导入失败：chapter-boom-str"))
    await flushAsync()
  })

  it("章节导入文件夹：取消导入不执行导入", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/folder")
    mocks.collectChapterImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/folder/a.md", name: "a.md" }])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件夹"))
    await waitFor(() => screen.getByText("选择章节导入方式"))
    fireEvent.click(screen.getByText("取消导入"))
    await flushAsync()
    expect(mocks.importChapterFiles).not.toHaveBeenCalled()
  })

  it("章节导入文件夹：失败时 alert 导入失败（Error 对象）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue("/tmp/folder")
    mocks.collectChapterImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/folder/a.md", name: "a.md" }])
    mocks.importChapterFiles.mockRejectedValue(new Error("folder-err"))
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件夹"))
    await waitFor(() => screen.getByText("选择章节导入方式"))
    fireEvent.click(screen.getByText("标记已定稿并批量提取"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("导入失败：folder-err"))
    await flushAsync()
  })

  it("章节导入文件夹：非 Error 拒绝时 alert 导入失败（非 Error）", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue("/tmp/folder")
    mocks.collectChapterImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/folder/a.md", name: "a.md" }])
    mocks.importChapterFiles.mockRejectedValue("folder-boom-str")
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件夹"))
    await waitFor(() => screen.getByText("选择章节导入方式"))
    fireEvent.click(screen.getByText("标记已定稿并批量提取"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("导入失败：folder-boom-str"))
    await flushAsync()
    expect(console.error).toHaveBeenCalled()
  })

  it("章节导入菜单：事件 target 非 Node 时早退", () => {
    const addEventListenerSpy = vi.spyOn(document, "addEventListener")
    const { unmount } = renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))

    const call = [...addEventListenerSpy.mock.calls].reverse().find(([type]) => type === "mousedown")
    const listener = call?.[1] as unknown as (event: MouseEvent) => void
    listener({ target: {} } as unknown as MouseEvent)
    expect(screen.getByText("导入文件")).toBeInTheDocument()

    fireEvent.keyDown(document, { key: "Escape" })
    unmount()
  })

  it("章节导入：无项目时文件、文件夹与整本 TXT 入口均由守卫返回", async () => {
    renderSidebar({ project: null })
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    fireEvent.click(screen.getByText("导入文件夹"))
    fireEvent.click(screen.getByText("整本 TXT 拆章导入"))
    await flushAsync()
    expect(mocks.dialogOpen).not.toHaveBeenCalled()
  })

  it("章节导入菜单：非 Escape 按键不关闭", () => {
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.keyDown(document, { key: "ArrowDown" })
    expect(screen.getByText("导入文件")).toBeInTheDocument()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()
  })

  it("字数统计：卸载后读取失败不更新状态", async () => {
    let rejectList!: (reason: unknown) => void
    mocks.listDirectory.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectList = reject
      }),
    )
    const { unmount } = renderSidebar()
    unmount()
    act(() => {
      rejectList(new Error("late fail"))
    })
    await flushAsync()
  })

  it("新建章节：无项目时守卫返回", async () => {
    renderSidebar({ project: null })
    fireEvent.click(screen.getByTitle("新建章节"))
    await flushAsync()
    expect(mocks.createDirectory).not.toHaveBeenCalled()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })

  it("新建章节：写入失败时吞掉并记录 error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.listDirectory.mockResolvedValue([])
    mocks.writeFileAtomic.mockRejectedValue(new Error("write boom"))
    renderSidebar()
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(errorSpy).toHaveBeenCalled())
    await flushAsync()
    expect(screen.getByTitle("新建章节")).not.toBeDisabled()
  })

  it("连续新建章节：pending 页面去重保留", async () => {
    mocks.listDirectory.mockImplementation(async (path: string) => {
      if (path === "/p/mybook/wiki/chapters") {
        return [{ name: "c1.md", path: "/p/mybook/wiki/chapters/c1.md", is_dir: false }]
      }
      return []
    })
    mocks.readFile.mockImplementation(async (path: string) => (path.endsWith("c1.md") ? "---\ntitle: \"第1章\"\n---\n" : ""))
    mocks.getNextChapterNumber.mockResolvedValueOnce(1).mockResolvedValueOnce(3)
    renderSidebar()
    await flushAsync()

    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1))
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(2))
    await flushAsync()

    const pending = screen.getByTestId("kt-pending").textContent ?? ""
    expect(pending).toContain("/p/mybook/wiki/chapters/chapter-2-第2章.md")
    expect(pending).toContain("/p/mybook/wiki/chapters/chapter-3-第3章.md")
  })

  it("交叉面板触发：chapterCreateNonce 递增自动新建章节（不再需要手动点按钮）", async () => {
    // 非零 nonce 会残留在共享 store 桩里，污染后续用例的「首次挂载不自动创建」语义
    onTestFinished(() => {
      mocks.state.chapterCreateNonce = 0
    })
    mocks.listDirectory.mockResolvedValue([])
    mocks.getNextChapterNumber.mockResolvedValue(1)
    const { setState } = renderSidebar({ chapterCreateNonce: 0 })
    await flushAsync()
    // 首次挂载 + nonce=0：只记录已见值，不自动创建
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()

    setState({ chapterCreateNonce: 1 })
    await flushAsync()

    // nonce 变化 → 复用已有创建链路（编号/落盘/选中）
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1))
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/mybook/wiki/chapters/chapter-1-第1章.md",
      expect.stringContaining("chapter_number: 1"),
    )
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith("/p/mybook/wiki/chapters/chapter-1-第1章.md")

    // nonce 未变时的重渲染不重复创建
    setState({ dataVersion: 7 })
    await flushAsync()
    expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1)
  })

  it("新建大纲：无项目时守卫返回", async () => {
    renderSidebar({ project: null, activeView: "sources" })
    fireEvent.click(screen.getByTitle("新建大纲"))
    const input = screen.getByPlaceholderText("请输入大纲标题")
    fireEvent.change(input, { target: { value: "标题" } })
    fireEvent.click(screen.getByText("创建"))
    await flushAsync()
    expect(mocks.writeFileAtomic).not.toHaveBeenCalled()
  })
})

describe("SidebarPanel 文件模式（大纲）", () => {
  beforeEach(() => {
    cleanup()
    setupDomGlobals()
    vi.clearAllMocks()
    Object.assign(mocks.state, {
      project: DEFAULT_PROJECT,
      activeView: "sources",
      novelMode: true,
      selectedFile: null,
      selectedMemoryCenterEntry: null,
      dataVersion: 0,
      searchHistory: [],
    })
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.dialogOpen.mockResolvedValue(null)
    mocks.importOutlineFiles.mockResolvedValue([])
    mocks.importOutlineCandidates.mockResolvedValue([])
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([])
    mocks.runOutlineIngestTask.mockResolvedValue({ ok: true, cancelled: false } as unknown as void)
    mocks.createOutlineIngestTask.mockImplementation((_p: string, path: string) => `outline-task:${path}`)
    mocks.importProgressActions.startTask.mockReturnValue("task-1")
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("文件模式渲染 outline 过滤器与导入菜单文案", () => {
    renderSidebar()
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("outline")
    expect(screen.getByRole("button", { name: "导入" })).toBeInTheDocument()
  })

  it("大纲导入文件：成功链路", async () => {
    mocks.dialogOpen.mockResolvedValue(["/tmp/o1.md"])
    mocks.importOutlineFiles.mockResolvedValue(["/p/mybook/wiki/outlines/o1.md"])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(mocks.importOutlineFiles).toHaveBeenCalledWith("/p/mybook", ["/tmp/o1.md"]))
    await waitFor(() => expect(mocks.state.setSelectedFile).toHaveBeenCalledWith("/p/mybook/wiki/outlines/o1.md"))
    await flushAsync()
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()
  })

  it("大纲导入文件：空结果 alert", async () => {
    // P2: window.alert → toast (应用内消息)，断言通道同步迁移，文案不变
    mocks.dialogOpen.mockResolvedValue(["/tmp/o1.md"])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith("没有找到可导入的大纲文档。"))
    await flushAsync()
  })

  it("大纲导入文件：失败 alert 带消息", async () => {
    // P2: window.alert → toast (应用内消息)，断言通道同步迁移，文案不变
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue(["/tmp/o1.md"])
    mocks.importOutlineFiles.mockRejectedValue(new Error("outline boom"))
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("导入失败：outline boom"))
    await flushAsync()
    expect(console.error).toHaveBeenCalled()
  })

  it("大纲导入文件夹：提取记忆完成链路", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([
      { path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] },
      { path: "/tmp/ofolder/o2.md", name: "o2.md", targetFolders: [] },
    ])
    mocks.importOutlineCandidates.mockResolvedValue([
      "/p/mybook/wiki/outlines/o1.md",
      "/p/mybook/wiki/outlines/o2.md",
    ])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => expect(screen.getByText("是否提取记忆")).toBeInTheDocument())
    const dialog = within(screen.getByTestId("dialog-content"))
    expect(dialog.getByText(/本次将导入 2 个 AI 大纲文档/)).toBeInTheDocument()

    fireEvent.click(dialog.getByText("提取记忆"))
    await waitFor(() => expect(mocks.importOutlineCandidates).toHaveBeenCalled())
    expect(mocks.importOutlineCandidates).toHaveBeenCalledWith(
      "/p/mybook",
      [
        { path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] },
        { path: "/tmp/ofolder/o2.md", name: "o2.md", targetFolders: [] },
      ],
    )
    await waitFor(() => expect(mocks.importProgressActions.startTask).toHaveBeenCalled())
    expect(mocks.importProgressActions.startTask).toHaveBeenCalledWith(
      expect.objectContaining({ projectPath: "/p/mybook", kind: "outline", total: 2 }),
    )
    await waitFor(() =>
      expect(mocks.importProgressActions.finishTask).toHaveBeenCalledWith(
        "task-1",
        "done",
        expect.objectContaining({ message: expect.stringContaining("大纲记忆提取完成") }),
      ),
    )
    expect(mocks.createOutlineIngestTask).toHaveBeenCalledTimes(2)
    expect(mocks.runOutlineIngestTask).toHaveBeenCalledTimes(2)
    expect(mocks.runOutlineIngestTask).toHaveBeenCalledWith(
      "outline-task:/p/mybook/wiki/outlines/o1.md",
      expect.objectContaining({ reuseParentTask: true, signal: expect.any(AbortSignal) }),
    )
    expect(mocks.state.setSelectedFile).toHaveBeenCalledTimes(1)
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith("/p/mybook/wiki/outlines/o1.md")
    expect(mocks.toastSuccess).toHaveBeenCalledWith(expect.stringContaining("大纲记忆提取完成"))
  })

  it("大纲导入文件夹：提取中途取消与失败计数递增，且不劫持已在编辑的章节", async () => {
    let resolveIngest!: (value: { ok: boolean; cancelled: boolean }) => void
    mocks.state.selectedFile = "/p/mybook/wiki/chapters/editing-ch1.md"
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([
      { path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] },
      { path: "/tmp/ofolder/o2.md", name: "o2.md", targetFolders: [] },
    ])
    mocks.importOutlineCandidates.mockResolvedValue([
      "/p/mybook/wiki/outlines/o1.md",
      "/p/mybook/wiki/outlines/o2.md",
    ])
    mocks.runOutlineIngestTask.mockReturnValue(
      new Promise((resolve) => {
        resolveIngest = resolve
      }) as unknown as Promise<void>,
    )
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => screen.getByText("是否提取记忆"))
    fireEvent.click(screen.getByText("提取记忆"))
    await waitFor(() => expect(mocks.importProgressActions.startTask).toHaveBeenCalled())

    const controller = mocks.importProgressActions.startTask.mock.calls[0][0].abortController as AbortController
    controller.abort()
    act(() => {
      resolveIngest({ ok: false, cancelled: true })
    })
    await waitFor(() =>
      expect(mocks.importProgressActions.finishTask).toHaveBeenCalledWith(
        "task-1",
        "cancelled",
        expect.objectContaining({ message: expect.stringContaining("大纲记忆提取已取消") }),
      ),
    )
    // 已有正在编辑的章节时，大纲导入与提取完成都不强切编辑区，改为 toast 通知
    expect(mocks.state.setSelectedFile).not.toHaveBeenCalled()
    expect(mocks.toastInfo).toHaveBeenCalledWith(expect.stringContaining("大纲记忆提取已取消"))
  })

  it("大纲导入文件夹：单篇提取失败或抛错时递增 failed 并标记 error 状态", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([
      { path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] },
      { path: "/tmp/ofolder/o2.md", name: "o2.md", targetFolders: [] },
    ])
    mocks.importOutlineCandidates.mockResolvedValue([
      "/p/mybook/wiki/outlines/o1.md",
      "/p/mybook/wiki/outlines/o2.md",
    ])
    mocks.runOutlineIngestTask
      .mockResolvedValueOnce({ ok: false, cancelled: false } as unknown as void)
      .mockRejectedValueOnce(new Error("ingest exploded"))
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => screen.getByText("是否提取记忆"))
    fireEvent.click(screen.getByText("提取记忆"))
    await waitFor(() =>
      expect(mocks.importProgressActions.finishTask).toHaveBeenCalledWith(
        "task-1",
        "error",
        expect.objectContaining({ completed: 2, total: 2 }),
      ),
    )
  })

  it("大纲导入文件夹：无候选时 alert 并关闭菜单", async () => {
    // P2: window.alert → toast (应用内消息)，断言通道同步迁移，文案不变
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith("没有找到可导入的大纲文档。"))
    expect(screen.queryByText("文件夹")).not.toBeInTheDocument()
  })

  it("大纲导入文件夹：取消导入不执行导入", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] }])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => screen.getByText("是否提取记忆"))
    fireEvent.click(screen.getByText("取消导入"))
    await flushAsync()
    expect(mocks.importOutlineCandidates).not.toHaveBeenCalled()
  })

  it("大纲导入文件夹：对话框返回非字符串时守卫返回", async () => {
    mocks.dialogOpen.mockResolvedValue(123)
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await flushAsync()
    expect(mocks.collectOutlineImportCandidatesFromFolder).not.toHaveBeenCalled()
  })

  it("大纲导入中再次触发被 outlineImporting 守卫拦截", async () => {
    let resolveImport!: (value: string[]) => void
    mocks.dialogOpen.mockResolvedValue(["/tmp/o1.md"])
    mocks.importOutlineFiles.mockReturnValue(
      new Promise((resolve) => {
        resolveImport = resolve
      }),
    )
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(screen.getByRole("button", { name: "导入中..." })).toBeInTheDocument())

    fireEvent.click(screen.getByRole("button", { name: "导入中..." }))
    await flushAsync()
    expect(mocks.dialogOpen).toHaveBeenCalledTimes(1)

    act(() => {
      resolveImport(["/p/mybook/wiki/outlines/o1.md"])
    })
    await flushAsync()
  })

  it("大纲导入菜单：Escape 与外部点击关闭", () => {
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    expect(screen.getByText("导入文件")).toBeInTheDocument()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.mouseDown(document.body)
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.mouseDown(screen.getByText("导入文件"))
    expect(screen.getByText("导入文件")).toBeInTheDocument()
  })

  it("大纲导入菜单：对话框监听器收到非法 target 时早退", () => {
    const addEventListenerSpy = vi.spyOn(document, "addEventListener")
    const { unmount } = renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))

    const call = [...addEventListenerSpy.mock.calls].reverse().find(([type]) => type === "mousedown")
    const listener = call?.[1] as unknown as (event: MouseEvent) => void
    listener({ target: {} } as unknown as MouseEvent)
    expect(screen.getByText("导入文件")).toBeInTheDocument()

    fireEvent.keyDown(document, { key: "Escape" })
    unmount()
  })

  it("大纲导入：无项目时文件与文件夹 handler 守卫返回", async () => {
    renderSidebar({ project: null, activeView: "sources" })
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    fireEvent.click(screen.getByText("文件夹"))
    await flushAsync()
    expect(mocks.dialogOpen).not.toHaveBeenCalled()
  })

  it("大纲导入文件夹：缺失首个路径时当前标题回退为空", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] }])
    mocks.importOutlineCandidates.mockResolvedValue([undefined as unknown as string])
    mocks.getFileName
      .mockImplementationOnce((path: string) => path.split("/").pop() ?? path)
      .mockImplementationOnce(() => "")
    renderSidebar()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => expect(screen.getByText("是否提取记忆")).toBeInTheDocument())
    fireEvent.click(screen.getByText("提取记忆"))
    await waitFor(() =>
      expect(mocks.importProgressActions.startTask).toHaveBeenCalledWith(
        expect.objectContaining({ currentTitle: "" }),
      ),
    )
    expect(mocks.createOutlineIngestTask).toHaveBeenCalledWith("/p/mybook", undefined)
  })

  it("大纲导入菜单：非 Escape 按键不关闭", () => {
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.keyDown(document, { key: "ArrowDown" })
    expect(screen.getByText("导入文件")).toBeInTheDocument()
    fireEvent.keyDown(document, { key: "Escape" })
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()
  })

  it("大纲导入文件：对话框返回空数组时守卫返回", async () => {
    mocks.dialogOpen.mockResolvedValue([])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await flushAsync()
    expect(mocks.importOutlineFiles).not.toHaveBeenCalled()
  })

  it("大纲导入文件：对话框返回单个字符串时归一为数组", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/single-outline.md")
    mocks.importOutlineFiles.mockResolvedValue(["/p/mybook/wiki/outlines/single-outline.md"])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(mocks.importOutlineFiles).toHaveBeenCalledWith("/p/mybook", ["/tmp/single-outline.md"]))
    await flushAsync()
  })

  it("大纲导入文件：非 Error 拒绝时 alert 失败", async () => {
    // P2: window.alert → toast (应用内消息)，断言通道同步迁移，文案不变
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue(["/tmp/o1.md"])
    mocks.importOutlineFiles.mockRejectedValue("outline-boom-str")
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("导入文件"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("导入失败：outline-boom-str"))
    await flushAsync()
  })

  it("大纲导入文件夹：只导入不提取记忆", async () => {
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] }])
    mocks.importOutlineCandidates.mockResolvedValue(["/p/mybook/wiki/outlines/o1.md"])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => screen.getByText("是否提取记忆"))
    fireEvent.click(screen.getByText("只导入"))
    await waitFor(() => expect(mocks.importOutlineCandidates).toHaveBeenCalled())
    await flushAsync()
    expect(mocks.importProgressActions.startTask).not.toHaveBeenCalled()
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith("/p/mybook/wiki/outlines/o1.md")
  })

  it("大纲导入文件夹：导入结果为空时 alert 并返回", async () => {
    // P2: window.alert → toast (应用内消息)，断言通道同步迁移，文案不变
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] }])
    mocks.importOutlineCandidates.mockResolvedValue([])
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => screen.getByText("是否提取记忆"))
    fireEvent.click(screen.getByText("提取记忆"))
    await waitFor(() => expect(mocks.toastInfo).toHaveBeenCalledWith("没有找到可导入的大纲文档。"))
    await flushAsync()
    expect(mocks.importProgressActions.startTask).not.toHaveBeenCalled()
  })

  it("大纲导入文件夹：非 Error 拒绝时 alert 失败", async () => {
    // P2: window.alert → toast (应用内消息)，断言通道同步迁移，文案不变
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] }])
    mocks.importOutlineCandidates.mockRejectedValue("folder-outline-boom-str")
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => screen.getByText("是否提取记忆"))
    fireEvent.click(screen.getByText("提取记忆"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("导入失败：folder-outline-boom-str"))
    await flushAsync()
  })

  it("大纲导入文件夹：失败时 alert（Error 对象）", async () => {
    // P2: window.alert → toast (应用内消息)，断言通道同步迁移，文案不变
    vi.spyOn(console, "error").mockImplementation(() => {})
    mocks.dialogOpen.mockResolvedValue("/tmp/ofolder")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValue([{ path: "/tmp/ofolder/o1.md", name: "o1.md", targetFolders: [] }])
    mocks.importOutlineCandidates.mockRejectedValue(new Error("outline-folder-err"))
    renderSidebar()
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    fireEvent.click(screen.getByText("文件夹"))
    await waitFor(() => screen.getByText("是否提取记忆"))
    fireEvent.click(screen.getByText("提取记忆"))
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("导入失败：outline-folder-err"))
    await flushAsync()
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("[SidebarPanel] outline folder import failed:"),
      new Error("outline-folder-err"),
    )
  })
})

describe("SidebarPanel 创建流程", () => {
  beforeEach(() => {
    cleanup()
    setupDomGlobals()
    vi.clearAllMocks()
    Object.assign(mocks.state, {
      project: DEFAULT_PROJECT,
      activeView: "wiki",
      novelMode: true,
      selectedFile: null,
      selectedMemoryCenterEntry: null,
      dataVersion: 0,
      searchHistory: [],
    })
    mocks.listDirectory.mockResolvedValue([])
    mocks.readFile.mockResolvedValue("")
    mocks.fileExists.mockResolvedValue(false)
    mocks.writeFileAtomic.mockResolvedValue(undefined)
    mocks.createDirectory.mockResolvedValue(undefined)
    mocks.getNextChapterNumber.mockResolvedValue(1)
    mocks.flattenMdFiles.mockImplementation(
      (nodes) => nodes.filter((n) => !n.is_dir && n.name.endsWith(".md")).map((n) => ({ name: n.name, path: n.path })),
    )
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("新建章节：无扩展名文件冲突时追加编号", async () => {
    mocks.listDirectory.mockResolvedValue([])
    mocks.makeChapterFileName.mockImplementationOnce(() => "chapter-no-ext")
    mocks.fileExists.mockImplementation(async (path: string) =>
      path === "/p/mybook/wiki/chapters/chapter-no-ext",
    )
    renderSidebar()
    await flushAsync()

    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/mybook/wiki/chapters/chapter-no-ext-2",
      expect.any(String),
    )
  })

  it("新建章节：编号递增、标题去重、写入 frontmatter、刷新树", async () => {
    mocks.listDirectory.mockImplementation(async (path: string) => {
      if (path === "/p/mybook/wiki/chapters") {
        return [
          { name: "c1.md", path: "/p/mybook/wiki/chapters/c1.md", is_dir: false },
          { name: "c2.md", path: "/p/mybook/wiki/chapters/c2.md", is_dir: false },
          { name: "c3.md", path: "/p/mybook/wiki/chapters/c3.md", is_dir: false },
        ]
      }
      return []
    })
    mocks.readFile.mockImplementation(async (path: string) => {
      if (path.endsWith("c1.md")) return "---\ntitle: \"第1章\"\n---\n"
      if (path.endsWith("c2.md")) return "# 无标题章节\n\n正文"
      throw new Error("unreadable")
    })
    mocks.getNextChapterNumber.mockResolvedValue(1)
    renderSidebar()
    await flushAsync()

    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()

    const filePath = "/p/mybook/wiki/chapters/chapter-2-第2章.md"
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(filePath, expect.stringContaining("chapter_number: 2"))
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(filePath, expect.stringContaining('title: "第2章"'))
    expect(mocks.invalidateChapterCache).toHaveBeenCalledWith("/p/mybook")
    expect(mocks.createDirectory).toHaveBeenCalledWith("/p/mybook/wiki/chapters")
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith(filePath)
    expect(mocks.state.setFileTree).toHaveBeenCalled()
    expect(screen.getByTestId("kt-pending")).toHaveTextContent(filePath)
  })

  it("新建章节：unique 路径冲突时追加 -2 后缀", async () => {
    mocks.listDirectory.mockImplementation(async (path: string) => {
      if (path === "/p/mybook/wiki/chapters") {
        return [{ name: "c1.md", path: "/p/mybook/wiki/chapters/c1.md", is_dir: false }]
      }
      return []
    })
    mocks.readFile.mockImplementation(async (path: string) => (path.endsWith("c1.md") ? "---\ntitle: \"第1章\"\n---\n" : ""))
    const firstPath = "/p/mybook/wiki/chapters/chapter-2-第2章.md"
    mocks.fileExists.mockImplementation(async (path: string) => path === firstPath)
    renderSidebar()
    await flushAsync()

    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()

    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/mybook/wiki/chapters/chapter-2-第2章-2.md",
      expect.stringContaining("chapter_number: 2"),
    )
  })

  it("新建章节：99 次冲突后回退到 Date.now 后缀", async () => {
    mocks.listDirectory.mockResolvedValue([])
    mocks.fileExists.mockResolvedValue(true)
    renderSidebar()
    await flushAsync()

    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()

    const filePath = (mocks.writeFileAtomic.mock.calls[0]?.[0] as string) ?? ""
    expect(filePath).toMatch(/chapter-1-第1章-\d+\.md$/)
  })

  it("新建章节：getExistingChapterTitles 目录读取失败时容错", async () => {
    mocks.listDirectory.mockImplementation(async (path: string) => {
      if (path === "/p/mybook/wiki/chapters") throw new Error("no chapters dir")
      return []
    })
    renderSidebar()
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/mybook/wiki/chapters/chapter-1-第1章.md",
      expect.stringContaining("chapter_number: 1"),
    )
  })

  it("新建章节：createDirectory 失败被吞掉", async () => {
    mocks.listDirectory.mockResolvedValue([])
    mocks.createDirectory.mockRejectedValue(new Error("mkdir boom"))
    renderSidebar()
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()
    expect(mocks.writeFileAtomic).toHaveBeenCalled()
  })

  it("新建章节：通过 KnowledgeTree 请求携带 parentDir", async () => {
    mocks.listDirectory.mockResolvedValue([])
    renderSidebar()
    await flushAsync()
    fireEvent.click(screen.getByTestId("kt-create-parent"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()
    expect(mocks.createDirectory).toHaveBeenCalledWith("/p/mybook/wiki/chapters/v1")
  })

  it("新建大纲：输入标题后创建 outline 文件", async () => {
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建大纲"))
    const input = screen.getByPlaceholderText("请输入大纲标题")
    const user = userEvent.setup()
    await user.type(input, "新大纲{Enter}")
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()

    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/mybook/wiki/outlines/新大纲.md",
      expect.stringContaining("type: outline"),
    )
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/mybook/wiki/outlines/新大纲.md",
      expect.stringContaining('title: "新大纲"'),
    )
    expect(mocks.state.setSelectedFile).toHaveBeenCalledWith("/p/mybook/wiki/outlines/新大纲.md")
    expect(screen.queryByPlaceholderText("sidebar.newOutlinePrompt")).not.toBeInTheDocument()
  })

  it("新建大纲：Enter 提交", async () => {
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建大纲"))
    const input = screen.getByPlaceholderText("请输入大纲标题")
    fireEvent.change(input, { target: { value: "回车提交" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/mybook/wiki/outlines/回车提交.md",
      expect.stringContaining("type: outline"),
    )
  })

  it("新建卷：知识模式创建章节卷目录", async () => {
    renderSidebar()
    await flushAsync()
    fireEvent.click(screen.getByTestId("kt-create-secondary"))
    const input = screen.getByPlaceholderText("请输入卷名称")
    fireEvent.change(input, { target: { value: "第一卷" } })
    fireEvent.click(screen.getByText("创建"))
    await waitFor(() => expect(mocks.createDirectory).toHaveBeenCalledWith("/p/mybook/wiki/chapters/第一卷"))
    await flushAsync()
    expect(mocks.createDirectory).toHaveBeenCalledWith("/p/mybook/wiki/chapters")
    expect(mocks.state.setSelectedFile).not.toHaveBeenCalled()
    expect(screen.queryByPlaceholderText("sidebar.newVolumePrompt")).not.toBeInTheDocument()
  })

  it("新建文件夹：文件模式创建大纲文件夹", async () => {
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTestId("kt-create-secondary"))
    const input = screen.getByPlaceholderText("请输入文件夹名称")
    fireEvent.change(input, { target: { value: "素材库" } })
    fireEvent.click(screen.getByText("创建"))
    await waitFor(() => expect(mocks.createDirectory).toHaveBeenCalledWith("/p/mybook/wiki/outlines/素材库"))
    await flushAsync()
    expect(mocks.state.setSelectedFile).not.toHaveBeenCalled()
  })

  it("新建失败：writeFileAtomic 抛错时保留输入", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建大纲"))
    const input = screen.getByPlaceholderText("请输入大纲标题")
    fireEvent.change(input, { target: { value: "坏文件" } })
    mocks.writeFileAtomic.mockRejectedValue(new Error("write boom"))
    fireEvent.click(screen.getByText("创建"))
    await waitFor(() => expect(console.error).toHaveBeenCalled())
    await flushAsync()
    expect(screen.getByPlaceholderText("请输入大纲标题")).toBeInTheDocument()
  })

  it("输入框 Escape 与取消按钮关闭创建", () => {
    renderSidebar({ activeView: "sources" })
    fireEvent.click(screen.getByTitle("新建大纲"))
    const input = screen.getByPlaceholderText("请输入大纲标题")
    fireEvent.change(input, { target: { value: "abc" } })
    fireEvent.keyDown(input, { key: "Escape" })
    expect(screen.queryByPlaceholderText("sidebar.newOutlinePrompt")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTitle("新建大纲"))
    fireEvent.click(screen.getByText("取消"))
    expect(screen.queryByPlaceholderText("sidebar.newOutlinePrompt")).not.toBeInTheDocument()
  })

  it("模式切换时取消不匹配的 pendingCreate", () => {
    const { setState } = renderSidebar({ activeView: "sources" })
    fireEvent.click(screen.getByTestId("kt-create-secondary"))
    expect(screen.getByPlaceholderText("请输入文件夹名称")).toBeInTheDocument()
    setState({ activeView: "wiki" })
    flush()
    expect(screen.queryByPlaceholderText("sidebar.newFolderPrompt")).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId("kt-create-secondary"))
    expect(screen.getByPlaceholderText("请输入卷名称")).toBeInTheDocument()
    setState({ activeView: "sources" })
    flush()
    expect(screen.queryByPlaceholderText("sidebar.newVolumePrompt")).not.toBeInTheDocument()
  })

  it("模式切换时关闭不匹配的导入菜单", () => {
    const { setState } = renderSidebar({ activeView: "sources" })
    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    expect(screen.getByText("导入文件")).toBeInTheDocument()
    setState({ activeView: "wiki" })
    flush()
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "导入" }))
    expect(screen.getByText("导入文件")).toBeInTheDocument()
    setState({ activeView: "sources" })
    flush()
    expect(screen.queryByText("导入文件")).not.toBeInTheDocument()
  })

  it("模式推断：wiki 强制知识模式，selectedFile 在 outlines 时切换文件模式", () => {
    // wiki 视图无视 selectedFile 路径
    const { setState } = renderSidebar({ activeView: "wiki", selectedFile: "/p/mybook/wiki/outlines/a.md" })
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("chapter")

    // lint 非 novelMode 时依据 selectedFile 推断
    setState({ activeView: "lint", novelMode: false, selectedFile: "/p/mybook/wiki/outlines/a.md" })
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("outline")
    setState({ activeView: "lint", novelMode: false, selectedFile: "/p/mybook/wiki/chapters/b.md" })
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("chapter")
  })

  it("模式推断：从大纲页切到收起侧栏的独立视图时自动收起，切回正文页时回到章节树且不残留大纲面板", () => {
    const { setState } = renderSidebar({ activeView: "sources", selectedFile: null })
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("outline")
    setState({ activeView: "canonEditor", selectedFile: null })
    expect(screen.queryByTestId("kt-filter")).not.toBeInTheDocument()
    setState({ activeView: "sources", selectedFile: "/p/mybook/wiki/outlines/a.md" })
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("outline")
    setState({ activeView: "exportCenter", selectedFile: "/p/mybook/wiki/outlines/a.md" })
    expect(screen.queryByTestId("kt-filter")).not.toBeInTheDocument()
    setState({ activeView: "wiki", selectedFile: "/p/mybook/wiki/outlines/a.md" })
    expect(screen.getByTestId("kt-filter")).toHaveTextContent("chapter")
  })

  it("移除 pending 页面回调", async () => {
    renderSidebar()
    await flushAsync()
    // 先创建一章制造 pending 页面
    fireEvent.click(screen.getByTitle("新建章节"))
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()
    expect(screen.getByTestId("kt-pending")).not.toHaveTextContent("[]")

    fireEvent.click(screen.getByTestId("kt-remove"))
    expect(screen.getByTestId("kt-pending")).toHaveTextContent("[]")
  })

  it("连续新建大纲：pending 页面保留先前的条目", async () => {
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建大纲"))
    let input = screen.getByPlaceholderText("请输入大纲标题")
    fireEvent.change(input, { target: { value: "大纲A" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(1))
    await flushAsync()

    fireEvent.click(screen.getByTitle("新建大纲"))
    input = screen.getByPlaceholderText("请输入大纲标题")
    fireEvent.change(input, { target: { value: "大纲B" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalledTimes(2))
    await flushAsync()

    const pending = screen.getByTestId("kt-pending").textContent ?? ""
    expect(pending).toContain("/p/mybook/wiki/outlines/大纲A.md")
    expect(pending).toContain("/p/mybook/wiki/outlines/大纲B.md")
  })

  it("新建大纲：createDirectory 失败被吞掉仍继续写入", async () => {
    mocks.createDirectory.mockRejectedValue(new Error("mkdir boom"))
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTitle("新建大纲"))
    const input = screen.getByPlaceholderText("请输入大纲标题")
    fireEvent.change(input, { target: { value: "新大纲" } })
    fireEvent.keyDown(input, { key: "Enter" })
    await waitFor(() => expect(mocks.writeFileAtomic).toHaveBeenCalled())
    await flushAsync()
    expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
      "/p/mybook/wiki/outlines/新大纲.md",
      expect.stringContaining("type: outline"),
    )
  })

  it("新建卷：createDirectory 失败被吞掉仍继续创建目录", async () => {
    mocks.createDirectory.mockImplementation(async (path: string) => {
      if (path === "/p/mybook/wiki/chapters") throw new Error("mkdir boom")
    })
    renderSidebar()
    await flushAsync()
    fireEvent.click(screen.getByTestId("kt-create-secondary"))
    const input = screen.getByPlaceholderText("请输入卷名称")
    fireEvent.change(input, { target: { value: "第一卷" } })
    fireEvent.click(screen.getByText("创建"))
    await waitFor(() =>
      expect(mocks.createDirectory).toHaveBeenCalledWith("/p/mybook/wiki/chapters/第一卷"),
    )
    await flushAsync()
    expect(screen.queryByPlaceholderText("sidebar.newVolumePrompt")).not.toBeInTheDocument()
  })

  it("新建大纲：通过输入框 Enter 在 KnowledgeTree 请求下创建（parentDir 分支）", async () => {
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTestId("kt-create-parent"))
    const input = screen.getByPlaceholderText("请输入大纲标题")
    fireEvent.change(input, { target: { value: "父目录大纲" } })
    fireEvent.click(screen.getByText("创建"))
    await waitFor(() =>
      expect(mocks.writeFileAtomic).toHaveBeenCalledWith(
        "/p/mybook/wiki/chapters/v1/父目录大纲.md",
        expect.stringContaining("type: outline"),
      ),
    )
    await flushAsync()
  })

  it("新建文件夹：创建后关闭输入框", async () => {
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTestId("kt-create-secondary"))
    const input = screen.getByPlaceholderText("请输入文件夹名称")
    fireEvent.change(input, { target: { value: "素材库" } })
    fireEvent.click(screen.getByText("创建"))
    await waitFor(() =>
      expect(mocks.createDirectory).toHaveBeenCalledWith("/p/mybook/wiki/outlines/素材库"),
    )
    await flushAsync()
    expect(screen.queryByPlaceholderText("sidebar.newFolderPrompt")).not.toBeInTheDocument()
  })

  it("移除 pending 页面后再次移除不报错", async () => {
    renderSidebar({ activeView: "sources" })
    await flushAsync()
    fireEvent.click(screen.getByTestId("kt-remove"))
    expect(screen.getByTestId("kt-pending")).toHaveTextContent("[]")
  })

  it("字数统计：切换视图返回时命中项目与 dataVersion 缓存且有界并发读取章节", async () => {
    const chapterFiles = Array.from({ length: 12 }, (_, i) => ({
      name: `c${i + 1}.md`,
      path: `/p/mybook/wiki/chapters/c${i + 1}.md`,
      is_dir: false,
    }))
    mocks.listDirectory.mockImplementation(async (path: string) =>
      path === "/p/mybook/wiki/chapters" ? chapterFiles : [],
    )
    let inFlight = 0
    let maxInFlight = 0
    mocks.readFile.mockImplementation(async () => {
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await Promise.resolve()
      inFlight -= 1
      return "body"
    })
    mocks.countChapterBodyWords.mockReturnValue(10)

    const { setState } = renderSidebar({ activeView: "wiki", dataVersion: 0 })
    await waitFor(() => expect(screen.getByText("total:120")).toBeInTheDocument())
    expect(maxInFlight).toBeLessThanOrEqual(6)
    expect(mocks.readFile).toHaveBeenCalledTimes(12)

    setState({ activeView: "sources" })
    await flushAsync()
    setState({ activeView: "wiki" })
    await waitFor(() => expect(screen.getByText("total:120")).toBeInTheDocument())
    expect(mocks.readFile).toHaveBeenCalledTimes(12)

    setState({ dataVersion: 1 })
    await waitFor(() => expect(mocks.readFile).toHaveBeenCalledTimes(24))
  })
})
