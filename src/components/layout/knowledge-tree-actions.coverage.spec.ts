/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, renderHook } from "@testing-library/react"
import type { TFunction } from "i18next"
import i18n from "@/i18n"
import type { FileNode, WikiProject } from "@/types/wiki"
import type { WikiPageInfo } from "./knowledge-tree-helpers"

const treeMocks = vi.hoisted(() => ({
  wikiState: {
    selectedFile: null as string | null,
    clearFinalChapterSaveForPath: vi.fn(),
  } as Record<string, unknown>,
  copyFile: vi.fn(async () => {}),
  deleteFile: vi.fn(async () => {}),
  fileExists: vi.fn(async () => false),
  listDirectory: vi.fn<() => Promise<FileNode[]>>(async () => []),
  readFile: vi.fn(async () => "# 标题\n正文"),
  writeFileAtomic: vi.fn(async () => {}),
  requestConfirm: vi.fn(async () => true),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  previewDeleteNovelSourceMemory: vi.fn(),
  moveFileToTrash: vi.fn(async () => {}),
  syncWikiFtsAfterWrite: vi.fn(async () => {}),
  syncWikiFtsAfterDelete: vi.fn(async () => {}),
  cleanupDeletedSourceMemory: vi.fn(async () => {}),
  coordinateChapterDelete: vi.fn<
    (params: { path: string; run: (ctx: { markDeleted: () => void }) => Promise<unknown> }) => Promise<{ status: string; value?: unknown }>
  >(),
  coordinateChapterRelocation: vi.fn<
    (params: { run: (ctx: { markRelocated: () => void }) => Promise<void> }) => Promise<{ status: string }>
  >(),
  coordinateChapterReorder: vi.fn<
    (params: { paths: string[]; run: () => Promise<void> }) => Promise<{ status: string }>
  >(),
  getUniquePagePath: vi.fn(async (dir: string, name: string) => `${dir}/${name}`),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    getState: () => treeMocks.wikiState,
  },
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    copyFile: treeMocks.copyFile,
    deleteFile: treeMocks.deleteFile,
    fileExists: treeMocks.fileExists,
    listDirectory: treeMocks.listDirectory,
    readFile: treeMocks.readFile,
    writeFileAtomic: treeMocks.writeFileAtomic,
  }
})

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: treeMocks.requestConfirm,
}))

vi.mock("@/lib/toast", () => ({
  toast: {
    error: treeMocks.toastError,
    warning: treeMocks.toastWarning,
    success: vi.fn(),
    info: vi.fn(),
  },
}))

vi.mock("@/lib/novel/memory", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/memory")>()
  return {
    ...actual,
    previewDeleteNovelSourceMemory: treeMocks.previewDeleteNovelSourceMemory,
  }
})

vi.mock("@/lib/trash", () => ({
  moveFileToTrash: treeMocks.moveFileToTrash,
}))

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: treeMocks.syncWikiFtsAfterWrite,
  syncWikiFtsAfterDelete: treeMocks.syncWikiFtsAfterDelete,
}))

vi.mock("./knowledge-tree-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./knowledge-tree-helpers")>()
  return {
    ...actual,
    cleanupDeletedSourceMemory: treeMocks.cleanupDeletedSourceMemory,
    coordinateChapterDelete: treeMocks.coordinateChapterDelete,
    coordinateChapterRelocation: treeMocks.coordinateChapterRelocation,
    coordinateChapterReorder: treeMocks.coordinateChapterReorder,
    getUniquePagePath: treeMocks.getUniquePagePath,
  }
})

import {
  commitRenamePageCore,
  deleteFolderCore,
  deletePageCore,
  executeChapterReorderCore,
  movePageToVolumeCore,
  useKnowledgeTreeDerived,
  validateAndPrepareRename,
  type PreparedRenamePlan,
} from "./knowledge-tree-actions"

const fakeT = i18n.t.bind(i18n) as unknown as TFunction

const project: WikiProject = { id: "p1", name: "测试书", path: "/proj" }

