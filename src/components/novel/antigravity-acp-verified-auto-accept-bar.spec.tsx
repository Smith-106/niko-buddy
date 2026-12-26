// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AntigravityAcpVerifiedAutoAcceptBar } from "./antigravity-acp-verified-auto-accept-bar"

const persistMock = vi.fn()
vi.mock("@/lib/novel/control-plane", () => ({
  persistNovelConfigPatch: (...args: unknown[]) => persistMock(...args),
}))

const setNovelConfigMock = vi.fn()
vi.mock("@/stores/wiki-store", () => ({
  useWikiStore: (selector: (s: unknown) => unknown) =>
    selector({
      project: { id: "p-1", path: "C:/books/demo" },
      novelConfig: { autoIngestOnSave: false, verifiedAutoAcceptEnabled: false },
      setNovelConfig: setNovelConfigMock,
    }),
}))

describe("AntigravityAcpVerifiedAutoAcceptBar", () => {
  afterEach(() => cleanup())

  beforeEach(() => {
    persistMock.mockReset()
    setNovelConfigMock.mockReset()
  })

  it("persists verifiedAutoAcceptEnabled patch and surfaces error on rollback", async () => {
    persistMock.mockResolvedValueOnce({ next: { verifiedAutoAcceptEnabled: true } })
    render(<AntigravityAcpVerifiedAutoAcceptBar projectPath="C:/books/demo" />)
    const checkbox = screen.getByTestId("acp-verified-auto-accept-toggle") as HTMLInputElement
    expect(checkbox.checked).toBe(false)

    fireEvent.click(checkbox)
    await waitFor(() => {
      expect(persistMock).toHaveBeenCalledWith(
        expect.objectContaining({
          patch: { verifiedAutoAcceptEnabled: true },
          projectPath: "C:/books/demo",
        }),
      )
    })

    persistMock.mockRejectedValueOnce(new Error("disk full"))
    fireEvent.click(checkbox)
    expect(await screen.findByTestId("acp-verified-auto-accept-error")).toHaveTextContent("disk full")

    // apply 回调验证触发 setNovelConfigMock + busy 防重入
    let release!: () => void
    persistMock.mockImplementationOnce(async (opts: { apply: (p: Record<string, unknown>) => void }) => {
      opts.apply({ verifiedAutoAcceptEnabled: true })
      await new Promise<void>((resolve) => {
        release = resolve
      })
      return { next: { verifiedAutoAcceptEnabled: true } }
    })
    fireEvent.click(checkbox)
    expect(setNovelConfigMock).toHaveBeenCalledWith({ verifiedAutoAcceptEnabled: true })
    fireEvent.click(checkbox)
    expect(persistMock).toHaveBeenCalledTimes(3)
    release()
    await waitFor(() => expect(checkbox).not.toBeDisabled())
  })

  it("returns null when projectPath is empty or whitespace", () => {
    const { container } = render(<AntigravityAcpVerifiedAutoAcceptBar projectPath="   " />)
    expect(container.firstChild).toBeNull()
  })
})
