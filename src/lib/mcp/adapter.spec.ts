import { describe, expect, it, vi } from "vitest"
import { adaptMcpTool, mapMcpOperationToToolPolicy } from "./adapter"
import { MAX_SCHEMA_DEPTH, type McpJsonSchemaProperty, type McpToolDescriptor } from "./types"

function descriptor(partial: Partial<McpToolDescriptor>): McpToolDescriptor {
  return {
    serverId: "knowledge",
    serverName: "Knowledge Graph",
    name: "query_graph",
    description: "Query relationship graph",
    operation: "read",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Query text" },
      },
      required: ["query"],
    },
    ...partial,
  }
}

describe("MCP adapter", () => {
  it("maps read-only MCP tools to read and auto permission", () => {
    expect(mapMcpOperationToToolPolicy("read")).toEqual({
      category: "read",
      permission: "auto",
      blocked: false,
    })
  })

  it("maps write MCP tools to write and confirm permission", () => {
    expect(mapMcpOperationToToolPolicy("write")).toEqual({
      category: "write",
      permission: "confirm",
      blocked: false,
    })
  })

  it("blocks destructive MCP tools until a separate safety design exists", () => {
    expect(mapMcpOperationToToolPolicy("delete")).toEqual({
      category: "write",
      permission: "confirm",
      blocked: true,
    })
  })

  it("adapts supported MCP schemas into QMai tools", async () => {
    const caller = vi.fn().mockResolvedValue({
      status: "ok",
      content: "Graph answer",
      summary: "Graph answer",
    })

    const result = adaptMcpTool(descriptor({ operation: "analysis" }), caller)

    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    expect(result.tool.name).toBe("mcp_knowledge_query_graph")
    expect(result.tool.category).toBe("action")
    expect(result.tool.permission).toBe("auto")
    expect(result.tool.parameters?.query).toEqual({
      type: "string",
      description: "Query text",
      required: true,
    })

    const output = JSON.parse(await result.tool.execute!({ query: "A and B" }) as string)
    expect(caller).toHaveBeenCalledWith(
      expect.objectContaining({ serverId: "knowledge", toolName: "query_graph" }),
      { query: "A and B" },
    )
    expect(output.status).toBe("ok")
    expect(output.content).toBe("Graph answer")
  })

  it("rejects unsupported MCP schema types with a Chinese error", () => {
    const result = adaptMcpTool(descriptor({
      inputSchema: {
        type: "object",
        properties: {
          callback: { type: "function" as any, description: "Unsupported" },
        },
      },
    }), vi.fn())

    expect(result.ok).toBe(false)
    if (result.ok) throw new Error("expected schema rejection")
    expect(result.error).toContain("不支持的 MCP 参数类型")
  })
})

describe("MCP 调用失败兜底", () => {
  it("caller 抛错 → 返回 status=error 的 JSON（普通会话可继续）", async () => {
    const caller = vi.fn().mockRejectedValue(new Error("server exploded"))
    const result = adaptMcpTool(descriptor({ operation: "analysis" }), caller)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.error)
    const output = JSON.parse((await result.tool.execute!({ query: "x" })) as string)
    expect(output.status).toBe("error")
    expect(output.summary).toBeUndefined()
    expect(output.message).toContain("MCP 调用失败")
    expect(output.message).toContain("server exploded")
  })

  it("omits redundant summary when identical to content and keeps distinct summary", async () => {
    const sameCaller = vi.fn().mockResolvedValue({
      status: "ok",
      content: "Same body",
      summary: "Same body",
    })
    const sameRes = adaptMcpTool(descriptor({ operation: "analysis" }), sameCaller)
    expect(sameRes.ok).toBe(true)
    if (!sameRes.ok) throw new Error(sameRes.error)
    const sameOut = JSON.parse(await sameRes.tool.execute!({ query: "q" }) as string)
    expect(sameOut.summary).toBeUndefined()
    expect(sameOut.content).toBe("Same body")

    const diffCaller = vi.fn().mockResolvedValue({
      status: "ok",
      content: "Full content body",
      summary: "Short synopsis",
    })
    const diffRes = adaptMcpTool(descriptor({ operation: "analysis" }), diffCaller)
    expect(diffRes.ok).toBe(true)
    if (!diffRes.ok) throw new Error(diffRes.error)
    const diffOut = JSON.parse(await diffRes.tool.execute!({ query: "q" }) as string)
    expect(diffOut.summary).toBe("Short synopsis")
  })

  it("A-22: 支持递归 object/array/enum schema 适配，并拦截深层非法类型及超过 MAX_SCHEMA_DEPTH 的嵌套", () => {
    const nestedOk = adaptMcpTool(descriptor({
      inputSchema: {
        type: "object",
        properties: {
          payload: {
            type: "object",
            description: "Payload",
            required: ["mode"],
            properties: {
              mode: { type: "string", enum: ["fast", "strict"] },
              items: {
                type: "array",
                items: {
                  type: "object",
                  properties: { id: { type: "integer" } },
                  required: ["id"],
                },
              },
            },
          },
        },
        required: ["payload"],
      },
    }), vi.fn())
    expect(nestedOk.ok).toBe(true)
    if (!nestedOk.ok) throw new Error("expected nested schema ok")
    expect(nestedOk.tool.parameters?.payload.properties?.mode.required).toBe(true)
    expect(nestedOk.tool.parameters?.payload.properties?.mode.enum).toEqual(["fast", "strict"])
    expect(nestedOk.tool.parameters?.payload.properties?.items.items?.properties?.id.required).toBe(true)

    const nestedInvalid = adaptMcpTool(descriptor({
      inputSchema: {
        type: "object",
        properties: {
          list: { type: "array", items: { type: "function" as any } },
        },
      },
    }), vi.fn())
    expect(nestedInvalid.ok).toBe(false)
    if (!nestedInvalid.ok) {
      expect(nestedInvalid.error).toContain("不支持的 MCP 参数类型")
    }

    let deepProp: McpJsonSchemaProperty = { type: "string" }
    for (let i = 0; i < MAX_SCHEMA_DEPTH + 1; i++) {
      deepProp = { type: "object", properties: { next: deepProp } }
    }
    const tooDeep = adaptMcpTool(descriptor({
      inputSchema: { type: "object", properties: { root: deepProp } },
    }), vi.fn())
    expect(tooDeep.ok).toBe(false)
    if (!tooDeep.ok) {
      expect(tooDeep.error).toContain("嵌套深度超过上限")
    }
  })
})
