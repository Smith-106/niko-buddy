// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest"
import { runUnifiedMechanicalGate, type UnifiedMechanicalGateDeps } from "../review/unified-mechanical-gate"
import {
  evaluateCanonicalTermGate,
  loadCanonicalTerms,
  saveCanonicalTerms,
  type CanonicalTermsStore,
} from "./canonical-terms"

const fsMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFileAtomic: vi.fn(),
  createDirectory: vi.fn(),
}))

vi.mock("@/commands/fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/commands/fs")>()
  return {
    ...actual,
    readFile: fsMocks.readFile,
    writeFileAtomic: fsMocks.writeFileAtomic,
    createDirectory: fsMocks.createDirectory,
    listDirectory: vi.fn(async () => []),
  }
})

function makeMissingReadFile(files: Record<string, string> = {}) {
  return vi.fn(async (path: string) => {
    for (const [suffix, content] of Object.entries(files)) {
      if (path.endsWith(suffix)) return content
    }
    const err: NodeJS.ErrnoException = new Error(`ENOENT: ${path}`)
    err.code = "ENOENT"
    throw err
  })
}

function makeGateDeps(overrides: Partial<UnifiedMechanicalGateDeps> = {}): UnifiedMechanicalGateDeps {
  return {
    readFileText: makeMissingReadFile(),
    listChapters: vi.fn(async () => []),
    runContinuityPreflight: vi.fn(async () => []),
    loadCharacterNames: vi.fn(async () => []),
    ...overrides,
  }
}

