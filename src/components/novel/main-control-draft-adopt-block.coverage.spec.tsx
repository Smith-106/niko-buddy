/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChapterDraft, DraftGateStatus } from "@/lib/novel/control-plane"

const adoptMocks = vi.hoisted(() => ({
  fileExists: vi.fn<() => Promise<boolean>>(async () => false),
  readFile: vi.fn<() => Promise<string>>(async () => "old content"),
  listChapterDrafts: vi.fn<() => Promise<ChapterDraft[]>>(async () => []),
  adoptMainControlDraft: vi.fn(),
  discardChapterDraft: vi.fn<() => Promise<void>>(async () => {}),
  resolveChapterDraftAdoptionTarget: vi.fn<() => Promise<string>>(async () => "/proj/wiki/chapters/ch1.md"),
  getDraftGateStatus: vi.fn<(draft: ChapterDraft) => DraftGateStatus>(() => "passed"),
  draftNeedsGateReview: vi.fn<(draft: ChapterDraft) => boolean>(() => false),
  beginAdoption: vi.fn(),
  runAdoption: vi.fn(async (_lease: unknown, fn: () => Promise<unknown>) => fn()),
  releaseAdoption: vi.fn(),
  releaseOwnedAdoptions: vi.fn(),
  setSelectedFile: vi.fn(),
  setActiveView: vi.fn(),
  bumpDataVersion: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    fileExists: adoptMocks.fileExists,
    readFile: adoptMocks.readFile,
  }
})

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    listChapterDrafts: adoptMocks.listChapterDrafts,
    discardChapterDraft: adoptMocks.discardChapterDraft,
    resolveChapterDraftAdoptionTarget: adoptMocks.resolveChapterDraftAdoptionTarget,
    getDraftGateStatus: (draft: ChapterDraft) => adoptMocks.getDraftGateStatus(draft),
    draftNeedsGateReview: (draft: ChapterDraft) => adoptMocks.draftNeedsGateReview(draft),
    beginDraftConfirmation: vi.fn(async () => ({})),
    cancelDraftConfirmation: vi.fn(async () => undefined),
  }
})
vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    adoptMainControlDraft: adoptMocks.adoptMainControlDraft,
  }
})
vi.mock("@/lib/novel/pipeline", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/pipeline")>()
  return {
    ...actual,
    buildIngestActivity: vi.fn(() => ({ id: "act-1", kind: "info", message: "ok", at: 1 })),
    formatDraftAdoptNote: vi.fn((_t: unknown, _o: unknown, p: string) => `adopted:${p}`),
  }
})

vi.mock("@/components/layout/preview-panel-helpers", () => ({
  getChapterWriteCoordinator: () => ({
    beginAdoption: adoptMocks.beginAdoption,
    runAdoption: adoptMocks.runAdoption,
    releaseAdoption: adoptMocks.releaseAdoption,
    releaseOwnedAdoptions: adoptMocks.releaseOwnedAdoptions,
  }),
}))

vi.mock("@/components/novel/draft-preview-diff-dialog", () => ({
  DraftPreviewDiffDialog: ({
    open,
    loading,
    error,
    onOpenChange,
  }: {
    open: boolean
    loading: boolean
    error: string | null
    onOpenChange: (next: boolean) => void
  }) => (
    <div
      data-testid="mock-diff-dialog"
      data-open={String(open)}
      data-loading={String(loading)}
      data-error={error ?? ""}
    >
      <button type="button" data-testid="mock-diff-reopen" onClick={() => onOpenChange(true)}>
        reopen
      </button>
      <button type="button" data-testid="mock-diff-close" onClick={() => onOpenChange(false)}>
        close
      </button>
    </div>
  ),
}))

vi.mock("@/components/novel/main-control-training-rules-panel", () => ({
  DraftContinuationTrainingToggle: () => null,
  MainControlTrainingRulesPanel: () => null,
}))

