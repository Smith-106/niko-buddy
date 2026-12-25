// SPDX-License-Identifier: GPL-3.0-only
// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Update } from "@tauri-apps/plugin-updater"

const mocks = vi.hoisted(() => ({
  isTauri: vi.fn(() => true),
  checkUpdate: vi.fn<() => Promise<Update | null>>(async () => null),
  invokeTyped: vi.fn(),
  getRustAirGapMode: vi.fn(async () => false),
  isLocalAirGapEnabled: vi.fn(() => false),
  openExternalUrl: vi.fn(async (_url: string) => undefined),
  requestConfirm: vi.fn(async (..._args: unknown[]) => true),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  isTauri: () => mocks.isTauri(),
}))

vi.mock("@tauri-apps/plugin-updater", () => ({
  check: () => mocks.checkUpdate(),
}))

vi.mock("@/lib/tauri-ipc-contracts.generated", () => ({
  invokeTyped: (...args: unknown[]) => mocks.invokeTyped(...args),
}))

vi.mock("@/lib/tauri-fetch", () => ({
  getRustAirGapMode: () => mocks.getRustAirGapMode(),
}))

vi.mock("@/lib/privacy-consent", () => ({
  isLocalAirGapEnabled: () => mocks.isLocalAirGapEnabled(),
}))

vi.mock("@/lib/open-external-url", () => ({
  openExternalUrl: (url: string) => mocks.openExternalUrl(url),
}))

vi.mock("@/lib/confirm-dialog", () => ({
  requestConfirm: (...args: unknown[]) => mocks.requestConfirm(...args),
}))

vi.mock("@/lib/toast", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
    warning: (...args: unknown[]) => mocks.toastWarning(...args),
    info: (...args: unknown[]) => mocks.toastInfo(...args),
  },
}))

import {
  arePathsEqual,
  hasUnsafeEncodedPathTokens,
  isFilesystemRootPath,
  isPathInside,
  normalizeLexicalPath,
} from "@/lib/path-utils"
import {
  applyHotFixParagraphPatches,
  looksLikeMalformedHotFixPatch,
  parseHotFixParagraphPatches,
} from "@/lib/novel/chapter/hot-fix-paragraph-patch"
import {
  buildFailedDimensionResult,
  deriveDimensionStatusFromScore,
  deriveScoreVerdict,
  DimParseError,
  isDimensionJsonParseFailure,
  minimalReworkSet,
  minimalReworkSetFromDimensionIssues,
  normalizeDimensionScore,
  parseDimensionReviewResult,
  validateDimensionScoreBand,
} from "@/lib/novel/kernel/dimension-result-scoring"
import {
  evaluatePostReviewWithCorePacks,
  evaluatePreflightWithCorePacks,
  summarizeRuleStackEvaluation,
} from "@/lib/novel/review/review-pack-bridge"
import {
  runKnowledgeList,
  runKnowledgeRead,
  runKnowledgeSearch,
  runWebReadPage,
  runWebSearch,
} from "@/lib/mcp/knowledge-web-tools"
import {
  assertUpdaterNetworkAllowed,
  checkForAppUpdate,
  isNormalUpdaterExit,
  isPortableRuntime,
  runAppUpdateFlow,
} from "@/lib/app-updater"
import type { SixReviewDimensionDefinition } from "@/lib/novel/review/dimension-review-adapter"
import type { RetrievalGraph } from "@/lib/graph-relevance"

const THRILL_DIM: SixReviewDimensionDefinition = {
  key: "thrill",
  label: "爽感",
  objective: "评估爽感节奏",
  stages: ["review"],
  checks: ["评估爽感"],
}

