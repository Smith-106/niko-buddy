// @vitest-environment jsdom
// Copyright © Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, renderHook, waitFor } from "@testing-library/react"
import type { ImportedChapter, IngestResult } from "@/lib/novel/chapter"
import zhLocale from "@/i18n/zh.json"
import type { ChapterImportDecision, ImportMemoryDecision } from "./sidebar-helpers"
import {
  acceptBatchExtractionDrafts,
  getBatchExtractQueue,
  resetCorruptBatchExtractionDrafts,
  runBatchMemoryExtraction,
  setAsideUncertainBatchDrafts,
  useSidebarImport,
  type BatchExtractQueueState,
} from "./sidebar-panel-import"

const draftFiles = vi.hoisted(() => new Map<string, string>())

const mocks = vi.hoisted(() => ({
  selectedFile: null as string | null,
  project: { id: "p1", name: "测试书", path: "/proj" } as { id: string; name: string; path: string } | null,
  emptySummaryToast: false,
  pickOpen: vi.fn<() => Promise<string | string[] | null>>(async () => null),
  writeFilesAtomic: vi.fn<(files: Array<[string, string]>, expected?: readonly (string | null)[]) => Promise<void>>(),
  toastInfo: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  startTask: vi.fn<(input: { abortController: AbortController }) => string>(() => "task-1"),
  updateTask: vi.fn(),
  finishTask: vi.fn(),
  previewWholeTxtChapters: vi.fn(),
  importWholeTxtNovel: vi.fn(),
  importOutlineFiles: vi.fn(),
  collectOutlineImportCandidatesFromFolder: vi.fn(),
  importOutlineCandidates: vi.fn(),
  createOutlineIngestTask: vi.fn<(projectPath: string, outlinePath: string) => string>(() => "ot-1"),
  runOutlineIngestTask: vi.fn(),
  invalidateChapterCache: vi.fn(),
  findChapterFileByNumber: vi.fn<(proj: string, ch: number) => Promise<string | null>>(async () => null),
  prepareChapterIngest: vi.fn(),
  commitPreparedChapterIngest: vi.fn(),
  verifyRebuildOutcome: vi.fn(),
}))

function lookupZhLocale(key: string): string | undefined {
  let cur: unknown = zhLocale
  for (const part of key.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return typeof cur === "string" ? cur : undefined
}

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>()
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, opts?: Record<string, unknown> | string) => {
        if (mocks.emptySummaryToast && key === "novel.outlineImport.extractSummaryToast") {
          return ""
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
      },
    }),
  }
})

vi.mock("@/lib/toast", () => ({
  toast: {
    info: mocks.toastInfo,
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    pickOpen: mocks.pickOpen,
    readFile: async (path: string) => {
      const raw = draftFiles.get(path)
      if (raw === undefined) throw new Error("ENOENT: no such file")
      return raw
    },
    writeFilesAtomic: mocks.writeFilesAtomic,
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: Object.assign(
      (selector: (s: { project: typeof mocks.project; selectedFile: string | null }) => unknown) =>
        selector({ project: mocks.project, selectedFile: mocks.selectedFile }),
      {
        getState: () => ({ project: mocks.project, selectedFile: mocks.selectedFile }),
      },
    ),
  }
})

vi.mock("@/stores/import-progress-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/import-progress-store")>()
  return {
    ...actual,
    useImportProgressStore: {
      ...actual.useImportProgressStore,
      getState: () => ({
        startTask: mocks.startTask,
        updateTask: mocks.updateTask,
        finishTask: mocks.finishTask,
      }),
    },
  }
})

vi.mock("@/lib/novel/director", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/director")>()
  return {
    ...actual,
    importOutlineFiles: mocks.importOutlineFiles,
    collectOutlineImportCandidatesFromFolder: mocks.collectOutlineImportCandidatesFromFolder,
    importOutlineCandidates: mocks.importOutlineCandidates,
    createOutlineIngestTask: mocks.createOutlineIngestTask,
    runOutlineIngestTask: mocks.runOutlineIngestTask,
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    previewWholeTxtChapters: mocks.previewWholeTxtChapters,
    importWholeTxtNovel: mocks.importWholeTxtNovel,
    invalidateChapterCache: mocks.invalidateChapterCache,
    findChapterFileByNumber: mocks.findChapterFileByNumber,
    verifyRebuildOutcome: mocks.verifyRebuildOutcome,
    prepareChapterIngest: mocks.prepareChapterIngest,
    commitPreparedChapterIngest: mocks.commitPreparedChapterIngest,
  }
})

