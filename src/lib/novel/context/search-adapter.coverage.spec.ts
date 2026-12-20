// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import type { KbGap } from "./search-strategy"
import type { TrustGrade } from "../review/trust-grader"

const mockState = vi.hoisted(() => ({
  shouldFanout: false,
  maxQueries: 2,
  routedCollections: ["craft"] as string[],
  kbView: { collections: {} as Record<string, Array<Record<string, unknown>>> | undefined },
  craftRules: [] as Array<{
    id: string
    packId: string
    title: string
    summary: string
    trust: string
  }>,
  povText: "",
  fwBlockedPath: "" as string,
  fwStripPov: false,
  vectorResults: [] as Array<{
    path: string
    title: string
    snippet: string
    score: number
    type: "chapter" | "entity" | "outline" | "note" | "canon"
    source: "vector"
  }>,
  keywordResults: [] as Array<{
    path: string
    title: string
    snippet: string
    score: number
    type: "chapter" | "entity" | "outline" | "note" | "canon"
    source: "keyword"
  }>,
  searchReferencePack: vi.fn(async () => ({ hits: [] })),
}))

vi.mock("./retrieval-confidence-gate", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./retrieval-confidence-gate")>()
  return {
    ...actual,
    shouldTriggerMultiQueryFanout: vi.fn(() => ({
      shouldFanout: mockState.shouldFanout,
      reason: "test",
      maxQueries: mockState.maxQueries,
    })),
  }
})

vi.mock("./search-adapter-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./search-adapter-helpers")>()
  return {
    ...actual,
    searchKeywordWithFtsFallback: vi.fn(async () => mockState.keywordResults),
    runVectorSearch: vi.fn(async () => mockState.vectorResults),
    runGraphSearch: vi.fn(async () => []),
    runRecentChapterSearch: vi.fn(async () => []),
    runCanonSearch: vi.fn(async () => []),
    appendRetrievalTraceQuietly: vi.fn(async () => {}),
  }
})

vi.mock("./search-strategy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./search-strategy")>()
  return {
    ...actual,
    get kbRoutingView() {
      return mockState.kbView
    },
    routeByQueryIntent: vi.fn(() => ({
      collections: mockState.routedCollections,
      gaps: [] as KbGap[],
    })),
    generateMultiQueries: vi.fn((q: string) => [q, `${q} 线索`]),
  }
})

vi.mock("../canon/canon-scope-policy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-scope-policy")>()
  return {
    ...actual,
    retrieveCraftRules: vi.fn(() => mockState.craftRules),
  }
})

vi.mock("./context-firewall", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./context-firewall")>()
  return {
    ...actual,
    sanitizeContextWithFirewall: vi.fn((text: string, opts?: { path?: string; sourceType?: string }) => {
      if (opts?.path && opts.path === mockState.fwBlockedPath) {
        return {
          sanitizedText: "",
          strippedCount: 1,
          blockedByTrust: true,
          findings: [],
        }
      }
      if (opts?.sourceType === "process_library" && mockState.fwStripPov) {
        return {
          sanitizedText: "净化后的POV可见文本",
          strippedCount: 1,
          blockedByTrust: false,
          findings: [],
        }
      }
      return {
        sanitizedText: text,
        strippedCount: 0,
        blockedByTrust: false,
        findings: [],
      }
    }),
  }
})

vi.mock("../memory/process-library", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/process-library")>()
  return {
    ...actual,
    visibleInfoFor: vi.fn(async () => mockState.povText),
  }
})

vi.mock("../canon/canon-graph-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../canon/canon-graph-client")>()
  return {
    ...actual,
    getFactsKnownBy: vi.fn(async () => []),
  }
})

vi.mock("../memory/reference-pack-reader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/reference-pack-reader")>()
  return {
    ...actual,
    searchReferencePack: mockState.searchReferencePack,
  }
})

vi.mock("../memory/source-taint-tracker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../memory/source-taint-tracker")>()
  return {
    ...actual,
    loadSourceTaintLedger: vi.fn(async () => null),
  }
})

import { novelMixedSearch, retrieveDualTrack } from "./search-adapter"

beforeEach(() => {
  mockState.shouldFanout = false
  mockState.maxQueries = 2
  mockState.routedCollections = ["craft"]
  mockState.kbView = { collections: {} }
  mockState.craftRules = []
  mockState.povText = ""
  mockState.fwBlockedPath = ""
  mockState.fwStripPov = false
  mockState.vectorResults = []
  mockState.keywordResults = []
  mockState.searchReferencePack.mockReset().mockResolvedValue({ hits: [] })
})

