import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  addTrustedWorkspaceRoot,
  copyMcpServerToken,
  getTrustedWorkspaceRoots,
  isWorkspaceTrusted,
  removeTrustedWorkspaceRoot,
} from "./mcp-server"

const mocks = vi.hoisted(() => ({
  invoke: vi.fn(),
}))

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
}))

describe("trusted workspace roots IPC wrappers", () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it("getTrustedWorkspaceRoots 调用 trusted_workspace_roots_get 并返回字符串列表", async () => {
    const roots = ["C:\\Work\\Novels", "D:\\Drafts"]
    mocks.invoke.mockResolvedValue(roots)

    await expect(getTrustedWorkspaceRoots()).resolves.toEqual(roots)
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).toHaveBeenCalledWith("trusted_workspace_roots_get")
  })

  it("addTrustedWorkspaceRoot 透传 path 给 trusted_workspace_roots_add", async () => {
    const updated = ["C:\\Work\\Novels"]
    mocks.invoke.mockResolvedValue(updated)

    await expect(addTrustedWorkspaceRoot("C:\\Work\\Novels")).resolves.toEqual(updated)
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).toHaveBeenCalledWith("trusted_workspace_roots_add", {
      path: "C:\\Work\\Novels",
    })
  })

  it("removeTrustedWorkspaceRoot 透传 path 给 trusted_workspace_roots_remove", async () => {
    mocks.invoke.mockResolvedValue([])

    await expect(removeTrustedWorkspaceRoot("C:\\Work\\Novels")).resolves.toEqual([])
    expect(mocks.invoke).toHaveBeenCalledTimes(1)
    expect(mocks.invoke).toHaveBeenCalledWith("trusted_workspace_roots_remove", {
      path: "C:\\Work\\Novels",
    })
  })

  it("isWorkspaceTrusted 透传 path 给 trusted_workspace_is_trusted 并返回布尔值", async () => {
    mocks.invoke.mockResolvedValueOnce(true).mockResolvedValueOnce(false)

    await expect(isWorkspaceTrusted("C:\\Work\\Novels\\Book1")).resolves.toBe(true)
    await expect(isWorkspaceTrusted("C:\\Untrusted")).resolves.toBe(false)
    expect(mocks.invoke).toHaveBeenCalledTimes(2)
    expect(mocks.invoke).toHaveBeenNthCalledWith(1, "trusted_workspace_is_trusted", {
      path: "C:\\Work\\Novels\\Book1",
    })
    expect(mocks.invoke).toHaveBeenNthCalledWith(2, "trusted_workspace_is_trusted", {
      path: "C:\\Untrusted",
    })
  })

  it("Rust 返回错误时原样向上透传（不吞错）", async () => {
    const err = new Error("Refusing filesystem root as trusted workspace")
    mocks.invoke.mockRejectedValue(err)

    await expect(getTrustedWorkspaceRoots()).rejects.toBe(err)
    await expect(addTrustedWorkspaceRoot("C:\\")).rejects.toBe(err)
    await expect(removeTrustedWorkspaceRoot("")).rejects.toBe(err)
    await expect(isWorkspaceTrusted("C:\\Work\\Novels")).rejects.toBe(err)
  })

  it("copyMcpServerToken 透传 profile 给 mcp_server_copy_token 并仅返回脱敏状态", async () => {
    const status = {
      configured: true,
      prefix: "rev1",
      maskedPreview: "rev1••••••••",
      fingerprint: "11223344",
      length: 64,
    }
    mocks.invoke.mockResolvedValue(status)

    await expect(copyMcpServerToken()).resolves.toEqual(status)
    expect(mocks.invoke).toHaveBeenLastCalledWith("mcp_server_copy_token", {
      profile: "writer-sub",
    })

    await expect(copyMcpServerToken("reviewer")).resolves.toEqual(status)
    expect(mocks.invoke).toHaveBeenLastCalledWith("mcp_server_copy_token", {
      profile: "reviewer",
    })
  })
})