function makeReceipt(path: string, chapterNumber: number) {
  return {
    readPath: path,
    chapterNumber,
    bodySha256: "a".repeat(64),
    contentSha256: "b".repeat(64),
    snapshotJsonSha256AtExtractionCommit: "c".repeat(64),
    snapshotIdAtExtractionCommit: `chapter-${chapterNumber}-r1`,
    snapshotRevisionAtExtractionCommit: 1,
    canonOutcome: { status: "skipped" as const, reason: "no_facts" },
  }
}

function makeProjectionReceipt(path: string, chapterNumber: number) {
  return {
    extractionHistoryPath: `${path}.stored-history.snapshot.json`,
    snapshotId: `chapter-${chapterNumber}-r2`,
    revision: 2,
    snapshotJsonSha256: "d".repeat(64),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  draftFiles.clear()
  mocks.selectedFile = null
  mocks.project = { id: "p1", name: "测试书", path: "/proj" }
  mocks.emptySummaryToast = false
  mocks.startTask.mockReturnValue("task-1")
  mocks.createOutlineIngestTask.mockReturnValue("ot-1")
  mocks.runOutlineIngestTask.mockResolvedValue({ ok: true, cancelled: false })
  mocks.writeFilesAtomic.mockImplementation(
    async (files: Array<[string, string]>, expected?: readonly (string | null)[]) => {
      files.forEach(([path, raw], i) => {
        if ((draftFiles.get(path) ?? null) !== (expected?.[i] ?? null)) {
          throw new Error("CAS mismatch")
        }
        draftFiles.set(path, raw)
      })
    },
  )
  mocks.findChapterFileByNumber.mockImplementation(async (_proj, ch) => `/p/ch${ch}.md`)
  mocks.prepareChapterIngest.mockImplementation(async (_proj: string, path: string, ch: number) => ({
    snapshot: { chapter: ch, chapterNumber: ch },
    source: { readPath: path, chapterNumber: ch, bodySha256: "a".repeat(64), contentSha256: "b".repeat(64) },
  }))
  mocks.commitPreparedChapterIngest.mockImplementation(
    async (
      _proj: string,
      prepared: { snapshot: { chapterNumber: number } },
      beforeFormalEffects?: () => Promise<void>,
    ) => {
      await beforeFormalEffects?.()
      return { snapshot: { chapterNumber: prepared.snapshot.chapterNumber } }
    },
  )
  mocks.verifyRebuildOutcome.mockImplementation(
    async (_proj: string, target: { path: string; chapterNumber: number }) => ({
      receipt: makeReceipt(target.path, target.chapterNumber),
      projectionReceipt: makeProjectionReceipt(target.path, target.chapterNumber),
    }),
  )
})

