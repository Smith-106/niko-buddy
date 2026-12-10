/** @vitest-environment jsdom */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { McpConfig, McpServerConfig } from "@/lib/mcp/config"
import type { McpStdioRegisteredEntry } from "@/lib/mcp/transport/stdio"

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason?: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const mcpMocks = vi.hoisted(() => {
  const setMcpConfig = vi.fn<(next: McpConfig) => void>()
  return {
    setMcpConfig,
    saveMcpConfig: vi.fn<(next: McpConfig) => Promise<void>>(async () => {}),
    invoke: vi.fn<(cmd: string, args?: unknown) => Promise<unknown>>(async () => []),
    requestConfirm: vi.fn<(msg: string) => Promise<boolean>>(async () => true),
    testConnection: vi.fn<(id: string) => Promise<{ status: "ok" | "error"; toolCount: number; message: string }>>(),
    closeAll: vi.fn<() => Promise<void>>(async () => {}),
    omitMergeRemoteTools: false,
    mergeRemoteTools: vi.fn<(id: string, tools: McpServerConfig["tools"]) => McpServerConfig["tools"]>(
      (_id, tools) => tools,
    ),
    state: {
      mcpConfig: { servers: [] } as McpConfig | null,
      project: { path: "/proj" } as { path: string } | null,
      setMcpConfig,
    },
  }
})

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => mcpMocks.invoke(cmd, args),
}))

vi.mock("react-i18next", () => {
  const t = (key: string, opts?: Record<string, unknown>) =>
    opts ? `${key}:${JSON.stringify(opts)}` : key
  const shared = { t }
  return {
    initReactI18next: { type: "3rdParty", init: () => {} },
    useTranslation: () => shared,
  }
})

vi.mock("@/stores/wiki-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/wiki-store")>()
  return {
    ...actual,
    useWikiStore: (selector: (s: typeof mcpMocks.state) => unknown) => selector(mcpMocks.state),
  }
})

vi.mock("@/lib/project-store", () => ({
  saveMcpConfig: (next: McpConfig) => mcpMocks.saveMcpConfig(next),
}))

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: (msg: string) => mcpMocks.requestConfirm(msg),
}))

vi.mock("@/lib/mcp/real-connector", () => ({
  RealMcpConnector: class {
    testConnection = (id: string) => mcpMocks.testConnection(id)
    closeAll = () => mcpMocks.closeAll()
    mergeRemoteTools?: typeof mcpMocks.mergeRemoteTools

    constructor() {
      if (!mcpMocks.omitMergeRemoteTools) {
        this.mergeRemoteTools = mcpMocks.mergeRemoteTools
      }
    }
  },
}))

vi.mock("@/components/settings/McpTransportSettings", () => ({
  McpTransportSettings: () => <div data-testid="stub-transport" />,
}))

vi.mock("@/components/settings/mcp-remote-credential-control", () => ({
  McpRemoteCredentialControl: () => <div data-testid="stub-remote-cred" />,
}))

import { McpSection } from "./mcp-section"

