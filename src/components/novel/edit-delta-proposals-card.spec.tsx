// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import { EditDeltaProposalsCard } from "./edit-delta-proposals-card"
import {
  clearSessionEditDeltaBuffer,
  getPendingEditDeltaCandidates,
  recordSessionEditDelta,
} from "@/lib/user-memory/edit-delta-session-buffer"
import { createDefaultStore, type UserMemoryStore } from "@/lib/user-memory/types"

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: vi.fn(),
    writeFileAtomic: vi.fn(),
  }
})

import { readFile, writeFileAtomic } from "@/commands/fs"

const mockedReadFile = vi.mocked(readFile)
const mockedWriteFileAtomic = vi.mocked(writeFileAtomic)

function seedThreeChapters(projectPath: string) {
  recordSessionEditDelta(projectPath, "ch-01", "他不由得停下，心中不禁一震。", "他停下，心中忍不住一震。")
  recordSessionEditDelta(projectPath, "ch-02", "她不由得回头，心中不禁疑惑。", "她回头，心中忍不住疑惑。")
  recordSessionEditDelta(projectPath, "ch-03", "众人不由得沉默，心中不禁骇然。", "众人沉默，心中忍不住骇然。")
}

describe("EditDeltaProposalsCard (#190.1)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    clearSessionEditDeltaBuffer()
  })

  afterEach(() => {
    cleanup()
    clearSessionEditDeltaBuffer()
  })

  it("renders nothing when no candidate reaches the >= 3 cross-chapter threshold", () => {
    recordSessionEditDelta("/books/demo", "ch-01", "他不由得停下。", "他停下。")
    recordSessionEditDelta("/books/demo", "ch-02", "她不由得回头。", "她回头。")

    const { container } = render(<EditDeltaProposalsCard projectPath="/books/demo" />)
    expect(container).toBeEmptyDOMElement()
    expect(mockedWriteFileAtomic).not.toHaveBeenCalled()
  })

  it("displays >= 3 chapter evidence candidates and removes dismissed candidate without writing to disk", () => {
    seedThreeChapters("/books/demo")

    render(<EditDeltaProposalsCard projectPath="/books/demo" />)
    expect(screen.getByTestId("edit-delta-proposals-card")).toBeInTheDocument()
    expect(screen.getByTestId("edit-delta-item-del:不由得")).toBeInTheDocument()
    expect(screen.getByTestId("edit-delta-item-rep:不禁->忍不住")).toBeInTheDocument()

    // 仅展示，未自动写盘
    expect(mockedWriteFileAtomic).not.toHaveBeenCalled()

    // 点击忽略后移出列表且仍不写盘
    fireEvent.click(screen.getByTestId("edit-delta-dismiss-del:不由得"))
    expect(screen.queryByTestId("edit-delta-item-del:不由得")).toBeNull()
    expect(screen.getByTestId("edit-delta-item-rep:不禁->忍不住")).toBeInTheDocument()
    expect(mockedWriteFileAtomic).not.toHaveBeenCalled()
  })

  it("explicitly accepts a candidate via strict RMW and notifies onAccepted callback", async () => {
    seedThreeChapters("/books/demo")
    mockedReadFile.mockResolvedValueOnce(JSON.stringify(createDefaultStore()))
    mockedWriteFileAtomic.mockResolvedValueOnce(undefined)
    const onAccepted = vi.fn()

    render(<EditDeltaProposalsCard projectPath="/books/demo" onAccepted={onAccepted} />)
    fireEvent.click(screen.getByTestId("edit-delta-accept-del:不由得"))

    await waitFor(() => {
      expect(screen.getByTestId("edit-delta-accepted-banner")).toBeInTheDocument()
    })

    expect(mockedReadFile).toHaveBeenCalledWith("/books/demo/.novel/user-memory.json")
    expect(mockedWriteFileAtomic).toHaveBeenCalledTimes(1)
    const written = JSON.parse(mockedWriteFileAtomic.mock.calls[0][1]) as UserMemoryStore
    expect(written.preferences).toHaveLength(1)
    expect(written.preferences[0].key).toBe("avoid_words:edit_delta:不由得")
    expect(written.preferences[0].value).toBe("不由得")
    expect(onAccepted).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId("edit-delta-item-del:不由得")).toBeNull()
  })

  it("shows fail-loud error banner and preserves candidate without overwriting when user-memory.json is corrupt", async () => {
    seedThreeChapters("/books/corrupt")
    mockedReadFile.mockResolvedValueOnce("{corrupt-json")
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})

    try {
      render(<EditDeltaProposalsCard projectPath="/books/corrupt" />)
      fireEvent.click(screen.getByTestId("edit-delta-accept-del:不由得"))

      await waitFor(() => {
        expect(screen.getByTestId("edit-delta-error-banner")).toBeInTheDocument()
      })

      expect(screen.getByTestId("edit-delta-error-banner").textContent).toContain("Corrupt user-memory JSON")
      expect(mockedWriteFileAtomic).not.toHaveBeenCalled()
      // 失败时保留候选，不静默丢失
      expect(screen.getByTestId("edit-delta-item-del:不由得")).toBeInTheDocument()
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
    }
  })

  it("clears previous project buffer when switching projectPath", () => {
    seedThreeChapters("/books/book-a")
    const { rerender } = render(<EditDeltaProposalsCard projectPath="/books/book-a" />)
    expect(screen.getByTestId("edit-delta-item-del:不由得")).toBeInTheDocument()

    rerender(<EditDeltaProposalsCard projectPath="/books/book-b" />)
    expect(screen.queryByTestId("edit-delta-proposals-card")).toBeNull()
    expect(getPendingEditDeltaCandidates("/books/book-a")).toEqual([])
  })

  it("disables all candidate accept and dismiss buttons while one candidate is being saved", async () => {
    for (const ch of ["ch-01", "ch-02", "ch-03"]) {
      recordSessionEditDelta(
        "/books/multi",
        ch,
        "他不由得抬头，不禁微微一怔。",
        "他抬头，微微一怔。",
      )
    }

    let releaseRead: ((value: string) => void) | undefined
    mockedReadFile.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          releaseRead = resolve
        }),
    )
    mockedWriteFileAtomic.mockResolvedValueOnce(undefined)

    render(<EditDeltaProposalsCard projectPath="/books/multi" />)
    const acceptFirst = screen.getByTestId("edit-delta-accept-del:不由得") as HTMLButtonElement
    const acceptSecond = screen.getByTestId("edit-delta-accept-del:不禁") as HTMLButtonElement
    const dismissSecond = screen.getByTestId("edit-delta-dismiss-del:不禁") as HTMLButtonElement

    fireEvent.click(acceptFirst)
    expect(acceptFirst.disabled).toBe(true)
    expect(acceptSecond.disabled).toBe(true)
    expect(dismissSecond.disabled).toBe(true)

    await waitFor(() => {
      expect(releaseRead).toBeDefined()
    })
    releaseRead?.(JSON.stringify(createDefaultStore()))
    await waitFor(() => {
      expect(screen.getByTestId("edit-delta-accepted-banner")).toBeInTheDocument()
    })
  })
})