vi.mock("@/components/novel/chapter-draft-ingest-guidance", () => ({
  ChapterDraftIngestGuidance: () => null,
}))

vi.mock("@/stores/wiki-store", () => {
  const state = {
    llmConfig: { provider: "openai", model: "gpt-4o", apiKey: "k" },
    novelConfig: { autoIngestOnSave: false },
    dataVersion: 1,
    bumpDataVersion: adoptMocks.bumpDataVersion,
    setSelectedFile: adoptMocks.setSelectedFile,
    setActiveView: adoptMocks.setActiveView,
  }
  return {
    useWikiStore: (selector: (s: typeof state) => unknown) => selector(state),
  }
})

import { MainControlDraftAdoptBlock } from "./main-control-draft-adopt-block"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const baseDraft: ChapterDraft = {
  id: "d1",
  chapterName: "第1章",
  content: "正文内容",
  createdAt: 1700000000000,
  status: "draft",
}

beforeEach(() => {
  vi.clearAllMocks()
  adoptMocks.fileExists.mockResolvedValue(false)
  adoptMocks.readFile.mockResolvedValue("old content")
  adoptMocks.listChapterDrafts.mockResolvedValue([baseDraft])
  adoptMocks.discardChapterDraft.mockResolvedValue(undefined)
  adoptMocks.resolveChapterDraftAdoptionTarget.mockResolvedValue("/proj/wiki/chapters/ch1.md")
  adoptMocks.getDraftGateStatus.mockReturnValue("passed")
  adoptMocks.draftNeedsGateReview.mockReturnValue(false)
  adoptMocks.beginAdoption.mockReturnValue({
    ok: true,
    lease: { id: "lease-1" },
    admittedTail: Promise.resolve(),
  })
  adoptMocks.adoptMainControlDraft.mockResolvedValue({
    formalChapterPath: "/proj/wiki/chapters/ch1.md",
    ingest: "skipped",
  })
})

afterEach(() => cleanup())

