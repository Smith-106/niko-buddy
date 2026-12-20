/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, renderHook } from "@testing-library/react"
import type { TFunction } from "i18next"
import type { WikiProject } from "@/types/wiki"
import type { ChapterCommitOutcome } from "./use-preview-chapter-lifecycle"
import { createChapterWriteCoordinator } from "./preview-panel-helpers"

const actionMocks = vi.hoisted(() => ({
  wikiState: {
    selectedFile: "/proj/wiki/chapters/ch1.md" as string | null,
    novelConfig: {
      reviewBeforeSave: false,
      autoIngestOnSave: true,
    },
    llmConfig: {
      provider: "openai",
      apiKey: "sk-test",
      model: "gpt-4o",
      ollamaUrl: "",
      customEndpoint: "",
      maxContextSize: 32000,
    },
  },
  startTask: vi.fn<() => string>(() => "task-1"),
  finishTask: vi.fn(),
  addNovelReviewEntry: vi.fn(),
  readFile: vi.fn<() => Promise<string>>(async () => "---\nchapter_status: final\n---\n# 第1章\n正文"),
  writeFileAtomic: vi.fn<() => Promise<void>>(async () => {}),
  hasUsableLlm: vi.fn(() => true),
  formatMemoryIngest: vi.fn(() => ""),
  isFinalChapter: vi.fn(() => true),
  readBackMemoryIngest: vi.fn<() => Promise<{ ingest: string; failReason?: string }>>(async () => ({
    ingest: "failed",
    failReason: "cancelled",
  })),
  resolveNovelModel: vi.fn(() => ({ provider: "openai", model: "gpt-4o" })),
  resolveReviewModel: vi.fn(() => ({ provider: "openai", model: "gpt-4o" })),
  startOutlineIngestTask: vi.fn(),
  updateChapterStatus: vi.fn((md: string) => md),
  verifyRebuildOutcome: vi.fn(),
  reviewChapter: vi.fn<() => Promise<Array<{ type: string; severity: string; message: string }>>>(async () => []),
  ingestChapter: vi.fn<() => Promise<{ snapshot?: { chapterNumber: number }; failReason?: string }>>(async () => ({
    failReason: "extract_failed",
  })),
  syncWikiFtsAfterWrite: vi.fn(async () => {}),
}))

vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: {
    getState: () => actionMocks.wikiState,
  },
}))

vi.mock("@/stores/import-progress-store", () => ({
  useImportProgressStore: {
    getState: () => ({
      startTask: actionMocks.startTask,
      finishTask: actionMocks.finishTask,
    }),
  },
}))

vi.mock("@/stores/review-store", () => ({
  useReviewStore: {
    getState: () => ({
      addNovelReviewEntry: actionMocks.addNovelReviewEntry,
    }),
  },
}))

vi.mock("@/commands/fs", () => ({
  readFile: actionMocks.readFile,
  writeFileAtomic: actionMocks.writeFileAtomic,
}))

vi.mock("@/lib/has-usable-llm", () => ({
  hasUsableLlm: actionMocks.hasUsableLlm,
}))

vi.mock("@/lib/novel/pipeline", () => ({
  formatMemoryIngest: actionMocks.formatMemoryIngest,
  readBackMemoryIngest: actionMocks.readBackMemoryIngest,
}))
vi.mock("@/lib/novel/tools", () => ({
  resolveNovelModel: actionMocks.resolveNovelModel,
}))
vi.mock("@/lib/novel/director", () => ({
  startOutlineIngestTask: actionMocks.startOutlineIngestTask,
}))

vi.mock("@/lib/novel/review", () => ({
  reviewChapter: actionMocks.reviewChapter,
  resolveReviewModel: actionMocks.resolveReviewModel,
}))

vi.mock("@/lib/novel/chapter", () => ({
  ingestChapter: actionMocks.ingestChapter,
  isFinalChapter: actionMocks.isFinalChapter,
  updateChapterStatus: actionMocks.updateChapterStatus,
  verifyRebuildOutcome: actionMocks.verifyRebuildOutcome,
}))

