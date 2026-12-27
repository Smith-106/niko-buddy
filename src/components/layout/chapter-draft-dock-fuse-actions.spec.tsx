// @vitest-environment jsdom
// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { ChapterDraft } from "@/lib/novel/control-plane"

const archiveStaleMock = vi.fn()
const grantExtensionMock = vi.fn()
const loadStatusMock = vi.fn(async () => null as Record<string, unknown> | null)

vi.mock("@/lib/novel/chapter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/chapter")>()
  return {
    ...actual,
    archiveStaleChapterDrafts: (...args: unknown[]) => archiveStaleMock(...args),
  }
})

vi.mock("@/lib/novel/control-plane", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/novel/control-plane")>()
  return {
    ...actual,
    grantExternalDraftFuseExtension: (...args: unknown[]) => grantExtensionMock(...args),
    loadNovelSessionStatus: () => loadStatusMock(),
  }
})

import {
  DraftDockFuseExtendButton,
  DraftDockHeaderArchiveButton,
} from "./chapter-draft-dock-fuse-actions"

const t = ((key: string, opts?: Record<string, unknown>) =>
  `${key}${opts ? `:${JSON.stringify(opts)}` : ""}`) as unknown as Parameters<
  typeof DraftDockHeaderArchiveButton
>[0]["t"]

const baseDraft: ChapterDraft = {
  id: "d1",
  chapterName: "第01章",
  content: "正文",
  createdAt: 1,
  status: "draft",
}

afterEach(() => {
  cleanup()
  archiveStaleMock.mockReset()
  grantExtensionMock.mockReset()
  loadStatusMock.mockReset().mockResolvedValue(null)
})

