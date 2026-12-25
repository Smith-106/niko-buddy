// @vitest-environment jsdom
// SPDX-License-Identifier: GPL-3.0-only

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"
import { ExternalControlClipperCard } from "./external-control-clipper-card"

const invokeMock = vi.hoisted(() => vi.fn())
const writeTextMock = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))

const CLIPPER_TOKEN_STATUS = {
  configured: true,
  prefix: "clip",
  maskedPreview: "clip••••••••",
  fingerprint: "1234abcd",
  length: 64,
}

const CLIPPER_TOKEN_ROTATED = {
  configured: true,
  prefix: "newc",
  maskedPreview: "newc••••••••",
  fingerprint: "9876fedc",
  length: 64,
}

beforeEach(() => {
  invokeMock.mockReset()
  writeTextMock.mockReset().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: writeTextMock },
  })
})

afterEach(() => {
  cleanup()
})

describe("ExternalControlClipperCard", () => {
  it("loads masked clipper token status and extension allowlist, supports add/remove/copy/rotate", async () => {
    let allowlist = ["abcdefghijklmnop"]
    invokeMock.mockImplementation((cmd: string, args?: { extensionId?: string }) => {
      if (cmd === "mcp_clipper_token_status") return Promise.resolve(CLIPPER_TOKEN_STATUS)
      if (cmd === "mcp_clipper_allowed_extensions_get") return Promise.resolve([...allowlist])
      if (cmd === "mcp_clipper_get_pairing_token") return Promise.resolve("clip-secret-pairing-token")
      if (cmd === "mcp_clipper_rotate_token") return Promise.resolve(CLIPPER_TOKEN_ROTATED)
      if (cmd === "mcp_clipper_allowed_extensions_add") {
        allowlist = [...allowlist, String(args?.extensionId ?? "")]
        return Promise.resolve([...allowlist])
      }
      if (cmd === "mcp_clipper_allowed_extensions_remove") {
        allowlist = allowlist.filter((id) => id !== args?.extensionId)
        return Promise.resolve([...allowlist])
      }
      return Promise.resolve(null)
    })

    render(<ExternalControlClipperCard loadEnabled />)

    await waitFor(() => {
      expect(screen.getByTestId("clipper-token-preview")).toHaveTextContent("clip••••••••")
      expect(screen.getByTestId("clipper-token-fingerprint")).toHaveTextContent("#1234abcd")
      expect(screen.getByTestId("clipper-extension-id-0")).toHaveTextContent("abcdefghijklmnop")
    })

    fireEvent.click(screen.getByTestId("clipper-copy-token"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_clipper_get_pairing_token")
      expect(writeTextMock).toHaveBeenCalledWith("clip-secret-pairing-token")
    })

    fireEvent.click(screen.getByTestId("clipper-rotate-token"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_clipper_rotate_token")
      expect(screen.getByTestId("clipper-token-preview")).toHaveTextContent("newc••••••••")
    })

    fireEvent.change(screen.getByTestId("clipper-extension-input"), {
      target: { value: "zyxwvutsrqponmlk" },
    })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_clipper_allowed_extensions_add", {
        extensionId: "zyxwvutsrqponmlk",
      })
      expect(screen.getByTestId("clipper-extension-id-1")).toHaveTextContent("zyxwvutsrqponmlk")
    })

    fireEvent.click(screen.getByTestId("clipper-extension-remove-0"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_clipper_allowed_extensions_remove", {
        extensionId: "abcdefghijklmnop",
      })
      expect(screen.getByTestId("clipper-extension-id-0")).toHaveTextContent("zyxwvutsrqponmlk")
    })
  })

  it("rejects malformed extension IDs client-side without calling IPC", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_clipper_token_status") return Promise.resolve(CLIPPER_TOKEN_STATUS)
      if (cmd === "mcp_clipper_allowed_extensions_get") return Promise.resolve([])
      return Promise.resolve(null)
    })

    render(<ExternalControlClipperCard loadEnabled />)
    await waitFor(() => {
      expect(screen.getByTestId("clipper-extension-empty")).toBeTruthy()
    })

    fireEvent.change(screen.getByTestId("clipper-extension-input"), {
      target: { value: "bad!id" },
    })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))

    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toBeTruthy()
    })
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_clipper_allowed_extensions_add", expect.anything())

    // 下划线 `_` 与 Rust clipper_auth.rs 保持一致，同样在前端直接拦截
    fireEvent.change(screen.getByTestId("clipper-extension-input"), {
      target: { value: "abcdefghijklmnop_qrst" },
    })
    fireEvent.click(screen.getByTestId("clipper-extension-add"))

    await waitFor(() => {
      expect(screen.getByTestId("clipper-card-error")).toBeTruthy()
    })
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_clipper_allowed_extensions_add", expect.anything())
  })

  it("falls back to legacy execCommand copy when navigator.clipboard.writeText rejects", async () => {
    writeTextMock.mockRejectedValueOnce(new Error("NotAllowedError"))
    const execCommandMock = vi.fn().mockReturnValue(true)
    const originalExecCommand = document.execCommand
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: execCommandMock,
    })

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_clipper_token_status") return Promise.resolve(CLIPPER_TOKEN_STATUS)
      if (cmd === "mcp_clipper_allowed_extensions_get") return Promise.resolve([])
      if (cmd === "mcp_clipper_get_pairing_token") return Promise.resolve("clip-fallback-token")
      return Promise.resolve(null)
    })

    try {
      render(<ExternalControlClipperCard loadEnabled />)
      await waitFor(() => {
        expect(screen.getByTestId("clipper-token-preview")).toHaveTextContent("clip••••••••")
      })

      fireEvent.click(screen.getByTestId("clipper-copy-token"))
      await waitFor(() => {
        expect(execCommandMock).toHaveBeenCalledWith("copy")
        expect(screen.getByTestId("clipper-copy-token")).toHaveTextContent(
          /已复制 Clipper 令牌|Clipper Token Copied/,
        )
      })
      expect(screen.queryByTestId("clipper-card-error")).toBeNull()
    } finally {
      Object.defineProperty(document, "execCommand", {
        configurable: true,
        value: originalExecCommand,
      })
    }
  })
})
