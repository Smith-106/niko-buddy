// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChapterDraft, MainControlStep } from "@/lib/novel/control-plane"
import type { AcceptDraftAndIngestResult } from "@/lib/novel/pipeline"

const novelMocks = vi.hoisted(() => ({
  resolveTargetOverride: null as
    | ((projectPath: string, draft: ChapterDraft, selectedFile: string | null) => Promise<string>)
    | null,
  listChapterDraftsOverride: null as ((projectPath: string) => Promise<ChapterDraft[]>) | null,
  recoverInterruptedDraftsOverride: null as ((projectPath: string) => Promise<unknown>) | null,
  beginDraftConfirmationOverride: null as ((...args: unknown[]) => Promise<unknown>) | null,
  cancelDraftConfirmationOverride: null as ((...args: unknown[]) => Promise<unknown>) | null,
  acceptChapterDraftWithLifecycleOverride: null as ((...args: unknown[]) => Promise<unknown>) | null,
}))

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    resolveChapterDraftAdoptionTarget: (
      projectPath: string,
      draft: ChapterDraft,
      selectedFile: string | null,
    ) => {
      if (novelMocks.resolveTargetOverride) {
        return novelMocks.resolveTargetOverride(projectPath, draft, selectedFile)
      }
      return actual.resolveChapterDraftAdoptionTarget(projectPath, draft, selectedFile)
    },
    listChapterDrafts: (projectPath: string) =>
      novelMocks.listChapterDraftsOverride
        ? novelMocks.listChapterDraftsOverride(projectPath)
        : actual.listChapterDrafts(projectPath),
    recoverInterruptedDrafts: (projectPath: string) =>
      novelMocks.recoverInterruptedDraftsOverride
        ? novelMocks.recoverInterruptedDraftsOverride(projectPath)
        : actual.recoverInterruptedDrafts(projectPath),
    beginDraftConfirmation: (...args: unknown[]) =>
      novelMocks.beginDraftConfirmationOverride
        ? novelMocks.beginDraftConfirmationOverride(...args)
        : actual.beginDraftConfirmation(...(args as Parameters<typeof actual.beginDraftConfirmation>)),
    cancelDraftConfirmation: (...args: unknown[]) =>
      novelMocks.cancelDraftConfirmationOverride
        ? novelMocks.cancelDraftConfirmationOverride(...args)
        : actual.cancelDraftConfirmation(...(args as Parameters<typeof actual.cancelDraftConfirmation>)),
    acceptChapterDraftWithLifecycle: (...args: unknown[]) =>
      novelMocks.acceptChapterDraftWithLifecycleOverride
        ? novelMocks.acceptChapterDraftWithLifecycleOverride(...args)
        : actual.acceptChapterDraftWithLifecycle(...(args as Parameters<typeof actual.acceptChapterDraftWithLifecycle>)),
  }
})

vi.mock("@/components/novel/draft-preview-diff-dialog", () => ({
  DraftPreviewDiffDialog: ({
    open,
    onOpenChange,
    mode,
    loading,
    error,
    existingContent,
  }: {
    open: boolean
    onOpenChange: (next: boolean) => void
    mode: "preview" | "diff"
    loading: boolean
    error: string | null
    existingContent: string | null
  }) => (
    <div
      data-testid="mock-draft-dialog"
      data-open={String(open)}
      data-mode={mode}
      data-loading={String(loading)}
      data-error={error ?? ""}
      data-existing={existingContent ?? ""}
    >
      <button type="button" data-testid="mock-dialog-open-true" onClick={() => onOpenChange(true)}>
        reopen
      </button>
      <button type="button" data-testid="mock-dialog-close" onClick={() => onOpenChange(false)}>
        close
      </button>
    </div>
  ),
}))

import { ChapterDraftDock } from "./chapter-draft-dock"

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
  chapterName: "第01章",
  content: "正文内容",
  createdAt: 1700000000000,
  status: "draft",
}