describe("chapter-draft-dock-fuse-actions", () => {
  it("handles DraftDockHeaderArchiveButton hidden, success, empty, and error states", async () => {
    const onDone = vi.fn()
    const { rerender } = render(
      <DraftDockHeaderArchiveButton projectPath="" drafts={[baseDraft, { ...baseDraft, id: "d2" }]} t={t} onDone={onDone} />,
    )
    expect(screen.queryByTestId("chapter-draft-archive-stale")).toBeNull()

    rerender(
      <DraftDockHeaderArchiveButton
        projectPath="C:/book"
        drafts={[baseDraft, { ...baseDraft, id: "d2", status: "saved" }]}
        t={t}
        onDone={onDone}
      />,
    )
    expect(screen.queryByTestId("chapter-draft-archive-stale")).toBeNull()

    const twoDrafts = [baseDraft, { ...baseDraft, id: "d2", createdAt: 2 }]
    archiveStaleMock.mockResolvedValueOnce({ archivedIds: ["d1"] })
    rerender(
      <DraftDockHeaderArchiveButton projectPath="C:/book" drafts={twoDrafts} t={t} onDone={onDone} />,
    )
    fireEvent.click(screen.getByTestId("chapter-draft-archive-stale"))
    await waitFor(() =>
      expect(onDone).toHaveBeenCalledWith(
        "warning",
        'workspace.draftDock.archiveStaleDone:{"count":1}',
        true,
      ),
    )

    archiveStaleMock.mockResolvedValueOnce({ archivedIds: [] })
    fireEvent.click(screen.getByTestId("chapter-draft-archive-stale"))
    await waitFor(() =>
      expect(onDone).toHaveBeenCalledWith("warning", "workspace.draftDock.archiveStaleEmpty", false),
    )

    archiveStaleMock.mockRejectedValueOnce(new Error("fs denied"))
    fireEvent.click(screen.getByTestId("chapter-draft-archive-stale"))
    await waitFor(() =>
      expect(onDone).toHaveBeenCalledWith(
        "error",
        'workspace.draftDock.archiveStaleFailed:{"message":"fs denied"}',
        false,
      ),
    )
  })

  it("handles DraftDockFuseExtendButton hidden, success, and error states", async () => {
    const onDone = vi.fn()
    const { rerender } = render(
      <DraftDockFuseExtendButton projectPath="C:/book" draft={{ ...baseDraft, status: "saved", revisionRound: 6 }} t={t} onDone={onDone} />,
    )
    expect(screen.queryByTestId("chapter-draft-extend-fuse-d1")).toBeNull()

    rerender(
      <DraftDockFuseExtendButton projectPath="C:/book" draft={baseDraft} t={t} onDone={onDone} />,
    )
    expect(screen.queryByTestId("chapter-draft-extend-fuse-d1")).toBeNull()

    rerender(
      <DraftDockFuseExtendButton projectPath="C:/book" draft={{ ...baseDraft, revisionRound: 4 }} t={t} onDone={onDone} />,
    )
    expect(screen.queryByTestId("chapter-draft-extend-fuse-d1")).toBeNull()

    const fuseDraft = { ...baseDraft, revisionRound: 5 }
    grantExtensionMock.mockResolvedValueOnce(undefined)
    rerender(
      <DraftDockFuseExtendButton projectPath="C:/book" draft={fuseDraft} t={t} onDone={onDone} />,
    )
    fireEvent.click(screen.getByTestId("chapter-draft-extend-fuse-d1"))
    await waitFor(() =>
      expect(onDone).toHaveBeenCalledWith(
        "success",
        'workspace.draftDock.extendFuseDone:{"name":"第01章","count":5}',
        true,
      ),
    )

    grantExtensionMock.mockRejectedValueOnce(new Error("lock busy"))
    fireEvent.click(screen.getByTestId("chapter-draft-extend-fuse-d1"))
    await waitFor(() =>
      expect(onDone).toHaveBeenCalledWith(
        "error",
        'workspace.draftDock.extendFuseFailed:{"message":"lock busy"}',
        false,
      ),
    )
  })

  it("guards double clicks and displays busy text while archiving or extending", async () => {
    let resolveArchive!: (v: { archivedIds: string[] }) => void
    let resolveExtend!: () => void
    archiveStaleMock.mockReturnValueOnce(new Promise((r) => { resolveArchive = r }))
    grantExtensionMock.mockReturnValueOnce(new Promise<void>((r) => { resolveExtend = r }))

    const onDone = vi.fn()
    render(
      <div>
        <DraftDockHeaderArchiveButton
          projectPath="C:/book"
          drafts={[baseDraft, { ...baseDraft, id: "d2", createdAt: 2 }]}
          t={t}
          onDone={onDone}
        />
        <DraftDockFuseExtendButton
          projectPath="C:/book"
          draft={{ ...baseDraft, revisionRound: 5 }}
          t={t}
          onDone={onDone}
        />
      </div>,
    )

    const archiveBtn = screen.getByTestId("chapter-draft-archive-stale")
    fireEvent.click(archiveBtn)
    fireEvent.click(archiveBtn)
    expect(archiveBtn.textContent).toBe("workspace.draftDock.archiveStaleBusy")
    await waitFor(() => expect(archiveStaleMock).toHaveBeenCalledTimes(1))
    resolveArchive({ archivedIds: ["d1"] })
    await waitFor(() => expect(archiveStaleMock).toHaveBeenCalledTimes(1))

    const extendBtn = screen.getByTestId("chapter-draft-extend-fuse-d1")
    fireEvent.click(extendBtn)
    fireEvent.click(extendBtn)
    expect(extendBtn.textContent).toBe("workspace.draftDock.extendFuseBusy")
    expect(grantExtensionMock).toHaveBeenCalledTimes(1)
    resolveExtend()
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(2))
  })

  it("merges status.json ready draft IDs before archiving and tolerates loadNovelSessionStatus error", async () => {
    const onDone = vi.fn()
    loadStatusMock.mockResolvedValueOnce({
      draft: { draft_id: "d1", draft_status: "ready" },
      external_draft_states: { d2: { draft_status: "ready" } },
    })
    archiveStaleMock.mockResolvedValueOnce({ archivedIds: [] })
    render(
      <DraftDockHeaderArchiveButton
        projectPath="C:/book"
        drafts={[baseDraft, { ...baseDraft, id: "d2", createdAt: 2 }]}
        t={t}
        onDone={onDone}
      />,
    )
    fireEvent.click(screen.getByTestId("chapter-draft-archive-stale"))
    await waitFor(() => expect(archiveStaleMock).toHaveBeenCalledTimes(1))
    expect(archiveStaleMock).toHaveBeenCalledWith(
      "C:/book",
      expect.objectContaining({
        readyDraftIds: new Set(["d1", "d2"]),
        actor: "ui:draft-dock",
      }),
    )

    loadStatusMock.mockResolvedValueOnce({
      draft: { draft_status: "ready" },
      external_draft_states: { d3: { draft_status: "draft" } },
    })
    archiveStaleMock.mockResolvedValueOnce({ archivedIds: [] })
    fireEvent.click(screen.getByTestId("chapter-draft-archive-stale"))
    await waitFor(() => expect(archiveStaleMock).toHaveBeenCalledTimes(2))

    loadStatusMock.mockRejectedValueOnce(new Error("status boom"))
    archiveStaleMock.mockResolvedValueOnce({ archivedIds: ["d1"] })
    fireEvent.click(screen.getByTestId("chapter-draft-archive-stale"))
    await waitFor(() => expect(archiveStaleMock).toHaveBeenCalledTimes(3))

    cleanup()
    archiveStaleMock.mockResolvedValueOnce({ archivedIds: ["d1"] })
    render(
      <DraftDockHeaderArchiveButton
        projectPath="C:/book"
        drafts={[baseDraft, { ...baseDraft, id: "d2", createdAt: 2 }]}
        readyDraftIds={new Set(["d2"])}
        formalChapterNumbers={new Set([1])}
        t={t}
        onDone={onDone}
      />,
    )
    fireEvent.click(screen.getByTestId("chapter-draft-archive-stale"))
    await waitFor(() =>
      expect(archiveStaleMock).toHaveBeenLastCalledWith(
        "C:/book",
        expect.objectContaining({
          readyDraftIds: new Set(["d2"]),
          formalChapterNumbers: new Set([1]),
          archiveUnreviewedForFormalChapters: true,
        }),
      ),
    )
  })
})