describe("canonical-terms (#167 F1 权威词典单写者与确定性防错硬闸)", () => {
  beforeEach(() => {
    fsMocks.readFile.mockReset()
    fsMocks.writeFileAtomic.mockReset()
    fsMocks.createDirectory.mockReset()
  })

  it("默认零误伤：空词典或 .novel/canonical-terms.json 缺失时返回 0 条 finding 且门控零行为变化", async () => {
    const text = "大周朝廷颁布新法，林澈施展太清剑诀护住长街。"
    expect(evaluateCanonicalTermGate(text, null)).toEqual({
      verdict: "pass",
      findings: [],
      blockingFindings: [],
      advisoryFindings: [],
      checkedTermCount: 0,
    })
    expect(evaluateCanonicalTermGate(text, { version: "1.0", terms: [] }).findings).toHaveLength(0)

    const gateRes = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text, chapterNumber: 12 },
      makeGateDeps(),
    )
    expect(gateRes.canonicalTermsReviewResults).toEqual([])
    expect(gateRes.verdict).toBe("mechanical_pass_pending_semantic")
    expect(gateRes.blockingGate).toBeNull()
  })

  it("显式 forbiddenVariants 命中报 P0 阻断；正确权威词不被子串禁用词误杀，支持 exemptContexts 局部豁免", async () => {
    const store: CanonicalTermsStore = {
      version: "1.0",
      terms: [
        {
          id: "t-court",
          category: "official_title",
          canonical: "大理寺卿",
          forbiddenVariants: ["大理寺", "大理寺长官"],
          exemptContexts: ["民间俗称"],
        },
      ],
    }

    // 正确写法「大理寺卿」包含「大理寺」子串，不应误杀
    const okReport = evaluateCanonicalTermGate("大理寺卿亲自升堂问案。", store)
    expect(okReport.findings).toHaveLength(0)
    expect(okReport.verdict).toBe("pass")

    // 命中豁免上下文窗口时放行
    const exemptReport = evaluateCanonicalTermGate("百姓在民间俗称他为大理寺长官。", store)
    expect(exemptReport.findings).toHaveLength(0)

    // 显式禁用变体命中 -> P0 阻断
    const hitReport = evaluateCanonicalTermGate("殿上大理寺长官拍案而起。", store)
    expect(hitReport.verdict).toBe("fail")
    expect(hitReport.blockingFindings).toHaveLength(1)
    expect(hitReport.blockingFindings[0]).toMatchObject({
      code: "canonical_forbidden_variant",
      severity: "P0",
      blocking: true,
      canonical: "大理寺卿",
      matchedText: "大理寺长官",
    })

    // 接入 unified-mechanical-gate 触发 P0 consistency 阻断
    const readFileText = makeMissingReadFile({
      "/.novel/canonical-terms.json": JSON.stringify(store),
    })
    const gateRes = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text: "殿上大理寺长官拍案而起。", chapterNumber: 20 },
      makeGateDeps({ readFileText }),
    )
    expect(gateRes.verdict).toBe("fail")
    expect(gateRes.blockingGate).toBe("consistency")
    expect(gateRes.canonicalTermsReviewResults).toHaveLength(1)
    expect(gateRes.canonicalTermsReviewResults[0]?.severity).toBe("error")
    expect(gateRes.canonicalTermsReviewResults[0]?.relatedMemory).toBe(".novel/canonical-terms.json")
  })

  it("硬裁决：未登记近似变体与原话漂移严重度一律为 P2（非阻断 warning），绝不报 P0/P1、绝不阻断 accept", async () => {
    const store: CanonicalTermsStore = {
      version: "1.0",
      terms: [
        {
          id: "t-skill",
          category: "martial_skill",
          canonical: "太清剑诀",
          forbiddenVariants: ["太轻剑法"],
        },
        {
          id: "t-oath",
          category: "oath_contract",
          canonical: "玄铁血契",
          forbiddenVariants: [],
          verbatimPhrase: "天地共鉴，违盟者魂销骨散",
        },
      ],
    }

    const text = "他一剑递出太青剑诀，又念起玄铁血契：“天地同鉴，违盟者魂销骨散”。"
    const report = evaluateCanonicalTermGate(text, store)
    expect(report.verdict).toBe("warning")
    expect(report.blockingFindings).toHaveLength(0)
    expect(report.advisoryFindings.length).toBeGreaterThanOrEqual(2)
    for (const f of report.advisoryFindings) {
      expect(f.severity).toBe("P2")
      expect(f.blocking).toBe(false)
    }
    expect(report.advisoryFindings.some((f) => f.code === "canonical_near_variant" && f.matchedText === "太青剑诀")).toBe(true)
    expect(report.advisoryFindings.some((f) => f.code === "canonical_verbatim_drift")).toBe(true)

    // 在统一机械门控中绝不报 P0/P1、绝不阻断 accept
    const readFileText = makeMissingReadFile({
      "/.novel/canonical-terms.json": JSON.stringify(store),
    })
    const gateRes = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text, chapterNumber: 33 },
      makeGateDeps({ readFileText }),
    )
    expect(gateRes.canonicalTermsReviewResults).toEqual([])
    expect(gateRes.summary.p0ErrorCount).toBe(0)
    expect(gateRes.summary.p0WarningCount).toBe(0)
    expect(gateRes.summary.p1ErrorCount).toBe(0)
    expect(gateRes.summary.p1WarningCount).toBe(0)
    expect(gateRes.blockingGate).toBeNull()
    expect(gateRes.verdict).toBe("mechanical_pass_pending_semantic")
  })

  it("损坏的 .novel/canonical-terms.json 在统一门控中 Fail-Closed 阻断，并支持 guards.canonicalTerms=false 关闭", async () => {
    const readFileText = makeMissingReadFile({
      "/.novel/canonical-terms.json": "{not-valid-json",
    })
    const failRes = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text: "风雪压境，城门紧闭。", chapterNumber: 5 },
      makeGateDeps({ readFileText }),
    )
    expect(failRes.blockingGate).toBe("consistency")
    expect(failRes.loadFailures.some((f) => f.relatedMemory === ".novel/canonical-terms.json")).toBe(true)

    const disabledRes = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text: "风雪压境，城门紧闭。", chapterNumber: 5, guards: { canonicalTerms: false } },
      makeGateDeps({ readFileText }),
    )
    expect(disabledRes.blockingGate).toBeNull()
    expect(disabledRes.loadFailures).toEqual([])
  })

  it("单写者原子存储：saveCanonicalTerms 走 writeFileAtomic 并规范化去重，loadCanonicalTerms 缺失返回空库", async () => {
    fsMocks.createDirectory.mockResolvedValueOnce(undefined)
    fsMocks.writeFileAtomic.mockResolvedValueOnce(undefined)

    await saveCanonicalTerms("/proj/book/", {
      version: "1.0",
      terms: [
        {
          id: "t1",
          category: "proper_noun",
          canonical: "大周朝廷",
          forbiddenVariants: ["大周皇朝", "大周朝廷", "大周皇朝", "  "],
          exemptContexts: ["旧称", "旧称"],
        },
        {
          id: "empty-skip",
          category: "proper_noun",
          canonical: "   ",
          forbiddenVariants: ["无效"],
        },
      ],
    })

    expect(fsMocks.createDirectory).toHaveBeenCalledWith("/proj/book/.novel")
    expect(fsMocks.writeFileAtomic).toHaveBeenCalledTimes(1)
    const [writtenPath, writtenJson] = fsMocks.writeFileAtomic.mock.calls[0] as [string, string]
    expect(writtenPath).toBe("/proj/book/.novel/canonical-terms.json")
    const parsed = JSON.parse(writtenJson) as CanonicalTermsStore
    expect(parsed.terms).toHaveLength(1)
    expect(parsed.terms[0]).toMatchObject({
      id: "t1",
      canonical: "大周朝廷",
      forbiddenVariants: ["大周皇朝"],
      exemptContexts: ["旧称"],
    })

    const enoent: NodeJS.ErrnoException = new Error("ENOENT: missing")
    enoent.code = "ENOENT"
    fsMocks.readFile.mockRejectedValueOnce(enoent)
    const missing = await loadCanonicalTerms("/proj/book")
    expect(missing).toEqual({ version: "1.0", terms: [] })
  })

  it("长禁用变体在全文多次出现时全部区间均被遮蔽，不让短子串变体在后续位置重复误报", () => {
    const store: CanonicalTermsStore = {
      version: "1.0",
      terms: [
        {
          id: "t-court-multi",
          category: "official_title",
          canonical: "大理寺卿",
          forbiddenVariants: ["大理寺", "大理寺长官"],
        },
      ],
    }

    const report = evaluateCanonicalTermGate(
      "头一处大理寺长官发话，第二处大理寺长官再度拍案。",
      store,
    )
    expect(report.blockingFindings).toHaveLength(1)
    expect(report.blockingFindings[0]?.matchedText).toBe("大理寺长官")
  })

  it("#208-7: collectVerbatimDriftFindings 遍历全文所有权威词命中，不被首次无引文或前文正确引文短路", () => {
    const store: CanonicalTermsStore = {
      version: "1.0",
      terms: [
        {
          id: "t-oath-multi",
          category: "oath_contract",
          canonical: "玄铁血契",
          forbiddenVariants: [],
          verbatimPhrase: "天地共鉴，违盟者魂销骨散",
        },
      ],
    }

    // 1. 首次提及未带引文，第二次提及才引用并发生漂移
    const secondOnlyText =
      "众人先提了一句玄铁血契的来历。" +
      "直到子夜盟誓时，长老才取出玄铁血契高声诵道：“天地同鉴，违盟者魂销骨散”。"
    const res1 = evaluateCanonicalTermGate(secondOnlyText, store)
    expect(res1.blockingFindings).toHaveLength(0)
    const drifts1 = res1.advisoryFindings.filter((f) => f.code === "canonical_verbatim_drift")
    expect(drifts1).toHaveLength(1)
    expect(drifts1[0]?.severity).toBe("P2")
    expect(drifts1[0]?.blocking).toBe(false)

    // 2. 前文完整背诵正确原话，后文再次引用却出现漂移：不得因 text.includes(phrase) 漏报
    const exactThenDrifted =
      "开篇宣读玄铁血契：“天地共鉴，违盟者魂销骨散”。" +
      "中段长老复述玄铁血契：“天地同鉴，违盟者魂销骨散”。"
    const res2 = evaluateCanonicalTermGate(exactThenDrifted, store)
    const drifts2 = res2.advisoryFindings.filter((f) => f.code === "canonical_verbatim_drift")
    expect(drifts2).toHaveLength(1)

    // 3. 同一处漂移引文附近连续出现两次权威词，按片段偏移去重仅报 1 条
    const overlapText = "他盯着玄铁血契又念玄铁血契：“天地同鉴，违盟者魂销骨散”。"
    const res3 = evaluateCanonicalTermGate(overlapText, store)
    const drifts3 = res3.advisoryFindings.filter((f) => f.code === "canonical_verbatim_drift")
    expect(drifts3).toHaveLength(1)
  })
})