describe("MainControlDraftAdoptBlock branch coverage", () => {
  it("renders invalid/overflow createdAt without time badge, saved status badge, and closes open dialog on project switch", async () => {
    adoptMocks.listChapterDrafts.mockResolvedValueOnce([
      { ...baseDraft, id: "d-zero", createdAt: 0 },
      { ...baseDraft, id: "d-over", createdAt: 1e20, status: "saved" },
    ])
    const { rerender } = render(<MainControlDraftAdoptBlock projectPath="/proj-a" />)

    await screen.findByTestId("main-control-draft-row-d-zero")
    expect(screen.queryByTestId("main-control-draft-time-d-zero")).toBeNull()
    expect(screen.queryByTestId("main-control-draft-time-d-over")).toBeNull()
    expect(screen.getByTestId("main-control-draft-saved-d-over")).toBeTruthy()

    // Open preview, trigger onOpenChange(true) (L605/L606), then switch projectPath (L273)
    fireEvent.click(screen.getByTestId("main-control-draft-preview-d-zero"))
    expect(screen.getByTestId("mock-diff-dialog").getAttribute("data-open")).toBe("true")
    fireEvent.click(screen.getByTestId("mock-diff-reopen"))
    expect(screen.getByTestId("mock-diff-dialog").getAttribute("data-open")).toBe("true")

    adoptMocks.listChapterDrafts.mockResolvedValueOnce([])
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-b" />)
    await waitFor(() =>
      expect(screen.getByTestId("mock-diff-dialog").getAttribute("data-open")).toBe("false"),
    )
  })

  it("drops stale askAdopt results across reject, target resolve, and fileExists resolve", async () => {
    // Reject after project switch (L318)
    const dRej = deferred<string>()
    adoptMocks.resolveChapterDraftAdoptionTarget.mockReturnValueOnce(dRej.promise)
    const { rerender, unmount } = render(<MainControlDraftAdoptBlock projectPath="/proj-1" />)
    await screen.findByTestId("main-control-draft-adopt-d1")
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    adoptMocks.listChapterDrafts.mockResolvedValueOnce([baseDraft])
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-2" />)
    await act(async () => {
      dRej.reject(new Error("late resolve err"))
    })
    expect(screen.queryByTestId("main-control-draft-adopt-note")).toBeNull()

    // Target resolves after project switch (L324)
    const dRes = deferred<string>()
    adoptMocks.resolveChapterDraftAdoptionTarget.mockReturnValueOnce(dRes.promise)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    adoptMocks.listChapterDrafts.mockResolvedValueOnce([baseDraft])
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-3" />)
    await act(async () => {
      dRes.resolve("/proj-3/ch1.md")
    })
    expect(adoptMocks.fileExists).not.toHaveBeenCalled()

    // fileExists resolves after unmount (L329)
    const dExists = deferred<boolean>()
    adoptMocks.resolveChapterDraftAdoptionTarget.mockResolvedValueOnce("/proj-3/ch1.md")
    adoptMocks.fileExists.mockReturnValueOnce(dExists.promise)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    await waitFor(() => expect(adoptMocks.fileExists).toHaveBeenCalledTimes(1))
    unmount()
    await act(async () => {
      dExists.resolve(true)
    })
  })

  it("covers openOverwriteDiff unoccupied, stale resolve, error (current, invalidated, unmounted)", async () => {
    // Unoccupied diff (L351)
    adoptMocks.fileExists.mockResolvedValueOnce(false)
    const { unmount } = render(<MainControlDraftAdoptBlock projectPath="/proj" />)
    await screen.findByTestId("main-control-draft-adopt-d1")
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    await screen.findByTestId("main-control-draft-adopt-confirm")
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-diff"))
    expect(screen.getByTestId("mock-diff-dialog").getAttribute("data-loading")).toBe("false")
    expect(adoptMocks.readFile).not.toHaveBeenCalled()

    // Occupied diff: stale resolve after closing dialog (L374)
    adoptMocks.fileExists.mockResolvedValueOnce(true)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    await waitFor(() => expect(adoptMocks.fileExists).toHaveBeenCalledTimes(2))
    const dReadOk = deferred<string>()
    adoptMocks.readFile.mockReturnValueOnce(dReadOk.promise)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-diff"))
    fireEvent.click(screen.getByTestId("mock-diff-close"))
    await act(async () => {
      dReadOk.resolve("stale text")
    })

    // Occupied diff: reject while current (L381 false)
    adoptMocks.readFile.mockRejectedValueOnce(new Error("read boom"))
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-diff"))
    await waitFor(() =>
      expect(screen.getByTestId("mock-diff-dialog").getAttribute("data-error")).toContain("read boom"),
    )

    // Occupied diff: reject while mounted but invalidated (L381 binary-expr#1)
    const dReadInv = deferred<string>()
    adoptMocks.readFile.mockReturnValueOnce(dReadInv.promise)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-diff"))
    fireEvent.click(screen.getByTestId("mock-diff-close"))
    await act(async () => {
      dReadInv.reject(new Error("late inv err"))
    })
    expect(screen.getByTestId("mock-diff-dialog").getAttribute("data-error")).toBe("")

    // Occupied diff: reject after unmount (L381 binary-expr#0)
    const dReadUnm = deferred<string>()
    adoptMocks.readFile.mockReturnValueOnce(dReadUnm.promise)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-diff"))
    unmount()
    await act(async () => {
      dReadUnm.reject(new Error("late unm err"))
    })
  })

  it("covers edit/discard empty projectPath guards, discard matching pending, discard stale resolve/reject, and confirmAdopt edge guards", async () => {
    // 1. Open pending adopt while gateStatus is passed, then flip to partial and discard matching pending (L411)
    const { rerender } = render(<MainControlDraftAdoptBlock projectPath="/proj-a" />)
    await screen.findByTestId("main-control-draft-adopt-d1")
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    await screen.findByTestId("main-control-draft-adopt-confirm")

    adoptMocks.getDraftGateStatus.mockReturnValue("partial")
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-a" selectedFile="/proj-a/other.md" />)
    fireEvent.click(screen.getByTestId("main-control-draft-discard-d1"))
    await waitFor(() => expect(screen.queryByTestId("main-control-draft-adopt-confirm")).toBeNull())

    // 2. Discard rejects when current (L418 false)
    adoptMocks.discardChapterDraft.mockRejectedValueOnce(new Error("discard err"))
    fireEvent.click(screen.getByTestId("main-control-draft-discard-d1"))
    await screen.findByTestId("main-control-draft-adopt-note")

    // 3. Discard resolves when stale (L410 + L423 false)
    const dDiscOk = deferred<void>()
    adoptMocks.discardChapterDraft.mockReturnValueOnce(dDiscOk.promise)
    fireEvent.click(screen.getByTestId("main-control-draft-discard-d1"))
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-b" />)
    await act(async () => {
      dDiscOk.resolve(undefined)
    })

    // 4. Discard rejects when stale (L418 true + L423 false)
    const dDiscErr = deferred<void>()
    adoptMocks.discardChapterDraft.mockReturnValueOnce(dDiscErr.promise)
    fireEvent.click(screen.getByTestId("main-control-draft-discard-d1"))
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-c" />)
    await act(async () => {
      dDiscErr.reject(new Error("stale disc err"))
    })
    expect(screen.queryByTestId("main-control-draft-adopt-note")).toBeNull()

    // 5. Empty projectPath keeps previously loaded partial draft -> hits L391 & L399
    rerender(<MainControlDraftAdoptBlock projectPath="" />)
    fireEvent.click(screen.getByTestId("main-control-draft-edit-d1"))
    fireEvent.click(screen.getByTestId("main-control-draft-discard-d1"))
    expect(adoptMocks.setSelectedFile).not.toHaveBeenCalled()

    // 6. confirmAdopt: L432 (draftNeedsGateReview becomes true inside click)
    adoptMocks.getDraftGateStatus.mockReturnValue("passed")
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-d" />)
    await screen.findByTestId("main-control-draft-adopt-d1")
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    await screen.findByTestId("main-control-draft-adopt-confirm-accept")
    adoptMocks.draftNeedsGateReview.mockReturnValueOnce(true)
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    expect(adoptMocks.beginAdoption).not.toHaveBeenCalled()

    // 7. confirmAdopt: L451 (stale after admittedTail)
    const dTail = deferred<void>()
    adoptMocks.beginAdoption.mockReturnValueOnce({
      ok: true,
      lease: { id: "lease-stale" },
      admittedTail: dTail.promise,
    })
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    rerender(<MainControlDraftAdoptBlock projectPath="/proj-e" />)
    await act(async () => {
      dTail.resolve(undefined)
    })
    expect(adoptMocks.adoptMainControlDraft).not.toHaveBeenCalled()

    // 8. confirmAdopt: L466 (null lease -> direct runAdopt), L490 (if lease false), L469 (empty formalChapterPath fallback)
    await screen.findByTestId("main-control-draft-adopt-d1")
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-d1"))
    await screen.findByTestId("main-control-draft-adopt-confirm-accept")
    adoptMocks.beginAdoption.mockReturnValueOnce({
      ok: true,
      lease: null,
      admittedTail: Promise.resolve(),
    })
    adoptMocks.adoptMainControlDraft.mockResolvedValueOnce({
      formalChapterPath: "",
      ingest: "skipped",
    })
    fireEvent.click(screen.getByTestId("main-control-draft-adopt-confirm-accept"))
    await waitFor(() =>
      expect(screen.getByTestId("main-control-draft-adopt-note").textContent).toBe(
        "adopted:/proj/wiki/chapters/ch1.md",
      ),
    )
    expect(adoptMocks.releaseAdoption).toHaveBeenCalledTimes(1)
  })
})
