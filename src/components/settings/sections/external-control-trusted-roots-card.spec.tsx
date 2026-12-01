// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { cleanup } from "@testing-library/react"
import { fireEvent, render, screen, waitFor } from "@/test-helpers/component-test-utils"

const {
  getTrustedWorkspaceRootsMock,
  addTrustedWorkspaceRootMock,
  removeTrustedWorkspaceRootMock,
  pickDirectoryMock,
} = vi.hoisted(() => ({
  getTrustedWorkspaceRootsMock: vi.fn<() => Promise<string[]>>(),
  addTrustedWorkspaceRootMock: vi.fn<(path: string) => Promise<string[]>>(),
  removeTrustedWorkspaceRootMock: vi.fn<(path: string) => Promise<string[]>>(),
  pickDirectoryMock: vi.fn<() => Promise<string | null>>(),
}))

vi.mock("@/commands/mcp-server", () => ({
  getTrustedWorkspaceRoots: getTrustedWorkspaceRootsMock,
  addTrustedWorkspaceRoot: addTrustedWorkspaceRootMock,
  removeTrustedWorkspaceRoot: removeTrustedWorkspaceRootMock,
}))

vi.mock("@/lib/platform", () => ({
  pickDirectory: pickDirectoryMock,
}))

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  }),
}))

import { ExternalControlTrustedRootsCard } from "./external-control-trusted-roots-card"

describe("ExternalControlTrustedRootsCard (W3-4 受信任工作区根目录管理)", () => {
  beforeEach(() => {
    getTrustedWorkspaceRootsMock.mockReset()
    addTrustedWorkspaceRootMock.mockReset()
    removeTrustedWorkspaceRootMock.mockReset()
    pickDirectoryMock.mockReset()
    getTrustedWorkspaceRootsMock.mockResolvedValue([])
  })

  afterEach(() => {
    cleanup()
  })

  it("挂载后加载根目录列表并渲染空态，绝不写入 app-state.json", async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem")
    render(<ExternalControlTrustedRootsCard />)

    expect(screen.getByTestId("trusted-workspace-roots-card")).toBeInTheDocument()
    await waitFor(() => {
      expect(getTrustedWorkspaceRootsMock).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("trusted-roots-empty")).toBeInTheDocument()
    })
    expect(setItemSpy).not.toHaveBeenCalled()
    setItemSpy.mockRestore()
  })

  it("校验非法路径并展示错误反馈，不向后端发送无效请求", async () => {
    render(<ExternalControlTrustedRootsCard />)
    await waitFor(() => {
      expect(screen.getByTestId("trusted-roots-empty")).toBeInTheDocument()
    })

    // 空输入
    fireEvent.click(screen.getByTestId("trusted-roots-add"))
    expect(screen.getByRole("alert")).toBeInTheDocument()
    expect(addTrustedWorkspaceRootMock).not.toHaveBeenCalled()

    // 相对路径、.. 穿越、编码穿越、根目录均必须在前端直接拒绝
    for (const badPath of [
      "relative/novels",
      "/work/../outside",
      "D:/Workspaces/%2e%2e/outside",
      "/",
      "C:/",
    ]) {
      fireEvent.change(screen.getByTestId("trusted-roots-input"), { target: { value: badPath } })
      fireEvent.click(screen.getByTestId("trusted-roots-add"))
      expect(screen.getByTestId("trusted-roots-error")).toBeInTheDocument()
    }
    expect(addTrustedWorkspaceRootMock).not.toHaveBeenCalled()
  })

  it("支持手动输入合法路径添加，并支持通过目录选择器选择添加与后端报错展示", async () => {
    addTrustedWorkspaceRootMock
      .mockResolvedValueOnce(["D:/Novels"])
      .mockRejectedValueOnce(new Error("目录不存在或无访问权限"))
    pickDirectoryMock.mockResolvedValueOnce("D:/Library/Books")

    render(<ExternalControlTrustedRootsCard />)
    await waitFor(() => {
      expect(screen.getByTestId("trusted-roots-empty")).toBeInTheDocument()
    })

    fireEvent.change(screen.getByTestId("trusted-roots-input"), {
      target: { value: "D:/Novels" },
    })
    fireEvent.click(screen.getByTestId("trusted-roots-add"))

    await waitFor(() => {
      expect(addTrustedWorkspaceRootMock).toHaveBeenCalledWith("D:/Novels")
      expect(screen.getByTestId("trusted-root-path-0")).toHaveTextContent("D:/Novels")
    })
    expect((screen.getByTestId("trusted-roots-input") as HTMLInputElement).value).toBe("")
    expect(screen.queryByRole("alert")).toBeNull()

    // 点击目录选择器 -> 触发添加并透传后端错误提示
    fireEvent.click(screen.getByTestId("trusted-roots-browse"))
    await waitFor(() => {
      expect(pickDirectoryMock).toHaveBeenCalledTimes(1)
      expect(addTrustedWorkspaceRootMock).toHaveBeenCalledWith("D:/Library/Books")
      expect(screen.getByTestId("trusted-roots-error")).toHaveTextContent("目录不存在或无访问权限")
    })
  })

  it("删除流需先经过二次确认：取消不移除，确认后才调 removeTrustedWorkspaceRoot", async () => {
    getTrustedWorkspaceRootsMock.mockResolvedValue(["D:/Novels", "/trusted/books"])
    removeTrustedWorkspaceRootMock.mockResolvedValue(["/trusted/books"])

    render(<ExternalControlTrustedRootsCard />)
    await waitFor(() => {
      expect(screen.getByTestId("trusted-root-path-0")).toHaveTextContent("D:/Novels")
      expect(screen.getByTestId("trusted-root-path-1")).toHaveTextContent("/trusted/books")
    })

    // 第一次点击只打开确认按钮，不立即删除
    fireEvent.click(screen.getByTestId("trusted-root-remove-0"))
    expect(removeTrustedWorkspaceRootMock).not.toHaveBeenCalled()
    expect(screen.getByTestId("trusted-root-remove-confirm-0")).toBeInTheDocument()

    // 点击取消关闭确认
    fireEvent.click(screen.getByTestId("trusted-root-remove-cancel-0"))
    expect(screen.queryByTestId("trusted-root-remove-confirm-0")).toBeNull()
    expect(removeTrustedWorkspaceRootMock).not.toHaveBeenCalled()

    // 再次点击移除并确认
    fireEvent.click(screen.getByTestId("trusted-root-remove-0"))
    fireEvent.click(screen.getByTestId("trusted-root-remove-confirm-0"))

    await waitFor(() => {
      expect(removeTrustedWorkspaceRootMock).toHaveBeenCalledWith("D:/Novels")
      expect(screen.getByTestId("trusted-root-path-0")).toHaveTextContent("/trusted/books")
    })
    expect(screen.queryByTestId("trusted-root-item-1")).toBeNull()
  })
})
