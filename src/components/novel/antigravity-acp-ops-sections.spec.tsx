// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup } from "@testing-library/react"
import type { TFunction } from "i18next"
import type { AcpStatusSnapshot, WriterPluginStatus } from "@/lib/antigravity-acp-client"
import { fireEvent, render, screen } from "@/test-helpers/component-test-utils"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
}))

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>()
  return {
    ...actual,
    isTauri: () => mocks.isTauri(),
  }
})

import {
  AcpCliConnectionCard,
  AcpMcpReadinessStrip,
  AcpWriterPluginCard,
  type AcpMcpReadinessStripProps,
} from "./antigravity-acp-ops-sections"

const tStub = ((key: string, opts?: Record<string, unknown>) =>
  opts && "version" in opts ? `${key}:${String(opts.version)}` : key) as unknown as TFunction

function makeStatus(overrides: Partial<AcpStatusSnapshot> = {}): AcpStatusSnapshot {
  return {
    connected: true,
    activeSessionId: "sess-1",
    workspacePath: "C:/books/novel",
    supportsHttpMcp: true,
    httpMcpEnabled: true,
    attachedLocalMcp: false,
    localMcpStale: false,
    localMcpStaleReason: null,
    localMcpProfile: "writer-sub",
    ...overrides,
  } as AcpStatusSnapshot
}

function makeReadinessProps(
  overrides: Partial<AcpMcpReadinessStripProps> = {},
): AcpMcpReadinessStripProps {
  return {
    activeSessionId: "sess-1",
    allowWriterFullLegacy: false,
    busy: false,
    connected: true,
    displayedMcpProfile: "writer-sub",
    handleMcpProfileChange: vi.fn(),
    handleRebuildSessionWithMcp: vi.fn(async () => {}),
    handleStartLocalMcp: vi.fn(async () => {}),
    handleStartMcpAndRebuildSession: vi.fn(async () => {}),
    isArchitectSlot: false,
    isProfileLockedSlot: false,
    isReviewerSlot: false,
    lastLocalMcpSkipReason: null,
    localMcpProfile: "writer-sub",
    mcpBusy: false,
    mcpProfile: "writer-sub",
    mcpStatus: { running: false, scope: "project", tool_count: 0, port: null, endpoint: "" },
    onAllowWriterFullLegacyChange: vi.fn(),
    openExternalControlSettings: vi.fn(),
    profileChangePending: false,
    prompting: false,
    status: makeStatus(),
    t: tStub,
    workspacePath: "C:/books/novel",
    ...overrides,
  }
}

afterEach(() => {
  cleanup()
  mocks.isTauri.mockReset()
  mocks.isTauri.mockReturnValue(true)
})