describe("useSidebarImport branch coverage", () => {
  it("covers whole-txt array/null selection, preview/import errors, invalid decisions, warnings, and selectedFile retention", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const refreshTree = vi.fn(async () => {})
    const onOpenBatchExtract = vi.fn()
    mocks.selectedFile = "/proj/wiki/existing.md"

    const { result } = renderHook(() =>
      useSidebarImport({ refreshTree, onOpenBatchExtract }),
    )

    // 1) pickOpen 返回空数组 -> extractWholeTxtSourcePath 命中 Array.isArray 与 null 分支 + L377 早退
    mocks.pickOpen.mockResolvedValueOnce([])
    await act(async () => {
      await result.current.handleImportWholeTxtNovel()
    })
    expect(mocks.previewWholeTxtChapters).not.toHaveBeenCalled()

    // 2) pickOpen 返回单元素数组 + previewWholeTxtChapters 抛错 -> L396-400
    mocks.pickOpen.mockResolvedValueOnce(["/tmp/book.txt"])
    mocks.previewWholeTxtChapters.mockRejectedValueOnce(new Error("preview boom"))
    await act(async () => {
      await result.current.handleImportWholeTxtNovel()
    })
    expect(mocks.toastError).toHaveBeenCalledWith("导入失败：preview boom")

    // 3) 传入非法章节决策 ("extract") -> confirmChapterImportDecision else -> "cancel" (L140 + L404)
    mocks.pickOpen.mockResolvedValueOnce("/tmp/book.txt")
    mocks.previewWholeTxtChapters.mockResolvedValueOnce({ chapters: [{ title: "c1" }], totalWords: 1200 })
    let pCancel!: Promise<void>
    act(() => {
      pCancel = result.current.handleImportWholeTxtNovel()
    })
    await waitFor(() => expect(result.current.memoryDecisionRequest?.kind).toBe("chapter"))
    act(() => {
      result.current.closeMemoryDecision("extract" as ImportMemoryDecision)
    })
    await act(async () => {
      await pCancel
    })
    expect(mocks.importWholeTxtNovel).not.toHaveBeenCalled()

    // 4) importWholeTxtNovel 抛错 -> L413-415
    mocks.pickOpen.mockResolvedValueOnce("/tmp/book.txt")
    mocks.previewWholeTxtChapters.mockResolvedValueOnce({ chapters: [{ title: "c1" }], totalWords: 1000 })
    mocks.importWholeTxtNovel.mockRejectedValueOnce(new Error("import boom"))
    let pFail!: Promise<void>
    act(() => {
      pFail = result.current.handleImportWholeTxtNovel()
    })
    await waitFor(() => expect(result.current.memoryDecisionRequest?.kind).toBe("chapter"))
    act(() => {
      result.current.closeMemoryDecision("draft")
    })
    await act(async () => {
      await pFail
    })
    expect(mocks.toastError).toHaveBeenCalledWith("导入失败：import boom")

    // 5) importWholeTxtNovel 成功：selectedFile 非空 (L269)、chapterNumber 缺省 (L277)、warnings 非空 (L293)
    const chapterNoNum = {
      sourcePath: "/tmp/book.txt",
      path: "/proj/wiki/chapters/ch1.md",
      title: "序章",
      chapterNumber: undefined,
    } as unknown as ImportedChapter
    mocks.pickOpen.mockResolvedValueOnce("/tmp/book.txt")
    mocks.previewWholeTxtChapters.mockResolvedValueOnce({ chapters: [{ title: "序章" }], totalWords: 500 })
    mocks.importWholeTxtNovel.mockResolvedValueOnce({
      imported: [chapterNoNum],
      warnings: ["存在未识别卷标题"],
    })
    let pOk!: Promise<void>
    act(() => {
      pOk = result.current.handleImportWholeTxtNovel()
    })
    await waitFor(() => expect(result.current.memoryDecisionRequest?.kind).toBe("chapter"))
    act(() => {
      result.current.closeMemoryDecision("final-and-batch-extract")
    })
    await act(async () => {
      await pOk
    })
    expect(refreshTree).toHaveBeenCalledWith("/proj", undefined)
    expect(onOpenBatchExtract).toHaveBeenCalledWith(null)
    expect(mocks.toastInfo).toHaveBeenCalledWith("存在未识别卷标题")

    // 6) handleImportOutlineFiles 在 selectedFile 非空时传 undefined (L446)
    mocks.pickOpen.mockResolvedValueOnce(["/tmp/outline.md"])
    mocks.importOutlineFiles.mockResolvedValueOnce(["/proj/wiki/outlines/outline.md"])
    await act(async () => {
      await result.current.handleImportOutlineFiles()
    })
    expect(refreshTree).toHaveBeenLastCalledWith("/proj", undefined)

    errSpy.mockRestore()
  })

  it("covers outline memory decision fallback, pre-loop/catch abort, finally finishTask, and empty doneMessage", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    const refreshTree = vi.fn(async () => {})
    const { result } = renderHook(() => useSidebarImport({ refreshTree }))

    // 1) 非法大纲决策 ("draft") -> confirmOutlineMemoryExtraction else -> "cancel" (L153)
    mocks.pickOpen.mockResolvedValueOnce("/tmp/outlines")
    mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValueOnce([{ path: "/tmp/outlines/a.md" }])
    let pBadDecision!: Promise<void>
    act(() => {
      pBadDecision = result.current.handleImportOutlineFolder()
    })
    await waitFor(() => expect(result.current.memoryDecisionRequest?.kind).toBe("outline"))
    act(() => {
      result.current.closeMemoryDecision("draft" as ChapterImportDecision)
    })
    await act(async () => {
      await pBadDecision
    })
    expect(mocks.importOutlineCandidates).not.toHaveBeenCalled()

    // helper 启动大纲提取
    const runOutlineExtract = async () => {
      mocks.pickOpen.mockResolvedValueOnce("/tmp/outlines")
      mocks.collectOutlineImportCandidatesFromFolder.mockResolvedValueOnce([{ path: "/tmp/outlines/a.md" }])
      mocks.importOutlineCandidates.mockResolvedValueOnce(["/proj/wiki/outlines/a.md"])
      let promise!: Promise<void>
      act(() => {
        promise = result.current.handleImportOutlineFolder()
      })
      await waitFor(() => expect(result.current.memoryDecisionRequest?.kind).toBe("outline"))
      act(() => {
        result.current.closeMemoryDecision("extract")
      })
      await act(async () => {
        await promise
      })
    }

    // 2) 循环开始前已 abort (L186-188)
    mocks.startTask.mockImplementationOnce(({ abortController }) => {
      abortController.abort()
      return "t-pre-abort"
    })
    await runOutlineExtract()
    expect(mocks.finishTask).toHaveBeenCalledWith(
      "t-pre-abort",
      "cancelled",
      expect.objectContaining({ completed: 0, total: 1 }),
    )

    // 3) runOutlineIngestTask 内部 abort 后 throw (L212-214)
    let activeController!: AbortController
    mocks.startTask.mockImplementationOnce(({ abortController }) => {
      activeController = abortController
      return "t-catch-abort"
    })
    mocks.runOutlineIngestTask.mockImplementationOnce(async () => {
      activeController.abort()
      throw new Error("cancelled mid-run")
    })
    await runOutlineExtract()
    expect(mocks.finishTask).toHaveBeenCalledWith(
      "t-catch-abort",
      "cancelled",
      expect.anything(),
    )

    // 4) createOutlineIngestTask 未 abort 时抛错 -> finally !finished -> "error" (L242, L243#1)
    mocks.startTask.mockReturnValueOnce("t-finally-err")
    mocks.createOutlineIngestTask.mockImplementationOnce(() => {
      throw new Error("create task crash")
    })
    await runOutlineExtract()
    expect(mocks.finishTask).toHaveBeenCalledWith(
      "t-finally-err",
      "error",
      expect.objectContaining({ message: "大纲记忆提取中断" }),
    )

    // 5) createOutlineIngestTask abort 后抛错 -> finally !finished -> "cancelled" (L243#0)
    mocks.startTask.mockImplementationOnce(({ abortController }) => {
      activeController = abortController
      return "t-finally-cancel"
    })
    mocks.createOutlineIngestTask.mockImplementationOnce(() => {
      activeController.abort()
      throw new Error("create task aborted")
    })
    await runOutlineExtract()
    expect(mocks.finishTask).toHaveBeenCalledWith(
      "t-finally-cancel",
      "cancelled",
      expect.objectContaining({ message: "大纲记忆提取中断" }),
    )

    // 6) doneMessage 为空字符串 -> 跳过 toast (L253 false)
    mocks.emptySummaryToast = true
    mocks.toastSuccess.mockClear()
    mocks.toastInfo.mockClear()
    await runOutlineExtract()
    // 只有 importedToast 触发，提取汇总 toast 未触发
    expect(mocks.toastSuccess).toHaveBeenCalledTimes(1)
    expect(mocks.toastInfo).not.toHaveBeenCalled()

    errSpy.mockRestore()
  })
})