vi.mock("@/lib/novel/canon", () => ({
  defaultCanonDualWriteDeps: () => ({}),
}))

vi.mock("@/lib/wiki-fts-sync", () => ({
  syncWikiFtsAfterWrite: actionMocks.syncWikiFtsAfterWrite,
}))

import {
  usePreviewChapterActions,
  type UsePreviewChapterActionsParams,
} from "./use-preview-chapter-actions"

const fakeT = ((key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key) as unknown as TFunction

const CHAPTER_PATH = "/proj/wiki/chapters/ch1.md"

function makeParams(
  overrides: Partial<UsePreviewChapterActionsParams> = {},
): UsePreviewChapterActionsParams {
  const project: WikiProject = { id: "p1", name: "测试书", path: "/proj" }
  return {
    bumpDataVersion: vi.fn(),
    canFormatWriting: true,
    canIngestOutline: true,
    chapterDisplayTitle: "第1章 原题",
    chapterFrontmatter: { chapterNumber: 1, title: "原题", chapter_status: "final" },
    chapterHeader: {
      heading: "第1章 原题",
      chapterNumber: 1,
      status: "final",
    } as unknown as UsePreviewChapterActionsParams["chapterHeader"],
    chapterNumber: 1,
    chapterTitleInputRef: {
      current: { path: CHAPTER_PATH, draft: "新标题", editing: true, dirty: true, revision: 1 },
    },
    clearFinalChapterSaveForPath: vi.fn(),
    commitChapter: vi.fn<UsePreviewChapterActionsParams["commitChapter"]>(async () => ({
      status: "committed",
      targetPath: CHAPTER_PATH,
      stillCurrent: true,
    } as ChapterCommitOutcome)),
    fileContentRef: { current: "# 第1章 原题\n正文" },
    isOutlineIngesting: false,
    lastLoadedRef: { current: "# 第1章 原题\n正文" },
    mountedRef: { current: true },
    observedSeqFor: vi.fn(() => 1),
    project,
    restoreRecovery: vi.fn(),
    saveTimerRef: { current: null },
    selectedFile: CHAPTER_PATH,
    selectedFileRef: { current: CHAPTER_PATH },
    setFileContent: vi.fn(),
    setFinalChapterSave: vi.fn(),
    setIsSavingFinal: vi.fn(),
    setSaveStatus: vi.fn(),
    setTitleInput: vi.fn(),
    t: fakeT,
    writeCoordinator: createChapterWriteCoordinator(),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  actionMocks.wikiState.selectedFile = CHAPTER_PATH
  actionMocks.wikiState.novelConfig = { reviewBeforeSave: false, autoIngestOnSave: true }
  actionMocks.hasUsableLlm.mockReturnValue(true)
  actionMocks.isFinalChapter.mockReturnValue(true)
  actionMocks.formatMemoryIngest.mockReturnValue("")
  actionMocks.startTask.mockReturnValue("task-1")
})

afterEach(() => cleanup())

describe("usePreviewChapterActions branch coverage", () => {
  it("covers empty fallbackTitle, saveTimer clearing before and after failed commit, newerInput, and existing titleEditing recovery", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    // L113: chapterDisplayTitle="" and chapterNumber=null with whitespace draft
    const pEmpty = makeParams({
      chapterDisplayTitle: "",
      chapterNumber: null,
      chapterTitleInputRef: {
        current: { path: CHAPTER_PATH, draft: "   ", editing: true, dirty: true, revision: 1 },
      },
    })
    const { result, rerender } = renderHook(
      (p: UsePreviewChapterActionsParams) => usePreviewChapterActions(p),
      { initialProps: pEmpty },
    )
    await act(async () => {
      await result.current.commitChapterTitleDraft()
    })
    expect(pEmpty.setTitleInput).toHaveBeenCalledWith("", false, false, false)
    expect(pEmpty.commitChapter).not.toHaveBeenCalled()

    // L117 (pre-commit saveTimer), L127 (newerInput), L143 (post-commit saveTimer when selectedFile matches)
    const preTimer = setTimeout(() => {}, 10_000)
    const pNewer = makeParams({
      saveTimerRef: { current: preTimer },
      commitChapter: vi.fn(async () => {
        pNewer.chapterTitleInputRef.current = {
          path: CHAPTER_PATH,
          draft: "更新后的草稿",
          editing: false,
          dirty: true,
          revision: 2,
        }
        pNewer.saveTimerRef.current = setTimeout(() => {}, 10_000)
        return { status: "fenced" } as ChapterCommitOutcome
      }),
    })
    rerender(pNewer)
    await act(async () => {
      await result.current.commitChapterTitleDraft()
    })
    expect(pNewer.saveTimerRef.current).toBeNull()
    expect(pNewer.restoreRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ titleDraft: "更新后的草稿", titleEditing: false }),
    )

    // L128: existing?.titleEditing preserved when no newerInput
    const coordinator = createChapterWriteCoordinator()
    coordinator.retainRecovery({
      path: CHAPTER_PATH,
      titleDraft: "保留的旧草稿",
      titleEditing: true,
      message: "prev",
    })
    const pExisting = makeParams({
      writeCoordinator: coordinator,
      commitChapter: vi.fn(async () => ({
        status: "failed",
        recoveryPath: CHAPTER_PATH,
        error: new Error("write fail"),
      } as ChapterCommitOutcome)),
    })
    rerender(pExisting)
    await act(async () => {
      await result.current.commitChapterTitleDraft()
    })
    expect(pExisting.restoreRecovery).toHaveBeenCalledWith(
      expect.objectContaining({ titleDraft: "保留的旧草稿", titleEditing: true }),
    )

    errSpy.mockRestore()
  })

  it("covers handleSaveAsFinal unmounted/file-switched guards, cancelled/skipped-no-model/fallback ingest messages, and missing ingestTaskId", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    // L234 & L237: invalidated after review when unmounted & switched away
    actionMocks.wikiState.novelConfig = { reviewBeforeSave: true, autoIngestOnSave: false }
    const pInv = makeParams()
    actionMocks.reviewChapter.mockImplementationOnce(async () => {
      pInv.selectedFileRef.current = "/proj/wiki/chapters/other.md"
      pInv.mountedRef.current = false
      return []
    })
    const { result, rerender } = renderHook(
      (p: UsePreviewChapterActionsParams) => usePreviewChapterActions(p),
      { initialProps: pInv },
    )
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(pInv.setSaveStatus).toHaveBeenCalledTimes(1)
    expect(pInv.setIsSavingFinal).toHaveBeenCalledTimes(1)

    // L268 & L355: fenced while unmounted
    actionMocks.wikiState.novelConfig = { reviewBeforeSave: false, autoIngestOnSave: false }
    const pFenced = makeParams({
      commitChapter: vi.fn(async () => {
        pFenced.mountedRef.current = false
        return { status: "fenced" } as ChapterCommitOutcome
      }),
    })
    rerender(pFenced)
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(pFenced.setSaveStatus).toHaveBeenCalledTimes(1)
    expect(pFenced.setIsSavingFinal).toHaveBeenCalledTimes(1)

    // L280: committed but stillCurrent === false after switching away
    const pStale = makeParams({
      commitChapter: vi.fn(async () => {
        pStale.selectedFileRef.current = "/proj/wiki/chapters/other.md"
        return { status: "committed", targetPath: CHAPTER_PATH, stillCurrent: false } as ChapterCommitOutcome
      }),
    })
    rerender(pStale)
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(pStale.setSaveStatus).toHaveBeenCalledTimes(1)

    // L349: formalSaved=false catch when switched away
    const pSaveFail = makeParams({
      commitChapter: vi.fn(async () => {
        pSaveFail.selectedFileRef.current = "/proj/wiki/chapters/other.md"
        return { status: "failed", recoveryPath: CHAPTER_PATH, error: new Error("io") } as ChapterCommitOutcome
      }),
    })
    rerender(pSaveFail)
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(pSaveFail.setSaveStatus).toHaveBeenCalledTimes(1)

    // L315 (cancelled) + L333 (extract_failed with empty formatMemoryIngest -> result.failReason)
    actionMocks.wikiState.novelConfig = { reviewBeforeSave: false, autoIngestOnSave: true }
    const pIngest = makeParams()
    rerender(pIngest)
    actionMocks.formatMemoryIngest.mockReturnValue("")
    actionMocks.ingestChapter.mockResolvedValueOnce({ failReason: "extract_failed" })
    actionMocks.readBackMemoryIngest.mockResolvedValueOnce({ ingest: "failed", failReason: "cancelled" })
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(actionMocks.finishTask).toHaveBeenLastCalledWith("task-1", "cancelled", expect.any(Object))
    expect(pIngest.setFinalChapterSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "ingest_extract_failed", params: { message: "extract_failed" } }),
    )

    // L326: memory.ingest === "skipped-no-model" without snapshot
    actionMocks.ingestChapter.mockResolvedValueOnce({})
    actionMocks.readBackMemoryIngest.mockResolvedValueOnce({ ingest: "skipped-no-model" })
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(pIngest.setFinalChapterSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "ingest_no_llm" }),
    )

    // L335: else branch with empty message + result.failReason set, then undefined ("unknown")
    actionMocks.ingestChapter.mockResolvedValueOnce({ failReason: "custom_reason" })
    actionMocks.readBackMemoryIngest.mockResolvedValueOnce({ ingest: "failed" })
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(pIngest.setFinalChapterSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "ingest_failed", params: { message: "custom_reason" } }),
    )

    actionMocks.ingestChapter.mockResolvedValueOnce({})
    actionMocks.readBackMemoryIngest.mockResolvedValueOnce({ ingest: "failed" })
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(pIngest.setFinalChapterSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "ingest_failed", params: { message: "unknown" } }),
    )

    // L345: formalSaved === true, startTask throws so ingestTaskId is undefined
    actionMocks.finishTask.mockClear()
    actionMocks.startTask.mockImplementationOnce(() => {
      throw new Error("startTask boom")
    })
    await act(async () => {
      await result.current.handleSaveAsFinal()
    })
    expect(actionMocks.finishTask).not.toHaveBeenCalled()
    expect(pIngest.setFinalChapterSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ phase: "ingest_incomplete" }),
    )

    errSpy.mockRestore()
  })

  it("covers unmounted branches in handleReingest and handleFormatWriting", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})

    // L431 & L435: handleReingest rejects while unmounted
    const pReingest = makeParams()
    actionMocks.ingestChapter.mockImplementationOnce(async () => {
      pReingest.mountedRef.current = false
      throw new Error("reingest boom")
    })
    const { result, rerender } = renderHook(
      (p: UsePreviewChapterActionsParams) => usePreviewChapterActions(p),
      { initialProps: pReingest },
    )
    await act(async () => {
      await result.current.handleReingest()
    })
    expect(pReingest.setSaveStatus).toHaveBeenCalledTimes(1)
    expect(pReingest.setIsSavingFinal).toHaveBeenCalledTimes(1)

    // L459: handleFormatWriting fenced while unmounted
    const fencedCoord = createChapterWriteCoordinator()
    vi.spyOn(fencedCoord, "admitMutation").mockReturnValueOnce({ kind: "fenced", refusals: [] })
    const pFmtFenced = makeParams({
      writeCoordinator: fencedCoord,
      mountedRef: { current: false },
    })
    rerender(pFmtFenced)
    await act(async () => {
      await result.current.handleFormatWriting()
    })
    expect(pFmtFenced.setSaveStatus).not.toHaveBeenCalled()

    // L469: handleFormatWriting write rejects after file switch
    const pFmtErr = makeParams({ writeCoordinator: createChapterWriteCoordinator() })
    rerender(pFmtErr)
    actionMocks.writeFileAtomic.mockImplementationOnce(async () => {
      pFmtErr.selectedFileRef.current = "/proj/wiki/chapters/other.md"
      throw new Error("format write fail")
    })
    await act(async () => {
      await result.current.handleFormatWriting()
    })
    expect(pFmtErr.setSaveStatus).not.toHaveBeenCalled()

    errSpy.mockRestore()
  })
})
