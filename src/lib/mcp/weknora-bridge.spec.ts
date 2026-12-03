import { describe, expect, it } from "vitest"
import {
  EXPOSED_TOOLS,
  HYBRID_TIMEOUT_MS,
  NOVEL_KB_PROFILES,
  UPSTREAM_TIMEOUT_MS,
  buildNikoBuddyServerConfig,
  normalizeBridgeOutput,
  resolveKbTarget,
} from "../../../scripts/weknora-novel-mcp-bridge.mjs"
import { assertStdioJsonNoTechLeak } from "./stdio-audit-guard"
import { normalizeMcpServerConfig } from "./config"

describe("weknora-novel-mcp-bridge (K-11 + timeouts + rerank)", () => {
  it("NOVEL_KB_PROFILES 与 EXPOSED_TOOLS 对外统一暴露 stem_ref（零 tech 标识符）", () => {
    expect(NOVEL_KB_PROFILES.map((kb) => kb.key)).toEqual(["craft", "lore", "stem_ref"])
    expect(UPSTREAM_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000)
    expect(HYBRID_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000)

    for (const tool of EXPOSED_TOOLS) {
      const kbSchema = (tool.inputSchema as { properties?: { kb?: { enum?: string[] } } }).properties?.kb
      if (kbSchema?.enum) {
        expect(kbSchema.enum).toContain("stem_ref")
        expect(kbSchema.enum).not.toContain("tech")
      }
    }
  })

  it("resolveKbTarget 将入参 stem_ref 与兼容别名 tech 均路由到受限理工库 UUID", () => {
    const byStem = resolveKbTarget({ kb: "stem_ref" })
    const byLegacy = resolveKbTarget({ kb: "tech" })
    expect(byStem.kbIds).toEqual(["b4f22fe9-8581-4a33-9d7e-000000000002"])
    expect(byLegacy.kbIds).toEqual(byStem.kbIds)
  })

  it("buildNikoBuddyServerConfig 输出包含 license: MIT 与 timeoutMs: 90000 且通过 normalizeMcpServerConfig", () => {
    const cfg = buildNikoBuddyServerConfig()
    expect(cfg.license).toBe("MIT")
    expect(cfg.timeoutMs).toBe(90_000)
    expect(cfg.env.WEKNORA_TIMEOUT_MS).toBe("90000")
    expect(cfg.env.WEKNORA_HYBRID_TIMEOUT_MS).toBe("90000")

    const normalized = normalizeMcpServerConfig(cfg)
    expect(normalized?.license).toBe("MIT")
    expect(normalized?.timeoutMs).toBe(90_000)
  })

  it("search_writing_reference 透传 rerank 开关，normalizeBridgeOutput 规范化出口可通过 K-11", () => {
    const refTool = EXPOSED_TOOLS.find((t) => t.name === "search_writing_reference")
    if (!refTool) throw new Error("missing search_writing_reference")

    expect(refTool.mapArgs({ query: "灌钢法", kb: "stem_ref", rerank: false })).toMatchObject({
      query: "灌钢法",
      rerank: false,
    })
    expect(refTool.mapArgs({ query: "灌钢法" }).rerank).toBeUndefined()

    const cleaned = normalizeBridgeOutput({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            default_kb: "lore",
            knowledge_bases: [{ key: "tech", name: "理工库" }],
            results: [{ collection: "tech", title: "宋代炼钢" }],
          }),
        },
      ],
    })
    const outText = cleaned.content[0].text
    expect(() => assertStdioJsonNoTechLeak(outText)).not.toThrow()
    const parsed = JSON.parse(outText)
    expect(parsed.knowledge_bases[0].key).toBe("stem_ref")
    expect(parsed.results[0].collection).toBe("stem_ref")
  })
})