describe("sidebar-panel-import batch extraction branch coverage", () => {
  it("covers setAsideUncertainBatchDrafts guard & mixed-status map, plus active resetCorrupt guard", async () => {
    const fakeQueue = {
      projectPath: "/proj-missing",
      drafts: [],
    } as unknown as BatchExtractQueueState
    await expect(setAsideUncertainBatchDrafts("/proj-missing", fakeQueue)).resolves.toBe(false)

    // 两章提取：ch1 变 uncertain，ch2 保持 ready -> setAside 命中 L670 非 uncertain 分支
    const proj = "/proj-cov-mixed-uncertain"
    await runBatchMemoryExtraction({ projectPath: proj, chapters: [1, 2] })
    mocks.commitPreparedChapterIngest.mockImplementationOnce(
      async (_p: string, _prep: unknown, beforeFormalEffects?: () => Promise<void>) => {
        await beforeFormalEffects?.()
        throw new Error("interrupted ch1")
      },
    )
    await acceptBatchExtractionDrafts({ projectPath: proj, chapters: [1] })
    const q = getBatchExtractQueue(proj)
    expect(q).not.toBeNull()
    if (!q) throw new Error("expected queue")
    await expect(setAsideUncertainBatchDrafts(proj, q)).resolves.toBe(true)
    const after = getBatchExtractQueue(proj)
    expect(after?.drafts.find((d) => d.chapter === 1)?.status).toBe("cancelled")
    expect(after?.drafts.find((d) => d.chapter === 2)?.status).toBe("ready")

    // 并发 resetCorruptBatchExtractionDrafts 命中 L680
    let releasePrep!: () => void
    const gate = new Promise<void>((res) => {
      releasePrep = res
    })
    mocks.prepareChapterIngest.mockImplementationOnce(async (_p: string, path: string, ch: number) => {
      await gate
      return {
        snapshot: { chapter: ch, chapterNumber: ch },
        source: { readPath: path, chapterNumber: ch, bodySha256: "a".repeat(64), contentSha256: "b".repeat(64) },
      }
    })
    const running = runBatchMemoryExtraction({ projectPath: "/proj-cov-lock", chapters: [1] })
    await waitFor(() => expect(mocks.prepareChapterIngest).toHaveBeenCalled())
    await expect(resetCorruptBatchExtractionDrafts("/proj-other", "fp-1")).rejects.toThrow(
      "already in progress",
    )
    releasePrep()
    await running
  })

  it("covers checkpoint persistence failures (initial, idle, running, final) and catch/abort loops", async () => {
    // 1) 初始 checkpoint 失败：ledger 为空 -> L820-821, L873#1, L880, L882#1, L890-892
    mocks.writeFilesAtomic.mockRejectedValueOnce(new Error("disk full init"))
    await expect(
      runBatchMemoryExtraction({ projectPath: "/proj-cov-cp-init", chapters: [1] }),
    ).rejects.toThrow("Could not save batch extraction drafts: disk full init")
    expect(mocks.finishTask).toHaveBeenLastCalledWith(
      "task-1",
      "error",
      expect.objectContaining({ message: expect.stringContaining("disk full init") }),
    )

    // 2) 初始 checkpoint 成功 (status=idle)，第 1 章 checkpoint 失败 -> L882 idle 分支
    const origImpl = mocks.writeFilesAtomic.getMockImplementation()!
    let callsIdle = 0
    mocks.writeFilesAtomic.mockImplementation(async (files, expected) => {
      callsIdle += 1
      if (callsIdle === 2) throw new Error("fail after idle")
      return origImpl(files, expected)
    })
    await expect(
      runBatchMemoryExtraction({ projectPath: "/proj-cov-cp-idle", chapters: [1, 2] }),
    ).rejects.toThrow("fail after idle")
    expect(getBatchExtractQueue("/proj-cov-cp-idle")?.status).toBe("cancelled")

    // 3) 初始 + ch1 checkpoint 成功 (status=running)，ch2 checkpoint 失败 -> L882 running 分支
    let callsRunning = 0
    mocks.writeFilesAtomic.mockImplementation(async (files, expected) => {
      callsRunning += 1
      if (callsRunning === 3) throw new Error("fail while running")
      return origImpl(files, expected)
    })
    await expect(
      runBatchMemoryExtraction({ projectPath: "/proj-cov-cp-running", chapters: [1, 2] }),
    ).rejects.toThrow("fail while running")
    expect(getBatchExtractQueue("/proj-cov-cp-running")?.status).toBe("cancelled")

    // 4) 循环内 checkpoint 全部成功，finally 收尾 checkpoint 失败 -> L877
    let callsFinal = 0
    mocks.writeFilesAtomic.mockImplementation(async (files, expected) => {
      callsFinal += 1
      if (callsFinal === 3) throw new Error("fail at final")
      return origImpl(files, expected)
    })
    await expect(
      runBatchMemoryExtraction({ projectPath: "/proj-cov-cp-final", chapters: [1] }),
    ).rejects.toThrow("fail at final")

    // 恢复正常写入
    mocks.writeFilesAtomic.mockImplementation(origImpl)

    // 5) onProgress 在 ch2 开始时抛错（ch1 已 ready，ch3 仍 pending）-> L867 非 pending 分支
    let progressCount = 0
    const resNonPending = await runBatchMemoryExtraction({
      projectPath: "/proj-cov-observer-err",
      chapters: [1, 2, 3],
      onProgress: () => {
        progressCount += 1
        if (progressCount === 3) throw new Error("observer boom")
      },
    })
    expect(resNonPending.drafts.find((d) => d.chapter === 1)?.status).toBe("ready")
    expect(resNonPending.drafts.find((d) => d.chapter === 3)?.status).toBe("failed")

    // 6) onProgress 先 abort 再抛错 -> L865 aborted 分支（仅首轮抛错，避免 L907 收尾回调二次抛错）
    const externalAbort = new AbortController()
    let abortProgressCalls = 0
    const resAbortErr = await runBatchMemoryExtraction({
      projectPath: "/proj-cov-observer-abort",
      chapters: [1, 2],
      signal: externalAbort.signal,
      onProgress: () => {
        abortProgressCalls += 1
        if (abortProgressCalls === 1) {
          externalAbort.abort()
          throw new Error("observer after abort")
        }
      },
    })
    expect(resAbortErr.cancelled).toBe(true)
  })

  it("covers acceptBatchExtractionDrafts missing source/snapshot, empty failReason, receipt spreads, and pre-reservation persist failure", async () => {
    // 1) 缺 source/snapshot -> L951 ?? "" 与 L957 throw（raw 未变时沿用内存账本）
    const projNoSrc = "/proj-cov-no-src"
    await runBatchMemoryExtraction({ projectPath: projNoSrc, chapters: [1] })
    const queueNoSrc = getBatchExtractQueue(projNoSrc)
    expect(queueNoSrc).not.toBeNull()
    if (!queueNoSrc) throw new Error("missing queue")
    delete queueNoSrc.drafts[0].source
    delete queueNoSrc.drafts[0].snapshot
    const noSrcRes = await acceptBatchExtractionDrafts({ projectPath: projNoSrc })
    expect(noSrcRes.failed[0]?.error).toContain("no source binding")

    // 2) ingest.snapshot 为 null 且无 failReason -> L968 ?? "empty_ingest_result"
    const projEmptyIngest = "/proj-cov-empty-ingest"
    await runBatchMemoryExtraction({ projectPath: projEmptyIngest, chapters: [1] })
    mocks.commitPreparedChapterIngest.mockResolvedValueOnce({
      snapshot: null,
    } as unknown as IngestResult)
    const emptyRes = await acceptBatchExtractionDrafts({ projectPath: projEmptyIngest })
    expect(emptyRes.failed[0]?.error).toBe("empty_ingest_result")

    // 3) 失败结果携带 receipt 与 projectionReceipt -> L982 两个 spread 分支
    const projReceipts = "/proj-cov-receipts"
    await runBatchMemoryExtraction({ projectPath: projReceipts, chapters: [1] })
    const receipt = makeReceipt("/p/ch1.md", 1)
    const projectionReceipt = makeProjectionReceipt("/p/ch1.md", 1)
    mocks.commitPreparedChapterIngest.mockResolvedValueOnce({
      snapshot: null,
      failReason: "source_changed",
      receipt,
      projectionReceipt,
    } as unknown as IngestResult)
    const receiptRes = await acceptBatchExtractionDrafts({ projectPath: projReceipts })
    expect(receiptRes.outcomes[0]).toMatchObject({
      status: "failed",
      reason: "source_changed",
      receipt,
      projectionReceipt,
    })

    // 4) pre-reservation 失败 + persistBatchExtractQueue 失败 (reservation 为 undefined -> L990 false)
    const projPreRes = "/proj-cov-pre-res-persist-fail"
    await runBatchMemoryExtraction({ projectPath: projPreRes, chapters: [1] })
    mocks.commitPreparedChapterIngest.mockRejectedValueOnce(new Error("preflight boom"))
    mocks.writeFilesAtomic.mockRejectedValueOnce(new Error("save failed"))
    await expect(acceptBatchExtractionDrafts({ projectPath: projPreRes })).rejects.toThrow(
      "Acceptance outcome could not be saved; check the persisted chapter state: save failed",
    )
  })
})
