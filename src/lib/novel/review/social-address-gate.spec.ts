// MIT License
// Copyright (c) 2026 Niko Buddy Contributors
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest"
import { extractChapterDialogueSamples } from "./character-voice-audit"
import type { NovelReviewResult } from "./review-adapter"
import {
  evaluateSocialAddressGate,
  type SocialAddressRule,
} from "./social-address-gate"
import {
  runUnifiedMechanicalGate,
  type UnifiedMechanicalGateDeps,
} from "./unified-mechanical-gate"

function makeMissingReadFile() {
  return vi.fn(async (path: string) => {
    const err: NodeJS.ErrnoException = new Error(`ENOENT: ${path}`)
    err.code = "ENOENT"
    throw err
  })
}

function makeBaseGateDeps(overrides: Partial<UnifiedMechanicalGateDeps> = {}): UnifiedMechanicalGateDeps {
  return {
    readFileText: makeMissingReadFile(),
    listChapters: vi.fn(async () => []),
    runContinuityPreflight: vi.fn(async () => []),
    loadCharacterNames: vi.fn(async () => ["林越", "沈清歌", "顾衡"]),
    ...overrides,
  }
}

describe("social-address-gate (#189.2)", () => {
  it("默认零误伤：未配置或空 socialAddressRules 时返回 0 条 finding、零行为变化", async () => {
    const text = "大殿之上，林越对着沈清歌喝道：“小歌，你退下！”"

    const emptyReport = evaluateSocialAddressGate({ text, rules: [] })
    expect(emptyReport).toMatchObject({
      verdict: "pass",
      findings: [],
      blockingFindings: [],
      advisoryFindings: [],
      checkedRuleCount: 0,
    })

    const undefinedReport = evaluateSocialAddressGate({ text })
    expect(undefinedReport.findings).toEqual([])

    const gateRes = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text, chapterNumber: 5 },
      makeBaseGateDeps(),
    )
    expect(gateRes.socialAddressReviewResults).toEqual([])
    expect(gateRes.verdict).toBe("mechanical_pass_pending_semantic")
    expect(gateRes.blockingGate).toBeNull()
  })

  it("严格有向性：A -> B 与 B -> A 不对称，且复用 character-voice-audit 受话人识别", () => {
    const text = [
      "林越对着沈清歌低声道：“小歌，此事不可外传。”",
      "沈清歌看着林越笑道：“小歌这个称呼，也就师兄你敢乱叫。”",
    ].join("\n")

    const extracted = extractChapterDialogueSamples(text, [
      { characterName: "林越" },
      { characterName: "沈清歌" },
    ])
    expect(extracted.samples[0]?.addresseeName).toBe("沈清歌")
    expect(extracted.samples[1]?.addresseeName).toBe("林越")

    const rules: SocialAddressRule[] = [
      {
        id: "rule-lin-to-shen",
        speaker: "林越",
        addressee: "沈清歌",
        allowedTerms: ["沈姑娘", "清歌师妹"],
        forbiddenTerms: ["小歌"],
        severity: "P0",
      },
    ]

    const report = evaluateSocialAddressGate({ text, rules })
    expect(report.verdict).toBe("fail")
    expect(report.findings).toHaveLength(1)
    expect(report.findings[0]).toMatchObject({
      ruleId: "rule-lin-to-shen",
      speaker: "林越",
      addressee: "沈清歌",
      matchedTerm: "小歌",
      lineNumber: 1,
      confidence: "explicit",
      severity: "P0",
      blocking: true,
    })
  })

  it("公开/私下语境切换、长合法称谓遮蔽保护、豁免词与章节范围生效", () => {
    const text = [
      "大殿之上，百官齐聚。",
      "林越对着沈清歌抱拳道：“小歌，这折子该怎么批？”",
      "林越望着沈清歌补充道：“沈师姐所言极是。”",
      "***",
      "回到密室，屏退左右后仅余二人。",
      "林越看着沈清歌叹道：“小歌，方才实在惊险。”",
      "沈清歌对着林越轻声道：“大人，这里没有外人，不必拘礼。”",
    ].join("\n")

    const rules: SocialAddressRule[] = [
      {
        id: "pub-no-nickname",
        speaker: "林越",
        addressee: "沈清歌",
        context: "public",
        allowedTerms: ["沈师姐", "沈大人"],
        forbiddenTerms: ["小歌", "师姐"],
        severity: "P0",
      },
      {
        id: "priv-no-formal-title",
        speaker: "沈清歌",
        addressee: "林越",
        context: "private",
        allowedTerms: ["林哥", "越哥"],
        forbiddenTerms: ["大人"],
        severity: "P1",
        blocking: false,
      },
    ]

    const report = evaluateSocialAddressGate({ text, rules, chapterNumber: 12 })
    expect(report.findings).toHaveLength(2)
    // 公开场命中第 2 行“小歌”；第 3 行“沈师姐”在 allowedTerms 中遮蔽“师姐”不误报；第 6 行在密室私下放行“小歌”
    expect(report.findings[0]).toMatchObject({
      ruleId: "pub-no-nickname",
      lineNumber: 2,
      detectedContext: "public",
      severity: "P0",
      blocking: true,
    })
    // 私下场命中第 7 行“大人”
    expect(report.findings[1]).toMatchObject({
      ruleId: "priv-no-formal-title",
      lineNumber: 7,
      detectedContext: "private",
      severity: "P1",
      blocking: false,
    })

    // 豁免词与章节范围外放行
    const exemptReport = evaluateSocialAddressGate({
      text: "大殿之上，林越假扮刺客对着沈清歌喝道：“小歌，交出玉佩！”",
      chapterNumber: 30,
      rules: [
        {
          ...rules[0]!,
          exemptContexts: ["假扮"],
        },
        {
          id: "early-only",
          speaker: "林越",
          addressee: "沈清歌",
          forbiddenTerms: ["玉佩"],
          chapterRange: [1, 10],
          severity: "P0",
        },
      ],
    })
    expect(exemptReport.findings).toEqual([])
  })

  it("启发式安全降级硬裁决：经启发式推断受话人的命中一律降为 P2 warning 且绝不阻断 accept", async () => {
    const text = [
      "大殿之上，百官齐聚。",
      "林越对着沈清歌拱手道：“沈大人安好。”",
      "沈清歌微微颔首：“免礼。”",
      "“小歌，账本我已带来。”",
    ].join("\n")

    const strictP0Rule: SocialAddressRule = {
      id: "strict-p0-public",
      speaker: "林越",
      addressee: "沈清歌",
      context: "public",
      forbiddenTerms: ["小歌"],
      severity: "P0",
      blocking: true,
    }

    // 第 4 行无显式介词受话人，仅靠两人交替轮次启发式推断（alternating）
    const report = evaluateSocialAddressGate({ text, rules: [strictP0Rule] })
    expect(report.findings).toHaveLength(1)
    expect(report.findings[0]).toMatchObject({
      lineNumber: 4,
      confidence: "heuristic",
      severity: "P2",
      reviewSeverity: "warning",
      blocking: false,
    })
    expect(report.blockingFindings).toEqual([])
    expect(report.verdict).toBe("warning")

    // 在统一门控中，启发式 P2 绝不进入 P0/P1 阻断桶，blockingGate 保持 null
    const gateRes = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text,
        chapterNumber: 8,
        socialAddressRules: [strictP0Rule],
      },
      makeBaseGateDeps(),
    )
    expect(gateRes.blockingGate).toBeNull()
    expect(gateRes.p0ReviewResults).toEqual([])
    expect(gateRes.p1ReviewResults).toEqual([])
    expect(gateRes.socialAddressReviewResults).toHaveLength(1)
    expect(gateRes.socialAddressReviewResults[0]?.severity).toBe("warning")
    expect(gateRes.socialAddressReviewResults[0]?.type).toBe("social_address_advisory")
  })

  it("统一门控严格维持 P0 > P1 > P2：显式 P0 阻断 consistency，显式 P1 永不压过 P0", async () => {
    const text = [
      "大殿之上，百官齐聚。",
      "林越对着沈清歌喝道：“小歌，赶紧让开！”",
      "沈清歌盯着林越冷笑道：“老东西，你也配！”",
    ].join("\n")

    const p0Rule: SocialAddressRule = {
      id: "p0-rank-violation",
      speaker: "林越",
      addressee: "沈清歌",
      context: "public",
      forbiddenTerms: ["小歌"],
      severity: "P0",
      blocking: true,
    }
    const p1Rule: SocialAddressRule = {
      id: "p1-tone-violation",
      speaker: "沈清歌",
      addressee: "林越",
      context: "public",
      forbiddenTerms: ["老东西"],
      severity: "P1",
      blocking: true,
    }

    const both = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text,
        chapterNumber: 9,
        socialAddressRules: [p0Rule, p1Rule],
      },
      makeBaseGateDeps(),
    )
    expect(both.verdict).toBe("fail")
    expect(both.blockingGate).toBe("consistency")
    expect(both.summary.p0ErrorCount).toBe(1)
    expect(both.summary.p1ErrorCount).toBe(1)
    expect(both.summary.p2Status).toBe("pending")

    const p1Only = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text,
        chapterNumber: 9,
        socialAddressRules: [p1Rule],
      },
      makeBaseGateDeps(),
    )
    expect(p1Only.verdict).toBe("fail")
    expect(p1Only.blockingGate).toBe("anti_ai")

    // 即使外加既有 P0 连续性错误，P1 称谓规则也绝不能覆盖 consistency 阻断
    const existingP0: NovelReviewResult = {
      severity: "error",
      type: "consistency_mechanical",
      message: "已故角色出场",
      evidence: "character:顾衡",
      relatedMemory: "",
      suggestion: "删除出场",
    }
    const p0Dominates = await runUnifiedMechanicalGate(
      {
        projectPath: "/proj",
        text,
        chapterNumber: 9,
        socialAddressRules: [p1Rule],
        extraP0Results: [existingP0],
      },
      makeBaseGateDeps(),
    )
    expect(p0Dominates.blockingGate).toBe("consistency")
  })

  it("Issue #208-6: 未知语境下公/私规则不再静默跳过，改为降级为 P2 非阻断复核提示；支持从 .novel/social-address-rules.json 持久化加载与 Fail-Closed", async () => {
    const neutralText = "林越对着沈清歌说道：“小歌，把密函拿来。”"
    const publicOnlyRule: SocialAddressRule = {
      id: "pub-no-xiaoge",
      speaker: "林越",
      addressee: "沈清歌",
      context: "public",
      forbiddenTerms: ["小歌"],
      severity: "P0",
      blocking: true,
    }

    // 1) 无公开/私下场景词（detectedContext === "unknown"）时，降级为 P2 advisory 而非静默跳过
    const unknownCtxReport = evaluateSocialAddressGate({ text: neutralText, rules: [publicOnlyRule] })
    expect(unknownCtxReport.verdict).toBe("warning")
    expect(unknownCtxReport.blockingFindings).toEqual([])
    expect(unknownCtxReport.findings).toHaveLength(1)
    expect(unknownCtxReport.findings[0]).toMatchObject({
      ruleId: "pub-no-xiaoge",
      detectedContext: "unknown",
      confidence: "heuristic",
      severity: "P2",
      blocking: false,
    })

    // 2) unified-mechanical-gate 自动从 .novel/social-address-rules.json 加载规则（含 defaultContext）
    const readFileText = vi.fn(async (path: string) => {
      if (path.endsWith("/.novel/social-address-rules.json")) {
        return JSON.stringify({
          version: 1,
          defaultContext: "public",
          rules: [publicOnlyRule],
        })
      }
      const err: NodeJS.ErrnoException = new Error(`ENOENT: ${path}`)
      err.code = "ENOENT"
      throw err
    })
    const loadedGate = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text: neutralText, chapterNumber: 5 },
      makeBaseGateDeps({ readFileText }),
    )
    expect(loadedGate.verdict).toBe("fail")
    expect(loadedGate.blockingGate).toBe("consistency")
    expect(loadedGate.p0ReviewResults.some((r) => r.message.includes("pub-no-xiaoge"))).toBe(true)

    // 3) 损坏的 .novel/social-address-rules.json 触发 Fail-Closed P0 阻断
    const corruptRead = vi.fn(async (path: string) => {
      if (path.endsWith("/.novel/social-address-rules.json")) return "{bad-json"
      const err: NodeJS.ErrnoException = new Error(`ENOENT: ${path}`)
      err.code = "ENOENT"
      throw err
    })
    const corruptGate = await runUnifiedMechanicalGate(
      { projectPath: "/proj", text: neutralText, chapterNumber: 5 },
      makeBaseGateDeps({ readFileText: corruptRead }),
    )
    expect(corruptGate.blockingGate).toBe("consistency")
    expect(corruptGate.loadFailures.some((f) => f.relatedMemory === ".novel/social-address-rules.json")).toBe(true)
  })
})
