import { describe, expect, it, vi } from "vitest"
import { defaultRegistry, registerBuiltinProviders } from "@/lib/llm/provider-registry"
import { registerLifecycleFlush } from "@/lib/lifecycle-flush"
import { isSafeExternalUrl } from "@/lib/open-external-url"
import { adaptMcpTool } from "@/lib/mcp/adapter"
import { MAX_SCHEMA_DEPTH, type McpJsonSchema, type McpJsonSchemaProperty } from "@/lib/mcp/types"

describe("Wave 7 edge-branch guard specs", () => {
  it("registerBuiltinProviders is idempotent when called on already-populated registry", () => {
    expect(defaultRegistry.has("openai")).toBe(true)
    registerBuiltinProviders(defaultRegistry)
    expect(defaultRegistry.has("openai")).toBe(true)
  })

  it("registerLifecycleFlush returns no-op unregister for empty id", () => {
    const unreg = registerLifecycleFlush("", () => {})
    expect(unreg()).toBeUndefined()
  })

  it("isSafeExternalUrl rejects malformed http URL when URL.canParse is absent", () => {
    const saved = URL.canParse
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {})
    ;(URL as unknown as { canParse?: unknown }).canParse = undefined
    try {
      expect(isSafeExternalUrl("http://[::1")).toBe(false)
      expect(warnSpy).toHaveBeenCalled()
    } finally {
      ;(URL as unknown as { canParse?: unknown }).canParse = saved
      warnSpy.mockRestore()
    }
  })

  it("adaptMcpTool covers invalid properties, non-string enum, null nested object/array, deep nesting, and valid nested schema", () => {
    const caller = vi.fn(async () => ({ status: "ok" as const, content: "ok" }))
    const makeDesc = (inputSchema: McpJsonSchema) => ({
      serverId: "srv",
      serverName: "Srv",
      name: "tool_x",
      description: "desc",
      operation: "read" as const,
      inputSchema,
    })

    expect(
      adaptMcpTool(makeDesc({ type: "object", properties: { bad: null as unknown as McpJsonSchemaProperty } }), caller).ok,
    ).toBe(false)
    expect(
      adaptMcpTool(
        makeDesc({ type: "object", properties: { e: { type: "string", enum: [123 as unknown as string] } } }),
        caller,
      ).ok,
    ).toBe(false)
    expect(
      adaptMcpTool(
        makeDesc({
          type: "object",
          properties: { obj: { type: "object", properties: null as unknown as Record<string, McpJsonSchemaProperty> } },
        }),
        caller,
      ).ok,
    ).toBe(false)
    expect(
      adaptMcpTool(
        makeDesc({
          type: "object",
          properties: { arr: { type: "array", items: null as unknown as McpJsonSchemaProperty } },
        }),
        caller,
      ).ok,
    ).toBe(false)

    // Deep nesting beyond MAX_SCHEMA_DEPTH
    let deepProp: McpJsonSchemaProperty = { type: "string" }
    for (let i = 0; i <= MAX_SCHEMA_DEPTH + 1; i += 1) {
      deepProp = { type: "object", properties: { inner: deepProp } }
    }
    expect(adaptMcpTool(makeDesc({ type: "object", properties: { root: deepProp } }), caller).ok).toBe(false)

    // Deep array nesting beyond MAX_SCHEMA_DEPTH
    let deepArr: McpJsonSchemaProperty = { type: "string" }
    for (let i = 0; i <= MAX_SCHEMA_DEPTH + 1; i += 1) {
      deepArr = { type: "array", items: deepArr }
    }
    expect(adaptMcpTool(makeDesc({ type: "object", properties: { arr: deepArr } }), caller).ok).toBe(false)

    // Valid nested object + array schema
    const valid = adaptMcpTool(
      makeDesc({
        type: "object",
        properties: {
          nested: {
            type: "object",
            required: ["k"],
            properties: {
              k: { type: "string" },
            },
          },
          tags: {
            type: "array",
            items: { type: "string" },
          },
        },
      }),
      caller,
    )
    expect(valid.ok).toBe(true)
  })
})
