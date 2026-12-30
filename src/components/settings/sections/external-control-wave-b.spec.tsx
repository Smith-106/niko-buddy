// @vitest-environment jsdom
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ExternalControlProjectMcpPanel } from "./external-control-project-mcp-panel"
import { ExternalControlAutostartRow } from "./external-control-autostart-row"
import { ExternalControlDiagnosticsCard } from "./external-control-diagnostics-card"
import {
  clearMcpAuthBackoff,
  getMcpAuthDiagnostics,
  getMcpAutostartConfig,
  recordFormalCommitGuard,
  setMcpAutostartConfig,
  setMcpServerPort,
  writeProjectAntigravityMcpConfig,
} from "@/commands/mcp-server"

const invokeMock = vi.fn()
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}))

describe("External control Wave B subcomponents", () => {
  afterEach(() => cleanup())

  beforeEach(() => {
    invokeMock.mockReset()
  })

  it("renders project-local MCP panel disabled without project and shows gitignore status when written", () => {
    const onWrite = vi.fn()
    const { rerender } = render(
      <ExternalControlProjectMcpPanel
        projectPath={null}
        busy={false}
        result={null}
        error={null}
        onWriteProjectConfig={onWrite}
      />,
    )
    expect(screen.getByTestId("external-control-write-project-mcp")).toBeDisabled()
    expect(screen.getByTestId("external-control-project-mcp-no-project")).toBeInTheDocument()

    rerender(
      <ExternalControlProjectMcpPanel
        projectPath="C:/books/demo"
        busy={false}
        result={{
          projectPath: "C:/books/demo",
          gitignorePath: "C:/books/demo/.gitignore",
          gitignoreUpdated: true,
          registered: true,
          configPath: "C:/books/demo/.agents/plugins/nb-local/mcp_config.json",
          serverName: "niko-buddy",
          endpoint: "http://127.0.0.1:45871/mcp",
          profile: "writer-sub",
          tokenStatus: { configured: true, prefix: "nb_", maskedPreview: "nb_***", fingerprint: "abcd", length: 32 },
        }}
        error={null}
        onWriteProjectConfig={onWrite}
      />,
    )
    fireEvent.click(screen.getByTestId("external-control-write-project-mcp"))
    expect(onWrite).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId("external-control-project-mcp-result")).toHaveTextContent("writer-sub")
    expect(screen.getByTestId("external-control-project-mcp-gitignore")).toBeInTheDocument()
  })

  it("loads and updates autostart opt-in strictly with read/project scopes", async () => {
    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mcp_server_get_autostart_config") {
        return Promise.resolve({
          enabled: false,
          scope: "read",
          allowedScopes: ["read", "project"],
        })
      }
      if (cmd === "mcp_server_set_autostart_config") {
        return Promise.resolve({
          enabled: args?.enabled,
          scope: args?.scope,
          allowedScopes: ["read", "project"],
        })
      }
      return Promise.resolve(null)
    })

    render(<ExternalControlAutostartRow loadEnabled={true} />)
    const toggle = (await screen.findByTestId("external-control-autostart-toggle")) as HTMLInputElement
    await waitFor(() => expect(toggle).not.toBeDisabled())

    const scopeSelect = screen.getByTestId("external-control-autostart-scope") as HTMLSelectElement
    expect(Array.from(scopeSelect.options).map((o) => o.value)).toEqual(["read", "project"])

    fireEvent.click(toggle)
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_set_autostart_config", {
        enabled: true,
        scope: "read",
      })
    })
  })

  it("renders last-20 diagnostics events and clears backoff buckets", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_get_auth_diagnostics") {
        return Promise.resolve({
          activeBackoffBuckets: 1,
          maxRetryAfterSecs: 15,
          events: [
            {
              timestamp: "2026-12-27T01:00:00Z",
              status: 401,
              outcome: "invalid_token",
              bucket: "loopback",
              tokenFingerprint: "abc123",
              userAgent: "TestClient/1.0",
              retryAfterSecs: 15,
            },
          ],
        })
      }
      if (cmd === "mcp_server_clear_auth_backoff") {
        return Promise.resolve({ clearedBuckets: 1, clearedEvents: 1 })
      }
      return Promise.resolve(null)
    })

    render(<ExternalControlDiagnosticsCard loadEnabled={true} />)
    expect(await screen.findByTestId("external-control-diag-row-0")).toHaveTextContent("abc123")
    fireEvent.click(screen.getByTestId("external-control-diag-clear"))
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_clear_auth_backoff")
    })
    expect(await screen.findByTestId("external-control-diag-feedback")).toBeInTheDocument()
  })

  it("covers project MCP unchanged/error, autostart error/scope/warning, diagnostics errors/empty, and command wrappers", async () => {
    const { rerender } = render(
      <ExternalControlProjectMcpPanel
        projectPath="C:/books/demo"
        busy={true}
        result={{
          projectPath: "C:/books/demo",
          gitignorePath: "C:/books/demo/.gitignore",
          gitignoreUpdated: false,
          registered: false,
          configPath: "C:/books/demo/.agents/plugins/nb-local/mcp_config.json",
          serverName: "niko-buddy",
          endpoint: "http://127.0.0.1:45871/mcp",
          profile: "writer-sub",
          tokenStatus: { configured: true, prefix: "nb_", maskedPreview: "nb_***", fingerprint: "abcd", length: 32 },
        }}
        error="write denied"
        onWriteProjectConfig={vi.fn()}
      />,
    )
    expect(screen.getByTestId("external-control-project-mcp-error")).toHaveTextContent("write denied")
    cleanup()

    invokeMock.mockRejectedValueOnce(new Error("load failed"))
    const autoRender = render(<ExternalControlAutostartRow loadEnabled={true} />)
    expect(await screen.findByTestId("external-control-autostart-error")).toHaveTextContent("load failed")
    autoRender.unmount()

    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mcp_server_get_autostart_config") {
        return Promise.resolve({
          enabled: true,
          scope: "project",
          allowedScopes: ["read", "project"],
          warning: "clamped",
        })
      }
      if (cmd === "mcp_server_set_autostart_config") {
        if (args?.scope === "read") return Promise.reject(new Error("save boom"))
        return Promise.resolve({ enabled: true, scope: args?.scope, allowedScopes: ["read", "project"] })
      }
      return Promise.resolve({ activeBackoffBuckets: 0, maxRetryAfterSecs: 0, events: [] })
    })
    const auto2 = render(<ExternalControlAutostartRow loadEnabled={true} />)
    expect(await auto2.findByTestId("external-control-autostart-warning")).toHaveTextContent("clamped")
    const select = auto2.getByTestId("external-control-autostart-scope")
    fireEvent.change(select, { target: { value: "read" } })
    expect(await auto2.findByTestId("external-control-autostart-error")).toHaveTextContent("save boom")
    auto2.unmount()

    invokeMock.mockRejectedValueOnce(new Error("diag load fail"))
    const d1 = render(<ExternalControlDiagnosticsCard loadEnabled={true} />)
    expect(await d1.findByTestId("external-control-diag-error")).toHaveTextContent("diag load fail")
    d1.unmount()

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_get_auth_diagnostics") {
        return Promise.resolve({
          activeBackoffBuckets: 0,
          maxRetryAfterSecs: 0,
          events: [
            {
              timestamp: "not-a-date",
              status: 429,
              outcome: "backoff",
              bucket: "ext",
              tokenFingerprint: "",
              userAgent: "",
              retryAfterSecs: 5,
            },
          ],
        })
      }
      if (cmd === "mcp_server_clear_auth_backoff") {
        return Promise.reject(new Error("clear fail"))
      }
      return Promise.resolve(null)
    })
    const d2 = render(<ExternalControlDiagnosticsCard loadEnabled={true} />)
    expect(await d2.findByTestId("external-control-diag-row-0")).toHaveTextContent("not-a-date")
    fireEvent.click(d2.getByTestId("external-control-diag-clear"))
    expect(await d2.findByTestId("external-control-diag-error")).toHaveTextContent("clear fail")
    d2.unmount()
    void rerender

    // autostart loadEnabled=false 跳过拉取，以及正常切换 scope 成功保存
    invokeMock.mockClear()
    const autoOff = render(<ExternalControlAutostartRow loadEnabled={false} />)
    expect(invokeMock).not.toHaveBeenCalled()
    autoOff.unmount()

    invokeMock.mockImplementation((cmd: string, args?: Record<string, unknown>) => {
      if (cmd === "mcp_server_get_autostart_config") {
        return Promise.resolve({ enabled: false, scope: "read", allowedScopes: ["read", "project"] })
      }
      if (cmd === "mcp_server_set_autostart_config") {
        return Promise.resolve({ enabled: args?.enabled, scope: args?.scope, allowedScopes: ["read", "project"] })
      }
      return Promise.resolve(null)
    })
    const autoOk = render(<ExternalControlAutostartRow loadEnabled={true} />)
    const scopeOk = (await autoOk.findByTestId("external-control-autostart-scope")) as HTMLSelectElement
    await waitFor(() => expect(scopeOk).not.toBeDisabled())
    fireEvent.change(scopeOk, { target: { value: "project" } })
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("mcp_server_set_autostart_config", {
        enabled: false,
        scope: "project",
      })
    })
    autoOk.unmount()

    // diagnostics loadEnabled=false、空态、合法 ISO 时间戳、点击刷新按钮重拉
    invokeMock.mockClear()
    const dOff = render(<ExternalControlDiagnosticsCard loadEnabled={false} />)
    expect(invokeMock).not.toHaveBeenCalled()
    dOff.unmount()

    let diagCall = 0
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_get_auth_diagnostics") {
        diagCall += 1
        if (diagCall === 1) {
          return Promise.resolve({ activeBackoffBuckets: 0, maxRetryAfterSecs: 0, events: [] })
        }
        return Promise.resolve({
          activeBackoffBuckets: 2,
          maxRetryAfterSecs: 30,
          events: [
            {
              timestamp: "2026-12-27T01:02:03.000Z",
              status: 403,
              outcome: "forbidden",
              bucket: "loopback",
              tokenFingerprint: "ff00aa",
              userAgent: "Agy/1.0",
              retryAfterSecs: 0,
            },
          ],
        })
      }
      return Promise.resolve(null)
    })
    const dEmpty = render(<ExternalControlDiagnosticsCard loadEnabled={true} />)
    expect(await dEmpty.findByTestId("external-control-diag-empty")).toBeInTheDocument()
    fireEvent.click(dEmpty.getByTestId("external-control-diag-refresh"))
    expect(await dEmpty.findByTestId("external-control-diag-row-0")).toHaveTextContent("ff00aa")
    dEmpty.unmount()

    // 命令包装函数全分支覆盖
    invokeMock.mockResolvedValue({ ok: true })
    await writeProjectAntigravityMcpConfig("C:/books/demo", "writer-sub", {
      dualProfile: true,
      compact: true,
    })
    expect(invokeMock).toHaveBeenCalledWith("mcp_server_write_project_antigravity_config", {
      projectPath: "C:/books/demo",
      profile: "writer-sub",
      dualProfile: true,
      compact: true,
    })
    await writeProjectAntigravityMcpConfig("C:/books/demo", "reviewer")
    expect(invokeMock).toHaveBeenCalledWith("mcp_server_write_project_antigravity_config", {
      projectPath: "C:/books/demo",
      profile: "reviewer",
    })
    await writeProjectAntigravityMcpConfig("C:/books/demo", "reviewer", { compact: false })
    expect(invokeMock).toHaveBeenCalledWith("mcp_server_write_project_antigravity_config", {
      projectPath: "C:/books/demo",
      profile: "reviewer",
      compact: false,
    })
    await setMcpServerPort(45872)
    expect(invokeMock).toHaveBeenCalledWith("mcp_server_set_port", { port: 45872 })
    await getMcpAutostartConfig()
    expect(invokeMock).toHaveBeenCalledWith("mcp_server_get_autostart_config")
    await setMcpAutostartConfig(true, "project")
    expect(invokeMock).toHaveBeenCalledWith("mcp_server_set_autostart_config", {
      enabled: true,
      scope: "project",
    })
    await getMcpAuthDiagnostics()
    expect(invokeMock).toHaveBeenCalledWith("mcp_server_get_auth_diagnostics")
    await clearMcpAuthBackoff()
    expect(invokeMock).toHaveBeenCalledWith("mcp_server_clear_auth_backoff")
    await recordFormalCommitGuard({ projectPath: "C:/books/demo", chapterNumber: 1 })
    expect(invokeMock).toHaveBeenCalledWith("mcp_record_formal_commit_guard", {
      projectPath: "C:/books/demo",
      chapterNumber: 1,
      targetRelPath: null,
      tool: null,
      reason: null,
      expectedSha256: null,
    })
    await recordFormalCommitGuard({
      projectPath: "C:/books/demo",
      chapterNumber: 2,
      targetRelPath: "wiki/chapters/002.md",
      tool: "draft.accept",
      reason: "manual",
      expectedSha256: "abc",
    })
    expect(invokeMock).toHaveBeenCalledWith("mcp_record_formal_commit_guard", {
      projectPath: "C:/books/demo",
      chapterNumber: 2,
      targetRelPath: "wiki/chapters/002.md",
      tool: "draft.accept",
      reason: "manual",
      expectedSha256: "abc",
    })
  })

  it("ignores late async responses after unmount in autostart row and diagnostics card", async () => {
    let rejectAuto!: (err: unknown) => void
    let resolveAuto!: (val: unknown) => void
    let rejectDiag!: (err: unknown) => void
    let resolveDiag!: (val: unknown) => void

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_get_autostart_config") {
        return new Promise((_res, rej) => { rejectAuto = rej })
      }
      if (cmd === "mcp_server_get_auth_diagnostics") {
        return new Promise((_res, rej) => { rejectDiag = rej })
      }
      return Promise.resolve(null)
    })
    const a1 = render(<ExternalControlAutostartRow loadEnabled={true} />)
    const d1 = render(<ExternalControlDiagnosticsCard loadEnabled={true} />)
    a1.unmount()
    d1.unmount()
    rejectAuto(new Error("late auto err"))
    rejectDiag(new Error("late diag err"))
    await Promise.resolve()

    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "mcp_server_get_autostart_config") {
        return new Promise((res) => { resolveAuto = res })
      }
      if (cmd === "mcp_server_get_auth_diagnostics") {
        return new Promise((res) => { resolveDiag = res })
      }
      return Promise.resolve(null)
    })
    const a2 = render(<ExternalControlAutostartRow loadEnabled={true} />)
    const d2 = render(<ExternalControlDiagnosticsCard loadEnabled={true} />)
    a2.unmount()
    d2.unmount()
    resolveAuto({ enabled: true, scope: "read", allowedScopes: ["read", "project"] })
    resolveDiag({ activeBackoffBuckets: 0, maxRetryAfterSecs: 0, events: [] })
    await Promise.resolve()
  })
})
