// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Niko Buddy Contributors

import { afterEach, describe, expect, it, vi } from "vitest"
import { RealMcpConnector } from "./real-connector"
import type { McpConfig } from "./config"

const transportMockState = vi.hoisted(() => ({
  handler: null as null | ((req: { id?: unknown; method: string; params?: Record<string, unknown> }) => unknown),
  sent: [] as Array<{ id?: unknown; method: string; params?: Record<string, unknown> }>,
}))

vi.mock("./transport/stdio", () => ({
  TauriStdioTransport: class MockStdioTransport {
    private queue: string[] = []
    private closed = false
    async send(raw: string): Promise<void> {
      const parsed = JSON.parse(raw) as { id?: unknown; method: string; params?: Record<string, unknown> }
      transportMockState.sent.push(parsed)
      if (parsed.id === undefined) return
      const result = transportMockState.handler ? transportMockState.handler(parsed) : {}
      this.queue.push(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result }))
    }
    async receive(_timeoutMs?: number): Promise<string | null> {
      if (this.closed) return null
      return this.queue.shift() ?? null
    }
    async close(): Promise<void> {
      this.closed = true
    }
  },
}))

const TEST_CONFIG: McpConfig = {
  servers: [
    {
      id: "ext-writer-mcp",
      name: "External Writer MCP",
      enabled: true,
      transport: "stdio",
      command: "mock-mcp",
      args: [],
      license: "MIT",
      tools: [],
    },
    {
      id: "unlicensed-mcp",
      name: "Unlicensed MCP",
      enabled: true,
      transport: "stdio",
      command: "mock-mcp",
      args: [],
      tools: [],
    },
  ],
}

describe("Wave 5 D9.3 — MCP 2025-06-18 client interoperability", () => {
  afterEach(() => {
    transportMockState.sent.length = 0
    transportMockState.handler = null
    vi.restoreAllMocks()
  })

  it("negotiates 2025-06-18 capabilities and supports ping, resources, prompts & fail-closed tool merge", async () => {
    transportMockState.handler = (req) => {
      switch (req.method) {
        case "initialize":
          return {
            protocolVersion: "2025-06-18",
            capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
            serverInfo: { name: "mock-server", version: "1.0.0" },
          }
        case "tools/list":
          return {
            tools: [
              {
                name: "lookup_lore",
                description: "Read-only lore query",
                annotations: { readOnlyHint: true },
              },
              {
                name: "mutate_chapter",
                description: "Undeclared tool without readOnlyHint",
              },
            ],
          }
        case "ping":
          return {}
        case "resources/list":
          return {
            resources: [
              { uri: "novel://glossary/terms", name: "Glossary", mimeType: "text/plain" },
            ],
          }
        case "resources/read":
          return {
            contents: [
              {
                uri: String(req.params?.uri ?? ""),
                mimeType: "text/plain",
                text: "青云剑宗位于东荒北境。",
              },
            ],
          }
        case "prompts/list":
          return {
            prompts: [
              {
                name: "scene_polish",
                description: "Polish scene dialogue",
                arguments: [{ name: "tone", required: true }],
              },
            ],
          }
        case "prompts/get":
          return {
            description: "Scene polish prompt",
            messages: [
              { role: "user", content: { type: "text", text: "请润色本段对白，保持冷峻节奏。" } },
            ],
          }
        default:
          return {}
      }
    }

    const connector = new RealMcpConnector(TEST_CONFIG)
    try {
      const tools = await connector.listRemoteTools("ext-writer-mcp")
      expect(tools).toHaveLength(2)

      const caps = connector.getServerCapabilities("ext-writer-mcp")
      expect(caps).toEqual({
        protocolVersion: "2025-06-18",
        tools: true,
        resources: true,
        prompts: true,
      })

      const merged = connector.mergeRemoteTools("ext-writer-mcp", [])
      expect(merged.find((t) => t.name === "lookup_lore")?.operation).toBe("read")
      expect(merged.find((t) => t.name === "mutate_chapter")?.operation).toBe("write")

      const pong = await connector.ping("ext-writer-mcp")
      expect(pong.ok).toBe(true)

      const resources = await connector.listRemoteResources("ext-writer-mcp")
      expect(resources).toHaveLength(1)
      expect(resources[0]?.uri).toBe("novel://glossary/terms")

      const resourceBody = await connector.readRemoteResource("ext-writer-mcp", "novel://glossary/terms")
      expect(resourceBody.text).toContain("青云剑宗")

      const prompts = await connector.listRemotePrompts("ext-writer-mcp")
      expect(prompts[0]?.name).toBe("scene_polish")

      const promptBody = await connector.getRemotePrompt("ext-writer-mcp", "scene_polish", {
        tone: "noir",
      })
      expect(promptBody.messages).toEqual([
        { role: "user", text: "请润色本段对白，保持冷峻节奏。" },
      ])

      // Fail-closed stdio audit guard blocks external resource payload from unlicensed server
      await expect(
        connector.readRemoteResource("unlicensed-mcp", "novel://glossary/terms"),
      ).rejects.toThrow("MCP_AUDIT_BLOCKED")
    } finally {
      await connector.closeAll()
    }
  })
})