beforeEach(() => {
  vi.clearAllMocks()
  treeMocks.wikiState = {
    selectedFile: null,
    clearFinalChapterSaveForPath: vi.fn(),
  }
  treeMocks.fileExists.mockResolvedValue(false)
  treeMocks.requestConfirm.mockResolvedValue(true)
  treeMocks.listDirectory.mockResolvedValue([])
  treeMocks.coordinateChapterDelete.mockImplementation(async ({ run }) => {
    const value = await run({ markDeleted: vi.fn() })
    return { status: "committed", value }
  })
  treeMocks.coordinateChapterRelocation.mockImplementation(async ({ run }) => {
    await run({ markRelocated: vi.fn() })
    return { status: "committed" }
  })
  treeMocks.coordinateChapterReorder.mockResolvedValue({ status: "committed" })
})

afterEach(() => cleanup())

describe("knowledge-tree-actions branch coverage", () => {
  it("returns empty derived sections when projectPath is null", () => {
    const { result } = renderHook(() =>
      useKnowledgeTreeDerived({
        projectPath: null,
        filterType: "outline",
        pages: [],
        pendingPages: [],
        fileTree: [],
      }),
    )
    expect(result.current.sectionNodes).toEqual([])
    expect(result.current.volumeFolders).toEqual([])
  })

  it("moves non-chapter outline pages with selectedFile matching, null, and non-matching", async () => {
    const setSelectedFile = vi.fn()
    const base = {
      project,
      normalizedSource: "/proj/wiki/outlines/o1.md",
      destPath: "/proj/wiki/outlines/vol1/o1.md",
      t: fakeT,
      loadPages: vi.fn(async () => {}),
      setFileTree: vi.fn(),
      bumpDataVersion: vi.fn(),
      setSelectedFile,
      setMoveMenuTarget: vi.fn(),
      setPageMenu: vi.fn(),
    }

    // Matching selectedFile
    treeMocks.wikiState = { selectedFile: "/proj/wiki/outlines/o1.md" }
    await movePageToVolumeCore(base)
    expect(setSelectedFile).toHaveBeenCalledWith("/proj/wiki/outlines/vol1/o1.md")

    // Null selectedFile
    setSelectedFile.mockClear()
    treeMocks.wikiState = { selectedFile: null }
    await movePageToVolumeCore(base)
    expect(setSelectedFile).not.toHaveBeenCalled()

    // Non-matching selectedFile
    treeMocks.wikiState = { selectedFile: "/proj/wiki/outlines/other.md" }
    await movePageToVolumeCore(base)
    expect(setSelectedFile).not.toHaveBeenCalled()
  })

  it("handles deletePageCore without selectedFile key in store and chapter relocated toast", async () => {
    const setSelectedFile = vi.fn()
    // Store without "selectedFile" property -> uses selectedFile fallback param
    treeMocks.wikiState = {}
    await deletePageCore({
      project,
      pagePath: "/proj/wiki/outlines/o1.md",
      armedPath: "/proj/wiki/outlines/o1.md",
      filterType: "outline",
      selectedFile: "/proj/wiki/outlines/o1.md",
      setArmedPath: vi.fn(),
      setDeletingPath: vi.fn(),
      setSelectedFile,
      loadPages: vi.fn(async () => {}),
      setFileTree: vi.fn(),
      bumpDataVersion: vi.fn(),
    })
    expect(setSelectedFile).toHaveBeenCalledWith(null)

    // Chapter delete returns status === "relocated"
    treeMocks.coordinateChapterDelete.mockResolvedValueOnce({ status: "relocated" })
    await deletePageCore({
      project,
      pagePath: "/proj/wiki/chapters/ch1.md",
      armedPath: "/proj/wiki/chapters/ch1.md",
      filterType: "chapter",
      selectedFile: null,
      setArmedPath: vi.fn(),
      setDeletingPath: vi.fn(),
      setSelectedFile,
      loadPages: vi.fn(async () => {}),
      setFileTree: vi.fn(),
      bumpDataVersion: vi.fn(),
    })
    expect(treeMocks.toastError).toHaveBeenCalledWith("该章节已发生重命名或移动，请刷新后重试")
  })

  it("handles deleteFolderCore for outline folder, partial blocked chapter folder, and fallback selectedFile", async () => {
    const setSelectedFile = vi.fn()
    const outlineFolder: FileNode = {
      name: "卷一",
      path: "/proj/wiki/outlines/vol1",
      is_dir: true,
      children: [{ name: "a.md", path: "/proj/wiki/outlines/vol1/a.md", is_dir: false }],
    }
    // Outline folder + missing selectedFile property in store
    treeMocks.wikiState = {}
    await deleteFolderCore({
      project,
      folderPath: "/proj/wiki/outlines/vol1",
      filterType: "outline",
      sectionNodes: [outlineFolder],
      selectedFile: "/proj/wiki/outlines/vol1/a.md",
      t: fakeT,
      setArmedPath: vi.fn(),
      setDeletingPath: vi.fn(),
      setSelectedFile,
      loadPages: vi.fn(async () => {}),
      setFileTree: vi.fn(),
      bumpDataVersion: vi.fn(),
    })
    expect(treeMocks.moveFileToTrash).toHaveBeenCalledWith("/proj", "/proj/wiki/outlines/vol1/a.md", "outline")
    expect(setSelectedFile).toHaveBeenCalledWith(null)

    // Chapter folder: ch1 deleted, ch2 blocked -> blockedCount = 1
    const chapterFolder: FileNode = {
      name: "第一卷",
      path: "/proj/wiki/chapters/vol1",
      is_dir: true,
      children: [
        { name: "ch1.md", path: "/proj/wiki/chapters/vol1/ch1.md", is_dir: false },
        { name: "ch2.md", path: "/proj/wiki/chapters/vol1/ch2.md", is_dir: false },
      ],
    }
    const mockPartialDelete = () => {
      treeMocks.coordinateChapterDelete.mockImplementation(async ({ path, run }) => {
        if (path.endsWith("ch2.md")) return { status: "fenced" }
        await run({ markDeleted: vi.fn() })
        return { status: "committed" }
      })
    }

    // Selected is ch1 (was deleted despite blockedCount > 0) -> clears selectedFile
    mockPartialDelete()
    setSelectedFile.mockClear()
    treeMocks.wikiState = { selectedFile: "/proj/wiki/chapters/vol1/ch1.md" }
    await deleteFolderCore({
      project,
      folderPath: "/proj/wiki/chapters/vol1",
      filterType: "chapter",
      sectionNodes: [chapterFolder],
      selectedFile: null,
      t: fakeT,
      setArmedPath: vi.fn(),
      setDeletingPath: vi.fn(),
      setSelectedFile,
      loadPages: vi.fn(async () => {}),
      setFileTree: vi.fn(),
      bumpDataVersion: vi.fn(),
    })
    expect(treeMocks.toastError).toHaveBeenCalledWith("部分章节正在被保存或采纳，未能删除整个目录，请稍后重试")
    expect(setSelectedFile).toHaveBeenCalledWith(null)

    // Selected is ch2 (blocked, not in deletedPaths) -> keeps selectedFile
    mockPartialDelete()
    setSelectedFile.mockClear()
    treeMocks.wikiState = { selectedFile: "/proj/wiki/chapters/vol1/ch2.md" }
    await deleteFolderCore({
      project,
      folderPath: "/proj/wiki/chapters/vol1",
      filterType: "chapter",
      sectionNodes: [chapterFolder],
      selectedFile: null,
      t: fakeT,
      setArmedPath: vi.fn(),
      setDeletingPath: vi.fn(),
      setSelectedFile,
      loadPages: vi.fn(async () => {}),
      setFileTree: vi.fn(),
      bumpDataVersion: vi.fn(),
    })
    expect(setSelectedFile).not.toHaveBeenCalled()
  })

  it("handles duplicate outline rename error, in-place chapter rename with null project, outline rename selection, and reorder failure states", async () => {
    const outlineA: WikiPageInfo = {
      path: "/proj/wiki/outlines/a.md",
      name: "a.md",
      title: "总纲",
      type: "outline",
    } as unknown as WikiPageInfo
    const outlineB: WikiPageInfo = {
      path: "/proj/wiki/outlines/b.md",
      name: "b.md",
      title: "卷纲",
      type: "outline",
    } as unknown as WikiPageInfo
    const dupRes = await validateAndPrepareRename(
      outlineA.path,
      outlineA,
      "卷纲",
      [outlineA, outlineB],
      fakeT,
    )
    expect(dupRes).toEqual({ status: "error", message: "已存在同名大纲「卷纲」" })

    // In-place chapter rename with project=null (L530 undefined, L536 targetPath === normalizedRenamingPath)
    const chapterPage: WikiPageInfo = {
      path: "/proj/wiki/chapters/ch1.md",
      name: "ch1.md",
      title: "第1章 旧",
      type: "chapter",
      chapterNumber: 1,
    } as unknown as WikiPageInfo
    const inPlacePrepared: Extract<PreparedRenamePlan, { status: "ready" }> = {
      status: "ready",
      current: chapterPage,
      chapterNumber: 1,
      normalizedRenamingPath: "/proj/wiki/chapters/ch1.md",
      renameIntent: undefined,
      normalizedTitle: "第1章 新",
      nextContent: "# 第1章 新\n正文",
      targetPath: "/proj/wiki/chapters/ch1.md",
    }
    const okCh = await commitRenamePageCore({
      renamingPath: "/proj/wiki/chapters/ch1.md",
      project: null,
      prepared: inPlacePrepared,
      setSelectedFile: vi.fn(),
    })
    expect(okCh).toBe(true)
    expect(treeMocks.deleteFile).not.toHaveBeenCalled()

    // Outline rename across path with selectedFile matching & non-matching (L556)
    const setSelectedFile = vi.fn()
    const outlinePrepared: Extract<PreparedRenamePlan, { status: "ready" }> = {
      status: "ready",
      current: outlineA,
      chapterNumber: null,
      normalizedRenamingPath: "/proj/wiki/outlines/a.md",
      renameIntent: undefined,
      normalizedTitle: "新纲",
      nextContent: "# 新纲\n正文",
      targetPath: "/proj/wiki/outlines/new.md",
    }
    treeMocks.wikiState = { selectedFile: "/proj/wiki/outlines/a.md" }
    await commitRenamePageCore({
      renamingPath: "/proj/wiki/outlines/a.md",
      project,
      prepared: outlinePrepared,
      setSelectedFile,
    })
    expect(setSelectedFile).toHaveBeenCalledWith("/proj/wiki/outlines/new.md")

    setSelectedFile.mockClear()
    treeMocks.wikiState = { selectedFile: "/proj/wiki/outlines/other.md" }
    await commitRenamePageCore({
      renamingPath: "/proj/wiki/outlines/a.md",
      project,
      prepared: outlinePrepared,
      setSelectedFile,
    })
    expect(setSelectedFile).not.toHaveBeenCalled()

    // executeChapterReorderCore non-committed: relocated & fenced (L602-603)
    treeMocks.coordinateChapterReorder.mockResolvedValueOnce({ status: "relocated" })
    const r1 = await executeChapterReorderCore({
      projectPath: "/proj",
      affectedItems: [{ path: "/proj/wiki/chapters/ch1.md", nextNumber: 2 }],
      updateChapterNumberContent: (c) => c,
    })
    expect(r1).toBe(false)
    expect(treeMocks.toastError).toHaveBeenCalledWith("部分章节已发生重命名或移动，请刷新后重试")

    treeMocks.coordinateChapterReorder.mockResolvedValueOnce({ status: "fenced" })
    const r2 = await executeChapterReorderCore({
      projectPath: "/proj",
      affectedItems: [{ path: "/proj/wiki/chapters/ch1.md", nextNumber: 2 }],
      updateChapterNumberContent: (c) => c,
    })
    expect(r2).toBe(false)
    expect(treeMocks.toastError).toHaveBeenCalledWith("部分章节正在被保存或采纳，请稍后重试")
  })

  it("deletePageCore arms chapter delete with lineage preview warning toast, no-op states, and catch fallback warning", async () => {
    const baseParams = {
      project,
      armedPath: null as string | null,
      selectedFile: null,
      setArmedPath: vi.fn(),
      setDeletingPath: vi.fn(),
      setSelectedFile: vi.fn(),
      loadPages: vi.fn(async () => {}),
      setFileTree: vi.fn(),
      bumpDataVersion: vi.fn(),
    }

    // 1. Chapter armed with non-zero lineage impact -> emits toast.warning
    treeMocks.previewDeleteNovelSourceMemory.mockResolvedValueOnce({
      lineagePreview: {
        lineageAvailable: true,
        removedEntityIds: ["e1", "e2"],
        removedEdgeIds: ["edge1"],
        removedWithEndpointRelations: ["m1"],
      },
    })
    await deletePageCore({
      ...baseParams,
      pagePath: "/proj/wiki/chapters/chapter-01.md",
      filterType: "chapter",
    })
    expect(baseParams.setArmedPath).toHaveBeenCalledWith("/proj/wiki/chapters/chapter-01.md")
    await vi.waitFor(() => {
      expect(treeMocks.toastWarning).toHaveBeenCalledTimes(1)
    })

    // 2. Chapter armed with zero impacted entities/edges/manualEdges -> no toast
    treeMocks.toastWarning.mockClear()
    treeMocks.previewDeleteNovelSourceMemory.mockResolvedValueOnce({
      lineagePreview: {
        lineageAvailable: true,
        removedEntityIds: [],
        removedEdgeIds: [],
        removedWithEndpointRelations: [],
      },
    })
    await deletePageCore({
      ...baseParams,
      pagePath: "/proj/wiki/chapters/chapter-02.md",
      filterType: "chapter",
    })
    await vi.waitFor(() => {
      expect(treeMocks.previewDeleteNovelSourceMemory).toHaveBeenCalledTimes(2)
    })
    await Promise.resolve()
    expect(treeMocks.toastWarning).not.toHaveBeenCalled()

    // 3. Chapter armed with lineageAvailable=false -> no toast
    treeMocks.previewDeleteNovelSourceMemory.mockResolvedValueOnce({
      lineagePreview: {
        lineageAvailable: false,
        removedEntityIds: ["e1"],
        removedEdgeIds: [],
        removedWithEndpointRelations: [],
      },
    })
    await deletePageCore({
      ...baseParams,
      pagePath: "/proj/wiki/chapters/chapter-03.md",
      filterType: "chapter",
    })
    await vi.waitFor(() => {
      expect(treeMocks.previewDeleteNovelSourceMemory).toHaveBeenCalledTimes(3)
    })
    await Promise.resolve()
    expect(treeMocks.toastWarning).not.toHaveBeenCalled()

    // 4. previewDeleteNovelSourceMemory rejects -> logs console.warn
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      treeMocks.previewDeleteNovelSourceMemory.mockRejectedValueOnce(new Error("lineage offline"))
      await deletePageCore({
        ...baseParams,
        pagePath: "/proj/wiki/chapters/chapter-04.md",
        filterType: "chapter",
      })
      await vi.waitFor(() => {
        expect(warnSpy).toHaveBeenCalledWith(
          "[KnowledgeTree] delete lineage preview unavailable:",
          "lineage offline",
        )
      })
    } finally {
      warnSpy.mockRestore()
    }

    // 5. Outline armed -> skips lineage preview completely
    treeMocks.previewDeleteNovelSourceMemory.mockClear()
    await deletePageCore({
      ...baseParams,
      pagePath: "/proj/wiki/outlines/o1.md",
      filterType: "outline",
    })
    expect(treeMocks.previewDeleteNovelSourceMemory).not.toHaveBeenCalled()
  })
})
