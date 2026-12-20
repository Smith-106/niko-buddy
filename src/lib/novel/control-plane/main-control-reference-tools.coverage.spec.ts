// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { McpConfig, McpServerConfig } from "@/lib/mcp/config"

const refMocks = vi.hoisted(() => ({
  inspectReferencePack: vi.fn(),
  searchReferencePack: vi.fn(),
  loadMcpConfig: vi.fn<() => Promise<McpConfig | null>>(async () => null),
}))

vi.mock("../memory/reference-pack-reader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../memory/reference-pack-reader")>()),
  inspectReferencePack: refMocks.inspectReferencePack,
  searchReferencePack: refMocks.searchReferencePack,
}))

vi.mock("@/lib/project-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-store")>()),
  loadMcpConfig: refMocks.loadMcpConfig,
}))

import { createMainControlReferenceTools } from "./main-control-reference-tools"

function makeServer(id: string, toolName: string): McpServerConfig {
  return {
    id,
    name: id,
    enabled: true,
    transport: "stdio",
    command: "node",
    args: ["server.js"],
    tools: [{ name: toolName, description: toolName, inputSchema: {} }],
  } as unknown as McpServerConfig
}

beforeEach(() => {
  refMocks.inspectReferencePack.mockReset()
  refMocks.searchReferencePack.mockReset()
  refMocks.loadMcpConfig.mockReset()
  refMocks.loadMcpConfig.mockResolvedValue(null)
})

describe("main-control-reference-tools w30 coverage branches", () => {
  it("inspect_reference_pack 覆盖 K-11 拦截、未发现参考包、默认动态导入与非有限计数回退 0", async () => {
    const blockedTools = createMainControlReferenceTools("/proj", {
      resolvePackPath: async () => {
        throw new Error("REFERENCE_PACK_BLOCKED_COLLECTION: tech")
      },
    })
    const inspectBlocked = blockedTools.find((t) => t.name === "inspect_reference_pack")!
    expect(await inspectBlocked.execute({})).toContain("K-11 安全拦截")

    const missingTools = createMainControlReferenceTools("/proj", {
      resolvePackPath: async () => null,
    })
    const inspectMissing = missingTools.find((t) => t.name === "inspect_reference_pack")!
    expect(await inspectMissing.execute({})).toContain("未在工作区")

    // 不注入 deps.inspectPack -> 走默认动态导入 ./reference-pack-reader，且 collectionCounts 含 NaN
    refMocks.inspectReferencePack.mockResolvedValueOnce({
      packPath: "/packs/ref.sqlite",
      totalDocs: 5,
      collectionCounts: { lore: Number.NaN, craft: 5 },
    })
    const defaultTools = createMainControlReferenceTools("/proj", {
      defaultPackPath: "/packs/ref.sqlite",
    })
    const inspectDefault = defaultTools.find((t) => t.name === "inspect_reference_pack")!
    const out = JSON.parse(await inspectDefault.execute({})) as {
      collectionCounts: Record<string, number>
    }
    expect(out.collectionCounts).toEqual({ lore: 0, craft: 5 })
  })

  it("search_reference_pack 覆盖非字符串 query、K-11 拦截、空/全 blocked 分区过滤与默认动态导入", async () => {
    const blockedTools = createMainControlReferenceTools("/proj", {
      resolvePackPath: async () => {
        throw new Error("tech 隔离断言失败")
      },
    })
    const searchBlocked = blockedTools.find((t) => t.name === "search_reference_pack")!
    expect(await searchBlocked.execute({ query: 123 })).toContain("需要非空 query")
    expect(await searchBlocked.execute({ query: "兵器" })).toContain("K-11 安全拦截")

    refMocks.searchReferencePack.mockResolvedValueOnce({
      packPath: "/packs/ref.sqlite",
      query: "唐代服饰",
      hits: [{ id: "h1", collection: "lore", title: "圆领袍", snippet: "..." }],
    })
    const defaultTools = createMainControlReferenceTools("/proj", {
      defaultPackPath: "/packs/ref.sqlite",
    })
    const searchDefault = defaultTools.find((t) => t.name === "search_reference_pack")!
    const res = JSON.parse(
      await searchDefault.execute({
        query: "唐代服饰",
        collections: ["blocked", "   ", 99],
      }),
    ) as { hits: Array<{ id: string }> }
    expect(res.hits).toHaveLength(1)
    expect(refMocks.searchReferencePack).toHaveBeenCalledWith(
      expect.not.objectContaining({ collections: expect.anything() }),
    )
  })

  it("search_weknora_reference 覆盖默认 loadMcpConfig、各工具名探测、未命中、kb=all 降级 lore、空错误消息与普通异常", async () => {
    // 1) 不传 loadMcpConfig -> 默认动态导入返回 null（config?.servers ?? []）
    const defaultTools = createMainControlReferenceTools("/proj")
    const wkDefault = defaultTools.find((t) => t.name === "search_weknora_reference")!
    expect(await wkDefault.execute({ query: "剑术" })).toContain("未配置已启用")

    // 2) stdio server 无匹配工具名 -> findWeKnoraServer 返回 null（L212）
    const noMatchTools = createMainControlReferenceTools("/proj", {
      loadMcpConfig: async () => ({ servers: [makeServer("custom-other", "unrelated_tool")] }),
    })
    const wkNoMatch = noMatchTools.find((t) => t.name === "search_weknora_reference")!
    expect(await wkNoMatch.execute({ query: "剑术" })).toContain("未配置已启用")

    // 3) 通过 search_writing_reference 命中（L209）+ hybrid + kb="all" 降级 "lore"（L224）+ 省略 rerank（L232）+ status error 空 message（L482）
    const seenArgs: Array<Record<string, unknown>> = []
    const hybridTools = createMainControlReferenceTools("/proj", {
      loadMcpConfig: async () => ({ servers: [makeServer("srv-ref", "search_writing_reference")] }),
      callWeKnoraTool: async (_srv, _req, args) => {
        seenArgs.push(args)
        return { status: "error", content: "", message: "" }
      },
    })
    const wkHybrid = hybridTools.find((t) => t.name === "search_weknora_reference")!
    const errPayload = JSON.parse(
      await wkHybrid.execute({ query: "礼仪", mode: "hybrid", kb: "all" }),
    ) as { unavailable: boolean; message: string }
    expect(errPayload.unavailable).toBe(true)
    expect(errPayload.message).toBe("WeKnora MCP 服务当前不可用")
    expect(seenArgs[0]).toEqual({ query: "礼仪", kb: "lore", match_count: 6 })

    // 4) 通过 browse_writing_wiki_index 命中（L210）+ callWeKnoraTool 抛普通异常（L529-534）
    const indexTools = createMainControlReferenceTools("/proj", {
      loadMcpConfig: async () => ({ servers: [makeServer("srv-idx", "browse_writing_wiki_index")] }),
      callWeKnoraTool: async () => {
        throw new Error("socket closed")
      },
    })
    const wkIndex = indexTools.find((t) => t.name === "search_weknora_reference")!
    const catchPayload = JSON.parse(await wkIndex.execute({ mode: "index" })) as {
      unavailable: boolean
      message: string
    }
    expect(catchPayload.unavailable).toBe(true)
    expect(catchPayload.message).toContain("socket closed")
  })
})