describe("antigravity-acp-ops-sections (STD-REV-007 a11y + residual branches)", () => {
  it("AcpCliConnectionCard 覆盖非 Tauri 提示、缺失 version 回退 agy 与工作区输入回调", () => {
    const setWorkspacePath = vi.fn()
    mocks.isTauri.mockReturnValue(false)
    const { rerender } = render(
      <AcpCliConnectionCard
        acpUnsupported={false}
        busy={false}
        connected={false}
        detect={null}
        enableHttpMcp={true}
        handleNewSession={vi.fn(async () => {})}
        handlePickWorkspace={vi.fn(async () => {})}
        prompting={false}
        setEnableHttpMcp={vi.fn()}
        setWorkspacePath={setWorkspacePath}
        t={tStub}
        workspacePath="C:/books/novel"
      />,
    )
    expect(screen.getByText("settings.sections.llm.cliStatus.desktopOnly")).toBeInTheDocument()

    fireEvent.change(screen.getByTestId("acp-workspace-input"), {
      target: { value: "C:/books/next" },
    })
    expect(setWorkspacePath).toHaveBeenCalledWith("C:/books/next")

    mocks.isTauri.mockReturnValue(true)
    rerender(
      <AcpCliConnectionCard
        acpUnsupported={true}
        busy={false}
        connected={false}
        detect={{ installed: true, version: null, path: null, error: null }}
        enableHttpMcp={true}
        handleNewSession={vi.fn(async () => {})}
        handlePickWorkspace={vi.fn(async () => {})}
        prompting={false}
        setEnableHttpMcp={vi.fn()}
        setWorkspacePath={setWorkspacePath}
        t={tStub}
        workspacePath="C:/books/novel"
      />,
    )
    expect(screen.getByTestId("acp-cli-unsupported")).toHaveTextContent(
      "antigravityAcp.cliUnsupported:agy",
    )

    rerender(
      <AcpCliConnectionCard
        acpUnsupported={false}
        busy={false}
        connected={false}
        detect={{ installed: true, version: null, path: null, error: null }}
        enableHttpMcp={true}
        handleNewSession={vi.fn(async () => {})}
        handlePickWorkspace={vi.fn(async () => {})}
        prompting={false}
        setEnableHttpMcp={vi.fn()}
        setWorkspacePath={setWorkspacePath}
        t={tStub}
        workspacePath="C:/books/novel"
      />,
    )
    expect(screen.getByTestId("acp-cli-ready")).toHaveTextContent("antigravityAcp.cliInstalled:agy")
  })

  it("AcpMcpReadinessStrip 对齐 24px 触控高度基线并覆盖跳过挂载、只读启动与过期重建分支", () => {
    const props = makeReadinessProps({
      lastLocalMcpSkipReason: "mcp_server_not_running",
      mcpStatus: { running: false, scope: "project", tool_count: 0, port: null, endpoint: "" },
    })
    const { rerender } = render(<AcpMcpReadinessStrip {...props} />)

    // STD-REV-007：Writer opt-in 复选框标签满足 min-h-6 且复选框为 h-4 w-4 shrink-0
    const checkbox = screen.getByTestId("acp-writer-allow-full-legacy")
    expect(checkbox).toHaveClass("h-4", "w-4", "shrink-0")
    expect(checkbox.closest("label")).toHaveClass("min-h-6")

    fireEvent.click(screen.getByTestId("acp-mcp-start-read-btn"))
    expect(props.handleStartLocalMcp).toHaveBeenCalledWith("read")

    fireEvent.click(screen.getByTestId("acp-mcp-skip-start-btn"))
    expect(props.handleStartLocalMcp).toHaveBeenCalledWith("project")

    // skipReason = http_mcp_disabled → 点击 reconnect 按钮走 handleRebuildSessionWithMcp
    const httpDisabledProps = makeReadinessProps({
      lastLocalMcpSkipReason: "http_mcp_disabled",
      mcpStatus: { running: false, scope: "project", tool_count: 0, port: null, endpoint: "" },
    })
    rerender(<AcpMcpReadinessStrip {...httpDisabledProps} />)
    fireEvent.click(screen.getByTestId("acp-mcp-skip-reconnect-btn"))
    expect(httpDisabledProps.handleRebuildSessionWithMcp).toHaveBeenCalledTimes(1)

    // localMcpStale 且 MCP 仍在运行（非 mcp_server_stopped）→ 点击重建直接走 handleRebuildSessionWithMcp
    const staleRunningProps = makeReadinessProps({
      mcpStatus: { running: true, scope: "project", tool_count: 8, port: 8766, endpoint: "http://127.0.0.1:8766/mcp" },
      status: makeStatus({
        localMcpStale: true,
        localMcpStaleReason: "scope_changed",
      }),
    })
    rerender(<AcpMcpReadinessStrip {...staleRunningProps} />)
    fireEvent.click(screen.getByTestId("acp-mcp-stale-rebuild-btn"))
    expect(staleRunningProps.handleRebuildSessionWithMcp).toHaveBeenCalledTimes(1)

    // unattached 且 httpMcpEnabled = false → 显示 reconnectWithMcp 文案
    const unattachedProps = makeReadinessProps({
      mcpStatus: { running: true, scope: "project", tool_count: 8, port: 8766, endpoint: "http://127.0.0.1:8766/mcp" },
      status: makeStatus({
        attachedLocalMcp: false,
        localMcpStale: false,
        httpMcpEnabled: false,
      }),
    })
    rerender(<AcpMcpReadinessStrip {...unattachedProps} />)
    expect(screen.getByTestId("acp-mcp-unattached-rebuild-btn")).toHaveTextContent(
      "antigravityAcp.mcpStrip.reconnectWithMcp",
    )
  })

  it("AcpWriterPluginCard 渲染 needs_update 告警徽标样式", () => {
    const status: WriterPluginStatus = {
      projectState: "needs_update",
      pluginVersion: "2.47.0",
      skillCount: 12,
      agentCount: 3,
    } as WriterPluginStatus

    render(
      <AcpWriterPluginCard
        globalDisableCommand="cmd-disable"
        globalEnableCommand="cmd-enable"
        globalInstallResult={null}
        handleInstallGlobalWriterPlugin={vi.fn(async () => {})}
        handleSyncProjectWriterPlugin={vi.fn(async () => {})}
        hasProjectPath={true}
        includeClaudeMd={false}
        pluginError={null}
        pluginFeedback={null}
        pluginGlobalBusy={false}
        pluginSyncBusy={false}
        setIncludeClaudeMd={vi.fn()}
        t={tStub}
        writerPluginStatus={status}
      />,
    )

    const badge = screen.getByTestId("acp-writer-plugin-state-badge")
    expect(badge).toHaveTextContent("antigravityAcp.writerPlugin.state.needs_update")
    expect(badge).toHaveClass("border-warning/50")
  })

  it("AcpMcpReadinessStrip supports auto/full scope selection with explicit alertdialog confirmation and per-session temporary Full grant/revoke (#193.4b)", () => {
    const handleStartLocalMcp = vi.fn(async () => {})
    const handleToggleMcpSessionFull = vi.fn(async () => {})
    const props = makeReadinessProps({
      handleStartLocalMcp,
      handleToggleMcpSessionFull,
      mcpStatus: {
        running: true,
        scope: "project",
        tool_count: 54,
        port: 45871,
        endpoint: "http://127.0.0.1:45871/mcp",
        sessions: [
          {
            id: "sess-alpha-1234",
            scope: "project",
            profile: "full-legacy",
            client_name: "antigravity",
            connected_at: 1000,
            last_call_at: 2000,
            calls: 5,
            auto_granted: false,
            full_granted: false,
          },
          {
            id: "sess-beta-5678",
            scope: "project",
            profile: "full-legacy",
            connected_at: 1000,
            last_call_at: 2000,
            calls: 2,
            auto_granted: true,
            full_granted: true,
          },
        ],
      },
    })

    const { rerender } = render(<AcpMcpReadinessStrip {...props} />)

    // Direct switch to auto scope without confirmation gate
    fireEvent.click(screen.getByTestId("acp-mcp-scope-auto"))
    expect(handleStartLocalMcp).toHaveBeenCalledWith("auto")

    // Clicking full opens alertdialog confirmation without immediately invoking start
    handleStartLocalMcp.mockClear()
    fireEvent.click(screen.getByTestId("acp-mcp-scope-full"))
    expect(handleStartLocalMcp).not.toHaveBeenCalled()
    const fullDialog = screen.getByTestId("acp-mcp-full-confirm")
    expect(fullDialog).toHaveAttribute("role", "alertdialog")

    // Cancel closes confirmation without calling handleStartLocalMcp
    fireEvent.click(screen.getByTestId("acp-mcp-full-confirm-cancel"))
    expect(screen.queryByTestId("acp-mcp-full-confirm")).toBeNull()
    expect(handleStartLocalMcp).not.toHaveBeenCalled()

    // Re-open and accept -> calls handleStartLocalMcp("full")
    fireEvent.click(screen.getByTestId("acp-mcp-scope-full"))
    fireEvent.click(screen.getByTestId("acp-mcp-full-confirm-accept"))
    expect(handleStartLocalMcp).toHaveBeenCalledWith("full")

    // Per-session temporary Full grant requires alertdialog confirmation
    const grantBtn = screen.getByTestId("acp-mcp-session-full-toggle-sess-alpha-1234")
    expect(grantBtn).toHaveAttribute("aria-pressed", "false")
    fireEvent.click(grantBtn)
    expect(handleToggleMcpSessionFull).not.toHaveBeenCalled()
    const sessionDialog = screen.getByTestId("acp-mcp-session-full-confirm")
    expect(sessionDialog).toHaveAttribute("role", "alertdialog")
    fireEvent.click(screen.getByTestId("acp-mcp-session-full-confirm-cancel"))
    expect(screen.queryByTestId("acp-mcp-session-full-confirm")).toBeNull()
    fireEvent.click(grantBtn)
    fireEvent.click(screen.getByTestId("acp-mcp-session-full-confirm-accept"))
    expect(handleToggleMcpSessionFull).toHaveBeenCalledWith("sess-alpha-1234", true)

    // Revoking an already granted session executes immediately without confirmation
    const revokeBtn = screen.getByTestId("acp-mcp-session-full-toggle-sess-beta-5678")
    expect(revokeBtn).toHaveAttribute("aria-pressed", "true")
    expect(screen.getByTestId("acp-mcp-session-full-badge-sess-beta-5678")).toBeInTheDocument()
    fireEvent.click(revokeBtn)
    expect(handleToggleMcpSessionFull).toHaveBeenCalledWith("sess-beta-5678", false)

    // Empty sessions hint renders when running with zero connected MCP sessions
    rerender(
      <AcpMcpReadinessStrip
        {...props}
        mcpStatus={{
          running: true,
          scope: "auto",
          tool_count: 54,
          port: 45871,
          endpoint: "http://127.0.0.1:45871/mcp",
          sessions: [],
        }}
      />,
    )
    expect(screen.getByTestId("acp-mcp-session-grants-empty")).toBeInTheDocument()
  })
})