describe("v2.52.0 coverage logic batch 7", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.isTauri.mockReturnValue(true)
    mocks.getRustAirGapMode.mockResolvedValue(false)
    mocks.isLocalAirGapEnabled.mockReturnValue(false)
    mocks.openExternalUrl.mockResolvedValue(undefined)
    mocks.requestConfirm.mockResolvedValue(true)
    mocks.checkUpdate.mockResolvedValue(null)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it("covers path-utils edge cases, double-encoded traversal, roots, and case sensitivity", () => {
    expect(normalizeLexicalPath("a/../../b")).toBe("../b")
    expect(normalizeLexicalPath("C:/a/../../b")).toBeNull()
    expect(normalizeLexicalPath("/a/../../b")).toBeNull()
    expect(normalizeLexicalPath("//?/C:foo")).toBeNull()
    expect(normalizeLexicalPath("//?/UNC/")).toBeNull()
    expect(normalizeLexicalPath("//?/UNC/srv/share/a/../../b")).toBeNull()
    expect(normalizeLexicalPath("//?/UNC/srv/share/sub")).toBe("//srv/share/sub")
    expect(normalizeLexicalPath("//srv/share/sub/../ok")).toBe("//srv/share/ok")
    expect(normalizeLexicalPath("//../share/a")).toBeNull()
    expect(normalizeLexicalPath("C:")).toBeNull()
    expect(normalizeLexicalPath("C:rel")).toBeNull()
    expect(normalizeLexicalPath("C:/a/b/..")).toBe("C:/a")
    expect(normalizeLexicalPath("/a/b/..")).toBe("/a")
    expect(normalizeLexicalPath("a/b/..")).toBe("a")
    expect(normalizeLexicalPath(".")).toBe(".")

    expect(hasUnsafeEncodedPathTokens("foo/%20/../bar")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("%2500")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("%252e%252e")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("100%done")).toBe(false)
    expect(hasUnsafeEncodedPathTokens("%E0%A4%A")).toBe(true)
    expect(hasUnsafeEncodedPathTokens("%2525252520")).toBe(false)

    expect(isFilesystemRootPath(123 as unknown as string)).toBe(false)
    expect(isFilesystemRootPath("   ")).toBe(false)
    expect(isFilesystemRootPath("C:")).toBe(false)
    expect(isFilesystemRootPath("/")).toBe(true)
    expect(isFilesystemRootPath("C:/")).toBe(true)
    expect(isFilesystemRootPath("//?/C:/")).toBe(true)
    expect(isFilesystemRootPath("//srv/share/")).toBe(true)
    expect(isFilesystemRootPath("//?/UNC/srv/share/")).toBe(true)
    expect(isFilesystemRootPath("C:/workspace")).toBe(false)

    expect(isPathInside("C:/Proj/Sub", "c:/proj")).toBe(true)
    expect(isPathInside("/Proj/Sub", "/proj")).toBe(false)
    expect(isPathInside("C:/Proj", "C:/Proj/Sub")).toBe(false)
    expect(isPathInside("C:/Proj", "/Proj")).toBe(false)
    expect(isPathInside("", "C:/Proj")).toBe(false)

    expect(arePathsEqual("C:/Proj/A", "c:/proj/a")).toBe(true)
    expect(arePathsEqual("/Proj/A", "/proj/a")).toBe(false)
    expect(arePathsEqual("C:/Proj/A", "C:/Proj/B")).toBe(false)
    expect(arePathsEqual("//Srv/Share/A", "//srv/share/a")).toBe(true)
    expect(arePathsEqual("", "C:/Proj")).toBe(false)
  })

  it("covers hot-fix-paragraph-patch parsing, malformed detection, and atomic patch application", () => {
    expect(looksLikeMalformedHotFixPatch("   ")).toBe(false)
    expect(looksLikeMalformedHotFixPatch("这是一段正常小说正文。")).toBe(false)
    expect(looksLikeMalformedHotFixPatch('{"original_excerpt": "x"')).toBe(true)
    expect(looksLikeMalformedHotFixPatch("```json\n[")).toBe(true)

    expect(parseHotFixParagraphPatches("```json\n   \n```")).toBeNull()
    expect(parseHotFixParagraphPatches("[]")).toBeNull()
    expect(parseHotFixParagraphPatches("[null]")).toBeNull()
    expect(parseHotFixParagraphPatches("[[1]]")).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"   ","replacement":"x"}]')).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"a","replacement":123}]')).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"a","replacement":"b","paragraph_index":-1}]')).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"a","replacement":"b","reason":42}]')).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt": broken}]')).toBeNull()
    expect(parseHotFixParagraphPatches('[{"original_excerpt":"unclosed')).toBeNull()

    const parsed = parseHotFixParagraphPatches(
      '说明 [noise] [{"paragraph_index":1,"original_excerpt":"第一句","replacement":"改写\\"引号\\"","reason":"精修"}]',
    )
    expect(parsed).toHaveLength(1)
    expect(parsed?.[0]?.replacement).toBe('改写"引号"')

    expect(applyHotFixParagraphPatches("", [])).toMatchObject({ applied: false, reason: "empty_patch_list" })
    expect(applyHotFixParagraphPatches("", [{ original_excerpt: "a", replacement: "b" }])).toMatchObject({
      applied: false,
      reason: "empty_original_content",
    })

    // Out-of-range paragraph_index falls back to unique full-text match
    const fallbackRes = applyHotFixParagraphPatches("第一段原文\n\n第二段原文", [
      { paragraph_index: 99, original_excerpt: "第二段原文", replacement: "第二段新文" },
    ])
    expect(fallbackRes.applied).toBe(true)
    expect(fallbackRes.content).toBe("第一段原文\n\n第二段新文")

    // Zero-based batch indexing
    const zeroBasedRes = applyHotFixParagraphPatches("甲段内容\n\n乙段内容", [
      { paragraph_index: 0, original_excerpt: "甲段内容", replacement: "甲段已改" },
    ])
    expect(zeroBasedRes.applied).toBe(true)
    expect(zeroBasedRes.content).toBe("甲段已改\n\n乙段内容")

    // Ambiguous in paragraph, ambiguous across chapter, empty excerpt, invalid shape, not found
    expect(
      applyHotFixParagraphPatches("重复词 重复词", [
        { paragraph_index: 1, original_excerpt: "重复词", replacement: "新词" },
      ]).applied,
    ).toBe(false)
    expect(
      applyHotFixParagraphPatches("同句\n\n同句", [
        { original_excerpt: "同句", replacement: "改句" },
      ]).applied,
    ).toBe(false)
    expect(
      applyHotFixParagraphPatches("原文", [
        { original_excerpt: "", replacement: "x" },
        { original_excerpt: 123 as unknown as string, replacement: "x" },
        { original_excerpt: "不存在", replacement: "x" },
      ]).applied,
    ).toBe(false)
  })

  it("covers dimension-result-scoring escaped strings, invalid scores, status bands, and rework set", () => {
    const parsed = parseDimensionReviewResult(
      THRILL_DIM,
      '前言 { 未闭合 { bad } {"other": 1} {"score": 9.2, "summary": "含转义\\"引号\\"\\\\结束", "status": "unknown_status", "issues": [{"severity": "warning", "message": "小瑕疵"}]}',
      "思考过程",
    )
    expect(parsed.score).toBe(9.2)
    expect(parsed.status).toBe("medium")
    expect(parsed.summary).toContain('"引号"')

    const score100 = parseDimensionReviewResult(THRILL_DIM, '{"score": "88", "status": "unknown"}', "")
    expect(score100.score).toBe(8.8)
    expect(score100.status).toBe("pass")

    expect(() => parseDimensionReviewResult(THRILL_DIM, "没有 JSON", "")).toThrow("审查没有返回 JSON")
    expect(isDimensionJsonParseFailure(new Error("爽感审查没有返回 JSON"))).toBe(true)
    expect(isDimensionJsonParseFailure(new DimParseError("{}", "bad"))).toBe(true)
    expect(isDimensionJsonParseFailure(new SyntaxError("bad"))).toBe(true)
    expect(isDimensionJsonParseFailure(new Error("network"))).toBe(false)

    expect(() => parseDimensionReviewResult(THRILL_DIM, '{"only": 1}', "")).toThrow(DimParseError)
    expect(() => parseDimensionReviewResult(THRILL_DIM, '{"score": {}}', "")).toThrow(DimParseError)
    expect(() => parseDimensionReviewResult(THRILL_DIM, '{"score": null}', "")).toThrow(DimParseError)
    expect(() => parseDimensionReviewResult(THRILL_DIM, '{"score": 150}', "")).toThrow(DimParseError)

    expect(normalizeDimensionScore(null)).toBe(0)
    expect(normalizeDimensionScore("")).toBe(0)
    expect(normalizeDimensionScore(true)).toBe(0)
    expect(normalizeDimensionScore({})).toBe(0)
    expect(normalizeDimensionScore("NaN")).toBe(0)
    expect(normalizeDimensionScore(85)).toBe(8.5)
    expect(normalizeDimensionScore(-5)).toBe(0)

    expect(deriveScoreVerdict(Number.NaN)).toBe("error")
    expect(deriveScoreVerdict(3)).toBe("error")
    expect(deriveScoreVerdict(5.5)).toBe("warning")
    expect(deriveScoreVerdict(7.5)).toBe("warning")
    expect(deriveScoreVerdict(9)).toBe("info")

    expect(deriveDimensionStatusFromScore(Number.NaN)).toBe("error")
    expect(deriveDimensionStatusFromScore(4)).toBe("error")
    expect(deriveDimensionStatusFromScore(5.5)).toBe("medium")
    expect(deriveDimensionStatusFromScore(7.5)).toBe("low")
    expect(deriveDimensionStatusFromScore(9)).toBe("pass")

    expect(validateDimensionScoreBand("thrill", 3, "error")).toBeNull()
    expect(validateDimensionScoreBand("thrill", 8, "error")).not.toBeNull()
    expect(validateDimensionScoreBand("thrill", 5, "medium")).toBeNull()
    expect(validateDimensionScoreBand("thrill", 9, "medium")).not.toBeNull()
    expect(validateDimensionScoreBand("thrill", 6, "high")).toBeNull()
    expect(validateDimensionScoreBand("thrill", 9.5, "high")).not.toBeNull()
    expect(validateDimensionScoreBand("thrill", 7.5, "low")).toBeNull()
    expect(validateDimensionScoreBand("thrill", 3, "low")).not.toBeNull()
    expect(validateDimensionScoreBand("thrill", 9, "pass")).toBeNull()
    expect(validateDimensionScoreBand("thrill", 4, "pass")).not.toBeNull()

    expect(buildFailedDimensionResult(THRILL_DIM, new Error("timeout")).summary).toContain("timeout")
    expect(buildFailedDimensionResult(THRILL_DIM, "plain").summary).toContain("未知错误")

    expect(
      minimalReworkSet([
        { severity: "info", chapter: 1 },
        { severity: "warning", chapter: 2, requiresChange: true },
        { severity: "warning", chapter: 3, rewriteTarget: "片段" },
        { severity: "error", chapter: 1 },
        { severity: "error", chapter: undefined },
        { severity: "error", chapter: Number.NaN },
      ]),
    ).toEqual([1, 2, 3])
    expect(
      minimalReworkSetFromDimensionIssues([
        {
          severity: "error",
          type: "thrill",
          dimensionKey: "thrill",
          message: "m",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
          impact: "",
          rewriteTarget: "",
          continuityMeta: { subtype: "timeline", ref: "ch5", chapter: 5 },
        },
      ]),
    ).toEqual([5])
  })

  it("covers review-pack-bridge preflight anti-ai projection, covered dims, post-review, and summary", () => {
    const slopChapter = Array.from({ length: 12 }, () =>
      "与此同时，他心中五味杂陈，空气仿佛凝固了一般。说白了，综上所述，这意味着他做出了决定。紧接着，空气仿佛凝固，心中五味杂陈，不难发现这毫无疑问是一次转折。",
    ).join("\n\n")

    const preBlock = evaluatePreflightWithCorePacks({
      chapterContent: slopChapter,
      p0Results: [],
      slopBlocking: [],
      behaviorReview: [],
      antiAiMode: "block",
      characterNames: ["林远"],
      isFinale: false,
    })
    expect(preBlock.evaluation.stackResult.executedRuleCount).toBeGreaterThan(0)

    const preWarnCovered = evaluatePreflightWithCorePacks({
      chapterContent: slopChapter,
      sharedFeatures: preBlock.sharedFeatures,
      p0Results: [],
      slopBlocking: [
        {
          severity: "warning",
          type: "slop_mechanical",
          dimensionId: "slop_mechanical",
          message: "机械句式",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
      behaviorReview: [
        {
          severity: "warning",
          type: "slop_explanation",
          dimensionId: "slop_explanation",
          message: "解说腔",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
      antiAiMode: "warn",
    })
    expect(preWarnCovered.extraCompositeAntiAiFindings).toEqual([])

    const preOff = evaluatePreflightWithCorePacks({
      chapterContent: slopChapter,
      sharedFeatures: preBlock.sharedFeatures,
      p0Results: [
        {
          severity: "error",
          type: "consistency",
          message: "P0 冲突",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
      slopBlocking: [],
      behaviorReview: [],
      antiAiMode: "off",
      isFinale: true,
    })
    expect(preOff.evaluation.stackResult.shortCircuited).toBe(true)

    const postEval = evaluatePostReviewWithCorePacks({
      chapterContent: slopChapter,
      sharedFeatures: preBlock.sharedFeatures,
      combinedFindings: [
        {
          severity: "warning",
          type: "plot",
          message: "节奏偏平",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
      gateOverrides: [undefined],
      llmFindings: [
        {
          severity: "warning",
          type: "anti_ai",
          message: "AI 味提示",
          evidence: "",
          relatedMemory: "",
          suggestion: "",
        },
      ],
      sixDimResults: {
        thrill: {
          dimensionKey: "thrill",
          score: 8.5,
          status: "pass",
          summary: "良好",
          thinking: "",
          issues: [],
        },
      },
      genre: "玄幻",
      isFinale: true,
    })
    const summaryDirect = summarizeRuleStackEvaluation(postEval.stackResult)
    const summaryPre = summarizeRuleStackEvaluation(postEval.stackResult, postEval.diagnosticFindings)
    expect(summaryDirect.summary.executedRuleCount).toBe(summaryPre.summary.executedRuleCount)
  })

  it("covers knowledge-web-tools null params, phrase/tie sorting, searxng config, and offline guards", async () => {
    const emptyList = await runKnowledgeList("/proj", null, {
      listDirectory: async () => [],
      fileExists: async () => false,
      readFileText: async () => {
        throw new Error("ENOENT: not found")
      },
    })
    expect(emptyList.totalFiles).toBe(0)
    await expect(runKnowledgeList("/proj", "bad")).rejects.toThrow("JSON 对象")
    await expect(runKnowledgeList("/proj", [])).rejects.toThrow("JSON 对象")

    const fakeGraph: RetrievalGraph = {
      dataVersion: 7,
      nodes: new Map([
        ["hero", { id: "hero", path: "/proj/wiki/hero.md", title: "Hero", type: "entity", sources: [], outLinks: new Set(["alpha", "beta"]), inLinks: new Set(), relationEdges: [] }],
        ["alpha", { id: "alpha", path: "/proj/wiki/alpha.md", title: "Alpha", type: "concept", sources: [], outLinks: new Set(["hero"]), inLinks: new Set(["hero"]), relationEdges: [] }],
        ["beta", { id: "beta", path: "/proj/wiki/beta.md", title: "Beta", type: "concept", sources: [], outLinks: new Set(["hero"]), inLinks: new Set(["hero"]), relationEdges: [] }],
      ]),
    }

    const searchRes = await runKnowledgeSearch(
      "/proj",
      { query: "alpha", topK: 8, includeVector: true, includeRelated: true },
      {
        searchWiki: async (_pp, _q, opts) => {
          opts?.onDegraded?.({ stage: "vector", reason: "offline" })
          return [{ path: "/proj/wiki/hero.md", title: "Hero", snippet: "hero body", score: 0.9, titleMatch: false, images: [] }]
        },
        buildRetrievalGraph: async () => fakeGraph,
        getDataVersion: () => 7,
        fileExists: async () => true,
        listDirectory: async () => [
          { name: "b.md", path: "/proj/sources/b.md", is_dir: false },
          { name: "a.md", path: "/proj/sources/a.md", is_dir: false },
        ],
        readFileText: async (p) => {
          if (p.endsWith("purpose.md")) return "alpha goal in purpose"
          return "shared alpha text"
        },
      },
    )
    expect(searchRes.searchMode).toBe("lexical_fallback")
    expect(searchRes.hits.some((h) => h.relativePath === "sources/a.md")).toBe(true)
    expect(searchRes.relatedPages.length).toBeGreaterThanOrEqual(2)

    const readRes = await runKnowledgeRead(
      "/proj",
      { relativePath: "purpose.md", offset: 0, maxChars: 200 },
      { readFileText: async () => "Project Purpose Content" },
    )
    expect(readRes.content).toBe("Project Purpose Content")

    const searxUnconfigured = await runWebSearch(
      { query: "rust tauri" },
      {
        getOfflineMode: () => false,
        getSearchApiConfig: () => ({ provider: "searxng", apiKey: "", searXngUrl: "   " }),
      },
    )
    expect(searxUnconfigured.status).toBe("unconfigured")

    const unknownProvider = await runWebSearch(
      { query: "rust tauri" },
      {
        getOfflineMode: () => false,
        getSearchApiConfig: () => ({ provider: "custom" as unknown as "none", apiKey: "k" }),
      },
    )
    expect(unknownProvider.status).toBe("unconfigured")

    const offlineSearch = await runWebSearch({ query: "q" }, { getOfflineMode: () => true })
    expect(offlineSearch.status).toBe("offline_blocked")

    const offlineRead = await runWebReadPage({ url: "https://example.com" }, { getOfflineMode: () => true })
    expect(offlineRead.status).toBe("offline_blocked")

    const badJsonRead = await runWebReadPage(
      { url: "https://example.com" },
      { getOfflineMode: () => false, readWebPage: async () => "not-json" },
    )
    expect(badJsonRead.status).toBe("error")

    const okRead = await runWebReadPage(
      { url: "https://example.com" },
      {
        getOfflineMode: () => false,
        readWebPage: async () => JSON.stringify({ status: "ok", title: "Ex", content: "Hello", truncated: false }),
      },
    )
    expect(okRead.status).toBe("ok")
    expect(okRead.title).toBe("Ex")
  })

  it("covers app-updater portable redirect, silent empty notes, toast error, dispatch error, and air-gap", async () => {
    expect(isNormalUpdaterExit("process exited with code 0")).toBe(true)
    expect(isNormalUpdaterExit("network reset")).toBe(false)

    mocks.invokeTyped.mockResolvedValueOnce({ is_portable: true })
    expect(await isPortableRuntime()).toBe(true)
    mocks.invokeTyped.mockResolvedValueOnce({ distribution_mode: "portable" })
    expect(await isPortableRuntime()).toBe(true)
    mocks.invokeTyped.mockRejectedValueOnce(new Error("ipc fail"))
    expect(await isPortableRuntime()).toBe(false)

    await expect(assertUpdaterNetworkAllowed(true)).rejects.toThrow()
    await expect(assertUpdaterNetworkAllowed(false)).resolves.toBeUndefined()

    const mockUpdate = {
      version: "2.52.0",
      body: undefined,
      download: vi.fn(async () => undefined),
      install: vi.fn(async () => undefined),
    } as unknown as Update

    // Portable interactive fallback openExternalUrl (throws safely)
    mocks.openExternalUrl.mockRejectedValueOnce(new Error("browser fail"))
    const portableRes = await runAppUpdateFlow(
      {
        isTauri: true,
        check: async () => mockUpdate,
        confirm: async () => true,
        message: vi.fn(),
        isPortable: async () => true,
      },
      { mode: "interactive" },
    )
    expect(portableRes.status).toBe("portable_redirect")

    // Silent mode with undefined body
    const silentNoNotes = await runAppUpdateFlow(
      {
        isTauri: true,
        check: async () => mockUpdate,
        confirm: async () => true,
        message: vi.fn(),
        isPortable: async () => {
          throw new Error("probe fail")
        },
      },
      { mode: "silent" },
    )
    expect(silentNoNotes.status).toBe("update_available")
    expect(silentNoNotes.releaseNotes).toBeUndefined()

    // Install fails + message dialog throws
    const failInstallUpdate = {
      version: "2.52.0",
      body: "notes",
      download: vi.fn(async () => undefined),
      install: vi.fn(async () => {
        throw new Error("permission denied")
      }),
    } as unknown as Update
    const installFailRes = await runAppUpdateFlow({
      isTauri: true,
      check: async () => failInstallUpdate,
      confirm: async () => true,
      message: async () => {
        throw new Error("dialog fail")
      },
    })
    expect(installFailRes.status).toBe("downloaded")

    // checkForAppUpdate with whitespace releaseNotes + dispatchEvent throwing
    mocks.checkUpdate.mockResolvedValueOnce({
      version: "2.52.0",
      body: "   ",
      download: vi.fn(),
      install: vi.fn(),
    } as unknown as Update)
    const dispatchSpy = vi.spyOn(window, "dispatchEvent").mockImplementationOnce(() => {
      throw new Error("dispatch fail")
    })
    const silentCheck = await checkForAppUpdate({ mode: "silent", isPortable: async () => false })
    expect(silentCheck?.status).toBe("update_available")
    expect(dispatchSpy).toHaveBeenCalled()

    // checkForAppUpdate interactive download failure triggers showThemedUpdaterMessage(kind="error")
    mocks.checkUpdate.mockResolvedValueOnce({
      version: "2.52.0",
      body: "Changelog",
      download: vi.fn(async () => {
        throw new Error("download failed")
      }),
      install: vi.fn(),
    } as unknown as Update)
    const dlFail = await checkForAppUpdate({ mode: "interactive", isPortable: async () => false })
    expect(dlFail?.status).toBe("declined")
    expect(mocks.toastError).toHaveBeenCalled()

    // Offline skips check
    expect(await checkForAppUpdate({ offlineMode: true })).toBeNull()
  })
})
