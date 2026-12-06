// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

const mocks = vi.hoisted(() => ({
  hasRemoteCredential: vi.fn(),
  setRemoteCredential: vi.fn(),
  deleteRemoteCredential: vi.fn(),
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}))

vi.mock("@/lib/mcp/remote-transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mcp/remote-transport")>()
  return {
    ...actual,
    hasRemoteCredential: mocks.hasRemoteCredential,
    setRemoteCredential: mocks.setRemoteCredential,
    deleteRemoteCredential: mocks.deleteRemoteCredential,
  }
})

import { McpRemoteCredentialControl } from "./mcp-remote-credential-control"

describe("McpRemoteCredentialControl (OS Vault Bearer UI)", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.hasRemoteCredential.mockResolvedValue(false)
    mocks.setRemoteCredential.mockResolvedValue(true)
    mocks.deleteRemoteCredential.mockResolvedValue(true)
  })

  afterEach(() => {
    cleanup()
  })

  it("writes Bearer token via setRemoteCredential, clears password field, and toggles clear button", async () => {
    render(<McpRemoteCredentialControl serverId="srv-remote" idPrefix="srv" />)

    await waitFor(() => {
      expect(mocks.hasRemoteCredential).toHaveBeenCalledWith("srv-remote")
    })
    expect(screen.getByTestId("srv-credential-status").textContent).toContain("mcp.transport.credential.absent")
    const clearBtn = screen.getByTestId("srv-credential-clear") as HTMLButtonElement
    expect(clearBtn.disabled).toBe(true)

    const input = screen.getByLabelText("mcp.transport.credential.label") as HTMLInputElement
    expect(input.type).toBe("password")
    fireEvent.change(input, { target: { value: "  secret-bearer-token  " } })

    const saveBtn = screen.getByTestId("srv-credential-save") as HTMLButtonElement
    expect(saveBtn.disabled).toBe(false)
    fireEvent.click(saveBtn)

    await waitFor(() => {
      expect(mocks.setRemoteCredential).toHaveBeenCalledWith("srv-remote", "secret-bearer-token")
    })
    expect(input.value).toBe("")
    expect(screen.getByTestId("srv-credential-status").textContent).toContain("mcp.transport.credential.present")
    expect(clearBtn.disabled).toBe(false)

    fireEvent.click(clearBtn)
    await waitFor(() => {
      expect(mocks.deleteRemoteCredential).toHaveBeenCalledWith("srv-remote")
    })
    expect(screen.getByTestId("srv-credential-status").textContent).toContain("mcp.transport.credential.absent")
  })

  it("ignores stale hasRemoteCredential probe when serverId switches mid-flight and renders errors cleanly", async () => {
    let resolveFirst!: (v: boolean) => void
    mocks.hasRemoteCredential
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce(false)

    const { rerender } = render(<McpRemoteCredentialControl serverId="srv-a" idPrefix="srv" />)
    rerender(<McpRemoteCredentialControl serverId="srv-b" idPrefix="srv" />)
    await waitFor(() => {
      expect(mocks.hasRemoteCredential).toHaveBeenCalledWith("srv-b")
    })
    resolveFirst(true)
    await Promise.resolve()
    expect(screen.getByTestId("srv-credential-status").textContent).toContain("mcp.transport.credential.absent")

    mocks.setRemoteCredential.mockRejectedValueOnce(new Error("vault locked"))
    const input = screen.getByLabelText("mcp.transport.credential.label") as HTMLInputElement
    fireEvent.change(input, { target: { value: "tok" } })
    fireEvent.click(screen.getByTestId("srv-credential-save"))

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("mcp.transport.credential.error")
    })
  })
})