const approvalStep: MainControlStep = {
  callId: "call-1",
  name: "write_chapter",
  params: { chapterNumber: 1 },
  status: "approval_required",
  preview: "写入第1章草稿",
  at: 1,
}

beforeEach(() => {
  novelMocks.resolveTargetOverride = null
  novelMocks.listChapterDraftsOverride = null
  novelMocks.recoverInterruptedDraftsOverride = null
  novelMocks.beginDraftConfirmationOverride = null
  novelMocks.cancelDraftConfirmationOverride = null
  novelMocks.acceptChapterDraftWithLifecycleOverride = null
  vi.clearAllMocks()
})

afterEach(() => {
  cleanup()
  novelMocks.resolveTargetOverride = null
  novelMocks.listChapterDraftsOverride = null
  novelMocks.recoverInterruptedDraftsOverride = null
  novelMocks.beginDraftConfirmationOverride = null
  novelMocks.cancelDraftConfirmationOverride = null
  novelMocks.acceptChapterDraftWithLifecycleOverride = null
})

describe("ChapterDraftDock coverage", () => {
  it("omits timestamp for non-positive or overflow createdAt and closes open preview dialog on project switch", async () => {
    const zeroTs: ChapterDraft = { ...baseDraft, id: "d-zero", createdAt: 0 }
    const overflowTs: ChapterDraft = { ...baseDraft, id: "d-huge", createdAt: 1e20 }

    const { rerender } = render(
      <ChapterDraftDock
        projectPath="C:/book-a"
        selectedFile="C:/book-a/正文/第01章.md"
        listDrafts={async () => [zeroTs, overflowTs]}
      />,
    )

    await screen.findByTestId("chapter-draft-d-zero")
    expect(screen.queryByTestId("chapter-draft-time-d-zero")).toBeNull()
    expect(screen.queryByTestId("chapter-draft-time-d-huge")).toBeNull()

    // Open preview dialog then switch projectPath -> closes dialog in projectPath effect
    fireEvent.click(screen.getByTestId("chapter-draft-preview-d-zero"))
    expect(screen.getByTestId("mock-draft-dialog").getAttribute("data-open")).toBe("true")

    // Trigger onOpenChange(true) branch on DraftPreviewDiffDialog
    fireEvent.click(screen.getByTestId("mock-dialog-open-true"))
    expect(screen.getByTestId("mock-draft-dialog").getAttribute("data-open")).toBe("true")

    rerender(
      <ChapterDraftDock
        projectPath="C:/book-b"
        selectedFile={null}
        listDrafts={async () => []}
      />,
    )
    expect(screen.getByTestId("mock-draft-dialog").getAttribute("data-open")).toBe("false")
  })

  it("ignores stale listDrafts resolve and reject after unmount", async () => {
    const resDef = deferred<ChapterDraft[]>()
    const r1 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={() => resDef.promise}
      />,
    )
    r1.unmount()
    await act(async () => {
      resDef.resolve([baseDraft])
      await Promise.resolve()
    })

    const rejDef = deferred<ChapterDraft[]>()
    const r2 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={() => rejDef.promise}
      />,
    )
    r2.unmount()
    await act(async () => {
      rejDef.reject(new Error("late list err"))
      await Promise.resolve()
    })
    expect(screen.queryByTestId("chapter-draft-dock")).toBeNull()
  })

  it("handles adoptAndIngest without numeric chapterNumber, warning tone for memory_pending/not_final, and stale acceptDraft", async () => {
    const prologue: ChapterDraft = { ...baseDraft, id: "d-pro", chapterName: "楔子" }
    const adoptAndIngest = vi.fn(
      async (): Promise<AcceptDraftAndIngestResult> => ({
        formalChapterPath: "C:/book/正文/楔子.md",
        ingest: "failed",
        failReason: "memory_pending",
      }),
    )

    const r1 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/楔子.md"
        listDrafts={async () => [prologue]}
        adoptAndIngest={adoptAndIngest}
        pathExists={async () => false}
      />,
    )

    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d-pro"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))

    const note = await screen.findByTestId("chapter-draft-note")
    expect(note.getAttribute("data-tone")).toBe("warning")
    expect(adoptAndIngest).toHaveBeenCalledWith(
      expect.not.objectContaining({ chapterNumber: expect.anything() }),
    )
    r1.unmount()

    // acceptDraft resolves after unmount -> stale guard ignores state updates
    const acceptDef = deferred<{ formalChapterPath: string }>()
    const onAdopted = vi.fn()
    const r2 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [baseDraft]}
        acceptDraft={() => acceptDef.promise as ReturnType<NonNullable<Parameters<typeof ChapterDraftDock>[0]["acceptDraft"]>>}
        pathExists={async () => false}
        onAdopted={onAdopted}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    r2.unmount()
    await act(async () => {
      acceptDef.resolve({ formalChapterPath: "C:/book/正文/第01章.md" })
      await Promise.resolve()
    })
    expect(onAdopted).not.toHaveBeenCalled()
  })

  it("handles askAdoptDraftAction non-Error reject and stale resolve/reject/pathExists", async () => {
    // Non-Error rejection -> fallback note
    novelMocks.resolveTargetOverride = async () => {
      throw "plain-target-err"
    }
    const r1 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [baseDraft]}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain(
      "不能确定正式章位置",
    )
    r1.unmount()

    // Stale reject after unmount
    const rejDef = deferred<string>()
    novelMocks.resolveTargetOverride = () => rejDef.promise
    const r2 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [baseDraft]}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    r2.unmount()
    await act(async () => {
      rejDef.reject(new Error("late resolve err"))
      await Promise.resolve()
    })

    // Stale resolve after unmount
    const resDef = deferred<string>()
    novelMocks.resolveTargetOverride = () => resDef.promise
    const r3 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [baseDraft]}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    r3.unmount()
    await act(async () => {
      resDef.resolve("C:/book/正文/第01章.md")
      await Promise.resolve()
    })

    // Stale pathExists after unmount
    novelMocks.resolveTargetOverride = async () => "C:/book/正文/第01章.md"
    const existsDef = deferred<boolean>()
    const r4 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [baseDraft]}
        pathExists={() => existsDef.promise}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    await act(async () => { await Promise.resolve() })
    r4.unmount()
    await act(async () => {
      existsDef.resolve(true)
      await Promise.resolve()
    })
  })

  it("handles overwrite diff for unoccupied target, readTargetFile errors, stale resolve, stale close reject, and stale unmount reject", async () => {
    // 1) Unoccupied target returns early without calling readTargetFile
    const readTargetFile = vi.fn(async () => "old")
    const r1 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [baseDraft]}
        pathExists={async () => false}
        readTargetFile={readTargetFile}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-diff"))
    expect(screen.getByTestId("mock-draft-dialog").getAttribute("data-open")).toBe("true")
    expect(screen.getByTestId("mock-draft-dialog").getAttribute("data-loading")).toBe("false")
    expect(readTargetFile).not.toHaveBeenCalled()
    r1.unmount()

    // 2) Occupied target: error while open, stale reject after closing dialog, stale resolve after closing dialog
    const r2 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        listDrafts={async () => [baseDraft]}
        pathExists={async () => true}
        readTargetFile={readTargetFile}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d1"))
    await screen.findByTestId("chapter-draft-confirm")

    readTargetFile.mockRejectedValueOnce(new Error("read failed"))
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-diff"))
    await waitFor(() => {
      expect(screen.getByTestId("mock-draft-dialog").getAttribute("data-error")).toContain(
        "read failed",
      )
    })

    // Close dialog while pending -> invalidates diff guard (mounted true, isCurrent false) on reject
    const staleRej = deferred<string>()
    readTargetFile.mockReturnValueOnce(staleRej.promise)
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-diff"))
    fireEvent.click(screen.getByTestId("mock-dialog-close"))
    await act(async () => {
      staleRej.reject(new Error("closed before reject"))
      await Promise.resolve()
    })

    // Close dialog while pending -> stale resolve
    const staleRes = deferred<string>()
    readTargetFile.mockReturnValueOnce(staleRes.promise)
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-diff"))
    fireEvent.click(screen.getByTestId("mock-dialog-close"))
    await act(async () => {
      staleRes.resolve("late content")
      await Promise.resolve()
    })

    // Unmount while pending -> mountedRef false on reject
    const unmountRej = deferred<string>()
    readTargetFile.mockReturnValueOnce(unmountRej.promise)
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-diff"))
    r2.unmount()
    await act(async () => {
      unmountRej.reject(new Error("unmounted before reject"))
      await Promise.resolve()
    })
  })

  it("handles discardDraft failure and stale resolve/reject after unmount", async () => {
    const partialDraft: ChapterDraft = { ...baseDraft, id: "d-part", partial: true }
    const discardDraft = vi.fn()

    // Error while mounted
    discardDraft.mockRejectedValueOnce(new Error("cannot discard"))
    const r1 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [partialDraft]}
        discardDraft={discardDraft}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-discard-d-part"))
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("cannot discard")

    // Stale resolve on unmount
    const resDef = deferred<void>()
    discardDraft.mockReturnValueOnce(resDef.promise)
    fireEvent.click(screen.getByTestId("chapter-draft-discard-d-part"))
    r1.unmount()
    await act(async () => {
      resDef.resolve(undefined)
      await Promise.resolve()
    })

    // Stale reject on unmount
    const rejDef = deferred<void>()
    discardDraft.mockReturnValueOnce(rejDef.promise)
    const r2 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [partialDraft]}
        discardDraft={discardDraft}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-discard-d-part"))
    r2.unmount()
    await act(async () => {
      rejDef.reject(new Error("late discard err"))
      await Promise.resolve()
    })
  })

  it("covers inline generate, inline gate, and pending approval warning/error/void/missing-handler/stale branches", async () => {
    const partialDraft: ChapterDraft = { ...baseDraft, id: "d-gate", partial: true }
    const onGenerateDraft = vi.fn()
    const onRunInlineGenerate = vi.fn()
    const onRunInlineGateReview = vi.fn()

    // 1) Inline generate: warning result, error throw, workspace shortcut button, and stale reject
    const r1 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [partialDraft]}
        onGenerateDraft={onGenerateDraft}
        onRunInlineGenerate={onRunInlineGenerate}
        onRunInlineGateReview={onRunInlineGateReview}
      />,
    )
    await screen.findByTestId("chapter-draft-d-gate")

    fireEvent.click(screen.getByTestId("chapter-draft-open-workspace-generate"))
    expect(onGenerateDraft).toHaveBeenCalledTimes(1)

    onRunInlineGenerate.mockResolvedValueOnce({ ok: false, message: "需检查模型" })
    fireEvent.click(screen.getByTestId("chapter-draft-inline-generate-btn"))
    const fb1 = await screen.findByTestId("chapter-draft-inline-feedback")
    expect(fb1.getAttribute("data-tone")).toBe("warning")
    expect(fb1.textContent).toBe("需检查模型")

    onRunInlineGenerate.mockRejectedValueOnce(new Error("gen boom"))
    fireEvent.click(screen.getByTestId("chapter-draft-inline-generate-btn"))
    await waitFor(() => {
      const fb = screen.getByTestId("chapter-draft-inline-feedback")
      expect(fb.getAttribute("data-tone")).toBe("error")
      expect(fb.textContent).toContain("gen boom")
    })

    // Inline gate: manual_review -> warning tone, error throw -> error tone
    onRunInlineGateReview.mockResolvedValueOnce({
      passed: false,
      status: "manual_review",
      summary: "待人工复核",
    })
    fireEvent.click(screen.getByTestId("chapter-draft-inline-gate-d-gate"))
    await waitFor(() => {
      const fb = screen.getByTestId("chapter-draft-inline-feedback")
      expect(fb.getAttribute("data-tone")).toBe("warning")
      expect(fb.textContent).toBe("待人工复核")
    })

    onRunInlineGateReview.mockRejectedValueOnce(new Error("gate boom"))
    fireEvent.click(screen.getByTestId("chapter-draft-inline-gate-d-gate"))
    await waitFor(() => {
      const fb = screen.getByTestId("chapter-draft-inline-feedback")
      expect(fb.getAttribute("data-tone")).toBe("error")
      expect(fb.textContent).toContain("gate boom")
    })

    // Stale inline generate reject + stale inline gate resolve on unmount
    const genDef = deferred<{ ok: boolean; message: string }>()
    const gateDef = deferred<{ passed: boolean; status: "passed"; summary: string }>()
    onRunInlineGenerate.mockReturnValueOnce(genDef.promise)
    onRunInlineGateReview.mockReturnValueOnce(gateDef.promise)
    fireEvent.click(screen.getByTestId("chapter-draft-inline-generate-btn"))
    fireEvent.click(screen.getByTestId("chapter-draft-inline-gate-d-gate"))
    r1.unmount()
    await act(async () => {
      genDef.reject(new Error("late gen err"))
      gateDef.resolve({ passed: true, status: "passed", summary: "ok" })
      await Promise.resolve()
    })

    // Stale inline gate reject on unmount
    const gateRejDef = deferred<{ passed: boolean; status: "passed"; summary: string }>()
    onRunInlineGateReview.mockReturnValueOnce(gateRejDef.promise)
    const rGate = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => [partialDraft]}
        onRunInlineGateReview={onRunInlineGateReview}
      />,
    )
    fireEvent.click(await screen.findByTestId("chapter-draft-inline-gate-d-gate"))
    rGate.unmount()
    await act(async () => {
      gateRejDef.reject(new Error("late gate err"))
      await Promise.resolve()
    })

    // 2) Pending approvals without handlers -> early return guards
    const rNoHandlers = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => []}
        pendingApprovals={[approvalStep]}
      />,
    )
    fireEvent.click(screen.getByTestId("pending-approval-confirm-call-1"))
    fireEvent.click(screen.getByTestId("pending-approval-reject-call-1"))
    expect(screen.queryByTestId("chapter-draft-inline-feedback")).toBeNull()
    rNoHandlers.unmount()

    // 3) Pending approvals with handlers: void, ok:false+message, ok:true without message, error, stale reject/resolve
    const onApprove = vi.fn()
    const onReject = vi.fn()
    const rApp = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => []}
        pendingApprovals={[approvalStep]}
        onApprovePendingWrite={onApprove}
        onRejectPendingWrite={onReject}
      />,
    )

    onApprove.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByTestId("pending-approval-confirm-call-1"))
    await waitFor(() => {
      expect(onApprove).toHaveBeenCalledTimes(1)
      expect((screen.getByTestId("pending-approval-confirm-call-1") as HTMLButtonElement).disabled).toBe(false)
    })
    expect(screen.queryByTestId("chapter-draft-inline-feedback")).toBeNull()

    onApprove.mockResolvedValueOnce({ ok: true })
    fireEvent.click(screen.getByTestId("pending-approval-confirm-call-1"))
    await waitFor(() => {
      expect(onApprove).toHaveBeenCalledTimes(2)
      expect((screen.getByTestId("pending-approval-confirm-call-1") as HTMLButtonElement).disabled).toBe(false)
    })
    expect(screen.queryByTestId("chapter-draft-inline-feedback")).toBeNull()

    onApprove.mockResolvedValueOnce({ ok: false, message: "拒绝写入" })
    fireEvent.click(screen.getByTestId("pending-approval-confirm-call-1"))
    await waitFor(() => {
      const fb = screen.getByTestId("chapter-draft-inline-feedback")
      expect(fb.getAttribute("data-tone")).toBe("warning")
      expect(fb.textContent).toBe("拒绝写入")
      expect((screen.getByTestId("pending-approval-confirm-call-1") as HTMLButtonElement).disabled).toBe(false)
    })

    onApprove.mockRejectedValueOnce(new Error("approve boom"))
    fireEvent.click(screen.getByTestId("pending-approval-confirm-call-1"))
    await waitFor(() => {
      const fb = screen.getByTestId("chapter-draft-inline-feedback")
      expect(fb.getAttribute("data-tone")).toBe("error")
      expect(fb.textContent).toContain("approve boom")
      expect((screen.getByTestId("pending-approval-confirm-call-1") as HTMLButtonElement).disabled).toBe(false)
    })

    // Reject handler: undefined (no message) & throw error
    onReject.mockResolvedValueOnce(undefined)
    fireEvent.click(screen.getByTestId("pending-approval-reject-call-1"))
    await waitFor(() => {
      expect(onReject).toHaveBeenCalledTimes(1)
      expect((screen.getByTestId("pending-approval-reject-call-1") as HTMLButtonElement).disabled).toBe(false)
    })

    onReject.mockRejectedValueOnce(new Error("reject boom"))
    fireEvent.click(screen.getByTestId("pending-approval-reject-call-1"))
    await waitFor(() => {
      expect(screen.getByTestId("chapter-draft-inline-feedback").textContent).toContain(
        "reject boom",
      )
      expect((screen.getByTestId("pending-approval-reject-call-1") as HTMLButtonElement).disabled).toBe(false)
    })

    // Stale approve reject on unmount
    const appDef = deferred<{ ok: boolean }>()
    onApprove.mockReturnValueOnce(appDef.promise)
    fireEvent.click(screen.getByTestId("pending-approval-confirm-call-1"))
    rApp.unmount()
    await act(async () => {
      appDef.reject(new Error("late approve err"))
      await Promise.resolve()
    })

    // Stale reject resolve on unmount
    const rejResDef = deferred<{ ok: boolean; message?: string }>()
    onReject.mockReturnValueOnce(rejResDef.promise)
    const rRej1 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => []}
        pendingApprovals={[approvalStep]}
        onRejectPendingWrite={onReject}
      />,
    )
    fireEvent.click(screen.getByTestId("pending-approval-reject-call-1"))
    rRej1.unmount()
    await act(async () => {
      rejResDef.resolve({ ok: true, message: "late" })
      await Promise.resolve()
    })

    // Stale reject error on unmount
    const rejErrDef = deferred<{ ok: boolean }>()
    onReject.mockReturnValueOnce(rejErrDef.promise)
    const rRej2 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile={null}
        listDrafts={async () => []}
        pendingApprovals={[approvalStep]}
        onRejectPendingWrite={onReject}
      />,
    )
    fireEvent.click(screen.getByTestId("pending-approval-reject-call-1"))
    rRej2.unmount()
    await act(async () => {
      rejErrDef.reject(new Error("late reject err"))
      await Promise.resolve()
    })
  })

  it("Wave 8D-5B: recovers interrupted confirming drafts via default listChapterDrafts and fails closed when beginDraftConfirmation fails", async () => {
    const confirmingDraft: ChapterDraft = { ...baseDraft, id: "d-int", status: "confirming" }
    let listCalls = 0
    novelMocks.listChapterDraftsOverride = async () => {
      listCalls += 1
      return listCalls === 1 ? [confirmingDraft] : [{ ...confirmingDraft, status: "draft" }]
    }
    novelMocks.recoverInterruptedDraftsOverride = vi.fn().mockResolvedValueOnce(undefined)
    novelMocks.beginDraftConfirmationOverride = vi.fn()
      .mockRejectedValueOnce(new Error("begin warn"))
      .mockResolvedValueOnce(undefined)
    novelMocks.cancelDraftConfirmationOverride = vi.fn().mockRejectedValueOnce(new Error("cancel warn"))
    novelMocks.acceptChapterDraftWithLifecycleOverride = vi.fn().mockRejectedValueOnce(new Error("adopt fail"))

    const r1 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        pathExists={async () => false}
      />,
    )
    // 第一次点击：beginDraftConfirmation 失败时必须 fail-closed（展示错误、绝不弹出确认面板）
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d-int"))
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("无法持久化草稿确认态")
    expect(screen.queryByTestId("chapter-draft-confirm-accept")).toBeNull()

    // 第二次点击：beginDraftConfirmation 成功后进入确认态，再验证采纳失败提示
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d-int"))
    fireEvent.click(await screen.findByTestId("chapter-draft-confirm-accept"))
    expect((await screen.findByTestId("chapter-draft-note")).textContent).toContain("adopt fail")
    r1.unmount()

    // recoverInterruptedDrafts failure falls back to original listed rows
    novelMocks.listChapterDraftsOverride = async () => [confirmingDraft]
    novelMocks.recoverInterruptedDraftsOverride = vi.fn().mockRejectedValueOnce(new Error("recover err"))
    const r2 = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        pathExists={async () => false}
      />,
    )
    expect(await screen.findByTestId("chapter-draft-d-int")).toBeTruthy()
    r2.unmount()
  })

  it("handles confirm panel Escape/Enter keys, switching pending draft in persistLifecycle mode, and cancel button", async () => {
    const dA: ChapterDraft = { ...baseDraft, id: "d-a", chapterName: "第01章" }
    const dB: ChapterDraft = { ...baseDraft, id: "d-b", chapterName: "第02章" }
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    novelMocks.listChapterDraftsOverride = async () => [dA, dB]
    novelMocks.recoverInterruptedDraftsOverride = vi.fn().mockResolvedValue(undefined)
    novelMocks.beginDraftConfirmationOverride = vi.fn().mockResolvedValue(undefined)
    const cancelSpy = vi.fn()
      .mockRejectedValueOnce(new Error("cancel prev warn"))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
    novelMocks.cancelDraftConfirmationOverride = cancelSpy

    const r = render(
      <ChapterDraftDock
        projectPath="C:/book"
        selectedFile="C:/book/正文/第01章.md"
        pathExists={async () => false}
      />,
    )
    // 1) 点击 dA 进入确认态，非 Escape 键不关闭，Escape 键触发取消
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d-a"))
    await screen.findByTestId("chapter-draft-confirm")
    fireEvent.keyDown(window, { key: "Enter" })
    expect(screen.getByTestId("chapter-draft-confirm")).toBeTruthy()
    fireEvent.keyDown(window, { key: "Escape" })
    await waitFor(() => expect(screen.queryByTestId("chapter-draft-confirm")).toBeNull())

    // 2) 再次点击 dA 进入确认态，再切换到 dB（触发 cancelDraftConfirmation for previous draft 失败分支）
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d-a"))
    await waitFor(() => {
      expect(screen.getByTestId("chapter-draft-confirm").textContent).toContain("第01章")
    })
    fireEvent.click(await screen.findByTestId("chapter-draft-adopt-d-b"))
    await waitFor(() => {
      expect(screen.getByTestId("chapter-draft-confirm").textContent).toContain("第02章")
    })

    // 3) 点击取消按钮（触发 persistLifecycle 清理）
    fireEvent.click(screen.getByTestId("chapter-draft-confirm-cancel"))
    await waitFor(() => expect(screen.queryByTestId("chapter-draft-confirm")).toBeNull())
    expect(cancelSpy).toHaveBeenCalled()
    r.unmount()
    warnSpy.mockRestore()
  })
})