function makeStdioServer(overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "srv-1",
    name: "Server One",
    transport: "stdio",
    enabled: true,
    command: "node",
    args: ["--dir", "my folder"],
    cwd: "/workspace",
    license: "MIT",
    tools: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mcpMocks.omitMergeRemoteTools = false
  mcpMocks.state.mcpConfig = { servers: [] }
  mcpMocks.state.project = { path: "/proj" }
  mcpMocks.saveMcpConfig.mockResolvedValue(undefined)
  mcpMocks.invoke.mockResolvedValue([])
  mcpMocks.requestConfirm.mockResolvedValue(true)
  mcpMocks.testConnection.mockResolvedValue({ status: "ok", toolCount: 2, message: "ok" })
  mcpMocks.closeAll.mockResolvedValue(undefined)
  mcpMocks.setMcpConfig.mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

describe("McpSection complementary branch coverage", () => {
  it("covers whitespace args formatting, JSON non-array fallback, empty quoted token, empty env, non-Error JSON throws, and license/cwd clearing", async () => {
    mcpMocks.state.mcpConfig = { servers: [makeStdioServer()] }
    const entryNoArgs: McpStdioRegisteredEntry = {
      tuple_sha256: "abcdef1234567890",
      command: "node",
      program: "/usr/bin/node",
      args: [],
      cwd: null,
      env_keys: [],
      registered_at: "2026-12-08T00:00:00Z",
    }
    mcpMocks.invoke.mockResolvedValueOnce([entryNoArgs])

    render(<McpSection />)
    await screen.findByTestId("mcp-registered-row")

    // L85: args containing whitespace formatted with JSON.stringify
    const argsInput = screen.getByLabelText("settings.sections.mcp.startupArgs") as HTMLInputElement
    expect(argsInput.value).toBe('["--dir","my folder"]')

    // L63 implicit-else: JSON.parse returns non-array for bracket-prefixed input -> falls back to token split
    const parseSpy = vi.spyOn(JSON, "parse").mockReturnValueOnce({ notArray: true })
    fireEvent.change(argsInput, { target: { value: "[obj]" } })
    parseSpy.mockRestore()
    await waitFor(() =>
      expect(mcpMocks.saveMcpConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({
          servers: [expect.objectContaining({ args: ["[obj]"] })],
        }),
      ),
    )

    // L78 implicit-else & L80: empty quoted token produces undefined args
    fireEvent.change(argsInput, { target: { value: '""' } })
    await waitFor(() =>
      expect(mcpMocks.saveMcpConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({
          servers: [expect.not.objectContaining({ args: expect.anything() })],
        }),
      ),
    )

    // L151: empty env JSON object produces env: undefined
    const envInput = screen.getByLabelText("settings.sections.mcp.env")
    fireEvent.change(envInput, { target: { value: "{}" } })
    await waitFor(() => expect(mcpMocks.saveMcpConfig).toHaveBeenCalledTimes(3))

    // L153: non-Error thrown while parsing env JSON
    const envParseSpy = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw "env-string-error"
    })
    fireEvent.change(envInput, { target: { value: "{bad" } })
    envParseSpy.mockRestore()
    expect(screen.getByText("settings.sections.mcp.invalidJson")).toBeTruthy()

    // L492: non-Error thrown while parsing tools JSON
    const toolsInput = screen.getByLabelText("settings.sections.mcp.toolsJson")
    const toolsParseSpy = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw "tools-string-error"
    })
    fireEvent.change(toolsInput, { target: { value: "[bad" } })
    toolsParseSpy.mockRestore()
    expect(screen.getAllByText("settings.sections.mcp.invalidJson").length).toBe(2)

    // L794 & L838: whitespace license and cwd clear to undefined
    const licenseInput = screen.getByLabelText("settings.sections.mcp.license")
    fireEvent.change(licenseInput, { target: { value: "   " } })
    await waitFor(() =>
      expect(mcpMocks.setMcpConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({
          servers: [expect.not.objectContaining({ license: expect.anything() })],
        }),
      ),
    )
    const cwdInput = screen.getByLabelText("settings.sections.mcp.cwd")
    fireEvent.change(cwdInput, { target: { value: "   " } })
    await waitFor(() =>
      expect(mcpMocks.setMcpConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({
          servers: [expect.not.objectContaining({ cwd: expect.anything() })],
        }),
      ),
    )
  })

  it("skips mergeRemoteTools when absent and handles http endpoint empty/set/clear branches", async () => {
    mcpMocks.omitMergeRemoteTools = true
    mcpMocks.state.mcpConfig = {
      servers: [
        {
          id: "http-1",
          name: "Remote HTTP",
          transport: "http",
          enabled: true,
          endpoint: undefined,
          tools: [],
        },
      ],
    }

    render(<McpSection />)
    // L910: endpoint undefined renders as empty string
    const endpointInput = screen.getByLabelText("settings.sections.mcp.endpoint") as HTMLInputElement
    expect(endpointInput.value).toBe("")

    // L911#0 & L911#1: set non-empty endpoint then clear with whitespace
    fireEvent.change(endpointInput, { target: { value: "https://example.com/mcp" } })
    await waitFor(() =>
      expect(mcpMocks.setMcpConfig).toHaveBeenLastCalledWith(
        expect.objectContaining({
          servers: [expect.objectContaining({ endpoint: "https://example.com/mcp" })],
        }),
      ),
    )
    fireEvent.change(endpointInput, { target: { value: "   " } })
    await waitFor(() => {
      const calls = mcpMocks.setMcpConfig.mock.calls
      const lastArg = calls[calls.length - 1]?.[0]
      expect(lastArg?.servers?.[0]?.endpoint).toBeUndefined()
    })
    // 连续编辑输入经 150ms 防抖合并为单次落盘，避免每次击键写盘
    await waitFor(() => expect(mcpMocks.saveMcpConfig).toHaveBeenCalledTimes(1))
    expect(mcpMocks.saveMcpConfig.mock.calls[0]?.[0]?.servers?.[0]?.endpoint).toBeUndefined()

    // L40: mergeRemoteTools omitted on connector -> testConnection succeeds without calling mergeRemoteTools
    fireEvent.click(screen.getByRole("button", { name: "settings.sections.mcp.testConnection" }))
    await screen.findByText('settings.sections.mcp.testOk:{"count":2}')
    expect(mcpMocks.mergeRemoteTools).not.toHaveBeenCalled()
  })

  it("drops post-unmount resolutions and rejections for persist, unregister, revokeRegistered, and testConnection", async () => {
    const entry: McpStdioRegisteredEntry = {
      tuple_sha256: "deadbeef12345678",
      command: "node",
      program: "/usr/bin/node",
      args: ["server.js"],
      cwd: null,
      env_keys: ["API_KEY"],
      registered_at: "2026-12-08T00:00:00Z",
    }

    // Case 1: persist resolves after unmount (L210) & unregisterStdioBestEffort finishes after unmount (L178)
    mcpMocks.state.mcpConfig = { servers: [makeStdioServer()] }
    const saveOkDef = deferred<void>()
    const unregDef = deferred<boolean>()
    mcpMocks.saveMcpConfig.mockReturnValueOnce(saveOkDef.promise)
    mcpMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") return [entry]
      return unregDef.promise
    })

    const v1 = render(<McpSection />)
    await screen.findByTestId("mcp-registered-row")
    fireEvent.click(screen.getByRole("button", { name: "settings.sections.mcp.delete" }))
    await waitFor(() => expect(mcpMocks.saveMcpConfig).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(mcpMocks.invoke).toHaveBeenCalledWith("mcp_stdio_unregister", expect.anything()),
    )
    const listCallsBeforeUnmount = mcpMocks.invoke.mock.calls.filter(
      (c) => c[0] === "mcp_stdio_list_registered",
    ).length
    v1.unmount()
    await act(async () => {
      saveOkDef.resolve(undefined)
      unregDef.resolve(true)
    })
    const listCallsAfterUnmount = mcpMocks.invoke.mock.calls.filter(
      (c) => c[0] === "mcp_stdio_list_registered",
    ).length
    expect(listCallsAfterUnmount).toBe(listCallsBeforeUnmount)

    // Case 2: persist rejects (L219), revokeRegistered rejects (L271), and testConnection rejects (L336) after unmount
    vi.clearAllMocks()
    mcpMocks.state.mcpConfig = { servers: [makeStdioServer()] }
    const saveErrDef = deferred<void>()
    const revokeErrDef = deferred<boolean>()
    const testErrDef = deferred<{ status: "ok" | "error"; toolCount: number; message: string }>()
    mcpMocks.saveMcpConfig.mockReturnValueOnce(saveErrDef.promise)
    mcpMocks.requestConfirm.mockResolvedValue(true)
    mcpMocks.testConnection.mockReturnValueOnce(testErrDef.promise)
    mcpMocks.closeAll.mockResolvedValue(undefined)
    mcpMocks.invoke.mockImplementation(async (cmd: string) => {
      if (cmd === "mcp_stdio_list_registered") return [entry]
      return revokeErrDef.promise
    })

    const v2 = render(<McpSection />)
    await screen.findByTestId("mcp-registered-row")
    fireEvent.click(screen.getByRole("button", { name: "settings.sections.mcp.addSample" }))
    fireEvent.click(screen.getByTestId("mcp-registered-revoke"))
    fireEvent.click(screen.getByRole("button", { name: "settings.sections.mcp.testConnection" }))
    await waitFor(() => expect(mcpMocks.saveMcpConfig).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(mcpMocks.testConnection).toHaveBeenCalledTimes(1))
    await waitFor(() =>
      expect(mcpMocks.invoke).toHaveBeenCalledWith("mcp_stdio_unregister", { tupleSha256: entry.tuple_sha256 }),
    )
    v2.unmount()
    await act(async () => {
      saveErrDef.reject(new Error("late save fail"))
      revokeErrDef.reject(new Error("late revoke fail"))
      testErrDef.reject(new Error("late test fail"))
    })
    expect(mcpMocks.closeAll).toHaveBeenCalledTimes(1)
  })
})
