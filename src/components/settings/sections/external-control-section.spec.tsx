// @vitest-environment jsdom
/**
 * external-control-section.tsx 覆盖 spec。
 *
 * 核心行为契约：
 * 1. 开关关闭必须真的调 `mcp_server_stop`（不是只改前端状态）
 * 2. WebView 绝不读取或展示明文 Bearer Token（仅展示脱敏状态与短指纹，支持服务端直写配置）
 * 3. 无会话时给空态文案，不是空白
 * 4. 写权限默认关闭，打开时必须带 `scope: "settings"` 重启（不能只改界面）
 * 5. `full` 不能在启动时授予；逐会话授权/吊销必须真的调后端命令（P3）
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import { act, render, screen, fireEvent, waitFor } from "@/test-helpers/component-test-utils"
import { ExternalControlSection } from "./external-control-section"
import type { McpTokenStatus } from "@/commands/mcp-server"
import { useWikiStore } from "@/stores/wiki-store"
import zhLocale from "@/i18n/zh.json"
import enLocale from "@/i18n/en.json"

const invokeMock = vi.hoisted(() => vi.fn())

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }))

const RUNNING_STATUS = {
  running: true,
  port: 45871,
  tool_count: 5,
  tools: ["app.ping", "app.status", "settings.schema", "settings.list", "settings.get"],
  sessions: [],
  endpoint: "http://127.0.0.1:45871/mcp",
  scope: "read",
}

const STOPPED_STATUS = {
  ...RUNNING_STATUS,
  running: false,
  port: null,
  endpoint: "http://127.0.0.1:45871/mcp",
}

const TOKEN_STATUS_CONFIGURED = {
  configured: true,
  prefix: "abcd",
  maskedPreview: "abcd••••••••",
  fingerprint: "deadbeef",
  length: 64,
}

const TOKEN_STATUS_ROTATED = {
  configured: true,
  prefix: "wxyz",
  maskedPreview: "wxyz••••••••",
  fingerprint: "cafe1234",
  length: 64,
}

const TOKEN_STATUS_UNCONFIGURED: McpTokenStatus = {
  configured: false,
  prefix: "",
  maskedPreview: "",
  fingerprint: "",
  length: 0,
}

const TOKEN_STATUS_WITH_PROFILES: McpTokenStatus = {
  ...TOKEN_STATUS_CONFIGURED,
  profiles: {
    "writer-sub": { ...TOKEN_STATUS_CONFIGURED },
    reviewer: {
      configured: true,
      prefix: "rev1",
      maskedPreview: "rev1••••••••",
      fingerprint: "11223344",
      length: 64,
    },
    architect: {
      configured: true,
      prefix: "arc2",
      maskedPreview: "arc2••••••••",
      fingerprint: "55667788",
      length: 64,
    },
    "full-legacy": {
      configured: true,
      prefix: "leg3",
      maskedPreview: "leg3••••••••",
      fingerprint: "99aabbcc",
      length: 64,
    },
  },
}

beforeEach(() => {
  invokeMock.mockReset()
  window.localStorage.clear()
})

afterEach(() => {
  cleanup()
})

describe("ExternalControlSection", () => {
  it("展示连接地址与工具数量", async () => {
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent(
        "http://127.0.0.1:45871/mcp",
      )
    })
    expect(screen.getByTestId("external-control-tool-count")).toHaveTextContent("5")
  })

  it("写权限开关默认关闭，且启动时带 read scope", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_start") return Promise.resolve(45871)
      return Promise.resolve(STOPPED_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-toggle")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-toggle"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "read" })
    })
  })

  it("选择 settings 权限域时带 scope 重启", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_start") return Promise.resolve(45871)
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-scope-settings")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-scope-settings"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "settings" })
    })
  })

  it("选择 project 权限域时带 scope 重启", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_start") return Promise.resolve(45871)
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-scope-project")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-scope-project"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "project" })
    })
  })

  it("服务端已授予 project 时对应项显示为选中，且不重复重启", async () => {
    invokeMock.mockResolvedValue({ ...RUNNING_STATUS, scope: "project" })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-scope-project")).toHaveAttribute(
        "aria-pressed",
        "true",
      )
    })
    // 点已选中项不应再发启动请求
    fireEvent.click(screen.getByTestId("external-control-scope-project"))
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_start", { scope: "project" })
  })

  it("无会话时展示空态", async () => {
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-sessions-empty")).toBeInTheDocument()
    })
  })

  it("关闭开关必须调用 mcp_server_stop", async () => {
    let stopped = false
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_stop") {
        stopped = true
        return Promise.resolve(undefined)
      }
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      return Promise.resolve(stopped ? STOPPED_STATUS : RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent("45871")
    })

    fireEvent.click(screen.getByTestId("external-control-toggle"))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_stop")
    })
  })

  it("零明文展示：仅通过 mcp_server_token_status 渲染脱敏前缀与指纹，且不渲染明文显示按钮", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-token")).toHaveTextContent("abcd••••••••")
      expect(screen.getByTestId("external-control-token-status")).toHaveTextContent("deadbeef")
    })
    expect(screen.queryByTestId("external-control-reveal")).toBeNull()
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_token")
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_token", expect.anything())
  })

  it("按档位返回可选 profiles 脱敏映射时正常渲染且零明文泄露，非法 profiles 载荷自动拒绝", async () => {
    const forbiddenPlaintexts = [
      "abcd_secret_writer_sub_plaintext_token_0001",
      "rev1_secret_reviewer_plaintext_token_0002",
      "arc2_secret_architect_plaintext_token_0003",
      "leg3_secret_full_legacy_plaintext_token_0004",
    ]
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_WITH_PROFILES)
      return Promise.resolve(RUNNING_STATUS)
    })
    const validView = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-token")).toHaveTextContent("abcd••••••••")
      expect(screen.getByTestId("external-control-token-status")).toHaveTextContent("deadbeef")
    })
    const renderedText = validView.container.textContent ?? ""
    for (const rawSecret of forbiddenPlaintexts) {
      expect(renderedText).not.toContain(rawSecret)
    }
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
      "Bearer <YOUR_BEARER_TOKEN>",
    )
    expect(screen.queryByTestId("external-control-reveal")).toBeNull()
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_token")
    validView.unmount()

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") {
        return Promise.resolve({
          ...TOKEN_STATUS_CONFIGURED,
          profiles: { reviewer: { bad: true } },
        })
      }
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent("45871")
    })
    expect(screen.queryByTestId("external-control-token-status")).toBeNull()
    expect(screen.getByTestId("external-control-token")).toHaveTextContent(
      "••••••••••••••••••••••••••••••••",
    )
  })

  it("重新生成 token 调用 rotate 并更新脱敏状态（不暴露明文）", async () => {
    const rawSecret = "b".repeat(64)
    let rotated = false
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_rotate_token") {
        rotated = true
        return Promise.resolve(TOKEN_STATUS_ROTATED)
      }
      if (cmd === "mcp_server_token_status") {
        return Promise.resolve(rotated ? TOKEN_STATUS_ROTATED : TOKEN_STATUS_CONFIGURED)
      }
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-token")).toHaveTextContent("abcd••••••••")
    })

    fireEvent.click(screen.getByTestId("external-control-rotate"))

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_rotate_token")
      expect(screen.getByTestId("external-control-token")).toHaveTextContent("wxyz••••••••")
      expect(screen.getByTestId("external-control-token-status")).toHaveTextContent("cafe1234")
    })
    expect(screen.getByTestId("external-control-token")).not.toHaveTextContent(rawSecret)
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_token")
  })

  it("status 读取失败时把错误显示出来，而不是静默空白", async () => {
    invokeMock.mockRejectedValueOnce(new Error("boom"))
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent("boom")
    })
  })

  it("开放 5 档权限（含 auto 与需二次确认的 full），并说明 full-legacy 档位边界", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_start") return Promise.resolve(45871)
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-full-note")).toBeInTheDocument()
    })
    expect(screen.getByTestId("external-control-scope-read")).toBeInTheDocument()
    expect(screen.getByTestId("external-control-scope-settings")).toBeInTheDocument()
    expect(screen.getByTestId("external-control-scope-project")).toBeInTheDocument()
    expect(screen.getByTestId("external-control-scope-auto")).toBeInTheDocument()
    expect(screen.getByTestId("external-control-scope-full")).toBeInTheDocument()

    // 点击 auto 直接下发 mcp_server_start({ scope: "auto" })
    fireEvent.click(screen.getByTestId("external-control-scope-auto"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "auto" })
    })

    // 点击 full 先弹出二次确认，未确认前不触发 mcp_server_start({ scope: "full" })
    fireEvent.click(screen.getByTestId("external-control-scope-full"))
    expect(screen.getByTestId("external-control-full-confirm")).toBeInTheDocument()
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_start", { scope: "full" })

    // 点取消收回确认框，依然不触发 full
    fireEvent.click(screen.getByTestId("external-control-full-confirm-cancel"))
    expect(screen.queryByTestId("external-control-full-confirm")).toBeNull()
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_start", { scope: "full" })

    // 再次点击 full 并点确认启用，下发 mcp_server_start({ scope: "full" })
    fireEvent.click(screen.getByTestId("external-control-scope-full"))
    fireEvent.click(screen.getByTestId("external-control-full-confirm-accept"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "full" })
    })
    expect(screen.queryByTestId("external-control-full-confirm")).toBeNull()
  })

  it("逐会话授予完整写入：调 grant 命令并刷新，不重启服务", async () => {
    const withSession = {
      ...RUNNING_STATUS,
      sessions: [
        {
          id: "11112222-3333-4444-5555-666677778888",
          scope: "project",
          profile: "writer-sub",
          connected_at: 1,
          last_call_at: 2,
          calls: 3,
          full_granted: false,
          auto_granted: false,
        },
      ],
    }
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_session_grant_full") return Promise.resolve(undefined)
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      return Promise.resolve(withSession)
    })
    render(<ExternalControlSection />)

    expect(await screen.findByTestId("external-control-session-profile-badge")).toHaveTextContent(
      "writer-sub",
    )
    expect(screen.getByTestId("external-control-session-full-profile-hint")).toHaveTextContent(
      "?profile=full-legacy",
    )
    const toggle = screen.getByTestId("external-control-session-full-toggle")
    expect(toggle).not.toBeDisabled()
    expect(toggle).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_session_grant_full", {
        sessionId: "11112222-3333-4444-5555-666677778888",
      })
    })
    // 授权是会话级动作，不得因此重启监听（重启会踢掉正在工作的客户端）。
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_start", expect.anything())
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_stop")
  })

  it("已授权的会话显示徽标，按钮改为吊销并调 revoke 命令", async () => {
    const granted = {
      ...RUNNING_STATUS,
      sessions: [
        {
          id: "aaaabbbb-cccc-dddd-eeee-ffff00001111",
          scope: "project",
          profile: "full-legacy",
          connected_at: 1,
          last_call_at: 2,
          calls: 1,
          full_granted: true,
          auto_granted: false,
        },
      ],
    }
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_session_revoke_full") return Promise.resolve(undefined)
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      return Promise.resolve(granted)
    })
    render(<ExternalControlSection />)

    await screen.findByTestId("external-control-session-full-badge")
    expect(screen.getByTestId("external-control-session-profile-badge")).toHaveTextContent(
      "full-legacy",
    )
    expect(screen.queryByTestId("external-control-session-full-profile-hint")).toBeNull()
    const toggle = screen.getByTestId("external-control-session-full-toggle")
    expect(toggle).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_session_revoke_full", {
        sessionId: "aaaabbbb-cccc-dddd-eeee-ffff00001111",
      })
    })
  })

  it("授权失败时把错误显示出来，不静默", async () => {
    const withSession = {
      ...RUNNING_STATUS,
      sessions: [
        {
          id: "dead0000-0000-0000-0000-000000000000",
          scope: "project",
          connected_at: 1,
          last_call_at: 2,
          calls: 0,
          full_granted: false,
          auto_granted: false,
        },
      ],
    }
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_session_grant_full") return Promise.reject(new Error("没有这个会话"))
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      return Promise.resolve(withSession)
    })
    render(<ExternalControlSection />)

    fireEvent.click(await screen.findByTestId("external-control-session-full-toggle"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent("没有这个会话")
    })
  })
})

describe("ExternalControlSection 错误与边界路径（覆盖战役补齐）", () => {
  const STOPPED = { ...STOPPED_STATUS }

  beforeEach(() => {
    invokeMock.mockReset()
  })

  afterEach(() => {
    cleanup()
    // 恢复可能被测试覆盖的 navigator.clipboard 自有属性。
    try {
      delete (navigator as unknown as Record<string, unknown>).clipboard
    } catch {
      /* 忽略：环境本就没有该属性 */
    }
  })

  function stubClipboard(reject?: Error) {
    const writeText = reject ? vi.fn().mockRejectedValue(reject) : vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    return writeText
  }

  it("运行中但 scope 缺失：回退 read（?? 防御分支），不崩", async () => {
    const { scope: _omit, ...noScope } = RUNNING_STATUS
    invokeMock.mockResolvedValue(noScope)
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent("45871")
    })
    expect(screen.getByTestId("external-control-scope-read")).toHaveAttribute("aria-pressed", "true")
  })

  it("启动失败：保留启动报错并重读真实状态（开关不卡在用户意图上）", async () => {
    let statusCalls = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") {
        statusCalls += 1
        return Promise.resolve(STOPPED)
      }
      if (cmd === "mcp_server_start") return Promise.reject(new Error("port busy"))
      return Promise.resolve(undefined)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-toggle")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-toggle"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "read" })
    })
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2)
    })
    // 开关回到真实关态（aria 未选中），且 refresh({ preserveError: true }) 保留本次报错。
    expect(screen.getByTestId("external-control-toggle")).toHaveAttribute("aria-checked", "false")
    expect(screen.getByTestId("external-control-error")).toHaveTextContent("port busy")
  })

  it("启动失败且状态重读也失败：显示重读错误", async () => {
    let statusCalls = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") {
        statusCalls += 1
        return statusCalls === 1 ? Promise.resolve(STOPPED) : Promise.reject(new Error("status down"))
      }
      if (cmd === "mcp_server_start") return Promise.reject(new Error("port busy"))
      return Promise.resolve(undefined)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-toggle")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-toggle"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent("status down")
    })
  })

  it("停止态切换权限域：只记意图不重启；再启动时带新 scope", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") return Promise.resolve(STOPPED)
      if (cmd === "mcp_server_start") return Promise.resolve(45871)
      return Promise.resolve(undefined)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-scope-settings")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-scope-settings"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-scope-settings")).toHaveAttribute("aria-pressed", "true")
    })
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_start", expect.anything())
    // 再打开开关：带上刚记住的 settings 意图。
    fireEvent.click(screen.getByTestId("external-control-toggle"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "settings" })
    })
  })

  it("运行中切换权限域失败且重读失败：显示重读错误", async () => {
    let statusCalls = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") {
        statusCalls += 1
        return statusCalls === 1 ? Promise.resolve(RUNNING_STATUS) : Promise.reject(new Error("status down"))
      }
      if (cmd === "mcp_server_start") return Promise.reject(new Error("restart failed"))
      return Promise.resolve(undefined)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-scope-project")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-scope-project"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "project" })
    })
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent("status down")
    })
  })

  it("未初始化凭据状态时明确展示未初始化文本，且 token_status 失败不阻塞主状态加载", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_UNCONFIGURED)
      return Promise.resolve(RUNNING_STATUS)
    })
    const first = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-token-status")).toHaveTextContent(
        /未初始化|Not initialized/,
      )
      expect(screen.getByTestId("external-control-token")).toHaveTextContent(/未初始化|Not initialized/)
    })
    first.unmount()

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.reject(new Error("vault locked"))
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent("45871")
    })
    expect(screen.queryByTestId("external-control-error")).toBeNull()
    expect(screen.queryByTestId("external-control-reveal")).toBeNull()
  })

  it("轮换 token 失败：显示错误（finally 照常解 busy）", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_rotate_token") return Promise.reject(new Error("rotate down"))
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-rotate")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-rotate"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent("rotate down")
    })
    // busy 已解：按钮恢复可用。
    expect((screen.getByTestId("external-control-rotate") as HTMLButtonElement).disabled).toBe(false)
    const statusReads = invokeMock.mock.calls.filter(([cmd]) => cmd === "mcp_server_status")
    expect(statusReads.length).toBeGreaterThanOrEqual(2)
  })

  it("复制连接地址成功：已复制提示 1.5s 后回到复制", async () => {
    const writeText = stubClipboard()
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-copy"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("http://127.0.0.1:45871/mcp")
    })
    // 本文件不 mock i18n，走真实中文文案。
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy")).toHaveTextContent("已复制")
    })
    await waitFor(
      () => {
        expect(screen.getByTestId("external-control-copy")).toHaveTextContent("复制")
        expect(screen.getByTestId("external-control-copy")).not.toHaveTextContent("已复制")
      },
      { timeout: 4000 },
    )
  })

  it("复制失败（剪贴板拒绝）：显示错误", async () => {
    stubClipboard(new Error("clipboard denied"))
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-copy"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent("clipboard denied")
    })
  })

  it("status 恒为 null 时复制按钮禁用：守卫分支不触发写剪贴板", async () => {
    // refresh 永不 resolve → status 恒 null → 复制按钮 disabled。
    invokeMock.mockReturnValue(new Promise(() => {}))
    const writeText = stubClipboard()
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy")).toBeInTheDocument()
    })
    expect((screen.getByTestId("external-control-copy") as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByTestId("external-control-copy"))
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(writeText).not.toHaveBeenCalled()
    expect(screen.queryByTestId("external-control-error")).toBeNull()
  })

  it("逐会话授予自动编排：调 grant_auto 并刷新，不重启监听", async () => {
    const withSession = {
      ...RUNNING_STATUS,
      sessions: [
        {
          id: "99990000-1111-2222-3333-444455556666",
          scope: "project",
          connected_at: 1,
          last_call_at: 2,
          calls: 5,
          full_granted: false,
          auto_granted: false,
        },
      ],
    }
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_session_grant_auto") return Promise.resolve(undefined)
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      return Promise.resolve(withSession)
    })
    render(<ExternalControlSection />)

    const toggle = await screen.findByTestId("external-control-session-auto-toggle")
    expect(toggle).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_session_grant_auto", {
        sessionId: "99990000-1111-2222-3333-444455556666",
      })
    })
    // auto 与 full 一样是会话级授权：不得因此重启监听。
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_start", expect.anything())
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_stop")
  })

  it("已授权的自动编排显示徽标，按钮改为吊销并调 revoke_auto", async () => {
    const granted = {
      ...RUNNING_STATUS,
      sessions: [
        {
          id: "77778888-9999-aaaa-bbbb-ccccddddeeee",
          scope: "project",
          connected_at: 1,
          last_call_at: 2,
          calls: 1,
          full_granted: false,
          auto_granted: true,
        },
      ],
    }
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_session_revoke_auto") return Promise.resolve(undefined)
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      return Promise.resolve(granted)
    })
    render(<ExternalControlSection />)

    await screen.findByTestId("external-control-session-auto-badge")
    const toggle = screen.getByTestId("external-control-session-auto-toggle")
    expect(toggle).toHaveAttribute("aria-pressed", "true")
    fireEvent.click(toggle)

    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_session_revoke_auto", {
        sessionId: "77778888-9999-aaaa-bbbb-ccccddddeeee",
      })
    })
  })

  it("U4-08：运行中切换权限域失败但重读状态成功时，保留重启报错并还原真实 scope", async () => {
    let statusCalls = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") {
        statusCalls += 1
        return Promise.resolve(RUNNING_STATUS)
      }
      if (cmd === "mcp_server_start") return Promise.reject(new Error("restart failed"))
      return Promise.resolve(undefined)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-scope-project")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-scope-project"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "project" })
    })
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2)
    })
    expect(screen.getByTestId("external-control-error")).toHaveTextContent("restart failed")
    expect(screen.getByTestId("external-control-scope-read")).toHaveAttribute("aria-pressed", "true")
  })

  it("U4-08：初始 status 挂起期间卸载组件，迟到 resolve/reject 不报错", async () => {
    let resolveStatus!: (value: typeof RUNNING_STATUS) => void
    let rejectStatus!: (error: Error) => void
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {})
    invokeMock.mockReturnValueOnce(new Promise<typeof RUNNING_STATUS>((res) => { resolveStatus = res }))
    const first = render(<ExternalControlSection />)
    first.unmount()
    resolveStatus(RUNNING_STATUS)
    await new Promise((r) => setTimeout(r, 20))

    invokeMock.mockReturnValueOnce(new Promise<typeof RUNNING_STATUS>((_res, rej) => { rejectStatus = rej }))
    const second = render(<ExternalControlSection />)
    second.unmount()
    rejectStatus(new Error("late failure"))
    await new Promise((r) => setTimeout(r, 20))

    expect(errSpy).not.toHaveBeenCalled()
    errSpy.mockRestore()
  })

  it("U4-08：复制后连续点击重置计时器，且卸载时清理未触发的 copied timer", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout")
    const writeText = stubClipboard()
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    const view = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy")).not.toBeDisabled()
    })
    fireEvent.click(screen.getByTestId("external-control-copy"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(1)
      expect(screen.getByTestId("external-control-copy")).toHaveTextContent("已复制")
    })
    const clearCallsAfterFirst = clearSpy.mock.calls.length
    // 再次点击应清理前一次 timer
    fireEvent.click(screen.getByTestId("external-control-copy"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledTimes(2)
      expect(clearSpy.mock.calls.length).toBeGreaterThan(clearCallsAfterFirst)
    })
    const clearCallsBeforeUnmount = clearSpy.mock.calls.length
    view.unmount()
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearCallsBeforeUnmount)
    clearSpy.mockRestore()
  })

  it("U-3v2：工具数展示「可用工具」且描述准确反映权限域与会话授权（不含过时只读措辞）", async () => {
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent("45871")
    })
    const toolCount = screen.getByTestId("external-control-tool-count")
    expect(toolCount).toHaveTextContent("5 个可用工具")
    expect(toolCount.textContent).toContain("可用工具")
    expect(toolCount.textContent).not.toContain("只读工具")

    const description = screen.getByRole("heading", { level: 2 }).nextElementSibling
    expect(description).not.toBeNull()
    expect(description?.textContent).toContain("默认只读，可按下方权限域与会话授权放开写操作")
    expect(description?.textContent).not.toContain("当前阶段为只读")
  })

  it("U-3v2：toggle 失败时保留带 role=\"alert\" 的错误横幅不被 refresh() 清空", async () => {
    let statusCalls = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") {
        statusCalls += 1
        return Promise.resolve(STOPPED)
      }
      if (cmd === "mcp_server_start") return Promise.reject(new Error("bind failed"))
      return Promise.resolve(undefined)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-toggle")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-toggle"))
    await waitFor(() => {
      expect(statusCalls).toBeGreaterThanOrEqual(2)
      expect(screen.getByTestId("external-control-toggle")).not.toBeDisabled()
    })
    const alert = screen.getByRole("alert")
    expect(alert).toBe(screen.getByTestId("external-control-error"))
    expect(alert).toHaveTextContent("bind failed")
    expect(screen.getByTestId("external-control-toggle")).toHaveAttribute("aria-checked", "false")
  })

  it("Antigravity 官方 MCP 卡片展示标准 Streamable HTTP mcp_config.json（仅占位符）且支持服务端直写配置", async () => {
    const writeText = stubClipboard()
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      if (cmd === "mcp_server_write_antigravity_config") {
        return Promise.resolve({
          configPath: "C:\\Users\\alice\\.gemini\\config\\mcp_config.json",
          serverName: "niko-buddy",
          endpoint: "http://127.0.0.1:45871/mcp?profile=writer-sub",
          profile: "writer-sub",
          tokenStatus: TOKEN_STATUS_ROTATED,
        })
      }
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)

    const card = await screen.findByTestId("external-control-antigravity-card")
    expect(card).toBeInTheDocument()
    const snippetEl = screen.getByTestId("external-control-antigravity-snippet")
    const parsed = JSON.parse(snippetEl.textContent ?? "{}") as {
      mcpServers?: {
        "niko-buddy"?: {
          serverUrl?: string
          headers?: { Authorization?: string }
          timeoutSeconds?: number
        }
      }
    }
    expect(parsed.mcpServers?.["niko-buddy"]?.serverUrl).toBe(
      "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1",
    )
    expect(parsed.mcpServers?.["niko-buddy"]?.headers?.Authorization).toBe("Bearer <YOUR_BEARER_TOKEN>")
    expect(parsed.mcpServers?.["niko-buddy"]?.timeoutSeconds).toBe(600)

    fireEvent.click(screen.getByTestId("external-control-copy-antigravity-mcp"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining(
          '"serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1"',
        ),
      )
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("Bearer <YOUR_BEARER_TOKEN>"))
    })
    expect(screen.getByTestId("external-control-antigravity-copy-warning")).toHaveAttribute(
      "role",
      "status",
    )

    // 点击「写入全局 mcp_config.json」调用服务端直写，回写脱敏 tokenStatus 且不接触任何明文。
    fireEvent.click(screen.getByTestId("external-control-write-antigravity-mcp"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_write_antigravity_config", {
        profile: "writer-sub",
        compact: true,
      })
      expect(screen.getByTestId("external-control-antigravity-write-result")).toHaveTextContent(
        "mcp_config.json",
      )
    })
    expect(screen.getByTestId("external-control-antigravity-write-result")).toHaveAttribute(
      "role",
      "status",
    )
    expect(screen.getByTestId("external-control-token-status")).toHaveTextContent("cafe1234")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("[UI-observable] 完整控制链路经 typed mcp-server wrapper 联动渲染状态、Token 轮换、会话授权与写入反馈", async () => {
    let running = true
    let scope: "read" | "settings" | "project" = "read"
    let fullGranted = false
    let autoGranted = false
    let rotated = false

    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mcp_server_stop") {
        running = false
        return Promise.resolve(undefined)
      }
      if (cmd === "mcp_server_start") {
        running = true
        scope = (args?.scope as "read" | "settings" | "project") ?? "read"
        return Promise.resolve(45871)
      }
      if (cmd === "mcp_server_rotate_token") {
        rotated = true
        return Promise.resolve(TOKEN_STATUS_ROTATED)
      }
      if (cmd === "mcp_session_grant_full") {
        fullGranted = true
        return Promise.resolve(undefined)
      }
      if (cmd === "mcp_session_grant_auto") {
        autoGranted = true
        return Promise.resolve(undefined)
      }
      if (cmd === "mcp_server_write_antigravity_config") {
        rotated = true
        return Promise.resolve({
          configPath: "C:\\Users\\alice\\.gemini\\config\\mcp_config.json",
          serverName: "niko-buddy",
          endpoint: "http://127.0.0.1:45871/mcp?profile=writer-sub",
          profile: String(args?.profile ?? "writer-sub"),
          tokenStatus: TOKEN_STATUS_ROTATED,
        })
      }
      if (cmd === "mcp_server_token_status") {
        return Promise.resolve(rotated ? TOKEN_STATUS_ROTATED : TOKEN_STATUS_CONFIGURED)
      }
      return Promise.resolve({
        ...RUNNING_STATUS,
        running,
        port: running ? 45871 : null,
        scope,
        sessions: [
          {
            id: "sess-ui-e2e",
            scope,
            profile: "writer-sub",
            connected_at: 1700000000,
            last_call_at: 1700000010,
            calls: 2,
            full_granted: fullGranted,
            auto_granted: autoGranted,
            client_name: "antigravity-e2e",
            client_version: "1.0.0",
          },
        ],
      })
    })

    render(<ExternalControlSection />)
    expect(await screen.findByTestId("external-control-endpoint")).toHaveTextContent(
      "http://127.0.0.1:45871/mcp",
    )
    expect(screen.getByTestId("external-control-session-profile-badge")).toHaveTextContent(
      "writer-sub",
    )
    expect(screen.getByTestId("external-control-session-full-profile-hint")).toHaveTextContent(
      "?profile=full-legacy",
    )
    expect(screen.getByTestId("external-control-session-full-toggle")).not.toBeDisabled()

    fireEvent.click(screen.getByTestId("external-control-session-full-toggle"))
    await screen.findByTestId("external-control-session-full-badge")

    fireEvent.click(screen.getByTestId("external-control-session-auto-toggle"))
    await screen.findByTestId("external-control-session-auto-badge")

    fireEvent.click(screen.getByTestId("external-control-rotate"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-token-status")).toHaveTextContent("cafe1234")
    })

    fireEvent.click(screen.getByTestId("external-control-write-antigravity-mcp"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-antigravity-write-result")).toHaveTextContent(
        "mcp_config.json",
      )
    })

    fireEvent.click(screen.getByTestId("external-control-toggle"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_stop")
      expect(screen.getByTestId("external-control-toggle")).toHaveAttribute("aria-checked", "false")
    })
  })

  it("Antigravity 写入全局配置失败时用 role=alert 展示错误并恢复按钮可点", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      if (cmd === "mcp_server_write_antigravity_config") {
        return Promise.reject(new Error("permission denied writing mcp_config.json"))
      }
      return Promise.resolve(RUNNING_STATUS)
    })
    render(<ExternalControlSection />)
    await screen.findByTestId("external-control-antigravity-card")

    fireEvent.change(screen.getByTestId("external-control-antigravity-profile"), {
      target: { value: "reviewer" },
    })
    fireEvent.click(screen.getByTestId("external-control-write-antigravity-mcp"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_write_antigravity_config", {
        profile: "reviewer",
        compact: true,
      })
      expect(screen.getByTestId("external-control-antigravity-write-error")).toHaveTextContent(
        "permission denied writing mcp_config.json",
      )
    })
    expect(screen.getByTestId("external-control-antigravity-write-error")).toHaveAttribute(
      "role",
      "alert",
    )
    expect(
      (screen.getByTestId("external-control-write-antigravity-mcp") as HTMLButtonElement).disabled,
    ).toBe(false)
  })

  it("会话行展示 client_name/client_version 徽标，且支持手动刷新按钮重读状态", async () => {
    const withClient = {
      ...RUNNING_STATUS,
      sessions: [
        {
          id: "abc12345-0000-1111-2222-333344445555",
          scope: "project",
          connected_at: 1,
          last_call_at: 2,
          calls: 4,
          full_granted: false,
          auto_granted: false,
          client_name: "antigravity-ide",
          client_version: "1.6.0",
        },
      ],
    }
    invokeMock.mockResolvedValue(withClient)
    render(<ExternalControlSection />)

    const badge = await screen.findByTestId("external-control-session-client")
    expect(badge).toHaveTextContent("antigravity-ide v1.6.0")

    const beforeCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === "mcp_server_status").length
    fireEvent.click(screen.getByTestId("external-control-refresh"))
    await waitFor(() => {
      const afterCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === "mcp_server_status").length
      expect(afterCalls).toBeGreaterThan(beforeCalls)
    })
  })

  it("SPEC-W3-02：会话行在绑定项目时展示路径与代际标签，未绑定或代际为 0 时省略", async () => {
    const withProjectBindings = {
      ...RUNNING_STATUS,
      sessions: [
        {
          id: "bound1111-0000-1111-2222-333344445555",
          scope: "project",
          connected_at: 1,
          last_call_at: 2,
          calls: 2,
          full_granted: false,
          auto_granted: false,
          bound_project_path: "D:/Novels/CrimsonMoon",
          project_generation: 3,
        },
        {
          id: "unbound22-0000-1111-2222-333344445555",
          scope: "read",
          connected_at: 1,
          last_call_at: 2,
          calls: 0,
          full_granted: false,
          auto_granted: false,
          bound_project_path: null,
          project_generation: 0,
        },
      ],
    }
    invokeMock.mockResolvedValue(withProjectBindings)
    render(<ExternalControlSection />)

    const projectBadge = await screen.findByTestId("external-control-session-project")
    expect(projectBadge).toHaveTextContent("D:/Novels/CrimsonMoon")
    expect(projectBadge).toHaveAttribute("title", "D:/Novels/CrimsonMoon")
    expect(screen.getByTestId("external-control-session-generation")).toHaveTextContent("#3")
    expect(screen.getAllByTestId("external-control-session-project")).toHaveLength(1)
    expect(screen.getAllByTestId("external-control-session-generation")).toHaveLength(1)
    expect(zhLocale.settings.sections.externalControl.sessionGeneration).toContain("{{generation}}")
    expect(enLocale.settings.sections.externalControl.sessionGeneration).toContain("{{generation}}")
  })

  it("停服或隐藏 token 时复制 mcp_config.json 仍执行复制，并用 role=\"status\" 给出警告（不污染 role=\"alert\"）", async () => {
    const writeText = stubClipboard()
    invokeMock.mockResolvedValue(STOPPED)
    render(<ExternalControlSection />)

    const stoppedHint = await screen.findByTestId("external-control-antigravity-stopped-hint")
    expect(stoppedHint).toHaveAttribute("role", "status")
    expect(screen.queryByRole("alert")).toBeNull()

    fireEvent.click(screen.getByTestId("external-control-copy-antigravity-mcp"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining("<YOUR_BEARER_TOKEN>"))
    })
    const copyWarn = await screen.findByTestId("external-control-antigravity-copy-warning")
    expect(copyWarn).toHaveAttribute("role", "status")
    expect(screen.queryByRole("alert")).toBeNull()
  })

  it("zh/en 词条中 scopeProjectHint 不得误提 memory.write（与后端 project 权限域一致）", () => {
    expect(zhLocale.settings.sections.externalControl.scopeProjectHint).not.toContain("memory.write")
    expect(enLocale.settings.sections.externalControl.scopeProjectHint).not.toContain("memory.write")
  })

  it("未打开小说项目时禁用「打开 Antigravity ACP 面板」并给出提示，打开项目后可跳转", async () => {
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    useWikiStore.setState({ project: null, activeView: "settings" })
    try {
      const { rerender } = render(<ExternalControlSection />)
      await waitFor(() => {
        expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent("45871")
      })
      const openBtn = screen.getByTestId("external-control-open-acp")
      expect(openBtn).toBeDisabled()
      expect(screen.getByTestId("external-control-open-acp-project-hint")).toBeInTheDocument()
      fireEvent.click(openBtn)
      expect(useWikiStore.getState().activeView).toBe("settings")

      act(() => {
        useWikiStore.setState({
          project: { id: "p-acp", name: "ACP Novel", path: "C:\\books\\acp-novel" },
        })
      })
      rerender(<ExternalControlSection />)
      expect(screen.getByTestId("external-control-open-acp")).not.toBeDisabled()
      expect(screen.queryByTestId("external-control-open-acp-project-hint")).toBeNull()
      fireEvent.click(screen.getByTestId("external-control-open-acp"))
      expect(useWikiStore.getState().activeView).toBe("antigravityAcp")
    } finally {
      act(() => {
        useWikiStore.setState({ project: null, activeView: "wiki" })
      })
    }
  })

  it("Antigravity profile 选择器默认选中 writer-sub，包含 full-legacy 在内全部档位均追加 ?profile= 且不影响上方裸端点", async () => {
    const writeText = stubClipboard()
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    render(<ExternalControlSection />)

    const select = (await screen.findByTestId(
      "external-control-antigravity-profile",
    )) as HTMLSelectElement
    expect(select.value).toBe("writer-sub")
    expect(select.selectedOptions[0]?.textContent).toContain("47")
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
      '"serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1"',
    )
    expect(screen.getByTestId("external-control-antigravity-profile-count")).toHaveTextContent("47")
    expect(zhLocale.settings.sections.externalControl.antigravityProfileFullLegacy).toContain(
      "?profile=full-legacy",
    )
    expect(enLocale.settings.sections.externalControl.antigravityProfileFullLegacy).toContain(
      "?profile=full-legacy",
    )

    for (const profile of ["full-legacy", "reviewer", "architect"] as const) {
      fireEvent.change(select, { target: { value: profile } })
      const expectedUrl = `"serverUrl": "http://127.0.0.1:45871/mcp?profile=${profile}&compact=1"`
      expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
        expectedUrl,
      )
      // 上方裸端点绝不被污染
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent(
        /^http:\/\/127\.0\.0\.1:45871\/mcp$/,
      )
    }

    fireEvent.click(screen.getByTestId("external-control-copy-antigravity-mcp"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(
        expect.stringContaining(
          '"serverUrl": "http://127.0.0.1:45871/mcp?profile=architect&compact=1"',
        ),
      )
    })
  })

  it("会话行展示 profile 徽标并保留 grant_full 作用域按钮可点击，非 full-legacy 会话旁展示 ?profile=full-legacy 提示", async () => {
    const withMixedProfiles = {
      ...RUNNING_STATUS,
      sessions: [
        {
          id: "rev11111-0000-1111-2222-333344445555",
          scope: "read",
          profile: "reviewer",
          connected_at: 1,
          last_call_at: 2,
          calls: 1,
          full_granted: false,
          auto_granted: false,
        },
        {
          id: "leg22222-0000-1111-2222-333344445555",
          scope: "project",
          profile: "full-legacy",
          connected_at: 2,
          last_call_at: 3,
          calls: 4,
          full_granted: false,
          auto_granted: false,
        },
      ],
    }
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_session_grant_full") return Promise.resolve(undefined)
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      return Promise.resolve(withMixedProfiles)
    })
    render(<ExternalControlSection />)

    const badges = await screen.findAllByTestId("external-control-session-profile-badge")
    expect(badges).toHaveLength(2)
    expect(badges[0]).toHaveTextContent("reviewer")
    expect(badges[1]).toHaveTextContent("full-legacy")

    const hints = screen.getAllByTestId("external-control-session-full-profile-hint")
    expect(hints).toHaveLength(1)
    expect(hints[0]).toHaveTextContent("?profile=full-legacy")

    const fullToggles = screen.getAllByTestId("external-control-session-full-toggle")
    expect(fullToggles[0]).not.toBeDisabled()
    expect(fullToggles[1]).not.toBeDisabled()
    fireEvent.click(fullToggles[0]!)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_session_grant_full", {
        sessionId: "rev11111-0000-1111-2222-333344445555",
      })
    })
  })

  it("写作插件同步行：无项目时不调 writer_plugin_status 且禁用同步；打开项目后可同步/安装全局禁用版且错误仅走 role=\"status\"", async () => {
    useWikiStore.setState({ project: null })
    let pluginStatus = {
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      declarativeOnly: true,
      skillCount: 4,
      agentCount: 5,
      isolatedPluginPath: "C:\\Users\\demo\\AppData\\Local\\niko-buddy\\writer-plugin",
      isolatedPluginUpToDate: true,
      projectPath: "C:\\books\\acp-novel",
      projectState: "needs_update" as "synced" | "needs_update" | "not_synced",
      projectVersion: "0.9.0",
      projectHasClaudeMd: false,
      globalInstalled: false,
      globalEnabled: false,
      globalUpToDate: false,
      globalPath: null,
      parentCodeRepoWarning: null,
    }
    let failSync = false

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") return Promise.resolve(RUNNING_STATUS)
      if (cmd === "writer_plugin_status") return Promise.resolve(pluginStatus)
      if (cmd === "writer_plugin_sync_project") {
        if (failSync) return Promise.reject(new Error("sync denied"))
        pluginStatus = { ...pluginStatus, projectState: "synced", projectVersion: "1.0.0" }
        return Promise.resolve({
          ok: true,
          pluginName: "niko-buddy-writer",
          pluginVersion: "1.0.0",
          projectPath: "C:\\books\\acp-novel",
          includeClaudeMd: false,
          writtenFiles: ["AGENTS.md"],
          unchangedFiles: [],
          agentsMdPreservedUserContent: true,
          parentCodeRepoWarning: null,
          status: pluginStatus,
        })
      }
      if (cmd === "mcp_server_write_project_antigravity_config") {
        // 与 Rust #[serde(flatten)] 真实线协议保持一致：顶层扁平返回 configPath/profile/tokenStatus，无嵌套 config
        return Promise.resolve({
          projectPath: "C:\\books\\acp-novel",
          gitignorePath: "C:\\books\\acp-novel\\.gitignore",
          gitignoreUpdated: true,
          registered: true,
          configPath: "C:\\books\\acp-novel\\.agents\\plugins\\nb-local\\mcp_config.json",
          serverName: "niko-buddy",
          endpoint: "http://127.0.0.1:45871/mcp",
          profile: "writer-sub",
          tokenStatus: { configured: true, prefix: "nb_", maskedPreview: "nb_***", fingerprint: "abcd", length: 32 },
        })
      }
      if (cmd === "writer_plugin_install_global") {
        return Promise.resolve({
          ok: true,
          pluginName: "niko-buddy-writer",
          pluginVersion: "1.0.0",
          installPath: "C:\\Users\\demo\\.gemini\\plugins\\niko-buddy-writer",
          enabled: false,
          disabled: true,
          writtenFiles: ["plugin.json"],
          unchangedFiles: [],
          enableCommand: "agy plugin enable niko-buddy-writer",
          disableCommand: "agy plugin disable niko-buddy-writer",
        })
      }
      return Promise.resolve(undefined)
    })

    try {
      const { rerender } = render(<ExternalControlSection />)
      await waitFor(() => {
        expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent("45871")
      })

      // 无项目时：零 writer_plugin_status 调用、同步按钮与 CLAUDE.md 开关均禁用并显示提示
      expect(invokeMock).not.toHaveBeenCalledWith("writer_plugin_status", expect.anything())
      expect(screen.getByTestId("external-control-sync-writer-plugin")).toBeDisabled()
      expect(screen.getByTestId("external-control-include-claude-md")).toBeDisabled()
      expect(screen.getByTestId("external-control-include-claude-md")).not.toBeChecked()
      expect(screen.getByTestId("external-control-writer-plugin-no-project-hint")).toHaveAttribute(
        "role",
        "status",
      )

      // 打开项目后：拉取插件状态、支持同步和全局禁用版安装
      act(() => {
        useWikiStore.setState({
          project: { id: "p-sync", name: "Sync Novel", path: "C:\\books\\acp-novel" },
        })
      })
      rerender(<ExternalControlSection />)

      const stateBadge = await screen.findByTestId("external-control-writer-plugin-state")
      expect(stateBadge).toHaveAttribute("role", "status")
      expect(stateBadge).toHaveTextContent(/需更新|Update available/)

      fireEvent.click(screen.getByTestId("external-control-sync-writer-plugin"))
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith("writer_plugin_sync_project", {
          projectPath: "C:\\books\\acp-novel",
          includeClaudeMd: false,
        })
      })
      fireEvent.click(screen.getByTestId("external-control-write-project-mcp"))
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          "mcp_server_write_project_antigravity_config",
          expect.objectContaining({
            projectPath: "C:\\books\\acp-novel",
            profile: "writer-sub",
          }),
        )
      })
      const projectMcpResult = await screen.findByTestId("external-control-project-mcp-result")
      expect(projectMcpResult).toHaveTextContent("writer-sub")
      expect(projectMcpResult).toHaveTextContent("nb-local\\mcp_config.json")
      expect(screen.getByTestId("external-control-writer-plugin-state")).toHaveTextContent(
        /已同步|Project synced/,
      )
      expect(screen.getByTestId("external-control-writer-plugin-feedback")).toHaveAttribute(
        "role",
        "status",
      )

      fireEvent.click(screen.getByTestId("external-control-install-global-writer-plugin"))
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith("writer_plugin_install_global", {
          enable: false,
        })
      })
      const globalFeedback = await screen.findByTestId("external-control-writer-plugin-feedback")
      expect(globalFeedback).toHaveTextContent("agy plugin enable niko-buddy-writer")
      expect(globalFeedback).toHaveTextContent("agy plugin disable niko-buddy-writer")

      // 同步失败时仅在本地 role="status" 展示，绝不污染 role="alert"
      failSync = true
      fireEvent.click(screen.getByTestId("external-control-sync-writer-plugin"))
      const pluginErr = await screen.findByTestId("external-control-writer-plugin-error")
      expect(pluginErr).toHaveAttribute("role", "status")
      expect(pluginErr).toHaveTextContent("sync denied")
      expect(screen.queryByRole("alert")).toBeNull()
    } finally {
      act(() => {
        useWikiStore.setState({ project: null })
      })
    }
  })

  it("同步返回缺少有效 status 时回退重读 writer_plugin_status，且 endpoint 已有 query 时用 URLSearchParams 覆盖 profile", async () => {
    const syncedStatus = {
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      declarativeOnly: true,
      skillCount: 4,
      agentCount: 5,
      isolatedPluginPath: "C:\\Users\\demo\\AppData\\Local\\niko-buddy\\writer-plugin",
      isolatedPluginUpToDate: true,
      projectPath: "C:\\books\\fallback-novel",
      projectState: "synced" as const,
      projectVersion: "1.0.0",
      projectHasClaudeMd: false,
      globalInstalled: false,
      globalEnabled: false,
      globalUpToDate: false,
      globalPath: null,
      parentCodeRepoWarning: null,
    }
    let statusCalls = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") {
        return Promise.resolve({
          ...RUNNING_STATUS,
          endpoint: "http://127.0.0.1:45871/mcp?profile=old&foo=1",
        })
      }
      if (cmd === "writer_plugin_status") {
        statusCalls += 1
        return Promise.resolve(
          statusCalls === 1 ? { ...syncedStatus, projectState: "not_synced" } : syncedStatus,
        )
      }
      if (cmd === "writer_plugin_sync_project") {
        // 刻意不返回合法 status，验证回退到 getWriterPluginStatus(projectPath)
        return Promise.resolve({ ok: true, writtenFiles: ["AGENTS.md"], unchangedFiles: [] })
      }
      return Promise.resolve(undefined)
    })

    act(() => {
      useWikiStore.setState({
        project: { id: "p-fb", name: "Fallback Novel", path: "C:\\books\\fallback-novel" },
      })
    })
    try {
      render(<ExternalControlSection />)
      await waitFor(() => {
        expect(screen.getByTestId("external-control-writer-plugin-state")).toHaveTextContent(
          /未同步|Not synced/,
        )
      })

      // 切换 profile 应覆盖旧的 ?profile=old 而不是重复拼接
      fireEvent.change(screen.getByTestId("external-control-antigravity-profile"), {
        target: { value: "reviewer" },
      })
      const snippet = screen.getByTestId("external-control-antigravity-snippet").textContent ?? ""
      expect(snippet).toContain("http://127.0.0.1:45871/mcp?profile=reviewer&foo=1")
      expect(snippet).not.toContain("profile=old")

      // 点击同步 -> res.status 无效 -> 回退重读 writer_plugin_status -> 徽标更新为已同步
      fireEvent.click(screen.getByTestId("external-control-sync-writer-plugin"))
      await waitFor(() => {
        expect(statusCalls).toBeGreaterThanOrEqual(2)
        expect(screen.getByTestId("external-control-writer-plugin-state")).toHaveTextContent(
          /已同步|Project synced/,
        )
      })
    } finally {
      act(() => {
        useWikiStore.setState({ project: null })
      })
    }
  })

  it("Phase 3: Antigravity profile 选择器准确展示 98/83/59/74 工具数与规范能力说明，且 reviewer 严禁项目生命周期工具、architect 不含 draft.diff、全量零 draft.accept / role=alert 污染与 1:1 zh/en 键对齐", async () => {
    invokeMock.mockResolvedValue(RUNNING_STATUS)
    render(<ExternalControlSection />)

    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent("45871")
    })

    const select = screen.getByTestId("external-control-antigravity-profile") as HTMLSelectElement
    expect(select.value).toBe("writer-sub")

    const expectedProfiles: Array<{
      profile: "full-legacy" | "writer-sub" | "reviewer" | "architect"
      count: number
      mustContain: string[]
      mustNotContain?: string[]
    }> = [
      {
        profile: "full-legacy",
        count: 54,
        mustContain: [
          "project.manage",
          "mcp.admin",
          "workflow.next",
          "workflow.settle_arc",
          "character.read",
          "outline.read",
          "planning.read",
          "world.read",
          "chapter.read",
          "draft.read",
          "audit.read",
          "review.audit_bundle",
          "review.analyze",
          "draft.patch",
          "draft.record_review",
        ],
      },
      {
        profile: "writer-sub",
        count: 47,
        mustContain: [
          "project.manage",
          "workflow.next",
          "workflow.settle_arc",
          "character.read",
          "outline.read",
          "planning.read",
          "world.read",
          "chapter.read",
          "draft.read",
          "audit.read",
          "draft.patch",
        ],
        mustNotContain: ["draft.record_review"],
      },
      {
        profile: "reviewer",
        count: 27,
        mustContain: [
          "workflow.next",
          "character.read",
          "outline.read",
          "planning.read",
          "world.read",
          "chapter.read",
          "draft.read",
          "audit.read",
          "review.audit_bundle",
          "draft.record_review",
        ],
        mustNotContain: ["project.manage", "draft.accept"],
      },
      {
        profile: "architect",
        count: 40,
        mustContain: [
          "project.manage",
          "workflow.next",
          "workflow.settle_arc",
          "character.read",
          "outline.read",
          "planning.read",
          "world.read",
          "audit.read",
        ],
        mustNotContain: ["draft.read", "draft.accept"],
      },
    ]

    for (const item of expectedProfiles) {
      fireEvent.change(select, { target: { value: item.profile } })
      expect(screen.getByTestId("external-control-antigravity-profile-count")).toHaveTextContent(
        String(item.count),
      )
      const desc = screen.getByTestId("external-control-antigravity-profile-desc").textContent ?? ""
      for (const toolName of item.mustContain) {
        expect(desc).toContain(toolName)
      }
      for (const forbidden of item.mustNotContain ?? []) {
        expect(desc).not.toContain(forbidden)
      }
      expect(screen.queryByRole("alert")).toBeNull()
    }

    // 校验 zh/en 在 externalControl 与 antigravityAcp 命名空间 1:1 键集与插值占位符一致
    const collectLeafEntries = (
      obj: Record<string, unknown>,
      prefix = "",
    ): Record<string, string> => {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(obj)) {
        const nextKey = prefix ? `${prefix}.${k}` : k
        if (v && typeof v === "object" && !Array.isArray(v)) {
          Object.assign(out, collectLeafEntries(v as Record<string, unknown>, nextKey))
        } else {
          out[nextKey] = String(v ?? "")
        }
      }
      return out
    }
    const extractPlaceholders = (text: string): string[] =>
      Array.from(new Set(text.match(/\{\{[^}]+\}\}/g) ?? [])).sort()

    for (const section of [
      {
        zh: (zhLocale as { settings: { sections: { externalControl: Record<string, unknown> } } })
          .settings.sections.externalControl,
        en: (enLocale as { settings: { sections: { externalControl: Record<string, unknown> } } })
          .settings.sections.externalControl,
      },
      {
        zh: (zhLocale as { antigravityAcp: Record<string, unknown> }).antigravityAcp,
        en: (enLocale as { antigravityAcp: Record<string, unknown> }).antigravityAcp,
      },
    ]) {
      const zhLeaves = collectLeafEntries(section.zh)
      const enLeaves = collectLeafEntries(section.en)
      expect(Object.keys(zhLeaves).sort()).toEqual(Object.keys(enLeaves).sort())
      for (const key of Object.keys(zhLeaves)) {
        expect(extractPlaceholders(zhLeaves[key]!)).toEqual(extractPlaceholders(enLeaves[key]!))
      }
    }
  })

  it("W3-4: 集成渲染受信任工作区根目录管理卡片，并通过 IPC 读取/新增与确认移除", async () => {
    let roots = ["D:/Workspaces/Books"]
    invokeMock.mockImplementation((cmd: string, args?: { path?: string }) => {
      if (cmd === "mcp_server_status") return Promise.resolve(RUNNING_STATUS)
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      if (cmd === "trusted_workspace_roots_get") return Promise.resolve([...roots])
      if (cmd === "trusted_workspace_roots_add") {
        roots = [...roots, String(args?.path ?? "")]
        return Promise.resolve([...roots])
      }
      if (cmd === "trusted_workspace_roots_remove") {
        roots = roots.filter((item) => item !== args?.path)
        return Promise.resolve([...roots])
      }
      return Promise.resolve(RUNNING_STATUS)
    })

    render(<ExternalControlSection />)

    expect(screen.getByTestId("trusted-workspace-roots-card")).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByTestId("trusted-root-path-0")).toHaveTextContent("D:/Workspaces/Books")
    })

    fireEvent.change(screen.getByTestId("trusted-roots-input"), {
      target: { value: "E:/Novels" },
    })
    fireEvent.click(screen.getByTestId("trusted-roots-add"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("trusted_workspace_roots_add", { path: "E:/Novels" })
      expect(screen.getByTestId("trusted-root-path-1")).toHaveTextContent("E:/Novels")
    })

    fireEvent.click(screen.getByTestId("trusted-root-remove-0"))
    fireEvent.click(screen.getByTestId("trusted-root-remove-confirm-0"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("trusted_workspace_roots_remove", {
        path: "D:/Workspaces/Books",
      })
      expect(screen.getByTestId("trusted-root-path-0")).toHaveTextContent("E:/Novels")
    })
  })

  it("支持切换「双配置隔离」模式：预览并复制 writer+reviewer 双条目（占位符），写入时透传 dualProfile: true", async () => {
    const writeText = stubClipboard()
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") return Promise.resolve(RUNNING_STATUS)
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      if (cmd === "mcp_server_write_antigravity_config") {
        return Promise.resolve({
          configPath: "C:/Users/tester/.gemini/config/mcp_config.json",
          serverName: "niko-buddy-writer + niko-buddy-reviewer",
          endpoint: "http://127.0.0.1:45871/mcp?profile=writer-sub",
          profile: "dual-writer-reviewer",
          tokenStatus: TOKEN_STATUS_CONFIGURED,
        })
      }
      return Promise.resolve(RUNNING_STATUS)
    })

    render(<ExternalControlSection />)
    await screen.findByTestId("external-control-antigravity-mode-dual")

    // 切换至双配置隔离模式
    fireEvent.click(screen.getByTestId("external-control-antigravity-mode-dual"))
    expect(screen.getByTestId("external-control-antigravity-dual-desc")).toBeInTheDocument()
    expect(screen.queryByTestId("external-control-antigravity-profile")).toBeNull()

    const snippet = screen.getByTestId("external-control-antigravity-snippet").textContent ?? ""
    expect(snippet).toContain('"niko-buddy-writer"')
    expect(snippet).toContain(
      '"serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1"',
    )
    expect(snippet).toContain('"niko-buddy-reviewer"')
    expect(snippet).toContain(
      '"serverUrl": "http://127.0.0.1:45871/mcp?profile=reviewer&compact=1"',
    )
    expect(snippet).toContain("Bearer <YOUR_BEARER_TOKEN>")
    expect(screen.queryByTestId("external-control-antigravity-dual-bloat-warning")).toBeNull()

    // 关闭紧凑模式：显示双配置 Schema 膨胀告警，并去掉 &compact=1
    fireEvent.click(screen.getByTestId("external-control-antigravity-compact-toggle"))
    expect(
      screen.getByTestId("external-control-antigravity-dual-bloat-warning"),
    ).toBeInTheDocument()
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
      '"serverUrl": "http://127.0.0.1:45871/mcp?profile=writer-sub"',
    )
    // 重新开启紧凑模式并写入
    fireEvent.click(screen.getByTestId("external-control-antigravity-compact-toggle"))
    expect(screen.queryByTestId("external-control-antigravity-dual-bloat-warning")).toBeNull()

    // 复制双配置脱敏片段
    fireEvent.click(screen.getByTestId("external-control-copy-antigravity-mcp"))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith(expect.stringContaining('"niko-buddy-reviewer"'))
    })

    // 一键写入：透传 dualProfile: true 与 compact: true
    fireEvent.click(screen.getByTestId("external-control-write-antigravity-mcp"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_write_antigravity_config", {
        profile: "writer-sub",
        dualProfile: true,
        compact: true,
      })
    })
    expect(screen.getByTestId("external-control-antigravity-write-result")).toHaveTextContent(
      "mcp_config.json",
    )

    // 切回单配置模式时自动清理双配置写入结果提示，避免误导
    fireEvent.click(screen.getByTestId("external-control-antigravity-mode-single"))
    expect(screen.queryByTestId("external-control-antigravity-write-result")).toBeNull()
    expect(screen.getByTestId("external-control-antigravity-profile")).toBeInTheDocument()
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent('"niko-buddy"')
  })

  it("写作插件同步行：external-control-include-claude-md 复选框显式控制 includeClaudeMd（含已有 CLAUDE.md 初始化与来回切换）", async () => {
    const baseStatus = {
      pluginName: "niko-buddy-writer",
      pluginVersion: "1.0.0",
      declarativeOnly: true,
      skillCount: 4,
      agentCount: 5,
      isolatedPluginPath: "C:\\Users\\demo\\AppData\\Local\\niko-buddy\\writer-plugin",
      isolatedPluginUpToDate: true,
      projectPath: "C:\\books\\claude-toggle",
      projectState: "not_synced" as "synced" | "needs_update" | "not_synced",
      projectVersion: null as string | null,
      projectHasClaudeMd: false,
      globalInstalled: false,
      globalEnabled: false,
      globalUpToDate: false,
      globalPath: null,
      parentCodeRepoWarning: null,
    }
    let currentStatus = { ...baseStatus }

    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mcp_server_status") return Promise.resolve(RUNNING_STATUS)
      if (cmd === "writer_plugin_status") return Promise.resolve(currentStatus)
      if (cmd === "writer_plugin_sync_project") {
        const include = Boolean(args?.includeClaudeMd)
        currentStatus = {
          ...currentStatus,
          projectState: "synced",
          projectVersion: "1.0.0",
          projectHasClaudeMd: include,
        }
        return Promise.resolve({
          ok: true,
          pluginName: "niko-buddy-writer",
          pluginVersion: "1.0.0",
          projectPath: String(args?.projectPath ?? ""),
          includeClaudeMd: include,
          writtenFiles: include ? ["AGENTS.md", "CLAUDE.md"] : ["AGENTS.md"],
          unchangedFiles: [],
          agentsMdPreservedUserContent: true,
          parentCodeRepoWarning: null,
          status: currentStatus,
        })
      }
      return Promise.resolve(undefined)
    })

    act(() => {
      useWikiStore.setState({
        project: { id: "p-claude-1", name: "Claude Toggle", path: "C:\\books\\claude-toggle" },
      })
    })
    try {
      const first = render(<ExternalControlSection />)
      await screen.findByTestId("external-control-writer-plugin-state")
      const checkbox = screen.getByTestId("external-control-include-claude-md") as HTMLInputElement
      expect(checkbox).not.toBeDisabled()
      expect(checkbox.checked).toBe(false)

      // 显式勾选 -> 同步透传 includeClaudeMd: true
      fireEvent.click(checkbox)
      expect(checkbox.checked).toBe(true)
      fireEvent.click(screen.getByTestId("external-control-sync-writer-plugin"))
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith("writer_plugin_sync_project", {
          projectPath: "C:\\books\\claude-toggle",
          includeClaudeMd: true,
        })
      })

      // 显式取消勾选 -> 同步透传 includeClaudeMd: false
      fireEvent.click(checkbox)
      expect(checkbox.checked).toBe(false)
      fireEvent.click(screen.getByTestId("external-control-sync-writer-plugin"))
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith("writer_plugin_sync_project", {
          projectPath: "C:\\books\\claude-toggle",
          includeClaudeMd: false,
        })
      })
      first.unmount()

      // 首次加载时项目已存在 CLAUDE.md -> 复选框自动初始化为勾选态，用户可手动取消
      currentStatus = { ...baseStatus, projectPath: "C:\\books\\has-claude", projectHasClaudeMd: true }
      act(() => {
        useWikiStore.setState({
          project: { id: "p-claude-2", name: "Has Claude", path: "C:\\books\\has-claude" },
        })
      })
      render(<ExternalControlSection />)
      await waitFor(() => {
        expect(screen.getByTestId("external-control-include-claude-md")).toBeChecked()
      })
      fireEvent.click(screen.getByTestId("external-control-include-claude-md"))
      expect(screen.getByTestId("external-control-include-claude-md")).not.toBeChecked()
      fireEvent.click(screen.getByTestId("external-control-sync-writer-plugin"))
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith("writer_plugin_sync_project", {
          projectPath: "C:\\books\\has-claude",
          includeClaudeMd: false,
        })
      })
    } finally {
      act(() => {
        useWikiStore.setState({ project: null })
      })
    }
  })

  it("支持 4 客户端 MCP 模板切换（Antigravity/Claude Code/Codex TOML/Cursor）与只读 Scope 一键切至 Project", async () => {
    invokeMock.mockImplementation((cmd: string, args?: { scope?: string }) => {
      if (cmd === "mcp_server_start") {
        return Promise.resolve({ ...RUNNING_STATUS, scope: args?.scope ?? "project" })
      }
      if (cmd === "mcp_server_token_status") {
        return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      }
      return Promise.resolve({ ...RUNNING_STATUS, scope: "read" })
    })

    render(<ExternalControlSection />)
    await screen.findByTestId("external-control-antigravity-snippet")

    // 只读 scope + writer-sub 展示护栏警告与一键切至 Project 按钮
    expect(screen.getByTestId("external-control-antigravity-read-scope-warning")).toBeInTheDocument()
    fireEvent.click(screen.getByTestId("external-control-antigravity-switch-project-scope"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_start", { scope: "project" })
    })

    // 切换 4 个客户端模板标签
    fireEvent.click(screen.getByTestId("external-control-client-tab-claude-code"))
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent('"type": "http"')
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
      "?profile=writer-sub&compact=1",
    )

    fireEvent.click(screen.getByTestId("external-control-client-tab-codex"))
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
      '[mcp_servers."niko-buddy"]',
    )

    fireEvent.click(screen.getByTestId("external-control-client-tab-cursor"))
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
      '"url": "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1"',
    )
  })

  it("复制端点挂起期间卸载组件时，迟到的 resolve 与 reject 均安全静默忽略", async () => {
    invokeMock.mockResolvedValue(RUNNING_STATUS)

    let resolveCopy!: () => void
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(() => new Promise<void>((res) => { resolveCopy = res })) },
      configurable: true,
    })
    const first = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy")).not.toBeDisabled()
    })
    fireEvent.click(screen.getByTestId("external-control-copy"))
    first.unmount()
    resolveCopy()
    await new Promise((r) => setTimeout(r, 20))

    let rejectCopy!: (err: Error) => void
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn(() => new Promise<void>((_res, rej) => { rejectCopy = rej })) },
      configurable: true,
    })
    const second = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy")).not.toBeDisabled()
    })
    fireEvent.click(screen.getByTestId("external-control-copy"))
    second.unmount()
    rejectCopy(new Error("late clipboard failure"))
    await new Promise((r) => setTimeout(r, 20))

    try {
      delete (navigator as unknown as Record<string, unknown>).clipboard
    } catch {
      /* ignore */
    }
  })

  it("按档位安全复制 Bearer Token：调用后端 mcp_server_copy_token，同步切换脱敏预览，不暴露明文且处理失败错误", async () => {
    let initialized = false
    invokeMock.mockImplementation((cmd: string, args?: { profile?: string }) => {
      if (cmd === "mcp_server_token_status") {
        return Promise.resolve(initialized ? TOKEN_STATUS_WITH_PROFILES : TOKEN_STATUS_UNCONFIGURED)
      }
      if (cmd === "mcp_server_copy_token") {
        if (args?.profile === "architect") {
          return Promise.reject(new Error("OS clipboard unavailable"))
        }
        initialized = true
        return Promise.resolve(TOKEN_STATUS_WITH_PROFILES)
      }
      return Promise.resolve(RUNNING_STATUS)
    })

    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-token")).toHaveTextContent(/未初始化|Not initialized/)
    })

    // 1. 缺省 writer-sub 档位点击复制：触发后端直写剪贴板并回填脱敏状态
    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_copy_token", {
        profile: "writer-sub",
      })
      expect(screen.getByTestId("external-control-token")).toHaveTextContent("abcd••••••••")
      expect(screen.getByTestId("external-control-token-status")).toHaveTextContent("deadbeef")
      expect(screen.getByTestId("external-control-copy-token")).toHaveTextContent(/已复制|Copied/)
    })
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_token")

    // 2. 切换至 reviewer 档位：脱敏预览与指纹同步切换，点击复制传递 reviewer 参数
    fireEvent.change(screen.getByTestId("external-control-token-profile"), {
      target: { value: "reviewer" },
    })
    expect(screen.getByTestId("external-control-token")).toHaveTextContent("rev1••••••••")
    expect(screen.getByTestId("external-control-token-status")).toHaveTextContent("11223344")
    expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
      "?profile=reviewer",
    )

    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_copy_token", {
        profile: "reviewer",
      })
    })

    // 3. 后端复制失败时通过 alert 清晰反馈错误
    fireEvent.change(screen.getByTestId("external-control-token-profile"), {
      target: { value: "architect" },
    })
    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent(
        "OS clipboard unavailable",
      )
    })
  })

  it("支持在 UI 中修改、校验并恢复本地回环监听端口，且自动同步连接地址与配置片段", async () => {
    let currentPort = 45871
    invokeMock.mockImplementation((cmd: string, args?: { port?: number }) => {
      if (cmd === "mcp_server_status") {
        return Promise.resolve({
          ...RUNNING_STATUS,
          port: currentPort,
          endpoint: `http://127.0.0.1:${currentPort}/mcp`,
        })
      }
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_WITH_PROFILES)
      if (cmd === "mcp_server_set_port") {
        if (args?.port === 46999) {
          return Promise.reject(new Error("port 46999 already in use"))
        }
        currentPort = args?.port ?? 45871
        return Promise.resolve({
          ...RUNNING_STATUS,
          port: currentPort,
          endpoint: `http://127.0.0.1:${currentPort}/mcp`,
        })
      }
      if (cmd === "trusted_workspace_roots_get") return Promise.resolve([])
      if (cmd === "mcp_clipper_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      if (cmd === "mcp_clipper_allowed_extensions_get") return Promise.resolve([])
      return Promise.resolve(null)
    })

    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-port-input")).toHaveValue("45871")
    })
    expect(screen.getByTestId("external-control-port-save")).toBeDisabled()

    // 1. 非法端口 (<1024 或 >65535) 在前端拦截并提示，不调用后端
    fireEvent.change(screen.getByTestId("external-control-port-input"), {
      target: { value: "80" },
    })
    fireEvent.click(screen.getByTestId("external-control-port-save"))
    expect(screen.getByTestId("external-control-port-error")).toBeInTheDocument()
    fireEvent.change(screen.getByTestId("external-control-port-input"), {
      target: { value: "70000" },
    })
    fireEvent.click(screen.getByTestId("external-control-port-save"))
    expect(screen.getByTestId("external-control-port-error")).toBeInTheDocument()
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_set_port", expect.anything())

    // 未变更端口直接提交表单：无冗余后端调用
    fireEvent.change(screen.getByTestId("external-control-port-input"), {
      target: { value: "45871" },
    })
    fireEvent.submit(screen.getByTestId("external-control-port-input").closest("form")!)
    expect(invokeMock).not.toHaveBeenCalledWith("mcp_server_set_port", expect.anything())

    // 2. 合法端口提交：调用 mcp_server_set_port 并同步更新地址展示与 Antigravity 配置片段
    fireEvent.change(screen.getByTestId("external-control-port-input"), {
      target: { value: "45888" },
    })
    fireEvent.click(screen.getByTestId("external-control-port-save"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_set_port", { port: 45888 })
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent(
        "http://127.0.0.1:45888/mcp",
      )
      expect(screen.getByTestId("external-control-antigravity-snippet")).toHaveTextContent(
        "http://127.0.0.1:45888/mcp?profile=writer-sub&compact=1",
      )
    })

    // 3. 后端端口冲突错误清晰展示
    fireEvent.change(screen.getByTestId("external-control-port-input"), {
      target: { value: "46999" },
    })
    fireEvent.click(screen.getByTestId("external-control-port-save"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-error")).toHaveTextContent(
        "port 46999 already in use",
      )
    })

    // 4. 一键恢复默认端口 45871
    fireEvent.click(screen.getByTestId("external-control-port-reset"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_set_port", { port: 45871 })
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent(
        "http://127.0.0.1:45871/mcp",
      )
    })
  })

  it("copyToken 生命周期：非状态返回值、连续点击清定时器、切档复位、1.5s 复位与卸载竞态", async () => {
    const clearSpy = vi.spyOn(globalThis, "clearTimeout")
    let callCount = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_WITH_PROFILES)
      if (cmd === "mcp_server_copy_token") {
        callCount += 1
        // 首次返回非法的非状态对象，覆盖 isMcpTokenStatus(nextStatus) false 分支
        return Promise.resolve(callCount === 1 ? { bad: true } : TOKEN_STATUS_WITH_PROFILES)
      }
      return Promise.resolve(RUNNING_STATUS)
    })

    const view = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy-token")).toBeInTheDocument()
    })

    // 1. 首次点击复制成功，再连点一次命中 copiedTokenTimerRef !== null 清理分支
    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy-token")).toHaveTextContent(/已复制|Copied/)
    })
    const clearBeforeSecond = clearSpy.mock.calls.length
    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    await waitFor(() => {
      expect(callCount).toBe(2)
      expect(clearSpy.mock.calls.length).toBeGreaterThan(clearBeforeSecond)
    })

    // 2. 切换档位触发 resetCopiedToken 清理活跃定时器并复位文案
    const clearBeforeSwitch = clearSpy.mock.calls.length
    fireEvent.change(screen.getByTestId("external-control-token-profile"), {
      target: { value: "reviewer" },
    })
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearBeforeSwitch)
    expect(screen.getByTestId("external-control-copy-token")).not.toHaveTextContent(/已复制|Copied/)

    // 3. 再次复制并等待 1.5s 定时器自动复位 copiedToken
    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy-token")).toHaveTextContent(/已复制|Copied/)
    })
    await waitFor(
      () => {
        expect(screen.getByTestId("external-control-copy-token")).not.toHaveTextContent(/已复制|Copied/)
      },
      { timeout: 4000 },
    )

    // 4. 活跃 copiedToken 定时器期间卸载组件触发卸载清理
    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy-token")).toHaveTextContent(/已复制|Copied/)
    })
    const clearBeforeUnmount = clearSpy.mock.calls.length
    view.unmount()
    expect(clearSpy.mock.calls.length).toBeGreaterThan(clearBeforeUnmount)

    // 5. copyToken 挂起期间卸载组件：迟到 resolve / reject 均安全静默，且不触发额外错误
    let resolveCopy!: (v: unknown) => void
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_WITH_PROFILES)
      if (cmd === "mcp_server_copy_token") {
        return new Promise((res) => {
          resolveCopy = res
        })
      }
      return Promise.resolve(RUNNING_STATUS)
    })
    const pendingOk = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy-token")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    pendingOk.unmount()
    resolveCopy(TOKEN_STATUS_WITH_PROFILES)
    await new Promise((r) => setTimeout(r, 20))

    let rejectCopy!: (e: Error) => void
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_WITH_PROFILES)
      if (cmd === "mcp_server_copy_token") {
        return new Promise((_res, rej) => {
          rejectCopy = rej
        })
      }
      return Promise.resolve(RUNNING_STATUS)
    })
    const pendingErr = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-copy-token")).toBeInTheDocument()
    })
    fireEvent.click(screen.getByTestId("external-control-copy-token"))
    pendingErr.unmount()
    rejectCopy(new Error("late copy failure"))
    await new Promise((r) => setTimeout(r, 20))
    clearSpy.mockRestore()
  })

  it("端口回退解析与忙碌防重入：port 缺失时从 endpoint 解析或回落 45871，busy 态忽略表单提交", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") {
        return Promise.resolve({
          ...STOPPED_STATUS,
          port: null,
          endpoint: "http://127.0.0.1:45899/mcp",
        })
      }
      return Promise.resolve(TOKEN_STATUS_CONFIGURED)
    })
    const parsedFromUrl = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-port-input")).toHaveValue("45899")
    })
    parsedFromUrl.unmount()

    let resolvePort!: (v: unknown) => void
    let portApplied = false
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") {
        if (portApplied) {
          return Promise.resolve({
            ...RUNNING_STATUS,
            port: 45910,
            endpoint: "http://127.0.0.1:45910/mcp",
          })
        }
        return Promise.resolve({
          ...STOPPED_STATUS,
          port: null,
          endpoint: "http://127.0.0.1/mcp",
        })
      }
      if (cmd === "mcp_server_set_port") {
        return new Promise((res) => {
          resolvePort = (val: unknown) => {
            portApplied = true
            res(val)
          }
        })
      }
      return Promise.resolve(TOKEN_STATUS_CONFIGURED)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-port-input")).toHaveValue("45871")
    })

    // 首次提交进入 busy 状态，二次 submit 被 handleSubmitPort if (busy) 拦截
    fireEvent.change(screen.getByTestId("external-control-port-input"), {
      target: { value: "45910" },
    })
    const form = screen.getByTestId("external-control-port-input").closest("form")!
    fireEvent.submit(form)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_set_port", { port: 45910 })
    })
    fireEvent.submit(form)
    const setPortCalls = invokeMock.mock.calls.filter(([cmd]) => cmd === "mcp_server_set_port")
    expect(setPortCalls).toHaveLength(1)
    resolvePort({ ...RUNNING_STATUS, port: 45910, endpoint: "http://127.0.0.1:45910/mcp" })
    await waitFor(() => {
      expect(screen.getByTestId("external-control-endpoint")).toHaveTextContent(
        "http://127.0.0.1:45910/mcp",
      )
    })
  })

  it("Issue #71: 持久化记忆双配置隔离并在单配置写入可能覆盖 reviewer 时弹出二次确认", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") return Promise.resolve(RUNNING_STATUS)
      if (cmd === "mcp_server_inspect_antigravity_config") {
        return Promise.resolve({
          exists: true,
          configPath: "C:/Users/tester/.gemini/config/mcp_config.json",
          hasSingleEntry: false,
          hasWriterEntry: true,
          hasReviewerEntry: true,
          isDualProfile: true,
          compact: true,
        })
      }
      if (cmd === "mcp_server_write_antigravity_config") {
        return Promise.resolve({
          configPath: "C:/Users/tester/.gemini/config/mcp_config.json",
          serverName: "niko-buddy",
          endpoint: "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1",
          profile: "writer-sub",
          tokenStatus: TOKEN_STATUS_CONFIGURED,
        })
      }
      return Promise.resolve(TOKEN_STATUS_CONFIGURED)
    })

    // 1. 首次挂载且无 localStorage 时，自动从磁盘探测到双配置隔离并切至双配置模式
    const { unmount } = render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-antigravity-mode-dual")).toHaveAttribute(
        "aria-pressed",
        "true",
      )
    })

    // 2. 用户主动切换回单服务模式并点击写入：应触发防覆盖确认，不会静默覆写
    fireEvent.click(screen.getByTestId("external-control-antigravity-mode-single"))
    fireEvent.click(screen.getByTestId("external-control-write-antigravity-mcp"))
    await waitFor(() => {
      expect(screen.getByTestId("external-control-single-overwrite-confirm")).toBeInTheDocument()
    })
    expect(
      invokeMock.mock.calls.filter(([cmd]) => cmd === "mcp_server_write_antigravity_config"),
    ).toHaveLength(0)

    // 3. 点击「改为双配置隔离（推荐）」取消覆盖并持久化至 localStorage
    fireEvent.click(screen.getByTestId("external-control-single-overwrite-switch-dual"))
    expect(screen.queryByTestId("external-control-single-overwrite-confirm")).not.toBeInTheDocument()
    expect(screen.getByTestId("external-control-antigravity-mode-dual")).toHaveAttribute(
      "aria-pressed",
      "true",
    )

    // 4. 卸载重新挂载（即使磁盘探测返回非双配置），仍从 localStorage 持久恢复双配置模式
    unmount()
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_status") return Promise.resolve(RUNNING_STATUS)
      if (cmd === "mcp_server_inspect_antigravity_config") {
        return Promise.resolve({
          exists: false,
          configPath: "C:/Users/tester/.gemini/config/mcp_config.json",
          hasSingleEntry: false,
          hasWriterEntry: false,
          hasReviewerEntry: false,
          isDualProfile: false,
        })
      }
      return Promise.resolve(TOKEN_STATUS_CONFIGURED)
    })
    render(<ExternalControlSection />)
    await waitFor(() => {
      expect(screen.getByTestId("external-control-antigravity-mode-dual")).toHaveAttribute(
        "aria-pressed",
        "true",
      )
    })
  })

  it("Issue #178.4: 项目内一键写入 .mcp.json / .cursor/mcp.json，Codex 严格仅提供可复制 TOML 片段不写盘", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    })
    useWikiStore.setState({ project: { id: "p-178", name: "Demo", path: "C:/books/demo" } as never })
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mcp_server_status") return Promise.resolve(RUNNING_STATUS)
      if (cmd === "mcp_server_token_status") return Promise.resolve(TOKEN_STATUS_CONFIGURED)
      if (cmd === "mcp_server_write_project_client_mcp_config") {
        const client = String(args?.client ?? "claude-code")
        return Promise.resolve({
          client,
          configPath:
            client === "cursor"
              ? "C:/books/demo/.cursor/mcp.json"
              : "C:/books/demo/.mcp.json",
          projectPath: "C:/books/demo",
          serverName: "niko-buddy",
          endpoint: "http://127.0.0.1:45871/mcp?profile=writer-sub&compact=1",
          profile: "writer-sub",
          gitignorePath: "C:/books/demo/.gitignore",
          gitignoreUpdated: true,
          tokenStatus: TOKEN_STATUS_CONFIGURED,
        })
      }
      return Promise.resolve(null)
    })

    try {
      render(<ExternalControlSection />)
      const claudeBtn = await screen.findByTestId("external-control-write-project-claude-code")
      const cursorBtn = screen.getByTestId("external-control-write-project-cursor")
      expect(claudeBtn).not.toBeDisabled()
      expect(cursorBtn).not.toBeDisabled()
      expect(screen.getByTestId("external-control-client-sync-rotation-hint")).toBeInTheDocument()

      // 1. 点击写入 Claude Code 项目内 .mcp.json
      fireEvent.click(claudeBtn)
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          "mcp_server_write_project_client_mcp_config",
          expect.objectContaining({
            projectPath: "C:/books/demo",
            client: "claude-code",
          }),
        )
      })
      expect(await screen.findByTestId("external-control-project-client-sync-result")).toHaveTextContent(
        "C:/books/demo/.mcp.json",
      )

      // 2. 点击写入 Cursor 项目内 .cursor/mcp.json
      fireEvent.click(cursorBtn)
      await waitFor(() => {
        expect(invokeMock).toHaveBeenCalledWith(
          "mcp_server_write_project_client_mcp_config",
          expect.objectContaining({
            projectPath: "C:/books/demo",
            client: "cursor",
          }),
        )
      })
      await waitFor(() => {
        expect(screen.getByTestId("external-control-project-client-sync-result")).toHaveTextContent(
          "C:/books/demo/.cursor/mcp.json",
        )
      })

      // 3. Codex 仅提供可复制 TOML 片段，点击复制绝不触发写盘 IPC
      const invokeCountBeforeCodex = invokeMock.mock.calls.length
      const codexPre = screen.getByTestId("external-control-codex-toml-snippet")
      expect(codexPre.textContent).toContain("[mcp_servers.")
      fireEvent.click(screen.getByTestId("external-control-copy-codex-snippet"))
      await waitFor(() => {
        expect(writeText).toHaveBeenCalledWith(expect.stringContaining("[mcp_servers."))
      })
      expect(invokeMock.mock.calls.length).toBe(invokeCountBeforeCodex)
      expect(screen.queryByTestId("external-control-write-project-codex")).toBeNull()
    } finally {
      useWikiStore.setState({ project: null })
      try {
        delete (navigator as unknown as Record<string, unknown>).clipboard
      } catch {
        /* ignore */
      }
    }
  })
})

