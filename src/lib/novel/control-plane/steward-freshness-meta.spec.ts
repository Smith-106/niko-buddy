// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Niko Buddy Contributors

import { describe, expect, it } from "vitest"
import type { Tool } from "@/lib/agent/types"
import {
  deriveFreshnessMetaFromPayload,
  wrapStewardReadToolWithFreshness,
} from "./steward-freshness-meta"
import { createMainControlMcpTools } from "./main-control-mcp-tools"

describe("steward-freshness-meta (W2-3)", () => {
  it("computes chapter_age, updated_at normalization, and staleness warnings", () => {
    const fresh = deriveFreshnessMetaFromPayload(
      { updatedAt: 1700000000, latestChapter: 9 },
      { currentChapter: 10 },
    )
    expect(fresh.updated_at).toBe(new Date(1700000000 * 1000).toISOString())
    expect(fresh.chapter_age).toBe(1)
    expect(fresh.stale).toBe(false)
    expect(fresh.stale_warning).toBeUndefined()

    const msFresh = deriveFreshnessMetaFromPayload(
      { updatedAt: 1700000000123, currentChapter: 5 },
      { currentChapter: 5 },
    )
    expect(msFresh.updated_at).toBe(new Date(1700000000123).toISOString())

    const stale = deriveFreshnessMetaFromPayload(
      {
        updatedAt: "2026-12-23T00:00:00Z",
        latestChapter: 10,
        source: "canon_graph_unavailable",
      },
      { currentChapter: 15 },
    )
    expect(stale.chapter_age).toBe(5)
    expect(stale.stale).toBe(true)
    expect(stale.stale_warning).toContain("未同步差异")
    expect(stale.stale_warning).toContain("滞后最新章节 5 章")

    const empty = deriveFreshnessMetaFromPayload({ updatedAt: "  " }, {}, -1)
    expect(empty.updated_at).toBeNull()
    expect(empty.chapter_age).toBeNull()
    expect(empty.stale).toBe(false)
  })

  it("derives freshness metadata from Steward payloads and wraps read tools safely", async () => {
    const meta = deriveFreshnessMetaFromPayload(
      {
        source: "committed_snapshots_fallback",
        updatedAt: "2026-12-23T01:00:00.000Z",
        facts: [null, { other: 1 }, { validFrom: 5 }, { chapterNumber: 8 }],
      },
      { validAtChapter: 12 },
    )
    expect(meta.latest_chapter).toBe(12)
    expect(meta.reference_chapter).toBe(8)
    expect(meta.chapter_age).toBe(4)
    expect(meta.stale).toBe(true)

    const fallbackMeta = deriveFreshnessMetaFromPayload(
      { latestChapter: 9, facts: [] },
      { currentChapter: 10 },
      11,
    )
    expect(fallbackMeta.latest_chapter).toBe(11)
    expect(fallbackMeta.reference_chapter).toBe(9)

    const emptyPayloadMeta = deriveFreshnessMetaFromPayload("raw-string", { targetChapter: 4 })
    expect(emptyPayloadMeta.latest_chapter).toBe(4)
    expect(emptyPayloadMeta.reference_chapter).toBe(4)

    const readTool: Tool = {
      name: "canon_query",
      description: "read",
      category: "read",
      parameters: {},
      execute: async (p) => {
        if (p.mode === "err") return "错误：失败"
        if (p.mode === "raw") return "plain text"
        if (p.mode === "arr") return "[1,2]"
        return JSON.stringify({ ok: true, updated_at: "2026-12-23T02:00:00Z", currentChapter: 10 })
      },
    }
    const wrapped = wrapStewardReadToolWithFreshness(readTool, (_name, params, parsed) =>
      params.skipMeta ? null : deriveFreshnessMetaFromPayload(parsed, params),
    )

    expect(await wrapped.execute({ mode: "err" })).toBe("错误：失败")
    expect(await wrapped.execute({ mode: "raw" })).toBe("plain text")
    expect(await wrapped.execute({ mode: "arr" })).toBe("[1,2]")
    expect(JSON.parse(await wrapped.execute({ skipMeta: true }))).not.toHaveProperty("_freshness")

    const parsedOut = JSON.parse(await wrapped.execute({})) as {
      ok: boolean
      _freshness: { updated_at: string; chapter_age: number }
    }
    expect(parsedOut.ok).toBe(true)
    expect(parsedOut._freshness.updated_at).toBe("2026-12-23T02:00:00Z")
    expect(parsedOut._freshness.chapter_age).toBe(0)

    const writeTool: Tool = { ...readTool, category: "write" }
    expect(wrapStewardReadToolWithFreshness(writeTool, () => meta)).toBe(writeTool)
  })

  it("injects _freshness when createMainControlMcpTools enables injectFreshnessMeta", async () => {
    const tools = createMainControlMcpTools("/proj", {
      injectFreshnessMeta: true,
      runWorkflowNext: async () =>
        ({
          instruction: { action: "write_draft" },
          currentChapter: 7,
          updatedAt: "2026-12-23T03:00:00Z",
        }) as unknown as Awaited<
          ReturnType<NonNullable<NonNullable<Parameters<typeof createMainControlMcpTools>[1]>["runWorkflowNext"]>>
        >,
    })
    const wf = tools.find((t) => t.name === "workflow_next")!
    const parsed = JSON.parse(await wf.execute({ targetChapter: 10 })) as {
      _freshness: { chapter_age: number; stale: boolean }
    }
    expect(parsed._freshness.chapter_age).toBe(3)
    expect(parsed._freshness.stale).toBe(true)
  })
})