describe("search-adapter (Wave 30 branch coverage)", () => {
  it("novelMixedSearch 覆盖 multi-query fanout 关闭/开启（含 vector 与 authoritativeOnly 双分支）及显式 taintLedger", async () => {
    mockState.keywordResults = [
      {
        path: "wiki/chapters/chapter-001.md",
        title: "第一章",
        snippet: "林澈踏入雾港",
        score: 0.9,
        type: "chapter",
        source: "keyword",
      },
    ]
    mockState.vectorResults = [
      {
        path: "wiki/entities/characters/lin.md",
        title: "林澈",
        snippet: "主角设定",
        score: 0.85,
        type: "entity",
        source: "vector",
      },
      {
        path: ".novel/drafts/draft-1.md",
        title: "草稿",
        snippet: "非权威草稿",
        score: 0.95,
        type: "note",
        source: "vector",
      },
    ]

    // 1) enableMultiQueryFanout=true 但 shouldFanout=false 直接返回 (L350)
    //    且显式传空 taintLedger + excludeTaintedFromDirectPool=true 覆盖 L505 / L516
    mockState.shouldFanout = false
    const noFanout = await novelMixedSearch({
      projectPath: "/proj",
      query: "林澈 雾港",
      enableMultiQueryFanout: true,
      includeKeyword: true,
      includeVector: false,
      taintLedger: { version: 1, updatedAt: "2026-12-01", entries: {} } as unknown as Parameters<
        typeof novelMixedSearch
      >[0]["taintLedger"],
      excludeTaintedFromDirectPool: true,
    })
    expect(noFanout.length).toBeGreaterThanOrEqual(1)

    // 2) shouldFanout=true + authoritativeOnly=true + includeVector=true (L359/L370/L375/L381 true 支)
    mockState.shouldFanout = true
    const authFanout = await novelMixedSearch({
      projectPath: "/proj",
      query: "林澈 雾港",
      topK: 4,
      enableMultiQueryFanout: true,
      authoritativeOnly: true,
      includeKeyword: true,
      includeVector: true,
    })
    expect(authFanout.every((r) => !r.path.includes("/drafts/"))).toBe(true)

    // 3) shouldFanout=true + authoritativeOnly=false + includeVector=true (L359/L375/L381 false 支)
    const rawFanout = await novelMixedSearch({
      projectPath: "/proj",
      query: "林澈 雾港",
      topK: 4,
      enableMultiQueryFanout: true,
      authoritativeOnly: false,
      includeKeyword: false,
      includeVector: true,
    })
    expect(rawFanout.length).toBeGreaterThanOrEqual(1)
  })

  it("retrieveDualTrack 覆盖 kbRoutingView 缺省字段、blocked/firewall 拦截、craft 去重与预算耗尽、POV 防火墙净化与 allowedCols 为空", async () => {
    // 1) kbRoutingView.collections 为 undefined (L706) 且 allowedCols 仅含 blocked (L940)
    mockState.kbView = { collections: undefined }
    mockState.routedCollections = ["blocked"]
    const emptyKb = await retrieveDualTrack({
      projectPath: "/proj",
      query: "dialogue",
      intent: "style",
      referencePackPath: "/proj/pack.sqlite",
      skipChannelBRanked: true,
    })
    expect(emptyKb.kbReferences).toEqual([])
    expect(mockState.searchReferencePack).not.toHaveBeenCalled()

    // 2) collections 含缺失集合 (L711)、全缺省 entry (L713-715/721/723/724)、trust=blocked (L677)、fw.blockedByTrust (L685)
    mockState.routedCollections = ["absent_col", "craft"]
    mockState.fwBlockedPath = "reference/craft/fw-blocked"
    mockState.kbView = {
      collections: {
        craft: [
          {},
          { name: "dialogue-missing-trust", title: "dialogue missing trust", purpose: "fail-closed" },
          { name: "dialogue-blocked", title: "dialogue blocked", trust: "blocked", purpose: "skip" },
          { name: "fw-blocked", title: "dialogue firewall", trust: "reference_only", purpose: "inject" },
          { name: "rule-dup", title: "dialogue kept", trust: "reference_only", domain: "not-array", query_intent: "not-array" },
        ],
      },
    }
    mockState.craftRules = [
      { id: "rule-dup", packId: "p1", title: "other", summary: "dup by id", trust: "reference_only" },
      { id: "r2", packId: "rule-dup", title: "other2", summary: "dup by packId", trust: "reference_only" },
      { id: "r3", packId: "p3", title: "dialogue kept", summary: "dup by title", trust: "reference_only" },
      {
        id: "r-ok",
        packId: "p4",
        title: "keep me",
        summary: "ok summary",
        trust: "reference_only",
      },
      {
        id: "r-huge",
        packId: "p5",
        title: "H".repeat(2100),
        summary: "overflow budget",
        trust: "reference_only",
      },
    ]
    mockState.povText = "原始POV文本含注入"
    mockState.fwStripPov = true

    const trustGrades: Record<string, TrustGrade> = {
      "reference/craft/rule-dup": "blocked",
      "reference/craft/p4/r-ok": "verified" as unknown as TrustGrade,
    }
    const res = await retrieveDualTrack({
      projectPath: "/proj",
      query: "dialogue",
      intent: "style",
      povCharacter: "林澈",
      chapterNumber: 3,
      skipChannelBRanked: true,
      trustFilterEnabled: true,
      trustGrades,
    })

    // POV 净化后文本进入 hardInject (L819 strippedCount > 0)
    expect(res.hardInject.some((h) => h.text === "净化后的POV可见文本")).toBe(true)
    // trustFilter 过滤掉被 trustGrades 标记 blocked 的 rule-dup，保留 r-ok (L902)
    expect(res.kbReferences?.map((r) => r.name)).toEqual(["r-ok"])
    expect(res.gaps.some((g) => g.collection === "trust")).toBe(true)

    // 3) POV 未被 strip 时保留原串 (L819 strippedCount === 0)
    mockState.fwStripPov = false
    mockState.povText = "干净的POV可见文本"
    const cleanPov = await retrieveDualTrack({
      projectPath: "/proj",
      query: "other",
      povCharacter: "林澈",
      chapterNumber: 4,
      skipChannelBRanked: true,
    })
    expect(cleanPov.hardInject.some((h) => h.text === "干净的POV可见文本")).toBe(true)
  })
})
