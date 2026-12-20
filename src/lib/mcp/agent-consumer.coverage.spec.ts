import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  isWorkspaceTrusted: vi.fn(),
}))

vi.mock("@/commands/fs", () => ({
  readFile: mocks.readFile,
}))

vi.mock("@/commands/mcp-server", () => ({
  isWorkspaceTrusted: mocks.isWorkspaceTrusted,
}))

import { buildMcpAgentTools, loadEffectiveMcpConfig } from "./agent-consumer"
import type { McpConfig } from "./config"
import type { RealMcpConnector } from "./real-connector"

describe("agent-consumer extra branch coverage", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isWorkspaceTrusted.mockResolvedValue(true)
  })

  it("covers loadEffectiveMcpConfig empty normalized path, primitive JSON, invalid override patch, and disabled extraServers", async () => {
    const base: McpConfig = {
      servers: [
        { id: "s1", name: "S1", transport: "stdio", command: "node", args: ["a.js"], enabled: true, tools: [] },
      ],
    }

    expect((await loadEffectiveMcpConfig(base, "///")).servers).toHaveLength(1)

    mocks.readFile.mockResolvedValueOnce('"primitive"')
    expect((await loadEffectiveMcpConfig(base, "/proj/a")).servers).toHaveLength(1)

    mocks.readFile.mockResolvedValueOnce(
      JSON.stringify({
        disabledServerIds: ["s1", "s2"],
        serverOverrides: {
          s1: { command: "" },
        },
        extraServers: [
          { id: "s1", name: "S1-dup", command: "node", args: ["b.js"], enabled: true },
          { id: "s2", name: "S2", command: "node", args: ["c.js"], enabled: true },
        ],
      }),
    )
    const merged = await loadEffectiveMcpConfig(base, "/proj/a")
    expect(merged.servers.find((s) => s.id === "s1")?.enabled).toBe(false)
    expect(merged.servers.find((s) => s.id === "s2")?.enabled).toBe(false)
  })

  it("covers empty config inspectCapabilities, failed connectorFactory dispose, and capability bridge validation branches", async () => {
    const empty = buildMcpAgentTools(null)
    expect(await empty.inspectCapabilities?.()).toEqual([])

    const cfg: McpConfig = {
      servers: [
        { id: "srv", name: "Srv", transport: "stdio", command: "node", args: ["srv.js"], enabled: true, tools: [] },
      ],
    }

    const failedInit = buildMcpAgentTools(cfg, {
      connectorFactory: () => {
        throw new Error("boom")
      },
      projectPath: "/proj/a",
    })
    await expect(failedInit.dispose()).resolves.toBeUndefined()

    const fakeConnector = {
      listRemoteTools: vi.fn().mockResolvedValue([]),
      getServerCapabilities: vi.fn().mockReturnValue({ resources: true, prompts: true }),
      ping: vi.fn().mockResolvedValue({ ok: true, latencyMs: 5 }),
      listRemoteResources: vi.fn().mockResolvedValue([]),
      listRemotePrompts: vi.fn().mockResolvedValue([]),
      readRemoteResource: vi.fn().mockResolvedValue({ status: "ok" }),
      getRemotePrompt: vi.fn().mockResolvedValue({ status: "ok" }),
      closeAll: vi.fn().mockResolvedValue(undefined),
    } as unknown as RealMcpConnector

    const agentTools = buildMcpAgentTools(cfg, {
      connectorFactory: () => fakeConnector,
      projectPath: "/proj/a",
    })
    const discovered = (await agentTools.discoverRemoteTools?.()) ?? []
    const readRes = discovered.find((t) => t.name === "srv__mcp_read_resource")!
    const getPrompt = discovered.find((t) => t.name === "srv__mcp_get_prompt")!

    expect(await readRes.execute?.({ uri: 123 })).toEqual({ status: "error", message: "Missing required parameter: uri" })
    expect(await getPrompt.execute?.({ name: "  " })).toEqual({ status: "error", message: "Missing required parameter: name" })
    await getPrompt.execute?.({ name: "tpl", arguments: { a: null, b: "x" } })
    await getPrompt.execute?.({ name: "tpl", arguments: "invalid" })
    expect(fakeConnector.getRemotePrompt).toHaveBeenCalledWith("srv", "tpl", { a: "", b: "x" }, undefined)
    expect(fakeConnector.getRemotePrompt).toHaveBeenCalledWith("srv", "tpl", undefined, undefined)
    await agentTools.dispose()
  })
})
