// MIT License
// Copyright (c) 2026 Niko Buddy
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest"
import {
  BookRulesSchemaError,
  bookRulesToPromptFragment,
  loadBookRulesReadOnly,
  normalizeBookRules,
  validateAgainstBookRules,
  validateBookRulesSchema,
  type BookRules,
} from "./book-rules"
import {
  WAVE_A_BOOK_RULES_KEYS,
  WAVE_A_PUNCTUATION_POLICY_KEYS,
  attachNormalizedWaveABookRules,
  validateWaveABookRulesSchema,
  waveABookRulesToPromptLines,
} from "./book-rules-wave-a"

describe("book-rules-wave-a", () => {
  it("exposes expected key constants", () => {
    expect(WAVE_A_BOOK_RULES_KEYS).toContain("maxRevisionRounds")
    expect(WAVE_A_BOOK_RULES_KEYS).toContain("punctuationPolicy")
    expect(WAVE_A_PUNCTUATION_POLICY_KEYS).toEqual([
      "narrationExclamationMaxPerK",
      "dialogueExclamationMaxPerK",
      "allowNarrationExclamation",
    ])
  })

  it("normalizes and clamps valid Wave A fields and ignores invalid values", () => {
    const base: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    const attached = attachNormalizedWaveABookRules(base, {
      maxRevisionRounds: 20.9,
      stagnationFuseWindow: 1.2,
      minOverallScore: 10.7,
      minDimensionScore: -3.2,
      requireAllSixDimensions: true,
      blockReadyOnQualityWarning: false,
      punctuationPolicy: {
        narrationExclamationMaxPerK: 0,
        dialogueExclamationMaxPerK: 125.4,
        allowNarrationExclamation: false,
      },
    })
    expect(attached.maxRevisionRounds).toBe(15)
    expect(attached.stagnationFuseWindow).toBe(2)
    expect(attached.minOverallScore).toBe(10)
    expect(attached.minDimensionScore).toBe(0)
    expect(attached.requireAllSixDimensions).toBe(true)
    expect(attached.blockReadyOnQualityWarning).toBe(false)
    expect(attached.punctuationPolicy).toEqual({
      narrationExclamationMaxPerK: 0,
      dialogueExclamationMaxPerK: 100,
      allowNarrationExclamation: false,
    })

    const untouched: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    attachNormalizedWaveABookRules(untouched, {
      maxRevisionRounds: "bad",
      stagnationFuseWindow: Number.NaN,
      minOverallScore: Number.POSITIVE_INFINITY,
      minDimensionScore: null,
      requireAllSixDimensions: "yes",
      blockReadyOnQualityWarning: 1,
      punctuationPolicy: [],
    })
    expect(untouched).toEqual({ version: "1.0", prohibitions: [], allowedDeviations: [] })

    const emptyPolicy: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    attachNormalizedWaveABookRules(emptyPolicy, {
      punctuationPolicy: {
        narrationExclamationMaxPerK: -1,
        dialogueExclamationMaxPerK: Number.NaN,
        allowNarrationExclamation: "no",
      },
    })
    expect(emptyPolicy.punctuationPolicy).toBeUndefined()

    const partialPolicy: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    attachNormalizedWaveABookRules(partialPolicy, {
      punctuationPolicy: {
        allowNarrationExclamation: true,
      },
    })
    expect(partialPolicy.punctuationPolicy).toEqual({ allowNarrationExclamation: true })

    const narrationOnly: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    attachNormalizedWaveABookRules(narrationOnly, {
      punctuationPolicy: { narrationExclamationMaxPerK: 2 },
    })
    expect(narrationOnly.punctuationPolicy).toEqual({ narrationExclamationMaxPerK: 2 })

    const dialogueOnly: BookRules = { version: "1.0", prohibitions: [], allowedDeviations: [] }
    attachNormalizedWaveABookRules(dialogueOnly, {
      punctuationPolicy: { dialogueExclamationMaxPerK: 5 },
    })
    expect(dialogueOnly.punctuationPolicy).toEqual({ dialogueExclamationMaxPerK: 5 })
  })

  it("validates Wave A schema including all invalid branches", () => {
    expect(
      validateWaveABookRulesSchema({
        maxRevisionRounds: 8,
        stagnationFuseWindow: 4,
        minOverallScore: 8.5,
        minDimensionScore: 7.2,
        requireAllSixDimensions: true,
        blockReadyOnQualityWarning: false,
        punctuationPolicy: {
          narrationExclamationMaxPerK: 1,
          dialogueExclamationMaxPerK: 8.5,
          allowNarrationExclamation: true,
        },
      }),
    ).toEqual([])

    expect(validateWaveABookRulesSchema({})).toEqual([])

    const issues = validateWaveABookRulesSchema({
      maxRevisionRounds: 4,
      stagnationFuseWindow: 3.5,
      minOverallScore: 11,
      minDimensionScore: -0.5,
      requireAllSixDimensions: "true",
      blockReadyOnQualityWarning: 0,
      punctuationPolicy: "not-an-object",
    })
    expect(issues.map((i) => i.path)).toEqual([
      "maxRevisionRounds",
      "stagnationFuseWindow",
      "minOverallScore",
      "minDimensionScore",
      "requireAllSixDimensions",
      "blockReadyOnQualityWarning",
      "punctuationPolicy",
    ])

    const policyIssues = validateWaveABookRulesSchema({
      punctuationPolicy: {
        narrationExclamationMaxPerK: -1,
        dialogueExclamationMaxPerK: "bad",
        allowNarrationExclamation: 1,
      },
    })
    expect(policyIssues.map((i) => i.path)).toEqual([
      "punctuationPolicy.narrationExclamationMaxPerK",
      "punctuationPolicy.dialogueExclamationMaxPerK",
      "punctuationPolicy.allowNarrationExclamation",
    ])
  })

  it("renders prompt constraint lines across all score and punctuation branches", () => {
    expect(waveABookRulesToPromptLines({ version: "1.0", prohibitions: [], allowedDeviations: [] })).toEqual([])

    expect(
      waveABookRulesToPromptLines({
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        minOverallScore: 8.5,
        minDimensionScore: 7,
        requireAllSixDimensions: true,
        punctuationPolicy: {
          allowNarrationExclamation: false,
          dialogueExclamationMaxPerK: 12,
        },
      }),
    ).toEqual([
      "审稿放行门槛：总分 >= 8.5，单维 >= 7，需评齐全部六维",
      "标点约束：引号外纯叙述禁止堆砌或使用感叹号（情绪张力靠动词、短句与留白，严禁反向诱导叙述加叹号）",
      "标点约束：引号内对话感叹号上限 12/千字",
    ])

    expect(
      waveABookRulesToPromptLines({
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        minDimensionScore: 7.5,
        punctuationPolicy: {
          narrationExclamationMaxPerK: 0,
        },
      }),
    ).toEqual([
      "审稿放行门槛：单维 >= 7.5",
      "标点约束：引号外纯叙述禁止堆砌或使用感叹号（情绪张力靠动词、短句与留白，严禁反向诱导叙述加叹号）",
    ])

    expect(
      waveABookRulesToPromptLines({
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        minOverallScore: 8.2,
        punctuationPolicy: {
          allowNarrationExclamation: true,
          narrationExclamationMaxPerK: 1.5,
        },
      }),
    ).toEqual([
      "审稿放行门槛：总分 >= 8.2",
      "标点约束：引号外纯叙述感叹号上限 1.5/千字",
    ])

    expect(
      waveABookRulesToPromptLines({
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        punctuationPolicy: {
          allowNarrationExclamation: true,
        },
      }),
    ).toEqual([])
  })

  it("Wave A Batch 3: covers book-rules.ts validation, prompt formatting, normalize, schema, and read-only loader branches", async () => {
    // 1. validateAgainstBookRules：空 term、全部豁免语境、非豁免 error 且无 period 兜底未标注
    const eraRules: BookRules = {
      version: "1.0",
      prohibitions: [],
      allowedDeviations: [],
      eraConstraints: {
        enabled: true,
        anachronismTerms: ["", "手机"],
        severity: "error",
        exemptContexts: ["现代梦境", "  "],
      },
    }
    expect(validateAgainstBookRules(eraRules, "她在现代梦境里拿起手机。").verdict).toBe("comply")
    const violated = validateAgainstBookRules(eraRules, "他在大殿中掏出手机。")
    expect(violated.verdict).toBe("violate")
    expect(violated.findings[0]?.message).toContain("未标注")

    // 2. bookRulesToPromptFragment：空 forbidden/空锁/无 period/无 region/fanfic 四态
    expect(
      bookRulesToPromptFragment({
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        genreLock: { primary: "悬疑", forbidden: [] },
        protagonist: { name: "沈舟", personalityLock: [], behavioralConstraints: [] },
        eraConstraints: { enabled: true, anachronismTerms: ["汽车"] },
        fanficMode: "canon",
      }),
    ).toContain("全部既有角色")
    expect(
      bookRulesToPromptFragment({
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        fanficMode: "au",
      }),
    ).toContain("【AU】")
    expect(
      bookRulesToPromptFragment({
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        fanficMode: "ooc",
      }),
    ).toContain("OOC 必须显式标注")
    expect(
      bookRulesToPromptFragment({
        version: "1.0",
        prohibitions: [],
        allowedDeviations: [],
        fanficMode: "cp",
      }),
    ).toContain("群像章不强制")

    // 3. normalizeBookRules 防御性分支
    expect(normalizeBookRules(null)).toBeNull()
    expect(normalizeBookRules([])).toBeNull()
    const normalized = normalizeBookRules({
      version: "   ",
      prohibitions: ["禁词", "禁词", 123],
      allowedDeviations: [],
      pairing: ["甲", "   "],
    })
    expect(normalized?.version).toBe("1.0")
    expect(normalized?.prohibitions).toEqual(["禁词"])
    expect(normalized?.pairing).toBeUndefined()

    // 4. loadBookRulesReadOnly：空路径、空白内容、failOnCorrupt 三态与 strictSchema
    expect(await loadBookRulesReadOnly("", async () => "{}")).toEqual({
      loaded: false,
      rules: { version: "1.0", prohibitions: [], allowedDeviations: [] },
    })
    expect(await loadBookRulesReadOnly("/proj", async () => "   ")).toMatchObject({ loaded: false })
    expect(
      await loadBookRulesReadOnly(
        "/proj",
        async () => {
          throw new Error("EIO: disk failure")
        },
        { failOnCorrupt: true },
      ),
    ).toMatchObject({ loaded: false, loadError: expect.stringContaining("读取书籍规则失败") })
    expect(
      await loadBookRulesReadOnly("/proj", async () => "{bad", { failOnCorrupt: true }),
    ).toMatchObject({ loaded: false, loadError: expect.stringContaining("JSON 损坏") })
    expect(
      await loadBookRulesReadOnly("/proj", async () => "{bad", { failOnCorrupt: false }),
    ).toMatchObject({ loaded: false })
    expect(
      await loadBookRulesReadOnly("/proj", async () => "[]", { failOnCorrupt: true }),
    ).toMatchObject({ loaded: false, loadError: expect.stringContaining("根节点必须为对象") })
    expect(
      await loadBookRulesReadOnly("/proj", async () => "[]", { failOnCorrupt: false }),
    ).toMatchObject({ loaded: false })
    await expect(
      loadBookRulesReadOnly("/proj", async () => JSON.stringify({ prohibitionz: [] }), { strictSchema: true }),
    ).rejects.toBeInstanceOf(BookRulesSchemaError)

    // 5. validateBookRulesSchema：嵌套非对象、非法枚举、punctuationPolicy 未知拼写建议
    const badSchema = validateBookRulesSchema({
      protagonist: "bad",
      fanficMode: "bad",
      eraConstraints: { enabled: true, anachronismTerms: [], severity: "bad", exemptContexts: [123] },
      punctuationPolicy: { allowNarrationExclamaton: true },
    })
    expect(badSchema.valid).toBe(false)
    expect(badSchema.errors.some((e) => e.path === "protagonist")).toBe(true)
    expect(badSchema.errors.some((e) => e.path === "fanficMode")).toBe(true)
    expect(badSchema.errors.some((e) => e.path === "eraConstraints.severity")).toBe(true)
    expect(badSchema.errors.some((e) => e.path === "eraConstraints.exemptContexts")).toBe(true)
    expect(
      badSchema.errors.find((e) => e.path === "punctuationPolicy.allowNarrationExclamaton")?.suggestion,
    ).toBe("allowNarrationExclamation")
  })
})
